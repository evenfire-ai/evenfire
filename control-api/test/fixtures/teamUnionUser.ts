import { randomUUID } from 'node:crypto'
import type { DbClient } from '../../src/db.js'
import { resolveEffectiveUserAccessPolicy } from '../../src/services/access/userAccessRuntimePolicy.js'
import { issueExternalUserSession } from '../../src/services/auth/externalSessionIssuance.js'
import { setTeamAgents } from '../../src/services/directory/agentAccess.js'
import { addMemberToTeam, softDeleteMember } from '../../src/services/directory/membership.js'
import { createTeamForUser } from '../../src/services/directory/teams.js'
import { seedActiveMember } from './contextAllowlist.js'

/** One Host per way of reaching it, for the user `seedTeamUnionUser` creates. */
export const UNION_HOSTS = {
  direct: 'host-direct',
  teamA: 'host-team-a',
  teamB: 'host-team-b',
  bothTeams: 'host-both-teams',
  formerTeam: 'host-former-team',
  none: 'host-none',
} as const
export const ALL_UNION_HOSTS = Object.values(UNION_HOSTS)
export const REACHED_UNION_HOSTS: readonly string[] = [
  UNION_HOSTS.direct,
  UNION_HOSTS.teamA,
  UNION_HOSTS.teamB,
  UNION_HOSTS.bothTeams,
]

export interface TeamUnionUser {
  userId: string
  email: string
  teamA: string
  teamB: string
  teamC: string
}

/**
 * Real-Postgres seed: a user active in teams A and B and removed from team C,
 * with one direct grant, written by the production writers. Requires the
 * suite's db mock to route `pool` and `withTransaction` to the test database.
 */
export async function seedTeamUnionUser(
  db: Pick<DbClient, 'query'>,
  operator: string
): Promise<TeamUnionUser> {
  const userId = await seedActiveMember(db, { agents: [UNION_HOSTS.direct] })
  const owner = await seedActiveMember(db, {})
  const team = async (hosts: string[]) => {
    const { id } = await createTeamForUser(owner, `team-${randomUUID()}`)
    await addMemberToTeam(id, userId, operator)
    await setTeamAgents(id, hosts, operator)
    return id
  }
  const teamA = await team([UNION_HOSTS.teamA, UNION_HOSTS.bothTeams])
  const teamB = await team([UNION_HOSTS.teamB, UNION_HOSTS.bothTeams])
  const teamC = await team([UNION_HOSTS.formerTeam])
  await softDeleteMember(teamC, userId, operator)
  const { rows } = await db.query('SELECT email FROM users WHERE id = $1', [userId])
  return { userId, email: (rows[0] as { email: string }).email, teamA, teamB, teamC }
}

/** The token of a V1 session of `teamId`, from the production issuer. */
export async function issueV1Session(
  user: Pick<TeamUnionUser, 'userId' | 'email'>,
  teamId: string | null
): Promise<string> {
  const { token } = await issueExternalUserSession(
    {
      contract: 'v1',
      userId: user.userId,
      email: user.email,
      teamId,
      role: 'member',
      authenticationMethods: ['pwd'],
    },
    { policy: await resolveEffectiveUserAccessPolicy() }
  )
  return token
}
