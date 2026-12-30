/**
 * Consuming an approval re-reads memberships, grants and the allowlist under its own locks, with
 * its own queries. This holds those queries equal to the workflow access of the person who decided,
 * over generated states: a decision for a team is consumable exactly while that team is one of the
 * decider's approval teams, and a decision for a user exactly while they hold the direct grant.
 *
 * States, requests and decisions are written in a transaction that is always rolled back; requests
 * and decisions by the production writers.
 *
 *   CONTROL_API_REAL_PG_ADMIN_URL=postgres://<user>:<pass>@<host>:5432 npm test -- \
 *     test/services.workflowApprovalConsume.accessModel.realPostgres.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import type { DbClient } from '../src/db.js'
import { initDb } from '../src/db.js'
import {
  type ApprovalTarget,
  resolveWorkflowAccess,
} from '../src/services/access/workflowAccess.js'
import {
  ApprovalConsumeError,
  consumeApprovalForTrigger,
  createApprovalRequest,
  recordDecision,
} from '../src/services/userApprovalRequestService.js'
import { seedControlAdmin } from './fixtures/contextAllowlist.js'
import {
  RECIPE,
  type WorkflowAccessState,
  workflowAccessStateArb,
} from './fixtures/workflowAccessModel.js'
import { writeWorkflowAccessState } from './helpers/hostAccessRows.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'

const testDb = vi.hoisted(() => ({ client: undefined as import('pg').PoolClient | undefined }))

// The writers open their own transaction: here it is part of the one that is rolled back.
vi.mock('../src/db.js', async () => {
  const actual = await vi.importActual<typeof import('../src/db.js')>('../src/db.js')
  return {
    ...actual,
    withTransaction: (work: (db: DbClient) => Promise<unknown>) => {
      const client = testDb.client
      if (!client) throw new Error('no test transaction')
      return work({ query: (text, values) => client.query(text, values) })
    },
  }
})
// It would read the uncommitted request from another connection.
vi.mock('../src/services/tracing/workflowApprovalTraceProjector.js', async importOriginal => ({
  ...(await importOriginal<object>()),
  enqueueWorkflowApprovalTraceProjection: () => {},
}))

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

const CALLER = 'host-under-test'

describeRealPostgres(
  'Consuming an approval agrees with the workflow access (real Postgres)',
  () => {
    const database = `control_api_consume_model_${randomUUID().replace(/-/g, '')}`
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

    async function withState(
      state: WorkflowAccessState,
      work: (db: DbClient) => Promise<void>
    ): Promise<void> {
      const client: PoolClient = await dbPool.connect()
      try {
        await client.query('BEGIN')
        testDb.client = client
        const db: DbClient = { query: (text, values) => client.query(text, values) }
        await writeWorkflowAccessState(db, state, operator)
        await work(db)
      } finally {
        testDb.client = undefined
        await client.query('ROLLBACK')
        client.release()
      }
    }

    /** The code the consume fails with, or null when it consumes. */
    async function consumeApproved(
      db: DbClient,
      decider: string,
      target: ApprovalTarget,
      requesterUserId?: string
    ): Promise<string | null> {
      const created = await createApprovalRequest({
        recipeNamespace: RECIPE.namespace,
        recipeName: RECIPE.name,
        targetUserId: 'userId' in target ? target.userId : undefined,
        targetTeamId: 'teamId' in target ? target.teamId : undefined,
        payload: {
          message: 'Approve this trigger',
          metadata: {
            workflowTrigger: {
              namespace: RECIPE.namespace,
              name: RECIPE.name,
              caller: CALLER,
              ...(requesterUserId ? { requesterUserId } : {}),
            },
          },
        },
        idempotencyKey: randomUUID(),
      })
      if (!('id' in created)) throw new Error('the request was not created')
      expect(
        await recordDecision(
          created.id,
          'approve',
          { userId: decider, ...('teamId' in target ? { teamId: target.teamId } : {}) },
          undefined,
          undefined,
          db
        )
      ).toMatchObject({ ok: true })
      try {
        await consumeApprovalForTrigger(
          {
            approvalRequestId: created.id,
            recipeNamespace: RECIPE.namespace,
            recipeName: RECIPE.name,
            callerKey: CALLER,
            correlationId: 'consume-model',
          },
          db
        )
        return null
      } catch (err) {
        if (err instanceof ApprovalConsumeError) return err.code
        throw err
      }
    }

    it('over generated memberships, grants and allowlists', async () => {
      const seen = { team: { yes: 0, no: 0 }, user: { yes: 0, no: 0 } }
      await fc.assert(
        fc.asyncProperty(workflowAccessStateArb, async state => {
          await withState(state, async db => {
            // The consume does not look at the lifecycle of the decider, which the access does.
            for (const { id: decider } of state.users.filter(u => u.lifecycle === 'active')) {
              const access = await resolveWorkflowAccess(db, decider, RECIPE)

              const asUser = await consumeApproved(db, decider, { userId: decider })
              expect({ decider, consumed: asUser === null }).toEqual({
                decider,
                consumed: access.direct,
              })
              seen.user[asUser === null ? 'yes' : 'no']++

              for (const teamId of state.teams) {
                for (const requester of [undefined, decider]) {
                  const asTeam = await consumeApproved(db, decider, { teamId }, requester)
                  expect({ teamId, consumed: asTeam === null }).toEqual({
                    teamId,
                    consumed: access.approvalTeams.some(t => t.teamId === teamId),
                  })
                  seen.team[asTeam === null ? 'yes' : 'no']++
                }
              }
            }
          })
        }),
        { numRuns: 300 }
      )
      for (const { yes, no } of [seen.team, seen.user]) {
        expect(yes).toBeGreaterThan(0)
        expect(no).toBeGreaterThan(0)
      }
    }, 120_000)
  }
)
