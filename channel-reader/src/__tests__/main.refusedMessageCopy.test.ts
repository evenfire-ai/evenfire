import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { TelegramAdapter } from '../channels/telegram'
import type { SlackMessageHandoff, TeamsMessageHandoff } from '../handoffServer'
import { ChannelReader } from '../main'
import { RPCClient } from '../rpcClient'
import {
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
} from '../testSupport/channelAdapterBinding'
import type { ChannelAdapter } from '../types'

/**
 * The copy of a message that channel-reader sends with its authorization request.
 * Every message is built by the real hand-off code (Slack, Teams) or by the real
 * TelegramAdapter, and every body is the one the real RPCClient hands to `fetch`.
 * Only `fetch`, grammy's Bot, two Telegram timings and the Slack and Teams adapters
 * are replaced.
 */

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const grammy = vi.hoisted(() => ({
  instances: [] as Array<{ on: ReturnType<typeof vi.fn> }>,
}))

vi.mock('grammy', () => ({
  // A constructor, so `new Bot()` works; start() calls onStart so the adapter connects.
  Bot: vi.fn().mockImplementation(function () {
    const instance = {
      on: vi.fn(),
      catch: vi.fn(),
      start: vi.fn(function (opts?: {
        onStart?: (info: { username: string; id: number }) => void
      }) {
        opts?.onStart?.({ username: 'bot_a', id: 1001 })
        return Promise.resolve()
      }),
      stop: vi.fn().mockResolvedValue(undefined),
      api: { sendMessage: vi.fn().mockResolvedValue({ message_id: 1 }) },
    }
    grammy.instances.push(instance)
    return instance
  }),
  InputFile: vi.fn(),
}))

vi.mock('../config', async importOriginal => {
  const original = await importOriginal<typeof import('../config')>()
  return {
    ...original,
    config: { ...original.config, telegramStartupStabilityMs: 0, telegramShutdownGraceMs: 0 },
  }
})

const HOST_REF = 'test-host'
const AUTHORIZE_PATH = '/v1/runtime/provider-messages/authorize'
const ACTION_VALUE = `tool:a:${'x'.repeat(16)}`
const TELEGRAM_GROUP_ID = '-1009001'
const TELEGRAM_SENDER_ID = '123456'
const TEAMS_CONVERSATION_ID = '19:fixture-conversation@thread.tacv2'

const slackChannel = adapterTestChannel('slack', 'slack-a', { hostRef: HOST_REF })
const teamsChannel = adapterTestChannel('teams', 'teams-a', { hostRef: HOST_REF })
const telegramChannel = adapterTestChannel('telegram', 'telegram-a', { hostRef: HOST_REF })
const CHANNELS = [slackChannel, teamsChannel, telegramChannel]

const providerTarget = (communicationChannelName: string) => ({
  hostRef: HOST_REF,
  communicationChannelNamespace: 'channels',
  communicationChannelName,
})

type AuthorizeBody = {
  providerIdentity: Record<string, unknown>
  message?: { id: string; text: string }
}

/** mcp-host's answer to the authorize request; the sender is refused unless a test sets another. */
let authorizeAnswer: { status: number; body: unknown }
let authorizeBodies: AuthorizeBody[]
let otherPaths: string[]
let logged: unknown[][]

beforeEach(() => {
  grammy.instances.length = 0
  authorizeAnswer = {
    status: 200,
    body: { authorized: false, reason: 'unresolved', noticeReason: 'no_match' },
  }
  authorizeBodies = []
  otherPaths = []
  logged = []
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args)
    })
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const { pathname } = new URL(String(input))
      if (pathname !== AUTHORIZE_PATH) {
        otherPaths.push(pathname)
        return new Response('{}', { status: 599 })
      }
      authorizeBodies.push(JSON.parse(String(init?.body)) as AuthorizeBody)
      return new Response(JSON.stringify(authorizeAnswer.body), {
        status: authorizeAnswer.status,
        headers: { 'content-type': 'application/json' },
      })
    })
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function stubAdapter(channelType: 'slack' | 'teams'): ChannelAdapter {
  return {
    channelType,
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    canDeliver: () => true,
    fetchMessages: vi.fn(async () => []),
    sendMessage: vi.fn(async () => undefined),
    editMessage: vi.fn(async () => undefined),
    sendEphemeral: vi.fn(async () => undefined),
  }
}

async function buildReader() {
  const telegram = new TelegramAdapter()
  await telegram.connect({ telegramBotToken: '123456:AAFfixture' })
  const reader = new ChannelReader({
    rpcClient: new RPCClient('http://mcp-host.test'),
    notificationDeliveryClient: null,
    adapters: new Map<string, ChannelAdapter>([
      [channelAdapterKey('slack', slackChannel), stubAdapter('slack')],
      [channelAdapterKey('teams', teamsChannel), stubAdapter('teams')],
      [channelAdapterKey('telegram', telegramChannel), telegram],
    ]),
    channels: CHANNELS,
    sleep: async () => undefined,
  })
  await reader.initializeAdapters(channelCredentials(CHANNELS))
  return { reader, telegram }
}

/** The one authorize body the reader sent. No other call to mcp-host was made. */
function onlyAuthorizeBody(medium: 'slack' | 'teams' | 'telegram'): AuthorizeBody {
  expect(authorizeBodies).toHaveLength(1)
  expect(authorizeBodies[0]!.providerIdentity.medium).toBe(medium)
  expect(otherPaths).toEqual([])
  return authorizeBodies[0]!
}

async function handOffSlack(overrides: Partial<SlackMessageHandoff> = {}): Promise<AuthorizeBody> {
  const { reader } = await buildReader()
  await expect(
    reader.handleSlackHandoff({
      kind: 'slack.message',
      content: 'Can you send me the invoice list for March?',
      providerUserId: 'U0FIXTUREUSER',
      providerWorkspaceId: 'T0FIXTURE',
      providerChannelId: 'C0FIXTURE',
      providerEventId: 'slack:T0FIXTURE:C0FIXTURE:fixture-event-1',
      providerMessageTs: '1764500000.000100',
      slackEventKind: 'event_callback',
      providerTarget: providerTarget('slack-a'),
      mentionedTargetBot: true,
      ...overrides,
    })
  ).resolves.toEqual({ ok: true })
  await reader.flushConversationQueues()
  return onlyAuthorizeBody('slack')
}

async function handOffTeams(overrides: Partial<TeamsMessageHandoff> = {}): Promise<AuthorizeBody> {
  const { reader } = await buildReader()
  await expect(
    reader.handleTeamsHandoff({
      kind: 'teams.message',
      content: 'fixture teams question',
      providerUserId: 'teams-user-fixture',
      providerWorkspaceId: 'tenant-1',
      providerChannelId: TEAMS_CONVERSATION_ID,
      providerConversationId: TEAMS_CONVERSATION_ID,
      providerReplyToMessageId: 'activity-root-fixture',
      providerChannelType: 'groupChat',
      providerEventId: 'teams:tenant-1:fixture-event-1',
      providerMessageId: 'activity-fixture-1',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      providerTarget: providerTarget('teams-a'),
      mentionedTargetBot: true,
      ...overrides,
    })
  ).resolves.toEqual({ ok: true })
  await reader.flushConversationQueues()
  return onlyAuthorizeBody('teams')
}

/** Sends one grammy update through the TelegramAdapter, as a poll of an "All messages" group. */
async function handOffTelegram(
  event: 'message' | 'callback_query:data',
  update: Record<string, unknown>
): Promise<AuthorizeBody> {
  const { reader, telegram } = await buildReader()
  const poll = () =>
    telegram.fetchMessages(TELEGRAM_GROUP_ID, new Set<string>(), {
      telegramChatType: 'supergroup',
      replyOnlyWhenMentioned: false,
      allowUnlistedSender: true,
      providerTarget: providerTarget('telegram-a'),
    })
  // The first poll registers the group's settings and provider target.
  await poll()
  const registration = grammy.instances[0]!.on.mock.calls.find(call => call[0] === event)
  if (!registration) throw new Error(`${event} handler not registered on the bot`)
  await (registration[1] as (ctx: unknown) => unknown)(update)
  const messages = await poll()
  expect(messages).toHaveLength(1)
  await reader.handleMessages(messages)
  return onlyAuthorizeBody('telegram')
}

const telegramFrom = { id: Number(TELEGRAM_SENDER_ID), is_bot: false, first_name: 'Fixture' }
const telegramChat = { id: Number(TELEGRAM_GROUP_ID), type: 'supergroup', title: 'Fixture group' }

function telegramText(text: string, messageId: number | string = 78) {
  return {
    from: telegramFrom,
    chat: telegramChat,
    message: {
      message_id: messageId,
      date: 1764500001,
      chat: telegramChat,
      from: telegramFrom,
      text,
    },
  }
}

function telegramPress(data: string) {
  return {
    from: telegramFrom,
    callbackQuery: {
      id: 'callback-fixture',
      data,
      message: { message_id: 77, date: 1764500000, chat: telegramChat },
    },
    answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
  }
}

describe('the authorize request carries a copy of the message', () => {
  it('Slack: the body equals the fixture that mcp-host and control-api read', async () => {
    const fixture: unknown = JSON.parse(
      readFileSync(resolve(__dirname, 'fixtures/refusedMessageAuthorizeBody.json'), 'utf8')
    )

    expect(await handOffSlack()).toStrictEqual(fixture)
  })

  it('Slack: an edited message has its own id', async () => {
    const body = await handOffSlack({
      content: 'the edited question',
      providerMessageEditTs: '1764500100.000000',
    })

    expect(body.message).toEqual({
      id: '1764500000.000100:edited:1764500100.000000',
      text: 'the edited question',
    })
  })

  it('Teams: the id is the activity id', async () => {
    const body = await handOffTeams()

    expect(body.message).toEqual({ id: 'activity-fixture-1', text: 'fixture teams question' })
  })

  it('Telegram: a message that names no bot, in a group that answers all messages', async () => {
    const body = await handOffTelegram('message', telegramText('lunch at one?'))

    expect(body.message).toEqual({ id: '78', text: 'lunch at one?' })
  })

  it('Slack: a reply without a mention in a followed thread', async () => {
    const body = await handOffSlack({
      content: 'and for April?',
      threadTs: '1764400000.000100',
      mentionedTargetBot: false,
    })

    expect(body.message).toEqual({ id: '1764500000.000100', text: 'and for April?' })
  })

  it('Teams: a reply without a mention in a followed thread', async () => {
    const body = await handOffTeams({
      content: 'and for April?',
      providerChannelType: 'channel',
      providerThreadRootId: 'activity-root-fixture',
      mentionedTargetBot: false,
    })

    expect(body.message).toEqual({ id: 'activity-fixture-1', text: 'and for April?' })
  })

  it('a message with an attachment and no text has an empty text', async () => {
    const body = await handOffSlack({
      kind: 'slack.attachment-message.v1',
      content: '',
      attachments: [
        {
          providerAttachmentId: 'F0FIXTURE',
          filename: 'fixture.txt',
          declaredMediaType: 'text/plain',
          reportedSizeBytes: 23,
          downloadRef: { provider: 'slack', fileId: 'F0FIXTURE' },
        },
      ],
    })

    expect(body.message).toEqual({ id: '1764500000.000100', text: '' })
  })

  // Known gap: the press of a file consent card that Evenfire did not send arrives as a
  // message whose text is the pressed word. The word holds no token.
  it.each(['accept', 'decline'])(
    'Teams: a malformed file consent sends the word "%s"',
    async word => {
      const body = await handOffTeams({ content: word })

      expect(body.message).toEqual({ id: 'activity-fixture-1', text: word })
    }
  )
})

describe('the text of the copy has at most 300 UTF-16 units', () => {
  it.each([
    { name: '300 units are sent whole', content: 'a'.repeat(300), text: 'a'.repeat(300) },
    {
      name: '301 units are cut to 299 and a mark',
      content: 'a'.repeat(301),
      text: `${'a'.repeat(299)}…`,
    },
    {
      name: 'the cut can fall inside a surrogate pair',
      content: `${'a'.repeat(298)}\u{1F600}bb`,
      text: `${'a'.repeat(298)}\uD83D…`,
    },
  ])('$name', async ({ content, text }) => {
    const body = await handOffSlack({ content })

    expect(body.message).toEqual({ id: '1764500000.000100', text })
    expect(body.message!.text).toHaveLength(300)
  })
})

describe('a button press sends no copy', () => {
  it.each([
    { name: 'a tool approval', content: ACTION_VALUE },
    { name: 'a value that is no tool approval', content: 'fixture-action-value' },
  ])('Slack: $name in a block_actions hand-off', async ({ content }) => {
    const body = await handOffSlack({ content, slackEventKind: 'block_actions' })

    expect(Object.keys(body)).toEqual(['providerIdentity'])
  })

  it('Slack: a tool approval from a hand-off that names no event kind', async () => {
    const body = await handOffSlack({ content: ACTION_VALUE, slackEventKind: undefined })

    expect(Object.keys(body)).toEqual(['providerIdentity'])
  })

  it.each([
    { name: 'a tool approval', content: ACTION_VALUE },
    { name: 'an unknown tool choice', content: `tool:q:${'x'.repeat(16)}` },
  ])('Teams: $name', async ({ content }) => {
    const body = await handOffTeams({ content })

    expect(Object.keys(body)).toEqual(['providerIdentity'])
  })

  it.each([
    { name: 'a tool approval', data: ACTION_VALUE },
    { name: 'a workflow decision', data: 'wf:a:11111111-2222-4333-8444-555555555555' },
  ])('Telegram: $name', async ({ data }) => {
    const body = await handOffTelegram('callback_query:data', telegramPress(data))

    expect(Object.keys(body)).toEqual(['providerIdentity'])
  })
})

describe('a message without a usable id sends no copy', () => {
  it('an empty id', async () => {
    const body = await handOffTelegram('message', telegramText('fixture question', ''))

    expect(Object.keys(body)).toEqual(['providerIdentity'])
  })

  it('an id of 257 units', async () => {
    const body = await handOffTeams({ providerMessageId: 'm'.repeat(257) })

    expect(Object.keys(body)).toEqual(['providerIdentity'])
  })

  it('an id of 256 units is sent', async () => {
    const body = await handOffTeams({ providerMessageId: 'm'.repeat(256) })

    expect(body.message).toEqual({ id: 'm'.repeat(256), text: 'fixture teams question' })
  })
})

describe('the text of the copy is not logged', () => {
  it.each([
    {
      name: 'a refused sender',
      answer: { status: 200, body: { authorized: false, reason: 'unresolved' } },
      witness: 'Ignoring unauthorized slack message',
    },
    {
      name: 'an authorization that failed',
      answer: { status: 500, body: { error: 'boom' } },
      witness: 'provider_authorization_not_ok',
    },
  ])('$name', async ({ answer, witness }) => {
    authorizeAnswer = answer
    const body = await handOffSlack({ content: 'words-only-the-operator-reads' })

    expect(body.message!.text).toBe('words-only-the-operator-reads')
    const lines = logged.map(args => args.map(String).join(' '))
    expect(lines.filter(line => line.includes(witness))).toHaveLength(1)
    expect(lines.filter(line => line.includes('words-only-the-operator-reads'))).toEqual([])
  })
})
