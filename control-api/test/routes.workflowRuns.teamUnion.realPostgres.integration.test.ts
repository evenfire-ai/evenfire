/**
 * Who reads a run, against a real Postgres and a real gateway, for runs made by whoever makes them:
 * the schedule worker, a trigger approved by a team, and a request of an mcp-host approved by a
 * team or by a user. The child recipe of a run and its end come from the run processor of
 * workflow-recipes, and its archived form from the archive sweep. Lists, health and artifacts are
 * read through their routes; the latest run and the archive have no route of their own.
 *
 *   CONTROL_API_REAL_PG_ADMIN_URL=postgres://<user>:<pass>@<host>:5432 npm test -- \
 *     test/routes.workflowRuns.teamUnion.realPostgres.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Express } from 'express'
import * as k8s from '@kubernetes/client-node'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { extractOutputArtifactsForStatus } from '@clerum/workflow-runtime-core'
import { createDbRunProcessor } from '../../workflow-recipes/src/reconciler/dbRunProcessor.js'
import { createDbRunChildRecipe } from '../../workflow-recipes/src/workflow/dbRunChildRecipeCreator.js'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import type { DbClient } from '../src/db.js'
import { initDb } from '../src/db.js'
import type { K8sGateway } from '../src/k8s.js'
import { authenticateExternalUserSession } from '../src/services/auth/externalSessionAuthentication.js'
import { addMemberToTeam } from '../src/services/directory/membership.js'
import { createTeam } from '../src/services/directory/teams.js'
import {
  setTeamWorkflowGrants,
  setWorkflowGrants,
} from '../src/services/directory/workflowGrants.js'
import { recordDecision } from '../src/services/userApprovalRequestService.js'
import { archiveTerminalRuns } from '../src/services/workflowRunsArchiveService.js'
import { processMaturedSchedules } from '../src/services/workflowScheduleWorkerService.js'
import { listEffectiveWorkflowTargets } from '../src/services/workflows/effectiveWorkflowTargetsService.js'
import { allowWorkflowRecipeApprovalTeam } from '../src/services/workflows/workflowGrantManagementService.js'
import {
  getLatestRun,
  getWorkflowHealth,
  listAuditRunsByRecipe,
  listCanonicalRuns,
} from '../src/services/workflows/workflowRunReadService.js'
import { WORKFLOW_RECIPES_INTERNAL_BASE_URL } from '../src/services/workflows/wrcClient.js'
import { issueMcpHostAccessJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import { seedActiveMember, seedControlAdmin } from './fixtures/contextAllowlist.js'
import { issueV1Session, issueV2Session } from './fixtures/teamUnionUser.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { TemporaryKubernetesApi } from './helpers/temporaryKubernetesApi.js'
import { gatewayTo } from './helpers/temporaryKubernetesGateway.js'

const testDb = vi.hoisted(() => ({ pool: undefined as import('pg').Pool | undefined }))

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

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

const NS = config.sandboxNamespace
const HOST = 'run-visibility-host'

interface User {
  userId: string
  email: string
}

describeRealPostgres('Runs of every team of the user (real Postgres)', () => {
  const database = `control_api_run_union_${randomUUID().replace(/-/g, '')}`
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
       VALUES ('openai', 'run-visibility', 'test', TRUE)`
    )
    await kube.start()
    gateway = gatewayTo(kube)
    app = createApp(gateway)

    const kc = new k8s.KubeConfig()
    kc.loadFromFile(kube.kubeconfig())
    const customApi = kc.makeApiClient(k8s.CustomObjectsApi)
    processor = createDbRunProcessor({
      instanceId: `run-visibility-${randomUUID()}`,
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

  // ── state ────────────────────────────────────────────────────────────────

  async function memberOf(...teams: string[]): Promise<User> {
    const userId = await seedActiveMember(db(), {})
    for (const teamId of teams) await addMemberToTeam(teamId, userId, operator)
    const { rows } = await dbPool.query('SELECT email FROM users WHERE id = $1', [userId])
    return { userId, email: (rows[0] as { email: string }).email }
  }
  const team = async () => String((await createTeam(`team-${randomUUID()}`)).id)

  async function recipeGrantedTo(
    teamIds: string[],
    approver?: string,
    requiresApproval = true
  ): Promise<string> {
    const name = `recipe-${randomUUID().slice(0, 8)}`
    kube.put('workflowrecipes', NS, {
      apiVersion: 'clerum.io/v1alpha1',
      kind: 'WorkflowRecipe',
      metadata: { name, namespace: NS, uid: randomUUID(), resourceVersion: '1', generation: 1 },
      spec: {
        enabled: true,
        model: { provider: 'openai', name: 'run-visibility' },
        triggers: {
          onDemand: { allowedActors: ['user', 'autonomous'], requiresApproval },
        },
      },
    })
    if (teamIds.length > 0) await setTeamWorkflowGrants(NS, name, teamIds, operator)
    if (approver) {
      await allowWorkflowRecipeApprovalTeam({
        gateway,
        recipeNamespace: NS,
        recipeName: name,
        actorUserId: operator,
        teamId: approver,
      })
    }
    return name
  }

  // ── runs, by whoever makes them ──────────────────────────────────────────

  /** The only run of the recipe, once the processor has given it its child recipe. */
  async function started(name: string): Promise<string> {
    const { rows } = await dbPool.query(
      'SELECT run_id::text AS id FROM workflow_runs WHERE recipe_name = $1',
      [name]
    )
    expect(rows).toHaveLength(1)
    const { id } = rows[0] as { id: string }
    await processor.processPending(id)
    return id
  }

  const runOf = async (id: string) =>
    (
      await dbPool.query(
        `SELECT actor_type AS "actorType", actor_id::text AS actor, team_id::text AS team,
                child_recipe_name AS child
           FROM workflow_runs WHERE run_id = $1`,
        [id]
      )
    ).rows[0] as { actorType: string; actor: string; team: string | null; child: string }

  async function scheduledRun(name: string, teamId: string): Promise<string> {
    // The columns that the schedule reconciler of workflow-recipes writes, already due.
    await dbPool.query(
      `INSERT INTO workflow_schedules
         (recipe_namespace, recipe_name, team_id, cron_expression, timezone, next_fire_at, enabled,
          allowed_actors, max_duration_seconds, ttl_seconds_after_finished, concurrency_policy,
          created_at, updated_at)
       VALUES ($1, $2, $3, '*/5 * * * *', 'UTC', now() - interval '1 minute', TRUE,
               '["user","scheduled"]'::jsonb, NULL, 2592000, 'Allow', now(), now())`,
      [NS, name, teamId]
    )
    await processMaturedSchedules()
    const id = await started(name)
    expect(await runOf(id)).toMatchObject({ actorType: 'scheduled', team: teamId })
    return id
  }

  async function approve(approvalRequestId: unknown, by: User, teamId?: string) {
    expect(
      await recordDecision(String(approvalRequestId), 'approve', { userId: by.userId, teamId })
    ).toMatchObject({ ok: true })
  }

  async function userRun(name: string, actor: User, approver: User, teamId: string) {
    const response = await request(app)
      .post(`/api/v1/external/workflows/${NS}/${name}/trigger`)
      .set(edge(await issueV1Session(actor, null)))
      .set('idempotency-key', randomUUID())
      .send({})
    expect(response.status).toBe(202)
    await approve(response.body.approvalRequestId, approver, teamId)
    const id = await started(name)
    expect(await runOf(id)).toMatchObject({ actorType: 'user', actor: actor.userId, team: teamId })
    return id
  }

  async function autonomousRun(
    name: string,
    target: { userId: string } | { teamId: string },
    approver: User
  ) {
    const response = await request(app)
      .post('/api/v1/workflow-approvals/request')
      .set(
        'Authorization',
        `Bearer ${issueMcpHostAccessJwt('mcp-host', 'standalone', [HOST]).token}`
      )
      .set('Idempotency-Key', randomUUID())
      .send({
        recipeNamespace: NS,
        recipeName: name,
        target,
        payload: {
          message: 'Approve this trigger',
          metadata: { workflowTrigger: { namespace: NS, name, caller: HOST } },
        },
        workflowTriggerRunIntent: {
          inputs: {},
          intermediateParameters: null,
          outputOverrides: null,
        },
      })
    expect(response.status).toBe(200)
    const teamId = 'teamId' in target ? target.teamId : undefined
    await approve(response.body.approvalRequestId, approver, teamId)
    const id = await started(name)
    expect(await runOf(id)).toMatchObject({ actorType: 'autonomous', team: teamId ?? null })
    return id
  }

  /** Ends the run long ago, as its child recipe reports it, and archives it. */
  async function archive(id: string): Promise<void> {
    const { child } = await runOf(id)
    const recipe = (await gateway.getResource('workflowrecipes', child, NS)) as Record<
      string,
      never
    >
    await processor.syncFromRecipeExecution({
      ...recipe,
      status: { workflowExecution: { phase: 'failed', completedAt: '2020-01-01T00:00:00Z' } },
    } as never)
    expect(await archiveTerminalRuns(gateway)).toBe(1)
  }

  // ── readers ──────────────────────────────────────────────────────────────

  const edge = (session: string) => ({
    authorization: `Bearer ${config.internalServiceTokens['external-rest-api']}`,
    'x-service-token': 'external-rest-api',
    'x-user-session-token': session,
  })

  /** What every reader answers about the only run `id` of the recipe. */
  async function read(name: string, id: string, session: string) {
    const get = (path: string) =>
      request(app).get(`/api/v1/external/workflows/${NS}/${name}${path}`).set(edge(session))
    const [runs, health, list, download] = [
      await get('/runs'),
      await get('/health'),
      await get(`/runs/${id}/artifacts`),
      await get(`/runs/${id}/artifacts/out.txt/download`),
    ]
    const authenticated = await authenticateExternalUserSession(session, { purpose: 'protected' })
    if (authenticated.status !== 'authenticated') throw new Error('the session was refused')
    const caller = {
      kind: 'user-session' as const,
      claims: authenticated.claims,
      session: authenticated.authorityContext,
    }
    return {
      runs:
        runs.status === 200 ? runs.body.items.map((run: { id: string }) => run.id) : runs.status,
      health: health.status === 200 ? (health.body.lastRun?.id ?? null) : health.status,
      service: {
        list: (await listCanonicalRuns(NS, name, 10, caller)).map(run => run.id),
        health: (await getWorkflowHealth(NS, name, caller)).lastRun?.id ?? null,
        latest: (await getLatestRun(NS, name, caller))?.id ?? null,
        archived: (await listAuditRunsByRecipe(NS, name, 10, caller)).map(run => run.id),
      },
      artifacts: { status: list.status, error: list.body.error },
      // The child recipe has no artifact: a read that passes every check ends looking for it.
      download: { status: download.status, error: download.body.error },
    }
  }

  const inService = (id: string | null, archived = false) => ({
    list: id ? [id] : [],
    health: id,
    latest: id,
    archived: id && archived ? [id] : [],
  })
  const NOT_FOUND = (name: string, id: string) => ({
    status: 404,
    error: `Run ${id} not found for ${NS}/${name}`,
  })
  const readable = (id: string) => ({
    artifacts: { status: 200, error: undefined },
    download: { status: 404, error: `Artifact "out.txt" not found for run ${id}` },
  })
  const unreadable = (name: string, id: string) => ({
    artifacts: NOT_FOUND(name, id),
    download: NOT_FOUND(name, id),
  })
  const listed = (id: string) => ({ runs: [id], health: id, service: inService(id) })
  const unlisted = { runs: [], health: null, service: inService(null) }

  /** Reads the run in V1 sessions of each team and of none, and in a V2 session. */
  async function readInEverySession(name: string, id: string, reader: User, teams: string[]) {
    const answers = []
    for (const teamId of [...teams, null]) {
      answers.push(await read(name, id, await issueV1Session(reader, teamId)))
    }
    answers.push(await read(name, id, await issueV2Session(reader)))
    return answers
  }
  const everySession = <T>(teams: string[], answer: T) =>
    [...teams, 'V1 without a team', 'V2'].map(() => answer)

  // ── cases ────────────────────────────────────────────────────────────────

  it('a scheduled run is read through its team in any session, live and archived', async () => {
    const [other, owner] = [await team(), await team()]
    const reader = await memberOf(other, owner)
    const name = await recipeGrantedTo([owner])
    const id = await scheduledRun(name, owner)
    expect(await readInEverySession(name, id, reader, [other, owner])).toEqual(
      everySession([other, owner], { ...listed(id), ...readable(id) })
    )

    await archive(id)
    expect(await readInEverySession(name, id, reader, [other, owner])).toEqual(
      everySession([other, owner], {
        ...listed(id),
        service: inService(id, true),
        ...unreadable(name, id),
      })
    )
  })

  it('the recipes of a user are read without the children of their runs', async () => {
    const owner = await team()
    const reader = await memberOf(owner)
    const name = await recipeGrantedTo([owner], owner)
    const { child } = await runOf(await scheduledRun(name, owner))
    // Labelled by hand as if it had a parent: the reconciler takes it for a recipe of its own.
    const labelled = await recipeGrantedTo([owner], owner)
    const resource = (await gateway.getResource('workflowrecipes', labelled, NS)) as {
      metadata: object
    }
    kube.put('workflowrecipes', NS, {
      ...resource,
      metadata: { ...resource.metadata, labels: { 'clerum.io/parent-recipe': name } },
    })

    const namesIn = (recipes: unknown[]) =>
      (recipes as Array<{ metadata: { name: string } }>).map(recipe => recipe.metadata.name)
    expect(namesIn(await gateway.listResource('workflowrecipes', NS))).toContain(child)

    const list = vi.spyOn(gateway, 'listResource')
    try {
      const session = edge(await issueV1Session(reader, owner))
      const listed = await request(app).get('/api/v1/external/workflows').set(session)
      const targets = await listEffectiveWorkflowTargets({ gateway, userId: reader.userId })
      expect(namesIn(listed.body.items).sort()).toEqual([name, labelled].sort())
      expect(targets.items.map(item => item.name).sort()).toEqual([name, labelled].sort())

      expect(list).toHaveBeenCalledTimes(2)
      for (const { value } of list.mock.results) {
        const answered = namesIn((await value) as unknown[])
        expect(answered).toEqual(expect.arrayContaining([name, labelled]))
        expect(answered).not.toContain(child)
      }
    } finally {
      list.mockRestore()
    }
  })

  it('a run is hidden when its team lost the grant, although another team of the user has it', async () => {
    const [owner, other] = [await team(), await team()]
    const reader = await memberOf(owner, other)
    const name = await recipeGrantedTo([owner])
    const id = await scheduledRun(name, owner)
    await setTeamWorkflowGrants(NS, name, [owner, other], operator)
    await setTeamWorkflowGrants(NS, name, [other], operator)
    expect(await readInEverySession(name, id, reader, [owner, other])).toEqual(
      everySession([owner, other], { ...unlisted, ...unreadable(name, id) })
    )

    await archive(id)
    expect(await readInEverySession(name, id, reader, [owner, other])).toEqual(
      everySession([owner, other], { ...unlisted, ...unreadable(name, id) })
    )
  })

  it('an autonomous run approved by a team is read by its members in any session', async () => {
    const [approver, other] = [await team(), await team()]
    const reader = await memberOf(approver, other)
    const name = await recipeGrantedTo([approver], approver)
    const id = await autonomousRun(name, { teamId: approver }, reader)
    expect(await readInEverySession(name, id, reader, [approver, other])).toEqual(
      everySession([approver, other], { ...listed(id), ...readable(id) })
    )
  })

  it("another user's run approved by a team stays out of the lists of its members, who read its artifacts", async () => {
    const [approver, other] = [await team(), await team()]
    const actor = await memberOf(approver)
    const reader = await memberOf(approver, other)
    const name = await recipeGrantedTo([approver], approver)
    const id = await userRun(name, actor, reader, approver)
    expect(await readInEverySession(name, id, reader, [approver, other])).toEqual(
      everySession([approver, other], { ...unlisted, ...readable(id) })
    )
    expect(await readInEverySession(name, id, actor, [approver])).toEqual(
      everySession([approver], { ...listed(id), ...readable(id) })
    )
  })

  it('a run without a team is read by its owner in any session, artifacts included, and by no colleague', async () => {
    const [granting, other] = [await team(), await team()]
    const owner = await memberOf(granting, other)
    const colleague = await memberOf(granting)
    const name = await recipeGrantedTo([granting], undefined, false)
    const triggered = await request(app)
      .post(`/api/v1/external/workflows/${NS}/${name}/trigger`)
      .set(edge(await issueV2Session(owner)))
      .set('idempotency-key', randomUUID())
      .send({})
    expect(triggered.status).toBe(201)
    const id = await started(name)
    expect(await runOf(id)).toMatchObject({ actorType: 'user', actor: owner.userId, team: null })

    expect(await readInEverySession(name, id, owner, [granting, other])).toEqual(
      everySession([granting, other], { ...listed(id), ...readable(id) })
    )
    expect(await readInEverySession(name, id, colleague, [granting])).toEqual(
      everySession([granting], { ...unlisted, ...unreadable(name, id) })
    )

    const { child } = await runOf(id)
    const recipe = (await gateway.getResource('workflowrecipes', child, NS)) as object
    const artifacts = extractOutputArtifactsForStatus({
      artifact: { name: 'out.txt', path: '/output/out.txt', format: 'txt', sizeBytes: 5 },
    })
    kube.put('workflowrecipes', NS, { ...recipe, status: { artifacts } })
    const upstream = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response('hello'))
    try {
      const get = async (path: string) =>
        request(app)
          .get(`/api/v1/external/workflows/${NS}/${name}/runs/${id}/artifacts${path}`)
          .set(edge(await issueV2Session(owner)))
      expect((await get('')).body.artifacts).toMatchObject([{ name: 'out.txt', sizeBytes: 5 }])
      const download = await get('/out.txt/download')
      expect({ status: download.status, body: download.text }).toEqual({
        status: 200,
        body: 'hello',
      })
      expect(upstream.mock.calls.map(([url]) => url)).toEqual([
        `${WORKFLOW_RECIPES_INTERNAL_BASE_URL}/api/v1/workflow/${child}/artifacts/out.txt`,
      ])
    } finally {
      upstream.mockRestore()
    }
  })

  it('an autonomous run approved by a user is read by them in any session while it is live', async () => {
    const other = await team()
    const reader = await memberOf(other)
    const name = await recipeGrantedTo([])
    await setWorkflowGrants(NS, name, [reader.userId], operator)
    const id = await autonomousRun(name, { userId: reader.userId }, reader)
    expect(await readInEverySession(name, id, reader, [other])).toEqual(
      everySession([other], { ...listed(id), ...readable(id) })
    )

    // The archive keeps no approval.
    await archive(id)
    expect(await readInEverySession(name, id, reader, [other])).toEqual(
      everySession([other], { ...unlisted, ...unreadable(name, id) })
    )
  })
})
