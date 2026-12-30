/**
 * Which runs of a recipe a user session sees, for the five readers, against a reference model of
 * the rules over generated states: teams, grants, live and archived runs, and their approvals.
 * States are written in a transaction that is always rolled back.
 *
 *   CONTROL_API_REAL_PG_ADMIN_URL=postgres://<user>:<pass>@<host>:5432 npm test -- \
 *     test/services.workflowRunVisibility.model.realPostgres.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import type { DbClient } from '../src/db.js'
import { initDb } from '../src/db.js'
import type { WorkflowRunRow } from '../src/services/workflowRunService.js'
import type { WorkflowRouteCaller } from '../src/services/workflows/types.js'
import {
  canCallerReadWorkflowRunWithApprovalTarget,
  getLatestRun,
  getWorkflowHealth,
  listAuditRunsByRecipe,
  listCanonicalRuns,
} from '../src/services/workflows/workflowRunReadService.js'
import { seedControlAdmin } from './fixtures/contextAllowlist.js'
import {
  RECIPE,
  type WorkflowAccessState,
  referenceWorkflowAccess,
  workflowAccessStateArb,
} from './fixtures/workflowAccessModel.js'
import { writeWorkflowAccessState } from './helpers/hostAccessRows.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'

const testDb = vi.hoisted(() => ({ client: undefined as import('pg').PoolClient | undefined }))

vi.mock('../src/db.js', async () => {
  const actual = await vi.importActual<typeof import('../src/db.js')>('../src/db.js')
  const query = (text: string, values?: unknown[]) => {
    if (!testDb.client) throw new Error('no test transaction')
    return testDb.client.query(text, values)
  }
  return { ...actual, pool: { query } }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

// Shorter than the lists, and longer than any.
const LIMITS = [1, 2, 3, 50]

interface Run {
  id: string
  archived: boolean
  actorType: 'user' | 'admin' | 'autonomous' | 'scheduled'
  /** Null also for a user: old rows, and archived runs of a deleted user. */
  actor: string | null
  team: string | null
  /** Not always a team: the runs of the admin panel are attributed to it. */
  usageTeam: string | null
  approval: { user: string } | { team: string } | null
  active: boolean
}
type State = WorkflowAccessState & { runs: Run[] }

const stateArb: fc.Arbitrary<State> = workflowAccessStateArb.chain(state => {
  const team = fc.option(
    state.teams.length > 0 ? fc.constantFrom(...state.teams) : fc.constant(null)
  )
  const user = fc.constantFrom(...state.users.map(u => u.id))
  const approvals: Array<fc.Arbitrary<Run['approval']>> = [
    fc.constant(null),
    user.map(id => ({ user: id })),
    ...(state.teams.length > 0 ? [fc.constantFrom(...state.teams).map(id => ({ team: id }))] : []),
  ]
  const run = fc.record({
    id: fc.uuid({ version: 4 }),
    archived: fc.boolean(),
    actorType: fc.constantFrom(
      'user' as const,
      'admin' as const,
      'autonomous' as const,
      'scheduled' as const
    ),
    actor: fc.option(user, { freq: 3 }),
    team,
    usageTeam: fc.oneof({ weight: 4, arbitrary: team }, fc.constant('control-plane-admin-ui')),
    approval: fc.oneof(...approvals),
    active: fc.boolean(),
  })
  return fc
    .uniqueArray(run, { maxLength: 8, selector: r => r.id })
    .map(runs => ({ ...state, runs }))
})

/** The rules, written without the queries: newest first, as `runs` is. */
function reference(state: State, reader: string) {
  const teams = referenceWorkflowAccess(state, reader, RECIPE).teams.map(t => t.teamId)
  const through = (teamId: string | null) => teamId !== null && teams.includes(teamId)
  const own = (run: Run) => run.actorType === 'user' && run.actor === reader
  const nobodys = (run: Run) =>
    run.actorType === 'scheduled' ||
    run.actorType === 'autonomous' ||
    (run.actorType === 'user' && run.actor === null)
  const ofTeam = (run: Run) => nobodys(run) && (through(run.team) || through(run.usageTeam))
  const approvedBy = (run: Run) =>
    run.approval !== null &&
    ('user' in run.approval ? run.approval.user === reader : through(run.approval.team))
  const inLists = (run: Run) =>
    own(run) ||
    ofTeam(run) ||
    (!run.archived &&
      (run.actorType === 'scheduled' || run.actorType === 'autonomous') &&
      approvedBy(run))

  const listed = state.runs.filter(inLists)
  const live = state.runs.filter(run => !run.archived)
  return {
    list: listed.map(run => run.id),
    latest: listed[0]?.id ?? null,
    health: {
      activeRuns: listed.filter(run => !run.archived && run.active).length,
      lastRun: listed[0]?.id ?? null,
    },
    audit: listed.filter(run => run.archived).map(run => run.id),
    single: live.filter(run => own(run) || ofTeam(run) || approvedBy(run)).map(run => run.id),
  }
}

describeRealPostgres('Runs a user session sees (real Postgres)', () => {
  const database = `control_api_run_visibility_${randomUUID().replace(/-/g, '')}`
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

  /** `runs[0]` is the newest. */
  async function writeRuns(db: DbClient, runs: Run[]): Promise<void> {
    for (const [age, run] of runs.entries()) {
      const at = `TIMESTAMPTZ '2026-06-01T00:00:00Z' - ${age} * INTERVAL '1 minute'`
      const shared = [run.id, RECIPE.namespace, RECIPE.name, run.actorType, run.team, run.usageTeam]
      if (run.archived) {
        await db.query(
          `INSERT INTO workflow_runs_audit (
             run_id, run_namespace, run_name, recipe_namespace, recipe_name, triggerer_actor_type,
             triggerer_team_id, usage_team_id, triggerer_user_id, trigger_source, idempotency_key,
             triggered_at, completed_at, final_phase, step_count, snapshot_sha)
           VALUES ($1::uuid, $2, $1::text, $2, $3, $4, $5, $6, $7, 'onDemand', $1::text,
                   ${at}, ${at}, 'Succeeded', 0, 'db-first')`,
          // Only the runs of users archive their actor in this column.
          [...shared, run.actorType === 'user' ? run.actor : null]
        )
        continue
      }
      const approvalId = run.approval && randomUUID()
      if (run.approval) {
        await db.query(
          `INSERT INTO workflow_approval_requests (
             id, recipe_namespace, recipe_name, expires_at, status, target_user_id, target_team_id,
             payload, idempotency_key, payload_hash)
           VALUES ($1::uuid, $2, $3, NOW(), 'consumed', $4, $5, '{}', $1::text, 'hash')`,
          [
            approvalId,
            RECIPE.namespace,
            RECIPE.name,
            'user' in run.approval ? run.approval.user : null,
            'team' in run.approval ? run.approval.team : null,
          ]
        )
      }
      await db.query(
        `INSERT INTO workflow_runs (
           run_id, recipe_namespace, recipe_name, actor_type, team_id, usage_team_id, actor_id,
           phase, trigger_source, approval_request_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'onDemand', $9, ${at})`,
        [...shared, run.actor, run.active ? 'Running' : 'Succeeded', approvalId]
      )
    }
  }

  async function withState(state: State, work: (db: DbClient) => Promise<void>): Promise<void> {
    const client: PoolClient = await dbPool.connect()
    try {
      await client.query('BEGIN')
      testDb.client = client
      const db: DbClient = { query: (text, values) => client.query(text, values) }
      await writeWorkflowAccessState(db, state, operator)
      await writeRuns(db, state.runs)
      await work(db)
    } finally {
      testDb.client = undefined
      await client.query('ROLLBACK')
      client.release()
    }
  }

  const sessionOf = (userId: string, teamId: string | null): WorkflowRouteCaller => ({
    kind: 'user-session',
    claims: {
      userId,
      email: `${userId}@example.test`,
      teamId,
      role: 'member',
      authGeneration: 1,
      exp: Math.floor(Date.now() / 1000) + 3600,
    } as Extract<WorkflowRouteCaller, { kind: 'user-session' }>['claims'],
    session: {} as never,
  })

  async function observe(db: DbClient, caller: WorkflowRouteCaller, limits: number[]) {
    const { namespace, name } = RECIPE
    const health = await getWorkflowHealth(namespace, name, caller)
    const { rows } = await db.query('SELECT * FROM workflow_runs ORDER BY created_at DESC')
    const single: string[] = []
    for (const row of rows as WorkflowRunRow[]) {
      if (await canCallerReadWorkflowRunWithApprovalTarget(caller, row)) single.push(row.run_id)
    }
    const pages: Record<number, { list: string[]; audit: string[] }> = {}
    for (const limit of limits) {
      pages[limit] = {
        list: (await listCanonicalRuns(namespace, name, limit, caller)).map(run => run.id),
        audit: (await listAuditRunsByRecipe(namespace, name, limit, caller)).map(run => run.id),
      }
    }
    return {
      pages,
      latest: (await getLatestRun(namespace, name, caller))?.id ?? null,
      health: { activeRuns: health.activeRuns, lastRun: health.lastRun?.id ?? null },
      single,
    }
  }

  it('agrees with the reference model in the five readers, whatever team the session names', async () => {
    const seen = { listed: 0, hidden: 0, onlySingle: 0, paged: 0 }
    await fc.assert(
      fc.asyncProperty(stateArb, async state => {
        await withState(state, async db => {
          for (const { id: reader } of state.users) {
            const { list, audit, ...others } = reference(state, reader)
            const page = (limit: number) => ({
              list: list.slice(0, limit),
              audit: audit.slice(0, limit),
            })
            for (const [i, sessionTeam] of [null, ...state.teams.slice(0, 2)].entries()) {
              // The limit does not depend on the session: the short pages are read in one.
              const limits = i === 0 ? LIMITS : LIMITS.slice(-1)
              expect(await observe(db, sessionOf(reader, sessionTeam), limits)).toEqual({
                ...others,
                pages: Object.fromEntries(limits.map(limit => [limit, page(limit)])),
              })
            }
            seen.listed += list.length
            seen.hidden += state.runs.length - list.length
            seen.onlySingle += others.single.filter(id => !list.includes(id)).length
            seen.paged += list.length > Math.min(...LIMITS) ? 1 : 0
          }
        })
      }),
      { numRuns: 300 }
    )
    for (const count of Object.values(seen)) expect(count).toBeGreaterThan(0)
  }, 240_000)
})
