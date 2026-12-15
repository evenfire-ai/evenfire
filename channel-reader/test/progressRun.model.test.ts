/**
 * Model-based test of one progress run on Slack, Teams and Telegram.
 *
 * A real ChannelReader run with mocks only at the boundary (the Host client,
 * the progress stream and the channel adapter, from `approvalRunHarness.ts`).
 * `fc.commands` drives stream events, decisions, the sweep, time, the Host's
 * stored answer and channel failures. `fc.scheduler()` holds every Host read
 * (the loop's, `onSuspended`'s, `onTerminal`'s and `onError`'s), every
 * decision response and every channel call, so their resolutions interleave
 * with later commands.
 *
 * The reference model has no pause, no decision epoch and no read order. It
 * keeps: delivered or not, the latch (set by a delivery a read started or by
 * `onTerminal` writing an event text), the confirmed terminal writes (count),
 * the run's entry with its age, the loop (running, or stopped at its deadline),
 * an estimate of the deadline and the stored result with its age. It is built
 * from what the boundary observes: reads and their owners, channel calls and
 * their outcomes, the reader's log lines and the loop's sleeps. Whether the
 * reader marked the run delivered is taken from its own log lines ("Final
 * result delivered", "Final error delivered", `slack_answer_incomplete`) and
 * from an event-text handler that ended without `terminal_status_failed`, never
 * from the model's write counters.
 *
 * The C4 invariants L1, L1b, L2, L3, S-a, S-b, S-c, S-d, S-f, S-g, S-h, K1 and
 * K3 are checked at rest (no held promise) after every command and at the end
 * of every run. S8's one rule: each out-of-scope path it names (R5d, R6, R43,
 * R44, R49, R51, R52, R61, R62, R63, R64, R66, R74b, R75c, R76, R78, R79, R84,
 * R85, R89) is allowed and counted per cause, keyed on the triggering events the
 * boundary observed; anything else fails. R45, R46, R65 and R88 (a decision
 * acknowledgement or "Lost connection" edit after a terminal text was written)
 * are failures, as is any edit after the answer on the R50 path (X27).
 *
 * The Host stores a pause when it suspends and answers `pending` for it ten
 * minutes later, as dev's Host does; it drops a stored terminal result ten
 * minutes after storing it the same way (`mcp-host/src/resultStore.ts`). The
 * channel can fail one call (`FailNext`), every call of a kind for several
 * ticks (`FailSwitch`), or be disconnected for the rest of the run, as the real
 * adapters are after `disconnect()`. The sweep runs after every time advance,
 * standing in for the reader's poll cycle; a standalone sweep command stays.
 * No generated failure carries a permanent Slack error code.
 *
 * The upload switch fails the answer's attachment send, the only upload-kind
 * call this harness reaches: the fake adapter is not a `SlackAdapter`, so a
 * snippet upload throws `slack_adapter_required` before any adapter call (R39),
 * and the model's answer plans no snippet.
 *
 * Those runs have a status message. The last `describe` runs the two modes
 * whose prompt is a post of its own: native mode, and Slack bubble mode whose
 * status post failed (it throws, or returns no message id). One or two runs,
 * each with an adapter of its own so that every status call and post has an
 * owner. It checks L1, L3, L6, N3, K3, K5, K7, K8 and R184.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { runErrorText } from '../src/channels/slackText'
import type { ChannelAdapter, RunStatus, SendMessageOptions } from '../src/types'
import {
  type CapturedStream,
  type ChannelReaderClass,
  type ChannelType,
  type HostAnswer,
  type Run,
  TASK_ID,
  THREAD_TS,
  approvalPayload,
  buildReader,
  channelMessage,
  completedAnswer,
  hasButtons,
  pendingAnswer,
  settle,
  startRun,
  streams,
  suspendedEvent,
  waitingAnswer,
} from './approvalRunHarness'

vi.mock('../src/progressClient', async () => {
  const harness = await import('./approvalRunHarness')
  return { createProgressStream: harness.fakeCreateProgressStream }
})

let ChannelReader: ChannelReaderClass

beforeAll(async () => {
  process.env.CLERUM_DEV_MODE = 'true'
  ;({ ChannelReader } = await import('../src/main'))
})

const SECOND = 1_000
const MIN = 60 * SECOND
/** `RESULT_POLL_FALLBACK_TIMEOUT_MS` in `src/main.ts`. */
const DEADLINE = 30 * MIN
/** `PENDING_APPROVAL_TTL_MS` in `src/main.ts`; also the Host's pause lifetime. */
const ENTRY_TTL = 10 * MIN
/** `RESULT_POLL_FALLBACK_INTERVAL_MS` in `src/main.ts`: the poll loop's sleep. */
const POLL_SLEEP_MS = 2 * SECOND
const NOW = new Date('2026-12-01T10:00:00.000Z').getTime()
const ANSWER = 'model-final-answer'
const HOST_ERROR = 'model host error'
const TERMINAL_ERROR = 'model terminal failure'
const SEEDS = [1515, 20261203] as const
const NUM_RUNS = 1500
// A typed command names the tool it decided when the entry holds the display
// name (`src/main.ts` handleApprovalCommand, `toolLabel`). A prompt from the
// suspended event stores it (`Shell`, `suspendedEvent` in approvalRunHarness.ts);
// a prompt from a task result read by the loop stores none
// (`deliverApprovalPrompt`'s `toolDisplayName`), so both forms occur.
const ACK_TEXTS = [
  'Approved. Processing...',
  'Approved (always for this tool). Processing...',
  'Denied. The tool will not be executed.',
  'Approved `Shell`. Processing...',
  'Approved `Shell` (always for this tool). Processing...',
  'Denied `Shell`. The tool will not be executed.',
]
const SYNCING = 'Final response is still syncing.'
const STILL = 'Still processing — taking longer than usual…'
const ANSWER_BELOW = 'The answer is in the following message.'
const ATTACHMENT = {
  id: 'att-model-1',
  kind: 'file',
  mimeType: 'text/plain',
  encoding: 'base64',
  dataBase64: 'bW9kZWw=',
  filename: 'model.txt',
}
const PROGRESS_STEP = {
  toolCallId: 'tc-model',
  toolName: 'shell_exec',
  displayName: 'Shell',
  intentSummary: 'Running a command',
  iteration: 1,
  stepIndex: 0,
  totalSteps: 1,
  state: 'running',
} as const

const CAUSES = [
  'R5d',
  'R6',
  'R43',
  'R44',
  'R49',
  'R51',
  'R52',
  'R61',
  'R62',
  'R63',
  'R64',
  'R66',
  'R74b',
  'R75c',
  'R76',
  'R78',
  'R79',
  'R84',
  'R85',
  'R89',
] as const
type Cause = (typeof CAUSES)[number]
/** Runs in which each S8 cause was observed, over both seeds. */
const causeCounts = Object.fromEntries(CAUSES.map(c => [c, 0])) as Record<Cause, number>
/** Loop stops whose tick joined a delivery already in flight, over both seeds. */
let joinedStoppingTicks = 0

/** Liveness witnesses, per seed: each check ran on inputs that could break it. */
const witness = {
  loopReads: 0,
  handlerReads: 0,
  terminalReads: 0,
  entryWrites: 0,
  acceptedDecisions: 0,
  answersShown: 0,
  deadlineLogs: 0,
  restartsAfterStop: 0,
  progressAfterAnswerOpen: 0,
  attachmentFailuresAfterAnswer: 0,
  /** Teams and Telegram: the status message pointed to a text posted below it. */
  pointerEdits: 0,
  sweptEntries: 0,
  /** S-a: status edits checked after a confirmed terminal write. */
  editsAfterTerminalChecked: 0,
  /** Y1: acknowledgement edits the model expects the gate to refuse. */
  refusedAcknowledgements: 0,
  /** Y1: a transport error after the latch or the answer, whose notice S-a forbids. */
  transportErrorsAfterLatch: 0,
  /** S-g: runs the reader marked delivered. */
  readerDeliveries: 0,
  /** L3: loop reads that returned a terminal result with the latch clear. */
  owedAttempts: 0,
  /** Y5: event texts `onTerminal` started to write. */
  eventWrites: 0,
  /** Y5: event-text writes that reached no channel write. */
  eventWritesFailed: 0,
  /** Y5 (R80): a read that returned a terminal result while an event text was written. */
  readsDuringEventWrite: 0,
  /** Y2: channel calls made on a disconnected adapter. */
  disconnectedCalls: 0,
  /** Y3, Y4: deliveries that reached no write and cleared the latch. */
  failedDeliveries: 0,
}

type Stored =
  | { kind: 'pending' }
  | { kind: 'waiting'; requestId: string; storedAt: number }
  | { kind: 'completed'; attachment: boolean; storedAt: number }
  | { kind: 'error'; storedAt: number }

type ReadOwner = 'loop' | 'handler' | 'terminal' | 'onError'

interface ReadRecord {
  seq: number
  owner: ReadOwner
  /** The loop generation that issued it (loop reads only). */
  gen: number
  answer: 'pending' | 'waiting' | 'final' | 'throws'
  /** `pending` because the Host dropped the stored terminal result (R76). */
  expired: boolean
  released: boolean
  /** A `completed` terminal arrived while this loop read was in flight and shared it. */
  sharedByTerminal: boolean
  /** The event-text write this read resolved during with a terminal result (R80). */
  duringEventWrite: OpenWrite | undefined
}

/**
 * A terminal write in progress: a delivery that a read started, or an event
 * text `onTerminal` writes. Open while the model latch is (or was) set and the
 * reader has not ended it; closed when the reader marks the run delivered or
 * the write fails.
 */
interface OpenWrite {
  source: 'read' | 'event'
  status?: TerminalStatus
  /** A decision was answered during it, so its acknowledgement edit was refused (R78). */
  ackRefused: boolean
  /** A transport error arrived during it (R79). */
  transport: boolean
  /** Event writes: the sequence number of its `terminal_status_failed` (R89). */
  failedSeq?: number
}

interface TickFailure {
  kind: 'read' | 'delivery'
  /** A terminal arrived while the failed delivery held the latch (R49). */
  terminalDuring: boolean
}

interface LoopStop {
  seq: number
  gen: number
  lastLoopRead: ReadRecord | undefined
  tickFailure: TickFailure | undefined
  /** `lastLoopRead` was issued by the stopping tick itself, not joined from an earlier one. */
  ownTick: boolean
}

/** The reference model: no pause, no decision epoch, no read order. */
interface Model {
  streamOpen: boolean
  storedFinal: boolean
  delivered: boolean
  latch: boolean
  loopRunning: boolean
  /** Estimate of the poll deadline; only drives `Advance('beforeDeadline')`. */
  deadline: number
  entryAge: number | undefined
  /** Confirmed channel writes of a terminal text (S-g). */
  confirmedWrites: number
  /** Age of the stored terminal result; the Host answers `pending` from 10 minutes. */
  storedAge: number | undefined
}

interface Real {
  run: Run
  m: Model
  s: fc.Scheduler
  channel: ChannelType
  /** False in the epilogue: the boundary then answers without the scheduler. */
  scheduled: boolean
  statusMessageId: string
  seq: number
  nextId: number
  stored: Stored
  storedFinalSeq: number | undefined
  readsThrow: boolean
  fail: { edit: boolean; send: boolean; attachment: boolean; ackEdit: boolean; ackReply: boolean }
  /** Failure switches that stay on across ticks until turned off (every call of the kind fails). */
  stuck: { edit: boolean; post: boolean; upload: boolean }
  /** The run's adapter was disconnected: it stays so for the run (the closure keeps it). */
  disconnected: boolean
  /** The reader marked the run delivered (its own log lines; S-g). */
  readerDelivered: boolean
  /** Where the last confirmed terminal text was written. */
  lastConfirmedWhere: 'status' | 'post' | undefined
  /** The status message was pointed to a posted text. */
  pointerEdited: boolean
  write: OpenWrite | undefined
  /** A terminal-text channel call was made in the current write (K3 groups). */
  attemptOpen: boolean
  attemptGroups: number
  /** Channel calls carrying a terminal text (attempts, counted at the call). */
  terminalCalls: number
  /** Reads that returned a terminal result to `deliverFinalResult` (K3). */
  terminalReadsToDeliver: number
  eventBranches: number
  /** L3: a loop read that returned a terminal result owes an attempt before the next loop read. */
  owed: { seq: number; callsAtRead: number } | undefined
  firstConfirmedSeq: number | undefined
  slackErrorConfirmed: boolean
  /** A `cancelled` or `timeout` event text that reached no write (R75c). */
  cancelledUnwritten: boolean
  /** A `failed` event text that reached no write while no loop ran (R85). */
  failedUnwrittenSeq: number | undefined
  /** A loop or terminal read saw the stored terminal result dropped by the Host (R76). */
  sawExpired: boolean
  terminalStatusFailedLogs: number
  ackRefused: number
  reads: ReadRecord[]
  lastAnsweredRead: ReadRecord | undefined
  loopGen: number
  stoppedGen: number
  loopStarts: number
  loopReads: number
  advancedMs: number
  pendingSleeps: number
  lastStop: LoopStop | undefined
  tickFailure: TickFailure | undefined
  /** `seq` when the current loop tick woke from its sleep. */
  tickStartSeq: number
  latch: boolean
  latchTerminal: boolean
  answerShown: boolean
  answerSeq: number
  answerOnStatus: boolean
  answerPosted: boolean
  ended: boolean
  promptWritten: boolean
  transportErrorSeq: number | undefined
  /** A restart request ("still syncing" / "Still processing") made while a loop ran (R43). */
  restartRequestGen: number | undefined
  decidedSeq: Map<string, number>
  sweptSeq: Map<string, number>
  accepted: Array<{ seq: number; command: string }>
  /** Events that must deliver or start a loop: approve, completed terminal, onError reconcile. */
  restartDuty: Array<{ seq: number; what: string }>
  tnfNoRestartSeq: number | undefined
  lastDecision: string | undefined
  ackEditCalls: number
  ackReplyCalls: number
  ackEditFails: number
  ackReplyFails: number
  causes: Set<Cause>
  violations: string[]
  pendingCalls: Array<Promise<unknown>>
  unexpectedRejections: unknown[]
  /** The Host's answer to the next decision. */
  nextOutcome: Outcome
  /** Request ids a `suspended` event named. */
  suspendedIds: Set<string>
}

/** The run being set up or driven: the sleep and log hooks report to it. */
let current: Real | undefined

/**
 * The run error texts name no cause, so the fixtures keep the sources apart by
 * `retryable`: a stored Host error is not retryable and a `failed` event is, as
 * `onTerminal` treats every `timeout` event.
 */
const HOST_ERROR_TEXT = runErrorText(false)
const RETRYABLE_ERROR_TEXT = runErrorText(true)

const CANCELLED_TEXT = 'Request cancelled.'

/** The text of a `cancelled`, `timeout` or `failed` terminal event. */
function isEventText(r: Real, content: string): boolean {
  return (
    content === CANCELLED_TEXT ||
    (content === RETRYABLE_ERROR_TEXT && !isSlackDeliveryErrorText(r, content))
  )
}

/**
 * The error text `deliverSlackAnswer` writes when the answer could not be
 * posted. No generated failure is permanent, so it always asks for another try.
 * An event shows the same text, so the open write decides whose it is; an event
 * that starts during a read's write fails S-h in `Terminal`, and a delivery
 * during an event's write fails it on its first call, which carries the answer.
 */
function isSlackDeliveryErrorText(r: Real, content: string): boolean {
  return r.channel === 'slack' && content === RETRYABLE_ERROR_TEXT && r.write?.source === 'read'
}

/**
 * A terminal text (C0): the answer or one of its Slack pieces, the Host error
 * text, the Slack delivery error text, or an event text.
 */
function isFinalText(r: Real, content: string): boolean {
  return (
    content.includes(ANSWER) ||
    content === HOST_ERROR_TEXT ||
    isEventText(r, content) ||
    isSlackDeliveryErrorText(r, content)
  )
}

/**
 * The model's delivered state: a confirmed answer write, or the run ended (an
 * event text was confirmed, or the reader logged `slack_answer_incomplete`).
 */
function modelDelivered(r: Real): boolean {
  return r.answerShown || r.ended
}

function openWrite(r: Real, write: OpenWrite): void {
  r.write = write
  r.latch = true
  r.attemptOpen = false
}

/** The write ended: delivered, or failed so the latch clears. */
function closeWrite(r: Real): void {
  r.write = undefined
  r.latch = false
  r.latchTerminal = false
  r.attemptOpen = false
}

function onReaderDelivered(r: Real): void {
  if (!r.readerDelivered) witness.readerDeliveries += 1
  r.readerDelivered = true
  closeWrite(r)
}

/** A channel call carrying a terminal text was made (an attempt; L3, K3, S-h). */
function noteTerminalCall(r: Real, content: string): void {
  r.terminalCalls += 1
  r.owed = undefined
  if (!r.attemptOpen) {
    r.attemptGroups += 1
    r.attemptOpen = true
  }
  // S-h: one terminal write at a time. An event text belongs to `onTerminal`'s
  // write, every other terminal text to a delivery a read started.
  const source = isEventText(r, content) ? 'event' : 'read'
  if (!r.write) {
    if (!r.readerDelivered) violation(r, `S-h: terminal text with no write open: ${content}`)
  } else if (r.write.source !== source) {
    violation(r, `S-h: ${source} text during the ${r.write.source} write: ${content}`)
  }
}

/** A channel write of a terminal text resolved (a confirmed write, C0). */
function markConfirmed(r: Real, content: string, where: 'status' | 'post'): void {
  r.m.confirmedWrites += 1
  r.lastConfirmedWhere = where
  if (r.firstConfirmedSeq === undefined) r.firstConfirmedSeq = ++r.seq
  if (isEventText(r, content)) {
    // The run ended once an event text is confirmed (`src/main.ts:2448`, `:2463`).
    r.ended = true
    r.latch = false
    if (where === 'post') cause(r, 'R84')
    return
  }
  if (isSlackDeliveryErrorText(r, content)) {
    r.slackErrorConfirmed = true
    return
  }
  markAnswer(r, where)
}

function violation(r: Real, text: string): void {
  r.violations.push(text)
}

function cause(r: Real, c: Cause): void {
  r.causes.add(c)
}

function stackOf(): string {
  const limit = Error.stackTraceLimit
  Error.stackTraceLimit = 80
  const stack = new Error().stack ?? ''
  Error.stackTraceLimit = limit
  return stack
}

function readOwner(r: Real): ReadOwner {
  const stack = stackOf()
  if (stack.includes('onSuspended')) return 'handler'
  if (stack.includes('onTerminal')) return 'terminal'
  if (stack.includes('onError')) return 'onError'
  if (stack.includes('pollResults')) return 'loop'
  violation(r, `a Host read with no known owner: ${stack.split('\n').slice(1, 8).join(' | ')}`)
  return 'loop'
}

/** The Host's answer when a read is issued. */
function hostAnswer(r: Real): HostAnswer | Error {
  if (r.readsThrow) return new Error('host read failed')
  const stored = r.stored
  switch (stored.kind) {
    case 'pending':
      return pendingAnswer()
    case 'waiting':
      // dev's Host answers `pending` ten minutes after it stored the pause.
      if (Date.now() - stored.storedAt >= ENTRY_TTL) return pendingAnswer()
      return waitingAnswer(stored.requestId)
    case 'completed':
    case 'error':
      // The Host drops a stored result ten minutes after storing it (R76;
      // `mcp-host/src/main.ts:336-339`, `mcp-host/src/resultStore.ts:62-68`).
      if (Date.now() - stored.storedAt >= ENTRY_TTL) return pendingAnswer()
      if (stored.kind === 'error') {
        // The Host's wire answer for a failed task (`mcp-host/src/main.ts:2486-2493`).
        return { success: false, status: 'completed', error: { message: HOST_ERROR } }
      }
      return stored.attachment
        ? ({ ...completedAnswer(ANSWER), attachments: [ATTACHMENT] } as HostAnswer)
        : completedAnswer(ANSWER)
  }
}

function storedExpired(r: Real): boolean {
  const stored = r.stored
  return (
    (stored.kind === 'completed' || stored.kind === 'error') &&
    Date.now() - stored.storedAt >= ENTRY_TTL
  )
}

function setStored(r: Real, stored: Stored): void {
  if (r.m.storedFinal) return
  r.stored = stored
  if (stored.kind === 'completed' || stored.kind === 'error') {
    r.m.storedFinal = true
    r.storedFinalSeq = ++r.seq
  }
}

/** The error a disconnected adapter's `editMessage` throws, as the real adapters do. */
function disconnectedEditError(
  r: Real,
  options: { runId?: string } | undefined
): Error | undefined {
  if (r.channel === 'teams') return new Error('teams_credentials_missing')
  if (r.channel === 'slack') return new Error('slack_not_connected')
  return options?.runId ? new Error('telegram_not_connected') : undefined
}

/** A boundary promise: held by the scheduler, or settled at once in the epilogue. */
function boundary<T>(r: Real, produce: () => T | Promise<T>): Promise<T> {
  if (!r.scheduled) return Promise.resolve().then(produce)
  return r.s.schedule(Promise.resolve()).then(produce)
}

async function drain(r: Real): Promise<void> {
  for (let i = 0; i < 500; i += 1) {
    await settle()
    if (r.s.count() === 0) {
      await settle()
      if (r.s.count() === 0) return
    }
    await r.s.waitNext(1)
  }
  throw new Error('the scheduler did not drain in 500 steps')
}

function runEntry(r: Real) {
  return [...r.run.reader.pendingApprovals.values()].find(e => e.taskId === TASK_ID)
}

function markAnswer(r: Real, where: 'status' | 'post'): void {
  if (!r.answerShown) {
    r.answerShown = true
    r.answerSeq = ++r.seq
    r.latch = false
    r.latchTerminal = false
    witness.answersShown += 1
  }
  if (where === 'status') r.answerOnStatus = true
  else r.answerPosted = true
}

/**
 * S-a and S8 (b): a status edit issued after the first confirmed write of a
 * terminal text. Only a later edit of the same delivery is allowed (R28: the
 * text was posted because the first edit failed). On Slack the status then says
 * so, or shows the delivery error; on Teams and Telegram it points to the
 * posted text, once. The acknowledgement (R45, R88) and "Lost connection" (R46,
 * R65) are failures.
 */
function checkEditAfterTerminal(r: Real, content: string): void {
  witness.editsAfterTerminalChecked += 1
  if (
    r.channel === 'slack' &&
    r.write?.source === 'read' &&
    !r.readerDelivered &&
    (content === ANSWER_BELOW || isSlackDeliveryErrorText(r, content))
  ) {
    return
  }
  if (
    r.channel !== 'slack' &&
    content === ANSWER_BELOW &&
    r.lastConfirmedWhere === 'post' &&
    !r.pointerEdited
  ) {
    r.pointerEdited = true
    witness.pointerEdits += 1
    return
  }
  violation(
    r,
    `S-a / S8 (b): status edit after a terminal text was written: ${JSON.stringify(content)}`
  )
}

function onLog(r: Real, line: unknown): void {
  if (typeof line !== 'string' || !line.startsWith('{')) return
  let msg: string
  try {
    msg = (JSON.parse(line) as { msg?: string }).msg ?? ''
  } catch {
    return
  }
  switch (msg) {
    case 'result_poll_deadline_reached': {
      // The read the stopping tick awaited: its own, or, when it joined the
      // delivery already in flight, the last non-handler read issued before it woke.
      let lastLoopRead = [...r.reads]
        .reverse()
        .find(read => read.owner === 'loop' && read.seq > r.tickStartSeq)
      const ownTick = lastLoopRead !== undefined
      if (!lastLoopRead) {
        lastLoopRead = [...r.reads]
          .reverse()
          .find(read => read.owner !== 'handler' && read.seq < r.tickStartSeq)
        joinedStoppingTicks += 1
      }
      r.stoppedGen = r.loopGen
      r.lastStop = {
        seq: ++r.seq,
        gen: r.loopGen,
        lastLoopRead,
        tickFailure: r.tickFailure,
        ownTick,
      }
      witness.deadlineLogs += 1
      return
    }
    case 'result_poll_failed':
    case 'terminal_result_fetch_failed':
    case 'task_reconcile_failed': {
      // A failed attachment send after the answer does not fail the delivery
      // (`attachmentFailuresAfterAnswer` counts the runs that reached it).
      if (r.answerShown) violation(r, `a delivery failed after the answer was shown: ${msg}`)
      let failure: TickFailure = { kind: 'read', terminalDuring: false }
      if (r.write?.source === 'read' && !r.readerDelivered) {
        // The delivery threw before the run was delivered: the run cleared the latch.
        failure = { kind: 'delivery', terminalDuring: r.latchTerminal }
        witness.failedDeliveries += 1
        if (r.write.ackRefused) cause(r, 'R78')
        if (r.write.transport) cause(r, 'R79')
        closeWrite(r)
      }
      if (msg === 'result_poll_failed' && r.tickFailure === undefined) r.tickFailure = failure
      return
    }
    case 'slack_answer_incomplete':
      // The Slack delivery ended the run after a piece or its error text was
      // written (L1, R74, R74b). The fake channel raises no permanent Slack
      // error code, so a run that ends with nothing written is not generated here.
      r.ended = true
      if (!r.answerShown && r.slackErrorConfirmed) cause(r, 'R74b')
      onReaderDelivered(r)
      return
    case 'terminal_status_failed':
      // `onTerminal`'s event text reached no write (Y5): the latch clears and
      // the run is not delivered (`src/main.ts:2450-2453`, `:2465-2468`).
      r.terminalStatusFailedLogs += 1
      if (r.write?.source === 'event') {
        witness.eventWritesFailed += 1
        r.write.failedSeq = ++r.seq
        if (r.write.status === 'failed') {
          if (r.stoppedGen === r.loopGen) r.failedUnwrittenSeq = ++r.seq
        } else {
          r.cancelledUnwritten = true
        }
      }
      closeWrite(r)
      return
    default:
      return
  }
}

/** The reader's `console.log` lines that follow `finalDelivered = true`. */
function onInfo(r: Real, line: unknown): void {
  if (typeof line !== 'string') return
  if (
    line.startsWith(`[Main] Final result delivered for task ${TASK_ID}`) ||
    line.startsWith(`[Main] Final error delivered for task ${TASK_ID}`)
  ) {
    onReaderDelivered(r)
  }
}

const track = (r: Real, call: Promise<unknown>) => {
  r.pendingCalls.push(
    call.then(
      () => undefined,
      (err: unknown) => {
        r.unexpectedRejections.push(err)
      }
    )
  )
}

function newReal(s: fc.Scheduler, channel: ChannelType, m: Model): Real {
  return {
    run: undefined as unknown as Run,
    m,
    s,
    channel,
    scheduled: true,
    statusMessageId: `${channel}-bot-1`,
    seq: 0,
    nextId: 0,
    stored: { kind: 'pending' },
    storedFinalSeq: undefined,
    readsThrow: false,
    fail: { edit: false, send: false, attachment: false, ackEdit: false, ackReply: false },
    stuck: { edit: false, post: false, upload: false },
    disconnected: false,
    readerDelivered: false,
    lastConfirmedWhere: undefined,
    pointerEdited: false,
    write: undefined,
    attemptOpen: false,
    attemptGroups: 0,
    terminalCalls: 0,
    terminalReadsToDeliver: 0,
    eventBranches: 0,
    owed: undefined,
    firstConfirmedSeq: undefined,
    slackErrorConfirmed: false,
    cancelledUnwritten: false,
    failedUnwrittenSeq: undefined,
    sawExpired: false,
    terminalStatusFailedLogs: 0,
    ackRefused: 0,
    reads: [],
    lastAnsweredRead: undefined,
    loopGen: 0,
    stoppedGen: -1,
    loopStarts: 0,
    loopReads: 0,
    advancedMs: 0,
    pendingSleeps: 0,
    lastStop: undefined,
    tickFailure: undefined,
    tickStartSeq: 0,
    latch: false,
    latchTerminal: false,
    answerShown: false,
    answerSeq: 0,
    answerOnStatus: false,
    answerPosted: false,
    ended: false,
    promptWritten: false,
    transportErrorSeq: undefined,
    restartRequestGen: undefined,
    decidedSeq: new Map(),
    sweptSeq: new Map(),
    accepted: [],
    restartDuty: [],
    tnfNoRestartSeq: undefined,
    lastDecision: undefined,
    ackEditCalls: 0,
    ackReplyCalls: 0,
    ackEditFails: 0,
    ackReplyFails: 0,
    causes: new Set(),
    violations: [],
    pendingCalls: [],
    unexpectedRejections: [],
    nextOutcome: 'accepts',
    suspendedIds: new Set(),
  }
}

async function setup(s: fc.Scheduler, channel: ChannelType, m: Model): Promise<Real> {
  const r = newReal(s, channel, m)
  // The run starts its poll loop while it starts, so the hooks report first.
  current = r
  r.run = await startRun(ChannelReader, { channelType: channel })
  const run = r.run
  const rpc = run.rpc as unknown as Record<string, unknown>

  rpc.getTaskResult = vi.fn(() => {
    run.host.reads += 1
    const owner = readOwner(r)
    const expired = !r.readsThrow && storedExpired(r)
    const value = hostAnswer(r)
    if (owner === 'loop') {
      // L3: the loop read before this one returned a terminal result with the
      // latch clear, so its tick had to attempt a terminal write before this read.
      if (r.owed)
        violation(
          r,
          `L3: loop read ${r.owed.seq} returned a terminal result and no write was attempted`
        )
      r.owed = undefined
    }
    if (expired && owner !== 'handler') r.sawExpired = true
    const record: ReadRecord = {
      seq: ++r.seq,
      owner,
      gen: owner === 'loop' ? r.loopGen : -1,
      answer:
        value instanceof Error
          ? 'throws'
          : value.status === 'pending'
            ? 'pending'
            : value.status === 'waiting_approval'
              ? 'waiting'
              : 'final',
      expired,
      released: false,
      sharedByTerminal: false,
      duringEventWrite: undefined,
    }
    r.reads.push(record)
    if (owner === 'loop') {
      witness.loopReads += 1
      r.loopReads += 1
      // S-c, L1b: a stopped loop reads nothing until a restart request starts a new one.
      if (r.stoppedGen === r.loopGen) violation(r, 'S-c: a loop read after its deadline log')
    } else if (owner === 'handler') {
      witness.handlerReads += 1
    } else {
      witness.terminalReads += 1
    }
    return boundary(r, () => {
      record.released = true
      r.lastAnsweredRead = record
      if (value instanceof Error) throw value
      if (record.answer === 'final' && owner !== 'handler') {
        r.terminalReadsToDeliver += 1
        if (r.write?.source === 'event') {
          // R80, Y5: `deliverFinalResult` returns at its latch check; no attempt.
          witness.readsDuringEventWrite += 1
          record.duringEventWrite = r.write
        } else if (!modelDelivered(r) && !r.readerDelivered && !r.write) {
          // The run sets the latch synchronously after a terminal result it delivers.
          openWrite(r, { source: 'read', ackRefused: false, transport: false })
          if (owner === 'loop') {
            witness.owedAttempts += 1
            r.owed = { seq: record.seq, callsAtRead: r.terminalCalls }
          }
        }
      }
      return value
    })
  })

  // The entry write: deliverApprovalPrompt writes it synchronously and queues
  // the prompt edit right after, so this is the queue-time hook (S-d).
  const entries = run.reader.pendingApprovals
  const setEntry = entries.set.bind(entries)
  entries.set = (key, value) => {
    if (value.taskId !== TASK_ID) return setEntry(key, value)
    witness.entryWrites += 1
    r.promptWritten = true
    if (r.answerShown || r.ended || r.readerDelivered) {
      violation(r, `S-a: prompt for ${value.requestId} queued after the answer`)
    } else if (r.cancelledUnwritten) {
      // R75c (G1R4-01): a prompt after a `cancelled` text that reached no write.
      cause(r, 'R75c')
    }
    if (r.latch) violation(r, `S-d: prompt for ${value.requestId} queued under the latch`)
    const read = r.lastAnsweredRead
    const decided = r.decidedSeq.get(value.requestId)
    const swept = r.sweptSeq.get(value.requestId)
    if (decided !== undefined) {
      // S8 (e): a decided prompt re-shown with a new token.
      if (read && read.seq < decided && read.owner === 'handler') cause(r, 'R51')
      else if (read && read.seq < decided) cause(r, 'R6')
      else violation(r, `S8 (e): ${value.requestId} re-shown after its decision`)
    } else if (swept !== undefined) {
      if (read && read.seq < swept) cause(r, 'R63')
      else violation(r, `S8 (e): ${value.requestId} re-shown after the sweep`)
    }
    return setEntry(key, value)
  }

  const decision = (command: string, requestId: string | undefined, outcome: Outcome) =>
    boundary(r, () => {
      if (outcome === 'refuses') return { success: false, error: 'approval refused' }
      const seq = ++r.seq
      witness.acceptedDecisions += 1
      r.accepted.push({ seq, command })
      r.lastDecision = command
      // Y1 (`src/main.ts:2100-2102`): the acknowledgement edit is refused when the decision's
      // answer is handled under the latch or after the run was delivered.
      if (r.latch || r.answerShown || r.ended) {
        r.ackRefused += 1
        witness.refusedAcknowledgements += 1
        if (r.write?.source === 'read' && !modelDelivered(r)) r.write.ackRefused = true
      }
      if (requestId !== undefined) r.decidedSeq.set(requestId, seq)
      // M2 moves the deadline of a running loop.
      r.m.deadline = Date.now() + DEADLINE
      if (command === '/deny') {
        if (r.stoppedGen === r.loopGen) cause(r, 'R5d')
      } else {
        r.restartDuty.push({ seq, what: 'approve' })
      }
      if (r.stored.kind === 'waiting' && r.stored.requestId === requestId) {
        r.stored = { kind: 'pending' }
      }
      return { success: true }
    })
  run.rpc.sendApproval.mockImplementation((...args: unknown[]) =>
    decision(args[2] ? '/approve always' : '/approve', runEntry(r)?.requestId, r.nextOutcome)
  )
  run.rpc.sendDenial.mockImplementation(() =>
    decision('/deny', runEntry(r)?.requestId, r.nextOutcome)
  )

  const adapter = run.fake.adapter as unknown as Record<string, unknown>
  const edit = adapter.editMessage as (...args: unknown[]) => Promise<void>
  adapter.editMessage = vi.fn((...args: unknown[]) => {
    const [, messageId, content, options] = args as [
      string,
      string,
      string,
      { runId?: string } | undefined,
    ]
    const isStatus = messageId === r.statusMessageId
    const isAck = ACK_TEXTS.includes(content)
    const terminal = isStatus && isFinalText(r, content)
    // The real adapters throw on a disconnected client before any provider call
    // (`channels/slack.ts:778`, `channels/telegram.ts:617` with `runId`,
    // `channels/teams.ts:195-198`).
    const disconnectedError = r.disconnected ? disconnectedEditError(r, options) : undefined
    if (isStatus) {
      // S-f: every status edit belongs to this run's task.
      if (options?.runId !== TASK_ID) violation(r, `S-f: status edit for ${options?.runId}`)
      if (r.m.confirmedWrites > 0) checkEditAfterTerminal(r, content)
      if (isAck) r.ackEditCalls += 1
      if ((content.includes(SYNCING) || content === STILL) && r.stoppedGen !== r.loopGen) {
        r.restartRequestGen = r.loopGen
      }
      if (terminal) noteTerminalCall(r, content)
    }
    if (r.disconnected) witness.disconnectedCalls += 1
    return boundary(r, async () => {
      let error: Error | undefined = disconnectedError
      if (!error && isStatus && r.stuck.edit) error = new Error('edit rejected by the provider')
      if (!error && isStatus && isAck && r.fail.ackEdit) {
        r.fail.ackEdit = false
        error = new Error('edit rejected by the provider')
      } else if (!error && isStatus && !isAck && r.fail.edit) {
        r.fail.edit = false
        error = new Error('edit rejected by the provider')
      }
      if (error && isAck) r.ackEditFails += 1
      if (error) r.run.fake.failNextEdit(error)
      await edit(...args)
      if (terminal) markConfirmed(r, content, 'status')
    })
  })
  const send = adapter.sendMessage as (...args: unknown[]) => Promise<string>
  adapter.sendMessage = vi.fn((...args: unknown[]) => {
    const content = String(args[1])
    const attachments = args[3]
    const options = args[4] as { runId?: string } | undefined
    const isAttachment = Array.isArray(attachments) && attachments.length > 0
    const isAck = ACK_TEXTS.includes(content)
    const terminal = !isAttachment && isFinalText(r, content)
    const disconnected = r.disconnected
    if (isAck) r.ackReplyCalls += 1
    if (terminal) noteTerminalCall(r, content)
    if (disconnected) witness.disconnectedCalls += 1
    return boundary(r, async () => {
      if (disconnected) {
        // Slack and Telegram throw only for a run-scoped send (`runId`) and
        // otherwise return no id without sending (`channels/slack.ts:600-604`,
        // `channels/telegram.ts:589-592`); Teams has no credentials left.
        if (isAck) r.ackReplyFails += 1
        if (r.channel === 'teams') throw new Error('teams_credentials_missing')
        if (options?.runId) throw new Error(`${r.channel}_not_connected`)
        return undefined
      }
      if (isAttachment && (r.fail.attachment || r.stuck.upload)) {
        r.fail.attachment = false
        if (r.answerShown) witness.attachmentFailuresAfterAnswer += 1
        throw new Error('attachment send rejected')
      }
      if (isAck && (r.fail.ackReply || r.stuck.post)) {
        r.fail.ackReply = false
        r.ackReplyFails += 1
        throw new Error('reply rejected')
      }
      if (!isAttachment && !isAck && (r.fail.send || r.stuck.post)) {
        r.fail.send = false
        throw new Error('post rejected')
      }
      const id = await send(...args)
      if (terminal) markConfirmed(r, content, 'post')
      return id
    })
  })
  return r
}

type Outcome = 'accepts' | 'refuses'

/** Mirrors the observations into the reference model. */
function syncModel(r: Real): void {
  const m = r.m
  m.delivered = r.answerShown || r.ended
  m.latch = r.latch
  m.loopRunning = r.stoppedGen !== r.loopGen
  const entry = runEntry(r)
  m.entryAge = entry ? Date.now() - entry.createdAt.getTime() : undefined
  const stored = r.stored
  m.storedAge =
    stored.kind === 'completed' || stored.kind === 'error'
      ? Date.now() - stored.storedAt
      : undefined
}

function checkAtRest(r: Real): void {
  syncModel(r)
  const m = r.m
  expect(r.unexpectedRejections).toEqual([])
  expect(r.violations.join('\n')).toBe('')
  // K1: one loop at a time, and at most one loop read per 2 s per loop.
  expect(r.pendingSleeps).toBeLessThanOrEqual(1)
  expect(r.loopReads).toBeLessThanOrEqual(Math.floor(r.advancedMs / POLL_SLEEP_MS) + r.loopStarts)
  // S-b: the sweep follows each time advance, so no entry is older than 10 minutes.
  if (m.entryAge !== undefined) expect(m.entryAge).toBeLessThanOrEqual(ENTRY_TTL)
  // S-a: after the answer (or the run's end) the run's entry is absent.
  if (m.delivered) expect(runEntry(r)).toBeUndefined()
  // S-g: the reader marks the run delivered only after a confirmed terminal write.
  // The exception, a Slack answer refused with a permanent error code, is pinned in slackDelivery.test.ts.
  if (r.readerDelivered) {
    expect(m.confirmedWrites, 'S-g: delivered with no confirmed terminal write').toBeGreaterThan(0)
  }
  // L1: a confirmed terminal write ends the run with `finalDelivered`.
  if (m.confirmedWrites > 0) {
    expect(r.readerDelivered, 'L1: a confirmed terminal write did not end the run').toBe(true)
  }
  // L3: a loop read that returned a terminal result with the latch clear led to an attempt.
  expect(r.owed, 'L3: no terminal write attempted after a terminal read').toBeUndefined()
  // K3: delivery attempts are bounded by the terminal reads plus the event texts.
  expect(r.attemptGroups, 'K3').toBeLessThanOrEqual(r.terminalReadsToDeliver + r.eventBranches)
  // L2: each accepted decision makes one reply attempt, and one acknowledgement
  // edit attempt unless Y1 refused it (R45, R78, R88); when the edit fails or is
  // refused and the reply fails, nothing of it is visible (R62).
  expect(r.ackEditCalls, 'L2: acknowledgement edits (Y1 refuses them under the latch)').toBe(
    r.accepted.length - r.ackRefused
  )
  expect(r.ackReplyCalls, 'L2: acknowledgement replies').toBe(r.accepted.length)
  if (r.ackReplyFails > 0 && (r.ackEditFails > 0 || r.ackRefused > 0)) cause(r, 'R62')
}

async function atRest(r: Real): Promise<void> {
  await settle()
  if (r.s.count() === 0) checkAtRest(r)
}

/**
 * S8 (a): a stored answer that is not delivered when the run is quiet is
 * allowed only on R5d, R43, R44, R49, R52, R64, R66, R76, R85 and R89. The
 * cause is taken from the last loop's stop and the events around it. S8 (g):
 * a `cancelled` or `timeout` text that reached no write is counted first as
 * R75c, with or without a stored answer.
 */
function checkUndelivered(r: Real): void {
  // S8 (g): a `cancelled` or `timeout` text that reached no write is never shown (R75c).
  if (r.cancelledUnwritten && !r.answerShown && !r.ended) cause(r, 'R75c')
  if (!r.m.storedFinal || r.answerShown || r.ended) return
  const stop = r.lastStop
  if (!stop || stop.gen !== r.loopGen) {
    violation(r, 'S8 (a): a stored answer left undelivered with no loop stop')
    return
  }
  // L1b: an event that must deliver or start a loop came after the last stop.
  const late = r.restartDuty.find(d => d.seq > stop.seq)
  if (late) {
    violation(r, `S8 (a): ${late.what} after the last loop stop did not deliver or restart`)
    return
  }
  // R76: the Host stopped returning the result before a write was confirmed.
  if (r.sawExpired) {
    cause(r, 'R76')
    return
  }
  // R85: a `failed` text reached no write after the loop stopped; nothing retries it.
  if (r.failedUnwrittenSeq !== undefined && r.failedUnwrittenSeq > stop.seq) {
    cause(r, 'R85')
    return
  }
  const storedSeq = r.storedFinalSeq ?? 0
  const lastRead = stop.lastLoopRead
  if (lastRead && storedSeq < lastRead.seq) {
    // The answer was readable when the stopping tick read: that tick failed.
    if (stop.tickFailure?.kind === 'read' || lastRead.answer === 'throws') cause(r, 'R66')
    else if (stop.tickFailure?.kind === 'delivery') {
      cause(r, stop.tickFailure.terminalDuring ? 'R49' : 'R66')
    } else if (
      stop.ownTick &&
      stop.tickFailure === undefined &&
      lastRead.owner === 'loop' &&
      lastRead.duringEventWrite?.failedSeq !== undefined &&
      lastRead.duringEventWrite.failedSeq > stop.seq
    ) {
      // R89 (E37): R80 in the tick that crossed the deadline. The read resolved
      // with the stored answer while an event text was written, the tick
      // returned at the deadline (`main.ts:2367-2373`), then that event write
      // failed (`:2450-2453`, `:2465-2468`) and cleared the latch; nothing retries.
      cause(r, 'R89')
    } else {
      violation(r, 'S8 (a): the stopping tick read a stored answer and did not deliver it')
    }
    return
  }
  // The answer became readable after the last loop read was issued.
  if (lastRead?.sharedByTerminal && lastRead.answer === 'pending') cause(r, 'R44')
  else if (r.restartRequestGen === stop.gen) cause(r, 'R43')
  else if (r.tnfNoRestartSeq !== undefined && r.tnfNoRestartSeq > stop.seq) cause(r, 'R52')
  else if (r.causes.has('R5d')) cause(r, 'R5d')
  else cause(r, 'R64')
}

type Cmd = fc.AsyncCommand<Model, Real>

function freshId(r: Real): string {
  r.nextId += 1
  return `req-model-${r.nextId}`
}

function sweep(r: Real): void {
  const now = Date.now()
  for (const entry of r.run.reader.pendingApprovals.values()) {
    if (entry.taskId === TASK_ID && now - entry.createdAt.getTime() > ENTRY_TTL) {
      r.sweptSeq.set(entry.requestId, ++r.seq)
      witness.sweptEntries += 1
    }
  }
  r.run.sweep()
}

type ProgressKind = 'tool_start' | 'tool_complete' | 'heartbeat'
class Progress implements Cmd {
  constructor(readonly kind: ProgressKind) {}
  check = (m: Readonly<Model>) => m.streamOpen
  async run(m: Model, r: Real) {
    if (r.answerShown && !r.run.stream.closed) witness.progressAfterAnswerOpen += 1
    if (!runEntry(r) && !r.latch && !r.answerShown) m.deadline = Date.now() + DEADLINE
    if (this.kind === 'heartbeat') r.run.stream.emitActivity()
    else r.run.stream.emitProgress([PROGRESS_STEP])
    await atRest(r)
  }
  toString = () => `Progress(${this.kind})`
}

class Suspended implements Cmd {
  check = (m: Readonly<Model>) => m.streamOpen && !m.storedFinal
  async run(_m: Model, r: Real) {
    // The event names the pause the Host stored, when a loop read may already
    // have seen it; otherwise the Host stores a new pause as it suspends.
    const stored = r.stored
    let requestId: string
    if (stored.kind === 'waiting' && !r.suspendedIds.has(stored.requestId)) {
      requestId = stored.requestId
    } else {
      requestId = freshId(r)
      setStored(r, { kind: 'waiting', requestId, storedAt: Date.now() })
    }
    r.suspendedIds.add(requestId)
    track(r, r.run.stream.emitSuspended(suspendedEvent(requestId)))
    await atRest(r)
  }
  toString = () => 'Suspended'
}

type TerminalStatus = 'completed' | 'failed' | 'cancelled' | 'timeout'
type HostAfter = 'keep' | 'completed' | 'completedAttachment' | 'error'
class Terminal implements Cmd {
  constructor(
    readonly status: TerminalStatus,
    readonly hostAfter: HostAfter
  ) {}
  check = (m: Readonly<Model>) => m.streamOpen
  async run(m: Model, r: Real) {
    if (this.hostAfter !== 'keep') storeFinal(r, this.hostAfter)
    // The Host stores a failed task's error result before it emits the event
    // (C2 Host row; `mcp-host/src/agent/stateMachine.ts:1756-1762`).
    else if (this.status === 'failed') storeFinal(r, 'error')
    m.streamOpen = false
    const readsBefore = r.reads.length
    const latched = r.latch
    if (latched) r.latchTerminal = true
    const stream = r.run.stream
    const wasClosed = stream.closed
    const closesBefore = stream.close.mock.calls.length
    const call =
      this.status === 'failed'
        ? stream.emitTerminal({
            taskId: TASK_ID,
            status: 'failed',
            error: {
              code: 'model_failure',
              message: TERMINAL_ERROR,
              retryable: true,
              provider: 'model',
            },
          })
        : r.run.terminal(this.status)
    // `onTerminal` returns at `src/main.ts:2434-2438` (closing the stream before any await) when
    // the run is delivered or under the latch; otherwise an event status takes
    // the event-text branch, which sets the latch synchronously (Y5).
    const tookBranch = !wasClosed && stream.close.mock.calls.length === closesBefore
    if (this.status !== 'completed' && tookBranch) {
      if (r.write) violation(r, `S-h: an event text started during the ${r.write.source} write`)
      witness.eventWrites += 1
      r.eventBranches += 1
      openWrite(r, { source: 'event', status: this.status, ackRefused: false, transport: false })
      const failedBefore = r.terminalStatusFailedLogs
      track(
        r,
        call.then(() => {
          // The handler ended: without `terminal_status_failed` the reader set
          // `finalDelivered` (at the base before the edit, with Y5 after it).
          if (r.terminalStatusFailedLogs === failedBefore) onReaderDelivered(r)
        })
      )
    }
    if (this.status === 'completed' && !latched && !r.answerShown && !r.ended) {
      r.restartDuty.push({ seq: ++r.seq, what: 'a completed terminal' })
      if (r.reads.length === readsBefore) {
        const inFlight = r.reads.find(read => !read.released && read.owner === 'loop')
        if (inFlight) inFlight.sharedByTerminal = true
      }
    }
    track(r, call)
    await atRest(r)
  }
  toString = () => `Terminal(${this.status}, ${this.hostAfter})`
}

function storeFinal(r: Real, kind: Exclude<HostAfter, 'keep'>): void {
  const storedAt = Date.now()
  if (kind === 'error') setStored(r, { kind: 'error', storedAt })
  else setStored(r, { kind: 'completed', attachment: kind === 'completedAttachment', storedAt })
}

class StreamError implements Cmd {
  constructor(readonly kind: 'transport' | 'task_not_found_or_expired') {}
  check = (m: Readonly<Model>) => m.streamOpen
  async run(m: Model, r: Real) {
    m.streamOpen = false
    const stream = r.run.stream
    if (this.kind === 'transport') {
      if (!stream.closed) {
        r.transportErrorSeq = ++r.seq
        // Y1 refuses "Lost connection" under the latch or after the run was
        // delivered (R46, R65); S-a fails any such edit after a terminal text.
        if (r.latch || modelDelivered(r) || r.readerDelivered) {
          witness.transportErrorsAfterLatch += 1
        }
        if (r.write?.source === 'read' && !modelDelivered(r)) r.write.transport = true
      }
      track(r, stream.emitError('Progress stream error'))
      await atRest(r)
      return
    }
    const open = !stream.closed
    const closesBefore = stream.close.mock.calls.length
    const stillBefore = r.run.fake.edits.filter(e => e.content === STILL).length
    const seq = ++r.seq
    if (open && !r.answerShown && !r.ended) {
      r.restartDuty.push({ seq, what: 'task_not_found_or_expired' })
    }
    const call = stream.emitError('task_not_found_or_expired').then(() => {
      if (!open || r.answerShown || r.ended) return
      const closed = stream.close.mock.calls.length > closesBefore
      const still = r.run.fake.edits.filter(e => e.content === STILL).length > stillBefore
      if (closed || still) return
      // S8 (f): no restart is allowed only after the prompt flag was set (R52).
      if (!r.promptWritten) {
        violation(r, 'S8 (f): task_not_found_or_expired without a restart before any prompt')
        return
      }
      cause(r, 'R52')
      r.tnfNoRestartSeq = ++r.seq
      const duty = r.restartDuty.findIndex(d => d.seq === seq)
      if (duty >= 0) r.restartDuty.splice(duty, 1)
    })
    track(r, call)
    await atRest(r)
  }
  toString = () => `StreamError(${this.kind})`
}

type DecisionCommand = '/approve' | '/approve always' | '/deny'
class Decide implements Cmd {
  constructor(
    readonly command: DecisionCommand,
    readonly outcome: Outcome
  ) {}
  check = () => true
  async run(_m: Model, r: Real) {
    r.nextOutcome = this.outcome
    track(r, r.run.decide(this.command))
    await atRest(r)
  }
  toString = () => `Decide(${this.command}, ${this.outcome})`
}

class Sweep implements Cmd {
  check = () => true
  async run(_m: Model, r: Real) {
    sweep(r)
    await atRest(r)
  }
  toString = () => 'Sweep'
}

type AdvanceKind = '2s' | '10min' | '30min' | 'beforeDeadline'
class Advance implements Cmd {
  constructor(readonly kind: AdvanceKind) {}
  check = () => true
  async run(m: Model, r: Real) {
    const ms =
      this.kind === '2s'
        ? 2 * SECOND
        : this.kind === '10min'
          ? 10 * MIN
          : this.kind === '30min'
            ? 30 * MIN
            : Math.max(SECOND, m.deadline - Date.now() - SECOND)
    r.advancedMs += ms
    await vi.advanceTimersByTimeAsync(ms)
    // The reader's poll cycle sweeps after each pass (W2-05).
    sweep(r)
    await atRest(r)
  }
  toString = () => `Advance(${this.kind})`
}

type HostKind = 'pending' | 'waiting' | 'completed' | 'completedAttachment' | 'error'
class HostStores implements Cmd {
  constructor(readonly kind: HostKind) {}
  check = (m: Readonly<Model>) => !m.storedFinal
  async run(_m: Model, r: Real) {
    if (this.kind === 'pending') setStored(r, { kind: 'pending' })
    else if (this.kind === 'waiting') {
      setStored(r, { kind: 'waiting', requestId: freshId(r), storedAt: Date.now() })
    } else storeFinal(r, this.kind)
  }
  toString = () => `HostStores(${this.kind})`
}

class HostReads implements Cmd {
  constructor(readonly fail: boolean) {}
  check = () => true
  async run(_m: Model, r: Real) {
    r.readsThrow = this.fail
  }
  toString = () => `HostReads(${this.fail ? 'throw' : 'ok'})`
}

type FailKind = 'edit' | 'send' | 'attachment' | 'ackBoth'
class FailNext implements Cmd {
  constructor(readonly kind: FailKind) {}
  check = () => true
  async run(_m: Model, r: Real) {
    if (this.kind === 'ackBoth') {
      r.fail.ackEdit = true
      r.fail.ackReply = true
    } else r.fail[this.kind] = true
  }
  toString = () => `FailNext(${this.kind})`
}

type SwitchKind = 'edit' | 'post' | 'upload'
/** Every channel call of a kind fails while the switch is on, across ticks (R72, R73, R76). */
class FailSwitch implements Cmd {
  constructor(
    readonly kind: SwitchKind,
    readonly on: boolean
  ) {}
  check = () => true
  async run(_m: Model, r: Real) {
    r.stuck[this.kind] = this.on
  }
  toString = () => `FailSwitch(${this.kind}, ${this.on ? 'on' : 'off'})`
}

/** The run's adapter is disconnected (`restart()` or shutdown); the closure keeps it (R71, R77). */
class Disconnect implements Cmd {
  check = () => true
  async run(_m: Model, r: Real) {
    r.disconnected = true
    await r.run.fake.adapter.disconnect()
  }
  toString = () => 'Disconnect'
}

class Release implements Cmd {
  check = () => true
  async run(_m: Model, r: Real) {
    if (r.s.count() > 0) await r.s.waitNext(1)
    await atRest(r)
  }
  toString = () => 'Release'
}

class Drain implements Cmd {
  check = () => true
  async run(_m: Model, r: Real) {
    await drain(r)
    checkAtRest(r)
  }
  toString = () => 'Drain'
}

/**
 * Prefixes that reach orderings random draws rarely reach; the random tail
 * follows each one.
 */
const PREFIXES: Record<string, () => Cmd[]> = {
  none: () => [],
  // R50 (X27): onTerminal delivers the answer; its attachment send then throws.
  terminalAttachmentFails: () => [
    new FailNext('attachment'),
    new Terminal('completed', 'completedAttachment'),
    new Drain(),
  ],
  // R42 (X15): the loop delivers; progress arrives while the attachment send,
  // which then throws, is in flight (the stream closes after it).
  loopAttachmentFails: () => [
    new FailNext('attachment'),
    new HostStores('completedAttachment'),
    new Advance('2s'),
    new Release(),
    new Release(),
    new Progress('tool_complete'),
    new Drain(),
  ],
  // R5b: the loop stops at its deadline with the prompt shown; an approve restarts it.
  approveAfterStop: () => [
    new Advance('beforeDeadline'),
    new Drain(),
    new Suspended(),
    new Drain(),
    new Advance('2s'),
    new Drain(),
    new Decide('/approve', 'accepts'),
    new Drain(),
  ],
  // R44: a completed terminal shares the read of the tick that crosses the deadline.
  sharedDeadlineRead: () => [
    new Advance('beforeDeadline'),
    new Drain(),
    new Advance('2s'),
    new Terminal('completed', 'keep'),
    new Drain(),
    new HostStores('completed'),
  ],
  // R66: the read of the tick that crosses the deadline throws.
  failedDeadlineRead: () => [
    new Advance('beforeDeadline'),
    new Drain(),
    new HostReads(true),
    new HostStores('completed'),
    new Advance('2s'),
    new Drain(),
    new HostReads(false),
  ],
  // R53 (X16), R45: a decision held across the loop's delivery, then progress.
  decisionAcrossDelivery: () => [
    new Suspended(),
    new Drain(),
    new FailNext('attachment'),
    new HostStores('completedAttachment'),
    new Decide('/approve', 'accepts'),
    new Advance('2s'),
    new Release(),
    new Release(),
    new Progress('tool_complete'),
    new Drain(),
  ],
  // R46: a transport error while the loop's delivery is in flight.
  errorDuringDelivery: () => [
    new HostStores('completed'),
    new Advance('2s'),
    new Release(),
    new StreamError('transport'),
    new Drain(),
  ],
  // R49: a terminal during the delivery, which throws in the tick that crosses the deadline.
  terminalDuringFailedDelivery: () => [
    new Advance('beforeDeadline'),
    new Drain(),
    new HostStores('completed'),
    new FailNext('edit'),
    new FailNext('send'),
    new Advance('2s'),
    new Release(),
    new Terminal('cancelled', 'keep'),
    new Drain(),
  ],
  // R43: a completed terminal whose own read answers pending near the deadline.
  restartWhileRunning: () => [
    new Advance('beforeDeadline'),
    new Drain(),
    new Terminal('completed', 'keep'),
    new Drain(),
    new Advance('2s'),
    new Drain(),
    new HostStores('completed'),
  ],
  // R5d: a denial after the loop stopped at its deadline.
  denyAfterStop: () => [
    new Advance('beforeDeadline'),
    new Drain(),
    new Suspended(),
    new Drain(),
    new Advance('2s'),
    new Drain(),
    new Decide('/deny', 'accepts'),
    new Drain(),
    new HostStores('completed'),
  ],
  // R51: a decision lands while onSuspended's read is in flight, after a loop
  // read already showed the prompt for the same request.
  decisionDuringSuspendedRead: () => [
    new HostStores('waiting'),
    new Advance('2s'),
    new Drain(),
    new Suspended(),
    new Decide('/approve', 'accepts'),
    new Drain(),
  ],
  // R63: a loop read that answers waiting is in flight across the sweep.
  readAcrossSweep: () => [
    new Suspended(),
    new Drain(),
    new Advance('10min'),
    new Advance('2s'),
    new Drain(),
  ],
  // R62: the acknowledgement edit and its reply both fail.
  acknowledgementFails: () => [
    new Suspended(),
    new Drain(),
    new FailNext('ackBoth'),
    new Decide('/approve', 'accepts'),
    new Drain(),
  ],
  // R61: the final edit rejects and the fallback post succeeds.
  finalEditFails: () => [
    new FailNext('edit'),
    new HostStores('completed'),
    new Advance('2s'),
    new Drain(),
  ],
  // R6: a loop read answers waiting for a request decided while it was in flight.
  decisionDuringRead: () => [
    new Suspended(),
    new Drain(),
    new Advance('2s'),
    new Decide('/approve', 'accepts'),
    new Drain(),
  ],
  // R71 (Y2): the run's adapter is disconnected when the answer is read.
  disconnected: () => [
    new Disconnect(),
    new HostStores('completed'),
    new Advance('2s'),
    new Drain(),
    new Advance('2s'),
    new Drain(),
  ],
  // R72, R73 (Y3, Y4): every edit and post of a delivery fails; the next poll retries.
  deliveryUnwritable: () => [
    new FailSwitch('edit', true),
    new FailSwitch('post', true),
    new HostStores('error'),
    new Advance('2s'),
    new Drain(),
    new FailSwitch('edit', false),
    new FailSwitch('post', false),
    new Advance('2s'),
    new Drain(),
  ],
  // R74b: the answer's edit and post fail; the Slack error text is written.
  slackErrorTextOnly: () => [
    new FailNext('edit'),
    new FailNext('send'),
    new HostStores('completed'),
    new Advance('2s'),
    new Drain(),
  ],
  // R75a (Y5): a failed event text reaches no write; the loop reads the stored error.
  failedEventUnwritten: () => [
    new FailNext('edit'),
    new FailNext('send'),
    new Terminal('failed', 'keep'),
    new Drain(),
    new Advance('2s'),
    new Drain(),
  ],
  // R75b, R84: a cancelled text whose edit fails is posted.
  cancelledEventPosted: () => [
    new FailNext('edit'),
    new Terminal('cancelled', 'keep'),
    new Drain(),
  ],
  // R75c (G1R4-01): a cancelled text reaches no write; a prompt and a decision follow.
  cancelledEventUnwritten: () => [
    new FailSwitch('edit', true),
    new FailSwitch('post', true),
    new Suspended(),
    new Terminal('cancelled', 'keep'),
    new Drain(),
    new FailSwitch('edit', false),
    new FailSwitch('post', false),
    new Decide('/approve', 'accepts'),
    new Drain(),
  ],
  // R76: the channel rejects every write for longer than the Host keeps the result.
  unwritableTenMinutes: () => [
    new FailSwitch('edit', true),
    new FailSwitch('post', true),
    new HostStores('completed'),
    new Advance('2s'),
    new Drain(),
    new Advance('10min'),
    new Drain(),
    new Advance('2s'),
    new Drain(),
    new FailSwitch('edit', false),
    new FailSwitch('post', false),
  ],
  // R78: a decision answered while a delivery is in flight; that delivery throws.
  decisionDuringFailingDelivery: () => [
    new Suspended(),
    new Drain(),
    new FailNext('edit'),
    new FailNext('send'),
    new HostStores('completed'),
    new Advance('2s'),
    new Release(),
    new Decide('/approve', 'accepts'),
    new Drain(),
  ],
  // R79: a transport error while a delivery is in flight; that delivery throws.
  transportDuringFailingDelivery: () => [
    new FailNext('edit'),
    new FailNext('send'),
    new HostStores('completed'),
    new Advance('2s'),
    new Release(),
    new StreamError('transport'),
    new Drain(),
  ],
  // R80 (Y5): a loop read returns the stored error while the failed text is written.
  readDuringEventWrite: () => [new Terminal('failed', 'keep'), new Advance('2s'), new Drain()],
  // R85: a failed text reaches no write after the loop stopped at its deadline.
  failedAfterStop: () => [
    new Advance('beforeDeadline'),
    new Drain(),
    new Advance('2s'),
    new Drain(),
    new FailNext('edit'),
    new FailNext('send'),
    new Terminal('failed', 'keep'),
    new Drain(),
  ],
  // R88: a decision answered while a cancelled text is written.
  decisionDuringEventWrite: () => [
    new Suspended(),
    new Drain(),
    new Terminal('cancelled', 'keep'),
    new Decide('/approve', 'accepts'),
    new Drain(),
  ],
}

function commands() {
  return fc.commands<Model, Real, false>(
    [
      fc
        .constantFrom<ProgressKind>('tool_start', 'tool_complete', 'heartbeat')
        .map(kind => new Progress(kind)),
      fc.constant(new Suspended()),
      fc
        .tuple(
          fc.constantFrom<TerminalStatus>('completed', 'failed', 'cancelled', 'timeout'),
          fc.constantFrom<HostAfter>('keep', 'completed', 'completedAttachment', 'error')
        )
        .map(([status, after]) => new Terminal(status, after)),
      fc
        .constantFrom<StreamError['kind']>('transport', 'task_not_found_or_expired')
        .map(kind => new StreamError(kind)),
      fc
        .tuple(
          fc.constantFrom<DecisionCommand>('/approve', '/approve always', '/deny'),
          fc.constantFrom<Outcome>('accepts', 'accepts', 'refuses')
        )
        .map(([command, outcome]) => new Decide(command, outcome)),
      fc.constant(new Sweep()),
      fc
        .constantFrom<AdvanceKind>('2s', '2s', '10min', '30min', 'beforeDeadline')
        .map(kind => new Advance(kind)),
      fc
        .constantFrom<HostKind>('pending', 'waiting', 'completed', 'completedAttachment', 'error')
        .map(kind => new HostStores(kind)),
      fc.boolean().map(fail => new HostReads(fail)),
      fc
        .constantFrom<FailKind>('edit', 'send', 'attachment', 'ackBoth')
        .map(kind => new FailNext(kind)),
      fc
        .tuple(fc.constantFrom<SwitchKind>('edit', 'post', 'upload'), fc.boolean())
        .map(([kind, on]) => new FailSwitch(kind, on)),
      fc.constant(new Release()),
      // A disconnect ends every later delivery of the run, so it is drawn rarely.
      fc.integer({ min: 0, max: 9 }).map((n): Cmd => (n === 0 ? new Disconnect() : new Release())),
      fc.constant(new Drain()),
    ],
    { maxCommands: 30 }
  )
}

function newModel(): Model {
  return {
    streamOpen: true,
    storedFinal: false,
    delivered: false,
    latch: false,
    loopRunning: true,
    deadline: Date.now() + DEADLINE,
    entryAge: undefined,
    confirmedWrites: 0,
    storedAge: undefined,
  }
}

describe('progress run model', () => {
  let realSetTimeout: typeof setTimeout

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    for (const key of Object.keys(witness) as Array<keyof typeof witness>) witness[key] = 0
    const forward = (...args: unknown[]) => {
      if (current) onLog(current, args[0])
    }
    vi.spyOn(console, 'error').mockImplementation(forward)
    vi.spyOn(console, 'warn').mockImplementation(forward)
    // The reader's "Final result/error delivered" lines are the reader-delivered witness.
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      if (current) onInfo(current, args[0])
    })
    // Observes the poll loop's sleeps: `src/main.ts` sets no other timer of
    // this length. A sleep created inside `startResultPollingFallback` is the
    // first tick of a new loop.
    realSetTimeout = globalThis.setTimeout
    const fakeSetTimeout = realSetTimeout
    globalThis.setTimeout = ((fn: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
      const owner = current
      if (ms !== POLL_SLEEP_MS || !owner) return fakeSetTimeout(fn, ms, ...rest)
      const stack = stackOf()
      if (stack.includes('startResultPollingFallback')) {
        if (stack.includes('handleApprovalCommand') && owner.lastDecision === '/deny') {
          violation(owner, 'S-c: a denial started a loop')
        }
        if (owner.stoppedGen === owner.loopGen) witness.restartsAfterStop += 1
        owner.loopGen += 1
        owner.loopStarts += 1
        owner.m.deadline = Date.now() + DEADLINE
        // A new loop discharges the restart duties made before it.
        owner.restartDuty = []
      }
      owner.pendingSleeps += 1
      return fakeSetTimeout(() => {
        owner.pendingSleeps -= 1
        // A tick starts: its failure and the read it awaits are its own.
        owner.tickFailure = undefined
        owner.tickStartSeq = ++owner.seq
        fn(...rest)
      }, ms)
    }) as typeof setTimeout
  })

  afterEach(() => {
    globalThis.setTimeout = realSetTimeout
    current = undefined
    streams.length = 0
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  afterAll(() => {
    const reached = CAUSES.filter(c => causeCounts[c] > 0)
    const notReached = CAUSES.filter(c => causeCounts[c] === 0)
    process.stdout.write(
      `S8 cause counts over the seeds: ${JSON.stringify(causeCounts)}\n` +
        `S8 causes reached: ${reached.join(', ') || 'none'}\n` +
        `S8 causes not reached: ${notReached.join(', ') || 'none'}\n` +
        `Loop stops whose tick joined an in-flight delivery: ${joinedStoppingTicks}\n`
    )
  })

  it.each(SEEDS)(
    'holds the run invariants under any order of events and resolutions (seed %i)',
    async seed => {
      let runs = 0
      const causesBefore = { ...causeCounts }
      await fc.assert(
        fc.asyncProperty(
          fc.scheduler(),
          fc.constantFrom<ChannelType>('slack', 'teams', 'telegram'),
          fc.constantFrom(...Object.keys(PREFIXES)),
          commands(),
          async (s, channelType, prefix, cmds) => {
            vi.clearAllTimers()
            vi.setSystemTime(NOW)
            streams.length = 0
            let real: Real | undefined
            const model = newModel()
            const all = [...(PREFIXES[prefix] as () => Cmd[])(), ...cmds]
            await fc.asyncModelRun(async () => {
              real = await setup(s, channelType, model)
              real.nextOutcome = 'accepts'
              return { model, real }
            }, all)
            if (!real) throw new Error('the model run did not set up')
            const r = real

            // Epilogue: the Host serves reads, the channel accepts every call,
            // every held promise settles, then the clock passes every deadline
            // with the boundary answering at once.
            r.readsThrow = false
            r.fail = {
              edit: false,
              send: false,
              attachment: false,
              ackEdit: false,
              ackReply: false,
            }
            // A disconnected adapter stays disconnected: the closure keeps it.
            r.stuck = { edit: false, post: false, upload: false }
            r.nextOutcome = 'accepts'
            await drain(r)
            checkAtRest(r)
            r.scheduled = false
            await Promise.allSettled(r.pendingCalls)
            await settle()
            checkAtRest(r)
            for (let minute = 0; minute <= 31; minute += 1) {
              r.advancedMs += MIN
              await vi.advanceTimersByTimeAsync(MIN)
              sweep(r)
            }
            await Promise.allSettled(r.pendingCalls)
            await settle()
            checkAtRest(r)
            // Past every deadline the run is quiet: no loop and no read.
            expect(r.pendingSleeps).toBe(0)
            const readsAfter = r.run.host.reads
            await vi.advanceTimersByTimeAsync(5 * MIN)
            expect(r.run.host.reads).toBe(readsAfter)
            // S8 (a) and (c).
            checkUndelivered(r)
            if (r.channel !== 'slack' && r.answerPosted && !r.answerOnStatus) cause(r, 'R61')
            checkAtRest(r)
            for (const c of r.causes) causeCounts[c] += 1
            runs += 1
          }
        ),
        { numRuns: NUM_RUNS, seed }
      )
      expect(runs).toBe(NUM_RUNS)
      const seedCauses = Object.fromEntries(CAUSES.map(c => [c, causeCounts[c] - causesBefore[c]]))
      // The fake timers also fake hrtime: the verbose reporter gives the time per seed.
      process.stdout.write(
        `Seed ${seed}: ${runs} runs\n` +
          `Seed ${seed} S8 cause counts: ${JSON.stringify(seedCauses)}\n` +
          `Seed ${seed} witnesses: ${JSON.stringify(witness)}\n`
      )
      // Liveness witnesses: each check ran on inputs that could break it.
      for (const [name, count] of Object.entries(witness)) {
        expect(count, `witness ${name}`).toBeGreaterThan(0)
      }
    },
    120_000
  )
})

// ---------------------------------------------------------------------------
// The modes whose prompt is a post of its own: native mode (one or two Slack
// runs in one thread that shows Slack's status) and Slack bubble mode whose
// status post failed, a run without a status message (X7).
// ---------------------------------------------------------------------------

const NATIVE_RUNS = 1500
/** `RUN_STATUS_REFRESH_MS` in `src/nativeRunStatus.ts`. */
const REFRESH = 30 * SECOND

const nativeWitness = {
  nativeRuns: 0,
  twoRunThreads: 0,
  refusedStatusCalls: 0,
  failedTerminalPosts: 0,
  failedPromptPosts: 0,
  promptsPosted: 0,
  promptTicks: 0,
  repeatedStatus: 0,
  deadlineStops: 0,
  restarts: 0,
  endedWithText: 0,
  /** Prompt posts whose notification carried mention markup, checked for R184. */
  mentionPrompts: 0,
  /** Runs whose status post failed and that went on without a status message. */
  runsWithoutStatusMessage: 0,
  /** Prompts posted by runs without a status message. */
  promptsPostedWithout: 0,
  /** Terminal texts posted by runs without a status message. */
  endedWithTextWithout: 0,
}

/**
 * How a run shows itself: Slack's own status in a thread, or a status post that
 * failed (it throws, or returns no message id), so the run has no status message.
 */
type NativeMode = 'native' | 'without-throw' | 'without-no-id'
const NATIVE_MODES = ['native', 'without-throw', 'without-no-id'] as const

/** The model's approval notification carries Slack mention markup (R184), built from synthetic ids. */
const MODEL_MENTION_NOTIFICATION = `Approve? ${['!channel', '!here', '@U0FIXTURE2']
  .map(inner => `<${inner}>`)
  .join(' ')}`
const RAW_MENTION = /<[!@]/

type NativeHostState =
  | { kind: 'pending' | 'completed' | 'cancelled' | 'error' }
  | { kind: 'waiting'; requestId: string }

/** What the channel saw of one run. Each run has an adapter of its own, so every call has an owner. */
interface NativeRunState {
  taskId: string
  mode: NativeMode
  /** The status post of a run without a status message was tried. */
  statusPostTried: boolean
  /** `run_start_failed` lines logged for this run (K8). */
  runStartFailed: number
  /** `status_edit_failed` lines logged for this run (K8: none). */
  statusEditFailed: number
  adapter: ChannelAdapter
  stream: CapturedStream
  host: NativeHostState
  statusInFlight: number
  lastStatus?: RunStatus['kind']
  /** The last `step` or `thinking` tried; unset by a `clear`. */
  lastShown?: { key: string; at: number }
  textsInFlight: number
  textsPosted: number
  prompts: Map<string, { attempts: number; posted: number; inFlight: number }>
  edits: number
  failPost: boolean
  failStatus: boolean
  /** The poll loop reached its deadline and nothing that starts another came since. */
  stopped: boolean
  /** A poll loop of this run reached its deadline. */
  reachedDeadline: boolean
  /** The result reads of this run. */
  reads: number
}

interface NativeReal {
  s: fc.Scheduler
  /** False while the boundary answers at once. */
  scheduled: boolean
  ctx: ReturnType<typeof buildReader>
  runs: NativeRunState[]
  requests: number
  problems: string[]
}

let currentNative: NativeReal | undefined

function nativeBoundary<T>(r: NativeReal, label: string, produce: () => T): Promise<T> {
  return r.scheduled
    ? r.s.schedule(Promise.resolve(), label).then(produce)
    : Promise.resolve().then(produce)
}

function statusKey(status: RunStatus): string {
  return status.kind === 'step' ? `step:${status.text}` : status.kind
}

/**
 * The adapter of one run. It checks N3, K3, K7, L3 and the write order on every
 * call. A run without a status message has no `setRunStatus`, and its first
 * post, the status post, fails at once.
 */
function nativeAdapter(r: NativeReal, mode: NativeMode, run: () => NativeRunState): ChannelAdapter {
  const adapter = {
    channelType: 'slack',
    connect: async () => undefined,
    disconnect: async () => undefined,
    onMessage: () => undefined,
    sendMessage: (
      _channelId: string,
      content: string,
      _replyTo?: string,
      _attachments?: unknown,
      options?: SendMessageOptions
    ) => {
      // A decision confirmation is not a post of a run.
      if (!options?.runId) return Promise.resolve('1710000000.900000')
      const n = run()
      if (options.runId !== n.taskId) r.problems.push(`${n.taskId}: post of ${options.runId}`)
      if (n.mode !== 'native' && !n.statusPostTried) {
        n.statusPostTried = true
        if (hasButtons(options)) r.problems.push(`${n.taskId}: a prompt before the status post`)
        return n.mode === 'without-throw'
          ? Promise.reject(new Error('socket hang up'))
          : Promise.resolve(undefined)
      }
      if (hasButtons(options)) {
        // R184: the blocks carry the notification as it is; the plain text is escaped.
        if (RAW_MENTION.test(JSON.stringify(options.slackBlocks ?? []))) {
          nativeWitness.mentionPrompts += 1
        }
        if (RAW_MENTION.test(content))
          r.problems.push(`R184 ${n.taskId}: a raw mention in a prompt`)
      }
      const prompt = hasButtons(options)
        ? n.prompts.get(n.host.kind === 'waiting' ? n.host.requestId : '')
        : undefined
      if (hasButtons(options) && !prompt) {
        // The read was answered before the Host moved on: the prompt is the last one asked.
        const late = [...n.prompts.values()].at(-1)
        if (!late) r.problems.push(`${n.taskId}: a prompt nobody asked for`)
        return nativePost(r, n, late, content)
      }
      if (!prompt) {
        // A `clear` in flight shows nothing over the text.
        if (n.statusInFlight > 0 && n.lastStatus !== 'clear') {
          r.problems.push(`${n.taskId}: text over a status call in flight`)
        }
        // R195: without a status message only the Slack answer waits for a
        // prompt post in flight; another terminal text may land above it.
        const waitsForPrompt =
          n.mode === 'native' || content === ANSWER || options.slackMarkdown !== undefined
        if (waitsForPrompt && [...n.prompts.values()].some(p => p.inFlight > 0)) {
          r.problems.push(`${n.taskId}: text above a prompt in flight`)
        }
        if (n.textsPosted > 0) r.problems.push(`${n.taskId}: a second terminal text`)
      }
      return nativePost(r, n, prompt, content)
    },
    editMessage: () => {
      run().edits += 1
      return Promise.resolve()
    },
  }
  if (mode !== 'native') return adapter as unknown as ChannelAdapter
  return {
    ...adapter,
    setRunStatus: async (_channelId: string, threadTs: string, status: RunStatus) => {
      const n = run()
      if (threadTs !== THREAD_TS) r.problems.push(`${n.taskId}: status in ${threadTs}`)
      if (n.statusInFlight > 0) r.problems.push(`K3 ${n.taskId}: two status calls in flight`)
      if (status.kind === 'clear') {
        n.lastShown = undefined
      } else {
        const key = statusKey(status)
        if (n.textsPosted > 0 || n.textsInFlight > 0) {
          r.problems.push(`N3 ${n.taskId}: ${key} after a terminal text`)
        }
        if (n.stopped) r.problems.push(`L3 ${n.taskId}: ${key} after the deadline`)
        if (n.lastShown?.key === key) {
          if (Date.now() - n.lastShown.at < REFRESH) r.problems.push(`K3 ${n.taskId}: ${key} early`)
          nativeWitness.repeatedStatus += 1
        }
        n.lastShown = { key, at: Date.now() }
      }
      n.lastStatus = status.kind
      n.statusInFlight += 1
      const fails = n.failStatus
      n.failStatus = false
      try {
        await nativeBoundary(r, 'status', () => {
          if (!fails) return
          nativeWitness.refusedStatusCalls += 1
          throw new Error('status refused')
        })
      } finally {
        n.statusInFlight -= 1
      }
    },
  } as unknown as ChannelAdapter
}

async function nativePost(
  r: NativeReal,
  n: NativeRunState,
  prompt: { attempts: number; posted: number; inFlight: number } | undefined,
  content: string
): Promise<string> {
  const fails = n.failPost
  n.failPost = false
  if (prompt) {
    // K7: one prompt post in flight per request, and none after one returned an id.
    if (prompt.inFlight > 0) r.problems.push(`K7 ${n.taskId}: two prompt posts in flight`)
    if (prompt.posted > 0) r.problems.push(`K7 ${n.taskId}: a prompt post after one was posted`)
    prompt.attempts += 1
    prompt.inFlight += 1
  } else {
    n.textsInFlight += 1
  }
  try {
    return await nativeBoundary(r, prompt ? 'prompt' : `text:${content}`, () => {
      if (fails) {
        if (prompt) nativeWitness.failedPromptPosts += 1
        else nativeWitness.failedTerminalPosts += 1
        throw new Error('post refused')
      }
      if (prompt) {
        prompt.posted += 1
        nativeWitness.promptsPosted += 1
        if (n.mode !== 'native') nativeWitness.promptsPostedWithout += 1
      } else {
        n.textsPosted += 1
      }
      return `1710000000.${100000 + r.requests}`
    })
  } finally {
    if (prompt) prompt.inFlight -= 1
    else n.textsInFlight -= 1
  }
}

function nativeAnswer(n: NativeRunState): HostAnswer {
  switch (n.host.kind) {
    case 'pending':
      return pendingAnswer()
    case 'completed':
      return completedAnswer(ANSWER)
    case 'cancelled':
      return { success: true, status: 'cancelled' }
    case 'error':
      return { success: false, status: 'failed', error: { message: HOST_ERROR } }
    case 'waiting':
      return {
        success: true,
        status: 'waiting_approval',
        approval: approvalPayload(n.host.requestId, {
          taskId: n.taskId,
          notification: MODEL_MENTION_NOTIFICATION,
        }),
      }
  }
}

async function setupNative(s: fc.Scheduler, modes: NativeMode[]): Promise<NativeReal> {
  const r: NativeReal = {
    s,
    scheduled: true,
    ctx: undefined as never,
    runs: [],
    requests: 0,
    problems: [],
  }
  currentNative = r
  const adapters = modes.map((mode, i) =>
    nativeAdapter(r, mode, () => {
      const run = r.runs[i]
      if (!run) throw new Error(`run ${i} called its channel before it started`)
      return run
    })
  )
  r.ctx = buildReader(ChannelReader, [adapters[0] as ChannelAdapter])
  r.ctx.host.answer = taskId => {
    const run = r.runs.find(n => n.taskId === taskId)
    if (!run) throw new Error(`read of an unknown task ${taskId}`)
    run.reads += 1
    const answer = nativeAnswer(run)
    return nativeBoundary(r, 'read', () => answer)
  }
  for (const [i, adapter] of adapters.entries()) {
    const mode = modes[i] as NativeMode
    const taskId = `task-native-${i}`
    const run = {
      taskId,
      mode,
      statusPostTried: false,
      runStartFailed: 0,
      statusEditFailed: 0,
      adapter,
      host: { kind: 'pending' },
      statusInFlight: 0,
      textsInFlight: 0,
      textsPosted: 0,
      prompts: new Map(),
      edits: 0,
      failPost: false,
      failStatus: false,
      stopped: false,
      reachedDeadline: false,
      reads: 0,
    } as unknown as NativeRunState
    r.runs.push(run)
    r.ctx.rpc.sendMessage.mockResolvedValueOnce({ success: true, status: 'pending', taskId })
    const opened = streams.length
    const message = { ...channelMessage('slack', `run ${i}`), messageId: `slack-msg-${i}` }
    void r.ctx.reader.handleMessageWithProgress(
      mode === 'native' ? { ...message, threadId: THREAD_TS } : message,
      adapter
    )
    await settle()
    const stream = streams[opened]
    if (!stream) throw new Error('the run did not open a progress stream')
    run.stream = stream
    if (mode !== 'native') {
      if (!run.statusPostTried) throw new Error(`${taskId} made no status post`)
      nativeWitness.runsWithoutStatusMessage += 1
    }
  }
  return r
}

async function drainNative(r: NativeReal): Promise<void> {
  for (let i = 0; i < 500; i += 1) {
    await settle()
    if (r.s.count() === 0) {
      await settle()
      if (r.s.count() === 0) return
    }
    await r.s.waitNext(1)
  }
  throw new Error('the scheduler did not drain in 500 steps')
}

/** No held promise. The per-call checks have run; these need the end state. */
function checkNativeAtRest(r: NativeReal): void {
  for (const n of r.runs) {
    // K5 in native mode, K8 without a status message: no edit at all.
    if (n.edits > 0) r.problems.push(`K5/K8 ${n.taskId}: ${n.edits} edits`)
    if (n.statusEditFailed > 0) {
      r.problems.push(`K8 ${n.taskId}: ${n.statusEditFailed} status_edit_failed lines`)
    }
    const startFailures = n.mode === 'native' ? 0 : 1
    if (n.runStartFailed !== startFailures) {
      r.problems.push(`K8 ${n.taskId}: run_start_failed ${n.runStartFailed}x`)
    }
    // L3 is native only: a run without a status message makes no status call.
    if (n.mode === 'native' && n.textsPosted > 0 && n.lastStatus !== 'clear') {
      r.problems.push(`L3 ${n.taskId}: ended on ${n.lastStatus}`)
    }
    if (n.mode === 'native' && n.stopped && n.lastStatus !== 'clear') {
      r.problems.push(`L3 ${n.taskId}: stopped on ${n.lastStatus}`)
    }
    for (const [id, prompt] of n.prompts) {
      if (prompt.posted > 1) r.problems.push(`R119 ${n.taskId}: ${id} posted ${prompt.posted}x`)
    }
  }
  expect(r.problems).toEqual([])
}

type NativeCmd = fc.AsyncCommand<object, NativeReal>
const NATIVE_KINDS = [
  'step',
  'otherStep',
  'noStep',
  'heartbeat',
  'suspended',
  'wait',
  'completed',
  'cancelled',
  'error',
  'terminalEvent',
  'timeoutEvent',
  'approve',
  'deny',
  'failPost',
  'failStatus',
  'release',
  'tick',
  'halfMinute',
  'pastDeadline',
] as const
type NativeKind = (typeof NATIVE_KINDS)[number]

class NativeAct implements NativeCmd {
  constructor(
    readonly kind: NativeKind,
    readonly index: number
  ) {}
  check = () => true
  toString = () => `${this.kind}(${this.index})`

  async run(_m: object, r: NativeReal): Promise<void> {
    const n = r.runs[this.index % r.runs.length] as NativeRunState
    await this.act(r, n)
    await settle()
    expect(r.problems).toEqual([])
  }

  private newRequest(r: NativeReal, n: NativeRunState): string {
    r.requests += 1
    const requestId = `req-${r.requests}`
    n.host = { kind: 'waiting', requestId }
    n.prompts.set(requestId, { attempts: 0, posted: 0, inFlight: 0 })
    return requestId
  }

  private async act(r: NativeReal, n: NativeRunState): Promise<void> {
    const hostEnded = n.host.kind !== 'pending' && n.host.kind !== 'waiting'
    switch (this.kind) {
      case 'step':
        return n.stream.emitProgress([PROGRESS_STEP])
      case 'otherStep':
        return n.stream.emitProgress([
          { ...PROGRESS_STEP, toolCallId: 'tc-2', toolName: 'web_search', displayName: 'Search' },
        ])
      case 'noStep':
        return n.stream.emitProgress([])
      case 'heartbeat':
        return n.stream.emitActivity()
      case 'suspended': {
        if (n.host.kind !== 'pending') return
        const requestId = this.newRequest(r, n)
        void n.stream.emitSuspended({ ...suspendedEvent(requestId), taskId: n.taskId })
        return
      }
      case 'wait':
        if (n.host.kind === 'pending') this.newRequest(r, n)
        return
      case 'completed':
      case 'cancelled':
      case 'error':
        if (!hostEnded) n.host = { kind: this.kind }
        return
      case 'terminalEvent':
        if (!hostEnded) return
        // A result that is not delivered starts a new loop. A cancelled run has none.
        if (n.host.kind !== 'cancelled' && !n.stream.closed) n.stopped = false
        void n.stream.emitTerminal({
          taskId: n.taskId,
          status: n.host.kind === 'cancelled' ? 'cancelled' : 'completed',
        })
        return
      case 'timeoutEvent':
        if (n.host.kind === 'pending') n.host = { kind: 'error' }
        void n.stream.emitTerminal({ taskId: n.taskId, status: 'timeout' })
        return
      case 'approve':
      case 'deny': {
        // Only a prompt the user can see is decided.
        const entry = r.ctx.entries().find(e => e.taskId === n.taskId)
        if (!entry || !n.prompts.get(entry.requestId)?.posted) return
        if (n.host.kind === 'waiting') n.host = { kind: 'pending' }
        if (this.kind === 'approve') {
          if (n.stopped) nativeWitness.restarts += 1
          n.stopped = false
        }
        const decide = r.ctx.reader.handleApprovalCommand as unknown as (
          ...args: unknown[]
        ) => Promise<void>
        const press = channelMessage('slack', `/${this.kind}`)
        await decide.call(
          r.ctx.reader,
          n.mode === 'native' ? { ...press, threadId: THREAD_TS } : press,
          `/${this.kind}`,
          'neutral',
          entry.actionToken
        )
        return
      }
      case 'failPost':
        n.failPost = true
        return
      case 'failStatus':
        n.failStatus = true
        return
      case 'release':
        if (r.s.count() > 0) await r.s.waitNext(1)
        return
      case 'tick': {
        await drainNative(r)
        const waiting = r.runs.flatMap(run =>
          run.host.kind === 'waiting' && !run.stopped && run.textsPosted === 0
            ? [{ run, prompt: run.prompts.get(run.host.requestId) }]
            : []
        )
        const before = waiting.map(({ prompt }) => prompt?.attempts ?? 0)
        await vi.advanceTimersByTimeAsync(POLL_SLEEP_MS)
        await drainNative(r)
        for (const [i, { run, prompt }] of waiting.entries()) {
          nativeWitness.promptTicks += 1
          if (run.stopped || prompt?.posted === 1) continue
          if ((prompt?.attempts ?? 0) <= (before[i] ?? 0)) {
            r.problems.push(`L6 ${run.taskId}: no visible prompt and no new attempt`)
          }
        }
        checkNativeAtRest(r)
        return
      }
      case 'halfMinute':
        r.scheduled = false
        await drainNative(r)
        await vi.advanceTimersByTimeAsync(REFRESH)
        r.scheduled = true
        checkNativeAtRest(r)
        return
      case 'pastDeadline':
        r.scheduled = false
        await drainNative(r)
        await vi.advanceTimersByTimeAsync(DEADLINE + MIN)
        r.scheduled = true
        checkNativeAtRest(r)
    }
  }
}

describe('progress run model in native mode', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    for (const key of Object.keys(nativeWitness) as Array<keyof typeof nativeWitness>) {
      nativeWitness[key] = 0
    }
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      // K8: the start failure is logged once per run, and no status edit fails.
      const line = String(args[0])
      const startFailed = line.includes('"run_start_failed"')
      if (!startFailed && !line.includes('"status_edit_failed"')) return
      const { taskId } = JSON.parse(line) as { taskId: string }
      const run = currentNative?.runs.find(n => n.taskId === taskId)
      if (!run) return
      if (startFailed) run.runStartFailed += 1
      else run.statusEditFailed += 1
    })
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      const line = String(args[0])
      if (!line.includes('result_poll_deadline_reached')) return
      const { taskId } = JSON.parse(line) as { taskId: string }
      const run = currentNative?.runs.find(n => n.taskId === taskId)
      if (!run) return
      run.stopped = true
      run.reachedDeadline = true
      nativeWitness.deadlineStops += 1
    })
  })

  afterEach(() => {
    currentNative = undefined
    streams.length = 0
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it.each(SEEDS)(
    'keeps L1, L3, L6, N3, K3, K5, K7, K8 and R184 at rest with one and two runs, native or without a status message (seed %i)',
    async seed => {
      let checked = 0
      const act = (index: number) =>
        fc
          .oneof(
            {
              weight: 8,
              arbitrary: fc.constantFrom(...NATIVE_KINDS.filter(k => k !== 'pastDeadline')),
            },
            { weight: 2, arbitrary: fc.constantFrom<NativeKind>('release', 'tick') },
            { weight: 1, arbitrary: fc.constantFrom<NativeKind>('pastDeadline') }
          )
          .map(kind => new NativeAct(kind, index))
      await fc.assert(
        fc.asyncProperty(
          fc.scheduler(),
          fc.array(fc.constantFrom<NativeMode>(...NATIVE_MODES), { minLength: 1, maxLength: 2 }),
          fc.commands([act(0), act(1)], { maxCommands: 30, size: 'max' }),
          async (s, modes, cmds) => {
            const count = modes.length
            streams.length = 0
            vi.clearAllTimers()
            let real: NativeReal | undefined
            await fc.asyncModelRun(async () => {
              real = await setupNative(s, modes)
              return { model: {}, real }
            }, cmds)
            if (!real) throw new Error('the model run did not set up')
            const r = real

            // Epilogue: the channel accepts every call and the Host has a result.
            for (const n of r.runs) {
              n.failPost = false
              n.failStatus = false
            }
            await drainNative(r)
            checkNativeAtRest(r)
            r.scheduled = false
            for (const n of r.runs) {
              if (n.host.kind === 'pending' || n.host.kind === 'waiting')
                n.host = { kind: 'completed' }
            }
            const readsBefore = r.runs.map(n => n.reads)
            await vi.advanceTimersByTimeAsync(2 * POLL_SLEEP_MS)
            for (const n of r.runs) {
              // Past the deadline only the stream's end brings the result.
              if (n.textsPosted === 0 && !n.stream.closed) {
                await n.stream.emitTerminal({ taskId: n.taskId, status: 'completed' })
              }
            }
            await vi.advanceTimersByTimeAsync(2 * POLL_SLEEP_MS)
            for (const [i, n] of r.runs.entries()) {
              nativeWitness.nativeRuns += 1
              // L1. Its exception (R45): past the deadline with the stream closed
              // nothing reads the result any more.
              const abandoned = n.reachedDeadline && n.stream.closed && n.reads === readsBefore[i]
              if (n.textsPosted === 0 && !abandoned) {
                r.problems.push(`L1 ${n.taskId}: no terminal text`)
              }
              if (n.textsPosted > 0) nativeWitness.endedWithText += 1
              if (n.textsPosted > 0 && n.mode !== 'native') nativeWitness.endedWithTextWithout += 1
            }
            if (count === 2) nativeWitness.twoRunThreads += 1
            checkNativeAtRest(r)
            checked += 1
          }
        ),
        { numRuns: NATIVE_RUNS, seed }
      )
      expect(checked).toBe(NATIVE_RUNS)
      process.stdout.write(`Native witnesses: ${JSON.stringify(nativeWitness)}\n`)
      for (const [name, seen] of Object.entries(nativeWitness)) {
        expect(seen, `witness ${name}`).toBeGreaterThan(0)
      }
    },
    120_000
  )
})
