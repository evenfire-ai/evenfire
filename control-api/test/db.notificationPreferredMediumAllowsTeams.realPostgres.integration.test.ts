import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { initDb } from '../src/db.js'
import {
  NOTIFICATION_PREFERRED_MEDIUM_ALLOWS_TEAMS_MIGRATION,
  applyNotificationPreferredMediumAllowsTeams,
} from '../src/migrations/notificationPreferredMediumAllowsTeams.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.js'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip
const CONSTRAINT_NAME = 'user_notification_preferences_preferred_medium_check'

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function quoteIdent(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

describeRealPostgres('0162 notification preferred medium allows teams on real PostgreSQL', () => {
  const database = `preferred_medium_teams_${randomBytes(6).toString('hex')}`
  let adminPool: Pool | undefined
  let pool: Pool | undefined
  // Set by the first test: the CHECK query found the head constraint, so a
  // later zero-row answer of the same query means the constraint is gone.
  let checksFoundOnFreshDatabase: number | undefined

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE ${quoteIdent(database)}`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
    await initDb({ connect: () => pool!.connect() })
  }, 120_000)

  afterAll(async () => {
    try {
      await endPoolAndWaitForClients(pool)
      if (!adminPool) return
      await waitForDatabaseConnectionsToClose(adminPool, database)
      await adminPool.query(`DROP DATABASE IF EXISTS ${quoteIdent(database)}`)
    } finally {
      await adminPool?.end()
    }
  })

  async function seedUser(): Promise<string> {
    const id = randomUUID()
    await pool!.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [id, `${id}@fixture.test`])
    return id
  }

  async function insertPreference(userId: string, medium: string | null): Promise<void> {
    await pool!.query(
      `INSERT INTO user_notification_preferences (user_id, preferred_medium) VALUES ($1::uuid, $2)`,
      [userId, medium]
    )
  }

  async function preferredMediumChecks(): Promise<Array<{ name: string; definition: string }>> {
    const result = await pool!.query<{ name: string; definition: string }>(
      `SELECT c.conname AS name, pg_get_constraintdef(c.oid) AS definition
         FROM pg_constraint c
         JOIN pg_attribute a
           ON a.attrelid = c.conrelid
          AND a.attnum = ANY (c.conkey)
        WHERE c.conrelid = 'user_notification_preferences'::regclass
          AND c.contype = 'c'
          AND a.attname = 'preferred_medium'`
    )
    return result.rows
  }

  async function sqlStateOf(promise: Promise<unknown>): Promise<string | undefined> {
    return promise.then(
      () => undefined,
      (error: unknown) => (error as { code?: string }).code
    )
  }

  it('a fresh database accepts teams and records 0162', async () => {
    const checks = await preferredMediumChecks()
    expect(checks).toHaveLength(1)
    expect(checks[0]!.name).toBe(CONSTRAINT_NAME)
    expect(checks[0]!.definition).toContain('teams')
    checksFoundOnFreshDatabase = checks.length

    const receipt = await pool!.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM schema_migrations WHERE version = $1`,
      [NOTIFICATION_PREFERRED_MEDIUM_ALLOWS_TEAMS_MIGRATION]
    )
    expect(receipt.rows).toEqual([{ count: '1' }])
  })

  it('0162 widens the dev constraint and keeps every stored row', async () => {
    // The constraint every database had before 0162 (db.ts, 0001 and 0036).
    await pool!.query(`
      ALTER TABLE user_notification_preferences
        DROP CONSTRAINT ${CONSTRAINT_NAME},
        ADD CONSTRAINT ${CONSTRAINT_NAME}
          CHECK (preferred_medium IS NULL OR preferred_medium IN ('telegram', 'slack'))
    `)
    const devChecks = await preferredMediumChecks()
    expect(devChecks).toHaveLength(1)
    expect(devChecks[0]!.definition).not.toContain('teams')

    const telegramUser = await seedUser()
    const slackUser = await seedUser()
    const noMediumUser = await seedUser()
    await insertPreference(telegramUser, 'telegram')
    await insertPreference(slackUser, 'slack')
    await insertPreference(noMediumUser, null)
    const users = [telegramUser, slackUser, noMediumUser]
    await pool!.query(
      `UPDATE user_notification_preferences
          SET updated_at = TIMESTAMPTZ '2026-01-02 03:04:05+00'
        WHERE user_id = ANY($1::uuid[])`,
      [users]
    )
    const readRows = async () =>
      (
        await pool!.query<{ row: string }>(
          `SELECT row_to_json(p)::text AS row
             FROM user_notification_preferences p
            WHERE user_id = ANY($1::uuid[])
            ORDER BY user_id`,
          [users]
        )
      ).rows.map(({ row }) => row)
    const before = await readRows()
    expect(before).toHaveLength(3)

    await applyNotificationPreferredMediumAllowsTeams(pool!)

    expect(await readRows()).toEqual(before)
    const widened = await preferredMediumChecks()
    expect(widened).toHaveLength(1)
    expect(widened[0]!.name).toBe(CONSTRAINT_NAME)
    expect(widened[0]!.definition).toContain('teams')

    const teamsUser = await seedUser()
    await insertPreference(teamsUser, 'teams')
    const teamsRow = await pool!.query<{ preferred_medium: string | null }>(
      `SELECT preferred_medium FROM user_notification_preferences WHERE user_id = $1`,
      [teamsUser]
    )
    expect(teamsRow.rows).toEqual([{ preferred_medium: 'teams' }])

    const discordUser = await seedUser()
    expect(await sqlStateOf(insertPreference(discordUser, 'discord'))).toBe('23514')
  })

  it('0162 fails loud when the constraint is missing', async () => {
    expect(checksFoundOnFreshDatabase).toBe(1)
    await pool!.query(
      `ALTER TABLE user_notification_preferences DROP CONSTRAINT ${CONSTRAINT_NAME}`
    )
    try {
      expect(await sqlStateOf(applyNotificationPreferredMediumAllowsTeams(pool!))).toBe('42704')
      expect(await preferredMediumChecks()).toEqual([])
    } finally {
      await pool!.query(`
        ALTER TABLE user_notification_preferences
          ADD CONSTRAINT ${CONSTRAINT_NAME}
            CHECK (preferred_medium IS NULL OR preferred_medium IN ('telegram', 'slack', 'teams'))
      `)
    }
  })
})
