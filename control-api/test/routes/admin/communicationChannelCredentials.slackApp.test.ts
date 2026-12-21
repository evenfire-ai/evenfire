import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiException, type CustomObjectsApi } from '@kubernetes/client-node'
import request from 'supertest'
import { config } from '../../../src/config.js'
import { ResourceService } from '../../../src/services/resourceService.js'
import { slackSharedWorkspaceLogger } from '../../../src/services/slackSharedWorkspaceCheck.js'
import type { ClerumResourceType } from '../../../src/types.js'
import { type FakeSlackAuthTest, startFakeSlackAuthTest } from '../../helpers/fakeSlackAuthTest.js'
import {
  fakeSlackChannelCluster,
  fixtureBotToken,
  slackSpec,
} from '../../helpers/fakeSlackChannelCluster.js'

/**
 * One Slack app per External channel on the admin credentials PUT: a request
 * that carries `slack-bot-token` is checked before the Secret is written,
 * whether or not the stored channel is a Slack channel. Slack is a local
 * auth.test stub; the cluster is the in-memory gateway, whose `vi.fn` methods
 * are the call log of every write.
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

/** The message of the stub's list failure: it must never reach a log line. */
const LIST_FAILURE_MARKER = 'fixture-list-failure-marker'

/**
 * Serves the gateway's `listResource` through a real ResourceService, built as
 * `k8s.ts` builds it, over a stub CustomObjectsApi. The stub rejects the list of
 * `failingNamespace` with an error that carries no HTTP status, and answers any
 * other namespace with the fake cluster's channels there. Returns the
 * namespaces the stub was asked to list, in order.
 */
function listThroughResourceService(cluster: FakeCluster, failingNamespace: string): string[] {
  const fakeList = cluster.gateway.listResource.getMockImplementation()
  if (!fakeList) throw new Error('the fake cluster listResource has no implementation')
  const listed: string[] = []
  const customApi = {
    listNamespacedCustomObject: vi.fn(async (request: { namespace: string; plural: string }) => {
      listed.push(request.namespace)
      if (request.namespace === failingNamespace) throw new Error(LIST_FAILURE_MARKER)
      return { items: await fakeList(request.plural, request.namespace) }
    }),
  }
  const resources = new ResourceService(
    customApi as unknown as CustomObjectsApi,
    config.namespace,
    { communicationchannels: config.communicationChannelsNamespace }
  )
  cluster.gateway.listResource.mockImplementation((plural: string, namespace?: string) =>
    resources.listResource(plural as ClerumResourceType, namespace)
  )
  return listed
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
        "in this channel's credentials and save again. If a channel named here does not use Slack, " +
        'clear its Slack bot token first: on its Edit page, choose Slack as the provider, clear the ' +
        'token and save.'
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

  it('CP5: a token sent to a channel that is not a Slack channel is checked', async () => {
    const cluster = fakeSlackChannelCluster()
    const mergeSecret = attachMergeSecret(cluster)
    const aToken = addStoredSlackChannel(cluster, 'a', BOT_A)
    const oldToken = fixtureBotToken('b-old')
    cluster.addSlackSecret('cc-b-credentials', oldToken)
    cluster.addChannel('b', {
      hostRef: 'agent-a',
      credentialsSecretRef: { name: 'cc-b-credentials' },
    })
    const newToken = fixtureBotToken('b-switch')
    fake.identity(newToken, T1, BOT_A)

    const res = await request(cluster.app())
      .put('/admin/communication-channels/b/credentials')
      .send({ 'slack-bot-token': newToken })

    expect(res.status).toBe(409)
    expect(res.body).toEqual({
      code: 'slack_app_shared',
      error:
        `This channel's bot token belongs to the same Slack app as the External channel "a". ` +
        'Each External channel needs its own Slack app. Enter the bot token of another Slack app ' +
        "in this channel's credentials and save again. If a channel named here does not use Slack, " +
        'clear its Slack bot token first: on its Edit page, choose Slack as the provider, clear the ' +
        'token and save.',
      conflictingChannels: ['channels/a'],
    })
    // Liveness witness: the saved token and the peer's token were asked.
    expect(fake.requests.map(entry => entry.token).sort()).toEqual([aToken, newToken].sort())
    expect(mergeSecret).not.toHaveBeenCalled()
    expect(cluster.gateway.createSecret).not.toHaveBeenCalled()
  })

  it('a token for a channel that is not a Slack channel: rejected is 400, no verdict is 503, its own app is stored', async () => {
    const cluster = fakeSlackChannelCluster()
    const mergeSecret = attachMergeSecret(cluster)
    const peerToken = addStoredSlackChannel(cluster, 'a', BOT_A)
    cluster.addSlackSecret('cc-b-credentials', fixtureBotToken('b-old'))
    cluster.addChannel('b', {
      hostRef: 'agent-a',
      credentialsSecretRef: { name: 'cc-b-credentials' },
    })
    const app = cluster.app()

    // Rejected: F-REJECTED.
    const rejectedToken = fixtureBotToken('b-rejected')
    fake.answer(rejectedToken, {
      kind: 'json',
      status: 200,
      body: { ok: false, error: 'token_revoked' },
    })
    const rejected = await request(app)
      .put('/admin/communication-channels/b/credentials')
      .send({ 'slack-bot-token': rejectedToken })
    expect(rejected.status).toBe(400)
    expect(rejected.body).toEqual({
      code: 'slack_bot_token_rejected',
      error: "Slack rejected this channel's bot token: token_revoked.",
      providerError: 'token_revoked',
    })
    expect(fake.requests.map(entry => entry.token)).toEqual([rejectedToken])
    expect(mergeSecret).not.toHaveBeenCalled()

    // No verdict on the token: F-UNAVAILABLE.
    fake.requests.length = 0
    const silentToken = fixtureBotToken('b-silent')
    fake.answer(silentToken, {
      kind: 'json',
      status: 200,
      body: { ok: false, error: 'internal_error' },
    })
    const unavailable = await request(app)
      .put('/admin/communication-channels/b/credentials')
      .send({ 'slack-bot-token': silentToken })
    expect(unavailable.status).toBe(503)
    expect(unavailable.body).toEqual({
      code: 'slack_app_check_unavailable',
      error:
        'control-api could not check that no other External channel uses the same Slack app: Slack ' +
        'gave no usable answer, or control-api could not list the other External channels or read ' +
        'the credentials Secret of one of them. This request saved nothing. Try again.',
    })
    expect(fake.requests.map(entry => entry.token)).toEqual([silentToken])
    expect(mergeSecret).not.toHaveBeenCalled()

    // Its own app: stored.
    fake.requests.length = 0
    const ownToken = fixtureBotToken('b-own')
    fake.identity(ownToken, T1, BOT_B)
    const stored = await request(app)
      .put('/admin/communication-channels/b/credentials')
      .send({ 'slack-bot-token': ownToken })
    expect(stored.status).toBe(200)
    expect(stored.body).toMatchObject({ rotated: true, rotatedKeys: ['slack-bot-token'] })
    expect(fake.requests.map(entry => entry.token).sort()).toEqual([ownToken, peerToken].sort())
    expect(mergeSecret).toHaveBeenCalledOnce()
  })

  it('an unreadable credentials Secret whose error carries no numeric code logs no status', async () => {
    const marker = 'fixture-secret-read-failure-marker'
    const cases = [
      { label: 'plain error', failure: new Error(marker) },
      {
        label: 'string code',
        failure: Object.assign(new Error(marker), { code: 'ECONNRESET' }),
      },
    ]
    for (const { label, failure } of cases) {
      fake.reset()
      const warn = vi.spyOn(slackSharedWorkspaceLogger, 'warn')
      const cluster = fakeSlackChannelCluster()
      const mergeSecret = attachMergeSecret(cluster)
      addStoredSlackChannel(cluster, 'a', BOT_A)
      addStoredSlackChannel(cluster, 'b', BOT_B)
      const getSecret = cluster.gateway.getSecret.getMockImplementation()!
      cluster.gateway.getSecret.mockImplementation(async (name: string, namespace?: string) => {
        if (name === 'cc-a-credentials') throw failure
        return getSecret(name, namespace)
      })
      const token = fixtureBotToken('unreadable-no-status')
      fake.identity(token, T1, BOT_C)

      const res = await request(cluster.app())
        .put('/admin/communication-channels/b/credentials')
        .send({ 'slack-bot-token': token })

      expect(res.status, label).toBe(503)
      expect(res.body, label).toMatchObject({ code: 'slack_app_check_unavailable' })
      expect(mergeSecret, label).not.toHaveBeenCalled()
      const unreadable = warn.mock.calls
        .map(call => call[0] as Record<string, unknown>)
        .filter(line => line.event === 'slack_app_check_secret_unreadable')
      // `toStrictEqual`: a `status: undefined` key would fail too.
      expect(unreadable, label).toStrictEqual([
        {
          event: 'slack_app_check_secret_unreadable',
          channel: 'channels/a',
          savedChannel: 'channels/b',
          errorName: 'Error',
        },
      ])
      const logged = JSON.stringify(warn.mock.calls)
      expect(logged, label).not.toContain(marker)
      expect(logged, label).not.toContain('cc-a-credentials')
      warn.mockRestore()
    }
  })

  it('a candidate Secret that cannot be read is named, gives no verdict and stores nothing', async () => {
    const unavailable = {
      unansweredChannels: ['channels/a'],
      code: 'slack_app_check_unavailable',
      error:
        'control-api could not check that no other External channel uses the same Slack app: Slack ' +
        'gave no usable answer, or control-api could not list the other External channels or read ' +
        'the credentials Secret of one of them. This request saved nothing. Try again. ' +
        'External channels without an answer: "a". If this error continues, replace or ' +
        'clear the Slack bot token of those channels.',
    }
    /**
     * The real client's read failure: an ApiException with numeric `code` 403,
     * whose message embeds the Status body, here with a marker.
     */
    const SECRET_FAILURE_MARKER = 'fixture-secret-read-failure-marker'
    function failCandidateRead(cluster: FakeCluster, secretName: string) {
      const getSecret = cluster.gateway.getSecret.getMockImplementation()!
      cluster.gateway.getSecret.mockImplementation(async (name: string, namespace?: string) => {
        if (name === secretName) {
          throw new ApiException(
            403,
            'Forbidden',
            {
              kind: 'Status',
              apiVersion: 'v1',
              status: 'Failure',
              message: SECRET_FAILURE_MARKER,
              reason: 'Forbidden',
              code: 403,
            },
            { 'content-type': 'application/json' }
          )
        }
        return getSecret(name, namespace)
      })
    }
    const cases = [
      {
        label: 'create',
        name: 'saved',
        send: (cluster: FakeCluster, token: string) =>
          request(cluster.app())
            .post('/admin/communicationchannels')
            .send({
              metadata: { name: 'saved' },
              spec: slackSpec({ flag: true }),
              credentials: { 'slack-bot-token': token, 'slack-signing-secret': signingSecret() },
            }),
      },
      {
        label: 'credentials PUT',
        name: 'b',
        send: (cluster: FakeCluster, token: string) => {
          addStoredSlackChannel(cluster, 'b', BOT_B)
          return request(cluster.app())
            .put('/admin/communication-channels/b/credentials')
            .send({ 'slack-bot-token': token })
        },
      },
    ]

    for (const { label, name, send } of cases) {
      fake.reset()
      const warn = vi.spyOn(slackSharedWorkspaceLogger, 'warn')
      const cluster = fakeSlackChannelCluster()
      const mergeSecret = attachMergeSecret(cluster)
      addStoredSlackChannel(cluster, 'a', BOT_A)
      failCandidateRead(cluster, 'cc-a-credentials')
      const token = fixtureBotToken(`unreadable-${name}`)
      fake.identity(token, T1, BOT_C)

      const res = await send(cluster, token)

      expect(res.status, label).toBe(503)
      expect(res.body, label).toEqual(unavailable)
      expect(cluster.gateway.createSecret, label).not.toHaveBeenCalled()
      expect(mergeSecret, label).not.toHaveBeenCalled()
      expect(cluster.gateway.createResource, label).not.toHaveBeenCalled()
      expect(cluster.gateway.updateResource, label).not.toHaveBeenCalled()
      // Witnesses: the candidate's Secret read was made and the request's token
      // was asked.
      expect(cluster.gateway.getSecret, label).toHaveBeenCalledWith('cc-a-credentials', 'channels')
      expect(
        fake.requests.map(entry => entry.token),
        label
      ).toEqual([token])
      const unreadable = warn.mock.calls
        .map(call => call[0] as Record<string, unknown>)
        .filter(line => line.event === 'slack_app_check_secret_unreadable')
      expect(unreadable, label).toEqual([
        {
          event: 'slack_app_check_secret_unreadable',
          channel: 'channels/a',
          savedChannel: `channels/${name}`,
          errorName: 'Error',
          status: 403,
        },
      ])
      expect(JSON.stringify(warn.mock.calls), label).not.toContain(SECRET_FAILURE_MARKER)
      warn.mockRestore()
    }

    // An unreadable candidate beside a conflicting one: the conflict decides (409).
    fake.reset()
    const cluster = fakeSlackChannelCluster()
    const mergeSecret = attachMergeSecret(cluster)
    addStoredSlackChannel(cluster, 'a', BOT_A)
    const cToken = addStoredSlackChannel(cluster, 'c', BOT_C)
    addStoredSlackChannel(cluster, 'b', BOT_B)
    failCandidateRead(cluster, 'cc-a-credentials')
    const sharedToken = fixtureBotToken('b-shares-c')
    fake.identity(sharedToken, T1, BOT_C)

    const res = await request(cluster.app())
      .put('/admin/communication-channels/b/credentials')
      .send({ 'slack-bot-token': sharedToken })

    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({
      code: 'slack_app_shared',
      conflictingChannels: ['channels/c'],
    })
    expect(mergeSecret).not.toHaveBeenCalled()
    // Witnesses: the unreadable candidate's read was made, and the conflicting
    // candidate's token was asked.
    expect(cluster.gateway.getSecret).toHaveBeenCalledWith('cc-a-credentials', 'channels')
    expect(fake.requests.map(entry => entry.token).sort()).toEqual([cToken, sharedToken].sort())
  })

  it('a bot token held by a channel that is not Slack is a peer', async () => {
    const sharedX = {
      code: 'slack_app_shared',
      error:
        `This channel's bot token belongs to the same Slack app as the External channel "x". ` +
        'Each External channel needs its own Slack app. Enter the bot token of another Slack app ' +
        "in this channel's credentials and save again. If a channel named here does not use Slack, " +
        'clear its Slack bot token first: on its Edit page, choose Slack as the provider, clear the ' +
        'token and save.',
      conflictingChannels: ['channels/x'],
    }
    const cases = [
      { label: 'a new token', rotation: false },
      { label: "a rotation of y's own stored token", rotation: true },
    ]

    for (const { label, rotation } of cases) {
      fake.reset()
      const cluster = fakeSlackChannelCluster()
      const mergeSecret = attachMergeSecret(cluster)
      // X is not a Slack channel and holds a token of app BOT_A (a stale key,
      // or a token stored before X turns Slack on).
      const xToken = fixtureBotToken('x-held')
      cluster.addSlackSecret('cc-x-credentials', xToken)
      cluster.addChannel('x', {
        hostRef: 'agent-a',
        credentialsSecretRef: { name: 'cc-x-credentials' },
      })
      fake.identity(xToken, T1, BOT_A)
      // Y is a Slack channel; on a rotation its stored token is of app BOT_A too.
      const yStored = addStoredSlackChannel(cluster, 'y', rotation ? BOT_A : null)
      const yToken = rotation ? yStored : fixtureBotToken('y-new')
      if (!rotation) fake.identity(yToken, T1, BOT_A)

      const res = await request(cluster.app())
        .put('/admin/communication-channels/y/credentials')
        .send({ 'slack-bot-token': yToken })

      expect(res.status, label).toBe(409)
      expect(res.body, label).toEqual(sharedX)
      // Liveness witness: y's request token and x's token were asked.
      expect(fake.requests.map(entry => entry.token).sort(), label).toEqual([xToken, yToken].sort())
      expect(mergeSecret, label).not.toHaveBeenCalled()
      expect(cluster.gateway.createSecret, label).not.toHaveBeenCalled()
    }
  })

  it('a channel that is not Slack and holds no bot token is dropped without a log line', async () => {
    const cases = [
      {
        label: 'credentials PUT',
        status: 200,
        send: (cluster: FakeCluster, token: string) => {
          addStoredSlackChannel(cluster, 'b', null)
          return request(cluster.app())
            .put('/admin/communication-channels/b/credentials')
            .send({ 'slack-bot-token': token })
        },
      },
      {
        label: 'create',
        status: 201,
        send: (cluster: FakeCluster, token: string) =>
          request(cluster.app())
            .post('/admin/communicationchannels')
            .send({
              metadata: { name: 'saved' },
              spec: slackSpec({ flag: true }),
              credentials: { 'slack-bot-token': token, 'slack-signing-secret': signingSecret() },
            }),
      },
    ]

    for (const { label, status, send } of cases) {
      fake.reset()
      const warn = vi.spyOn(slackSharedWorkspaceLogger, 'warn')
      const cluster = fakeSlackChannelCluster()
      attachMergeSecret(cluster)
      // A Telegram channel whose Secret holds no slack-bot-token.
      cluster.addSlackSecret('cc-tg-credentials', null)
      cluster.addChannel('tg', {
        hostRef: 'agent-a',
        credentialsSecretRef: { name: 'cc-tg-credentials' },
        telegram: [{ channelId: '-1001', chatType: 'group', userIds: ['123'] }],
      })
      const token = fixtureBotToken(`no-holder-${status}`)
      fake.identity(token, T1, BOT_B)

      const res = await send(cluster, token)

      expect(res.status, label).toBe(status)
      // Exactly one auth.test call: the request's token.
      expect(
        fake.requests.map(entry => entry.token),
        label
      ).toEqual([token])
      const skipped = warn.mock.calls
        .map(call => call[0] as Record<string, unknown>)
        .filter(line => line.event === 'slack_app_check_channel_skipped')
      expect(skipped, label).toEqual([])
      // Liveness witness: the Telegram channel's Secret was read.
      expect(cluster.gateway.getSecret, label).toHaveBeenCalledWith('cc-tg-credentials', 'channels')
      warn.mockRestore()
    }
  })

  it('another channel whose credentials Secret does not exist holds no token and refuses nothing', async () => {
    const cases = [
      {
        label: 'credentials PUT',
        status: 200,
        savedChannel: 'channels/b',
        send: (cluster: FakeCluster, token: string) => {
          addStoredSlackChannel(cluster, 'b', null)
          return request(cluster.app())
            .put('/admin/communication-channels/b/credentials')
            .send({ 'slack-bot-token': token })
        },
      },
      {
        label: 'create',
        status: 201,
        savedChannel: 'channels/saved',
        send: (cluster: FakeCluster, token: string) =>
          request(cluster.app())
            .post('/admin/communicationchannels')
            .send({
              metadata: { name: 'saved' },
              spec: slackSpec({ flag: true }),
              credentials: { 'slack-bot-token': token, 'slack-signing-secret': signingSecret() },
            }),
      },
    ]

    for (const { label, status, savedChannel, send } of cases) {
      fake.reset()
      const warn = vi.spyOn(slackSharedWorkspaceLogger, 'warn')
      const cluster = fakeSlackChannelCluster()
      attachMergeSecret(cluster)
      // The Slack channel names a Secret that was never stored, so its read is a 404.
      cluster.addChannel('gone', slackSpec({ flag: true, secret: 'cc-gone-credentials' }))
      const token = fixtureBotToken(`missing-secret-${status}`)
      fake.identity(token, T1, BOT_B)

      const res = await send(cluster, token)

      expect(res.status, label).toBe(status)
      // Liveness witnesses: the missing Secret was read and the channel was skipped by name.
      expect(cluster.gateway.getSecret, label).toHaveBeenCalledWith(
        'cc-gone-credentials',
        'channels'
      )
      const events = warn.mock.calls.map(call => call[0] as Record<string, unknown>)
      expect(events, label).toEqual([
        {
          event: 'slack_app_check_channel_skipped',
          channel: 'channels/gone',
          savedChannel,
          providerError: 'slack_bot_token_missing',
        },
      ])
      expect(
        fake.requests.map(entry => entry.token),
        label
      ).toEqual([token])
      warn.mockRestore()
    }
  })

  it('a holder that is not Slack: no verdict is 503 naming it, a rejected token is skipped', async () => {
    const unavailable = {
      unansweredChannels: ['channels/x'],
      code: 'slack_app_check_unavailable',
      error:
        'control-api could not check that no other External channel uses the same Slack app: Slack ' +
        'gave no usable answer, or control-api could not list the other External channels or read ' +
        'the credentials Secret of one of them. This request saved nothing. Try again. ' +
        'External channels without an answer: "x". If this error continues, replace or ' +
        'clear the Slack bot token of those channels.',
    }
    function holderCluster(holderAnswer: 'internal_error' | 'token_revoked') {
      const cluster = fakeSlackChannelCluster()
      const mergeSecret = attachMergeSecret(cluster)
      const xToken = fixtureBotToken(`x-${holderAnswer}`)
      cluster.addSlackSecret('cc-x-credentials', xToken)
      cluster.addChannel('x', {
        hostRef: 'agent-a',
        credentialsSecretRef: { name: 'cc-x-credentials' },
      })
      fake.answer(xToken, {
        kind: 'json',
        status: 200,
        body: { ok: false, error: holderAnswer },
      })
      addStoredSlackChannel(cluster, 'y', null)
      const yToken = fixtureBotToken(`y-${holderAnswer}`)
      fake.identity(yToken, T1, BOT_B)
      return { cluster, mergeSecret, xToken, yToken }
    }

    // No verdict on the holder's token: F-UNAVAILABLE, nothing written.
    const silent = holderCluster('internal_error')
    const noVerdict = await request(silent.cluster.app())
      .put('/admin/communication-channels/y/credentials')
      .send({ 'slack-bot-token': silent.yToken })
    expect(noVerdict.status).toBe(503)
    expect(noVerdict.body).toEqual(unavailable)
    expect(silent.mergeSecret).not.toHaveBeenCalled()
    expect(silent.cluster.gateway.createSecret).not.toHaveBeenCalled()
    expect(silent.cluster.gateway.updateResource).not.toHaveBeenCalled()
    // Liveness witness: the holder's token was asked.
    expect(fake.requests.map(entry => entry.token)).toContain(silent.xToken)

    // The holder's token rejected by Slack: skipped with its log line, 200.
    fake.reset()
    const warn = vi.spyOn(slackSharedWorkspaceLogger, 'warn')
    const revoked = holderCluster('token_revoked')
    const passed = await request(revoked.cluster.app())
      .put('/admin/communication-channels/y/credentials')
      .send({ 'slack-bot-token': revoked.yToken })
    expect(passed.status).toBe(200)
    expect(revoked.mergeSecret).toHaveBeenCalledOnce()
    const skipped = warn.mock.calls
      .map(call => call[0] as Record<string, unknown>)
      .filter(line => line.event === 'slack_app_check_channel_skipped')
    expect(skipped).toEqual([
      {
        event: 'slack_app_check_channel_skipped',
        channel: 'channels/x',
        savedChannel: 'channels/y',
        providerError: 'token_revoked',
      },
    ])
    // Liveness witness: the holder's token was asked.
    expect(fake.requests.map(entry => entry.token)).toContain(revoked.xToken)
    warn.mockRestore()
  })

  it('an existing sharer that sends its own token again is refused', async () => {
    const cluster = fakeSlackChannelCluster()
    const mergeSecret = attachMergeSecret(cluster)
    // a and b share one app, as kubectl or GitOps can leave them.
    addStoredSlackChannel(cluster, 'a', BOT_A)
    const bToken = addStoredSlackChannel(cluster, 'b', BOT_A)

    const res = await request(cluster.app())
      .put('/admin/communication-channels/b/credentials')
      .send({ 'slack-bot-token': bToken })

    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({
      code: 'slack_app_shared',
      conflictingChannels: ['channels/a'],
    })
    // Witness: b's token was asked.
    expect(fake.requests.map(entry => entry.token)).toContain(bToken)
    expect(mergeSecret).not.toHaveBeenCalled()
    expect(cluster.gateway.createSecret).not.toHaveBeenCalled()
  })

  it('a stored channel with only slackSettings is a peer', async () => {
    const cluster = fakeSlackChannelCluster()
    const mergeSecret = attachMergeSecret(cluster)
    const flaggedToken = fixtureBotToken('flagged')
    cluster.addSlackSecret('cc-flagged-credentials', flaggedToken)
    cluster.addChannel('flagged', {
      hostRef: 'agent-a',
      credentialsSecretRef: { name: 'cc-flagged-credentials' },
      slackSettings: { replyInThreads: true },
    })
    fake.identity(flaggedToken, T1, BOT_A)
    addStoredSlackChannel(cluster, 'b', null)
    const newToken = fixtureBotToken('b-flagged-app')
    fake.identity(newToken, T1, BOT_A)

    const res = await request(cluster.app())
      .put('/admin/communication-channels/b/credentials')
      .send({ 'slack-bot-token': newToken })

    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({
      code: 'slack_app_shared',
      conflictingChannels: ['channels/flagged'],
    })
    // Witness: the peer's token was asked.
    expect(fake.requests.map(entry => entry.token)).toContain(flaggedToken)
    expect(mergeSecret).not.toHaveBeenCalled()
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
    // F-FOREIGN, the exact body the Control UI fixture copies.
    expect(res.body).toEqual({
      code: 'communication_channel_credentials_secret_ref_foreign',
      error:
        'CommunicationChannel "b" must reference the credentials Secret "cc-b-credentials": ' +
        '"spec.credentialsSecretRef" names "fake-foreign-secret". The channel reader is granted ' +
        'access to no other Secret. Set "spec.credentialsSecretRef" to ' +
        '{"name":"cc-b-credentials"} with a PUT of the channel, after creating that Secret with ' +
        'the provider credentials of the channel, or omit it on create and supply a ' +
        '"credentials" envelope.',
    })
    // Liveness witness: the stored channel was read before the refusal.
    expect(cluster.gateway.getResource).toHaveBeenCalledWith(
      'communicationchannels',
      'b',
      'channels'
    )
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

  it('a peer list that cannot be read gives no verdict and stores nothing', async () => {
    const unavailable = {
      code: 'slack_app_check_unavailable',
      error:
        'control-api could not check that no other External channel uses the same Slack app: Slack ' +
        'gave no usable answer, or control-api could not list the other External channels or read ' +
        'the credentials Secret of one of them. This request saved nothing. Try again.',
    }
    const cases = [
      {
        label: 'create',
        name: 'saved',
        send: (cluster: FakeCluster, token: string) =>
          request(cluster.app())
            .post('/admin/communicationchannels')
            .send({
              metadata: { name: 'saved' },
              spec: slackSpec({ flag: true }),
              credentials: { 'slack-bot-token': token, 'slack-signing-secret': signingSecret() },
            }),
      },
      {
        label: 'credentials PUT',
        name: 'b',
        send: (cluster: FakeCluster, token: string) => {
          addStoredSlackChannel(cluster, 'b', BOT_A)
          return request(cluster.app())
            .put('/admin/communication-channels/b/credentials')
            .send({ 'slack-bot-token': token })
        },
      },
    ]

    for (const { label, name, send } of cases) {
      fake.reset()
      const warn = vi.spyOn(slackSharedWorkspaceLogger, 'warn')
      const cluster = fakeSlackChannelCluster()
      const mergeSecret = attachMergeSecret(cluster)
      const listed = listThroughResourceService(cluster, config.communicationChannelsNamespace)
      const token = fixtureBotToken(`list-failure-${name}`)
      fake.identity(token, T1, BOT_B)

      const res = await send(cluster, token)

      expect(res.status, label).toBe(503)
      expect(res.body, label).toEqual(unavailable)
      expect(cluster.gateway.createSecret, label).not.toHaveBeenCalled()
      expect(mergeSecret, label).not.toHaveBeenCalled()
      expect(cluster.gateway.createResource, label).not.toHaveBeenCalled()
      expect(cluster.gateway.updateResource, label).not.toHaveBeenCalled()
      // Witnesses: the request's token was asked, the stub received exactly one
      // list request, for the channels namespace, and the failure was logged
      // by name only.
      expect(
        fake.requests.map(entry => entry.token),
        label
      ).toEqual([token])
      expect(listed, label).toEqual([config.communicationChannelsNamespace])
      const listFailures = warn.mock.calls
        .map(call => call[0] as Record<string, unknown>)
        .filter(line => line.event === 'slack_app_check_channel_list_failed')
      expect(listFailures, label).toEqual([
        {
          event: 'slack_app_check_channel_list_failed',
          channel: `channels/${name}`,
          savedChannel: `channels/${name}`,
          errorName: 'Error',
        },
      ])
      expect(JSON.stringify(warn.mock.calls), label).not.toContain(LIST_FAILURE_MARKER)
      warn.mockRestore()
    }
  })

  it('a default namespace that cannot be listed does not refuse a token save', async () => {
    const created = fakeSlackChannelCluster()
    const createdList = listThroughResourceService(created, config.namespace)
    const createToken = fixtureBotToken('default-ns-create')
    fake.identity(createToken, T1, BOT_B)

    const create = await request(created.app())
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'saved' },
        spec: slackSpec({ flag: true }),
        credentials: { 'slack-bot-token': createToken, 'slack-signing-secret': signingSecret() },
      })

    expect(create.status).toBe(201)
    expect(created.gateway.createSecret).toHaveBeenCalledOnce()
    expect(created.gateway.createResource).toHaveBeenCalledOnce()
    // Witness: one list request, for the channels namespace, none for the default.
    expect(createdList).toEqual([config.communicationChannelsNamespace])
    expect(createdList).not.toContain(config.namespace)

    const cluster = fakeSlackChannelCluster()
    const mergeSecret = attachMergeSecret(cluster)
    addStoredSlackChannel(cluster, 'b', BOT_A)
    const listed = listThroughResourceService(cluster, config.namespace)
    const putToken = fixtureBotToken('default-ns-put')
    fake.identity(putToken, T1, BOT_C)

    const put = await request(cluster.app())
      .put('/admin/communication-channels/b/credentials')
      .send({ 'slack-bot-token': putToken })

    expect(put.status).toBe(200)
    expect(mergeSecret).toHaveBeenCalledOnce()
    expect(mergeSecret).toHaveBeenCalledWith(
      expect.objectContaining({ stringData: { 'slack-bot-token': putToken } })
    )
    expect(listed).toEqual([config.communicationChannelsNamespace])
    expect(listed).not.toContain(config.namespace)
  })
})
