import { beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { pool } from '../src/db.js'
import * as rateLimiterService from '../src/services/rateLimiterService.js'
import type { SlackAuthTestResult } from '../src/services/slackAuthTest.js'
import { slackAuthTest } from '../src/services/slackAuthTest.js'
import { slackContextSendersLogger } from '../src/services/slackContextSenders.js'
import * as mcpHostJwt from '../src/utils/auth/mcpHostJwtToken.js'
import { fixtureBotToken } from './helpers/fakeSlackChannelCluster.js'
import { MockGateway } from './mockGateway.js'

// The real limiter by default (the db mock has no limiter pool, so it counts in
// process memory); the bucket-empty test answers the medium-resolve key itself.
vi.mock('../src/services/rateLimiterService.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/rateLimiterService.js')>()
  return { ...actual, checkAndIncrement: vi.fn(actual.checkAndIncrement) }
})
vi.mock('../src/services/slackAuthTest.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/slackAuthTest.js')>()
  return { ...actual, slackAuthTest: vi.fn() }
})
// The members query answers the ids in `linkedSenderIds`; every other query
// answers no rows.
const linkedSenderIds = new Set<string>()
const MEMBERS_QUERY = /FROM external_channel_identities/
vi.mock('../src/db.js', () => ({
  pool: {
    query: vi.fn(async (sql: unknown, params?: unknown[]) => {
      const text = typeof sql === 'string' ? sql : ''
      if (MEMBERS_QUERY.test(text)) {
        const ids = Array.isArray(params?.[1]) ? (params[1] as string[]) : []
        const rows = ids.filter(id => linkedSenderIds.has(id)).map(senderId => ({ senderId }))
        return { rows, rowCount: rows.length }
      }
      return { rows: [], rowCount: 0 }
    }),
    connect: vi.fn(),
  },
  withTransaction: vi.fn(),
}))

const SANDBOX_NS = 'sandbox-recipes'
const SANDBOX_CALLER_RECIPE = 'caller-recipe'
const SANDBOX_CALLER = `${SANDBOX_NS}/${SANDBOX_CALLER_RECIPE}`
const WORKSPACE = 'T0FIXTURE1'
const ROUTE = '/api/v1/workflow-approval-mediums/slack/context-senders'
const CHANNELS_NS = 'channels'

const authTest = vi.mocked(slackAuthTest)
const authAnswers = new Map<string, SlackAuthTestResult>()
const { checkAndIncrement: actualCheckAndIncrement } = await vi.importActual<
  typeof import('../src/services/rateLimiterService.js')
>('../src/services/rateLimiterService.js')

/** The caller key is SANDBOX_CALLER (hostRefs[0]); 'agent-a' is the Host the bodies target. */
function issueResolveControlToken() {
  return mcpHostJwt.issueMcpHostControlJwt(
    SANDBOX_NS,
    SANDBOX_CALLER_RECIPE,
    [SANDBOX_CALLER, 'agent-a'],
    { scopes: ['workflow:approval:resolve'] }
  ).token
}

/** Happy-path answers, printed for the evidence file when P3_RECORD_ANSWERS=1. */
function recordAnswer(test: string, status: number, body: unknown): void {
  if (process.env.P3_RECORD_ANSWERS === '1') {
    console.log(`RECORDED_ANSWER ${JSON.stringify({ test, route: ROUTE, status, body })}`)
  }
}

async function addSlackChannel(
  gateway: MockGateway,
  name: string,
  options: {
    hostRef: string
    auth: SlackAuthTestResult | null
    readableExternalBots?: string[]
  }
): Promise<void> {
  const token = fixtureBotToken(name)
  await gateway.createResource(
    'communicationchannels',
    {
      metadata: { name },
      spec: {
        hostRef: options.hostRef,
        credentialsSecretRef: { name: `${name}-credentials` },
        slackSettings: {
          botHandle: 'Fixture Bot',
          replyInThreads: true,
          replyOnlyWhenMentioned: true,
          ...(options.readableExternalBots
            ? { readableExternalBots: options.readableExternalBots }
            : {}),
        },
      },
    },
    CHANNELS_NS
  )
  await gateway.createSecret({
    name: `${name}-credentials`,
    namespace: CHANNELS_NS,
    stringData: {
      'slack-signing-secret': `fixture-signing-${name}`,
      ...(options.auth ? { 'slack-bot-token': token } : {}),
    },
  })
  if (options.auth) authAnswers.set(token, options.auth)
}

function body(channelName: string, senderIds: unknown, hostRef = 'agent-a') {
  return {
    providerTarget: {
      hostRef,
      communicationChannelNamespace: CHANNELS_NS,
      communicationChannelName: channelName,
    },
    providerWorkspaceId: WORKSPACE,
    senderIds,
  }
}

function channelReads(gateway: MockGateway) {
  const getResource = vi.mocked(gateway.getResource)
  return {
    gets: () => getResource.mock.calls.filter(([plural]) => plural === 'communicationchannels'),
    lists: () =>
      vi
        .mocked(gateway.listResource)
        .mock.calls.filter(([plural]) => plural === 'communicationchannels'),
    secrets: () => vi.mocked(gateway.getSecret).mock.calls,
  }
}

function membersQueries() {
  return vi
    .mocked(pool.query)
    .mock.calls.filter(([sql]) => typeof sql === 'string' && MEMBERS_QUERY.test(sql))
}

function mediumResolveCalls() {
  return vi
    .mocked(rateLimiterService.checkAndIncrement)
    .mock.calls.filter(([key]) => key === `medium-resolve:${SANDBOX_CALLER}`)
}

describe('POST /workflow-approval-mediums/slack/context-senders', () => {
  let app: ReturnType<typeof createApp>
  let gateway: MockGateway

  beforeEach(async () => {
    vi.clearAllMocks()
    linkedSenderIds.clear()
    vi.mocked(rateLimiterService.checkAndIncrement).mockImplementation(actualCheckAndIncrement)
    authTest.mockImplementation(
      async token => authAnswers.get(token) ?? { ok: false, providerError: 'invalid_auth' }
    )
    gateway = new MockGateway('mcp-server')
    vi.spyOn(gateway, 'getResource')
    vi.spyOn(gateway, 'listResource')
    vi.spyOn(gateway, 'getSecret')
    vi.spyOn(slackContextSendersLogger, 'warn').mockImplementation(() => undefined)
    app = createApp(gateway as never)
  })

  it('cost per call: one medium-resolve unit, one channel get, one list, one Secret read per Slack channel', async () => {
    await addSlackChannel(gateway, 'receiving', {
      hostRef: 'agent-a',
      auth: { ok: true, teamId: WORKSPACE, userId: 'U0THISBOT', scopes: null },
      readableExternalBots: ['U0EXTBOT', 'U0NOTSENT'],
    })
    await addSlackChannel(gateway, 'other', {
      hostRef: 'agent-b',
      auth: { ok: true, teamId: WORKSPACE, userId: 'U0OTHERBOT', scopes: null },
    })
    linkedSenderIds.add('U0MEMBER')
    const reads = channelReads(gateway)

    const res = await request(app)
      .post(ROUTE)
      .set('Authorization', `Bearer ${issueResolveControlToken()}`)
      .send(body('receiving', ['U0MEMBER', 'U0THISBOT', 'U0OTHERBOT', 'U0EXTBOT', 'U0NOBODY']))
    recordAnswer('cost per call', res.status, res.body)

    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      members: ['U0MEMBER'],
      thisBot: 'U0THISBOT',
      evenfireBots: ['U0OTHERBOT'],
      readableExternalBots: ['U0EXTBOT'],
    })
    expect(mediumResolveCalls()).toHaveLength(1)
    expect(reads.gets()).toEqual([['communicationchannels', 'receiving', CHANNELS_NS]])
    expect(reads.lists()).toHaveLength(1)
    expect(reads.secrets()).toHaveLength(2)
    expect(membersQueries()).toHaveLength(1)
  })

  it('answers thisBot null and empty lists when no sent id matches', async () => {
    await addSlackChannel(gateway, 'receiving', {
      hostRef: 'agent-a',
      auth: { ok: true, teamId: WORKSPACE, userId: 'U0THISBOT', scopes: null },
    })

    const res = await request(app)
      .post(ROUTE)
      .set('Authorization', `Bearer ${issueResolveControlToken()}`)
      .send(body('receiving', ['U0NOBODY']))
    recordAnswer('no sent id matches', res.status, res.body)

    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      members: [],
      thisBot: null,
      evenfireBots: [],
      readableExternalBots: [],
    })
    expect(membersQueries()).toHaveLength(1)
  })

  it('bucket empty: 429 before any channel, Secret or identity read', async () => {
    await addSlackChannel(gateway, 'receiving', {
      hostRef: 'agent-a',
      auth: { ok: true, teamId: WORKSPACE, userId: 'U0THISBOT', scopes: null },
    })
    vi.mocked(rateLimiterService.checkAndIncrement).mockImplementation(async (_key, max) => ({
      allowed: false,
      count: max + 1,
      remaining: 0,
      resetMs: Date.now() + 60_000,
      windowStartMs: Date.now(),
      backendAvailable: true,
    }))
    const reads = channelReads(gateway)

    const res = await request(app)
      .post(ROUTE)
      .set('Authorization', `Bearer ${issueResolveControlToken()}`)
      .send(body('receiving', ['U0THISBOT']))

    expect(res.status).toBe(429)
    expect(mediumResolveCalls()).toHaveLength(1)
    expect(reads.gets()).toHaveLength(0)
    expect(reads.lists()).toHaveLength(0)
    expect(reads.secrets()).toHaveLength(0)
    expect(membersQueries()).toHaveLength(0)
  })

  it.each([
    ['another Host', 'other-host-channel'],
    ['no such channel', 'missing'],
  ])(
    'channel not owned (%s): 403 before any identity, list or Secret read',
    async (_label, channel) => {
      await addSlackChannel(gateway, 'other-host-channel', {
        hostRef: 'agent-b',
        auth: { ok: true, teamId: WORKSPACE, userId: 'U0OTHERBOT', scopes: null },
      })
      const reads = channelReads(gateway)

      const res = await request(app)
        .post(ROUTE)
        .set('Authorization', `Bearer ${issueResolveControlToken()}`)
        .send(body(channel, ['U0OTHERBOT']))

      expect(res.status).toBe(403)
      expect(res.body).toEqual({ error: 'communication_channel_access_denied' })
      expect(reads.gets()).toEqual([['communicationchannels', channel, CHANNELS_NS]])
      expect(reads.lists()).toHaveLength(0)
      expect(reads.secrets()).toHaveLength(0)
      expect(membersQueries()).toHaveLength(0)
      expect(authTest).not.toHaveBeenCalled()
    }
  )

  it('channel not owned: a target Host outside the caller hostRefs is refused before the channel get', async () => {
    await addSlackChannel(gateway, 'receiving', {
      hostRef: 'agent-c',
      auth: { ok: true, teamId: WORKSPACE, userId: 'U0THISBOT', scopes: null },
    })
    const reads = channelReads(gateway)

    const res = await request(app)
      .post(ROUTE)
      .set('Authorization', `Bearer ${issueResolveControlToken()}`)
      .send(body('receiving', ['U0THISBOT'], 'agent-c'))

    expect(res.status).toBe(403)
    expect(res.body).toEqual({ error: 'communication_channel_access_denied' })
    expect(mediumResolveCalls()).toHaveLength(1)
    expect(reads.gets()).toHaveLength(0)
    expect(reads.lists()).toHaveLength(0)
    expect(membersQueries()).toHaveLength(0)
  })

  it('team mismatch: 409 slack_workspace_mismatch and no list answered', async () => {
    await addSlackChannel(gateway, 'receiving', {
      hostRef: 'agent-a',
      auth: { ok: true, teamId: 'T0FIXTURE2', userId: 'U0THISBOT', scopes: null },
    })
    linkedSenderIds.add('U0MEMBER')

    const res = await request(app)
      .post(ROUTE)
      .set('Authorization', `Bearer ${issueResolveControlToken()}`)
      .send(body('receiving', ['U0MEMBER', 'U0THISBOT']))

    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: 'slack_workspace_mismatch' })
    expect(authTest).toHaveBeenCalledTimes(1)
    expect(membersQueries()).toHaveLength(0)
  })

  it('receiving channel without a bot token: 502 receiving_channel_unavailable, never 404', async () => {
    await addSlackChannel(gateway, 'receiving', { hostRef: 'agent-a', auth: null })

    const res = await request(app)
      .post(ROUTE)
      .set('Authorization', `Bearer ${issueResolveControlToken()}`)
      .send(body('receiving', ['U0THISBOT']))

    expect(res.status).toBe(502)
    expect(res.body).toEqual({ error: 'receiving_channel_unavailable' })
    expect(channelReads(gateway).secrets()).toHaveLength(1)
    expect(membersQueries()).toHaveLength(0)
  })

  it.each([
    ['no senderIds', undefined],
    ['zero senderIds', []],
    ['1002 senderIds', Array.from({ length: 1002 }, (_, i) => `U0ID${i}`)],
    ['duplicate senderIds', ['U0A', 'U0A']],
    ['a non-string sender id', ['U0A', 7]],
    ['an empty sender id', ['']],
  ])('400 for %s, before any channel read', async (_label, senderIds) => {
    const reads = channelReads(gateway)

    const res = await request(app)
      .post(ROUTE)
      .set('Authorization', `Bearer ${issueResolveControlToken()}`)
      .send(body('receiving', senderIds))

    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'senderIds must be 1 to 1001 distinct sender ids' })
    expect(mediumResolveCalls()).toHaveLength(1)
    expect(reads.gets()).toHaveLength(0)
    expect(reads.lists()).toHaveLength(0)
  })

  it('accepts 1001 distinct sender ids, the most one Slack context read can hold', async () => {
    await addSlackChannel(gateway, 'receiving', {
      hostRef: 'agent-a',
      auth: { ok: true, teamId: WORKSPACE, userId: 'U0ID999', scopes: null },
    })

    const res = await request(app)
      .post(ROUTE)
      .set('Authorization', `Bearer ${issueResolveControlToken()}`)
      .send(
        body(
          'receiving',
          Array.from({ length: 1001 }, (_, i) => `U0ID${i}`)
        )
      )

    expect(res.status).toBe(200)
    expect(res.body.thisBot).toBe('U0ID999')
  })

  it('refuses a token without the resolve scope before the limiter', async () => {
    const token = mcpHostJwt.issueMcpHostControlJwt(
      SANDBOX_NS,
      SANDBOX_CALLER_RECIPE,
      [SANDBOX_CALLER, 'agent-a'],
      { scopes: ['workflow:approval:decide'] }
    ).token

    const res = await request(app)
      .post(ROUTE)
      .set('Authorization', `Bearer ${token}`)
      .send(body('receiving', ['U0THISBOT']))

    expect(res.status).toBe(403)
    expect(mediumResolveCalls()).toHaveLength(0)
    expect(channelReads(gateway).gets()).toHaveLength(0)
  })
})
