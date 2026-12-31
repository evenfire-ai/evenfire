import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool, type PoolClient } from 'pg'
import request from 'supertest'
import { config } from '../src/config.js'
import { pool as corePool } from '../src/db.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import type { UiAuthedRequest } from '../src/middleware/controlUIAuth.js'
import { createAdminTeamsRouter } from '../src/routes/admin/teams.js'
import { createExternalTeamsRouter } from '../src/routes/external/teams.js'
import { issueExternalUserSession } from '../src/services/auth/externalSessionIssuance.js'
import * as directory from '../src/services/directory/index.js'
import { MigrationDatabases, runInitDb } from './helpers/migrationDatabases.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const DEPLOYMENT = 'fixture-deployment'
const REFUSED = { status: 403, body: { error: 'team_creation_requires_administrator' } }
const UNVERIFIABLE = {
  status: 503,
  body: { error: 'authority_unverifiable', correlationId: expect.any(String) },
}

const sessionPolicy = vi.hoisted(() => ({
  policyVersion: '1' as const,
  policyRevision: 'fixture-team-creation',
  acceptV1: true,
  issueV1: true,
  acceptV2: false,
  issueV2: false,
  renewV2: false,
  switchCompatibility: true,
  actionContextV2: false,
  rpcDelegationV2: false,
  minimumClientVersion: null,
  enforceMinimumClient: false,
}))
vi.mock('../src/services/access/userAccessRuntimePolicy.js', () => ({
  resolveEffectiveUserAccessPolicy: async () => sessionPolicy,
}))
vi.mock('../src/services/rateLimiterService.js', () => ({
  checkAndIncrement: async () => ({
    allowed: true,
    count: 1,
    remaining: 9,
    resetMs: Date.now() + 60_000,
    windowStartMs: Date.now(),
    backendAvailable: true,
  }),
}))

describeRealPostgres('who creates a team, on real PostgreSQL', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let floors: string
  let owner: Pool
  let serving: Pool
  let app: Express
  let sessions: PoolClient[] = []
  let running: Promise<unknown>[] = []
  /** The administrator that the guard of Control UI, which is not mounted here, would find. */
  let signedIn: UiAuthedRequest['adminAuth']
  const configuredFloor = config.identityFloorDir

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    const database = await databases.create('team_creation')
    owner = database.pool
    await runInitDb(owner)

    // control-api serves with this role, which may only read the record.
    serving = new Pool({
      connectionString: database.url.toString(),
      options: '-c role=control_api_runtime',
    })
    vi.spyOn(corePool, 'connect').mockImplementation((() =>
      serving.connect()) as typeof corePool.connect)
    vi.spyOn(corePool, 'query').mockImplementation(((...args: Parameters<Pool['query']>) =>
      serving.query(...args)) as typeof corePool.query)

    floors = await mkdtemp(join(tmpdir(), 'team-creation-floor-'))
    await writeFile(join(floors, 'identityAuthority'), 'canonical')
    await writeFile(join(floors, 'deploymentId'), DEPLOYMENT)

    app = express()
    app.use(express.json())
    app.use(createExternalTeamsRouter({} as never))
    app.use((req, _res, next) => {
      ;(req as UiAuthedRequest).adminAuth = signedIn
      next()
    })
    app.use(createAdminTeamsRouter({} as never))
    app.use(clerumErrorHandler)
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
    await record('legacy')
    floorSays(null)
  })

  afterEach(async () => {
    for (const session of sessions) {
      await session.query('ROLLBACK')
      session.release()
    }
    sessions = []
    await Promise.all(running)
    running = []
  })

  // ── The deployment ────────────────────────────────────────────────────────

  async function record(mode: 'legacy' | 'canonical' | null) {
    await owner.query('DELETE FROM identity_authority')
    if (mode === null) return
    await owner.query(
      `INSERT INTO identity_authority (singleton, mode, setup_state, deployment_id)
       VALUES (true, $1, 'initialized', $2)`,
      [mode, mode === 'canonical' ? DEPLOYMENT : null]
    )
  }

  /** Another directory is read at once; the same one is kept for some seconds. */
  function floorSays(authority: 'canonical' | null) {
    config.identityFloorDir = authority ? floors : join(floors, 'absent')
  }

  const BECOME_CANONICAL = [
    `UPDATE identity_authority SET mode = 'canonical', deployment_id = $1`,
    [DEPLOYMENT],
  ] as const

  /** A second session that changes the record as a command has to. */
  async function changeOfTheRecord() {
    const client = await owner.connect()
    sessions.push(client)
    await client.query('BEGIN')
    const pid = await client.query('SELECT pg_backend_pid() AS pid')
    return {
      pid: (pid.rows[0] as { pid: number }).pid,
      lock: () => client.query('LOCK TABLE identity_authority IN ACCESS EXCLUSIVE MODE'),
      becomeCanonical: () => client.query(BECOME_CANONICAL[0], [...BECOME_CANONICAL[1]]),
      commit: () => client.query('COMMIT'),
      rollback: () => client.query('ROLLBACK'),
    }
  }

  /** The backend that waits for a lock which the backend `pid` holds. */
  async function waitingFor(pid: number): Promise<number> {
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const result = await owner.query(
        `SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND $1::int = ANY(pg_blocking_pids(pid))`,
        [pid]
      )
      const waiting = result.rows[0] as { pid: number } | undefined
      if (waiting) return waiting.pid
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error(`no session waits for ${pid}`)
  }

  // ── The people ────────────────────────────────────────────────────────────

  /** A person with a team of their own and a member session. */
  async function member(isAdministrator = false) {
    const email = `fixture-${randomUUID()}@example.test`
    const user = await owner.query(
      'INSERT INTO users (email, is_administrator) VALUES ($1, $2) RETURNING id',
      [email, isAdministrator]
    )
    const userId = (user.rows[0] as { id: string }).id
    const team = await owner.query('INSERT INTO teams (name) VALUES ($1) RETURNING id', [
      `team of ${email}`,
    ])
    const teamId = (team.rows[0] as { id: string }).id
    await owner.query(
      `INSERT INTO team_members (team_id, user_id, role, status)
       VALUES ($1, $2, 'member', 'active')`,
      [teamId, userId]
    )
    const { token } = await issueExternalUserSession(
      {
        contract: 'v1',
        userId,
        email,
        teamId,
        role: 'member',
        authenticationMethods: ['pwd'],
      },
      { db: owner, policy: sessionPolicy }
    )
    return { userId, token }
  }
  type Member = Awaited<ReturnType<typeof member>>

  /** Sends now: supertest waits for the first `then`. */
  function creates(person: Member, name: string) {
    const response = request(app)
      .post('/external/teams')
      .set('x-user-session-token', person.token)
      .send({ userId: person.userId, name })
      .then(({ status, body, headers }) => ({ status, body, headers }))
    running.push(response.catch(() => undefined))
    return response
  }

  /** The person, their sessions and their teams, and how many teams there are. */
  async function everythingOf({ userId }: Member) {
    const result = await owner.query(
      `SELECT (SELECT to_jsonb(u) FROM users u WHERE id = $1) AS person,
              (SELECT to_jsonb(e) FROM external_user_session_security_epochs e
                WHERE user_id = $1) AS epoch,
              (SELECT count(*)::int FROM external_v1_session_revocations
                WHERE user_id = $1) AS revocations,
              (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.team_id) FROM team_members m
                WHERE user_id = $1) AS memberships,
              (SELECT count(*)::int FROM teams) AS teams`,
      [userId]
    )
    return result.rows[0] as Record<string, unknown>
  }

  async function membersOf(name: string) {
    const result = await owner.query(
      `SELECT t.id, m.user_id, m.role, m.status
         FROM teams t LEFT JOIN team_members m ON m.team_id = t.id
        WHERE t.name = $1`,
      [name]
    )
    return result.rows as Record<string, unknown>[]
  }
  const teamName = () => `Team ${randomUUID()}`

  /** The person has the team that the answer names, as its only member. */
  async function expectCreated(
    answer: { status: number; body: { id?: string; name?: string } },
    person: Member,
    name: string
  ) {
    expect(answer).toMatchObject({ status: 200, body: { id: expect.any(String), name } })
    expect(Object.keys(answer.body).sort()).toEqual(['id', 'name'])
    expect(await membersOf(name)).toEqual([
      { id: answer.body.id, user_id: person.userId, role: 'admin', status: 'active' },
    ])
  }

  // ── The decision ──────────────────────────────────────────────────────────

  it.each([
    ['a member', false],
    ['a designated administrator with a member session', true],
  ])('canonical mode refuses %s and changes nothing', async (_name, isAdministrator) => {
    const person = await member(isAdministrator)
    const name = teamName()
    const before = await everythingOf(person)
    expect(before.person).toMatchObject({ is_administrator: isAdministrator })

    await record('canonical')
    floorSays('canonical')
    const refused = await creates(person, name)
    expect(refused).toMatchObject(REFUSED)
    expect(refused.headers['set-cookie']).toBeUndefined()
    expect(await everythingOf(person)).toEqual(before)

    // The same session creates the team while the old accounts administer.
    await record('legacy')
    floorSays(null)
    await expectCreated(await creates(person, name), person, name)
  })

  it.each<[string, 'legacy' | 'canonical' | null, 'canonical' | null]>([
    ['a lost record', null, null],
    ['a record that the floor contradicts', 'legacy', 'canonical'],
    ['a record that the floor does not confirm', 'canonical', null],
  ])('%s refuses and changes nothing', async (_name, mode, floor) => {
    const person = await member()
    const name = teamName()
    const before = await everythingOf(person)

    await record(mode)
    floorSays(floor)
    expect(await creates(person, name)).toMatchObject(UNVERIFIABLE)
    expect(await everythingOf(person)).toEqual(before)

    await record('legacy')
    floorSays(null)
    await expectCreated(await creates(person, name), person, name)
  })

  it('no team is left behind when its creator cannot become a member', async () => {
    const name = teamName()
    await expect(directory.createTeamForMember(randomUUID(), name)).rejects.toMatchObject({
      code: '23503',
      table: 'team_members',
    })
    expect(await membersOf(name)).toEqual([])
  })

  it('canonical mode leaves Control UI and first setup their teams', async () => {
    await record('canonical')
    floorSays('canonical')
    const person = await member()
    expect(await creates(person, teamName())).toMatchObject(REFUSED)

    const { userId: administrator } = await member(true)
    const authority = await owner.query(
      'SELECT admin_authority_generation::text AS generation FROM users WHERE id = $1',
      [administrator]
    )
    const { generation } = authority.rows[0] as { generation: string }
    const now = Math.floor(Date.now() / 1000)
    const session = { jti: randomUUID(), exp: now + 600, iat: now }
    signedIn = {
      sub: administrator,
      typ: 'user',
      role: 'admin',
      ...session,
      proof: { kind: 'canonical_admin', userId: administrator, generation, ...session },
    }
    const name = teamName()
    const response = await request(app).post('/admin/teams').send({ name })
    expect(response.status).toBe(200)
    expect(await membersOf(name)).toEqual([
      { id: response.body.id, user_id: null, role: null, status: null },
    ])

    const displayName = `Admin ${randomUUID()}`
    const { userId } = await directory.provisionAdminDesktopWorkspace({
      controlAdminId: randomUUID(),
      email: `fixture-${randomUUID()}@example.test`,
      displayName,
      passwordHash: 'fixture',
      agentNames: [],
      contextIds: [],
      linkDesktopOperator: false,
    })
    expect(await membersOf(`${displayName} team`)).toEqual([
      { id: expect.any(String), user_id: userId, role: 'admin', status: 'active' },
    ])
  })

  // ── While the record changes ──────────────────────────────────────────────

  it('a creation that is under way ends before the record can become canonical', async () => {
    const person = await member()
    const name = teamName()
    // The new membership refers to the person, so the creation stops after it
    // has written the team.
    const holder = await owner.connect()
    sessions.push(holder)
    await holder.query('BEGIN')
    await holder.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [person.userId])
    const holderPid = await holder.query('SELECT pg_backend_pid() AS pid')
    const creation = creates(person, name)
    const creationPid = await waitingFor((holderPid.rows[0] as { pid: number }).pid)

    const change = await changeOfTheRecord()
    let changed = false
    const changing = change.lock().then(() => {
      changed = true
    })
    running.push(changing.catch(() => undefined))
    expect(await waitingFor(creationPid)).toBe(change.pid)
    expect(changed).toBe(false)

    await holder.query('ROLLBACK')
    await expectCreated(await creation, person, name)
    await changing
    await change.becomeCanonical()
    await change.commit()
    floorSays('canonical')
    expect(await creates(person, teamName())).toMatchObject(REFUSED)
  })

  it.each([
    ['becomes canonical', 'canonical', 'commit', REFUSED],
    ['becomes canonical before its floor', null, 'commit', UNVERIFIABLE],
    ['stays legacy after all', null, 'rollback', null],
  ] as const)(
    'a creation that begins during the change waits, and the record %s',
    async (_name, floor, end, refusal) => {
      const person = await member()
      const name = teamName()
      const before = await everythingOf(person)
      floorSays(floor)
      const change = await changeOfTheRecord()
      await change.lock()
      await change.becomeCanonical()

      const creation = creates(person, name)
      await waitingFor(change.pid)
      await change[end]()

      const answer = await creation
      if (refusal) {
        expect(answer).toMatchObject(refusal)
        expect(await everythingOf(person)).toEqual(before)
      } else {
        await expectCreated(answer, person, name)
      }
    }
  )
})
