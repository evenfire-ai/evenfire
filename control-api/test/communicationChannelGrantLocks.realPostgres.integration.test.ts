import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type ErrorRequestHandler } from 'express'
import bcrypt from 'bcryptjs'
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { Pool } from 'pg'
import request from 'supertest'
import { initDb } from '../src/db.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import type { UiAuthedRequest } from '../src/middleware/controlUIAuth.js'
import { createAdminRouter } from '../src/routes/admin/index.js'
import { resolveEffectiveUserAccessPolicy } from '../src/services/access/userAccessRuntimePolicy.js'
import { authenticatePasswordAndIssueSession } from '../src/services/auth/passwordSessionAuthentication.js'
import { createUserSession } from '../src/services/auth/userSessionService.js'
import {
  createAdminUser,
  getUserAgents,
  listUsersByAgent,
  passwordLoginData,
  retireDesktopUser,
  setUserAgents,
} from '../src/services/directory/index.js'
import { deleteManagedUserForUser } from '../src/services/directory/membership.js'
import { channelGrantDatabase as database } from './helpers/channelGrantDatabase.js'
import { createInMemoryResources, kubernetesError } from './helpers/inMemoryResources.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

vi.mock('../src/db.js', async importOriginal =>
  (await import('./helpers/channelGrantDatabase.js')).onTestDatabase(await importOriginal())
)

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

const AGENT = 'agent-a'
const OTHER_AGENT = 'agent-b'
const CONTEXT = 'context-a'
const WAIT_LIMIT_MS = 8_000

type Session = { pid: number; query: string }

/** Stops the code that reaches `hold` until the test calls `release`. */
function barrier() {
  let arrive!: () => void
  let release!: () => void
  const arrived = new Promise<void>(resolve => (arrive = resolve))
  const released = new Promise<void>(resolve => (release = resolve))
  const hold = async () => {
    arrive()
    await released
  }
  return { hold, arrived, release }
}

async function within<T>(work: Promise<T>, what: string): Promise<T> {
  const limit = new AbortController()
  const expired = sleep(WAIT_LIMIT_MS, undefined, { signal: limit.signal }).then(() => {
    throw new Error(`${what} did not happen within ${WAIT_LIMIT_MS} ms`)
  })
  try {
    return await Promise.race([work, expired])
  } finally {
    limit.abort()
    expired.catch(() => undefined) // The aborted timer; the race already has its result.
  }
}

describeRealPostgres('channel saves, grants, revokes and removals that overlap', () => {
  const cluster = createInMemoryResources()
  // No channel of this suite has stored credentials.
  const gateway = Object.assign(cluster.gateway, {
    getSecret: () => Promise.reject(kubernetesError(404)),
  })
  const databaseName = `channel_grant_locks_${randomBytes(6).toString('hex')}`
  let adminPool: Pool
  let testPool: Pool
  let observer: Pool
  let operatorSub: string
  let errorCodes: unknown[]
  let releases: Array<() => void>
  let started: Array<Promise<unknown>>
  let heldWrites: Map<string, () => Promise<void>>

  const recordErrorCode: ErrorRequestHandler = (err, _req, _res, next) => {
    errorCodes.push((err as { code?: unknown }).code)
    next(err)
  }
  const app = express()
  app.use(express.json())
  app.use((req: UiAuthedRequest, _res, next) => {
    req.adminAuth = { sub: operatorSub } as UiAuthedRequest['adminAuth']
    next()
  })
  app.use(createAdminRouter(gateway))
  app.use(recordErrorCode)
  app.use(clerumErrorHandler)

  beforeAll(async () => {
    const url = new URL(adminUrl!)
    url.pathname = `/${databaseName}`
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${databaseName}"`)
    testPool = new Pool({ connectionString: url.toString() })
    database.use(testPool)
    await initDb({ connect: () => testPool.connect() })
    observer = new Pool({ connectionString: url.toString() })
  }, 60_000)

  afterAll(async () => {
    try {
      if (observer) await endPoolAndWaitForClients(observer)
      if (testPool) await endPoolAndWaitForClients(testPool)
      if (!adminPool) return
      await waitForDatabaseConnectionsToClose(adminPool, databaseName)
      await adminPool.query(`DROP DATABASE IF EXISTS "${databaseName}"`)
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    // The events of the earlier cases stay in the database, so each case has its own operator.
    operatorSub = randomUUID()
    errorCodes = []
    releases = []
    started = []
    heldWrites = new Map()
    await database.reset()
    // The next password check must not wait for the pace of an earlier case.
    await observer.query('DELETE FROM password_verification_pace')
    cluster.reset()
    cluster.putHost(AGENT, { contextRef: CONTEXT })
    cluster.putHost(OTHER_AGENT)
    cluster.onCall = async call => {
      if (call.plural !== 'communicationchannels' || call.verb !== 'replace') return
      const hold = heldWrites.get(call.name!)
      heldWrites.delete(call.name!)
      await hold?.()
    }
  })

  // A failed case must not leave a transaction open: the next reset would wait for it.
  afterEach(async () => {
    for (const release of releases) release()
    await within(Promise.allSettled(started), 'the end of every started operation')
    expect(database.pendingHooks()).toEqual([])
    expect([...heldWrites.keys()]).toEqual([])
  })

  /** Runs an operation at once; supertest sends a request only when it is awaited. */
  function start<T>(work: PromiseLike<T>): Promise<T> {
    const running = Promise.resolve(work)
    running.catch(() => undefined) // The case that awaits it sees the rejection.
    started.push(running)
    return running
  }
  const finish = <T>(work: Promise<T>) => within(work, 'the end of an operation')

  function newBarrier() {
    const created = barrier()
    releases.push(created.release)
    return created
  }
  function holdChannelWrite(name: string) {
    const created = newBarrier()
    heldWrites.set(name, created.hold)
    return created
  }
  function holdStatement(moment: 'before' | 'after', matches: RegExp) {
    const created = newBarrier()
    database.on(moment, matches, created.hold)
    return created
  }
  const holdNextCommit = () => holdStatement('before', /^COMMIT$/)

  /** Transactions of this database that are open and run no statement. */
  async function openTransactions(): Promise<Session[]> {
    const result = await observer.query<Session>(
      `SELECT pid, query FROM pg_stat_activity
        WHERE datname = current_database() AND state = 'idle in transaction'`
    )
    return result.rows
  }
  async function onlyOpenTransaction(): Promise<number> {
    const open = await openTransactions()
    expect(open).toHaveLength(1)
    return open[0]!.pid
  }

  async function waitForSessions(what: string, sql: string, values: unknown[]): Promise<Session> {
    const deadline = Date.now() + WAIT_LIMIT_MS
    while (Date.now() < deadline) {
      const result = await observer.query<Session>(sql, values)
      if (result.rows[0]) return result.rows[0]
      await sleep(10)
    }
    throw new Error(`${what} within ${WAIT_LIMIT_MS} ms`)
  }
  const blockedBy = (pid: number, except: number[] = []) =>
    waitForSessions(
      `no session waited for backend ${pid}`,
      `SELECT pid, query FROM pg_stat_activity
        WHERE datname = current_database()
          AND $1::int = ANY(pg_blocking_pids(pid)) AND pid <> ALL($2::int[])`,
      [pid, except]
    )
  const anyBlocked = (except: number[]) =>
    waitForSessions(
      'no other session waited for a lock',
      `SELECT pid, query FROM pg_stat_activity
        WHERE datname = current_database()
          AND cardinality(pg_blocking_pids(pid)) > 0 AND pid <> ALL($1::int[])`,
      [except]
    )
  async function blockersOf(pid: number): Promise<number[]> {
    const result = await observer.query<{ pids: number[] }>(`SELECT pg_blocking_pids($1) AS pids`, [
      pid,
    ])
    return result.rows[0]!.pids
  }

  /** The table locks that a session holds on the four grant tables. */
  async function grantTableLocks(pid: number): Promise<string[]> {
    const result = await observer.query<{ held: string }>(
      `SELECT relation::regclass::text || ' ' || mode AS held
         FROM pg_locks
        WHERE pid = $1 AND granted AND locktype = 'relation'
          AND relation = ANY(ARRAY['user_agents', 'team_agents', 'user_contexts',
                                   'team_contexts']::regclass[])
     ORDER BY 1`,
      [pid]
    )
    return result.rows.map(row => row.held)
  }

  /** Another transaction with an uncommitted grant, which later inserts of that row wait for. */
  async function uncommittedGrant(kind: 'user' | 'team', id: string) {
    const client = await observer.connect()
    await client.query('BEGIN')
    await client.query(`INSERT INTO ${kind}_agents(${kind}_id, agent_name) VALUES ($1, $2)`, [
      id,
      AGENT,
    ])
    const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
    let undone: Promise<void> | undefined
    const undo = () => (undone ??= client.query('ROLLBACK').then(() => client.release()))
    releases.push(() => void started.push(undo()))
    return { pid: rows[0]!.pid, undo }
  }

  const list = (users: string[] = [], hostRef = AGENT) => ({
    hostRef,
    access: { mode: 'members', users, teams: [] as string[] },
  })
  const save = (name: string, stored: ReturnType<typeof list>, change: object) =>
    request(app)
      .put(`/admin/communication-channels/${name}`)
      .send({
        spec: { hostRef: stored.hostRef },
        accessChange: { base: { hostRef: stored.hostRef, ...stored.access }, ...change },
      })
  const open = (name = 'support', hostRef = AGENT) =>
    save(name, list([], hostRef), { access: { mode: 'workspace' } })
  const giveBatch = (userIds: string[], teamIds: string[] = []) =>
    request(app).post(`/admin/agents/${AGENT}/grants`).send({ userIds, teamIds })
  const saveMember = (userId: string, agentNames: string[], loaded: string[]) =>
    request(app)
      .put(`/admin/users/${userId}/agents`)
      .send({ agentNames, expectedCurrentAgentNames: loaded })
  const retire = (userId: string, actorId: string) =>
    retireDesktopUser(
      { kind: 'platform_user', desktopUserId: actorId },
      userId,
      'left the company',
      randomUUID(),
      null,
      { retainWithoutLinkHistory: true }
    )
  /** Without link history and with member sign-in off, removing a user deletes the row. */
  const remove = (userId: string, actorId: string) =>
    retireDesktopUser(
      { kind: 'platform_user', desktopUserId: actorId },
      userId,
      'left the company',
      randomUUID(),
      null
    )
  const storedMode = (name = 'support') =>
    (cluster.channelSpec(name)!.access as { mode: string }).mode
  const storedUsers = (name = 'support') =>
    (cluster.channelSpec(name)!.access as { users: string[] }).users

  describe('two grants of the same agent', () => {
    it('two channels opened at once both finish, whatever order each one reads the users in', async () => {
      const users = await database.addUsers(3)
      const [first, middle] = users
      cluster.putChannel('support', list())
      cluster.putChannel('sales', list())
      const write = holdChannelWrite('support')
      const gate = await uncommittedGrant('user', middle!)

      const support = start(open('support'))
      const supportPid = (await blockedBy(gate.pid)).pid
      // A row whose indexed role changes moves to the end of the table and of
      // its indexes, so the second save reads the last user first and the first last.
      const changeRole = `UPDATE users SET role = 'reviewer' WHERE id = $1`
      await observer.query(changeRole, [middle])
      await observer.query(changeRole, [first])
      const { rows } = await observer.query<{ id: string }>(
        `SELECT id::text AS id FROM users WHERE lifecycle_state = 'active'`
      )
      expect(rows.map(row => row.id)).toEqual([...users].reverse())
      const sales = start(open('sales'))
      const salesPid = (await anyBlocked([supportPid])).pid
      await gate.undo()

      await within(write.arrived, 'the channel write of the first save')
      expect(await onlyOpenTransaction()).toBe(supportPid)
      expect(await blockersOf(salesPid)).toEqual([supportPid])
      expect(cluster.channelCalls('replace')).toEqual(['support'])
      write.release()

      const answers = [await finish(support), await finish(sales)]
      expect(answers.map(res => res.status)).toEqual([200, 200])
      expect(answers.map(res => res.body.grantedEveryone.users)).toEqual([3, 0])
      expect(errorCodes).toEqual([])
      expect(await database.holders('user_agents', AGENT)).toEqual(users)
      expect(await database.holders('user_contexts', CONTEXT)).toEqual(users)
      expect([storedMode('support'), storedMode('sales')]).toEqual(['workspace', 'workspace'])
    })

    it.each(['user', 'team'] as const)(
      'two batches that name the same %ss in opposite orders both finish',
      async kind => {
        const ids =
          kind === 'user'
            ? await database.addUsers(3)
            : [await database.addTeam(), await database.addTeam(), await database.addTeam()].sort()
        const give = (subjects: string[]) =>
          kind === 'user' ? giveBatch(subjects) : giveBatch([], subjects)
        const gate = await uncommittedGrant(kind, ids[1]!)

        const forward = start(give(ids))
        const forwardPid = (await blockedBy(gate.pid)).pid
        const backward = start(give([...ids].reverse()))
        const backwardPid = (await anyBlocked([forwardPid])).pid
        const backwardWaitedFor = await blockersOf(backwardPid)
        await gate.undo()

        const answers = [await finish(forward), await finish(backward)]
        expect(errorCodes).toEqual([])
        expect(answers.map(res => res.status)).toEqual([200, 200])
        expect(backwardWaitedFor).toEqual([forwardPid])
        expect(await database.holders(`${kind}_agents`, AGENT)).toEqual(ids)
        expect(await database.holders(`${kind}_contexts`, CONTEXT)).toEqual(ids)
      }
    )

    it('two batches for different people do not wait for each other', async () => {
      const users = await database.addUsers(4)
      const teams = [await database.addTeam(), await database.addTeam()].sort()
      const commit = holdNextCommit()

      const held = start(giveBatch([users[0]!, users[2]!], [teams[0]!]))
      await within(commit.arrived, 'the commit of the first batch')
      const heldPid = await onlyOpenTransaction()
      const other = await finish(start(giveBatch([users[1]!, users[3]!], [teams[1]!])))

      expect(other.status).toBe(200)
      expect(await onlyOpenTransaction()).toBe(heldPid)
      expect(await database.holders('user_agents', AGENT)).toEqual([users[1], users[3]])
      expect(await grantTableLocks(heldPid)).toEqual([
        'team_agents RowExclusiveLock',
        'team_contexts RowExclusiveLock',
        'user_agents RowExclusiveLock',
        'user_contexts RowExclusiveLock',
      ])
      commit.release()
      expect((await finish(held)).status).toBe(200)
      expect(await database.holders('user_agents', AGENT)).toEqual(users)
      expect(await database.holders('team_agents', AGENT)).toEqual(teams)
    })

    it('two batches that write the same channel both leave their people in its list', async () => {
      const users = await database.addUsers(4)
      cluster.putChannel('support', list())
      const write = holdChannelWrite('support')

      const held = start(giveBatch(users.slice(0, 2)))
      await within(write.arrived, 'the channel write of the first batch')
      expect((await finish(start(giveBatch(users.slice(2))))).status).toBe(200)
      expect(storedUsers()).toEqual(users.slice(2))
      write.release()

      expect((await finish(held)).status).toBe(200)
      // The held write carried an old version, was refused and was made again.
      expect(cluster.channelCalls('replace')).toHaveLength(3)
      expect([...storedUsers()].sort()).toEqual(users)
      expect(await database.holders('user_agents', AGENT)).toEqual(users)
    })
  })

  describe('a grant that first writes the list channels', () => {
    it.each([
      ['a batch', (user: string, team: string) => giveBatch([user], [team])],
      ['the member page', (user: string) => saveMember(user, [AGENT], [])],
      [
        'the team page',
        (_user: string, team: string) =>
          request(app)
            .put(`/admin/teams/${team}/agents`)
            .send({ agentNames: [AGENT], expectedCurrentAgentNames: [] }),
      ],
      [
        'the users of an agent',
        (user: string) =>
          request(app)
            .put(`/admin/agents/${AGENT}/users`)
            .send({ userIds: [user] }),
      ],
      [
        'the teams of an agent',
        (_user: string, team: string) =>
          request(app)
            .put(`/admin/agents/${AGENT}/teams`)
            .send({ teamIds: [team] }),
      ],
    ])('%s has no transaction open while Kubernetes is written', async (_label, grant) => {
      const [user] = await database.addUsers(1)
      const team = await database.addTeam()
      cluster.putChannel('support', list())
      const write = holdChannelWrite('support')

      const granting = start(grant(user!, team))
      await within(write.arrived, 'the channel write')
      expect(await openTransactions()).toEqual([])
      expect(database.statements).not.toContain('BEGIN')
      write.release()

      expect((await finish(granting)).status).toBe(200)
      expect(database.statements).toContain('BEGIN')
      const holders = [
        ...(await database.holders('user_agents', AGENT)),
        ...(await database.holders('team_agents', AGENT)),
      ]
      expect(holders.length).toBeGreaterThan(0)
    })
  })

  describe('a revoke, or a save of the member page', () => {
    it('a revoke made while a channel is being opened waits, and the person ends without the agent', async () => {
      const users = await database.addUsers(3)
      const person = users[1]!
      await database.addGrant('user_agents', person, AGENT)
      cluster.putChannel('support', list())
      const write = holdChannelWrite('support')

      const opening = start(open())
      await within(write.arrived, 'the channel write')
      const holderPid = await onlyOpenTransaction()
      const revoking = start(saveMember(person, [], [AGENT]))
      const waiting = await blockedBy(holderPid)
      expect(waiting.query).toBe('LOCK TABLE user_agents IN SHARE ROW EXCLUSIVE MODE')
      write.release()

      expect((await finish(opening)).body.grantedEveryone).toEqual({ agent: AGENT, users: 2 })
      expect((await finish(revoking)).status).toBe(200)
      expect(await database.holders('user_agents', AGENT)).toEqual([users[0], users[2]])
    })

    it('a channel opened while a revoke is committing waits, and the person gets the agent back', async () => {
      const users = await database.addUsers(3)
      const person = users[1]!
      await database.addGrant('user_agents', person, AGENT)
      cluster.putChannel('support', list())
      const commit = holdNextCommit()

      const revoking = start(saveMember(person, [], [AGENT]))
      await within(commit.arrived, 'the commit of the revoke')
      const holderPid = await onlyOpenTransaction()
      const opening = start(open())
      expect((await blockedBy(holderPid)).query).toMatch(/^INSERT INTO user_agents/)
      expect(cluster.channelCalls('replace')).toEqual([])
      commit.release()

      expect((await finish(revoking)).status).toBe(200)
      expect((await finish(opening)).body.grantedEveryone).toEqual({ agent: AGENT, users: 3 })
      expect(await database.holders('user_agents', AGENT)).toEqual(users)
    })

    it('a revoke made while a batch names the person waits, and the revoke wins', async () => {
      const users = await database.addUsers(3)
      const person = users[1]!
      await database.addGrant('user_agents', person, AGENT)
      const commit = holdNextCommit()

      const granting = start(giveBatch(users))
      await within(commit.arrived, 'the commit of the batch')
      const holderPid = await onlyOpenTransaction()
      const revoking = start(saveMember(person, [], [AGENT]))
      await blockedBy(holderPid)
      commit.release()

      expect((await finish(granting)).status).toBe(200)
      expect((await finish(revoking)).status).toBe(200)
      expect(await database.holders('user_agents', AGENT)).toEqual([users[0], users[2]])
    })

    it('a batch that names a person whose revoke is committing waits, and the batch wins', async () => {
      const users = await database.addUsers(3)
      const person = users[1]!
      await database.addGrant('user_agents', person, AGENT)
      const commit = holdNextCommit()

      const revoking = start(saveMember(person, [], [AGENT]))
      await within(commit.arrived, 'the commit of the revoke')
      const holderPid = await onlyOpenTransaction()
      const granting = start(giveBatch(users))
      await blockedBy(holderPid)
      commit.release()

      expect((await finish(revoking)).status).toBe(200)
      expect((await finish(granting)).status).toBe(200)
      expect(await database.holders('user_agents', AGENT)).toEqual(users)
    })

    it('a member page loaded before a batch gets 412 and removes nothing', async () => {
      const [person] = await database.addUsers(1)
      const commit = holdNextCommit()

      const granting = start(giveBatch([person!]))
      await within(commit.arrived, 'the commit of the batch')
      const holderPid = await onlyOpenTransaction()
      const saving = start(saveMember(person!, [OTHER_AGENT], []))
      await blockedBy(holderPid)
      commit.release()

      expect((await finish(granting)).status).toBe(200)
      expect((await finish(saving)).status).toBe(412)
      expect(await getUserAgents(person!)).toEqual({ userId: person, agentNames: [AGENT] })
    })
  })

  describe('a member who is retired', () => {
    it.each([
      ['a channel is being opened', () => open()],
      [
        'a channel save grants them',
        (person: string) =>
          save('support', list(), {
            access: { mode: 'members', users: [person], teams: [] },
            grantUsers: [person],
          }),
      ],
    ])('waits while %s, and both finish', async (_label, saveChannel) => {
      const [actor, person] = await database.addUsers(2)
      cluster.putChannel('support', list())
      const write = holdChannelWrite('support')

      const saving = start(saveChannel(person!))
      await within(write.arrived, 'the channel write')
      const holderPid = await onlyOpenTransaction()
      const retiring = start(retire(person!, actor!))
      expect((await blockedBy(holderPid)).query).toMatch(/FOR UPDATE/)
      write.release()

      expect((await finish(saving)).status).toBe(200)
      expect((await finish(retiring)).outcome).toBe('retired')
      // The save gave the person the agent, and the removal ended that grant.
      expect(await database.grantEvents(`agent:${AGENT}`, operatorSub)).toContain(person)
      expect(await database.holders('user_agents', AGENT)).not.toContain(person)
      expect(await database.holders('user_contexts', CONTEXT)).not.toContain(person)
      expect((await getUserAgents(person!)).agentNames).toEqual([])
      expect((await listUsersByAgent(AGENT)).map(user => user.id)).not.toContain(person)
    })

    it.each([
      ['a channel that is opened', (_users: string[]) => open()],
      ['a batch that names them', (users: string[]) => giveBatch(users)],
    ])('makes %s wait for the retirement, and both finish', async (_label, grant) => {
      const users = await database.addUsers(3)
      const person = users[1]!
      cluster.putChannel('support', list())
      const commit = holdNextCommit()

      const retiring = start(retire(person, users[0]!))
      await within(commit.arrived, 'the commit of the retirement')
      const holderPid = await onlyOpenTransaction()
      const granting = start(grant(users))
      expect((await blockedBy(holderPid)).query).toMatch(/^INSERT INTO user_agents/)
      commit.release()

      expect((await finish(retiring)).outcome).toBe('retired')
      expect((await finish(granting)).status).toBe(200)
      expect(await database.holders('user_agents', AGENT)).toEqual(users)
      expect((await getUserAgents(person)).agentNames).toEqual([])
      expect((await listUsersByAgent(AGENT)).map(user => user.id).sort()).toEqual([
        users[0],
        users[2],
      ])
    })
  })

  describe('a member who removes another while a channel is being opened', () => {
    /**
     * The removal locks both members in id order. The save inserts the agent for
     * the second one only, because the first already holds it, and then the
     * Context for both: each side holds what the other needs next.
     */
    async function crossRemovalWithOpening() {
      const [manager, target] = await database.addUsers(2)
      const team = await database.addTeam()
      await observer.query(
        `INSERT INTO team_members(team_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
        [team, manager, target]
      )
      await database.addGrant('user_agents', manager!, AGENT)
      cluster.putChannel('support', list())
      const agentRows = holdStatement('after', /INSERT INTO user_agents/)
      const idempotencyKey = randomUUID()
      const removeTarget = () =>
        deleteManagedUserForUser(manager!, target!, {
          reason: 'left the company',
          idempotencyKey,
          requestId: null,
        })

      const opening = start(open())
      await within(agentRows.arrived, 'the agent rows of the save')
      const savePid = await onlyOpenTransaction()
      const removing = start(removeTarget())
      const removalPid = (await blockedBy(savePid)).pid
      const outcomeOfRemoval = removing.then(
        result => ({ result, code: undefined, sqlState: undefined }),
        (error: { code?: unknown; cause?: { code?: unknown } }) => ({
          result: undefined,
          code: error.code,
          sqlState: error.cause?.code,
        })
      )
      return {
        manager: manager!,
        target: target!,
        opening,
        outcomeOfRemoval,
        removalPid,
        removeTarget,
        release: agentRows.release,
      }
    }

    it('the save is rolled back before it writes the channel, and saving again completes', async () => {
      const crossed = await crossRemovalWithOpening()
      // PostgreSQL looks for a deadlock once per wait. When the removal has
      // already looked, the side that closes the circle is the one that ends.
      await waitForSessions(
        'the removal did not pass its deadlock check',
        `SELECT pid, '' AS query FROM pg_locks
          WHERE pid = $1 AND NOT granted
            AND clock_timestamp() - waitstart > 2 * current_setting('deadlock_timeout')::interval`,
        [crossed.removalPid]
      )
      crossed.release()

      expect((await finish(crossed.opening)).status).toBe(500)
      expect(errorCodes).toEqual(['40P01'])
      expect((await finish(crossed.outcomeOfRemoval)).result).toMatchObject({
        outcome: { outcome: 'deleted' },
      })
      expect(cluster.channelCalls('replace')).toEqual([])
      expect(storedMode()).toBe('members')
      expect(await database.holders('user_agents', AGENT)).toEqual([crossed.manager])
      expect(await database.holders('user_contexts', CONTEXT)).toEqual([])
      expect(await database.grantEvents(`agent:${AGENT}`, operatorSub)).toEqual([])

      expect((await finish(start(open()))).status).toBe(200)
      expect(storedMode()).toBe('workspace')
      expect(await database.holders('user_contexts', CONTEXT)).toEqual([crossed.manager])
    })

    it('released at once, one side is rolled back whole and repeating it completes', async () => {
      const crossed = await crossRemovalWithOpening()
      crossed.release()

      const opened = await finish(crossed.opening)
      const removed = await finish(crossed.outcomeOfRemoval)
      const saveLost = opened.status === 500
      expect([...errorCodes, removed.sqlState].filter(code => code !== undefined)).toEqual([
        '40P01',
      ])
      expect(removed.code).toBe(saveLost ? undefined : 'removal_busy')
      expect(storedMode()).toBe(saveLost ? 'members' : 'workspace')
      const { rows } = await observer.query(`SELECT 1 FROM users WHERE id = $1`, [crossed.target])
      expect(rows).toHaveLength(saveLost ? 0 : 1)
      expect(await database.holders('user_agents', AGENT)).toEqual(
        saveLost ? [crossed.manager] : [crossed.manager, crossed.target]
      )

      if (saveLost) expect((await finish(start(open()))).status).toBe(200)
      else {
        expect(await finish(start(crossed.removeTarget()))).toMatchObject({
          outcome: { outcome: 'deleted' },
        })
      }
      expect(storedMode()).toBe('workspace')
      expect(await database.holders('user_agents', AGENT)).toEqual([crossed.manager])
      expect(await database.holders('user_contexts', CONTEXT)).toEqual([crossed.manager])
    })
  })

  describe('a user who is deleted', () => {
    it('waits while a channel is being opened, and the new grant goes with the user', async () => {
      const [actor, person] = await database.addUsers(2)
      cluster.putChannel('support', list())
      const write = holdChannelWrite('support')

      const opening = start(open())
      await within(write.arrived, 'the channel write')
      const holderPid = await onlyOpenTransaction()
      const removing = start(remove(person!, actor!))
      await blockedBy(holderPid)
      write.release()

      expect((await finish(opening)).body.grantedEveryone).toEqual({ agent: AGENT, users: 2 })
      expect((await finish(removing)).outcome).toBe('deleted')
      expect(await database.holders('user_agents', AGENT)).toEqual([actor])
      expect(await database.holders('user_contexts', CONTEXT)).toEqual([actor])
    })

    it('fails a channel being opened with nothing written, and saving again completes', async () => {
      const users = await database.addUsers(3)
      cluster.putChannel('support', list())
      const commit = holdNextCommit()

      const removing = start(remove(users[2]!, users[0]!))
      await within(commit.arrived, 'the commit of the deletion')
      const holderPid = await onlyOpenTransaction()
      const opening = start(open())
      expect((await blockedBy(holderPid)).query).toMatch(/^INSERT INTO user_agents/)
      commit.release()

      expect((await finish(removing)).outcome).toBe('deleted')
      expect((await finish(opening)).status).toBe(500)
      expect(errorCodes).toEqual(['23503'])
      expect(cluster.channelCalls('replace')).toEqual([])
      expect(storedMode()).toBe('members')
      expect(await database.holders('user_agents', AGENT)).toEqual([])

      expect((await finish(start(open()))).status).toBe(200)
      expect(await database.holders('user_agents', AGENT)).toEqual(users.slice(0, 2))
    })

    it('fails a whole batch, whose list entries stay, and trying again names the user', async () => {
      const users = await database.addUsers(3)
      const deleted = users[2]!
      cluster.putChannel('support', list())
      const commit = holdNextCommit()

      const removing = start(remove(deleted, users[0]!))
      await within(commit.arrived, 'the commit of the deletion')
      const holderPid = await onlyOpenTransaction()
      const granting = start(giveBatch(users))
      expect((await blockedBy(holderPid)).query).toMatch(/^INSERT INTO user_agents/)
      commit.release()

      expect((await finish(removing)).outcome).toBe('deleted')
      expect((await finish(granting)).status).toBe(500)
      expect(errorCodes).toEqual(['23503'])
      expect(await database.holders('user_agents', AGENT)).toEqual([])
      expect(await database.holders('user_contexts', CONTEXT)).toEqual([])
      expect(await database.grantEvents(`agent:${AGENT}`, operatorSub)).toEqual([])
      expect(storedUsers()).toEqual(users)

      const again = await finish(start(giveBatch(users)))
      expect(again.status).toBe(422)
      expect(again.body).toEqual({
        error: 'access_subject_not_found',
        userIds: [deleted],
        teamIds: [],
      })
    })
  })

  describe('other requests while a channel is being opened', () => {
    it('sign-ins and the permission events of other requests are not blocked', async () => {
      const [person, other] = await database.addUsers(2)
      const email = `${person}@example.test`
      const password = `fixture-${randomUUID()}`
      await observer.query(`UPDATE users SET password_hash = $2 WHERE id = $1`, [
        person,
        await bcrypt.hash(password, 12),
      ])
      cluster.putChannel('support', list())
      const write = holdChannelWrite('support')

      const opening = start(open())
      await within(write.arrived, 'the channel write')
      const savePid = await onlyOpenTransaction()
      expect(await grantTableLocks(savePid)).toEqual([
        'user_agents RowExclusiveLock',
        'user_contexts RowExclusiveLock',
      ])

      // This sign-in locks the user row FOR NO KEY UPDATE.
      const signIn = authenticatePasswordAndIssueSession({
        email,
        password,
        contract: 'v1',
        policy: await resolveEffectiveUserAccessPolicy(),
      })
      expect(await finish(start(signIn))).toMatchObject({
        user: { id: person },
        issued: { contract: 'v1', token: expect.any(String) },
      })
      const session = { userId: person!, email, authenticationMethods: ['pwd'] }
      await finish(start(createUserSession(session)))
      await finish(start(setUserAgents(other!, [OTHER_AGENT], operatorSub)))
      expect(await database.grantEvents(`agent:${OTHER_AGENT}`, operatorSub)).toEqual([other])

      // All of that committed while the save was still open.
      expect(await onlyOpenTransaction()).toBe(savePid)
      expect(await database.holders('user_agents', AGENT)).toEqual([])
      write.release()
      expect((await finish(opening)).status).toBe(200)
      expect(await database.holders('user_agents', AGENT)).toEqual([person, other])
    })

    it('a password sign-in is not blocked', async () => {
      const [person, other] = await database.addUsers(2)
      const email = `${person}@example.test`
      const password = `fixture-${randomUUID()}`
      await observer.query(`UPDATE users SET password_hash = $2 WHERE id = $1`, [
        person,
        await bcrypt.hash(password, 12),
      ])
      cluster.putChannel('support', list())
      const write = holdChannelWrite('support')

      const opening = start(open())
      await within(write.arrived, 'the channel write')
      const savePid = await onlyOpenTransaction()
      const signedIn = await finish(start(passwordLoginData({ email, password })))

      expect(signedIn).toMatchObject({ user: { id: person, email } })
      const sharedUserLocks = database.statements.filter(sql =>
        /FROM users\s+WHERE id = \$1 AND email = \$2 FOR SHARE/.test(sql)
      )
      expect(sharedUserLocks.length).toBeGreaterThan(0)
      expect(await onlyOpenTransaction()).toBe(savePid)
      expect(await database.holders('user_agents', AGENT)).toEqual([])
      write.release()
      expect((await finish(opening)).status).toBe(200)
      expect(await database.holders('user_agents', AGENT)).toEqual([person, other])
    })

    it('a user created behind a member save that waits for the channel write gets the open agents', async () => {
      const users = await database.addUsers(2)
      const person = users[0]!
      await database.addGrant('user_agents', person, AGENT)
      cluster.putHost('agent-c')
      cluster.putChannel('support', list())
      cluster.putChannel('sales', { hostRef: OTHER_AGENT, access: { mode: 'workspace' } })
      const write = holdChannelWrite('support')

      const opening = start(open())
      await within(write.arrived, 'the channel write')
      const holderPid = await onlyOpenTransaction()
      const member = start(saveMember(person, [AGENT, 'agent-c'], [AGENT]))
      const memberPid = (await blockedBy(holderPid)).pid
      const email = `${randomUUID()}@example.test`
      const creating = start(createAdminUser({ gateway, operatorSub, email, name: 'new member' }))
      const queued = await blockedBy(memberPid)
      expect(queued.query).toMatch(/^INSERT INTO user_agents/)
      expect(await blockersOf(queued.pid)).toEqual([memberPid])
      write.release()

      expect((await finish(opening)).body.grantedEveryone).toEqual({ agent: AGENT, users: 1 })
      expect((await finish(member)).status).toBe(200)
      const created = await finish(creating)
      expect(errorCodes).toEqual([])
      expect((await getUserAgents(created.id)).agentNames).toEqual([OTHER_AGENT])
      expect(await database.grantEvents(`agent:${OTHER_AGENT}`, operatorSub)).toEqual([created.id])
      expect(await database.holders('user_agents', AGENT)).toEqual(users)
      expect(await database.holders('user_agents', 'agent-c')).toEqual([person])
    })

    it('a member save waits for the channel write, another opening waits behind it, and all finish', async () => {
      const users = await database.addUsers(3)
      const person = users[0]!
      await database.addGrant('user_agents', person, AGENT)
      cluster.putHost('agent-c')
      cluster.putChannel('support', list())
      cluster.putChannel('sales', list([], OTHER_AGENT))
      const write = holdChannelWrite('support')

      const support = start(open('support'))
      await within(write.arrived, 'the channel write')
      const supportPid = await onlyOpenTransaction()
      const member = start(saveMember(person, [AGENT, 'agent-c'], [AGENT]))
      const memberPid = (await blockedBy(supportPid)).pid
      const sales = start(open('sales', OTHER_AGENT))
      const queued = await blockedBy(memberPid)
      expect(queued.query).toMatch(/^INSERT INTO user_agents/)
      expect(await blockersOf(queued.pid)).toEqual([memberPid])
      write.release()

      expect((await finish(support)).body.grantedEveryone).toEqual({ agent: AGENT, users: 2 })
      expect((await finish(member)).status).toBe(200)
      expect((await finish(sales)).body.grantedEveryone).toEqual({ agent: OTHER_AGENT, users: 3 })
      expect(await database.holders('user_agents', AGENT)).toEqual(users)
      expect(await database.holders('user_agents', OTHER_AGENT)).toEqual(users)
      expect(await database.holders('user_agents', 'agent-c')).toEqual([person])
    })
  })
})
