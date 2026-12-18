import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { SlackAdapter } from '../channels/slack'
import type { SlackMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import type { MessageResponse } from '../rpcClient'
import { initializeFromResolver } from '../testSupport/channelAdapterBinding'
import type {
  AdapterCredentials,
  CommunicationChannelCRD,
  Message,
  ProviderTargetIdentity,
} from '../types'

/**
 * The Slack and Telegram CommunicationChannel pairs of
 * tests/contracts/mcp-host-session-key-vectors.json, built through channel-reader's own producers instead of by hand: two
 * CommunicationChannel CRDs of one Host go through the adapter sync
 * (`initializeAdapters`), whose targets come from the CRDs, and each message is
 * built by the producer of its medium. The five session fields of every built
 * message must equal the vector, and the pending-approval store must group the
 * pair as the vector says. mcp-host groups the same file in
 * mcp-host/src/session/__tests__/sessionKeyVectors.test.ts.
 *
 * Only the provider SDKs (grammy's Bot, Slack's WebClient) and the mcp-host RPC
 * client are replaced.
 */

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
  // connect() waits this long for a Telegram start failure; the fake Bot never fails.
  process.env.CLERUM_TELEGRAM_STARTUP_STABILITY_MS = '0'
  process.env.CLERUM_TELEGRAM_SHUTDOWN_GRACE_MS = '0'
})

type FakeBot = {
  token: string
  on: ReturnType<typeof vi.fn>
  api: { sendMessage: ReturnType<typeof vi.fn> }
}

const sdk = vi.hoisted(() => ({
  bots: [] as FakeBot[],
  slackClients: [] as Array<{ token: string }>,
}))

vi.mock('grammy', () => ({
  // A constructor, so `new Bot(token)` works; start() reports the bot so connect() completes.
  Bot: vi.fn().mockImplementation(function (token: string) {
    let sent = 0
    const botId = Number(token.split(':')[0])
    const bot = {
      token,
      on: vi.fn(),
      catch: vi.fn(),
      start: vi.fn(function (opts?: {
        onStart?: (info: { username: string; id: number }) => void
      }) {
        opts?.onStart?.({ username: `fixture_bot_${botId}`, id: botId })
        // Long polling never resolves while the bot runs.
        return new Promise<void>(() => undefined)
      }),
      stop: vi.fn().mockResolvedValue(undefined),
      api: {
        sendMessage: vi.fn(async () => {
          sent += 1
          return { message_id: botId * 100 + sent }
        }),
      },
    }
    sdk.bots.push(bot)
    return bot
  }),
  InputFile: vi.fn(function (data: unknown, filename?: string) {
    return { _data: data, filename }
  }),
}))

vi.mock('@slack/web-api', () => ({
  WebClient: vi.fn().mockImplementation(function (token: string) {
    let posted = 0
    const client = {
      token,
      auth: {
        test: vi.fn(async () => ({
          ok: true,
          user: 'fixture-bot',
          user_id: `B0${token.slice(-1).toUpperCase()}`,
          team_id: SLACK_WORKSPACE,
        })),
      },
      chat: {
        postMessage: vi.fn(async () => {
          posted += 1
          return { ok: true, ts: `1764500100.00000${posted}` }
        }),
        update: vi.fn(async () => ({ ok: true })),
        postEphemeral: vi.fn(async () => ({ ok: true })),
      },
      // The Slack context read (PR11) of a mention finds an empty conversation.
      conversations: {
        history: vi.fn(async () => ({ ok: true, messages: [] })),
        replies: vi.fn(async () => ({ ok: true, messages: [] })),
      },
    }
    sdk.slackClients.push(client)
    return client
  }),
}))

const SLACK_WORKSPACE = 'T0FIXTURE'
const SLACK_SENDER = 'U0123ABCD'
const SLACK_CONVERSATION = 'C0123WXYZ'
const TELEGRAM_SENDER = 123456
const TELEGRAM_CHAT = -1009001
const TELEGRAM_REPLY_THREAD = 4242
const HOST_REF = 'ns/host-a'
const CC_NAMESPACE = 'channels'
const SERVER_TEXT = 'The agent wants to run a tool.'

type CcName = 'cc-a' | 'cc-b'
type Medium = 'slack' | 'telegram'

/** The bot token of each CommunicationChannel: two bots, so two adapters. */
const SLACK_TOKENS: Record<CcName, string> = {
  'cc-a': 'xoxb-fixture-token-a',
  'cc-b': 'xoxb-fixture-token-b',
}
const TELEGRAM_TOKENS: Record<CcName, string> = {
  'cc-a': '1001:fixture-token-a',
  'cc-b': '1002:fixture-token-b',
}
const TELEGRAM_BOT_IDS: Record<CcName, string> = { 'cc-a': '1001', 'cc-b': '1002' }

/** A Slack CommunicationChannel CRD of Host `ns/host-a` that replies at top level. */
function slackChannel(name: CcName): CommunicationChannelCRD {
  return {
    name,
    namespace: CC_NAMESPACE,
    spec: {
      hostRef: HOST_REF,
      credentialsSecretRef: { name: `${name}-credentials` },
      slackSettings: { workspaceId: SLACK_WORKSPACE, replyInThreads: false },
    },
  }
}

/** A Telegram CommunicationChannel CRD of Host `ns/host-a` that polls one supergroup. */
function telegramChannel(name: CcName): CommunicationChannelCRD {
  return {
    name,
    namespace: CC_NAMESPACE,
    spec: {
      hostRef: HOST_REF,
      credentialsSecretRef: { name: `${name}-credentials` },
      telegram: [
        {
          channelId: String(TELEGRAM_CHAT),
          chatType: 'supergroup',
          userIds: [String(TELEGRAM_SENDER)],
        },
      ],
    },
  }
}

/**
 * Which CommunicationChannel each side of every CommunicationChannel pair of
 * the shared vectors arrives through. A pair added to the file without a row
 * here fails the coverage check below.
 */
const ROUTES: Record<string, { medium: Medium; a: CcName; b: CcName }> = {
  'same Slack sender and conversation through two CommunicationChannels': {
    medium: 'slack',
    a: 'cc-a',
    b: 'cc-b',
  },
  'same Slack sender and conversation through one CommunicationChannel': {
    medium: 'slack',
    a: 'cc-a',
    b: 'cc-a',
  },
  'same Telegram sender, chat and thread through two CommunicationChannels': {
    medium: 'telegram',
    a: 'cc-a',
    b: 'cc-b',
  },
}

type SessionFields = {
  sender: string
  channelType: string
  channelId: string
  threadId?: string
  providerTarget?: {
    hostRef: string
    communicationChannelNamespace: string
    communicationChannelName: string
  }
}

type SessionKeyVectors = {
  pairs: Array<{ label: string; a: SessionFields; b: SessionFields; sameSession: boolean }>
}

const SESSION_KEY_VECTORS = JSON.parse(
  readFileSync(
    resolve(__dirname, '../../../tests/contracts/mcp-host-session-key-vectors.json'),
    'utf8'
  )
) as SessionKeyVectors

// Teams pairs are not built here: this file's adapter sync has no Teams fake.
// The Teams pair is built from the approval reader's handoff bodies in
// pendingApprovalStore.test.ts ("the Teams pair built from the approval
// reader's handoff bodies has the vector's session fields and grouping"),
// which compares the built fields with the vector.
const CC_PAIRS = SESSION_KEY_VECTORS.pairs.filter(
  pair =>
    pair.a.channelType !== 'teams' &&
    (pair.a.providerTarget !== undefined || pair.b.providerTarget !== undefined)
)

/**
 * The fields of a built message that the shared vectors name. The target is
 * projected to the three fields mcp-host reads; the Telegram producer also
 * adds the bot identity, which each test checks on its own.
 */
function sessionFieldsOf(msg: Message): SessionFields {
  const target = msg.providerIdentity?.providerTarget
  return {
    sender: msg.sender,
    channelType: msg.channelType,
    channelId: msg.channelId,
    ...(msg.threadId === undefined ? {} : { threadId: msg.threadId }),
    ...(target
      ? {
          providerTarget: {
            hostRef: target.hostRef,
            communicationChannelNamespace: target.communicationChannelNamespace,
            communicationChannelName: target.communicationChannelName,
          },
        }
      : {}),
  }
}

function waitingApproval(taskId: string, requestId: string, userId: string): MessageResponse {
  return {
    success: true,
    status: 'waiting_approval',
    approval: { taskId, requestId, userId, notification: SERVER_TEXT },
  }
}

function rpcClient(): NonNullable<ChannelReaderOptions['rpcClient']> {
  return {
    healthCheck: vi.fn(async () => true),
    sendMessage: vi.fn(async () => {
      throw new Error('the test gave mcp-host no answer for this message')
    }),
    getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
    getTaskResult: vi.fn(async () => ({ success: true, status: 'pending' }) as MessageResponse),
    sendApproval: vi.fn(async () => ({ success: true as const })),
    sendDenial: vi.fn(async () => ({ success: true as const })),
    sendWorkflowApprovalDecision: vi.fn(async () => ({ success: true })),
    resolveWorkflowApproval: vi.fn(async () => null),
    fetchDeliveries: vi.fn(async () => []),
    acknowledge: vi.fn(async () => undefined),
    fail: vi.fn(async () => undefined),
    confirmTelegramChallenge: vi.fn(async () => ({
      ok: true as const,
      accountId: 'account-1',
      userEmail: 'user@example.com',
    })),
    getCronResults: vi.fn(async () => []),
    acknowledgeCronResult: vi.fn(async () => undefined),
    authorizeProviderMessage: vi.fn(async () => ({ authorized: true })),
  }
}

/** A reader over the two CommunicationChannels of `medium`, synced as production does. */
async function syncedReader(medium: Medium) {
  const rpc = rpcClient()
  const channels =
    medium === 'slack'
      ? [slackChannel('cc-a'), slackChannel('cc-b')]
      : [telegramChannel('cc-a'), telegramChannel('cc-b')]
  const reader = new ChannelReader({
    rpcClient: rpc,
    notificationDeliveryClient: null,
    channels,
    credentialsResolver: {
      resolve: vi.fn(async (cc: CommunicationChannelCRD) =>
        medium === 'slack'
          ? { slackBotToken: SLACK_TOKENS[cc.name as CcName] }
          : { telegramBotToken: TELEGRAM_TOKENS[cc.name as CcName] }
      ),
    },
  })
  await initializeFromResolver(reader)
  return { reader, rpc }
}

type Synced = Awaited<ReturnType<typeof syncedReader>>

/** Task ids of the pending approvals the reader holds. */
function storedTaskIds(reader: ChannelReader): string[] {
  const pending = (reader as unknown as { pendingApprovals: Map<string, { taskId: string }> })
    .pendingApprovals
  return [...pending.values()].map(entry => entry.taskId).sort()
}

/** The message mcp-host received last: the one the producer built. */
function lastSentMessage(rpc: Synced['rpc']): Message {
  const calls = vi.mocked(rpc.sendMessage).mock.calls
  const last = calls.at(-1)
  if (!last) throw new Error('no message reached mcp-host')
  return last[0] as Message
}

let slackConnect: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  sdk.bots.length = 0
  sdk.slackClients.length = 0
  slackConnect = vi.spyOn(SlackAdapter.prototype, 'connect')
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown) => {
      throw new Error(`unexpected network call: ${String(input)}`)
    })
  )
})

afterEach(() => {
  slackConnect.mockRestore()
  vi.unstubAllGlobals()
})

/** The target the adapter sync handed to the Slack adapter of `cc`. */
function slackTargetSyncedFor(cc: CcName): ProviderTargetIdentity {
  const calls = slackConnect.mock.calls as Array<[AdapterCredentials | undefined]>
  const call = calls.find(([credentials]) => credentials?.slackBotToken === SLACK_TOKENS[cc])
  const target = call?.[0]?.providerTarget
  if (!target) throw new Error(`the adapter sync connected no Slack adapter for ${cc}`)
  return target
}

/**
 * One Slack message through `cc`, as the approval reader hands it off
 * (workflow-approval-request-reader/src/channelReaderClient.ts): the
 * hand-off carries the target of the receiving CommunicationChannel, here
 * the one the adapter sync gave that channel's adapter.
 */
async function slackMessageThrough(
  h: Synced,
  cc: CcName,
  messageTs: string,
  taskId: string,
  requestId: string
): Promise<Message> {
  const handoff: SlackMessageHandoff = {
    kind: 'slack.message',
    content: 'run the tool',
    providerUserId: SLACK_SENDER,
    providerWorkspaceId: SLACK_WORKSPACE,
    providerChannelId: SLACK_CONVERSATION,
    providerEventId: `slack:${SLACK_WORKSPACE}:${SLACK_CONVERSATION}:${messageTs}`,
    providerMessageTs: messageTs,
    threadTs: null,
    responseThreadTs: null,
    providerTarget: slackTargetSyncedFor(cc),
    mentionedTargetBot: true,
  }
  vi.mocked(h.rpc.sendMessage).mockResolvedValueOnce(
    waitingApproval(taskId, requestId, SLACK_SENDER)
  )
  // An unbound CommunicationChannel gets 503 here: the sync bound this one.
  expect(await h.reader.handleSlackHandoff(handoff)).toEqual({ ok: true })
  await h.reader.flushConversationQueues()
  return lastSentMessage(h.rpc)
}

function telegramBotOf(cc: CcName): FakeBot {
  const bot = sdk.bots.find(item => item.token === TELEGRAM_TOKENS[cc])
  if (!bot) throw new Error(`the adapter sync started no Telegram bot for ${cc}`)
  return bot
}

/**
 * One Telegram text message in the supergroup's reply thread, received by the
 * bot of `cc` and drained by the reader's poll, which passes each
 * CommunicationChannel's target to its adapter.
 */
async function telegramMessageThrough(
  h: Synced,
  cc: CcName,
  messageId: number,
  taskId: string,
  requestId: string
): Promise<Message> {
  const call = telegramBotOf(cc).on.mock.calls.find((c: unknown[]) => c[0] === 'message')
  if (!call) throw new Error('the Telegram adapter registered no message handler')
  const handleUpdate = call[1] as (ctx: unknown) => void
  const from = {
    id: TELEGRAM_SENDER,
    is_bot: false,
    first_name: 'Fixture',
    username: 'fixture_user',
  }
  const chat = { id: TELEGRAM_CHAT, type: 'supergroup' as const, title: 'Fixture supergroup' }
  handleUpdate({
    from,
    chat,
    message: {
      message_id: messageId,
      date: 1764500000,
      chat,
      from,
      text: 'run the tool',
      message_thread_id: TELEGRAM_REPLY_THREAD,
    },
  })
  vi.mocked(h.rpc.sendMessage).mockResolvedValueOnce(
    waitingApproval(taskId, requestId, String(TELEGRAM_SENDER))
  )
  const sentBefore = vi.mocked(h.rpc.sendMessage).mock.calls.length
  await h.reader.pollCycle()
  await h.reader.flushConversationQueues()
  // Liveness witness: the poll delivered exactly this message to mcp-host.
  expect(vi.mocked(h.rpc.sendMessage).mock.calls.length).toBe(sentBefore + 1)
  const msg = lastSentMessage(h.rpc)
  expect(msg.providerIdentity?.providerTarget?.providerBotId).toBe(TELEGRAM_BOT_IDS[cc])
  return msg
}

async function messageThrough(
  h: Synced,
  medium: Medium,
  cc: CcName,
  side: 1 | 2
): Promise<Message> {
  const taskId = `task-${side}`
  const requestId = `approval-${side}`
  return medium === 'slack'
    ? slackMessageThrough(h, cc, `1764500000.00010${side}`, taskId, requestId)
    : telegramMessageThrough(h, cc, 700 + side, taskId, requestId)
}

describe('the Slack and Telegram CommunicationChannel pairs of the shared session vectors, built by the channel-reader producers', () => {
  it('the file has CommunicationChannel pairs, each with a route here', () => {
    expect(CC_PAIRS.length).toBeGreaterThan(0)
    expect(CC_PAIRS.some(pair => !pair.sameSession)).toBe(true)
    expect(CC_PAIRS.map(pair => pair.label).sort()).toEqual(Object.keys(ROUTES).sort())
  })

  it.each(CC_PAIRS.map(pair => [pair.label, pair] as const))(
    '%s: the built messages equal the vectors, and the pending approvals are grouped as they say',
    async (label, pair) => {
      const route = ROUTES[label]
      const h = await syncedReader(route.medium)
      if (route.medium === 'telegram') {
        expect(sdk.bots.map(bot => bot.token).sort()).toEqual(Object.values(TELEGRAM_TOKENS).sort())
        // The first poll registers each CommunicationChannel's chat with its adapter.
        await h.reader.pollCycle()
      } else {
        expect(slackConnect).toHaveBeenCalledTimes(2)
      }

      const first = await messageThrough(h, route.medium, route.a, 1)
      expect(sessionFieldsOf(first)).toStrictEqual(pair.a)
      // Liveness witness: the first prompt is stored.
      expect(storedTaskIds(h.reader)).toEqual(['task-1'])

      const second = await messageThrough(h, route.medium, route.b, 2)
      expect(sessionFieldsOf(second)).toStrictEqual(pair.b)
      // One session: the second prompt retires the first. Two sessions: both stay.
      expect(storedTaskIds(h.reader)).toEqual(pair.sameSession ? ['task-2'] : ['task-1', 'task-2'])
    }
  )
})
