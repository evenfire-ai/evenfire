import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiException } from '@kubernetes/client-node'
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
 * One Slack app per External channel on admin creates and spec PUTs: a save
 * is checked before anything is written only when it makes a channel with
 * Slack on start using a bot token: a create whose credentials carry
 * `slack-bot-token` and whose spec has Slack on, and a create without
 * credentials or a spec PUT whose resulting spec has Slack on over a
 * credentials Secret the stored channel did not have with Slack on. Slack is
 * a local auth.test stub; the cluster is the in-memory gateway, whose `vi.fn`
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

type StoredTokenState = 'shared' | 'revoked' | 'silent'
const STORED_TOKEN_STATES: StoredTokenState[] = ['shared', 'revoked', 'silent']

/**
 * Stores a bot token in `secretName` and makes it answer as `state` would if
 * a one-app check asked Slack about it: shared with a Slack peer, rejected by
 * Slack, or without a usable answer.
 */
function configureStoredToken(
  cluster: Cluster,
  secretName: string,
  state: StoredTokenState
): string {
  const token = fixtureBotToken('stored')
  cluster.addSlackSecret(secretName, token)
  if (state === 'shared') {
    addStoredSlackChannel(cluster, 'peer', BOT_A)
    fake.identity(token, T1, BOT_A)
  } else if (state === 'revoked') {
    fake.answer(token, {
      kind: 'json',
      status: 200,
      body: { ok: false, error: 'token_revoked' },
    })
  } else {
    fake.answer(token, {
      kind: 'json',
      status: 200,
      body: { ok: false, error: 'internal_error' },
    })
  }
  return token
}

/** The fake cluster's gateway has no `mergeSecret`; attach a spy that updates the Secret. */
function attachMergeSecret(cluster: Cluster) {
  const mergeSecret = vi.fn(async (req: { name: string; stringData?: Record<string, string> }) => {
    cluster.addSlackSecret(req.name, req.stringData?.['slack-bot-token'] ?? null)
    return {}
  })
  ;(cluster.gateway as unknown as Record<string, unknown>).mergeSecret = mergeSecret
  return mergeSecret
}

/**
 * Spec PUTs of a channel that keeps its credentials ref and does not turn
 * Slack on: they make no Slack call and are not checked. None of these
 * channels is open to everyone, so the email permission is not asked for
 * either. `stored` is the spec the PUT must leave in the cluster, with the
 * credentials ref the route preserves.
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
      cluster.addChannel('own', { ...OWN_REF, hostRef: 'agent-a', displayName: 'Before' })
      const spec = { hostRef: 'agent-a', displayName: 'After' }
      return { name: 'own', spec, stored: { ...spec, ...OWN_REF } }
    },
  },
]

/**
 * Spec PUTs of a channel that keeps its credentials ref and turns Slack on
 * over a stored token: the check runs with that token before anything is
 * written. `stored` is the spec the refused PUT must leave untouched.
 */
const SLACK_ON_PUT_ROWS: Array<{
  row: string
  expected:
    | { status: 409; code: 'slack_app_shared' }
    | { status: 400; code: 'slack_bot_token_rejected'; providerError: string }
  setup: (cluster: Cluster) => {
    name: string
    spec: Record<string, unknown>
    stored: Record<string, unknown>
    storedToken: string
    expectSlackRequest: boolean
  }
}> = [
  {
    row: 'enabling over a shared stored token',
    expected: { status: 409, code: 'slack_app_shared' },
    setup: cluster => {
      addStoredSlackChannel(cluster, 'peer', BOT_A)
      const storedToken = fixtureBotToken('own-shared')
      cluster.addSlackSecret('cc-own-credentials', storedToken)
      fake.identity(storedToken, T1, BOT_A)
      const stored = { hostRef: 'agent-a', ...OWN_REF }
      cluster.addChannel('own', stored)
      const spec = slackSpec({ flag: true })
      return { name: 'own', spec, stored, storedToken, expectSlackRequest: true }
    },
  },
  {
    row: 'enabling over a rejected stored token with a silent peer',
    expected: { status: 400, code: 'slack_bot_token_rejected', providerError: 'token_revoked' },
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
      const stored = { hostRef: 'agent-a', ...OWN_REF }
      cluster.addChannel('own', stored)
      const spec = slackSpec({ flag: true })
      return { name: 'own', spec, stored, storedToken, expectSlackRequest: true }
    },
  },
  {
    row: 'enabling over a header-refused stored token',
    expected: {
      status: 400,
      code: 'slack_bot_token_rejected',
      providerError: 'invalid_token_format',
    },
    setup: cluster => {
      addStoredSlackChannel(cluster, 'peer', BOT_A)
      const refused = `${['xoxb', 'fixture', 'header-refused'].join('-')}\n${'more'}`
      cluster.addSlackSecret('cc-own-credentials', refused)
      const stored = { hostRef: 'agent-a', ...OWN_REF }
      cluster.addChannel('own', stored)
      const spec = slackSpec({ flag: true })
      return { name: 'own', spec, stored, storedToken: refused, expectSlackRequest: false }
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
        'Each External channel needs its own Slack app. Enter the bot token of another Slack app in ' +
        "this channel's credentials and save again, or replace the bot token of the channel named here."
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

  it.each([
    {
      peer: 'an old Slack list and no Slack settings',
      slackSettings: undefined,
      expected: { status: 201, readsPeer: false },
    },
    {
      peer: 'Slack settings and an old Slack list',
      slackSettings: { botHandle: 'Fixture Bot' },
      expected: { status: 409, readsPeer: true },
    },
  ])(
    'create with the same bot as a channel that has $peer: $expected.status',
    async ({ slackSettings, expected }) => {
      const cluster = fakeSlackChannelCluster()
      const peerToken = fixtureBotToken('peer')
      cluster.addSlackSecret('cc-peer-credentials', peerToken)
      cluster.addChannel('peer', {
        ...TELEGRAM_ONLY_SPEC,
        credentialsSecretRef: { name: 'cc-peer-credentials' },
        slack: [{ workspaceId: T1, channelId: 'D0FIXTURE', userIds: ['U0FIXTURE'] }],
        ...(slackSettings ? { slackSettings } : {}),
      })
      fake.identity(peerToken, T1, BOT_A)
      const savedToken = fixtureBotToken('saved')
      fake.identity(savedToken, T1, BOT_A)

      const res = await request(cluster.app())
        .post('/admin/communicationchannels')
        .send({
          metadata: { name: 'saved' },
          spec: slackSpec({ flag: true }),
          credentials: { 'slack-bot-token': savedToken, 'slack-signing-secret': signingSecret() },
        })

      expect(res.status).toBe(expected.status)
      // Witness: the check ran on the saved token and listed the channels.
      expect(fake.requests.map(entry => entry.token)).toContain(savedToken)
      expect(cluster.gateway.listResource).toHaveBeenCalledWith('communicationchannels', 'channels')
      expect(
        cluster.gateway.getSecret.mock.calls.some(([name]) => name === 'cc-peer-credentials')
      ).toBe(expected.readsPeer)
      expect(cluster.channel('saved') !== undefined).toBe(expected.status === 201)
    }
  )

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

  it('a spec PUT of a channel that is already Slack, and that does not open it to everyone, makes no Slack call, even while it shares its app (D2)', async () => {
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

  it('a spec PUT that enables Slack and keeps its ref is checked with the stored token', async () => {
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

    // The stored token's app is held by a peer: the enabling PUT is refused.
    const shared = await request(app)
      .put('/admin/communicationchannels/own')
      .send({ spec: slackSpec({ flag: true }) })
    expect(shared.status).toBe(409)
    expect(shared.body).toMatchObject({
      code: 'slack_app_shared',
      conflictingChannels: ['channels/peer'],
    })
    // Witness: the stored token was asked and nothing was written.
    expect(fake.requests.map(entry => entry.token)).toContain(storedToken)
    expect(cluster.gateway.getSecret).toHaveBeenCalledWith('cc-own-credentials', 'channels')
    expect(cluster.gateway.updateResource).not.toHaveBeenCalled()
    expect(cluster.channel('own')!.spec.slackSettings).toBeUndefined()

    // Another app's token stored in the channel's Secret: the same enabling
    // PUT is checked and saves.
    fake.requests.length = 0
    const ownToken = fixtureBotToken('own')
    cluster.addSlackSecret('cc-own-credentials', ownToken)
    fake.identity(ownToken, T1, BOT_B)

    const saved = await request(app)
      .put('/admin/communicationchannels/own')
      .send({ spec: slackSpec({ flag: true }) })
    expect(saved.status).toBe(200)
    // Witness: the stored token was asked and the PUT was written.
    expect(fake.requests.map(entry => entry.token)).toContain(ownToken)
    expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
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

  it('enabling PUT: a rejected stored token or a peer without an answer refuses it', async () => {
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
    expect(rejected.status).toBe(400)
    expect(rejected.body).toMatchObject({
      code: 'slack_bot_token_rejected',
      providerError: 'token_revoked',
    })
    // Witness: the stored token was asked and nothing was written.
    expect(fake.requests.map(entry => entry.token)).toEqual([rejectedToken])
    expect(cluster.gateway.getSecret).toHaveBeenCalledWith('cc-own-credentials', 'channels')
    expect(cluster.gateway.updateResource).not.toHaveBeenCalled()
    expect(cluster.channel('own')!.spec.slackSettings).toBeUndefined()
    expect(warnEvents()).toEqual([
      {
        event: 'slack_app_check_own_token_rejected',
        channel: 'channels/own',
        providerError: 'token_revoked',
      },
    ])

    // A peer whose token Slack gives no usable answer for: 503 naming it.
    warn.mockClear()
    fake.requests.length = 0
    const uniqueToken = fixtureBotToken('unique')
    cluster.addSlackSecret('cc-own-credentials', uniqueToken)
    fake.identity(uniqueToken, T1, BOT_B)
    const peerToken = addStoredSlackChannel(cluster, 'peer', null)
    fake.answer(peerToken, {
      kind: 'json',
      status: 200,
      body: { ok: false, error: 'service_unavailable' },
    })
    cluster.addChannel('own', notSlack)

    const silentPeer = await request(app)
      .put('/admin/communicationchannels/own')
      .send({ spec: slackSpec({ flag: true }) })
    expect(silentPeer.status).toBe(503)
    expect(silentPeer.body).toMatchObject({
      code: 'slack_app_check_unavailable',
      unansweredChannels: ['channels/peer'],
    })
    expect(silentPeer.body.error).toContain('External channels without an answer: "peer".')
    // Witness: both stored tokens were asked and nothing was written.
    expect(fake.requests.map(entry => entry.token).sort()).toEqual([uniqueToken, peerToken].sort())
    expect(cluster.gateway.updateResource).not.toHaveBeenCalled()
    expect(warnEvents()).toEqual([
      {
        event: 'slack_app_check_slack_unavailable',
        channel: 'channels/peer',
        savedChannel: 'channels/own',
        providerError: 'service_unavailable',
      },
    ])

    warn.mockClear()
    fake.requests.length = 0
    fake.answer(peerToken, {
      kind: 'json',
      status: 200,
      body: { ok: false, error: 'internal_error' },
    })
    cluster.addChannel('own', notSlack)

    const internalError = await request(app)
      .put('/admin/communicationchannels/own')
      .send({ spec: slackSpec({ flag: true }) })
    expect(internalError.status).toBe(503)
    expect(internalError.body).toMatchObject({
      code: 'slack_app_check_unavailable',
      unansweredChannels: ['channels/peer'],
    })
    expect(fake.requests.map(entry => entry.token).sort()).toEqual([uniqueToken, peerToken].sort())
    expect(cluster.gateway.updateResource).not.toHaveBeenCalled()
    expect(warnEvents()).toEqual([
      {
        event: 'slack_app_check_slack_unavailable',
        channel: 'channels/peer',
        savedChannel: 'channels/own',
        providerError: 'internal_error',
      },
    ])
    expect(cluster.channel('own')!.spec.slackSettings).toBeUndefined()
  })

  it('a spec PUT that keeps its ref and does not open the channel to everyone asks Slack only when it turns Slack on, whichever Slack predicate its specs meet', async () => {
    const cluster = fakeSlackChannelCluster()

    // Stored spec with only slackSettings.replyInThreads is already a Slack
    // channel for the check (not for providersEnabled): adding botHandle keeps
    // Slack on with the same ref and makes no Slack call.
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
    // only replyInThreads turns it into one, and is checked with the stored token: 200, Slack asked.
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
    // Witness: the stored token was asked.
    expect(fake.requests.map(entry => entry.token)).toContain(bareToken)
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

  it('a sharing older than the check does not block later spec PUTs that do not open the channel to everyone, which make no Slack call (D2)', async () => {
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
    'attaching a leftover Secret with a token of another channel app is refused only on a Slack channel: $save',
    async row => {
      const cluster = fakeSlackChannelCluster()
      const peerToken = addStoredSlackChannel(cluster, 'peer', BOT_A)
      const leftover = fixtureBotToken('leftover')
      cluster.addSlackSecret('cc-own-credentials', leftover)
      fake.identity(leftover, T1, BOT_A)

      const res = await attachOwnSecret(cluster, row)

      if (row.slack) {
        expect(res.status).toBe(409)
        expect(res.body).toMatchObject({
          code: 'slack_app_shared',
          conflictingChannels: ['channels/peer'],
        })
        // Liveness witness: both tokens were compared.
        expect(fake.requests.map(entry => entry.token).sort()).toEqual([leftover, peerToken].sort())
        expect(cluster.gateway.createResource).not.toHaveBeenCalled()
        expect(cluster.gateway.updateResource).not.toHaveBeenCalled()
      } else {
        // Slack off: the save is stored and no Slack call is made.
        expect(res.status).toBe(200)
        expect(fake.requests).toHaveLength(0)
        // Liveness witness: the preserve step read the default Secret and wrote the ref.
        expect(cluster.gateway.getSecret).toHaveBeenCalledWith('cc-own-credentials', 'channels')
        expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
        expect(cluster.gateway.createResource).not.toHaveBeenCalled()
        expect(cluster.channel('own')!.spec).toMatchObject({
          ...OWN_REF,
          displayName: 'Renamed',
        })
        expect(cluster.channel('own')!.spec.slackSettings).toBeUndefined()
      }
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
      if (row.slack) {
        expect(fake.requests.map(entry => entry.token).sort()).toEqual([leftover, peerToken].sort())
      } else {
        // Slack off: stored with no Slack call; the preserve step read the
        // default Secret and wrote the ref.
        expect(fake.requests).toHaveLength(0)
        expect(cluster.gateway.getSecret).toHaveBeenCalledWith('cc-own-credentials', 'channels')
        expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
      }

      fake.requests.length = 0
      cluster.gateway.updateResource.mockClear()
      const next = await request(cluster.app())
        .put('/admin/communicationchannels/own')
        .send({
          spec: row.slack
            ? slackSpec({ flag: false })
            : { ...TELEGRAM_ONLY_SPEC, displayName: 'After' },
        })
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

      if (row.slack) {
        // Liveness witness: Slack was asked about the leftover token.
        expect(fake.requests.map(entry => entry.token)).toEqual([revoked])
        expect(res.status).toBe(400)
        expect(res.body.code).toBe('slack_bot_token_rejected')
        expect(cluster.gateway.createResource).not.toHaveBeenCalled()
        expect(cluster.gateway.updateResource).not.toHaveBeenCalled()
      } else {
        // Slack off: stored with no Slack call; the preserve step read the
        // default Secret and wrote the ref.
        expect(fake.requests).toHaveLength(0)
        expect(res.status).toBe(200)
        expect(cluster.gateway.getSecret).toHaveBeenCalledWith('cc-own-credentials', 'channels')
        expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
        expect(cluster.gateway.createResource).not.toHaveBeenCalled()
        expect(cluster.channel('own')!.spec).toMatchObject({
          ...OWN_REF,
          displayName: 'Renamed',
        })
      }
    }
  )

  it('attaching a leftover Secret whose token Slack gives no answer for: 503, create that names it writes nothing', async () => {
    const cluster = fakeSlackChannelCluster()
    const leftover = fixtureBotToken('leftover')
    cluster.addSlackSecret('cc-own-credentials', leftover)
    fake.answer(leftover, {
      kind: 'json',
      status: 200,
      body: { ok: false, error: 'internal_error' },
    })

    const res = await request(cluster.app())
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'own' },
        spec: { ...slackSpec({ flag: true }), ...OWN_REF },
      })

    expect(res.status).toBe(503)
    expect(res.body).toMatchObject({ code: 'slack_app_check_unavailable' })
    expect(res.body).not.toHaveProperty('unansweredChannels')
    // Witness: the leftover token was asked and nothing was written.
    expect(fake.requests.map(entry => entry.token)).toEqual([leftover])
    expect(cluster.gateway.getSecret).toHaveBeenCalledWith('cc-own-credentials', 'channels')
    expect(cluster.gateway.createSecret).not.toHaveBeenCalled()
    expect(cluster.gateway.createResource).not.toHaveBeenCalled()
    expect(cluster.channel('own')).toBeUndefined()
  })

  it.each(['team_access_not_granted', 'unreadable Secret'])(
    'a channel that is not Slack and gives no answer is not compared: %s',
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

      expect(res.status).toBe(201)
      expect(cluster.channel('new')).toBeDefined()
      // Witness: the saved token was asked and nothing read the holder's Secret.
      expect(fake.requests.map(entry => entry.token)).toEqual([newToken])
      expect(cluster.gateway.getSecret).not.toHaveBeenCalledWith('cc-old-credentials', 'channels')
      expect(warnEvents()).toEqual([])
      expect(cluster.gateway.createSecret).toHaveBeenCalledOnce()
      expect(cluster.gateway.createResource).toHaveBeenCalledOnce()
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
    // token: the check runs with the stored token and refuses it with
    // invalid_token_format without sending any HTTP request.
    const firstCluster = fakeSlackChannelCluster()
    firstCluster.addSlackSecret('cc-own-credentials', refusedToken)
    firstCluster.addChannel('own', {
      hostRef: 'agent-a',
      credentialsSecretRef: { name: 'cc-own-credentials' },
    })
    const enabled = await request(firstCluster.app())
      .put('/admin/communicationchannels/own')
      .send({ spec: slackSpec({ flag: true }) })
    expect(enabled.status).toBe(400)
    expect(enabled.body).toMatchObject({
      code: 'slack_bot_token_rejected',
      providerError: 'invalid_token_format',
    })
    // No HTTP request was sent, and the verdict line was logged.
    expect(fake.requests).toHaveLength(0)
    expect(warnEvents()).toEqual([
      {
        event: 'slack_app_check_own_token_rejected',
        channel: 'channels/own',
        providerError: 'invalid_token_format',
      },
    ])
    // Liveness witness: the stored Secret was read and nothing was written.
    expect(firstCluster.gateway.getSecret).toHaveBeenCalledWith('cc-own-credentials', 'channels')
    expect(firstCluster.gateway.updateResource).not.toHaveBeenCalled()
    expect(firstCluster.channel('own')!.spec.slackSettings).toBeUndefined()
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

  it('a create that carries slack-bot-token is stored unchecked when its spec has no Slack; a Slack spec stays checked', async () => {
    const cluster = fakeSlackChannelCluster()
    addStoredSlackChannel(cluster, 'peer', BOT_A)
    const sharedToken = fixtureBotToken('telegram-only')
    fake.identity(sharedToken, T1, BOT_A)
    const app = cluster.app()

    const res = await request(app)
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'saved' },
        spec: TELEGRAM_ONLY_SPEC,
        credentials: {
          'telegram-bot-token': `fixture-telegram-${Date.now()}`,
          'slack-bot-token': sharedToken,
        },
      })

    expect(res.status).toBe(201)
    // Witness: the Secret write carried the sent token, and no Slack call was made.
    expect(fake.requests).toHaveLength(0)
    expect(cluster.gateway.listResource).not.toHaveBeenCalled()
    expect(cluster.gateway.createSecret).toHaveBeenCalledOnce()
    const created = cluster.gateway.createSecret.mock.calls[0]![0] as {
      stringData: Record<string, string>
    }
    expect(created.stringData['slack-bot-token']).toBe(sharedToken)
    expect(cluster.gateway.createResource).toHaveBeenCalledOnce()
    expect(cluster.channel('saved')).toBeDefined()

    // A Slack spec with a token of the peer's app is still checked and refused.
    fake.requests.length = 0
    const refused = await request(app)
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'other' },
        spec: slackSpec({ flag: true }),
        credentials: {
          'slack-bot-token': sharedToken,
          'slack-signing-secret': signingSecret(),
        },
      })
    expect(refused.status).toBe(409)
    expect(refused.body).toMatchObject({
      code: 'slack_app_shared',
      conflictingChannels: ['channels/peer'],
    })
    // Liveness witness: the token was asked.
    expect(fake.requests.map(entry => entry.token)).toContain(sharedToken)
    expect(cluster.gateway.createSecret).toHaveBeenCalledOnce()
    expect(cluster.gateway.createResource).toHaveBeenCalledOnce()
    expect(cluster.channel('other')).toBeUndefined()
  })

  it('a create of a channel without Slack that sends no slack-bot-token makes no Slack call', async () => {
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

  it.each(SPEC_PUT_ROWS)(
    'no spec PUT that keeps its ref, does not turn Slack on and does not open the channel to everyone asks Slack: $row',
    async ({ setup }) => {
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
    }
  )

  it.each(SLACK_ON_PUT_ROWS)(
    'a spec PUT that keeps its ref and turns Slack on is checked with the stored token: $row',
    async ({ setup, expected }) => {
      const cluster = fakeSlackChannelCluster()
      const { name, spec, storedToken, expectSlackRequest } = setup(cluster)
      const before = structuredClone(cluster.channel(name)!.spec)

      const res = await request(cluster.app())
        .put(`/admin/communicationchannels/${name}`)
        .send({ spec })

      expect(res.status).toBe(expected.status)
      expect(res.body).toMatchObject({ code: expected.code })
      if (expected.code === 'slack_app_shared') {
        expect(res.body.conflictingChannels).toEqual(['channels/peer'])
      } else {
        expect(res.body.providerError).toBe(expected.providerError)
      }
      // Witness: the check read the stored Secret and asked its token (or the
      // header layer refused it without an HTTP request).
      expect(cluster.gateway.getSecret).toHaveBeenCalledWith('cc-own-credentials', 'channels')
      if (expectSlackRequest) {
        expect(fake.requests.map(entry => entry.token)).toContain(storedToken)
      } else {
        expect(fake.requests).toHaveLength(0)
      }
      // Nothing was written and the stored spec is unchanged.
      expect(cluster.gateway.updateResource).not.toHaveBeenCalled()
      expect(cluster.channel(name)!.spec).toEqual(before)
    }
  )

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
    expect(second.gateway.mutateResource).toHaveBeenCalledOnce()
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

  it('a token stored on a channel that is not Slack is not a peer: a later Slack create is 201, and turning Slack on on the holder is 409', async () => {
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
    // Witness: the Secret write carried the sent token and no Slack call was made.
    expect(fake.requests).toHaveLength(0)
    expect(cluster.gateway.createSecret).toHaveBeenCalledOnce()
    expect(cluster.gateway.createResource).toHaveBeenCalledOnce()

    // y: a Slack channel with another token of app BOT_A. x has Slack off, so
    // x is not a peer and y is stored.
    fake.requests.length = 0
    cluster.gateway.getSecret.mockClear()
    const createY = await request(app)
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'y' },
        spec: slackSpec({ flag: true }),
        credentials: { 'slack-bot-token': yToken, 'slack-signing-secret': signingSecret() },
      })
    expect(createY.status).toBe(201)
    expect(cluster.gateway.createSecret).toHaveBeenCalledTimes(2)
    expect(cluster.gateway.createResource).toHaveBeenCalledTimes(2)
    expect(cluster.channel('y')).toBeDefined()
    // Witness: y's token was asked, x was not compared and its Secret was not read.
    expect(fake.requests.map(entry => entry.token)).toEqual([yToken])
    expect(cluster.gateway.getSecret).not.toHaveBeenCalledWith('cc-x-credentials', 'channels')

    // x's enabling spec PUT keeps its ref and turns Slack on: checked with the
    // stored token, 409 naming y, nothing written.
    fake.requests.length = 0
    const enableX = await request(app)
      .put('/admin/communicationchannels/x')
      .send({ spec: { ...TELEGRAM_ONLY_SPEC, ...slackSpec({ flag: true }) } })
    expect(enableX.status).toBe(409)
    expect(enableX.body).toMatchObject({
      code: 'slack_app_shared',
      conflictingChannels: ['channels/y'],
    })
    // Liveness witness: both stored tokens were asked and nothing was written.
    expect(fake.requests.map(entry => entry.token).sort()).toEqual([xToken, yToken].sort())
    expect(cluster.gateway.updateResource).not.toHaveBeenCalled()
    expect(cluster.channel('x')!.spec.slackSettings).toBeUndefined()
  })

  const SLACK_OFF_SAVE_ROWS = [
    { save: 'create Slack off + ref', kind: 'create' },
    { save: 'settings PUT of a ref-less channel with Slack off', kind: 'settings' },
    { save: 'PUT that turns Slack off on a ref-less Slack channel', kind: 'turn-off' },
  ] as const

  it.each(
    SLACK_OFF_SAVE_ROWS.flatMap(row =>
      STORED_TOKEN_STATES.map(state => ({
        save: `${row.save} with a ${state} stored token`,
        kind: row.kind,
        state,
      }))
    )
  )(
    'a save that attaches a Secret on a channel with Slack off is stored and asks Slack nothing: $save',
    async ({ kind, state }) => {
      const cluster = fakeSlackChannelCluster()
      configureStoredToken(cluster, 'cc-own-credentials', state)
      const app = cluster.app()
      let res: request.Response
      if (kind === 'create') {
        res = await request(app)
          .post('/admin/communicationchannels')
          .send({
            metadata: { name: 'own' },
            spec: { hostRef: 'agent-a', ...OWN_REF },
          })
      } else if (kind === 'settings') {
        cluster.addChannel('own', { hostRef: 'agent-a', displayName: 'Before' })
        res = await request(app)
          .put('/admin/communicationchannels/own')
          .send({ spec: { hostRef: 'agent-a', displayName: 'After' } })
      } else {
        cluster.addChannel('own', slackSpec({ flag: true }))
        res = await request(app)
          .put('/admin/communicationchannels/own')
          .send({ spec: { hostRef: 'agent-a', displayName: 'After' } })
      }

      expect(res.status).toBe(kind === 'create' ? 201 : 200)
      expect(fake.requests).toHaveLength(0)
      const stored = cluster.channel('own')!.spec
      expect(stored).toMatchObject(OWN_REF)
      expect(stored.slackSettings).toBeUndefined()
      if (kind === 'create') {
        expect(stored).toMatchObject({ hostRef: 'agent-a' })
        // Liveness witness: the channel write happened; the leftover Secret
        // was not read.
        expect(cluster.gateway.createResource).toHaveBeenCalledOnce()
        expect(cluster.gateway.getSecret).not.toHaveBeenCalled()
      } else {
        expect(stored.displayName).toBe('After')
        // Liveness witnesses: the preserve step read the default Secret and
        // the PUT was written.
        expect(cluster.gateway.getSecret).toHaveBeenCalledWith('cc-own-credentials', 'channels')
        expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
        expect(cluster.gateway.createResource).not.toHaveBeenCalled()
      }
    }
  )

  it('after Slack was removed from a ref-less channel its token can be replaced and Slack turned on', async () => {
    const cluster = fakeSlackChannelCluster()
    const mergeSecret = attachMergeSecret(cluster)
    addStoredSlackChannel(cluster, 'peer', BOT_A)
    const storedToken = fixtureBotToken('own-before')
    cluster.addSlackSecret('cc-own-credentials', storedToken)
    fake.identity(storedToken, T1, BOT_A)
    cluster.addChannel('own', slackSpec({ flag: true }))
    const app = cluster.app()

    // Removing Slack stores without asking Slack and attaches the default ref.
    const removed = await request(app)
      .put('/admin/communicationchannels/own')
      .send({ spec: { hostRef: 'agent-a', displayName: 'Slack removed' } })
    expect(removed.status).toBe(200)
    expect(fake.requests).toHaveLength(0)
    expect(cluster.gateway.getSecret).toHaveBeenCalledWith('cc-own-credentials', 'channels')
    expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
    expect(cluster.channel('own')!.spec).toMatchObject({
      ...OWN_REF,
      displayName: 'Slack removed',
    })
    expect(cluster.channel('own')!.spec.slackSettings).toBeUndefined()

    // The credentials PUT stores a token of another app unchecked (Slack off).
    const newToken = fixtureBotToken('own-new')
    fake.identity(newToken, T1, BOT_B)
    const replaced = await request(app)
      .put('/admin/communication-channels/own/credentials')
      .send({ 'slack-bot-token': newToken })
    expect(replaced.status).toBe(200)
    expect(mergeSecret).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'cc-own-credentials',
        namespace: 'channels',
        stringData: { 'slack-bot-token': newToken },
      })
    )
    expect(fake.requests).toHaveLength(0)

    // Turning Slack on again is checked with the stored new token and saves.
    const enabled = await request(app)
      .put('/admin/communicationchannels/own')
      .send({ spec: slackSpec({ flag: true }) })
    expect(enabled.status).toBe(200)
    expect(fake.requests.map(entry => entry.token)).toContain(newToken)
    expect(cluster.gateway.updateResource).toHaveBeenCalledTimes(2)
    expect(cluster.channel('own')!.spec.slackSettings).toBeDefined()
  })

  const TURN_SLACK_ON_ROWS = [
    { row: 'kept ref', kind: 'kept-ref' },
    { row: 'ref-less Slack channel', kind: 'ref-less' },
    { row: 'flags-only', kind: 'flags-only' },
    { row: 'after an attach with Slack off', kind: 'after-attach' },
  ] as const

  const TURN_SLACK_ON_EXPECTATIONS: Record<StoredTokenState, { status: number; code: string }> = {
    shared: { status: 409, code: 'slack_app_shared' },
    revoked: { status: 400, code: 'slack_bot_token_rejected' },
    silent: { status: 503, code: 'slack_app_check_unavailable' },
  }

  it.each(
    TURN_SLACK_ON_ROWS.flatMap(row =>
      STORED_TOKEN_STATES.map(state => ({
        row: `${row.row} with a ${state} stored token`,
        kind: row.kind,
        state,
      }))
    )
  )(
    'a spec PUT that turns Slack on over a stored token is checked: $row',
    async ({ kind, state }) => {
      const cluster = fakeSlackChannelCluster()
      const storedToken = configureStoredToken(cluster, 'cc-own-credentials', state)
      const app = cluster.app()
      let res: request.Response
      let expectedWrites = 0
      let before: Record<string, unknown>
      if (kind === 'kept-ref') {
        cluster.addChannel('own', { hostRef: 'agent-a', ...OWN_REF })
        before = structuredClone(cluster.channel('own')!.spec)
        res = await request(app)
          .put('/admin/communicationchannels/own')
          .send({ spec: slackSpec({ flag: true }) })
      } else if (kind === 'ref-less') {
        cluster.addChannel('own', slackSpec({ flag: true }))
        before = structuredClone(cluster.channel('own')!.spec)
        res = await request(app)
          .put('/admin/communicationchannels/own')
          .send({ spec: slackSpec({ flag: true }) })
      } else if (kind === 'flags-only') {
        cluster.addChannel('own', { hostRef: 'agent-a', ...OWN_REF })
        before = structuredClone(cluster.channel('own')!.spec)
        res = await request(app)
          .put('/admin/communicationchannels/own')
          .send({
            spec: { hostRef: 'agent-a', slackSettings: { replyInThreads: true } },
          })
      } else {
        cluster.addChannel('own', { hostRef: 'agent-a', displayName: 'Before' })
        const attached = await request(app)
          .put('/admin/communicationchannels/own')
          .send({ spec: { hostRef: 'agent-a', displayName: 'After' } })
        expect(attached.status).toBe(200)
        expect(fake.requests).toHaveLength(0)
        expectedWrites = 1
        before = structuredClone(cluster.channel('own')!.spec)
        res = await request(app)
          .put('/admin/communicationchannels/own')
          .send({ spec: slackSpec({ flag: true }) })
      }

      const expected = TURN_SLACK_ON_EXPECTATIONS[state]
      expect(res.status).toBe(expected.status)
      expect(res.body).toMatchObject({ code: expected.code })
      if (state === 'shared') {
        expect(res.body.conflictingChannels).toEqual(['channels/peer'])
      } else if (state === 'revoked') {
        expect(res.body.providerError).toBe('token_revoked')
      } else {
        expect(res.body).not.toHaveProperty('unansweredChannels')
      }
      // Witness: Slack was asked with the stored token.
      expect(fake.requests.map(entry => entry.token)).toContain(storedToken)
      // No channel write on this PUT and the stored spec is unchanged.
      expect(cluster.gateway.updateResource).toHaveBeenCalledTimes(expectedWrites)
      expect(cluster.channel('own')!.spec).toEqual(before)
    }
  )

  it.each(STORED_TOKEN_STATES)(
    'a create with credentials and no Slack is stored and not checked: %s token',
    async state => {
      const cluster = fakeSlackChannelCluster()
      const sentToken = fixtureBotToken('sent')
      if (state === 'shared') {
        addStoredSlackChannel(cluster, 'peer', BOT_A)
        fake.identity(sentToken, T1, BOT_A)
      } else if (state === 'revoked') {
        fake.answer(sentToken, {
          kind: 'json',
          status: 200,
          body: { ok: false, error: 'token_revoked' },
        })
      } else {
        fake.answer(sentToken, {
          kind: 'json',
          status: 200,
          body: { ok: false, error: 'internal_error' },
        })
      }
      const app = cluster.app()

      const res = await request(app)
        .post('/admin/communicationchannels')
        .send({
          metadata: { name: 'saved' },
          spec: TELEGRAM_ONLY_SPEC,
          credentials: {
            'telegram-bot-token': `fixture-telegram-${Date.now()}`,
            'slack-bot-token': sentToken,
            'slack-signing-secret': signingSecret(),
          },
        })

      expect(res.status).toBe(201)
      // Negative assertions: Slack was not asked and no channel list was made.
      expect(fake.requests).toHaveLength(0)
      expect(cluster.gateway.listResource).not.toHaveBeenCalled()
      // Witness: the Secret write carries the sent token and the channel is written.
      expect(cluster.gateway.createSecret).toHaveBeenCalledOnce()
      const written = cluster.gateway.createSecret.mock.calls[0]![0] as {
        stringData: Record<string, string>
      }
      expect(written.stringData['slack-bot-token']).toBe(sentToken)
      expect(cluster.gateway.createResource).toHaveBeenCalledOnce()
      expect(cluster.channel('saved')).toBeDefined()

      if (state === 'shared') {
        // The pair with Slack on in the same fixture is checked and refused 409.
        fake.requests.length = 0
        const pair = await request(app)
          .post('/admin/communicationchannels')
          .send({
            metadata: { name: 'pair' },
            spec: slackSpec({ flag: true }),
            credentials: {
              'slack-bot-token': sentToken,
              'slack-signing-secret': signingSecret(),
            },
          })
        expect(pair.status).toBe(409)
        expect(pair.body).toMatchObject({
          code: 'slack_app_shared',
          conflictingChannels: ['channels/peer'],
        })
        expect(fake.requests.map(entry => entry.token)).toContain(sentToken)
        expect(cluster.gateway.createSecret).toHaveBeenCalledOnce()
        expect(cluster.gateway.createResource).toHaveBeenCalledOnce()
        expect(cluster.channel('pair')).toBeUndefined()
      }
    }
  )

  it('a flags-only Slack create without a ref is stored and its leftover Secret is not read', async () => {
    const cluster = fakeSlackChannelCluster()
    const leftover = fixtureBotToken('leftover')
    cluster.addSlackSecret('cc-own-credentials', leftover)
    fake.identity(leftover, T1, BOT_A)
    addStoredSlackChannel(cluster, 'peer', BOT_A)

    const res = await request(cluster.app())
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'own' },
        spec: { hostRef: 'agent-a', slackSettings: { replyInThreads: true } },
      })

    expect(res.status).toBe(201)
    expect(fake.requests).toHaveLength(0)
    expect(cluster.gateway.getSecret).not.toHaveBeenCalled()
    // Witness: the channel was written without a credentials ref.
    expect(cluster.gateway.createResource).toHaveBeenCalledOnce()
    expect(cluster.channel('own')!.spec).toMatchObject({
      hostRef: 'agent-a',
      slackSettings: { replyInThreads: true },
    })
    expect(cluster.channel('own')!.spec.credentialsSecretRef).toBeUndefined()
  })

  it('a Secret without a bot token is not checked', async () => {
    const cluster = fakeSlackChannelCluster()
    cluster.addSlackSecret('cc-own-credentials', null)
    cluster.addChannel('own', { hostRef: 'agent-a', ...OWN_REF })

    const res = await request(cluster.app())
      .put('/admin/communicationchannels/own')
      .send({ spec: { hostRef: 'agent-a', slackSettings: { replyInThreads: true } } })

    expect(res.status).toBe(200)
    // Witness: the check read the Secret and made no Slack call.
    expect(cluster.gateway.getSecret).toHaveBeenCalledWith('cc-own-credentials', 'channels')
    expect(fake.requests).toHaveLength(0)
    expect(warnEvents()).toEqual([])
    // Liveness witness: the PUT was written.
    expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
    expect(cluster.channel('own')!.spec).toMatchObject(OWN_REF)
    expect(cluster.channel('own')!.spec.slackSettings).toEqual({ replyInThreads: true })
  })

  it('Slack off, the app reused, Slack on again: 200, 201, 409 naming the new channel', async () => {
    const cluster = fakeSlackChannelCluster()
    const app = cluster.app()
    const xToken = fixtureBotToken('x-app')
    fake.identity(xToken, T1, BOT_A)
    cluster.addSlackSecret('cc-x-credentials', xToken)
    cluster.addChannel('x', slackSpec({ flag: true, secret: 'cc-x-credentials' }))

    // x: Slack off, keeps its ref and the Secret holding its token.
    const off = await request(app)
      .put('/admin/communicationchannels/x')
      .send({ spec: { hostRef: 'agent-a', displayName: 'Slack off' } })
    expect(off.status).toBe(200)
    expect(fake.requests).toHaveLength(0)
    expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
    expect(cluster.channel('x')!.spec).toMatchObject({
      credentialsSecretRef: { name: 'cc-x-credentials' },
    })
    expect(cluster.channel('x')!.spec.slackSettings).toBeUndefined()

    // y: a Slack channel reusing app BOT_A is stored because x has Slack off.
    fake.requests.length = 0
    const yToken = fixtureBotToken('y-app')
    fake.identity(yToken, T1, BOT_A)
    const createY = await request(app)
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'y' },
        spec: slackSpec({ flag: true }),
        credentials: { 'slack-bot-token': yToken, 'slack-signing-secret': signingSecret() },
      })
    expect(createY.status).toBe(201)
    expect(fake.requests.map(entry => entry.token)).toEqual([yToken])
    expect(cluster.gateway.createResource).toHaveBeenCalledOnce()

    // Turning Slack on again on x is checked with x's stored token and names y.
    fake.requests.length = 0
    const on = await request(app)
      .put('/admin/communicationchannels/x')
      .send({ spec: slackSpec({ flag: true }) })
    expect(on.status).toBe(409)
    expect(on.body).toMatchObject({
      code: 'slack_app_shared',
      conflictingChannels: ['channels/y'],
    })
    expect(fake.requests.map(entry => entry.token).sort()).toEqual([xToken, yToken].sort())
    expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
    expect(cluster.channel('x')!.spec.slackSettings).toBeUndefined()
  })

  it('the Edit page order on a channel that adds Slack: token stored, spec refused, another token passes', async () => {
    const cluster = fakeSlackChannelCluster()
    const mergeSecret = attachMergeSecret(cluster)
    const peerToken = addStoredSlackChannel(cluster, 'peer', BOT_A)
    cluster.addChannel('x', {
      hostRef: 'agent-a',
      ...{ credentialsSecretRef: { name: 'cc-x-credentials' } },
    })
    const app = cluster.app()

    // P3 token A shared with the peer: stored unchecked because x has Slack off.
    const sharedToken = fixtureBotToken('x-shared')
    fake.identity(sharedToken, T1, BOT_A)
    const storeShared = await request(app)
      .put('/admin/communication-channels/x/credentials')
      .send({ 'slack-bot-token': sharedToken })
    expect(storeShared.status).toBe(200)
    expect(mergeSecret).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'cc-x-credentials',
        namespace: 'channels',
        stringData: { 'slack-bot-token': sharedToken },
      })
    )
    expect(fake.requests).toHaveLength(0)

    // P2 adds Slack: checked with the stored shared token, 409 naming the peer.
    const refused = await request(app)
      .put('/admin/communicationchannels/x')
      .send({ spec: slackSpec({ flag: true }) })
    expect(refused.status).toBe(409)
    expect(refused.body).toMatchObject({
      code: 'slack_app_shared',
      conflictingChannels: ['channels/peer'],
    })
    expect(fake.requests.map(entry => entry.token).sort()).toEqual([sharedToken, peerToken].sort())
    expect(cluster.gateway.updateResource).not.toHaveBeenCalled()
    expect(cluster.channel('x')!.spec.slackSettings).toBeUndefined()

    // P3 token B of another app: stored unchecked.
    mergeSecret.mockClear()
    fake.requests.length = 0
    const uniqueToken = fixtureBotToken('x-unique')
    fake.identity(uniqueToken, T1, BOT_B)
    const storeUnique = await request(app)
      .put('/admin/communication-channels/x/credentials')
      .send({ 'slack-bot-token': uniqueToken })
    expect(storeUnique.status).toBe(200)
    expect(mergeSecret).toHaveBeenCalledOnce()
    expect(fake.requests).toHaveLength(0)

    // P2 adds Slack: checked with token B, unique, and stored.
    const saved = await request(app)
      .put('/admin/communicationchannels/x')
      .send({ spec: slackSpec({ flag: true }) })
    expect(saved.status).toBe(200)
    expect(fake.requests.map(entry => entry.token)).toContain(uniqueToken)
    expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
    expect(cluster.channel('x')!.spec.slackSettings).toBeDefined()
  })

  it('Slack answers internal_error for the stored token of an enabling PUT: 503, nothing written', async () => {
    const cluster = fakeSlackChannelCluster()
    const storedToken = fixtureBotToken('stored')
    cluster.addSlackSecret('cc-own-credentials', storedToken)
    fake.answer(storedToken, {
      kind: 'json',
      status: 200,
      body: { ok: false, error: 'internal_error' },
    })
    cluster.addChannel('own', { hostRef: 'agent-a', ...OWN_REF })
    const before = structuredClone(cluster.channel('own')!.spec)

    const res = await request(cluster.app())
      .put('/admin/communicationchannels/own')
      .send({ spec: slackSpec({ flag: true }) })

    expect(res.status).toBe(503)
    expect(res.body).toMatchObject({ code: 'slack_app_check_unavailable' })
    expect(res.body).not.toHaveProperty('unansweredChannels')
    // Witness: the stored token was asked, and no channel write happened.
    expect(fake.requests.map(entry => entry.token)).toEqual([storedToken])
    expect(cluster.gateway.getSecret).toHaveBeenCalledWith('cc-own-credentials', 'channels')
    expect(cluster.gateway.updateResource).toHaveBeenCalledTimes(0)
    expect(cluster.channel('own')!.spec).toEqual(before)
    expect(warnEvents()).toEqual([
      {
        event: 'slack_app_check_slack_unavailable',
        channel: 'channels/own',
        savedChannel: 'channels/own',
        providerError: 'internal_error',
      },
    ])
  })

  it('an attached Secret that cannot be read refuses a flags-only enabling PUT', async () => {
    const cases: Array<{ name: string; error: unknown; expectedStatus: number }> = [
      {
        name: 'status-less error',
        error: new Error('fixture apiserver unavailable'),
        expectedStatus: 500,
      },
      {
        name: '403',
        error: new ApiException(
          403,
          'Forbidden',
          { message: 'secrets "cc-own-credentials" is forbidden' },
          {}
        ),
        expectedStatus: 403,
      },
    ]
    for (const failure of cases) {
      fake.reset()
      warn.mockClear()
      const cluster = fakeSlackChannelCluster()
      cluster.addChannel('own', { hostRef: 'agent-a', ...OWN_REF })
      cluster.gateway.getSecret.mockRejectedValueOnce(failure.error)
      const before = structuredClone(cluster.channel('own')!.spec)

      const res = await request(cluster.app())
        .put('/admin/communicationchannels/own')
        .send({ spec: { hostRef: 'agent-a', slackSettings: { replyInThreads: true } } })

      expect(res.status, failure.name).toBe(failure.expectedStatus)
      // Witness: the check read the channel's own Secret and made no Slack call.
      expect(cluster.gateway.getSecret, failure.name).toHaveBeenCalledWith(
        'cc-own-credentials',
        'channels'
      )
      expect(cluster.gateway.getSecret, failure.name).toHaveBeenCalledTimes(1)
      expect(fake.requests, failure.name).toHaveLength(0)
      expect(cluster.gateway.updateResource, failure.name).not.toHaveBeenCalled()
      expect(cluster.channel('own')!.spec, failure.name).toEqual(before)
    }
  })
})
