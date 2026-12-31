import type { DbClient } from '../../src/db.js'
import { retireDesktopUserInTransaction } from '../../src/services/directory/users.js'
import type { ContextAccessState } from '../fixtures/contextAccessModel.js'
import type { HostAccessState } from '../fixtures/hostAccessModel.js'
import type { WorkflowAccessState } from '../fixtures/workflowAccessModel.js'

type People = Pick<HostAccessState, 'users' | 'teams' | 'memberships'>

// `created_at` is written explicitly, which no production writer accepts.
async function writePeople(db: DbClient, state: People): Promise<void> {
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
}

const GRANTS_OF_A_USER = ['user_agents', 'user_contexts', 'user_workflow_triggers'] as const

/**
 * Retires `userId` and leaves their memberships and grants, as releases before a removal ended
 * them did. An upgrade does not change those rows, so only the state of the account refuses them:
 * after a retirement of today there is nothing left to refuse. `db` must be in a transaction.
 */
export async function retireAsEarlierRelease(
  db: DbClient,
  userId: string,
  operator: string
): Promise<void> {
  const teams = await db.query(
    `SELECT team_id::text AS id FROM team_members WHERE user_id = $1 AND status = 'active'`,
    [userId]
  )
  const grants = new Map<string, unknown[]>()
  for (const table of GRANTS_OF_A_USER) {
    const { rows } = await db.query(
      `SELECT to_jsonb(granted) AS row FROM ${table} granted WHERE user_id = $1`,
      [userId]
    )
    grants.set(
      table,
      rows.map(({ row }: { row: unknown }) => row)
    )
  }
  await retireDesktopUserInTransaction(db, {
    actor: { kind: 'control_admin', controlAdminId: operator },
    userId,
    reason: 'access real-pg',
    idempotencyKey: `retire-${userId}`,
    requestId: null,
    retainWithoutLinkHistory: true,
  })
  await db.query(
    `UPDATE team_members SET status = 'active' WHERE user_id = $1 AND team_id = ANY($2::uuid[])`,
    [userId, teams.rows.map(({ id }: { id: string }) => id)]
  )
  for (const [table, rows] of grants) {
    await db.query(
      `INSERT INTO ${table} SELECT * FROM jsonb_populate_recordset(NULL::${table}, $1::jsonb)`,
      [JSON.stringify(rows)]
    )
  }
}

async function retireUsers(db: DbClient, state: People, operator?: string): Promise<void> {
  for (const user of state.users.filter(u => u.lifecycle === 'retired')) {
    if (!operator) throw new Error('retiring a user needs an operator')
    await retireAsEarlierRelease(db, user.id, operator)
  }
}

/**
 * Writes `state` as rows. Users are retired on behalf of the control admin
 * `operator`, which only a state with retired users needs.
 */
export async function writeHostAccessState(
  db: DbClient,
  state: HostAccessState,
  operator?: string
): Promise<void> {
  await writePeople(db, state)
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
  await retireUsers(db, state, operator)
}

/** As `writeHostAccessState`, for the grants of Contexts. */
export async function writeContextAccessState(
  db: DbClient,
  state: ContextAccessState,
  operator?: string
): Promise<void> {
  await writePeople(db, state)
  for (const grant of state.userContexts) {
    await db.query('INSERT INTO user_contexts (user_id, context_id) VALUES ($1, $2)', [
      grant.userId,
      grant.contextId,
    ])
  }
  for (const grant of state.teamContexts) {
    await db.query('INSERT INTO team_contexts (team_id, context_id) VALUES ($1, $2)', [
      grant.teamId,
      grant.contextId,
    ])
  }
  await retireUsers(db, state, operator)
}

/** As `writeHostAccessState`, for the trigger grants and approval allowlists of recipes. */
export async function writeWorkflowAccessState(
  db: DbClient,
  state: WorkflowAccessState,
  operator?: string
): Promise<void> {
  await writePeople(db, state)
  for (const { userId, recipe } of state.userTriggers) {
    await db.query(
      'INSERT INTO user_workflow_triggers (user_id, recipe_namespace, recipe_name) VALUES ($1, $2, $3)',
      [userId, recipe.namespace, recipe.name]
    )
  }
  for (const { teamId, recipe } of state.teamTriggers) {
    await db.query(
      'INSERT INTO team_workflow_triggers (team_id, recipe_namespace, recipe_name) VALUES ($1, $2, $3)',
      [teamId, recipe.namespace, recipe.name]
    )
  }
  for (const { teamId, recipe } of state.allowedTeams) {
    await db.query(
      'INSERT INTO workflow_recipe_allowed_teams (team_id, recipe_namespace, recipe_name) VALUES ($1, $2, $3)',
      [teamId, recipe.namespace, recipe.name]
    )
  }
  await retireUsers(db, state, operator)
}
