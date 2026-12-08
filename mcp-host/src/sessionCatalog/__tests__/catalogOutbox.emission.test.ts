/**
 * Session catalog emission: every worker op that changes list metadata writes
 * the outbox row for its session in the same transaction (U-C2-<op>), a session
 * outside the catalog never does (U-C2-3), and what lands in the outbox is an
 * event the shared contract accepts as is (U-C2-schema).
 *
 * Sessions come from the real store and manager (catalogTestHelpers); the
 * boot-only ops (reapers, sweeps) and the ops without a production caller run
 * through the real dispatcher via the persist queue.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkEventBinding, validateCatalogEvent } from '@clerum/session-catalog-contract'
import { ConversationState } from '../../core/types'
import { prepareStatements } from '../../db/statements'
import type { CatalogOutboxRow, MessageRow } from '../../db/worker/protocol'
import { catalogEventFromOutboxRow } from '../outboxEvent'
import {
  type CatalogHarness,
  HOST,
  USER_A,
  USER_B,
  approvalFor,
  catalogHarness,
  nextVersion,
  openChannelSession,
  openRpcSession,
  outboxCount,
  outboxPayload,
  outboxRow,
} from './catalogTestHelpers'

/** Every outbox row must pass the contract validator and its binding check. */
function expectValidEvent(row: CatalogOutboxRow | undefined) {
  expect(row).toBeDefined()
  const result = validateCatalogEvent(catalogEventFromOutboxRow(row!))
  if (!result.ok) throw new Error(`invalid catalog event: ${result.reason}`)
  expect(checkEventBinding(result.event, HOST)).toEqual({ ok: true })
  return result.event
}

/** Asks the worker to end a session, as the identity reconcile does; rpc ones are refused. */
async function attemptEnd(
  h: CatalogHarness,
  target: { sessionId: string } | { sessionKey: string }
): Promise<unknown> {
  return h.handle.persistQueue.enqueueSync({
    kind: 'end_obsolete_approval_session',
    ...target,
    endedAt: Date.now() / 1000 - 30 * 24 * 3600,
    endReason: 'identity_revoked',
  })
}

/** The session row and its pending approvals, as stored on disk. */
function storedSession(h: CatalogHarness, sessionId: string) {
  const row = h.db.prepare('SELECT state, ended_at FROM sessions WHERE id = ?').get(sessionId) as
    | { state: string; ended_at: number | null }
    | undefined
  const { n } = h.db
    .prepare('SELECT COUNT(*) AS n FROM pending_approvals WHERE session_id = ?')
    .get(sessionId) as { n: number }
  return { row, pendingApprovals: n }
}

/**
 * An rpc session ended as a state.db written before the end op refused rpc
 * sessions may hold one. The end op can no longer produce it, so the row is
 * ended with the op's own statement; the sweeps still have to tombstone it.
 */
async function legacyEndedRpcSession(h: CatalogHarness, userId: string, chatId: string) {
  const opened = await openRpcSession(h, userId, chatId)
  await h.manager.startTurn(opened.conv, 'x', `task-${chatId}`)
  await h.manager.completeTurn(opened.conv, 'done')
  await h.handle.persistQueue.drainSessionKey(opened.key)
  expect(
    prepareStatements(h.db).endSessionAtomic.run({
      id: opened.conv.id,
      ended_at: Date.now() / 1000,
      end_reason: 'identity_revoked',
    }).changes
  ).toBe(1)
  return opened
}

const REFUSED = { ended: false, sessionId: null, refused: 'rpc_session' }

describe('session catalog emission (C2)', () => {
  let h: CatalogHarness

  beforeEach(() => {
    h = catalogHarness()
  })

  afterEach(async () => {
    await h.shutdown()
  })

  it('U-C2-insert_session: a new rpc session writes an upsert with the first version', async () => {
    expect(nextVersion(h.db)).toBe(1)
    const { conv, key } = await openRpcSession(h, USER_A, 'chat-1')

    const row = outboxRow(h.db, conv.id)
    expect(row).toMatchObject({ kind: 'upsert', version: 1 })
    expect(nextVersion(h.db)).toBe(2)
    const event = expectValidEvent(row)
    expect(event).toMatchObject({
      sessionKey: key,
      hostRef: HOST,
      userId: USER_A,
      chatId: 'chat-1',
      title: null,
      turnCount: 0,
      messageCount: 0,
      state: 'idle',
      activeTaskId: null,
      pendingApproval: false,
    })
  })

  it('U-C2-3: channel sessions, and rpc rows without owner or chat, write nothing and take no version', async () => {
    await openChannelSession(h, USER_A, 'slack', 'T01', 'C01')
    // The legacy 'default' thread maps to a NULL thread_id: not a catalog chat.
    const key = `${USER_A}:rpc:${HOST}:default`
    await h.manager.getOrCreate(key, { userId: USER_A, channelType: 'rpc', source: 'rpc' })
    await h.handle.persistQueue.drainSessionKey(key)

    expect(outboxCount(h.db)).toBe(0)
    expect(nextVersion(h.db)).toBe(1)
  })

  it('U-C2-persist_turn_boundary + update_session_state: a turn moves state, task and counters', async () => {
    const { conv } = await openRpcSession(h, USER_A, 'chat-turn')
    await h.manager.startTurn(conv, 'hello', 'task-1', null, 'First title')
    let event = expectValidEvent(outboxRow(h.db, conv.id))
    expect(event).toMatchObject({
      state: 'processing',
      activeTaskId: 'task-1',
      title: 'First title',
      turnCount: 1,
      messageCount: 1,
    })
    const afterStart = outboxRow(h.db, conv.id)!.version

    await h.manager.completeTurn(conv, 'done')
    event = expectValidEvent(outboxRow(h.db, conv.id))
    expect(outboxRow(h.db, conv.id)!.version).toBeGreaterThan(afterStart)
    expect(event).toMatchObject({ state: 'idle', activeTaskId: null, messageCount: 2 })

    await h.manager.startTurn(conv, 'again', 'task-2')
    const beforeFail = outboxRow(h.db, conv.id)!.version
    await h.manager.failTurn(conv)
    event = expectValidEvent(outboxRow(h.db, conv.id))
    expect(outboxRow(h.db, conv.id)!.version).toBeGreaterThan(beforeFail)
    expect(event).toMatchObject({ state: 'idle', activeTaskId: null })
  })

  it('U-C2-insert_message: a tool call refreshes lastActivityAt under a new version', async () => {
    const { conv, key } = await openRpcSession(h, USER_A, 'chat-tool')
    await h.manager.startTurn(conv, 'run it', 'task-1')
    const before = outboxRow(h.db, conv.id)!
    const lastActivityBefore = (JSON.parse(before.payload) as { lastActivityAt: number })
      .lastActivityAt

    await new Promise(resolve => setTimeout(resolve, 5))
    h.manager.recordToolCall(conv, { name: 'shell_exec', parameters: {}, result: 'ok' })
    await h.handle.persistQueue.drainSessionKey(key)

    const after = outboxRow(h.db, conv.id)!
    expect(after.version).toBeGreaterThan(before.version)
    const event = expectValidEvent(after)
    expect(event.lastActivityAtMs).toBeGreaterThan(lastActivityBefore)
  })

  it('U-C2-update_session_title: a rename is emitted, and an empty title travels absent', async () => {
    const { conv, key } = await openRpcSession(h, USER_A, 'chat-title')
    h.manager.setTitle(conv, 'Renamed')
    await h.handle.persistQueue.drainSessionKey(key)
    expect(expectValidEvent(outboxRow(h.db, conv.id)).title).toBe('Renamed')

    // persistTitle writes `conv.title ?? ''`; '' must not reach the wire.
    h.manager.setTitle(conv, '')
    await h.handle.persistQueue.drainSessionKey(key)
    expect(outboxPayload(h.db, conv.id)).not.toHaveProperty('title')
    expect(expectValidEvent(outboxRow(h.db, conv.id)).title).toBeNull()
  })

  it('U-C2-insert_pending_approval and update_session_state: suspend and approve flip pendingApproval', async () => {
    const { conv } = await openRpcSession(h, USER_A, 'chat-approve')
    await h.manager.startTurn(conv, 'do it', 'task-1')
    await h.manager.suspendForApproval(conv, approvalFor('req-1'))
    expect(expectValidEvent(outboxRow(h.db, conv.id))).toMatchObject({
      state: 'awaiting_approval',
      pendingApproval: true,
      activeTaskId: 'task-1',
    })

    await h.manager.approve(conv, false, USER_A)
    expect(conv.state).toBe(ConversationState.Processing)
    expect(expectValidEvent(outboxRow(h.db, conv.id))).toMatchObject({
      state: 'processing',
      pendingApproval: false,
    })
  })

  it('U-C2-update_session_state: a deny clears the pending and the task', async () => {
    const { conv } = await openRpcSession(h, USER_A, 'chat-deny')
    await h.manager.startTurn(conv, 'do it', 'task-1')
    await h.manager.suspendForApproval(conv, approvalFor('req-deny'))
    await h.manager.deny(conv, { userId: USER_A })
    expect(expectValidEvent(outboxRow(h.db, conv.id))).toMatchObject({
      state: 'idle',
      activeTaskId: null,
      pendingApproval: false,
    })
  })

  it('U-C2-delete_pending_approval: the session of the deleted request is re-emitted', async () => {
    const { conv } = await openRpcSession(h, USER_A, 'chat-del')
    await h.manager.startTurn(conv, 'do it', 'task-1')
    await h.manager.suspendForApproval(conv, approvalFor('req-del'))
    const before = outboxRow(h.db, conv.id)!
    expect(expectValidEvent(before).pendingApproval).toBe(true)

    await h.handle.persistQueue.enqueueSync({
      kind: 'delete_pending_approval',
      requestId: 'req-del',
    })
    const after = outboxRow(h.db, conv.id)!
    expect(after.version).toBeGreaterThan(before.version)
    // Still awaiting, but no pending row: the catalog must not show a phantom.
    expect(expectValidEvent(after)).toMatchObject({
      state: 'awaiting_approval',
      pendingApproval: false,
    })

    // An unknown request emits nothing.
    const versionBefore = nextVersion(h.db)
    await h.handle.persistQueue.enqueueSync({
      kind: 'delete_pending_approval',
      requestId: 'req-missing',
    })
    expect(nextVersion(h.db)).toBe(versionBefore)
  })

  it('U-C2-end_obsolete_approval_session: an rpc session is never ended, so no sweep tombstones its chat', async () => {
    const { conv, key } = await openRpcSession(h, USER_A, 'chat-obsolete')
    await h.manager.startTurn(conv, 'do it', 'task-1')
    await h.manager.suspendForApproval(conv, approvalFor('req-obsolete'))
    const before = outboxRow(h.db, conv.id)!
    expect(expectValidEvent(before).pendingApproval).toBe(true)

    // Both addressing forms the op accepts.
    expect(await attemptEnd(h, { sessionId: conv.id })).toEqual(REFUSED)
    expect(await attemptEnd(h, { sessionKey: key })).toEqual(REFUSED)
    expect(outboxRow(h.db, conv.id)).toEqual(before)
    // The live session keeps its row and its pending approval on disk.
    expect(storedSession(h, conv.id)).toEqual({
      row: { state: 'awaiting_approval', ended_at: null },
      pendingApprovals: 1,
    })

    // A sweep far past any retention window expires the approval but keeps the session.
    const swept = await h.handle.persistQueue.enqueueSync<{ sessions_removed: number }>({
      kind: 'sweep_expired',
      nowEpoch: Date.now() / 1000 + 365 * 24 * 3600,
      ttlSeconds: 1,
    })
    expect(swept.sessions_removed).toBe(0)
    const after = outboxRow(h.db, conv.id)!
    expect(after.kind).toBe('upsert')
    expect(expectValidEvent(after)).toMatchObject({ sessionKey: key, state: 'awaiting_approval' })
    expect(storedSession(h, conv.id).row).toEqual({ state: 'awaiting_approval', ended_at: null })
  })

  it('U-C2-reap_processing_sessions: the boot reaper emits idle for each reaped session', async () => {
    const a = await openRpcSession(h, USER_A, 'chat-reap-1')
    const b = await openRpcSession(h, USER_B, 'chat-reap-2')
    await h.manager.startTurn(a.conv, 'x', 'task-a')
    await h.manager.startTurn(b.conv, 'y', 'task-b')

    await h.handle.persistQueue.enqueueSync({
      kind: 'reap_processing_sessions',
      nowEpoch: Date.now(),
      chunkSize: 1,
    })
    for (const { conv } of [a, b]) {
      expect(expectValidEvent(outboxRow(h.db, conv.id))).toMatchObject({
        state: 'idle',
        activeTaskId: null,
        messageCount: 2,
      })
    }
  })

  it('U-C2-reap_awaiting_approval_sessions: the reaper emits idle without a pending', async () => {
    const { conv } = await openRpcSession(h, USER_A, 'chat-reap-await')
    await h.manager.startTurn(conv, 'x', 'task-1')
    await h.manager.suspendForApproval(conv, approvalFor('req-reap'))

    await h.handle.persistQueue.enqueueSync({
      kind: 'reap_awaiting_approval_sessions',
      nowEpoch: Date.now(),
      includeLive: true,
    })
    expect(expectValidEvent(outboxRow(h.db, conv.id))).toMatchObject({
      state: 'idle',
      activeTaskId: null,
      pendingApproval: false,
    })
  })

  // The prune emits nothing of its own: an awaiting session that loses its only
  // pending row is an orphan, which the same reaper reaps (and emits) in the
  // same transaction.
  it('U-C2-reap_awaiting_approval_sessions: an orphan left by the prune is reaped and emitted', async () => {
    const { conv } = await openRpcSession(h, USER_A, 'chat-prune')
    await h.manager.startTurn(conv, 'x', 'task-1')
    await h.manager.suspendForApproval(conv, approvalFor('req-prune'))
    // The session still awaits, but a different task than its pending row: the
    // reaper prunes that row without reaping the (unexpired) session itself.
    // No current producer writes this pair (persistSuspend binds the pending to
    // the active task); it stands for a state.db left by an older build or a
    // torn write, which the prune exists to repair. Only the column is forced.
    h.db.prepare('UPDATE sessions SET active_task_id = ? WHERE id = ?').run('task-other', conv.id)
    const before = outboxRow(h.db, conv.id)!

    await h.handle.persistQueue.enqueueSync({
      kind: 'reap_awaiting_approval_sessions',
      nowEpoch: Date.now(),
    })
    const after = outboxRow(h.db, conv.id)!
    expect(after.version).toBeGreaterThan(before.version)
    expect(expectValidEvent(after)).toMatchObject({
      state: 'idle',
      activeTaskId: null,
      pendingApproval: false,
    })
  })

  // The reachable leftover: the session went back to idle (the shape the store
  // sends on a failed or cancelled turn) but the pending delete never landed.
  // Its projection already says no pending, so the prune changes nothing.
  it('U-C2-reap_awaiting_approval_sessions: pruning a leftover pending of an idle session emits nothing', async () => {
    const { conv } = await openRpcSession(h, USER_A, 'chat-leftover')
    await h.manager.startTurn(conv, 'x', 'task-1')
    await h.manager.suspendForApproval(conv, approvalFor('req-leftover'))
    await h.handle.persistQueue.enqueueSync({
      kind: 'update_session_state',
      sessionId: conv.id,
      state: 'idle',
      activeTaskId: null,
      activeTraceContext: null,
    })
    const before = outboxRow(h.db, conv.id)!
    expect(expectValidEvent(before)).toMatchObject({ state: 'idle', pendingApproval: false })
    const versionBefore = nextVersion(h.db)
    const pendingRows = () =>
      (
        h.db
          .prepare('SELECT COUNT(*) AS n FROM pending_approvals WHERE session_id = ?')
          .get(conv.id) as { n: number }
      ).n
    expect(pendingRows()).toBe(1)

    await h.handle.persistQueue.enqueueSync({
      kind: 'reap_awaiting_approval_sessions',
      nowEpoch: Date.now(),
    })
    expect(pendingRows()).toBe(0)
    expect(outboxRow(h.db, conv.id)).toEqual(before)
    expect(nextVersion(h.db)).toBe(versionBefore)
  })

  it('U-C2-update_session_counters: emits only for a message count change', async () => {
    const { conv, key } = await openRpcSession(h, USER_A, 'chat-counters')
    const versionBefore = nextVersion(h.db)

    // Production sends only token deltas through this op: no emission.
    h.manager.recordSessionUsage(conv, { input_tokens: 10, output_tokens: 5 })
    await h.handle.persistQueue.drainSessionKey(key)
    expect(nextVersion(h.db)).toBe(versionBefore)

    await h.handle.persistQueue.enqueueSync({
      kind: 'update_session_counters',
      sessionId: conv.id,
      counters: { messageCountDelta: 2 },
    })
    expect(nextVersion(h.db)).toBe(versionBefore + 1)
    expect(expectValidEvent(outboxRow(h.db, conv.id)).messageCount).toBe(2)
  })

  it('U-C2-replace_messages: the recomputed summary is emitted', async () => {
    const { conv } = await openRpcSession(h, USER_A, 'chat-replace')
    const now = Date.now() / 1000
    const message = (ordinal: number, role: MessageRow['role'], turn: number): MessageRow => ({
      session_id: conv.id,
      ordinal,
      role,
      content: 'x',
      content_parts: null,
      tool_call_id: null,
      tool_calls: null,
      tool_name: null,
      timestamp: now,
      token_count: null,
      finish_reason: null,
      spillover_ref: null,
      is_error: 0,
      turn_number: turn,
    })
    await h.handle.persistQueue.enqueueSync({
      kind: 'replace_messages',
      sessionId: conv.id,
      messages: [message(0, 'user', 1), message(1, 'assistant', 1), message(2, 'user', 2)],
    })
    expect(expectValidEvent(outboxRow(h.db, conv.id))).toMatchObject({
      turnCount: 2,
      messageCount: 3,
    })
  })

  it('does not emit for approval mode, prompt hash or model selection writes', async () => {
    const { conv } = await openRpcSession(h, USER_A, 'chat-quiet')
    const versionBefore = nextVersion(h.db)
    await h.handle.store.persistApprovalMode(conv, 'auto')
    await h.handle.persistQueue.enqueueSync({
      kind: 'update_session_prompt_stable_hash',
      sessionId: conv.id,
      stableHash: 'h',
    })
    await h.handle.persistQueue.enqueueSync({
      kind: 'update_session_model_selections',
      sessionId: conv.id,
      provider: 'openai',
      model: 'gpt',
    })
    expect(nextVersion(h.db)).toBe(versionBefore)
  })

  // An rpc session refuses the end (U-C2-end_obsolete_approval_session), so it
  // never carries an end stamp and neither sweep removes it: no tombstone.
  it('U-C2-sweep_expired: an expired pending re-emits; the rpc session is kept', async () => {
    const waiting = await openRpcSession(h, USER_B, 'chat-waiting')
    await h.manager.startTurn(waiting.conv, 'x', 'task-2')
    await h.manager.suspendForApproval(waiting.conv, approvalFor('req-waiting'))
    expect(await attemptEnd(h, { sessionId: waiting.conv.id })).toEqual(REFUSED)
    const before = outboxRow(h.db, waiting.conv.id)!

    const nowEpoch = Date.now() / 1000 + 10 * 24 * 3600
    const result = await h.handle.persistQueue.enqueueSync<{
      approvals_removed: number
      sessions_removed: number
    }>({ kind: 'sweep_expired', nowEpoch, ttlSeconds: 1 })
    expect(result).toEqual({ approvals_removed: 1, sessions_removed: 0 })

    const after = outboxRow(h.db, waiting.conv.id)!
    expect(after.version).toBeGreaterThan(before.version)
    expect(expectValidEvent(after)).toMatchObject({
      state: 'awaiting_approval',
      pendingApproval: false,
    })
  })

  it('U-C2-sweep_closed_sessions: neither pass removes an rpc session or emits for it', async () => {
    const { conv } = await openRpcSession(h, USER_A, 'chat-closed')
    await h.manager.startTurn(conv, 'x', 'task-1')
    await h.manager.suspendForApproval(conv, approvalFor('req-closed'))
    expect(await attemptEnd(h, { sessionId: conv.id })).toEqual(REFUSED)
    const beforeSweep = outboxRow(h.db, conv.id)!
    const cutoffEpoch = Date.now() / 1000 + 365 * 24 * 3600

    for (let pass = 0; pass < 2; pass += 1) {
      const result = await h.handle.persistQueue.enqueueSync<{
        deleted_messages: number
        deleted_sessions: number
      }>({ kind: 'sweep_closed_sessions', cutoffEpoch, limit: 100 })
      expect(result).toEqual({ deleted_messages: 0, deleted_sessions: 0 })
    }
    expect(outboxRow(h.db, conv.id)).toEqual(beforeSweep)
  })

  it('U-C2-sweep_expired: a legacy ended rpc session becomes a delete with both timestamps', async () => {
    const ended = await legacyEndedRpcSession(h, USER_A, 'chat-legacy-expired')
    const startedAtMs = Math.round(ended.conv.created_at.getTime())
    const before = outboxRow(h.db, ended.conv.id)!
    expect(before.kind).toBe('upsert')

    const result = await h.handle.persistQueue.enqueueSync<{
      approvals_removed: number
      sessions_removed: number
    }>({ kind: 'sweep_expired', nowEpoch: Date.now() / 1000 + 10 * 24 * 3600, ttlSeconds: 1 })
    expect(result).toEqual({ approvals_removed: 0, sessions_removed: 1 })

    const deleted = outboxRow(h.db, ended.conv.id)!
    expect(deleted.kind).toBe('delete')
    expect(deleted.version).toBeGreaterThan(before.version)
    const event = expectValidEvent(deleted)
    expect(event.kind).toBe('delete')
    expect(event.startedAtMs).toBe(startedAtMs)
    expect(event.lastActivityAtMs).toBeGreaterThanOrEqual(startedAtMs)
    expect(JSON.parse(deleted.payload)).toEqual({
      hostRef: HOST,
      userId: USER_A,
      chatId: 'chat-legacy-expired',
      sessionKey: ended.key,
      startedAt: event.startedAtMs,
      lastActivityAt: event.lastActivityAtMs,
    })
  })

  it('U-C2-sweep_closed_sessions: a legacy ended rpc session is deleted by the session pass only', async () => {
    const ended = await legacyEndedRpcSession(h, USER_A, 'chat-legacy-closed')
    const beforeSweep = outboxRow(h.db, ended.conv.id)!
    const cutoffEpoch = Date.now() / 1000 + 3600

    const first = await h.handle.persistQueue.enqueueSync<{
      deleted_messages: number
      deleted_sessions: number
    }>({ kind: 'sweep_closed_sessions', cutoffEpoch, limit: 100 })
    expect(first.deleted_messages).toBeGreaterThan(0)
    expect(first.deleted_sessions).toBe(0)
    expect(outboxRow(h.db, ended.conv.id)).toEqual(beforeSweep)

    const second = await h.handle.persistQueue.enqueueSync<{
      deleted_messages: number
      deleted_sessions: number
    }>({ kind: 'sweep_closed_sessions', cutoffEpoch, limit: 100 })
    expect(second).toEqual({ deleted_messages: 0, deleted_sessions: 1 })
    const deleted = outboxRow(h.db, ended.conv.id)!
    expect(deleted.kind).toBe('delete')
    expect(deleted.version).toBeGreaterThan(beforeSweep.version)
    expect(JSON.parse(deleted.payload)).toMatchObject({
      hostRef: HOST,
      userId: USER_A,
      chatId: 'chat-legacy-closed',
      sessionKey: ended.key,
    })
    expectValidEvent(deleted)
  })

  it('U-C2-schema: timestamps are integer ms and pendingApproval a JSON boolean', async () => {
    const { conv } = await openRpcSession(h, USER_A, 'chat-schema')
    const payload = outboxPayload(h.db, conv.id)
    expect(Number.isSafeInteger(payload.startedAt)).toBe(true)
    expect(Number.isSafeInteger(payload.lastActivityAt)).toBe(true)
    expect(payload.startedAt).toBe(conv.created_at.getTime())
    expect(payload.pendingApproval).toBe(false)
    expect(payload.pendingConnect).toBeNull()
    expect(payload).not.toHaveProperty('title')
    expect(payload.activeTaskId).toBeNull()
    expect(Object.keys(payload).sort()).toEqual(
      [
        'activeTaskId',
        'chatId',
        'hostRef',
        'lastActivityAt',
        'messageCount',
        'pendingApproval',
        'pendingConnect',
        'sessionKey',
        'startedAt',
        'state',
        'turnCount',
        'userId',
      ].sort()
    )
  })

  it("U-C2-schema: an empty active task id travels as null, never ''", async () => {
    const { conv, key } = await openRpcSession(h, USER_A, 'chat-empty-task')
    await h.manager.startTurn(conv, 'x', '')
    await h.handle.persistQueue.drainSessionKey(key)
    expect(outboxPayload(h.db, conv.id).activeTaskId).toBeNull()
    expectValidEvent(outboxRow(h.db, conv.id))
  })
})
