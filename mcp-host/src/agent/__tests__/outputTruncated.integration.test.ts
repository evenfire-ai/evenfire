/**
 * When the tool-use loop ends a turn because the model kept cutting tool calls
 * at its output limit, the run fails with LLM_OUTPUT_TRUNCATED and still
 * delivers what the turn had already produced: a document split into parts
 * must not lose part one because part two was cut. Real executor, real loop,
 * real generator; only the provider is scripted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { config as appConfig } from '../../config'
import { ConversationManager } from '../../core/conversation/conversation'
import type { ApprovalConfig } from '../../core/extensions/approvalTypes'
import type { Attachment, ToolCall, ToolCompletionResponse } from '../../core/types'
import { FinishReason } from '../../core/types'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import { anthropicMaxTokensResponse } from '../../llm/__tests__/anthropicMaxTokensResponse'
import type { SingleTurnProvider } from '../../llm/types'
import { MessageQueue } from '../../queue'
import type { Task, TaskError } from '../../queue/types'
import { CronScheduler } from '../cronScheduler'
import { TaskExecutor, type TaskExecutorDeps, resolveTaskSessionKey } from '../taskExecutor'

// statfs reports the volume sized to its free space, so the disk's occupancy
// never meets the free-space floor of the caller's folder.
vi.mock('fs', async original => {
  const actual = await original<typeof import('fs')>()
  return {
    ...actual,
    statfsSync: (target: string, options: { bigint: true }) => {
      const reading = actual.statfsSync(target, options)
      return { ...reading, blocks: reading.bavail, bfree: reading.bavail }
    },
  }
})

const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
const savedEnableApproval = appConfig.enableApproval
const workspaces: string[] = []

beforeEach(() => {
  appConfig.enableApproval = true
})
afterEach(() => {
  appConfig.enableApproval = savedEnableApproval
  for (const dir of workspaces.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const generate: ToolCall = {
  id: 'gen-1',
  name: 'clerum__generate_markdown',
  arguments: { filename: 'part-1.md', content: '# Part 1\n' },
}
// Anthropic keeps only the input keys it finished: the path, not the content.
const cutWrite = (id: string): ToolCall => ({
  id,
  name: 'file_write',
  arguments: { path: 'part-2.md' },
})

function sane(calls: ToolCall[]): ToolCompletionResponse {
  return { content: null, tool_calls: calls, usage, finish_reason: FinishReason.ToolUse }
}
/** The claude driver's response to a real max_tokens cut of `call`. */
function cut(call: ToolCall): Promise<ToolCompletionResponse> {
  return anthropicMaxTokensResponse([{ id: call.id, name: call.name, input: call.arguments }])
}

async function startExecutor(
  responses: Array<ToolCompletionResponse | Promise<ToolCompletionResponse>>,
  approvalMode: 'manual' | 'allow_all'
) {
  // Generators only write under a managed `<host>/users/<key>` caller root.
  const hostBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'output-truncated-')))
  workspaces.push(hostBase)
  const workspace = path.join(hostBase, 'users', 'caller-key')
  fs.mkdirSync(workspace, { recursive: true })
  const manager = new ConversationManager()
  const failTurn = vi.spyOn(manager, 'failTurn')
  const lifecycle = new TaskLifecycle()
  const scheduler = new CronScheduler(new MessageQueue(), {
    statelessLifecycle: false,
    allowEnabledJobs: true,
  })
  const task: Task = {
    id: `output-truncated-${Math.random().toString(36).slice(2)}`,
    source: 'channel',
    status: 'pending',
    priority: 'normal',
    createdAt: new Date(),
    sourceMessage: {
      sender: 'output-truncated-user',
      content: 'write the report in two parts',
      channelType: 'rpc',
      channelId: 'output-truncated-agent',
      messageId: 'output-truncated-message',
      timestamp: new Date().toISOString(),
      hostRef: 'output-truncated-host',
    },
    conversationHistory: [
      { role: 'user', content: 'write the report in two parts', timestamp: new Date() },
    ],
    responseCallback: vi.fn(async () => undefined),
  }
  await manager.getOrCreate(resolveTaskSessionKey(task), {
    userId: 'output-truncated-user',
    channelType: 'rpc',
    approvalMode,
  })
  const completeSingleTurnWithTools = vi.fn()
  for (const response of responses) completeSingleTurnWithTools.mockResolvedValueOnce(response)
  completeSingleTurnWithTools.mockRejectedValue(new Error('unexpected extra model call'))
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
    completeSingleTurnWithTools,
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
    gfsCallerWorkspacePath: workspace,
    modelName: 'claude-test',
    approvalConfig: policy,
    approvalConfigProvider: () => ({ effective: policy, hostSpec: policy, hostLoaded: true }),
    coreEvents: { emit: () => {}, on: () => {}, off: () => {} } as never,
    cronScheduler: scheduler,
    taskLifecycle: lifecycle,
    config: {
      maxTaskDuration: 30_000,
      maxToolCallsPerTask: 16,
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
  return { executor, deps, failTurn, completeSingleTurnWithTools }
}

function failure(deps: TaskExecutorDeps): { error: TaskError; attachments?: Attachment[] } {
  const onFail = deps.onFail as ReturnType<typeof vi.fn>
  expect(onFail).toHaveBeenCalledTimes(1)
  const [, error, attachments] = onFail.mock.calls[0]
  return { error, attachments }
}

describe('a turn ended by repeated output-limit cuts', () => {
  it('fails with LLM_OUTPUT_TRUNCATED and still delivers the generated document', async () => {
    const run = await startExecutor(
      [sane([generate]), cut(cutWrite('cut-1')), cut(cutWrite('cut-2'))],
      'allow_all'
    )

    expect(run.completeSingleTurnWithTools).toHaveBeenCalledTimes(3)
    expect(run.failTurn).toHaveBeenCalled()
    expect(run.deps.onComplete).not.toHaveBeenCalled()
    const { error, attachments } = failure(run.deps)
    expect(error).toMatchObject({ code: 'LLM_OUTPUT_TRUNCATED', retryable: false })
    expect(attachments).toEqual([
      expect.objectContaining({ sourceTool: 'clerum__generate_markdown', filename: 'part-1.md' }),
    ])
  })

  it('delivers the document generated before an approval when the resumed turn is cut', async () => {
    const shell: ToolCall = { id: 'shell-1', name: 'shell_exec', arguments: { command: 'ls' } }
    const run = await startExecutor(
      [sane([generate]), sane([shell]), cut(cutWrite('cut-1')), cut(cutWrite('cut-2'))],
      'manual'
    )
    expect(run.executor.executorState).toBe('waiting_approval')
    expect(run.executor.pendingApproval?.tool_name).toBe('shell_exec')

    await run.executor.resumeAfterApproval(false, 'output-truncated-user', {
      effectiveMode: 'manual',
      surface: 'desktop',
    })

    expect(run.completeSingleTurnWithTools).toHaveBeenCalledTimes(4)
    const { error, attachments } = failure(run.deps)
    expect(error).toMatchObject({ code: 'LLM_OUTPUT_TRUNCATED', retryable: false })
    expect(attachments).toEqual([
      expect.objectContaining({ sourceTool: 'clerum__generate_markdown', filename: 'part-1.md' }),
    ])
  })
})
