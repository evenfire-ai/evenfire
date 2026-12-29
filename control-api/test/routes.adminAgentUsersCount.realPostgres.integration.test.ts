import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { initDb } from '../src/db.js'
import type { K8sGateway } from '../src/k8s.js'
import { createAdminRouter } from '../src/routes/admin/index.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

const testDb = vi.hoisted(() => ({ pool: undefined as import('pg').Pool | undefined }))

vi.mock('../src/db.js', async () => {
  const actual = await vi.importActual<typeof import('../src/db.js')>('../src/db.js')
  return {
    ...actual,
    pool: { query: (text: string, values?: unknown[]) => testDb.pool!.query(text, values) },
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

describeRealPostgres('GET /admin/agents/:agentName/users count on real PostgreSQL', () => {
  const database = `agent_users_count_${randomBytes(6).toString('hex')}`
  let adminPool: Pool
  let testPool: Pool

  beforeAll(async () => {
    const url = new URL(adminUrl!)
    url.pathname = `/${database}`
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    testPool = new Pool({ connectionString: url.toString() })
    testDb.pool = testPool
    await initDb({ connect: () => testPool.connect() })
  }, 60_000)

  afterAll(async () => {
    try {
      await endPoolAndWaitForClients(testPool)
      if (!adminPool) return
      await waitForDatabaseConnectionsToClose(adminPool, database)
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
    } finally {
      await adminPool?.end()
    }
  })

  async function seedUser(): Promise<string> {
    const id = randomUUID()
    await testPool.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, 'member')`, [
      id,
      `${id}@example.test`,
    ])
    return id
  }

  async function retireUser(userId: string, retiredBy: string): Promise<void> {
    const operation = await testPool.query<{ id: string }>(
      `INSERT INTO desktop_user_retirement_operations(
         actor_type, actor_desktop_user_id, target_user_id, idempotency_key_hash,
         request_fingerprint, reason
       ) VALUES ('platform_user', $1, $2, repeat('a', 64), repeat('b', 64), 'left the company')
       RETURNING id`,
      [retiredBy, userId]
    )
    await testPool.query(
      `UPDATE users
          SET lifecycle_state = 'retired', retired_at = now(),
              retirement_reason = 'left the company', retired_by_type = 'platform_user',
              retired_by_desktop_user_id = $2, retirement_operation_id = $3
        WHERE id = $1`,
      [userId, retiredBy, operation.rows[0]!.id]
    )
  }

  async function readAgentUsers() {
    const app = express()
    app.use(createAdminRouter({} as K8sGateway))
    const response = await request(app).get('/admin/agents/agent-a/users').expect(200)
    return response.body as { items: Array<{ id: string }>; activeMembersWithoutAgent: number }
  }

  it('counts the active members without a direct grant, whatever their teams hold', async () => {
    const holder = await seedUser()
    const teamHolder = await seedUser()
    const otherAgentHolder = await seedUser()
    const leaver = await seedUser()
    const teamId = randomUUID()
    await testPool.query(`INSERT INTO teams (id, name) VALUES ($1, 'team')`, [teamId])
    await testPool.query(
      `INSERT INTO team_members (team_id, user_id, role) VALUES ($1, $2, 'member')`,
      [teamId, teamHolder]
    )
    await testPool.query(`INSERT INTO team_agents (team_id, agent_name) VALUES ($1, 'agent-a')`, [
      teamId,
    ])
    await testPool.query(
      `INSERT INTO user_agents (user_id, agent_name) VALUES ($1, 'agent-a'), ($2, 'agent-b')`,
      [holder, otherAgentHolder]
    )

    const before = await readAgentUsers()
    expect(before.items.map(item => item.id)).toEqual([holder])
    // The team member, the holder of another agent and the member about to leave.
    expect(before.activeMembersWithoutAgent).toBe(3)

    await retireUser(leaver, holder)
    expect((await readAgentUsers()).activeMembersWithoutAgent).toBe(2)
  })
})
