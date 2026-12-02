/**
 * Session catalog test scaffolding. Sessions come from the real producers:
 * the session key from `serializeSessionKey` and the `sessions` row from
 * `ConversationManager` over the SQLite store, with the options the rpc
 * admission path passes. Nothing here hand-builds a `sessions` row.
 */
import type Database from 'better-sqlite3'
import { TaskExecutionBudget } from '../../agent/taskExecutionBudget'
import { ConversationManager } from '../../core/conversation/conversation'
import {
  type StoreHandle,
  makeSqliteStore,
} from '../../core/conversation/persistence/__tests__/testHelpers'
import type { Conversation, PendingApproval } from '../../core/types'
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
  host = HOST
): Promise<{ conv: Conversation; key: string }> {
  const key = rpcSessionKey(userId, chatId, host)
  const conv = await h.manager.getOrCreate(key, {
    userId,
    channelType: 'rpc',
    channelId: host,
    threadId: chatId,
    source: 'rpc',
  })
  await h.handle.persistQueue.drainSessionKey(key)
  return { conv, key }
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
