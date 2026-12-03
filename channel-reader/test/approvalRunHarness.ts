/**
 * Shared harness for the approval pause and approval lifetime tests: a real
 * ChannelReader run with mocks only at the boundary (the Host client, the
 * progress stream factory and the channel adapter).
 *
 * Each test file mocks '../src/progressClient' with an async factory that
 * returns `fakeCreateProgressStream` from this module, then imports
 * ChannelReader after setting CLERUM_DEV_MODE.
 */
import { vi } from 'vitest'
import type {
  ProgressStreamOptions,
  SuspendedEventData,
  TerminalEventData,
} from '../src/progressClient'
import type { ChannelAdapter, Message, SendMessageOptions } from '../src/types'

export interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export interface CapturedStream {
  options: ProgressStreamOptions
  close: ReturnType<typeof vi.fn>
}

export const streams: CapturedStream[] = []

export function fakeCreateProgressStream(options: ProgressStreamOptions) {
  const close = vi.fn()
  streams.push({ options, close })
  return {
    close,
    get steps() {
      return []
    },
  }
}

export type ChannelType = 'slack' | 'teams' | 'telegram'

export const APPROVAL_EXPIRED_TEXT =
  "This approval request expired, so I didn't run it. Ask again if you still need it."
export const TIMED_OUT_TEXT = "couldn't finish this request (timed out)"
export const TASK_ID = 'task-pause'
export const SENDER = 'user-1'

export function channelMessage(
  channelType: ChannelType | 'email',
  content: string,
  sender: string = SENDER
): Message {
  return {
    channelType,
    channelId: `${channelType}-chat-1`,
    sender,
    content,
    timestamp: new Date('2026-12-01T10:00:00.000Z'),
    messageId: `${channelType}-msg-1`,
  }
}

export interface ApprovalPayload {
  taskId: string
  requestId: string
  userId: string
  notification: string
  expiresAt?: number
  alwaysApproveAllowed?: false
}

export interface HostAnswer {
  success: boolean
  status?: string
  response?: string
  approval?: ApprovalPayload
  error?: { message: string }
}

export function pendingAnswer(): HostAnswer {
  return { success: true, status: 'pending' }
}

export function completedAnswer(response: string): HostAnswer {
  return { success: true, status: 'completed', response }
}

export function approvalPayload(
  requestId: string,
  options: { expiresAt?: number; notification?: string; taskId?: string; userId?: string } = {}
): ApprovalPayload {
  return {
    taskId: options.taskId ?? TASK_ID,
    requestId,
    userId: options.userId ?? SENDER,
    notification: options.notification ?? `Tool \`shell_exec\` requires approval for ${requestId}.`,
    ...(options.expiresAt === undefined ? {} : { expiresAt: options.expiresAt }),
  }
}

export function waitingAnswer(
  requestId: string,
  options: { expiresAt?: number; notification?: string } = {}
): HostAnswer {
  return {
    success: true,
    status: 'waiting_approval',
    approval: approvalPayload(requestId, options),
  }
}

export function suspendedEvent(requestId: string, expiresAt?: number): SuspendedEventData {
  return {
    taskId: TASK_ID,
    requestId,
    toolName: 'shell_exec',
    displayName: 'Shell',
    reason: 'approval_required',
    ...(expiresAt === undefined ? {} : { expiresAt }),
  }
}

/**
 * The Host's task-result reads. `answer` decides every read that is not held;
 * `holdNext()` makes the next read wait on a deferred the test settles.
 */
export class FakeHost {
  reads = 0
  answer: (taskId: string) => HostAnswer | Promise<HostAnswer> = pendingAnswer
  private holds: Array<Deferred<HostAnswer>> = []
  private pendingHolds = 0

  readonly getTaskResult = vi.fn(async (taskId: string): Promise<HostAnswer> => {
    this.reads += 1
    if (this.pendingHolds > 0) {
      this.pendingHolds -= 1
      const held = deferred<HostAnswer>()
      this.holds.push(held)
      return held.promise
    }
    return this.answer(taskId)
  })

  /** The next read waits until the returned deferred is settled. */
  holdNext(): { readonly read: () => Deferred<HostAnswer> } {
    this.pendingHolds += 1
    const index = this.holds.length + this.pendingHolds - 1
    return {
      read: () => {
        const held = this.holds[index]
        if (!held) throw new Error(`held read ${index} was not issued`)
        return held
      },
    }
  }
}

export interface EditCall {
  messageId: string
  content: string
  options?: SendMessageOptions
}

export function hasButtons(options?: SendMessageOptions): boolean {
  return Boolean(
    (options?.slackBlocks && options.slackBlocks.length > 0) ||
    options?.telegramInlineKeyboard ||
    (options?.teamsActions && options.teamsActions.length > 0)
  )
}

/**
 * A mocked channel adapter. Every edit is recorded when it is called (`edits`)
 * and, when it succeeds, again when the channel applies it (`applied`): the chat
 * shows the last applied edit. `holdNextEdit()` makes the next edit wait, and
 * `failNextEdit(error)` makes it reject.
 */
export class FakeAdapter {
  readonly edits: EditCall[] = []
  readonly applied: EditCall[] = []
  readonly sent: Array<{ content: string; options?: SendMessageOptions }> = []
  private editPlan: Array<
    { kind: 'hold'; gate: Deferred<void> } | { kind: 'fail'; error: unknown }
  > = []
  private nextMessage = 0
  readonly adapter: ChannelAdapter

  constructor(readonly channelType: ChannelType | 'email') {
    this.adapter = {
      channelType,
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      fetchMessages: vi.fn(async () => []),
      sendMessage: vi.fn(
        async (
          _channelId: string,
          content: string,
          _reply?: string,
          _att?: unknown,
          options?: SendMessageOptions
        ) => {
          this.sent.push({ content, options })
          this.nextMessage += 1
          return `${channelType}-bot-${this.nextMessage}`
        }
      ),
      editMessage: vi.fn(
        async (
          _channelId: string,
          messageId: string,
          content: string,
          options?: SendMessageOptions
        ) => {
          const call = { messageId, content, options }
          this.edits.push(call)
          const step = this.editPlan.shift()
          if (step?.kind === 'fail') throw step.error
          if (step) await step.gate.promise
          this.applied.push(call)
        }
      ),
    } as ChannelAdapter
  }

  holdNextEdit(): Deferred<void> {
    const gate = deferred<void>()
    this.editPlan.push({ kind: 'hold', gate })
    return gate
  }

  failNextEdit(error: unknown): void {
    this.editPlan.push({ kind: 'fail', error })
  }

  lastEdit(): EditCall | undefined {
    return this.edits.at(-1)
  }

  /** The edit the chat shows: the last one the channel applied. */
  lastApplied(): EditCall | undefined {
    return this.applied.at(-1)
  }

  editTexts(): string[] {
    return this.edits.map(edit => edit.content)
  }

  promptEdits(): EditCall[] {
    return this.edits.filter(edit => hasButtons(edit.options))
  }
}

export interface ReaderInternals {
  handleMessages(messages: Message[]): Promise<void>
  handleMessageWithProgress(message: Message, adapter: ChannelAdapter): Promise<void>
  handleApprovalCommand(
    message: Message,
    command: '/approve' | '/approve always' | '/deny',
    actionToken?: string
  ): Promise<void>
  cleanupStaleApprovals(): Promise<void>
  pendingApprovals: Map<
    string,
    {
      taskId: string
      requestId: string
      expiresAt: number | null
      decisionsInFlight: number
      actionToken: string
      messageId?: string
    }
  >
}

export interface ReaderOptions {
  runTimeoutMs?: number
  sendApproval?: (...args: unknown[]) => Promise<{ success: boolean; error?: string }>
  sendDenial?: (...args: unknown[]) => Promise<{ success: boolean; error?: string }>
}

export type ChannelReaderClass = typeof import('../src/main').ChannelReader

/**
 * A ChannelReader over the given adapters, with the Host client mocked. Every
 * `sendMessage` starts task TASK_ID unless a test queues another answer.
 */
export function buildReader(
  ChannelReader: ChannelReaderClass,
  adapters: ChannelAdapter[],
  options: ReaderOptions = {}
) {
  const host = new FakeHost()
  const rpc = {
    sendMessage: vi.fn(
      async (): Promise<Record<string, unknown>> => ({
        success: true,
        status: 'pending',
        taskId: TASK_ID,
      })
    ),
    getTaskResult: host.getTaskResult,
    getBaseUrl: () => 'http://mcp-host.test',
    cancelTask: vi.fn(async () => undefined),
    sendApproval: vi.fn(options.sendApproval ?? (async () => ({ success: true }))),
    sendDenial: vi.fn(options.sendDenial ?? (async () => ({ success: true }))),
  }
  const instance = new ChannelReader({
    rpcClient: rpc as never,
    notificationDeliveryClient: null,
    adapters: new Map(adapters.map(adapter => [adapter.channelType, adapter])),
    runTimeoutMs: options.runTimeoutMs ?? 5 * 60 * 1000,
  })
  const reader = instance as unknown as ReaderInternals
  return {
    instance,
    reader,
    rpc,
    host,
    entries: () => [...reader.pendingApprovals.values()],
    entryCount: () => reader.pendingApprovals.size,
    sweep: () => reader.cleanupStaleApprovals(),
  }
}

export type ReaderContext = ReturnType<typeof buildReader>

/** Where a sync-site approval entry is written. */
export type SyncSite = 'no-task-id' | 'progress-failed' | 'email'

/**
 * Writes one sync-site approval entry through `handleMessages`: the Host answers
 * the message with `waiting_approval` and the Reader posts the prompt as a reply.
 * `no-task-id` is the progress flow's answer with no task id (main.ts, the entry
 * in handleMessageWithProgress); `progress-failed` is the synchronous retry after
 * the progress flow threw; `email` is the email flow.
 */
export async function syncPrompt(
  ctx: ReaderContext,
  message: Message,
  approval: ApprovalPayload,
  site: SyncSite
): Promise<void> {
  const waiting = { success: true, status: 'waiting_approval', approval }
  if (site === 'progress-failed') {
    ctx.rpc.sendMessage.mockRejectedValueOnce(new Error('async send failed'))
  }
  ctx.rpc.sendMessage.mockResolvedValueOnce(waiting)
  await ctx.reader.handleMessages([message])
}

export interface RunOptions extends ReaderOptions {
  channelType?: ChannelType
  /** Further adapters the reader serves, for entries on other channels. */
  extraAdapters?: ChannelAdapter[]
}

/** Starts one progress run and returns the handles a test drives it with. */
export async function startRun(ChannelReader: ChannelReaderClass, options: RunOptions = {}) {
  const channelType = options.channelType ?? 'slack'
  const fake = new FakeAdapter(channelType)
  const ctx = buildReader(ChannelReader, [fake.adapter, ...(options.extraAdapters ?? [])], options)
  const { reader } = ctx
  const message = channelMessage(channelType, 'run the tool')
  const before = streams.length
  const started = reader.handleMessageWithProgress(message, fake.adapter)
  // The run sends its status message before it opens the stream.
  await settle()
  const stream = streams[before]
  if (!stream) throw new Error('the run did not open a progress stream')
  const approvalKey = () => [...reader.pendingApprovals.keys()][0]
  return {
    ...ctx,
    fake,
    stream,
    message,
    started,
    entry: () => [...reader.pendingApprovals.values()][0],
    approvalKey,
    decide: (command: '/approve' | '/approve always' | '/deny') =>
      reader.handleApprovalCommand(channelMessage(channelType, command), command),
    suspended: (requestId: string, expiresAt?: number) =>
      stream.options.onSuspended(suspendedEvent(requestId, expiresAt)) as unknown as Promise<void>,
    terminal: (status: TerminalEventData['status'], reason?: string) =>
      stream.options.onTerminal({
        taskId: TASK_ID,
        status,
        ...(reason === undefined ? {} : { reason }),
      }) as unknown as Promise<void>,
  }
}

export type Run = Awaited<ReturnType<typeof startRun>>

/** Lets queued microtasks and zero-delay timers run without moving the clock. */
export async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0)
}
