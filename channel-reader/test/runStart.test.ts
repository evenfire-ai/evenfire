/**
 * A message is submitted to mcp-host once. When the run was accepted but its
 * status message could not be posted (the post throws or returns no id), the
 * reader logs `run_start_failed` once and the run goes on without a status
 * message: its status edits do nothing, its terminal text is a new message, and
 * a redelivery of the message is not submitted again (X7, R35 to R38, R185 to
 * R188).
 *
 * Mocks only at the boundary: the Host client, the progress stream factory and
 * the channel adapter (a real SlackAdapter in the case without a client).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { runErrorText } from '../src/channels/slackText'
import { TASK_NO_LONGER_AVAILABLE_TEXT } from '../src/sendErrorText'
import {
  type ChannelReaderClass,
  FakeAdapter,
  type Run,
  TASK_ID,
  buildReader,
  channelMessage,
  completedAnswer,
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
// Loaded after CLERUM_DEV_MODE is set: '../src/rpcClient' reads the config when it loads.
let TaskResultHttpError: typeof import('../src/rpcClient').TaskResultHttpError

beforeAll(async () => {
  process.env.CLERUM_DEV_MODE = 'true'
  ;({ ChannelReader } = await import('../src/main'))
  ;({ TaskResultHttpError } = await import('../src/rpcClient'))
})

const POLL = 2_000
const ANSWER = 'The report is ready.'
const ANSWER_BELOW = 'The answer is in the following message.'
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

let errors: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.useFakeTimers()
  errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
})

afterEach(() => {
  streams.length = 0
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/** The JSON error lines named `msg`. */
function logged(msg: string): Array<Record<string, unknown>> {
  return errorLines().filter(line => line.msg === msg)
}

function errorLines(): Array<Record<string, unknown>> {
  return errors.mock.calls
    .map(call => call[0])
    .filter((line): line is string => typeof line === 'string' && line.startsWith('{'))
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

const tick = () => vi.advanceTimersByTimeAsync(POLL)

type StartFailure = readonly [name: string, plan: (fake: FakeAdapter) => void, reason: string]

const START_FAILURES: readonly StartFailure[] = [
  ['throws', fake => fake.failNextPost(new Error('channel_not_found')), 'channel_not_found'],
  [
    'returns no message id',
    fake => fake.dropNextPost(),
    'the status message was posted without a message id',
  ],
]

/** A run whose status message post failed: its first channel call is that post. */
async function runWithoutStatusMessage(
  channelType: 'slack' | 'teams' | 'telegram',
  plan: (fake: FakeAdapter) => void
): Promise<Run> {
  const run = await startRun(ChannelReader, { channelType, beforeStart: plan })
  expect(run.fake.calls).toHaveLength(1)
  return run
}

/** The posts after the failed status message post. */
function laterPosts(run: Run) {
  return run.fake.calls.slice(1).flatMap(call => (call.kind === 'post' ? [call] : []))
}

describe.each(['slack', 'teams', 'telegram'] as const)(
  'a run whose status message cannot be posted, on %s',
  channelType => {
    describe.each(START_FAILURES)('when the post %s', (_name, plan, reason) => {
      it('is submitted once, logged once, and followed by one progress stream (T-S07-1)', async () => {
        const fake = new FakeAdapter(channelType)
        plan(fake)
        const sendMessage = vi.mocked(fake.adapter.sendMessage)
        const { reader, rpc } = buildReader(ChannelReader, [fake.adapter])
        const message = channelMessage(channelType, 'run the tool')

        await reader.handleMessages([message])
        await reader.handleMessages([message])
        await settle()

        // Witness: the failing post was the status message, with the run's id.
        expect(sendMessage).toHaveBeenCalledTimes(1)
        expect(sendMessage.mock.calls[0]?.[4]).toEqual({ runId: TASK_ID })
        expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
        expect(logged('run_start_failed')).toEqual([
          expect.objectContaining({ taskId: TASK_ID, channelType, message: reason }),
        ])
        expect(logged('progress_flow_failed')).toEqual([])
        expect(streams).toHaveLength(1)
        expect(streams[0]?.closed).toBe(false)
      })

      it('shows no progress and no note, and logs none of them (T-S07-2)', async () => {
        const run = await runWithoutStatusMessage(channelType, plan)

        run.stream.emitProgress([STEP])
        run.stream.emitActivity()
        await run.stream.emitError('task_not_found_or_expired')
        await run.stream.emitError('socket closed')
        await run.terminal('completed')
        await tick()

        // "Still processing…", "Lost connection…" and "Final response is still syncing."
        // were each due; none reached the channel.
        expect(run.fake.calls).toHaveLength(1)
        expect(run.fake.edits).toEqual([])
        expect(logged('status_edit_failed')).toEqual([])
        // The only error lines are the start failure and the two stream errors.
        expect(errorLines().map(line => line.msg)).toEqual([
          'run_start_failed',
          'progress_stream_failed',
          'progress_stream_failed',
        ])

        // Witness: the same run still delivers its answer.
        run.host.answer = () => completedAnswer(ANSWER)
        await tick()
        expect(laterPosts(run).map(post => post.content)).toEqual([ANSWER])
      })

      it.each([
        [
          'the answer',
          (run: Run) => {
            run.host.answer = () => completedAnswer(ANSWER)
            return tick()
          },
          ANSWER,
        ],
        [
          '"Done."',
          (run: Run) => {
            run.host.answer = () => ({ success: true, status: 'completed' })
            return tick()
          },
          'Done.',
        ],
        ['the cancelled text', (run: Run) => run.terminal('cancelled'), 'Request cancelled.'],
        [
          'an error text',
          (run: Run) => {
            run.host.answer = () => ({
              success: false,
              status: 'failed',
              error: { message: 'model host failure' },
            })
            return tick()
          },
          runErrorText(false),
        ],
        [
          'the text of a task that is gone',
          (run: Run) => {
            run.host.answer = () => {
              throw new TaskResultHttpError(404, 'task not found')
            }
            return tick()
          },
          TASK_NO_LONGER_AVAILABLE_TEXT,
        ],
      ] as const)('posts %s once as a new message (T-S07-3)', async (_text, end, expected) => {
        const run = await runWithoutStatusMessage(channelType, plan)
        const statusPost = run.fake.calls[0]

        await end(run)
        await tick()

        const posts = laterPosts(run)
        expect(posts.map(post => post.content)).toEqual([expected])
        const [post] = posts
        expect(post?.options?.runId).toBe(TASK_ID)
        expect(post?.replyTo).toBe(statusPost?.kind === 'post' ? statusPost.replyTo : 'none')
        // The Slack answer goes through the Slack answer delivery, which posts Markdown.
        const slackAnswer = channelType === 'slack' && expected === ANSWER
        expect(post?.options?.slackMarkdown).toBe(slackAnswer ? ANSWER : undefined)
        expect(run.fake.edits).toEqual([])
        expect(
          run.fake.calls.some(call => call.kind === 'post' && call.content === ANSWER_BELOW)
        ).toBe(false)
        expect(logged('status_edit_failed')).toEqual([])
      })

      it('posts the terminal text at the next tick when its post fails (T-S07-4)', async () => {
        const run = await runWithoutStatusMessage(channelType, plan)
        run.host.answer = () => ({ success: true, status: 'completed' })
        run.fake.failNextPost(new Error('socket hang up'))

        await tick()
        // Witness: the first post was made and rejected.
        expect(laterPosts(run).map(post => post.content)).toEqual(['Done.'])
        expect(run.fake.ended).toEqual([])

        await tick()
        expect(laterPosts(run).map(post => post.content)).toEqual(['Done.', 'Done.'])
        expect(run.fake.ended.map(call => (call.kind === 'post' ? call.content : ''))).toEqual([
          'Done.',
        ])

        await tick()
        expect(laterPosts(run)).toHaveLength(2)
        expect(run.fake.edits).toEqual([])
        expect(logged('status_edit_failed')).toEqual([])
      })

      it('posts the cancelled text below an approval prompt still being posted (R1-L1)', async () => {
        const run = await runWithoutStatusMessage(channelType, plan)
        run.host.answer = () => waitingAnswer('approval-A')
        const promptGate = run.fake.holdNextPost()
        const suspended = run.suspended('approval-A')
        await settle()
        // Witness: the prompt post was made and has not ended.
        expect(run.fake.callLines(run.fake.calls.slice(1))).toEqual(['prompt'])
        expect(run.fake.ended).toEqual([])

        const terminal = run.terminal('cancelled')
        await settle()
        // The cancelled text waits for the prompt post.
        expect(run.fake.callLines(run.fake.calls.slice(1))).toEqual(['prompt'])

        promptGate.resolve()
        await suspended
        await terminal
        await settle()
        // The chat shows the prompt first and the cancelled text below it.
        expect(run.fake.callLines(run.fake.ended)).toEqual(['prompt', 'post:Request cancelled.'])
        expect(run.fake.edits).toEqual([])
      })
    })
  }
)

describe('a Slack run without a client', () => {
  it('logs the start once and tries each later post again at the next tick (T-S07-5)', async () => {
    const { SlackAdapter } = await import('../src/channels/slack')
    const adapter = new SlackAdapter()
    const sendMessage = vi.spyOn(adapter, 'sendMessage')
    const editMessage = vi.spyOn(adapter, 'editMessage')
    const { reader, rpc, host } = buildReader(ChannelReader, [adapter])
    host.answer = () => ({ success: true, status: 'completed' })

    await reader.handleMessages([channelMessage('slack', 'run the tool')])
    await settle()
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(sendMessage.mock.calls[0]?.[4]).toEqual({ runId: TASK_ID })
    expect(streams).toHaveLength(1)

    const counts: number[] = []
    for (let i = 0; i < 3; i += 1) {
      await tick()
      counts.push(sendMessage.mock.calls.length)
    }

    // Witness: each tick tried the terminal post once more, and each try threw.
    expect(counts).toEqual([2, 3, 4])
    await expect(sendMessage.mock.results[1]?.value).rejects.toThrow()
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    expect(logged('run_start_failed')).toEqual([
      expect.objectContaining({ taskId: TASK_ID, channelType: 'slack' }),
    ])
    expect(editMessage).not.toHaveBeenCalled()
  })
})

describe('a run that fails before its status message (R38)', () => {
  it.each(['slack', 'teams', 'telegram'] as const)(
    'on %s, submits the message once when the create itself throws (T-S07-6)',
    async channelType => {
      const fake = new FakeAdapter(channelType)
      const { reader, rpc } = buildReader(ChannelReader, [fake.adapter])
      rpc.sendMessage.mockRejectedValue(new Error('unexpected answer'))
      const message = channelMessage(channelType, 'run the tool')

      await reader.handleMessages([message])
      await reader.handleMessages([message])

      // Witness: the create was made.
      expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
      expect(logged('progress_flow_failed')).toEqual([
        expect.objectContaining({ message: 'unexpected answer' }),
      ])
      expect(fake.calls).toEqual([])
      expect(streams).toHaveLength(0)
    }
  )
})
