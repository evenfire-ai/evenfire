import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { config } from '../../../src/config.js'
import { type FakeSlackAuthTest, startFakeSlackAuthTest } from '../../helpers/fakeSlackAuthTest.js'
import {
  fakeSlackChannelCluster,
  fixtureBotToken,
  slackSpec,
} from '../../helpers/fakeSlackChannelCluster.js'

vi.mock('../../../src/db.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../src/db.js')>()),
  pool: { query: vi.fn() },
}))

const T1 = 'T0FIXTURE1'
const T2 = 'T0FIXTURE2'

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

beforeEach(() => fake.reset())

function addSlackChannel(
  cluster: ReturnType<typeof fakeSlackChannelCluster>,
  name: string,
  flag: boolean,
  workspace: string
): string {
  const token = fixtureBotToken(name)
  cluster.addSlackSecret(`${name}-credentials`, token)
  cluster.addChannel(name, slackSpec({ flag, secret: `${name}-credentials` }))
  fake.identity(token, workspace)
  return token
}

describe('credentials routes and the shared-workspace mention rule', () => {
  it('credentials PUT is not gated; a later spec PUT in the new workspace is refused', async () => {
    const cluster = fakeSlackChannelCluster()
    addSlackChannel(cluster, 'moved', true, T1)
    addSlackChannel(cluster, 'peer-false', false, T2)
    addSlackChannel(cluster, 'peer-true', true, T2)
    const app = cluster.app()

    // A new token from another bot's workspace (T2), which holds a flag-false peer.
    const movedToken = fixtureBotToken('moved-t2')
    fake.identity(movedToken, T2)
    const rotate = await request(app)
      .put('/admin/communication-channels/moved/credentials')
      .send({ 'slack-bot-token': movedToken })
    expect(rotate.status).toBe(200)

    // A body without the token while the violator remains.
    const signingOnly = await request(app)
      .put('/admin/communication-channels/moved/credentials')
      .send({ 'slack-signing-secret': `fixture-signing-${Date.now()}` })
    expect(signingOnly.status).toBe(200)

    expect(cluster.gateway.mergeSecret).toHaveBeenCalledTimes(2)
    expect(fake.requests).toHaveLength(0)
    expect(cluster.gateway.listResource).not.toHaveBeenCalled()

    // The next spec PUT of the moved channel, flag still true, is refused (strict).
    const specPut = await request(app)
      .put('/admin/communicationchannels/moved')
      .send({ spec: slackSpec({ flag: true }) })
    expect(specPut.status).toBe(409)
    expect(specPut.body.error).toBe('slack_shared_workspace_requires_mentions')
    expect(specPut.body.channels).toEqual(['channels/peer-false'])
    expect(fake.requests.map(entry => entry.token)).toContain(movedToken)
  })

  it('deleting a bot token is not gated, and a later peer save names the channel', async () => {
    const cluster = fakeSlackChannelCluster()
    addSlackChannel(cluster, 'emptied', true, T1)
    const app = cluster.app()

    const removed = await request(app).delete(
      '/admin/communication-channels/emptied/credentials/slack-bot-token'
    )
    expect(removed.status).toBe(200)
    expect(cluster.gateway.removeSecretKey).toHaveBeenCalledOnce()
    expect(cluster.secretData('emptied-credentials')?.['slack-bot-token']).toBeUndefined()
    expect(fake.requests).toHaveLength(0)

    const peerToken = fixtureBotToken('peer')
    fake.identity(peerToken, T1)
    const peerSave = await request(app)
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'peer' },
        spec: slackSpec({ flag: false }),
        credentials: {
          'slack-bot-token': peerToken,
          'slack-signing-secret': `fixture-signing-${Date.now()}`,
        },
      })
    expect(peerSave.status).toBe(409)
    expect(peerSave.body).toEqual({
      error: 'slack_peer_workspace_unreadable',
      channel: 'channels/emptied',
      providerError: 'slack_bot_token_missing',
    })
    expect(cluster.gateway.listResource).toHaveBeenCalledWith('communicationchannels', '*')
    expect(cluster.gateway.createSecret).not.toHaveBeenCalled()
  })
})
