/**
 * Run lifecycle on a real ChannelReader progress run: log lines, terminal
 * texts, and what stays on the status message around an approval, the
 * answer's delivery and the poll deadline.
 *
 * - Caught-error lines carry the error's name, code and a redacted message
 *   (logCaughtError), never the raw error text in `code`.
 * - A `cancelled` terminal shows "Request cancelled." whatever its reason. A
 *   `timeout` terminal shows the timed-out text, and a `failed` terminal with
 *   an error shows the channel's error text, on Slack, Teams and Telegram.
 * - A completed terminal with reason approval_timeout delivers the Host's
 *   answer and clears the approval entry.
 * - Once the answer is on the status message, an attachment send that throws
 *   leaves it there: no progress edit, also after a later decision, and no
 *   status line from onTerminal or onError.
 * - Result reads around a live run and the poll deadline.
 *
 * Mocks only at the boundary: the Host client, the progress stream factory and
 * the channel adapter. The fake stream honours `close()` as the real one does:
 * once it was called its emit helpers deliver nothing.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { channelRunErrorText } from '../src/channels/slackText'
import { formatProgressUpdate } from '../src/progressFormatter'
import type { Attachment, ProgressStep } from '../src/types'
import {
  type ChannelReaderClass,
  type HostAnswer,
  type Run,
  TIMED_OUT_TEXT,
  completedAnswer,
  deferred,
  hasButtons,
  pendingAnswer,
  settle,
  startRun,
  streams,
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

const NOW = new Date('2026-12-01T10:00:00.000Z').getTime()
const TASK_ID = 'task-pause'
const POLL = 2_000
const MIN = 60 * 1000
/** The poll deadline of a run (RESULT_POLL_FALLBACK_TIMEOUT_MS). */
const DEADLINE = 30 * MIN
const A = 'approval-A'
const ANSWER = 'The tool ran and the report is ready.'
const SYNCING = 'Final response is still syncing.'
const STILL_PROCESSING = 'Still processing — taking longer than usual…'
const APPROVED = 'Approved. Processing...'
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
/** What a `tool_complete` event hands to `onProgress`. */
const STEP_DONE: ProgressStep = { ...STEP, state: 'completed', durationMs: 1_200 }
const PROGRESS_TEXT = formatProgressUpdate([STEP_DONE])
const ATTACHMENT: Attachment = {
  id: 'artifact-1',
  kind: 'file',
  mimeType: 'application/pdf',
  encoding: 'base64',
  dataBase64: 'JVBERi0xLjQK',
  filename: 'result.pdf',
}

/** A Slack-token-shaped value built at runtime; the log must not carry it. */
const SECRET = ['xoxb', '000000', 'fake-fixture-value'].join('-')
const SUMMARY_KEYS = ['code', 'level', 'message', 'msg', 'name', 'taskId']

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

function secretError(prefix: string): Error {
  return new Error(`${prefix} for ${SECRET}`)
}

/** One line for `msg`, in the logCaughtError shape, with the secret redacted. */
function expectSummaryLine(
  spy: { mock: { calls: unknown[][] } },
  msg: string,
  expected: { code: string; keys?: string[]; fields?: Record<string, unknown> }
): void {
  const lines = jsonLines(spy, msg)
  expect(lines.length).toBeGreaterThan(0)
  for (const line of lines) {
    expect(Object.keys(line).sort()).toEqual([...(expected.keys ?? SUMMARY_KEYS)].sort())
    expect(line).toMatchObject({
      level: 'error',
      msg,
      taskId: TASK_ID,
      name: 'Error',
      code: expected.code,
      ...expected.fields,
    })
    expect(line.message).toContain('[redacted]')
    expect(JSON.stringify(line)).not.toContain(SECRET)
  }
}

/** A completed answer with one attachment. */
function answerWithAttachment(): HostAnswer & { attachments: Attachment[] } {
  return { ...completedAnswer(ANSWER), attachments: [ATTACHMENT] }
}

/**
 * Every send that carries attachments rejects; other sends behave as before.
 * Returns a counter of the attachment sends attempted.
 */
function failAttachmentSends(run: Run): () => number {
  const send = vi.mocked(run.fake.adapter.sendMessage)
  const original = send.getMockImplementation()
  if (!original) throw new Error('the fake adapter has no sendMessage implementation')
  send.mockImplementation(async (channelId, content, replyTo, attachments, options) => {
    if (attachments && attachments.length > 0) throw new Error('attachment upload failed')
    return original(channelId, content, replyTo, attachments, options)
  })
  return () => send.mock.calls.filter(call => Array.isArray(call[3]) && call[3].length > 0).length
}

function progressEdits(run: Run): string[] {
  return run.fake.editTexts().filter(text => text === PROGRESS_TEXT)
}

function delivered(run: Run): boolean {
  return (
    run.fake.editTexts().some(text => text.includes(ANSWER)) ||
    run.fake.sent.some(sent => sent.content.includes(ANSWER))
  )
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

/** A run that read once, then had its loop read held (the loop waits on it). */
async function runWithHeldLoopRead() {
  const run = await startRun(ChannelReader)
  await vi.advanceTimersByTimeAsync(POLL)
  const held = run.host.holdNext()
  await vi.advanceTimersByTimeAsync(POLL)
  expect(run.host.reads).toBe(2)
  return { run, held }
}

/** Advances to the poll interval right before the deadline, every read `pending`. */
async function runNearDeadline() {
  const run = await startRun(ChannelReader)
  await vi.advanceTimersByTimeAsync(DEADLINE - POLL)
  expect(run.host.reads).toBeGreaterThan(800)
  return run
}

describe('run lifecycle logs', () => {
  let errors: ReturnType<typeof vi.spyOn>
  let warns: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    warns = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })

  afterEach(() => {
    streams.length = 0
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  function failNextSend(run: Run, error: Error): void {
    vi.mocked(run.fake.adapter.sendMessage).mockRejectedValueOnce(error)
  }

  describe('caught errors are logged with name, code and a redacted message', () => {
    it('status_edit_failed: a progress edit the channel refuses', async () => {
      const run = await startRun(ChannelReader)
      run.fake.failNextEdit(secretError('chat.update failed'))

      run.stream.options.onProgress([STEP])
      await settle()

      expect(run.fake.edits).toHaveLength(1)
      expectSummaryLine(errors, 'status_edit_failed', { code: 'Error' })
    })

    it('terminal_status_failed: a Host error result can be neither edited nor posted', async () => {
      const run = await startRun(ChannelReader)
      run.host.answer = () => ({
        success: false,
        status: 'failed',
        error: { message: 'the tool failed' },
      })
      run.fake.failNextEdit(secretError('chat.update failed'))
      failNextSend(run, secretError('chat.postMessage failed'))

      await vi.advanceTimersByTimeAsync(2_000)

      expect(run.host.reads).toBe(1)
      expectSummaryLine(errors, 'terminal_status_failed', { code: 'Error' })
    })

    it('slack_api_error: the answer edit fails with a Slack API error', async () => {
      const run = await startRun(ChannelReader)
      run.host.answer = () => completedAnswer('The report is ready.')
      run.fake.failNextEdit(
        Object.assign(secretError('An API error occurred: ratelimited'), {
          data: { error: 'ratelimited' },
        })
      )

      await vi.advanceTimersByTimeAsync(2_000)

      expect(run.host.reads).toBe(1)
      expectSummaryLine(errors, 'slack_api_error', {
        code: 'ratelimited',
        keys: [...SUMMARY_KEYS, 'op'],
        fields: { op: 'chat.update' },
      })
    })
  })

  describe('cancelled and timeout terminals keep their texts', () => {
    it('a cancelled terminal with reason channel_run_timeout shows "Request cancelled."', async () => {
      const run = await startRun(ChannelReader)

      // A reason nothing produces: the reviewed head showed the timed-out text for it.
      await run.terminal('cancelled', 'channel_run_timeout')

      expect(run.fake.lastEdit()?.content).toBe('Request cancelled.')
      expect(run.fake.editTexts().some(text => text.includes(TIMED_OUT_TEXT))).toBe(false)
      expect(run.stream.close).toHaveBeenCalled()
    })

    it('a timeout terminal shows the timed-out text', async () => {
      const run = await startRun(ChannelReader)

      await run.terminal('timeout')

      expect(run.fake.lastEdit()?.content).toContain(TIMED_OUT_TEXT)
      expect(run.fake.editTexts()).not.toContain('Request cancelled.')
      expect(run.stream.close).toHaveBeenCalled()
    })
  })

  describe.each(['slack', 'teams', 'telegram'] as const)(
    'terminal timeout and failed texts on every progress channel (%s)',
    channelType => {
      /** A message with an inner run of spaces: Slack collapses it, the others keep it raw. */
      const FAILED_MESSAGE = 'the tool   failed  twice'

      it('a timeout terminal shows channelRunErrorText("timed out")', async () => {
        const run = await startRun(ChannelReader, { channelType })
        const edits = run.fake.edits.length

        await run.terminal('timeout')

        expect(run.fake.edits).toHaveLength(edits + 1)
        expect(run.fake.lastEdit()?.content).toContain(channelRunErrorText('timed out'))
        expect(run.stream.close).toHaveBeenCalled()
      })

      it('a failed terminal with an error shows the channel error text', async () => {
        const run = await startRun(ChannelReader, { channelType })
        const edits = run.fake.edits.length

        // The harness terminal() helper passes no error, so call the handler directly.
        await (run.stream.options.onTerminal({
          taskId: TASK_ID,
          status: 'failed',
          error: {
            code: 'tool_failed',
            message: FAILED_MESSAGE,
            retryable: false,
            provider: 'mcp-host',
          },
        }) as unknown as Promise<void>)

        expect(run.fake.edits).toHaveLength(edits + 1)
        expect(run.fake.lastEdit()?.content).toBe(
          channelType === 'slack' ? channelRunErrorText(FAILED_MESSAGE) : `Error: ${FAILED_MESSAGE}`
        )
        expect(run.stream.close).toHaveBeenCalled()
      })
    }
  )

  it("a completed terminal with reason approval_timeout delivers the Host's answer", async () => {
    const HOST_TEXT = 'The approval request timed out, so the tool did not run.'
    const run = await startRun(ChannelReader)
    run.host.answer = () => waitingAnswer(A)
    await run.suspended(A)
    expect(hasButtons(run.fake.lastEdit()?.options)).toBe(true)
    expect(run.entry()?.requestId).toBe(A)
    const reads = run.host.reads
    run.host.answer = () => completedAnswer(HOST_TEXT)

    await run.terminal('completed', 'approval_timeout')

    expect(run.rpc.getTaskResult).toHaveBeenCalledTimes(reads + 1)
    expect(run.fake.lastEdit()?.content).toBe(HOST_TEXT)
    expect(run.entryCount()).toBe(0)
    expect(run.stream.close).toHaveBeenCalled()
  })

  it('a progress event after a failed attachment send does not replace the answer', async () => {
    // Telegram, the stream open and no terminal event: the loop delivers.
    const run = await startRun(ChannelReader, { channelType: 'telegram' })
    const attachmentSends = failAttachmentSends(run)
    run.host.answer = () => answerWithAttachment()

    await vi.advanceTimersByTimeAsync(POLL)

    expect(run.host.reads).toBe(1)
    expect(run.fake.lastEdit()?.content).toBe(ANSWER)
    expect(attachmentSends()).toBe(1)
    expect(jsonLines(errors, 'result_poll_failed')).toHaveLength(1)
    expect(run.stream.closed).toBe(false)
    const edits = run.fake.edits.length
    const onProgress = vi.spyOn(run.stream.options, 'onProgress')

    run.stream.emitProgress([STEP_DONE])
    await vi.advanceTimersByTimeAsync(5 * POLL)

    expect(onProgress).toHaveBeenCalledTimes(1)
    expect(run.fake.edits).toHaveLength(edits)
    expect(run.fake.lastEdit()?.content).toBe(ANSWER)
  })

  describe('a decision acknowledged after the answer does not turn progress back on', () => {
    it('the loop delivers the answer, its attachment send throws, then the decision and a terminal flush', async () => {
      const approval = deferred<{ success: boolean }>()
      const run = await startRun(ChannelReader, {
        channelType: 'telegram',
        sendApproval: () => approval.promise,
      })
      run.host.answer = () => waitingAnswer(A)
      await vi.advanceTimersByTimeAsync(POLL)
      expect(run.fake.promptEdits()).toHaveLength(1)
      const deciding = run.decide('/approve')
      await settle()
      expect(run.rpc.sendApproval).toHaveBeenCalledTimes(1)
      const attachmentSends = failAttachmentSends(run)
      run.host.answer = () => answerWithAttachment()

      await vi.advanceTimersByTimeAsync(POLL)

      expect(run.fake.lastEdit()?.content).toBe(ANSWER)
      expect(attachmentSends()).toBe(1)
      // The throw kept the loop from closing the stream.
      expect(run.stream.closed).toBe(false)
      const answerAt = run.fake.edits.length - 1

      approval.resolve({ success: true })
      await deciding
      const onProgress = vi.spyOn(run.stream.options, 'onProgress')
      // The real stream flushes pending tool progress right before the terminal event.
      run.stream.emitProgress([STEP_DONE])
      await run.stream.emitTerminal({ taskId: TASK_ID, status: 'completed' })
      await settle()

      expect(onProgress).toHaveBeenCalledTimes(1)
      expect(run.fake.editTexts().slice(answerAt + 1)).toEqual([APPROVED])
      expect(progressEdits(run)).toHaveLength(0)
      expect([APPROVED, ANSWER]).toContain(run.fake.lastEdit()?.content)
      expect(run.stream.close).toHaveBeenCalled()
    })

    it("the decision resolves while the loop's Slack delivery is between pieces", async () => {
      const PART_1 = 'alpha '.repeat(500).trim()
      const PART_2 = 'omega '.repeat(500).trim()
      const approval = deferred<{ success: boolean }>()
      const run = await startRun(ChannelReader, { sendApproval: () => approval.promise })
      run.host.answer = () => waitingAnswer(A)
      await vi.advanceTimersByTimeAsync(POLL)
      expect(run.fake.promptEdits()).toHaveLength(1)
      const deciding = run.decide('/approve')
      await settle()
      expect(run.rpc.sendApproval).toHaveBeenCalledTimes(1)
      // Hold the first follow-up post: the delivery stops between its pieces.
      const post = deferred<void>()
      const send = vi.mocked(run.fake.adapter.sendMessage)
      const original = send.getMockImplementation()
      if (!original) throw new Error('the fake adapter has no sendMessage implementation')
      send.mockImplementationOnce(async (...args) => {
        await post.promise
        return original(...args)
      })
      const sends = send.mock.calls.length
      run.host.answer = () => completedAnswer(`${PART_1}\n\n${PART_2}`)

      await vi.advanceTimersByTimeAsync(POLL)

      const firstPiece = run.fake.lastEdit()?.content ?? ''
      expect(firstPiece.startsWith('alpha')).toBe(true)
      expect(firstPiece).not.toContain('omega')
      expect(send.mock.calls).toHaveLength(sends + 1)
      expect(String(send.mock.calls.at(-1)?.[1])).toContain('omega')
      expect(run.stream.closed).toBe(false)

      approval.resolve({ success: true })
      await deciding
      const onProgress = vi.spyOn(run.stream.options, 'onProgress')
      run.stream.emitProgress([STEP_DONE])
      await settle()

      expect(run.fake.editTexts()).toContain(APPROVED)
      expect(onProgress).toHaveBeenCalledTimes(1)
      expect(progressEdits(run)).toHaveLength(0)

      post.resolve()
      await settle()

      // The delivery finished and closed the stream; still no progress edit.
      expect(run.stream.close).toHaveBeenCalled()
      expect(progressEdits(run)).toHaveLength(0)
    })
  })

  describe('an attachment send that fails after the answer leaves the answer on the status', () => {
    it('a completed terminal reads the answer and its attachment send rejects', async () => {
      const run = await startRun(ChannelReader, { channelType: 'telegram' })
      const attachmentSends = failAttachmentSends(run)
      run.host.answer = () => answerWithAttachment()

      // No time passes: the terminal handler, not the loop, makes the read.
      await run.terminal('completed')
      await settle()

      expect(run.host.reads).toBe(1)
      expect(attachmentSends()).toBe(1)
      expect(jsonLines(errors, 'terminal_result_fetch_failed')).toHaveLength(1)
      const answerAt = run.fake.editTexts().indexOf(ANSWER)
      expect(answerAt).toBeGreaterThanOrEqual(0)
      expect(run.fake.editTexts().slice(answerAt + 1)).toEqual([])
      expect(run.fake.editTexts()).not.toContain(SYNCING)
      expect(run.fake.lastEdit()?.content).toBe(ANSWER)
      expect(run.stream.close).toHaveBeenCalled()
    })

    it('a task_not_found_or_expired error reads the answer and its attachment send rejects', async () => {
      const run = await startRun(ChannelReader, { channelType: 'telegram' })
      const attachmentSends = failAttachmentSends(run)
      run.host.answer = () => answerWithAttachment()

      await run.stream.emitError('task_not_found_or_expired')
      await settle()

      expect(run.host.reads).toBe(1)
      expect(attachmentSends()).toBe(1)
      expect(jsonLines(errors, 'task_reconcile_failed')).toHaveLength(1)
      // Soft, so a run without the guard reports the missing close as well as the edit.
      expect.soft(run.stream.close).toHaveBeenCalled()
      const answerAt = run.fake.editTexts().indexOf(ANSWER)
      expect(answerAt).toBeGreaterThanOrEqual(0)
      expect(run.fake.editTexts().slice(answerAt + 1)).toEqual([])
      expect(run.fake.editTexts()).not.toContain(STILL_PROCESSING)
      expect(run.fake.lastEdit()?.content).toBe(ANSWER)
    })
  })

  describe('result reads around a live run and the poll deadline', () => {
    it('telegram delivers through the poll when the stream is silent', async () => {
      const run = await startRun(ChannelReader, { channelType: 'telegram' })
      await vi.advanceTimersByTimeAsync(POLL)
      expect(run.host.reads).toBeGreaterThan(0)

      await expectDeliveredByPoll(run)
    })

    it('a completed terminal whose read throws, during the prompt edit', async () => {
      const run = await startRun(ChannelReader)
      await vi.advanceTimersByTimeAsync(POLL)
      run.host.answer = () => waitingAnswer(A)
      const gate = run.fake.holdNextEdit()
      const handling = run.suspended(A)
      await settle()
      run.host.answer = () => {
        throw new Error('host unreachable')
      }

      const terminal = run.terminal('completed')
      await settle()
      gate.resolve()
      await handling
      await terminal

      expect(jsonLines(errors, 'terminal_result_fetch_failed')).toHaveLength(1)
      await expectReadsRising(run)
      await expectDeliveredByPoll(run)
    })

    it('a completed terminal that joins a pre-decision read still delivers', async () => {
      const { run, held } = await runWithHeldLoopRead()
      run.host.answer = () => waitingAnswer(A)
      await run.suspended(A)
      run.host.answer = pendingAnswer
      await run.decide('/approve')
      const reads = run.host.reads

      const terminal = run.terminal('completed')
      await settle()
      expect(run.host.reads).toBe(reads) // the terminal joined the held loop read
      held.read().resolve(pendingAnswer())
      await terminal

      expect(run.fake.lastEdit()?.content).toBe(SYNCING)
      await expectReadsRising(run)
      await expectDeliveredByPoll(run)
    })

    it('a progress event during its read, then the read rejects', async () => {
      const run = await runNearDeadline()
      const held = run.host.holdNext()
      await vi.advanceTimersByTimeAsync(POLL) // the deadline read
      const reads = run.host.reads

      run.stream.options.onProgress([STEP])
      held.read().reject(new Error('host unreachable'))
      await settle()

      expect(jsonLines(errors, 'result_poll_failed')).toHaveLength(1)
      // The progress event moved the deadline, so the loop goes on reading.
      expect(jsonLines(warns, 'result_poll_deadline_reached')).toHaveLength(0)
      await expectReadsRising(run)
      expect(run.host.reads).toBeGreaterThan(reads)
      await expectDeliveredByPoll(run)
    })

    it('a completion the Host still reports pending stops the loop at the deadline', async () => {
      const run = await startRun(ChannelReader)
      await vi.advanceTimersByTimeAsync(POLL)
      await run.terminal('completed')
      expect(run.fake.lastEdit()?.content).toBe(SYNCING)
      expect(run.stream.close).toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(DEADLINE - 2 * POLL)
      expect(run.host.reads).toBeGreaterThan(800)
      const reads = run.host.reads

      await vi.advanceTimersByTimeAsync(POLL)

      // The deadline read is the last one.
      expect(run.host.reads).toBe(reads + 1)
      expect(jsonLines(warns, 'result_poll_deadline_reached')).toHaveLength(1)
      await expectReadsConstant(run, 10 * MIN)
      expect(run.fake.lastEdit()?.content).toBe(SYNCING)
    })

    it("a completed terminal's delivery in flight at the deadline delivers", async () => {
      const run = await runNearDeadline()
      const held = run.host.holdNext()
      const terminal = run.terminal('completed')
      await settle()
      const reads = run.host.reads

      await vi.advanceTimersByTimeAsync(POLL) // the deadline

      // The loop joined the terminal's read instead of issuing its own.
      expect(run.host.reads).toBe(reads)
      held.read().resolve(completedAnswer(ANSWER))
      await terminal
      expect(delivered(run)).toBe(true)
      expect(run.stream.close).toHaveBeenCalled()
    })
  })
})
