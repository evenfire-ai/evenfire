/**
 * Telegram runs whose status edits fail (X18 in the run flow).
 *
 * A real ChannelReader drives a real TelegramAdapter over a mocked grammy
 * `bot.api`; the Host client and the progress stream factory are mocked.
 * With `editMessageText` rejecting, every terminal text that the run must show
 * (the apology, the final answer, the error text, "Done.") is sent once as a
 * new message (S54); the pre-deadline failRun edit only logs (S54); a failed
 * progress edit is logged and the run goes on (S55). With the adapter
 * disconnected the apology and the error text log terminal_status_failed and
 * the task is still cancelled (S54).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChannelAdapter } from '../src/types'
import {
  type ChannelReaderClass,
  type HostAnswer,
  TIMED_OUT_TEXT,
  buildReader,
  channelMessage,
  completedAnswer,
  deferred,
  pendingAnswer,
  settle,
  streams,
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
const NOW = new Date('2026-12-01T10:00:00.000Z').getTime()
const TASK_ID = 'task-pause'
const ANSWER = 'The report is ready'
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

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    grammy.instances.length = 0
    errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    logs = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })

  afterEach(() => {
    streams.length = 0
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  /** A Telegram run on a connected adapter; the status message is sent. */
  async function telegramRun(options: { runTimeoutMs?: number } = {}) {
    const telegram = new TelegramAdapter()
    await telegram.connect({ telegramBotToken: ['880001', 'fake-approval-bot'].join(':') })
    const bot = grammy.instances[0]
    if (!bot) throw new Error('the adapter did not create a bot')
    const ctx = buildReader(ChannelReader, [telegram as ChannelAdapter], options)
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
    it('the run-timer apology', async () => {
      const run = await telegramRun({ runTimeoutMs: 1_000 })
      editsFail(run)
      run.ctx.host.answer = pendingAnswer

      await vi.advanceTimersByTimeAsync(1_000)

      await expectEditRejected(run)
      expect(sentContaining(run, TIMED_OUT_TEXT)).toBe(1)
      expect(run.ctx.rpc.cancelTask).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(10 * POLL)
      expect(sentContaining(run, TIMED_OUT_TEXT)).toBe(1)
    })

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
        status: 'failed',
        error: { message: TOOL_ERROR },
      })

      await vi.advanceTimersByTimeAsync(POLL)

      await expectEditRejected(run)
      expect(sentContaining(run, TOOL_ERROR)).toBe(1)
      expect(run.ctx.rpc.cancelTask).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(10 * POLL)
      expect(sentContaining(run, TOOL_ERROR)).toBe(1)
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

  it('the failRun edit before the deadline logs status_edit_failed and sends nothing', async () => {
    const run = await telegramRun({ runTimeoutMs: 1_000 })
    editsFail(run)
    run.ctx.host.answer = () => {
      throw new Error('host unreachable')
    }

    await vi.advanceTimersByTimeAsync(1_000)

    await expectEditRejected(run)
    expect(jsonLines(errors, 'result_poll_failed').length).toBeGreaterThan(0)
    expect(jsonLines(errors, 'status_edit_failed')).toHaveLength(1)
    expect(run.bot.api.sendMessage).toHaveBeenCalledTimes(1)
    expect(run.ctx.rpc.cancelTask).not.toHaveBeenCalled()
  })

  describe('with the adapter disconnected, the task is still cancelled', () => {
    async function disconnectedRun(options: { runTimeoutMs?: number } = {}) {
      const run = await telegramRun(options)
      await run.telegram.disconnect()
      return run
    }

    function expectNotConnectedEdit(): void {
      expect(jsonLines(errors, 'status_edit_failed')).toEqual([
        expect.objectContaining({ taskId: TASK_ID, message: 'telegram_not_connected' }),
      ])
    }

    it('the apology logs terminal_status_failed', async () => {
      const run = await disconnectedRun({ runTimeoutMs: 1_000 })
      run.ctx.host.answer = pendingAnswer

      await vi.advanceTimersByTimeAsync(1_000)

      expectNotConnectedEdit()
      expect(jsonLines(errors, 'terminal_status_failed')).toEqual([
        expect.objectContaining({ taskId: TASK_ID, message: 'telegram_not_connected' }),
      ])
      expect(run.ctx.rpc.cancelTask).toHaveBeenCalledTimes(1)
      expect(run.bot.api.editMessageText).not.toHaveBeenCalled()
    })

    it('the error text logs terminal_status_failed', async () => {
      const run = await disconnectedRun()
      run.ctx.host.answer = (): HostAnswer => ({
        success: false,
        status: 'failed',
        error: { message: TOOL_ERROR },
      })

      await vi.advanceTimersByTimeAsync(POLL)

      expectNotConnectedEdit()
      expect(jsonLines(errors, 'terminal_status_failed')).toEqual([
        expect.objectContaining({ taskId: TASK_ID, message: 'telegram_not_connected' }),
      ])
      expect(run.ctx.rpc.cancelTask).toHaveBeenCalledTimes(1)
      expect(run.bot.api.editMessageText).not.toHaveBeenCalled()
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
})
