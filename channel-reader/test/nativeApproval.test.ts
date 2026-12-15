/**
 * The approval prompt of a Slack run in native mode, on a real ChannelReader
 * run. The run has no status message to turn into the prompt, so the prompt is
 * a post of its own in the thread, made once per approval request.
 *
 * Mocks only at the boundary: the Host client, the progress stream factory and
 * the channel adapter.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type ChannelReaderClass,
  NATIVE_RUN,
  type Run,
  TASK_ID,
  THREAD_TS,
  approvalPayload,
  completedAnswer,
  pendingAnswer,
  settle,
  startRun,
  streams,
  suspendedEvent,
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

const POLL = 2_000
const DEADLINE = 30 * 60_000
const A = 'approval-A'
const B = 'approval-B'
const ANSWER = 'The tool ran and the report is ready.'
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

let errorLog: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.useFakeTimers()
  streams.length = 0
  errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const promptFailures = (): number =>
  errorLog.mock.calls.filter(
    call => typeof call[0] === 'string' && call[0].includes('"approval_prompt_failed"')
  ).length

const prompted = (run: Run): string[] => run.fake.promptPosts().map(post => post.content)
const tick = () => vi.advanceTimersByTimeAsync(POLL)

// Slack mention markup, built at runtime from synthetic ids.
const MENTIONS = ['!channel', '!here', '@U0FIXTURE1', '#C0FIXTURE1'].map(inner => `<${inner}>`)
const MENTION_NOTIFICATION = `Tool \`shell_exec\` requires approval for ${A}: ${MENTIONS.join(' ')} & co.`
/** Slack's escapes of message text, written out so the test does not use the code under test. */
const slackEscaped = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** R184: the prompt's plain text is escaped; its blocks carry the notification as it is. */
function expectEscapedSlackPrompt(post: { content: string; options?: unknown } | undefined): void {
  expect(post?.content).toBe(slackEscaped(MENTION_NOTIFICATION))
  for (const mention of MENTIONS) expect(post?.content).not.toContain(mention)
  const blocks = (post?.options as { slackBlocks?: unknown[] } | undefined)?.slackBlocks
  expect(blocks?.[0]).toEqual({
    type: 'section',
    text: { type: 'plain_text', text: MENTION_NOTIFICATION, emoji: false },
  })
}

/** A native run whose approval request A is prompted, with the Host waiting on it. */
async function promptedRun(): Promise<Run> {
  const run = await startRun(ChannelReader, NATIVE_RUN)
  run.host.answer = () => waitingAnswer(A)
  await run.suspended(A)
  await settle()
  expect(prompted(run)).toHaveLength(1)
  return run
}

describe('approval prompt of a native run', () => {
  it('is its own post in the thread, and its id is the one a reply is matched by', async () => {
    const run = await promptedRun()

    const [prompt] = run.fake.promptPosts()
    expect(prompt?.replyTo).toBe(THREAD_TS)
    expect(prompt?.content).toContain(A)
    expect(prompt?.options?.runId).toBe(TASK_ID)
    expect(run.entry()).toMatchObject({ requestId: A, promptMessageId: 'slack-bot-1' })
    expect(run.fake.callLines()).toEqual(['thinking', 'prompt', 'clear'])
    expect(run.fake.edits).toEqual([])
  })

  it('escapes the mention markup of its plain text and keeps its blocks (R184)', async () => {
    const run = await startRun(ChannelReader, NATIVE_RUN)
    run.host.answer = () => waitingAnswer(A, { notification: MENTION_NOTIFICATION })
    await run.suspended(A)
    await settle()

    expect(prompted(run)).toHaveLength(1)
    expectEscapedSlackPrompt(run.fake.promptPosts()[0])
  })

  it('is posted once when the event and the poll both report the request', async () => {
    const run = await startRun(ChannelReader, NATIVE_RUN)
    run.host.answer = () => waitingAnswer(A)
    const gate = run.fake.holdNextPost()
    const suspended = run.suspended(A)
    await tick()
    const readsWhilePosting = run.host.reads
    gate.resolve()
    await suspended
    await tick()
    await tick()

    expect(readsWhilePosting).toBeGreaterThan(1)
    expect(run.host.reads).toBeGreaterThan(readsWhilePosting)
    expect(prompted(run)).toHaveLength(1)
  })

  it.each([
    ['throws', (run: Run) => run.fake.failNextPost(new Error('channel_not_found'))],
    ['returns no message id', (run: Run) => run.fake.dropNextPost()],
  ])('is posted again by the next poll when the post %s', async (_name, plan) => {
    const run = await startRun(ChannelReader, NATIVE_RUN)
    run.host.answer = () => waitingAnswer(A)
    plan(run)
    plan(run)
    await run.suspended(A)
    expect(promptFailures()).toBe(1)
    expect(run.entry()?.requestId).toBe(A)
    expect(run.entry()).not.toHaveProperty('promptMessageId')

    await tick()
    expect(promptFailures()).toBe(2)
    await tick()
    await tick()
    expect(promptFailures()).toBe(2)
    expect(prompted(run)).toHaveLength(3)
    expect(run.entry()).toMatchObject({ requestId: A, promptMessageId: 'slack-bot-1' })
    expect(run.fake.callLines()).toEqual(['thinking', 'prompt', 'prompt', 'prompt', 'clear'])
  })

  it('is not posted again after a failure when no poll runs', async () => {
    const run = await startRun(ChannelReader, NATIVE_RUN)
    await vi.advanceTimersByTimeAsync(DEADLINE + POLL)
    run.host.answer = () => waitingAnswer(A)
    run.fake.failNextPost(new Error('channel_not_found'))
    await run.suspended(A)
    await vi.advanceTimersByTimeAsync(10 * POLL)

    expect(promptFailures()).toBe(1)
    expect(prompted(run)).toHaveLength(1)
  })

  it('stays above a terminal text that arrives while it is posted', async () => {
    const run = await startRun(ChannelReader, NATIVE_RUN)
    run.host.answer = () => waitingAnswer(A)
    const gate = run.fake.holdNextPost()
    const suspended = run.suspended(A)
    await settle()
    const ended = run.terminal('cancelled')
    await settle()
    expect(run.fake.callLines()).toEqual(['thinking', 'prompt'])

    gate.resolve()
    await Promise.all([suspended, ended])
    await settle()
    const ordered = run.fake.callLines(run.fake.ended).filter(line => line !== 'clear')
    expect(ordered).toEqual(['thinking', 'prompt', 'post:Request cancelled.'])
    expect(run.fake.callLines().at(-1)).toBe('clear')
    expect(run.entryCount()).toBe(0)
  })

  it('keeps its buttons when the run ends, and a press finds no pending approval', async () => {
    const run = await promptedRun()
    run.host.answer = () => completedAnswer(ANSWER)
    await tick()
    expect(run.fake.callLines().slice(3)).toEqual([`post:${ANSWER}`, 'clear'])

    await run.decide('/approve')
    expect(run.fake.sent.at(-1)?.content).toContain('No pending approval found')
    expect(run.rpc.sendApproval).not.toHaveBeenCalled()
    expect(run.fake.edits).toEqual([])
  })
})

describe('decision on a native prompt', () => {
  it('reaches the Host, edits nothing, and the status returns with the next step', async () => {
    const run = await promptedRun()
    run.stream.emitProgress([STEP])
    await settle()
    expect(run.fake.callLines()).toEqual(['thinking', 'prompt', 'clear'])

    run.host.answer = pendingAnswer
    await run.decide('/approve')
    await settle()
    expect(run.rpc.sendApproval).toHaveBeenCalledTimes(1)
    const afterDecision = run.fake.calls.length
    run.stream.emitProgress([STEP])
    await settle()

    expect(run.fake.callLines().slice(afterDecision)).toEqual(['step:Using Shell'])
    expect(run.fake.edits).toEqual([])
  })

  it.each([
    ['an approval restarts the poll and shows the status', '/approve', ['clear', 'thinking']],
    ['a denial shows none, because no poll restarts', '/deny', ['clear']],
  ] as const)('after the poll deadline, %s', async (_name, command, expected) => {
    const run = await promptedRun()
    await vi.advanceTimersByTimeAsync(DEADLINE + POLL)
    const reads = run.host.reads
    await vi.advanceTimersByTimeAsync(5 * POLL)
    expect(run.host.reads).toBe(reads)
    run.host.answer = pendingAnswer

    await run.decide(command)
    await tick()
    expect(run.rpc.sendApproval).toHaveBeenCalledTimes(command === '/approve' ? 1 : 0)
    expect(run.rpc.sendDenial).toHaveBeenCalledTimes(command === '/deny' ? 1 : 0)
    // The first two are the start of the run and the clear under the prompt.
    expect(
      run.fake
        .statuses()
        .slice(2)
        .map(status => status.kind)
    ).toEqual(expected)
    expect(run.host.reads > reads).toBe(command === '/approve')
  })

  it.each([
    ['accepted the decision', { success: true }],
    ['no longer holds the request', { success: false, error: 'approval_not_pending' }],
  ])('a late report of a request is ignored when the Host %s', async (_name, answer) => {
    const run = await startRun(ChannelReader, { ...NATIVE_RUN, sendApproval: async () => answer })
    run.host.answer = () => waitingAnswer(A)
    await run.suspended(A)
    await run.decide('/approve')
    expect(run.rpc.sendApproval).toHaveBeenCalledTimes(1)
    const held = run.entryCount()
    const reads = run.host.reads
    await tick()
    await tick()
    expect(run.host.reads).toBeGreaterThan(reads)
    expect(prompted(run)).toHaveLength(1)
    expect(run.entryCount()).toBe(held)

    // The run asks for its next request, and the old one is reported once more.
    run.host.answer = () => waitingAnswer(B)
    await tick()
    expect(prompted(run)).toHaveLength(2)
    expect(run.entry()?.requestId).toBe(B)
    const token = (run.entry() as { actionToken?: string } | undefined)?.actionToken
    run.host.answer = () => waitingAnswer(A)
    await tick()
    expect(prompted(run)).toHaveLength(2)
    expect(run.entry()).toMatchObject({ requestId: B, actionToken: token })
  })

  it('two tasks that wait in one thread post one prompt each', async () => {
    const run = await startRun(ChannelReader, NATIVE_RUN)
    run.rpc.sendMessage.mockResolvedValueOnce({
      success: true,
      status: 'pending',
      taskId: 'task-background',
    })
    void run.reader.handleMessageWithProgress(
      { ...run.message, messageId: 'slack-msg-2' },
      run.fake.adapter
    )
    await settle()
    const background = streams.at(-1)
    if (!background || background === run.stream) throw new Error('the second run did not start')
    run.host.answer = taskId => ({
      success: true,
      status: 'waiting_approval',
      approval:
        taskId === TASK_ID ? approvalPayload(A) : approvalPayload(B, { taskId: 'task-background' }),
    })
    await run.suspended(A)
    await background.emitSuspended({ ...suspendedEvent(B), taskId: 'task-background' })
    const reads = run.host.reads
    await tick()
    await tick()

    expect(run.host.reads).toBeGreaterThanOrEqual(reads + 4)
    expect(prompted(run)).toEqual([expect.stringContaining(A), expect.stringContaining(B)])
    expect(run.entries().map(entry => entry.requestId)).toEqual([B])
  })
})
