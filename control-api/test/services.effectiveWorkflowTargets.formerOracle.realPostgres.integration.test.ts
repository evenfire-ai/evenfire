/**
 * The effective targets of a user against a real Postgres: for an active user, exactly what the
 * former implementation answered, over generated states and labels; none for a retired one; and a
 * cost that does not grow with the recipes or the teams. States are written in a transaction that
 * is always rolled back.
 *
 * The test database orders text by bytes, so this does not tell an order resolved in SQL from the
 * same order resolved in JS.
 *
 *   CONTROL_API_REAL_PG_ADMIN_URL=postgres://<user>:<pass>@<host>:5432 npm test -- \
 *     test/services.effectiveWorkflowTargets.formerOracle.realPostgres.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import type { DbClient } from '../src/db.js'
import { initDb } from '../src/db.js'
import type { K8sGateway } from '../src/k8s.js'
import { type RecipeRef, WORKFLOWS_OF_USER_SQL } from '../src/services/access/workflowAccess.js'
import {
  listEffectiveWorkflowTargets,
  resolveEffectiveWorkflowTriggerTarget,
} from '../src/services/workflows/effectiveWorkflowTargetsService.js'
import { seedControlAdmin } from './fixtures/contextAllowlist.js'
import {
  formerListEffectiveWorkflowTargets,
  formerResolveEffectiveWorkflowTriggerTarget,
} from './fixtures/formerEffectiveWorkflowTargets.js'
import {
  RECIPE,
  SIBLING_RECIPE,
  type WorkflowAccessState,
  workflowAccessStateArb,
  workflowMemberState,
} from './fixtures/workflowAccessModel.js'
import { writeWorkflowAccessState } from './helpers/hostAccessRows.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

// Equal once trimmed, spaced or lower-cased; ordered differently by case, accent and separator;
// not shown at all; and the label of the user's own target.
const TEAM_NAMES = [
  'Treasury',
  'treasury',
  '  Treasury ',
  'Trea  sury',
  'Trea sury',
  'ops-team',
  'ops_team',
  'Ops Team',
  'Équipe',
  'equipe',
  'ñandú',
  'Zeta',
  'Personal',
  '',
  '   ',
]
const LABELS = [undefined, '', '  ', 'personal', 'nobody', 'TREASURY', 'ÉQUIPE', ...TEAM_NAMES]

const asResource = ({ namespace, name }: RecipeRef, inputContract?: object) => ({
  metadata: { namespace, name },
  spec: { ...(inputContract ? { inputContract } : {}), triggers: { onDemand: {} } },
})
const CLUSTER = [
  // Not in the order the answer has.
  asResource(SIBLING_RECIPE),
  asResource(RECIPE, { type: 'object', required: ['topic'] }),
  asResource({ namespace: RECIPE.namespace, name: 'granted-to-nobody' }),
]

type State = WorkflowAccessState & { names: Record<string, string>; cluster: typeof CLUSTER }

const USER = '5b0f0c52-6a0e-4a7e-8a54-0d2f3c9b1e01'

// Two or more teams that may approve the same recipe, which the general states
// seldom have: without them, neither the order of the targets nor two targets
// with the same label would be compared on every seed.
const crowdedStateArb: fc.Arbitrary<WorkflowAccessState> = fc
  .record({
    teams: fc.uniqueArray(fc.uuid(), { minLength: 2, maxLength: 4 }),
    direct: fc.boolean(),
  })
  .map(({ teams, direct }) => {
    const state = workflowMemberState(USER, {
      direct: direct ? [RECIPE] : [],
      teams: Object.fromEntries(teams.map(teamId => [teamId, [RECIPE]])),
    })
    return { ...state, allowedTeams: state.teamTriggers }
  })

const stateArb: fc.Arbitrary<State> = fc
  .oneof(workflowAccessStateArb, crowdedStateArb)
  .chain(state =>
    fc
      .record({
        // Few names per state, so that some collide.
        names: fc
          .subarray(TEAM_NAMES, { minLength: 1, maxLength: 3 })
          .chain(few => fc.tuple(...state.teams.map(() => fc.constantFrom(...few)))),
        cluster: fc.subarray(CLUSTER, { minLength: 1 }),
      })
      .map(({ names, cluster }) => ({
        ...state,
        names: Object.fromEntries(state.teams.map((teamId, i) => [teamId, names[i]!])),
        cluster,
      }))
  )

describeRealPostgres('Effective workflow targets (real Postgres)', () => {
  const database = `control_api_effective_targets_${randomUUID().replace(/-/g, '')}`
  let adminPool: Pool
  let dbPool: Pool
  let operator: string

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    dbPool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
    await initDb({ connect: () => dbPool.connect() })
    operator = await seedControlAdmin({ query: (text, values) => dbPool.query(text, values) })
  }, 120_000)

  afterAll(async () => {
    try {
      if (dbPool) await endPoolAndWaitForClients(dbPool)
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

  /** Runs `work` with the parameters both implementations take, and what they were asked. */
  async function withState(
    state: State,
    work: (
      params: { db: DbClient; gateway: K8sGateway },
      asked: { queries: string[]; lists: number }
    ) => Promise<void>
  ): Promise<void> {
    const client = await dbPool.connect()
    try {
      await client.query('BEGIN')
      const write: DbClient = { query: (text, values) => client.query(text, values) }
      await writeWorkflowAccessState(write, state, operator)
      for (const [teamId, name] of Object.entries(state.names)) {
        await client.query('UPDATE teams SET name = $2 WHERE id = $1', [teamId, name])
      }
      const asked = { queries: [] as string[], lists: 0 }
      const db: DbClient = {
        query: (text, values) => {
          asked.queries.push(text)
          return client.query(text, values)
        },
      }
      const gateway = {
        listResource: async () => {
          asked.lists++
          return state.cluster
        },
      } as unknown as K8sGateway
      await work({ db, gateway }, asked)
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  }

  it('are those of the former implementation for an active user', async () => {
    const seen = { items: 0, crowded: 0, duplicates: 0, none: 0, unique: 0, ambiguous: 0 }
    await fc.assert(
      fc.asyncProperty(stateArb, async state => {
        await withState(state, async params => {
          for (const { id: userId } of state.users.filter(u => u.lifecycle === 'active')) {
            const { items } = await listEffectiveWorkflowTargets({ ...params, userId })
            expect({ items }).toEqual(
              await formerListEffectiveWorkflowTargets({ ...params, userId })
            )
            seen.items += items.length
            const teamsOf = ({ targets }: (typeof items)[number]) =>
              targets.filter(target => target.kind === 'team').length
            seen.crowded += items.filter(item => teamsOf(item) > 1).length
            seen.duplicates += items.filter(item => item.duplicateLabels).length

            for (const { namespace, name } of [RECIPE, SIBLING_RECIPE]) {
              for (const targetLabel of LABELS) {
                const question = {
                  ...params,
                  userId,
                  recipeNamespace: namespace,
                  recipeName: name,
                  targetLabel,
                }
                const answer = await resolveEffectiveWorkflowTriggerTarget(question)
                expect({ targetLabel, answer }).toEqual({
                  targetLabel,
                  answer: await formerResolveEffectiveWorkflowTriggerTarget(question),
                })
                seen[answer.status]++
              }
            }
          }
        })
      }),
      { numRuns: 150 }
    )
    expect(Object.entries(seen).filter(([, count]) => count === 0)).toEqual([])
  }, 240_000)

  const TEAMS = ['a1111111-1111-4111-8111-111111111111', 'b2222222-2222-4222-8222-222222222222']
  const entitled = (recipes: RecipeRef[]): State => {
    const state = workflowMemberState(USER, {
      direct: recipes,
      teams: Object.fromEntries(TEAMS.map(teamId => [teamId, recipes])),
    })
    return {
      ...state,
      allowedTeams: state.teamTriggers,
      names: { [TEAMS[0]!]: 'Zeta', [TEAMS[1]!]: 'Alpha' },
      cluster: recipes.map(recipe => asResource(recipe)),
    }
  }
  const trigger = { recipeNamespace: RECIPE.namespace, recipeName: RECIPE.name }

  it('are those of the former implementation for a user with a team of every name', async () => {
    const teamIds = TEAM_NAMES.map(() => randomUUID())
    const state = workflowMemberState(USER, {
      direct: [RECIPE],
      teams: Object.fromEntries(teamIds.map(teamId => [teamId, [RECIPE]])),
    })
    state.allowedTeams = state.teamTriggers
    const names = Object.fromEntries(teamIds.map((teamId, i) => [teamId, TEAM_NAMES[i]!]))
    await withState({ ...state, names, cluster: CLUSTER }, async params => {
      const question = { ...params, userId: USER, ...trigger }
      const listed = await listEffectiveWorkflowTargets({ ...params, userId: USER })
      expect(listed).toEqual(await formerListEffectiveWorkflowTargets({ ...params, userId: USER }))
      expect(listed.items[0]?.targets).toHaveLength(1 + TEAM_NAMES.filter(n => n.trim()).length)
      for (const targetLabel of LABELS) {
        const labelled = { ...question, targetLabel }
        expect(await resolveEffectiveWorkflowTriggerTarget(labelled), targetLabel).toEqual(
          await formerResolveEffectiveWorkflowTriggerTarget(labelled)
        )
      }
    })
  })

  it('are none for a retired user, whose grants and memberships remain', async () => {
    const state = entitled([RECIPE])
    state.users = [{ id: USER, lifecycle: 'retired' }]
    await withState(state, async params => {
      const former = await formerListEffectiveWorkflowTargets({ ...params, userId: USER })
      expect(former.items[0]?.targets.map(t => t.label)).toEqual(['Personal', 'Alpha', 'Zeta'])

      expect(await listEffectiveWorkflowTargets({ ...params, userId: USER })).toEqual({ items: [] })
      expect(
        await resolveEffectiveWorkflowTriggerTarget({ ...params, userId: USER, ...trigger })
      ).toEqual({ status: 'none' })
    })
  })

  it.each([1, 20])('cost two queries and one list with %i recipes', async count => {
    const recipes = Array.from({ length: count }, (_, i) => ({
      ...RECIPE,
      name: i === 0 ? RECIPE.name : `${RECIPE.name}-${i + 1}`,
    }))
    await withState(entitled(recipes), async (params, asked) => {
      const { items } = await listEffectiveWorkflowTargets({ ...params, userId: USER })
      expect(items).toHaveLength(count)
      expect(asked.queries).toEqual([
        WORKFLOWS_OF_USER_SQL,
        expect.stringContaining('ORDER BY LOWER(t.name), t.name, t.id'),
      ])
      expect(asked.lists).toBe(1)

      asked.queries.length = 0
      asked.lists = 0
      expect(
        await resolveEffectiveWorkflowTriggerTarget({ ...params, userId: USER, ...trigger })
      ).toMatchObject({ status: 'ambiguous' })
      expect(asked).toEqual({ queries: [expect.any(String), expect.any(String)], lists: 1 })
    })
  })
})
