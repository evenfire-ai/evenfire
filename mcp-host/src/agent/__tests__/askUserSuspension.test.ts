/**
 * A question is not a grant. Denying it leaves the card waiting, a /bg or
 * non-channel task does not opt the loop in, and the session stays locked
 * until retention settlement finishes — including when that settlement throws.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runToolUseLoop } from '../../core/orchestration/toolUseLoop'
import type { PendingApproval } from '../../core/types'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import { MessageQueue } from '../../queue/messageQueue'
import type { Task } from '../../queue/types'
import { AgentStateMachine } from '../stateMachine'
import { TaskExecutor } from '../taskExecutor'

vi.mock('../../config', () => ({
  config: {
    devMode: true,
    contextMaxTokens: 100_000,
    enableApproval: true,
    enableNudge: false,
    nudgeMaxIterations: 3,
    devModelName: 'test-model',
    devModelProvider: 'openai',
    nativeTool: {
      workspacePath: '/tmp',
      shellTimeout: 5000,
      httpAllowlist: [],
      envAllowlist: ['PATH'],
      memoryMaxSize: 1048576,
    },
  },
}))

vi.mock('../../core/orchestration/toolUseLoop', async importOriginal => {
  const actual = await importOriginal<typeof import('../../core/orchestration/toolUseLoop')>()
  return { ...actual, runToolUseLoop: vi.fn() }
})

function makeTask(id: string): Task {
  return {
    id,
    source: 'channel',
    sourceMessage: {
      content: 'hello',
      channelType: 'telegram',
      channelId: 'chat-1',
      sender: 'user-1',
      timestamp: new Date().toISOString(),
      messageId: `msg-${id}`,
      hostRef: 'test-host',
    },
    priority: 'normal',
    status: 'pending',
    conversationHistory: [{ role: 'user', content: 'hello', timestamp: new Date() }],
    responseCallback: vi.fn(async () => {}),
    createdAt: new Date(),
  }
}

function questionApproval(requestId: string): PendingApproval {
  return {
    request_id: requestId,
    authorization_scope: 'exact_invocation',
    reason: 'question_required',
    tool_name: 'ask_user',
    parameters: { question: 'Which company?', options: ['Acme', 'Beta'] },
    description: 'A choice is needed',
    tool_call_id: 'tc_1',
    context_snapshot: [
      { role: 'user', content: 'hello' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'tc_1',
            name: 'ask_user',
            arguments: { question: 'Which company?', options: ['Acme', 'Beta'] },
          },
        ],
      },
    ],
  }
}

let agent: AgentStateMachine

beforeEach(() => {
  vi.clearAllMocks()
  agent = new AgentStateMachine(new MessageQueue(), new TaskLifecycle(), {
    autoStart: false,
    approvalTimeout: 60_000,
  })
  agent.setLLMProvider({
    completeSingleTurn: vi.fn(),
    completeSingleTurnWithTools: vi.fn(),
    getProviderType: () => 'openai' as const,
  } as never)
  agent.setMcpManager({ getAllTools: () => [], callTool: vi.fn() } as never)
  agent.setApprovalConfig({ defaultPolicy: 'channel_users', channels: {} }, undefined, false)
  agent.start()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('ask_user suspension', () => {
  it('refuses to deny a question and leaves the card waiting', async () => {
    const denied: string[] = []
    agent.on('tool:approval_denied', () => {
      denied.push('denied')
    })
    vi.mocked(runToolUseLoop).mockResolvedValueOnce({
      type: 'need_approval',
      approval: questionApproval('req-question'),
    })
    await agent.executeTask(makeTask('task-question'))
    expect(agent.getPendingApprovals().map(pending => pending.requestId)).toContain('req-question')

    const result = await agent.handleDenial('user-1', 'req-question')

    expect(result).toEqual({
      success: false,
      error: 'A question is not a tool approval',
      code: 'approval_not_pending',
    })
    expect(agent.getPendingApprovals().map(pending => pending.requestId)).toContain('req-question')
    expect(denied).toEqual([])
  })

  it('opts in only a foreground channel turn', async () => {
    const enabled: Array<boolean | undefined> = []
    vi.mocked(runToolUseLoop).mockImplementation(async config => {
      enabled.push(config.askUserEnabled)
      return {
        type: 'response',
        content: 'ok',
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      }
    })
    const background = makeTask('task-bg')
    background.background = true
    const internal = makeTask('task-internal')
    internal.source = 'internal'

    await agent.executeTask(makeTask('task-person'))
    await agent.executeTask(background)
    await agent.executeTask(internal)

    expect(enabled).toEqual([true, false, false])
  })

  it('releases the session only after retention settlement, even when settlement throws', async () => {
    const order: string[] = []
    const proto = TaskExecutor.prototype as unknown as {
      settleGfsRetentionOwner(this: { executorState: string }): Promise<void>
    }
    const original = proto.settleGfsRetentionOwner
    vi.spyOn(proto, 'settleGfsRetentionOwner').mockImplementation(async function (this: {
      executorState: string
    }) {
      if (this.executorState === 'waiting_approval') {
        order.push('settle-waiting')
        return original.call(this)
      }
      order.push('settle-start')
      await new Promise<void>(resolve => {
        setImmediate(resolve)
      })
      order.push('settle-end')
      throw new Error('settle failed')
    })
    const machine = agent as unknown as {
      releaseSessionForTask(...args: unknown[]): void
    }
    vi.spyOn(machine, 'releaseSessionForTask').mockImplementation(() => {
      order.push('release')
    })
    const task = makeTask('task-release')
    const responses: Array<{ response?: string }> = []
    task.responseCallback = async payload => {
      responses.push(payload)
    }
    let loopCalls = 0
    vi.mocked(runToolUseLoop).mockImplementation(async () => {
      loopCalls += 1
      if (loopCalls === 1) {
        return { type: 'need_approval', approval: questionApproval('req-release') }
      }
      return {
        type: 'response',
        content: 'ok',
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      }
    })

    await agent.executeTask(task)
    expect(order).toEqual(['settle-waiting'])

    const answered = await agent.handleQuestion(
      'user-1',
      'req-release',
      { status: 'answered', selection: 'Beta' },
      'telegram',
      'chat-1'
    )
    expect(answered).toEqual({ success: true })
    await vi.waitFor(
      () => {
        expect(order).toContain('release')
      },
      { timeout: 5_000 }
    )

    const releaseAt = order.indexOf('release')
    const settleEnd = order.indexOf('settle-end')
    expect(settleEnd).toBeGreaterThan(order.indexOf('settle-start'))
    expect(releaseAt).toBeGreaterThan(settleEnd)
    expect(responses).toEqual([{ response: 'ok' }])
  })
})
