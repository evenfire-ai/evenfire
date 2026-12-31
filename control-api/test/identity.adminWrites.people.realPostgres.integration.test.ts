import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Express } from 'express'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool, type PoolClient } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { pool as corePool } from '../src/db.js'
import type { K8sGateway } from '../src/k8s.js'
import { addSubjectsToAgentListChannels } from '../src/services/communicationChannelGrantPropagation.js'
import { AdminProofStaleError } from '../src/services/identity/adminProof.js'
import { LegacyAdminAuthorityError } from '../src/services/identity/authorityMode.js'
import { IdentityBusyError } from '../src/services/identity/principalLocks.js'
import { SYNC_ADVISORY_LOCK_KEY } from '../src/services/llmCatalogSyncLock.js'
import { signAdminToken, signCanonicalAdminToken } from '../src/utils/auth/adminAuthToken.js'
import { CONTROL_UI_ADMIN_SESSION_COOKIE } from '../src/utils/auth/sessionCookies.js'
import { createInMemoryResources, kubernetesError } from './helpers/inMemoryResources.js'
import { MigrationDatabases, runInitDb } from './helpers/migrationDatabases.js'
import { capturePinoOutput } from './helpers/pinoOutputCapture.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const DEPLOYMENT = 'fixture-deployment'
const DEMOTE = 'UPDATE users SET is_administrator = false WHERE id = $1'

const POLICY_CHANGED = 'llm_provider_catalog_policy_changed'

/** Everything that these routes can change. */
const TABLES = [
  'administrative_events',
  'llm_model_prices',
  'llm_provider_catalog_settings',
  'team_agents',
  'team_contexts',
  'team_members',
  'teams',
  'token_budgets',
  'user_agents',
  'user_contexts',
] as const
type Table = (typeof TABLES)[number]

type Who = { id: string; token: string }
type Method = 'post' | 'put' | 'patch' | 'delete'
type Prepared = {
  /** Without `/api/v1/admin`. */
  path: string
  body?: object
  /** The person whose membership or rights the request changes. */
  person?: string
}
type Write = { prepare: () => Promise<Prepared>; changes: Table[] }

describeRealPostgres('what administrators change about people, teams, budgets and prices', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let floors: string
  let owner: Pool
  let serving: Pool
  let app: Express
  let sessions: PoolClient[] = []
  /** What the service has asked the database, as verb and table. */
  let asked: string[] = []
  const configuredFloor = config.identityFloorDir
  const cluster = createInMemoryResources()

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    const database = await databases.create('admin_writes_people')
    owner = database.pool
    await runInitDb(owner)

    serving = new Pool({
      connectionString: database.url.toString(),
      options: '-c role=control_api_runtime',
    })
    serving.on('connect', client => {
      const query = client.query.bind(client) as (...args: unknown[]) => unknown
      client.query = ((text: unknown, ...rest: unknown[]) => {
        const [verb] = /\w+/.exec(String(text)) ?? []
        const [, table] = /\b(?:FROM|INTO|UPDATE)\s+(\w+)/i.exec(String(text)) ?? []
        asked.push([verb, table].filter(Boolean).join(' '))
        return query(text, ...rest)
      }) as typeof client.query
    })
    vi.spyOn(corePool, 'connect').mockImplementation((() =>
      serving.connect()) as typeof corePool.connect)
    vi.spyOn(corePool, 'query').mockImplementation(((...args: Parameters<Pool['query']>) =>
      serving.query(...args)) as typeof corePool.query)

    floors = await mkdtemp(join(tmpdir(), 'admin-writes-people-floor-'))
    await writeFile(join(floors, 'identityAuthority'), 'canonical')
    await writeFile(join(floors, 'deploymentId'), DEPLOYMENT)

    const mock = new MockGateway()
    await mock.createResource(
      'contexts',
      { metadata: { name: 'desk' }, spec: {} },
      config.contextsNamespace
    )
    // Agents and channels are changed by the real service, with its retries.
    const listContexts = mock.listResource.bind(mock)
    const { gateway } = cluster
    const real: Partial<K8sGateway> = {
      listResource: (plural, namespace, ...of) =>
        plural === 'contexts'
          ? listContexts(plural, namespace)
          : gateway.listResource(plural, namespace, ...of),
      getResource: (...of) => gateway.getResource(...of),
      mutateResource: (...of) => gateway.mutateResource(...of),
    }
    app = createApp(Object.assign(mock, real) as never)
  }, 120_000)

  afterAll(async () => {
    try {
      vi.restoreAllMocks()
      config.identityFloorDir = configuredFloor
      if (serving) await endPoolAndWaitForClients(serving)
      await databases?.close(database => adminPool.query(`DROP DATABASE IF EXISTS ${database}`))
      if (floors) await rm(floors, { recursive: true, force: true })
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    config.identityFloorDir = floors
    await record('canonical')
    cluster.reset()
    cluster.putHost('scribe', { contextRef: 'desk' })
    asked = []
  })

  afterEach(async () => {
    for (const session of sessions) {
      await session.query('ROLLBACK')
      session.release()
    }
    sessions = []
  })

  // ── The deployment and its people ─────────────────────────────────────────

  async function record(mode: 'legacy' | 'canonical') {
    await owner.query('DELETE FROM identity_authority')
    await owner.query(
      `INSERT INTO identity_authority (singleton, mode, setup_state, deployment_id)
       VALUES (true, $1, 'initialized', $2)`,
      [mode, mode === 'canonical' ? DEPLOYMENT : null]
    )
  }

  async function insert(statement: string, values: unknown[]): Promise<string> {
    const result = await owner.query(`${statement} RETURNING id::text AS id`, values)
    return (result.rows[0] as { id: string }).id
  }

  const person = (id: string = randomUUID()) =>
    insert('INSERT INTO users (id, email) VALUES ($1, $2)', [id, `fixture-${id}@example.test`])
  const holder = async (agentName: string, id?: string) => {
    const userId = await person(id)
    await owner.query('INSERT INTO user_agents (user_id, agent_name) VALUES ($1, $2)', [
      userId,
      agentName,
    ])
    return userId
  }
  const holders = async (agentName: string) => {
    const found = await owner.query(
      'SELECT user_id::text AS id FROM user_agents WHERE agent_name = $1',
      [agentName]
    )
    return found.rows.map(row => (row as { id: string }).id).sort()
  }
  const team = () => insert('INSERT INTO teams (name) VALUES ($1)', [`Team ${randomUUID()}`])
  const member = async (teamId: string) => {
    const userId = await person()
    await owner.query(
      `INSERT INTO team_members (team_id, user_id, role, status) VALUES ($1, $2, 'member', 'active')`,
      [teamId, userId]
    )
    return userId
  }
  const price = (model = `model-${randomUUID()}`) =>
    insert(
      `INSERT INTO llm_model_prices (provider, model, input_token_price, output_token_price)
       VALUES ('openai', $1, 1, 2)`,
      [model]
    )
  const budget = () =>
    insert(
      `INSERT INTO token_budgets (name, unit, currency, limit_amount, period)
       VALUES ($1, 'cost', 'USD', 5, 'daily')`,
      [`Budget ${randomUUID()}`]
    )

  async function administrator(): Promise<Who> {
    const result = await owner.query(
      `INSERT INTO users (email, is_administrator) VALUES ($1, true)
       RETURNING id, admin_authority_generation::text AS generation`,
      [`fixture-${randomUUID()}@example.test`]
    )
    const { id, generation } = result.rows[0] as { id: string; generation: string }
    return { id, token: signCanonicalAdminToken(id, generation) }
  }

  /** Changes the deployment to the old accounts and signs one of them in. */
  async function legacyAdministrator(): Promise<Who> {
    config.identityFloorDir = join(floors, 'absent')
    await record('legacy')
    const id = randomUUID()
    await owner.query(
      `INSERT INTO control_admin_users (id, username, password_hash, role, status, session_version)
       VALUES ($1, $2, 'fixture', 'admin', 'active', 4)`,
      [id, `fixture-${id.slice(0, 8)}`]
    )
    return { id, token: signAdminToken(id, 'admin', 4) }
  }

  // ── The routes ────────────────────────────────────────────────────────────

  const WRITES: Record<string, Write> = {
    'POST /teams': {
      prepare: async () => ({ path: '/teams', body: { name: `Team ${randomUUID()}` } }),
      changes: ['teams'],
    },
    'PUT /teams/:teamId/name': {
      prepare: async () => ({ path: `/teams/${await team()}/name`, body: { name: 'Renamed' } }),
      changes: ['teams'],
    },
    'DELETE /teams/:teamId': {
      prepare: async () => ({ path: `/teams/${await team()}` }),
      changes: ['teams'],
    },
    'POST /teams/:teamId/members': {
      prepare: async () => {
        const userId = await person()
        return { path: `/teams/${await team()}/members`, body: { userId }, person: userId }
      },
      changes: ['administrative_events', 'team_members'],
    },
    'PATCH /teams/:teamId/members/:userId/role': {
      prepare: async () => {
        const teamId = await team()
        const userId = await member(teamId)
        const path = `/teams/${teamId}/members/${userId}/role`
        return { path, body: { role: 'admin' }, person: userId }
      },
      changes: ['administrative_events', 'team_members'],
    },
    'DELETE /teams/:teamId/members/:userId': {
      prepare: async () => {
        const teamId = await team()
        const userId = await member(teamId)
        return { path: `/teams/${teamId}/members/${userId}`, person: userId }
      },
      changes: ['administrative_events', 'team_members'],
    },
    'PUT /teams/:teamId/contexts': {
      prepare: async () => ({
        path: `/teams/${await team()}/contexts`,
        body: { contextIds: ['desk'] },
      }),
      changes: ['administrative_events', 'team_contexts'],
    },
    'PUT /users/:userId/contexts': {
      prepare: async () => {
        const userId = await person()
        return { path: `/users/${userId}/contexts`, body: { contextIds: ['desk'] }, person: userId }
      },
      changes: ['administrative_events', 'user_contexts'],
    },
    'PUT /teams/:teamId/agents': {
      prepare: async () => ({
        path: `/teams/${await team()}/agents`,
        body: { agentNames: ['scribe'], expectedCurrentAgentNames: [] },
      }),
      changes: ['administrative_events', 'team_agents'],
    },
    'PUT /users/:userId/agents': {
      prepare: async () => {
        const userId = await person()
        const body = { agentNames: ['scribe'], expectedCurrentAgentNames: [] }
        return { path: `/users/${userId}/agents`, body, person: userId }
      },
      changes: ['administrative_events', 'user_agents'],
    },
    'PUT /agents/:agentName/users': {
      prepare: async () => {
        const userId = await person()
        return { path: `/agents/${newAgent()}/users`, body: { userIds: [userId] }, person: userId }
      },
      changes: ['administrative_events', 'user_agents'],
    },
    'PUT /agents/:agentName/teams': {
      prepare: async () => ({
        path: `/agents/${newAgent()}/teams`,
        body: { teamIds: [await team()] },
      }),
      changes: ['administrative_events', 'team_agents'],
    },
    'POST /agents/:agentName/grants': {
      prepare: async () => {
        const userId = await person()
        const body = { userIds: [userId], teamIds: [await team()] }
        return { path: '/agents/scribe/grants', body, person: userId }
      },
      changes: [
        'administrative_events',
        'team_agents',
        'team_contexts',
        'user_agents',
        'user_contexts',
      ],
    },
    'PUT /budgets/:id': {
      prepare: async () => ({ path: `/budgets/${await budget()}`, body: { limit_amount: 6 } }),
      changes: ['token_budgets'],
    },
    'PATCH /budgets/:id': {
      prepare: async () => ({ path: `/budgets/${await budget()}`, body: { enabled: false } }),
      changes: ['token_budgets'],
    },
    'DELETE /budgets/:id': {
      prepare: async () => ({ path: `/budgets/${await budget()}` }),
      changes: ['token_budgets'],
    },
    'POST /llm-prices': {
      prepare: async () => ({ path: '/llm-prices', body: priceOf(`model-${randomUUID()}`) }),
      changes: ['llm_model_prices'],
    },
    'PUT /llm-prices/:id': {
      prepare: async () => ({ path: `/llm-prices/${await price()}`, body: { enabled: false } }),
      changes: ['llm_model_prices'],
    },
    'DELETE /llm-prices/:id': {
      prepare: async () => ({ path: `/llm-prices/${await price()}` }),
      changes: ['llm_model_prices'],
    },
    'PUT /llm-providers/:provider/catalog-policy': {
      prepare: async () => ({
        path: '/llm-providers/claude/catalog-policy',
        body: { auto_enable: false },
      }),
      changes: ['llm_provider_catalog_settings'],
    },
  }
  const routes = Object.keys(WRITES)
  const prepared = (route: string) => WRITES[route]!.prepare()

  /** An agent that nobody has. */
  function newAgent(): string {
    const name = `agent-${randomUUID()}`
    cluster.putHost(name)
    return name
  }

  const priceOf = (model: string) => ({
    provider: 'openai',
    model,
    input_token_price: 1,
    output_token_price: 2,
  })

  /** Sends now: supertest waits for the first `then`. */
  const send = (who: Who, route: string, { path, body }: Prepared) =>
    request(app)
      [route.split(' ')[0]!.toLowerCase() as Method](`/api/v1/admin${path}`)
      .set('Cookie', `${CONTROL_UI_ADMIN_SESSION_COOKIE}=${who.token}`)
      .send(body)
      .then(answer => answer)

  async function stored(): Promise<Record<Table, unknown[]>> {
    const contents = await Promise.all(
      TABLES.map(async table => {
        const found = await owner.query(
          `SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)::text`
        )
        return [table, found.rows]
      })
    )
    return Object.fromEntries(contents) as Record<Table, unknown[]>
  }
  async function changedSince(before: Record<Table, unknown[]>): Promise<Table[]> {
    const now = await stored()
    return TABLES.filter(table => JSON.stringify(now[table]) !== JSON.stringify(before[table]))
  }

  const refused = (status: number, error: string) =>
    expect.objectContaining({ status, body: expect.objectContaining({ error }) })
  const STALE = refused(401, 'admin_proof_stale')

  /** A second session inside a transaction; afterEach ends what a test leaves open. */
  async function session(statement: string, values: unknown[]) {
    const client = await owner.connect()
    sessions.push(client)
    await client.query('BEGIN')
    await client.query(statement, values)
    const result = await client.query('SELECT pg_backend_pid() AS pid')
    const { pid } = result.rows[0] as { pid: number }
    return {
      run: (next: string, given: unknown[] = []) => client.query(next, given),
      commit: () => client.query('COMMIT'),
      /** Waits for a session that waits for a lock of this one. Returns the tables it has locked. */
      async blocks(): Promise<string[]> {
        for (let attempt = 0; attempt < 300; attempt += 1) {
          const waiting = await owner.query(
            `SELECT ARRAY(SELECT DISTINCT c.relname::text
                            FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
                           WHERE l.pid = a.pid AND c.relkind = 'r' AND l.mode <> 'AccessShareLock'
                        ORDER BY 1) AS tables
               FROM pg_stat_activity a
              WHERE a.datname = current_database() AND $1::int = ANY(pg_blocking_pids(a.pid))`,
            [pid]
          )
          if (waiting.rows.length > 0) return (waiting.rows[0] as { tables: string[] }).tables
          await new Promise(resolve => setTimeout(resolve, 10))
        }
        throw new Error('nobody waits for this session')
      },
    }
  }

  /** Waits until so many sessions wait for a lock. */
  async function waiting(count: number): Promise<void> {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      const found = await owner.query(
        `SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`
      )
      if ((found.rows[0] as { waiting: number }).waiting === count) return
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error(`not ${count} sessions wait for a lock`)
  }

  // ── Every route ───────────────────────────────────────────────────────────

  it.each(routes)('%s is done for an administrator with a member account', async route => {
    const admin = await administrator()
    const write = await prepared(route)
    const before = await stored()
    const log = capturePinoOutput('info')
    const answer = await send(admin, route, write).finally(log.restore)
    expect(answer.status, answer.text).toBeGreaterThanOrEqual(200)
    expect(answer.status).toBeLessThan(300)
    const logged = log.records().filter(({ event }) => event === POLICY_CHANGED)
    expect(logged).toHaveLength(route.endsWith('/catalog-policy') ? 1 : 0)
    expect(await changedSince(before)).toEqual(WRITES[route]!.changes)

    const events = await owner.query(
      `SELECT DISTINCT operator_identity_namespace AS kind FROM administrative_events
        WHERE operator_user_id = $1`,
      [admin.id]
    )
    const recorded = WRITES[route]!.changes.includes('administrative_events')
    expect(events.rows).toEqual(recorded ? [{ kind: 'canonical_admin' }] : [])
  })

  it.each(routes)('%s changes nothing when its administrator is demoted meanwhile', async route => {
    const admin = await administrator()
    const write = await prepared(route)
    const before = await stored()
    const log = capturePinoOutput('info')
    try {
      const demotion = await session(DEMOTE, [admin.id])
      const answer = send(admin, route, write)
      await demotion.blocks()
      await demotion.commit()
      expect(await answer).toEqual(STALE)
    } finally {
      log.restore()
    }
    expect(await changedSince(before)).toEqual([])
    const events = log.records().map(({ event }) => event)
    expect(events).not.toContain(POLICY_CHANGED)
  })

  // ── The order of the locks ────────────────────────────────────────────────

  it.each([
    'POST /teams/:teamId/members',
    'PATCH /teams/:teamId/members/:userId/role',
    'DELETE /teams/:teamId/members/:userId',
    'PUT /users/:userId/contexts',
    'PUT /users/:userId/agents',
    'PUT /agents/:agentName/users',
    'POST /agents/:agentName/grants',
  ])('%s waits for a change of the person before it locks anything else', async route => {
    const admin = await administrator()
    const write = await prepared(route)
    // Shared, so that only a lock on the person themselves waits for it. The new
    // rows that refer to the person do not.
    const change = await session('SELECT 1 FROM users WHERE id = $1 FOR SHARE', [write.person])
    const answer = send(admin, route, write)
    expect(await change.blocks()).toEqual(['users'])
    await change.commit()
    expect((await answer).status).toBe(200)
  })

  it.each([0, 1])('a grant to two people locks both of them: %i', async held => {
    const admin = await administrator()
    const userIds = [await person(), await person()]
    const change = await session('SELECT 1 FROM users WHERE id = $1 FOR SHARE', [userIds[held]])
    const write = { path: '/agents/scribe/grants', body: { userIds, teamIds: [] } }
    const answer = send(admin, 'POST /agents/:agentName/grants', write)
    expect(await change.blocks()).toEqual(['users'])
    await change.commit()
    expect((await answer).status).toBe(200)
  })

  it('a person is not named by a write that changes a team as a whole', async () => {
    const admin = await administrator()
    const teamId = await team()
    const userId = await member(teamId)
    await session('SELECT 1 FROM users WHERE id = $1 FOR SHARE', [userId])
    const write = { path: `/teams/${teamId}/contexts`, body: { contextIds: ['desk'] } }
    expect((await send(admin, 'PUT /teams/:teamId/contexts', write)).status).toBe(200)
  })

  it('administrators can change their own membership', async () => {
    const admin = await administrator()
    const write = { path: `/teams/${await team()}/members`, body: { userId: admin.id } }
    expect((await send(admin, 'POST /teams/:teamId/members', write)).status).toBe(200)
  })

  // ── The people of an agent ────────────────────────────────────────────────

  // Who loses an agent is only known from its list, which is read before the locks.
  const USERS_OF_AGENT = 'PUT /agents/:agentName/users'
  const HELD = 'SELECT 1 FROM users WHERE id = $1 FOR SHARE'

  it.each(['first to lose', 'second to lose', 'first to gain', 'second to gain'])(
    'everybody who gains or loses the agent is locked: the %s',
    async who => {
      const admin = await administrator()
      const agent = newAgent()
      const lose = [await holder(agent), await holder(agent)]
      const gain = [await person(), await person()]
      const held = (who.endsWith('lose') ? lose : gain)[who.startsWith('first') ? 0 : 1]
      const change = await session(HELD, [held])
      const write = { path: `/agents/${agent}/users`, body: { userIds: gain } }
      const answer = send(admin, USERS_OF_AGENT, write)
      expect(await change.blocks()).toEqual(['users'])
      await change.commit()
      expect((await answer).status).toBe(200)
      expect(await holders(agent)).toEqual(gain.sort())
    }
  )

  it('somebody who gets an agent meanwhile does not lose it before they are locked', async () => {
    const [admin, colleague] = [await administrator(), await administrator()]
    const agent = newAgent()
    const known = await holder(agent)
    const [added, wanted] = [await person(), await person()]

    const first = await session(HELD, [known])
    const answer = send(admin, USERS_OF_AGENT, {
      path: `/agents/${agent}/users`,
      body: { userIds: [wanted] },
    })
    expect(await first.blocks()).toEqual(['users'])
    const grant = { path: `/agents/${agent}/grants`, body: { userIds: [added], teamIds: [] } }
    expect((await send(colleague, 'POST /agents/:agentName/grants', grant)).status).toBe(200)

    const second = await session(HELD, [added])
    await first.commit()
    expect(await second.blocks()).toEqual(['users'])
    expect(await holders(agent)).toEqual([known, added].sort())

    await second.commit()
    expect((await answer).status).toBe(200)
    expect(await holders(agent)).toEqual([wanted])
    const events = await owner.query(
      `SELECT count(*)::int AS revoked FROM administrative_events WHERE operator_user_id = $1`,
      [admin.id]
    )
    expect(events.rows).toEqual([{ revoked: 3 }])
  })

  it('the list of an agent that keeps changing is not replaced', async () => {
    const admin = await administrator()
    const agent = newAgent()
    const known = [await holder(agent)]
    let change = await session(HELD, known)
    const answer = send(admin, USERS_OF_AGENT, {
      path: `/agents/${agent}/users`,
      body: { userIds: [] },
    })
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await change.blocks()
      const next = randomUUID()
      const added = await holder(agent, next)
      const following = await session(HELD, [added])
      known.push(added)
      await change.commit()
      change = following
    }
    expect(await answer).toEqual(refused(503, 'identity_busy'))
    // A fourth attempt would wait for the last change, and be refused like this too.
    expect(asked.filter(statement => statement === 'BEGIN')).toHaveLength(3)
    expect(await holders(agent)).toEqual(known.sort())
    const events = await owner.query(
      'SELECT 1 FROM administrative_events WHERE operator_user_id = $1',
      [admin.id]
    )
    expect(events.rows).toEqual([])
  })

  it('the second attempt asks again whether the administrator still is one', async () => {
    const admin = await administrator()
    const agent = newAgent()
    // Lower than the id of the administrator, whose row is therefore not locked yet.
    const low = () => `00000000${randomUUID().slice(8)}`
    const first = await session(HELD, [await holder(agent, low())])
    const answer = send(admin, USERS_OF_AGENT, {
      path: `/agents/${agent}/users`,
      body: { userIds: [] },
    })
    await first.blocks()
    const second = await session(HELD, [await holder(agent, low())])
    await first.commit()
    await second.blocks()
    await owner.query(DEMOTE, [admin.id])
    await second.commit()
    expect(await answer).toEqual(STALE)
    expect(await holders(agent)).toHaveLength(2)
  })

  it('a retired person, whose rows are kept, loses the agent like everybody else', async () => {
    const admin = await administrator()
    const agent = newAgent()
    const retired = await holder(agent)
    const operation = await insert(
      `INSERT INTO desktop_user_retirement_operations
         (actor_type, actor_canonical_admin_user_id, target_user_id, idempotency_key_hash,
          request_fingerprint, reason)
       VALUES ('canonical_admin', $1, $2, repeat('a', 64), repeat('b', 64), 'fixture')`,
      [admin.id, retired]
    )
    await owner.query(
      `UPDATE users
          SET lifecycle_state = 'retired', retired_at = now(), retirement_reason = 'fixture',
              retired_by_type = 'canonical_admin', retired_by_canonical_admin_user_id = $2,
              retirement_operation_id = $3
        WHERE id = $1`,
      [retired, admin.id, operation]
    )
    const write = { path: `/agents/${agent}/users`, body: { userIds: [] } }
    expect((await send(admin, USERS_OF_AGENT, write)).status).toBe(200)
    expect(await holders(agent)).toEqual([])
  })

  // As when they are retired: not even a new row may refer to them until then.
  it('those who keep an agent are not waited for', async () => {
    const admin = await administrator()
    const agent = newAgent()
    const [keeps, added] = [await holder(agent), await person()]
    await holder(agent)
    await session('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [keeps])
    const write = { path: `/agents/${agent}/users`, body: { userIds: [keeps, added] } }
    expect((await send(admin, USERS_OF_AGENT, write)).status).toBe(200)
    expect(await holders(agent)).toEqual([keeps, added].sort())
  })

  it.each([
    ['PUT /users/:userId/agents', 'user_agents'],
    ['PUT /teams/:teamId/agents', 'team_agents'],
  ])('%s: of two that began with the same list, the second is refused', async (route, table) => {
    const [admin, colleague] = [await administrator(), await administrator()]
    cluster.putHost('clerk')
    const write = await prepared(route)
    // Both have compared the list before their transaction when they wait here.
    const writer = await session(`LOCK TABLE ${table} IN ROW EXCLUSIVE MODE`, [])
    const first = send(admin, route, write)
    await waiting(1)
    const other = { agentNames: ['clerk'], expectedCurrentAgentNames: [] }
    const second = send(colleague, route, { ...write, body: other })
    await waiting(2)
    await writer.commit()
    expect((await first).body).toMatchObject({ agentNames: ['scribe'] })
    expect(await second).toEqual(refused(412, 'precondition_failed'))
  })

  // ── The channels of an agent ──────────────────────────────────────────────

  const listed = (name: string) =>
    (cluster.channelSpec(name)?.access as { users: string[]; teams: string[] }) ?? null
  /** Two channels with a list of members, and one that is open to everybody. */
  function channels(agent: string) {
    const members = { hostRef: agent, access: { mode: 'members', users: [], teams: [] } }
    cluster.putChannel('a-first', members)
    cluster.putChannel('b-second', members)
    cluster.putChannel('c-open', { hostRef: agent, access: { mode: 'workspace' } })
  }
  const GRANTS = [
    'PUT /teams/:teamId/agents',
    'PUT /users/:userId/agents',
    'PUT /agents/:agentName/users',
    'PUT /agents/:agentName/teams',
    'POST /agents/:agentName/grants',
  ]
  async function grantWithChannels(route: string) {
    const write = await prepared(route)
    const [, agent = 'scribe'] = /^\/agents\/([^/]+)/.exec(write.path) ?? []
    channels(agent)
    return write
  }

  it.each(GRANTS)('%s adds to every list of members before it grants', async route => {
    const admin = await administrator()
    const write = await grantWithChannels(route)
    expect((await send(admin, route, write)).status).toBe(200)
    expect(cluster.channelCalls('replace')).toEqual(['a-first', 'b-second'])
    const { users, teams } = listed('b-second')
    expect(users).toEqual(write.person ? [write.person] : [])
    expect(teams).toHaveLength(/teams|grants/.test(route) ? 1 : 0)
  })

  it.each(GRANTS)('%s changes no channel when its administrator is demoted before', async route => {
    const admin = await administrator()
    const write = await grantWithChannels(route)
    const before = await stored()
    cluster.onCall = async ({ verb, name }) => {
      if (verb === 'get' && name === 'a-first') await owner.query(DEMOTE, [admin.id])
    }
    expect(await send(admin, route, write)).toEqual(STALE)
    expect(cluster.channelCalls('replace')).toEqual([])
    expect(await changedSince(before)).toEqual([])
  })

  it.each(GRANTS)('%s stops between two channels', async route => {
    const admin = await administrator()
    const write = await grantWithChannels(route)
    const before = await stored()
    cluster.onCall = async ({ verb, name }) => {
      if (verb === 'get' && name === 'b-second') await owner.query(DEMOTE, [admin.id])
    }
    expect(await send(admin, route, write)).toEqual(STALE)
    // The entry stays: it lets nobody in who does not have the agent.
    expect(cluster.channelCalls('replace')).toEqual(['a-first'])
    expect(listed('b-second')).toEqual({ mode: 'members', users: [], teams: [] })
    expect(await changedSince(before)).toEqual([])
  })

  it('a channel is not written a second time after a demotion', async () => {
    const admin = await administrator()
    const route = 'PUT /users/:userId/agents'
    const write = await grantWithChannels(route)
    const before = await stored()
    cluster.onCall = async ({ verb }) => {
      if (verb !== 'replace') return
      await owner.query(DEMOTE, [admin.id])
      throw kubernetesError(409)
    }
    expect(await send(admin, route, write)).toEqual(STALE)
    expect(cluster.channelCalls('replace')).toEqual(['a-first'])
    expect(await changedSince(before)).toEqual([])
  })

  it('nothing is granted when the demotion follows the last channel', async () => {
    const admin = await administrator()
    const route = 'PUT /users/:userId/agents'
    const write = await grantWithChannels(route)
    const before = await stored()
    const demotion = await session(DEMOTE, [admin.id])
    const answer = send(admin, route, write)
    await demotion.blocks()
    expect(cluster.channelCalls('replace')).toEqual(['a-first', 'b-second'])
    await demotion.commit()
    expect(await answer).toEqual(STALE)
    expect(await changedSince(before)).toEqual([])
  })

  it.each([
    new AdminProofStaleError('user_missing', randomUUID()),
    new LegacyAdminAuthorityError('legacy_accounts_closed'),
    new IdentityBusyError(null),
  ])('a refusal is not taken for a failure of the channel: $name', async refusal => {
    channels('scribe')
    const subjects = { userIds: [randomUUID()], teamIds: [] }
    const { gateway } = cluster
    const added = addSubjectsToAgentListChannels(
      { gateway, agentNames: ['scribe'], subjects },
      async () => {
        throw refusal
      }
    )
    await expect(added).rejects.toBe(refusal)
  })

  it('a channel that cannot be written is still named, and nothing is granted', async () => {
    const admin = await administrator()
    const route = 'PUT /users/:userId/agents'
    const write = await grantWithChannels(route)
    const before = await stored()
    cluster.onCall = ({ verb, name }) => {
      if (verb === 'replace' && name === 'b-second') throw kubernetesError(500)
    }
    const answer = await send(admin, route, write)
    expect(answer).toEqual(refused(503, 'channel_access_propagation_failed'))
    expect(answer.body.channel).toBe('b-second')
    expect(await changedSince(before)).toEqual([])
  })

  // ── The deletion of a team ────────────────────────────────────────────────

  const DELETE_TEAM = 'DELETE /teams/:teamId'

  it('a team is not deleted while somebody is added to it again', async () => {
    const [admin, colleague] = [await administrator(), await administrator()]
    const teamId = await team()
    const userId = await member(teamId)
    await owner.query(`UPDATE team_members SET status = 'deleted' WHERE team_id = $1`, [teamId])

    // Stops the addition after its row is written, and before it is committed.
    const events = await session('LOCK TABLE administrative_events IN EXCLUSIVE MODE', [])
    const add = { path: `/teams/${teamId}/members`, body: { userId } }
    const added = send(colleague, 'POST /teams/:teamId/members', add)
    await waiting(1)
    const deleted = send(admin, DELETE_TEAM, { path: `/teams/${teamId}` })
    await waiting(2)
    await events.commit()

    expect((await added).status).toBe(200)
    expect(await deleted).toEqual(refused(409, 'team_not_empty'))
    const members = await owner.query('SELECT status FROM team_members WHERE team_id = $1', [
      teamId,
    ])
    expect(members.rows).toEqual([{ status: 'active' }])
  })

  // Somebody who invites to a team locks their own membership, and then needs the team.
  it('a team with members is refused without waiting for one of them', async () => {
    const admin = await administrator()
    const teamId = await team()
    const userId = await member(teamId)
    await session('SELECT 1 FROM team_members WHERE user_id = $1 FOR UPDATE', [userId])
    const answer = await send(admin, DELETE_TEAM, { path: `/teams/${teamId}` })
    expect(answer).toEqual(refused(409, 'team_not_empty'))
  })

  it('a team whose members are all removed can be deleted', async () => {
    const admin = await administrator()
    const teamId = await team()
    await member(teamId)
    await owner.query(`UPDATE team_members SET status = 'deleted' WHERE team_id = $1`, [teamId])
    const answer = await send(admin, DELETE_TEAM, { path: `/teams/${teamId}` })
    expect(answer.status).toBe(200)
  })

  it.each([
    ['a member account can repeat it', () => administrator(), 503, 'identity_busy', ['40P01']],
    ['an old account gets the error of before', () => legacyAdministrator(), 500, null, []],
  ] as const)('a deadlock with the deletion of the team: %s', async (_name, who, ...expected) => {
    const admin = await who()
    const [status, error, sqlStates] = expected
    const route = 'PUT /teams/:teamId/agents'
    const write = await prepared(route)
    const before = await stored()
    // PostgreSQL ends the one that looks for the deadlock first: the request.
    const deletion = await session(`SET LOCAL deadlock_timeout = '1min'`, [])
    const teamId = write.path.split('/')[2]
    await deletion.run('SELECT 1 FROM teams WHERE id = $1 FOR UPDATE', [teamId])
    const log = capturePinoOutput('info')
    try {
      const answer = send(admin, route, write)
      await deletion.blocks()
      await deletion.run('DELETE FROM teams WHERE id = $1', [teamId])
      const { status: answered, body } = await answer
      expect(answered).toBe(status)
      if (error) expect(body.error).toBe(error)
    } finally {
      log.restore()
    }
    await deletion.run('ROLLBACK')
    const busy = log.records().filter(({ event }) => event === 'identity_busy')
    expect(busy.map(({ sqlState }) => sqlState)).toEqual(sqlStates)
    expect(await changedSince(before)).toEqual([])
  })

  // ── A running catalog sync ────────────────────────────────────────────────

  // The connections of this suite have no limit for a statement, so what ends the
  // wait is the limit for a lock that the proof brings along.
  it('the catalog policy is not saved while a sync runs, and says so', async () => {
    const admin = await administrator()
    const route = 'PUT /llm-providers/:provider/catalog-policy'
    const write = await prepared(route)
    const before = await stored()
    const sync = await session('SELECT pg_advisory_xact_lock(hashtext($1))', [
      SYNC_ADVISORY_LOCK_KEY,
    ])
    const answer = send(admin, route, write)
    await sync.blocks()
    expect(await answer).toEqual(refused(503, 'catalog_sync_in_progress'))
    expect(await changedSince(before)).toEqual([])

    await sync.commit()
    expect((await send(admin, route, write)).status).toBe(200)
  })

  // ── What the services refuse ──────────────────────────────────────────────

  it('what a service refuses is answered as before, and nothing is written', async () => {
    const admin = await administrator()
    const teamId = await team()
    await member(teamId)
    const model = `model-${randomUUID()}`
    await price(model)
    const cases: [string, Prepared, number, string][] = [
      ['DELETE /teams/:teamId', { path: `/teams/${teamId}` }, 409, 'team_not_empty'],
      ['DELETE /teams/:teamId', { path: `/teams/${randomUUID()}` }, 404, 'not_found'],
      [
        'DELETE /teams/:teamId/members/:userId',
        { path: `/teams/${teamId}/members/${randomUUID()}` },
        404,
        'not_found',
      ],
      ['POST /llm-prices', { path: '/llm-prices', body: priceOf(model) }, 409, 'conflict'],
      [
        'PUT /budgets/:id',
        { path: `/budgets/${await budget()}`, body: { currency: null } },
        400,
        'invalid_request',
      ],
      [
        'PUT /budgets/:id',
        { path: `/budgets/${await budget()}`, body: { scope: { model: ['unpriced'] } } },
        400,
        'unpriced_models',
      ],
      ['DELETE /budgets/:id', { path: `/budgets/${randomUUID()}` }, 404, 'not_found'],
      [
        'PUT /teams/:teamId/agents',
        {
          path: `/teams/${teamId}/agents`,
          body: { agentNames: [], expectedCurrentAgentNames: ['scribe'] },
        },
        412,
        'precondition_failed',
      ],
      [
        'POST /agents/:agentName/grants',
        { path: '/agents/absent/grants', body: { userIds: [], teamIds: [teamId] } },
        404,
        'agent_not_found',
      ],
    ]
    const before = await stored()
    for (const [route, write, status, error] of cases) {
      expect(await send(admin, route, write), route).toEqual(refused(status, error))
    }
    expect(await changedSince(before)).toEqual([])
  })

  // ── Old accounts ──────────────────────────────────────────────────────────

  const GUARD = [
    'SELECT identity_authority',
    'SELECT control_admin_revoked_tokens',
    'SELECT control_admin_users',
  ]
  const EVENTS = ['SELECT unnest', 'WITH jsonb_to_recordset', 'WITH administrative_events']
  const replaces = (table: string) => [
    `SELECT ${table}`,
    'BEGIN',
    'SELECT',
    `SELECT ${table}`,
    `DELETE ${table}`,
    `INSERT ${table}`,
    ...EVENTS,
    'COMMIT',
  ]

  // Recorded before the routes were converted, one for each of their files.
  it.each<[string, string[]]>([
    [
      'PATCH /teams/:teamId/members/:userId/role',
      ['BEGIN', 'SELECT team_members', 'UPDATE team_members', ...EVENTS, 'COMMIT'],
    ],
    [
      'DELETE /teams/:teamId',
      ['BEGIN', 'SELECT teams', 'SELECT team_members', 'DELETE teams', 'COMMIT'],
    ],
    ['PUT /teams/:teamId/contexts', replaces('team_contexts')],
    ['PUT /users/:userId/contexts', replaces('user_contexts')],
    [
      'PUT /users/:userId/agents',
      [
        'SELECT user_agents',
        'SELECT users',
        'BEGIN',
        'SELECT',
        'LOCK',
        'SELECT user_agents',
        'DELETE user_agents',
        'INSERT user_agents',
        ...EVENTS,
        'COMMIT',
      ],
    ],
    [
      'PUT /agents/:agentName/users',
      [
        'SELECT users',
        'SELECT users',
        'BEGIN',
        'SELECT',
        'SELECT user_agents',
        'DELETE user_agents',
        'INSERT user_agents',
        ...EVENTS,
        'COMMIT',
      ],
    ],
    ['PUT /budgets/:id', ['UPDATE token_budgets']],
    [
      'PUT /llm-prices/:id',
      ['SELECT llm_model_prices', 'SELECT token_budgets', 'UPDATE llm_model_prices'],
    ],
    [
      'PUT /llm-providers/:provider/catalog-policy',
      [
        'BEGIN',
        'SELECT',
        'SELECT llm_provider_catalog_settings',
        'INSERT llm_provider_catalog_settings',
        'COMMIT',
      ],
    ],
  ])('in legacy mode %s asks what it asked before', async (route, statements) => {
    const admin = await legacyAdministrator()
    const write = await prepared(route)
    asked = []
    expect((await send(admin, route, write)).status).toBe(200)
    expect(asked).toEqual([...GUARD, ...statements])
  })
})
