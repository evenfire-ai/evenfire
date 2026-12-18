import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { config } from '../../../src/config.js'
import type { K8sGateway } from '../../../src/k8s.js'
import {
  runSlackSharedWorkspaceStartupCheck,
  slackSharedWorkspaceLogger,
} from '../../../src/services/slackSharedWorkspaceCheck.js'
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

/**
 * S13 (R63-R67, R69, R70, R85, R97): one Slack app per External channel on an admin
 * create and spec PUT. Slack is a local auth.test stub; the cluster is the
 * in-memory gateway, whose `vi.fn` methods are the call log of every write.
 */

const T1 = 'T0FIXTURE1'
const BOT_A = 'U0BOTA00001'
const BOT_B = 'U0BOTB00002'
const BOT_C = 'U0BOTC00003'

let fake: FakeSlackAuthTest
let previousSlackApiRoot: string
let warn: ReturnType<typeof vi.spyOn>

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
  warn = vi.spyOn(slackSharedWorkspaceLogger, 'warn')
})

afterEach(() => {
  vi.restoreAllMocks()
})

function warnEvents(): Array<Record<string, unknown>> {
  return warn.mock.calls.map(call => call[0] as Record<string, unknown>)
}

function signingSecret(): string {
  return `fixture-signing-${Date.now()}`
}

/** A stored Slack channel whose own Secret holds a token of bot user `bot`. */
function addStoredSlackChannel(
  cluster: ReturnType<typeof fakeSlackChannelCluster>,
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

function expectNoTokenLogged(tokens: string[]) {
  const logged = JSON.stringify(warn.mock.calls)
  for (const token of tokens) expect(logged).not.toContain(token)
}

describe('admin CommunicationChannel saves: one Slack app per External channel', () => {
  it('create with the same bot as another channel: 409 naming it, and no Secret is created (R63)', async () => {
    const cluster = fakeSlackChannelCluster()
    const peerToken = addStoredSlackChannel(cluster, 'peer', BOT_A)
    const savedToken = fixtureBotToken('saved')
    fake.identity(savedToken, T1, BOT_A)

    const res = await request(cluster.app())
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'saved' },
        spec: slackSpec({ flag: true }),
        credentials: { 'slack-bot-token': savedToken, 'slack-signing-secret': signingSecret() },
      })

    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({
      code: 'slack_app_shared',
      conflictingChannels: ['channels/peer'],
    })
    expect(res.body.error).toContain('"peer"')
    expect(res.body.error).toContain('credentials')
    // Liveness witness: both tokens were asked, and the peer list was read.
    expect(fake.requests.map(entry => entry.token).sort()).toEqual([peerToken, savedToken].sort())
    expect(cluster.gateway.listResource).toHaveBeenCalledWith('communicationchannels', '*')
    // Nothing was written: the check runs before createSecret.
    expect(cluster.gateway.createSecret).not.toHaveBeenCalled()
    expect(cluster.gateway.createResource).not.toHaveBeenCalled()
    expect(cluster.channel('saved')).toBeUndefined()
    expect(JSON.stringify(res.body)).not.toContain(savedToken)
  })

  it('create with the same bot as another channel that has no credentialsSecretRef: 409 naming it, read from its cc-<name>-credentials Secret (R1-L13)', async () => {
    const cluster = fakeSlackChannelCluster()
    // A channel applied through GitOps without a ref: its token lives in the
    // default Secret, the one the sender resolve and the startup check read.
    const gitopsToken = fixtureBotToken('gitops')
    cluster.addSlackSecret('cc-gitops-credentials', gitopsToken)
    cluster.addChannel('gitops', slackSpec({ flag: true }))
    expect(cluster.channel('gitops')!.spec.credentialsSecretRef).toBeUndefined()
    fake.identity(gitopsToken, T1, BOT_A)
    const savedToken = fixtureBotToken('saved')
    fake.identity(savedToken, T1, BOT_A)

    const res = await request(cluster.app())
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'saved' },
        spec: slackSpec({ flag: true }),
        credentials: { 'slack-bot-token': savedToken, 'slack-signing-secret': signingSecret() },
      })

    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({
      code: 'slack_app_shared',
      conflictingChannels: ['channels/gitops'],
    })
    // Witness: the ref-less channel's default Secret was read and its token asked.
    expect(cluster.gateway.getSecret).toHaveBeenCalledWith('cc-gitops-credentials', 'channels')
    expect(fake.requests.map(entry => entry.token).sort()).toEqual([gitopsToken, savedToken].sort())
    expect(warnEvents()).toEqual([])
    expect(cluster.gateway.createSecret).not.toHaveBeenCalled()
    expect(cluster.gateway.createResource).not.toHaveBeenCalled()
    expectNoTokenLogged([gitopsToken, savedToken])
  })

  it('create with a bot of its own: 201, the Secret and the channel are written', async () => {
    const cluster = fakeSlackChannelCluster()
    const peerToken = addStoredSlackChannel(cluster, 'peer', BOT_A)
    const savedToken = fixtureBotToken('saved')
    fake.identity(savedToken, T1, BOT_B)

    const res = await request(cluster.app())
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'saved' },
        spec: slackSpec({ flag: true }),
        credentials: { 'slack-bot-token': savedToken, 'slack-signing-secret': signingSecret() },
      })

    expect(res.status).toBe(201)
    expect(fake.requests.map(entry => entry.token).sort()).toEqual([peerToken, savedToken].sort())
    expect(cluster.gateway.createSecret).toHaveBeenCalledOnce()
    expect(cluster.gateway.createResource).toHaveBeenCalledOnce()
  })

  it('a spec PUT that keeps a sharing is refused, one that ends it passes, and then the other channel saves (R64, R69)', async () => {
    const cluster = fakeSlackChannelCluster()
    // a and b already share one app (two tokens of bot BOT_A), as a credential
    // update can leave them (ruling D-e).
    const aToken = addStoredSlackChannel(cluster, 'a', BOT_A)
    const bToken = addStoredSlackChannel(cluster, 'b', BOT_A)
    const app = cluster.app()

    const kept = await request(app)
      .put('/admin/communicationchannels/a')
      .send({ spec: slackSpec({ flag: true, botHandle: 'Renamed Bot' }) })
    expect(kept.status).toBe(409)
    expect(kept.body).toMatchObject({
      code: 'slack_app_shared',
      conflictingChannels: ['channels/b'],
    })
    // Witness: the PUT read a's preserved Secret token and b's token.
    expect(fake.requests.map(entry => entry.token).sort()).toEqual([aToken, bToken].sort())
    expect(cluster.gateway.updateResource).not.toHaveBeenCalled()

    // The edit that ends the sharing: a is no longer a Slack channel.
    fake.requests.length = 0
    const ended = await request(app)
      .put('/admin/communicationchannels/a')
      .send({ spec: { hostRef: 'agent-a' } })
    expect(ended.status).toBe(200)
    expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
    expect(cluster.channel('a')!.spec.slackSettings).toBeUndefined()
    // The resulting channel is not a Slack channel: nothing to compare.
    expect(fake.requests).toHaveLength(0)

    // b, the other half of the old sharing, now saves: a is no Slack channel.
    const other = await request(app)
      .put('/admin/communicationchannels/b')
      .send({ spec: slackSpec({ flag: true, botHandle: 'B Bot' }) })
    expect(other.status).toBe(200)
    expect(fake.requests.map(entry => entry.token)).toEqual([bToken])
    expect(cluster.gateway.updateResource).toHaveBeenCalledTimes(2)
  })

  it('Slack rejects the saved channel own token: refused with Slack reason, nothing written (R65)', async () => {
    const cluster = fakeSlackChannelCluster()
    addStoredSlackChannel(cluster, 'peer', BOT_A)
    const savedToken = fixtureBotToken('saved')
    fake.answer(savedToken, {
      kind: 'json',
      status: 200,
      body: { ok: false, error: 'invalid_auth' },
    })

    const res = await request(cluster.app())
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'saved' },
        spec: slackSpec({ flag: true }),
        credentials: { 'slack-bot-token': savedToken, 'slack-signing-secret': signingSecret() },
      })

    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({
      code: 'slack_bot_token_rejected',
      providerError: 'invalid_auth',
    })
    expect(res.body.error).toContain('invalid_auth')
    // Witness: only the saved token was asked.
    expect(fake.requests.map(entry => entry.token)).toEqual([savedToken])
    expect(cluster.gateway.createSecret).not.toHaveBeenCalled()
    expect(cluster.gateway.createResource).not.toHaveBeenCalled()
  })

  it('Slack rejects the stored own token on a spec PUT: refused with Slack reason (R65)', async () => {
    const cluster = fakeSlackChannelCluster()
    const ownToken = addStoredSlackChannel(cluster, 'own', null)
    fake.answer(ownToken, {
      kind: 'json',
      status: 200,
      body: { ok: false, error: 'token_revoked' },
    })

    const res = await request(cluster.app())
      .put('/admin/communicationchannels/own')
      .send({ spec: slackSpec({ flag: true }) })

    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({
      code: 'slack_bot_token_rejected',
      providerError: 'token_revoked',
    })
    expect(fake.requests.map(entry => entry.token)).toEqual([ownToken])
    expect(cluster.gateway.updateResource).not.toHaveBeenCalled()
  })

  it('no answer from Slack for the saved token: 503, nothing written (R66)', async () => {
    const cluster = fakeSlackChannelCluster()
    addStoredSlackChannel(cluster, 'peer', BOT_A)
    const savedToken = fixtureBotToken('saved')
    fake.answer(savedToken, { kind: 'json', status: 500, body: { ok: false } })

    const res = await request(cluster.app())
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'saved' },
        spec: slackSpec({ flag: true }),
        credentials: { 'slack-bot-token': savedToken, 'slack-signing-secret': signingSecret() },
      })

    expect(res.status).toBe(503)
    expect(res.body).toMatchObject({ code: 'slack_app_check_unavailable' })
    expect(res.body.error).toMatch(/This request saved nothing\. Try again\.$/)
    expect(fake.requests.map(entry => entry.token)).toEqual([savedToken])
    expect(warnEvents()).toEqual([
      {
        event: 'slack_app_check_slack_unavailable',
        channel: 'channels/saved',
        savedChannel: 'channels/saved',
        providerError: 'http_500',
      },
    ])
    expect(cluster.gateway.createSecret).not.toHaveBeenCalled()
    expect(cluster.gateway.createResource).not.toHaveBeenCalled()
    expectNoTokenLogged([savedToken])
  })

  it("no answer from Slack for another channel's token (timeout): 503, not skipped (R66)", async () => {
    const cluster = fakeSlackChannelCluster()
    const peerToken = addStoredSlackChannel(cluster, 'peer', null)
    fake.answer(peerToken, { kind: 'hang' })
    const ownToken = addStoredSlackChannel(cluster, 'own', BOT_B)

    const res = await request(cluster.app())
      .put('/admin/communicationchannels/own')
      .send({ spec: slackSpec({ flag: true }) })

    expect(res.status).toBe(503)
    expect(res.body).toMatchObject({ code: 'slack_app_check_unavailable' })
    expect(res.body.error).toMatch(/This request saved nothing\. Try again\.$/)
    expect(fake.requests.map(entry => entry.token).sort()).toEqual([ownToken, peerToken].sort())
    expect(warnEvents()).toEqual([
      {
        event: 'slack_app_check_slack_unavailable',
        channel: 'channels/peer',
        savedChannel: 'channels/own',
        providerError: 'timeout',
      },
    ])
    expect(cluster.gateway.updateResource).not.toHaveBeenCalled()
    expectNoTokenLogged([ownToken, peerToken])
  }, 10_000)

  it("another channel's token gets a Slack error that is no verdict on the token (internal_error): 503, not skipped (R66)", async () => {
    const cluster = fakeSlackChannelCluster()
    const peerToken = addStoredSlackChannel(cluster, 'peer', null)
    fake.answer(peerToken, {
      kind: 'json',
      status: 200,
      body: { ok: false, error: 'internal_error' },
    })
    const ownToken = addStoredSlackChannel(cluster, 'own', BOT_B)

    const res = await request(cluster.app())
      .put('/admin/communicationchannels/own')
      .send({ spec: slackSpec({ flag: true }) })

    expect(res.status).toBe(503)
    expect(res.body).toMatchObject({ code: 'slack_app_check_unavailable' })
    // Witness: both tokens were asked.
    expect(fake.requests.map(entry => entry.token).sort()).toEqual([ownToken, peerToken].sort())
    expect(warnEvents()).toEqual([
      {
        event: 'slack_app_check_slack_unavailable',
        channel: 'channels/peer',
        savedChannel: 'channels/own',
        providerError: 'internal_error',
      },
    ])
    expect(cluster.gateway.updateResource).not.toHaveBeenCalled()
  })

  it('a network failure before Slack answers the saved token: 503, nothing written (R66)', async () => {
    const cluster = fakeSlackChannelCluster()
    addStoredSlackChannel(cluster, 'peer', BOT_A)
    // A port nothing listens on: a stub server started and closed again.
    const closed = await startFakeSlackAuthTest()
    const closedRoot = closed.baseUrl
    await closed.close()
    config.workflowApprovalSlackApiRoot = closedRoot
    let res: request.Response
    try {
      res = await request(cluster.app())
        .post('/admin/communicationchannels')
        .send({
          metadata: { name: 'saved' },
          spec: slackSpec({ flag: true }),
          credentials: {
            'slack-bot-token': fixtureBotToken('saved'),
            'slack-signing-secret': signingSecret(),
          },
        })
    } finally {
      config.workflowApprovalSlackApiRoot = fake.baseUrl
    }

    expect(res.status).toBe(503)
    expect(res.body).toMatchObject({ code: 'slack_app_check_unavailable' })
    // Witness: the check ran and logged the saved channel's missing answer.
    expect(warnEvents()).toEqual([
      expect.objectContaining({
        event: 'slack_app_check_slack_unavailable',
        channel: 'channels/saved',
        savedChannel: 'channels/saved',
      }),
    ])
    expect(cluster.gateway.createSecret).not.toHaveBeenCalled()
    expect(cluster.gateway.createResource).not.toHaveBeenCalled()
  })

  it('after the credential update gives one of two sharing channels another app, the other spec saves (R69, SP-15)', async () => {
    const cluster = fakeSlackChannelCluster()
    addStoredSlackChannel(cluster, 'a', BOT_A)
    addStoredSlackChannel(cluster, 'b', BOT_A)
    const app = cluster.app()

    const refused = await request(app)
      .put('/admin/communicationchannels/a')
      .send({ spec: slackSpec({ flag: true, botHandle: 'A Bot' }) })
    expect(refused.status).toBe(409)
    expect(refused.body).toMatchObject({ conflictingChannels: ['channels/b'] })

    // The credential update (exempt from the check, ruling D-e) rewrites b's
    // Secret with the bot token of another Slack app.
    const bNewToken = fixtureBotToken('b-new')
    cluster.addSlackSecret('cc-b-credentials', bNewToken)
    fake.identity(bNewToken, T1, BOT_B)
    fake.requests.length = 0

    const saved = await request(app)
      .put('/admin/communicationchannels/a')
      .send({ spec: slackSpec({ flag: true, botHandle: 'A Bot' }) })
    expect(saved.status).toBe(200)
    // Witness: the save asked b's new token, and a was written.
    expect(fake.requests.map(entry => entry.token)).toContain(bNewToken)
    expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
    expect(cluster.channel('a')!.spec.slackSettings).toMatchObject({ botHandle: 'A Bot' })
  })

  it('two concurrent creates that give two channels the same app both pass, and the startup log shows the pair (R85, filed)', async () => {
    const cluster = fakeSlackChannelCluster()
    const firstToken = fixtureBotToken('first')
    const secondToken = fixtureBotToken('second')
    fake.identity(firstToken, T1, BOT_A)
    fake.identity(secondToken, T1, BOT_A)
    // Hold each check's channel list until both checks have read it, so both
    // read before either write lands.
    const list = cluster.gateway.listResource.getMockImplementation()!
    let reads = 0
    let release!: () => void
    const bothRead = new Promise<void>(resolve => {
      release = resolve
    })
    cluster.gateway.listResource.mockImplementation(async (plural: string, namespace?: string) => {
      const snapshot = await list(plural, namespace)
      reads += 1
      if (reads === 2) release()
      await bothRead
      return snapshot
    })
    const app = cluster.app()
    const create = (name: string, token: string) =>
      request(app)
        .post('/admin/communicationchannels')
        .send({
          metadata: { name },
          spec: slackSpec({ flag: true }),
          credentials: { 'slack-bot-token': token, 'slack-signing-secret': signingSecret() },
        })

    const [first, second] = await Promise.all([
      create('first', firstToken),
      create('second', secondToken),
    ])

    expect(first.status).toBe(201)
    expect(second.status).toBe(201)
    expect(reads).toBe(2)
    expect(cluster.gateway.createResource).toHaveBeenCalledTimes(2)

    const error = vi.spyOn(slackSharedWorkspaceLogger, 'error')
    await runSlackSharedWorkspaceStartupCheck(cluster.gateway as unknown as K8sGateway)
    expect(error).toHaveBeenCalledOnce()
    const logged = error.mock.calls[0]![0] as { event: string; channels: string[] }
    expect(logged.event).toBe('slack_shared_app')
    expect([...logged.channels].sort()).toEqual(['channels/first', 'channels/second'])
  })

  it("Slack rejects another channel's token (revoked), and another has none: both skipped and logged, the save passes (R67)", async () => {
    const cluster = fakeSlackChannelCluster()
    const revokedToken = addStoredSlackChannel(cluster, 'revoked', null)
    fake.answer(revokedToken, {
      kind: 'json',
      status: 200,
      body: { ok: false, error: 'token_revoked' },
    })
    cluster.addSlackSecret('cc-tokenless-credentials', null)
    cluster.addChannel('tokenless', slackSpec({ flag: true, secret: 'cc-tokenless-credentials' }))
    const savedToken = fixtureBotToken('saved')
    fake.identity(savedToken, T1, BOT_C)

    const res = await request(cluster.app())
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'saved' },
        spec: slackSpec({ flag: true }),
        credentials: { 'slack-bot-token': savedToken, 'slack-signing-secret': signingSecret() },
      })

    expect(res.status).toBe(201)
    // Witness: the revoked token was asked.
    expect(fake.requests.map(entry => entry.token).sort()).toEqual(
      [revokedToken, savedToken].sort()
    )
    expect(warnEvents().sort((x, y) => String(x.channel).localeCompare(String(y.channel)))).toEqual(
      [
        {
          event: 'slack_app_check_channel_skipped',
          channel: 'channels/revoked',
          savedChannel: 'channels/saved',
          providerError: 'token_revoked',
        },
        {
          event: 'slack_app_check_channel_skipped',
          channel: 'channels/tokenless',
          savedChannel: 'channels/saved',
          providerError: 'slack_bot_token_missing',
        },
      ]
    )
    expect(cluster.gateway.createSecret).toHaveBeenCalledOnce()
    expect(cluster.gateway.createResource).toHaveBeenCalledOnce()
    expectNoTokenLogged([revokedToken, savedToken])
  })

  it('create without a credentials envelope over its own existing Secret is not compared, and the startup log shows the sharing (R70)', async () => {
    const cluster = fakeSlackChannelCluster()
    const peerToken = addStoredSlackChannel(cluster, 'peer', BOT_A)
    // The channel's own Secret is left over and holds a token of peer's app.
    const leftoverToken = fixtureBotToken('leftover')
    cluster.addSlackSecret('cc-leftover-credentials', leftoverToken)
    fake.identity(leftoverToken, T1, BOT_A)

    const res = await request(cluster.app())
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'leftover' },
        spec: slackSpec({ flag: true, secret: 'cc-leftover-credentials' }),
      })

    expect(res.status).toBe(201)
    // Liveness witness: the channel was written.
    expect(cluster.gateway.createResource).toHaveBeenCalledOnce()
    expect(cluster.channel('leftover')).toBeDefined()
    // That Secret's token was not compared (no Slack call), and no Secret was created.
    expect(fake.requests).toHaveLength(0)
    expect(cluster.gateway.createSecret).not.toHaveBeenCalled()

    const error = vi.spyOn(slackSharedWorkspaceLogger, 'error')
    await runSlackSharedWorkspaceStartupCheck(cluster.gateway as unknown as K8sGateway)
    expect(fake.requests.map(entry => entry.token).sort()).toEqual(
      [leftoverToken, peerToken].sort()
    )
    expect(error.mock.calls.map(call => call[0])).toEqual([
      {
        event: 'slack_shared_app',
        channels: ['channels/peer', 'channels/leftover'],
        workspaces: [T1],
      },
    ])
  })

  it('a spec PUT that carries replyOnlyWhenMentioned stores it as sent (R97)', async () => {
    const cluster = fakeSlackChannelCluster()
    const ownToken = addStoredSlackChannel(cluster, 'own', BOT_A, { flag: false })
    const app = cluster.app()

    const on = await request(app)
      .put('/admin/communicationchannels/own')
      .send({ spec: slackSpec({ flag: true, secret: 'cc-own-credentials' }) })
    expect(on.status).toBe(200)
    expect(cluster.channel('own')!.spec.slackSettings).toMatchObject({
      replyOnlyWhenMentioned: true,
    })

    const off = await request(app)
      .put('/admin/communicationchannels/own')
      .send({ spec: slackSpec({ flag: false, secret: 'cc-own-credentials' }) })
    expect(off.status).toBe(200)
    expect(cluster.channel('own')!.spec.slackSettings).toMatchObject({
      replyOnlyWhenMentioned: false,
    })

    // Witness: the one-app check ran on both saves, and both were written.
    expect(fake.requests.map(entry => entry.token)).toEqual([ownToken, ownToken])
    expect(cluster.gateway.updateResource).toHaveBeenCalledTimes(2)
  })
})
