import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Pool } from 'pg'
import { CONTROL_API_MIGRATIONS, type DbClient, initDb } from '../src/db.js'
import {
  IDENTITY_MIGRATION_FOUNDATION_MIGRATION,
  applyIdentityMigrationFoundation,
} from '../src/migrations/identityMigrationFoundation.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.js'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const PLANS = 'identity_migration_plans'
const JOURNAL = 'identity_migration_journal'
const RUNTIME = 'control_api_runtime'
const GFS_ROLES = ['gfs_controller', 'gfs_controller_reader'] as const
const OTHER_ROLES = ['workflow_recipes_runtime', 'trace_maintenance_runtime', ...GFS_ROLES] as const
const PERMISSION_DENIED = '42501'
const CHECK_VIOLATION = '23514'
const UNIQUE_VIOLATION = '23505'
const DIGEST = 'a'.repeat(64)

// Statements of the image before this migration, copied from add7b7e4b:
// services/directory/invitationStore.ts:214-217 (its RETURNING list is
// shortened) and services/directory/users.ts:368-375. Old pods keep sending
// them while a rolling update replaces those pods.
const PREVIOUS_IMAGE_USER_INSERT = `INSERT INTO users(email, name)
       VALUES($1, $2)
       ON CONFLICT (email) DO NOTHING
       RETURNING id`
const PREVIOUS_IMAGE_EMAIL_UPDATE = `UPDATE users
          SET email = $2,
              email_set_at = CASE WHEN email IS DISTINCT FROM $2 THEN now() ELSE email_set_at END,
              name = CASE WHEN $3 THEN $4 ELSE name END,
              updated_at = NOW()
        WHERE id = $1
    RETURNING id`

const NOT_ADMINISTRATOR = { is_administrator: false, admin_authority_generation: '1' }

function quoteIdent(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

it('0174 changes users only after its last statement on the two new tables', async () => {
  const sent: string[] = []
  const recorder = {
    query: async (text: string) => {
      sent.push(text)
      return { rows: [], rowCount: 0 }
    },
  }
  await applyIdentityMigrationFoundation(recorder as unknown as Pick<DbClient, 'query'>)

  // Everything after the first statement on users runs under its exclusive lock.
  const sql = sent.join('\n')
  const lastOnNewTables = Math.max(sql.lastIndexOf(PLANS), sql.lastIndexOf(JOURNAL))
  expect(lastOnNewTables).toBeGreaterThan(-1)
  expect(sql.search(/\busers\b/)).toBeGreaterThan(lastOnNewTables)
})

describeRealPostgres('0174 identity migration schema on real PostgreSQL', () => {
  let adminPool: Pool
  let migrated: Pool
  const pools: Pool[] = []
  const databases: string[] = []

  function databaseUrl(database: string): URL {
    const url = new URL(adminUrl!)
    url.pathname = `/${database}`
    return url
  }

  async function createDatabase(prefix: string): Promise<{ pool: Pool; database: string }> {
    const database = `${prefix}_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE ${quoteIdent(database)}`)
    databases.push(database)
    const pool = new Pool({ connectionString: databaseUrl(database).toString() })
    pools.push(pool)
    return { pool, database }
  }

  const runInitDb = (pool: Pool) => initDb({ connect: () => pool.connect() })

  // A database as it stands before 0174 ran: initDb runs every migration with
  // the bodies of 0174 and of the ones after it replaced by nothing, then their
  // receipts are removed so the next initDb applies the real bodies.
  async function databaseWithout0174(prefix: string) {
    const created = await createDatabase(prefix)
    const from = CONTROL_API_MIGRATIONS.findIndex(
      migration => migration.version === IDENTITY_MIGRATION_FOUNDATION_MIGRATION
    )
    if (from < 0) throw new Error('0174 is not registered')
    const heldBack = CONTROL_API_MIGRATIONS.slice(from)
    const realApplies = heldBack.map(migration => migration.apply)
    for (const migration of heldBack) migration.apply = async () => {}
    try {
      await runInitDb(created.pool)
    } finally {
      heldBack.forEach((migration, index) => {
        migration.apply = realApplies[index]!
      })
    }
    await created.pool.query('DELETE FROM schema_migrations WHERE version = ANY($1::text[])', [
      heldBack.map(migration => migration.version),
    ])
    return created
  }

  /** One statement as a role: the SQLSTATE that refused it, or null. */
  async function refusedAs(pool: Pool, role: string, statement: string, values?: unknown[]) {
    const client = await pool.connect()
    try {
      await client.query(`SET ROLE ${role}`)
      await client.query(statement, values)
      return null
    } catch (error) {
      return (error as { code?: string }).code ?? String(error)
    } finally {
      await client.query('RESET ROLE')
      client.release()
    }
  }

  async function insertUser(pool: Pool, email = `fixture-${randomUUID()}@example.test`) {
    const result = await pool.query<{ id: string }>(PREVIOUS_IMAGE_USER_INSERT, [email, 'Fixture'])
    return result.rows[0]!.id
  }

  async function authority(pool: Pool, userId: string) {
    const result = await pool.query<typeof NOT_ADMINISTRATOR>(
      'SELECT is_administrator, admin_authority_generation FROM users WHERE id = $1',
      [userId]
    )
    return result.rows[0]
  }

  type PlanValues = Partial<{
    legacyAdminId: string
    proposedUserId: string
    observedTargetUserId: string | null
    revision: number
    classification: string
    blockers: string[]
    sourceCredentialClass: string
    targetCredentialClass: string | null
    digest: string
  }>

  const PLAN_UPSERT = `INSERT INTO ${PLANS}
      (legacy_admin_id, proposed_user_id, observed_target_user_id, revision, classification,
       blockers, contenders, observed_session_version, source_credential_class,
       target_credential_class, credential_evidence, observation_digest)
    VALUES ($1, $2, $3, $4, $5, $6, '[]', 1, $7, $8, '{}', $9)
    ON CONFLICT (legacy_admin_id) DO UPDATE SET
      revision = EXCLUDED.revision,
      observation_digest = EXCLUDED.observation_digest,
      updated_at = now()`

  function planValues(plan: PlanValues = {}): unknown[] {
    return [
      plan.legacyAdminId ?? randomUUID(),
      plan.proposedUserId ?? randomUUID(),
      plan.observedTargetUserId ?? null,
      plan.revision ?? 1,
      plan.classification ?? 'absent_user',
      plan.blockers ?? [],
      plan.sourceCredentialClass ?? 'supported',
      plan.targetCredentialClass ?? null,
      plan.digest ?? DIGEST,
    ]
  }

  type JournalValues = Partial<{
    action: string
    legacyAdminId: string | null
    actorId: string
    digest: string
    keyHash: string
    fingerprint: string
  }>

  const JOURNAL_INSERT = `INSERT INTO ${JOURNAL}
      (operation_id, action, outcome, legacy_admin_id, observation_digest, detail,
       actor_control_admin_id, actor_session_version, idempotency_key_hash, intent_fingerprint)
    VALUES (gen_random_uuid(), $1, 'recorded', $2, $3, '{}', $4, 1, $5, $6)`

  function journalValues(entry: JournalValues = {}): unknown[] {
    return [
      entry.action ?? 'classify',
      entry.legacyAdminId === undefined ? randomUUID() : entry.legacyAdminId,
      entry.digest ?? DIGEST,
      entry.actorId ?? randomUUID(),
      entry.keyHash ?? 'b'.repeat(64),
      entry.fingerprint ?? 'c'.repeat(64),
    ]
  }

  const rowsOf = async (pool: Pool, table: string) =>
    (await pool.query(`SELECT * FROM ${table} ORDER BY 1`)).rows

  /** Every privilege on a relation, a column or a function that a role, or PUBLIC, was granted. */
  async function grantsOf(pool: Pool, role: string): Promise<string[]> {
    const result = await pool.query<{ held: string }>(
      `SELECT granted.held
         FROM (
           SELECT c.relname || ' ' || a.privilege_type AS held, a.grantee
             FROM pg_class c, aclexplode(c.relacl) a
            WHERE c.relnamespace = 'public'::regnamespace
           UNION ALL
           SELECT c.relname || '.' || t.attname || ' ' || a.privilege_type, a.grantee
             FROM pg_attribute t JOIN pg_class c ON c.oid = t.attrelid, aclexplode(t.attacl) a
            WHERE c.relnamespace = 'public'::regnamespace
           UNION ALL
           SELECT p.proname || '() ' || a.privilege_type, a.grantee
             FROM pg_proc p, aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
            WHERE p.pronamespace = 'public'::regnamespace
         ) granted
        WHERE granted.grantee IN (0, $1::regrole::oid)
        ORDER BY granted.held`,
      [role]
    )
    return result.rows.map(row => row.held)
  }

  // Runs the function of provision-gfs-db.sh as written, with `kc` replaced by
  // one that drops the kubectl part and runs the psql command that follows it.
  function verifyRoleContract(database: string, role: string, canLogIn: boolean) {
    const script = readFileSync(
      new URL('../../deploy/scripts/provision-gfs-db.sh', import.meta.url),
      'utf8'
    )
    const from = script.indexOf('\nverify_role_contract() {')
    const to = script.indexOf('\nverify_role() {', from)
    if (from < 0 || to < 0) throw new Error('verify_role_contract is missing')
    const url = databaseUrl(database)
    const result = spawnSync(
      'bash',
      [
        '-c',
        `set -euo pipefail
log() { :; }
kc() { while [ "$1" != psql ]; do shift; done; "$@"; }
${script.slice(from, to)}
verify_role_contract "$1" "$2" "$3"`,
        'gfs-role-contract',
        role,
        role === 'gfs_controller' ? 'writer' : 'reader',
        String(canLogIn),
      ],
      {
        encoding: 'utf8',
        timeout: 30_000,
        env: {
          ...process.env,
          PG_NS: 'unused',
          PG_DEPLOY: 'unused',
          PG_DB: database,
          PG_SUPERUSER: decodeURIComponent(url.username),
          PGHOST: url.hostname,
          PGPORT: url.port,
          PGPASSWORD: decodeURIComponent(url.password),
        },
      }
    )
    if (result.error) throw result.error
    // A refused contract is the script's own `SELECT 1/0`; anything else is an error.
    if (result.status === 0) return 'passes'
    return result.stderr.includes('division by zero') ? 'refused' : result.stderr
  }

  /** The verdict for both GFS roles, which have to agree. */
  async function gfsRoleContract({ pool, database }: { pool: Pool; database: string }) {
    const verdicts: string[] = []
    for (const role of GFS_ROLES) {
      const login = await pool.query<{ rolcanlogin: boolean }>(
        'SELECT rolcanlogin FROM pg_roles WHERE rolname = $1',
        [role]
      )
      verdicts.push(verifyRoleContract(database, role, login.rows[0]!.rolcanlogin))
    }
    return verdicts
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    migrated = (await createDatabase('mig0174')).pool
    await runInitDb(migrated)
  }, 120_000)

  afterAll(async () => {
    try {
      for (const pool of pools) await endPoolAndWaitForClients(pool)
      for (const database of databases) {
        await waitForDatabaseConnectionsToClose(adminPool, database)
        await adminPool.query(`DROP DATABASE IF EXISTS ${quoteIdent(database)}`)
      }
    } finally {
      await adminPool?.end()
    }
  })

  it('existing users are not administrators and start at generation 1', async () => {
    const { pool } = await databaseWithout0174('mig0174_upgrade')
    const existing = [await insertUser(pool), await insertUser(pool)]
    const before = await rowsOf(pool, 'users')
    expect(Object.keys(before[0]!)).not.toContain('is_administrator')

    await runInitDb(pool)

    expect(await rowsOf(pool, 'users')).toEqual(
      before.map(row => ({ ...row, ...NOT_ADMINISTRATOR }))
    )
    expect(before.map(row => row.id).sort()).toEqual([...existing].sort())
    const receipt = await pool.query('SELECT version FROM schema_migrations WHERE version = $1', [
      IDENTITY_MIGRATION_FOUNDATION_MIGRATION,
    ])
    expect(receipt.rowCount).toBe(1)
  }, 120_000)

  it('an old-style users insert that names its columns still works', async () => {
    const email = `old-style-${randomUUID()}@example.test`
    expect(
      await refusedAs(migrated, RUNTIME, PREVIOUS_IMAGE_USER_INSERT, [email, 'Old style'])
    ).toBeNull()
    const stored = await migrated.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [
      email,
    ])
    expect(stored.rowCount).toBe(1)
    expect(await authority(migrated, stored.rows[0]!.id)).toEqual(NOT_ADMINISTRATOR)
  })

  it('an email or password change leaves admin_authority_generation at 1', async () => {
    const userId = await insertUser(migrated)
    const passwordGeneration = async () =>
      (
        await migrated.query<{ password_auth_generation: string }>(
          'SELECT password_auth_generation FROM users WHERE id = $1',
          [userId]
        )
      ).rows[0]!.password_auth_generation
    const start = Number(await passwordGeneration())

    expect(
      await refusedAs(migrated, RUNTIME, PREVIOUS_IMAGE_EMAIL_UPDATE, [
        userId,
        `changed-${randomUUID()}@example.test`,
        false,
        null,
      ])
    ).toBeNull()
    expect(
      await refusedAs(migrated, RUNTIME, 'UPDATE users SET password_hash = $2 WHERE id = $1', [
        userId,
        'synthetic-changed',
      ])
    ).toBeNull()

    // The generation that these changes do raise shows that both were written.
    expect(Number(await passwordGeneration())).toBe(start + 2)
    expect(await authority(migrated, userId)).toEqual(NOT_ADMINISTRATOR)
  })

  it('lowering it is rejected', async () => {
    const userId = await insertUser(migrated)
    const set = (generation: number) =>
      refusedAs(
        migrated,
        RUNTIME,
        'UPDATE users SET admin_authority_generation = $2 WHERE id = $1',
        [userId, generation]
      )
    expect(await set(3)).toBeNull()
    expect(await set(2)).toBe(CHECK_VIOLATION)
    expect((await authority(migrated, userId))?.admin_authority_generation).toBe('3')
    expect(await set(3)).toBeNull()
    expect(await set(4)).toBeNull()

    // The first value of a row has no earlier one, so only the column CHECK stops it.
    expect(
      await refusedAs(
        migrated,
        RUNTIME,
        'INSERT INTO users (email, name, admin_authority_generation) VALUES ($1, $2, 0)',
        [`zero-${randomUUID()}@example.test`, 'Zero']
      )
    ).toBe(CHECK_VIOLATION)
  })

  it('the runtime role can upsert plans but not delete or truncate them', async () => {
    const legacyAdminId = randomUUID()
    const first = planValues({ legacyAdminId })
    const second = planValues({ legacyAdminId, revision: 2 })
    expect(await refusedAs(migrated, RUNTIME, PLAN_UPSERT, first)).toBeNull()
    expect(await refusedAs(migrated, RUNTIME, PLAN_UPSERT, second)).toBeNull()
    expect(await refusedAs(migrated, RUNTIME, `SELECT * FROM ${PLANS}`)).toBeNull()

    expect(await refusedAs(migrated, RUNTIME, `DELETE FROM ${PLANS}`)).toBe(PERMISSION_DENIED)
    expect(await refusedAs(migrated, RUNTIME, `TRUNCATE ${PLANS}`)).toBe(PERMISSION_DENIED)
    const kept = await migrated.query(
      `SELECT revision, proposed_user_id FROM ${PLANS} WHERE legacy_admin_id = $1`,
      [legacyAdminId]
    )
    expect(kept.rows).toEqual([{ revision: '2', proposed_user_id: first[1] }])

    for (const role of OTHER_ROLES) {
      for (const statement of [`SELECT revision FROM ${PLANS}`, `DELETE FROM ${PLANS}`]) {
        expect(await refusedAs(migrated, role, statement), role).toBe(PERMISSION_DENIED)
      }
      expect(await refusedAs(migrated, role, PLAN_UPSERT, planValues()), role).toBe(
        PERMISSION_DENIED
      )
    }
  })

  it('the runtime role can append to the journal but not update, delete or truncate it', async () => {
    const legacyAdminId = randomUUID()
    const entry = journalValues({ legacyAdminId })
    expect(await refusedAs(migrated, RUNTIME, JOURNAL_INSERT, entry)).toBeNull()
    expect(await refusedAs(migrated, RUNTIME, `SELECT * FROM ${JOURNAL}`)).toBeNull()

    for (const statement of [
      `UPDATE ${JOURNAL} SET outcome = 'changed'`,
      `DELETE FROM ${JOURNAL}`,
      `TRUNCATE ${JOURNAL}`,
    ]) {
      expect(await refusedAs(migrated, RUNTIME, statement), statement).toBe(PERMISSION_DENIED)
    }
    const kept = await migrated.query(`SELECT outcome FROM ${JOURNAL} WHERE legacy_admin_id = $1`, [
      legacyAdminId,
    ])
    expect(kept.rows).toEqual([{ outcome: 'recorded' }])

    for (const role of OTHER_ROLES) {
      expect(await refusedAs(migrated, role, `SELECT outcome FROM ${JOURNAL}`), role).toBe(
        PERMISSION_DENIED
      )
      expect(await refusedAs(migrated, role, JOURNAL_INSERT, journalValues()), role).toBe(
        PERMISSION_DENIED
      )
    }
  })

  it.each<[string, PlanValues, string]>([
    ['a blocked plan without a blocker', { classification: 'blocked' }, CHECK_VIOLATION],
    ['a blocker on a plan that is not blocked', { blockers: ['x'] }, CHECK_VIOLATION],
    ['another classification', { classification: 'other' }, CHECK_VIOLATION],
    ['another source credential class', { sourceCredentialClass: 'other' }, CHECK_VIOLATION],
    ['another target credential class', { targetCredentialClass: 'other' }, CHECK_VIOLATION],
    ['revision 0', { revision: 0 }, CHECK_VIOLATION],
    ['a digest that is not SHA-256 in hex', { digest: 'A'.repeat(64) }, CHECK_VIOLATION],
  ])('the plan table refuses %s', async (_name, invalid, refusal) => {
    const accepted = { classification: 'blocked', blockers: ['x'], targetCredentialClass: 'absent' }
    expect(await refusedAs(migrated, RUNTIME, PLAN_UPSERT, planValues(accepted))).toBeNull()
    expect(await refusedAs(migrated, RUNTIME, PLAN_UPSERT, planValues(invalid))).toBe(refusal)
  })

  it('the plan table takes every classification and every credential class', async () => {
    const classes = ['supported', 'unsupported', 'unverified', 'absent']
    const allowed: PlanValues[] = [
      { classification: 'existing_user', observedTargetUserId: randomUUID() },
      { classification: 'absent_user' },
      { classification: 'blocked', blockers: ['x'] },
      { classification: 'disabled_source' },
      ...classes.map(sourceCredentialClass => ({ sourceCredentialClass })),
      ...[...classes, null].map(targetCredentialClass => ({ targetCredentialClass })),
    ]
    for (const plan of allowed) {
      const legacyAdminId = randomUUID()
      const values = planValues({ ...plan, legacyAdminId })
      expect(
        await refusedAs(migrated, RUNTIME, PLAN_UPSERT, values),
        JSON.stringify(plan)
      ).toBeNull()
      const stored = await migrated.query(
        `SELECT classification, source_credential_class, target_credential_class
           FROM ${PLANS} WHERE legacy_admin_id = $1`,
        [legacyAdminId]
      )
      expect(stored.rows).toEqual([
        {
          classification: plan.classification ?? 'absent_user',
          source_credential_class: plan.sourceCredentialClass ?? 'supported',
          target_credential_class: plan.targetCredentialClass ?? null,
        },
      ])
    }
  })

  it('a proposed user id is never the observed user and never proposed twice', async () => {
    const [proposedUserId, observedTargetUserId] = [randomUUID(), randomUUID()]
    const plan = { classification: 'existing_user', proposedUserId }
    expect(
      await refusedAs(
        migrated,
        RUNTIME,
        PLAN_UPSERT,
        planValues({ ...plan, observedTargetUserId: proposedUserId })
      )
    ).toBe(CHECK_VIOLATION)
    const accepted = planValues({ ...plan, observedTargetUserId })
    expect(await refusedAs(migrated, RUNTIME, PLAN_UPSERT, accepted)).toBeNull()
    expect(await refusedAs(migrated, RUNTIME, PLAN_UPSERT, planValues(plan))).toBe(UNIQUE_VIOLATION)
  })

  it('the journal takes one entry per actor, action, key and administrator', async () => {
    const actorId = randomUUID()
    const add = (entry: JournalValues) =>
      refusedAs(migrated, RUNTIME, JOURNAL_INSERT, journalValues({ actorId, ...entry }))
    const legacyAdminId = randomUUID()
    expect(await add({ legacyAdminId })).toBeNull()
    expect(await add({ legacyAdminId })).toBe(UNIQUE_VIOLATION)
    expect(await add({ legacyAdminId: randomUUID() })).toBeNull()
    expect(await add({ legacyAdminId, action: 'resolve' })).toBeNull()

    // An attest names no administrator; two of them with one key are still a repeat.
    expect(await add({ action: 'attest', legacyAdminId: null })).toBeNull()
    expect(await add({ action: 'attest', legacyAdminId: null })).toBe(UNIQUE_VIOLATION)

    // Without an administrator the unique key would let a classify row repeat.
    expect(await add({ legacyAdminId: null })).toBe(CHECK_VIOLATION)

    expect(await add({ action: 'other' })).toBe(CHECK_VIOLATION)
    for (const digest of ['digest', 'keyHash', 'fingerprint'] as const) {
      expect(await add({ [digest]: 'not-a-digest' }), digest).toBe(CHECK_VIOLATION)
    }
  })

  it('one key records one resolve or attest, and one classify row per administrator', async () => {
    const actorId = randomUUID()
    const add = (action: string, entry: JournalValues = {}) =>
      refusedAs(migrated, RUNTIME, JOURNAL_INSERT, journalValues({ actorId, action, ...entry }))
    const recorded = async () =>
      (
        await migrated.query<{ action: string; rows: number }>(
          `SELECT action, count(*)::int AS rows FROM ${JOURNAL}
            WHERE actor_control_admin_id = $1 GROUP BY action ORDER BY action`,
          [actorId]
        )
      ).rows

    // Each call without an administrator id names another administrator.
    expect(await add('resolve')).toBeNull()
    expect(await add('resolve')).toBe(UNIQUE_VIOLATION)
    expect(await add('classify')).toBeNull()
    expect(await add('classify')).toBeNull()
    expect(await add('attest', { legacyAdminId: null })).toBeNull()
    expect(await add('attest', { legacyAdminId: null })).toBe(UNIQUE_VIOLATION)
    expect(await recorded()).toEqual([
      { action: 'attest', rows: 1 },
      { action: 'classify', rows: 2 },
      { action: 'resolve', rows: 1 },
    ])

    // The key belongs to its actor, and another key is another request.
    expect(await add('resolve', { actorId: randomUUID() })).toBeNull()
    expect(await add('resolve', { keyHash: 'd'.repeat(64) })).toBeNull()
  })

  it('neither table has a foreign key or a trigger', async () => {
    const found = await migrated.query(
      `SELECT c.relname,
              (SELECT count(*)::int FROM pg_constraint
                WHERE conrelid = c.oid AND contype <> 'f') AS other_constraints,
              (SELECT count(*)::int FROM pg_constraint
                WHERE contype = 'f' AND c.oid IN (conrelid, confrelid)) AS foreign_keys,
              (SELECT count(*)::int FROM pg_trigger WHERE tgrelid = c.oid) AS triggers
         FROM pg_class c WHERE c.oid IN ($1::regclass, $2::regclass) ORDER BY c.relname`,
      [JOURNAL, PLANS]
    )
    expect(found.rows).toEqual([
      { relname: JOURNAL, other_constraints: 7, foreign_keys: 0, triggers: 0 },
      { relname: PLANS, other_constraints: 9, foreign_keys: 0, triggers: 0 },
    ])
  })

  it('the GFS roles read the two new columns and gain nothing else', async () => {
    const { pool } = await databaseWithout0174('mig0174_gfs')
    const before = new Map<string, string[]>()
    for (const role of GFS_ROLES) before.set(role, await grantsOf(pool, role))

    await runInitDb(pool)
    const userId = await insertUser(pool)

    for (const role of GFS_ROLES) {
      const held = before.get(role)!
      expect(held).toContain('users.lifecycle_state SELECT')
      const after = await grantsOf(pool, role)
      expect(after.filter(grant => !held.includes(grant))).toEqual([
        'users.admin_authority_generation SELECT',
        'users.is_administrator SELECT',
      ])
      expect(held.filter(grant => !after.includes(grant))).toEqual([])

      const read = 'SELECT is_administrator, admin_authority_generation FROM users WHERE id = $1'
      expect(await refusedAs(pool, role, read, [userId])).toBeNull()
      expect(await refusedAs(pool, role, 'SELECT email FROM users')).toBe(PERMISSION_DENIED)
      expect(await refusedAs(pool, role, 'UPDATE users SET is_administrator = true')).toBe(
        PERMISSION_DENIED
      )
    }
    expect(await authority(pool, userId)).toEqual(NOT_ADMINISTRATOR)
  }, 120_000)

  it('verify_role_contract passes on a database without 0174 and on one with it', async () => {
    const created = await databaseWithout0174('mig0174_contract')
    const { pool } = created
    expect(await gfsRoleContract(created)).toEqual(['passes', 'passes'])

    await runInitDb(pool)
    expect(await gfsRoleContract(created)).toEqual(['passes', 'passes'])

    // With the columns there, each of them is required, and no other is allowed.
    const roles = GFS_ROLES.join(', ')
    for (const column of ['is_administrator', 'admin_authority_generation']) {
      await pool.query(`REVOKE SELECT (${column}) ON users FROM ${roles}`)
      expect(await gfsRoleContract(created), column).toEqual(['refused', 'refused'])
      await pool.query(`GRANT SELECT (${column}) ON users TO ${roles}`)
      expect(await gfsRoleContract(created), column).toEqual(['passes', 'passes'])
    }
    await pool.query(`GRANT SELECT (email) ON users TO ${roles}`)
    expect(await gfsRoleContract(created)).toEqual(['refused', 'refused'])
  }, 120_000)

  it.each([
    ['is_administrator', 'BOOLEAN NOT NULL DEFAULT false'],
    ['admin_authority_generation', 'BIGINT NOT NULL DEFAULT 1'],
  ])(
    'verify_role_contract with only %s asks for that column alone',
    async (column, type) => {
      const created = await databaseWithout0174('mig0174_one_column')
      await created.pool.query(`ALTER TABLE users ADD COLUMN ${column} ${type}`)
      expect(await gfsRoleContract(created)).toEqual(['refused', 'refused'])
      await created.pool.query(`GRANT SELECT (${column}) ON users TO ${GFS_ROLES.join(', ')}`)
      expect(await gfsRoleContract(created)).toEqual(['passes', 'passes'])
    },
    120_000
  )

  it('a second run changes nothing', async () => {
    const { pool } = await createDatabase('mig0174_twice')
    await runInitDb(pool)
    const userId = await insertUser(pool)
    await pool.query(
      'UPDATE users SET is_administrator = true, admin_authority_generation = 5 WHERE id = $1',
      [userId]
    )
    await pool.query(PLAN_UPSERT, planValues())
    await pool.query(JOURNAL_INSERT, journalValues())
    const state = async () => ({
      schema: (
        await pool.query(
          `SELECT c.relname, c.relfilenode, c.relacl::text AS acl,
                  (SELECT array_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
                                    || ' ' || a.attnotnull || ' ' || COALESCE(a.attacl::text, '')
                                    || ' ' || COALESCE(pg_get_expr(d.adbin, d.adrelid), '')
                                    ORDER BY a.attnum)
                     FROM pg_attribute a
                     LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                    WHERE a.attrelid = c.oid AND a.attnum > 0) AS columns,
                  (SELECT array_agg(conname || ' ' || pg_get_constraintdef(oid) ORDER BY conname)
                     FROM pg_constraint WHERE conrelid = c.oid) AS constraints,
                  (SELECT array_agg(pg_get_indexdef(indexrelid) ORDER BY indexrelid)
                     FROM pg_index WHERE indrelid = c.oid) AS indexes,
                  (SELECT array_agg(pg_get_triggerdef(oid) ORDER BY tgname)
                     FROM pg_trigger WHERE tgrelid = c.oid AND NOT tgisinternal) AS triggers
             FROM pg_class c
            WHERE c.oid IN ('users'::regclass, $1::regclass, $2::regclass) ORDER BY c.relname`,
          [PLANS, JOURNAL]
        )
      ).rows,
      users: await rowsOf(pool, 'users'),
      plans: await rowsOf(pool, PLANS),
      journal: await rowsOf(pool, JOURNAL),
    })
    const before = await state()
    expect(before.schema).toHaveLength(3)
    expect([before.users, before.plans, before.journal].map(rows => rows.length)).toEqual([1, 1, 1])

    await applyIdentityMigrationFoundation(pool)

    expect(await state()).toEqual(before)
  }, 120_000)

  it('a run takes back every privilege on the two tables that something else granted', async () => {
    const roles = [RUNTIME, ...OTHER_ROLES]
    const { pool } = await createDatabase('mig0174_grants')
    await runInitDb(pool)
    const before = await Promise.all(roles.map(role => grantsOf(pool, role)))
    for (const table of [PLANS, JOURNAL]) {
      await pool.query(`GRANT ALL ON ${table} TO PUBLIC, ${roles.join(', ')}`)
      for (const role of roles) expect(await refusedAs(pool, role, `TRUNCATE ${table}`)).toBeNull()
    }

    await applyIdentityMigrationFoundation(pool)

    expect(await Promise.all(roles.map(role => grantsOf(pool, role)))).toEqual(before)
  }, 120_000)
})
