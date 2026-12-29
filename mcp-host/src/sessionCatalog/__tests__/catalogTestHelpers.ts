/**
 * Session catalog test scaffolding. Sessions come from the real producers:
 * the session key from `serializeSessionKey` and the `sessions` row from
 * `ConversationManager` over the SQLite store, with the options the rpc
 * admission path passes. Nothing here hand-builds a `sessions` row.
 */
import type Database from 'better-sqlite3'
import { TaskExecutionBudget } from '../../agent/taskExecutionBudget'
import { ConversationManager } from '../../core/conversation/conversation'
import type { ConversationSessionSummary } from '../../core/conversation/conversationStore'
import {
  type StoreHandle,
  makeSqliteStore,
} from '../../core/conversation/persistence/__tests__/testHelpers'
import { SqliteConversationStore } from '../../core/conversation/persistence/sqliteConversationStore'
import { buildConnectRequiredApproval } from '../../core/extensions/mcpApprovalGateController'
import { type Conversation, ConversationState, type PendingApproval } from '../../core/types'
import { prepareStatements } from '../../db/statements'
import type { CatalogOutboxRow } from '../../db/worker/protocol'
import { serializeSessionKey } from '../../session/types'

export const HOST = 'agent-alpha'
export const USER_A = '6f1c2a34-5b6d-4e7f-8a9b-0c1d2e3f4a5b'
export const USER_B = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'

export interface CatalogHarness {
  handle: StoreHandle
  manager: ConversationManager
  db: Database.Database
  shutdown: () => Promise<void>
}

export function catalogHarness(opts: { dbPath?: string; cacheSize?: number } = {}): CatalogHarness {
  const handle = makeSqliteStore({ dbPath: opts.dbPath, cacheSize: opts.cacheSize ?? 16 })
  return {
    handle,
    manager: new ConversationManager(handle.store),
    db: handle.worker.db,
    shutdown: () => handle.shutdown(),
  }
}

export function rpcSessionKey(userId: string, chatId: string, host = HOST): string {
  return serializeSessionKey({ userId, channelType: 'rpc', channelId: host, threadId: chatId })
}

/** Same options the rpc admission path passes to `getOrCreateDetailed`. */
export async function openRpcSession(
  h: CatalogHarness,
  userId: string,
  chatId: string,
  host = HOST,
  manager = h.manager
): Promise<{ conv: Conversation; key: string }> {
  const key = rpcSessionKey(userId, chatId, host)
  const conv = await manager.getOrCreate(key, {
    userId,
    channelType: 'rpc',
    channelId: host,
    threadId: chatId,
    source: 'rpc',
  })
  await h.handle.persistQueue.drainSessionKey(key)
  return { conv, key }
}

/**
 * An rpc session ended as a state.db written before the end op refused rpc
 * sessions may hold one. The end op can no longer produce it, so the row is
 * ended with the op's own statement. Such a row predates the outbox and has
 * no outbox row: the one its live phase wrote here is acked away.
 */
export async function legacyEndedRpcSession(
  h: CatalogHarness,
  userId: string,
  chatId: string
): Promise<{ conv: Conversation; key: string }> {
  const opened = await openRpcSession(h, userId, chatId)
  await h.manager.startTurn(opened.conv, 'x', `task-${chatId}`)
  await h.manager.completeTurn(opened.conv, 'done')
  await h.handle.persistQueue.drainSessionKey(opened.key)
  const ended = prepareStatements(h.db).endSessionAtomic.run({
    id: opened.conv.id,
    ended_at: Date.now() / 1000,
    end_reason: 'identity_revoked',
  })
  if (ended.changes !== 1) throw new Error(`could not end session ${opened.conv.id}`)
  const live = outboxRow(h.db, opened.conv.id)
  if (live) {
    await h.handle.persistQueue.enqueueSync({
      kind: 'catalog_outbox_ack',
      pairs: [{ sessionId: live.sessionId, version: live.version }],
    })
  }
  return opened
}

/**
 * The chat of a legacy ended session reopened after a restart: a cold store
 * skips the ended row, so the chat gets a new live session next to it.
 */
export async function reopenAfterRestart(
  h: CatalogHarness,
  userId: string,
  chatId: string
): Promise<{ conv: Conversation; key: string }> {
  const cold = new ConversationManager(
    new SqliteConversationStore(h.handle.persistQueue, { cacheSize: 8 })
  )
  return openRpcSession(h, userId, chatId, HOST, cold)
}

/** A channel session, as the channel admission path opens it. */
export async function openChannelSession(
  h: CatalogHarness,
  userId: string,
  channelType: string,
  channelId: string,
  threadId: string
): Promise<{ conv: Conversation; key: string }> {
  const key = serializeSessionKey({ userId, channelType, channelId, threadId })
  const conv = await h.manager.getOrCreate(key, {
    userId,
    channelType,
    channelId,
    threadId,
    source: channelType,
  })
  await h.handle.persistQueue.drainSessionKey(key)
  return { conv, key }
}

/**
 * The budget comes from the real producer (the executor pauses its budget on
 * every suspend): without it a suspended session cannot be reloaded from disk.
 */
export function approvalFor(requestId: string): PendingApproval {
  return {
    task_budget: new TaskExecutionBudget(600_000, 50).pause(),
    request_id: requestId,
    tool_name: 'shell_exec',
    parameters: { command: 'ls' },
    description: 'list files',
    tool_call_id: `tc-${requestId}`,
    context_snapshot: [],
  } as PendingApproval
}

/**
 * A `connect_required` suspension as the tool-use loop builds it after a 401
 * from an oauth mcp-server, with the budget the executor pauses on suspend.
 */
export function connectApprovalFor(mcpServerName: string): PendingApproval {
  return {
    ...buildConnectRequiredApproval(
      { id: `tc-connect-${mcpServerName}`, name: `${mcpServerName}__search`, arguments: {} },
      { mcpServerName }
    ),
    task_budget: new TaskExecutionBudget(600_000, 50).pause(),
  }
}

export type PendingConnectView = { mcpServerName: string; requestId: string } | null

/**
 * What the desktop is shown for one session's pending connect, from the real
 * list presenter. `hot` reads through the process cache, as the live host
 * answers; `cold` uses a fresh store over the same worker, as after a restart
 * before the cache warms up. The cold view presents the first pending row of
 * the session whatever its task, so it still shows an orphan of an older task
 * that the hot view (and the catalog) no longer present.
 */
export async function presentedPendingConnects(
  h: CatalogHarness,
  userId: string,
  mode: 'hot' | 'cold'
): Promise<Map<string, PendingConnectView>> {
  const store =
    mode === 'hot'
      ? h.handle.store
      : new SqliteConversationStore(h.handle.persistQueue, { cacheSize: 8 })
  const summaries = await store.listSessionSummariesByPrefix(`${userId}:rpc:`)
  return new Map(summaries.map(summary => [summary.key, pendingConnectOfSummary(summary)]))
}

/**
 * The hot view keeps an expired card in memory after `sweep_expired` removed
 * its row (the session cannot resolve it any more); the catalog follows the
 * store there. A presented card counts only while its request still exists.
 */
export async function liveHotPendingConnects(
  h: CatalogHarness,
  userIds: readonly string[]
): Promise<Map<string, PendingConnectView>> {
  const live = new Set(
    (
      h.db.prepare('SELECT request_id FROM pending_approvals').all() as Array<{
        request_id: string
      }>
    ).map(row => row.request_id)
  )
  const out = new Map<string, PendingConnectView>()
  for (const userId of userIds) {
    for (const [key, view] of await presentedPendingConnects(h, userId, 'hot')) {
      out.set(key, view && live.has(view.requestId) ? view : null)
    }
  }
  return out
}

export async function presentedPendingConnect(
  h: CatalogHarness,
  key: string,
  userId: string,
  mode: 'hot' | 'cold'
): Promise<PendingConnectView> {
  const presented = await presentedPendingConnects(h, userId, mode)
  if (!presented.has(key)) throw new Error(`session ${key} is not presented`)
  return presented.get(key) ?? null
}

/** The catalog carries the presented card only while it is a connect and the session awaits it. */
function pendingConnectOfSummary(summary: ConversationSessionSummary): PendingConnectView {
  const card = summary.pendingApproval
  if (summary.state !== ConversationState.AwaitingApproval || card?.reason !== 'connect_required') {
    return null
  }
  if (!card.mcpServerName) return null
  return { mcpServerName: card.mcpServerName, requestId: card.request_id }
}

export function outboxRow(db: Database.Database, sessionId: string): CatalogOutboxRow | undefined {
  const row = db
    .prepare(
      'SELECT session_id, version, kind, payload FROM session_catalog_outbox WHERE session_id = ?'
    )
    .get(sessionId) as
    | { session_id: string; version: number; kind: 'upsert' | 'delete'; payload: string }
    | undefined
  return row
    ? { sessionId: row.session_id, version: row.version, kind: row.kind, payload: row.payload }
    : undefined
}

export function outboxPayload(db: Database.Database, sessionId: string): Record<string, unknown> {
  const row = outboxRow(db, sessionId)
  if (!row) throw new Error(`no outbox row for ${sessionId}`)
  return JSON.parse(row.payload) as Record<string, unknown>
}

export function nextVersion(db: Database.Database): number {
  return (
    db.prepare('SELECT next_version FROM catalog_meta WHERE id = 1').get() as {
      next_version: number
    }
  ).next_version
}

export function outboxCount(db: Database.Database): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM session_catalog_outbox').get() as { n: number }).n
}
