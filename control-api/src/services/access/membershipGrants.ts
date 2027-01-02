/**
 * The one rule for what a user reaches: while the account is active, what is
 * granted to them directly and to every team they are an active member of. The
 * access queries of Hosts, of Contexts and of workflow recipes are built from
 * these fragments, so neither the resources nor the per-item and listing forms
 * can differ on it.
 *
 * In every fragment `$1` is the user id and `u` the user's row. `$1` is cast to
 * uuid, so the caller must refuse a non-canonical id itself.
 */
export interface GrantTables {
  user: string
  team: string
  /** The column that names the resource, the same in both tables. */
  resource: string
}

export const ACTIVE_USER = `users u WHERE u.id = $1::uuid AND u.lifecycle_state = 'active'`

export const directGrants = ({ user }: Pick<GrantTables, 'user'>) =>
  `${user} direct WHERE direct.user_id = u.id`

export const teamGrants = ({ team }: Pick<GrantTables, 'team'>) => `team_members tm
             JOIN ${team} via_team ON via_team.team_id = tm.team_id
            WHERE tm.user_id = u.id
              AND tm.status = 'active'`

/** Every resource the user reaches, one per row without duplicates. */
export const reachedByUserSql = (tables: GrantTables) => `
  SELECT granted.${tables.resource}
    FROM (SELECT u.id FROM ${ACTIVE_USER}) u
   CROSS JOIN LATERAL (
           SELECT direct.${tables.resource} FROM ${directGrants(tables)}
           UNION
           SELECT via_team.${tables.resource} FROM ${teamGrants(tables)}
         ) granted`

/** The ways a user reaches one resource: granted directly, and through each of their teams. */
export interface GrantedAccess {
  direct: boolean
  /** Without duplicates, oldest membership first, then by team id. */
  teams: Array<{ teamId: string }>
}

/** Whether the user reaches the resource at all. */
export const isAccessAllowed = (access: GrantedAccess): boolean =>
  access.direct || access.teams.length > 0

export interface GrantedAccessRow {
  resource: string
  direct: boolean
  team_ids: string[]
}

export const toGrantedAccess = (row: GrantedAccessRow): GrantedAccess => ({
  direct: row.direct,
  teams: row.team_ids.map(teamId => ({ teamId })),
})

/**
 * How the user reaches each resource, one `GrantedAccessRow` per resource
 * reached. `onlyResource` narrows both branches with one more condition on the
 * grants table whose alias it receives.
 *
 * The order is by first join: reactivating a deleted membership keeps its
 * `created_at`. It is resolved here because a JS Date drops the microseconds.
 */
export const accessByResourceSql = (
  tables: GrantTables,
  onlyResource: (grant: string) => string = () => ''
) => `
  SELECT granted.resource,
         bool_or(granted.team_id IS NULL) AS direct,
         COALESCE(
           array_agg(granted.team_id::text ORDER BY granted.joined_at, granted.team_id)
             FILTER (WHERE granted.team_id IS NOT NULL),
           '{}'
         ) AS team_ids
    FROM (SELECT u.id FROM ${ACTIVE_USER}) u
   CROSS JOIN LATERAL (
           SELECT direct.${tables.resource} AS resource,
                  NULL::uuid AS team_id, NULL::timestamptz AS joined_at
             FROM ${directGrants(tables)}${onlyResource('direct')}
           UNION ALL
           SELECT via_team.${tables.resource}, tm.team_id, tm.created_at
             FROM ${teamGrants(tables)}${onlyResource('via_team')}
         ) granted
   GROUP BY granted.resource`
