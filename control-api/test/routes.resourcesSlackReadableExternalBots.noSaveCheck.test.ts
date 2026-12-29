/**
 * D-R2-2: saving `spec.slackSettings.readableExternalBots` through the admin
 * CommunicationChannel routes makes no Slack `users.info` call. A listed id is
 * stored as sent, whether or not Slack reports it as a bot user. The only
 * control is at read time: channel-reader classifies a listed sender as an
 * external bot only on a post that carries `bot_id`.
 *
 * Slack is the local fake Web API (`auth.test` and `users.info`, with call
 * counters); the cluster is the in-memory gateway.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { config } from '../src/config.js'
import { fakeSlackChannelCluster, fixtureBotToken } from './helpers/fakeSlackChannelCluster.js'
import { type FakeSlackWebApi, startFakeSlackWebApi } from './helpers/fakeSlackWebApi.js'

vi.mock('../src/db.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/db.js')>()),
  pool: { query: vi.fn() },
}))

const TEAM = 'T0FIXTURE1'
const OWN_BOT = 'U0OWNBOT001'
const HUMAN = 'U0HUMAN0001'
const SECRET = 'cc-saved-credentials'

let fake: FakeSlackWebApi
let previousSlackApiRoot: string

beforeAll(async () => {
  fake = await startFakeSlackWebApi()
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

function slackSettings(readableExternalBots: unknown) {
  return {
    botHandle: 'Fixture Bot',
    replyInThreads: true,
    replyOnlyWhenMentioned: true,
    ...(readableExternalBots === undefined ? {} : { readableExternalBots }),
  }
}

function createBody(token: string, readableExternalBots: unknown) {
  return {
    metadata: { name: 'saved' },
    spec: { hostRef: 'agent-a', slackSettings: slackSettings(readableExternalBots) },
    credentials: {
      'slack-bot-token': token,
      'slack-signing-secret': `fixture-signing-${Date.now()}`,
    },
  }
}

/** A stored Slack channel `saved` and its Secret; `token: null` leaves the bot token out. */
function addStoredChannel(
  cluster: ReturnType<typeof fakeSlackChannelCluster>,
  token: string | null
): void {
  cluster.addSlackSecret(SECRET, token)
  cluster.addChannel('saved', {
    hostRef: 'agent-a',
    credentialsSecretRef: { name: SECRET },
    slackSettings: slackSettings(undefined),
  })
}

describe('admin CommunicationChannel save: readableExternalBots is stored without a users.info call', () => {
  it('a create and a spec PUT with a listed non-bot id write the list and make no users.info call (D-R2-2)', async () => {
    const token = fixtureBotToken('saved')
    fake.botIdentity(token, TEAM, OWN_BOT)
    fake.user(token, HUMAN, { kind: 'user', isBot: false })

    const created = fakeSlackChannelCluster()
    const createRes = await request(created.app())
      .post('/admin/communicationchannels')
      .send(createBody(token, [HUMAN]))

    // Witness: the create reached the write, and went through the one-app
    // check (it calls auth.test) on the way.
    expect(createRes.status).toBe(201)
    expect(created.gateway.createResource).toHaveBeenCalledOnce()
    const createdSettings = created.channel('saved')!.spec.slackSettings as Record<string, unknown>
    expect(createdSettings.readableExternalBots).toEqual([HUMAN])
    expect(fake.authTestCalls().length).toBeGreaterThanOrEqual(1)
    expect(fake.usersInfoCalls()).toHaveLength(0)

    const updated = fakeSlackChannelCluster()
    addStoredChannel(updated, token)
    const putRes = await request(updated.app())
      .put('/admin/communicationchannels/saved')
      .send({ spec: { hostRef: 'agent-a', slackSettings: slackSettings([HUMAN]) } })

    // Witness: the spec PUT reached the write and stored the list as sent.
    expect(putRes.status).toBe(200)
    expect(updated.gateway.updateResource).toHaveBeenCalledOnce()
    const updatedSettings = updated.channel('saved')!.spec.slackSettings as Record<string, unknown>
    expect(updatedSettings.readableExternalBots).toEqual([HUMAN])
    expect(fake.usersInfoCalls()).toHaveLength(0)
  })
})
