/**
 * Shared harness for reader run tests: a real ChannelReader run with mocks
 * only at the boundary (the Host client, the progress stream factory and the
 * channel adapter).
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
import type {
  ChannelAdapter,
  Message,
  ProgressStep,
  RunStatus,
  SendMessageOptions,
} from '../src/types'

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

/**
 * One progress stream the reader opened. `close` is the handle the reader
 * calls. The emit helpers stand for the stream's events and honour `close()`
 * as `createProgressStream` does: once it was called they deliver nothing.
 * The real stream flushes pending tool progress right before a terminal
 * event; a test models that with `emitProgress` and then `emitTerminal`.
 * Calls made directly on `options` are not gated.
 */
export interface CapturedStream {
  options: ProgressStreamOptions
  close: ReturnType<typeof vi.fn>
  readonly closed: boolean
  emitProgress(steps: ProgressStep[]): void
  emitActivity(): void
  emitSuspended(data: SuspendedEventData): Promise<void>
  emitTerminal(data: TerminalEventData): Promise<void>
  emitError(error: string): Promise<void>
}

export const streams: CapturedStream[] = []

export function fakeCreateProgressStream(options: ProgressStreamOptions) {
  let closed = false
  const close = vi.fn(() => {
    closed = true
  })
  // The reader's handlers are async; the option types declare them as void.
  const emitAsync = (emit: () => void): Promise<void> =>
    closed ? Promise.resolve() : (emit() as unknown as Promise<void>)
  streams.push({
    options,
    close,
    get closed() {
      return closed
    },
    emitProgress: steps => {
      if (!closed) options.onProgress(steps)
    },
    emitActivity: () => {
      if (!closed) options.onActivity?.()
    },
    emitSuspended: data => emitAsync(() => options.onSuspended(data)),
    emitTerminal: data => emitAsync(() => options.onTerminal(data)),
    emitError: error => emitAsync(() => options.onError(error)),
  })
  return {
    close,
    get steps() {
      return []
    },
  }
}

export type ChannelType = 'slack' | 'teams' | 'telegram'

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
  options: { notification?: string; taskId?: string; userId?: string } = {}
): ApprovalPayload {
  return {
    taskId: options.taskId ?? TASK_ID,
    requestId,
    userId: options.userId ?? SENDER,
    notification: options.notification ?? `Tool \`shell_exec\` requires approval for ${requestId}.`,
  }
}

export function waitingAnswer(
  requestId: string,
  options: { notification?: string } = {}
): HostAnswer {
  return {
    success: true,
    status: 'waiting_approval',
    approval: approvalPayload(requestId, options),
  }
}

export function suspendedEvent(requestId: string): SuspendedEventData {
  return {
    taskId: TASK_ID,
    requestId,
    displayName: 'Shell',
    reason: 'approval_required',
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
 * `failNextEdit(error)` makes it reject; the send and status helpers do the same
 * for a post and for a native status call.
 *
 * With `nativeStatus` it has `setRunStatus`, as the Slack adapter does. `calls`
 * is the order in which the posts and status calls were made, and `ended` the
 * order in which they ended.
 */
export type ChannelCall =
  | { kind: 'post'; content: string; replyTo?: string; options?: SendMessageOptions }
  | { kind: 'status'; threadTs: string; status: RunStatus }

type Plan = { kind: 'hold'; gate: Deferred<void> } | { kind: 'fail'; error: unknown }

async function follow(plan: Plan | undefined): Promise<void> {
  if (plan?.kind === 'fail') throw plan.error
  if (plan) await plan.gate.promise
}

export class FakeAdapter {
  readonly calls: ChannelCall[] = []
  readonly ended: ChannelCall[] = []
  private sendPlan: Array<Plan | { kind: 'no-id' }> = []
  private statusPlan: Plan[] = []
  readonly edits: EditCall[] = []
  readonly applied: EditCall[] = []
  readonly sent: Array<{ content: string; options?: SendMessageOptions }> = []
  private editPlan: Plan[] = []
  private nextMessage = 0
  readonly adapter: ChannelAdapter

  constructor(
    readonly channelType: ChannelType | 'email',
    options: { nativeStatus?: boolean } = {}
  ) {
    this.adapter = {
      channelType,
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      fetchMessages: vi.fn(async () => []),
      sendMessage: vi.fn(
        async (
          _channelId: string,
          content: string,
          replyTo?: string,
          _att?: unknown,
          options?: SendMessageOptions
        ) => {
          const call: ChannelCall = { kind: 'post', content, replyTo, options }
          this.calls.push(call)
          const plan = this.sendPlan.shift()
          if (plan?.kind === 'no-id') return undefined
          await follow(plan)
          this.ended.push(call)
          this.sent.push({ content, options })
          this.nextMessage += 1
          return `${channelType}-bot-${this.nextMessage}`
        }
      ),
      ...(options.nativeStatus
        ? {
            setRunStatus: vi.fn(async (_channelId: string, threadTs: string, status: RunStatus) => {
              const call: ChannelCall = { kind: 'status', threadTs, status }
              this.calls.push(call)
              await follow(this.statusPlan.shift())
              this.ended.push(call)
            }),
          }
        : {}),
      editMessage: vi.fn(
        async (
          _channelId: string,
          messageId: string,
          content: string,
          options?: SendMessageOptions
        ) => {
          const call = { messageId, content, options }
          this.edits.push(call)
          await follow(this.editPlan.shift())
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

  holdNextPost(): Deferred<void> {
    const gate = deferred<void>()
    this.sendPlan.push({ kind: 'hold', gate })
    return gate
  }

  failNextPost(error: unknown): void {
    this.sendPlan.push({ kind: 'fail', error })
  }

  /** The next post returns no message id, as an adapter does that posted nothing. */
  dropNextPost(): void {
    this.sendPlan.push({ kind: 'no-id' })
  }

  holdNextStatus(): Deferred<void> {
    const gate = deferred<void>()
    this.statusPlan.push({ kind: 'hold', gate })
    return gate
  }

  failNextStatus(error: unknown): void {
    this.statusPlan.push({ kind: 'fail', error })
  }

  /** The status calls in the order they were made. */
  statuses(): RunStatus[] {
    return this.calls.flatMap(call => (call.kind === 'status' ? [call.status] : []))
  }

  /** The posts that carry approval buttons, failed ones included. */
  promptPosts(): Array<Extract<ChannelCall, { kind: 'post' }>> {
    return this.calls.flatMap(call =>
      call.kind === 'post' && hasButtons(call.options) ? [call] : []
    )
  }

  /** What was asked of the channel, one short line per call. */
  callLines(calls: ChannelCall[] = this.calls): string[] {
    return calls.map(call => {
      if (call.kind === 'post') {
        return hasButtons(call.options) ? 'prompt' : `post:${call.content}`
      }
      return call.status.kind === 'step' ? `step:${call.status.text}` : call.status.kind
    })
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
  cleanupStaleApprovals(): void
  pendingApprovals: Map<
    string,
    {
      taskId: string
      requestId: string
      createdAt: Date
      actionToken: string
    }
  >
}

export interface ReaderOptions {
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
    sendApproval: vi.fn(options.sendApproval ?? (async () => ({ success: true }))),
    sendDenial: vi.fn(options.sendDenial ?? (async () => ({ success: true }))),
  }
  const instance = new ChannelReader({
    rpcClient: rpc as never,
    notificationDeliveryClient: null,
    adapters: new Map(adapters.map(adapter => [adapter.channelType, adapter])),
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

export interface RunOptions extends ReaderOptions {
  channelType?: ChannelType
  /** Further adapters the reader serves, for entries on other channels. */
  extraAdapters?: ChannelAdapter[]
  /** The adapter can show a native run status. */
  nativeStatus?: boolean
  /** Replaces fields of the message that starts the run, such as its thread. */
  message?: Partial<Message>
  /** Plans the first calls of the run, before it starts. */
  beforeStart?: (fake: FakeAdapter) => void
}

/** The thread of a Slack run that shows Slack's own status. */
export const THREAD_TS = '1710000000.000001'

/** The options of a Slack run in native mode. */
export const NATIVE_RUN = {
  channelType: 'slack',
  nativeStatus: true,
  message: { threadId: THREAD_TS },
} satisfies RunOptions

/** Starts one progress run and returns the handles a test drives it with. */
export async function startRun(ChannelReader: ChannelReaderClass, options: RunOptions = {}) {
  const channelType = options.channelType ?? 'slack'
  const fake = new FakeAdapter(channelType, { nativeStatus: options.nativeStatus })
  options.beforeStart?.(fake)
  const ctx = buildReader(ChannelReader, [fake.adapter, ...(options.extraAdapters ?? [])], options)
  const { reader } = ctx
  const message = { ...channelMessage(channelType, 'run the tool'), ...options.message }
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
      reader.handleApprovalCommand(
        { ...channelMessage(channelType, command), ...options.message },
        command
      ),
    suspended: (requestId: string) => stream.emitSuspended(suspendedEvent(requestId)),
    terminal: (status: TerminalEventData['status'], reason?: string) =>
      stream.emitTerminal({
        taskId: TASK_ID,
        status,
        ...(reason === undefined ? {} : { reason }),
      }),
  }
}

export type Run = Awaited<ReturnType<typeof startRun>>

/** Lets queued microtasks and zero-delay timers run without moving the clock. */
export async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0)
}
