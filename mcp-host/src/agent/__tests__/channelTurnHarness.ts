/**
 * Runs one turn of a real TaskExecutor against a fake provider that records
 * every request it receives. The conversation manager, the tool-use loop, the
 * prompt builder and the approval gate are the real ones.
 *
 * A test that suspends a turn on a tool call replaces `executeSingleTool`
 * itself with `vi.mock`, because a module mock belongs to the test file.
 */
import { expect, vi } from 'vitest'
import { ConversationManager } from '../../core/conversation/conversation'
import type { ApprovalConfig } from '../../core/extensions/approvalTypes'
import type { ChatMessage, PendingApproval, ToolCall } from '../../core/types'
import { FinishReason } from '../../core/types'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import type { SingleTurnProvider } from '../../llm/types'
import { MessageQueue } from '../../queue'
import type { Task } from '../../queue/types'
import type { IncomingMessage } from '../../server/types'
import { CronScheduler } from '../cronScheduler'
import { TaskExecutor, type TaskExecutorDeps } from '../taskExecutor'

const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 }

export const SENDER_ID = 'U0SENDER'
export const CHANNEL_ID = 'C0CONTEXT'
export const LINKED_USER_ID = '00000000-0000-4000-8000-000000000001'

export type Reply = { content: string | null; tool_calls?: ToolCall[] }
export type Respond = (callIndex: number, messages: ChatMessage[]) => Reply

export interface RecordedRequest {
  messages: ChatMessage[]
  tools: unknown
}

/** A reply that asks for `shell_exec`, which the channel policy below suspends. */
export const askShell: Reply = {
  content: null,
  tool_calls: [{ id: 'shell-call', name: 'shell_exec', arguments: { command: 'ls' } }],
}

/** The first request suspends the turn; every later one gets a final answer. */
export const suspendOnce: Respond = index => (index === 0 ? askShell : { content: 'done' })

export function slackMessage(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    sender: SENDER_ID,
    content: 'list the files',
    channelType: 'slack',
    channelId: CHANNEL_ID,
    messageId: '1765000015.000400',
    timestamp: '2026-12-06T10:00:15.000Z',
    hostRef: 'ns/host-a',
    providerIdentity: {
      medium: 'slack',
      providerUserId: SENDER_ID,
      providerWorkspaceId: 'T0WORKSPACE',
      providerChannelId: CHANNEL_ID,
    },
    ...overrides,
  }
}

export function channelTask(sourceMessage: IncomingMessage, id = 'channel-turn-1'): Task {
  return {
    id,
    source: 'channel',
    status: 'pending',
    priority: 'normal',
    createdAt: new Date(),
    sourceMessage,
    conversationHistory: [{ role: 'user', content: sourceMessage.content, timestamp: new Date() }],
    responseCallback: vi.fn(async () => undefined),
  }
}

export interface TurnRun {
  task: Task
  executor: TaskExecutor
  manager: ConversationManager
  deps: TaskExecutorDeps
  /** Requests of the tool-use loop, in order. */
  requests: RecordedRequest[]
}

export async function runTurn(
  task: Task,
  respond: Respond = () => ({ content: 'done' }),
  overrides: Partial<TaskExecutorDeps> = {}
): Promise<TurnRun> {
  const manager = overrides.conversationManager ?? new ConversationManager()
  const lifecycle = new TaskLifecycle()
  const scheduler = new CronScheduler(new MessageQueue(), {
    statelessLifecycle: false,
    allowEnabledJobs: true,
  })
  const requests: RecordedRequest[] = []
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
    completeSingleTurnWithTools: vi.fn(async (messages: ChatMessage[], tools: unknown) => {
      const index = requests.length
      requests.push(structuredClone({ messages, tools }))
      const reply = respond(index, messages)
      return {
        content: reply.content,
        tool_calls: reply.tool_calls ?? null,
        usage,
        finish_reason: reply.tool_calls ? FinishReason.ToolUse : FinishReason.Stop,
      }
    }),
  }
  lifecycle.register(task)
  lifecycle.transition(task.id, 'processing', 'dispatched')
  // `enabled` without a mode change caps the channel at manual, so shell_exec asks.
  const channel = { enabled: true, allowModeChange: false }
  const policy: ApprovalConfig = {
    defaultPolicy: 'channel_users',
    modeCeiling: 'manual',
    channels: { slack: channel, telegram: channel, teams: channel, email: channel },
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
    resolveChannelCallerContext: vi.fn(async (message: IncomingMessage) => ({
      targetUserId: LINKED_USER_ID,
      conversationId: `${message.channelType}:${message.channelId}`,
      originChannelType: message.channelType as 'slack',
      providerUserId: message.sender,
      providerChannelId: message.channelId,
    })),
    ...overrides,
  }
  const executor = new TaskExecutor(task, deps)
  await executor.run()
  scheduler.stop()
  expect(deps.onFail).not.toHaveBeenCalled()
  return { task, executor, manager, deps, requests }
}

/** The approval the turn is suspended on; fails when the turn is not suspended. */
export function pendingApprovalOf(run: TurnRun): PendingApproval {
  expect(run.executor.executorState).toBe('waiting_approval')
  return run.executor.pendingApproval!
}

/**
 * Rebuilds the executor from the stored approval as `AgentStateMachine` does at
 * start-up: the task's message is the persisted one and the history is empty.
 */
export async function coldExecutor(run: TurnRun): Promise<TaskExecutor> {
  const sessionKey = run.executor.sessionKey!
  const conversation = await run.manager.getSessionByKeyAsync(sessionKey)
  // The JSON round trip is what the durable row does to the approval.
  const approval = JSON.parse(JSON.stringify(conversation!.pending_approval!)) as PendingApproval
  const sourceMessage = approval.sourceMessage as Task['sourceMessage'] & { linkedUserId?: string }
  const linkedUserId = sourceMessage?.linkedUserId
  const executor = new TaskExecutor(
    {
      id: run.task.id,
      source: 'channel',
      sourceMessage:
        sourceMessage && linkedUserId
          ? { ...sourceMessage, admittedLinkedUserId: linkedUserId }
          : sourceMessage,
      ...(linkedUserId ? { admittedLinkedUserId: linkedUserId } : {}),
      traceContext: approval.traceContext ?? null,
      priority: 'normal',
      status: 'waiting_approval',
      conversationHistory: [],
      createdAt: new Date(),
    },
    run.deps
  )
  await executor.rehydrateWaitingApproval(sessionKey, approval)
  return executor
}

/** Approves the suspended call and lets the resumed loop finish. */
export async function approve(run: TurnRun, executor: TaskExecutor = run.executor): Promise<void> {
  await executor.resumeAfterApproval(false, run.task.sourceMessage!.sender, {
    effectiveMode: 'manual',
    surface: 'channel',
  })
  expect(run.deps.onFail).not.toHaveBeenCalled()
}

export function requestText(request: RecordedRequest): string {
  return request.messages.map(message => message.content).join('\n---\n')
}

export function lastUserMessage(request: RecordedRequest): ChatMessage {
  const users = request.messages.filter(message => message.role === 'user')
  expect(users.length).toBeGreaterThan(0)
  return users[users.length - 1]
}
