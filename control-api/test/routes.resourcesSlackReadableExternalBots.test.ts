/**
 * S27 (R56, R57): `spec.slackSettings.readableExternalBots` through the admin
 * CommunicationChannel create route. The list is stored as sent; a control-api
 * newer than the CRD refuses the save when the cluster prunes the field,
 * instead of dropping the list; the validator refuses a legacy B... id.
 *
 * Slack is the local auth.test stub; the cluster is the in-memory gateway.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { config } from '../src/config.js'
import { type FakeSlackAuthTest, startFakeSlackAuthTest } from './helpers/fakeSlackAuthTest.js'
import { fakeSlackChannelCluster, fixtureBotToken } from './helpers/fakeSlackChannelCluster.js'

vi.mock('../src/db.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/db.js')>()),
  pool: { query: vi.fn() },
}))

const TEAM = 'T0FIXTURE1'
const OWN_BOT = 'U0OWNBOT001'
const READABLE = ['U0READBOT01', 'W0READBOT02']

let fake: FakeSlackAuthTest
let previousSlackApiRoot: string

beforeAll(async () => {
  fake = await startFakeSlackAuthTest()
  previousSlackApiRoot = config.workflowApprovalSlackApiRoot
  config.workflowApprovalSlackApiRoot = fake.baseUrl
})

afterAll(async () => {
  config.workflowApprovalSlackApiRoot = previousSlackApiRoot
  await fake.close()
})

beforeEach(() => {
  fake.reset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

function createBody(token: string, readableExternalBots: unknown) {
  return {
    metadata: { name: 'saved' },
    spec: {
      hostRef: 'agent-a',
      slackSettings: {
        botHandle: 'Fixture Bot',
        replyInThreads: true,
        replyOnlyWhenMentioned: true,
        readableExternalBots,
      },
    },
    credentials: {
      'slack-bot-token': token,
      'slack-signing-secret': `fixture-signing-${Date.now()}`,
    },
  }
}

describe('admin CommunicationChannel create: slackSettings.readableExternalBots', () => {
  it('stores the list as sent', async () => {
    const cluster = fakeSlackChannelCluster()
    const token = fixtureBotToken('saved')
    fake.identity(token, TEAM, OWN_BOT)

    const res = await request(cluster.app())
      .post('/admin/communicationchannels')
      .send(createBody(token, READABLE))

    expect(res.status).toBe(201)
    expect(cluster.gateway.createResource).toHaveBeenCalledOnce()
    const stored = cluster.channel('saved')!.spec.slackSettings as Record<string, unknown>
    expect(stored.readableExternalBots).toEqual(READABLE)
  })

  it('refuses the save and rolls it back when the cluster prunes the field', async () => {
    const cluster = fakeSlackChannelCluster()
    const token = fixtureBotToken('saved')
    fake.identity(token, TEAM, OWN_BOT)
    // Stands for a cluster whose CommunicationChannel CRD predates the field:
    // the apiserver prunes the unknown key and stores the rest.
    const store = cluster.gateway.createResource.getMockImplementation()!
    cluster.gateway.createResource.mockImplementation(async (plural, body, namespace) => {
      const slackSettings = { ...(body.spec.slackSettings as Record<string, unknown>) }
      delete slackSettings.readableExternalBots
      return store(plural, { ...body, spec: { ...body.spec, slackSettings } }, namespace)
    })

    const res = await request(cluster.app())
      .post('/admin/communicationchannels')
      .send(createBody(token, READABLE))

    expect(res.status).toBe(409)
    expect(res.body.code).toBe('communication_channel_crd_outdated')
    expect(res.body.error).toContain('spec.slackSettings.readableExternalBots')
    // Witness: the channel was written once, then rolled back.
    expect(cluster.gateway.createResource).toHaveBeenCalledOnce()
    expect(cluster.gateway.deleteResource).toHaveBeenCalledWith(
      'communicationchannels',
      'saved',
      'channels',
      expect.anything()
    )
    expect(cluster.channel('saved')).toBeUndefined()
  })

  it('refuses a legacy B... bot id before anything is written', async () => {
    const cluster = fakeSlackChannelCluster()
    const token = fixtureBotToken('saved')
    fake.identity(token, TEAM, OWN_BOT)
    const app = cluster.app()

    const refused = await request(app)
      .post('/admin/communicationchannels')
      .send(createBody(token, ['B0LEGACY001']))

    expect(refused.status).toBe(422)
    expect(JSON.stringify(refused.body)).toContain('readableExternalBots[0]')
    expect(cluster.gateway.createResource).not.toHaveBeenCalled()

    // Liveness witness: the same body with a member id is written.
    const accepted = await request(app)
      .post('/admin/communicationchannels')
      .send(createBody(token, ['U0MEMBER001']))
    expect(accepted.status).toBe(201)
    expect(cluster.gateway.createResource).toHaveBeenCalledOnce()
  })
})
