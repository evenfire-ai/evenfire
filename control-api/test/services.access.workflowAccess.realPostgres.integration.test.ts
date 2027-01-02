/**
 * The workflow access queries against a real Postgres: the reference model's
 * cases and generated states, for one recipe and for every recipe of a user.
 * States are written in a transaction that is always rolled back.
 *
 *   CONTROL_API_REAL_PG_ADMIN_URL=postgres://<user>:<pass>@<host>:5432 npm test -- \
 *     test/services.access.workflowAccess.realPostgres.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import type { DbClient } from '../src/db.js'
import { initDb } from '../src/db.js'
import {
  WORKFLOWS_OF_USER_SQL,
  WORKFLOW_ACCESS_SQL,
  isWorkflowAccessAllowed,
  recipeKey,
  resolveWorkflowAccess,
  workflowAccessOf,
} from '../src/services/access/workflowAccess.js'
import { seedControlAdmin } from './fixtures/contextAllowlist.js'
import {
  RECIPES,
  WORKFLOW_ACCESS_CASES,
  type WorkflowAccessState,
  referenceWorkflowAccess,
  referenceWorkflowsOf,
  workflowAccessQueryResult,
  workflowAccessQuestions,
  workflowAccessStateArb,
  workflowAccessUsers,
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

describeRealPostgres('Workflow access queries (real Postgres)', () => {
  const database = `control_api_workflow_access_${randomUUID().replace(/-/g, '')}`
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
  })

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

  async function withState(
    state: WorkflowAccessState,
    work: (db: DbClient) => Promise<void>
  ): Promise<void> {
    const client = await dbPool.connect()
    try {
      await client.query('BEGIN')
      // The primary keys start with team_id: an index scan would return ties in
      // the expected order even if the query did not ask for it.
      await client.query(
        'SET LOCAL enable_indexscan = off; SET LOCAL enable_indexonlyscan = off; SET LOCAL enable_bitmapscan = off'
      )
      const db: DbClient = { query: (text, values) => client.query(text, values) }
      await writeWorkflowAccessState(db, state, operator)
      await work(db)
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  }

  const byRecipe = (rows: unknown[]) =>
    (rows as Array<{ recipe_namespace: string; recipe_name: string }>).toSorted((a, b) =>
      `${a.recipe_namespace}/${a.recipe_name}` < `${b.recipe_namespace}/${b.recipe_name}` ? -1 : 1
    )

  it.each(WORKFLOW_ACCESS_CASES)('$name', async c => {
    await withState(c.state, async db => {
      expect(await resolveWorkflowAccess(db, c.userId, c.recipe)).toEqual(c.expected)
      expect((await workflowAccessOf(db, c.userId)).get(recipeKey(c.recipe))).toEqual(
        isWorkflowAccessAllowed(c.expected) ? c.expected : undefined
      )
    })
  })

  it('returns the rows of the reference model for one recipe over generated states', async () => {
    await fc.assert(
      fc.asyncProperty(workflowAccessStateArb, async state => {
        await withState(state, async db => {
          for (const { userId, recipe } of workflowAccessQuestions(state)) {
            const values = [userId, recipe.namespace, recipe.name]
            const { rows } = await db.query(WORKFLOW_ACCESS_SQL, values)
            expect(rows).toEqual(workflowAccessQueryResult(state, values).rows)
            expect(await resolveWorkflowAccess(db, userId, recipe)).toEqual(
              referenceWorkflowAccess(state, userId, recipe)
            )
          }
        })
      }),
      { numRuns: 200 }
    )
  }, 120_000)

  it('lists exactly the recipes that the per-recipe access allows, with that access', async () => {
    let listed = 0
    let omitted = 0
    await fc.assert(
      fc.asyncProperty(workflowAccessStateArb, async state => {
        await withState(state, async db => {
          for (const userId of workflowAccessUsers(state).flatMap(id => [id, id.toUpperCase()])) {
            const { rows } = await db.query(WORKFLOWS_OF_USER_SQL, [userId])
            expect(byRecipe(rows)).toEqual(
              byRecipe(workflowAccessQueryResult(state, [userId]).rows)
            )

            const access = await workflowAccessOf(db, userId)
            expect(access).toEqual(referenceWorkflowsOf(state, userId))
            for (const recipe of RECIPES) {
              const single = await resolveWorkflowAccess(db, userId, recipe)
              expect(access.get(recipeKey(recipe))).toEqual(
                isWorkflowAccessAllowed(single) ? single : undefined
              )
            }
            listed += access.size
            omitted += RECIPES.length - access.size
          }
        })
      }),
      { numRuns: 200 }
    )
    expect(listed).toBeGreaterThan(0)
    expect(omitted).toBeGreaterThan(0)
  }, 120_000)
})
