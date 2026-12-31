import { pool, withTransaction } from '../../db.js'
import type { DbClient, DbTransactionClient } from '../../db.js'
import { LegacyAdminAuthorityError } from '../identity/authorityMode.js'
import { currentAuthority } from '../identity/currentAuthority.js'
import type { AdminDeleteTeamResult, CreateTeamForMemberResult, TeamRole } from './types.js'

export async function listTeams(userId: string, currentTeamId: string) {
  const result = await pool.query(
    `SELECT t.id, t.name, tm.role
       FROM team_members tm
       JOIN teams t ON t.id = tm.team_id
       JOIN users u ON u.id = tm.user_id
      WHERE tm.user_id = $1
        AND tm.status = 'active'
        AND u.lifecycle_state = 'active'
      ORDER BY t.created_at ASC`,
    [userId]
  )

  return {
    currentTeamId,
    items: result.rows,
  }
}

export async function listAllTeams() {
  const result = await pool.query(
    `SELECT t.id,
            t.name,
            COUNT(CASE WHEN tm.status = 'active' AND u.lifecycle_state = 'active' THEN 1 END) AS member_count
       FROM teams t
  LEFT JOIN team_members tm ON tm.team_id = t.id
  LEFT JOIN users u ON u.id = tm.user_id
   GROUP BY t.id, t.name
   ORDER BY t.name ASC`
  )

  return result.rows.map(row => ({
    id: String((row as { id: string }).id),
    name: String((row as { name: string }).name),
    memberCount: Number((row as { member_count: string | number }).member_count || 0),
  }))
}

export async function getTeamById(teamId: string) {
  const result = await pool.query(
    `SELECT id, name
       FROM teams
      WHERE id = $1
      LIMIT 1`,
    [teamId]
  )
  return (result.rows[0] as { id: string; name: string } | undefined) || null
}

export async function getCurrentTeam(
  userId: string,
  teamId: string,
  db: Pick<DbClient, 'query'> = pool
) {
  const result = await db.query(
    `SELECT t.id, t.name, tm.role
       FROM teams t
       JOIN team_members tm ON tm.team_id = t.id
       JOIN users u ON u.id = tm.user_id
      WHERE tm.user_id = $1
        AND tm.team_id = $2
        AND tm.status = 'active'
        AND u.lifecycle_state = 'active'
      LIMIT 1`,
    [userId, teamId]
  )
  return (result.rows[0] as { id: string; name: string; role: TeamRole } | undefined) || null
}

export async function createTeam(name: string) {
  const team = await pool.query(`INSERT INTO teams(name) VALUES($1) RETURNING id, name`, [name])
  return team.rows[0] as { id: string; name: string }
}

export async function createTeamForUser(userId: string | undefined, name: string) {
  const team = await createTeam(name)

  if (userId) {
    await pool.query(
      `INSERT INTO team_members(team_id, user_id, role, status)
       VALUES($1, $2, 'admin', 'active')`,
      [team.id, userId]
    )
  }

  return team
}

/**
 * createTeam in the transaction of the caller. Only the route for administrators
 * calls it, which has compared their proof in that transaction: nothing here asks
 * who creates the team.
 */
export async function createTeamInTransaction(db: DbTransactionClient, name: string) {
  const team = await db.query(`INSERT INTO teams(name) VALUES($1) RETURNING id, name`, [name])
  return team.rows[0] as { id: string; name: string }
}

/**
 * Creates the team that a member asks for, with the member as its admin. With
 * unified accounts only administrators create teams, in Control UI. A member
 * session is not an administrator session, so it is refused also when the member
 * is a designated administrator.
 *
 * The authority is read in the transaction that writes, and keeps ACCESS SHARE on
 * identity_authority until its end. A command that changes the record locks that
 * table first (see assertProtectedAdmin): a creation either ends before the
 * change, or waits for it and sees the new record.
 *
 * createTeamForUser has no such check. Only tests call it: it is the writer of
 * earlier releases, which has to work on the current schema.
 */
export async function createTeamForMember(
  userId: string,
  name: string
): Promise<CreateTeamForMemberResult> {
  return withTransaction(async db => {
    const authority = await currentAuthority(db)
    if (authority.mode === 'unverifiable') {
      throw new LegacyAdminAuthorityError('authority_unverifiable')
    }
    if (authority.mode !== 'legacy') return { error: 'team_creation_requires_administrator' }

    const created = await db.query(`INSERT INTO teams(name) VALUES($1) RETURNING id, name`, [name])
    const team = created.rows[0] as { id: string; name: string }
    await db.query(
      `INSERT INTO team_members(team_id, user_id, role, status)
       VALUES($1, $2, 'admin', 'active')`,
      [team.id, userId]
    )
    return team
  })
}

export async function renameTeam(teamId: string, name: string, db: DbClient = pool) {
  const updated = await db.query(
    `UPDATE teams
        SET name = $2
      WHERE id = $1
    RETURNING id, name`,
    [teamId, name]
  )
  return (updated.rows[0] as { id: string; name: string } | undefined) || null
}

/**
 * Hard-delete an empty team and all dependent rows (CASCADE from schema: invitations,
 * team_contexts, team_agents, team_members). Active memberships of active users block
 * deletion; a row that an earlier release left active for a retired user does not.
 *
 * Somebody who was removed can be added again at the same time. Their row exists, so
 * the addition does not wait for the team, and nobody sees it before it is committed.
 * In the transaction of a caller (`db`) the rows of all members are therefore locked,
 * and then asked again. Not before the first question: a member who invites somebody
 * locks their own row and then needs the team, which would be a deadlock.
 *
 * The DELETE locks the same rows, and first of all in a database that initDb has
 * created. Restored from a dump, it begins with the invitations. There somebody who
 * was removed and accepts an invitation to the team at that moment can be a deadlock.
 */
export async function adminDeleteTeam(
  teamId: string,
  db?: DbTransactionClient
): Promise<AdminDeleteTeamResult> {
  const run = async (tx: DbTransactionClient): Promise<AdminDeleteTeamResult> => {
    const team = await tx.query(`SELECT id FROM teams WHERE id = $1 FOR UPDATE`, [teamId])
    const row = team.rows[0] as { id: string } | undefined
    if (!row) return { error: 'not_found' }

    const hasMembers = async () => {
      const members = await tx.query(
        `SELECT 1
         FROM team_members tm
         JOIN users u ON u.id = tm.user_id
        WHERE tm.team_id = $1
          AND tm.status = 'active'
          AND u.lifecycle_state = 'active'
        LIMIT 1`,
        [teamId]
      )
      return (members.rowCount ?? 0) > 0
    }
    if (await hasMembers()) return { error: 'team_not_empty' }
    if (db) {
      await tx.query(`SELECT 1 FROM team_members WHERE team_id = $1 ORDER BY user_id FOR UPDATE`, [
        teamId,
      ])
      if (await hasMembers()) return { error: 'team_not_empty' }
    }

    const result = await tx.query(`DELETE FROM teams WHERE id = $1 RETURNING id`, [teamId])
    const deleted = result.rows[0] as { id: string } | undefined
    return deleted ? { ok: true, id: String(deleted.id) } : { error: 'not_found' }
  }
  return db ? run(db) : withTransaction(run)
}
