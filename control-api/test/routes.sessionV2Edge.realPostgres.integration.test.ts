/**
 * What a client of external-rest-api gets with a V2 session in the routes that used to ask it for
 * an action delegation: the real edge, over loopback, in front of the real control-api on a real
 * Postgres and a real gateway, with the real files service and the real writer of gfs-controller.
 * Every variant of these rules is in the suites of control-api; here, each route once per way of
 * reaching a resource, what a route costs, and that nothing wakes the machinery of delegations.
 *
 *   CONTROL_API_REAL_PG_ADMIN_URL=postgres://<user>:<pass>@<host>:5432 npm test -- \
 *     test/routes.sessionV2Edge.realPostgres.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as k8s from '@kubernetes/client-node'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Client, Pool } from 'pg'
import request from 'supertest'
import { extractOutputArtifactsForStatus } from '@clerum/workflow-runtime-core'
import { createDbRunProcessor } from '../../workflow-recipes/src/reconciler/dbRunProcessor.js'
import { createWorkflowRunAuthorityCheckpointer } from '../../workflow-recipes/src/reconciler/workflowActionCheckpointClient.js'
import { createDbRunChildRecipe } from '../../workflow-recipes/src/workflow/dbRunChildRecipeCreator.js'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import type { DbClient } from '../src/db.js'
import { initDb } from '../src/db.js'
import type { K8sGateway } from '../src/k8s.js'
import { reconstructionReadiness } from '../src/services/access/userAccessPolicy.js'
import { addMemberToTeam, softDeleteMember } from '../src/services/directory/membership.js'
import {
  setTeamWorkflowGrants,
  setWorkflowGrants,
} from '../src/services/directory/workflowGrants.js'
import { WORKFLOW_ACTION_DELEGATION_HEADER } from '../src/services/workflows/workflowAuthorityBindingService.js'
import { allowWorkflowRecipeApprovalTeam } from '../src/services/workflows/workflowGrantManagementService.js'
import { WORKFLOW_RECIPES_INTERNAL_BASE_URL } from '../src/services/workflows/wrcClient.js'
import {
  type DelegatedAction,
  issueActionDelegation,
  readGfsFile,
  readSharedFile,
  workflowActions,
} from './fixtures/actionDelegation.js'
import { seedActiveMember, seedControlAdmin } from './fixtures/contextAllowlist.js'
import {
  type TeamUnionUser,
  UNION_CONTEXTS,
  issueV1Session,
  issueV2Session,
  seedTeamUnionUser,
} from './fixtures/teamUnionUser.js'
import { type ExternalEdge, startExternalEdge } from './helpers/externalEdge.js'
import {
  type Answer,
  CONTENT,
  type Gfs,
  type Method,
  OPERATIONS,
  type SendGfs,
  WAYS,
  comparable,
  gfsScenes,
  startGfs,
} from './helpers/gfsScenes.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { TemporaryKubernetesApi } from './helpers/temporaryKubernetesApi.js'
import { gatewayTo } from './helpers/temporaryKubernetesGateway.js'
import { startWorkspaceFiles } from './helpers/workspaceFilesServer.js'

const testDb = vi.hoisted(() => ({ pool: undefined as import('pg').Pool | undefined }))
const actions = vi.hoisted(() => ({ issuing: { on: false }, authorizations: 0 }))
/** The request to control-api that is being served, whose statements are counted. */
const serving = vi.hoisted(() => ({
  of: undefined as (() => { statements: number; authenticating: boolean } | undefined) | undefined,
}))

vi.mock('../src/db.js', async () => {
  const actual = await vi.importActual<typeof import('../src/db.js')>('../src/db.js')
  const current = () => {
    if (!testDb.pool) throw new Error('test pool not initialised')
    return testDb.pool
  }
  const pool = {
    query: (text: string, values?: unknown[]) => current().query(text, values),
    connect: () => current().connect(),
  }
  return {
    ...actual,
    pool,
    corePool: pool,
    rateLimitPool: pool,
    withTransaction: (work: Parameters<typeof actual.withTransaction>[0]) =>
      actual.withTransaction(work, current()),
  }
})

// No deployment can issue a delegation: the policy is on only while this suite asks for one.
vi.mock('../src/services/access/userAccessRuntimePolicy.js', async importOriginal => {
  const actual =
    await importOriginal<typeof import('../src/services/access/userAccessRuntimePolicy.js')>()
  return {
    ...actual,
    resolveEffectiveUserAccessPolicy: async (
      ...args: Parameters<typeof actual.resolveEffectiveUserAccessPolicy>
    ) => ({
      ...(await actual.resolveEffectiveUserAccessPolicy(...args)),
      ...(actions.issuing.on ? { actionContextV2: true, rpcDelegationV2: true } : {}),
    }),
  }
})

vi.mock('../src/services/access/actionAuthorizer.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/access/actionAuthorizer.js')>()
  return {
    ...actual,
    authorizeActionV2: (...args: Parameters<typeof actual.authorizeActionV2>) => {
      actions.authorizations += 1
      return actual.authorizeActionV2(...args)
    },
  }
})

vi.mock('../src/services/auth/externalSessionAuthentication.js', async importOriginal => {
  const actual =
    await importOriginal<typeof import('../src/services/auth/externalSessionAuthentication.js')>()
  return {
    ...actual,
    authenticateExternalUserSession: async (
      ...args: Parameters<typeof actual.authenticateExternalUserSession>
    ) => {
      const request = serving.of?.()
      if (request) request.authenticating = true
      try {
        return await actual.authenticateExternalUserSession(...args)
      } finally {
        if (request) request.authenticating = false
      }
    },
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

const NS = config.sandboxNamespace
const MODEL = 'session-v2-edge'
const SFS = 'shared-docs'
const NOTES = 'the notes'
const REPORT = 'the report'
/** Of a V2 session that presents no delegation, a route that still asks for one. */
const GATE_CODES = ['action_delegation_required', 'invalid_action_delegation']
const REFUSED = { status: 400, body: { error: 'invalid_action_delegation' } }

/** How a user reaches a recipe and a Context, and whether they still do. */
const REACHED = { direct: true, teamA: true, teamB: true, formerTeam: false, none: false }
type Reach = keyof typeof REACHED
const REACHES = Object.keys(REACHED) as Reach[]

type Service = 'edge' | 'control-api'
interface Options {
  body?: object
  key?: string
  delegation?: string
  headers?: Record<string, string | string[]>
}
/** A recipe that needs no approval, with a run and its artifact, and one that has one pending. */
interface Workflows {
  open: string
  gated: string
  runId: string
  approvalId: string
}
type Route = [name: string, Method, path: string, action: DelegatedAction, body?: object]

describeRealPostgres('A V2 session through the edge (real Postgres)', () => {
  const database = `control_api_v2_edge_${randomUUID().replace(/-/g, '')}`
  const kube = new TemporaryKubernetesApi()
  const servers: Server[] = []
  const urls = {} as Record<Service, string>
  /** What reached control-api, from the edge or not. */
  const arrived: Array<{ url: string; delegated: boolean }> = []
  /** What each request cost control-api once the session was authenticated. */
  const costs: Array<{ statements: number; authenticating: boolean; kubernetes: number }> = []
  // Part of the work of an upload comes after its answer, so time does not tell whose it is.
  const requests = new AsyncLocalStorage<(typeof costs)[number]>()
  const tokensSentToGfsc: Array<Record<string, unknown>> = []
  let checkpoints = 0
  let adminPool: Pool
  let dbPool: Pool
  let edge: ExternalEdge | undefined
  let operator: string
  let gateway: K8sGateway
  let fs: Gfs
  let wfc: Awaited<ReturnType<typeof startWorkspaceFiles>>
  let controlApi: ReturnType<typeof createApp>
  let processor: ReturnType<typeof createDbRunProcessor>

  async function listen(app: unknown): Promise<string> {
    const server = createServer(app as Parameters<typeof createServer>[1])
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    const connectionString = databaseUrl(adminUrl, database)
    dbPool = new Pool({ connectionString })
    testDb.pool = dbPool
    await initDb({ connect: () => dbPool.connect() })
    operator = await seedControlAdmin(db())
    await dbPool.query(
      `INSERT INTO llm_allowed_models(provider, model, vendor, enabled)
       VALUES ('openai', $1, 'test', TRUE)`,
      [MODEL]
    )

    await kube.start()
    for (const name of Object.values(UNION_CONTEXTS)) {
      putObject('contexts', 'Context', config.contextsNamespace, name, {
        contextId: name,
        enabled: true,
        mcpServers: [],
        sharedFileSystems: [{ name: SFS, mountPath: '/docs' }],
      })
    }
    putObject(
      'sharedfilesystems',
      'SharedFileSystem',
      config.sharedFilesystemsNamespace,
      SFS,
      {},
      { phase: 'Ready' }
    )
    gateway = gatewayTo(kube)
    wfc = await startWorkspaceFiles(SFS, { 'notes.txt': NOTES })
    fs = await startGfs(connectionString, dbPool)

    serving.of = () => requests.getStore()
    controlApi = createApp(gateway)
    urls['control-api'] = await listen((req: any, res: any) => {
      const delegated = WORKFLOW_ACTION_DELEGATION_HEADER in req.headers
      arrived.push({ url: req.url, delegated })
      const cost = { statements: 0, authenticating: false, kubernetes: 0 }
      costs.push(cost)
      requests.run(cost, () => controlApi(req, res))
    })
    vi.stubEnv('EXTERNAL_REST_API_GFS_UPLOAD_REQUESTS_PER_MINUTE', '100000')
    edge = await startExternalEdge(
      `${urls['control-api']}/api/v1`,
      config.internalServiceTokens['external-rest-api']
    )
    urls.edge = edge.url

    const kc = new k8s.KubeConfig()
    kc.loadFromFile(kube.kubeconfig())
    const customApi = kc.makeApiClient(k8s.CustomObjectsApi)
    const checkpoint = createWorkflowRunAuthorityCheckpointer({ baseUrl: urls['control-api'] })
    processor = createDbRunProcessor({
      instanceId: `session-v2-edge-${randomUUID()}`,
      pool: dbPool,
      runPollMs: 3_600_000,
      createChildRecipe: run => createDbRunChildRecipe(customApi, run),
      checkpointAuthority: run => {
        checkpoints += 1
        return checkpoint(run)
      },
    })

    const query = Client.prototype.query as (...args: unknown[]) => unknown
    vi.spyOn(Client.prototype, 'query').mockImplementation(function (this: Client, ...args) {
      const request = requests.getStore()
      if (request && !request.authenticating) request.statements += 1
      return query.apply(this, args) as never
    })
    const fetching = globalThis.fetch
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      // The container of the run, which holds the file, is all there is behind this address.
      if (String(input).startsWith(WORKFLOW_RECIPES_INTERNAL_BASE_URL)) return new Response(REPORT)
      if (String(input).startsWith(fs.baseUrl)) {
        const token = new Headers(init?.headers).get('authorization')!.replace('Bearer ', '')
        tokensSentToGfsc.push(jwt.decode(token) as Record<string, unknown>)
      }
      return fetching(input, init)
    })
  }, 180_000)

  afterAll(async () => {
    try {
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
      await edge?.close()
      await Promise.all(
        servers.map(server => {
          server.closeAllConnections()
          return new Promise(resolve => server.close(resolve))
        })
      )
      await fs?.stop()
      await wfc?.stop()
      await kube.close()
      if (dbPool) {
        // The admission of uploads keeps a client for the life of the process: only the loss of
        // its connection returns it to the pool.
        dbPool.on('error', () => undefined)
        await adminPool.query(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1',
          [database]
        )
        await endPoolAndWaitForClients(dbPool)
      }
      testDb.pool = undefined
      if (adminPool) {
        await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
      }
    } finally {
      await adminPool?.end()
    }
  }, 60_000)

  const db = (): DbClient => ({ query: (text, values) => dbPool.query(text, values) })
  const rowsOf = async (sql: string, values: unknown[] = []) =>
    (await dbPool.query(sql, values)).rows as Array<Record<string, unknown>>

  function putObject(
    plural: string,
    kind: string,
    namespace: string,
    name: string,
    spec: object,
    status: object = {}
  ): void {
    kube.put(plural, namespace, {
      apiVersion: 'clerum.io/v1alpha1',
      kind,
      metadata: { name, namespace, uid: randomUUID(), resourceVersion: '1', generation: 1 },
      spec,
      status,
    })
  }

  // ── requests ─────────────────────────────────────────────────────────────

  /** `path` is the one of the edge, from which the one of control-api follows. */
  async function send(
    service: Service,
    method: Method,
    path: string,
    session: string,
    { body, key, delegation, headers = {} }: Options = {}
  ): Promise<Answer> {
    const target = service === 'edge' ? path : `/external${path.replace(/^\/me\//, '/')}`
    const pending = request(urls[service])
      [method](`/api/v1${target}`)
      .set('idempotency-key', key ?? randomUUID())
    if (service === 'edge') pending.set('authorization', `Bearer ${session}`)
    else {
      pending.set({
        authorization: `Bearer ${config.internalServiceTokens['external-rest-api']}`,
        'x-service-token': 'external-rest-api',
        'x-user-session-token': session,
      })
    }
    for (const [name, value] of Object.entries(headers)) pending.set(name, value as string)
    if (delegation !== undefined) pending.set(WORKFLOW_ACTION_DELEGATION_HEADER, delegation)
    kube.requests.length = 0
    const response = await pending.send(body)
    const cost = costs.at(-1)
    if (cost) cost.kubernetes = kube.requests.length
    const text = Buffer.isBuffer(response.body) ? response.body.toString() : (response.text ?? '')
    if (delegation === undefined) {
      expect(GATE_CODES, `${method} ${path}`).not.toContain(response.body?.error)
    }
    return { status: response.status, body: response.body, text, headers: response.headers }
  }

  /** The session of a V2 client: the password login of the edge, asked for that contract. */
  async function signIn(user: TeamUnionUser): Promise<string> {
    const password = 'fixture-session-v2-edge-password'
    await dbPool.query('UPDATE users SET password_hash = $2 WHERE id = $1', [
      user.userId,
      await bcrypt.hash(password, 12),
    ])
    // One verification at a time is paced for the whole service.
    await dbPool.query(
      `UPDATE password_verification_pace SET next_permit = clock_timestamp() - interval '1 second'`
    )
    const { status, body } = await edge!.send('POST', '/auth/password-login', {
      headers: { 'x-evenfire-session-contract': 'v2' },
      body: { email: user.email, password },
    })
    expect(status).toBe(200)
    expect(jwt.decode(body.token)).toMatchObject({ ver: 2, sub: user.userId })
    return body.token
  }

  const gfsOf = (service: Service, delegation?: string) => {
    const gfs: SendGfs = (session, method, path, body, headers) =>
      send(service, method, `/me/gfs${path}`, session, { body, headers, delegation })
    return gfsScenes(gfs, () => fs)
  }
  const { createFolder, folderFor, walk } = gfsOf('edge')
  const newLane = () => createFolder(fs.owner, fs.top, `lane-${randomUUID().slice(0, 8)}`)

  /** Every route that used to need a delegation, and the token of GFS apart. */
  function routesOf({ open, gated, runId, approvalId }: Workflows, reach: Reach): Route[] {
    const read = workflowActions.read(NS, open)
    const base = `/workflows/${NS}/${open}`
    const file = `/me/contexts/${UNION_CONTEXTS[reach]}/shared-filesystems/${SFS}/proxy/v1/files/download?path=notes.txt`
    const readFile = readSharedFile({
      contextId: UNION_CONTEXTS[reach],
      sharedFileSystemName: SFS,
      mountPath: '/docs',
      canonicalRelativePath: 'notes.txt',
    })
    return [
      ['detail', 'get', base, read],
      ['health', 'get', `${base}/health`, read],
      ['runs', 'get', `${base}/runs`, read],
      ['artifacts', 'get', `${base}/runs/${runId}/artifacts`, workflowActions.listArtifacts(runId)],
      [
        'download',
        'get',
        `${base}/runs/${runId}/artifacts/report.txt/download`,
        workflowActions.readArtifact(runId, 'report.txt'),
      ],
      ['trigger', 'post', `${base}/trigger`, workflowActions.trigger(NS, open), {}],
      [
        'trigger with approval',
        'post',
        `/workflows/${NS}/${gated}/trigger`,
        workflowActions.trigger(NS, gated),
        {},
      ],
      [
        'decide',
        'post',
        `/workflow-approvals/${approvalId}/decide`,
        workflowActions.decide(approvalId, 'approve'),
        { decision: 'approve' },
      ],
      ['shared file', 'get', file, readFile],
      ['shared file, HEAD', 'head', file, readFile],
    ]
  }
  const ALLOWED = {
    detail: 200,
    health: 200,
    runs: 200,
    artifacts: 200,
    download: 200,
    trigger: 201,
    'trigger with approval': 202,
    decide: 200,
    'shared file': 200,
    'shared file, HEAD': 200,
  }

  // ── state ────────────────────────────────────────────────────────────────

  /** Gives `name` to the user in one way, or takes it from them. */
  async function grantTo(user: TeamUnionUser, reach: Reach, names: string[]) {
    const team = { teamA: user.teamA, teamB: user.teamB, formerTeam: user.teamC }
    for (const recipeName of names) {
      if (reach === 'direct' || reach === 'none') {
        await setWorkflowGrants(NS, recipeName, [user.userId], operator)
        continue
      }
      await setTeamWorkflowGrants(NS, recipeName, [team[reach]], operator)
      await allowWorkflowRecipeApprovalTeam({
        gateway,
        recipeNamespace: NS,
        recipeName,
        actorUserId: operator,
        teamId: team[reach],
      })
    }
  }

  function putRecipe(kind: 'open' | 'gated'): string {
    const name = `${kind}-${randomUUID().slice(0, 8)}`
    putObject('workflowrecipes', 'WorkflowRecipe', NS, name, {
      enabled: true,
      contextRef: UNION_CONTEXTS.direct,
      model: { provider: 'openai', name: MODEL },
      triggers: {
        onDemand: {
          allowedActors: ['user', 'autonomous'],
          requiresApproval: kind === 'gated',
        },
      },
    })
    return name
  }

  /**
   * The user makes a run and asks for an approval while they reach both recipes. The ones they no
   * longer reach are withdrawn afterwards.
   */
  async function workflowsOf(user: TeamUnionUser, reach: Reach): Promise<Workflows> {
    // A user may trigger 10 times per minute.
    await dbPool.query('DELETE FROM rate_limit_buckets')
    const [open, gated] = [putRecipe('open'), putRecipe('gated')]
    if (reach === 'formerTeam') await addMemberToTeam(user.teamC, user.userId, operator)
    await grantTo(user, reach, [open, gated])
    const session = await issueV2Session(user)
    const trigger = async (name: string) =>
      (await send('edge', 'post', `/workflows/${NS}/${name}/trigger`, session, { body: {} })).body
    const runId = String((await trigger(open)).id)
    const approvalId = String((await trigger(gated)).approvalRequestId)

    await processor.processPending(runId)
    const [run] = await rowsOf(
      'SELECT child_recipe_name AS child FROM workflow_runs WHERE run_id = $1',
      [runId]
    )
    const child = (await gateway.getResource('workflowrecipes', String(run!.child), NS)) as object
    const artifacts = extractOutputArtifactsForStatus({
      artifact: {
        name: 'report.txt',
        path: '/output/report.txt',
        format: 'txt',
        sizeBytes: REPORT.length,
      },
    })
    kube.put('workflowrecipes', NS, { ...child, status: { artifacts } })

    if (reach === 'formerTeam') await softDeleteMember(user.teamC, user.userId, operator)
    if (reach === 'none') {
      for (const name of [open, gated]) await setWorkflowGrants(NS, name, [], operator)
    }
    return { open, gated, runId, approvalId }
  }

  /** Everything these requests may write, to prove that a refused one wrote nothing. */
  const written = async () => ({
    runs: await rowsOf('SELECT * FROM workflow_runs ORDER BY run_id'),
    approvals: await rowsOf('SELECT * FROM workflow_approval_requests ORDER BY id'),
  })
  const bindings = () => rowsOf('SELECT id FROM workflow_authority_bindings')

  // ── what the user reaches ────────────────────────────────────────────────

  it('opens, triggers, decides and reads what the user reaches in any way, with one session', async () => {
    const user = await seedTeamUnionUser(db(), operator)
    const teams = { direct: null, teamA: user.teamA, teamB: user.teamB }
    const scenes = new Map<Reach, Workflows>()
    for (const reach of REACHES) scenes.set(reach, await workflowsOf(user, reach))
    const session = await issueV2Session(user)

    for (const [reach, scene] of scenes) {
      await dbPool.query('DELETE FROM rate_limit_buckets')
      const before = await written()
      wfc.requests.length = 0
      const answers: Record<string, Answer> = {}
      for (const [name, method, path, , body] of routesOf(scene, reach)) {
        const answer = (answers[name] = await send('edge', method, path, session, { body }))
        if (REACHED[reach]) continue
        // The edge adds nothing to the refusal of control-api.
        const direct = await send('control-api', method, path, session, { body })
        expect([answer.status, answer.body], `${reach}: ${name}`).toEqual([403, direct.body])
        expect(direct.status).toBe(403)
      }
      if (!REACHED[reach]) {
        expect(await written()).toEqual(before)
        expect(wfc.requests).toEqual([])
        continue
      }

      const statuses = Object.entries(answers).map(([name, { status }]) => [name, status])
      expect(Object.fromEntries(statuses), reach).toEqual(ALLOWED)
      expect(answers.runs!.body.items.map((run: any) => run.id)).toEqual([scene.runId])
      expect(answers.artifacts!.body.artifacts).toMatchObject([{ name: 'report.txt' }])
      expect(answers.download!.text).toBe(REPORT)
      expect(answers['shared file']!.text).toBe(NOTES)
      const team = teams[reach as keyof typeof teams]
      const runs = await rowsOf(
        `SELECT recipe_name AS recipe, team_id::text AS team, usage_team_id::text AS "usageTeam",
                initiating_authority_binding_id AS binding
           FROM workflow_runs WHERE recipe_name = ANY($1) ORDER BY recipe_name DESC`,
        [[scene.open, scene.gated]]
      )
      const ofNoTeam = { recipe: scene.open, team: null, usageTeam: null, binding: null }
      expect(runs).toEqual([
        ofNoTeam,
        ofNoTeam,
        { recipe: scene.gated, team, usageTeam: team, binding: null },
      ])
    }
  }, 120_000)

  it.each(WAYS)('uses GFS in a folder granted to %s', async way => {
    const user = await seedTeamUnionUser(db(), operator)
    const folder = await folderFor(user, way, await newLane())
    const session = await issueV2Session(user)
    const { answers, uploaded } = await walk(session, folder, await seedActiveMember(db(), {}))
    const column = { 'team A to read': 1, 'the team they left': 2, no: 2 }[way as string] ?? 0
    expect(
      Object.fromEntries(Object.entries(answers).map(([name, { status }]) => [name, status]))
    ).toEqual(
      Object.fromEntries(Object.entries(OPERATIONS).map(([name, all]) => [name, all[column]]))
    )
    expect(uploaded).toBe(column === 0 ? CONTENT : null)
  })

  it('gets the codes of control-api', async () => {
    const user = await seedTeamUnionUser(db(), operator)
    const session = await issueV2Session(user)
    const { open, gated, runId, approvalId } = await workflowsOf(user, 'direct')
    const changed = putRecipe('gated')
    const unapproved = putRecipe('gated')
    await grantTo(user, 'teamA', [changed])
    await setTeamWorkflowGrants(NS, unapproved, [user.teamA], operator)

    const post = async (path: string, body: object, key?: string) => {
      const answer = await send('edge', 'post', path, session, { body, key })
      return { status: answer.status, body: answer.body }
    }
    const trigger = (name: string, key?: string) =>
      post(`/workflows/${NS}/${name}/trigger`, {}, key)
    const decide = (id: string) => post(`/workflow-approvals/${id}/decide`, { decision: 'deny' })
    const refusal = (status: number, error: unknown) =>
      expect.objectContaining({ status, body: expect.objectContaining({ error }) })

    for (const [name, status, id] of [
      [open, 201, 'id'],
      [gated, 202, 'approvalRequestId'],
    ] as const) {
      const key = randomUUID()
      const first = await trigger(name, key)
      expect(first.status).toBe(status)
      const again = await trigger(name, key)
      expect([again.status, again.body[id]]).toEqual([200, first.body[id]])
    }

    const key = randomUUID()
    expect((await trigger(changed, key)).status).toBe(202)
    await setWorkflowGrants(NS, changed, [user.userId], operator)
    expect(await trigger(changed, key)).toEqual(refusal(409, 'idempotency_key_payload_mismatch'))
    expect(await trigger(unapproved)).toEqual(refusal(403, 'approval_target_not_allowed'))

    expect((await decide(randomUUID())).status).toBe(404)
    expect((await decide(approvalId)).status).toBe(200)
    expect((await decide(approvalId)).status).toBe(409)

    const runs = `/workflows/${NS}/${open}/runs`
    const unknown = await send('edge', 'get', `${runs}/${randomUUID()}/artifacts`, session)
    expect(unknown.status).toBe(404)

    // The edge has no route to resume a run, the only one that still needs a delegation.
    expect((await post(`${runs}/${runId}/resume`, {})).status).toBe(404)
    const resumed = await request(urls['control-api'])
      .post(`/api/v1/external${runs}/${runId}/resume`)
      .set({
        authorization: `Bearer ${config.internalServiceTokens['external-rest-api']}`,
        'x-service-token': 'external-rest-api',
        'x-user-session-token': session,
      })
      .send({})
    expect({ status: resumed.status, body: resumed.body }).toEqual(REFUSED)
  })

  it('gets no token of GFS, which a V1 session still gets', async () => {
    const user = await seedTeamUnionUser(db(), operator)
    const token = async (session: string, body: object) => {
      const answer = await send('edge', 'post', '/me/gfs/token', session, { body })
      return { status: answer.status, body: answer.body }
    }
    const v2 = await issueV2Session(user)
    const body = { drive: 'main', scopes: ['gfs.read'] }
    for (const asked of [body, {}, { scopes: ['no such scope'] }]) {
      expect(await token(v2, asked)).toEqual({
        status: 409,
        body: { error: 'session_contract_unsupported' },
      })
    }
    expect(await token(await issueV1Session(user, user.teamA), body)).toEqual({
      status: 200,
      body: { token: expect.any(String), expiresInSeconds: expect.any(Number) },
    })
  })

  it('a run it triggers starts without asking for any authority', async () => {
    const user = await seedTeamUnionUser(db(), operator)
    const open = putRecipe('open')
    await grantTo(user, 'teamB', [open])
    const session = await issueV2Session(user)
    checkpoints = 0
    const path = `/workflows/${NS}/${open}`
    const triggered = await send('edge', 'post', `${path}/trigger`, session, { body: {} })
    expect(triggered.status).toBe(201)

    await processor.processPending(triggered.body.id)

    expect((await send('edge', 'get', `${path}/runs`, session)).body.items).toMatchObject([
      { id: triggered.body.id, phase: 'Running' },
    ])
    expect(await processor.checkpointRunningBoundary(triggered.body.id)).toEqual({
      outcome: 'allowed',
    })
    expect(checkpoints).toBe(0)
  })

  // ── cost ─────────────────────────────────────────────────────────────────

  it('costs control-api the same as a V1 session, once authenticated', async () => {
    const user = await seedTeamUnionUser(db(), operator)
    const grantee = await seedActiveMember(db(), {})
    async function costOf(session: string) {
      const scene = await workflowsOf(user, 'teamA')
      const folder = await folderFor(user, 'team A', await newLane())
      ;[arrived.length, costs.length] = [0, 0]
      for (const [name, method, path, , body] of routesOf(scene, 'teamA')) {
        const { status } = await send('edge', method, path, session, { body })
        expect(status, name).toBe(ALLOWED[name as keyof typeof ALLOWED])
      }
      await walk(session, folder, grantee)
      return arrived.map(({ url }, i) => ({
        request: comparable(url).replace(/(open|gated)-[0-9a-f]{8}/g, '$1'),
        ...costs[i]!,
      }))
    }
    // Whatever is read once per process is read here.
    await costOf(await issueV1Session(user, user.teamA))
    const v1 = await costOf(await issueV1Session(user, user.teamB))
    actions.authorizations = 0
    const v2 = await costOf(await issueV2Session(user))
    expect(v2).toEqual(v1)
    expect(actions.authorizations).toBe(0)
    expect(v2.length).toBeGreaterThan(Object.keys({ ...ALLOWED, ...OPERATIONS }).length)
    expect(v2.filter(cost => cost.statements === 0)).toEqual([])
    expect(v2.some(cost => cost.kubernetes > 0)).toBe(true)
  }, 120_000)

  // ── the machinery of delegations ─────────────────────────────────────────

  it('leaves the machinery of delegations asleep, with and without a valid one', async () => {
    const user = await seedTeamUnionUser(db(), operator)
    const session = await signIn(user)
    const v1Session = await issueV1Session(user, user.teamA)
    const grantee = await seedActiveMember(db(), {})
    const existing = await bindings()
    ;[actions.authorizations, wfc.requests.length, tokensSentToGfsc.length] = [0, 0, 0]

    for (const [name, method, path, , body] of routesOf(
      await workflowsOf(user, 'direct'),
      'direct'
    )) {
      const { status } = await send('edge', method, path, session, { body })
      expect(status, name).toBe(ALLOWED[name as keyof typeof ALLOWED])
    }
    await walk(session, await folderFor(user, 'direct', await newLane()), grantee)
    expect(actions.authorizations).toBe(0)

    const delegationFor = async (action: DelegatedAction) => {
      const { issuing } = actions
      const token = await issueActionDelegation({
        app: controlApi,
        gateway,
        session,
        action,
        issuing,
      })
      // The counter sees the authorizer: issuing and checking the delegation used it.
      expect(actions.authorizations).toBeGreaterThan(0)
      actions.authorizations = 0
      return token
    }
    const folder = await folderFor(user, 'direct', await newLane())
    // Delegations look at the grants of the file itself.
    await gfsOf('edge').grant(folder.file, { type: 'user', id: user.userId }, ['read'])
    const readFile = readGfsFile(folder.file)
    const token: Route = [
      'token of GFS',
      'post',
      '/me/gfs/token',
      readFile,
      { drive: 'main', scopes: ['gfs.read'], ...readFile, resourceId: folder.file },
    ]
    const scene = await workflowsOf(user, 'direct')
    const before = await written()
    for (const [name, method, path, action, body] of [...routesOf(scene, 'direct'), token]) {
      const delegation = await delegationFor(action)
      for (const service of ['edge', 'control-api'] as const) {
        for (const asking of [session, v1Session]) {
          arrived.length = 0
          const answer = await send(service, method, path, asking, { body, delegation })
          expect(answer.status, `${service}: ${name}`).toBe(REFUSED.status)
          if (method !== 'head') expect(answer.body).toEqual(REFUSED.body)
          expect(arrived).toHaveLength(service === 'edge' ? 0 : 1)
        }
      }
      expect(actions.authorizations, name).toBe(0)
    }
    expect(await written()).toEqual(before)

    const delegation = await delegationFor(readFile)
    for (const service of ['edge', 'control-api'] as const) {
      const walked = await folderFor(user, 'direct', await newLane())
      arrived.length = 0
      const { answers } = await gfsOf(service, delegation).walk(session, walked, grantee)
      expect(Object.values(answers).map(({ status }) => status)).toEqual(
        Object.values(OPERATIONS).map(([all]) => all)
      )
      expect(arrived.length).toBeGreaterThanOrEqual(Object.keys(OPERATIONS).length)
      expect(new Set(arrived.map(({ delegated }) => delegated))).toEqual(
        new Set([service === 'control-api'])
      )
    }

    expect(actions.authorizations).toBe(0)
    expect(await bindings()).toEqual(existing)
    const claims = [...tokensSentToGfsc, ...wfc.requests.map(sent => sent.claims)]
    expect([tokensSentToGfsc.length > 0, wfc.requests.length > 0]).toEqual([true, true])
    expect(claims.filter(claim => 'actionAuthority' in claim)).toEqual([])
  }, 120_000)

  it('issues no delegation and checks none', async () => {
    const session = await signIn(await seedTeamUnionUser(db(), operator))
    const { operationId, resource, target } = workflowActions.read(NS, 'any')
    const body = { version: 2, operationId, resource, target }
    const issued = await send('edge', 'post', '/rpc/delegations', session, { body })
    expect([issued.status, issued.body.error.code]).toEqual([409, 'conflict'])

    for (const path of ['checkpoint', 'hosts/any/wake']) {
      const checked = await request(urls['control-api'])
        .post(`/api/v1/internal/action-authority/${path}`)
        .set({
          authorization: `Bearer ${config.internalServiceTokens['rpc-proxy']}`,
          'x-service-token': 'rpc-proxy',
        })
        .send({})
      expect([checked.status, checked.body.code], path).toEqual([409, 'action_context_disabled'])
    }

    const { actionContext, rpcDelegationAllHops, pr2RuntimeHops } = reconstructionReadiness
    expect([actionContext, rpcDelegationAllHops, ...Object.values(pr2RuntimeHops)]).not.toContain(
      'ready'
    )
  })
})
