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
 * - While the answer is being written or after it, no status write reaches the
 *   status message: a decision is acknowledged only by its reply, and a stream
 *   failure shows no "Lost connection" notice. Before any answer the
 *   acknowledgement edit is shown.
 * - A terminal text that reached no confirmed channel write does not end the
 *   run: a Host error text, a Slack answer of which no call succeeded and a
 *   `failed` event text are retried by the next poll while the Host returns the
 *   result. An event text whose edit fails is posted as a new message. The
 *   exception is a Slack answer whose last call failed with a permanent Slack
 *   error code: it is attempted once and ends the run with nothing written.
 * - Result reads around a live run and the poll deadline.
 *
 * Mocks only at the boundary: the Host client, the progress stream factory and
 * the channel adapter. The fake stream honours `close()` as the real one does:
 * once it was called its emit helpers deliver nothing.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { channelRunErrorText, runErrorText } from '../src/channels/slackText'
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
const DENIED = 'Denied. The tool will not be executed.'
const CANCELLED = 'Request cancelled.'
const LOST_CONNECTION = '⚠️ Lost connection to processing stream.'
const TOOL_FAILED = 'the tool failed'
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

/** The shape @slack/web-api throws for a platform error, rethrown by callSlack. */
function slackPlatformError(code: string): Error {
  return Object.assign(new Error(`An API error occurred: ${code}`), {
    code: 'slack_webapi_platform_error',
    data: { ok: false, error: code },
  })
}

/** A Telegram Bot API rejection, as telegramEditFailure.test.ts builds it. */
function telegramError(): Error {
  return Object.assign(new Error('Too Many Requests: retry after 5'), { error_code: 429 })
}

/**
 * The Host's answer to a result read for a failed task: `completed`, with
 * `success: false` and `error` (`mcp-host/src/main.ts:2486-2493`).
 */
function hostErrorResult(message: string): HostAnswer {
  return { success: false, status: 'completed', error: { message } }
}

/** A `failed` terminal event with an error, as the Host's reporter emits it. */
function failedTerminal(run: Run, message: string): Promise<void> {
  return run.stream.emitTerminal({
    taskId: TASK_ID,
    status: 'failed',
    error: { code: 'tool_failed', message, retryable: false, provider: 'mcp-host' },
  })
}

/**
 * `adapter.sendMessage` calls whose content is `text`, counted on the spy, so a
 * rejected send counts as an attempt (the fake records only sends that succeed).
 */
function sendCalls(run: Run, text: string): number {
  return vi.mocked(run.fake.adapter.sendMessage).mock.calls.filter(call => call[1] === text).length
}

/** Plain-text log lines that contain `text`. */
function logLines(spy: { mock: { calls: unknown[][] } }, text: string): string[] {
  return spy.mock.calls
    .map(call => call[0])
    .filter((line): line is string => typeof line === 'string' && line.includes(text))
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
  let logs: ReturnType<typeof vi.spyOn>
  let warns: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    logs = vi.spyOn(console, 'log').mockImplementation(() => undefined)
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

    it('a Host error result that can be neither edited nor posted is retried on the next poll', async () => {
      const run = await startRun(ChannelReader)
      const errorText = channelRunErrorText(TOOL_FAILED)
      run.host.answer = () => hostErrorResult(TOOL_FAILED)
      run.fake.failNextEdit(secretError('chat.update failed'))
      failNextSend(run, secretError('chat.postMessage failed'))

      await vi.advanceTimersByTimeAsync(POLL)

      // Both writes were attempted: the edit, then the fallback post, and both rejected.
      expect(run.fake.editTexts()).toEqual([errorText])
      expect(sendCalls(run, errorText)).toBe(1)
      expect(run.host.reads).toBe(1)
      expect(jsonLines(errors, 'result_poll_failed')).toHaveLength(1)
      expectSummaryLine(errors, 'result_poll_failed', { code: 'Error' })
      expect(logLines(logs, 'Final error delivered')).toHaveLength(0)
      expect(jsonLines(errors, 'terminal_status_failed')).toHaveLength(0)

      await vi.advanceTimersByTimeAsync(POLL)

      expect(run.host.reads).toBe(2)
      expect(run.fake.lastEdit()?.content).toBe(errorText)
      expect(run.fake.lastApplied()?.content).toBe(errorText)
      expect(logLines(logs, 'Final error delivered')).toHaveLength(1)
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

  describe('the Slack run error text carries the reason escaped', () => {
    const HOST_ERROR = 'provider said <!channel> & <@U1>'

    it('a Host error result is shown escaped on Slack', async () => {
      const run = await startRun(ChannelReader)
      run.host.answer = () => hostErrorResult(HOST_ERROR)

      await vi.advanceTimersByTimeAsync(POLL)

      expect(run.host.reads).toBe(1)
      expect(run.fake.lastApplied()?.content).toBe(
        "⚠️ Sorry, I couldn't finish this request (provider said &lt;!channel&gt; &amp; &lt;@U1&gt;). Try again or ask for a shorter answer."
      )
    })

    it.each(['teams', 'telegram'] as const)(
      'a Host error result is shown raw on %s',
      async channelType => {
        const run = await startRun(ChannelReader, { channelType })
        run.host.answer = () => hostErrorResult(HOST_ERROR)

        await vi.advanceTimersByTimeAsync(POLL)

        expect(run.host.reads).toBe(1)
        expect(run.fake.lastApplied()?.content).toBe(`Error: ${HOST_ERROR}`)
      }
    )

    it('a failed event text whose edit rejects is posted escaped', async () => {
      const run = await startRun(ChannelReader)
      const escaped =
        "⚠️ Sorry, I couldn't finish this request (&lt;!channel&gt; down). Try again or ask for a shorter answer."
      const raw =
        "⚠️ Sorry, I couldn't finish this request (<!channel> down). Try again or ask for a shorter answer."
      run.fake.failNextEdit(slackPlatformError('ratelimited'))

      await failedTerminal(run, '<!channel> down')
      await settle()

      // Witness: the edit was attempted with the same escaped text, and failed.
      expect(run.fake.editTexts()).toEqual([escaped])
      expect(jsonLines(errors, 'status_edit_failed')).toHaveLength(1)
      expect(sendCalls(run, escaped)).toBe(1)
      expect(sendCalls(run, raw)).toBe(0)
    })
  })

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
      // The decision was acknowledged by its reply, not by a status edit.
      expect(sendCalls(run, APPROVED)).toBe(1)
      expect(run.fake.editTexts().slice(answerAt + 1)).toEqual([])
      expect(progressEdits(run)).toHaveLength(0)
      expect(run.fake.lastEdit()?.content).toBe(ANSWER)
      expect(run.stream.close).toHaveBeenCalled()
    })

    it("the decision resolves while the loop's Slack delivery is between pieces", async () => {
      const PART_1 = 'alpha '.repeat(1_500).trim()
      const PART_2 = 'omega '.repeat(1_500).trim()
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

      // The decision was acknowledged by its reply, not by a status edit.
      expect(sendCalls(run, APPROVED)).toBe(1)
      expect(run.fake.editTexts()).not.toContain(APPROVED)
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

  describe('a decision acknowledged during or after the answer replies and leaves the status', () => {
    const DENIAL_ANSWER = 'The tool did not run because the request was denied.'

    it("a deny answered after the loop delivered the Host's denial text", async () => {
      const denial = deferred<{ success: boolean }>()
      const run = await startRun(ChannelReader, {
        channelType: 'telegram',
        sendDenial: () => denial.promise,
      })
      run.host.answer = () => waitingAnswer(A)
      await vi.advanceTimersByTimeAsync(POLL)
      expect(run.fake.promptEdits()).toHaveLength(1)
      const deciding = run.decide('/deny')
      await settle()
      expect(run.rpc.sendDenial).toHaveBeenCalledTimes(1)
      run.host.answer = () => completedAnswer(DENIAL_ANSWER)

      await vi.advanceTimersByTimeAsync(POLL)

      const answerAt = run.fake.editTexts().indexOf(DENIAL_ANSWER)
      expect(answerAt).toBeGreaterThanOrEqual(0)

      denial.resolve({ success: true })
      await deciding
      await settle()

      // The decision ran to its reply: the acknowledgement went out as a message.
      expect(run.rpc.sendDenial).toHaveBeenCalledTimes(1)
      expect(sendCalls(run, DENIED)).toBe(1)
      expect(run.fake.editTexts().slice(answerAt + 1)).toEqual([])
      expect(run.fake.lastEdit()?.content).toBe(DENIAL_ANSWER)
      expect(run.fake.lastApplied()?.content).toBe(DENIAL_ANSWER)
      expect(run.entryCount()).toBe(0)
    })

    it("an approve answered while the loop's Slack delivery is between pieces", async () => {
      const PART_1 = 'alpha '.repeat(1_500).trim()
      const PART_2 = 'omega '.repeat(1_500).trim()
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
      run.host.answer = () => completedAnswer(`${PART_1}\n\n${PART_2}`)

      await vi.advanceTimersByTimeAsync(POLL)

      const firstPiece = run.fake.lastEdit()?.content ?? ''
      expect(firstPiece.startsWith('alpha')).toBe(true)
      expect(firstPiece).not.toContain('omega')
      expect(String(send.mock.calls.at(-1)?.[1])).toContain('omega')
      const answerAt = run.fake.editTexts().indexOf(firstPiece)

      approval.resolve({ success: true })
      await deciding
      post.resolve()
      await settle()

      // The decision ran to its reply, and the delivery posted its second piece.
      expect(run.rpc.sendApproval).toHaveBeenCalledTimes(1)
      expect(sendCalls(run, APPROVED)).toBe(1)
      expect(run.fake.sent.some(sent => sent.content.includes('omega'))).toBe(true)
      expect(run.fake.editTexts().slice(answerAt + 1)).toEqual([])
      expect(run.fake.lastEdit()?.content).toBe(firstPiece)
      expect(run.entryCount()).toBe(0)
    })

    it('an approve answered before any answer edits the status (control)', async () => {
      const run = await startRun(ChannelReader, { channelType: 'telegram' })
      run.host.answer = () => waitingAnswer(A)
      await vi.advanceTimersByTimeAsync(POLL)
      expect(run.fake.promptEdits()).toHaveLength(1)
      run.host.answer = pendingAnswer

      await run.decide('/approve')
      await settle()

      expect(run.rpc.sendApproval).toHaveBeenCalledTimes(1)
      expect(run.fake.editTexts().filter(text => text === APPROVED)).toHaveLength(1)
      expect(run.fake.lastApplied()?.content).toBe(APPROVED)
      expect(sendCalls(run, APPROVED)).toBe(1)
    })
  })

  describe('a stream failure during or after the answer leaves the answer on the status', () => {
    it("a transport error while the loop's final edit is held", async () => {
      const run = await startRun(ChannelReader, { channelType: 'telegram' })
      run.host.answer = () => completedAnswer(ANSWER)
      const gate = run.fake.holdNextEdit()
      await vi.advanceTimersByTimeAsync(POLL)
      expect(run.fake.lastEdit()?.content).toBe(ANSWER)
      expect(run.fake.applied).toHaveLength(0)
      expect(run.stream.closed).toBe(false)

      // Not awaited: on a run that queues the notice, the handler waits behind the held edit.
      const failing = run.stream.emitError('socket hang up')
      await settle()
      gate.resolve()
      await failing
      await settle()

      expect(jsonLines(errors, 'progress_stream_failed')).toHaveLength(1)
      expect(run.fake.editTexts()).not.toContain(LOST_CONNECTION)
      expect(run.fake.lastEdit()?.content).toBe(ANSWER)
      expect(run.fake.lastApplied()?.content).toBe(ANSWER)
    })

    it('a transport error after the answer whose attachment send rejected', async () => {
      const run = await startRun(ChannelReader, { channelType: 'telegram' })
      const attachmentSends = failAttachmentSends(run)
      run.host.answer = () => answerWithAttachment()

      await vi.advanceTimersByTimeAsync(POLL)

      expect(run.fake.lastEdit()?.content).toBe(ANSWER)
      expect(attachmentSends()).toBe(1)
      expect(jsonLines(errors, 'result_poll_failed')).toHaveLength(1)
      // The throw kept the loop from closing the stream.
      expect(run.stream.closed).toBe(false)

      await run.stream.emitError('socket hang up')
      await vi.advanceTimersByTimeAsync(2 * POLL)

      expect(jsonLines(errors, 'progress_stream_failed')).toHaveLength(1)
      expect(run.fake.editTexts()).not.toContain(LOST_CONNECTION)
      expect(run.fake.lastEdit()?.content).toBe(ANSWER)
    })
  })

  describe('a terminal event text is delivered only when a write is confirmed', () => {
    const ERROR_TEXT = `Error: ${TOOL_FAILED}`

    it('a failed terminal whose edit and post reject is retried from the stored error result', async () => {
      const run = await startRun(ChannelReader, { channelType: 'telegram' })
      await vi.advanceTimersByTimeAsync(POLL)
      expect(run.host.reads).toBe(1)
      run.host.answer = () => hostErrorResult(TOOL_FAILED)
      run.fake.failNextEdit(telegramError())
      failNextSend(run, telegramError())

      await failedTerminal(run, TOOL_FAILED)
      await settle()

      // The edit was attempted and failed.
      expect(run.fake.editTexts()).toEqual([ERROR_TEXT])
      expect(jsonLines(errors, 'status_edit_failed')).toHaveLength(1)
      expect(jsonLines(errors, 'terminal_status_failed')).toHaveLength(1)
      expect(sendCalls(run, ERROR_TEXT)).toBe(1)
      const reads = run.host.reads

      await vi.advanceTimersByTimeAsync(POLL)

      expect(run.host.reads).toBeGreaterThan(reads)
      expect(run.fake.lastEdit()?.content).toBe(ERROR_TEXT)
      expect(run.fake.lastApplied()?.content).toBe(ERROR_TEXT)
    })

    it('a cancelled terminal whose edit rejects posts "Request cancelled."', async () => {
      const run = await startRun(ChannelReader, { channelType: 'telegram' })
      // The loop reads while the run is live.
      await vi.advanceTimersByTimeAsync(POLL)
      expect(run.host.reads).toBe(1)
      run.fake.failNextEdit(telegramError())

      await run.terminal('cancelled')
      await settle()

      // The edit was attempted and failed.
      expect(run.fake.editTexts()).toEqual([CANCELLED])
      expect(jsonLines(errors, 'status_edit_failed')).toHaveLength(1)
      expect(sendCalls(run, CANCELLED)).toBe(1)
      expect(run.fake.sent.some(sent => sent.content === CANCELLED)).toBe(true)
      expect(jsonLines(errors, 'terminal_status_failed')).toHaveLength(0)
      // Delivered: no read on later ticks.
      await expectReadsConstant(run, 5 * POLL)
      expect(run.host.reads).toBe(1)
    })

    it('a cancelled terminal whose edit and post reject keeps the loop reading', async () => {
      const run = await startRun(ChannelReader, { channelType: 'telegram' })
      await vi.advanceTimersByTimeAsync(POLL)
      expect(run.host.reads).toBe(1)
      run.fake.failNextEdit(telegramError())
      failNextSend(run, telegramError())

      await run.terminal('cancelled')
      await settle()

      // The edit was attempted and failed.
      expect(run.fake.editTexts()).toEqual([CANCELLED])
      expect(jsonLines(errors, 'status_edit_failed')).toHaveLength(1)
      expect(jsonLines(errors, 'terminal_status_failed')).toHaveLength(1)
      expect(sendCalls(run, CANCELLED)).toBe(1)
      const edits = run.fake.edits.length
      const sends = vi.mocked(run.fake.adapter.sendMessage).mock.calls.length

      // The Host stored nothing for a cancelled task: the loop reads `pending`.
      await expectReadsRising(run, 3)

      expect(run.fake.edits).toHaveLength(edits)
      expect(vi.mocked(run.fake.adapter.sendMessage).mock.calls).toHaveLength(sends)
    })

    it('a failed terminal whose edit is held while a loop tick reads the error result', async () => {
      const run = await startRun(ChannelReader, { channelType: 'telegram' })
      await vi.advanceTimersByTimeAsync(POLL)
      run.host.answer = () => hostErrorResult(TOOL_FAILED)
      const gate = run.fake.holdNextEdit()

      // Not awaited: the handler waits on the held edit.
      const terminal = failedTerminal(run, TOOL_FAILED)
      await settle()
      expect(run.fake.editTexts()).toEqual([ERROR_TEXT])
      const reads = run.host.reads

      await vi.advanceTimersByTimeAsync(2 * POLL)

      // The loop read the stored error result during the hold.
      expect(run.host.reads).toBeGreaterThan(reads)

      gate.resolve()
      await terminal
      await vi.advanceTimersByTimeAsync(2 * POLL)

      expect(run.fake.editTexts().filter(text => text === ERROR_TEXT)).toHaveLength(1)
      expect(sendCalls(run, ERROR_TEXT)).toBe(0)
      expect(run.fake.lastApplied()?.content).toBe(ERROR_TEXT)
    })
  })

  it('a terminal text that cannot be written is retried each poll until the Host stops returning the result', async () => {
    const run = await startRun(ChannelReader, { channelType: 'telegram' })
    // The Host stores the answer now and drops it 10 minutes later.
    const storedAt = Date.now()
    let resultReads = 0
    run.host.answer = () => {
      if (Date.now() - storedAt < 10 * MIN) {
        resultReads += 1
        return completedAnswer(ANSWER)
      }
      return pendingAnswer()
    }
    const edit = vi.mocked(run.fake.adapter.editMessage)
    const send = vi.mocked(run.fake.adapter.sendMessage)
    edit.mockRejectedValue(telegramError())
    send.mockRejectedValue(telegramError())
    const sendsAtStart = send.mock.calls.length

    await vi.advanceTimersByTimeAsync(10 * MIN - 1)

    // Every read that returned the result made one failing delivery: an edit, then a post.
    expect(resultReads).toBeGreaterThan(0)
    expect(edit.mock.calls).toHaveLength(resultReads)
    expect(send.mock.calls.length - sendsAtStart).toBe(resultReads)
    expect(jsonLines(errors, 'result_poll_failed')).toHaveLength(resultReads)
    expect(jsonLines(warns, 'result_poll_deadline_reached')).toHaveLength(0)
    const sends = send.mock.calls.length
    const reads = run.host.reads

    await vi.advanceTimersByTimeAsync(DEADLINE)

    // The Host answers `pending` now: the loop reads, writes nothing, and stops at its deadline.
    expect(run.host.reads).toBeGreaterThan(reads)
    expect(edit.mock.calls).toHaveLength(resultReads)
    expect(send.mock.calls).toHaveLength(sends)
    expect(jsonLines(errors, 'result_poll_failed')).toHaveLength(resultReads)
    expect(jsonLines(warns, 'result_poll_deadline_reached')).toHaveLength(1)
  })

  it('a Slack answer of which nothing was posted, on a failure that can clear, is retried on the next poll', async () => {
    const run = await startRun(ChannelReader)
    run.host.answer = () => completedAnswer(ANSWER)
    // Every Slack call of the first delivery rejects: the answer's edit, its
    // post, the error text's edit and the error text's post.
    run.fake.failNextEdit(slackPlatformError('ratelimited'))
    failNextSend(run, slackPlatformError('ratelimited'))
    run.fake.failNextEdit(slackPlatformError('ratelimited'))
    failNextSend(run, slackPlatformError('ratelimited'))

    await vi.advanceTimersByTimeAsync(POLL)

    // The four calls were made and failed.
    expect(jsonLines(errors, 'slack_api_error')).toHaveLength(4)
    expect(run.host.reads).toBe(1)
    expect(jsonLines(errors, 'slack_answer_incomplete')).toHaveLength(0)
    expect(jsonLines(errors, 'result_poll_failed')).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(POLL)

    expect(run.host.reads).toBe(2)
    expect(run.fake.lastEdit()?.content).toBe(ANSWER)
    expect(run.fake.lastApplied()?.content).toBe(ANSWER)
    // The only post of the answer is the one that rejected in the first tick.
    expect(sendCalls(run, ANSWER)).toBe(1)
  })

  it('a Slack answer refused with a permanent code is attempted once and ends the run', async () => {
    const run = await startRun(ChannelReader)
    run.host.answer = () => completedAnswer(ANSWER)
    const code = 'channel_not_found' // documented for chat.update and chat.postMessage
    run.fake.failNextEdit(slackPlatformError(code))
    failNextSend(run, slackPlatformError(code))
    run.fake.failNextEdit(slackPlatformError(code))
    failNextSend(run, slackPlatformError(code))
    const editsAtStart = run.fake.edits.length

    await vi.advanceTimersByTimeAsync(POLL)

    const errorText = runErrorText(false)
    // Witness: one read, four failed calls, one delivery attempt.
    expect(run.host.reads).toBe(1)
    expect(jsonLines(errors, 'slack_api_error')).toHaveLength(4)
    expect(run.fake.editTexts().slice(editsAtStart)).toEqual([ANSWER, errorText])
    expect(sendCalls(run, ANSWER)).toBe(1)
    expect(sendCalls(run, errorText)).toBe(1)
    expect(jsonLines(errors, 'slack_answer_incomplete')).toHaveLength(1)
    expect(jsonLines(errors, 'result_poll_failed')).toHaveLength(0)
    expect(run.stream.close).toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(DEADLINE)

    expect(run.host.reads).toBe(1)
    expect(run.fake.edits).toHaveLength(editsAtStart + 2)
    expect(sendCalls(run, ANSWER)).toBe(1)
    expect(jsonLines(warns, 'result_poll_deadline_reached')).toHaveLength(0)
  })

  it.each(['message_not_found', 'cant_update_message'])(
    'a Slack answer posted after the status message refused every edit (%s) is delivered with its attachments',
    async code => {
      const run = await startRun(ChannelReader)
      run.host.answer = () => answerWithAttachment()
      // The status message refuses the answer's edit, the pointer edit, and the
      // error-text edit that the reviewed head made after them.
      run.fake.failNextEdit(slackPlatformError(code))
      run.fake.failNextEdit(slackPlatformError(code))
      run.fake.failNextEdit(slackPlatformError(code))
      const editsAtStart = run.fake.edits.length

      await vi.advanceTimersByTimeAsync(POLL)

      const send = vi.mocked(run.fake.adapter.sendMessage)
      const attachmentSends = send.mock.calls.filter(
        call => Array.isArray(call[3]) && call[3].length > 0
      )
      // Witnesses: one read, the answer posted after its edit failed, the
      // pointer edit attempted, and both failed edits logged.
      expect(run.host.reads).toBe(1)
      expect(run.fake.editTexts().slice(editsAtStart)).toEqual([
        ANSWER,
        'The answer is in the following message.',
      ])
      expect(sendCalls(run, ANSWER)).toBe(1)
      expect(jsonLines(errors, 'slack_api_error').map(line => line.op)).toEqual([
        'chat.update',
        'chat.update',
      ])
      expect(jsonLines(errors, 'status_edit_failed')).toHaveLength(2)
      expect(attachmentSends).toHaveLength(1)
      expect(attachmentSends[0]?.[3]).toEqual([ATTACHMENT])
      expect(logLines(logs, 'Final result delivered')).toHaveLength(1)
      expect(jsonLines(errors, 'slack_answer_incomplete')).toHaveLength(0)
      expect(jsonLines(errors, 'result_poll_failed')).toHaveLength(0)
      expect(run.fake.editTexts().some(text => text.includes("couldn't finish"))).toBe(false)
      expect(send.mock.calls.some(call => String(call[1]).includes("couldn't finish"))).toBe(false)
      expect(run.stream.close).toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(DEADLINE)

      expect(run.host.reads).toBe(1)
    }
  )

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
