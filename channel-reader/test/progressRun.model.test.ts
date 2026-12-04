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
 * keeps: delivered or not, the latch, the run's entry with its age, the loop
 * (running, or stopped at its deadline) and an estimate of the deadline. It is
 * built from what the boundary observes: reads and their owners, channel
 * calls, the reader's log lines and the loop's sleeps.
 *
 * The C4 invariants L1, L1b, L2, S-a, S-b, S-c, S-d, S-f and K1 are checked at
 * rest (no held promise) after every command and at the end of every run.
 * S8's one rule: each out-of-scope path it names (R5d, R6, R43, R44, R45, R46,
 * R49, R51, R52, R61, R62, R63, R64, R65, R66) is allowed and counted per
 * cause, keyed on the triggering events the boundary observed; anything else
 * fails, including any edit after the answer on the R50 path (X27).
 *
 * The Host stores a pause when it suspends and answers `pending` for it ten
 * minutes later, as dev's Host does. The sweep runs after every time advance,
 * standing in for the reader's poll cycle; a standalone sweep command stays.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { channelRunErrorText } from '../src/channels/slackText'
import {
  type ChannelReaderClass,
  type ChannelType,
  type HostAnswer,
  type Run,
  TASK_ID,
  completedAnswer,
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
const ACK_TEXTS = [
  'Approved. Processing...',
  'Approved (always for this tool). Processing...',
  'Denied. The tool will not be executed.',
]
const SYNCING = 'Final response is still syncing.'
const STILL = 'Still processing — taking longer than usual…'
const LOST = '⚠️ Lost connection to processing stream.'
const SLACK_RECOVERY = 'The answer is in the following message.'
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
  'R45',
  'R46',
  'R49',
  'R51',
  'R52',
  'R61',
  'R62',
  'R63',
  'R64',
  'R65',
  'R66',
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
  terminalCatchAfterAnswer: 0,
  sweptEntries: 0,
}

type Stored =
  | { kind: 'pending' }
  | { kind: 'waiting'; requestId: string; storedAt: number }
  | { kind: 'completed'; attachment: boolean }
  | { kind: 'error' }

type ReadOwner = 'loop' | 'handler' | 'terminal' | 'onError'

interface ReadRecord {
  seq: number
  owner: ReadOwner
  /** The loop generation that issued it (loop reads only). */
  gen: number
  answer: 'pending' | 'waiting' | 'final' | 'throws'
  released: boolean
  /** A `completed` terminal arrived while this loop read was in flight and shared it. */
  sharedByTerminal: boolean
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

function hostErrorText(channel: ChannelType): string {
  return channel === 'slack' ? channelRunErrorText(HOST_ERROR) : `Error: ${HOST_ERROR}`
}

function isFinalText(r: Real, content: string): boolean {
  return content.includes(ANSWER) || content === hostErrorText(r.channel)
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
      return stored.attachment
        ? ({ ...completedAnswer(ANSWER), attachments: [ATTACHMENT] } as HostAnswer)
        : completedAnswer(ANSWER)
    case 'error':
      return { success: false, status: 'failed', error: { message: HOST_ERROR } }
  }
}

function setStored(r: Real, stored: Stored): void {
  if (r.m.storedFinal) return
  r.stored = stored
  if (stored.kind === 'completed' || stored.kind === 'error') {
    r.m.storedFinal = true
    r.storedFinalSeq = ++r.seq
  }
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

/** S-a and S8 (b): a status edit issued after the answer reached the channel. */
function checkEditAfterAnswer(r: Real, content: string): void {
  if (ACK_TEXTS.includes(content)) {
    cause(r, 'R45')
    return
  }
  if (content === LOST) {
    const duringDelivery = r.transportErrorSeq !== undefined && r.transportErrorSeq < r.answerSeq
    cause(r, duringDelivery ? 'R46' : 'R65')
    return
  }
  // Slack's recovery path (R28, in scope): the answer was posted because the
  // first edit failed; the status then says so, or shows the delivery error.
  if (r.channel === 'slack' && r.answerPosted && !r.answerOnStatus) {
    if (content === SLACK_RECOVERY) return
    if (content.startsWith(channelRunErrorText('x').split('(')[0] as string)) {
      if (content !== channelRunErrorText('timed out')) return
    }
  }
  violation(r, `S-a / S8 (b): status edit after the answer: ${JSON.stringify(content)}`)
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
      if (!lastLoopRead) {
        lastLoopRead = [...r.reads]
          .reverse()
          .find(read => read.owner !== 'handler' && read.seq < r.tickStartSeq)
        joinedStoppingTicks += 1
      }
      r.stoppedGen = r.loopGen
      r.lastStop = { seq: ++r.seq, gen: r.loopGen, lastLoopRead, tickFailure: r.tickFailure }
      witness.deadlineLogs += 1
      return
    }
    case 'result_poll_failed':
    case 'terminal_result_fetch_failed':
    case 'task_reconcile_failed': {
      if (r.answerShown && msg !== 'result_poll_failed') witness.terminalCatchAfterAnswer += 1
      let failure: TickFailure = { kind: 'read', terminalDuring: false }
      if (r.latch) {
        // The delivery threw before the answer: the run cleared the latch.
        failure = { kind: 'delivery', terminalDuring: r.latchTerminal }
        r.latch = false
        r.latchTerminal = false
      }
      if (msg === 'result_poll_failed' && r.tickFailure === undefined) r.tickFailure = failure
      return
    }
    case 'slack_answer_incomplete':
    case 'terminal_status_failed':
      // Both end the run (L1; C3 R66 "not this row").
      r.ended = true
      r.latch = false
      return
    default:
      return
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
    const value = hostAnswer(r)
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
      released: false,
      sharedByTerminal: false,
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
      // The run sets the latch synchronously after a final answer it delivers.
      if (record.answer === 'final' && owner !== 'handler' && !r.answerShown && !r.ended) {
        r.latch = true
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
    if (r.answerShown || r.ended) {
      violation(r, `S-a: prompt for ${value.requestId} queued after the answer`)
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
    if (isStatus) {
      // S-f: every status edit belongs to this run's task.
      if (options?.runId !== TASK_ID) violation(r, `S-f: status edit for ${options?.runId}`)
      if (r.answerShown) checkEditAfterAnswer(r, content)
      if (isAck) r.ackEditCalls += 1
      if ((content.includes(SYNCING) || content === STILL) && r.stoppedGen !== r.loopGen) {
        r.restartRequestGen = r.loopGen
      }
      if (
        content === 'Request cancelled.' ||
        content === channelRunErrorText('timed out') ||
        content.includes(TERMINAL_ERROR)
      ) {
        r.ended = true
      }
    }
    return boundary(r, async () => {
      let fails = false
      if (isStatus && isAck && r.fail.ackEdit) {
        r.fail.ackEdit = false
        r.ackEditFails += 1
        fails = true
      } else if (isStatus && !isAck && r.fail.edit) {
        r.fail.edit = false
        fails = true
      }
      if (fails) r.run.fake.failNextEdit(new Error('edit rejected by the provider'))
      await edit(...args)
      if (isStatus && isFinalText(r, content)) markAnswer(r, 'status')
    })
  })
  const send = adapter.sendMessage as (...args: unknown[]) => Promise<string>
  adapter.sendMessage = vi.fn((...args: unknown[]) => {
    const content = String(args[1])
    const attachments = args[3]
    const isAttachment = Array.isArray(attachments) && attachments.length > 0
    const isAck = ACK_TEXTS.includes(content)
    if (isAck) r.ackReplyCalls += 1
    return boundary(r, async () => {
      if (isAttachment && r.fail.attachment) {
        r.fail.attachment = false
        if (r.answerShown) witness.attachmentFailuresAfterAnswer += 1
        throw new Error('attachment send rejected')
      }
      if (isAck && r.fail.ackReply) {
        r.fail.ackReply = false
        r.ackReplyFails += 1
        throw new Error('reply rejected')
      }
      if (!isAttachment && !isAck && r.fail.send) {
        r.fail.send = false
        throw new Error('post rejected')
      }
      const id = await send(...args)
      if (!isAttachment && isFinalText(r, content)) markAnswer(r, 'post')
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
  // L2: each accepted decision makes one acknowledgement edit attempt and one
  // reply attempt; when both fail nothing is visible (R62).
  expect(r.ackEditCalls).toBe(r.accepted.length)
  expect(r.ackReplyCalls).toBe(r.accepted.length)
  if (r.ackEditFails > 0 && r.ackReplyFails > 0) cause(r, 'R62')
}

async function atRest(r: Real): Promise<void> {
  await settle()
  if (r.s.count() === 0) checkAtRest(r)
}

/**
 * S8 (a): a stored answer that is not delivered when the run is quiet is
 * allowed only on R5d, R43, R44, R49, R52, R64 and R66. The cause is taken
 * from the last loop's stop and the events around it.
 */
function checkUndelivered(r: Real): void {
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
  const storedSeq = r.storedFinalSeq ?? 0
  const lastRead = stop.lastLoopRead
  if (lastRead && storedSeq < lastRead.seq) {
    // The answer was readable when the stopping tick read: that tick failed.
    if (stop.tickFailure?.kind === 'read' || lastRead.answer === 'throws') cause(r, 'R66')
    else if (stop.tickFailure?.kind === 'delivery') {
      cause(r, stop.tickFailure.terminalDuring ? 'R49' : 'R66')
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
    m.streamOpen = false
    const readsBefore = r.reads.length
    const latched = r.latch
    if (latched) r.latchTerminal = true
    const call =
      this.status === 'failed'
        ? r.run.stream.emitTerminal({
            taskId: TASK_ID,
            status: 'failed',
            error: {
              code: 'model_failure',
              message: TERMINAL_ERROR,
              retryable: false,
              provider: 'model',
            },
          })
        : r.run.terminal(this.status)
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
  if (kind === 'error') setStored(r, { kind: 'error' })
  else setStored(r, { kind: 'completed', attachment: kind === 'completedAttachment' })
}

class StreamError implements Cmd {
  constructor(readonly kind: 'transport' | 'task_not_found_or_expired') {}
  check = (m: Readonly<Model>) => m.streamOpen
  async run(m: Model, r: Real) {
    m.streamOpen = false
    const stream = r.run.stream
    if (this.kind === 'transport') {
      if (!stream.closed) r.transportErrorSeq = ++r.seq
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
  // R50 (X27): onTerminal delivers the answer, then the attachment send throws.
  terminalAttachmentFails: () => [
    new FailNext('attachment'),
    new Terminal('completed', 'completedAttachment'),
    new Drain(),
  ],
  // R42 (X15): the loop delivers, the attachment send throws, then progress.
  loopAttachmentFails: () => [
    new FailNext('attachment'),
    new HostStores('completedAttachment'),
    new Advance('2s'),
    new Drain(),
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
    new Drain(),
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
      fc.constant(new Release()),
      fc.constant(new Release()),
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
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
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
      // Liveness witnesses: each check ran on inputs that could break it.
      for (const [name, count] of Object.entries(witness)) {
        expect(count, `witness ${name}`).toBeGreaterThan(0)
      }
    },
    120_000
  )
})
