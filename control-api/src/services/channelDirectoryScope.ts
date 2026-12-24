import { type DbClient, pool } from '../db.js'
import {
  checkCommunicationChannelAccess,
  readCommunicationChannelAccessMode,
} from './communicationChannelAccess.js'
import {
  type ActiveExternalChannelExclusion,
  type ExternalChannelReceivingScope,
  readActiveExclusionsByUser,
} from './externalChannelExclusions.js'

/**
 * The most people with one agent a channel directory answers for. The access
 * rule runs in code over all of them, so the statement needs a bound, and a cut
 * list would report people of the channel as absent.
 */
export const CHANNEL_DIRECTORY_MAX_PEOPLE = 5_000

type CandidateTeam = { id: string; name: string; hasAgent: boolean }

/** An active person who has the agent, with every active team and exclusion of theirs. */
export type ChannelDirectoryCandidate = {
  id: string
  email: string
  name: string | null
  displayName: string | null
  teams: CandidateTeam[]
  exclusions: readonly ActiveExternalChannelExclusion[]
}

/** A person the access rule lets use the channel, with the teams a directory may show. */
export type ChannelDirectoryMember = Omit<ChannelDirectoryCandidate, 'teams' | 'exclusions'> & {
  teams: Array<{ id: string; name: string }>
}

/**
 * Every active person who has the agent, directly or through an active
 * membership of a team that has it: the people for whom
 * `loadCommunicationChannelAccessSubject` finds the agent, read in one
 * statement. `null` when more than `CHANNEL_DIRECTORY_MAX_PEOPLE` have it. Their
 * exclusions come from a second statement.
 */
export async function loadChannelDirectoryCandidates(
  agentName: string,
  db: Pick<DbClient, 'query'> = pool
): Promise<ChannelDirectoryCandidate[] | null> {
  const result = await db.query(
    `WITH holders AS (
       SELECT ua.user_id
         FROM user_agents ua
        WHERE ua.agent_name = $1
        UNION
       SELECT tm.user_id
         FROM team_agents ta
         JOIN team_members tm ON tm.team_id = ta.team_id AND tm.status = 'active'
        WHERE ta.agent_name = $1
     ),
     candidates AS MATERIALIZED (
       SELECT u.id, u.email, u.name
         FROM holders h
         JOIN users u ON u.id = h.user_id AND u.lifecycle_state = 'active'
        LIMIT $2
     ),
     candidate_teams AS (
       SELECT c.id AS user_id,
              json_agg(
                json_build_object(
                  'id', t.id::text,
                  'name', t.name,
                  'hasAgent', ta.team_id IS NOT NULL
                )
              ) AS teams
         FROM candidates c
         JOIN team_members tm ON tm.user_id = c.id AND tm.status = 'active'
         JOIN teams t ON t.id = tm.team_id
    LEFT JOIN team_agents ta ON ta.team_id = t.id AND ta.agent_name = $1
        GROUP BY c.id
     )
     SELECT c.id::text AS id,
            c.email,
            c.name,
            p.display_name AS "displayName",
            COALESCE(ct.teams, '[]'::json) AS teams
       FROM candidates c
  LEFT JOIN profiles p ON p.user_id = c.id
  LEFT JOIN candidate_teams ct ON ct.user_id = c.id`,
    [agentName, CHANNEL_DIRECTORY_MAX_PEOPLE + 1]
  )
  if (result.rows.length > CHANNEL_DIRECTORY_MAX_PEOPLE) return null
  const people = result.rows as Array<Omit<ChannelDirectoryCandidate, 'exclusions'>>
  const exclusions = await readActiveExclusionsByUser(
    db,
    people.map(person => person.id)
  )
  return people.map(person => ({ ...person, exclusions: exclusions.get(person.id) ?? [] }))
}

/**
 * The candidates the channel's access rule includes, for messages that come from
 * `receiving`: the workspace or tenant of the person who asks, since a channel
 * may not say its own. Each person's teams are
 * reduced to the ones that give access to this channel: the listed teams of a
 * `members` channel, the teams that have the agent on a `workspace` channel.
 */
export function selectChannelDirectoryMembers(
  spec: unknown,
  hostRef: string,
  receiving: ExternalChannelReceivingScope,
  candidates: readonly ChannelDirectoryCandidate[]
): ChannelDirectoryMember[] {
  const agentNames = new Set([hostRef])
  const workspaceMode = readCommunicationChannelAccessMode(spec) === 'workspace'
  // On a `members` channel a team is listed when it alone, with no person
  // named, passes the access rule. That keeps one reader of the stored list.
  const teamIncluded = (team: CandidateTeam): boolean =>
    workspaceMode
      ? team.hasAgent
      : checkCommunicationChannelAccess(
          spec,
          { userId: '', agentNames, teamIds: new Set([team.id]), exclusions: [] },
          receiving
        ) === null

  return candidates
    .filter(
      candidate =>
        checkCommunicationChannelAccess(
          spec,
          {
            userId: candidate.id,
            agentNames,
            teamIds: new Set(candidate.teams.map(team => team.id)),
            exclusions: candidate.exclusions,
          },
          receiving
        ) === null
    )
    .map(candidate => ({
      id: candidate.id,
      email: candidate.email,
      name: candidate.name,
      displayName: candidate.displayName,
      teams: candidate.teams.filter(teamIncluded).map(({ id, name }) => ({ id, name })),
    }))
}
