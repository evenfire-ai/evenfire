/**
 * S27 (R56, R57) and R1-L1: `spec.slackSettings.readableExternalBots` through
 * the admin CommunicationChannel routes. The validator refuses a legacy B... id;
 * a control-api newer than the CRD refuses the save when the cluster prunes the
 * field, instead of dropping the list. Every listed id must be a bot user the
 * channel's Slack app can see (`users.info` with the channel's bot token), on
 * the three write paths: a create with a credentials envelope, a create with
 * only `spec.credentialsSecretRef`, and a spec PUT. A refused save writes
 * nothing; a list is stored as sent once every id is a bot.
 *
 * Slack is the local fake Web API (`auth.test` and `users.info`); the cluster
 * is the in-memory gateway.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { config } from '../src/config.js'
import { slackReadableExternalBotsLogger } from '../src/services/slackReadableExternalBotsCheck.js'
import { fakeSlackChannelCluster, fixtureBotToken } from './helpers/fakeSlackChannelCluster.js'
import { type FakeSlackWebApi, startFakeSlackWebApi } from './helpers/fakeSlackWebApi.js'

vi.mock('../src/db.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/db.js')>()),
  pool: { query: vi.fn() },
}))

const TEAM = 'T0FIXTURE1'
const OWN_BOT = 'U0OWNBOT001'
const READABLE = ['U0READBOT01', 'W0READBOT02']
const BOT = 'U0READBOT01'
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

/** A create that names an existing Secret and carries no credentials envelope. */
function refOnlyCreateBody(readableExternalBots: unknown) {
  return {
    metadata: { name: 'saved' },
    spec: {
      hostRef: 'agent-a',
      credentialsSecretRef: { name: SECRET },
      slackSettings: slackSettings(readableExternalBots),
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

function bots(token: string, ids: string[]): void {
  for (const id of ids) fake.user(token, id, { kind: 'user', isBot: true })
}

describe('admin CommunicationChannel create: slackSettings.readableExternalBots', () => {
  it('stores the list as sent', async () => {
    const cluster = fakeSlackChannelCluster()
    const token = fixtureBotToken('saved')
    fake.botIdentity(token, TEAM, OWN_BOT)
    bots(token, READABLE)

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
    fake.botIdentity(token, TEAM, OWN_BOT)
    bots(token, READABLE)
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
    fake.botIdentity(token, TEAM, OWN_BOT)
    bots(token, ['U0MEMBER001'])
    const app = cluster.app()

    const refused = await request(app)
      .post('/admin/communicationchannels')
      .send(createBody(token, ['B0LEGACY001']))

    expect(refused.status).toBe(422)
    expect(JSON.stringify(refused.body)).toContain('readableExternalBots[0]')
    expect(cluster.gateway.createResource).not.toHaveBeenCalled()

    // Liveness witness: the same body with a bot user id is written.
    const accepted = await request(app)
      .post('/admin/communicationchannels')
      .send(createBody(token, ['U0MEMBER001']))
    expect(accepted.status).toBe(201)
    expect(cluster.gateway.createResource).toHaveBeenCalledOnce()
  })
})

describe('readableExternalBots save check: every listed id is a bot user (R1-L1)', () => {
  it('T-L1b-1: a create with credentials that lists a human is refused and writes nothing', async () => {
    const cluster = fakeSlackChannelCluster()
    const token = fixtureBotToken('saved')
    fake.botIdentity(token, TEAM, OWN_BOT)
    fake.user(token, BOT, { kind: 'user', isBot: true })
    fake.user(token, HUMAN, { kind: 'user', isBot: false })
    const app = cluster.app()

    const refused = await request(app)
      .post('/admin/communicationchannels')
      .send(createBody(token, [BOT, HUMAN]))

    expect(refused.status).toBe(400)
    expect(refused.body).toMatchObject({
      code: 'slack_readable_external_bot_not_a_bot',
      ids: [HUMAN],
    })
    expect(refused.body.error).toContain(`Other bots the app may read`)
    expect(refused.body.error).toContain(HUMAN)
    expect(refused.body.error).toContain('This request saved nothing.')
    expect(cluster.gateway.createSecret).not.toHaveBeenCalled()
    expect(cluster.gateway.createResource).not.toHaveBeenCalled()
    // Witness: Slack was asked about both ids, with the request's token.
    expect(fake.usersInfoCalls(BOT).map(call => call.token)).toEqual([token])
    expect(fake.usersInfoCalls(HUMAN).map(call => call.token)).toEqual([token])

    const accepted = await request(app)
      .post('/admin/communicationchannels')
      .send(createBody(token, [BOT]))
    expect(accepted.status).toBe(201)
    expect(cluster.gateway.createSecret).toHaveBeenCalledOnce()
    expect(cluster.gateway.createResource).toHaveBeenCalledOnce()
  })

  it('T-L1b-2: a spec PUT that adds a human is refused and leaves the stored spec unchanged', async () => {
    const cluster = fakeSlackChannelCluster()
    const token = fixtureBotToken('saved')
    addStoredChannel(cluster, token)
    fake.botIdentity(token, TEAM, OWN_BOT)
    fake.user(token, BOT, { kind: 'user', isBot: true })
    fake.user(token, HUMAN, { kind: 'user', isBot: false })
    const app = cluster.app()
    const before = JSON.stringify(cluster.channel('saved')!.spec)

    const refused = await request(app)
      .put('/admin/communicationchannels/saved')
      .send({ spec: { hostRef: 'agent-a', slackSettings: slackSettings([BOT, HUMAN]) } })

    expect(refused.status).toBe(400)
    expect(refused.body).toMatchObject({
      code: 'slack_readable_external_bot_not_a_bot',
      ids: [HUMAN],
    })
    expect(cluster.gateway.updateResource).not.toHaveBeenCalled()
    expect(JSON.stringify(cluster.channel('saved')!.spec)).toBe(before)
    // Witness: the stored Secret's token asked Slack about both ids.
    expect(fake.usersInfoCalls(BOT).map(call => call.token)).toEqual([token])
    expect(fake.usersInfoCalls(HUMAN).map(call => call.token)).toEqual([token])

    const accepted = await request(app)
      .put('/admin/communicationchannels/saved')
      .send({ spec: { hostRef: 'agent-a', slackSettings: slackSettings([BOT]) } })
    expect(accepted.status).toBe(200)
    expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
    const stored = cluster.channel('saved')!.spec.slackSettings as Record<string, unknown>
    expect(stored.readableExternalBots).toEqual([BOT])
  })

  it('T-L1b-3: a create with only credentialsSecretRef that lists a human is refused', async () => {
    const cluster = fakeSlackChannelCluster()
    const token = fixtureBotToken('saved')
    cluster.addSlackSecret(SECRET, token)
    fake.user(token, BOT, { kind: 'user', isBot: true })
    fake.user(token, HUMAN, { kind: 'user', isBot: false })
    const app = cluster.app()

    const refused = await request(app)
      .post('/admin/communicationchannels')
      .send(refOnlyCreateBody([HUMAN]))

    expect(refused.status).toBe(400)
    expect(refused.body).toMatchObject({
      code: 'slack_readable_external_bot_not_a_bot',
      ids: [HUMAN],
    })
    expect(cluster.gateway.createResource).not.toHaveBeenCalled()
    // Witness: the Secret the spec names gave the token Slack was asked with.
    expect(fake.usersInfoCalls(HUMAN).map(call => call.token)).toEqual([token])

    const accepted = await request(app)
      .post('/admin/communicationchannels')
      .send(refOnlyCreateBody([BOT]))
    expect(accepted.status).toBe(201)
    expect(cluster.gateway.createResource).toHaveBeenCalledOnce()
    const stored = cluster.channel('saved')!.spec.slackSettings as Record<string, unknown>
    expect(stored.readableExternalBots).toEqual([BOT])
  })

  describe('T-L1b-4: Slack answers other than "a bot" refuse the save and write nothing', () => {
    async function refusedCreate(answer: Parameters<FakeSlackWebApi['user']>[2]) {
      const cluster = fakeSlackChannelCluster()
      const token = fixtureBotToken('saved')
      fake.botIdentity(token, TEAM, OWN_BOT)
      fake.user(token, BOT, answer)
      const res = await request(cluster.app())
        .post('/admin/communicationchannels')
        .send(createBody(token, [BOT]))
      // Liveness witness: the id was asked once.
      expect(fake.usersInfoCalls(BOT)).toHaveLength(1)
      expect(cluster.gateway.createSecret).not.toHaveBeenCalled()
      expect(cluster.gateway.createResource).not.toHaveBeenCalled()
      return res
    }

    it('user_not_found: 400 not_a_bot with that id', async () => {
      const res = await refusedCreate({ kind: 'error', error: 'user_not_found' })
      expect(res.status).toBe(400)
      expect(res.body).toMatchObject({ code: 'slack_readable_external_bot_not_a_bot', ids: [BOT] })
    })

    it('user_not_visible: 400 not_a_bot with that id', async () => {
      const res = await refusedCreate({ kind: 'error', error: 'user_not_visible' })
      expect(res.status).toBe(400)
      expect(res.body).toMatchObject({ code: 'slack_readable_external_bot_not_a_bot', ids: [BOT] })
    })

    it('missing_scope: 400 check_refused with providerError', async () => {
      const res = await refusedCreate({ kind: 'error', error: 'missing_scope' })
      expect(res.status).toBe(400)
      expect(res.body).toMatchObject({
        code: 'slack_readable_external_bots_check_refused',
        providerError: 'missing_scope',
      })
      expect(res.body.error).toContain('users:read')
    })

    it('users.info 5xx: 503 check_unavailable with providerError', async () => {
      const res = await refusedCreate({ kind: 'status', status: 502 })
      expect(res.status).toBe(503)
      expect(res.body).toMatchObject({
        code: 'slack_readable_external_bots_check_unavailable',
        providerError: 'http_502',
      })
    })

    it('users.info timeout: 503 check_unavailable with providerError', async () => {
      const res = await refusedCreate({ kind: 'user', isBot: true, delayMs: 3_500 })
      expect(res.status).toBe(503)
      expect(res.body).toMatchObject({
        code: 'slack_readable_external_bots_check_unavailable',
        providerError: 'timeout',
      })
    })

    it('a network failure: 503 check_unavailable, the error message is not echoed', async () => {
      const res = await refusedCreate({ kind: 'destroy' })
      expect(res.status).toBe(503)
      expect(res.body).toMatchObject({
        code: 'slack_readable_external_bots_check_unavailable',
        providerError: 'network_error',
      })
    })

    it('mixed answers: refused before not_a_bot, not_a_bot before unavailable', async () => {
      const cluster = fakeSlackChannelCluster()
      const token = fixtureBotToken('saved')
      fake.botIdentity(token, TEAM, OWN_BOT)
      fake.user(token, HUMAN, { kind: 'user', isBot: false })
      fake.user(token, BOT, { kind: 'status', status: 500 })
      fake.user(token, 'W0READBOT02', { kind: 'error', error: 'missing_scope' })
      const app = cluster.app()

      const notBot = await request(app)
        .post('/admin/communicationchannels')
        .send(createBody(token, [BOT, HUMAN]))
      expect(notBot.status).toBe(400)
      expect(notBot.body).toMatchObject({
        code: 'slack_readable_external_bot_not_a_bot',
        ids: [HUMAN],
      })

      const refused = await request(app)
        .post('/admin/communicationchannels')
        .send(createBody(token, [BOT, HUMAN, 'W0READBOT02']))
      expect(refused.status).toBe(400)
      expect(refused.body).toMatchObject({
        code: 'slack_readable_external_bots_check_refused',
        providerError: 'missing_scope',
      })
      // Witness: every id was asked in both requests.
      expect(fake.usersInfoCalls(BOT)).toHaveLength(2)
      expect(fake.usersInfoCalls(HUMAN)).toHaveLength(2)
      expect(cluster.gateway.createResource).not.toHaveBeenCalled()
    })
  })

  it('T-L1b-5: a PUT on a channel whose Secret has no bot token saves, skips the check and logs it', async () => {
    const warn = vi.spyOn(slackReadableExternalBotsLogger, 'warn')
    const cluster = fakeSlackChannelCluster()
    addStoredChannel(cluster, null)

    const res = await request(cluster.app())
      .put('/admin/communicationchannels/saved')
      .send({ spec: { hostRef: 'agent-a', slackSettings: slackSettings([HUMAN]) } })

    expect(res.status).toBe(200)
    expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
    expect(fake.usersInfoCalls()).toHaveLength(0)
    // Witnesses: the Secret read ran, and the skip was logged.
    expect(cluster.gateway.getSecret).toHaveBeenCalledWith(SECRET, 'channels')
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'slack_readable_external_bots_check_skipped',
        channel: 'channels/saved',
        ids: [HUMAN],
      }),
      expect.any(String)
    )
  })

  it('T-L1b-6: a non-Slack channel, an empty list or no list makes no users.info call', async () => {
    const cluster = fakeSlackChannelCluster()
    const token = fixtureBotToken('saved')
    fake.botIdentity(token, TEAM, OWN_BOT)
    const app = cluster.app()

    const plain = await request(app)
      .post('/admin/communicationchannels')
      .send({ metadata: { name: 'plain' }, spec: { hostRef: 'agent-a' } })
    expect(plain.status).toBe(201)

    const empty = await request(app)
      .post('/admin/communicationchannels')
      .send(createBody(token, []))
    expect(empty.status).toBe(201)
    // Witness: the one-app check ran on the Slack create.
    expect(fake.authTestCalls()).toHaveLength(1)

    const noList = await request(app)
      .put('/admin/communicationchannels/saved')
      .send({ spec: { hostRef: 'agent-a', slackSettings: slackSettings(undefined) } })
    expect(noList.status).toBe(200)
    expect(fake.authTestCalls()).toHaveLength(2)

    expect(cluster.gateway.createResource).toHaveBeenCalledTimes(2)
    expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
    expect(fake.usersInfoCalls()).toHaveLength(0)
  })
})
