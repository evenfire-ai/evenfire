/**
 * `pendingConnect` in the catalog projection (U-C2-connect): it names the
 * first pending approval of the session's active task, as the live host
 * presents it, and only when that row is a `connect_required` suspension.
 * Every op that changes `pending_approvals` re-emits the session, and the
 * rebuild snapshot reads the same projection as the live emission.
 *
 * Every case is checked three ways: the outbox row, the snapshot row, and the
 * real list presenter in its hot mode (what the desktop is shown). Suspensions
 * come from the real producers (`buildConnectRequiredApproval`, the manager and
 * the store's `persistSuspend`) through the real dispatcher.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkEventBinding, validateCatalogEvent } from '@clerum/session-catalog-contract'
import { type Conversation, ConversationState } from '../../core/types'
import type { CatalogOutboxRow, CatalogSnapshotPage } from '../../db/worker/protocol'
import { catalogEventFromOutboxRow } from '../outboxEvent'
import {
  type CatalogHarness,
  HOST,
  type PendingConnectView,
  USER_A,
  approvalFor,
  catalogHarness,
  connectApprovalFor,
  openRpcSession,
  outboxRow,
  presentedPendingConnect,
} from './catalogTestHelpers'

function expectValidEvent(row: CatalogOutboxRow | undefined) {
  expect(row).toBeDefined()
  const result = validateCatalogEvent(catalogEventFromOutboxRow(row!))
  if (!result.ok) throw new Error(`invalid catalog event: ${result.reason}`)
  expect(checkEventBinding(result.event, HOST)).toEqual({ ok: true })
  // Nothing in this file is meant to reach the validator as invalid.
  expect(result.event.pendingConnectDropped).toBeNull()
  return result.event
}

/** `registered_at` has ms resolution: a later suspension must land in a later ms. */
async function nextMillisecond(): Promise<void> {
  const start = Date.now()
  while (Date.now() === start) await new Promise(resolve => setTimeout(resolve, 1))
}

describe('session catalog pendingConnect (C2, U-C2-connect)', () => {
  let h: CatalogHarness

  beforeEach(() => {
    h = catalogHarness()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await h.shutdown()
  })

  const emitted = (conv: Conversation) => expectValidEvent(outboxRow(h.db, conv.id)).pendingConnect

  /** The rebuild reads the same projection: every case is checked against it too. */
  async function snapshotPendingConnect(conv: Conversation): Promise<unknown> {
    const page = await h.handle.persistQueue.enqueueSync<CatalogSnapshotPage>({
      kind: 'catalog_snapshot_page',
      limit: 200,
    })
    const row = page.rows.find(r => r.sessionId === conv.id)
    if (!row) throw new Error(`no snapshot row for ${conv.id}`)
    return (JSON.parse(row.payload) as Record<string, unknown>).pendingConnect
  }

  /** Emission, snapshot and the hot presenter all agree on `expected`. */
  async function expectPendingConnect(
    conv: Conversation,
    key: string,
    expected: PendingConnectView
  ): Promise<void> {
    await h.handle.persistQueue.drain()
    expect(emitted(conv)).toEqual(expected)
    expect(await snapshotPendingConnect(conv)).toEqual(expected)
    expect(await presentedPendingConnect(h, key, USER_A, 'hot')).toEqual(expected)
  }

  async function suspendedSession(chatId: string, approval = connectApprovalFor('github')) {
    const opened = await openRpcSession(h, USER_A, chatId)
    await h.manager.startTurn(opened.conv, 'do it', 'task-1')
    await h.manager.suspendForApproval(opened.conv, approval)
    return { ...opened, approval }
  }

  /**
   * H44: a cancel whose every write fails leaves r1 (task-1) behind while the
   * session is already idle in memory; the next turn (task-2) suspends on r2.
   * r1 is an orphan: nothing resumes it, and the boot reaper prunes it.
   */
  async function orphanBehindActiveTask(chatId: string) {
    const { conv, key, approval: r1 } = await suspendedSession(chatId)
    const failing = vi
      .spyOn(h.handle.persistQueue, 'enqueueSync')
      .mockRejectedValue(new Error('transient store failure'))
    await expect(h.manager.clearPendingApproval(key)).rejects.toThrow('transient store failure')
    failing.mockRestore()
    expect(conv.state).toBe(ConversationState.Idle)

    await h.manager.startTurn(conv, 'again', 'task-2')
    // Processing on task-2: r1 belongs to another task and the session does not await.
    await expectPendingConnect(conv, key, null)
    await nextMillisecond()
    const r2 = connectApprovalFor('jira')
    await h.manager.suspendForApproval(conv, r2)
    return { conv, key, r1, r2 }
  }

  it('a connect_required suspension emits its server and request; approve clears it', async () => {
    const { conv, key, approval } = await suspendedSession('chat-connect-approve')
    expect(expectValidEvent(outboxRow(h.db, conv.id))).toMatchObject({
      state: 'awaiting_approval',
      pendingApproval: true,
    })
    await expectPendingConnect(conv, key, {
      mcpServerName: 'github',
      requestId: approval.request_id,
    })

    // update_session_state with deletePendingRequestId
    await h.manager.approve(conv, false, USER_A)
    await expectPendingConnect(conv, key, null)
  })

  it('delete_pending_approval clears it while the session still awaits', async () => {
    const { conv, key, approval } = await suspendedSession('chat-connect-delete')
    const before = outboxRow(h.db, conv.id)!
    await h.handle.persistQueue.enqueueSync({
      kind: 'delete_pending_approval',
      requestId: approval.request_id,
    })
    expect(outboxRow(h.db, conv.id)!.version).toBeGreaterThan(before.version)
    expect(expectValidEvent(outboxRow(h.db, conv.id))).toMatchObject({
      state: 'awaiting_approval',
      pendingApproval: false,
    })
    // The hot view still holds the card in memory; the catalog follows the store.
    expect(emitted(conv)).toBeNull()
    expect(await snapshotPendingConnect(conv)).toBeNull()
    expect(await presentedPendingConnect(h, key, USER_A, 'cold')).toBeNull()
  })

  it('an ordinary approval carries none', async () => {
    const { conv, key } = await suspendedSession('chat-ordinary', approvalFor('req-ordinary'))
    expect(expectValidEvent(outboxRow(h.db, conv.id)).pendingApproval).toBe(true)
    await expectPendingConnect(conv, key, null)
  })

  it('a renewal (replaceRequestId) moves it to the new request id', async () => {
    const { conv, key, approval } = await suspendedSession('chat-connect-renew')
    // Renewal only applies to rows migration 014 marked as legacy; this is that
    // migration's own statement, scoped to the row.
    h.db
      .prepare("UPDATE pending_approvals SET task_budget = 'legacy' WHERE request_id = ?")
      .run(approval.request_id)
    const renewed = { ...connectApprovalFor('github'), replaces_request_id: approval.request_id }
    await h.handle.store.persistSuspend(conv, renewed)

    expect(renewed.request_id).not.toBe(approval.request_id)
    // Only the renewed row is left, so the store's own view is the reference.
    const expected = { mcpServerName: 'github', requestId: renewed.request_id }
    expect(emitted(conv)).toEqual(expected)
    expect(await snapshotPendingConnect(conv)).toEqual(expected)
    expect(await presentedPendingConnect(h, key, USER_A, 'cold')).toEqual(expected)
  })

  it('only the first pending approval counts: a connect behind an ordinary one shows once that resolves', async () => {
    const { conv, key } = await suspendedSession('chat-two-pendings', approvalFor('req-first'))
    await nextMillisecond()
    const connect = connectApprovalFor('jira')
    await h.handle.store.persistSuspend(conv, connect)
    await expectPendingConnect(conv, key, null)

    await h.handle.persistQueue.enqueueSync({
      kind: 'delete_pending_approval',
      requestId: 'req-first',
    })
    expect(expectValidEvent(outboxRow(h.db, conv.id)).pendingApproval).toBe(true)
    const expected = { mcpServerName: 'jira', requestId: connect.request_id }
    expect(emitted(conv)).toEqual(expected)
    expect(await snapshotPendingConnect(conv)).toEqual(expected)
    expect(await presentedPendingConnect(h, key, USER_A, 'cold')).toEqual(expected)
  })

  // Hardening of the state guard, not a production scenario: the real producer
  // never writes a second pending row for the same task (the extra
  // `persistSuspend` builds it), but it is the only way a row of the active
  // task outlives the wait.
  it('a connect left behind an approved request is not shown while the session is processing', async () => {
    const { conv, key } = await suspendedSession('chat-approved-first', approvalFor('req-first'))
    await nextMillisecond()
    await h.handle.store.persistSuspend(conv, connectApprovalFor('jira'))

    // Approve resumes the same task: the remaining row matches it, but nothing awaits.
    await h.manager.approve(conv, false, USER_A)
    expect(expectValidEvent(outboxRow(h.db, conv.id))).toMatchObject({
      state: 'processing',
      activeTaskId: 'task-1',
      pendingApproval: false,
    })
    await expectPendingConnect(conv, key, null)
  })

  // Hardening of the tie-break, not a production scenario: the real producer
  // never writes a second pending row for the same task (the extra
  // `persistSuspend` builds it). The rows go in against request-id order, so
  // neither insertion order nor a descending tie-break can pass.
  it('two suspensions in the same millisecond are ordered by request id, as the list view orders them', async () => {
    const opened = await openRpcSession(h, USER_A, 'chat-same-ms')
    const { conv, key } = opened
    await h.manager.startTurn(conv, 'do it', 'task-1')
    const connect = connectApprovalFor('github')
    // The producer's request id is a UUID; 'req-…' sorts after any of them.
    expect(connect.request_id < 'req-same-ms').toBe(true)
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
    await h.manager.suspendForApproval(conv, approvalFor('req-same-ms'))
    await h.handle.store.persistSuspend(conv, connect)
    vi.mocked(Date.now).mockRestore()
    const registered = h.db
      .prepare('SELECT DISTINCT registered_at FROM pending_approvals WHERE session_id = ?')
      .all(conv.id)
    expect(registered).toHaveLength(1)

    // The hot view keeps the card the manager suspended on; the store orders by request id.
    const expected = { mcpServerName: 'github', requestId: connect.request_id }
    await h.handle.persistQueue.drain()
    expect(emitted(conv)).toEqual(expected)
    expect(await snapshotPendingConnect(conv)).toEqual(expected)
    expect(await presentedPendingConnect(h, key, USER_A, 'cold')).toEqual(expected)
  })

  it('a server name past the contract bound travels as null, never as a value the validator drops', async () => {
    // The producer takes the name from the manager's sourceRef without a bound.
    const longName = 's'.repeat(254)
    const { conv, key } = await suspendedSession('chat-long-server', connectApprovalFor(longName))
    expect(expectValidEvent(outboxRow(h.db, conv.id)).pendingApproval).toBe(true)
    expect((await presentedPendingConnect(h, key, USER_A, 'hot'))?.mcpServerName).toBe(longName)
    expect(emitted(conv)).toBeNull()
    expect(await snapshotPendingConnect(conv)).toBeNull()
  })

  it('H44: an orphan of an older task is never published, before any restart', async () => {
    const { conv, key, r1, r2 } = await orphanBehindActiveTask('chat-orphan-live')
    expect(expectValidEvent(outboxRow(h.db, conv.id))).toMatchObject({
      state: 'awaiting_approval',
      activeTaskId: 'task-2',
      pendingApproval: true,
    })
    await expectPendingConnect(conv, key, { mcpServerName: 'jira', requestId: r2.request_id })
    // Expected divergence: until the boot reaper prunes it, the cold list view
    // still presents the orphan, which comes first by registration.
    expect(await presentedPendingConnect(h, key, USER_A, 'cold')).toEqual({
      mcpServerName: 'github',
      requestId: r1.request_id,
    })
  })

  it('S4: the boot prune of an orphan re-emits the session, and the cold view catches up', async () => {
    const { conv, key, r2 } = await orphanBehindActiveTask('chat-orphan-first')
    const before = outboxRow(h.db, conv.id)!

    await h.handle.persistQueue.enqueueSync({
      kind: 'reap_awaiting_approval_sessions',
      nowEpoch: Date.now(),
    })

    const after = outboxRow(h.db, conv.id)!
    expect(after.version).toBeGreaterThan(before.version)
    // Not reaped: r2 is live, so the session keeps awaiting.
    expect(expectValidEvent(after)).toMatchObject({
      state: 'awaiting_approval',
      activeTaskId: 'task-2',
      pendingApproval: true,
    })
    const expected = { mcpServerName: 'jira', requestId: r2.request_id }
    await expectPendingConnect(conv, key, expected)
    expect(await presentedPendingConnect(h, key, USER_A, 'cold')).toEqual(expected)
  })

  it('S4 variant: an orphan that was the only row leaves the session reaped without a pendingConnect', async () => {
    const { conv, key } = await suspendedSession('chat-orphan-only')
    // No current producer writes this pair; it stands for a state.db left by
    // an older build or a torn write. Only the column is forced.
    h.db.prepare('UPDATE sessions SET active_task_id = ? WHERE id = ?').run('task-other', conv.id)

    await h.handle.persistQueue.enqueueSync({
      kind: 'reap_awaiting_approval_sessions',
      nowEpoch: Date.now(),
    })
    expect(expectValidEvent(outboxRow(h.db, conv.id))).toMatchObject({
      state: 'idle',
      pendingApproval: false,
    })
    expect(emitted(conv)).toBeNull()
    expect(await snapshotPendingConnect(conv)).toBeNull()
    expect(await presentedPendingConnect(h, key, USER_A, 'cold')).toBeNull()
  })
})
