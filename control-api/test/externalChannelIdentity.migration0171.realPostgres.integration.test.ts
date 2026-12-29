import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Pool, type PoolClient } from 'pg'
import { CONTROL_API_MIGRATIONS, initDb } from '../src/db.js'
import {
  EXTERNAL_CHANNEL_LINK_REVALIDATION_MIGRATION,
  applyExternalChannelLinkRevalidation,
} from '../src/migrations/externalChannelLinkRevalidation.js'
import { rootLogger } from '../src/observability/logger.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'

// Migration 0171 on real PostgreSQL, through initDb's own runner, against
// databases that hold what the previous image wrote.

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

// The runner sends each validation as one statement of its own.
const EVENT_VALIDATION = /^ALTER TABLE administrative_events VALIDATE CONSTRAINT (\w+)$/
const EVENT_CHECKS = [
  'administrative_events_action_check',
  'administrative_events_target_type_check',
] as const

type Queryable = Pick<PoolClient, 'query'>
type LinkMedium = 'slack' | 'teams'

// The previous image's statements, copied from 367a77f196 so that they stay as
// that image runs them: externalChannelIdentityService.ts:423-437 (remembered
// sender), :760-768 (identities of the key), :790-793 (identity), :901-905
// (projected account), :939-942 (key end) and :990-993 (channel deletion);
// workflowApprovalMediumLinkSessionService.ts:408-410 (code confirm, new
// account) and :501-507 (code confirm, existing account);
// workflowApprovalMediumTelegramTargetAssociationService.ts:320-321 (delete of a
// disabled account). The RETURNING lists of the code confirm are shortened.
const PREVIOUS_IMAGE_REMEMBER_SENDER_SQL = `INSERT INTO external_channel_unmatched_senders
       (communication_channel_ref, medium, provider_scope_id, provider_account_id,
        attempt_count, first_seen_at, last_seen_at, looked_up_at, outcome, matched_user_id)
     VALUES ($1, $2, $3, $4, 1, now(), now(), COALESCE($5::timestamptz, now()), $6, $7)
     ON CONFLICT (communication_channel_ref, medium, provider_scope_id, provider_account_id)
     DO UPDATE SET attempt_count = external_channel_unmatched_senders.attempt_count + 1,
                   last_seen_at = now(),
                   looked_up_at = EXCLUDED.looked_up_at,
                   outcome = EXCLUDED.outcome,
                   matched_user_id = EXCLUDED.matched_user_id`
const PREVIOUS_IMAGE_KEY_IDENTITIES_SQL = `SELECT id,
            user_id AS "userId",
            disabled_at AS "disabledAt",
            disabled_reason AS "disabledReason"
       FROM external_channel_identities
      WHERE medium = $1 AND provider_scope_id = $2 AND provider_account_id = $3
      ORDER BY created_at DESC
      FOR UPDATE`
const PREVIOUS_IMAGE_IDENTITY_INSERT_SQL = `INSERT INTO external_channel_identities
       (user_id, medium, provider_scope_id, provider_account_id, origin)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT DO NOTHING`
const PREVIOUS_IMAGE_PROJECTED_ACCOUNT_SQL = `INSERT INTO workflow_approval_medium_accounts
       (user_id, medium, provider_user_id, provider_directory_user_id, provider_workspace_id,
        provider_channel_id, communication_channel_ref, verified_at, projected)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now(), true)
     ON CONFLICT DO NOTHING`
const PREVIOUS_IMAGE_CONFIRM_NEW_ACCOUNT_SQL = `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_directory_user_id, provider_workspace_id, provider_channel_id, communication_channel_ref, verified_at, projected)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), false)
       RETURNING id`
const PREVIOUS_IMAGE_CONFIRM_EXISTING_ACCOUNT_SQL = `UPDATE workflow_approval_medium_accounts
        SET verified_at = NOW(),
            communication_channel_ref = $2,
            provider_directory_user_id = $3,
            projected = false,
            updated_at = NOW()
      WHERE id = $1
     RETURNING id`
const PREVIOUS_IMAGE_KEY_END_SQL = `UPDATE external_channel_identities
        SET disabled_at = now(), disabled_reason = $4
      WHERE medium = $1 AND provider_scope_id = $2 AND provider_account_id = $3
        AND disabled_at IS NULL`
const PREVIOUS_IMAGE_CHANNEL_DELETION_SQL = `UPDATE workflow_approval_medium_accounts
          SET disabled_at = now(), updated_at = now()
        WHERE communication_channel_ref = $1 AND disabled_at IS NULL
        RETURNING id`
const PREVIOUS_IMAGE_ACCOUNT_DELETE_SQL = `DELETE FROM workflow_approval_medium_accounts
        WHERE id = $1 AND user_id = $2 AND disabled_at IS NOT NULL`

// The provider's names for one person in one conversation of one External
// channel. `account` is what the identity is keyed on: the Slack user id, or the
// Teams directory object id, which a Teams account row stores beside the sender id.
type Person = {
  medium: LinkMedium
  userId: string
  scope: string
  account: string
  sender: string
  conversation: string
  ref: string
}

function person(medium: LinkMedium, overrides: Partial<Person> = {}): Person {
  const account = medium === 'slack' ? `U-fixture-${randomUUID()}` : randomUUID()
  return {
    medium,
    userId: randomUUID(),
    scope: `fixture-scope-${randomUUID()}`,
    account,
    sender: medium === 'slack' ? account : `29:fixture-${randomUUID()}`,
    conversation: `fixture-conversation-${randomUUID()}`,
    ref: `channels/fixture-${randomUUID()}`,
    ...overrides,
  }
}

/** The same person in another conversation, served by another External channel. */
function elsewhere(who: Person): Person {
  return {
    ...who,
    conversation: `fixture-conversation-${randomUUID()}`,
    ref: `channels/fixture-${randomUUID()}`,
  }
}

function accountValues(who: Person): unknown[] {
  return [
    who.userId,
    who.medium,
    who.sender,
    who.medium === 'teams' ? who.account : null,
    who.scope,
    who.conversation,
    who.ref,
  ]
}

async function insertIdentity(db: Queryable, who: Person, origin: 'email' | 'code') {
  const inserted = await db.query(PREVIOUS_IMAGE_IDENTITY_INSERT_SQL, [
    who.userId,
    who.medium,
    who.scope,
    who.account,
    origin,
  ])
  expect(inserted.rowCount).toBe(1)
}

async function confirmNewAccount(db: Queryable, who: Person): Promise<string> {
  const inserted = await db.query<{ id: string }>(
    PREVIOUS_IMAGE_CONFIRM_NEW_ACCOUNT_SQL,
    accountValues(who)
  )
  expect(inserted.rowCount).toBe(1)
  return inserted.rows[0]!.id
}

async function confirmExistingAccount(db: Queryable, who: Person): Promise<void> {
  const account = await db.query<{ id: string }>(
    `SELECT id FROM workflow_approval_medium_accounts
      WHERE medium = $1 AND provider_user_id = $2 AND provider_workspace_id = $3
        AND provider_channel_id = $4 AND communication_channel_ref = $5 AND disabled_at IS NULL`,
    [who.medium, who.sender, who.scope, who.conversation, who.ref]
  )
  expect(account.rowCount).toBe(1)
  const confirmed = await db.query(PREVIOUS_IMAGE_CONFIRM_EXISTING_ACCOUNT_SQL, [
    account.rows[0]!.id,
    who.ref,
    who.medium === 'teams' ? who.account : null,
  ])
  expect(confirmed.rowCount).toBe(1)
}

async function deleteChannel(db: Queryable, who: Person): Promise<void> {
  const disabled = await db.query(PREVIOUS_IMAGE_CHANNEL_DELETION_SQL, [who.ref])
  expect(disabled.rowCount).toBe(1)
}

async function inTransaction<T>(pool: Pool, work: (db: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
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

/** Runs `work` as the database role every control-api image serves with. */
async function asRuntimeRole(
  pool: Pool,
  work: (client: PoolClient) => Promise<void>
): Promise<void> {
  const client = await pool.connect()
  try {
    await client.query('SET ROLE control_api_runtime')
    await work(client)
  } finally {
    await client.query('RESET ROLE')
    client.release()
  }
}

/** The email link: the identity and the projected account in one transaction. */
async function linkByEmail(pool: Pool, who: Person): Promise<void> {
  await inTransaction(pool, async db => {
    await insertIdentity(db, who, 'email')
    const account = await db.query(PREVIOUS_IMAGE_PROJECTED_ACCOUNT_SQL, accountValues(who))
    expect(account.rowCount).toBe(1)
  })
}

/** A code confirm whose transaction starts before the email link and ends after it. */
async function linkByEmailInsideConfirm(pool: Pool, who: Person): Promise<void> {
  await inTransaction(pool, async confirm => {
    await confirm.query('SELECT now()')
    await linkByEmail(pool, who)
    await confirmExistingAccount(confirm, who)
  })
}

/** One administrative event with its stream row, which the schema requires in one transaction. */
function insertEvent(db: Queryable, action: string, targetType: string) {
  return db.query(
    `WITH inserted AS (
       INSERT INTO administrative_events (
         source_kind, source_service, source_event_id, idempotency_key, event_kind, action, outcome,
         service_sub, target_type, target_ref, payload_sha256, occurred_at
       ) VALUES ('control_api_local', 'control-api', $1, $2, 'service_action', $3, 'committed',
                 'control-api', $4, $5, $6, now())
       RETURNING event_id, occurred_at, ingested_at, payload_sha256
     )
     INSERT INTO governed_event_stream
       (event_family, event_id, schema_version, occurred_at, ingested_at, environment, payload_sha256)
     SELECT 'administrative', event_id, 1, occurred_at, ingested_at, 'integration', payload_sha256
       FROM inserted`,
    [
      `fixture-${randomUUID()}`,
      randomBytes(32).toString('hex'),
      action,
      targetType,
      `${targetType}:${randomUUID()}`,
      randomBytes(32).toString('hex'),
    ]
  )
}

const migration0171 = () => {
  const migration = CONTROL_API_MIGRATIONS.find(
    candidate => candidate.version === EXTERNAL_CHANNEL_LINK_REVALIDATION_MIGRATION
  )
  if (!migration) throw new Error('0171 is not registered')
  return migration
}

/** The text of every statement 0171 sends, read by running it against a stand-in. */
async function statementsOf0171(): Promise<string[]> {
  const statements: string[] = []
  const recorder = {
    query: async (text: string) => {
      statements.push(text)
      return { rows: [], rowCount: 0 }
    },
  }
  await applyExternalChannelLinkRevalidation(recorder as never)
  return statements
}

const deployFile = (name: string) =>
  fileURLToPath(new URL(`../../deploy/scripts/${name}`, import.meta.url))

const RUNTIME_PROFILES = 'control-api-runtime-access-profiles.tsv'
const WORKFLOW_RECIPES_PROFILES = 'workflow-recipes-runtime-access-profiles.tsv'

// Runs the migration Job's own access comparison of both roles. Only the
// adapter that sends its queries through kubectl is replaced, by one that sends
// them to `connectionString`.
function runDeploymentAccessComparison(
  connectionString: string,
  profiles: { runtime?: string; workflowRecipes?: string } = {}
): { status: number | null; stderr: string } {
  const script = readFileSync(deployFile('run-control-api-db-migration.sh'), 'utf8')
  const from = script.indexOf('\nruntime_access_contract_values() {')
  const to = script.indexOf('\nverify_db_migration_state() {', from)
  if (from < 0 || to < 0) throw new Error('Deployment access verifiers are missing')
  const result = spawnSync(
    'bash',
    [
      '-c',
      `set -euo pipefail
RUNTIME_ACCESS_PROFILES_FILE="$1"
RUNTIME_SEQUENCE_ACCESS_PROFILES_FILE="$2"
WORKFLOW_RECIPES_ACCESS_PROFILES_FILE="$3"
WORKFLOW_RECIPES_COLUMN_ACCESS_PROFILES_FILE="$4"
die() { printf '%s\\n' "$*" >&2; exit 1; }
assert_db_query_equals() {
  local description="$1" expected="$2" sql="$3" actual
  actual="$(psql "$COMPARED_DATABASE" -v ON_ERROR_STOP=1 -At -c "$sql")" \\
    || die "\${description} (query failed)"
  [[ "$actual" == "$expected" ]] \\
    || die "\${description} (expected \${expected}, got '\${actual:-<empty>}')"
}
${script.slice(from, to)}
verify_runtime_access_contract
verify_workflow_recipes_runtime_boundary`,
      'deployment-access-comparison',
      profiles.runtime ?? deployFile(RUNTIME_PROFILES),
      deployFile('control-api-runtime-sequence-access-profiles.tsv'),
      profiles.workflowRecipes ?? deployFile(WORKFLOW_RECIPES_PROFILES),
      deployFile('workflow-recipes-runtime-column-access-profiles.tsv'),
    ],
    {
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, COMPARED_DATABASE: connectionString },
    }
  )
  if (result.error) throw result.error
  return { status: result.status, stderr: result.stderr }
}

describeRealPostgres('migration 0171 email link recheck schema (real PostgreSQL)', () => {
  let adminPool: Pool
  const pools: Pool[] = []
  const databases: string[] = []

  function databaseUrl(database: string): string {
    const url = new URL(adminUrl!)
    url.pathname = `/${database}`
    return url.toString()
  }

  // initDb through the runner; `statements` receives the text of every statement
  // sent, and `beforeStatement` runs before each one is sent.
  async function runInitDb(
    pool: Pool,
    statements: string[] = [],
    beforeStatement?: (statement: string) => Promise<void>
  ): Promise<void> {
    await initDb({
      connect: async () => {
        const client = await pool.connect()
        return new Proxy(client, {
          get(target, property) {
            const value = Reflect.get(target, property, target) as unknown
            if (typeof value !== 'function') return value
            if (property !== 'query') return value.bind(target)
            return async (...args: unknown[]) => {
              const [query] = args
              const text = typeof query === 'string' ? query : (query as { text: string }).text
              statements.push(text)
              await beforeStatement?.(text)
              return value.apply(target, args)
            }
          },
        })
      },
    })
  }

  // Runs initDb and returns the fields of every line 0171 logs.
  async function runInitDbReading0171Log(pool: Pool): Promise<Array<Record<string, unknown>>> {
    const info = vi.fn()
    const childSpy = vi
      .spyOn(rootLogger, 'child')
      .mockReturnValue({ info, warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never)
    try {
      await runInitDb(pool)
    } finally {
      childSpy.mockRestore()
    }
    return info.mock.calls
      .map(([fields]) => fields as Record<string, unknown>)
      .filter(fields => fields.migration === EXTERNAL_CHANNEL_LINK_REVALIDATION_MIGRATION)
  }

  async function createDatabase(prefix: string): Promise<{ pool: Pool; url: string }> {
    const database = `${prefix}_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    databases.push(database)
    const url = databaseUrl(database)
    const pool = new Pool({ connectionString: url })
    pools.push(pool)
    return { pool, url }
  }

  // A database as the previous image leaves it: initDb runs every migration
  // with 0171's body replaced by nothing, then its receipt is removed so the
  // next initDb applies the real body.
  async function databaseBefore0171(prefix: string): Promise<{ pool: Pool; url: string }> {
    const created = await createDatabase(prefix)
    const migration = migration0171()
    const realApply = migration.apply
    migration.apply = async () => {}
    try {
      await runInitDb(created.pool)
    } finally {
      migration.apply = realApply
    }
    await forgetReceipt(created.pool)
    const pauses = await created.pool.query<{ present: boolean }>(
      `SELECT to_regclass('public.external_channel_lookup_pauses') IS NOT NULL AS present`
    )
    expect(pauses.rows).toEqual([{ present: false }])
    return created
  }

  async function forgetReceipt(pool: Pool): Promise<void> {
    const deleted = await pool.query('DELETE FROM schema_migrations WHERE version = $1', [
      EXTERNAL_CHANNEL_LINK_REVALIDATION_MIGRATION,
    ])
    expect(deleted.rowCount).toBe(1)
  }

  beforeAll(() => {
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

  it('the backfill marks code-confirmed email links', async () => {
    const { pool } = await databaseBefore0171('mig0171_backfill')
    const fixtures: Array<{ name: string; who: Person; origin: 'email' | 'code' }> = []
    const add = (name: string, who: Person, origin: 'email' | 'code') => {
      fixtures.push({ name, who, origin })
    }

    for (const medium of ['slack', 'teams'] as const) {
      const activeConfirm = person(medium)
      await linkByEmail(pool, activeConfirm)
      await confirmExistingAccount(pool, activeConfirm)
      add(`${medium}: active account confirmed after the link`, activeConfirm, 'code')

      const disabledConfirm = person(medium)
      await linkByEmail(pool, disabledConfirm)
      await confirmExistingAccount(pool, disabledConfirm)
      await deleteChannel(pool, disabledConfirm)
      add(`${medium}: disabled account confirmed after the link`, disabledConfirm, 'code')

      const earlierConfirm = person(medium)
      await linkByEmailInsideConfirm(pool, earlierConfirm)
      add(`${medium}: active account with an earlier confirm time`, earlierConfirm, 'code')

      const olderDisabled = person(medium)
      await confirmNewAccount(pool, olderDisabled)
      await deleteChannel(pool, olderDisabled)
      await linkByEmail(pool, elsewhere(olderDisabled))
      add(`${medium}: disabled account older than the link`, olderDisabled, 'email')

      const projectedOnly = person(medium)
      await linkByEmail(pool, projectedOnly)
      add(`${medium}: projected accounts only`, projectedOnly, 'email')

      const otherUser = person(medium)
      await linkByEmail(pool, otherUser)
      await confirmNewAccount(pool, { ...elsewhere(otherUser), userId: randomUUID() })
      add(`${medium}: account of another user`, otherUser, 'email')

      const otherScope = person(medium)
      await linkByEmail(pool, otherScope)
      await confirmNewAccount(pool, {
        ...elsewhere(otherScope),
        scope: `fixture-scope-${randomUUID()}`,
      })
      add(`${medium}: account of another workspace`, otherScope, 'email')

      const otherAccount = person(medium)
      await linkByEmail(pool, otherAccount)
      await confirmNewAccount(
        pool,
        person(medium, { userId: otherAccount.userId, scope: otherAccount.scope })
      )
      add(`${medium}: another provider account of the same user`, otherAccount, 'email')

      const deletedConfirm = person(medium)
      await linkByEmail(pool, deletedConfirm)
      const confirmedElsewhere = elsewhere(deletedConfirm)
      const deletedId = await confirmNewAccount(pool, confirmedElsewhere)
      await deleteChannel(pool, confirmedElsewhere)
      const deleted = await pool.query(PREVIOUS_IMAGE_ACCOUNT_DELETE_SQL, [
        deletedId,
        deletedConfirm.userId,
      ])
      expect(deleted.rowCount).toBe(1)
      add(`${medium}: confirmed account deleted`, deletedConfirm, 'email')

      const ended = person(medium)
      await linkByEmail(pool, ended)
      await confirmExistingAccount(pool, ended)
      const endedKey = await pool.query(PREVIOUS_IMAGE_KEY_END_SQL, [
        ended.medium,
        ended.scope,
        ended.account,
        'user_unlink',
      ])
      expect(endedKey.rowCount).toBe(1)
      add(`${medium}: ended link`, ended, 'email')

      const codeLink = person(medium)
      await insertIdentity(pool, codeLink, 'code')
      await confirmNewAccount(pool, codeLink)
      add(`${medium}: code link`, codeLink, 'code')
    }

    const originByFixture = async () => {
      const { rows } = await pool.query<{ account: string; origin: string }>(
        `SELECT provider_account_id AS account, origin FROM external_channel_identities`
      )
      expect(rows).toHaveLength(fixtures.length)
      const byAccount = new Map(rows.map(row => [row.account, row.origin]))
      return Object.fromEntries(fixtures.map(({ name, who }) => [name, byAccount.get(who.account)]))
    }
    // Everything the backfill must leave alone: each identity without its
    // origin, and each account row.
    const rest = async () => ({
      identities: (
        await pool.query(
          `SELECT id, user_id, medium, provider_scope_id, provider_account_id, created_at::text,
                  disabled_at::text, disabled_reason
             FROM external_channel_identities ORDER BY id`
        )
      ).rows,
      accounts: (
        await pool.query(
          `SELECT to_jsonb(account) AS account
             FROM workflow_approval_medium_accounts account ORDER BY id`
        )
      ).rows,
    })

    // The order of confirm and link that the time bound decides on.
    const { rows: confirmedBeforeLink } = await pool.query<{ account: string }>(
      `SELECT i.provider_account_id AS account
         FROM external_channel_identities i
         JOIN workflow_approval_medium_accounts a
           ON a.medium = i.medium AND a.user_id = i.user_id
          AND a.provider_workspace_id = i.provider_scope_id
          AND COALESCE(a.provider_directory_user_id, a.provider_user_id) = i.provider_account_id
        WHERE NOT a.projected AND a.verified_at < i.created_at`
    )
    expect(confirmedBeforeLink.map(row => row.account).sort()).toEqual(
      fixtures
        .filter(({ name }) => /earlier confirm time|older than the link/.test(name))
        .map(({ who }) => who.account)
        .sort()
    )
    expect(await originByFixture()).toEqual(
      Object.fromEntries(
        fixtures.map(({ name }) => [name, name.endsWith('code link') ? 'code' : 'email'])
      )
    )
    const restBefore = await rest()

    const firstRun = await runInitDbReading0171Log(pool)
    const expected = Object.fromEntries(fixtures.map(({ name, origin }) => [name, origin]))
    expect(await originByFixture()).toEqual(expected)
    expect(firstRun).toEqual([
      { migration: EXTERNAL_CHANNEL_LINK_REVALIDATION_MIGRATION, codeLinks: 6 },
    ])
    expect(await rest()).toEqual(restBefore)

    await forgetReceipt(pool)
    expect(await runInitDbReading0171Log(pool)).toEqual([
      { migration: EXTERNAL_CHANNEL_LINK_REVALIDATION_MIGRATION, codeLinks: 0 },
    ])
    expect(await originByFixture()).toEqual(expected)
    expect(await rest()).toEqual(restBefore)
  }, 180_000)

  it('schema of 0171 and a second start', async () => {
    const { pool, url } = await databaseBefore0171('mig0171_schema')
    expect(migration0171().lockRetries).toBe(2)

    // What the previous image can have written: an identity of every state, an
    // administrative event of every action and target type, a remembered sender.
    const previousActions = [
      'agent_mutation',
      'host_mutation',
      'permission_grant',
      'permission_revoke',
      'delegated_resource_mutation',
      'folder_mutation',
      'resource_mutation',
      'configuration_mutation',
      'service_maintenance',
      'control_admin_deleted',
    ]
    const previousTargetTypes = [
      'agent',
      'host',
      'permission',
      'delegated_resource',
      'folder',
      'resource',
      'configuration',
      'service',
      'control_admin',
    ]
    const linked = person('slack')
    await linkByEmail(pool, linked)
    for (const reason of ['user_unlink', 'admin_removal', 'retire']) {
      const ended = person('teams')
      await linkByEmail(pool, ended)
      const end = await pool.query(PREVIOUS_IMAGE_KEY_END_SQL, [
        ended.medium,
        ended.scope,
        ended.account,
        reason,
      ])
      expect(end.rowCount).toBe(1)
    }
    for (const [index, action] of previousActions.entries()) {
      const targetType = previousTargetTypes[index % previousTargetTypes.length]!
      expect((await insertEvent(pool, action, targetType)).rowCount).toBe(1)
    }
    const remembered = person('slack')
    await pool.query(PREVIOUS_IMAGE_REMEMBER_SENDER_SQL, [
      remembered.ref,
      remembered.medium,
      remembered.scope,
      remembered.account,
      null,
      'no_user_match',
      null,
    ])

    const rememberWithoutCount = (db: Queryable) =>
      db.query<{ attempt_count: number }>(
        `INSERT INTO external_channel_unmatched_senders(
           communication_channel_ref, medium, provider_scope_id, provider_account_id,
           first_seen_at, last_seen_at, looked_up_at
         ) VALUES ('channels/fixture', 'slack', 'fixture-scope', 'U-fixture', now(), now(), now())
         RETURNING attempt_count`
      )
    const endLinked = (reason: string) =>
      pool.query(PREVIOUS_IMAGE_KEY_END_SQL, [linked.medium, linked.scope, linked.account, reason])

    // Before 0171 the schema refuses what the migration allows.
    await expect(rememberWithoutCount(pool)).rejects.toMatchObject({
      code: '23502',
      column: 'attempt_count',
    })
    await expect(endLinked('email_revalidation')).rejects.toMatchObject({
      code: '23514',
      constraint: 'external_channel_identities_disabled_reason_check',
    })

    const own = await statementsOf0171()
    expect(own.length).toBeGreaterThan(0)
    const firstStart: string[] = []
    await runInitDb(pool, firstStart)
    expect(firstStart.filter(statement => own.includes(statement))).toEqual(own)
    const receipts = async () =>
      (
        await pool.query(
          `SELECT to_jsonb(receipt) AS receipt FROM schema_migrations receipt WHERE version = $1`,
          [EXTERNAL_CHANNEL_LINK_REVALIDATION_MIGRATION]
        )
      ).rows
    const receipt = await receipts()
    expect(receipt).toHaveLength(1)

    const column = await pool.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'external_channel_identities'
          AND column_name = 'email_checked_at'`
    )
    expect(column.rows, 'external_channel_identities.email_checked_at').toEqual([
      { data_type: 'timestamp with time zone', is_nullable: 'YES', column_default: null },
    ])
    const checked = await pool.query(
      `SELECT count(*)::int AS identities, count(email_checked_at)::int AS checked
         FROM external_channel_identities`
    )
    expect(checked.rows).toEqual([{ identities: 4, checked: 0 }])
    const constraints = await pool.query(
      `SELECT conname, convalidated FROM pg_constraint
        WHERE contype = 'c'
          AND conname IN ('external_channel_identities_disabled_reason_check',
                          'administrative_events_action_check',
                          'administrative_events_target_type_check')
        ORDER BY conname`
    )
    expect(constraints.rows).toEqual([
      { conname: 'administrative_events_action_check', convalidated: true },
      { conname: 'administrative_events_target_type_check', convalidated: true },
      { conname: 'external_channel_identities_disabled_reason_check', convalidated: true },
    ])

    await expect(endLinked('not_a_reason')).rejects.toMatchObject({
      code: '23514',
      constraint: 'external_channel_identities_disabled_reason_check',
    })
    expect((await endLinked('email_revalidation')).rowCount).toBe(1)

    await expect(insertEvent(pool, 'not_an_action', 'service')).rejects.toMatchObject({
      code: '23514',
      constraint: 'administrative_events_action_check',
    })
    await expect(
      insertEvent(pool, 'service_maintenance', 'not_a_target_type')
    ).rejects.toMatchObject({
      code: '23514',
      constraint: 'administrative_events_target_type_check',
    })
    expect(
      (await insertEvent(pool, 'external_channel_link_ended', 'external_channel_identity')).rowCount
    ).toBe(1)

    await asRuntimeRole(pool, async runtime => {
      expect((await rememberWithoutCount(runtime)).rows).toEqual([{ attempt_count: 1 }])

      const pause = (medium: string, cause: string) =>
        runtime.query(
          `INSERT INTO external_channel_lookup_pauses(
             communication_channel_ref, medium, paused_until, cause
           ) VALUES ('channels/fixture', $1, now() + interval '60 seconds', $2)`,
          [medium, cause]
        )
      expect((await pause('slack', 'permission_missing')).rowCount).toBe(1)
      expect((await pause('teams', 'failed')).rowCount).toBe(1)
      await expect(pause('slack', 'failed')).rejects.toMatchObject({ code: '23505' })
      await expect(pause('telegram', 'failed')).rejects.toMatchObject({ code: '23514' })
      await expect(pause('slack', 'paused')).rejects.toMatchObject({ code: '23514' })
      const updated = await runtime.query(
        `UPDATE external_channel_lookup_pauses SET cause = 'failed' WHERE medium = 'slack'
         RETURNING updated_at IS NOT NULL AS stamped`
      )
      expect(updated.rows).toEqual([{ stamped: true }])
      const deleted = await runtime.query(
        `DELETE FROM external_channel_lookup_pauses WHERE medium = 'teams'`
      )
      expect(deleted.rowCount).toBe(1)
      await expect(runtime.query('TRUNCATE external_channel_lookup_pauses')).rejects.toMatchObject({
        code: '42501',
      })
    })

    const stored = async () =>
      (
        await pool.query(
          `SELECT (SELECT count(*)::int FROM administrative_events) AS events,
                  (SELECT count(*)::int FROM administrative_events
                    WHERE action = 'external_channel_link_ended') AS ended_events,
                  (SELECT count(*)::int FROM external_channel_identities
                    WHERE disabled_reason = 'email_revalidation') AS ended_links,
                  (SELECT count(*)::int FROM external_channel_unmatched_senders) AS senders,
                  (SELECT count(*)::int FROM external_channel_lookup_pauses) AS pauses`
        )
      ).rows
    const beforeSecondStart = await stored()
    expect(beforeSecondStart).toEqual([
      {
        events: previousActions.length + 1,
        ended_events: 1,
        ended_links: 1,
        senders: 2,
        pauses: 1,
      },
    ])
    const secondStart: string[] = []
    await runInitDb(pool, secondStart)
    expect(secondStart.length).toBeGreaterThan(0)
    expect(secondStart.filter(statement => own.includes(statement))).toEqual([])
    expect(await receipts()).toEqual(receipt)
    expect(await stored()).toEqual(beforeSecondStart)

    // The migration Job's access comparison, with the lists as shipped and then
    // without the entry of the pause table in one of them.
    expect(runDeploymentAccessComparison(url)).toEqual({ status: 0, stderr: '' })
    const directory = mkdtempSync(join(tmpdir(), 'mig0171-profiles-'))
    try {
      for (const { list, file, entry, role } of [
        {
          list: 'runtime',
          file: RUNTIME_PROFILES,
          entry: 'external_channel_lookup_pauses\tlegacy_dml',
          role: 'control_api_runtime',
        },
        {
          list: 'workflowRecipes',
          file: WORKFLOW_RECIPES_PROFILES,
          entry: 'external_channel_lookup_pauses\tnone',
          role: 'workflow_recipes_runtime',
        },
      ] as const) {
        const lines = readFileSync(deployFile(file), 'utf8').split('\n')
        expect(lines, file).toContain(entry)
        const withoutEntry = join(directory, file)
        writeFileSync(withoutEntry, lines.filter(line => line !== entry).join('\n'))
        expect(runDeploymentAccessComparison(url, { [list]: withoutEntry })).toEqual({
          status: 1,
          stderr: `${role} relation privileges differ from the explicit access contract (expected 0, got '1')\n`,
        })
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }, 180_000)

  it('adds the administrative event CHECKs without a scan and validates them after the schema commit', async () => {
    const { pool } = await databaseBefore0171('mig0171_validation')
    expect((await insertEvent(pool, 'service_maintenance', 'service')).rowCount).toBe(1)
    expect((await insertEvent(pool, 'control_admin_deleted', 'control_admin')).rowCount).toBe(1)

    // Read from another session, which sees only what is committed.
    const validity = async () =>
      (
        await pool.query<{ conname: string; convalidated: boolean }>(
          `SELECT conname, convalidated FROM pg_constraint
            WHERE conrelid = 'administrative_events'::regclass AND conname = ANY($1)
            ORDER BY conname`,
          [EVENT_CHECKS]
        )
      ).rows
    const beforeValidation: Array<{ validating: string; validity: unknown }> = []
    const statements: string[] = []
    await runInitDb(pool, statements, async statement => {
      const validating = EVENT_VALIDATION.exec(statement)?.[1]
      if (validating) beforeValidation.push({ validating, validity: await validity() })
    })

    // 0171 is the only pending version, so these are its two statements.
    const added = statements.flatMap(statement => [
      ...statement.matchAll(
        /ALTER TABLE administrative_events\s+ADD CONSTRAINT (\w+)\s+CHECK \([^;]*\)( NOT VALID)?;/g
      ),
    ])
    expect(added.map(([, constraint, notValid]) => [constraint, notValid])).toEqual(
      EVENT_CHECKS.map(constraint => [constraint, ' NOT VALID'])
    )

    // Both constraints are committed unvalidated before the first validation,
    // and each validation commits on its own.
    expect(beforeValidation).toEqual([
      {
        validating: EVENT_CHECKS[0],
        validity: EVENT_CHECKS.map(conname => ({ conname, convalidated: false })),
      },
      {
        validating: EVENT_CHECKS[1],
        validity: EVENT_CHECKS.map((conname, index) => ({ conname, convalidated: index === 0 })),
      },
    ])
    expect(await validity()).toEqual(EVENT_CHECKS.map(conname => ({ conname, convalidated: true })))

    // The one receipt comes after both validations.
    const order = statements.flatMap(statement => {
      if (statement.includes('INSERT INTO schema_migrations')) return ['receipt']
      return EVENT_VALIDATION.exec(statement)?.[1] ?? []
    })
    expect(order).toEqual([...EVENT_CHECKS, 'receipt'])
  }, 180_000)

  it('refuses a new administrative event outside the lists before the CHECKs are validated', async () => {
    const { pool } = await databaseBefore0171('mig0171_unvalidated')
    const written: Array<Record<string, unknown>> = []
    const write = (action: string, targetType: string) =>
      insertEvent(pool, action, targetType).then(
        result => ({ rowCount: result.rowCount }),
        (error: { code?: string; constraint?: string }) => ({
          code: error.code,
          constraint: error.constraint,
        })
      )
    await runInitDb(pool, [], async statement => {
      if (EVENT_VALIDATION.exec(statement)?.[1] !== EVENT_CHECKS[0]) return
      written.push(
        await write('external_channel_link_ended', 'external_channel_identity'),
        await write('not_an_action', 'service'),
        await write('service_maintenance', 'not_a_target_type')
      )
    })
    expect(written).toEqual([
      { rowCount: 1 },
      { code: '23514', constraint: 'administrative_events_action_check' },
      { code: '23514', constraint: 'administrative_events_target_type_check' },
    ])
    const stored = await pool.query('SELECT action, target_type FROM administrative_events')
    expect(stored.rows).toEqual([
      { action: 'external_channel_link_ended', target_type: 'external_channel_identity' },
    ])
  }, 180_000)

  it('statements of the previous image still run on the new schema', async () => {
    const { pool } = await createDatabase('mig0171_previous_image')
    await runInitDb(pool)
    await asRuntimeRole(pool, async client => {
      const sender = person('slack')
      for (const attempts of [1, 2]) {
        const remembered = await client.query(PREVIOUS_IMAGE_REMEMBER_SENDER_SQL, [
          sender.ref,
          sender.medium,
          sender.scope,
          sender.account,
          null,
          'no_user_match',
          null,
        ])
        expect(remembered.rowCount).toBe(1)
        const row = await client.query(
          `SELECT attempt_count, outcome FROM external_channel_unmatched_senders
            WHERE provider_account_id = $1`,
          [sender.account]
        )
        expect(row.rows).toEqual([{ attempt_count: attempts, outcome: 'no_user_match' }])
      }

      for (const medium of ['slack', 'teams'] as const) {
        const who = person(medium)
        await insertIdentity(client, who, 'email')
        const projected = await client.query(
          PREVIOUS_IMAGE_PROJECTED_ACCOUNT_SQL,
          accountValues(who)
        )
        expect(projected.rowCount).toBe(1)

        // Its code confirm keeps the person's own active identity and writes the account.
        const key = [who.medium, who.scope, who.account]
        const identities = await client.query(PREVIOUS_IMAGE_KEY_IDENTITIES_SQL, key)
        expect(identities.rows).toEqual([
          expect.objectContaining({ userId: who.userId, disabledAt: null, disabledReason: null }),
        ])
        await confirmExistingAccount(client, who)

        // The link is left as an email link that was never checked: it is due.
        const link = await client.query(
          `SELECT i.origin, a.projected,
                  (i.email_checked_at IS NULL
                    OR i.email_checked_at <= now() - interval '1 day') AS due
             FROM external_channel_identities i
             JOIN workflow_approval_medium_accounts a
               ON a.user_id = i.user_id AND a.disabled_at IS NULL
            WHERE i.medium = $1 AND i.provider_scope_id = $2 AND i.provider_account_id = $3
              AND i.disabled_at IS NULL`,
          key
        )
        expect(link.rows).toEqual([{ origin: 'email', projected: false, due: true }])
      }
    })
  }, 120_000)
})
