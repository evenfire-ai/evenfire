import type { DbClient } from '../../db.js'
import { isCanonicalUuid, isValidK8sName } from './brokerHostBinding.js'
import {
  type GrantTables,
  type GrantedAccess,
  type GrantedAccessRow,
  accessByResourceSql,
  reachedByUserSql,
  toGrantedAccess,
} from './membershipGrants.js'

/** The ways a user enters a Host: assigned directly, and through each of their teams. */
export type HostAccess = GrantedAccess

// Context membership (`user_contexts`) deliberately does not count: it never
// admits a user to a Host, and counting it would open every Host of a Context
// to all of its members.
const HOST_GRANTS: GrantTables = {
  user: 'user_agents',
  team: 'team_agents',
  resource: 'agent_name',
}

export const HOST_ACCESS_SQL = accessByResourceSql(
  HOST_GRANTS,
  grant => ` AND ${grant}.agent_name = $2`
)
export const HOST_ACCESS_OF_USER_SQL = accessByResourceSql(HOST_GRANTS)

/**
 * Every Host the user `$1` enters, one `agent_name` per row without duplicates:
 * for any k8s name, the Host is listed exactly when `isHostAccessAllowed` says
 * so. A query to nest in another one, which must refuse a non-canonical user id
 * itself. It does not authenticate either, and Hosts that no longer exist in
 * Kubernetes are listed too.
 */
export const HOSTS_OF_USER_SQL = reachedByUserSql(HOST_GRANTS)

/**
 * How `userId` enters the Host named `hostRef`. This does not authenticate:
 * the caller must take `userId` from a principal it has already verified.
 *
 * A non-canonical `userId` or a `hostRef` that is not a k8s name is no access,
 * without touching the DB; neither is normalized. Throws on a DB error so the
 * caller decides between fail-closed and fail-open.
 */
export async function resolveHostAccess(
  db: Pick<DbClient, 'query'>,
  userId: string,
  hostRef: string
): Promise<HostAccess> {
  if (!isCanonicalUuid(userId) || !isValidK8sName(hostRef)) return { direct: false, teams: [] }
  const result = await db.query(HOST_ACCESS_SQL, [userId, hostRef])
  const row = result.rows[0] as GrantedAccessRow | undefined
  return row ? toGrantedAccess(row) : { direct: false, teams: [] }
}

/**
 * Every Host `userId` enters, by name, each with the access that
 * `resolveHostAccess` gives for it and under the same conditions. Hosts that no
 * longer exist in Kubernetes are included.
 */
export async function hostAccessOf(
  db: Pick<DbClient, 'query'>,
  userId: string
): Promise<Map<string, HostAccess>> {
  if (!isCanonicalUuid(userId)) return new Map()
  const result = await db.query(HOST_ACCESS_OF_USER_SQL, [userId])
  return new Map(
    (result.rows as GrantedAccessRow[])
      .filter(row => isValidK8sName(row.resource))
      .map(row => [row.resource, toGrantedAccess(row)])
  )
}

export function isHostAccessAllowed(access: HostAccess): boolean {
  return access.direct || access.teams.length > 0
}

/**
 * The Hosts of `access` in the order to read them: the direct ones first. Enough
 * stalled Hosts of the teams would otherwise use up the concurrency and the
 * deadline of the reads before those are asked for.
 */
export const hostsToRead = (access: ReadonlyMap<string, HostAccess>): string[] =>
  [...access]
    .sort(([, a], [, b]) => Number(b.direct) - Number(a.direct))
    .map(([hostRef]) => hostRef)
