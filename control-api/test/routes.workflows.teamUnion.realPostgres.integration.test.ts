/**
 * Which workflow recipes a user reads, and which sandbox UIs rpc-proxy opens for them, against a
 * real Postgres and a real gateway: those granted directly or to any of their active teams,
 * whatever session asks. Sessions come from the production issuers and pass the real middleware;
 * grants, memberships and the retirement are written by the production writers.
 *
 *   CONTROL_API_REAL_PG_ADMIN_URL=postgres://<user>:<pass>@<host>:5432 npm test -- \
 *     test/routes.workflows.teamUnion.realPostgres.integration.test.ts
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
import {
  WORKFLOWS_OF_USER_SQL,
  WORKFLOW_ACCESS_SQL,
} from '../src/services/access/workflowAccess.js'
import { retireDesktopUserInTransaction } from '../src/services/directory/users.js'
import { seedControlAdmin } from './fixtures/contextAllowlist.js'
import {
  type TeamUnionUser,
  UNION_RECIPES,
  UNION_SESSIONS,
  grantUnionRecipes,
  issueV2Session,
  seedTeamUnionUser,
} from './fixtures/teamUnionUser.js'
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
const IN_CLUSTER = Object.values(UNION_RECIPES).filter(
  name => name !== UNION_RECIPES.directButDeleted
)
const REACHED: readonly string[] = [
  UNION_RECIPES.direct,
  UNION_RECIPES.teamA,
  UNION_RECIPES.teamB,
  UNION_RECIPES.bothTeams,
]
const perRecipe = <T>(answer: (name: string) => T) =>
  Object.fromEntries(IN_CLUSTER.map(name => [name, answer(name)]))

describeRealPostgres('Workflow recipes of every team of the user (real Postgres)', () => {
  const database = `control_api_workflow_union_${randomUUID().replace(/-/g, '')}`
  const kube = new TemporaryKubernetesApi()
  let adminPool: Pool
  let dbPool: Pool
  let operator: string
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
    for (const name of IN_CLUSTER) {
      kube.put('workflowrecipes', NS, {
        metadata: { name, namespace: NS },
        spec: {
          workloads: [{ id: 'web', type: 'deployment', image: 'web:1', port: 8080 }],
          ui: { workloadRef: 'web', port: 8080 },
        },
        status: { phase: 'active' },
      })
    }
    const gateway = gatewayTo(kube)
    // The temporary API serves no core resources.
    vi.spyOn(gateway, 'getServiceReadyAddressCount').mockResolvedValue(1)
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

  async function seedUser(): Promise<TeamUnionUser> {
    const user = await seedTeamUnionUser(db(), operator)
    await grantUnionRecipes(user, operator)
    return user
  }

  async function get(service: 'external-rest-api' | 'rpc-proxy', path: string, session?: string) {
    const response = await request(app)
      .get(`/api/v1${path}`)
      .set({
        authorization: `Bearer ${config.internalServiceTokens[service]}`,
        'x-service-token': service,
        ...(session ? { 'x-user-session-token': session } : {}),
      })
    return { status: response.status, body: response.body as Record<string, unknown> }
  }

  const external = (session: string, path = '') =>
    get('external-rest-api', `/external/workflows${path}`, session)

  async function listed(session: string) {
    const { status, body } = await external(session)
    expect(status).toBe(200)
    return (body.items as Array<{ metadata: { name: string } }>).map(r => r.metadata.name).sort()
  }

  describe('of a user session', () => {
    it.each(Object.keys(UNION_SESSIONS))(
      '%s lists the direct recipes and those of every active team, and no other',
      async name => {
        const session = await UNION_SESSIONS[name]!(await seedUser())
        expect(await listed(session)).toEqual([...REACHED].sort())
      }
    )

    const RUN = randomUUID()
    const NO_RUN = {
      status: 404,
      error: (name: string) => `Run ${RUN} not found for ${NS}/${name}`,
    }
    const NO_ARTIFACTS = 'Not authorized to access artifacts for this recipe'
    // An artifact read of a recipe the user reaches goes on to look for the run.
    const READS = [
      { path: '', reached: { status: 200 }, denied: 'Not authorized to view this recipe' },
      {
        path: '/health',
        reached: { status: 200 },
        denied: 'Not authorized to view this recipe health',
      },
      {
        path: '/runs',
        reached: { status: 200 },
        denied: 'Not authorized to view runs for this recipe',
      },
      { path: `/runs/${RUN}/artifacts`, reached: NO_RUN, denied: NO_ARTIFACTS },
      { path: `/runs/${RUN}/artifacts/out.txt/download`, reached: NO_RUN, denied: NO_ARTIFACTS },
    ]

    async function answers(session: string, path: string) {
      const found: Record<string, unknown> = {}
      for (const name of IN_CLUSTER) {
        const { status, body } = await external(session, `/${NS}/${name}${path}`)
        found[name] = { status, error: body.error }
      }
      return found
    }

    it.each(Object.keys(UNION_SESSIONS).filter(name => name !== 'a V2 session'))(
      '%s opens exactly the recipes it lists',
      async name => {
        const session = await UNION_SESSIONS[name]!(await seedUser())
        for (const { path, reached, denied } of READS) {
          expect(await answers(session, path), path).toEqual(
            perRecipe(recipe =>
              REACHED.includes(recipe)
                ? {
                    status: reached.status,
                    error: 'error' in reached ? reached.error(recipe) : undefined,
                  }
                : { status: 403, error: denied }
            )
          )
        }
      }
    )

    it('a V2 session without a delegation still opens none, whatever it reaches', async () => {
      const session = await issueV2Session(await seedUser())
      const undelegated = { status: 400, error: 'invalid_action_delegation' }
      for (const { path, denied } of READS) {
        // Artifacts ask for the delegation before looking at the recipe.
        const authorizesFirst = !path.includes('/artifacts')
        expect(await answers(session, path), path).toEqual(
          perRecipe(recipe =>
            authorizesFirst && !REACHED.includes(recipe)
              ? { status: 403, error: denied }
              : undelegated
          )
        )
      }
    })

    it('stops reaching the recipe of a team as soon as the grant goes', async () => {
      const user = await seedUser()
      const session = await UNION_SESSIONS['a V1 session of team A']!(user)
      const { status } = await external(session, `/${NS}/${UNION_RECIPES.teamB}`)
      expect(status).toBe(200)

      await dbPool.query('DELETE FROM team_workflow_triggers WHERE team_id = $1', [user.teamB])
      expect(await listed(session)).toEqual(
        REACHED.filter(name => name !== UNION_RECIPES.teamB).sort()
      )
      expect(await external(session, `/${NS}/${UNION_RECIPES.teamB}`)).toMatchObject({
        status: 403,
      })
    })

    const recipeReads = () => kube.requests.filter(({ plural }) => plural === 'workflowrecipes')

    it('reads the recipes of the cluster once, however many the user reaches', async () => {
      const session = await UNION_SESSIONS['a V1 session of team A']!(await seedUser())
      kube.requests.length = 0
      expect(await listed(session)).toEqual([...REACHED].sort())
      expect(recipeReads()).toHaveLength(1)
    })

    it('omits a granted recipe that no longer exists and keeps the others', async () => {
      const user = await seedUser()
      const { rows } = await dbPool.query(
        'SELECT 1 FROM user_workflow_triggers WHERE user_id = $1 AND recipe_name = $2',
        [user.userId, UNION_RECIPES.directButDeleted]
      )
      expect(rows).toHaveLength(1)
      const session = await UNION_SESSIONS['a V1 session of team A']!(user)
      expect(await listed(session)).toEqual([...REACHED].sort())
    })

    it('reads none for a user without any recipe', async () => {
      const session = await issueV2Session(await seedTeamUnionUser(db(), operator))
      kube.requests.length = 0
      expect(await external(session)).toEqual({ status: 200, body: { items: [], count: 0 } })
      expect(recipeReads()).toEqual([])
    })

    it('reads the access once per request', async () => {
      const session = await UNION_SESSIONS['a V1 session of team A']!(await seedUser())
      const accessReads = async (path: string) => {
        testDb.queries.length = 0
        expect((await external(session, path)).status).toBe(200)
        return testDb.queries.filter(q => q === WORKFLOWS_OF_USER_SQL || q === WORKFLOW_ACCESS_SQL)
      }
      expect(await accessReads('')).toEqual([WORKFLOWS_OF_USER_SQL])
      expect(await accessReads(`/${NS}/${UNION_RECIPES.teamB}`)).toEqual([WORKFLOW_ACCESS_SQL])
    })
  })

  describe('of the sandbox UI', () => {
    async function registry(userId: string, forTeam: string | null) {
      const team = forTeam ? `&forTeam=${forTeam}` : ''
      const found: Record<string, number> = {}
      for (const name of IN_CLUSTER) {
        const { status } = await get(
          'rpc-proxy',
          `/internal/sandbox-ui/registry/${NS}/${name}?forUser=${userId}${team}`
        )
        found[name] = status
      }
      return found
    }

    async function apps(userId: string, forTeam: string | null) {
      const team = forTeam ? `&forTeam=${forTeam}` : ''
      const { status, body } = await get(
        'rpc-proxy',
        `/internal/sandbox-ui/apps?forUser=${userId}${team}`
      )
      expect(status).toBe(200)
      return (body.apps as Array<{ appRef: string }>).map(a => a.appRef).sort()
    }

    const ALL_REACHED = perRecipe(name => (REACHED.includes(name) ? 200 : 403))

    it.each([
      ['team A', (user: TeamUnionUser) => user.teamA],
      ['the team they left', (user: TeamUnionUser) => user.teamC],
      ['no team', () => null],
    ])('the registry opens what the user reaches, asked for %s', async (_label, teamOf) => {
      const user = await seedUser()
      expect(await registry(user.userId, teamOf(user))).toEqual(ALL_REACHED)
    })

    it.each([
      ['team A', (user: TeamUnionUser) => user.teamA],
      ['the team they left', (user: TeamUnionUser) => user.teamC],
      ['no team', () => null],
    ])('the apps are those the user reaches, asked for %s', async (_label, teamOf) => {
      const user = await seedUser()
      expect(await apps(user.userId, teamOf(user))).toEqual(
        REACHED.map(name => `${NS}/${name}`).sort()
      )
    })

    // Their runtime token outlives the retirement, and so do their grants.
    async function seedRetiredUser(): Promise<TeamUnionUser> {
      const user = await seedUser()
      await retireDesktopUserInTransaction(db(), {
        actor: { kind: 'control_admin', controlAdminId: operator },
        userId: user.userId,
        reason: 'workflow union real-pg',
        idempotencyKey: `retire-${user.userId}`,
        requestId: null,
        retainWithoutLinkHistory: true,
      })
      const { rows } = await dbPool.query(
        `SELECT (SELECT count(*)::int FROM user_workflow_triggers WHERE user_id = $1) AS direct,
                (SELECT count(*)::int FROM team_members
                  WHERE user_id = $1 AND status = 'active') AS teams`,
        [user.userId]
      )
      expect(rows).toEqual([{ direct: 2, teams: 2 }])
      return user
    }

    it('the registry denies a retired user', async () => {
      const user = await seedRetiredUser()
      expect(await registry(user.userId, user.teamA)).toEqual(perRecipe(() => 403))
    })

    it('a retired user has no apps', async () => {
      const user = await seedRetiredUser()
      expect(await apps(user.userId, user.teamA)).toEqual([])
    })
  })
})
