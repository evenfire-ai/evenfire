/**
 * A turn that already triggered a workflow and then keeps cutting tool calls at
 * the output limit must end as LLM_OUTPUT_TRUNCATED, not as the deterministic
 * "workflow started" reply the loop gives after other failures. The trigger
 * result comes from the real WorkflowTriggerTool against a stubbed gateway.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { gateStep } from '../../../workflow/userApprovalRequester'
import { makeFakeConversation } from '../../conversation/__testing__/makeFakeConversation'
import { LlmError, LlmErrorCode } from '../../errors'
import type { Tool, ToolRegistry } from '../../interfaces'
import { DefaultReasoningPort } from '../../reasoning/port'
import { DefaultPromptBuilder } from '../../reasoning/promptBuilder'
import { BasicSafety } from '../../safety/safety'
import { WorkflowTriggerTool } from '../../tools/workflow'
import type { ToolCompletionResponse, ToolOutput } from '../../types'
import { FinishReason } from '../../types'
import { SimpleEventEmitter } from '../eventEmitter'
import { buildLoopConfig } from '../loopConfig'
import { runToolUseLoop } from '../toolUseLoop'
import { buildWorkflowToolSuccessFallbackResponse } from '../toolUseLoopWorkflowFallbacks'

vi.mock('../../../workflow/userApprovalRequester', () => ({
  gateStep: vi.fn(),
}))

const fetchMock = vi.fn<typeof fetch>()

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

function unsignedJwt(claims: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'none' })}.${encode(claims)}.sig`
}

async function realTriggerOutput(): Promise<ToolOutput> {
  const token = unsignedJwt({
    sub: 'sandbox-recipes/source-recipe',
    recipeNamespace: 'sandbox-recipes',
    recipeName: 'source-recipe',
    hostRefs: ['sandbox-recipes/source-recipe'],
  })
  const values: Record<string, string> = {
    MCP_HOST_GATEWAY_URL: 'http://gateway:8092',
    MCP_HOST_WORKFLOW_CONTROL_TOKEN: token,
    MCP_HOST_RUNTIME_ACCESS_TOKEN: token,
    MCP_HOST_RUNTIME_REFRESH_TOKEN: 'runtime-refresh',
    CLERUM_WORKFLOW_APPROVAL_RECIPE_NAMESPACE: 'sandbox-recipes',
    CLERUM_WORKFLOW_APPROVAL_RECIPE: 'source-recipe',
  }
  vi.mocked(gateStep).mockResolvedValueOnce({
    approvalRequestId: '00000000-0000-4000-8000-000000000789',
    status: 'approved',
  })
  fetchMock
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        status: 'unique',
        target: { kind: 'user', label: 'Personal', userId: '00000000-0000-4000-8000-000000000001' },
      }),
    } as Response)
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: 'run-1', phase: 'Pending' }),
    } as Response)
  return new WorkflowTriggerTool({
    getEnv: key => values[key],
    workflowCallerContext: {
      targetUserId: '00000000-0000-4000-8000-000000000001',
      conversationId: 'thread-1',
    },
  }).execute({ name: 'risk-review' })
}

describe('runToolUseLoop — truncated tool calls after a workflow trigger', () => {
  it('ends with LLM_OUTPUT_TRUNCATED instead of the workflow fallback reply', async () => {
    const triggerOutput = await realTriggerOutput()
    expect(triggerOutput.is_error).toBe(false)
    // Witness: this trigger result does produce a fallback reply, so its
    // absence below is the guard's doing.
    expect(
      buildWorkflowToolSuccessFallbackResponse([
        {
          tool_call_id: 'tc_trigger',
          name: 'workflow_trigger',
          content: triggerOutput.content,
          is_error: false,
        },
      ])
    ).toEqual(expect.any(String))

    const trigger: Tool = {
      name: () => 'workflow_trigger',
      description: () => 'Trigger a workflow',
      parametersSchema: () => ({ type: 'object', properties: {} }),
      execute: vi.fn(async () => triggerOutput),
      requiresSanitization: () => false,
      requiresApproval: () => false,
    }
    const registry: ToolRegistry = {
      get: name => (name === 'workflow_trigger' ? trigger : null),
      listDefinitions: () => [
        { name: 'workflow_trigger', description: 'Trigger a workflow', parameters: {} },
      ],
      register: vi.fn(),
    }
    const usage = { input_tokens: 1, output_tokens: 8192, total_tokens: 8193 }
    const cut: ToolCompletionResponse = {
      content: null,
      tool_calls: [{ id: 'tc_cut', name: 'clerum__gfs_write', arguments: { content: 'part' } }],
      usage,
      finish_reason: FinishReason.Length,
    }
    const completeWithTools = vi
      .fn()
      .mockResolvedValueOnce({
        content: null,
        tool_calls: [
          { id: 'tc_trigger', name: 'workflow_trigger', arguments: { name: 'risk-review' } },
        ],
        usage,
        finish_reason: FinishReason.ToolUse,
      })
      .mockResolvedValueOnce({ ...cut })
      .mockResolvedValueOnce({ ...cut, tool_calls: [{ ...cut.tool_calls![0], id: 'tc_cut_2' }] })
    const config = buildLoopConfig({
      reasoning: new DefaultReasoningPort(
        { complete: vi.fn(), completeWithTools, modelName: () => 'claude-test' },
        new DefaultPromptBuilder({ nativeToolPresentation: 'direct' })
      ),
      toolRegistry: registry,
      safety: new BasicSafety(),
      events: new SimpleEventEmitter(),
      conversation: makeFakeConversation(),
      maxIterations: 10,
    })

    const result = await runToolUseLoop(config, [
      { role: 'user', content: 'Run risk-review and save the summary to GFS' },
    ])

    expect(trigger.execute).toHaveBeenCalledTimes(1)
    expect(completeWithTools).toHaveBeenCalledTimes(3)
    expect(result.type).toBe('error')
    if (result.type !== 'error') return
    expect(result.error).toBeInstanceOf(LlmError)
    expect((result.error as LlmError).code).toBe(LlmErrorCode.OutputTruncated)
    expect((result.error as LlmError).retryable).toBe(false)
  })
})
