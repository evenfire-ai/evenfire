/**
 * What a V2 session may trigger and decide, and what any session gets when it presents an action
 * delegation, against a real Postgres and a real gateway. Access is checked against the reference
 * model of the union, computed from the rows of the case; decisions, against what V1 sessions of
 * the same user get in the same state. Sessions, delegations and mcp-host tokens come from the
 * production issuers; grants, memberships, runs and steps, from the production writers.
 *
 *   CONTROL_API_REAL_PG_ADMIN_URL=postgres://<user>:<pass>@<host>:5432 npm test -- \
 *     test/routes.workflowSessionV2.realPostgres.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Express } from 'express'
import * as k8s from '@kubernetes/client-node'
import { createHash, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import type { ActionOperationId, CanonicalActionTarget } from '@clerum/action-context-contracts'
import { createDbRunProcessor } from '../../workflow-recipes/src/reconciler/dbRunProcessor.js'
import { createDbRunChildRecipe } from '../../workflow-recipes/src/workflow/dbRunChildRecipeCreator.js'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import type { DbClient } from '../src/db.js'
import { initDb, withTransaction } from '../src/db.js'
import type { K8sGateway } from '../src/k8s.js'
import type { ExternalAuthedRequest } from '../src/middleware/externalSessionAuth.js'
import type { CanonicalResourceIdentity } from '../src/services/access/resourceIdentity.js'
import {
  type WorkflowAccess,
  defaultApprover,
  isWorkflowAccessAllowed,
} from '../src/services/access/workflowAccess.js'
import { authenticateExternalUserSession } from '../src/services/auth/externalSessionAuthentication.js'
import { addMemberToTeam } from '../src/services/directory/membership.js'
import {
  setTeamWorkflowGrants,
  setWorkflowGrants,
} from '../src/services/directory/workflowGrants.js'
import { AgentRunEventService } from '../src/services/tracing/agentRunEvents.js'
import { WorkflowRunBindingResolver } from '../src/services/tracing/workflowRunBindingResolver.js'
import {
  WORKFLOW_ACTION_DELEGATION_HEADER,
  requireWorkflowActionAuthority,
} from '../src/services/workflows/workflowAuthorityBindingService.js'
import { allowWorkflowRecipeApprovalTeam } from '../src/services/workflows/workflowGrantManagementService.js'
import { issueMcpHostAccessJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import { seedActiveMember, seedControlAdmin } from './fixtures/contextAllowlist.js'
import {
  type TeamUnionUser,
  UNION_CONTEXTS,
  UNION_RECIPES,
  grantUnionRecipes,
  issueV1Session,
  issueV2Session,
  seedTeamUnionUser,
} from './fixtures/teamUnionUser.js'
import {
  NO_WORKFLOW_ACCESS,
  type WorkflowAccessState,
  workflowAccessQueryResult,
} from './fixtures/workflowAccessModel.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { TemporaryKubernetesApi } from './helpers/temporaryKubernetesApi.js'
import { gatewayTo } from './helpers/temporaryKubernetesGateway.js'

const testDb = vi.hoisted(() => ({ pool: undefined as import('pg').Pool | undefined }))
const actions = vi.hoisted(() => ({ issuing: false, authorizations: 0 }))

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
      ...(actions.issuing ? { actionContextV2: true, rpcDelegationV2: true } : {}),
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

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

const NS = config.sandboxNamespace
const MODEL = 'session-v2'
const RECIPES = Object.values(UNION_RECIPES).filter(name => name !== UNION_RECIPES.directButDeleted)
const HOST = 'session-v2-host'
/** Who reports that a run started. */
const WORKFLOW_RECIPES = {
  kind: 'wrc_internal_control',
  sourceService: 'workflow-recipes',
  serviceSub: 'wrc-provisioner',
  credentialId: 'session-v2',
  allowedEventTypes: ['run_start', 'run_end'],
} as const
/** Of a V2 session that presents no delegation, a route that still asks for one. */
const GATE_CODES = ['action_delegation_required', 'invalid_action_delegation']

type User = Pick<TeamUnionUser, 'userId' | 'email'>
type Answer = { status: number; body: Record<string, unknown> }
type Header = string | string[]

describeRealPostgres('Workflows of a V2 session (real Postgres)', () => {
  const database = `control_api_workflow_v2_${randomUUID().replace(/-/g, '')}`
  const kube = new TemporaryKubernetesApi()
  let adminPool: Pool
  let dbPool: Pool
  let operator: string
  let gateway: K8sGateway
  let app: Express
  let processor: ReturnType<typeof createDbRunProcessor>

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    dbPool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
    testDb.pool = dbPool
    await initDb({ connect: () => dbPool.connect() })
    operator = await seedControlAdmin(db())
    await dbPool.query(
      `INSERT INTO llm_allowed_models(provider, model, vendor, enabled)
       VALUES ('openai', $1, 'test', TRUE)`,
      [MODEL]
    )
    await kube.start()
    putObject('contexts', config.contextsNamespace, UNION_CONTEXTS.direct, {
      enabled: true,
      mcpServers: [],
      sharedFileSystems: [],
    })
    gateway = gatewayTo(kube)
    app = createApp(gateway)

    const kc = new k8s.KubeConfig()
    kc.loadFromFile(kube.kubeconfig())
    const customApi = kc.makeApiClient(k8s.CustomObjectsApi)
    processor = createDbRunProcessor({
      instanceId: `session-v2-${randomUUID()}`,
      pool: dbPool,
      runPollMs: 3_600_000,
      createChildRecipe: run => createDbRunChildRecipe(customApi, run),
    })
  }, 120_000)

  afterAll(async () => {
    try {
      await kube.close()
      if (dbPool) await endPoolAndWaitForClients(dbPool)
      testDb.pool = undefined
      if (adminPool) {
        await adminPool.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [database]
        )
        await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
      }
    } finally {
      await adminPool?.end()
    }
  })

  const db = (): DbClient => ({ query: (text, values) => dbPool.query(text, values) })
  const rowsOf = async (sql: string, values: unknown[] = []) =>
    (await dbPool.query(sql, values)).rows as Array<Record<string, unknown>>

  // ── state ────────────────────────────────────────────────────────────────

  function putObject(plural: string, namespace: string, name: string, spec: object): void {
    kube.put(plural, namespace, {
      apiVersion: 'clerum.io/v1alpha1',
      kind: plural === 'contexts' ? 'Context' : 'WorkflowRecipe',
      metadata: { name, namespace, uid: randomUUID(), resourceVersion: '1', generation: 1 },
      spec,
    })
  }

  function putRecipe(name: string, requiresApproval: boolean): string {
    putObject('workflowrecipes', NS, name, {
      enabled: true,
      contextRef: UNION_CONTEXTS.direct,
      model: { provider: 'openai', name: MODEL },
      triggers: { onDemand: { allowedActors: ['user', 'autonomous'], requiresApproval } },
    })
    return name
  }

  const allow = (name: string, teamId: string) =>
    allowWorkflowRecipeApprovalTeam({
      gateway,
      recipeNamespace: NS,
      recipeName: name,
      actorUserId: operator,
      teamId,
    })

  async function newUser(teamId?: string): Promise<User> {
    const userId = await seedActiveMember(db(), {})
    if (teamId) await addMemberToTeam(teamId, userId, operator)
    const [row] = await rowsOf('SELECT email FROM users WHERE id = $1', [userId])
    return { userId, email: String(row!.email) }
  }

  /** The user of the union in teams A and B, and out of C, with a recipe per way of reaching it. */
  async function unionUser(requiresApproval: boolean): Promise<TeamUnionUser> {
    const user = await seedTeamUnionUser(db(), operator)
    for (const name of RECIPES) putRecipe(name, requiresApproval)
    await grantUnionRecipes(user, operator)
    return user
  }

  /** How the reference model says that the user reaches each recipe, from the rows alone. */
  async function unionOf({ userId }: User): Promise<(name: string) => WorkflowAccess> {
    const grants = (table: string, owner: string) =>
      rowsOf(
        `SELECT ${owner}::text AS "${owner}", recipe_namespace AS namespace, recipe_name AS name
           FROM ${table}`
      )
    const recipe = (row: Record<string, unknown>) => ({
      namespace: String(row.namespace),
      name: String(row.name),
    })
    const ofTeam = (row: Record<string, unknown>) => ({
      teamId: String(row.team_id),
      recipe: recipe(row),
    })
    const state = {
      users: await rowsOf(`SELECT id::text AS id, lifecycle_state AS lifecycle FROM users`),
      teams: (await rowsOf('SELECT id::text AS id FROM teams')).map(row => String(row.id)),
      memberships: (
        await rowsOf(
          `SELECT team_id::text AS "teamId", user_id::text AS "userId", status,
                  (extract(epoch FROM created_at) * 1000000)::bigint AS joined
             FROM team_members`
        )
      ).map(({ joined, ...row }) => ({ ...row, joinedAtUs: Number(joined) })),
      userTriggers: (await grants('user_workflow_triggers', 'user_id')).map(row => ({
        userId: String(row.user_id),
        recipe: recipe(row),
      })),
      teamTriggers: (await grants('team_workflow_triggers', 'team_id')).map(ofTeam),
      allowedTeams: (await grants('workflow_recipe_allowed_teams', 'team_id')).map(ofTeam),
    } as unknown as WorkflowAccessState
    return name => {
      const [row] = workflowAccessQueryResult(state, [userId, NS, name]).rows
      if (!row) return NO_WORKFLOW_ACCESS
      const teams = (ids: string[]) => ids.map(teamId => ({ teamId }))
      return {
        direct: row.direct,
        teams: teams(row.team_ids),
        approvalTeams: teams(row.approval_team_ids),
      }
    }
  }

  // ── requests ─────────────────────────────────────────────────────────────

  async function external(
    method: 'get' | 'post',
    path: string,
    session: string,
    options: { body?: object; key?: string; delegation?: Header } = {}
  ): Promise<Answer> {
    const pending = request(app)
      [method](`/api/v1/external${path}`)
      .set({
        authorization: `Bearer ${config.internalServiceTokens['external-rest-api']}`,
        'x-service-token': 'external-rest-api',
        'x-user-session-token': session,
        'idempotency-key': options.key ?? randomUUID(),
      })
    if (options.delegation !== undefined) {
      pending.set(WORKFLOW_ACTION_DELEGATION_HEADER, options.delegation as string)
    }
    const response = await pending.send(options.body)
    const body = response.body as Record<string, unknown>
    if (options.delegation === undefined) expect(GATE_CODES).not.toContain(body.error)
    return { status: response.status, body }
  }

  const trigger = (session: string, name: string, delegation?: Header) =>
    external('post', `/workflows/${NS}/${name}/trigger`, session, { body: {}, delegation })
  const decide = (session: string, id: string, decision: string, delegation?: Header) =>
    external('post', `/workflow-approvals/${id}/decide`, session, {
      body: { decision },
      delegation,
    })

  /** Asks for an approval of `name` as an mcp-host, and returns its id. */
  async function ask(name: string, target: object, body: object, recipeName = 'standalone') {
    const [namespace, host] =
      recipeName === 'standalone' ? ['mcp-host', HOST] : [NS, `${NS}/${name}`]
    const response = await request(app)
      .post('/api/v1/workflow-approvals/request')
      .set(
        'Authorization',
        `Bearer ${issueMcpHostAccessJwt(namespace!, recipeName, [host!]).token}`
      )
      .set('Idempotency-Key', randomUUID())
      .send({ recipeNamespace: NS, recipeName: name, target, ...body })
    expect(response.status, response.text).toBe(200)
    return String(response.body.approvalRequestId)
  }

  // ── what was persisted ───────────────────────────────────────────────────

  const runsOf = (name: string) =>
    rowsOf(
      `SELECT actor_id::text AS actor, team_id::text AS team, usage_team_id AS "usageTeam",
              initiating_authority_binding_id AS binding
         FROM workflow_runs WHERE recipe_name = $1`,
      [name]
    )

  async function approvalOf(id: string) {
    const [row] = await rowsOf(
      `SELECT status, target_user_id::text AS "targetUser", target_team_id::text AS "targetTeam",
              decided_by_user_id::text AS "decidedBy",
              decision_maker::jsonb - 'decidedAt' AS "decisionMaker",
              num_nonnulls(trigger_authority_binding_id, decision_authority_binding_id,
                           consume_authority_binding_id) AS bindings
         FROM workflow_approval_requests WHERE id = $1`,
      [id]
    )
    return row
  }

  /** Everything the requests of this suite may write, to prove that a refused one wrote nothing. */
  const written = async () => ({
    runs: await rowsOf('SELECT * FROM workflow_runs ORDER BY run_id'),
    approvals: await rowsOf('SELECT * FROM workflow_approval_requests ORDER BY id'),
    bindings: await rowsOf('SELECT id FROM workflow_authority_bindings ORDER BY id'),
  })

  // ── trigger ──────────────────────────────────────────────────────────────

  const NO_ACCESS = { status: 403, error: 'Not authorized to trigger this recipe' }

  it('triggers exactly the recipes of the union, and the runs belong to no team', async () => {
    const user = await unionUser(false)
    const session = await issueV2Session(user)
    const access = await unionOf(user)
    const found: Record<string, unknown> = {}
    const expected: Record<string, unknown> = {}
    for (const name of RECIPES) {
      const { status, body } = await trigger(session, name)
      found[name] = { status, error: body.error, runs: await runsOf(name) }
      const run = { actor: user.userId, team: null, usageTeam: null, binding: null }
      expected[name] = isWorkflowAccessAllowed(access(name))
        ? { status: 201, error: undefined, runs: [run] }
        : { ...NO_ACCESS, runs: [] }
    }
    expect(found).toEqual(expected)
    expect(RECIPES.filter(name => isWorkflowAccessAllowed(access(name)))).toEqual([
      UNION_RECIPES.direct,
      UNION_RECIPES.teamA,
      UNION_RECIPES.teamB,
      UNION_RECIPES.bothTeams,
    ])
  })

  it('asks the approver of the union, whose team is the one of the run', async () => {
    const user = await unionUser(true)
    const session = await issueV2Session(user)
    await dbPool.query('DELETE FROM workflow_runs')
    for (const name of RECIPES) {
      for (const teamId of [user.teamC, user.teamB, user.teamA]) {
        const granted = await rowsOf(
          'SELECT 1 FROM team_workflow_triggers WHERE recipe_name = $1 AND team_id = $2',
          [name, teamId]
        )
        if (granted.length > 0) await allow(name, teamId)
      }
    }
    const access = await unionOf(user)
    const asked: Record<string, unknown> = {}
    for (const name of RECIPES) {
      const { status, body } = await trigger(session, name)
      const approver = defaultApprover(user.userId, access(name))
      if (!approver) {
        expect({ status, error: body.error }, name).toEqual(NO_ACCESS)
        continue
      }
      const targetUser = 'userId' in approver ? approver.userId : null
      const targetTeam = 'teamId' in approver ? approver.teamId : null
      const id = String(body.approvalRequestId)
      expect(status, name).toBe(202)
      expect(await approvalOf(id)).toMatchObject({ targetUser, targetTeam, bindings: 0 })
      expect((await decide(session, id, 'approve')).status).toBe(200)
      expect(await runsOf(name)).toEqual([
        { actor: user.userId, team: targetTeam, usageTeam: targetTeam, binding: null },
      ])
      asked[name] = targetTeam ?? 'the user'
    }
    expect(asked).toEqual({
      [UNION_RECIPES.direct]: 'the user',
      [UNION_RECIPES.teamA]: user.teamA,
      [UNION_RECIPES.teamB]: user.teamB,
      [UNION_RECIPES.bothTeams]: user.teamA,
    })
  })

  // ── decide ───────────────────────────────────────────────────────────────

  describe('decides', () => {
    /** An approval of a trigger, pending of `teamId`, that an mcp-host asks for. */
    const askTeam = (name: string, teamId: string, requesterUserId?: string) =>
      ask(
        name,
        { teamId },
        {
          payload: {
            message: 'Approve this trigger',
            metadata: {
              workflowTrigger: {
                namespace: NS,
                name,
                caller: HOST,
                ...(requesterUserId ? { requesterUserId } : {}),
              },
            },
          },
          workflowTriggerRunIntent: {
            inputs: {},
            intermediateParameters: null,
            outputOverrides: null,
          },
        }
      )

    async function teamRecipe(teamId: string): Promise<string> {
      const name = putRecipe(`decide-${randomUUID().slice(0, 8)}`, true)
      await setTeamWorkflowGrants(NS, name, [teamId], operator)
      await allow(name, teamId)
      return name
    }

    async function userRecipe(user: User): Promise<string> {
      const name = putRecipe(`decide-${randomUUID().slice(0, 8)}`, true)
      await setWorkflowGrants(NS, name, [user.userId], operator)
      return name
    }

    const askUser = async (name: string, user: User) =>
      String((await trigger(await issueV1Session(user, null), name)).body.approvalRequestId)

    it('what is asked of the user and of their active teams, and nothing else', async () => {
      const user = await seedTeamUnionUser(db(), operator)
      const other = await newUser()
      const session = await issueV2Session(user)
      const found: Record<string, unknown> = {}
      for (const [asked, id] of [
        ['the user', await askUser(await userRecipe(user), user)],
        ['team A', await askTeam(await teamRecipe(user.teamA), user.teamA)],
        ['team B', await askTeam(await teamRecipe(user.teamB), user.teamB)],
        ['the team they left', await askTeam(await teamRecipe(user.teamC), user.teamC)],
        ['another user', await askUser(await userRecipe(other), other)],
      ] as const) {
        const { status, body } = await decide(session, id, 'approve')
        found[asked] = [status, body.error, (await approvalOf(id))!.status]
      }
      expect(found).toEqual({
        'the user': [200, undefined, 'consumed'],
        'team A': [200, undefined, 'consumed'],
        'team B': [200, undefined, 'consumed'],
        'the team they left': [403, 'Forbidden', 'pending'],
        'another user': [403, 'Forbidden', 'pending'],
      })
    })

    /** Starts a run of `name` whose step waits for an approval, as the workflow runtime does. */
    async function runningStep(
      name: string,
      actor: User
    ): Promise<(teamId: string) => Promise<string>> {
      putRecipe(name, false)
      const { body } = await trigger(await issueV1Session(actor, null), name)
      const runId = String(body.id)
      await processor.processPending(runId)
      const [run] = await rowsOf(
        'SELECT phase, child_recipe_name AS child FROM workflow_runs WHERE run_id = $1',
        [runId]
      )
      expect(run!.phase).toBe('Running')
      const child = String(run!.child)
      const started = {
        sourceEventId: `workflow-run:${runId}:start`,
        occurredAt: new Date().toISOString(),
        eventType: 'run_start' as const,
        payload: { phase: 'Running' },
      }
      const binding = await new WorkflowRunBindingResolver(db()).resolve(WORKFLOW_RECIPES, {
        ...started,
        runId,
      })
      await new AgentRunEventService({ transaction: withTransaction }).append(
        WORKFLOW_RECIPES,
        binding!,
        started
      )

      return async teamId => {
        const [proof, stepId] = [randomUUID(), `step-${randomUUID().slice(0, 8)}`]
        const recipe = (await gateway.getResource('workflowrecipes', child, NS)) as object
        const approvalBindingSha256 = createHash('sha256').update(proof).digest('hex')
        await processor.syncFromRecipeExecution({
          ...recipe,
          status: { steps: [{ id: stepId, phase: 'running', approvalBindingSha256 }] },
        } as never)
        const id = await ask(
          name,
          { teamId },
          {
            payload: { message: 'Approve this step' },
            correlation: { taskId: `${runId}:${child}:${new Date().toISOString()}`, stepId },
            workflowRunBindingProof: proof,
          },
          name
        )
        const [bound] = await rowsOf(
          'SELECT bound_workflow_run_id::text AS run FROM workflow_approval_requests WHERE id = $1',
          [id]
        )
        expect(bound).toEqual({ run: runId })
        return id
      }
    }

    interface Scene {
      /** Creates one pending approval. */
      ask: () => Promise<string>
      /** Happens once the approvals exist. */
      withdraw?: () => Promise<unknown>
    }
    type Outcome = [status: number, error?: string]

    it.each<[string, (user: TeamUnionUser) => Promise<Scene>, { approve: Outcome; deny: Outcome }]>(
      [
        [
          'a trigger asked of a team',
          async user => {
            const name = await teamRecipe(user.teamB)
            return { ask: () => askTeam(name, user.teamB) }
          },
          { approve: [200], deny: [200] },
        ],
        [
          'a trigger of a team that lost the grant',
          async user => {
            const name = await teamRecipe(user.teamB)
            return {
              ask: () => askTeam(name, user.teamB),
              withdraw: () => setTeamWorkflowGrants(NS, name, [], operator),
            }
          },
          { approve: [403, 'approval_trigger_grant_missing'], deny: [200] },
        ],
        [
          'their own trigger without the direct grant any more',
          async user => {
            const name = await userRecipe(user)
            return {
              ask: () => askUser(name, user),
              withdraw: () => setWorkflowGrants(NS, name, [], operator),
            }
          },
          {
            approve: [403, 'Target no longer in allowlist'],
            deny: [403, 'Target no longer in allowlist'],
          },
        ],
        [
          'a trigger of a team that names another requester',
          async user => {
            const name = await teamRecipe(user.teamB)
            const requester = await newUser(user.teamB)
            return { ask: () => askTeam(name, user.teamB, requester.userId) }
          },
          {
            approve: [409, 'approval_requester_mismatch'],
            deny: [409, 'approval_requester_mismatch'],
          },
        ],
        [
          'a step of a running run',
          async user => {
            const name = await teamRecipe(user.teamB)
            const askStep = await runningStep(name, await newUser(user.teamB))
            return { ask: () => askStep(user.teamB) }
          },
          { approve: [200], deny: [200] },
        ],
      ]
    )('%s as any V1 session of the user does', async (_label, scene, outcomes) => {
      const user = await seedTeamUnionUser(db(), operator)
      const sessions = [
        await issueV1Session(user, user.teamA),
        await issueV1Session(user, user.teamB),
        await issueV1Session(user, null),
        await issueV2Session(user),
      ]
      for (const decision of ['approve', 'deny'] as const) {
        const { ask: askOne, withdraw } = await scene(user)
        const approvals: string[] = []
        for (const _ of sessions) approvals.push(await askOne())
        await withdraw?.()
        const answers: unknown[] = []
        for (const [i, session] of sessions.entries()) {
          const id = approvals[i]!
          const { status, body } = await decide(session, id, decision)
          const { run, ...rest } = body as { run?: Record<string, unknown> }
          answers.push({
            status,
            body: rest,
            // Its id, its approval and its date are its own.
            run: run && { ...run, id: '', approvalRequestId: '', triggeredAt: '' },
            approval: await approvalOf(id),
            runs: await rowsOf(
              `SELECT actor_type, actor_id, team_id, usage_team_id, phase, trigger_source,
                      initiating_authority_binding_id
                 FROM workflow_runs WHERE approval_request_id = $1`,
              [id]
            ),
          })
        }
        const [status, error] = outcomes[decision]
        expect(answers[0]).toMatchObject({ status, body: error ? { error } : { ok: true } })
        expect(answers).toEqual(sessions.map(() => answers[0]))
      }
    })
  })

  // ── a delegation ─────────────────────────────────────────────────────────

  describe('with an action delegation', () => {
    type Action = {
      operationId: ActionOperationId
      resource: { type: CanonicalResourceIdentity['type']; logicalId: string }
      target: CanonicalActionTarget
    }

    /** A delegation from its route, that the check of the routes that take one accepts. */
    async function delegationFor(session: string, action: Action): Promise<string> {
      actions.issuing = true
      const issued = await external('post', '/rpc/delegations', session, {
        body: { version: 2, ...action },
      }).finally(() => {
        actions.issuing = false
      })
      expect(issued.status, JSON.stringify(issued.body)).toBe(200)
      const token = String(issued.body.delegationToken)

      const authentication = await authenticateExternalUserSession(session, {
        purpose: 'protected',
      })
      if (authentication.status !== 'authenticated') throw new Error('the session was refused')
      const authority = await requireWorkflowActionAuthority({
        req: {
          rawHeaders: [WORKFLOW_ACTION_DELEGATION_HEADER, token],
        } as unknown as ExternalAuthedRequest,
        caller: {
          kind: 'user-session',
          claims: authentication.claims,
          session: authentication.authorityContext,
        },
        operationId: action.operationId,
        resourceType: action.resource.type,
        resourceLogicalId: action.resource.logicalId,
        target: action.target,
        gateway,
      })
      expect(authority?.binding.operationId).toBe(action.operationId)
      return token
    }

    const REFUSED = { status: 400, body: { error: 'invalid_action_delegation' } }

    it('is refused without any effect, even if the delegation is valid', async () => {
      const user = await seedTeamUnionUser(db(), operator)
      const session = await issueV2Session(user)
      const v1Session = await issueV1Session(user, user.teamA)
      const name = putRecipe(`delegated-${randomUUID().slice(0, 8)}`, false)
      await setWorkflowGrants(NS, name, [user.userId], operator)
      const runId = String((await trigger(session, name)).body.id)
      await processor.processPending(runId)
      const gated = putRecipe(`delegated-${randomUUID().slice(0, 8)}`, true)
      await setWorkflowGrants(NS, gated, [user.userId], operator)
      const approvalId = String((await trigger(session, gated)).body.approvalRequestId)

      const recipe = { type: 'workflow_recipe', logicalId: `${NS}/${name}` } as const
      const recipeTarget = { recipeNamespace: NS, recipeName: name }
      const read: Action = { operationId: 'workflow.read', resource: recipe, target: recipeTarget }
      const base = `/workflows/${NS}/${name}`
      const routes: Array<[string, 'get' | 'post', Action, object?]> = [
        [base, 'get', read],
        [`${base}/health`, 'get', read],
        [`${base}/runs`, 'get', read],
        [
          `${base}/runs/${runId}/artifacts`,
          'get',
          {
            operationId: 'workflow.artifact.list',
            resource: { type: 'workflow_run', logicalId: runId },
            target: { runId },
          },
        ],
        [
          `${base}/runs/${runId}/artifacts/out.txt/download`,
          'get',
          {
            operationId: 'workflow.artifact.read',
            resource: { type: 'workflow_artifact', logicalId: `${runId}/out.txt` },
            target: { runId, artifactName: 'out.txt' },
          },
        ],
        [
          `${base}/trigger`,
          'post',
          { operationId: 'workflow.trigger', resource: recipe, target: recipeTarget },
          {},
        ],
        ...(['approve', 'deny'] as const).map((decision): [string, 'post', Action, object] => [
          `/workflow-approvals/${approvalId}/decide`,
          'post',
          {
            operationId: 'workflow.approval.decide',
            resource: { type: 'workflow_approval', logicalId: approvalId },
            target: { approvalId, decision },
          },
          { decision },
        ]),
      ]
      for (const [path, method, action, body] of routes) {
        const delegation = await delegationFor(session, action)
        // The counter sees the authorizer: issuing and checking the delegation used it.
        expect(actions.authorizations).toBeGreaterThan(0)
        actions.authorizations = 0
        const before = await written()
        for (const presented of [delegation, '', [delegation, delegation], 'not a delegation']) {
          for (const asking of [session, v1Session]) {
            const answer = await external(method, path, asking, { body, delegation: presented })
            expect(answer, `${method} ${path} ${String(presented).slice(0, 20)}`).toEqual(REFUSED)
          }
        }
        expect(actions.authorizations).toBe(0)
        expect(await written()).toEqual(before)
      }
    }, 60_000)

    it('gets first the refusals that a read of a recipe or a decision checks before', async () => {
      const user = await seedTeamUnionUser(db(), operator)
      const session = await issueV2Session(user)
      const name = putRecipe(`refused-${randomUUID().slice(0, 8)}`, true)
      const path = `/workflows/${NS}/${name}`
      const statusOf = async (answer: Promise<Answer>) => (await answer).status
      const read = (suffix: string) =>
        statusOf(external('get', `${path}${suffix}`, session, { delegation: 'any' }))
      expect([await read(''), await read('/health'), await read('/runs')]).toEqual([403, 403, 403])
      const run = randomUUID()
      expect([
        await read(`/runs/${run}/artifacts`),
        await read(`/runs/${run}/artifacts/out.txt/download`),
        await statusOf(trigger(session, name, 'any')),
      ]).toEqual([400, 400, 400])

      expect(await statusOf(decide(session, randomUUID(), 'deny', 'any'))).toBe(404)
      await setWorkflowGrants(NS, name, [user.userId], operator)
      const id = String((await trigger(session, name)).body.approvalRequestId)
      expect((await decide(session, id, 'deny')).status).toBe(200)
      expect(await statusOf(decide(session, id, 'deny', 'any'))).toBe(409)
    })

    it('is ignored by the lists that never read it', async () => {
      const session = await issueV2Session(await seedTeamUnionUser(db(), operator))
      for (const path of ['/workflows', '/workflow-approvals/pending']) {
        const { status } = await external('get', path, session, { delegation: 'any' })
        expect(status, path).toBe(200)
      }
    })
  })
})
