/**
 * Durability of approval decisions across a restart, against a real
 * file-backed SQLite store: what a fresh pod reads back after deny, approve
 * and cancel, and after a decision or a cancel whose write failed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { LoadAllPendingApprovalsRow } from '../../../../db/worker/protocol'
import { logger } from '../../../../logger'
import { ApprovalController } from '../../../extensions/approvalController'
import { DefaultLoopController } from '../../../orchestration/loopConfig'
import { ConversationState } from '../../../types'
import { ConversationManager } from '../../conversation'
import { SqliteColdStartLoader } from '../sqliteColdStartLoader'
import { type StoreHandle, makeSqliteStore } from './testHelpers'

const SESSION_KEY = 'user-a:rpc:agent:default'

describe('approval decisions across a restart', () => {
  let dbPath: string
  const open: StoreHandle[] = []

  beforeEach(() => {
    dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'clerum-decisions-')), 'state.db')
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

  async function suspendOn(manager: ConversationManager, requestId: string, toolName: string) {
    const conv = await manager.getOrCreate(SESSION_KEY)
    await manager.startTurn(conv, 'do it', `task-${requestId}`)
    await manager.suspendForApproval(conv, {
      request_id: requestId,
      tool_name: toolName,
      tool_call_id: `tc-${requestId}`,
      parameters: { path: '/tmp/x' },
      description: 'x',
      context_snapshot: [],
    })
    return conv
  }

  function pendingRows(handle: StoreHandle): number {
    return (
      handle.worker.db.prepare('SELECT COUNT(*) AS n FROM pending_approvals').get() as {
        n: number
      }
    ).n
  }

  it('reloads a denial, its denier, and keeps blocking the tool', async () => {
    const podA = pod()
    const conv = await suspendOn(new ConversationManager(podA.store), 'req-1', 'shell_exec')
    await new ConversationManager(podA.store).deny(conv, { userId: 'user-a' })
    expect(pendingRows(podA)).toBe(0)

    const podB = await restart(podA)
    const reloaded = await new ConversationManager(podB.store).getOrCreate(SESSION_KEY)

    expect(reloaded.state).toBe(ConversationState.Idle)
    expect([...(reloaded.denials?.keys() ?? [])]).toEqual(['shell_exec'])
    expect(reloaded.denials?.get('shell_exec')).toBe('user-a')
    const decision = new ApprovalController(reloaded, new DefaultLoopController()).beforeTool(
      'shell_exec',
      { path: '/tmp/x' },
      'tc-next'
    )
    expect(decision).toMatchObject({ type: 'suspend' })
  })

  it('logs unreadable saved denials and loads the session without them', async () => {
    const podA = pod()
    const conv = await suspendOn(new ConversationManager(podA.store), 'req-1', 'shell_exec')
    await new ConversationManager(podA.store).deny(conv, { userId: 'user-a' })
    podA.worker.db.prepare('UPDATE sessions SET denied_tools = ?').run('{"tool":')

    const podB = await restart(podA)
    const errors = vi.spyOn(logger, 'error')
    const reloaded = await new ConversationManager(podB.store).getOrCreate(SESSION_KEY)

    expect(reloaded.denials?.size ?? 0).toBe(0)
    expect(errors).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'denied_tools_unreadable', sessionId: reloaded.id }),
      expect.any(String)
    )
    errors.mockRestore()
  })

  it('saves an approval that lifts a denial, so it stays lifted after a restart', async () => {
    const podA = pod()
    const manager = new ConversationManager(podA.store)
    const conv = await suspendOn(manager, 'req-1', 'shell_exec')
    await manager.deny(conv, { userId: 'user-a' })
    await manager.startTurn(conv, 'again', 'task-req-2')
    await manager.suspendForApproval(conv, {
      request_id: 'req-2',
      tool_name: 'shell_exec',
      tool_call_id: 'tc-req-2',
      parameters: { path: '/tmp/x' },
      description: 'x',
      context_snapshot: [],
    })
    await manager.approve(conv, false, 'user-a')
    expect(pendingRows(podA)).toBe(0)

    const podB = await restart(podA)
    const reloaded = await new ConversationManager(podB.store).getOrCreate(SESSION_KEY)

    expect(reloaded.denials?.size ?? 0).toBe(0)
    expect(reloaded.denials?.get('shell_exec')).toBeUndefined()
  })

  // Exercises ConversationManager.clearPendingApproval, which has no
  // production caller (kept for tests; its removal is tracked). A real cancel
  // goes through cancelTurn -> persistTurnCancel; for its failed write see
  // 'a cancel whose write fails' > 'consumes the stopped approval and leaves
  // the session idle'.
  it('clearPendingApproval consumes the pending row of a cancelled approval', async () => {
    const podA = pod()
    const manager = new ConversationManager(podA.store)
    await suspendOn(manager, 'req-1', 'shell_exec')
    expect(pendingRows(podA)).toBe(1)

    await manager.clearPendingApproval(SESSION_KEY)

    expect(pendingRows(podA)).toBe(0)
  })

  describe('a decision whose write fails does not come back after a restart', () => {
    function failSessionResolution(handle: StoreHandle) {
      handle.worker.db.exec(`CREATE TRIGGER fail_resolution BEFORE UPDATE OF state ON sessions
        WHEN NEW.state <> 'awaiting_approval'
        BEGIN SELECT RAISE(ABORT, 'injected resolution failure'); END`)
    }

    function sessionState(handle: StoreHandle): string {
      return (handle.worker.db.prepare('SELECT state FROM sessions').get() as { state: string })
        .state
    }

    it('deny', async () => {
      const podA = pod()
      const manager = new ConversationManager(podA.store)
      const conv = await suspendOn(manager, 'req-1', 'shell_exec')
      expect(pendingRows(podA)).toBe(1)
      failSessionResolution(podA)

      await expect(manager.deny(conv, { userId: 'user-a' })).rejects.toThrow(
        'injected resolution failure'
      )
      expect(pendingRows(podA)).toBe(0)

      const podB = await restart(podA)
      expect(await new SqliteColdStartLoader(podB.store).loadPendingApprovals(Date.now())).toEqual(
        []
      )
    })

    // Exercises clearPendingApproval (no production caller; kept for tests, its
    // removal is tracked). The production cancel path is covered by
    // 'a cancel whose write fails' > 'consumes the stopped approval and leaves
    // the session idle'.
    it('cancel through clearPendingApproval', async () => {
      const podA = pod()
      const manager = new ConversationManager(podA.store)
      await suspendOn(manager, 'req-1', 'shell_exec')
      expect(pendingRows(podA)).toBe(1)
      failSessionResolution(podA)

      await manager.clearPendingApproval(SESSION_KEY).catch(() => {})
      // Witness: the injected failure fired (the session never left awaiting).
      expect(sessionState(podA)).toBe('awaiting_approval')
      expect(pendingRows(podA)).toBe(0)

      const podB = await restart(podA)
      expect(await new SqliteColdStartLoader(podB.store).loadPendingApprovals(Date.now())).toEqual(
        []
      )
    })

    it('a failed denial write still leaves an idle, usable session', async () => {
      const podA = pod()
      const manager = new ConversationManager(podA.store)
      const conv = await suspendOn(manager, 'req-1', 'shell_exec')
      podA.worker.db.exec(`CREATE TRIGGER fail_denial BEFORE UPDATE OF denied_tools ON sessions
        BEGIN SELECT RAISE(ABORT, 'injected denial failure'); END`)

      await expect(manager.deny(conv, { userId: 'user-a' })).rejects.toThrow(
        'injected denial failure'
      )
      expect(pendingRows(podA)).toBe(0)
      expect(sessionState(podA)).toBe('idle')

      const podB = await restart(podA)
      const reloaded = await new ConversationManager(podB.store).getOrCreate(SESSION_KEY)
      expect(reloaded.state).toBe(ConversationState.Idle)
      await new ConversationManager(podB.store).startTurn(reloaded, 'next', 'task-next')
    })
  })

  describe('a cancel whose write fails', () => {
    const CANCEL_TEXT = '[Task cancelled by user before completion]'

    // Fails only the cancel boundary (its message insert aborts the whole
    // transaction); the fallback's session update inserts no message.
    function failCancelBoundary(handle: StoreHandle) {
      handle.worker.db.exec(`CREATE TRIGGER fail_cancel_boundary BEFORE INSERT ON messages
        WHEN NEW.content = '${CANCEL_TEXT}'
        BEGIN SELECT RAISE(ABORT, 'injected cancel failure'); END`)
    }

    function sessionRow(handle: StoreHandle) {
      return handle.worker.db.prepare('SELECT state, active_task_id FROM sessions').get()
    }

    function pendingRequestIds(handle: StoreHandle): string[] {
      return (
        handle.worker.db
          .prepare('SELECT request_id FROM pending_approvals ORDER BY request_id')
          .all() as Array<{ request_id: string }>
      ).map(row => row.request_id)
    }

    function cancelMessages(handle: StoreHandle): number {
      return (
        handle.worker.db
          .prepare('SELECT COUNT(*) AS n FROM messages WHERE content = ?')
          .get(CANCEL_TEXT) as { n: number }
      ).n
    }

    // The rows a restart rehydrates (selectPendingApprovalsAll), read through
    // the worker op so the fixture session key's ownership check is not in play.
    async function rehydratableRequestIds(handle: StoreHandle): Promise<string[]> {
      const rows = await handle.persistQueue.enqueueSync<LoadAllPendingApprovalsRow[]>({
        kind: 'load_all_pending_approvals',
      })
      return rows.map(row => row.approval.request_id)
    }

    it('consumes the stopped approval and leaves the session idle', async () => {
      const podA = pod()
      const manager = new ConversationManager(podA.store)
      const conv = await suspendOn(manager, 'req-1', 'shell_exec')
      expect(pendingRows(podA)).toBe(1)
      expect(sessionRow(podA)).toEqual({ state: 'awaiting_approval', active_task_id: 'task-req-1' })
      failCancelBoundary(podA)
      // cancelTurn does not await the store write: take its promise from the store.
      const save = vi.spyOn(podA.store, 'persistTurnCancel')

      manager.cancelTurn(conv, 'task-req-1')

      expect(save).toHaveBeenCalledWith(conv, 'req-1')
      await expect(save.mock.results[0].value).rejects.toThrow('injected cancel failure')
      // Witness: the boundary aborted, so the cancel message was not stored.
      expect(cancelMessages(podA)).toBe(0)
      expect(pendingRows(podA)).toBe(0)
      expect(sessionRow(podA)).toEqual({ state: 'idle', active_task_id: null })

      const podB = await restart(podA)
      expect(await rehydratableRequestIds(podB)).toEqual([])
    })

    it("keeps a turn that started before the failed write settled, and that turn's approval", async () => {
      const podA = pod()
      const manager = new ConversationManager(podA.store)
      const conv = await suspendOn(manager, 'req-1', 'shell_exec')
      expect(pendingRows(podA)).toBe(1)
      failCancelBoundary(podA)
      const save = vi.spyOn(podA.store, 'persistTurnCancel')

      manager.cancelTurn(conv, 'task-req-1')

      expect(save).toHaveBeenCalledWith(conv, 'req-1')
      const cancelOutcome = Promise.resolve(save.mock.results[0].value).then(
        () => 'saved',
        (err: Error) => err.message
      )
      // A queued follow-up starts at once: its start write is chained behind
      // the pending cancel write.
      const followUp = manager.startTurn(conv, 'next', 'task-next')
      expect(await cancelOutcome).toBe('injected cancel failure')
      await followUp
      await manager.suspendForApproval(conv, {
        request_id: 'req-2',
        tool_name: 'shell_exec',
        tool_call_id: 'tc-req-2',
        parameters: { path: '/tmp/y' },
        description: 'y',
        context_snapshot: [],
      })

      expect(cancelMessages(podA)).toBe(0)
      // The stopped approval's row is gone before any restart; the follow-up's
      // approval and task id are kept.
      expect(pendingRequestIds(podA)).toEqual(['req-2'])
      expect(sessionRow(podA)).toEqual({ state: 'awaiting_approval', active_task_id: 'task-next' })
      const podB = await restart(podA)
      expect(await rehydratableRequestIds(podB)).toEqual(['req-2'])
    })

    it("deletes the stopped approval when the next turn's start write fails too", async () => {
      const podA = pod()
      const manager = new ConversationManager(podA.store)
      const conv = await suspendOn(manager, 'req-1', 'shell_exec')
      expect(pendingRows(podA)).toBe(1)
      failCancelBoundary(podA)
      podA.worker.db.exec(`CREATE TRIGGER fail_next_start BEFORE INSERT ON messages
        WHEN NEW.content = 'next'
        BEGIN SELECT RAISE(ABORT, 'injected start failure'); END`)
      const save = vi.spyOn(podA.store, 'persistTurnCancel')

      manager.cancelTurn(conv, 'task-req-1')

      expect(save).toHaveBeenCalledWith(conv, 'req-1')
      const cancelOutcome = Promise.resolve(save.mock.results[0].value).then(
        () => 'saved',
        (err: Error) => err.message
      )
      const followUp = manager.startTurn(conv, 'next', 'task-next').then(
        () => 'started',
        (err: Error) => err.message
      )
      expect(await cancelOutcome).toBe('injected cancel failure')
      expect(await followUp).toBe('injected start failure')

      // Witness: neither write landed, so the stored session still awaits the
      // stopped approval's task.
      expect(cancelMessages(podA)).toBe(0)
      expect(sessionRow(podA)).toEqual({ state: 'awaiting_approval', active_task_id: 'task-req-1' })
      expect(pendingRequestIds(podA)).toEqual([])
      const podB = await restart(podA)
      expect(await rehydratableRequestIds(podB)).toEqual([])
      // The boot reaper takes a session left awaiting with no live approval.
      const reaped = await new SqliteColdStartLoader(
        podB.store
      ).reapExpiredAwaitingApprovalSessions(Date.now())
      expect(reaped.map(session => session.sessionKey)).toEqual([SESSION_KEY])
      expect(sessionRow(podB)).toEqual({ state: 'idle', active_task_id: null })
    })

    it("logs a failed delete of the stopped approval and keeps the cancel write's error", async () => {
      const podA = pod()
      const manager = new ConversationManager(podA.store)
      const conv = await suspendOn(manager, 'req-1', 'shell_exec')
      expect(pendingRows(podA)).toBe(1)
      failCancelBoundary(podA)
      // Fails a delete of the stopped approval's row. The cancel boundary also
      // deletes it, but its message insert aborts that transaction first.
      podA.worker.db.exec(`CREATE TRIGGER fail_stopped_delete BEFORE DELETE ON pending_approvals
        WHEN OLD.request_id = 'req-1'
        BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END`)
      const save = vi.spyOn(podA.store, 'persistTurnCancel')
      const errors = vi.spyOn(logger, 'error')

      manager.cancelTurn(conv, 'task-req-1')

      expect(save).toHaveBeenCalledWith(conv, 'req-1')
      const cancelOutcome = Promise.resolve(save.mock.results[0].value).then(
        () => 'saved',
        (err: Error) => err.message
      )
      const followUp = manager.startTurn(conv, 'next', 'task-next')
      expect(await cancelOutcome).toBe('injected cancel failure')
      await followUp

      const deleteFailures = errors.mock.calls.filter(
        ([, message]) =>
          message === 'Failed to delete a stopped approval after its cancel write failed'
      )
      expect(deleteFailures).toEqual([
        [
          expect.objectContaining({
            err: expect.objectContaining({ message: 'injected delete failure' }),
            requestId: 'req-1',
            sessionId: conv.id,
          }),
          'Failed to delete a stopped approval after its cancel write failed',
        ],
      ])
      // Witness: the delete failed, so the stopped approval's row is still
      // stored; the cancel boundary did not land either.
      expect(pendingRequestIds(podA)).toEqual(['req-1'])
      expect(cancelMessages(podA)).toBe(0)
      // The follow-up's start write landed with its task id.
      expect(sessionRow(podA)).toEqual({ state: 'processing', active_task_id: 'task-next' })
      errors.mockRestore()
    })
  })
})
