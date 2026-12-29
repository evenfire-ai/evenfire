import type { DbClient } from '../../src/db.js'
import { retireDesktopUserInTransaction } from '../../src/services/directory/users.js'
import type { HostAccessState } from '../fixtures/hostAccessModel.js'

/**
 * Writes `state` as rows. Memberships are inserted with an explicit
 * `created_at`, which no production writer accepts; users are retired by the
 * production writer, on behalf of the control admin `operator`, which only a
 * state with retired users needs.
 */
export async function writeHostAccessState(
  db: DbClient,
  state: HostAccessState,
  operator?: string
): Promise<void> {
  for (const user of state.users) {
    await db.query('INSERT INTO users (id, email) VALUES ($1, $2)', [
      user.id,
      `${user.id}@example.test`,
    ])
  }
  for (const teamId of state.teams) {
    await db.query('INSERT INTO teams (id, name) VALUES ($1, $2)', [teamId, teamId])
  }
  for (const m of state.memberships) {
    await db.query(
      `INSERT INTO team_members (team_id, user_id, role, status, created_at)
       VALUES ($1, $2, 'member', $3,
               TIMESTAMPTZ '2026-01-01T00:00:00Z' + $4::bigint * INTERVAL '1 microsecond')`,
      [m.teamId, m.userId, m.status, m.joinedAtUs]
    )
  }
  for (const grant of state.userAgents) {
    await db.query('INSERT INTO user_agents (user_id, agent_name) VALUES ($1, $2)', [
      grant.userId,
      grant.agentName,
    ])
  }
  for (const grant of state.teamAgents) {
    await db.query('INSERT INTO team_agents (team_id, agent_name) VALUES ($1, $2)', [
      grant.teamId,
      grant.agentName,
    ])
  }
  for (const user of state.users.filter(u => u.lifecycle === 'retired')) {
    if (!operator) throw new Error('retiring a user needs an operator')
    await retireDesktopUserInTransaction(db, {
      actor: { kind: 'control_admin', controlAdminId: operator },
      userId: user.id,
      reason: 'host access real-pg',
      idempotencyKey: `retire-${user.id}`,
      requestId: null,
      retainWithoutLinkHistory: true,
    })
  }
}
