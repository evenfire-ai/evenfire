import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import { initDb, withTransaction } from '../src/db.js'
import { type AgentGrantSubjects, grantAgentAdditively } from '../src/services/directory/index.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

type GrantTable = 'user_agents' | 'team_agents' | 'user_contexts' | 'team_contexts'

const COLUMNS: Record<GrantTable, { subject: string; item: string }> = {
  user_agents: { subject: 'user_id', item: 'agent_name' },
  team_agents: { subject: 'team_id', item: 'agent_name' },
  user_contexts: { subject: 'user_id', item: 'context_id' },
  team_contexts: { subject: 'team_id', item: 'context_id' },
}

describeRealPostgres('grantAgentAdditively on real PostgreSQL', () => {
  const database = `agent_grant_additive_${randomBytes(6).toString('hex')}`
  const operatorSub = randomUUID()
  let adminPool: Pool
  let testPool: Pool
  // Each test grants its own agent and Context, so rows of other tests never count.
  let agentName: string
  let contextRef: string

  beforeAll(async () => {
    const url = new URL(adminUrl!)
    url.pathname = `/${database}`
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    testPool = new Pool({ connectionString: url.toString() })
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

  beforeEach(() => {
    const suffix = randomBytes(4).toString('hex')
    agentName = `agent-${suffix}`
    contextRef = `context-${suffix}`
  })

  /** Fresh ids in uuid order, which is the text order of lower-case uuids. */
  function sortedIds(count: number): string[] {
    return Array.from({ length: count }, () => randomUUID()).sort()
  }

  async function seedUsers(ids: string[]): Promise<void> {
    for (const id of ids) {
      await testPool.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, 'member')`, [
        id,
        `${id}@example.test`,
      ])
    }
  }

  async function seedTeams(ids: string[]): Promise<void> {
    for (const id of ids) {
      await testPool.query(`INSERT INTO teams (id, name) VALUES ($1, $2)`, [id, `team-${id}`])
    }
  }

  async function seedGrant(table: GrantTable, subjectId: string, item: string): Promise<void> {
    await testPool.query(
      `INSERT INTO ${table}(${COLUMNS[table].subject}, ${COLUMNS[table].item}, created_at)
       VALUES ($1, $2, '2020-01-01T00:00:00Z')`,
      [subjectId, item]
    )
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

  async function activeUserIds(): Promise<string[]> {
    const result = await testPool.query<{ id: string }>(
      `SELECT id::text AS id FROM users WHERE lifecycle_state = 'active' ORDER BY id`
    )
    return result.rows.map(row => row.id)
  }

  async function holders(table: GrantTable): Promise<string[]> {
    const item = COLUMNS[table].item === 'agent_name' ? agentName : contextRef
    const result = await testPool.query<{ id: string }>(
      `SELECT ${COLUMNS[table].subject}::text AS id
         FROM ${table} WHERE ${COLUMNS[table].item} = $1 ORDER BY 1`,
      [item]
    )
    return result.rows.map(row => row.id)
  }

  /**
   * The grant events of this test's agent and Context, in the order the grant listed them. The
   * event store sorts each batch by its text ids, so the order is the index of the source id.
   */
  async function events(): Promise<string[]> {
    const result = await testPool.query<{ target_ref: string; subject: string }>(
      `SELECT target_ref,
              CASE WHEN target_user_id IS NULL THEN 'team:' || team_id
                   ELSE 'user:' || target_user_id::text END AS subject
         FROM administrative_events
        WHERE target_ref = ANY($1) AND action = 'permission_grant'
          AND operator_sub = $2 AND operator_user_id::text = $2
     ORDER BY min(ingest_sequence) OVER (PARTITION BY operation_id),
              substring(source_event_id FROM '[0-9]+$')::int`,
      [[`agent:${agentName}`, `context:${contextRef}`], operatorSub]
    )
    return result.rows.map(row => `${row.target_ref} ${row.subject}`)
  }

  /** The events of this test's agent and Context whose payload has the key `detail_ref`. */
  async function eventsWithDetail(): Promise<string[]> {
    const result = await testPool.query<{ target_ref: string }>(
      `SELECT target_ref
         FROM administrative_events
        WHERE target_ref = ANY($1) AND payload_metadata ? 'detail_ref'`,
      [[`agent:${agentName}`, `context:${contextRef}`]]
    )
    return result.rows.map(row => row.target_ref)
  }

  const agentEvent = (subject: string) => `agent:${agentName} ${subject}`
  const contextEvent = (subject: string) => `context:${contextRef} ${subject}`

  function grant(subjects: AgentGrantSubjects, context: string | null = contextRef) {
    return withTransaction(
      db =>
        grantAgentAdditively({
          db,
          agentName,
          contextRef: context,
          subjects,
          operatorSub,
          detailRef: null,
        }),
      testPool
    )
  }

  it('gives every active user the agent and its Context, with one event per row, and a retired user nothing', async () => {
    const [retired, retirer, ...others] = sortedIds(120)
    await seedUsers([retired!, retirer!, ...others])
    await retireUser(retired!, retirer!)
    const active = await activeUserIds()
    expect(active).toEqual(expect.arrayContaining([retirer, ...others]))
    expect(active).not.toContain(retired)

    await expect(grant({ kind: 'every_active_user' })).resolves.toEqual({
      usersGranted: active.length,
      teamsGranted: 0,
    })

    expect(await holders('user_agents')).toEqual(active)
    expect(await holders('user_contexts')).toEqual(active)
    expect(await events()).toEqual([
      ...active.map(id => agentEvent(`user:${id}`)),
      ...active.map(id => contextEvent(`user:${id}`)),
    ])
  })

  it('gives only the listed users and teams the agent and its Context, agents before Contexts, users before teams, in id order', async () => {
    const [u1, u2, unlisted] = sortedIds(3) as [string, string, string]
    const [t1, t2, unlistedTeam] = sortedIds(3) as [string, string, string]
    await seedUsers([u1, u2, unlisted])
    await seedTeams([t1, t2, unlistedTeam])

    await expect(grant({ kind: 'listed', userIds: [u2, u1], teamIds: [t2, t1] })).resolves.toEqual({
      usersGranted: 2,
      teamsGranted: 2,
    })

    expect(await holders('user_agents')).toEqual([u1, u2])
    expect(await holders('user_contexts')).toEqual([u1, u2])
    expect(await holders('team_agents')).toEqual([t1, t2])
    expect(await holders('team_contexts')).toEqual([t1, t2])
    expect(await events()).toEqual([
      agentEvent(`user:${u1}`),
      agentEvent(`user:${u2}`),
      agentEvent(`team:${t1}`),
      agentEvent(`team:${t2}`),
      contextEvent(`user:${u1}`),
      contextEvent(`user:${u2}`),
      contextEvent(`team:${t1}`),
      contextEvent(`team:${t2}`),
    ])
    // The caller gave no detail, so no event has the field.
    expect(await eventsWithDetail()).toEqual([])
  })

  it('gives the missing Context to a user and a team that already hold the agent, and leaves their agent rows as they were', async () => {
    const [userId] = sortedIds(1) as [string]
    const [teamId] = sortedIds(1) as [string]
    await seedUsers([userId])
    await seedTeams([teamId])
    await seedGrant('user_agents', userId, agentName)
    await seedGrant('team_agents', teamId, agentName)

    await expect(grant({ kind: 'listed', userIds: [userId], teamIds: [teamId] })).resolves.toEqual({
      usersGranted: 0,
      teamsGranted: 0,
    })

    expect(await holders('user_contexts')).toEqual([userId])
    expect(await holders('team_contexts')).toEqual([teamId])
    expect(await events()).toEqual([contextEvent(`user:${userId}`), contextEvent(`team:${teamId}`)])
    const kept = await testPool.query<{ created_at: Date }>(
      `SELECT created_at FROM user_agents WHERE agent_name = $1
       UNION ALL SELECT created_at FROM team_agents WHERE agent_name = $1`,
      [agentName]
    )
    expect(kept.rows.map(row => row.created_at.toISOString())).toEqual([
      '2020-01-01T00:00:00.000Z',
      '2020-01-01T00:00:00.000Z',
    ])
  })

  it('writes agent rows only when the Host has no Context', async () => {
    const [userId] = sortedIds(1) as [string]
    const [teamId] = sortedIds(1) as [string]
    await seedUsers([userId])
    await seedTeams([teamId])
    const contextRows = async () =>
      (
        await testPool.query(
          `SELECT user_id FROM user_contexts WHERE user_id = $1
           UNION ALL SELECT team_id FROM team_contexts WHERE team_id = $2`,
          [userId, teamId]
        )
      ).rowCount

    await expect(
      grant({ kind: 'listed', userIds: [userId], teamIds: [teamId] }, null)
    ).resolves.toEqual({ usersGranted: 1, teamsGranted: 1 })

    expect(await holders('user_agents')).toEqual([userId])
    expect(await holders('team_agents')).toEqual([teamId])
    expect(await contextRows()).toBe(0)
    expect(await events()).toEqual([agentEvent(`user:${userId}`), agentEvent(`team:${teamId}`)])
  })

  it('adds no second row and no second event for a repeated subject, in one request or in a later one', async () => {
    const [u1, u2] = sortedIds(2) as [string, string]
    const [t1, t2] = sortedIds(2) as [string, string]
    await seedUsers([u1, u2])
    await seedTeams([t1, t2])

    await expect(grant({ kind: 'listed', userIds: [u1, u1], teamIds: [t1, t1] })).resolves.toEqual({
      usersGranted: 1,
      teamsGranted: 1,
    })
    const first = await events()
    expect(first).toHaveLength(4)

    // The new subject proves that the second grant ran.
    await expect(grant({ kind: 'listed', userIds: [u1, u2], teamIds: [t1, t2] })).resolves.toEqual({
      usersGranted: 1,
      teamsGranted: 1,
    })

    expect(await holders('user_agents')).toEqual([u1, u2])
    expect(await holders('team_agents')).toEqual([t1, t2])
    expect(await events()).toEqual([
      ...first,
      agentEvent(`user:${u2}`),
      agentEvent(`team:${t2}`),
      contextEvent(`user:${u2}`),
      contextEvent(`team:${t2}`),
    ])
  })

  it('belongs to the transaction of its caller: rows and events go with a rollback', async () => {
    const [userId] = sortedIds(1) as [string]
    await seedUsers([userId])
    const subjects: AgentGrantSubjects = { kind: 'listed', userIds: [userId], teamIds: [] }
    let granted: { usersGranted: number } | undefined

    await expect(
      withTransaction(async db => {
        granted = await grantAgentAdditively({
          db,
          agentName,
          contextRef,
          subjects,
          operatorSub,
          detailRef: null,
        })
        throw new Error('the caller gives up')
      }, testPool)
    ).rejects.toThrow('the caller gives up')

    expect(granted).toEqual({ usersGranted: 1, teamsGranted: 0 })
    expect(await holders('user_agents')).toEqual([])
    expect(await holders('user_contexts')).toEqual([])
    expect(await events()).toEqual([])
  })

  it('fails whole when a listed user does not exist', async () => {
    const [userId, missing] = sortedIds(2) as [string, string]
    await seedUsers([userId])

    await expect(
      grant({ kind: 'listed', userIds: [userId, missing], teamIds: [] })
    ).rejects.toMatchObject({ code: '23503' })

    expect(await holders('user_agents')).toEqual([])
    expect(await events()).toEqual([])
  })

  describe('two overlapping grants', () => {
    async function blockers(pid: number): Promise<number[]> {
      const result = await testPool.query<{ pids: number[] }>(
        `SELECT pg_blocking_pids($1) AS pids`,
        [pid]
      )
      return result.rows[0]!.pids
    }

    async function waitUntilBlocked(pid: number): Promise<number[]> {
      for (let attempt = 0; attempt < 300; attempt += 1) {
        const pids = await blockers(pid)
        if (pids.length > 0) return pids
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      throw new Error('expected the grant to wait for a row of another transaction')
    }

    async function backendPid(client: PoolClient): Promise<number> {
      const result = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      return result.rows[0]!.pid
    }

    /** Starts the grant in its own transaction and tells which backend runs it. */
    async function startGrant(subjects: AgentGrantSubjects) {
      const client = await testPool.connect()
      const pid = await backendPid(client)
      const run = async () => {
        try {
          await client.query('BEGIN')
          const granted = await grantAgentAdditively({
            db: client,
            agentName,
            contextRef,
            subjects,
            operatorSub,
            detailRef: null,
          })
          await client.query('COMMIT')
          return granted
        } catch (error) {
          await client.query('ROLLBACK')
          throw error
        } finally {
          client.release()
        }
      }
      // Settled at once, so a failure while the test still waits is not an unhandled rejection.
      return { pid, settled: Promise.allSettled([run()]).then(([result]) => result!) }
    }

    /**
     * Another transaction holds the middle row, so both grants are parked in
     * the middle of their inserts, each with the rows it wrote before that one.
     * Grants that wrote in different orders would then hold a row the other needs.
     */
    async function runParked(
      table: 'user_agents' | 'team_agents',
      middleId: string,
      first: AgentGrantSubjects,
      second: AgentGrantSubjects
    ) {
      const gate = await testPool.connect()
      let firstRun: Awaited<ReturnType<typeof startGrant>> | undefined
      let secondRun: Awaited<ReturnType<typeof startGrant>> | undefined
      try {
        await gate.query('BEGIN')
        await gate.query(
          `INSERT INTO ${table}(${COLUMNS[table].subject}, agent_name) VALUES ($1, $2)`,
          [middleId, agentName]
        )
        const gatePid = await backendPid(gate)
        firstRun = await startGrant(first)
        const firstWaitedFor = await waitUntilBlocked(firstRun.pid)
        secondRun = await startGrant(second)
        const secondWaitedFor = await waitUntilBlocked(secondRun.pid)
        await gate.query('COMMIT')
        return {
          firstWaitedForGate: firstWaitedFor.includes(gatePid),
          secondWaitedForFirst: secondWaitedFor.includes(firstRun.pid),
          first: await firstRun.settled,
          second: await secondRun.settled,
        }
      } finally {
        // Ends the held transaction when an assertion or a wait failed; after COMMIT it is a no-op.
        await gate.query('ROLLBACK')
        gate.release()
        await firstRun?.settled
        await secondRun?.settled
      }
    }

    it.each(['user_agents', 'team_agents'] as const)(
      'finish when they list the same subjects of %s in opposite orders',
      async table => {
        const [id1, id2, id3] = sortedIds(3) as [string, string, string]
        const users = table === 'user_agents'
        await (users ? seedUsers([id1, id2, id3]) : seedTeams([id1, id2, id3]))
        const listed = (ids: string[]): AgentGrantSubjects => ({
          kind: 'listed',
          userIds: users ? ids : [],
          teamIds: users ? [] : ids,
        })
        const count = (granted: number) => ({
          status: 'fulfilled',
          value: { usersGranted: users ? granted : 0, teamsGranted: users ? 0 : granted },
        })

        const outcome = await runParked(
          table,
          id2,
          listed([id1, id2, id3]),
          listed([id3, id2, id1])
        )

        // The gate wrote the middle row and the first grant the other two.
        expect(outcome).toEqual({
          firstWaitedForGate: true,
          secondWaitedForFirst: true,
          first: count(2),
          second: count(0),
        })
        expect(await holders(table)).toEqual([id1, id2, id3])
      }
    )

    it('finish when one is for every active user and the other lists users', async () => {
      const [id1, id2, id3] = sortedIds(3) as [string, string, string]
      // Stored in descending id order, so the table order is not the id order.
      await seedUsers([id3, id2, id1])
      const active = await activeUserIds()

      const outcome = await runParked(
        'user_agents',
        id2,
        { kind: 'every_active_user' },
        { kind: 'listed', userIds: [id1, id2, id3], teamIds: [] }
      )

      expect(outcome).toEqual({
        firstWaitedForGate: true,
        secondWaitedForFirst: true,
        first: {
          status: 'fulfilled',
          value: { usersGranted: active.length - 1, teamsGranted: 0 },
        },
        second: { status: 'fulfilled', value: { usersGranted: 0, teamsGranted: 0 } },
      })
      expect(await holders('user_agents')).toEqual(active)
    })
  })
})
