/**
 * The team of a workflow run started from a V1 user session whose team holds the trigger grant.
 * Without an approval the run carries no team; approved by the team, it carries the team that
 * approved it. The session is issued by `issueExternalUserSession` and authenticated by
 * `authenticateExternalUserSession`; the approval is decided through `recordDecision`.
 * A trigger that carries an authority keeps the team of its selected path:
 * `workflowTriggerSelectedPath.realPostgres.integration.test.ts`.
 *
 *   CONTROL_API_REAL_PG_ADMIN_URL=postgres://<user>:<pass>@<host>:5432 npm test -- \
 *     test/workflowTriggerV1Team.realPostgres.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { config } from '../src/config.js'
import { initDb, pool } from '../src/db.js'
import { K8sGateway } from '../src/k8s.js'
import { resolveEffectiveUserAccessPolicy } from '../src/services/access/userAccessRuntimePolicy.js'
import { authenticateExternalUserSession } from '../src/services/auth/externalSessionAuthentication.js'
import { issueExternalUserSession } from '../src/services/auth/externalSessionIssuance.js'
import { recordDecision } from '../src/services/userApprovalRequestService.js'
import type { WorkflowRouteCaller } from '../src/services/workflows/types.js'
import { triggerWorkflow } from '../src/services/workflows/workflowTriggerService.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { TemporaryKubernetesApi } from './helpers/temporaryKubernetesApi.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip
// Cluster-wide runtime roles are left in place: other test databases on the shared test server
// may still own objects through them.

function databaseUrl(baseUrl: string, database: string): string {
  const value = new URL(baseUrl)
  value.pathname = `/${database}`
  return value.toString()
}

function quoteIdentifier(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

describeRealPostgres('team of a run triggered from a V1 session (real Postgres)', () => {
  const database = `control_api_v1_run_team_${randomBytes(6).toString('hex')}`
  const userId = randomUUID()
  const email = `${userId}@example.test`
  const teamId = randomUUID()
  const teamOnlyRecipe = `v1-team-only-${randomBytes(4).toString('hex')}`
  const directOnlyRecipe = `v1-direct-only-${randomBytes(4).toString('hex')}`
  const approvalRecipe = `v1-team-approval-${randomBytes(4).toString('hex')}`
  const contextName = `v1-run-team-${randomBytes(4).toString('hex')}`
  const kubernetesApi = new TemporaryKubernetesApi()
  let adminPool: Pool
  let databasePool: Pool
  let gateway: K8sGateway
  let connectSpy: ReturnType<typeof vi.spyOn>
  let querySpy: ReturnType<typeof vi.spyOn>

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE ${quoteIdentifier(database)}`)
    databasePool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    await initDb({ connect: () => databasePool.connect() })
    connectSpy = vi
      .spyOn(pool, 'connect')
      .mockImplementation((() => databasePool.connect()) as typeof pool.connect)
    querySpy = vi
      .spyOn(pool, 'query')
      .mockImplementation(((...args: Parameters<typeof pool.query>) =>
        (databasePool.query as typeof pool.query)(...args)) as typeof pool.query)

    await databasePool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'V1 Run User')`, [
      userId,
      email,
    ])
    await databasePool.query(`INSERT INTO teams(id, name) VALUES ($1, 'V1 Run Team')`, [teamId])
    await databasePool.query(
      `INSERT INTO team_members(team_id, user_id, role, status) VALUES ($1, $2, 'member', 'active')`,
      [teamId, userId]
    )
    await databasePool.query(
      `INSERT INTO team_workflow_triggers(team_id, recipe_namespace, recipe_name)
       VALUES ($1, $2, $3), ($1, $2, $4)`,
      [teamId, config.sandboxNamespace, teamOnlyRecipe, approvalRecipe]
    )
    await databasePool.query(
      `INSERT INTO workflow_recipe_allowed_teams(team_id, recipe_namespace, recipe_name)
       VALUES ($1, $2, $3)`,
      [teamId, config.sandboxNamespace, approvalRecipe]
    )
    await databasePool.query(
      `INSERT INTO user_workflow_triggers(user_id, recipe_namespace, recipe_name)
       VALUES ($1, $2, $3)`,
      [userId, config.sandboxNamespace, directOnlyRecipe]
    )
    await databasePool.query(
      `INSERT INTO llm_allowed_models(provider, model, vendor, enabled)
       VALUES ('openai', 'v1-run-team-test', 'test', TRUE)`
    )

    await kubernetesApi.start()
    kubernetesApi.put('contexts', config.contextsNamespace, {
      apiVersion: 'clerum.io/v1alpha1',
      kind: 'Context',
      metadata: {
        name: contextName,
        namespace: config.contextsNamespace,
        uid: randomUUID(),
        resourceVersion: '1',
        generation: 1,
      },
      spec: { enabled: true, mcpServers: [], sharedFileSystems: [] },
    })
    for (const name of [teamOnlyRecipe, directOnlyRecipe, approvalRecipe]) {
      kubernetesApi.put('workflowrecipes', config.sandboxNamespace, {
        apiVersion: 'clerum.io/v1alpha1',
        kind: 'WorkflowRecipe',
        metadata: {
          name,
          namespace: config.sandboxNamespace,
          uid: randomUUID(),
          resourceVersion: '1',
          generation: 1,
        },
        spec: {
          enabled: true,
          contextRef: contextName,
          model: { provider: 'openai', name: 'v1-run-team-test' },
          triggers: {
            onDemand: { allowedActors: ['user'], requiresApproval: name === approvalRecipe },
          },
        },
      })
    }
    const priorKubeconfig = process.env.KUBECONFIG
    process.env.KUBECONFIG = kubernetesApi.kubeconfig()
    try {
      gateway = new K8sGateway()
    } finally {
      if (priorKubeconfig === undefined) delete process.env.KUBECONFIG
      else process.env.KUBECONFIG = priorKubeconfig
    }
  })

  afterAll(async () => {
    try {
      querySpy?.mockRestore()
      connectSpy?.mockRestore()
      try {
        await kubernetesApi.close()
      } finally {
        if (databasePool) await endPoolAndWaitForClients(databasePool)
      }
      if (adminPool) {
        await adminPool.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
            WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [database]
        )
        await adminPool.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(database)}`)
      }
    } finally {
      await adminPool?.end()
    }
  })

  async function v1Caller(): Promise<WorkflowRouteCaller> {
    const policy = {
      ...(await resolveEffectiveUserAccessPolicy()),
      issueV1: true,
      acceptV1: true,
    }
    const issued = await issueExternalUserSession(
      {
        contract: 'v1',
        userId,
        email,
        teamId,
        role: 'member',
        authenticationMethods: ['pwd'],
      },
      { policy }
    )
    const authentication = await authenticateExternalUserSession(issued.token, {
      purpose: 'protected',
      policy,
    })
    if (authentication.status !== 'authenticated') {
      throw new Error(`V1 session did not authenticate: ${JSON.stringify(authentication)}`)
    }
    expect(authentication.contract).toBe('v1')
    expect(authentication.claims.teamId).toBe(teamId)
    return {
      kind: 'user-session',
      claims: authentication.claims,
      session: authentication.authorityContext,
    }
  }

  async function trigger(recipeName: string) {
    return triggerWorkflow({
      gateway,
      caller: await v1Caller(),
      recipeNamespace: config.sandboxNamespace,
      recipeName,
      body: {},
      idempotencyKey: `v1-run-team-${randomUUID()}`,
    })
  }

  async function persistedRuns(where: 'run_id' | 'approval_request_id', id: string) {
    const runs = await databasePool.query(
      `SELECT actor_type AS "actorType", actor_id AS "actorId",
                team_id::text AS "teamId", usage_team_id AS "usageTeamId"
           FROM workflow_runs WHERE ${where} = $1`,
      [id]
    )
    return runs.rows
  }

  it.each([
    ['the grant of the session team', teamOnlyRecipe],
    ['a direct grant', directOnlyRecipe],
  ])('without an approval, through %s: the run carries no team', async (_label, recipeName) => {
    const result = await trigger(recipeName)
    if (result.kind !== 'run') throw new Error(`expected a run, got ${result.kind}`)
    expect(await persistedRuns('run_id', result.row.run_id)).toEqual([
      { actorType: 'user', actorId: userId, teamId: null, usageTeamId: null },
    ])
  })

  it('approved by the team: the run carries the team that approved it', async () => {
    const result = await trigger(approvalRecipe)
    if (result.kind !== 'approval') throw new Error(`expected an approval, got ${result.kind}`)
    const decision = await recordDecision(result.approvalRequestId, 'approve', {
      userId,
      teamId,
    })
    expect(decision).toMatchObject({ ok: true })
    expect(await persistedRuns('approval_request_id', result.approvalRequestId)).toEqual([
      { actorType: 'user', actorId: userId, teamId, usageTeamId: teamId },
    ])
  })
})
