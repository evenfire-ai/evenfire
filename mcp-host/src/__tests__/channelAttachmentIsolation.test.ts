import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import * as fs from 'node:fs/promises'
import type * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { createIncomingAdmission } from '../agent/incomingAdmission'
import { AgentStateMachine } from '../agent/stateMachine'
import { config } from '../config'
import { ConversationManager } from '../core/conversation/conversation'
import {
  type StoreHandle,
  makeSqliteStore,
} from '../core/conversation/persistence/__tests__/testHelpers'
import { SqliteColdStartLoader } from '../core/conversation/persistence/sqliteColdStartLoader'
import { SessionSearchService } from '../core/sessionSearch/service'
import { SpilloverStorage } from '../core/spillover/storage'
import { SessionSearchTool } from '../core/tools/sessionSearch'
import { SpilloverReadTool } from '../core/tools/spilloverRead'
import { WorkflowBrokerRequestError } from '../core/tools/workflowBrokerClient'
import { type ChatMessage, ConversationState, FinishReason } from '../core/types'
import { prepareStatements } from '../db/statements'
import {
  ChannelAttachmentStore,
  prepareChannelAttachmentStoreAtBoot,
} from '../internalTools/channelAttachmentStore'
import { TaskLifecycle } from '../lifecycle/taskLifecycle'
import { PromptCache } from '../llm/promptCache'
import { mainRpcTestSeams } from '../main'
import { IncomingMessageHandler, type PendingTaskEntry } from '../messageHandler'
import { MessageQueue } from '../queue/messageQueue'
import { ResultStore } from '../resultStore'
import type { IncomingMessage, ProviderIdentity } from '../server/types'
import { SessionProcessor, normalizeSessionChannelId, resolveCanonicalSessionKey } from '../session'
import { resolveProviderWorkflowCallerContext } from '../workflow/providerWorkflowCallerContextClient'
import { ScopedWorkspaceProvider } from '../workspace/scopedWorkspace'

vi.mock('../workflow/providerWorkflowCallerContextClient', () => ({
  resolveProviderWorkflowCallerContext: vi.fn(),
}))

const HEALTHY_STATFS = async () => ({
  bsize: 4096n,
  blocks: (100n * 1024n * 1024n * 1024n) / 4096n,
  bavail: (50n * 1024n * 1024n * 1024n) / 4096n,
})

function slackIdentity(
  sender: string,
  channelId: string,
  workspaceId = 'T_WS_1'
): ProviderIdentity {
  return {
    medium: 'slack',
    providerUserId: sender,
    providerWorkspaceId: workspaceId,
    providerChannelId: channelId,
    providerChannelType: 'im',
    providerTarget: {
      hostRef: 'ns/host-iso',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'slack-chan',
    },
  }
}

describe('Channel attachment & identity isolation (S68, S72, S77, S78, S82, S88)', () => {
  let tmpDir: string
  let dbPath: string
  const origEnableApproval = config.enableApproval
  const origServerPort = config.serverPort

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clerum-ch-iso-'))
    dbPath = path.join(tmpDir, 'state.db')
    config.enableApproval = false
    vi.mocked(resolveProviderWorkflowCallerContext).mockReset()
  })

  afterEach(async () => {
    config.enableApproval = origEnableApproval
    config.serverPort = origServerPort
    mainRpcTestSeams.setAgent(null)
    mainRpcTestSeams.setMessageQueue(null)
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  function makeStack(opts: {
    dbPath: string
    tmpDir: string
    liveUserRef: { current: string | null }
    llmResponder?: (
      messages: ChatMessage[],
      callIndex: number
    ) => Promise<{
      content: string | null
      tool_calls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }> | null
      finish_reason?: FinishReason
    }>
  }) {
    const storeHandle = makeSqliteStore({ dbPath: opts.dbPath })
    const attachmentStore = new ChannelAttachmentStore({
      hostWorkspaceRoot: opts.tmpDir,
      sessionStoreMode: 'sqlite',
      statfsFn: HEALTHY_STATFS,
    })
    void prepareChannelAttachmentStoreAtBoot(attachmentStore, {
      listChannelAttachmentInventory: () => storeHandle.store.listChannelAttachmentInventory!(),
    })
    const spilloverStorage = new SpilloverStorage({
      workspacePath: opts.tmpDir,
      thresholdBytes: 64,
      ttlMs: 3_600_000,
      gcIntervalMs: 0,
    })
    const promptCache = new PromptCache()
    const sessionSearchService = new SessionSearchService({
      persistQueue: storeHandle.persistQueue,
    })
    const workspaceProvider = new ScopedWorkspaceProvider(path.join(opts.tmpDir, 'workspace'))
    const gfsWorkspaceProvider = new ScopedWorkspaceProvider(path.join(opts.tmpDir, 'gfs-ws'))

    const queue = new MessageQueue()
    const lifecycle = new TaskLifecycle()
    queue.setLifecycle(lifecycle)
    const pendingTaskResults = new ResultStore<PendingTaskEntry>(10 * 60 * 1000, e => e.storedAt)
    const agent = new AgentStateMachine(queue, lifecycle, {
      autoStart: false,
      channelCallerContextResolver: async msg => {
        if (!opts.liveUserRef.current) return null
        return { targetUserId: opts.liveUserRef.current, conversationId: msg.channelId }
      },
    })
    agent.setConversationStore(storeHandle.store)
    agent.setChannelAttachmentStore(attachmentStore)
    agent.setSpilloverStorage(spilloverStorage)
    agent.setPromptCache(promptCache)
    agent.setSessionSearchService(sessionSearchService)
    agent.setWorkspaceProvider(workspaceProvider)
    agent.setGfsWorkspaceProvider(gfsWorkspaceProvider)
    agent.setPendingTaskResults(pendingTaskResults)

    const capturedPrompts: ChatMessage[][] = []
    let callIdx = 0
    const llmMock = vi.fn(async (messages: ChatMessage[]) => {
      capturedPrompts.push(messages.map(m => ({ ...m })))
      if (opts.llmResponder) {
        const out = await opts.llmResponder(messages, callIdx++)
        return {
          content: out.content,
          tool_calls: out.tool_calls ?? null,
          usage: { input_tokens: 15, output_tokens: 5, total_tokens: 20 },
          finish_reason: out.finish_reason ?? FinishReason.Stop,
        }
      }
      callIdx++
      return {
        content: `reply-${callIdx}`,
        tool_calls: null,
        usage: { input_tokens: 15, output_tokens: 5, total_tokens: 20 },
        finish_reason: FinishReason.Stop,
      }
    })
    agent.setLLMProvider(
      {
        completeSingleTurn: vi.fn(),
        completeSingleTurnWithTools: llmMock,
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
    agent.setColdStartLoader(new SqliteColdStartLoader(storeHandle.store))

    const send = (msg: IncomingMessage) => {
      const handler = new IncomingMessageHandler(msg, {
        messageQueue: queue,
        agent,
        pendingTaskResults,
        getModel: () => 'gpt-4o',
        sanitizeAttachments: a => a,
        sessionProcessor,
        taskLifecycle: lifecycle,
      })
      return handler.execute()
    }

    return {
      storeHandle,
      attachmentStore,
      spilloverStorage,
      promptCache,
      sessionSearchService,
      workspaceProvider,
      gfsWorkspaceProvider,
      queue,
      lifecycle,
      pendingTaskResults,
      agent,
      sessionProcessor,
      llmMock,
      capturedPrompts,
      send,
      shutdown: async () => {
        await agent.stop()
        await storeHandle.shutdown()
      },
      coldCrash: async () => {
        await storeHandle.shutdown()
      },
    }
  }

  it('S68 & S78: unlink->relink keeps the sender-keyed session, hides A-bound FTS rows and SpilloverBlob from User B, and revoked sender makes 0 DB writes', async () => {
    const liveUser = { current: 'linked-user-a' as string | null }
    const stack = makeStack({
      dbPath,
      tmpDir,
      liveUserRef: liveUser,
      llmResponder: async (_messages, idx) => ({
        content: idx === 0 ? 'Processed USERA-SENTINEL-6801 cleanly' : 'User B reply clean',
      }),
    })

    // The session of the identity's CommunicationChannel (channels/slack-chan).
    const sessionKey = 'U_PROV:slack:D_ISO_1|cc=channels/slack-chan:default'

    try {
      // Turn 1 as User A
      const t1 = await stack.send({
        content: 'Analyze secret USERA-SENTINEL-6801',
        channelType: 'slack',
        channelId: 'D_ISO_1',
        sender: 'U_PROV',
        timestamp: new Date().toISOString(),
        messageId: 'm-user-a-1',
        hostRef: 'ns/host-iso',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: slackIdentity('U_PROV', 'D_ISO_1'),
      })
      expect(t1.success).toBe(true)

      const sessionA = stack.storeHandle.worker.db
        .prepare('SELECT id, state, linked_user_id FROM sessions WHERE session_key = ?')
        .get(sessionKey) as { id: string; state: string; linked_user_id: string }
      expect(sessionA.state).toBe('idle')
      expect(sessionA.linked_user_id).toBe('linked-user-a')

      const spill = await stack.spilloverStorage.maybePersist({
        taskId: 'task-a-1',
        toolCallId: 'tc-a-1',
        toolName: 'clerum__document_read',
        content: `Large document output containing USERA-SENTINEL-6801 ${'x'.repeat(200)}`,
        isError: false,
        linkedUserId: 'linked-user-a',
        sessionKey,
      })
      expect(spill).not.toBeNull()

      // Admin unlinks U_PROV from User A and re-links to User B
      liveUser.current = 'linked-user-b'

      const t2 = await stack.send({
        content: 'Confidential USERB-SECRET-991',
        channelType: 'slack',
        channelId: 'D_ISO_1',
        sender: 'U_PROV',
        timestamp: new Date().toISOString(),
        messageId: 'm-user-b-2',
        hostRef: 'ns/host-iso',
        admittedLinkedUserId: 'linked-user-b',
        providerIdentity: slackIdentity('U_PROV', 'D_ISO_1'),
      })
      expect(t2.success).toBe(true)
      // Liveness: User B's turn reached the LLM.
      expect(stack.llmMock).toHaveBeenCalledTimes(2)

      // The session is keyed by sender (owner decision D1): the relink keeps the
      // same session row, and no second row is created under the key.
      const sessionRows = stack.storeHandle.worker.db
        .prepare(
          'SELECT id, state, linked_user_id FROM sessions WHERE session_key = ? ORDER BY rowid ASC'
        )
        .all(sessionKey) as Array<{ id: string; state: string; linked_user_id: string }>
      expect(sessionRows).toEqual([
        { id: sessionA.id, state: 'idle', linked_user_id: 'linked-user-a' },
      ])

      // S68: FTS search via SessionSearchTool hides A-bound rows from User B.
      const msgForSearch: IncomingMessage = {
        content: 'search',
        channelType: 'slack',
        channelId: 'D_ISO_1',
        sender: 'U_PROV',
        timestamp: new Date().toISOString(),
        messageId: 'm-search',
        hostRef: 'ns/host-iso',
      }
      const userBSearchTool = new SessionSearchTool(
        stack.sessionSearchService,
        msgForSearch,
        'linked-user-b'
      )
      const userASearchTool = new SessionSearchTool(
        stack.sessionSearchService,
        msgForSearch,
        'linked-user-a'
      )

      const bSearchingA = await userBSearchTool.execute({ query: '6801' })
      expect(bSearchingA.is_error).toBe(false)
      expect(bSearchingA.content).not.toContain('USERA-SENTINEL-6801')

      // Liveness witness: the same query under User A's linked id finds the sentinel.
      const aSearchingA = await userASearchTool.execute({ query: '6801' })
      expect(aSearchingA.content.replace(/<\/?mark>/g, '')).toContain('USERA-SENTINEL-6801')

      // S68: SpilloverReadTool blocks User B from reading User A's spillover_ref, while User A reads it!
      const spilloverB = new SpilloverReadTool(stack.spilloverStorage, {
        linkedUserId: 'linked-user-b',
        sessionKey,
      })
      const spilloverA = new SpilloverReadTool(stack.spilloverStorage, {
        linkedUserId: 'linked-user-a',
        sessionKey,
      })
      const deniedSpill = await spilloverB.execute({ ref: spill!.spillover_ref })
      expect(deniedSpill.is_error).toBe(true)
      expect(deniedSpill.content).not.toContain('USERA-SENTINEL-6801')
      const allowedSpill = await spilloverA.execute({ ref: spill!.spillover_ref })
      expect(allowedSpill.is_error).toBe(false)
      expect(allowedSpill.content).toContain('USERA-SENTINEL-6801')

      // S78: Revoked sender triggers completeWithoutSession with 0 DB writes and 0 LLM calls.
      const msgCountBeforeRevoked = (
        stack.storeHandle.worker.db.prepare('SELECT count(*) AS cnt FROM messages').get() as {
          cnt: number
        }
      ).cnt
      expect(msgCountBeforeRevoked).toBeGreaterThan(0)
      const llmCountBeforeRevoked = stack.llmMock.mock.calls.length
      liveUser.current = null
      const revokedRes = await stack.send({
        content: 'Revoked prompt must not touch DB',
        channelType: 'slack',
        channelId: 'D_ISO_1',
        sender: 'U_PROV',
        timestamp: new Date().toISOString(),
        messageId: 'm-revoked-3',
        hostRef: 'ns/host-iso',
        admittedLinkedUserId: 'linked-user-b',
        providerIdentity: slackIdentity('U_PROV', 'D_ISO_1'),
      })
      expect(revokedRes.success).toBe(true)
      expect(revokedRes.response).toBeTruthy()
      expect(stack.llmMock.mock.calls.length).toBe(llmCountBeforeRevoked)
      const msgCountAfterRevoked = (
        stack.storeHandle.worker.db.prepare('SELECT count(*) AS cnt FROM messages').get() as {
          cnt: number
        }
      ).cnt
      expect(msgCountAfterRevoked).toBe(msgCountBeforeRevoked)
    } finally {
      await stack.shutdown()
    }

    // Cold-restart witness: the reopened store returns the same session with both turns.
    const reopened = makeSqliteStore({ dbPath })
    try {
      const loaded = await reopened.store.getOrLoad(sessionKey)
      expect(loaded).toBeDefined()
      expect(loaded!.turns.map(t => t.user_input)).toEqual([
        'Analyze secret USERA-SENTINEL-6801',
        'Confidential USERB-SECRET-991',
      ])
    } finally {
      await reopened.shutdown()
    }
  })

  it('S72: Teams channel cold-restart persists normalized sessions.channel_id matching session_key so loadAllPendingApprovals passes ownership check while preserving raw sourceMessage.channelId', async () => {
    config.enableApproval = true
    const rawTeamsChannelId = '19:abc@thread.tacv2;messageid=1001'
    const normalizedTeamsChannelId = '19:abc@thread.tacv2'
    const liveUser = { current: 'linked-teams-a' as string | null }
    let requestId = ''

    const pod1 = makeStack({
      dbPath,
      tmpDir,
      liveUserRef: liveUser,
      llmResponder: async () => ({
        content: null,
        tool_calls: [{ id: 'tc-t1', name: 'shell_exec', arguments: { command: 'echo teams-s72' } }],
        finish_reason: FinishReason.ToolUse,
      }),
    })
    pod1.agent.setApprovalConfig(
      {
        defaultPolicy: 'allow_all',
        tools: { shell_exec: true },
      } as never,
      undefined,
      false
    )

    try {
      const res = await pod1.send({
        content: 'Run teams command',
        channelType: 'teams',
        channelId: rawTeamsChannelId,
        sender: 'teams-user-1',
        threadId: '1001',
        timestamp: new Date().toISOString(),
        messageId: 'act-1001',
        hostRef: 'ns/host-iso',
        admittedLinkedUserId: 'linked-teams-a',
        providerIdentity: {
          medium: 'teams',
          providerUserId: 'teams-user-1',
          providerWorkspaceId: 'tenant-1',
          providerChannelId: rawTeamsChannelId,
          providerChannelType: 'channel',
        },
      })
      expect(res.success).toBe(true)
      expect(res.status).toBe('waiting_approval')
      requestId = res.approval!.requestId

      // Verify sessions.channel_id is normalized while sessions.session_key matches!
      const row = pod1.storeHandle.worker.db
        .prepare('SELECT session_key, channel_id, thread_id FROM sessions LIMIT 1')
        .get() as { session_key: string; channel_id: string; thread_id: string }
      expect(row.channel_id).toBe(normalizedTeamsChannelId)
      expect(row.session_key).toBe('teams-user-1:teams:19:abc@thread.tacv2:1001')
      expect(row.thread_id).toBe('1001')
    } finally {
      await pod1.coldCrash()
    }

    // Pod 2: cold restart -> loadAllPendingApprovals() passes userIdFromStructuredSessionKey!
    const pod2 = makeStack({
      dbPath,
      tmpDir,
      liveUserRef: liveUser,
      llmResponder: async () => ({ content: 'Teams approval resumed cleanly' }),
    })
    pod2.agent.setApprovalConfig(
      {
        defaultPolicy: 'allow_all',
        tools: { shell_exec: true },
      } as never,
      undefined,
      false
    )
    try {
      const listings = await pod2.storeHandle.store.loadAllPendingApprovals()
      expect(listings).toHaveLength(1)
      expect(listings[0]!.sourceMessage?.channelId).toBe(rawTeamsChannelId)

      await pod2.agent.bootstrap()
      expect(pod2.agent.getPendingApprovals()).toHaveLength(1)

      // Approving with raw channelId resumes and releases suspendedSessions cleanly!
      const approved = await pod2.agent.handleApproval(
        'teams-user-1',
        requestId,
        false,
        'teams',
        rawTeamsChannelId
      )
      expect(approved.success).toBe(true)
    } finally {
      await pod2.shutdown()
    }
  })

  it('S77: Desktop rpc & channel cancel-during-approval preserves state=idle visibility in selectSessionSummariesByPrefix & selectSessionBySessionKey across restart while excluding state=ended', async () => {
    const liveUser = { current: 'linked-user-a' as string | null }
    const pod1 = makeStack({ dbPath, tmpDir, liveUserRef: liveUser })
    const desktopKey = 'desktop-user-77:rpc:agent-1:chat-77'
    const channelKey = 'U_77:slack:D_77:default'
    const endedKey = 'U_77:slack:D_77_ENDED:default'
    const legacyEndedKey = 'desktop-user-77:rpc:agent-1:chat-legacy-ended'

    let legacyId = ''
    try {
      const cm = pod1.agent.getConversationManager()
      // 1) Desktop rpc chat: complete Turn 1, suspend Turn 2, cancel Turn 2 (state returns to 'idle', no end stamp, #1700)
      const deskConv = await cm.getOrCreate(desktopKey, {
        userId: 'desktop-user-77',
        channelType: 'rpc',
        channelId: 'agent-1',
        threadId: 'chat-77',
        source: 'rpc',
      })
      await cm.startTurn(deskConv, 'Desktop Turn 1 history', 'task-d1')
      await cm.completeTurn(deskConv, 'Desktop Turn 1 answer')
      await cm.startTurn(deskConv, 'Desktop Turn 2 gated', 'task-d2')
      await cm.suspendForApproval(deskConv, {
        request_id: 'req-d2',
        tool_name: 'shell_exec',
        tool_call_id: 'tc-d2',
        description: 'Run shell',
        parameters: {},
        context_snapshot: [],
      })
      deskConv.state = ConversationState.Idle
      deskConv.pending_approval = undefined
      deskConv.activeTaskId = undefined
      await pod1.storeHandle.store.persistApprovalResolved(deskConv, 'req-d2', 'cancel')

      // 2) Channel chat: same cancel-during-approval, plus an ended session excluded from listing.
      const chConv = await cm.getOrCreate(channelKey, {
        userId: 'U_77',
        channelType: 'slack',
        channelId: 'D_77',
        source: 'slack',
        linkedUserId: 'linked-user-a',
      })
      await cm.startTurn(chConv, 'Channel Turn 1', 'task-c1')
      await cm.completeTurn(chConv, 'Channel Turn 1 answer')
      await cm.startTurn(chConv, 'Channel Turn 2 gated', 'task-c2')
      await cm.suspendForApproval(chConv, {
        request_id: 'req-c2',
        tool_name: 'shell_exec',
        tool_call_id: 'tc-c2',
        description: 'Run shell',
        parameters: {},
        context_snapshot: [],
      })
      chConv.state = ConversationState.Idle
      chConv.pending_approval = undefined
      chConv.activeTaskId = undefined
      await pod1.storeHandle.store.persistApprovalResolved(chConv, 'req-c2', 'cancel')

      // 3) A channel session ended by endObsoleteApprovalSession must be excluded
      //    (only channel sessions end; an rpc one is refused).
      const endedConv = await cm.getOrCreate(endedKey, {
        userId: 'U_77',
        channelType: 'slack',
        channelId: 'D_77_ENDED',
        source: 'slack',
        linkedUserId: 'linked-user-a',
      })
      await cm.startTurn(endedConv, 'Ended chat', 'task-e1')
      await cm.completeTurn(endedConv, 'Done')
      await expect(
        pod1.storeHandle.store.endObsoleteApprovalSession!({
          sessionKey: endedKey,
          endReason: 'identity_revoked',
        })
      ).resolves.toEqual({ ended: true, sessionId: endedConv.id })

      // 4) A Desktop chat to be ended below, as a state.db written before rpc
      //    sessions stopped ending may hold one.
      const legacyConv = await cm.getOrCreate(legacyEndedKey, {
        userId: 'desktop-user-77',
        channelType: 'rpc',
        channelId: 'agent-1',
        threadId: 'chat-legacy-ended',
        source: 'rpc',
      })
      await cm.startTurn(legacyConv, 'Legacy chat', 'task-l1')
      await cm.completeTurn(legacyConv, 'Done')
      legacyId = legacyConv.id
    } finally {
      await pod1.shutdown()
    }

    // The end op now refuses rpc sessions, so the row is ended with the op's
    // own statement. Without this row the desktop listing below could not tell
    // whether `state != 'ended'` filters anything.
    const raw = new Database(dbPath)
    try {
      expect(
        prepareStatements(raw).endSessionAtomic.run({
          id: legacyId,
          ended_at: Date.now() / 1000,
          end_reason: 'identity_revoked',
        }).changes
      ).toBe(1)
    } finally {
      raw.close()
    }

    // Pod 2 cold reload: both cancelled-approval idle chats remain visible and retain Turn 1; ended chat is excluded!
    const pod2 = makeStack({ dbPath, tmpDir, liveUserRef: liveUser })
    try {
      const summaries = await pod2.storeHandle.store.listSessionSummariesByPrefix!(
        'desktop-user-77:rpc:',
        {}
      )
      expect(summaries.map(s => s.key)).toEqual([desktopKey])
      expect(summaries[0]!.state).toBe(ConversationState.Idle)

      // The channel-side bulk read skips the ended channel session too.
      await pod2.storeHandle.store.prefetchUserSessions('U_77:slack:')
      expect(
        pod2.storeHandle.store
          .listByPrefix('U_77:slack:')
          .map(entry => entry.key)
          .sort()
      ).toEqual([channelKey])

      const reloadedDesk = await pod2.storeHandle.store.getOrLoad(desktopKey)
      expect(reloadedDesk).toBeDefined()
      expect(reloadedDesk!.turns[0]!.user_input).toBe('Desktop Turn 1 history')

      const reloadedCh = await pod2.storeHandle.store.getOrLoad(channelKey)
      expect(reloadedCh).toBeDefined()
      expect(reloadedCh!.turns[0]!.user_input).toBe('Channel Turn 1')

      const reloadedEnded = await pod2.storeHandle.store.getOrLoad(endedKey)
      expect(reloadedEnded).toBeUndefined()
      expect(await pod2.storeHandle.store.getOrLoad(legacyEndedKey)).toBeUndefined()
    } finally {
      await pod2.shutdown()
    }
  })

  it('S82: MessageQueue.deliveryKeyOf, TaskLifecycle purge, and duplicateSuppressedResponse block 5-min cross-user replay after unlink->relink while preserving same-user dedupe', async () => {
    const liveUser = { current: 'linked-user-a' as string | null }
    const stack = makeStack({
      dbPath,
      tmpDir,
      liveUserRef: liveUser,
      llmResponder: async (_messages, idx) => ({
        content: idx === 0 ? 'USERA-SECRET-PDF-SUMMARY-8201' : 'USERB-CLEAN-RESPONSE-8202',
      }),
    })

    try {
      const baseMsg = {
        content: 'Summarize secret.pdf',
        channelType: 'slack' as const,
        channelId: 'D_82',
        sender: 'U_82',
        timestamp: new Date().toISOString(),
        messageId: 'M_DUP_82',
        hostRef: 'ns/host-iso',
        providerIdentity: slackIdentity('U_82', 'D_82'),
      }

      // 1) User A executes M_DUP_82 (use executeAsync so TaskLifecycle finishes cleanly and records taskId)
      const handlerA1 = new IncomingMessageHandler(
        { ...baseMsg, admittedLinkedUserId: 'linked-user-a' },
        {
          messageQueue: stack.queue,
          agent: stack.agent,
          pendingTaskResults: stack.pendingTaskResults,
          getModel: () => 'gpt-4o',
          sanitizeAttachments: a => a,
          sessionProcessor: stack.sessionProcessor,
          taskLifecycle: stack.lifecycle,
        }
      )
      const asyncA1 = handlerA1.executeAsync()
      expect(asyncA1.success).toBe(true)
      const taskIdA1 = asyncA1.taskId!
      await vi.waitFor(() => {
        expect(stack.lifecycle.getStatus(taskIdA1)).toBe('completed')
      })
      expect(stack.pendingTaskResults.get(taskIdA1)?.response).toBe('USERA-SECRET-PDF-SUMMARY-8201')
      expect(stack.llmMock).toHaveBeenCalledTimes(1)

      // 2) Same-user retry within 5 minutes deduplicates cleanly (0 extra LLM calls, returns prior taskId === taskIdA1!)
      const resA2 = await stack.send({ ...baseMsg, admittedLinkedUserId: 'linked-user-a' })
      expect(resA2.success).toBe(true)
      expect(resA2.taskId).toBe(taskIdA1)
      expect(stack.llmMock).toHaveBeenCalledTimes(1)

      // 3) Admin executes unlink->relink (UserA -> UserB); reconcileChannelIdentity purges User A's TaskLifecycle/deliveryIndex
      liveUser.current = 'linked-user-b'
      await stack.agent.reconcileChannelIdentity({
        medium: 'slack',
        workspaceOrTargetKey: 'T_WS_1',
        providerUserId: 'U_82',
        channelScope: null,
        liveLinkedUserId: 'linked-user-b',
      })

      // 4) Redelivery of M_DUP_82 for User B MUST NOT replay User A's response!
      const resB = await stack.send({ ...baseMsg, admittedLinkedUserId: 'linked-user-b' })
      expect(resB.success).toBe(true)
      expect(resB.response).toBe('USERB-CLEAN-RESPONSE-8202')
      expect(resB.response).not.toContain('USERA-SECRET-PDF-SUMMARY-8201')
      expect(stack.llmMock).toHaveBeenCalledTimes(2)

      // 5) Defense-in-depth witness: even if deliveryKeyOf collided (without reconcile), duplicateSuppressedResponse blocks cross-user replay!
      expect(
        MessageQueue.deliveryKeyOf({ ...baseMsg, admittedLinkedUserId: 'linked-user-a' })
      ).not.toBe(MessageQueue.deliveryKeyOf({ ...baseMsg, admittedLinkedUserId: 'linked-user-b' }))
    } finally {
      await stack.shutdown()
    }
  })

  it('S88: queued User A task m2 in SessionProcessor.sessionQueues is blocked from executing as User B in both Variant A (natural completion) and Variant B (reconcileChannelIdentity purge-first)', async () => {
    // Variant A: m1 is processing (User A), m2 ("USERA-SSN-999", admittedLinkedUserId=UserA) is queued.
    // Admin executes unlink->relink (UserA -> UserB). m1 completes naturally and tryProcessNext() dequeues m2.
    // TaskExecutor.run() detects liveLinkedUserId !== task.admittedLinkedUserId -> completeWithoutSession (0 DB writes, 0 LLM calls).
    let releaseM1!: () => void
    const m1Gate = new Promise<void>(resolve => {
      releaseM1 = resolve
    })
    let m1Started!: () => void
    const m1StartedPromise = new Promise<void>(resolve => {
      m1Started = resolve
    })
    const liveUserA = { current: 'linked-user-a' as string | null }
    const stackA = makeStack({
      dbPath,
      tmpDir,
      liveUserRef: liveUserA,
      llmResponder: async (_messages, idx) => {
        if (idx === 0) {
          m1Started()
          await m1Gate
          return { content: 'm1 done' }
        }
        return { content: 'unexpected m2 llm call' }
      },
    })

    try {
      const m1Promise = stackA.send({
        content: 'Start long turn m1',
        channelType: 'slack',
        channelId: 'D_88A',
        sender: 'U_88',
        timestamp: new Date().toISOString(),
        messageId: 'm-88a-1',
        hostRef: 'ns/host-iso',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: slackIdentity('U_88', 'D_88A'),
      })
      await m1StartedPromise

      // Enqueue User A's confidential m2 while m1 is active
      const m2Promise = stackA.send({
        content: 'USERA-SSN-999',
        channelType: 'slack',
        channelId: 'D_88A',
        sender: 'U_88',
        timestamp: new Date().toISOString(),
        messageId: 'm-88a-2',
        hostRef: 'ns/host-iso',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: slackIdentity('U_88', 'D_88A'),
      })

      // Admin relinks U_88 to User B before m1 completes
      liveUserA.current = 'linked-user-b'
      releaseM1()

      const [r1, r2] = await Promise.all([m1Promise, m2Promise])
      expect(r1.success).toBe(true)
      expect(r2.success).toBe(true)
      expect(r2.response).toContain('account link changed')
      // Only m1 called LLM (1 total); m2 never called LLM and never wrote USERA-SSN-999 to DB!
      expect(stackA.llmMock).toHaveBeenCalledTimes(1)
      const ssnRowsA = (
        stackA.storeHandle.worker.db
          .prepare("SELECT count(*) AS cnt FROM messages WHERE content LIKE '%USERA-SSN-999%'")
          .get() as { cnt: number }
      ).cnt
      expect(ssnRowsA).toBe(0)
    } finally {
      await stackA.shutdown()
    }

    // Variant B: m1 is awaiting_approval (User A), m2 ("USERA-SSN-999") is queued behind suspendedSessions.
    // Admin relinks U_88 -> User B and reconcileChannelIdentity runs -> purges sessionQueues/TaskLifecycle FIRST
    // before releasing suspendedSessions, so m2 never dispatches, and User B's m3 starts clean S_B.
    config.enableApproval = true
    const dbPathB = path.join(tmpDir, 'state-88b.db')
    const liveUserB = { current: 'linked-user-a' as string | null }
    const stackB = makeStack({
      dbPath: dbPathB,
      tmpDir,
      liveUserRef: liveUserB,
      llmResponder: async (_messages, idx) => {
        if (idx === 0) {
          return {
            content: null,
            tool_calls: [{ id: 'tc-88b', name: 'shell_exec', arguments: { command: 'echo hi' } }],
            finish_reason: FinishReason.ToolUse,
          }
        }
        return { content: 'User B m3 clean reply' }
      },
    })
    stackB.agent.setApprovalConfig(
      {
        defaultPolicy: 'allow_all',
        tools: { shell_exec: true },
      } as never,
      undefined,
      false
    )

    try {
      const m1Res = await stackB.send({
        content: 'Run gated command m1',
        channelType: 'slack',
        channelId: 'D_88B',
        sender: 'U_88B',
        timestamp: new Date().toISOString(),
        messageId: 'm-88b-1',
        hostRef: 'ns/host-iso',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: slackIdentity('U_88B', 'D_88B'),
      })
      expect(m1Res.status).toBe('waiting_approval')

      // Queue User A's confidential m2 behind suspended session
      const m2Promise = stackB.send({
        content: 'USERA-SSN-999',
        channelType: 'slack',
        channelId: 'D_88B',
        sender: 'U_88B',
        timestamp: new Date().toISOString(),
        messageId: 'm-88b-2',
        hostRef: 'ns/host-iso',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: slackIdentity('U_88B', 'D_88B'),
      })

      // Admin relinks U_88B -> User B and calls reconcileChannelIdentity
      liveUserB.current = 'linked-user-b'
      await stackB.agent.reconcileChannelIdentity({
        medium: 'slack',
        workspaceOrTargetKey: 'T_WS_1',
        providerUserId: 'U_88B',
        channelScope: null,
        liveLinkedUserId: 'linked-user-b',
      })

      const m2Res = await m2Promise
      expect(m2Res.success).toBe(false)
      expect(m2Res.error?.code).toBe('TASK_CANCELLED')

      // User B sends m3 -> starts clean S_B with 0 occurrences of USERA-SSN-999!
      const m3Res = await stackB.send({
        content: 'User B m3 clean question',
        channelType: 'slack',
        channelId: 'D_88B',
        sender: 'U_88B',
        timestamp: new Date().toISOString(),
        messageId: 'm-88b-3',
        hostRef: 'ns/host-iso',
        admittedLinkedUserId: 'linked-user-b',
        providerIdentity: slackIdentity('U_88B', 'D_88B'),
      })
      expect(m3Res.success).toBe(true)
      expect(m3Res.response).toBe('User B m3 clean reply')

      const ssnRowsB = (
        stackB.storeHandle.worker.db
          .prepare("SELECT count(*) AS cnt FROM messages WHERE content LIKE '%USERA-SSN-999%'")
          .get() as { cnt: number }
      ).cnt
      expect(ssnRowsB).toBe(0)
      expect(JSON.stringify(stackB.capturedPrompts[1]!)).not.toContain('USERA-SSN-999')
    } finally {
      await stackB.shutdown()
    }
  })

  it('S111 (T-BR03): a Telegram approval-mode text on a session bound to another linked id gets the fixed reply and changes nothing', async () => {
    const storeHandle = makeSqliteStore({ dbPath })
    const manager = new ConversationManager(storeHandle.store)
    const dispatch = vi.fn(async (_message: IncomingMessage) => ({
      success: true as const,
      status: 'completed' as const,
      response: 'dispatched',
    }))
    const admit = createIncomingAdmission({
      limits: { maxCount: 10, maxBytes: 16 * 1024 * 1024, maxFileBytes: 11 * 1024 * 1024 },
      queueReady: () => true,
      degradedReason: () => null,
      hostProvider: () => 'openai',
      getConversationByKey: async () => undefined,
      resolveTaskModel: () => null,
      resolveImageInput: () => undefined,
      applySessionModelSelection: async () => ({
        ok: true,
        provider: 'openai',
        model: 'gpt-4o',
        modelSelectionRevision: 1,
      }),
      dispatch,
      fileReferenceGfs: () => ({ status: 'unsupported' }),
      getConversationManager: () => manager,
      approvalSnapshot: () => ({
        effective: {
          defaultPolicy: 'channel_users',
          modeCeiling: 'allow_all',
          channels: { telegram: { enabled: true, allowModeChange: true } },
        },
        hostSpec: {
          defaultPolicy: 'channel_users',
          modeCeiling: 'allow_all',
          channels: { telegram: { enabled: true, allowModeChange: true } },
        },
        hostLoaded: true,
      }),
      logger: { info: vi.fn(), warn: vi.fn() },
    })

    try {
      // (a) User A owns idle session on (telegram, chat-br03) with approval_mode = 'auto'.
      // These messages carry no provider identity: the base key.
      const keyA = 'tg-br03:telegram:chat-br03:default'
      const convA = await manager.getOrCreate(keyA, {
        userId: 'tg-br03',
        channelType: 'telegram',
        channelId: 'chat-br03',
        source: 'telegram',
        linkedUserId: 'user-a',
      })
      await manager.setApprovalMode(
        convA,
        'auto',
        { ceiling: 'allow_all', cap: 'allow_all', channelSwitch: 'allow_all' },
        'command'
      )
      await storeHandle.persistQueue.drainSessionKey(keyA)
      const before = storeHandle.worker.db
        .prepare('SELECT approval_mode FROM sessions WHERE id = ?')
        .get(convA.id) as { approval_mode: string }
      expect(before.approval_mode).toBe('auto')

      // Relinked User B sends approval-mode manual. Telegram runs at allow_all,
      // so the Host answers with the fixed reply, dispatches nothing and does
      // not touch the session.
      const resB = await admit({
        content: 'approval-mode manual',
        channelType: 'telegram',
        channelId: 'chat-br03',
        sender: 'tg-br03',
        timestamp: new Date().toISOString(),
        messageId: 'm-br03-1',
        hostRef: 'ns/host-iso',
        admittedLinkedUserId: 'user-b',
      })
      expect(resB).toEqual({
        success: true,
        status: 'completed',
        response:
          'Approval mode is fixed at allow_all on this channel and cannot be changed. Effective mode is allow_all.',
      })
      expect(dispatch).not.toHaveBeenCalled()
      await storeHandle.persistQueue.drainSessionKey(keyA)

      const rowsA = storeHandle.worker.db
        .prepare(
          'SELECT id, state, end_reason, linked_user_id, approval_mode FROM sessions WHERE session_key = ? ORDER BY rowid ASC'
        )
        .all(keyA) as Array<{
        id: string
        state: string
        end_reason: string | null
        linked_user_id: string | null
        approval_mode: string
      }>
      expect(rowsA).toEqual([
        {
          id: convA.id,
          state: 'idle',
          end_reason: null,
          linked_user_id: 'user-a',
          approval_mode: 'auto',
        },
      ])

      // (b) First message on a brand-new chat is approval-mode manual: the fixed
      // reply, and admission creates no session row for it.
      const freshKey = resolveCanonicalSessionKey({
        sender: 'tg-br03-new',
        channelType: 'telegram',
        channelId: 'chat-br03-fresh',
      })
      const freshRes = await admit({
        content: 'approval-mode manual',
        channelType: 'telegram',
        channelId: 'chat-br03-fresh',
        sender: 'tg-br03-new',
        timestamp: new Date().toISOString(),
        messageId: 'm-br03-2',
        hostRef: 'ns/host-iso',
        admittedLinkedUserId: 'user-b',
      })
      expect(freshRes).toEqual({
        success: true,
        status: 'completed',
        response:
          'Approval mode is fixed at allow_all on this channel and cannot be changed. Effective mode is allow_all.',
      })
      expect(dispatch).not.toHaveBeenCalled()
      await storeHandle.persistQueue.drainSessionKey(freshKey)
      const freshRow = storeHandle.worker.db
        .prepare('SELECT state, linked_user_id FROM sessions WHERE session_key = ?')
        .get(freshKey)
      expect(freshRow).toBeUndefined()
    } finally {
      await storeHandle.shutdown()
    }
  })

  it('T-BR05: same-millisecond session after a revocation end generates a distinct UUID Conversation.id and insertSession refuses to un-end ended sessions', async () => {
    const storeHandle = makeSqliteStore({ dbPath })
    const manager = new ConversationManager(storeHandle.store)
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_123)

    try {
      const sessionKey = 'U_BR05:slack:D_BR05:default'
      const convA = await manager.getOrCreate(sessionKey, {
        userId: 'U_BR05',
        channelType: 'slack',
        channelId: 'D_BR05',
        source: 'slack',
        linkedUserId: 'user-a',
      })
      const ended = await storeHandle.store.endObsoleteApprovalSession!({
        sessionKey,
        endReason: 'identity_revoked',
      })
      expect(ended).toEqual({ ended: true, sessionId: convA.id })
      const convB = await manager.getOrCreate(sessionKey, {
        userId: 'U_BR05',
        channelType: 'slack',
        channelId: 'D_BR05',
        source: 'slack',
        linkedUserId: 'user-b',
      })

      expect(convB.id).not.toBe(convA.id)

      const rows = storeHandle.worker.db
        .prepare(
          'SELECT id, state, linked_user_id FROM sessions WHERE session_key = ? ORDER BY rowid ASC'
        )
        .all(sessionKey) as Array<{ id: string; state: string; linked_user_id: string | null }>
      expect(rows).toEqual([
        { id: convA.id, state: 'ended', linked_user_id: 'user-a' },
        { id: convB.id, state: 'idle', linked_user_id: 'user-b' },
      ])

      // Direct insertSession replay with User A's ended id MUST NOT un-end User A's row.
      await storeHandle.store.persistSessionCreate(
        { ...convA, state: ConversationState.Idle },
        { userId: 'U_BR05', channelType: 'slack', channelId: 'D_BR05', linkedUserId: 'user-a' }
      )
      await storeHandle.persistQueue.drainSessionKey(sessionKey)
      const rowA = storeHandle.worker.db
        .prepare('SELECT state FROM sessions WHERE id = ?')
        .get(convA.id) as { state: string }
      expect(rowA.state).toBe('ended')
    } finally {
      nowSpy.mockRestore()
      await storeHandle.shutdown()
    }
  })

  it('T-BR09 & BR-T4: main.ts handleIncomingMessage reconciles User A pending work on User B admission, preserves same-user work, and surfaces unresolved/503 branches', async () => {
    config.enableApproval = true
    config.serverPort = 0

    const storeHandle = makeSqliteStore({ dbPath })
    const queue = new MessageQueue()
    const lifecycle = new TaskLifecycle()
    queue.setLifecycle(lifecycle)
    let liveUser: string | null = 'linked-user-a'
    const agent = new AgentStateMachine(queue, lifecycle, {
      autoStart: false,
      channelCallerContextResolver: async msg =>
        liveUser ? { targetUserId: liveUser, conversationId: msg.channelId } : null,
    })
    agent.setConversationStore(storeHandle.store)
    agent.setApprovalConfig(
      {
        defaultPolicy: 'allow_all',
        tools: { shell_exec: true },
      } as never,
      undefined,
      false
    )

    let llmCalls = 0
    agent.setLLMProvider(
      {
        completeSingleTurn: vi.fn(),
        completeSingleTurnWithTools: vi.fn(async () => {
          llmCalls += 1
          if (llmCalls === 1) {
            return {
              content: null,
              tool_calls: [{ id: 'tc-br09', name: 'shell_exec', arguments: { command: 'echo 1' } }],
              usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
              finish_reason: FinishReason.ToolUse,
            }
          }
          return {
            content: `ok-${llmCalls}`,
            tool_calls: null,
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
            finish_reason: FinishReason.Stop,
          }
        }),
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

    mainRpcTestSeams.setAgent(agent)
    mainRpcTestSeams.setMessageQueue(queue)
    const rpcServer = await mainRpcTestSeams.startRPCServer()
    const addr = (rpcServer as unknown as { server: http.Server }).server.address()
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port')
    const baseUrl = `http://127.0.0.1:${addr.port}`

    const identity = slackIdentity('U_BR09', 'D_BR09')
    const edgeHeaders = {
      'content-type': 'application/json',
      'x-clerum-edge-caller': 'channel-reader',
      'x-clerum-edge-host-ref': config.hostName,
      'x-clerum-edge-channel-type': 'slack',
      'x-clerum-edge-channel-id': 'D_BR09',
      'x-clerum-edge-sender': 'U_BR09',
    }

    try {
      // 1) User A creates a suspended approval via agent directly.
      const pendingTaskResults = new ResultStore<PendingTaskEntry>(10 * 60 * 1000, e => e.storedAt)
      agent.setPendingTaskResults(pendingTaskResults)
      const hA = new IncomingMessageHandler(
        {
          content: 'Suspend for User A',
          channelType: 'slack',
          channelId: 'D_BR09',
          sender: 'U_BR09',
          timestamp: new Date().toISOString(),
          messageId: 'm-br09-a1',
          hostRef: config.hostName,
          admittedLinkedUserId: 'linked-user-a',
          providerIdentity: identity,
        },
        {
          messageQueue: queue,
          agent,
          pendingTaskResults,
          getModel: () => 'gpt-4o',
          sanitizeAttachments: a => a,
          sessionProcessor,
          taskLifecycle: lifecycle,
        }
      )
      const resA = await hA.execute()
      expect(resA.status).toBe('waiting_approval')
      expect(agent.getPendingApprovals()).toHaveLength(1)

      // 2) Liveness witness: same-user message via main.ts handleIncomingMessage does NOT purge User A's pending approval!
      vi.mocked(resolveProviderWorkflowCallerContext).mockResolvedValueOnce({
        callerContext: {
          targetUserId: 'linked-user-a',
          conversationId: 'D_BR09',
        } as never,
      })
      const sameUserRes = await fetch(`${baseUrl}/v1/runtime/messages?async=true`, {
        method: 'POST',
        headers: edgeHeaders,
        body: JSON.stringify({
          content: 'Same user follow-up',
          channelType: 'slack',
          channelId: 'D_BR09',
          sender: 'U_BR09',
          timestamp: new Date().toISOString(),
          messageId: 'm-br09-a2',
          hostRef: config.hostName,
          providerIdentity: identity,
        }),
      })
      expect(sameUserRes.status).toBe(200)
      expect(agent.getPendingApprovals()).toHaveLength(1)

      // 3) Transient broker 5xx -> HTTP 503 CHANNEL_IDENTITY_CHECK_UNAVAILABLE, preserves approval!
      vi.mocked(resolveProviderWorkflowCallerContext).mockRejectedValueOnce(
        new WorkflowBrokerRequestError(503, 'upstream_down', '503')
      )
      const err503 = await fetch(`${baseUrl}/v1/runtime/messages?async=true`, {
        method: 'POST',
        headers: edgeHeaders,
        body: JSON.stringify({
          content: 'Transient outage',
          channelType: 'slack',
          channelId: 'D_BR09',
          sender: 'U_BR09',
          timestamp: new Date().toISOString(),
          messageId: 'm-br09-503',
          hostRef: config.hostName,
          providerIdentity: identity,
        }),
      })
      expect(err503.status).toBe(503)
      expect(await err503.json()).toMatchObject({
        success: false,
        error: { code: 'CHANNEL_IDENTITY_CHECK_UNAVAILABLE', retryable: true },
      })
      expect(agent.getPendingApprovals()).toHaveLength(1)

      // 4) Relinked User B sends a message -> handleIncomingMessage reconciles & purges User A's pending approval!
      liveUser = 'linked-user-b'
      vi.mocked(resolveProviderWorkflowCallerContext).mockResolvedValueOnce({
        callerContext: {
          targetUserId: 'linked-user-b',
          conversationId: 'D_BR09',
        } as never,
      })
      const userBRes = await fetch(`${baseUrl}/v1/runtime/messages?async=true`, {
        method: 'POST',
        headers: edgeHeaders,
        body: JSON.stringify({
          content: 'User B hello',
          channelType: 'slack',
          channelId: 'D_BR09',
          sender: 'U_BR09',
          timestamp: new Date().toISOString(),
          messageId: 'm-br09-b1',
          hostRef: config.hostName,
          providerIdentity: identity,
        }),
      })
      expect(userBRes.status).toBe(200)
      expect(agent.getPendingApprovals()).toHaveLength(0)

      // 5) Unresolved identity -> HTTP 200 CHANNEL_IDENTITY_UNRESOLVED
      vi.mocked(resolveProviderWorkflowCallerContext).mockRejectedValueOnce(
        new WorkflowBrokerRequestError(404, 'medium_account_not_found', 'not linked')
      )
      const unresolved = await fetch(`${baseUrl}/v1/runtime/messages?async=true`, {
        method: 'POST',
        headers: edgeHeaders,
        body: JSON.stringify({
          content: 'Unlinked sender',
          channelType: 'slack',
          channelId: 'D_BR09',
          sender: 'U_BR09',
          timestamp: new Date().toISOString(),
          messageId: 'm-br09-unres',
          hostRef: config.hostName,
          providerIdentity: identity,
        }),
      })
      expect(unresolved.status).toBe(200)
      expect(await unresolved.json()).toMatchObject({
        success: false,
        error: { code: 'CHANNEL_IDENTITY_UNRESOLVED', retryable: false },
      })
    } finally {
      await rpcServer.stop()
      await agent.stop()
      await storeHandle.shutdown()
    }
  })

  it('T-BR11: identity abort during the prompt build skips promptCache.set', async () => {
    const liveUser = { current: 'linked-user-c' as string | null }
    const stack = makeStack({ dbPath, tmpDir, liveUserRef: liveUser })

    try {
      // The session of slackIdentity's CommunicationChannel (channels/slack-chan).
      const abortKey = 'U_BR11_ABORT:slack:D_BR11_ABORT|cc=channels/slack-chan:default'
      const setSpy = vi.spyOn(stack.promptCache, 'set')
      let enteredRead!: () => void
      const enteredReadPromise = new Promise<void>(resolve => {
        enteredRead = resolve
      })
      let releaseRead!: () => void
      const readGate = new Promise<void>(resolve => {
        releaseRead = resolve
      })
      // The workspace is keyed by sender (owner decision D1).
      const origForSource = stack.workspaceProvider.forSource.bind(stack.workspaceProvider)
      const wsAbort = origForSource({ sender: 'U_BR11_ABORT', channelType: 'slack' })
      const origReadIdentity = wsAbort.readIdentityFiles.bind(wsAbort)
      const readSpy = vi.spyOn(wsAbort, 'readIdentityFiles').mockImplementation(async () => {
        enteredRead()
        await readGate
        return origReadIdentity()
      })
      vi.spyOn(stack.workspaceProvider, 'forSource').mockImplementation(src =>
        src?.sender === 'U_BR11_ABORT' ? wsAbort : origForSource(src)
      )

      const abortTurn = stack.send({
        content: 'Turn C aborted mid prompt build',
        channelType: 'slack',
        channelId: 'D_BR11_ABORT',
        sender: 'U_BR11_ABORT',
        timestamp: new Date().toISOString(),
        messageId: 'm-br11-c1',
        hostRef: 'ns/host-iso',
        admittedLinkedUserId: 'linked-user-c',
        providerIdentity: slackIdentity('U_BR11_ABORT', 'D_BR11_ABORT'),
      })
      await enteredReadPromise

      const reconcile = stack.agent.reconcileChannelIdentity({
        medium: 'slack',
        workspaceOrTargetKey: 'T_WS_1',
        providerUserId: 'U_BR11_ABORT',
        channelScope: null,
        liveLinkedUserId: 'linked-user-d',
      })
      releaseRead()
      await reconcile
      await abortTurn.catch(() => undefined)

      expect(readSpy).toHaveBeenCalledTimes(1)
      expect(setSpy.mock.calls.filter(([k]) => k === abortKey)).toHaveLength(0)
      expect(stack.promptCache.has(abortKey)).toBe(false)
    } finally {
      await stack.shutdown()
    }
  })

  it('T-BR25: normalizeSessionChannelId strips mid-string ;messageid=...;extra=1 on Teams consistently with rootTeamsConversationId', () => {
    expect(normalizeSessionChannelId('teams', '19:abc@thread.tacv2;messageid=123;extra=1')).toBe(
      '19:abc@thread.tacv2'
    )
    expect(normalizeSessionChannelId('teams', '19:abc@thread.tacv2;messageid=123')).toBe(
      '19:abc@thread.tacv2'
    )
    expect(normalizeSessionChannelId('teams', '19:abc@thread.tacv2?messageid=123&foo=bar')).toBe(
      '19:abc@thread.tacv2'
    )
    // Liveness witness: non-Teams channel IDs are not stripped.
    expect(normalizeSessionChannelId('slack', 'C123;messageid=1;extra=2')).toBe(
      'C123;messageid=1;extra=2'
    )
    // An empty or blank id, and a Teams id that is only the suffix, map to 'default'.
    expect(normalizeSessionChannelId('teams', '')).toBe('default')
    expect(normalizeSessionChannelId('slack', '   ')).toBe('default')
    expect(normalizeSessionChannelId('teams', ';messageid=1')).toBe('default')
  })

  it('BR-T4: IncomingMessageHandler.duplicateSuppressedResponse blocks cross-user replay while allowing same-user replay', async () => {
    const lifecycle = new TaskLifecycle()
    const queue = new MessageQueue()
    queue.setLifecycle(lifecycle)
    const pendingTaskResults = new ResultStore<PendingTaskEntry>(10 * 60 * 1000, e => e.storedAt)

    const priorMsg: IncomingMessage = {
      content: 'Prior turn',
      channelType: 'slack',
      channelId: 'D_DUP',
      sender: 'U_DUP',
      timestamp: new Date().toISOString(),
      messageId: 'm-dup-guard',
      hostRef: 'ns/host-iso',
      admittedLinkedUserId: 'linked-user-a',
      providerIdentity: slackIdentity('U_DUP', 'D_DUP'),
    }
    const priorTask = queue.createTaskFromMessage(priorMsg, async () => undefined, 'normal')
    lifecycle.register(priorTask)
    lifecycle.transition(priorTask.id, 'processing', 'dispatched')
    lifecycle.transition(priorTask.id, 'completed', 'natural', {
      response: 'USERA-PRIOR-SECRET-REPLY',
    })

    // Force a duplicate_delivery collision in MessageQueue.admit (simulating any collision path).
    const admitStub = vi.spyOn(queue, 'admit').mockReturnValue({
      admitted: false,
      reason: 'duplicate_delivery',
      priorTaskId: priorTask.id,
      prior: lifecycle.get(priorTask.id)!,
    } as never)

    try {
      const dummyAgent = new AgentStateMachine(queue, lifecycle, { autoStart: false })
      // Cross-user User B attempt MUST be refused with approval_identity_mismatch and 0 response leak.
      const crossUserHandler = new IncomingMessageHandler(
        { ...priorMsg, admittedLinkedUserId: 'linked-user-b' },
        {
          messageQueue: queue,
          agent: dummyAgent,
          pendingTaskResults,
          getModel: () => 'gpt-4o',
          sanitizeAttachments: a => a,
          taskLifecycle: lifecycle,
        }
      )
      const crossRes = crossUserHandler.executeAsync()
      expect(crossRes.success).toBe(false)
      expect(crossRes.error?.code).toBe('approval_identity_mismatch')
      expect(crossRes.response).toBeUndefined()

      // Liveness witness: same-user User A replay succeeds and returns the prior response.
      const sameUserHandler = new IncomingMessageHandler(
        { ...priorMsg, admittedLinkedUserId: 'linked-user-a' },
        {
          messageQueue: queue,
          agent: dummyAgent,
          pendingTaskResults,
          getModel: () => 'gpt-4o',
          sanitizeAttachments: a => a,
          taskLifecycle: lifecycle,
        }
      )
      const sameRes = sameUserHandler.executeAsync()
      expect(sameRes.success).toBe(true)
      expect(sameRes.status).toBe('completed')
      expect(sameRes.response).toBe('USERA-PRIOR-SECRET-REPLY')
    } finally {
      admitStub.mockRestore()
    }
  })
})
