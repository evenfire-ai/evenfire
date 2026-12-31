import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Express } from 'express'
import jwt from 'jsonwebtoken'
import { AsyncLocalStorage } from 'node:async_hooks'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool, type PoolClient } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { pool as corePool, rateLimitPool } from '../src/db.js'
import { publishCanonicalConstraints } from '../src/services/identity/canonicalConstraints.js'
import { mintToken, resolvePublishScope } from '../src/services/registryClient.js'
import {
  getRegistryConnection,
  isRegistryAuthActive,
  markConnected,
  upsertPendingConnection,
} from '../src/services/registryConnectionDb.js'
import { invalidateRegistryIdentityCaches } from '../src/services/registryIdentityCache.js'
import { reconcileRegistryPullSecret } from '../src/services/registryPullSecretReconcileCron.js'
import { closeTracingPools } from '../src/services/tracing/pools.js'
import { signAdminToken, signCanonicalAdminToken } from '../src/utils/auth/adminAuthToken.js'
import { CONTROL_UI_ADMIN_SESSION_COOKIE } from '../src/utils/auth/sessionCookies.js'
import { errorsOfTheRun } from './helpers/errorsOfTheRun.js'
import { MigrationDatabases, runInitDb } from './helpers/migrationDatabases.js'
import { capturePinoOutput } from './helpers/pinoOutputCapture.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { type RegistryRequest, RegistryStandIn } from './helpers/registryStandIn.js'
import { WritableKubernetesApi } from './helpers/writableKubernetesApi.js'
import './realPostgres.requirement.js'

// The client of the Registry keeps the address that it finds when it is loaded.
const { HOST } = vi.hoisted(() => {
  const HOST = 'registry.example.test'
  process.env.CLERUM_REGISTRY_URL = `https://${HOST}`
  process.env.CLERUM_REGISTRY_URL_ALLOWLIST = `https://${HOST}`
  process.env.REGISTRY_CONNECTION_MODE = 'self-hosted'
  return { HOST }
})

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]),
}))

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

/**
 * What the writes below answered, and every request that they sent to the Registry
 * and to the cluster, for an old account before administrators were checked a second
 * time. It was recorded with that code. A signed token stands there as its header and
 * its claims. Change the file by hand: a recording of the code under test would prove
 * nothing.
 */
const OLD_ACCOUNTS = new URL('./fixtures/registryRequestsOfOldAccounts.json', import.meta.url)

const DEPLOYMENT = 'fixture-deployment'
const SERVERS = config.mcpServersNamespace
const RECIPES = config.sandboxNamespace
const HOOKS = config.llmHooksNamespace
const HOSTS = config.hostsNamespace
// Not an image of the Registry: a pull credential is refused in the namespace of the hooks.
const HOOK_IMAGE = (digit: string) => `ghcr.io/acme/guard@sha256:${digit.repeat(64)}`

type Who = { id: string; token: string }
type Call = { method: 'post' | 'put' | 'delete' | 'get'; path: string; body?: object }
/**
 * Something outside that a write changes, after a check of its own. `undo` takes back
 * what came before, when this one is refused.
 */
type Effect = { sends: string[]; undo?: string[] }
type Write = Call & {
  status: number
  /** Without it, the installation is connected. */
  begins?: 'disconnected' | 'pending' | 'approved'
  effects: Effect[]
  /** What still happens for an administrator who was demoted after the last effect. */
  completes?: string[]
}

const PULL_CREDENTIAL = 'POST registry/org/acme/registry-pull-credential'
/** One credential, and a Secret with it in each namespace of the workloads. */
const PULL_SECRETS = [
  PULL_CREDENTIAL,
  ...Array<string>(3).fill('POST secrets/evenfire-registry-pull'),
]
/** What the pass does before it asks for the credential. */
const PASS_BEGINS = [
  'GET registry/whoami',
  'BEGIN',
  'SELECT pg_advisory_xact_lock',
  ...Array<string>(3).fill('GET secrets/evenfire-registry-pull'),
]
const EXCHANGE: Effect = { sends: ['POST registry/user/exchange'] }
const REPORTED = (name: string) => [`POST registry/entries/@acme/${name}/report-install`]

const WRITES = {
  'the installation is connected': {
    method: 'post',
    path: '/connect/request',
    body: { requested_org_name: 'acme', contact_email: 'fixture@example.test' },
    begins: 'disconnected',
    status: 200,
    effects: [
      { sends: ['POST registry/deployments/register'] },
      { sends: ['POST registry/deployments/claim'] },
    ],
  },
  'an approved connection is claimed': {
    method: 'post',
    path: '/connect/claim',
    body: { claim_token: 'fixture-claim-1' },
    begins: 'pending',
    status: 200,
    effects: [{ sends: ['POST registry/deployments/claim'] }],
  },
  'a connection that got stuck is finished': {
    method: 'post',
    path: '/connect/recover',
    begins: 'approved',
    status: 200,
    effects: [
      { sends: ['POST registry/deployments/:id/claim-token'] },
      { sends: ['POST registry/deployments/claim'] },
    ],
  },
  'an entry is published': {
    method: 'post',
    path: '/entries',
    body: { name: 'fresh', entryType: 'mcp-server' },
    status: 201,
    effects: [{ sends: ['POST registry/entries'] }],
  },
  'an install is reported': {
    method: 'post',
    path: '/entries/@acme%2Fweather/report-install',
    body: { correlationId: 'fixture', version: '1.0.0', clusterFingerprint: 'fixture' },
    status: 200,
    effects: [{ sends: REPORTED('weather') }],
  },
  'files of a version are uploaded': {
    method: 'post',
    path: '/entries/@acme%2Fweather/versions/1.0.0/artifacts',
    body: { bundle: 'content: fixture' },
    status: 200,
    effects: [{ sends: ['POST registry/entries/@acme/weather/versions/1.0.0/artifacts'] }],
  },
  'a version is described anew': {
    method: 'put',
    path: '/entries/@acme%2Fweather/versions/1.0.0',
    body: { description: 'changed' },
    status: 200,
    effects: [{ sends: ['PUT registry/entries/@acme/weather/versions/1.0.0'] }],
  },
  'a version is deleted': {
    method: 'delete',
    path: '/entries/@acme%2Fweather/versions/1.0.0',
    status: 200,
    effects: [{ sends: ['DELETE registry/entries/@acme/weather/versions/1.0.0'] }],
  },
  'a server is installed': {
    method: 'post',
    path: '/install',
    body: {
      serverName: 'forecast',
      registryEntryName: '@acme/weather',
      registryEntryVersion: '1.0.0',
      credentials: { API_KEY: 'fixture-value' },
    },
    status: 201,
    effects: [
      { sends: PULL_SECRETS },
      { sends: ['POST secrets/forecast-credentials'] },
      {
        sends: ['POST mcpservers/forecast'],
        undo: ['DELETE secrets/forecast-credentials'],
      },
    ],
    completes: REPORTED('weather'),
  },
  'a recipe is installed': {
    method: 'post',
    path: '/install-recipe',
    body: {
      recipeName: 'summary',
      registryEntryName: '@acme/report',
      registryEntryVersion: '1.0.0',
    },
    status: 201,
    effects: [{ sends: PULL_SECRETS }, { sends: ['POST workflowrecipes/summary'] }],
    completes: REPORTED('report'),
  },
  'a hook is installed': {
    method: 'post',
    path: '/install-hook',
    body: {
      hostRef: 'scribe',
      hookName: 'fresh-guard',
      registryEntryName: '@acme/guard',
      registryEntryVersion: '1.0.0',
    },
    status: 201,
    effects: [
      { sends: ['POST llmhooks/fresh-guard'] },
      { sends: ['PUT hosts/scribe'], undo: ['DELETE llmhooks/fresh-guard'] },
    ],
    completes: REPORTED('guard'),
  },
  'a server is upgraded': {
    method: 'post',
    path: '/upgrade',
    body: {
      serverName: 'weather',
      registryEntryName: '@acme/weather',
      registryEntryVersion: '2.0.0',
      credentials: { API_KEY: 'fixture-value-2' },
    },
    status: 200,
    effects: [
      { sends: PULL_SECRETS },
      { sends: ['PUT secrets/weather-credentials'] },
      { sends: ['PUT mcpservers/weather'], undo: ['PUT secrets/weather-credentials'] },
    ],
    completes: REPORTED('weather'),
  },
  'a recipe is upgraded': {
    method: 'post',
    path: '/upgrade-recipe',
    body: {
      recipeName: 'report',
      registryEntryName: '@acme/report',
      registryEntryVersion: '2.0.0',
    },
    status: 200,
    effects: [{ sends: PULL_SECRETS }, { sends: ['PUT workflowrecipes/report'] }],
    completes: REPORTED('report'),
  },
  'a hook is upgraded': {
    method: 'post',
    path: '/upgrade-hook',
    body: {
      hookName: 'guard',
      registryEntryName: '@acme/guard',
      registryEntryVersion: '2.0.0',
    },
    status: 200,
    effects: [{ sends: ['PUT llmhooks/guard'] }],
    completes: ['PUT hosts/guarded', ...REPORTED('guard')],
  },
  'a server is removed': {
    method: 'delete',
    path: '/uninstall/weather',
    status: 200,
    effects: [{ sends: ['PUT contexts/office'] }],
    completes: ['DELETE secrets/weather-credentials', 'DELETE mcpservers/weather'],
  },
  'a recipe is removed': {
    method: 'delete',
    path: '/uninstall/report?type=recipe',
    status: 200,
    effects: [{ sends: ['DELETE workflowrecipes/report'] }],
  },
  'the keys are listed': {
    method: 'get',
    path: '/keys',
    status: 200,
    effects: [EXCHANGE, { sends: ['GET registry/org/acme/keys'] }],
  },
  'the images are listed': {
    method: 'get',
    path: '/images',
    status: 200,
    effects: [EXCHANGE, { sends: ['GET registry/org/acme/images'] }],
  },
  'a key is created': {
    method: 'post',
    path: '/keys',
    body: { description: 'fixture', scopes: ['registry:read'], expiresInDays: 7 },
    status: 201,
    effects: [EXCHANGE, { sends: ['POST registry/org/acme/keys'] }],
  },
  'a key is revoked': {
    method: 'delete',
    path: '/keys/fixture-key-id',
    status: 204,
    effects: [EXCHANGE, { sends: ['DELETE registry/org/acme/keys/fixture-key-id'] }],
  },
  'a grant is given': {
    method: 'post',
    path: '/grants',
    body: { pluginName: '@acme/weather', granteeOrg: 'other' },
    status: 201,
    effects: [{ sends: ['POST registry/org/acme/grants'] }],
  },
  'a grant is taken back': {
    method: 'delete',
    path: '/grants/fixture-grant-id',
    status: 204,
    effects: [{ sends: ['DELETE registry/org/acme/grants/fixture-grant-id'] }],
  },
} satisfies Record<string, Write>

/** Installs that write Secrets of their own. They are not part of the recording. */
const WITH_SECRETS: Record<string, Write & { firstSecret?: true }> = {
  'a hook with a Secret is installed': {
    ...WRITES['a hook is installed'],
    body: { ...WRITES['a hook is installed'].body, credentials: { API_KEY: 'fixture-value' } },
    effects: [
      { sends: ['POST secrets/fresh-guard-creds'] },
      { sends: ['POST llmhooks/fresh-guard'], undo: ['DELETE secrets/fresh-guard-creds'] },
    ],
    completes: ['PUT hosts/scribe', ...REPORTED('guard')],
  },
  'a server with an OAuth client is installed': {
    ...WRITES['a server is installed'],
    body: {
      serverName: 'mail',
      registryEntryName: '@acme/mail',
      registryEntryVersion: '1.0.0',
      credentials: { API_KEY: 'fixture-value' },
      oauth: {
        scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
        grantScope: 'user',
        secret: { mode: 'managed', clientId: 'fixture-id', clientSecret: 'fixture-value' },
      },
    },
    effects: [
      { sends: PULL_SECRETS },
      { sends: ['POST secrets/mail-credentials'] },
      { sends: ['POST secrets/mail-oauth-client'], undo: ['DELETE secrets/mail-credentials'] },
      {
        sends: ['POST mcpservers/mail'],
        undo: ['DELETE secrets/mail-credentials', 'DELETE secrets/mail-oauth-client'],
      },
    ],
    completes: REPORTED('mail'),
  },
  'a server gets its first Secret in an upgrade': {
    ...WRITES['a server is upgraded'],
    firstSecret: true,
    effects: [
      { sends: PULL_SECRETS },
      { sends: ['POST secrets/weather-credentials'] },
      { sends: ['PUT mcpservers/weather'], undo: ['DELETE secrets/weather-credentials'] },
    ],
  },
}
const EFFECTS_WITH_SECRETS = Object.entries(WITH_SECRETS).flatMap(([name, { effects }]) =>
  effects.map(({ sends }, index) => [name, sends.at(-1)!, index] as const)
)
const EFFECTS_OF_INSTALLS = Object.entries<Write>({ ...WRITES, ...WITH_SECRETS })
  .filter(([, { path }]) => path.startsWith('/install'))
  .flatMap(([name, write]) =>
    write.effects.map(({ sends }, index) => [name, sends.at(-1)!, write, index] as const)
  )
type WriteName = keyof typeof WRITES
const WRITE_NAMES = Object.keys(WRITES) as WriteName[]
const EFFECTS = WRITE_NAMES.flatMap(name =>
  WRITES[name].effects.map(({ sends }, index) => [name, sends.at(-1)!, index] as const)
)

/** How a check asks whether somebody still is an administrator. */
const CHECK = 'SELECT control_admin_revoked_tokens'
/** A check reads this right before, in a statement of its own. */
const CHECK_BEGINS = 'SELECT identity_authority'
/** What a check has to come before. The machine token is only needed to read. */
const SENT = /^((POST|PUT|PATCH|DELETE) (?!registry\/oauth\/token)\S+\/|GET registry\/org\/)/
const UUID = /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g
const TIME = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g
const PUBLIC_KEY = /-----BEGIN PUBLIC KEY-----[^-]*-----END PUBLIC KEY-----\n?/g

/** Runs what somebody else does meanwhile, which is no part of the watched request. */
const elsewhere = AsyncLocalStorage.snapshot()

describeRealPostgres('what administrators do with the Registry', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let floors: string
  let owner: Pool
  let serving: Pool
  let app: Express
  const cluster = new WritableKubernetesApi()
  cluster.tellsTime = true
  const registry = new RegistryStandIn()
  const keys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })

  /** What a request has asked the database, the cluster and the Registry, in order. */
  let steps: string[] = []
  /** Runs once, right after the first step that matches, or after a later one. */
  let after: { step: string; time?: number; act: () => Promise<unknown> } | undefined

  /** Runs once, right before the next statement with this name. */
  let before: { step: string; act: () => Promise<unknown> } | undefined

  async function passed(step: string) {
    steps.push(step)
    if (after?.step !== step) return
    const { time = 1, act } = after
    after = time > 1 ? { ...after, time: time - 1 } : undefined
    if (time === 1) await elsewhere(act)
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    const database = await databases.create('admin_registry')
    owner = database.pool
    await runInitDb(owner)

    serving = new Pool({
      connectionString: database.url.toString(),
      options: '-c role=control_api_runtime',
    })
    serving.on('connect', watch)
    vi.spyOn(corePool, 'connect').mockImplementation((() =>
      serving.connect()) as typeof corePool.connect)
    vi.spyOn(corePool, 'query').mockImplementation((async (...args: [string, unknown[]?]) => {
      const client = await serving.connect()
      try {
        return await client.query(...args)
      } finally {
        client.release()
      }
    }) as typeof corePool.query)
    vi.spyOn(rateLimitPool, 'query').mockImplementation(((...args: [string, unknown[]?]) =>
      owner.query(...args)) as typeof rateLimitPool.query)

    // The operations on Hosts are recorded over a pool of their own.
    vi.stubEnv('TRACING_INGEST_PG_CONNECTION_STRING', database.url.toString())

    floors = await mkdtemp(join(tmpdir(), 'admin-registry-floor-'))
    await writeFile(join(floors, 'identityAuthority'), 'canonical')
    await writeFile(join(floors, 'deploymentId'), DEPLOYMENT)
    await cluster.start()
    const place = await registry.start()
    const send = globalThis.fetch
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) =>
      send(String(url).replace(config.registryUrl, place), init)
    )
    app = createApp(await cluster.gateway())
  }, 120_000)

  afterAll(async () => {
    try {
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
      await cluster.stop()
      await registry.stop()
      await closeTracingPools()
      if (serving) await endPoolAndWaitForClients(serving)
      await databases?.close(database => adminPool.query(`DROP DATABASE IF EXISTS ${database}`))
      if (floors) await rm(floors, { recursive: true, force: true })
    } finally {
      await adminPool?.end()
    }
  })

  /** Tells each statement of a connection as its verb and its table, or the word after it. */
  function watch(client: PoolClient) {
    const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>
    client.query = (async (text: string, ...rest: unknown[]) => {
      const [verb, next = ''] = text.match(/\w+/g) ?? []
      const table = /\b(?:FROM|INTO|UPDATE)\s+(\w+)/i.exec(text)?.[1]
      const step = `${verb} ${table ?? next}`.trim()
      if (before?.step === step) {
        const { act } = before
        before = undefined
        await elsewhere(act)
      }
      const result = await query(text, ...rest)
      await passed(step)
      return result
    }) as typeof client.query
  }

  beforeEach(prepare)
  async function prepare() {
    config.identityFloorDir = floors
    after = before = undefined
    await owner.query(
      'TRUNCATE users, control_admin_users, registry_connection, rate_limit_buckets CASCADE'
    )
    invalidateRegistryIdentityCaches()
    await record('canonical')

    registry.reset()
    registry.afterCall = passed
    for (const version of ['1.0.0', '2.0.0']) {
      const catalog = (name: string, entry: object) =>
        registry.entries.set(`${name}@${version}`, {
          id: randomUUID(),
          name,
          version,
          owner_type: 'org',
          trust_level: 'mid',
          status: 'published',
          visibility: 'public',
          ...entry,
        })
      catalog('@acme/weather', {
        entry_type: 'mcp-server',
        server_mode: 'local',
        transport: 'streamableHttp',
        mcp_server_meta: {
          imageRef: `${HOST}/acme/weather:${version}`,
          port: 3000,
          credentialSchema: { required: true, authType: 'api-key', keys: [{ name: 'API_KEY' }] },
        },
      })
      catalog('@acme/mail', {
        entry_type: 'mcp-server',
        server_mode: 'local',
        transport: 'streamableHttp',
        mcp_server_meta: {
          imageRef: `${HOST}/acme/mail:${version}`,
          port: 3000,
          credentialSchema: { required: true, authType: 'api-key', keys: [{ name: 'API_KEY' }] },
          oauth: { provider: 'google', scopes: [] },
        },
      })
      catalog('@acme/report', {
        entry_type: 'recipe',
        recipe_meta: { recipeYaml: JSON.stringify({ spec: recipe(version) }) },
      })
      catalog('@acme/guard', {
        entry_type: 'llm-hook',
        hook_meta: {
          target: { image: { ref: HOOK_IMAGE(version[0]!), port: 8080 } },
          lifecyclePoints: ['preCall'],
        },
      })
    }

    cluster.reset()
    cluster.seed('mcpservers', SERVERS, 'weather', {
      metadata: installed(SERVERS, 'weather'),
      spec: {
        image: `${HOST}/acme/weather:1.0.0`,
        transport: { type: 'streamableHttp', port: 3000 },
        envSecret: { name: 'weather-credentials', keys: [] },
      },
    })
    cluster.seed('secrets', SERVERS, 'weather-credentials', {
      metadata: { ...installed(SERVERS, 'weather'), name: 'weather-credentials' },
      type: 'Opaque',
      stringData: { API_KEY: 'fixture-value-before' },
    })
    cluster.seed('contexts', config.contextsNamespace, 'office', {
      spec: { contextId: 'office', mcpServers: ['weather'] },
    })
    cluster.seed('workflowrecipes', RECIPES, 'report', {
      metadata: installed(RECIPES, 'report'),
      spec: recipe('1.0.0'),
    })
    cluster.seed('llmhooks', HOOKS, 'guard', {
      metadata: installed(HOOKS, 'guard'),
      spec: {
        target: { image: { ref: HOOK_IMAGE('1'), port: 8080 } },
        lifecyclePoints: ['preCall'],
      },
    })
    cluster.seed('hosts', HOSTS, 'scribe', { spec: { host: 'scribe', contextRef: 'office' } })
    cluster.seed('hosts', HOSTS, 'guarded', {
      spec: {
        host: 'guarded',
        contextRef: 'office',
        guardrails: { hooks: { preCall: [{ id: 'guard', digest: 'sha256:old' }] } },
      },
    })
    cluster.afterCall = passed
    steps = []
  }

  // ── The deployment and its people ─────────────────────────────────────────

  const recipe = (version: string) => ({
    workloads: [{ id: 'svc', type: 'deployment', image: `${HOST}/acme/report:${version}` }],
  })

  /** Which accounts administer the deployment, with the rules of the database for them. */
  async function record(mode: 'legacy' | 'canonical') {
    const client = await owner.connect()
    try {
      await client.query('BEGIN')
      await client.query('DELETE FROM identity_authority')
      await client.query(
        `INSERT INTO identity_authority (singleton, mode, setup_state, deployment_id)
         VALUES (true, $1, 'initialized', $2)`,
        [mode, mode === 'canonical' ? DEPLOYMENT : null]
      )
      if (mode === 'canonical') await publishCanonicalConstraints(client)
      else {
        await client.query('DROP INDEX users_email_binding_key')
        await client.query('DROP TRIGGER users_admin_generation_guard ON users')
        await client.query(
          'ALTER TABLE control_admin_users DROP CONSTRAINT control_admin_users_sealed'
        )
      }
      await client.query('COMMIT')
    } finally {
      client.release()
    }
  }

  async function administrator(): Promise<Who> {
    const result = await owner.query<{ id: string }>(
      'INSERT INTO users (email, is_administrator) VALUES ($1, true) RETURNING id',
      [`fixture-${randomUUID()}@example.test`]
    )
    return signIn(result.rows[0]!.id)
  }

  /** A new session of somebody who is an administrator now. */
  async function signIn(id: string): Promise<Who> {
    const result = await owner.query<{ generation: string }>(
      'SELECT admin_authority_generation::text AS generation FROM users WHERE id = $1',
      [id]
    )
    return { id, token: signCanonicalAdminToken(id, result.rows[0]!.generation) }
  }

  /** Changes the deployment to the old accounts and signs one of them in. */
  async function legacyAdministrator(): Promise<Who> {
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

  const setAdministrator = async ({ id }: Who, is: boolean) => {
    await owner.query('UPDATE users SET is_administrator = $2 WHERE id = $1', [id, is])
  }
  const demote = (who: Who) => setAdministrator(who, false)
  const promote = (who: Who) => setAdministrator(who, true)

  /** The connection that `who` has made, as far as `state` says. */
  async function connection({ id }: Who, state: Write['begins'] | 'connected' = 'connected') {
    if (state === 'disconnected') return
    const { publicKey: publicKeyPem, privateKey: privateKeyPem } = keys
    const deployment = registry.deployed({
      org: 'acme',
      publicKey: publicKeyPem,
      designatedAdmin: id,
      claimed: state === 'connected',
    })
    await upsertPendingConnection({
      deploymentId: deployment.id,
      keyId: deployment.keyId,
      publicKeyPem,
      privateKeyPem,
      requestedOrgName: 'acme',
      contactEmail: 'fixture@example.test',
      registryUrl: config.registryUrl,
      status: state === 'pending' ? 'pending' : 'approved',
    })
    if (state === 'connected') {
      await markConnected({
        deploymentId: deployment.id,
        clientId: deployment.id,
        clientSecret: deployment.secret!,
        orgName: 'acme',
      })
    }
  }

  /** Sends now: supertest waits for the first `then`. */
  const send = ({ method, path, body }: Call, { token }: Who, router = '/admin/registry') =>
    request(app)
      [method](`/api/v1${router}${path}`)
      .set('Cookie', `${CONTROL_UI_ADMIN_SESSION_COOKIE}=${token}`)
      .send(body)
      .then(answer => answer)
  const VOUCHER: Call = { method: 'post', path: '/registry/identity-voucher' }
  const CONNECT: Call = WRITES['the installation is connected']
  const DISCONNECT: Call = { method: 'delete', path: '/connect' }
  const KEYS: Call = { method: 'get', path: '/keys' }

  const sent = () => steps.filter(step => SENT.test(step))
  const nothingIsLeft = () => new Promise(resolve => setTimeout(resolve, 50))

  /** What control-api writes on an object that it installed. */
  const installed = (namespace: string, name: string) => ({
    name,
    namespace,
    labels: { 'clerum.io/managed-by': 'control-api' },
    annotations: {
      'clerum.io/catalog-id': `@acme/${name}`,
      'clerum.io/catalog-version': '1.0.0',
    },
  })

  /** An administrator of `kind` in the state in which `write` begins. */
  async function ready(
    write: Write & { firstSecret?: true },
    kind: () => Promise<Who> = administrator
  ) {
    const who = await kind()
    if (write.firstSecret) {
      // The installed version needs no Secret, so the server names none.
      cluster.remove('secrets', SERVERS, 'weather-credentials')
      cluster.seed('mcpservers', SERVERS, 'weather', {
        metadata: installed(SERVERS, 'weather'),
        spec: {
          image: `${HOST}/acme/weather:1.0.0`,
          transport: { type: 'streamableHttp', port: 3000 },
        },
      })
    }
    await connection(who, write.begins)
    steps = []
    registry.requests.length = 0
    return who
  }

  // The header shows that the common handler has answered, which also writes the log.
  const STALE = expect.objectContaining({
    status: 401,
    headers: expect.objectContaining({ 'cache-control': 'no-store' }),
    body: expect.objectContaining({ error: 'admin_proof_stale' }),
  })

  // ── The whole way ─────────────────────────────────────────────────────────

  it('a unified administrator can connect, install and disconnect', async () => {
    const admin = await administrator()
    const state = async () => (await send({ method: 'get', path: '/connect' }, admin)).body.state
    expect(await state()).toBe('disconnected')
    expect((await send(CONNECT, admin)).body).toMatchObject({ state: 'connected', org: 'acme' })
    expect(await state()).toBe('connected')

    // Who connects owns the organization.
    expect((await send(WRITES['a key is created'], admin)).status).toBe(201)
    expect((await send(WRITES['a server is installed'], admin)).status).toBe(201)
    expect(cluster.writes).toContain('POST mcpservers/forecast')
    const voucher = await send(VOUCHER, admin, '')
    expect(voucher.status).toBe(200)

    expect((await send(DISCONNECT, admin)).status).toBe(204)
    expect(await state()).toBe('disconnected')
    expect((await send(KEYS, admin)).body).toEqual({ error: 'registry_auth_disabled' })
    expect((await send(VOUCHER, admin, '')).status).toBe(500)
    // The catalog can still be read, but there is no credential for a new image.
    steps = []
    expect(await send(WRITES['a server is upgraded'], admin)).toMatchObject({
      status: 409,
      body: { reason: 'registry_not_connected' },
    })
    expect(sent()).toEqual([])

    // The Registry keeps the organization, so its name is taken.
    expect(await send(CONNECT, admin)).toMatchObject({
      status: 409,
      body: { error: 'org_name_taken' },
    })
    const again = { ...CONNECT, body: { ...CONNECT.body, requested_org_name: 'acme-two' } }
    expect((await send(again, admin)).body).toMatchObject({ state: 'connected', org: 'acme-two' })
    expect((await send(KEYS, admin)).body).toEqual({ org: 'acme-two', keys: [] })

    // The Registry only ever got to know the id of the member.
    const subjects = [voucher.body.voucher as string, ...registry.requests.flatMap(tokensOf)].map(
      token => (jwt.decode(token) as jwt.JwtPayload).sub
    )
    expect(subjects.length).toBeGreaterThan(6)
    expect(new Set(subjects)).toEqual(new Set([admin.id]))
  })

  it.each(WRITE_NAMES)('%s by an administrator with a member account', name =>
    expectWritten(WRITES[name])
  )

  async function expectWritten(write: Write) {
    const admin = await ready(write)
    const errors = await errorsOfTheRun(async () => {
      const answer = await send(write, admin)
      expect(answer.status, JSON.stringify(answer.body)).toBe(write.status)
      const all = [...write.effects.flatMap(({ sends }) => sends), ...(write.completes ?? [])]
      await vi.waitFor(() => expect(sent()).toEqual(all))
    })
    expect(errors).toEqual([])
  }

  // ── Old accounts ──────────────────────────────────────────────────────────

  /** The tokens that control-api has signed for a request. */
  function tokensOf({ headers, body }: RegistryRequest): string[] {
    const { pop, voucher } = (body ?? {}) as { pop?: string; voucher?: string }
    return [headers.dpop, pop, voucher].filter(token => token !== undefined)
  }

  /** A request without what differs in every run. A token is told by what it says. */
  function told(one: RegistryRequest, { id }: Who) {
    const now = Math.floor(Date.now() / 1000)
    let text = JSON.stringify({ ...one, path: decodeURIComponent(one.path) })
    for (const token of tokensOf(one)) {
      const { header, payload } = jwt.decode(token, { complete: true })!
      const { exp, ...claims } = payload as jwt.JwtPayload
      const seconds = Math.round((exp! - now) / 10) * 10
      text = text.replace(`"${token}"`, JSON.stringify({ header, claims, seconds }))
    }
    text = text
      .replaceAll(id, 'the administrator')
      .replace(/Basic [\w+/=]+/g, client => Buffer.from(client.slice(6), 'base64').toString())
    return comparable(JSON.parse(text))
  }
  const comparable = (value: unknown) =>
    JSON.parse(
      JSON.stringify(value, (_key, part: unknown) =>
        typeof part === 'string'
          ? part.replace(UUID, 'uuid').replace(TIME, 'time').replace(PUBLIC_KEY, 'a public key')
          : part
      )
    ) as unknown

  it.each(WRITE_NAMES)(
    'with old accounts the Registry gets the same requests as before: %s',
    async name => {
      const write: Write = WRITES[name]
      const admin = await ready(write, legacyAdministrator)
      const { status, body } = await send(write, admin)
      const all = [...write.effects.flatMap(({ sends }) => sends), ...(write.completes ?? [])]
      await vi.waitFor(() => expect(sent()).toEqual(all))
      const recorded = JSON.parse(await readFile(OLD_ACCOUNTS, 'utf8')) as Record<string, unknown>
      expect({
        answer: comparable({ status, body }),
        registry: registry.requests.map(one => told(one, admin)),
        cluster: [...cluster.writes],
      }).toEqual(recorded[name])
    }
  )

  // ── Demoted a moment before ───────────────────────────────────────────────

  it.each(EFFECTS)(
    'nothing is sent to the Registry or the cluster for somebody demoted a moment before: %s, %s',
    (name, _what, index) => expectNothingSent(WRITES[name], index)
  )

  describe('with a public address of its own', () => {
    const { oauthCallbackBaseUrl } = config
    beforeEach(() => {
      config.oauthCallbackBaseUrl = 'https://control.example.test'
    })
    afterEach(() => {
      config.oauthCallbackBaseUrl = oauthCallbackBaseUrl
    })
    it.each(Object.keys(WITH_SECRETS))('%s by an administrator with a member account', name =>
      expectWritten(WITH_SECRETS[name]!)
    )

    it.each(EFFECTS_WITH_SECRETS)(
      'no Secret is left for somebody demoted a moment before: %s, %s',
      (name, _what, index) => expectNothingSent(WITH_SECRETS[name]!, index)
    )

    it.each(EFFECTS_OF_INSTALLS)(
      'an install can be repeated after the database has failed in a check: %s, %s',
      async (_name, _what, write, index) => {
        const { admin, answer } = await stoppedAt(write, index, async () => {
          throw new Error('Connection terminated unexpectedly')
        })
        // Nothing is left, so nobody is sent to repair something.
        expect(answer).toMatchObject({ status: 500, body: { error: 'Internal Server Error' } })
        expect((await send(write, admin)).status).toBe(write.status)
      }
    )
  })

  async function expectNothingSent(write: Write, index: number) {
    expect((await stoppedAt(write, index, demote)).answer).toEqual(STALE)
  }

  /** Lets `act` happen in the check of this effect, and expects that it is not sent. */
  async function stoppedAt(write: Write, index: number, act: (admin: Who) => Promise<unknown>) {
    const { sends, undo = [] } = write.effects[index]!
    const earlier = write.effects.slice(0, index).flatMap(effect => effect.sends)

    // Where the check of this effect begins, found in a run that succeeds.
    expect((await send(write, await ready(write))).status).toBe(write.status)
    const first = steps.indexOf(sends[0]!, positionAfter(earlier))
    const check = steps.lastIndexOf(CHECK, first)
    const begins = steps.slice(0, check).filter(step => step === CHECK_BEGINS).length
    // Nothing comes between, except in the pass for the pull credential: requests that
    // come together share it, so it is checked before it starts.
    expect(steps.slice(check + 1, first)).toEqual(sends === PULL_SECRETS ? PASS_BEGINS : [])
    // Let the reports of that run arrive before the next one is watched.
    await nothingIsLeft()

    await prepare()
    const admin = await ready(write)
    after = { step: CHECK_BEGINS, time: begins, act: () => act(admin) }
    const answer = await send(write, admin)
    expect(after).toBeUndefined()
    await nothingIsLeft()
    expect(sent()).toEqual([...earlier, ...undo])
    return { admin, answer }
  }

  /** The place in `steps` after all of these, in their order. */
  function positionAfter(names: string[]): number {
    return names.reduce((position, name) => steps.indexOf(name, position) + 1, 0)
  }

  // A new key is the exception: it is shown to somebody, see "a key minted during a demotion".
  const COMPLETED = WRITE_NAMES.filter(name => name !== 'a key is created')
  it.each(COMPLETED)('%s to the end although the person is demoted after it', async name => {
    const write: Write = WRITES[name]
    const last = write.effects.at(-1)!.sends.at(-1)!
    const admin = await ready(write)
    after = { step: last, time: 1, act: () => demote(admin) }
    expect((await send(write, admin)).status).toBe(write.status)
    expect(after).toBeUndefined()
    const all = [...write.effects.flatMap(({ sends }) => sends), ...(write.completes ?? [])]
    await vi.waitFor(() => expect(sent()).toEqual(all))
  })

  describe('a hook with an image of the Registry', () => {
    const { sandboxUiNamespace } = config
    const hooks = ['a hook is installed', 'a hook is upgraded'] as const
    beforeEach(() => {
      // A pull credential is only kept in the namespaces of the workloads.
      config.sandboxUiNamespace = HOOKS
      for (const entry of registry.entries.values()) {
        const target = { image: { ref: `${HOST}/acme/guard@sha256:${'3'.repeat(64)}`, port: 8080 } }
        if (entry.name === '@acme/guard') entry.hook_meta = { target, lifecyclePoints: ['preCall'] }
      }
    })
    afterEach(() => {
      config.sandboxUiNamespace = sandboxUiNamespace
    })

    it.each(hooks)('gets no pull credential for somebody demoted before: %s', async name => {
      const write: Write = WRITES[name]
      const admin = await ready(write)
      expect((await send(write, admin)).status).toBe(write.status)
      expect(sent().slice(0, PULL_SECRETS.length)).toEqual(PULL_SECRETS)
      const check = steps.lastIndexOf(CHECK, steps.indexOf(PULL_CREDENTIAL))
      const begins = steps.slice(0, check).filter(step => step === CHECK_BEGINS).length
      await nothingIsLeft()

      cluster.remove('llmhooks', HOOKS, 'fresh-guard')
      for (const namespace of [SERVERS, RECIPES, HOOKS]) {
        cluster.remove('secrets', namespace, 'evenfire-registry-pull')
      }
      steps = []
      after = { step: CHECK_BEGINS, time: begins, act: () => demote(admin) }
      expect(await send(write, admin)).toEqual(STALE)
      expect(sent()).toEqual([])
    })

    it.each(hooks)('has an unknown result without an answer for its credential: %s', async name => {
      await expectUnknown(WRITES[name], PULL_SECRETS[1]!)
      expect(sent()).toEqual(PULL_SECRETS.slice(0, 2))
    })
  })

  const { adminKubernetesWriteTimeoutMs } = config
  afterEach(() => {
    config.adminKubernetesWriteTimeoutMs = adminKubernetesWriteTimeoutMs
  })
  /** Kubernetes carries this call out, but never answers it. */
  async function sendUnanswered(write: Write, call: string) {
    config.adminKubernetesWriteTimeoutMs = 100
    const admin = await ready(write)
    cluster.afterCall = async made => {
      await passed(made)
      if (made === call) await new Promise(() => {})
    }
    return send(write, admin)
  }
  const expectUnknown = async (write: Write, call: string) =>
    expect(await sendUnanswered(write, call)).toMatchObject({
      status: 504,
      body: { error: 'kubernetes_write_unknown' },
    })

  it.each([
    'a server is installed',
    'a recipe is installed',
    'a server is upgraded',
    'a recipe is upgraded',
  ] as const)('%s no further when Kubernetes does not answer for the credential', async name => {
    await expectUnknown(WRITES[name], PULL_SECRETS[1]!)
    expect(sent()).toEqual(PULL_SECRETS.slice(0, 2))
  })

  it.each([
    ['a server is installed', 'POST mcpservers/forecast', 503],
    ['a hook is installed', 'POST llmhooks/fresh-guard', 503],
    ['a recipe is installed', 'POST workflowrecipes/summary', 504],
    ['a recipe is removed', 'DELETE workflowrecipes/report', 503],
    ['a server is removed', 'PUT contexts/office', 503],
  ] as const)(
    'nothing is undone when Kubernetes does not answer: %s',
    async (name, call, status) => {
      const answer = await sendUnanswered(WRITES[name], call)
      expect(answer.status, JSON.stringify(answer.body)).toBe(status)
      expect(sent().at(-1)).toBe(call)
      expect(sent().filter(step => step === call)).toHaveLength(1)
    }
  )

  it.each(['/uninstall/absent', '/uninstall/absent?type=recipe'])(
    'a removal that finds nothing is checked as well: %s',
    async path => {
      const admin = await administrator()
      steps = []
      const errors = await errorsOfTheRun(async () => {
        const answer = await send({ method: 'delete', path }, admin)
        expect(answer).toMatchObject({ status: 200, body: { deleted: [] } })
      })
      expect(errors).toEqual([])

      const time = steps.filter(step => step === CHECK_BEGINS).length
      after = { step: CHECK_BEGINS, time, act: () => demote(admin) }
      expect(await send({ method: 'delete', path }, admin)).toEqual(STALE)
      expect(after).toBeUndefined()
      expect(sent()).toEqual([])
    }
  )

  it('a download is not handed to somebody who was demoted during it', async () => {
    const bundle = '/entries/@acme%2Fweather/versions/1.0.0/bundle'
    const admin = await ready({ method: 'get', path: bundle, status: 200, effects: [] })
    // The first request of a connection fetches a token for the machine.
    await mintToken()
    const call: Call = { method: 'get', path: bundle }
    expect(await send(call, admin)).toMatchObject({ status: 200, type: 'application/yaml' })

    after = {
      step: 'GET registry/entries/@acme/weather/versions/1.0.0/bundle',
      act: () => demote(admin),
    }
    expect(await send(call, admin)).toEqual(STALE)
  })

  // ── Connecting ────────────────────────────────────────────────────────────

  it('another administrator finishes a connection whose claim was refused', async () => {
    const admin = await administrator()
    const other = await administrator()
    after = { step: 'POST registry/deployments/register', act: () => demote(admin) }
    expect(await send(CONNECT, admin)).toEqual(STALE)
    expect(await getRegistryConnection()).toMatchObject({ status: 'approved' })

    const finished = await send(WRITES['a connection that got stuck is finished'], other)
    expect(finished.body).toMatchObject({ state: 'connected', org: 'acme' })
  })

  it('keeps the credentials of a claim although the person was demoted during it', async () => {
    const admin = await administrator()
    after = { step: 'POST registry/deployments/claim', act: () => demote(admin) }
    expect((await send(CONNECT, admin)).status).toBe(200)
    expect(await isRegistryAuthActive()).toBe(true)
  })

  // ── Disconnecting ─────────────────────────────────────────────────────────

  it.each([
    ['a unified administrator', administrator],
    ['an old account', legacyAdministrator],
  ])('disconnecting works without the Registry: %s', async (_who, kind) => {
    const admin = await kind()
    await connection(admin)
    expect((await send(KEYS, admin)).status).toBe(200)

    registry.silent = true
    registry.requests.length = 0
    expect((await send(DISCONNECT, admin)).status).toBe(204)
    expect(registry.requests).toEqual([])
    expect((await owner.query('SELECT 1 FROM registry_connection')).rows).toEqual([])
    expect(await isRegistryAuthActive()).toBe(false)
    // Without a connection there is no token for the machine, and none is asked for.
    expect(await mintToken()).toBe('')
  })

  it('somebody demoted a moment before does not disconnect', async () => {
    const admin = await administrator()
    await connection(admin)
    after = { step: 'BEGIN', act: () => demote(admin) }
    expect(await send(DISCONNECT, admin)).toEqual(STALE)
    expect(await isRegistryAuthActive()).toBe(true)
  })

  it('disconnecting ends what another request reads before the commit', async () => {
    const admin = await administrator()
    await connection(admin)
    // The deletion is not committed yet, so this one still finds the connection.
    const read = async () =>
      expect(await getRegistryConnection()).toMatchObject({ orgName: 'acme' })
    after = {
      step: 'DELETE registry_connection',
      act: async () => {
        before = { step: 'COMMIT', act: read }
      },
    }
    expect((await send(DISCONNECT, admin)).status).toBe(204)
    expect([after, before]).toEqual([undefined, undefined])
    expect(await getRegistryConnection()).toBeNull()
  })

  // ── The voucher ───────────────────────────────────────────────────────────

  it('the voucher route re-checks the proof after signing and before responding', async () => {
    const admin = await administrator()
    await connection(admin)
    const good = await send(VOUCHER, admin, '')
    expect(jwt.decode(good.body.voucher as string)).toEqual({
      iss: 'control-api',
      aud: 'registry-api',
      sub: admin.id,
      jti: expect.any(String),
      exp: expect.any(Number),
    })

    // The guard has begun its check, and the one after signing begins the second.
    after = { step: CHECK_BEGINS, time: 2, act: () => demote(admin) }
    expect(await send(VOUCHER, admin, '')).toEqual(STALE)
    expect(after).toBeUndefined()
  })

  // ── The tokens of users ───────────────────────────────────────────────────

  const exchanges = () => steps.filter(step => step === 'POST registry/user/exchange').length
  /** The tokens with which the keys were asked for. */
  const usedTokens = () =>
    registry.requests
      .filter(({ path }) => path.includes('/keys'))
      .map(({ headers }) => headers.authorization)

  it('the user-token cache is keyed by person, generation and connection', async () => {
    const admin = await administrator()
    await connection(admin)
    expect((await send(KEYS, admin)).status).toBe(200)
    expect((await send(KEYS, admin)).status).toBe(200)
    // Another session of the same person, with the same rights.
    expect((await send(KEYS, await signIn(admin.id))).status).toBe(200)
    expect(exchanges()).toBe(1)

    // Another person. The Registry knows them, but they do not own the organization.
    expect((await send(KEYS, await administrator())).status).toBe(403)
    expect(exchanges()).toBe(2)

    // The same person, promoted once more.
    await demote(admin)
    await promote(admin)
    const later = await signIn(admin.id)
    expect((await send(KEYS, later)).status).toBe(200)
    expect(exchanges()).toBe(3)

    // Another connection.
    expect((await send(DISCONNECT, later)).status).toBe(204)
    const again = { ...CONNECT, body: { ...CONNECT.body, requested_org_name: 'acme-two' } }
    expect((await send(again, later)).status).toBe(200)
    expect((await send(KEYS, later)).status).toBe(200)
    expect(exchanges()).toBe(4)
    expect(new Set(usedTokens()).size).toBe(4)
  })

  it('a token exchange that finishes after a demotion is discarded', async () => {
    const admin = await administrator()
    await connection(admin)
    after = { step: 'POST registry/user/exchange', act: () => demote(admin) }
    expect(await send(KEYS, admin)).toEqual(STALE)
    expect(usedTokens()).toEqual([])

    await promote(admin)
    expect((await send(KEYS, await signIn(admin.id))).status).toBe(200)
    expect(exchanges()).toBe(2)
    expect(usedTokens()).toHaveLength(1)
  })

  const signOut = async ({ token }: Who) => {
    const { jti, exp } = jwt.decode(token) as jwt.JwtPayload
    await owner.query(
      'INSERT INTO control_admin_revoked_tokens (jti, expires_at) VALUES ($1, to_timestamp($2))',
      [jti, exp]
    )
  }

  it('a token exchange that finishes after the session has ended is not kept', async () => {
    const admin = await administrator()
    await connection(admin)
    after = { step: 'POST registry/user/exchange', act: () => signOut(admin) }
    expect(await send(KEYS, admin)).toEqual(STALE)
    expect(usedTokens()).toEqual([])

    // The person has the same rights, so a token that was kept would be used here.
    expect((await send(KEYS, await signIn(admin.id))).status).toBe(200)
    expect(exchanges()).toBe(2)
  })

  it('a token exchange that finishes after the connection has changed is discarded', async () => {
    const admin = await administrator()
    const other = await administrator()
    await connection(admin)
    after = {
      step: 'POST registry/user/exchange',
      act: async () => expect((await send(DISCONNECT, other)).status).toBe(204),
    }
    expect((await send(KEYS, admin)).status).toBe(500)
    expect(usedTokens()).toEqual([])
  })

  it('an exchange that ends with a signed-out session does not fail another session', async () => {
    const admin = await administrator()
    await connection(admin)
    const other = await signIn(admin.id)
    let second: ReturnType<typeof send> | undefined
    after = {
      step: 'POST registry/user/exchange',
      act: async () => {
        second = send(KEYS, other)
        await signOut(admin)
        await vi.waitFor(() => expect(exchanges()).toBe(2))
      },
    }
    expect(await send(KEYS, admin)).toEqual(STALE)
    expect((await second!).status).toBe(200)
  })

  it('the retry after a Registry 401 checks the proof again', async () => {
    const admin = await administrator()
    await connection(admin)
    expect((await send(KEYS, admin)).status).toBe(200)
    registry.endUserTokens()
    // The Registry does not know the token any more, and a new one is fetched.
    expect((await send(KEYS, admin)).status).toBe(200)
    expect(exchanges()).toBe(2)

    registry.endUserTokens()
    after = { step: 'GET registry/org/acme/keys', act: () => demote(admin) }
    expect(await send(KEYS, admin)).toEqual(STALE)
    expect(exchanges()).toBe(2)
  })

  it.each([
    'an entry is published',
    'an install is reported',
    'files of a version are uploaded',
    'a version is described anew',
    'a version is deleted',
    'a grant is given',
    'a grant is taken back',
  ] as const)('the retry after a Registry 401 checks the proof again: %s', async name => {
    const write: Write = WRITES[name]
    const call = write.effects[0]!.sends[0]!
    const admin = await ready(write)
    registry.answersOnce.set(call, [401, { error: 'invalid_token' }])
    expect((await send(write, admin)).status).toBe(write.status)
    expect(sent()).toEqual([call, call])

    steps = []
    registry.answersOnce.set(call, [401, { error: 'invalid_token' }])
    after = { step: call, act: () => demote(admin) }
    expect(await send(write, admin)).toEqual(STALE)
    expect(sent()).toEqual([call])
  })

  it('a kept token is not used for somebody demoted right before the request', async () => {
    const admin = await administrator()
    await connection(admin)
    expect((await send(KEYS, admin)).status).toBe(200)
    steps = []
    expect((await send(KEYS, admin)).status).toBe(200)
    expect(sent()).toEqual(['GET registry/org/acme/keys'])
    const checked = steps.slice(0, steps.indexOf('GET registry/org/acme/keys'))

    steps = []
    after = {
      step: CHECK_BEGINS,
      time: checked.filter(step => step === CHECK_BEGINS).length,
      act: () => demote(admin),
    }
    expect(await send(KEYS, admin)).toEqual(STALE)
    expect(after).toBeUndefined()
    expect(sent()).toEqual([])
  })

  it('a retry after re-promotion does not use the old token', async () => {
    const admin = await administrator()
    await connection(admin)
    expect((await send(KEYS, admin)).status).toBe(200)
    registry.answersOnce.set('GET registry/org/acme/keys', [401, { error: 'invalid_token' }])
    after = {
      step: 'GET registry/org/acme/keys',
      act: async () => {
        await demote(admin)
        await promote(admin)
      },
    }
    // The session is one of the time before, so it does not come back either.
    expect(await send(KEYS, admin)).toEqual(STALE)
    expect(exchanges()).toBe(1)

    expect((await send(KEYS, await signIn(admin.id))).status).toBe(200)
    expect(exchanges()).toBe(2)
    const [first, repeated, last] = usedTokens()
    expect(repeated).toBe(first)
    expect(last).not.toBe(first)
  })

  // ── The key that the Registry gives back ──────────────────────────────────

  describe('a key minted during a demotion', () => {
    const CREATE = WRITES['a key is created']
    const MINTED = 'POST registry/org/acme/keys'
    const REVOKED = 'DELETE registry/org/acme/keys/key'
    let log: ReturnType<typeof capturePinoOutput>
    beforeEach(() => {
      log = capturePinoOutput()
    })
    afterEach(() => log.restore())

    /** Creates a key as usual, and one while `act` happens during the work of the Registry. */
    async function mintedDuring(act: (admin: Who) => Promise<unknown>) {
      const admin = await ready(CREATE)
      expect(await send(CREATE, admin)).toMatchObject({
        status: 201,
        body: { id: 'key', key: 'fixture-key' },
      })
      expect(sent()).toEqual([...EXCHANGE.sends, MINTED])
      steps = []

      after = { step: MINTED, act: () => act(admin) }
      const answer = await send(CREATE, admin)
      expect(after).toBeUndefined()
      expect(sent()).toEqual([MINTED, REVOKED])
      expect(JSON.stringify(answer.body)).not.toContain('fixture-key')
      expect(log.lines.join('\n')).not.toContain('fixture-key')
      return answer
    }
    const said = (event: string) => log.records().filter(record => record.event === event)
    const databaseIsGone = async () => {
      before = {
        step: CHECK_BEGINS,
        act: async () => {
          throw new Error('Connection terminated unexpectedly')
        },
      }
    }

    it.each([
      ['a demotion', demote, STALE],
      ['a sign-out', signOut, STALE],
      ['a check that fails', databaseIsGone, expect.objectContaining({ status: 500 })],
    ] as const)('is not shown and is revoked: %s', async (_name, act, answer) => {
      expect(await mintedDuring(act)).toEqual(answer)
      expect(said('registry_key_revoked_unseen')).toMatchObject([{ keyId: 'key', org: 'acme' }])
      expect(said('registry_key_not_revoked')).toEqual([])
    })

    it('that is gone already needs no word about it', async () => {
      registry.answersOnce.set(REVOKED, [404, { error: 'not_found' }])
      expect(await mintedDuring(demote)).toEqual(STALE)
      expect(said('registry_key_not_revoked')).toEqual([])
    })

    it.each([
      ['the Registry refuses', 500],
      ['its answer is lost', 0],
    ])('is named when it cannot be revoked: %s', async (_name, status) => {
      registry.answersOnce.set(REVOKED, [status, { error: 'internal' }])
      expect(await mintedDuring(demote)).toMatchObject({
        status: 502,
        body: {
          error: 'registry_key_may_exist',
          keyId: 'key',
          keyPrefix: 'fix',
          message: expect.stringMatching(/not shown.*may still exist/) as unknown,
        },
      })
      expect(said('registry_key_not_revoked')).toMatchObject([
        { level: 50, keyId: 'key', org: 'acme' },
      ])
    })
  })

  // ── The credential for images ─────────────────────────────────────────────

  describe('the pull credential of an earlier connection', () => {
    const NAME = 'evenfire-registry-pull'
    const MADE_FOR = 'clerum.io/pull-key-deployment-id'
    const NAMESPACES = [SERVERS, RECIPES, config.sandboxUiNamespace]
    const OTHER_MINT = 'POST registry/org/acme-two/registry-pull-credential'
    const CONNECT_AGAIN: Call = {
      ...CONNECT,
      body: { ...CONNECT.body, requested_org_name: 'acme-two' },
    }
    const INSTALL = WRITES['a server is installed']
    type Copy = {
      metadata: { uid: string; labels?: object; annotations?: Record<string, string> }
      data: Record<string, string>
    }

    async function copies(namespaces = NAMESPACES): Promise<Copy[]> {
      const gateway = await cluster.gateway()
      return Promise.all(
        namespaces.map(async namespace => (await gateway.getSecret(NAME, namespace)) as Copy)
      )
    }
    /** The key in each copy, without the ones that repeat. */
    function keysIn(found: Copy[]): string[] {
      const read = ({ data }: Copy) => {
        const text = Buffer.from(data['.dockerconfigjson']!, 'base64').toString()
        return (JSON.parse(text) as { auths: Record<string, { password: string }> }).auths[HOST]!
          .password
      }
      return [...new Set(found.map(read))]
    }
    /** Changes a copy the way somebody with access to the cluster would. */
    function put(namespace: string, { metadata, ...content }: Copy, change: object) {
      cluster.seed('secrets', namespace, NAME, {
        ...content,
        metadata: { ...metadata, name: NAME, namespace, ...change },
      })
    }
    const pass = async () => reconcileRegistryPullSecret(await cluster.gateway())
    const deploymentId = async () => (await getRegistryConnection())!.deploymentId

    /** Installs with one organization, then connects as another one. */
    async function connectedAgain() {
      const admin = await administrator()
      await connection(admin)
      expect(await pass()).toBe(true)
      const earlier = await copies()
      expect((await send(DISCONNECT, admin)).status).toBe(204)
      expect((await send(CONNECT_AGAIN, admin)).body).toMatchObject({ org: 'acme-two' })
      steps = []
      return { admin, earlier }
    }

    it('is replaced after connecting as another organization', async () => {
      const { earlier } = await connectedAgain()
      expect(await pass()).toBe(true)
      // Each copy is replaced where it is: no namespace is without one in between.
      expect(sent()).toEqual([OTHER_MINT, ...NAMESPACES.map(() => `PUT secrets/${NAME}`)])
      const now = await copies()
      expect(keysIn(now)).toHaveLength(1)
      expect(keysIn(now)).not.toEqual(keysIn(earlier))
      expect(now.map(({ metadata }) => metadata.uid)).toEqual(
        earlier.map(({ metadata }) => metadata.uid)
      )
      const id = await deploymentId()
      expect(now.map(({ metadata }) => metadata.annotations![MADE_FOR])).toEqual([id, id, id])
    })

    it('is replaced by the first install after connecting, before the server is made', async () => {
      const { admin } = await connectedAgain()
      expect((await send(INSTALL, admin)).status).toBe(201)
      const replaced = [OTHER_MINT, ...NAMESPACES.map(() => `PUT secrets/${NAME}`)]
      expect(sent().slice(0, 4)).toEqual(replaced)
      expect(sent()).toContain('POST mcpservers/forecast')
    })

    it('is not replaced again while the connection is the same', async () => {
      const { admin } = await connectedAgain()
      expect(await pass()).toBe(true)
      const now = await copies()
      steps = []
      for (let times = 0; times < 3; times += 1) expect(await pass()).toBe(true)
      expect((await send(INSTALL, admin)).status).toBe(201)
      expect(sent().filter(step => step.includes('pull'))).toEqual([])
      expect(await copies()).toEqual(now)
    })

    it('is replaced when the same organization name belongs to another connection', async () => {
      const admin = await administrator()
      await connection(admin)
      expect(await pass()).toBe(true)
      const earlier = await copies()
      expect((await send(DISCONNECT, admin)).status).toBe(204)
      // The people who run the Registry have given the name free.
      registry.deployments.length = 0
      expect((await send(CONNECT, admin)).body).toMatchObject({ org: 'acme' })
      expect(await pass()).toBe(true)
      expect(keysIn(await copies())).not.toEqual(keysIn(earlier))
    })

    it('is untouched when it is not ours', async () => {
      const { admin, earlier } = await connectedAgain()
      NAMESPACES.forEach((namespace, index) => put(namespace, earlier[index]!, { labels: {} }))
      const theirs = await copies()
      expect(await pass()).toBe(true)
      expect((await send(INSTALL, admin)).status).toBe(201)
      expect(sent().filter(step => step.includes('pull'))).toEqual([])
      expect(await copies()).toEqual(theirs)
    })

    it('stays next to a copy of somebody else, and an install that needs it says so', async () => {
      const { admin, earlier } = await connectedAgain()
      put(NAMESPACES[1]!, earlier[1]!, { labels: {} })
      const before = await copies()
      // A new key would end the one of the other copy, which may be of this organization.
      expect(await send(INSTALL, admin)).toMatchObject({
        status: 409,
        body: { reason: 'foreign_secret_would_be_revoked' },
      })
      expect(sent()).toEqual([])
      expect(await copies()).toEqual(before)
    })

    it('stays while the installation is disconnected', async () => {
      const admin = await administrator()
      await connection(admin)
      expect(await pass()).toBe(true)
      const earlier = await copies()
      expect((await send(DISCONNECT, admin)).status).toBe(204)
      steps = []
      expect(await pass()).toBe(false)
      expect((await send(INSTALL, admin)).body).toMatchObject({ reason: 'registry_not_connected' })
      expect(sent()).toEqual([])
      expect(await copies()).toEqual(earlier)
    })

    it('is replaced with one key by two replicas at once', async () => {
      await connectedAgain()
      const other = await anotherReplica()
      try {
        expect(await Promise.all([pass(), other.pass()])).toEqual([true, true])
      } finally {
        await other.close()
      }
      expect(sent().filter(step => step === OTHER_MINT)).toHaveLength(1)
      expect(keysIn(await copies())).toHaveLength(1)
    })

    it('is not made for the earlier organization by a replica that comes late', async () => {
      const admin = await administrator()
      await connection(admin)
      const other = await anotherReplica()
      const { now } = Date
      const clock = vi.spyOn(Date, 'now')
      try {
        // From now on it knows the connection and the organization, and has a token.
        expect(await other.pass()).toBe(true)
        expect((await send(DISCONNECT, admin)).status).toBe(204)
        expect((await send(CONNECT_AGAIN, admin)).body).toMatchObject({ org: 'acme-two' })
        // It asks again for both, but still with the token of the earlier connection.
        clock.mockImplementation(() => now() + 61_000)
        steps = []
        expect(await other.pass()).toBe(false)
        expect(steps).toContain('GET registry/whoami')
        expect(sent()).toEqual([])

        expect(await other.pass()).toBe(true)
        expect(sent()).toEqual([OTHER_MINT, ...NAMESPACES.map(() => `PUT secrets/${NAME}`)])
      } finally {
        clock.mockRestore()
        await other.close()
      }
    })

    it('is not made while the Registry takes the installation for another one', async () => {
      const admin = await ready(INSTALL)
      const another = { clientId: randomUUID(), orgName: 'acme', curator: false }
      registry.answersOnce.set('GET registry/whoami', [200, another])
      expect(await send(INSTALL, admin)).toMatchObject({
        status: 409,
        body: { reason: 'registry_connection_changed' },
      })
      expect(sent()).toEqual([])
      expect((await send(INSTALL, admin)).status).toBe(201)
    })

    /** Control API once more, with modules and caches of its own. */
    async function anotherReplica() {
      vi.resetModules()
      const { config: settings } = await import('../src/config.js')
      Object.assign(settings, config)
      const { pool } = await import('../src/db.js')
      vi.spyOn(pool, 'connect').mockImplementation((() => serving.connect()) as typeof pool.connect)
      vi.spyOn(pool, 'query').mockImplementation(((...args: [string, unknown[]?]) =>
        serving.query(...args)) as typeof pool.query)
      const cron = await import('../src/services/registryPullSecretReconcileCron.js')
      expect(cron.reconcileRegistryPullSecret).not.toBe(reconcileRegistryPullSecret)
      return {
        pass: async () => cron.reconcileRegistryPullSecret(await cluster.gateway()),
        close: () => pool.end(),
      }
    }

    describe('that does not say for which connection it was made', () => {
      const PUT = `PUT secrets/${NAME}`
      const KEY_IS_ASKED = 'GET registry/whoami'

      /** Connects, and makes a copy in every namespace. */
      async function installedBefore() {
        const admin = await administrator()
        await connection(admin)
        expect(await pass()).toBe(true)
        return admin
      }
      /** As the release before has left the copies, with what others have added to them. */
      async function withoutMark(change: object = {}, namespaces = NAMESPACES) {
        const found = await copies()
        for (const namespace of namespaces) {
          const { data, ...copy } = found[NAMESPACES.indexOf(namespace)]!
          const { [MADE_FOR]: _, ...annotations } = copy.metadata.annotations!
          put(
            namespace,
            { ...copy, data: { ...data, note: 'Zml4dHVyZQ==' } },
            {
              annotations: { ...annotations, 'example.test/owner': 'fixture' },
              labels: { ...copy.metadata.labels, 'example.test/team': 'fixture' },
              ...change,
            }
          )
        }
        return copies()
      }
      /** When the connection was made, from now. */
      async function connectedSince(interval: string) {
        await owner.query('UPDATE registry_connection SET created_at = now() + $1::interval', [
          interval,
        ])
        invalidateRegistryIdentityCaches()
      }
      /** From here on `steps` holds what a pass does, without who the installation is. */
      async function watched() {
        await getRegistryConnection()
        await resolvePublishScope()
        steps = []
      }
      const toTheRegistry = () => steps.filter(step => step.includes(' registry/'))
      /** The same copy, and nothing in it is new except the mark. */
      const marked = ({ metadata, ...content }: Copy, id: string) => ({
        ...content,
        metadata: {
          ...metadata,
          resourceVersion: expect.any(String),
          annotations: { ...metadata.annotations, [MADE_FOR]: id },
        },
      })

      it('only gets the mark after an update, with the key and the data that it has', async () => {
        await installedBefore()
        await connectedSince('-30 days')
        const before = await withoutMark()
        await watched()
        expect(await pass()).toBe(true)
        expect(toTheRegistry()).toEqual([])
        expect(sent()).toEqual([PUT, PUT, PUT])
        const id = await deploymentId()
        const now = await copies()
        expect(now).toEqual(before.map(copy => marked(copy, id)))

        await watched()
        expect(await pass()).toBe(true)
        expect([...toTheRegistry(), ...sent()]).toEqual([])
      })

      it('is replaced after connecting again, with the mark or without it', async () => {
        for (const isMarked of [true, false]) {
          await prepare()
          const admin = await installedBefore()
          await connectedSince('-30 days')
          await withoutMark()
          if (isMarked) expect(await pass()).toBe(true)
          const before = await copies()
          expect((await send(DISCONNECT, admin)).status).toBe(204)
          expect((await send(CONNECT_AGAIN, admin)).body).toMatchObject({ org: 'acme-two' })
          await watched()
          expect(await pass()).toBe(true)
          expect(sent()).toEqual([OTHER_MINT, PUT, PUT, PUT])
          const now = await copies()
          expect(keysIn(now)).toHaveLength(1)
          expect(keysIn(now)).not.toEqual(keysIn(before))
          const id = await deploymentId()
          expect(now.map(({ metadata }) => metadata.annotations![MADE_FOR])).toEqual([id, id, id])
        }
      })

      it('gets the mark alone, when only this one has none', async () => {
        await installedBefore()
        await connectedSince('-30 days')
        await withoutMark({}, [NAMESPACES[1]!])
        await watched()
        expect(await pass()).toBe(true)
        expect([...toTheRegistry(), ...sent()]).toEqual([PUT])
      })

      it.each([
        ['is older than the connection, but got its key later', '1 hour', {}],
        ['is as old as the connection', '0 seconds', {}],
        ['does not say how old it is', '-30 days', { creationTimestamp: 'unknown' }],
      ])('keeps a key that opens the organization, when it %s', async (_when, since, change) => {
        await installedBefore()
        await connectedSince(since)
        const before = await withoutMark(change)
        await watched()
        expect(await pass()).toBe(true)
        // Once, because all three copies hold the same key.
        expect(toTheRegistry()).toEqual([KEY_IS_ASKED])
        expect(sent()).toEqual([PUT, PUT, PUT])
        expect(keysIn(await copies())).toEqual(keysIn(before))
      })

      it('is replaced when it seems a little younger than the connection it is not from', async () => {
        const { earlier } = await connectedAgain()
        // The clock of the cluster is ahead of the one of the database.
        await withoutMark({ creationTimestamp: new Date(Date.now() + 60_000).toISOString() })
        await watched()
        expect(await pass()).toBe(true)
        expect(sent()).toEqual([OTHER_MINT, PUT, PUT, PUT])
        expect(keysIn(await copies())).not.toEqual(keysIn(earlier))
      })

      it('is replaced when it is older and the Registry has ended its key', async () => {
        await installedBefore()
        await connectedSince('1 hour')
        const before = await withoutMark()
        registry.endPullKey('acme')
        await watched()
        expect(await pass()).toBe(true)
        expect(sent()).toEqual([PULL_CREDENTIAL, PUT, PUT, PUT])
        expect(keysIn(await copies())).not.toEqual(keysIn(before))
      })

      // Only a 401 says that the key has ended. The other two can come from something in front
      // of the Registry.
      it.each([500, 403, 429])('stays as it is after a %i about whose key it has', async status => {
        await installedBefore()
        await connectedSince('1 hour')
        const before = await withoutMark()
        await watched()
        registry.answersOnce.set(KEY_IS_ASKED, [status, { error: 'internal' }])
        expect(await pass()).toBe(false)
        expect(sent()).toEqual([])
        expect(await copies()).toEqual(before)
      })

      it('stays as it is when the Registry does not say in 5 seconds whose key it has', async () => {
        await installedBefore()
        await connectedSince('1 hour')
        const before = await withoutMark()
        await watched()
        let answer = () => {}
        const held = new Promise<void>(resolve => (answer = resolve))
        after = { step: KEY_IS_ASKED, act: () => held }
        const later = new Promise(resolve => setTimeout(resolve, 9_000, 'still waiting').unref())
        try {
          expect(await Promise.race([pass(), later])).toBe(false)
        } finally {
          answer()
        }
        expect(after).toBeUndefined()
        expect(sent()).toEqual([])
        expect(await copies()).toEqual(before)
      })

      it('gets the mark in the next pass, when somebody else writes it at the same time', async () => {
        await installedBefore()
        await connectedSince('-30 days')
        await withoutMark()
        const [name, namespace, note] = [NAME, NAMESPACES[0]!, 'Y2hhbmdlZA==']
        const change = async () =>
          (await cluster.gateway()).mergeSecret({ name, namespace, data: { note } })
        // The pass has read all three then.
        after = { step: `GET secrets/${NAME}`, time: 3, act: change }
        expect(await pass()).toBe(true)
        const between = await copies()
        expect(between[0]!.data.note).toBe(note)
        expect(between[0]!.metadata.annotations).not.toHaveProperty(MADE_FOR)

        expect(await pass()).toBe(true)
        const id = await deploymentId()
        expect(await copies()).toEqual(between.map(copy => marked(copy, id)))
      })

      it.each([
        ['is there', 3],
        ['is missing', 2],
      ])('gets the mark next to one of somebody else, when the third %s', async (_what, there) => {
        const admin = await installedBefore()
        await connectedSince('-30 days')
        await withoutMark({}, [NAMESPACES[0]!])
        put(NAMESPACES[1]!, (await copies())[1]!, { labels: {} })
        if (there === 2) cluster.remove('secrets', NAMESPACES[2]!, NAME)
        const found = NAMESPACES.slice(0, there)
        const [mine, ...others] = await copies(found)
        steps = []
        expect((await send(INSTALL, admin)).status).toBe(201)
        expect(sent().filter(step => step.includes('pull'))).toEqual([PUT])
        expect(await copies(found)).toEqual([marked(mine!, await deploymentId()), ...others])
      })
    })

    it('stays as it is when a new one cannot be made, and that is told', async () => {
      const { admin, earlier } = await connectedAgain()
      const log = capturePinoOutput()
      try {
        registry.answersOnce.set(OTHER_MINT, [500, { error: 'internal' }])
        expect(await pass()).toBe(false)
        registry.answersOnce.set(OTHER_MINT, [500, { error: 'internal' }])
        const answer = await send(INSTALL, admin)
        expect(answer.status).toBeGreaterThanOrEqual(500)
        const warnings = log.records().filter(({ level }) => Number(level) >= 40)
        expect(warnings).toContainEqual(
          expect.objectContaining({ event: 'registry_pull_secret_reconcile_skipped' })
        )
        expect(warnings).toContainEqual(
          expect.objectContaining({ event: 'registry_pull_secret_of_earlier_connection' })
        )
        for (const key of keysIn(earlier)) expect(log.lines.join('\n')).not.toContain(key)
      } finally {
        log.restore()
      }
      expect(sent()).toEqual([OTHER_MINT, OTHER_MINT])
      expect(await copies()).toEqual(earlier)
    })
  })
})
