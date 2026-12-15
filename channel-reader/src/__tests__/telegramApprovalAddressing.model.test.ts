import { describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { buildTelegramOperationalMessage } from '../channels/telegramOperationalMessage'
import type { SlackMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import type { MessageResponse } from '../rpcClient'
import { awaitQueuedHandoffs } from '../testSupport/awaitQueuedHandoffs'
import {
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
} from '../testSupport/channelAdapterBinding'
import type { ChannelAdapter, Message, ProviderIdentity } from '../types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

/** The reply of the receiving bot to a group approval command that names no bot. */
function telegramNotice(username: string): string {
  return `In a group, approval commands must name this bot: send /approve@${username} or /deny@${username}, with no space before the @, or use the buttons on the approval message.`
}
const NO_PENDING_REPLY =
  'No pending approval found. Send a message first that triggers a tool requiring approval.'
const APPROVED_REPLY = 'Approved. Processing...'
/** The reply to a typed command sent as a reply to a message of this bot that is not a waiting prompt. */
const NOT_WAITING_PROMPT_REPLY =
  'The message you replied to has no approval waiting. Use the buttons on a current ' +
  'approval message, or reply to that message with the command.'
/** The reply to a typed command when the receiving bot's slot holds more than one entry. */
const AMBIGUOUS_NOTICE_REPLY =
  'More than one approval is waiting here. Use the buttons on the approval message you mean, ' +
  'or reply to that message with the command.'
const WORKFLOW_APPROVAL_REQUEST_ID = '0b9d2f1e-4c3a-4b8e-9f00-5a1c2d3e4f50'
/** One millisecond past PENDING_APPROVAL_TTL_MS (`main.ts`, 10 minutes). */
const PAST_PENDING_APPROVAL_TTL_MS = 10 * 60 * 1000 + 1

const SUPERGROUP_CHAT = { id: -1009000, type: 'supergroup' as const, title: 'Fixture group' }
const SENDER = { id: 123456, is_bot: false, first_name: 'Fixture', username: 'fixture_user' }

type TelegramUser = { id: number; is_bot: boolean; first_name: string; username?: string }

/** Bot A is served by two CommunicationChannels that hold its token; bot B by one. */
const BOTS = {
  A: {
    botId: 1001,
    username: 'bot_a',
    user: { id: 1001, is_bot: true, first_name: 'Bot A', username: 'bot_a' },
  },
  B: {
    botId: 1002,
    username: 'bot_b',
    user: { id: 1002, is_bot: true, first_name: 'Bot B', username: 'bot_b' },
  },
} as const
type BotName = keyof typeof BOTS
const TAGS_FOR_A = ['telegram-a', 'telegram-a2'] as const
type TagForA = (typeof TAGS_FOR_A)[number]
const TAG_FOR_B = 'telegram-b'
/** The channels of bot A hold one token, so they share the adapter of the first of them by name. */
const CHANNELS_OF_A = TAGS_FOR_A.map(tag => adapterTestChannel('telegram', tag))
const CHANNEL_OF_B = adapterTestChannel('telegram', TAG_FOR_B)
const SLACK_CHANNEL = adapterTestChannel('slack', 'slack-a', {
  spec: { slackSettings: { workspaceId: 'T0FIXTURE' } },
})
const [FIRST_CHANNEL_OF_A] = [...CHANNELS_OF_A].sort((a, b) => a.name.localeCompare(b.name, 'en'))
/** Resolved credentials: one token for bot A's channels, its own for bot B and for Slack. */
function modelCredentials() {
  return new Map([
    ...channelCredentials(CHANNELS_OF_A, { sharedToken: true }),
    ...channelCredentials([CHANNEL_OF_B, SLACK_CHANNEL]),
  ])
}
const PERSON_USER: TelegramUser = { id: 777001, is_bot: false, first_name: 'Someone' }
/** A bot outside the platform that shares the group. */
const THIRD_PARTY_BOT_USER: TelegramUser = {
  id: 999,
  is_bot: true,
  first_name: 'Outside bot',
  username: 'outside_bot',
}

/**
 * Fixed, labelled forms. The reference model classifies a copy by the form's
 * label alone, never by calling the production recognisers; the reply target
 * is generated input that must not change the outcome.
 * `kind` is what the text is when it addresses its receiver; `suffix` and
 * `leadingMention` name the bot the text itself addresses.
 */
const FORMS = {
  bareTool: { text: '/approve', kind: 'tool', suffix: null, leadingMention: null },
  suffixA: { text: '/approve@bot_a', kind: 'tool', suffix: 'A', leadingMention: null },
  suffixB: { text: '/approve@bot_b', kind: 'tool', suffix: 'B', leadingMention: null },
  suffixUnknownBot: {
    text: '/approve@another_bot',
    kind: 'tool',
    suffix: 'unknown',
    leadingMention: null,
  },
  leadingMentionA: { text: '@bot_a /approve', kind: 'tool', suffix: null, leadingMention: 'A' },
  bareWorkflow: { text: '/deny my-workflow', kind: 'workflow', suffix: null, leadingMention: null },
  suffixWorkflow: {
    text: '/deny@bot_a my-workflow',
    kind: 'workflow',
    suffix: 'A',
    leadingMention: null,
  },
  chat: { text: 'what is the weather', kind: 'chat', suffix: null, leadingMention: null },
} as const satisfies Record<
  string,
  {
    text: string
    kind: 'tool' | 'workflow' | 'chat'
    suffix: BotName | 'unknown' | null
    leadingMention: BotName | null
  }
>
type FormLabel = keyof typeof FORMS
const FORM_LABELS = Object.keys(FORMS) as FormLabel[]

const REPLY_TARGETS = ['none', 'A', 'B', 'person', 'thirdPartyBot'] as const
type ReplyTarget = (typeof REPLY_TARGETS)[number]

type Outcome =
  | 'prime'
  | 'decide'
  | 'refused'
  | 'noPending'
  | 'notWaitingPrompt'
  | 'ambiguous'
  | 'notice'
  | 'dropped'
  | 'chat'
  | 'workflow'

/** mcp-host's answer to a second decision of one request (stateMachine.ts:1204-1206, :1230). */
function refusedReply(requestId: string): string {
  return `Failed to send approval: No pending approval for request ${requestId}`
}

type Copy = {
  key: string
  bot: BotName
  tag: string
  outcome: Outcome
  /** The request id a decide or refused copy sends, or a prime copy raises. */
  requestId: string | null
}

/**
 * Every message of the model is from one sender in one supergroup with no
 * thread. The mcp-host session also includes the CommunicationChannel that
 * delivered the message (X25, `mcpHostSessionOf` in main.ts), so each tag
 * (`telegram-a`, `telegram-a2`, `telegram-b`) is its own session. mcp-host
 * runs one task per session and locks it while its request waits. A chat
 * message forwarded by both bots is one task: the second delivery gets the
 * task of the first (duplicateSuppressedResponse in messageHandler.ts). The model keeps one lock for
 * all tags, so it never holds two live requests at once.
 */
type Model = {
  /** The request a session waits on; a prime is generated only when null. */
  waitingRequestId: string | null
  /** Requests mcp-host has decided; a later decision of one is refused. */
  resolved: string[]
  /**
   * The reader's entries: one per bot scope and task (X8). A prompt retires
   * only the entries of other tasks delivered through the same tag (X16,
   * X25), so a bot's slot can keep a decided request's entry or hold entries
   * delivered through two tags.
   */
  entries: Array<{ bot: BotName; requestId: string; tag: string }>
  copies: Copy[]
  /** Every decision RPC, in order, with the request it carries. */
  decided: string[]
  slackHandoffs: Array<{ key: string; label: 'tool' | 'workflow' }>
  expiriesThatClearedAnApproval: number
  /** Notices expected for a command sent as a reply to a bot, by that bot's relation to the receiver. */
  noticesForReplyTo: { thisBot: number; otherBot: number; outsideBot: number }
}

function copyKey(channelName: string, messageId: number | string): string {
  return `${channelName}|${messageId}`
}

function documentedEntities(text: string): Array<{ type: string; offset: number; length: number }> {
  const entities: Array<{ type: string; offset: number; length: number }> = []
  for (const match of text.matchAll(/(^|\s)(\/[A-Za-z0-9_]+(?:@[A-Za-z0-9_]{3,64})?)/g)) {
    entities.push({
      type: 'bot_command',
      offset: match.index + match[1]!.length,
      length: match[2]!.length,
    })
  }
  for (const match of text.matchAll(/(^|\s)(@[A-Za-z0-9_]{3,64})/g)) {
    entities.push({
      type: 'mention',
      offset: match.index + match[1]!.length,
      length: match[2]!.length,
    })
  }
  return entities.sort((a, b) => a.offset - b.offset)
}

/**
 * A Telegram Bot API message from the documented shape (a command word with
 * its `@username` suffix is one `bot_command` entity), built by the adapter's
 * producer as `telegram.ts` does for the receiving bot.
 */
function buildCopy(
  bot: BotName,
  tag: string,
  messageId: number,
  text: string,
  replyTo: TelegramUser | null
): Message | null {
  const rawMessage: Record<string, unknown> = {
    message_id: messageId,
    from: SENDER,
    chat: SUPERGROUP_CHAT,
    date: 1764500000,
    text,
  }
  const entities = documentedEntities(text)
  if (entities.length > 0) rawMessage.entities = entities
  if (replyTo) {
    rawMessage.reply_to_message = {
      message_id: messageId - 1,
      from: replyTo,
      chat: SUPERGROUP_CHAT,
      date: 1764499990,
      text: 'The agent wants to run a tool.',
    }
  }
  return buildTelegramOperationalMessage({
    text,
    chatId: String(SUPERGROUP_CHAT.id),
    chatType: SUPERGROUP_CHAT.type,
    senderId: String(SENDER.id),
    senderUsername: SENDER.username,
    senderIsBot: false,
    hasSenderChat: false,
    messageId,
    date: 1764500000,
    // The update carries no is_topic_message: not a forum topic message.
    isTopicMessage: false,
    rawMessage,
    allowedSenders: null,
    expectedChatType: 'supergroup',
    requireMention: false,
    botId: BOTS[bot].botId,
    botUsernameLower: BOTS[bot].username,
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: tag,
    },
  })
}

function replyTargetUser(replyTo: ReplyTarget): TelegramUser | null {
  if (replyTo === 'none') return null
  if (replyTo === 'person') return PERSON_USER
  if (replyTo === 'thirdPartyBot') return THIRD_PARTY_BOT_USER
  return BOTS[replyTo].user
}

/** The bot a form's text names, as seen by the receiving bot. A reply names nobody. */
function addressee(receiver: BotName, label: FormLabel): 'this' | 'other' | 'none' {
  const form = FORMS[label]
  if (form.suffix !== null) return form.suffix === receiver ? 'this' : 'other'
  if (form.leadingMention === receiver) return 'this'
  return 'none'
}

/**
 * Reference model: the outcome of one copy, applied to the model's state in
 * order. A reply to the receiving bot replies to message id - 1, never to a
 * prompt (the prompts' ids come from the adapter), so it is a reply to a
 * message of this bot that is not a waiting prompt.
 */
function expectedOutcome(model: Model, receiver: BotName, label: FormLabel, replyTo: ReplyTarget) {
  const form = FORMS[label]
  // A leading mention of another bot is not an approval command for this bot.
  if (form.kind === 'chat' || (form.leadingMention !== null && form.leadingMention !== receiver)) {
    return { outcome: 'chat' as const, requestId: null }
  }
  const to = addressee(receiver, label)
  if (to === 'other') return { outcome: 'dropped' as const, requestId: null }
  if (to === 'none') return { outcome: 'notice' as const, requestId: null }
  if (form.kind === 'workflow') return { outcome: 'workflow' as const, requestId: null }
  // A typed command decides the receiving bot's entry when its slot holds
  // exactly one. A prompt retires only the entries of its own tag, so the slot
  // can hold entries delivered through both of A's tags.
  const inSlot = model.entries.filter(candidate => candidate.bot === receiver)
  if (inSlot.length === 0) return { outcome: 'noPending' as const, requestId: null }
  // The user answered another message of this bot: nothing is decided and the
  // entries stay. The reader checks the reply before it counts the slot.
  if (replyTo === receiver) return { outcome: 'notWaitingPrompt' as const, requestId: null }
  // More than one entry: the reader cannot tell which prompt the user means,
  // answers the ambiguous notice, decides nothing and keeps the entries.
  if (inSlot.length > 1) return { outcome: 'ambiguous' as const, requestId: null }
  const entry = inSlot[0]!
  const requestId = entry.requestId
  model.decided.push(requestId)
  // Either way the entry goes: a decision removes it, and so does mcp-host's
  // refusal with the code (X13) when the other bot's copy of a duplicate
  // delivery already decided the request.
  model.entries = model.entries.filter(candidate => candidate !== entry)
  if (model.resolved.includes(requestId)) return { outcome: 'refused' as const, requestId }
  model.resolved.push(requestId)
  if (model.waitingRequestId === requestId) model.waitingRequestId = null
  return { outcome: 'decide' as const, requestId }
}

class Real {
  readonly builderResults = new Map<string, boolean>()
  readonly authorizeKeys: string[] = []
  readonly forwardKeys: string[] = []
  readonly replies: Array<{ key: string; content: string }> = []
  readonly workflowKeys: string[] = []
  readonly approvedRequestIds: string[] = []
  readonly inFlight: Array<Promise<unknown>> = []
  /** Telegram updates are handled one poll after another, as the poll loop does. */
  telegramChain: Promise<void> = Promise.resolve()
  /** Most scheduled promises waiting at once, to show that the scheduler reordered them. */
  maxScheduled = 0
  nextMessageId = 100
  /** The request id mcp-host answers for each prime, by copy key; every other forward completes. */
  readonly primeRequestIds = new Map<string, string>()
  /** Requests mcp-host has decided; it refuses a second decision of one. */
  readonly resolvedRequestIds = new Set<string>()
  readonly reader: ChannelReader

  constructor(readonly scheduler: fc.Scheduler) {
    const scheduled = <T>(value: T, label: string): Promise<T> => {
      const answer = scheduler.schedule(Promise.resolve(value), label)
      this.maxScheduled = Math.max(this.maxScheduled, scheduler.count())
      return answer
    }
    const completedResponse: MessageResponse = {
      success: true,
      status: 'completed',
      response: 'ok',
    }
    const rpc: NonNullable<ChannelReaderOptions['rpcClient']> = {
      healthCheck: vi.fn(async () => true),
      sendMessage: vi.fn((message: Message) => {
        const key = copyKey(
          message.providerIdentity?.providerTarget?.communicationChannelName ?? '',
          message.messageId
        )
        this.forwardKeys.push(key)
        const requestId = this.primeRequestIds.get(key)
        const response: MessageResponse = requestId
          ? {
              success: true,
              status: 'waiting_approval',
              approval: {
                taskId: `task-${requestId}`,
                requestId,
                userId: 'telegram-user-fixture',
                notification: 'The agent wants to run a tool.',
              },
            }
          : completedResponse
        return scheduled(response, `forward ${key}`)
      }),
      getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
      getTaskResult: vi.fn(async () => completedResponse),
      // mcp-host decides in arrival order; it deletes a decided request's
      // entry (stateMachine.ts:1230), so a second decision is refused
      // (:1204-1206) with the code of X13.
      sendApproval: vi.fn((_userId: string, requestId: string) => {
        this.approvedRequestIds.push(requestId)
        if (this.resolvedRequestIds.has(requestId)) {
          return scheduled(
            {
              success: false as const,
              error: `No pending approval for request ${requestId}`,
              code: 'approval_not_pending',
              outcomeUnknown: false,
            },
            `approve ${requestId}`
          )
        }
        this.resolvedRequestIds.add(requestId)
        return scheduled({ success: true as const }, `approve ${requestId}`)
      }),
      sendDenial: vi.fn((_userId: string, requestId: string) =>
        scheduled({ success: true as const }, `deny ${requestId}`)
      ),
      sendWorkflowApprovalDecision: vi.fn(() => scheduled({ success: true }, 'workflow decision')),
      resolveWorkflowApproval: vi.fn(() =>
        scheduled({ approvalRequestId: WORKFLOW_APPROVAL_REQUEST_ID }, 'resolve workflow approval')
      ),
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
      authorizeProviderMessage: vi.fn((identity: ProviderIdentity) => {
        const key = copyKey(
          identity.providerTarget?.communicationChannelName ?? '',
          identity.providerEventId.split(':').at(-1) ?? ''
        )
        this.authorizeKeys.push(key)
        return scheduled({ authorized: true }, `authorize ${key}`)
      }),
    }
    const adapter = (channelType: ChannelAdapter['channelType']): ChannelAdapter => ({
      channelType,
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      canDeliver: () => true,
      fetchMessages: vi.fn(async () => []),
      sendMessage: vi.fn(() => scheduled('sent', `${channelType} sendMessage`)),
      editMessage: vi.fn(async () => undefined),
    })
    this.reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([
        [channelAdapterKey('telegram', FIRST_CHANNEL_OF_A!), adapter('telegram')],
        [channelAdapterKey('telegram', CHANNEL_OF_B), adapter('telegram')],
        [channelAdapterKey('slack', SLACK_CHANNEL), adapter('slack')],
      ]),
      channels: [...CHANNELS_OF_A, CHANNEL_OF_B, SLACK_CHANNEL],
    })
    awaitQueuedHandoffs(this.reader)
    const internals = this.reader as unknown as {
      sendReply: (msg: Message, content: string, ...rest: unknown[]) => Promise<void>
      workflowApprovalCoordinator: {
        handleDecisionCommand: (msg: Message, ...rest: unknown[]) => Promise<void>
      }
    }
    const keyOf = (msg: Message) =>
      copyKey(msg.providerIdentity?.providerTarget?.communicationChannelName ?? '', msg.messageId)
    const sendReply = internals.sendReply.bind(this.reader)
    internals.sendReply = async (msg, content, ...rest) => {
      this.replies.push({ key: keyOf(msg), content })
      return sendReply(msg, content, ...rest)
    }
    const coordinator = internals.workflowApprovalCoordinator
    const handleDecisionCommand = coordinator.handleDecisionCommand.bind(coordinator)
    coordinator.handleDecisionCommand = async (msg, ...rest) => {
      this.workflowKeys.push(keyOf(msg))
      return handleDecisionCommand(msg, ...rest)
    }
  }

  enqueueTelegram(step: () => Promise<void>): void {
    this.telegramChain = this.telegramChain.then(step)
  }

  expireNow(): void {
    const internals = this.reader as unknown as { cleanupStaleApprovals: () => void }
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + PAST_PENDING_APPROVAL_TTL_MS)
    try {
      internals.cleanupStaleApprovals()
    } finally {
      clock.mockRestore()
    }
  }
}

/**
 * A message that starts a task waiting on a tool approval, received by one bot
 * or by both. Through both, it is one task with one request, and each bot
 * sends its own prompt.
 */
class PrimeCommand implements fc.AsyncCommand<Model, Real> {
  constructor(
    private readonly receivers: BotName[],
    private readonly tagForA: TagForA
  ) {}

  // The session lock: no new task while the session's request waits.
  check(model: Readonly<Model>): boolean {
    return model.waitingRequestId === null
  }

  // A prime is a Telegram message, so it waits for the decisions ahead of it in
  // the poll loop: it never lands inside a decision gap (R53, R56).
  async run(model: Model, real: Real): Promise<void> {
    real.nextMessageId += 2
    const messageId = real.nextMessageId
    const requestId = `approval-${messageId}`
    model.waitingRequestId = requestId
    const messages: Message[] = []
    for (const bot of this.receivers) {
      const tag = bot === 'A' ? this.tagForA : TAG_FOR_B
      // Each copy's prompt retires the entries of the earlier tasks of its own
      // session, the ones delivered through the same tag (X16, X25); an entry
      // delivered through another tag stays.
      model.entries = model.entries.filter(
        candidate => candidate.tag !== tag || candidate.requestId === requestId
      )
      model.entries.push({ bot, requestId, tag })
      const key = copyKey(tag, messageId)
      model.copies.push({ key, bot, tag, outcome: 'prime', requestId })
      const message = buildCopy(bot, tag, messageId, '@bot_a @bot_b run the tool', null)
      real.builderResults.set(key, message !== null)
      if (message === null) continue
      real.primeRequestIds.set(key, requestId)
      messages.push(message)
    }
    real.enqueueTelegram(() => real.reader.handleMessages(messages))
  }

  toString(): string {
    return `Prime([${this.receivers.join('')}],${this.tagForA})`
  }
}

class UpdateCommand implements fc.AsyncCommand<Model, Real> {
  constructor(
    private readonly label: FormLabel,
    private readonly replyTo: ReplyTarget,
    private readonly receivers: BotName[],
    private readonly tagForA: TagForA,
    private readonly batching: 'oneCall' | 'twoCalls'
  ) {}

  check(): boolean {
    return true
  }

  async run(model: Model, real: Real): Promise<void> {
    real.nextMessageId += 2
    const messageId = real.nextMessageId
    const messages: Message[] = []
    for (const bot of this.receivers) {
      const tag = bot === 'A' ? this.tagForA : TAG_FOR_B
      const key = copyKey(tag, messageId)
      const expected = expectedOutcome(model, bot, this.label, this.replyTo)
      model.copies.push({ key, bot, tag, ...expected })
      if (expected.outcome === 'notice') {
        if (this.replyTo === bot) model.noticesForReplyTo.thisBot += 1
        else if (this.replyTo === 'A' || this.replyTo === 'B') model.noticesForReplyTo.otherBot += 1
        else if (this.replyTo === 'thirdPartyBot') model.noticesForReplyTo.outsideBot += 1
      }
      const message = buildCopy(
        bot,
        tag,
        messageId,
        FORMS[this.label].text,
        replyTargetUser(this.replyTo)
      )
      real.builderResults.set(key, message !== null)
      if (message) messages.push(message)
    }
    if (this.batching === 'oneCall') {
      real.enqueueTelegram(() => real.reader.handleMessages(messages))
    } else {
      for (const message of messages)
        real.enqueueTelegram(() => real.reader.handleMessages([message]))
    }
  }

  toString(): string {
    return `Update(${this.label},replyTo ${this.replyTo},[${this.receivers.join('')}],${this.tagForA},${this.batching})`
  }
}

class SlackHandoffCommand implements fc.AsyncCommand<Model, Real> {
  constructor(private readonly label: 'tool' | 'workflow') {}

  check(): boolean {
    return true
  }

  // Started without being awaited: it runs in the gaps of the Telegram chain.
  async run(model: Model, real: Real): Promise<void> {
    real.nextMessageId += 2
    const ts = `${1764500000 + real.nextMessageId}.000100`
    model.slackHandoffs.push({ key: copyKey('slack-a', ts), label: this.label })
    const handoff: SlackMessageHandoff = {
      kind: 'slack.message',
      content: this.label === 'tool' ? '/approve' : '/deny my-workflow',
      providerUserId: 'U0FIXTUREUSER',
      providerWorkspaceId: 'T0FIXTURE',
      providerChannelId: 'C0FIXTURE',
      providerEventId: `slack:T0FIXTURE:C0FIXTURE:${ts}`,
      providerMessageTs: ts,
      responseThreadTs: ts,
      providerTarget: {
        hostRef: 'test-host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'slack-a',
      },
      mentionedTargetBot: true,
    }
    real.inFlight.push(real.reader.handleSlackHandoff(handoff))
  }

  toString(): string {
    return `SlackHandoff(${this.label})`
  }
}

class ExpireCommand implements fc.AsyncCommand<Model, Real> {
  check(): boolean {
    return true
  }

  // The reader forgets its entries; mcp-host's request is not decided by
  // that, so the session stays locked.
  async run(model: Model, real: Real): Promise<void> {
    if (model.entries.length > 0) model.expiriesThatClearedAnApproval += 1
    model.entries = []
    real.enqueueTelegram(async () => real.expireNow())
  }

  toString(): string {
    return 'Expire'
  }
}

class ResolveOneCommand implements fc.AsyncCommand<Model, Real> {
  check(): boolean {
    return true
  }

  async run(_model: Model, real: Real): Promise<void> {
    if (real.scheduler.count() > 0) await real.scheduler.waitOne()
  }

  toString(): string {
    return 'ResolveOne'
  }
}

/** Drive the scheduler until the Telegram chain and every hand-off are done. */
async function settle(real: Real): Promise<void> {
  let done = false
  const all = Promise.all([real.telegramChain, ...real.inFlight]).finally(() => {
    done = true
  })
  let idleTurns = 0
  while (!done) {
    if (real.scheduler.count() > 0) {
      idleTurns = 0
      await real.scheduler.waitAll()
    } else {
      idleTurns += 1
      if (idleTurns > 1000) throw new Error('settle: work pending with nothing scheduled')
      await new Promise(resolve => setImmediate(resolve))
    }
  }
  await all
}

function countOf(values: string[], key: string): number {
  return values.filter(value => value === key).length
}

/** I1-I7 as equalities between the model and the mocks, evaluated at rest. */
function violationsAtRest(model: Model, real: Real): string[] {
  const violations: string[] = []
  const repliesTo = (key: string) => real.replies.filter(reply => reply.key === key)

  for (const copy of model.copies) {
    const built = real.builderResults.get(copy.key)
    const replies = repliesTo(copy.key).map(reply => reply.content)
    const got = {
      built,
      authorize: countOf(real.authorizeKeys, copy.key),
      forward: countOf(real.forwardKeys, copy.key),
      workflow: countOf(real.workflowKeys, copy.key),
      notices: replies.filter(content => content === telegramNotice(BOTS[copy.bot].username))
        .length,
      noPending: replies.filter(content => content === NO_PENDING_REPLY).length,
      notWaitingPrompt: replies.filter(content => content === NOT_WAITING_PROMPT_REPLY).length,
      ambiguous: replies.filter(content => content === AMBIGUOUS_NOTICE_REPLY).length,
      approved: replies.filter(content => content === APPROVED_REPLY).length,
      refused: replies.filter(
        content => copy.requestId !== null && content === refusedReply(copy.requestId)
      ).length,
      replies: replies.length,
    }
    const reached = copy.outcome !== 'dropped'
    const want = {
      built: reached,
      authorize: reached ? 1 : 0,
      forward: copy.outcome === 'chat' || copy.outcome === 'prime' ? 1 : 0,
      workflow: copy.outcome === 'workflow' ? 1 : 0,
      notices: copy.outcome === 'notice' ? 1 : 0,
      noPending: copy.outcome === 'noPending' ? 1 : 0,
      notWaitingPrompt: copy.outcome === 'notWaitingPrompt' ? 1 : 0,
      ambiguous: copy.outcome === 'ambiguous' ? 1 : 0,
      approved: copy.outcome === 'decide' ? 1 : 0,
      refused: copy.outcome === 'refused' ? 1 : 0,
      // A workflow decision's reply comes from the coordinator; every other
      // reaching copy gets exactly one reply and a dropped copy none.
      replies: copy.outcome === 'dropped' ? 0 : copy.outcome === 'workflow' ? got.replies : 1,
    }
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      violations.push(
        `copy ${JSON.stringify(copy)}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`
      )
    }
    if (
      copy.outcome === 'workflow' &&
      got.notices +
        got.noPending +
        got.notWaitingPrompt +
        got.ambiguous +
        got.approved +
        got.refused >
        0
    ) {
      violations.push(`workflow copy ${copy.key} got a tool approval reply`)
    }
  }

  // Every decision RPC, in order, carries the request the model chose: the
  // receiving bot's own entry, and nothing sent by a Slack hand-off.
  if (JSON.stringify(real.approvedRequestIds) !== JSON.stringify(model.decided)) {
    violations.push(
      `approvals ${JSON.stringify(real.approvedRequestIds)} != ${JSON.stringify(model.decided)}`
    )
  }

  for (const handoff of model.slackHandoffs) {
    const replies = repliesTo(handoff.key).map(reply => reply.content)
    const got = {
      authorize: countOf(real.authorizeKeys, handoff.key),
      workflow: countOf(real.workflowKeys, handoff.key),
      noPending: replies.filter(content => content === NO_PENDING_REPLY).length,
    }
    const want = {
      authorize: 1,
      workflow: handoff.label === 'workflow' ? 1 : 0,
      noPending: handoff.label === 'tool' ? 1 : 0,
    }
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      violations.push(
        `slack hand-off ${handoff.key}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`
      )
    }
  }
  return violations
}

class SettleCommand implements fc.AsyncCommand<Model, Real> {
  check(): boolean {
    return true
  }

  async run(model: Model, real: Real): Promise<void> {
    await settle(real)
    expect(violationsAtRest(model, real)).toEqual([])
  }

  toString(): string {
    return 'Settle'
  }
}

const receiversArbitrary = fc.constantFrom<BotName[]>(['A'], ['B'], ['A', 'B'])

function newModel(): Model {
  return {
    waitingRequestId: null,
    resolved: [],
    entries: [],
    copies: [],
    decided: [],
    slackHandoffs: [],
    expiriesThatClearedAnApproval: 0,
    noticesForReplyTo: { thisBot: 0, otherBot: 0, outsideBot: 0 },
  }
}

/**
 * Run one fixed command sequence once against the real reader, check the
 * invariants at rest, and return the model it ends with.
 */
async function runFixedSequence(commands: Array<fc.AsyncCommand<Model, Real>>): Promise<Model> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const models: Model[] = []
  try {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), async s => {
        const model = newModel()
        const real = new Real(s)
        // Bind each channel to its injected adapter, as the production adapter pass does.
        await real.reader.initializeAdapters(modelCredentials())
        await fc.asyncModelRun(() => ({ model, real }), commands)
        await settle(real)
        expect(violationsAtRest(model, real)).toEqual([])
        models.push(model)
      }),
      { numRuns: 1, seed: 1 }
    )
  } finally {
    log.mockRestore()
    warn.mockRestore()
    error.mockRestore()
  }
  expect(models).toHaveLength(1)
  return models[0]!
}

/**
 * The property's seed. The volume witnesses below are counts over the
 * generated runs, so with a fresh random seed on every run they were a lottery
 * (seed 1089 of 1000-1099 left `notWaitingPromptReplies` at zero). Pinned, a
 * witness miss can only come from a change to the generator or the store.
 * Seed 1014 reaches every witness at least 8 times. `FC_SEED=<n>` explores
 * another seed.
 */
const SEED = process.env.FC_SEED ? Number(process.env.FC_SEED) : 1014

describe('Telegram group approval addressing model', () => {
  it('decides only the addressed bot, across the channels of one bot, under any order of provider answers', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let runs = 0
    // Volume witnesses: every outcome and interleaving the invariants cover was
    // exercised. A refused decision and the ambiguous notice have no witness
    // here: they are checked when they occur, but not every 200-run batch
    // reaches them, so a witness that must end above 0 would fail. A refused
    // decision needs a decision through one bot and then a command to a kept
    // entry of the same request through the other: a prime through both bots
    // decided through each, or bot B deciding, a later prime that does not
    // reach A's tag, and a command then sent to A. The ambiguous notice needs
    // A's slot to hold entries delivered through both of its tags. They are
    // pinned deterministically by the P1-P3 cases below, and by the
    // shared-request tests of pendingApprovalStore.test.ts (S33) and
    // pendingApprovalScope.test.ts.
    const coverage = {
      decides: 0,
      decidesAcrossChannelsOfBotA: 0,
      primesThroughBothBots: 0,
      noPendingReplies: 0,
      notWaitingPromptReplies: 0,
      notices: 0,
      dropped: 0,
      chats: 0,
      workflowDecisions: 0,
      slackHandoffs: 0,
      runsWithConcurrentWork: 0,
      expiriesThatClearedAnApproval: 0,
      noticesForReplyToThisBot: 0,
      noticesForReplyToOtherBot: 0,
      noticesForReplyToOutsideBot: 0,
    }
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.scheduler(),
          fc.commands(
            [
              fc
                .tuple(receiversArbitrary, fc.constantFrom(...TAGS_FOR_A))
                .map(args => new PrimeCommand(...args) as fc.AsyncCommand<Model, Real>),
              fc
                .tuple(
                  fc.constantFrom(...FORM_LABELS),
                  fc.constantFrom(...REPLY_TARGETS),
                  receiversArbitrary,
                  fc.constantFrom(...TAGS_FOR_A),
                  fc.constantFrom<'oneCall' | 'twoCalls'>('oneCall', 'twoCalls')
                )
                .map(args => new UpdateCommand(...args) as fc.AsyncCommand<Model, Real>),
              fc
                .constantFrom<'tool' | 'workflow'>('tool', 'workflow')
                .map(label => new SlackHandoffCommand(label) as fc.AsyncCommand<Model, Real>),
              fc.constant(new ExpireCommand()),
              fc.constant(new SettleCommand()),
              fc.constant(new ResolveOneCommand()),
            ],
            { maxCommands: 30, size: 'max' }
          ),
          async (s, commands) => {
            const model = newModel()
            const real = new Real(s)
            // Bind each channel to its injected adapter, as the production adapter pass does.
            await real.reader.initializeAdapters(modelCredentials())
            await fc.asyncModelRun(() => ({ model, real }), commands)
            await settle(real)
            expect(violationsAtRest(model, real)).toEqual([])
            runs += 1
            const outcomes = model.copies.map(copy => copy.outcome)
            coverage.decides += outcomes.filter(outcome => outcome === 'decide').length
            const primeKeysByRequest = new Map<string | null, number>()
            for (const copy of model.copies.filter(c => c.outcome === 'prime')) {
              primeKeysByRequest.set(
                copy.requestId,
                (primeKeysByRequest.get(copy.requestId) ?? 0) + 1
              )
            }
            coverage.primesThroughBothBots += [...primeKeysByRequest.values()].filter(
              count => count === 2
            ).length
            coverage.noPendingReplies += outcomes.filter(outcome => outcome === 'noPending').length
            coverage.notWaitingPromptReplies += outcomes.filter(
              outcome => outcome === 'notWaitingPrompt'
            ).length
            coverage.notices += outcomes.filter(outcome => outcome === 'notice').length
            coverage.dropped += outcomes.filter(outcome => outcome === 'dropped').length
            coverage.chats += outcomes.filter(outcome => outcome === 'chat').length
            coverage.workflowDecisions += outcomes.filter(outcome => outcome === 'workflow').length
            coverage.slackHandoffs += model.slackHandoffs.length
            const primeTags = new Map(
              model.copies
                .filter(copy => copy.outcome === 'prime')
                .map(copy => [copy.requestId, copy.tag] as const)
            )
            coverage.decidesAcrossChannelsOfBotA += model.copies.filter(
              copy =>
                copy.outcome === 'decide' &&
                copy.bot === 'A' &&
                primeTags.get(copy.requestId) !== copy.tag
            ).length
            if (real.maxScheduled >= 2) coverage.runsWithConcurrentWork += 1
            coverage.expiriesThatClearedAnApproval += model.expiriesThatClearedAnApproval
            coverage.noticesForReplyToThisBot += model.noticesForReplyTo.thisBot
            coverage.noticesForReplyToOtherBot += model.noticesForReplyTo.otherBot
            coverage.noticesForReplyToOutsideBot += model.noticesForReplyTo.outsideBot
          }
        ),
        { numRuns: 200, seed: SEED }
      )
    } finally {
      log.mockRestore()
      warn.mockRestore()
      error.mockRestore()
    }
    expect(runs).toBe(200)
    for (const [name, value] of Object.entries(coverage)) {
      expect(value, `${name} (seed ${SEED})`).toBeGreaterThan(0)
    }
  })

  // Message ids advance by 2 per command from 100, so the fourth command's
  // copy through telegram-a is `telegram-a|108`. Its presence also shows that
  // every command of the sequence ran (asyncModelRun skips a command whose
  // check fails).
  it('P1: a command to bot A while its slot holds entries delivered through both of its channels gets the ambiguous notice and decides nothing', async () => {
    const model = await runFixedSequence([
      new PrimeCommand(['A', 'B'], 'telegram-a'),
      new UpdateCommand('suffixB', 'none', ['A', 'B'], 'telegram-a', 'oneCall'),
      new PrimeCommand(['A'], 'telegram-a2'),
      new UpdateCommand('leadingMentionA', 'none', ['A'], 'telegram-a', 'oneCall'),
      new SettleCommand(),
    ])
    expect(model.copies.find(copy => copy.key === 'telegram-a|108')).toMatchObject({
      bot: 'A',
      outcome: 'ambiguous',
      requestId: null,
    })
    expect(model.decided).toEqual(['approval-102'])
  })

  it("P2: bot B's decision keeps bot A's entry of the same request; a command to A is refused by mcp-host", async () => {
    const model = await runFixedSequence([
      new PrimeCommand(['A', 'B'], 'telegram-a'),
      new UpdateCommand('suffixB', 'none', ['A', 'B'], 'telegram-a', 'oneCall'),
      new PrimeCommand(['B'], 'telegram-a'),
      new UpdateCommand('suffixA', 'none', ['A'], 'telegram-a', 'oneCall'),
      new SettleCommand(),
    ])
    expect(model.copies.find(copy => copy.key === 'telegram-a|108')).toMatchObject({
      bot: 'A',
      outcome: 'refused',
      requestId: 'approval-102',
    })
    expect(model.decided).toEqual(['approval-102', 'approval-102'])
  })

  it("P3: bot A's second prompt through the same channel retires A's first entry, and the command decides the new request", async () => {
    const model = await runFixedSequence([
      new PrimeCommand(['A', 'B'], 'telegram-a'),
      new UpdateCommand('suffixB', 'none', ['A', 'B'], 'telegram-a', 'oneCall'),
      new PrimeCommand(['A'], 'telegram-a'),
      new UpdateCommand('leadingMentionA', 'none', ['A'], 'telegram-a', 'oneCall'),
      new SettleCommand(),
    ])
    expect(model.copies.find(copy => copy.key === 'telegram-a|108')).toMatchObject({
      bot: 'A',
      outcome: 'decide',
      requestId: 'approval-106',
    })
    expect(model.decided).toEqual(['approval-102', 'approval-106'])
  })
})
