/**
 * Issue #1640 R1-L21, X114 (S124; C3 rows R170, R173): the late auto-title
 * ("title on the first text turn after an attachment-only turn", R32) applies
 * only to external channels, where attachment-only turns exist. Every other
 * source keeps the turn-1 gate: a Desktop (`rpc`) session that already has
 * turns and no title is not titled by its next message.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { config } from '../../config'
import { ConversationManager } from '../../core/conversation/conversation'
import { makeSqliteStore } from '../../core/conversation/persistence/__tests__/testHelpers'
import { type ChatMessage, FinishReason } from '../../core/types'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import { PromptCache } from '../../llm/promptCache'
import { IncomingMessageHandler, type PendingTaskEntry } from '../../messageHandler'
import { MessageQueue } from '../../queue/messageQueue'
import { ResultStore } from '../../resultStore'
import type { IncomingMessage } from '../../server/types'
import { SessionProcessor, resolveCanonicalSessionKey } from '../../session'
import { ScopedWorkspaceProvider } from '../../workspace/scopedWorkspace'
import { AgentStateMachine } from '../stateMachine'

function buildRuntime(opts: { dbPath: string; tmpDir: string }) {
  const storeHandle = makeSqliteStore({ dbPath: opts.dbPath })
  const queue = new MessageQueue()
  const lifecycle = new TaskLifecycle()
  queue.setLifecycle(lifecycle)
  const pendingTaskResults = new ResultStore<PendingTaskEntry>(10 * 60 * 1000, e => e.storedAt)
  const agent = new AgentStateMachine(queue, lifecycle, { autoStart: false })
  agent.setConversationStore(storeHandle.store)
  agent.setPromptCache(new PromptCache())
  agent.setWorkspaceProvider(new ScopedWorkspaceProvider(path.join(opts.tmpDir, 'workspace')))
  agent.setPendingTaskResults(pendingTaskResults)
  const llm = vi.fn(async (_messages: ChatMessage[]) => ({
    content: 'S124 answer',
    tool_calls: null,
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    finish_reason: FinishReason.Stop,
  }))
  agent.setLLMProvider(
    {
      completeSingleTurn: vi.fn(),
      completeSingleTurnWithTools: llm,
      getProviderType: () => 'openai' as const,
    } as never,
    'gpt-4o'
  )
  agent.setMcpManager({
    configuredConnectors: () => [],
    getAllTools: () => [],
    callTool: vi.fn(),
  } as never)
  const sessionProcessor = new SessionProcessor({
    maxConcurrent: 4,
    lifecycle,
    executor: task => agent.executeTask(task),
  })
  agent.setSessionProcessor(sessionProcessor)
  const send = (msg: IncomingMessage) =>
    new IncomingMessageHandler(msg, {
      messageQueue: queue,
      agent,
      pendingTaskResults,
      getModel: () => 'gpt-4o',
      sanitizeAttachments: a => a,
      sessionProcessor,
      taskLifecycle: lifecycle,
    }).execute()
  const manager = new ConversationManager(storeHandle.store)
  const startTurn = vi.spyOn(ConversationManager.prototype, 'startTurn')
  return {
    storeHandle,
    manager,
    llm,
    send,
    startTurn,
    shutdown: async () => {
      startTurn.mockRestore()
      await agent.stop()
      await storeHandle.shutdown()
    },
  }
}

/**
 * A session that already has one completed turn and no title (created before
 * auto-title, or whose first input produced no title).
 */
async function seedUntitledSession(
  manager: ConversationManager,
  msg: IncomingMessage
): Promise<string> {
  const key = resolveCanonicalSessionKey(msg)
  const conv = await manager.getOrCreate(key, {
    userId: msg.sender,
    channelType: msg.channelType,
    channelId: msg.channelId,
    threadId: msg.threadId,
    source: msg.channelType,
  })
  await manager.startTurn(conv, 'an earlier message', 'task-s124-seed')
  await manager.completeTurn(conv, 'an earlier answer')
  return key
}

describe('late auto-title only on external channels (S124)', () => {
  let tmpDir: string
  let dbPath: string
  const origEnableApproval = config.enableApproval

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clerum-s124-'))
    dbPath = path.join(tmpDir, 'state.db')
    await fs.mkdir(path.join(tmpDir, 'workspace'))
    config.enableApproval = false
  })

  afterEach(async () => {
    config.enableApproval = origEnableApproval
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  const cases: Array<{
    row: string
    message: IncomingMessage
    expectedTitle: string | null
  }> = [
    {
      row: 'R170: rpc session with turns and no title keeps no title',
      message: {
        content: 'Plan the quarterly review',
        channelType: 'rpc',
        channelId: 'agent-s124',
        threadId: 'chat-s124',
        sender: 'u-s124',
        timestamp: new Date().toISOString(),
        messageId: 'm-s124-rpc',
        hostRef: 'unit-host',
      },
      expectedTitle: null,
    },
    {
      row: 'R173: external session with turns and no title is titled by a text turn',
      message: {
        content: 'Plan the quarterly review',
        channelType: 'telegram',
        channelId: 'chat-s124-tg',
        sender: 'tg-s124',
        timestamp: new Date().toISOString(),
        messageId: 'm-s124-tg',
        hostRef: 'unit-host',
      },
      expectedTitle: 'Plan the quarterly review',
    },
  ]

  it.each(cases)('$row', async ({ message, expectedTitle }) => {
    const rt = buildRuntime({ dbPath, tmpDir })
    try {
      const key = await seedUntitledSession(rt.manager, message)
      const seeded = await rt.manager.getSessionByKeyAsync(key)
      expect(seeded?.turns).toHaveLength(1)
      expect(seeded?.title ?? null).toBeNull()
      rt.startTurn.mockClear()

      const out = await rt.send(message)
      expect(out.success).toBe(true)

      // Witness: the turn ran on the seeded session.
      expect(rt.startTurn).toHaveBeenCalledTimes(1)
      expect(rt.llm).toHaveBeenCalledTimes(1)
      const after = await rt.manager.getSessionByKeyAsync(key)
      expect(after?.id).toBe(seeded?.id)
      expect(after?.turns).toHaveLength(2)

      expect(after?.title ?? null).toBe(expectedTitle)
      const durable = rt.storeHandle.worker.db
        .prepare(`SELECT title FROM sessions WHERE session_key = ? AND state != 'ended'`)
        .get(key) as { title: string | null } | undefined
      expect(durable?.title ?? null).toBe(expectedTitle)
    } finally {
      await rt.shutdown()
    }
  })
})
