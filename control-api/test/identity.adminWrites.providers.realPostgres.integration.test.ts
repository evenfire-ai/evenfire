import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Express } from 'express'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool, type PoolClient } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { pool as corePool, rateLimitPool } from '../src/db.js'
import { deriveOAuthEncryptionKey, encryptOAuthSecret } from '../src/oauth/encryption.js'
import {
  insertInitialCodexSubscriptionConnection,
  loadCodexSubscriptionSecrets,
} from '../src/services/codexSubscriptionConnection.js'
import { CODEX_CONNECTION_REF_ANNOTATION } from '../src/services/codexSubscriptionConnection.js'
import {
  CODEX_OAUTH_DEVICE_TOKEN_URL,
  CODEX_OAUTH_DEVICE_USERCODE_URL,
  CODEX_OAUTH_REVOKE_URL,
  CODEX_OAUTH_TOKEN_URL,
} from '../src/services/codexSubscriptionOAuth.js'
import {
  insertInitialGrokSubscriptionConnection,
  loadGrokSubscriptionSecrets,
} from '../src/services/grokSubscriptionConnection.js'
import {
  GROK_OAUTH_DEVICE_URL,
  GROK_OAUTH_REVOKE_URL,
  GROK_OAUTH_TOKEN_URL,
} from '../src/services/grokSubscriptionOAuth.js'
import { KubernetesWriteUnknownError } from '../src/services/identity/adminWriteLimit.js'
import { reconcileSubscriptionCatalogsFromEnv } from '../src/services/subscriptionCatalogSyncCron.js'
import { signAdminToken, signCanonicalAdminToken } from '../src/utils/auth/adminAuthToken.js'
import { CONTROL_UI_ADMIN_SESSION_COOKIE } from '../src/utils/auth/sessionCookies.js'
import { MigrationDatabases, runInitDb } from './helpers/migrationDatabases.js'
import { capturePinoOutput } from './helpers/pinoOutputCapture.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const DEPLOYMENT = 'fixture-deployment'
const DEMOTE = 'UPDATE users SET is_administrator = false WHERE id = $1'
const MODEL = 'fixture-model'
const RECIPE = { recipeNamespace: 'sandbox-recipes', recipeName: 'fixture-recipe' }
const PROVIDERS = '/api/v1/admin/llm/providers'
const CALLBACK = '/api/v1/auth/codex-subscription/callback'

type Broker = 'codex' | 'grok'
type Person = { id: string; token: string }
type Call = { method: 'get' | 'post' | 'put' | 'patch' | 'delete'; path: string; body?: object }

const json = (status: number, body: object) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
const idToken = (sub: string) =>
  `header.${Buffer.from(
    JSON.stringify({ sub, 'https://api.openai.com/auth': { chatgpt_account_id: 'account' } })
  ).toString('base64url')}.signature`
const GRANTED_TOKENS = {
  access_token: 'granted-access',
  refresh_token: 'granted-refresh',
  id_token: idToken('fixture-account'),
  expires_in: 3600,
}

/** What everything outside of the database is asked, in the order of the calls. */
class Outside {
  calls: string[] = []
  /** Runs inside of a call that already counts as made. */
  during: (call: string) => Promise<void> = async () => {}
  /** Answers that a test gives instead of the usual ones. */
  answers: Record<string, () => Response> = {}

  async made(call: string): Promise<void> {
    this.calls.push(call)
    await this.during(call)
  }

  readonly #urls: Record<string, string> = {
    [CODEX_OAUTH_DEVICE_USERCODE_URL]: 'codex device code',
    [CODEX_OAUTH_DEVICE_TOKEN_URL]: 'codex poll',
    [CODEX_OAUTH_REVOKE_URL]: 'codex revoke',
    [GROK_OAUTH_DEVICE_URL]: 'grok device code',
    [GROK_OAUTH_REVOKE_URL]: 'grok revoke',
    'http://codex-proxy.test/internal/admin/v1/codex/models': 'codex catalog',
    'http://grok-proxy.test/internal/admin/v1/grok/models': 'grok catalog',
    'https://models.dev/api.json': 'public catalog',
  }

  #nameOf(url: string, body: string): string {
    const refresh = body.includes('grant_type=refresh_token')
    if (url === CODEX_OAUTH_TOKEN_URL)
      return refresh ? 'codex token refresh' : 'codex code exchange'
    if (url === GROK_OAUTH_TOKEN_URL) return refresh ? 'grok token refresh' : 'grok poll'
    return this.#urls[url] ?? `unknown ${url}`
  }

  fetch = async (url: unknown, init?: { body?: unknown }): Promise<Response> => {
    const call = this.#nameOf(String(url), String(init?.body ?? ''))
    await this.made(call)
    const answer = this.answers[call]
    if (answer) return answer()
    switch (call) {
      case 'codex device code':
        return json(200, { device_auth_id: 'device', user_code: 'CODE', interval: 5 })
      case 'codex poll':
        return json(200, { authorization_code: 'code', code_verifier: 'verifier' })
      case 'grok device code':
        return json(200, {
          device_code: 'device',
          user_code: 'CODE',
          verification_uri: 'https://auth.x.ai/device',
          interval: 5,
          expires_in: 900,
        })
      case 'codex code exchange':
      case 'codex token refresh':
      case 'grok poll':
      case 'grok token refresh':
        return json(200, GRANTED_TOKENS)
      case 'codex catalog':
      case 'grok catalog':
        return json(200, { outcome: 'ready', models: [{ model: MODEL }, { model: 'found' }] })
      case 'public catalog':
        return json(200, { openai: { id: 'openai', models: { found: { id: 'found' } } } })
      default:
        return json(200, {})
    }
  }
}

/** The tables that the routes of this suite write to. */
const TABLES = [
  'codex_subscription_connections',
  'codex_subscription_oauth_states',
  'codex_catalog_models',
  'grok_subscription_connections',
  'grok_subscription_oauth_states',
  'grok_catalog_models',
  'llm_allowed_models',
  'llm_allowed_models_audit',
  'llm_catalog_sync_runs',
  'plugin_workload_sdk_grants',
  'administrative_events',
]

/** The question whether the proof of an administrator is current. */
const PROOF = /control_admin_revoked_tokens/
/** The last lock on the administrator, before the first statement of their write. */
const PERSON_LOCKED = /FROM users WHERE id = \$1 FOR SHARE/
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** An event that says that something was done. */
const DONE = /(_start|_persisted|_refreshed|_revoked_local|_reconciled|_sync_run)$/

describeRealPostgres('administrators change providers, models and workload grants', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let floors: string
  let owner: Pool
  let serving: Pool
  let app: Express
  let outside: Outside
  let cluster: MockGateway
  const key = () => deriveOAuthEncryptionKey(config.oauthEncryptionKey)

  /** What the service has asked the database, as verb and table. */
  let asked: string[] = []
  /** How often it has asked whether a proof is current, and on which connection last. */
  let proofs = 0
  let provedOn: PoolClient | undefined
  /**
   * Runs once, after the answer to a statement, or after the commit that follows it.
   * `skip` leaves out as many statements that match too.
   */
  type Interruption = {
    after: RegExp
    commit?: boolean
    skip?: number
    run: (client: PoolClient) => unknown
    on?: PoolClient
  }
  let next: Interruption | undefined

  async function answered(client: PoolClient, sql: string): Promise<void> {
    if (!next) return
    if (next.on ? next.on !== client || !/^\s*COMMIT/i.test(sql) : !next.after.test(sql)) return
    if (!next.on && next.skip) {
      next.skip -= 1
      return
    }
    if (next.commit && !next.on) {
      next.on = client
      return
    }
    const { run } = next
    next = undefined
    await run(client)
  }

  function servingPool(connectionString: string) {
    const pool = new Pool({
      connectionString,
      // The limit for a lock, which is five seconds otherwise.
      options: '-c role=control_api_runtime -c lock_timeout=1000',
    })
    pool.on('connect', client => {
      const query = client.query.bind(client) as (...args: unknown[]) => unknown
      client.query = ((text: unknown, ...rest: unknown[]) => {
        const sql = String(text)
        const [, verb, table] =
          /^\s*(\w+)(?:[\s\S]*?\b(?:FROM|INTO|UPDATE)\s+(\w+))?/i.exec(sql) ?? []
        if (PROOF.test(sql)) {
          proofs += 1
          provedOn = client
        }
        asked.push([verb?.toUpperCase(), table].filter(Boolean).join(' '))
        const callback = rest.at(-1)
        if (typeof callback === 'function') {
          return query(text, ...rest.slice(0, -1), (...answer: unknown[]) => {
            void answered(client, sql).then(() => callback(...answer))
          })
        }
        return (query(text, ...rest) as Promise<unknown>).then(async result => {
          await answered(client, sql)
          return result
        })
      }) as typeof client.query
    })
    return pool
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    const database = await databases.create('provider_writes')
    owner = database.pool
    await runInitDb(owner)

    serving = servingPool(database.url.toString())
    vi.spyOn(corePool, 'connect').mockImplementation((() =>
      serving.connect()) as typeof corePool.connect)
    vi.spyOn(corePool, 'query').mockImplementation(((...args: Parameters<Pool['query']>) =>
      serving.query(...args)) as typeof corePool.query)
    // The limits of requests are no part of what the routes ask.
    vi.spyOn(rateLimitPool, 'query').mockImplementation(((...args: Parameters<Pool['query']>) =>
      owner.query(...args)) as typeof rateLimitPool.query)

    floors = await mkdtemp(join(tmpdir(), 'provider-writes-floor-'))
    await writeFile(join(floors, 'identityAuthority'), 'canonical')
    await writeFile(join(floors, 'deploymentId'), DEPLOYMENT)

    vi.stubEnv('CODEX_LLM_PROXY_ADMIN_URL', 'http://codex-proxy.test')
    vi.stubEnv('GROK_LLM_PROXY_ADMIN_URL', 'http://grok-proxy.test')
    vi.stubEnv('CONTROL_API_CODEX_SUBSCRIPTION_ENABLED', 'true')
    vi.stubEnv('CONTROL_API_GROK_SUBSCRIPTION_ENABLED', 'true')
    vi.stubGlobal('fetch', (...args: Parameters<Outside['fetch']>) => outside.fetch(...args))
    config.codexSubscriptionEnabled = true
    config.grokSubscriptionEnabled = true
    config.codexOAuthClientId = 'fixture-client'
    config.controlUiBaseUrl = 'https://control.example.test'

    cluster = new MockGateway()
    const update = cluster.updateResource.bind(cluster)
    cluster.updateResource = async (plural, ...rest) => {
      const updated = await update(plural, ...rest)
      await outside.made(`update ${plural}`)
      return updated
    }
    // A read is no call that a test counts, but something can happen during it.
    const list = cluster.listResource.bind(cluster)
    cluster.listResource = async (plural, ...rest) => {
      const found = await list(plural, ...rest)
      await outside.during(`list ${plural}`)
      return found
    }
    cluster.setLlmAllowedModelsConfigMapMaterialize(() => outside.made('publish'))
    app = createApp(cluster as never)
  }, 120_000)

  afterAll(async () => {
    try {
      // First, because it stays behind when the database cannot be closed.
      if (floors) await rm(floors, { recursive: true, force: true })
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      vi.restoreAllMocks()
      if (serving) await endPoolAndWaitForClients(serving)
      await databases?.close(database => adminPool.query(`DROP DATABASE IF EXISTS ${database}`))
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    config.identityFloorDir = floors
    await record('canonical')
    for (const broker of ['codex', 'grok']) {
      for (const table of ['catalog_models', 'subscription_connections']) {
        await owner.query(`DELETE FROM ${broker}_${table}`)
      }
      await owner.query(`DELETE FROM ${broker}_subscription_oauth_states`)
    }
    await owner.query('DELETE FROM plugin_workload_sdk_grants')
    await owner.query('DELETE FROM llm_allowed_models')
    outside = new Outside()
    asked = []
    proofs = 0
    next = undefined
  })

  // ── The deployment and its people ─────────────────────────────────────────

  async function record(mode: 'legacy' | 'canonical') {
    await owner.query('DELETE FROM identity_authority')
    await owner.query(
      `INSERT INTO identity_authority (singleton, mode, setup_state, deployment_id)
       VALUES (true, $1, 'initialized', $2)`,
      [mode, mode === 'canonical' ? DEPLOYMENT : null]
    )
  }

  async function administrator(): Promise<Person> {
    const result = await owner.query(
      `INSERT INTO users (email, is_administrator) VALUES ($1, true)
       RETURNING id, admin_authority_generation::text AS generation`,
      [`fixture-${randomUUID()}@example.test`]
    )
    const { id, generation } = result.rows[0] as { id: string; generation: string }
    return { id, token: signCanonicalAdminToken(id, generation) }
  }

  /** Changes the deployment to the old accounts and signs one of them in. */
  async function legacyAdministrator(): Promise<Person> {
    config.identityFloorDir = join(floors, 'absent')
    await record('legacy')
    const id = randomUUID()
    await owner.query(
      `INSERT INTO control_admin_users (id, username, password_hash, role, status, session_version)
       VALUES ($1, $2, 'fixture', 'admin', 'active', 4)`,
      [id, `fixture-${id.slice(0, 8)}`]
    )
    return { id, token: signAdminToken(id, 'admin', 4) }
  }

  const demote = ({ id }: Person) => owner.query(DEMOTE, [id])
  /** The guard asks PROOF first. What the route does comes after the answer. */
  const demoteAfterTheGuard = (who: Person) => {
    next = { after: PROOF, run: () => demote(who) }
  }
  const demoteAfterCommitOf = (who: Person, after: RegExp) => {
    next = { after, commit: true, run: () => demote(who) }
  }
  const demoteDuring = (who: Person, wanted: string) => {
    outside.during = async call => {
      if (call === wanted) await demote(who)
    }
  }

  /** Kubernetes makes the change, and its answer does not come in time. */
  const withoutAnswer = (wanted: string) => {
    outside.during = async call => {
      if (call === wanted) throw new KubernetesWriteUnknownError()
    }
  }

  /** Sends now: supertest waits for the first `then`. */
  const send = (who: Person, { method, path, body }: Call) =>
    request(app)
      [method](path)
      .set('Cookie', `${CONTROL_UI_ADMIN_SESSION_COOKIE}=${who.token}`)
      .send(body)
      .then(answer => answer)

  const stored = async () =>
    Object.fromEntries(
      await Promise.all(
        TABLES.map(async table => {
          const rows = await owner.query(`SELECT t::text AS row FROM ${table} t ORDER BY 1`)
          return [table, rows.rows.map(({ row }) => row as string)] as const
        })
      )
    )

  /** Runs `during`, and returns what the service has logged. */
  async function logged<T>(during: () => Promise<T>) {
    const output = capturePinoOutput()
    try {
      const result = await during()
      return { result, events: output.records().filter(({ event }) => event) }
    } finally {
      output.restore()
    }
  }

  const refused = (status: number, error: string) =>
    expect.objectContaining({ status, body: expect.objectContaining({ error }) })
  const STALE = refused(401, 'admin_proof_stale')
  const UNKNOWN = refused(504, 'kubernetes_write_unknown')

  // ── What the requests find ────────────────────────────────────────────────

  const DEFAULT_KEY = 'deployment-default'
  const GRANT = {
    refreshToken: 'stored-refresh',
    accessToken: 'stored-access',
    chatgptAccountId: 'account',
    accountFingerprint: createHash('sha256').update('fixture-account').digest('hex'),
  }

  async function connection(broker: Broker, name: string, expiresAt: Date | null = null) {
    const insert =
      broker === 'codex'
        ? insertInitialCodexSubscriptionConnection
        : insertInitialGrokSubscriptionConnection
    const { id } = await insert(owner, key(), { ...GRANT, accessTokenExpiresAt: expiresAt }, name)
    await owner.query(
      `UPDATE ${broker}_subscription_connections SET catalog_status = 'ready' WHERE id = $1`,
      [id]
    )
    await owner.query(
      `INSERT INTO ${broker}_catalog_models (connection_id, model, enabled, source, stale)
       VALUES ($1, $2, true, 'discovery', false)`,
      [id, MODEL]
    )
    return { id, name }
  }
  const secrets = (broker: Broker, name: string) =>
    (broker === 'codex' ? loadCodexSubscriptionSecrets : loadGrokSubscriptionSecrets)(
      owner,
      key(),
      name
    )
  const statusOf = async (broker: Broker, name: string) =>
    (
      await owner.query(
        `SELECT status, refresh_lock_token FROM ${broker}_subscription_connections
          WHERE connection_key = $1`,
        [name]
      )
    ).rows[0] as { status: string; refresh_lock_token: string | null } | undefined

  const EXPIRED = new Date(0)
  const base = (broker: Broker, name?: string) =>
    `${PROVIDERS}/${broker}-subscription${name ? `/connections/${name}` : ''}`

  /** Starts a sign-in with a device and returns the request that asks for its result. */
  async function pollOf(who: Person, broker: Broker, name?: string): Promise<Call> {
    const started = await send(who, { method: 'post', path: `${base(broker, name)}/device/start` })
    expect(started.status).toBe(200)
    outside.calls = []
    return {
      method: 'get',
      path: `${base(broker, name)}/device/poll?state=${started.body.state as string}`,
    }
  }

  async function host(model: object): Promise<string> {
    const name = `fixture-${randomUUID().slice(0, 8)}`
    await cluster.createResource(
      'hosts',
      { metadata: { name }, spec: { model } },
      config.hostsNamespace
    )
    return name
  }

  async function allowedModel(columns = ''): Promise<string> {
    const result = await owner.query(
      `INSERT INTO llm_allowed_models (provider, model, enabled, source) VALUES
         ('openai', $1, true, 'discovery') RETURNING id`,
      [MODEL]
    )
    const { id } = result.rows[0] as { id: string }
    if (columns) await owner.query(`UPDATE llm_allowed_models SET ${columns} WHERE id = $1`, [id])
    return id
  }

  async function notificationGrant(): Promise<object> {
    const user = await owner.query('INSERT INTO users (email) VALUES ($1) RETURNING id', [
      `fixture-${randomUUID()}@example.test`,
    ])
    return {
      ...RECIPE,
      capabilityFamily: 'clientNotifications',
      allowedEventTypes: ['fixture.done'],
      allowedUserRefs: [(user.rows[0] as { id: string }).id],
      allowedCallers: ['fixture-plugin'],
    }
  }

  const promptGrant = (connectionRef: string) => ({
    ...RECIPE,
    capabilityFamily: 'promptBridge',
    provider: 'codex-subscription',
    allowedModels: [MODEL],
    allowedCallers: ['fixture-plugin'],
    promptTargets: [
      {
        targetRef: 'first',
        provider: 'codex-subscription',
        model: MODEL,
        credentialSlot: '',
        connectionRef,
      },
    ],
    defaultTargetRef: 'first',
  })

  /** A recipe whose agent has the subscription, or one with nothing but a connection. */
  async function recipe(agent?: object): Promise<void> {
    await cluster
      .deleteResource('workflowrecipes', RECIPE.recipeName, RECIPE.recipeNamespace)
      .catch(() => {})
    await cluster.createResource(
      'workflowrecipes',
      {
        metadata: {
          name: RECIPE.recipeName,
          annotations: { [CODEX_CONNECTION_REF_ANNOTATION]: agent ? '' : 'codex-named' },
        },
        spec: agent ? { agent } : {},
      },
      RECIPE.recipeNamespace
    )
  }

  async function storedGrant(who: Person, body: object): Promise<Call> {
    const created = await send(who, { method: 'post', path: GRANTS, body })
    expect(created.status).toBe(200)
    outside.calls = []
    const query = new URLSearchParams(RECIPE).toString()
    return { method: 'delete', path: `${GRANTS}/${created.body.grant.id as string}?${query}` }
  }
  const GRANTS = '/api/v1/admin/plugin-workload-sdk/grants'
  const MODELS = '/api/v1/admin/llm-models'
  const ACK = '/api/v1/admin/attention/ack'
  const ITEM = { provider: 'openai', model: MODEL, kind: 'stale_model_referenced' }

  // ── Every write of the group ──────────────────────────────────────────────

  type Write = {
    status: number
    /** What it calls outside when it succeeds. */
    calls: string[]
    /** Those of them that only read, and come before the check. */
    reads?: string[]
    arrange: (who: Person) => Promise<Call>
  }

  /** The routes with a key in their path, and the older ones without it. */
  function subscriptionWrites(broker: Broker, name?: string): Record<string, Write> {
    const stored = name ?? DEFAULT_KEY
    const path = (suffix: string) => `${base(broker, name)}${suffix}`
    const post =
      (suffix: string, before: () => Promise<unknown> = async () => {}) =>
      async (): Promise<Call> => {
        await before()
        return { method: 'post', path: path(suffix) }
      }
    const connected = [`${broker} catalog`, 'publish']
    return {
      'start with a device': {
        status: 200,
        calls: [`${broker} device code`],
        arrange: post('/device/start'),
      },
      'ask for the result of a device': {
        status: 200,
        calls: [
          `${broker} poll`,
          ...(broker === 'codex' ? ['codex code exchange'] : []),
          ...connected,
        ],
        arrange: who => pollOf(who, broker, name),
      },
      'refresh the token': {
        status: 200,
        calls: [`${broker} token refresh`, 'publish'],
        arrange: post('/refresh', () => connection(broker, stored)),
      },
      'synchronise the catalog': {
        status: 200,
        calls: connected,
        arrange: post('/catalog/sync', () => connection(broker, stored)),
      },
      revoke: {
        status: 200,
        calls: [`${broker} revoke`, 'publish'],
        arrange: post('/revoke', () => connection(broker, stored)),
      },
      ...(broker === 'codex' && {
        'start in the browser': { status: 200, calls: [], arrange: post('/browser/start') },
      }),
    }
  }

  function connectionWrites(broker: Broker): Record<string, Write> {
    const name = `${broker}-named`
    const provider = `${broker}-subscription`
    return {
      'create a connection': {
        status: 201,
        calls: [],
        arrange: async () => ({
          method: 'post',
          path: `${base(broker)}/connections`,
          body: { connectionKey: name, displayName: 'Fixture' },
        }),
      },
      'rename a connection': {
        status: 200,
        calls: [],
        arrange: async () => {
          await connection(broker, name)
          return { method: 'patch', path: base(broker, name), body: { displayName: 'Renamed' } }
        },
      },
      'switch off a model of a connection': {
        status: 200,
        calls: ['publish'],
        arrange: async () => {
          await connection(broker, name)
          return {
            method: 'patch',
            path: `${base(broker, name)}/models/${MODEL}`,
            body: { enabled: false },
          }
        },
      },
      'bind a host': {
        status: 200,
        calls: ['update hosts'],
        arrange: async () => {
          await connection(broker, name)
          const bound = await host({ provider, connectionRef: 'unassigned' })
          return { method: 'post', path: `${base(broker, name)}/hosts/${bound}/bind` }
        },
      },
      'bind a host that is bound already': {
        status: 200,
        calls: [],
        arrange: async () => {
          await connection(broker, name)
          const bound = await host({ provider, connectionRef: name, name: MODEL })
          return { method: 'post', path: `${base(broker, name)}/hosts/${bound}/bind` }
        },
      },
      'unbind a host': {
        status: 200,
        calls: ['update hosts'],
        arrange: async () => {
          await connection(broker, name)
          const bound = await host({ provider, connectionRef: name, name: MODEL })
          return { method: 'post', path: `${base(broker, name)}/hosts/${bound}/unbind` }
        },
      },
      'unbind a host that is not bound': {
        status: 200,
        calls: [],
        arrange: async () => {
          const free = await host({ provider, connectionRef: 'unassigned', name: MODEL })
          return { method: 'post', path: `${base(broker, name)}/hosts/${free}/unbind` }
        },
      },
    }
  }

  const modelWrites: Record<string, Write> = {
    'acknowledge an attention item': {
      status: 200,
      calls: [],
      arrange: async () => {
        const id = await allowedModel('stale = true')
        const row = await owner.query(
          'SELECT stale_episode FROM llm_allowed_models WHERE id = $1',
          [id]
        )
        const { stale_episode: episode } = row.rows[0] as { stale_episode: number }
        return {
          method: 'post',
          path: ACK,
          body: { ...ITEM, episode, consumerKeys: [] },
        }
      },
    },
    'take back an acknowledgement': {
      status: 204,
      calls: [],
      arrange: async () => {
        await allowedModel(`attention_ack = '{"stale_model_referenced": {"episode": 0}}'`)
        return {
          method: 'delete',
          path: ACK,
          body: ITEM,
        }
      },
    },
    'synchronise the public catalog': {
      status: 200,
      calls: ['public catalog', 'publish', 'publish'],
      reads: ['public catalog'],
      arrange: async () => ({ method: 'post', path: `${MODELS}/discovery/sync` }),
    },
    'create a model': {
      status: 201,
      calls: ['publish'],
      arrange: async () => ({
        method: 'post',
        path: MODELS,
        body: { provider: 'openai', model: MODEL, enabled: true },
      }),
    },
    'change a model': {
      status: 200,
      calls: ['publish'],
      arrange: async () => ({
        method: 'put',
        path: `${MODELS}/${await allowedModel()}`,
        body: { display_name: 'Renamed' },
      }),
    },
    'switch off a model that nobody uses': {
      status: 200,
      calls: ['publish'],
      arrange: async () => ({
        method: 'put',
        path: `${MODELS}/${await allowedModel()}`,
        body: { enabled: false },
      }),
    },
    'delete a model that nobody uses': {
      status: 204,
      calls: ['publish'],
      arrange: async () => ({ method: 'delete', path: `${MODELS}/${await allowedModel()}` }),
    },
    'delete a model by force': {
      status: 204,
      calls: ['publish'],
      arrange: async () => ({
        method: 'delete',
        path: `${MODELS}/${await allowedModel()}?force=true`,
      }),
    },
  }

  const grantWrites: Record<string, Write> = {
    'grant notifications to a recipe': {
      status: 200,
      calls: [],
      arrange: async () => ({ method: 'post', path: GRANTS, body: await notificationGrant() }),
    },
    'grant prompts of a subscription to a recipe': {
      status: 200,
      calls: ['update workflowrecipes'],
      arrange: async () => {
        await recipe({ provider: 'codex-subscription', model: MODEL })
        await connection('codex', 'codex-named')
        return { method: 'post', path: GRANTS, body: promptGrant('codex-named') }
      },
    },
    'delete a grant': {
      status: 200,
      calls: ['update workflowrecipes'],
      arrange: async who => {
        await recipe()
        return storedGrant(who, await notificationGrant())
      },
    },
  }

  const named = (group: string, writes: Record<string, Write>) =>
    Object.entries(writes).map(([name, write]) => [`${group}: ${name}`, write] as const)
  const WRITES = [
    ...named('Codex', subscriptionWrites('codex')),
    ...named('Codex with a key', subscriptionWrites('codex', 'codex-named')),
    ...named('Grok', subscriptionWrites('grok', 'grok-named')),
    ...named('Codex', connectionWrites('codex')),
    ...named('Grok', connectionWrites('grok')),
    ...named('models', modelWrites),
    ...named('workload grants', grantWrites),
  ]

  // A successful request also shows that the route has checked what it declares,
  // and that it wrote nothing beside the transaction of its administrator: the run
  // fails otherwise.
  it.each(WRITES)('%s: works for a member account', async (_name, write) => {
    const who = await administrator()
    const call = await write.arrange(who)
    const answer = await send(who, call)
    expect(answer.status, JSON.stringify(answer.body)).toBe(write.status)
    expect(outside.calls).toEqual(write.calls)
  })

  it.each(WRITES)('%s: does nothing after a demotion', async (_name, write) => {
    const who = await administrator()
    const call = await write.arrange(who)
    const before = await stored()
    demoteAfterTheGuard(who)

    const { result, events } = await logged(() => send(who, call))

    expect(result).toEqual(STALE)
    expect(next, 'the demotion came after the guard').toBeUndefined()
    expect(outside.calls).toEqual(write.reads ?? [])
    expect(await stored()).toEqual(before)
    expect(events.map(({ event }) => event).filter(event => DONE.test(String(event)))).toEqual([])
  })

  // ── Old accounts ──────────────────────────────────────────────────────────

  // Recorded before the routes were converted. Nothing here can write the file.
  const recordings = async () =>
    JSON.parse(
      await readFile(
        new URL('./fixtures/providerWritesOfOldAccounts.json', import.meta.url),
        'utf8'
      )
    ) as Record<string, string[]>

  it.each(WRITES)('%s: stays the same for an old account', async (name, write) => {
    const who = await legacyAdministrator()
    const call = await write.arrange(who)
    asked = []
    const answer = await send(who, call)
    expect(answer.status, JSON.stringify(answer.body)).toBe(write.status)
    expect(outside.calls).toEqual(write.calls)
    expect(asked).toEqual((await recordings())[name])
  })

  // ── A demotion between two steps ──────────────────────────────────────────

  const nameOf = ({ id }: Person) => `canonical_admin:${id}`
  const eventOf = (events: Array<Record<string, unknown>>, wanted: string) =>
    events.find(({ event }) => event === wanted)
  const stateOf = async (broker: Broker, call: Call) => {
    const state = new URL(call.path, 'http://service.test').searchParams.get('state')
    const rows = await owner.query(
      `SELECT status FROM ${broker}_subscription_oauth_states WHERE state = $1`,
      [state]
    )
    return (rows.rows[0] as { status: string }).status
  }
  const modelsOf = async (broker: Broker) =>
    (await owner.query(`SELECT model FROM ${broker}_catalog_models ORDER BY model`)).rows.map(
      ({ model }) => model as string
    )
  const GRANTED = { codex: ['codex poll', 'codex code exchange'], grok: ['grok poll'] }
  const FREE = { status: 'connected', refresh_lock_token: null }

  describe.each(['codex', 'grok'] as const)('%s', broker => {
    const name = `${broker}-named`
    const post = (suffix: string): Call => ({
      method: 'post',
      path: `${base(broker, name)}${suffix}`,
    })
    const refused400 = (error: string) => () => json(400, { error })

    it('stores no sign-in when the demotion comes during the call for a device code', async () => {
      const who = await administrator()
      demoteDuring(who, `${broker} device code`)
      expect(await send(who, post('/device/start'))).toEqual(STALE)
      expect((await owner.query(`SELECT 1 FROM ${broker}_subscription_oauth_states`)).rows).toEqual(
        []
      )
    })

    it('asks the provider only after the check, also when nothing has happened yet', async () => {
      const who = await administrator()
      const poll = await pollOf(who, broker, name)
      outside.answers[`${broker} poll`] = refused400('authorization_pending')
      const pending = await send(who, poll)
      expect(pending).toMatchObject({ status: 200, body: { status: 'pending' } })
      expect(outside.calls).toEqual([`${broker} poll`])

      demoteAfterTheGuard(who)
      expect(await send(who, poll)).toEqual(STALE)
      expect(outside.calls).toEqual([`${broker} poll`])
    })

    it.each([
      ['expired_token', 'expired', 'expired'],
      ['access_denied', 'denied', 'cancelled'],
    ])('stores the answer %s for an administrator only', async (error, answer, status) => {
      const who = await administrator()
      const poll = await pollOf(who, broker, name)
      outside.answers[`${broker} poll`] = refused400(error)
      demoteDuring(who, `${broker} poll`)
      expect(await send(who, poll)).toEqual(STALE)
      expect(await stateOf(broker, poll)).toBe('pending')

      const other = await administrator()
      expect((await send(other, poll)).body).toEqual({ status: answer })
      expect(await stateOf(broker, poll)).toBe(status)
    })

    it('ends a sign-in that expires between the question and its answer', async () => {
      const who = await administrator()
      const poll = await pollOf(who, broker, name)
      const askAsItExpires = async (then: () => unknown) => {
        await owner.query(
          `UPDATE ${broker}_subscription_oauth_states
              SET status = 'pending', expires_at = now() + interval '200 ms'`
        )
        next = {
          after: new RegExp(`FROM ${broker}_subscription_oauth_states`),
          run: async () => {
            await sleep(250)
            await then()
          },
        }
        return send(who, poll)
      }
      expect((await askAsItExpires(() => {})).body).toEqual({ status: 'expired' })
      expect(outside.calls).toEqual([])
      expect(await stateOf(broker, poll)).toBe('expired')

      // Once more, with a demotion between the check for the answer and the one of the write.
      const demoteAfterTheCheck = () => {
        next = { after: PROOF, run: () => demote(who) }
      }
      expect(await askAsItExpires(demoteAfterTheCheck)).toEqual(STALE)
      expect(next).toBeUndefined()
      expect(await stateOf(broker, poll)).toBe('pending')
    })

    it('stores nothing when the demotion comes with the grant of the provider', async () => {
      const who = await administrator()
      const poll = await pollOf(who, broker, name)
      demoteDuring(who, GRANTED[broker].at(-1)!)
      expect(await send(who, poll)).toEqual(STALE)
      expect(outside.calls).toEqual(GRANTED[broker])
      expect(await stateOf(broker, poll)).toBe('pending')
      expect(await statusOf(broker, name)).toBeUndefined()
    })

    it('stores no connection when the demotion comes after the sign-in is used up', async () => {
      const who = await administrator()
      const poll = await pollOf(who, broker, name)
      demoteAfterCommitOf(who, new RegExp(`UPDATE ${broker}_subscription_oauth_states`))
      expect(await send(who, poll)).toEqual(STALE)
      expect(await stateOf(broker, poll)).toBe('consumed')
      expect(await statusOf(broker, name)).toBeUndefined()
    })

    it('completes a connection that is stored, whoever is an administrator then', async () => {
      const who = await administrator()
      const poll = await pollOf(who, broker, name)
      demoteAfterCommitOf(who, new RegExp(`INSERT INTO ${broker}_subscription_connections`))
      const { result, events } = await logged(() => send(who, poll))
      expect(next).toBeUndefined()
      expect(result).toMatchObject({ status: 200, body: { status: 'connected' } })
      expect(outside.calls).toEqual([...GRANTED[broker], `${broker} catalog`, 'publish'])
      expect(await modelsOf(broker)).toEqual([MODEL, 'found'])
      expect(eventOf(events, `${broker}_oauth_persisted`)).toMatchObject({ startedBy: nameOf(who) })
      expect(eventOf(events, `${broker}_catalog_reconciled`)).toMatchObject({
        startedBy: nameOf(who),
      })
    })

    it('gives the lock of a refresh back when it refuses before the exchange', async () => {
      const who = await administrator()
      await connection(broker, name)
      demoteAfterCommitOf(who, /refresh_lock_token = \$1/)
      expect(await send(who, post('/refresh'))).toEqual(STALE)
      expect(next).toBeUndefined()
      expect(outside.calls).toEqual([])
      expect(await statusOf(broker, name)).toEqual(FREE)
    })

    it('stores the new token whoever is an administrator after the exchange', async () => {
      const who = await administrator()
      await connection(broker, name)
      demoteDuring(who, `${broker} token refresh`)
      const { result, events } = await logged(() => send(who, post('/refresh')))
      expect(result.status).toBe(200)
      expect(await secrets(broker, name)).toMatchObject({
        refreshToken: 'granted-refresh',
        accessToken: 'granted-access',
      })
      expect(await statusOf(broker, name)).toEqual(FREE)
      expect(outside.calls).toEqual([`${broker} token refresh`, 'publish'])
      expect(eventOf(events, `${broker}_oauth_refreshed`)).toMatchObject({ startedBy: nameOf(who) })
    })

    it('stores that the provider has rejected the token in the same way', async () => {
      const who = await administrator()
      await connection(broker, name)
      outside.answers[`${broker} token refresh`] = refused400('invalid_grant')
      demoteDuring(who, `${broker} token refresh`)
      expect(await send(who, post('/refresh'))).toEqual(refused(400, 'reauth_required'))
      expect(await statusOf(broker, name)).toEqual({ ...FREE, status: 'reauth_required' })
      expect(outside.calls).toEqual([`${broker} token refresh`, 'publish'])
    })

    // The waits for the locks on the administrator come before it, in the same transaction.
    it('gives the lock of a refresh its whole time after a long wait', async () => {
      const who = await administrator()
      await connection(broker, name)
      // Ends during the wait, so that the lock is free when it is over.
      await owner.query(
        `UPDATE ${broker}_subscription_connections
            SET refresh_lock_token = 'other', refresh_lock_expires_at = now() + interval '1 second'`
      )
      next = { after: PERSON_LOCKED, run: () => sleep(2_000) }
      let second: Promise<unknown> | undefined
      outside.during = async call => {
        if (call !== `${broker} token refresh` || second) return
        // The provider answers one second before the 30 seconds are over.
        await owner.query(
          `UPDATE ${broker}_subscription_connections
              SET refresh_lock_expires_at = refresh_lock_expires_at - interval '29 seconds'`
        )
        second = send(who, post('/refresh'))
        await second
      }
      expect((await send(who, post('/refresh'))).status).toBe(200)
      expect(next).toBeUndefined()
      expect(await second).toEqual(refused(409, 'refresh_in_flight'))
      expect(outside.calls).toEqual([`${broker} token refresh`, 'publish'])
      expect(await secrets(broker, name)).toMatchObject({ refreshToken: 'granted-refresh' })
    })

    it('stops a synchronisation before the exchange of an old token', async () => {
      const who = await administrator()
      await connection(broker, name, EXPIRED)
      demoteAfterCommitOf(who, /refresh_lock_token = \$1/)
      expect(await send(who, post('/catalog/sync'))).toEqual(STALE)
      expect(next).toBeUndefined()
      expect(outside.calls).toEqual([])
      expect(await statusOf(broker, name)).toEqual(FREE)
    })

    it('keeps the new token of a synchronisation that it stops before the catalog', async () => {
      const who = await administrator()
      await connection(broker, name, EXPIRED)
      demoteDuring(who, `${broker} token refresh`)
      const { result, events } = await logged(() => send(who, post('/catalog/sync')))
      expect(result).toEqual(STALE)
      expect(outside.calls).toEqual([`${broker} token refresh`])
      expect(await secrets(broker, name)).toMatchObject({
        refreshToken: 'granted-refresh',
        accessToken: 'granted-access',
      })
      expect(await statusOf(broker, name)).toEqual(FREE)
      expect(eventOf(events, `${broker}_oauth_refreshed`)).toMatchObject({ startedBy: nameOf(who) })
    })

    it('stores no catalog when the demotion comes during its call', async () => {
      const who = await administrator()
      await connection(broker, name)
      const before = await stored()
      demoteDuring(who, `${broker} catalog`)
      expect(await send(who, post('/catalog/sync'))).toEqual(STALE)
      expect(outside.calls).toEqual([`${broker} catalog`])
      expect(await stored()).toEqual(before)
    })

    it('stops to wait for the lock of a refresh', async () => {
      const who = await administrator()
      await connection(broker, name, EXPIRED)
      const lock = (until: string) =>
        owner.query(
          `UPDATE ${broker}_subscription_connections
              SET refresh_lock_token = 'other', refresh_lock_expires_at = now() + $1::interval`,
          [until]
        )
      await lock('1 minute')
      next = {
        after: /refresh_lock_token = \$1/,
        commit: true,
        // The lock is free for the next attempt.
        run: () => Promise.all([demote(who), lock('0')]),
      }
      expect(await send(who, post('/catalog/sync'))).toEqual(STALE)
      expect(outside.calls).toEqual([])
      expect(await statusOf(broker, name)).toEqual({ ...FREE, refresh_lock_token: 'other' })
    })

    it('tells the provider of a revocation, whoever is an administrator then', async () => {
      const who = await administrator()
      await connection(broker, name)
      demoteAfterCommitOf(who, new RegExp(`UPDATE ${broker}_subscription_connections`))
      const { result, events } = await logged(() => send(who, post('/revoke')))
      expect(next).toBeUndefined()
      expect(result.status).toBe(200)
      expect(outside.calls).toEqual([`${broker} revoke`, 'publish'])
      expect((await statusOf(broker, name))?.status).toBe('revoked')
      expect(eventOf(events, `${broker}_oauth_revoked_local`)).toMatchObject({
        startedBy: nameOf(who),
      })
    })

    it('revokes what has started while it waited for its locks', async () => {
      const who = await administrator()
      await connection(broker, name)
      next = { after: PERSON_LOCKED, run: () => send(who, post('/device/start')) }
      expect((await send(who, post('/revoke'))).status).toBe(200)
      expect(next).toBeUndefined()
      const rows = await owner.query(
        `SELECT s.status, c.revoked_at >= s.created_at AS covered
           FROM ${broker}_subscription_oauth_states s
           JOIN ${broker}_subscription_connections c USING (connection_key)`
      )
      expect(rows.rows).toEqual([{ status: 'cancelled', covered: true }])
    })

    it('publishes a model that is switched off, whoever is an administrator then', async () => {
      const who = await administrator()
      const call =
        await connectionWrites(broker)['switch off a model of a connection']!.arrange(who)
      demoteAfterCommitOf(who, new RegExp(`UPDATE ${broker}_catalog_models`))
      expect((await send(who, call)).status).toBe(200)
      expect(next).toBeUndefined()
      expect(outside.calls).toEqual(['publish'])
    })

    it('locks the connection before its models, as a synchronisation does', async () => {
      const who = await administrator()
      const call =
        await connectionWrites(broker)['switch off a model of a connection']!.arrange(who)
      const other = await owner.connect()
      try {
        await other.query('BEGIN')
        await other.query(`SELECT 1 FROM ${broker}_subscription_connections FOR UPDATE`)
        const answer = send(who, call)
        await vi.waitFor(async () => {
          const waiting = await owner.query(
            `SELECT 1 FROM pg_stat_activity
              WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`
          )
          expect(waiting.rows).toHaveLength(1)
        })
        await other.query(`SET LOCAL lock_timeout = '500ms'`)
        await other.query(`UPDATE ${broker}_catalog_models SET updated_at = now()`)
        await other.query('COMMIT')
        expect((await answer).status).toBe(200)
      } finally {
        await other.query('ROLLBACK')
        other.release()
      }
    })

    it('does not say that a host failed when nobody knows it', async () => {
      const who = await administrator()
      const call = await connectionWrites(broker)['bind a host']!.arrange(who)
      withoutAnswer('update hosts')
      const { result, events } = await logged(() => send(who, call))
      expect(result).toEqual(UNKNOWN)
      expect(outside.calls).toEqual(['update hosts'])
      expect(eventOf(events, 'codex_host_write_failed')).toBeUndefined()
    })

    // The synchronisation answers for every other error itself.
    it('passes on that the administrator is busy', async () => {
      const who = await administrator()
      await connection(broker, name)
      const other = await owner.connect()
      try {
        await other.query('BEGIN')
        outside.during = async () => {
          await other.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [who.id])
        }
        expect(await send(who, post('/catalog/sync'))).toEqual(refused(503, 'identity_busy'))
      } finally {
        await other.query('ROLLBACK')
        other.release()
      }
    })

    it.each(['/catalog/sync', 'bind'])('passes on that old accounts are closed: %s', async what => {
      const who = await legacyAdministrator()
      const call =
        what === 'bind' ? await connectionWrites(broker)['bind a host']!.arrange(who) : post(what)
      if (what !== 'bind') await connection(broker, name)
      next = {
        after: /control_admin_users/,
        run: () => {
          config.identityFloorDir = floors
        },
      }
      expect(await send(who, call)).toEqual(refused(503, 'legacy_accounts_closed'))
      expect(outside.calls).toEqual([])
    })
  })

  // ── Grok only ─────────────────────────────────────────────────────────────

  it.each([
    ['', async () => {}],
    [
      ', also when that fails',
      async () => {
        throw new Error('no ConfigMap')
      },
    ],
  ])(
    'publishes a status that a refresh has stored before it refuses%s',
    async (_title, publish) => {
      const who = await administrator()
      await connection('grok', 'grok-named', EXPIRED)
      outside.answers['grok token refresh'] = () =>
        json(200, { ...GRANTED_TOKENS, id_token: idToken('another-account') })
      outside.during = async call => {
        if (call === 'grok token refresh') await demote(who)
        if (call === 'publish') await publish()
      }
      const path = `${base('grok', 'grok-named')}/catalog/sync`
      expect(await send(who, { method: 'post', path })).toEqual(STALE)
      expect(outside.calls).toEqual(['grok token refresh', 'publish'])
      expect(await statusOf('grok', 'grok-named')).toEqual({ ...FREE, status: 'reauth_required' })
      expect(await secrets('grok', 'grok-named')).toMatchObject({ refreshToken: 'granted-refresh' })
    }
  )

  // ── Codex only ────────────────────────────────────────────────────────────

  const CODEX = 'codex-named'

  it('exchanges no code when the demotion comes during the question for it', async () => {
    const who = await administrator()
    const poll = await pollOf(who, 'codex', CODEX)
    demoteDuring(who, 'codex poll')
    expect(await send(who, poll)).toEqual(STALE)
    expect(outside.calls).toEqual(['codex poll'])
    expect(await stateOf('codex', poll)).toBe('pending')
  })

  /** A connection whose account is only named in the token. */
  async function withoutAccount(expiresAt: Date | null = null) {
    await connection('codex', CODEX, expiresAt)
    await owner.query(
      'UPDATE codex_subscription_connections SET chatgpt_account_id_encrypted = NULL'
    )
  }
  const withToken = (values = '') =>
    owner.query(
      `UPDATE codex_subscription_connections
          SET access_token_encrypted = $1, access_token_expires_at = NULL ${values}`,
      [encryptOAuthSecret(key(), GRANTED_TOKENS.id_token)]
    )
  const accountOf = async () => (await secrets('codex', CODEX))?.chatgptAccountId
  const SYNC: Call = { method: 'post', path: `${base('codex', CODEX)}/catalog/sync` }

  it('stores the account that the token names for an administrator only', async () => {
    const who = await administrator()
    await withoutAccount()
    await withToken()
    demoteAfterTheGuard(who)
    expect(await send(who, SYNC)).toEqual(STALE)
    expect(await accountOf()).toBeFalsy()

    expect((await send(await administrator(), SYNC)).status).toBe(200)
    expect(await accountOf()).toBe('account')
  })

  it('checks again before the account of a token for which it has waited', async () => {
    const wait = async (who: Person, during: () => Promise<unknown>) => {
      await owner.query('DELETE FROM codex_catalog_models')
      await owner.query('DELETE FROM codex_subscription_connections')
      await withoutAccount(EXPIRED)
      await owner.query(
        `UPDATE codex_subscription_connections
            SET refresh_lock_token = 'other', refresh_lock_expires_at = now() + interval '1 minute'`
      )
      next = {
        after: /refresh_lock_token = \$1/,
        commit: true,
        run: async () => {
          await withToken()
          await during()
        },
      }
      return send(who, SYNC)
    }
    const who = await administrator()
    expect(await wait(who, () => demote(who))).toEqual(STALE)
    expect(await accountOf()).toBeFalsy()

    const other = await administrator()
    expect((await wait(other, async () => {})).status).toBe(200)
    expect(await accountOf()).toBe('account')
  })

  // ── The public callback ───────────────────────────────────────────────────

  // Its answer is a redirect, for which no missing check is reported.
  describe('the callback of a sign-in in the browser', () => {
    async function started(who: Person): Promise<string> {
      const answer = await send(who, {
        method: 'post',
        path: `${base('codex', CODEX)}/browser/start`,
      })
      expect(answer.status).toBe(200)
      asked = []
      return answer.body.state as string
    }
    /** The browser comes from the provider, and has no session here. */
    const callback = (state: string) =>
      request(app)
        .get(`${CALLBACK}?code=code&state=${state}`)
        .then(answer => answer)
    const rowOf = async (state: string) =>
      (
        await owner.query(
          'SELECT status, started_by FROM codex_subscription_oauth_states WHERE state = $1',
          [state]
        )
      ).rows[0] as { status: string; started_by: unknown }
    const changeStarter = (state: string, value: string | null) =>
      owner.query(
        'UPDATE codex_subscription_oauth_states SET started_by = $2::jsonb WHERE state = $1',
        [state, value]
      )
    const landsOn = (outcome: string) =>
      expect.objectContaining({
        status: 303,
        headers: expect.objectContaining({ location: expect.stringContaining(outcome) }),
      })
    const CONNECTED = ['codex code exchange', 'codex catalog', 'publish']

    it('finishes the sign-in of a member account', async () => {
      const who = await administrator()
      const state = await started(who)
      expect((await rowOf(state)).started_by).toMatchObject({
        kind: 'canonical_admin',
        userId: who.id,
      })
      const { result, events } = await logged(() => callback(state))
      expect(result).toEqual(landsOn('connected'))
      expect(result.headers['set-cookie']).toBeUndefined()
      expect(outside.calls).toEqual(CONNECTED)
      expect((await statusOf('codex', CODEX))?.status).toBe('connected')
      expect((await rowOf(state)).status).toBe('consumed')
      for (const event of ['codex_oauth_persisted', 'codex_catalog_reconciled']) {
        expect(eventOf(events, event)).toMatchObject({ startedBy: nameOf(who) })
      }

      expect(await callback(state)).toEqual(landsOn('state_replayed'))
      expect(outside.calls).toEqual(CONNECTED)
    })

    it('exchanges no code for somebody who is no administrator any more', async () => {
      const who = await administrator()
      const state = await started(who)
      await demote(who)
      expect(await callback(state)).toEqual(STALE)
      expect(outside.calls).toEqual([])
      expect(await statusOf('codex', CODEX)).toBeUndefined()
      expect((await rowOf(state)).status).toBe('consumed')
    })

    it('stores nothing when the demotion comes during the exchange', async () => {
      const who = await administrator()
      const state = await started(who)
      demoteDuring(who, 'codex code exchange')
      expect(await callback(state)).toEqual(STALE)
      expect(outside.calls).toEqual(['codex code exchange'])
      expect(await statusOf('codex', CODEX)).toBeUndefined()
    })

    it('completes a connection that is stored, whoever is an administrator then', async () => {
      const who = await administrator()
      const state = await started(who)
      demoteAfterCommitOf(who, /INSERT INTO codex_subscription_connections/)
      const { result, events } = await logged(() => callback(state))
      expect(next).toBeUndefined()
      expect(result).toEqual(landsOn('connected'))
      expect(outside.calls).toEqual(CONNECTED)
      expect(await modelsOf('codex')).toEqual(['found', MODEL].sort())
      expect(eventOf(events, 'codex_catalog_reconciled')).toMatchObject({ startedBy: nameOf(who) })
    })

    it('stores nothing after a revocation that waited while the sign-in began', async () => {
      const who = await administrator()
      await connection('codex', CODEX)
      const [reached, revoked] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
      outside.during = async call => {
        if (call !== 'codex code exchange') return
        reached.resolve()
        await revoked.promise
      }
      let landing: ReturnType<typeof callback> | undefined
      next = {
        after: PERSON_LOCKED,
        run: async () => {
          landing = callback(await started(who))
          await reached.promise
        },
      }
      const revocation = { method: 'post', path: `${base('codex', CODEX)}/revoke` } as const
      expect((await send(who, revocation)).status).toBe(200)
      revoked.resolve()
      expect(await landing).toEqual(landsOn('state_cancelled'))
      expect((await statusOf('codex', CODEX))?.status).toBe('revoked')
    })

    it('refuses the state of an old account after the change to member accounts', async () => {
      const who = await legacyAdministrator()
      const state = await started(who)
      expect((await rowOf(state)).started_by).toBeNull()
      await record('canonical')
      config.identityFloorDir = floors
      expect(await callback(state)).toEqual(refused(503, 'legacy_accounts_closed'))
      expect(outside.calls).toEqual([])
      expect(await statusOf('codex', CODEX)).toBeUndefined()
      expect((await rowOf(state)).status).toBe('consumed')
    })

    it('refuses the state of a member account where old accounts are in charge', async () => {
      const who = await administrator()
      const state = await started(who)
      await record('legacy')
      config.identityFloorDir = join(floors, 'absent')
      expect(await callback(state)).toEqual(STALE)
      expect(outside.calls).toEqual([])
    })

    it.each([
      ['legacy', 'null'],
      ['legacy', '{}'],
      ['canonical', 'null'],
      ['canonical', '{}'],
      ['canonical', '"member"'],
    ] as const)('refuses a state that does not say who started it: %s, %s', async (mode, value) => {
      const who = mode === 'legacy' ? await legacyAdministrator() : await administrator()
      const state = await started(who)
      await changeStarter(state, value)
      expect(await callback(state)).toEqual(landsOn('invalid_callback'))
      expect(outside.calls).toEqual([])
      expect(await statusOf('codex', CODEX)).toBeUndefined()
      expect((await rowOf(state)).status).toBe('consumed')
    })

    it('stays the same for an old account', async () => {
      const state = await started(await legacyAdministrator())
      expect(await callback(state)).toEqual(landsOn('connected'))
      expect(outside.calls).toEqual(CONNECTED)
      expect(asked).toEqual((await recordings())['the callback'])
    })
  })

  // ── Work of the system ────────────────────────────────────────────────────

  it('synchronises on schedule without an administrator, and checks nobody', async () => {
    await connection('codex', CODEX, EXPIRED)
    await connection('grok', 'grok-named', EXPIRED)
    const { result, events } = await logged(() =>
      reconcileSubscriptionCatalogsFromEnv(cluster.llmAllowedModelsConfigMap() as never)
    )
    expect(result).toMatchObject({ synced: 2, failed: 0 })
    expect(outside.calls).toEqual([
      'codex token refresh',
      'codex catalog',
      'grok token refresh',
      'grok catalog',
      'publish',
    ])
    expect(await modelsOf('codex')).toEqual(['found', MODEL].sort())
    expect(await modelsOf('grok')).toEqual(['found', MODEL].sort())
    expect(proofs).toBe(0)
    expect(eventOf(events, 'codex_catalog_reconciled')).not.toHaveProperty('startedBy')
  })

  // ── Models and workload grants ────────────────────────────────────────────

  it('writes no catalog when the demotion comes during its download', async () => {
    const who = await administrator()
    const before = await stored()
    demoteDuring(who, 'public catalog')
    expect(await send(who, { method: 'post', path: `${MODELS}/discovery/sync` })).toEqual(STALE)
    expect(outside.calls).toEqual(['public catalog'])
    expect(await stored()).toEqual(before)
  })

  it.each([
    ['synchronise the public catalog', /INSERT INTO llm_catalog_sync_runs/],
    ['create a model', /INSERT INTO llm_allowed_models/],
    ['change a model', /UPDATE llm_allowed_models/],
    ['switch off a model that nobody uses', /UPDATE llm_allowed_models/],
    ['delete a model that nobody uses', /DELETE FROM llm_allowed_models/],
    ['delete a model by force', /DELETE FROM llm_allowed_models/],
  ])('%s: is published, whoever is an administrator then', async (name, statement) => {
    const who = await administrator()
    const write = modelWrites[name]!
    const call = await write.arrange(who)
    demoteAfterCommitOf(who, statement)
    const { result, events } = await logged(() => send(who, call))
    expect(next).toBeUndefined()
    expect(result.status).toBe(write.status)
    expect(outside.calls).toEqual(write.calls)
    if (name === 'synchronise the public catalog') {
      expect(eventOf(events, 'llm_catalog_sync_run')).toMatchObject({ startedBy: nameOf(who) })
      return
    }
    const audit = await owner.query(
      'SELECT actor FROM llm_allowed_models_audit ORDER BY created_at DESC'
    )
    expect(audit.rows[0]).toEqual({ actor: nameOf(who) })
  })

  it.each(['change a model', 'delete a model by force'])(
    '%s: stops when the demotion comes between the two checks',
    async name => {
      const who = await administrator()
      const call = await modelWrites[name]!.arrange(who)
      const before = await stored()
      // The guard asks first, then the check before the write.
      next = { after: PROOF, skip: 1, run: () => demote(who) }
      expect(await send(who, call)).toEqual(STALE)
      expect(next).toBeUndefined()
      expect(await stored()).toEqual(before)
      expect(outside.calls).toEqual([])
    }
  )

  describe.each([
    ['switch off a model that nobody uses', /UPDATE llm_allowed_models/],
    ['delete a model that nobody uses', /DELETE FROM llm_allowed_models/],
  ])('%s', (name, statement) => {
    it('stops when the demotion comes while the hosts are read', async () => {
      const who = await administrator()
      const call = await modelWrites[name]!.arrange(who)
      const before = await stored()
      demoteDuring(who, 'list hosts')
      expect(await send(who, call)).toEqual(STALE)
      expect(await stored()).toEqual(before)
      expect(outside.calls).toEqual([])
    })

    it('checks on the connection that holds the lock of the model', async () => {
      const who = await administrator()
      const call = await modelWrites[name]!.arrange(who)
      let same: boolean | undefined
      next = {
        after: statement,
        run: client => {
          same = client === provedOn
        },
      }
      expect((await send(who, call)).status).toBe(modelWrites[name]!.status)
      expect(same).toBe(true)
    })
  })

  it('stores no grant when nobody knows whether its connection is published', async () => {
    const who = await administrator()
    const call = await grantWrites['grant prompts of a subscription to a recipe']!.arrange(who)
    const before = await stored()
    withoutAnswer('update workflowrecipes')
    expect(await send(who, call)).toEqual(UNKNOWN)
    expect(outside.calls).toEqual(['update workflowrecipes'])
    expect(await stored()).toEqual(before)
  })

  it('answers the same when a grant is gone and its connection may not be', async () => {
    const who = await administrator()
    const call = await grantWrites['delete a grant']!.arrange(who)
    withoutAnswer('update workflowrecipes')
    expect(await send(who, call)).toEqual(UNKNOWN)
    expect((await owner.query('SELECT 1 FROM plugin_workload_sdk_grants')).rows).toEqual([])
  })

  it('stores no grant when the demotion comes after its connection is published', async () => {
    const who = await administrator()
    const write = grantWrites['grant prompts of a subscription to a recipe']!
    const call = await write.arrange(who)
    const before = await stored()
    demoteDuring(who, 'update workflowrecipes')
    expect(await send(who, call)).toEqual(STALE)
    expect(outside.calls).toEqual(['update workflowrecipes'])
    expect(await stored()).toEqual(before)
  })

  it('publishes that a grant is gone, whoever is an administrator then', async () => {
    const who = await administrator()
    const write = grantWrites['delete a grant']!
    const call = await write.arrange(who)
    demoteAfterCommitOf(who, /DELETE FROM plugin_workload_sdk_grants/)
    expect((await send(who, call)).status).toBe(200)
    expect(next).toBeUndefined()
    expect(outside.calls).toEqual(['update workflowrecipes'])
    const named = await owner.query('SELECT 1 FROM administrative_events e WHERE e::text LIKE $1', [
      `%${who.id}%`,
    ])
    expect(named.rows.length).toBeGreaterThan(0)
  })

  it('passes on that old accounts are closed before a connection is published', async () => {
    const who = await legacyAdministrator()
    const call = await grantWrites['grant prompts of a subscription to a recipe']!.arrange(who)
    next = {
      after: /control_admin_users/,
      run: () => {
        config.identityFloorDir = floors
      },
    }
    expect(await send(who, call)).toEqual(refused(503, 'legacy_accounts_closed'))
    expect(outside.calls).toEqual([])
  })
})
