import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { config } from '../../../src/config.js'
import { type FakeSlackAuthTest, startFakeSlackAuthTest } from '../../helpers/fakeSlackAuthTest.js'
import {
  fakeSlackChannelCluster,
  fixtureBotToken,
  slackSpec,
} from '../../helpers/fakeSlackChannelCluster.js'

/**
 * One Slack app per External channel on the admin credentials PUT: the token
 * written for a channel that is already a Slack channel is checked before the
 * Secret is written. Slack is a local auth.test stub; the cluster is the
 * in-memory gateway, whose `vi.fn` methods are the call log of every write.
 */

const T1 = 'T0FIXTURE1'
const BOT_A = 'U0BOTA00001'
const BOT_B = 'U0BOTB00002'
const BOT_C = 'U0BOTC00003'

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

function signingSecret(): string {
  return `fixture-signing-${Date.now()}`
}

type FakeCluster = ReturnType<typeof fakeSlackChannelCluster>

/** The fake cluster's gateway has no `mergeSecret`; attach the write spy. */
function attachMergeSecret(cluster: FakeCluster) {
  const mergeSecret = vi.fn(
    async (_request: {
      name: string
      namespace?: string
      type?: string
      stringData?: Record<string, string>
    }) => ({})
  )
  const gatewayRecord = cluster.gateway as unknown as Record<string, unknown>
  gatewayRecord.mergeSecret = mergeSecret
  return mergeSecret
}

/** A stored Slack channel whose own Secret holds a token of bot user `bot`. */
function addStoredSlackChannel(
  cluster: FakeCluster,
  name: string,
  bot: string | null,
  options: { flag?: boolean } = {}
): string {
  const token = fixtureBotToken(name)
  cluster.addSlackSecret(`cc-${name}-credentials`, token)
  cluster.addChannel(
    name,
    slackSpec({ flag: options.flag ?? true, secret: `cc-${name}-credentials` })
  )
  if (bot) fake.identity(token, T1, bot)
  return token
}

describe('admin communication-channel credentials PUT: one Slack app per External channel', () => {
  it('CP1: a credentials PUT whose token shares a peer app is 409 slack_app_shared and stores nothing', async () => {
    const cluster = fakeSlackChannelCluster()
    const mergeSecret = attachMergeSecret(cluster)
    const aToken = addStoredSlackChannel(cluster, 'a', BOT_A)
    addStoredSlackChannel(cluster, 'b', BOT_A)
    const newToken = fixtureBotToken('b-shared')
    fake.identity(newToken, T1, BOT_A)

    const res = await request(cluster.app())
      .put('/admin/communication-channels/b/credentials')
      .send({ 'slack-bot-token': newToken })

    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({
      code: 'slack_app_shared',
      conflictingChannels: ['channels/a'],
    })
    // The exact 409 text names the conflicting channel (T-A7).
    expect(res.body.error).toBe(
      `This channel's bot token belongs to the same Slack app as the External channel "a". ` +
        'Each External channel needs its own Slack app. Enter the bot token of another Slack app ' +
        "in this channel's credentials and save again."
    )
    // Witness: the request token and the peer's token were asked.
    expect(fake.requests.map(entry => entry.token).sort()).toEqual([aToken, newToken].sort())
    expect(mergeSecret).not.toHaveBeenCalled()
    expect(cluster.gateway.updateResource).not.toHaveBeenCalled()
  })

  it('CP2: a credentials PUT whose token belongs to its own app is 200 and merges the Secret', async () => {
    const cluster = fakeSlackChannelCluster()
    const mergeSecret = attachMergeSecret(cluster)
    const aToken = addStoredSlackChannel(cluster, 'a', BOT_A)
    addStoredSlackChannel(cluster, 'b', BOT_A)
    const newToken = fixtureBotToken('b-own')
    fake.identity(newToken, T1, BOT_B)

    const res = await request(cluster.app())
      .put('/admin/communication-channels/b/credentials')
      .send({ 'slack-bot-token': newToken })

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ name: 'b', rotated: true })
    // Witness: the new token and the peer's token were asked.
    expect(fake.requests.map(entry => entry.token).sort()).toEqual([aToken, newToken].sort())
    expect(mergeSecret).toHaveBeenCalledOnce()
    expect(mergeSecret).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'cc-b-credentials',
        namespace: 'channels',
        stringData: { 'slack-bot-token': newToken },
      })
    )
  })

  it('CP3: a token Slack rejects answers 400 slack_bot_token_rejected and stores nothing', async () => {
    const cluster = fakeSlackChannelCluster()
    const mergeSecret = attachMergeSecret(cluster)
    addStoredSlackChannel(cluster, 'b', BOT_A)
    const rejectedToken = fixtureBotToken('rejected')
    fake.answer(rejectedToken, {
      kind: 'json',
      status: 200,
      body: { ok: false, error: 'token_revoked' },
    })

    const res = await request(cluster.app())
      .put('/admin/communication-channels/b/credentials')
      .send({ 'slack-bot-token': rejectedToken })

    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({
      code: 'slack_bot_token_rejected',
      providerError: 'token_revoked',
    })
    // Witness: only the request token was asked.
    expect(fake.requests.map(entry => entry.token)).toEqual([rejectedToken])
    expect(mergeSecret).not.toHaveBeenCalled()
  })

  it('CP4: a peer without an answer and an own internal_error answer 503 slack_app_check_unavailable, nothing stored', async () => {
    const cluster = fakeSlackChannelCluster()
    const mergeSecret = attachMergeSecret(cluster)
    const peerToken = addStoredSlackChannel(cluster, 'a', null)
    fake.answer(peerToken, { kind: 'hang' })
    addStoredSlackChannel(cluster, 'b', BOT_B)
    const app = cluster.app()

    // Own token answers as a unique app; the peer's token hangs.
    const hangingOwnToken = fixtureBotToken('b-hanging')
    fake.identity(hangingOwnToken, T1, BOT_C)
    const hung = await request(app)
      .put('/admin/communication-channels/b/credentials')
      .send({ 'slack-bot-token': hangingOwnToken })
    expect(hung.status).toBe(503)
    expect(hung.body).toMatchObject({ code: 'slack_app_check_unavailable' })
    // Witness: the hanging peer's token was asked.
    expect(fake.requests.map(entry => entry.token)).toContain(peerToken)
    expect(mergeSecret).not.toHaveBeenCalled()

    // Own token gets a Slack error that is no verdict on the token.
    fake.requests.length = 0
    const internalErrorToken = fixtureBotToken('b-internal')
    fake.answer(internalErrorToken, {
      kind: 'json',
      status: 200,
      body: { ok: false, error: 'internal_error' },
    })
    const internalError = await request(app)
      .put('/admin/communication-channels/b/credentials')
      .send({ 'slack-bot-token': internalErrorToken })
    expect(internalError.status).toBe(503)
    expect(internalError.body).toMatchObject({ code: 'slack_app_check_unavailable' })
    // Witness: own token asked, nothing else.
    expect(fake.requests.map(entry => entry.token)).toEqual([internalErrorToken])
    expect(mergeSecret).not.toHaveBeenCalled()
  }, 10_000)

  it('CP5: a token sent to a channel that is not a Slack channel is stored unchecked', async () => {
    const cluster = fakeSlackChannelCluster()
    const mergeSecret = attachMergeSecret(cluster)
    addStoredSlackChannel(cluster, 'a', BOT_A)
    const oldToken = fixtureBotToken('b-old')
    cluster.addSlackSecret('cc-b-credentials', oldToken)
    cluster.addChannel('b', {
      hostRef: 'agent-a',
      credentialsSecretRef: { name: 'cc-b-credentials' },
    })
    const newToken = fixtureBotToken('b-unchecked')
    fake.identity(newToken, T1, BOT_A)

    const res = await request(cluster.app())
      .put('/admin/communication-channels/b/credentials')
      .send({ 'slack-bot-token': newToken })

    expect(res.status).toBe(200)
    // Negative assertion: no Slack call for a channel that is not Slack yet.
    expect(fake.requests).toHaveLength(0)
    // Liveness witness: the Secret merge ran.
    expect(mergeSecret).toHaveBeenCalledOnce()
    expect(mergeSecret).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'cc-b-credentials',
        stringData: { 'slack-bot-token': newToken },
      })
    )
  })

  it('CP6: a credentials PUT without slack-bot-token stores it with no Slack call and no channel list', async () => {
    const cluster = fakeSlackChannelCluster()
    const mergeSecret = attachMergeSecret(cluster)
    addStoredSlackChannel(cluster, 'b', BOT_A)
    const signing = signingSecret()

    const res = await request(cluster.app())
      .put('/admin/communication-channels/b/credentials')
      .send({ 'slack-signing-secret': signing })

    expect(res.status).toBe(200)
    expect(fake.requests).toHaveLength(0)
    expect(cluster.gateway.listResource).not.toHaveBeenCalled()
    // Liveness witness: the Secret merge ran.
    expect(mergeSecret).toHaveBeenCalledOnce()
    expect(mergeSecret).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'cc-b-credentials',
        stringData: { 'slack-signing-secret': signing },
      })
    )
  })

  it('CP7: a channel without a credentialsSecretRef and a shared token is refused before createSecret', async () => {
    const cluster = fakeSlackChannelCluster()
    const mergeSecret = attachMergeSecret(cluster)
    const aToken = addStoredSlackChannel(cluster, 'a', BOT_A)
    cluster.addChannel('b', slackSpec({ flag: true }))
    const sharedToken = fixtureBotToken('b-created')
    fake.identity(sharedToken, T1, BOT_A)

    const res = await request(cluster.app())
      .put('/admin/communication-channels/b/credentials')
      .send({ 'slack-bot-token': sharedToken, 'slack-signing-secret': signingSecret() })

    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({
      code: 'slack_app_shared',
      conflictingChannels: ['channels/a'],
    })
    // Witness: the request token and the peer's token were asked.
    expect(fake.requests.map(entry => entry.token).sort()).toEqual([aToken, sharedToken].sort())
    expect(mergeSecret).not.toHaveBeenCalled()
    expect(cluster.gateway.createSecret).not.toHaveBeenCalled()
    expect(cluster.gateway.updateResource).not.toHaveBeenCalled()
  })

  it('CP8: a foreign credentialsSecretRef is refused before the check and makes no Slack call', async () => {
    const cluster = fakeSlackChannelCluster()
    const mergeSecret = attachMergeSecret(cluster)
    addStoredSlackChannel(cluster, 'a', BOT_A)
    cluster.addChannel('b', slackSpec({ flag: true, secret: 'fake-foreign-secret' }))
    const sharedToken = fixtureBotToken('b-foreign')
    fake.identity(sharedToken, T1, BOT_A)

    const res = await request(cluster.app())
      .put('/admin/communication-channels/b/credentials')
      .send({ 'slack-bot-token': sharedToken })

    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ code: 'communication_channel_credentials_secret_ref_foreign' })
    expect(fake.requests).toHaveLength(0)
    expect(mergeSecret).not.toHaveBeenCalled()
  })

  it("CP9: a token of the channel's own app replaces the stored one", async () => {
    const cluster = fakeSlackChannelCluster()
    const mergeSecret = attachMergeSecret(cluster)
    addStoredSlackChannel(cluster, 'b', BOT_A)
    const newToken = fixtureBotToken('b-rotated')
    fake.identity(newToken, T1, BOT_A)

    const res = await request(cluster.app())
      .put('/admin/communication-channels/b/credentials')
      .send({ 'slack-bot-token': newToken })

    expect(res.status).toBe(200)
    // Witness: the new token was asked and merged.
    expect(fake.requests.map(entry => entry.token)).toEqual([newToken])
    expect(mergeSecret).toHaveBeenCalledOnce()
    expect(mergeSecret).toHaveBeenCalledWith(
      expect.objectContaining({
        stringData: { 'slack-bot-token': newToken },
      })
    )
  })

  it('a Kubernetes failure inside the check stores nothing', async () => {
    const cluster = fakeSlackChannelCluster()
    const mergeSecret = attachMergeSecret(cluster)
    addStoredSlackChannel(cluster, 'b', BOT_A)
    const newToken = fixtureBotToken('b-unique')
    fake.identity(newToken, T1, BOT_B)
    const listFailure = new Error('fixture list failed')
    cluster.gateway.listResource.mockRejectedValueOnce(listFailure)

    const res = await request(cluster.app())
      .put('/admin/communication-channels/b/credentials')
      .send({ 'slack-bot-token': newToken })

    expect(res.status).toBeGreaterThanOrEqual(500)
    expect(mergeSecret).not.toHaveBeenCalled()
    // Witness: the check listed the channels and the list threw.
    expect(cluster.gateway.listResource).toHaveBeenCalledOnce()
    const listed = cluster.gateway.listResource.mock.results[0]?.value as Promise<unknown>
    await expect(listed).rejects.toThrow('fixture list failed')
  })
})
