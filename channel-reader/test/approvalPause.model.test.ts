/**
 * #1515 model-based test of one progress run around approval pauses.
 *
 * A real ChannelReader run with mocks only at the boundary (the Host client,
 * the progress stream and the channel adapter). `fc.commands` drives the
 * stream, poll, decision, timer, sweep and Host events; `fc.scheduler()` holds
 * every Host read, decision response and status edit, so their resolutions
 * interleave with later commands.
 *
 * A reference model (`Model`) follows the transitions of C0: it enters a pause
 * when a prompt edit is applied for the run's current entry, leaves it on an
 * accepted decision, a Host terminal, a staleness proof or a close, and keeps
 * the decision epoch and the order of the read behind the latest entry. Every
 * read records the epoch and order at which it was issued. The entry writes,
 * channel edits and Host calls are checked against the model; the C4
 * properties are checked at rest after every command.
 *
 * Approximation (C9): `terminalReadThrew` is taken from `hostDown` when the
 * terminal runs. That is approximate when the terminal joins a read already
 * in flight (`deliverFinalResult` returns `finalDeliveryInFlight`), because
 * the model computes a read's answer when the read is issued (`hostAnswer`),
 * not when the terminal runs.
 *
 * Unmodelled: R10-P (the pause shown at the terminal, the read answers
 * pending, then the run ends the R88 (b) way) and R47-T (a prompt whose edit
 * failed, then the same ending) are not generated, because the model's Host
 * answers completed right after a completed terminal. Both are filed.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import {
  APPROVAL_EXPIRED_TEXT,
  type ChannelReaderClass,
  type ChannelType,
  type HostAnswer,
  type Run,
  TASK_ID,
  TIMED_OUT_TEXT,
  approvalPayload,
  completedAnswer,
  hasButtons,
  pendingAnswer,
  settle,
  startRun,
  streams,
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
const DAY = 24 * 60 * MIN
const DEADLINE = 30 * MIN
/** `RESULT_POLL_FALLBACK_INTERVAL_MS` in `src/main.ts`: the poll loop's sleep. */
const POLL_SLEEP_MS = 2 * SECOND
const NOW = new Date('2026-12-01T10:00:00.000Z').getTime()
/**
 * The run timer is kept out of the model: the poll deadline ends a running run.
 * A timer delay above 2^31 - 1 ms fires at once, so the value stays below it.
 */
const RUN_TIMEOUT = 24 * DAY
/** The Host stamps each request id once with this lifetime. */
const APPROVAL_LIFETIME = 7 * DAY
const ANSWER = 'model-final-answer'
const IDS = ['req-model-a', 'req-model-b', 'req-model-c'] as const
const SEEDS = [1515, 20261203] as const
const NUM_RUNS = 2000
const ACK_TEXTS = [
  'Approved. Processing...',
  'Approved (always for this tool). Processing...',
  'Denied. The tool will not be executed.',
]
const TRANSPORT_FAILED = { success: false, error: 'fetch failed' }

type Answer =
  | { kind: 'pending' }
  | { kind: 'waiting'; requestId: string }
  | { kind: 'completed' }
  | { kind: 'throws' }
  | { kind: 'ended'; status: 'failed' | 'cancelled' }
type Outcome = 'accepts' | 'refuses' | 'transportFails' | 'throws'
type Phase =
  | { kind: 'running' }
  | { kind: 'paused'; requestId: string; expiresAt: number | null }
  | { kind: 'done' }

/** The reference model of C6, with the transitions of C0. */
interface Model {
  phase: Phase
  answerDelivered: boolean
  decisionAccepted: boolean
  /** Request ids whose decision the Host accepted through this Reader. */
  decidedIds: Set<string>
  /** Raised by one on every decision the Host accepts (X20). */
  decisionEpoch: number
  /** The issue order of the read behind the latest entry (X22). */
  entryReadOrder: number
  terminalSeen: boolean
  /** False after a terminal, a stream error, a stream loss or the run's close. */
  streamAlive: boolean
  /** A Host terminal with status completed or failed arrived (`completionAnnounced`). */
  completionAnnounced: boolean
  /** The pause the model showed when the Host terminal arrived. */
  shownAtTerminal: string | undefined
  /** The Host was down when the terminal ran, so the terminal's read threw. */
  terminalReadThrew: boolean
}

type ReadKind = 'handler' | 'failRun' | 'final'
interface ReadRecord {
  serial: number
  kind: ReadKind
  /** The model's decision epoch when the read was issued. */
  epoch: number
  /** The event's request id, for a `suspended` handler read. */
  handlerEventId: string | undefined
  /** The pause the answer names, with the expiry that travels with it. */
  named: { requestId: string; expiresAt: number } | undefined
  answered: boolean
  /** The model had seen a Host terminal when the read was issued. */
  issuedAfterTerminal: boolean
}

type Entry = NonNullable<ReturnType<Run['entry']>>

interface Real {
  run: Run
  m: Model
  s: fc.Scheduler
  /** False in the epilogue: the boundary then answers without the scheduler. */
  scheduled: boolean
  /** The Host's state. */
  answer: Answer
  hostDown: boolean
  /** The outcome the next `Decide` gets from the Host. */
  nextOutcome: Outcome
  /**
   * Edits issued to the adapter when a sweep closed the run's prompt (L3,
   * checked at rest). The window is by issue order: a prompt edit issued before
   * the sweep can land after it, and the close is queued behind it (R62).
   */
  closeExpected: number | undefined
  /** Status and other edits issued to the adapter, in call order. */
  editsIssued: number
  /** The issue order of each edit the channel received. */
  issueOf: Map<object, number>
  /** The Host stamps an expiry once per request id (X13). */
  stamps: Map<string, number>
  /** The next prompt (buttons) edit fails. */
  failNextPrompt: boolean
  /** Status edits the channel applied and replies it sent, in order. */
  outputs: Array<{ content: string; buttons: boolean; status: boolean }>
  statusMessageId: string
  pendingCalls: Array<Promise<unknown>>
  unexpectedRejections: unknown[]
  /** Reads by serial; a read's serial is its issue order, as `readOrder` in the run. */
  reads: Map<number, ReadRecord>
  readsIssued: number
  /** The serial of the read whose answer was handed to the run last. */
  lastAnsweredRead: number
  /** Set while `onSuspended` runs its synchronous part: the event's request id. */
  issuingHandler: string | undefined
  /** Entries written, in order; each one is followed by one prompt edit. */
  promptQueue: Entry[]
  /** The prompt edit (call record) of each entry. */
  promptOf: Map<object, Entry>
  /** A final read handed the run a terminal answer: the final delivery started. */
  finalCommitted: boolean
  /** A Host terminal with status cancelled ended the run. */
  terminalEnded: boolean
  /** `fake.edits` length and cancel count when the model last entered a pause (F1). */
  pausedAt: { edits: number; cancels: number }
  /** Ids prompted again after the Host accepted their decision (R39, R40). */
  repromptedAfterAccept: Set<string>
  /** Pending poll-loop sleeps (K2, R88), counted from the run's start. */
  sleeps: { pending: number }
  /** The serial of a failRun read that returned after the decision epoch moved (F10). */
  failRunEpochMoved: number | undefined
  violations: string[]
}

/** The poll sleeps of the run being set up or driven, counted by the `setTimeout` wrapper. */
let current: { pending: number } | undefined

const witness = {
  staleAnswers: 0,
  olderAnswers: 0,
  recoveries: 0,
  hostEventRecoveries: 0,
  hostDownReads: 0,
  suspendedAgainRuns: 0,
  failRunRaces: 0,
  handlerEntryWrites: 0,
  sweepCloses: 0,
  pausedEndings: 0,
  r88bEndings: 0,
  postTerminalNamed: 0,
  runningEndings: 0,
}

function stamp(r: Real, requestId: string): number {
  const existing = r.stamps.get(requestId)
  if (existing !== undefined) return existing
  const expiresAt = Date.now() + APPROVAL_LIFETIME
  r.stamps.set(requestId, expiresAt)
  return expiresAt
}

/** The Host's answer when a read is issued. */
function hostAnswer(r: Real): HostAnswer | Error {
  if (r.hostDown) return new Error('fetch failed')
  const answer = r.answer
  switch (answer.kind) {
    case 'pending':
      return pendingAnswer()
    case 'completed':
      return completedAnswer(ANSWER)
    case 'ended':
      return {
        success: true,
        status: answer.status,
        error: { message: `task ${answer.status}` },
      } as HostAnswer
    case 'throws':
      return new Error('host read failed')
    case 'waiting': {
      const expiresAt = stamp(r, answer.requestId)
      // X25: the Host drops a stored approval at its expiry.
      if (Date.now() >= expiresAt) return pendingAnswer()
      return {
        success: true,
        status: 'waiting_approval',
        approval: approvalPayload(answer.requestId, { expiresAt }),
      }
    }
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

function violation(r: Real, text: string): void {
  r.violations.push(`${text} @ ${new Error().stack?.split('\n').slice(2, 6).join(' | ')}`)
}

function runEntry(r: Real): Entry | undefined {
  const entry = r.run.reader.pendingApprovals.get(r.run.approvalKey())
  return entry?.taskId === TASK_ID ? entry : undefined
}

/** Leaves the model's pause on a staleness proof (X24): a recovery. */
function recover(r: Real): void {
  if (r.m.phase.kind !== 'paused') return
  r.m.phase = { kind: 'running' }
  witness.recoveries += 1
}

/** The run is final: the answer, the apology, the close or a cancelled terminal. */
function syncDone(r: Real): void {
  const m = r.m
  if (m.phase.kind === 'done') return
  m.answerDelivered = r.outputs.some(o => o.content.includes(ANSWER))
  const ended =
    m.answerDelivered ||
    r.finalCommitted ||
    r.terminalEnded ||
    r.run.rpc.cancelTask.mock.calls.length > 0 ||
    r.run.fake.edits.some(e => e.content === APPROVAL_EXPIRED_TEXT)
  if (ended) {
    m.phase = { kind: 'done' }
    m.streamAlive = false
  }
}

function readKind(): ReadKind {
  const limit = Error.stackTraceLimit
  Error.stackTraceLimit = 60
  const stack = new Error().stack ?? ''
  Error.stackTraceLimit = limit
  if (stack.includes('failRun')) return 'failRun'
  if (stack.includes('deliverFinalResult')) return 'final'
  return 'handler'
}

async function setup(s: fc.Scheduler, channelType: ChannelType, m: Model): Promise<Real> {
  // The run starts its poll loop while it starts, so the count starts first.
  const sleeps = { pending: 0 }
  current = sleeps
  const run = await startRun(ChannelReader, { channelType, runTimeoutMs: RUN_TIMEOUT })
  const r: Real = {
    run,
    m,
    s,
    scheduled: true,
    answer: { kind: 'pending' },
    hostDown: false,
    nextOutcome: 'accepts',
    closeExpected: undefined,
    editsIssued: 0,
    issueOf: new Map(),
    stamps: new Map(),
    failNextPrompt: false,
    outputs: [],
    statusMessageId: `${channelType}-bot-1`,
    pendingCalls: [],
    unexpectedRejections: [],
    reads: new Map(),
    readsIssued: 0,
    lastAnsweredRead: 0,
    issuingHandler: undefined,
    promptQueue: [],
    promptOf: new Map(),
    finalCommitted: false,
    terminalEnded: false,
    pausedAt: { edits: 0, cancels: 0 },
    repromptedAfterAccept: new Set(),
    sleeps,
    failRunEpochMoved: undefined,
    violations: [],
  }
  // F10 (X23): a failRun call whose read returned after the decision epoch
  // moved makes no apology edit and no cancel. A decision accepted after the
  // read returned, while the apology is posted, is outside F10.
  const noteEnding = (what: string) => {
    if (r.failRunEpochMoved !== undefined) {
      violation(r, `F10: ${what} after failRun read ${r.failRunEpochMoved} saw the epoch move`)
    }
  }
  run.rpc.cancelTask.mockImplementation(async () => {
    // Only failRun's cancel; a delivered `failed` answer cancels too (`src/main.ts:2593`).
    if (readKind() === 'failRun') noteEnding('cancelTask')
    return undefined
  })
  const rpc = run.rpc as unknown as Record<string, unknown>
  rpc.getTaskResult = vi.fn(() => {
    run.host.reads += 1
    r.readsIssued += 1
    const serial = r.readsIssued
    const value = hostAnswer(r)
    if (r.hostDown) witness.hostDownReads += 1
    const named =
      !(value instanceof Error) && value.status === 'waiting_approval' && value.approval
        ? {
            requestId: value.approval.requestId,
            expiresAt: value.approval.expiresAt as number,
          }
        : undefined
    const record: ReadRecord = {
      serial,
      kind: readKind(),
      epoch: m.decisionEpoch,
      handlerEventId: r.issuingHandler,
      named,
      answered: false,
      issuedAfterTerminal: m.terminalSeen,
    }
    r.reads.set(serial, record)
    // A new failRun call: the earlier call has returned or ended the run.
    if (record.kind === 'failRun') r.failRunEpochMoved = undefined
    return boundary(r, () => {
      // The run handles this answer in the microtasks that follow, before the
      // scheduler releases anything else.
      r.lastAnsweredRead = serial
      record.answered = true
      if (record.kind === 'failRun' && record.epoch < m.decisionEpoch) {
        r.failRunEpochMoved = serial
      }
      if (named && record.epoch < m.decisionEpoch) witness.staleAnswers += 1
      if (named && serial < m.entryReadOrder) witness.olderAnswers += 1
      if (named && m.terminalSeen && !record.issuedAfterTerminal) witness.postTerminalNamed += 1
      if (value instanceof Error) {
        // Cell 3 (X24): a handler read for another request than the pause throws.
        if (
          record.kind === 'handler' &&
          m.phase.kind === 'paused' &&
          m.phase.requestId !== record.handlerEventId
        ) {
          recover(r)
        }
        throw value
      }
      if (
        record.kind !== 'handler' &&
        value.status !== 'pending' &&
        value.status !== 'waiting_approval'
      ) {
        r.finalCommitted = true
      }
      return value
    })
  })
  // The entry write: deliverApprovalPrompt writes it synchronously after the
  // answer it renders, so `lastAnsweredRead` is the read behind it.
  const entries = run.reader.pendingApprovals
  const setEntry = entries.set.bind(entries)
  entries.set = (key, value) => {
    if (value.taskId !== TASK_ID) return setEntry(key, value)
    const read = r.reads.get(r.lastAnsweredRead)
    if (!read) {
      violation(r, `an entry for ${value.requestId} was written with no read behind it`)
      return setEntry(key, value)
    }
    // F7 (X20): an answer read before an accepted decision writes no entry.
    if (read.epoch < m.decisionEpoch) {
      violation(
        r,
        `F7: entry ${value.requestId} from read ${read.serial} at epoch ${read.epoch} < ${m.decisionEpoch}`
      )
    }
    // F9 (X22): never an older version over a newer one.
    if (read.serial < m.entryReadOrder) {
      violation(
        r,
        `F9: entry ${value.requestId} from read ${read.serial} < entry read ${m.entryReadOrder}`
      )
    }
    const prior = runEntry(r)
    if (read.kind === 'handler' && read.handlerEventId !== undefined) {
      witness.handlerEntryWrites += 1
      if (read.named) {
        // F13, R78: a read that names a pause prompts the id it names, with its expiry.
        if (value.requestId !== read.named.requestId || value.expiresAt !== read.named.expiresAt) {
          violation(
            r,
            `F13: entry ${value.requestId}/${value.expiresAt} for named ${read.named.requestId}/${read.named.expiresAt}`
          )
        }
      } else {
        // F13: from a read that names no pause, never over a prompt for another id.
        const shown =
          (m.phase.kind === 'paused' ? m.phase.requestId : undefined) ?? prior?.requestId
        if (shown !== undefined && shown !== read.handlerEventId) {
          violation(r, `F13: event ${read.handlerEventId} prompted while ${shown} is shown`)
        }
        if (value.requestId !== read.handlerEventId) {
          violation(r, `F13: entry ${value.requestId} for event ${read.handlerEventId}`)
        }
      }
    }
    // X19: a prompt for another id leaves the pause before the new one is entered.
    if (m.phase.kind === 'paused' && m.phase.requestId !== value.requestId) recover(r)
    if (m.decidedIds.has(value.requestId)) r.repromptedAfterAccept.add(value.requestId)
    if (m.terminalSeen) violation(r, `X26: entry ${value.requestId} written after a Host terminal`)
    m.entryReadOrder = read.serial
    r.promptQueue.push(value)
    return setEntry(key, value)
  }
  const decision = (requestId: string | undefined) => {
    // The Host's answer is decided when the call is made.
    const outcome: Outcome =
      r.hostDown && r.nextOutcome !== 'throws' ? 'transportFails' : r.nextOutcome
    return boundary(r, () => {
      if (outcome === 'throws') throw new Error('decision transport failed')
      if (outcome === 'transportFails') return TRANSPORT_FAILED
      if (outcome === 'refuses') return { success: false, error: 'approval refused' }
      // The run records the accepted decision before its next await (X20).
      if (Array.from(r.reads.values()).some(read => read.kind === 'failRun' && !read.answered)) {
        witness.failRunRaces += 1
      }
      m.decisionEpoch += 1
      m.decisionAccepted = true
      if (requestId !== undefined) m.decidedIds.add(requestId)
      if (m.phase.kind === 'paused') m.phase = { kind: 'running' }
      if (r.answer.kind === 'waiting' && r.answer.requestId === requestId) {
        r.answer = { kind: 'pending' }
      }
      return { success: true }
    })
  }
  run.rpc.sendApproval.mockImplementation(() => decision(runEntry(r)?.requestId))
  run.rpc.sendDenial.mockImplementation(() => decision(runEntry(r)?.requestId))
  const adapter = run.fake.adapter as unknown as Record<string, unknown>
  const edit = adapter.editMessage as (...args: unknown[]) => Promise<void>
  adapter.editMessage = vi.fn((...args: unknown[]) => {
    const [, messageId, content, options] = args as [string, string, string, never]
    if (String(content).includes(TIMED_OUT_TEXT)) noteEnding('timeout apology')
    const isStatus = messageId === r.statusMessageId
    const prompt = isStatus && hasButtons(options) ? r.promptQueue.shift() : undefined
    r.editsIssued += 1
    const issued = r.editsIssued
    return boundary(r, async () => {
      if (prompt && r.failNextPrompt) {
        r.failNextPrompt = false
        r.run.fake.failNextEdit(new Error('edit rejected by the provider'))
      }
      // The fake records the call before it awaits anything.
      const applying = edit(...args)
      r.issueOf.set(r.run.fake.edits.at(-1) as object, issued)
      await applying
      if (prompt) r.promptOf.set(r.run.fake.edits.at(-1) as object, prompt)
      r.outputs.push({ content, buttons: hasButtons(options), status: isStatus })
      // C0: a pause is entered when the prompt edit for the run's current entry
      // succeeded, the run is not final and no Host terminal was seen.
      syncDone(r)
      if (prompt && !m.terminalSeen && m.phase.kind !== 'done' && runEntry(r) === prompt) {
        m.phase = { kind: 'paused', requestId: prompt.requestId, expiresAt: prompt.expiresAt }
        r.pausedAt = {
          edits: r.run.fake.edits.length,
          cancels: r.run.rpc.cancelTask.mock.calls.length,
        }
      }
    })
  })
  const send = adapter.sendMessage as (...args: unknown[]) => Promise<string>
  adapter.sendMessage = vi.fn(async (...args: unknown[]) => {
    const id = await send(...args)
    r.outputs.push({ content: String(args[1]), buttons: false, status: false })
    return id
  })
  return r
}

function checkAtRest(r: Real): void {
  syncDone(r)
  const m = r.m
  expect(r.unexpectedRejections).toEqual([])
  // F7, F9, F10, F13 and the checks recorded at the boundary.
  expect(r.violations.join('\n')).toBe('')
  // L5: no decision is in flight at rest.
  for (const entry of r.run.reader.pendingApprovals.values()) {
    expect(entry.decisionsInFlight).toBe(0)
  }
  // F3: a delivered answer is never replaced by an apology or the expiry text.
  const answered = r.outputs.findIndex(o => o.content.includes(ANSWER))
  if (answered >= 0) {
    for (const later of r.outputs.slice(answered + 1)) {
      expect(later.content).not.toContain(TIMED_OUT_TEXT)
      expect(later.content).not.toContain(APPROVAL_EXPIRED_TEXT)
    }
  }
  // K3-shaped: a run cancels the Host task at most once.
  expect(r.run.rpc.cancelTask.mock.calls.length).toBeLessThanOrEqual(1)
  if (r.closeExpected !== undefined) {
    // L3 and K3: the sweep's close is one edit to the expiry text with no buttons.
    witness.sweepCloses += 1
    const after = r.closeExpected
    const closes = r.run.fake.edits.filter(
      e => e.messageId === r.statusMessageId && (r.issueOf.get(e) ?? 0) > after
    )
    expect(closes.map(e => e.content)).toEqual([APPROVAL_EXPIRED_TEXT])
    expect(hasButtons(closes[0]?.options)).toBe(false)
    r.closeExpected = undefined
  }
  // K2: at most one poll loop.
  expect(r.sleeps.pending).toBeLessThanOrEqual(1)
  const entry = runEntry(r)
  if (m.phase.kind === 'paused') {
    // L1 and F6: the pause has its entry, and its prompt is the last status edit.
    expect(entry?.requestId).toBe(m.phase.requestId)
    const lastIssued = r.run.fake.edits.filter(e => e.messageId === r.statusMessageId).at(-1)
    expect(lastIssued && hasButtons(lastIssued.options)).toBe(true)
    expect(lastIssued && r.run.fake.applied.includes(lastIssued)).toBe(true)
    // F1: while the token is set, only the prompt, an acknowledgement or the
    // close reaches the status message, and the task is not cancelled.
    for (const e of r.run.fake.edits.slice(r.pausedAt.edits)) {
      if (e.messageId !== r.statusMessageId) continue
      expect(
        hasButtons(e.options) ||
          ACK_TEXTS.includes(e.content) ||
          e.content === APPROVAL_EXPIRED_TEXT
      ).toBe(true)
    }
    expect(r.run.rpc.cancelTask.mock.calls.length).toBe(r.pausedAt.cancels)
  } else if (entry && m.phase.kind === 'running') {
    // L1: an entry with no pause is one of three. Its prompt was never posted
    // (R47, R50 with its edit held, and R47-T; R24 is a sync-site case outside
    // the run model). Or it is past its expiry, and the next sweep closes it.
    // Or it is the pause shown when the Host terminal arrived, the terminal's
    // read threw, and the answer is not delivered yet.
    const posted = r.run.fake.applied.some(e => r.promptOf.get(e) === entry)
    const expired = entry.expiresAt !== null && Date.now() >= entry.expiresAt
    expect(
      // The shown-at-terminal term: the entry stays until the poll delivers the
      // answer or failRun ends the run (A1-6, X26).
      !posted ||
        expired ||
        (m.terminalSeen &&
          entry.requestId === m.shownAtTerminal &&
          m.terminalReadThrew &&
          !m.answerDelivered),
      `L1: entry ${entry.requestId} posted with no pause; terminalSeen=${m.terminalSeen} ` +
        `reads=${JSON.stringify([...r.reads.values()].map(x => [x.serial, x.kind, x.named?.requestId]))} ` +
        `edits=${JSON.stringify(r.run.fake.edits.map(e => [e.content.slice(0, 40), hasButtons(e.options), r.run.fake.applied.includes(e)]))}`
    ).toBe(true)
  }
  // R88 a: a run that is not done, holds no token and has no latch set keeps
  // a poll loop (a pending sleep; at rest no read or failRun is in flight).
  if (m.phase.kind === 'running' && !r.finalCommitted && !m.completionAnnounced) {
    expect(r.sleeps.pending).toBe(1)
  }
}

async function atRest(r: Real): Promise<void> {
  await settle()
  if (r.s.count() === 0) checkAtRest(r)
}

type Cmd = fc.AsyncCommand<Model, Real>

/**
 * Keeps a handler call's promise. Only a decision whose Host call throws may
 * reject: `handleApprovalCommand` rethrows it to its caller. Any other rejection
 * fails the run.
 */
const track = (r: Real, call: unknown, mayReject = false) => {
  r.pendingCalls.push(
    Promise.resolve(call).then(
      () => undefined,
      (err: unknown) => {
        if (!mayReject) r.unexpectedRejections.push(err)
      }
    )
  )
}

function fireSuspended(r: Real, requestId: string): void {
  r.issuingHandler = requestId
  try {
    track(r, r.run.suspended(requestId, stamp(r, requestId)))
  } finally {
    r.issuingHandler = undefined
  }
}

class Suspended implements Cmd {
  constructor(readonly requestId: string) {}
  check = (m: Readonly<Model>) => m.streamAlive
  async run(_m: Model, r: Real) {
    fireSuspended(r, this.requestId)
    await atRest(r)
  }
  toString = () => `Suspended(${this.requestId})`
}

/** A late `suspended` event for a request whose decision the Host accepted. */
class SuspendedAgain implements Cmd {
  constructor(readonly pick: number) {}
  check = (m: Readonly<Model>) => m.streamAlive && m.decidedIds.size > 0
  async run(m: Model, r: Real) {
    const decided = [...m.decidedIds]
    witness.suspendedAgainRuns += 1
    fireSuspended(r, decided[this.pick % decided.length] as string)
    await atRest(r)
  }
  toString = () => `SuspendedAgain(${this.pick})`
}

type PollKind = 'pending' | 'waitingNew' | 'waitingDecided' | 'completed' | 'throws'
class PollAnswer implements Cmd {
  constructor(
    readonly kind: PollKind,
    readonly pick: number
  ) {}
  check = (m: Readonly<Model>) => {
    if (m.terminalSeen) return false
    if (this.kind === 'waitingDecided') return m.decidedIds.size > 0
    if (this.kind === 'waitingNew') return IDS.some(id => !m.decidedIds.has(id))
    return true
  }
  async run(m: Model, r: Real) {
    if (this.kind === 'waitingNew' || this.kind === 'waitingDecided') {
      const ids =
        this.kind === 'waitingNew' ? IDS.filter(id => !m.decidedIds.has(id)) : [...m.decidedIds]
      r.answer = { kind: 'waiting', requestId: ids[this.pick % ids.length] as string }
    } else {
      r.answer = { kind: this.kind }
    }
  }
  toString = () => `PollAnswer(${this.kind}, ${this.pick})`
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

class Advance implements Cmd {
  constructor(readonly ms: number) {}
  check = () => true
  async run(m: Model, r: Real) {
    const atRestBefore = r.s.count() === 0
    if (atRestBefore) syncDone(r)
    const wasPaused = atRestBefore && m.phase.kind === 'paused'
    const reads = r.run.host.reads
    const cancels = r.run.rpc.cancelTask.mock.calls.length
    await vi.advanceTimersByTimeAsync(this.ms)
    if (wasPaused) {
      // K1 and F1: while the token is set the run reads nothing and cancels nothing.
      expect(r.run.host.reads).toBe(reads)
      expect(r.run.rpc.cancelTask.mock.calls.length).toBe(cancels)
    }
    if (atRestBefore) {
      // K2: one poll loop. Each loop waits on its held read, so one loop issues
      // at most one read however far the clock moves.
      expect(r.run.host.reads - reads).toBeLessThanOrEqual(1)
    }
    await atRest(r)
  }
  toString = () => `Advance(${this.ms})`
}

class Sweep implements Cmd {
  check = () => true
  async run(m: Model, r: Real) {
    const now = Date.now()
    const due = [...r.run.reader.pendingApprovals.values()].filter(
      e => e.expiresAt !== null && now >= e.expiresAt && e.decisionsInFlight === 0
    )
    const runDue = due.find(e => e.taskId === TASK_ID)
    syncDone(r)
    const wasFinal = m.phase.kind === 'done'
    if (runDue) {
      // F2: the expiry text never closes a request the Host accepted through
      // this Reader, unless a late event prompted it again (R39).
      if (m.decidedIds.has(runDue.requestId) && !r.repromptedAfterAccept.has(runDue.requestId)) {
        violation(r, `F2: sweep closes accepted ${runDue.requestId}`)
      }
      if (m.phase.kind === 'paused' && m.phase.requestId === runDue.requestId) {
        m.phase = { kind: 'running' }
      }
      if (!wasFinal) r.closeExpected = r.editsIssued
    }
    track(r, r.run.sweep())
    // L3: every expired, idle entry is dropped by the sweep.
    for (const e of due) {
      expect([...r.run.reader.pendingApprovals.values()]).not.toContain(e)
    }
    await atRest(r)
  }
  toString = () => 'Sweep'
}

class Decide implements Cmd {
  constructor(
    readonly command: '/approve' | '/deny',
    readonly outcome: Outcome
  ) {}
  check = () => true
  async run(_m: Model, r: Real) {
    r.nextOutcome = this.outcome
    track(r, r.run.decide(this.command), this.outcome === 'throws')
    await atRest(r)
  }
  toString = () => `Decide(${this.command}, ${this.outcome})`
}

type HostEventKind = 'tool_start' | 'tool_complete' | 'tool_progress' | 'llm_in_progress'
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

/** A progress block received from the stream: a staleness proof (C0). */
class HostEvent implements Cmd {
  constructor(readonly kind: HostEventKind) {}
  check = (m: Readonly<Model>) => m.streamAlive
  async run(m: Model, r: Real) {
    syncDone(r)
    const wasPaused = m.phase.kind === 'paused'
    const reads = r.run.host.reads
    const cancels = r.run.rpc.cancelTask.mock.calls.length
    const edits = r.run.fake.edits.length
    const entryBefore = runEntry(r)
    if (wasPaused) {
      recover(r)
      witness.hostEventRecoveries += 1
    }
    r.run.stream.options.onHostProgressEvent?.()
    if (wasPaused) {
      // F11: the recovery makes no channel edit and no Host call, and drops the
      // run's entry; R88 a at rest checks its single poll loop.
      expect(runEntry(r)).toBeUndefined()
      expect(r.run.fake.edits.length).toBe(edits)
      expect(r.run.host.reads).toBe(reads)
      expect(r.run.rpc.cancelTask.mock.calls.length).toBe(cancels)
    } else {
      // F12: the recovery runs only while the token is set.
      expect(runEntry(r)).toBe(entryBefore)
    }
    if (this.kind === 'tool_start' || this.kind === 'tool_complete') {
      r.run.stream.options.onProgress([PROGRESS_STEP])
    } else {
      r.run.stream.options.onActivity?.()
    }
    await atRest(r)
  }
  toString = () => `HostEvent(${this.kind})`
}

/** An `onProgress` call, as a flush makes it: never a staleness proof (R93). */
class Progress implements Cmd {
  check = (m: Readonly<Model>) => m.streamAlive
  async run(m: Model, r: Real) {
    const phase = m.phase
    const entryBefore = runEntry(r)
    r.run.stream.options.onProgress([PROGRESS_STEP])
    // F12: an onProgress call never runs the recovery.
    expect(runEntry(r)).toBe(entryBefore)
    expect(m.phase).toBe(phase)
    await atRest(r)
  }
  toString = () => 'Progress'
}

class Terminal implements Cmd {
  constructor(
    readonly status: 'completed' | 'failed' | 'cancelled',
    readonly reason?: string
  ) {}
  check = (m: Readonly<Model>) => m.streamAlive
  async run(m: Model, r: Real) {
    m.terminalSeen = true
    m.streamAlive = false
    m.shownAtTerminal = m.phase.kind === 'paused' ? m.phase.requestId : undefined
    m.terminalReadThrew = r.hostDown
    if (m.phase.kind === 'paused') m.phase = { kind: 'running' }
    // The Host's stored answer follows the terminal (X25).
    r.answer =
      this.status === 'completed' ? { kind: 'completed' } : { kind: 'ended', status: this.status }
    if (this.status === 'cancelled') r.terminalEnded = true
    else m.completionAnnounced = true
    track(r, r.run.terminal(this.status, this.reason))
    await atRest(r)
  }
  toString = () => `Terminal(${this.status}${this.reason ? `, ${this.reason}` : ''})`
}

class StreamError implements Cmd {
  constructor(readonly message: string) {}
  check = (m: Readonly<Model>) => m.streamAlive
  async run(m: Model, r: Real) {
    m.streamAlive = false
    track(r, r.run.stream.options.onError(this.message))
    await atRest(r)
  }
  toString = () => `StreamError(${this.message})`
}

/** The stream ends with no event: a Host restart or a dropped connection. */
class StreamDown implements Cmd {
  check = (m: Readonly<Model>) => m.streamAlive
  async run(m: Model, r: Real) {
    m.streamAlive = false
    await atRest(r)
  }
  toString = () => 'StreamDown'
}

class HostDown implements Cmd {
  constructor(readonly down: boolean) {}
  check = () => true
  async run(_m: Model, r: Real) {
    r.hostDown = this.down
  }
  toString = () => `HostDown(${this.down ? 'on' : 'off'})`
}

class PromptEdit implements Cmd {
  constructor(readonly fails: boolean) {}
  check = () => true
  async run(_m: Model, r: Real) {
    r.failNextPrompt = this.fails
  }
  toString = () => `PromptEdit(${this.fails ? 'fails' : 'succeeds'})`
}

const [A, B] = IDS

/**
 * Prefixes built from the commands above that reach the orderings random
 * draws rarely reach; the random tail follows each one.
 */
const PREFIXES: Record<string, () => Cmd[]> = {
  none: () => [],
  // X23: a failRun read is in flight when the Host accepts a decision. A failed
  // prompt edit leaves the entry with the token unset, so the loop reaches the
  // deadline while the user can still decide.
  failRunRace: () => [
    new PromptEdit(true),
    new Suspended(A),
    new Drain(),
    new Advance(DEADLINE + MIN),
    new Drain(),
    new Advance(31 * SECOND),
    new Decide('/approve', 'accepts'),
  ],
  // X22: the loop's read and a handler read both name a pause and resolve in
  // either order.
  readOrder: () => [new PollAnswer('waitingNew', 0), new Advance(31 * SECOND), new Suspended(B)],
  // X20: a handler read naming the pause is in flight when the Host accepts.
  decisionDuringRead: () => [
    new Suspended(A),
    new Drain(),
    new PollAnswer('waitingNew', 0),
    new Suspended(A),
    new Decide('/approve', 'accepts'),
  ],
}

function commands() {
  const requestId = fc.constantFrom(...IDS)
  const pick = fc.nat({ max: 5 })
  return fc.commands<Model, Real, false>(
    [
      requestId.map(id => new Suspended(id)),
      pick.map(p => new SuspendedAgain(p)),
      fc
        .tuple(
          fc.constantFrom<PollKind>(
            'pending',
            'waitingNew',
            'waitingDecided',
            'completed',
            'throws'
          ),
          pick
        )
        .map(([kind, p]) => new PollAnswer(kind, p)),
      fc.constant(new Release()),
      fc.constant(new Release()),
      fc.constant(new Drain()),
      fc
        .constantFrom(SECOND, 31 * SECOND, 5 * MIN, DEADLINE + MIN, 8 * DAY)
        .map(ms => new Advance(ms)),
      fc.constant(new Sweep()),
      fc
        .tuple(
          fc.constantFrom<'/approve' | '/deny'>('/approve', '/deny'),
          fc.constantFrom<Outcome>('accepts', 'refuses', 'transportFails', 'throws')
        )
        .map(([command, outcome]) => new Decide(command, outcome)),
      fc
        .constantFrom<HostEventKind>(
          'tool_start',
          'tool_complete',
          'tool_progress',
          'llm_in_progress'
        )
        .map(kind => new HostEvent(kind)),
      fc.constant(new Progress()),
      fc
        .constantFrom<
          [Terminal['status'], string | undefined]
        >(['completed', undefined], ['completed', 'approval_timeout'], ['failed', undefined], ['cancelled', undefined])
        .map(([status, reason]) => new Terminal(status, reason)),
      fc
        .constantFrom('Progress stream error', 'task_not_found_or_expired')
        .map(message => new StreamError(message)),
      fc.constant(new StreamDown()),
      fc.boolean().map(down => new HostDown(down)),
      fc.boolean().map(fails => new PromptEdit(fails)),
    ],
    { maxCommands: 30 }
  )
}

function newModel(): Model {
  return {
    phase: { kind: 'running' },
    answerDelivered: false,
    decisionAccepted: false,
    decidedIds: new Set(),
    decisionEpoch: 0,
    entryReadOrder: 0,
    terminalSeen: false,
    streamAlive: true,
    completionAnnounced: false,
    shownAtTerminal: undefined,
    terminalReadThrew: false,
  }
}

describe('approval pause model', () => {
  let realSetTimeout: typeof setTimeout

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    // Each seed counts its own witnesses.
    for (const name of Object.keys(witness) as (keyof typeof witness)[]) witness[name] = 0
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    // Counts the poll loop's pending sleeps (K2, R88): `src/main.ts` sets no
    // other timer of this length.
    realSetTimeout = globalThis.setTimeout
    const fakeSetTimeout = realSetTimeout
    globalThis.setTimeout = ((fn: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
      const owner = current
      if (ms !== POLL_SLEEP_MS || !owner) return fakeSetTimeout(fn, ms, ...rest)
      owner.pending += 1
      return fakeSetTimeout(() => {
        owner.pending -= 1
        fn(...rest)
      }, ms)
    }) as typeof setTimeout
    for (const key of Object.keys(witness) as Array<keyof typeof witness>) witness[key] = 0
  })

  afterEach(() => {
    globalThis.setTimeout = realSetTimeout
    current = undefined
    streams.length = 0
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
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
            const m = model

            // Epilogue: the Host is up and running, every held promise settles,
            // then the clock passes the poll deadline with the boundary
            // answering at once.
            if (!m.terminalSeen) r.answer = { kind: 'pending' }
            r.hostDown = false
            r.nextOutcome = 'accepts'
            await drain(r)
            checkAtRest(r)
            r.scheduled = false
            await Promise.allSettled(r.pendingCalls)
            await settle()
            checkAtRest(r)
            const wasPaused = m.phase.kind === 'paused'
            const reads = r.run.host.reads
            const cancels = r.run.rpc.cancelTask.mock.calls.length
            for (let minute = 0; minute <= 31; minute += 1) {
              await vi.advanceTimersByTimeAsync(MIN)
            }
            checkAtRest(r)
            // Past the deadline the run is quiet: no read, no channel output and
            // no poll loop (R88 b).
            const readsAfter = r.run.host.reads
            const outputsAfter = r.outputs.length
            await vi.advanceTimersByTimeAsync(5 * MIN)
            expect(r.run.host.reads).toBe(readsAfter)
            expect(r.outputs.length).toBe(outputsAfter)
            syncDone(r)
            if (wasPaused) {
              // K1 and F1 in steady state: an undecided prompt is never polled or
              // cancelled, and it stays on screen.
              witness.pausedEndings += 1
              expect(m.phase.kind).toBe('paused')
              expect(r.run.host.reads).toBe(reads)
              expect(r.run.rpc.cancelTask.mock.calls.length).toBe(cancels)
              expect(r.outputs.filter(o => o.status).at(-1)?.buttons).toBe(true)
            } else {
              witness.runningEndings += 1
              expect(r.sleeps.pending).toBe(0)
              // L2: after an accepted decision the run reaches a final message or
              // the 30-minute apology.
              // A1-5, R88 b (`C1-C5-r6.md:177`): a run latched by
              // `completionAnnounced` with no delivery ends with "Final response
              // is still syncing.", as at R.
              const r88b = m.completionAnnounced && !m.answerDelivered && m.phase.kind !== 'done'
              if (r88b) {
                witness.r88bEndings += 1
                const last = r.run.fake.edits.filter(e => e.messageId === r.statusMessageId).at(-1)
                expect(last?.content).toContain('Final response is still syncing.')
              } else if (m.decisionAccepted) {
                expect(m.phase.kind).toBe('done')
              }
            }
            // L1 and L3: once the approval's expiry has passed, the sweep closes
            // every prompt still on screen and drops its entry.
            await vi.advanceTimersByTimeAsync(8 * DAY)
            await r.run.sweep()
            await settle()
            expect(r.run.entryCount()).toBe(0)
            // The run's last write to the status message carries no buttons. The
            // provider may reject that write (R22, X18 log it), so the check reads
            // the edits the run issued, not the ones the channel applied.
            const lastStatus = r.run.fake.edits
              .filter(edit => edit.messageId === r.statusMessageId)
              .at(-1)
            expect(lastStatus ? hasButtons(lastStatus.options) : false).toBe(false)
            if (wasPaused) expect(lastStatus?.content).toBe(APPROVAL_EXPIRED_TEXT)
            checkAtRest(r)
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
    600_000
  )
})
