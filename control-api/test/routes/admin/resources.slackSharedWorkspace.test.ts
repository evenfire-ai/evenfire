import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { config } from '../../../src/config.js'
import type { K8sGateway } from '../../../src/k8s.js'
import { K8sConflictError } from '../../../src/services/resourceService.js'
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
 * One Slack app per External channel on an admin create: a create whose
 * credentials carry `slack-bot-token` is checked before anything is written,
 * and so is a create or a spec PUT that attaches a stored Secret. Slack is a
 * local auth.test stub; the cluster is the in-memory gateway, whose `vi.fn`
 * methods are the call log of every write.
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

/** A Telegram-only spec: not a Slack channel. */
const TELEGRAM_ONLY_SPEC = {
  hostRef: 'agent-a',
  telegram: [{ channelId: '-1001', chatType: 'group', userIds: ['123'] }],
}

type Cluster = ReturnType<typeof fakeSlackChannelCluster>
const OWN_REF = { credentialsSecretRef: { name: 'cc-own-credentials' } }

/**
 * Spec PUTs of a channel that keeps its credentials ref: none is checked. `stored` is the spec the PUT must leave in the cluster,
 * with the credentials ref the route preserves.
 */
const SPEC_PUT_ROWS: Array<{
  row: string
  setup: (cluster: Cluster) => {
    name: string
    spec: Record<string, unknown>
    stored: Record<string, unknown>
  }
}> = [
  {
    row: 'enabling over a shared stored token',
    setup: cluster => {
      addStoredSlackChannel(cluster, 'peer', BOT_A)
      const storedToken = fixtureBotToken('own-shared')
      cluster.addSlackSecret('cc-own-credentials', storedToken)
      fake.identity(storedToken, T1, BOT_A)
      cluster.addChannel('own', { hostRef: 'agent-a', ...OWN_REF })
      const spec = slackSpec({ flag: true })
      return { name: 'own', spec, stored: { ...spec, ...OWN_REF } }
    },
  },
  {
    row: 'enabling over a rejected stored token with a silent peer',
    setup: cluster => {
      const peerToken = addStoredSlackChannel(cluster, 'peer', null)
      fake.answer(peerToken, { kind: 'hang' })
      const storedToken = fixtureBotToken('own-rejected')
      cluster.addSlackSecret('cc-own-credentials', storedToken)
      fake.answer(storedToken, {
        kind: 'json',
        status: 200,
        body: { ok: false, error: 'token_revoked' },
      })
      cluster.addChannel('own', { hostRef: 'agent-a', ...OWN_REF })
      const spec = slackSpec({ flag: true })
      return { name: 'own', spec, stored: { ...spec, ...OWN_REF } }
    },
  },
  {
    row: 'enabling over a header-refused stored token',
    setup: cluster => {
      addStoredSlackChannel(cluster, 'peer', BOT_A)
      const refused = `${['xoxb', 'fixture', 'header-refused'].join('-')}\n${'more'}`
      cluster.addSlackSecret('cc-own-credentials', refused)
      cluster.addChannel('own', { hostRef: 'agent-a', ...OWN_REF })
      const spec = slackSpec({ flag: true })
      return { name: 'own', spec, stored: { ...spec, ...OWN_REF } }
    },
  },
  {
    row: 'Slack to Slack while sharing',
    setup: cluster => {
      addStoredSlackChannel(cluster, 'own', BOT_A)
      addStoredSlackChannel(cluster, 'peer', BOT_A)
      const spec = slackSpec({ flag: true, botHandle: 'Renamed Bot' })
      return { name: 'own', spec, stored: { ...spec, ...OWN_REF } }
    },
  },
  {
    row: 'a settings-only Slack spec gaining a handle',
    setup: cluster => {
      addStoredSlackChannel(cluster, 'peer', BOT_A)
      const storedToken = fixtureBotToken('own-flagged')
      cluster.addSlackSecret('cc-own-credentials', storedToken)
      fake.identity(storedToken, T1, BOT_A)
      cluster.addChannel('own', {
        hostRef: 'agent-a',
        ...OWN_REF,
        slackSettings: { replyInThreads: true },
      })
      const spec = {
        hostRef: 'agent-a',
        slackSettings: { replyInThreads: true, botHandle: 'Fixture Bot' },
      }
      return { name: 'own', spec, stored: { ...spec, ...OWN_REF } }
    },
  },
  {
    row: 'not Slack to not Slack',
    setup: cluster => {
      addStoredSlackChannel(cluster, 'peer', BOT_A)
      const storedToken = fixtureBotToken('own-plain')
      cluster.addSlackSecret('cc-own-credentials', storedToken)
      fake.identity(storedToken, T1, BOT_A)
      cluster.addChannel('own', { hostRef: 'agent-a', ...OWN_REF, displayName: 'Before' })
      const spec = { hostRef: 'agent-a', displayName: 'After' }
      return { name: 'own', spec, stored: { ...spec, ...OWN_REF } }
    },
  },
]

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
    // The exact 409 text names the conflicting channel and where to fix it (T-A7).
    expect(res.body.error).toBe(
      `This channel's bot token belongs to the same Slack app as the External channel "peer". ` +
        'Each External channel needs its own Slack app. Enter the bot token of another Slack app ' +
        "in this channel's credentials and save again. If a channel named here does not use Slack, " +
        'clear its Slack bot token first: on its Edit page, choose Slack as the provider, clear the ' +
        'token and save.'
    )
    // Liveness witness: both tokens were asked, and the peer list was read
    // from the namespace of the channel being saved.
    expect(fake.requests.map(entry => entry.token).sort()).toEqual([peerToken, savedToken].sort())
    expect(cluster.gateway.listResource).toHaveBeenCalledWith('communicationchannels', 'channels')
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

  it('create with the same bot as the leftover Secret of a channel that is not Slack and has no ref: 201, the Secret is not read', async () => {
    const cluster = fakeSlackChannelCluster()
    const leftover = fixtureBotToken('leftover')
    cluster.addSlackSecret('cc-other-credentials', leftover)
    cluster.addChannel('other', TELEGRAM_ONLY_SPEC)
    fake.identity(leftover, T1, BOT_A)
    const savedToken = fixtureBotToken('saved')
    fake.identity(savedToken, T1, BOT_A)

    const res = await request(cluster.app())
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'saved' },
        spec: slackSpec({ flag: true }),
        credentials: { 'slack-bot-token': savedToken, 'slack-signing-secret': signingSecret() },
      })

    expect(res.status).toBe(201)
    // Witness: the check ran on the saved token and listed the channels.
    expect(fake.requests.map(entry => entry.token)).toEqual([savedToken])
    expect(cluster.gateway.listResource).toHaveBeenCalledWith('communicationchannels', 'channels')
    expect(cluster.gateway.getSecret).not.toHaveBeenCalledWith('cc-other-credentials', 'channels')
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

  it('a spec PUT of a channel that is already Slack makes no Slack call, even while it shares its app (D2)', async () => {
    const cluster = fakeSlackChannelCluster()
    // a and b already share one app (two tokens of bot BOT_A), as kubectl,
    // GitOps or a sharing older than the check can leave them.
    addStoredSlackChannel(cluster, 'a', BOT_A)
    addStoredSlackChannel(cluster, 'b', BOT_A)
    const app = cluster.app()

    const res = await request(app)
      .put('/admin/communicationchannels/a')
      .send({ spec: slackSpec({ flag: true, botHandle: 'Renamed Bot' }) })

    expect(res.status).toBe(200)
    // Negative assertion: the spec PUT made no Slack call.
    expect(fake.requests).toHaveLength(0)
    // Liveness witness: the PUT was written and the stored handle changed.
    expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
    expect(cluster.channel('a')!.spec.slackSettings).toMatchObject({ botHandle: 'Renamed Bot' })
  })

  it('a spec PUT that ends a sharing (Slack to not Slack) passes with no Slack call (R64)', async () => {
    const cluster = fakeSlackChannelCluster()
    // a and b already share one app (two tokens of bot BOT_A).
    addStoredSlackChannel(cluster, 'a', BOT_A)
    addStoredSlackChannel(cluster, 'b', BOT_A)

    const res = await request(cluster.app())
      .put('/admin/communicationchannels/a')
      .send({ spec: { hostRef: 'agent-a' } })

    expect(res.status).toBe(200)
    // Negative assertion: the resulting channel is not a Slack channel, so
    // there is nothing to compare and no Slack call.
    expect(fake.requests).toHaveLength(0)
    // Liveness witness: the PUT was written and a is no longer a Slack channel.
    expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
    expect(cluster.channel('a')!.spec.slackSettings).toBeUndefined()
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

  it('a spec PUT of a Slack channel is not refused for a rejected stored token or a peer without an answer (D2)', async () => {
    const cluster = fakeSlackChannelCluster()
    const ownToken = addStoredSlackChannel(cluster, 'own', null)
    fake.answer(ownToken, {
      kind: 'json',
      status: 200,
      body: { ok: false, error: 'token_revoked' },
    })
    const peerToken = addStoredSlackChannel(cluster, 'peer', null)
    fake.answer(peerToken, { kind: 'hang' })

    const res = await request(cluster.app())
      .put('/admin/communicationchannels/own')
      .send({ spec: slackSpec({ flag: true, botHandle: 'Renamed Bot' }) })

    expect(res.status).toBe(200)
    // Negative assertion: neither the rejected own token nor the hanging peer
    // token was asked.
    expect(fake.requests).toHaveLength(0)
    // Liveness witness: the PUT was written.
    expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
    expect(cluster.channel('own')!.spec.slackSettings).toMatchObject({ botHandle: 'Renamed Bot' })
  })

  it('a spec PUT that enables Slack and keeps its ref does not check the stored token', async () => {
    const cluster = fakeSlackChannelCluster()
    const storedToken = fixtureBotToken('stored')
    addStoredSlackChannel(cluster, 'peer', BOT_A)
    cluster.addSlackSecret('cc-own-credentials', storedToken)
    cluster.addChannel('own', {
      hostRef: 'agent-a',
      credentialsSecretRef: { name: 'cc-own-credentials' },
    })
    fake.identity(storedToken, T1, BOT_A)
    const app = cluster.app()

    // The stored token's app is held by a peer: the enabling PUT saves.
    const shared = await request(app)
      .put('/admin/communicationchannels/own')
      .send({ spec: slackSpec({ flag: true }) })
    expect(shared.status).toBe(200)
    // Negative assertion: no Slack call.
    expect(fake.requests).toHaveLength(0)
    // Liveness witness: the PUT was written.
    expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
    expect(cluster.channel('own')!.spec.slackSettings).toBeDefined()

    // Another app's token stored in the channel's Secret: the PUT saves the same way.
    const ownToken = fixtureBotToken('own')
    cluster.addSlackSecret('cc-own-credentials', ownToken)
    fake.identity(ownToken, T1, BOT_B)
    cluster.addChannel('own', {
      hostRef: 'agent-a',
      credentialsSecretRef: { name: 'cc-own-credentials' },
    })

    const saved = await request(app)
      .put('/admin/communicationchannels/own')
      .send({ spec: slackSpec({ flag: true }) })
    expect(saved.status).toBe(200)
    expect(fake.requests).toHaveLength(0)
    expect(cluster.gateway.updateResource).toHaveBeenCalledTimes(2)
    expect(cluster.channel('own')!.spec.slackSettings).toBeDefined()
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

  it('enabling PUT: a rejected stored token or a peer without an answer does not refuse it', async () => {
    const cluster = fakeSlackChannelCluster()
    const rejectedToken = fixtureBotToken('rejected')
    cluster.addSlackSecret('cc-own-credentials', rejectedToken)
    const notSlack = { hostRef: 'agent-a', credentialsSecretRef: { name: 'cc-own-credentials' } }
    cluster.addChannel('own', notSlack)
    fake.answer(rejectedToken, {
      kind: 'json',
      status: 200,
      body: { ok: false, error: 'token_revoked' },
    })
    const app = cluster.app()

    const rejected = await request(app)
      .put('/admin/communicationchannels/own')
      .send({ spec: slackSpec({ flag: true }) })
    expect(rejected.status).toBe(200)
    // Negative assertions: no Slack call and no check line.
    expect(fake.requests).toHaveLength(0)
    expect(warnEvents()).toEqual([])
    // Liveness witness: the PUT was written.
    expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()

    // A peer whose token Slack does not answer for (timeout, internal_error).
    const uniqueToken = fixtureBotToken('unique')
    cluster.addSlackSecret('cc-own-credentials', uniqueToken)
    fake.identity(uniqueToken, T1, BOT_B)
    const peerToken = addStoredSlackChannel(cluster, 'peer', null)
    fake.answer(peerToken, { kind: 'hang' })
    cluster.addChannel('own', notSlack)

    const timedOut = await request(app)
      .put('/admin/communicationchannels/own')
      .send({ spec: slackSpec({ flag: true }) })
    expect(timedOut.status).toBe(200)
    expect(fake.requests).toHaveLength(0)
    expect(warnEvents()).toEqual([])
    expect(cluster.gateway.updateResource).toHaveBeenCalledTimes(2)

    fake.answer(peerToken, {
      kind: 'json',
      status: 200,
      body: { ok: false, error: 'internal_error' },
    })
    cluster.addChannel('own', notSlack)

    const internalError = await request(app)
      .put('/admin/communicationchannels/own')
      .send({ spec: slackSpec({ flag: true }) })
    expect(internalError.status).toBe(200)
    expect(fake.requests).toHaveLength(0)
    expect(warnEvents()).toEqual([])
    expect(cluster.gateway.updateResource).toHaveBeenCalledTimes(3)
    expect(cluster.channel('own')!.spec.slackSettings).toBeDefined()
  })

  it('no spec PUT that keeps its ref asks Slack, whichever Slack predicate its specs meet', async () => {
    const cluster = fakeSlackChannelCluster()

    // Stored spec with only slackSettings.replyInThreads is already a Slack
    // channel for the check (not for providersEnabled): adding botHandle is
    // not an enabling PUT and makes no Slack call.
    const storedToken = fixtureBotToken('flagged')
    fake.identity(storedToken, T1, BOT_A)
    cluster.addSlackSecret('cc-flagged-credentials', storedToken)
    cluster.addChannel('flagged', {
      hostRef: 'agent-a',
      credentialsSecretRef: { name: 'cc-flagged-credentials' },
      slackSettings: { replyInThreads: true },
    })
    const app = cluster.app()

    const updated = await request(app)
      .put('/admin/communicationchannels/flagged')
      .send({
        spec: {
          hostRef: 'agent-a',
          slackSettings: { replyInThreads: true, botHandle: 'Fixture Bot' },
        },
      })
    expect(updated.status).toBe(200)
    expect(fake.requests).toHaveLength(0)
    // Liveness witness: the PUT was written.
    expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
    expect(cluster.channel('flagged')!.spec.slackSettings).toMatchObject({
      botHandle: 'Fixture Bot',
    })

    // A stored spec with only its ref is not a Slack channel; a PUT whose slackSettings holds
    // only replyInThreads turns it into one, and makes no Slack call either.
    fake.requests.length = 0
    const bareToken = fixtureBotToken('bare')
    fake.identity(bareToken, T1, BOT_C)
    cluster.addSlackSecret('cc-bare-credentials', bareToken)
    cluster.addChannel('bare', { credentialsSecretRef: { name: 'cc-bare-credentials' } })

    const enabled = await request(app)
      .put('/admin/communicationchannels/bare')
      .send({
        spec: {
          hostRef: 'agent-a',
          slackSettings: { replyInThreads: true },
        },
      })
    expect(enabled.status).toBe(200)
    expect(fake.requests).toHaveLength(0)
    // Liveness witness: the PUT was written.
    expect(cluster.gateway.updateResource).toHaveBeenCalledTimes(2)
    expect(cluster.channel('bare')!.spec.slackSettings).toEqual({ replyInThreads: true })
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

  it('a sharing older than the check does not block later spec PUTs, which make no Slack call (D2)', async () => {
    const cluster = fakeSlackChannelCluster()
    // a and b already share one app, as kubectl, GitOps or a sharing older
    // than the check can leave them.
    addStoredSlackChannel(cluster, 'a', BOT_A)
    addStoredSlackChannel(cluster, 'b', BOT_A)
    const app = cluster.app()

    const first = await request(app)
      .put('/admin/communicationchannels/a')
      .send({ spec: slackSpec({ flag: true, botHandle: 'A Bot' }) })
    expect(first.status).toBe(200)
    expect(fake.requests).toHaveLength(0)
    expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
    expect(cluster.channel('a')!.spec.slackSettings).toMatchObject({ botHandle: 'A Bot' })

    // A later Secret rewrite outside the API (kubectl, GitOps) does not bring
    // the Slack call back on the next spec PUT.
    const bNewToken = fixtureBotToken('b-new')
    cluster.addSlackSecret('cc-b-credentials', bNewToken)
    fake.identity(bNewToken, T1, BOT_B)
    const saved = await request(app)
      .put('/admin/communicationchannels/a')
      .send({ spec: slackSpec({ flag: true, botHandle: 'A Bot Again' }) })
    expect(saved.status).toBe(200)
    expect(fake.requests).toHaveLength(0)
    expect(cluster.gateway.updateResource).toHaveBeenCalledTimes(2)
    expect(cluster.channel('a')!.spec.slackSettings).toMatchObject({ botHandle: 'A Bot Again' })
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

  /** Saves that send no token and attach the Secret `cc-own-credentials`, which no channel references. */
  const ATTACH_ROWS = [
    {
      save: 'spec PUT of a Slack channel stored without a ref',
      stored: slackSpec({ flag: true }),
      method: 'put',
      sendsRef: false,
      slack: true,
    },
    { save: 'create that names it', stored: null, method: 'post', sendsRef: true, slack: true },
    {
      save: 'spec PUT that names it',
      stored: TELEGRAM_ONLY_SPEC,
      method: 'put',
      sendsRef: true,
      slack: true,
    },
    {
      save: 'spec PUT without a ref',
      stored: TELEGRAM_ONLY_SPEC,
      method: 'put',
      sendsRef: false,
      slack: true,
    },
    {
      save: 'spec PUT of a channel that is not Slack',
      stored: TELEGRAM_ONLY_SPEC,
      method: 'put',
      sendsRef: false,
      slack: false,
    },
  ] as const

  async function attachOwnSecret(
    cluster: Cluster,
    row: (typeof ATTACH_ROWS)[number]
  ): Promise<request.Response> {
    if (row.stored) cluster.addChannel('own', row.stored)
    const spec = {
      ...(row.slack
        ? slackSpec({ flag: true })
        : { ...TELEGRAM_ONLY_SPEC, displayName: 'Renamed' }),
      ...(row.sendsRef ? OWN_REF : {}),
    }
    return row.method === 'post'
      ? request(cluster.app())
          .post('/admin/communicationchannels')
          .send({ metadata: { name: 'own' }, spec })
      : request(cluster.app()).put('/admin/communicationchannels/own').send({ spec })
  }

  it.each(ATTACH_ROWS)(
    'attaching a leftover Secret with a token of another channel app is 409: $save',
    async row => {
      const cluster = fakeSlackChannelCluster()
      const peerToken = addStoredSlackChannel(cluster, 'peer', BOT_A)
      const leftover = fixtureBotToken('leftover')
      cluster.addSlackSecret('cc-own-credentials', leftover)
      fake.identity(leftover, T1, BOT_A)

      const res = await attachOwnSecret(cluster, row)

      expect(res.status).toBe(409)
      expect(res.body).toMatchObject({
        code: 'slack_app_shared',
        conflictingChannels: ['channels/peer'],
      })
      // Liveness witness: both tokens were compared.
      expect(fake.requests.map(entry => entry.token).sort()).toEqual([leftover, peerToken].sort())
      expect(cluster.gateway.createResource).not.toHaveBeenCalled()
      expect(cluster.gateway.updateResource).not.toHaveBeenCalled()
    }
  )

  it.each(ATTACH_ROWS)(
    'attaching a leftover Secret with a token of its own app is written, and the next PUT asks nothing: $save',
    async row => {
      const cluster = fakeSlackChannelCluster()
      const peerToken = addStoredSlackChannel(cluster, 'peer', BOT_A)
      const leftover = fixtureBotToken('leftover')
      cluster.addSlackSecret('cc-own-credentials', leftover)
      fake.identity(leftover, T1, BOT_B)

      const res = await attachOwnSecret(cluster, row)

      expect(res.status).toBe(row.method === 'post' ? 201 : 200)
      expect(cluster.channel('own')!.spec).toMatchObject(OWN_REF)
      expect(fake.requests.map(entry => entry.token).sort()).toEqual([leftover, peerToken].sort())

      fake.requests.length = 0
      cluster.gateway.updateResource.mockClear()
      const next = await request(cluster.app())
        .put('/admin/communicationchannels/own')
        .send({ spec: slackSpec({ flag: false }) })
      expect(next.status).toBe(200)
      expect(fake.requests).toHaveLength(0)
      // Liveness witness: that PUT was written.
      expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
    }
  )

  it.each(ATTACH_ROWS)(
    'attaching a leftover Secret whose token Slack rejects is refused only on a Slack channel: $save',
    async row => {
      const cluster = fakeSlackChannelCluster()
      const revoked = fixtureBotToken('revoked')
      cluster.addSlackSecret('cc-own-credentials', revoked)
      fake.answer(revoked, {
        kind: 'json',
        status: 200,
        body: { ok: false, error: 'token_revoked' },
      })

      const res = await attachOwnSecret(cluster, row)

      // Liveness witness: Slack was asked about the leftover token.
      expect(fake.requests.map(entry => entry.token)).toEqual([revoked])
      if (row.slack) {
        expect(res.status).toBe(400)
        expect(res.body.code).toBe('slack_bot_token_rejected')
        expect(cluster.gateway.createResource).not.toHaveBeenCalled()
        expect(cluster.gateway.updateResource).not.toHaveBeenCalled()
      } else {
        expect(res.status).toBe(200)
        expect(cluster.channel('own')!.spec).toMatchObject({ displayName: 'Renamed' })
      }
    }
  )

  it.each(['team_access_not_granted', 'unreadable Secret'])(
    'a channel that is not Slack and gives no answer is named in the 503: %s',
    async cause => {
      const cluster = fakeSlackChannelCluster()
      const oldToken = fixtureBotToken('old')
      cluster.addSlackSecret('cc-old-credentials', oldToken)
      cluster.addChannel('old', {
        ...TELEGRAM_ONLY_SPEC,
        credentialsSecretRef: { name: 'cc-old-credentials' },
      })
      if (cause === 'unreadable Secret') {
        cluster.gateway.getSecret.mockRejectedValue(
          Object.assign(new Error('fixture apiserver failure'), { code: 500 })
        )
      } else {
        fake.answer(oldToken, { kind: 'json', status: 200, body: { ok: false, error: cause } })
      }
      const newToken = fixtureBotToken('new')
      fake.identity(newToken, T1, BOT_B)

      const res = await request(cluster.app())
        .post('/admin/communicationchannels')
        .send({
          metadata: { name: 'new' },
          spec: slackSpec({ flag: true }),
          credentials: { 'slack-bot-token': newToken, 'slack-signing-secret': signingSecret() },
        })

      expect(res.status).toBe(503)
      expect(res.body.unansweredChannels).toEqual(['channels/old'])
      expect(res.body.error).toContain('External channels without an answer: "old".')
      expect(cluster.gateway.createSecret).not.toHaveBeenCalled()
      expect(cluster.gateway.createResource).not.toHaveBeenCalled()
    }
  )

  it('a spec PUT that carries replyOnlyWhenMentioned stores it as sent (R97)', async () => {
    const cluster = fakeSlackChannelCluster()
    addStoredSlackChannel(cluster, 'own', BOT_A, { flag: false })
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

    // Witness: both saves were written, and neither ran the one-app check.
    expect(cluster.gateway.updateResource).toHaveBeenCalledTimes(2)
    expect(fake.requests).toHaveLength(0)
  })

  it('header-refused tokens are a verdict, and no log line holds a token or an error message', async () => {
    const tokenMarker = 'fixture-header-refused-marker'
    const refusedToken = `${['xoxb', 'fixture', tokenMarker].join('-')}\n${'more'}`
    const error = vi.spyOn(slackSharedWorkspaceLogger, 'error')
    const info = vi.spyOn(slackSharedWorkspaceLogger, 'info')
    const capturedLines = () =>
      JSON.stringify([...warn.mock.calls, ...error.mock.calls, ...info.mock.calls])
    const expectNoTokenOrMarker = (tokens: string[], marker?: string) => {
      const logged = capturedLines()
      for (const token of tokens) expect(logged).not.toContain(token)
      if (marker) expect(logged).not.toContain(marker)
    }

    // (1) An enabling spec PUT whose stored Secret holds a header-refused
    // token: the spec PUT is not checked, so it saves with no Slack call.
    const firstCluster = fakeSlackChannelCluster()
    firstCluster.addSlackSecret('cc-own-credentials', refusedToken)
    firstCluster.addChannel('own', {
      hostRef: 'agent-a',
      credentialsSecretRef: { name: 'cc-own-credentials' },
    })
    const enabled = await request(firstCluster.app())
      .put('/admin/communicationchannels/own')
      .send({ spec: slackSpec({ flag: true }) })
    expect(enabled.status).toBe(200)
    // Negative assertions: no Slack call and no verdict line.
    expect(fake.requests).toHaveLength(0)
    expect(warnEvents()).not.toContainEqual(
      expect.objectContaining({ event: 'slack_app_check_own_token_rejected' })
    )
    // Liveness witness: the PUT was written.
    expect(firstCluster.gateway.updateResource).toHaveBeenCalledOnce()
    expectNoTokenOrMarker([refusedToken], tokenMarker)

    // (2) A create whose peer's stored token is header-refused: the peer is
    // skipped and logged, and the save passes.
    warn.mockClear()
    error.mockClear()
    info.mockClear()
    fake.requests.length = 0
    const secondCluster = fakeSlackChannelCluster()
    secondCluster.addSlackSecret('cc-peer-credentials', refusedToken)
    secondCluster.addChannel('peer', slackSpec({ flag: true, secret: 'cc-peer-credentials' }))
    const savedToken = fixtureBotToken('saved')
    fake.identity(savedToken, T1, BOT_C)
    const saved = await request(secondCluster.app())
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'saved' },
        spec: slackSpec({ flag: true }),
        credentials: { 'slack-bot-token': savedToken, 'slack-signing-secret': signingSecret() },
      })
    expect(saved.status).toBe(201)
    // Witness: the skipped-channel line is the one captured, and the clean
    // saved token was the only one sent to Slack.
    expect(warnEvents()).toEqual([
      {
        event: 'slack_app_check_channel_skipped',
        channel: 'channels/peer',
        savedChannel: 'channels/saved',
        providerError: 'invalid_token_format',
      },
    ])
    expect(fake.requests.map(entry => entry.token)).toEqual([savedToken])
    expect(secondCluster.gateway.createResource).toHaveBeenCalledOnce()
    expectNoTokenOrMarker([refusedToken, savedToken], tokenMarker)

    // (3) A network error whose message holds a marker: 503 with network_error
    // and the error class, and no captured field holds the marker.
    warn.mockClear()
    error.mockClear()
    info.mockClear()
    fake.requests.length = 0
    const networkMarker = 'fixture-network-error-marker'
    const thirdCluster = fakeSlackChannelCluster()
    const networkToken = fixtureBotToken('network')
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new Error(`${networkMarker} from the transport`))
    const unavailable = await request(thirdCluster.app())
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'saved' },
        spec: slackSpec({ flag: true }),
        credentials: {
          'slack-bot-token': networkToken,
          'slack-signing-secret': signingSecret(),
        },
      })
    expect(unavailable.status).toBe(503)
    expect(unavailable.body).toMatchObject({ code: 'slack_app_check_unavailable' })
    expect(fetchSpy).toHaveBeenCalledOnce()
    expect(warnEvents()).toEqual([
      {
        event: 'slack_app_check_slack_unavailable',
        channel: 'channels/saved',
        savedChannel: 'channels/saved',
        providerError: 'network_error',
        errorName: 'Error',
      },
    ])
    expect(thirdCluster.gateway.createSecret).not.toHaveBeenCalled()
    expectNoTokenOrMarker([networkToken], networkMarker)
  })

  it('a create that carries slack-bot-token is checked whatever providers its spec has', async () => {
    const cluster = fakeSlackChannelCluster()
    addStoredSlackChannel(cluster, 'peer', BOT_A)
    const sharedToken = fixtureBotToken('telegram-only')
    fake.identity(sharedToken, T1, BOT_A)

    const res = await request(cluster.app())
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'saved' },
        spec: TELEGRAM_ONLY_SPEC,
        credentials: {
          'telegram-bot-token': `fixture-telegram-${Date.now()}`,
          'slack-bot-token': sharedToken,
        },
      })

    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({
      code: 'slack_app_shared',
      conflictingChannels: ['channels/peer'],
    })
    // Liveness witness: the token was asked.
    expect(fake.requests.map(entry => entry.token)).toContain(sharedToken)
    expect(cluster.gateway.createSecret).not.toHaveBeenCalled()
    expect(cluster.gateway.createResource).not.toHaveBeenCalled()
  })

  it('a create without slack-bot-token that attaches no Secret makes no Slack call', async () => {
    const cluster = fakeSlackChannelCluster()
    addStoredSlackChannel(cluster, 'peer', BOT_A)

    const res = await request(cluster.app())
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'saved' },
        spec: TELEGRAM_ONLY_SPEC,
        credentials: { 'telegram-bot-token': `fixture-telegram-${Date.now()}` },
      })

    expect(res.status).toBe(201)
    // Negative assertions: no Slack call and no channel list.
    expect(fake.requests).toHaveLength(0)
    expect(cluster.gateway.listResource).not.toHaveBeenCalled()
    // Liveness witness: the Secret and the channel were written.
    expect(cluster.gateway.createSecret).toHaveBeenCalledOnce()
    expect(cluster.gateway.createResource).toHaveBeenCalledOnce()
  })

  it.each(SPEC_PUT_ROWS)('no spec PUT that keeps its ref is checked: $row', async ({ setup }) => {
    const cluster = fakeSlackChannelCluster()
    const { name, spec, stored } = setup(cluster)

    const res = await request(cluster.app())
      .put(`/admin/communicationchannels/${name}`)
      .send({ spec })

    expect(res.status).toBe(200)
    // Negative assertions: no Slack call, no channel list, no check line.
    expect(fake.requests).toHaveLength(0)
    expect(cluster.gateway.listResource).not.toHaveBeenCalled()
    expect(
      warnEvents().filter(event => String(event.event).startsWith('slack_app_check_'))
    ).toEqual([])
    // Liveness witness: the PUT was written and the stored spec is what was sent.
    expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
    expect(cluster.channel(name)!.spec).toEqual(stored)
  })

  it('a bot token with a space is refused by the validator before any read', async () => {
    const cluster = fakeSlackChannelCluster()
    const spaced = ['xoxb', 'fixture', 'with space'].join('-')

    const res = await request(cluster.app())
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'saved' },
        spec: slackSpec({ flag: true }),
        credentials: { 'slack-bot-token': spaced, 'slack-signing-secret': signingSecret() },
      })

    expect(res.status).toBe(400)
    // F-ASCII, the exact body the Control UI fixture copies.
    expect(res.body).toEqual({
      error:
        'credentials["slack-bot-token"] must contain only printable ASCII characters and no spaces',
    })
    expect(cluster.gateway.getResource).not.toHaveBeenCalled()
    expect(cluster.gateway.listResource).not.toHaveBeenCalled()
    expect(fake.requests).toHaveLength(0)
  })

  it('a spec PUT whose write meets a changed channel answers 409 resource_changed and stores nothing', async () => {
    const cluster = fakeSlackChannelCluster()
    addStoredSlackChannel(cluster, 'own', BOT_A)
    const before = structuredClone(cluster.channel('own')!.spec)
    cluster.gateway.updateResource.mockRejectedValueOnce(
      new K8sConflictError('fixture: the channel changed since it was read')
    )

    const res = await request(cluster.app())
      .put('/admin/communicationchannels/own')
      .send({ spec: slackSpec({ flag: false, secret: 'cc-own-credentials' }) })

    // F-CHANGED, the exact body the Control UI fixture copies.
    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: 'conflict', reason: 'resource_changed' })
    // Liveness witness: the write was attempted once; the stored spec is unchanged.
    expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
    expect(cluster.channel('own')!.spec).toEqual(before)
  })

  it('a Slack channel stored outside the channels namespace is not a peer at request time', async () => {
    const cluster = fakeSlackChannelCluster()
    // A Slack channel in the default namespace holds the app of the request's token.
    const outsideToken = fixtureBotToken('outside')
    cluster.addSlackSecret('cc-outside-credentials', outsideToken, config.namespace)
    cluster.addChannel(
      'outside',
      slackSpec({ flag: true, secret: 'cc-outside-credentials' }),
      config.namespace
    )
    fake.identity(outsideToken, T1, BOT_A)
    const savedToken = fixtureBotToken('saved-inside')
    fake.identity(savedToken, T1, BOT_A)

    const res = await request(cluster.app())
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'saved' },
        spec: slackSpec({ flag: true }),
        credentials: { 'slack-bot-token': savedToken, 'slack-signing-secret': signingSecret() },
      })

    expect(res.status).toBe(201)
    expect(cluster.gateway.createResource).toHaveBeenCalledOnce()
    // Witnesses: the request's token was asked and the peers were listed from
    // the channels namespace; the outside channel's token was not asked.
    expect(fake.requests.map(entry => entry.token)).toEqual([savedToken])
    expect(cluster.gateway.listResource).toHaveBeenCalledWith('communicationchannels', 'channels')

    // The start report lists every namespace and reports the pair.
    const error = vi.spyOn(slackSharedWorkspaceLogger, 'error')
    await runSlackSharedWorkspaceStartupCheck(cluster.gateway as unknown as K8sGateway)
    expect(error).toHaveBeenCalledOnce()
    const logged = error.mock.calls[0]![0] as { event: string; channels: string[] }
    expect(logged.event).toBe('slack_shared_app')
    expect([...logged.channels].sort()).toEqual(
      ['channels/saved', `${config.namespace}/outside`].sort()
    )
    error.mockRestore()

    // The same on a credentials PUT, on a second cluster: a stored Slack
    // channel without a Secret yet gets one, and the outside channel is not asked.
    const second = fakeSlackChannelCluster()
    const secondOutsideToken = fixtureBotToken('outside-put')
    second.addSlackSecret('cc-outside-credentials', secondOutsideToken, config.namespace)
    second.addChannel(
      'outside',
      slackSpec({ flag: true, secret: 'cc-outside-credentials' }),
      config.namespace
    )
    fake.identity(secondOutsideToken, T1, BOT_B)
    second.addChannel('own', slackSpec({ flag: true }))
    const putToken = fixtureBotToken('own-put')
    fake.identity(putToken, T1, BOT_B)
    fake.requests.length = 0

    const put = await request(second.app())
      .put('/admin/communication-channels/own/credentials')
      .send({ 'slack-bot-token': putToken })

    expect(put.status).toBe(200)
    expect(second.gateway.createSecret).toHaveBeenCalledOnce()
    expect(second.gateway.updateResource).toHaveBeenCalledOnce()
    expect(fake.requests.map(entry => entry.token)).toEqual([putToken])
    expect(second.gateway.listResource).toHaveBeenCalledWith('communicationchannels', 'channels')

    const secondError = vi.spyOn(slackSharedWorkspaceLogger, 'error')
    await runSlackSharedWorkspaceStartupCheck(second.gateway as unknown as K8sGateway)
    expect(secondError).toHaveBeenCalledOnce()
    const secondLogged = secondError.mock.calls[0]![0] as { event: string; channels: string[] }
    expect(secondLogged.event).toBe('slack_shared_app')
    expect([...secondLogged.channels].sort()).toEqual(
      ['channels/own', `${config.namespace}/outside`].sort()
    )
  })

  it('a token stored on a channel that is not Slack is a peer of a later Slack create', async () => {
    const cluster = fakeSlackChannelCluster()
    const app = cluster.app()
    const xToken = fixtureBotToken('x-telegram')
    fake.identity(xToken, T1, BOT_A)
    const yToken = fixtureBotToken('y-slack')
    fake.identity(yToken, T1, BOT_A)

    // x: no Slack provider, a token of app BOT_A stored with its credentials.
    const createX = await request(app)
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'x' },
        spec: TELEGRAM_ONLY_SPEC,
        credentials: {
          'telegram-bot-token': `fixture-telegram-${Date.now()}`,
          'slack-bot-token': xToken,
          'slack-signing-secret': signingSecret(),
        },
      })
    expect(createX.status).toBe(201)
    expect(cluster.gateway.createSecret).toHaveBeenCalledOnce()
    expect(cluster.gateway.createResource).toHaveBeenCalledOnce()

    // y: a Slack channel with another token of app BOT_A.
    fake.requests.length = 0
    cluster.gateway.getSecret.mockClear()
    const createY = await request(app)
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'y' },
        spec: slackSpec({ flag: true }),
        credentials: { 'slack-bot-token': yToken, 'slack-signing-secret': signingSecret() },
      })
    expect(createY.status).toBe(409)
    expect(createY.body).toMatchObject({
      code: 'slack_app_shared',
      conflictingChannels: ['channels/x'],
    })
    // Nothing written for y: the two calls are still x's.
    expect(cluster.gateway.createSecret).toHaveBeenCalledOnce()
    expect(cluster.gateway.createResource).toHaveBeenCalledOnce()
    expect(cluster.channel('y')).toBeUndefined()
    // Liveness witnesses: x's Secret was read and x's token was asked.
    expect(cluster.gateway.getSecret).toHaveBeenCalledWith('cc-x-credentials', 'channels')
    expect(fake.requests.map(entry => entry.token).sort()).toEqual([xToken, yToken].sort())

    // x's enabling spec PUT is not checked, because it keeps its ref: 200, no Slack call.
    fake.requests.length = 0
    const enableX = await request(app)
      .put('/admin/communicationchannels/x')
      .send({ spec: { ...TELEGRAM_ONLY_SPEC, ...slackSpec({ flag: true }) } })
    expect(enableX.status).toBe(200)
    expect(fake.requests).toHaveLength(0)
    // Liveness witness: the PUT was written and x is now a Slack channel.
    expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
    expect(cluster.channel('x')!.spec.slackSettings).toBeDefined()
  })
})
