/**
 * #1700 (a): cancelling a pending approval returns the session to idle and must
 * not stamp an end on it. The retention sweep deletes every session that
 * carries an end stamp older than its cutoff, so a stamped live session (and
 * its messages) would be deleted while still in use.
 *
 * The one production caller of `persistApprovalResolved(..., 'cancel')`, the
 * cold-start loader's `releaseDropped` (an approval past its TTL at boot), and
 * a direct `ConversationManager.clearPendingApproval` call are driven against a
 * real file-backed SQLite store and the real dispatcher.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { ConversationState } from '../../../types'
import { ConversationManager } from '../../conversation'
import { SqliteColdStartLoader } from '../sqliteColdStartLoader'
import { type StoreHandle, makeSqliteStore } from './testHelpers'

const SESSION_KEY = 'user-a:rpc:agent:default'
const ENDED_KEY = 'user-b:rpc:agent:default'
const BUDGET = { elapsedActiveMs: 0, iterationsUsed: 1, durationMs: 86_400_000, maxIterations: 100 }
/** Matches `DEFAULT_PENDING_APPROVAL_TTL_MS` in the SQLite store, plus a day. */
const PAST_PENDING_TTL_MS = 8 * 24 * 3600 * 1000

interface SessionRow {
  state: string
  ended_at: number | null
  end_reason: string | null
  active_task_id: string | null
}

describe('a cancelled pending approval leaves the session live', () => {
  let dbPath: string
  const open: StoreHandle[] = []

  beforeEach(() => {
    dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'clerum-cancel-live-')), 'state.db')
  })

  afterEach(async () => {
    for (const handle of open.splice(0)) await handle.shutdown().catch(() => {})
    fs.rmSync(path.dirname(dbPath), { recursive: true, force: true })
  })

  function pod(): StoreHandle {
    const handle = makeSqliteStore({ dbPath, cacheSize: 4 })
    open.push(handle)
    return handle
  }

  async function restart(handle: StoreHandle): Promise<StoreHandle> {
    await handle.shutdown()
    open.splice(open.indexOf(handle), 1)
    return pod()
  }

  /** A session with a user message, suspended on a pending approval. */
  async function suspendOnApproval(handle: StoreHandle): Promise<string> {
    const manager = new ConversationManager(handle.store)
    const conv = await manager.getOrCreate(SESSION_KEY, { channelType: 'rpc' })
    await manager.startTurn(conv, 'delete the temp file', 'task-req-1')
    await manager.suspendForApproval(conv, {
      request_id: 'req-1',
      tool_name: 'shell_exec',
      tool_call_id: 'tc-req-1',
      parameters: { path: '/tmp/x' },
      description: 'x',
      context_snapshot: [],
      // A rehydrated approval needs its task budget (reconstructPendingApproval).
      task_budget: BUDGET,
    })
    expect(sessionRow(handle, conv.id).state).toBe(ConversationState.AwaitingApproval)
    expect(pendingRows(handle)).toBe(1)
    return conv.id
  }

  function sessionRow(handle: StoreHandle, id: string): SessionRow {
    const row = handle.worker.db
      .prepare('SELECT state, ended_at, end_reason, active_task_id FROM sessions WHERE id = ?')
      .get(id) as SessionRow | undefined
    if (!row) throw new Error(`session ${id} has no row`)
    return row
  }

  function sessionExists(handle: StoreHandle, id: string): boolean {
    return handle.worker.db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(id) !== undefined
  }

  function messageCount(handle: StoreHandle, id: string): number {
    return (
      handle.worker.db
        .prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?')
        .get(id) as { n: number }
    ).n
  }

  function pendingRows(handle: StoreHandle): number {
    return (
      handle.worker.db.prepare('SELECT COUNT(*) AS n FROM pending_approvals').get() as {
        n: number
      }
    ).n
  }

  /**
   * Runs the retention sweep with a cutoff one hour in the future, repeating
   * the bounded batch until it deletes nothing (as `SessionSearchService`
   * does), and returns the totals.
   */
  async function sweepWithFutureCutoff(
    handle: StoreHandle
  ): Promise<{ messages: number; sessions: number }> {
    const cutoffEpoch = Date.now() / 1000 + 3600
    const totals = { messages: 0, sessions: 0 }
    for (;;) {
      const batch = await handle.persistQueue.enqueueSync<{
        deleted_messages: number
        deleted_sessions: number
      }>({ kind: 'sweep_closed_sessions', cutoffEpoch, limit: 100 })
      totals.messages += batch.deleted_messages
      totals.sessions += batch.deleted_sessions
      if (batch.deleted_messages === 0 && batch.deleted_sessions === 0) return totals
    }
  }

  /**
   * Asserts the cancelled session kept no end stamp and survives the sweep,
   * with a second, really ended session in the same database as the witness
   * that the sweep ran and deletes stamped sessions.
   */
  async function expectLiveThroughSweep(handle: StoreHandle, sessionId: string): Promise<void> {
    // Witness that the cancel write ran: the pending row is consumed and the
    // in-flight task is cleared in the same transaction.
    expect(pendingRows(handle)).toBe(0)
    expect(sessionRow(handle, sessionId)).toEqual({
      state: ConversationState.Idle,
      ended_at: null,
      end_reason: null,
      active_task_id: null,
    })

    const messagesBefore = messageCount(handle, sessionId)
    expect(messagesBefore).toBeGreaterThan(0)

    const manager = new ConversationManager(handle.store)
    const ended = await manager.getOrCreate(ENDED_KEY)
    await expect(
      handle.store.endObsoleteApprovalSession({
        sessionKey: ENDED_KEY,
        sessionId: ended.id,
        endReason: 'identity_revoked',
      })
    ).resolves.toEqual({ ended: true, sessionId: ended.id })
    expect(sessionRow(handle, ended.id).end_reason).toBe('identity_revoked')

    const totals = await sweepWithFutureCutoff(handle)

    // Witness that the sweep ran and deletes an ended session.
    expect(totals.sessions).toBe(1)
    expect(sessionExists(handle, ended.id)).toBe(false)
    // The cancelled session and its messages remain.
    expect(totals.messages).toBe(0)
    expect(sessionExists(handle, sessionId)).toBe(true)
    expect(messageCount(handle, sessionId)).toBe(messagesBefore)
  }

  it('clearPendingApproval: the session is idle with no end stamp and survives the retention sweep', async () => {
    const podA = pod()
    const sessionId = await suspendOnApproval(podA)

    await new ConversationManager(podA.store).clearPendingApproval(SESSION_KEY)

    await expectLiveThroughSweep(podA, sessionId)
  })

  it('cold-start releaseDropped: an approval past its TTL is dropped and the session survives the retention sweep', async () => {
    const podA = pod()
    const sessionId = await suspendOnApproval(podA)
    const podB = await restart(podA)

    const onExpired = vi.fn()
    const rehydrated = await new SqliteColdStartLoader(podB.store, {
      onExpired,
    }).loadPendingApprovals(Date.now() + PAST_PENDING_TTL_MS)

    // Witness that the loader dropped this approval (the path that calls releaseDropped).
    expect(rehydrated).toEqual([])
    expect(onExpired).toHaveBeenCalledTimes(1)
    expect(onExpired.mock.calls[0]![0].request_id).toBe('req-1')
    await expectLiveThroughSweep(podB, sessionId)
  })
})
