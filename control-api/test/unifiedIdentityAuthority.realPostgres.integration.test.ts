import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { CONTROL_API_MIGRATIONS, pool as corePool, withTransaction } from '../src/db.js'
import type { K8sGateway } from '../src/k8s.js'
import {
  UNIFIED_IDENTITY_AUTHORITY_MIGRATION,
  UNIFIED_IDENTITY_MIGRATIONS,
  createAuthorityTable,
} from '../src/migrations/unifiedIdentityAuthority.js'
import {
  completeControlAdminEmailChangeRequest,
  completeControlAdminInvitation,
  createControlAdminEmailChangeRequest,
  createControlAdminInvitation,
  deleteControlAdmin,
  markControlAdminInvitationOpened,
} from '../src/services/adminAuthService.js'
import { revokeAllUserSessions } from '../src/services/auth/userSessionService.js'
import { createSilentPasswordResetInvitation } from '../src/services/directory/passwordResetInvitations.js'
import { retireDesktopUser } from '../src/services/directory/users.js'
import {
  setTeamWorkflowGrants,
  setWorkflowGrants,
} from '../src/services/directory/workflowGrants.js'
import { excludeMember, revertExclusion } from '../src/services/externalChannelExclusionService.js'
import { gfsDesktopOperatorLinkService } from '../src/services/gfsDesktopOperatorLinkService.js'
import { GFS_AUTHZ_CHANGED_CHANNEL } from '../src/services/gfsWatch/notifySchemas.js'
import { createRun } from '../src/services/workflowRunService.js'
import { archiveTerminalRuns } from '../src/services/workflowRunsArchiveService.js'
import { allowWorkflowRecipeApprovalTeam } from '../src/services/workflows/workflowGrantManagementService.js'
import { RECIPE_NAMESPACES } from '../src/services/workflows/workflowRecipeAccessService.js'
import { GFS_ROLES, gfsRoleContract } from './helpers/gfsRoleContract.js'
import {
  type MigrationDatabase,
  MigrationDatabases,
  grantsOf,
  migrateUpTo,
  refusedAs,
  runInitDb,
} from './helpers/migrationDatabases.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import {
  ACTOR_SHAPES,
  ADDED_COLUMNS,
  type People,
  type Row,
  untouched,
} from './helpers/unifiedIdentityShapes.js'
import './realPostgres.requirement.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const AUTHORITY = 'identity_authority'
const MAPPINGS = 'identity_admin_mappings'
const RECEIPTS = 'admin_operation_receipts'
const RUNTIME = 'control_api_runtime'
// SET ROLE NONE: the role of the connection, which runs the migrations.
const OWNER = 'NONE'
const OTHER_ROLES = ['workflow_recipes_runtime', 'trace_maintenance_runtime', ...GFS_ROLES] as const
const PERMISSION_DENIED = '42501'
const CHECK_VIOLATION = '23514'
const UNIQUE_VIOLATION = '23505'
const FOREIGN_KEY_VIOLATION = '23503'
const INVALID_PARAMETER = '22023'
const NOT_IN_PREREQUISITE_STATE = '55000'
const DEADLOCK_DETECTED = '40P01'

const LEGACY_RECORD = {
  singleton: true,
  deployment_id: null,
  mode: 'legacy',
  setup_state: 'initialized',
  setup_receipt: null,
  activation_receipt: null,
  sessions_valid_after: null,
}

describeRealPostgres('the canonical administrator schema on real PostgreSQL', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let migrated: MigrationDatabase
  // Set in 'legacy mode', and closed below also when its set-up fails half way.
  let runtime: Pool

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    migrated = await databases.create('unified')
    await runInitDb(migrated.pool)
  }, 120_000)

  afterAll(async () => {
    try {
      vi.restoreAllMocks()
      if (runtime) await endPoolAndWaitForClients(runtime)
      await databases?.close(database => adminPool.query(`DROP DATABASE IF EXISTS ${database}`))
    } finally {
      await adminPool?.end()
    }
  })

  async function insertUser(pool: Pool, email = `fixture-${randomUUID()}@example.test`) {
    const result = await pool.query<{ id: string }>(
      'INSERT INTO users (email, name) VALUES ($1, $2) RETURNING id',
      [email, 'Fixture']
    )
    return result.rows[0]!.id
  }

  async function insertAdmin(pool: Pool) {
    const id = randomUUID()
    await pool.query(
      `INSERT INTO control_admin_users (id, username, email, password_hash)
       VALUES ($1::uuid, $1::text, $1::text || '@example.test', 'synthetic-fixture')`,
      [id]
    )
    return id
  }

  /** The record without its timestamp, or undefined. */
  async function authority(pool: Pool) {
    const result = await pool.query(`SELECT * FROM ${AUTHORITY}`)
    expect(result.rows.length).toBeLessThanOrEqual(1)
    if (!result.rows[0]) return undefined
    const { updated_at: updatedAt, ...record } = result.rows[0] as Record<string, unknown>
    expect(updatedAt).toBeInstanceOf(Date)
    return record
  }

  /** Runs `work` with the given record, then puts back the one of an upgraded database. */
  async function withRecord(
    record: { mode: string; setupState: string } | null,
    work: () => Promise<void>
  ) {
    const { pool } = migrated
    const replace = async (mode: string | null, setupState: string) => {
      await pool.query(`DELETE FROM ${AUTHORITY}`)
      if (mode === null) return
      await pool.query(
        `INSERT INTO ${AUTHORITY} (singleton, deployment_id, mode, setup_state)
         VALUES (true, $1, $2, $3)`,
        [mode === 'canonical' ? 'fixture-deployment' : null, mode, setupState]
      )
    }
    await replace(record?.mode ?? null, record?.setupState ?? '')
    try {
      await work()
    } finally {
      await replace('legacy', 'initialized')
    }
  }

  describe('the authority record', () => {
    it('an existing database is recorded as legacy and initialized', async () => {
      const { pool } = await databases.before(UNIFIED_IDENTITY_AUTHORITY_MIGRATION, 'uni_upgrade')
      const userId = await insertUser(pool)
      await insertAdmin(pool)
      const accounts = async () => ({
        users: (await pool.query('SELECT id, email, is_administrator FROM users')).rows,
        admins: (await pool.query('SELECT * FROM control_admin_users ORDER BY id')).rows,
      })
      const before = await accounts()

      await runInitDb(pool)

      expect(await authority(pool)).toEqual(LEGACY_RECORD)
      expect(await accounts()).toEqual(before)
      expect(before.users).toEqual([
        { id: userId, email: expect.any(String), is_administrator: false },
      ])
      for (const table of [MAPPINGS, RECEIPTS]) {
        expect((await pool.query(`SELECT * FROM ${table}`)).rows, table).toEqual([])
      }
    }, 120_000)

    it('a record that is there already is kept, and a missing one never becomes legacy', async () => {
      const { pool } = await databases.create('uni_early')
      await createAuthorityTable(pool)
      await pool.query(
        `INSERT INTO ${AUTHORITY} (singleton, deployment_id, mode, setup_state)
         VALUES (true, 'fixture-deployment', 'canonical', 'setup_pending')`
      )
      await runInitDb(pool)
      const canonical = {
        ...LEGACY_RECORD,
        deployment_id: 'fixture-deployment',
        mode: 'canonical',
        setup_state: 'setup_pending',
      }
      expect(await authority(pool)).toEqual(canonical)

      await pool.query(`DELETE FROM ${AUTHORITY}`)
      await pool.query('DELETE FROM schema_migrations WHERE version = $1', [
        UNIFIED_IDENTITY_AUTHORITY_MIGRATION,
      ])
      await runInitDb(pool)
      expect(await authority(pool)).toBeUndefined()
    }, 120_000)

    it('setup_state cannot return to setup_pending', async () => {
      const { pool } = migrated
      const set = (state: string) =>
        refusedAs(pool, OWNER, `UPDATE ${AUTHORITY} SET setup_state = $1`, [state])
      await withRecord({ mode: 'canonical', setupState: 'setup_pending' }, async () => {
        expect(await set('setup_pending')).toBeNull()
        expect(await set('initialized')).toBeNull()
        expect(await set('initialized')).toBeNull()
        expect(await set('setup_pending')).toBe(CHECK_VIOLATION)
        expect((await authority(pool))?.setup_state).toBe('initialized')
      })
      await withRecord({ mode: 'legacy', setupState: 'initialized' }, async () => {
        expect(await set('setup_pending')).toBe(CHECK_VIOLATION)
      })
    })

    it.each([
      ['a second record', "(false, NULL, 'legacy', 'initialized')", CHECK_VIOLATION],
      ['a copy of the record', "(true, NULL, 'legacy', 'initialized')", UNIQUE_VIOLATION],
      // An update to an unknown state is refused by the trigger, a new row by the CHECK.
      ['an unknown setup state', "(true, NULL, 'legacy', 'other')", CHECK_VIOLATION],
    ])('the table refuses %s', async (_name, values, refusal) => {
      expect(await authority(migrated.pool)).toEqual(LEGACY_RECORD)
      expect(
        await refusedAs(
          migrated.pool,
          OWNER,
          `INSERT INTO ${AUTHORITY} (singleton, deployment_id, mode, setup_state) VALUES ${values}`
        )
      ).toBe(refusal)
    })

    it('canonical needs a deployment id, and only the known words are accepted', async () => {
      const update = (set: string) =>
        refusedAs(migrated.pool, OWNER, `UPDATE ${AUTHORITY} SET ${set}`)
      await withRecord({ mode: 'legacy', setupState: 'initialized' }, async () => {
        expect(await update("mode = 'canonical'")).toBe(CHECK_VIOLATION)
        expect(await update("mode = 'canonical', deployment_id = ' '")).toBe(CHECK_VIOLATION)
        expect(await update("mode = 'other'")).toBe(CHECK_VIOLATION)
        expect(await update("mode = 'canonical', deployment_id = 'fixture'")).toBeNull()
      })
    })
  })

  describe('the runtime role', () => {
    /** Every write that the role must not be able to do, with the rights it has. */
    async function expectReadOnly(pool: Pool) {
      const [userId, adminId] = [await insertUser(pool), await insertAdmin(pool)]
      const before = await authority(pool)
      for (const table of [AUTHORITY, MAPPINGS, RECEIPTS]) {
        expect(await refusedAs(pool, RUNTIME, `SELECT * FROM ${table}`), table).toBeNull()
        for (const statement of [`DELETE FROM ${table}`, `TRUNCATE ${table}`]) {
          expect(await refusedAs(pool, RUNTIME, statement), statement).toBe(PERMISSION_DENIED)
        }
      }
      for (const set of [
        "mode = 'canonical', deployment_id = 'x'",
        "setup_state = 'initialized'",
        'setup_receipt = NULL',
        'sessions_valid_after = NULL',
      ]) {
        expect(await refusedAs(pool, RUNTIME, `UPDATE ${AUTHORITY} SET ${set}`), set).toBe(
          PERMISSION_DENIED
        )
      }
      expect(
        await refusedAs(
          pool,
          RUNTIME,
          `INSERT INTO ${AUTHORITY} (singleton, mode, setup_state) VALUES (true, 'legacy', 'initialized')`
        )
      ).toBe(PERMISSION_DENIED)
      const mapping = `INSERT INTO ${MAPPINGS} (legacy_admin_id, user_id) VALUES ($1, $2)`
      expect(await refusedAs(pool, RUNTIME, mapping, [adminId, userId])).toBe(PERMISSION_DENIED)
      expect(await refusedAs(pool, OWNER, mapping, [adminId, userId])).toBeNull()
      expect(
        await refusedAs(pool, RUNTIME, `UPDATE ${MAPPINGS} SET registry_subject = 'other'`)
      ).toBe(PERMISSION_DENIED)
      expect(await authority(pool)).toEqual(before)
    }

    it('cannot change mode or write a mapping on an upgraded database', async () => {
      const { pool } = await databases.before(UNIFIED_IDENTITY_AUTHORITY_MIGRATION, 'uni_rt_old')
      await runInitDb(pool)
      await expectReadOnly(pool)
    }, 120_000)

    it('cannot change mode or write a mapping on a fresh database', async () => {
      // The record is created before the first migration of an empty database.
      // 0062 then grants the role every table that exists.
      const { pool } = await databases.create('uni_rt_fresh')
      await createAuthorityTable(pool)
      await migrateUpTo(pool, UNIFIED_IDENTITY_AUTHORITY_MIGRATION)
      expect(await refusedAs(pool, RUNTIME, `UPDATE ${AUTHORITY} SET mode = 'legacy'`)).toBeNull()

      await runInitDb(pool)
      await expectReadOnly(pool)
    }, 120_000)

    it('no other role reads the three tables or runs the functions', async () => {
      for (const role of OTHER_ROLES) {
        for (const table of [AUTHORITY, MAPPINGS, RECEIPTS]) {
          expect(
            await refusedAs(migrated.pool, role, `SELECT * FROM ${table}`),
            `${role} ${table}`
          ).toBe(PERMISSION_DENIED)
        }
        expect(
          await refusedAs(migrated.pool, role, "SELECT complete_first_setup('{}')"),
          role
        ).toBe(PERMISSION_DENIED)
        // The functions of the triggers are not open to PUBLIC either.
        expect(
          (await grantsOf(migrated.pool, role)).filter(grant =>
            /^(identity_authority_setup_once|gfs_authz_account_notify)/.test(grant)
          ),
          role
        ).toEqual([])
      }
    })

    it('a run takes back every privilege that something else granted', async () => {
      const { pool } = await databases.create('uni_grants')
      await runInitDb(pool)
      const roles = [RUNTIME, ...OTHER_ROLES]
      const before = await Promise.all(roles.map(role => grantsOf(pool, role)))
      const everyone = `PUBLIC, ${roles.join(', ')}`
      for (const table of [AUTHORITY, MAPPINGS, RECEIPTS]) {
        await pool.query(`GRANT ALL ON ${table} TO ${everyone}`)
      }
      await pool.query(`GRANT EXECUTE ON FUNCTION complete_first_setup(JSONB) TO ${everyone}`)
      for (const role of roles) {
        expect(await refusedAs(pool, role, `DELETE FROM ${MAPPINGS}`), role).toBeNull()
      }

      const authorityMigration = UNIFIED_IDENTITY_MIGRATIONS.find(
        migration => migration.version === UNIFIED_IDENTITY_AUTHORITY_MIGRATION
      )!
      await authorityMigration.apply(pool)

      expect(await Promise.all(roles.map(role => grantsOf(pool, role)))).toEqual(before)
    }, 120_000)
  })

  describe('complete_first_setup', () => {
    const complete = (receipt: string | null, role = RUNTIME) =>
      refusedAs(migrated.pool, role, 'SELECT complete_first_setup($1::jsonb)', [receipt])
    const receipt = JSON.stringify({ id: 'fixture-receipt' })

    it('works once, for the runtime role, which cannot do its work directly', async () => {
      const { pool } = migrated
      await withRecord({ mode: 'canonical', setupState: 'setup_pending' }, async () => {
        expect(
          await refusedAs(pool, RUNTIME, `UPDATE ${AUTHORITY} SET setup_state = 'initialized'`)
        ).toBe(PERMISSION_DENIED)
        expect(await complete(receipt)).toBeNull()
        const done = {
          ...LEGACY_RECORD,
          deployment_id: 'fixture-deployment',
          mode: 'canonical',
          setup_receipt: { id: 'fixture-receipt' },
        }
        expect(await authority(pool)).toEqual(done)

        expect(await complete(JSON.stringify({ id: 'second' }))).toBe(NOT_IN_PREREQUISITE_STATE)
        expect(await authority(pool)).toEqual(done)
      })
    })

    it('two setups at the same moment complete once', async () => {
      const { pool } = migrated
      await withRecord({ mode: 'canonical', setupState: 'setup_pending' }, async () => {
        const first = await pool.connect()
        try {
          await first.query('BEGIN')
          await first.query(`SET LOCAL ROLE ${RUNTIME}`)
          await first.query('SELECT complete_first_setup($1::jsonb)', [receipt])
          const second = complete(JSON.stringify({ id: 'second' }))
          await expect
            .poll(async () => {
              const waiting = await pool.query(
                `SELECT 1 FROM pg_stat_activity
                  WHERE datname = current_database() AND wait_event_type = 'Lock'
                    AND query LIKE '%complete_first_setup%'`
              )
              return waiting.rowCount
            })
            .toBe(1)
          await first.query('COMMIT')
          expect(await second).toBe(NOT_IN_PREREQUISITE_STATE)
        } finally {
          await first.query('ROLLBACK')
          first.release()
        }
        expect((await authority(pool))?.setup_receipt).toEqual({ id: 'fixture-receipt' })
      })
    })

    it.each([
      ['a legacy record', { mode: 'legacy', setupState: 'setup_pending' }],
      ['an initialized record', { mode: 'canonical', setupState: 'initialized' }],
      ['a missing record', null],
    ])('refuses %s', async (_name, record) => {
      await withRecord(record, async () => {
        const before = await authority(migrated.pool)
        expect(await complete(receipt)).toBe(NOT_IN_PREREQUISITE_STATE)
        expect(await authority(migrated.pool)).toEqual(before)
      })
    })

    it('refuses a receipt that is not an object, and leaves setup pending', async () => {
      await withRecord({ mode: 'canonical', setupState: 'setup_pending' }, async () => {
        for (const invalid of [null, 'null', '"text"', '[]']) {
          expect(await complete(invalid), String(invalid)).toBe(INVALID_PARAMETER)
        }
        expect((await authority(migrated.pool))?.setup_state).toBe('setup_pending')
        expect(await complete(receipt)).toBeNull()
      })
    })

    it('changes the real record, not a temporary table of the caller', async () => {
      const { pool } = migrated
      await withRecord({ mode: 'canonical', setupState: 'setup_pending' }, async () => {
        const caller = await pool.connect()
        try {
          await caller.query('BEGIN')
          await caller.query(`SET LOCAL ROLE ${RUNTIME}`)
          await caller.query(
            `CREATE TEMP TABLE ${AUTHORITY} ON COMMIT DROP AS SELECT * FROM public.${AUTHORITY}`
          )
          await caller.query('SET LOCAL search_path = pg_temp, public')
          await caller.query('SELECT public.complete_first_setup($1::jsonb)', [receipt])
          const states = await caller.query(
            `SELECT (SELECT setup_state FROM pg_temp.${AUTHORITY}) AS temporary,
                    (SELECT setup_state FROM public.${AUTHORITY}) AS real`
          )
          expect(states.rows).toEqual([{ temporary: 'setup_pending', real: 'initialized' }])
          await caller.query('COMMIT')
        } finally {
          await caller.query('ROLLBACK')
          caller.release()
        }
      })
      const definer = await pool.query(
        `SELECT prosecdef, proconfig FROM pg_proc WHERE proname = 'complete_first_setup'`
      )
      expect(definer.rows).toEqual([
        { prosecdef: true, proconfig: ['search_path=pg_catalog, public, pg_temp'] },
      ])
    })
  })

  describe('mappings and receipts', () => {
    const MAPPING_INSERT = `INSERT INTO ${MAPPINGS} (legacy_admin_id, user_id, registry_subject)
      VALUES ($1, $2, $3)`

    it('one user stands for one former administrator, and neither can be deleted', async () => {
      const { pool } = migrated
      const [userId, adminId] = [await insertUser(pool), await insertAdmin(pool)]
      const map = (admin: string, user: string) =>
        refusedAs(pool, OWNER, MAPPING_INSERT, [admin, user, null])
      expect(await map(adminId, userId)).toBeNull()
      expect(await map(await insertAdmin(pool), userId)).toBe(UNIQUE_VIOLATION)
      expect(await map(adminId, await insertUser(pool))).toBe(UNIQUE_VIOLATION)
      expect(await map(randomUUID(), await insertUser(pool))).toBe(FOREIGN_KEY_VIOLATION)
      expect(await map(await insertAdmin(pool), randomUUID())).toBe(FOREIGN_KEY_VIOLATION)

      const remove = (table: string, id: string) =>
        refusedAs(pool, OWNER, `DELETE FROM ${table} WHERE id = $1`, [id])
      expect(await remove('users', userId)).toBe(FOREIGN_KEY_VIOLATION)
      expect(await remove('control_admin_users', adminId)).toBe(FOREIGN_KEY_VIOLATION)
    })

    const RECEIPT_INSERT = `INSERT INTO ${RECEIPTS}
        (actor_user_id, operation, idempotency_key_hash, intent_fingerprint, result)
      VALUES ($1, $2, $3, $4, $5)`
    const receiptValues = (
      over: Partial<{ actor: string; operation: string; key: string; intent: string }> = {}
    ) => [
      over.actor ?? randomUUID(),
      over.operation ?? 'promote',
      over.key ?? 'a'.repeat(64),
      over.intent ?? 'b'.repeat(64),
      JSON.stringify({ outcome: 'changed' }),
    ]

    it('the runtime role records one receipt per actor, operation and key, and changes none', async () => {
      const { pool } = migrated
      const add = (over: Parameters<typeof receiptValues>[0]) =>
        refusedAs(pool, RUNTIME, RECEIPT_INSERT, receiptValues(over))
      const actor = randomUUID()
      expect(await add({ actor })).toBeNull()
      expect(await add({ actor, intent: 'c'.repeat(64) })).toBe(UNIQUE_VIOLATION)
      expect(await add({ actor, operation: 'demote' })).toBeNull()
      expect(await add({ actor, key: 'd'.repeat(64) })).toBeNull()
      expect(await add({})).toBeNull()
      expect(await add({ key: 'not-a-digest' })).toBe(CHECK_VIOLATION)
      expect(await add({ intent: 'not-a-digest' })).toBe(CHECK_VIOLATION)
      expect(await refusedAs(pool, RUNTIME, `UPDATE ${RECEIPTS} SET result = '{}'`)).toBe(
        PERMISSION_DENIED
      )
    })

    it('a receipt can name a member who is not an administrator as its actor', async () => {
      const { pool } = migrated
      const recipient = await insertUser(pool)
      const acknowledged = receiptValues({
        actor: recipient,
        operation: 'acknowledge_onboarding',
      })
      expect(await refusedAs(pool, RUNTIME, RECEIPT_INSERT, acknowledged)).toBeNull()
      expect(await refusedAs(pool, RUNTIME, RECEIPT_INSERT, acknowledged)).toBe(UNIQUE_VIOLATION)
      const stored = await pool.query(
        `SELECT r.operation, u.is_administrator FROM ${RECEIPTS} r JOIN users u ON u.id = r.actor_user_id
          WHERE u.id = $1`,
        [recipient]
      )
      expect(stored.rows).toEqual([
        { operation: 'acknowledge_onboarding', is_administrator: false },
      ])
    })
  })

  async function insertRow(db: Pick<Pool, 'query'>, table: string, row: Row) {
    const columns = Object.keys(row)
    await db.query(
      `INSERT INTO ${table} (${columns.join(', ')})
       VALUES (${columns.map((_column, index) => `$${index + 1}`).join(', ')})`,
      Object.values(row)
    )
  }

  /** Inserts one row and rolls it back: what refused it, or null. */
  async function refusalOf(pool: Pool, table: string, row: Row) {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await insertRow(client, table, row)
      return null
    } catch (error) {
      const { code, constraint } = error as { code?: string; constraint?: string }
      return `${code} ${constraint}`
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  }

  async function insertPeople(pool: Pool): Promise<People> {
    const canonical = await insertUser(pool)
    await pool.query('UPDATE users SET is_administrator = true WHERE id = $1', [canonical])
    const legacy = await insertAdmin(pool)
    const team = await pool.query<{ id: string }>(
      `INSERT INTO teams (name) VALUES ('fixture-' || gen_random_uuid()) RETURNING id`
    )
    const operation = await pool.query<{ id: string }>(
      `INSERT INTO desktop_user_retirement_operations
         (actor_type, actor_control_admin_id, target_user_id, idempotency_key_hash,
          request_fingerprint, reason)
       VALUES ('control_admin', $1, gen_random_uuid(), $2, $2, 'fixture') RETURNING id`,
      [legacy, 'a'.repeat(64)]
    )
    return {
      canonical,
      legacy,
      member: await insertUser(pool),
      team: team.rows[0]!.id,
      operation: operation.rows[0]!.id,
    }
  }

  describe('the GFS roles', () => {
    const NEW_GRANTS = [
      'gfs_desktop_operator_links.canonical_admin_user_id SELECT',
      'identity_authority.mode SELECT',
    ]
    const roles = GFS_ROLES.join(', ')
    const BOTH_PASS = ['passes', 'passes']
    const BOTH_REFUSED = ['refused', 'refused']

    it('read the mode and the canonical parent of a link, and gain nothing else', async () => {
      const { pool } = await databases.before(UNIFIED_IDENTITY_AUTHORITY_MIGRATION, 'uni_gfs')
      const before = await Promise.all(GFS_ROLES.map(role => grantsOf(pool, role)))
      await runInitDb(pool)
      for (const [index, role] of GFS_ROLES.entries()) {
        const after = await grantsOf(pool, role)
        expect(after.filter(grant => !before[index]!.includes(grant))).toEqual(NEW_GRANTS)
        expect(before[index]!.filter(grant => !after.includes(grant))).toEqual([])
        expect(await refusedAs(pool, role, `SELECT mode FROM ${AUTHORITY}`)).toBeNull()
        expect(
          await refusedAs(
            pool,
            role,
            'SELECT canonical_admin_user_id FROM gfs_desktop_operator_links'
          )
        ).toBeNull()
        for (const refused of [
          `SELECT deployment_id FROM ${AUTHORITY}`,
          `SELECT setup_state FROM ${AUTHORITY}`,
          `SELECT * FROM ${MAPPINGS}`,
          'SELECT created_by_canonical_admin_user_id FROM gfs_desktop_operator_links',
          `UPDATE ${AUTHORITY} SET mode = 'legacy'`,
        ]) {
          expect(await refusedAs(pool, role, refused), refused).toBe(PERMISSION_DENIED)
        }
      }
    }, 120_000)

    it('the GFS role contract passes before and after 0175, and after 0181', async () => {
      const created = await databases.before(UNIFIED_IDENTITY_AUTHORITY_MIGRATION, 'uni_contract')
      const { pool } = created
      expect(await gfsRoleContract(created)).toEqual(BOTH_PASS)
      await migrateUpTo(pool, '0176_unified_identity_users')
      expect(await gfsRoleContract(created)).toEqual(BOTH_PASS)
      await runInitDb(pool)
      expect(await gfsRoleContract(created)).toEqual(BOTH_PASS)

      // With the columns there, each is required, and no other is allowed.
      for (const [column, table] of [
        ['mode', AUTHORITY],
        ['canonical_admin_user_id', 'gfs_desktop_operator_links'],
      ]) {
        await pool.query(`REVOKE SELECT (${column}) ON ${table} FROM ${roles}`)
        expect(await gfsRoleContract(created), column).toEqual(BOTH_REFUSED)
        await pool.query(`GRANT SELECT (${column}) ON ${table} TO ${roles}`)
        expect(await gfsRoleContract(created), column).toEqual(BOTH_PASS)
      }
      for (const [privilege, table] of [
        ['SELECT (deployment_id)', AUTHORITY],
        ['SELECT', AUTHORITY],
        ['UPDATE (mode)', AUTHORITY],
        ['DELETE', AUTHORITY],
        ['SELECT (created_by_canonical_admin_user_id)', 'gfs_desktop_operator_links'],
      ]) {
        await pool.query(`GRANT ${privilege} ON ${table} TO ${roles}`)
        expect(await gfsRoleContract(created), privilege).toEqual(BOTH_REFUSED)
        await pool.query(`REVOKE ${privilege} ON ${table} FROM ${roles}`)
        // A table-wide REVOKE SELECT also takes the column grant away.
        if (privilege === 'SELECT') await pool.query(`GRANT SELECT (mode) ON ${table} TO ${roles}`)
        expect(await gfsRoleContract(created), privilege).toEqual(BOTH_PASS)
      }
    }, 120_000)
  })

  describe('the altered tables', () => {
    let people: People

    beforeAll(async () => {
      people = await insertPeople(migrated.pool)
    })

    it.each(ACTOR_SHAPES)(
      'a row with two actor kinds is rejected: $table, $check',
      async ({ table, check, base, accepted, refused }) => {
        for (const [name, row] of Object.entries(accepted)) {
          expect(
            await refusalOf(migrated.pool, table, { ...base(people), ...row(people) }),
            name
          ).toBeNull()
        }
        for (const [name, row] of Object.entries(refused)) {
          expect(
            await refusalOf(migrated.pool, table, { ...base(people), ...row(people) }),
            name
          ).toBe(`${CHECK_VIOLATION} ${check}`)
        }
      }
    )

    it('an unknown kind of actor or regime is refused', async () => {
      const { pool } = migrated
      const operation = ACTOR_SHAPES.find(
        shape => shape.table === 'desktop_user_retirement_operations'
      )!
      expect(
        await refusalOf(pool, operation.table, { ...operation.base(people), actor_type: 'nobody' })
      ).toContain(CHECK_VIOLATION)
      expect(
        await refusalOf(pool, 'control_admin_invitations', {
          email: 'fixture@example.test',
          regime: 'other',
        })
      ).toContain(CHECK_VIOLATION)
    })

    it('every reference to a user keeps the user, except the subject of a reset or an email change', async () => {
      const references = await migrated.pool.query<{ reference: string; on_delete: string }>(
        `SELECT c.conrelid::regclass || '.' || a.attname AS reference, c.confdeltype AS on_delete
           FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
          WHERE c.contype = 'f' AND c.confrelid = 'users'::regclass AND c.convalidated
            AND (a.attname LIKE '%canonical%' OR a.attname = 'subject_user_id')
          ORDER BY 1`
      )
      const RESTRICT = 'r'
      const CASCADE = 'c'
      expect(references.rows.map(row => [row.reference, row.on_delete])).toEqual([
        ['control_admin_email_change_requests.subject_user_id', CASCADE],
        ['control_admin_invitations.accepted_canonical_admin_user_id', RESTRICT],
        ['control_admin_invitations.invited_by_canonical_admin_user_id', RESTRICT],
        ['desktop_user_retirement_operations.actor_canonical_admin_user_id', RESTRICT],
        ['gfs_desktop_operator_links.canonical_admin_user_id', RESTRICT],
        ['gfs_desktop_operator_links.created_by_canonical_admin_user_id', RESTRICT],
        ['gfs_desktop_operator_links.revoked_by_canonical_admin_user_id', RESTRICT],
        ['invitations.subject_user_id', CASCADE],
        ['users.retired_by_canonical_admin_user_id', RESTRICT],
      ])
    })

    it('a canonical administrator has the same unique keys as the other kinds', async () => {
      const { pool } = migrated
      const insert = (table: string, row: Row) =>
        insertRow(pool, table, row).then(
          () => null,
          (error: { constraint?: string }) => error.constraint
        )
      const p = await insertPeople(pool)
      const other = await insertPeople(pool)

      const operation = {
        target_user_id: p.member,
        idempotency_key_hash: 'b'.repeat(64),
        request_fingerprint: 'b'.repeat(64),
        reason: 'fixture',
        actor_type: 'canonical_admin',
        actor_canonical_admin_user_id: p.canonical,
      }
      const operations = 'desktop_user_retirement_operations'
      expect(await insert(operations, operation)).toBeNull()
      expect(await insert(operations, operation)).toBe(`${operations}_canonical_admin_key`)
      expect(
        await insert(operations, { ...operation, actor_canonical_admin_user_id: other.canonical })
      ).toBeNull()

      const invitations = 'control_admin_invitations'
      const invitation = {
        email: 'Invited.Fixture@example.test',
        regime: 'canonical',
        invited_by_canonical_admin_user_id: p.canonical,
      }
      expect(await insert(invitations, invitation)).toBeNull()
      expect(
        await insert(invitations, { ...invitation, email: ' invited.fixture@example.test ' })
      ).toBe('control_admin_invitations_pending_canonical_email_key')
      await pool.query(`UPDATE ${invitations} SET status = 'revoked' WHERE email = $1`, [
        invitation.email,
      ])
      expect(await insert(invitations, invitation)).toBeNull()

      const changes = 'control_admin_email_change_requests'
      const change = () => ({
        email: `fixture-${randomUUID()}@example.test`,
        subject_user_id: p.canonical,
        subject_password_generation: 1,
        subject_admin_generation: 1,
      })
      expect(await insert(changes, change())).toBeNull()
      expect(await insert(changes, change())).toBe(`${changes}_pending_subject_key`)
      expect(await insert(changes, { ...change(), status: 'revoked' })).toBeNull()

      const links = 'gfs_desktop_operator_links'
      const link = (desktopUserId: string) => ({
        id: randomUUID(),
        lineage_id: randomUUID(),
        generation: 1,
        user_id: desktopUserId,
        state: 'active',
        source: 'initial_setup',
        row_version: 1,
        canonical_admin_user_id: p.canonical,
        created_by_canonical_admin_user_id: p.canonical,
      })
      expect(await insert(links, link(p.member))).toBeNull()
      expect(await insert(links, link(other.member))).toBe(`${links}_active_canonical_admin_key`)
    })

    it('the issuer index serves the revocation of pending canonical invitations', async () => {
      const index = await migrated.pool.query(
        `SELECT indexdef FROM pg_indexes WHERE indexname = 'control_admin_invitations_canonical_issuer_idx'`
      )
      expect(index.rows).toEqual([
        {
          indexdef: expect.stringMatching(
            /\(invited_by_canonical_admin_user_id\) WHERE \(status = ANY \(ARRAY\['pending'::text, 'opened'::text\]\)\)$/
          ),
        },
      ])
    })
  })

  describe('change signals of an administrator', () => {
    /** The gfs_authz_changed payloads and the number of outbox rows that `work` makes. */
    async function signalsOf(pool: Pool, work: () => Promise<unknown>) {
      const listener = await pool.connect()
      const payloads: string[] = []
      listener.on('notification', message => payloads.push(message.payload ?? ''))
      const outbox = async () =>
        Number((await pool.query('SELECT count(*) FROM entity_change_outbox')).rows[0].count)
      try {
        await listener.query(`LISTEN ${GFS_AUTHZ_CHANGED_CHANNEL}`)
        const before = await outbox()
        await work()
        await pool.query(`SELECT pg_notify('${GFS_AUTHZ_CHANGED_CHANNEL}', 'end')`)
        await expect.poll(() => payloads.at(-1)).toBe('end')
        return { signals: payloads.slice(0, -1), outboxRows: (await outbox()) - before }
      } finally {
        listener.removeAllListeners('notification')
        await listener.query(`UNLISTEN ${GFS_AUTHZ_CHANGED_CHANNEL}`)
        listener.release()
      }
    }

    it('a designation change emits one u: signal and one outbox row', async () => {
      const { pool } = migrated
      const userId = await insertUser(pool)
      const set = (assignment: string) =>
        signalsOf(pool, () => pool.query(`UPDATE users SET ${assignment} WHERE id = $1`, [userId]))
      const once = { signals: [`u:${userId}`], outboxRows: 1 }
      expect(await set('is_administrator = true')).toEqual(once)
      expect(await set('admin_authority_generation = admin_authority_generation + 1')).toEqual(once)
      expect(
        await set(
          'is_administrator = false, admin_authority_generation = admin_authority_generation + 1'
        )
      ).toEqual(once)
      expect(
        (await pool.query('SELECT scope FROM entity_change_outbox ORDER BY id DESC LIMIT 1')).rows
      ).toEqual([{ scope: 'authorization' }])
    })

    it('the runtime role emits both, although it cannot call the function', async () => {
      const { pool } = migrated
      const userId = await insertUser(pool)
      expect(
        await signalsOf(pool, async () => {
          expect(
            await refusedAs(
              pool,
              RUNTIME,
              'UPDATE users SET is_administrator = true WHERE id = $1',
              [userId]
            )
          ).toBeNull()
        })
      ).toEqual({ signals: [`u:${userId}`], outboxRows: 1 })
      const callable = await pool.query(
        `SELECT has_function_privilege($1, 'gfs_authz_account_notify()', 'EXECUTE') AS callable`,
        [RUNTIME]
      )
      expect(callable.rows).toEqual([{ callable: false }])
    })

    it('a generation that a BEFORE trigger sets is noticed too', async () => {
      const { pool } = migrated
      const userId = await insertUser(pool)
      await pool.query(`
        CREATE FUNCTION fixture_raise_generation() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          NEW.admin_authority_generation := OLD.admin_authority_generation + 1;
          RETURN NEW;
        END;
        $$;
        CREATE TRIGGER fixture_raise_generation BEFORE UPDATE ON users
          FOR EACH ROW EXECUTE FUNCTION fixture_raise_generation();
      `)
      try {
        expect(
          await signalsOf(pool, () =>
            pool.query(`UPDATE users SET name = 'Renamed' WHERE id = $1`, [userId])
          )
        ).toEqual({ signals: [`u:${userId}`], outboxRows: 1 })
      } finally {
        await pool.query('DROP FUNCTION fixture_raise_generation() CASCADE')
      }
    })

    it('an ordinary update emits nothing', async () => {
      const { pool } = migrated
      const userId = await insertUser(pool)
      for (const assignment of [
        "name = 'Renamed'",
        "picture = 'https://example.test/picture.png'",
        "email = 'renamed-' || id || '@example.test'",
        "password_hash = 'synthetic-fixture-2'",
        'updated_at = now()',
        'is_administrator = is_administrator',
      ]) {
        expect(
          await signalsOf(pool, () =>
            pool.query(`UPDATE users SET ${assignment} WHERE id = $1`, [userId])
          ),
          assignment
        ).toEqual({ signals: [], outboxRows: 0 })
      }
    })

    // Signing out everywhere raises lifecycle_version, and the trigger
    // entity_change_user_lifecycle has always written one outbox row for that.
    it('sign out everywhere emits no u: signal and the same single outbox row as before', async () => {
      const older = await databases.before(UNIFIED_IDENTITY_AUTHORITY_MIGRATION, 'uni_signout')
      for (const { pool } of [older, migrated]) {
        const userId = await insertUser(pool)
        await pool.query('UPDATE users SET is_administrator = true WHERE id = $1', [userId])
        expect(
          await signalsOf(pool, () =>
            withTransaction(db => revokeAllUserSessions(userId, 'fixture', db), pool)
          )
        ).toEqual({ signals: [], outboxRows: 1 })
      }
    }, 120_000)
  })

  describe('an upgrade of a database with rows', () => {
    it('keeps every row, rewrites no table and leaves no constraint unchecked', async () => {
      const { pool } = await databases.before(UNIFIED_IDENTITY_AUTHORITY_MIGRATION, 'uni_rows')
      const tables = Object.keys(ADDED_COLUMNS)
      const columnsOf = async (table: string) => {
        const columns = await pool.query<{ name: string }>(
          `SELECT attname AS name FROM pg_attribute
            WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped`,
          [table]
        )
        return columns.rows.map(row => row.name)
      }
      const oldColumns = new Map(
        await Promise.all(tables.map(async table => [table, await columnsOf(table)] as const))
      )

      // Every accepted row that names no new column and that the old schema takes.
      const seeder = await pool.connect()
      try {
        // Without the triggers: an administrative event also needs a stream row.
        await seeder.query('SET session_replication_role = replica')
        for (const shape of ACTOR_SHAPES) {
          for (const row of Object.values(shape.accepted)) {
            const people = await insertPeople(pool)
            const values = { ...shape.base(people), ...row(people) }
            const known = Object.keys(values).every(column =>
              oldColumns.get(shape.table)!.includes(column)
            )
            if (!known) continue
            await insertRow(seeder, shape.table, values).catch(error => {
              if (error.code !== CHECK_VIOLATION) throw error
            })
          }
        }
        await seeder.query('RESET session_replication_role')
      } finally {
        seeder.release()
      }
      const snapshot = async () =>
        new Map(
          await Promise.all(
            tables.map(async table => {
              const rows = await pool.query(
                `SELECT ${oldColumns.get(table)!.join(', ')} FROM ${table} t ORDER BY t::text`
              )
              const file = await pool.query('SELECT pg_relation_filenode($1::regclass) AS file', [
                table,
              ])
              return [table, { rows: rows.rows, file: file.rows[0].file }] as const
            })
          )
        )
      const before = await snapshot()
      for (const [table, { rows }] of before) expect(rows.length, table).toBeGreaterThan(0)

      await runInitDb(pool)

      expect(await snapshot()).toEqual(before)
      for (const table of tables) {
        const added = ADDED_COLUMNS[table]!
        expect(await columnsOf(table), table).toEqual([...oldColumns.get(table)!, ...added])
        const values = await pool.query(`SELECT DISTINCT ${added.join(', ')} FROM ${table}`)
        expect(values.rows, table).toEqual([untouched(table)])
      }
      const unchecked = await pool.query('SELECT conname FROM pg_constraint WHERE NOT convalidated')
      expect(unchecked.rows).toEqual([])
    }, 120_000)

    it('an attempt that loses a deadlock runs again and succeeds', async () => {
      const version = '0178_unified_identity_admin_invitations'
      const { pool } = await databases.before(version, 'uni_deadlock')
      const userId = await insertUser(pool)
      const migration = CONTROL_API_MIGRATIONS.find(candidate => candidate.version === version)!
      const apply = migration.apply
      const attempts: string[] = []
      migration.apply = async db => {
        try {
          await apply(db)
          attempts.push('applied')
        } catch (error) {
          attempts.push((error as { code: string }).code)
          throw error
        }
      }
      const writer = await pool.connect()
      try {
        // The writer never looks for a deadlock itself, so the migration loses it.
        await writer.query("SET deadlock_timeout = '60s'")
        await writer.query('BEGIN')
        await writer.query('UPDATE users SET updated_at = now() WHERE id = $1', [userId])
        const migrating = runInitDb(pool)
        await expect
          .poll(async () => {
            const waiting = await pool.query(
              `SELECT 1 FROM pg_locks WHERE NOT granted AND relation = 'users'::regclass`
            )
            return waiting.rowCount
          })
          .toBe(1)
        await writer.query(
          `INSERT INTO control_admin_invitations (email) VALUES ('fixture@example.test')`
        )
        await writer.query('COMMIT')
        await migrating
      } finally {
        migration.apply = apply
        await writer.query('ROLLBACK')
        await writer.query('RESET deadlock_timeout')
        writer.release()
      }
      expect(attempts).toEqual([DEADLOCK_DETECTED, 'applied'])
      expect(
        (await pool.query('SELECT email, regime FROM control_admin_invitations')).rows
      ).toEqual([{ email: 'fixture@example.test', regime: 'legacy' }])
    }, 120_000)
  })

  describe('legacy mode', () => {
    let owner: Pool
    const gateway = {
      getResource: async () => ({}),
      deleteResource: async () => ({}),
    } as unknown as K8sGateway
    const NAMESPACE = RECIPE_NAMESPACES[0]!
    const RECIPE = 'fixture-recipe'

    // The services use the exported pool. It is bound to a database of its own,
    // as the role that serves.
    beforeAll(async () => {
      const database = await databases.create('uni_legacy')
      owner = database.pool
      await runInitDb(owner)
      runtime = new Pool({
        connectionString: database.url.toString(),
        options: `-c role=${RUNTIME}`,
      })
      vi.spyOn(corePool, 'connect').mockImplementation((() =>
        runtime.connect()) as typeof corePool.connect)
      vi.spyOn(corePool, 'query').mockImplementation(((...args: Parameters<Pool['query']>) =>
        runtime.query(...args)) as typeof corePool.query)
    }, 120_000)

    const administrator = (controlAdminId: string) =>
      ({ kind: 'control_admin', controlAdminId }) as const

    it('every legacy writer still works on the new shape', async () => {
      expect((await runtime.query('SELECT current_user AS role')).rows).toEqual([{ role: RUNTIME }])
      const adminId = await insertAdmin(owner)

      // Invite and accept, which creates an administrator.
      const email = `invited-${randomUUID()}@example.test`
      const invitation = await createControlAdminInvitation(email, adminId)
      if (!('id' in invitation)) throw new Error('the invitation was refused')
      await markControlAdminInvitationOpened(invitation.id)
      const invited = await completeControlAdminInvitation({
        email,
        invitationId: invitation.id,
        username: `invited-${randomUUID()}`,
        passwordHash: 'synthetic-fixture',
      })
      if (!('id' in invited)) throw new Error('the invitation was not accepted')

      // An email change of an administrator, and a password reset of a member.
      const newEmail = `changed-${randomUUID()}@example.test`
      const change = await createControlAdminEmailChangeRequest(invited.id, newEmail)
      if (!('id' in change)) throw new Error('the email change was refused')
      expect(
        await completeControlAdminEmailChangeRequest({ requestId: change.id, email: newEmail })
      ).toMatchObject({ id: invited.id, email: newEmail })
      const memberEmail = `member-${randomUUID()}@example.test`
      const memberId = await insertUser(owner, memberEmail)
      expect(
        await createSilentPasswordResetInvitation({ email: memberEmail, inviteeName: 'Member' })
      ).toMatchObject({ email: memberEmail })

      // Link, revoke and link again.
      const linked = { desktopUserId: memberId, controlAdminId: invited.id, operatorSub: adminId }
      const { link } = await gfsDesktopOperatorLinkService.link({
        ...linked,
        source: 'initial_setup',
      })
      await gfsDesktopOperatorLinkService.unlink({ ...linked, reason: 'fixture' })
      const revoked = await owner.query<{ row_version: string }>(
        'SELECT row_version FROM gfs_desktop_operator_links WHERE id = $1',
        [link.id]
      )
      await gfsDesktopOperatorLinkService.reactivate({
        controlAdminId: invited.id,
        operatorSub: adminId,
        rowVersion: Number(revoked.rows[0]!.row_version),
        reason: 'fixture',
      })

      // Exclude a member from a channel, and end the exclusion.
      const excluded = await excludeMember({
        userId: memberId,
        scope: { kind: 'all_channels' },
        createdBy: adminId,
      })
      if (excluded.kind !== 'excluded') throw new Error('the member was not excluded')
      expect(
        await revertExclusion({
          userId: memberId,
          exclusionId: excluded.exclusion.id,
          revertedBy: adminId,
        })
      ).toBe(true)

      // Grants, a run, and its archive.
      const team = await owner.query<{ id: string }>(
        `INSERT INTO teams (name) VALUES ('fixture') RETURNING id`
      )
      const teamId = team.rows[0]!.id
      await setWorkflowGrants(NAMESPACE, RECIPE, [memberId], adminId)
      await setTeamWorkflowGrants(NAMESPACE, RECIPE, [teamId], adminId)
      await allowWorkflowRecipeApprovalTeam({
        gateway,
        recipeNamespace: NAMESPACE,
        recipeName: RECIPE,
        actorUserId: adminId,
        teamId,
      })
      const runs = await Promise.all(
        ['first', 'second'].map(key =>
          createRun({
            recipe_namespace: NAMESPACE,
            recipe_name: RECIPE,
            actor_type: 'admin',
            actor_id: adminId,
            idempotency_key: key,
            trigger_source: 'onDemand',
            ttl_seconds_after_finished: 0,
          })
        )
      )
      expect(runs).toHaveLength(2)
      await owner.query(
        `UPDATE workflow_runs SET phase = 'Succeeded', started_at = now() - interval '2 days',
                completed_at = now() - interval '1 day'
          WHERE idempotency_key = 'first'`
      )
      expect(await archiveTerminalRuns(gateway, { graceMs: 0 })).toBe(1)

      // Retire the linked member, and remove an administrator.
      expect(
        await retireDesktopUser(
          administrator(adminId),
          memberId,
          'fixture',
          `retire-${randomUUID()}`,
          null
        )
      ).toMatchObject({ outcome: 'retired' })
      expect(await deleteControlAdmin(adminId, invited.id)).toEqual({ deleted: true })

      for (const table of Object.keys(ADDED_COLUMNS)) {
        const values = await owner.query(
          `SELECT DISTINCT ${ADDED_COLUMNS[table]!.join(', ')} FROM ${table}`
        )
        expect(values.rows, table).toEqual([untouched(table)])
      }
      expect((await owner.query('SELECT count(*)::int AS runs FROM workflow_runs')).rows).toEqual([
        { runs: 1 },
      ])
    })

    it('retiring a user who once requested a reset still works in legacy mode', async () => {
      const adminId = await insertAdmin(owner)
      const email = `reset-${randomUUID()}@example.test`
      const userId = await insertUser(owner, email)
      const { id } = await createSilentPasswordResetInvitation({ email, inviteeName: 'Member' })
      // A reset, and an email change, that name the user they belong to.
      const subject = {
        email,
        subject_user_id: userId,
        subject_password_generation: 1,
        subject_admin_generation: 1,
      }
      await insertRow(owner, 'invitations', {
        ...subject,
        role: 'member',
        purpose: 'password_reset',
      })
      await insertRow(owner, 'control_admin_email_change_requests', subject)

      expect(
        await retireDesktopUser(
          administrator(adminId),
          userId,
          'fixture',
          `retire-${randomUUID()}`,
          null
        )
      ).toMatchObject({ outcome: 'deleted' })
      expect((await owner.query('SELECT 1 FROM users WHERE id = $1', [userId])).rows).toEqual([])
      expect(
        (await owner.query('SELECT id FROM invitations WHERE email = $1', [email])).rows
      ).toEqual([{ id }])
      expect(
        (
          await owner.query('SELECT 1 FROM control_admin_email_change_requests WHERE email = $1', [
            email,
          ])
        ).rows
      ).toEqual([])
    })
  })

  /** Tables, constraints, indexes, triggers, functions and grants of the schema. */
  async function schemaOf(pool: Pool) {
    const relations = await pool.query(
      `SELECT c.relname, c.relfilenode, c.relacl::text AS acl,
              (SELECT array_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
                                || ' ' || a.attnotnull || ' ' || COALESCE(a.attacl::text, '')
                                || ' ' || COALESCE(pg_get_expr(d.adbin, d.adrelid), '')
                                ORDER BY a.attnum)
                 FROM pg_attribute a
                 LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                WHERE a.attrelid = c.oid AND a.attnum > 0) AS columns,
              (SELECT array_agg(oid || ' ' || conname || ' ' || convalidated || ' '
                                || pg_get_constraintdef(oid) ORDER BY conname)
                 FROM pg_constraint WHERE conrelid = c.oid) AS constraints,
              (SELECT array_agg(indexrelid || ' ' || pg_get_indexdef(indexrelid) ORDER BY indexrelid)
                 FROM pg_index WHERE indrelid = c.oid) AS indexes,
              (SELECT array_agg(pg_get_triggerdef(oid) ORDER BY tgname)
                 FROM pg_trigger WHERE tgrelid = c.oid AND NOT tgisinternal) AS triggers
         FROM pg_class c
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'v')
        ORDER BY c.relname`
    )
    const functions = await pool.query(
      `SELECT oid, pg_get_functiondef(oid) AS definition, proacl::text AS acl
         FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prokind = 'f' ORDER BY oid`
    )
    return { relations: relations.rows, functions: functions.rows }
  }

  it('a second run changes nothing', async () => {
    const { pool } = await databases.create('uni_twice')
    await runInitDb(pool)
    const [userId, adminId] = [await insertUser(pool), await insertAdmin(pool)]
    await pool.query(`INSERT INTO ${MAPPINGS} (legacy_admin_id, user_id) VALUES ($1, $2)`, [
      adminId,
      userId,
    ])
    await pool.query(
      `UPDATE ${AUTHORITY} SET mode = 'canonical', deployment_id = 'fixture-deployment',
              activation_receipt = '{"id": "fixture"}'`
    )
    const rows = async () => ({
      authority: (await pool.query(`SELECT * FROM ${AUTHORITY}`)).rows,
      mappings: (await pool.query(`SELECT * FROM ${MAPPINGS}`)).rows,
      users: (await pool.query('SELECT * FROM users')).rows,
    })
    const before = { schema: await schemaOf(pool), rows: await rows() }

    for (const migration of UNIFIED_IDENTITY_MIGRATIONS) await migration.apply(pool)

    expect({ schema: await schemaOf(pool), rows: await rows() }).toEqual(before)
  }, 120_000)
})
