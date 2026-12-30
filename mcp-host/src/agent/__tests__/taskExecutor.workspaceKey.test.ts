/**
 * Issue #1640 R1-H3, X100 (owner decision D1): an external-channel turn with an
 * admitted linked id keeps its workspace and GFS caller root keyed by sender,
 * `users/<deriveUserKey(sender, channelType)>`, never by the linked id.
 *
 * - S106 (R115): daily-log read and write, private memory read, GFS caller root
 *   and the `/compact` target all resolve under the sender root.
 * - S107 (R116): a cron task built by `createTaskFromCron` from the chat's
 *   origin resolves the same roots as the chat turn.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { config } from '../../config'
import { makeSqliteStore } from '../../core/conversation/persistence/__tests__/testHelpers'
import { type ChatMessage, FinishReason } from '../../core/types'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import { PromptCache } from '../../llm/promptCache'
import { IncomingMessageHandler, type PendingTaskEntry } from '../../messageHandler'
import { MessageQueue } from '../../queue/messageQueue'
import { ResultStore } from '../../resultStore'
import type { IncomingMessage, ProviderIdentity } from '../../server/types'
import { SessionProcessor } from '../../session'
import { ScopedWorkspaceProvider } from '../../workspace/scopedWorkspace'
import { deriveUserKey } from '../../workspace/userKey'
import { AgentStateMachine } from '../stateMachine'
import { resolveTaskSessionKey } from '../taskExecutor'

const SENDER = 'tg-ws-700200'
const CHAT = 'chat-ws-700200'
const LINKED = 'linked-ws-user'
const SENDER_KEY = deriveUserKey(SENDER, 'telegram')

function identity(): ProviderIdentity {
  return {
    medium: 'telegram',
    providerUserId: SENDER,
    providerChannelId: CHAT,
    providerTarget: {
      hostRef: 'ns/host-ws',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'telegram-bot',
    },
  }
}

function message(content: string, messageId: string): IncomingMessage {
  return {
    content,
    channelType: 'telegram',
    channelId: CHAT,
    sender: SENDER,
    timestamp: new Date().toISOString(),
    messageId,
    hostRef: 'ns/host-ws',
    admittedLinkedUserId: LINKED,
    providerIdentity: identity(),
  }
}

type Responder = (
  messages: ChatMessage[],
  callIndex: number
) => {
  content: string | null
  tool_calls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }> | null
  finish_reason?: FinishReason
}

function buildRuntime(opts: { dbPath: string; tmpDir: string; responder: Responder }) {
  const storeHandle = makeSqliteStore({ dbPath: opts.dbPath })
  const workspaceProvider = new ScopedWorkspaceProvider(path.join(opts.tmpDir, 'workspace'))
  const gfsWorkspaceProvider = new ScopedWorkspaceProvider(path.join(opts.tmpDir, 'gfs-ws'))
  const queue = new MessageQueue()
  const lifecycle = new TaskLifecycle()
  queue.setLifecycle(lifecycle)
  const pendingTaskResults = new ResultStore<PendingTaskEntry>(10 * 60 * 1000, e => e.storedAt)
  const resolver = vi.fn(async (msg: IncomingMessage) => ({
    targetUserId: LINKED,
    conversationId: msg.channelId,
  }))
  const agent = new AgentStateMachine(queue, lifecycle, {
    autoStart: false,
    channelCallerContextResolver: resolver,
  })
  agent.setConversationStore(storeHandle.store)
  agent.setPromptCache(new PromptCache())
  agent.setWorkspaceProvider(workspaceProvider)
  agent.setGfsWorkspaceProvider(gfsWorkspaceProvider)
  agent.setGfsDownloadStore({
    isAvailable: () => true,
    releaseReceiptOwner: vi.fn(async () => undefined),
  } as never)
  agent.setPendingTaskResults(pendingTaskResults)
  const prompts: ChatMessage[][] = []
  let callIndex = 0
  const llm = vi.fn(async (messages: ChatMessage[]) => {
    prompts.push(messages.map(m => ({ ...m })))
    const out = opts.responder(messages, callIndex++)
    return {
      content: out.content,
      tool_calls: out.tool_calls ?? null,
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      finish_reason: out.finish_reason ?? FinishReason.Stop,
    }
  })
  const summary = vi.fn(async () => ({
    content: 'S106 compaction summary',
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    finish_reason: FinishReason.Stop,
  }))
  agent.setLLMProvider(
    {
      completeSingleTurn: summary,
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
  const workspaceKeys = vi.spyOn(workspaceProvider, 'forUser')
  const gfsKeys = vi.spyOn(gfsWorkspaceProvider, 'forUser')
  return {
    storeHandle,
    workspaceProvider,
    gfsWorkspaceProvider,
    queue,
    lifecycle,
    agent,
    sessionProcessor,
    resolver,
    llm,
    summary,
    prompts,
    send,
    workspaceKeys,
    gfsKeys,
    shutdown: async () => {
      await agent.stop()
      await storeHandle.shutdown()
    },
  }
}

function keysOf(spy: { mock: { calls: Array<[string]> } }): string[] {
  return [...new Set(spy.mock.calls.map(([key]) => key))]
}

function today(): string {
  return new Date().toISOString().slice(0, 10)
}

describe('External turn workspace and GFS root keyed by sender (S106, S107)', () => {
  let tmpDir: string
  let dbPath: string
  const origEnableApproval = config.enableApproval

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clerum-ws-key-'))
    dbPath = path.join(tmpDir, 'state.db')
    // The Host bases exist before the first task (PVC mounts in production).
    await fs.mkdir(path.join(tmpDir, 'workspace'))
    await fs.mkdir(path.join(tmpDir, 'gfs-ws'))
    config.enableApproval = false
  })

  afterEach(async () => {
    config.enableApproval = origEnableApproval
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('S106: daily log, private memory, GFS caller root and compaction resolve under the sender root', async () => {
    const senderRoot = path.join(tmpDir, 'workspace', 'users', SENDER_KEY)
    // Files written under the sender root before the turn.
    await fs.mkdir(path.join(senderRoot, 'daily'), { recursive: true })
    await fs.writeFile(
      path.join(senderRoot, 'daily', `${today()}.md`),
      'S106-DAILY-SENTINEL noted earlier\n'
    )
    await fs.writeFile(path.join(senderRoot, 'MEMORY.md'), 'S106-PRIVATE-SENTINEL fact\n')

    const rt = buildRuntime({
      dbPath,
      tmpDir,
      responder: (_messages, idx) =>
        idx === 0
          ? {
              content: null,
              tool_calls: [{ id: 'tc-mem', name: 'memory_read', arguments: { scope: 'private' } }],
              finish_reason: FinishReason.ToolUse,
            }
          : { content: 'Read your memory' },
    })
    const listing = vi.spyOn(rt.storeHandle.store, 'listActiveChannelAttachments')
    try {
      const out = await rt.send(message('What do you remember about me?', 'm-s106-1'))
      expect(out.success).toBe(true)

      // Witness: the turn ran with the admitted linked id bound.
      // The session of the turn's CommunicationChannel (channels/telegram-bot).
      const sessionKey = `${SENDER}:telegram:${CHAT}|cc=channels/telegram-bot:default`
      expect(listing).toHaveBeenCalledWith(
        sessionKey,
        LINKED,
        expect.any(Number),
        expect.any(Number)
      )
      expect(rt.resolver).toHaveBeenCalledTimes(1)
      expect(rt.llm).toHaveBeenCalledTimes(2)

      // Daily-log read: the snapshot of the sender root reached the prompt.
      const systemPrompt = rt.prompts[0]!.filter(m => m.role === 'system')
        .map(m => String(m.content))
        .join('\n')
      expect(systemPrompt).toContain('S106-DAILY-SENTINEL')
      // Private memory read: the memory tool read the sender root's MEMORY.md.
      const toolResult = rt.prompts[1]!.find(m => m.role === 'tool')
      expect(String(toolResult?.content)).toContain('S106-PRIVATE-SENTINEL')

      // Every workspace and GFS caller root resolved during the turn is the
      // sender key, and the GFS caller root exists on disk.
      expect(keysOf(rt.workspaceKeys)).toEqual([SENDER_KEY])
      expect(keysOf(rt.gfsKeys)).toEqual([SENDER_KEY])
      const gfsRoot = await fs.stat(path.join(tmpDir, 'gfs-ws', 'users', SENDER_KEY))
      expect(gfsRoot.isDirectory()).toBe(true)

      // Compaction target and daily-log write: more turns than `/compact`
      // keeps (5), so it summarizes and appends to the sender root's daily log.
      for (const n of [2, 3, 4, 5, 6, 7]) {
        const more = await rt.send(message(`Follow-up ${n}`, `m-s106-${n}`))
        expect(more.success).toBe(true)
      }
      // `/compact` refuses while an executor still owns the session.
      await vi.waitFor(() => expect(rt.agent.getStats().currentTaskId).toBeNull())
      rt.workspaceKeys.mockClear()
      const compacted = await rt.agent.compactSession({ sessionKey })
      expect(compacted.kind).toBe('ok')
      if (compacted.kind !== 'ok') throw new Error('compaction did not run: ' + compacted.kind)
      expect(compacted.after).toBeLessThan(compacted.before)
      expect(keysOf(rt.workspaceKeys)).toEqual([SENDER_KEY])
      const daily = await fs.readFile(path.join(senderRoot, 'daily', `${today()}.md`), 'utf8')
      expect(daily).toContain('S106-DAILY-SENTINEL')
      expect(daily).toContain('Context Summary')
    } finally {
      await rt.shutdown()
    }
  })

  it('S107: cron and chat share the root', async () => {
    const rt = buildRuntime({ dbPath, tmpDir, responder: () => ({ content: 'done' }) })
    try {
      const chat = await rt.send(message('Set up the weekly report', 'm-s107-1'))
      expect(chat.success).toBe(true)
      const chatWorkspaceKeys = keysOf(rt.workspaceKeys)
      const chatGfsKeys = keysOf(rt.gfsKeys)

      rt.workspaceKeys.mockClear()
      rt.gfsKeys.mockClear()
      const cron = rt.queue.createTaskFromCron('job-s107', 'Run the weekly report', {
        channelType: 'telegram',
        channelId: CHAT,
        sender: SENDER,
      } as never)
      // Dispatched as the scheduler does (cronScheduler.ts executeJob).
      expect(rt.queue.enqueue(cron)).toBe(true)
      rt.sessionProcessor.enqueue(resolveTaskSessionKey(cron), cron)
      await vi.waitFor(() => expect(rt.lifecycle.getStatus(cron.id)).toBe('completed'))
      const cronWorkspaceKeys = keysOf(rt.workspaceKeys)
      const cronGfsKeys = keysOf(rt.gfsKeys)

      // Witness: both tasks resolved a workspace and a GFS caller root.
      expect(rt.llm).toHaveBeenCalledTimes(2)
      expect(chatWorkspaceKeys).toEqual([SENDER_KEY])
      expect(chatGfsKeys).toEqual([SENDER_KEY])
      expect(cronWorkspaceKeys).toEqual(chatWorkspaceKeys)
      expect(cronGfsKeys).toEqual(chatGfsKeys)
      expect(rt.workspaceProvider.forUser(SENDER_KEY).userRootPath).toBe(
        path.join(tmpDir, 'workspace', 'users', SENDER_KEY)
      )
      for (const base of ['workspace', 'gfs-ws']) {
        const stat = await fs.stat(path.join(tmpDir, base, 'users', SENDER_KEY))
        expect(stat.isDirectory()).toBe(true)
      }
    } finally {
      await rt.shutdown()
    }
  })
})
