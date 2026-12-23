/**
 * X13 (fix8), producer side: a decision for a request that cannot be decided
 * any more (unknown request id, a task that no longer waits, an expired
 * request) answers with `code: 'approval_not_pending'`, so channel-reader can
 * remove its stale entry. The error text stays the text it had before.
 */
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { runToolUseLoop } from '../../core/orchestration/toolUseLoop'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import { MessageQueue } from '../../queue/messageQueue'
import type { Task } from '../../queue/types'
import type { ApprovalHandler } from '../../server/types'
import { AgentStateMachine } from '../stateMachine'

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

vi.mock('../../core/orchestration/toolUseLoop', () => ({
  runToolUseLoop: vi.fn(),
  validateToolLinkages: vi.fn(),
}))

const APPROVAL_TIMEOUT_MS = 60_000

function makeTask(id: string): Task {
  return {
    id,
    source: 'channel',
    sourceMessage: {
      content: 'run ls',
      channelType: 'telegram',
      channelId: 'chat-1',
      sender: 'user-1',
      timestamp: new Date().toISOString(),
      messageId: `msg-${id}`,
      hostRef: 'test-host',
    },
    priority: 'normal',
    status: 'pending',
    conversationHistory: [{ role: 'user', content: 'run ls', timestamp: new Date() }],
    responseCallback: vi.fn(async () => {}),
    createdAt: new Date(),
  }
}

let agent: AgentStateMachine

beforeEach(() => {
  vi.clearAllMocks()
  agent = new AgentStateMachine(new MessageQueue(), new TaskLifecycle(), {
    autoStart: false,
    approvalTimeout: APPROVAL_TIMEOUT_MS,
  })
  agent.setLLMProvider({
    completeSingleTurn: vi.fn(),
    completeSingleTurnWithTools: vi.fn(),
    getProviderType: () => 'openai' as const,
  } as never)
  agent.setMcpManager({
    configuredConnectors: () => [],
    getAllTools: () => [],
    callTool: vi.fn(),
  } as never)
  agent.setApprovalConfig({ defaultPolicy: 'channel_users', channels: {} }, undefined, false)
  agent.start()
})

afterEach(() => {
  vi.restoreAllMocks()
})

/** Suspends one task on an approval and returns its request id. */
async function suspend(requestId: string, taskId: string): Promise<string> {
  ;(runToolUseLoop as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
    type: 'need_approval',
    approval: {
      request_id: requestId,
      tool_name: 'shell_exec',
      parameters: { command: 'ls' },
      description: 'Shell command',
      tool_call_id: 'tc_1',
      context_snapshot: [],
    },
  })
  await agent.executeTask(makeTask(taskId))
  // Witness: the request is waiting, so the refusals below are about state, not an empty system.
  expect(agent.getPendingApprovals().map(p => p.requestId)).toContain(requestId)
  return requestId
}

type Decide = (requestId: string) => Promise<{ success: boolean; error?: string; code?: string }>
const deciders: Array<[string, (a: AgentStateMachine) => Decide]> = [
  ['handleApproval', a => id => a.handleApproval('user-1', id, false)],
  ['handleDenial', a => id => a.handleDenial('user-1', id)],
]

describe('S20: not-pending decisions carry approval_not_pending (X13)', () => {
  for (const [name, decider] of deciders) {
    it(`${name}: an unknown request id`, async () => {
      const result = await decider(agent)('req-unknown')
      expect(result).toEqual({
        success: false,
        error: 'No pending approval for request req-unknown',
        code: 'approval_not_pending',
      })
    })

    it(`${name}: a request whose task no longer waits`, async () => {
      const requestId = await suspend(`req-gone-${name}`, `task-gone-${name}`)
      // The executor finished without the coordinator seeing a decision.
      ;(agent as unknown as { activeExecutors: Map<string, unknown> }).activeExecutors.delete(
        `task-gone-${name}`
      )
      const result = await decider(agent)(requestId)
      expect(result).toEqual({
        success: false,
        error: 'Task is no longer awaiting approval',
        code: 'approval_not_pending',
      })
    })

    it(`${name}: an expired request`, async () => {
      const requestId = await suspend(`req-expired-${name}`, `task-expired-${name}`)
      const later = Date.now() + APPROVAL_TIMEOUT_MS + 1_000
      vi.spyOn(Date, 'now').mockReturnValue(later)
      const result = await decider(agent)(requestId)
      expect(result).toEqual({
        success: false,
        error: 'Approval request has expired',
        code: 'approval_not_pending',
      })
    })
  }

  it('a decision for a waiting request succeeds and carries no code', async () => {
    const requestId = await suspend('req-live', 'task-live')
    ;(runToolUseLoop as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      type: 'response',
      content: 'done',
    })
    expect(await agent.handleApproval('user-1', requestId, false)).toEqual({ success: true })
  })

  it('the declared result types carry the code', () => {
    type ApprovalResult = Awaited<ReturnType<AgentStateMachine['handleApproval']>>
    type DenialResult = Awaited<ReturnType<AgentStateMachine['handleDenial']>>
    type WireResult = Awaited<ReturnType<ApprovalHandler>>
    expectTypeOf<'approval_not_pending'>().toMatchTypeOf<NonNullable<ApprovalResult['code']>>()
    expectTypeOf<'approval_not_pending'>().toMatchTypeOf<NonNullable<DenialResult['code']>>()
    expectTypeOf<'approval_not_pending'>().toMatchTypeOf<NonNullable<WireResult['code']>>()
    expectTypeOf<'denial_not_saved'>().toMatchTypeOf<NonNullable<WireResult['code']>>()
  })
})
