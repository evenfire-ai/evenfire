/**
 * Issue #1640 R1-H3, X106 (owner decision D1), S112 (R126): the prompt cache is
 * keyed by session, model and tool guidance, not by linked id. A relink of the
 * sender between two turns reuses the cached parts, so the daily-log snapshot
 * is read once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { config } from '../../config'
import { makeSqliteStore } from '../../core/conversation/persistence/__tests__/testHelpers'
import { FinishReason } from '../../core/types'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import { PromptCache } from '../../llm/promptCache'
import { IncomingMessageHandler, type PendingTaskEntry } from '../../messageHandler'
import { MessageQueue } from '../../queue/messageQueue'
import { ResultStore } from '../../resultStore'
import type { IncomingMessage } from '../../server/types'
import { SessionProcessor } from '../../session'
import { ScopedWorkspace, ScopedWorkspaceProvider } from '../../workspace/scopedWorkspace'
import { AgentStateMachine } from '../stateMachine'

const SENDER = 'tg-cache-700300'
const CHAT = 'chat-cache-700300'

function message(content: string, messageId: string, linkedUserId: string): IncomingMessage {
  return {
    content,
    channelType: 'telegram',
    channelId: CHAT,
    sender: SENDER,
    timestamp: new Date().toISOString(),
    messageId,
    hostRef: 'ns/host-cache',
    admittedLinkedUserId: linkedUserId,
    providerIdentity: {
      medium: 'telegram',
      providerUserId: SENDER,
      providerChannelId: CHAT,
      providerTarget: {
        hostRef: 'ns/host-cache',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'telegram-bot',
      },
    },
  }
}

describe('S112: prompt cache across a relink', () => {
  let tmpDir: string
  const origEnableApproval = config.enableApproval

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clerum-prompt-cache-'))
    await fs.mkdir(path.join(tmpDir, 'workspace'))
    config.enableApproval = false
  })

  afterEach(async () => {
    config.enableApproval = origEnableApproval
    vi.restoreAllMocks()
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('linked id does not key the cache', async () => {
    const storeHandle = makeSqliteStore({ dbPath: path.join(tmpDir, 'state.db') })
    const promptCache = new PromptCache()
    const queue = new MessageQueue()
    const lifecycle = new TaskLifecycle()
    queue.setLifecycle(lifecycle)
    const pendingTaskResults = new ResultStore<PendingTaskEntry>(10 * 60 * 1000, e => e.storedAt)
    const liveUser = { current: 'linked-cache-a' }
    const resolver = vi.fn(async (msg: IncomingMessage) => ({
      targetUserId: liveUser.current,
      conversationId: msg.channelId,
    }))
    const agent = new AgentStateMachine(queue, lifecycle, {
      autoStart: false,
      channelCallerContextResolver: resolver,
    })
    agent.setConversationStore(storeHandle.store)
    agent.setPromptCache(promptCache)
    agent.setWorkspaceProvider(new ScopedWorkspaceProvider(path.join(tmpDir, 'workspace')))
    agent.setPendingTaskResults(pendingTaskResults)
    const llm = vi.fn(async () => ({
      content: 'cached reply',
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
    agent.setMcpManager({ getAllTools: () => [], callTool: vi.fn() } as never)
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
    const snapshot = vi.spyOn(ScopedWorkspace.prototype, 'snapshotDailyLogs')
    const setSpy = vi.spyOn(promptCache, 'set')
    // X25: the session of the turn's CommunicationChannel (channels/telegram-bot).
    const sessionKey = `${SENDER}:telegram:${CHAT}|cc=channels/telegram-bot:default`

    try {
      const first = await send(message('Turn under A', 'm-s112-a', 'linked-cache-a'))
      expect(first.success).toBe(true)
      // Witness: the first turn populated the cache for this session.
      expect(setSpy.mock.calls.filter(([key]) => key === sessionKey)).toHaveLength(1)
      expect(snapshot).toHaveBeenCalledTimes(1)

      liveUser.current = 'linked-cache-b'
      const second = await send(message('Turn under B', 'm-s112-b', 'linked-cache-b'))
      expect(second.success).toBe(true)
      expect(resolver).toHaveBeenCalledTimes(2)
      expect(llm).toHaveBeenCalledTimes(2)

      // The second turn reused the cached parts: no second snapshot, no second set.
      expect(snapshot).toHaveBeenCalledTimes(1)
      expect(setSpy.mock.calls.filter(([key]) => key === sessionKey)).toHaveLength(1)
    } finally {
      await agent.stop()
      await storeHandle.shutdown()
    }
  })
})
