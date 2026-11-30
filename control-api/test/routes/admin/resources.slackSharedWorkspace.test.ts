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

/** A stored Slack channel with its own Secret and a bot token in `workspace`. */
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

function tokensSentToSlack(): string[] {
  return fake.requests.map(entry => entry.token)
}

describe('admin CommunicationChannel writes and the shared-workspace mention rule', () => {
  it('POST is refused before the Secret is created', async () => {
    const cluster = fakeSlackChannelCluster()
    addSlackChannel(cluster, 'peer-a', true, T1)
    const app = cluster.app()
    const signing = `fixture-signing-${Date.now()}`

    // Inline credentials: the token of the request decides the workspace.
    const refusedToken = fixtureBotToken('saved')
    fake.identity(refusedToken, T1)
    const refused = await request(app)
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'saved' },
        spec: slackSpec({ flag: false }),
        credentials: { 'slack-bot-token': refusedToken, 'slack-signing-secret': signing },
      })
    expect(refused.status).toBe(409)
    expect(refused.body).toEqual({
      error: 'slack_shared_workspace_requires_mentions',
      message: expect.stringContaining('channels/peer-a'),
      channels: ['channels/peer-a'],
    })
    expect(cluster.gateway.listResource).toHaveBeenCalledOnce()
    expect(cluster.gateway.createSecret).not.toHaveBeenCalled()
    expect(cluster.gateway.createResource).not.toHaveBeenCalled()

    // The same POST with a token of another workspace creates the Secret and the channel.
    const allowedToken = fixtureBotToken('saved-ok')
    fake.identity(allowedToken, T2)
    const allowed = await request(app)
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'saved-ok' },
        spec: slackSpec({ flag: false }),
        credentials: { 'slack-bot-token': allowedToken, 'slack-signing-secret': signing },
      })
    expect(allowed.status).toBe(201)
    expect(cluster.gateway.createSecret).toHaveBeenCalledOnce()
    expect(cluster.gateway.createResource).toHaveBeenCalledOnce()

    // With spec.credentialsSecretRef and no inline credentials, the token is
    // read from that Secret.
    fake.requests.length = 0
    const refToken = fixtureBotToken('saved-ref')
    cluster.addSlackSecret('shared-ref-credentials', refToken)
    fake.identity(refToken, T1)
    const byRef = await request(app)
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'saved-ref' },
        spec: slackSpec({ flag: false, secret: 'shared-ref-credentials' }),
      })
    expect(byRef.status).toBe(409)
    expect(byRef.body.error).toBe('slack_shared_workspace_requires_mentions')
    expect(tokensSentToSlack()[0]).toBe(refToken)

    // A needed token that the referenced Secret does not hold: 409 slack_bot_token_missing.
    // A channel with only the reply flags has no Slack credential requirement,
    // so the request reaches the check.
    cluster.addSlackSecret('no-token-credentials', null)
    const noToken = await request(app)
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'saved-no-token' },
        spec: slackSpec({ flag: false, onlyReplyFlags: true, secret: 'no-token-credentials' }),
      })
    expect(noToken.status).toBe(409)
    expect(noToken.body).toEqual({
      error: 'slack_bot_token_missing',
      channel: 'channels/saved-no-token',
    })
    expect(cluster.gateway.createResource).toHaveBeenCalledOnce()
  })

  it('non-Slack channels and other kinds are not checked', async () => {
    const cluster = fakeSlackChannelCluster()
    addSlackChannel(cluster, 'violator', false, T1)
    addSlackChannel(cluster, 'peer-a', true, T1)
    const app = cluster.app()
    const telegramSpec = {
      hostRef: 'sandbox-recipes/agent-a',
      telegram: [{ channelId: '-1001', chatType: 'group', userIds: ['123'] }],
      telegramSettings: { botHandle: '@fixture_tg_bot' },
    }

    const created = await request(app)
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'telegram-cc' },
        spec: telegramSpec,
        credentials: { 'telegram-bot-token': `fixture-telegram-${Date.now()}` },
      })
    expect(created.status).toBe(201)
    expect(cluster.gateway.createResource).toHaveBeenCalledOnce()

    const updated = await request(app)
      .put('/admin/communicationchannels/telegram-cc')
      .send({ spec: { ...telegramSpec, telegramSettings: { botHandle: '@fixture_tg_bot2' } } })
    expect(updated.status).toBe(200)
    expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()

    expect(cluster.gateway.listResource).not.toHaveBeenCalled()
    expect(fake.requests).toHaveLength(0)
  })

  it('the pruned-update rollback is not gated', async () => {
    const cluster = fakeSlackChannelCluster()
    // The stored state breaks the rule: `saved` does not reply only when
    // mentioned and shares T1 with `peer-a`.
    addSlackChannel(cluster, 'saved', false, T1)
    addSlackChannel(cluster, 'peer-a', true, T1)
    const snapshot = structuredClone(cluster.channel('saved')!.spec)
    // The first write answers without replyInThreads, as an outdated CRD prunes it.
    cluster.gateway.updateResource.mockImplementationOnce(
      async (_plural: string, name: string, body: { spec: Record<string, unknown> }) => ({
        metadata: { name, namespace: 'channels', uid: 'uid-saved', resourceVersion: 'rv-9' },
        spec: {
          ...body.spec,
          slackSettings: { botHandle: 'Fixture Bot', replyOnlyWhenMentioned: true },
        },
      })
    )

    const res = await request(cluster.app())
      .put('/admin/communicationchannels/saved')
      .send({ spec: slackSpec({ flag: true }) })

    expect(res.status).toBe(409)
    expect(res.body.code).toBe('communication_channel_crd_outdated')
    expect(cluster.gateway.updateResource).toHaveBeenCalledTimes(2)
    const rollback = cluster.gateway.updateResource.mock.calls[1]!
    expect(rollback[2]).toMatchObject({ spec: snapshot })
    expect(cluster.channel('saved')!.spec).toEqual(snapshot)
  })

  it('a PUT that names another Secret is checked with that Secret', async () => {
    const cluster = fakeSlackChannelCluster()
    addSlackChannel(cluster, 'saved', true, T1)
    addSlackChannel(cluster, 'peer-false', false, T2)
    const otherToken = fixtureBotToken('other')
    cluster.addSlackSecret('other-credentials', otherToken)
    fake.identity(otherToken, T2)
    const app = cluster.app()

    // The body names a Secret whose token is in T2, where a flag-false peer is.
    const refused = await request(app)
      .put('/admin/communicationchannels/saved')
      .send({ spec: slackSpec({ flag: true, secret: 'other-credentials' }) })
    expect(refused.status).toBe(409)
    expect(refused.body.channels).toEqual(['channels/peer-false'])
    expect(tokensSentToSlack()).toContain(otherToken)
    expect(cluster.gateway.updateResource).not.toHaveBeenCalled()

    // The body names the Secret of a peer whose flag is true, saved with the flag true.
    const peerTrue = fakeSlackChannelCluster()
    addSlackChannel(peerTrue, 'saved', true, T1)
    addSlackChannel(peerTrue, 'peer-true', true, T1)
    const sharedSecret = await request(peerTrue.app())
      .put('/admin/communicationchannels/saved')
      .send({ spec: slackSpec({ flag: true, secret: 'peer-true-credentials' }) })
    expect(sharedSecret.status).toBe(200)
    expect(peerTrue.gateway.updateResource).toHaveBeenCalledOnce()

    // No ref in the body: the stored ref is kept, its token is in T1, saved.
    const noRef = await request(app)
      .put('/admin/communicationchannels/saved')
      .send({ spec: slackSpec({ flag: true }) })
    expect(noRef.status).toBe(200)
    expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
  })

  it('a PUT with no ref is checked with the default Secret', async () => {
    let ran = 0
    for (const row of [
      { name: 'peer in the default token workspace', peerWorkspace: T1, refused: true },
      { name: 'peer in another workspace', peerWorkspace: T2, refused: false },
    ]) {
      fake.reset()
      const cluster = fakeSlackChannelCluster()
      cluster.addChannel('saved', slackSpec({ flag: true }))
      const defaultToken = fixtureBotToken('default')
      cluster.addSlackSecret('cc-saved-credentials', defaultToken)
      fake.identity(defaultToken, T1)
      addSlackChannel(cluster, 'peer-false', false, row.peerWorkspace)

      const res = await request(cluster.app())
        .put('/admin/communicationchannels/saved')
        .send({ spec: slackSpec({ flag: true }) })

      if (row.refused) {
        expect(res.status, row.name).toBe(409)
        expect(res.body, row.name).toMatchObject({
          error: 'slack_shared_workspace_requires_mentions',
          channels: ['channels/peer-false'],
        })
        expect(cluster.gateway.updateResource, row.name).not.toHaveBeenCalled()
      } else {
        expect(res.status, row.name).toBe(200)
        expect(cluster.gateway.updateResource, row.name).toHaveBeenCalledOnce()
      }
      expect(cluster.gateway.getSecret, row.name).toHaveBeenCalledWith(
        'cc-saved-credentials',
        'channels'
      )
      expect(tokensSentToSlack()[0], row.name).toBe(defaultToken)
      ran += 1
    }
    expect(ran).toBe(2)
  })

  it('a PUT to a missing channel keeps its 404', async () => {
    const cluster = fakeSlackChannelCluster()
    addSlackChannel(cluster, 'peer-a', true, T1)

    const res = await request(cluster.app())
      .put('/admin/communicationchannels/missing')
      .send({ spec: slackSpec({ flag: false }) })

    expect(res.status).toBe(404)
    expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
    await expect(cluster.gateway.updateResource.mock.results[0]!.value).rejects.toThrow('not found')
    expect(cluster.gateway.listResource).not.toHaveBeenCalled()
    expect(fake.requests).toHaveLength(0)
  })
})
