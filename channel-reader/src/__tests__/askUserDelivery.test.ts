import { afterEach, describe, expect, it, vi } from 'vitest'
import { QUESTION_ANSWERED_LINE, QUESTION_SHARED_LINE } from '../askUserAction'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import type { MessageResponse } from '../rpcClient'
import type { ChannelAdapter, Message } from '../types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

afterEach(() => {
  vi.restoreAllMocks()
})

function emailMessage(content: string, messageId: string): Message {
  return {
    channelType: 'email',
    channelId: 'INBOX',
    sender: 'person@example.com',
    content,
    timestamp: new Date('2026-12-16T00:00:00Z'),
    messageId,
  }
}

describe('ask user email delivery', () => {
  it('hides the question, answers with the second choice, and does not grant a tool', async () => {
    const sent: string[] = []
    const edited: string[] = []
    const adapter: ChannelAdapter = {
      channelType: 'email',
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      fetchMessages: vi.fn(async () => []),
      sendMessage: vi.fn(async (_channelId, content) => {
        sent.push(content)
        return `mail-${sent.length}`
      }),
      editMessage: vi.fn(async (_channelId, _messageId, content) => {
        edited.push(content)
      }),
    }
    const waiting: MessageResponse = {
      success: true,
      status: 'waiting_approval',
      taskId: 'task-1',
      approval: {
        taskId: 'task-1',
        requestId: 'req-1',
        userId: 'person@example.com',
        notification: 'Which company?',
        reason: 'question_required',
        question: { question: 'Which company?', options: ['Acme', 'Beta'] },
      },
    }
    const answerQuestion = vi.fn(async () => ({ success: true as const }))
    const sendMessage = vi.fn(async () => waiting)
    const sendApproval = vi.fn(async () => ({ success: true as const }))
    const sendDenial = vi.fn(async () => ({ success: true as const }))
    const rpc: NonNullable<ChannelReaderOptions['rpcClient']> = {
      healthCheck: vi.fn(async () => true),
      sendMessage,
      getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
      getTaskResult: vi.fn(async () => ({
        success: true,
        status: 'completed' as const,
        response: 'Done.',
      })),
      sendApproval,
      sendDenial,
      answerQuestion,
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
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['email', adapter]]),
      sleep: async () => undefined,
    })

    await reader.handleMessages([emailMessage('hello', 'm1')])

    expect(sent.join('\n')).not.toContain('Which company?')
    expect(sent.join('\n')).toContain('A choice is needed')
    expect(sent.join('\n')).toContain('2. Beta')
    expect(sendApproval).not.toHaveBeenCalled()
    expect(sendDenial).not.toHaveBeenCalled()

    await reader.handleMessages([emailMessage('2', 'm2')])

    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(answerQuestion).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: 'req-1', selection: 'Beta' })
    )
    expect(edited).toContain('Answered.')
    expect(edited.join('\n')).not.toContain('Beta')
  })

  it('sends a new mail when the question has no id, and a later question is a second mail', async () => {
    const sent: string[] = []
    const edited: string[] = []
    const adapter: ChannelAdapter = {
      channelType: 'email',
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      fetchMessages: vi.fn(async () => []),
      sendMessage: vi.fn(async (_channelId, content) => {
        sent.push(content)
        return undefined
      }),
      editMessage: vi.fn(async (_channelId, _messageId, content) => {
        edited.push(content)
      }),
    }
    const question = (requestId: string, options: string[]): MessageResponse => ({
      success: true,
      status: 'waiting_approval',
      taskId: 'task-1',
      approval: {
        taskId: 'task-1',
        requestId,
        userId: 'person@example.com',
        notification: 'Which company?',
        reason: 'question_required',
        question: { question: 'Which company?', options },
      },
    })
    let polls = 0
    const answerQuestion = vi.fn(async () => ({ success: true as const }))
    const rpc: NonNullable<ChannelReaderOptions['rpcClient']> = {
      healthCheck: vi.fn(async () => true),
      sendMessage: vi.fn(async () => question('req-1', ['Acme', 'Beta'])),
      getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
      getTaskResult: vi.fn(async () => {
        polls += 1
        if (polls === 1) return question('req-1', ['Acme', 'Beta'])
        if (polls === 2) return question('req-2', ['2024', '2025'])
        return { success: true, status: 'completed' as const, response: 'Done.' }
      }),
      sendApproval: vi.fn(async () => ({ success: true as const })),
      sendDenial: vi.fn(async () => ({ success: true as const })),
      answerQuestion,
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
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['email', adapter]]),
      sleep: async () => undefined,
    })

    await reader.handleMessages([emailMessage('hello', 'm1')])
    expect(sent.join('\n')).toContain(QUESTION_SHARED_LINE)
    expect(sent.join('\n')).toContain('2. Beta')
    expect(sent.join('\n')).not.toContain('Which company?')

    await reader.handleMessages([emailMessage('2', 'm2')])
    expect(answerQuestion).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: 'req-1', selection: 'Beta' })
    )

    await vi.waitFor(() => {
      expect(sent).toContain(QUESTION_ANSWERED_LINE)
      expect(sent.some(line => line.includes('2. 2025'))).toBe(true)
      expect(sent).toContain('Done.')
    })
    expect(sent.filter(line => line.includes('2. Beta'))).toHaveLength(1)
    expect(edited).not.toContain(QUESTION_ANSWERED_LINE)
    expect(sent.join('\n')).not.toContain('Which company?')
  })
})
