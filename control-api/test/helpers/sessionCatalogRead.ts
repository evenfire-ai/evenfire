import type { Pool } from 'pg'
import {
  type SessionCatalogItemV1,
  parseSessionCatalogPage,
} from '@clerum/session-catalog-contract'
import {
  type SessionCatalogListRequest,
  listSessionCatalogPage,
} from '../../src/services/sessionCatalog/readService.js'
import type { SessionCatalogTitleCryptoConfig } from '../../src/services/sessionCatalog/titleCrypto.js'
import { TEST_TITLE_KEY } from './sessionCatalogRealPostgres.js'

/** A user grant on a Host, as the admin directory writes it. */
export async function grantUserAgent(admin: Pool, userId: string, hostRef: string): Promise<void> {
  await admin.query(
    `INSERT INTO user_agents (user_id, agent_name) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
    [userId, hostRef]
  )
}

export async function revokeUserAgent(admin: Pool, userId: string, hostRef: string): Promise<void> {
  await admin.query(`DELETE FROM user_agents WHERE user_id = $1 AND agent_name = $2`, [
    userId,
    hostRef,
  ])
}

/**
 * One C7 page through the real read service, round-tripped through the
 * desktop's parser: what the desktop would hold, not what the service built.
 */
export async function readPage(
  pool: Pool,
  request: Partial<SessionCatalogListRequest> & Pick<SessionCatalogListRequest, 'userId'>,
  titleCrypto: SessionCatalogTitleCryptoConfig = TEST_TITLE_KEY
): Promise<{ items: SessionCatalogItemV1[]; nextCursor?: string }> {
  const outcome = await listSessionCatalogPage(
    { teamId: null, agent: null, limit: 50, cursor: null, ...request },
    { pool, titleCrypto }
  )
  if (outcome.kind !== 'page') throw new Error(`C7 read failed: ${outcome.kind}`)
  const parsed = parseSessionCatalogPage(JSON.parse(JSON.stringify(outcome.page)))
  if (!parsed.ok) throw new Error(`not a C7 page: ${parsed.reason}`)
  if (parsed.dropped !== 0) throw new Error(`the desktop parser dropped ${parsed.dropped} items`)
  return parsed.nextCursor === undefined
    ? { items: parsed.items }
    : { items: parsed.items, nextCursor: parsed.nextCursor }
}

/** Every page of a C7 query, in order, following nextCursor as the desktop does. */
export async function readAll(
  pool: Pool,
  request: Partial<SessionCatalogListRequest> & Pick<SessionCatalogListRequest, 'userId'>,
  titleCrypto: SessionCatalogTitleCryptoConfig = TEST_TITLE_KEY
): Promise<SessionCatalogItemV1[]> {
  const items: SessionCatalogItemV1[] = []
  let cursor: string | null = request.cursor ?? null
  for (let page = 0; page < 1_000; page += 1) {
    const result = await readPage(pool, { ...request, cursor }, titleCrypto)
    items.push(...result.items)
    if (result.nextCursor === undefined) return items
    cursor = result.nextCursor
  }
  throw new Error('C7 pagination did not end')
}
