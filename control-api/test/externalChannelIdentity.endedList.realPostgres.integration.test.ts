import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { type DbClient, initDb } from '../src/db.js'
import type { K8sGateway } from '../src/k8s.js'
import { createAdminUsersRouter } from '../src/routes/admin/users.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'

// The ended External channel links on the administrator's page of a member, on
// real PostgreSQL through the admin route.

const testState = vi.hoisted(() => ({ databasePool: null as unknown }))

vi.mock('../src/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/db.js')>()
  const testPool = new Proxy(
    {},
    {
      get(_target, property) {
        const target = testState.databasePool
        if (!target || typeof target !== 'object') {
          throw new Error('realpg_test_database_pool_not_bound')
        }
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }
  )
  return {
    ...actual,
    pool: testPool,
    corePool: testPool,
    rateLimitPool: testPool,
    withTransaction: <T>(work: (db: DbClient) => Promise<T>) =>
      actual.withTransaction(work, testPool as unknown as Pool),
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

const ACTIVE_WORKSPACE = 'T0ACTIVE1'
const ENDED_WORKSPACE = 'T0ENDED1'
const ENDED_TENANT = '7d0c1f52-0000-4000-8000-00000000e0ed'
const ENDED_OBJECT_IDS = [
  '7d0c1f52-0000-4000-8000-00000000acc1',
  '7d0c1f52-0000-4000-8000-00000000acc2',
] as const

type DisableReason = 'user_unlink' | 'admin_removal' | 'retire' | 'email_revalidation'

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

describeRealPostgres('Ended External channel links of a member (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `eciended_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    testState.databasePool = pool
    await initDb({ connect: () => pool.connect() })
  })

  afterAll(async () => {
    try {
      if (pool) await endPoolAndWaitForClients(pool)
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    await pool.query(`TRUNCATE external_channel_identities, users CASCADE`)
  })

  async function insertUser(email: string): Promise<string> {
    const id = randomUUID()
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'ended list fixture')`, [
      id,
      email,
    ])
    return id
  }

  async function insertIdentity(params: {
    userId: string
    medium: 'slack' | 'teams'
    scope: string
    account: string
    ended?: { reason: DisableReason; at: string }
  }): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin, created_at,
          disabled_at, disabled_reason)
       VALUES ($1, $2, $3, $4, 'email', '2026-11-01T00:00:00Z', $5, $6)
       RETURNING id`,
      [
        params.userId,
        params.medium,
        params.scope,
        params.account,
        params.ended?.at ?? null,
        params.ended?.reason ?? null,
      ]
    )
    return rows[0]!.id
  }

  function memberPage(userId: string) {
    const app = express()
    app.use(createAdminUsersRouter({} as K8sGateway))
    return request(app).get(`/admin/users/${userId}/workflow-approval-mediums`).expect(200)
  }

  it('the admin member page lists ended links with their reason', async () => {
    const ana = await insertUser('ana@example.test')
    const bob = await insertUser('bob@example.test')
    const active = await insertIdentity({
      userId: ana,
      medium: 'slack',
      scope: ACTIVE_WORKSPACE,
      account: 'U0ACTIVE1',
    })
    // Written in an order that is neither the expected one nor its reverse.
    const unlinked = await insertIdentity({
      userId: ana,
      medium: 'slack',
      scope: ENDED_WORKSPACE,
      account: 'U0ENDED1',
      ended: { reason: 'user_unlink', at: '2026-12-02T10:00:00.000Z' },
    })
    const revalidated = await insertIdentity({
      userId: ana,
      medium: 'teams',
      scope: ENDED_TENANT,
      account: ENDED_OBJECT_IDS[0],
      ended: { reason: 'email_revalidation', at: '2026-12-04T10:00:00.123Z' },
    })
    const retired = await insertIdentity({
      userId: ana,
      medium: 'teams',
      scope: ENDED_TENANT,
      account: ENDED_OBJECT_IDS[1],
      ended: { reason: 'retire', at: '2026-12-01T10:00:00.000Z' },
    })
    const removed = await insertIdentity({
      userId: ana,
      medium: 'slack',
      scope: ENDED_WORKSPACE,
      account: 'U0ENDED2',
      ended: { reason: 'admin_removal', at: '2026-12-03T10:00:00.000Z' },
    })
    const bobs = await insertIdentity({
      userId: bob,
      medium: 'slack',
      scope: ENDED_WORKSPACE,
      account: 'U0ENDED3',
      ended: { reason: 'admin_removal', at: '2026-12-05T10:00:00.000Z' },
    })

    const page = await memberPage(ana)

    expect(page.body).toEqual({
      items: [],
      identities: [
        {
          id: active,
          medium: 'slack',
          providerWorkspaceId: ACTIVE_WORKSPACE,
          createdAt: '2026-11-01T00:00:00.000Z',
        },
      ],
      endedIdentities: [
        {
          id: revalidated,
          medium: 'teams',
          reason: 'email_revalidation',
          endedAt: '2026-12-04T10:00:00.123Z',
        },
        {
          id: removed,
          medium: 'slack',
          reason: 'admin_removal',
          endedAt: '2026-12-03T10:00:00.000Z',
        },
        {
          id: unlinked,
          medium: 'slack',
          reason: 'user_unlink',
          endedAt: '2026-12-02T10:00:00.000Z',
        },
        { id: retired, medium: 'teams', reason: 'retire', endedAt: '2026-12-01T10:00:00.000Z' },
      ],
    })
    for (const absent of [
      ENDED_WORKSPACE,
      ENDED_TENANT,
      'U0ENDED',
      ...ENDED_OBJECT_IDS,
      'example.test',
      bobs,
    ]) {
      expect(page.text).not.toContain(absent)
    }

    // The other member's page holds that member's own ended link and no other.
    const other = await memberPage(bob)
    expect(other.body).toEqual({
      items: [],
      identities: [],
      endedIdentities: [
        {
          id: bobs,
          medium: 'slack',
          reason: 'admin_removal',
          endedAt: '2026-12-05T10:00:00.000Z',
        },
      ],
    })
  })

  it('the admin member page lists the 100 links that ended last', async () => {
    const ana = await insertUser('ana@example.test')
    await pool.query(
      `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin, disabled_at,
          disabled_reason)
       SELECT $1, 'slack', $2, 'U0ENDED' || n, 'code',
              '2026-12-01T00:00:00Z'::timestamptz + n * interval '1 minute', 'user_unlink'
         FROM generate_series(1, 101) AS n`,
      [ana, ENDED_WORKSPACE]
    )

    const page = await memberPage(ana)

    const endedAt = page.body.endedIdentities.map((entry: { endedAt: string }) => entry.endedAt)
    const minutesFromNewest = Array.from({ length: 100 }, (_, index) => 101 - index)
    expect(endedAt).toEqual(
      minutesFromNewest.map(minute => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString())
    )
  })
})
