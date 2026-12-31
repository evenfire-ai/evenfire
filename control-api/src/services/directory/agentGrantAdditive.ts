import type { DbClient } from '../../db.js'
import {
  type ControlApiPermissionChange,
  type PermissionOperator,
  appendControlApiPermissionEventsInTransaction,
} from '../tracing/controlApiPermissionEvents.js'

export type AgentGrantSubjects =
  | { kind: 'every_active_user' }
  | { kind: 'listed'; userIds: string[]; teamIds: string[] }

const GRANT_TABLES = {
  user_agents: { subjectKind: 'user', item: 'agent', itemColumn: 'agent_name' },
  team_agents: { subjectKind: 'team', item: 'agent', itemColumn: 'agent_name' },
  user_contexts: { subjectKind: 'user', item: 'context', itemColumn: 'context_id' },
  team_contexts: { subjectKind: 'team', item: 'context', itemColumn: 'context_id' },
} as const

/**
 * Inserts the missing rows of one table and returns one grant per inserted row.
 * Rows go in uuid order whatever the order of the request, so two grants that
 * overlap wait for each other instead of deadlocking.
 */
async function insertMissingGrants(
  db: DbClient,
  table: keyof typeof GRANT_TABLES,
  subjectIds: string[],
  itemRef: string
): Promise<ControlApiPermissionChange[]> {
  if (subjectIds.length === 0) return []
  const { subjectKind, item, itemColumn } = GRANT_TABLES[table]
  const inserted = await db.query(
    `INSERT INTO ${table}(${subjectKind}_id, ${itemColumn})
     SELECT subject.id, $2
       FROM unnest($1::uuid[]) AS subject(id)
   ORDER BY subject.id
         ON CONFLICT (${subjectKind}_id, ${itemColumn}) DO NOTHING
  RETURNING ${subjectKind}_id::text AS subject_id`,
    [subjectIds, itemRef]
  )
  return inserted.rows.map(row => ({
    action: 'grant',
    resourceClass: `${item}_access`,
    resourceRef: `${item}:${itemRef}`,
    subject: { kind: subjectKind, id: (row as { subject_id: string }).subject_id },
  }))
}

async function listActiveUserIds(db: DbClient): Promise<string[]> {
  const result = await db.query(`SELECT id::text AS id FROM users WHERE lifecycle_state = 'active'`)
  return result.rows.map(row => (row as { id: string }).id)
}

/**
 * Gives an agent, and its Host's Context when it has one, to the subjects that
 * lack them. It never removes or rewrites a row. The Context goes to every
 * subject, because a subject can already hold the agent without its Context.
 *
 * `db` is the caller's open transaction. This function takes no table lock and
 * does not check the listed ids: an id that does not exist fails the insert.
 *
 * `detailRef` goes on every event of the call and says what caused the grant
 * when the operator alone does not. With `null` the events carry no such field.
 */
export async function grantAgentAdditively(params: {
  db: DbClient
  agentName: string
  contextRef: string | null
  subjects: AgentGrantSubjects
  operatorSub: PermissionOperator
  detailRef: string | null
}): Promise<{ usersGranted: number; teamsGranted: number }> {
  const { db, agentName, contextRef, subjects, operatorSub, detailRef } = params
  const { userIds, teamIds } =
    subjects.kind === 'listed' ? subjects : { userIds: await listActiveUserIds(db), teamIds: [] }

  const userAgents = await insertMissingGrants(db, 'user_agents', userIds, agentName)
  const teamAgents = await insertMissingGrants(db, 'team_agents', teamIds, agentName)
  const changes = [...userAgents, ...teamAgents]
  if (contextRef !== null) {
    changes.push(
      ...(await insertMissingGrants(db, 'user_contexts', userIds, contextRef)),
      ...(await insertMissingGrants(db, 'team_contexts', teamIds, contextRef))
    )
  }

  await appendControlApiPermissionEventsInTransaction(db, {
    operatorSub,
    changes: detailRef === null ? changes : changes.map(change => ({ ...change, detailRef })),
  })
  return { usersGranted: userAgents.length, teamsGranted: teamAgents.length }
}
