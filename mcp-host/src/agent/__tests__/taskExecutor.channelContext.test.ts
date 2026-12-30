/**
 * The Slack channel context is model-only input (C6 S19, S22, S37).
 *
 * A real TaskExecutor runs the real tool-use loop against a fake provider that
 * records the messages each reasoning call sees. Only tool execution is
 * replaced, so a suspension of each kind can be produced without side effects.
 *
 * - not stored: the block reaches the reasoning call, never the stored history,
 *   the saved snapshot or the persisted approval message.
 * - approval resume warm and cold: one case per suspension kind (approval gate,
 *   guardrail ask, connect_required). Warm resumes the same executor, whose
 *   task still holds `channelContext`; cold rebuilds the task from the
 *   persisted approval the way `AgentStateMachine.bootstrap` does. A resume
 *   without a channel context (cold, or warm on a direct message) carries only
 *   the text about names and the mentions of the member's own message.
 * - approved call without saved context: the branch of `resumeAfterApproval`
 *   that re-runs the agent loop when the approval has no context snapshot.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { config as appConfig } from '../../config'
import { ConversationManager } from '../../core/conversation/conversation'
import type { ApprovalConfig } from '../../core/extensions/approvalTypes'
import { PressureContextManager } from '../../core/extensions/contextManager'
import type { GuardrailsConfig } from '../../core/guardrails/config'
import type { ChatMessage, PendingApproval } from '../../core/types'
import { FinishReason } from '../../core/types'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import type { SingleTurnProvider } from '../../llm/types'
import { MessageQueue } from '../../queue'
import type { Task } from '../../queue/types'
import type { ChannelContext, ChannelMention } from '../../server/types'
import {
  CHANNEL_CONTEXT_FRAMING_SENTENCE,
  MENTIONED_SENTENCE,
  MENTION_KINDS_SENTENCE,
  NAMES_SENTENCE,
} from '../channelContext'
import { CronScheduler } from '../cronScheduler'
import { TaskExecutor, type TaskExecutorDeps } from '../taskExecutor'

/** Tool execution is replaced; `connectNext` makes the next execution return the U5 marker. */
const toolExecution = vi.hoisted(() => ({ connectNext: false, calls: 0 }))

vi.mock('../../core/orchestration/toolUseLoopSingleTool', async importOriginal => {
  const actual =
    await importOriginal<typeof import('../../core/orchestration/toolUseLoopSingleTool')>()
  return {
    ...actual,
    executeSingleTool: vi.fn(async (call: { id: string; name: string }) => {
      toolExecution.calls += 1
      if (toolExecution.connectNext) {
        toolExecution.connectNext = false
        return {
          tool_call_id: call.id,
          name: call.name,
          content: 'authentication required',
          is_error: true,
          metadata: { connect_required: { mcpServerName: 'context-test-server' } },
        }
      }
      return { tool_call_id: call.id, name: call.name, content: 'tool output' }
    }),
  }
})

const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
const LINKED_USER_ID = '00000000-0000-4000-8000-000000000001'
/** Unique text of a channel-context line: present only where the block is. */
const CONTEXT_MARKER = 'ctx-marker-7f3a earlier thread message'
const UUID_LINE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const savedEnableApproval = appConfig.enableApproval
beforeEach(() => {
  appConfig.enableApproval = true
  toolExecution.connectNext = false
  toolExecution.calls = 0
})
afterEach(() => {
  appConfig.enableApproval = savedEnableApproval
  vi.restoreAllMocks()
})

type SuspensionKind = 'approval gate' | 'guardrail ask' | 'connect_required'

function channelContext(): ChannelContext {
  return {
    kind: 'slack.context.v1',
    scope: 'thread',
    messages: [
      { ts: '1700000000.000100', author: 'member', authorId: 'U0MEMBER', text: 'root', root: true },
      { ts: '1700000000.000200', author: 'member', authorId: 'U0OTHER', text: CONTEXT_MARKER },
    ],
    omittedOutside: 0,
    omittedEarlier: 0,
  }
}

function messageText(message: ChatMessage): string {
  return typeof message.content === 'string' ? message.content : JSON.stringify(message.content)
}

/**
 * The channel-context blocks one reasoning call received: the fence UUID of
 * each, read from the rendered text, with both fence lines checked.
 */
function blocksIn(messages: ChatMessage[]): string[] {
  const fences: string[] = []
  for (const message of messages) {
    const lines = messageText(message).split('\n')
    lines.forEach((line, index) => {
      if (line !== CHANNEL_CONTEXT_FRAMING_SENTENCE) return
      const fence = lines.slice(index + 1).find(candidate => UUID_LINE.test(candidate))
      expect(fence).toBeDefined()
      expect(lines.filter(candidate => candidate === fence)).toHaveLength(2)
      fences.push(fence!)
    })
  }
  return fences
}

/** How often the sentence about names is in the messages one reasoning call received. */
function namesSentencesIn(messages: ChatMessage[]): number {
  return messages.map(messageText).join('\n').split(NAMES_SENTENCE).length - 1
}

/** The mention lines one reasoning call received, after the sentence that introduces them. */
function mentionLinesIn(messages: ChatMessage[]): string[] {
  const lines = messages.map(messageText).join('\n').split('\n')
  const start = lines.indexOf(MENTION_KINDS_SENTENCE)
  if (start === -1) return []
  expect(lines.lastIndexOf(MENTION_KINDS_SENTENCE)).toBe(start)
  const rest = lines.slice(start + 1)
  const end = rest.findIndex(
    line => !/^"[@#].*": (person|bot|this agent|channel|user group|unknown)$/.test(line)
  )
  return end === -1 ? rest : rest.slice(0, end)
}

const OWN_MENTIONS: ChannelMention[] = [
  { kind: 'person', text: '@Gus' },
  { kind: 'self', text: '@Evenfire' },
]
const OWN_LINES = ['"@Gus": person', '"@Evenfire": this agent']

function serialized(value: unknown): string {
  return JSON.stringify(value) ?? ''
}

/** `context` is null for a message that never had one, such as a direct message. */
async function startSuspended(
  kind: SuspensionKind,
  context: ChannelContext | null = channelContext(),
  mentions?: ChannelMention[]
) {
  const manager = new ConversationManager()
  const lifecycle = new TaskLifecycle()
  const scheduler = new CronScheduler(new MessageQueue(), {
    statelessLifecycle: false,
    allowEnabledJobs: true,
  })
  const task: Task = {
    id: `channel-context-${Math.random().toString(36).slice(2)}`,
    source: 'channel',
    status: 'pending',
    priority: 'normal',
    createdAt: new Date(),
    sourceMessage: {
      sender: 'slack-user-1',
      content: 'list the files',
      channelType: 'slack',
      channelId: 'slack-channel',
      threadId: '1700000000.000100',
      messageId: 'slack-message-1',
      timestamp: new Date().toISOString(),
      hostRef: 'channel-context-host',
      providerIdentity: {
        medium: 'slack',
        providerUserId: 'slack-user-1',
        providerWorkspaceId: 'slack-workspace-1',
        providerChannelId: 'slack-channel',
      },
      ...(context ? { channelContext: context } : {}),
      ...(mentions ? { mentions } : {}),
    },
    conversationHistory: [{ role: 'user', content: 'list the files', timestamp: new Date() }],
    responseCallback: vi.fn(async () => undefined),
  }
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
          ? [{ id: 'shell-call', name: 'shell_exec', arguments: { command: 'ls' } }]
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
  // Slack sessions are fixed at allow_all (FIXED_MODE_CHANNEL_TYPES), where
  // neither the approval gate nor a guardrail ask cards a call. Those two kinds
  // cap the Slack channel at manual; the guardrail ask rule is evaluated before
  // the approval controller, so its card has the guardrail cause.
  // connect_required keeps allow_all: only the tool result suspends it.
  const policy: ApprovalConfig = {
    defaultPolicy: 'channel_users',
    modeCeiling: 'allow_all',
    channels:
      kind === 'connect_required' ? {} : { slack: { enabled: true, allowModeChange: false } },
  }
  const guardrailsConfig: GuardrailsConfig | undefined =
    kind === 'guardrail ask'
      ? {
          rules: [
            {
              id: 'ask-shell',
              action: 'ask',
              match: { tool: { provenance: 'native', name: 'shell_exec' } },
            },
          ],
        }
      : undefined
  if (kind === 'connect_required') toolExecution.connectNext = true
  const resolveChannelCallerContext = vi.fn(async () => ({
    targetUserId: LINKED_USER_ID,
    conversationId: 'slack:slack-channel:1700000000.000100',
    originChannelType: 'slack' as const,
    providerUserId: 'slack-user-1',
    providerWorkspaceId: 'slack-workspace-1',
    providerChannelId: 'slack-channel',
  }))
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
    resolveChannelCallerContext,
    ...(guardrailsConfig ? { guardrailsConfig } : {}),
  }
  const manage = vi.spyOn(PressureContextManager.prototype, 'manage')
  const executor = new TaskExecutor(task, deps)
  await executor.run()
  scheduler.stop()
  expect(executor.executorState).toBe('waiting_approval')
  const pending = executor.pendingApproval!
  expect(pending).toBeDefined()
  expect(pending.tool_name).toBe('shell_exec')
  // Each kind suspended for its own cause.
  if (kind === 'connect_required') {
    expect(pending.reason).toBe('connect_required')
    expect(toolExecution.calls).toBe(1)
  } else {
    expect(pending.reason).toBeUndefined()
    expect(toolExecution.calls).toBe(0)
    const isGuardrailCard = pending.description.startsWith('Guardrail requires approval')
    expect(isGuardrailCard).toBe(kind === 'guardrail ask')
  }
  return { kind, task, manager, executor, deps, seen, manage, pending }
}

type SuspendedRun = Awaited<ReturnType<typeof startSuspended>>

function resumeShell(kind: SuspensionKind) {
  return {
    effectiveMode: kind === 'connect_required' ? ('allow_all' as const) : ('manual' as const),
    surface: 'channel' as const,
  }
}

async function storedConversation(run: SuspendedRun) {
  const conversation = await run.manager.getSessionByKeyAsync(run.executor.sessionKey!)
  expect(conversation).toBeDefined()
  return conversation!
}

/**
 * Rebuilds the executor from the persisted approval exactly as
 * `AgentStateMachine.bootstrap` does (stateMachine.ts, PHASE 2): the task's
 * message is the persisted `sourceMessage` (the real `sourceMessageForResume`
 * output), its `linkedUserId` becomes `admittedLinkedUserId`, and the history
 * is empty.
 */
async function coldExecutor(run: SuspendedRun): Promise<{
  executor: TaskExecutor
  approval: PendingApproval
}> {
  const sessionKey = run.executor.sessionKey!
  const conversation = await storedConversation(run)
  const approval = structuredClone(conversation.pending_approval!)
  expect(approval.request_id).toBe(run.pending.request_id)
  const sourceMessage = approval.sourceMessage as
    | (Task['sourceMessage'] & { linkedUserId?: string })
    | undefined
  expect(sourceMessage).toBeDefined()
  const persistedLinkedUserId =
    typeof sourceMessage?.linkedUserId === 'string' && sourceMessage.linkedUserId.trim().length > 0
      ? sourceMessage.linkedUserId.trim()
      : undefined
  const task: Task = {
    id: run.task.id,
    source: 'channel',
    sourceMessage:
      sourceMessage && persistedLinkedUserId
        ? { ...sourceMessage, admittedLinkedUserId: persistedLinkedUserId }
        : sourceMessage,
    ...(persistedLinkedUserId ? { admittedLinkedUserId: persistedLinkedUserId } : {}),
    traceContext: approval.traceContext ?? null,
    priority: 'normal',
    status: 'waiting_approval',
    conversationHistory: [],
    createdAt: new Date(),
  }
  const executor = new TaskExecutor(task, run.deps)
  await executor.rehydrateWaitingApproval(sessionKey, approval)
  return { executor, approval }
}

/** The persisted approval message carries no channel context, while the task did. */
function expectApprovalMessageWithoutContext(run: SuspendedRun, approval: PendingApproval): void {
  expect(run.task.sourceMessage?.channelContext).toBeDefined()
  expect(approval.sourceMessage).toBeDefined()
  expect(approval.sourceMessage).not.toHaveProperty('channelContext')
  expect(serialized(approval.sourceMessage)).not.toContain(CONTEXT_MARKER)
}

describe('Slack channel context in TaskExecutor', () => {
  it('not stored', async () => {
    const run = await startSuspended('approval gate')

    // Witness: the first reasoning call received the block, with the context line.
    expect(run.seen.length).toBeGreaterThanOrEqual(1)
    expect(blocksIn(run.seen[0])).toHaveLength(1)
    expect(serialized(run.seen[0])).toContain(CONTEXT_MARKER)

    // The saved snapshot and the persisted approval message carry no block.
    expect(run.pending.context_snapshot?.length).toBeGreaterThan(0)
    expect(serialized(run.pending.context_snapshot)).not.toContain(CHANNEL_CONTEXT_FRAMING_SENTENCE)
    expect(serialized(run.pending.context_snapshot)).not.toContain(CONTEXT_MARKER)
    expectApprovalMessageWithoutContext(run, run.pending)

    await run.executor.resumeAfterApproval(false, 'slack-user-1', resumeShell(run.kind))
    expect(run.executor.executorState).toBe('completed')
    expect(run.deps.onFail).not.toHaveBeenCalled()

    // Stored history keeps the user's text as sent (`rawUserInput`) and no block.
    const conversation = await storedConversation(run)
    const history = run.manager.buildMessageHistory(conversation)
    const userTexts = history.filter(message => message.role === 'user').map(messageText)
    expect(userTexts).toContain('list the files')
    expect(serialized(conversation)).not.toContain(CHANNEL_CONTEXT_FRAMING_SENTENCE)
    expect(serialized(conversation)).not.toContain(CONTEXT_MARKER)
    expect(serialized(run.task.conversationHistory)).not.toContain(CONTEXT_MARKER)
  })

  describe('approval resume warm and cold', () => {
    const kinds: SuspensionKind[] = ['approval gate', 'guardrail ask', 'connect_required']

    it.each(kinds)('warm: %s', async kind => {
      const run = await startSuspended(kind)
      const firstFences = blocksIn(run.seen[0])
      expect(firstFences).toHaveLength(1)
      // The snapshot path is the one under test.
      const snapshot = run.pending.context_snapshot
      expect(snapshot?.length).toBeGreaterThan(0)
      const snapshotBefore = structuredClone(snapshot)
      expect(serialized(snapshot)).not.toContain(CONTEXT_MARKER)
      // Witness for the negative below: the first run did use the context manager.
      const manageCallsBeforeResume = run.manage.mock.calls.length
      expect(manageCallsBeforeResume).toBeGreaterThan(0)
      const seenBeforeResume = run.seen.length

      await run.executor.resumeAfterApproval(false, 'slack-user-1', resumeShell(kind))

      expect(run.executor.executorState).toBe('completed')
      expect(run.deps.onFail).not.toHaveBeenCalled()
      const resumed = run.seen.slice(seenBeforeResume)
      // Witness: the resumed loop called reasoning.
      expect(resumed.length).toBeGreaterThanOrEqual(1)
      for (const messages of resumed) {
        const fences = blocksIn(messages)
        expect(fences).toHaveLength(1)
        expect(fences[0]).not.toBe(firstFences[0])
        expect(serialized(messages)).toContain(CONTEXT_MARKER)
      }
      // The saved context was validated and replayed unchanged.
      expect(snapshot).toEqual(snapshotBefore)
      expect(run.manage.mock.calls.length).toBe(manageCallsBeforeResume)
      expect(serialized(await storedConversation(run))).not.toContain(CONTEXT_MARKER)
    })

    it.each(kinds)('cold: %s', async kind => {
      const run = await startSuspended(kind)
      expect(blocksIn(run.seen[0])).toHaveLength(1)
      const { executor, approval } = await coldExecutor(run)
      expectApprovalMessageWithoutContext(run, approval)
      expect(approval.context_snapshot?.length).toBeGreaterThan(0)
      expect(executor.sourceTask.sourceMessage?.channelContext).toBeUndefined()
      const seenBeforeResume = run.seen.length

      await executor.resumeAfterApproval(false, 'slack-user-1', resumeShell(kind))

      expect(executor.executorState).toBe('completed')
      expect(run.deps.onFail).not.toHaveBeenCalled()
      const resumed = run.seen.slice(seenBeforeResume)
      // Witness: the resumed loop called reasoning.
      expect(resumed.length).toBeGreaterThanOrEqual(1)
      for (const messages of resumed) {
        expect(blocksIn(messages)).toHaveLength(0)
        expect(serialized(messages)).not.toContain(CHANNEL_CONTEXT_FRAMING_SENTENCE)
        expect(serialized(messages)).not.toContain(CONTEXT_MARKER)
        expect(namesSentencesIn(messages)).toBe(1)
        // The resumed call still carries the user's request.
        expect(serialized(messages)).toContain('list the files')
      }
    })

    it.each(kinds)('warm, a direct message: only the sentence about names: %s', async kind => {
      const run = await startSuspended(kind, null)
      expect(run.task.sourceMessage?.channelContext).toBeUndefined()
      expect(namesSentencesIn(run.seen[0])).toBe(1)
      // The resume replays a saved snapshot, which does not hold the sentence.
      expect(run.pending.context_snapshot?.length).toBeGreaterThan(0)
      expect(serialized(run.pending.context_snapshot)).toContain('list the files')
      expect(serialized(run.pending.context_snapshot)).not.toContain(NAMES_SENTENCE)
      const seenBeforeResume = run.seen.length

      await run.executor.resumeAfterApproval(false, 'slack-user-1', resumeShell(kind))

      expect(run.executor.executorState).toBe('completed')
      expect(run.deps.onFail).not.toHaveBeenCalled()
      const resumed = run.seen.slice(seenBeforeResume)
      // Witness: the resumed loop called reasoning.
      expect(resumed.length).toBeGreaterThanOrEqual(1)
      for (const messages of resumed) {
        expect(namesSentencesIn(messages)).toBe(1)
        expect(blocksIn(messages)).toHaveLength(0)
        expect(serialized(messages)).toContain('list the files')
      }
    })
  })

  describe('mentions', () => {
    const resume = async (run: SuspendedRun, executor: TaskExecutor): Promise<ChatMessage[][]> => {
      const before = run.seen.length
      await executor.resumeAfterApproval(false, 'slack-user-1', resumeShell(run.kind))
      expect(executor.executorState).toBe('completed')
      const resumed = run.seen.slice(before)
      // Witness: the resumed loop called reasoning.
      expect(resumed.length).toBeGreaterThanOrEqual(1)
      return resumed
    }
    const withReadMention = (): ChannelContext => ({
      ...channelContext(),
      mentions: [{ kind: 'bot', text: '@Status Bot' }],
    })

    it('warm: the resume lists the mentions of the message and of the read again', async () => {
      const run = await startSuspended('approval gate', withReadMention(), OWN_MENTIONS)
      const lines = [...OWN_LINES, '"@Status Bot": bot']
      expect(mentionLinesIn(run.seen[0])).toEqual(lines)
      expect(serialized(run.seen[0])).toContain(MENTIONED_SENTENCE)
      expect(serialized(run.pending.context_snapshot)).not.toContain(OWN_MENTIONS[0].text)
      for (const messages of await resume(run, run.executor)) {
        expect(blocksIn(messages)).toHaveLength(1)
        expect(mentionLinesIn(messages)).toEqual(lines)
        expect(serialized(messages)).toContain(MENTIONED_SENTENCE)
      }
    })

    it('a reply that does not mention the app: the block and the list without the sentence', async () => {
      const context: ChannelContext = { ...withReadMention(), unmentioned: true }
      const run = await startSuspended('approval gate', context, OWN_MENTIONS)
      for (const messages of [run.seen[0], ...(await resume(run, run.executor))]) {
        expect(blocksIn(messages)).toHaveLength(1)
        expect(mentionLinesIn(messages)).toEqual([...OWN_LINES, '"@Status Bot": bot'])
        expect(serialized(messages)).not.toContain(MENTIONED_SENTENCE)
      }
    })

    it('cold: the resume lists only the mentions of the message', async () => {
      const run = await startSuspended('approval gate', withReadMention(), OWN_MENTIONS)
      const { executor, approval } = await coldExecutor(run)
      expectApprovalMessageWithoutContext(run, approval)
      for (const messages of await resume(run, executor)) {
        expect(blocksIn(messages)).toHaveLength(0)
        expect(namesSentencesIn(messages)).toBe(1)
        expect(mentionLinesIn(messages)).toEqual(OWN_LINES)
        expect(serialized(messages)).not.toContain(MENTIONED_SENTENCE)
      }
    })

    it('a direct message: the list without the sentence about being mentioned', async () => {
      const run = await startSuspended('approval gate', null, OWN_MENTIONS)
      for (const messages of [run.seen[0], ...(await resume(run, run.executor))]) {
        expect(namesSentencesIn(messages)).toBe(1)
        expect(mentionLinesIn(messages)).toEqual(OWN_LINES)
        expect(serialized(messages)).not.toContain(MENTIONED_SENTENCE)
      }
    })

    it('a row saved without mentions gives no list', async () => {
      const run = await startSuspended('approval gate', withReadMention())
      expect(mentionLinesIn(run.seen[0])).toEqual(['"@Status Bot": bot'])
      const { executor, approval } = await coldExecutor(run)
      expect(approval.sourceMessage).not.toHaveProperty('mentions')
      for (const messages of await resume(run, executor)) {
        expect(namesSentencesIn(messages)).toBe(1)
        expect(serialized(messages)).not.toContain('What each mention is')
      }
    })
  })

  describe('approved call without saved context', () => {
    it('warm: the re-run carries the block like a first run', async () => {
      const run = await startSuspended('approval gate')
      const firstFences = blocksIn(run.seen[0])
      expect(firstFences).toHaveLength(1)
      // As an approval saved without its context: the branch at
      // `if (!approval?.context_snapshot?.length)` re-runs the agent loop.
      run.pending.context_snapshot = []
      const runAgentLoop = vi.spyOn(
        TaskExecutor.prototype as unknown as { runAgentLoop: () => Promise<unknown> },
        'runAgentLoop'
      )
      const seenBeforeResume = run.seen.length

      await run.executor.resumeAfterApproval(false, 'slack-user-1', resumeShell(run.kind))

      expect(runAgentLoop).toHaveBeenCalledTimes(1)
      expect(run.executor.executorState).toBe('completed')
      const rerun = run.seen.slice(seenBeforeResume)
      expect(rerun.length).toBeGreaterThanOrEqual(1)
      for (const messages of rerun) {
        const fences = blocksIn(messages)
        expect(fences).toHaveLength(1)
        expect(fences[0]).not.toBe(firstFences[0])
        expect(serialized(messages)).toContain(CONTEXT_MARKER)
      }
      expect(serialized(await storedConversation(run))).not.toContain(CONTEXT_MARKER)
    })

    it('cold: the re-run carries no block', async () => {
      const run = await startSuspended('approval gate')
      expect(blocksIn(run.seen[0])).toHaveLength(1)
      run.pending.context_snapshot = []
      const { executor, approval } = await coldExecutor(run)
      expect(approval.context_snapshot).toEqual([])
      expectApprovalMessageWithoutContext(run, approval)
      const runAgentLoop = vi.spyOn(
        TaskExecutor.prototype as unknown as { runAgentLoop: () => Promise<unknown> },
        'runAgentLoop'
      )
      const seenBeforeResume = run.seen.length

      await executor.resumeAfterApproval(false, 'slack-user-1', resumeShell(run.kind))

      expect(runAgentLoop).toHaveBeenCalledTimes(1)
      expect(executor.executorState).toBe('completed')
      const rerun = run.seen.slice(seenBeforeResume)
      expect(rerun.length).toBeGreaterThanOrEqual(1)
      for (const messages of rerun) {
        expect(blocksIn(messages)).toHaveLength(0)
        expect(serialized(messages)).not.toContain(CHANNEL_CONTEXT_FRAMING_SENTENCE)
        expect(serialized(messages)).not.toContain(CONTEXT_MARKER)
      }
    })
  })
})
