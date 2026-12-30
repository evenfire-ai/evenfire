import type { DbClient } from '../../db.js'
import { isCanonicalUuid } from './brokerHostBinding.js'
import {
  type GrantTables,
  type GrantedAccess,
  type GrantedAccessRow,
  accessByResourceSql,
  reachedByUserSql,
  toGrantedAccess,
} from './membershipGrants.js'

/** The ways a user reaches a Context: granted directly, and through each of their teams. */
export type ContextAccess = GrantedAccess

const CONTEXT_GRANTS: GrantTables = {
  user: 'user_contexts',
  team: 'team_contexts',
  resource: 'context_id',
}

/** Every Context the user `$1` reaches, one `context_id` per row without duplicates. */
export const CONTEXTS_OF_USER_SQL = reachedByUserSql(CONTEXT_GRANTS)

export const CONTEXT_ACCESS_OF_USER_SQL = accessByResourceSql(CONTEXT_GRANTS)

/**
 * Every Context `userId` reaches, directly or through any of their teams. It
 * does not authenticate: the caller must take `userId` from a principal it has
 * already verified. Contexts that no longer exist in Kubernetes are included.
 *
 * A non-canonical `userId` reaches none, without touching the DB. Throws on a
 * DB error so the caller decides how to fail.
 */
export async function contextsOf(
  db: Pick<DbClient, 'query'>,
  userId: string
): Promise<Set<string>> {
  if (!isCanonicalUuid(userId)) return new Set()
  const result = await db.query(CONTEXTS_OF_USER_SQL, [userId])
  return new Set(result.rows.map(row => (row as { context_id: string }).context_id))
}

/** The Contexts of `contextsOf`, under the same conditions, each with how `userId` reaches it. */
export async function contextAccessOf(
  db: Pick<DbClient, 'query'>,
  userId: string
): Promise<Map<string, ContextAccess>> {
  if (!isCanonicalUuid(userId)) return new Map()
  const result = await db.query(CONTEXT_ACCESS_OF_USER_SQL, [userId])
  return new Map(
    (result.rows as GrantedAccessRow[]).map(row => [row.resource, toGrantedAccess(row)])
  )
}
