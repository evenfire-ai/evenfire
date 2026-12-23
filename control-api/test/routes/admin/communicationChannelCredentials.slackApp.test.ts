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
 * that carries `slack-bot-token` is checked before the Secret is written when
 * the stored channel has Slack on. Slack is a local auth.test stub; the cluster
 * is the in-memory gateway, whose `vi.fn` methods are the call log of every
 * write.
 */

const T1 = 'T0FIXTURE1'
const BOT_A = 'U0BOTA00001'
const BOT_B = 'U0BOTB00002'
const BOT_C = 'U0BOTC00003'

/** The 409 text for a bot token that belongs to the Slack app of `names`. */
function slackAppSharedText(names: string): string {
  return (
    `This channel's bot token belongs to the same Slack app as the External channel ${names}. ` +
    'Each External channel needs its own Slack app. Enter the bot token of another Slack app in ' +
    "this channel's credentials and save again, or replace the bot token of the channel named here."
  )
}

/** The 503 text, with the appended sentence naming `names` when given. */
function slackAppCheckUnavailableText(names?: string): string {
  const base =
    'control-api could not check that no other External channel uses the same Slack app: Slack ' +
    'gave no usable answer, or control-api could not list the other External channels or read ' +
    'the credentials Secret of one of them. This request saved nothing. Try again.'
  if (names === undefined) return base
  return (
    base +
    ` External channels without an answer: ${names}. If this error continues, replace or clear ` +
    'the Slack bot token of those channels, or remove Slack from them; if control-api cannot ' +
    "read a channel's credentials Secret (log event slack_app_check_secret_unreadable), restore " +
    'its access to that Secret instead.'
  )
}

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

/**
 * The fake cluster's gateway has no `removeSecretKey`; attach the write spy and
 * drop the removed key from later Secret reads of the same cluster.
 */
function attachRemoveSecretKey(cluster: FakeCluster) {
  const removed = new Map<string, Set<string>>()
  const key = (name: string, namespace?: string) => `${namespace ?? 'channels'}/${name}`
  const getSecret = cluster.gateway.getSecret.getMockImplementation()!
  cluster.gateway.getSecret.mockImplementation(async (name: string, namespace?: string) => {
    const secret = (await getSecret(name, namespace)) as { data?: Record<string, string> }
    const removedKeys = removed.get(key(name, namespace))
    if (!removedKeys) return secret
    return {
      ...secret,
      data: Object.fromEntries(
        Object.entries(secret.data ?? {}).filter(([secretKey]) => !removedKeys.has(secretKey))
      ),
    }
  })
  const removeSecretKey = vi.fn(
    async (request: { name: string; namespace?: string; key: string }) => {
      const secretKey = key(request.name, request.namespace)
      const keys = removed.get(secretKey) ?? new Set<string>()
      keys.add(request.key)
      removed.set(secretKey, keys)
      return {}
    }
  )
  const gatewayRecord = cluster.gateway as unknown as Record<string, unknown>
  gatewayRecord.removeSecretKey = removeSecretKey
  return removeSecretKey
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
    expect(res.body.error).toBe(slackAppSharedText('"a"'))
    // Witness: the request token and the peer's token were asked.
    expect(fake.requests.map(entry => entry.token).sort()).toEqual([aToken, newToken].sort())
    expect(mergeSecret).not.toHaveBeenCalled()
    expect(cluster.gateway.updateResource).not.toHaveBeenCalled()
    expect(cluster.gateway.mutateResource).not.toHaveBeenCalled()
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

  it('a bot token sent to a channel with Slack off is stored and not checked', async () => {
    const cases = [
      {
        label: 'shared token',
        configure: (token: string) => fake.identity(token, T1, BOT_A),
      },
      {
        label: 'revoked token',
        configure: (token: string) =>
          fake.answer(token, {
            kind: 'json',
            status: 200,
            body: { ok: false, error: 'token_revoked' },
          }),
      },
      {
        label: 'silent token',
        configure: (token: string) =>
          fake.answer(token, {
            kind: 'json',
            status: 200,
            body: { ok: false, error: 'internal_error' },
          }),
      },
    ]

    for (const [index, { label, configure }] of cases.entries()) {
      fake.reset()
      const cluster = fakeSlackChannelCluster()
      const mergeSecret = attachMergeSecret(cluster)
      // The Slack peer holds an app that would conflict if this save were checked.
      addStoredSlackChannel(cluster, 'a', BOT_A)
      cluster.addSlackSecret('cc-b-credentials', fixtureBotToken(`b-old-${index}`))
      cluster.addChannel('b', {
        hostRef: 'agent-a',
        credentialsSecretRef: { name: 'cc-b-credentials' },
      })
      const token = fixtureBotToken(`b-${index}`)
      configure(token)

      const res = await request(cluster.app())
        .put('/admin/communication-channels/b/credentials')
        .send({ 'slack-bot-token': token })

      expect(res.status, label).toBe(200)
      expect(res.body, label).toMatchObject({ name: 'b', rotated: true })
      // No Slack call and no channel list for a save that does not start a
      // Slack use.
      expect(fake.requests, label).toHaveLength(0)
      expect(cluster.gateway.listResource, label).not.toHaveBeenCalled()
      expect(cluster.gateway.getSecret, label).not.toHaveBeenCalled()
      // Liveness witness: the Secret merge carries the sent token.
      expect(mergeSecret, label).toHaveBeenCalledOnce()
      expect(mergeSecret, label).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'cc-b-credentials',
          namespace: 'channels',
          stringData: { 'slack-bot-token': token },
        })
      )
    }
  })

  it('a token for a channel with Slack off is stored whatever Slack would answer: rejected, silent and its own app', async () => {
    const cases = [
      {
        label: 'rejected token',
        configure: (token: string) =>
          fake.answer(token, {
            kind: 'json',
            status: 200,
            body: { ok: false, error: 'token_revoked' },
          }),
      },
      {
        label: 'silent token',
        configure: (token: string) =>
          fake.answer(token, {
            kind: 'json',
            status: 200,
            body: { ok: false, error: 'internal_error' },
          }),
      },
      {
        label: 'own app',
        configure: (token: string) => fake.identity(token, T1, BOT_B),
      },
    ]

    for (const [index, { label, configure }] of cases.entries()) {
      fake.reset()
      const cluster = fakeSlackChannelCluster()
      const mergeSecret = attachMergeSecret(cluster)
      addStoredSlackChannel(cluster, 'a', BOT_A)
      cluster.addSlackSecret('cc-b-credentials', fixtureBotToken(`b-old-${index}`))
      cluster.addChannel('b', {
        hostRef: 'agent-a',
        credentialsSecretRef: { name: 'cc-b-credentials' },
      })
      const token = fixtureBotToken(`b-${index}`)
      configure(token)

      const res = await request(cluster.app())
        .put('/admin/communication-channels/b/credentials')
        .send({ 'slack-bot-token': token })

      expect(res.status, label).toBe(200)
      expect(res.body, label).toMatchObject({ rotated: true, rotatedKeys: ['slack-bot-token'] })
      expect(fake.requests, label).toHaveLength(0)
      expect(cluster.gateway.listResource, label).not.toHaveBeenCalled()
      expect(mergeSecret, label).toHaveBeenCalledOnce()
      expect(mergeSecret, label).toHaveBeenCalledWith(
        expect.objectContaining({ stringData: { 'slack-bot-token': token } })
      )
    }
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
      error: slackAppCheckUnavailableText('"a"'),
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
      // The candidate has Slack on: a channel with Slack off is never read.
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
      expect(cluster.gateway.mutateResource, label).not.toHaveBeenCalled()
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

  it('a bot token held by a channel with Slack off is not a peer', async () => {
    const cases = [
      { label: 'a new token', rotation: false },
      { label: "a rotation of y's own stored token", rotation: true },
    ]

    for (const { label, rotation } of cases) {
      fake.reset()
      const cluster = fakeSlackChannelCluster()
      const mergeSecret = attachMergeSecret(cluster)
      // X has Slack off and holds a token of app BOT_A (a stale key, or a token
      // stored before X turns Slack on).
      const xToken = fixtureBotToken(rotation ? 'x-held-rotation' : 'x-held-new')
      cluster.addSlackSecret('cc-x-credentials', xToken)
      cluster.addChannel('x', {
        hostRef: 'agent-a',
        credentialsSecretRef: { name: 'cc-x-credentials' },
      })
      fake.identity(xToken, T1, BOT_A)
      // Y has Slack on; on a rotation its stored token is of app BOT_A too.
      const yStored = addStoredSlackChannel(cluster, 'y', rotation ? BOT_A : null)
      const yToken = rotation ? yStored : fixtureBotToken('y-new')
      if (!rotation) fake.identity(yToken, T1, BOT_A)

      const res = await request(cluster.app())
        .put('/admin/communication-channels/y/credentials')
        .send({ 'slack-bot-token': yToken })

      expect(res.status, label).toBe(200)
      expect(res.body, label).toMatchObject({ rotated: true, rotatedKeys: ['slack-bot-token'] })
      // Witnesses: y's request token was asked and the Secret merge ran; x's
      // Secret was not read and its token was not asked.
      expect(
        fake.requests.map(entry => entry.token),
        label
      ).toEqual([yToken])
      expect(cluster.gateway.getSecret, label).not.toHaveBeenCalled()
      expect(mergeSecret, label).toHaveBeenCalledOnce()
      expect(mergeSecret, label).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'cc-y-credentials',
          stringData: { 'slack-bot-token': yToken },
        })
      )
    }
  })

  it('a channel with Slack off and no bot token is not read and logs no line', async () => {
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
      const mergeSecret = attachMergeSecret(cluster)
      // A Telegram channel with Slack off whose Secret holds no slack-bot-token.
      cluster.addSlackSecret('cc-tg-credentials', null)
      cluster.addChannel('tg', {
        hostRef: 'agent-a',
        credentialsSecretRef: { name: 'cc-tg-credentials' },
        telegram: [{ channelId: '-1001', chatType: 'group', userIds: ['123'] }],
      })
      // The Slack peer makes the check run and read a peer Secret.
      const peerToken = addStoredSlackChannel(cluster, 'peer', BOT_C)
      const token = fixtureBotToken(`no-holder-${status}`)
      fake.identity(token, T1, BOT_B)

      const res = await send(cluster, token)

      expect(res.status, label).toBe(status)
      // Witnesses: the check ran and read the Slack peer; the Telegram
      // channel's Secret was not read and no log line names it.
      expect(fake.requests.map(entry => entry.token).sort(), label).toEqual(
        [token, peerToken].sort()
      )
      expect(cluster.gateway.getSecret, label).toHaveBeenCalledWith(
        'cc-peer-credentials',
        'channels'
      )
      expect(cluster.gateway.getSecret, label).not.toHaveBeenCalledWith(
        'cc-tg-credentials',
        'channels'
      )
      expect(JSON.stringify(warn.mock.calls), label).not.toContain('tg')
      const skipped = warn.mock.calls
        .map(call => call[0] as Record<string, unknown>)
        .filter(line => line.event === 'slack_app_check_channel_skipped')
      expect(skipped, label).toEqual([])
      if (status === 200) {
        expect(mergeSecret, label).toHaveBeenCalledOnce()
        expect(mergeSecret, label).toHaveBeenCalledWith(
          expect.objectContaining({ stringData: { 'slack-bot-token': token } })
        )
      } else {
        expect(cluster.gateway.createSecret, label).toHaveBeenCalledOnce()
        expect(cluster.gateway.createSecret, label).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 'cc-saved-credentials',
            stringData: expect.objectContaining({ 'slack-bot-token': token }),
          })
        )
      }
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

  it('a holder with Slack off is neither asked nor named: a silent or a rejected token leaves the save 200', async () => {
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

    for (const holderAnswer of ['internal_error', 'token_revoked'] as const) {
      fake.reset()
      const warn = vi.spyOn(slackSharedWorkspaceLogger, 'warn')
      const holder = holderCluster(holderAnswer)
      const res = await request(holder.cluster.app())
        .put('/admin/communication-channels/y/credentials')
        .send({ 'slack-bot-token': holder.yToken })

      expect(res.status, holderAnswer).toBe(200)
      expect(res.body, holderAnswer).toMatchObject({
        rotated: true,
        rotatedKeys: ['slack-bot-token'],
      })
      // Witnesses: y's token was asked and merged; the holder's Secret was not
      // read, its token was not asked and no log line names it.
      expect(
        fake.requests.map(entry => entry.token),
        holderAnswer
      ).toEqual([holder.yToken])
      expect(holder.cluster.gateway.getSecret, holderAnswer).not.toHaveBeenCalled()
      expect(holder.mergeSecret, holderAnswer).toHaveBeenCalledOnce()
      expect(holder.mergeSecret, holderAnswer).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'cc-y-credentials',
          stringData: { 'slack-bot-token': holder.yToken },
        })
      )
      expect(JSON.stringify(warn.mock.calls), holderAnswer).not.toContain('channels/x')
      warn.mockRestore()
    }
  })

  it.each([
    { state: 'holds a shared token' },
    { state: 'a silent token' },
    { state: 'an unreadable Secret' },
    { state: 'no token' },
  ])('a channel with Slack off is not compared: $state', async ({ state }) => {
    fake.reset()
    const warn = vi.spyOn(slackSharedWorkspaceLogger, 'warn')
    const cluster = fakeSlackChannelCluster()
    const mergeSecret = attachMergeSecret(cluster)
    // The saved channel x has Slack on; the Slack peer makes the check read and
    // ask a peer token.
    addStoredSlackChannel(cluster, 'x', BOT_A)
    const peerToken = addStoredSlackChannel(cluster, 'peer', BOT_C)
    // The holder has Slack off and holds a reference; its state must not matter.
    cluster.addChannel('holder', {
      hostRef: 'agent-a',
      credentialsSecretRef: { name: 'cc-holder-credentials' },
    })
    if (state === 'holds a shared token') {
      const holderToken = fixtureBotToken('holder-shared')
      cluster.addSlackSecret('cc-holder-credentials', holderToken)
      fake.identity(holderToken, T1, BOT_B)
    } else if (state === 'a silent token') {
      const holderToken = fixtureBotToken('holder-silent')
      cluster.addSlackSecret('cc-holder-credentials', holderToken)
      fake.answer(holderToken, {
        kind: 'json',
        status: 200,
        body: { ok: false, error: 'internal_error' },
      })
    } else if (state === 'an unreadable Secret') {
      const holderToken = fixtureBotToken('holder-unreadable')
      cluster.addSlackSecret('cc-holder-credentials', holderToken)
      fake.identity(holderToken, T1, BOT_B)
      const getSecret = cluster.gateway.getSecret.getMockImplementation()!
      cluster.gateway.getSecret.mockImplementation(async (name: string, namespace?: string) => {
        if (name === 'cc-holder-credentials') {
          throw new ApiException(
            403,
            'Forbidden',
            {
              kind: 'Status',
              apiVersion: 'v1',
              status: 'Failure',
              message: 'fixture-holder-unreadable',
              reason: 'Forbidden',
              code: 403,
            },
            { 'content-type': 'application/json' }
          )
        }
        return getSecret(name, namespace)
      })
    } else {
      // The holder's Secret exists without a slack-bot-token key.
      cluster.addSlackSecret('cc-holder-credentials', null)
    }
    const newToken = fixtureBotToken(state.toLowerCase().replace(/[^a-z]+/g, '-'))
    fake.identity(newToken, T1, BOT_B)

    const res = await request(cluster.app())
      .put('/admin/communication-channels/x/credentials')
      .send({ 'slack-bot-token': newToken })

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ rotated: true, rotatedKeys: ['slack-bot-token'] })
    // Witnesses: the check ran and asked x's sent token and the Slack peer's
    // token; the holder's Secret was never read and no log line names it.
    expect(fake.requests.map(entry => entry.token).sort()).toEqual([newToken, peerToken].sort())
    expect(cluster.gateway.listResource).toHaveBeenCalledOnce()
    expect(cluster.gateway.getSecret).toHaveBeenCalledWith('cc-peer-credentials', 'channels')
    expect(cluster.gateway.getSecret).not.toHaveBeenCalledWith('cc-holder-credentials', 'channels')
    expect(JSON.stringify(warn.mock.calls)).not.toContain('holder')
    expect(mergeSecret).toHaveBeenCalledOnce()
    expect(mergeSecret).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'cc-x-credentials',
        stringData: { 'slack-bot-token': newToken },
      })
    )
    warn.mockRestore()
  })

  it('a Slack peer without an answer is named in the 503 and logged', async () => {
    fake.reset()
    const warn = vi.spyOn(slackSharedWorkspaceLogger, 'warn')
    const cluster = fakeSlackChannelCluster()
    const mergeSecret = attachMergeSecret(cluster)
    addStoredSlackChannel(cluster, 'x', BOT_A)
    const peerToken = addStoredSlackChannel(cluster, 'peer', null)
    fake.answer(peerToken, {
      kind: 'json',
      status: 200,
      body: { ok: false, error: 'internal_error' },
    })
    const sentToken = fixtureBotToken('x-sent')
    fake.identity(sentToken, T1, BOT_B)

    const res = await request(cluster.app())
      .put('/admin/communication-channels/x/credentials')
      .send({ 'slack-bot-token': sentToken })

    expect(res.status).toBe(503)
    expect(res.body).toEqual({
      code: 'slack_app_check_unavailable',
      error: slackAppCheckUnavailableText('"peer"'),
      unansweredChannels: ['channels/peer'],
    })
    expect(mergeSecret).not.toHaveBeenCalled()
    expect(cluster.gateway.createSecret).not.toHaveBeenCalled()
    expect(cluster.gateway.updateResource).not.toHaveBeenCalled()
    expect(cluster.gateway.mutateResource).not.toHaveBeenCalled()
    // Witnesses: both tokens were asked and the peer's Secret was read.
    expect(fake.requests.map(entry => entry.token).sort()).toEqual([sentToken, peerToken].sort())
    expect(cluster.gateway.getSecret).toHaveBeenCalledWith('cc-peer-credentials', 'channels')
    const warnings = warn.mock.calls
      .map(call => call[0] as Record<string, unknown>)
      .filter(line => line.event === 'slack_app_check_slack_unavailable')
    expect(warnings).toEqual([
      {
        event: 'slack_app_check_slack_unavailable',
        channel: 'channels/peer',
        savedChannel: 'channels/x',
        providerError: 'internal_error',
      },
    ])
    warn.mockRestore()
  })

  it('two Slack peers without an answer: a new token for one is 503 naming the other and passes once the other token is cleared', async () => {
    fake.reset()
    const warn = vi.spyOn(slackSharedWorkspaceLogger, 'warn')
    const cluster = fakeSlackChannelCluster()
    const mergeSecret = attachMergeSecret(cluster)
    const removeSecretKey = attachRemoveSecretKey(cluster)
    const yStored = addStoredSlackChannel(cluster, 'y', null)
    const zStored = addStoredSlackChannel(cluster, 'z', null)
    for (const token of [yStored, zStored]) {
      fake.answer(token, {
        kind: 'json',
        status: 200,
        body: { ok: false, error: 'internal_error' },
      })
    }
    const newToken = fixtureBotToken('y-new-token')
    fake.identity(newToken, T1, BOT_B)
    const app = cluster.app()

    // A new token for y is refused because of z, the other silent peer.
    const refused = await request(app)
      .put('/admin/communication-channels/y/credentials')
      .send({ 'slack-bot-token': newToken })

    expect(refused.status).toBe(503)
    expect(refused.body).toEqual({
      code: 'slack_app_check_unavailable',
      error: slackAppCheckUnavailableText('"z"'),
      unansweredChannels: ['channels/z'],
    })
    expect(mergeSecret).not.toHaveBeenCalled()
    expect(fake.requests.map(entry => entry.token).sort()).toEqual([newToken, zStored].sort())

    // Clearing z's token through the credentials DELETE route ends the refusal.
    fake.requests.length = 0
    const cleared = await request(app).delete(
      '/admin/communication-channels/z/credentials/slack-bot-token'
    )
    expect(cleared.status).toBe(200)
    expect(cleared.body).toEqual({
      name: 'z',
      secretName: 'cc-z-credentials',
      namespace: 'channels',
      deletedKey: 'slack-bot-token',
    })
    expect(removeSecretKey).toHaveBeenCalledOnce()
    expect(removeSecretKey).toHaveBeenCalledWith({
      name: 'cc-z-credentials',
      namespace: 'channels',
      key: 'slack-bot-token',
    })

    const passed = await request(app)
      .put('/admin/communication-channels/y/credentials')
      .send({ 'slack-bot-token': newToken })

    expect(passed.status).toBe(200)
    expect(passed.body).toMatchObject({ rotated: true, rotatedKeys: ['slack-bot-token'] })
    expect(fake.requests.map(entry => entry.token)).toEqual([newToken])
    expect(mergeSecret).toHaveBeenCalledOnce()
    expect(mergeSecret).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'cc-y-credentials',
        stringData: { 'slack-bot-token': newToken },
      })
    )
    const skipped = warn.mock.calls
      .map(call => call[0] as Record<string, unknown>)
      .filter(line => line.event === 'slack_app_check_channel_skipped')
    expect(skipped).toEqual([
      {
        event: 'slack_app_check_channel_skipped',
        channel: 'channels/z',
        savedChannel: 'channels/y',
        providerError: 'slack_bot_token_missing',
      },
    ])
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
    expect(cluster.gateway.mutateResource).not.toHaveBeenCalled()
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

  it('a token for a Slack channel without a ref and without a Secret is checked before the Secret is created', async () => {
    const cluster = fakeSlackChannelCluster()
    const mergeSecret = attachMergeSecret(cluster)
    const peerToken = addStoredSlackChannel(cluster, 'a', BOT_A)
    // b has Slack on, no credentialsSecretRef and no Secret yet.
    cluster.addChannel('b', slackSpec({ flag: true }))
    const newToken = fixtureBotToken('b-first-secret')
    fake.identity(newToken, T1, BOT_B)
    const originalCreateSecret = cluster.gateway.createSecret.getMockImplementation()!
    let askedWhenSecretCreated: string[] = []
    cluster.gateway.createSecret.mockImplementation(
      async (request: {
        name: string
        namespace?: string
        type?: string
        stringData?: Record<string, string>
      }) => {
        askedWhenSecretCreated = fake.requests.map(entry => entry.token)
        return originalCreateSecret(request)
      }
    )

    const res = await request(cluster.app())
      .put('/admin/communication-channels/b/credentials')
      .send({ 'slack-bot-token': newToken })

    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      name: 'b',
      secretName: 'cc-b-credentials',
      namespace: 'channels',
      rotated: false,
      rotatedKeys: ['slack-bot-token'],
    })
    // Witnesses: Slack was asked for the sent token and the peer's token, and
    // both calls happened before the Secret was created.
    expect(fake.requests.map(entry => entry.token).sort()).toEqual([newToken, peerToken].sort())
    expect(askedWhenSecretCreated.sort()).toEqual([newToken, peerToken].sort())
    expect(cluster.gateway.getSecret).toHaveBeenCalledWith('cc-a-credentials', 'channels')
    expect(cluster.gateway.createSecret).toHaveBeenCalledOnce()
    expect(cluster.gateway.createSecret).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'cc-b-credentials',
        namespace: 'channels',
        stringData: { 'slack-bot-token': newToken },
      })
    )
    expect(cluster.gateway.mutateResource).toHaveBeenCalledOnce()
    expect(cluster.gateway.mutateResource).toHaveBeenCalledWith(
      'communicationchannels',
      'b',
      expect.any(Function),
      'channels'
    )
    expect(cluster.channel('b')!.spec).toEqual(
      expect.objectContaining({
        credentialsSecretRef: { name: 'cc-b-credentials' },
        slackSettings: expect.objectContaining({ botHandle: 'Fixture Bot' }),
      })
    )
    expect(mergeSecret).not.toHaveBeenCalled()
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
      expect(cluster.gateway.mutateResource, label).not.toHaveBeenCalled()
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
