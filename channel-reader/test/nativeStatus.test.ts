import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { SlackAdapter } from '../src/channels/slack'
import { slackErrorCode } from '../src/channels/slackDelivery'
import { runErrorText } from '../src/channels/slackText'
import { RUN_STATUS_REFRESH_MS } from '../src/nativeRunStatus'
import { TaskResultHttpError } from '../src/rpcClient'
import { TASK_NO_LONGER_AVAILABLE_TEXT } from '../src/sendErrorText'
import {
  type ChannelReaderClass,
  type Deferred,
  NATIVE_RUN,
  type Run,
  type RunOptions,
  TASK_ID,
  THREAD_TS,
  completedAnswer,
  settle,
  startRun,
  streams,
} from './approvalRunHarness'

const slackApi = vi.hoisted(() => {
  // Importing SlackAdapter pulls in ../src/config, which throws at module-load
  // time when CLERUM_HOST_REF is unset.
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
  return { url: '' }
})

// The real client with the options of the adapter, pointed at a local server.
vi.mock('@slack/web-api', async importOriginal => {
  const actual = await importOriginal<typeof import('@slack/web-api')>()
  class LocalWebClient extends actual.WebClient {
    constructor(token?: string, options?: ConstructorParameters<typeof actual.WebClient>[1]) {
      super(token, { ...options, slackApiUrl: slackApi.url })
    }
  }
  return { ...actual, WebClient: LocalWebClient }
})

vi.mock('../src/progressClient', async () => {
  const harness = await import('./approvalRunHarness')
  return { createProgressStream: harness.fakeCreateProgressStream }
})

let ChannelReader: ChannelReaderClass

beforeAll(async () => {
  process.env.CLERUM_DEV_MODE = 'true'
  ;({ ChannelReader } = await import('../src/main'))
})

const CHANNEL = 'C0BQ94Y3MS4'
const THREAD = '1710000000.000001'

type Answer = (res: http.ServerResponse) => void

const json =
  (body: unknown): Answer =>
  res => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }

/** The arguments of each status call that reached the server. */
let statusCalls: Array<Record<string, string>>
let answerStatus: Answer
let server: http.Server
let adapter: SlackAdapter

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  statusCalls = []
  answerStatus = json({ ok: true })
  server = http.createServer((req, res) => {
    let body = ''
    req.on('data', chunk => (body += String(chunk)))
    req.on('end', () => {
      if (req.url !== '/api/assistant.threads.setStatus') {
        json({ ok: true, user: 'reader' })(res)
        return
      }
      statusCalls.push(Object.fromEntries(new URLSearchParams(body)))
      answerStatus(res)
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { address, port } = server.address() as AddressInfo
  slackApi.url = `http://${address}:${port}/api/`
  adapter = new SlackAdapter()
  await adapter.connect({ slackBotToken: 'xoxb-fixture-token' })
  expect(adapter.canDeliver()).toBe(true)
})

afterEach(async () => {
  await adapter.disconnect()
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => resolve()))
  vi.restoreAllMocks()
})

/** The error `setRunStatus` rejects with. */
async function refusedStatus(): Promise<unknown> {
  return adapter.setRunStatus(CHANNEL, THREAD, { kind: 'thinking' }).then(
    () => {
      throw new Error('expected the status call to reject')
    },
    (err: unknown) => err
  )
}

describe('SlackAdapter.setRunStatus arguments', () => {
  it('sends a fixed status and fixed phrases while the run thinks', async () => {
    await adapter.setRunStatus(CHANNEL, THREAD, { kind: 'thinking' })

    expect(statusCalls).toEqual([
      {
        channel_id: CHANNEL,
        thread_ts: THREAD,
        status: 'is thinking…',
        loading_messages: JSON.stringify(['Thinking…', 'Working on it…', 'Still working on it…']),
      },
    ])
  })

  it('sends the text of a step as the status and as its only phrase', async () => {
    await adapter.setRunStatus(CHANNEL, THREAD, { kind: 'step', text: 'Using GitHub' })

    expect(statusCalls).toEqual([
      {
        channel_id: CHANNEL,
        thread_ts: THREAD,
        status: 'Using GitHub',
        loading_messages: JSON.stringify(['Using GitHub']),
      },
    ])
  })

  it('clears with an empty status and no phrase', async () => {
    await adapter.setRunStatus(CHANNEL, THREAD, { kind: 'clear' })

    expect(statusCalls).toEqual([{ channel_id: CHANNEL, thread_ts: THREAD, status: '' }])
  })
})

describe('SlackAdapter.setRunStatus client options', () => {
  it('rejects with the code of a refusal', async () => {
    answerStatus = json({ ok: false, error: 'channel_not_found' })

    expect(slackErrorCode(await refusedStatus())).toBe('channel_not_found')
    expect(statusCalls).toHaveLength(1)
  })

  it('rejects a rate-limited call at once', async () => {
    answerStatus = res => {
      res.writeHead(429, { 'retry-after': '2' })
      res.end()
    }
    const started = Date.now()

    expect(slackErrorCode(await refusedStatus())).toBe('slack_webapi_rate_limited_error')
    expect(Date.now() - started).toBeLessThan(1_500)
    expect(statusCalls).toHaveLength(1)
  })

  it('does not try a failed call again', async () => {
    answerStatus = res => {
      res.writeHead(500)
      res.end()
    }

    // The SDK would try again after about a second.
    expect(slackErrorCode(await refusedStatus())).toBe('slack_webapi_http_error')
    expect(statusCalls).toHaveLength(1)
  })

  it('gives up after 5 s on a server that does not answer', async () => {
    answerStatus = () => undefined
    const started = Date.now()

    const err = await refusedStatus()

    expect(slackErrorCode(err)).toBe('slack_webapi_request_error')
    expect(String((err as Error).message)).toContain('timeout')
    expect(Date.now() - started).toBeGreaterThanOrEqual(4_500)
    expect(Date.now() - started).toBeLessThan(8_000)
    expect(statusCalls).toHaveLength(1)
  }, 10_000)

  it('rejects without a call once the adapter is disconnected', async () => {
    await adapter.setRunStatus(CHANNEL, THREAD, { kind: 'clear' })
    await adapter.disconnect()

    await expect(adapter.setRunStatus(CHANNEL, THREAD, { kind: 'clear' })).rejects.toThrow(
      'slack_not_connected'
    )
    // Only the call made while connected reached the server.
    expect(statusCalls).toHaveLength(1)
  })
})

const POLL = 2_000
const MIN = 60_000
/** The poll deadline of a run (RESULT_POLL_FALLBACK_TIMEOUT_MS). */
const DEADLINE = 30 * MIN
const ANSWER = 'The three files are in the folder.'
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
const using = (displayName: string) => [{ ...STEP, displayName }]

/** The shape @slack/web-api throws for a refusal. */
function refusal(code: string): Error {
  return Object.assign(new Error(`An API error occurred: ${code}`), {
    code: 'slack_webapi_platform_error',
    data: { ok: false, error: code },
  })
}

describe('a run in native mode', () => {
  let errorLog: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.useFakeTimers()
    streams.length = 0
    errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  const logged = (msg: string): Array<Record<string, unknown>> =>
    errorLog.mock.calls
      .map(call => call[0])
      .filter((line): line is string => typeof line === 'string' && line.startsWith('{'))
      .map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(line => line.msg === msg)

  const posts = (run: Run): string[] =>
    run.fake.callLines().filter(line => line.startsWith('post:'))

  async function complete(run: Run, answer = ANSWER): Promise<void> {
    run.host.answer = () => completedAnswer(answer)
    await run.terminal('completed')
    await settle()
  }

  describe('choice of mode', () => {
    it('shows the status in the thread of the answer and posts no status message', async () => {
      const run = await startRun(ChannelReader, NATIVE_RUN)
      run.stream.emitProgress(using('Shell'))
      await settle()
      await complete(run)

      expect(run.fake.callLines()).toEqual([
        'thinking',
        'step:Using Shell',
        `post:${ANSWER}`,
        'clear',
      ])
      expect(
        run.fake.calls.map(call => (call.kind === 'post' ? call.replyTo : call.threadTs))
      ).toEqual(Array(4).fill(THREAD_TS))
      expect(run.fake.edits).toEqual([])
    })

    it.each([
      ['a Slack run answered at the top level', { channelType: 'slack', nativeStatus: true }],
      [
        'a Slack adapter that cannot show a status',
        { channelType: 'slack', message: { threadId: THREAD_TS } },
      ],
      ['a Teams run', { channelType: 'teams' }],
      ['a Telegram run', { channelType: 'telegram' }],
    ] satisfies Array<[string, RunOptions]>)(
      '%s edits one status message',
      async (_name, options) => {
        const run = await startRun(ChannelReader, options)
        run.stream.emitProgress(using('Shell'))
        await settle()
        await complete(run)

        expect(run.fake.statuses()).toEqual([])
        expect(run.fake.sent).toHaveLength(1)
        expect(run.fake.sent[0]?.content).toContain('Processing your request')
        expect(run.fake.editTexts()).toHaveLength(2)
        expect(run.fake.lastApplied()?.content).toContain(ANSWER)
      }
    )

    it('a refused status is logged, posts nothing and is tried again', async () => {
      const run = await startRun(ChannelReader, {
        ...NATIVE_RUN,
        beforeStart: fake => fake.failNextStatus(refusal('missing_scope')),
      })
      await settle()

      expect(logged('run_status_failed')).toEqual([
        expect.objectContaining({ level: 'error', taskId: TASK_ID }),
      ])
      expect(JSON.stringify(logged('run_status_failed'))).toContain('missing_scope')
      expect(run.fake.callLines()).toEqual(['thinking'])

      await vi.advanceTimersByTimeAsync(RUN_STATUS_REFRESH_MS)
      run.stream.emitActivity()
      await settle()
      await complete(run)
      expect(run.fake.callLines()).toEqual(['thinking', 'thinking', `post:${ANSWER}`, 'clear'])
      expect(run.fake.edits).toEqual([])
    })

    it('shows the sentence about the step in a direct message only', async () => {
      const direct = await startRun(ChannelReader, {
        ...NATIVE_RUN,
        message: { channelId: 'D0BQ94Y3MS4', threadId: THREAD_TS },
      })
      direct.stream.emitProgress([STEP])
      await settle()
      const shared = await startRun(ChannelReader, NATIVE_RUN)
      shared.stream.emitProgress([STEP])
      await settle()

      expect(direct.fake.callLines()).toEqual(['thinking', 'step:list the files'])
      expect(shared.fake.callLines()).toEqual(['thinking', 'step:Using Shell'])
    })
  })

  describe('queue', () => {
    it('a status call that hangs delays neither the stream nor the poll', async () => {
      const run = await startRun(ChannelReader, {
        ...NATIVE_RUN,
        beforeStart: fake => void fake.holdNextStatus(),
      })
      await vi.advanceTimersByTimeAsync(POLL)

      expect(run.fake.callLines()).toEqual(['thinking'])
      expect(run.fake.ended).toEqual([])
      expect(run.host.reads).toBe(1)
    })

    it('only the newest status waits behind the call in flight', async () => {
      let gate!: Deferred<void>
      const run = await startRun(ChannelReader, {
        ...NATIVE_RUN,
        beforeStart: fake => (gate = fake.holdNextStatus()),
      })
      run.stream.emitProgress(using('Shell'))
      run.stream.emitProgress(using('Browser'))
      run.stream.emitProgress(using('Search'))
      await settle()
      expect(run.fake.callLines()).toEqual(['thinking'])

      gate.resolve()
      await settle()
      expect(run.fake.callLines()).toEqual(['thinking', 'step:Using Search'])
    })

    it('a status that waits when the terminal text starts is dropped, and the text goes last', async () => {
      let gate!: Deferred<void>
      const run = await startRun(ChannelReader, {
        ...NATIVE_RUN,
        beforeStart: fake => (gate = fake.holdNextStatus()),
      })
      run.host.answer = () => completedAnswer(ANSWER)
      run.stream.emitProgress(using('Shell'))
      const ended = run.terminal('completed')
      await settle()
      // The text waits for the call in flight: that status would show over it.
      expect(posts(run)).toEqual([])

      gate.resolve()
      await ended
      await settle()
      expect(run.fake.callLines()).toEqual(['thinking', `post:${ANSWER}`, 'clear'])
      expect(run.fake.callLines(run.fake.ended)).toEqual(run.fake.callLines())
    })

    it('an identical status is sent again only after 30 s, or after a clear', async () => {
      const run = await startRun(ChannelReader, NATIVE_RUN)
      run.stream.emitProgress(using('Shell'))
      await settle()
      await vi.advanceTimersByTimeAsync(RUN_STATUS_REFRESH_MS - 1)
      run.stream.emitProgress(using('Shell'))
      run.stream.emitActivity()
      await settle()
      expect(run.fake.callLines()).toEqual(['thinking', 'step:Using Shell'])

      await vi.advanceTimersByTimeAsync(1)
      run.stream.emitActivity()
      await settle()
      expect(run.fake.callLines()).toEqual(['thinking', 'step:Using Shell', 'step:Using Shell'])

      // The prompt clears the status, so the same step shows again at once.
      await run.suspended('approval-A')
      await run.decide('/approve')
      run.stream.emitProgress(using('Shell'))
      await settle()
      const afterPrompt = run.fake.callLines().slice(3)
      expect(afterPrompt[0]).toBe('prompt')
      expect(afterPrompt[1]).toBe('clear')
      expect(afterPrompt.at(-1)).toBe('step:Using Shell')
    })

    it('heartbeats keep the status of a long step, and without them nothing is sent', async () => {
      const run = await startRun(ChannelReader, NATIVE_RUN)
      run.stream.emitProgress(using('Shell'))
      await settle()
      for (let i = 0; i < 12; i += 1) {
        await vi.advanceTimersByTimeAsync(15_000)
        run.stream.emitActivity()
      }
      await settle()
      expect(run.fake.callLines()).toEqual(['thinking', ...Array(7).fill('step:Using Shell')])

      const before = run.fake.calls.length
      await vi.advanceTimersByTimeAsync(3 * MIN)
      expect(run.fake.calls).toHaveLength(before)
      // Witness: the run is alive, and the poll delivers its answer.
      run.host.answer = () => completedAnswer(ANSWER)
      await vi.advanceTimersByTimeAsync(POLL)
      expect(run.fake.callLines().slice(before)).toEqual([`post:${ANSWER}`, 'clear'])
    })

    it.each([
      ['a lost stream', 'socket closed', 'step:⚠️ Lost connection to processing stream.'],
      [
        'an expired stream',
        'task_not_found_or_expired',
        'step:Still processing — taking longer than usual…',
      ],
    ])('%s is a status, not a post', async (_name, error, line) => {
      const run = await startRun(ChannelReader, NATIVE_RUN)
      await run.stream.emitError(error)
      await settle()

      expect(run.fake.callLines()).toEqual(['thinking', line])
    })

    it('a result that is not ready is a status, and no note follows the answer', async () => {
      const run = await startRun(ChannelReader, NATIVE_RUN)
      await run.terminal('completed')
      await settle()
      expect(run.fake.callLines()).toEqual(['thinking', 'step:Final response is still syncing.'])

      run.host.answer = () => completedAnswer(ANSWER)
      await vi.advanceTimersByTimeAsync(POLL)
      await run.stream.options.onError('socket closed')
      await settle()
      expect(logged('progress_stream_failed')).toHaveLength(1)
      expect(run.fake.callLines().slice(2)).toEqual([`post:${ANSWER}`, 'clear'])
    })
  })

  describe('end of the run', () => {
    it('a failed answer keeps the status until a later poll posts it', async () => {
      const run = await startRun(ChannelReader, NATIVE_RUN)
      run.host.answer = () => completedAnswer(ANSWER)
      // The answer, and the error text that follows it.
      run.fake.failNextPost(new Error('socket hang up'))
      run.fake.failNextPost(new Error('socket hang up'))
      await vi.advanceTimersByTimeAsync(POLL)
      expect(run.fake.callLines()).toEqual([
        'thinking',
        `post:${ANSWER}`,
        `post:${runErrorText(true)}`,
      ])
      expect(logged('result_poll_failed')).toHaveLength(1)

      // The run goes on, so progress shows again until the next attempt.
      run.stream.emitProgress(using('Shell'))
      await vi.advanceTimersByTimeAsync(POLL)
      expect(run.fake.callLines().slice(3)).toEqual(['step:Using Shell', `post:${ANSWER}`, 'clear'])
    })

    it('a run that ends without a text only clears the status', async () => {
      const run = await startRun(ChannelReader, NATIVE_RUN)
      run.host.answer = () => ({ success: false })
      await vi.advanceTimersByTimeAsync(POLL)

      expect(run.fake.callLines()).toEqual(['thinking', 'clear'])
      expect(run.stream.closed).toBe(true)
    })

    it.each([
      ['delivered', false],
      ['refused', true],
    ])('a task that is gone clears the status when its text is %s', async (_name, refused) => {
      const run = await startRun(ChannelReader, NATIVE_RUN)
      run.host.answer = () => {
        throw new TaskResultHttpError(404, 'gone')
      }
      if (refused) run.fake.failNextPost(refusal('channel_not_found'))
      await vi.advanceTimersByTimeAsync(POLL)

      expect(run.fake.callLines()).toEqual([
        'thinking',
        `post:${TASK_NO_LONGER_AVAILABLE_TEXT}`,
        'clear',
      ])
      expect(logged('terminal_status_failed')).toHaveLength(refused ? 1 : 0)
    })

    it('the poll deadline closes the status, and a later terminal event still posts', async () => {
      const run = await startRun(ChannelReader, NATIVE_RUN)
      await vi.advanceTimersByTimeAsync(DEADLINE + POLL)
      expect(run.fake.callLines()).toEqual(['thinking', 'clear'])

      const reads = run.host.reads
      run.stream.emitProgress(using('Shell'))
      run.stream.emitActivity()
      await vi.advanceTimersByTimeAsync(MIN)
      expect(run.host.reads).toBe(reads)
      expect(run.fake.callLines()).toEqual(['thinking', 'clear'])

      await complete(run)
      expect(run.fake.callLines()).toEqual(['thinking', 'clear', `post:${ANSWER}`, 'clear'])
    })
  })
})
