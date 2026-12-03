/**
 * Approval pause scenarios on a real ChannelReader run: while a prompt the
 * user has not decided is shown the run makes no Host read and no run-timer
 * cancel; reads issued before a decision, or before the current prompt, do
 * not re-show a prompt; a received Host progress event recovers a stale pause.
 *
 * Mocks only at the boundary: the Host client, the progress stream factory and
 * the channel adapter (a real TelegramAdapter over a mocked grammy `bot.api`
 * where the scenario names Telegram).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChannelAdapter } from '../src/types'
import {
  APPROVAL_EXPIRED_TEXT,
  type ChannelReaderClass,
  type HostAnswer,
  type Run,
  TASK_ID,
  TIMED_OUT_TEXT,
  approvalPayload,
  buildReader,
  channelMessage,
  completedAnswer,
  deferred,
  hasButtons,
  pendingAnswer,
  settle,
  startRun,
  streams,
  syncPrompt,
  waitingAnswer,
} from './approvalRunHarness'

const grammy = vi.hoisted(() => ({
  instances: [] as Array<{
    api: {
      sendMessage: ReturnType<typeof vi.fn>
      editMessageText: ReturnType<typeof vi.fn>
    }
  }>,
}))

vi.mock('grammy', () => ({
  Bot: vi.fn().mockImplementation(function () {
    const instance = {
      on: vi.fn(),
      catch: vi.fn(),
      start: vi.fn(function (opts?: {
        onStart?: (info: { username: string; id: number }) => void
      }) {
        opts?.onStart?.({ username: 'approval_bot', id: 880001 })
        return Promise.resolve()
      }),
      stop: vi.fn().mockResolvedValue(undefined),
      api: {
        sendMessage: vi.fn().mockResolvedValue({ message_id: 41 }),
        editMessageText: vi.fn().mockResolvedValue(true),
      },
    }
    grammy.instances.push(instance)
    return instance
  }),
  InputFile: vi.fn(function (data: unknown, filename?: string) {
    return { _data: data, filename }
  }),
}))

vi.mock('../src/progressClient', async () => {
  const harness = await import('./approvalRunHarness')
  return { createProgressStream: harness.fakeCreateProgressStream }
})

let ChannelReader: ChannelReaderClass
let TelegramAdapter: typeof import('../src/channels/telegram').TelegramAdapter
let RPCClient: typeof import('../src/rpcClient').RPCClient

beforeAll(async () => {
  process.env.CLERUM_DEV_MODE = 'true'
  process.env.CLERUM_TELEGRAM_STARTUP_STABILITY_MS = '0'
  process.env.CLERUM_TELEGRAM_SHUTDOWN_GRACE_MS = '0'
  ;({ ChannelReader } = await import('../src/main'))
  ;({ TelegramAdapter } = await import('../src/channels/telegram'))
  ;({ RPCClient } = await import('../src/rpcClient'))
})

const POLL = 2_000
const MIN = 60 * 1000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const NOW = new Date('2026-12-01T10:00:00.000Z').getTime()
/** The poll deadline of a run (RESULT_POLL_FALLBACK_TIMEOUT_MS). */
const DEADLINE = 30 * MIN
const A = 'approval-A'
const B = 'approval-B'
const EXP_A = NOW + 7 * DAY
const EXP_B = NOW + 6 * DAY
const ANSWER = 'The tool ran and the report is ready.'
const BEFORE_DECISION = 'Ignoring an approval prompt read before the decision'
const BEFORE_PROMPT = 'Ignoring an approval prompt read before the current prompt'
const APPROVED = 'Approved. Processing...'
const DENIED = 'Denied. The tool will not be executed.'
const SYNCING = 'Final response is still syncing.'
const GENERIC_PROMPT = 'requires approval. Reply'

type Logs = {
  error: ReturnType<typeof vi.spyOn>
  log: ReturnType<typeof vi.spyOn>
  warn: ReturnType<typeof vi.spyOn>
}

function jsonLines(
  spy: { mock: { calls: unknown[][] } },
  msg: string
): Array<Record<string, unknown>> {
  return spy.mock.calls
    .map(call => call[0])
    .filter((line): line is string => typeof line === 'string' && line.startsWith('{'))
    .map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(line => line.msg === msg)
}

function textLines(spy: { mock: { calls: unknown[][] } }, text: string): number {
  return spy.mock.calls.filter(call => typeof call[0] === 'string' && call[0].includes(text)).length
}

function apologies(run: Run): number {
  return run.fake.editTexts().filter(text => text.includes(TIMED_OUT_TEXT)).length
}

function delivered(run: Run): boolean {
  return (
    run.fake.editTexts().some(text => text.includes(ANSWER)) ||
    run.fake.sent.some(sent => sent.content.includes(ANSWER))
  )
}

function noReplyContains(run: Run, text: string): void {
  for (const sent of run.fake.sent) expect(sent.content).not.toContain(text)
}

/** The read count rises on each of the next `times` poll intervals. */
async function expectReadsRising(run: Pick<Run, 'host'>, times = 2): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    const before = run.host.reads
    await vi.advanceTimersByTimeAsync(POLL)
    expect(run.host.reads).toBeGreaterThan(before)
  }
}

async function expectReadsConstant(run: Pick<Run, 'host'>, ms: number): Promise<void> {
  const before = run.host.reads
  await vi.advanceTimersByTimeAsync(ms)
  expect(run.host.reads).toBe(before)
}

/** A later poll answers `completed` and the answer reaches the chat. */
async function expectDeliveredByPoll(run: Run): Promise<void> {
  run.host.answer = () => completedAnswer(ANSWER)
  await vi.advanceTimersByTimeAsync(2 * POLL)
  expect(delivered(run)).toBe(true)
}

/** A run that read the Host once, then paused on `requestId` through `onSuspended`. */
async function pausedRun(
  requestId = A,
  expiresAt: number = EXP_A,
  options: Parameters<typeof startRun>[1] = {}
): Promise<Run> {
  const run = await startRun(ChannelReader, options)
  await vi.advanceTimersByTimeAsync(POLL)
  expect(run.host.reads).toBeGreaterThan(0)
  run.host.answer = () => waitingAnswer(requestId, { expiresAt })
  await run.suspended(requestId, expiresAt)
  expect(hasButtons(run.fake.lastEdit()?.options)).toBe(true)
  expect(run.entry()?.requestId).toBe(requestId)
  run.host.answer = pendingAnswer
  return run
}

/** A run that read once, then had its loop read held (the loop waits on it). */
async function runWithHeldLoopRead(options: Parameters<typeof startRun>[1] = {}) {
  const run = await startRun(ChannelReader, options)
  await vi.advanceTimersByTimeAsync(POLL)
  const held = run.host.holdNext()
  await vi.advanceTimersByTimeAsync(POLL)
  expect(run.host.reads).toBe(2)
  return { run, held }
}

/** Advances to the poll interval right before the deadline, every read `pending`. */
async function runNearDeadline(options: Parameters<typeof startRun>[1] = {}) {
  const run = await startRun(ChannelReader, options)
  await vi.advanceTimersByTimeAsync(DEADLINE - POLL)
  expect(run.host.reads).toBeGreaterThan(800)
  return run
}

function hostEvent(run: Run): void {
  const signal = run.stream.options.onHostProgressEvent
  if (!signal) throw new Error('the run did not wire onHostProgressEvent')
  signal()
}

function onError(run: Run, error: string): Promise<void> {
  return run.stream.options.onError(error) as unknown as Promise<void>
}

function clickWithToken(run: Run, actionToken: string): Promise<void> {
  return run.reader.handleApprovalCommand(
    channelMessage('slack', '/approve'),
    '/approve',
    actionToken
  )
}

const STEP = {
  toolCallId: 'call-1',
  toolName: 'shell_exec',
  displayName: 'Shell',
  intentSummary: 'list the files',
  iteration: 1,
  stepIndex: 0,
  totalSteps: 1,
  state: 'running' as const,
}

describe('approval pause', () => {
  let logs: Logs

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    grammy.instances.length = 0
    logs = {
      error: vi.spyOn(console, 'error').mockImplementation(() => undefined),
      log: vi.spyOn(console, 'log').mockImplementation(() => undefined),
      warn: vi.spyOn(console, 'warn').mockImplementation(() => undefined),
    }
  })

  afterEach(() => {
    streams.length = 0
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('a run timer that fires as the pause starts does not cancel', async () => {
    const run = await startRun(ChannelReader, { runTimeoutMs: 1_000 })
    run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })

    // The run timer fires before the first poll; its read answers the pause.
    await vi.advanceTimersByTimeAsync(1_000)
    expect(run.host.reads).toBe(1)
    expect(run.fake.promptEdits()).toHaveLength(1)
    expect(hasButtons(run.fake.lastEdit()?.options)).toBe(true)

    await vi.advanceTimersByTimeAsync(DEADLINE + MIN)
    expect(run.host.reads).toBe(1)
    expect(run.rpc.cancelTask).not.toHaveBeenCalled()
    expect(apologies(run)).toBe(0)
    expect(hasButtons(run.fake.lastEdit()?.options)).toBe(true)
    expect(run.entry()?.requestId).toBe(A)
  })

  it('a pause that starts on the deadline read keeps the stream open', async () => {
    const run = await startRun(ChannelReader)
    run.host.answer = () =>
      Date.now() >= NOW + DEADLINE ? waitingAnswer(A, { expiresAt: EXP_A }) : pendingAnswer()

    await vi.advanceTimersByTimeAsync(DEADLINE)
    expect(run.fake.promptEdits()).toHaveLength(1)
    expect(run.stream.close).not.toHaveBeenCalled()
    expect(run.rpc.cancelTask).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(10 * MIN)
    expect(run.stream.close).not.toHaveBeenCalled()
    expect(hasButtons(run.fake.lastEdit()?.options)).toBe(true)

    run.host.answer = () => completedAnswer(ANSWER)
    await run.terminal('completed')
    expect(delivered(run)).toBe(true)
  })

  it('does not poll during a pause', async () => {
    const run = await pausedRun()

    await expectReadsConstant(run, 2 * HOUR)

    await run.decide('/approve')
    await expectReadsRising(run)
  })

  it.each(['/approve', '/deny'] as const)(
    'restarts polling after approve and after deny (%s)',
    async command => {
      const run = await pausedRun()
      await expectReadsConstant(run, 10 * MIN)

      await run.decide(command)

      await expectDeliveredByPoll(run)
      expect(run.stream.options.onProgress).toBeDefined()
    }
  )

  it.each([
    ['a generic stream error', 'socket hang up'],
    ['task_not_found_or_expired whose reconcile read throws', 'task_not_found_or_expired'],
  ])('a stream error during a pause leaves the prompt: %s', async (_name, error) => {
    const run = await pausedRun()
    const edits = run.fake.edits.length
    const reads = run.host.reads
    run.host.answer = () => {
      throw new Error('host unreachable')
    }

    await onError(run, error)

    expect(run.fake.edits).toHaveLength(edits)
    expect(hasButtons(run.fake.lastEdit()?.options)).toBe(true)
    expect(jsonLines(logs.error, 'progress_stream_failed')).toHaveLength(1)
    expect(run.host.reads).toBe(error === 'socket hang up' ? reads : reads + 1)
  })

  it('delivers the answer when the host completes a paused run', async () => {
    const run = await pausedRun()
    await expectReadsConstant(run, 10 * MIN)

    // Another caller decided; the stored answer is not written yet when the
    // terminal's read is served, so the fallback loop delivers it (R10).
    await run.terminal('completed')
    expect(run.fake.lastEdit()?.content).toBe(SYNCING)

    await expectDeliveredByPoll(run)
  })

  it('telegram delivers through the poll when the stream is silent', async () => {
    const run = await startRun(ChannelReader, { channelType: 'telegram' })
    await vi.advanceTimersByTimeAsync(POLL)
    expect(run.host.reads).toBeGreaterThan(0)

    await expectDeliveredByPoll(run)
  })

  describe('a failed prompt edit keeps R’s ending', () => {
    async function failedPrompt() {
      const run = await startRun(ChannelReader)
      await vi.advanceTimersByTimeAsync(POLL)
      run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
      run.fake.failNextEdit(new Error('chat.update failed'))
      await run.suspended(A, EXP_A)
      expect(run.fake.promptEdits()).toHaveLength(1)
      expect(jsonLines(logs.error, 'status_edit_failed')).toHaveLength(1)
      expect(jsonLines(logs.error, 'approval_prompt_edit_failed')).toEqual([
        expect.objectContaining({ taskId: 'task-pause', requestId: A }),
      ])
      await expectReadsRising(run, 3)
      return run
    }

    it('apologises and cancels once at the deadline', async () => {
      const run = await failedPrompt()

      await vi.advanceTimersByTimeAsync(DEADLINE - 10_000)
      expect(apologies(run)).toBe(0)
      await vi.advanceTimersByTimeAsync(MIN)
      expect(apologies(run)).toBe(1)
      expect(run.rpc.cancelTask).toHaveBeenCalledTimes(1)
    })

    it('a typed /approve reaches sendApproval', async () => {
      const run = await failedPrompt()

      await run.decide('/approve')

      expect(run.rpc.sendApproval).toHaveBeenCalledTimes(1)
      expect(run.rpc.sendApproval.mock.calls[0]?.[1]).toBe(A)
    })

    describe('on a real TelegramAdapter', () => {
      async function telegramRun(failure: '429' | 'disconnected') {
        const telegram = new TelegramAdapter()
        await telegram.connect({ telegramBotToken: ['880001', 'fake-approval-bot'].join(':') })
        const bot = grammy.instances[0]
        if (!bot) throw new Error('the adapter did not create a bot')
        const ctx = buildReader(ChannelReader, [telegram as ChannelAdapter])
        const message = channelMessage('telegram', 'run the tool')
        const before = streams.length
        await ctx.reader.handleMessageWithProgress(message, telegram as ChannelAdapter)
        await settle()
        const stream = streams[before]
        if (!stream) throw new Error('the run did not open a progress stream')
        expect(bot.api.sendMessage).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(POLL)
        expect(ctx.host.reads).toBe(1)

        if (failure === '429') {
          bot.api.editMessageText.mockRejectedValue(
            Object.assign(new Error('Too Many Requests: retry after 5'), { error_code: 429 })
          )
        } else {
          await telegram.disconnect()
        }
        ctx.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
        await (stream.options.onSuspended({
          taskId: 'task-pause',
          requestId: A,
          toolName: 'shell_exec',
          displayName: 'Shell',
          reason: 'approval_required',
          expiresAt: EXP_A,
        }) as unknown as Promise<void>)

        const editFailures = jsonLines(logs.error, 'status_edit_failed')
        expect(editFailures).toHaveLength(1)
        expect(jsonLines(logs.error, 'approval_prompt_edit_failed')).toEqual([
          expect.objectContaining({ taskId: 'task-pause', requestId: A }),
        ])
        if (failure === '429') {
          expect(bot.api.editMessageText).toHaveBeenCalledTimes(1)
          expect(jsonLines(logs.error, 'telegram_edit_failed')).toHaveLength(1)
        } else {
          expect(bot.api.editMessageText).not.toHaveBeenCalled()
          expect(editFailures[0]).toMatchObject({ message: 'telegram_not_connected' })
        }
        await expectReadsRising(ctx, 3)
        return { ctx, bot }
      }

      it.each(['429', 'disconnected'] as const)(
        'the prompt edit fails (%s): the loop polls and the deadline apologises once',
        async failure => {
          const { ctx, bot } = await telegramRun(failure)

          await vi.advanceTimersByTimeAsync(DEADLINE - 10_000)
          expect(ctx.rpc.cancelTask).not.toHaveBeenCalled()
          await vi.advanceTimersByTimeAsync(MIN)

          expect(ctx.rpc.cancelTask).toHaveBeenCalledTimes(1)
          if (failure === '429') {
            // The apology edit fails as well, so it arrives as a new message (R67).
            const sends = bot.api.sendMessage.mock.calls.map(call => String(call[1]))
            expect(sends.filter(text => text.includes(TIMED_OUT_TEXT))).toHaveLength(1)
          } else {
            expect(jsonLines(logs.error, 'terminal_status_failed')).toEqual([
              expect.objectContaining({ message: 'telegram_not_connected' }),
            ])
          }
        }
      )

      it('a typed /approve reaches sendApproval after a failed prompt edit', async () => {
        const { ctx } = await telegramRun('429')

        await ctx.reader.handleApprovalCommand(channelMessage('telegram', '/approve'), '/approve')

        expect(ctx.rpc.sendApproval).toHaveBeenCalledTimes(1)
        expect(ctx.rpc.sendApproval.mock.calls[0]?.[1]).toBe(A)
      })
    })
  })

  describe('a failRun that overlaps the prompt edit waits for its outcome', () => {
    type ReadOutcome = 'waiting' | 'pending' | 'throws'

    function answerFor(outcome: ReadOutcome): () => HostAnswer {
      if (outcome === 'waiting') return () => waitingAnswer(A, { expiresAt: EXP_A })
      if (outcome === 'pending') return pendingAnswer
      return () => {
        throw new Error('host unreachable')
      }
    }

    const RUN_TIMEOUT = 1_500

    /**
     * Run timer: the prompt edit is held; the loop's answer at 2 s arms a run
     * timer shorter than the poll interval (R52), which starts failRun with its
     * own read at 3.5 s, before the next loop read.
     */
    async function timerOverHeldPrompt(outcome: ReadOutcome) {
      const run = await startRun(ChannelReader, { runTimeoutMs: RUN_TIMEOUT })
      run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
      const gate = run.fake.holdNextEdit()
      const handling = run.suspended(A, EXP_A)
      await settle()
      await vi.advanceTimersByTimeAsync(POLL)
      const reads = run.host.reads
      run.host.answer = answerFor(outcome)
      await vi.advanceTimersByTimeAsync(RUN_TIMEOUT)
      // failRun made its read.
      expect(run.host.reads).toBe(reads + 1)
      return { run, gate, handling }
    }

    it.each(['waiting', 'pending', 'throws'] as const)(
      'the run timer, read answers %s, the edit succeeds',
      async outcome => {
        const { run, gate, handling } = await timerOverHeldPrompt(outcome)

        gate.resolve()
        await handling
        await settle()

        expect(run.rpc.cancelTask).not.toHaveBeenCalled()
        expect(apologies(run)).toBe(0)
        expect(hasButtons(run.fake.lastEdit()?.options)).toBe(true)
        expect(run.fake.promptEdits()).toHaveLength(1)
        await expectReadsConstant(run, 10 * RUN_TIMEOUT)
        expect(run.rpc.cancelTask).not.toHaveBeenCalled()
      }
    )

    it('the run timer, read answers pending, the edit fails: apology and cancel', async () => {
      const { run, gate, handling } = await timerOverHeldPrompt('pending')

      gate.reject(new Error('chat.update failed'))
      await handling
      await settle()

      expect(apologies(run)).toBe(1)
      expect(run.rpc.cancelTask).toHaveBeenCalledTimes(1)
    })

    it.each(['waiting', 'pending', 'throws'] as const)(
      'the deadline, read answers %s, the edit succeeds',
      async outcome => {
        const run = await runNearDeadline()
        run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
        const gate = run.fake.holdNextEdit()
        const handling = run.suspended(A, EXP_A)
        await settle()
        const reads = run.host.reads
        run.host.answer = answerFor(outcome)
        await vi.advanceTimersByTimeAsync(POLL)
        expect(run.host.reads).toBe(reads + 1)

        gate.resolve()
        await handling
        await settle()

        expect(run.rpc.cancelTask).not.toHaveBeenCalled()
        expect(apologies(run)).toBe(0)
        expect(hasButtons(run.fake.lastEdit()?.options)).toBe(true)
        expect(run.stream.close).not.toHaveBeenCalled()
        await expectReadsConstant(run, 5 * MIN + POLL)
      }
    )
  })

  describe('a stream error that overlaps the prompt edit does not replace the prompt', () => {
    async function heldPrompt() {
      const run = await startRun(ChannelReader)
      await vi.advanceTimersByTimeAsync(POLL)
      run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
      const gate = run.fake.holdNextEdit()
      const handling = run.suspended(A, EXP_A)
      await settle()
      run.host.answer = pendingAnswer
      return { run, gate, handling }
    }

    it.each(['socket hang up', 'task_not_found_or_expired'])(
      '%s, then the edit succeeds',
      async error => {
        const { run, gate, handling } = await heldPrompt()

        const erroring = onError(run, error)
        await settle()
        gate.resolve()
        await handling
        await erroring

        expect(jsonLines(logs.error, 'progress_stream_failed')).toHaveLength(1)
        expect(hasButtons(run.fake.lastEdit()?.options)).toBe(true)
        for (const text of run.fake.editTexts()) {
          expect(text).not.toContain('Lost connection')
          expect(text).not.toContain('Still processing')
        }
      }
    )

    it('task_not_found_or_expired whose reconcile read throws, then the edit succeeds', async () => {
      const { run, gate, handling } = await heldPrompt()
      run.host.answer = () => {
        throw new Error('host unreachable')
      }

      const erroring = onError(run, 'task_not_found_or_expired')
      await settle()
      gate.resolve()
      await handling
      await erroring

      expect(jsonLines(logs.error, 'task_reconcile_failed')).toHaveLength(1)
      expect(hasButtons(run.fake.lastEdit()?.options)).toBe(true)
      for (const text of run.fake.editTexts()) expect(text).not.toContain('Still processing')
      expect(run.entry()?.requestId).toBe(A)
    })

    it('a generic error, then the edit fails: "Lost connection" appears', async () => {
      const { run, gate, handling } = await heldPrompt()

      const erroring = onError(run, 'socket hang up')
      await settle()
      gate.reject(new Error('chat.update failed'))
      await handling
      await erroring

      expect(jsonLines(logs.error, 'progress_stream_failed')).toHaveLength(1)
      expect(run.fake.lastEdit()?.content).toContain('Lost connection')
    })
  })

  describe('no pause starts after a Host terminal', () => {
    it('a completed terminal whose read throws, during the prompt edit', async () => {
      const run = await startRun(ChannelReader)
      await vi.advanceTimersByTimeAsync(POLL)
      run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
      const gate = run.fake.holdNextEdit()
      const handling = run.suspended(A, EXP_A)
      await settle()
      run.host.answer = () => {
        throw new Error('host unreachable')
      }

      const terminal = run.terminal('completed')
      await settle()
      gate.resolve()
      await handling
      await terminal

      expect(jsonLines(logs.error, 'terminal_result_fetch_failed')).toHaveLength(1)
      await expectReadsRising(run)
      await expectDeliveredByPoll(run)
    })

    it('a waiting_approval answer first seen after a completed terminal', async () => {
      const run = await startRun(ChannelReader)
      await vi.advanceTimersByTimeAsync(POLL)
      run.host.answer = () => {
        throw new Error('host unreachable')
      }
      await run.terminal('completed')

      run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
      await vi.advanceTimersByTimeAsync(POLL)
      // X26 (OD-X26): no prompt starts after a Host terminal, so the late
      // waiting_approval answer posts no prompt; the poll still delivers.
      expect(run.fake.promptEdits()).toHaveLength(0)

      await expectReadsRising(run)
      expect(run.fake.promptEdits()).toHaveLength(0)
      await expectDeliveredByPoll(run)
    })
  })

  it('a typed decision during the prompt edit is acknowledged once', async () => {
    const run = await startRun(ChannelReader)
    await vi.advanceTimersByTimeAsync(POLL)
    run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
    const gate = run.fake.holdNextEdit()
    const handling = run.suspended(A, EXP_A)
    await settle()
    run.host.answer = pendingAnswer

    const deciding = run.decide('/approve')
    await settle()
    gate.resolve()
    await handling
    await deciding

    expect(run.rpc.sendApproval).toHaveBeenCalledTimes(1)
    expect(run.fake.lastEdit()?.content).toBe(APPROVED)
    expect(run.fake.editTexts().filter(text => text === APPROVED)).toHaveLength(1)
    await expectReadsRising(run)
    await expectDeliveredByPoll(run)
  })

  describe('a failRun read that rejects after the pause starts leaves the prompt', () => {
    async function rejectAfterPrompt(
      run: Run,
      held: { read: () => { reject: (e: unknown) => void } }
    ) {
      run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
      await run.suspended(A, EXP_A)
      const edits = run.fake.edits.length
      expect(hasButtons(run.fake.lastEdit()?.options)).toBe(true)

      held.read().reject(new Error('host unreachable'))
      await settle()

      expect(jsonLines(logs.error, 'result_poll_failed').length).toBeGreaterThan(0)
      expect(run.fake.edits).toHaveLength(edits)
      expect(run.rpc.cancelTask).not.toHaveBeenCalled()
      expect(run.entry()?.requestId).toBe(A)
    }

    it('before the deadline (run timer)', async () => {
      const { run, held } = await runWithHeldLoopRead()
      // The run timer starts failRun, which joins the held read.
      await vi.advanceTimersByTimeAsync(5 * MIN)
      await rejectAfterPrompt(run, held)
    })

    it('at the deadline', async () => {
      const run = await runNearDeadline()
      const held = run.host.holdNext()
      await vi.advanceTimersByTimeAsync(POLL)
      await rejectAfterPrompt(run, held)
      expect(run.stream.close).not.toHaveBeenCalled()
    })
  })

  it('telegram keeps a waiting approval, does not poll during it and delivers by poll after the decision', async () => {
    const run = await pausedRun(A, EXP_A, { channelType: 'telegram' })
    const edits = run.fake.edits.length

    await expectReadsConstant(run, DEADLINE + MIN)
    expect(run.rpc.cancelTask).not.toHaveBeenCalled()
    expect(run.fake.edits).toHaveLength(edits)
    expect(hasButtons(run.fake.lastEdit()?.options)).toBe(true)
    expect(apologies(run)).toBe(0)
    expect(run.entry()?.requestId).toBe(A)

    await run.decide('/approve')
    expect(run.rpc.sendApproval).toHaveBeenCalledTimes(1)
    await expectReadsRising(run)
    await expectDeliveredByPoll(run)
  })

  describe('a close while the prompt is not confirmed ends the run', () => {
    function expectClosedOnce(run: Run): void {
      const closes = run.fake.edits.filter(edit => edit.content === APPROVAL_EXPIRED_TEXT)
      expect(closes).toHaveLength(1)
      expect(run.fake.lastEdit()?.content).toBe(APPROVAL_EXPIRED_TEXT)
      expect(hasButtons(run.fake.lastEdit()?.options)).toBe(false)
      // The chat shows the close: no prompt edit is applied after it.
      expect(run.fake.lastApplied()?.content).toBe(APPROVAL_EXPIRED_TEXT)
      // Only the status message was ever sent; no reply follows the close.
      expect(run.fake.sent).toHaveLength(1)
      expect(run.entryCount()).toBe(0)
      expect(run.rpc.cancelTask).not.toHaveBeenCalled()
    }

    it('(i) an approval_timeout terminal during the held prompt edit', async () => {
      const run = await startRun(ChannelReader)
      await vi.advanceTimersByTimeAsync(POLL)
      run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
      const gate = run.fake.holdNextEdit()
      const handling = run.suspended(A, EXP_A)
      await settle()
      expect(run.host.reads).toBeGreaterThan(0)

      const terminal = run.terminal('completed', 'approval_timeout')
      await settle()
      gate.resolve()
      await handling
      await terminal
      const reads = run.host.reads

      expectClosedOnce(run)
      await vi.advanceTimersByTimeAsync(10 * MIN)
      expect(run.host.reads).toBe(reads)
      expectClosedOnce(run)
    })

    it.each([
      ['waiting_approval for the id', () => waitingAnswer(A, { expiresAt: NOW + 10 * MIN })],
      ['completed', () => completedAnswer(ANSWER)],
    ])('(ii) a failed prompt edit, the sweep, then a held read answers %s', async (_n, late) => {
      const expiresAt = NOW + 10 * MIN
      const run = await startRun(ChannelReader)
      await vi.advanceTimersByTimeAsync(POLL)
      run.host.answer = () => waitingAnswer(A, { expiresAt })
      run.fake.failNextEdit(new Error('chat.update failed'))
      await run.suspended(A, expiresAt)
      await vi.advanceTimersByTimeAsync(8 * MIN)
      const held = run.host.holdNext()
      await vi.advanceTimersByTimeAsync(POLL)
      const reads = run.host.reads
      await vi.advanceTimersByTimeAsync(2 * MIN)
      expect(Date.now()).toBeGreaterThanOrEqual(expiresAt)

      await run.sweep()
      held.read().resolve(late())
      await settle()

      expect(run.host.reads).toBe(reads)
      expectClosedOnce(run)
      expect(delivered(run)).toBe(false)
      await vi.advanceTimersByTimeAsync(10 * MIN)
      expect(run.host.reads).toBe(reads)
    })
  })

  it('a sweep that meets a queued prompt edit closes after it', async () => {
    const expiresAt = NOW + 5 * MIN
    const run = await startRun(ChannelReader)
    await vi.advanceTimersByTimeAsync(POLL)
    run.host.answer = () => waitingAnswer(A, { expiresAt })
    const gate = run.fake.holdNextEdit()
    const handling = run.suspended(A, expiresAt)
    await settle()
    run.host.answer = pendingAnswer
    await vi.advanceTimersByTimeAsync(5 * MIN)

    const sweeping = run.sweep()
    await settle()
    gate.resolve()
    await sweeping
    await handling

    // Applied in this order: the queued prompt first, then the close over it.
    const lastTwo = run.fake.applied.slice(-2)
    expect(hasButtons(lastTwo[0]?.options)).toBe(true)
    expect(lastTwo[1]?.content).toBe(APPROVAL_EXPIRED_TEXT)
    expect(hasButtons(lastTwo[1]?.options)).toBe(false)
    expect(run.entryCount()).toBe(0)
    const reads = run.host.reads
    await vi.advanceTimersByTimeAsync(10 * MIN)
    expect(run.host.reads).toBe(reads)
    expect(run.fake.lastEdit()?.content).toBe(APPROVAL_EXPIRED_TEXT)
  })

  describe.each([
    ['T-X20-a · /approve', '/approve' as const, APPROVED],
    ['T-X20-b · /deny', '/deny' as const, DENIED],
  ])('%s with a poll read in flight does not re-show the prompt (R855)', (_n, command, ack) => {
    it('drops the held answer and delivers by poll with the stream down', async () => {
      const { run, held } = await runWithHeldLoopRead()
      run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
      await run.suspended(A, EXP_A)
      run.host.answer = pendingAnswer
      await run.decide(command)
      const reads = run.host.reads

      held.read().resolve(waitingAnswer(A, { expiresAt: EXP_A }))
      await settle()

      expect(textLines(logs.log, BEFORE_DECISION)).toBe(1)
      expect(run.fake.promptEdits()).toHaveLength(1)
      expect(run.fake.lastEdit()?.content).toBe(ack)
      expect(run.entryCount()).toBe(0)
      expect(run.host.reads).toBe(reads)
      await expectReadsRising(run)
      expect(run.rpc.cancelTask).not.toHaveBeenCalled()
      await expectDeliveredByPoll(run)
    })
  })

  describe('T-X20-e · onSuspended’s read across /approve does not re-show the decided prompt (R855 e; T-X724-f)', () => {
    it.each([
      ['waiting_approval for that id (T-X724-f)', 'waiting'],
      ['pending (T-X724-f′1)', 'pending'],
      ['a rejection (T-X724-f′2)', 'reject'],
    ] as const)('the held handler read answers %s', async (_n, outcome) => {
      const run = await startRun(ChannelReader)
      await vi.advanceTimersByTimeAsync(POLL)
      run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
      const held = run.host.holdNext()
      const handling = run.suspended(A, EXP_A)
      await settle()
      const reads = run.host.reads
      await vi.advanceTimersByTimeAsync(POLL) // the poll posts the prompt
      expect(run.fake.promptEdits()).toHaveLength(1)
      run.host.answer = pendingAnswer
      await run.decide('/approve')

      if (outcome === 'waiting') held.read().resolve(waitingAnswer(A, { expiresAt: EXP_A }))
      else if (outcome === 'pending') held.read().resolve(pendingAnswer())
      else held.read().reject(new Error('host unreachable'))
      await handling

      expect(run.host.reads).toBe(reads + 1)
      expect(textLines(logs.log, BEFORE_DECISION)).toBe(1)
      expect(run.fake.promptEdits()).toHaveLength(1)
      expect(run.entryCount()).toBe(0)
      await expectReadsRising(run)
      await expectDeliveredByPoll(run)
    })
  })

  describe('a late suspended event for a decided request is corrected by the next Host event', () => {
    async function lateEventAfterDecision(late: (h: ReturnType<Run['host']['holdNext']>) => void) {
      const run = await pausedRun()
      await run.decide('/approve')
      const reads = run.host.reads
      const held = run.host.holdNext()
      const handling = run.suspended(A, EXP_A)
      await settle()
      expect(run.host.reads).toBe(reads + 1)
      late(held)
      await handling
      // R39 a: the generic prompt for the decided id is posted and the token set.
      expect(run.fake.promptEdits()).toHaveLength(2)
      expect(run.entry()?.requestId).toBe(A)
      await expectReadsConstant(run, 10 * MIN)
      return run
    }

    const lateAnswers = [
      ['pending', (h: ReturnType<Run['host']['holdNext']>) => h.read().resolve(pendingAnswer())],
      [
        'completed',
        (h: ReturnType<Run['host']['holdNext']>) => h.read().resolve(completedAnswer(ANSWER)),
      ],
      [
        'a rejection',
        (h: ReturnType<Run['host']['holdNext']>) => h.read().reject(new Error('host unreachable')),
      ],
    ] as const

    it.each(lateAnswers)('(R39 a) its read answers %s; a tool_start recovers', async (_n, late) => {
      const run = await lateEventAfterDecision(late)

      hostEvent(run)
      await expectReadsRising(run)
      expect(run.entryCount()).toBe(0)
      await expectDeliveredByPoll(run)
    })

    it('(R39 a, stream lost) with no further event the sweep closes the prompt at expiresAt', async () => {
      const run = await lateEventAfterDecision(h => h.read().resolve(pendingAnswer()))

      await vi.advanceTimersByTimeAsync(EXP_A - Date.now())
      await run.sweep()

      expect(run.fake.lastEdit()?.content).toBe(APPROVAL_EXPIRED_TEXT)
      expect(run.entryCount()).toBe(0)
    })

    it('(R39 b) its read names another request B: B is prompted with the read’s expiry', async () => {
      const run = await pausedRun()
      await run.decide('/approve')
      const held = run.host.holdNext()
      const handling = run.suspended(A, EXP_A)
      await settle()

      held.read().resolve(waitingAnswer(B, { expiresAt: EXP_B }))
      await handling

      const prompt = run.fake.lastEdit()
      expect(hasButtons(prompt?.options)).toBe(true)
      expect(prompt?.content).toContain(`requires approval for ${B}`)
      expect(run.entry()).toMatchObject({ requestId: B, expiresAt: EXP_B })
      await run.decide('/approve')
      expect(run.rpc.sendApproval).toHaveBeenCalledTimes(2)
      expect(run.rpc.sendApproval.mock.calls[1]?.[1]).toBe(B)
    })
  })

  describe('T-X20-c · a re-pause read issued after /approve shows the prompt (R855 c)', () => {
    it.each([
      ['the same request id (T-X724-c1)', A],
      ['a new request id (T-X724-c2)', B],
    ])('%s', async (_n, requestId) => {
      const run = await pausedRun()
      const firstToken = run.entry()?.actionToken
      await run.decide('/approve')

      const expiresAt = NOW + 3 * DAY
      run.host.answer = () => waitingAnswer(requestId, { expiresAt })
      await vi.advanceTimersByTimeAsync(POLL)

      expect(run.fake.promptEdits()).toHaveLength(2)
      expect(hasButtons(run.fake.lastEdit()?.options)).toBe(true)
      const entry = run.entry()
      expect(entry).toMatchObject({ requestId, expiresAt })
      expect(entry?.actionToken).not.toBe(firstToken)
      expect(textLines(logs.log, BEFORE_DECISION)).toBe(0)
      await expectReadsConstant(run, 2 * HOUR)

      run.host.answer = pendingAnswer
      await run.decide('/approve')
      expect(run.rpc.sendApproval.mock.calls[1]?.[1]).toBe(requestId)
      await expectReadsRising(run)
    })
  })

  describe('a run-timer read that spans the decision', () => {
    async function timerReadAcrossApprove(answer: HostAnswer) {
      const { run, held } = await runWithHeldLoopRead()
      await vi.advanceTimersByTimeAsync(5 * MIN) // the run timer starts failRun
      run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
      await run.suspended(A, EXP_A)
      run.host.answer = pendingAnswer
      await run.decide('/approve')

      held.read().resolve(answer)
      await settle()

      expect(run.fake.promptEdits()).toHaveLength(1)
      expect(run.entryCount()).toBe(0)
      expect(apologies(run)).toBe(0)
      expect(run.fake.lastEdit()?.content).toBe(APPROVED)
      expect(run.rpc.cancelTask).not.toHaveBeenCalled()
      await expectReadsRising(run)
      return run
    }

    it('(i) the read answers waiting_approval for the decided id', async () => {
      const run = await timerReadAcrossApprove(waitingAnswer(A, { expiresAt: EXP_A }))
      expect(textLines(logs.log, BEFORE_DECISION)).toBe(1)
      await expectDeliveredByPoll(run)
    })

    it('(ii) the read answers pending', async () => {
      const run = await timerReadAcrossApprove(pendingAnswer())
      await expectDeliveredByPoll(run)
    })

    it('(ii) with no Host answer, the run timer fires runTimeoutMs after the decision', async () => {
      const run = await timerReadAcrossApprove(pendingAnswer())
      const stuck = run.host.holdNext()
      await vi.advanceTimersByTimeAsync(5 * MIN + POLL)
      expect(apologies(run)).toBe(0)

      stuck.read().resolve(pendingAnswer())
      await settle()
      expect(apologies(run)).toBe(1)
      expect(run.rpc.cancelTask).toHaveBeenCalledTimes(1)
    })

    it('(iii) the loop called failRun at the deadline and its read spans the approve', async () => {
      const run = await runNearDeadline()
      const held = run.host.holdNext()
      await vi.advanceTimersByTimeAsync(POLL) // failRun at the deadline
      run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
      await run.suspended(A, EXP_A)
      run.host.answer = pendingAnswer
      await run.decide('/approve')
      const reads = run.host.reads

      held.read().resolve(waitingAnswer(A, { expiresAt: EXP_A }))
      await settle()

      expect(run.fake.promptEdits()).toHaveLength(1)
      expect(run.entryCount()).toBe(0)
      expect(apologies(run)).toBe(0)
      expect(run.stream.close).not.toHaveBeenCalled()
      expect(run.rpc.cancelTask).not.toHaveBeenCalled()
      await expectReadsRising(run)
      expect(run.host.reads).toBeGreaterThan(reads)
      await expectDeliveredByPoll(run)
    })
  })

  it('a completed terminal that joins a pre-decision read still delivers', async () => {
    const { run, held } = await runWithHeldLoopRead()
    run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
    await run.suspended(A, EXP_A)
    run.host.answer = pendingAnswer
    await run.decide('/approve')
    const reads = run.host.reads

    const terminal = run.terminal('completed')
    await settle()
    expect(run.host.reads).toBe(reads) // the terminal joined the held read
    held.read().resolve(waitingAnswer(A, { expiresAt: EXP_A }))
    await terminal

    expect(textLines(logs.log, BEFORE_DECISION)).toBe(1)
    expect(run.fake.promptEdits()).toHaveLength(1)
    const texts = run.fake.editTexts()
    expect(texts.at(-2)).toBe(APPROVED)
    expect(texts.at(-1)).toBe(SYNCING)
    expect(run.entryCount()).toBe(0)
    await expectReadsRising(run)
    await expectDeliveredByPoll(run)
  })

  describe('a prompt for another request id clears the token', () => {
    async function overwrite(edit: 'fails' | 'succeeds') {
      const run = await pausedRun()
      await expectReadsConstant(run, 10 * MIN)
      const reads = run.host.reads
      run.host.answer = () => waitingAnswer(B, { expiresAt: EXP_B })
      if (edit === 'fails') run.fake.failNextEdit(new Error('chat.update failed'))

      await run.suspended(B, EXP_B)

      expect(run.host.reads).toBe(reads + 1)
      expect(run.entry()?.requestId).toBe(B)
      return run
    }

    it('(i) B’s prompt edit fails: the loop polls and the deadline apologises once', async () => {
      const run = await overwrite('fails')
      await expectReadsRising(run, 3)

      await vi.advanceTimersByTimeAsync(DEADLINE - 3 * POLL - 10_000)
      expect(apologies(run)).toBe(0)
      await vi.advanceTimersByTimeAsync(MIN)
      expect(apologies(run)).toBe(1)
      expect(run.rpc.cancelTask).toHaveBeenCalledTimes(1)
    })

    it('(i) B’s prompt edit fails: a typed /approve reaches sendApproval for B', async () => {
      const run = await overwrite('fails')
      await expectReadsRising(run)

      await run.decide('/approve')
      expect(run.rpc.sendApproval.mock.calls[0]?.[1]).toBe(B)
    })

    it('(ii) B’s prompt edit succeeds', async () => {
      const run = await overwrite('succeeds')

      const prompt = run.fake.lastEdit()
      expect(hasButtons(prompt?.options)).toBe(true)
      expect(prompt?.content).toContain(`requires approval for ${B}`)
      await expectReadsConstant(run, 2 * HOUR)
    })
  })

  it.each([
    ['/approve', 'sendApproval'],
    ['/deny', 'sendDenial'],
  ] as const)(
    'T-X20-e-order · %s records the decision before its first await after the RPC (R855 e; T-X724-e)',
    async (command, call) => {
      const { run, held } = await runWithHeldLoopRead()
      run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
      await run.suspended(A, EXP_A)
      run.host.answer = pendingAnswer
      const ackGate = run.fake.holdNextEdit()

      const deciding = run.decide(command)
      await settle()
      expect(run.rpc[call]).toHaveBeenCalledTimes(1)
      held.read().resolve(waitingAnswer(A, { expiresAt: EXP_A }))
      await settle()

      // The acknowledgement edit is still pending here.
      expect(run.fake.lastEdit()?.content).toBe(command === '/approve' ? APPROVED : DENIED)
      expect(textLines(logs.log, BEFORE_DECISION)).toBe(1)
      expect(run.fake.promptEdits()).toHaveLength(1)
      expect(run.entryCount()).toBe(0)
      ackGate.resolve()
      await deciding
      expect(run.fake.promptEdits()).toHaveLength(1)
    }
  )

  it('a stream error that joins a pre-decision read does not re-show the prompt', async () => {
    const { run, held } = await runWithHeldLoopRead()
    run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
    await run.suspended(A, EXP_A)
    run.host.answer = pendingAnswer
    await run.decide('/approve')
    const reads = run.host.reads

    const erroring = onError(run, 'task_not_found_or_expired')
    await settle()
    expect(run.host.reads).toBe(reads) // the reconcile joined the held read
    held.read().resolve(waitingAnswer(A, { expiresAt: EXP_A }))
    await erroring

    expect(jsonLines(logs.error, 'progress_stream_failed')).toHaveLength(1)
    expect(textLines(logs.log, BEFORE_DECISION)).toBe(1)
    expect(run.fake.promptEdits()).toHaveLength(1)
    for (const text of run.fake.editTexts()) {
      expect(text).not.toContain('Still processing')
      expect(text).not.toContain('Lost connection')
    }
    expect(run.entryCount()).toBe(0)
    await expectReadsRising(run)
    await expectDeliveredByPoll(run)
  })

  describe('T-X20-d · a poll read in flight that answers a real re-pause is shown by the next read (R855 d)', () => {
    async function expectBPromptedByNextPoll(run: Run): Promise<void> {
      expect(textLines(logs.log, BEFORE_DECISION)).toBe(1)
      expect(run.fake.promptEdits()).toHaveLength(1)
      expect(run.entryCount()).toBe(0)

      run.host.answer = () => waitingAnswer(B, { expiresAt: EXP_B })
      await vi.advanceTimersByTimeAsync(POLL)
      expect(run.fake.promptEdits()).toHaveLength(2)
      expect(hasButtons(run.fake.lastEdit()?.options)).toBe(true)
      expect(run.entry()).toMatchObject({ requestId: B, expiresAt: EXP_B })
      await expectReadsConstant(run, 2 * HOUR)
      expect(textLines(logs.log, BEFORE_DECISION)).toBe(1)
      await run.decide('/approve')
      expect(run.rpc.sendApproval.mock.calls.at(-1)?.[1]).toBe(B)
    }

    it('T-X20-d · the loop read answers B', async () => {
      const { run, held } = await runWithHeldLoopRead()
      run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
      await run.suspended(A, EXP_A)
      run.host.answer = pendingAnswer
      await run.decide('/approve')

      held.read().resolve(waitingAnswer(B, { expiresAt: EXP_B }))
      await settle()

      await expectBPromptedByNextPoll(run)
    })

    it('T-X20-d′ · onSuspended’s read of a new id across /approve is shown by the next poll (R855 e3)', async () => {
      const run = await pausedRun()
      const held = run.host.holdNext()
      const handling = run.suspended(B, NOW + DAY)
      await settle()
      await run.decide('/approve')

      held.read().resolve(waitingAnswer(B, { expiresAt: EXP_B }))
      await handling

      await expectBPromptedByNextPoll(run)
    })
  })

  describe('T-X20-f · a pre-decision read that resolves after the next pause is prompted leaves that prompt', () => {
    async function expectBStays(run: Run, held: ReturnType<Run['host']['holdNext']>) {
      run.host.answer = () => waitingAnswer(B, { expiresAt: EXP_B })
      await run.suspended(B, EXP_B)
      const entryB = run.entry()
      expect(entryB?.requestId).toBe(B)
      const edits = run.fake.edits.length
      const reads = run.host.reads

      held.read().resolve(waitingAnswer(A, { expiresAt: EXP_A }))
      await settle()

      expect(run.host.reads).toBe(reads)
      expect(textLines(logs.log, BEFORE_DECISION)).toBe(1)
      expect(run.fake.edits).toHaveLength(edits)
      expect(run.entry()).toBe(entryB)
      expect(run.entry()?.actionToken).toBe(entryB?.actionToken)
      expect(run.rpc.cancelTask).not.toHaveBeenCalled()
      await expectReadsConstant(run, 2 * HOUR)
      await run.decide('/approve')
      expect(run.rpc.sendApproval.mock.calls.at(-1)?.[1]).toBe(B)
    }

    it('the held read is a loop read', async () => {
      const { run, held } = await runWithHeldLoopRead()
      run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
      await run.suspended(A, EXP_A)
      run.host.answer = pendingAnswer
      await run.decide('/approve')

      await expectBStays(run, held)
    })

    it('the held read is a suspended handler read', async () => {
      const run = await startRun(ChannelReader)
      await vi.advanceTimersByTimeAsync(POLL)
      run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
      const held = run.host.holdNext()
      const handling = run.suspended(A, EXP_A)
      await settle()
      await vi.advanceTimersByTimeAsync(POLL) // the poll posts A
      expect(run.fake.promptEdits()).toHaveLength(1)
      run.host.answer = pendingAnswer
      await run.decide('/approve')

      await expectBStays(run, held)
      await handling
    })
  })

  describe('a late suspended event for a decided request leaves the next prompt', () => {
    async function bPromptedByPoll() {
      const run = await startRun(ChannelReader)
      run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
      await vi.advanceTimersByTimeAsync(POLL)
      expect(run.entry()?.requestId).toBe(A)
      await run.decide('/approve')
      run.host.answer = () => waitingAnswer(B, { expiresAt: EXP_B })
      await vi.advanceTimersByTimeAsync(POLL)
      expect(run.entry()?.requestId).toBe(B)
      await expectReadsConstant(run, 10 * MIN)
      return run
    }

    it.each([
      ['B’s read released first; A’s read names B', 'B-first', 'waiting'],
      ['A’s read released first; A’s read names B', 'A-first', 'waiting'],
      ['B’s read released first; (a) A’s read answers pending', 'B-first', 'pending'],
      ['A’s read released first; (a) A’s read answers pending', 'A-first', 'pending'],
    ] as const)('%s', async (_n, order, aAnswer) => {
      const run = await bPromptedByPoll()
      const entryB = run.entry()
      const edits = run.fake.edits.length
      const reads = run.host.reads
      const heldA = run.host.holdNext()
      const handlingA = run.suspended(A, EXP_A)
      const heldB = run.host.holdNext()
      const handlingB = run.suspended(B, EXP_B)
      await settle()
      expect(run.host.reads).toBe(reads + 2)

      const releaseA = () =>
        aAnswer === 'waiting'
          ? heldA.read().resolve(waitingAnswer(B, { expiresAt: EXP_B }))
          : heldA.read().resolve(pendingAnswer())
      const releaseB = () => heldB.read().resolve(waitingAnswer(B, { expiresAt: EXP_B }))
      if (order === 'B-first') {
        releaseB()
        await handlingB
        releaseA()
        await handlingA
      } else {
        releaseA()
        await handlingA
        releaseB()
        await handlingB
      }

      expect(run.fake.edits).toHaveLength(edits)
      expect(run.entry()).toBe(entryB)
      expect(run.entry()?.requestId).toBe(B)
      await expectReadsConstant(run, 2 * HOUR)
      expect(run.host.reads).toBe(reads + 2)
      expect(run.rpc.cancelTask).not.toHaveBeenCalled()
      await run.decide('/approve')
      expect(run.rpc.sendApproval.mock.calls.at(-1)?.[1]).toBe(B)
    })
  })

  describe('a read older than the current prompt does not replace it', () => {
    async function expectOldReadDropped(run: Run, held: ReturnType<Run['host']['holdNext']>) {
      const entryB = run.entry()
      expect(entryB?.requestId).toBe(B)
      const edits = run.fake.edits.length

      held.read().resolve(waitingAnswer(A, { expiresAt: EXP_A }))
      await settle()

      expect(textLines(logs.log, BEFORE_PROMPT)).toBe(1)
      expect(run.fake.edits).toHaveLength(edits)
      expect(run.entry()).toBe(entryB)
      await expectReadsConstant(run, 2 * HOUR)
      await run.decide('/approve')
      expect(run.rpc.sendApproval.mock.calls.at(-1)?.[1]).toBe(B)
    }

    it('(R82) a loop read held from before A’s prompt', async () => {
      const { run, held } = await runWithHeldLoopRead()
      run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
      await run.suspended(A, EXP_A)
      run.host.answer = () => waitingAnswer(B, { expiresAt: EXP_B })
      await run.suspended(B, EXP_B)

      await expectOldReadDropped(run, held)
    })

    it('(R82, R77) the read of a second suspended(A) handler', async () => {
      const run = await pausedRun()
      run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
      const held = run.host.holdNext()
      const handling = run.suspended(A, EXP_A)
      await settle()
      run.host.answer = () => waitingAnswer(B, { expiresAt: EXP_B })
      await run.suspended(B, EXP_B)

      await expectOldReadDropped(run, held)
      await handling
    })

    it('(R87, loop read) a held loop read that names B before suspended(B) is handled', async () => {
      const { run, held } = await runWithHeldLoopRead()
      run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
      await run.suspended(A, EXP_A)
      const edits = run.fake.edits.length

      held.read().resolve(waitingAnswer(B, { expiresAt: EXP_B }))
      await settle()
      expect(textLines(logs.log, BEFORE_PROMPT)).toBe(1)
      expect(run.fake.edits).toHaveLength(edits)
      expect(run.entry()?.requestId).toBe(A)

      run.host.answer = () => waitingAnswer(B, { expiresAt: EXP_B })
      await run.suspended(B, EXP_B)
      expect(run.entry()?.requestId).toBe(B)
      expect(hasButtons(run.fake.lastEdit()?.options)).toBe(true)
      await run.decide('/approve')
      expect(run.rpc.sendApproval.mock.calls.at(-1)?.[1]).toBe(B)
    })

    it('(R87, handler read) a second suspended(A) whose read names B prompts B with the read’s expiry', async () => {
      const expiresB = NOW + 2 * DAY
      const run = await pausedRun()
      const held = run.host.holdNext()
      const handling = run.suspended(A, EXP_A)
      await settle()

      held.read().resolve(waitingAnswer(B, { expiresAt: expiresB }))
      await handling

      expect(textLines(logs.log, BEFORE_PROMPT)).toBe(0)
      expect(run.fake.lastEdit()?.content).toContain(`requires approval for ${B}`)
      expect(run.entry()).toMatchObject({ requestId: B, expiresAt: expiresB })
      await vi.advanceTimersByTimeAsync(expiresB - Date.now())
      await run.sweep()
      expect(run.fake.lastEdit()?.content).toBe(APPROVAL_EXPIRED_TEXT)
    })
  })

  describe('a failRun read that rejects after a decision leaves the run', () => {
    async function rejectAfterApprove(
      run: Run,
      held: ReturnType<Run['host']['holdNext']>
    ): Promise<void> {
      run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
      await run.suspended(A, EXP_A)
      run.host.answer = pendingAnswer
      await run.decide('/approve')
      expect(run.rpc.sendApproval).toHaveBeenCalledTimes(1)
      const edits = run.fake.edits.length

      held.read().reject(new Error('host unreachable'))
      await settle()

      expect(jsonLines(logs.error, 'result_poll_failed').length).toBeGreaterThan(0)
      expect(run.fake.edits).toHaveLength(edits)
      expect(run.fake.lastEdit()?.content).toBe(APPROVED)
      expect(run.rpc.cancelTask).not.toHaveBeenCalled()
      await expectReadsRising(run)
      await expectDeliveredByPoll(run)
    }

    it('before the poll deadline', async () => {
      const { run, held } = await runWithHeldLoopRead()
      await vi.advanceTimersByTimeAsync(5 * MIN) // the run timer starts failRun
      await rejectAfterApprove(run, held)
    })

    it('after the poll deadline', async () => {
      const run = await runNearDeadline()
      const held = run.host.holdNext()
      await vi.advanceTimersByTimeAsync(POLL)
      await rejectAfterApprove(run, held)
    })
  })

  describe('a deadline failRun that returns without ending the run keeps the loop', () => {
    it('(R88 a) a progress event during its read, then the read rejects', async () => {
      const run = await runNearDeadline()
      const held = run.host.holdNext()
      await vi.advanceTimersByTimeAsync(POLL) // failRun at the deadline
      const reads = run.host.reads

      run.stream.options.onProgress([STEP])
      held.read().reject(new Error('host unreachable'))
      await settle()

      expect(jsonLines(logs.error, 'result_poll_failed')).toHaveLength(1)
      expect(run.fake.lastEdit()?.content).toContain(TIMED_OUT_TEXT)
      expect(run.stream.close).not.toHaveBeenCalled()
      await expectReadsRising(run)
      expect(run.host.reads).toBeGreaterThan(reads)
      await expectDeliveredByPoll(run)
    })

    it('(R88 b i) a latched completion with the Host still pending ends the loop at the deadline', async () => {
      const run = await startRun(ChannelReader)
      await vi.advanceTimersByTimeAsync(POLL)
      await run.terminal('completed')
      expect(run.fake.lastEdit()?.content).toBe(SYNCING)
      const closes = run.stream.close.mock.calls.length
      await vi.advanceTimersByTimeAsync(DEADLINE - 2 * POLL)
      expect(run.host.reads).toBeGreaterThan(800)
      const reads = run.host.reads

      await vi.advanceTimersByTimeAsync(POLL)

      expect(run.host.reads).toBe(reads)
      expect(run.stream.close.mock.calls.length).toBe(closes + 1)
      await expectReadsConstant(run, 10 * MIN)
    })

    it('(R88 b ii) a completed terminal’s delivery in flight at the deadline delivers', async () => {
      const run = await runNearDeadline()
      const held = run.host.holdNext()
      const terminal = run.terminal('completed')
      await settle()
      const reads = run.host.reads

      await vi.advanceTimersByTimeAsync(POLL) // the deadline

      expect(run.host.reads).toBe(reads)
      expect(run.stream.close).toHaveBeenCalled()
      held.read().resolve(completedAnswer(ANSWER))
      await terminal
      expect(delivered(run)).toBe(true)
      await expectReadsConstant(run, 10 * MIN)
    })
  })

  describe('a Host progress event received during a stale pause recovers the run', () => {
    type Event = 'tool_start' | 'tool_complete' | 'tool_progress' | 'llm_in_progress'

    /** What the stream does for a received block: the signal, then a flush or activity. */
    function receive(run: Run, event: Event): void {
      hostEvent(run)
      if (event === 'tool_progress' || event === 'llm_in_progress') {
        run.stream.options.onActivity?.()
      }
    }

    it.each(['tool_start', 'tool_complete', 'tool_progress', 'llm_in_progress'] as const)(
      '%s',
      async event => {
        const run = await pausedRun()
        await expectReadsConstant(run, DEADLINE + MIN)
        const edits = run.fake.edits.length

        receive(run, event)

        expect(run.fake.edits).toHaveLength(edits)
        expect(run.entryCount()).toBe(0)
        await expectReadsRising(run)
        expect(run.rpc.cancelTask).not.toHaveBeenCalled()
        run.stream.options.onProgress([STEP])
        await settle()
        expect(run.fake.lastEdit()?.content).toContain('⏳ Processing your request...')
        expect(hasButtons(run.fake.lastEdit()?.options)).toBe(false)
        await expectDeliveredByPoll(run)
      }
    )

    it('(R76) after a decision the real rpcClient failed to send', async () => {
      const run = await pausedRun()
      const fetchMock = vi.fn(async () => {
        throw new TypeError('fetch failed')
      })
      vi.stubGlobal('fetch', fetchMock)
      const real = new RPCClient('http://mcp-host.test')
      run.rpc.sendApproval.mockImplementationOnce(((...args: unknown[]) =>
        real.sendApproval(...(args as Parameters<typeof real.sendApproval>))) as never)
      await run.decide('/approve')
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(run.entry()?.requestId).toBe(A)
      await expectReadsConstant(run, 10 * MIN)

      receive(run, 'tool_start')

      expect(run.entryCount()).toBe(0)
      await expectReadsRising(run)
      expect(run.rpc.cancelTask).not.toHaveBeenCalled()
      await expectDeliveredByPoll(run)
      await vi.advanceTimersByTimeAsync(EXP_A - Date.now())
      await run.sweep()
      expect(run.fake.editTexts()).not.toContain(APPROVAL_EXPIRED_TEXT)
    })

    it('a second event after the recovery changes nothing more', async () => {
      const run = await pausedRun()
      receive(run, 'tool_start')
      await vi.advanceTimersByTimeAsync(POLL)

      receive(run, 'tool_complete')
      const reads = run.host.reads
      await vi.advanceTimersByTimeAsync(5 * POLL)

      // One loop: one read per interval.
      expect(run.host.reads).toBe(reads + 5)
    })
  })

  describe('a progress event that arrives before the decision response does not disturb the decision', () => {
    async function heldApproval() {
      const run = await pausedRun()
      const response = deferred<{ success: boolean; error?: string }>()
      run.rpc.sendApproval.mockImplementationOnce(() => response.promise)
      const deciding = run.decide('/approve')
      await settle()
      expect(run.rpc.sendApproval).toHaveBeenCalledTimes(1)
      expect(run.entry()?.decisionsInFlight).toBe(1)
      return { run, response, deciding }
    }

    async function expectOneAcknowledgement(run: Run): Promise<void> {
      expect(run.fake.editTexts().filter(text => text === APPROVED)).toHaveLength(1)
      noReplyContains(run, 'No pending approval found')
      expect(run.rpc.cancelTask).not.toHaveBeenCalled()
      expect(run.entryCount()).toBe(0)
      const reads = run.host.reads
      await vi.advanceTimersByTimeAsync(5 * POLL)
      expect(run.host.reads).toBe(reads + 5)
      await expectDeliveredByPoll(run)
    }

    it('the event first, then an accepted response', async () => {
      const { run, response, deciding } = await heldApproval()
      hostEvent(run)
      response.resolve({ success: true })
      await deciding
      await expectOneAcknowledgement(run)
    })

    it('the event first, then a refused response: the next poll prompts A again', async () => {
      const { run, response, deciding } = await heldApproval()
      hostEvent(run)
      response.resolve({ success: false, error: 'approval refused' })
      await deciding

      expect(
        run.fake.sent.filter(s => s.content === 'Failed to send approval: approval refused')
      ).toHaveLength(1)
      run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
      await vi.advanceTimersByTimeAsync(POLL)
      expect(run.fake.promptEdits()).toHaveLength(2)
      expect(hasButtons(run.fake.lastEdit()?.options)).toBe(true)
    })

    it('the response first, then the event', async () => {
      const { run, response, deciding } = await heldApproval()
      response.resolve({ success: true })
      await deciding
      hostEvent(run)
      await expectOneAcknowledgement(run)
    })
  })

  describe('a false proof inside the Host’s stored answer re-posts the prompt and polling stops', () => {
    async function promptedByPoll() {
      const run = await startRun(ChannelReader)
      run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
      await vi.advanceTimersByTimeAsync(POLL)
      expect(run.fake.promptEdits()).toHaveLength(1)
      return run
    }

    async function expectRePosted(run: Run, firstToken: string): Promise<void> {
      await vi.advanceTimersByTimeAsync(POLL)
      expect(run.fake.promptEdits()).toHaveLength(2)
      expect(hasButtons(run.fake.lastEdit()?.options)).toBe(true)
      const entry = run.entry()
      expect(entry?.requestId).toBe(A)
      expect(entry?.actionToken).not.toBe(firstToken)
      await expectReadsConstant(run, 2 * HOUR)
      expect(run.rpc.cancelTask).not.toHaveBeenCalled()

      await clickWithToken(run, firstToken)
      expect(run.fake.sent.at(-1)?.content).toContain('No pending approval found')
      await clickWithToken(run, entry?.actionToken ?? '')
      expect(run.rpc.sendApproval).toHaveBeenCalledTimes(1)
      expect(run.rpc.sendApproval.mock.calls[0]?.[1]).toBe(A)
    }

    const proofs = [
      ['a received tool_start', 'event'],
      ['(R81 b) a suspended event for another id whose read rejects', 'suspended'],
    ] as const

    async function prove(run: Run, proof: (typeof proofs)[number][1]): Promise<void> {
      if (proof === 'event') {
        hostEvent(run)
        return
      }
      const reads = run.host.reads
      run.host.answer = () => {
        throw new Error('host unreachable')
      }
      await run.suspended(B, EXP_B)
      expect(run.host.reads).toBe(reads + 1)
      run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
    }

    it.each(proofs)('%s', async (_n, proof) => {
      const run = await promptedByPoll()
      const firstToken = run.entry()?.actionToken ?? ''

      await prove(run, proof)

      await expectRePosted(run, firstToken)
    })

    it.each([
      ['11 minutes', 'event', 11 * MIN],
      ['6 days', 'event', 6 * DAY],
      ['11 minutes', 'suspended', 11 * MIN],
      ['6 days', 'suspended', 6 * DAY],
    ] as const)('(R92) %s after the prompt: %s', async (_n, proof, age) => {
      const run = await promptedByPoll()
      await vi.advanceTimersByTimeAsync(age)
      const firstToken = run.entry()?.actionToken ?? ''

      await prove(run, proof)

      await expectRePosted(run, firstToken)
      await vi.advanceTimersByTimeAsync(DEADLINE + MIN)
      expect(apologies(run)).toBe(0)
      expect(run.rpc.cancelTask).not.toHaveBeenCalled()
    })
  })

  describe('a replayed progress flush is not a staleness proof', () => {
    it('onProgress three times under the token', async () => {
      const run = await pausedRun()
      const entry = run.entry()
      const token = entry?.actionToken
      const edits = run.fake.edits.length
      const reads = run.host.reads
      const onProgress = vi.spyOn(run.stream.options, 'onProgress')

      for (let i = 0; i < 3; i += 1) run.stream.options.onProgress([STEP])
      await vi.advanceTimersByTimeAsync(10 * POLL)

      expect(onProgress).toHaveBeenCalledTimes(3)
      expect(run.host.reads).toBe(reads)
      expect(run.entry()).toBe(entry)
      expect(run.entry()?.actionToken).toBe(token)
      expect(run.fake.edits).toHaveLength(edits)

      // The click is refused by the Host, so the pause and the token stay.
      run.rpc.sendApproval.mockResolvedValueOnce({ success: false, error: 'approval refused' })
      await run.decide('/approve')
      expect(run.rpc.sendApproval.mock.calls[0]?.[1]).toBe(A)
      expect(run.entry()).toBe(entry)

      // The callback is wired: one received Host event recovers the run.
      hostEvent(run)
      await expectReadsRising(run)
    })

    it('a Host event while the prompt edit is held does not drop the entry', async () => {
      const run = await startRun(ChannelReader)
      await vi.advanceTimersByTimeAsync(POLL)
      run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
      const gate = run.fake.holdNextEdit()
      const handling = run.suspended(A, EXP_A)
      await settle()
      run.host.answer = pendingAnswer

      hostEvent(run)
      expect(run.entry()?.requestId).toBe(A)
      gate.resolve()
      await handling

      expect(run.entry()?.requestId).toBe(A)
      await expectReadsConstant(run, 10 * MIN)
    })
  })

  describe('a suspended event for another request whose read fails recovers and the poll posts the new prompt', () => {
    async function failedReadForB(run: Run): Promise<void> {
      // The loop sleep that began before the prompt ends and the loop stops on
      // the token, so only the recovery can start the next poll.
      await expectReadsConstant(run, POLL)
      const reads = run.host.reads
      run.host.answer = () => {
        throw new Error('host unreachable')
      }
      await run.suspended(B, EXP_B)
      expect(run.host.reads).toBe(reads + 1)
      expect(jsonLines(logs.error, 'approval_notification_fetch_failed')).toHaveLength(1)
      for (const text of run.fake.editTexts()) expect(text).not.toContain(GENERIC_PROMPT)
      expect(run.entryCount()).toBe(0)
    }

    async function expectBPrompted(run: Run): Promise<void> {
      const prompt = run.fake.lastEdit()
      expect(hasButtons(prompt?.options)).toBe(true)
      expect(prompt?.content).toContain(`requires approval for ${B}`)
      expect(run.entry()?.requestId).toBe(B)
      await expectReadsConstant(run, 10 * MIN)
      await run.decide('/approve')
      expect(run.rpc.sendApproval.mock.calls.at(-1)?.[1]).toBe(B)
    }

    it('the next poll answers B', async () => {
      const run = await pausedRun()
      await failedReadForB(run)

      run.host.answer = () => waitingAnswer(B, { expiresAt: EXP_B })
      await vi.advanceTimersByTimeAsync(POLL)

      await expectBPrompted(run)
    })

    it('the next poll also rejects and the one after it answers B', async () => {
      const run = await pausedRun()
      await failedReadForB(run)
      await expectReadsRising(run, 1)

      run.host.answer = () => waitingAnswer(B, { expiresAt: EXP_B })
      await vi.advanceTimersByTimeAsync(POLL)

      await expectBPrompted(run)
    })

    it('the handler’s read answers pending: nothing changes', async () => {
      const run = await pausedRun()
      const entry = run.entry()
      const edits = run.fake.edits.length
      const reads = run.host.reads

      await run.suspended(B, EXP_B)

      expect(run.host.reads).toBe(reads + 1)
      expect(run.fake.edits).toHaveLength(edits)
      expect(run.entry()).toBe(entry)
      await expectReadsConstant(run, 10 * MIN)
    })

    it('(R92 c) suspended(B) handled 11 minutes into the pause', async () => {
      const run = await pausedRun()
      await vi.advanceTimersByTimeAsync(11 * MIN)
      await failedReadForB(run)

      run.host.answer = () => waitingAnswer(B, { expiresAt: EXP_B })
      await vi.advanceTimersByTimeAsync(POLL)
      const prompt = run.fake.lastEdit()
      expect(prompt?.content).toContain(`requires approval for ${B}`)

      await vi.advanceTimersByTimeAsync(DEADLINE + MIN)
      expect(apologies(run)).toBe(0)
      expect(run.rpc.cancelTask).not.toHaveBeenCalled()
      await expectBPrompted(run)
    })
  })

  // Addendum A1-2 (E39): the read names B with no description and the event names
  // A. The event's tool name and shell card describe A, so no prompt is posted.
  it('a read that names another request without a description posts no prompt and logs', async () => {
    const run = await startRun(ChannelReader)
    run.host.answer = () => waitingAnswer(B, { expiresAt: EXP_B, notification: '' })

    await run.suspended(A, EXP_A)

    expect(run.rpc.getTaskResult).toHaveBeenCalledTimes(1)
    expect(jsonLines(logs.error, 'approval_prompt_description_missing')).toEqual([
      {
        level: 'error',
        msg: 'approval_prompt_description_missing',
        taskId: TASK_ID,
        requestId: B,
        eventRequestId: A,
      },
    ])
    expect(run.fake.promptEdits()).toEqual([])
    for (const text of [...run.fake.editTexts(), ...run.fake.sent.map(sent => sent.content)]) {
      expect(text).not.toContain(B)
      expect(text).not.toContain(STEP.toolName)
    }
    expect(run.entryCount()).toBe(0)
    // No token was set: the poll loop keeps reading.
    run.host.answer = pendingAnswer
    await expectReadsRising(run)
  })

  describe('a prompt that lands after a Host terminal leaves no entry (X26)', () => {
    const NOT_FOUND =
      'No pending approval found. Send a message first that triggers a tool requiring approval.'
    type Channel = 'slack' | 'teams' | 'telegram'

    // The run's first send is the status message (FakeAdapter numbers its sends).
    const statusIdOf = (run: Run) => `${run.fake.channelType}-bot-1`
    const statusLast = (run: Run) =>
      run.fake.applied.filter(e => e.messageId === statusIdOf(run)).at(-1)

    /** R50: the prompt edit is in flight when the completed terminal arrives. */
    async function promptEditAcrossTerminal(channelType: Channel) {
      const run = await startRun(ChannelReader, { channelType })
      await vi.advanceTimersByTimeAsync(POLL)
      run.host.answer = () => waitingAnswer(A, { expiresAt: EXP_A })
      const gate = run.fake.holdNextEdit()
      const handling = run.suspended(A, EXP_A)
      await settle()
      expect(run.entry()?.requestId).toBe(A)
      const actionToken = run.entry()?.actionToken
      run.host.answer = pendingAnswer
      const terminal = run.terminal('completed')
      await settle()
      gate.resolve()
      await handling
      await terminal
      await settle()
      expect(run.fake.applied.filter(e => hasButtons(e.options))).toHaveLength(1)
      expect(run.host.reads).toBe(3)
      expect(run.entryCount()).toBe(0)
      expect(statusLast(run)?.content).toContain(SYNCING)
      return { run, actionToken }
    }

    /** R53: a loop read is in flight across the completed terminal. */
    async function loopReadAcrossTerminal() {
      const run = await startRun(ChannelReader)
      await vi.advanceTimersByTimeAsync(POLL)
      const held = run.host.holdNext()
      await vi.advanceTimersByTimeAsync(POLL)
      run.host.answer = pendingAnswer
      // The terminal joins the held read.
      const terminal = run.terminal('completed')
      await settle()
      held.read().resolve(waitingAnswer(A, { expiresAt: EXP_A }))
      await terminal
      await settle()
      expect(run.host.reads).toBe(2)
      expect(run.fake.promptEdits()).toHaveLength(0)
      expect(run.entryCount()).toBe(0)
      expect(statusLast(run)?.content).toContain(SYNCING)
      return run
    }

    /**
     * R53h: an onSuspended handler read is in flight across the completed
     * terminal. The held read names A (cell 1), or answers pending (cell 2,
     * the generic prompt).
     */
    async function handlerReadAcrossTerminal(heldAnswer: () => HostAnswer) {
      const run = await startRun(ChannelReader)
      await vi.advanceTimersByTimeAsync(POLL)
      const held = run.host.holdNext()
      const handling = run.suspended(A, EXP_A)
      await settle()
      run.host.answer = pendingAnswer
      await run.terminal('completed')
      held.read().resolve(heldAnswer())
      await handling
      await settle()
      expect(run.host.reads).toBe(3)
      expect(run.fake.promptEdits()).toHaveLength(0)
      expect(run.entryCount()).toBe(0)
      expect(statusLast(run)?.content).toContain(SYNCING)
      return run
    }

    /** R88 (b): the Host answers pending until the deadline; the run ends syncing. */
    async function endsSyncing(run: Run) {
      const closes = run.stream.close.mock.calls.length
      await vi.advanceTimersByTimeAsync(DEADLINE + MIN)
      await expectReadsConstant(run, 5 * MIN)
      expect(run.stream.close.mock.calls.length).toBeGreaterThan(closes)
      expect(statusLast(run)?.content).toContain(SYNCING)
    }

    /** A typed decision finds no pending approval. */
    async function typedFindsNothing(run: Run) {
      await run.decide('/approve')
      await settle()
      expect(run.fake.sent.some(s => s.content === NOT_FOUND)).toBe(true)
      expect(run.rpc.sendApproval).not.toHaveBeenCalled()
      expect(statusLast(run)?.content).toContain(SYNCING)
    }

    /** The sweep expires another prompt and leaves the run's status message alone. */
    async function sweepLeavesStatus(run: Run, channelType: Channel) {
      await syncPrompt(
        run,
        channelMessage(channelType, 'other run', 'user-2'),
        approvalPayload('approval-S', { expiresAt: EXP_A, taskId: 'task-sync' }),
        'no-task-id'
      )
      await vi.advanceTimersByTimeAsync(EXP_A - Date.now() + MIN)
      await run.sweep()
      await settle()
      expect(
        run.fake.edits.some(
          e => e.messageId !== statusIdOf(run) && e.content === APPROVAL_EXPIRED_TEXT
        )
      ).toBe(true)
      expect(
        run.fake.edits.some(
          e => e.messageId === statusIdOf(run) && e.content.includes(APPROVAL_EXPIRED_TEXT)
        )
      ).toBe(false)
      expect(statusLast(run)?.content).toContain(SYNCING)
    }

    it.each(['slack', 'teams', 'telegram'] as const)(
      'R50 on %s: a typed decision after the run ends finds no pending approval',
      async channelType => {
        const { run } = await promptEditAcrossTerminal(channelType)
        await endsSyncing(run)
        await typedFindsNothing(run)
      }
    )

    it.each(['slack', 'teams', 'telegram'] as const)(
      'R50 on %s: the sweep does not expire the status message after the run ends',
      async channelType => {
        const { run } = await promptEditAcrossTerminal(channelType)
        await endsSyncing(run)
        await sweepLeavesStatus(run, channelType)
      }
    )

    it('R50 on slack: a button click after the run ends finds no pending approval', async () => {
      const { run, actionToken } = await promptEditAcrossTerminal('slack')
      expect(actionToken).toBeTruthy()
      await endsSyncing(run)
      await clickWithToken(run, actionToken as string)
      await settle()
      expect(run.fake.sent.some(s => s.content === NOT_FOUND)).toBe(true)
      expect(run.rpc.sendApproval).not.toHaveBeenCalled()
      expect(statusLast(run)?.content).toContain(SYNCING)
    })

    it('R53: a typed decision after the run ends finds no pending approval', async () => {
      const run = await loopReadAcrossTerminal()
      await endsSyncing(run)
      await typedFindsNothing(run)
    })

    it('R53: the sweep does not expire the status message after the run ends', async () => {
      const run = await loopReadAcrossTerminal()
      await endsSyncing(run)
      await sweepLeavesStatus(run, 'slack')
    })

    it('R53h: the sweep does not expire the status message after the run ends', async () => {
      const run = await handlerReadAcrossTerminal(() => waitingAnswer(A, { expiresAt: EXP_A }))
      await endsSyncing(run)
      await sweepLeavesStatus(run, 'slack')
    })

    it('R53h, generic prompt: the sweep does not expire the status message after the run ends', async () => {
      const run = await handlerReadAcrossTerminal(pendingAnswer)
      await endsSyncing(run)
      await sweepLeavesStatus(run, 'slack')
    })
  })
})
