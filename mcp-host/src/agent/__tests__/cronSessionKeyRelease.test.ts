/**
 * M8-T2 (R1-M8): a cron job whose origin is a Teams channel thread suspends on
 * a connect-required approval and must release the same session key it was
 * queued and suspended under, so the next fire of the job runs.
 *
 * Real CronScheduler, cron dispatch, SessionProcessor, AgentStateMachine,
 * TaskExecutor and tool-use loop. Doubles only at the LLM boundary (the
 * provider's completeSingleTurnWithTools) and at the MCP boundary (the
 * manager's callTool, answering an oauth-user 401 the way
 * `McpManager.callTool` classifies it: `connectRequired`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type ChatMessage, FinishReason } from '../../core/types'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import { MessageQueue } from '../../queue/messageQueue'
import type { Task, TaskStatus } from '../../queue/types'
import { SessionProcessor } from '../../session'
import { type PendingCronResult, wireCronDispatch } from '../cronDispatch'
import { CronScheduler } from '../cronScheduler'
import { AgentStateMachine } from '../stateMachine'

const TOOL = 'monday__list_boards'
const ORIGIN = {
  channelType: 'teams' as const,
  channelId: '19:abc@thread.tacv2;messageid=1700',
  sender: 'teams-user-1',
}
// The canonical key strips the Teams `messageid=` suffix.
const CANONICAL_KEY = 'teams-user-1:teams:19:abc@thread.tacv2:default'

async function waitFor(condition: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (condition()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${what}`)
}

describe('M8-T2 · Teams-thread cron origin releases its session after a connect-required approval', () => {
  let queue: MessageQueue
  let lifecycle: TaskLifecycle
  let scheduler: CronScheduler
  let agent: AgentStateMachine
  let sessionProcessor: SessionProcessor
  let callTool: ReturnType<typeof vi.fn>
  let llmCalls: number

  beforeEach(() => {
    lifecycle = new TaskLifecycle()
    queue = new MessageQueue()
    queue.setLifecycle(lifecycle)
    scheduler = new CronScheduler(queue)
    agent = new AgentStateMachine(queue, lifecycle, { autoStart: false })

    // LLM boundary: the first call of each task asks for the oauth MCP tool,
    // the call after the tool result answers with text.
    llmCalls = 0
    agent.setLLMProvider(
      {
        completeSingleTurn: vi.fn(),
        completeSingleTurnWithTools: vi.fn(async (messages: ChatMessage[]) => {
          llmCalls++
          const lastIsTool = messages.at(-1)?.role === 'tool'
          return {
            content: lastIsTool ? 'Boards: A, B' : null,
            tool_calls: lastIsTool ? null : [{ id: `tc_${llmCalls}`, name: TOOL, arguments: {} }],
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
            finish_reason: lastIsTool ? FinishReason.Stop : FinishReason.ToolUse,
          }
        }),
        getProviderType: () => 'openai' as const,
      } as never,
      'gpt-4o'
    )

    // MCP boundary: the first call meets a live 401 on an oauth-user server;
    // after the user connected, the same tool succeeds.
    callTool = vi.fn()
    callTool.mockResolvedValueOnce({
      toolName: TOOL,
      result: { error: 'MCP server monday returned 401' },
      isError: true,
      connectRequired: { mcpServerName: 'monday' },
    })
    callTool.mockResolvedValue({
      toolName: TOOL,
      result: { content: [{ type: 'text', text: 'A, B' }] },
      isError: false,
    })
    agent.setMcpManager({
      configuredConnectors: () => [],
      getAllTools: () => [
        {
          name: TOOL,
          description: 'List the boards',
          inputSchema: { type: 'object', properties: {} },
          serverName: 'monday',
        },
      ],
      callTool,
      bootstrapUserCatalog: vi.fn(async () => ({
        candidates: 0,
        probed: 0,
        admitted: 0,
        pending: 0,
        skipped: {},
        waitedMs: 0,
        timedOut: false,
      })),
    } as never)
    agent.start()

    sessionProcessor = new SessionProcessor({
      maxConcurrent: 3,
      lifecycle,
      executor: async (task: Task) => agent.executeTask(task),
    })
    agent.setSessionProcessor(sessionProcessor)
    wireCronDispatch(scheduler, {
      sessionProcessor,
      pendingCronResults: new Map<string, PendingCronResult>(),
      sanitizeAttachments: attachments => attachments,
    })
  })

  afterEach(() => {
    scheduler.stop()
    agent.stop()
  })

  it('after the connect decision no session stays suspended and the next fire of the job runs', async () => {
    const suspendedKeys: string[] = []
    sessionProcessor.on('task:suspended', ({ sessionKey }: { sessionKey: string }) => {
      suspendedKeys.push(sessionKey)
    })
    // The processor dispatches a task (lifecycle `processing`, the running
    // state) only when its session key is neither active nor suspended.
    const started = new Map<string, { sessionKey: string; status: TaskStatus | null }>()
    sessionProcessor.on(
      'task:started',
      ({ sessionKey, task }: { sessionKey: string; task: Task }) => {
        started.set(task.id, { sessionKey, status: lifecycle.getStatus(task.id) })
      }
    )
    const suspended = () =>
      (sessionProcessor as unknown as { suspendedSessions: Set<string> }).suspendedSessions

    const job = scheduler.createJob('Boards', '0 * * * *', 'list my boards', undefined, ORIGIN)
    expect(job).not.toBeNull()

    // First fire: the oauth tool 401s and the task suspends on connect_required.
    const first = scheduler.triggerJob(job!.id)!
    await waitFor(() => suspendedKeys.length === 1, 'the first fire to suspend')
    expect(agent.getState()).toBe('waiting_approval')
    const [pending] = agent.getPendingApprovals()
    expect(pending).toMatchObject({ reason: 'connect_required', mcpServerName: 'monday' })
    // Liveness witness: the processor suspended key K, the key the job is queued under.
    const sessionKey = suspendedKeys[0]!
    expect([...suspended()]).toEqual([sessionKey])
    expect(callTool).toHaveBeenCalledTimes(1)

    // The user connected the server and approved.
    const decision = await agent.handleApproval(ORIGIN.sender, pending!.requestId, false)
    expect(decision).toEqual({ success: true })
    await waitFor(() => lifecycle.getStatus(first.id) === 'completed', 'the first fire to complete')
    expect(callTool).toHaveBeenCalledTimes(2)
    // Release ran (the first fire completed), and it released key K.
    await expect.poll(() => [...suspended()], { timeout: 2000 }).toEqual([])

    // Second fire of the same job runs under the same key.
    const second = scheduler.triggerJob(job!.id)!
    await expect
      .poll(() => started.get(second.id), { timeout: 2000 })
      .toEqual({ sessionKey, status: 'processing' })
    await waitFor(
      () => lifecycle.getStatus(second.id) === 'completed',
      'the second fire to complete'
    )
    expect(callTool).toHaveBeenCalledTimes(3)
    // K is the canonical key of the origin (the Teams `messageid=` suffix stripped).
    expect(sessionKey).toBe(CANONICAL_KEY)
  })
})
