/**
 * A Slack question freezes its status bubble. The final answer is a new post,
 * and a timeout does not post "Timed out." a second time.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  QUESTION_NOT_ANSWERED_LINE,
  QUESTION_SHARED_LINE,
  QUESTION_TIMED_OUT_LINE,
} from '../askUserAction'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import type { ProgressStreamOptions } from '../progressClient'
import type { MessageResponse } from '../rpcClient'
import type { ChannelAdapter, Message } from '../types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const streams = vi.hoisted(() => [] as ProgressStreamOptions[])

vi.mock('../progressClient', () => ({
  createProgressStream: (options: ProgressStreamOptions) => {
    streams.push(options)
    return { close: () => undefined, steps: [] }
  },
}))

afterEach(() => {
  streams.length = 0
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function slackMessage(): Message {
  return {
    channelType: 'slack',
    channelId: 'C0123',
    sender: 'U0123',
    content: 'hello',
    timestamp: new Date('2026-12-16T00:00:00Z'),
    messageId: '1700000000.000100',
  }
}

function waiting(taskId: string): MessageResponse {
  return {
    success: true,
    status: 'waiting_approval',
    taskId,
    approval: {
      taskId,
      requestId: 'req-1',
      userId: 'U0123',
      notification: 'Which company?',
      reason: 'question_required',
      question: { question: 'Which company?', options: ['Acme', 'Beta'] },
    },
  }
}

async function deliverSlackQuestion(finalResponse: string): Promise<{
  sent: string[]
  edited: string[]
}> {
  const sent: string[] = []
  const edited: string[] = []
  const adapter: ChannelAdapter = {
    channelType: 'slack',
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    fetchMessages: vi.fn(async () => []),
    sendMessage: vi.fn(async (_channelId, content) => {
      sent.push(content)
      return 'status-1'
    }),
    editMessage: vi.fn(async (_channelId, _messageId, content) => {
      edited.push(content)
    }),
  }
  let phase: 'question' | 'done' = 'question'
  const rpc: NonNullable<ChannelReaderOptions['rpcClient']> = {
    healthCheck: vi.fn(async () => true),
    sendMessage: vi.fn(async () => ({
      success: true,
      status: 'pending' as const,
      taskId: 'task-1',
    })),
    getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
    getTaskResult: vi.fn(async () =>
      phase === 'question'
        ? waiting('task-1')
        : {
            success: true,
            status: 'completed' as const,
            response: finalResponse,
          }
    ),
    sendApproval: vi.fn(async () => ({ success: true as const })),
    sendDenial: vi.fn(async () => ({ success: true as const })),
    answerQuestion: vi.fn(async () => ({ success: true as const })),
    sendWorkflowApprovalDecision: vi.fn(async () => ({ success: true })),
    resolveWorkflowApproval: vi.fn(async () => null),
    fetchDeliveries: vi.fn(async () => []),
    acknowledge: vi.fn(async () => undefined),
    fail: vi.fn(async () => undefined),
    confirmTelegramChallenge: vi.fn(async () => ({
      ok: true as const,
      accountId: 'account-1',
      userEmail: 'user@example.com',
    })),
    getCronResults: vi.fn(async () => []),
    acknowledgeCronResult: vi.fn(async () => undefined),
  }
  vi.useFakeTimers()
  const reader = new ChannelReader({
    rpcClient: rpc,
    notificationDeliveryClient: null,
    adapters: new Map([['slack', adapter]]),
  })
  const progress = reader as unknown as {
    handleMessageWithProgress(message: Message, channelAdapter: ChannelAdapter): Promise<unknown>
  }
  await progress.handleMessageWithProgress(slackMessage(), adapter)
  const stream = streams[0]
  if (!stream) throw new Error('no progress stream')
  expect(sent.some(line => line.includes('Processing your request'))).toBe(true)

  await stream.onSuspended({
    taskId: 'task-1',
    requestId: 'req-1',
    displayName: 'Ask',
    reason: 'question_required',
    question: { question: 'Which company?', options: ['Acme', 'Beta'] },
  })
  expect(edited.join('\n')).toContain(QUESTION_SHARED_LINE)
  expect(edited.join('\n')).not.toContain('Which company?')
  phase = 'done'
  await stream.onTerminal({ taskId: 'task-1', status: 'completed' })
  return { sent, edited }
}

describe('ask user slack freeze', () => {
  it('posts the final answer instead of editing the frozen question', async () => {
    const { sent, edited } = await deliverSlackQuestion('Done for Beta')

    expect(edited.join('\n')).toContain(QUESTION_NOT_ANSWERED_LINE)
    expect(edited.join('\n')).not.toContain('Done for Beta')
    expect(sent.join('\n')).toContain('Done for Beta')
    const posted = sent.length
    await vi.advanceTimersByTimeAsync(2_000)
    expect(sent).toHaveLength(posted)
  })

  it('does not post a second timeout line after freezing the question', async () => {
    const { sent, edited } = await deliverSlackQuestion(QUESTION_TIMED_OUT_LINE)

    expect(edited.filter(line => line.includes(QUESTION_TIMED_OUT_LINE))).toEqual([
      QUESTION_TIMED_OUT_LINE,
    ])
    expect(sent.join('\n')).not.toContain(QUESTION_TIMED_OUT_LINE)
    const posted = sent.length
    await vi.advanceTimersByTimeAsync(2_000)
    expect(sent).toHaveLength(posted)
  })
})
