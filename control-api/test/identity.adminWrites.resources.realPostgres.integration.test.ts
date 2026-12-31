import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Express } from 'express'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import {
  type IncomingMessage,
  type Server,
  type ServerResponse,
  createServer,
  request as httpRequest,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { Pool, type PoolClient } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { pool as corePool } from '../src/db.js'
import { deriveOAuthEncryptionKey } from '../src/oauth/encryption.js'
import { upsertOAuthGrant } from '../src/oauth/store.js'
import { closeTracingPools, getTracingPools } from '../src/services/tracing/pools.js'
import { signAdminToken, signCanonicalAdminToken } from '../src/utils/auth/adminAuthToken.js'
import { CONTROL_UI_ADMIN_SESSION_COOKIE } from '../src/utils/auth/sessionCookies.js'
import { errorsOfTheRun } from './helpers/errorsOfTheRun.js'
import { MigrationDatabases, runInitDb } from './helpers/migrationDatabases.js'
import { type PinoOutputCapture, capturePinoOutput } from './helpers/pinoOutputCapture.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { WritableKubernetesApi } from './helpers/writableKubernetesApi.js'
import './realPostgres.requirement.js'

// How long PostgreSQL keeps a transaction open that waits for Kubernetes.
vi.hoisted(() => vi.stubEnv('CONTROL_API_HOST_MODEL_WRITE_LOCK_IDLE_TIMEOUT_MS', '2500'))

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

/**
 * What the writes below answered, asked and left behind for an old account before
 * they checked it a second time, recorded with that code. A uuid stands there as
 * `uuid`. Change the file by hand: a recording of the code under test would prove
 * nothing.
 */
const OLD_ACCOUNTS = new URL('./fixtures/resourceWritesOfOldAccounts.json', import.meta.url)

const DEPLOYMENT = 'fixture-deployment'
const MEMBER = '00000000-0000-4000-8000-000000000001'
const HOSTS = config.hostsNamespace
const CONTEXTS = config.contextsNamespace
const CONNECTORS = config.mcpServersNamespace
const CHANNELS = config.communicationChannelsNamespace

type Who = { id: string; token: string }
type Call = { method: 'post' | 'put' | 'delete' | 'get'; path: string; body?: object }

/** One request of an administrator that succeeds, and what it writes to the cluster. */
type Write = Call & {
  status: number
  writes: string[]
  /** The last step before its first write. Left out: the guard. */
  last?: string
}

const SPEC_OF_A_HOST = { host: 'trader', contextRef: 'alpha' }
const LISTED = { mode: 'members', users: [], teams: [] }

const WRITES = {
  'a Context is created': {
    method: 'post',
    path: '/contexts',
    body: { metadata: { name: 'beta' }, spec: { contextId: 'beta', mcpServers: ['files'] } },
    status: 201,
    last: 'GET mcpservers/files',
    writes: ['POST contexts/beta'],
  },
  'a Host is created': {
    method: 'post',
    path: '/hosts',
    body: { metadata: { name: 'analyst' }, spec: { host: 'analyst', contextRef: 'alpha' } },
    status: 201,
    last: 'SELECT 1',
    writes: ['POST hosts/analyst'],
  },
  'a channel is created': {
    method: 'post',
    path: '/communication-channels',
    body: { metadata: { name: 'sales' }, spec: { hostRef: 'trader', access: LISTED } },
    status: 201,
    writes: ['POST communicationchannels/sales'],
  },
  'a channel with credentials is created': {
    method: 'post',
    path: '/communication-channels',
    body: {
      metadata: { name: 'sales' },
      spec: { hostRef: 'trader', access: LISTED, telegram: [] },
      credentials: { 'telegram-bot-token': 'fixture-token' },
    },
    status: 201,
    writes: ['POST secrets/cc-sales-credentials', 'POST communicationchannels/sales'],
  },
  'a channel for everybody is created': {
    method: 'post',
    path: '/communication-channels',
    body: {
      metadata: { name: 'sales' },
      spec: { hostRef: 'trader', access: { mode: 'workspace' } },
    },
    status: 201,
    last: 'SELECT 1',
    writes: ['POST communicationchannels/sales'],
  },
  'a Context is changed': {
    method: 'put',
    path: '/contexts/alpha',
    body: { spec: { contextId: 'alpha', mcpServers: [] } },
    status: 200,
    last: 'GET contexts/alpha',
    writes: ['PUT contexts/alpha'],
  },
  'a connector is changed': {
    method: 'put',
    path: '/mcp-servers/files',
    body: { spec: { image: 'fixture/files:1' } },
    status: 200,
    last: 'GET mcpservers/files',
    writes: ['PUT mcpservers/files'],
  },
  'a Host is changed': {
    method: 'put',
    path: '/hosts/trader',
    body: { spec: { ...SPEC_OF_A_HOST, contextRef: 'beta' } },
    status: 200,
    last: 'SELECT 1',
    writes: ['PUT hosts/trader'],
  },
  'a channel is changed': {
    method: 'put',
    path: '/communication-channels/support',
    body: { spec: { hostRef: 'trader', access: LISTED, telegram: [] } },
    status: 200,
    last: 'GET communicationchannels/support',
    writes: ['PUT communicationchannels/support'],
  },
  'a connector is deleted': {
    method: 'delete',
    path: '/mcp-servers/files',
    status: 200,
    last: 'GET contexts/alpha',
    writes: [
      'PUT contexts/alpha',
      'PUT contexts/gamma',
      'DELETE secrets/files-credentials',
      'DELETE mcpservers/files',
    ],
  },
  'a channel is deleted': {
    method: 'delete',
    path: '/communication-channels/support',
    status: 200,
    last: 'GET secrets/cc-support-credentials',
    writes: ['DELETE communicationchannels/support', 'DELETE secrets/cc-support-credentials'],
  },
  'a Context is deleted': {
    method: 'delete',
    path: '/contexts/alpha',
    status: 200,
    writes: ['DELETE contexts/alpha'],
  },
  'a guardrail hook is deleted': {
    method: 'delete',
    path: '/llm-hooks/audit',
    status: 200,
    last: 'GET hosts/clerk',
    writes: ['PUT hosts/clerk', 'PUT hosts/trader', 'DELETE llmhooks/audit'],
  },
  'the personality of a Host is changed': {
    method: 'put',
    path: '/hosts/trader/personalization',
    body: { soul: 'fixture', resourceVersion: '4' },
    status: 200,
    last: 'GET hosts/trader',
    writes: ['PUT hosts/trader'],
  },
  'a variable of a Host is deleted': {
    method: 'delete',
    path: '/hosts/trader/env/FEATURE_FLAG',
    status: 204,
    last: 'GET secrets/host-trader-env-secret',
    writes: ['PUT configmaps/host-trader-env', 'PUT secrets/host-trader-env-secret'],
  },
  'a shared filesystem is created': {
    method: 'post',
    path: '/shared-filesystems',
    body: { name: 'plans', size: '5Gi' },
    status: 201,
    writes: ['POST sharedfilesystems/plans'],
  },
  'a shared filesystem is deleted': {
    method: 'delete',
    path: '/shared-filesystems/reports',
    status: 204,
    writes: ['DELETE sharedfilesystems/reports'],
  },
} satisfies Record<string, Write>
type Name = keyof typeof WRITES
const NAMES = Object.keys(WRITES) as Name[]
const writeOf = (name: Name): Write => WRITES[name]

const UUID = /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g
/** The last question of the guard in front of these routes. */
const GUARD = 'SELECT control_admin_revoked_tokens'
/** A write that was sent to the cluster, also one that it did not accept. */
const SENT = /^(POST|PUT|PATCH|DELETE) \w+\//

describeRealPostgres('the writes of administrators to resources, Hosts and channels', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let databaseName: string
  let floors: string
  let owner: Pool
  let serving: Pool
  let app: Express
  const cluster = new WritableKubernetesApi()
  /** Closed at the end of the suite. */
  const servers: Server[] = []

  /** What a request has asked the database and the cluster, in order. */
  let steps: string[] = []
  /** Runs once, right after the first step that matches. */
  let after: { step: string; act: () => Promise<void> } | undefined

  async function passed(step: string) {
    steps.push(step)
    if (after?.step !== step) return
    const { act } = after
    after = undefined
    await act()
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    const database = await databases.create('admin_resources')
    databaseName = database.database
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

    // The operations on Hosts are recorded over a pool of their own.
    vi.stubEnv('TRACING_INGEST_PG_CONNECTION_STRING', database.url.toString())
    getTracingPools().traceIngestPool.on('connect', watch)

    floors = await mkdtemp(join(tmpdir(), 'admin-resources-floor-'))
    await writeFile(join(floors, 'identityAuthority'), 'canonical')
    await writeFile(join(floors, 'deploymentId'), DEPLOYMENT)
    await cluster.start()
    app = createApp(await cluster.gateway())
  }, 120_000)

  afterAll(async () => {
    try {
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
      for (const server of servers) {
        server.closeAllConnections()
        await new Promise(resolve => server.close(resolve))
      }
      await cluster.stop()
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
      const result = await query(text, ...rest)
      const [verb, next = ''] = text.match(/\w+/g) ?? []
      const table = /\b(?:FROM|INTO|UPDATE)\s+(\w+)/i.exec(text)?.[1]
      await passed(`${verb} ${table ?? next}`.trim())
      return result
    }) as typeof client.query
  }

  beforeEach(async () => {
    config.identityFloorDir = floors
    await record('canonical')
    await owner.query('TRUNCATE users, teams, control_admin_users CASCADE')
    await owner.query(`INSERT INTO users (id, email) VALUES ($1, 'fixture@example.test')`, [MEMBER])
    after = undefined
    cluster.reset()
    cluster.seed('contexts', CONTEXTS, 'alpha', {
      spec: { contextId: 'alpha', mcpServers: ['files', 'mail'] },
    })
    cluster.seed('contexts', CONTEXTS, 'gamma', {
      spec: { contextId: 'gamma', mcpServers: ['files'] },
    })
    cluster.seed('hosts', HOSTS, 'clerk', {
      spec: { host: 'clerk', guardrails: { hooks: { input: [{ id: 'audit' }] } } },
    })
    cluster.seed('hosts', HOSTS, 'trader', {
      spec: { ...SPEC_OF_A_HOST, guardrails: { hooks: { input: [{ id: 'audit' }] } } },
    })
    cluster.seed('mcpservers', CONNECTORS, 'files', { spec: { image: 'fixture/files:0' } })
    cluster.seed('secrets', CONNECTORS, 'files-credentials', { stringData: { KEY: 'fixture' } })
    cluster.seed('communicationchannels', CHANNELS, 'support', {
      spec: {
        hostRef: 'trader',
        access: LISTED,
        telegram: [],
        credentialsSecretRef: { name: 'cc-support-credentials' },
      },
    })
    cluster.seed('secrets', CHANNELS, 'cc-support-credentials', {
      stringData: { 'telegram-bot-token': 'fixture-token' },
    })
    cluster.seed('llmhooks', config.llmHooksNamespace, 'audit', { spec: {} })
    cluster.seed('configmaps', HOSTS, 'host-trader-env', { data: { FEATURE_FLAG: 'on' } })
    cluster.seed('secrets', HOSTS, 'host-trader-env-secret', {
      stringData: { FEATURE_FLAG: 'on' },
    })
    cluster.seed('sharedfilesystems', config.sharedFilesystemsNamespace, 'reports', { spec: {} })
    cluster.afterCall = passed
    steps = []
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

  /** Sends now: supertest waits for the first `then`. */
  const send = ({ method, path, body }: Call, { token }: Who) =>
    request(app)
      [method](`/api/v1/admin${path}`)
      .set('Cookie', `${CONTROL_UI_ADMIN_SESSION_COOKIE}=${token}`)
      .send(body)
      .then(answer => answer)

  /** What a request has left in the database: the agents of the member, and its operations. */
  async function rows({ id }: Who) {
    const agents = await owner.query('SELECT agent_name FROM user_agents WHERE user_id = $1', [
      MEMBER,
    ])
    const operations = await owner.query(
      `SELECT target_ref || ' ' || outcome AS operation FROM administrative_events
        WHERE operator_sub = $1 ORDER BY ingest_sequence`,
      [id]
    )
    return {
      agents: agents.rows.map(row => (row as { agent_name: string }).agent_name),
      operations: operations.rows.map(row => (row as { operation: string }).operation),
    }
  }

  const demote = async ({ id }: Who) => {
    await owner.query('UPDATE users SET is_administrator = false WHERE id = $1', [id])
  }
  /** As PostgreSQL does with a transaction that waits for too long. */
  const endOpenTransaction = async () => {
    const ended = await adminPool.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = $1 AND pid <> pg_backend_pid() AND state = 'idle in transaction'`,
      [databaseName]
    )
    expect(ended.rowCount).toBe(1)
  }
  /** Sends `call`, and takes the rights away right after `step`. */
  async function sendDemotedAfter(step: string, call: Call) {
    const admin = await administrator()
    after = { step, act: () => demote(admin) }
    const answer = await send(call, admin)
    expect(after).toBeUndefined()
    return { answer, sent: steps.filter(taken => SENT.test(taken)), rows: await rows(admin) }
  }

  const STALE = expect.objectContaining({
    status: 401,
    body: expect.objectContaining({ error: 'admin_proof_stale' }),
  })

  // ── Every write ───────────────────────────────────────────────────────────

  it.each(NAMES)('%s by an administrator with a member account', async name => {
    const errors = await errorsOfTheRun(async () => {
      expect((await send(WRITES[name], await administrator())).status).toBe(WRITES[name].status)
    })
    expect(errors).toEqual([])
    expect(cluster.writes).toEqual(WRITES[name].writes)
  })

  it.each(NAMES)('not when the person is demoted before it: %s', async name => {
    const { answer, sent, rows } = await sendDemotedAfter(writeOf(name).last ?? GUARD, WRITES[name])
    expect(answer).toEqual(STALE)
    expect(sent).toEqual([])
    expect(rows.agents).toEqual([])
    expect(rows.operations.filter(operation => !/ (attempted|failed)$/.test(operation))).toEqual([])
    // Nothing else was changed either, not even what completes such a write.
    expect(steps.filter(step => /^(INSERT|UPDATE|DELETE) (?!user_)\w+$/.test(step))).toEqual([])
  })

  it.each(NAMES)('%s by an old account as before', async name => {
    const admin = await legacyAdministrator()
    const answer = await send(WRITES[name], admin)
    expect(answer.status).toBe(WRITES[name].status)
    const { body } = answer
    const recorded = JSON.stringify({ body, steps, rows: await rows(admin) }).replace(UUID, 'uuid')
    const recordings = JSON.parse(await readFile(OLD_ACCOUNTS, 'utf8')) as Record<string, unknown>
    expect(JSON.parse(recorded)).toEqual(recordings[name])
  })

  // ── A Context that gets a connector ───────────────────────────────────────

  /** Each looks for the connector that the Context gets, before it writes. */
  const givesAConnector = (connector: string): [string, Call][] => [
    [
      'is created',
      {
        method: 'post',
        path: '/contexts',
        body: {
          metadata: { name: 'beta' },
          spec: { contextId: 'beta', mcpServers: [connector] },
        },
      },
    ],
    [
      'is changed',
      {
        method: 'put',
        path: '/contexts/empty',
        body: { spec: { contextId: 'empty', mcpServers: [connector] } },
      },
    ],
  ]
  const seedEmptyContext = () =>
    cluster.seed('contexts', CONTEXTS, 'empty', { spec: { contextId: 'empty', mcpServers: [] } })

  it.each(givesAConnector('files'))(
    'a Context %s without the connector that was found, when the person is demoted then',
    async (_what, call) => {
      seedEmptyContext()
      const { answer, sent } = await sendDemotedAfter('GET mcpservers/files', call)
      expect(answer).toEqual(STALE)
      expect(sent).toEqual([])
    }
  )

  it.each(givesAConnector('absent'))(
    'only an administrator learns that a connector is unknown when a Context %s',
    async (_what, call) => {
      seedEmptyContext()
      const admin = await administrator()
      expect(await send(call, admin)).toMatchObject({
        status: 422,
        body: { error: 'unknown_mcp_server', mcpServers: ['absent'] },
      })
      await demote(admin)
      steps = []
      expect((await send(call, admin)).status).toBe(401)
      expect(steps.filter(step => /^[A-Z]+ \w+\//.test(step))).toEqual([])
    }
  )

  // ── More than one write ───────────────────────────────────────────────────

  it('a second attempt asks again', async () => {
    cluster.conflictOnce('PUT contexts/alpha')
    const { answer, sent } = await sendDemotedAfter(
      'PUT contexts/alpha',
      WRITES['a Context is changed']
    )
    expect(answer).toEqual(STALE)
    expect(sent).toEqual(['PUT contexts/alpha'])
    expect(cluster.writes).toEqual([])
  })

  it('the Secret of a channel that is not created any more is taken back', async () => {
    const { answer } = await sendDemotedAfter(
      'POST secrets/cc-sales-credentials',
      WRITES['a channel with credentials is created']
    )
    expect(answer).toEqual(STALE)
    expect(cluster.writes).toEqual([
      'POST secrets/cc-sales-credentials',
      'DELETE secrets/cc-sales-credentials',
    ])
  })

  it.each<[string, Call, string[]]>([
    [
      'with credentials is created',
      {
        ...WRITES['a channel with credentials is created'],
        body: {
          ...WRITES['a channel with credentials is created'].body,
          spec: { hostRef: 'trader', access: { mode: 'workspace' }, telegram: [] },
        },
      },
      ['POST secrets/cc-sales-credentials', 'DELETE secrets/cc-sales-credentials'],
    ],
    [
      'is changed',
      {
        ...WRITES['a channel is changed'],
        body: {
          spec: { hostRef: 'trader', telegram: [] },
          accessChange: {
            base: { hostRef: 'trader', ...LISTED },
            access: { mode: 'workspace' },
          },
        },
      },
      [],
    ],
  ])('nobody gets a grant when a channel for everybody %s too late', async (_, call, writes) => {
    // Right after the transaction with the grants has proved that it is still open.
    const { answer, rows } = await sendDemotedAfter('SELECT 1', call)
    expect(answer).toEqual(STALE)
    expect(cluster.writes).toEqual(writes)
    expect(rows.agents).toEqual([])
  })

  it('a channel whose grants are lost is taken back although the person is demoted', async () => {
    const write = WRITES['a channel for everybody is created']
    const admin = await administrator()
    const step = 'POST communicationchannels/sales'
    after = {
      step,
      act: async () => {
        await endOpenTransaction()
        await demote(admin)
      },
    }
    expect((await send(write, admin)).status).toBe(500)
    expect(cluster.writes).toEqual([step, 'DELETE communicationchannels/sales'])
    expect((await rows(admin)).agents).toEqual([])
  })

  it.each([
    ['the next Host', 'PUT hosts/clerk', ['PUT hosts/clerk']],
    ['the hook itself', 'PUT hosts/trader', ['PUT hosts/clerk', 'PUT hosts/trader']],
  ])('the deletion of a hook stops before %s', async (_what, step, writes) => {
    const { answer } = await sendDemotedAfter(step, WRITES['a guardrail hook is deleted'])
    expect(answer).toEqual(STALE)
    expect(cluster.writes).toEqual(writes)
  })

  it('the deletion of a variable stops before the second object', async () => {
    const { answer } = await sendDemotedAfter(
      'PUT configmaps/host-trader-env',
      WRITES['a variable of a Host is deleted']
    )
    expect(answer).toEqual(STALE)
    expect(cluster.writes).toEqual(['PUT configmaps/host-trader-env'])
  })

  // ── A channel that is gone, or whose name is taken ────────────────────────

  const refusedWith = (status: number, code: string) =>
    expect.objectContaining({ status, body: expect.objectContaining({ code }) })
  const GONE = refusedWith(404, 'communication_channel_not_found')
  const TAKEN = refusedWith(409, 'communication_channel_name_taken')

  /** Runs `act` right after `step` was taken for the given time. */
  function afterTimes(times: number, step: string, act: () => Promise<void>) {
    after = { step, act: times === 1 ? act : async () => afterTimes(times - 1, step, act) }
  }

  const FIRST_CREDENTIALS: Call = {
    method: 'put',
    path: '/communication-channels/bare/credentials',
    body: { 'telegram-bot-token': 'fixture-token' },
  }
  const FIRST_SECRET = 'POST secrets/cc-bare-credentials'
  /**
   * The channel, the change, what is sent before the channel itself is changed, and
   * the attempt during which somebody deletes the channel. Only the first credentials
   * are tried again after a conflict.
   */
  const CHANGES_OF_A_CHANNEL: [string, string, Call, string[], number][] = [
    ['changed', 'support', WRITES['a channel is changed'], [], 1],
    ['given its first credentials', 'bare', FIRST_CREDENTIALS, [FIRST_SECRET], 1],
    ['given its first credentials again', 'bare', FIRST_CREDENTIALS, [FIRST_SECRET], 2],
  ]

  /**
   * Sends `call`, and runs `act` between the read and the check of the given attempt.
   * The first read of all is the one of the route.
   */
  async function sendDuringAttempt(
    attempt: number,
    name: string,
    call: Call,
    admin: Who,
    act: () => Promise<void> = async () => {}
  ) {
    cluster.seed('communicationchannels', CHANNELS, 'bare', {
      spec: { hostRef: 'trader', access: LISTED, telegram: [] },
    })
    const put = `PUT communicationchannels/${name}`
    for (let earlier = 1; earlier < attempt; earlier += 1) cluster.conflictOnce(put)
    afterTimes(attempt + 1, `GET communicationchannels/${name}`, async () => {
      cluster.remove('communicationchannels', CHANNELS, name)
      await act()
    })
    const answer = await send(call, admin)
    expect(after).toBeUndefined()
    return { answer, puts: steps.filter(step => step === put).length }
  }

  it.each(CHANGES_OF_A_CHANNEL)(
    'a channel that is deleted while it is %s is reported as missing',
    async (_, name, call, _before, attempt) => {
      const admin = await administrator()
      const { answer, puts } = await sendDuringAttempt(attempt, name, call, admin)
      expect(answer).toEqual(GONE)
      expect(puts).toBe(attempt)
    }
  )

  it.each(CHANGES_OF_A_CHANNEL)(
    'not to somebody who was demoted: a channel that is deleted while it is %s',
    async (_, name, call, before, attempt) => {
      const admin = await administrator()
      const demoted = () => demote(admin)
      const { answer, puts } = await sendDuringAttempt(attempt, name, call, admin, demoted)
      expect(answer).toEqual(STALE)
      expect(puts).toBe(attempt - 1)
      // The Secret of refused credentials is taken back.
      const undone = before.map(step => step.replace('POST', 'DELETE'))
      expect(cluster.writes).toEqual([...before, ...undone])
    }
  )

  const SALES_CHANNEL = 'POST communicationchannels/sales'
  const SALES_SECRET = 'POST secrets/cc-sales-credentials'
  const UNDO_SECRET = 'DELETE secrets/cc-sales-credentials'
  /** Who has the name, the create, the object, the last step before, and what is sent. */
  const TAKEN_NAMES: [string, Name, string, string, string[]][] = [
    ['channel', 'a channel is created', 'communicationchannels/sales', GUARD, [SALES_CHANNEL]],
    [
      'channel',
      'a channel for everybody is created',
      'communicationchannels/sales',
      'SELECT 1',
      [SALES_CHANNEL],
    ],
    [
      'channel',
      'a channel with credentials is created',
      'communicationchannels/sales',
      SALES_SECRET,
      [SALES_SECRET, SALES_CHANNEL, UNDO_SECRET],
    ],
    [
      'Secret',
      'a channel with credentials is created',
      'secrets/cc-sales-credentials',
      GUARD,
      [SALES_SECRET],
    ],
  ]
  function seedTaken(object: string) {
    const [plural, name] = object.split('/') as [string, string]
    cluster.seed(plural, CHANNELS, name, {})
  }

  it.each(TAKEN_NAMES)(
    'the name of another %s is reported as taken when %s',
    async (_, name, object, _last, sent) => {
      seedTaken(object)
      const admin = await administrator()
      expect(await send(WRITES[name], admin)).toEqual(TAKEN)
      expect(steps.filter(step => SENT.test(step))).toEqual(sent)
      expect((await rows(admin)).agents).toEqual([])
    }
  )

  it.each(TAKEN_NAMES)(
    'not to somebody who was demoted: the name of another %s when %s',
    async (_, name, object, last, sent) => {
      seedTaken(object)
      const refused = await sendDemotedAfter(last, WRITES[name])
      expect(refused.answer).toEqual(STALE)
      expect(refused.sent).toEqual(sent.filter(step => step !== SALES_CHANNEL && last !== GUARD))
      expect(refused.rows.agents).toEqual([])
    }
  )

  // ── What has begun is completed ───────────────────────────────────────────

  it.each<[Name, string]>([
    ['a channel is deleted', 'DELETE communicationchannels/support'],
    ['a connector is deleted', 'PUT contexts/alpha'],
    ['a Context is changed', 'PUT contexts/alpha'],
    ['a Context is deleted', 'DELETE contexts/alpha'],
  ])('%s to the end although the person is demoted after %s', async (name, step) => {
    const { answer } = await sendDemotedAfter(step, WRITES[name])
    expect(answer.status).toBe(200)
    expect(cluster.writes).toEqual(WRITES[name].writes)
    expect(steps).toContain(
      name === 'a channel is deleted'
        ? 'DELETE external_channel_refused_messages'
        : 'DELETE oauth_grants'
    )
  })

  const DELETE_CONNECTOR = WRITES['a connector is deleted']

  it('the first attempt to take a connector out of a Context does not count as begun', async () => {
    cluster.conflictOnce('PUT contexts/alpha')
    const { answer, sent } = await sendDemotedAfter('PUT contexts/alpha', DELETE_CONNECTOR)
    expect(answer).toEqual(STALE)
    expect(sent).toEqual(['PUT contexts/alpha'])
    expect(cluster.writes).toEqual([])
  })

  /** Takes the connector out of every Context, and with `bare` its Secret away as well. */
  const disconnect = (bare: boolean) => {
    for (const name of ['alpha', 'gamma']) {
      cluster.seed('contexts', CONTEXTS, name, { spec: { contextId: name, mcpServers: [] } })
    }
    if (bare) cluster.remove('secrets', CONNECTORS, 'files-credentials')
  }

  it.each([
    ['the Secret', false],
    ['the connector itself', true],
  ])('the deletion of a connector without OAuth state stops before %s', async (_what, bare) => {
    disconnect(bare)
    const { answer, sent } = await sendDemotedAfter('DELETE oauth_grants', DELETE_CONNECTOR)
    expect(answer).toEqual(STALE)
    expect(sent).toEqual([])
  })

  it.each([
    ['its grants', 'DELETE oauth_grants'],
    ['its Secret', 'DELETE secrets/files-credentials'],
  ])('the deletion of a connector of no Context is completed after %s', async (_what, step) => {
    disconnect(false)
    if (step === 'DELETE oauth_grants') {
      await upsertOAuthGrant(owner, deriveOAuthEncryptionKey(config.oauthEncryptionKey), {
        grantKind: 'user',
        ownerKind: 'mcpserver',
        recipeNamespace: CONNECTORS,
        recipeName: 'files',
        userId: MEMBER,
        oauthClientId: 'fixture-client',
        provider: 'fixture',
        accessToken: 'fixture-token',
      })
    }
    const { answer } = await sendDemotedAfter(step, DELETE_CONNECTOR)
    expect(answer.status).toBe(200)
    expect(cluster.writes).toEqual(['DELETE secrets/files-credentials', 'DELETE mcpservers/files'])
  })

  it.each([
    ['of no Context', false],
    ['without any state', true],
  ])('the deletion of a connector %s is checked as well', async (_what, bare) => {
    disconnect(bare)
    const errors = await errorsOfTheRun(async () => {
      expect((await send(DELETE_CONNECTOR, await administrator())).status).toBe(200)
    })
    expect(errors).toEqual([])
    cluster.seed('mcpservers', CONNECTORS, 'files', { spec: {} })
    cluster.writes.length = 0
    steps = []
    const { answer, sent } = await sendDemotedAfter('GET contexts', DELETE_CONNECTOR)
    expect(answer).toEqual(STALE)
    expect(sent).toEqual([])
    expect(steps.filter(step => /^DELETE \w+$/.test(step))).toEqual([])
  })

  // ── Kubernetes does not answer ────────────────────────────────────────────

  describe('a write that Kubernetes does not answer', () => {
    const { adminKubernetesWriteTimeoutMs } = config
    beforeEach(() => {
      config.adminKubernetesWriteTimeoutMs = 100
    })
    afterEach(() => {
      config.adminKubernetesWriteTimeoutMs = adminKubernetesWriteTimeoutMs
    })
    /** Answers this call only after the limit, or never. */
    const slow = (call: string, wait: Promise<unknown>) => {
      cluster.afterCall = async made => {
        await passed(made)
        if (made === call) await wait
      }
    }
    const NEVER = new Promise(() => {})
    const UNKNOWN = expect.objectContaining({
      status: 504,
      body: expect.objectContaining({ error: 'kubernetes_write_unknown' }),
    })
    const sent = () => steps.filter(taken => SENT.test(taken))

    it.each<[Name, string]>([
      ['a Context is changed', 'PUT contexts/alpha'],
      ['a guardrail hook is deleted', 'PUT hosts/clerk'],
      ['a variable of a Host is deleted', 'PUT configmaps/host-trader-env'],
      ['the personality of a Host is changed', 'PUT hosts/trader'],
      ['a shared filesystem is deleted', 'DELETE sharedfilesystems/reports'],
    ])('has an unknown result and is not sent again: %s', async (name, call) => {
      slow(call, NEVER)
      expect(await send(WRITES[name], await administrator())).toEqual(UNKNOWN)
      expect(sent().filter(taken => taken === call)).toHaveLength(1)
      expect(sent().at(-1)).toBe(call)
    })

    it.each<[string, Call, string, string]>([
      ['is created', WRITES['a Host is created'], 'POST hosts/analyst', 'analyst'],
      ['is changed', WRITES['a Host is changed'], 'PUT hosts/trader', 'trader'],
      ['loses a hook', WRITES['a guardrail hook is deleted'], 'PUT hosts/clerk', 'clerk'],
      ['is deleted', { method: 'delete', path: '/hosts/trader' }, 'DELETE hosts/trader', 'trader'],
    ])('leaves its operation open when a Host %s', async (_what, call, write, host) => {
      const admin = await administrator()
      slow(write, NEVER)
      expect(await send(call, admin)).toEqual(UNKNOWN)
      // Nobody knows how it ended.
      expect((await rows(admin)).operations).toEqual([`mcp-host/${host} attempted`])
    })

    it('has an unknown result also when the transaction is gone by then', async () => {
      const admin = await administrator()
      cluster.afterCall = async made => {
        await passed(made)
        if (made !== 'PUT hosts/trader') return
        await endOpenTransaction()
        await NEVER
      }
      expect(await send(WRITES['a Host is changed'], admin)).toEqual(UNKNOWN)
      expect((await rows(admin)).operations).toEqual(['mcp-host/trader attempted'])
    })

    it('leaves the deletion of a connector incomplete, and a repetition completes it', async () => {
      const admin = await administrator()
      slow('PUT contexts/alpha', NEVER)
      expect(await send(DELETE_CONNECTOR, admin)).toMatchObject({
        status: 503,
        body: { error: 'mcp_server_uninstall_incomplete', pending: ['contexts'] },
      })
      cluster.afterCall = passed
      expect((await send(DELETE_CONNECTOR, admin)).status).toBe(200)
    })

    it('keeps the Secret of a channel that may have been created', async () => {
      slow('POST communicationchannels/sales', NEVER)
      const write = WRITES['a channel with credentials is created']
      expect(await send(write, await administrator())).toEqual(UNKNOWN)
      expect(cluster.writes).toEqual(write.writes)
    })

    it('is waited for as before when an old account sent it', async () => {
      slow('PUT contexts/alpha', new Promise(resolve => setTimeout(resolve, 300)))
      const answer = await send(WRITES['a Context is changed'], await legacyAdministrator())
      expect(answer.status).toBe(200)
    })

    it('has no limit for what is only read', async () => {
      slow('GET contexts/alpha', new Promise(resolve => setTimeout(resolve, 300)))
      const answer = await send(WRITES['a Context is changed'], await administrator())
      expect(answer.status).toBe(200)
    })
  })

  describe('a write that an open transaction waits for', () => {
    const MODEL = 'fixture-model'
    const model = { provider: 'openai', name: MODEL }
    const CALL = {
      method: 'put',
      path: '/hosts/trader',
      body: { spec: { ...SPEC_OF_A_HOST, model } },
    } satisfies Call
    const CREATE = {
      method: 'post',
      path: '/hosts',
      body: {
        metadata: { name: 'analyst' },
        spec: { host: 'analyst', contextRef: 'alpha', model },
      },
    } satisfies Call
    const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
    /** Whether somebody could change the model now. */
    const free = async () => {
      const lock = await owner.query(
        'SELECT pg_try_advisory_xact_lock(hashtext($1)::bigint) AS free',
        [`llm-model:${MODEL}`]
      )
      return (lock.rows[0] as { free: boolean }).free
    }
    /** Lets every attempt wait before its answer. */
    const slow = (ms: number, others: Record<string, number> = {}) => {
      const waits: Record<string, number> = { 'PUT hosts/trader': ms, ...others }
      cluster.afterCall = async made => {
        await passed(made)
        if (waits[made]) await pause(waits[made])
      }
    }

    beforeEach(async () => {
      await owner.query(
        `INSERT INTO llm_allowed_models (provider, model) VALUES ('openai', $1)
         ON CONFLICT DO NOTHING`,
        [MODEL]
      )
    })

    it.each<[string, string, Call]>([
      ['changed', 'PUT hosts/trader', CALL],
      ['created', 'POST hosts/analyst', CREATE],
    ])('is given up while the model of a %s Host is still locked', async (_what, write, call) => {
      const admin = await administrator()
      let locked = false
      cluster.afterCall = async made => {
        await passed(made)
        if (made !== write) return
        await pause(1_500)
        locked = !(await free())
        await new Promise(() => {})
      }
      expect(await send(call, admin)).toMatchObject({
        status: 504,
        body: { error: 'kubernetes_write_unknown' },
      })
      expect(locked).toBe(true)
      // The session has ended the transaction itself, so it had the lock until then.
      expect(steps).toContain('ROLLBACK')
      expect(await free()).toBe(true)
    })

    it('is given up before the grants of its channel are gone, and nothing is undone', async () => {
      const write = WRITES['a channel for everybody is created']
      const admin = await administrator()
      cluster.afterCall = async made => {
        await passed(made)
        if (made === write.writes[0]) await new Promise(() => {})
      }
      expect(await send(write, admin)).toMatchObject({
        status: 504,
        body: { error: 'kubernetes_write_unknown' },
      })
      expect(steps).toContain('ROLLBACK')
      expect((await rows(admin)).agents).toEqual([])
      expect(cluster.writes).toEqual(write.writes)
    })

    it('has the whole time for each attempt, and is committed', async () => {
      const admin = await administrator()
      cluster.conflictOnce('PUT hosts/trader')
      // Both together take longer than the time for one.
      slow(1_100)
      expect((await send(CALL, admin)).status).toBe(200)
      expect(steps.filter(step => step === 'PUT hosts/trader')).toHaveLength(2)
      expect(steps.slice(steps.lastIndexOf('PUT hosts/trader'))).toContain('COMMIT')
      // Its outcome is recorded by the controller of the Hosts.
      expect((await rows(admin)).operations).toEqual(['mcp-host/trader attempted'])
    })

    describe('and that leaves the spec of a Host as it was', () => {
      const PATCH = 'PATCH hosts/trader'
      // Kubernetes keeps the generation then, and a second write corrects the first one.
      beforeEach(() => cluster.seed('hosts', HOSTS, 'trader', CALL.body))

      const expectStored = async () => {
        const admin = await administrator()
        const answer = await send(CALL, admin)
        expect(answer).toMatchObject({ status: 200, body: CALL.body })
        expect(steps.slice(steps.lastIndexOf(PATCH))).toContain('COMMIT')
        expect(cluster.writes).toContain('PUT hosts/trader')
        expect((await rows(admin)).operations).toEqual(['mcp-host/trader attempted'])
      }

      it('shares its time with the second write, and the Host is stored', async () => {
        slow(1_000, { [PATCH]: 3_000 })
        await expectStored()
      })

      it('shares its time with what the second write reads before it is repeated', async () => {
        cluster.conflictOnce(PATCH)
        cluster.afterCall = async made => {
          await passed(made)
          if (made === 'GET hosts/trader' && steps.includes(PATCH)) await pause(3_000)
        }
        await expectStored()
      })
    })

    it('has only the limit of the database when an old account sent it', async () => {
      slow(2_050)
      expect((await send(CALL, await legacyAdministrator())).status).toBe(200)
    })
  })

  // ── The files of a shared filesystem ──────────────────────────────────────

  describe('a file on its way through the proxy', () => {
    const PROXY = '/shared-filesystems/reports/proxy/v1/files'
    /** What reached the service with the files, as method and body. */
    let received: string[] = []
    let answerFile: (req: IncomingMessage, res: ServerResponse) => void
    let files: Server
    let served: Server

    beforeAll(async () => {
      files = createServer((req, res) => answerFile(req, res)).listen(0, '127.0.0.1')
      served = createServer(app).listen(0, '127.0.0.1')
      servers.push(files, served)
      await Promise.all([once(files, 'listening'), once(served, 'listening')])
    })

    const { wfcServiceUrlTemplate, transferIdleTimeoutMs } = config
    beforeEach(() => {
      const { port } = files.address() as AddressInfo
      config.wfcServiceUrlTemplate = `http://127.0.0.1:${port}/{hash}`
      received = []
      answerFile = async (req, res) => {
        received.push(`${req.method} ${await text(req)}`)
        res.end('content')
      }
    })
    afterEach(() => {
      vi.useRealTimers()
      Object.assign(config, { wfcServiceUrlTemplate, transferIdleTimeoutMs })
    })

    /** A request that sends and reads its bodies step by step. */
    async function open(method: 'GET' | 'POST', { token }: Who) {
      const { port } = served.address() as AddressInfo
      const call = httpRequest({
        port,
        method,
        path: `/api/v1/admin${PROXY}`,
        headers: {
          cookie: `${CONTROL_UI_ADMIN_SESSION_COOKIE}=${token}`,
          ...(method === 'POST' && { 'content-type': 'application/octet-stream' }),
        },
      })
      const answered = once(call, 'response').then(([answer]) => answer as IncomingMessage)
      answered.catch(() => {})
      return { call, answered }
    }

    it.each<[string, Call, string]>([
      ['read', { method: 'get', path: PROXY }, 'GET '],
      ['written', { method: 'post', path: PROXY, body: { a: 1 } }, 'POST {"a":1}'],
      ['deleted', { method: 'delete', path: PROXY }, 'DELETE '],
    ])('is %s by an administrator, but not after the demotion', async (_what, call, expected) => {
      const errors = await errorsOfTheRun(async () => {
        expect((await send(call, await administrator())).status).toBe(200)
      })
      expect(errors).toEqual([])
      expect(received).toEqual([expected])
      const { answer } = await sendDemotedAfter(GUARD, call)
      expect(answer).toEqual(STALE)
      expect(received).toEqual([expected])
    })

    it('is cut off when the person is demoted while it is read', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
      const closed = new Promise(resolve => {
        answerFile = (_req, res) => {
          res.once('close', resolve)
          res.write('the first part')
        }
      })
      const admin = await administrator()
      const { call, answered } = await open('GET', admin)
      call.end()
      const answer = await answered
      expect(answer.statusCode).toBe(200)
      await once(answer, 'data')
      // Still an administrator at the first question, not at the second one.
      steps = []
      vi.advanceTimersByTime(30_000)
      while (!steps.length) await new Promise(resolve => setTimeout(resolve, 5))
      expect(answer.destroyed).toBe(false)
      await demote(admin)
      const broken = once(answer, 'error')
      answer.resume()
      vi.advanceTimersByTime(30_000)
      expect((await broken)[0]).toMatchObject({ code: 'ECONNRESET' })
      await closed
    })

    it('is cut off when the person is demoted while it is written', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
      let arrived!: () => void
      const begun = new Promise<void>(resolve => (arrived = resolve))
      const closed = new Promise(resolve => {
        answerFile = req => {
          req.once('data', arrived)
          req.on('error', () => {})
          req.once('close', resolve)
        }
      })
      const admin = await administrator()
      const { call, answered } = await open('POST', admin)
      call.write('the first part')
      await begun
      await demote(admin)
      vi.advanceTimersByTime(30_000)
      const answer = await answered
      expect(answer.statusCode).toBe(401)
      expect(JSON.parse(await text(answer))).toMatchObject({ error: 'admin_proof_stale' })
      await closed
      call.destroy()
    })

    it('ends when nothing moves for too long', async () => {
      config.transferIdleTimeoutMs = 50
      answerFile = () => {}
      const answer = await send({ method: 'get', path: PROXY }, await administrator())
      expect(answer).toMatchObject({ status: 504, body: { error: 'transfer_idle' } })
    })

    describe('has a client that leaves before the first answer', () => {
      let logged: PinoOutputCapture
      beforeEach(() => {
        logged = capturePinoOutput('warn')
      })
      afterEach(() => logged.restore())
      const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
      /** The route answers a little later than its service. */
      const problems = async (ms = 50) => {
        await pause(ms)
        return logged.records()
      }

      /**
       * Leaves as soon as the service with the files has the request, which it
       * answers only when it is told to.
       */
      async function leave(method: 'GET' | 'POST', who: Who, body?: { whole: boolean }) {
        const sent = body ? 'a part' : ''
        let answerNow!: () => void
        let ended!: (how: 'answered' | 'given up') => void
        const end = new Promise(resolve => (ended = resolve))
        const reached = new Promise<void>(resolve => {
          answerFile = (req, res) => {
            answerNow = () => res.end('content')
            res.once('close', () => ended(res.writableFinished ? 'answered' : 'given up'))
            req.on('error', () => {})
            let got = ''
            req.on('data', chunk => {
              got += String(chunk)
              if (got === sent && !body?.whole) resolve()
            })
            req.on('end', resolve)
          }
        })
        const { call } = await open(method, who)
        if (sent) call.write(sent)
        if (!body || body.whole) call.end()
        await reached
        call.destroy()
        return { end, answerNow }
      }

      it.each<[string, () => Promise<Who>, 'GET' | 'POST', { whole: boolean } | undefined]>([
        ['a read of an administrator', administrator, 'GET', undefined],
        ['a read of an old account', legacyAdministrator, 'GET', undefined],
        ['an incomplete upload of an administrator', administrator, 'POST', { whole: false }],
        ['an incomplete upload of an old account', legacyAdministrator, 'POST', { whole: false }],
      ])('and is given up at once: %s', async (_what, who, method, body) => {
        const { end } = await leave(method, await who(), body)
        expect(await end).toBe('given up')
        expect(await problems()).toEqual([])
      })

      it('and is written all the same, without another check', async () => {
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
        config.transferIdleTimeoutMs = 800
        const admin = await administrator()
        const { end, answerNow } = await leave('POST', admin, { whole: true })
        await demote(admin)
        await pause(50)
        steps = []
        vi.advanceTimersByTime(60_000)
        await pause(50)
        expect(steps).toEqual([])
        answerNow()
        expect(await end).toBe('answered')
        // The idle limit has ended with the call.
        expect(await problems(900)).toEqual([])
      })

      it('and is written until the idle limit at most', async () => {
        config.transferIdleTimeoutMs = 300
        const { end } = await leave('POST', await administrator(), { whole: true })
        expect(await end).toBe('given up')
        expect(await problems()).toMatchObject([
          { event: 'transfer_closed', reason: 'transfer_idle' },
        ])
      })

      it('and is written without a limit for an old account, as before', async () => {
        config.transferIdleTimeoutMs = 50
        const { end, answerNow } = await leave('POST', await legacyAdministrator(), { whole: true })
        const early = pause(300).then(() => 'still open')
        expect(await Promise.race([end, early])).toBe('still open')
        answerNow()
        expect(await end).toBe('answered')
        expect(await problems()).toEqual([])
      })
    })
  })

  it('no administrator with a member account gets a token for the files', async () => {
    const call: Call = { method: 'post', path: '/shared-filesystems/reports/token' }
    expect(await send(call, await administrator())).toMatchObject({
      status: 410,
      body: { error: 'browsing_token_gone' },
    })
    const old = await send(call, await legacyAdministrator())
    expect(old).toMatchObject({ status: 200, body: { token: expect.any(String) } })
  })
})
