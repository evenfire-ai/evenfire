/**
 * Issue #1640 R1-H3, X107 (owner decision D1), S110 (R121, R122): a reconcile
 * that aborts an executor before it loaded its session (Step 4 with no session
 * id) ends the session under the key only on revocation. An `identity_changed`
 * reconcile keeps the active row, because the session is keyed by sender.
 *
 * Pod 1 writes the session row; pod 2 opens the same database with an empty
 * in-memory cache, so Step 4 cannot learn the session id.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { AgentStateMachine } from '../agent/stateMachine'
import { TaskExecutor } from '../agent/taskExecutor'
import { config } from '../config'
import { makeSqliteStore } from '../core/conversation/persistence/__tests__/testHelpers'
import type { WorkflowCallerContext } from '../core/tools/workflowShared'
import { FinishReason } from '../core/types'
import { TaskLifecycle } from '../lifecycle/taskLifecycle'
import { IncomingMessageHandler, type PendingTaskEntry } from '../messageHandler'
import { MessageQueue } from '../queue/messageQueue'
import { ResultStore } from '../resultStore'
import type { IncomingMessage, ProviderIdentity } from '../server/types'
import { SessionProcessor, resolveCanonicalSessionKey } from '../session'
import { workspaceOrTargetKeyForIdentity } from '../workflow/channelIdentity'

const SENDER = 'tg-rec-700400'
const CHAT = 'chat-rec-700400'

function identity(): ProviderIdentity {
  return {
    medium: 'telegram',
    providerUserId: SENDER,
    providerChannelId: CHAT,
    providerTarget: {
      hostRef: 'ns/host-rec',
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
    hostRef: 'ns/host-rec',
    admittedLinkedUserId: 'linked-a',
    providerIdentity: identity(),
  }
}

type Resolver = (msg: IncomingMessage) => Promise<WorkflowCallerContext | null>

function buildPod(dbPath: string, resolver: Resolver) {
  const storeHandle = makeSqliteStore({ dbPath })
  const queue = new MessageQueue()
  const lifecycle = new TaskLifecycle()
  queue.setLifecycle(lifecycle)
  const pendingTaskResults = new ResultStore<PendingTaskEntry>(10 * 60 * 1000, e => e.storedAt)
  const agent = new AgentStateMachine(queue, lifecycle, {
    autoStart: false,
    channelCallerContextResolver: resolver,
  })
  agent.setConversationStore(storeHandle.store)
  agent.setPendingTaskResults(pendingTaskResults)
  const llm = vi.fn(async () => ({
    content: 'pod reply',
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
  return {
    storeHandle,
    agent,
    llm,
    send,
    shutdown: async () => {
      await agent.stop()
      await storeHandle.shutdown()
    },
  }
}

function sessionRows(dbPath: string, sessionKey: string) {
  const db = new Database(dbPath, { readonly: true })
  try {
    return db
      .prepare('SELECT id, state, end_reason FROM sessions WHERE session_key = ? ORDER BY rowid')
      .all(sessionKey) as Array<{ id: string; state: string; end_reason: string | null }>
  } finally {
    db.close()
  }
}

describe('S110: Step 4 with no session id ends the session only on revocation', () => {
  let tmpDir: string
  let dbPath: string
  const origEnableApproval = config.enableApproval
  const sessionKey = resolveCanonicalSessionKey({
    sender: SENDER,
    channelType: 'telegram',
    channelId: CHAT,
  })

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clerum-reconcile-step4-'))
    dbPath = path.join(tmpDir, 'state.db')
    config.enableApproval = false
  })

  afterEach(async () => {
    config.enableApproval = origEnableApproval
    vi.restoreAllMocks()
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it.each<[string, string | null, (id: string) => unknown]>([
    [
      'identity_changed keeps the active row (R121)',
      'linked-b',
      id => [{ id, state: 'idle', end_reason: null }],
    ],
    [
      'revocation ends the row (R122)',
      null,
      id => [{ id, state: 'ended', end_reason: 'identity_revoked' }],
    ],
  ])('%s', async (_label, liveLinkedUserId, expectedRows) => {
    // Pod 1 writes the session row.
    const pod1 = buildPod(dbPath, async msg => ({
      targetUserId: 'linked-a',
      conversationId: msg.channelId,
    }))
    try {
      const first = await pod1.send(message('Turn on pod 1', 'm-s110-1'))
      expect(first.success).toBe(true)
    } finally {
      await pod1.shutdown()
    }
    const rowsBefore = sessionRows(dbPath, sessionKey)
    expect(rowsBefore.map(r => ({ state: r.state, end_reason: r.end_reason }))).toEqual([
      { state: 'idle', end_reason: null },
    ])
    const sessionId = rowsBefore[0]!.id

    // Pod 2: the executor blocks in the pre-session identity resolver.
    let enteredResolver!: () => void
    const entered = new Promise<void>(resolve => {
      enteredResolver = resolve
    })
    let releaseResolver!: () => void
    const gate = new Promise<void>(resolve => {
      releaseResolver = resolve
    })
    const pod2Resolver = vi.fn(async (msg: IncomingMessage) => {
      enteredResolver()
      await gate
      return { targetUserId: 'linked-a', conversationId: msg.channelId }
    })
    const pod2 = buildPod(dbPath, pod2Resolver)
    const abort = vi.spyOn(TaskExecutor.prototype, 'abortForIdentity')
    try {
      // Pod 2's cache is empty: Step 4 cannot learn the session id from it.
      expect(pod2.agent.getConversationManager().getSessionByKey(sessionKey)).toBeUndefined()

      const turn = pod2.send(message('Turn on pod 2', 'm-s110-2'))
      await entered
      const reconcile = pod2.agent.reconcileChannelIdentity({
        medium: 'telegram',
        workspaceOrTargetKey: workspaceOrTargetKeyForIdentity(identity()) ?? null,
        providerUserId: SENDER,
        channelScope: null,
        liveLinkedUserId,
      })
      releaseResolver()
      await reconcile
      await turn

      // Witness: the reconcile aborted the executor before its session load
      // (Step 2b pre-aborts it, Step 4 aborts it again; both with one reason).
      expect(pod2Resolver).toHaveBeenCalledTimes(1)
      expect(abort).toHaveBeenCalled()
      const reason = liveLinkedUserId === null ? 'identity_revoked' : 'identity_changed'
      expect(abort.mock.calls).toEqual(abort.mock.calls.map(() => [reason]))
      expect(pod2.llm).not.toHaveBeenCalled()
      await pod2.storeHandle.persistQueue.drainSessionKey(sessionKey)
      expect(sessionRows(dbPath, sessionKey)).toEqual(expectedRows(sessionId))
    } finally {
      await pod2.shutdown()
    }
  })
})
