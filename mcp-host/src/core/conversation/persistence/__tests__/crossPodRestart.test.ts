/**
 * Cross-pod-restart resume — the P.3 invariant #3 golden, now backed by
 * a real SQLite file. After a "Pod A" persists a pending_approval and the
 * worker terminates, "Pod B" rehydrates the store and finds the same
 * approval — the user retry no longer races a phantom in-memory state.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { type AuthorityBindingV2, hashActionTarget } from '@clerum/action-context-contracts'
import { sourceMessageForResume } from '../../../../agent/sourceMessageForResume'
import { AgentStateMachine } from '../../../../agent/stateMachine'
import { TaskLifecycle } from '../../../../lifecycle/taskLifecycle'
import { logger } from '../../../../logger'
import { MessageQueue } from '../../../../queue/messageQueue'
import type { IncomingMessage } from '../../../../server'
import { ConversationState, type TraceContextV1 } from '../../../types'
import { ConversationManager } from '../../conversation'
import { SqliteColdStartLoader } from '../sqliteColdStartLoader'
import { makeSqliteStore } from './testHelpers'

describe('Cross-pod-restart resume — P.3 invariant #3', () => {
  let dbPath: string

  beforeEach(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clerum-t21-'))
    dbPath = path.join(dir, 'state.db')
  })

  afterEach(() => {
    try {
      fs.rmSync(path.dirname(dbPath), { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
  })

  it('round-trips exact trace context and the active task id across approval rehydration', async () => {
    // Pod A — write a session with a pending_approval.
    const podA = makeSqliteStore({ dbPath, cacheSize: 4 })
    const managerA = new ConversationManager(podA.store)
    const userId = '11111111-1111-4111-8111-111111111111'
    const sessionKey = `${userId}:rpc:agent:default`
    const traceContext = {
      version: 1,
      runId: 'run-cross-pod',
      sessionId: 'trace-session-1',
      origin: 'direct_chat',
      correlationRefs: ['edge-request:req-7', 'channel-message:msg-7'],
    } satisfies TraceContextV1
    const messageId = '44444444-4444-4444-8444-444444444444'
    const target = {
      hostRef: 'mcp-host/chatllm',
      channelType: 'rpc',
      channelId: 'agent',
      messageId,
    }
    const authorityV2: AuthorityBindingV2 = {
      version: 2,
      userId,
      sid: '22222222-2222-4222-8222-222222222222',
      sessionVersion: 3,
      delegationJti: '33333333-3333-4333-8333-333333333333',
      operationId: 'chat.message.invoke',
      resource: {
        environmentId: 'cluster.local/evenfire',
        type: 'host',
        canonicalId: 'host:mcp-host/chatllm',
        logicalId: 'mcp-host/chatllm',
        displayName: 'chatllm',
      },
      target,
      targetHash: hashActionTarget(target),
      accessPathId: `ap1_${'b'.repeat(43)}`,
      authorizationRevision: `ar1_${'c'.repeat(43)}`,
      pathKind: 'direct',
      effectiveTeamId: null,
      behaviorBindingHash: `bh2_${'d'.repeat(43)}`,
    }
    const message: IncomingMessage = {
      content: 'do dangerous thing',
      channelType: 'rpc',
      channelId: 'agent',
      sender: userId,
      timestamp: new Date().toISOString(),
      messageId,
      hostRef: 'chatllm',
      traceContext,
      authorityV2,
    }
    const lifecycle = new TaskLifecycle()
    const queue = new MessageQueue()
    queue.setLifecycle(lifecycle)
    const task = queue.createTaskFromMessage(message)

    expect(task.traceContext).toEqual(traceContext)
    expect(queue.admit(task)).toEqual({ admitted: true })
    expect(lifecycle.get(task.id)?.traceContext).toEqual(traceContext)

    const convA = await managerA.getOrCreate(sessionKey, { channelType: 'rpc' })
    await managerA.startTurn(convA, message.content, task.id, task.traceContext ?? null)
    expect(convA.traceContext).toEqual(traceContext)
    await managerA.suspendForApproval(convA, {
      expiresAt: Date.now() + 604_800_000,
      request_id: 'req-cross-pod',
      tool_name: 'shell_exec',
      tool_call_id: 'tc-cross-pod',
      parameters: { command: 'rm -rf /' },
      description: 'dangerous',
      context_snapshot: [],
      sourceMessage: sourceMessageForResume(message),
      task_budget: {
        elapsedActiveMs: 0,
        iterationsUsed: 1,
        durationMs: 86400000,
        maxIterations: 1000,
      },
    })
    await podA.shutdown()

    // Pod B — fresh worker, same dbPath. The pending_approval must come back.
    const podB = makeSqliteStore({ dbPath, cacheSize: 4 })
    try {
      const loader = new SqliteColdStartLoader(podB.store)
      const rehydrated = await loader.loadPendingApprovals(Date.now())
      expect(rehydrated).toHaveLength(1)
      expect(rehydrated[0].request_id).toBe('req-cross-pod')
      expect(rehydrated[0].task_id).toBe(task.id)
      expect(rehydrated[0].approval.tool_name).toBe('shell_exec')
      expect(rehydrated[0].approval.traceContext).toEqual(traceContext)
      expect(rehydrated[0].source_message).toMatchObject({ authorityV2 })

      const conv = podB.store.get(sessionKey)
      expect(conv).toBeDefined()
      expect(conv!.state).toBe(ConversationState.AwaitingApproval)
      expect(conv!.turns).toHaveLength(1)
      expect(conv!.turns[0].user_input).toBe('do dangerous thing')
      expect(conv!.activeTaskId).toBe(task.id)
      expect(conv!.traceContext).toEqual(traceContext)

      const podBAgent = new AgentStateMachine(new MessageQueue(), new TaskLifecycle(), {
        autoStart: false,
      })
      podBAgent.setLLMProvider({
        completeSingleTurn: async () => ({ content: 'done' }),
        completeSingleTurnWithTools: async () => ({ type: 'response', content: 'done' }),
        getProviderType: () => 'openai',
      } as never)
      podBAgent.setMcpManager({ getAllTools: () => [], callTool: async () => ({}) } as never)
      podBAgent.setConversationStore(podB.store)
      podBAgent.setColdStartLoader(loader)
      await podBAgent.bootstrap()
      expect(podBAgent.getPendingApprovals()).toEqual([
        expect.objectContaining({ requestId: 'req-cross-pod', toolName: 'shell_exec' }),
      ])
      const rehydratedExecutor = (
        podBAgent as unknown as {
          activeExecutors: Map<
            string,
            { sourceTask: { traceContext?: unknown; sourceMessage?: IncomingMessage } }
          >
        }
      ).activeExecutors.get(task.id)
      expect(rehydratedExecutor?.sourceTask.traceContext).toEqual(traceContext)
      expect(rehydratedExecutor?.sourceTask.sourceMessage?.authorityV2).toEqual(authorityV2)
      await expect(
        podBAgent.handleDenial(userId, 'req-cross-pod', 'rpc', 'agent')
      ).resolves.toEqual({ success: true })
    } finally {
      await podB.shutdown()
    }
  })

  it('rehydrates a legacy v1 desktop approval after restart', async () => {
    const userId = '55555555-5555-4555-8555-555555555555'
    const sessionKey = `${userId}:rpc:agent:default`
    const sourceMessage = {
      content: 'legacy approval turn',
      channelType: 'rpc',
      channelId: 'agent',
      sender: userId,
      timestamp: new Date().toISOString(),
      messageId: 'legacy-message-1',
      hostRef: 'chatllm',
    } satisfies IncomingMessage
    const podA = makeSqliteStore({ dbPath, cacheSize: 4 })
    const managerA = new ConversationManager(podA.store)
    const convA = await managerA.getOrCreate(sessionKey, {
      userId,
      channelType: 'rpc',
      channelId: 'agent',
      source: 'rpc',
    })
    await managerA.startTurn(convA, sourceMessage.content, 'legacy-task')
    await managerA.suspendForApproval(convA, {
      expiresAt: Date.now() + 604_800_000,
      request_id: 'req-v1-restart',
      tool_name: 'shell_exec',
      tool_call_id: 'tc-v1-restart',
      parameters: { command: 'printf legacy' },
      description: 'legacy desktop approval',
      context_snapshot: [],
      sourceMessage: sourceMessageForResume(sourceMessage),
    })
    podA.worker.db
      .prepare('UPDATE pending_approvals SET task_budget = ? WHERE request_id = ?')
      .run('legacy', 'req-v1-restart')
    await podA.shutdown()

    const podB = makeSqliteStore({ dbPath, cacheSize: 4 })
    try {
      const loader = new SqliteColdStartLoader(podB.store)
      const rehydrated = await loader.loadPendingApprovals(Date.now())

      expect(rehydrated).toHaveLength(1)
      expect(rehydrated[0]).toMatchObject({
        request_id: 'req-v1-restart',
        task_id: 'legacy-task',
        source_message: sourceMessage,
      })
      expect(rehydrated[0].source_message).not.toHaveProperty('authorityV2')
      expect(rehydrated[0].approval.legacy_budget).toBe(true)

      const agent = new AgentStateMachine(new MessageQueue(), new TaskLifecycle(), {
        autoStart: false,
      })
      agent.setLLMProvider({
        completeSingleTurn: async () => ({ content: 'done' }),
        completeSingleTurnWithTools: async () => ({ type: 'response', content: 'done' }),
        getProviderType: () => 'openai',
      } as never)
      agent.setMcpManager({ getAllTools: () => [], callTool: async () => ({}) } as never)
      agent.setConversationStore(podB.store)
      agent.setColdStartLoader(loader)
      await agent.bootstrap()
      expect(agent.getPendingApprovals()).toEqual([
        expect.objectContaining({ requestId: 'req-v1-restart', toolName: 'shell_exec' }),
      ])
      await expect(agent.handleDenial(userId, 'req-v1-restart', 'rpc', 'agent')).resolves.toEqual({
        success: true,
      })

      const convB = await podB.store.getOrLoad(sessionKey)
      expect(convB?.state).toBe(ConversationState.Idle)
      await expect(
        new ConversationManager(podB.store).startTurn(convB!, 'retry', 'retry-task')
      ).resolves.toBeDefined()
    } finally {
      await podB.shutdown()
    }
  })

  it('fails closed instead of rehydrating an RPC approval with corrupt authority provenance', async () => {
    const pod = makeSqliteStore({ dbPath, cacheSize: 4 })
    const manager = new ConversationManager(pod.store)
    const sessionKey = 'user-1:rpc:agent:default'
    const conv = await manager.getOrCreate(sessionKey, {
      userId: 'user-1',
      channelType: 'rpc',
      channelId: 'agent',
      source: 'rpc',
    })
    await manager.startTurn(conv, 'needs approval', 'task-corrupt-authority')
    await manager.suspendForApproval(conv, {
      expiresAt: Date.now() + 604_800_000,
      request_id: 'req-corrupt-authority',
      tool_name: 'shell_exec',
      tool_call_id: 'tc-corrupt-authority',
      parameters: {},
      description: 'corrupt authority fixture',
      context_snapshot: [],
      sourceMessage: sourceMessageForResume({
        content: 'needs approval',
        channelType: 'rpc',
        channelId: 'agent',
        sender: 'user-1',
        timestamp: new Date().toISOString(),
        messageId: 'msg-corrupt',
        hostRef: 'chatllm',
      })!,
      task_budget: {
        elapsedActiveMs: 0,
        iterationsUsed: 1,
        durationMs: 86_400_000,
        maxIterations: 1000,
      },
    })
    pod.worker.db
      .prepare('UPDATE pending_approvals SET source_message = ? WHERE request_id = ?')
      .run('{"channelType":"rpc","authorityV2":{"version":2}}', 'req-corrupt-authority')
    pod.store['cache'].clear()
    pod.store['ordinals'].clear()
    pod.store['sessionKeyById'].clear()

    const loader = new SqliteColdStartLoader(pod.store)
    await expect(loader.loadPendingApprovals(Date.now())).resolves.toEqual([])
    expect(pod.worker.db.prepare('SELECT COUNT(*) AS count FROM pending_approvals').get()).toEqual({
      count: 0,
    })
    expect(
      pod.worker.db
        .prepare('SELECT state, active_task_id FROM sessions WHERE session_key = ?')
        .get(sessionKey)
    ).toEqual({ state: 'idle', active_task_id: null })
    const recovered = await pod.store.getOrLoad(sessionKey)
    expect(recovered?.state).toBe(ConversationState.Idle)
    expect(recovered?.activeTaskId).toBeUndefined()
    await expect(
      new ConversationManager(pod.store).startTurn(recovered!, 'retry', 'retry-task')
    ).resolves.toBeDefined()
    await pod.shutdown()
  })

  it('Pod B sees zero pending_approvals after the user approves on Pod A', async () => {
    const podA = makeSqliteStore({ dbPath, cacheSize: 4 })
    const managerA = new ConversationManager(podA.store)
    const sessionKey = 'user-1:rpc:agent:default'

    const convA = await managerA.getOrCreate(sessionKey)
    await managerA.startTurn(convA, 'do safe thing', 'test-task')
    await managerA.suspendForApproval(convA, {
      expiresAt: Date.now() + 604_800_000,
      request_id: 'req-approve',
      tool_name: 'shell_exec',
      tool_call_id: 'tc-approve',
      parameters: {},
      description: 'safe',
      context_snapshot: [],
      task_budget: {
        elapsedActiveMs: 0,
        iterationsUsed: 1,
        durationMs: 86400000,
        maxIterations: 1000,
      },
    })
    await managerA.approve(convA, false)
    await podA.shutdown()

    const podB = makeSqliteStore({ dbPath, cacheSize: 4 })
    try {
      const loader = new SqliteColdStartLoader(podB.store)
      const rehydrated = await loader.loadPendingApprovals(Date.now())
      expect(rehydrated).toHaveLength(0)
    } finally {
      await podB.shutdown()
    }
  })

  it('skips an unauthorized pending approval without rejecting agent bootstrap', async () => {
    const pod = makeSqliteStore({ dbPath, cacheSize: 4 })
    const manager = new ConversationManager(pod.store)
    const sessionKey = 'user-1:rpc:agent:default'
    const conv = await manager.getOrCreate(sessionKey, {
      userId: 'user-1',
      channelType: 'rpc',
      channelId: 'agent',
      source: 'rpc',
    })
    await manager.startTurn(conv, 'needs approval', 'task-unsafe-owner')
    await manager.suspendForApproval(conv, {
      expiresAt: Date.now() + 604_800_000,
      request_id: 'req-unsafe-owner',
      tool_name: 'shell_exec',
      tool_call_id: 'tc-unsafe-owner',
      parameters: {},
      description: 'unsafe owner fixture',
      context_snapshot: [],
      task_budget: {
        elapsedActiveMs: 0,
        iterationsUsed: 1,
        durationMs: 86400000,
        maxIterations: 1000,
      },
    })
    pod.worker.db
      .prepare('UPDATE sessions SET user_id = ? WHERE id = ?')
      .run('different-owner', conv.id)
    pod.store['cache'].clear()
    pod.store['ordinals'].clear()
    pod.store['sessionKeyById'].clear()

    const agent = new AgentStateMachine(new MessageQueue(), new TaskLifecycle(), {
      autoStart: false,
    })
    agent.setLLMProvider({
      completeSingleTurn: async () => ({ content: 'done' }),
      completeSingleTurnWithTools: async () => ({ type: 'response', content: 'done' }),
      getProviderType: () => 'openai',
    } as never)
    agent.setMcpManager({ getAllTools: () => [], callTool: async () => ({}) } as never)
    agent.setConversationStore(pod.store)
    agent.setColdStartLoader(new SqliteColdStartLoader(pod.store))
    const log = vi.spyOn(logger, 'error').mockImplementation(() => undefined)

    try {
      await expect(agent.bootstrap()).resolves.toBeUndefined()
      expect(agent.getPendingApprovals()).toEqual([])
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'CONV_OWNERSHIP_MISMATCH' }),
        'Pending approval ownership rejected'
      )
      await expect(manager.getOrCreate(sessionKey, { userId: 'user-1' })).rejects.toMatchObject({
        code: 'CONV_OWNERSHIP_MISMATCH',
      })
    } finally {
      log.mockRestore()
      await pod.shutdown()
    }
  })

  it('D.2 — a processing session left by a crashed Pod A is reaped on Pod B boot, then usable', async () => {
    // Pod A — start a turn but crash (shutdown) before completing it.
    const podA = makeSqliteStore({ dbPath, cacheSize: 4 })
    const managerA = new ConversationManager(podA.store)
    const sessionKey = 'user-1:rpc:agent:default'
    const convA = await managerA.getOrCreate(sessionKey)
    await managerA.startTurn(convA, 'long running task', 'task-ghost')
    await podA.persistQueue.drainSessionKey(sessionKey)
    await podA.shutdown() // crash mid-task: no complete/fail/cancel

    // Pod B — fresh worker, same dbPath. The reaper runs at boot.
    const podB = makeSqliteStore({ dbPath, cacheSize: 4 })
    try {
      const loader = new SqliteColdStartLoader(podB.store)
      const reaped = await loader.reapProcessingSessions(Date.now())
      expect(reaped).toHaveLength(1)
      expect(reaped[0].activeTaskId).toBe('task-ghost')

      // Session is now idle with the synthetic interruption message.
      const conv = await podB.store.getOrLoad(sessionKey)
      expect(conv!.state).toBe(ConversationState.Idle)
      expect(conv!.activeTaskId).toBeUndefined()
      const lastTurn = conv!.turns[conv!.turns.length - 1]
      expect(lastTurn.response).toBe('[Task interrupted by server restart]')

      // The chat is usable again: a fresh startTurn must not throw
      // "conversation is processing".
      const managerB = new ConversationManager(podB.store)
      await expect(managerB.startTurn(conv!, 'retry', 'task-retry')).resolves.toBeDefined()
    } finally {
      await podB.shutdown()
    }
  })
})
