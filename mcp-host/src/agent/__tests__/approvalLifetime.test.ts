import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { ConversationManager } from '../../core/conversation/conversation'
import { makeSqliteStore } from '../../core/conversation/persistence/__tests__/testHelpers'
import { SqliteColdStartLoader } from '../../core/conversation/persistence/sqliteColdStartLoader'
import { executeSingleTool, runToolUseLoop } from '../../core/orchestration/toolUseLoop'
import { BasicSafety } from '../../core/safety/safety'
import type { PendingApproval } from '../../core/types'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import type { TransitionEvent } from '../../lifecycle/types'
import { ensureReporter, progressReporterRegistry } from '../../progress/sseProgressReporter'
import type { ProgressEvent } from '../../progress/types'
import { MessageQueue } from '../../queue/messageQueue'
import type { Task } from '../../queue/types'
import { serializeSessionKey } from '../../session'
import { AgentStateMachine } from '../stateMachine'

// #1515 — one expiry per approval pause. The lifetime setting is validated at
// boot (X12); the pause is stamped once (X13); every pause has a live timer from
// that stamp (X14); the timeout answer names the expiry (X16).

vi.mock('../../core/orchestration/toolUseLoop', () => ({
  runToolUseLoop: vi.fn(),
  executeSingleTool: vi.fn(),
  validateToolLinkages: vi.fn(),
  extractInputPreview: vi.fn(() => 'ls'),
  buildOutputPreview: vi.fn(() => undefined),
}))

const TTL = 'CLERUM_PENDING_APPROVAL_TTL_HOURS'
const HOUR = 3600 * 1000
const LIFETIME = 168 * HOUR
// A fixed 2026 clock; whole seconds so the row's seconds round-trip exactly.
const T0 = Date.UTC(2026, 5, 1, 12, 0, 0)
const USER = 'user-1'
const CHANNEL = 'chan-1515'
const SESSION_KEY = serializeSessionKey({
  userId: USER,
  channelType: 'telegram',
  channelId: CHANNEL,
})

type StoreHandle = ReturnType<typeof makeSqliteStore>
type AgentLimits = { approvalTimeout: number; approvalLifetimeMs: number }

interface Harness {
  agent: AgentStateMachine
  queue: MessageQueue
  lifecycle: TaskLifecycle
  store: StoreHandle
  transitions: TransitionEvent[]
}

const loop = runToolUseLoop as unknown as ReturnType<typeof vi.fn>

function makeHarness(limits: AgentLimits, dbPath?: string): Harness {
  const store = makeSqliteStore({ dbPath, cacheSize: 8 })
  const queue = new MessageQueue()
  const lifecycle = new TaskLifecycle()
  queue.setLifecycle(lifecycle)
  const transitions: TransitionEvent[] = []
  lifecycle.on('transition', (ev: TransitionEvent) => transitions.push(ev))
  const agent = new AgentStateMachine(queue, lifecycle, { autoStart: false, ...limits })
  agent.setLLMProvider({
    completeSingleTurn: vi.fn(),
    completeSingleTurnWithTools: vi.fn(),
    getProviderType: () => 'openai',
  } as never)
  agent.setMcpManager({ getAllTools: () => [], callTool: vi.fn() } as never)
  agent.setConversationStore(store.store)
  agent.start()
  return { agent, queue, lifecycle, store, transitions }
}

function approvalFor(requestId: string): PendingApproval {
  return {
    request_id: requestId,
    tool_name: 'shell_exec',
    parameters: { command: 'ls' },
    description: 'Shell command',
    tool_call_id: `tc-${requestId}`,
    context_snapshot: [],
  }
}

function makeTask(taskId: string, channelId = CHANNEL): Task {
  return {
    id: taskId,
    source: 'channel',
    sourceMessage: {
      sender: USER,
      content: 'Do something',
      channelType: 'telegram',
      channelId,
      messageId: `msg-${taskId}`,
      timestamp: new Date().toISOString(),
      hostRef: 'test-host',
    },
    priority: 'normal',
    status: 'pending',
    conversationHistory: [{ role: 'user', content: 'Do something', timestamp: new Date() }],
    responseCallback: vi.fn(async () => {}),
    createdAt: new Date(),
  }
}

function sessionKeyFor(channelId: string): string {
  return serializeSessionKey({ userId: USER, channelType: 'telegram', channelId })
}

/** One Host pause through the real executor: the loop asks for approval. */
async function pause(
  h: Harness,
  taskId: string,
  requestId: string,
  channelId = CHANNEL
): Promise<Task> {
  loop.mockResolvedValueOnce({ type: 'need_approval', approval: approvalFor(requestId) })
  const task = makeTask(taskId, channelId)
  h.queue.enqueue(task)
  h.queue.dequeue()
  await h.agent.executeTask(task)
  await h.store.persistQueue.drainSessionKey(sessionKeyFor(channelId))
  return task
}

function terminalsOf(h: Harness, taskId: string): Array<{ to: string; reason: string }> {
  return h.transitions
    .filter(ev => ev.taskId === taskId && ['completed', 'failed', 'cancelled'].includes(ev.to))
    .map(ev => ({ to: ev.to, reason: ev.reason }))
}

function pausedRequestIds(agent: AgentStateMachine): string[] {
  return agent.getPendingApprovals().map(info => info.requestId)
}

function rowExpiresAt(h: Harness, requestId: string): number | undefined {
  const row = h.store.worker.db
    .prepare('SELECT expires_at FROM pending_approvals WHERE request_id = ?')
    .get(requestId) as { expires_at: number } | undefined
  return row === undefined ? undefined : row.expires_at * 1000
}

type MapEntry = { taskId: string; expiresAt?: number; timerId?: unknown }

function mapEntry(agent: AgentStateMachine, requestId: string): MapEntry | undefined {
  return (agent as unknown as { approvalMap: Map<string, MapEntry> }).approvalMap.get(requestId)
}

function suspendedEvents(taskId: string): Extract<ProgressEvent, { type: 'suspended' }>[] {
  const reporter = progressReporterRegistry.get(taskId)
  if (!reporter) throw new Error(`no progress reporter for ${taskId}`)
  const events: ProgressEvent[] = []
  // Sticky replay delivers the live `suspended` event to a late subscriber.
  const unsubscribe = reporter.subscribe(ev => events.push(ev))
  unsubscribe()
  return events.filter(
    (ev): ev is Extract<ProgressEvent, { type: 'suspended' }> => ev.type === 'suspended'
  )
}

describe('approval lifetime', () => {
  describe('S14', () => {
    afterEach(() => {
      vi.unstubAllEnvs()
      vi.resetModules()
    })

    it('the lifetime setting is bounded at boot', async () => {
      for (const value of ['0', 'abc', '-1', '597']) {
        vi.resetModules()
        vi.stubEnv(TTL, value)
        await expect(import('../../config'), `value ${value}`).rejects.toThrow(TTL)
      }

      vi.resetModules()
      vi.stubEnv(TTL, '596')
      const upper = await import('../../config')
      expect(upper.config.pendingApprovalTtlMs).toBe(596 * 3600 * 1000)

      vi.resetModules()
      vi.stubEnv(TTL, undefined)
      const unset = await import('../../config')
      expect(unset.config.pendingApprovalTtlMs).toBe(168 * 3600 * 1000)
    })

    it('the approval timeout setting is bounded at boot', async () => {
      const key = 'CLERUM_APPROVAL_TIMEOUT'
      for (const value of ['', 'abc', '-1', '1.5', '3e5', '5000ms', '2147483648']) {
        vi.resetModules()
        vi.stubEnv(key, value)
        await expect(import('../../config'), `value ${value}`).rejects.toThrow(key)
      }

      for (const [value, expected] of [
        ['5000', 5000],
        ['0', 0],
        [undefined, 0],
      ] as const) {
        vi.resetModules()
        vi.stubEnv(key, value)
        const loaded = await import('../../config')
        expect(loaded.config.agentApprovalTimeout, `value ${value}`).toBe(expected)
      }
    })
  })

  describe('Host pauses', () => {
    const harnesses: Harness[] = []
    const agents: AgentStateMachine[] = []
    const dirs: string[] = []

    function harness(limits: AgentLimits, dbPath?: string): Harness {
      const h = makeHarness(limits, dbPath)
      harnesses.push(h)
      return h
    }

    function tempDb(): string {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clerum-1515-'))
      dirs.push(dir)
      return path.join(dir, 'state.db')
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: T0 })
      loop.mockReset()
      for (const [id] of progressReporterRegistry.entries()) progressReporterRegistry.delete(id)
    })

    afterEach(async () => {
      for (const h of harnesses.splice(0)) {
        await h.agent.stop()
        await h.store.shutdown()
      }
      for (const agent of agents.splice(0)) await agent.stop()
      for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
      vi.useRealTimers()
    })

    it('S12: one stamp reaches the row, the live entry, the stream and the poll', async () => {
      // A lifetime other than the 7 d the store used to add on its own, so a
      // store that stamps its own `now + ttl` cannot match by coincidence.
      const lifetime = 100 * HOUR
      const h = harness({ approvalTimeout: 0, approvalLifetimeMs: lifetime }, tempDb())
      // The poll's source: the `tool:approval_needed` data the message
      // handlers store (the stored answer itself is pinned by S56).
      const needed: Array<Record<string, unknown>> = []
      h.agent.on('tool:approval_needed', (ev: { data: unknown }) =>
        needed.push(ev.data as Record<string, unknown>)
      )

      const first = await pause(h, 'task-s12-a', 'req-s12-a')
      const stamp = T0 + lifetime
      // Witnesses: each surface was produced and holds a number past the clock.
      const row = rowExpiresAt(h, 'req-s12-a')
      const entry = mapEntry(h.agent, 'req-s12-a')
      const suspended = suspendedEvents(first.id)
      expect(row).toBeGreaterThan(T0)
      expect(entry?.expiresAt).toBeGreaterThan(T0)
      expect(suspended).toHaveLength(1)
      expect(needed).toHaveLength(1)
      // F4: one value on every surface.
      expect(row).toBe(stamp)
      expect(entry?.expiresAt).toBe(stamp)
      expect(suspended[0].data.requestId).toBe('req-s12-a')
      expect(suspended[0].data.expiresAt).toBe(stamp)
      expect(needed[0]).toMatchObject({ requestId: 'req-s12-a', expiresAt: stamp })

      // A later pause with a new request id gets its own stamp.
      const denied = await h.agent.handleDenial(USER, 'req-s12-a', 'telegram', CHANNEL)
      expect(denied.success).toBe(true)
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
      const later = T0 + 5 * 60 * 1000
      const second = await pause(h, 'task-s12-b', 'req-s12-b')
      expect(rowExpiresAt(h, 'req-s12-b')).toBe(later + lifetime)
      expect(mapEntry(h.agent, 'req-s12-b')?.expiresAt).toBe(later + lifetime)
      expect(suspendedEvents(second.id)[0].data.expiresAt).toBe(later + lifetime)
    })

    it('S12: an approval with no stamp throws at the store, the registry and the stream', async () => {
      const h = harness({ approvalTimeout: 0, approvalLifetimeMs: LIFETIME })
      const manager = new ConversationManager(h.store.store)
      const conv = await manager.getOrCreate(SESSION_KEY)
      await manager.startTurn(conv, 'do it', 'task-s12-raw')
      await expect(h.store.store.persistSuspend(conv, approvalFor('req-raw'))).rejects.toThrow(
        'Cannot persist approval req-raw without an expiry stamp'
      )
      // Witness: the same store accepts the stamped approval.
      await h.store.store.persistSuspend(conv, {
        ...approvalFor('req-raw'),
        expiresAt: T0 + LIFETIME,
      })
      await h.store.persistQueue.drainSessionKey(SESSION_KEY)
      expect(rowExpiresAt(h, 'req-raw')).toBe(T0 + LIFETIME)

      const register = (
        h.agent as unknown as {
          registerApproval: (id: string, taskId: string, task: Task, a: PendingApproval) => void
        }
      ).registerApproval.bind(h.agent)
      expect(() =>
        register('req-raw', 'task-s12-raw', makeTask('task-s12-raw'), approvalFor('req-raw'))
      ).toThrow('Cannot register approval req-raw without an expiry stamp')
      expect(mapEntry(h.agent, 'req-raw')).toBeUndefined()

      const reporter = ensureReporter('task-s12-raw', h.lifecycle, new BasicSafety())
      expect(() =>
        reporter.emitSuspended('Shell', 'req-raw', {
          reason: 'approval_required',
          expiresAt: undefined,
        })
      ).toThrow('Cannot emit suspended for req-raw without an expiry stamp')
      // Witness: the same reporter accepts the stamped event.
      reporter.emitSuspended('Shell', 'req-raw', {
        reason: 'approval_required',
        expiresAt: T0 + LIFETIME,
      })
      expect(suspendedEvents('task-s12-raw')).toHaveLength(1)
    })

    it('S12: the same request registered again after a failed renewal keeps its stamp', async () => {
      // R34: a legacy-budget approval is approved, its renewal's durable write
      // fails, and the executor registers the same request again
      // (taskExecutor.ts, "Approval renewal failed; existing approval retained").
      const queue = new MessageQueue()
      const lifecycle = new TaskLifecycle()
      queue.setLifecycle(lifecycle)
      const agent = new AgentStateMachine(queue, lifecycle, {
        autoStart: false,
        approvalTimeout: 0,
        approvalLifetimeMs: LIFETIME,
      })
      agent.setLLMProvider({
        completeSingleTurn: vi.fn(),
        completeSingleTurnWithTools: vi.fn(),
        getProviderType: () => 'openai',
      } as never)
      agent.setMcpManager({ getAllTools: () => [], callTool: vi.fn() } as never)
      agent.start()
      agents.push(agent)

      const stamp = T0 + 2 * HOUR
      const approval: PendingApproval = {
        ...approvalFor('req-s12-legacy'),
        legacy_budget: true,
        expiresAt: stamp,
      }
      const manager = agent.getConversationManager()
      const conv = await manager.getOrCreate(SESSION_KEY)
      await manager.startTurn(conv, 'Do something', 'task-s12-legacy')
      await manager.suspendForApproval(conv, approval)
      agent.setColdStartLoader({
        loadPendingApprovals: async () => [
          {
            request_id: 'req-s12-legacy',
            task_id: 'task-s12-legacy',
            session_key: SESSION_KEY,
            approval,
            source_message: { sender: USER, channelType: 'telegram', channelId: CHANNEL },
            expiresAt: stamp,
          },
        ],
      })
      await agent.bootstrap()
      const first = mapEntry(agent, 'req-s12-legacy')
      expect(first?.expiresAt).toBe(stamp)

      await vi.advanceTimersByTimeAsync(HOUR)
      const suspend = vi
        .spyOn(manager, 'suspendForApproval')
        .mockRejectedValueOnce(new Error('renewal write failed'))
      const approved = await agent.handleApproval(
        USER,
        'req-s12-legacy',
        false,
        'telegram',
        CHANNEL
      )
      expect(approved.success).toBe(true)
      await vi.advanceTimersByTimeAsync(0)

      // Witness: the renewal was attempted with its own new request id.
      expect(suspend).toHaveBeenCalledTimes(1)
      expect(suspend.mock.calls[0][1].replaces_request_id).toBe('req-s12-legacy')
      const again = mapEntry(agent, 'req-s12-legacy')
      expect(again).toBeDefined()
      expect(again).not.toBe(first)
      expect(again?.expiresAt).toBe(stamp)
      // The new entry's timer runs from the same stamp, not from now.
      await vi.advanceTimersByTimeAsync(HOUR - 1)
      expect(mapEntry(agent, 'req-s12-legacy')).toBe(again)
      await vi.advanceTimersByTimeAsync(1)
      expect(mapEntry(agent, 'req-s12-legacy')).toBeUndefined()
      expect(pausedRequestIds(agent)).toEqual([])
    })

    it('S10: a live pause with no approval timeout ends at the lifetime', async () => {
      const h = harness({ approvalTimeout: 0, approvalLifetimeMs: LIFETIME }, tempDb())
      const task = await pause(h, 'task-s10-a', 'req-s10-a')
      const stamp = T0 + LIFETIME
      // Witnesses: the pause was registered and stored before the clock moved.
      expect(mapEntry(h.agent, 'req-s10-a')?.expiresAt).toBe(stamp)
      expect(rowExpiresAt(h, 'req-s10-a')).toBe(stamp)

      await vi.advanceTimersByTimeAsync(LIFETIME - 1)
      expect(pausedRequestIds(h.agent)).toEqual(['req-s10-a'])
      expect(mapEntry(h.agent, 'req-s10-a')).toBeDefined()
      expect(terminalsOf(h, task.id)).toEqual([])

      await vi.advanceTimersByTimeAsync(1)
      expect(terminalsOf(h, task.id)).toEqual([{ to: 'completed', reason: 'approval_timeout' }])
      expect(mapEntry(h.agent, 'req-s10-a')).toBeUndefined()
      expect(pausedRequestIds(h.agent)).toEqual([])

      // The session accepts a new message: the same session pauses again.
      const next = await pause(h, 'task-s10-b', 'req-s10-b')
      expect(mapEntry(h.agent, 'req-s10-b')?.taskId).toBe(next.id)
      expect(rowExpiresAt(h, 'req-s10-b')).toBe(stamp + LIFETIME)
    })

    it('S11: a shorter approval timeout sets the single expiry', async () => {
      const h = harness({ approvalTimeout: 300_000, approvalLifetimeMs: LIFETIME }, tempDb())
      const task = await pause(h, 'task-s11', 'req-s11')
      const stamp = T0 + 300_000
      const row = rowExpiresAt(h, 'req-s11')
      // Witness: the row was read back as a number.
      expect(typeof row).toBe('number')
      expect(row).toBe(stamp)
      expect(mapEntry(h.agent, 'req-s11')?.expiresAt).toBe(stamp)
      expect(suspendedEvents(task.id)[0].data.expiresAt).toBe(stamp)

      // The timer fires at the same value.
      await vi.advanceTimersByTimeAsync(299_999)
      expect(pausedRequestIds(h.agent)).toEqual(['req-s11'])
      expect(terminalsOf(h, task.id)).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      expect(terminalsOf(h, task.id)).toEqual([{ to: 'completed', reason: 'approval_timeout' }])
      expect(mapEntry(h.agent, 'req-s11')).toBeUndefined()
    })

    it('S15: an expired pause answers as expired', async () => {
      const expired =
        "This approval request expired, so I didn't run it. Ask again if you still need it."
      const h = harness({ approvalTimeout: 0, approvalLifetimeMs: LIFETIME }, tempDb())
      const task = await pause(h, 'task-s15-a', 'req-s15-a')
      const answer = task.responseCallback as ReturnType<typeof vi.fn>
      // Witness: the pause is live and has not answered yet.
      expect(pausedRequestIds(h.agent)).toEqual(['req-s15-a'])
      expect(answer).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(LIFETIME)
      await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(1))
      expect(terminalsOf(h, task.id)).toEqual([{ to: 'completed', reason: 'approval_timeout' }])
      const text = (answer.mock.calls[0][0] as { response: string }).response
      expect(text).toBe(expired)
      expect(text).not.toContain('was denied by the user')

      // A user denial of a later pause on the same session still names the user.
      const next = await pause(h, 'task-s15-b', 'req-s15-b')
      const nextAnswer = next.responseCallback as ReturnType<typeof vi.fn>
      const denied = await h.agent.handleDenial(USER, 'req-s15-b', 'telegram', CHANNEL)
      expect(denied.success).toBe(true)
      await vi.waitFor(() => expect(nextAnswer).toHaveBeenCalledTimes(1))
      const deniedText = (nextAnswer.mock.calls[0][0] as { response: string }).response
      expect(deniedText).toContain('was denied by the user')
      expect(deniedText).not.toBe(expired)
    })

    it("S13: a rehydrated pause keeps the row's expiry", async () => {
      const dbPath = tempDb()
      const fresh = { channelId: 'chan-s13-a', requestId: 'req-s13-a', taskId: 'task-s13-a' }
      const older = { channelId: 'chan-s13-b', requestId: 'req-s13-b', taskId: 'task-s13-b' }
      const freshStamp = T0 + 2 * HOUR
      const olderStamp = T0 + 3 * HOUR

      // Pod A writes two pauses and goes away without a shutdown drain.
      const podA = makeSqliteStore({ dbPath, cacheSize: 8 })
      const managerA = new ConversationManager(podA.store)
      for (const p of [fresh, older]) {
        const key = sessionKeyFor(p.channelId)
        const conv = await managerA.getOrCreate(key, {
          userId: USER,
          channelType: 'telegram',
          channelId: p.channelId,
          source: 'telegram',
        })
        await managerA.startTurn(conv, 'Do something', p.taskId)
        await managerA.suspendForApproval(conv, {
          ...approvalFor(p.requestId),
          expiresAt: freshStamp,
          sourceMessage: {
            sender: USER,
            content: 'Do something',
            channelType: 'telegram',
            channelId: p.channelId,
            messageId: `msg-${p.taskId}`,
            timestamp: new Date().toISOString(),
            hostRef: 'test-host',
          },
          task_budget: {
            elapsedActiveMs: 0,
            iterationsUsed: 1,
            durationMs: 86_400_000,
            maxIterations: 1000,
          },
        })
        await podA.persistQueue.drainSessionKey(key)
      }
      // The older store derived `expires_at` from its own clock and TTL, not
      // from a stamp on the approval: the row holds a value no pause stamped.
      podA.worker.db
        .prepare('UPDATE pending_approvals SET expires_at = ? WHERE request_id = ?')
        .run(olderStamp / 1000, older.requestId)
      const rowsBeforeBoot = podA.worker.db
        .prepare('SELECT request_id, expires_at FROM pending_approvals ORDER BY request_id')
        .all() as Array<{ request_id: string; expires_at: number }>
      // Witness: the rows read back before the boot.
      expect(rowsBeforeBoot.map(r => [r.request_id, r.expires_at * 1000])).toEqual([
        [fresh.requestId, freshStamp],
        [older.requestId, olderStamp],
      ])
      await podA.shutdown()

      // Pod B boots an hour later with a 168 h lifetime.
      await vi.advanceTimersByTimeAsync(HOUR)
      const h = harness({ approvalTimeout: 0, approvalLifetimeMs: LIFETIME }, dbPath)
      h.agent.setColdStartLoader(new SqliteColdStartLoader(h.store.store))
      await h.agent.bootstrap()
      expect(mapEntry(h.agent, fresh.requestId)?.expiresAt).toBe(freshStamp)
      expect(mapEntry(h.agent, older.requestId)?.expiresAt).toBe(olderStamp)
      expect(pausedRequestIds(h.agent).sort()).toEqual([fresh.requestId, older.requestId])

      // Each ends at its row's time, not at boot time plus the lifetime.
      await vi.advanceTimersByTimeAsync(HOUR - 1)
      expect(mapEntry(h.agent, fresh.requestId)).toBeDefined()
      await vi.advanceTimersByTimeAsync(1)
      expect(mapEntry(h.agent, fresh.requestId)).toBeUndefined()
      expect(mapEntry(h.agent, older.requestId)).toBeDefined()
      await vi.advanceTimersByTimeAsync(HOUR - 1)
      expect(mapEntry(h.agent, older.requestId)).toBeDefined()
      await vi.advanceTimersByTimeAsync(1)
      expect(mapEntry(h.agent, older.requestId)).toBeUndefined()
      expect(pausedRequestIds(h.agent)).toEqual([])
      // The timeout's deny removed the durable rows (the task has no
      // lifecycle record after a boot, R95, so no terminal event exists).
      for (const p of [fresh, older]) {
        await h.store.persistQueue.drainSessionKey(sessionKeyFor(p.channelId))
        expect(rowExpiresAt(h, p.requestId)).toBeUndefined()
      }
    })
  })

  describe('Host property (F4, L4)', () => {
    const runTool = executeSingleTool as unknown as ReturnType<typeof vi.fn>
    const RESPONSE = {
      type: 'response',
      content: 'done',
      usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    }

    type Command =
      | { kind: 'pause' }
      | { kind: 'advance'; fraction: number }
      | { kind: 'approve' | 'deny' | 'cancel'; pick: number }

    const command: fc.Arbitrary<Command> = fc.oneof(
      fc.constant<Command>({ kind: 'pause' }),
      // Per mille of the pause's lifetime, so the clock lands before, at and
      // past a stamp (fc.double biases towards tiny values).
      fc
        .integer({ min: 0, max: 1250 })
        .map<Command>(permille => ({ kind: 'advance', fraction: permille / 1000 })),
      fc
        .record({ kind: fc.constantFrom('approve', 'deny', 'cancel'), pick: fc.nat() })
        .map<Command>(c => c as Command)
    )

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: T0 })
    })

    afterEach(() => {
      loop.mockReset()
      runTool.mockReset()
      vi.useRealTimers()
    })

    it('every live pause holds one stamp on every surface and no entry outlives it', async () => {
      const seen = { pauses: 0, checks: 0, timeouts: 0, decisions: 0, cancels: 0 }

      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 1, max: 596 * HOUR }),
          fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 2 ** 31 - 1 })),
          fc.array(command, { minLength: 1, maxLength: 8 }),
          async (lifetime, approvalTimeout, commands) => {
            vi.setSystemTime(T0)
            for (const [id] of progressReporterRegistry.entries())
              progressReporterRegistry.delete(id)
            const results: unknown[] = []
            loop.mockReset()
            loop.mockImplementation(async () => results.shift() ?? RESPONSE)
            runTool.mockReset()
            runTool.mockImplementation(async (call: { id: string; name: string }) => ({
              tool_call_id: call.id,
              name: call.name,
              content: 'ok',
              is_error: false,
              rawContent: 'ok',
            }))
            const effective = approvalTimeout > 0 ? Math.min(lifetime, approvalTimeout) : lifetime
            const h = makeHarness({ approvalTimeout, approvalLifetimeMs: lifetime })
            const needed = new Map<string, number>()
            h.agent.on('tool:approval_needed', (ev: { data: Record<string, unknown> }) =>
              needed.set(ev.data.requestId as string, ev.data.expiresAt as number)
            )
            const stampOf = new Map<string, number>()
            const channelOf = new Map<string, string>()
            let next = 0

            const check = async (): Promise<void> => {
              const map = (h.agent as unknown as { approvalMap: Map<string, Required<MapEntry>> })
                .approvalMap
              for (const [requestId, entry] of map) {
                const stamp = stampOf.get(requestId)
                // L4: no entry outlives its expiry.
                expect(entry.expiresAt).toBeGreaterThan(Date.now())
                // F4: one value on the row, the live entry, the stream and the
                // poll's source event, equal to the pause's stamp.
                expect(entry.expiresAt).toBe(stamp)
                const channelId = channelOf.get(requestId) as string
                await h.store.persistQueue.drainSessionKey(sessionKeyFor(channelId))
                const row = rowExpiresAt(h, requestId)
                // The row holds seconds as REAL: compare at ms resolution.
                expect(row === undefined ? undefined : Math.round(row)).toBe(stamp)
                const suspended = suspendedEvents(entry.taskId).filter(
                  ev => ev.data.requestId === requestId
                )
                expect(suspended.map(ev => ev.data.expiresAt)).toEqual([stamp])
                expect(needed.get(requestId)).toBe(stamp)
                seen.checks += 1
              }
            }

            try {
              for (const cmd of commands) {
                const live = [
                  ...(h.agent as unknown as { approvalMap: Map<string, MapEntry> }).approvalMap,
                ].sort(([a], [b]) => a.localeCompare(b))
                if (cmd.kind === 'pause') {
                  next += 1
                  const requestId = `req-p-${next}`
                  const channelId = `chan-p-${next}`
                  results.push({ type: 'need_approval', approval: approvalFor(requestId) })
                  const task = makeTask(`task-p-${next}`, channelId)
                  h.queue.enqueue(task)
                  h.queue.dequeue()
                  const pausedAt = Date.now()
                  await h.agent.executeTask(task)
                  stampOf.set(requestId, pausedAt + effective)
                  channelOf.set(requestId, channelId)
                  expect(mapEntry(h.agent, requestId)).toBeDefined()
                  seen.pauses += 1
                } else if (cmd.kind === 'advance') {
                  const before = live.length
                  await vi.advanceTimersByTimeAsync(Math.floor(cmd.fraction * effective))
                  const after = (h.agent as unknown as { approvalMap: Map<string, MapEntry> })
                    .approvalMap.size
                  seen.timeouts += before - after
                } else if (live.length > 0) {
                  const [requestId, entry] = live[cmd.pick % live.length]
                  const channelId = channelOf.get(requestId) as string
                  if (cmd.kind === 'cancel') {
                    h.lifecycle.transition(entry.taskId, 'cancelled', 'user_requested')
                    await vi.advanceTimersByTimeAsync(0)
                    seen.cancels += 1
                  } else if (cmd.kind === 'deny') {
                    const denied = await h.agent.handleDenial(
                      USER,
                      requestId,
                      'telegram',
                      channelId
                    )
                    expect(denied.success).toBe(true)
                    seen.decisions += 1
                  } else {
                    const executor = (
                      h.agent as unknown as {
                        activeExecutors: Map<string, { waitForCompletion(): Promise<void> }>
                      }
                    ).activeExecutors.get(entry.taskId)
                    const approved = await h.agent.handleApproval(
                      USER,
                      requestId,
                      false,
                      'telegram',
                      channelId
                    )
                    expect(approved.success).toBe(true)
                    await executor?.waitForCompletion()
                    seen.decisions += 1
                  }
                  expect(mapEntry(h.agent, requestId)).toBeUndefined()
                }
                await check()
              }
            } finally {
              await h.agent.stop()
              await h.store.shutdown()
            }
          }
        ),
        {
          numRuns: 40,
          // A fixed run that always reaches every way a pause ends, so the
          // witnesses below do not depend on the random seed.
          examples: [
            [
              HOUR,
              0,
              [
                { kind: 'pause' },
                { kind: 'pause' },
                { kind: 'pause' },
                { kind: 'pause' },
                { kind: 'cancel', pick: 0 },
                { kind: 'deny', pick: 0 },
                { kind: 'approve', pick: 0 },
                { kind: 'advance', fraction: 1.1 },
              ],
            ],
          ],
        }
      )

      // Witnesses: the property ran pauses, checked live entries, and reached
      // every way a pause ends.
      expect(seen.pauses).toBeGreaterThan(0)
      expect(seen.checks).toBeGreaterThan(0)
      expect(seen.timeouts).toBeGreaterThan(0)
      expect(seen.decisions).toBeGreaterThan(0)
      expect(seen.cancels).toBeGreaterThan(0)
    }, 120_000)
  })
})
