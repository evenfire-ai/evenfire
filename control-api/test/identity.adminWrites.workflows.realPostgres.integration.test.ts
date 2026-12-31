import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Express } from 'express'
import jwt from 'jsonwebtoken'
import { AsyncLocalStorage } from 'node:async_hooks'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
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
import { Pool, type PoolClient } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { pool as corePool, rateLimitPool } from '../src/db.js'
import { KubernetesWriteUnknownError } from '../src/services/identity/adminWriteLimit.js'
import {
  issueRegisteredCodexExecutionTicket,
  verifyCodexExecutionTicket,
} from '../src/services/llmProviderAttemptTicket.js'
import {
  issuePluginWorkloadSdkCredentialTicket,
  verifyPluginWorkloadSdkCredentialTicket,
} from '../src/services/pluginWorkloadSdkCredentialTicket.js'
import { processMaturedSchedules } from '../src/services/workflowScheduleWorkerService.js'
import { WORKFLOW_RECIPES_INTERNAL_BASE_URL } from '../src/services/workflows/wrcClient.js'
import { signAdminToken, signCanonicalAdminToken } from '../src/utils/auth/adminAuthToken.js'
import { signExternalSessionToken } from '../src/utils/auth/externalSessionAuthToken.js'
import {
  issueMcpHostAccessJwt,
  issueMcpHostControlJwt,
  issueMcpHostRefreshJwt,
  verifyMcpHostAccessJwt,
} from '../src/utils/auth/mcpHostJwtToken.js'
import { issueOAuthBrokerJwt } from '../src/utils/auth/oauthBrokerJwtToken.js'
import { CONTROL_UI_ADMIN_SESSION_COOKIE } from '../src/utils/auth/sessionCookies.js'
import { errorsOfTheRun } from './helpers/errorsOfTheRun.js'
import { MigrationDatabases, runInitDb } from './helpers/migrationDatabases.js'
import { type PinoOutputCapture, capturePinoOutput } from './helpers/pinoOutputCapture.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { WritableKubernetesApi } from './helpers/writableKubernetesApi.js'
import './realPostgres.requirement.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

/**
 * What the requests below answered, asked and left behind for an old account
 * before administrators were checked a second time, recorded with that code. A
 * uuid stands there as `uuid` and a time as `time`. Change the file by hand: a
 * recording of the code under test would prove nothing.
 */
const OLD_ACCOUNTS = new URL('./fixtures/workflowRequestsOfOldAccounts.json', import.meta.url)

const DEPLOYMENT = 'fixture-deployment'
const RECIPES = config.sandboxNamespace
const ADDED = '00000000-0000-4000-8000-00000000000a'
const REMOVED = '00000000-0000-4000-8000-00000000000b'
const TEAM = '00000000-0000-4000-8000-00000000000c'
const OTHER_TEAM = '00000000-0000-4000-8000-00000000000d'
const RUN = '00000000-0000-4000-8000-00000000000e'
/** How the rows below name them. */
const NAMES_OF_IDS: Record<string, string> = {
  [ADDED]: 'added',
  [REMOVED]: 'removed',
  [TEAM]: 'team',
  [OTHER_TEAM]: 'other team',
  [RUN]: 'run',
}

type Who = { id: string; token: string }
type Call = {
  method: 'post' | 'put' | 'delete' | 'get'
  path: string
  body?: object
  headers?: Record<string, string>
}

/** One request of an administrator that succeeds. */
type Write = Call & {
  status: number
  /** What it sends to the cluster and to workflow-recipes. */
  sends?: string[]
  /** The last step before its effect. A write to the database has begun by then. */
  last: string
}

/** A request of an old account, see OLD_ACCOUNTS. */
type Recording = {
  answer: unknown
  steps: string[]
  rows?: unknown
  successes?: string[]
  claims?: unknown[]
}

const OWNERSHIP = { kind: 'owner-recipe', recipeName: 'report' }
const SPEC = { workloads: [{ id: 'svc', type: 'deployment', image: 'fixture:1' }] }
const RUNS = `/workflows/${RECIPES}/report/runs`
const ALLOWED_TEAMS = `/workflow-recipes/${RECIPES}/report/allowed-teams`

const WRITES = {
  'a Secret is created': {
    method: 'post',
    path: '/recipes/secrets',
    body: { name: 'new-secret', stringData: { KEY: 'fixture' }, ownership: OWNERSHIP },
    status: 201,
    last: 'GET secrets/new-secret',
    sends: ['POST secrets/new-secret'],
  },
  'a Secret is changed': {
    method: 'post',
    path: '/recipes/secrets',
    body: { name: 'old-secret', stringData: { KEY: 'fixture-changed' }, ownership: OWNERSHIP },
    status: 200,
    last: 'GET secrets/old-secret',
    sends: ['PUT secrets/old-secret'],
  },
  'a recipe is created': {
    method: 'post',
    path: '/recipes',
    body: { metadata: { name: 'summary' }, spec: SPEC },
    status: 201,
    last: 'GET workflowrecipes/summary',
    sends: ['POST workflowrecipes/summary'],
  },
  'a recipe is changed': {
    method: 'put',
    path: '/recipes/report',
    body: { spec: SPEC },
    status: 200,
    last: 'GET workflowrecipes/report',
    sends: ['PUT workflowrecipes/report'],
  },
  'a recipe is deleted': {
    method: 'delete',
    path: '/recipes/report',
    status: 200,
    last: 'GET workflowrecipes/report',
    sends: ['DELETE workflowrecipes/report'],
  },
  'a failed recipe is started again': {
    method: 'post',
    path: '/recipes/report/retry',
    status: 200,
    last: 'GET workflowrecipes/report',
    sends: ['PATCH workflowrecipes/report'],
  },
  'a file of a recipe is deleted': {
    method: 'delete',
    path: '/recipes/report/artifacts/report.pdf',
    status: 204,
    last: 'GET workflowrecipes',
    sends: ['DELETE artifacts/report.pdf'],
  },
  'the files of a recipe are deleted': {
    method: 'delete',
    path: '/recipes/report/artifacts',
    status: 204,
    last: 'GET workflowrecipes',
    sends: ['DELETE artifacts/*'],
  },
  'a user is added to a recipe': {
    method: 'put',
    path: `/workflows/${RECIPES}/report/grants`,
    body: { userIds: [REMOVED, ADDED] },
    status: 200,
    last: 'BEGIN',
  },
  'the users of a recipe are removed': {
    method: 'put',
    path: `/workflows/${RECIPES}/report/grants`,
    body: { userIds: [] },
    status: 200,
    last: 'BEGIN',
  },
  'a team is added to a recipe': {
    method: 'put',
    path: `/workflows/${RECIPES}/report/team-grants`,
    body: { teamIds: [OTHER_TEAM, TEAM] },
    status: 200,
    last: 'BEGIN',
  },
  'the teams of a recipe are removed': {
    method: 'put',
    path: `/workflows/${RECIPES}/report/team-grants`,
    body: { teamIds: [] },
    status: 200,
    last: 'BEGIN',
  },
  'a team may approve a recipe': {
    method: 'put',
    path: `${ALLOWED_TEAMS}/${TEAM}`,
    status: 200,
    last: 'BEGIN',
  },
  'a team may not approve a recipe any more': {
    method: 'delete',
    path: `${ALLOWED_TEAMS}/${OTHER_TEAM}`,
    status: 200,
    last: 'BEGIN',
  },
  'a file of a run is deleted': {
    method: 'delete',
    path: `${RUNS}/${RUN}/artifacts/report.pdf`,
    status: 204,
    last: 'GET workflowrecipes/report-run',
    sends: ['DELETE artifacts/report.pdf'],
  },
  'the files of a run are deleted': {
    method: 'delete',
    path: `${RUNS}/${RUN}/artifacts`,
    status: 204,
    last: 'GET workflowrecipes/report-run',
    sends: ['DELETE artifacts/*'],
  },
  'a recipe is started': {
    method: 'post',
    path: `/workflows/${RECIPES}/report/trigger`,
    headers: { 'idempotency-key': 'fixture-key' },
    body: { inputs: { topic: 'fixture' } },
    status: 201,
    last: 'BEGIN',
  },
} satisfies Record<string, Write>
type WriteName = keyof typeof WRITES
const WRITE_NAMES = Object.keys(WRITES) as WriteName[]

const READS = {
  'a recipe is examined': {
    method: 'post',
    path: '/recipes/validate',
    body: { metadata: { name: 'summary' }, spec: SPEC },
  },
  'the recipes': { method: 'get', path: '/recipes' },
  'a recipe': { method: 'get', path: '/recipes/report' },
  'the state of a recipe': { method: 'get', path: '/recipes/report/status' },
  'the pods of a recipe': { method: 'get', path: '/recipes/report/pods' },
  'the files of a recipe': { method: 'get', path: '/recipes/report/artifacts' },
  'a file of a recipe': { method: 'get', path: '/recipes/report/artifacts/report.pdf/download' },
  'the recipes that can be started': { method: 'get', path: '/workflows' },
  'a recipe that can be started': { method: 'get', path: `/workflows/${RECIPES}/report` },
  'the health of a recipe': { method: 'get', path: `/workflows/${RECIPES}/report/health` },
  'the users of a recipe': { method: 'get', path: `/workflows/${RECIPES}/report/grants` },
  'the teams of a recipe': { method: 'get', path: `/workflows/${RECIPES}/report/team-grants` },
  'the teams that may approve a recipe': { method: 'get', path: ALLOWED_TEAMS },
  'the leader of the controllers': { method: 'get', path: '/workflows/leader' },
  'the runs of a recipe': { method: 'get', path: RUNS },
  'a run': { method: 'get', path: `${RUNS}/${RUN}` },
  'the files of a run': { method: 'get', path: `${RUNS}/${RUN}/artifacts` },
  'a file of a run': { method: 'get', path: `${RUNS}/${RUN}/artifacts/report.pdf/download` },
  'the outputs of everything': { method: 'get', path: '/outputs' },
  'the files of a host': { method: 'get', path: '/hosts/scribe/artifacts' },
  'a file of a host': { method: 'get', path: '/hosts/scribe/artifacts/report.pdf/download' },
  // Its secrets are looked up and taken out before it is sent.
  'a text of a host': { method: 'get', path: '/hosts/scribe/artifacts/notes.log/download' },
} satisfies Record<string, Call>
type ReadName = keyof typeof READS
const READ_NAMES = Object.keys(READS) as ReadName[]

const UUID = /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g
const TIME = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g
/** How a check asks whether somebody still is an administrator. */
const CHECK = 'SELECT control_admin_revoked_tokens'
/** The last question of a guard about an old account. */
const GUARD = 'SELECT control_admin_users'
/** A write that was sent to the cluster or to workflow-recipes, also a refused one. */
const SENT = /^(POST|PUT|PATCH|DELETE) \w+\//

/** Takes the place of the pass for the pull credential while it is set. */
const pullSecrets = vi.hoisted(() => ({ pass: undefined as (() => Promise<unknown>) | undefined }))
vi.mock('../src/services/registryPullSecretService.js', async importOriginal => {
  const real = await importOriginal<typeof import('../src/services/registryPullSecretService.js')>()
  const ensure = (...args: Parameters<typeof real.ensureRegistryPullSecrets>) =>
    pullSecrets.pass?.() ?? real.ensureRegistryPullSecrets(...args)
  return { ...real, ensureRegistryPullSecrets: ensure }
})

/** The transfers whose call has not ended, as far as their route has said it. */
const transfers = vi.hoisted(() => ({ open: 0 }))
vi.mock('../src/http/runningTransfer.js', async importOriginal => {
  const real = await importOriginal<typeof import('../src/http/runningTransfer.js')>()
  const watchAdminTransfer: typeof real.watchAdminTransfer = (req, res) => {
    const transfer = real.watchAdminTransfer(req, res)
    transfers.open += 1
    const finished = () => {
      transfers.open -= 1
      transfer.finished()
    }
    return { ...transfer, finished }
  }
  return { ...real, watchAdminTransfer }
})

/** Runs what somebody else does meanwhile, which is no part of the watched request. */
const elsewhere = AsyncLocalStorage.snapshot()

describeRealPostgres('what administrators do with workflows', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let floors: string
  let owner: Pool
  let serving: Pool
  let app: Express
  let recipes: Server
  let served: Server
  let log: PinoOutputCapture
  const cluster = new WritableKubernetesApi()

  /** What a request has asked the database, the cluster and workflow-recipes, in order. */
  let steps: string[] = []
  /** Runs once, right after the first step that matches, or after a later one. */
  let after: { step: string; time?: number; act: () => Promise<unknown> } | undefined
  /** The tokens that workflow-recipes got. */
  let tokens: string[] = []
  let answerFile: (req: IncomingMessage, res: ServerResponse) => void
  /** What the pod of a host answers to the two commands that the gateway runs there. */
  let podList: () => string
  let podFile: Buffer | undefined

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
    const database = await databases.create('admin_workflows')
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

    floors = await mkdtemp(join(tmpdir(), 'admin-workflows-floor-'))
    await writeFile(join(floors, 'identityAuthority'), 'canonical')
    await writeFile(join(floors, 'deploymentId'), DEPLOYMENT)
    await cluster.start()

    // workflow-recipes, at its place in the cluster.
    recipes = createServer((req, res) => {
      const file = /\/artifacts(?:\/([^/]+))?$/.exec(req.url ?? '')?.[1] ?? '*'
      tokens.push(String(req.headers.authorization).replace('Bearer ', ''))
      void passed(`${req.method} artifacts/${file}`).then(() => answerFile(req, res))
    }).listen(0, '127.0.0.1')
    await once(recipes, 'listening')
    const { port } = recipes.address() as AddressInfo
    const send = globalThis.fetch
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) =>
      send(
        String(url).replace(WORKFLOW_RECIPES_INTERNAL_BASE_URL, `http://127.0.0.1:${port}`),
        init
      )
    )

    const gateway = await cluster.gateway()
    vi.spyOn(gateway, 'findPodByLabel').mockImplementation(async (_namespace, label) => {
      await passed(`FIND ${label}`)
      return 'scribe-0'
    })
    vi.spyOn(gateway, 'listFilesInDirectory').mockImplementation(async pod => {
      await passed(`LIST ${pod}`)
      return podList()
    })
    vi.spyOn(gateway, 'readFileFromPod').mockImplementation(async (pod, _ns, _container, path) => {
      await passed(`READ ${pod}${path}`)
      if (!podFile) throw new Error('fixture: no answer')
      return podFile
    })
    app = createApp(gateway)
    served = createServer(app).listen(0, '127.0.0.1')
    await once(served, 'listening')
    log = capturePinoOutput('info')
  }, 120_000)

  afterAll(async () => {
    try {
      log?.restore()
      vi.restoreAllMocks()
      await cluster.stop()
      for (const server of [served, recipes]) {
        server?.closeAllConnections()
        await new Promise(resolve => (server ? server.close(resolve) : resolve(undefined)))
      }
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

  beforeEach(prepare)
  async function prepare() {
    config.identityFloorDir = floors
    await record('canonical')
    after = undefined
    await owner.query(
      `TRUNCATE users, teams, control_admin_users, workflow_runs, workflow_schedules,
                rate_limit_buckets CASCADE`
    )
    await owner.query(
      `INSERT INTO users (id, email) VALUES ($1, 'added@example.test'), ($2, 'removed@example.test')`,
      [ADDED, REMOVED]
    )
    await owner.query(
      `INSERT INTO teams (id, name) VALUES ($1, 'fixture team'), ($2, 'other fixture team')`,
      [TEAM, OTHER_TEAM]
    )
    await owner.query(
      `INSERT INTO user_workflow_triggers (user_id, recipe_namespace, recipe_name)
       VALUES ($1, $2, 'report')`,
      [REMOVED, RECIPES]
    )
    for (const table of ['team_workflow_triggers', 'workflow_recipe_allowed_teams']) {
      await owner.query(
        `INSERT INTO ${table} (team_id, recipe_namespace, recipe_name) VALUES ($1, $2, 'report')`,
        [OTHER_TEAM, RECIPES]
      )
    }
    await owner.query(
      `INSERT INTO workflow_runs (run_id, recipe_namespace, recipe_name, phase, actor_type,
                                  trigger_source, child_recipe_namespace, child_recipe_name)
       VALUES ($1, $2, 'report', 'Succeeded', 'scheduled', 'schedule', $2, 'report-run')`,
      [RUN, RECIPES]
    )

    cluster.reset()
    cluster.seed('workflowrecipes', RECIPES, 'report', {
      spec: { ...SPEC, triggers: { onDemand: {} } },
      status: { phase: 'failed' },
    })
    cluster.seed('workflowrecipes', RECIPES, 'report-run', {
      metadata: {
        name: 'report-run',
        namespace: RECIPES,
        creationTimestamp: '2026-01-01T00:00:00Z',
        labels: { 'clerum.io/parent-recipe': 'report', 'clerum.io/workflow-run-id': RUN },
      },
      spec: SPEC,
      status: {
        phase: 'active',
        artifacts: [
          {
            name: 'report.pdf',
            format: 'pdf',
            sizeBytes: 7,
            path: '/output/report.pdf',
            createdAt: '2026-01-01T00:00:00Z',
          },
        ],
      },
    })
    cluster.seed('secrets', RECIPES, 'old-secret', {
      metadata: {
        name: 'old-secret',
        namespace: RECIPES,
        labels: { 'clerum.io/owner-recipe': 'report' },
      },
      stringData: { KEY: 'fixture' },
    })
    cluster.afterCall = passed
    answerFile = (req, res) => {
      if (req.method === 'DELETE') res.writeHead(204).end()
      else res.writeHead(200, { 'content-type': 'application/pdf' }).end('content')
    }
    podList = () => 'report.pdf\t7\t1767225600.0\n'
    podFile = Buffer.from('content')
    tokens = []
    steps = []
    transfers.open = 0
    log.lines.length = 0
  }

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
  const send = ({ method, path, body, headers = {} }: Call, { token }: Who) =>
    request(app)
      [method](`/api/v1/admin${path}`)
      .set('Cookie', `${CONTROL_UI_ADMIN_SESSION_COOKIE}=${token}`)
      .set(headers)
      .send(body)
      .then(answer => answer)

  /** What a request has left in the database, with who did it. */
  async function rows({ id }: Who) {
    const lines = async (sql: string) =>
      (await owner.query<{ line: string }>(`${sql} ORDER BY line`)).rows.map(({ line }) =>
        line.replace(UUID, uuid =>
          uuid === id ? 'the administrator' : (NAMES_OF_IDS[uuid] ?? '?')
        )
      )
    const by = (actor: string) => `concat_ws(' ', 'by', ${actor}, admin_actor_namespace) AS line`
    return {
      grants: await lines(
        `SELECT 'user ' || user_id AS line FROM user_workflow_triggers
         UNION ALL SELECT 'team ' || team_id FROM team_workflow_triggers
         UNION ALL SELECT 'approval of ' || team_id FROM workflow_recipe_allowed_teams`
      ),
      audits: [
        ...(await lines(
          `SELECT action || ' ' || target_user_id || ' ' || ${by('operator_user_id')} FROM trigger_grants_audit`
        )),
        ...(await lines(
          `SELECT action || ' ' || target_team_id || ' ' || ${by('actor_user_id')} FROM team_workflow_grants_audit`
        )),
        ...(await lines(
          `SELECT action || ' ' || target_team_id || ' ' || ${by('actor_user_id')} FROM workflow_recipe_allowed_teams_audit`
        )),
      ],
      runs: await lines(
        `SELECT concat_ws(' ', phase, recipe_name, actor_type, actor_id, admin_actor_namespace) AS line
           FROM workflow_runs WHERE run_id <> '${RUN}'`
      ),
      events: await lines(
        `SELECT concat_ws(' ', action, target_ref, outcome, operator_sub, operator_identity_namespace) AS line
           FROM administrative_events WHERE operator_sub = '${id}'`
      ),
    }
  }

  /** The lines of the log that tell a success. */
  const successes = () =>
    log
      .records()
      .filter(({ event, msg }) => /^workflow_|^WorkflowRun /.test(String(event ?? msg)))
      .map(({ event, msg }) => String(event ?? msg))

  /** What the tokens for workflow-recipes claim, without what differs each time. */
  const claims = () =>
    tokens.map(token => {
      const { iat, exp, jti, ...rest } = jwt.decode(token) as jwt.JwtPayload
      return { ...rest, jti: typeof jti, seconds: exp! - iat! }
    })

  /** Without what differs in every run. */
  const comparable = (value: unknown) =>
    JSON.parse(JSON.stringify(value).replace(UUID, 'uuid').replace(TIME, 'time')) as unknown

  /** An answer. The headers are told of a file, because those of JSON follow from it. */
  const told = ({ status, type, headers, body }: request.Response) => {
    if (!Buffer.isBuffer(body)) return { status, body: body as unknown }
    const names = ['content-type', 'content-length', 'content-disposition', 'etag']
    return {
      status,
      type,
      headers: Object.fromEntries(
        names.map(name => [name, (headers as Record<string, string>)[name] ?? null])
      ),
      body: body.toString(),
    }
  }

  const recordingOf = async (name: string) =>
    (JSON.parse(await readFile(OLD_ACCOUNTS, 'utf8')) as Record<string, Recording>)[name]!

  const demote = async ({ id }: Who) => {
    await owner.query('UPDATE users SET is_administrator = false WHERE id = $1', [id])
  }
  /** Changes the deployment to unified accounts, which closes the old ones. */
  const unify = async () => {
    await record('canonical')
    config.identityFloorDir = floors
  }
  /** What was sent to the cluster and to workflow-recipes. */
  const sent = () => steps.filter(step => SENT.test(step))
  /** Sends `call` of `admin`, and does `act` right after `step`. */
  async function sendWhile(
    admin: Who,
    act: (admin: Who) => Promise<void>,
    step: string,
    call: Call,
    time = 1
  ) {
    const before = await rows(admin)
    steps = []
    after = { step, time, act: () => act(admin) }
    const answer = await send(call, admin)
    expect(after).toBeUndefined()
    return { answer, before, left: await rows(admin) }
  }
  /** Sends `call`, and takes the rights away right after `step`. */
  const sendDemotedAfter = async (step: string, call: Call, time?: number) =>
    sendWhile(await administrator(), demote, step, call, time)

  const STALE = expect.objectContaining({
    status: 401,
    body: expect.objectContaining({ error: 'admin_proof_stale' }),
  })
  const CLOSED_ACCOUNTS = expect.objectContaining({
    status: 503,
    body: expect.objectContaining({ error: 'legacy_accounts_closed' }),
  })
  const BUSY = expect.objectContaining({
    status: 503,
    body: expect.objectContaining({ error: 'identity_busy' }),
  })

  // ── Every write ───────────────────────────────────────────────────────────

  it.each(WRITE_NAMES)('%s by an administrator with a member account', async name => {
    const write: Write = WRITES[name]
    const errors = await errorsOfTheRun(async () => {
      expect((await send(write, await administrator())).status).toBe(write.status)
    })
    expect(errors).toEqual([])
    expect(sent()).toEqual(write.sends ?? [])
    expect(successes()).toEqual((await recordingOf(name)).successes)
  })

  it.each(WRITE_NAMES)('not when the person is demoted before it: %s', async name => {
    const write: Write = WRITES[name]
    const { answer, before, left } = await sendDemotedAfter(write.last, write)
    expect(answer).toEqual(STALE)
    expect(sent()).toEqual([])
    expect(left).toEqual(before)
    expect(successes()).toEqual([])
    expect(tokens).toEqual([])
  })

  it.each(WRITE_NAMES)(
    '%s to the end although the person is demoted right after it',
    async name => {
      const write: Write = WRITES[name]
      const { answer, left } = await sendDemotedAfter(write.sends?.[0] ?? 'COMMIT', write)
      expect(answer.status).toBe(write.status)
      const recorded = await recordingOf(name)
      // The same as for an old account, and it says which kind of administrator it was.
      expect(JSON.parse(JSON.stringify(left).replaceAll(' canonical_admin', ''))).toEqual(
        recorded.rows
      )
      for (const line of [...left.audits, ...left.runs, ...left.events]) {
        expect(line).toMatch(/the administrator canonical_admin$/)
      }
      expect(successes()).toEqual(recorded.successes)
    }
  )

  it.each(WRITE_NAMES)('%s by an old account as before', async name => {
    const admin = await legacyAdministrator()
    const answer = told(await send(WRITES[name], admin))
    const claimed = claims()
    expect(
      comparable({
        answer,
        steps,
        rows: await rows(admin),
        successes: successes(),
        ...(claimed.length > 0 && { claims: claimed }),
      })
    ).toEqual(await recordingOf(name))
  })

  it.each(WRITE_NAMES)('not when old accounts are closed after the guard: %s', async name => {
    // Some routes have two guards. Each ends with the question for the account.
    const guarded = (await recordingOf(name)).steps.filter(step => step === GUARD).length
    const { answer, before, left } = await sendWhile(
      await legacyAdministrator(),
      unify,
      GUARD,
      WRITES[name],
      guarded
    )
    expect(answer).toEqual(CLOSED_ACCOUNTS)
    expect(sent()).toEqual([])
    expect(left).toEqual(before)
    expect(successes()).toEqual([])
    expect(tokens).toEqual([])
  })

  // ── The people of a recipe ────────────────────────────────────────────────

  // Who loses a recipe is only known from its list, which is read before the locks.
  const THIRD = '00000000-0000-4000-8000-00000000000f'
  async function grantTo(id: string) {
    await owner.query('INSERT INTO users (id, email) VALUES ($1, $2) ON CONFLICT DO NOTHING', [
      id,
      `${id}@example.test`,
    ])
    await owner.query(
      `INSERT INTO user_workflow_triggers (user_id, recipe_namespace, recipe_name)
       VALUES ($1, $2, 'report')`,
      [id, RECIPES]
    )
  }
  const begun = () => steps.filter(step => step === 'BEGIN')

  /** Retires a person and keeps their rows. */
  async function retire(id: string, by: string) {
    const operation = await owner.query<{ id: string }>(
      `INSERT INTO desktop_user_retirement_operations
         (actor_type, actor_canonical_admin_user_id, target_user_id, idempotency_key_hash,
          request_fingerprint, reason)
       VALUES ('canonical_admin', $1, $2, repeat('a', 64), repeat('b', 64), 'fixture')
       RETURNING id`,
      [by, id]
    )
    await owner.query(
      `UPDATE users
          SET lifecycle_state = 'retired', retired_at = now(), retirement_reason = 'fixture',
              retired_by_type = 'canonical_admin', retired_by_canonical_admin_user_id = $2,
              retirement_operation_id = $3
        WHERE id = $1`,
      [id, by, operation.rows[0]!.id]
    )
  }

  /** Holds the row of a user, as a change of this user does, until `release`. */
  const hold = (id: string) => holdRow('SELECT 1 FROM users WHERE id = $1 FOR SHARE', id)
  /** The same for a deletion: not even a new row may refer to the held one until then. */
  const holdForDeletion = (table: 'users' | 'teams', id: string) =>
    holdRow(`SELECT 1 FROM ${table} WHERE id = $1 FOR UPDATE`, id)

  /** What a failed test still holds. Its connection would keep the suite from ending. */
  const held = new Set<() => Promise<void>>()
  afterEach(async () => {
    for (const release of held) await release()
  })

  async function holdRow(sql: string, id: string) {
    const client = await owner.connect()
    const release = async () => {
      if (!held.delete(release)) return
      await client.query('COMMIT')
      client.release()
    }
    held.add(release)
    await client.query('BEGIN')
    await client.query(sql, [id])
    const own = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
    return {
      run: (next: string) => client.query(next, [id]),
      /** Waits until this one waits for somebody else. */
      waits: () =>
        vi.waitFor(
          async () => {
            const blocking = await owner.query<{ pids: number[] }>(
              'SELECT pg_blocking_pids($1) AS pids',
              [own.rows[0]!.pid]
            )
            expect(blocking.rows[0]!.pids).toHaveLength(1)
          },
          { timeout: 3_000, interval: 10 }
        ),
      blocks: () =>
        vi.waitFor(
          async () => {
            const waiting = await owner.query(
              'SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid))',
              [own.rows[0]!.pid]
            )
            expect(waiting.rowCount).toBe(1)
          },
          { timeout: 3_000, interval: 10 }
        ),
      release,
    }
  }

  // Two change, so that a test notices when only one of them is locked.
  it.each([
    ['the first who gets', ADDED],
    ['the second who gets', THIRD],
    ['the first who loses', REMOVED],
    ['the second who loses', THIRD],
  ])('%s a recipe is locked before the recipe is', async (what, id) => {
    const adds = what.endsWith('gets')
    if (adds) {
      await owner.query('INSERT INTO users (id, email) VALUES ($1, $2)', [
        THIRD,
        'third@example.test',
      ])
    } else await grantTo(THIRD)
    const userIds = adds ? [REMOVED, ADDED, THIRD] : []
    const change = await hold(id)
    const write = { ...WRITES['a user is added to a recipe'], body: { userIds } }
    const answer = send(write, await administrator())
    await change.blocks()
    const recipe = await owner.query(
      'SELECT pg_try_advisory_xact_lock(hashtext($1)::bigint) AS free',
      [`workflow_user_grants:${RECIPES}:report`]
    )
    expect(recipe.rows).toEqual([{ free: true }])
    await change.release()
    expect(await answer).toMatchObject({ status: 200, body: { userIds } })
  })

  // The first already has the recipe, and stays.
  const KEPT = [
    ['a person', 'user', REMOVED, 'a user is added to a recipe'],
    ['a team', 'team', OTHER_TEAM, 'a team is added to a recipe'],
  ] as const
  const grantsOf = async (kind: 'user' | 'team') =>
    (await owner.query(`SELECT ${kind}_id FROM ${kind}_workflow_triggers`)).rowCount

  it.each(KEPT)('%s that keeps a recipe is not waited for', async (_who, kind, id, name) => {
    const change = await holdForDeletion(`${kind}s`, id)
    const answer = await send(WRITES[name], await administrator())
    await change.release()
    expect(answer.status).toBe(200)
    expect(await grantsOf(kind)).toBe(2)
  })

  it.each(KEPT)(
    '%s that keeps a recipe can be deleted at the same time',
    async (_who, kind, id, name) => {
      const admin = await administrator()
      const change = await holdForDeletion(`${kind}s`, id)
      let deletion: Promise<unknown> | undefined
      after = {
        step: `SELECT ${kind}_workflow_triggers`,
        // Inside of the transaction. The list of users is also read before it.
        time: kind === 'user' ? 2 : 1,
        act: async () => {
          deletion = change.run(`DELETE FROM ${kind}s WHERE id = $1`)
          await change.waits()
        },
      }
      const answer = await send(WRITES[name], admin)
      await deletion
      await change.release()
      expect(answer.status).toBe(200)
      expect(await grantsOf(kind)).toBe(1)
    }
  )

  it('a retired person, whose grant is kept, loses a recipe like everybody else', async () => {
    const admin = await administrator()
    await grantTo(THIRD)
    await retire(THIRD, admin.id)
    const answer = await send(WRITES['the users of a recipe are removed'], admin)
    expect(answer).toMatchObject({ status: 200, body: { removed: [REMOVED, THIRD] } })
    expect(begun()).toHaveLength(1)
  })

  it('administrators can take a recipe from themselves', async () => {
    const admin = await administrator()
    await grantTo(admin.id)
    expect((await send(WRITES['the users of a recipe are removed'], admin)).status).toBe(200)
  })

  it('who gets a recipe meanwhile does not lose it before they are locked', async () => {
    after = { step: 'SELECT user_workflow_triggers', act: () => grantTo(THIRD) }
    const admin = await administrator()
    const answer = await send(WRITES['the users of a recipe are removed'], admin)
    expect(answer).toMatchObject({ status: 200, body: { removed: [REMOVED, THIRD] } })
    expect(begun()).toHaveLength(2)
    expect((await rows(admin)).events).toHaveLength(2)
  })

  it('the users of a recipe that keep changing are not replaced', async () => {
    const admin = await administrator()
    const people = [THIRD, randomUUID(), randomUUID(), randomUUID()]
    const again = async () => {
      // Each attempt reads the list before it begins, and once more inside.
      after = { step: 'SELECT user_workflow_triggers', time: 2, act: again }
      await grantTo(people.shift()!)
    }
    after = { step: 'SELECT user_workflow_triggers', act: again }
    expect(await send(WRITES['the users of a recipe are removed'], admin)).toEqual(BUSY)
    expect(begun()).toHaveLength(3)
    const { grants, events } = await rows(admin)
    expect(grants.filter(grant => grant.startsWith('user '))).toHaveLength(4)
    expect(events).toEqual([])
    expect(successes()).toEqual([])
  })

  it('the second attempt asks again whether the person still is an administrator', async () => {
    const admin = await administrator()
    after = {
      step: 'SELECT user_workflow_triggers',
      act: async () => {
        after = { step: 'ROLLBACK', act: () => demote(admin) }
        await grantTo(THIRD)
      },
    }
    expect(await send(WRITES['the users of a recipe are removed'], admin)).toEqual(STALE)
    expect(begun()).toHaveLength(2)
    expect((await rows(admin)).grants).toContain('user removed')
  })

  // ── The start of a run ────────────────────────────────────────────────────

  it('a start that is sent again finds its run, and is checked as well', async () => {
    const start = WRITES['a recipe is started']
    const admin = await administrator()
    const first = await send(start, admin)
    const second = await send(start, admin)
    expect(second).toMatchObject({ status: 200, body: { id: first.body.id } })
    expect((await rows(admin)).runs).toHaveLength(1)
    expect((await sendDemotedAfter('BEGIN', start)).answer).toEqual(STALE)
  })

  // ── The recipe itself ─────────────────────────────────────────────────────

  // The resource service sends a change three times, and the route repeats that.
  it.each([1, 3, 4])('attempt %i to change a recipe is followed by a check', async time => {
    const change = 'PUT workflowrecipes/report'
    for (let conflict = 0; conflict < 9; conflict += 1) cluster.conflictOnce(change)
    const { answer } = await sendDemotedAfter(change, WRITES['a recipe is changed'], time)
    expect(answer).toEqual(STALE)
    expect(sent()).toEqual(Array(time).fill(change))
    expect(cluster.writes).toEqual([])
  })

  describe('a recipe with an image of the platform', () => {
    const { registryUrl } = config
    const PASS = 'the pull credential is provided'
    beforeEach(() => {
      config.registryUrl = 'https://registry.example.test'
      pullSecrets.pass = () => passed(PASS)
    })
    afterEach(() => {
      config.registryUrl = registryUrl
      pullSecrets.pass = undefined
    })
    const image = 'registry.example.test/fixture/plugin:1'
    const spec = { workloads: [{ ...SPEC.workloads[0], image }] }
    const SAVES = (['a recipe is created', 'a recipe is changed'] as const).map(name => {
      const write: Write = { ...WRITES[name], body: { ...WRITES[name].body, spec } }
      return [name, write] as const
    })

    it.each(SAVES)('needs the pull credential first: %s', async (_name, write) => {
      expect((await send(write, await administrator())).status).toBe(write.status)
      expect(steps.filter(step => step === PASS || SENT.test(step))).toEqual([
        PASS,
        ...write.sends!,
      ])
    })

    it.each(SAVES)('does not get it for a person who is demoted: %s', async (_name, write) => {
      expect((await sendDemotedAfter(write.last, write)).answer).toEqual(STALE)
      expect(steps).not.toContain(PASS)
      expect(sent()).toEqual([])
    })

    it.each(SAVES)('is not saved when that happens during the pass: %s', async (_name, write) => {
      expect((await sendDemotedAfter(PASS, write)).answer).toEqual(STALE)
      expect(sent()).toEqual([])
    })

    it.each(SAVES)('has an unknown result when that of the pass is: %s', async (_name, write) => {
      pullSecrets.pass = () => Promise.reject(new KubernetesWriteUnknownError())
      expect(await send(write, await administrator())).toMatchObject({
        status: 504,
        body: { error: 'kubernetes_write_unknown' },
      })
      expect(sent()).toEqual([])
    })
  })

  describe('a write that Kubernetes does not answer', () => {
    const { adminKubernetesWriteTimeoutMs } = config
    beforeEach(() => {
      config.adminKubernetesWriteTimeoutMs = 100
    })
    afterEach(() => {
      config.adminKubernetesWriteTimeoutMs = adminKubernetesWriteTimeoutMs
    })

    it.each<WriteName>([
      'a Secret is created',
      'a Secret is changed',
      'a recipe is created',
      'a recipe is changed',
      'a recipe is deleted',
      'a failed recipe is started again',
    ])('has an unknown result and is not sent again: %s', async name => {
      const write: Write = WRITES[name]
      cluster.afterCall = async made => {
        await passed(made)
        if (made === write.sends![0]) await new Promise(() => {})
      }
      expect(await send(write, await administrator())).toMatchObject({
        status: 504,
        body: { error: 'kubernetes_write_unknown' },
      })
      expect(sent()).toEqual(write.sends)
    })
  })

  // ── Every read ────────────────────────────────────────────────────────────

  it.each(READ_NAMES)('%s for an administrator with a member account', async name => {
    const { status, body } = told(await send(READS[name], await administrator()))
    const { answer } = (await recordingOf(name)) as { answer: { body: unknown } }
    expect(comparable({ status, body })).toEqual({ status: 200, body: answer.body })
  })

  /** Sends a read, and does `act` right after the last data is loaded. */
  async function readWhile(admin: Who, act: (admin: Who) => Promise<void>, name: ReadName) {
    // An old account is not checked with a query, so its last step loads the last data.
    const { steps: known } = await recordingOf(name)
    const last = known.at(-1)!
    const times = known.filter(step => step === last).length
    return (await sendWhile(admin, act, last, READS[name], times)).answer
  }

  it.each(READ_NAMES)('not when the person is demoted while it is read: %s', async name => {
    expect(await readWhile(await administrator(), demote, name)).toEqual(STALE)
  })

  it.each(READ_NAMES)('not when the person is also promoted again meanwhile: %s', async name => {
    // Each of the two changes raises the number. The trigger that does it is not in this suite.
    const demoteAndPromote = async ({ id }: Who) => {
      await owner.query(
        `UPDATE users SET admin_authority_generation = admin_authority_generation + 2 WHERE id = $1`,
        [id]
      )
    }
    expect(await readWhile(await administrator(), demoteAndPromote, name)).toEqual(STALE)
  })

  it.each(READ_NAMES)('not when old accounts are closed while it is read: %s', async name => {
    expect(await readWhile(await legacyAdministrator(), unify, name)).toEqual(CLOSED_ACCOUNTS)
  })

  it.each(READ_NAMES)('%s for an old account as before', async name => {
    const answer = told(await send(READS[name], await legacyAdministrator()))
    const claimed = claims()
    expect(comparable({ answer, steps, ...(claimed.length > 0 && { claims: claimed }) })).toEqual(
      await recordingOf(name)
    )
  })

  describe('the files of a host', () => {
    const FILES_OF_HOST = ['a file of a host', 'a text of a host'] as const
    const REDACTION = { 'a file of a host': 'skipped:binary', 'a text of a host': 'scanned' }

    it.each(FILES_OF_HOST)('%s has the headers of before, but no ETag', async name => {
      const answer = await send(READS[name], await administrator())
      const recorded = (await recordingOf(name)) as { answer: { headers: object } }
      expect(told(answer)).toMatchObject({ headers: { ...recorded.answer.headers, etag: null } })
      expect(answer.headers).toMatchObject({ 'x-clerum-redaction': REDACTION[name] })
    })

    it('are none, and also that is only told to an administrator', async () => {
      podList = () => {
        throw new Error('No such file or directory')
      }
      const list = READS['the files of a host']
      expect(await send(list, await administrator())).toMatchObject({
        status: 200,
        body: { artifacts: [], hostRef: 'scribe', podName: 'scribe-0' },
      })
      expect((await sendDemotedAfter('LIST scribe-0', list)).answer).toEqual(STALE)
    })

    it.each<ReadName>(['the files of a host', ...FILES_OF_HOST])(
      'are not told when nobody can tell who asks: %s',
      async name => {
        const admin = await administrator()
        // The first one lets the request in.
        const act = () => Promise.reject(new Error('fixture: no answer'))
        after = { step: CHECK, time: 2, act }
        const answer = await send(READS[name], admin)
        expect(after).toBeUndefined()
        expect(answer).toMatchObject({ status: 500, body: { message: 'fixture: no answer' } })
      }
    )
  })

  it('the leader of the controllers when there is one', async () => {
    const leader = await owner.connect()
    try {
      await leader.query(`SELECT pg_advisory_lock(hashtext('wrc-leader-v1')::bigint)`)
      const call = READS['the leader of the controllers']
      const known = await send(call, await administrator())
      expect(known).toMatchObject({ status: 200, body: { held: true } })
      expect((await sendDemotedAfter('SELECT pg_stat_activity', call)).answer).toEqual(STALE)
    } finally {
      await leader.query('SELECT pg_advisory_unlock_all()')
      leader.release()
    }
  })

  it.each<[ReadName, string]>([
    ['a file of a recipe', 'GET workflowrecipes'],
    ['a file of a run', 'GET workflowrecipes/report-run'],
  ])('no token is signed for a person who is demoted before: %s', async (name, step) => {
    expect((await sendDemotedAfter(step, READS[name])).answer).toEqual(STALE)
    expect(tokens).toEqual([])
  })

  it('what an examined recipe would need is not told either', async () => {
    const examine = READS['a recipe is examined']
    const taken = { ...examine, body: { ...examine.body, metadata: { name: 'report' } } }
    const known = await send(taken, await administrator())
    expect(known.status).toBe(422)
    const { answer } = await sendDemotedAfter('GET workflowrecipes/report', taken)
    expect(answer).toEqual(STALE)
  })

  it.each<[string, Call, object]>([
    ['loaded', READS['a file of a recipe'], { event: 'artifact_proxy_error', recipe: 'report' }],
    [
      'deleted',
      WRITES['a file of a recipe is deleted'],
      { event: 'artifact_file_delete_proxy_error', recipe: 'report-run', artifact: 'report.pdf' },
    ],
    [
      'deleted with all others',
      WRITES['the files of a recipe are deleted'],
      { event: 'artifact_delete_proxy_error', recipe: 'report-run' },
    ],
  ])('a file that cannot be %s is told in the log', async (_what, call, event) => {
    answerFile = (_req, res) => res.destroy()
    expect((await send(call, await administrator())).status).toBe(502)
    expect(log.records()).toContainEqual(
      expect.objectContaining({ ...event, module: 'admin-recipes', error: 'fetch failed' })
    )
  })

  it.each<[string, ReadName, Record<string, unknown>]>([
    ['list', 'the files of a host', { event: 'host_artifact_list_error' }],
    ['file', 'a file of a host', { event: 'host_artifact_read_error', artifact: 'report.pdf' }],
  ])('a %s that the pod of a host does not give is told in the log', async (_what, name, event) => {
    podList = () => {
      throw new Error('fixture: no answer')
    }
    podFile = undefined
    expect((await send(READS[name], await administrator())).status).toBe(502)
    const told = { hostRef: 'scribe', podName: 'scribe-0', error: 'fixture: no answer' }
    expect(log.records()).toContainEqual(
      expect.objectContaining({ ...event, ...told, module: 'admin-host-artifacts' })
    )
  })

  // ── A file on its way ─────────────────────────────────────────────────────

  describe('a file that takes long', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    })
    afterEach(() => {
      vi.useRealTimers()
    })
    /** From workflow-recipes. The file of a host is there as a whole before it is sent. */
    const PROXIED: ReadName[] = ['a file of a recipe', 'a file of a run']
    const FILES: ReadName[] = [...PROXIED, 'a file of a host']
    const SIZE = 48 * 1024 * 1024
    function answerWithLargeFile() {
      podFile = Buffer.alloc(SIZE)
      answerFile = (_req, res) => res.writeHead(200).end(podFile)
    }

    /** Until the check that is due every 30 seconds has its answer. */
    async function checkedAgain() {
      const checks = () => steps.filter(step => step === CHECK).length
      const before = checks()
      await vi.advanceTimersByTimeAsync(30_000)
      await until(() => checks() > before)
    }

    function call(path: string, token: string) {
      const { port } = served.address() as AddressInfo
      return httpRequest({
        port,
        path: `/api/v1/admin${path}`,
        headers: { cookie: `${CONTROL_UI_ADMIN_SESSION_COOKIE}=${token}` },
      }).end()
    }
    /** Sends a request for a client that leaves before it has an answer. */
    function ask(path: string, token: string) {
      const asked = call(path, token)
      // Its own leaving is an error for a client.
      asked.on('error', () => {})
      return () => asked.destroy()
    }
    /** Sends a request and gets its answer before the body, which nobody reads yet. */
    async function begin(path: string, token: string) {
      const [answer] = (await once(call(path, token), 'response')) as [IncomingMessage]
      return answer
    }

    /** Lets workflow-recipes answer with the beginning of a file and no more, or not at all. */
    function answerSlowly(begins = true) {
      const upstream = { begun: false, closed: false }
      answerFile = (_req, res) => {
        if (begins) res.writeHead(200, { 'content-type': 'application/pdf' }).write('con')
        res.on('close', () => (upstream.closed = true))
        upstream.begun = true
      }
      return upstream
    }

    it.each(PROXIED)('is not loaded to the end for a person who is demoted: %s', async name => {
      const upstream = answerSlowly()
      const admin = await administrator()
      const answer = send(READS[name], admin)
      await until(() => upstream.begun)
      await checkedAgain()
      expect(upstream.closed).toBe(false)
      await demote(admin)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(await answer).toEqual(STALE)
      await until(() => upstream.closed)
    })

    it.each(PROXIED)('is not loaded to the end when nobody can tell: %s', async name => {
      const upstream = answerSlowly()
      const answer = send(READS[name], await administrator())
      await until(() => upstream.begun)
      after = { step: CHECK, act: () => Promise.reject(new Error('fixture: no answer')) }
      await vi.advanceTimersByTimeAsync(30_000)
      expect((await answer).status).toBe(500)
      await until(() => upstream.closed)
    })

    it.each(FILES)('may take longer than the idle limit while it moves: %s', async name => {
      const { transferIdleTimeoutMs } = config
      config.transferIdleTimeoutMs = 400
      try {
        answerWithLargeFile()
        const answer = await begin(READS[name].path, (await administrator()).token)
        const begun = Date.now()
        let [size, pauses] = [0, 0]
        for await (const chunk of answer) {
          size += (chunk as Buffer).length
          if (size < (pauses + 1) * (SIZE / 8)) continue
          pauses += 1
          await new Promise(resolve => setTimeout(resolve, 100))
        }
        expect(size).toBe(SIZE)
        expect(Date.now() - begun).toBeGreaterThan(config.transferIdleTimeoutMs)
      } finally {
        config.transferIdleTimeoutMs = transferIdleTimeoutMs
      }
    })

    describe('whose client leaves', () => {
      const { transferIdleTimeoutMs } = config
      beforeEach(() => {
        config.transferIdleTimeoutMs = 200
      })
      afterEach(() => {
        config.transferIdleTimeoutMs = transferIdleTimeoutMs
      })

      /** When control-api notices that the client of the next request is gone. */
      const noticed = () =>
        new Promise<void>(resolve => {
          served.once('request', (_req, res: ServerResponse) => res.once('close', () => resolve()))
        })

      /** Neither a check nor the idle limit may come any more, and nothing is a defect. */
      async function nothingIsLeft() {
        const asked = steps.filter(step => step === CHECK).length
        await vi.advanceTimersByTimeAsync(90_000)
        await new Promise(resolve => setTimeout(resolve, 300))
        expect(steps.filter(step => step === CHECK)).toHaveLength(asked)
        expect(transfers.open).toBe(0)
        const isProblem = ({ level }: Record<string, unknown>) => Number(level) >= 40
        expect(log.records().filter(isProblem)).toEqual([])
      }

      it.each<[string, () => Promise<Who>]>([
        ['a member account', administrator],
        ['an old account', legacyAdministrator],
      ])('before workflow-recipes has answered completely: %s', async (_who, account) => {
        const { token } = await account()
        for (const name of PROXIED) {
          for (const begins of [false, true]) {
            const upstream = answerSlowly(begins)
            const leave = ask(READS[name].path, token)
            await until(() => upstream.begun)
            leave()
            await until(() => upstream.closed)
          }
        }
        await nothingIsLeft()
      })

      it('before the file of a host is read', async () => {
        const { token } = await administrator()
        let read = () => {}
        let reading = false
        const waits = new Promise<void>(resolve => (read = resolve))
        after = {
          step: 'READ scribe-0/tmp/clerum-output/report.pdf',
          act: () => {
            reading = true
            return waits
          },
        }
        const gone = noticed()
        const leave = ask(READS['a file of a host'].path, token)
        await until(() => reading)
        leave()
        await gone
        const asked = steps.filter(step => step === CHECK).length
        read()
        await until(() => steps.filter(step => step === CHECK).length > asked)
        await nothingIsLeft()
      })

      it.each(FILES)('in the middle of it: %s', async name => {
        answerWithLargeFile()
        const gone = noticed()
        const answer = await begin(READS[name].path, (await administrator()).token)
        answer.destroy()
        await gone
        await nothingIsLeft()
      })
    })

    /** Asks for a file and reads only when it is told to. */
    async function fetchSlowly(name: ReadName, { token }: Who) {
      const answer = await begin(READS[name].path, token)
      answer.pause()
      return async () => {
        let size = 0
        answer.on('data', (chunk: Buffer) => (size += chunk.length)).resume()
        const complete = await new Promise<boolean>(resolve => {
          answer.on('end', () => resolve(true))
          answer.on('error', () => resolve(false))
        })
        return { complete, size }
      }
    }

    it.each(FILES)('breaks off for a person who is demoted: %s', async name => {
      answerWithLargeFile()
      const admin = await administrator()
      const first = await fetchSlowly(name, admin)
      await checkedAgain()
      expect(await first()).toEqual({ complete: true, size: SIZE })

      const second = await fetchSlowly(name, admin)
      await demote(admin)
      await vi.advanceTimersByTimeAsync(30_000)
      const { complete, size } = await second()
      expect(complete).toBe(false)
      expect(size).toBeLessThan(SIZE)
    })
  })

  // ── The runs as they change ───────────────────────────────────────────────

  /** Reads the stream of the runs step by step. */
  async function openStream({ token }: Who, query = '') {
    const { port } = served.address() as AddressInfo
    const call = httpRequest({
      port,
      path: `/api/v1/admin/workflows/runs/stream${query}`,
      headers: { cookie: `${CONTROL_UI_ADMIN_SESSION_COOKIE}=${token}` },
    })
    call.end()
    const [answer] = (await once(call, 'response')) as [IncomingMessage]
    const stream = {
      status: answer.statusCode,
      headers: answer.headers,
      text: '',
      ended: false,
      leave: () => call.destroy(),
    }
    answer.on('data', chunk => (stream.text += String(chunk)))
    answer.on('end', () => (stream.ended = true))
    answer.on('error', () => {})
    call.on('error', () => {})
    return stream
  }
  const until = (what: () => unknown) =>
    vi.waitFor(() => expect(what()).toBeTruthy(), { timeout: 5_000, interval: 5 })
  /** Somebody starts a run, which the database announces. */
  const announceRun = async () => {
    const result = await owner.query<{ run_id: string }>(
      `INSERT INTO workflow_runs (recipe_namespace, recipe_name, phase, actor_type, trigger_source)
       VALUES ($1, 'report', 'Pending', 'scheduled', 'schedule') RETURNING run_id`,
      [RECIPES]
    )
    return result.rows[0]!.run_id
  }

  describe('the runs as they change', () => {
    const FILTER = `?name=report&namespace=${RECIPES}`
    const CLOSED = 'event: close\ndata: {"reason":"reauthorize"}\n\n'
    const runsIn = ({ text }: { text: string }) => text.match(/"id":"[^"]+"/g) ?? []
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    async function opened(who: Who) {
      const stream = await openStream(who, FILTER)
      await until(() => stream.text.includes('event: open'))
      return stream
    }

    it('are told to an administrator with a member account', async () => {
      const stream = await opened(await administrator())
      await announceRun()
      await until(() => stream.text.includes('event: run'))
      await vi.advanceTimersByTimeAsync(25_000)
      await until(() => stream.text.includes(': keep-alive'))
      expect(stream.ended).toBe(false)
      const { answer } = (await recordingOf('the runs as they change')) as {
        answer: { body: string }
      }
      expect(comparable(stream.text.replace(/: keep-alive.*/s, ''))).toBe(answer.body)
      stream.leave()
      await until(() => steps.includes('UNLISTEN workflow_run_update'))
    })

    it('are told to an old account as before', async () => {
      const stream = await opened(await legacyAdministrator())
      await announceRun()
      await until(() => stream.text.includes('event: run'))
      stream.leave()
      await until(() => steps.includes('UNLISTEN workflow_run_update'))
      expect(
        comparable({
          answer: {
            status: stream.status,
            type: stream.headers['content-type'],
            body: stream.text,
          },
          steps,
        })
      ).toEqual(await recordingOf('the runs as they change'))
    })

    it('are not told any more when the person is demoted while one is loaded', async () => {
      const admin = await administrator()
      const stream = await opened(admin)
      after = { step: 'SELECT workflow_runs', act: () => demote(admin) }
      await announceRun()
      await until(() => stream.ended)
      expect(stream.text).not.toContain('event: run')
      expect(stream.text.endsWith(CLOSED)).toBe(true)
      await until(() => steps.includes('UNLISTEN workflow_run_update'))
    })

    it('are not told any more when nothing happens after the person is demoted', async () => {
      const admin = await administrator()
      const stream = await opened(admin)
      await demote(admin)
      await vi.advanceTimersByTimeAsync(25_000)
      await until(() => stream.ended)
      expect(stream.text.endsWith(CLOSED)).toBe(true)
      expect(stream.text).not.toContain('keep-alive')
    })

    it('are not told any more when nothing happens after the session has expired', async () => {
      const admin = await administrator()
      const stream = await opened(admin)
      const { exp } = jwt.decode(admin.token) as jwt.JwtPayload
      const clock = vi.spyOn(Date, 'now').mockReturnValue(exp! * 1_000)
      try {
        await vi.advanceTimersByTimeAsync(25_000)
        await until(() => stream.ended)
      } finally {
        clock.mockRestore()
      }
      expect(stream.text.endsWith(CLOSED)).toBe(true)
      expect(stream.text).not.toContain('keep-alive')
    })

    it.each([
      ['a run', announceRun],
      ['a keep-alive', () => vi.advanceTimersByTimeAsync(25_000)],
    ])('end when nobody can tell whether the person may see %s', async (_what, next) => {
      const stream = await opened(await administrator())
      after = { step: CHECK, act: () => Promise.reject(new Error('fixture: no answer')) }
      await next()
      await until(() => stream.ended)
      expect(stream.text).not.toMatch(/event: run|keep-alive/)
      expect(stream.text.endsWith(CLOSED)).toBe(true)
    })

    it('end when the check has not answered until the next one', async () => {
      const stream = await opened(await administrator())
      let answer = () => {}
      const waiting = new Promise<void>(resolve => (answer = resolve))
      after = { step: CHECK, act: () => waiting }
      await vi.advanceTimersByTimeAsync(25_000)
      await until(() => after === undefined)
      expect(stream.ended).toBe(false)
      await vi.advanceTimersByTimeAsync(25_000)
      await until(() => stream.ended)
      answer()
      expect(stream.text).not.toContain('keep-alive')
    })

    it('keep their order although each is checked', async () => {
      const stream = await opened(await administrator())
      let answer = () => {}
      const waiting = new Promise<void>(resolve => (answer = resolve))
      after = { step: CHECK, act: () => waiting }
      const [first, second] = [await announceRun(), await announceRun()]
      await until(() => steps.filter(step => step === 'SELECT workflow_runs').length === 2)
      expect(runsIn(stream)).toEqual([])
      answer()
      await until(() => runsIn(stream).length === 2)
      expect(runsIn(stream)).toEqual([`"id":"${first}"`, `"id":"${second}"`])
      stream.leave()
    })
  })

  // ── The tokens for workflow-recipes ───────────────────────────────────────

  const FILE_CALLS = (
    [
      'a file of a recipe is deleted',
      'the files of a recipe are deleted',
      'a file of a run is deleted',
      'the files of a run are deleted',
    ] as WriteName[]
  )
    .map((name): [string, Call] => [name, WRITES[name]])
    .concat([
      ['a file of a recipe', READS['a file of a recipe']],
      ['a file of a run', READS['a file of a run']],
    ])

  it.each(FILE_CALLS)('carry the proof of a member account: %s', async (name, call) => {
    const admin = await administrator()
    await send(call, admin)
    const session = jwt.decode(admin.token) as jwt.JwtPayload
    const [claimed] = claims() as Record<string, unknown>[]
    const { adminProof, ...others } = claimed!
    expect(adminProof).toEqual({
      kind: 'canonical_admin',
      userId: admin.id,
      generation: '1',
      jti: session.jti,
      exp: session.exp,
      iat: session.iat,
    })
    expect([comparable(others)]).toEqual((await recordingOf(name)).claims)
  })

  /** Asks as workflow-recipes does, see its adminProofCheck.ts. */
  const ask = (delegationToken: unknown, caller = signedBy('wrc', 'wrc-provisioner')) =>
    request(app)
      .post('/api/v1/internal/admin-proof/check')
      .set(caller)
      .send({ delegationToken })
      .then(({ status, body }) => ({ status, body: body as unknown }))
  const signedBy = (iss: 'wrc' | 'hcc', sub: string): Record<string, string> => ({
    authorization: `Bearer ${jwt.sign(
      { sub, jti: randomUUID() },
      iss === 'wrc'
        ? config.internalControlJwtWrcHmacSecret
        : config.internalControlJwtHccHmacSecret,
      { algorithm: 'HS256', issuer: iss, audience: 'control-api', expiresIn: 60 }
    )}`,
  })
  /** The token that control-api has sent for a deletion. */
  async function delegationOf(who: Who) {
    await send(WRITES['a file of a recipe is deleted'], who)
    return tokens.at(-1)!
  }
  const answers = (current: boolean) => ({ status: 200, body: { current } })
  const again = (
    token: string,
    changes: object,
    key: string | Buffer = config.adminJwtPrivateKey
  ) =>
    jwt.sign({ ...(jwt.decode(token) as jwt.JwtPayload), ...changes }, key, { algorithm: 'RS256' })

  describe('workflow-recipes asks once more', () => {
    it('and hears yes until the person is demoted', async () => {
      const admin = await administrator()
      const token = await delegationOf(admin)
      expect(await ask(token)).toEqual(answers(true))
      await demote(admin)
      expect(await ask(token)).toEqual(answers(false))
      expect(log.lines.join()).not.toContain(token)
    })

    it('also after the minute of its token, but not after the session has ended', async () => {
      const token = await delegationOf(await administrator())
      const { exp, iat, adminProof } = jwt.decode(token) as jwt.JwtPayload
      const old = { exp: exp! - 3_600, iat: iat! - 3_600 }
      expect(await ask(again(token, old))).toEqual(answers(true))
      const ended = { ...(adminProof as object), exp: iat! - 1 }
      expect(await ask(again(token, { adminProof: ended }))).toEqual(answers(false))
    })

    it('and hears no after the person has signed out', async () => {
      const admin = await administrator()
      const token = await delegationOf(admin)
      const { jti, exp } = jwt.decode(admin.token) as jwt.JwtPayload
      await owner.query(
        `INSERT INTO control_admin_revoked_tokens (jti, expires_at) VALUES ($1, to_timestamp($2))`,
        [jti, exp]
      )
      expect(await ask(token)).toEqual(answers(false))
    })

    it('and hears nothing when it cannot be decided', async () => {
      const token = await delegationOf(await administrator())
      config.identityFloorDir = join(floors, 'absent')
      const answer = await ask(token)
      expect(answer.status).toBe(503)
      expect(answer.body).not.toHaveProperty('current')
    })

    it('and hears no for everything that is no token of such an administrator', async () => {
      const admin = await administrator()
      const token = await delegationOf(admin)
      const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
      const other = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
      const { adminProof } = jwt.decode(token) as jwt.JwtPayload
      expect(await ask(again(token, {}))).toEqual(answers(true))
      for (const wrong of [
        again(token, {}, other),
        again(token, { aud: 'clerum-control-ui' }),
        again(token, { iss: 'clerum-wrc' }),
        again(token, { scopes: ['artifact_read'] }),
        again(token, { scopes: ['admin:artifact_read', 'artifact_read'] }),
        again(token, { scopes: 'admin:artifact_read' }),
        again(token, { sub: `user:${admin.id}` }),
        again(token, { sub: `admin:${randomUUID()}` }),
        again(token, { adminProof: undefined }),
        again(token, { adminProof: { ...(adminProof as object), more: true } }),
        admin.token,
        '',
        undefined,
        { adminProof },
      ]) {
        expect(await ask(wrong)).toEqual(answers(false))
      }
    })

    it('and nobody else can', async () => {
      const token = await delegationOf(await administrator())
      for (const caller of [
        {},
        { authorization: `Bearer ${token}` },
        signedBy('wrc', 'somebody-else'),
        signedBy('hcc', 'wrc-provisioner'),
      ]) {
        const answer = await ask(token, caller)
        expect(answer.status).toBe(401)
        expect(answer.body).not.toHaveProperty('current')
      }
      const service = {
        'x-service-token': 'rpc-proxy',
        authorization: `Bearer ${config.internalServiceTokens['rpc-proxy']}`,
      }
      expect(await ask(token, service)).toEqual({ status: 403, body: { error: 'Forbidden' } })
    })
  })

  // What workflow-recipes answers then, see stopForAdmin in its restEndpoints.ts.
  const STOPPED = { message: 'fixture message', deleted: ['report.pdf'] }
  it.each(
    FILE_CALLS.flatMap(([name, call]) => [
      [403, 'admin_proof_stale', name, call] as const,
      [503, 'admin_proof_unverifiable', name, call] as const,
    ])
  )('its answer %i %s goes on to the client: %s', async (status, error, _name, call) => {
    answerFile = (_req, res) =>
      res
        .writeHead(status, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error, ...STOPPED, internal: 'fixture' }))
    const answer = await send(call, await administrator())
    expect({ status: answer.status, body: answer.body }).toEqual({
      status,
      body: { error, ...STOPPED },
    })
  })

  it.each(FILE_CALLS)('no other refusal of it does: %s', async (_name, call) => {
    answerFile = (_req, res) =>
      res
        .writeHead(403, { 'content-type': 'application/json' })
        .end('{"error":"Token runId mismatch"}')
    const { status, body } = await send(call, await administrator())
    expect(status).toBe(403)
    expect(JSON.stringify(body)).not.toContain('runId')
  })

  // ── Who is no administrator ───────────────────────────────────────────────

  describe('is no administrator, and works as before', () => {
    const bearer = (token: string) => ({ authorization: `Bearer ${token}` })
    const RECIPE = [RECIPES, 'report'] as const
    /** Who may start the recipe, without being an administrator. */
    async function member() {
      const email = `fixture-${randomUUID()}@example.test`
      const result = await owner.query<{ id: string }>(
        'INSERT INTO users (email) VALUES ($1) RETURNING id',
        [email]
      )
      const { id } = result.rows[0]!
      await grantTo(id)
      const claims = { userId: id, email, teamId: null, role: 'member' as const, authGeneration: 1 }
      return { id, token: signExternalSessionToken(claims) }
    }
    const ticket = {
      recipeNamespace: RECIPES,
      recipeName: 'report',
      invocationId: 'fixture-invocation',
      attemptGeneration: 1,
      providerAttemptId: randomUUID(),
      providerAttemptIndex: 1,
      policyRevision: 1,
      policyHash: 'a'.repeat(64),
    }
    const providerTicket = async () => {
      const unregistered = { query: () => Promise.resolve({ rows: [], rowCount: 0 }) }
      const issued = await issueRegisteredCodexExecutionTicket(unregistered as never, {
        ...ticket,
        sub: 'host/fixture',
        hostRef: 'fixture',
        model: 'fixture-model',
        requestHash: 'b'.repeat(64),
        budgetReservationId: 'fixture-reservation',
        connectionRevision: 1,
      })
      return issued.executionTicket
    }
    const pluginTicket = () =>
      issuePluginWorkloadSdkCredentialTicket({
        ...ticket,
        target: {
          targetRef: 'fixture',
          provider: 'openai',
          model: 'fixture-model',
          credentialSlot: 'fixture-slot',
        },
      })

    it('a schedule, which starts its run', async () => {
      await owner.query(
        `INSERT INTO workflow_schedules (recipe_namespace, recipe_name, cron_expression, next_fire_at)
         VALUES ($1, 'report', '0 * * * *', now() - interval '1 minute')`,
        [RECIPES]
      )
      expect(await processMaturedSchedules()).toMatchObject({ fired: 1, errors: 0 })
      const runs = await owner.query(
        `SELECT actor_type, trigger_source, admin_actor_namespace FROM workflow_runs
          WHERE run_id <> $1`,
        [RUN]
      )
      expect(runs.rows).toEqual([
        { actor_type: 'scheduled', trigger_source: 'schedule', admin_actor_namespace: null },
      ])
    })

    it('a member, who sees and starts the recipe', async () => {
      const { id, token } = await member()
      const base = '/api/v1/external/workflows'
      // The user session comes behind the token of the service that passes it on.
      const session = {
        'x-service-token': 'external-rest-api',
        ...bearer(config.internalServiceTokens['external-rest-api']!),
        'x-user-session-token': token,
      }
      const list = await request(app).get(base).set(session)
      expect(list).toMatchObject({ status: 200, body: { count: 1 } })
      const started = await request(app)
        .post(`${base}/${RECIPES}/report/trigger`)
        .set({ ...session, 'idempotency-key': 'fixture-key' })
        .send({})
      expect(started.status).toBe(201)
      const runs = await owner.query(
        `SELECT actor_type, actor_id, admin_actor_namespace FROM workflow_runs WHERE run_id <> $1`,
        [RUN]
      )
      expect(runs.rows).toEqual([{ actor_type: 'user', actor_id: id, admin_actor_namespace: null }])
    })

    it('an mcp-host, which renews its tokens', async () => {
      const { token } = issueMcpHostRefreshJwt(...RECIPE)
      const renewed = await request(app).post('/api/v1/workflow-auth/refresh').set(bearer(token))
      expect(renewed.status).toBe(200)
      expect(verifyMcpHostAccessJwt((renewed.body as { accessToken: string }).accessToken)).toEqual(
        expect.objectContaining({ recipeName: 'report' })
      )
    })

    it('a recipe, which asks its broker', async () => {
      const oauthClients = [{ id: 'fixture-client', backgroundAccess: true }]
      cluster.seed('workflowrecipes', RECIPES, 'report', { spec: { ...SPEC, oauthClients } })
      const users = await request(app)
        .get('/api/v1/recipe-oauth/users?oauthClientId=fixture-client')
        .set(bearer(issueOAuthBrokerJwt(...RECIPE).token))
      expect(users).toMatchObject({ status: 200, body: { users: [] } })
    })

    it('a ticket for a provider or for the plugin SDK, which is read as before', async () => {
      expect(verifyCodexExecutionTicket(await providerTicket())).toMatchObject(ticket)
      expect(verifyPluginWorkloadSdkCredentialTicket(pluginTicket())).toMatchObject(ticket)
    })

    it.each<[string, () => string | Promise<string>]>([
      ['the session of a member', async () => (await member()).token],
      ['the access token of an mcp-host', () => issueMcpHostAccessJwt(...RECIPE).token],
      ['the refresh token of an mcp-host', () => issueMcpHostRefreshJwt(...RECIPE).token],
      [
        'the control token of an mcp-host',
        () => issueMcpHostControlJwt(...RECIPE, undefined, { scopes: ['workflow:trigger'] }).token,
      ],
      ['the token of the recipe broker', () => issueOAuthBrokerJwt(...RECIPE).token],
      ['a ticket for a provider', providerTicket],
      ['a ticket for the plugin SDK', pluginTicket],
      [
        'the signature of workflow-recipes',
        () => signedBy('wrc', 'wrc-provisioner').authorization!,
      ],
      ['the token for workflow-recipes', async () => delegationOf(await administrator())],
    ])('and %s opens nothing for administrators', async (_kind, make) => {
      const token = (await make()).replace('Bearer ', '')
      steps = []
      for (const headers of [
        bearer(token),
        { cookie: `${CONTROL_UI_ADMIN_SESSION_COOKIE}=${token}` },
      ]) {
        for (const { method, path, body } of [
          READS['the recipes'],
          READS['the runs of a recipe'],
          WRITES['a recipe is deleted'],
          WRITES['a recipe is started'],
        ] as Call[]) {
          const answer = await request(app)[method](`/api/v1/admin${path}`).set(headers).send(body)
          expect(answer.status).toBe(401)
        }
      }
      expect(sent()).toEqual([])
      expect((await owner.query('SELECT 1 FROM workflow_runs')).rowCount).toBe(1)
    })
  })
})
