/**
 * The approved-call sequence that runs a call a person allowed, outside the
 * tool-use loop. The guards pin the behaviour it took over from the parent's
 * resume; the last case pins that the parent's resume runs through it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CronScheduler } from '../../../agent/cronScheduler'
import {
  TaskExecutor,
  type TaskExecutorDeps,
  resolveTaskSessionKey,
} from '../../../agent/taskExecutor'
import { config as appConfig } from '../../../config'
import { TaskLifecycle } from '../../../lifecycle/taskLifecycle'
import { PNG_2X2_BASE64 } from '../../../llm/__tests__/codexImageFixtures'
import type { SingleTurnProvider } from '../../../llm/types'
import { MessageQueue } from '../../../queue'
import type { Task } from '../../../queue/types'
import { ConversationManager } from '../../conversation/conversation'
import type { ApprovalConfig } from '../../extensions/approvalTypes'
import { type GuardrailsConfig, buildToolLaneGuardrail } from '../../guardrails'
import type { FetchLike } from '../../guardrails/hooks/hookFetcher'
import type {
  AgentEventEmitter,
  ExecutionContext,
  Safety,
  Tool,
  ToolRegistry,
} from '../../interfaces'
import { requestPinned } from '../../net/ssrf'
import { DefaultToolOutputProcessor } from '../../safety/toolOutputProcessor'
import {
  ApprovalExpiredError,
  type ChatMessage,
  type Conversation,
  FinishReason,
  type PendingApproval,
  type ToolDefinition,
  type ToolResult,
} from '../../types'
import { approvedCallMessages, executeApprovedTool, resolveApprovedBatch } from '../approvedCall'
import type { LoopConfig } from '../loopConfig'

// Pass-through spies: the guards run the real sequence, and the parent case
// counts the calls its resume makes.
vi.mock('../approvedCall', async importOriginal => {
  const actual = await importOriginal<typeof import('../approvedCall')>()
  return {
    resolveApprovedBatch: vi.fn(actual.resolveApprovedBatch),
    executeApprovedTool: vi.fn(actual.executeApprovedTool),
    approvedCallMessages: vi.fn(actual.approvedCallMessages),
  }
})

vi.mock('../../net/ssrf', async importOriginal => {
  const actual = await importOriginal<typeof import('../../net/ssrf')>()
  return {
    ...actual,
    resolvePinnedPublicIp: vi.fn(async () => '203.0.113.10'),
    requestPinned: vi.fn(async () => ({ statusCode: 200, body: 'http-ok' })),
  }
})

const SECRET = 'fixture-approved-call-sentinel-3b9e'
const REDACTED = '[redacted by hook]'
// The text the loop gives a later call of a batch whose earlier call asks for
// approval (toolUseLoopToolBatch.ts).
const NOT_EXECUTED = 'Not executed — tool fixture_tool required approval. Re-request if needed.'

const passSafety: Safety = {
  validateInput: () => ({ is_valid: true, errors: [] }),
  validateToolParams: () => ({ is_valid: true, errors: [] }),
  sanitizeOutput: (_n, output) => ({ content: output, was_modified: false, warnings: [] }),
  wrapForLlm: (_n, content) => content,
}

function fixtureTool(output: string, seen: ExecutionContext[] = []): Tool {
  return {
    name: () => 'fixture_tool',
    description: () => 'returns a fixed output',
    parametersSchema: () => ({ type: 'object', properties: {} }),
    requiresSanitization: () => false,
    requiresApproval: () => true,
    execute: async (_params, context) => {
      if (context) seen.push(context)
      return { content: output, duration_ms: 0, is_error: false }
    },
  }
}

function loopConfig(tool: Tool, extra: Partial<LoopConfig> = {}): LoopConfig {
  const toolRegistry: ToolRegistry = {
    get: name => (name === tool.name() ? tool : null),
    listDefinitions: (): ToolDefinition[] => [],
    register: () => {},
  }
  const events: AgentEventEmitter = { emit: () => {}, on: () => {}, off: () => {} }
  return {
    reasoning: {} as never,
    toolRegistry,
    safety: passSafety,
    events,
    conversation: {
      pending_approval: undefined,
      auto_approved_tools: new Set<string>(),
    } as unknown as Conversation,
    loopController: {
      shouldAccept: () => true,
      onTextRejected: () => null,
      beforeTool: () => 'proceed',
      onExhaustion: () => '',
      refreshTools: async t => t,
    },
    contextManager: {} as never,
    toolOutputProcessor: new DefaultToolOutputProcessor(passSafety),
    maxIterations: 10,
    toolTimeout: 5000,
    toolProgressInterval: 0,
    ...extra,
  }
}

/** A batch of two calls in which the first asked for approval. */
function batchOfTwoApproval(second: Partial<ToolResult> = {}): PendingApproval {
  return {
    request_id: 'request-a',
    tool_name: 'fixture_tool',
    parameters: {},
    description: 'fixture approval',
    tool_call_id: 'call-a',
    context_snapshot: [
      {
        role: 'user',
        content: 'run both',
        contentParts: [
          { type: 'text', text: 'run both' },
          { type: 'image', mimeType: 'image/png', data: PNG_2X2_BASE64, width: 2, height: 2 },
        ],
      },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'call-a', name: 'fixture_tool', arguments: {} },
          { id: 'call-b', name: 'fixture_tool', arguments: {} },
        ],
      },
    ],
    completed_results: [
      {
        tool_call_id: 'call-b',
        name: 'fixture_tool',
        content: NOT_EXECUTED,
        is_error: true,
        ...second,
      },
    ],
  } as PendingApproval
}

const passThrough = async (m: { content: string; spillover_ref?: string }) => m.content

beforeEach(() => {
  vi.clearAllMocks()
})

describe('approved-call sequence', () => {
  it('guard: in a batch of two, the second gets its unanswered result after the approved first, and the links validate', async () => {
    const approval = batchOfTwoApproval()
    const contexts: ExecutionContext[] = []
    const config = loopConfig(fixtureTool('approved output', contexts))

    const { completed, batch } = await resolveApprovedBatch(approval, passThrough)
    expect(completed).toEqual(approval.completed_results)
    expect(batch.map(result => [result.tool_call_id, result.content])).toEqual([
      ['call-b', NOT_EXECUTED],
    ])

    const result = await executeApprovedTool(approval, config, batch)
    expect(result).toMatchObject({
      tool_call_id: 'call-a',
      name: 'fixture_tool',
      content: 'approved output',
      is_error: false,
    })
    // The approved call is given the image usage of its frozen request.
    expect(contexts).toHaveLength(1)
    expect(contexts[0]!.requestImages).toEqual({
      images: 1,
      bytes: Buffer.byteLength(PNG_2X2_BASE64, 'base64'),
      maxSide: 2,
    })

    const messages = approvedCallMessages(approval, batch, result, false)
    expect(messages.slice(0, 2)).toEqual(approval.context_snapshot)
    expect(messages.slice(2).map(m => [m.role, m.tool_call_id, m.content])).toEqual([
      ['tool', 'call-b', NOT_EXECUTED],
      ['tool', 'call-a', 'approved output'],
    ])
    // The frozen messages are copied, not appended to.
    expect(approval.context_snapshot).toHaveLength(2)

    // The links are checked: without the second call's result they break.
    expect(() => approvedCallMessages(approval, [], result, false)).toThrow(
      /Tool linkage violated: .*"call-b"/
    )
  })

  it('guard: a batch already answered in the snapshot is not appended again', async () => {
    const approval = batchOfTwoApproval({ answeredInSnapshot: true })
    const { completed, batch } = await resolveApprovedBatch(approval, passThrough)
    expect(completed).toHaveLength(1)
    expect(batch).toEqual([])
  })

  it('guard: a spillover ref is resolved before the call runs and dropped from the rebuilt messages', async () => {
    const ref = 'spillover://task-fixture/call-b'
    const approval = batchOfTwoApproval({ content: '<<summary>>', spillover_ref: ref })
    const resolve = vi.fn(async (m: { content: string; spillover_ref?: string }) =>
      m.spillover_ref === ref ? 'FULL BODY FOR call-b' : m.content
    )

    const { completed, batch } = await resolveApprovedBatch(approval, resolve)
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(resolve).toHaveBeenCalledWith({ content: '<<summary>>', spillover_ref: ref })
    // The ref stays on the resolved result; only its content changes.
    expect(completed[0]).toMatchObject({ content: 'FULL BODY FOR call-b', spillover_ref: ref })
    expect(batch[0]).toMatchObject({ content: 'FULL BODY FOR call-b', spillover_ref: ref })

    const result: ToolResult = {
      tool_call_id: 'call-a',
      name: 'fixture_tool',
      content: 'approved output',
      is_error: false,
      spillover_ref: 'spillover://task-fixture/call-a',
    }
    const messages = approvedCallMessages(approval, batch, result, false)
    const toolMessages = messages.filter(m => m.role === 'tool')
    expect(toolMessages.map(m => [m.tool_call_id, m.content])).toEqual([
      ['call-b', 'FULL BODY FOR call-b'],
      ['call-a', 'approved output'],
    ])
    for (const message of toolMessages) expect(message.spillover_ref).toBeUndefined()
  })

  it('guard: an expired spillover ref rethrows ApprovalExpiredError before anything runs', async () => {
    const approval = batchOfTwoApproval({ spillover_ref: 'spillover://task-fixture/call-b' })
    const expired = new ApprovalExpiredError({
      code: 'approval_expired',
      request_id: 'request-a',
      task_id: 'task-fixture',
      tool_name: 'fixture_tool',
      expired_refs: ['spillover://task-fixture/call-b'],
      user_message: 'The approval expired.',
    })
    const resolve = vi.fn(async () => {
      throw expired
    })
    await expect(resolveApprovedBatch(approval, resolve)).rejects.toBe(expired)
    expect(resolve).toHaveBeenCalledTimes(1)
  })

  it('guard: a secret in the approved call’s result is redacted by the post_tool_use hook', async () => {
    const hookFetch = vi.fn(async (url: string, init: { body: string }) => {
      if (!url.endsWith('/v1/post_tool_use')) return { status: 200, text: async () => '{}' }
      const sent = JSON.parse(init.body) as { result: { content: string } }
      const content = sent.result.content.replaceAll(SECRET, REDACTED)
      return { status: 200, text: async () => JSON.stringify({ updatedResult: { content } }) }
    })
    const guardrails = buildToolLaneGuardrail(
      {
        hookDescriptors: [
          {
            id: 'redact-results',
            endpoint: 'http://redactor',
            path: '/',
            lifecyclePoints: ['post_tool_use'],
            capabilities: ['may_rewrite'],
            failMode: 'open',
            order: 100,
          },
        ],
      } as unknown as GuardrailsConfig,
      { getAuthToken: () => '', fetchImpl: hookFetch as unknown as FetchLike }
    )
    expect(guardrails).toBeDefined()
    const contexts: ExecutionContext[] = []
    const config = loopConfig(fixtureTool(`token=${SECRET}`, contexts), { guardrails })
    const approval = batchOfTwoApproval()
    const { batch } = await resolveApprovedBatch(approval, passThrough)

    const result = await executeApprovedTool(approval, config, batch)

    // The tool ran, and the hook saw its result once.
    expect(contexts).toHaveLength(1)
    expect(
      hookFetch.mock.calls.filter(call => String(call[0]).endsWith('/v1/post_tool_use'))
    ).toHaveLength(1)
    expect(result.content).toContain(REDACTED)
    expect(result.content).not.toContain(SECRET)
  })
})

describe('the parent resume runs the approved-call sequence', () => {
  const savedEnableApproval = appConfig.enableApproval
  const savedAllowlist = [...appConfig.nativeTool.httpAllowlist]
  const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 }

  beforeEach(() => {
    appConfig.enableApproval = true
    appConfig.nativeTool.httpAllowlist = []
    vi.mocked(requestPinned).mockResolvedValue({ statusCode: 200, body: 'fetched page' })
  })

  afterEach(() => {
    appConfig.enableApproval = savedEnableApproval
    appConfig.nativeTool.httpAllowlist = savedAllowlist
  })

  /** Runs to a manual http_request card. */
  async function startAtCard() {
    const manager = new ConversationManager()
    const lifecycle = new TaskLifecycle()
    const scheduler = new CronScheduler(new MessageQueue(), {
      statelessLifecycle: false,
      allowEnabledJobs: true,
    })
    const task: Task = {
      id: `approved-call-${Math.random().toString(36).slice(2)}`,
      source: 'channel',
      status: 'pending',
      priority: 'normal',
      createdAt: new Date(),
      sourceMessage: {
        sender: 'approved-call-user',
        content: 'fetch it',
        channelType: 'rpc',
        channelId: 'approved-call-agent',
        messageId: 'approved-call-message',
        timestamp: new Date().toISOString(),
        hostRef: 'approved-call-host',
      },
      conversationHistory: [{ role: 'user', content: 'fetch it', timestamp: new Date() }],
      responseCallback: vi.fn(async () => undefined),
    }
    await manager.getOrCreate(resolveTaskSessionKey(task), {
      userId: 'approved-call-user',
      channelType: 'rpc',
      approvalMode: 'manual',
    })
    const seen: ChatMessage[][] = []
    const provider: SingleTurnProvider = {
      getProviderType: () => 'claude',
      classifyError: () => {
        throw new Error('fixture classification is unused')
      },
      completeSingleTurn: vi.fn(async () => ({
        content: 'ESCALATE',
        usage,
        finish_reason: FinishReason.Stop,
      })),
      completeSingleTurnWithTools: vi.fn(async (messages: ChatMessage[]) => {
        seen.push(structuredClone(messages))
        const call =
          seen.length === 1
            ? [
                {
                  id: 'http-approved',
                  name: 'http_request',
                  arguments: { url: 'https://example.test/page' },
                },
              ]
            : null
        return {
          content: call ? null : 'done',
          tool_calls: call,
          usage,
          finish_reason: call ? FinishReason.ToolUse : FinishReason.Stop,
        }
      }),
    }
    lifecycle.register(task)
    lifecycle.transition(task.id, 'processing', 'dispatched')
    const policy: ApprovalConfig = {
      defaultPolicy: 'channel_users',
      modeCeiling: 'allow_all',
      channels: {},
    }
    const deps: TaskExecutorDeps = {
      conversationManager: manager,
      llmProvider: provider,
      mcpManager: null,
      workspaceService: undefined,
      modelName: 'claude-test',
      approvalConfig: policy,
      agentNameProvider: () => undefined,
      approvalConfigProvider: () => ({ effective: policy, hostSpec: policy, hostLoaded: true }),
      coreEvents: { emit: () => {}, on: () => {}, off: () => {} } as never,
      cronScheduler: scheduler,
      taskLifecycle: lifecycle,
      config: {
        maxTaskDuration: 30_000,
        maxToolCallsPerTask: 8,
        autoStart: false,
        taskDelay: 0,
        approvalTimeout: 0,
      },
      onApprovalNeeded: vi.fn(),
      onComplete: vi.fn(),
      onFail: vi.fn(),
    }
    const executor = new TaskExecutor(task, deps)
    await executor.run()
    scheduler.stop()
    return { executor, deps, seen }
  }

  it('a parent resume calls each of the three functions once', async () => {
    const run = await startAtCard()
    expect(run.executor.executorState).toBe('waiting_approval')
    const pending = run.executor.pendingApproval!
    expect(pending.tool_name).toBe('http_request')
    // Running to the card used none of the sequence.
    expect(resolveApprovedBatch).not.toHaveBeenCalled()

    await run.executor.resumeAfterApproval(false, 'approved-call-user', {
      effectiveMode: 'manual',
      surface: 'desktop',
    })

    expect(run.executor.executorState).toBe('completed')
    expect(run.deps.onFail).not.toHaveBeenCalled()
    expect(requestPinned).toHaveBeenCalledTimes(1)

    expect(resolveApprovedBatch).toHaveBeenCalledTimes(1)
    expect(executeApprovedTool).toHaveBeenCalledTimes(1)
    expect(approvedCallMessages).toHaveBeenCalledTimes(1)

    // Each step gets the previous step's output.
    const [resolvedApproval] = vi.mocked(resolveApprovedBatch).mock.calls[0]!
    expect(resolvedApproval).toBe(pending)
    const { batch } = await vi.mocked(resolveApprovedBatch).mock.results[0]!.value
    const [executedApproval, , executedBatch] = vi.mocked(executeApprovedTool).mock.calls[0]!
    expect(executedApproval).toBe(pending)
    expect(executedBatch).toBe(batch)
    const result = await vi.mocked(executeApprovedTool).mock.results[0]!.value
    const [messagesApproval, messagesBatch, messagesResult, imageSourceIdentity] =
      vi.mocked(approvedCallMessages).mock.calls[0]!
    expect(messagesApproval).toBe(pending)
    expect(messagesBatch).toBe(batch)
    expect(messagesResult).toBe(result)
    expect(typeof imageSourceIdentity).toBe('boolean')

    // The loop continues from the rebuilt request, which answers the call.
    expect(run.seen.at(-1)).toContainEqual(
      expect.objectContaining({ role: 'tool', tool_call_id: 'http-approved' })
    )
  })
})
