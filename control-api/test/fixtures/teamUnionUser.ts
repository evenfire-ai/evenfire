import { randomUUID } from 'node:crypto'
import { config } from '../../src/config.js'
import type { DbClient } from '../../src/db.js'
import type { TeamRole } from '../../src/profileTypes.js'
import { resolveEffectiveUserAccessPolicy } from '../../src/services/access/userAccessRuntimePolicy.js'
import { issueExternalUserSession } from '../../src/services/auth/externalSessionIssuance.js'
import { createUserSession } from '../../src/services/auth/userSessionService.js'
import { setTeamAgents } from '../../src/services/directory/agentAccess.js'
import { setTeamContexts } from '../../src/services/directory/contextAccess.js'
import { addMemberToTeam, softDeleteMember } from '../../src/services/directory/membership.js'
import { createTeamForUser } from '../../src/services/directory/teams.js'
import {
  setTeamWorkflowGrants,
  setWorkflowGrants,
} from '../../src/services/directory/workflowGrants.js'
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

/** The same for Contexts, plus one granted directly that no longer exists in Kubernetes. */
export const UNION_CONTEXTS = {
  direct: 'ctx-direct',
  teamA: 'ctx-team-a',
  teamB: 'ctx-team-b',
  bothTeams: 'ctx-both-teams',
  formerTeam: 'ctx-former-team',
  none: 'ctx-none',
  directButDeleted: 'ctx-deleted',
} as const

/** The same for workflow recipes. */
export const UNION_RECIPES = {
  direct: 'recipe-direct',
  teamA: 'recipe-team-a',
  teamB: 'recipe-team-b',
  bothTeams: 'recipe-both-teams',
  formerTeam: 'recipe-former-team',
  none: 'recipe-none',
  directButDeleted: 'recipe-deleted',
} as const

export interface TeamUnionUser {
  userId: string
  email: string
  teamA: string
  teamB: string
  teamC: string
}

/**
 * Real-Postgres seed: a user active in teams A and B and removed from team C,
 * with direct grants, on Hosts and on Contexts, written by the production writers. Requires the
 * suite's db mock to route `pool` and `withTransaction` to the test database.
 */
export async function seedTeamUnionUser(
  db: Pick<DbClient, 'query'>,
  operator: string
): Promise<TeamUnionUser> {
  const userId = await seedActiveMember(db, {
    agents: [UNION_HOSTS.direct],
    contexts: [UNION_CONTEXTS.direct, UNION_CONTEXTS.directButDeleted],
  })
  const owner = await seedActiveMember(db, {})
  const team = async (hosts: string[], contexts: string[]) => {
    const { id } = await createTeamForUser(owner, `team-${randomUUID()}`)
    await addMemberToTeam(id, userId, operator)
    await setTeamAgents(id, hosts, operator)
    await setTeamContexts(id, contexts, operator)
    return id
  }
  const teamA = await team(
    [UNION_HOSTS.teamA, UNION_HOSTS.bothTeams],
    [UNION_CONTEXTS.teamA, UNION_CONTEXTS.bothTeams]
  )
  const teamB = await team(
    [UNION_HOSTS.teamB, UNION_HOSTS.bothTeams],
    [UNION_CONTEXTS.teamB, UNION_CONTEXTS.bothTeams]
  )
  const teamC = await team([UNION_HOSTS.formerTeam], [UNION_CONTEXTS.formerTeam])
  await softDeleteMember(teamC, userId, operator)
  const { rows } = await db.query('SELECT email FROM users WHERE id = $1', [userId])
  return { userId, email: (rows[0] as { email: string }).email, teamA, teamB, teamC }
}

/**
 * Grants `UNION_RECIPES` to a user of `seedTeamUnionUser` and to their teams, in
 * place of whoever had them.
 */
export async function grantUnionRecipes(user: TeamUnionUser, operator: string): Promise<void> {
  // The writers fail when one call both adds and removes grantees.
  const replacing =
    (set: typeof setWorkflowGrants | typeof setTeamWorkflowGrants) =>
    async (recipe: string, grantees: string[]) => {
      await set(config.sandboxNamespace, recipe, [], operator)
      await set(config.sandboxNamespace, recipe, grantees, operator)
    }
  const grantUser = replacing(setWorkflowGrants)
  const grantTeams = replacing(setTeamWorkflowGrants)
  await grantUser(UNION_RECIPES.direct, [user.userId])
  await grantUser(UNION_RECIPES.directButDeleted, [user.userId])
  await grantTeams(UNION_RECIPES.teamA, [user.teamA])
  await grantTeams(UNION_RECIPES.teamB, [user.teamB])
  await grantTeams(UNION_RECIPES.bothTeams, [user.teamA, user.teamB])
  await grantTeams(UNION_RECIPES.formerTeam, [user.teamC])
}

/** The token of a V1 session of `teamId`, from the production issuer. */
export async function issueV1Session(
  user: Pick<TeamUnionUser, 'userId' | 'email'>,
  teamId: string | null,
  role: TeamRole = 'member'
): Promise<string> {
  const { token } = await issueExternalUserSession(
    {
      contract: 'v1',
      userId: user.userId,
      email: user.email,
      teamId,
      role,
      authenticationMethods: ['pwd'],
    },
    { policy: await resolveEffectiveUserAccessPolicy() }
  )
  return token
}

export async function issueV2Session(
  user: Pick<TeamUnionUser, 'userId' | 'email'>
): Promise<string> {
  const { token } = await createUserSession({
    userId: user.userId,
    email: user.email,
    authenticationMethods: ['pwd'],
  })
  return token
}

/** Every kind of session the user can hold, from the production issuers. */
export const UNION_SESSIONS: Record<string, (user: TeamUnionUser) => Promise<string>> = {
  'a V1 session of team A': user => issueV1Session(user, user.teamA),
  'a V1 session of team B': user => issueV1Session(user, user.teamB),
  'a V1 session of the team they left': user => issueV1Session(user, user.teamC),
  'a V1 session without a team': user => issueV1Session(user, null),
  'a V2 session': issueV2Session,
}
