import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { type DbTransactionClient, type DbTransactionOptions, initDb } from '../src/db.js'
import { disableVerifiedMediumAccount } from '../src/services/workflowApprovalMediumIdentityService.js'
import { disableVerifiedMediumAccountWithTelegramAssociations } from '../src/services/workflowApprovalMediumTelegramTargetAssociationService.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.js'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

// The two disconnect writers take no db argument: the admin writer runs in
// withTransaction and the user writer on the module pool. Both are routed to
// the scratch database; every other db export stays real.

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const scratchDatabase = vi.hoisted(() => ({ pool: undefined as Pool | undefined }))

vi.mock('../src/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/db.js')>()
  const pool = {
    query: (text: string, values?: unknown[]) => scratchDatabase.pool!.query(text, values),
  }
  const withTransaction = <T>(
    work: (db: DbTransactionClient) => Promise<T>,
    _txPool?: Pool,
    options: DbTransactionOptions = {}
  ): Promise<T> => {
    return actual.withTransaction(work, scratchDatabase.pool!, options)
  }
  return { ...actual, pool, withTransaction }
})

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function quoteIdent(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

describeRealPostgres('preferred account disconnect on real PostgreSQL', () => {
  const database = `preference_disconnect_${randomBytes(6).toString('hex')}`
  let adminPool: Pool | undefined
  let pool: Pool | undefined
  let gatewayTouched = 0

  // Accounts have no provider channel, so no association removal runs; a
  // reached removal would read the gateway and fail the test.
  const gateway = new Proxy(
    {},
    {
      get(_target, property) {
        gatewayTouched += 1
        throw new Error(`gateway.${String(property)} must not be read`)
      },
    }
  ) as never

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE ${quoteIdent(database)}`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
    scratchDatabase.pool = pool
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

  async function seedAccount(userId: string): Promise<string> {
    const result = await pool!.query<{ id: string }>(
      `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_channel_id, communication_channel_ref, verified_at)
       VALUES ($1::uuid, 'telegram', $2, NULL, 'fixture-namespace/fixture-channel', NOW())
       RETURNING id`,
      [userId, `provider-${randomUUID()}`]
    )
    return result.rows[0]!.id
  }

  async function setPreferences(
    userId: string,
    medium: 'telegram' | 'slack',
    accountId: string | null
  ): Promise<void> {
    await pool!.query(
      `INSERT INTO user_notification_preferences
         (user_id, preferred_medium, preferred_account_id, channel_fallback_enabled, updated_at)
       VALUES ($1::uuid, $2, $3::uuid, false, TIMESTAMPTZ '2026-01-02 03:04:05+00')`,
      [userId, medium, accountId]
    )
  }

  async function readPreferences(userId: string) {
    const result = await pool!.query(
      `SELECT preferred_medium, preferred_account_id, channel_fallback_enabled, updated_at
         FROM user_notification_preferences
        WHERE user_id = $1`,
      [userId]
    )
    return result.rows[0]
  }

  async function disabledAt(accountId: string): Promise<Date | null> {
    const result = await pool!.query<{ disabled_at: Date | null }>(
      `SELECT disabled_at FROM workflow_approval_medium_accounts WHERE id = $1`,
      [accountId]
    )
    return result.rows[0]!.disabled_at
  }

  it('disconnecting the preferred account clears the preferred account and medium; other rows are untouched', async () => {
    // R92 / R95: admin writer on the preferred account; the medium was
    // written separately before the disconnect.
    const u1 = await seedUser()
    const p1 = await seedAccount(u1)
    await setPreferences(u1, 'telegram', p1)
    await expect(disableVerifiedMediumAccount({ userId: u1, accountId: p1 })).resolves.toBe(true)
    expect(await disabledAt(p1)).not.toBeNull()
    expect(await readPreferences(u1)).toMatchObject({
      preferred_medium: null,
      preferred_account_id: null,
    })

    // R93: user writer on the preferred account.
    const u2 = await seedUser()
    const p2 = await seedAccount(u2)
    await setPreferences(u2, 'telegram', p2)
    await expect(
      disableVerifiedMediumAccountWithTelegramAssociations({ gateway, userId: u2, accountId: p2 })
    ).resolves.toBe(true)
    expect(await disabledAt(p2)).not.toBeNull()
    expect(await readPreferences(u2)).toMatchObject({
      preferred_medium: null,
      preferred_account_id: null,
    })

    // R94: each writer disconnects an account that is not the preferred one.
    const u3 = await seedUser()
    const u3Preferred = await seedAccount(u3)
    const u3Other = await seedAccount(u3)
    await setPreferences(u3, 'telegram', u3Preferred)
    const u4 = await seedUser()
    const u4Account = await seedAccount(u4)
    await setPreferences(u4, 'telegram', null)
    const recordedU3 = await readPreferences(u3)
    const recordedU4 = await readPreferences(u4)

    await expect(disableVerifiedMediumAccount({ userId: u3, accountId: u3Other })).resolves.toBe(
      true
    )
    await expect(
      disableVerifiedMediumAccountWithTelegramAssociations({
        gateway,
        userId: u4,
        accountId: u4Account,
      })
    ).resolves.toBe(true)
    expect(await disabledAt(u3Other)).not.toBeNull()
    expect(await disabledAt(u4Account)).not.toBeNull()
    expect(await readPreferences(u3)).toEqual(recordedU3)
    expect(await readPreferences(u4)).toEqual(recordedU4)

    // Same scope check with the writers swapped.
    const u5 = await seedUser()
    const u5Preferred = await seedAccount(u5)
    const u5Other = await seedAccount(u5)
    await setPreferences(u5, 'telegram', u5Preferred)
    const u6 = await seedUser()
    const u6Account = await seedAccount(u6)
    await setPreferences(u6, 'telegram', null)
    const recordedU5 = await readPreferences(u5)
    const recordedU6 = await readPreferences(u6)
    await expect(
      disableVerifiedMediumAccountWithTelegramAssociations({
        gateway,
        userId: u5,
        accountId: u5Other,
      })
    ).resolves.toBe(true)
    await expect(disableVerifiedMediumAccount({ userId: u6, accountId: u6Account })).resolves.toBe(
      true
    )
    expect(await readPreferences(u5)).toEqual(recordedU5)
    expect(await readPreferences(u6)).toEqual(recordedU6)

    expect(gatewayTouched).toBe(0)
  })
})
