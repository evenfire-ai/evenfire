import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { K8sGateway } from '../src/k8s.js'
import type { SlackAuthTestResult } from '../src/services/slackAuthTest.js'
import {
  fakeSlackChannelCluster,
  fixtureBotToken,
  slackSpec,
} from './helpers/fakeSlackChannelCluster.js'

vi.mock('../src/services/slackAuthTest.js', async () => {
  const actual = await vi.importActual<typeof import('../src/services/slackAuthTest.js')>(
    '../src/services/slackAuthTest.js'
  )
  return { ...actual, slackAuthTest: vi.fn() }
})

const { slackAuthTest } = await import('../src/services/slackAuthTest.js')
const { classifySlackContextSenders, slackContextSendersLogger } =
  await import('../src/services/slackContextSenders.js')

const authTest = vi.mocked(slackAuthTest)
const WORKSPACE = 'T0FIXTURE1'
const OTHER_WORKSPACE = 'T0FIXTURE2'

/** `auth.test` answers by token; a token without an answer is `invalid_auth`. */
const answers = new Map<string, (token: string) => Promise<SlackAuthTestResult>>()

function identity(teamId: string | null, userId: string | null) {
  return async (): Promise<SlackAuthTestResult> => ({ ok: true, teamId, userId, scopes: null })
}

function failure(providerError: string) {
  return async (): Promise<SlackAuthTestResult> => ({ ok: false, providerError })
}

function callsFor(token: string): number {
  return authTest.mock.calls.filter(([called]) => called === token).length
}

function membersDb(memberIds: string[]) {
  return {
    query: vi.fn(async () => ({
      rows: memberIds.map(senderId => ({ senderId })),
      rowCount: memberIds.length,
    })),
  }
}

type Cluster = ReturnType<typeof fakeSlackChannelCluster>

/** A Slack channel of the fake cluster with its own Secret and `auth.test` answer. */
function addSlackChannel(
  cluster: Cluster,
  name: string,
  answer: ((token: string) => Promise<SlackAuthTestResult>) | 'noToken',
  extraSettings: Record<string, unknown> = {}
): string {
  const token = fixtureBotToken(name)
  const spec = slackSpec({ flag: true, secret: `${name}-credentials` })
  spec.slackSettings = { ...(spec.slackSettings as Record<string, unknown>), ...extraSettings }
  cluster.addChannel(name, spec)
  cluster.addSlackSecret(`${name}-credentials`, answer === 'noToken' ? null : token)
  if (answer !== 'noToken') answers.set(token, answer)
  return token
}

function gatewayOf(cluster: Cluster): K8sGateway {
  return cluster.gateway as unknown as K8sGateway
}

beforeEach(() => {
  authTest.mockReset()
  authTest.mockImplementation(async token => {
    const answer = answers.get(token)
    return answer ? answer(token) : { ok: false, providerError: 'invalid_auth' }
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('classifySlackContextSenders', () => {
  it('allowlist removal takes effect at the next call', async () => {
    const cluster = fakeSlackChannelCluster()
    addSlackChannel(cluster, 'receiving', identity(WORKSPACE, 'U0THISBOT'), {
      readableExternalBots: ['U0EXTBOT1', 'U0EXTBOT2'],
    })
    const db = membersDb([])
    const input = {
      receivingChannelRef: 'channels/receiving',
      providerWorkspaceId: WORKSPACE,
      senderIds: ['U0EXTBOT1', 'U0OTHER'],
    }

    const first = await classifySlackContextSenders(input, { gateway: gatewayOf(cluster), db })
    expect(first).toEqual({
      ok: true,
      answer: { members: [], thisBot: null, evenfireBots: [], readableExternalBots: ['U0EXTBOT1'] },
    })

    const spec = cluster.channel('receiving')!.spec
    cluster.addChannel('receiving', {
      ...spec,
      slackSettings: {
        ...(spec.slackSettings as Record<string, unknown>),
        readableExternalBots: ['U0EXTBOT2'],
      },
    })
    const second = await classifySlackContextSenders(input, { gateway: gatewayOf(cluster), db })
    expect(second).toEqual({
      ok: true,
      answer: { members: [], thisBot: null, evenfireBots: [], readableExternalBots: [] },
    })
    expect(cluster.gateway.listResource).toHaveBeenCalledTimes(2)
  })

  it('cost per call: one list, one Secret read per Slack channel, auth.test only on a miss', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-18T10:00:00Z') })
    const cluster = fakeSlackChannelCluster()
    const receivingToken = addSlackChannel(cluster, 'receiving', identity(WORKSPACE, 'U0THISBOT'))
    const otherToken = addSlackChannel(cluster, 'other', identity(WORKSPACE, 'U0OTHERBOT'))
    const failingToken = addSlackChannel(cluster, 'failing', failure('http_503'))
    const foreignToken = addSlackChannel(cluster, 'foreign', identity(OTHER_WORKSPACE, 'U0FOREIGN'))
    cluster.addChannel('telegram-only', { hostRef: 'agent-a', telegramSettings: {} })
    vi.spyOn(slackContextSendersLogger, 'warn').mockImplementation(() => undefined)
    const db = membersDb(['U0MEMBER'])
    const input = {
      receivingChannelRef: 'channels/receiving',
      providerWorkspaceId: WORKSPACE,
      senderIds: ['U0MEMBER', 'U0THISBOT', 'U0OTHERBOT', 'U0FOREIGN', 'U0NOBODY'],
    }
    const call = () => classifySlackContextSenders(input, { gateway: gatewayOf(cluster), db })

    expect(await call()).toEqual({
      ok: true,
      answer: {
        members: ['U0MEMBER'],
        thisBot: 'U0THISBOT',
        evenfireBots: ['U0OTHERBOT'],
        readableExternalBots: [],
      },
    })
    expect(cluster.gateway.listResource).toHaveBeenCalledTimes(1)
    expect(cluster.gateway.getSecret).toHaveBeenCalledTimes(4)
    expect(db.query).toHaveBeenCalledTimes(1)
    expect(db.query.mock.calls[0]?.[1]).toEqual([WORKSPACE, input.senderIds])
    for (const token of [receivingToken, otherToken, failingToken, foreignToken]) {
      expect(callsFor(token)).toBe(1)
    }

    vi.setSystemTime(new Date('2026-12-18T10:09:59Z'))
    await call()
    expect(cluster.gateway.listResource).toHaveBeenCalledTimes(2)
    expect(cluster.gateway.getSecret).toHaveBeenCalledTimes(8)
    expect(callsFor(receivingToken)).toBe(1)
    expect(callsFor(otherToken)).toBe(1)
    expect(callsFor(foreignToken)).toBe(1)
    expect(callsFor(failingToken)).toBe(2)

    vi.setSystemTime(new Date('2026-12-18T10:10:01Z'))
    await call()
    expect(callsFor(receivingToken)).toBe(2)
    expect(callsFor(otherToken)).toBe(2)
    expect(callsFor(failingToken)).toBe(3)
  })

  it('a channel that shares the receiving channel token: its bot is thisBot only, not also an Evenfire bot (R1-L14)', async () => {
    const cluster = fakeSlackChannelCluster()
    const receivingToken = addSlackChannel(cluster, 'receiving', identity(WORKSPACE, 'U0THISBOT'))
    // `twin` holds the same bot token: one Slack app, the same bot user.
    cluster.addChannel('twin', slackSpec({ flag: true, secret: 'twin-credentials' }))
    cluster.addSlackSecret('twin-credentials', receivingToken)
    addSlackChannel(cluster, 'other', identity(WORKSPACE, 'U0OTHERBOT'))
    const db = membersDb([])
    const input = {
      receivingChannelRef: 'channels/receiving',
      providerWorkspaceId: WORKSPACE,
      senderIds: ['U0THISBOT', 'U0OTHERBOT', 'U0NOBODY'],
    }

    const result = await classifySlackContextSenders(input, { gateway: gatewayOf(cluster), db })

    expect(result).toEqual({
      ok: true,
      answer: {
        members: [],
        thisBot: 'U0THISBOT',
        // Witness: a distinct Evenfire bot of the same workspace is still listed.
        evenfireBots: ['U0OTHERBOT'],
        readableExternalBots: [],
      },
    })
    // Witness: the twin's Secret was read, so its bot entered the classification.
    expect(cluster.gateway.getSecret).toHaveBeenCalledWith('twin-credentials', 'channels')
    expect(cluster.gateway.getSecret).toHaveBeenCalledTimes(3)
  })

  it('cost per call: two channels whose auth.test waits 3000 ms end the call in about 3000 ms', async () => {
    vi.useFakeTimers()
    const cluster = fakeSlackChannelCluster()
    addSlackChannel(cluster, 'receiving', identity(WORKSPACE, 'U0THISBOT'))
    const slow = () =>
      new Promise<SlackAuthTestResult>(resolve =>
        setTimeout(() => resolve({ ok: false, providerError: 'timeout' }), 3000)
      )
    const slowA = addSlackChannel(cluster, 'slow-a', slow)
    const slowB = addSlackChannel(cluster, 'slow-b', slow)
    vi.spyOn(slackContextSendersLogger, 'warn').mockImplementation(() => undefined)
    let settled = false
    const pending = classifySlackContextSenders(
      {
        receivingChannelRef: 'channels/receiving',
        providerWorkspaceId: WORKSPACE,
        senderIds: ['U0THISBOT'],
      },
      { gateway: gatewayOf(cluster), db: membersDb([]) }
    ).then(result => {
      settled = true
      return result
    })

    await vi.advanceTimersByTimeAsync(2999)
    expect(settled).toBe(false)
    expect(callsFor(slowA)).toBe(1)
    expect(callsFor(slowB)).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(settled).toBe(true)
    expect(await pending).toEqual({
      ok: true,
      answer: { members: [], thisBot: 'U0THISBOT', evenfireBots: [], readableExternalBots: [] },
    })
  })

  it('failed channel: another channel is left out with one log line; the receiving channel refuses', async () => {
    const cluster = fakeSlackChannelCluster()
    addSlackChannel(cluster, 'receiving', identity(WORKSPACE, 'U0THISBOT'), {
      readableExternalBots: ['U0REJECTEDBOT'],
    })
    addSlackChannel(cluster, 'good', identity(WORKSPACE, 'U0GOODBOT'))
    addSlackChannel(cluster, 'no-token', 'noToken')
    addSlackChannel(cluster, 'rejected', failure('invalid_auth'))
    addSlackChannel(cluster, 'no-answer', identity(WORKSPACE, null))
    addSlackChannel(cluster, 'throws', async () => {
      throw new Error('socket hang up')
    })
    const warn = vi.spyOn(slackContextSendersLogger, 'warn').mockImplementation(() => undefined)
    const db = membersDb([])

    const result = await classifySlackContextSenders(
      {
        receivingChannelRef: 'channels/receiving',
        providerWorkspaceId: WORKSPACE,
        senderIds: ['U0GOODBOT', 'U0REJECTEDBOT', 'U0UNLISTED'],
      },
      { gateway: gatewayOf(cluster), db }
    )

    expect(result).toEqual({
      ok: true,
      answer: {
        members: [],
        thisBot: null,
        evenfireBots: ['U0GOODBOT'],
        readableExternalBots: ['U0REJECTEDBOT'],
      },
    })
    const lines = warn.mock.calls.map(([fields]) => fields as Record<string, unknown>)
    expect(lines).toHaveLength(4)
    expect(lines).toEqual(
      expect.arrayContaining([
        {
          event: 'slack_context_senders_channel_unavailable',
          channel: 'channels/no-token',
          providerError: 'slack_bot_token_missing',
        },
        {
          event: 'slack_context_senders_channel_unavailable',
          channel: 'channels/rejected',
          providerError: 'invalid_auth',
        },
        {
          event: 'slack_context_senders_channel_unavailable',
          channel: 'channels/no-answer',
          providerError: 'missing_user_id',
        },
        {
          event: 'slack_context_senders_channel_unavailable',
          channel: 'channels/throws',
          err: 'socket hang up',
        },
      ])
    )
    expect(db.query).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['no token', 'noToken' as const],
    ['rejected token', failure('invalid_auth')],
    ['no team id', identity(null, 'U0THISBOT')],
    [
      'thrown auth.test',
      async (): Promise<SlackAuthTestResult> => {
        throw new Error('socket hang up')
      },
    ],
  ])('failed channel: the receiving channel with %s refuses the call', async (_label, answer) => {
    const cluster = fakeSlackChannelCluster()
    addSlackChannel(cluster, 'receiving', answer)
    addSlackChannel(cluster, 'good', identity(WORKSPACE, 'U0GOODBOT'))
    const warn = vi.spyOn(slackContextSendersLogger, 'warn').mockImplementation(() => undefined)
    const db = membersDb(['U0GOODBOT'])

    const result = await classifySlackContextSenders(
      {
        receivingChannelRef: 'channels/receiving',
        providerWorkspaceId: WORKSPACE,
        senderIds: ['U0GOODBOT'],
      },
      { gateway: gatewayOf(cluster), db }
    )

    expect(result).toEqual({ ok: false, status: 502, error: 'receiving_channel_unavailable' })
    expect(cluster.gateway.listResource).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'slack_context_senders_receiving_channel_unavailable',
        channel: 'channels/receiving',
      }),
      expect.any(String)
    )
    expect(db.query).not.toHaveBeenCalled()
  })

  it('failed channel: a receiving channel absent from the list refuses the call', async () => {
    const cluster = fakeSlackChannelCluster()
    addSlackChannel(cluster, 'good', identity(WORKSPACE, 'U0GOODBOT'))
    const warn = vi.spyOn(slackContextSendersLogger, 'warn').mockImplementation(() => undefined)
    const db = membersDb(['U0GOODBOT'])

    const result = await classifySlackContextSenders(
      {
        receivingChannelRef: 'channels/receiving',
        providerWorkspaceId: WORKSPACE,
        senderIds: ['U0GOODBOT'],
      },
      { gateway: gatewayOf(cluster), db }
    )

    expect(result).toEqual({ ok: false, status: 502, error: 'receiving_channel_unavailable' })
    expect(cluster.gateway.listResource).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(db.query).not.toHaveBeenCalled()
  })

  it('team mismatch: a receiving bot of another workspace refuses the call', async () => {
    const cluster = fakeSlackChannelCluster()
    addSlackChannel(cluster, 'receiving', identity(OTHER_WORKSPACE, 'U0THISBOT'))
    const db = membersDb(['U0THISBOT'])

    const result = await classifySlackContextSenders(
      {
        receivingChannelRef: 'channels/receiving',
        providerWorkspaceId: WORKSPACE,
        senderIds: ['U0THISBOT'],
      },
      { gateway: gatewayOf(cluster), db }
    )

    expect(result).toEqual({ ok: false, status: 409, error: 'slack_workspace_mismatch' })
    expect(authTest).toHaveBeenCalledTimes(1)
    expect(db.query).not.toHaveBeenCalled()
  })

  it('concurrent cold cache: two calls that miss together each call auth.test and answer alike', async () => {
    const cluster = fakeSlackChannelCluster()
    let release: () => void = () => undefined
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const receivingToken = addSlackChannel(cluster, 'receiving', async () => {
      await gate
      return { ok: true, teamId: WORKSPACE, userId: 'U0THISBOT', scopes: null }
    })
    const failingToken = addSlackChannel(cluster, 'failing', async () => {
      await gate
      return { ok: false, providerError: 'http_503' }
    })
    vi.spyOn(slackContextSendersLogger, 'warn').mockImplementation(() => undefined)
    const input = {
      receivingChannelRef: 'channels/receiving',
      providerWorkspaceId: WORKSPACE,
      senderIds: ['U0THISBOT'],
    }
    const deps = { gateway: gatewayOf(cluster), db: membersDb([]) }

    const first = classifySlackContextSenders(input, deps)
    const second = classifySlackContextSenders(input, deps)
    await vi.waitFor(() => expect(callsFor(receivingToken)).toBe(2))
    release()
    const [a, b] = await Promise.all([first, second])

    expect(callsFor(receivingToken)).toBe(2)
    expect(a).toEqual(b)
    expect(a).toEqual({
      ok: true,
      answer: { members: [], thisBot: 'U0THISBOT', evenfireBots: [], readableExternalBots: [] },
    })
    expect(callsFor(failingToken)).toBe(2)

    await classifySlackContextSenders(input, deps)
    expect(callsFor(receivingToken)).toBe(2)
    expect(callsFor(failingToken)).toBe(3)
  })
})
