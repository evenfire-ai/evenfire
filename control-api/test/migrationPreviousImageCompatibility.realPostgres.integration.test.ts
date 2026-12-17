import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Pool, type PoolClient } from 'pg'
import { initDb } from '../src/db.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip
/**
 * sha256 of dev's team writer: `createTeam` and `createTeamForUser`, the code this
 * test runs, as one slice of teams.ts. Only that slice is pinned, so other
 * functions in the file can change without the test running anything but dev's
 * writer.
 */
const PRE_D34_TEAMS_WRITER_SHA256 =
  '83aa2e9868be7618a049a5da5ce37d5598ddf0241b1e8364eb97c44a8535ada4'

/** From `export async function createTeam(` to the closing brace of `createTeamForUser`. */
function teamWriterSource(source: string): string {
  const start = source.indexOf('export async function createTeam(')
  const forUser = source.indexOf('export async function createTeamForUser(', start)
  const end = source.indexOf('\n}\n', forUser)
  if (start < 0 || forUser < 0 || end < 0) {
    throw new Error('the team writer was not found in teams.ts')
  }
  return source.slice(start, end + 2)
}

function databaseUrl(baseUrl: string, database: string): string {
  const value = new URL(baseUrl)
  value.pathname = `/${database}`
  return value.toString()
}

function quoteIdentifier(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

async function withDatabaseTransaction<T>(
  databasePool: Pool,
  work: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await databasePool.connect()
  try {
    await client.query('BEGIN')
    const result = await work(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

describeRealPostgres('D34 previous-image writer compatibility on real PostgreSQL', () => {
  const database = `control_api_d34_previous_${randomBytes(6).toString('hex')}`
  const connectionString = databaseUrl(
    adminUrl ?? 'postgresql://postgres@127.0.0.1/postgres',
    database
  )
  let adminPool: Pool
  let databasePool: Pool

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE ${quoteIdentifier(database)}`)
    databasePool = new Pool({ connectionString })
    await initDb({ connect: () => databasePool.connect() })
  })

  afterAll(async () => {
    try {
      vi.doUnmock('../src/db.js')
      vi.resetModules()
      await endPoolAndWaitForClients(databasePool)
      if (adminPool) {
        await adminPool.query(
          `SELECT pg_terminate_backend(pid)
           FROM pg_stat_activity
          WHERE datname = $1
            AND pid <> pg_backend_pid()`,
          [database]
        )
        await adminPool.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(database)}`)
      }
    } finally {
      await adminPool?.end()
    }
  })

  it("runs dev's team writer against the PR1 schema", async () => {
    const writerSource = teamWriterSource(
      readFileSync(new URL('../src/services/directory/teams.ts', import.meta.url), 'utf8')
    )
    expect(createHash('sha256').update(writerSource).digest('hex')).toBe(
      PRE_D34_TEAMS_WRITER_SHA256
    )

    const actualDb = await vi.importActual<typeof import('../src/db.js')>('../src/db.js')
    vi.doMock('../src/db.js', () => ({
      ...actualDb,
      pool: databasePool,
      withTransaction: <T>(work: (client: PoolClient) => Promise<T>) =>
        withDatabaseTransaction(databasePool, work),
    }))
    const { createTeamForUser } = await import('../src/services/directory/teams.js')

    const userId = randomUUID()
    await databasePool.query(
      `INSERT INTO users(id, email, name) VALUES ($1, $2, 'D34 previous writer')`,
      [userId, `d34-previous-${userId}@example.test`]
    )
    const team = await createTeamForUser(userId, 'D34 previous-image team')

    const membership = await databasePool.query<{ role: string; status: string }>(
      `SELECT role, status FROM team_members WHERE team_id = $1 AND user_id = $2`,
      [team.id, userId]
    )
    expect(membership.rows).toEqual([{ role: 'admin', status: 'active' }])
  })

  it('lets the runtime role delete a user and a team with a deleted membership', async () => {
    const userId = randomUUID()
    const teamId = randomUUID()
    await databasePool.query(
      `INSERT INTO users(id, email, name) VALUES ($1, $2, 'D34 runtime delete')`,
      [userId, `d34-runtime-delete-${userId}@example.test`]
    )
    await databasePool.query(`INSERT INTO teams(id, name) VALUES ($1, 'D34 runtime delete')`, [
      teamId,
    ])
    await databasePool.query(
      `INSERT INTO team_members(team_id, user_id, role, status)
       VALUES ($1, $2, 'member', 'deleted')`,
      [teamId, userId]
    )

    vi.resetModules()
    const actualDb = await vi.importActual<typeof import('../src/db.js')>('../src/db.js')
    vi.doMock('../src/db.js', () => ({
      ...actualDb,
      pool: databasePool,
      withTransaction: <T>(work: (client: PoolClient) => Promise<T>) =>
        withDatabaseTransaction(databasePool, async client => {
          await client.query('SET LOCAL ROLE control_api_runtime')
          return work(client)
        }),
    }))
    const [{ adminDeleteTeam }, { retireDesktopUser }] = await Promise.all([
      import('../src/services/directory/teams.js'),
      import('../src/services/directory/users.js'),
    ])

    expect(
      await retireDesktopUser(
        { kind: 'control_admin', controlAdminId: randomUUID() },
        userId,
        'runtime role delete',
        `runtime-delete-${userId}`,
        `runtime-delete-request-${userId}`
      )
    ).toMatchObject({ id: userId, outcome: 'deleted' })
    expect(await adminDeleteTeam(teamId)).toEqual({ ok: true, id: teamId })
    expect(await databasePool.query(`SELECT 1 FROM users WHERE id = $1`, [userId])).toMatchObject({
      rowCount: 0,
    })
    expect(await databasePool.query(`SELECT 1 FROM teams WHERE id = $1`, [teamId])).toMatchObject({
      rowCount: 0,
    })
  })

  it('R124: the previous image approval-medium account writes run on the 0167 schema', async () => {
    const userId = randomUUID()
    await databasePool.query(
      `INSERT INTO users(id, email, name) VALUES ($1, $2, 'previous image account writer')`,
      [userId, `previous-account-${userId}@example.test`]
    )
    const providerUserId = `sender-${randomUUID()}`
    const workspace = `fixture-tenant-${randomUUID()}`
    const channel = `19:fixture-${randomUUID()}@thread.tacv2`
    const ref = `channels/fixture-r124-${randomUUID()}`
    const inserted = await databasePool.query<{
      id: string
      provider_directory_user_id: string | null
    }>(
      `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
          communication_channel_ref, verified_at)
       VALUES ($1, 'teams', $2, $3, $4, $5, now())
       RETURNING id, provider_directory_user_id`,
      [userId, providerUserId, workspace, channel, ref]
    )
    expect(inserted.rowCount).toBe(1)
    expect(inserted.rows[0]?.provider_directory_user_id).toBeNull()

    const selected = await databasePool.query<{ user_id: string }>(
      `SELECT user_id
         FROM workflow_approval_medium_accounts
        WHERE medium = 'teams'
          AND provider_user_id = $1
          AND provider_workspace_id = $2
          AND provider_channel_id = $3
          AND disabled_at IS NULL`,
      [providerUserId, workspace, channel]
    )
    expect(selected.rows).toEqual([{ user_id: userId }])

    const disabled = await databasePool.query<{ disabled: boolean }>(
      `UPDATE workflow_approval_medium_accounts
          SET disabled_at = now(), updated_at = now()
        WHERE id = $1
        RETURNING disabled_at IS NOT NULL AS disabled`,
      [inserted.rows[0]!.id]
    )
    expect(disabled.rows).toEqual([{ disabled: true }])
  })

  describe('plugin SDK deliveries across the 0164 deploy', () => {
    // The previous image's writes to a plugin delivery, copied from the merged
    // head before the claimed medium (30c5e30d93). Its ack is the terminal
    // UPDATE of notificationDeliveryTerminalService.ts:176-396@30c5e30d93 with
    // the ack's SET clause (:47-51). Its claim writes the claimed row with the
    // SET of notificationDeliveryQueueService.ts:1043-1045@30c5e30d93, and
    // nothing else.
    const PREVIOUS_IMAGE_ACK_SQL = `UPDATE notification_deliveries
        SET status = 'sent', delivered_medium = $2
      WHERE id = $1
        AND event_type IN (
          'approval.requested',
          'approval.updated',
          'workflow.run.completed',
          'plugin_workload_sdk.notification'
        )
        AND status IN ('queued', 'retrying')
        AND (
          (
            event_type = 'approval.requested'
            AND EXISTS (
              SELECT 1
                FROM workflow_approval_medium_accounts wama
                JOIN workflow_approval_trigger_intents wati
                  ON wati.approval_request_id::text = notification_deliveries.payload->>'approvalRequestId'
                 AND wati.trigger_caller_key = $4
               WHERE (
                      wama.user_id::text = notification_deliveries.audience->>'userId'
                      OR EXISTS (
                        SELECT 1
                          FROM team_members tm
                         WHERE tm.team_id::text = notification_deliveries.audience->>'teamId'
                           AND tm.user_id = wama.user_id
                           AND tm.status = 'active'
                      )
                    )
                 AND wama.medium = $2
                 AND wama.provider_user_id = $6
                 AND ($5::text IS NULL OR wama.provider_workspace_id = $5)
                 AND wama.disabled_at IS NULL
                 AND (
                       (
                         $2 = 'telegram'
                         AND notification_deliveries.payload #>> '{metadata,workflowTrigger,providerBinding,medium}' = 'telegram'
                         AND notification_deliveries.payload #>> '{metadata,workflowTrigger,providerBinding,providerChannelId}' = $3
                       )
                       OR (
                         -- Case 2: telegram approval without a binding, delivered
                         -- to the user's preferred/default account channel.
                         $2 = 'telegram'
                         AND notification_deliveries.payload #>> '{metadata,workflowTrigger,providerBinding,providerChannelId}' IS NULL
                         AND wama.provider_channel_id = $3
                       )
                       OR (
                         $2 <> 'telegram'
                         AND notification_deliveries.payload #>> '{metadata,workflowTrigger,providerBinding,medium}' = $2
                         AND notification_deliveries.payload #>> '{metadata,workflowTrigger,providerBinding,providerChannelId}' = $3
                         AND notification_deliveries.payload #>> '{metadata,workflowTrigger,providerBinding,providerWorkspaceId}' = $5
                         AND wama.provider_channel_id = $3
                         -- A Slack binding with a ref is acknowledged
                         -- through identities (clause below).
                         AND (
                               $2 <> 'slack'
                               OR NULLIF(notification_deliveries.payload #>> '{metadata,workflowTrigger,providerBinding,communicationChannelRef}', '') IS NULL
                             )
                       )
                     )
            )
          )
          OR (
            event_type = 'approval.updated'
            AND EXISTS (
              SELECT 1
                FROM workflow_approval_requests war
                JOIN workflow_approval_medium_accounts wama
                  ON (
                       wama.user_id::text = notification_deliveries.audience->>'userId'
                       OR EXISTS (
                         SELECT 1
                           FROM team_members tm
                          WHERE tm.team_id::text = notification_deliveries.audience->>'teamId'
                            AND tm.user_id = wama.user_id
                            AND tm.status = 'active'
                       )
                     )
                 AND wama.medium = $2
                 AND wama.provider_user_id = $6
                 AND ($5::text IS NULL OR wama.provider_workspace_id = $5)
                 AND wama.disabled_at IS NULL
                JOIN workflow_approval_trigger_intents wati
                  ON wati.approval_request_id = war.id
                 AND wati.trigger_caller_key = $4
               WHERE war.id::text = notification_deliveries.payload->>'approvalRequestId'
                 AND war.status IN ('approved', 'denied', 'cancelled', 'expired', 'consumed')
                 AND notification_deliveries.payload->>'status' IN ('approved', 'denied', 'cancelled', 'expired', 'consumed')
                 AND (
                       (
                         $2 = 'telegram'
                         AND war.payload #>> '{metadata,workflowTrigger,providerBinding,medium}' = 'telegram'
                         AND war.payload #>> '{metadata,workflowTrigger,providerBinding,providerChannelId}' = $3
                       )
                       OR (
                         -- Case 2: telegram approval.updated without a binding,
                         -- delivered to the user's preferred/default account channel.
                         $2 = 'telegram'
                         AND war.payload #>> '{metadata,workflowTrigger,providerBinding,providerChannelId}' IS NULL
                         AND wama.provider_channel_id = $3
                       )
                       OR (
                         $2 <> 'telegram'
                         AND war.payload #>> '{metadata,workflowTrigger,providerBinding,medium}' = $2
                         AND war.payload #>> '{metadata,workflowTrigger,providerBinding,providerChannelId}' = $3
                         AND war.payload #>> '{metadata,workflowTrigger,providerBinding,providerWorkspaceId}' = $5
                         AND wama.provider_channel_id = $3
                         AND (
                               $2 <> 'slack'
                               OR NULLIF(war.payload #>> '{metadata,workflowTrigger,providerBinding,communicationChannelRef}', '') IS NULL
                             )
                       )
                     )
            )
          )
          OR (
            event_type = 'workflow.run.completed'
            AND EXISTS (
              SELECT 1
                FROM workflow_approval_medium_accounts wama
                JOIN workflow_approval_trigger_intents wati
                  ON wati.approval_request_id::text = notification_deliveries.payload->>'approvalRequestId'
                 AND wati.trigger_caller_key = $4
                JOIN workflow_runs wr
                  ON wr.run_id::text = notification_deliveries.payload->>'workflowRunId'
                 AND wr.approval_request_id::text = notification_deliveries.payload->>'approvalRequestId'
                 AND wr.phase = notification_deliveries.payload->>'phase'
               WHERE (
                      wama.user_id::text = notification_deliveries.audience->>'userId'
                      OR EXISTS (
                        SELECT 1
                          FROM team_members tm
                         WHERE tm.team_id::text = notification_deliveries.audience->>'teamId'
                           AND tm.user_id = wama.user_id
                           AND tm.status = 'active'
                      )
                    )
                 AND wama.medium = $2
                 AND wama.provider_user_id = $6
                 AND ($5::text IS NULL OR wama.provider_workspace_id = $5)
                 AND wama.disabled_at IS NULL
                 AND wr.phase IN ('Succeeded', 'Failed', 'Canceled')
                 AND notification_deliveries.payload->>'providerMedium' = wama.medium
                 AND (
                       NULLIF(notification_deliveries.payload->>'providerWorkspaceId', '') IS NULL
                       OR wama.provider_workspace_id = notification_deliveries.payload->>'providerWorkspaceId'
                     )
                 AND (
                       (
                         $2 = 'telegram'
                         AND notification_deliveries.payload->>'providerChannelId' = $3
                       )
                       OR (
                         $2 <> 'telegram'
                         AND notification_deliveries.payload->>'providerChannelId' = wama.provider_channel_id
                         AND wama.provider_channel_id = $3
                         AND (
                               $2 <> 'slack'
                               OR NOT EXISTS (
                                 SELECT 1
                                   FROM workflow_approval_requests war
                                  WHERE war.id::text = notification_deliveries.payload->>'approvalRequestId'
                                    AND NULLIF(war.payload #>> '{metadata,workflowTrigger,providerBinding,communicationChannelRef}', '') IS NOT NULL
                               )
                             )
                       )
                     )
            )
          )
          OR (
            -- A Slack conversational delivery whose binding carries its
            -- CommunicationChannel ref was claimed through an identity.
            -- Acknowledge and fail match any active identity of the audience
            -- whose provider account is the caller's value, in the binding
            -- conversation and workspace, for the Host whose trigger intent
            -- created the approval.
            $2 = 'slack'
            AND event_type IN ('approval.requested', 'approval.updated', 'workflow.run.completed')
            AND EXISTS (
              SELECT 1
                FROM workflow_approval_requests war
                JOIN workflow_approval_trigger_intents wati
                  ON wati.approval_request_id = war.id
                 AND wati.trigger_caller_key = $4
                JOIN external_channel_identities i
                  ON (
                       i.user_id::text = notification_deliveries.audience->>'userId'
                       OR EXISTS (
                         SELECT 1
                           FROM team_members tm
                          WHERE tm.team_id::text = notification_deliveries.audience->>'teamId'
                            AND tm.user_id = i.user_id
                            AND tm.status = 'active'
                       )
                     )
                 AND i.medium = 'slack'
                 AND i.disabled_at IS NULL
                 AND i.provider_account_id = $6
                 AND i.provider_scope_id = war.payload #>> '{metadata,workflowTrigger,providerBinding,providerWorkspaceId}'
               WHERE war.id::text = notification_deliveries.payload->>'approvalRequestId'
                 AND war.payload #>> '{metadata,workflowTrigger,providerBinding,medium}' = 'slack'
                 AND NULLIF(war.payload #>> '{metadata,workflowTrigger,providerBinding,communicationChannelRef}', '') IS NOT NULL
                 AND war.payload #>> '{metadata,workflowTrigger,providerBinding,providerChannelId}' = $3
                 AND war.payload #>> '{metadata,workflowTrigger,providerBinding,providerWorkspaceId}' = $5
            )
          )
          OR (
            event_type = 'plugin_workload_sdk.notification'
            AND EXISTS (
              SELECT 1
                FROM workflow_approval_medium_accounts wama
               WHERE wama.user_id::text = notification_deliveries.audience->>'userId'
                 AND wama.medium = $2
                 AND wama.provider_user_id = $6
                 AND wama.provider_channel_id = $3
                 AND ($5::text IS NULL OR wama.provider_workspace_id = $5)
                 AND wama.disabled_at IS NULL
            )
          )
        )
      RETURNING id, event_type AS "eventType", payload->>'notificationId' AS "notificationId"`
    const PREVIOUS_IMAGE_CLAIM_WRITE_SQL = `UPDATE notification_deliveries
        SET status = 'retrying',
            attempts = attempts + 1,
            next_attempt_at = NOW() + INTERVAL '30 seconds'
      WHERE id = $1`
    const HOST = 'previous-image-host'

    type Medium = 'slack' | 'telegram' | 'teams'
    type Account = {
      medium: Medium
      providerUserId: string
      providerChannelId: string
      providerWorkspaceId: string | null
      communicationChannelRef: string | null
    }

    it('the previous image acks a delivery the new claim wrote; after its claim, an ack matches only the stale medium, with Slack needing an owned, active stale channel and Teams its owned channel ref', async () => {
      vi.resetModules()
      const actualDb = await vi.importActual<typeof import('../src/db.js')>('../src/db.js')
      vi.doMock('../src/db.js', () => ({
        ...actualDb,
        pool: databasePool,
        corePool: databasePool,
        withTransaction: <T>(work: (client: PoolClient) => Promise<T>) =>
          withDatabaseTransaction(databasePool, work),
      }))
      const [
        { config },
        { enqueuePluginWorkloadSdkNotification },
        queue,
        terminal,
        { externalChannelMediumAdapterFor },
      ] = await Promise.all([
        import('../src/config.js'),
        import('../src/services/notificationEmitter.js'),
        import('../src/services/notificationDeliveryQueueService.js'),
        import('../src/services/notificationDeliveryTerminalService.js'),
        import('../src/services/externalChannelMediumAdapters.js'),
      ])
      const db = databasePool as unknown as import('../src/db.js').DbClient
      const previousDesktopFirst = config.notificationsDesktopFirstEnabled
      // With desktop-first off a plugin delivery is claimable at once.
      config.notificationsDesktopFirstEnabled = false
      try {
        /** One opted-in user with a Slack, a Telegram and a Teams row, and one
         * plugin delivery claimed by the new claim through `claimMedium`. */
        const claimedDelivery = async (claimMedium: Medium) => {
          const tag = randomBytes(4).toString('hex')
          const userId = randomUUID()
          await databasePool.query(
            `INSERT INTO users(id, email, name) VALUES ($1, $2, 'previous image plugin')`,
            [userId, `previous-plugin-${tag}@example.test`]
          )
          await databasePool.query(
            `INSERT INTO user_notification_preferences
               (user_id, preferred_medium, preferred_account_id, channel_fallback_enabled)
             VALUES ($1::uuid, $2, NULL, true)`,
            [userId, claimMedium]
          )
          const accounts: Record<Medium, Account> = {
            slack: {
              medium: 'slack',
              providerUserId: `U-prev-${tag}`,
              providerChannelId: `D-prev-${tag}`,
              providerWorkspaceId: 'T-PREV',
              communicationChannelRef: `channels/prev-${tag}`,
            },
            telegram: {
              medium: 'telegram',
              providerUserId: `tg-prev-${tag}`,
              providerChannelId: `tg-prev-${tag}`,
              providerWorkspaceId: null,
              communicationChannelRef: null,
            },
            teams: {
              medium: 'teams',
              providerUserId: `aad-prev-${tag}`,
              providerChannelId: `19:prev-${tag}@thread.tacv2`,
              providerWorkspaceId: 'tenant-prev',
              communicationChannelRef: `channels/prev-teams-${tag}`,
            },
          }
          for (const account of Object.values(accounts)) {
            await databasePool.query(
              `INSERT INTO workflow_approval_medium_accounts
                 (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
                  communication_channel_ref, verified_at)
               VALUES ($1, $2, $3, $4, $5, $6, now())`,
              [
                userId,
                account.medium,
                account.providerUserId,
                account.providerWorkspaceId,
                account.providerChannelId,
                account.communicationChannelRef,
              ]
            )
          }
          const notificationId = randomUUID()
          await enqueuePluginWorkloadSdkNotification(db, {
            notificationId,
            recipeNamespace: 'sandbox-recipes',
            recipeName: 'recipe',
            callerRef: 'sandbox-recipes/recipe',
            eventType: 'recipe.notice',
            userRef: userId,
            title: 'Fixture notice',
            body: 'Fixture body',
          })
          const produced = await databasePool.query<{ id: string }>(
            `SELECT id FROM notification_deliveries WHERE dedupe_key = $1`,
            [`${notificationId}:plugin_workload_sdk.notification`]
          )
          expect(produced.rows).toHaveLength(1)
          const id = produced.rows[0].id
          const claimAccount = accounts[claimMedium]
          const claimed = await queue.claimNotificationDeliveries({
            medium: claimMedium,
            hostRef: HOST,
            adapter: externalChannelMediumAdapterFor(claimMedium),
            providerChannelIds: claimMedium === 'slack' ? [] : [claimAccount.providerChannelId],
            providerWorkspaceId: claimAccount.providerWorkspaceId ?? undefined,
            communicationChannelRef: claimAccount.communicationChannelRef ?? undefined,
            limit: 10,
            db,
          })
          expect(claimed.map(row => row.id)).toEqual([id])
          return { id, accounts }
        }
        const state = async (id: string) =>
          (
            await databasePool.query<{
              status: string
              attempts: number
              claimedMedium: string | null
              claimedRef: string | null
            }>(
              `SELECT status, attempts, claimed_medium AS "claimedMedium",
                      claimed_communication_channel_ref AS "claimedRef"
                 FROM notification_deliveries WHERE id = $1`,
              [id]
            )
          ).rows[0]
        // The CommunicationChannels the acking Host owns.
        const ownedRefs = new Set<string>()
        const ownsCommunicationChannel = vi.fn(async (ref: string) => ownedRefs.has(ref))
        const terminalValues = (id: string, account: Account) => ({
          id,
          medium: account.medium,
          providerUserId: account.providerUserId,
          providerChannelId: account.providerChannelId,
          providerWorkspaceId: account.providerWorkspaceId,
          hostRef: HOST,
          ownsCommunicationChannel,
          adapter: externalChannelMediumAdapterFor(account.medium),
        })
        const newAck = (id: string, account: Account) =>
          terminal.acknowledgeNotificationDelivery(terminalValues(id, account), db)
        const previousClaim = (id: string) =>
          databasePool.query(PREVIOUS_IMAGE_CLAIM_WRITE_SQL, [id])

        // The previous image's ack of a delivery the new claim wrote: 204.
        const written = await claimedDelivery('slack')
        expect(await state(written.id)).toEqual({
          status: 'retrying',
          attempts: 1,
          claimedMedium: 'slack',
          claimedRef: written.accounts.slack.communicationChannelRef,
        })
        const slack = written.accounts.slack
        const previousAck = await databasePool.query(PREVIOUS_IMAGE_ACK_SQL, [
          written.id,
          slack.medium,
          slack.providerChannelId,
          HOST,
          slack.providerWorkspaceId,
          slack.providerUserId,
        ])
        expect(previousAck.rowCount).toBe(1)
        expect(await state(written.id)).toMatchObject({ status: 'sent' })

        // The previous image re-claims a Slack-claimed delivery: the stale
        // medium stays 'slack', so Telegram and Teams acks are refused.
        const staleSlack = await claimedDelivery('slack')
        await previousClaim(staleSlack.id)
        expect(await state(staleSlack.id)).toEqual({
          status: 'retrying',
          attempts: 2,
          claimedMedium: 'slack',
          claimedRef: staleSlack.accounts.slack.communicationChannelRef,
        })
        expect(await newAck(staleSlack.id, staleSlack.accounts.telegram)).toBe(false)
        expect(await newAck(staleSlack.id, staleSlack.accounts.teams)).toBe(false)
        expect(await state(staleSlack.id)).toMatchObject({ status: 'retrying', attempts: 2 })
        expect(ownsCommunicationChannel).not.toHaveBeenCalled()

        // Through Slack, the stale channel binds the ack: refused while the
        // caller does not own it, or while its row is projected or disabled.
        const staleRef = staleSlack.accounts.slack.communicationChannelRef!
        const staleRow = (assignments: string) =>
          databasePool.query(
            `UPDATE workflow_approval_medium_accounts SET ${assignments}
              WHERE medium = 'slack' AND communication_channel_ref = $1`,
            [staleRef]
          )
        const slackAck = () => newAck(staleSlack.id, staleSlack.accounts.slack)
        expect(await slackAck()).toBe(false)
        ownedRefs.add(staleRef)
        await staleRow('projected = true')
        expect(await slackAck()).toBe(false)
        await staleRow('projected = false, disabled_at = now()')
        expect(await slackAck()).toBe(false)
        expect(ownsCommunicationChannel.mock.calls).toEqual([[staleRef], [staleRef], [staleRef]])
        expect(await state(staleSlack.id)).toMatchObject({ status: 'retrying', attempts: 2 })
        // Witness: owned, active and code-confirmed, the same Slack ack succeeds.
        await staleRow('disabled_at = NULL')
        expect(await slackAck()).toBe(true)
        expect(await state(staleSlack.id)).toMatchObject({ status: 'sent' })

        // A stale medium equal to the body's: 204, for Telegram and for Teams.
        for (const medium of ['telegram', 'teams'] as const) {
          const stale = await claimedDelivery(medium)
          await previousClaim(stale.id)
          expect({ medium, row: await state(stale.id) }).toEqual({
            medium,
            row: {
              status: 'retrying',
              attempts: 2,
              claimedMedium: medium,
              claimedRef: medium === 'teams' ? stale.accounts.teams.communicationChannelRef : null,
            },
          })
          if (medium === 'teams') ownedRefs.add(stale.accounts.teams.communicationChannelRef!)
          expect({ medium, acked: await newAck(stale.id, stale.accounts[medium]) }).toEqual({
            medium,
            acked: true,
          })
        }

        // A stale 'teams' and a Telegram body: refused; the Teams ack of the
        // same delivery is the witness.
        const staleTeams = await claimedDelivery('teams')
        await previousClaim(staleTeams.id)
        expect(await newAck(staleTeams.id, staleTeams.accounts.telegram)).toBe(false)
        ownedRefs.add(staleTeams.accounts.teams.communicationChannelRef!)
        expect(await newAck(staleTeams.id, staleTeams.accounts.teams)).toBe(true)
      } finally {
        config.notificationsDesktopFirstEnabled = previousDesktopFirst
      }
    })
  })
})
