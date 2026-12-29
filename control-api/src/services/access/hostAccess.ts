import type { DbClient } from '../../db.js'
import { isCanonicalUuid, isValidK8sName } from './brokerHostBinding.js'

/** The ways a user enters a Host: assigned directly, and through each of their teams. */
export interface HostAccess {
  direct: boolean
  /** Without duplicates, oldest membership first, then by team id. */
  teams: Array<{ teamId: string }>
}

// The whole rule, shared by the two queries below so that they cannot differ:
// who counts as a user, and which grants of theirs count.
const ACTIVE_USER = `users u WHERE u.id = $1::uuid AND u.lifecycle_state = 'active'`
const DIRECT_GRANTS = 'user_agents ua WHERE ua.user_id = u.id'
const TEAM_GRANTS = `team_members tm
             JOIN team_agents ta ON ta.team_id = tm.team_id
            WHERE tm.user_id = u.id
              AND tm.status = 'active'`

// A returned row only means the user is active, not that they have access: never
// decide by row count, `isHostAccessAllowed` is the decision.
// Context membership (`user_contexts`) deliberately does not count: it never
// admits a user to a Host, and counting it would open every Host of a Context
// to all of its members.
// The order is by first join: reactivating a deleted membership keeps its
// `created_at`. It is resolved here because a JS Date drops the microseconds.
export const HOST_ACCESS_SQL = `
  SELECT EXISTS (
           SELECT 1 FROM ${DIRECT_GRANTS} AND ua.agent_name = $2
         ) AS direct,
         ARRAY(
           SELECT tm.team_id::text
             FROM ${TEAM_GRANTS}
              AND ta.agent_name = $2
            ORDER BY tm.created_at, tm.team_id
         ) AS team_ids
    FROM ${ACTIVE_USER}`

/**
 * Every Host the user `$1` enters, one `agent_name` per row without duplicates:
 * for any k8s name, the Host is listed exactly when `isHostAccessAllowed` says
 * so. A query to nest in another one, which must refuse a non-canonical user id
 * itself. It does not authenticate either, and Hosts that no longer exist in
 * Kubernetes are listed too.
 */
export const HOSTS_OF_USER_SQL = `
  SELECT granted.agent_name
    FROM (SELECT u.id FROM ${ACTIVE_USER}) u
   CROSS JOIN LATERAL (
           SELECT ua.agent_name FROM ${DIRECT_GRANTS}
           UNION
           SELECT ta.agent_name FROM ${TEAM_GRANTS}
         ) granted`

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
  const row = result.rows[0] as { direct: boolean; team_ids: string[] } | undefined
  if (!row) return { direct: false, teams: [] }
  return { direct: row.direct, teams: row.team_ids.map(teamId => ({ teamId })) }
}

export function isHostAccessAllowed(access: HostAccess): boolean {
  return access.direct || access.teams.length > 0
}
