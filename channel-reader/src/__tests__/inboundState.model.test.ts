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
import type { SlackMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import type { SuspendedEventData } from '../progressClient'
import type { MessageResponse } from '../rpcClient'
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
    eventKind: 'event_callback',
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
    eventKind: 'event_callback',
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
      eventKind: 'event_callback',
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
