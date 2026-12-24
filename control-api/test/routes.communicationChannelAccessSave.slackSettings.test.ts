import { beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { channelSaveCluster } from './helpers/channelSaveCluster.js'

/**
 * A save replaces or keeps only the agent and the access. The Slack settings of
 * the request, `readableExternalBots` among them, are written as sent, and a
 * save that is put back restores the stored ones.
 */
const state = vi.hoisted(() => ({
  steps: [] as string[],
  commitFails: false,
  sharedApp: false,
  botTokens: [] as string[],
}))

vi.mock('../src/db.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/db.js')>()),
  withTransaction: async (work: (db: unknown) => Promise<unknown>) => {
    state.steps.push('BEGIN')
    const result = await work({ query: async () => ({ rows: [], rowCount: 0 }) })
    if (state.commitFails) throw new Error('the connection was lost at commit')
    state.steps.push('COMMIT')
    return result
  },
}))
vi.mock('../src/services/directory/index.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/directory/index.js')>()),
  grantAgentAdditively: async () => ({ usersGranted: 1, teamsGranted: 0 }),
}))
vi.mock('../src/services/slackAuthTest.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/slackAuthTest.js')>()),
  slackAuthTest: async (botToken: string) => {
    state.botTokens.push(botToken)
    return {
      ok: true,
      teamId: 'T00000001',
      userId: state.sharedApp ? 'shared app' : `app of ${botToken}`,
      scopes: ['users:read.email'],
    }
  },
}))

const USER = randomUUID()
const ACCESS = { mode: 'members', users: [USER], teams: [] }
const SETTINGS = { botHandle: 'Evenfire', replyInThreads: true }
const STORED = {
  hostRef: 'agent-a',
  access: ACCESS,
  slackSettings: { ...SETTINGS, readableExternalBots: ['U0STORED01'] },
}
const REF = { credentialsSecretRef: { name: 'cc-support-credentials' } }
const NEXT_SETTINGS = { ...SETTINGS, readableExternalBots: ['U0ABCDEF12', 'W0ABCDEF12'] }
const OPEN = { base: { hostRef: 'agent-a', ...ACCESS }, access: { mode: 'workspace' } }

let cluster: ReturnType<typeof channelSaveCluster>

const put = (accessChange: object | undefined, spec: object = {}) =>
  request(cluster.app())
    .put('/admin/communication-channels/support')
    .send({ spec: { hostRef: 'agent-a', slackSettings: NEXT_SETTINGS, ...spec }, accessChange })
const post = (name: string, token: string) =>
  request(cluster.app())
    .post('/admin/communication-channels')
    .send({
      metadata: { name },
      spec: { hostRef: 'agent-a', access: ACCESS, slackSettings: NEXT_SETTINGS },
      credentials: { 'slack-bot-token': token, 'slack-signing-secret': 'fixture-signing' },
    })

/** Stores STORED over a Secret with a bot token: opening the channel asks Slack about it. */
async function storeWithToken(): Promise<void> {
  expect((await post('support', 'fixture-one')).status).toBe(201)
  cluster.setSpec('support', { ...STORED, ...REF })
}

beforeEach(() => {
  Object.assign(state, { steps: [], commitFails: false, sharedApp: false, botTokens: [] })
  cluster = channelSaveCluster()
  cluster.addHost('agent-a', 'context-a')
})

describe('the Slack settings of a channel save', () => {
  it('are written while the stored access is kept', async () => {
    cluster.addChannel('support', STORED)
    const res = await put({}, { access: { mode: 'workspace' } })
    expect(res.status).toBe(200)
    expect(res.body.accessChangeApplied).toBe(true)
    expect(cluster.spec('support')).toEqual({ ...STORED, slackSettings: NEXT_SETTINGS })
  })

  it('are written with an access change, and with the save of an older client', async () => {
    await storeWithToken()
    expect((await put(OPEN)).status).toBe(200)
    expect(state.steps).toEqual(['BEGIN', 'COMMIT'])
    expect(cluster.spec('support')).toEqual({
      ...STORED,
      ...REF,
      access: { ...ACCESS, mode: 'workspace' },
      slackSettings: NEXT_SETTINGS,
    })

    expect((await put(undefined, { slackSettings: SETTINGS, access: {} })).status).toBe(200)
    expect(cluster.spec('support')).toEqual({
      hostRef: 'agent-a',
      ...REF,
      access: { mode: 'workspace' },
      slackSettings: SETTINGS,
    })
  })

  it('go back to the stored ones when the grants of the save cannot be committed', async () => {
    await storeWithToken()
    state.commitFails = true
    const written: unknown[] = []
    cluster.on('replace', 'after', () => {
      written.push(cluster.spec('support')?.slackSettings)
    })
    expect((await put(OPEN)).status).toBe(500)
    expect(written).toEqual([NEXT_SETTINGS])
    expect(cluster.spec('support')).toEqual({ ...STORED, ...REF })
  })

  it('are created with the channel', async () => {
    expect((await post('support', 'fixture-one')).status).toBe(201)
    expect(cluster.spec('support')?.slackSettings).toEqual(NEXT_SETTINGS)
  })
})

describe('the check of one Slack app per channel', () => {
  it('refuses to open a channel without a Secret reference before any grant', async () => {
    expect((await post('other', 'fixture-one')).status).toBe(201)
    expect((await post('support', 'fixture-two')).status).toBe(201)
    cluster.setSpec('support', STORED)
    state.sharedApp = true
    state.botTokens = []

    const res = await put(OPEN)
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('slack_app_shared')
    expect(state.botTokens).toContain('fixture-two')
    expect(state.steps).toEqual([])
    expect(cluster.spec('support')).toEqual(STORED)

    // The same save goes through once the two channels have an app each.
    state.sharedApp = false
    expect((await put(OPEN)).status).toBe(200)
    expect(state.steps).toEqual(['BEGIN', 'COMMIT'])
  })
})
