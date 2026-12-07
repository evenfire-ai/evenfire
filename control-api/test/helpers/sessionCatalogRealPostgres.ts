import express from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import {
  type CatalogDeleteSessionInput,
  type CatalogEventV1,
  type CatalogSessionInput,
  type PendingConnectV1,
  serializeCatalogEvent,
} from '@clerum/session-catalog-contract'
import { correlationIdMiddleware } from '../../src/middleware/correlationId.js'
import { createMcpHostSessionCatalogRoutes } from '../../src/routes/mcp-host/sessionCatalog.routes.js'
import type { SessionCatalogTitleCryptoConfig } from '../../src/services/sessionCatalog/titleCrypto.js'
import { issueMcpHostAccessJwt } from '../../src/utils/auth/mcpHostJwtToken.js'

export const EVENTS_PATH = '/mcp-host/session-catalog/events'

export const TEST_TITLE_KEY: Extract<SessionCatalogTitleCryptoConfig, { available: true }> = {
  available: true,
  key: Buffer.from('ab'.repeat(32), 'hex'),
  keyVersion: 'v1',
}

export function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

export function quoteIdent(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

export function dbId(): string {
  return randomBytes(12).toString('base64url')
}

export function hostToken(hostRef: string): string {
  return issueMcpHostAccessJwt('mcp-host', 'standalone', [hostRef]).token
}

/**
 * Queries over one throwaway database migrated by the real `initDb`. Each
 * suite creates and drops the database itself. The ingest runs on `runtime`,
 * whose sessions are `control_api_runtime`, so it only has the grants the
 * migration gives that role; `admin` is the migrating owner, used to seed
 * users and read rows back.
 */
export class SessionCatalogDatabase {
  constructor(
    readonly admin: Pool,
    readonly runtime: Pool
  ) {}

  async seedUser(): Promise<string> {
    const id = randomUUID()
    await this.admin.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [
      id,
      `${id}@fixture.test`,
    ])
    return id
  }

  app(titleCrypto: SessionCatalogTitleCryptoConfig = TEST_TITLE_KEY): express.Express {
    const app = express()
    // Mounted first, as in app.ts, so request logs carry the correlationId.
    app.use(correlationIdMiddleware)
    app.use(createMcpHostSessionCatalogRoutes({ pool: this.runtime, titleCrypto }))
    return app
  }

  async host(hostRef: string): Promise<HostState | null> {
    const result = await this.admin.query(
      `SELECT current_db_id, current_epoch_seq::text, last_applied_version::text,
              max_known_version::text, needs_rebuild
         FROM session_catalog_hosts WHERE host_ref = $1`,
      [hostRef]
    )
    const row = result.rows[0]
    if (!row) return null
    return {
      currentDbId: row.current_db_id,
      currentEpochSeq: row.current_epoch_seq === null ? null : Number(row.current_epoch_seq),
      lastAppliedVersion: Number(row.last_applied_version),
      maxKnownVersion: Number(row.max_known_version),
      needsRebuild: row.needs_rebuild,
    }
  }

  // Milliseconds are read with floor, not a cast: a cast rounds, and would
  // hide a stored value that drifted by a fraction of a millisecond.
  async rows(hostRef: string): Promise<CatalogRow[]> {
    const result = await this.admin.query(
      `SELECT user_id::text, chat_id, host_epoch, version::text,
              deleted_at IS NOT NULL AS deleted,
              floor(EXTRACT(EPOCH FROM started_at) * 1000)::bigint::text AS started_ms,
              floor(EXTRACT(EPOCH FROM last_activity_at) * 1000)::bigint::text AS last_activity_ms,
              turn_count, message_count, state, active_task_id, pending_approval,
              title_ct, title_nonce, title_key_version,
              pending_connect_server, pending_connect_request_id
         FROM session_catalog WHERE host_ref = $1 ORDER BY user_id, chat_id`,
      [hostRef]
    )
    return result.rows.map(row => ({
      userId: row.user_id,
      chatId: row.chat_id,
      hostEpoch: row.host_epoch,
      version: Number(row.version),
      deleted: row.deleted,
      startedAtMs: Number(row.started_ms),
      lastActivityAtMs: Number(row.last_activity_ms),
      turnCount: row.turn_count,
      messageCount: row.message_count,
      state: row.state,
      activeTaskId: row.active_task_id,
      pendingApproval: row.pending_approval,
      titleCt: row.title_ct,
      titleNonce: row.title_nonce,
      titleKeyVersion: row.title_key_version,
      pendingConnect:
        row.pending_connect_server === null && row.pending_connect_request_id === null
          ? null
          : {
              mcpServerName: row.pending_connect_server,
              requestId: row.pending_connect_request_id,
            },
    }))
  }

  /** The stored pendingConnect pair of each row of a Host, by chatId. */
  async pendingConnects(
    hostRef: string
  ): Promise<Array<{ chatId: string; server: string | null; requestId: string | null }>> {
    const result = await this.admin.query(
      `SELECT chat_id, pending_connect_server, pending_connect_request_id
         FROM session_catalog WHERE host_ref = $1 ORDER BY chat_id`,
      [hostRef]
    )
    return result.rows.map(row => ({
      chatId: row.chat_id,
      server: row.pending_connect_server,
      requestId: row.pending_connect_request_id,
    }))
  }
}

export type HostState = {
  currentDbId: string | null
  currentEpochSeq: number | null
  lastAppliedVersion: number
  maxKnownVersion: number
  needsRebuild: boolean
}

export type CatalogRow = {
  userId: string
  chatId: string
  hostEpoch: string
  version: number
  deleted: boolean
  startedAtMs: number
  lastActivityAtMs: number
  turnCount: number
  messageCount: number
  state: string | null
  activeTaskId: string | null
  pendingApproval: boolean
  titleCt: Buffer | null
  titleNonce: Buffer | null
  titleKeyVersion: string | null
  pendingConnect: PendingConnectV1 | null
}

export function session(
  base: Pick<CatalogSessionInput, 'userId' | 'hostRef' | 'chatId'> & Partial<CatalogSessionInput>
): CatalogSessionInput {
  return {
    startedAtMs: 1_700_000_000_000,
    lastActivityAtMs: 1_700_000_100_000,
    turnCount: 1,
    messageCount: 2,
    state: null,
    activeTaskId: null,
    pendingApproval: false,
    ...base,
  }
}

export function upsertEvent(version: number, input: CatalogSessionInput): CatalogEventV1 {
  return serializeCatalogEvent({ kind: 'upsert', version, session: input })
}

export function deleteEvent(version: number, input: CatalogDeleteSessionInput): CatalogEventV1 {
  return serializeCatalogEvent({ kind: 'delete', version, session: input })
}

export function postBatch(app: express.Express, body: unknown, token?: string): request.Test {
  const req = request(app).post(EVENTS_PATH)
  if (token !== undefined) req.set('Authorization', `Bearer ${token}`)
  return req.send(body as object)
}
