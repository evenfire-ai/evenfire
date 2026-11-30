/**
 * Regression tests for #1689: cancelling a pending approval (directly or via
 * cold-start expiry drop) must not stamp a live session as ended, so the
 * boot-time retention sweep preserves active conversations while still sweeping
 * truly ended sessions.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { ConversationManager } from '../../conversation/conversation'
import {
  type StoreHandle,
  makeSqliteStore,
} from '../../conversation/persistence/__tests__/testHelpers'
import { SqliteColdStartLoader } from '../../conversation/persistence/sqliteColdStartLoader'
import { SessionSearchService } from '../service'

const DAY_MS = 86_400_000

describe('cancelled approval retention (#1689)', () => {
  let dbPath: string
  const open: StoreHandle[] = []

  beforeEach(() => {
    dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'clerum-retention-')), 'state.db')
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    for (const handle of open.splice(0)) await handle.shutdown().catch(() => {})
    fs.rmSync(path.dirname(dbPath), { recursive: true, force: true })
  })

  function pod(): StoreHandle {
    const handle = makeSqliteStore({ dbPath, cacheSize: 8 })
    open.push(handle)
    return handle
  }

  async function restart(handle: StoreHandle): Promise<StoreHandle> {
    await handle.shutdown()
    open.splice(open.indexOf(handle), 1)
    return pod()
  }

  function seedTrulyEndedWitness(handle: StoreHandle, endedAtSec: number): void {
    handle.worker.db
      .prepare(
        `INSERT INTO sessions (id, session_key, source, user_id, started_at, last_activity_at, ended_at, end_reason, state)
         VALUES ('s-truly-ended', 'u1:rpc:agent:ended', 'rpc', 'u1', ?, ?, ?, 'closed', 'idle')`
      )
      .run(endedAtSec - 60, endedAtSec, endedAtSec)
    handle.worker.db
      .prepare(
        `INSERT INTO messages (session_id, ordinal, role, content, timestamp, is_error, turn_number)
         VALUES ('s-truly-ended', 0, 'user', 'closed session message', ?, 0, 1)`
      )
      .run(endedAtSec - 30)
  }

  it('preserves an idle session with an old cancelled approval and later messages while sweeping a truly ended session', async () => {
    const nowMs = Date.now()
    const oldMs = nowMs - 100 * DAY_MS
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(oldMs)

    const handle = pod()
    const manager = new ConversationManager(handle.store)
    const sessionKey = 'u1:rpc:agent:live-after-cancel'

    const conv = await manager.getOrCreate(sessionKey, { userId: 'u1', channelType: 'rpc' })
    await manager.startTurn(conv, 'first turn before cancel', 'task-1')
    await manager.suspendForApproval(conv, {
      request_id: 'req-cancel-1',
      tool_name: 'shell_exec',
      tool_call_id: 'tc-1',
      parameters: { cmd: 'echo hi' },
      description: 'run command',
      context_snapshot: [],
    })
    await manager.clearPendingApproval(sessionKey)

    const afterCancel = handle.worker.db
      .prepare('SELECT state, ended_at, end_reason FROM sessions WHERE id = ?')
      .get(conv.id) as { state: string; ended_at: number | null; end_reason: string | null }
    expect(afterCancel).toEqual({ state: 'idle', ended_at: null, end_reason: null })

    // Later turns continue on the same live conversation.
    nowSpy.mockReturnValue(nowMs)
    await manager.startTurn(conv, 'follow-up turn after cancel', 'task-2')
    await manager.completeTurn(conv, 'follow-up answer')

    // Liveness witness: a truly ended session older than the 90-day cutoff.
    seedTrulyEndedWitness(handle, oldMs / 1000)

    const service = new SessionSearchService({ persistQueue: handle.persistQueue })
    const deleted = await service.sweepRetention(90)
    expect(deleted).toBe(1)

    const remainingIds = (
      handle.worker.db.prepare('SELECT id FROM sessions ORDER BY id').all() as Array<{
        id: string
      }>
    ).map(r => r.id)
    expect(remainingIds).toEqual([conv.id])

    const survivingContents = (
      handle.worker.db
        .prepare('SELECT content FROM messages WHERE session_id = ? ORDER BY ordinal')
        .all(conv.id) as Array<{ content: string | null }>
    ).map(r => r.content)
    expect(survivingContents).toContain('follow-up turn after cancel')
    expect(survivingContents).toContain('follow-up answer')
  })

  it('preserves a session whose expired approval was dropped at cold start', async () => {
    const nowMs = Date.now()
    const oldMs = nowMs - 100 * DAY_MS
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(oldMs)

    const podA = pod()
    const managerA = new ConversationManager(podA.store)
    const sessionKey = 'u1:rpc:agent:cold-start-drop'
    const conv = await managerA.getOrCreate(sessionKey, { userId: 'u1', channelType: 'rpc' })
    await managerA.startTurn(conv, 'before crash', 'task-drop-1')
    await managerA.suspendForApproval(conv, {
      request_id: 'req-drop-1',
      tool_name: 'shell_exec',
      tool_call_id: 'tc-drop-1',
      parameters: {},
      description: 'expired approval',
      context_snapshot: [],
      task_budget: {
        elapsedActiveMs: 10,
        iterationsUsed: 1,
        durationMs: 60_000,
        maxIterations: 10,
      },
    })

    // Cold-start drops the expired approval via releaseDropped ('cancel' path)
    // while the clock is still older than the retention cutoff.
    const podB = await restart(podA)
    const loader = new SqliteColdStartLoader(podB.store)
    const rehydrated = await loader.loadPendingApprovals(oldMs + 7 * DAY_MS)
    expect(rehydrated).toEqual([])

    const afterDrop = podB.worker.db
      .prepare('SELECT state, ended_at, end_reason FROM sessions WHERE id = ?')
      .get(conv.id) as { state: string; ended_at: number | null; end_reason: string | null }
    expect(afterDrop).toEqual({ state: 'idle', ended_at: null, end_reason: null })

    // Continue chatting later.
    nowSpy.mockReturnValue(nowMs)
    const managerB = new ConversationManager(podB.store)
    const resumed = await managerB.getOrCreate(sessionKey, { userId: 'u1', channelType: 'rpc' })
    await managerB.startTurn(resumed, 'still chatting after drop', 'task-drop-2')
    await managerB.completeTurn(resumed, 'still answering')

    seedTrulyEndedWitness(podB, oldMs / 1000)

    const service = new SessionSearchService({ persistQueue: podB.persistQueue })
    const deleted = await service.sweepRetention(90)
    expect(deleted).toBe(1)

    const remainingIds = (
      podB.worker.db.prepare('SELECT id FROM sessions ORDER BY id').all() as Array<{
        id: string
      }>
    ).map(r => r.id)
    expect(remainingIds).toEqual([conv.id])
  })

  it('never sweeps non-idle sessions and clears stale end stamps on new turn boundaries or explicit null', async () => {
    const nowSec = Date.now() / 1000
    const oldSec = nowSec - 100 * 86400
    const handle = pod()

    const insertSession = handle.worker.db.prepare(
      `INSERT INTO sessions (id, session_key, source, user_id, started_at, last_activity_at, ended_at, end_reason, state)
       VALUES (?, ?, 'rpc', 'u1', ?, ?, ?, 'closed', ?)`
    )
    insertSession.run('s-processing', 'u1:rpc:agent:proc', oldSec, oldSec, oldSec, 'processing')
    insertSession.run(
      's-awaiting',
      'u1:rpc:agent:await',
      oldSec,
      oldSec,
      oldSec,
      'awaiting_approval'
    )
    insertSession.run('s-reopened', 'u1:rpc:agent:reopen', oldSec, oldSec, oldSec, 'idle')
    insertSession.run('s-cleared', 'u1:rpc:agent:clear', oldSec, oldSec, oldSec, 'idle')
    seedTrulyEndedWitness(handle, oldSec)

    // New turn boundary clears stale end stamp atomically.
    await handle.persistQueue.enqueueSync({
      kind: 'persist_turn_boundary',
      sessionId: 's-reopened',
      state: 'idle',
      activeTaskId: null,
      activeTraceContext: null,
      message: {
        session_id: 's-reopened',
        ordinal: 0,
        role: 'user',
        content: 'resumed turn',
        content_parts: null,
        tool_call_id: null,
        tool_calls: null,
        tool_name: null,
        timestamp: nowSec,
        token_count: null,
        finish_reason: null,
        spillover_ref: null,
        is_error: 0,
        turn_number: 1,
      },
    })

    // Explicit null on update_session_state clears both columns.
    await handle.persistQueue.enqueueSync({
      kind: 'update_session_state',
      sessionId: 's-cleared',
      state: 'idle',
      endedAt: null,
      endReason: null,
    })

    const service = new SessionSearchService({ persistQueue: handle.persistQueue })
    const deleted = await service.sweepRetention(90)
    expect(deleted).toBe(1)

    const remainingIds = (
      handle.worker.db.prepare('SELECT id FROM sessions ORDER BY id').all() as Array<{
        id: string
      }>
    ).map(r => r.id)
    expect(remainingIds).toEqual(['s-awaiting', 's-cleared', 's-processing', 's-reopened'])
  })
})
