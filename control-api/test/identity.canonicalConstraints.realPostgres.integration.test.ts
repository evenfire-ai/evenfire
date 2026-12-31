import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { inspect } from 'node:util'
import { Pool, type PoolClient } from 'pg'
import {
  CONTROL_API_MIGRATIONS,
  type DbTransactionClient,
  type InitDbOptions,
  initDb,
  withTransaction,
} from '../src/db.js'
import type { PinnedFetchOptions } from '../src/http/pinnedFetch.js'
import { UNIFIED_IDENTITY_AUTHORITY_MIGRATION } from '../src/migrations/unifiedIdentityAuthority.js'
import { resolveOidcAccount } from '../src/services/auth/oidcAccountResolution.js'
import { ensureInvitationUser } from '../src/services/directory/invitationStore.js'
import { GFS_AUTHZ_CHANGED_CHANNEL } from '../src/services/gfsWatch/notifySchemas.js'
import {
  lockUserIdByBindingKey,
  publishCanonicalConstraints,
  readCanonicalConstraints,
} from '../src/services/identity/canonicalConstraints.js'
import { MigrationDatabases, refusedAs } from './helpers/migrationDatabases.js'
import {
  OIDC_MEMBER_SIGN_IN_FAKE_PUBLIC_IP,
  createOidcMemberSignInFakeProvider,
  oidcMemberSignInFakeTransport,
} from './helpers/oidcMemberSignInFakeProvider.js'
import { capturePinoOutput } from './helpers/pinoOutputCapture.js'
import './realPostgres.requirement.js'

const network = vi.hoisted(() => ({ lookup: vi.fn(), transport: vi.fn() }))

vi.mock('node:dns/promises', () => ({ lookup: () => network.lookup() }))

vi.mock('../src/http/pinnedFetch.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/http/pinnedFetch.js')>()
  return {
    ...actual,
    pinnedFetch: (url: string, field: string, options: PinnedFetchOptions = {}) =>
      actual.pinnedFetch(url, field, { ...options, transport: input => network.transport(input) }),
  }
})

beforeEach(() => {
  network.lookup
    .mockReset()
    .mockResolvedValue([{ address: OIDC_MEMBER_SIGN_IN_FAKE_PUBLIC_IP, family: 4 }])
  network.transport.mockReset().mockImplementation(input => oidcMemberSignInFakeTransport(input))
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const RUNTIME = 'control_api_runtime'
const DEPLOYMENT = 'fixture-deployment'
const EMAIL_KEY = 'users_email_binding_key'
const GUARD = 'users_admin_generation_guard'
const SEAL = 'control_admin_users_sealed'
const ALL = [EMAIL_KEY, GUARD, SEAL]
const NOTHING_MISSING = { complete: true, missing: [] }
const ALL_MISSING = { complete: false, missing: ALL }

const CHECK_VIOLATION = '23514'
const UNIQUE_VIOLATION = '23505'
const PERMISSION_DENIED = '42501'
const LOCK_NOT_AVAILABLE = '55P03'

type Db = Pick<PoolClient, 'query'>

const FRESH: InitDbOptions = {
  freshInstall: {
    deploymentId: DEPLOYMENT,
    floor: { authority: null, deploymentId: null, receiptId: null },
  },
}

/** A connection that runs `before` ahead of each statement. */
const connection = (
  pool: Pool,
  before: (sql: string, client: PoolClient) => unknown = () => undefined
) => ({
  connect: async () => {
    const client = await pool.connect()
    return {
      query: async (text: string, values?: unknown[]) => {
        await before(text, client)
        return client.query(text, values)
      },
      release: (destroy?: boolean | Error) => client.release(destroy),
    }
  },
})

const migrate = (pool: Pool, options?: InitDbOptions) => initDb(connection(pool), options)

/** Runs `work` in a transaction and takes everything back. */
async function undone<T>(pool: Pool, work: (db: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    return await work(client)
  } finally {
    await client.query('ROLLBACK')
    client.release()
  }
}

/** The SQLSTATE that refused `work`, or null. The transaction goes on. */
async function refusal(db: Db, work: () => Promise<unknown>): Promise<string | null> {
  await db.query('SAVEPOINT refusal')
  try {
    await work()
    await db.query('RELEASE SAVEPOINT refusal')
    return null
  } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT refusal')
    return (error as { code?: string }).code ?? String(error)
  }
}

const uniqueAddress = (label: string) => `${label}-${randomUUID().slice(0, 8)}@example.test`

async function insertUser(db: Db, email = uniqueAddress('user'), name = 'Member'): Promise<string> {
  const result = await db.query(
    'INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3) RETURNING id',
    [email, name, 'synthetic-fixture-1']
  )
  return (result.rows[0] as { id: string }).id
}

/** The assignments that retire a user, by another user and with a recorded operation. */
async function retirementOf(db: Db): Promise<string> {
  const actor = await insertUser(db)
  const operation = await db.query(
    `INSERT INTO desktop_user_retirement_operations
       (actor_type, actor_desktop_user_id, target_user_id, idempotency_key_hash,
        request_fingerprint, reason, request_id)
     VALUES ('platform_user', $1, $1, repeat('a', 64), repeat('b', 64), 'fixture', 'fixture')
     RETURNING id`,
    [actor]
  )
  return `lifecycle_state = 'retired', retired_at = now(), retirement_reason = 'fixture',
          retired_by_type = 'platform_user', retired_by_desktop_user_id = '${actor}',
          retirement_operation_id = '${(operation.rows[0] as { id: string }).id}'`
}

async function generationsOf(db: Db, id: string): Promise<{ admin: number; password: number }> {
  const result = await db.query(
    `SELECT admin_authority_generation::int AS admin, password_auth_generation::int AS password
       FROM users WHERE id = $1`,
    [id]
  )
  return result.rows[0] as { admin: number; password: number }
}

const accountsLike = async (db: Db, address: string) =>
  (
    await db.query('SELECT id, email FROM users WHERE lower(btrim(email)) = $1 ORDER BY email', [
      address.trim().toLowerCase(),
    ])
  ).rows as Array<{ id: string; email: string }>

// Of all letters outside ASCII, lower() of PostgreSQL turns these two into
// one of ASCII. The addresses are still two mailboxes.
const LOOKALIKES = [
  ['a capital I with a dot', '\u0130', 'i'],
  ['a Kelvin sign', '\u212A', 'k'],
] as const

/** Two addresses that are one for lower(). */
async function lookalikes(db: Db, letter: string, ascii: string): Promise<[string, string]> {
  const rest = uniqueAddress('lookalike')
  const pair: [string, string] = [`${letter}${rest}`, `${ascii}${rest}`]
  const result = await db.query('SELECT lower($1) = lower($2) AS same', pair)
  expect(result.rows).toEqual([{ same: true }])
  return pair
}

describeRealPostgres('the rules of unified accounts on real PostgreSQL', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let legacy: Pool
  let canonical: Pool

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    legacy = (await databases.create('constraints_legacy')).pool
    await migrate(legacy)
    canonical = (await databases.create('constraints_fresh')).pool
    await migrate(canonical, FRESH)
  }, 180_000)

  afterAll(async () => {
    try {
      await databases?.close(database => adminPool.query(`DROP DATABASE IF EXISTS ${database}`))
    } finally {
      await adminPool?.end()
    }
  })

  /** Resolves when another session of this database waits for a lock. */
  async function someoneWaits(pool: Pool): Promise<void> {
    await expect
      .poll(
        async () =>
          (
            await pool.query(
              `SELECT count(*)::int AS n FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock'`
            )
          ).rows[0].n,
        { timeout: 10_000, interval: 20 }
      )
      .toBeGreaterThan(0)
  }

  /** `second` runs while the transaction of `first` is open, and that one then commits. */
  async function overtaken<T>(
    pool: Pool,
    first: (db: PoolClient) => Promise<unknown>,
    second: () => Promise<T>
  ): Promise<T> {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await first(client)
      const result = second()
      // The caller gets the rejection below; this only keeps it handled meanwhile.
      result.catch(() => undefined)
      await someoneWaits(pool)
      await client.query('COMMIT')
      return await result
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  }

  /** Every index, trigger, constraint and function of the schema. */
  async function schemaOf(db: Db) {
    const result = await db.query(`
      SELECT 'index' AS kind, indexname::text AS name, indexdef AS definition
        FROM pg_indexes WHERE schemaname = 'public'
      UNION ALL
      SELECT 'trigger', tgrelid::regclass || '.' || tgname, tgenabled::text || pg_get_triggerdef(oid)
        FROM pg_trigger WHERE NOT tgisinternal
      UNION ALL
      SELECT 'constraint', conrelid::regclass || '.' || conname, pg_get_constraintdef(oid)
        FROM pg_constraint WHERE connamespace = 'public'::regnamespace
      UNION ALL
      SELECT 'function', oid::regprocedure::text, pg_get_functiondef(oid)
        FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prokind = 'f'
      ORDER BY 1, 2`)
    return result.rows as Array<{ kind: string; name: string; definition: string }>
  }

  describe('when they are published', () => {
    it('a deployment with the old accounts gets none, however often it migrates', async () => {
      expect(await readCanonicalConstraints(legacy)).toEqual(ALL_MISSING)
      const before = await schemaOf(legacy)
      await migrate(legacy)
      expect(await readCanonicalConstraints(legacy)).toEqual(ALL_MISSING)
      expect(await schemaOf(legacy)).toEqual(before)
    })

    it('a deployment from before the record gets none when it upgrades', async () => {
      const { pool } = await databases.before(
        UNIFIED_IDENTITY_AUTHORITY_MIGRATION,
        'constraints_upgrade'
      )
      await migrate(pool)
      expect(await readCanonicalConstraints(pool)).toEqual(ALL_MISSING)

      // A setup that never ended does not turn the old accounts into the new ones.
      await pool.query('DELETE FROM identity_authority')
      await pool.query(
        `INSERT INTO identity_authority (singleton, mode, setup_state)
         VALUES (true, 'legacy', 'setup_pending')`
      )
      await migrate(pool)
      expect(await readCanonicalConstraints(pool)).toEqual(ALL_MISSING)
    }, 120_000)

    it('a fresh installation has all three, and the runtime role can check it', async () => {
      expect(await readCanonicalConstraints(canonical)).toEqual(NOTHING_MISSING)
      await undone(canonical, async db => {
        await db.query(`SET LOCAL ROLE ${RUNTIME}`)
        expect(await readCanonicalConstraints(db)).toEqual(NOTHING_MISSING)
      })
    })

    it('an interrupted fresh install publishes them on the next run without the option', async () => {
      const { pool } = await databases.create('constraints_interrupted')
      const interruptedAt = (part: string) =>
        initDb(
          connection(pool, sql => {
            if (sql.includes(part)) throw new Error('fixture interruption')
          }),
          FRESH
        )
      // The last of the three: the two before it must not stay behind alone.
      await expect(interruptedAt(`ADD CONSTRAINT ${SEAL}`)).rejects.toThrow('fixture interruption')
      expect(await readCanonicalConstraints(pool)).toEqual(ALL_MISSING)
      expect((await pool.query('SELECT version FROM schema_migrations')).rows).toHaveLength(
        CONTROL_API_MIGRATIONS.length
      )

      await migrate(pool)
      expect(await readCanonicalConstraints(pool)).toEqual(NOTHING_MISSING)

      // One that got lost before the setup comes back as well.
      await pool.query(`DROP TRIGGER ${GUARD} ON users`)
      await migrate(pool)
      expect(await readCanonicalConstraints(pool)).toEqual(NOTHING_MISSING)

      // After the setup, a migration run repairs nothing by itself.
      await pool.query(`SELECT complete_first_setup('{"receiptId": "fixture"}')`)
      await pool.query(`DROP TRIGGER ${GUARD} ON users`)
      await migrate(pool)
      expect(await readCanonicalConstraints(pool)).toEqual({ complete: false, missing: [GUARD] })
    }, 180_000)

    it('a migration run says that accounts share an address, and publishes nothing', async () => {
      const { pool } = await databases.create('constraints_shared_address')
      await migrate(pool, FRESH)
      await pool.query(`DROP INDEX ${EMAIL_KEY}`)
      const address = uniqueAddress('shared')
      await insertUser(pool, address)
      await insertUser(pool, address.toUpperCase())
      await expect(migrate(pool)).rejects.toMatchObject({
        code: 'CANONICAL_EMAIL_COLLISION',
        collidingAddresses: 1,
      })
      expect(await readCanonicalConstraints(pool)).toEqual({
        complete: false,
        missing: [EMAIL_KEY],
      })

      await pool.query('DELETE FROM users WHERE email = $1', [address])
      await migrate(pool)
      expect(await readCanonicalConstraints(pool)).toEqual(NOTHING_MISSING)
    }, 120_000)

    it('a migration run waits for them no longer than for a migration', async () => {
      const { pool } = await databases.create('constraints_limits')
      const limits: unknown[] = []
      await initDb(
        connection(pool, async (sql, client) => {
          if (!sql.includes(`CREATE UNIQUE INDEX ${EMAIL_KEY}`)) return
          const result = await client.query(
            `SELECT current_setting('lock_timeout') AS lock,
                    current_setting('statement_timeout') AS statement`
          )
          limits.push(result.rows[0])
        }),
        FRESH
      )
      expect(limits).toEqual([{ lock: '10s', statement: '15s' }])
    }, 120_000)

    it('publishing them again changes nothing and waits for no writer', async () => {
      const before = await schemaOf(canonical)
      await undone(canonical, async writer => {
        await writer.query('LOCK TABLE users, control_admin_users IN ROW EXCLUSIVE MODE')
        await withTransaction(async db => {
          await db.query("SET LOCAL lock_timeout = '500ms'")
          await publishCanonicalConstraints(db)
        }, canonical)
      })
      expect(await schemaOf(canonical)).toEqual(before)
    })

    // Two runs that could share the lock would each wait for the other one later.
    it('a second run waits for the first before it changes anything', async () => {
      const second: string[] = []
      let refusedWith: string | null = null
      await undone(legacy, async first => {
        await first.query("UPDATE control_admin_users SET status = 'disabled'")
        await publishCanonicalConstraints({
          query: async (text: string, values?: unknown[]) => {
            if (text.includes(`CREATE UNIQUE INDEX ${EMAIL_KEY}`)) {
              refusedWith = await undone(legacy, async db => {
                await db.query("SET LOCAL lock_timeout = '200ms'")
                const recorded = {
                  query: (sql: string, parameters?: unknown[]) => {
                    second.push(sql.trim())
                    return db.query(sql, parameters)
                  },
                }
                return refusal(db, () => publishCanonicalConstraints(recorded as unknown as Db))
              })
            }
            return first.query(text, values)
          },
        } as unknown as Db)
      })
      expect(refusedWith).toBe(LOCK_NOT_AVAILABLE)
      expect(second.at(-1)).toMatch(/^LOCK TABLE/)
    })

    it('rollback removes the index, trigger and CHECK', async () => {
      const before = await schemaOf(legacy)
      await undone(legacy, async db => {
        await db.query(`UPDATE control_admin_users SET status = 'disabled'`)
        await publishCanonicalConstraints(db)
        expect(await readCanonicalConstraints(db)).toEqual(NOTHING_MISSING)
        const known = new Set(before.map(({ kind, name }) => `${kind} ${name}`))
        expect(
          (await schemaOf(db))
            .map(({ kind, name }) => `${kind} ${name}`)
            .filter(name => !known.has(name))
            .sort()
        ).toEqual([
          `constraint control_admin_users.${SEAL}`,
          `function ${GUARD}()`,
          `index ${EMAIL_KEY}`,
          `trigger users.${GUARD}`,
        ])
      })
      expect(await schemaOf(legacy)).toEqual(before)
      expect(await readCanonicalConstraints(legacy)).toEqual(ALL_MISSING)
    })

    it('an active old administrator stops it', async () => {
      await undone(legacy, async db => {
        expect(await refusal(db, () => publishCanonicalConstraints(db))).toBe(CHECK_VIOLATION)
        expect(await readCanonicalConstraints(db)).toEqual(ALL_MISSING)
      })
    })
  })

  describe('addresses that several accounts share', () => {
    /** What publishing answers, with everything it logs. */
    async function collision(db: Db) {
      const output = capturePinoOutput()
      try {
        const error = await publishCanonicalConstraints(db).then(
          () => null,
          (reason: unknown) => reason
        )
        return { error, records: output.records(), log: output.lines.join('') }
      } finally {
        output.restore()
      }
    }

    it('stop it, with their number and nobody named', async () => {
      const [first, second, single] = ['first', 'second', 'single'].map(uniqueAddress) as [
        string,
        string,
        string,
      ]
      await undone(legacy, async db => {
        for (const email of [first, first.toUpperCase(), ` ${first} `, second, `${second} `]) {
          await insertUser(db, email, 'Somebody Fixture')
        }
        await insertUser(db, single)
        const { error, records, log } = await collision(db)
        expect(error).toMatchObject({ code: 'CANONICAL_EMAIL_COLLISION', collidingAddresses: 2 })
        expect(records).toEqual([
          expect.objectContaining({
            level: 50,
            code: 'CANONICAL_EMAIL_COLLISION',
            collidingAddresses: 2,
          }),
        ])
        expect(`${inspect(error, { depth: null })}${log}`).not.toMatch(/@example\.test|Somebody/i)
      })
      expect(await readCanonicalConstraints(legacy)).toEqual(ALL_MISSING)
    })

    it('count when they were written while it waited, and nobody writes during the count', async () => {
      const address = uniqueAddress('late')
      const writes: Array<string | null> = []
      const client = await legacy.connect()
      const db = {
        query: async (text: string, values?: unknown[]) => {
          if (text.includes('HAVING')) {
            writes.push(
              await undone(legacy, async writer => {
                await writer.query("SET LOCAL lock_timeout = '200ms'")
                return refusal(writer, () => insertUser(writer))
              })
            )
          }
          return client.query(text, values)
        },
      }
      try {
        await client.query('BEGIN')
        await expect(
          overtaken(
            legacy,
            async writer => {
              await insertUser(writer, address)
              await insertUser(writer, address.toUpperCase())
            },
            () => publishCanonicalConstraints(db as unknown as Db)
          )
        ).rejects.toMatchObject({ code: 'CANONICAL_EMAIL_COLLISION', collidingAddresses: 1 })
        expect(writes).toEqual([LOCK_NOT_AVAILABLE])
      } finally {
        await client.query('ROLLBACK')
        client.release()
        await legacy.query('DELETE FROM users WHERE lower(email) = $1', [address])
      }
    })

    it('are not blamed for another failure of the build', async () => {
      const cancelled = Object.assign(new Error('fixture cancellation'), { code: '57014' })
      await undone(legacy, async client => {
        const db = {
          query: (text: string, values?: unknown[]) =>
            text.includes(`CREATE UNIQUE INDEX ${EMAIL_KEY}`)
              ? Promise.reject(cancelled)
              : client.query(text, values),
        }
        const { error, records } = await collision(db as unknown as Db)
        expect(error).toBe(cancelled)
        expect(records).toEqual([])
      })
    })

    // PostgreSQL names the address in the detail of its own error.
    it('are not named when the transaction cannot see them yet', async () => {
      const address = uniqueAddress('unseen')
      const client = await legacy.connect()
      try {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
        await client.query('SELECT count(*) FROM users')
        await insertUser(legacy, address)
        await insertUser(legacy, address.toUpperCase())
        const { error, log } = await collision(client)
        expect(error).toMatchObject({ code: 'CANONICAL_EMAIL_COLLISION', collidingAddresses: 1 })
        expect(`${inspect(error, { depth: null })}${log}`).not.toMatch(/@example\.test/i)
      } finally {
        await client.query('ROLLBACK')
        client.release()
        await legacy.query('DELETE FROM users WHERE lower(email) = $1', [address])
      }
    })
  })

  describe('one that is there and wrong counts as missing, and publishing repairs it', () => {
    const index = (definition: string) => `DROP INDEX ${EMAIL_KEY}; ${definition}`
    const trigger = (definition: string) =>
      `DROP TRIGGER ${GUARD} ON users; CREATE TRIGGER ${GUARD} ${definition}`
    const seal = (definition: string) =>
      `ALTER TABLE control_admin_users DROP CONSTRAINT ${SEAL}, ADD CONSTRAINT ${SEAL} ${definition}`

    it.each<[string, string, string]>([
      ['no index', EMAIL_KEY, `DROP INDEX ${EMAIL_KEY}`],
      [
        'an index that is not unique',
        EMAIL_KEY,
        index(`CREATE INDEX ${EMAIL_KEY} ON users (lower(btrim(email)))`),
      ],
      [
        'an index that keeps spaces',
        EMAIL_KEY,
        index(`CREATE UNIQUE INDEX ${EMAIL_KEY} ON users (lower(email))`),
      ],
      [
        'an index of the active users only',
        EMAIL_KEY,
        index(
          `CREATE UNIQUE INDEX ${EMAIL_KEY} ON users (lower(btrim(email)))
            WHERE lifecycle_state = 'active'`
        ),
      ],
      [
        'an invalid index',
        EMAIL_KEY,
        `UPDATE pg_index SET indisvalid = false WHERE indexrelid = '${EMAIL_KEY}'::regclass`,
      ],
      ['no trigger', GUARD, `DROP TRIGGER ${GUARD} ON users`],
      ['a disabled trigger', GUARD, `ALTER TABLE users DISABLE TRIGGER ${GUARD}`],
      ['a trigger for replicas', GUARD, `ALTER TABLE users ENABLE REPLICA TRIGGER ${GUARD}`],
      [
        'a trigger for updates only',
        GUARD,
        trigger(`BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION ${GUARD}()`),
      ],
      [
        'a trigger for one column',
        GUARD,
        trigger(`BEFORE INSERT OR UPDATE OF password_hash ON users
                 FOR EACH ROW EXECUTE FUNCTION ${GUARD}()`),
      ],
      [
        'a trigger that comes too late',
        GUARD,
        trigger(`AFTER INSERT OR UPDATE ON users FOR EACH ROW EXECUTE FUNCTION ${GUARD}()`),
      ],
      [
        'a trigger with a condition',
        GUARD,
        trigger(`BEFORE INSERT OR UPDATE ON users FOR EACH ROW WHEN (NEW.name IS NULL)
                 EXECUTE FUNCTION ${GUARD}()`),
      ],
      [
        'a trigger with another function',
        GUARD,
        trigger(`BEFORE INSERT OR UPDATE ON users
                 FOR EACH ROW EXECUTE FUNCTION users_admin_generation_monotonic()`),
      ],
      [
        'a function that does nothing',
        GUARD,
        `CREATE OR REPLACE FUNCTION ${GUARD}() RETURNS trigger LANGUAGE plpgsql
           SET search_path = pg_catalog, public AS 'BEGIN RETURN NEW; END;'`,
      ],
      [
        'a function with the rights of its owner',
        GUARD,
        `ALTER FUNCTION ${GUARD}() SECURITY DEFINER`,
      ],
      [
        'a function with another search path',
        GUARD,
        `ALTER FUNCTION ${GUARD}() SET search_path = public`,
      ],
      ['no CHECK', SEAL, `ALTER TABLE control_admin_users DROP CONSTRAINT ${SEAL}`],
      ['a CHECK that is not validated', SEAL, seal(`CHECK (status = 'disabled') NOT VALID`)],
      ['a CHECK of something else', SEAL, seal(`CHECK (status IN ('active', 'disabled'))`)],
    ])('%s', async (_name, rule, damage) => {
      await undone(canonical, async db => {
        await db.query(damage)
        expect(await readCanonicalConstraints(db)).toEqual({ complete: false, missing: [rule] })
        await publishCanonicalConstraints(db)
        expect(await readCanonicalConstraints(db)).toEqual(NOTHING_MISSING)
      })
    })
  })

  describe('the administrator generation', () => {
    const NEW_PASSWORD = "password_hash = 'synthetic-fixture-2'"
    const DESIGNATION = 'is_administrator = NOT is_administrator'
    const ADDRESS = "email = 'other-' || email"
    const VERSION = 'lifecycle_version = lifecycle_version + 1'

    /** By how much one UPDATE raises both generations of a new user. */
    async function stepsOf(db: Db, assignments: readonly string[]) {
      const id = await insertUser(db)
      const before = await generationsOf(db, id)
      await db.query(`UPDATE users SET ${assignments.join(', ')} WHERE id = $1`, [id])
      const after = await generationsOf(db, id)
      return { admin: after.admin - before.admin, password: after.password - before.password }
    }

    it('designation, password, normalized email and lifecycle each advance the generation once', async () => {
      await undone(canonical, async db => {
        for (const change of [DESIGNATION, NEW_PASSWORD, ADDRESS, await retirementOf(db)]) {
          expect((await stepsOf(db, [change])).admin, change).toBe(1)
        }
      })
    })

    it('a first password and a removed one advance it', async () => {
      await undone(canonical, async db => {
        const id = await insertUser(db)
        await db.query('UPDATE users SET password_hash = NULL WHERE id = $1', [id])
        expect((await generationsOf(db, id)).admin).toBe(2)
        await db.query(`UPDATE users SET ${NEW_PASSWORD} WHERE id = $1`, [id])
        expect((await generationsOf(db, id)).admin).toBe(3)
      })
    })

    it('taking the designation away and bringing a retired user back advance it', async () => {
      await undone(canonical, async db => {
        const id = await insertUser(db)
        const retirement = await retirementOf(db)
        const generations: number[] = []
        for (const change of [
          'is_administrator = true',
          'is_administrator = false',
          retirement,
          `lifecycle_state = 'active', retired_at = NULL, retirement_reason = NULL,
           retired_by_type = NULL, retired_by_desktop_user_id = NULL, retirement_operation_id = NULL`,
        ]) {
          await db.query(`UPDATE users SET ${change} WHERE id = $1`, [id])
          generations.push((await generationsOf(db, id)).admin)
        }
        expect(generations).toEqual([2, 3, 4, 5])
      })
    })

    it('all four in one UPDATE advance it once', async () => {
      await undone(canonical, async db => {
        const all = [DESIGNATION, NEW_PASSWORD, ADDRESS, await retirementOf(db)]
        expect((await stepsOf(db, all)).admin).toBe(1)
      })
    })

    it('a change of capitals only does not advance it', async () => {
      await undone(canonical, async db => {
        expect((await stepsOf(db, ['email = upper(email)'])).admin).toBe(0)
        expect((await stepsOf(db, ["email = ' ' || email || ' '"])).admin).toBe(0)
      })
    })

    it.each(LOOKALIKES)(
      'a change to a lookalike mailbox advances it: %s',
      async (_name, letter, ascii) => {
        await undone(canonical, async db => {
          const [other, plain] = await lookalikes(db, letter, ascii)
          const id = await insertUser(db, other)
          const generations: number[] = []
          for (const email of [plain, other, ` ${other} `]) {
            await db.query('UPDATE users SET email = $2 WHERE id = $1', [id, email])
            generations.push((await generationsOf(db, id)).admin)
          }
          expect(generations).toEqual([2, 3, 3])
        })
      }
    )

    it('lifecycle_version alone does not advance it', async () => {
      await undone(canonical, async db => {
        expect((await stepsOf(db, [VERSION])).admin).toBe(0)
      })
    })

    // Three triggers see the same UPDATE, in the order of their names. A
    // database with the old accounts has two of them, and says what the password
    // generation does today.
    it('every combination gives one step at most, and the password generation of today', async () => {
      const combinations = (retirement: string) =>
        [
          [DESIGNATION],
          [NEW_PASSWORD],
          [ADDRESS, 'email = upper(email)', "email = ' ' || email || ' '"],
          [retirement],
          [VERSION],
          ["name = 'Renamed'"],
        ].reduce<string[][]>(
          (sets, choices) => sets.flatMap(set => [set, ...choices.map(choice => [...set, choice])]),
          [[]]
        )
      const observe = (pool: Pool) =>
        undone(pool, async db => {
          const retirement = await retirementOf(db)
          const observed: Array<{ changes: string; admin: number; password: number }> = []
          for (const set of combinations(retirement).filter(({ length }) => length > 0)) {
            observed.push({
              changes: set.map(change => (change === retirement ? 'retirement' : change)).join(),
              ...(await stepsOf(db, set)),
            })
          }
          return observed
        })
      const today = await observe(legacy)
      const guarded = await observe(canonical)
      expect(guarded).toHaveLength(2 ** 5 * 4 - 1)
      expect(today.filter(({ admin }) => admin !== 0)).toEqual([])
      expect(guarded).toEqual(
        today.map(({ changes, password }) => ({
          changes,
          password,
          admin: [DESIGNATION, NEW_PASSWORD, ADDRESS, 'retirement'].some(change =>
            changes.includes(change)
          )
            ? 1
            : 0,
        }))
      )
      expect(new Set(guarded.map(({ admin, password }) => `${admin} ${password}`))).toEqual(
        new Set(['0 0', '0 1', '1 0', '1 1'])
      )
    })

    it('the password generation trigger behaves exactly as before', async () => {
      /** The generations of a user and the sign-in state of the address, after each change. */
      const observe = (pool: Pool) =>
        undone(pool, async db => {
          const address = 'sign-in-state@example.test'
          const id = await insertUser(db, address)
          const states: unknown[] = []
          for (const change of [
            NEW_PASSWORD,
            'email = upper(email)',
            VERSION,
            "name = 'Renamed'",
            ADDRESS,
          ]) {
            await db.query(`SELECT set_config('app.password_admission_protocol', 'v2', true)`)
            await db.query(
              `INSERT INTO password_identifier_state (identifier_key, user_id, failures, locked_until_ms)
               VALUES (encode(sha256(convert_to($1, 'UTF8')), 'hex'), $2, '{1,2}', 7)
               ON CONFLICT (identifier_key)
               DO UPDATE SET user_id = $2, failures = '{1,2}', locked_until_ms = 7`,
              [address, id]
            )
            await db.query(`UPDATE users SET ${change} WHERE id = $1`, [id])
            const state = await db.query(
              `SELECT failures, locked_until_ms FROM password_identifier_state WHERE user_id = $1`,
              [id]
            )
            states.push([change, (await generationsOf(db, id)).password, state.rows])
          }
          return states
        })
      const today = await observe(legacy)
      expect(await observe(canonical)).toEqual(today)
      // The change of the name keeps the lock, and every other change ends it.
      expect(today.map(state => (state as [string, number, unknown[]])[1])).toEqual([2, 3, 4, 4, 5])
    })

    it('an UPDATE that supplies a different generation is rejected', async () => {
      await undone(canonical, async db => {
        const id = await insertUser(db)
        await db.query(`UPDATE users SET ${NEW_PASSWORD} WHERE id = $1`, [id])
        const update = (assignments: string) =>
          refusal(db, () => db.query(`UPDATE users SET ${assignments} WHERE id = $1`, [id]))
        const generation = (value: string) => `admin_authority_generation = ${value}`
        const current = 'admin_authority_generation'
        expect(await update(generation(`${current} + 1`))).toBe(CHECK_VIOLATION)
        expect(await update(generation(`${current} - 1`))).toBe(CHECK_VIOLATION)
        expect(await update(generation('NULL'))).toBe(CHECK_VIOLATION)
        // Also the value that the guard would have set itself.
        expect(await update(`${DESIGNATION}, ${generation(`${current} + 1`)}`)).toBe(
          CHECK_VIOLATION
        )
        expect(await generationsOf(db, id)).toMatchObject({ admin: 2 })
        expect(await update(generation(current))).toBeNull()
        expect(await generationsOf(db, id)).toMatchObject({ admin: 2 })
      })
    })

    it('a new user starts at one, and an INSERT that supplies another number is rejected', async () => {
      await undone(canonical, async db => {
        const insert = (generation: string) =>
          db.query(
            `INSERT INTO users (email, password_hash, is_administrator, admin_authority_generation)
             VALUES ($1, 'synthetic-fixture-1', true, ${generation}) RETURNING id`,
            [uniqueAddress('created')]
          )
        const created = await insert('DEFAULT')
        expect(await generationsOf(db, (created.rows[0] as { id: string }).id)).toEqual({
          admin: 1,
          password: 1,
        })
        for (const generation of ['2', '0', 'NULL']) {
          expect(await refusal(db, () => insert(generation)), generation).toBe(CHECK_VIOLATION)
        }
      })
    })

    it('without the rules, nothing advances it, as today', async () => {
      await undone(legacy, async db => {
        const all = [DESIGNATION, NEW_PASSWORD, ADDRESS, await retirementOf(db)]
        expect((await stepsOf(db, all)).admin).toBe(0)
        expect((await stepsOf(db, ['admin_authority_generation = 5'])).admin).toBe(4)
      })
    })

    it('the runtime role needs no new right and can take nothing away', async () => {
      await undone(canonical, async db => {
        await db.query(`SET LOCAL ROLE ${RUNTIME}`)
        const id = await insertUser(db)
        await db.query(`UPDATE users SET ${NEW_PASSWORD} WHERE id = $1`, [id])
        expect((await generationsOf(db, id)).admin).toBe(2)
        const callable = await db.query(
          `SELECT has_function_privilege('${GUARD}()', 'EXECUTE') AS callable`
        )
        expect(callable.rows).toEqual([{ callable: false }])
      })
      for (const statement of [
        `ALTER TABLE users DISABLE TRIGGER ${GUARD}`,
        'ALTER TABLE users DISABLE TRIGGER ALL',
        `DROP TRIGGER ${GUARD} ON users`,
        `DROP FUNCTION ${GUARD}() CASCADE`,
        `ALTER FUNCTION ${GUARD}() SET search_path = public`,
        `DROP INDEX ${EMAIL_KEY}`,
        `ALTER TABLE control_admin_users DROP CONSTRAINT ${SEAL}`,
        'SET session_replication_role = replica',
      ]) {
        expect(await refusedAs(canonical, RUNTIME, statement), statement).toBe(PERMISSION_DENIED)
      }
      expect(await readCanonicalConstraints(canonical)).toEqual(NOTHING_MISSING)
    })

    // One row is from the older trigger on lifecycle_version, which a password
    // change raises too, and one from the trigger on the generation.
    it('a password change emits one u: signal and two outbox rows', async () => {
      const changePassword = async (pool: Pool) => {
        const id = await insertUser(pool)
        const listener = await pool.connect()
        const payloads: string[] = []
        listener.on('notification', message => payloads.push(message.payload ?? ''))
        const outbox = async () =>
          (await pool.query('SELECT count(*)::int AS n FROM entity_change_outbox')).rows[0].n
        try {
          await listener.query(`LISTEN ${GFS_AUTHZ_CHANGED_CHANNEL}`)
          const before = await outbox()
          await pool.query(`UPDATE users SET ${NEW_PASSWORD}, ${VERSION} WHERE id = $1`, [id])
          await pool.query(`SELECT pg_notify('${GFS_AUTHZ_CHANGED_CHANNEL}', 'end')`)
          await expect.poll(() => payloads.at(-1)).toBe('end')
          return { id, signals: payloads.slice(0, -1), outboxRows: (await outbox()) - before }
        } finally {
          listener.removeAllListeners('notification')
          await listener.query(`UNLISTEN ${GFS_AUTHZ_CHANGED_CHANNEL}`)
          listener.release()
        }
      }
      const guarded = await changePassword(canonical)
      expect(guarded).toMatchObject({ signals: [`u:${guarded.id}`], outboxRows: 2 })
      expect(await changePassword(legacy)).toMatchObject({ signals: [], outboxRows: 1 })
    })
  })

  describe('the old administrator accounts', () => {
    it('cannot be created active or activated again', async () => {
      const insert = (status: string) =>
        `INSERT INTO control_admin_users (username, password_hash, status)
         VALUES ('fixture-${randomUUID()}', 'synthetic-fixture-1', '${status}')`
      expect(await refusedAs(canonical, RUNTIME, insert('active'))).toBe(CHECK_VIOLATION)
      expect(await refusedAs(canonical, RUNTIME, insert('disabled'))).toBeNull()
      expect(
        await refusedAs(canonical, RUNTIME, `UPDATE control_admin_users SET status = 'active'`)
      ).toBe(CHECK_VIOLATION)
      expect(await refusedAs(legacy, RUNTIME, insert('active'))).toBeNull()
    })

    // A restored history or a wrong record can run the baseline again.
    it('the legacy seed cannot insert an active admin after sealing', async () => {
      const { pool } = await databases.create('constraints_seed')
      await migrate(pool, FRESH)
      await pool.query('DELETE FROM identity_authority')
      await pool.query(
        `INSERT INTO identity_authority (singleton, mode, setup_state)
         VALUES (true, 'legacy', 'initialized')`
      )
      const seedAgain = async () => {
        await pool.query('DELETE FROM schema_migrations WHERE version = $1', [
          CONTROL_API_MIGRATIONS[0]!.version,
        ])
        await migrate(pool)
      }
      await expect(seedAgain()).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint: SEAL })
      expect((await pool.query('SELECT 1 FROM control_admin_users')).rows).toEqual([])

      // Without the seal the same run creates one.
      await pool.query(`ALTER TABLE control_admin_users DROP CONSTRAINT ${SEAL}`)
      await seedAgain()
      expect((await pool.query('SELECT status FROM control_admin_users')).rows).toEqual([
        { status: 'active' },
      ])
    }, 120_000)
  })

  describe('one address, one account', () => {
    const invite = (pool: Pool, email: string, name = 'Invited Person') =>
      withTransaction(db => ensureInvitationUser(db, [], email, name), pool)

    /** An OIDC sign-in of a new person with this verified address. */
    async function signUp(
      email: string,
      { creation = 'enabled', name }: { creation?: 'enabled' | 'off'; name?: string } = {}
    ) {
      const fake = createOidcMemberSignInFakeProvider({
        memberSignInEnv: {
          CONTROL_API_OIDC_REQUIRED_CLAIM_VALUE: 'fixture-member',
          CONTROL_API_OIDC_ACCOUNT_CREATION: creation === 'enabled' ? 'enabled' : undefined,
        },
      })
      const proof = await fake.signIn({
        sub: `subject-${randomUUID()}`,
        roles: ['fixture-member'],
        email,
        email_verified: true,
        ...(name === undefined ? {} : { name }),
      })
      return (db: DbTransactionClient) =>
        resolveOidcAccount(db, {
          proof,
          provider: fake.provider,
          policy: fake.provider.memberSignIn!,
          invitation: null,
        })
    }

    /** The same for an account of another organization, or without `guest` for one of this. */
    async function signInFromTenant(email: string, { guest }: { guest: boolean }) {
      const tenant = '6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f'
      const fake = createOidcMemberSignInFakeProvider({
        issuer: `https://login.microsoftonline.com/${tenant}/v2.0`,
        memberSignInEnv: {
          CONTROL_API_OIDC_REGISTRATION_ID: 'fixture-tenant',
          CONTROL_API_OIDC_TENANT_ID: tenant,
          CONTROL_API_OIDC_REQUIRED_CLAIM_NAME: 'roles',
          CONTROL_API_OIDC_REQUIRED_CLAIM_VALUE: 'fixture-member',
          CONTROL_API_OIDC_ALLOW_GUESTS: 'true',
        },
      })
      const proof = await fake.signIn({
        sub: `subject-${randomUUID()}`,
        tid: tenant,
        roles: ['fixture-member'],
        email,
        email_verified: true,
        ...(guest ? { acct: 1 } : {}),
      })
      return (db: DbTransactionClient) =>
        resolveOidcAccount(db, {
          proof,
          provider: fake.provider,
          policy: fake.provider.memberSignIn!,
          invitation: null,
        })
    }

    const signInTo = (userId: string, email: string, created = { account: false, link: true }) =>
      expect.objectContaining({
        status: 'resolved',
        account: expect.objectContaining({ userId, email, created }),
      })

    /** A sign-in refuses a claim outside ASCII before it looks for an account. */
    const NO_USABLE_CLAIM = { status: 'refused', reason: 'email_claim_missing' }

    describe('with the rules', () => {
      it('an invitation whose address differs by capitals or spaces returns the existing user', async () => {
        for (const spelling of [(a: string) => a.toUpperCase(), (a: string) => ` ${a} `]) {
          const address = uniqueAddress('invited')
          const id = await insertUser(canonical, spelling(address))
          expect(await invite(canonical, address)).toMatchObject({ id, email: spelling(address) })
          expect(await accountsLike(canonical, address)).toHaveLength(1)
        }
      })

      it('an OIDC sign-up whose address differs by capitals or spaces returns the existing user', async () => {
        for (const spelling of [(a: string) => a.toUpperCase(), (a: string) => ` ${a} `]) {
          for (const creation of ['enabled', 'off'] as const) {
            const address = uniqueAddress('signup')
            const id = await insertUser(canonical, spelling(address))
            expect(await withTransaction(await signUp(address, { creation }), canonical)).toEqual(
              signInTo(id, spelling(address))
            )
            expect(await accountsLike(canonical, address)).toHaveLength(1)
          }
        }
      })

      it('a guest does not reach a member account through the key', async () => {
        const refused = { status: 'refused', reason: 'account_needs_attention' }
        const address = uniqueAddress('guest')
        const id = await insertUser(canonical, ` ${address} `)
        expect(
          await withTransaction(await signInFromTenant(address, { guest: true }), canonical)
        ).toEqual(refused)
        expect(
          await withTransaction(await signInFromTenant(address, { guest: false }), canonical)
        ).toEqual(signInTo(id, ` ${address} `))

        const raced = uniqueAddress('guest-race')
        const resolve = await signInFromTenant(raced, { guest: true })
        expect(
          await overtaken(
            canonical,
            db => insertUser(db, ` ${raced} `),
            () => withTransaction(resolve, canonical)
          )
        ).toEqual(refused)
      })

      it('both work for the runtime role', async () => {
        const address = uniqueAddress('runtime')
        const id = await insertUser(canonical, ` ${address.toUpperCase()}`)
        const resolve = await signUp(address)
        await undone(canonical, async db => {
          await db.query(`SET LOCAL ROLE ${RUNTIME}`)
          expect(await ensureInvitationUser(db, [], address, null)).toMatchObject({ id })
          expect(await resolve(db as unknown as DbTransactionClient)).toMatchObject({
            account: { userId: id },
          })
        })
      })

      it('the loser of a race gets the account of the winner', async () => {
        const invited = uniqueAddress('invited-race')
        let winner = ''
        const insertFirst = (spelled: string) => async (db: Db) => {
          winner = await insertUser(db, spelled)
        }
        expect(
          await overtaken(canonical, insertFirst(invited.toUpperCase()), () =>
            invite(canonical, invited)
          )
        ).toMatchObject({ id: winner, email: invited.toUpperCase() })

        const signedUp = uniqueAddress('signup-race')
        const resolve = await signUp(signedUp)
        const result = await overtaken(canonical, insertFirst(signedUp.toUpperCase()), () =>
          withTransaction(resolve, canonical)
        )
        expect(result).toEqual(signInTo(winner, signedUp.toUpperCase()))
      })

      it('an account that gives up the address meanwhile is not the answer', async () => {
        const address = uniqueAddress('moved')
        const id = await insertUser(canonical, address.toUpperCase())
        const user = await overtaken(
          canonical,
          db => db.query(`UPDATE users SET email = 'moved-' || email WHERE id = $1`, [id]),
          () => invite(canonical, address)
        )
        expect(user.id).not.toBe(id)
        expect(user.email).toBe(address)
      })

      it("a retired user's email still blocks the key", async () => {
        const address = uniqueAddress('retired')
        const id = await insertUser(canonical, address.toUpperCase())
        await canonical.query(`UPDATE users SET ${await retirementOf(canonical)} WHERE id = $1`, [
          id,
        ])
        await expect(insertUser(canonical, address)).rejects.toMatchObject({
          code: UNIQUE_VIOLATION,
          constraint: EMAIL_KEY,
        })
        expect(await invite(canonical, address)).toMatchObject({ id, lifecycle_state: 'retired' })
        expect(await withTransaction(await signUp(address), canonical)).toEqual({
          status: 'refused',
          reason: 'account_needs_attention',
        })
      })

      // The password trigger sees an INSERT before PostgreSQL finds the conflict,
      // and starts the count of failed sign-ins again.
      it('an invitation in other capitals does not end the lock after failed sign-ins', async () => {
        await undone(canonical, async db => {
          const address = uniqueAddress('locked')
          const id = await insertUser(db, address.toUpperCase())
          await db.query(`SELECT set_config('app.password_admission_protocol', 'v2', true)`)
          await db.query(
            `INSERT INTO password_identifier_state (identifier_key, user_id, failures, locked_until_ms)
             VALUES (encode(sha256(convert_to($1, 'UTF8')), 'hex'), $2, '{1,2}', 7)`,
            [address, id]
          )
          expect(await ensureInvitationUser(db, [], address, null)).toMatchObject({ id })
          const state = await db.query(
            `SELECT failures, locked_until_ms FROM password_identifier_state WHERE user_id = $1`,
            [id]
          )
          expect(state.rows).toEqual([{ failures: ['1', '2'], locked_until_ms: '7' }])
        })
      })
    })

    describe.each(LOOKALIKES)('with the rules, %s', (_name, letter, ascii) => {
      /** Stored and given, both ways round. */
      const bothWays = async (db: Db) => {
        const [other, plain] = await lookalikes(db, letter, ascii)
        return [
          [other, plain],
          [plain, other],
        ] as const
      }
      const failureOf = (work: Promise<unknown>) =>
        work.then(
          () => null,
          (reason: unknown) => reason
        )
      const links = async (db: Db) => (await db.query('SELECT user_id FROM user_oidc_links')).rows

      it('does not lead the lookup to the other mailbox', async () => {
        await undone(canonical, async db => {
          for (const [stored, given] of await bothWays(db)) {
            await db.query('SAVEPOINT direction')
            const id = await insertUser(db, stored)
            expect(await lockUserIdByBindingKey(db, given)).toBeUndefined()
            expect(await lockUserIdByBindingKey(db, ` ${stored} `)).toBe(id)
            await db.query('ROLLBACK TO SAVEPOINT direction')
          }
        })
      })

      it('makes an invitation fail, and nobody is named', async () => {
        for (const [stored, given] of await bothWays(canonical)) {
          const id = await insertUser(canonical, stored)
          const error = await failureOf(invite(canonical, given))
          expect(error).toEqual(new Error('Failed to resolve invitation user'))
          expect(inspect(error, { depth: null })).not.toMatch(new RegExp(`@example\\.test|${id}`))
          expect(await accountsLike(canonical, `${ascii}${stored.slice(1)}`)).toEqual([
            { id, email: stored },
          ])
          await canonical.query('DELETE FROM users WHERE id = $1', [id])
        }
      })

      it('makes an OIDC sign-up fail, and nobody is named', async () => {
        const [stored, given] = await lookalikes(canonical, letter, ascii)
        const id = await insertUser(canonical, stored)
        const before = await links(canonical)
        expect(await withTransaction(await signUp(given, { creation: 'off' }), canonical)).toEqual({
          status: 'refused',
          reason: 'no_account',
        })
        const error = await failureOf(withTransaction(await signUp(given), canonical))
        expect(error).toEqual(new Error('OIDC account row is missing after insert'))
        expect(inspect(error, { depth: null })).not.toMatch(new RegExp(`@example\\.test|${id}`))
        expect(await links(canonical)).toEqual(before)
        expect(await accountsLike(canonical, given)).toEqual([{ id, email: stored }])
      })

      // The owner of that mailbox would find an account that somebody else opened.
      it('opens no account with the address of the other mailbox', async () => {
        const [other, plain] = await lookalikes(canonical, letter, ascii)
        expect(await failureOf(invite(canonical, other))).toEqual(
          new Error('Failed to resolve invitation user')
        )
        expect(await withTransaction(await signUp(other), canonical)).toEqual(NO_USABLE_CLAIM)
        expect(await accountsLike(canonical, plain)).toEqual([])
        expect(await accountsLike(canonical, other.toLowerCase())).toEqual([])
        expect(await invite(canonical, plain)).toMatchObject({ email: plain })
      })
    })

    // Without the key two accounts can differ only in capitals or spaces, and
    // each address keeps its own account.
    describe('with the old accounts, as today', () => {
      // A returned cleanup: realPostgresAdminCleanup.guard.test.ts accepts only an
      // afterAll that ends the administrative pool.
      beforeAll(() => async () => {
        await legacy.query('DELETE FROM user_oidc_links')
        await legacy.query(`DELETE FROM users WHERE email ILIKE '%@example.test%'`)
      })

      it('an invitation finds the exact address, also next to one in capitals and one with spaces', async () => {
        const address = uniqueAddress('both')
        const inCapitals = await insertUser(legacy, address.toUpperCase())
        const spaced = await insertUser(legacy, ` ${address} `)
        const exact = await insertUser(legacy, address)
        expect(await invite(legacy, address)).toMatchObject({ id: exact, email: address })
        expect((await accountsLike(legacy, address)).map(({ id }) => id).sort()).toEqual(
          [inCapitals, spaced, exact].sort()
        )
      })

      it('an invitation creates the account when only another spelling exists', async () => {
        const address = uniqueAddress('other')
        const inCapitals = await insertUser(legacy, address.toUpperCase())
        const user = await invite(legacy, address)
        expect(user.id).not.toBe(inCapitals)
        expect(user.email).toBe(address)
      })

      it('an OIDC sign-up refuses to choose between two that differ by capitals', async () => {
        const address = uniqueAddress('signup-both')
        await insertUser(legacy, address)
        await insertUser(legacy, address.toUpperCase())
        expect(await withTransaction(await signUp(address), legacy)).toEqual({
          status: 'refused',
          reason: 'account_needs_attention',
        })
        expect(await accountsLike(legacy, address)).toHaveLength(2)
      })

      it('an OIDC sign-up does not take an address with spaces for its own', async () => {
        const address = uniqueAddress('signup-spaces')
        const spaced = await insertUser(legacy, ` ${address} `)
        expect(await withTransaction(await signUp(address, { creation: 'off' }), legacy)).toEqual({
          status: 'refused',
          reason: 'no_account',
        })
        const created = await withTransaction(await signUp(address), legacy)
        const exact = (await accountsLike(legacy, address)).find(({ email }) => email === address)!
        expect(exact.id).not.toBe(spaced)
        expect(created).toEqual(signInTo(exact.id, address, { account: true, link: true }))
        // Both are there now, and the next person of the address gets the exact one.
        await legacy.query('DELETE FROM user_oidc_links WHERE user_id = $1', [exact.id])
        expect(await withTransaction(await signUp(address), legacy)).toEqual(
          signInTo(exact.id, address)
        )
      })

      it('the loser of a race gets the exact address, not another spelling', async () => {
        let winner = ''
        const invited = uniqueAddress('invited-lost')
        await insertUser(legacy, invited.toUpperCase())
        const user = await overtaken(
          legacy,
          async db => {
            winner = await insertUser(db, invited)
          },
          () => invite(legacy, invited)
        )
        expect(user).toMatchObject({ id: winner, email: invited })

        const signedUp = uniqueAddress('signup-lost')
        await insertUser(legacy, ` ${signedUp} `)
        const resolve = await signUp(signedUp)
        const result = await overtaken(
          legacy,
          async db => {
            winner = await insertUser(db, signedUp)
          },
          () => withTransaction(resolve, legacy)
        )
        expect(result).toEqual(signInTo(winner, signedUp))
      })
    })

    it.each(LOOKALIKES)('with the old accounts, as today: %s', async (_name, letter, ascii) => {
      await undone(legacy, async db => {
        const sessionDb = db as unknown as DbTransactionClient
        const [other, plain] = await lookalikes(db, letter, ascii)
        const id = await insertUser(db, other)
        expect(await (await signUp(plain))(sessionDb)).toEqual(signInTo(id, other))
        expect(await (await signUp(other))(sessionDb)).toEqual(NO_USABLE_CLAIM)
        const invited = await ensureInvitationUser(db, [], plain, null)
        expect(invited).toMatchObject({ email: plain })
        expect(invited.id).not.toBe(id)
        expect(await ensureInvitationUser(db, [], other, null)).toMatchObject({
          email: other.toLowerCase(),
        })
      })
    })

    // DO NOTHING without a target also swallows a conflict on any other key.
    describe.each(['legacy', 'canonical'] as const)('a conflict on another key (%s)', mode => {
      const poolOf = () => (mode === 'legacy' ? legacy : canonical)

      it('fails, and never answers with somebody else', async () => {
        const address = uniqueAddress('other-key')
        const resolve = await signUp(address, { name: 'Taken Name' })
        for (const work of [
          (db: PoolClient) => ensureInvitationUser(db, [], address, 'Taken Name'),
          (db: PoolClient) => resolve(db as unknown as DbTransactionClient),
        ]) {
          await undone(poolOf(), async db => {
            await insertUser(db, uniqueAddress('holder'), 'Taken Name')
            // Another spelling of the address is no answer without the key.
            if (mode === 'legacy') await insertUser(db, ` ${address} `, 'Other Name')
            await db.query(
              `CREATE UNIQUE INDEX fixture_other_key ON users (name) WHERE name = 'Taken Name'`
            )
            await expect(work(db)).rejects.toThrow()
          })
        }
        expect(await accountsLike(poolOf(), address)).toEqual([])
      })
    })

    it.each([
      ['not unique', `CREATE INDEX ${EMAIL_KEY} ON users (lower(btrim(email)))`],
      [
        'not valid',
        `CREATE UNIQUE INDEX ${EMAIL_KEY} ON users (lower(btrim(email)))
          WHERE email IS NULL;
         UPDATE pg_index SET indisvalid = false WHERE indexrelid = '${EMAIL_KEY}'::regclass`,
      ],
    ])('an index of the name that is %s decides nothing', async (_name, index) => {
      const address = uniqueAddress('weak')
      await undone(legacy, async db => {
        await db.query(index)
        const others = [
          await insertUser(db, address.toUpperCase()),
          await insertUser(db, `${address} `),
        ]
        const user = await ensureInvitationUser(db, [], address, null)
        expect(others).not.toContain(user.id)
        expect(user.email).toBe(address)
      })
    })
  })
})
