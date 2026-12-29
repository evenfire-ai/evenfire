import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { Pool } from 'pg'
import request from 'supertest'
import { initDb } from '../src/db.js'
import { channelGrantDatabase as database } from './helpers/channelGrantDatabase.js'
import { channelSaveCluster, kubernetesError } from './helpers/channelSaveCluster.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

vi.mock('../src/db.js', async importOriginal =>
  (await import('./helpers/channelGrantDatabase.js')).onTestDatabase(await importOriginal())
)

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

const AGENT = 'agent-a'
const CONTEXT = 'context-a'
const SECRET = 'cc-support-credentials'
const CREDENTIALS = { credentials: { 'telegram-bot-token': 'fixture-token' } }

describeRealPostgres('a save that opens a channel, on real PostgreSQL', () => {
  const databaseName = `channel_grant_everyone_${randomBytes(6).toString('hex')}`
  let adminPool: Pool
  let testPool: Pool
  let cluster: ReturnType<typeof channelSaveCluster>
  let users: string[]

  beforeAll(async () => {
    const url = new URL(adminUrl!)
    url.pathname = `/${databaseName}`
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${databaseName}"`)
    testPool = new Pool({ connectionString: url.toString() })
    database.use(testPool)
    await initDb({ connect: () => testPool.connect() })
  }, 60_000)

  afterAll(async () => {
    try {
      if (testPool) await endPoolAndWaitForClients(testPool)
      if (!adminPool) return
      await waitForDatabaseConnectionsToClose(adminPool, databaseName)
      await adminPool.query(`DROP DATABASE IF EXISTS "${databaseName}"`)
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    await database.reset()
    cluster = channelSaveCluster()
    cluster.addHost(AGENT, CONTEXT)
    cluster.addHost('agent-without-context')
  })

  const listChannel = (list: { users: string[]; teams: string[] }, hostRef = AGENT) => ({
    hostRef,
    access: { mode: 'members', ...list },
  })
  const open = (stored: ReturnType<typeof listChannel>) =>
    request(cluster.app())
      .put('/admin/communication-channels/support')
      .send({
        spec: { hostRef: stored.hostRef },
        accessChange: {
          base: { hostRef: stored.hostRef, ...stored.access },
          access: { mode: 'workspace' },
        },
      })
  const create = (extra: object = {}, hostRef = AGENT) =>
    request(cluster.app())
      .post('/admin/communication-channels')
      .send({
        metadata: { name: 'support' },
        spec: { hostRef, access: { mode: 'workspace' } },
        ...extra,
      })
  const events = (target: string) => database.grantEvents(target, cluster.adminSub)

  describe('rows and events', () => {
    it('grants the agent and its Context to each of 250 active users, with one event per row', async () => {
      users = await database.addUsers(250)
      const [holder, holderWithoutContext, contextOnly, retirer] = users
      const [retired] = await database.addUsers(1)
      await database.retireUser(retired!, retirer!)
      await database.addGrant('user_agents', holder!, AGENT)
      await database.addGrant('user_contexts', holder!, CONTEXT)
      await database.addGrant('user_agents', holderWithoutContext!, AGENT)
      await database.addGrant('user_contexts', contextOnly!, CONTEXT)
      const stored = listChannel({ users: [holder!], teams: [] })
      cluster.addChannel('support', stored)
      expect(await database.holders('user_agents', AGENT)).toHaveLength(2)

      const res = await open(stored)

      expect(res.status).toBe(200)
      expect(res.body.grantedEveryone).toEqual({ agent: AGENT, users: 248 })
      expect(await database.holders('user_agents', AGENT)).toEqual(users)
      expect(await database.holders('user_contexts', CONTEXT)).toEqual(users)
      expect(await events(`agent:${AGENT}`)).toEqual(
        users.filter(id => id !== holder && id !== holderWithoutContext)
      )
      expect(await events(`context:${CONTEXT}`)).toEqual(
        users.filter(id => id !== holder && id !== contextOnly)
      )
      expect(await database.grantDate(holder!, AGENT)).toBe('2020-01-01T00:00:00.000Z')
      expect(cluster.calls.filter(call => call.startsWith('replace'))).toHaveLength(1)
      expect(cluster.calls.filter(call => call === `get hosts/${AGENT}`)).toHaveLength(1)
    })

    it('writes no Context row for an agent whose Host has no Context', async () => {
      users = await database.addUsers(3)
      const res = await create({}, 'agent-without-context')
      expect(res.status).toBe(201)
      expect(res.body.grantedEveryone).toEqual({ agent: 'agent-without-context', users: 3 })
      expect(await database.holders('user_agents', 'agent-without-context')).toEqual(users)
      const contextInserts = database.statements.filter(sql => sql.includes('user_contexts'))
      expect(contextInserts).toEqual([])
    })

    it('an ordinary save leaves a removed person out, and opening again grants them', async () => {
      users = await database.addUsers(3)
      await create(CREDENTIALS).expect(201)
      await database.revokeAgent(users[0]!, AGENT)
      const others = users.slice(1)

      const save = (body: object) =>
        request(cluster.app()).put('/admin/communication-channels/support').send(body)
      await save({ spec: { hostRef: AGENT }, accessChange: {} }).expect(200)
      await save({ spec: { hostRef: AGENT, access: { mode: 'workspace' } } }).expect(200)
      expect(await database.holders('user_agents', AGENT)).toEqual(others)

      const restricted = listChannel({ users: others, teams: [] })
      await save({
        spec: { hostRef: AGENT },
        accessChange: {
          base: { hostRef: AGENT, mode: 'workspace', users: [], teams: [] },
          access: restricted.access,
        },
      }).expect(200)
      expect(await database.holders('user_agents', AGENT)).toEqual(others)

      const res = await open(restricted)
      expect(res.body.grantedEveryone).toEqual({ agent: AGENT, users: 1 })
      expect(await database.holders('user_agents', AGENT)).toEqual(users)
    })
  })

  describe('failure points', () => {
    const LIST = { users: [] as string[], teams: [] as string[] }
    const STORED = listChannel(LIST)
    const OPEN = { hostRef: AGENT, access: { mode: 'workspace', ...LIST } }
    const fail = (message: string) => () => {
      throw new Error(message)
    }

    beforeEach(async () => {
      users = await database.addUsers(3)
    })

    /** Nobody was granted, and the step that was to fail was reached. */
    async function expectNobodyGranted(): Promise<void> {
      expect(database.pendingHooks()).toEqual([])
      expect(cluster.pendingHooks()).toEqual([])
      expect(database.statements.some(sql => sql.includes('INSERT INTO user_agents'))).toBe(true)
      expect(await database.holders('user_agents', AGENT)).toEqual([])
      expect(await database.holders('user_contexts', CONTEXT)).toEqual([])
      expect(await events(`agent:${AGENT}`)).toEqual([])
    }
    const kubernetesWrites = () => cluster.calls.filter(call => /^(create|replace) /.test(call))

    it.each([
      ['an insert', /INSERT INTO user_agents/],
      ['the second insert', /INSERT INTO user_contexts/],
      ['the event append', /administrative_events/],
    ])('%s fails: nothing reaches Kubernetes', async (_step, statement) => {
      cluster.addChannel('support', STORED)
      database.on('before', statement, fail('injected statement failure'))
      const res = await open(STORED)
      expect(res.status).toBe(500)
      expect(kubernetesWrites()).toEqual([])
      expect(cluster.spec('support')).toEqual(STORED)
      await expectNobodyGranted()
    })

    it('the channel changes before the write: 409 and nobody is granted', async () => {
      cluster.addChannel('support', STORED)
      const changed = listChannel({ users: [users[0]!], teams: [] })
      cluster.on('replace', 'before', () => cluster.setSpec('support', changed))
      const res = await open(STORED)
      expect(res.status).toBe(409)
      expect(res.body).toEqual({ error: 'conflict', reason: 'resource_changed' })
      expect(kubernetesWrites()).toEqual(['replace support'])
      expect(cluster.spec('support')).toEqual(changed)
      await expectNobodyGranted()
    })

    it.each([
      [422, 422],
      [503, 500],
    ])('Kubernetes refuses the write with %i: answers %i', async (status, answered) => {
      cluster.addChannel('support', STORED)
      cluster.on('replace', 'before', () => {
        throw kubernetesError(status, 'injected refusal')
      })
      expect((await open(STORED)).status).toBe(answered)
      expect(cluster.spec('support')).toEqual(STORED)
      await expectNobodyGranted()
    })

    it.each([
      ['without credentials', {}],
      ['with credentials', CREDENTIALS],
    ])('Kubernetes refuses a create %s: no channel and no Secret', async (_title, extra) => {
      cluster.on('create', 'before', () => {
        throw kubernetesError(422, 'injected refusal')
      })
      expect((await create(extra)).status).toBe(422)
      expect(cluster.spec('support')).toBeUndefined()
      expect(cluster.secret(SECRET)).toBeUndefined()
      await expectNobodyGranted()
    })

    it('the session ends idle before the write: nothing reaches Kubernetes', async () => {
      cluster.addChannel('support', STORED)
      database.setIdleTimeout(200)
      database.on('before', /^SELECT 1$/, () => sleep(800))
      expect((await open(STORED)).status).toBe(500)
      expect(kubernetesWrites()).toEqual([])
      expect(cluster.spec('support')).toEqual(STORED)
      await expectNobodyGranted()
    })

    it('the session ends idle during the write: the stored channel is put back', async () => {
      cluster.addChannel('support', STORED)
      database.setIdleTimeout(200)
      let duringWrite: unknown
      cluster.on('replace', 'after', async () => {
        duringWrite = cluster.spec('support')
        await sleep(800)
      })
      expect((await open(STORED)).status).toBe(500)
      expect(duringWrite).toEqual(OPEN)
      expect(cluster.spec('support')).toEqual(STORED)
      await expectNobodyGranted()
    })

    it('the commit is refused: the stored channel is put back, and saving again completes', async () => {
      cluster.addChannel('support', STORED)
      database.on('before', /^COMMIT$/, fail('injected commit failure'))
      expect((await open(STORED)).status).toBe(500)
      expect(kubernetesWrites()).toEqual(['replace support', 'replace support'])
      expect(cluster.spec('support')).toEqual(STORED)
      await expectNobodyGranted()

      const again = await open(STORED)
      expect(again.status).toBe(200)
      expect(again.body.grantedEveryone).toEqual({ agent: AGENT, users: 3 })
      expect(await database.holders('user_agents', AGENT)).toEqual(users)
    })

    it.each([
      ['without credentials', {}],
      ['with credentials', CREDENTIALS],
    ])('the commit of a create %s is refused: no channel and no Secret', async (_title, extra) => {
      database.on('before', /^COMMIT$/, fail('injected commit failure'))
      expect((await create(extra)).status).toBe(500)
      expect(cluster.calls).toContain('create support')
      expect(cluster.calls).toContain('delete support')
      expect(cluster.spec('support')).toBeUndefined()
      expect(cluster.secret(SECRET)).toBeUndefined()
      await expectNobodyGranted()
      await create(extra).expect(201)
      expect(await database.holders('user_agents', AGENT)).toEqual(users)
    })

    it('the commit and the restore fail: open and nobody granted, until restricted and opened again', async () => {
      cluster.addChannel('support', STORED)
      database.on('before', /^COMMIT$/, () => {
        cluster.on('replace', 'before', () => {
          throw kubernetesError(503, 'injected restore failure')
        })
        throw new Error('injected commit failure')
      })
      expect((await open(STORED)).status).toBe(500)
      expect(cluster.spec('support')).toEqual(OPEN)
      await expectNobodyGranted()

      await request(cluster.app())
        .put('/admin/communication-channels/support')
        .send({
          spec: { hostRef: AGENT },
          accessChange: { base: { hostRef: AGENT, ...OPEN.access }, access: STORED.access },
        })
        .expect(200)
      await open(STORED).expect(200)
      expect(await database.holders('user_agents', AGENT)).toEqual(users)
    })

    it('the write is applied but its answer is lost: open and nobody granted', async () => {
      cluster.addChannel('support', STORED)
      cluster.on('replace', 'after', () => {
        throw kubernetesError(503, 'injected lost answer')
      })
      expect((await open(STORED)).status).toBe(500)
      expect(cluster.spec('support')).toEqual(OPEN)
      expect(kubernetesWrites()).toEqual(['replace support'])
      await expectNobodyGranted()
    })

    it.each([
      [
        'the answer of the create is lost',
        () =>
          cluster.on('create', 'after', () => {
            throw kubernetesError(503, 'injected lost answer')
          }),
      ],
      [
        'the commit and the removal of the channel fail',
        () => {
          database.on('before', /^COMMIT$/, fail('injected commit failure'))
          cluster.on('delete', 'before', () => {
            throw kubernetesError(503, 'injected removal failure')
          })
        },
      ],
    ])(
      '%s: the channel stays without its Secret, and can be deleted and created',
      async (_t, inject) => {
        inject()
        expect((await create(CREDENTIALS)).status).toBe(500)
        expect(cluster.spec('support')).toMatchObject({
          access: { mode: 'workspace' },
          credentialsSecretRef: { name: SECRET },
        })
        expect(cluster.secret(SECRET)).toBeUndefined()
        await expectNobodyGranted()

        await request(cluster.app()).delete('/admin/communication-channels/support').expect(200)
        expect(cluster.spec('support')).toBeUndefined()
        await create(CREDENTIALS).expect(201)
        expect(cluster.secret(SECRET)).toBeDefined()
        expect(await database.holders('user_agents', AGENT)).toEqual(users)
      }
    )

    it('the commit is applied but its answer is lost: everyone is granted and the channel is put back', async () => {
      cluster.addChannel('support', STORED)
      database.on('after', /^COMMIT$/, fail('injected lost answer'))
      expect((await open(STORED)).status).toBe(500)
      expect(database.pendingHooks()).toEqual([])
      expect(cluster.spec('support')).toEqual(STORED)
      expect(await database.holders('user_agents', AGENT)).toEqual(users)

      const again = await open(STORED)
      expect(again.body.grantedEveryone).toEqual({ agent: AGENT, users: 0 })
      expect(cluster.spec('support')).toEqual(OPEN)
      expect(await events(`agent:${AGENT}`)).toEqual(users)
    })
  })
})
