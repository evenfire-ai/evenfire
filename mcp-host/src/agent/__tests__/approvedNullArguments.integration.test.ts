/**
 * An approval persisted before admission refused non-object arguments can hold
 * `parameters: null`. Resuming it must end at the validation refusal, with
 * the real progress reporter registered: the tool-start preview reads the
 * frozen arguments before executeSingleTool refuses them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { config as appConfig } from '../../config'
import { ConversationManager } from '../../core/conversation/conversation'
import type { ApprovalConfig } from '../../core/extensions/approvalTypes'
import type { ChatMessage } from '../../core/types'
import { FinishReason } from '../../core/types'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import type { SingleTurnProvider } from '../../llm/types'
import { progressReporterRegistry } from '../../progress/sseProgressReporter'
import { MessageQueue } from '../../queue'
import type { Task } from '../../queue/types'
import { CronScheduler } from '../cronScheduler'
import { TaskExecutor, type TaskExecutorDeps, resolveTaskSessionKey } from '../taskExecutor'

const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
const REFUSAL = 'Parameter validation failed: the tool arguments must be a JSON object'

const savedEnableApproval = appConfig.enableApproval
beforeEach(() => {
  appConfig.enableApproval = true
})
afterEach(() => {
  appConfig.enableApproval = savedEnableApproval
})

function messageText(message: ChatMessage): string {
  return typeof message.content === 'string' ? message.content : JSON.stringify(message.content)
}

/** Runs to a manual shell_exec card. */
async function startAtShellCard() {
  const manager = new ConversationManager()
  const lifecycle = new TaskLifecycle()
  const scheduler = new CronScheduler(new MessageQueue(), {
    statelessLifecycle: false,
    allowEnabledJobs: true,
  })
  const task: Task = {
    id: `null-args-${Math.random().toString(36).slice(2)}`,
    source: 'channel',
    status: 'pending',
    priority: 'normal',
    createdAt: new Date(),
    sourceMessage: {
      sender: 'null-args-user',
      content: 'list it',
      channelType: 'rpc',
      channelId: 'null-args-agent',
      messageId: 'null-args-message',
      timestamp: new Date().toISOString(),
      hostRef: 'null-args-host',
    },
    conversationHistory: [{ role: 'user', content: 'list it', timestamp: new Date() }],
    responseCallback: vi.fn(async () => undefined),
  }
  await manager.getOrCreate(resolveTaskSessionKey(task), {
    userId: 'null-args-user',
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
          ? [{ id: 'shell-null', name: 'shell_exec', arguments: { command: 'ls' } }]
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
  return {
    executor,
    deps,
    toolText: () =>
      (seen.at(-1) ?? [])
        .filter(message => message.role === 'tool')
        .map(messageText)
        .join('\n'),
  }
}

describe('resuming an approval whose arguments are null', () => {
  it('ends at the validation refusal, with the progress reporter registered', async () => {
    const run = await startAtShellCard()
    expect(run.executor.executorState).toBe('waiting_approval')
    const pending = run.executor.pendingApproval!
    expect(pending.tool_name).toBe('shell_exec')
    // Witness: the real reporter is registered, so the resume emits tool_start.
    const reporter = progressReporterRegistry.get(run.executor.taskId)
    expect(reporter).toBeDefined()
    const events: string[] = []
    reporter!.subscribe(e => events.push(e.type))
    // As an approval persisted before admission refused non-object arguments.
    pending.parameters = null as never

    await run.executor.resumeAfterApproval(false, 'null-args-user', {
      effectiveMode: 'manual',
      surface: 'desktop',
    })

    expect(run.executor.executorState).toBe('completed')
    expect(run.deps.onFail).not.toHaveBeenCalled()
    expect(run.toolText()).toContain(REFUSAL)
    expect(events).toContain('tool_start')
    expect(events).toContain('tool_complete')
  })
})
