import type { DbClient } from '../../db.js'
import { isCanonicalUuid } from './brokerHostBinding.js'
import { reachedByUserSql } from './membershipGrants.js'

/** Every Context the user `$1` reaches, one `context_id` per row without duplicates. */
export const CONTEXTS_OF_USER_SQL = reachedByUserSql({
  user: 'user_contexts',
  team: 'team_contexts',
  resource: 'context_id',
})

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
