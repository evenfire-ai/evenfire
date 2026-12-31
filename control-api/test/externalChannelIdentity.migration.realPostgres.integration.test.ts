import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'
import { CONTROL_API_MIGRATIONS, initDb } from '../src/db.js'
import { DELIVERY_CLAIMED_MEDIUM_MIGRATION } from '../src/migrations/deliveryClaimedMedium.js'
import { EXTERNAL_CHANNEL_EXCLUSIONS_MIGRATION } from '../src/migrations/externalChannelExclusions.js'
import { EXTERNAL_CHANNEL_LINK_REVALIDATION_MIGRATION } from '../src/migrations/externalChannelLinkRevalidation.js'
import { EXTERNAL_CHANNEL_REMEMBERED_SENDERS_MIGRATION } from '../src/migrations/externalChannelRememberedSenders.js'
import { EXTERNAL_CHANNEL_IDENTITIES_MIGRATION } from '../src/migrations/migrationRunner.js'
import { WORKFLOW_APPROVAL_MEDIUM_DIRECTORY_USER_ID_MIGRATION } from '../src/migrations/workflowApprovalMediumDirectoryUserId.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'

// Migration 0163 on real PostgreSQL, through initDb's own runner, against a
// fresh database and against databases at 0162 seeded with approval-medium rows.
// Migration 0165, which extends 0163's unmatched sender table, runs the same way
// against a database at 0164.

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

type IdentityRow = {
  id: string
  user_id: string
  medium: string
  provider_scope_id: string
  provider_account_id: string
  origin: string
  created_at: Date
  disabled_at: Date | null
  disabled_reason: string | null
}

type AccountRow = {
  id: string
  user_id: string
  medium: string
  disabled_at: Date | null
  projected?: boolean
}

const migration0163 = () => {
  const migration = CONTROL_API_MIGRATIONS.find(
    candidate => candidate.version === EXTERNAL_CHANNEL_IDENTITIES_MIGRATION
  )
  if (!migration) throw new Error('0163 is not registered')
  return migration
}

const migration0164 = () => {
  const migration = CONTROL_API_MIGRATIONS.find(
    candidate => candidate.version === DELIVERY_CLAIMED_MEDIUM_MIGRATION
  )
  if (!migration) throw new Error('0164 is not registered')
  return migration
}

const migration0165 = () => {
  const migration = CONTROL_API_MIGRATIONS.find(
    candidate => candidate.version === EXTERNAL_CHANNEL_REMEMBERED_SENDERS_MIGRATION
  )
  if (!migration) throw new Error('0165 is not registered')
  return migration
}

const migration0170 = () => {
  const migration = CONTROL_API_MIGRATIONS.find(
    candidate => candidate.version === WORKFLOW_APPROVAL_MEDIUM_DIRECTORY_USER_ID_MIGRATION
  )
  if (!migration) throw new Error('0170 is not registered')
  return migration
}

const migration0171 = () => {
  const migration = CONTROL_API_MIGRATIONS.find(
    candidate => candidate.version === EXTERNAL_CHANNEL_LINK_REVALIDATION_MIGRATION
  )
  if (!migration) throw new Error('0171 is not registered')
  return migration
}

const migration0172 = () => {
  const migration = CONTROL_API_MIGRATIONS.find(
    candidate => candidate.version === EXTERNAL_CHANNEL_EXCLUSIONS_MIGRATION
  )
  if (!migration) throw new Error('0172 is not registered')
  return migration
}

const migration0183 = () => {
  const migration = CONTROL_API_MIGRATIONS.find(
    candidate => candidate.version === '0183_unified_identity_channel_exclusions'
  )
  if (!migration) throw new Error('0183 is not registered')
  return migration
}

describeRealPostgres('migrations 0163 and 0165 Slack identities (real PostgreSQL)', () => {
  let adminPool: Pool
  const pools: Pool[] = []
  const databases: string[] = []

  async function createDatabase(prefix: string): Promise<Pool> {
    const database = `${prefix}_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    databases.push(database)
    const pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    pools.push(pool)
    return pool
  }

  async function runInitDb(pool: Pool): Promise<void> {
    await initDb({ connect: () => pool.connect() })
  }

  // A database as it stands before `skipped` ran: initDb runs every registered
  // migration, with the bodies of `skipped` replaced by nothing, and their
  // receipts are then removed so the next initDb applies the real ones.
  async function databaseWithout(
    prefix: string,
    skipped: Array<(typeof CONTROL_API_MIGRATIONS)[number]>
  ): Promise<Pool> {
    const pool = await createDatabase(prefix)
    const realApplies = skipped.map(migration => migration.apply)
    for (const migration of skipped) migration.apply = async () => {}
    try {
      await runInitDb(pool)
    } finally {
      skipped.forEach((migration, index) => {
        migration.apply = realApplies[index]!
      })
    }
    await pool.query('DELETE FROM schema_migrations WHERE version = ANY($1::text[])', [
      skipped.map(migration => migration.version),
    ])
    return pool
  }

  // The schema 0162 leaves, plus the link-code indexes of 0166 and 0169, which
  // need none of the skipped versions. 0165 alters a table 0163 creates, so it
  // is skipped too. 0170 runs after 0163 and rebuilds the indexes 0163 creates,
  // so it is skipped too. 0171 alters the tables 0163 creates and reads the
  // column 0170 adds, so it is skipped too. 0172 reads the identities, so it is
  // skipped too. 0183 alters the table 0172 creates, so it is skipped too.
  async function databaseAt0162(prefix: string): Promise<Pool> {
    const pool = await databaseWithout(prefix, [
      migration0163(),
      migration0164(),
      migration0165(),
      migration0170(),
      migration0171(),
      migration0172(),
      migration0183(),
    ])
    const state = await schemaState(pool)
    expect(state).toEqual({
      identities: false,
      unmatched: false,
      projected: false,
      lowerEmailIndex: false,
      slackChannelIndex: false,
      receipt: false,
    })
    return pool
  }

  async function schemaState(pool: Pool) {
    const { rows } = await pool.query<{
      identities: boolean
      unmatched: boolean
      projected: boolean
      lower_email_index: boolean
      slack_channel_index: boolean
      receipt: boolean
    }>(
      `SELECT to_regclass('public.external_channel_identities') IS NOT NULL AS identities,
              to_regclass('public.external_channel_unmatched_senders') IS NOT NULL AS unmatched,
              EXISTS (
                SELECT 1 FROM information_schema.columns
                 WHERE table_name = 'workflow_approval_medium_accounts'
                   AND column_name = 'projected'
              ) AS projected,
              to_regclass('public.users_lower_email_idx') IS NOT NULL AS lower_email_index,
              to_regclass('public.idx_wama_active_provider_channel_identity') IS NOT NULL
                AS slack_channel_index,
              EXISTS (SELECT 1 FROM schema_migrations WHERE version = $1) AS receipt`,
      [EXTERNAL_CHANNEL_IDENTITIES_MIGRATION]
    )
    const row = rows[0]!
    return {
      identities: row.identities,
      unmatched: row.unmatched,
      projected: row.projected,
      lowerEmailIndex: row.lower_email_index,
      slackChannelIndex: row.slack_channel_index,
      receipt: row.receipt,
    }
  }

  async function insertUser(pool: Pool, id: string): Promise<void> {
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'migration 0163')`, [
      id,
      `${id}@example.test`,
    ])
  }

  // A retired user as users_lifecycle_state_check requires it: a retirement
  // operation row, then the user in the retired state that names it.
  async function insertRetiredUser(pool: Pool, id: string, retiredBy: string): Promise<void> {
    const operation = await pool.query<{ id: string }>(
      `INSERT INTO desktop_user_retirement_operations(
         actor_type, actor_desktop_user_id, target_user_id, idempotency_key_hash,
         request_fingerprint, reason
       ) VALUES ('platform_user', $1, $2, repeat('a', 64), repeat('b', 64), 'fixture retirement')
       RETURNING id`,
      [retiredBy, id]
    )
    await pool.query(
      `INSERT INTO users(
         id, email, name, lifecycle_state, retired_at, retirement_reason, retired_by_type,
         retired_by_desktop_user_id, retirement_operation_id
       ) VALUES ($1, $2, 'migration 0163 retired', 'retired', now(), 'fixture retirement',
                 'platform_user', $3, $4)`,
      [id, `${id}@example.test`, retiredBy, operation.rows[0]!.id]
    )
  }

  async function insertAccount(
    pool: Pool,
    row: {
      userId: string
      medium: 'slack' | 'teams'
      providerUserId: string
      workspace: string | null
      channel: string
      ref: string | null
      createdAt?: string
      disabledAt?: string | null
    }
  ): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO workflow_approval_medium_accounts(
         user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
         communication_channel_ref, verified_at, created_at, disabled_at
       ) VALUES ($1, $2, $3, $4, $5, $6, now(), COALESCE($7::timestamptz, now()), $8::timestamptz)
       RETURNING id`,
      [
        row.userId,
        row.medium,
        row.providerUserId,
        row.workspace,
        row.channel,
        row.ref,
        row.createdAt ?? null,
        row.disabledAt ?? null,
      ]
    )
    return rows[0]!.id
  }

  async function preferAccount(pool: Pool, userId: string, accountId: string): Promise<void> {
    await pool.query(
      `INSERT INTO user_notification_preferences(user_id, preferred_medium, preferred_account_id)
       VALUES ($1, 'slack', $2)`,
      [userId, accountId]
    )
  }

  async function identities(pool: Pool): Promise<IdentityRow[]> {
    const { rows } = await pool.query<IdentityRow>(
      `SELECT id, user_id, medium, provider_scope_id, provider_account_id, origin, created_at,
              disabled_at, disabled_reason
         FROM external_channel_identities
        ORDER BY provider_scope_id, provider_account_id, user_id`
    )
    return rows
  }

  // At 0162 the table has no `projected` column yet.
  async function accounts(pool: Pool, at0162 = false): Promise<Map<string, AccountRow>> {
    const projected = at0162 ? '' : ', projected'
    const { rows } = await pool.query<AccountRow>(
      `SELECT id, user_id, medium, disabled_at${projected} FROM workflow_approval_medium_accounts`
    )
    return new Map(rows.map(row => [row.id, row]))
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
  })

  afterAll(async () => {
    try {
      for (const pool of pools) await endPoolAndWaitForClients(pool)
      for (const database of databases) {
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

  it('G-mig: initDb applies 0163 on a fresh database', async () => {
    const pool = await createDatabase('mig0163_fresh')
    await runInitDb(pool)

    expect(await schemaState(pool)).toEqual({
      identities: true,
      unmatched: true,
      projected: true,
      lowerEmailIndex: true,
      slackChannelIndex: true,
      receipt: true,
    })
    expect(await identities(pool)).toEqual([])
  }, 120_000)

  it('0164 adds the nullable claimed medium and channel columns and leaves the reason CHECK of 0163', async () => {
    const pool = await createDatabase('mig0164_fresh')
    await runInitDb(pool)

    const receipt = await pool.query('SELECT 1 FROM schema_migrations WHERE version = $1', [
      DELIVERY_CLAIMED_MEDIUM_MIGRATION,
    ])
    expect(receipt.rowCount).toBe(1)

    const columns = await pool.query<{
      column_name: string
      data_type: string
      is_nullable: string
      column_default: string | null
    }>(
      `SELECT column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'notification_deliveries'
          AND column_name IN ('claimed_medium', 'claimed_communication_channel_ref')
        ORDER BY column_name`
    )
    expect(columns.rows).toEqual([
      {
        column_name: 'claimed_communication_channel_ref',
        data_type: 'text',
        is_nullable: 'YES',
        column_default: null,
      },
      {
        column_name: 'claimed_medium',
        data_type: 'text',
        is_nullable: 'YES',
        column_default: null,
      },
    ])

    const checks = await pool.query<{ conname: string }>(
      `SELECT conname FROM pg_constraint
        WHERE conrelid = 'public.external_channel_identities'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) LIKE '%disabled_reason%'
          AND pg_get_constraintdef(oid) NOT LIKE '%disabled_at%'`
    )
    expect(checks.rows).toEqual([{ conname: 'external_channel_identities_disabled_reason_check' }])

    const userId = randomUUID()
    await insertUser(pool, userId)
    const inserted = await pool.query<{ disabled_reason: string }>(
      `INSERT INTO external_channel_identities(
         user_id, medium, provider_scope_id, provider_account_id, origin, disabled_at,
         disabled_reason
       ) VALUES ($1, 'slack', 'T0164', 'U0164', 'code', now(), 'retire')
       RETURNING disabled_reason`,
      [userId]
    )
    expect(inserted.rows).toEqual([{ disabled_reason: 'retire' }])
    await expect(
      pool.query(
        `INSERT INTO external_channel_identities(
           user_id, medium, provider_scope_id, provider_account_id, origin, disabled_at,
           disabled_reason
         ) VALUES ($1, 'slack', 'T0164', 'U0164B', 'code', now(), 'channel_deleted')`,
        [userId]
      )
    ).rejects.toMatchObject({
      code: '23514',
      constraint: 'external_channel_identities_disabled_reason_check',
    })
  }, 120_000)

  it('the unmatched sender table has no email column', async () => {
    const pool = await createDatabase('mig0163_unmatched_columns')
    await runInitDb(pool)

    const primaryKey = await pool.query<{ column_name: string }>(
      `SELECT a.attname AS column_name
         FROM pg_index i
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
        WHERE i.indrelid = 'public.external_channel_unmatched_senders'::regclass
          AND i.indisprimary
        ORDER BY a.attnum`
    )
    expect(primaryKey.rows.map(row => row.column_name)).toEqual([
      'communication_channel_ref',
      'medium',
      'provider_scope_id',
      'provider_account_id',
    ])

    const columns = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'external_channel_unmatched_senders'
        ORDER BY ordinal_position`
    )
    expect(columns.rows.map(row => row.column_name)).toEqual([
      'communication_channel_ref',
      'medium',
      'provider_scope_id',
      'provider_account_id',
      'attempt_count',
      'first_seen_at',
      'last_seen_at',
      'looked_up_at',
      'outcome',
      'matched_user_id',
    ])
  }, 120_000)

  it('0165 drops the email column of an earlier 0163, adds the lookup outcome and stamps existing users without rewriting them', async () => {
    const pool = await databaseWithout('mig0165_upgrade', [migration0165()])
    const users = [randomUUID(), randomUUID()]
    for (const id of users) await insertUser(pool, id)
    await pool.query(
      `ALTER TABLE external_channel_unmatched_senders ADD COLUMN provider_email TEXT`
    )
    await pool.query(
      `INSERT INTO external_channel_unmatched_senders(
         communication_channel_ref, medium, provider_scope_id, provider_account_id,
         attempt_count, first_seen_at, last_seen_at, looked_up_at, provider_email
       ) VALUES ('ns/cc-a', 'slack', 'T0165', 'U0165', 3, now(), now(), now(), $1)`,
      [`${users[0]}@example.test`]
    )
    const filenode = async () =>
      (await pool.query<{ node: string }>(`SELECT pg_relation_filenode('users')::text AS node`))
        .rows[0]!.node
    const columnsOf = async (table: string) =>
      (
        await pool.query<{ column_name: string; is_nullable: string }>(
          `SELECT column_name, is_nullable FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = $1`,
          [table]
        )
      ).rows
    const before = await filenode()
    expect((await columnsOf('users')).map(row => row.column_name)).not.toContain('email_set_at')
    expect(
      (await columnsOf('external_channel_unmatched_senders')).map(row => row.column_name)
    ).toContain('provider_email')

    await runInitDb(pool)

    const senderColumns = (await columnsOf('external_channel_unmatched_senders')).map(
      row => row.column_name
    )
    expect(senderColumns).toEqual(expect.arrayContaining(['outcome', 'matched_user_id']))
    expect(senderColumns).not.toContain('provider_email')
    const kept = await pool.query(
      `SELECT attempt_count, outcome, matched_user_id FROM external_channel_unmatched_senders`
    )
    expect(kept.rows).toEqual([{ attempt_count: 3, outcome: null, matched_user_id: null }])

    expect(await columnsOf('users')).toContainEqual({
      column_name: 'email_set_at',
      is_nullable: 'NO',
    })
    const stamps = await pool.query(
      `SELECT count(*)::int AS users, count(DISTINCT email_set_at)::int AS stamps,
              min(email_set_at) > (
                SELECT max(looked_up_at) FROM external_channel_unmatched_senders
              ) AS after_every_lookup
         FROM users WHERE id = ANY($1::uuid[])`,
      [users]
    )
    expect(stamps.rows).toEqual([{ users: 2, stamps: 1, after_every_lookup: true }])
    expect(await filenode()).toBe(before)
    const index = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE indexname = 'users_email_set_at_idx'`
    )
    expect(index.rows).toEqual([
      {
        indexdef: 'CREATE INDEX users_email_set_at_idx ON public.users USING btree (email_set_at)',
      },
    ])
    const receipt = await pool.query('SELECT 1 FROM schema_migrations WHERE version = $1', [
      EXTERNAL_CHANNEL_REMEMBERED_SENDERS_MIGRATION,
    ])
    expect(receipt.rowCount).toBe(1)
  }, 120_000)

  it('0165 accepts only an outcome with the matched user it requires, and its rerun changes nothing', async () => {
    const pool = await createDatabase('mig0165_outcome')
    await runInitDb(pool)
    const user = randomUUID()
    await insertUser(pool, user)
    const insertOutcome = (account: string, outcome: string | null, matched: string | null) =>
      pool.query(
        `INSERT INTO external_channel_unmatched_senders(
           communication_channel_ref, medium, provider_scope_id, provider_account_id,
           attempt_count, first_seen_at, last_seen_at, looked_up_at, outcome, matched_user_id
         ) VALUES ('ns/cc-a', 'slack', 'T0165', $1, 1, now(), now(), now(), $2, $3)`,
        [account, outcome, matched]
      )
    const refused: Array<[string | null, string | null]> = [
      ['match_denied', null],
      ['no_user_match', user],
      ['provider_only', user],
      [null, user],
      ['linked', null],
    ]
    for (const [outcome, matched] of refused) {
      await expect(
        insertOutcome('U-REFUSED', outcome, matched),
        `${outcome} with ${matched === null ? 'no user' : 'a user'}`
      ).rejects.toMatchObject({
        code: '23514',
        constraint: 'external_channel_unmatched_senders_outcome_state',
      })
    }
    await insertOutcome('U-1', null, null)
    await insertOutcome('U-2', 'no_user_match', null)
    await insertOutcome('U-3', 'provider_only', null)
    await insertOutcome('U-4', 'match_denied', user)

    const state = async () => ({
      senders: (
        await pool.query(
          `SELECT provider_account_id, outcome, matched_user_id, looked_up_at::text
             FROM external_channel_unmatched_senders ORDER BY provider_account_id`
        )
      ).rows,
      stamps: (await pool.query('SELECT id, email_set_at::text FROM users ORDER BY id')).rows,
    })
    const before = await state()
    expect(before.senders).toHaveLength(4)
    await pool.query('DELETE FROM schema_migrations WHERE version = $1', [
      EXTERNAL_CHANNEL_REMEMBERED_SENDERS_MIGRATION,
    ])
    await runInitDb(pool)
    expect(await state()).toEqual(before)
    const receipt = await pool.query('SELECT 1 FROM schema_migrations WHERE version = $1', [
      EXTERNAL_CHANNEL_REMEMBERED_SENDERS_MIGRATION,
    ])
    expect(receipt.rowCount).toBe(1)
  }, 120_000)

  it('backfills Slack identities from a seeded 0162 database', async () => {
    const pool = await databaseAt0162('mig0163_seeded')
    const team = 'T0163'
    const userA = randomUUID()
    const userB = randomUUID()
    const retiredUser = randomUUID()
    const missingUser = randomUUID()
    await insertUser(pool, userA)
    await insertUser(pool, userB)
    await insertRetiredUser(pool, retiredUser, userA)

    // One user's active rows in two conversations of one key.
    const k1First = await insertAccount(pool, {
      userId: userA,
      medium: 'slack',
      providerUserId: 'U-K1',
      workspace: team,
      channel: 'D-K1-A',
      ref: 'ns/cc-a',
      createdAt: '2026-01-01T00:00:00Z',
    })
    const k1Second = await insertAccount(pool, {
      userId: userA,
      medium: 'slack',
      providerUserId: 'U-K1',
      workspace: team,
      channel: 'D-K1-B',
      ref: 'ns/cc-b',
      createdAt: '2026-02-01T00:00:00Z',
    })
    // The "only a row 0163 disabled" variant: an active NULL-ref row,
    // B's preferred account.
    const nullRef = await insertAccount(pool, {
      userId: userB,
      medium: 'slack',
      providerUserId: 'U-K2',
      workspace: team,
      channel: 'D-K2',
      ref: null,
    })
    await preferAccount(pool, userB, nullRef)
    // An active row with no workspace, A's preferred account.
    const nullWorkspace = await insertAccount(pool, {
      userId: userA,
      medium: 'slack',
      providerUserId: 'U-K3',
      workspace: null,
      channel: 'D-K3',
      ref: 'ns/cc-a',
    })
    await preferAccount(pool, userA, nullWorkspace)
    // Teams rows, one with a NULL ref, one disabled.
    const teamsNullRef = await insertAccount(pool, {
      userId: userA,
      medium: 'teams',
      providerUserId: 'aad-K4',
      workspace: 'tenant-1',
      channel: 'conv-K4-a',
      ref: null,
    })
    const teamsWithRef = await insertAccount(pool, {
      userId: userB,
      medium: 'teams',
      providerUserId: 'aad-K4b',
      workspace: 'tenant-1',
      channel: 'conv-K4-b',
      ref: 'ns/teams-cc',
    })
    const teamsDisabled = await insertAccount(pool, {
      userId: userB,
      medium: 'teams',
      providerUserId: 'aad-K4c',
      workspace: 'tenant-1',
      channel: 'conv-K4-c',
      ref: 'ns/teams-cc',
      disabledAt: '2026-03-01T00:00:00Z',
    })
    // Active user: two rows disabled at different times.
    await insertAccount(pool, {
      userId: userA,
      medium: 'slack',
      providerUserId: 'U-K5',
      workspace: team,
      channel: 'D-K5-a',
      ref: 'ns/cc-a',
      createdAt: '2025-01-01T00:00:00Z',
      disabledAt: '2025-06-01T00:00:00Z',
    })
    await insertAccount(pool, {
      userId: userA,
      medium: 'slack',
      providerUserId: 'U-K5',
      workspace: team,
      channel: 'D-K5-b',
      ref: null,
      createdAt: '2025-02-01T00:00:00Z',
      disabledAt: '2025-07-01T00:00:00Z',
    })
    // Retired user.
    await insertAccount(pool, {
      userId: retiredUser,
      medium: 'slack',
      providerUserId: 'U-K6',
      workspace: team,
      channel: 'D-K6',
      ref: 'ns/cc-a',
      disabledAt: '2025-08-01T00:00:00Z',
    })
    // User that no longer exists.
    await insertAccount(pool, {
      userId: missingUser,
      medium: 'slack',
      providerUserId: 'U-K7',
      workspace: team,
      channel: 'D-K7',
      ref: 'ns/cc-a',
      disabledAt: '2025-08-02T00:00:00Z',
    })
    // Two users' rows of one key.
    await insertAccount(pool, {
      userId: userA,
      medium: 'slack',
      providerUserId: 'U-K8',
      workspace: team,
      channel: 'D-K8-a',
      ref: 'ns/cc-a',
      disabledAt: '2025-09-01T00:00:00Z',
    })
    await insertAccount(pool, {
      userId: retiredUser,
      medium: 'slack',
      providerUserId: 'U-K8',
      workspace: team,
      channel: 'D-K8-b',
      ref: 'ns/cc-b',
      disabledAt: '2025-09-02T00:00:00Z',
    })
    // A key with an active row: the disabled row of another user gives none.
    await insertAccount(pool, {
      userId: userB,
      medium: 'slack',
      providerUserId: 'U-K9',
      workspace: team,
      channel: 'D-K9-b',
      ref: 'ns/cc-b',
      disabledAt: '2025-10-01T00:00:00Z',
    })
    const k9Active = await insertAccount(pool, {
      userId: userA,
      medium: 'slack',
      providerUserId: 'U-K9',
      workspace: team,
      channel: 'D-K9-a',
      ref: 'ns/cc-a',
      createdAt: '2025-11-01T00:00:00Z',
    })
    // A disabled row with no workspace forms no key.
    await insertAccount(pool, {
      userId: userB,
      medium: 'slack',
      providerUserId: 'U-K10',
      workspace: null,
      channel: 'D-K10',
      ref: 'ns/cc-a',
      disabledAt: '2025-10-02T00:00:00Z',
    })
    const before = await accounts(pool, true)

    await runInitDb(pool)

    expect(await schemaState(pool)).toEqual({
      identities: true,
      unmatched: true,
      projected: true,
      lowerEmailIndex: true,
      slackChannelIndex: true,
      receipt: true,
    })
    const after = await accounts(pool)
    const backfilled = await identities(pool)
    const summary = backfilled.map(row => ({
      user: row.user_id,
      medium: row.medium,
      scope: row.provider_scope_id,
      account: row.provider_account_id,
      origin: row.origin,
      disabledAt: row.disabled_at?.toISOString() ?? null,
      reason: row.disabled_reason,
    }))
    const expected = [
      // One active code identity for K1.
      {
        user: userA,
        medium: 'slack',
        scope: team,
        account: 'U-K1',
        origin: 'code',
        disabledAt: null,
        reason: null,
      },
      // Active user: the latest disabled_at of that user's rows.
      {
        user: userA,
        medium: 'slack',
        scope: team,
        account: 'U-K5',
        origin: 'code',
        disabledAt: '2025-07-01T00:00:00.000Z',
        reason: 'user_unlink',
      },
      {
        user: retiredUser,
        medium: 'slack',
        scope: team,
        account: 'U-K6',
        origin: 'code',
        disabledAt: '2025-08-01T00:00:00.000Z',
        reason: 'retire',
      },
      {
        user: missingUser,
        medium: 'slack',
        scope: team,
        account: 'U-K7',
        origin: 'code',
        disabledAt: '2025-08-02T00:00:00.000Z',
        reason: 'retire',
      },
      {
        user: userA,
        medium: 'slack',
        scope: team,
        account: 'U-K8',
        origin: 'code',
        disabledAt: '2025-09-01T00:00:00.000Z',
        reason: 'user_unlink',
      },
      {
        user: retiredUser,
        medium: 'slack',
        scope: team,
        account: 'U-K8',
        origin: 'code',
        disabledAt: '2025-09-02T00:00:00.000Z',
        reason: 'retire',
      },
      {
        user: userA,
        medium: 'slack',
        scope: team,
        account: 'U-K9',
        origin: 'code',
        disabledAt: null,
        reason: null,
      },
    ]
    const byKey = (row: (typeof expected)[number]) => `${row.scope}/${row.account}/${row.user}`
    expect([...summary].sort((x, y) => byKey(x).localeCompare(byKey(y)))).toEqual(
      [...expected].sort((x, y) => byKey(x).localeCompare(byKey(y)))
    )
    // The active identity keeps the key's first link time.
    expect(backfilled.find(row => row.provider_account_id === 'U-K1')!.created_at).toEqual(
      new Date('2026-01-01T00:00:00Z')
    )
    // No Teams identity, and no identity for the keys 0163 disabled or the
    // workspace-less row.
    expect(backfilled.filter(row => row.medium === 'teams')).toEqual([])
    expect(backfilled.map(row => row.provider_account_id)).not.toContain('U-K2')
    expect(backfilled.map(row => row.provider_account_id)).not.toContain('U-K3')
    expect(backfilled.map(row => row.provider_account_id)).not.toContain('U-K10')

    // Both legacy Slack rows disabled, and their preferred pointers cleared.
    expect(before.get(nullRef)!.disabled_at).toBeNull()
    expect(after.get(nullRef)!.disabled_at).not.toBeNull()
    expect(before.get(nullWorkspace)!.disabled_at).toBeNull()
    expect(after.get(nullWorkspace)!.disabled_at).not.toBeNull()
    const pointers = await pool.query<{ user_id: string; preferred_account_id: string | null }>(
      `SELECT user_id, preferred_account_id FROM user_notification_preferences
        WHERE user_id = ANY($1::uuid[]) ORDER BY user_id`,
      [[userA, userB]]
    )
    expect(pointers.rows).toHaveLength(2)
    for (const row of pointers.rows) expect(row.preferred_account_id).toBeNull()
    // Every other row keeps its state; every row is not projected.
    for (const [id, row] of after) {
      expect(row.projected).toBe(false)
      if (id === nullRef || id === nullWorkspace || id === teamsNullRef || id === teamsWithRef)
        continue
      expect(row.disabled_at).toEqual(before.get(id)!.disabled_at)
    }
    // 0170 runs after 0163 on this upgraded database and disables the active
    // Teams rows that hold no directory object id; an already disabled row
    // keeps its state.
    expect(after.get(teamsNullRef)!.disabled_at).not.toBeNull()
    expect(after.get(teamsWithRef)!.disabled_at).not.toBeNull()
    expect(after.get(teamsDisabled)!.disabled_at).toEqual(new Date('2026-03-01T00:00:00Z'))
    expect(after.get(k1First)!.disabled_at).toBeNull()
    expect(after.get(k1Second)!.disabled_at).toBeNull()
    expect(after.get(k9Active)!.disabled_at).toBeNull()

    // A rerun of 0163 keeps every identity, adds none, and gives the
    // key whose only row the first run disabled no identity.
    await pool.query('DELETE FROM schema_migrations WHERE version = $1', [
      EXTERNAL_CHANNEL_IDENTITIES_MIGRATION,
    ])
    await runInitDb(pool)
    expect((await schemaState(pool)).receipt).toBe(true)
    expect(await identities(pool)).toEqual(backfilled)
    expect(await accounts(pool)).toEqual(after)
  }, 180_000)

  it('the indexes 0163 creates', async () => {
    const pool = await createDatabase('mig0163_indexes')
    await runInitDb(pool)
    const user = randomUUID()
    const other = randomUUID()
    await insertUser(pool, user)
    await insertUser(pool, other)

    const definitions = await pool.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes
        WHERE indexname = ANY($1::text[]) ORDER BY indexname`,
      [
        [
          'idx_wama_active_provider_identity',
          'idx_wama_active_provider_channel_identity',
          'users_lower_email_idx',
          'idx_eci_active_provider_key',
        ],
      ]
    )
    expect(definitions.rows.map(row => row.indexname)).toEqual([
      'idx_eci_active_provider_key',
      'idx_wama_active_provider_channel_identity',
      'idx_wama_active_provider_identity',
      'users_lower_email_idx',
    ])
    const definition = (name: string) =>
      definitions.rows.find(row => row.indexname === name)!.indexdef
    expect(definition('users_lower_email_idx')).not.toContain('UNIQUE')
    expect(definition('users_lower_email_idx')).toContain('lower(email)')

    // Slack: one account has one active row per External channel ref.
    await insertAccount(pool, {
      userId: user,
      medium: 'slack',
      providerUserId: 'U-index-check',
      workspace: 'T-index-check',
      channel: 'D-index-check',
      ref: 'ns/cc-a',
    })
    await insertAccount(pool, {
      userId: user,
      medium: 'slack',
      providerUserId: 'U-index-check',
      workspace: 'T-index-check',
      channel: 'D-index-check',
      ref: 'ns/cc-b',
    })
    await expect(
      insertAccount(pool, {
        userId: user,
        medium: 'slack',
        providerUserId: 'U-index-check',
        workspace: 'T-index-check',
        channel: 'D-index-check',
        ref: 'ns/cc-a',
      })
    ).rejects.toMatchObject({
      code: '23505',
      constraint: 'idx_wama_active_provider_channel_identity',
    })
    // 0170 moves Teams to the per-channel key: another ref in the same
    // conversation is accepted, and a row repeating the first ref conflicts.
    await insertAccount(pool, {
      userId: user,
      medium: 'teams',
      providerUserId: 'aad-index-check',
      workspace: 'tenant-index-check',
      channel: 'conv-index-check',
      ref: 'ns/teams-a',
    })
    await insertAccount(pool, {
      userId: user,
      medium: 'teams',
      providerUserId: 'aad-index-check',
      workspace: 'tenant-index-check',
      channel: 'conv-index-check',
      ref: 'ns/teams-b',
    })
    await expect(
      insertAccount(pool, {
        userId: user,
        medium: 'teams',
        providerUserId: 'aad-index-check',
        workspace: 'tenant-index-check',
        channel: 'conv-index-check',
        ref: 'ns/teams-a',
      })
    ).rejects.toMatchObject({
      code: '23505',
      constraint: 'idx_wama_active_provider_channel_identity',
    })

    // One active identity per provider key; disabled ones do not count.
    const insertIdentity = (userId: string, disabled: boolean) =>
      pool.query(
        `INSERT INTO external_channel_identities(
           user_id, medium, provider_scope_id, provider_account_id, origin, disabled_at,
           disabled_reason
         ) VALUES ($1, 'slack', 'T-identity-key', 'U-identity-key', 'code',
                   CASE WHEN $2 THEN now() END, CASE WHEN $2 THEN 'user_unlink' END)`,
        [userId, disabled]
      )
    await insertIdentity(user, true)
    await insertIdentity(other, true)
    await insertIdentity(user, false)
    await expect(insertIdentity(other, false)).rejects.toMatchObject({
      code: '23505',
      constraint: 'idx_eci_active_provider_key',
    })
    // disabled_reason is set exactly when disabled_at is.
    await expect(
      pool.query(
        `INSERT INTO external_channel_identities(
           user_id, medium, provider_scope_id, provider_account_id, origin, disabled_reason
         ) VALUES ($1, 'slack', 'T-identity-key', 'U-identity-key-b', 'code', 'retire')`,
        [user]
      )
    ).rejects.toMatchObject({ code: '23514' })
    await expect(
      pool.query(
        `INSERT INTO external_channel_identities(
           user_id, medium, provider_scope_id, provider_account_id, origin, disabled_at
         ) VALUES ($1, 'slack', 'T-identity-key', 'U-identity-key-c', 'code', now())`,
        [user]
      )
    ).rejects.toMatchObject({ code: '23514' })
    expect(
      (
        await pool.query(
          `SELECT COUNT(*)::int AS count FROM external_channel_identities
            WHERE provider_account_id = 'U-identity-key'`
        )
      ).rows[0]
    ).toEqual({ count: 3 })
  }, 120_000)

  it('a Slack key held by two users aborts 0163 with the count only, and the rerun after an admin unlink completes', async () => {
    const pool = await databaseAt0162('mig0163_conflict')
    const userA = randomUUID()
    const userB = randomUUID()
    await insertUser(pool, userA)
    await insertUser(pool, userB)
    const team = 'T-shared-key-team'
    const providerUser = 'U-shared-key-account'
    await insertAccount(pool, {
      userId: userA,
      medium: 'slack',
      providerUserId: providerUser,
      workspace: team,
      channel: 'D-shared-key-a',
      ref: 'ns/cc-shared-key-a',
    })
    const rowB = await insertAccount(pool, {
      userId: userB,
      medium: 'slack',
      providerUserId: providerUser,
      workspace: team,
      channel: 'D-shared-key-b',
      ref: 'ns/cc-shared-key-b',
    })
    // A NULL-ref row 0163 disables before it counts the conflict: the
    // witness that the abort rolled back 0163's own writes.
    const nullRef = await insertAccount(pool, {
      userId: userA,
      medium: 'slack',
      providerUserId: 'U-shared-key-legacy',
      workspace: team,
      channel: 'D-shared-key-legacy',
      ref: null,
    })

    let failure: unknown
    try {
      await runInitDb(pool)
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(Error)
    const message = (failure as Error).message
    expect(message).toContain(
      `${EXTERNAL_CHANNEL_IDENTITIES_MIGRATION} aborted: 1 Slack account(s) have active approval-medium rows of more than one user`
    )
    for (const identifier of [
      userA,
      userB,
      team,
      providerUser,
      'ns/cc-shared-key',
      'D-shared-key',
    ]) {
      expect(message).not.toContain(identifier)
    }
    expect(await schemaState(pool)).toEqual({
      identities: false,
      unmatched: false,
      projected: false,
      lowerEmailIndex: false,
      slackChannelIndex: false,
      receipt: false,
    })
    const legacy = await pool.query<{ disabled_at: Date | null }>(
      'SELECT disabled_at FROM workflow_approval_medium_accounts WHERE id = $1',
      [nullRef]
    )
    expect(legacy.rows).toEqual([{ disabled_at: null }])

    // The admin unlink, on one of the two rows; then the rerun completes.
    // control-api at 0163 does not start after the abort, so the admin unlink runs
    // on the rolled-back release. This is that release's admin unlink statement
    // (`disableVerifiedMediumAccount` before this change); the new admin unlink also writes
    // `external_channel_identities`, which does not exist until 0163 completes.
    const unlinked = await pool.query(
      `UPDATE workflow_approval_medium_accounts
          SET disabled_at = NOW(), updated_at = NOW()
        WHERE id = $1 AND user_id = $2 AND disabled_at IS NULL`,
      [rowB, userB]
    )
    expect(unlinked.rowCount).toBe(1)
    await runInitDb(pool)
    expect((await schemaState(pool)).receipt).toBe(true)
    const backfilled = await identities(pool)
    expect(
      backfilled.map(row => ({
        user: row.user_id,
        account: row.provider_account_id,
        reason: row.disabled_reason,
      }))
    ).toEqual([{ user: userA, account: providerUser, reason: null }])
  }, 180_000)

  describe('runtime role access to the new tables', () => {
    const migrationScript = readFileSync(
      new URL('../../deploy/scripts/run-control-api-db-migration.sh', import.meta.url),
      'utf8'
    )
    const sequenceProfileFile = fileURLToPath(
      new URL(
        '../../deploy/scripts/control-api-runtime-sequence-access-profiles.tsv',
        import.meta.url
      )
    )

    // The deployment script's own functions, from `start` up to the trace
    // maintenance verifier, with the given stand-ins defined first.
    function deploymentScript(start: string, standIns: string): string {
      const from = migrationScript.indexOf(`\n${start}() {`)
      const to = migrationScript.indexOf('\nverify_trace_maintenance_access_contract() {', from)
      if (from < 0 || to < 0) throw new Error('Deployment runtime access verifier is missing')
      return `set -euo pipefail
RUNTIME_ACCESS_PROFILES_FILE="$1"
RUNTIME_SEQUENCE_ACCESS_PROFILES_FILE="$2"
die() { printf '%s\\n' "$*" >&2; exit 1; }
${standIns}
${migrationScript.slice(from, to)}
verify_runtime_access_contract`
    }

    // Runs verify_runtime_access_contract as the deployment runs it: its two
    // queries are answered by this database, and its own comparison decides
    // the exit code.
    async function runDeploymentContract(
      pool: Pool,
      profileFile: string
    ): Promise<{ relations: string; status: number | null; stderr: string }> {
      const output = execFileSync(
        'bash',
        [
          '-c',
          deploymentScript(
            'runtime_access_contract_values',
            `assert_db_query_equals() { printf '%s\\0' "$3"; }`
          ),
          'deployment-runtime-access',
          profileFile,
          sequenceProfileFile,
        ],
        { encoding: 'utf8', timeout: 10_000 }
      )
      const queries = output.split('\0').filter(Boolean)
      expect(queries).toHaveLength(2)
      const [relations, sequences] = queries as [string, string]
      const answer = async (sql: string) =>
        String((await pool.query({ text: sql, rowMode: 'array' })).rows[0][0])
      const result = spawnSync(
        'bash',
        [
          '-c',
          deploymentScript(
            'assert_db_query_equals',
            `db_query() {
  case "$1" in
    *'expected_access(relation_name, access_profile)'*) printf '%s\\n' "$RELATION_ANSWER" ;;
    *'expected_access(sequence_name, access_profile)'*) printf '%s\\n' "$SEQUENCE_ANSWER" ;;
    *) die "unexpected deployment query" ;;
  esac
}`
          ),
          'deployment-runtime-access',
          profileFile,
          sequenceProfileFile,
        ],
        {
          encoding: 'utf8',
          timeout: 10_000,
          env: {
            PATH: process.env.PATH,
            RELATION_ANSWER: await answer(relations),
            SEQUENCE_ANSWER: await answer(sequences),
          },
        }
      )
      if (result.error) throw result.error
      return { relations, status: result.status, stderr: result.stderr }
    }

    // As control_api_runtime, in a transaction rolled back at the end: insert
    // an identity, then delete it.
    async function identityDeleteAsRuntime(
      pool: Pool
    ): Promise<{ inserted: number | null; deleted: number | null } | { refused: string }> {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        await client.query('SET LOCAL ROLE control_api_runtime')
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO external_channel_identities(
             user_id, medium, provider_scope_id, provider_account_id, origin
           ) VALUES ($1, 'slack', 'T-rerun', 'U-rerun', 'email') RETURNING id`,
          [randomUUID()]
        )
        try {
          const deleted = await client.query(
            'DELETE FROM external_channel_identities WHERE id = $1',
            [inserted.rows[0]!.id]
          )
          return { inserted: inserted.rowCount, deleted: deleted.rowCount }
        } catch (error) {
          const code = (error as { code?: unknown }).code
          if (typeof code !== 'string') throw error
          return { refused: code }
        }
      } finally {
        try {
          await client.query('ROLLBACK')
        } finally {
          client.release()
        }
      }
    }

    const profileFile = fileURLToPath(
      new URL('../../deploy/scripts/control-api-runtime-access-profiles.tsv', import.meta.url)
    )

    it('the runtime role cannot delete an identity', async () => {
      const pool = await createDatabase('mig0163_runtime')
      await runInitDb(pool)
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        await client.query('SET LOCAL ROLE control_api_runtime')
        const user = randomUUID()
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO external_channel_identities(
             user_id, medium, provider_scope_id, provider_account_id, origin
           ) VALUES ($1, 'slack', 'T-runtime-role', 'U-runtime-role', 'email') RETURNING id`,
          [user]
        )
        const id = inserted.rows[0]!.id
        const updated = await client.query(
          `UPDATE external_channel_identities
              SET disabled_at = now(), disabled_reason = 'user_unlink' WHERE id = $1`,
          [id]
        )
        expect(updated.rowCount).toBe(1)
        const selected = await client.query(
          'SELECT disabled_reason FROM external_channel_identities WHERE id = $1',
          [id]
        )
        expect(selected.rows).toEqual([{ disabled_reason: 'user_unlink' }])

        await client.query('SAVEPOINT identity_delete')
        const refusal = await client
          .query('DELETE FROM external_channel_identities WHERE id = $1', [id])
          .then(
            result => ({ deleted: result.rowCount }),
            (error: { code?: unknown }) => ({ code: error.code })
          )
        expect(refusal).toEqual({ code: '42501' })
        await client.query('ROLLBACK TO SAVEPOINT identity_delete')
        const kept = await client.query(
          'SELECT disabled_reason FROM external_channel_identities WHERE id = $1',
          [id]
        )
        expect(kept.rows).toEqual([{ disabled_reason: 'user_unlink' }])

        await client.query(
          `INSERT INTO external_channel_unmatched_senders(
             communication_channel_ref, medium, provider_scope_id, provider_account_id,
             attempt_count, first_seen_at, last_seen_at, looked_up_at
           ) VALUES ('ns/cc', 'slack', 'T-runtime-role', 'U-runtime-role', 1, now(), now(), now())`
        )
        await client.query(
          `UPDATE external_channel_unmatched_senders
              SET attempt_count = attempt_count + 1 WHERE provider_account_id = 'U-runtime-role'`
        )
        const unmatched = await client.query(
          `SELECT attempt_count FROM external_channel_unmatched_senders
            WHERE provider_account_id = 'U-runtime-role'`
        )
        expect(unmatched.rows).toEqual([{ attempt_count: 2 }])
        expect(
          (
            await client.query(
              `DELETE FROM external_channel_unmatched_senders WHERE provider_account_id = 'U-runtime-role'`
            )
          ).rowCount
        ).toBe(1)
        await client.query('ROLLBACK')
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally {
        client.release()
      }

      const privileges = await pool.query<{ relation: string; privileges: string[] }>(
        `SELECT relation, ARRAY(
                  SELECT privilege FROM unnest(ARRAY[
                    'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'
                  ]) privilege
                   WHERE has_table_privilege('control_api_runtime', relation, privilege)
                ) AS privileges
           FROM unnest(ARRAY['external_channel_identities',
                             'external_channel_unmatched_senders']) relation
          ORDER BY relation`
      )
      expect(privileges.rows).toEqual([
        {
          relation: 'external_channel_identities',
          privileges: ['SELECT', 'INSERT', 'UPDATE'],
        },
        {
          relation: 'external_channel_unmatched_senders',
          privileges: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
        },
      ])
    }, 120_000)

    it('the deployment access contract passes with identities as link_lifecycle and fails when the profile disagrees with the grant', async () => {
      const lines = readFileSync(profileFile, 'utf8').split('\n')
      expect(lines).toContain('external_channel_identities\tlink_lifecycle')
      expect(lines).toContain('external_channel_unmatched_senders\tlegacy_dml')
      const pool = await createDatabase('mig0163_contract')
      await runInitDb(pool)

      const passed = await runDeploymentContract(pool, profileFile)
      expect(passed.relations).toContain(`('external_channel_identities', 'link_lifecycle')`)
      expect(passed.relations).toContain(`('external_channel_unmatched_senders', 'legacy_dml')`)
      expect(passed.status).toBe(0)
      expect(passed.stderr).not.toContain('differ from the explicit access contract')

      const directory = mkdtempSync(join(tmpdir(), 'mig0163-profile-'))
      try {
        for (const [relation, profile, disagreeing] of [
          ['external_channel_identities', 'link_lifecycle', 'legacy_dml'],
          ['external_channel_unmatched_senders', 'legacy_dml', 'link_lifecycle'],
        ] as const) {
          const changedFile = join(directory, `${relation}.tsv`)
          const changed = lines.map(line =>
            line === `${relation}\t${profile}` ? `${relation}\t${disagreeing}` : line
          )
          expect(changed).toContain(`${relation}\t${disagreeing}`)
          writeFileSync(changedFile, changed.join('\n'))
          const failed = await runDeploymentContract(pool, changedFile)
          expect(failed.relations).toContain(`('${relation}', '${disagreeing}')`)
          expect(failed.status).toBe(1)
          expect(failed.stderr).toContain(
            "control_api_runtime relation privileges differ from the explicit access contract (expected 0, got '1')\n"
          )
        }
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    }, 120_000)

    it('a rerun of the schema step removes DELETE granted by an earlier version', async () => {
      const pool = await createDatabase('mig0163_rerun_grant')
      await runInitDb(pool)
      // The grant an earlier version of the schema step gave the runtime role.
      await pool.query('GRANT DELETE ON TABLE external_channel_identities TO control_api_runtime')
      expect(await identityDeleteAsRuntime(pool)).toEqual({ inserted: 1, deleted: 1 })

      await pool.query('DELETE FROM schema_migrations WHERE version = $1', [
        EXTERNAL_CHANNEL_IDENTITIES_MIGRATION,
      ])
      expect((await schemaState(pool)).receipt).toBe(false)
      await runInitDb(pool)
      expect((await schemaState(pool)).receipt).toBe(true)

      expect(await identityDeleteAsRuntime(pool)).toEqual({ refused: '42501' })
    }, 120_000)
  })
})
