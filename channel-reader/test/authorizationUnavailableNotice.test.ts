import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { noSlackNames } from '../src/__tests__/fixtures/noSlackNames'
import {
  AUTHORIZATION_UNAVAILABLE_NOTICE,
  AUTHORIZATION_UNAVAILABLE_NOTICE_GLOBAL_CAP,
  ChannelReader,
  type ChannelReaderOptions,
} from '../src/main'
import { RPCClient } from '../src/rpcClient'
import type { ChannelAdapter, Message, ProviderIdentity } from '../src/types'

const mockCfg = vi.hoisted(() => ({
  devMode: true,
  hostRef: 'test-host',
  mcpHostUrl: 'http://mcp-host.test',
  namespace: '',
  pollIntervalSeconds: 1,
  devChannelConfig: undefined,
  profileUiUrl: undefined as string | undefined,
}))

vi.mock('../src/config', () => ({
  get config() {
    return mockCfg
  },
}))

// The run of every created task ends at once (see the helper).
vi.mock('../src/progressClient', async () => ({
  createProgressStream: (await import('../src/testSupport/endedProgressStream'))
    .createEndedProgressStream,
}))

type Medium = 'slack' | 'teams' | 'telegram'
type Authorization = { authorized: boolean; reason?: 'unresolved' | 'error' }

const MEDIA: Medium[] = ['slack', 'teams', 'telegram']
const UNDECIDED: Authorization = { authorized: false, reason: 'error' }
const UNRESOLVED: Authorization = { authorized: false, reason: 'unresolved' }
const AUTHORIZED: Authorization = { authorized: true }
/** The notice TTL: one notice per key per minute. */
const ONE_MINUTE_MS = 60 * 1000
const FINAL_ANSWER = 'done'
const UNRESOLVED_SLACK_COPY_START = "I can't accept messages from this Slack account."

let warn: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function warnLines(): string[] {
  return warn.mock.calls.map(call => String(call[0]))
}

/** A synthetic bearer value, built at runtime, that a refused notice carries. */
const NOTICE_REFUSAL_TOKEN = ['fixture', 'notice', 'refusal', 'token'].join('-')

/** The parsed `provider_authorization_undecided` lines, in order. */
function undecidedLines(): Array<Record<string, unknown>> {
  return warnLines()
    .filter(line => line.includes('provider_authorization_undecided'))
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

function outcomes(): unknown[] {
  return undecidedLines().map(line => line.notice)
}

function ignoringLines(): string[] {
  return warnLines().filter(line => line.includes('Ignoring unauthorized'))
}

interface BuildReaderOptions {
  medium?: Medium
  /** The answers of authorizeProviderMessage, in order; the last one repeats. */
  authorizations?: Authorization[]
  withAdapter?: boolean
  /** The adapter refuses the notice; every other post works. */
  noticeThrows?: boolean
}

/**
 * A ChannelReader with one stub adapter and a stub rpcClient whose
 * authorizations are scripted. Same shape as test/unresolvedSenderNotice.test.ts.
 */
function buildReader(options: BuildReaderOptions = {}) {
  const medium = options.medium ?? 'slack'
  const authorizations = options.authorizations ?? [UNDECIDED]

  const refuseNotice = (content: string): void => {
    if (options.noticeThrows && content === AUTHORIZATION_UNAVAILABLE_NOTICE) {
      throw new Error(`send refused (authorization: Bearer ${NOTICE_REFUSAL_TOKEN})`)
    }
  }
  const sendEphemeral = vi.fn(async (_channelId: string, _userId: string, content: string) => {
    refuseNotice(content)
  })
  const sendMessage = vi.fn(async (_channelId: string, content: string, _replyTo?: string) => {
    refuseNotice(content)
    return 'status-message-1'
  })
  /** The final answer replaces the status message. */
  const editMessage = vi.fn(
    async (_channelId: string, _messageId: string, _content: string) => undefined
  )
  const adapter: ChannelAdapter = {
    channelType: medium,
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    lookUpNames: medium === 'slack' ? noSlackNames : undefined,
    fetchMessages: vi.fn(async () => []),
    sendMessage,
    editMessage,
    sendEphemeral,
  }

  let authorizeCalls = 0
  const authorizeProviderMessage = vi.fn(async () => {
    const answer = authorizations[Math.min(authorizeCalls, authorizations.length - 1)]!
    authorizeCalls += 1
    return answer
  })
  /** The create call to mcp-host, with its answer to an async create. */
  const create = vi.fn(async (_message: Message) => ({
    success: true,
    taskId: 'task-fixture-1',
    status: 'pending' as const,
  }))
  const rpcClient = {
    healthCheck: vi.fn(async () => true),
    sendMessage: create,
    getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
    getTaskResult: vi.fn(async () => ({
      success: true,
      status: 'completed' as const,
      response: FINAL_ANSWER,
    })),
    sendApproval: vi.fn(),
    sendDenial: vi.fn(),
    sendWorkflowApprovalDecision: vi.fn(),
    getCronResults: vi.fn(async () => []),
    acknowledgeCronResult: vi.fn(),
    authorizeProviderMessage,
  }

  const reader = new ChannelReader({
    rpcClient: rpcClient as unknown as NonNullable<ChannelReaderOptions['rpcClient']>,
    adapters: options.withAdapter === false ? new Map() : new Map([[medium, adapter]]),
    sleep: async () => undefined,
  })

  let eventSeq = 0
  const buildMessage = (channelId = 'C1', userId = 'U1'): Message => {
    eventSeq += 1
    return {
      channelType: medium,
      channelId,
      sender: userId,
      content: 'hello',
      timestamp: new Date(),
      messageId: `msg-${eventSeq}`,
      providerIdentity: {
        medium,
        providerUserId: userId,
        // Every real Telegram message carries no workspace id.
        providerWorkspaceId: medium === 'telegram' ? null : 'T1',
        providerChannelId: channelId,
        // Unique per message: a repeated id is dropped before authorization,
        // which would make every "sent only once" assertion pass with no limiter.
        providerEventId: `evt-${eventSeq}`,
      },
    }
  }

  /** Every text the adapter was asked to send, by the path the medium uses. */
  const texts = (): string[] =>
    medium === 'slack'
      ? sendEphemeral.mock.calls.map(call => call[2])
      : sendMessage.mock.calls.map(call => call[1])

  return {
    reader,
    buildMessage,
    deliver: async (channelId?: string, userId?: string): Promise<void> =>
      reader.handleMessages([buildMessage(channelId, userId)]),
    runSweep: (): void =>
      (reader as unknown as { cleanupStaleApprovals(): void }).cleanupStaleApprovals(),
    texts,
    sendEphemeral,
    sendMessage,
    editMessage,
    authorizeProviderMessage,
    create,
  }
}

describe('authorization-unavailable notice', () => {
  it('pins the copy, which states no account, link or product', () => {
    expect(AUTHORIZATION_UNAVAILABLE_NOTICE).toBe(
      'Messages and button clicks sent here are not reaching the assistant right now. ' +
        'Wait a minute, then try again. If this keeps happening, contact your administrator.'
    )
  })

  // T1
  it.each(MEDIA)(
    'sends one notice and no create when the authorization is undecided (%s)',
    async medium => {
      const h = buildReader({ medium })

      await h.reader.handleMessages([
        { ...h.buildMessage('C1', 'U1'), messageId: 'leaf-activity', threadId: 'root-activity' },
      ])

      // Liveness witness for "no create": the message reached authorization.
      expect(h.authorizeProviderMessage).toHaveBeenCalledTimes(1)
      expect(h.texts()).toHaveLength(1)
      if (medium === 'slack') {
        expect(h.sendEphemeral.mock.calls).toEqual([['C1', 'U1', AUTHORIZATION_UNAVAILABLE_NOTICE]])
        expect(h.sendMessage).not.toHaveBeenCalled()
      } else {
        expect(h.sendMessage.mock.calls).toEqual([
          medium === 'teams'
            ? ['C1', AUTHORIZATION_UNAVAILABLE_NOTICE, 'root-activity']
            : ['C1', AUTHORIZATION_UNAVAILABLE_NOTICE],
        ])
        expect(h.sendEphemeral).not.toHaveBeenCalled()
      }
      expect(h.create).not.toHaveBeenCalled()
      expect(undecidedLines()).toEqual([
        {
          level: 'warn',
          msg: 'provider_authorization_undecided',
          channelType: medium,
          channelId: 'C1',
          sender: 'U1',
          notice: 'attempted',
        },
      ])
    }
  )

  // T2
  it.each(MEDIA)('sends at most one notice per key per minute (%s)', async medium => {
    vi.useFakeTimers()
    const h = buildReader({ medium })

    await h.deliver()
    await vi.advanceTimersByTimeAsync(ONE_MINUTE_MS - 1)
    await h.deliver()
    // Witness: the second message was refused too, and the limiter held its notice.
    expect(h.authorizeProviderMessage).toHaveBeenCalledTimes(2)
    expect(outcomes()).toEqual(['attempted', 'suppressed_recent'])
    expect(h.texts()).toHaveLength(1)

    // Past the minute, with no cleanup run: the old record no longer suppresses.
    await vi.advanceTimersByTimeAsync(2)
    await h.deliver()
    expect(outcomes()).toEqual(['attempted', 'suppressed_recent', 'attempted'])
    expect(h.texts()).toEqual([AUTHORIZATION_UNAVAILABLE_NOTICE, AUTHORIZATION_UNAVAILABLE_NOTICE])
  })

  // T3: the Slack notice is ephemeral, so each sender gets one. Teams and
  // Telegram post it where others can read it, so senders in one conversation
  // share one post per minute.
  it.each([
    ['slack', 2, ['attempted', 'attempted']],
    ['teams', 1, ['attempted', 'suppressed_recent']],
    ['telegram', 1, ['attempted', 'suppressed_recent']],
  ] as const)(
    'two senders in one conversation inside a minute (%s: %i notices)',
    async (medium, notices, expectedOutcomes) => {
      vi.useFakeTimers()
      const h = buildReader({ medium })

      await h.deliver('C1', 'U1')
      await h.deliver('C1', 'U2')

      expect(h.authorizeProviderMessage).toHaveBeenCalledTimes(2)
      expect(h.texts()).toHaveLength(notices)
      expect(outcomes()).toEqual(expectedOutcomes)
      if (medium === 'slack') {
        expect(h.sendEphemeral.mock.calls.map(call => call[1])).toEqual(['U1', 'U2'])
      }
    }
  )

  // T4, on Slack: there both notices have the same key shape, so a shared map
  // would let the first notice suppress the second.
  it.each([
    ['undecided, then unresolved', [UNDECIDED, UNRESOLVED]],
    ['unresolved, then undecided', [UNRESOLVED, UNDECIDED]],
  ])('does not share its limiter with the unresolved-sender notice (%s)', async (_name, order) => {
    vi.useFakeTimers()
    const h = buildReader({ authorizations: order })

    await h.deliver('C1', 'U1')
    await h.deliver('C1', 'U1')

    const expected = order.map(answer =>
      answer === UNDECIDED
        ? AUTHORIZATION_UNAVAILABLE_NOTICE
        : expect.stringContaining(UNRESOLVED_SLACK_COPY_START)
    )
    expect(h.texts()).toEqual(expected)
  })

  // T5
  it('stops at the cap on live records', async () => {
    vi.useFakeTimers()
    const h = buildReader()
    // The loops below follow the constant, so only this line pins its value.
    expect(AUTHORIZATION_UNAVAILABLE_NOTICE_GLOBAL_CAP).toBe(50)

    for (let i = 0; i < AUTHORIZATION_UNAVAILABLE_NOTICE_GLOBAL_CAP; i += 1) {
      await h.deliver('C1', `U${i}`)
    }
    expect(h.texts()).toHaveLength(AUTHORIZATION_UNAVAILABLE_NOTICE_GLOBAL_CAP)

    await h.deliver('C1', 'U-over-the-cap')
    expect(h.authorizeProviderMessage).toHaveBeenCalledTimes(
      AUTHORIZATION_UNAVAILABLE_NOTICE_GLOBAL_CAP + 1
    )
    expect(outcomes().at(-1)).toBe('suppressed_cap')
    expect(h.texts()).toHaveLength(AUTHORIZATION_UNAVAILABLE_NOTICE_GLOBAL_CAP)
  })

  // T10
  it('frees the cap when the cleanup removes expired records', async () => {
    vi.useFakeTimers()
    const h = buildReader()
    for (let i = 0; i < AUTHORIZATION_UNAVAILABLE_NOTICE_GLOBAL_CAP; i += 1) {
      await h.deliver('C1', `U${i}`)
    }
    await vi.advanceTimersByTimeAsync(ONE_MINUTE_MS + 1)

    // Witness: until the cleanup runs, the expired records still hold the cap.
    await h.deliver('C1', 'U-over-the-cap')
    expect(outcomes().at(-1)).toBe('suppressed_cap')
    expect(h.texts()).toHaveLength(AUTHORIZATION_UNAVAILABLE_NOTICE_GLOBAL_CAP)

    h.runSweep()
    await h.deliver('C1', 'U-over-the-cap')
    expect(outcomes().at(-1)).toBe('attempted')
    expect(h.texts()).toHaveLength(AUTHORIZATION_UNAVAILABLE_NOTICE_GLOBAL_CAP + 1)
  })

  // T6, first half
  it.each(MEDIA)('continues with the batch when there is no adapter (%s)', async medium => {
    const h = buildReader({
      medium,
      withAdapter: false,
      authorizations: [UNDECIDED, AUTHORIZED],
    })
    const next = h.buildMessage('C2', 'U2')

    await expect(
      h.reader.handleMessages([h.buildMessage('C1', 'U1'), next])
    ).resolves.toBeUndefined()

    expect(outcomes()).toEqual(['no_adapter'])
    // Witness: the batch reached the second message and authorized it. Its
    // channel has no adapter to answer with, so it is skipped with a log line
    // and no task is created.
    expect(h.authorizeProviderMessage).toHaveBeenCalledTimes(2)
    const skipped = warnLines().filter(line => line.includes('provider_event_skipped_no_adapter'))
    expect(skipped).toHaveLength(1)
    expect(skipped[0]).toContain(next.providerIdentity!.providerEventId!)
    expect(h.create).not.toHaveBeenCalled()
  })

  // T6, second half.
  it.each(MEDIA)(
    'continues with the batch when the adapter refuses the notice (%s)',
    async medium => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const h = buildReader({
        medium,
        noticeThrows: true,
        authorizations: [UNDECIDED, AUTHORIZED],
      })
      const next = h.buildMessage('C2', 'U2')

      await expect(
        h.reader.handleMessages([h.buildMessage('C1', 'U1'), next])
      ).resolves.toBeUndefined()

      expect(outcomes()).toEqual(['send_failed'])
      // T-LOG-1 (F09 (b), SEC-P2): one structured line, with the token redacted.
      const failed = warnLines().filter(line => line.includes('sender_notice_failed'))
      expect(failed).toHaveLength(1)
      expect(JSON.parse(failed[0]!)).toMatchObject({
        level: 'warn',
        msg: 'sender_notice_failed',
        noticeName: 'authorization-unavailable',
        userId: 'U1',
        channelId: 'C1',
      })
      expect(failed[0]).toContain('send refused')
      for (const line of warnLines()) expect(line).not.toContain(NOTICE_REFUSAL_TOKEN)
      // Witness: the catch ran and the batch went on to the next message.
      expect(h.create.mock.calls.map(call => call[0].messageId)).toEqual([next.messageId])
    }
  )

  // T7: docs/how-to/connect-slack.md tells operators that "Ignoring unauthorized"
  // means the conversation is not confirmed, so the line must not appear when
  // nothing was decided.
  it('logs an undecided authorization as undecided, not as unauthorized', async () => {
    const h = buildReader({ authorizations: [UNDECIDED] })
    await h.deliver('C1', 'U1')
    expect(undecidedLines()).toHaveLength(1)
    expect(ignoringLines()).toEqual([])
  })

  it('logs an unresolved sender as unauthorized, not as undecided', async () => {
    const h = buildReader({ authorizations: [UNRESOLVED] })
    await h.deliver('C1', 'U1')
    expect(ignoringLines()).toEqual(['[Main] Ignoring unauthorized slack message from U1 in C1'])
    expect(undecidedLines()).toEqual([])
  })

  // T8 pins behaviour that did not change: this test also passes without the
  // notice. It calls handleMessages directly because the Slack hand-off answers a
  // repeat from its accept mark, before the message is queued.
  it.each(MEDIA)(
    'writes no dedupe mark, so the same event is authorized again and processed (%s)',
    async medium => {
      const h = buildReader({ medium, authorizations: [UNDECIDED, AUTHORIZED] })
      const message = h.buildMessage('C1', 'U1')

      await h.reader.handleMessages([message])
      expect(h.authorizeProviderMessage).toHaveBeenCalledTimes(1)
      expect(h.create).not.toHaveBeenCalled()

      await h.reader.handleMessages([message])
      expect(h.authorizeProviderMessage).toHaveBeenCalledTimes(2)
      expect(h.create).toHaveBeenCalledTimes(1)
      // Processed to the end: the final answer is posted, once.
      await vi.waitFor(() => expect(h.editMessage).toHaveBeenCalledTimes(1))
      expect(h.editMessage.mock.calls[0]?.[2]).toBe(FINAL_ANSWER)
    }
  )
})

// T9: each way an answered authorize call decides nothing leaves one line with
// the status. A call that throws logs provider_authorization_failed instead.
describe('authorizeProviderMessage logs an answer that decides nothing', () => {
  const identity: ProviderIdentity = {
    medium: 'slack',
    providerUserId: 'U1',
    providerWorkspaceId: 'T1',
    providerChannelId: 'C1',
  }

  async function authorizeWith(status: number, body: unknown) {
    const fetch = vi.fn(async () => new Response(JSON.stringify(body), { status }))
    vi.stubGlobal('fetch', fetch)
    const result = await new RPCClient('http://mcp-host.test').authorizeProviderMessage(identity)
    expect(fetch).toHaveBeenCalledTimes(1)
    return result
  }

  function authorizationLines(): unknown[] {
    return warnLines()
      .filter(line => line.includes('provider_authorization_'))
      .map(line => JSON.parse(line))
  }

  it.each([
    ['a 503', 503, { error: 'unavailable' }, 'provider_authorization_not_ok'],
    ['a 200 with no known field', 200, {}, 'provider_authorization_body_undecided'],
    ['a 200 whose body is not an object', 200, null, 'provider_authorization_body_undecided'],
    [
      "mcp-host's own error reason",
      200,
      { authorized: false, reason: 'error' },
      'provider_authorization_body_undecided',
    ],
  ])('%s', async (_name, status, body, msg) => {
    expect(await authorizeWith(status, body)).toEqual({ authorized: false, reason: 'error' })
    expect(authorizationLines()).toEqual([{ level: 'warn', msg, medium: 'slack', status }])
  })

  it.each([
    ['authorized', { authorized: true }],
    ['unresolved', { authorized: false, reason: 'unresolved' }],
  ])('logs nothing for a decision (%s)', async (_name, body) => {
    expect(await authorizeWith(200, body)).toEqual(body)
    expect(authorizationLines()).toEqual([])
  })
})
