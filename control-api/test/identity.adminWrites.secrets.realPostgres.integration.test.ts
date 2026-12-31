import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express, Router } from 'express'
import { createHmac, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import request from 'supertest'
import { config } from '../src/config.js'
import { pool as corePool, rateLimitPool } from '../src/db.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import { requireAuthForControlUI } from '../src/middleware/controlUIAuth.js'
import { type DiscoveryResult, discoverRemoteOAuth } from '../src/oauth/discovery.js'
import {
  type DynamicClientKey,
  insertDynamicClientPending,
} from '../src/oauth/dynamicClientStore.js'
import { deriveOAuthEncryptionKey } from '../src/oauth/encryption.js'
import { signOAuthState } from '../src/oauth/state.js'
import { type OAuthGrantKey, upsertOAuthGrant } from '../src/oauth/store.js'
import { deriveCatalogRemoteServerName } from '../src/routes/admin/catalogRemoteOAuth.js'
import { registerCommunicationChannelCredentialsRoutes } from '../src/routes/admin/communicationChannelCredentials.js'
import { createAdminMcpServerOauthRouter } from '../src/routes/admin/mcpServerOauth.js'
import { createAdminRecipeOauthRouter } from '../src/routes/admin/recipeOauth.js'
import { createAdminRemoteMcpRouter } from '../src/routes/admin/remoteMcp.js'
import { createAdminSecretsRouter } from '../src/routes/admin/secrets.js'
import { createOAuthCallbackRouter } from '../src/routes/external/oauthCallback.js'
import { KubernetesWriteUnknownError } from '../src/services/identity/adminWriteLimit.js'
import {
  RECIPE_SECRET_LABEL_KEY,
  RECIPE_SECRET_LABEL_VALUE,
} from '../src/services/secretRepository.js'
import { signAdminToken, signCanonicalAdminToken } from '../src/utils/auth/adminAuthToken.js'
import { CONTROL_UI_ADMIN_SESSION_COOKIE } from '../src/utils/auth/sessionCookies.js'
import { seedActiveMember, seedAllowlistedContext } from './fixtures/contextAllowlist.js'
import { exactRegistryFetch } from './fixtures/exactRegistry.js'
import { registryEntryRow } from './fixtures/registryEntryRow.js'
import {
  DCR_CONFIDENTIAL_REGISTRATION_RESPONSE,
  dcrPilot,
  makeDcrTransport,
  makeDiscoveryTransport,
} from './fixtures/remoteOAuthDiscovery.js'
import { MigrationDatabases, runInitDb } from './helpers/migrationDatabases.js'
import { type PinoOutputCapture, capturePinoOutput } from './helpers/pinoOutputCapture.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { WritableKubernetesApi } from './helpers/writableKubernetesApi.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.js'

/**
 * The writes of administrators to secrets, connectors and their OAuth connections:
 * each asks again, right before it takes effect, whether the person still is an
 * administrator. The routers are the real ones, behind the real guard. Between the
 * two a test can demote the administrator, and also inside of each call to the
 * cluster or to a provider.
 */

/** Answers the requests to a provider whose addresses an operator has entered. */
const entered = vi.hoisted(() => ({
  provider: undefined as import('../src/http/pinnedFetch.js').PinnedTransport | undefined,
}))
vi.mock('../src/http/pinnedFetch.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/http/pinnedFetch.js')>()
  const pinnedFetch: typeof actual.pinnedFetch = (url, field, options) =>
    actual.pinnedFetch(
      url,
      field,
      options?.transport
        ? options
        : { ...options, resolveDns: publicAddress, transport: entered.provider }
    )
  return { ...actual, pinnedFetch }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const DEPLOYMENT = 'fixture-deployment'
const TOKEN_OF_THE_PROVIDER = 'fixture-access-token'
const RECIPE = 'crm'
const CLIENT = 'salesforce'
const CONNECTOR = 'drive'
const CONNECTOR_CLIENT = 'drive-client'
const CONTEXT = 'desk'

const REMOTE = 'notes'
const CONNECTOR_URL = 'https://mcp.notion.com/mcp'
const publicAddress = async () => ['93.184.216.34']

type Who = { id: string; token: string }
type Identity = { uid: string; resourceVersion: string }
type Method = 'get' | 'post' | 'put' | 'delete'

describeRealPostgres('administrators who change secrets and connectors', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let floors: string
  let owner: Pool
  let serving: Pool

  let cluster: MockGateway
  let app: Express
  let log: PinoOutputCapture
  /** What was changed outside of the database, in order. */
  let outside: string[] = []
  /** Runs when the guard has let a request pass. */
  let afterTheGuard: () => Promise<void>
  /** Runs inside of each call to the cluster or to a provider, before it has an effect. */
  let during: (call: string) => Promise<void>
  /** Runs between the own read of a service and the check that it was handed. */
  let reading: (call: string) => Promise<void>
  /** Runs when somebody else has changed a resource first, so that a service tries again. */
  let conflict: (() => Promise<void>) | undefined
  /** Runs before each query that needs no transaction. */
  let beforeQuery: (text: string) => Promise<void>
  /** What the discovery of a remote connector finds. */
  let discovered: DiscoveryResult
  /** The clients that the provider of the remote connector knows. */
  let registered: Set<string>
  /** Behind the real client, in the tests that need its time limit. */
  const kubernetes = new WritableKubernetesApi()
  const { adminKubernetesWriteTimeoutMs } = config

  beforeAll(async () => {
    await kubernetes.start()
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    const database = await databases.create('admin_writes_secrets')
    owner = database.pool
    await runInitDb(owner)
    serving = new Pool({
      connectionString: database.url.toString(),
      options: '-c role=control_api_runtime',
    })
    vi.spyOn(corePool, 'connect').mockImplementation((() =>
      serving.connect()) as typeof corePool.connect)
    vi.spyOn(corePool, 'query').mockImplementation((async (...args: Parameters<Pool['query']>) => {
      await beforeQuery(String(args[0]))
      return serving.query(...args)
    }) as typeof corePool.query)
    vi.spyOn(rateLimitPool, 'query').mockImplementation(((...args: Parameters<Pool['query']>) =>
      serving.query(...args)) as typeof rateLimitPool.query)

    floors = await mkdtemp(join(tmpdir(), 'admin-writes-floor-'))
    await writeFile(join(floors, 'identityAuthority'), 'canonical')
    await writeFile(join(floors, 'deploymentId'), DEPLOYMENT)

    const pilot = dcrPilot('confidential')
    const outcome = await discoverRemoteOAuth(pilot.mcpUrl, {
      transport: makeDiscoveryTransport(pilot),
      resolveDns: publicAddress,
    })
    if (!outcome.ok) throw new Error(`the discovery of the fixture failed: ${outcome.error.kind}`)
    discovered = outcome.result
  }, 120_000)

  afterAll(async () => {
    try {
      vi.restoreAllMocks()
      if (serving) await endPoolAndWaitForClients(serving)
      await databases?.close(database => adminPool.query(`DROP DATABASE IF EXISTS ${database}`))
      if (floors) await rm(floors, { recursive: true, force: true })
      await kubernetes.stop()
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    config.identityFloorDir = floors
    await record('canonical')
    await owner.query('DELETE FROM oauth_grants')
    await owner.query('DELETE FROM dynamic_clients')
    await owner.query('DELETE FROM mcp_secret_rollback_permits')
    outside = []
    registered = new Set()
    afterTheGuard = async () => {}
    during = async () => {}
    reading = async () => {}
    conflict = undefined
    beforeQuery = async () => {}
    cluster = new MockGateway(config.mcpServersNamespace)
    app = application(watched(cluster))
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const call = `${init?.method} ${new URL(String(input)).host}`
      outside.push(call)
      await during(call)
      return Response.json({ access_token: TOKEN_OF_THE_PROVIDER, refresh_token: 'fixture-rt' })
    })
    entered.provider = async ({ method, url }) => {
      const call = `${method} ${new URL(url).host}`
      outside.push(call)
      await during(call)
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        bodyText: JSON.stringify({ access_token: TOKEN_OF_THE_PROVIDER }),
      }
    }
    log = capturePinoOutput()
  })

  afterEach(() => {
    log.restore()
    vi.mocked(globalThis.fetch).mockRestore()
    config.adminKubernetesWriteTimeoutMs = adminKubernetesWriteTimeoutMs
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

  async function administrator(): Promise<Who> {
    const result = await owner.query(
      `INSERT INTO users (email, is_administrator) VALUES ($1, true)
       RETURNING id, admin_authority_generation::text AS generation`,
      [`fixture-${randomUUID()}@example.test`]
    )
    const { id, generation } = result.rows[0] as { id: string; generation: string }
    return { id, token: signCanonicalAdminToken(id, generation) }
  }

  /** Changes the deployment to the old accounts and signs one of them in. */
  async function oldAdministrator(): Promise<Who> {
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

  const demote = async ({ id }: Who) => {
    await owner.query('UPDATE users SET is_administrator = false WHERE id = $1', [id])
  }

  // ── The application ───────────────────────────────────────────────────────

  /**
   * The cluster, with its changes noted and `during` inside of each call. A service
   * that was handed a check asks it after its own read, and before its change.
   */
  function watched(gateway: MockGateway): MockGateway {
    return new Proxy(gateway, {
      get(target, name) {
        const value = Reflect.get(target, name) as unknown
        if (typeof value !== 'function') return value
        return async (...args: unknown[]) => {
          const what = args[0] as string | { name: string }
          const call = `${String(name)} ${typeof what === 'object' ? what.name : what}`
          const happens = async () => {
            await during(call)
            if (!/^(get|list)/.test(call)) outside.push(call)
          }
          const check = args.at(-1)
          if (typeof check === 'function') {
            args[args.length - 1] = async () => {
              await reading(call)
              await check()
              if (conflict && name === 'mutateResource') {
                const meanwhile = conflict
                conflict = undefined
                await meanwhile()
                await check()
              }
              await happens()
            }
          } else {
            await happens()
          }
          return (value as (...args: unknown[]) => unknown).apply(target, args)
        }
      },
    })
  }

  const provider = makeDcrTransport({
    responseJson: JSON.stringify(DCR_CONFIDENTIAL_REGISTRATION_RESPONSE),
    redirectUris: 'requested',
  })
  /** The registration of clients at the provider of the remote connector. */
  const registration: typeof provider.transport = async options => {
    const { pathname } = new URL(options.url)
    const call = `${options.method} ${pathname}`
    outside.push(call)
    await during(call)
    if (options.method === 'POST') registered.add(DCR_CONFIDENTIAL_REGISTRATION_RESPONSE.client_id)
    else registered.delete(pathname.split('/').at(-1)!)
    return provider.transport(options)
  }

  function application(gateway: MockGateway): Express {
    const created = express()
    created.use(express.json())
    created.use('/admin', requireAuthForControlUI, (_req, _res, next) => {
      afterTheGuard().then(() => next(), next)
    })
    created.use(createAdminRecipeOauthRouter(gateway as never))
    created.use(createAdminMcpServerOauthRouter())
    created.use(
      createAdminRemoteMcpRouter(gateway as never, {
        discover: async () => ({ ok: true, result: discovered }),
        probe: async () => ({ status: 'alive', probedUrl: CONNECTOR_URL, challenge: true }),
        dcr: { transport: registration, resolveDns: publicAddress },
      })
    )
    created.use(createAdminSecretsRouter(gateway as never))
    const channels = Router()
    registerCommunicationChannelCredentialsRoutes(channels, gateway as never)
    created.use(channels)
    created.use(createOAuthCallbackRouter(gateway as never))
    created.use(clerumErrorHandler)
    return created
  }

  const send = (who: Who, method: Method, path: string, body?: object) =>
    request(app)
      [method](path)
      .set('Cookie', `${CONTROL_UI_ADMIN_SESSION_COOKIE}=${who.token}`)
      .send(body)
      .then(answer => answer)

  const refused = (status: number, error: string) =>
    expect.objectContaining({ status, body: expect.objectContaining({ error }) })
  const STALE = refused(401, 'admin_proof_stale')

  const b64 = (text: string) => Buffer.from(text).toString('base64')

  const events = (event: string) => log.records().filter(line => line.event === event)

  // ── A write that Kubernetes does not answer in time ───────────────────────

  /** Takes the real client in place of the mock: only that one has the time limit. */
  async function realClient() {
    kubernetes.reset()
    cluster = (await kubernetes.gateway()) as never
    app = application(watched(cluster))
    config.adminKubernetesWriteTimeoutMs = 200
  }
  /** Never answers a write. It has happened all the same, unless `undone` takes it back. */
  function silent(write: string, undone = () => {}) {
    kubernetes.afterCall = async call => {
      if (call !== write) return
      undone()
      await new Promise(() => {})
    }
  }
  const answering = () => {
    kubernetes.afterCall = async () => {}
  }
  const UNKNOWN = refused(504, 'kubernetes_write_unknown')

  // ── Secrets ───────────────────────────────────────────────────────────────

  const OWN = 'fixture-own'
  const HIDDEN = 'fixture-value-of-a-secret'
  const CHANNEL = 'ops'
  const OF_THE_CHANNEL = `cc-${CHANNEL}-credentials`

  const secretIn = (namespace: string, name = OWN) =>
    cluster.getSecret(name, namespace).then(
      ({ data }) => data as Record<string, string> | undefined,
      () => null
    )
  const identityIn = async (namespace: string, name = OWN): Promise<Identity> => {
    const { metadata } = (await cluster.getSecret(name, namespace)) as unknown as {
      metadata: Identity
    }
    return { uid: metadata.uid, resourceVersion: metadata.resourceVersion }
  }
  const seeded = (namespace: string, name = OWN, labels?: Record<string, string>) =>
    cluster.seedSecret(name, namespace, {
      data: { kept: b64('fixture-old'), 'telegram-bot-token': b64('fixture-old') },
      labels,
    })
  const channel = (spec: Record<string, unknown> = {}) =>
    cluster.createResource(
      'communicationchannels',
      { metadata: { name: CHANNEL }, spec: { hostRef: 'desk', ...spec } },
      config.communicationChannelsNamespace
    )
  const channelWithCredentials = async () => {
    await channel({ credentialsSecretRef: { name: OF_THE_CHANNEL } })
    seeded(config.communicationChannelsNamespace, OF_THE_CHANNEL)
  }
  const OF_A_RECIPE = { [RECIPE_SECRET_LABEL_KEY]: RECIPE_SECRET_LABEL_VALUE }

  type Write = {
    what: string
    method: Method
    path: string
    body?: () => object | Promise<object>
    /** Where the Secret is, and its name when it is not `fixture-own`. */
    namespace: string
    name?: string
    before?: () => unknown
    call: string
    /** The service reads the Secret itself before it changes it. */
    reads?: true
    event?: string
  }
  const values = { fresh: HIDDEN }
  const writes: Write[] = [
    {
      what: 'creating a Secret of the hosts',
      method: 'post',
      path: '/admin/secrets',
      body: () => ({ name: OWN, stringData: values }),
      namespace: config.secretsNamespace,
      call: 'createSecret',
    },
    {
      what: 'replacing a Secret of the hosts',
      method: 'put',
      path: '/admin/secrets',
      body: () => ({ name: OWN, stringData: values }),
      namespace: config.secretsNamespace,
      before: () => seeded(config.secretsNamespace),
      call: 'updateSecret',
      reads: true,
    },
    {
      what: 'changing some keys of a Secret of the hosts',
      method: 'put',
      path: '/admin/secrets',
      body: () => ({ name: OWN, merge: true, stringData: values }),
      namespace: config.secretsNamespace,
      before: () => seeded(config.secretsNamespace),
      call: 'updateSecret',
      reads: true,
    },
    {
      what: 'deleting a Secret of the hosts',
      method: 'delete',
      path: `/admin/secrets/${OWN}`,
      namespace: config.secretsNamespace,
      before: () => seeded(config.secretsNamespace),
      call: 'deleteSecret',
      reads: true,
    },
    {
      what: 'creating the Secret of a connector',
      method: 'post',
      path: '/admin/mcp-secrets',
      body: () => ({ name: OWN, data: values }),
      namespace: config.mcpServersNamespace,
      call: 'createSecret',
      event: 'mcp-secret-created',
    },
    {
      what: 'rotating the Secret of a connector',
      method: 'put',
      path: `/admin/mcp-secrets/${OWN}`,
      body: () => ({ data: values }),
      namespace: config.mcpServersNamespace,
      before: () => seeded(config.mcpServersNamespace),
      call: 'mergeSecret',
      reads: true,
      event: 'mcp-secret-rotated',
    },
    {
      what: 'deleting the Secret of a connector',
      method: 'delete',
      path: `/admin/mcp-secrets/${OWN}`,
      body: () => identityIn(config.mcpServersNamespace),
      namespace: config.mcpServersNamespace,
      before: () => seeded(config.mcpServersNamespace),
      call: 'deleteSecret',
      reads: true,
    },
    {
      what: 'creating the Secret of a recipe',
      method: 'post',
      path: '/admin/recipe-secrets',
      body: () => ({ name: OWN, data: values, ownership: { kind: 'shared' } }),
      namespace: config.sandboxNamespace,
      call: 'createSecret',
    },
    {
      what: 'changing the Secret of a recipe',
      method: 'put',
      path: '/admin/recipe-secrets',
      body: () => ({ name: OWN, data: values }),
      namespace: config.sandboxNamespace,
      before: () => seeded(config.sandboxNamespace, OWN, OF_A_RECIPE),
      call: 'updateSecret',
      reads: true,
    },
    {
      what: 'deleting the Secret of a recipe',
      method: 'delete',
      path: `/admin/recipe-secrets/${OWN}`,
      body: () => identityIn(config.sandboxNamespace),
      namespace: config.sandboxNamespace,
      before: () => seeded(config.sandboxNamespace, OWN, OF_A_RECIPE),
      call: 'deleteSecret',
      reads: true,
    },
    {
      what: 'changing the credentials of a channel',
      method: 'put',
      path: `/admin/communication-channels/${CHANNEL}/credentials`,
      body: () => ({ 'telegram-bot-token': HIDDEN }),
      namespace: config.communicationChannelsNamespace,
      name: OF_THE_CHANNEL,
      before: channelWithCredentials,
      call: 'mergeSecret',
      reads: true,
    },
    {
      what: 'deleting a credential of a channel',
      method: 'delete',
      path: `/admin/communication-channels/${CHANNEL}/credentials/telegram-bot-token`,
      namespace: config.communicationChannelsNamespace,
      name: OF_THE_CHANNEL,
      before: channelWithCredentials,
      call: 'removeSecretKey',
      reads: true,
    },
  ]

  describe.each(writes)('$what', write => {
    const name = write.name ?? OWN
    const call = `${write.call} ${name}`
    const status = write.method === 'post' ? 201 : 200
    const now = () => secretIn(write.namespace, name)
    let before: Awaited<ReturnType<typeof now>>

    beforeEach(async () => {
      await write.before?.()
      before = await now()
    })
    const change = async (who: Who) => send(who, write.method, write.path, await write.body?.())
    const nothingHappened = async () => {
      expect(outside).toEqual([])
      expect(await now()).toEqual(before)
      if (write.event) expect(events(write.event)).toEqual([])
    }

    it('succeeds', async () => {
      const admin = await administrator()
      const answer = await change(admin)
      expect(answer.status).toBe(status)
      expect(outside).toEqual([call])
      expect(await now()).not.toEqual(before)
      if (write.event) {
        expect(events(write.event)).toEqual([expect.objectContaining({ admin: admin.id })])
      }
      const written = `${log.lines.join()}${answer.text}`
      expect(written).not.toContain(HIDDEN)
      expect(written).not.toContain(b64(HIDDEN))
    })

    it('stops when the administrator was demoted after the guard', async () => {
      const admin = await administrator()
      afterTheGuard = () => demote(admin)
      expect(await change(admin)).toEqual(STALE)
      await nothingHappened()
    })

    if (write.reads) {
      it('stops when demoted while the Secret is read', async () => {
        const admin = await administrator()
        const read: string[] = []
        reading = async asked => {
          read.push(asked)
          await demote(admin)
        }
        expect(await change(admin)).toEqual(STALE)
        expect(read).toEqual([call])
        await nothingHappened()
      })
    }

    it('is finished when the administrator is demoted during the change', async () => {
      const admin = await administrator()
      during = async asked => {
        if (asked === call) await demote(admin)
      }
      expect((await change(admin)).status).toBe(status)
      expect(await now()).not.toEqual(before)
      if (write.event) {
        expect(events(write.event)).toEqual([expect.objectContaining({ admin: admin.id })])
      }
    })

    if (write.event) {
      it('has the event of an old account as it was', async () => {
        expect((await change(await oldAdministrator())).status).toBe(status)
        expect(events(write.event!)).toHaveLength(1)
        expect(events(write.event!)[0]).not.toHaveProperty('admin')
      })
    }
  })

  describe('the permit to take back the Secret of a connector', () => {
    const CREATE = `createSecret ${OWN}`
    const DELETE = `deleteSecret ${OWN}`

    const create = (who: Who) =>
      send(who, 'post', '/admin/mcp-secrets', { name: OWN, data: values })
    const takeBack = (who: Who) => send(who, 'delete', `/admin/mcp-secrets/${OWN}`)
    const permits = async () =>
      (
        await owner.query(
          `SELECT name, claim_token IS NOT NULL AS claimed FROM mcp_secret_rollback_permits`
        )
      ).rows as object[]
    const FREE = [{ name: OWN, claimed: false }]
    const here = async () => (await secretIn(config.mcpServersNamespace)) !== null

    it('is stored when the administrator is demoted while the Secret is created', async () => {
      const admin = await administrator()
      during = async call => {
        if (call === CREATE) await demote(admin)
      }
      expect((await create(admin)).status).toBe(201)
      expect(await permits()).toEqual(FREE)
    })

    it('names the administrator when it could not be stored', async () => {
      const admin = await administrator()
      beforeQuery = async text => {
        if (/INSERT INTO mcp_secret_rollback_permits/.test(text)) throw new Error('busy')
      }
      expect((await create(admin)).status).toBe(503)
      expect(events('mcp-secret-create-rollback-permit-repair-required')).toEqual([
        expect.objectContaining({ admin: admin.id }),
      ])
    })

    it('is used up by the deletion', async () => {
      const admin = await administrator()
      await create(admin)
      expect((await takeBack(admin)).status).toBe(200)
      expect(await permits()).toEqual([])
      expect(await here()).toBe(false)
    })

    it('is not claimed when the administrator was demoted after the guard', async () => {
      const admin = await administrator()
      await create(admin)
      afterTheGuard = () => demote(admin)
      const asked: string[] = []
      during = async call => {
        asked.push(call)
      }
      expect(await takeBack(admin)).toEqual(STALE)
      // The claim is refused before the Secret is read.
      expect(asked).toEqual([])
      expect(await permits()).toEqual(FREE)
      expect(outside).toEqual([CREATE])
      expect(events('mcp-secret-delete-rollback-permit-unavailable')).toEqual([])
    })

    it('is given back when the administrator is demoted before the deletion', async () => {
      const admin = await administrator()
      await create(admin)
      let claimed: object[] = []
      reading = async call => {
        if (call !== DELETE) return
        claimed = await permits()
        await demote(admin)
      }
      expect(await takeBack(admin)).toEqual(STALE)
      expect(claimed).toEqual([{ name: OWN, claimed: true }])
      expect(await permits()).toEqual(FREE)
      expect(outside).toEqual([CREATE])
      expect(await here()).toBe(true)
    })

    it('is used up although the administrator is demoted during the deletion', async () => {
      const admin = await administrator()
      await create(admin)
      during = async call => {
        if (call === DELETE) await demote(admin)
      }
      expect((await takeBack(admin)).status).toBe(200)
      expect(await permits()).toEqual([])
    })

    it('is given back although the administrator was demoted when the cluster refused', async () => {
      const admin = await administrator()
      await create(admin)
      during = async call => {
        if (call !== DELETE) return
        await demote(admin)
        throw Object.assign(new Error('the cluster is busy'), { code: 503 })
      }
      expect((await takeBack(admin)).status).toBeGreaterThanOrEqual(500)
      expect(await permits()).toEqual(FREE)
      expect(await here()).toBe(true)
    })

    it('names the administrator when it could not be used up', async () => {
      const admin = await administrator()
      await create(admin)
      beforeQuery = async text => {
        if (/DELETE FROM mcp_secret_rollback_permits/.test(text)) throw new Error('busy')
      }
      expect((await takeBack(admin)).status).toBe(200)
      expect(events('mcp-secret-delete-rollback-claim-finalize-failed')).toEqual([
        expect.objectContaining({ admin: admin.id }),
      ])
    })

    it('is not stored for a Secret that may exist, and nothing says that it failed', async () => {
      await realClient()
      const admin = await administrator()
      silent(`POST secrets/${OWN}`)
      expect(await create(admin)).toEqual(UNKNOWN)
      expect(await permits()).toEqual([])
      expect(events('mcp-secret-created')).toEqual([])
      expect(events('mcp-secret-create-failed')).toEqual([])
      expect(events('mcp-secret-create-unknown')).toEqual([
        expect.objectContaining({ name: OWN, admin: admin.id }),
      ])
      answering()
      expect((await create(admin)).status).toBe(409)
    })

    // It names one Secret by uid and version, so that a repetition is harmless.
    it.each<[string, boolean, number]>([
      ['has happened', true, 404],
      ['has not happened', false, 200],
    ])('is given back when nobody knows that the deletion %s', async (_what, gone, repeated) => {
      const admin = await administrator()
      expect((await create(admin)).status).toBe(201)
      during = async call => {
        if (call !== DELETE) return
        if (gone) await cluster.deleteSecret(OWN, config.mcpServersNamespace)
        throw new KubernetesWriteUnknownError()
      }
      expect(await takeBack(admin)).toEqual(UNKNOWN)
      expect(await permits()).toEqual(FREE)
      during = async () => {}
      expect((await takeBack(admin)).status).toBe(repeated)
      expect(await permits()).toEqual([])
      expect(await here()).toBe(false)
    })

    it('has nothing to do with a rotation, which is not reported without an answer', async () => {
      await realClient()
      const admin = await administrator()
      expect((await create(admin)).status).toBe(201)
      silent(`PATCH secrets/${OWN}`)
      const path = `/admin/mcp-secrets/${OWN}`
      expect(await send(admin, 'put', path, { data: values })).toEqual(UNKNOWN)
      expect(events('mcp-secret-rotated')).toEqual([])
    })
  })

  describe('the first credentials of a channel', () => {
    const CREATE = `createSecret ${OF_THE_CHANNEL}`
    const REFER = 'mutateResource communicationchannels'
    const UNDO = `deleteSecret ${OF_THE_CHANNEL}`
    const UNDO_FAILED = 'communication_channel_credentials_undo_failed'

    beforeEach(() => channel())

    const save = (who: Who) =>
      send(who, 'put', `/admin/communication-channels/${CHANNEL}/credentials`, {
        'telegram-bot-token': HIDDEN,
      })
    const saved = async () => {
      const { spec } = (await cluster.getResource(
        'communicationchannels',
        CHANNEL,
        config.communicationChannelsNamespace
      )) as { spec: { credentialsSecretRef?: { name: string } } }
      return {
        secret: (await secretIn(config.communicationChannelsNamespace, OF_THE_CHANNEL)) !== null,
        ref: spec.credentialsSecretRef?.name,
      }
    }
    const NOT_SAVED = { secret: false, ref: undefined }
    const SAVED = { secret: true, ref: OF_THE_CHANNEL }

    it('are saved, also when somebody else changes the channel first', async () => {
      conflict = async () => {}
      expect((await save(await administrator())).status).toBe(200)
      expect(outside).toEqual([CREATE, REFER])
      expect(await saved()).toEqual(SAVED)
    })

    it('are not saved when the administrator was demoted after the guard', async () => {
      const admin = await administrator()
      afterTheGuard = () => demote(admin)
      expect(await save(admin)).toEqual(STALE)
      expect(outside).toEqual([])
      expect(await saved()).toEqual(NOT_SAVED)
    })

    it.each<[string, (admin: Who) => void]>([
      [
        'while the Secret is created',
        admin => {
          during = async call => {
            if (call === CREATE) await demote(admin)
          }
        },
      ],
      [
        'before the second attempt to change the channel',
        admin => {
          conflict = () => demote(admin)
        },
      ],
    ])('leave no Secret behind when demoted %s', async (_when, demoted) => {
      const admin = await administrator()
      demoted(admin)
      expect(await save(admin)).toEqual(STALE)
      expect(outside).toEqual([CREATE, UNDO])
      expect(await saved()).toEqual(NOT_SAVED)
      // The Secret would have blocked every later attempt.
      during = async () => {}
      expect((await save(await administrator())).status).toBe(200)
      expect(await saved()).toEqual(SAVED)
    })

    it.each<[string, (own: Identity) => Identity]>([
      ['replaced', ({ resourceVersion }) => ({ uid: randomUUID(), resourceVersion })],
      ['changed', ({ uid }) => ({ uid, resourceVersion: 'fixture-later' })],
    ])('leave a Secret alone that somebody else has %s meanwhile', async (_how, theirs) => {
      const admin = await administrator()
      const namespace = config.communicationChannelsNamespace
      const value = { 'telegram-bot-token': b64('fixture-of-somebody-else') }
      during = async call => {
        if (call === CREATE) await demote(admin)
        if (call !== UNDO) return
        const own = await identityIn(namespace, OF_THE_CHANNEL)
        cluster.seedSecret(OF_THE_CHANNEL, namespace, { data: value, ...theirs(own) })
      }
      expect(await save(admin)).toEqual(STALE)
      expect(outside).toEqual([CREATE, UNDO])
      expect(await secretIn(namespace, OF_THE_CHANNEL)).toEqual(value)
      expect(events(UNDO_FAILED)).toHaveLength(1)
    })

    it('leave no Secret behind when the database does not answer the check', async () => {
      const admin = await administrator()
      during = async call => {
        if (call !== CREATE) return
        beforeQuery = async () => {
          throw new Error('the database does not answer')
        }
      }
      expect((await save(admin)).status).toBe(500)
      expect(outside).toEqual([CREATE, UNDO])
      expect(await saved()).toEqual(NOT_SAVED)
    })

    it('leave no Secret behind when the old accounts are closed meanwhile', async () => {
      const old = await oldAdministrator()
      during = async call => {
        if (call === CREATE) config.identityFloorDir = floors
      }
      expect(await save(old)).toEqual(refused(503, 'legacy_accounts_closed'))
      expect(outside).toEqual([CREATE, UNDO])
      expect(await saved()).toEqual(NOT_SAVED)
    })

    it('are saved when the administrator is demoted while the channel is changed', async () => {
      const admin = await administrator()
      during = async call => {
        if (call === REFER) await demote(admin)
      }
      expect((await save(admin)).status).toBe(200)
      expect(await saved()).toEqual(SAVED)
    })

    it('keep their Secret when the change of the channel fails, for it may be stored', async () => {
      const admin = await administrator()
      during = async call => {
        if (call !== REFER) return
        await demote(admin)
        throw Object.assign(new Error('the cluster is busy'), { code: 503 })
      }
      expect((await save(admin)).status).toBeGreaterThanOrEqual(500)
      expect(outside).toEqual([CREATE])
      expect(await saved()).toEqual({ ...NOT_SAVED, secret: true })
    })

    it('answer with the refusal when their Secret cannot be removed', async () => {
      const admin = await administrator()
      during = async call => {
        if (call === CREATE) await demote(admin)
        if (call === UNDO) throw Object.assign(new Error(HIDDEN), { code: 503 })
      }
      expect(await save(admin)).toEqual(STALE)
      expect(await saved()).toEqual({ ...NOT_SAVED, secret: true })
      expect(events(UNDO_FAILED)).toEqual([
        expect.objectContaining({ admin: admin.id, secretName: OF_THE_CHANNEL }),
      ])
      expect(log.lines.join()).not.toContain(HIDDEN)
    })

    it('keep their Secret when nobody knows whether the channel refers to it', async () => {
      await realClient()
      await channel()
      silent(`PUT communicationchannels/${CHANNEL}`)
      expect(await save(await administrator())).toEqual(UNKNOWN)
      expect(outside.filter(call => call !== 'createResource communicationchannels')).toEqual([
        CREATE,
        REFER,
      ])
      expect(await saved()).toEqual(SAVED)
    })

    it('say that nobody knows whether their Secret was removed', async () => {
      await realClient()
      await channel()
      const admin = await administrator()
      during = async call => {
        if (call === CREATE) await demote(admin)
      }
      silent(`DELETE secrets/${OF_THE_CHANNEL}`)
      expect(await save(admin)).toEqual(STALE)
      expect(events(UNDO_FAILED)).toEqual([])
      expect(events('communication_channel_credentials_undo_unknown')).toEqual([
        expect.objectContaining({ admin: admin.id, secretName: OF_THE_CHANNEL }),
      ])
      expect(log.lines.join()).not.toContain(HIDDEN)
    })
  })

  // ── OAuth connections ─────────────────────────────────────────────────────

  async function recipe() {
    await cluster.createResource(
      'workflowrecipes',
      {
        metadata: { name: RECIPE },
        spec: {
          oauthClients: [
            {
              id: CLIENT,
              provider: 'salesforce',
              clientIdRef: { name: 'crm-client', key: 'id' },
              clientSecretRef: { name: 'crm-client', key: 'secret' },
              scopes: ['api'],
              backgroundAccess: true,
            },
          ],
        },
      },
      config.sandboxNamespace
    )
    cluster.seedSecret('crm-client', config.sandboxNamespace, {
      data: { id: b64('fixture-id'), secret: b64('fixture-secret') },
    })
  }

  /** Its provider is one that we know, or one whose addresses an operator has entered. */
  /** Installs the connector, and gives the identity that a consent to it is bound to. */
  async function connector(provider: object): Promise<string> {
    const { metadata } = (await cluster.createResource('mcpservers', {
      metadata: { name: CONNECTOR },
      spec: {
        enabled: true,
        auth: { type: 'oauth' },
        oauth: {
          id: CONNECTOR_CLIENT,
          ...provider,
          clientIdRef: { name: 'drive-client', key: 'id' },
          clientSecretRef: { name: 'drive-client', key: 'secret' },
          scopes: ['drive.readonly'],
          grantScope: 'user',
        },
      },
    })) as { metadata: { uid: string } }
    cluster.seedSecret('drive-client', config.mcpServersNamespace, {
      data: { id: b64('fixture-id'), secret: b64('fixture-secret') },
    })
    await seedAllowlistedContext(cluster, CONTEXT, [CONNECTOR], config.contextsNamespace)
    return metadata.uid
  }

  const grants = async () =>
    (
      await owner.query(
        `SELECT owner_kind AS owner, grant_kind AS kind, user_id AS "user", background
           FROM oauth_grants`
      )
    ).rows as object[]

  const grant = (key: OAuthGrantKey) =>
    upsertOAuthGrant(owner, deriveOAuthEncryptionKey(config.oauthEncryptionKey), {
      ...key,
      provider: 'fixture',
      accessToken: TOKEN_OF_THE_PROVIDER,
    })
  const OF_THE_RECIPE = {
    recipeNamespace: config.sandboxNamespace,
    recipeName: RECIPE,
    oauthClientId: CLIENT,
  }
  const OF_THE_CONNECTOR = {
    ownerKind: 'mcpserver',
    recipeNamespace: config.mcpServersNamespace,
    recipeName: CONNECTOR,
    oauthClientId: CONNECTOR_CLIENT,
  } as const

  const member = randomUUID()

  describe.each<[string, OAuthGrantKey, string, object | undefined, string]>([
    [
      'the connection of a recipe',
      { grantKind: 'service', ...OF_THE_RECIPE },
      `/admin/recipes/${RECIPE}/oauth/${CLIENT}/grant`,
      undefined,
      'oauth_service_grant_deleted',
    ],
    [
      'the connection of a member to a recipe',
      { grantKind: 'user', userId: member, ...OF_THE_RECIPE },
      `/admin/recipes/${RECIPE}/oauth/${CLIENT}/user-grants/${member}`,
      undefined,
      'oauth_user_grant_force_revoked',
    ],
    [
      'the connection of a member to a connector',
      { grantKind: 'user', userId: member, ...OF_THE_CONNECTOR },
      `/admin/mcp-servers/${CONNECTOR}/oauth/user-grants/${member}`,
      { oauthClientId: CONNECTOR_CLIENT },
      'oauth_user_grant_force_revoked',
    ],
  ])('deleting %s', (_what, key, path, body, event) => {
    beforeEach(() => grant(key))

    it('succeeds, and its event names the administrator', async () => {
      const admin = await administrator()
      expect((await send(admin, 'delete', path, body)).status).toBe(204)
      expect(await grants()).toEqual([])
      expect(events(event)).toEqual([expect.objectContaining({ adminUserId: admin.id })])
    })

    it('stops when the administrator was demoted after the guard', async () => {
      const admin = await administrator()
      afterTheGuard = () => demote(admin)
      expect(await send(admin, 'delete', path, body)).toEqual(STALE)
      expect(await grants()).toHaveLength(1)
      expect(events(event)).toEqual([])
    })
  })

  describe('connecting a recipe', () => {
    const CONNECT = `/admin/recipes/${RECIPE}/oauth/${CLIENT}/connect`
    const PROVIDER = 'POST login.salesforce.com'

    beforeEach(recipe)

    async function connect(who: Who): Promise<string> {
      const answer = await send(who, 'post', CONNECT)
      expect(answer.status).toBe(200)
      const { authorizeUrl } = answer.body as { authorizeUrl: string }
      return new URL(authorizeUrl).searchParams.get('state')!
    }
    /** The provider sends the browser back. There is no session in this request. */
    const comeBack = (state: string, path = CLIENT) =>
      request(app).get(`/oauth-callback/${path}`).query({ code: 'fixture-code', state })

    const payloadOf = (state: string) =>
      JSON.parse(Buffer.from(state.split('.')[1]!, 'base64url').toString()) as object
    function signedAgain(payload: object): string {
      const text = Buffer.from(JSON.stringify(payload)).toString('base64url')
      const signature = createHmac('sha256', config.oauthStateHmacSecret)
        .update(`v1.${text}`)
        .digest('base64url')
      return `v1.${text}.${signature}`
    }

    it('stores the connection of somebody who is still an administrator', async () => {
      const admin = await administrator()
      const state = await connect(admin)
      expect((await comeBack(state)).status).toBe(200)
      expect(outside).toEqual([PROVIDER])
      expect(await grants()).toEqual([
        { owner: 'recipe', kind: 'service', user: null, background: false },
      ])
      expect(events('oauth_service_connect_initiated')).toEqual([
        expect.objectContaining({ adminUserId: admin.id, recipeName: RECIPE }),
      ])
    })

    it('goes on after the end of older sessions, because the state keeps the issue time', async () => {
      const admin = await administrator()
      const state = await connect(admin)
      await owner.query(
        `UPDATE identity_authority SET sessions_valid_after = now() - interval '1 hour'`
      )
      expect((await comeBack(state)).status).toBe(200)
      expect(await grants()).toHaveLength(1)
    })

    it('asks no provider when the administrator was demoted before the browser is back', async () => {
      const admin = await administrator()
      const state = await connect(admin)
      await demote(admin)
      expect(await comeBack(state)).toEqual(STALE)
      expect(outside).toEqual([])
      expect(await grants()).toEqual([])
    })

    it('asks no provider when the administrator is demoted while the client is read', async () => {
      const admin = await administrator()
      const state = await connect(admin)
      let read = 0
      during = async call => {
        // The id and the secret of the client are two reads; this is the last one.
        if (call === 'getSecret crm-client' && ++read === 2) await demote(admin)
      }
      expect(await comeBack(state)).toEqual(STALE)
      expect(read).toBe(2)
      expect(outside).toEqual([])
      expect(await grants()).toEqual([])
    })

    it('stores nothing when the administrator is demoted while the provider answers', async () => {
      const admin = await administrator()
      const state = await connect(admin)
      during = async call => {
        if (call === PROVIDER) await demote(admin)
      }
      expect(await comeBack(state)).toEqual(STALE)
      expect(outside).toEqual([PROVIDER])
      expect(await grants()).toEqual([])
    })

    it('refuses the state of an old account after the change to member accounts', async () => {
      const state = await connect(await oldAdministrator())
      config.identityFloorDir = floors
      await record('canonical')
      expect(await comeBack(state)).toEqual(refused(503, 'legacy_accounts_closed'))
      expect(outside).toEqual([])
      expect(await grants()).toEqual([])
    })

    it('refuses a state whose proof cannot be read', async () => {
      const state = await connect(await administrator())
      const changed = signedAgain({ ...payloadOf(state), adminProof: { userId: 'fixture' } })
      expect(await comeBack(changed)).toEqual(refused(400, 'invalid_state'))
      expect(outside).toEqual([])
      expect(await grants()).toEqual([])
    })

    it('is for an old account what it was before', async () => {
      const old = await oldAdministrator()
      const state = await connect(old)
      expect(Object.keys(payloadOf(state))).not.toContain('adminProof')
      const asked: string[] = []
      const query = vi.spyOn(serving, 'query').mockImplementation(((
        text: string,
        values?: unknown[]
      ) => {
        asked.push(text.trim().split(/\s+/, 3).join(' '))
        return Pool.prototype.query.call(serving, text, values)
      }) as never)
      const opened = vi.spyOn(serving, 'connect')
      const connections = opened.mock.calls.length
      expect((await comeBack(state)).status).toBe(200)
      query.mockRestore()
      expect(asked).toEqual(['INSERT INTO oauth_grants'])
      // The query of the pool takes a connection of its own; nothing else does.
      expect(opened.mock.calls.length - connections).toBe(1)
      opened.mockRestore()
      expect(await grants()).toHaveLength(1)
    })

    it('leaves no state, code or token in the log', async () => {
      const print = vi.spyOn(console, 'log').mockImplementation(() => {})
      try {
        const admin = await administrator()
        const state = await connect(admin)
        expect((await comeBack(state)).status).toBe(200)
        await demote(admin)
        expect(await comeBack(state)).toEqual(STALE)
        const written = [...log.lines, ...print.mock.calls.map(String)].join('\n')
        // Both ways did write something.
        expect(written).toContain('oauth_service_connect_initiated')
        expect(written).toContain('admin_proof_stale')
        expect(print).not.toHaveBeenCalled()
        for (const secret of [
          state,
          state.split('.')[1]!,
          'fixture-code',
          TOKEN_OF_THE_PROVIDER,
          'fixture-secret',
        ]) {
          expect(written).not.toContain(secret)
        }
      } finally {
        print.mockRestore()
      }
    })

    // A member consents for themselves through the same callback.
    it('stays open for the consent of a member to the same recipe', async () => {
      const member = await seedActiveMember(owner, {})
      const consent = signOAuthState(config.oauthStateHmacSecret, {
        ...OF_THE_RECIPE,
        userId: member,
        grantKind: 'user',
        background: true,
      })
      expect((await comeBack(consent)).status).toBe(200)
      expect(await grants()).toEqual([
        { owner: 'recipe', kind: 'user', user: member, background: true },
      ])
    })

    // Nobody but a member connects to a connector, so nothing signs such a state.
    it('refuses the state of a service connection to a connector that has no proof', async () => {
      const crUid = await connector({ provider: 'google' })
      const person = await seedActiveMember(owner, { contexts: [CONTEXT] })
      const state = signOAuthState(config.oauthStateHmacSecret, {
        subjectKind: 'mcp',
        mcpServerName: CONNECTOR,
        userId: person,
        oauthClientId: CONNECTOR_CLIENT,
        grantKind: 'service',
        background: false,
        crUid,
      })
      outside = []
      expect(await comeBack(state, CONNECTOR_CLIENT)).toEqual(
        refused(503, 'legacy_accounts_closed')
      )
      expect(outside).toEqual([])
      expect(await grants()).toEqual([])
    })

    it.each<[string, object, string]>([
      ['that we know', { provider: 'google' }, 'POST oauth2.googleapis.com'],
      [
        'that an operator has entered',
        {
          source: 'generic',
          authorizationEndpoint: 'https://idp.example.com/authorize',
          tokenEndpoint: 'https://idp.example.com/token',
          tokenRequestFormat: 'form',
          tokenAuthMethod: 'body',
          scopeSeparator: 'space',
          sendScope: true,
          usePkce: true,
          includeResponseType: true,
          supportsRefresh: true,
        },
        'POST idp.example.com',
      ],
    ])(
      'stays open for the consent of a member at a provider %s',
      async (_which, provider, call) => {
        const crUid = await connector(provider)
        const person = await seedActiveMember(owner, { contexts: [CONTEXT] })
        const consent = signOAuthState(config.oauthStateHmacSecret, {
          subjectKind: 'mcp',
          mcpServerName: CONNECTOR,
          userId: person,
          oauthClientId: CONNECTOR_CLIENT,
          grantKind: 'user',
          background: false,
          crUid,
        })
        outside = []
        expect((await comeBack(consent, CONNECTOR_CLIENT)).status).toBe(200)
        expect(outside).toEqual([call])
        expect(await grants()).toEqual([
          { owner: 'mcpserver', kind: 'user', user: person, background: false },
        ])
      }
    )
  })

  // ── Remote connectors ─────────────────────────────────────────────────────

  describe('installing a remote connector', () => {
    const INSTALL = '/admin/mcp-servers/remote'
    const CLIENT_ID = DCR_CONFIDENTIAL_REGISTRATION_RESPONSE.client_id
    const REGISTER = 'POST /register'
    const REVOKE = `DELETE /register/${CLIENT_ID}`
    const SECRET = `${REMOTE}-oauth-client`
    const REGISTERED_BY_US = { mode: 'dcr' }
    const REGISTERED_BEFORE = {
      mode: 'pre-registered',
      clientId: 'fixture-client',
      clientSecret: 'fixture-client-secret',
    }
    const CREATE = 'createResource mcpservers'

    let callbackBaseUrl: string
    beforeEach(() => {
      callbackBaseUrl = config.oauthCallbackBaseUrl
      config.oauthCallbackBaseUrl = 'https://control.example.com'
    })
    afterEach(async () => {
      config.oauthCallbackBaseUrl = callbackBaseUrl
      await owner.query('DROP TRIGGER IF EXISTS fixture_demotes ON dynamic_clients')
    })

    const install = (who: Who, mode: object) =>
      send(who, 'post', INSTALL, { serverName: REMOTE, baseUrl: CONNECTOR_URL, ...mode })

    const clients = async () =>
      (
        await owner.query(
          `SELECT client_id AS client, cr_uid IS NOT NULL AS bound FROM dynamic_clients`
        )
      ).rows as object[]
    const has = (read: Promise<unknown>) =>
      read.then(
        () => true,
        () => false
      )
    const present = async (name = REMOTE) => ({
      atTheProvider: [...registered],
      rows: await clients(),
      secret: await has(cluster.getSecret(`${name}-oauth-client`, config.mcpServersNamespace)),
      resource: await has(cluster.getResource('mcpservers', name, config.mcpServersNamespace)),
    })
    const NOTHING = { atTheProvider: [], rows: [], secret: false, resource: false }

    /** Counts every row that was ever tried, also one that is gone again. */
    const triedRows = async () =>
      (await owner.query('SELECT last_value, is_called FROM dynamic_clients_id_seq')).rows[0]

    const succeeded = () => events('remote_oauth_server_installed')

    /** A row that an installation has left behind, long enough ago to be taken over. */
    async function abandoned() {
      const key: DynamicClientKey = {
        ownerKind: 'mcpserver',
        serverNamespace: config.mcpServersNamespace,
        serverName: REMOTE,
      }
      await insertDynamicClientPending(owner, deriveOAuthEncryptionKey(config.oauthEncryptionKey), {
        ...key,
        issuer: discovered.issuer,
        clientId: 'fixture-old',
        clientMode: 'public',
        registrationAccessToken: 'fixture-old-management',
        registrationClientUri: 'https://mcp.notion.com/register/fixture-old',
        installId: randomUUID(),
      })
      await owner.query(`UPDATE dynamic_clients SET updated_at = now() - interval '30 days'`)
      registered.add('fixture-old')
    }

    /** The database demotes the administrator together with the row of the client. */
    async function demotedWithTheRow({ id }: Who) {
      await owner.query(`
        CREATE OR REPLACE FUNCTION fixture_demotes() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER AS $$
        BEGIN
          UPDATE users SET is_administrator = false WHERE id = '${id}';
          RETURN NULL;
        END $$`)
      await owner.query(`
        CREATE TRIGGER fixture_demotes AFTER INSERT ON dynamic_clients
        FOR EACH ROW EXECUTE FUNCTION fixture_demotes()`)
    }

    it('succeeds with a client that it registers, and names the administrator', async () => {
      const admin = await administrator()
      expect((await install(admin, REGISTERED_BY_US)).status).toBe(201)
      expect(outside).toEqual([REGISTER, CREATE])
      expect(await present()).toEqual({
        atTheProvider: [CLIENT_ID],
        rows: [{ client: CLIENT_ID, bound: true }],
        secret: false,
        resource: true,
      })
      expect(succeeded()).toEqual([expect.objectContaining({ admin: admin.id })])
    })

    it('succeeds with a client that was registered before', async () => {
      const admin = await administrator()
      expect((await install(admin, REGISTERED_BEFORE)).status).toBe(201)
      expect(outside).toEqual([`createSecret ${SECRET}`, CREATE])
      expect(await present()).toEqual({ ...NOTHING, secret: true, resource: true })
      expect(succeeded()).toEqual([expect.objectContaining({ admin: admin.id })])
    })

    it('has the event of an old account as it was', async () => {
      expect((await install(await oldAdministrator(), REGISTERED_BY_US)).status).toBe(201)
      expect(succeeded()).toHaveLength(1)
      expect(succeeded()[0]).not.toHaveProperty('admin')
    })

    it.each([
      ['a client that it registers', REGISTERED_BY_US],
      ['a client that was registered before', REGISTERED_BEFORE],
    ])('does nothing with %s when demoted after the guard', async (_which, mode) => {
      const admin = await administrator()
      afterTheGuard = () => demote(admin)
      expect(await install(admin, mode)).toEqual(STALE)
      expect(outside).toEqual([])
      expect(await present()).toEqual(NOTHING)
      expect(succeeded()).toEqual([])
    })

    it('leaves nothing behind when demoted while the provider registers the client', async () => {
      const admin = await administrator()
      const rows = await triedRows()
      during = async call => {
        if (call === REGISTER) await demote(admin)
      }
      expect(await install(admin, REGISTERED_BY_US)).toEqual(STALE)
      expect(await triedRows()).toEqual(rows)
      expect(outside).toEqual([REGISTER, REVOKE])
      expect(await present()).toEqual(NOTHING)
      expect(events('remote_oauth_dcr_persist_failed')).toEqual([])
    })

    it('leaves nothing behind when demoted while the client is stored', async () => {
      const admin = await administrator()
      await demotedWithTheRow(admin)
      expect(await install(admin, REGISTERED_BY_US)).toEqual(STALE)
      expect(outside).toEqual([REGISTER, REVOKE])
      expect(await present()).toEqual(NOTHING)
      expect(succeeded()).toEqual([])
    })

    it('leaves nothing behind when demoted while the Secret is created', async () => {
      const admin = await administrator()
      during = async call => {
        if (call === `createSecret ${SECRET}`) await demote(admin)
      }
      expect(await install(admin, REGISTERED_BEFORE)).toEqual(STALE)
      expect(outside).toEqual([`createSecret ${SECRET}`, `deleteSecret ${SECRET}`])
      expect(await present()).toEqual(NOTHING)
      expect(succeeded()).toEqual([])
    })

    it('takes over the row of an abandoned installation', async () => {
      await abandoned()
      expect((await install(await administrator(), REGISTERED_BY_US)).status).toBe(201)
      expect(outside).toEqual([REGISTER, 'DELETE /register/fixture-old', CREATE])
      expect(await present()).toMatchObject({
        atTheProvider: [CLIENT_ID],
        rows: [{ client: CLIENT_ID, bound: true }],
      })
    })

    it('leaves the abandoned row alone when demoted before it takes it over', async () => {
      const admin = await administrator()
      await abandoned()
      let read = 0
      during = async call => {
        // Whether the name is in use is read before the registration and after it.
        if (call === 'getResource mcpservers' && ++read === 2) await demote(admin)
      }
      expect(await install(admin, REGISTERED_BY_US)).toEqual(STALE)
      expect(read).toBe(2)
      expect(outside).toEqual([REGISTER, REVOKE])
      expect(await present()).toEqual({
        ...NOTHING,
        atTheProvider: ['fixture-old'],
        rows: [{ client: 'fixture-old', bound: false }],
      })
    })

    it('creates no resource when demoted after it took the abandoned row over', async () => {
      const admin = await administrator()
      await abandoned()
      during = async call => {
        if (call === 'DELETE /register/fixture-old') await demote(admin)
      }
      expect(await install(admin, REGISTERED_BY_US)).toEqual(STALE)
      // The old client goes all the same: nobody has its credentials any more.
      expect(outside).toEqual([REGISTER, 'DELETE /register/fixture-old', REVOKE])
      expect(await present()).toEqual(NOTHING)
    })

    it.each([
      ['stores', async () => {}, 201],
      ['does not store', demote, 401],
    ])(
      '%s the client at the second attempt, when the first one met a row that is gone',
      async (_does, meanwhile, status) => {
        const admin = await administrator()
        await abandoned()
        beforeQuery = async text => {
          if (!/^\s*SELECT[^]*FROM dynamic_clients/.test(text)) return
          beforeQuery = async () => {}
          await owner.query('DELETE FROM dynamic_clients')
          await meanwhile(admin)
        }
        expect((await install(admin, REGISTERED_BY_US)).status).toBe(status)
        if (status === 201) return
        // Once, and not once for each of the two attempts.
        expect(outside).toEqual([REGISTER, REVOKE])
        expect(await present()).toEqual({ ...NOTHING, atTheProvider: ['fixture-old'] })
      }
    )

    it('is finished when the administrator is demoted while the resource is created', async () => {
      const admin = await administrator()
      during = async call => {
        if (call === CREATE) await demote(admin)
      }
      expect((await install(admin, REGISTERED_BY_US)).status).toBe(201)
      expect(await present()).toMatchObject({
        rows: [{ client: CLIENT_ID, bound: true }],
        resource: true,
      })
      expect(succeeded()).toEqual([expect.objectContaining({ admin: admin.id })])
    })

    it.each([
      ['a client that it registered', REGISTERED_BY_US, REVOKE],
      ['the Secret of a client', REGISTERED_BEFORE, `deleteSecret ${SECRET}`],
    ])(
      'removes %s although the administrator was demoted when the cluster refused',
      async (_what, mode, undo) => {
        const admin = await administrator()
        during = async call => {
          if (call !== CREATE) return
          await demote(admin)
          throw Object.assign(new Error('the cluster is busy'), { code: 409 })
        }
        expect((await install(admin, mode)).status).toBe(409)
        expect(outside.at(-1)).toBe(undo)
        expect(await present()).toEqual(NOTHING)
      }
    )

    it('removes everything although the administrator was demoted when the row is not bound', async () => {
      const admin = await administrator()
      beforeQuery = async text => {
        if (!/^\s*UPDATE dynamic_clients/.test(text)) return
        await demote(admin)
        throw new Error('the database is busy')
      }
      expect((await install(admin, REGISTERED_BY_US)).status).toBe(500)
      expect(outside).toEqual([REGISTER, CREATE, 'deleteResource mcpservers', REVOKE])
      expect(await present()).toEqual(NOTHING)
    })

    it.each([
      ['a client that it registers', REGISTERED_BY_US, REGISTER],
      ['a client that was registered before', REGISTERED_BEFORE, `createSecret ${SECRET}`],
    ])('leaves no secret of %s in the log or the answer', async (_which, mode, step) => {
      const admin = await administrator()
      const answers = [await install(admin, mode)]
      expect(answers[0]!.status).toBe(201)
      await cluster.deleteResource('mcpservers', REMOTE, config.mcpServersNamespace)
      await cluster.deleteSecret(SECRET, config.mcpServersNamespace)
      await owner.query('DELETE FROM dynamic_clients')
      during = async call => {
        if (call === step) await demote(admin)
      }
      answers.push(await install(admin, mode))
      expect(answers[1]).toEqual(STALE)
      const written = [...log.lines, ...answers.map(answer => answer.text)].join('\n')
      expect(written).toContain('admin_proof_stale')
      for (const secret of [
        REGISTERED_BEFORE.clientSecret,
        DCR_CONFIDENTIAL_REGISTRATION_RESPONSE.client_secret,
        DCR_CONFIDENTIAL_REGISTRATION_RESPONSE.registration_access_token,
      ]) {
        expect(written).not.toContain(secret)
      }
    })

    describe('when Kubernetes does not answer in time', () => {
      const RESOURCE = `POST mcpservers/${REMOTE}`
      const KEPT = {
        [REGISTERED_BY_US.mode]: {
          ...NOTHING,
          atTheProvider: [CLIENT_ID],
          rows: [{ client: CLIENT_ID, bound: false }],
        },
        [REGISTERED_BEFORE.mode]: { ...NOTHING, secret: true },
      }
      const unknown = () => events('remote_install_outcome_unknown')
      const notCreated = () => kubernetes.remove('mcpservers', config.mcpServersNamespace, REMOTE)

      beforeEach(realClient)

      it.each([
        ['a client that it registers', REGISTERED_BY_US],
        ['a client that was registered before', REGISTERED_BEFORE],
      ])('keeps what the connector needs, with %s', async (_which, mode) => {
        const admin = await administrator()
        silent(RESOURCE)
        expect(await install(admin, mode)).toEqual(UNKNOWN)
        expect(outside.at(-1)).toBe(CREATE)
        expect(await present()).toEqual({ ...KEPT[mode.mode], resource: true })
        expect(succeeded()).toEqual([])
        expect(unknown()).toEqual([
          expect.objectContaining({ serverName: REMOTE, step: 'mcp_server', admin: admin.id }),
        ])
        // Whoever installs it again learns that it is there.
        answering()
        outside = []
        expect(await install(admin, mode)).toEqual(refused(409, 'server_name_in_use'))
        expect(outside).toEqual([])
      })

      it('can be repeated when the row has expired and there is no connector', async () => {
        const admin = await administrator()
        silent(RESOURCE, notCreated)
        expect(await install(admin, REGISTERED_BY_US)).toEqual(UNKNOWN)
        expect(await present()).toEqual(KEPT[REGISTERED_BY_US.mode])
        answering()
        expect(await install(admin, REGISTERED_BY_US)).toEqual(refused(409, 'install_in_progress'))
        await owner.query(`UPDATE dynamic_clients SET updated_at = now() - interval '11 minutes'`)
        expect((await install(admin, REGISTERED_BY_US)).status).toBe(201)
      })

      it.each([
        ['the connector', RESOURCE, 'mcp_server'],
        ['the Secret itself', `POST secrets/${SECRET}`, 'secret'],
      ])('names the Secret that is left without %s', async (_what, call, step) => {
        const admin = await administrator()
        silent(call, notCreated)
        expect(await install(admin, REGISTERED_BEFORE)).toEqual(UNKNOWN)
        expect(await present()).toEqual(KEPT[REGISTERED_BEFORE.mode])
        expect(unknown()).toEqual([expect.objectContaining({ serverName: REMOTE, step })])
        answering()
        const again = await install(admin, REGISTERED_BEFORE)
        expect(again.status).toBe(409)
        expect((again.body as { error: string }).error).toContain(SECRET)
        const identity = await identityIn(config.mcpServersNamespace, SECRET)
        const path = `/admin/mcp-secrets/${SECRET}`
        expect((await send(admin, 'delete', path, identity)).status).toBe(200)
        expect((await install(admin, REGISTERED_BEFORE)).status).toBe(201)
      })

      it('waits as before for an old account', async () => {
        const old = await oldAdministrator()
        kubernetes.afterCall = async call => {
          if (call === RESOURCE) await new Promise(resolve => setTimeout(resolve, 500))
        }
        expect((await install(old, REGISTERED_BEFORE)).status).toBe(201)
      })
    })

    describe('from the marketplace', () => {
      const ENTRY = { name: '@evenfire/fixture-notes', version: '1.0.0' }
      const SLOT = deriveCatalogRemoteServerName(ENTRY.name, 'user')
      const SLOT_SECRET = `${SLOT}-oauth-client`
      const REPORT = 'reported to the marketplace'
      const MODES: [string, object][] = [
        ['a client that it registers', REGISTERED_BY_US],
        ['a client that was registered before', REGISTERED_BEFORE],
      ]

      beforeEach(() => {
        const row = registryEntryRow(
          {
            ...ENTRY,
            mcpServer: {
              serverMode: 'remote',
              transport: 'streamableHttp',
              remoteEndpoints: [{ url: CONNECTOR_URL }],
              oauth: {
                source: 'remote',
                allowedGrantScopes: ['user'],
                expectedRegistration: 'dcr',
              },
            },
          },
          { kind: 'curator-machine' }
        )
        const entries = exactRegistryFetch([row as unknown as typeof ENTRY])
        vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
          if (init?.method !== 'POST') return entries(input)
          expect(String(input)).toMatch(/\/report-install$/)
          outside.push(REPORT)
          return Response.json({ acknowledged: true, stored: true })
        })
      })

      const installEntry = (who: Who, mode: object) =>
        send(who, 'post', INSTALL, { catalogEntry: ENTRY, grantScope: 'user', ...mode })

      it('is reported when the connector is there', async () => {
        const admin = await administrator()
        expect((await installEntry(admin, REGISTERED_BEFORE)).status).toBe(201)
        expect(outside).toEqual([`createSecret ${SLOT_SECRET}`, CREATE, REPORT])
        expect(await present(SLOT)).toEqual({ ...NOTHING, secret: true, resource: true })
        expect(succeeded()).toEqual([expect.objectContaining({ admin: admin.id })])
      })

      it.each(MODES)('does nothing with %s when demoted after the guard', async (_which, mode) => {
        const admin = await administrator()
        afterTheGuard = () => demote(admin)
        expect(await installEntry(admin, mode)).toEqual(STALE)
        expect(outside).toEqual([])
        expect(await present(SLOT)).toEqual(NOTHING)
      })

      it('says that the administrator was demoted, and not that the place is taken', async () => {
        const admin = await administrator()
        seeded(config.mcpServersNamespace, SLOT_SECRET)
        expect(await installEntry(admin, REGISTERED_BEFORE)).toEqual(
          refused(409, 'install_in_progress')
        )
        outside = []
        afterTheGuard = () => demote(admin)
        expect(await installEntry(admin, REGISTERED_BEFORE)).toEqual(STALE)
        expect(outside).toEqual([])
      })

      it('leaves nothing behind when demoted while the Secret is created', async () => {
        const admin = await administrator()
        during = async call => {
          if (call === `createSecret ${SLOT_SECRET}`) await demote(admin)
        }
        expect(await installEntry(admin, REGISTERED_BEFORE)).toEqual(STALE)
        expect(outside).toEqual([`createSecret ${SLOT_SECRET}`, `deleteSecret ${SLOT_SECRET}`])
        expect(await present(SLOT)).toEqual(NOTHING)
      })

      it('is reported although the administrator is demoted while the resource is created', async () => {
        const admin = await administrator()
        during = async call => {
          if (call === CREATE) await demote(admin)
        }
        expect((await installEntry(admin, REGISTERED_BY_US)).status).toBe(201)
        expect(outside).toEqual([REGISTER, CREATE, REPORT])
      })

      it.each([
        ['the Secret', `POST secrets/${SLOT_SECRET}`, 'secret'],
        ['the connector', `POST mcpservers/${SLOT}`, 'mcp_server'],
      ])(
        'has an unknown result when Kubernetes does not answer for %s',
        async (_what, call, step) => {
          await realClient()
          const admin = await administrator()
          silent(call)
          expect(await installEntry(admin, REGISTERED_BEFORE)).toEqual(UNKNOWN)
          expect(events('remote_install_outcome_unknown')).toEqual([
            expect.objectContaining({ serverName: SLOT, step, admin: admin.id }),
          ])
          // Nothing is taken back, and nothing is counted as installed.
          expect((await present(SLOT)).secret).toBe(true)
          expect(outside).not.toContain(`deleteSecret ${SLOT_SECRET}`)
          expect(outside).not.toContain(REPORT)
        }
      )
    })

    it('looks whether its undo has happened when that gets no answer', async () => {
      // An old definition of the resource drops the profile, so everything is removed.
      discovered = { ...discovered, asProfile: 'entra-v2' }
      const deletions = [`deleteResource mcpservers`, `deleteSecret ${SECRET}`]
      const create = cluster.createResource.bind(cluster)
      cluster.createResource = async (plural, { metadata, spec }, namespace) => {
        const { asProfile: _dropped, ...oauth } = spec!.oauth as Record<string, unknown>
        return create(plural, { metadata, spec: { ...spec, oauth } }, namespace)
      }
      during = async call => {
        if (call === deletions[0]) {
          await cluster.deleteResource('mcpservers', REMOTE, config.mcpServersNamespace)
        } else if (call === deletions[1]) {
          await cluster.deleteSecret(SECRET, config.mcpServersNamespace)
        } else return
        throw new KubernetesWriteUnknownError()
      }
      const answer = await install(await administrator(), {
        ...REGISTERED_BEFORE,
        scopes: [`${new URL(CONNECTOR_URL).origin}/read`],
      })
      expect(answer).toEqual(refused(409, 'mcpserver_crd_outdated'))
      expect(await present()).toEqual(NOTHING)
      expect(events('remote_install_crd_outdated_rollback_failed')).toEqual([])
    })

    it('can be looked at first, which changes nothing', async () => {
      const answer = await send(await administrator(), 'post', `${INSTALL}/discover`, {
        baseUrl: CONNECTOR_URL,
      })
      expect(answer.status).toBe(200)
      expect(outside).toEqual([])
      expect(await present()).toEqual(NOTHING)
    })
  })
})
