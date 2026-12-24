/**
 * PR11 X1/X2: the Slack context read of one mention, from the Slack pages to
 * the `channelContext` body. The pure parts run on hand-built pages; the paging
 * rows run through a real SlackAdapter whose WebClient is a stub.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  SLACK_CONTEXT_USER_ACCOUNT_TTL_MS,
  SLACK_CONTEXT_USER_LOOKUP_CONCURRENCY,
  SlackAdapter,
} from '../channels/slack'
import {
  MAX_SLACK_CONTEXT_MAX_MESSAGES,
  SLACK_CONTEXT_MAX_SENDER_IDS,
  SLACK_CONTEXT_MAX_TEXT_CHARS,
  type SlackChannelContextV1,
  type SlackContextRawMessage,
  SlackContextReadError,
  type SlackContextReadInput,
  type SlackContextReadSources,
  type SlackContextSendersRequest,
  type SlackContextUserAccount,
  SlackThreadWindow,
  slackChannelWindow,
  slackContextFailureReplyText,
  slackContextReadFailureReason,
  slackContextReadKind,
} from '../slackContextRead'
import { newSlackUserLookupBudget } from '../slackNames'
import {
  ALLOWLISTED_BOT_ID,
  MEMBER_IDS,
  NON_MEMBER_ID,
  OTHER_EVENFIRE_BOT_ID,
  THIS_BOT_ID,
  UNLISTED_BOT_ID,
  answerWithForeignId,
  answerWithMissingField,
  answerWithWrongFieldType,
  contextSendersAnswer,
} from './fixtures/contextSendersAnswers'
import { buildUnnamedSlackContext, readUnnamedSlackContext } from './fixtures/unnamedContextRead'

const slackState = vi.hoisted(() => ({
  instances: [] as Array<{
    auth: { test: ReturnType<typeof vi.fn> }
    conversations: {
      history: ReturnType<typeof vi.fn>
      replies: ReturnType<typeof vi.fn>
    }
    users: { info: ReturnType<typeof vi.fn> }
  }>,
}))

vi.mock('@slack/web-api', () => ({
  WebClient: vi.fn().mockImplementation(function () {
    const instance = {
      auth: {
        test: vi.fn().mockResolvedValue({ ok: true, user: 'bot', user_id: 'U_BOT', team_id: 'T1' }),
      },
      conversations: {
        history: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
        replies: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
      },
      users: {
        info: vi.fn().mockRejectedValue(new Error('users.info stub: no answer set by this test')),
      },
    }
    slackState.instances.push(instance)
    return instance
  }),
}))

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

beforeEach(() => {
  slackState.instances.length = 0
})

const PROVIDER_TARGET = {
  hostRef: 'test-host',
  communicationChannelNamespace: 'channels',
  communicationChannelName: 'slack-a',
}
const CHANNEL_ID = 'C0FIXTURE'
const ROOT_TS = '1764500000.000000'

/** A Slack message `ts`: seconds of `index`, so a larger index is newer. */
function ts(index: number): string {
  return `${1764500000 + index}.000000`
}

function msg(index: number, user: string | null, text: unknown = `text ${index}`) {
  const message: SlackContextRawMessage = { ts: ts(index), text }
  if (user) message.user = user
  return message
}

function input(overrides: Partial<SlackContextReadInput> = {}): SlackContextReadInput {
  return {
    kind: 'thread',
    channelId: CHANNEL_ID,
    inboundThreadTs: ROOT_TS,
    messageTs: ts(9_999),
    maxMessages: 1000,
    providerTarget: PROVIDER_TARGET,
    providerWorkspaceId: 'T0FIXTURE',
    senderId: MEMBER_IDS[0],
    text: 'the mention',
    ...overrides,
  }
}

/** A classification stub that answers as the control-api route does, and records each request. */
function classifier(answerFor = contextSendersAnswer as (ids: readonly string[]) => unknown) {
  const requests: SlackContextSendersRequest[] = []
  const contextSenders = vi.fn(async (request: SlackContextSendersRequest) => {
    requests.push(request)
    return { ok: true as const, answer: answerFor(request.senderIds) }
  })
  return { requests, contextSenders }
}

/**
 * A `userAccounts` source that answers `null` (Slack does not show the user)
 * for every id asked, and records each call: the unclassified senders of a
 * read stay excluded and counted.
 */
function notShown() {
  return vi.fn<NonNullable<SlackContextReadSources['userAccounts']>>(
    async ids => new Map(ids.map(id => [id, null]))
  )
}

const WORKSPACE_ID = 'T0FIXTURE'

/**
 * A `users.info` success body in Slack's shape, copied from the method page's
 * "Typical success response" (https://docs.slack.dev/reference/methods/users.info),
 * with the id, team and flags of the case.
 */
function usersInfoBody(
  id: string,
  flags: Partial<{
    team_id: string
    deleted: boolean
    is_bot: boolean
    is_restricted: boolean
    is_ultra_restricted: boolean
  }> = {}
) {
  return {
    ok: true,
    user: {
      id,
      team_id: WORKSPACE_ID,
      name: 'spengler',
      deleted: false,
      color: '9f69e7',
      real_name: 'Egon Spengler',
      tz: 'America/Los_Angeles',
      tz_label: 'Pacific Daylight Time',
      tz_offset: -25200,
      profile: { real_name: 'Egon Spengler', display_name: 'spengler', team: WORKSPACE_ID },
      is_admin: false,
      is_owner: false,
      is_primary_owner: false,
      is_restricted: false,
      is_ultra_restricted: false,
      is_bot: false,
      updated: 1502138686,
      is_app_user: false,
      has_2fa: false,
      ...flags,
    },
  }
}

/** The WebClient rejection of a Slack `{ ok: false, error }` answer. */
function platformError(error: string) {
  return Object.assign(new Error(`An API error occurred: ${error}`), {
    code: 'slack_webapi_platform_error',
    data: { ok: false, error },
  })
}

/** A thread source that serves `pages` (oldest first) in order. */
function threadPages(pages: SlackContextRawMessage[][]) {
  const readThread = vi.fn<NonNullable<SlackContextReadSources['readThread']>>(
    async (_channel, _threadTs, onPage) => {
      for (const page of pages) onPage(page)
    }
  )
  return readThread
}

async function readOk(
  readInput: SlackContextReadInput,
  sources: SlackContextReadSources
): Promise<SlackChannelContextV1> {
  const result = await readUnnamedSlackContext(readInput, sources)
  if (!result.ok) throw new Error(`read failed: ${result.reason}`)
  return result.channelContext
}

/** A connected adapter whose context-read client is the stub returned. */
async function connectedAdapter() {
  const adapter = new SlackAdapter()
  await adapter.connect({ slackBotToken: 'xoxb-fixture-token' })
  expect(slackState.instances).toHaveLength(5)
  return { adapter, readClient: slackState.instances[3]! }
}

/**
 * `messages` newest first, served by a history stub with cursors, in pages of
 * the call's `limit`, or of `returned(limit, start)` for a Slack that returns
 * fewer.
 */
function serveHistory(
  history: ReturnType<typeof vi.fn>,
  messagesNewestFirst: SlackContextRawMessage[],
  returned: (limit: number, start: number) => number = limit => limit
): void {
  history.mockImplementation(async (args: { cursor?: string; limit: number }) => {
    const start = args.cursor ? Number(args.cursor) : 0
    const end = start + returned(args.limit, start)
    return {
      ok: true,
      messages: messagesNewestFirst.slice(start, end),
      ...(end < messagesNewestFirst.length
        ? { response_metadata: { next_cursor: String(end) } }
        : {}),
    }
  })
}

describe('slackContextReadKind', () => {
  it('a D channel reads nothing whatever its thread ts; a reply reads its thread; otherwise the channel', () => {
    expect(
      slackContextReadKind({ channelId: 'D0DM', inboundThreadTs: null, messageTs: ts(1) })
    ).toBe('none')
    expect(
      slackContextReadKind({ channelId: 'D0DM', inboundThreadTs: ROOT_TS, messageTs: ts(1) })
    ).toBe('none')
    expect(
      slackContextReadKind({ channelId: 'C0C', inboundThreadTs: ROOT_TS, messageTs: ts(1) })
    ).toBe('thread')
    expect(
      slackContextReadKind({ channelId: 'G0G', inboundThreadTs: ROOT_TS, messageTs: ts(1) })
    ).toBe('thread')
    // A root message carries its own ts as thread ts: it is a channel read.
    expect(
      slackContextReadKind({ channelId: 'C0C', inboundThreadTs: ts(1), messageTs: ts(1) })
    ).toBe('channel')
    expect(
      slackContextReadKind({ channelId: 'C0C', inboundThreadTs: null, messageTs: ts(1) })
    ).toBe('channel')
  })
})

describe('slackContextRead', () => {
  it.each([
    { name: 'included root', rootSender: MEMBER_IDS[0], rootKept: true, omittedOutside: 0 },
    { name: 'excluded root (R10)', rootSender: NON_MEMBER_ID, rootKept: false, omittedOutside: 1 },
  ])(
    'window ($name): the newest N other replies, the oldest counted in omittedEarlier and never classified',
    async ({ rootSender, rootKept, omittedOutside }) => {
      const n = 3
      const triggerTs = ts(50)
      // R9: root, the triggering reply and N + 1 other replies; the oldest other
      // reply has a sender no other message has.
      const oldestSender = 'U0OLDEST001'
      const thread = [
        { ts: ROOT_TS, user: rootSender, text: 'root text' },
        msg(1, oldestSender, 'oldest reply'),
        msg(2, MEMBER_IDS[1]),
        msg(3, MEMBER_IDS[2]),
        { ts: triggerTs, user: MEMBER_IDS[1], text: 'the mention' },
        msg(60, MEMBER_IDS[1]),
      ]
      const { requests, contextSenders } = classifier()
      const body = await readOk(input({ maxMessages: n, messageTs: triggerTs }), {
        readThread: threadPages([thread]),
        contextSenders,
        userAccounts: notShown(),
      })

      expect(requests).toHaveLength(1)
      expect(requests[0]!.senderIds).not.toContain(oldestSender)
      expect(requests[0]!.senderIds.sort()).toEqual(
        [rootSender, MEMBER_IDS[1], MEMBER_IDS[2]].sort()
      )
      expect(body.omittedEarlier).toBe(1)
      expect(body.omittedOutside).toBe(omittedOutside)
      expect(body.scope).toBe('thread')
      const replies = body.messages.filter(message => !message.root)
      expect(replies.map(message => message.ts)).toEqual([ts(2), ts(3), ts(60)])
      expect(body.messages.some(message => message.ts === triggerTs)).toBe(false)
      expect(body.messages.some(message => message.text === 'oldest reply')).toBe(false)
      if (rootKept) {
        expect(body.messages[0]).toEqual({
          ts: ROOT_TS,
          author: 'member',
          authorId: rootSender,
          authorName: 'unnamed account',
          text: 'root text',
          root: true,
        })
      } else {
        expect(body.messages.some(message => message.root)).toBe(false)
        expect(body.messages.some(message => message.text === 'root text')).toBe(false)
      }
    }
  )

  it('root repeated on every page: the window, the counts and the body equal the one-page thread (R72)', async () => {
    const root = { ts: ROOT_TS, user: MEMBER_IDS[0], text: 'root text' }
    const replies = [1, 2, 3, 4, 5].map(index => msg(index, MEMBER_IDS[index % 3]))
    const onePage = await readOk(input({ maxMessages: 3 }), {
      readThread: threadPages([[root, ...replies]]),
      contextSenders: classifier().contextSenders,
    })
    const twoPagesRead = threadPages([
      [root, ...replies.slice(0, 3)],
      [root, ...replies.slice(3)],
    ])
    const twoPages = await readOk(input({ maxMessages: 3 }), {
      readThread: twoPagesRead,
      contextSenders: classifier().contextSenders,
    })

    expect(twoPagesRead).toHaveBeenCalledTimes(1)
    expect(twoPages).toEqual(onePage)
    expect(twoPages.messages.filter(message => message.ts === ROOT_TS)).toHaveLength(1)
    expect(twoPages.omittedEarlier).toBe(2)
    expect(twoPages.messages.map(message => message.ts)).toEqual([ROOT_TS, ts(3), ts(4), ts(5)])
  })

  it('a reply repeated on the next page is held once (R72)', async () => {
    const root = { ts: ROOT_TS, user: MEMBER_IDS[0], text: 'root text' }
    const replies = [1, 2, 3, 4].map(index => msg(index, MEMBER_IDS[index % 3]))
    const onePage = await readOk(input({ maxMessages: 3 }), {
      readThread: threadPages([[root, ...replies]]),
      contextSenders: classifier().contextSenders,
    })
    const overlapping = threadPages([
      [root, replies[0]!, replies[1]!],
      [replies[1]!, replies[2]!, replies[3]!],
    ])
    const twoPages = await readOk(input({ maxMessages: 3 }), {
      readThread: overlapping,
      contextSenders: classifier().contextSenders,
    })

    expect(overlapping).toHaveBeenCalledTimes(1)
    expect(twoPages).toEqual(onePage)
    expect(twoPages.messages.map(message => message.ts)).toEqual([ROOT_TS, ts(2), ts(3), ts(4)])
    expect(twoPages.omittedEarlier).toBe(1)
  })

  it('a channel window keeps one message per ts when history pages repeat one (Z-L3)', () => {
    const trigger = ts(9_999)
    const window = slackChannelWindow(
      [msg(3, MEMBER_IDS[0]), msg(2, MEMBER_IDS[1]), msg(2, MEMBER_IDS[1]), msg(1, MEMBER_IDS[2])],
      trigger,
      3
    )
    expect(window.messages.map(message => message.ts)).toEqual([ts(1), ts(2), ts(3)])
    expect(window.omittedEarlier).toBe(0)
  })

  it('a reply that rolled off the window does not re-enter it when a later page repeats it (Z-L4)', () => {
    const window = new SlackThreadWindow(ROOT_TS, ts(9_999), 2)
    const [r1, r2, r3, r4] = [1, 2, 3, 4].map(index => msg(index, MEMBER_IDS[0]))
    window.addPage([r1!, r2!, r3!, r4!])
    window.addPage([r1!, r2!])

    const result = window.result()
    expect(result.messages.map(message => message.ts)).toEqual([ts(3), ts(4)])
    expect(result.omittedEarlier).toBe(2)
  })

  it('window at read time (R73): (a) messages after the trigger are read; (b) an old edited mention reads the newest N only', () => {
    const trigger = ts(10)
    // (a) thread: two replies posted after the trigger and before the read.
    const thread = new SlackThreadWindow(ROOT_TS, trigger, 1000)
    thread.addPage([
      { ts: ROOT_TS, user: MEMBER_IDS[0] },
      msg(9, MEMBER_IDS[1]),
      { ts: trigger, user: MEMBER_IDS[1] },
      msg(11, MEMBER_IDS[2]),
      msg(12, MEMBER_IDS[0]),
    ])
    expect(thread.result().messages.map(message => message.ts)).toEqual([ts(9), ts(11), ts(12)])
    // (a) channel: history is newest first.
    const channel = slackChannelWindow(
      [msg(12, 'U1'), msg(11, 'U1'), { ts: trigger }, msg(9, 'U1')],
      trigger,
      1000
    )
    expect(channel.messages.map(message => message.ts)).toEqual([ts(9), ts(11), ts(12)])
    // (b) the edited mention is older than N newer messages: the newest N only,
    // and the mention itself is not among them.
    const newer = Array.from({ length: 5 }, (_, index) => msg(100 - index, 'U1'))
    const old = slackChannelWindow([...newer, { ts: trigger }, msg(1, 'U1')], trigger, 3)
    expect(old.messages.map(message => message.ts)).toEqual([ts(98), ts(99), ts(100)])
    expect(old.omittedEarlier).toBe(0)
  })

  it('channel of non-members (R11): 2 history calls at N = 1000, omittedOutside 1000, empty selection', async () => {
    const { adapter, readClient } = await connectedAdapter()
    const mention = { ts: ts(5000), user: MEMBER_IDS[0], text: 'the mention' }
    // 1,200 posts from non-members, newest first, then the mention on top.
    const posts = Array.from({ length: 1200 }, (_, index) =>
      msg(4000 - index, `U0OUT${String(index % 7).padStart(5, '0')}`, `outside ${index}`)
    )
    serveHistory(readClient.conversations.history, [mention, ...posts])
    const { requests, contextSenders } = classifier()

    const body = await readOk(
      input({ kind: 'channel', inboundThreadTs: null, messageTs: mention.ts }),
      {
        readHistory: adapter.readHistory.bind(adapter),
        contextSenders,
        userAccounts: notShown(),
      }
    )

    expect(readClient.conversations.history).toHaveBeenCalledTimes(2)
    expect(readClient.conversations.history.mock.calls[0]![0]).toEqual({
      channel: CHANNEL_ID,
      limit: 999,
    })
    expect(readClient.conversations.replies).not.toHaveBeenCalled()
    expect(requests).toHaveLength(1)
    expect(requests[0]!.senderIds).toHaveLength(7)
    expect(body).toEqual({
      kind: 'slack.context.v1',
      scope: 'channel',
      messages: [],
      omittedOutside: 1000,
      omittedEarlier: 0,
    })
  })

  it('a channel read at N = 1000 makes 2 history calls of 999 and keeps the newest 1000 (Z-M6, R4-L1)', async () => {
    const { adapter, readClient } = await connectedAdapter()
    const mention = { ts: ts(5000), user: MEMBER_IDS[0], text: 'the mention' }
    const posts = Array.from({ length: 3000 }, (_, index) =>
      msg(4000 - index, MEMBER_IDS[index % 3])
    )
    serveHistory(readClient.conversations.history, [mention, ...posts])

    const body = await readOk(
      input({ kind: 'channel', inboundThreadTs: null, messageTs: mention.ts, maxMessages: 1000 }),
      {
        readHistory: adapter.readHistory.bind(adapter),
        contextSenders: classifier().contextSenders,
      }
    )

    expect(readClient.conversations.history).toHaveBeenCalledTimes(2)
    expect(readClient.conversations.history.mock.calls.map(([args]) => args)).toEqual([
      { channel: CHANNEL_ID, limit: 999 },
      { channel: CHANNEL_ID, limit: 999, cursor: '999' },
    ])
    expect(body.messages).toHaveLength(1000)
    expect(body.messages[0]!.ts).toBe(ts(3001))
    expect(body.messages.at(-1)!.ts).toBe(ts(4000))
  })

  it.each([
    {
      name: 'pages half full',
      returned: (limit: number) => Math.ceil(limit / 2),
      calls: [{ limit: 999 }, { limit: 999, cursor: '500' }, { limit: 999, cursor: '1000' }],
    },
    {
      name: 'pages a quarter full',
      returned: (limit: number) => Math.ceil(limit / 4),
      calls: [
        { limit: 999 },
        { limit: 999, cursor: '250' },
        { limit: 999, cursor: '500' },
        { limit: 999, cursor: '750' },
        { limit: 999, cursor: '1000' },
      ],
    },
    {
      name: 'a full page, then short ones',
      returned: (limit: number, start: number) => (start === 0 ? limit : 1),
      calls: [{ limit: 999 }, { limit: 999, cursor: '999' }, { limit: 999, cursor: '1000' }],
    },
  ])(
    'short history pages with a cursor do not shrink the next request: $name (R3-L1)',
    async ({ returned, calls }) => {
      const { adapter, readClient } = await connectedAdapter()
      const mention = { ts: ts(5000), user: MEMBER_IDS[0], text: 'the mention' }
      const posts = Array.from({ length: 3000 }, (_, index) =>
        msg(4000 - index, MEMBER_IDS[index % 3])
      )
      serveHistory(readClient.conversations.history, [mention, ...posts], returned)

      const body = await readOk(
        input({ kind: 'channel', inboundThreadTs: null, messageTs: mention.ts, maxMessages: 1000 }),
        {
          readHistory: adapter.readHistory.bind(adapter),
          contextSenders: classifier().contextSenders,
        }
      )

      expect(readClient.conversations.history.mock.calls.map(([args]) => args)).toEqual(
        calls.map(call => ({ channel: CHANNEL_ID, ...call }))
      )
      // The same newest 1000 a read of full pages keeps, whatever was read beyond them.
      expect(body.messages.map(message => message.ts)).toEqual(
        Array.from({ length: 1000 }, (_, index) => ts(3001 + index))
      )
      expect(body.omittedEarlier).toBe(0)
      expect(body.omittedOutside).toBe(0)
    }
  )

  it.each([
    {
      name: 'N = 1000, 60 hidden after 999',
      n: 1000,
      visible: 999,
      hidden: 60,
      limits: [999, 999],
    },
    {
      name: 'N = 1000, 4100 hidden after 999',
      n: 1000,
      visible: 999,
      hidden: 4100,
      limits: [999, 999, 999, 999, 999, 999],
    },
    { name: 'N = 10, the newest 230 hidden', n: 10, visible: 0, hidden: 230, limits: [999] },
    {
      name: 'N = 10, the newest 4100 hidden',
      n: 10,
      visible: 0,
      hidden: 4100,
      limits: [999, 999, 999, 999, 999],
    },
    { name: 'N = 1, 50 hidden after 1', n: 1, visible: 1, hidden: 50, limits: [999] },
  ])(
    'messages Slack leaves out of its pages do not use up the page cap: $name (R4-L1)',
    async ({ n, visible, hidden, limits }) => {
      const { adapter, readClient } = await connectedAdapter()
      // Newest first: `visible` messages, then `hidden` ones the cursor passes
      // without returning them, then more visible ones.
      const channel = Array.from({ length: visible + hidden + 3000 }, (_, index) => ({
        message: msg(20_000 - index, MEMBER_IDS[index % 3]),
        shown: index < visible || index >= visible + hidden,
      }))
      readClient.conversations.history.mockImplementation(
        async (args: { cursor?: string; limit: number }) => {
          const start = Number(args.cursor ?? 0)
          const end = start + args.limit
          return {
            ok: true,
            messages: channel
              .slice(start, end)
              .filter(entry => entry.shown)
              .map(entry => entry.message),
            ...(end < channel.length ? { response_metadata: { next_cursor: String(end) } } : {}),
          }
        }
      )

      const held = await adapter.readHistory(CHANNEL_ID, n)

      expect(readClient.conversations.history.mock.calls.map(([args]) => args.limit)).toEqual(
        limits
      )
      expect(held.slice(0, n + 1)).toEqual(
        channel
          .filter(entry => entry.shown)
          .slice(0, n + 1)
          .map(entry => entry.message)
      )
    }
  )

  it.each([
    { n: 1, calls: 1 },
    { n: 500, calls: 1 },
    { n: 998, calls: 1 },
    { n: 999, calls: 2 },
  ])('a channel read at N = $n takes $calls page(s) of 999 (R4-L1)', async ({ n, calls }) => {
    const { adapter, readClient } = await connectedAdapter()
    const posts = Array.from({ length: 3000 }, (_, index) => msg(4000 - index, MEMBER_IDS[0]))
    serveHistory(readClient.conversations.history, posts)

    const held = await adapter.readHistory(CHANNEL_ID, n)

    expect(readClient.conversations.history.mock.calls.map(([args]) => args.limit)).toEqual(
      Array.from({ length: calls }, () => 999)
    )
    expect(held.slice(0, n + 1)).toEqual(posts.slice(0, n + 1))
  })

  it('empty history pages that keep a cursor fail as slack_unavailable after 20 calls (R3-L1)', async () => {
    const { adapter, readClient } = await connectedAdapter()
    let calls = 0
    readClient.conversations.history.mockImplementation(async () => {
      calls += 1
      // Ends a read without the cap instead of looping.
      if (calls === 22) throw new Error('history stub: call 22 means the page cap did not hold')
      return { ok: true, messages: [], response_metadata: { next_cursor: `page-${calls}` } }
    })
    const { contextSenders } = classifier()

    const result = await readUnnamedSlackContext(
      input({ kind: 'channel', inboundThreadTs: null, messageTs: ts(5000) }),
      { readHistory: adapter.readHistory.bind(adapter), contextSenders }
    )

    expect(result).toMatchObject({ ok: false, reason: 'slack_unavailable' })
    expect(readClient.conversations.history).toHaveBeenCalledTimes(20)
    expect(contextSenders).not.toHaveBeenCalled()
    calls = 0
    await expect(adapter.readHistory(CHANNEL_ID, 1000)).rejects.toMatchObject({
      reason: 'slack_unavailable',
      message: 'history_page_cap',
    })
  })

  it('a history read that completes on page 20 succeeds (R3-L1)', async () => {
    const { adapter, readClient } = await connectedAdapter()
    const posts = Array.from({ length: 3000 }, (_, index) =>
      msg(4000 - index, MEMBER_IDS[index % 3])
    )
    // 51 a page: 19 pages hold 969 messages, the 20th reaches the 1,001 needed.
    serveHistory(readClient.conversations.history, posts, () => 51)

    const held = await adapter.readHistory(CHANNEL_ID, 1000)

    expect(readClient.conversations.history).toHaveBeenCalledTimes(20)
    expect(held).toHaveLength(1020)
  })

  it('a channel read at N = 10 makes one history call of 999 and keeps the newest 10 (R4-L1)', async () => {
    const { adapter, readClient } = await connectedAdapter()
    const mention = { ts: ts(5000), user: MEMBER_IDS[0], text: 'the mention' }
    const posts = Array.from({ length: 3000 }, (_, index) =>
      msg(4000 - index, MEMBER_IDS[index % 3])
    )
    serveHistory(readClient.conversations.history, [mention, ...posts])

    const body = await readOk(
      input({ kind: 'channel', inboundThreadTs: null, messageTs: mention.ts, maxMessages: 10 }),
      {
        readHistory: adapter.readHistory.bind(adapter),
        contextSenders: classifier().contextSenders,
      }
    )

    expect(readClient.conversations.history.mock.calls.map(([args]) => args)).toEqual([
      { channel: CHANNEL_ID, limit: 999 },
    ])
    expect(body.messages).toHaveLength(10)
    expect(body.messages[0]!.ts).toBe(ts(3991))
    expect(body.messages.at(-1)!.ts).toBe(ts(4000))
  })

  it('character stop (R12): paging is unchanged and the newest included messages are kept up to 256,000', async () => {
    const { adapter, readClient } = await connectedAdapter()
    const mention = { ts: ts(5000), user: MEMBER_IDS[0], text: 'the mention' }
    const posts = Array.from({ length: 1200 }, (_, index) =>
      msg(4000 - index, MEMBER_IDS[0], 'x'.repeat(300))
    )
    serveHistory(readClient.conversations.history, [mention, ...posts])

    const body = await readOk(
      input({ kind: 'channel', inboundThreadTs: null, messageTs: mention.ts }),
      {
        readHistory: adapter.readHistory.bind(adapter),
        contextSenders: classifier().contextSenders,
      }
    )

    // The same 2 calls as R11: the stop runs after paging and classification.
    expect(readClient.conversations.history).toHaveBeenCalledTimes(2)
    const kept = Math.floor(SLACK_CONTEXT_MAX_TEXT_CHARS / 300)
    expect(body.messages).toHaveLength(kept)
    expect(body.omittedEarlier).toBe(1000 - kept)
    expect(body.omittedOutside).toBe(0)
    // The kept ones are the newest, oldest first.
    expect(body.messages.at(-1)!.ts).toBe(ts(4000))
    expect(body.messages[0]!.ts).toBe(ts(4000 - kept + 1))
  })

  it('character stop at the byte bound (R70): root plus five 40,000-unit messages kept; exactly 256,000 is kept', async () => {
    const unit = '€' // one UTF-16 code unit, three UTF-8 bytes
    const big = unit.repeat(40_000)
    const root = { ts: ROOT_TS, user: MEMBER_IDS[0], text: big }
    const replies = Array.from({ length: 7 }, (_, index) => msg(index + 1, MEMBER_IDS[1], big))
    const body = await readOk(input(), {
      readThread: threadPages([[root, ...replies]]),
      contextSenders: classifier().contextSenders,
    })

    expect(body.messages.map(message => message.ts)).toEqual([
      ROOT_TS,
      ts(3),
      ts(4),
      ts(5),
      ts(6),
      ts(7),
    ])
    expect(body.omittedEarlier).toBe(2)
    const units = body.messages.reduce((sum, message) => sum + message.text.length, 0)
    const bytes = body.messages.reduce(
      (sum, message) => sum + Buffer.byteLength(message.text, 'utf8'),
      0
    )
    expect(units).toBe(240_000)
    expect(bytes).toBe(720_000)
    // X7's local bounds (its validator is the integrator's half): at most
    // 1,001 messages and 1,100,000 UTF-8 bytes of text.
    expect(body.messages.length).toBeLessThanOrEqual(1_001)
    expect(bytes).toBeLessThanOrEqual(1_100_000)

    // A message that brings the kept text to exactly 256,000 is kept; the next
    // older included one is left out.
    const exact = await readOk(input(), {
      readThread: threadPages([
        [
          root,
          msg(1, MEMBER_IDS[1], 'y'),
          msg(2, MEMBER_IDS[1], unit.repeat(16_000)),
          ...[3, 4, 5, 6, 7].map(index => msg(index, MEMBER_IDS[1], big)),
        ],
      ]),
      contextSenders: classifier().contextSenders,
    })
    expect(exact.messages.reduce((sum, message) => sum + message.text.length, 0)).toBe(
      SLACK_CONTEXT_MAX_TEXT_CHARS
    )
    expect(exact.messages.map(message => message.ts)).toContain(ts(2))
    expect(exact.messages.map(message => message.ts)).not.toContain(ts(1))
    expect(exact.omittedEarlier).toBe(1)
    const exactBytes = exact.messages.reduce(
      (sum, message) => sum + Buffer.byteLength(message.text, 'utf8'),
      0
    )
    expect(exactBytes).toBe(SLACK_CONTEXT_MAX_TEXT_CHARS * 3)
    expect(exactBytes).toBeLessThanOrEqual(1_100_000)
  })

  // Oldest first: m1 (10,000), x (excluded), m2, m3, m4 (100,000 each). Newest
  // first, m4 and m3 fit, m2 does not; m1 would fit after the stop but must not
  // be kept: the kept window is contiguous. x sits between the stop and m1, so
  // an excluded message neither resets the stop nor counts as omittedEarlier.
  const stopWindow = () => ({
    m1: msg(1, MEMBER_IDS[1], 's'.repeat(10_000)),
    x: msg(2, NON_MEMBER_ID, 'n'),
    m2: msg(3, MEMBER_IDS[1], 'L'.repeat(100_000)),
    m3: msg(4, MEMBER_IDS[1], 'L'.repeat(100_000)),
    m4: msg(5, MEMBER_IDS[1], 'L'.repeat(100_000)),
  })

  it.each([
    {
      scope: 'thread' as const,
      readInput: () => input(),
      sources: (): SlackContextReadSources => {
        const { m1, x, m2, m3, m4 } = stopWindow()
        return {
          readThread: threadPages([
            [{ ts: ROOT_TS, user: MEMBER_IDS[0], text: 'r' }, m1, x, m2, m3, m4],
          ]),
        }
      },
      keptTs: [ROOT_TS, ts(4), ts(5)],
    },
    {
      scope: 'channel' as const,
      readInput: () => input({ kind: 'channel', inboundThreadTs: null }),
      sources: (): SlackContextReadSources => {
        const { m1, x, m2, m3, m4 } = stopWindow()
        return { readHistory: async () => [m4, m3, m2, x, m1] }
      },
      keptTs: [ts(4), ts(5)],
    },
  ])(
    'character stop is contiguous ($scope, B-03): once a message does not fit, no older one is kept',
    async ({ readInput, sources, keptTs }) => {
      const { requests, contextSenders } = classifier()
      const body = await readOk(readInput(), {
        ...sources(),
        contextSenders,
        userAccounts: notShown(),
      })

      expect(requests).toHaveLength(1)
      expect(body.messages.map(message => message.ts)).toEqual(keptTs)
      expect(body.omittedEarlier).toBe(2)
      expect(body.omittedOutside).toBe(1)
    }
  )

  it('classification (R20-R23): included texts kept, excluded texts dropped, a bad answer refuses the read', async () => {
    const thread = [
      { ts: ROOT_TS, user: MEMBER_IDS[0], text: 'member root' },
      msg(1, THIS_BOT_ID, 'this bot says'),
      msg(2, OTHER_EVENFIRE_BOT_ID, 'other evenfire bot says'),
      { ...msg(3, ALLOWLISTED_BOT_ID, 'allowlisted bot says'), bot_id: 'B0EXTBOT001' },
      msg(4, UNLISTED_BOT_ID, 'unlisted bot says'),
      msg(5, NON_MEMBER_ID, 'outsider says'),
      // R21: a webhook post with bot_id and no user.
      { ts: ts(6), bot_id: 'B0WEBHOOK01', text: 'webhook says' },
      msg(7, MEMBER_IDS[1], 'member says'),
    ]
    const { requests, contextSenders } = classifier()
    const body = await readOk(input(), {
      readThread: threadPages([thread]),
      contextSenders,
      userAccounts: notShown(),
    })

    expect(requests[0]!.senderIds).not.toContain('B0WEBHOOK01')
    expect(requests[0]!.senderIds).toHaveLength(7)
    expect(body.messages.map(message => [message.author, message.text])).toEqual([
      ['member', 'member root'],
      ['this_bot', 'this bot says'],
      ['evenfire_bot', 'other evenfire bot says'],
      ['external_bot', 'allowlisted bot says'],
      ['member', 'member says'],
    ])
    // Unlisted bot, outsider and webhook: excluded and counted.
    expect(body.omittedOutside).toBe(3)
    const texts = JSON.stringify(body)
    for (const dropped of ['unlisted bot says', 'outsider says', 'webhook says']) {
      expect(texts).not.toContain(dropped)
    }

    for (const [answerFor, detail] of [
      [answerWithForeignId, 'answer_id_not_sent'],
      [answerWithWrongFieldType, 'answer_shape_invalid'],
      [answerWithMissingField, 'answer_shape_invalid'],
    ] as const) {
      const refused = classifier(answerFor)
      const result = await readUnnamedSlackContext(input(), {
        readThread: threadPages([thread]),
        contextSenders: refused.contextSenders,
      })
      expect(refused.contextSenders).toHaveBeenCalledTimes(1)
      expect(result).toMatchObject({ ok: false, reason: 'sender_check_unavailable', detail })
      expect(JSON.stringify(result)).not.toContain('member says')
    }
  })

  it('notice relabel (R27-R29): only a marked Evenfire bot post becomes a notice', () => {
    const marked = (kind: string) => [{ type: 'section', block_id: `evenfire_notice:${kind}` }]
    const window = {
      root: null,
      omittedEarlier: 0,
      messages: [
        { ...msg(1, THIS_BOT_ID, 'approval card'), blocks: marked('approval_requested') },
        { ...msg(2, OTHER_EVENFIRE_BOT_ID, 'run done'), blocks: marked('workflow_run_completed') },
        { ...msg(3, MEMBER_IDS[0], 'forged'), blocks: marked('approval_decision') },
        msg(4, THIS_BOT_ID, 'pre-deploy notice'),
        { ...msg(5, THIS_BOT_ID, 'unknown kind'), blocks: marked('something_else') },
        {
          ...msg(6, ALLOWLISTED_BOT_ID, 'external forged'),
          bot_id: 'B0EXTBOT001',
          blocks: marked('workflow_event'),
        },
      ],
    }
    const body = buildUnnamedSlackContext(
      'channel',
      window,
      contextSendersAnswer([THIS_BOT_ID, OTHER_EVENFIRE_BOT_ID, MEMBER_IDS[0], ALLOWLISTED_BOT_ID]),
      new Set()
    )
    expect(body.messages.map(({ author, noticeKind }) => ({ author, noticeKind }))).toEqual([
      { author: 'evenfire_notice', noticeKind: 'approval_requested' },
      { author: 'evenfire_notice', noticeKind: 'workflow_run_completed' },
      { author: 'member', noticeKind: undefined },
      { author: 'this_bot', noticeKind: undefined },
      { author: 'this_bot', noticeKind: undefined },
      { author: 'external_bot', noticeKind: undefined },
    ])
    expect(body.messages[0]!.authorId).toBe(THIS_BOT_ID)
  })

  it('missing fields (R71): (a) absent or non-string text reads as empty; (b) no messages array and (c) no string ts refuse the read', async () => {
    // (a): a textless message stays in the window, is classified and counts 0
    // characters: with it, a message filling the whole budget is still kept.
    const body = await readOk(input(), {
      readThread: threadPages([
        [
          { ts: ROOT_TS, user: MEMBER_IDS[0] },
          msg(1, MEMBER_IDS[1], 'z'.repeat(SLACK_CONTEXT_MAX_TEXT_CHARS)),
          { ts: ts(2), user: MEMBER_IDS[2], text: 42 },
          { ts: ts(3), user: MEMBER_IDS[1], blocks: [] },
        ],
      ]),
      contextSenders: classifier().contextSenders,
    })
    expect(body.messages.map(message => [message.ts, message.text.length])).toEqual([
      [ROOT_TS, 0],
      [ts(1), SLACK_CONTEXT_MAX_TEXT_CHARS],
      [ts(2), 0],
      [ts(3), 0],
    ])
    expect(body.omittedEarlier).toBe(0)

    // (b) and (c), on both Slack methods of the adapter.
    const { adapter, readClient } = await connectedAdapter()
    const cases = [
      { ok: true },
      { ok: true, messages: [{ user: MEMBER_IDS[0], text: 'no ts' }] },
      { ok: true, messages: [{ ts: 17, user: MEMBER_IDS[0] }] },
    ]
    for (const page of cases) {
      readClient.conversations.history.mockResolvedValueOnce(page)
      readClient.conversations.replies.mockResolvedValueOnce(page)
      const channel = await readUnnamedSlackContext(
        input({ kind: 'channel', inboundThreadTs: null }),
        {
          readHistory: adapter.readHistory.bind(adapter),
          contextSenders: classifier().contextSenders,
        }
      )
      const thread = await readUnnamedSlackContext(input(), {
        readThread: adapter.readThread.bind(adapter),
        contextSenders: classifier().contextSenders,
      })
      expect(channel).toMatchObject({ ok: false, reason: 'slack_unavailable' })
      expect(thread).toMatchObject({ ok: false, reason: 'slack_unavailable' })
    }
    expect(readClient.conversations.history).toHaveBeenCalledTimes(cases.length)
    expect(readClient.conversations.replies).toHaveBeenCalledTimes(cases.length)
  })

  it('reason mapping: Slack error codes keep their names, a rate limit is rate_limited, anything else slack_unavailable', () => {
    const platform = (error: string) =>
      Object.assign(new Error(`An API error occurred: ${error}`), {
        code: 'slack_webapi_platform_error',
        data: { ok: false, error },
      })
    expect(slackContextReadFailureReason(platform('missing_scope'))).toBe('missing_scope')
    expect(slackContextReadFailureReason(platform('not_in_channel'))).toBe('not_in_channel')
    expect(slackContextReadFailureReason(platform('channel_not_found'))).toBe('channel_not_found')
    expect(slackContextReadFailureReason(platform('ratelimited'))).toBe('rate_limited')
    expect(slackContextReadFailureReason(platform('internal_error'))).toBe('slack_unavailable')
    expect(
      slackContextReadFailureReason(
        Object.assign(new Error('rate limited'), { code: 'slack_webapi_rate_limited_error' })
      )
    ).toBe('rate_limited')
    expect(
      slackContextReadFailureReason(
        Object.assign(new Error('timeout of 15000ms exceeded'), {
          code: 'slack_webapi_request_error',
        })
      )
    ).toBe('slack_unavailable')
    expect(slackContextReadFailureReason(new SlackContextReadError('host_upgrading'))).toBe(
      'host_upgrading'
    )
    expect(slackContextFailureReplyText('rate_limited', true)).toBe(
      'I could not read this conversation (rate_limited). Mention me again.'
    )
  })

  /**
   * A replies stub that serves `pages` pages of 1000 replies, each but the
   * last with a cursor (`pages` Infinity: always a cursor). It throws on call
   * 12, so a read with no page cap ends instead of looping.
   */
  function serveLongThread(replies: ReturnType<typeof vi.fn>, pages: number): void {
    let calls = 0
    replies.mockImplementation(async () => {
      calls += 1
      if (calls === 12) throw new Error('replies stub: call 12 means the page cap did not hold')
      const first = (calls - 1) * 1000 + 1
      const messages = Array.from({ length: 1000 }, (_, index) =>
        msg(first + index, MEMBER_IDS[(first + index) % 3])
      )
      return {
        ok: true,
        messages:
          calls === 1
            ? [{ ts: ROOT_TS, user: MEMBER_IDS[0], text: 'root' }, ...messages]
            : messages,
        ...(calls < pages ? { response_metadata: { next_cursor: `page-${calls + 1}` } } : {}),
      }
    })
  }

  it('a thread longer than 10 pages of 1000 fails as thread_too_long after 10 calls (Z-M5)', async () => {
    const { adapter, readClient } = await connectedAdapter()
    serveLongThread(readClient.conversations.replies, Infinity)
    const { contextSenders } = classifier()

    const result = await readUnnamedSlackContext(input({ messageTs: ts(20_000) }), {
      readThread: adapter.readThread.bind(adapter),
      contextSenders,
    })

    expect(result).toMatchObject({ ok: false, reason: 'thread_too_long' })
    // Witness and cost bound: exactly 10 pages were requested, each of 1000.
    expect(readClient.conversations.replies).toHaveBeenCalledTimes(10)
    for (const [args] of readClient.conversations.replies.mock.calls) {
      expect(args).toMatchObject({ channel: CHANNEL_ID, ts: ROOT_TS, limit: 1000 })
    }
    expect(contextSenders).not.toHaveBeenCalled()
  })

  it('a thread of exactly 10 pages is read: 10 calls and the newest N replies (Z-M5)', async () => {
    const { adapter, readClient } = await connectedAdapter()
    serveLongThread(readClient.conversations.replies, 10)
    const { contextSenders } = classifier()

    const body = await readOk(input({ messageTs: ts(20_000) }), {
      readThread: adapter.readThread.bind(adapter),
      contextSenders,
    })

    expect(readClient.conversations.replies).toHaveBeenCalledTimes(10)
    for (const [args] of readClient.conversations.replies.mock.calls) {
      expect(args).toMatchObject({ limit: 1000 })
    }
    expect(contextSenders).toHaveBeenCalledTimes(1)
    const replies = body.messages.filter(message => !message.root)
    expect(body.messages[0]).toMatchObject({ ts: ROOT_TS, root: true })
    expect(replies).toHaveLength(1000)
    expect(replies[0]!.ts).toBe(ts(9_001))
    expect(replies.at(-1)!.ts).toBe(ts(10_000))
    expect(body.omittedEarlier).toBe(9_000)
  })

  it('thread_too_long has its own reply text; the other reasons keep theirs (Z-M5)', () => {
    for (const mentioned of [true, false]) {
      const tooLong = slackContextFailureReplyText('thread_too_long', mentioned)
      expect(tooLong).toBe(
        'This thread is too long for me to read. Mention me in a new thread or in the channel.'
      )
      // The page cap is not a reply count (pages can hold fewer than the limit),
      // so the reply names no number (R2-L5).
      expect(tooLong).not.toMatch(/[0-9]/)
    }
    expect(slackContextFailureReplyText('rate_limited', true)).toBe(
      'I could not read this conversation (rate_limited). Mention me again.'
    )
    expect(slackContextFailureReplyText('rate_limited', false)).toBe(
      'I could not read this conversation (rate_limited). Send your message again.'
    )
  })

  it('a page that fails after an earlier page succeeded fails the whole read (R16)', async () => {
    const { adapter, readClient } = await connectedAdapter()
    readClient.conversations.replies
      .mockResolvedValueOnce({
        ok: true,
        messages: [{ ts: ROOT_TS, user: MEMBER_IDS[0], text: 'root' }],
        response_metadata: { next_cursor: 'page-2' },
      })
      .mockRejectedValueOnce(
        Object.assign(new Error('An API error occurred: ratelimited'), {
          code: 'slack_webapi_rate_limited_error',
        })
      )
    const { contextSenders } = classifier()
    const result = await readUnnamedSlackContext(input(), {
      readThread: adapter.readThread.bind(adapter),
      contextSenders,
    })
    expect(readClient.conversations.replies).toHaveBeenCalledTimes(2)
    expect(readClient.conversations.replies.mock.calls[1]![0]).toMatchObject({ cursor: 'page-2' })
    expect(result).toMatchObject({ ok: false, reason: 'rate_limited' })
    expect(contextSenders).not.toHaveBeenCalled()
  })

  // N at its highest and the sender bound, as numbers; the first test below
  // pins the exported constants to them.
  const HIGHEST_N = 1000
  const SENDER_BOUND = HIGHEST_N + 1

  it('the sender bound is N at its highest plus the thread root (B-02)', () => {
    expect(MAX_SLACK_CONTEXT_MAX_MESSAGES).toBe(HIGHEST_N)
    expect(SLACK_CONTEXT_MAX_SENDER_IDS).toBe(MAX_SLACK_CONTEXT_MAX_MESSAGES + 1)
  })

  it('a thread read at the highest N with a root and N replies from N + 1 distinct senders is classified in one call (R19, B-02)', async () => {
    const replies = Array.from({ length: HIGHEST_N }, (_, index) =>
      msg(index + 1, `U0S${String(index).padStart(6, '0')}`)
    )
    const { requests, contextSenders } = classifier()
    const result = await readUnnamedSlackContext(input({ maxMessages: HIGHEST_N }), {
      readThread: threadPages([[{ ts: ROOT_TS, user: 'U0ROOTONLY1' }, ...replies]]),
      contextSenders,
      userAccounts: notShown(),
    })
    expect(result).toMatchObject({ ok: true })
    expect(contextSenders).toHaveBeenCalledTimes(1)
    expect(requests[0]!.senderIds).toHaveLength(SENDER_BOUND)
    expect(requests[0]!.senderIds).toContain('U0ROOTONLY1')
  })

  it('over the sender bound makes no classification call (R19 guard)', async () => {
    // This maxMessages is above what config accepts: only a direct caller can
    // pass it. It keeps the guard pinned.
    const maxMessages = SENDER_BOUND
    const replies = Array.from({ length: maxMessages }, (_, index) =>
      msg(index + 1, `U0S${String(index).padStart(6, '0')}`)
    )
    const { requests, contextSenders } = classifier()
    const result = await readUnnamedSlackContext(input({ maxMessages }), {
      readThread: threadPages([[{ ts: ROOT_TS, user: 'U0ROOTONLY1' }, ...replies]]),
      contextSenders,
    })
    expect(result).toMatchObject({
      ok: false,
      reason: 'sender_check_unavailable',
      detail: 'distinct_senders_over_bound',
    })
    expect(contextSenders).not.toHaveBeenCalled()
    // Witness: the same thread with one reply fewer is classified, with the
    // bound's number of ids.
    const fewer = await readUnnamedSlackContext(input({ maxMessages }), {
      readThread: threadPages([[{ ts: ROOT_TS, user: 'U0ROOTONLY1' }, ...replies.slice(1)]]),
      contextSenders,
      userAccounts: notShown(),
    })
    expect(fewer.ok).toBe(true)
    expect(contextSenders).toHaveBeenCalledTimes(1)
    expect(requests[0]!.senderIds).toHaveLength(SENDER_BOUND)
  })
})

/** Ids of the X-M12 cases; none of them is in the classification directory. */
const UNLINKED_FULL_ID = 'U0FULLMEM01'
const GUEST_ID = 'U0GUEST0001'
const ULTRA_GUEST_ID = 'U0ULTRA0001'
const OTHER_TEAM_ID = 'U0OTHERTEAM'
const DELETED_ID = 'U0DELETED01'

/** A `users.info` stub that answers per id: a body, or a Slack error code to reject with. */
function serveUsers(
  info: ReturnType<typeof vi.fn>,
  answers: Record<string, object | string>
): void {
  info.mockImplementation(async (args: { user: string }) => {
    const answer = answers[args.user]
    if (answer === undefined) throw new Error(`users.info stub: no answer for ${args.user}`)
    if (typeof answer === 'string') throw platformError(answer)
    return answer
  })
}

function fullMember(): SlackContextUserAccount {
  return { teamId: WORKSPACE_ID, isBot: false, isGuest: false, isDeleted: false }
}

function manyIds(): string[] {
  return Array.from({ length: 20 }, (_, index) => `U0MANY${String(index).padStart(3, '0')}`)
}

/**
 * The WebClient rejections of a `users.info` call Slack did not answer, in the
 * shapes `@slack/web-api` 7.15 builds them (`errors.js`): HTTP 429 with a
 * `Retry-After`, a request error (timeout or network), an HTTP status error.
 * `slackContextRead.userLookupSdk.test.ts` takes each from the real client.
 */
function rateLimitedError() {
  return Object.assign(
    new Error('A rate-limit has been reached, you may retry this request in 30 seconds'),
    { code: 'slack_webapi_rate_limited_error', retryAfter: 30 }
  )
}

function requestError() {
  return Object.assign(new Error('A request error occurred: timeout of 15000ms exceeded'), {
    code: 'slack_webapi_request_error',
  })
}

function httpError(statusCode: number) {
  return Object.assign(new Error(`An HTTP protocol error occurred: statusCode = ${statusCode}`), {
    code: 'slack_webapi_http_error',
    statusCode,
    statusMessage: '',
    headers: {},
    body: '',
  })
}

/** Every `users.info` error D-R2-1 treats as "no answer", with its `slackErrorCode`. */
const UNANSWERED_ERRORS = [
  ['HTTP 429 with Retry-After', rateLimitedError, 'slack_webapi_rate_limited_error'],
  ['ratelimited', () => platformError('ratelimited'), 'ratelimited'],
  ['rate_limited', () => platformError('rate_limited'), 'rate_limited'],
  ['request error', requestError, 'slack_webapi_request_error'],
  ['HTTP 500', () => httpError(500), 'slack_webapi_http_error'],
  ['HTTP 503', () => httpError(503), 'slack_webapi_http_error'],
] as const

/** The parsed `slack_context_user_lookup_unanswered` lines a `console.warn` spy saw. */
function unansweredWarnLines(warn: {
  mock: { calls: unknown[][] }
}): Array<Record<string, unknown>> {
  const lines: Array<Record<string, unknown>> = []
  for (const [line] of warn.mock.calls) {
    if (typeof line !== 'string' || !line.startsWith('{')) continue
    const parsed = JSON.parse(line) as Record<string, unknown>
    if (parsed.msg === 'slack_context_user_lookup_unanswered') lines.push(parsed)
  }
  return lines
}

/** A promise with its settle functions, for calls whose order a test sets. */
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })
  return { promise, resolve, reject }
}

/** Lets every pending promise callback run. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await new Promise(resolve => setTimeout(resolve, 0))
}

describe('slackContextRead unlinked workspace members (X-M12)', () => {
  it('T-M12-1: a sender in workspaceMembers is kept as workspace_member; one outside it is counted', () => {
    const window = {
      root: null,
      omittedEarlier: 0,
      messages: [
        msg(1, UNLINKED_FULL_ID, 'full member says'),
        msg(2, NON_MEMBER_ID, 'outsider says'),
      ],
    }
    const body = buildUnnamedSlackContext(
      'channel',
      window,
      contextSendersAnswer([UNLINKED_FULL_ID, NON_MEMBER_ID]),
      new Set([UNLINKED_FULL_ID])
    )
    expect(body.messages.map(({ author, authorId, text }) => ({ author, authorId, text }))).toEqual(
      [{ author: 'workspace_member', authorId: UNLINKED_FULL_ID, text: 'full member says' }]
    )
    expect(body.omittedOutside).toBe(1)
    expect(JSON.stringify(body)).not.toContain('outsider says')
  })

  it('T-M12-2: only the full member of the same workspace is added; guests, another team, deleted, bot and not found are counted', async () => {
    const { adapter, readClient } = await connectedAdapter()
    serveUsers(readClient.users.info, {
      [UNLINKED_FULL_ID]: usersInfoBody(UNLINKED_FULL_ID),
      [GUEST_ID]: usersInfoBody(GUEST_ID, { is_restricted: true }),
      [ULTRA_GUEST_ID]: usersInfoBody(ULTRA_GUEST_ID, { is_ultra_restricted: true }),
      [OTHER_TEAM_ID]: usersInfoBody(OTHER_TEAM_ID, { team_id: 'T0OTHERTEAM' }),
      [DELETED_ID]: usersInfoBody(DELETED_ID, { deleted: true }),
      [UNLISTED_BOT_ID]: usersInfoBody(UNLISTED_BOT_ID, { is_bot: true }),
      [NON_MEMBER_ID]: 'user_not_found',
    })
    const userAccounts = vi.spyOn(adapter, 'readUserAccounts')
    const { contextSenders } = classifier()
    const unclassified = [
      UNLINKED_FULL_ID,
      GUEST_ID,
      ULTRA_GUEST_ID,
      OTHER_TEAM_ID,
      DELETED_ID,
      UNLISTED_BOT_ID,
      NON_MEMBER_ID,
    ]
    const thread = [
      { ts: ROOT_TS, user: MEMBER_IDS[0], text: 'member root' },
      ...unclassified.map((id, index) => msg(index + 1, id, `${id} says`)),
    ]

    const body = await readOk(input(), {
      readThread: threadPages([thread]),
      contextSenders,
      userAccounts: adapter.readUserAccounts.bind(adapter),
    })

    expect(body.messages.map(({ author, authorId }) => [author, authorId])).toEqual([
      ['member', MEMBER_IDS[0]],
      ['workspace_member', UNLINKED_FULL_ID],
    ])
    expect(body.omittedOutside).toBe(6)
    expect(contextSenders).toHaveBeenCalledTimes(1)
    // Liveness witness for "the linked member was not looked up": one lookup
    // call, with exactly the seven unclassified ids.
    expect(userAccounts).toHaveBeenCalledTimes(1)
    expect([...userAccounts.mock.calls[0]![0]].sort()).toEqual([...unclassified].sort())
    expect(readClient.users.info).toHaveBeenCalledTimes(7)
    for (const shared of slackState.instances.slice(0, 3)) {
      expect(shared.users.info).not.toHaveBeenCalled()
    }
  })

  it('T-M12-4: every sender classified by control-api makes no user lookup', async () => {
    const userAccounts = notShown()
    const { contextSenders } = classifier()
    const body = await readOk(input(), {
      readThread: threadPages([
        [
          { ts: ROOT_TS, user: MEMBER_IDS[0], text: 'member root' },
          msg(1, THIS_BOT_ID, 'bot says'),
        ],
      ]),
      contextSenders,
      userAccounts,
    })
    expect(userAccounts).not.toHaveBeenCalled()
    // Witnesses: the read classified and kept both messages.
    expect(contextSenders).toHaveBeenCalledTimes(1)
    expect(body.messages.map(message => message.author)).toEqual(['member', 'this_bot'])
  })

  it('T-M12-5: a linked sender stays member and is not looked up, even if Slack would call it a guest', async () => {
    const userAccounts = vi.fn<NonNullable<SlackContextReadSources['userAccounts']>>(
      async ids => new Map(ids.map(id => [id, { ...fullMember(), isGuest: true }] as const))
    )
    const body = await readOk(input(), {
      readThread: threadPages([
        [{ ts: ROOT_TS, user: MEMBER_IDS[0], text: 'linked guest root' }, msg(1, NON_MEMBER_ID)],
      ]),
      contextSenders: classifier().contextSenders,
      userAccounts,
    })
    expect(body.messages.map(({ author, authorId }) => [author, authorId])).toEqual([
      ['member', MEMBER_IDS[0]],
    ])
    // Witness: the lookup ran, for the other sender only.
    expect(userAccounts).toHaveBeenCalledTimes(1)
    expect(userAccounts.mock.calls[0]![0]).toEqual([NON_MEMBER_ID])
  })

  it('T-M12-6: unclassified senders and no userAccounts source refuse the read as slack_unavailable', async () => {
    const { contextSenders } = classifier()
    const result = await readUnnamedSlackContext(input(), {
      readThread: threadPages([[{ ts: ROOT_TS, user: MEMBER_IDS[0] }, msg(1, UNLINKED_FULL_ID)]]),
      contextSenders,
    })
    expect(result).toMatchObject({ ok: false, reason: 'slack_unavailable' })
    // Witness: the read got past classification.
    expect(contextSenders).toHaveBeenCalledTimes(1)
  })

  describe('T-M12-7: SlackAdapter.readUserAccounts', () => {
    it('maps each flag, answers null for user_not_found and user_not_visible, and has a key for every id', async () => {
      const { adapter, readClient } = await connectedAdapter()
      serveUsers(readClient.users.info, {
        U0FULL: usersInfoBody('U0FULL'),
        U0REST: usersInfoBody('U0REST', { is_restricted: true }),
        U0ULTRA: usersInfoBody('U0ULTRA', { is_ultra_restricted: true }),
        U0BOT: usersInfoBody('U0BOT', { is_bot: true }),
        U0GONE: usersInfoBody('U0GONE', { deleted: true }),
        U0OTHER: usersInfoBody('U0OTHER', { team_id: 'T0OTHERTEAM' }),
        U0NOTEAM: { ok: true, user: { id: 'U0NOTEAM', name: 'no team' } },
        U0NOTFOUND: 'user_not_found',
        U0HIDDEN: 'user_not_visible',
      })
      const ids = [
        'U0FULL',
        'U0REST',
        'U0ULTRA',
        'U0BOT',
        'U0GONE',
        'U0OTHER',
        'U0NOTEAM',
        'U0NOTFOUND',
        'U0HIDDEN',
      ]
      const accounts = await adapter.readUserAccounts(ids, newSlackUserLookupBudget())

      expect(Object.fromEntries(accounts)).toEqual({
        U0FULL: fullMember(),
        U0REST: { ...fullMember(), isGuest: true },
        U0ULTRA: { ...fullMember(), isGuest: true },
        U0BOT: { ...fullMember(), isBot: true },
        U0GONE: { ...fullMember(), isDeleted: true },
        U0OTHER: { ...fullMember(), teamId: 'T0OTHERTEAM' },
        U0NOTEAM: { teamId: null, isBot: false, isGuest: false, isDeleted: false },
        U0NOTFOUND: null,
        U0HIDDEN: null,
      })
      expect(readClient.users.info.mock.calls.map(([args]) => args)).toEqual(
        ids.map(user => ({ user }))
      )
      for (const shared of slackState.instances.slice(0, 3)) {
        expect(shared.users.info).not.toHaveBeenCalled()
      }
    })

    it('keeps answers for the TTL, asks again after it, and a new connection starts empty', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      try {
        vi.setSystemTime(new Date('2026-12-18T10:00:00Z'))
        const { adapter, readClient } = await connectedAdapter()
        serveUsers(readClient.users.info, {
          U0FULL: usersInfoBody('U0FULL'),
          U0NOTFOUND: 'user_not_found',
        })
        await adapter.readUserAccounts(['U0FULL', 'U0NOTFOUND'], newSlackUserLookupBudget())
        expect(readClient.users.info).toHaveBeenCalledTimes(2)

        vi.setSystemTime(Date.now() + SLACK_CONTEXT_USER_ACCOUNT_TTL_MS - 1)
        const kept = await adapter.readUserAccounts(
          ['U0FULL', 'U0NOTFOUND', 'U0FULL'],
          newSlackUserLookupBudget()
        )
        expect(Object.fromEntries(kept)).toEqual({ U0FULL: fullMember(), U0NOTFOUND: null })
        // One call per id: the second read was served from the cache.
        expect(readClient.users.info).toHaveBeenCalledTimes(2)

        vi.setSystemTime(Date.now() + 1)
        await adapter.readUserAccounts(['U0FULL'], newSlackUserLookupBudget())
        expect(readClient.users.info).toHaveBeenCalledTimes(3)

        // resetConnectionState (disconnect, then connect) empties the cache.
        await adapter.disconnect()
        await adapter.connect({ slackBotToken: 'xoxb-fixture-token' })
        const nextReadClient = slackState.instances[8]!
        serveUsers(nextReadClient.users.info, { U0FULL: usersInfoBody('U0FULL') })
        await adapter.readUserAccounts(['U0FULL'], newSlackUserLookupBudget())
        expect(nextReadClient.users.info).toHaveBeenCalledTimes(1)
      } finally {
        vi.useRealTimers()
      }
    })

    it('an unanswered id is not kept: the next call asks Slack again (S9)', async () => {
      const { adapter, readClient } = await connectedAdapter()
      readClient.users.info.mockRejectedValueOnce(platformError('ratelimited'))
      const first = await adapter.readUserAccounts(['U0FULL'], newSlackUserLookupBudget())
      expect(first.has('U0FULL')).toBe(false)
      expect(readClient.users.info).toHaveBeenCalledWith({ user: 'U0FULL' })
      serveUsers(readClient.users.info, { U0FULL: usersInfoBody('U0FULL') })
      const accounts = await adapter.readUserAccounts(['U0FULL'], newSlackUserLookupBudget())
      expect(accounts.get('U0FULL')).toEqual(fullMember())
      expect(readClient.users.info).toHaveBeenCalledTimes(2)
    })

    it(`runs at most ${SLACK_CONTEXT_USER_LOOKUP_CONCURRENCY} users.info calls at once`, async () => {
      const { adapter, readClient } = await connectedAdapter()
      const ids = manyIds()
      let inFlight = 0
      let mostInFlight = 0
      readClient.users.info.mockImplementation(async (args: { user: string }) => {
        inFlight += 1
        mostInFlight = Math.max(mostInFlight, inFlight)
        await new Promise(resolve => setTimeout(resolve, 0))
        inFlight -= 1
        return usersInfoBody(args.user)
      })
      const accounts = await adapter.readUserAccounts(ids, newSlackUserLookupBudget())
      expect(accounts.size).toBe(20)
      expect(readClient.users.info).toHaveBeenCalledTimes(20)
      expect(mostInFlight).toBe(SLACK_CONTEXT_USER_LOOKUP_CONCURRENCY)
    })

    it('an unanswered first id stops new calls, waits for the ones in flight and the read resolves (M-M12-h, S10)', async () => {
      const { adapter, readClient } = await connectedAdapter()
      const ids = manyIds()
      let settled = 0
      readClient.users.info.mockImplementation(async (args: { user: string }) => {
        if (args.user === ids[0]) throw platformError('ratelimited')
        await new Promise(resolve => setTimeout(resolve, 0))
        settled += 1
        return usersInfoBody(args.user)
      })
      const accounts = await adapter.readUserAccounts(ids, newSlackUserLookupBudget())
      const calls = readClient.users.info.mock.calls.length
      expect(calls).toBeGreaterThan(1)
      expect(calls).toBeLessThanOrEqual(SLACK_CONTEXT_USER_LOOKUP_CONCURRENCY)
      // The calls in flight were awaited before the read resolved.
      expect(settled).toBe(calls - 1)
      // Their answers have keys; the unanswered id and the ids never asked have none.
      const asked = readClient.users.info.mock.calls.map(([args]) => args.user)
      expect(asked).toEqual(ids.slice(0, calls))
      for (const id of asked.slice(1)) expect(accounts.get(id)).toEqual(fullMember())
      expect(accounts.has(ids[0]!)).toBe(false)
      for (const id of ids.slice(calls)) expect(accounts.has(id)).toBe(false)
      expect(accounts.size).toBe(calls - 1)
      // Only the answers were kept: the next read asks exactly the other ids.
      readClient.users.info.mockClear()
      serveUsers(readClient.users.info, Object.fromEntries(ids.map(id => [id, usersInfoBody(id)])))
      await adapter.readUserAccounts(ids, newSlackUserLookupBudget())
      expect(readClient.users.info.mock.calls.map(([args]) => args.user)).toEqual([
        ids[0],
        ...ids.slice(calls),
      ])
    })

    it('a user_not_found first id does not stop the lookups: every id is asked (M-M12-i)', async () => {
      const { adapter, readClient } = await connectedAdapter()
      const ids = manyIds()
      serveUsers(readClient.users.info, {
        ...Object.fromEntries(ids.map(id => [id, usersInfoBody(id)])),
        [ids[0]!]: 'user_not_found',
      })
      const accounts = await adapter.readUserAccounts(ids, newSlackUserLookupBudget())
      expect(readClient.users.info).toHaveBeenCalledTimes(20)
      expect(accounts.size).toBe(20)
      expect(accounts.get(ids[0]!)).toBeNull()
      expect(accounts.get(ids[19]!)).toEqual(fullMember())
    })

    it('a connection replaced mid-lookup rejects and keeps nothing', async () => {
      const { adapter, readClient } = await connectedAdapter()
      let answer: (() => void) | null = null
      readClient.users.info.mockImplementation(
        () =>
          new Promise(resolve => {
            answer = () => resolve(usersInfoBody('U0FULL'))
          })
      )
      const lookup = adapter.readUserAccounts(['U0FULL'], newSlackUserLookupBudget())
      await adapter.connect({ slackBotToken: 'xoxb-fixture-token' })
      expect(answer).not.toBeNull()
      answer!()
      await expect(lookup).rejects.toMatchObject({
        reason: 'slack_unavailable',
        message: 'slack_connection_replaced',
      })
      expect(readClient.users.info).toHaveBeenCalledTimes(1)
      // Nothing was kept: the new connection asks Slack.
      const nextReadClient = slackState.instances[8]!
      serveUsers(nextReadClient.users.info, { U0FULL: usersInfoBody('U0FULL') })
      await adapter.readUserAccounts(['U0FULL'], newSlackUserLookupBudget())
      expect(nextReadClient.users.info).toHaveBeenCalledTimes(1)
    })
  })
})

/**
 * C-UI1: one read asks `users.info` about at most 50 uncached senders. The
 * literal 50 is the owner's decision; the tests do not import the constant,
 * so a base without the cap fails on the call count, not on a missing export.
 */
const LOOKUP_CAP = 50

/** `count` distinct ids of unlinked senders, none of them in the classification directory. */
function crowdIds(count: number, prefix = 'U0CROWD'): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}${String(index).padStart(3, '0')}`)
}

function fullMemberBodies(ids: readonly string[]): Record<string, object> {
  return Object.fromEntries(ids.map(id => [id, usersInfoBody(id)]))
}

describe('slackContextRead users.info cap per read (C-UI1)', () => {
  it('T-UI1-1: 60 uncached ids make exactly 50 users.info calls, on the first 50 in the order given', async () => {
    const { adapter, readClient } = await connectedAdapter()
    const ids = crowdIds(60)
    serveUsers(readClient.users.info, fullMemberBodies(ids))

    const accounts = await adapter.readUserAccounts(ids, newSlackUserLookupBudget())

    // Witness: the lookups ran (50 calls, not 0), in the order given.
    expect(readClient.users.info).toHaveBeenCalledTimes(LOOKUP_CAP)
    expect(readClient.users.info.mock.calls.map(([args]) => args.user)).toEqual(
      ids.slice(0, LOOKUP_CAP)
    )
    expect([...accounts.keys()]).toEqual(ids.slice(0, LOOKUP_CAP))
    for (const id of ids.slice(0, LOOKUP_CAP)) expect(accounts.get(id)).toEqual(fullMember())
    for (const id of ids.slice(LOOKUP_CAP)) expect(accounts.has(id)).toBe(false)
  })

  it('T-UI1-2: cached answers do not count against the cap: 30 cached + 60 uncached make 50 calls and 80 keys', async () => {
    const { adapter, readClient } = await connectedAdapter()
    const cached = crowdIds(30, 'U0KEPT')
    const uncached = crowdIds(60)
    serveUsers(readClient.users.info, fullMemberBodies([...cached, ...uncached]))
    await adapter.readUserAccounts(cached, newSlackUserLookupBudget())
    expect(readClient.users.info).toHaveBeenCalledTimes(30)
    readClient.users.info.mockClear()

    // The cached ids come first: a cap that counted them would ask only 20.
    const accounts = await adapter.readUserAccounts(
      [...cached, ...uncached],
      newSlackUserLookupBudget()
    )

    expect(readClient.users.info).toHaveBeenCalledTimes(LOOKUP_CAP)
    expect(readClient.users.info.mock.calls.map(([args]) => args.user)).toEqual(
      uncached.slice(0, LOOKUP_CAP)
    )
    expect(accounts.size).toBe(30 + LOOKUP_CAP)
    expect([...accounts.keys()].sort()).toEqual(
      [...cached, ...uncached.slice(0, LOOKUP_CAP)].sort()
    )
    for (const id of uncached.slice(LOOKUP_CAP)) expect(accounts.has(id)).toBe(false)
  })

  it('T-UI1-3: a channel read with 55 unresolved full members keeps the 50 newest senders and counts the 5 oldest', async () => {
    const { adapter, readClient } = await connectedAdapter()
    const senders = crowdIds(55)
    serveUsers(readClient.users.info, fullMemberBodies(senders))
    const userAccounts = vi.spyOn(adapter, 'readUserAccounts')
    // Sender i posts message i (oldest first); sender 0 also posts the newest
    // message, so it ranks first by its newest message, not by first appearance.
    const oldestFirst = [
      ...senders.map((id, index) => msg(index + 1, id, `${id} says`)),
      msg(100, senders[0]!, `${senders[0]} again`),
    ]
    const mention = msg(200, MEMBER_IDS[0], 'the mention')
    const readHistory = vi.fn<NonNullable<SlackContextReadSources['readHistory']>>(async () =>
      [mention, ...oldestFirst].reverse()
    )

    const body = await readOk(
      input({ kind: 'channel', inboundThreadTs: null, messageTs: mention.ts }),
      {
        readHistory,
        contextSenders: classifier().contextSenders,
        userAccounts: adapter.readUserAccounts.bind(adapter),
      }
    )

    const newestFirst = [senders[0]!, ...senders.slice(1).reverse()]
    expect(userAccounts).toHaveBeenCalledTimes(1)
    expect(userAccounts.mock.calls[0]![0]).toEqual(newestFirst)
    expect(readClient.users.info.mock.calls.map(([args]) => args.user)).toEqual(
      newestFirst.slice(0, LOOKUP_CAP)
    )
    const omitted = newestFirst.slice(LOOKUP_CAP)
    expect(omitted).toEqual([senders[5], senders[4], senders[3], senders[2], senders[1]])
    // Witness: the kept rows, every one an unlinked full member among the 50.
    expect(body.messages).toHaveLength(LOOKUP_CAP + 1)
    expect(new Set(body.messages.map(message => message.author))).toEqual(
      new Set(['workspace_member'])
    )
    expect(new Set(body.messages.map(message => message.authorId))).toEqual(
      new Set(newestFirst.slice(0, LOOKUP_CAP))
    )
    expect(body.omittedOutside).toBe(5)
    for (const id of omitted) expect(JSON.stringify(body)).not.toContain(`${id} says`)
  })

  /** A thread whose root is from an unlinked full member seen only in the root, with `repliers` replies. */
  async function rootOnlyThreadRead(repliers: number) {
    const { adapter, readClient } = await connectedAdapter()
    const rootSender = 'U0ROOTONLY1'
    const replySenders = crowdIds(repliers)
    serveUsers(readClient.users.info, fullMemberBodies([rootSender, ...replySenders]))
    const userAccounts = vi.spyOn(adapter, 'readUserAccounts')
    const thread = [
      { ts: ROOT_TS, user: rootSender, text: 'root says' },
      ...replySenders.map((id, index) => msg(index + 1, id, `${id} says`)),
    ]

    const body = await readOk(input(), {
      readThread: threadPages([thread]),
      contextSenders: classifier().contextSenders,
      userAccounts: adapter.readUserAccounts.bind(adapter),
    })
    return { body, readClient, rootSender, replySenders, userAccounts }
  }

  it("T-UI1-3b: a thread read asks about the root's sender first, so the cap leaves out the oldest repliers", async () => {
    const { body, readClient, rootSender, replySenders, userAccounts } =
      await rootOnlyThreadRead(51)

    const rootFirst = [rootSender, ...[...replySenders].reverse()]
    expect(userAccounts).toHaveBeenCalledTimes(1)
    expect(userAccounts.mock.calls[0]![0]).toEqual(rootFirst)
    expect(readClient.users.info).toHaveBeenCalledTimes(LOOKUP_CAP)
    expect(readClient.users.info.mock.calls.map(([args]) => args.user)).toEqual(
      rootFirst.slice(0, LOOKUP_CAP)
    )
    // Witness: the root is kept with the 49 newest repliers; the 2 oldest
    // repliers are past the cap and counted.
    expect(body.messages[0]).toMatchObject({ authorId: rootSender, text: 'root says', root: true })
    expect(body.messages.slice(1).map(message => message.authorId)).toEqual(replySenders.slice(2))
    expect(body.omittedOutside).toBe(2)
    for (const id of replySenders.slice(0, 2))
      expect(JSON.stringify(body)).not.toContain(`${id} says`)
  })

  it("S14 R2-L4 repro: with 60 repliers the root's sender is still asked and kept", async () => {
    const { body, readClient, rootSender, replySenders } = await rootOnlyThreadRead(60)

    expect(readClient.users.info).toHaveBeenCalledTimes(LOOKUP_CAP)
    expect(readClient.users.info.mock.calls[0]![0]).toEqual({ user: rootSender })
    // Witness: the body rows, root first.
    expect(body.messages[0]).toMatchObject({ authorId: rootSender, root: true })
    expect(body.messages).toHaveLength(LOOKUP_CAP)
    expect(body.messages.slice(1).map(message => message.authorId)).toEqual(replySenders.slice(11))
    expect(body.omittedOutside).toBe(11)
  })

  it('S15 a root sender that also replies is listed once, first', async () => {
    const { adapter, readClient } = await connectedAdapter()
    const rootSender = 'U0ROOTREPLY'
    const others = crowdIds(3)
    serveUsers(readClient.users.info, fullMemberBodies([rootSender, ...others]))
    const userAccounts = vi.spyOn(adapter, 'readUserAccounts')

    await readOk(input(), {
      readThread: threadPages([
        [
          { ts: ROOT_TS, user: rootSender, text: 'root says' },
          msg(1, others[0]!, 'first reply'),
          msg(2, rootSender, 'root sender replies'),
          msg(3, others[1]!, 'third reply'),
          msg(4, others[2]!, 'newest reply'),
        ],
      ]),
      contextSenders: classifier().contextSenders,
      userAccounts: adapter.readUserAccounts.bind(adapter),
    })

    expect(userAccounts).toHaveBeenCalledTimes(1)
    // Witness: the other senders follow, newest first.
    expect(userAccounts.mock.calls[0]![0]).toEqual([rootSender, others[2], others[1], others[0]])
  })
})

describe('slackContextRead sender kinds through the real adapter (C-UI1 battery)', () => {
  it('T-UI1-5: one window with every sender kind keeps or counts each message by its kind', async () => {
    const { adapter, readClient } = await connectedAdapter()
    serveUsers(readClient.users.info, {
      [UNLINKED_FULL_ID]: usersInfoBody(UNLINKED_FULL_ID),
      [GUEST_ID]: usersInfoBody(GUEST_ID, { is_restricted: true }),
      [ULTRA_GUEST_ID]: usersInfoBody(ULTRA_GUEST_ID, { is_ultra_restricted: true }),
      [OTHER_TEAM_ID]: usersInfoBody(OTHER_TEAM_ID, { team_id: 'T0OTHERTEAM' }),
      [DELETED_ID]: usersInfoBody(DELETED_ID, { deleted: true }),
      [UNLISTED_BOT_ID]: usersInfoBody(UNLISTED_BOT_ID, { is_bot: true }),
      [NON_MEMBER_ID]: 'user_not_found',
    })
    const userAccounts = vi.spyOn(adapter, 'readUserAccounts')
    const oldestFirst = [
      msg(1, MEMBER_IDS[0], 'linked says'),
      msg(2, UNLINKED_FULL_ID, 'full member says'),
      msg(3, GUEST_ID, 'guest says'),
      msg(4, ULTRA_GUEST_ID, 'single-channel guest says'),
      msg(5, OTHER_TEAM_ID, 'slack connect says'),
      msg(6, DELETED_ID, 'deleted says'),
      msg(7, UNLISTED_BOT_ID, 'unlisted bot says'),
      { ...msg(8, ALLOWLISTED_BOT_ID, 'allowlisted bot post'), bot_id: 'B0EXTBOT001' },
      msg(9, ALLOWLISTED_BOT_ID, 'allowlisted id without bot_id'),
      msg(10, NON_MEMBER_ID, 'not found says'),
    ]
    const mention = msg(20, MEMBER_IDS[1], 'the mention')
    const { contextSenders } = classifier()

    const body = await readOk(
      input({ kind: 'channel', inboundThreadTs: null, messageTs: mention.ts }),
      {
        readHistory: async () => [mention, ...oldestFirst].reverse(),
        contextSenders,
        userAccounts: adapter.readUserAccounts.bind(adapter),
      }
    )

    // Witness: the kept rows exist, one per included kind.
    expect(body.messages.map(({ author, authorId, text }) => [author, authorId, text])).toEqual([
      ['member', MEMBER_IDS[0], 'linked says'],
      ['workspace_member', UNLINKED_FULL_ID, 'full member says'],
      ['external_bot', ALLOWLISTED_BOT_ID, 'allowlisted bot post'],
    ])
    // Guest, single-channel guest, Slack Connect, deleted, unlisted bot,
    // allowlisted id without bot_id, user_not_found.
    expect(body.omittedOutside).toBe(7)
    const serialized = JSON.stringify(body)
    for (const text of [
      'guest says',
      'single-channel guest says',
      'slack connect says',
      'deleted says',
      'unlisted bot says',
      'allowlisted id without bot_id',
      'not found says',
    ]) {
      expect(serialized).not.toContain(text)
    }
    // Witness for "classified senders are not looked up": one lookup, with
    // exactly the unclassified ids, newest first.
    expect(contextSenders).toHaveBeenCalledTimes(1)
    expect(userAccounts).toHaveBeenCalledTimes(1)
    expect(userAccounts.mock.calls[0]![0]).toEqual([
      NON_MEMBER_ID,
      UNLISTED_BOT_ID,
      DELETED_ID,
      OTHER_TEAM_ID,
      ULTRA_GUEST_ID,
      GUEST_ID,
      UNLINKED_FULL_ID,
    ])
    expect(readClient.users.info).toHaveBeenCalledTimes(7)
  })

  it('T-UI1-6: a users.info answer with ok true and no user object fails the read as slack_unavailable', async () => {
    const { adapter, readClient } = await connectedAdapter()
    serveUsers(readClient.users.info, {
      [UNLINKED_FULL_ID]: usersInfoBody(UNLINKED_FULL_ID),
      [GUEST_ID]: { ok: true },
    })
    const result = await readUnnamedSlackContext(input(), {
      readThread: threadPages([
        [
          { ts: ROOT_TS, user: MEMBER_IDS[0], text: 'member root' },
          msg(1, UNLINKED_FULL_ID, 'full member says'),
          msg(2, GUEST_ID, 'shapeless says'),
        ],
      ]),
      contextSenders: classifier().contextSenders,
      userAccounts: adapter.readUserAccounts.bind(adapter),
    })

    expect(result).toMatchObject({
      ok: false,
      reason: 'slack_unavailable',
      detail: 'users_info_shape_invalid',
    })
    expect(result).not.toHaveProperty('channelContext')
    // Witness: the lookup reached the shapeless answer.
    expect(readClient.users.info).toHaveBeenCalledWith({ user: GUEST_ID })
  })

  /** A thread with a linked root, a well-formed unlinked member and the sender `GUEST_ID`. */
  function shapeSources(adapter: SlackAdapter) {
    return {
      readThread: threadPages([
        [
          { ts: ROOT_TS, user: MEMBER_IDS[0], text: 'member root' },
          msg(1, UNLINKED_FULL_ID, 'full member says'),
          msg(2, GUEST_ID, 'malformed says'),
        ],
      ]),
      contextSenders: classifier().contextSenders,
      userAccounts: adapter.readUserAccounts.bind(adapter),
    }
  }

  function callsFor(info: ReturnType<typeof vi.fn>, id: string): number {
    return info.mock.calls.filter(([args]) => (args as { user: string }).user === id).length
  }

  it.each([
    ['an empty array', []],
    ['an array holding a user', [usersInfoBody(GUEST_ID).user]],
    ['null', null],
    ['a string', GUEST_ID],
    ['a number', 1],
    ['a boolean', true],
  ])(
    'S1 a users.info user that is %s fails the read as users_info_shape_invalid and is not kept',
    async (_name, user) => {
      const { adapter, readClient } = await connectedAdapter()
      serveUsers(readClient.users.info, {
        [UNLINKED_FULL_ID]: usersInfoBody(UNLINKED_FULL_ID),
        [GUEST_ID]: { ok: true, user },
      })

      for (const read of [1, 2]) {
        const result = await readUnnamedSlackContext(input(), shapeSources(adapter))
        expect(result).toMatchObject({
          ok: false,
          reason: 'slack_unavailable',
          detail: 'users_info_shape_invalid',
        })
        expect(JSON.stringify(result)).not.toContain('malformed says')
        // Not kept: every read asks Slack about the id again.
        expect(callsFor(readClient.users.info, GUEST_ID)).toBe(read)
      }
      // Witness: the well-formed sibling of the same read was answered.
      expect(readClient.users.info).toHaveBeenCalledWith({ user: UNLINKED_FULL_ID })
    }
  )

  it.each(
    ['is_bot', 'is_restricted', 'is_ultra_restricted', 'deleted'].flatMap(flag =>
      [
        ['"true"', 'true'] as const,
        ['1', 1] as const,
        ['null', null] as const,
        ['{}', {}] as const,
      ].map(([label, value]) => [flag, label, value] as const)
    )
  )('S2 a present %s that is %s fails the read', async (flag, _label, value) => {
    const { adapter, readClient } = await connectedAdapter()
    const body = usersInfoBody(GUEST_ID)
    serveUsers(readClient.users.info, {
      [UNLINKED_FULL_ID]: usersInfoBody(UNLINKED_FULL_ID),
      [GUEST_ID]: { ...body, user: { ...body.user, [flag]: value } },
    })

    for (const read of [1, 2]) {
      const result = await readUnnamedSlackContext(input(), shapeSources(adapter))
      expect(result).toMatchObject({
        ok: false,
        reason: 'slack_unavailable',
        detail: 'users_info_shape_invalid',
      })
      expect(JSON.stringify(result)).not.toContain('malformed says')
      // Witness and "not kept": each read asked Slack about the id.
      expect(callsFor(readClient.users.info, GUEST_ID)).toBe(read)
    }
  })

  it('S3 a user with only id and team_id reads every flag as not set: a workspace member', async () => {
    const { adapter, readClient } = await connectedAdapter()
    serveUsers(readClient.users.info, {
      [UNLINKED_FULL_ID]: usersInfoBody(UNLINKED_FULL_ID),
      [GUEST_ID]: { ok: true, user: { id: GUEST_ID, team_id: WORKSPACE_ID } },
    })

    const body = await readOk(input(), shapeSources(adapter))

    expect(body.messages.map(({ author, authorId, text }) => [author, authorId, text])).toEqual([
      ['member', MEMBER_IDS[0], 'member root'],
      ['workspace_member', UNLINKED_FULL_ID, 'full member says'],
      ['workspace_member', GUEST_ID, 'malformed says'],
    ])
    expect(readClient.users.info).toHaveBeenCalledWith({ user: GUEST_ID })
  })
})

/**
 * D-R2-1 (R2-M1): a sender whose `users.info` call Slack did not answer is not
 * checked on this read: excluded, counted and logged once. Every other failure
 * still fails the read, and wins over an unanswered call in either order.
 */
describe('slackContextRead users.info without an answer (D-R2-1)', () => {
  const NO_ANSWER_ID = 'U0NOANSWER1'

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each(UNANSWERED_ERRORS)(
    'S4 a sender whose users.info got no answer is counted and the read goes on (%s)',
    async (_name, error) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { adapter, readClient } = await connectedAdapter()
      readClient.users.info.mockImplementation(async (args: { user: string }) => {
        if (args.user === NO_ANSWER_ID) throw error()
        return usersInfoBody(args.user)
      })
      const thread = [
        { ts: ROOT_TS, user: MEMBER_IDS[0], text: 'member root' },
        msg(1, UNLINKED_FULL_ID, 'full member says'),
        msg(2, NO_ANSWER_ID, 'unchecked says'),
      ]

      const body = await readOk(input(), {
        readThread: threadPages([thread]),
        contextSenders: classifier().contextSenders,
        userAccounts: adapter.readUserAccounts.bind(adapter),
      })

      expect(body.messages.map(({ author, authorId }) => [author, authorId])).toEqual([
        ['member', MEMBER_IDS[0]],
        ['workspace_member', UNLINKED_FULL_ID],
      ])
      expect(body.omittedOutside).toBe(1)
      expect(JSON.stringify(body)).not.toContain('unchecked says')
      // Witness: Slack was asked about the unanswered sender.
      expect(readClient.users.info).toHaveBeenCalledWith({ user: NO_ANSWER_ID })
    }
  )

  it('S4 every lookup unanswered: the read goes on with every unresolved sender counted', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { adapter, readClient } = await connectedAdapter()
    readClient.users.info.mockRejectedValue(rateLimitedError())
    const thread = [
      { ts: ROOT_TS, user: MEMBER_IDS[0], text: 'member root' },
      msg(1, UNLINKED_FULL_ID, 'full member says'),
      msg(2, NO_ANSWER_ID, 'unchecked says'),
    ]

    const body = await readOk(input(), {
      readThread: threadPages([thread]),
      contextSenders: classifier().contextSenders,
      userAccounts: adapter.readUserAccounts.bind(adapter),
    })

    expect(body.messages.map(({ author, authorId }) => [author, authorId])).toEqual([
      ['member', MEMBER_IDS[0]],
    ])
    expect(body.messages[0]!.root).toBe(true)
    expect(body.omittedOutside).toBe(2)
    expect(readClient.users.info).toHaveBeenCalledWith({ user: NO_ANSWER_ID })
    expect(readClient.users.info).toHaveBeenCalledWith({ user: UNLINKED_FULL_ID })
  })

  const READ_FAILING_ERRORS = [
    [
      'HTTP 429 without a valid Retry-After',
      () => new Error('Retry header did not contain a valid timeout.'),
      'slack_unavailable',
    ],
    ['HTTP 404', () => httpError(404), 'slack_unavailable'],
    [
      'an HTTP error without statusCode',
      () =>
        Object.assign(new Error('An HTTP protocol error occurred'), {
          code: 'slack_webapi_http_error',
        }),
      'slack_unavailable',
    ],
    ['internal_error', () => platformError('internal_error'), 'slack_unavailable'],
    ['fatal_error', () => platformError('fatal_error'), 'slack_unavailable'],
    ['service_unavailable', () => platformError('service_unavailable'), 'slack_unavailable'],
    ['request_timeout', () => platformError('request_timeout'), 'slack_unavailable'],
    ['missing_scope', () => platformError('missing_scope'), 'missing_scope'],
    ['invalid_auth', () => platformError('invalid_auth'), 'slack_unavailable'],
    ['a plain Error', () => new Error('boom'), 'slack_unavailable'],
  ] as const

  it.each(READ_FAILING_ERRORS)(
    'S6 every other users.info failure fails the read (%s)',
    async (_name, error, reason) => {
      const { adapter, readClient } = await connectedAdapter()
      readClient.users.info.mockImplementation(async (args: { user: string }) => {
        if (args.user === NO_ANSWER_ID) throw error()
        return usersInfoBody(args.user)
      })
      const result = await readUnnamedSlackContext(input(), {
        readThread: threadPages([
          [
            { ts: ROOT_TS, user: MEMBER_IDS[0], text: 'member root' },
            msg(1, UNLINKED_FULL_ID, 'full member says'),
            msg(2, NO_ANSWER_ID, 'failing says'),
          ],
        ]),
        contextSenders: classifier().contextSenders,
        userAccounts: adapter.readUserAccounts.bind(adapter),
      })

      expect(result).toMatchObject({ ok: false, reason })
      expect(result).not.toHaveProperty('channelContext')
      expect(readClient.users.info).toHaveBeenCalledWith({ user: NO_ANSWER_ID })
    }
  )

  it.each(['unanswered first', 'read-failing first'] as const)(
    'S7 a read-failing lookup wins over an unanswered one (%s)',
    async order => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { adapter, readClient } = await connectedAdapter()
      const calls = new Map<string, ReturnType<typeof deferred<object>>>()
      readClient.users.info.mockImplementation((args: { user: string }) => {
        const call = deferred<object>()
        calls.set(args.user, call)
        return call.promise
      })
      const missingScope = platformError('missing_scope')
      const lookup = adapter.readUserAccounts(
        ['U0LIMITED01', 'U0NOSCOPE01'],
        newSlackUserLookupBudget()
      )
      const outcome = lookup.then(
        () => 'resolved',
        error => error
      )
      await settle()
      expect(readClient.users.info).toHaveBeenCalledTimes(2)
      if (order === 'unanswered first') {
        calls.get('U0LIMITED01')!.reject(rateLimitedError())
        await settle()
        calls.get('U0NOSCOPE01')!.reject(missingScope)
      } else {
        calls.get('U0NOSCOPE01')!.reject(missingScope)
        await settle()
        calls.get('U0LIMITED01')!.reject(rateLimitedError())
      }
      expect(await outcome).toBe(missingScope)
      // The unanswered call was still logged, before the rejection.
      expect(unansweredWarnLines(warn)).toHaveLength(1)
    }
  )

  it('S8 an unanswered call on a replaced connection fails the read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { adapter, readClient } = await connectedAdapter()
    const call = deferred<object>()
    readClient.users.info.mockImplementation(() => call.promise)
    const lookup = adapter.readUserAccounts(['U0FULL'], newSlackUserLookupBudget())
    await adapter.connect({ slackBotToken: 'xoxb-fixture-token' })
    call.reject(rateLimitedError())
    await expect(lookup).rejects.toMatchObject({
      reason: 'slack_unavailable',
      message: 'slack_connection_replaced',
    })
    expect(readClient.users.info).toHaveBeenCalledTimes(1)
    expect(unansweredWarnLines(warn)).toEqual([])
    // Nothing was kept: the new connection asks Slack.
    const nextReadClient = slackState.instances[8]!
    serveUsers(nextReadClient.users.info, { U0FULL: usersInfoBody('U0FULL') })
    const accounts = await adapter.readUserAccounts(['U0FULL'], newSlackUserLookupBudget())
    expect(nextReadClient.users.info).toHaveBeenCalledTimes(1)
    expect(accounts.get('U0FULL')).toEqual(fullMember())
  })

  it('S10 the cap and an unanswered call together: no key past the cap or after the stop', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { adapter, readClient } = await connectedAdapter()
    const ids = crowdIds(60)
    readClient.users.info.mockImplementation(async (args: { user: string }) => {
      if (args.user === ids[0]) throw requestError()
      await new Promise(resolve => setTimeout(resolve, 0))
      return usersInfoBody(args.user)
    })

    const accounts = await adapter.readUserAccounts(ids, newSlackUserLookupBudget())

    const asked = readClient.users.info.mock.calls.map(([args]) => args.user)
    expect(asked.length).toBeGreaterThan(1)
    expect(asked).toEqual(ids.slice(0, asked.length))
    for (const id of asked.slice(1)) expect(accounts.get(id)).toEqual(fullMember())
    expect([...accounts.keys()].sort()).toEqual(asked.slice(1).sort())
    expect(unansweredWarnLines(warn)).toEqual([
      expect.objectContaining({
        asked: asked.length,
        unanswered: 1,
        notAsked: 60 - asked.length,
        errorCodes: 'slack_webapi_request_error',
      }),
    ])
  })

  it('S11 one warn line per read with unanswered senders, with counts and codes only', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { adapter, readClient } = await connectedAdapter()
    const failures: Record<string, () => Error> = {
      U0LIMITED01: rateLimitedError,
      U0TIMEOUT01: requestError,
      U0GATEWAY01: () => httpError(503),
      U0LIMITED02: rateLimitedError,
    }
    readClient.users.info.mockImplementation(async (args: { user: string }) => {
      const failure = failures[args.user]
      if (failure) throw failure()
      return usersInfoBody(args.user)
    })
    const ids = Object.keys(failures)
    const texts = ids.map(id => `${id} secret words`)

    const body = await readOk(input(), {
      readThread: threadPages([
        [
          { ts: ROOT_TS, user: MEMBER_IDS[0], text: 'member root' },
          ...ids.map((id, index) => msg(index + 1, id, texts[index])),
        ],
      ]),
      contextSenders: classifier().contextSenders,
      userAccounts: adapter.readUserAccounts.bind(adapter),
    })

    expect(body.omittedOutside).toBe(4)
    const lines = unansweredWarnLines(warn)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      level: 'warn',
      msg: 'slack_context_user_lookup_unanswered',
      asked: 4,
      unanswered: 4,
      notAsked: 0,
      errorCodes:
        'slack_webapi_http_error,slack_webapi_rate_limited_error,slack_webapi_request_error',
    })
    const raw = JSON.stringify(lines[0])
    for (const id of [...ids, MEMBER_IDS[0]]) expect(raw).not.toContain(id)
    for (const text of [...texts, 'member root']) expect(raw).not.toContain(text)
    expect(raw).not.toContain('xoxb-fixture-token')

    // A read with only answers writes no such line.
    warn.mockClear()
    serveUsers(readClient.users.info, { U0FULL: usersInfoBody('U0FULL') })
    const accounts = await adapter.readUserAccounts(['U0FULL'], newSlackUserLookupBudget())
    // Witness: the lookup ran and answered.
    expect(accounts.get('U0FULL')).toEqual(fullMember())
    expect(readClient.users.info).toHaveBeenCalledWith({ user: 'U0FULL' })
    expect(unansweredWarnLines(warn)).toEqual([])
  })
})

/**
 * R2-L1: Slack answers `users.info` for Slackbot with the workspace's team and
 * `is_bot: false`, so a lookup would make it a workspace member and keep its
 * text. A context read never looks it up.
 */
describe('slackContextRead Slackbot is never looked up (R2-L1)', () => {
  const SLACKBOT = 'USLACKBOT'

  it('S12 USLACKBOT is never looked up: with another unresolved sender, and alone', async () => {
    const { adapter, readClient } = await connectedAdapter()
    // The stub would answer Slackbot as a full member of the workspace.
    serveUsers(readClient.users.info, {
      [SLACKBOT]: usersInfoBody(SLACKBOT),
      [UNLINKED_FULL_ID]: usersInfoBody(UNLINKED_FULL_ID),
    })
    const userAccounts = vi.fn(adapter.readUserAccounts.bind(adapter))

    const withOther = await readOk(input(), {
      readThread: threadPages([
        [
          { ts: ROOT_TS, user: MEMBER_IDS[0], text: 'member root' },
          msg(1, UNLINKED_FULL_ID, 'full member says'),
          msg(2, SLACKBOT, 'slackbot says'),
        ],
      ]),
      contextSenders: classifier().contextSenders,
      userAccounts,
    })

    expect(userAccounts).toHaveBeenCalledTimes(1)
    expect(userAccounts.mock.calls[0]![0]).toEqual([UNLINKED_FULL_ID])
    // Witness: the other sender was looked up and kept.
    expect(readClient.users.info).toHaveBeenCalledWith({ user: UNLINKED_FULL_ID })
    expect(readClient.users.info).not.toHaveBeenCalledWith({ user: SLACKBOT })
    expect(withOther.messages.map(({ authorId }) => authorId)).toEqual([
      MEMBER_IDS[0],
      UNLINKED_FULL_ID,
    ])
    expect(JSON.stringify(withOther)).not.toContain('slackbot says')
    expect(withOther.omittedOutside).toBe(1)

    const alone = vi.fn(notShown())
    const { contextSenders } = classifier()
    const onlySlackbot = await readUnnamedSlackContext(input(), {
      readThread: threadPages([
        [
          { ts: ROOT_TS, user: MEMBER_IDS[0], text: 'member root' },
          msg(1, SLACKBOT, 'slackbot says'),
        ],
      ]),
      contextSenders,
      userAccounts: alone,
    })

    expect(onlySlackbot.ok).toBe(true)
    if (!onlySlackbot.ok) throw new Error('unreachable')
    expect(alone).not.toHaveBeenCalled()
    // Witness: the read classified its senders and kept the linked root.
    expect(contextSenders).toHaveBeenCalledTimes(1)
    expect(
      onlySlackbot.channelContext.messages.map(({ authorId, text }) => [authorId, text])
    ).toEqual([[MEMBER_IDS[0], 'member root']])
    expect(onlySlackbot.channelContext.omittedOutside).toBe(1)
    expect(JSON.stringify(onlySlackbot)).not.toContain('slackbot says')
  })

  it('S13 a thread whose root is from USLACKBOT keeps no root and counts it', async () => {
    const { adapter, readClient } = await connectedAdapter()
    serveUsers(readClient.users.info, { [SLACKBOT]: usersInfoBody(SLACKBOT) })

    const body = await readOk(input(), {
      readThread: threadPages([
        [
          { ts: ROOT_TS, user: SLACKBOT, text: 'slackbot root' },
          msg(1, MEMBER_IDS[0], 'member reply'),
        ],
      ]),
      contextSenders: classifier().contextSenders,
      userAccounts: adapter.readUserAccounts.bind(adapter),
    })

    // Witness: the linked member's reply is kept.
    expect(body.messages.map(({ authorId, text }) => [authorId, text])).toEqual([
      [MEMBER_IDS[0], 'member reply'],
    ])
    expect(body.messages.some(message => message.root === true)).toBe(false)
    expect(body.omittedOutside).toBe(1)
    expect(JSON.stringify(body)).not.toContain('slackbot root')
    expect(readClient.users.info).not.toHaveBeenCalled()
  })
})

describe('slackContextRead allowlisted bots need a bot post (X-L1 a)', () => {
  it('T-L1a-1: an allowlisted id is external_bot on a post with bot_id and counted on one without', () => {
    const window = {
      root: null,
      omittedEarlier: 0,
      messages: [
        { ...msg(1, ALLOWLISTED_BOT_ID, 'bot post'), bot_id: 'B0EXTBOT001' },
        msg(2, ALLOWLISTED_BOT_ID, 'human-looking post'),
        { ...msg(3, ALLOWLISTED_BOT_ID, 'empty bot_id'), bot_id: '' },
      ],
    }
    const body = buildUnnamedSlackContext(
      'channel',
      window,
      contextSendersAnswer([ALLOWLISTED_BOT_ID]),
      new Set()
    )
    // The first message is the liveness witness: the allowlisted id is read.
    expect(body.messages.map(({ author, text }) => [author, text])).toEqual([
      ['external_bot', 'bot post'],
    ])
    expect(body.omittedOutside).toBe(2)
  })

  it('T-L1a-2: an allowlisted id on a post without bot_id is not looked up', async () => {
    const userAccounts = notShown()
    const body = await readOk(input(), {
      readThread: threadPages([
        [
          { ts: ROOT_TS, user: MEMBER_IDS[0], text: 'member root' },
          msg(1, ALLOWLISTED_BOT_ID, 'human-looking post'),
          msg(2, NON_MEMBER_ID, 'outsider says'),
        ],
      ]),
      contextSenders: classifier().contextSenders,
      userAccounts,
    })
    // Witness: the lookup ran, for the other unclassified sender only.
    expect(userAccounts).toHaveBeenCalledTimes(1)
    expect(userAccounts.mock.calls[0]![0]).toEqual([NON_MEMBER_ID])
    expect(body.messages.map(message => message.author)).toEqual(['member'])
    expect(body.omittedOutside).toBe(2)
  })

  it('T-L1a-3: a linked member or this bot also allowlisted stays itself without bot_id; an allowlisted root without bot_id is counted', () => {
    const allowlistedAll = {
      members: [MEMBER_IDS[0]],
      thisBot: THIS_BOT_ID,
      evenfireBots: [],
      readableExternalBots: [MEMBER_IDS[0], THIS_BOT_ID, ALLOWLISTED_BOT_ID],
    }
    const body = buildUnnamedSlackContext(
      'thread',
      {
        root: { ts: ROOT_TS, user: ALLOWLISTED_BOT_ID, text: 'allowlisted root' },
        omittedEarlier: 0,
        messages: [msg(1, MEMBER_IDS[0], 'member says'), msg(2, THIS_BOT_ID, 'bot says')],
      },
      contextSendersAnswer([MEMBER_IDS[0], THIS_BOT_ID, ALLOWLISTED_BOT_ID], allowlistedAll),
      new Set()
    )
    expect(body.messages.map(({ author, text }) => [author, text])).toEqual([
      ['member', 'member says'],
      ['this_bot', 'bot says'],
    ])
    expect(body.omittedOutside).toBe(1)
    expect(JSON.stringify(body)).not.toContain('allowlisted root')
  })
})
