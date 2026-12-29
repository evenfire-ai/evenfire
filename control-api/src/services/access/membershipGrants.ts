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
