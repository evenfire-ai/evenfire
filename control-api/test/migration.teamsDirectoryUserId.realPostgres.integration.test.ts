import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import { CONTROL_API_MIGRATIONS, initDb } from '../src/db.js'
import {
  WORKFLOW_APPROVAL_MEDIUM_DIRECTORY_USER_ID_MIGRATION,
  applyWorkflowApprovalMediumDirectoryUserId,
} from '../src/migrations/workflowApprovalMediumDirectoryUserId.js'
import { rootLogger } from '../src/observability/logger.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.js'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip
const OLD_ROW_TIME = '2026-01-02T03:04:05Z'

type AccountSnapshot = {
  id: string
  user_id: string
  medium: string
  provider_user_id: string
  provider_workspace_id: string | null
  provider_channel_id: string | null
  communication_channel_ref: string | null
  provider_directory_user_id: string | null
  disabled_at: string | null
  updated_at: string
}

type PreferenceSnapshot = {
  user_id: string
  preferred_medium: string | null
  preferred_account_id: string | null
  updated_at: string
}

function databaseUrl(baseUrl: string, database: string): string {
  const value = new URL(baseUrl)
  value.pathname = `/${database}`
  return value.toString()
}

function quoteIdent(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

const migration0167 = () => {
  const migration = CONTROL_API_MIGRATIONS.find(
    candidate => candidate.version === WORKFLOW_APPROVAL_MEDIUM_DIRECTORY_USER_ID_MIGRATION
  )
  if (!migration) throw new Error('0167 is not registered')
  return migration
}

describeRealPostgres('0167 Teams directory user id migration on real PostgreSQL', () => {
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

  // A database as it stands before 0167 ran: initDb runs every migration with
  // 0167's body replaced by nothing, then its receipt is removed so the next
  // initDb applies the real body.
  async function databaseWithout0167(prefix: string): Promise<Pool> {
    const pool = await createDatabase(prefix)
    const migration = migration0167()
    const realApply = migration.apply
    migration.apply = async () => {}
    try {
      await runInitDb(pool)
    } finally {
      migration.apply = realApply
    }
    await pool.query('DELETE FROM schema_migrations WHERE version = $1', [migration.version])
    return pool
  }

  async function insertUser(pool: Pool): Promise<string> {
    const id = randomUUID()
    await pool.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, 'fixture user')`, [
      id,
      `fixture-${id}@example.test`,
    ])
    return id
  }

  async function insertAccount(
    pool: Pool,
    row: {
      userId: string
      medium: 'slack' | 'teams' | 'telegram'
      providerUserId: string
      workspace: string | null
      channel: string | null
      ref: string | null
      providerDirectoryUserId?: string | null
      disabledAt?: string | null
      updatedAt?: string
    }
  ): Promise<string> {
    const columns = [
      'user_id',
      'medium',
      'provider_user_id',
      'provider_workspace_id',
      'provider_channel_id',
      'communication_channel_ref',
      'verified_at',
      'created_at',
      'updated_at',
      'disabled_at',
    ]
    const values: unknown[] = [
      row.userId,
      row.medium,
      row.providerUserId,
      row.workspace,
      row.channel,
      row.ref,
      OLD_ROW_TIME,
      OLD_ROW_TIME,
      row.updatedAt ?? OLD_ROW_TIME,
      row.disabledAt ?? null,
    ]
    if (row.providerDirectoryUserId !== undefined) {
      columns.push('provider_directory_user_id')
      values.push(row.providerDirectoryUserId)
    }
    const placeholders = values.map((_, index) => `$${index + 1}`).join(', ')
    const result = await pool.query<{ id: string }>(
      `INSERT INTO workflow_approval_medium_accounts (${columns.join(', ')})
       VALUES (${placeholders})
       RETURNING id`,
      values
    )
    return result.rows[0]!.id
  }

  async function insertPreference(
    pool: Pool,
    userId: string,
    medium: 'slack' | 'teams' | 'telegram',
    accountId: string
  ): Promise<void> {
    await pool.query(
      `INSERT INTO user_notification_preferences
         (user_id, preferred_medium, preferred_account_id, channel_fallback_enabled, updated_at)
       VALUES ($1, $2, $3, true, $4::timestamptz)`,
      [userId, medium, accountId, OLD_ROW_TIME]
    )
  }

  async function accountRows(pool: Pool): Promise<AccountSnapshot[]> {
    const result = await pool.query<AccountSnapshot>(
      `SELECT id, user_id, medium, provider_user_id, provider_workspace_id,
              provider_channel_id, communication_channel_ref, provider_directory_user_id,
              to_char(disabled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS disabled_at,
              to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
         FROM workflow_approval_medium_accounts
        ORDER BY id`
    )
    return result.rows
  }

  async function preferenceRows(pool: Pool): Promise<PreferenceSnapshot[]> {
    const result = await pool.query<PreferenceSnapshot>(
      `SELECT user_id, preferred_medium, preferred_account_id,
              to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
         FROM user_notification_preferences
        ORDER BY user_id`
    )
    return result.rows
  }

  async function indexPredicates(
    pool: Pool
  ): Promise<Array<{ name: string; predicate: string | null }>> {
    const result = await pool.query<{ name: string; predicate: string | null }>(
      `SELECT index_class.relname AS name,
              pg_get_expr(index_meta.indpred, index_meta.indrelid) AS predicate
         FROM pg_index index_meta
         JOIN pg_class index_class ON index_class.oid = index_meta.indexrelid
        WHERE index_class.relname IN (
          'idx_wama_active_provider_identity',
          'idx_wama_active_provider_channel_identity'
        )
        ORDER BY index_class.relname`
    )
    return result.rows
  }

  async function sqlStateOf(promise: Promise<unknown>): Promise<string | undefined> {
    return promise.then(
      () => undefined,
      (error: unknown) => (error as { code?: string }).code
    )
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

  it('adds provider_directory_user_id and moves Slack and Teams into the per-channel active account index', async () => {
    const pool = await createDatabase('mig0167_fresh')
    await runInitDb(pool)

    const receipt = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM schema_migrations WHERE version = $1`,
      [WORKFLOW_APPROVAL_MEDIUM_DIRECTORY_USER_ID_MIGRATION]
    )
    expect(receipt.rows).toEqual([{ count: '1' }])

    const columns = await pool.query<{
      column_name: string
      data_type: string
      is_nullable: string
      column_default: string | null
    }>(
      `SELECT column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'workflow_approval_medium_accounts'
          AND column_name = 'provider_directory_user_id'`
    )
    expect(columns.rows).toEqual([
      {
        column_name: 'provider_directory_user_id',
        data_type: 'text',
        is_nullable: 'YES',
        column_default: null,
      },
    ])
    expect(await indexPredicates(pool)).toEqual([
      {
        name: 'idx_wama_active_provider_channel_identity',
        predicate:
          "((disabled_at IS NULL) AND (medium = ANY (ARRAY['slack'::text, 'teams'::text])))",
      },
      {
        name: 'idx_wama_active_provider_identity',
        predicate:
          "((disabled_at IS NULL) AND (medium <> ALL (ARRAY['slack'::text, 'teams'::text])))",
      },
    ])

    const userId = await insertUser(pool)
    const teamsObjectId = randomUUID()
    const teams = {
      userId,
      medium: 'teams' as const,
      providerUserId: `sender-${randomUUID()}`,
      workspace: `fixture-tenant-${randomUUID()}`,
      channel: `19:fixture-${randomUUID()}@thread.tacv2`,
      ref: `channels/fixture-teams-${randomUUID()}`,
    }
    await insertAccount(pool, { ...teams, providerDirectoryUserId: teamsObjectId })
    expect(
      await sqlStateOf(insertAccount(pool, { ...teams, providerDirectoryUserId: teamsObjectId }))
    ).toBe('23505')

    const slack = {
      userId,
      medium: 'slack' as const,
      providerUserId: `U-fixture-${randomUUID()}`,
      workspace: `T-fixture-${randomUUID()}`,
      channel: `C-fixture-${randomUUID()}`,
      ref: `channels/fixture-slack-${randomUUID()}`,
    }
    await insertAccount(pool, slack)
    expect(await sqlStateOf(insertAccount(pool, slack))).toBe('23505')

    const telegram = {
      userId,
      medium: 'telegram' as const,
      providerUserId: `tg-fixture-${randomUUID()}`,
      workspace: null,
      channel: `tg-chat-${randomUUID()}`,
      ref: null,
    }
    await insertAccount(pool, telegram)
    expect(await sqlStateOf(insertAccount(pool, telegram))).toBe('23505')
  }, 120_000)

  it('disables active Teams rows without a directory user id, clears their preferences, logs counts, and a second run changes nothing', async () => {
    const pool = await databaseWithout0167('mig0167_upgrade')

    const columnBefore = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'workflow_approval_medium_accounts'
          AND column_name = 'provider_directory_user_id'`
    )
    expect(columnBefore.rows).toEqual([{ count: '0' }])
    expect(await indexPredicates(pool)).toEqual([
      {
        name: 'idx_wama_active_provider_channel_identity',
        predicate: "((disabled_at IS NULL) AND (medium = 'slack'::text))",
      },
      {
        name: 'idx_wama_active_provider_identity',
        predicate: "((disabled_at IS NULL) AND (medium <> 'slack'::text))",
      },
    ])

    const userTeamsMissing1 = await insertUser(pool)
    const userTeamsMissing2 = await insertUser(pool)
    const userTeamsMissingUnpreferred = await insertUser(pool)
    const userTeamsAlreadyDisabled = await insertUser(pool)
    const userSlack = await insertUser(pool)
    const userTelegram = await insertUser(pool)

    const teamsMissing1 = await insertAccount(pool, {
      userId: userTeamsMissing1,
      medium: 'teams',
      providerUserId: `sender-${randomUUID()}`,
      workspace: 'fixture-tenant',
      channel: '19:fixture-thread@thread.tacv2',
      ref: 'channels/fixture-teams-1',
    })
    const teamsMissing2 = await insertAccount(pool, {
      userId: userTeamsMissing2,
      medium: 'teams',
      providerUserId: `sender-${randomUUID()}`,
      workspace: 'fixture-tenant',
      channel: '19:fixture-thread@thread.tacv2',
      ref: 'channels/fixture-teams-2',
    })
    const teamsMissingUnpreferred = await insertAccount(pool, {
      userId: userTeamsMissingUnpreferred,
      medium: 'teams',
      providerUserId: `sender-${randomUUID()}`,
      workspace: 'fixture-tenant',
      channel: '19:fixture-unpreferred@thread.tacv2',
      ref: 'channels/fixture-teams-3',
    })
    const teamsAlreadyDisabled = await insertAccount(pool, {
      userId: userTeamsAlreadyDisabled,
      medium: 'teams',
      providerUserId: `sender-${randomUUID()}`,
      workspace: 'fixture-tenant',
      channel: '19:fixture-old@thread.tacv2',
      ref: 'channels/fixture-teams-4',
      disabledAt: '2026-01-01T00:00:00Z',
    })
    const slackAccount = await insertAccount(pool, {
      userId: userSlack,
      medium: 'slack',
      providerUserId: `U-fixture-${randomUUID()}`,
      workspace: 'T-fixture',
      channel: 'C-fixture',
      ref: 'channels/fixture-slack',
    })
    const telegramAccount = await insertAccount(pool, {
      userId: userTelegram,
      medium: 'telegram',
      providerUserId: `tg-fixture-${randomUUID()}`,
      workspace: null,
      channel: 'tg-fixture-chat',
      ref: null,
    })
    await insertPreference(pool, userTeamsMissing1, 'teams', teamsMissing1)
    await insertPreference(pool, userTeamsMissing2, 'teams', teamsMissing2)
    await insertPreference(pool, userSlack, 'slack', slackAccount)
    await insertPreference(pool, userTelegram, 'telegram', telegramAccount)

    const countBefore = await pool.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM workflow_approval_medium_accounts'
    )

    const info = vi.fn()
    const childSpy = vi.spyOn(rootLogger, 'child').mockReturnValue({
      info,
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as never)
    try {
      await runInitDb(pool)
    } finally {
      childSpy.mockRestore()
    }

    expect(info).toHaveBeenCalledTimes(1)
    expect(info.mock.calls[0]?.[0]).toMatchObject({
      migration: WORKFLOW_APPROVAL_MEDIUM_DIRECTORY_USER_ID_MIGRATION,
      disabledTeamsAccounts: 3,
      clearedPreferredAccounts: 2,
    })
    expect(info.mock.calls[0]?.[1]).toBe(
      'workflow approval Teams accounts without a directory user id disabled'
    )

    expect(
      (
        await pool.query<{ count: string }>(
          'SELECT COUNT(*)::text AS count FROM workflow_approval_medium_accounts'
        )
      ).rows
    ).toEqual(countBefore.rows)
    const rowsAfterFirst = await accountRows(pool)
    const byId = new Map(rowsAfterFirst.map(row => [row.id, row]))

    for (const id of [teamsMissing1, teamsMissing2, teamsMissingUnpreferred]) {
      expect(byId.get(id)?.disabled_at).not.toBeNull()
      expect(byId.get(id)?.provider_directory_user_id).toBeNull()
    }
    expect(byId.get(teamsAlreadyDisabled)?.disabled_at).toBe('2026-01-01T00:00:00Z')
    expect(byId.get(teamsAlreadyDisabled)?.updated_at).toBe(OLD_ROW_TIME)
    expect(byId.get(slackAccount)?.disabled_at).toBeNull()
    expect(byId.get(slackAccount)?.updated_at).toBe(OLD_ROW_TIME)
    expect(byId.get(telegramAccount)?.disabled_at).toBeNull()
    expect(byId.get(telegramAccount)?.updated_at).toBe(OLD_ROW_TIME)

    const preferencesAfterFirst = await preferenceRows(pool)
    const preferenceByUser = new Map(preferencesAfterFirst.map(row => [row.user_id, row]))
    expect(preferenceByUser.get(userTeamsMissing1)).toMatchObject({
      preferred_medium: 'teams',
      preferred_account_id: null,
    })
    expect(preferenceByUser.get(userTeamsMissing1)?.updated_at).not.toBe(OLD_ROW_TIME)
    expect(preferenceByUser.get(userTeamsMissing2)).toMatchObject({
      preferred_medium: 'teams',
      preferred_account_id: null,
    })
    expect(preferenceByUser.get(userSlack)).toEqual({
      user_id: userSlack,
      preferred_medium: 'slack',
      preferred_account_id: slackAccount,
      updated_at: OLD_ROW_TIME,
    })
    expect(preferenceByUser.get(userTelegram)).toEqual({
      user_id: userTelegram,
      preferred_medium: 'telegram',
      preferred_account_id: telegramAccount,
      updated_at: OLD_ROW_TIME,
    })

    const userLinkedBetween = await insertUser(pool)
    const linkedObjectId = randomUUID()
    const linkedAccount = await insertAccount(pool, {
      userId: userLinkedBetween,
      medium: 'teams',
      providerUserId: `sender-${randomUUID()}`,
      workspace: 'fixture-tenant',
      channel: '19:fixture-linked@thread.tacv2',
      ref: 'channels/fixture-teams-linked',
      providerDirectoryUserId: linkedObjectId,
    })
    await insertPreference(pool, userLinkedBetween, 'teams', linkedAccount)

    const accountsBeforeSecond = await accountRows(pool)
    const preferencesBeforeSecond = await preferenceRows(pool)

    const infoSecond = vi.fn()
    const childSpySecond = vi.spyOn(rootLogger, 'child').mockReturnValue({
      info: infoSecond,
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as never)
    try {
      await applyWorkflowApprovalMediumDirectoryUserId(pool)
    } finally {
      childSpySecond.mockRestore()
    }

    expect(infoSecond).toHaveBeenCalledTimes(1)
    expect(infoSecond.mock.calls[0]?.[0]).toMatchObject({
      migration: WORKFLOW_APPROVAL_MEDIUM_DIRECTORY_USER_ID_MIGRATION,
      disabledTeamsAccounts: 0,
      clearedPreferredAccounts: 0,
    })
    expect(await accountRows(pool)).toEqual(accountsBeforeSecond)
    expect(await preferenceRows(pool)).toEqual(preferencesBeforeSecond)
    const linkedRow = (await accountRows(pool)).find(row => row.id === linkedAccount)
    expect(linkedRow).toMatchObject({
      provider_directory_user_id: linkedObjectId,
      disabled_at: null,
    })
    expect(
      (await preferenceRows(pool)).find(row => row.user_id === userLinkedBetween)
    ).toMatchObject({ preferred_account_id: linkedAccount })
  }, 120_000)

  it('keeps two active Teams rows for two channel refs in one conversation', async () => {
    const pool = await createDatabase('mig0167_two_refs')
    await runInitDb(pool)
    const userId = await insertUser(pool)
    const objectId = randomUUID()
    const shared = {
      userId,
      medium: 'teams' as const,
      providerUserId: `sender-${randomUUID()}`,
      workspace: `fixture-tenant-${randomUUID()}`,
      channel: `19:fixture-${randomUUID()}@thread.tacv2`,
      providerDirectoryUserId: objectId,
    }
    const firstRef = `channels/fixture-ref-a-${randomUUID()}`
    const secondRef = `channels/fixture-ref-b-${randomUUID()}`
    const first = await insertAccount(pool, { ...shared, ref: firstRef })
    const second = await insertAccount(pool, { ...shared, ref: secondRef })
    expect(first).not.toBe(second)
    const active = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
         FROM workflow_approval_medium_accounts
        WHERE user_id = $1 AND medium = 'teams' AND disabled_at IS NULL`,
      [userId]
    )
    expect(active.rows).toEqual([{ count: '2' }])
    expect(await sqlStateOf(insertAccount(pool, { ...shared, ref: firstRef }))).toBe('23505')
  }, 120_000)

  it('R55: a projected Teams row is skipped by the previous image row with NULL object id, and a repair lets a new code link succeed', async () => {
    const pool = await createDatabase('mig0167_r55')
    await runInitDb(pool)
    const userId = await insertUser(pool)
    const objectId = randomUUID()
    const shared = {
      userId,
      medium: 'teams' as const,
      providerUserId: `sender-${randomUUID()}`,
      workspace: `fixture-tenant-${randomUUID()}`,
      channel: `19:fixture-${randomUUID()}@thread.tacv2`,
      ref: `channels/fixture-r55-${randomUUID()}`,
    }
    const previousImageRow = await insertAccount(pool, shared)
    const client: PoolClient = await pool.connect()
    try {
      await client.query('BEGIN')
      const projected = await client.query(
        `INSERT INTO workflow_approval_medium_accounts
           (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
            communication_channel_ref, provider_directory_user_id, verified_at, projected)
         VALUES ($1, 'teams', $2, $3, $4, $5, $6, now(), true)
         ON CONFLICT DO NOTHING`,
        [userId, shared.providerUserId, shared.workspace, shared.channel, shared.ref, objectId]
      )
      expect(projected.rowCount).toBe(0)
      const reselect = await client.query(
        `SELECT id
           FROM workflow_approval_medium_accounts
          WHERE medium = 'teams'
            AND provider_directory_user_id = $1
            AND provider_workspace_id = $2
            AND provider_channel_id = $3
            AND communication_channel_ref = $4
            AND disabled_at IS NULL`,
        [objectId, shared.workspace, shared.channel, shared.ref]
      )
      expect(reselect.rowCount).toBe(0)
      await client.query('ROLLBACK')
    } finally {
      client.release()
    }

    expect((await accountRows(pool)).map(row => row.id)).toEqual([previousImageRow])
    expect((await accountRows(pool))[0]).toMatchObject({
      provider_directory_user_id: null,
      disabled_at: null,
    })

    const repaired = await pool.query(
      `UPDATE workflow_approval_medium_accounts
          SET provider_directory_user_id = $2, projected = true, updated_at = now()
        WHERE id = $1
          AND medium = 'teams'
          AND provider_directory_user_id IS NULL
        RETURNING id`,
      [previousImageRow, objectId]
    )
    expect(repaired.rowCount).toBe(1)

    const retry = await pool.query(
      `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
          communication_channel_ref, provider_directory_user_id, verified_at, projected)
       VALUES ($1, 'teams', $2, $3, $4, $5, $6, now(), true)
       ON CONFLICT DO NOTHING`,
      [userId, shared.providerUserId, shared.workspace, shared.channel, shared.ref, objectId]
    )
    expect(retry.rowCount).toBe(0)
    const found = await pool.query<{ id: string }>(
      `SELECT id
         FROM workflow_approval_medium_accounts
        WHERE medium = 'teams'
          AND provider_directory_user_id = $1
          AND provider_workspace_id = $2
          AND provider_channel_id = $3
          AND communication_channel_ref = $4
          AND disabled_at IS NULL`,
      [objectId, shared.workspace, shared.channel, shared.ref]
    )
    expect(found.rows).toEqual([{ id: previousImageRow }])
  }, 120_000)
})
