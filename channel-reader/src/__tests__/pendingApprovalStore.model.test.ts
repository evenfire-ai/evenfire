import { describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { runErrorText } from '../channels/slackText'
import { buildTelegramOperationalMessage } from '../channels/telegramOperationalMessage'
import type { SlackMessageHandoff, TeamsMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import type { MessageResponse } from '../rpcClient'
import { awaitQueuedHandoffs } from '../testSupport/awaitQueuedHandoffs'
import {
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
} from '../testSupport/channelAdapterBinding'
import type {
  ChannelAdapter,
  Message,
  SendMessageOptions,
  TelegramProviderChatType,
} from '../types'
import { noSlackNames } from './fixtures/noSlackNames'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

/**
 * Model-based test of the pending-approval store of the channel-reader
 * (C6, concurrent-state module). Two Telegram bots and one sender, in a
 * private chat, a basic group, a supergroup and a forum with topics T and U,
 * plus a Slack channel with two threads, a Teams personal chat and an email
 * inbox. The real ChannelReader runs; only the RPC client, the adapters and
 * mcp-host's progress stream (fetch) are replaced. Telegram messages go
 * through the real producer (buildTelegramOperationalMessage) with thread id
 * and topic flag. The fast-check scheduler orders sendMessage, getTaskResult,
 * sendApproval, sendDenial and the adapter calls.
 *
 * Each command runs to rest. The gaps G6, G7 and G10 are walked by composite
 * commands that launch two operations together and let the scheduler order
 * their promises; each composite accepts only a closed set of outcomes.
 * LateDuplicate delivers a group trigger to the second bot after the first
 * bot's prompt is stored (S33), and PollFirstTerminal lets the result poll
 * deliver before the stream's terminal frame is read. At rest, the store
 * equals the model and every adapter send and edit is one the model expects.
 */

const NO_PENDING_REPLY =
  'No pending approval found. Send a message first that triggers a tool requiring approval.'
const SERVER_TEXT = 'The agent wants to run a tool.'
const SLACK_NOTICE =
  'Approval commands must mention this bot. Send it again starting with a mention of me, for example: @bot /approve'
function telegramNotice(username: string): string {
  return `In a group, approval commands must name this bot: send /approve@${username} or /deny@${username}, with no space before the @, or use the buttons on the approval message.`
}
/** The confirmation of a button press. */
const ACK = { approve: 'Approved. Processing...', deny: 'Denied. The tool will not be executed.' }
/**
 * The confirmation of a typed command: it names the tool when the entry came
 * from the progress stream, whose `suspended` event carries the display name
 * `Shell` here; an email entry has no name.
 */
function typedAck(decision: Decision, entry: { scope: string }): string {
  if (entry.scope === EMAIL_SCOPE) return ACK[decision]
  return decision === 'approve'
    ? 'Approved `Shell`. Processing...'
    : 'Denied `Shell`. The tool will not be executed.'
}
const AMBIGUOUS_NOTICE_TELEGRAM =
  'More than one approval is waiting here. Use the buttons on the approval message you mean, ' +
  'or reply to that message with the command.'
const AMBIGUOUS_NOTICE =
  'More than one approval is waiting here. Use the buttons on the approval message you mean.'
const NOT_WAITING_PROMPT_NOTICE_TELEGRAM =
  'The message you replied to has no approval waiting. Use the buttons on a current ' +
  'approval message, or reply to that message with the command.'
/** The reply to a decision that mcp-host refuses as no longer pending. */
const NOT_PENDING_REPLY = 'This approval request is no longer pending.'

type Decision = 'approve' | 'deny'

// ── Telegram updates and the producer ────────────────────────────────────────

type TelegramUser = { id: number; is_bot: boolean; first_name: string; username?: string }
type TelegramChat = {
  id: number
  type: Exclude<TelegramProviderChatType, 'channel'>
  title?: string
  first_name?: string
  is_forum?: true
}
type TelegramEntity = { type: 'bot_command' | 'mention'; offset: number; length: number }
/** A Bot API `Message` in the documented shape (`@grammyjs/types` message.d.ts). */
type TelegramUpdateMessage = {
  message_id: number
  from: TelegramUser
  chat: TelegramChat
  date: number
  text: string
  entities?: TelegramEntity[]
  message_thread_id?: number
  is_topic_message?: true
  reply_to_message?: {
    message_id: number
    from: TelegramUser
    chat: TelegramChat
    date: number
    text: string
  }
}

const SENDER: TelegramUser = {
  id: 123456,
  is_bot: false,
  first_name: 'Fixture',
  username: 'fixture_user',
}
const CHATS = {
  'tg-private': { id: 123456, type: 'private', first_name: 'Fixture' },
  'tg-group': { id: -4242001, type: 'group', title: 'Fixture group' },
  'tg-supergroup': { id: -1009002, type: 'supergroup', title: 'Fixture supergroup' },
  'tg-forum': { id: -1009001, type: 'supergroup', title: 'Fixture forum', is_forum: true },
} satisfies Record<string, TelegramChat>
const TOPICS = [11, 12] as const // T, U
const REPLY_CHAINS = [undefined, 4242, 4343] as const

type BotName = 'A' | 'B'
const BOTS: Record<BotName, { channelName: string; botId: number; username: string }> = {
  A: { channelName: 'telegram-a', botId: 1001, username: 'bot_a' },
  B: { channelName: 'telegram-b', botId: 1002, username: 'bot_b' },
}
function botUser(bot: BotName): TelegramUser {
  return {
    id: BOTS[bot].botId,
    is_bot: true,
    first_name: 'Fixture bot',
    username: BOTS[bot].username,
  }
}

function documentedEntities(text: string): TelegramEntity[] {
  const entities: TelegramEntity[] = []
  for (const match of text.matchAll(/(^|\s)(\/[A-Za-z0-9_]+(?:@[A-Za-z0-9_]{3,64})?)/g)) {
    entities.push({
      type: 'bot_command',
      offset: match.index + match[1].length,
      length: match[2].length,
    })
  }
  return entities
}

let nextMessageId = 5000
function telegramUpdate(
  chat: TelegramChat,
  text: string,
  options: {
    topic?: number
    replyChain?: number
    replyTo?: TelegramUser
    /** The `message_id` of the replied-to message; by default the previous update. */
    replyToMessageId?: string
  }
): TelegramUpdateMessage {
  nextMessageId += 1
  const message: TelegramUpdateMessage = {
    message_id: nextMessageId,
    from: SENDER,
    chat,
    date: 1764500000,
    text,
  }
  const entities = documentedEntities(text)
  if (entities.length > 0) message.entities = entities
  if (options.topic !== undefined) {
    message.message_thread_id = options.topic
    message.is_topic_message = true
  } else if (options.replyChain !== undefined) {
    message.message_thread_id = options.replyChain
  }
  if (options.replyTo) {
    message.reply_to_message = {
      message_id:
        options.replyToMessageId === undefined
          ? nextMessageId - 1
          : Number(options.replyToMessageId),
      from: options.replyTo,
      chat,
      date: 1764499990,
      text: 'An earlier message.',
    }
  }
  return message
}

/** The producer call of the `message:text` handler of channels/telegram.ts. */
function buildThrough(bot: BotName, message: TelegramUpdateMessage): Message {
  const built = buildTelegramOperationalMessage({
    text: message.text,
    chatId: String(message.chat.id),
    chatType: message.chat.type,
    senderId: String(message.from.id),
    senderIsBot: message.from.is_bot,
    hasSenderChat: false,
    messageId: message.message_id,
    date: message.date,
    threadId: message.message_thread_id,
    isTopicMessage: message.is_topic_message === true,
    rawMessage: message as unknown as Record<string, unknown>,
    allowedSenders: null,
    expectedChatType: message.chat.type,
    requireMention: false,
    botId: BOTS[bot].botId,
    botUsernameLower: BOTS[bot].username,
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: BOTS[bot].channelName,
    },
  })
  if (!built) throw new Error('the producer dropped a Telegram message')
  return built
}

let nextCallbackId = 90000
/**
 * The producer call of the callback handler of channels/telegram.ts for a
 * button press: the thread id and topic flag are those of the prompt message,
 * which answers the trigger in its thread.
 */
function buildPressThrough(bot: BotName, trigger: TelegramUpdateMessage, data: string): Message {
  nextCallbackId += 1
  const built = buildTelegramOperationalMessage({
    text: data,
    chatId: String(trigger.chat.id),
    chatType: trigger.chat.type,
    senderId: String(SENDER.id),
    senderIsBot: false,
    hasSenderChat: false,
    messageId: nextCallbackId,
    date: trigger.date,
    threadId: trigger.message_thread_id,
    isTopicMessage: trigger.is_topic_message === true,
    rawMessage: { callback_data: data },
    allowedSenders: null,
    expectedChatType: trigger.chat.type,
    requireMention: false,
    botId: BOTS[bot].botId,
    botUsernameLower: BOTS[bot].username,
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: BOTS[bot].channelName,
    },
    providerEventId: `telegram:${trigger.chat.id}:callback:${nextCallbackId}`,
  })
  if (!built) throw new Error('the producer dropped a button press')
  return built
}

// ── Slack, Teams and email messages ──────────────────────────────────────────

const SLACK_THREADS = ['1764500000.000001', '1764500000.000002'] as const
let nextEventId = 0
function slackHandoff(content: string, mentioned: boolean, thread: string): SlackMessageHandoff {
  nextEventId += 1
  return {
    kind: 'slack.message',
    content,
    providerUserId: 'U0FIXTUREUSER',
    providerWorkspaceId: 'T0FIXTURE',
    providerChannelId: 'C0FIXTURE',
    providerEventId: `slack:T0FIXTURE:C0FIXTURE:event-${nextEventId}`,
    providerMessageTs: `1764500000.${String(100000 + nextEventId)}`,
    responseThreadTs: thread,
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'slack-a',
    },
    mentionedTargetBot: mentioned,
  }
}

/** A Teams personal chat: one mcp-host session (channel-reader sets no thread id). */
function teamsHandoff(content: string): { handoff: TeamsMessageHandoff; activityId: string } {
  nextEventId += 1
  const activityId = `activity-${nextEventId}`
  return {
    activityId,
    handoff: {
      kind: 'teams.message',
      content,
      providerUserId: 'teams-user-1',
      providerWorkspaceId: 'tenant-1',
      providerChannelId: 'a:teams-personal-chat',
      providerConversationId: 'a:teams-personal-chat',
      providerReplyToMessageId: activityId,
      providerChannelType: 'personal',
      providerEventId: `teams:tenant-1:a:teams-personal-chat:${activityId}`,
      providerMessageId: activityId,
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      providerTarget: {
        hostRef: 'test-host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'teams-a',
      },
    },
  }
}

const EMAIL_THREADS = [undefined, '<thread-1@example.com>', '<thread-2@example.com>'] as const
/** An email as channels/email.ts builds it. */
function email(content: string, inReplyTo: string | undefined): Message {
  nextEventId += 1
  return {
    channelType: 'email',
    channelId: 'INBOX',
    sender: 'user@example.com',
    content,
    timestamp: new Date('2026-12-01T10:00:00.000Z'),
    messageId: `<mail-${nextEventId}@example.com>`,
    threadId: inReplyTo,
    rawData: { subject: 'Fixture', body: content },
  }
}

// ── mcp-host's progress stream ───────────────────────────────────────────────

const PROGRESS_STREAM_URL_RE =
  /^http:\/\/mcp-host\.test\/v1\/runtime\/tasks\/([^/]+)\/progress\/stream$/
function sseFrame(event: string, data: unknown): Uint8Array {
  return new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

// ── The real system ──────────────────────────────────────────────────────────

type Reply = { label: string; content: string }
type Tracked = { done: boolean }
type McpTask = {
  waiting: string | null
  rendered: boolean
  result?: MessageResponse
  /** The task reached a terminal state; its reporter no longer replays `suspended`. */
  done?: boolean
}

/**
 * The CommunicationChannels the model's messages name in their provider
 * target: one per Telegram bot, plus the Slack and Teams channels. Email
 * messages carry no provider target.
 */
const TELEGRAM_A_CHANNEL = adapterTestChannel('telegram', BOTS.A.channelName)
const TELEGRAM_B_CHANNEL = adapterTestChannel('telegram', BOTS.B.channelName)
const SLACK_A_CHANNEL = adapterTestChannel('slack', 'slack-a')
const TEAMS_A_CHANNEL = adapterTestChannel('teams', 'teams-a')

class Real {
  readonly reader: ChannelReader
  readonly rpc: NonNullable<ChannelReaderOptions['rpcClient']>
  readonly adapters: Record<'telegram' | 'slack' | 'teams' | 'email', ChannelAdapter>
  readonly replies: Reply[] = []
  readonly decisions: Array<{ kind: Decision; requestId: string; success: boolean }> = []
  readonly sendAnswers: MessageResponse[] = []
  readonly mcp = new Map<string, McpTask>()
  readonly streams = new Map<string, Array<ReadableStreamDefaultController<Uint8Array>>>()
  readonly inFlight: Tracked[] = []
  readonly errors: unknown[] = []
  /** Called when a decision RPC's answer reaches the reader. */
  onDecisionReturn: ((requestId: string, success: boolean) => void) | null = null
  /** Called when the reader sends a result's attachments (after finalDelivered is set). */
  onAttachmentSend: (() => void) | null = null
  /** Reads the reader made of each task's streams: the source's `pull` calls. */
  readonly pulls = new Map<string, number>()

  constructor(readonly s: fc.Scheduler) {
    const sched = <T>(value: T, label: string): Promise<T> =>
      s.schedule(Promise.resolve(value), label)
    const decide = (kind: Decision, requestId: string) => {
      // mcp-host decides at the moment the request arrives.
      let success = false
      for (const task of this.mcp.values()) {
        if (task.waiting === requestId) {
          task.waiting = null
          success = true
        }
      }
      this.decisions.push({ kind, requestId, success })
      const answer = success
        ? { success: true }
        : {
            success: false,
            error: `No pending approval for request ${requestId}`,
            code: 'approval_not_pending',
          }
      return sched(answer, `${kind}(${requestId})`).then(value => {
        this.onDecisionReturn?.(requestId, success)
        return value
      })
    }
    this.rpc = {
      healthCheck: vi.fn(async () => true),
      sendMessage: vi.fn(() => {
        const answer = this.sendAnswers.shift()
        if (!answer) throw new Error('the test has no mcp-host answer for sendMessage')
        return sched(answer, 'sendMessage')
      }),
      getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
      getTaskResult: vi.fn((taskId: string) => {
        const task = this.mcp.get(taskId)
        let answer: MessageResponse = { success: true, status: 'pending' }
        if (task?.result) answer = task.result
        else if (task?.waiting && task.rendered) {
          answer = {
            success: true,
            status: 'waiting_approval',
            approval: {
              taskId,
              requestId: task.waiting,
              userId: String(SENDER.id),
              notification: SERVER_TEXT,
            },
          }
        }
        return sched(answer, `getTaskResult(${taskId})`)
      }),
      sendApproval: vi.fn((_userId: string, requestId: string) => decide('approve', requestId)),
      sendDenial: vi.fn((_userId: string, requestId: string) => decide('deny', requestId)),
      sendWorkflowApprovalDecision: vi.fn(async () => ({ success: true })),
      resolveWorkflowApproval: vi.fn(async () => ({ approvalRequestId: 'unused' })),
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
    } as unknown as NonNullable<ChannelReaderOptions['rpcClient']>
    const adapter = (channelType: ChannelAdapter['channelType']): ChannelAdapter => {
      let posts = 0
      return {
        channelType,
        connect: vi.fn(async () => undefined),
        disconnect: vi.fn(async () => undefined),
        canDeliver: () => true,
        lookUpNames: channelType === 'slack' ? noSlackNames : undefined,
        fetchMessages: vi.fn(async () => []),
        // The Slack context read (PR11) of a mention finds an empty conversation.
        readHistory: vi.fn(async () => []),
        readThread: vi.fn(async () => undefined),
        sendMessage: vi.fn((...args: unknown[]) => {
          posts += 1
          const attachments = args[3] as unknown[] | undefined
          if (attachments && attachments.length > 0) this.onAttachmentSend?.()
          // Telegram message ids are numbers, returned as strings by the adapter.
          const id =
            channelType === 'telegram' ? String(90000 + posts) : `${channelType}-message-${posts}`
          return sched(id, `${channelType}.sendMessage`)
        }),
        editMessage: vi.fn(() => sched(undefined, `${channelType}.editMessage`)),
      }
    }
    this.adapters = {
      telegram: adapter('telegram'),
      slack: adapter('slack'),
      teams: adapter('teams'),
      email: adapter('email'),
    }
    this.reader = new ChannelReader({
      rpcClient: this.rpc,
      notificationDeliveryClient: null,
      adapters: new Map<string, ChannelAdapter>([
        // Both Telegram bots' channels share one token, so they share the
        // adapter of the first of them by name.
        [channelAdapterKey('telegram', TELEGRAM_A_CHANNEL), this.adapters.telegram],
        [channelAdapterKey('slack', SLACK_A_CHANNEL), this.adapters.slack],
        [channelAdapterKey('teams', TEAMS_A_CHANNEL), this.adapters.teams],
        // Email messages carry no provider target: they get the adapter stored
        // under the medium key.
        ['email', this.adapters.email],
      ]),
      channels: [TELEGRAM_A_CHANNEL, TELEGRAM_B_CHANNEL, SLACK_A_CHANNEL, TEAMS_A_CHANNEL],
    })
    awaitQueuedHandoffs(this.reader)
    const internals = this.reader as unknown as {
      sendReply: (msg: Message, content: string, ...rest: unknown[]) => Promise<void>
      sendSlackAnswerReply: (
        msg: Message,
        adapter: ChannelAdapter,
        answer: string,
        ...rest: unknown[]
      ) => Promise<void>
    }
    const sendReply = internals.sendReply.bind(this.reader)
    internals.sendReply = async (msg, content, ...rest) => {
      this.replies.push({ label: labelOf(msg), content })
      return sendReply(msg, content, ...rest)
    }
    const sendSlackAnswerReply = internals.sendSlackAnswerReply.bind(this.reader)
    internals.sendSlackAnswerReply = async (msg, adapter, answer, ...rest) => {
      this.replies.push({ label: labelOf(msg), content: answer })
      return sendSlackAnswerReply(msg, adapter, answer, ...rest)
    }
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async input => {
        const url = input instanceof Request ? input.url : String(input)
        const match = PROGRESS_STREAM_URL_RE.exec(url)
        if (!match) throw new Error(`unexpected fetch ${url}`)
        const taskId = decodeURIComponent(match[1])
        const ts = '2026-12-01T10:00:00.000Z'
        const body = new ReadableStream<Uint8Array>({
          start: controller => {
            const list = this.streams.get(taskId) ?? []
            list.push(controller)
            this.streams.set(taskId, list)
            controller.enqueue(sseFrame('waiting', { taskId, ts }))
            controller.enqueue(sseFrame('open', { taskId, ts }))
            // A late subscriber gets the sticky `suspended` of a task that waits
            // (mcp-host/src/progress/sseProgressReporter.ts:108-119).
            const task = this.mcp.get(taskId)
            if (task && !task.done && task.waiting) {
              controller.enqueue(
                sseFrame('suspended', {
                  taskId,
                  requestId: task.waiting,
                  displayName: 'Shell',
                  reason: 'approval_required',
                })
              )
            }
          },
          pull: () => {
            this.pulls.set(taskId, (this.pulls.get(taskId) ?? 0) + 1)
          },
        })
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      })
    )
  }

  /** Binds the channels to the injected adapters, as the production adapter pass does. */
  async bindChannels(): Promise<void> {
    await this.reader.initializeAdapters(
      new Map([
        ...channelCredentials([TELEGRAM_A_CHANNEL, TELEGRAM_B_CHANNEL], { sharedToken: true }),
        ...channelCredentials([SLACK_A_CHANNEL, TEAMS_A_CHANNEL]),
      ])
    )
  }

  /** Run `work` without awaiting it; errors are collected and fail the run at rest. */
  launch(work: Promise<unknown>, tracked = true): Tracked {
    const state: Tracked = { done: false }
    if (tracked) this.inFlight.push(state)
    work.then(
      () => {
        state.done = true
      },
      err => {
        state.done = true
        this.errors.push(err)
      }
    )
    return state
  }

  enqueue(taskId: string, frame: Uint8Array): void {
    const list = this.streams.get(taskId) ?? []
    if (list.length === 0) throw new Error(`no progress stream is open for ${taskId}`)
    for (const controller of list) controller.enqueue(frame)
  }

  /** The real store, projected to (copy label, chat, task, request). */
  store(): string[] {
    const map = (
      this.reader as unknown as {
        pendingApprovals: Map<
          string,
          { taskId: string; requestId: string; originalMessage: Message }
        >
      }
    ).pendingApprovals
    return [...map.values()]
      .map(entry => `${scopeOfMessage(entry.originalMessage)}|${entry.taskId}|${entry.requestId}`)
      .sort()
  }

  /** Every adapter send and edit made so far. */
  io(): { sends: number; edits: number } {
    const adapters = Object.values(this.adapters)
    return {
      sends: adapters.reduce((n, a) => n + vi.mocked(a.sendMessage).mock.calls.length, 0),
      edits: adapters.reduce((n, a) => n + vi.mocked(a.editMessage).mock.calls.length, 0),
    }
  }

  storeHolds(scope: string, taskId: string, requestId: string): boolean {
    return this.store().includes(`${scope}|${taskId}|${requestId}`)
  }
}

function labelOf(msg: Message): string {
  return msg.providerIdentity?.providerTarget?.communicationChannelName ?? msg.channelType
}
/** The bot scope of a message as the model names it: the receiving bot and its chat. */
function scopeOfMessage(msg: Message): string {
  return `${labelOf(msg)}@${msg.channelId}`
}

/** Resolve scheduled work until nothing is scheduled and no tracked work is open. */
async function settle(real: Real): Promise<void> {
  let idle = 0
  for (let turn = 0; ; turn += 1) {
    if (turn > 20000) throw new Error('settle: work pending with nothing scheduled')
    if (real.s.count() > 0) {
      idle = 0
      await real.s.waitAll()
      continue
    }
    const busy = real.inFlight.some(item => !item.done)
    idle = busy ? 0 : idle + 1
    if (idle >= 8) return
    await new Promise(resolve => setImmediate(resolve))
  }
}

async function driveUntil(real: Real, condition: () => boolean): Promise<void> {
  for (let turn = 0; turn < 20000; turn += 1) {
    if (condition()) return
    if (real.s.count() > 0) await real.s.waitOne()
    else await new Promise(resolve => setImmediate(resolve))
  }
  throw new Error('driveUntil: the condition never held')
}

// ── The reference model ──────────────────────────────────────────────────────

type Kind = 'tg-private' | 'tg-group' | 'tg-supergroup' | 'tg-forum' | 'slack' | 'teams' | 'email'
const KINDS: Kind[] = [
  'tg-private',
  'tg-group',
  'tg-supergroup',
  'tg-forum',
  'slack',
  'teams',
  'email',
]
const GROUP_KINDS: Kind[] = ['tg-group', 'tg-supergroup', 'tg-forum']
function isTelegram(kind: Kind): kind is keyof typeof CHATS {
  return kind.startsWith('tg-')
}

type Copy = {
  scope: string
  bot: BotName | null
  slot: string
  /** The Telegram update of the trigger, for button presses through the producer. */
  update?: TelegramUpdateMessage
  slackThread?: string
  statusId?: string
  tokens: string[]
  triggerPending: Tracked | null
  /** An approval of this copy's entry started its result poll (main.ts:2716). */
  pollStarted?: boolean
}
type Task = {
  id: string
  kind: Kind
  session: string
  copies: Copy[]
  state: 'running' | 'waiting' | 'done'
  requestId: string | null
  everSuspended: boolean
  sessionPick: Pick
}
type Entry = {
  scope: string
  taskId: string
  requestId: string
  slot: string
  session: string
  token?: string
}
type Coverage = Record<string, number>
type Model = {
  tasks: Task[]
  entries: Entry[]
  coverage: Coverage
  nextId: number
  /** Every adapter send and edit the model expects so far. */
  io: { sends: number; edits: number }
}

function bump(model: Model, name: string, by = 1): void {
  model.coverage[name] = (model.coverage[name] ?? 0) + by
}
/** Record the adapter sends and edits the model expects a command to make. */
function expectIO(model: Model, sends: number, edits: number): void {
  model.io.sends += sends
  model.io.edits += edits
}

/** Store a prompt: retire the other tasks' entries of its session (and on email, of its slot). */
function modelStore(model: Model, entry: Entry, email: boolean): void {
  const others = model.entries.filter(other => other.taskId !== entry.taskId)
  // Witnesses: a slot shared by two sessions (X8, X16 session not slot), and
  // an entry retired by its session (X16).
  if (!email && others.some(o => o.slot === entry.slot && o.session !== entry.session)) {
    bump(model, 'slotSharedAcrossSessions')
    if (entry.scope.startsWith('telegram-')) bump(model, 'telegramSlotSharedAcrossSessions')
  }
  if (others.some(o => o.session === entry.session)) bump(model, 'retiredBySession')
  model.entries = model.entries.filter(
    other =>
      other.taskId === entry.taskId ||
      (other.session !== entry.session && !(email && other.slot === entry.slot))
  )
  model.entries = model.entries.filter(
    other => !(other.scope === entry.scope && other.taskId === entry.taskId)
  )
  model.entries.push(entry)
}
/** A decision deletes the entry only while it still holds the decided request. */
function modelDecide(model: Model, scope: string, taskId: string, requestId: string): void {
  model.entries = model.entries.filter(
    e => !(e.scope === scope && e.taskId === taskId && e.requestId === requestId)
  )
}
function modelClear(model: Model, scope: string, taskId: string): void {
  model.entries = model.entries.filter(e => !(e.scope === scope && e.taskId === taskId))
}
/**
 * What a typed command decides: an entry, nothing (the miss reply), nothing
 * with the ambiguity notice, or nothing with the notice for a Telegram reply
 * to a message of the bot that is not a waiting prompt.
 */
type TypedTarget = Entry | undefined | 'ambiguous' | 'notWaitingPrompt'
/**
 * A typed command that is not a reply to a live prompt decides the slot's
 * entry when the slot holds exactly one, and nothing when it holds several.
 */
function countRuleTarget(model: Model, slot: string): Exclude<TypedTarget, 'notWaitingPrompt'> {
  const inSlot = model.entries.filter(e => e.slot === slot)
  if (inSlot.length > 1) return 'ambiguous'
  return inSlot[0]
}
/**
 * What a typed command in `scope` decides, as a Telegram reply to `replied`'s
 * status message or, with no `replied`, by the count rule in its slot.
 */
function replyTarget(
  model: Model,
  scope: string,
  replied: Copy | undefined,
  slotThread: string
): TypedTarget {
  const live = replied
    ? model.entries.find(
        e =>
          e.scope === scope &&
          model.tasks.some(t => t.id === e.taskId && t.copies.includes(replied))
      )
    : undefined
  // A reply to a message of this bot that is not a live prompt decides
  // nothing while an entry of this bot scope waits (R1).
  return (
    live ??
    (replied && model.entries.some(e => e.scope === scope)
      ? 'notWaitingPrompt'
      : countRuleTarget(model, slotOf(scope, slotThread)))
  )
}
function taskOf(model: Model, taskId: string): Task {
  const task = model.tasks.find(t => t.id === taskId)
  if (!task) throw new Error(`model has no task ${taskId}`)
  return task
}
/**
 * The session of one copy's entry, as channel-reader groups it
 * (`mcpHostSessionOf`): the task's conversation plus the CommunicationChannel
 * that delivered the copy, on Telegram, Slack and Teams. Email has no
 * CommunicationChannel part.
 */
function copySession(task: Task, copy: Copy): string {
  if (task.kind === 'email') return task.session
  const channelName = copy.bot
    ? BOTS[copy.bot].channelName
    : task.kind === 'slack'
      ? 'slack-a'
      : 'teams-a'
  return JSON.stringify([task.session, `channels/${channelName}`])
}
/** mcp-host holds one task per session: a session is free once its tasks are resolved. */
function sessionFree(model: Model, session: string): boolean {
  return model.tasks
    .filter(t => t.session === session)
    .every(t => t.state === 'done' || (t.state === 'running' && t.everSuspended))
}
function newestInSession(model: Model, task: Task): boolean {
  const ofSession = model.tasks.filter(t => t.session === task.session)
  return ofSession.at(-1) === task
}
function botBlocked(model: Model, bot: BotName | null): boolean {
  if (bot === null) return false
  return model.tasks.some(t =>
    t.copies.some(c => c.bot === bot && c.triggerPending !== null && !c.triggerPending.done)
  )
}

function telegramScope(kind: keyof typeof CHATS, bot: BotName): string {
  return `${BOTS[bot].channelName}@${CHATS[kind].id}`
}
const SLACK_SCOPE = 'slack-a@C0FIXTURE'
const TEAMS_SCOPE = 'teams-a@a:teams-personal-chat'
const EMAIL_SCOPE = 'email@INBOX'
function slotOf(scope: string, thread: string): string {
  return JSON.stringify([scope, thread])
}

/** Checks at rest: the real store equals the model, and no launched work failed. */
function violationsAtRest(model: Model, real: Real): string[] {
  const violations: string[] = []
  if (real.errors.length > 0) violations.push(`errors: ${real.errors.map(String).join('; ')}`)
  const expected = model.entries.map(e => `${e.scope}|${e.taskId}|${e.requestId}`).sort()
  const actual = real.store()
  if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    // S-E (no other entry removed), L4 (no entry after exit) and the reference model.
    violations.push(`store: expected ${JSON.stringify(expected)} got ${JSON.stringify(actual)}`)
  }
  // No unsolicited output: every adapter send and edit is one the model expects.
  const io = real.io()
  if (io.sends !== model.io.sends || io.edits !== model.io.edits) {
    violations.push(`io: expected ${JSON.stringify(model.io)} got ${JSON.stringify(io)}`)
  }
  for (const entry of model.entries) {
    const task = taskOf(model, entry.taskId)
    // L3 precondition: every live entry of a channel with buttons has the button of its request.
    if (
      task.kind !== 'email' &&
      task.state === 'waiting' &&
      entry.requestId === task.requestId &&
      !entry.token
    ) {
      violations.push(`entry ${entry.scope}|${entry.taskId} has no button`)
    }
  }
  return violations
}

/** S-C: in a group, the taught commands of a prompt name its bot only. */
function taughtCommandViolations(text: string, bot: BotName): string[] {
  const out: string[] = []
  for (const match of text.matchAll(/\/(approve|deny)(@[A-Za-z0-9_]+)?/g)) {
    if (match[2] !== `@${BOTS[bot].username}`)
      out.push(`prompt teaches ${match[0]} through bot ${bot}`)
  }
  return out
}

// ── Message delivery through the real reader ─────────────────────────────────

/** Deliver one message of `copy`'s conversation through its bot or channel. */
function deliverToReader(
  real: Real,
  kind: Kind,
  payload: Message | SlackMessageHandoff | TeamsMessageHandoff
): Promise<unknown> {
  if (kind === 'slack') return real.reader.handleSlackHandoff(payload as SlackMessageHandoff)
  if (kind === 'teams') return real.reader.handleTeamsHandoff(payload as TeamsMessageHandoff)
  return real.reader.handleMessages([payload as Message])
}

function tokenOf(options: unknown): string | null {
  const match = /tool:a:([A-Za-z0-9_-]+)/.exec(JSON.stringify(options ?? {}))
  return match ? match[0] : null
}

async function statusEdits(real: Real, kind: Kind, statusId: string) {
  const adapter = real.adapters[isTelegram(kind) ? 'telegram' : (kind as 'slack' | 'teams')]
  return vi
    .mocked(adapter.editMessage)
    .mock.calls.filter(call => call[1] === statusId)
    .map(call => ({ content: call[2], token: tokenOf(call[3] as SendMessageOptions | undefined) }))
}

/** A typed approval command in `copy`'s slot, in the form the prompt teaches. */
function typedCommand(
  kind: Kind,
  bot: BotName | null,
  decision: Decision,
  where: {
    topic?: number
    thread?: string
    asReply?: boolean
    chain?: number
    emailThread?: string
    /** The prompt message a Telegram reply answers. */
    replyToMessageId?: string
  },
  form: 'taught' | 'bare'
): Message | SlackMessageHandoff | TeamsMessageHandoff {
  const command = `/${decision}`
  if (isTelegram(kind)) {
    if (!bot) throw new Error('a Telegram command needs a bot')
    const text =
      kind === 'tg-private' || form === 'bare' ? command : `${command}@${BOTS[bot].username}`
    const options = {
      ...(kind === 'tg-forum'
        ? { topic: where.topic }
        : where.asReply
          ? { replyChain: where.chain }
          : {}),
      ...(where.asReply ? { replyTo: botUser(bot) } : {}),
      ...(where.asReply && where.replyToMessageId
        ? { replyToMessageId: where.replyToMessageId }
        : {}),
    }
    return buildThrough(bot, telegramUpdate(CHATS[kind], text, options))
  }
  if (kind === 'slack')
    return slackHandoff(command, form === 'taught', where.thread ?? SLACK_THREADS[0])
  if (kind === 'teams') return teamsHandoff(command).handoff
  return email(command, where.emailThread)
}

function buttonPress(
  kind: Kind,
  copy: Copy,
  token: string
): Message | SlackMessageHandoff | TeamsMessageHandoff {
  if (isTelegram(kind)) {
    if (!copy.bot || !copy.update) throw new Error('a Telegram copy without its trigger')
    return buildPressThrough(copy.bot, copy.update, token)
  }
  if (kind === 'slack') return slackHandoff(token, false, copy.slackThread ?? SLACK_THREADS[0])
  return teamsHandoff(token).handoff
}

/** The result a decision for `entry` gets from mcp-host, predicted by the model. */
function predictedSuccess(model: Model, entry: Entry): boolean {
  const task = taskOf(model, entry.taskId)
  return task.state === 'waiting' && task.requestId === entry.requestId
}
function applyDecision(model: Model, entry: Entry, success: boolean, decision: Decision): void {
  modelDecide(model, entry.scope, entry.taskId, entry.requestId)
  const task = taskOf(model, entry.taskId)
  // The reply to the command, and on success the status edit of a stream
  // task (updateStatusAfterDecision, main.ts:2662 and :2710).
  expectIO(model, 1, success && task.kind !== 'email' ? 1 : 0)
  if (success) {
    task.state = 'running'
    task.requestId = null
    // An approval starts the copy's result poll (main.ts:2716); a denial does not.
    const copy = task.copies.find(c => c.scope === entry.scope)
    if (decision === 'approve' && task.kind !== 'email' && copy) copy.pollStarted = true
  }
}

/** Run one decision (typed command or button) to rest and check it against `expected`. */
async function runDecision(
  model: Model,
  real: Real,
  kind: Kind,
  payload: Message | SlackMessageHandoff | TeamsMessageHandoff,
  label: string,
  decision: Decision,
  expected: TypedTarget,
  typed: boolean
): Promise<void> {
  const decisionsBefore = real.decisions.length
  const repliesBefore = real.replies.length
  const sendsBefore = vi.mocked(real.rpc.sendMessage).mock.calls.length
  real.launch(deliverToReader(real, kind, payload))
  await settle(real)
  const decided = real.decisions.slice(decisionsBefore)
  const replies = real.replies.slice(repliesBefore)
  // S-F: an approval command is never forwarded as chat.
  expect(vi.mocked(real.rpc.sendMessage).mock.calls.length).toBe(sendsBefore)
  // C-1: at most one decision RPC and one reply.
  expect(replies.every(r => r.label === label)).toBe(true)
  if (expected === 'ambiguous') {
    // R4-M1: a typed command that no prompt ties to an entry, in a slot that
    // holds several, decides nothing and points to the buttons.
    if (!typed) throw new Error('a button press is never ambiguous')
    expect(decided).toEqual([])
    expect(replies.map(r => r.content)).toEqual([
      isTelegram(kind) ? AMBIGUOUS_NOTICE_TELEGRAM : AMBIGUOUS_NOTICE,
    ])
    expectIO(model, 1, 0)
    bump(model, 'ambiguousNotices')
    return
  }
  if (expected === 'notWaitingPrompt') {
    // R1: a Telegram reply to a message of this bot that is not the prompt of
    // a waiting entry decides nothing while an entry of the bot scope waits.
    if (!typed || !isTelegram(kind)) throw new Error('only a typed Telegram reply gets it')
    expect(decided).toEqual([])
    expect(replies.map(r => r.content)).toEqual([NOT_WAITING_PROMPT_NOTICE_TELEGRAM])
    expectIO(model, 1, 0)
    bump(model, 'notWaitingPromptNotices')
    return
  }
  if (!expected) {
    // S-D, no entry: the miss text and nothing else.
    expect(decided).toEqual([])
    expect(replies.map(r => r.content)).toEqual([NO_PENDING_REPLY])
    expectIO(model, 1, 0)
    bump(model, 'missReplies')
    return
  }
  const success = predictedSuccess(model, expected)
  // L1, S-A, S-B, S-D: exactly one decision, for the entry the model holds.
  expect(decided).toEqual([{ kind: decision, requestId: expected.requestId, success }])
  expect(replies.map(r => r.content)).toEqual([
    success ? (typed ? typedAck(decision, expected) : ACK[decision]) : NOT_PENDING_REPLY,
  ])
  bump(model, 'decisionRpcs')
  if (!success) bump(model, 'refusals')
  applyDecision(model, expected, success, decision)
}

// ── Commands ─────────────────────────────────────────────────────────────────

type Cmd = fc.AsyncCommand<Model, Real>
type Pick = number

function pick<T>(items: T[], index: Pick): T {
  return items[index % items.length]
}

/** Trigger (bot, session, topic): a message that starts a task through one or both bots. */
class TriggerCommand implements Cmd {
  constructor(
    readonly kind: Kind,
    readonly bots: BotName[],
    readonly session: Pick,
    readonly rendered: boolean,
    readonly reuse: boolean
  ) {}

  /**
   * The session index: with reuse, the session of an earlier task of this
   * conversation once it is free, so that one session holds several tasks.
   */
  private sessionPick(model: Model): Pick {
    if (!this.reuse || this.kind === 'teams') return this.session
    const earlier = model.tasks.filter(t => t.kind === this.kind && sessionFree(model, t.session))
    // Prefer a session that still holds an entry of a resolved task (the
    // other bot's copy of a duplicate delivery), which the next prompt retires.
    const holdingEntry = earlier.filter(t => model.entries.some(e => e.taskId === t.id))
    return (holdingEntry.at(-1) ?? earlier.at(-1))?.sessionPick ?? this.session
  }

  private plan(model: Model) {
    const { kind } = this
    const sp = this.sessionPick(model)
    const bots: Array<BotName | null> = !isTelegram(kind)
      ? [null]
      : kind === 'tg-private'
        ? [this.bots[0]]
        : this.bots
    let sessionKey: string
    if (isTelegram(kind)) {
      const thread = kind === 'tg-forum' ? pick([...TOPICS], sp) : pick([...REPLY_CHAINS], sp)
      sessionKey = JSON.stringify([
        kind === 'tg-private' ? 'private' : kind,
        CHATS[kind].id,
        thread ?? '',
      ])
    } else if (kind === 'slack')
      sessionKey = JSON.stringify(['slack', pick([...SLACK_THREADS], sp)])
    else if (kind === 'teams') sessionKey = JSON.stringify(['teams', 'personal-chat'])
    else sessionKey = JSON.stringify(['email', pick([...EMAIL_THREADS], sp) ?? ''])
    return { bots, sessionKey }
  }

  check(model: Readonly<Model>): boolean {
    const { bots, sessionKey } = this.plan(model as Model)
    return (
      sessionFree(model as Model, sessionKey) && bots.every(b => !botBlocked(model as Model, b))
    )
  }

  async run(model: Model, real: Real): Promise<void> {
    const { kind } = this
    const sp = this.sessionPick(model)
    const { bots, sessionKey } = this.plan(model)
    model.nextId += 1
    const taskId = `task-${model.nextId}`
    const text = `run tool ${model.nextId}`
    const task: Task = {
      id: taskId,
      kind,
      session: sessionKey,
      copies: [],
      state: 'running',
      requestId: null,
      everSuspended: false,
      sessionPick: sp,
    }
    real.mcp.set(taskId, { waiting: null, rendered: this.rendered })
    const sendsBefore = vi.mocked(real.rpc.sendMessage).mock.calls.length

    if (kind === 'email') {
      const thread = pick([...EMAIL_THREADS], sp)
      const requestId = `req-${model.nextId}`
      real.mcp.set(taskId, { waiting: requestId, rendered: true })
      real.sendAnswers.push({
        success: true,
        status: 'waiting_approval',
        approval: { taskId, requestId, userId: 'user@example.com', notification: SERVER_TEXT },
      })
      const repliesBefore = real.replies.length
      real.launch(real.reader.handleMessages([email(text, thread)]))
      await settle(real)
      expect(real.replies.slice(repliesBefore).map(r => r.content)).toEqual([SERVER_TEXT])
      const slot = slotOf(EMAIL_SCOPE, '')
      task.copies.push({ scope: EMAIL_SCOPE, bot: null, slot, tokens: [], triggerPending: null })
      expectIO(model, 1, 0)
      task.state = 'waiting'
      task.requestId = requestId
      task.everSuspended = true
      model.tasks.push(task)
      modelStore(model, { scope: EMAIL_SCOPE, taskId, requestId, slot, session: sessionKey }, true)
      bump(model, 'trigger:email')
      expect(vi.mocked(real.rpc.sendMessage).mock.calls.length).toBe(sendsBefore + 1)
      return
    }

    const update = isTelegram(kind)
      ? telegramUpdate(
          CHATS[kind],
          text,
          kind === 'tg-forum'
            ? { topic: pick([...TOPICS], sp) }
            : pick([...REPLY_CHAINS], sp) === undefined
              ? {}
              : { replyChain: pick([...REPLY_CHAINS], sp), replyTo: SENDER }
        )
      : undefined
    const slackThread = kind === 'slack' ? pick([...SLACK_THREADS], sp) : undefined
    for (const bot of bots) {
      real.sendAnswers.push({ success: true, taskId, status: 'pending' })
      const adapter = real.adapters[isTelegram(kind) ? 'telegram' : (kind as 'slack' | 'teams')]
      const postsBefore = vi.mocked(adapter.sendMessage).mock.results.length
      let payload: Message | SlackMessageHandoff | TeamsMessageHandoff
      let scope: string
      let slot: string
      if (isTelegram(kind) && bot && update) {
        payload = buildThrough(bot, update)
        scope = telegramScope(kind, bot)
        slot = slotOf(scope, kind === 'tg-forum' ? String(update.message_thread_id) : '')
      } else if (kind === 'slack' && slackThread) {
        payload = slackHandoff(text, true, slackThread)
        scope = SLACK_SCOPE
        slot = slotOf(scope, slackThread)
      } else {
        const teams = teamsHandoff(text)
        payload = teams.handoff
        scope = TEAMS_SCOPE
        slot = slotOf(scope, '')
      }
      // The trigger's handleMessages resolves when the task suspends or ends.
      const triggerPending = real.launch(deliverToReader(real, kind, payload), false)
      await settle(real)
      const posts = vi.mocked(adapter.sendMessage).mock.results
      // Liveness witness: the async flow posted the status message.
      expect(posts.length).toBe(postsBefore + 1)
      const statusId = (await posts[postsBefore].value) as string
      task.copies.push({
        scope,
        bot,
        slot,
        update,
        slackThread,
        statusId,
        tokens: [],
        triggerPending: isTelegram(kind) ? triggerPending : null,
      })
      expectIO(model, 1, 0)
    }
    // S-F: the trigger reaches mcp-host once per receiving bot.
    expect(vi.mocked(real.rpc.sendMessage).mock.calls.length).toBe(sendsBefore + bots.length)
    model.tasks.push(task)
    bump(model, `trigger:${kind}`)
    if (bots.length === 2) bump(model, 'duplicateDeliveries')
  }

  toString(): string {
    return `Trigger(${this.kind}, ${this.bots.join('+')}, s${this.session}${this.reuse ? ' reuse' : ''}, ${this.rendered ? 'rendered' : 'fallback'})`
  }
}

function streamTasks(model: Model): Task[] {
  return model.tasks.filter(t => t.kind !== 'email' && t.state !== 'done')
}

/** Suspend a running task on a new request; returns the new request id. */
async function suspend(model: Model, real: Real, task: Task): Promise<string> {
  model.nextId += 1
  const requestId = `req-${model.nextId}`
  const mcpTask = real.mcp.get(task.id)
  if (!mcpTask) throw new Error(`mcp-host has no ${task.id}`)
  mcpTask.waiting = requestId
  real.enqueue(
    task.id,
    sseFrame('suspended', {
      taskId: task.id,
      requestId,
      displayName: 'Shell',
      reason: 'approval_required',
    })
  )
  return requestId
}

/** After a suspension reached rest: record each copy's prompt in the model. */
async function recordPrompts(
  model: Model,
  real: Real,
  task: Task,
  requestId: string
): Promise<void> {
  task.state = 'waiting'
  task.requestId = requestId
  task.everSuspended = true
  for (const copy of task.copies) await recordPrompt(model, real, task, copy, requestId)
}

/** Record one copy's prompt of `requestId` in the model. */
async function recordPrompt(
  model: Model,
  real: Real,
  task: Task,
  copy: Copy,
  requestId: string
): Promise<void> {
  const edits = await statusEdits(real, task.kind, copy.statusId ?? '')
  const prompt = edits.filter(edit => edit.token !== null).at(-1)
  // Liveness witness: the prompt of the new request reached the status message.
  expect(prompt?.token).toBeTruthy()
  const token = prompt?.token ?? ''
  expect(copy.tokens).not.toContain(token)
  copy.tokens.push(token)
  expectIO(model, 0, 1)
  if (copy.bot && GROUP_KINDS.includes(task.kind)) {
    expect(taughtCommandViolations(prompt?.content ?? '', copy.bot)).toEqual([])
    if (!(prompt?.content ?? '').startsWith(SERVER_TEXT)) bump(model, 'groupFallbackPrompts')
  }
  modelStore(
    model,
    {
      scope: copy.scope,
      taskId: task.id,
      requestId,
      slot: copy.slot,
      session: copySession(task, copy),
      token,
    },
    false
  )
  if (copy.triggerPending) expect(copy.triggerPending.done).toBe(true)
}

/** DeliverPrompt (task) and Resuspend (task): the task asks for approval. */
class SuspendCommand implements Cmd {
  constructor(
    readonly again: boolean,
    readonly index: Pick
  ) {}

  private eligible(model: Model): Task[] {
    return streamTasks(model).filter(
      t => t.state === 'running' && t.everSuspended === this.again && newestInSession(model, t)
    )
  }

  check(model: Readonly<Model>): boolean {
    return this.eligible(model as Model).length > 0
  }

  async run(model: Model, real: Real): Promise<void> {
    const task = pick(this.eligible(model), this.index)
    const requestId = await suspend(model, real, task)
    await settle(real)
    await recordPrompts(model, real, task, requestId)
    bump(model, this.again ? 'resuspends' : 'prompts')
  }

  toString(): string {
    return `${this.again ? 'Resuspend' : 'DeliverPrompt'}(#${this.index})`
  }
}

type Where = { topic: Pick; thread: Pick; asReply: boolean; chain: Pick; emailThread: Pick }
function whereOf(kind: Kind, where: Where) {
  return {
    topic: pick([...TOPICS], where.topic),
    thread: pick([...SLACK_THREADS], where.thread),
    asReply: where.asReply,
    chain: pick([4242, 4343], where.chain),
    emailThread: pick([...EMAIL_THREADS], where.emailThread),
    slotThread:
      kind === 'tg-forum'
        ? String(pick([...TOPICS], where.topic))
        : kind === 'slack'
          ? pick([...SLACK_THREADS], where.thread)
          : '',
  }
}
function scopeFor(kind: Kind, bot: BotName): string {
  if (isTelegram(kind)) return telegramScope(kind, bot)
  return kind === 'slack' ? SLACK_SCOPE : kind === 'teams' ? TEAMS_SCOPE : EMAIL_SCOPE
}

/** TypeTaught (bot, topic, as reply, reply-chain id): the command the prompt teaches. */
class TypeTaughtCommand implements Cmd {
  constructor(
    readonly kind: Kind,
    readonly bot: BotName,
    readonly decision: Decision,
    readonly where: Where
  ) {}

  check(model: Readonly<Model>): boolean {
    return !botBlocked(model as Model, isTelegram(this.kind) ? this.bot : null)
  }

  async run(model: Model, real: Real): Promise<void> {
    const where: Omit<ReturnType<typeof whereOf>, 'topic'> & { topic: number } = whereOf(
      this.kind,
      this.where
    )
    const bot = isTelegram(this.kind) ? this.bot : null
    const scope = scopeFor(this.kind, this.bot)
    // A Telegram reply goes to the status message of one of this bot's
    // copies in this chat: the message its prompts are edited into.
    const candidates =
      isTelegram(this.kind) && where.asReply
        ? model.tasks.flatMap(t =>
            t.kind === this.kind ? t.copies.filter(c => c.scope === scope && c.statusId) : []
          )
        : []
    const replied = candidates.length > 0 ? pick(candidates, this.where.chain) : undefined
    if (replied && this.kind === 'tg-forum') {
      // A reply stays in the replied-to message's topic.
      where.topic = replied.update?.message_thread_id ?? where.topic
      where.slotThread = String(where.topic)
    }
    const expected = replyTarget(model, scope, replied, where.slotThread)
    const payload = typedCommand(
      this.kind,
      bot,
      this.decision,
      { ...where, ...(replied ? { replyToMessageId: replied.statusId } : {}) },
      'taught'
    )
    await runDecision(
      model,
      real,
      this.kind,
      payload,
      scope.split('@')[0],
      this.decision,
      expected,
      true
    )
    // With a replied message, an entry target is the live entry of its task.
    if (replied && typeof expected === 'object') bump(model, 'replyToPromptDecisions')
  }

  toString(): string {
    return `TypeTaught(${this.kind}, ${this.bot}, ${this.decision}, ${JSON.stringify(this.where)})`
  }
}

/**
 * ReplyToIdlePrompt (copy): the taught command as a Telegram reply to the status
 * message of a copy whose task has no entry in the copy's scope, while another
 * entry of that scope waits (R1). TypeTaught draws kind, bot and copy blind and
 * reaches this state only a few times per test; this command selects it.
 */
class ReplyToIdlePromptCommand implements Cmd {
  constructor(
    readonly index: Pick,
    readonly chain: Pick,
    readonly decision: Decision
  ) {}

  private candidates(model: Model): Array<{ task: Task; copy: Copy }> {
    return model.tasks.flatMap(task =>
      isTelegram(task.kind)
        ? task.copies
            .filter(
              copy =>
                copy.statusId !== undefined &&
                !botBlocked(model, copy.bot) &&
                !model.entries.some(e => e.scope === copy.scope && e.taskId === task.id) &&
                model.entries.some(e => e.scope === copy.scope)
            )
            .map(copy => ({ task, copy }))
        : []
    )
  }

  check(model: Readonly<Model>): boolean {
    return this.candidates(model as Model).length > 0
  }

  async run(model: Model, real: Real): Promise<void> {
    const { task, copy } = pick(this.candidates(model), this.index)
    // A reply stays in the replied-to message's topic.
    const topic = task.kind === 'tg-forum' ? copy.update?.message_thread_id : undefined
    const expected = replyTarget(model, copy.scope, copy, topic === undefined ? '' : String(topic))
    if (expected !== 'notWaitingPrompt') {
      throw new Error(`ReplyToIdlePrompt: the model predicts ${JSON.stringify(expected)}`)
    }
    const payload = typedCommand(
      task.kind,
      copy.bot,
      this.decision,
      {
        topic,
        asReply: true,
        chain: pick([4242, 4343], this.chain),
        replyToMessageId: copy.statusId,
      },
      'taught'
    )
    await runDecision(
      model,
      real,
      task.kind,
      payload,
      copy.scope.split('@')[0],
      this.decision,
      expected,
      true
    )
  }

  toString(): string {
    return `ReplyToIdlePrompt(#${this.index}, chain #${this.chain}, ${this.decision})`
  }
}

/**
 * TypeInSharedSlot (slot): the taught command, not as a reply, in a slot that
 * holds several entries (R4-M1). TypeTaught reaches this state only by a blind
 * draw; this command selects it.
 */
class TypeInSharedSlotCommand implements Cmd {
  constructor(
    readonly index: Pick,
    readonly decision: Decision
  ) {}

  private candidates(model: Model): Array<{ slot: string; task: Task; copy: Copy }> {
    return [...new Set(model.entries.map(e => e.slot))].flatMap(slot => {
      const inSlot = model.entries.filter(e => e.slot === slot)
      if (inSlot.length < 2) return []
      const task = taskOf(model, inSlot[0].taskId)
      const copy = task.copies.find(c => c.scope === inSlot[0].scope)
      if (!copy) throw new Error(`model task ${task.id} has no copy in ${inSlot[0].scope}`)
      return botBlocked(model, copy.bot) ? [] : [{ slot, task, copy }]
    })
  }

  check(model: Readonly<Model>): boolean {
    return this.candidates(model as Model).length > 0
  }

  async run(model: Model, real: Real): Promise<void> {
    const { slot, task, copy } = pick(this.candidates(model), this.index)
    const [scope, thread] = JSON.parse(slot) as [string, string]
    const expected = replyTarget(model, scope, undefined, thread)
    if (expected !== 'ambiguous') {
      throw new Error(`TypeInSharedSlot: the model predicts ${JSON.stringify(expected)}`)
    }
    const payload = typedCommand(
      task.kind,
      copy.bot,
      this.decision,
      { topic: task.kind === 'tg-forum' ? Number(thread) : undefined, thread, asReply: false },
      'taught'
    )
    await runDecision(
      model,
      real,
      task.kind,
      payload,
      scope.split('@')[0],
      this.decision,
      expected,
      true
    )
  }

  toString(): string {
    return `TypeInSharedSlot(#${this.index}, ${this.decision})`
  }
}

/** TypeBare: a command that names no bot where several bots share the conversation. */
class TypeBareCommand implements Cmd {
  constructor(
    readonly kind: 'tg-group' | 'tg-supergroup' | 'tg-forum' | 'slack',
    readonly bot: BotName,
    readonly where: Where
  ) {}

  check(model: Readonly<Model>): boolean {
    return !botBlocked(model as Model, this.kind === 'slack' ? null : this.bot)
  }

  async run(model: Model, real: Real): Promise<void> {
    const where = whereOf(this.kind, this.where)
    const bot = this.kind === 'slack' ? null : this.bot
    const payload = typedCommand(this.kind, bot, 'approve', where, 'bare')
    const decisionsBefore = real.decisions.length
    const repliesBefore = real.replies.length
    const sendsBefore = vi.mocked(real.rpc.sendMessage).mock.calls.length
    real.launch(deliverToReader(real, this.kind, payload))
    await settle(real)
    // S-C: a command that names no bot decides nothing and gets the notice.
    expect(real.decisions.slice(decisionsBefore)).toEqual([])
    expect(real.replies.slice(repliesBefore).map(r => r.content)).toEqual([
      this.kind === 'slack' ? SLACK_NOTICE : telegramNotice(BOTS[this.bot].username),
    ])
    expect(vi.mocked(real.rpc.sendMessage).mock.calls.length).toBe(sendsBefore)
    expectIO(model, 1, 0)
    bump(model, 'notices')
  }

  toString(): string {
    return `TypeBare(${this.kind}, ${this.bot}, ${JSON.stringify(this.where)})`
  }
}

function copiesWithButtons(model: Model): Array<{ task: Task; copy: Copy }> {
  return model.tasks.flatMap(task =>
    task.kind === 'email'
      ? []
      : task.copies.filter(c => c.tokens.length > 0).map(copy => ({ task, copy }))
  )
}

/** PressButton (task): the newest button of a copy, or an older one. */
class PressButtonCommand implements Cmd {
  constructor(
    readonly index: Pick,
    readonly older: boolean,
    readonly decision: Decision
  ) {}

  private eligible(model: Model) {
    return copiesWithButtons(model).filter(({ copy }) => !botBlocked(model, copy.bot))
  }

  check(model: Readonly<Model>): boolean {
    return this.eligible(model as Model).length > 0
  }

  async run(model: Model, real: Real): Promise<void> {
    const { task, copy } = pick(this.eligible(model), this.index)
    const token = this.older ? copy.tokens[0] : (copy.tokens.at(-1) ?? '')
    const button = this.decision === 'approve' ? token : token.replace('tool:a:', 'tool:d:')
    const expected = model.entries.find(e => e.scope === copy.scope && e.token === token)
    if (!expected && copy.tokens.length > 1) bump(model, 'olderButtonMisses')
    await runDecision(
      model,
      real,
      task.kind,
      buttonPress(task.kind, copy, button),
      copy.scope.split('@')[0],
      this.decision,
      expected,
      false
    )
    if (expected) bump(model, 'buttonDecisions')
  }

  toString(): string {
    return `PressButton(#${this.index}, ${this.older ? 'older' : 'newest'}, ${this.decision})`
  }
}

/** RefuseAsNotPending (task): mcp-host resolved the request elsewhere; the button is refused. */
class RefuseAsNotPendingCommand implements Cmd {
  constructor(readonly index: Pick) {}

  private eligible(model: Model) {
    return copiesWithButtons(model).filter(
      ({ task, copy }) =>
        task.state === 'waiting' &&
        !botBlocked(model, copy.bot) &&
        model.entries.some(
          e => e.scope === copy.scope && e.taskId === task.id && e.requestId === task.requestId
        )
    )
  }

  check(model: Readonly<Model>): boolean {
    return this.eligible(model as Model).length > 0
  }

  async run(model: Model, real: Real): Promise<void> {
    const { task, copy } = pick(this.eligible(model), this.index)
    const mcpTask = real.mcp.get(task.id)
    if (!mcpTask) throw new Error(`mcp-host has no ${task.id}`)
    // Decided through another way (another bot's copy, Desktop): no longer pending.
    mcpTask.waiting = null
    task.state = 'running'
    task.requestId = null
    const token = copy.tokens.at(-1) ?? ''
    const expected = model.entries.find(e => e.scope === copy.scope && e.token === token)
    expect(expected).toBeDefined()
    await runDecision(
      model,
      real,
      task.kind,
      buttonPress(task.kind, copy, token),
      copy.scope.split('@')[0],
      'approve',
      expected,
      false
    )
  }

  toString(): string {
    return `RefuseAsNotPending(#${this.index})`
  }
}

/** Terminal (task): the task ends; its entries go (L4). */
class TerminalCommand implements Cmd {
  constructor(
    readonly index: Pick,
    readonly status: 'completed' | 'failed' | 'cancelled'
  ) {}

  check(model: Readonly<Model>): boolean {
    return streamTasks(model as Model).length > 0
  }

  async run(model: Model, real: Real): Promise<void> {
    const task = pick(streamTasks(model), this.index)
    const mcpTask = real.mcp.get(task.id)
    if (!mcpTask) throw new Error(`mcp-host has no ${task.id}`)
    mcpTask.waiting = null
    mcpTask.done = true
    if (this.status === 'completed')
      mcpTask.result = { success: true, status: 'completed', response: 'All done.' }
    const editsBefore = await Promise.all(
      task.copies.map(c => statusEdits(real, task.kind, c.statusId ?? ''))
    )
    real.enqueue(
      task.id,
      sseFrame('terminal', {
        taskId: task.id,
        status: this.status,
        ...(this.status === 'failed'
          ? { error: { code: 'llm_error', message: 'boom', retryable: false, provider: 'fixture' } }
          : {}),
      })
    )
    await settle(real)
    // A failed run shows the fixed run error text on every channel (main.ts
    // onTerminal); the Host's message is only logged.
    const text = {
      completed: 'All done.',
      failed: runErrorText(false),
      cancelled: 'Request cancelled.',
    }[this.status]
    for (const [i, copy] of task.copies.entries()) {
      const edits = await statusEdits(real, task.kind, copy.statusId ?? '')
      // Liveness witness: the terminal reached each copy's status message.
      expect(edits.slice(editsBefore[i].length).map(e => e.content)).toContain(text)
      expectIO(model, 0, 1)
      modelClear(model, copy.scope, task.id)
      if (copy.triggerPending) expect(copy.triggerPending.done).toBe(true)
    }
    task.state = 'done'
    task.requestId = null
    bump(model, `terminal:${this.status}`)
  }

  toString(): string {
    return `Terminal(#${this.index}, ${this.status})`
  }
}

/** OrdinaryMessage: chat reaches mcp-host whatever the store holds (S-F). */
class OrdinaryMessageCommand implements Cmd {
  constructor(
    readonly kind: Kind,
    readonly bot: BotName,
    readonly where: Where
  ) {}

  check(model: Readonly<Model>): boolean {
    return !botBlocked(model as Model, isTelegram(this.kind) ? this.bot : null)
  }

  async run(model: Model, real: Real): Promise<void> {
    const text = 'what is the weather'
    const where = whereOf(this.kind, this.where)
    let payload: Message | SlackMessageHandoff | TeamsMessageHandoff
    if (isTelegram(this.kind)) {
      const options = this.kind === 'tg-forum' ? { topic: where.topic } : {}
      payload = buildThrough(this.bot, telegramUpdate(CHATS[this.kind], text, options))
    } else if (this.kind === 'slack') payload = slackHandoff(text, true, where.thread)
    else if (this.kind === 'teams') payload = teamsHandoff(text).handoff
    else payload = email(text, where.emailThread)
    real.sendAnswers.push({ success: true, status: 'completed', response: 'ok' })
    const sends = vi.mocked(real.rpc.sendMessage).mock.calls
    const sendsBefore = sends.length
    const decisionsBefore = real.decisions.length
    const repliesBefore = real.replies.length
    real.launch(deliverToReader(real, this.kind, payload))
    await settle(real)
    expect(sends.length).toBe(sendsBefore + 1)
    expect((sends[sendsBefore][0] as Message).content).toBe(text)
    expect(real.decisions.slice(decisionsBefore)).toEqual([])
    expect(real.replies.slice(repliesBefore).map(r => r.content)).toEqual(['ok'])
    expectIO(model, 1, 0)
    bump(model, 'ordinaryMessages')
  }

  toString(): string {
    return `OrdinaryMessage(${this.kind}, ${this.bot})`
  }
}

/**
 * G6: a button press is in flight when the same task asks again. mcp-host
 * decides R1, the task stores R2, and the press's answer arrives in the
 * order the scheduler picks; R2 stays in every order.
 */
class PressWhileTaskAsksAgainCommand implements Cmd {
  constructor(readonly index: Pick) {}

  private eligible(model: Model) {
    return copiesWithButtons(model).filter(
      ({ task, copy }) =>
        task.state === 'waiting' &&
        newestInSession(model, task) &&
        !botBlocked(model, copy.bot) &&
        model.entries.some(
          e => e.scope === copy.scope && e.taskId === task.id && e.requestId === task.requestId
        )
    )
  }

  check(model: Readonly<Model>): boolean {
    return this.eligible(model as Model).length > 0
  }

  async run(model: Model, real: Real): Promise<void> {
    const { task, copy } = pick(this.eligible(model), this.index)
    const r1 = task.requestId ?? ''
    const token = copy.tokens.at(-1) ?? ''
    const entry = model.entries.find(e => e.scope === copy.scope && e.token === token)
    if (!entry) throw new Error('eligible copy without its entry')
    let r2 = ''
    real.onDecisionReturn = requestId => {
      if (requestId === r1 && r2 && real.storeHolds(copy.scope, task.id, r2)) {
        bump(model, 'g6:r2StoredBeforeR1Returned')
      }
    }
    const decisionsBefore = real.decisions.length
    const repliesBefore = real.replies.length
    real.launch(deliverToReader(real, task.kind, buttonPress(task.kind, copy, token)))
    await driveUntil(real, () => real.decisions.length > decisionsBefore)
    r2 = await suspend(model, real, task)
    await settle(real)
    real.onDecisionReturn = null
    expect(real.decisions.slice(decisionsBefore)).toEqual([
      { kind: 'approve', requestId: r1, success: true },
    ])
    expect(real.replies.slice(repliesBefore).map(r => r.content)).toEqual([ACK.approve])
    applyDecision(model, entry, true, 'approve')
    await recordPrompts(model, real, task, r2)
    bump(model, 'g6')
  }

  toString(): string {
    return `PressWhileTaskAsksAgain(#${this.index})`
  }
}

/**
 * G10: two decisions for R1 are in flight when the task stores R2. One is
 * decided; the other is refused as not pending, or misses once R2 replaced
 * its button. The refusal keeps R2.
 */
class SecondDecisionWhileTaskAsksAgainCommand implements Cmd {
  constructor(readonly index: Pick) {}

  private eligible(model: Model) {
    return model.tasks.filter(
      task =>
        task.kind !== 'email' &&
        task.state === 'waiting' &&
        newestInSession(model, task) &&
        task.copies.every(c => !botBlocked(model, c.bot)) &&
        task.copies.every(c =>
          model.entries.some(
            e => e.scope === c.scope && e.taskId === task.id && e.requestId === task.requestId
          )
        )
    )
  }

  check(model: Readonly<Model>): boolean {
    return this.eligible(model as Model).length > 0
  }

  async run(model: Model, real: Real): Promise<void> {
    const task = pick(this.eligible(model), this.index)
    const r1 = task.requestId ?? ''
    // Two bots: each presses its own button. One copy: the same button twice.
    const presses = task.copies.length === 2 ? task.copies : [task.copies[0], task.copies[0]]
    let r2 = ''
    real.onDecisionReturn = (requestId, success) => {
      if (
        requestId === r1 &&
        !success &&
        r2 &&
        task.copies.every(c => real.storeHolds(c.scope, task.id, r2))
      ) {
        bump(model, 'g10:refusalKeptR2')
      }
    }
    const decisionsBefore = real.decisions.length
    const repliesBefore = real.replies.length
    if (task.copies.length === 1 && isTelegram(task.kind)) {
      // One bot's poll loop hands a double press over as one batch, in order.
      const copy = task.copies[0]
      const token = copy.tokens.at(-1) ?? ''
      real.launch(
        real.reader.handleMessages([
          buttonPress(task.kind, copy, token) as Message,
          buttonPress(task.kind, copy, token) as Message,
        ])
      )
    } else {
      for (const copy of presses) {
        real.launch(
          deliverToReader(real, task.kind, buttonPress(task.kind, copy, copy.tokens.at(-1) ?? ''))
        )
      }
    }
    await driveUntil(real, () => real.decisions.length > decisionsBefore)
    r2 = await suspend(model, real, task)
    await settle(real)
    real.onDecisionReturn = null
    const decided = real.decisions.slice(decisionsBefore)
    const replies = real.replies.slice(repliesBefore).map(r => r.content)
    // C-1 per press: one success for R1; the other press is refused or misses.
    expect(decided.every(d => d.requestId === r1)).toBe(true)
    expect(decided.filter(d => d.success)).toHaveLength(1)
    expect(replies).toHaveLength(2)
    expect(replies.filter(r => r === ACK.approve)).toHaveLength(1)
    for (const reply of replies.filter(r => r !== ACK.approve)) {
      expect([NOT_PENDING_REPLY, NO_PENDING_REPLY]).toContain(reply)
    }
    expect(replies.filter(r => r === NOT_PENDING_REPLY).length).toBe(decided.length - 1)
    for (const copy of task.copies) modelDecide(model, copy.scope, task.id, r1)
    // Two replies; the decided press also edits its copy's status and starts its poll.
    expectIO(model, 2, 1)
    const ackLabel = real.replies.slice(repliesBefore).find(r => r.content === ACK.approve)?.label
    const winner = task.copies.find(c => c.scope.split('@')[0] === ackLabel)
    if (!winner) throw new Error('no copy matches the approved reply')
    winner.pollStarted = true
    task.state = 'running'
    task.requestId = null
    await recordPrompts(model, real, task, r2)
    bump(model, 'g10')
  }

  toString(): string {
    return `SecondDecisionWhileTaskAsksAgain(#${this.index})`
  }
}

/**
 * G7: the user types while the task asks again, between getTaskResult and
 * the store. The command follows the count rule on the slot either before
 * the new prompt is stored or after; nothing else is accepted.
 */
class TypeWhileTaskAsksAgainCommand implements Cmd {
  constructor(
    readonly index: Pick,
    readonly decision: Decision
  ) {}

  private eligible(model: Model) {
    return model.tasks.flatMap(task =>
      task.kind !== 'email' &&
      task.state === 'running' &&
      task.everSuspended &&
      newestInSession(model, task)
        ? task.copies.filter(c => !botBlocked(model, c.bot)).map(copy => ({ task, copy }))
        : []
    )
  }

  check(model: Readonly<Model>): boolean {
    return this.eligible(model as Model).length > 0
  }

  async run(model: Model, real: Real): Promise<void> {
    const { task, copy } = pick(this.eligible(model), this.index)
    const before = countRuleTarget(model, copy.slot)
    // Entries the store of the new prompt leaves beside it in the slot: it
    // retires the entries of the copy's session (modelStore).
    const besideAfter = model.entries.filter(
      e => e.slot === copy.slot && e.taskId !== task.id && e.session !== copySession(task, copy)
    ).length
    const where = {
      topic: copy.update?.is_topic_message ? copy.update.message_thread_id : undefined,
      thread: copy.slackThread,
    }
    const payload = typedCommand(task.kind, copy.bot, this.decision, where, 'taught')
    const decisionsBefore = real.decisions.length
    const repliesBefore = real.replies.length
    const r2 = await suspend(model, real, task)
    // The scheduler decides when the command arrives: before getTaskResult
    // answers and the prompt is stored, or after.
    real.launch(
      real.s
        .schedule(Promise.resolve(), 'user types')
        .then(() => deliverToReader(real, task.kind, payload))
    )
    await settle(real)
    const decided = real.decisions.slice(decisionsBefore)
    const replies = real.replies.slice(repliesBefore).map(r => r.content)
    expect(decided.length).toBeLessThanOrEqual(1)
    expect(replies).toHaveLength(1)
    if (decided.length === 1 && decided[0].requestId === r2) {
      // After the store: the new prompt is the slot's only entry.
      expect(besideAfter).toBe(0)
      expect(decided[0]).toEqual({ kind: this.decision, requestId: r2, success: true })
      await recordPrompts(model, real, task, r2)
      const entry = model.entries.find(e => e.scope === copy.scope && e.taskId === task.id)
      if (!entry) throw new Error('the new prompt is not in the model')
      expect(replies).toEqual([typedAck(this.decision, entry)])
      applyDecision(model, entry, true, this.decision)
      bump(model, 'g7:after')
      return
    }
    const notice = isTelegram(task.kind) ? AMBIGUOUS_NOTICE_TELEGRAM : AMBIGUOUS_NOTICE
    if (replies[0] === notice) {
      // Several entries in the slot before the store, or after it.
      expect(before === 'ambiguous' || besideAfter > 0).toBe(true)
      expect(decided).toEqual([])
      expectIO(model, 1, 0)
      await recordPrompts(model, real, task, r2)
      bump(model, 'g7:ambiguous')
      return
    }
    // Before the store: the slot's only entry at the time, or the miss.
    expect(before).not.toBe('ambiguous')
    if (before === 'ambiguous') throw new Error('unreachable')
    if (!before) {
      expect(decided).toEqual([])
      expect(replies).toEqual([NO_PENDING_REPLY])
      expectIO(model, 1, 0)
    } else {
      const success = predictedSuccess(model, before)
      expect(decided).toEqual([{ kind: this.decision, requestId: before.requestId, success }])
      expect(replies).toEqual([success ? typedAck(this.decision, before) : NOT_PENDING_REPLY])
      applyDecision(model, before, success, this.decision)
    }
    await recordPrompts(model, real, task, r2)
    bump(model, 'g7:before')
  }

  toString(): string {
    return `TypeWhileTaskAsksAgain(#${this.index}, ${this.decision})`
  }
}

/**
 * LateDuplicate (task): the chat message that started a task through one bot
 * reaches the second bot only after the first bot's prompt is stored (S33).
 * mcp-host's delivery key names the receiving channel
 * (mcp-host/src/queue/messageQueue.ts:223-233), so it admits the second bot's
 * copy as a task of its own, which waits on its own request; the second bot's
 * stream subscriber gets that task's sticky `suspended`, so the second bot
 * stores a prompt with its own task id and request id.
 */
class LateDuplicateCommand implements Cmd {
  constructor(readonly index: Pick) {}

  private eligible(model: Model): Task[] {
    return model.tasks.filter(task => {
      const first = task.copies[0]
      return (
        GROUP_KINDS.includes(task.kind) &&
        task.copies.length === 1 &&
        task.state === 'waiting' &&
        first.bot !== null &&
        !botBlocked(model, first.bot === 'A' ? 'B' : 'A') &&
        // The second bot's copy of this chat message has not been delivered yet.
        !model.tasks.some(other =>
          other.copies.some(c => c !== first && c.update === first.update)
        ) &&
        model.entries.some(
          e => e.scope === first.scope && e.taskId === task.id && e.requestId === task.requestId
        )
      )
    })
  }

  check(model: Readonly<Model>): boolean {
    return this.eligible(model as Model).length > 0
  }

  async run(model: Model, real: Real): Promise<void> {
    const task = pick(this.eligible(model), this.index)
    const first = task.copies[0]
    const update = first.update
    if (!isTelegram(task.kind) || !update) throw new Error('late duplicate of a non-Telegram task')
    const bot: BotName = first.bot === 'A' ? 'B' : 'A'
    const firstEntry = model.entries.find(e => e.scope === first.scope && e.taskId === task.id)
    // The second bot's copy is a task of its own that waits on its own request.
    model.nextId += 1
    const ownTaskId = `task-${model.nextId}`
    model.nextId += 1
    const ownRequestId = `req-${model.nextId}`
    const firstMcp = real.mcp.get(task.id)
    if (!firstMcp) throw new Error(`mcp-host has no ${task.id}`)
    real.mcp.set(ownTaskId, { waiting: ownRequestId, rendered: firstMcp.rendered })
    real.sendAnswers.push({ success: true, taskId: ownTaskId, status: 'pending' })
    const adapter = real.adapters.telegram
    const postsBefore = vi.mocked(adapter.sendMessage).mock.results.length
    const sendsBefore = vi.mocked(real.rpc.sendMessage).mock.calls.length
    const triggerPending = real.launch(
      deliverToReader(real, task.kind, buildThrough(bot, update)),
      false
    )
    await settle(real)
    // S-F: the duplicate reaches mcp-host once, and its status message is posted.
    expect(vi.mocked(real.rpc.sendMessage).mock.calls.length).toBe(sendsBefore + 1)
    const posts = vi.mocked(adapter.sendMessage).mock.results
    expect(posts.length).toBe(postsBefore + 1)
    const statusId = (await posts[postsBefore].value) as string
    const scope = telegramScope(task.kind, bot)
    const copy: Copy = {
      scope,
      bot,
      slot: slotOf(scope, task.kind === 'tg-forum' ? String(update.message_thread_id) : ''),
      update,
      statusId,
      tokens: [],
      triggerPending,
    }
    expectIO(model, 1, 0)
    // The second task belongs to the same conversation, so the model's
    // one-task-per-session rule holds new triggers there until both resolve.
    const ownTask: Task = {
      id: ownTaskId,
      kind: task.kind,
      session: task.session,
      copies: [copy],
      state: 'waiting',
      requestId: ownRequestId,
      everSuspended: true,
      sessionPick: task.sessionPick,
    }
    model.tasks.push(ownTask)
    // The sticky `suspended` stores the second bot's prompt for its own request.
    await recordPrompt(model, real, ownTask, copy, ownRequestId)
    // Reference model (S33, X16): the second bot's prompt does not replace the
    // first bot's entry, which belongs to another session (its bot's
    // CommunicationChannel). Each bot holds its own task's request.
    expect(model.entries).toContain(firstEntry)
    expect(model.entries.filter(e => e.taskId === task.id).map(e => e.scope)).toEqual([first.scope])
    expect(
      model.entries.filter(e => e.taskId === ownTaskId).map(e => [e.scope, e.requestId])
    ).toEqual([[scope, ownRequestId]])
    expect(ownRequestId).not.toBe(task.requestId)
    bump(model, 'lateDuplicates')
  }

  toString(): string {
    return `LateDuplicate(#${this.index})`
  }
}

/** RESULT_POLL_FALLBACK_INTERVAL_MS (main.ts:118). */
const RESULT_POLL_INTERVAL_MS = 2 * 1000
const RESULT_ATTACHMENT = {
  id: 'attachment-1',
  kind: 'file' as const,
  mimeType: 'text/plain',
  encoding: 'base64' as const,
  dataBase64: 'aGk=',
  filename: 'result.txt',
}

function terminalFrame(taskId: string, status: 'completed' | 'failed' | 'cancelled'): Uint8Array {
  return sseFrame('terminal', {
    taskId,
    status,
    ...(status === 'failed'
      ? { error: { code: 'llm_error', message: 'boom', retryable: false, provider: 'fixture' } }
      : {}),
  })
}

/**
 * PollFirstTerminal (task, status): after an approval the result poll
 * delivers the final result, and the stream's terminal frame is read while
 * the poll still sends the result's attachments. The frame finds
 * finalDelivered set (onTerminal guard, main.ts:2529) and adds nothing.
 */
class PollFirstTerminalCommand implements Cmd {
  constructor(
    readonly index: Pick,
    readonly status: 'completed' | 'failed' | 'cancelled'
  ) {}

  private eligible(model: Model): Task[] {
    // Advancing the clock fires every started poll of the run: none may find
    // a task that waits, and only the chosen task has a result to deliver.
    const polling = model.tasks.filter(t => t.state !== 'done' && t.copies.some(c => c.pollStarted))
    if (polling.some(t => t.state === 'waiting')) return []
    return polling.filter(t => t.state === 'running' && t.copies.length === 1)
  }

  check(model: Readonly<Model>): boolean {
    return this.eligible(model as Model).length > 0
  }

  async run(model: Model, real: Real): Promise<void> {
    const task = pick(this.eligible(model), this.index)
    const copy = task.copies[0]
    const mcpTask = real.mcp.get(task.id)
    if (!mcpTask) throw new Error(`mcp-host has no ${task.id}`)
    mcpTask.waiting = null
    mcpTask.done = true
    mcpTask.result = {
      success: true,
      status: 'completed',
      response: 'All done.',
      attachments: [RESULT_ATTACHMENT],
    }
    const editsBefore = await statusEdits(real, task.kind, copy.statusId ?? '')
    let pullsAtFrame: number | null = null
    real.onAttachmentSend = () => {
      // The poll has delivered the result and set finalDelivered; the
      // terminal frame arrives before the poll closes the stream.
      pullsAtFrame = real.pulls.get(task.id) ?? 0
      real.enqueue(task.id, terminalFrame(task.id, this.status))
    }
    vi.advanceTimersByTime(RESULT_POLL_INTERVAL_MS)
    await settle(real)
    real.onAttachmentSend = null
    // Liveness witness: the poll delivered the result and sent its attachments.
    expect(pullsAtFrame).not.toBeNull()
    const edits = await statusEdits(real, task.kind, copy.statusId ?? '')
    // The status shows the poll's result once; the frame edits nothing.
    expect(edits.slice(editsBefore.length).map(e => e.content)).toEqual(['All done.'])
    if (copy.triggerPending) expect(copy.triggerPending.done).toBe(true)
    // The frame was read after the poll's delivery: the source was pulled again.
    if ((real.pulls.get(task.id) ?? 0) > (pullsAtFrame ?? 0)) {
      bump(model, 'pollFirst:frameReadAfterDelivery')
      // Only a cancelled or failed frame would edit the status without the
      // guard; a completed frame returns early in deliverFinalResult.
      if (this.status !== 'completed') bump(model, 'pollFirst:guardObservable')
    }
    // The final edit and the attachments message.
    expectIO(model, 1, 1)
    modelClear(model, copy.scope, task.id)
    task.state = 'done'
    task.requestId = null
    bump(model, 'pollFirst')
  }

  toString(): string {
    return `PollFirstTerminal(#${this.index}, ${this.status})`
  }
}

// ── The property ─────────────────────────────────────────────────────────────

const botsArb = fc.constantFrom<BotName[]>(['A'], ['B'], ['A', 'B'])
const botArb = fc.constantFrom<BotName>('A', 'B')
const decisionArb = fc.constantFrom<Decision>('approve', 'deny')
const pickArb = fc.nat({ max: 5 })
const whereArb: fc.Arbitrary<Where> = fc.record({
  topic: pickArb,
  thread: pickArb,
  asReply: fc.boolean(),
  chain: pickArb,
  emailThread: pickArb,
})

const triggerArb = fc
  .tuple(fc.constantFrom(...KINDS), botsArb, pickArb, fc.boolean(), fc.boolean())
  .map(args => new TriggerCommand(...args))
/** A trigger that reuses a free session, so a new task retires an earlier task's entry (X16). */
const reuseTriggerArb = fc
  .tuple(fc.constantFrom(...KINDS), botsArb, pickArb, fc.boolean(), fc.constant(true))
  .map(args => new TriggerCommand(...args))
/**
 * A typed command, not a reply, in a Telegram chat without topics. Only there does
 * one slot hold entries of several sessions (one session per reply chain): a Teams
 * personal chat is one session (X8), a forum topic and a Slack thread are each their
 * own slot, and an email prompt retires the other entries of its slot. Its blind
 * typed commands feed several witnesses. The ambiguity notice does not rest on them:
 * TypeInSharedSlotCommand selects a slot that holds several entries.
 */
const sharedSlotTypeTaughtArb = fc
  .tuple(
    fc.constantFrom<Kind>('tg-private', 'tg-group', 'tg-supergroup'),
    botArb,
    decisionArb,
    whereArb.map(where => ({ ...where, asReply: false }))
  )
  .map(args => new TypeTaughtCommand(...args))

/**
 * The property's seed. The coverage witnesses below are counts over the
 * generated runs, so with a fresh random seed on every run they were a lottery:
 * 11 of 200 seeds left a witness at zero, 10 of them `notWaitingPromptNotices`.
 * Pinned, a witness miss can only come from a change to the generator or the
 * store. Seed 1126 reaches every witness at least 7 times. `FC_SEED=<n>`
 * explores another seed.
 */
const SEED = process.env.FC_SEED ? Number(process.env.FC_SEED) : 1126

const COVERAGE_WITNESSES = [
  'slotSharedAcrossSessions',
  'telegramSlotSharedAcrossSessions',
  'retiredBySession',
  'decisionRpcs',
  'missReplies',
  'ambiguousNotices',
  'notWaitingPromptNotices',
  'replyToPromptDecisions',
  'refusals',
  'buttonDecisions',
  'olderButtonMisses',
  'notices',
  'ordinaryMessages',
  'duplicateDeliveries',
  'prompts',
  'resuspends',
  'groupFallbackPrompts',
  'terminal:completed',
  'terminal:failed',
  'terminal:cancelled',
  'g6',
  'g6:r2StoredBeforeR1Returned',
  'g10',
  'g10:refusalKeptR2',
  'g7:before',
  'g7:after',
  'lateDuplicates',
  'pollFirst',
  'pollFirst:frameReadAfterDelivery',
  'pollFirst:guardObservable',
  ...KINDS.map(kind => `trigger:${kind}`),
]

describe('pending-approval store: model-based (C6, concurrent-state module)', () => {
  it('matches the reference model at rest under any order of mcp-host and adapter answers', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const coverage: Coverage = {}
    let runs = 0
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.scheduler(),
          fc.commands<Model, Real>(
            [
              // Triggers and prompts are weighted so that slots fill up.
              triggerArb,
              triggerArb,
              triggerArb,
              reuseTriggerArb,
              reuseTriggerArb,
              pickArb.map(index => new SuspendCommand(false, index)),
              pickArb.map(index => new SuspendCommand(false, index)),
              pickArb.map(index => new SuspendCommand(false, index)),
              pickArb.map(index => new SuspendCommand(true, index)),
              pickArb.map(index => new SuspendCommand(true, index)),
              fc
                .tuple(fc.constantFrom(...KINDS), botArb, decisionArb, whereArb)
                .map(args => new TypeTaughtCommand(...args)),
              sharedSlotTypeTaughtArb,
              fc
                .tuple(pickArb, pickArb, decisionArb)
                .map(args => new ReplyToIdlePromptCommand(...args)),
              fc.tuple(pickArb, decisionArb).map(args => new TypeInSharedSlotCommand(...args)),
              fc
                .tuple(
                  fc.constantFrom<'tg-group' | 'tg-supergroup' | 'tg-forum' | 'slack'>(
                    'tg-group',
                    'tg-supergroup',
                    'tg-forum',
                    'slack'
                  ),
                  botArb,
                  whereArb
                )
                .map(args => new TypeBareCommand(...args)),
              fc
                .tuple(pickArb, fc.boolean(), decisionArb)
                .map(args => new PressButtonCommand(...args)),
              pickArb.map(index => new RefuseAsNotPendingCommand(index)),
              fc
                .tuple(
                  pickArb,
                  fc.constantFrom<'completed' | 'failed' | 'cancelled'>(
                    'completed',
                    'failed',
                    'cancelled'
                  )
                )
                .map(args => new TerminalCommand(...args)),
              fc
                .tuple(fc.constantFrom(...KINDS), botArb, whereArb)
                .map(args => new OrdinaryMessageCommand(...args)),
              pickArb.map(index => new PressWhileTaskAsksAgainCommand(index)),
              pickArb.map(index => new SecondDecisionWhileTaskAsksAgainCommand(index)),
              fc
                .tuple(pickArb, decisionArb)
                .map(args => new TypeWhileTaskAsksAgainCommand(...args)),
              pickArb.map(index => new LateDuplicateCommand(index)),
              fc
                .tuple(
                  pickArb,
                  fc.constantFrom<'completed' | 'failed' | 'cancelled'>(
                    'completed',
                    'failed',
                    'cancelled'
                  )
                )
                .map(args => new PollFirstTerminalCommand(...args)),
            ],
            { maxCommands: 40, size: 'max' }
          ),
          async (s, commands) => {
            // Polls of an earlier run must not fire in this one.
            vi.clearAllTimers()
            const model: Model = {
              tasks: [],
              entries: [],
              coverage: {},
              nextId: 0,
              io: { sends: 0, edits: 0 },
            }
            const real = new Real(s)
            await real.bindChannels()
            // Each command runs to rest, so the store is checked after every one.
            const checked = [...commands].map(command => ({
              check: (m: Readonly<Model>) => command.check(m),
              run: async (m: Model, r: Real) => {
                await command.run(m, r)
                expect(violationsAtRest(m, r)).toEqual([])
              },
              toString: () => command.toString(),
            }))
            await fc.asyncModelRun(() => ({ model, real }), checked)
            await settle(real)
            expect(violationsAtRest(model, real)).toEqual([])
            runs += 1
            for (const [name, value] of Object.entries(model.coverage)) {
              coverage[name] = (coverage[name] ?? 0) + value
            }
          }
        ),
        { numRuns: 2000, seed: SEED }
      )
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
      log.mockRestore()
      warn.mockRestore()
      error.mockRestore()
    }
    expect(runs).toBe(2000)
    // Coverage witnesses: every outcome and gap the invariants cover was reached.
    for (const name of COVERAGE_WITNESSES) {
      expect(coverage[name] ?? 0, `${name} (seed ${SEED})`).toBeGreaterThan(0)
    }
  }, 300_000)
})
