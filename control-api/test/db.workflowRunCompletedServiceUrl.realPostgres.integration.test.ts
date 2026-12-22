import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { CONTROL_API_MIGRATIONS, initDb } from '../src/db.js'
import { WORKFLOW_APPROVAL_MEDIUM_DIRECTORY_USER_ID_MIGRATION } from '../src/migrations/workflowApprovalMediumDirectoryUserId.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.js'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

function databaseUrl(baseUrl: string, database: string): string {
  const value = new URL(baseUrl)
  value.pathname = `/${database}`
  return value.toString()
}

function quoteIdent(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

describeRealPostgres(
  'workflow.run.completed carries the Teams serviceUrl on real PostgreSQL',
  () => {
    let adminPool: Pool
    const pools: Pool[] = []
    const databases: string[] = []

    async function createDatabase(prefix: string): Promise<Pool> {
      if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
      const database = `${prefix}_${randomBytes(6).toString('hex')}`
      await adminPool.query(`CREATE DATABASE ${quoteIdent(database)}`)
      databases.push(database)
      const pool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
      pools.push(pool)
      return pool
    }

    async function runInitDb(pool: Pool): Promise<void> {
      await initDb({ connect: () => pool.connect() })
    }

    async function completeRun(
      pool: Pool,
      options: { serviceUrl?: string } = {}
    ): Promise<{ runId: string; payload: Record<string, unknown> }> {
      const approvalRequestId = randomUUID()
      const workflowRunId = randomUUID()
      const binding: Record<string, unknown> = {
        medium: 'teams',
        providerChannelId: `19:fixture-${randomUUID()}@thread.tacv2`,
        providerWorkspaceId: `fixture-tenant-${randomUUID()}`,
        ...(options.serviceUrl !== undefined ? { serviceUrl: options.serviceUrl } : {}),
      }
      const requestPayload = {
        metadata: {
          workflowTrigger: {
            conversationId: `fixture-conversation-${randomUUID()}`,
            providerBinding: binding,
          },
        },
      }
      await pool.query(
        `INSERT INTO workflow_approval_requests
         (id, recipe_namespace, recipe_name, expires_at, status, target_user_id, payload,
          idempotency_key)
       VALUES ($1, 'fixture-recipes', 'fixture-recipe', now() + interval '1 hour', 'approved',
               $2, $3::jsonb, $4)`,
        [
          approvalRequestId,
          randomUUID(),
          JSON.stringify(requestPayload),
          `fixture-approval-${approvalRequestId}`,
        ]
      )
      await pool.query(
        `INSERT INTO workflow_approval_trigger_intents
         (approval_request_id, trigger_namespace, trigger_name, trigger_caller_key)
       VALUES ($1, 'fixture-recipes', 'fixture-recipe', 'fixture-host')`,
        [approvalRequestId]
      )
      await pool.query(
        `INSERT INTO workflow_runs
         (run_id, recipe_namespace, recipe_name, phase, actor_type, trigger_source,
          approval_request_id)
       VALUES ($1, 'fixture-recipes', 'fixture-recipe', 'Running', 'user', 'onDemand', $2)`,
        [workflowRunId, approvalRequestId]
      )
      await pool.query(
        `UPDATE workflow_runs
          SET phase = 'Succeeded', completed_at = now(), updated_at = now()
        WHERE run_id = $1`,
        [workflowRunId]
      )
      const deliveries = await pool.query<{ payload: Record<string, unknown> }>(
        `SELECT payload
         FROM notification_deliveries
        WHERE dedupe_key = $1`,
        [`workflow.run.completed:${workflowRunId}:Succeeded`]
      )
      expect(deliveries.rows).toHaveLength(1)
      return { runId: workflowRunId, payload: deliveries.rows[0]!.payload }
    }

    beforeAll(() => {
      adminPool = new Pool({ connectionString: adminUrl })
    })

    afterAll(async () => {
      try {
        for (const pool of pools) await endPoolAndWaitForClients(pool)
        if (adminUrl) {
          for (const database of databases) {
            await waitForDatabaseConnectionsToClose(adminPool, database)
            await adminPool.query(`DROP DATABASE IF EXISTS ${quoteIdent(database)}`)
          }
        }
      } finally {
        await adminPool?.end()
      }
    })

    it('copies the origin serviceUrl when present and omits the field when absent', async () => {
      const pool = await createDatabase('serviceurl_fresh')
      await runInitDb(pool)

      const serviceUrl = `https://smba.trafficmanager.net/amer/fixture-${randomUUID()}/`
      const withAddress = await completeRun(pool, { serviceUrl })
      expect(withAddress.payload).toMatchObject({
        workflowRunId: withAddress.runId,
        providerMedium: 'teams',
        serviceUrl,
      })

      const noAddress = await completeRun(pool)
      expect(noAddress.payload).toMatchObject({
        workflowRunId: noAddress.runId,
        providerMedium: 'teams',
      })
      expect(Object.prototype.hasOwnProperty.call(noAddress.payload, 'serviceUrl')).toBe(false)
      expect(noAddress.payload.serviceUrl).toBeUndefined()
    }, 120_000)

    it('reinstalls the trigger on a database upgraded from 0166 with a legacy function and carries the address', async () => {
      const pool = await createDatabase('serviceurl_upgrade')
      await runInitDb(pool)

      await pool.query(`
      CREATE OR REPLACE FUNCTION public.notify_workflow_run_update() RETURNS trigger AS $$
      BEGIN
        PERFORM pg_notify('workflow_run_update', NEW.run_id::text);
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql
         SECURITY DEFINER
         SET search_path = pg_catalog;
    `)
      const legacyDefinition = await pool.query<{ definition: string }>(
        `SELECT pg_get_functiondef('public.notify_workflow_run_update()'::regprocedure) AS definition`
      )
      expect(legacyDefinition.rows[0]?.definition).not.toContain('serviceUrl')

      const receipt = await pool.query(
        'DELETE FROM schema_migrations WHERE version = $1 RETURNING version',
        [WORKFLOW_APPROVAL_MEDIUM_DIRECTORY_USER_ID_MIGRATION]
      )
      expect(receipt.rowCount).toBe(1)
      expect(
        CONTROL_API_MIGRATIONS.some(
          migration => migration.version === WORKFLOW_APPROVAL_MEDIUM_DIRECTORY_USER_ID_MIGRATION
        )
      ).toBe(true)

      await runInitDb(pool)
      const upgradedDefinition = await pool.query<{ definition: string }>(
        `SELECT pg_get_functiondef('public.notify_workflow_run_update()'::regprocedure) AS definition`
      )
      const definition = upgradedDefinition.rows[0]?.definition ?? ''
      expect(definition).toContain('serviceUrl')
      expect(definition).toContain('{metadata,workflowTrigger,providerBinding,serviceUrl}')
      const restoredReceipt = await pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM schema_migrations WHERE version = $1`,
        [WORKFLOW_APPROVAL_MEDIUM_DIRECTORY_USER_ID_MIGRATION]
      )
      expect(restoredReceipt.rows).toEqual([{ count: '1' }])

      const serviceUrl = `https://smba.trafficmanager.net/emea/fixture-${randomUUID()}/`
      const delivered = await completeRun(pool, { serviceUrl })
      expect(delivered.payload).toMatchObject({
        workflowRunId: delivered.runId,
        providerMedium: 'teams',
        serviceUrl,
      })
    }, 120_000)
  }
)
