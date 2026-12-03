/**
 * #1515 model-based test of one progress run around approval pauses.
 *
 * A real ChannelReader run with mocks only at the boundary (the Host client,
 * the progress stream and the channel adapter). `fc.commands` drives the
 * stream, poll, decision, timer and sweep events; `fc.scheduler()` holds every
 * Host read, decision response and status edit, so their resolutions interleave
 * with later commands. The invariants are read from the boundary: the edits the
 * channel applied, the Host calls and the run's end.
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
const NOW = new Date('2026-12-01T10:00:00.000Z').getTime()
/**
 * The run timer is kept out of the model: the poll deadline ends a running run.
 * A timer delay above 2^31 - 1 ms fires at once, so the value stays below it.
 */
const RUN_TIMEOUT = 24 * DAY
const ANSWER = 'model-final-answer'
const IDS = ['req-model-a', 'req-model-b', 'req-model-c'] as const

type Answer =
  | { kind: 'pending' }
  | { kind: 'waiting'; requestId: string }
  | { kind: 'completed' }
  | { kind: 'throws' }
type Outcome = 'accepts' | 'refuses' | 'throws'

/** What the model knows: only what the commands did. */
interface Model {
  terminalSeen: boolean
  /**
   * The stream closes on a terminal or an error event and delivers nothing
   * after it (`src/progressClient.ts`, the terminal and error branches).
   */
  streamClosed: boolean
}

interface Real {
  run: Run
  s: fc.Scheduler
  /** False in the epilogue: the boundary then answers without the scheduler. */
  scheduled: boolean
  answer: Answer
  outcome: Outcome
  /** Status edits the channel applied and replies it sent, in order. */
  outputs: Array<{ content: string; buttons: boolean; status: boolean }>
  statusMessageId: string
  pendingCalls: Array<Promise<unknown>>
  unexpectedRejections: unknown[]
  /** Reads issued so far, in issue order; a read's serial is its position. */
  readsIssued: number
  /** The serial of the read whose answer was handed to the run last. */
  lastAnsweredRead: number
  /**
   * F7: the reads issued before the latest decision the Host accepted. An
   * answer from one of them must write no entry.
   */
  decisionCutoff: number
  /** Entries this run wrote from a read issued before an accepted decision. */
  staleEntries: Array<{ requestId: string; read: number; cutoff: number }>
  /** The serial of the read behind the run's current entry. */
  entryRead: number
  /** Entries written from a read issued before the read behind the entry they replaced. */
  olderEntries: Array<{ requestId: string; read: number; entryRead: number }>
  /** The clock when the Host last accepted a decision. */
  lastAcceptAt: number | undefined
  /** A Host terminal or stream error arrived after that decision. */
  hostEndedSinceAccept: boolean
  /** F10: apologies or cancels issued within the poll deadline of an accepted decision. */
  earlyEndings: Array<{ what: string; msAfterAccept: number }>
}

function hostAnswer(answer: Answer): HostAnswer {
  switch (answer.kind) {
    case 'pending':
      return pendingAnswer()
    case 'completed':
      return completedAnswer(ANSWER)
    case 'waiting':
      return {
        success: true,
        status: 'waiting_approval',
        approval: approvalPayload(answer.requestId, { expiresAt: Date.now() + 7 * DAY }),
      }
    case 'throws':
      throw new Error('host read failed')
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

async function setup(s: fc.Scheduler, channelType: ChannelType): Promise<Real> {
  const run = await startRun(ChannelReader, { channelType, runTimeoutMs: RUN_TIMEOUT })
  const r: Real = {
    run,
    s,
    scheduled: true,
    answer: { kind: 'pending' },
    outcome: 'accepts',
    outputs: [],
    statusMessageId: `${channelType}-bot-1`,
    pendingCalls: [],
    unexpectedRejections: [],
    readsIssued: 0,
    lastAnsweredRead: 0,
    decisionCutoff: 0,
    staleEntries: [],
    entryRead: 0,
    olderEntries: [],
    lastAcceptAt: undefined,
    hostEndedSinceAccept: false,
    earlyEndings: [],
  }
  // F10: an accepted decision makes the run the user's again and moves the poll
  // deadline, so until that deadline passes the run neither apologises for a
  // timeout nor cancels the task, unless the Host itself ends the run.
  const noteEnding = (what: string) => {
    if (r.lastAcceptAt === undefined || r.hostEndedSinceAccept) return
    const msAfterAccept = Date.now() - r.lastAcceptAt
    if (msAfterAccept < DEADLINE) r.earlyEndings.push({ what, msAfterAccept })
  }
  run.rpc.cancelTask.mockImplementation(async () => {
    noteEnding('cancelTask')
    return undefined
  })
  const rpc = run.rpc as unknown as Record<string, unknown>
  rpc.getTaskResult = vi.fn(() => {
    run.host.reads += 1
    r.readsIssued += 1
    const serial = r.readsIssued
    // The answer is the Host's state when the read is issued.
    let value: HostAnswer | Error
    try {
      value = hostAnswer(r.answer)
    } catch (err) {
      value = err as Error
    }
    return boundary(r, () => {
      // The run handles this answer in the microtasks that follow, before the
      // scheduler releases anything else.
      r.lastAnsweredRead = serial
      if (value instanceof Error) throw value
      return value
    })
  })
  // F7 at the entry write: deliverApprovalPrompt writes the entry synchronously
  // after the answer it renders.
  const entries = run.reader.pendingApprovals
  const setEntry = entries.set.bind(entries)
  entries.set = (key, value) => {
    if (value.taskId === TASK_ID && r.lastAnsweredRead <= r.decisionCutoff) {
      r.staleEntries.push({
        requestId: value.requestId,
        read: r.lastAnsweredRead,
        cutoff: r.decisionCutoff,
      })
    }
    // Never an older version over a newer one: an entry comes from a read
    // issued no earlier than the read behind the entry before it.
    if (value.taskId === TASK_ID) {
      if (r.lastAnsweredRead < r.entryRead) {
        r.olderEntries.push({
          requestId: value.requestId,
          read: r.lastAnsweredRead,
          entryRead: r.entryRead,
        })
      }
      r.entryRead = r.lastAnsweredRead
    }
    return setEntry(key, value)
  }
  const decision = () =>
    boundary(r, () => {
      if (r.outcome === 'throws') throw new Error('decision transport failed')
      // The run records an accepted decision before its next await (X20), so
      // every read issued until now predates it.
      if (r.outcome === 'accepts') {
        r.decisionCutoff = r.readsIssued
        r.lastAcceptAt = Date.now()
        r.hostEndedSinceAccept = false
      }
      return r.outcome === 'accepts'
        ? { success: true }
        : { success: false, error: 'approval refused' }
    })
  run.rpc.sendApproval.mockImplementation(decision)
  run.rpc.sendDenial.mockImplementation(decision)
  const adapter = run.fake.adapter as unknown as Record<string, unknown>
  const edit = adapter.editMessage as (...args: unknown[]) => Promise<void>
  adapter.editMessage = vi.fn((...args: unknown[]) => {
    if (String(args[2]).includes(TIMED_OUT_TEXT)) noteEnding('timeout apology')
    return boundary(r, async () => {
      await edit(...args)
      const [, messageId, content, options] = args as [string, string, string, never]
      r.outputs.push({
        content,
        buttons: hasButtons(options),
        status: messageId === r.statusMessageId,
      })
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

/**
 * The run shows an undecided prompt: the token is set (inferred at rest). The
 * token is set only when the prompt's own edit is applied, so the last status
 * edit the run issued must carry buttons and must be the one the channel
 * applied: a rejected prompt edit leaves the token unset and the poll running.
 */
function paused(m: Model, r: Real): boolean {
  const lastIssued = r.run.fake.edits.filter(edit => edit.messageId === r.statusMessageId).at(-1)
  const entry = r.run.entry()
  return Boolean(
    lastIssued &&
    hasButtons(lastIssued.options) &&
    r.run.fake.applied.includes(lastIssued) &&
    entry?.taskId === TASK_ID &&
    !m.terminalSeen
  )
}

function checkAtRest(r: Real): void {
  expect(r.unexpectedRejections).toEqual([])
  // F7: an answer read before an accepted decision writes no entry.
  expect(r.staleEntries).toEqual([])
  expect(r.olderEntries).toEqual([])
  // F10: no timeout apology or cancel within the deadline of an accepted decision.
  expect(r.earlyEndings).toEqual([])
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
}

type Cmd = fc.AsyncCommand<Model, Real>

/** Liveness witness: HostEvent commands that ran the F11 and L6 checks. */
let pausedHostEvents = 0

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

class Suspended implements Cmd {
  constructor(readonly requestId: string) {}
  check = (m: Readonly<Model>) => !m.streamClosed
  async run(_m: Model, r: Real) {
    track(r, r.run.suspended(this.requestId, Date.now() + 7 * DAY))
    await settle()
  }
  toString = () => `Suspended(${this.requestId})`
}

class SetAnswer implements Cmd {
  constructor(readonly answer: Answer) {}
  check = () => true
  async run(_m: Model, r: Real) {
    r.answer = this.answer
  }
  toString = () => `SetAnswer(${JSON.stringify(this.answer)})`
}

class Release implements Cmd {
  check = () => true
  async run(_m: Model, r: Real) {
    if (r.s.count() > 0) await r.s.waitNext(1)
    await settle()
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
    const atRest = r.s.count() === 0
    const wasPaused = atRest && paused(m, r)
    const reads = r.run.host.reads
    const cancels = r.run.rpc.cancelTask.mock.calls.length
    await vi.advanceTimersByTimeAsync(this.ms)
    if (wasPaused) {
      // K1 and F1: while the token is set the run reads nothing and cancels nothing.
      expect(r.run.host.reads).toBe(reads)
      expect(r.run.rpc.cancelTask.mock.calls.length).toBe(cancels)
    }
    if (atRest) {
      // K2: one poll loop. Each loop waits on its held read, so one loop issues
      // at most one read however far the clock moves.
      expect(r.run.host.reads - reads).toBeLessThanOrEqual(1)
    }
  }
  toString = () => `Advance(${this.ms})`
}

class Sweep implements Cmd {
  check = () => true
  async run(_m: Model, r: Real) {
    track(r, r.run.sweep())
    await settle()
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
    r.outcome = this.outcome
    track(r, r.run.decide(this.command), this.outcome === 'throws')
    await settle()
  }
  toString = () => `Decide(${this.command}, ${this.outcome})`
}

class HostEvent implements Cmd {
  check = (m: Readonly<Model>) => !m.streamClosed
  async run(m: Model, r: Real) {
    const wasPaused = r.s.count() === 0 && paused(m, r)
    const reads = r.run.host.reads
    const cancels = r.run.rpc.cancelTask.mock.calls.length
    const outputs = r.outputs.length
    r.run.stream.options.onHostProgressEvent?.()
    await settle()
    if (wasPaused) {
      pausedHostEvents += 1
      // F11 and L6: the event proves the Host is not paused. The recovery drops
      // the run's entry with no channel edit and no Host call, and one poll
      // loop reads again.
      expect(r.run.entry()).toBeUndefined()
      expect(r.outputs.length).toBe(outputs)
      expect(r.run.rpc.cancelTask.mock.calls.length).toBe(cancels)
      await vi.advanceTimersByTimeAsync(2_001)
      expect(r.run.host.reads).toBe(reads + 1)
    }
  }
  toString = () => 'HostEvent'
}

class Progress implements Cmd {
  check = (m: Readonly<Model>) => !m.streamClosed
  async run(_m: Model, r: Real) {
    r.run.stream.options.onProgress([
      {
        toolCallId: 'tc-model',
        toolName: 'shell_exec',
        displayName: 'Shell',
        intentSummary: 'Running a command',
        iteration: 1,
        stepIndex: 0,
        totalSteps: 1,
        state: 'running',
      },
    ])
    await settle()
  }
  toString = () => 'Progress'
}

class Terminal implements Cmd {
  constructor(
    readonly status: 'completed' | 'failed' | 'cancelled',
    readonly reason?: string
  ) {}
  check = (m: Readonly<Model>) => !m.streamClosed
  async run(m: Model, r: Real) {
    m.terminalSeen = true
    m.streamClosed = true
    r.hostEndedSinceAccept = true
    track(r, r.run.terminal(this.status, this.reason))
    await settle()
  }
  toString = () => `Terminal(${this.status}${this.reason ? `, ${this.reason}` : ''})`
}

class StreamError implements Cmd {
  constructor(readonly message: string) {}
  check = (m: Readonly<Model>) => !m.streamClosed
  async run(m: Model, r: Real) {
    m.streamClosed = true
    r.hostEndedSinceAccept = true
    track(r, r.run.stream.options.onError(this.message))
    await settle()
  }
  toString = () => `StreamError(${this.message})`
}

class PromptEditFails implements Cmd {
  check = () => true
  async run(_m: Model, r: Real) {
    r.run.fake.failNextEdit(new Error('edit rejected by the provider'))
  }
  toString = () => 'PromptEditFails'
}

const requestId = fc.constantFrom(...IDS)
const answers: fc.Arbitrary<Answer> = fc.oneof(
  fc.constant<Answer>({ kind: 'pending' }),
  requestId.map<Answer>(id => ({ kind: 'waiting', requestId: id })),
  fc.constant<Answer>({ kind: 'completed' }),
  fc.constant<Answer>({ kind: 'throws' })
)

function commands() {
  const suspended = requestId.map(id => new Suspended(id))
  const setAnswer = answers.map(a => new SetAnswer(a))
  const advance = fc
    .constantFrom(SECOND, 31 * SECOND, 5 * MIN, DEADLINE + MIN, 8 * DAY)
    .map(ms => new Advance(ms))
  const decide = fc
    .tuple(
      fc.constantFrom<'/approve' | '/deny'>('/approve', '/deny'),
      fc.constantFrom<Outcome>('accepts', 'refuses', 'throws')
    )
    .map(([command, outcome]) => new Decide(command, outcome))
  // Repeated entries weigh the choice toward the commands that interleave
  // reads, prompts and decisions; the run-ending commands stay rarer.
  return fc.commands<Model, Real, false>(
    [
      suspended,
      suspended,
      setAnswer,
      setAnswer,
      fc.constant(new Release()),
      fc.constant(new Release()),
      fc.constant(new Release()),
      fc.constant(new Release()),
      fc.constant(new Drain()),
      advance,
      advance,
      fc.constant(new Sweep()),
      decide,
      decide,
      fc.constant(new HostEvent()),
      fc.constant(new Progress()),
      fc
        .constantFrom<
          [Terminal['status'], string | undefined]
        >(['completed', undefined], ['completed', 'approval_timeout'], ['failed', undefined], ['cancelled', undefined])
        .map(([status, reason]) => new Terminal(status, reason)),
      fc
        .constantFrom('Progress stream error', 'task_not_found_or_expired')
        .map(message => new StreamError(message)),
      fc.constant(new PromptEditFails()),
    ],
    { maxCommands: 30 }
  )
}

describe('approval pause model', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })

  afterEach(() => {
    streams.length = 0
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('holds the run invariants under any order of events and resolutions', async () => {
    let runs = 0
    let pausedEndings = 0
    let runningEndings = 0
    pausedHostEvents = 0
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.constantFrom<ChannelType>('slack', 'teams', 'telegram'),
        commands(),
        async (s, channelType, cmds) => {
          vi.clearAllTimers()
          vi.setSystemTime(NOW)
          streams.length = 0
          let real: Real | undefined
          let model: Model | undefined
          await fc.asyncModelRun(async () => {
            model = { terminalSeen: false, streamClosed: false }
            real = await setup(s, channelType)
            return { model, real }
          }, cmds)
          if (!real || !model) throw new Error('the model run did not set up')
          const r = real

          // Epilogue: the Host waits, every held promise settles, then the
          // clock passes the poll deadline with the boundary answering at once.
          r.answer = { kind: 'pending' }
          r.outcome = 'accepts'
          await drain(r)
          checkAtRest(r)
          r.scheduled = false
          await Promise.allSettled(r.pendingCalls)
          await settle()
          const wasPaused = paused(model, r)
          const reads = r.run.host.reads
          const cancels = r.run.rpc.cancelTask.mock.calls.length
          for (let minute = 0; minute <= 31; minute += 1) {
            await vi.advanceTimersByTimeAsync(MIN)
          }
          checkAtRest(r)
          // Past the deadline the run is quiet: no read and no channel output.
          const readsAfter = r.run.host.reads
          const outputsAfter = r.outputs.length
          await vi.advanceTimersByTimeAsync(5 * MIN)
          expect(r.run.host.reads).toBe(readsAfter)
          expect(r.outputs.length).toBe(outputsAfter)
          if (wasPaused) {
            // K1 and F1 in steady state: an undecided prompt is never polled or
            // cancelled, and it stays on screen.
            pausedEndings += 1
            expect(r.run.host.reads).toBe(reads)
            expect(r.run.rpc.cancelTask.mock.calls.length).toBe(cancels)
            expect(r.outputs.filter(o => o.status).at(-1)?.buttons).toBe(true)
          } else {
            // R88: a run that holds no token is quiet past the deadline (above).
            runningEndings += 1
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
      { numRuns: 3000, seed: 1515 }
    )
    expect(runs).toBe(3000)
    // Liveness witnesses: both endings were reached.
    expect(pausedEndings).toBeGreaterThan(0)
    expect(runningEndings).toBeGreaterThan(0)
    expect(pausedHostEvents).toBeGreaterThan(0)
  }, 300_000)
})
