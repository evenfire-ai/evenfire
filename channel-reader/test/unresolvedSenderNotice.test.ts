import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AUTHORIZATION_UNAVAILABLE_NOTICE,
  ChannelReader,
  type ChannelReaderOptions,
  UNRESOLVED_NOTICE_GLOBAL_CAP,
} from '../src/main'
import { RPCClient } from '../src/rpcClient'
import type { ChannelAdapter, Message } from '../src/types'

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

describe('authorizeProviderMessage response shape', () => {
  const identity = {
    medium: 'slack' as const,
    providerUserId: 'U1',
    providerWorkspaceId: 'T1',
    providerChannelId: 'C1',
  }

  it('returns the reason from the body when unauthorized', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ authorized: false, reason: 'unresolved' })))
    )
    const client = new RPCClient('http://mcp-host.test')
    expect(await client.authorizeProviderMessage(identity as never)).toEqual({
      authorized: false,
      reason: 'unresolved',
    })
  })

  // The body is deliberately a WELL-FORMED unresolved payload. An unparseable
  // body would exercise the catch path instead, which returns the same shape, so
  // the assertion would hold with the `!response.ok` guard deleted. Only a
  // parseable `reason: 'unresolved'` on a non-2xx proves the status is what
  // suppresses the reason.
  it('returns reason error when the response is not ok, so callers allow retries', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ authorized: false, reason: 'unresolved' }), { status: 503 })
      )
    )
    const client = new RPCClient('http://mcp-host.test')
    expect(await client.authorizeProviderMessage(identity as never)).toEqual({
      authorized: false,
      reason: 'error',
    })
  })

  it('returns reason error when the request throws', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('network down')
      })
    )
    const client = new RPCClient('http://mcp-host.test')
    expect(await client.authorizeProviderMessage(identity as never)).toEqual({
      authorized: false,
      reason: 'error',
    })
  })

  it('returns reason error when an older mcp-host returns only authorized false', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ authorized: false })))
    )
    const client = new RPCClient('http://mcp-host.test')
    expect(await client.authorizeProviderMessage(identity as never)).toEqual({
      authorized: false,
      reason: 'error',
    })
  })

  it('maps an unrecognized reason value to error instead of passing it through', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ authorized: false, reason: 'banana' })))
    )
    const client = new RPCClient('http://mcp-host.test')
    const result = await client.authorizeProviderMessage(identity as never)
    expect(result).toEqual({ authorized: false, reason: 'error' })
  })

  // The bodies are the ones mcp-host answers with, byte for byte.
  it.each([
    [
      '{"authorized":false,"reason":"unresolved","noticeReason":"no_match"}',
      { authorized: false, reason: 'unresolved', noticeReason: 'no_match' },
    ],
    [
      '{"authorized":false,"reason":"unresolved","noticeReason":"missing_channel_grant"}',
      { authorized: false, reason: 'unresolved', noticeReason: 'missing_channel_grant' },
    ],
    ['{"authorized":false,"reason":"error"}', { authorized: false, reason: 'error' }],
  ])('returns what the mcp-host body %s says', async (body, expected) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body))
    )
    const client = new RPCClient('http://mcp-host.test')
    expect(await client.authorizeProviderMessage(identity as never)).toEqual(expected)
  })

  it('leaves out a noticeReason it does not know and keeps the sender unresolved', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('{"authorized":false,"reason":"unresolved","noticeReason":"banana"}')
      )
    )
    const client = new RPCClient('http://mcp-host.test')
    expect(await client.authorizeProviderMessage(identity as never)).toEqual({
      authorized: false,
      reason: 'unresolved',
    })
  })
})

interface BuildReaderOptions {
  /** Omit the key entirely for the default; pass `undefined` for "no reason at all". */
  reason?: 'unresolved' | 'error'
  medium?: 'slack' | 'telegram' | 'teams' | 'email'
  ephemeralThrows?: boolean
  sendMessageThrows?: boolean
  profileUiUrl?: string
}

/**
 * Build a ChannelReader wired to a single stub adapter and a stub rpcClient that
 * always refuses authorization, plus the seams the notice tests need:
 * `deliver` pushes one message through `handleMessages`, and `runSweep` invokes
 * the periodic cleanup that `pollCycle` runs.
 */
function buildReader(options: BuildReaderOptions = {}) {
  const medium = options.medium ?? 'slack'
  const ephemeralThrows = options.ephemeralThrows ?? false
  const sendMessageThrows = options.sendMessageThrows ?? false
  // `{ reason: undefined }` has to survive as "no reason", so the default is
  // applied only when the caller omits the key. A `?? 'unresolved'` default
  // would silently turn the absent-reason case into the unresolved case.
  const reason: 'unresolved' | 'error' | undefined =
    'reason' in options ? options.reason : 'unresolved'
  // Reset on every call (not just when passed) so state never leaks between
  // tests that share this hoisted mock config.
  mockCfg.profileUiUrl = options.profileUiUrl

  const sendEphemeral = vi.fn(async (_channelId: string, _userId: string, _content: string) => {
    if (ephemeralThrows) throw new Error('user_not_in_channel')
  })
  const sendMessage = vi.fn(async () => {
    if (sendMessageThrows) throw new Error('telegram_send_failed')
  })

  const adapter: ChannelAdapter = {
    channelType: medium,
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    fetchMessages: vi.fn(async () => []),
    sendMessage,
    editMessage: vi.fn(async () => undefined),
    sendEphemeral,
  }

  const authorizeProviderMessage = vi.fn(async () =>
    reason === undefined ? { authorized: false } : { authorized: false, reason }
  )

  const rpcClient = {
    healthCheck: vi.fn(async () => true),
    sendMessage: vi.fn(async () => ({
      success: true,
      status: 'pending' as const,
      taskId: 'task-1',
    })),
    getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
    getTaskResult: vi.fn(),
    sendApproval: vi.fn(),
    sendDenial: vi.fn(),
    sendWorkflowApprovalDecision: vi.fn(),
    getCronResults: vi.fn(async () => []),
    acknowledgeCronResult: vi.fn(),
    authorizeProviderMessage,
  }

  const reader = new ChannelReader({
    rpcClient: rpcClient as unknown as NonNullable<ChannelReaderOptions['rpcClient']>,
    adapters: new Map([[medium, adapter]]),
    sleep: async () => undefined,
  })

  let eventSeq = 0
  /**
   * `providerChannelId` defaults to `channelId` because that is what Slack does
   * today; the tests that pin WHICH id scopes the limiter pass a different value.
   */
  const buildMessage = (
    channelId: string,
    userId: string,
    workspaceId = 'T1',
    providerChannelId = channelId
  ): Message => {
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
        providerWorkspaceId: workspaceId,
        providerChannelId,
        // Unique per delivery on purpose. A repeated providerEventId is dropped by
        // the provider-event dedupe *before* authorization runs, which would make
        // every "sent only once" assertion below pass with no rate limiter at all.
        providerEventId: `evt-${eventSeq}`,
      },
    }
  }

  // Deliberately NOT wrapped in `.catch()`: deliverSenderNotice has to
  // contain a throwing adapter itself, so an escaped throw must surface here as a
  // rejected promise rather than being absorbed by the harness.
  const deliver = async (
    channelId = 'C1',
    userId = 'U1',
    workspaceId = 'T1',
    providerChannelId = channelId
  ): Promise<void> =>
    reader.handleMessages([buildMessage(channelId, userId, workspaceId, providerChannelId)])

  const deliverBatch = async (messages: Message[]): Promise<void> => reader.handleMessages(messages)

  const runSweep = (): void => {
    ;(reader as unknown as { cleanupStaleApprovals(): void }).cleanupStaleApprovals()
  }

  return {
    buildMessage,
    deliver,
    deliverBatch,
    runSweep,
    sendEphemeral,
    sendMessage,
    adapter,
    authorizeProviderMessage,
  }
}

describe('unresolved sender notice', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('sends once, and not again for the same user and channel within 24h', async () => {
    vi.useFakeTimers()
    const { deliver, sendEphemeral } = buildReader()
    await deliver('C1', 'U1')
    await deliver('C1', 'U1')
    expect(sendEphemeral).toHaveBeenCalledTimes(1)
  })

  it('posts into the conversation the message came from, addressed to its sender', async () => {
    const { deliver, sendEphemeral } = buildReader()
    await deliver('C1', 'U1')
    // Argument order is load-bearing: sendEphemeral(channelId, userId, content).
    // Swapped, Slack rejects every post and the sender never learns why the
    // agent is silent, which is the exact failure this feature exists to remove.
    expect(sendEphemeral).toHaveBeenCalledWith('C1', 'U1', expect.any(String))
  })

  it('sends again after the TTL expires and the sweep runs', async () => {
    vi.useFakeTimers()
    const { deliver, sendEphemeral, runSweep } = buildReader()
    await deliver('C1', 'U1')
    await vi.advanceTimersByTimeAsync(23 * 60 * 60 * 1000)
    runSweep()
    await deliver('C1', 'U1')
    expect(sendEphemeral).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000)
    runSweep()
    await deliver('C1', 'U1')
    expect(sendEphemeral).toHaveBeenCalledTimes(2)
  })

  it('treats a second channel as its own conversation', async () => {
    vi.useFakeTimers()
    const { deliver, sendEphemeral } = buildReader()
    await deliver('C1', 'U1')
    await deliver('C2', 'U1')
    expect(sendEphemeral).toHaveBeenCalledTimes(2)
  })

  it('treats a second user in the same channel as its own recipient', async () => {
    vi.useFakeTimers()
    const { deliver, sendEphemeral } = buildReader()
    await deliver('C1', 'U1')
    await deliver('C1', 'U2')
    expect(sendEphemeral).toHaveBeenCalledTimes(2)
  })

  // The two ids are identical for Slack today, so these two tests hold the limiter
  // to the PROVIDER id from both directions: a differing transport channelId must
  // not split the key, and a differing providerChannelId must.
  it('scopes the limiter by the provider channel id, not the transport channel id', async () => {
    vi.useFakeTimers()
    const { deliver, sendEphemeral } = buildReader()
    await deliver('C-transport', 'U1', 'T1', 'C1')
    await deliver('C-transport', 'U1', 'T1', 'C2')
    expect(sendEphemeral).toHaveBeenCalledTimes(2)
  })

  it('does not re-notify when only the transport channel id changes', async () => {
    vi.useFakeTimers()
    const { deliver, sendEphemeral } = buildReader()
    await deliver('C-transport-a', 'U1', 'T1', 'C1')
    await deliver('C-transport-b', 'U1', 'T1', 'C1')
    expect(sendEphemeral).toHaveBeenCalledTimes(1)
  })

  it('treats the same user and channel in a second workspace as its own conversation', async () => {
    vi.useFakeTimers()
    const { deliver, sendEphemeral } = buildReader()
    await deliver('C1', 'U1')
    await deliver('C1', 'U1', 'T2')
    expect(sendEphemeral).toHaveBeenCalledTimes(2)
  })

  it('records the key even when sendEphemeral throws, so the next message makes no second call', async () => {
    vi.useFakeTimers()
    const { deliver, sendEphemeral } = buildReader({ ephemeralThrows: true })
    // Nothing catches for us: an uncontained throw rejects this and fails the test.
    await expect(deliver('C1', 'U1')).resolves.toBeUndefined()
    await deliver('C1', 'U1')
    expect(sendEphemeral).toHaveBeenCalledTimes(1)
  })

  // The notice is best-effort; the batch is not. SlackAdapter.sendEphemeral rejects
  // when Slack refuses the notice, and this runs inside the per-message loop in
  // handleMessages.
  it('keeps processing the rest of the batch when sendEphemeral throws', async () => {
    const { buildMessage, deliverBatch, sendEphemeral, authorizeProviderMessage } = buildReader({
      ephemeralThrows: true,
    })
    await expect(
      deliverBatch([buildMessage('C1', 'U1'), buildMessage('C2', 'U2')])
    ).resolves.toBeUndefined()
    // Both messages reached authorization, and both got their own notice attempt:
    // a throw escaping the first would have aborted the loop at one apiece.
    expect(authorizeProviderMessage).toHaveBeenCalledTimes(2)
    expect(sendEphemeral).toHaveBeenCalledTimes(2)
  })

  it('sends the authorization-unavailable text, never the unresolved one, on reason error', async () => {
    const { deliver, sendEphemeral, authorizeProviderMessage } = buildReader({ reason: 'error' })
    await deliver('C1', 'U1')
    // The message reached authorization, so the notice is the reason's doing.
    expect(authorizeProviderMessage).toHaveBeenCalledTimes(1)
    expect(sendEphemeral.mock.calls).toEqual([['C1', 'U1', AUTHORIZATION_UNAVAILABLE_NOTICE]])
  })

  it('sends the authorization-unavailable text, never the unresolved one, when the reason is absent', async () => {
    const { deliver, sendEphemeral, authorizeProviderMessage } = buildReader({ reason: undefined })
    await deliver('C1', 'U1')
    // The message reached authorization, so the notice is the reason's doing.
    expect(authorizeProviderMessage).toHaveBeenCalledTimes(1)
    expect(sendEphemeral.mock.calls).toEqual([['C1', 'U1', AUTHORIZATION_UNAVAILABLE_NOTICE]])
  })

  it('never sends for email, the one medium the guard excludes', async () => {
    // Slack, Teams, and Telegram all send now (Telegram via sendMessage, asserted
    // below), so this can no longer be phrased as "non-Slack" -- email is the
    // only medium senderNoticeTarget's top guard still drops.
    const { authorizeProviderMessage, deliver, sendEphemeral, sendMessage } = buildReader({
      medium: 'email',
    })
    await deliver('C1', 'U1')
    // Witness: the message was refused, so the notice guard ran. A real email
    // message carries no providerIdentity and is never authorized; this fixture
    // gives it one to reach the guard.
    expect(authorizeProviderMessage).toHaveBeenCalledTimes(1)
    expect(sendEphemeral).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
  })
})

describe('unresolved sender notice on Teams', () => {
  it('threads the notice under the conversation ROOT, not the activity that triggered it', async () => {
    const { buildMessage, deliverBatch, sendMessage } = buildReader({
      medium: 'teams',
      profileUiUrl: 'https://profile.test',
    })

    // Root and leaf deliberately differ. A Teams channel message carries the
    // root activity id as threadId (providerReplyToMessageId) and the activity
    // that just arrived as messageId; a truthiness assertion passes for either,
    // which is why the previous version of this test could not fail.
    await deliverBatch([
      { ...buildMessage('C1', 'U1'), messageId: 'leaf-activity', threadId: 'root-activity' },
    ])

    expect(sendMessage).toHaveBeenCalledTimes(1)
    const [channelId, content, replyToMessageId] = sendMessage.mock.calls[0]
    expect(channelId).toBe('C1')
    expect(content).toContain('https://profile.test')
    // Threading is the whole mitigation for Teams having no ephemeral concept:
    // a reply against the leaf does not attach to the conversation, and a
    // top-level post announces the notice to the entire channel.
    expect(replyToMessageId).toBe('root-activity')
  })

  it('falls back to the message id in a direct chat, which has no separate root', async () => {
    const { buildMessage, deliverBatch, sendMessage } = buildReader({ medium: 'teams' })

    await deliverBatch([{ ...buildMessage('C1', 'U1'), messageId: 'leaf-activity' }])

    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(sendMessage.mock.calls[0][2]).toBe('leaf-activity')
  })

  it('sends the Teams notice at most once per user per conversation', async () => {
    const { deliver, sendMessage } = buildReader({ medium: 'teams' })

    await deliver()
    await deliver()

    expect(sendMessage).toHaveBeenCalledTimes(1)
  })

  it('delivers the Teams notice via sendMessage, never sendEphemeral', async () => {
    const { deliver, sendEphemeral, sendMessage } = buildReader({ medium: 'teams' })

    await deliver()

    // Pinned in both directions: if TeamsAdapter ever grows a sendEphemeral shim
    // and this code gets routed onto it, the notice becomes invisible to everyone
    // and the feature silently dies. sendMessage having been called is what makes
    // this assertion able to fail; sendEphemeral alone cannot, since it is also
    // uncalled when Teams is dropped at the provider guard entirely.
    expect(sendEphemeral).not.toHaveBeenCalled()
    expect(sendMessage).toHaveBeenCalled()
  })
})

describe('unresolved sender notice on Telegram', () => {
  it('sends a terse Telegram notice with no product or profile details', async () => {
    const { deliver, sendMessage } = buildReader({
      medium: 'telegram',
      profileUiUrl: 'https://profile.test',
    })

    await deliver()

    const content = sendMessage.mock.calls[0][1] as string
    expect(content).not.toMatch(/evenfire/i)
    expect(content).not.toMatch(/profile/i)
    expect(content).not.toMatch(/https?:\/\//)
  })

  it('delivers the Telegram notice with no reply id, unlike Teams', async () => {
    const { deliver, sendMessage } = buildReader({ medium: 'telegram' })

    await deliver()

    expect(sendMessage).toHaveBeenCalledTimes(1)
    // Teams threads under the triggering message via a third argument; Telegram
    // must not. Group and supergroup chats do have a channel-wide audience (see
    // telegramOperationalMessage.ts), so this is not a threading-is-pointless
    // argument; the copy itself is deliberately terse so a top-level post leaks
    // nothing meaningful, and threading here is a possible follow-up.
    expect(sendMessage.mock.calls[0]).toEqual(['C1', expect.any(String)])
  })

  // Real Telegram messages always carry providerWorkspaceId: null (Telegram has no
  // workspace/tenant concept), unlike Slack and Teams, which require one. A guard
  // that keeps requiring a workspace id for every provider would silently drop
  // this notice for every real Telegram sender while still passing a test harness
  // that defaults workspaceId to a non-empty string.
  it('sends the Telegram notice even though Telegram messages carry no workspace id', async () => {
    const { deliver, sendMessage } = buildReader({ medium: 'telegram' })

    await deliver('C1', 'U1', '')

    expect(sendMessage).toHaveBeenCalledTimes(1)
  })

  it('records the key even when sendMessage throws, so the next message makes no second call', async () => {
    const { deliver, sendMessage } = buildReader({ medium: 'telegram', sendMessageThrows: true })
    // Nothing catches for us: an uncontained throw rejects this and fails the test.
    await expect(deliver('C1', 'U1')).resolves.toBeUndefined()
    await deliver('C1', 'U1')
    expect(sendMessage).toHaveBeenCalledTimes(1)
  })

  // The notice is best-effort; the batch is not. TelegramAdapter.sendMessage
  // rethrows on failure, and this runs inside the per-message loop in
  // handleMessages.
  it('keeps processing the rest of the batch when sendMessage throws', async () => {
    const { buildMessage, deliverBatch, sendMessage, authorizeProviderMessage } = buildReader({
      medium: 'telegram',
      sendMessageThrows: true,
    })
    await expect(
      deliverBatch([buildMessage('C1', 'U1'), buildMessage('C2', 'U2')])
    ).resolves.toBeUndefined()
    // Both messages reached authorization, and both got their own notice attempt:
    // a throw escaping the first would have aborted the loop at one apiece.
    expect(authorizeProviderMessage).toHaveBeenCalledTimes(2)
    expect(sendMessage).toHaveBeenCalledTimes(2)
  })
})

describe('unresolved notice global cap', () => {
  it('stops sending notices once the global cap is reached', async () => {
    const { deliverBatch, sendMessage, buildMessage } = buildReader({ medium: 'teams' })

    // Distinct users so the per-conversation dedup never fires and only the
    // global cap can be what stops the sends.
    const messages = Array.from({ length: UNRESOLVED_NOTICE_GLOBAL_CAP + 5 }, (_, i) =>
      buildMessage('C1', `U${i}`, 'T1')
    )
    await deliverBatch(messages)

    expect(sendMessage).toHaveBeenCalledTimes(UNRESOLVED_NOTICE_GLOBAL_CAP)
  })

  it('warns exactly once for the transition into the capped state, not once per blocked send', async () => {
    // A prior ruling had this NOT deduplicate, on the theory that a repeated
    // line is the signal. That was wrong: at the cap, one warning per inbound
    // message from every unresolved sender across every provider is loudest in
    // exactly the misconfiguration the cap exists to contain.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { deliverBatch, buildMessage } = buildReader({ medium: 'teams' })

    const messages = Array.from({ length: UNRESOLVED_NOTICE_GLOBAL_CAP + 5 }, (_, i) =>
      buildMessage('C1', `U${i}`, 'T1')
    )
    await deliverBatch(messages)

    const capWarnings = warnSpy.mock.calls.filter(call =>
      String(call[0]).includes('Unresolved-sender notice cap')
    )
    expect(capWarnings).toHaveLength(1)
    expect(String(capWarnings[0][0])).toContain(String(UNRESOLVED_NOTICE_GLOBAL_CAP))

    warnSpy.mockRestore()
  })

  it('warns again on a later trip into the cap, once the TTL sweep drains records below it', async () => {
    vi.useFakeTimers()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { deliverBatch, buildMessage, runSweep } = buildReader({ medium: 'teams' })

    const firstBatch = Array.from({ length: UNRESOLVED_NOTICE_GLOBAL_CAP + 5 }, (_, i) =>
      buildMessage('C1', `U${i}`, 'T1')
    )
    await deliverBatch(firstBatch)

    // Past UNRESOLVED_NOTICE_TTL_MS (24h): the sweep evicts every record from the
    // first batch, dropping the map back under the cap.
    await vi.advanceTimersByTimeAsync(25 * 60 * 60 * 1000)
    runSweep()

    const secondBatch = Array.from({ length: UNRESOLVED_NOTICE_GLOBAL_CAP + 5 }, (_, i) =>
      buildMessage('C1', `V${i}`, 'T1')
    )
    await deliverBatch(secondBatch)

    const capWarnings = warnSpy.mock.calls.filter(call =>
      String(call[0]).includes('Unresolved-sender notice cap')
    )
    // One for the first trip into the cap, one for the second: still not one
    // per blocked send within either batch.
    expect(capWarnings).toHaveLength(2)

    warnSpy.mockRestore()
    vi.useRealTimers()
  })
})

const NOTICE_MEDIA = ['slack', 'teams', 'telegram'] as const
const NO_GRANT_COPY = "You don't have access to me in this conversation. Ask your admin for access."
const TELEGRAM_COPY =
  "I can't accept messages from this account. If you think that is wrong, contact your administrator."
/**
 * The missing-grant notice of each medium. Telegram sends its unresolved copy:
 * control-api can deny a grant there after it found a linked account, and a
 * group reads the notice (R1-L9).
 */
const NO_GRANT_TEXT = {
  slack: NO_GRANT_COPY,
  teams: NO_GRANT_COPY,
  telegram: TELEGRAM_COPY,
}
const LINK_COPY_START = {
  slack: "I can't accept messages from this Slack account.",
  teams: "I can't accept messages from this Teams account.",
  telegram: "I can't accept messages from this account.",
}
const SECOND_MS = 1000
const DAY_MS = 24 * 60 * 60 * 1000

/**
 * Two apps of one medium, each bound to its own CommunicationChannel, behind the
 * real RPCClient: mcp-host's answer is the body the test sets. `send` is the call
 * that posts a notice for either app; a test replaces it to refuse or to wait.
 */
function buildTwoAppReader(medium: (typeof NOTICE_MEDIA)[number]) {
  mockCfg.profileUiUrl = undefined
  const host = { body: '{"authorized":false,"reason":"unresolved"}' }
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(host.body))
  )
  const send = vi.fn(async (_app: string, _content: string): Promise<void> => undefined)
  const adapterOf = (app: string): ChannelAdapter => ({
    channelType: medium,
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    fetchMessages: vi.fn(async () => []),
    sendMessage: async (_channelId, content) => {
      await send(app, content)
      return 'notice-1'
    },
    editMessage: vi.fn(async () => undefined),
    sendEphemeral: async (_channelId, _userId, content) => send(app, content),
  })
  const adapters = new Map([
    [`${medium}:channels/app-a`, adapterOf('app-a')],
    [`${medium}:channels/app-b`, adapterOf('app-b')],
  ])
  const reader = new ChannelReader({
    rpcClient: new RPCClient('http://mcp-host.test'),
    adapters,
    sleep: async () => undefined,
  })
  const state = reader as unknown as {
    adapterKeysByCommunicationChannel: Map<string, string>
    unresolvedNoticesSent: Map<string, unknown>
    cleanupStaleApprovals(): void
  }
  for (const key of adapters.keys()) state.adapterKeysByCommunicationChannel.set(key, key)

  let eventSeq = 0
  const deliver = async (app = 'app-a', userId = 'U1'): Promise<void> => {
    eventSeq += 1
    await reader.handleMessages([
      {
        channelType: medium,
        channelId: 'C1',
        sender: userId,
        content: 'hello',
        timestamp: new Date(),
        messageId: `msg-${eventSeq}`,
        providerIdentity: {
          medium,
          providerUserId: userId,
          providerWorkspaceId: medium === 'telegram' ? null : 'T1',
          providerChannelId: 'C1',
          providerEventId: `evt-${eventSeq}`,
          providerTarget: {
            hostRef: 'test-host',
            communicationChannelNamespace: 'channels',
            communicationChannelName: app,
          },
        },
      },
    ])
  }
  return {
    adapters,
    deliver,
    host,
    records: () => state.unresolvedNoticesSent.size,
    runSweep: () => state.cleanupStaleApprovals(),
    send,
    texts: () => send.mock.calls.map(([app, content]) => `${app}: ${content}`),
  }
}

describe.each(NOTICE_MEDIA)('unresolved notice cause and limiter on %s', medium => {
  const NO_MATCH = '{"authorized":false,"reason":"unresolved","noticeReason":"no_match"}'
  const NO_GRANT =
    '{"authorized":false,"reason":"unresolved","noticeReason":"missing_channel_grant"}'

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('sends the missing-grant notice of the medium when mcp-host says so', async () => {
    const h = buildTwoAppReader(medium)
    h.host.body = NO_GRANT
    await h.deliver()
    expect(h.texts()).toEqual([`app-a: ${NO_GRANT_TEXT[medium]}`])
  })

  it.each([
    ['no_match', NO_MATCH],
    ['absent', '{"authorized":false,"reason":"unresolved"}'],
    ['unknown', '{"authorized":false,"reason":"unresolved","noticeReason":"banana"}'],
  ])('keeps the link copy when the cause is %s', async (_cause, body) => {
    const h = buildTwoAppReader(medium)
    h.host.body = body
    await h.deliver()
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(h.send.mock.calls[0]![1].startsWith(LINK_COPY_START[medium])).toBe(true)
  })

  it('sends one notice per cause', async () => {
    const h = buildTwoAppReader(medium)
    h.host.body = NO_MATCH
    await h.deliver()
    await h.deliver()
    h.host.body = NO_GRANT
    await h.deliver()
    await h.deliver()
    expect(h.texts()).toEqual([
      expect.stringContaining(`app-a: ${LINK_COPY_START[medium]}`),
      `app-a: ${NO_GRANT_TEXT[medium]}`,
    ])
  })

  it('counts an absent cause and no_match as one', async () => {
    const h = buildTwoAppReader(medium)
    await h.deliver()
    h.host.body = NO_MATCH
    await h.deliver()
    expect(h.send).toHaveBeenCalledTimes(1)
  })

  it('sends one notice per app in the same conversation', async () => {
    const h = buildTwoAppReader(medium)
    h.host.body = NO_GRANT
    await h.deliver('app-a')
    await h.deliver('app-b')
    await h.deliver('app-a')
    await h.deliver('app-b')
    expect(h.texts()).toEqual([
      `app-a: ${NO_GRANT_TEXT[medium]}`,
      `app-b: ${NO_GRANT_TEXT[medium]}`,
    ])
  })

  it('tries a failed notice again after 60 seconds and not before', async () => {
    const h = buildTwoAppReader(medium)
    h.send.mockRejectedValueOnce(new Error('send refused'))
    await h.deliver()
    expect(h.send).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(59 * SECOND_MS)
    await h.deliver()
    expect(h.send).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(SECOND_MS)
    await h.deliver()
    expect(h.send).toHaveBeenCalledTimes(2)

    // The second attempt was sent, so the next one is a day away.
    await vi.advanceTimersByTimeAsync(DAY_MS - SECOND_MS)
    await h.deliver()
    expect(h.send).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(SECOND_MS)
    await h.deliver()
    expect(h.send).toHaveBeenCalledTimes(3)
  })

  it('sends one notice for two messages that arrive during one send', async () => {
    const h = buildTwoAppReader(medium)
    let finishSend = (): void => undefined
    h.send.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          finishSend = resolve
        })
    )
    const first = h.deliver()
    await vi.advanceTimersByTimeAsync(0)
    // Witness: the first notice is being sent when the second message arrives.
    expect(h.send).toHaveBeenCalledTimes(1)
    await h.deliver()
    finishSend()
    await first
    await h.deliver()
    expect(h.send).toHaveBeenCalledTimes(1)
  })

  it('refuses the notice past the cap and does not count expired records', async () => {
    const h = buildTwoAppReader(medium)
    for (let i = 0; i < UNRESOLVED_NOTICE_GLOBAL_CAP; i += 1) await h.deliver('app-a', `U-${i}`)
    expect(h.send).toHaveBeenCalledTimes(UNRESOLVED_NOTICE_GLOBAL_CAP)
    await h.deliver('app-a', 'U-over')
    expect(h.send).toHaveBeenCalledTimes(UNRESOLVED_NOTICE_GLOBAL_CAP)

    // No sweep has run: the expired records are still in the map.
    await vi.advanceTimersByTimeAsync(DAY_MS)
    expect(h.records()).toBe(UNRESOLVED_NOTICE_GLOBAL_CAP)
    await h.deliver('app-a', 'U-over')
    expect(h.send).toHaveBeenCalledTimes(UNRESOLVED_NOTICE_GLOBAL_CAP + 1)

    // The sweep removes the expired ones and keeps the live one.
    h.runSweep()
    expect(h.records()).toBe(1)
  })

  it('records nothing without an adapter, so the notice goes out once there is one', async () => {
    const h = buildTwoAppReader(medium)
    const key = `${medium}:channels/app-a`
    const adapter = h.adapters.get(key)!
    h.adapters.delete(key)
    await h.deliver()
    // Witness: the notice path ran and reported the missing adapter.
    const lines = vi.mocked(console.warn).mock.calls.map(call => String(call[0]))
    expect(lines.some(l => l.includes('unresolved_sender_notice_skipped_no_adapter'))).toBe(true)
    expect(h.send).not.toHaveBeenCalled()
    expect(h.records()).toBe(0)

    h.adapters.set(key, adapter)
    await h.deliver()
    expect(h.send).toHaveBeenCalledTimes(1)
  })
})

describe('the missing-grant notice in a conversation others read (R1-L9)', () => {
  const NO_MATCH = '{"authorized":false,"reason":"unresolved","noticeReason":"no_match"}'
  const NO_GRANT =
    '{"authorized":false,"reason":"unresolved","noticeReason":"missing_channel_grant"}'

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  /** The notices for an unlinked sender (U1) and for a linked sender with no grant (U2). */
  async function noticesForBothCauses(medium: 'teams' | 'telegram'): Promise<string[]> {
    const h = buildTwoAppReader(medium)
    h.host.body = NO_MATCH
    await h.deliver('app-a', 'U1')
    h.host.body = NO_GRANT
    await h.deliver('app-a', 'U2')
    // Witness: both senders got a notice.
    expect(h.send).toHaveBeenCalledTimes(2)
    return h.send.mock.calls.map(([, content]) => content)
  }

  it('on Telegram, tells a linked sender with no grant what it tells an unlinked one', async () => {
    const [unlinked, noGrant] = await noticesForBothCauses('telegram')
    expect(unlinked).toEqual(TELEGRAM_COPY)
    expect(noGrant).toEqual(TELEGRAM_COPY)
  })

  it('on Teams, keeps the missing-grant text, which control-api sends before any account lookup', async () => {
    const [unlinked, noGrant] = await noticesForBothCauses('teams')
    expect(unlinked?.startsWith(LINK_COPY_START.teams)).toBe(true)
    expect(noGrant).toEqual(NO_GRANT_COPY)
  })
})

describe('unresolved notice link', () => {
  it('appends the profile URL when configured', async () => {
    const { deliver, sendEphemeral } = buildReader({ profileUiUrl: 'https://profile.example.com' })
    await deliver('C1', 'U1')
    expect(sendEphemeral.mock.calls[0][2]).toContain('https://profile.example.com')
  })

  it('links straight to the Teams tab, not the Profile UI root', async () => {
    // Deep-link to Social channels > Teams > Connect so the recipient lands
    // on the provider that rejected their message.
    const { deliver, sendMessage } = buildReader({
      medium: 'teams',
      profileUiUrl: 'https://profile.example.com',
    })
    await deliver()
    expect(sendMessage.mock.calls[0][1]).toContain('https://profile.example.com/channels/teams')
  })

  it('links straight to the Slack tab too', async () => {
    const { deliver, sendEphemeral } = buildReader({
      medium: 'slack',
      profileUiUrl: 'https://profile.example.com',
    })
    await deliver('C1', 'U1')
    expect(sendEphemeral.mock.calls[0][2]).toContain('https://profile.example.com/channels/slack')
  })

  it('does not double the slash when the configured URL has a trailing one', async () => {
    const { deliver, sendMessage } = buildReader({
      medium: 'teams',
      profileUiUrl: 'https://profile.example.com/',
    })
    await deliver()
    expect(sendMessage.mock.calls[0][1]).toContain('https://profile.example.com/channels/teams')
    expect(sendMessage.mock.calls[0][1]).not.toContain('.com//channels')
  })

  it('pins the Teams copy exactly, the way the Slack copy is pinned', async () => {
    // Without an exact assertion the Teams copy could be replaced wholesale and
    // stay green: the only other Teams assertion checks the URL, which comes
    // from profileSocialChannelUrl rather than from this string.
    const { deliver, sendMessage } = buildReader({ medium: 'teams', profileUiUrl: undefined })
    await deliver()
    expect(sendMessage.mock.calls[0][1]).toBe(
      "I can't accept messages from this Teams account. Teams can recognize an already linked " +
        'organization account automatically; if it is not linked, open the profile UI, go to ' +
        'Social channels > Teams and choose Connect Teams. ' +
        'If you think you should already have access, contact your admin.'
    )
    expect(sendMessage.mock.calls[0][1]).not.toContain('Connect Microsoft Teams')
    expect(sendMessage.mock.calls[0][1]).not.toContain('undefined')
    expect(sendMessage.mock.calls[0][1]).not.toContain('/channels')
  })

  it('sends the copy unchanged when no profile URL is configured', async () => {
    const { deliver, sendEphemeral } = buildReader({ profileUiUrl: undefined })
    await deliver('C1', 'U1')
    const text = sendEphemeral.mock.calls[0][2]
    expect(text).toBe(
      "I can't accept messages from this Slack account. Contact your organization's admin. " +
        'If you use Evenfire with a different email, link this account from your Evenfire ' +
        'profile: Social channels > Slack.'
    )
    expect(text).not.toContain('undefined')
    // No profile URL configured means no dangling path fragment either.
    expect(text).not.toContain('/channels')
  })
})

// Every refused sender of a medium gets the same notice. The Slack copy names no
// email address; the Teams copy presents automatic recognition first and names
// the Connect Teams button.
describe('unresolved sender notice copy', () => {
  const slackCopy =
    "I can't accept messages from this Slack account. Contact your organization's admin. " +
    'If you use Evenfire with a different email, link this account from your Evenfire ' +
    'profile: Social channels > Slack.'
  const teamsCopy =
    "I can't accept messages from this Teams account. Teams can recognize an already linked " +
    'organization account automatically; if it is not linked, open the profile UI, go to ' +
    'Social channels > Teams and choose Connect Teams. ' +
    'If you think you should already have access, contact your admin.'

  it('sends the Slack copy once, with no email address in it', async () => {
    const { deliver, sendEphemeral, authorizeProviderMessage } = buildReader({
      medium: 'slack',
      profileUiUrl: undefined,
    })
    await deliver('C1', 'U1')
    expect(authorizeProviderMessage).toHaveBeenCalledTimes(1)
    expect(sendEphemeral).toHaveBeenCalledTimes(1)
    const text = String(sendEphemeral.mock.calls[0][2])
    expect(text).toBe(slackCopy)
    expect(text).not.toContain('@')
  })

  it('sends the Teams copy once: automatic recognition first, then the Connect Teams button, no email', async () => {
    const { deliver, sendMessage, authorizeProviderMessage } = buildReader({
      medium: 'teams',
      profileUiUrl: undefined,
    })
    await deliver('C1', 'U1')
    expect(authorizeProviderMessage).toHaveBeenCalledTimes(1)
    expect(sendMessage).toHaveBeenCalledTimes(1)
    const text = String(sendMessage.mock.calls[0][1])
    expect(text).toBe(teamsCopy)
    expect(text).not.toContain('Connect Microsoft Teams')
    expect(text.indexOf('automatically')).toBeGreaterThan(-1)
    expect(text.indexOf('automatically')).toBeLessThan(text.indexOf('Connect Teams'))
    expect(text).not.toMatch(/email/i)
    expect(text).not.toContain('Slack')
    expect(text).not.toContain('@')
  })
})
