import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { ConversationManager } from '../../core/conversation/conversation'
import { makeSqliteStore } from '../../core/conversation/persistence/__tests__/testHelpers'
import { runToolUseLoop } from '../../core/orchestration/toolUseLoop'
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

function makeTask(taskId: string): Task {
  return {
    id: taskId,
    source: 'channel',
    sourceMessage: {
      sender: USER,
      content: 'Do something',
      channelType: 'telegram',
      channelId: CHANNEL,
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

/** One Host pause through the real executor: the loop asks for approval. */
async function pause(h: Harness, taskId: string, requestId: string): Promise<Task> {
  loop.mockResolvedValueOnce({ type: 'need_approval', approval: approvalFor(requestId) })
  const task = makeTask(taskId)
  h.queue.enqueue(task)
  h.queue.dequeue()
  await h.agent.executeTask(task)
  await h.store.persistQueue.drainSessionKey(SESSION_KEY)
  return task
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
  })

  describe('Host pauses', () => {
    const harnesses: Harness[] = []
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
      for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
      vi.useRealTimers()
    })

    it('S12: one stamp reaches the row, the live entry, the stream and the poll', async () => {
      const h = harness({ approvalTimeout: 0, approvalLifetimeMs: LIFETIME }, tempDb())
      // The poll's source: the `tool:approval_needed` data the message
      // handlers store (the stored answer itself is pinned by S56).
      const needed: Array<Record<string, unknown>> = []
      h.agent.on('tool:approval_needed', (ev: { data: unknown }) =>
        needed.push(ev.data as Record<string, unknown>)
      )

      const first = await pause(h, 'task-s12-a', 'req-s12-a')
      const stamp = T0 + LIFETIME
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
      expect(rowExpiresAt(h, 'req-s12-b')).toBe(later + LIFETIME)
      expect(mapEntry(h.agent, 'req-s12-b')?.expiresAt).toBe(later + LIFETIME)
      expect(suspendedEvents(second.id)[0].data.expiresAt).toBe(later + LIFETIME)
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
  })
})
