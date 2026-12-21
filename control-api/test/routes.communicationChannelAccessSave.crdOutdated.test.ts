import { beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { channelSaveCluster, kubernetesError } from './helpers/channelSaveCluster.js'

/**
 * A cluster whose CRD does not declare `spec.access.mode` accepts the write and
 * drops the field. `steps` holds the database steps and the Kubernetes calls of
 * a save in one order.
 */
const state = vi.hoisted(() => ({ steps: [] as string[] }))

vi.mock('../src/db.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/db.js')>()),
  pool: {
    query: async (_sql: string, [ids]: [string[]]) => ({ rows: ids.map(id => ({ id })) }),
  },
  withTransaction: async (work: (db: unknown) => Promise<unknown>) => {
    state.steps.push('BEGIN')
    try {
      const result = await work({ query: async () => ({ rows: [], rowCount: 0 }) })
      state.steps.push('COMMIT')
      return result
    } catch (err) {
      state.steps.push('ROLLBACK')
      throw err
    }
  },
}))
vi.mock('../src/services/directory/index.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/directory/index.js')>()),
  grantAgentAdditively: async () => {
    state.steps.push('grant')
    return { usersGranted: 1, teamsGranted: 0 }
  },
}))

const USER = randomUUID()
const LIST = { users: [USER], teams: [] }
const STORED = { hostRef: 'agent-a', access: LIST }
const SECRET = 'cc-support-credentials'

let cluster: ReturnType<typeof channelSaveCluster>

beforeEach(() => {
  state.steps = []
  cluster = channelSaveCluster()
  cluster.addHost('agent-a', 'context-a')
  cluster.useCrdWithoutAccessMode()
  // One order for both stores.
  vi.spyOn(cluster.calls, 'push').mockImplementation((...items) => state.steps.push(...items))
})

const put = (accessChange: object) =>
  request(cluster.app())
    .put('/admin/communication-channels/support')
    .send({ spec: { hostRef: 'agent-a' }, accessChange })
const post = (extra: object, access: object = { mode: 'workspace' }) =>
  request(cluster.app())
    .post('/admin/communication-channels')
    .send({ metadata: { name: 'support' }, spec: { hostRef: 'agent-a', access }, ...extra })
const openIt = () =>
  put({ base: { hostRef: 'agent-a', mode: 'members', ...LIST }, access: { mode: 'workspace' } })
const CREDENTIALS = { credentials: { 'telegram-bot-token': 'fixture-token' } }

function expectOutdated(res: { status: number; body: Record<string, unknown> }): void {
  expect(res.status).toBe(409)
  expect(res.body.code).toBe('communication_channel_crd_outdated')
  expect(res.body.error).toContain('spec.access.mode')
}
const fromTransaction = () => state.steps.slice(state.steps.indexOf('BEGIN'))

describe('a CRD without spec.access.mode', () => {
  it('PUT: puts the stored channel back and commits no grant', async () => {
    cluster.addChannel('support', STORED)
    expectOutdated(await openIt())
    expect(fromTransaction()).toEqual([
      'BEGIN',
      'grant',
      'get support',
      'replace support',
      'ROLLBACK',
      'get support',
      'replace support',
    ])
    expect(cluster.spec('support')).toEqual(STORED)
  })

  it('PUT: refuses a list save with a grant in the same way', async () => {
    cluster.addChannel('support', STORED)
    expectOutdated(
      await put({
        base: { hostRef: 'agent-a', mode: 'members', ...LIST },
        access: { mode: 'members', ...LIST },
        grantUsers: [USER],
      })
    )
    expect(state.steps).toContain('grant')
    expect(state.steps).toContain('ROLLBACK')
    expect(state.steps).not.toContain('COMMIT')
    expect(cluster.spec('support')).toEqual(STORED)
  })

  it('PUT: when the rollback fails, a list channel stays and nobody is granted', async () => {
    cluster.addChannel('support', STORED)
    cluster.on('replace', 'after', () => {
      cluster.on('replace', 'before', () => {
        throw kubernetesError(503, 'unavailable')
      })
    })
    expectOutdated(await openIt())
    expect(cluster.pendingHooks()).toEqual([])
    expect(state.steps).toContain('grant')
    expect(state.steps).not.toContain('COMMIT')
    expect(cluster.spec('support')).toEqual(STORED)
  })

  it('POST without credentials: removes the channel and commits no grant', async () => {
    expectOutdated(await post({}))
    expect(fromTransaction()).toEqual([
      'BEGIN',
      'grant',
      'create support',
      'ROLLBACK',
      'delete support',
    ])
    expect(cluster.spec('support')).toBeUndefined()
  })

  it('POST with credentials: removes the channel and its Secret and commits no grant', async () => {
    expectOutdated(await post(CREDENTIALS))
    expect(state.steps.slice(state.steps.indexOf(`createSecret ${SECRET}`))).toEqual([
      `createSecret ${SECRET}`,
      'BEGIN',
      'grant',
      'create support',
      'ROLLBACK',
      'delete support',
      `deleteSecret ${SECRET}`,
    ])
    expect(cluster.spec('support')).toBeUndefined()
    expect(cluster.secret(SECRET)).toBeUndefined()
  })

  it('POST: when the rollback fails, a list channel stays and nobody is granted', async () => {
    cluster.on('delete', 'before', () => {
      throw kubernetesError(503, 'unavailable')
    })
    expectOutdated(await post({}, { mode: 'workspace', ...LIST }))
    expect(cluster.pendingHooks()).toEqual([])
    expect(state.steps).toContain('grant')
    expect(state.steps).not.toContain('COMMIT')
    expect(cluster.spec('support')).toEqual(STORED)
  })

  it('a save that asks for no mode goes through', async () => {
    cluster.addChannel('support', STORED)
    const res = await put({})
    expect(res.status).toBe(200)
    expect(state.steps).toEqual(['get support', 'get support', 'replace support'])
    expect((await post({ metadata: { name: 'new' } }, LIST)).status).toBe(201)
    expect(cluster.spec('new')).toEqual(STORED)
  })
})
