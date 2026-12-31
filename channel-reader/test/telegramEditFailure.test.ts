/**
 * Telegram runs whose status edits fail (X18 in the run flow).
 *
 * A real ChannelReader drives a real TelegramAdapter over a mocked grammy
 * `bot.api`; the Host client and the progress stream factory are mocked.
 * With `editMessageText` rejecting, every terminal text that the run must show
 * (the final answer, the error text, "Done.") is sent once as a new message
 * (S54), and the status message then points to it, on Teams too; a failed
 * progress edit is logged and the run goes on (S55). A run whose status
 * message could not be posted has no message to point from: on Teams,
 * Telegram and Slack its answer and its attachments are posts of their own,
 * and nothing is edited (S09, R186). With the
 * adapter disconnected no terminal text (the answer, the error text, "Done.")
 * is marked delivered: the edit and the send both throw telegram_not_connected,
 * result_poll_failed is logged, and the next poll reads the result again. The
 * reader never cancels the task.
 *
 * A failed approval prompt edit is logged, the entry stays for a typed
 * decision, and the loop polls to its deadline with no apology. A delivery
 * whose final edit and fallback send both reject leaves the run able to show a
 * prompt for another request, and the next poll delivers the answer.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { runErrorText } from '../src/channels/slackText'
import type { Attachment, ChannelAdapter } from '../src/types'
import {
  type ChannelReaderClass,
  type HostAnswer,
  type Run,
  buildReader,
  channelMessage,
  completedAnswer,
  deferred,
  settle,
  startRun,
  streams,
  suspendedEvent,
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

beforeAll(async () => {
  process.env.CLERUM_DEV_MODE = 'true'
  process.env.CLERUM_TELEGRAM_STARTUP_STABILITY_MS = '0'
  process.env.CLERUM_TELEGRAM_SHUTDOWN_GRACE_MS = '0'
  ;({ ChannelReader } = await import('../src/main'))
  ;({ TelegramAdapter } = await import('../src/channels/telegram'))
})

const POLL = 2_000
const MIN = 60 * 1000
/** The poll deadline of a run (RESULT_POLL_FALLBACK_TIMEOUT_MS). */
const DEADLINE = 30 * MIN
const A = 'approval-A'
const B = 'approval-B'
const NOW = new Date('2026-12-01T10:00:00.000Z').getTime()
const TASK_ID = 'task-pause'
const ANSWER = 'The report is ready'
const ANSWER_BELOW = 'The answer is in the following message.'
const TOOL_ERROR = 'the tool failed'
const DELIVERED_LOG = `Final result delivered for task ${TASK_ID} via telegram`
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

function rateLimited(): Error {
  return Object.assign(new Error('Too Many Requests: retry after 5'), { error_code: 429 })
}

describe('telegram runs whose status edits fail', () => {
  let errors: ReturnType<typeof vi.spyOn>
  let logs: ReturnType<typeof vi.spyOn>
  let warnings: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    grammy.instances.length = 0
    errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    logs = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    warnings = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })

  afterEach(() => {
    streams.length = 0
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  /** A Telegram run on a connected adapter; the status message is sent. */
  async function telegramRun() {
    const telegram = new TelegramAdapter()
    await telegram.connect({ telegramBotToken: ['880001', 'fake-approval-bot'].join(':') })
    const bot = grammy.instances[0]
    if (!bot) throw new Error('the adapter did not create a bot')
    const ctx = buildReader(ChannelReader, [telegram as ChannelAdapter])
    const before = streams.length
    await ctx.reader.handleMessageWithProgress(
      channelMessage('telegram', 'run the tool'),
      telegram as ChannelAdapter
    )
    await settle()
    const stream = streams[before]
    if (!stream) throw new Error('the run did not open a progress stream')
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(1)
    return { ctx, bot, stream, telegram }
  }

  type TelegramRun = Awaited<ReturnType<typeof telegramRun>>

  function sentTexts(run: TelegramRun): string[] {
    return run.bot.api.sendMessage.mock.calls.map(call => String(call[1]))
  }

  function sentContaining(run: TelegramRun, text: string): number {
    return sentTexts(run).filter(sent => sent.includes(text)).length
  }

  /** editMessageText rejects from now on; the witness is its rejected call. */
  function editsFail(run: TelegramRun): void {
    run.bot.api.editMessageText.mockRejectedValue(rateLimited())
  }

  async function expectEditRejected(run: TelegramRun): Promise<void> {
    expect(run.bot.api.editMessageText).toHaveBeenCalled()
    const results = run.bot.api.editMessageText.mock.results
    expect(results.at(-1)?.type).toBe('return')
    await expect(results.at(-1)?.value).rejects.toThrow('Too Many Requests')
    expect(jsonLines(errors, 'telegram_edit_failed').length).toBeGreaterThan(0)
  }

  describe('with editMessageText rejecting, each terminal text is sent once as a new message', () => {
    it('the final answer, logged as delivered only after the send resolves', async () => {
      const run = await telegramRun()
      editsFail(run)
      const send = deferred<{ message_id: number }>()
      run.bot.api.sendMessage.mockImplementationOnce(() => send.promise)
      run.ctx.host.answer = () => completedAnswer(ANSWER)

      await vi.advanceTimersByTimeAsync(POLL)

      await expectEditRejected(run)
      expect(sentContaining(run, ANSWER)).toBe(1)
      expect(textLines(logs, DELIVERED_LOG)).toBe(0)

      send.resolve({ message_id: 42 })
      await settle()

      expect(textLines(logs, DELIVERED_LOG)).toBe(1)
      await vi.advanceTimersByTimeAsync(10 * POLL)
      expect(sentContaining(run, ANSWER)).toBe(1)
      expect(run.ctx.host.reads).toBe(1)
    })

    it('the error text of a Host error result', async () => {
      const run = await telegramRun()
      editsFail(run)
      run.ctx.host.answer = (): HostAnswer => ({
        success: false,
        status: 'completed',
        error: { message: TOOL_ERROR },
      })

      await vi.advanceTimersByTimeAsync(POLL)

      await expectEditRejected(run)
      expect(sentContaining(run, runErrorText(undefined))).toBe(1)
      await vi.advanceTimersByTimeAsync(10 * POLL)
      expect(sentContaining(run, runErrorText(undefined))).toBe(1)
    })

    it('"Done." for a completed result with no response, logged as delivered after the send', async () => {
      const run = await telegramRun()
      editsFail(run)
      const send = deferred<{ message_id: number }>()
      run.bot.api.sendMessage.mockImplementationOnce(() => send.promise)
      run.ctx.host.answer = (): HostAnswer => ({ success: true, status: 'completed' })

      await vi.advanceTimersByTimeAsync(POLL)

      await expectEditRejected(run)
      expect(sentContaining(run, 'Done.')).toBe(1)
      expect(textLines(logs, DELIVERED_LOG)).toBe(0)

      send.resolve({ message_id: 42 })
      await settle()

      expect(textLines(logs, DELIVERED_LOG)).toBe(1)
      await vi.advanceTimersByTimeAsync(10 * POLL)
      expect(sentContaining(run, 'Done.')).toBe(1)
    })
  })

  it('after the fallback post the Telegram status message points to it', async () => {
    const run = await telegramRun()
    run.bot.api.editMessageText.mockRejectedValueOnce(rateLimited())
    run.ctx.host.answer = () => completedAnswer(ANSWER)

    await vi.advanceTimersByTimeAsync(POLL)

    expect(sentContaining(run, ANSWER)).toBe(1)
    expect(run.bot.api.editMessageText.mock.calls.map(call => String(call[2]))).toEqual([
      expect.stringContaining(ANSWER),
      ANSWER_BELOW,
    ])
    expect(textLines(logs, DELIVERED_LOG)).toBe(1)
  })

  describe.each(['teams', 'telegram'] as const)('the status message on %s', channelType => {
    const deliveredLog = `Final result delivered for task ${TASK_ID} via ${channelType}`

    function answerPosts(run: Run): number {
      return run.fake.sent.filter(sent => sent.content === ANSWER).length
    }

    it('points to the answer posted after the failed edit', async () => {
      const run = await startRun(ChannelReader, { channelType })
      run.host.answer = () => completedAnswer(ANSWER)
      run.fake.failNextEdit(new Error('edit refused'))

      await vi.advanceTimersByTimeAsync(POLL)

      expect(answerPosts(run)).toBe(1)
      expect(run.fake.editTexts()).toEqual([ANSWER, ANSWER_BELOW])
      expect(run.fake.lastApplied()?.content).toBe(ANSWER_BELOW)
      expect(textLines(logs, deliveredLog)).toBe(1)
      await vi.advanceTimersByTimeAsync(5 * POLL)
      expect(run.fake.edits).toHaveLength(2)
      expect(run.host.reads).toBe(1)
    })

    it('keeps its text when the pointer edit fails too, and the run ends as delivered', async () => {
      const run = await startRun(ChannelReader, { channelType })
      run.host.answer = () => completedAnswer(ANSWER)
      run.fake.failNextEdit(new Error('edit refused'))
      run.fake.failNextEdit(new Error('pointer refused'))

      await vi.advanceTimersByTimeAsync(POLL)

      expect(answerPosts(run)).toBe(1)
      expect(run.fake.editTexts()).toEqual([ANSWER, ANSWER_BELOW])
      expect(run.fake.applied).toEqual([])
      expect(jsonLines(errors, 'status_edit_failed').map(line => line.message)).toEqual([
        'edit refused',
        'pointer refused',
      ])
      expect(jsonLines(errors, 'result_poll_failed')).toEqual([])
      expect(textLines(logs, deliveredLog)).toBe(1)
      await vi.advanceTimersByTimeAsync(5 * POLL)
      expect(answerPosts(run)).toBe(1)
      expect(run.host.reads).toBe(1)
    })

    it('gets no pointer when the fallback post fails too; the next poll delivers', async () => {
      const run = await startRun(ChannelReader, { channelType })
      run.host.answer = () => completedAnswer(ANSWER)
      run.fake.failNextEdit(new Error('edit refused'))
      vi.mocked(run.fake.adapter.sendMessage).mockRejectedValueOnce(new Error('post refused'))

      await vi.advanceTimersByTimeAsync(POLL)

      expect(jsonLines(errors, 'result_poll_failed')).toEqual([
        expect.objectContaining({ message: 'post refused' }),
      ])
      expect(run.fake.editTexts()).toEqual([ANSWER])

      await vi.advanceTimersByTimeAsync(POLL)

      expect(run.fake.editTexts()).toEqual([ANSWER, ANSWER])
      expect(run.fake.lastApplied()?.content).toBe(ANSWER)
    })
  })

  // T-S09-1 (R186): a run whose status message could not be posted has nothing
  // to point from; its answer and its attachments are posts of their own.
  describe.each(['teams', 'telegram', 'slack'] as const)(
    'a run on %s whose status message could not be posted',
    channelType => {
      const ATTACHMENT: Attachment = {
        id: 'artifact-1',
        kind: 'file',
        mimeType: 'application/pdf',
        encoding: 'base64',
        dataBase64: 'JVBERi0xLjQK',
        filename: 'result.pdf',
      }

      it('posts its answer and then its attachments, and edits nothing', async () => {
        const run = await startRun(ChannelReader, {
          channelType,
          beforeStart: fake => fake.failNextPost(new Error('socket hang up')),
        })
        run.host.answer = () =>
          ({ ...completedAnswer(ANSWER), attachments: [ATTACHMENT] }) as HostAnswer

        await vi.advanceTimersByTimeAsync(POLL)

        const posts = vi.mocked(run.fake.adapter.sendMessage).mock.calls
        // The failed status post, the answer, then the attachments.
        expect(posts).toHaveLength(3)
        expect(posts[1]?.[1]).toBe(ANSWER)
        expect(posts[1]?.[3]).toBeUndefined()
        expect(posts[2]?.[1]).toBe('')
        expect(posts[2]?.[3]).toEqual([ATTACHMENT])
        expect(run.fake.sent.map(sent => sent.content)).toEqual([ANSWER, ''])
        expect(run.fake.edits).toEqual([])
        expect(run.fake.adapter.editMessage).toHaveBeenCalledTimes(0)
        expect(jsonLines(errors, 'status_edit_failed')).toEqual([])
        expect(
          textLines(logs, `Final result delivered for task ${TASK_ID} via ${channelType}`)
        ).toBe(1)
      })
    }
  )

  describe('with the adapter disconnected', () => {
    async function disconnectedRun() {
      const run = await telegramRun()
      await run.telegram.disconnect()
      return run
    }

    /**
     * The status edit was attempted and refused before the Bot API: at least one
     * status_edit_failed line, and every one carries telegram_not_connected (each
     * tick writes one).
     */
    function expectNotConnectedEdit(): void {
      const editFailures = jsonLines(errors, 'status_edit_failed')
      expect(editFailures.length).toBeGreaterThan(0)
      for (const line of editFailures) {
        expect(line).toMatchObject({ taskId: TASK_ID, message: 'telegram_not_connected' })
      }
    }

    function notConnectedPollFailures(): Array<Record<string, unknown>> {
      return jsonLines(errors, 'result_poll_failed').filter(
        line => line.taskId === TASK_ID && line.message === 'telegram_not_connected'
      )
    }

    /**
     * Two poll ticks over a terminal result that neither the edit nor the send
     * can write: each tick logs result_poll_failed, nothing is logged as
     * delivered, and the second tick reads the result again.
     */
    async function expectRetriedOnNextPoll(run: TelegramRun, deliveredLog: string) {
      await vi.advanceTimersByTimeAsync(POLL)
      await settle()

      // Witnesses: the edit ran and the adapter threw before any Bot API call.
      expectNotConnectedEdit()
      expect(run.bot.api.editMessageText).not.toHaveBeenCalled()
      expect(run.bot.api.sendMessage).toHaveBeenCalledTimes(1)
      expect(run.ctx.host.reads).toBe(1)
      expect(textLines(logs, deliveredLog)).toBe(0)
      expect(jsonLines(errors, 'result_poll_failed')).toHaveLength(1)
      expect(notConnectedPollFailures()).toHaveLength(1)

      await vi.advanceTimersByTimeAsync(POLL)
      await settle()

      expectNotConnectedEdit()
      expect(run.ctx.host.reads).toBe(2)
      expect(jsonLines(errors, 'result_poll_failed')).toHaveLength(2)
      expect(notConnectedPollFailures()).toHaveLength(2)
      expect(textLines(logs, deliveredLog)).toBe(0)
      expect(run.bot.api.editMessageText).not.toHaveBeenCalled()
      expect(run.bot.api.sendMessage).toHaveBeenCalledTimes(1)
    }

    it.each<[string, () => HostAnswer]>([
      ['the final answer', () => completedAnswer(ANSWER)],
      ['"Done."', () => ({ success: true, status: 'completed' })],
    ])('%s is not marked delivered and the next poll reads again', async (_name, answer) => {
      const run = await disconnectedRun()
      run.ctx.host.answer = answer

      await expectRetriedOnNextPoll(run, DELIVERED_LOG)
    })

    it('the error text is not marked delivered and the next poll reads again', async () => {
      const run = await disconnectedRun()
      run.ctx.host.answer = (): HostAnswer => ({
        success: false,
        status: 'completed',
        error: { message: TOOL_ERROR },
      })

      await expectRetriedOnNextPoll(run, `Final error delivered for task ${TASK_ID} via telegram`)
      expect(jsonLines(errors, 'terminal_status_failed')).toHaveLength(0)
    })
  })

  it('a failed progress edit is logged and the run continues', async () => {
    const run = await telegramRun()
    run.bot.api.editMessageText.mockRejectedValueOnce(rateLimited())

    run.stream.options.onProgress([STEP])
    await settle()

    expect(run.bot.api.editMessageText).toHaveBeenCalledTimes(1)
    expect(String(run.bot.api.editMessageText.mock.calls[0]?.[2])).toContain('Shell')
    expect(jsonLines(errors, 'status_edit_failed')).toHaveLength(1)
    expect(run.bot.api.sendMessage).toHaveBeenCalledTimes(1)

    run.ctx.host.answer = () => completedAnswer(ANSWER)
    await vi.advanceTimersByTimeAsync(POLL)

    expect(run.bot.api.editMessageText).toHaveBeenCalledTimes(2)
    expect(String(run.bot.api.editMessageText.mock.calls[1]?.[2])).toContain(ANSWER)
    expect(run.bot.api.sendMessage).toHaveBeenCalledTimes(1)
    expect(textLines(logs, DELIVERED_LOG)).toBe(1)
  })

  it('progress above the limit is still cut to one message', async () => {
    const run = await telegramRun()
    run.stream.options.onProgress(
      Array.from({ length: 200 }, (_, i) => ({
        ...STEP,
        toolCallId: `call-${i}`,
        intentSummary: `step ${i}`,
      }))
    )
    await settle()

    expect(run.bot.api.editMessageText).toHaveBeenCalledTimes(1)
    const text = String(run.bot.api.editMessageText.mock.calls[0]?.[2])
    expect(text).toHaveLength(4096)
    expect(text.endsWith('...')).toBe(true)
    expect(run.bot.api.sendMessage).toHaveBeenCalledTimes(1)
  })

  /** The read count rises on each of the next `times` poll intervals. */
  async function expectReadsRising(host: { reads: number }, times = 3): Promise<void> {
    for (let i = 0; i < times; i += 1) {
      const before = host.reads
      await vi.advanceTimersByTimeAsync(POLL)
      expect(host.reads).toBeGreaterThan(before)
    }
  }

  /** The text and the keyboard row count of an editMessageText call. */
  function editCall(call: unknown[] | undefined): { text: string; keyboardRows: number } {
    const extra = call?.[3] as { reply_markup?: { inline_keyboard?: unknown[] } } | undefined
    return {
      text: String(call?.[2]),
      keyboardRows: extra?.reply_markup?.inline_keyboard?.length ?? 0,
    }
  }

  describe('a failed prompt edit is logged and the entry stays for a typed decision', () => {
    it('on Slack, a typed /approve reaches sendApproval', async () => {
      const run = await startRun(ChannelReader)
      await vi.advanceTimersByTimeAsync(POLL)
      run.host.answer = () => waitingAnswer(A)
      run.fake.failNextEdit(new Error('chat.update failed'))

      await run.suspended(A)

      expect(run.fake.promptEdits()).toHaveLength(1)
      expect(run.fake.applied).toHaveLength(0)
      expect(jsonLines(errors, 'status_edit_failed')).toEqual([
        expect.objectContaining({ taskId: TASK_ID, message: 'chat.update failed' }),
      ])
      expect(run.entry()?.requestId).toBe(A)
      await expectReadsRising(run.host)

      await run.decide('/approve')

      expect(run.rpc.sendApproval).toHaveBeenCalledTimes(1)
      expect(run.rpc.sendApproval.mock.calls[0]?.[1]).toBe(A)
      expect(run.fake.promptEdits()).toHaveLength(1)
    })

    /** A Telegram run whose prompt edit for A fails, polling after the failure. */
    async function failedTelegramPrompt(failure: '429' | 'disconnected') {
      const run = await telegramRun()
      await vi.advanceTimersByTimeAsync(POLL)
      expect(run.ctx.host.reads).toBe(1)
      if (failure === '429') editsFail(run)
      else await run.telegram.disconnect()
      run.ctx.host.answer = () => waitingAnswer(A)

      await run.stream.emitSuspended(suspendedEvent(A))

      const editFailures = jsonLines(errors, 'status_edit_failed')
      expect(editFailures).toEqual([expect.objectContaining({ taskId: TASK_ID })])
      if (failure === '429') {
        expect(run.bot.api.editMessageText).toHaveBeenCalledTimes(1)
        const prompt = editCall(run.bot.api.editMessageText.mock.calls[0])
        expect(prompt.text).toContain(`for ${A}`)
        expect(prompt.keyboardRows).toBeGreaterThan(0)
        expect(jsonLines(errors, 'telegram_edit_failed')).toHaveLength(1)
      } else {
        // The edit path ran and refused before the Bot API: the witness is its
        // logged error.
        expect(editFailures[0]).toMatchObject({ message: 'telegram_not_connected' })
        expect(run.bot.api.editMessageText).not.toHaveBeenCalled()
      }
      expect(run.ctx.entries()).toEqual([expect.objectContaining({ requestId: A })])
      await expectReadsRising(run.ctx.host)
      return run
    }

    it.each(['429', 'disconnected'] as const)(
      'on Telegram (%s), the loop polls to the deadline and sends no apology',
      async failure => {
        const run = await failedTelegramPrompt(failure)
        const editCalls = run.bot.api.editMessageText.mock.calls.length

        await vi.advanceTimersByTimeAsync(DEADLINE + MIN)

        expect(jsonLines(warnings, 'result_poll_deadline_reached')).toEqual([
          expect.objectContaining({ taskId: TASK_ID }),
        ])
        const reads = run.ctx.host.reads
        expect(reads).toBeGreaterThan(800)
        await vi.advanceTimersByTimeAsync(10 * MIN)
        expect(run.ctx.host.reads).toBe(reads)
        // The status message is the only send and the prompt edit the only edit.
        expect(run.bot.api.sendMessage).toHaveBeenCalledTimes(1)
        expect(run.bot.api.editMessageText).toHaveBeenCalledTimes(editCalls)
        expect(jsonLines(errors, 'status_edit_failed')).toHaveLength(1)
        expect(jsonLines(errors, 'terminal_status_failed')).toHaveLength(0)
      }
    )

    it('on Telegram, a typed /approve reaches sendApproval after a failed prompt edit', async () => {
      const run = await failedTelegramPrompt('429')

      await run.ctx.reader.handleApprovalCommand(channelMessage('telegram', '/approve'), '/approve')

      expect(run.ctx.rpc.sendApproval).toHaveBeenCalledTimes(1)
      expect(run.ctx.rpc.sendApproval.mock.calls[0]?.[1]).toBe(A)
    })
  })

  it('after a delivery that throws, a prompt for another request is shown', async () => {
    const run = await telegramRun()
    run.ctx.host.answer = () => waitingAnswer(A)
    await run.stream.emitSuspended(suspendedEvent(A))
    const promptA = editCall(run.bot.api.editMessageText.mock.calls.at(-1))
    expect(promptA.text).toContain(`for ${A}`)
    expect(promptA.keyboardRows).toBeGreaterThan(0)

    // The first delivery: the final edit and its fallback send both reject.
    run.bot.api.editMessageText.mockRejectedValueOnce(rateLimited())
    run.bot.api.sendMessage.mockRejectedValueOnce(rateLimited())
    const sendsBefore = run.bot.api.sendMessage.mock.calls.length
    run.ctx.host.answer = () => completedAnswer(ANSWER)
    await vi.advanceTimersByTimeAsync(POLL)
    await settle()

    expect(jsonLines(errors, 'result_poll_failed')).toEqual([
      expect.objectContaining({ taskId: TASK_ID }),
    ])
    expect(editCall(run.bot.api.editMessageText.mock.calls.at(-1)).text).toContain(ANSWER)
    expect(sentTexts(run).slice(sendsBefore)).toEqual([expect.stringContaining(ANSWER)])
    expect(jsonLines(errors, 'telegram_send_failed')).toHaveLength(1)
    expect(textLines(logs, DELIVERED_LOG)).toBe(0)

    // A prompt for request B arrives before the next poll.
    run.ctx.host.answer = () => waitingAnswer(B)
    await run.stream.emitSuspended(suspendedEvent(B))

    const promptB = editCall(run.bot.api.editMessageText.mock.calls.at(-1))
    expect(promptB.text).toContain(`for ${B}`)
    expect(promptB.keyboardRows).toBeGreaterThan(0)
    expect(run.ctx.entries()).toEqual([expect.objectContaining({ requestId: B })])

    // The next poll delivers the answer.
    run.ctx.host.answer = () => completedAnswer(ANSWER)
    await vi.advanceTimersByTimeAsync(POLL)
    await settle()

    expect(editCall(run.bot.api.editMessageText.mock.calls.at(-1)).text).toContain(ANSWER)
    expect(textLines(logs, DELIVERED_LOG)).toBe(1)
    expect(sentTexts(run).slice(sendsBefore)).toHaveLength(1)
    expect(jsonLines(errors, 'result_poll_failed')).toHaveLength(1)
  })
})
