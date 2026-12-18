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
import { SqliteColdStartLoader } from '../core/conversation/persistence/sqliteColdStartLoader'
import type { WorkflowCallerContext } from '../core/tools/workflowShared'
import { type ChatMessage, FinishReason } from '../core/types'
import { TaskLifecycle } from '../lifecycle/taskLifecycle'
import { IncomingMessageHandler, type PendingTaskEntry } from '../messageHandler'
import { MessageQueue } from '../queue/messageQueue'
import type { Task } from '../queue/types'
import { ResultStore } from '../resultStore'
import type { IncomingMessage, ProviderIdentity } from '../server/types'
import { SessionProcessor } from '../session'
import {
  directoryUserKeyForIdentity,
  workspaceOrTargetKeyForIdentity,
} from '../workflow/channelIdentity'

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
  // The session of the turn's CommunicationChannel (channels/telegram-bot).
  const sessionKey = `${SENDER}:telegram:${CHAT}|cc=channels/telegram-bot:default`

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
        providerDirectoryUserId: null,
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

// ---------------------------------------------------------------------------
// S110-W: a reconcile ends waiting approvals in step 4 (X2). A waiting target
// is selected with the processing targets before the first await, leaves the
// decision maps at once, and is never given the bounded wait.
// ---------------------------------------------------------------------------

const W_GATED_TOOL = 'srv__w_gate'
const W_A = 'tg-w-700500'
const W_B = 'tg-w-700600'
const W_A1 = 'chat-w-a1'
const W_A2 = 'chat-w-a2'
const W_B1 = 'chat-w-b1'

function wIdentity(sender: string, chat: string): ProviderIdentity {
  return {
    medium: 'telegram',
    providerUserId: sender,
    providerChannelId: chat,
    providerTarget: {
      hostRef: 'ns/host-rec',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'telegram-bot',
    },
  }
}

function wMessage(
  sender: string,
  chat: string,
  content: string,
  messageId: string,
  linked: string
): IncomingMessage {
  return {
    content,
    channelType: 'telegram',
    channelId: chat,
    sender,
    timestamp: new Date().toISOString(),
    messageId,
    hostRef: 'ns/host-rec',
    admittedLinkedUserId: linked,
    providerIdentity: wIdentity(sender, chat),
  }
}

function wKey(sender: string, chat: string): string {
  // The session of the turn's CommunicationChannel (channels/telegram-bot).
  return `${sender}:telegram:${chat}|cc=channels/telegram-bot:default`
}

function wFilter(sender: string, liveLinkedUserId: string | null) {
  return {
    medium: 'telegram' as const,
    workspaceOrTargetKey: workspaceOrTargetKeyForIdentity(wIdentity(sender, W_A1)) ?? null,
    providerUserId: sender,
    providerDirectoryUserId: null,
    channelScope: null,
    liveLinkedUserId,
  }
}

// Teams: one person (directory id T_DIR_D) reaches the Host through two bots of
// one tenant, each with its own CommunicationChannel and its own bot-scoped
// `29:` id. Shaped like the identity channel-reader emits for a Teams message.
const T_TENANT = 'teams-tenant-fixture-1'
// The default `aadObjectId` of workflow-approval-request-reader/test/fixtures/teamsActivity.ts.
const T_DIR_D = 'A1B2C3D4-e5f6-4a7b-8C9D-0e1f2a3b4c5d'
const T_DIR_E = '00000000-0000-4000-8000-0000000000e1'
const T_A_USER = '29:bot-a-user'
const T_B_USER = '29:bot-b-user'
const T_X_USER = '29:other'
type TeamsBot = 'teams-a' | 'teams-b'

function tIdentity(
  bot: TeamsBot,
  user29: string,
  chat: string,
  dir: string | null
): ProviderIdentity {
  return {
    medium: 'teams',
    providerUserId: user29,
    providerWorkspaceId: T_TENANT,
    ...(dir === null ? {} : { providerDirectoryUserId: dir }),
    providerChannelId: chat,
    providerChannelType: 'personal',
    providerTarget: {
      hostRef: 'ns/host-rec',
      communicationChannelNamespace: 'channels',
      communicationChannelName: bot,
    },
  }
}

function tMessage(
  bot: TeamsBot,
  user29: string,
  chat: string,
  dir: string | null,
  content: string,
  messageId: string,
  linked: string
): IncomingMessage {
  return {
    content,
    channelType: 'teams',
    channelId: chat,
    sender: user29,
    timestamp: new Date().toISOString(),
    messageId,
    hostRef: 'ns/host-rec',
    admittedLinkedUserId: linked,
    providerIdentity: tIdentity(bot, user29, chat, dir),
  }
}

function tKey(bot: TeamsBot, user29: string, chat: string): string {
  return `${user29}:teams:${chat}|cc=channels/${bot}:default`
}

/** The filter main.ts builds from a live identity on a revoke (`liveLinkedUserId: null`). */
function tRevokeFilter(identity: ProviderIdentity) {
  return {
    medium: 'teams' as const,
    workspaceOrTargetKey: workspaceOrTargetKeyForIdentity(identity) ?? null,
    providerUserId: identity.providerUserId,
    providerDirectoryUserId: directoryUserKeyForIdentity(identity),
    channelScope: null,
    liveLinkedUserId: null,
  }
}

interface Gate {
  entered: Promise<void>
  release: () => void
}

function makeGate(): Gate & { enter: () => void; wait: Promise<void> } {
  let enter!: () => void
  const entered = new Promise<void>(resolve => {
    enter = resolve
  })
  let release!: () => void
  const wait = new Promise<void>(resolve => {
    release = resolve
  })
  return { entered, enter, release, wait }
}

/**
 * The LLM answers by the marker in the turn's message: `SUSPEND` calls the
 * gated tool, `HOLD` waits on the test's gate, anything else replies. A call
 * that follows a tool result (a resumed turn) always replies.
 */
function buildApprovalPod(
  dbPath: string,
  live: Map<string, string | null>,
  opts: { approvalTimeout?: number } = {}
) {
  const storeHandle = makeSqliteStore({ dbPath })
  const queue = new MessageQueue()
  const lifecycle = new TaskLifecycle()
  queue.setLifecycle(lifecycle)
  const pendingTaskResults = new ResultStore<PendingTaskEntry>(10 * 60 * 1000, e => e.storedAt)
  const agent = new AgentStateMachine(queue, lifecycle, {
    autoStart: false,
    approvalTimeout: opts.approvalTimeout ?? 0,
    channelCallerContextResolver: async (msg: IncomingMessage) => {
      const linked = live.get(msg.sender) ?? null
      return linked ? { targetUserId: linked, conversationId: msg.channelId } : null
    },
  })
  agent.setConversationStore(storeHandle.store)
  agent.setPendingTaskResults(pendingTaskResults)
  agent.setApprovalConfig(
    { defaultPolicy: 'allow_all', tools: { [W_GATED_TOOL]: true } } as never,
    undefined,
    false
  )
  const holds = new Map<string, ReturnType<typeof makeGate>>()
  const llm = vi.fn(async (messages: ChatMessage[]) => {
    const last = messages[messages.length - 1]
    const reply = (content: string) => ({
      content,
      tool_calls: null,
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      finish_reason: FinishReason.Stop,
    })
    if (last?.role === 'tool') return reply('resumed reply')
    const text = typeof last?.content === 'string' ? last.content : ''
    if (text.includes('SUSPEND')) {
      return {
        content: null,
        tool_calls: [{ id: `tc-${text.replace(/\W/g, '')}`, name: W_GATED_TOOL, arguments: {} }],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        finish_reason: FinishReason.ToolUse,
      }
    }
    const hold = [...holds.entries()].find(([marker]) => text.includes(marker))?.[1]
    if (hold) {
      hold.enter()
      await hold.wait
    }
    return reply('pod reply')
  })
  agent.setLLMProvider(
    {
      completeSingleTurn: vi.fn(),
      completeSingleTurnWithTools: llm,
      getProviderType: () => 'openai' as const,
    } as never,
    'gpt-4o'
  )
  agent.setMcpManager({
    getAllTools: () => [
      {
        name: W_GATED_TOOL,
        description: 'S110-W approval-gated tool',
        inputSchema: { type: 'object', properties: {} },
        serverName: 'srv',
      },
    ],
    callTool: vi.fn(async () => ({ content: [{ type: 'text', text: 'w-gate-ok' }] })),
  } as never)
  const sessionProcessor = new SessionProcessor({
    maxConcurrent: 4,
    lifecycle,
    executor: task => agent.executeTask(task),
  })
  agent.setSessionProcessor(sessionProcessor)
  agent.setColdStartLoader(new SqliteColdStartLoader(storeHandle.store))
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
  /** A HOLD turn: resolves once its LLM call is held. */
  const hold = (marker: string) => {
    const gate = makeGate()
    holds.set(marker, gate)
    return gate
  }
  const store = agent.getConversationManager().getStore()
  const executors = () =>
    (agent as unknown as { activeExecutors: Map<string, TaskExecutor> }).activeExecutors
  /** Waits until the suspended run of `key` has returned to the SessionProcessor. */
  const waitSuspended = async (key: string) => {
    await vi.waitFor(() =>
      expect(
        (sessionProcessor as unknown as { suspendedSessions: Set<string> }).suspendedSessions.has(
          key
        )
      ).toBe(true)
    )
  }
  const rows = async (key: string) => {
    await storeHandle.persistQueue.drainSessionKey(key)
    return storeHandle.worker.db
      .prepare('SELECT id, state, end_reason FROM sessions WHERE session_key = ? ORDER BY rowid')
      .all(key) as Array<{ id: string; state: string; end_reason: string | null }>
  }
  /** Abrupt end: the waiting approval stays persisted for the next boot. */
  const crash = async () => {
    const approvalMap = (agent as unknown as { approvalMap: Map<string, { timerId?: unknown }> })
      .approvalMap
    for (const entry of approvalMap.values()) {
      if (entry.timerId) clearTimeout(entry.timerId as ReturnType<typeof setTimeout>)
    }
    approvalMap.clear()
    await storeHandle.shutdown()
  }
  return {
    storeHandle,
    agent,
    lifecycle,
    pendingTaskResults,
    sessionProcessor,
    store,
    llm,
    send,
    hold,
    executors,
    waitSuspended,
    rows,
    crash,
    shutdown: async () => {
      await agent.stop()
      await storeHandle.shutdown()
    },
  }
}

type ApprovalPod = ReturnType<typeof buildApprovalPod>

/** Holds the first `endObsoleteApprovalSession` call; later calls run through. */
function holdFirstEndOp(pod: ApprovalPod) {
  const gate = makeGate()
  const original = pod.store.endObsoleteApprovalSession!.bind(pod.store)
  const spy = vi.spyOn(pod.store, 'endObsoleteApprovalSession')
  spy.mockImplementationOnce(async (...args) => {
    gate.enter()
    await gate.wait
    return original(...args)
  })
  return { gate, spy }
}

function executorTaskIds(spy: { mock: { contexts: unknown[] } }): string[] {
  return spy.mock.contexts.map(ctx => (ctx as TaskExecutor).sourceTask.id)
}

describe('S110-W: a reconcile ends waiting approvals in step 4', () => {
  let tmpDir: string
  let dbPath: string
  const origEnableApproval = config.enableApproval

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clerum-reconcile-waiting-'))
    dbPath = path.join(tmpDir, 'state.db')
    config.enableApproval = true
  })

  afterEach(async () => {
    config.enableApproval = origEnableApproval
    vi.restoreAllMocks()
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it.each<['warm' | 'cold']>([['warm'], ['cold']])(
    "S110-W1 a reconcile ends a waiting approval's session without waiting (%s)",
    async mode => {
      const live = new Map<string, string | null>([[W_A, 'linked-a']])
      const keyW = wKey(W_A, W_A1)
      let pod = buildApprovalPod(dbPath, live)
      const suspended = await pod.send(wMessage(W_A, W_A1, 'SUSPEND w1', 'm-w1-1', 'linked-a'))
      expect(suspended.status).toBe('waiting_approval')
      const requestId = suspended.approval!.requestId
      await pod.waitSuspended(keyW)
      if (mode === 'cold') {
        await pod.crash()
        // The persisted row carries both identity fields the reconcile matches on.
        const raw = new Database(dbPath, { readonly: true })
        try {
          const row = raw
            .prepare('SELECT source_message FROM pending_approvals WHERE request_id = ?')
            .get(requestId) as { source_message: string }
          const source = JSON.parse(row.source_message) as Record<string, unknown>
          expect(source.linkedUserId).toBe('linked-a')
          expect(source.providerIdentity).toMatchObject({
            medium: 'telegram',
            providerUserId: W_A,
            providerChannelId: W_A1,
          })
        } finally {
          raw.close()
        }
        pod = buildApprovalPod(dbPath, live)
        await pod.agent.bootstrap()
      }
      try {
        expect(pod.agent.getPendingApprovals().map(p => p.requestId)).toEqual([requestId])
        const [waitingRow] = (await pod.rows(keyW)).filter(r => r.state !== 'ended')
        expect(waitingRow).toBeDefined()

        // A turn admitted under the new link queues behind the suspended key.
        // A cold boot rehydrates the approval without suspending its key (as on
        // dev), so only the warm mode queues a turn.
        live.set(W_A, 'linked-b')
        const queued =
          mode === 'warm'
            ? pod.send(wMessage(W_A, W_A1, 'after relink', 'm-w1-2', 'linked-b'))
            : null
        if (queued) {
          await vi.waitFor(() =>
            expect(
              (
                pod.sessionProcessor as unknown as { sessionQueues: Map<string, unknown[]> }
              ).sessionQueues.get(keyW)
            ).toHaveLength(1)
          )
        }

        const endOp = vi.spyOn(pod.store, 'endObsoleteApprovalSession')
        const boundedWait = vi.spyOn(TaskExecutor.prototype, 'waitForCompletion')
        await pod.agent.reconcileChannelIdentity(wFilter(W_A, 'linked-b'))

        // Liveness witness: the end op ran once, for the waiting session's id.
        expect(endOp.mock.calls).toEqual([
          [{ sessionKey: keyW, sessionId: waitingRow!.id, endReason: 'identity_changed' }],
        ])
        // No bounded wait for a waiting target.
        expect(boundedWait).not.toHaveBeenCalled()
        boundedWait.mockRestore()
        expect(pod.agent.getPendingApprovals()).toEqual([])
        expect(await pod.agent.handleApproval(W_A, requestId, false, 'telegram', W_A1)).toEqual({
          success: false,
          error: `No pending approval for request ${requestId}`,
          code: 'approval_not_pending',
        })
        // The key is released: the queued turn runs.
        if (queued) expect(await queued).toMatchObject({ success: true })
        const rows = await pod.rows(keyW)
        expect(rows[0]).toEqual({
          id: waitingRow!.id,
          state: 'ended',
          end_reason: 'identity_changed',
        })
        expect(rows.slice(1).map(r => r.state)).toEqual(mode === 'warm' ? ['idle'] : [])
      } finally {
        await pod.shutdown()
      }
    }
  )

  it('S110-W2 a decision on a waiting target while the reconcile awaits a processing target misses the lookup', async () => {
    const live = new Map<string, string | null>([
      [W_A, 'linked-a'],
      [W_B, 'linked-b'],
    ])
    const pod = buildApprovalPod(dbPath, live)
    try {
      const holdP = pod.hold('HOLD-P')
      const turnP = pod.send(wMessage(W_A, W_A2, 'HOLD-P turn', 'm-w2-p', 'linked-a'))
      await holdP.entered
      const w = await pod.send(wMessage(W_A, W_A1, 'SUSPEND w2', 'm-w2-w', 'linked-a'))
      const z = await pod.send(wMessage(W_B, W_B1, 'SUSPEND z2', 'm-w2-z', 'linked-b'))
      expect(w.status).toBe('waiting_approval')
      expect(z.status).toBe('waiting_approval')
      await pod.waitSuspended(wKey(W_A, W_A1))
      await pod.waitSuspended(wKey(W_B, W_B1))
      const wTaskId = w.approval!.taskId
      const zTaskId = z.approval!.taskId

      const { gate } = holdFirstEndOp(pod)
      const resume = vi.spyOn(TaskExecutor.prototype, 'resumeAfterApproval')
      live.set(W_A, null)
      const reconcile = pod.agent.reconcileChannelIdentity(wFilter(W_A, null))
      holdP.release()
      // The reconcile is held in P's end op, its first target.
      await gate.entered
      // The pre-pass already retired W: an approval nobody can decide is not
      // listed as pending while the reconcile is still running. Z is (witness).
      const pendingInWindow = pod.agent.getPendingApprovals().map(p => p.requestId)
      expect(pendingInWindow).not.toContain(w.approval!.requestId)
      expect(pendingInWindow).toContain(z.approval!.requestId)

      const decisionW = await pod.agent.handleApproval(
        W_A,
        w.approval!.requestId,
        false,
        'telegram',
        W_A1
      )
      const decisionZ = await pod.agent.handleApproval(
        W_B,
        z.approval!.requestId,
        false,
        'telegram',
        W_B1
      )
      gate.release()
      await reconcile
      await turnP

      expect(decisionW).toEqual({
        success: false,
        error: `No pending approval for request ${w.approval!.requestId}`,
        code: 'approval_not_pending',
      })
      // Liveness witness: Z, outside the filter, is approved and resumed in the same window.
      expect(decisionZ).toEqual({ success: true })
      expect(executorTaskIds(resume)).toEqual([zTaskId])
      expect(executorTaskIds(resume)).not.toContain(wTaskId)
    } finally {
      await pod.shutdown()
    }
  })

  it("S110-W3 a waiting target's approval timeout during the reconcile writes no denial", async () => {
    const live = new Map<string, string | null>([
      [W_A, 'linked-a'],
      [W_B, 'linked-b'],
    ])
    const pod = buildApprovalPod(dbPath, live, { approvalTimeout: 300 })
    try {
      const holdP = pod.hold('HOLD-P')
      const turnP = pod.send(wMessage(W_A, W_A2, 'HOLD-P turn', 'm-w3-p', 'linked-a'))
      await holdP.entered
      const w = await pod.send(wMessage(W_A, W_A1, 'SUSPEND w3', 'm-w3-w', 'linked-a'))
      const z = await pod.send(wMessage(W_B, W_B1, 'SUSPEND z3', 'm-w3-z', 'linked-b'))
      expect(w.status).toBe('waiting_approval')
      expect(z.status).toBe('waiting_approval')
      const wTaskId = w.approval!.taskId
      const zTaskId = z.approval!.taskId

      const { gate } = holdFirstEndOp(pod)
      const deny = vi.spyOn(TaskExecutor.prototype, 'deny')
      live.set(W_A, null)
      const reconcile = pod.agent.reconcileChannelIdentity(wFilter(W_A, null))
      holdP.release()
      await gate.entered
      // Liveness witness: Z's timeout (registered after W's) denies Z inside the window.
      await vi.waitFor(() => expect(executorTaskIds(deny)).toContain(zTaskId), {
        timeout: 3_000,
      })
      gate.release()
      await reconcile
      await turnP

      expect(executorTaskIds(deny)).toEqual([zTaskId])
      expect(executorTaskIds(deny)).not.toContain(wTaskId)
      const [rowW] = await pod.rows(wKey(W_A, W_A1))
      expect(rowW).toMatchObject({ state: 'ended', end_reason: 'identity_revoked' })
    } finally {
      await pod.shutdown()
    }
  })

  it('S110-W4 overlapping reconciles end a waiting approval once', async () => {
    const live = new Map<string, string | null>([[W_A, 'linked-a']])
    const pod = buildApprovalPod(dbPath, live)
    try {
      const holdP = pod.hold('HOLD-P')
      const turnP = pod.send(wMessage(W_A, W_A2, 'HOLD-P turn', 'm-w4-p', 'linked-a'))
      await holdP.entered
      const w = await pod.send(wMessage(W_A, W_A1, 'SUSPEND w4', 'm-w4-w', 'linked-a'))
      expect(w.status).toBe('waiting_approval')
      const keyW = wKey(W_A, W_A1)
      const keyP = wKey(W_A, W_A2)
      await pod.waitSuspended(keyW)
      const [rowW] = (await pod.rows(keyW)).filter(r => r.state !== 'ended')
      const [rowP] = (await pod.rows(keyP)).filter(r => r.state !== 'ended')

      const { gate, spy: endOp } = holdFirstEndOp(pod)
      const release = vi.spyOn(pod.sessionProcessor, 'releaseSuspendedSession')
      live.set(W_A, null)
      const first = pod.agent.reconcileChannelIdentity(wFilter(W_A, null))
      holdP.release()
      await gate.entered
      // The second reconcile starts while the first is held in P's end op.
      const second = pod.agent.reconcileChannelIdentity(wFilter(W_A, null))
      gate.release()
      await Promise.all([first, second])
      await turnP

      const endedIds = endOp.mock.calls.map(([arg]) => arg.sessionId)
      expect(endedIds.filter(id => id === rowW!.id)).toHaveLength(1)
      expect(release.mock.calls.filter(([key]) => key === keyW)).toHaveLength(1)
      // Liveness witness: the same run ended the processing target P too.
      expect(endedIds).toContain(rowP!.id)
      expect((await pod.rows(keyW))[0]).toMatchObject({ state: 'ended' })
    } finally {
      await pod.shutdown()
    }
  })

  it('S110-W5 a pre-020 identity-less approval is rehydrated and kept as on dev', async () => {
    const live = new Map<string, string | null>([[W_A, 'linked-a']])
    let pod = buildApprovalPod(dbPath, live)
    const legacy = await pod.send(wMessage(W_A, W_A1, 'SUSPEND w5l', 'm-w5-l', 'linked-a'))
    const current = await pod.send(wMessage(W_A, W_A2, 'SUSPEND w5c', 'm-w5-c', 'linked-a'))
    expect(legacy.status).toBe('waiting_approval')
    expect(current.status).toBe('waiting_approval')
    const legacyId = legacy.approval!.requestId
    const currentId = current.approval!.requestId
    const keyL = wKey(W_A, W_A1)
    const keyC = wKey(W_A, W_A2)
    await pod.waitSuspended(keyL)
    await pod.waitSuspended(keyC)
    await pod.crash()

    // The legacy row takes the shape written before migration 020: a source
    // message with neither identity field.
    const raw = new Database(dbPath)
    try {
      const row = raw
        .prepare('SELECT source_message FROM pending_approvals WHERE request_id = ?')
        .get(legacyId) as { source_message: string }
      const source = JSON.parse(row.source_message) as Record<string, unknown>
      expect(source.linkedUserId).toBe('linked-a')
      expect(source.providerIdentity).toMatchObject({ providerUserId: W_A })
      delete source.linkedUserId
      delete source.providerIdentity
      raw
        .prepare('UPDATE pending_approvals SET source_message = ? WHERE request_id = ?')
        .run(JSON.stringify(source), legacyId)
    } finally {
      raw.close()
    }

    pod = buildApprovalPod(dbPath, live)
    try {
      await pod.agent.bootstrap()
      // Boot rehydrates both approvals; the pre-020 one is not discarded.
      expect(
        pod.agent
          .getPendingApprovals()
          .map(p => p.requestId)
          .sort()
      ).toEqual([legacyId, currentId].sort())
      const [rowL] = (await pod.rows(keyL)).filter(r => r.state !== 'ended')
      const [rowC] = (await pod.rows(keyC)).filter(r => r.state !== 'ended')
      expect(rowL).toBeDefined()
      expect(rowC).toBeDefined()

      const endOp = vi.spyOn(pod.store, 'endObsoleteApprovalSession')
      live.set(W_A, null)
      await pod.agent.reconcileChannelIdentity(wFilter(W_A, null))
      // Liveness witness: the same reconcile ended the post-020 approval of the sender.
      expect(endOp.mock.calls.map(([arg]) => arg.sessionId)).toEqual([rowC!.id])
      expect((await pod.rows(keyC))[0]).toMatchObject({
        id: rowC!.id,
        state: 'ended',
        end_reason: 'identity_revoked',
      })
      // No reconcile filter matches the pre-020 approval: it stays pending.
      expect(pod.agent.getPendingApprovals().map(p => p.requestId)).toEqual([legacyId])
      expect(await pod.rows(keyL)).toEqual([rowL])

      // An approve resumes it on the same session.
      const llmCallsBefore = pod.llm.mock.calls.length
      expect(await pod.agent.handleApproval(W_A, legacyId, false, 'telegram', W_A1)).toMatchObject({
        success: true,
      })
      await vi.waitFor(async () =>
        expect(await pod.rows(keyL)).toEqual([{ ...rowL!, state: 'idle' }])
      )
      expect(pod.llm.mock.calls.length).toBeGreaterThan(llmCallsBefore)
      expect(pod.agent.getPendingApprovals()).toEqual([])
    } finally {
      await pod.shutdown()
    }
  })

  it('S110-W6 a denial in flight is not taken by the reconcile', async () => {
    const live = new Map<string, string | null>([[W_A, 'linked-a']])
    const pod = buildApprovalPod(dbPath, live)
    try {
      const w = await pod.send(wMessage(W_A, W_A1, 'SUSPEND w6', 'm-w6-w', 'linked-a'))
      const v = await pod.send(wMessage(W_A, W_A2, 'SUSPEND v6', 'm-w6-v', 'linked-a'))
      expect(w.status).toBe('waiting_approval')
      expect(v.status).toBe('waiting_approval')
      const keyW = wKey(W_A, W_A1)
      const keyV = wKey(W_A, W_A2)
      await pod.waitSuspended(keyW)
      await pod.waitSuspended(keyV)
      const [rowW] = (await pod.rows(keyW)).filter(r => r.state !== 'ended')
      const [rowV] = (await pod.rows(keyV)).filter(r => r.state !== 'ended')

      // Count W's deliveries on the task object its executor answers through.
      const executorW = pod.executors().get(w.approval!.taskId)!
      const deliveries: string[] = []
      const deliver = executorW.sourceTask.responseCallback!
      executorW.sourceTask.responseCallback = async payload => {
        deliveries.push(payload.response ?? '')
        return deliver(payload)
      }

      // Hold W's denial write.
      const gate = makeGate()
      const persistResolved = pod.store.persistApprovalResolved.bind(pod.store)
      vi.spyOn(pod.store, 'persistApprovalResolved').mockImplementation(async (...args) => {
        if (args[2] === 'deny') {
          gate.enter()
          await gate.wait
        }
        return persistResolved(...args)
      })
      const endOp = vi.spyOn(pod.store, 'endObsoleteApprovalSession')
      const release = vi.spyOn(pod.sessionProcessor, 'releaseSuspendedSession')

      const denial = pod.agent.handleDenial(W_A, w.approval!.requestId, 'telegram', W_A1)
      await gate.entered
      live.set(W_A, null)
      await pod.agent.reconcileChannelIdentity(wFilter(W_A, null))
      // The reconcile leaves W's key to the denial. (The denial releases it
      // from both `onComplete` and `handleDenial`, as on dev; a release of a
      // key that is no longer suspended changes nothing.)
      expect(release.mock.calls.filter(([key]) => key === keyW)).toHaveLength(0)
      gate.release()
      expect(await denial).toEqual({ success: true })

      expect(deliveries.filter(text => text.includes('was denied by the user'))).toHaveLength(1)
      expect(endOp.mock.calls.map(([arg]) => arg.sessionId)).not.toContain(rowW!.id)
      expect((await pod.rows(keyW))[0]).toMatchObject({ id: rowW!.id, state: 'idle' })
      expect(release.mock.calls.filter(([key]) => key === keyW).length).toBeGreaterThan(0)
      // Liveness witness: the same reconcile ended V, still decidable.
      expect(endOp.mock.calls.map(([arg]) => arg.sessionId)).toEqual([rowV!.id])
      expect((await pod.rows(keyV))[0]).toMatchObject({
        id: rowV!.id,
        state: 'ended',
        end_reason: 'identity_revoked',
      })
    } finally {
      await pod.shutdown()
    }
  })

  it("S110-W7 a Teams revoke from one bot ends the same person's waiting approval on another bot", async () => {
    const live = new Map<string, string | null>([
      [T_A_USER, 'linked-a'],
      [T_X_USER, 'linked-x'],
    ])
    // The revoke filter is built from the same person's message through bot B.
    const botB = tIdentity('teams-b', T_B_USER, 'a:w7-b1', T_DIR_D)
    let pod = buildApprovalPod(dbPath, live)
    let shut = false
    try {
      // Step 1: D's waiting approval and queued turn on bot A, and an unrelated
      // person's (E) waiting approval on bot A.
      const keyD = tKey('teams-a', T_A_USER, 'a:w7-d1')
      const keyE = tKey('teams-a', T_X_USER, 'a:w7-e1')
      const d = await pod.send(
        tMessage('teams-a', T_A_USER, 'a:w7-d1', T_DIR_D, 'SUSPEND w7d', 'm-w7-d', 'linked-a')
      )
      const e = await pod.send(
        tMessage('teams-a', T_X_USER, 'a:w7-e1', T_DIR_E, 'SUSPEND w7e', 'm-w7-e', 'linked-x')
      )
      expect(d.status).toBe('waiting_approval')
      expect(e.status).toBe('waiting_approval')
      const eId = e.approval!.requestId
      await pod.waitSuspended(keyD)
      await pod.waitSuspended(keyE)
      const queued = pod.send(
        tMessage('teams-a', T_A_USER, 'a:w7-d1', T_DIR_D, 'w7 queued', 'm-w7-q', 'linked-a')
      )
      await vi.waitFor(() =>
        expect(
          (
            pod.sessionProcessor as unknown as { sessionQueues: Map<string, unknown[]> }
          ).sessionQueues.get(keyD)
        ).toHaveLength(1)
      )
      const [rowD] = (await pod.rows(keyD)).filter(r => r.state !== 'ended')
      const [rowE] = (await pod.rows(keyE)).filter(r => r.state !== 'ended')
      expect(rowD).toBeDefined()
      expect(rowE).toBeDefined()

      const endOp = vi.spyOn(pod.store, 'endObsoleteApprovalSession')
      const purgeQueued = vi.spyOn(pod.sessionProcessor, 'purgeMatchingTasks')
      await pod.agent.reconcileChannelIdentity(tRevokeFilter(botB))

      // Step 1 itself takes D's queued turn out of the session queue. The lifecycle
      // purge also cancels its pending record, so the cancelled result below does
      // not show which step matched it.
      expect(purgeQueued).toHaveBeenCalledTimes(1)
      expect(
        (purgeQueued.mock.results[0]!.value as Task[]).map(t => t.sourceMessage?.messageId)
      ).toEqual(['m-w7-q'])
      purgeQueued.mockRestore()
      // D's waiting approval ends with its session; E's stays (the reconcile ran and selected).
      expect(endOp.mock.calls.map(([arg]) => arg.sessionId)).toEqual([rowD!.id])
      expect((await pod.rows(keyD))[0]).toMatchObject({
        id: rowD!.id,
        state: 'ended',
        end_reason: 'identity_revoked',
      })
      expect(pod.agent.getPendingApprovals().map(p => p.requestId)).toEqual([eId])
      expect(await pod.rows(keyE)).toEqual([rowE])
      // D's queued turn is purged, not run on the released key.
      expect(await queued).toMatchObject({ success: false, error: { code: 'TASK_CANCELLED' } })
      endOp.mockRestore()

      // Step 2: D's terminal lifecycle record and D's pending results through bot A.
      // The second pending result outlives its lifecycle record, as it does once
      // the terminal record TTL (5 min) has evicted it and the result TTL has not.
      const pendingIdFor = (chat: string) => {
        const found = pod.pendingTaskResults
          .entries()
          .find(([, entry]) => entry.source.channelId === chat)
        expect(found).toBeDefined()
        return found![0]
      }
      for (const [user, chat, dir, linked] of [
        [T_A_USER, 'a:w7-d2', T_DIR_D, 'linked-a'],
        [T_A_USER, 'a:w7-d3', T_DIR_D, 'linked-a'],
        [T_X_USER, 'a:w7-e2', T_DIR_E, 'linked-x'],
      ] as const) {
        expect(
          await pod.send(
            tMessage('teams-a', user, chat, dir, `w7 done ${chat}`, `m-${chat}`, linked)
          )
        ).toMatchObject({ success: true })
      }
      const doneD = pendingIdFor('a:w7-d2')
      const resultOnlyD = pendingIdFor('a:w7-d3')
      const doneE = pendingIdFor('a:w7-e2')
      // The response resolves before the executor's terminal transition lands.
      await vi.waitFor(() => {
        for (const id of [doneD, resultOnlyD, doneE]) {
          expect(pod.lifecycle.getStatus(id)).toBe('completed')
        }
      })
      expect(pod.lifecycle.purgeRecord(resultOnlyD)).toBe(true)

      await pod.agent.reconcileChannelIdentity(tRevokeFilter(botB))

      expect(pod.lifecycle.get(doneD)).toBeNull()
      expect(pod.pendingTaskResults.get(doneD)).toBeUndefined()
      expect(pod.pendingTaskResults.get(resultOnlyD)).toBeUndefined()
      // Witness: E's records are kept.
      expect(pod.lifecycle.getStatus(doneE)).toBe('completed')
      expect(pod.pendingTaskResults.get(doneE)).toBeDefined()

      // Step 3: a D approval persisted without a directory id (the base-image
      // shape) keeps the bot-scoped match after a restart.
      const keyL = tKey('teams-a', T_A_USER, 'a:w7-d4')
      const keyC = tKey('teams-a', T_A_USER, 'a:w7-d5')
      const legacy = await pod.send(
        tMessage('teams-a', T_A_USER, 'a:w7-d4', T_DIR_D, 'SUSPEND w7l', 'm-w7-l', 'linked-a')
      )
      const current = await pod.send(
        tMessage('teams-a', T_A_USER, 'a:w7-d5', T_DIR_D, 'SUSPEND w7c', 'm-w7-c', 'linked-a')
      )
      expect(legacy.status).toBe('waiting_approval')
      expect(current.status).toBe('waiting_approval')
      const legacyId = legacy.approval!.requestId
      await pod.waitSuspended(keyL)
      await pod.waitSuspended(keyC)
      await pod.crash()
      shut = true

      const raw = new Database(dbPath)
      try {
        const row = raw
          .prepare('SELECT source_message FROM pending_approvals WHERE request_id = ?')
          .get(legacyId) as { source_message: string }
        const source = JSON.parse(row.source_message) as {
          providerIdentity: Record<string, unknown>
        }
        expect(source.providerIdentity).toMatchObject({
          medium: 'teams',
          providerUserId: T_A_USER,
          providerDirectoryUserId: T_DIR_D,
        })
        delete source.providerIdentity.providerDirectoryUserId
        raw
          .prepare('UPDATE pending_approvals SET source_message = ? WHERE request_id = ?')
          .run(JSON.stringify(source), legacyId)
      } finally {
        raw.close()
      }

      pod = buildApprovalPod(dbPath, live)
      shut = false
      await pod.agent.bootstrap()
      const [rowL] = (await pod.rows(keyL)).filter(r => r.state !== 'ended')
      const [rowC] = (await pod.rows(keyC)).filter(r => r.state !== 'ended')
      expect(rowL).toBeDefined()
      expect(rowC).toBeDefined()

      const coldEndOp = vi.spyOn(pod.store, 'endObsoleteApprovalSession')
      await pod.agent.reconcileChannelIdentity(tRevokeFilter(botB))
      // Witness: the bot-B revoke ends D's approval that carries the directory id.
      expect(coldEndOp.mock.calls.map(([arg]) => arg.sessionId)).toEqual([rowC!.id])
      expect(
        pod.agent
          .getPendingApprovals()
          .map(p => p.requestId)
          .sort()
      ).toEqual([legacyId, eId].sort())
      expect(await pod.rows(keyL)).toEqual([rowL])

      // A bot-A revoke without a directory id (an activity without `aadObjectId`) ends it.
      await pod.agent.reconcileChannelIdentity(
        tRevokeFilter(tIdentity('teams-a', T_A_USER, 'a:w7-d6', null))
      )
      expect(coldEndOp.mock.calls.map(([arg]) => arg.sessionId)).toEqual([rowC!.id, rowL!.id])
      expect((await pod.rows(keyL))[0]).toMatchObject({
        id: rowL!.id,
        state: 'ended',
        end_reason: 'identity_revoked',
      })
      expect(pod.agent.getPendingApprovals().map(p => p.requestId)).toEqual([eId])

      // E's own revoke ends E's rehydrated approval, so no waiting executor
      // holds the shutdown grace period.
      await pod.agent.reconcileChannelIdentity(
        tRevokeFilter(tIdentity('teams-a', T_X_USER, 'a:w7-e1', T_DIR_E))
      )
      expect(pod.agent.getPendingApprovals()).toEqual([])
    } finally {
      if (!shut) await pod.shutdown()
    }
  })
})
