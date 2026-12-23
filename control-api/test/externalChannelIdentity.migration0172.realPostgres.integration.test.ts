import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import { initDb } from '../src/db.js'
import { applyExternalChannelRefusedMessages } from '../src/migrations/externalChannelRefusedMessages.js'
import {
  type RefusedMessagesDatabase,
  openRefusedMessagesDatabase,
} from './helpers/refusedMessagesDatabase.js'
import './realPostgres.requirement.ts'

vi.mock('../src/db.js', async importOriginal =>
  (await import('./helpers/refusedMessagesDatabase.js')).onRefusedMessagesDatabase(
    await importOriginal()
  )
)

const TABLE = 'external_channel_refused_messages'
const PERMISSION_DENIED = '42501'
const CHECK_VIOLATION = '23514'
const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL

describe.skipIf(!adminUrl)('migration 0172 refused messages schema (real PostgreSQL)', () => {
  const databaseName = `refused_${randomBytes(6).toString('hex')}`
  let adminPool: Pool
  let database: RefusedMessagesDatabase

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${databaseName}"`)
    database = await openRefusedMessagesDatabase(adminUrl!, databaseName, initDb)
  })
  beforeEach(async () => {
    await database.reset()
  })
  afterAll(async () => {
    try {
      await database?.close()
      await adminPool.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`)
    } finally {
      await adminPool?.end()
    }
  })

  /** One statement as a role: the SQLSTATE that refused it, or null. */
  async function refusedAs(role: string, statement: string, values?: unknown[]) {
    const client = await database.pool.connect()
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

  const insert = (values: Partial<Record<'medium' | 'reason' | 'text', string>> = {}) =>
    [
      `INSERT INTO ${TABLE}
         (channel_uid, medium, conversation_id, message_id, provider_scope_id,
          provider_account_id, reason, message_text)
       VALUES ('uid-1', $1, 'C0FIXTURE', gen_random_uuid()::text, 'T0FIXTURE', 'U0FIXTURE', $2, $3)`,
      [
        values.medium ?? 'slack',
        values.reason ?? 'medium_account_not_found',
        values.text ?? 'Hello',
      ],
    ] as const

  it('control_api_runtime reads, writes and deletes rows, and nothing else', async () => {
    const role = 'control_api_runtime'
    const [statement, values] = insert()
    expect(await refusedAs(role, statement, [...values])).toBeNull()
    expect(await database.rows()).toHaveLength(1)
    expect(await refusedAs(role, `SELECT * FROM ${TABLE}`)).toBeNull()
    expect(await refusedAs(role, `TRUNCATE ${TABLE}`)).toBe(PERMISSION_DENIED)
    expect(await refusedAs(role, `DELETE FROM ${TABLE}`)).toBeNull()
    expect(await database.rows()).toEqual([])
  })

  it.each(['workflow_recipes_runtime', 'trace_maintenance_runtime'])(
    '%s has no access',
    async role => {
      const [statement, values] = insert()
      expect(await refusedAs('control_api_runtime', statement, [...values])).toBeNull()
      expect(await refusedAs(role, statement, [...values])).toBe(PERMISSION_DENIED)
      for (const refused of [
        `SELECT message_text FROM ${TABLE}`,
        `UPDATE ${TABLE} SET message_text = ''`,
        `DELETE FROM ${TABLE}`,
        `TRUNCATE ${TABLE}`,
      ]) {
        expect(await refusedAs(role, refused), refused).toBe(PERMISSION_DENIED)
      }
      expect(await database.rows()).toHaveLength(1)
    }
  )

  it('a run takes back every privilege that something else granted', async () => {
    const roles = ['workflow_recipes_runtime', 'trace_maintenance_runtime', 'control_api_runtime']
    await database.pool.query(`GRANT ALL ON ${TABLE} TO PUBLIC, ${roles.join(', ')}`)
    for (const role of roles) expect(await refusedAs(role, `TRUNCATE ${TABLE}`), role).toBeNull()

    await applyExternalChannelRefusedMessages(database.pool)

    for (const role of roles) {
      expect(await refusedAs(role, `TRUNCATE ${TABLE}`), role).toBe(PERMISSION_DENIED)
    }
    expect(await refusedAs(roles[0]!, `SELECT * FROM ${TABLE}`)).toBe(PERMISSION_DENIED)
    expect(await refusedAs(roles[1]!, `SELECT * FROM ${TABLE}`)).toBe(PERMISSION_DENIED)
    expect(await refusedAs(roles[2]!, `SELECT * FROM ${TABLE}`)).toBeNull()
  })

  it.each([
    ['a text of 301 characters', { text: 'a'.repeat(301) }],
    ['another provider', { medium: 'email' }],
    ['a reason that is not a code', { reason: 'Not A Code' }],
    ['an empty reason', { reason: '' }],
  ])('refuses %s', async (_name, invalid) => {
    const [statement, values] = insert({ text: 'a'.repeat(300) })
    expect(await refusedAs('control_api_runtime', statement, [...values])).toBeNull()
    const [refused, refusedValues] = insert(invalid)
    expect(await refusedAs('control_api_runtime', refused, [...refusedValues])).toBe(
      CHECK_VIOLATION
    )
    expect(await database.rows()).toHaveLength(1)
  })

  it('a second run changes nothing', async () => {
    const schema = async () =>
      (
        await database.pool.query(
          `SELECT c.relname, c.relacl::text AS acl,
                  (SELECT array_agg(pg_get_constraintdef(oid) ORDER BY conname)
                     FROM pg_constraint WHERE conrelid = c.oid) AS constraints,
                  (SELECT array_agg(pg_get_indexdef(indexrelid) ORDER BY indexrelid)
                     FROM pg_index WHERE indrelid = c.oid) AS indexes
             FROM pg_class c WHERE c.relname = $1`,
          [TABLE]
        )
      ).rows
    const [statement, values] = insert()
    expect(await refusedAs('control_api_runtime', statement, [...values])).toBeNull()
    const before = await schema()
    expect(before).toHaveLength(1)

    await applyExternalChannelRefusedMessages(database.pool)

    expect(await schema()).toEqual(before)
    expect(await database.rows()).toHaveLength(1)
  })
})
