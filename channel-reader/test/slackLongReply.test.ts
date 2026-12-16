import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Attachment, ChannelAdapter, Message, SendMessageOptions } from '../src/types'

interface CapturedStream {
  onProgress: import('../src/progressClient').ProgressStreamOptions['onProgress']
  onActivity?: () => void
  onSuspended: import('../src/progressClient').ProgressStreamOptions['onSuspended']
  onTerminal: import('../src/progressClient').ProgressStreamOptions['onTerminal']
  onError: import('../src/progressClient').ProgressStreamOptions['onError']
  close: ReturnType<typeof vi.fn>
}
const streamCalls: CapturedStream[] = []
const deliveredSteps: Array<{ displayName: string; state: 'success' }> = []

vi.mock('../src/progressClient', () => ({
  createProgressStream: (options: import('../src/progressClient').ProgressStreamOptions) => {
    const close = vi.fn()
    streamCalls.push({
      onProgress: options.onProgress,
      onActivity: options.onActivity,
      onSuspended: options.onSuspended,
      onTerminal: options.onTerminal,
      onError: options.onError,
      close,
    })
    return {
      close,
      get steps() {
        return deliveredSteps
      },
    }
  },
}))

// A WebClient mock shaped like the one in test/channels/slack.test.ts, so a
// real SlackAdapter can run with no network.
const slackClients = vi.hoisted(
  () =>
    [] as Array<{
      auth: { test: ReturnType<typeof vi.fn> }
      chat: { postMessage: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> }
      files: { uploadV2: ReturnType<typeof vi.fn> }
    }>
)

vi.mock('@slack/web-api', () => ({
  WebClient: vi.fn().mockImplementation(function () {
    let posted = 0
    const client = {
      auth: {
        test: vi.fn().mockResolvedValue({
          user: 'clerum_bot',
          user_id: 'U_BOT888',
          team_id: 'T123',
          ok: true,
        }),
      },
      chat: {
        postMessage: vi.fn().mockImplementation(async () => {
          posted += 1
          return { ts: `1234567890.00000${posted}`, ok: true }
        }),
        update: vi.fn().mockResolvedValue({ ok: true }),
      },
      files: {
        uploadV2: vi.fn().mockResolvedValue({ ok: true }),
      },
    }
    slackClients.push(client)
    return client
  }),
}))

let ChannelReader: typeof import('../src/main').ChannelReader
let SlackAdapter: typeof import('../src/channels/slack').SlackAdapter
let planSlackReply: typeof import('../src/channels/slackText').planSlackReply
let runErrorText: typeof import('../src/channels/slackText').runErrorText
let deliverSlackAnswerOutcome: typeof import('../src/channels/slackDelivery').deliverSlackAnswerOutcome

beforeAll(async () => {
  process.env.CLERUM_DEV_MODE = 'true'
  ;({ ChannelReader } = await import('../src/main'))
  ;({ SlackAdapter } = await import('../src/channels/slack'))
  ;({ planSlackReply, runErrorText } = await import('../src/channels/slackText'))
  ;({ deliverSlackAnswerOutcome } = await import('../src/channels/slackDelivery'))
})

function slackMessage(content: string): Message {
  return {
    channelType: 'slack',
    channelId: 'D123',
    sender: 'U123',
    content,
    timestamp: new Date('2026-11-16T04:43:00.000Z'),
    messageId: '1710000000.000001',
    providerIdentity: {
      medium: 'slack',
      providerUserId: 'U123',
      providerWorkspaceId: 'T123',
      providerChannelId: 'D123',
      providerEventId: 'slack:T123:D123:1710000000.000001',
    },
  }
}

function reader(options: {
  response?: string
  pending?: boolean
  edit?: ChannelAdapter['editMessage']
  send?: ChannelAdapter['sendMessage']
  getTaskResult?: () => Promise<unknown>
  cronResults?: unknown[]
  /** Register the adapter so replies (decision acknowledgements) reach it. */
  registerAdapter?: boolean
  /** Use this adapter instead of the plain fake. */
  adapter?: ChannelAdapter
}) {
  const rpc = {
    sendMessage: vi.fn(async () => ({
      success: true,
      status: 'pending' as const,
      taskId: 'task-long',
    })),
    getTaskResult: vi.fn(
      options.getTaskResult ??
        (async () =>
          options.pending
            ? { success: true, status: 'pending' as const }
            : { success: true, status: 'completed' as const, response: options.response ?? 'ok' })
    ),
    getBaseUrl: () => 'http://mcp-host.test',
    sendApproval: vi.fn(async () => ({ success: true })),
    sendDenial: vi.fn(async () => ({ success: true })),
    getCronResults: vi.fn(async () => options.cronResults ?? []),
    acknowledgeCronResult: vi.fn(async () => undefined),
  }
  const editMessage = options.edit ?? vi.fn(async () => undefined)
  const sendMessage = options.send ?? vi.fn(async () => 'status-1')
  const adapter: ChannelAdapter = options.adapter ?? {
    channelType: 'slack',
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    fetchMessages: vi.fn(async () => []),
    sendMessage,
    editMessage,
  }
  const instance = new ChannelReader({
    rpcClient: rpc as never,
    notificationDeliveryClient: null,
    adapters: options.registerAdapter ? new Map([['slack', adapter]]) : new Map(),
  })
  return { instance, rpc, editMessage, sendMessage, adapter }
}

function progressHandle(instance: InstanceType<typeof ChannelReader>) {
  return instance as unknown as {
    handleMessageWithProgress(message: Message, channelAdapter: ChannelAdapter): Promise<void>
  }
}

function internals(instance: InstanceType<typeof ChannelReader>) {
  return instance as unknown as {
    pendingApprovals: Map<string, { requestId: string; actionToken: string }>
    cleanupStaleApprovals(): void
  }
}

/** A later Slack event from the same user in the same channel. */
function slackEvent(content: string, eventSuffix: string): Message {
  const base = slackMessage(content)
  const messageId = `1710000000.0001${eventSuffix}`
  return {
    ...base,
    messageId,
    providerIdentity: {
      ...base.providerIdentity!,
      providerEventId: `slack:T123:D123:${messageId}`,
    },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function jsonLines(spy: ReturnType<typeof vi.spyOn>, msg: string): Array<Record<string, unknown>> {
  return spy.mock.calls
    .map(call => String(call[0]))
    .filter(line => line.startsWith('{'))
    .map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(line => line.msg === msg)
}

/** The Markdown of an `editMessage` call, or its plain text when it has none. */
function editedText(call: unknown[]): string {
  return (call[3] as SendMessageOptions | undefined)?.slackMarkdown ?? String(call[2])
}

/** The Markdown of a `sendMessage` call, or its plain text when it has none. */
function postedText(call: unknown[]): string {
  return (call[4] as SendMessageOptions | undefined)?.slackMarkdown ?? String(call[1])
}

const MINUTE = 60 * 1000
const PROMPT = 'Tool `shell_exec` requires approval.'

function waitingApproval(requestId = 'approval-1') {
  return {
    success: true,
    status: 'waiting_approval' as const,
    approval: {
      taskId: 'task-long',
      requestId,
      userId: 'U123',
      notification: PROMPT,
    },
  }
}

const pendingResult = { success: true, status: 'pending' as const }

function completedResult(response: string) {
  return { success: true, status: 'completed' as const, response }
}

const suspendedEvent = {
  taskId: 'task-long',
  requestId: 'approval-1',
  displayName: 'Shell',
  reason: 'approval_required',
} as const

describe('Slack long replies', () => {
  afterEach(() => {
    streamCalls.length = 0
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('edits the acknowledgement with the first chunk and posts the rest', async () => {
    vi.useFakeTimers()
    const prose = `${'review '.repeat(1_650)}\n`
    const fence = '```\n' + 'const alpha = 1\n'.repeat(40) + '```\n'
    const text = `${prose}${fence}${'tail '.repeat(200)}`
    expect(text.slice(0, 12_000).includes(fence)).toBe(false)
    const { instance, editMessage, sendMessage, adapter } = reader({ response: text })
    const handle = progressHandle(instance)

    await handle.handleMessageWithProgress(slackMessage('Write a long answer'), adapter)
    await vi.advanceTimersByTimeAsync(2_000)

    const processingId = await sendMessage.mock.results[0]!.value
    expect(editMessage.mock.calls.length).toBeGreaterThan(0)
    for (const call of editMessage.mock.calls) {
      expect(call[1]).toBe(processingId)
    }
    const lastEdit = editedText(editMessage.mock.calls.at(-1)!)
    const posted = sendMessage.mock.calls.slice(1).map(postedText)
    expect(lastEdit.length).toBeLessThanOrEqual(12_000)
    expect(lastEdit).not.toBe(text.slice(0, 12_000))
    expect([lastEdit, ...posted].join('')).toBe(text)
    expect([lastEdit, ...posted].some(part => part.includes(fence))).toBe(true)
    expect(posted.length).toBeGreaterThan(0)
  })

  it('edits an error when Slack rejects the reply', async () => {
    vi.useFakeTimers()
    const editMessage = vi.fn(async (_channelId: string, _messageId: string, content: string) => {
      if (content.includes("couldn't finish")) return
      throw Object.assign(new Error('msg_too_long'), { data: { error: 'msg_too_long' } })
    })
    const sendMessage = vi.fn(async (_channelId: string, content: string) => {
      if (content.includes('Processing') || content.includes("couldn't finish")) return 'status-1'
      throw Object.assign(new Error('msg_too_long'), { data: { error: 'msg_too_long' } })
    })
    const { instance, adapter } = reader({
      response: 'hello from the model',
      edit: editMessage,
      send: sendMessage,
    })
    const handle = progressHandle(instance)
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    try {
      await handle.handleMessageWithProgress(slackMessage('hello'), adapter)
      await vi.advanceTimersByTimeAsync(2_000)

      // The reason is in the log and not in the chat.
      expect(editMessage.mock.calls.map(call => String(call[2])).at(-1)).toBe(runErrorText(true))
      const logged = consoleError.mock.calls.map(call => String(call[0])).join('\n')
      expect(logged).toContain('task-long')
      expect(logged).toContain('msg_too_long')
    } finally {
      consoleError.mockRestore()
    }
  })

  it('keeps a long Slack answer intact when tool steps are present', async () => {
    vi.useFakeTimers()
    const response = `${'word '.repeat(3_000)}TAIL`
    deliveredSteps.push({ displayName: 'Read', state: 'success' })
    const { instance, editMessage, sendMessage, adapter } = reader({ response })
    const handle = progressHandle(instance)
    try {
      await handle.handleMessageWithProgress(slackMessage('long'), adapter)
      await vi.advanceTimersByTimeAsync(2_000)
      const posted = [
        ...editMessage.mock.calls.map(call => String(call[2])),
        ...sendMessage.mock.calls.map(call => String(call[1])),
      ].join('')
      expect(posted).toContain('TAIL')
      expect(posted.endsWith('...')).toBe(false)
    } finally {
      deliveredSteps.length = 0
    }
  })

  it('retries a Teams answer when the first send throws', async () => {
    vi.useFakeTimers()
    let answerEdits = 0
    const editMessage = vi.fn(async (_channelId: string, _messageId: string, content: string) => {
      if (content !== 'Teams answer') return
      answerEdits += 1
      if (answerEdits === 1) {
        await new Promise(resolve => setTimeout(resolve, 3_000))
        throw new Error('teams_activity_edit_failed_500')
      }
    })
    const sendMessage = vi.fn(async (_channelId: string, content: string) => {
      if (content === 'Teams answer') throw new Error('teams_activity_failed_500')
      return 'status-1'
    })
    const { instance, adapter } = reader({
      response: 'Teams answer',
      edit: editMessage,
      send: sendMessage,
    })
    const handle = progressHandle(instance)
    const message = slackMessage('hello')
    message.channelType = 'teams'

    await handle.handleMessageWithProgress(message, adapter)
    const terminal = streamCalls.at(-1)!.onTerminal({ taskId: 'task-long', status: 'completed' })
    await vi.advanceTimersByTimeAsync(8_000)
    await terminal

    const posted = editMessage.mock.calls.map(call => String(call[2]))
    expect(posted.filter(text => text === 'Teams answer').length).toBeGreaterThan(1)
    expect(posted.at(-1)).toBe('Teams answer')
    expect(posted.some(text => text.includes("couldn't finish"))).toBe(false)
  })

  it('keeps the status while the host is down and posts the answer when it returns', async () => {
    vi.useFakeTimers()
    let hostUp = false
    const { instance, rpc, editMessage, adapter } = reader({
      getTaskResult: async () => {
        if (!hostUp) throw new Error('host_unreachable')
        return { success: true, status: 'completed' as const, response: 'Late answer' }
      },
    })
    const handle = progressHandle(instance)
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    try {
      await handle.handleMessageWithProgress(slackMessage('Write a long answer'), adapter)
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
      // Liveness: the reader kept reading the unreachable Host.
      expect(rpc.getTaskResult.mock.calls.length).toBeGreaterThan(100)
      expect(editMessage.mock.calls.map(call => String(call[2])).join('\n')).not.toContain(
        "couldn't finish this request"
      )

      hostUp = true
      await vi.advanceTimersByTimeAsync(2_000)
      expect(editMessage.mock.calls.map(call => String(call[2])).at(-1)).toContain('Late answer')
    } finally {
      consoleError.mockRestore()
    }
  }, 30_000)

  it('posts a completed answer when it arrives at the poll deadline', async () => {
    vi.useFakeTimers()
    const startedAt = Date.now()
    const { instance, editMessage, adapter } = reader({
      getTaskResult: async () => {
        if (Date.now() - startedAt < 30 * 60 * 1000) {
          return { success: true, status: 'pending' as const }
        }
        return { success: true, status: 'completed' as const, response: 'Saved answer' }
      },
    })
    const handle = progressHandle(instance)
    await handle.handleMessageWithProgress(slackMessage('Still working'), adapter)
    await vi.advanceTimersByTimeAsync(31 * 60 * 1000)
    expect(editMessage.mock.calls.map(call => String(call[2])).join('\n')).toContain('Saved answer')
    expect(editMessage.mock.calls.map(call => String(call[2])).join('\n')).not.toContain(
      "couldn't finish this request"
    )
  }, 30_000)

  it('stops reading at the poll deadline, shows no error, and still delivers a later answer', async () => {
    vi.useFakeTimers()
    let done = false
    const getTaskResult = vi.fn(async () =>
      done
        ? { success: true, status: 'completed' as const, response: 'Answer after the deadline' }
        : { success: true, status: 'pending' as const }
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { instance, editMessage, adapter } = reader({ getTaskResult })
    const handle = progressHandle(instance)
    const deadlineLines = () =>
      warn.mock.calls.filter(call => String(call[0]).includes('result_poll_deadline_reached'))

    try {
      await handle.handleMessageWithProgress(slackMessage('Still working'), adapter)
      await vi.advanceTimersByTimeAsync(29 * 60 * 1000)
      expect(deadlineLines()).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(2 * 60 * 1000)
      const readsAtDeadline = getTaskResult.mock.calls.length
      expect(readsAtDeadline).toBeGreaterThan(800)
      expect(deadlineLines()).toHaveLength(1)
      expect(JSON.parse(String(deadlineLines()[0]![0]))).toEqual({
        level: 'warn',
        msg: 'result_poll_deadline_reached',
        taskId: 'task-long',
      })

      await vi.advanceTimersByTimeAsync(30 * 60 * 1000)
      expect(getTaskResult.mock.calls.length).toBe(readsAtDeadline)
      expect(deadlineLines()).toHaveLength(1)
      expect(editMessage.mock.calls.map(call => String(call[2])).join('\n')).not.toContain(
        "couldn't finish this request"
      )

      done = true
      await streamCalls.at(-1)!.onTerminal({ taskId: 'task-long', status: 'completed' })
      expect(String(editMessage.mock.calls.at(-1)?.[2])).toBe('Answer after the deadline')
    } finally {
      warn.mockRestore()
    }
  }, 30_000)

  it('a heartbeat moves the poll deadline', async () => {
    vi.useFakeTimers()
    const startedAt = Date.now()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { instance, editMessage, adapter } = reader({
      getTaskResult: async () =>
        Date.now() - startedAt < 40 * 60 * 1000
          ? { success: true, status: 'pending' as const }
          : { success: true, status: 'completed' as const, response: 'Answer at minute 40' },
    })
    const handle = progressHandle(instance)

    try {
      await handle.handleMessageWithProgress(slackMessage('Run shell_exec'), adapter)
      const stream = streamCalls.at(-1)!
      expect(stream.onActivity).toEqual(expect.any(Function))

      await vi.advanceTimersByTimeAsync(20 * 60 * 1000)
      stream.onActivity!()
      await vi.advanceTimersByTimeAsync(21 * 60 * 1000)

      expect(String(editMessage.mock.calls.at(-1)?.[2])).toBe('Answer at minute 40')
    } finally {
      warn.mockRestore()
    }
  }, 30_000)

  it('does not let a later cancelled event replace an answer that is already being delivered', async () => {
    vi.useFakeTimers()
    const answer = 'Short answer ready.'
    const editMessage = vi.fn(async (_channelId: string, _messageId: string, content: string) => {
      if (content === answer) await new Promise(resolve => setTimeout(resolve, 200))
    })
    const { instance, sendMessage, adapter } = reader({
      getTaskResult: () =>
        new Promise(resolve => {
          setTimeout(() => {
            resolve({ success: true, status: 'completed', response: answer })
          }, 10)
        }),
      edit: editMessage,
    })
    const handle = progressHandle(instance)

    await handle.handleMessageWithProgress(slackMessage('answer now'), adapter)
    const processingId = await sendMessage.mock.results[0]!.value
    const stream = streamCalls.at(-1)!
    const terminal = stream.onTerminal({ taskId: 'task-long', status: 'completed' })
    await vi.advanceTimersByTimeAsync(30)
    const cancelled = stream.onTerminal({
      taskId: 'task-long',
      status: 'cancelled',
      reason: 'user_requested',
    })
    await vi.advanceTimersByTimeAsync(500)
    await terminal
    await cancelled

    const edits = editMessage.mock.calls.filter(call => call[1] === processingId)
    expect(String(edits.at(-1)?.[2])).toBe(answer)
    expect(edits.some(call => String(call[2]).includes("couldn't finish"))).toBe(false)
    expect(edits.some(call => String(call[2]).includes('Request cancelled'))).toBe(false)
  })

  it('delivers a completed answer whose result read is slow', async () => {
    vi.useFakeTimers()
    let resolveResult: (value: unknown) => void = () => undefined
    const { instance, editMessage, sendMessage, adapter } = reader({
      getTaskResult: () =>
        new Promise(resolve => {
          resolveResult = resolve
        }),
    })
    const handle = progressHandle(instance)

    await handle.handleMessageWithProgress(slackMessage('answer later'), adapter)
    const processingId = await sendMessage.mock.results[0]!.value
    const terminal = streamCalls.at(-1)!.onTerminal({ taskId: 'task-long', status: 'completed' })
    await vi.advanceTimersByTimeAsync(80)

    resolveResult({ success: true, status: 'completed', response: 'late answer' })
    await terminal
    await vi.advanceTimersByTimeAsync(50)

    const edits = editMessage.mock.calls
      .filter(call => call[1] === processingId)
      .map(call => String(call[2]))
    expect(edits.at(-1)).toBe('late answer')
    expect(edits.some(text => text.includes("couldn't finish"))).toBe(false)
  })

  it('shows an error when a follow-up post returns no ts and keeps the first chunk', async () => {
    vi.useFakeTimers()
    const text = `${'review '.repeat(2_000)}end`
    const sendMessage = vi.fn(async (_channelId: string, content: string) => {
      if (content.includes('Processing') || content.includes("couldn't finish")) return 'status-1'
      return undefined
    })
    const { instance, editMessage, adapter } = reader({
      response: text,
      send: sendMessage,
    })
    const handle = progressHandle(instance)

    await handle.handleMessageWithProgress(slackMessage('Write a long answer'), adapter)
    await vi.advanceTimersByTimeAsync(2_000)

    const processingId = await sendMessage.mock.results[0]!.value
    const edits = editMessage.mock.calls
      .filter(call => call[1] === processingId)
      .map(call => String(call[2]))
    expect(edits.at(-1)?.length).toBeLessThanOrEqual(12_000)
    expect(edits.at(-1)).not.toContain("couldn't finish")
    expect(
      sendMessage.mock.calls
        .map(call => String(call[1]))
        .some(value => value.includes("couldn't finish"))
    ).toBe(true)
  })

  // T-S21-1 (R187, R124, R125, R158): a bubble-mode run whose status message
  // could not be posted delivers its answer without an edit.
  describe('a run whose status message could not be posted', () => {
    type PostOutcome = 'posted' | 'no id' | Error
    const LONG = `${'review '.repeat(4_500)}end`
    const SHORT = 'A short answer.'

    /**
     * A bubble-mode run on a real SlackAdapter: the status post is refused, then
     * the client answers each later post in turn and posts by default after that.
     */
    async function runWithoutStatusMessage(answer: string, postOutcomes: PostOutcome[]) {
      vi.useFakeTimers()
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const slack = new SlackAdapter()
      const clientIndex = slackClients.length
      await slack.connect({ slackBotToken: 'xoxb-fake-test-token' })
      const client = slackClients[clientIndex]!
      client.chat.postMessage.mockImplementationOnce(async () => {
        throw slackRefusal('internal_error')
      })
      for (const [index, outcome] of postOutcomes.entries()) {
        client.chat.postMessage.mockImplementationOnce(async () => {
          if (outcome instanceof Error) throw outcome
          return outcome === 'posted' ? { ok: true, ts: `1710000002.00000${index}` } : { ok: true }
        })
      }
      const { instance } = reader({ response: answer, adapter: slack as ChannelAdapter })
      await progressHandle(instance).handleMessageWithProgress(
        slackMessage('Write an answer'),
        slack as ChannelAdapter
      )
      await vi.advanceTimersByTimeAsync(2_000)
      const posts = () =>
        client.chat.postMessage.mock.calls.map(call => {
          const post = call[0] as { text: string; blocks?: Array<{ text: string }> }
          return post.blocks?.[0]?.text ?? post.text
        })
      return { client, errors, posts }
    }

    function pieces(answer: string): string[] {
      return planSlackReply(answer).flatMap(piece =>
        piece.kind === 'message' ? [piece.markdown] : []
      )
    }

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('posts every piece of a long answer and edits nothing', async () => {
      const expected = pieces(LONG)
      expect(expected).toHaveLength(3)

      const run = await runWithoutStatusMessage(LONG, ['posted', 'posted', 'posted'])

      // The refused status post, then the pieces.
      expect(run.posts().slice(1)).toEqual(expected)
      expect(run.posts().slice(1).join('')).toBe(LONG)
      expect(run.client.chat.update).toHaveBeenCalledTimes(0)
      expect(jsonLines(run.errors, 'run_start_failed')).toHaveLength(1)
      expect(jsonLines(run.errors, 'status_edit_failed')).toEqual([])
      expect(jsonLines(run.errors, 'slack_answer_incomplete')).toEqual([])
    })

    it('posts the error text after the pieces already posted when a later piece fails', async () => {
      const [first, second] = pieces(LONG)

      const run = await runWithoutStatusMessage(LONG, [
        'posted',
        slackRefusal('internal_error'),
        'posted',
      ])

      expect(run.posts().slice(1)).toEqual([first, second, runErrorText(true)])
      expect(run.client.chat.update).toHaveBeenCalledTimes(0)
      expect(jsonLines(run.errors, 'status_edit_failed')).toEqual([])
      expect(jsonLines(run.errors, 'slack_answer_incomplete')).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(5 * 2_000)
      expect(run.posts()).toHaveLength(4)
    })

    it("'error': the answer is refused, the error text is posted and the run ends", async () => {
      const run = await runWithoutStatusMessage(SHORT, [slackRefusal('internal_error'), 'posted'])

      expect(run.posts().slice(1)).toEqual([SHORT, runErrorText(true)])
      expect(run.client.chat.update).toHaveBeenCalledTimes(0)
      expect(jsonLines(run.errors, 'status_edit_failed')).toEqual([])
      expect(jsonLines(run.errors, 'slack_answer_incomplete')).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(5 * 2_000)
      expect(run.posts()).toHaveLength(3)
    })

    it("'unposted': the error text is refused too, and the next poll posts the answer", async () => {
      const run = await runWithoutStatusMessage(SHORT, [
        slackRefusal('internal_error'),
        slackRefusal('internal_error'),
      ])

      expect(run.posts().slice(1)).toEqual([SHORT, runErrorText(true)])
      expect(run.client.chat.update).toHaveBeenCalledTimes(0)
      expect(jsonLines(run.errors, 'status_edit_failed')).toEqual([])
      expect(jsonLines(run.errors, 'result_poll_failed')).toEqual([
        expect.objectContaining({ message: 'slack_answer_unposted' }),
      ])

      await vi.advanceTimersByTimeAsync(2_000)
      expect(run.posts().slice(3)).toEqual([SHORT])
      expect(run.client.chat.update).toHaveBeenCalledTimes(0)
      await vi.advanceTimersByTimeAsync(5 * 2_000)
      expect(run.posts()).toHaveLength(4)
    })
  })
})

/** The plain text of a message for raw `text`. Production has no unescape to compare with. */
function asPlainText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

describe('Slack answer pieces', () => {
  it.each([
    { sent: 3_999, plain: [3_999] },
    { sent: 4_000, plain: [4_000] },
    { sent: 4_001, plain: [4_000] },
  ])('cuts a plain text of $sent characters as sent to its limit', ({ sent, plain }) => {
    // `&` is sent as five characters in the plain text and as itself in the Markdown.
    const answer = `&${'a'.repeat(sent - 5)}`
    expect(asPlainText(answer)).toHaveLength(sent)

    const messages = planSlackReply(answer).filter(piece => piece.kind === 'message')

    expect(messages.map(piece => piece.text.length)).toEqual(plain)
    expect(messages.map(piece => piece.markdown)).toEqual([answer])
  })

  it.each([
    { sent: 11_999, markdown: [11_999], plain: [4_000] },
    { sent: 12_000, markdown: [12_000], plain: [4_000] },
    { sent: 12_001, markdown: [12_000, 1], plain: [4_000, 1] },
  ])(
    'cuts an answer whose Markdown is $sent characters as sent to its limit',
    ({ sent, markdown, plain }) => {
      // The mention is sent with a word joiner, so the raw answer is one character shorter.
      const rest = 'a'.repeat(sent - '<⁠@U1>'.length)

      const messages = planSlackReply(`<@U1>${rest}`).filter(piece => piece.kind === 'message')

      expect(messages.map(piece => piece.markdown.length)).toEqual(markdown)
      expect(messages.map(piece => piece.text.length)).toEqual(plain)
      expect(messages.map(piece => piece.markdown).join('')).toBe(`<⁠@U1>${rest}`)
    }
  )

  it.each([
    { name: 'a user', answer: '<@U123>', markdown: '<⁠@U123>', normalized: '<@U123>' },
    {
      name: 'a labelled user',
      answer: '<@U123|sam>',
      markdown: '<⁠@U123|sam>',
      normalized: '<@U123|sam>',
    },
    { name: 'a channel', answer: '<#C123>', markdown: '<⁠#C123>', normalized: '<#C123>' },
    {
      name: 'a labelled channel',
      answer: '<#C123|general>',
      markdown: '<⁠#C123|general>',
      normalized: '<#C123|general>',
    },
    { name: 'everyone here', answer: '<!here>', markdown: '<⁠!here>', normalized: '<!here>' },
    {
      name: 'a user group',
      answer: '<!subteam^S123>',
      markdown: '<⁠!subteam^S123>',
      normalized: '<!subteam^S123>',
    },
    {
      name: 'a mention in bold',
      answer: '**<!channel>**',
      markdown: '**<⁠!channel>**',
      normalized: '**<!channel>**',
    },
    {
      name: 'a mention as link text',
      answer: '[<@U123>](https://example.com)',
      markdown: '<⁠@U123> (https://example.com)',
      normalized: '<@U123> (https://example.com)',
    },
    {
      name: 'a mention in a table',
      answer: '| <@U123> |\n|---|',
      markdown: '| <⁠@U123> |\n|---|',
      normalized: '| <@U123> |\n|---|',
    },
    {
      name: 'a mention in inline code',
      answer: '`<!channel>`',
      markdown: '`<⁠!channel>`',
      normalized: '`<!channel>`',
    },
    {
      name: 'a mention in a fence',
      answer: '```\n<@U123>\n```',
      markdown: '```\n<⁠@U123>\n```',
      normalized: '```\n<@U123>\n```',
    },
  ])('makes $name inert in the Markdown', ({ answer, markdown, normalized }) => {
    expect(planSlackReply(answer)).toEqual([
      { kind: 'message', markdown, text: asPlainText(normalized) },
    ])
  })

  it.each([
    '<!-- note -->',
    '<!DOCTYPE html>',
    '<!doctype html>',
    '<# not a channel',
    'a < b && c > d',
    '`Map<string, number>`',
    '```\nif (a < b && c > d) {}\n```',
  ])('leaves %j unchanged in the Markdown', answer => {
    expect(planSlackReply(answer)).toEqual([
      { kind: 'message', markdown: answer, text: asPlainText(answer) },
    ])
  })

  it.each([
    {
      name: 'after its @',
      answer: `${'a'.repeat(11_997)}<@U123>`,
      markdown: [`${'a'.repeat(11_997)}<⁠@`, 'U123>'],
    },
    {
      name: 'between its < and its @',
      answer: `${'a'.repeat(11_998)}<@U123>`,
      markdown: [`${'a'.repeat(11_998)}<`, '@U123>'],
    },
    {
      // The start of a doctype reads as a mention, so the word joiner counts.
      name: 'inside a lower-case doctype',
      answer: `${'a'.repeat(11_995)}<!doctype>`,
      markdown: [`${'a'.repeat(11_995)}<⁠!do`, 'ctype>'],
    },
    {
      name: 'in a run of mentions',
      answer: '<@U1>'.repeat(4_000),
      markdown: ['<⁠@U1>'.repeat(2_000), '<⁠@U1>'.repeat(2_000)],
    },
  ])(
    'leaves no live mention and no long piece when the cut falls $name',
    ({ answer, markdown }) => {
      const messages = planSlackReply(answer).filter(piece => piece.kind === 'message')

      expect(messages.map(piece => piece.markdown)).toEqual(markdown)
      for (const piece of messages) {
        expect(piece.markdown.length).toBeLessThanOrEqual(12_000)
      }
    }
  )

  it('splits no surrogate pair at either limit', () => {
    // One pair across character 4,000 and one across character 12,000.
    const answer = `${'a'.repeat(3_999)}😀${'a'.repeat(7_998)}😀${'b'.repeat(20)}`
    const messages = planSlackReply(answer).filter(piece => piece.kind === 'message')

    expect(messages.map(piece => piece.markdown.length)).toEqual([11_999, 22])
    expect(messages[0]?.text).toHaveLength(3_999)
    for (const piece of messages) {
      expect(piece.markdown).not.toMatch(LONE_SURROGATE)
      expect(piece.text).not.toMatch(LONE_SURROGATE)
    }
    expect(messages.map(piece => piece.markdown).join('')).toBe(answer)
  })

  it('splits no escaped character at the limit of the plain text', () => {
    // Every `<` is sent as four characters, after one that shifts them off the limit.
    const answer = `a${'<'.repeat(12_000)}`
    const messages = planSlackReply(answer).filter(piece => piece.kind === 'message')

    expect(messages.map(piece => piece.markdown)).toEqual([`a${'<'.repeat(11_999)}`, '<'])
    expect(messages.map(piece => piece.text.length)).toEqual([3_997, 4])
    for (const piece of messages) {
      expect(piece.text).toMatch(/^a?(&lt;)+$/)
    }
  })

  it('keeps a code block of 12,000 characters as a message and uploads a longer one', () => {
    const fence = (length: number) => '```\n' + 'x'.repeat(length - 8) + '\n```'
    expect(fence(12_000)).toHaveLength(12_000)

    expect(planSlackReply(fence(12_000))).toEqual([
      { kind: 'message', markdown: fence(12_000), text: fence(12_000).slice(0, 4_000) },
    ])
    expect(planSlackReply(fence(12_001))).toEqual([
      { kind: 'snippet', filename: 'reply-part-1.txt', text: fence(12_001) },
    ])
  })

  it('drops the blank space that does not fit beside a full piece', () => {
    const full = 'a'.repeat(12_000)
    expect(planSlackReply(`${full}\n\n\n`)).toEqual([
      { kind: 'message', markdown: full, text: full.slice(0, 4_000) },
    ])
  })

  it('drops the blank space beside a piece that only its word joiner fills', () => {
    const rest = 'a'.repeat(11_994)
    const messages = planSlackReply(`<@U1>${rest}\n`).filter(piece => piece.kind === 'message')

    expect(messages.map(piece => piece.markdown)).toEqual([`<⁠@U1>${rest}`])
    expect(messages[0]?.markdown).toHaveLength(12_000)
  })

  it('sends at most eight follow-up messages and uploads the rest', () => {
    const paragraph = (index: number) => `${index} ${'a'.repeat(11_900)}`
    const answer = Array.from({ length: 12 }, (_, index) => paragraph(index)).join('\n\n')
    const pieces = planSlackReply(answer)

    expect(pieces.map(piece => piece.kind)).toEqual([
      ...Array.from({ length: 9 }, () => 'message'),
      'snippet',
    ])
    expect(pieces.at(-1)).toEqual(expect.objectContaining({ filename: 'reply-rest.txt' }))
    expect(
      pieces.map(piece => (piece.kind === 'message' ? piece.markdown : piece.text)).join('')
    ).toBe(answer)
  })
})

/** The shape @slack/web-api throws for a platform error. */
function slackRefusal(code: string): Error {
  return Object.assign(new Error(`An API error occurred: ${code}`), {
    code: 'slack_webapi_platform_error',
    data: { ok: false, error: code },
  })
}

describe('Slack answer delivery without edit', () => {
  const THREE_PIECES = `${'review '.repeat(4_500)}end`
  const FENCE = '```\n' + 'x'.repeat(13_000) + '\n```'
  const INTRO = 'Here is the module.\n\n'

  type PostOutcome = 'posted' | 'no id' | Error

  /** Delivers through a real SlackAdapter whose client answers each post in turn. */
  async function deliver(answer: string, postOutcomes: PostOutcome[], uploadError?: Error) {
    const slack = new SlackAdapter()
    const clientIndex = slackClients.length
    await slack.connect({ slackBotToken: 'xoxb-fake-test-token' })
    const client = slackClients[clientIndex]!
    for (const [index, outcome] of postOutcomes.entries()) {
      client.chat.postMessage.mockImplementationOnce(async () => {
        if (outcome instanceof Error) throw outcome
        return outcome === 'posted' ? { ok: true, ts: `1710000001.00000${index}` } : { ok: true }
      })
    }
    if (uploadError) client.files.uploadV2.mockRejectedValueOnce(uploadError)
    const onApiError = vi.fn((_err: unknown, _op: string) => undefined)

    const outcome = await deliverSlackAnswerOutcome(
      {
        taskId: 'task-thread',
        retryWhenNothingPosted: false,
        post: async (content, fallbackText) => {
          const ts = await slack.sendMessage(
            'D123',
            fallbackText ?? content,
            '1710000000.000001',
            undefined,
            {
              runId: 'task-thread',
              ...(fallbackText === undefined ? {} : { slackMarkdown: content }),
            }
          )
          if (!ts) throw new Error('slack_post_failed')
        },
        uploadSnippet: (filename, text) =>
          slack.uploadTextSnippet('D123', text, filename, '1710000000.000001', 'task-thread'),
        onApiError,
      },
      answer
    )

    const posts = client.chat.postMessage.mock.calls.map(
      call => call[0] as { text: string; blocks?: Array<{ type: string; text: string }> }
    )
    return {
      outcome,
      /** The Markdown of each post, or its plain text when it carried no block. */
      posts: posts.map(post => post.blocks?.[0]?.text ?? post.text),
      blockCounts: posts.map(post => post.blocks?.length ?? 0),
      uploads: client.files.uploadV2.mock.calls.length,
      updates: client.chat.update.mock.calls.length,
      failedOps: onApiError.mock.calls.map(call => call[1]),
    }
  }

  function markdownOf(answer: string): string[] {
    return planSlackReply(answer).flatMap(piece =>
      piece.kind === 'message' ? [piece.markdown] : []
    )
  }

  it('posts every piece in order, one block in each, and edits nothing', async () => {
    const pieces = markdownOf(THREE_PIECES)
    expect(pieces).toHaveLength(3)

    const run = await deliver(THREE_PIECES, ['posted', 'posted', 'posted'])

    expect(run).toEqual({
      outcome: { result: 'delivered', posted: true },
      posts: pieces,
      blockCounts: [1, 1, 1],
      uploads: 0,
      updates: 0,
      failedOps: [],
    })
    expect(run.posts.join('')).toBe(THREE_PIECES)
  })

  it('posts the error text after the pieces already posted when a later piece fails', async () => {
    const [first, second] = markdownOf(THREE_PIECES)

    const run = await deliver(THREE_PIECES, ['posted', slackRefusal('internal_error'), 'posted'])

    expect(run).toEqual({
      outcome: { result: 'error', posted: true },
      posts: [first, second, runErrorText(true)],
      blockCounts: [1, 1, 0],
      uploads: 0,
      updates: 0,
      failedOps: ['chat.postMessage'],
    })
  })

  it('posts the error text when a snippet upload fails after a posted piece', async () => {
    const run = await deliver(
      `${INTRO}${FENCE}`,
      ['posted', 'posted'],
      slackRefusal('missing_scope')
    )

    expect(run).toEqual({
      outcome: { result: 'error', posted: true },
      posts: [INTRO, runErrorText(false)],
      blockCounts: [1, 0],
      uploads: 1,
      updates: 0,
      failedOps: ['files.upload'],
    })
  })

  it('uploads an answer that is one oversize code block and posts no message', async () => {
    const run = await deliver(FENCE, [])

    expect(run).toEqual({
      outcome: { result: 'delivered', posted: true },
      posts: [],
      blockCounts: [],
      uploads: 1,
      updates: 0,
      failedOps: [],
    })
  })

  // Every case starts with a first piece that Slack did not take, so no piece is written.
  it.each([
    {
      name: 'a refused block: the error text goes out with no block',
      first: slackRefusal('invalid_blocks'),
      last: 'posted' as const,
      retryable: true,
      outcome: { result: 'error', posted: true },
    },
    {
      name: 'a post that returned no message id',
      first: 'no id' as const,
      last: 'posted' as const,
      retryable: true,
      outcome: { result: 'error', posted: true },
    },
    {
      name: 'a permanent refusal, and the error text is posted',
      first: slackRefusal('channel_not_found'),
      last: 'posted' as const,
      retryable: false,
      outcome: { result: 'error', posted: true },
    },
    {
      name: 'a permanent refusal of both posts',
      first: slackRefusal('channel_not_found'),
      last: slackRefusal('is_archived'),
      retryable: false,
      outcome: { result: 'error', posted: false },
    },
    {
      name: 'a permanent refusal, and only the last post can be tried again',
      first: slackRefusal('channel_not_found'),
      last: slackRefusal('internal_error'),
      retryable: false,
      outcome: { result: 'unposted', posted: false },
    },
    {
      name: 'a temporary refusal, and the last post returned no message id',
      first: slackRefusal('internal_error'),
      last: 'no id' as const,
      retryable: true,
      outcome: { result: 'unposted', posted: false },
    },
  ])('tries the error text once after $name', async ({ first, last, retryable, outcome }) => {
    const run = await deliver('A short answer.', [first, last])

    expect(run).toEqual({
      outcome,
      posts: ['A short answer.', runErrorText(retryable)],
      blockCounts: [1, 0],
      uploads: 0,
      updates: 0,
      failedOps:
        last === 'posted' ? ['chat.postMessage'] : ['chat.postMessage', 'chat.postMessage'],
    })
  })

  it('ends with an error when a piece was posted and the error text was not', async () => {
    const [first, second] = markdownOf(THREE_PIECES)
    const refusal = slackRefusal('internal_error')

    const run = await deliver(THREE_PIECES, ['posted', refusal, refusal])

    expect(run).toEqual({
      outcome: { result: 'error', posted: true },
      posts: [first, second, runErrorText(true)],
      blockCounts: [1, 1, 0],
      uploads: 0,
      updates: 0,
      failedOps: ['chat.postMessage', 'chat.postMessage'],
    })
  })
})

const LOST_CONNECTION = '⚠️ Lost connection to processing stream.'
const STILL_PROCESSING = 'Still processing — taking longer than usual…'
const NO_PENDING_APPROVAL =
  'No pending approval found. Send a message first that triggers a tool requiring approval.'

function editTexts(editMessage: ReturnType<typeof vi.fn>): string[] {
  return editMessage.mock.calls.map(call => String(call[2]))
}

function deadlineLines(warn: ReturnType<typeof vi.spyOn>) {
  return jsonLines(warn, 'result_poll_deadline_reached')
}

describe('Slack runs with an approval or a long reply', () => {
  afterEach(() => {
    streamCalls.length = 0
    slackClients.length = 0
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('an approval older than 10 minutes is swept and a click answers "No pending approval found"', async () => {
    vi.useFakeTimers()
    let pausedAt: number | null = null
    // The Host answers waiting_approval for 10 minutes after it stored the
    // pause, then pending, as dev's Host does.
    const { instance, rpc, editMessage, sendMessage, adapter } = reader({
      registerAdapter: true,
      getTaskResult: async () =>
        pausedAt !== null && Date.now() - pausedAt < 10 * MINUTE
          ? waitingApproval()
          : pendingResult,
    })
    const state = internals(instance)

    await progressHandle(instance).handleMessageWithProgress(
      slackMessage('Run a long tool'),
      adapter
    )
    pausedAt = Date.now()
    await streamCalls.at(-1)!.onSuspended(suspendedEvent)

    // Liveness: the prompt edit was seen before the sweep.
    const prompt = editMessage.mock.calls.at(-1)!
    expect(String(prompt[2])).toContain(PROMPT)
    const blocks =
      (prompt[3] as { slackBlocks?: Array<{ elements?: Array<{ value?: string }> }> } | undefined)
        ?.slackBlocks ?? []
    const approveValue = blocks
      .flatMap(block => block.elements ?? [])
      .map(element => element.value)
      .find(value => value?.startsWith('tool:a:'))
    expect(approveValue).toEqual(expect.any(String))
    expect([...state.pendingApprovals.values()].map(entry => entry.requestId)).toEqual([
      'approval-1',
    ])

    await vi.advanceTimersByTimeAsync(10 * MINUTE + 2_000)
    state.cleanupStaleApprovals()
    expect(state.pendingApprovals.size).toBe(0)

    const repliesBefore = sendMessage.mock.calls.length
    await instance.handleMessages([slackEvent(approveValue!, '01')])

    expect(sendMessage.mock.calls.slice(repliesBefore).map(call => String(call[1]))).toEqual([
      NO_PENDING_APPROVAL,
    ])
    expect(rpc.sendApproval).not.toHaveBeenCalled()
  }, 30_000)

  it('stops reading at the poll deadline during an undecided approval, logs once, and still delivers a later terminal', async () => {
    vi.useFakeTimers()
    let pausedAt: number | null = null
    let done = false
    const getTaskResult = vi.fn(async () => {
      if (done) return completedResult('Answer after the deadline')
      if (pausedAt !== null && Date.now() - pausedAt < 10 * MINUTE) return waitingApproval()
      return pendingResult
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { instance, editMessage, adapter } = reader({ getTaskResult })

    try {
      await progressHandle(instance).handleMessageWithProgress(
        slackMessage('Run a long tool'),
        adapter
      )
      const stream = streamCalls.at(-1)!
      await vi.advanceTimersByTimeAsync(MINUTE)
      pausedAt = Date.now()
      await stream.onSuspended(suspendedEvent)
      expect(editTexts(editMessage).at(-1)).toContain(PROMPT)

      await vi.advanceTimersByTimeAsync(28 * MINUTE)
      const readsBeforeDeadline = getTaskResult.mock.calls.length
      // Liveness: the loop read the Host while the approval was undecided.
      expect(readsBeforeDeadline).toBeGreaterThan(0)
      expect(deadlineLines(warn)).toHaveLength(0)

      await vi.advanceTimersByTimeAsync(2 * MINUTE)
      expect(deadlineLines(warn)).toEqual([
        { level: 'warn', msg: 'result_poll_deadline_reached', taskId: 'task-long' },
      ])
      const readsAtDeadline = getTaskResult.mock.calls.length
      expect(readsAtDeadline).toBeGreaterThan(readsBeforeDeadline)

      await vi.advanceTimersByTimeAsync(30 * MINUTE)
      expect(getTaskResult.mock.calls.length).toBe(readsAtDeadline)
      expect(deadlineLines(warn)).toHaveLength(1)

      done = true
      await stream.onTerminal({ taskId: 'task-long', status: 'completed' })
      expect(editTexts(editMessage).at(-1)).toBe('Answer after the deadline')
    } finally {
      warn.mockRestore()
    }
  }, 30_000)

  it.each([
    { decision: '\\approve', answer: 'The tool ran.', call: 'sendApproval' as const },
    { decision: '\\deny', answer: 'The tool was not run.', call: 'sendDenial' as const },
  ])(
    'a decision moves the poll deadline ($call)',
    async ({ decision, answer, call }) => {
      vi.useFakeTimers()
      const startedAt = Date.now()
      let decided = false
      // No stream event reaches the reader in this run: only the loop reads.
      const getTaskResult = vi.fn(async () => {
        const elapsed = Date.now() - startedAt
        if (!decided) return elapsed >= 20 * MINUTE ? waitingApproval() : pendingResult
        return elapsed >= 31 * MINUTE ? completedResult(answer) : pendingResult
      })
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { instance, rpc, editMessage, adapter } = reader({
        getTaskResult,
        registerAdapter: true,
      })

      try {
        await progressHandle(instance).handleMessageWithProgress(
          slackMessage('Run a long tool'),
          adapter
        )
        await vi.advanceTimersByTimeAsync(21 * MINUTE)
        expect(editTexts(editMessage).at(-1)).toContain(PROMPT)

        await vi.advanceTimersByTimeAsync(8 * MINUTE)
        decided = true
        await instance.handleMessages([slackEvent(decision, '02')])
        expect(rpc[call]).toHaveBeenCalledTimes(1)

        await vi.advanceTimersByTimeAsync(MINUTE)
        const readsAtMinute30 = getTaskResult.mock.calls.length
        await vi.advanceTimersByTimeAsync(MINUTE + 2_000)

        expect(getTaskResult.mock.calls.length).toBeGreaterThan(readsAtMinute30)
        expect(editTexts(editMessage).at(-1)).toBe(answer)
        expect(deadlineLines(warn)).toHaveLength(0)
      } finally {
        warn.mockRestore()
      }
    },
    30_000
  )

  it('an approve restarts a loop that stopped at the deadline', async () => {
    vi.useFakeTimers()
    const startedAt = Date.now()
    let approved = false
    // No stream event reaches the reader in this run: only the loop reads.
    const getTaskResult = vi.fn(async () => {
      if (approved) return completedResult('The tool ran after the restart.')
      return Date.now() - startedAt >= 25 * MINUTE ? waitingApproval() : pendingResult
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { instance, rpc, editMessage, adapter } = reader({
      getTaskResult,
      registerAdapter: true,
    })

    try {
      await progressHandle(instance).handleMessageWithProgress(
        slackMessage('Run a long tool'),
        adapter
      )
      await vi.advanceTimersByTimeAsync(26 * MINUTE)
      expect(editTexts(editMessage).at(-1)).toContain(PROMPT)

      await vi.advanceTimersByTimeAsync(5 * MINUTE)
      const readsAtStop = getTaskResult.mock.calls.length
      await vi.advanceTimersByTimeAsync(MINUTE)
      // Liveness: the loop stopped at its deadline before the approve.
      expect(deadlineLines(warn)).toHaveLength(1)
      expect(getTaskResult.mock.calls.length).toBe(readsAtStop)

      approved = true
      await instance.handleMessages([slackEvent('\\approve', '03')])
      expect(rpc.sendApproval).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(2_000)

      expect(getTaskResult.mock.calls.length).toBeGreaterThan(readsAtStop)
      expect(editTexts(editMessage).at(-1)).toBe('The tool ran after the restart.')
    } finally {
      warn.mockRestore()
    }
  }, 30_000)

  describe('a stream error replaces an undecided prompt as on dev', () => {
    it('case 1: a transport error with the prompt on screen', async () => {
      vi.useFakeTimers()
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { instance, editMessage, adapter } = reader({
        getTaskResult: async () => waitingApproval(),
      })

      try {
        await progressHandle(instance).handleMessageWithProgress(
          slackMessage('Run a long tool'),
          adapter
        )
        const stream = streamCalls.at(-1)!
        await stream.onSuspended(suspendedEvent)
        // Liveness: the prompt edit was attempted first.
        expect(editTexts(editMessage).at(-1)).toContain(PROMPT)

        await stream.onError('socket hang up')

        // Liveness: the error reached onError.
        expect(jsonLines(errors, 'progress_stream_failed')).toHaveLength(1)
        expect(editTexts(editMessage).at(-1)).toBe(LOST_CONNECTION)
        expect(
          [...internals(instance).pendingApprovals.values()].map(entry => entry.requestId)
        ).toEqual(['approval-1'])
      } finally {
        errors.mockRestore()
      }
    })

    it('case 2: task_not_found_or_expired after the loop stopped at its deadline', async () => {
      vi.useFakeTimers()
      const startedAt = Date.now()
      let hostDown = false
      const getTaskResult = vi.fn(async () => {
        if (hostDown) throw new Error('host unreachable')
        return Date.now() - startedAt >= 25 * MINUTE ? waitingApproval() : pendingResult
      })
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { instance, editMessage, adapter } = reader({ getTaskResult })

      try {
        await progressHandle(instance).handleMessageWithProgress(
          slackMessage('Run a long tool'),
          adapter
        )
        const stream = streamCalls.at(-1)!
        await vi.advanceTimersByTimeAsync(25 * MINUTE)
        await stream.onSuspended(suspendedEvent)
        // Liveness: the prompt edit was attempted first.
        expect(editTexts(editMessage).at(-1)).toContain(PROMPT)

        await vi.advanceTimersByTimeAsync(6 * MINUTE)
        expect(deadlineLines(warn)).toHaveLength(1)
        const readsAtStop = getTaskResult.mock.calls.length

        hostDown = true
        await stream.onError('task_not_found_or_expired')

        // Liveness: the error reached onError, and its read rejected.
        expect(jsonLines(errors, 'progress_stream_failed')).toHaveLength(1)
        expect(jsonLines(errors, 'task_reconcile_failed')).toHaveLength(1)
        expect(getTaskResult.mock.calls.length).toBe(readsAtStop + 1)
        expect(editTexts(editMessage).at(-1)).toBe(STILL_PROCESSING)

        // The loop had stopped: a read after the edit witnesses the restart.
        await vi.advanceTimersByTimeAsync(2_000)
        expect(getTaskResult.mock.calls.length).toBeGreaterThan(readsAtStop + 1)
        expect(editTexts(editMessage).at(-1)).toBe(STILL_PROCESSING)
        expect(
          [...internals(instance).pendingApprovals.values()].map(entry => entry.requestId)
        ).toEqual(['approval-1'])
      } finally {
        warn.mockRestore()
        errors.mockRestore()
      }
    }, 30_000)

    it('case 3: the prompt edit fails, then a transport error', async () => {
      vi.useFakeTimers()
      const promptEdit = deferred<void>()
      const editMessage = vi.fn(
        async (_channelId: string, _messageId: string, content: string): Promise<void> => {
          if (content.includes(PROMPT)) return promptEdit.promise
        }
      )
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { instance, adapter } = reader({
        edit: editMessage,
        getTaskResult: async () => waitingApproval(),
      })

      try {
        await progressHandle(instance).handleMessageWithProgress(
          slackMessage('Run a long tool'),
          adapter
        )
        const stream = streamCalls.at(-1)!
        const handling = Promise.resolve(stream.onSuspended(suspendedEvent))
        await vi.advanceTimersByTimeAsync(0)
        // Liveness: the prompt edit was attempted first.
        expect(editTexts(editMessage).filter(text => text.includes(PROMPT))).toHaveLength(1)

        const erroring = Promise.resolve(stream.onError('socket hang up'))
        await vi.advanceTimersByTimeAsync(0)
        promptEdit.reject(new Error('chat.update failed'))
        await handling
        await erroring

        // Liveness: the error reached onError.
        expect(jsonLines(errors, 'progress_stream_failed')).toHaveLength(1)
        expect(jsonLines(errors, 'status_edit_failed')).toHaveLength(1)
        expect(editTexts(editMessage).at(-1)).toBe(LOST_CONNECTION)
        expect(
          [...internals(instance).pendingApprovals.values()].map(entry => entry.requestId)
        ).toEqual(['approval-1'])
      } finally {
        errors.mockRestore()
      }
    })
  })

  it('a prompt read during a chunked delivery is not shown', async () => {
    vi.useFakeTimers()
    const answer = `${'review '.repeat(2_000)}end`
    const heldRead = deferred<unknown>()
    let reads = 0
    const getTaskResult = vi.fn(() => {
      reads += 1
      return reads === 1 ? heldRead.promise : Promise.resolve(completedResult(answer))
    })
    const heldPost = deferred<string>()
    let postHeld = false
    const sendMessage = vi.fn(async (_channelId: string, content: string) => {
      if (content.includes('Processing')) return 'status-1'
      if (!postHeld) {
        postHeld = true
        return heldPost.promise
      }
      return 'ts-later'
    })
    const { instance, editMessage, adapter } = reader({ getTaskResult, send: sendMessage })

    await progressHandle(instance).handleMessageWithProgress(
      slackMessage('Write a long answer'),
      adapter
    )
    const stream = streamCalls.at(-1)!
    let suspendedSettled = false
    const suspending = Promise.resolve(stream.onSuspended(suspendedEvent)).then(() => {
      suspendedSettled = true
    })
    expect(getTaskResult).toHaveBeenCalledTimes(1)

    // The loop reads the answer and its delivery holds the post of piece two.
    await vi.advanceTimersByTimeAsync(2_000)
    expect(postHeld).toBe(true)

    heldRead.resolve(waitingApproval())
    await suspending
    // Liveness: the held onSuspended read resolved with waiting_approval while
    // the piece post was held.
    await expect(getTaskResult.mock.results[0]!.value).resolves.toEqual(waitingApproval())
    expect(suspendedSettled).toBe(true)

    heldPost.resolve('ts-2')
    await vi.advanceTimersByTimeAsync(0)

    const edits = editTexts(editMessage)
    expect(edits.some(text => text.includes(PROMPT))).toBe(false)
    const posted = sendMessage.mock.calls.slice(1).map(postedText)
    expect(posted.length).toBeGreaterThan(0)
    expect([editedText(editMessage.mock.calls.at(-1)!), ...posted].join('')).toBe(answer)
  })

  it('a cancelled terminal during a chunked delivery adds no edit', async () => {
    vi.useFakeTimers()
    const answer = `${'review '.repeat(4_500)}end`
    const heldPost = deferred<string>()
    let posts = 0
    const sendMessage = vi.fn(async (_channelId: string, content: string) => {
      if (content.includes('Processing')) return 'status-1'
      posts += 1
      if (posts === 2) return heldPost.promise
      return `ts-${posts}`
    })
    const { instance, editMessage, adapter } = reader({ response: answer, send: sendMessage })

    await progressHandle(instance).handleMessageWithProgress(
      slackMessage('Write a long answer'),
      adapter
    )
    const stream = streamCalls.at(-1)!
    // The loop reads the answer; its delivery edits the first piece, posts the
    // second and holds the third.
    await vi.advanceTimersByTimeAsync(2_000)
    // Liveness: the delivery had posted a piece before the terminal.
    expect(posts).toBe(2)
    const editsBeforeTerminal = editTexts(editMessage)
    expect(editsBeforeTerminal).toHaveLength(1)
    expect(stream.close).not.toHaveBeenCalled()

    await stream.onTerminal({ taskId: 'task-long', status: 'cancelled', reason: 'user_requested' })
    // Liveness: the terminal reached onTerminal, which closed the stream.
    expect(stream.close).toHaveBeenCalledTimes(1)
    expect(editTexts(editMessage)).toEqual(editsBeforeTerminal)

    heldPost.resolve('ts-2')
    await vi.advanceTimersByTimeAsync(0)

    const edits = editTexts(editMessage)
    expect(edits.some(text => text.includes('Request cancelled'))).toBe(false)
    const posted = sendMessage.mock.calls.slice(1).map(postedText)
    expect(posted).toHaveLength(2)
    expect([editedText(editMessage.mock.calls.at(-1)!), ...posted].join('')).toBe(answer)
  })

  it('uploads an oversize fence through a real SlackAdapter and posts no fence', async () => {
    vi.useFakeTimers()
    const paragraph = 'Here is the generated module.'
    const fence = '```\n' + 'const alpha = 1\n'.repeat(800) + '```'
    expect(fence.length).toBeGreaterThan(12_000)
    const answer = `${paragraph}\n\n${fence}`
    const slack = new SlackAdapter()
    const clientsBefore = slackClients.length
    await slack.connect({ slackBotToken: 'xoxb-fake-test-token' })
    // connect builds the chat client first, then the client that reads file
    // details and the one that sends the thread status (SlackAdapter.connect in
    // src/channels/slack.ts).
    expect(slackClients.length).toBe(clientsBefore + 3)
    const client = slackClients[clientsBefore]!
    // Production builds a SlackAdapter for every Slack channel (main.ts
    // initializeAdapters: `new SlackAdapter()`).
    const { instance } = reader({ response: answer, adapter: slack })

    await progressHandle(instance).handleMessageWithProgress(
      slackMessage('Write the module'),
      slack
    )
    await vi.advanceTimersByTimeAsync(2_000)

    // Liveness: the plan had a snippet, and chat.update carried the first piece.
    const updates = client.chat.update.mock.calls.map(call => String(call[0].text))
    expect(updates.at(-1)).toContain(paragraph)
    expect(updates.some(text => text.includes('const alpha = 1'))).toBe(false)

    expect(client.files.uploadV2).toHaveBeenCalledTimes(1)
    const upload = client.files.uploadV2.mock.calls[0]![0] as {
      file_uploads: Array<{ file: Buffer; filename: string }>
    }
    expect(upload.file_uploads).toHaveLength(1)
    expect(upload.file_uploads[0]!.filename).toBe('reply-part-2.txt')
    expect(upload.file_uploads[0]!.file.toString('utf8')).toContain(fence)

    const posts = client.chat.postMessage.mock.calls.map(call => String(call[0].text))
    expect(posts.some(text => text.includes('const alpha = 1'))).toBe(false)
  })

  it('an oversize fence on a non-Slack adapter ends in the error text', async () => {
    vi.useFakeTimers()
    const paragraph = 'Here is the generated module.'
    const fence = '```\n' + 'const alpha = 1\n'.repeat(800) + '```'
    const answer = `${paragraph}\n\n${fence}`
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    // A mock adapter: production cannot pair a Slack message with it.
    const { instance, editMessage, sendMessage, adapter } = reader({ response: answer })

    try {
      await progressHandle(instance).handleMessageWithProgress(
        slackMessage('Write the module'),
        adapter
      )
      await vi.advanceTimersByTimeAsync(2_000)

      // Liveness: deliverSlackAnswer reached the snippet after the
      // acknowledgement edit.
      const edits = editTexts(editMessage)
      expect(edits.some(text => text.includes(paragraph))).toBe(true)

      const sends = sendMessage.mock.calls.map(call => String(call[1]))
      expect(sends.some(text => text.includes('const alpha = 1'))).toBe(false)
      expect(jsonLines(errors, 'slack_api_error')).toEqual([
        expect.objectContaining({ taskId: 'task-long', op: 'files.upload' }),
      ])
      expect([...edits, ...sends]).toContain(runErrorText(true))
    } finally {
      errors.mockRestore()
    }
  })
})

describe('Slack answers sent by the reader as Markdown blocks', () => {
  const TABLE = '# Title\n\n**bold** <!channel>\n\n| a | b |\n| - | - |\n| 1 | 2 |'
  const THREE_PIECES = `${'review '.repeat(4_500)}end`
  const IMAGE: Attachment = {
    id: 'att-1',
    kind: 'image',
    mimeType: 'image/png',
    encoding: 'base64',
    dataBase64: 'AA==',
  }

  type SlackCall = { text: string; thread_ts?: string; blocks?: unknown[] }

  /** A reader over a real SlackAdapter, with what its client was asked to send. */
  async function slackReader(options: Parameters<typeof reader>[0]) {
    const slack = new SlackAdapter()
    const clientIndex = slackClients.length
    await slack.connect({ slackBotToken: 'xoxb-fake-test-token' })
    const client = slackClients[clientIndex]!
    return {
      ...reader({ ...options, adapter: slack, registerAdapter: true }),
      client,
      posts: () => client.chat.postMessage.mock.calls.map(call => call[0] as SlackCall),
      updates: () => client.chat.update.mock.calls.map(call => call[0] as SlackCall),
    }
  }

  const block = (piece: { markdown: string }) => [{ type: 'markdown', text: piece.markdown }]

  function messagesOf(answer: string) {
    const messages = planSlackReply(answer).filter(piece => piece.kind === 'message')
    expect(messages.length).toBeGreaterThan(0)
    return messages
  }

  function pollCronResults(instance: InstanceType<typeof ChannelReader>): Promise<void> {
    return (instance as unknown as { pollCronResults(): Promise<void> }).pollCronResults()
  }

  const cronResult = (response: string, attachments?: Attachment[]) => ({
    id: 'cron-result-1',
    origin: { channelType: 'slack', channelId: 'D123', sender: 'U123' },
    response,
    attachments,
    cronJobId: 'cron-1',
    cronJobName: 'report',
    // A result as mcp-host stores it: its age decides whether a failed post is told.
    timestamp: new Date().toISOString(),
  })

  afterEach(() => {
    streamCalls.length = 0
    slackClients.length = 0
    deliveredSteps.length = 0
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('a run writes the answer over the status message and posts the rest, with no tools line', async () => {
    vi.useFakeTimers()
    deliveredSteps.push({ displayName: 'Shell', state: 'success' })
    const answer = `${TABLE}\n\n${THREE_PIECES}`
    const pieces = messagesOf(answer)
    expect(pieces.length).toBeGreaterThan(1)
    const h = await slackReader({ response: answer })

    await progressHandle(h.instance).handleMessageWithProgress(slackMessage('report'), h.adapter)
    await vi.advanceTimersByTimeAsync(2_000)

    expect(h.updates()).toEqual([
      expect.objectContaining({ text: pieces[0]!.text, blocks: block(pieces[0]!) }),
    ])
    // The first post is the status message.
    expect(h.posts().slice(1)).toEqual(
      pieces
        .slice(1)
        .map(piece => expect.objectContaining({ text: piece.text, blocks: block(piece) }))
    )
  })

  it('a run edits the status message with the normalized answer links', async () => {
    vi.useFakeTimers()
    const answer = '[docs](https://docs.example.com/guide)'
    const h = await slackReader({ response: answer })

    await progressHandle(h.instance).handleMessageWithProgress(slackMessage('report'), h.adapter)
    await vi.advanceTimersByTimeAsync(2_000)

    expect(h.updates()).toEqual([
      expect.objectContaining({
        channel: 'D123',
        text: 'docs (https://docs.example.com/guide)',
        blocks: [{ type: 'markdown', text: 'docs (https://docs.example.com/guide)' }],
      }),
    ])
  })

  it.each([
    { name: 'a run with no answer text', result: completedResult(''), text: 'Done.' },
    {
      name: 'a terminal event whose result is not stored yet',
      result: pendingResult,
      text: 'Final response is still syncing.',
    },
  ])('$name shows "$text" with no tools line', async ({ result, text }) => {
    vi.useFakeTimers()
    deliveredSteps.push({ displayName: 'Shell', state: 'success' })
    const h = await slackReader({ getTaskResult: async () => result })

    await progressHandle(h.instance).handleMessageWithProgress(slackMessage('report'), h.adapter)
    await streamCalls.at(-1)!.onTerminal({ taskId: 'task-long', status: 'completed' })

    expect(h.updates().map(call => call.text)).toEqual([text])
  })

  it('a result read that fails after the terminal event shows the syncing text with no tools line', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    deliveredSteps.push({ displayName: 'Shell', state: 'success' })
    const h = await slackReader({
      getTaskResult: async () => {
        throw new Error('host_unreachable')
      },
    })

    await progressHandle(h.instance).handleMessageWithProgress(slackMessage('report'), h.adapter)
    await streamCalls.at(-1)!.onTerminal({ taskId: 'task-long', status: 'completed' })

    expect(h.updates().map(call => call.text)).toEqual(['Final response is still syncing.'])
  })

  it('a create that returns the answer posts every piece in the thread, then the attachments once', async () => {
    const answer = `${TABLE}\n\n${THREE_PIECES}`
    const pieces = messagesOf(answer)
    const h = await slackReader({})
    h.rpc.sendMessage.mockResolvedValueOnce({
      ...completedResult(answer),
      attachments: [IMAGE],
    } as never)

    await progressHandle(h.instance).handleMessageWithProgress(
      { ...slackMessage('report'), replyToMessageId: '1710000000.000001' },
      h.adapter
    )

    const posts = h.posts()
    expect(posts).toHaveLength(pieces.length + 1)
    expect(posts.slice(0, -1)).toEqual(
      pieces.map(piece => expect.objectContaining({ text: piece.text, blocks: block(piece) }))
    )
    expect(posts.at(-1)!.blocks).toBeUndefined()
    expect(posts.map(post => post.thread_ts)).toEqual(posts.map(() => '1710000000.000001'))
    expect(h.updates()).toEqual([])
  })

  it('a create whose second piece Slack refuses ends in the error text, with no attachments', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const [first, second] = messagesOf(THREE_PIECES)
    const h = await slackReader({})
    h.rpc.sendMessage.mockResolvedValueOnce({
      ...completedResult(THREE_PIECES),
      attachments: [IMAGE],
    } as never)
    h.client.chat.postMessage
      .mockResolvedValueOnce({ ok: true, ts: '1710000001.000001' })
      .mockRejectedValueOnce(slackRefusal('internal_error'))

    await progressHandle(h.instance).handleMessageWithProgress(slackMessage('report'), h.adapter)

    expect(h.posts().map(post => post.text)).toEqual([
      first!.text,
      second!.text,
      runErrorText(true),
    ])
    expect(jsonLines(errors, 'slack_api_error')).toContainEqual(
      expect.objectContaining({
        op: 'chat.postMessage',
        code: 'internal_error',
        messageId: '1710000000.000001',
      })
    )
  })

  // R1-H1: the reply of a create has no retry, so a refused first piece is
  // told with the error text and the attachments do not follow.
  it('a create whose first piece Slack refuses once ends in the error text (T-H1-6)', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const [first] = messagesOf(THREE_PIECES)
    const h = await slackReader({})
    h.rpc.sendMessage.mockResolvedValueOnce({
      ...completedResult(THREE_PIECES),
      attachments: [IMAGE],
    } as never)
    h.client.chat.postMessage.mockRejectedValueOnce(slackRefusal('internal_error'))

    await progressHandle(h.instance).handleMessageWithProgress(slackMessage('report'), h.adapter)

    expect(h.posts().map(post => post.text)).toEqual([first!.text, runErrorText(true)])
    // Witness: the refusal was logged by the reply path.
    expect(jsonLines(errors, 'slack_api_error')).toContainEqual(
      expect.objectContaining({ op: 'chat.postMessage', messageId: '1710000000.000001' })
    )
  })

  it('a scheduled result posts every piece and the attachments, then is acknowledged', async () => {
    const answer = `${TABLE}\n\n${THREE_PIECES}`
    const pieces = messagesOf(answer)
    const h = await slackReader({ cronResults: [cronResult(answer, [IMAGE])] })

    await pollCronResults(h.instance)

    const posts = h.posts()
    expect(posts).toHaveLength(pieces.length + 1)
    expect(posts.slice(0, -1)).toEqual(
      pieces.map(piece => expect.objectContaining({ text: piece.text, blocks: block(piece) }))
    )
    expect(posts.at(-1)!.blocks).toBeUndefined()
    expect(h.rpc.acknowledgeCronResult).toHaveBeenCalledTimes(1)
    expect(h.rpc.acknowledgeCronResult).toHaveBeenCalledWith(
      'cron-result-1',
      expect.objectContaining({ channelId: 'D123' })
    )
  })

  it('a scheduled result that leaves nothing in the channel is not acknowledged', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const h = await slackReader({ cronResults: [cronResult('A short report.')] })
    h.client.chat.postMessage.mockRejectedValue(slackRefusal('internal_error'))

    await pollCronResults(h.instance)

    // Only the answer was tried: a result under 10 minutes old gets no error text (R1-H1).
    expect(h.posts().map(post => post.text)).toEqual(['A short report.'])
    expect(h.rpc.acknowledgeCronResult).not.toHaveBeenCalled()
    expect(jsonLines(errors, 'cron_result_deliver_failed')).toHaveLength(1)
    expect(jsonLines(errors, 'slack_api_error')).toContainEqual(
      expect.objectContaining({ cronResultId: 'cron-result-1' })
    )
  })
})
