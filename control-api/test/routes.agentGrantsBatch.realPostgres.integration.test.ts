import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { initDb } from '../src/db.js'
import { createAdminRouter } from '../src/routes/admin/index.js'
import { createInMemoryResources, kubernetesError } from './helpers/inMemoryResources.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

const testDb = vi.hoisted(() => ({
  pool: undefined as import('pg').Pool | undefined,
  transactions: 0,
  openTransactions: 0,
}))

vi.mock('../src/db.js', async () => {
  const actual = await vi.importActual<typeof import('../src/db.js')>('../src/db.js')
  return {
    ...actual,
    pool: { query: (text: string, values?: unknown[]) => testDb.pool!.query(text, values) },
    withTransaction: async (work: Parameters<typeof actual.withTransaction>[0]) => {
      testDb.transactions += 1
      testDb.openTransactions += 1
      try {
        return await actual.withTransaction(work, testDb.pool!)
      } finally {
        testDb.openTransactions -= 1
      }
    },
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

const AGENT = 'agent-a'
const CONTEXT = 'context-a'
const operatorSub = randomUUID()

type SubjectKind = 'user' | 'team'
type EntryPoint = {
  label: string
  kind: SubjectKind
  /** Gives the agent to the subject the way this entry point's page does. */
  grant: (id: string) => request.Test
}

describeRealPostgres('agent grants and list channels on real PostgreSQL', () => {
  const database = `agent_grants_batch_${randomBytes(6).toString('hex')}`
  const cluster = createInMemoryResources()
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    ;(req as unknown as { adminAuth: { sub: string } }).adminAuth = { sub: operatorSub }
    next()
  })
  app.use(createAdminRouter(cluster.gateway))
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

  beforeEach(async () => {
    await testPool.query(
      `DELETE FROM user_agents; DELETE FROM team_agents;
       DELETE FROM user_contexts; DELETE FROM team_contexts`
    )
    cluster.reset()
    cluster.putHost(AGENT, { enabled: true, contextRef: CONTEXT })
    testDb.transactions = 0
  })

  async function seedUser(): Promise<string> {
    const id = randomUUID()
    await testPool.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, 'member')`, [
      id,
      `${id}@example.test`,
    ])
    return id
  }

  async function seedTeam(): Promise<string> {
    const id = randomUUID()
    await testPool.query(`INSERT INTO teams (id, name) VALUES ($1, $2)`, [id, `team-${id}`])
    return id
  }

  const seed = (kind: SubjectKind) => (kind === 'user' ? seedUser() : seedTeam())

  async function retireUser(userId: string): Promise<void> {
    const retiredBy = await seedUser()
    const operation = await testPool.query<{ id: string }>(
      `INSERT INTO desktop_user_retirement_operations(
         actor_type, actor_desktop_user_id, target_user_id, idempotency_key_hash,
         request_fingerprint, reason
       ) VALUES ('platform_user', $1, $2, $3, repeat('b', 64), 'left the company')
       RETURNING id`,
      [retiredBy, userId, randomBytes(32).toString('hex')]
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

  async function give(kind: SubjectKind, id: string): Promise<void> {
    await testPool.query(`INSERT INTO ${kind}_agents(${kind}_id, agent_name) VALUES ($1, $2)`, [
      id,
      AGENT,
    ])
  }

  async function holders(kind: SubjectKind, item: 'agents' | 'contexts' = 'agents') {
    const column = item === 'agents' ? 'agent_name' : 'context_id'
    const result = await testPool.query<{ id: string }>(
      `SELECT ${kind}_id::text AS id FROM ${kind}_${item} WHERE ${column} = $1 ORDER BY 1`,
      [item === 'agents' ? AGENT : CONTEXT]
    )
    return result.rows.map(row => row.id)
  }

  async function grantEventCount(targetRef: string, userIds: string[]): Promise<number> {
    const result = await testPool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM administrative_events
        WHERE action = 'permission_grant' AND target_ref = $1 AND target_user_id = ANY($2::uuid[])
          AND operator_sub = $3`,
      [targetRef, userIds, operatorSub]
    )
    return result.rows[0]!.count
  }

  function putListChannel(name: string, access: Record<string, unknown> = {}): void {
    cluster.putChannel(name, {
      hostRef: AGENT,
      slackSettings: { workspaceId: 'T1' },
      access: { mode: 'members', users: [], teams: [], ...access },
    })
  }

  function listed(channel: string, kind: SubjectKind): string[] {
    const access = cluster.channelSpec(channel)!.access as Record<string, string[]>
    return [...access[kind === 'user' ? 'users' : 'teams']].sort()
  }

  const batch = (body: unknown, agentName = AGENT) =>
    request(app)
      .post(`/admin/agents/${agentName}/grants`)
      .send(body as object)

  const entryPoints: EntryPoint[] = [
    {
      label: 'the agents of a member',
      kind: 'user',
      grant: id =>
        request(app)
          .put(`/admin/users/${id}/agents`)
          .send({ agentNames: [AGENT], expectedCurrentAgentNames: [] }),
    },
    {
      label: 'the agents of a team',
      kind: 'team',
      grant: id =>
        request(app)
          .put(`/admin/teams/${id}/agents`)
          .send({ agentNames: [AGENT], expectedCurrentAgentNames: [] }),
    },
    {
      label: 'the users of an agent',
      kind: 'user',
      grant: id =>
        request(app)
          .put(`/admin/agents/${AGENT}/users`)
          .send({ userIds: [id] }),
    },
    {
      label: 'the teams of an agent',
      kind: 'team',
      grant: id =>
        request(app)
          .put(`/admin/agents/${AGENT}/teams`)
          .send({ teamIds: [id] }),
    },
    {
      label: 'a batch with a member',
      kind: 'user',
      grant: id => batch({ userIds: [id], teamIds: [] }),
    },
    {
      label: 'a batch with a team',
      kind: 'team',
      grant: id => batch({ userIds: [], teamIds: [id] }),
    },
  ]

  describe.each(entryPoints)('through $label', ({ kind, grant }) => {
    it('adds the subject to every list channel, then writes the grant', async () => {
      const id = await seed(kind)
      const open = { hostRef: AGENT, access: { mode: 'workspace', users: [], teams: [] } }
      putListChannel('list-1')
      putListChannel('list-2')
      cluster.putChannel('open', open)
      const beforeWrite: Array<{ holders: string[]; openTransactions: number }> = []
      cluster.onCall = async call => {
        if (call.plural !== 'communicationchannels') return
        const { openTransactions } = testDb
        beforeWrite.push({ holders: await holders(kind), openTransactions })
      }

      await grant(id).expect(200)

      for (const channel of ['list-1', 'list-2']) {
        expect(listed(channel, kind)).toEqual([id])
        expect(cluster.channelSpec(channel)).toMatchObject({
          hostRef: AGENT,
          slackSettings: { workspaceId: 'T1' },
          access: { mode: 'members' },
        })
      }
      expect(cluster.channelSpec('open')).toEqual(open)
      expect(cluster.channelCalls('list')).toHaveLength(1)
      expect(cluster.channelCalls('replace')).toEqual(['list-1', 'list-2'])
      expect(await holders(kind)).toEqual([id])
      // One list, and one read and one write per channel, all before the grant.
      expect(beforeWrite).toEqual(Array(5).fill({ holders: [], openTransactions: 0 }))
    })

    it('grants nothing when the third of five channels fails, and completes when repeated', async () => {
      const id = await seed(kind)
      const channels = ['c1', 'c2', 'c3', 'c4', 'c5']
      channels.forEach(name => putListChannel(name))
      cluster.onCall = call => {
        if (call.verb === 'replace' && call.name === 'c3') throw kubernetesError(500)
      }

      await grant(id).expect(503, { error: 'channel_access_propagation_failed', channel: 'c3' })
      expect(cluster.channelCalls('replace')).toEqual(['c1', 'c2', 'c3'])
      expect(channels.map(name => listed(name, kind).length)).toEqual([1, 1, 0, 0, 0])
      expect(await holders(kind)).toEqual([])
      expect(testDb.transactions).toBe(0)

      cluster.onCall = null
      await grant(id).expect(200)
      expect(channels.map(name => listed(name, kind))).toEqual(Array(5).fill([id]))
      expect(await holders(kind)).toEqual([id])
    })

    it('grants nothing when the channels cannot be listed, and names no channel', async () => {
      const id = await seed(kind)
      putListChannel('list-1')
      cluster.onCall = call => {
        if (call.verb === 'list' && call.plural === 'communicationchannels') {
          throw kubernetesError(500)
        }
      }

      await grant(id).expect(503, { error: 'channel_access_propagation_failed', channel: null })
      expect(cluster.channelCalls('list')).toHaveLength(1)
      expect(await holders(kind)).toEqual([])
      expect(testDb.transactions).toBe(0)
    })
  })

  it.each([
    ['the agents of a member', 'user', (id: string) => `/admin/users/${id}/agents`],
    ['the agents of a team', 'team', (id: string) => `/admin/teams/${id}/agents`],
  ] as const)(
    'answers 412 through %s when the grants changed during the channel writes, and completes when repeated',
    async (_label, kind, path) => {
      const id = await seed(kind)
      cluster.putHost('agent-b', { enabled: true })
      putListChannel('list-1')
      cluster.onCall = async call => {
        if (call.verb !== 'replace') return
        await testPool.query(
          `INSERT INTO ${kind}_agents(${kind}_id, agent_name) VALUES ($1, 'agent-b')`,
          [id]
        )
      }

      await request(app)
        .put(path(id))
        .send({ agentNames: [AGENT], expectedCurrentAgentNames: [] })
        .expect(412, { error: 'precondition_failed' })
      expect(listed('list-1', kind)).toEqual([id])
      expect(await holders(kind)).toEqual([])

      cluster.onCall = null
      await request(app)
        .put(path(id))
        .send({ agentNames: [AGENT, 'agent-b'], expectedCurrentAgentNames: ['agent-b'] })
        .expect(200)
      expect(await holders(kind)).toEqual([id])
    }
  )

  it.each([
    [
      'the agents of a member',
      'user',
      (id: string) => [
        `/admin/users/${id}/agents`,
        { agentNames: [], expectedCurrentAgentNames: [AGENT] },
      ],
    ],
    [
      'the agents of a team',
      'team',
      (id: string) => [
        `/admin/teams/${id}/agents`,
        { agentNames: [], expectedCurrentAgentNames: [AGENT] },
      ],
    ],
    ['the users of an agent', 'user', () => [`/admin/agents/${AGENT}/users`, { userIds: [] }]],
    ['the teams of an agent', 'team', () => [`/admin/agents/${AGENT}/teams`, { teamIds: [] }]],
  ] as Array<[string, SubjectKind, (id: string) => [string, object]]>)(
    'revokes through %s without touching the channels',
    async (_label, kind, revoke) => {
      const id = await seed(kind)
      await give(kind, id)
      putListChannel('list-1', { users: [id], teams: [id] })

      const [path, body] = revoke(id)
      await request(app).put(path).send(body).expect(200)

      expect(await holders(kind)).toEqual([])
      expect(cluster.calls.filter(call => call.plural === 'communicationchannels')).toEqual([])
      expect(listed('list-1', kind)).toEqual([id])
    }
  )

  it('replaces the users of an agent and lists only the active ones who are new to it', async () => {
    const [holder, added, retired] = [await seedUser(), await seedUser(), await seedUser()]
    await retireUser(retired)
    await give('user', holder)
    putListChannel('list-1')

    await request(app)
      .put(`/admin/agents/${AGENT}/users`)
      .send({ userIds: [holder, added.toUpperCase(), retired] })
      .expect(200)

    expect(listed('list-1', 'user')).toEqual([added])
    expect(await holders('user')).toEqual([holder, added, retired].sort())
  })

  it('lists an active member and not a retired one through the agents of a member', async () => {
    const [active, retired] = [await seedUser(), await seedUser()]
    await retireUser(retired)
    putListChannel('list-1')

    for (const id of [active, retired]) {
      await request(app)
        .put(`/admin/users/${id}/agents`)
        .send({ agentNames: [AGENT], expectedCurrentAgentNames: [] })
        .expect(200)
    }

    expect(listed('list-1', 'user')).toEqual([active])
    expect(await holders('user')).toEqual([active, retired].sort())
  })

  it('does not list a team that does not exist through the agents of a team', async () => {
    const team = await seedTeam()
    putListChannel('list-1')
    const grant = (id: string) =>
      request(app)
        .put(`/admin/teams/${id}/agents`)
        .send({ agentNames: [AGENT], expectedCurrentAgentNames: [] })

    await grant(team).expect(200)
    expect(listed('list-1', 'team')).toEqual([team])

    // The foreign key of team_agents refuses the grant.
    await grant(randomUUID()).expect(500)
    expect(listed('list-1', 'team')).toEqual([team])
    expect(await holders('team')).toEqual([team])
  })

  it('gives the agent to forty people with one write per list channel and one transaction', async () => {
    const people = await Promise.all(Array.from({ length: 40 }, () => seedUser()))
    const [holderWithoutContext] = people as [string, ...string[]]
    const team = await seedTeam()
    const addedMeanwhile = await seedUser()
    const keptHolder = await seedUser()
    await give('user', holderWithoutContext)
    await give('user', keptHolder)
    putListChannel('list-1', { users: [keptHolder] })
    putListChannel('list-2')
    cluster.putChannel('open', { hostRef: AGENT, access: { mode: 'workspace' } })
    cluster.onCall = async call => {
      if (call.verb === 'replace' && call.name === 'list-2') await give('user', addedMeanwhile)
    }

    // The repeats and the upper case name the same people.
    const response = await batch({
      userIds: [...people, people[1], people[2]!.toUpperCase()],
      teamIds: [team, team],
    }).expect(200)

    expect(response.body).toEqual({ agentName: AGENT, userIds: people, teamIds: [team] })
    expect(cluster.calls.map(call => [call.verb, call.plural, call.name])).toEqual([
      ['get', 'hosts', AGENT],
      ['list', 'communicationchannels', undefined],
      ['get', 'communicationchannels', 'list-1'],
      ['replace', 'communicationchannels', 'list-1'],
      ['get', 'communicationchannels', 'list-2'],
      ['replace', 'communicationchannels', 'list-2'],
    ])
    expect(testDb.transactions).toBe(1)
    const newPeople = people.slice(1).sort()
    expect(listed('list-1', 'user')).toEqual([...newPeople, keptHolder].sort())
    expect(listed('list-2', 'user')).toEqual(newPeople)
    expect(listed('list-1', 'team')).toEqual([team])
    expect(await holders('user')).toEqual([...people, addedMeanwhile, keptHolder].sort())
    expect(await holders('user', 'contexts')).toEqual([...people].sort())
    expect(await holders('team')).toEqual([team])
    expect(await holders('team', 'contexts')).toEqual([team])
    expect(await grantEventCount(`agent:${AGENT}`, people)).toBe(39)
    expect(await grantEventCount(`context:${CONTEXT}`, people)).toBe(40)
  })

  it('writes no Context for a Host without one', async () => {
    const id = await seedUser()
    cluster.putHost(AGENT, { enabled: true })

    await batch({ userIds: [id], teamIds: [] }).expect(200)

    expect(await holders('user')).toEqual([id])
    const contexts = await testPool.query(`SELECT 1 FROM user_contexts WHERE user_id = $1`, [id])
    expect(contexts.rows).toEqual([])
  })

  it('refuses the whole batch when an id is not an active user or an existing team', async () => {
    const [user, team, retired] = [await seedUser(), await seedTeam(), await seedUser()]
    await retireUser(retired)
    putListChannel('list-1')
    const [unknownUser, unknownTeam] = [randomUUID(), randomUUID()]

    for (const [body, refused] of [
      [
        { userIds: [user, unknownUser], teamIds: [team] },
        { userIds: [unknownUser], teamIds: [] },
      ],
      [
        { userIds: [user, retired], teamIds: [] },
        { userIds: [retired], teamIds: [] },
      ],
      [
        { userIds: ['not-a-uuid', '', ` ${user} `, user], teamIds: [] },
        { userIds: ['not-a-uuid', '', ` ${user} `], teamIds: [] },
      ],
      // A team is not a user, and a user is not a team.
      [
        { userIds: [team], teamIds: [user, unknownTeam] },
        { userIds: [team], teamIds: [user, unknownTeam] },
      ],
    ]) {
      await batch(body).expect(422, { error: 'access_subject_not_found', ...refused })
    }
    for (const body of [
      {},
      { userIds: [], teamIds: [] },
      { userIds: [user] },
      { userIds: user, teamIds: [] },
      { userIds: [user, 7], teamIds: [] },
      { userIds: [user], teamIds: [null] },
    ]) {
      await batch(body).expect(422, { error: 'invalid_agent_grant_request' })
    }
    expect(cluster.calls).toEqual([])
    expect(testDb.transactions).toBe(0)
    expect(await holders('user')).toEqual([])

    await batch({ userIds: [user], teamIds: [team] }).expect(200)
    expect(await holders('user')).toEqual([user])
    expect(await holders('team')).toEqual([team])
  })

  it('writes nothing when the Host is missing or cannot be read', async () => {
    const id = await seedUser()
    cluster.putChannel('list-1', { hostRef: 'agent-gone', access: { mode: 'members', users: [] } })
    putListChannel('list-2')

    await batch({ userIds: [id], teamIds: [] }, 'agent-gone').expect(404, {
      error: 'agent_not_found',
    })
    cluster.onCall = call => {
      if (call.plural === 'hosts') throw kubernetesError(500)
    }
    await batch({ userIds: [id], teamIds: [] }).expect(500)

    expect(cluster.calls.map(call => [call.verb, call.plural, call.name])).toEqual([
      ['get', 'hosts', 'agent-gone'],
      ['get', 'hosts', AGENT],
    ])
    expect(testDb.transactions).toBe(0)
  })

  it('grants nobody when one person of the batch is deleted after the check', async () => {
    const people = [await seedUser(), await seedUser(), await seedUser()].sort()
    const team = await seedTeam()
    putListChannel('list-1')
    cluster.onCall = async call => {
      if (call.verb !== 'replace') return
      await testPool.query(`DELETE FROM users WHERE id = $1`, [people[2]])
    }

    await batch({ userIds: people, teamIds: [team] }).expect(500)

    expect(testDb.transactions).toBe(1)
    expect(await holders('user')).toEqual([])
    expect(await holders('team')).toEqual([])
    expect(listed('list-1', 'user')).toEqual(people)

    await batch({ userIds: people, teamIds: [team] }).expect(422, {
      error: 'access_subject_not_found',
      userIds: [people[2]],
      teamIds: [],
    })
  })

  it('keeps the people of two batches that write the same channel at the same time', async () => {
    const [first, second] = [await seedUser(), await seedUser()]
    putListChannel('list-1')
    let waiting: Array<() => void> = []
    cluster.onCall = async call => {
      // Both requests read the channel before either of them replaces it.
      if (call.verb !== 'replace' || cluster.channelCalls('replace').length > 2) return
      await new Promise<void>(resolve => {
        waiting.push(resolve)
        if (waiting.length === 2) waiting.forEach(release => release())
      })
      waiting = []
    }

    const responses = await Promise.all([
      batch({ userIds: [first], teamIds: [] }),
      batch({ userIds: [second], teamIds: [] }),
    ])

    expect(responses.map(response => response.status)).toEqual([200, 200])
    expect(cluster.channelCalls('replace')).toHaveLength(3)
    expect(listed('list-1', 'user')).toEqual([first, second].sort())
    expect(await holders('user')).toEqual([first, second].sort())
  })
})
