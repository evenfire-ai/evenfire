/**
 * Model-based test of the channel-reader inbound state that the R1 fixes touch
 * across awaits (spec C6, `inboundState.model.test.ts`):
 * - the per-conversation FIFO queues and the Telegram poll cycle (X302, S302);
 * - the attachment transfer semaphore (X305, S301);
 * - the provider event dedupe map after a failed Slack hydration (X301, S300):
 *   the record state `absent | handled | fileShareSiblingMayRun`, and the
 *   `message(file_share)` sibling that runs as its own task under
 *   `<ts>:file_share`;
 * - the result poll of a task waiting on the user, its wake on a decision
 *   (X306, S304) and its decision epoch (X724, S743, S744): a read in flight
 *   across a decision never re-shows the prompt.
 *
 * The Host is modelled keyed on `messageId`: a repeated delivery is answered
 * with the prior task, as `duplicate_delivery` does, so a second closure for
 * one task id is observable.
 *
 * The real ChannelReader is driven only through its production entry points:
 * `handleSlackHandoff` (as the handoff server calls it), `pollCycle` (as the
 * poll loop calls it), the SSE `onSuspended` callback (as the progress stream
 * calls it) and `stop()`. Mocks sit at the network boundary only: the provider
 * adapters, the mcp-host RPC client and the clock. `fc.scheduler()` wraps every
 * provider and RPC promise that can be slow in production (authorize, Slack
 * hydration, downloads, ingests, task result reads), so their resolutions land
 * in every order across queue keys.
 *
 * `INBOUND_MODEL_SEED` and `INBOUND_MODEL_RUNS` override the seed and the run
 * count, to replay a counterexample or to run more seeds locally.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { config } from '../config'
import type { SlackMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import { CONVERSATION_QUEUE_FULL_NOTICE } from '../main'
import type { SuspendedEventData } from '../progressClient'
import { type TerminalEventData, createProgressStream } from '../progressClient'
import type { MessageResponse } from '../rpcClient'
import { TaskResultHttpError } from '../rpcClient'
import { TASK_NO_LONGER_AVAILABLE_TEXT } from '../sendErrorText'
import type { ChannelAdapter, Message, ProviderAttachmentDescriptorV1 } from '../types'

const streams = vi.hoisted(() => ({
  onSuspendedByTask: new Map<string, (data: SuspendedEventData) => Promise<void> | void>(),
  onCreated: null as null | ((taskId: string) => void),
}))

vi.mock('../progressClient', () => ({
  // The SSE stream stays silent (no progress, no terminal event), as when it is
  // lost: the result poll is then the only delivery path, which is the path
  // X306 changed. `onSuspended` is fired by the ApprovalPrompt command.
  createProgressStream: vi.fn(
    (options: {
      taskId: string
      onSuspended: (data: SuspendedEventData) => Promise<void> | void
    }) => {
      streams.onSuspendedByTask.set(options.taskId, options.onSuspended)
      streams.onCreated?.(options.taskId)
      return {
        close: vi.fn(),
        get steps() {
          return []
        },
      }
    }
  ),
}))

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const PROVIDER_TARGET = {
  hostRef: 'test-host',
  communicationChannelNamespace: 'channels',
  communicationChannelName: 'slack-cc',
}

/** Slack event keys: one Slack message `ts` each. Three senders give three queue keys. */
const EVENT_KEYS = 6
const eventSender = (k: number) => `U${k % 3}`
const eventTs = (k: number) => `1764500000.00010${k}`
const eventDedupeKey = (k: number) => `provider:slack:T1:C1:${eventTs(k)}`
/** Task senders are disjoint from event senders: an unresolved event clears its sender's approval. */
const TASK_SENDERS = ['UT0', 'UT1'] as const
const TELEGRAM_CHATS = [
  { chatId: 'tg-A', userId: '111' },
  { chatId: 'tg-B', userId: '222' },
] as const
/** Keeps every run under the 10 min approval and dedupe TTLs swept by pollCycle. */
const MAX_MODEL_CLOCK_MS = 8 * 60 * 1000
const WAITING_POLL_INTERVAL_MS = 30_000
const ACTIVE_POLL_INTERVAL_MS = 2_000

type AuthOutcome = 'authorized' | 'unresolved' | 'error'

/** Per-key provider outcomes: functions of the event key, drawn once per run. */
interface KeyParams {
  auth: AuthOutcome[]
  hydration: Array<'ok' | 'failed'>
  text: string[]
  descriptors: number[]
}

type RecordState = 'absent' | 'handled' | 'fileShareSiblingMayRun'

interface ResultCall {
  taskId: string
  kind: 'poll' | 'suspended'
  /** The Host's answer, taken when the read is issued. */
  status: MessageResponse['status']
  at: number
  seq: number
  resolvedAt?: number
  resolvedSeq?: number
}

interface Decision {
  taskId: string
  at: number
  seq: number
}

interface Model {
  params: KeyParams
  /** X301: the provider-event record state per event key. */
  state: RecordState[]
  /** Message-route calls expected per event key under the Slack `ts`. */
  turns: number[]
  /** Message-route calls expected per event key under `<ts>:file_share` (D7). */
  siblingTurns: number[]
  mentioned: Set<number>
  telegramMessages: Array<{ chatId: string; messageId: string }>
  tasks: Array<{ taskId: string; sender: string; prompted: boolean; decided: boolean }>
  clockMs: number
  stopped: boolean
  nextTs: number
}

interface World {
  reader: ChannelReader
  s: fc.Scheduler
  seq: number
  sendMessageCalls: Message[]
  activeTransfers: number
  maxTransfers: number
  telegramInbox: Map<string, Message[]>
  cronCalls: number
  resultCalls: ResultCall[]
  decisions: Map<string, Decision>
  promptRequestedSeq: Map<string, number>
  decided: Set<string>
  suspendedCallFor: string | null
  createdWaiters: Map<string, () => void>
  decisionWaiters: Map<string, () => void>
  requestToTask: Map<string, string>
  endAll: boolean
  slackEdits: Array<{ text: string; seq: number }>
  /** Host model keyed on `messageId`: the answer given to the first delivery. */
  hostDeliveries: Map<string, MessageResponse>
  /** Host tasks admitted, with the message that created each. */
  hostTasks: Map<string, Message>
  /** Host tasks that pause on a tool approval. */
  approvalTasks: Set<string>
  /** Closures (status bubble, progress stream and result poll) opened per task id. */
  closuresPerTask: Map<string, number>
  fifoWorkerErrors: number
  mentionHandoffs: Map<number, SlackMessageHandoff>
  commandsRun: number
}

/** Aggregate liveness witnesses across all runs of one property. */
const witnesses = {
  runs: 0,
  maxTransfers: 0,
  commandsRun: 0,
  failedHydrationTurns: 0,
  siblingTasksWithFiles: 0,
  siblingClosures: 0,
  telegramCyclesWithPendingTransfer: 0,
  decisionsInsideWaitingPoll: 0,
  waitingPolls: 0,
  staleWaitingReadsAcrossDecision: 0,
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 200; i += 1) await Promise.resolve()
}

function slackDescriptor(id: string): ProviderAttachmentDescriptorV1 {
  return {
    providerAttachmentId: id,
    filename: `${id}.pdf`,
    declaredMediaType: 'application/pdf',
    reportedSizeBytes: 16,
    downloadRef: {
      provider: 'slack',
      fileId: id,
      urlPrivateDownload: `https://files.slack.com/files-pri/T1-${id}/${id}.pdf`,
    },
  }
}

function telegramDescriptor(id: string): ProviderAttachmentDescriptorV1 {
  return {
    providerAttachmentId: id,
    filename: `${id}.pdf`,
    declaredMediaType: 'application/pdf',
    reportedSizeBytes: 16,
    downloadRef: { provider: 'telegram', fileId: id, kindHint: 'document' },
  }
}

function keyOfTs(ts: string): number | null {
  for (let k = 0; k < EVENT_KEYS; k += 1) if (eventTs(k) === ts) return k
  return null
}

function keyOfProviderEventId(eventId: string | undefined): number | null {
  const match = /^ev-(\d+)-/.exec(eventId ?? '')
  return match ? Number(match[1]) : null
}

function buildWorld(s: fc.Scheduler, params: KeyParams): World {
  const world = {} as World
  Object.assign(world, {
    s,
    seq: 0,
    sendMessageCalls: [],
    activeTransfers: 0,
    maxTransfers: 0,
    telegramInbox: new Map(),
    cronCalls: 0,
    resultCalls: [],
    decisions: new Map(),
    promptRequestedSeq: new Map(),
    decided: new Set(),
    suspendedCallFor: null,
    createdWaiters: new Map(),
    decisionWaiters: new Map(),
    requestToTask: new Map(),
    endAll: false,
    slackEdits: [],
    hostDeliveries: new Map(),
    hostTasks: new Map(),
    approvalTasks: new Set(),
    closuresPerTask: new Map(),
    fifoWorkerErrors: 0,
    mentionHandoffs: new Map(),
    commandsRun: 0,
  } satisfies Omit<World, 'reader'>)

  const scheduled = <T>(label: string, produce: () => T): Promise<T> =>
    s.schedule(Promise.resolve(label), label).then(() => produce())

  const startTransfer = () => {
    world.activeTransfers += 1
    world.maxTransfers = Math.max(world.maxTransfers, world.activeTransfers)
  }
  const endTransfer = () => {
    world.activeTransfers -= 1
  }

  const download: NonNullable<ChannelAdapter['downloadAttachment']> = async descriptor => {
    startTransfer()
    return scheduled(`download ${descriptor.providerAttachmentId}`, () => ({
      ok: true as const,
      bytes: Buffer.from(`bytes-${descriptor.providerAttachmentId}`),
      filename: descriptor.filename,
      declaredMediaType: descriptor.declaredMediaType,
    }))
  }

  const slackAdapter: ChannelAdapter = {
    channelType: 'slack',
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    fetchMessages: vi.fn(async () => []),
    sendMessage: vi.fn(async () => 'slack-status-ts'),
    editMessage: vi.fn(async (_channelId: string, _messageId: string, content: string) => {
      world.seq += 1
      world.slackEdits.push({ text: content, seq: world.seq })
    }),
    sendEphemeral: vi.fn(async () => undefined),
    downloadAttachment: download,
    hydrateMessageAttachments: async ({ messageTs }) => {
      const k = keyOfTs(messageTs)
      if (k === null) throw new Error(`hydration for an unknown ts ${messageTs}`)
      return scheduled(`hydrate ${messageTs}`, () =>
        params.hydration[k] === 'failed'
          ? {
              ok: false as const,
              code: 'slack_hydration_rate_limited' as const,
              message: 'rate limited',
            }
          : {
              ok: true as const,
              attachments: Array.from({ length: params.descriptors[k] }, (_, i) =>
                slackDescriptor(`F${k}-h${i}`)
              ),
            }
      )
    },
  }

  const telegramAdapter: ChannelAdapter = {
    channelType: 'telegram',
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    fetchMessages: vi.fn(async (channelId: string) => {
      const inbox = world.telegramInbox.get(channelId) ?? []
      world.telegramInbox.set(channelId, [])
      return inbox
    }),
    sendMessage: vi.fn(async () => 'tg-status-id'),
    editMessage: vi.fn(async () => undefined),
    downloadAttachment: download,
  }

  const taskResult = (taskId: string): MessageResponse => {
    // The Host never re-pauses a decided task (X724, S743); a task that asks no
    // approval completes at its first read.
    if (world.decided.has(taskId) || world.endAll || !world.approvalTasks.has(taskId)) {
      return { success: true, status: 'completed', response: `result for ${taskId}` }
    }
    if (world.promptRequestedSeq.has(taskId)) {
      return {
        success: true,
        status: 'waiting_approval',
        approval: {
          taskId,
          requestId: `req-${taskId}`,
          userId: 'approver',
          notification: `Tool \`send_email\` requires approval (${taskId}).`,
        },
      }
    }
    return { success: true, status: 'pending', taskId }
  }

  const recordDecision = (requestId: string) => {
    const taskId = world.requestToTask.get(requestId)
    if (!taskId) throw new Error(`decision for an unknown request ${requestId}`)
    world.seq += 1
    world.decisions.set(taskId, { taskId, at: Date.now(), seq: world.seq })
    world.decided.add(taskId)
    world.decisionWaiters.get(taskId)?.()
  }

  const rpc: NonNullable<ChannelReaderOptions['rpcClient']> = {
    healthCheck: vi.fn(async () => true),
    sendMessage: vi.fn(async (msg: Message) => {
      world.sendMessageCalls.push(msg)
      // Host model keyed on `messageId`: a repeat is answered with the prior task
      // (`duplicate_delivery`), never admitted as a new one.
      const prior = world.hostDeliveries.get(msg.messageId)
      if (prior) return prior
      let response: MessageResponse
      if (msg.channelType === 'slack') {
        const taskId = `task-${msg.messageId}`
        world.hostTasks.set(taskId, msg)
        if (msg.content.startsWith('tool:')) {
          world.approvalTasks.add(taskId)
          world.requestToTask.set(`req-${taskId}`, taskId)
        }
        response = { success: true, status: 'pending', taskId }
      } else {
        response = { success: true, status: 'completed', response: `reply to ${msg.messageId}` }
      }
      world.hostDeliveries.set(msg.messageId, response)
      return response
    }),
    getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
    getTaskResult: vi.fn(async (taskId: string) => {
      world.seq += 1
      // The host answers with the state it had when the read was issued: a read in
      // flight across a decision can still report `waiting_approval` (R855).
      const snapshot = taskResult(taskId)
      const call: ResultCall = {
        taskId,
        kind: world.suspendedCallFor === taskId ? 'suspended' : 'poll',
        status: snapshot.status,
        at: Date.now(),
        seq: world.seq,
      }
      world.resultCalls.push(call)
      return scheduled(`getTaskResult ${taskId}`, () => {
        world.seq += 1
        call.resolvedAt = Date.now()
        call.resolvedSeq = world.seq
        return snapshot
      })
    }),
    sendApproval: vi.fn(async (_userId: string, requestId: string) => {
      recordDecision(requestId)
      return { success: true }
    }),
    sendDenial: vi.fn(async (_userId: string, requestId: string) => {
      recordDecision(requestId)
      return { success: true }
    }),
    sendWorkflowApprovalDecision: vi.fn(async () => ({ success: true })),
    resolveWorkflowApproval: vi.fn(async () => null),
    fetchDeliveries: vi.fn(async () => []),
    acknowledge: vi.fn(async () => undefined),
    fail: vi.fn(async () => undefined),
    confirmTelegramChallenge: vi.fn(async () => ({ ok: true as const, accountId: 'a1' })),
    getCronResults: vi.fn(async () => {
      world.cronCalls += 1
      return []
    }),
    acknowledgeCronResult: vi.fn(async () => undefined),
    authorizeProviderMessage: vi.fn(async identity => {
      const k = keyOfProviderEventId(identity.providerEventId)
      const outcome: AuthOutcome = k === null ? 'authorized' : params.auth[k]
      return scheduled(`authorize ${identity.providerEventId}`, () =>
        outcome === 'authorized'
          ? { authorized: true as const }
          : { authorized: false as const, reason: outcome }
      )
    }),
    ingestChannelAttachment: vi.fn(async meta =>
      scheduled(`ingest ${meta.providerAttachmentId}`, () => {
        endTransfer()
        return {
          ok: true as const,
          attachmentId: `att-${meta.providerAttachmentId}`,
          fileReference: { name: meta.filename ?? 'file.bin' },
          expiresAt: '2026-12-01T00:00:00.000Z',
        }
      })
    ),
  } as unknown as NonNullable<ChannelReaderOptions['rpcClient']>

  world.reader = new ChannelReader({
    rpcClient: rpc,
    notificationDeliveryClient: null,
    adapters: new Map<string, ChannelAdapter>([
      ['slack', slackAdapter],
      ['telegram', telegramAdapter],
    ]),
    channels: [
      {
        name: 'telegram-cc',
        namespace: 'channels',
        spec: {
          hostRef: 'test-host',
          telegram: TELEGRAM_CHATS.map(chat => ({
            channelId: chat.chatId,
            chatType: 'private' as const,
            userIds: [chat.userId],
          })),
        },
      },
    ],
  } as ChannelReaderOptions)
  streams.onCreated = taskId => {
    world.closuresPerTask.set(taskId, (world.closuresPerTask.get(taskId) ?? 0) + 1)
    world.createdWaiters.get(taskId)?.()
  }
  return world
}

/**
 * The model rule for one Slack delivery of event key `k` (both kinds share the
 * sender's queue, so deliveries of one key run in command order). Every ending
 * in this model is non-retryable except an authorization `error`.
 */
function applySlackDelivery(model: Model, k: number, kind: 'mention' | 'fileShare'): void {
  const state = model.state[k]
  // X301: while the state is `fileShareSiblingMayRun`, an event carrying file
  // descriptors runs as the sibling; every other event for a recorded key is dropped.
  const runsAsSibling = kind === 'fileShare' && state === 'fileShareSiblingMayRun'
  if (state !== 'absent' && !runsAsSibling) return
  const auth = model.params.auth[k]
  if (auth === 'unresolved') {
    model.state[k] = 'handled'
    return
  }
  if (auth === 'error') return
  if (kind === 'fileShare') {
    if (runsAsSibling) model.siblingTurns[k] += 1
    else model.turns[k] += 1
    model.state[k] = 'handled'
    return
  }
  const hasText = model.params.text[k].trim().length > 0
  if (model.params.hydration[k] === 'failed') {
    // X301: the text is forwarded and the key is recorded with the one-use state.
    if (hasText) {
      model.turns[k] += 1
      model.state[k] = 'fileShareSiblingMayRun'
    }
    return
  }
  if (hasText || model.params.descriptors[k] > 0) {
    model.turns[k] += 1
    model.state[k] = 'handled'
  }
  // Empty mention with no files: no turn, no dedupe key (BR-14).
}

function mentionHandoff(k: number, params: KeyParams): SlackMessageHandoff {
  return {
    kind: 'slack.message',
    content: params.text[k],
    providerUserId: eventSender(k),
    providerWorkspaceId: 'T1',
    providerChannelId: 'C1',
    providerEventId: `ev-${k}-mention`,
    providerMessageTs: eventTs(k),
    slackEventKind: 'event_callback',
    slackEventType: 'app_mention',
    providerTarget: PROVIDER_TARGET,
  }
}

function textHandoff(
  sender: string,
  ts: string,
  content: string,
  eventId: string
): SlackMessageHandoff {
  return {
    kind: 'slack.message',
    content,
    providerUserId: sender,
    providerWorkspaceId: 'T1',
    providerChannelId: 'C1',
    providerEventId: eventId,
    providerMessageTs: ts,
    slackEventKind: 'event_callback',
    slackEventType: 'message',
    rawData: { eventType: 'message' },
    providerTarget: PROVIDER_TARGET,
  }
}

type Cmd = fc.AsyncCommand<Model, World>

class SlackEventCmd implements Cmd {
  constructor(readonly k: number) {}
  check(m: Readonly<Model>) {
    return !m.stopped && !m.mentioned.has(this.k)
  }
  async run(m: Model, w: World) {
    w.commandsRun += 1
    const handoff = mentionHandoff(this.k, m.params)
    w.mentionHandoffs.set(this.k, handoff)
    m.mentioned.add(this.k)
    applySlackDelivery(m, this.k, 'mention')
    expect(await w.reader.handleSlackHandoff(handoff)).toEqual({ ok: true })
  }
  toString() {
    return `SlackEvent(${this.k})`
  }
}

class RedeliverCmd implements Cmd {
  constructor(readonly k: number) {}
  check(m: Readonly<Model>) {
    return !m.stopped && m.mentioned.has(this.k)
  }
  async run(m: Model, w: World) {
    w.commandsRun += 1
    const handoff = w.mentionHandoffs.get(this.k)
    if (!handoff) throw new Error(`no earlier delivery of key ${this.k}`)
    applySlackDelivery(m, this.k, 'mention')
    expect(await w.reader.handleSlackHandoff({ ...handoff })).toEqual({ ok: true })
  }
  toString() {
    return `Redeliver(${this.k})`
  }
}

/**
 * The `message(file_share)` of the same post (X301): its own event id, the same
 * `ts`, one file descriptor, delivered through `handleSlackHandoff`.
 */
class SlackFileShareCmd implements Cmd {
  constructor(readonly k: number) {}
  check(m: Readonly<Model>) {
    return !m.stopped
  }
  async run(m: Model, w: World) {
    w.commandsRun += 1
    const count = 1
    applySlackDelivery(m, this.k, 'fileShare')
    const handoff: SlackMessageHandoff = {
      kind: 'slack.attachment-message.v1',
      content: '',
      providerUserId: eventSender(this.k),
      providerWorkspaceId: 'T1',
      providerChannelId: 'C1',
      providerEventId: `ev-${this.k}-file-share`,
      providerMessageTs: eventTs(this.k),
      slackEventKind: 'event_callback',
      slackEventType: 'message',
      attachments: Array.from({ length: count }, (_, i) => slackDescriptor(`F${this.k}-s${i}`)),
      providerTarget: PROVIDER_TARGET,
    }
    expect(await w.reader.handleSlackHandoff(handoff)).toEqual({ ok: true })
  }
  toString() {
    return `SlackFileShare(${this.k}, ${eventSender(this.k)})`
  }
}

class TelegramMessageCmd implements Cmd {
  constructor(
    readonly chat: number,
    readonly descriptors: number
  ) {}
  check(m: Readonly<Model>) {
    return !m.stopped
  }
  async run(m: Model, w: World) {
    w.commandsRun += 1
    const { chatId, userId } = TELEGRAM_CHATS[this.chat]
    m.nextTs += 1
    const messageId = `tg-${m.nextTs}`
    m.telegramMessages.push({ chatId, messageId })
    const message: Message = {
      channelType: 'telegram',
      channelId: chatId,
      sender: userId,
      content: `message ${messageId}`,
      timestamp: new Date(),
      messageId,
      ...(this.descriptors > 0
        ? {
            attachments: Array.from({ length: this.descriptors }, (_, i) =>
              telegramDescriptor(`TG-${messageId}-${i}`)
            ),
          }
        : {}),
      providerIdentity: {
        medium: 'telegram',
        providerUserId: userId,
        providerChannelId: chatId,
        providerEventId: `telegram:${chatId}:${messageId}`,
      },
    }
    w.telegramInbox.set(chatId, [message])
    const cronBefore = w.cronCalls
    const transfersBefore = w.activeTransfers
    let cycleDone = false
    void w.reader.pollCycle().then(() => {
      cycleDone = true
    })
    // S302: the cycle completes without the scheduler releasing any provider or
    // RPC promise, so no inbound Telegram message (or its transfer) holds it.
    await flushMicrotasks()
    expect(cycleDone).toBe(true)
    expect(w.cronCalls).toBe(cronBefore + 1)
    if (transfersBefore > 0) witnesses.telegramCyclesWithPendingTransfer += 1
  }
  toString() {
    return `TelegramMessage(${TELEGRAM_CHATS[this.chat].chatId}, files=${this.descriptors})`
  }
}

class StartTaskCmd implements Cmd {
  constructor(readonly senderIndex: number) {}
  private sender() {
    return TASK_SENDERS[this.senderIndex]
  }
  check(m: Readonly<Model>) {
    return !m.stopped && !m.tasks.some(t => t.sender === this.sender() && !t.decided)
  }
  async run(m: Model, w: World) {
    w.commandsRun += 1
    m.nextTs += 1
    const ts = `1764600000.${String(m.nextTs).padStart(6, '0')}`
    const taskId = `task-${ts}`
    m.tasks.push({ taskId, sender: this.sender(), prompted: false, decided: false })
    const created = new Promise<void>(resolve => w.createdWaiters.set(taskId, resolve))
    expect(
      await w.reader.handleSlackHandoff(
        textHandoff(this.sender(), ts, 'tool: send the report', `task-${ts}`)
      )
    ).toEqual({ ok: true })
    await w.s.waitFor(created)
    await flushMicrotasks()
  }
  toString() {
    return `StartTask(${this.sender()})`
  }
}

class ApprovalPromptCmd implements Cmd {
  constructor(readonly pick: number) {}
  private target(m: Readonly<Model>) {
    const open = m.tasks.filter(t => !t.prompted)
    return open.length > 0 ? open[this.pick % open.length] : undefined
  }
  check(m: Readonly<Model>) {
    return !m.stopped && this.target(m) !== undefined
  }
  async run(m: Model, w: World) {
    w.commandsRun += 1
    const task = this.target(m)!
    task.prompted = true
    const onSuspended = streams.onSuspendedByTask.get(task.taskId)
    if (!onSuspended) throw new Error(`no progress stream for ${task.taskId}`)
    w.seq += 1
    w.promptRequestedSeq.set(task.taskId, w.seq)
    w.suspendedCallFor = task.taskId
    const delivered = Promise.resolve(
      onSuspended({
        taskId: task.taskId,
        requestId: `req-${task.taskId}`,
        toolName: 'send_email',
        displayName: 'Send email',
      })
    )
    w.suspendedCallFor = null
    await w.s.waitFor(delivered)
    await flushMicrotasks()
  }
  toString() {
    return `ApprovalPrompt(#${this.pick})`
  }
}

class DecideCmd implements Cmd {
  constructor(
    readonly pick: number,
    readonly command: '/approve' | '/deny'
  ) {}
  private target(m: Readonly<Model>) {
    const open = m.tasks.filter(t => t.prompted && !t.decided)
    return open.length > 0 ? open[this.pick % open.length] : undefined
  }
  check(m: Readonly<Model>) {
    return !m.stopped && this.target(m) !== undefined
  }
  async run(m: Model, w: World) {
    w.commandsRun += 1
    const task = this.target(m)!
    task.decided = true
    m.nextTs += 1
    const ts = `1764700000.${String(m.nextTs).padStart(6, '0')}`
    const decided = new Promise<void>(resolve => w.decisionWaiters.set(task.taskId, resolve))
    expect(
      await w.reader.handleSlackHandoff(textHandoff(task.sender, ts, this.command, `decide-${ts}`))
    ).toEqual({ ok: true })
    await w.s.waitFor(decided)
    await flushMicrotasks()
  }
  toString() {
    return `Decide(#${this.pick}, ${this.command})`
  }
}

class AdvanceClockCmd implements Cmd {
  constructor(readonly ms: number) {}
  check(m: Readonly<Model>) {
    return m.clockMs + this.ms <= MAX_MODEL_CLOCK_MS
  }
  async run(m: Model, w: World) {
    w.commandsRun += 1
    m.clockMs += this.ms
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(this.ms)
    await flushMicrotasks()
  }
  toString() {
    return `AdvanceClock(${this.ms})`
  }
}

class StepCmd implements Cmd {
  constructor(readonly count: number) {}
  check() {
    return true
  }
  async run(_m: Model, w: World) {
    w.commandsRun += 1
    for (let i = 0; i < this.count && w.s.count() > 0; i += 1) {
      await w.s.waitOne()
      await flushMicrotasks()
    }
  }
  toString() {
    return `Step(${this.count})`
  }
}

class StopCmd implements Cmd {
  check(m: Readonly<Model>) {
    return !m.stopped
  }
  async run(m: Model, w: World) {
    w.commandsRun += 1
    m.stopped = true
    await w.s.waitFor(w.reader.stop())
    await flushMicrotasks()
  }
  toString() {
    return 'Stop()'
  }
}

const keyArb = fc.integer({ min: 0, max: EVENT_KEYS - 1 })
/** One weighted arbitrary: `Stop()` ends the inbound side of a run, so it stays rare. */
const commandArb: fc.Arbitrary<Cmd> = fc.oneof(
  { arbitrary: keyArb.map(k => new SlackEventCmd(k)), weight: 4 },
  { arbitrary: keyArb.map(k => new RedeliverCmd(k)), weight: 2 },
  { arbitrary: keyArb.map(k => new SlackFileShareCmd(k)), weight: 4 },
  {
    arbitrary: fc
      .tuple(fc.integer({ min: 0, max: 1 }), fc.integer({ min: 0, max: 2 }))
      .map(([chat, files]) => new TelegramMessageCmd(chat, files)),
    weight: 3,
  },
  // The task commands weigh more than the Slack ones so that a read in flight
  // across a decision (R855) is drawn within the default run count.
  { arbitrary: fc.integer({ min: 0, max: 1 }).map(i => new StartTaskCmd(i)), weight: 5 },
  { arbitrary: fc.nat(5).map(i => new ApprovalPromptCmd(i)), weight: 5 },
  {
    arbitrary: fc
      .tuple(fc.nat(5), fc.constantFrom('/approve' as const, '/deny' as const))
      .map(([i, command]) => new DecideCmd(i, command)),
    weight: 5,
  },
  {
    arbitrary: fc.constantFrom(500, 2_000, 10_000, 30_000).map(ms => new AdvanceClockCmd(ms)),
    weight: 5,
  },
  { arbitrary: fc.integer({ min: 1, max: 4 }).map(n => new StepCmd(n)), weight: 6 },
  { arbitrary: fc.constant(new StopCmd()), weight: 1 }
)

const authArb = fc.oneof(
  { arbitrary: fc.constant<AuthOutcome>('authorized'), weight: 4 },
  { arbitrary: fc.constant<AuthOutcome>('unresolved'), weight: 1 },
  { arbitrary: fc.constant<AuthOutcome>('error'), weight: 1 }
)
const perKey = <T>(arb: fc.Arbitrary<T>) =>
  fc.array(arb, { minLength: EVENT_KEYS, maxLength: EVENT_KEYS })
const paramsArb: fc.Arbitrary<KeyParams> = fc.record({
  auth: perKey(authArb),
  hydration: perKey(fc.constantFrom<'ok' | 'failed'>('ok', 'failed')),
  text: perKey(fc.constantFrom('', 'please read the file')),
  descriptors: perKey(fc.integer({ min: 0, max: 3 })),
})

/** Release every scheduled promise and fire every timer until the system is at rest. */
async function drainToRest(w: World): Promise<void> {
  w.endAll = true
  for (let i = 0; i < 5_000; i += 1) {
    await flushMicrotasks()
    if (w.s.count() > 0) {
      await w.s.waitOne()
      continue
    }
    if (vi.getTimerCount() > 0) {
      await vi.advanceTimersToNextTimerAsync()
      continue
    }
    return
  }
  throw new Error('the reader did not come to rest within 5000 steps')
}

function checkAtRest(m: Model, w: World): void {
  const internals = w.reader as unknown as {
    processedProviderEvents: Map<string, unknown>
    inFlightProviderEvents: Set<string>
    conversationQueues: Map<string, unknown>
  }
  expect(w.s.count()).toBe(0)
  expect(vi.getTimerCount()).toBe(0)
  expect(internals.conversationQueues.size).toBe(0)
  expect(w.fifoWorkerErrors).toBe(0)

  // inFlight is empty, so no key is both in flight and processed.
  expect([...internals.inFlightProviderEvents]).toEqual([])

  for (let k = 0; k < EVENT_KEYS; k += 1) {
    // S300 / X301: the record state follows the model.
    const record = internals.processedProviderEvents.get(eventDedupeKey(k))
    const state: RecordState =
      record === undefined
        ? 'absent'
        : typeof record === 'object' && record !== null && 'fileShareSiblingMayRun' in record
          ? 'fileShareSiblingMayRun'
          : 'handled'
    expect({ k, state }).toEqual({ k, state: m.state[k] })
    // Message-route calls per delivery id equal the model's turns: the text task
    // under the `ts` and, under D7, the sibling task under `<ts>:file_share`.
    const siblingId = `${eventTs(k)}:file_share`
    const sent = (messageId: string) =>
      w.sendMessageCalls.filter(msg => msg.channelType === 'slack' && msg.messageId === messageId)
    expect({ k, turns: sent(eventTs(k)).length, siblingTurns: sent(siblingId).length }).toEqual({
      k,
      turns: m.turns[k],
      siblingTurns: m.siblingTurns[k],
    })
    // Host tasks admitted per event key equal the model's turns (one, or two under D7).
    const admitted = [...w.hostTasks.values()].filter(
      msg => msg.messageId === eventTs(k) || msg.messageId === siblingId
    ).length
    expect({ k, admitted }).toEqual({ k, admitted: m.turns[k] + m.siblingTurns[k] })
    // X301: a sibling after a failed hydration with text yields a task whose
    // message carries its attachment ids.
    if (m.siblingTurns[k] > 0) {
      const sibling = sent(siblingId)[0]
      expect({ k, channelAttachmentIds: sibling.channelAttachmentIds }).toEqual({
        k,
        channelAttachmentIds: [`att-F${k}-s0`],
      })
      if (m.turns[k] > 0) witnesses.siblingTasksWithFiles += 1
    }
    if (m.turns[k] > 0 && m.params.hydration[k] === 'failed') witnesses.failedHydrationTurns += 1
  }

  // X301: no two closures (status bubble, progress stream, result poll) for one task id.
  for (const [taskId, closures] of w.closuresPerTask) {
    expect({ taskId, closures }).toEqual({ taskId, closures: 1 })
    if (taskId.endsWith(':file_share')) witnesses.siblingClosures += 1
  }
  // Liveness: every Host task's result reached the user through the poll.
  for (const taskId of w.hostTasks.keys()) {
    expect({
      task: taskId,
      delivered: w.slackEdits.some(edit => edit.text === `result for ${taskId}`),
    }).toEqual({ task: taskId, delivered: true })
  }

  // Every polled Telegram message got exactly one turn.
  for (const { chatId, messageId } of m.telegramMessages) {
    const turns = w.sendMessageCalls.filter(
      msg =>
        msg.channelType === 'telegram' && msg.channelId === chatId && msg.messageId === messageId
    ).length
    expect({ messageId, turns }).toEqual({ messageId, turns: 1 })
  }

  // S301 / X305: at most two descriptor transfers at once; all of them ended.
  expect(w.maxTransfers).toBeLessThanOrEqual(2)
  expect(w.activeTransfers).toBe(0)
  witnesses.maxTransfers = Math.max(witnesses.maxTransfers, w.maxTransfers)

  for (const task of m.tasks) {
    const polls = w.resultCalls.filter(c => c.taskId === task.taskId && c.kind === 'poll')
    const promptSeq = w.promptRequestedSeq.get(task.taskId)
    const decision = w.decisions.get(task.taskId)

    // S304: while the prompt waits on the user, at most 2 result polls in any 60 s window.
    if (promptSeq !== undefined) {
      const waitingPolls = polls.filter(
        c => c.seq > promptSeq && (decision === undefined || c.seq < decision.seq)
      )
      witnesses.waitingPolls += waitingPolls.length
      for (const poll of waitingPolls) {
        const inWindow = waitingPolls.filter(c => c.at > poll.at - 60_000 && c.at <= poll.at)
        expect(
          inWindow.length,
          `S304: ${task.taskId} polled ${inWindow.length} times in the 60 s before ${poll.at}`
        ).toBeLessThanOrEqual(2)
      }
      // Each waiting read reports the prompt, so the loop then waits the full 30 s
      // before the next read (no other task's decision shortens it).
      for (let i = 1; i < waitingPolls.length; i += 1) {
        const previous = waitingPolls[i - 1]
        const gap = waitingPolls[i].at - (previous.resolvedAt ?? Number.POSITIVE_INFINITY)
        expect(
          gap,
          `S304: ${task.taskId} read again ${gap} ms after a waiting read resolved`
        ).toBeGreaterThanOrEqual(WAITING_POLL_INTERVAL_MS)
      }
    }

    if (decision !== undefined) {
      // S743 (X724): the Host never re-pauses a decided task, so no prompt edit
      // may follow the decision; a read in flight across it must be dropped.
      const promptText = `requires approval (${task.taskId})`
      const promptEditsAfterDecision = w.slackEdits
        .filter(edit => edit.text.includes(promptText) && edit.seq > decision.seq)
        .map(edit => edit.seq)
      expect({ task: task.taskId, decisionSeq: decision.seq, promptEditsAfterDecision }).toEqual({
        task: task.taskId,
        decisionSeq: decision.seq,
        promptEditsAfterDecision: [],
      })
      // Witness: reads issued before the decision that answered `waiting_approval`
      // after it (the R855 order), which the test must pass with.
      witnesses.staleWaitingReadsAcrossDecision += w.resultCalls.filter(
        c =>
          c.taskId === task.taskId &&
          c.status === 'waiting_approval' &&
          c.seq < decision.seq &&
          c.resolvedSeq !== undefined &&
          c.resolvedSeq > decision.seq
      ).length
    }

    // X306 and S744: a decision cuts the waiting poll back to the 2 s cadence; a
    // dropped read is followed by the next read within 2 s of its resolution.
    if (decision !== undefined) {
      // The first poll the loop issues after the decision comes within 2 s of the
      // decision, or within 2 s of a poll that was in flight at the decision.
      const next = polls.find(c => c.seq > decision.seq)
      expect({ task: task.taskId, pollAfterDecision: next !== undefined }).toEqual({
        task: task.taskId,
        pollAfterDecision: true,
      })
      let bound = decision.at + ACTIVE_POLL_INTERVAL_MS
      for (const c of polls) {
        if (c.seq < decision.seq && c.resolvedSeq !== undefined && c.resolvedSeq > decision.seq) {
          bound = Math.max(bound, (c.resolvedAt ?? 0) + ACTIVE_POLL_INTERVAL_MS)
        }
      }
      expect(
        next!.at,
        `X306: ${task.taskId} decided at ${decision.at}, next poll at ${next!.at}, bound ${bound}`
      ).toBeLessThanOrEqual(bound)
      // Witness: the decision fell inside a 30 s wait that would have outlasted the 2 s bound.
      const lastBefore = [...polls]
        .reverse()
        .find(c => c.resolvedSeq !== undefined && c.resolvedSeq < decision.seq)
      if (
        promptSeq !== undefined &&
        lastBefore?.resolvedSeq !== undefined &&
        lastBefore.resolvedSeq > promptSeq &&
        lastBefore.resolvedAt !== undefined &&
        lastBefore.resolvedAt + WAITING_POLL_INTERVAL_MS > bound
      ) {
        witnesses.decisionsInsideWaitingPoll += 1
      }
    }
  }
}

describe('channel-reader inbound state model (X301, X302, X305, X306, X724)', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })

  afterEach(() => {
    streams.onSuspendedByTask.clear()
    streams.onCreated = null
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('keeps S300, S301, S302, S304, S743 and S744 at rest for any interleaving of handoffs, polls and decisions', async () => {
    vi.useFakeTimers()
    const seed = Number(process.env.INBOUND_MODEL_SEED ?? 20261640)
    const numRuns = Number(process.env.INBOUND_MODEL_RUNS ?? 100)
    let currentWorld: World | null = null
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      if (
        currentWorld &&
        typeof args[0] === 'string' &&
        args[0].includes('Unhandled error in conversation FIFO worker')
      ) {
        currentWorld.fifoWorkerErrors += 1
      }
    })

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        paramsArb,
        fc.commands([commandArb], { maxCommands: 40, size: 'max' }),
        async (s, params, cmds) => {
          streams.onSuspendedByTask.clear()
          const world = buildWorld(s, params)
          currentWorld = world
          const model: Model = {
            params,
            state: Array.from({ length: EVENT_KEYS }, (): RecordState => 'absent'),
            turns: Array.from({ length: EVENT_KEYS }, () => 0),
            siblingTurns: Array.from({ length: EVENT_KEYS }, () => 0),
            mentioned: new Set(),
            telegramMessages: [],
            tasks: [],
            clockMs: 0,
            stopped: false,
            nextTs: 0,
          }
          try {
            await fc.asyncModelRun(() => ({ model, real: world }), cmds)
            await drainToRest(world)
            checkAtRest(model, world)
            witnesses.runs += 1
            witnesses.commandsRun += world.commandsRun
          } finally {
            // A failed run must not leave its timers to the next one.
            vi.clearAllTimers()
            currentWorld = null
          }
        }
      ),
      { numRuns, seed }
    )

    // Aggregate liveness witnesses: the runs reached the states the invariants guard.
    console.info(
      `[inboundState.model] seed=${seed} runs=${numRuns} witnesses=${JSON.stringify(witnesses)}`
    )
    expect(witnesses.runs).toBeGreaterThanOrEqual(numRuns)
    expect(witnesses.maxTransfers).toBe(2)
    expect(witnesses.failedHydrationTurns).toBeGreaterThan(0)
    expect(witnesses.siblingTasksWithFiles).toBeGreaterThan(0)
    expect(witnesses.siblingClosures).toBeGreaterThan(0)
    expect(witnesses.staleWaitingReadsAcrossDecision).toBeGreaterThan(0)
    expect(witnesses.telegramCyclesWithPendingTransfer).toBeGreaterThan(0)
    expect(witnesses.decisionsInsideWaitingPoll).toBeGreaterThan(0)
    expect(witnesses.waitingPolls).toBeGreaterThan(0)
  }, 300_000)
})

/*
 * D22-T8 (LB-14; spec C6 revision 13): the final outcomes of one Slack task
 * across every await of its flow. `fc.scheduler()` wraps `getTaskResult` (gaps
 * G-a, G-b), `adapter.editMessage` (G-c, G-d) and the decision RPCs (G-e), so
 * the poll flight, an `onTerminal` joining it, `onSuspended`'s fetch, the X715
 * and X716 edits and a decision land in every order. The Host answers a read
 * with the state it has when the read is issued, drawn per run from
 * `completed` with a response, `approval_identity_revoked`, `cancelled`,
 * `waiting_approval`, `pending`, 404 and 500; a final answer is sticky.
 *
 * The reference model is replayed at rest from one sequence log of reads,
 * stream events, decision RPCs and edit invocations. Every text names its
 * cause: a response carries its read number, a Host prompt its read number, a
 * fallback prompt its suspended event (the tool name). Edits are logged when
 * the adapter is invoked; the status edit queue is FIFO, so invocation order
 * is the order in which `editStatus` was called.
 *
 * Runs that meet a row handed to Stage 1 PR2 are recorded as excluded from
 * S726 only: R794 (a decision ack invoked after a final text: the decision RPC
 * resolved after the final edit was queued, the spec's detection rule), R802
 * (T-GONE after an answer or error text), R803 (a prompt after a final text,
 * read before it) and R807 (two answer or error texts). R804 and R805 need no
 * exclusion: both orders end on a final text. S727, S728, S730, S731 and S743
 * hold on every run.
 */

type D22Answer = 'completed' | 'revoked' | 'cancelled' | 'waiting' | 'pending' | 'gone' | 'error500'
type D22HostFinal = 'completed' | 'revoked' | 'cancelled' | 'gone' | 'failed'
type D22TerminalStatus = Extract<TerminalEventData['status'], 'completed' | 'failed' | 'cancelled'>

const D22_SENDER = 'UD0'
const D22_ACKS: ReadonlySet<string> = new Set([
  'Approved. Processing...',
  'Denied. The tool will not be executed.',
])
const D22_FAILED_ERROR = {
  code: 'task_failed',
  message: 'Failed',
  retryable: false,
  provider: 'mcp-host',
}

interface D22Read {
  n: number
  kind: 'poll' | 'suspended'
  /** The suspended event whose callback issued the read. */
  event?: number
  answer: D22Answer | 'failed'
  issuedSeq: number
  resolvedSeq?: number
}

interface D22Decision {
  command: '/approve' | '/deny'
  issuedSeq: number
  resolvedSeq?: number
}

interface D22World {
  reader: ChannelReader
  s: fc.Scheduler
  seq: number
  taskId: string
  answers: D22Answer[]
  nextAnswer: number
  hostFinal: D22HostFinal | null
  endAll: boolean
  reads: D22Read[]
  edits: Array<{ text: string; seq: number }>
  decisions: D22Decision[]
  decisionInFlight: boolean
  suspendedEvents: number
  suspendedCallFor: number | null
  terminal: { status: D22TerminalStatus; seq: number } | null
  callbackRejections: number
  fifoWorkerErrors: number
  commandsRun: number
}

interface D22Model {
  clockMs: number
  terminalFired: boolean
}

type D22Exclusion = 'R794' | 'R802' | 'R803' | 'R807'

/** Aggregate liveness witnesses of D22-T8, separate from LB-11's. */
const d22Witnesses = {
  runs: 0,
  nonExcludedRuns: 0,
  commandsRun: 0,
  finalEdits: 0,
  terminalsFired: 0,
  decisionsResolved: 0,
  cancelledReadsAfterFinal: 0,
  goneReadsAfterFinal: 0,
  heldFinalsAtSuspended: 0,
  goneAtSuspended: 0,
  staleWaitingReadsAcrossDecision: 0,
}
/** Runs recorded as excluded from S726 (rows handed to Stage 1 PR2). */
const d22Excluded: Record<D22Exclusion, number> = { R794: 0, R802: 0, R803: 0, R807: 0 }

function buildD22World(s: fc.Scheduler, answers: D22Answer[]): D22World {
  const w = {} as D22World
  Object.assign(w, {
    s,
    seq: 0,
    taskId: '',
    answers,
    nextAnswer: 0,
    hostFinal: null,
    endAll: false,
    reads: [],
    edits: [],
    decisions: [],
    decisionInFlight: false,
    suspendedEvents: 0,
    suspendedCallFor: null,
    terminal: null,
    callbackRejections: 0,
    fifoWorkerErrors: 0,
    commandsRun: 0,
  } satisfies Omit<D22World, 'reader'>)

  const scheduled = <T>(label: string, produce: () => T): Promise<T> =>
    s.schedule(Promise.resolve(label), label).then(() => produce())

  // The Host's state when a read is issued; a final answer is sticky.
  const hostAnswer = (): D22Answer | 'failed' => {
    if (w.hostFinal !== null) return w.hostFinal
    if (w.endAll) {
      w.hostFinal = 'completed'
      return 'completed'
    }
    const drawn: D22Answer = w.nextAnswer < w.answers.length ? w.answers[w.nextAnswer] : 'pending'
    w.nextAnswer += 1
    if (drawn === 'completed' || drawn === 'revoked' || drawn === 'cancelled' || drawn === 'gone') {
      w.hostFinal = drawn
    }
    return drawn
  }

  const respond = (read: D22Read): MessageResponse => {
    switch (read.answer) {
      case 'completed':
        return {
          success: true,
          status: 'completed',
          response: `answer ${read.n}`,
        } as MessageResponse
      case 'revoked':
        return {
          success: false,
          status: 'completed',
          error: {
            code: 'approval_identity_revoked',
            message: `Revoked ${read.n}`,
            retryable: false,
            provider: 'mcp-host',
          },
        } as MessageResponse
      case 'failed':
        return { success: false, status: 'failed', error: D22_FAILED_ERROR } as MessageResponse
      case 'cancelled':
        return { success: false, status: 'cancelled' } as MessageResponse
      case 'waiting':
        return {
          success: true,
          status: 'waiting_approval',
          approval: {
            taskId: w.taskId,
            requestId: `req-${w.taskId}`,
            userId: 'approver',
            notification: `Approval needed (read ${read.n}).`,
          },
        } as MessageResponse
      case 'pending':
        return { success: true, status: 'pending', taskId: w.taskId } as MessageResponse
      case 'gone':
        throw new TaskResultHttpError(404, 'task not found')
      case 'error500':
        throw new TaskResultHttpError(500, 'host error')
    }
  }

  const slackAdapter: ChannelAdapter = {
    channelType: 'slack',
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    fetchMessages: vi.fn(async () => []),
    sendMessage: vi.fn(async () => 'slack-status-ts'),
    editMessage: vi.fn((_channelId: string, _messageId: string, content: string) => {
      w.seq += 1
      w.edits.push({ text: content, seq: w.seq })
      return scheduled(`edit ${w.seq}`, () => undefined)
    }),
    sendEphemeral: vi.fn(async () => undefined),
  }

  const decision = (command: D22Decision['command']) =>
    vi.fn(async () => {
      w.seq += 1
      const entry: D22Decision = { command, issuedSeq: w.seq }
      w.decisions.push(entry)
      return scheduled(`decision ${command}`, () => {
        w.seq += 1
        entry.resolvedSeq = w.seq
        w.decisionInFlight = false
        return { success: true }
      })
    })

  const rpc = {
    healthCheck: vi.fn(async () => true),
    sendMessage: vi.fn(
      async (msg: Message): Promise<MessageResponse> => ({
        success: true,
        status: 'pending',
        taskId: `task-${msg.messageId}`,
      })
    ),
    getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
    getTaskResult: vi.fn(async () => {
      w.seq += 1
      const event = w.suspendedCallFor
      const read: D22Read = {
        n: w.reads.length,
        kind: event === null ? 'poll' : 'suspended',
        ...(event === null ? {} : { event }),
        answer: hostAnswer(),
        issuedSeq: w.seq,
      }
      w.reads.push(read)
      return scheduled(`getTaskResult ${read.n}`, () => {
        w.seq += 1
        read.resolvedSeq = w.seq
        return respond(read)
      })
    }),
    sendApproval: decision('/approve'),
    sendDenial: decision('/deny'),
    sendWorkflowApprovalDecision: vi.fn(async () => ({ success: true })),
    resolveWorkflowApproval: vi.fn(async () => null),
    fetchDeliveries: vi.fn(async () => []),
    acknowledge: vi.fn(async () => undefined),
    fail: vi.fn(async () => undefined),
    getCronResults: vi.fn(async () => []),
    acknowledgeCronResult: vi.fn(async () => undefined),
    authorizeProviderMessage: vi.fn(async () => ({ authorized: true as const })),
  } as unknown as NonNullable<ChannelReaderOptions['rpcClient']>

  w.reader = new ChannelReader({
    rpcClient: rpc,
    notificationDeliveryClient: null,
    adapters: new Map<string, ChannelAdapter>([['slack', slackAdapter]]),
    channels: [],
  } as unknown as ChannelReaderOptions)
  return w
}

/** The progress stream opened for a task: its callbacks and its handle. */
function d22Stream(taskId: string) {
  const mocked = vi.mocked(createProgressStream)
  for (let i = mocked.mock.calls.length - 1; i >= 0; i -= 1) {
    if (mocked.mock.calls[i][0].taskId === taskId) {
      return { options: mocked.mock.calls[i][0], handle: mocked.mock.results[i].value }
    }
  }
  return null
}

/** `progressClient.ts` delivers no event once the reader closed the stream. */
function d22OpenStream(w: D22World) {
  const stream = d22Stream(w.taskId)
  if (!stream) throw new Error(`no progress stream for ${w.taskId}`)
  return vi.mocked(stream.handle.close).mock.calls.length > 0 ? null : stream.options
}

async function startD22Task(w: D22World, run: number): Promise<void> {
  const ts = `1764900000.${String(run).padStart(6, '0')}`
  w.taskId = `task-${ts}`
  expect(
    await w.reader.handleSlackHandoff(
      textHandoff(D22_SENDER, ts, 'tool: send the report', `d22-start-${ts}`)
    )
  ).toEqual({ ok: true })
  for (let i = 0; i < 20 && d22Stream(w.taskId) === null; i += 1) await flushMicrotasks()
  if (d22Stream(w.taskId) === null) throw new Error(`the task ${w.taskId} opened no stream`)
}

type D22Cmd = fc.AsyncCommand<D22Model, D22World>

/** The clock moves: the result poll's 2 s or 30 s wait ends and it reads. */
class D22PollTickCmd implements D22Cmd {
  constructor(readonly ms: number) {}
  check(m: Readonly<D22Model>) {
    return m.clockMs + this.ms <= MAX_MODEL_CLOCK_MS
  }
  async run(m: D22Model, w: D22World) {
    w.commandsRun += 1
    m.clockMs += this.ms
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(this.ms)
    await flushMicrotasks()
  }
  toString() {
    return `PollTick(${this.ms})`
  }
}

/** The SSE `suspended` event, called without `await` as `progressClient.ts` does. */
class D22SuspendedCmd implements D22Cmd {
  check(m: Readonly<D22Model>) {
    return !m.terminalFired
  }
  async run(_m: D22Model, w: D22World) {
    w.commandsRun += 1
    const options = d22OpenStream(w)
    if (!options) return
    w.suspendedEvents += 1
    const event = w.suspendedEvents
    w.suspendedCallFor = event
    const done = Promise.resolve(
      options.onSuspended({
        taskId: w.taskId,
        requestId: `req-${w.taskId}`,
        toolName: `tool_${event}`,
        displayName: `Tool ${event}`,
      })
    )
    w.suspendedCallFor = null
    done.catch(() => {
      w.callbackRejections += 1
    })
    await flushMicrotasks()
  }
  toString() {
    return 'Suspended()'
  }
}

/**
 * The SSE `terminal` event, at most once per stream. Its status agrees with the
 * Host: the identity revocation and a gone task end the stream as `cancelled`.
 */
class D22TerminalCmd implements D22Cmd {
  constructor(readonly status: D22TerminalStatus) {}
  check(m: Readonly<D22Model>) {
    return !m.terminalFired
  }
  async run(m: D22Model, w: D22World) {
    w.commandsRun += 1
    m.terminalFired = true
    const options = d22OpenStream(w)
    if (!options) return
    const compatible =
      w.hostFinal === null ||
      (this.status === 'completed' && w.hostFinal === 'completed') ||
      (this.status === 'failed' && w.hostFinal === 'failed') ||
      (this.status === 'cancelled' &&
        (w.hostFinal === 'cancelled' || w.hostFinal === 'revoked' || w.hostFinal === 'gone'))
    if (!compatible) return
    if (w.hostFinal === null) w.hostFinal = this.status
    w.seq += 1
    w.terminal = { status: this.status, seq: w.seq }
    const done = Promise.resolve(
      options.onTerminal({
        taskId: w.taskId,
        status: this.status,
        ...(this.status === 'failed' ? { error: D22_FAILED_ERROR } : {}),
      })
    )
    done.catch(() => {
      w.callbackRejections += 1
    })
    await flushMicrotasks()
  }
  toString() {
    return `Terminal(${this.status})`
  }
}

/** `/approve` or `/deny` through `handleApprovalCommand`, on a task whose prompt is shown. */
class D22DecideCmd implements D22Cmd {
  constructor(readonly command: D22Decision['command']) {}
  check() {
    return true
  }
  async run(_m: D22Model, w: D22World) {
    w.commandsRun += 1
    const pending = (w.reader as unknown as { pendingApprovals: Map<string, { taskId: string }> })
      .pendingApprovals
    const shown = [...pending.values()].some(entry => entry.taskId === w.taskId)
    if (!shown || w.decisionInFlight) return
    w.decisionInFlight = true
    w.seq += 1
    const ts = `1764950000.${String(w.seq).padStart(6, '0')}`
    expect(
      await w.reader.handleSlackHandoff(
        textHandoff(D22_SENDER, ts, this.command, `d22-decide-${ts}`)
      )
    ).toEqual({ ok: true })
    await flushMicrotasks()
  }
  toString() {
    return `Decide(${this.command})`
  }
}

class D22StepCmd implements D22Cmd {
  constructor(readonly count: number) {}
  check() {
    return true
  }
  async run(_m: D22Model, w: D22World) {
    w.commandsRun += 1
    for (let i = 0; i < this.count && w.s.count() > 0; i += 1) {
      await w.s.waitOne()
      await flushMicrotasks()
    }
  }
  toString() {
    return `Step(${this.count})`
  }
}

const d22CommandArb: fc.Arbitrary<D22Cmd> = fc.oneof(
  { arbitrary: fc.constantFrom(2_000, 30_000).map(ms => new D22PollTickCmd(ms)), weight: 5 },
  { arbitrary: fc.constant(null).map(() => new D22SuspendedCmd()), weight: 3 },
  {
    arbitrary: fc
      .constantFrom<D22TerminalStatus>('completed', 'failed', 'cancelled')
      .map(status => new D22TerminalCmd(status)),
    weight: 2,
  },
  {
    arbitrary: fc
      .constantFrom('/approve' as const, '/deny' as const)
      .map(command => new D22DecideCmd(command)),
    weight: 4,
  },
  { arbitrary: fc.integer({ min: 1, max: 4 }).map(n => new D22StepCmd(n)), weight: 6 }
)

const d22AnswersArb: fc.Arbitrary<D22Answer[]> = fc.array(
  fc.oneof(
    { arbitrary: fc.constant<D22Answer>('waiting'), weight: 4 },
    { arbitrary: fc.constant<D22Answer>('pending'), weight: 3 },
    { arbitrary: fc.constant<D22Answer>('completed'), weight: 2 },
    { arbitrary: fc.constant<D22Answer>('revoked'), weight: 1 },
    { arbitrary: fc.constant<D22Answer>('cancelled'), weight: 2 },
    { arbitrary: fc.constant<D22Answer>('gone'), weight: 2 },
    { arbitrary: fc.constant<D22Answer>('error500'), weight: 1 }
  ),
  { minLength: 1, maxLength: 6 }
)

/** Release every scheduled promise and fire every timer; the Host then completes. */
async function drainD22ToRest(w: D22World): Promise<void> {
  w.endAll = true
  for (let i = 0; i < 5_000; i += 1) {
    await flushMicrotasks()
    if (w.s.count() > 0) {
      await w.s.waitOne()
      continue
    }
    if (vi.getTimerCount() > 0) {
      await vi.advanceTimersToNextTimerAsync()
      continue
    }
    return
  }
  throw new Error('the reader did not come to rest within 5000 steps')
}

type D22Edit =
  | { kind: 'final'; cause: 'answer' | 'error' | 'cancelled' | 'gone'; read?: number }
  | { kind: 'prompt'; read?: number; event?: number }
  | { kind: 'ack' }
  | { kind: 'other' }
type D22LoggedEdit = { text: string; seq: number } & D22Edit

function classifyD22Edit(text: string): D22Edit {
  let match = /^answer (\d+)$/.exec(text)
  if (match) return { kind: 'final', cause: 'answer', read: Number(match[1]) }
  match = /^Error: Revoked (\d+)$/.exec(text)
  if (match) return { kind: 'final', cause: 'error', read: Number(match[1]) }
  if (text === `Error: ${D22_FAILED_ERROR.message}`) return { kind: 'final', cause: 'error' }
  if (text === 'Request cancelled.') return { kind: 'final', cause: 'cancelled' }
  if (text === TASK_NO_LONGER_AVAILABLE_TEXT) return { kind: 'final', cause: 'gone' }
  match = /Approval needed \(read (\d+)\)/.exec(text)
  if (match) return { kind: 'prompt', read: Number(match[1]) }
  match = /`tool_(\d+)` requires approval/.exec(text)
  if (match) return { kind: 'prompt', event: Number(match[1]) }
  if (D22_ACKS.has(text)) return { kind: 'ack' }
  return { kind: 'other' }
}

function checkD22AtRest(w: D22World): Set<D22Exclusion> {
  expect(w.s.count()).toBe(0)
  expect(vi.getTimerCount()).toBe(0)
  expect(w.fifoWorkerErrors).toBe(0)
  // S730: neither stream callback rejects.
  expect(w.callbackRejections).toBe(0)

  const edits: D22LoggedEdit[] = w.edits.map(edit => ({ ...edit, ...classifyD22Edit(edit.text) }))
  const finals = edits.filter(
    (edit): edit is D22LoggedEdit & { kind: 'final' } => edit.kind === 'final'
  ) as Array<{ text: string; seq: number } & Extract<D22Edit, { kind: 'final' }>>
  const prompts = edits.filter(edit => edit.kind === 'prompt') as Array<
    { text: string; seq: number } & Extract<D22Edit, { kind: 'prompt' }>
  >
  const resolvedBefore = (read: D22Read | undefined, seq: number) =>
    read?.resolvedSeq !== undefined && read.resolvedSeq < seq
  const readOfPrompt = (prompt: { read?: number; event?: number }) =>
    prompt.read !== undefined ? w.reads[prompt.read] : w.reads.find(r => r.event === prompt.event)

  // Every final text has its cause earlier in the log: the read that answered
  // it, or the stream's terminal event. T-GONE needs a 403/404 (X716).
  for (const edit of finals) {
    const terminalBefore = (status: D22TerminalStatus) =>
      w.terminal?.status === status && w.terminal.seq < edit.seq
    const someRead = (answer: D22Read['answer']) =>
      w.reads.some(r => r.answer === answer && resolvedBefore(r, edit.seq))
    let caused: boolean
    if (edit.cause === 'answer') {
      const read = w.reads[edit.read!]
      caused = read?.answer === 'completed' && resolvedBefore(read, edit.seq)
    } else if (edit.cause === 'error') {
      caused =
        edit.read !== undefined
          ? w.reads[edit.read]?.answer === 'revoked' && resolvedBefore(w.reads[edit.read], edit.seq)
          : terminalBefore('failed') || someRead('failed')
    } else if (edit.cause === 'cancelled') {
      caused = terminalBefore('cancelled') || someRead('cancelled')
    } else {
      caused = someRead('gone')
    }
    expect({ edit: edit.text, seq: edit.seq, caused }).toEqual({
      edit: edit.text,
      seq: edit.seq,
      caused: true,
    })
  }

  // S727: X715 and X716 add at most one final edit each, and none once a final
  // outcome was set: 'Request cancelled.' and T-GONE set the token before their
  // edit, so neither follows the other.
  const ofCause = (cause: string) => finals.filter(edit => edit.cause === cause)
  expect(ofCause('cancelled').length, 'S727: two cancelled edits').toBeLessThanOrEqual(1)
  expect(ofCause('gone').length, 'S727: two T-GONE edits').toBeLessThanOrEqual(1)
  const cancelledEdit = ofCause('cancelled')[0]
  const goneEdit = ofCause('gone')[0]
  expect(
    { cancelled: cancelledEdit !== undefined, gone: goneEdit !== undefined },
    'S727: a cancelled edit and a T-GONE edit on one task'
  ).not.toEqual({ cancelled: true, gone: true })

  // S728: a fallback prompt (the suspended tool name) only follows a transient
  // read (`pending` or 500): a final answer or a 403/404 read by `onSuspended`
  // shows no prompt.
  for (const prompt of prompts.filter(p => p.event !== undefined)) {
    const answer = readOfPrompt(prompt)?.answer
    expect({ event: prompt.event, answer }).toEqual({
      event: prompt.event,
      answer: answer === 'error500' ? 'error500' : 'pending',
    })
  }

  // S731: one read per `suspended` event; the poll and `onTerminal` share one
  // flight, so their reads never overlap.
  const suspendedReads = w.reads.filter(r => r.kind === 'suspended')
  expect(new Set(suspendedReads.map(r => r.event)).size).toBe(suspendedReads.length)
  expect(suspendedReads.length).toBeLessThanOrEqual(w.suspendedEvents)
  const flightReads = w.reads.filter(r => r.kind === 'poll')
  for (let i = 1; i < flightReads.length; i += 1) {
    expect(
      flightReads[i].issuedSeq,
      `S731: read ${flightReads[i].n} issued while read ${flightReads[i - 1].n} was in flight`
    ).toBeGreaterThan(flightReads[i - 1].resolvedSeq ?? Number.POSITIVE_INFINITY)
  }

  // S743 (X724): no prompt rendered after a decision from a read issued before
  // it. The ack is queued right after the decision is recorded, so a prompt
  // rendered after the decision is invoked after the ack.
  for (const decision of w.decisions) {
    expect(decision.resolvedSeq).toBeDefined()
    const decidedAt = decision.resolvedSeq!
    const ack = edits.find(edit => edit.kind === 'ack' && edit.seq > decidedAt)
    expect({ decidedAt, ack: ack !== undefined }).toEqual({ decidedAt, ack: true })
    const stale = prompts
      .filter(prompt => prompt.seq > ack!.seq)
      .filter(prompt => (readOfPrompt(prompt)?.issuedSeq ?? Number.POSITIVE_INFINITY) < decidedAt)
      .map(prompt => prompt.text)
    expect({ decidedAt, stale }).toEqual({ decidedAt, stale: [] })
    d22Witnesses.staleWaitingReadsAcrossDecision += w.reads.filter(
      r =>
        r.answer === 'waiting' &&
        r.issuedSeq < decidedAt &&
        r.resolvedSeq !== undefined &&
        r.resolvedSeq > decidedAt
    ).length
    d22Witnesses.decisionsResolved += 1
  }

  // Rows handed to Stage 1 PR2, detected from the log.
  const excluded = new Set<D22Exclusion>()
  const firstFinal = finals[0]
  expect(firstFinal, 'S726: the run ended without a final text').toBeDefined()
  const afterFinal = edits.filter(edit => edit.seq > firstFinal.seq)
  if (afterFinal.some(edit => edit.kind === 'ack')) excluded.add('R794')
  if (
    goneEdit &&
    finals.some(
      edit => (edit.cause === 'answer' || edit.cause === 'error') && edit.seq < goneEdit.seq
    )
  ) {
    excluded.add('R802')
  }
  for (const prompt of prompts.filter(p => p.seq > firstFinal.seq)) {
    // R803: the prompt's read was issued before the final text; a read issued
    // after it would be a defect, not the filed row.
    const issuedSeq = readOfPrompt(prompt)?.issuedSeq ?? Number.POSITIVE_INFINITY
    expect({ prompt: prompt.text, readBeforeFinal: issuedSeq < firstFinal.seq }).toEqual({
      prompt: prompt.text,
      readBeforeFinal: true,
    })
    excluded.add('R803')
  }
  if (finals.filter(edit => edit.cause === 'answer' || edit.cause === 'error').length > 1) {
    excluded.add('R807')
  }

  // S726, outside the excluded rows: once a final text was edited, only final
  // texts follow it, so the bubble ends on one. Which final text lands when two
  // final outcomes race is not fixed (R804, R805: the stream's 'Request
  // cancelled.' and the Host's identity error, in either order).
  if (excluded.size === 0) {
    expect({
      notFinalAfterFinal: afterFinal.filter(e => e.kind !== 'final').map(e => e.text),
    }).toEqual({
      notFinalAfterFinal: [],
    })
    expect(edits[edits.length - 1].kind, 'S726: the last edit is not a final text').toBe('final')
  }

  for (const read of w.reads) {
    if (read.resolvedSeq === undefined) continue
    const finalBefore = finals.some(edit => edit.seq < read.resolvedSeq!)
    if (finalBefore && read.answer === 'cancelled') d22Witnesses.cancelledReadsAfterFinal += 1
    if (finalBefore && read.answer === 'gone') d22Witnesses.goneReadsAfterFinal += 1
    if (read.kind === 'suspended' && read.answer === 'gone') d22Witnesses.goneAtSuspended += 1
    if (
      read.kind === 'suspended' &&
      (read.answer === 'completed' || read.answer === 'revoked' || read.answer === 'cancelled')
    ) {
      d22Witnesses.heldFinalsAtSuspended += 1
    }
  }
  d22Witnesses.finalEdits += finals.length
  if (w.terminal) d22Witnesses.terminalsFired += 1
  return excluded
}

describe('channel-reader final outcomes model (D22-T8: X715, X716, X717, X724)', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('keeps S726, S727, S728, S730, S731 and S743 at rest for any interleaving of reads, stream events, decisions and edits', async () => {
    vi.useFakeTimers()
    const seed = Number(process.env.INBOUND_MODEL_SEED ?? 20261640)
    const numRuns = Number(process.env.INBOUND_MODEL_RUNS ?? 100)
    let currentWorld: D22World | null = null
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      if (
        currentWorld &&
        typeof args[0] === 'string' &&
        args[0].includes('Unhandled error in conversation FIFO worker')
      ) {
        currentWorld.fifoWorkerErrors += 1
      }
    })
    let run = 0

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        d22AnswersArb,
        fc.commands([d22CommandArb], { maxCommands: 30, size: 'max' }),
        async (s, answers, cmds) => {
          run += 1
          const world = buildD22World(s, answers)
          currentWorld = world
          try {
            await startD22Task(world, run)
            const model: D22Model = { clockMs: 0, terminalFired: false }
            await fc.asyncModelRun(() => ({ model, real: world }), cmds)
            await drainD22ToRest(world)
            const excluded = checkD22AtRest(world)
            for (const row of excluded) d22Excluded[row] += 1
            d22Witnesses.runs += 1
            if (excluded.size === 0) d22Witnesses.nonExcludedRuns += 1
            d22Witnesses.commandsRun += world.commandsRun
          } finally {
            vi.clearAllTimers()
            currentWorld = null
          }
        }
      ),
      { numRuns, seed }
    )

    // Aggregate liveness witnesses and the runs recorded as excluded.
    console.info(
      `[inboundState.model D22-T8] seed=${seed} runs=${numRuns} witnesses=${JSON.stringify(
        d22Witnesses
      )} excluded=${JSON.stringify(d22Excluded)}`
    )
    expect(d22Witnesses.runs).toBeGreaterThanOrEqual(numRuns)
    expect(d22Witnesses.nonExcludedRuns).toBeGreaterThan(0)
    expect(d22Witnesses.finalEdits).toBeGreaterThan(0)
    expect(d22Witnesses.terminalsFired).toBeGreaterThan(0)
    expect(d22Witnesses.decisionsResolved).toBeGreaterThan(0)
    expect(d22Witnesses.cancelledReadsAfterFinal).toBeGreaterThan(0)
    expect(d22Witnesses.goneReadsAfterFinal).toBeGreaterThan(0)
    expect(d22Witnesses.heldFinalsAtSuspended).toBeGreaterThan(0)
    expect(d22Witnesses.goneAtSuspended).toBeGreaterThan(0)
    expect(d22Witnesses.staleWaitingReadsAcrossDecision).toBeGreaterThan(0)
  }, 300_000)
})

/*
 * Q-T8 (spec C6 block "QS"; X723, S734-S739): model of the per-conversation
 * queue saturation notices. Four conversation keys share the per-key depth
 * bound and the total bound: two Slack keys, driven through
 * `handleSlackHandoff`, and two Telegram keys, driven through `pollCycle`.
 * Every job is held at `authorizeProviderMessage` by a gate that
 * `fc.scheduler()` wraps. `Release(key)` waits for the gate of the key's
 * running job with `s.waitFor`, so the scheduler may open other keys' gates
 * first; `Drain` opens every gate until `flushConversationQueues()` resolves.
 * Job completions therefore land between enqueues in every order. The model
 * reads which gates opened from the world's log (the scheduler's choice, an
 * input from the environment) and applies the X723 rule to every enqueue: the
 * depth path reads only the state's flag; the total path reads the flag and
 * the episode set, and a total notice sets the flag of an existing state.
 */
const QS_KEYS = [
  { medium: 'slack', channelId: 'CQ1', sender: 'UQ1' },
  { medium: 'slack', channelId: 'CQ2', sender: 'UQ1' },
  { medium: 'telegram', channelId: TELEGRAM_CHATS[0].chatId, sender: TELEGRAM_CHATS[0].userId },
  { medium: 'telegram', channelId: TELEGRAM_CHATS[1].chatId, sender: TELEGRAM_CHATS[1].userId },
] as const
const QS_SATURATED = { ok: false, status: 429, error: 'conversation_queue_saturated' }

const qsRealKey = (k: number) => `${QS_KEYS[k].medium}:${QS_KEYS[k].channelId}:${QS_KEYS[k].sender}`

type QsModel = {
  depth: number
  total: number
  /** Per key: queued jobs plus the running one; zero means the key has no queue state. */
  count: number[]
  /** Per key: the queue state's `saturationNoticeSent` (false while the key has no state). */
  notified: boolean[]
  /** The keys notified by the total path in the current total episode. */
  notifiedTotal: Set<number>
  /** Keys that got a total notice in a total episode that has ended. */
  endedEpisodeKeys: Set<number>
  /** Per key: notices expected so far. */
  notices: number[]
  /** Total refusals that found the notice set full (R842). */
  exhausted: number
}

type QsWorld = {
  s: fc.Scheduler
  reader: ChannelReader
  slackAdapter: ChannelAdapter
  telegramAdapter: ChannelAdapter
  telegramInbox: Map<string, Message[]>
  /** The gate of each key's running job, while it is held. */
  gates: Map<number, Promise<{ authorized: true }>>
  /** Keys whose gate the scheduler opened, in order, not yet applied to the model. */
  opened: number[]
  eventKey: Map<string, number>
  seq: number
  exhaustionWarns: number
  fifoWorkerErrors: number
  unexpectedRpcCalls: number
}

const qsWitnesses = {
  runs: 0,
  slackRefusals: 0,
  telegramRefusals: 0,
  depthNotices: 0,
  depthSuppressedByFlag: 0,
  depthNoticesWhileInTotalSet: 0,
  totalNotices: 0,
  totalNoticesSettingFlag: 0,
  totalNoticesInLaterEpisode: 0,
  totalSuppressedBySet: 0,
  totalSuppressedByFlag: 0,
  exhaustions: 0,
  acceptsDuringTotalEpisode: 0,
  totalEpisodesEnded: 0,
  gatesOpenedBeforeTarget: 0,
}

function buildQsWorld(s: fc.Scheduler): QsWorld {
  const w = {
    s,
    telegramInbox: new Map(),
    gates: new Map(),
    opened: [],
    eventKey: new Map(),
    seq: 0,
    exhaustionWarns: 0,
    fifoWorkerErrors: 0,
    unexpectedRpcCalls: 0,
  } as unknown as QsWorld
  const unexpected = vi.fn(async () => {
    w.unexpectedRpcCalls += 1
    throw new Error('Q-T8 jobs complete at their first reply; no other RPC is expected')
  })

  w.slackAdapter = {
    channelType: 'slack',
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    fetchMessages: vi.fn(async () => []),
    sendMessage: vi.fn(async () => 'slack-reply-ts'),
    editMessage: vi.fn(async () => undefined),
    sendEphemeral: vi.fn(async () => undefined),
  }
  w.telegramAdapter = {
    channelType: 'telegram',
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    fetchMessages: vi.fn(async (channelId: string) => {
      const inbox = w.telegramInbox.get(channelId) ?? []
      w.telegramInbox.set(channelId, [])
      return inbox
    }),
    sendMessage: vi.fn(async () => 'tg-reply-id'),
    editMessage: vi.fn(async () => undefined),
  }

  const rpc = {
    healthCheck: vi.fn(async () => true),
    sendMessage: vi.fn(async (msg: Message) => ({
      success: true,
      status: 'completed',
      response: `reply to ${msg.messageId}`,
    })),
    getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
    getTaskResult: unexpected,
    sendApproval: unexpected,
    sendDenial: unexpected,
    sendWorkflowApprovalDecision: unexpected,
    resolveWorkflowApproval: vi.fn(async () => null),
    fetchDeliveries: vi.fn(async () => []),
    acknowledge: vi.fn(async () => undefined),
    fail: vi.fn(async () => undefined),
    confirmTelegramChallenge: unexpected,
    getCronResults: vi.fn(async () => []),
    acknowledgeCronResult: vi.fn(async () => undefined),
    authorizeProviderMessage: vi.fn(async (identity: { providerEventId?: string }) => {
      const eventId = identity.providerEventId ?? ''
      const k = w.eventKey.get(eventId)
      if (k === undefined) throw new Error(`authorization for an unknown event ${eventId}`)
      // One running job per key (FIFO), so one held gate per key.
      if (w.gates.has(k)) throw new Error(`a second job of ${qsRealKey(k)} reached its gate`)
      const gate = s.schedule(Promise.resolve(eventId), `gate ${eventId}`).then(() => {
        w.gates.delete(k)
        w.opened.push(k)
        return { authorized: true as const }
      })
      w.gates.set(k, gate)
      return gate
    }),
    ingestChannelAttachment: unexpected,
  } as unknown as NonNullable<ChannelReaderOptions['rpcClient']>

  w.reader = new ChannelReader({
    rpcClient: rpc,
    notificationDeliveryClient: null,
    adapters: new Map<string, ChannelAdapter>([
      ['slack', w.slackAdapter],
      ['telegram', w.telegramAdapter],
    ]),
    channels: [
      {
        name: 'telegram-cc',
        namespace: 'channels',
        spec: {
          hostRef: 'test-host',
          telegram: TELEGRAM_CHATS.map(chat => ({
            channelId: chat.chatId,
            chatType: 'private' as const,
            userIds: [chat.userId],
          })),
        },
      },
    ],
  } as ChannelReaderOptions)
  return w
}

/** The X723 rule for one enqueue of key `k`, as `enqueueConversationMessage` must apply it. */
function qsApplyEnqueue(m: QsModel, k: number): 'accepted' | 'refused' {
  const count = m.count[k]
  if (count > 0 && count >= m.depth) {
    // Depth path: gated by the state's flag alone (S737).
    if (m.notified[k]) {
      qsWitnesses.depthSuppressedByFlag += 1
    } else {
      m.notified[k] = true
      m.notices[k] += 1
      qsWitnesses.depthNotices += 1
      if (m.notifiedTotal.has(k)) qsWitnesses.depthNoticesWhileInTotalSet += 1
    }
    return 'refused'
  }
  const sum = m.count.reduce((acc, c) => acc + c, 0)
  if (sum >= m.total) {
    // Total path: gated by the state's flag and the episode set, capped at `total` keys.
    if (count > 0 && m.notified[k]) {
      qsWitnesses.totalSuppressedByFlag += 1
    } else if (m.notifiedTotal.has(k)) {
      qsWitnesses.totalSuppressedBySet += 1
    } else if (m.notifiedTotal.size < m.total) {
      m.notifiedTotal.add(k)
      if (count > 0) {
        m.notified[k] = true
        qsWitnesses.totalNoticesSettingFlag += 1
      }
      m.notices[k] += 1
      qsWitnesses.totalNotices += 1
      if (m.endedEpisodeKeys.has(k)) qsWitnesses.totalNoticesInLaterEpisode += 1
    } else {
      m.exhausted += 1
      qsWitnesses.exhaustions += 1
    }
    return 'refused'
  }
  if (m.notifiedTotal.size > 0) qsWitnesses.acceptsDuringTotalEpisode += 1
  if (count === 0) m.notified[k] = false
  m.count[k] = count + 1
  return 'accepted'
}

/**
 * Apply the gates the scheduler opened: each opened gate is one finished job.
 * A key whose count reaches zero loses its state (and its flag); the total
 * episode ends when every queue has drained. No enqueue runs while gates open,
 * so the counts only fall and the order of completions does not change the end
 * state.
 */
function qsApplyOpened(m: QsModel, w: QsWorld): void {
  for (const k of w.opened.splice(0, w.opened.length)) {
    if (m.count[k] <= 0)
      throw new Error(`a gate of ${qsRealKey(k)} opened with no job in the model`)
    m.count[k] -= 1
    if (m.count[k] === 0) m.notified[k] = false
  }
  if (m.count.every(c => c === 0) && m.notifiedTotal.size > 0) {
    for (const k of m.notifiedTotal) m.endedEpisodeKeys.add(k)
    m.notifiedTotal.clear()
    qsWitnesses.totalEpisodesEnded += 1
  }
}

function qsInternals(w: QsWorld) {
  return w.reader as unknown as {
    conversationQueues: Map<string, { queue: unknown[]; running: boolean }>
    totalSaturationNotifiedKeys: Set<string>
  }
}

/** After every command: the real queues follow the model, within the bounds (S738, S739). */
function qsCheckQueues(m: QsModel, w: QsWorld): void {
  const internals = qsInternals(w)
  let sum = 0
  for (let k = 0; k < QS_KEYS.length; k += 1) {
    const state = internals.conversationQueues.get(qsRealKey(k))
    const count = state ? state.queue.length + (state.running ? 1 : 0) : 0
    expect(count, `queue count of ${qsRealKey(k)}`).toBe(m.count[k])
    expect(count).toBeLessThanOrEqual(m.depth)
    // A key with jobs has its running job held at the gate.
    expect(w.gates.has(k), `held gate of ${qsRealKey(k)}`).toBe(count > 0)
    sum += count
  }
  expect(internals.conversationQueues.size).toBe(m.count.filter(c => c > 0).length)
  expect(sum).toBeLessThanOrEqual(m.total)
  expect(internals.totalSaturationNotifiedKeys.size).toBeLessThanOrEqual(m.total)
}

function qsNoticesTo(w: QsWorld, k: number): number {
  const adapter = QS_KEYS[k].medium === 'slack' ? w.slackAdapter : w.telegramAdapter
  return vi
    .mocked(adapter.sendMessage)
    .mock.calls.filter(
      call => call[1] === CONVERSATION_QUEUE_FULL_NOTICE && call[0] === QS_KEYS[k].channelId
    ).length
}

/** At rest: S734-S737 (no key gets a notice the model does not expect), S736, S739. */
function qsCheckAtRest(m: QsModel, w: QsWorld): void {
  const internals = qsInternals(w)
  expect(w.s.count()).toBe(0)
  expect(vi.getTimerCount()).toBe(0)
  expect(w.gates.size).toBe(0)
  expect(internals.conversationQueues.size).toBe(0)
  expect(internals.totalSaturationNotifiedKeys.size).toBe(0)
  expect(w.fifoWorkerErrors).toBe(0)
  expect(w.unexpectedRpcCalls).toBe(0)
  for (let k = 0; k < QS_KEYS.length; k += 1) {
    expect(qsNoticesTo(w, k), `saturation notices to ${qsRealKey(k)}`).toBe(m.notices[k])
  }
  expect(w.exhaustionWarns).toBe(m.exhausted)
}

/** Open every gate, in the scheduler's order, until every queue has drained. */
async function qsDrain(w: QsWorld): Promise<void> {
  await w.s.waitFor(w.reader.flushConversationQueues())
  await flushMicrotasks()
}

type QsCmd = fc.AsyncCommand<QsModel, QsWorld>

class QsHandoffCmd implements QsCmd {
  constructor(readonly k: number) {}
  check() {
    return true
  }
  async run(m: QsModel, w: QsWorld) {
    const expected = qsApplyEnqueue(m, this.k)
    const key = QS_KEYS[this.k]
    w.seq += 1
    const eventId = `qs-${this.k}-${w.seq}`
    w.eventKey.set(eventId, this.k)
    if (key.medium === 'slack') {
      const handoff: SlackMessageHandoff = {
        kind: 'slack.message',
        content: `message ${w.seq}`,
        providerUserId: key.sender,
        providerWorkspaceId: 'T1',
        providerChannelId: key.channelId,
        providerEventId: eventId,
        providerMessageTs: `1765000000.${String(w.seq).padStart(6, '0')}`,
        slackEventKind: 'event_callback',
        slackEventType: 'app_mention',
        providerTarget: PROVIDER_TARGET,
      }
      const result = await w.reader.handleSlackHandoff(handoff)
      expect(result).toEqual(expected === 'accepted' ? { ok: true } : QS_SATURATED)
      if (expected === 'refused') qsWitnesses.slackRefusals += 1
    } else {
      const messageId = `tgq-${w.seq}`
      w.telegramInbox.set(key.channelId, [
        {
          channelType: 'telegram',
          channelId: key.channelId,
          sender: key.sender,
          content: `message ${messageId}`,
          timestamp: new Date(),
          messageId,
          providerIdentity: {
            medium: 'telegram',
            providerUserId: key.sender,
            providerChannelId: key.channelId,
            providerEventId: eventId,
          },
        },
      ])
      await w.reader.pollCycle()
      if (expected === 'refused') qsWitnesses.telegramRefusals += 1
    }
    await flushMicrotasks()
    // No gate opens during a handoff: nothing waits on the scheduler.
    expect(w.opened).toEqual([])
    qsCheckQueues(m, w)
  }
  toString() {
    return `Handoff(${qsRealKey(this.k)})`
  }
}

class QsReleaseCmd implements QsCmd {
  constructor(readonly k: number) {}
  check(m: Readonly<QsModel>) {
    return m.count[this.k] > 0
  }
  async run(m: QsModel, w: QsWorld) {
    const gate = w.gates.get(this.k)
    if (!gate) throw new Error(`no held gate for ${qsRealKey(this.k)}`)
    await w.s.waitFor(gate)
    await flushMicrotasks()
    if (w.opened.indexOf(this.k) > 0) qsWitnesses.gatesOpenedBeforeTarget += 1
    qsApplyOpened(m, w)
    qsCheckQueues(m, w)
  }
  toString() {
    return `Release(${qsRealKey(this.k)})`
  }
}

class QsDrainCmd implements QsCmd {
  check() {
    return true
  }
  async run(m: QsModel, w: QsWorld) {
    await qsDrain(w)
    qsApplyOpened(m, w)
    expect(m.count).toEqual(QS_KEYS.map(() => 0))
    qsCheckQueues(m, w)
  }
  toString() {
    return 'Drain'
  }
}

const qsKeyArb = fc.integer({ min: 0, max: QS_KEYS.length - 1 })
const qsCommandArb: fc.Arbitrary<QsCmd> = fc.oneof(
  { arbitrary: qsKeyArb.map(k => new QsHandoffCmd(k)), weight: 6 },
  { arbitrary: qsKeyArb.map(k => new QsReleaseCmd(k)), weight: 3 },
  { arbitrary: fc.constant(new QsDrainCmd()), weight: 1 }
)
const qsBoundsArb = fc
  .integer({ min: 1, max: 2 })
  .chain(depth =>
    fc.record({ depth: fc.constant(depth), total: fc.constantFrom(depth, depth + 1, 2 * depth) })
  )

describe('channel-reader queue saturation notice model (Q-T8: X723)', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('keeps S734-S739 at rest for any interleaving of handoffs, gate releases and drains', async () => {
    vi.useFakeTimers()
    const seed = Number(process.env.INBOUND_MODEL_SEED ?? 20261640)
    const numRuns = Number(process.env.INBOUND_MODEL_RUNS ?? 100)
    const saved = {
      depth: config.perConversationQueueMaxDepth,
      total: config.conversationQueueMaxTotal,
    }
    let currentWorld: QsWorld | null = null
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      if (
        currentWorld &&
        typeof args[0] === 'string' &&
        args[0].includes('saturation notices exhausted')
      ) {
        currentWorld.exhaustionWarns += 1
      }
    })
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      if (
        currentWorld &&
        typeof args[0] === 'string' &&
        args[0].includes('Unhandled error in conversation FIFO worker')
      ) {
        currentWorld.fifoWorkerErrors += 1
      }
    })

    try {
      await fc.assert(
        fc.asyncProperty(
          fc.scheduler(),
          qsBoundsArb,
          fc.commands([qsCommandArb], { maxCommands: 40, size: 'max' }),
          async (s, bounds, cmds) => {
            config.perConversationQueueMaxDepth = bounds.depth
            config.conversationQueueMaxTotal = bounds.total
            const world = buildQsWorld(s)
            currentWorld = world
            const model: QsModel = {
              depth: bounds.depth,
              total: bounds.total,
              count: QS_KEYS.map(() => 0),
              notified: QS_KEYS.map(() => false),
              notifiedTotal: new Set(),
              endedEpisodeKeys: new Set(),
              notices: QS_KEYS.map(() => 0),
              exhausted: 0,
            }
            try {
              await fc.asyncModelRun(() => ({ model, real: world }), cmds)
              await qsDrain(world)
              qsApplyOpened(model, world)
              qsCheckAtRest(model, world)
              qsWitnesses.runs += 1
            } finally {
              vi.clearAllTimers()
              currentWorld = null
            }
          }
        ),
        { numRuns, seed }
      )
    } finally {
      config.perConversationQueueMaxDepth = saved.depth
      config.conversationQueueMaxTotal = saved.total
    }

    // Aggregate liveness witnesses: the runs reached every branch of the X723 rule.
    console.info(
      `[inboundState.model Q-T8] seed=${seed} runs=${numRuns} witnesses=${JSON.stringify(qsWitnesses)}`
    )
    expect(qsWitnesses.runs).toBeGreaterThanOrEqual(numRuns)
    expect(qsWitnesses.slackRefusals).toBeGreaterThan(0)
    expect(qsWitnesses.telegramRefusals).toBeGreaterThan(0)
    expect(qsWitnesses.depthNotices).toBeGreaterThan(0)
    expect(qsWitnesses.depthSuppressedByFlag).toBeGreaterThan(0)
    expect(qsWitnesses.depthNoticesWhileInTotalSet).toBeGreaterThan(0)
    expect(qsWitnesses.totalNotices).toBeGreaterThan(0)
    expect(qsWitnesses.totalNoticesSettingFlag).toBeGreaterThan(0)
    expect(qsWitnesses.totalNoticesInLaterEpisode).toBeGreaterThan(0)
    expect(qsWitnesses.totalSuppressedBySet).toBeGreaterThan(0)
    expect(qsWitnesses.totalSuppressedByFlag).toBeGreaterThan(0)
    expect(qsWitnesses.exhaustions).toBeGreaterThan(0)
    expect(qsWitnesses.acceptsDuringTotalEpisode).toBeGreaterThan(0)
    expect(qsWitnesses.totalEpisodesEnded).toBeGreaterThan(0)
    expect(qsWitnesses.gatesOpenedBeforeTarget).toBeGreaterThan(0)
  }, 300_000)
})
