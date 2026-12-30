/**
 * Who is asked to approve a workflow trigger, against a real Postgres and a real gateway, through
 * the routes that create the approval: the external trigger of a user, where the server picks the
 * approver, and the request of an mcp-host, which names one on behalf of a user. Sessions and
 * mcp-host tokens come from the production issuers; memberships, grants, allowlists, decisions and
 * the retirement are written by the production writers.
 *
 *   CONTROL_API_REAL_PG_ADMIN_URL=postgres://<user>:<pass>@<host>:5432 npm test -- \
 *     test/routes.workflowTriggerApprover.realPostgres.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Express } from 'express'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import type { DbClient } from '../src/db.js'
import { initDb } from '../src/db.js'
import type { K8sGateway } from '../src/k8s.js'
import { WORKFLOW_ACCESS_SQL } from '../src/services/access/workflowAccess.js'
import { addMemberToTeam, softDeleteMember } from '../src/services/directory/membership.js'
import { createTeam } from '../src/services/directory/teams.js'
import { retireDesktopUserInTransaction } from '../src/services/directory/users.js'
import {
  setTeamWorkflowGrants,
  setWorkflowGrants,
} from '../src/services/directory/workflowGrants.js'
import { recordDecision } from '../src/services/userApprovalRequestService.js'
import {
  allowWorkflowRecipeApprovalTeam,
  revokeWorkflowRecipeApprovalTeam,
} from '../src/services/workflows/workflowGrantManagementService.js'
import { issueMcpHostAccessJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import { seedActiveMember, seedControlAdmin } from './fixtures/contextAllowlist.js'
import { issueV1Session, issueV2Session } from './fixtures/teamUnionUser.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { TemporaryKubernetesApi } from './helpers/temporaryKubernetesApi.js'
import { gatewayTo } from './helpers/temporaryKubernetesGateway.js'

const testDb = vi.hoisted(() => ({
  pool: undefined as import('pg').Pool | undefined,
  queries: [] as string[],
}))

vi.mock('../src/db.js', async () => {
  const actual = await vi.importActual<typeof import('../src/db.js')>('../src/db.js')
  const current = () => {
    if (!testDb.pool) throw new Error('test pool not initialised')
    return testDb.pool
  }
  const pool = {
    query: (text: string, values?: unknown[]) => {
      testDb.queries.push(text)
      return current().query(text, values)
    },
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

interface User {
  userId: string
  email: string
}

describeRealPostgres('Approver of a workflow trigger (real Postgres)', () => {
  const database = `control_api_trigger_approver_${randomUUID().replace(/-/g, '')}`
  const kube = new TemporaryKubernetesApi()
  let adminPool: Pool
  let dbPool: Pool
  let operator: string
  let gateway: K8sGateway
  let app: Express

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    dbPool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
    testDb.pool = dbPool
    await initDb({ connect: () => dbPool.connect() })
    operator = await seedControlAdmin(db())
    await kube.start()
    gateway = gatewayTo(kube)
    app = createApp(gateway)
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

  // ── state, by the production writers ─────────────────────────────────────

  async function seedUser(): Promise<User> {
    const userId = await seedActiveMember(db(), {})
    const { rows } = await dbPool.query('SELECT email FROM users WHERE id = $1', [userId])
    return { userId, email: (rows[0] as { email: string }).email }
  }

  const team = async (name = 'team') => String((await createTeam(`${name}-${randomUUID()}`)).id)
  const join = (teamId: string, user: User) => addMemberToTeam(teamId, user.userId, operator)
  const leave = (teamId: string, user: User) => softDeleteMember(teamId, user.userId, operator)

  function recipe(onDemand: Record<string, unknown> | null = {}): string {
    const name = `recipe-${randomUUID()}`
    kube.put('workflowrecipes', NS, {
      metadata: { name, namespace: NS },
      spec: {
        triggers: onDemand
          ? {
              onDemand: {
                allowedActors: ['user', 'autonomous'],
                requiresApproval: true,
                ...onDemand,
              },
            }
          : {},
      },
    })
    return name
  }

  async function grantTeams(name: string, teamIds: string[]) {
    // The writer fails when one call both adds and removes grantees.
    await setTeamWorkflowGrants(NS, name, [], operator)
    if (teamIds.length > 0) await setTeamWorkflowGrants(NS, name, teamIds, operator)
  }
  const grantUsers = (name: string, users: User[]) =>
    setWorkflowGrants(
      NS,
      name,
      users.map(user => user.userId),
      operator
    )
  const approval = (name: string, teamId: string) => ({
    gateway,
    recipeNamespace: NS,
    recipeName: name,
    actorUserId: operator,
    teamId,
  })
  const allow = (name: string, teamId: string) =>
    allowWorkflowRecipeApprovalTeam(approval(name, teamId))
  const disallow = (name: string, teamId: string) =>
    revokeWorkflowRecipeApprovalTeam(approval(name, teamId))

  /** Teams that grant and may approve a new recipe, joined by a new user in the order given. */
  async function memberOf(count: number) {
    const user = await seedUser()
    const teams: string[] = []
    for (let i = 0; i < count; i++) {
      teams.push(await team())
      await join(teams[i]!, user)
    }
    const name = recipe()
    await grantTeams(name, teams)
    for (const teamId of teams) await allow(name, teamId)
    return { user, teams, name }
  }

  // ── what was persisted ───────────────────────────────────────────────────

  async function requestsOf(name: string) {
    const { rows } = await dbPool.query(
      `SELECT request.target_user_id::text AS "targetUser",
              request.target_team_id::text AS "targetTeam",
              intent.team_id::text AS "intentTeam",
              intent.usage_team_id AS "intentUsageTeam"
         FROM workflow_approval_requests request
         LEFT JOIN workflow_approval_trigger_run_intents intent
           ON intent.approval_request_id = request.id
        WHERE request.recipe_name = $1`,
      [name]
    )
    return rows as unknown[]
  }

  async function runsOf(name: string) {
    const { rows } = await dbPool.query(
      `SELECT actor_id::text AS actor, team_id::text AS team, usage_team_id AS "usageTeam"
         FROM workflow_runs WHERE recipe_name = $1`,
      [name]
    )
    return rows as unknown[]
  }

  const askedTeam = (teamId: string) => ({
    targetUser: null,
    targetTeam: teamId,
    intentTeam: teamId,
    intentUsageTeam: teamId,
  })
  const askedUser = (user: User) => ({
    targetUser: user.userId,
    targetTeam: null,
    intentTeam: null,
    intentUsageTeam: null,
  })

  async function triggerWith(session: string, name: string, key: string = randomUUID()) {
    const response = await request(app)
      .post(`/api/v1/external/workflows/${NS}/${name}/trigger`)
      .set({
        authorization: `Bearer ${config.internalServiceTokens['external-rest-api']}`,
        'x-service-token': 'external-rest-api',
        'x-user-session-token': session,
        'idempotency-key': key,
      })
      .send({})
    return { status: response.status, body: response.body as Record<string, unknown> }
  }

  // A V2 session names no team: the one a case asks for only matters in V1.
  const SESSIONS = [
    { contract: 'V1', issue: issueV1Session },
    { contract: 'V2', issue: (user: User) => issueV2Session(user) },
  ]

  describe.each(SESSIONS)('of a user who triggers from a $contract session', ({ issue }) => {
    const trigger = async (user: User, sessionTeam: string | null, name: string, key?: string) =>
      triggerWith(await issue(user, sessionTeam), name, key)
    const NO_APPROVER = { status: 403, body: { error: 'approval_target_not_allowed' } }
    const NO_ACCESS = { status: 403, body: { error: 'Not authorized to trigger this recipe' } }
    const MISMATCH = { status: 409, body: { error: 'idempotency_key_payload_mismatch' } }

    it('runs without a team when no approval is required, through any team of the user', async () => {
      const user = await seedUser()
      const [sessionTeam, grantingTeam] = [await team(), await team()]
      await join(sessionTeam, user)
      await join(grantingTeam, user)
      const name = recipe({ requiresApproval: false })
      await grantTeams(name, [grantingTeam])

      expect((await trigger(user, sessionTeam, name)).status).toBe(201)
      expect(await runsOf(name)).toEqual([{ actor: user.userId, team: null, usageTeam: null }])
      expect(await requestsOf(name)).toEqual([])
    })

    it('asks the team that may approve, not the team of the session', async () => {
      const { user, teams, name } = await memberOf(2)
      const [sessionTeam, approvingTeam] = teams as [string, string]
      await disallow(name, sessionTeam)

      testDb.queries.length = 0
      expect((await trigger(user, sessionTeam, name)).status).toBe(202)
      expect(testDb.queries.filter(text => text === WORKFLOW_ACCESS_SQL)).toHaveLength(1)
      expect(await requestsOf(name)).toEqual([askedTeam(approvingTeam)])
    })

    /** Three teams where the second one created is also the median by id and by name. */
    async function teamsWithDistinctOrders(): Promise<[string, string, string]> {
      for (;;) {
        const ids = [await team('a'), await team('b'), await team('c')] as [string, string, string]
        if ([...ids].sort()[1] === ids[1]) return ids
      }
    }

    it('asks the team the user joined first, whatever its id, name, creation or allowlist order', async () => {
      const user = await seedUser()
      const [first, median, last] = await teamsWithDistinctOrders()
      for (const teamId of [median, last, first]) await join(teamId, user)
      const name = recipe()
      await grantTeams(name, [first, median, last])
      for (const teamId of [first, median, last]) await allow(name, teamId)

      expect((await trigger(user, last, name)).status).toBe(202)
      expect(await requestsOf(name)).toEqual([askedTeam(median)])
    })

    it('counts the first join of a team the user left and joined again', async () => {
      const { user, teams, name } = await memberOf(2)
      await leave(teams[0]!, user)
      await join(teams[0]!, user)

      expect((await trigger(user, teams[1]!, name)).status).toBe(202)
      expect(await requestsOf(name)).toEqual([askedTeam(teams[0]!)])
    })

    it('asks the user when the recipe is granted to them directly', async () => {
      const { user, teams, name } = await memberOf(1)
      await grantUsers(name, [user])

      expect((await trigger(user, teams[0]!, name)).status).toBe(202)
      expect(await requestsOf(name)).toEqual([askedUser(user)])
    })

    it('refuses when no team of the user may approve', async () => {
      const { user, teams, name } = await memberOf(2)
      for (const teamId of teams) await disallow(name, teamId)

      const answer = await trigger(user, teams[0]!, name)
      expect(answer).toMatchObject(NO_APPROVER)
      expect(answer.body.message).toBe(
        'Neither you nor a team that gives you trigger access is configured as an approval target for this workflow.'
      )
      expect(await requestsOf(name)).toEqual([])
    })

    it('refuses a user whose teams do not grant the recipe', async () => {
      const { teams, name } = await memberOf(1)
      const outsider = await seedUser()
      expect(await trigger(outsider, null, name)).toMatchObject(NO_ACCESS)
      const former = await seedUser()
      await join(teams[0]!, former)
      await leave(teams[0]!, former)
      expect(await trigger(former, null, name)).toMatchObject(NO_ACCESS)
      expect(await requestsOf(name)).toEqual([])
    })

    const approve = (approvalId: unknown, by: User, teamId: string) =>
      recordDecision(String(approvalId), 'approve', { userId: by.userId, teamId })

    it('keeps the team that was asked when an older membership returns before the decision', async () => {
      const { user, teams, name } = await memberOf(2)
      const [older, asked] = teams as [string, string]
      await leave(older, user)
      const { body } = await trigger(user, older, name)
      const colleague = await seedUser()
      await join(asked, colleague)
      await join(older, user)

      expect(await requestsOf(name)).toEqual([askedTeam(asked)])
      expect(await approve(body.approvalRequestId, colleague, asked)).toMatchObject({ ok: true })
      expect(await runsOf(name)).toEqual([{ actor: user.userId, team: asked, usageTeam: asked }])
    })

    describe('who retries with the same Idempotency-Key and session team', () => {
      it('gets the same request, and the run once it was approved', async () => {
        const { user, teams, name } = await memberOf(2)
        const key = randomUUID()
        const first = await trigger(user, teams[1]!, name, key)
        expect(first.status).toBe(202)
        const { approvalRequestId } = first.body
        expect(await trigger(user, teams[1]!, name, key)).toMatchObject({
          status: 200,
          body: { approvalRequestId },
        })

        await approve(approvalRequestId, user, teams[0]!)
        const run = await trigger(user, teams[1]!, name, key)
        expect(run).toMatchObject({ status: 200, body: { id: expect.any(String) } })
        expect(await runsOf(name)).toHaveLength(1)
        expect(await requestsOf(name)).toHaveLength(1)
      })

      type Scene = Awaited<ReturnType<typeof memberOf>>
      it.each<[string, (s: Scene) => Promise<unknown>, (s: Scene) => Promise<unknown>]>([
        ['membership', s => leave(s.teams[0]!, s.user), s => join(s.teams[0]!, s.user)],
        ['team grant', s => grantTeams(s.name, [s.teams[1]!]), s => grantTeams(s.name, s.teams)],
        ['direct grant', s => grantUsers(s.name, [s.user]), s => grantUsers(s.name, [])],
        ['allowlist', s => disallow(s.name, s.teams[0]!), s => allow(s.name, s.teams[0]!)],
      ])(
        'is refused while a %s change moves the approver, and matches again once undone',
        async (_label, change, undo) => {
          const scene = await memberOf(2)
          const { user, teams, name } = scene
          const key = randomUUID()
          const { approvalRequestId } = (await trigger(user, teams[1]!, name, key)).body

          await change(scene)
          expect(await trigger(user, teams[1]!, name, key)).toMatchObject(MISMATCH)
          expect(await requestsOf(name)).toEqual([askedTeam(teams[0]!)])

          await undo(scene)
          expect(await trigger(user, teams[1]!, name, key)).toMatchObject({
            status: 200,
            body: { approvalRequestId },
          })
        }
      )

      it('is refused without the run once nobody may approve or the access is gone', async () => {
        const { user, teams, name } = await memberOf(1)
        const key = randomUUID()
        const { approvalRequestId } = (await trigger(user, teams[0]!, name, key)).body
        await approve(approvalRequestId, user, teams[0]!)
        expect(await runsOf(name)).toHaveLength(1)

        await disallow(name, teams[0]!)
        expect(await trigger(user, teams[0]!, name, key)).toMatchObject(NO_APPROVER)
        await leave(teams[0]!, user)
        expect(await trigger(user, teams[0]!, name, key)).toMatchObject(NO_ACCESS)
      })
    })
  })

  it.each([0, 1, 2])(
    'refuses a retry from a session of another team or contract, although the approver is the same (%i)',
    async first => {
      const { user, teams, name } = await memberOf(2)
      const sessions = [
        await issueV1Session(user, teams[0]!),
        await issueV1Session(user, teams[1]!),
        await issueV2Session(user),
      ]
      const key = randomUUID()
      expect((await triggerWith(sessions[first]!, name, key)).status).toBe(202)
      const retries = []
      for (const session of sessions) retries.push(await triggerWith(session, name, key))
      expect(retries.map(({ status, body }) => [status, body.error])).toEqual(
        sessions.map((_, i) =>
          i === first ? [200, undefined] : [409, 'idempotency_key_payload_mismatch']
        )
      )
    }
  )

  describe.each(SESSIONS)('who decides from a $contract session', ({ issue }) => {
    async function external(
      method: 'get' | 'post',
      path: string,
      user: User,
      sessionTeam: string | null,
      body?: object
    ) {
      const response = await request(app)
        [method](`/api/v1/external${path}`)
        .set({
          authorization: `Bearer ${config.internalServiceTokens['external-rest-api']}`,
          'x-service-token': 'external-rest-api',
          'x-user-session-token': await issue(user, sessionTeam),
          'idempotency-key': randomUUID(),
        })
        .send(body)
      return { status: response.status, body: response.body as Record<string, unknown> }
    }

    it('sees and decides the request of any of their teams, whatever team the session names', async () => {
      const [sessionTeam, asked] = [await team(), await team()]
      const requester = await seedUser()
      await join(asked, requester)
      const name = recipe()
      await grantTeams(name, [asked])
      await allow(name, asked)

      for (const session of [sessionTeam, null]) {
        const decider = await seedUser()
        await join(sessionTeam, decider)
        await join(asked, decider)
        const { body } = await external(
          'post',
          `/workflows/${NS}/${name}/trigger`,
          requester,
          null,
          {}
        )
        const { approvalRequestId } = body

        const pending = await external('get', '/workflow-approvals/pending', decider, session)
        expect(pending).toMatchObject({
          status: 200,
          body: { items: [{ id: approvalRequestId, target: { teamId: asked } }] },
        })
        const decision = await external(
          'post',
          `/workflow-approvals/${approvalRequestId}/decide`,
          decider,
          session,
          { decision: 'approve' }
        )
        expect(decision).toMatchObject({ status: 200, body: { ok: true, run: {} } })
      }
      const run = { actor: requester.userId, team: asked, usageTeam: asked }
      expect(await runsOf(name)).toEqual([run, run])
    })

    it('neither sees nor decides the request of a team they left', async () => {
      const { user, teams, name } = await memberOf(1)
      const former = await seedUser()
      await join(teams[0]!, former)
      await leave(teams[0]!, former)
      const { body } = await external('post', `/workflows/${NS}/${name}/trigger`, user, null, {})

      const pending = await external('get', '/workflow-approvals/pending', former, teams[0]!)
      expect(pending).toMatchObject({ status: 200, body: { items: [] } })
      const path = `/workflow-approvals/${String(body.approvalRequestId)}/decide`
      expect(await external('post', path, former, teams[0]!, { decision: 'approve' })).toEqual({
        status: 403,
        body: { error: 'Forbidden' },
      })
      expect(await runsOf(name)).toEqual([])
    })
  })

  describe('named by an mcp-host', () => {
    type Target = { userId: string } | { teamId: string }
    const RUN_INTENT = { inputs: {}, intermediateParameters: null, outputOverrides: null }

    async function ask(input: {
      name: string
      target: Target
      requester?: User
      typed: boolean
      host?: string
      key?: string
    }) {
      const host = input.host ?? `host-${randomUUID()}`
      const response = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set(
          'Authorization',
          `Bearer ${issueMcpHostAccessJwt('mcp-host', 'standalone', [host]).token}`
        )
        .set('Idempotency-Key', input.key ?? randomUUID())
        .send({
          recipeNamespace: NS,
          recipeName: input.name,
          target: input.target,
          payload: {
            message: 'Approve this trigger',
            metadata: {
              workflowTrigger: {
                namespace: NS,
                name: input.name,
                caller: host,
                ...(input.requester ? { requesterUserId: input.requester.userId } : {}),
              },
            },
          },
          ...(input.typed ? { workflowTriggerRunIntent: RUN_INTENT } : {}),
        })
      return { status: response.status, body: response.body as Record<string, unknown> }
    }
    const refused = (status: number, error: string) => ({ status, body: { error } })
    const NOT_CANDIDATE = refused(403, 'Target not authorized to trigger this recipe')
    const PENDING = { status: 200, body: { status: 'pending' } }

    async function retire(user: User) {
      await retireDesktopUserInTransaction(db(), {
        actor: { kind: 'control_admin', controlAdminId: operator },
        userId: user.userId,
        reason: 'approver real-pg',
        idempotencyKey: `retire-${user.userId}`,
        requestId: null,
        retainWithoutLinkHistory: true,
      })
    }

    describe.each([
      ['with a run intent', true],
      ['without a run intent', false],
    ])('%s', (_label, typed) => {
      it('accepts any candidate of the requester, not only the preferred one', async () => {
        const { user, teams, name } = await memberOf(2)
        await grantUsers(name, [user])
        for (const target of [
          { userId: user.userId },
          { teamId: teams[0]! },
          { teamId: teams[1]!.toUpperCase() },
        ]) {
          expect(await ask({ name, target, requester: user, typed })).toMatchObject(PENDING)
        }
      })

      it('refuses a team the requester does not belong to', async () => {
        const { teams, name } = await memberOf(1)
        const requester = await seedUser()
        await grantUsers(name, [requester])
        const target = { teamId: teams[0]! }
        expect(await ask({ name, target, requester, typed })).toEqual(NOT_CANDIDATE)
        expect(await requestsOf(name)).toEqual([])
      })

      it('refuses a team the requester left', async () => {
        const { user, teams, name } = await memberOf(1)
        await leave(teams[0]!, user)
        const target = { teamId: teams[0]! }
        expect(await ask({ name, target, requester: user, typed })).toEqual(NOT_CANDIDATE)
        expect(await requestsOf(name)).toEqual([])
      })

      it('refuses a team of a retired requester', async () => {
        const { user, teams, name } = await memberOf(1)
        await retire(user)
        const { rows } = await dbPool.query(
          'SELECT status FROM team_members WHERE user_id = $1 AND team_id = $2',
          [user.userId, teams[0]]
        )
        expect(rows).toEqual([{ status: 'active' }])
        const target = { teamId: teams[0]! }
        expect(await ask({ name, target, requester: user, typed })).toEqual(NOT_CANDIDATE)
        expect(await requestsOf(name)).toEqual([])
      })

      it('refuses the retry of a request whose team the requester left', async () => {
        const { user, teams, name } = await memberOf(1)
        const input = {
          name,
          target: { teamId: teams[0]! },
          requester: user,
          typed,
          host: `host-${randomUUID()}`,
          key: randomUUID(),
        }
        expect(await ask(input)).toMatchObject(PENDING)
        expect((await ask(input)).status).toBe(409)
        await leave(teams[0]!, user)
        expect(await ask(input)).toEqual(NOT_CANDIDATE)
      })

      it('does not look at membership when nobody asked for the trigger', async () => {
        const { teams, name } = await memberOf(1)
        expect(await ask({ name, target: { teamId: teams[0]! }, typed })).toMatchObject(PENDING)
      })

      // In every case the requester is no member either, or is retired.
      it('keeps the answers of the earlier checks', async () => {
        const { teams, name } = await memberOf(1)
        const outsider = await seedUser()
        const retired = await seedUser()
        await grantUsers(name, [retired])
        await retire(retired)
        expect(
          await ask({ name, target: { userId: retired.userId }, requester: retired, typed })
        ).toEqual(refused(422, 'approval_target_retired'))

        const target = { teamId: teams[0]! }
        await grantTeams(name, [])
        expect(await ask({ name, target, requester: outsider, typed })).toEqual(NOT_CANDIDATE)
        await disallow(name, teams[0]!)
        expect(await ask({ name, target, requester: outsider, typed })).toEqual(
          refused(403, 'Target not in allowlist for this recipe')
        )
      })
    })

    it('refuses another user as the target of a requester', async () => {
      const [requester, other] = [await seedUser(), await seedUser()]
      const name = recipe()
      await grantUsers(name, [requester, other])
      const target = { userId: other.userId }
      expect(await ask({ name, target, requester, typed: true })).toEqual(
        refused(400, 'requester_user_target_mismatch')
      )
      expect(await ask({ name, target, requester, typed: false })).toEqual(NOT_CANDIDATE)
    })

    it('keeps the answers of the run intent checks for a requester who is no member', async () => {
      const requester = await seedUser()
      const granting = await team()
      const answers = []
      for (const name of [recipe(null), recipe({ allowedActors: ['autonomous'] }), recipe()]) {
        await grantTeams(name, [granting])
        await allow(name, granting)
        if (answers.length === 2) kube.delete('workflowrecipes', NS, name)
        answers.push(await ask({ name, target: { teamId: granting }, requester, typed: true }))
      }
      expect(answers).toEqual([
        refused(400, 'Workflow does not declare an onDemand trigger'),
        refused(403, 'Actor "user" is not allowed to trigger this workflow'),
        { status: 404, body: { error: expect.stringMatching(/^Recipe .* not found$/) } },
      ])
    })
  })
})
