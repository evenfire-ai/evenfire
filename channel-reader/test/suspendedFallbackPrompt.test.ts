/**
 * The fallback approval prompt of the progress-stream path, fed the
 * `suspended` event as mcp-host sends it, through the real progress client.
 *
 * mcp-host builds the event in SseProgressReporter.emitSuspended
 * (mcp-host/src/progress/sseProgressReporter.ts): `taskId`, `requestId`,
 * `displayName` and `reason`, plus `alwaysApproveAllowed: false` when the card
 * must not offer a lasting grant (taskExecutor.ts passes it from the approval
 * wire fields). It never carries the raw tool name (#1810). When the reader
 * cannot read the server notification, it shows its own generic prompt from
 * this event alone (#1554).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChannelAdapter, CommunicationChannelCRD, Message } from '../src/types'

let ChannelReader: typeof import('../src/main').ChannelReader

beforeAll(async () => {
  process.env.CLERUM_DEV_MODE = 'true'
  ;({ ChannelReader } = await import('../src/main'))
})

const TASK_ID = 'task-fallback-1'
const REQUEST_ID = 'approval-fallback-1'
const SENDER = '516801777'
const PROGRESS_STREAM_URL = `http://mcp-host.test/v1/runtime/tasks/${TASK_ID}/progress/stream`

function sseFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

/** The frames mcp-host writes for a task that suspends: `waiting`, `open`, then `suspended`. */
function suspendedFrames(suspended: Record<string, unknown>): string[] {
  const ts = '2026-12-04T10:00:00.000Z'
  return [
    sseFrame('waiting', { taskId: TASK_ID, ts }),
    sseFrame('open', { taskId: TASK_ID, ts }),
    sseFrame('suspended', suspended),
  ]
}

let streamControllers: ReadableStreamDefaultController<Uint8Array>[]
let streamFrames: string[]

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  streamControllers = []
  streamFrames = []
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async input => {
      const url = input instanceof Request ? input.url : String(input)
      if (url !== PROGRESS_STREAM_URL) return new Response('not found', { status: 404 })
      const encoder = new TextEncoder()
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamControllers.push(controller)
          for (const frame of streamFrames) controller.enqueue(encoder.encode(frame))
          // Left open, as mcp-host keeps it open after `suspended`.
        },
      })
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })
  )
})

afterEach(() => {
  for (const controller of streamControllers) controller.close()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function telegramMessage(content: string): Message {
  return {
    channelType: 'telegram',
    channelId: 'tg-chat-1',
    sender: SENDER,
    content,
    timestamp: new Date('2026-12-04T10:00:00.000Z'),
    messageId: 'tg-msg-1',
  }
}

function telegramChannel(): CommunicationChannelCRD {
  return {
    name: 'chatllm-telegram',
    namespace: 'channels',
    spec: { hostRef: 'chatllm', telegram: [{ channelId: 'tg-chat-1', userIds: [SENDER] }] },
  }
}

/**
 * Starts a run whose progress stream sends `suspended`, with `getTaskResult`
 * as given, and returns the status edit that shows the approval prompt.
 */
async function promptFor(
  suspended: Record<string, unknown>,
  getTaskResult: () => Promise<unknown>
) {
  streamFrames = suspendedFrames(suspended)
  const editMessage = vi.fn<ChannelAdapter['editMessage']>(async () => undefined)
  const adapter: ChannelAdapter = {
    channelType: 'telegram',
    connect: vi.fn(),
    disconnect: vi.fn(),
    fetchMessages: vi.fn(async () => []),
    sendMessage: vi.fn(async () => 'tg-status-1'),
    editMessage,
  }
  const rpcClient = {
    healthCheck: vi.fn(async () => true),
    sendMessage: vi.fn(async () => ({
      success: true,
      status: 'pending' as const,
      taskId: TASK_ID,
    })),
    getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
    getTaskResult: vi.fn(getTaskResult),
    sendApproval: vi.fn(async () => ({ success: true })),
    sendDenial: vi.fn(async () => ({ success: true })),
    sendWorkflowApprovalDecision: vi.fn(async () => ({ success: true })),
    getCronResults: vi.fn(async () => []),
    acknowledgeCronResult: vi.fn(async () => undefined),
  }
  const reader = new ChannelReader({
    rpcClient: rpcClient as never,
    adapters: new Map([['telegram', adapter]]),
    channels: [telegramChannel()],
  })
  await reader.handleMessages([telegramMessage('run the tool')])
  const promptEdit = () =>
    editMessage.mock.calls.find(call => String(call[2]).includes('requires approval'))
  // Liveness witness: the suspended event reached the fallback prompt.
  await vi.waitFor(() => expect(promptEdit()).toBeDefined())
  expect(rpcClient.getTaskResult).toHaveBeenCalled()
  const [, , content, options] = promptEdit()!
  const buttons = (options?.telegramInlineKeyboard ?? []).flat().map(button => button.text)
  return { content: String(content), buttons }
}

describe('fallback approval prompt from the suspended event mcp-host sends', () => {
  it('names the tool by displayName and offers no lasting grant the event forbids when the notification read fails (#1810, #1554)', async () => {
    const prompt = await promptFor(
      {
        taskId: TASK_ID,
        requestId: REQUEST_ID,
        displayName: 'Shell',
        reason: 'approval_required',
        alwaysApproveAllowed: false,
      },
      async () => {
        throw new Error('fetch failed')
      }
    )
    expect(prompt.content).toBe(
      'Tool `Shell` requires approval. Reply /approve or /deny to this message.'
    )
    expect(prompt.buttons).toEqual(['Approve', 'Deny'])
  })

  it('offers Always approve when the event allows it and the notification is not stored yet', async () => {
    const prompt = await promptFor(
      { taskId: TASK_ID, requestId: REQUEST_ID, displayName: 'Shell', reason: 'approval_required' },
      async () => ({ success: true, status: 'pending' })
    )
    expect(prompt.content).toBe(
      'Tool `Shell` requires approval. Reply /approve or /deny to this message.'
    )
    expect(prompt.buttons).toEqual(['Approve', 'Deny', 'Always approve'])
  })
})
