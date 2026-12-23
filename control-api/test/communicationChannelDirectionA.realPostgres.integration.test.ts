import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { initDb } from '../src/db.js'
import { channelGrantDatabase as database } from './helpers/channelGrantDatabase.js'
import { channelSaveCluster } from './helpers/channelSaveCluster.js'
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

type List = { users: string[]; teams: string[] }

describeRealPostgres('giving the agent from the list of a channel, on real PostgreSQL', () => {
  const databaseName = `channel_grant_listed_${randomBytes(6).toString('hex')}`
  let adminPool: Pool
  let testPool: Pool
  let cluster: ReturnType<typeof channelSaveCluster>
  let holder: string
  let person: string
  let team: string
  let stored: { hostRef: string; access: { mode: string } & List }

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
    ;[holder, person] = (await database.addUsers(2)) as [string, string]
    team = await database.addTeam()
    await database.addGrant('user_agents', holder, AGENT)
    await database.addGrant('user_contexts', holder, CONTEXT)
    stored = { hostRef: AGENT, access: { mode: 'members', users: [holder], teams: [] } }
    cluster.addChannel('support', stored)
    cluster.addChannel('other', stored)
  })

  const save = (list: List, grants: { grantUsers?: string[]; grantTeams?: string[] }) =>
    request(cluster.app())
      .put('/admin/communication-channels/support')
      .send({
        spec: { hostRef: AGENT },
        accessChange: {
          base: { hostRef: AGENT, ...stored.access },
          access: { mode: 'members', ...list },
          ...grants,
        },
      })
  const events = (target: string) => database.grantEvents(target, cluster.adminSub)
  const kubernetesWrites = () => cluster.calls.filter(call => !call.startsWith('get '))

  it('writes the entries and the grants of the marked person and team in one save', async () => {
    const list = { users: [holder, person], teams: [team] }
    const res = await save(list, { grantUsers: [person], grantTeams: [team] })

    expect(res.status).toBe(200)
    expect(res.body.accessChangeApplied).toBe(true)
    expect(res.body).not.toHaveProperty('grantedEveryone')
    expect(cluster.spec('support')!.access).toEqual({ mode: 'members', ...list })
    expect(await database.holders('user_agents', AGENT)).toEqual([holder, person].sort())
    expect(await database.holders('user_contexts', CONTEXT)).toEqual([holder, person].sort())
    expect(await database.holders('team_agents', AGENT)).toEqual([team])
    expect(await database.holders('team_contexts', CONTEXT)).toEqual([team])
    expect(await events(`agent:${AGENT}`)).toEqual([person, team].sort())
    expect(await events(`context:${CONTEXT}`)).toEqual([person, team].sort())
    // Only this channel is written.
    expect(kubernetesWrites()).toEqual(['replace support'])
    expect(cluster.spec('other')).toEqual(stored)
  })

  it('adds only the Context for a person who got the agent meanwhile', async () => {
    await database.addGrant('user_agents', person, AGENT)
    const res = await save({ users: [holder, person], teams: [] }, { grantUsers: [holder, person] })
    expect(res.status).toBe(200)
    expect(await database.grantDate(person, AGENT)).toBe('2020-01-01T00:00:00.000Z')
    expect(await events(`agent:${AGENT}`)).toEqual([])
    expect(await database.holders('user_contexts', CONTEXT)).toEqual([holder, person].sort())
    expect(await events(`context:${CONTEXT}`)).toEqual([person])
    expect(kubernetesWrites()).toEqual(['replace support'])
  })

  it('refuses a retired person and a deleted team before it writes', async () => {
    await database.retireUser(person, holder)
    const deletedTeam = randomUUID()
    const list = { users: [holder, person], teams: [deletedTeam] }
    const res = await save(list, { grantUsers: [holder, person], grantTeams: [deletedTeam] })
    expect(res.status).toBe(422)
    expect(res.body).toEqual({
      error: 'access_subject_not_found',
      userIds: [person],
      teamIds: [deletedTeam],
    })
    expect(kubernetesWrites()).toEqual([])
    expect(database.statements).toEqual([])
    expect(cluster.spec('support')).toEqual(stored)

    await save({ users: [holder], teams: [team] }, { grantTeams: [team] }).expect(200)
    expect(await database.holders('team_agents', AGENT)).toEqual([team])
  })

  it('keeps the entry without its grant when the commit of an edit fails, and a repeat grants it', async () => {
    database.on('before', /^COMMIT$/, () => {
      throw new Error('injected commit failure')
    })
    const list = { users: [holder, person], teams: [] }
    expect((await save(list, { grantUsers: [person] })).status).toBe(500)
    expect(database.pendingHooks()).toEqual([])
    expect(kubernetesWrites()).toEqual(['replace support'])
    expect(cluster.spec('support')!.access).toEqual({ mode: 'members', ...list })
    expect(await database.holders('user_agents', AGENT)).toEqual([holder])

    // The page still holds the access it loaded before the failed save.
    const stale = await save(list, { grantUsers: [person] })
    expect(stale.status).toBe(409)
    expect(stale.body.reason).toBe('access_base_changed')

    stored = { hostRef: AGENT, access: { mode: 'members', ...list } }
    await save(list, { grantUsers: [person] }).expect(200)
    expect(await database.holders('user_agents', AGENT)).toEqual([holder, person].sort())
  })

  const create = (extra: object) =>
    request(cluster.app())
      .post('/admin/communication-channels')
      .send({
        metadata: { name: 'created' },
        spec: { hostRef: AGENT, access: { mode: 'members', users: [person], teams: [team] } },
        accessChange: { grantUsers: [person], grantTeams: [team] },
        ...extra,
      })
  const SECRET = 'cc-created-credentials'

  it.each([
    ['without credentials', {}, ['create created']],
    [
      'with credentials',
      { credentials: { 'telegram-bot-token': 'fixture-token' } },
      [`createSecret ${SECRET}`, 'create created'],
    ],
  ])('a create %s writes the channel with its grants, or neither', async (_title, extra, calls) => {
    database.on('before', /^COMMIT$/, () => {
      throw new Error('injected commit failure')
    })
    expect((await create(extra)).status).toBe(500)
    expect(database.pendingHooks()).toEqual([])
    expect(cluster.calls).toContain('create created')
    expect(cluster.spec('created')).toBeUndefined()
    expect(cluster.secret(SECRET)).toBeUndefined()
    expect(await database.holders('user_agents', AGENT)).toEqual([holder])
    expect(await database.holders('team_agents', AGENT)).toEqual([])

    cluster.calls.length = 0
    const res = await create(extra)
    expect(res.status).toBe(201)
    expect(res.body.accessChangeApplied).toBe(true)
    expect(kubernetesWrites()).toEqual(calls)
    expect(await database.holders('user_agents', AGENT)).toEqual([holder, person].sort())
    expect(await database.holders('team_agents', AGENT)).toEqual([team])
  })
})
