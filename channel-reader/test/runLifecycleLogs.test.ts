/**
 * Run lifecycle log lines and terminal texts on a real ChannelReader run.
 *
 * S29: the caught-error lines of the run flow and the cancel client carry the
 * error's name, code and a redacted message (logCaughtError), never the raw
 * error text in `code`.
 * S44: a `cancelled` terminal shows "Request cancelled." whatever its reason;
 * a `timeout` terminal shows the timed-out text.
 *
 * Mocks only at the boundary: the Host client, the progress stream factory,
 * the channel adapter and, for the cancel client, `fetch`.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type ChannelReaderClass,
  type Run,
  TIMED_OUT_TEXT,
  channelMessage,
  completedAnswer,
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
let RPCClient: typeof import('../src/rpcClient').RPCClient

beforeAll(async () => {
  process.env.CLERUM_DEV_MODE = 'true'
  ;({ ChannelReader } = await import('../src/main'))
  ;({ RPCClient } = await import('../src/rpcClient'))
})

const NOW = new Date('2026-12-01T10:00:00.000Z').getTime()
const TASK_ID = 'task-pause'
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

describe('run lifecycle logs', () => {
  let errors: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })

  afterEach(() => {
    streams.length = 0
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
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

    it('terminal_status_failed: the run-timer apology can be neither edited nor posted', async () => {
      const run = await startRun(ChannelReader, { runTimeoutMs: 1_000 })
      run.host.answer = pendingAnswer
      run.fake.failNextEdit(secretError('chat.update failed'))
      failNextSend(run, secretError('chat.postMessage failed'))

      await vi.advanceTimersByTimeAsync(1_000)

      expect(run.fake.editTexts().some(text => text.includes(TIMED_OUT_TEXT))).toBe(true)
      expect(run.rpc.cancelTask).toHaveBeenCalledTimes(1)
      expectSummaryLine(errors, 'terminal_status_failed', { code: 'Error' })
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
      expect(run.rpc.cancelTask).toHaveBeenCalledTimes(1)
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

    it('task_cancel_failed: the cancel request cannot reach the Host', async () => {
      const fetchMock = vi.fn(async () => {
        throw secretError('connect failed')
      })
      vi.stubGlobal('fetch', fetchMock)
      const client = new RPCClient('http://mcp-host.test')

      await expect(client.cancelTask(TASK_ID, channelMessage('slack', 'stop'))).rejects.toThrow(
        'connect failed'
      )

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expectSummaryLine(errors, 'task_cancel_failed', { code: 'Error' })
    })
  })

  describe('cancelled and timeout terminals keep their texts', () => {
    it('a cancelled terminal with reason channel_run_timeout shows "Request cancelled."', async () => {
      const run = await startRun(ChannelReader)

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
})
