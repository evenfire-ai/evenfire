import type { ContextAccess } from '../../src/services/access/contextAccess.js'
import {
  type HostAccessState,
  SIBLING_HOST,
  UNKNOWN_USER,
  accessRows,
  hostAccessStateArb,
  memberState,
  referenceAccess,
} from './hostAccessModel.js'

/**
 * Reference model of a user's access to a Context: the rule is the one of
 * Hosts, over `user_contexts` and `team_contexts`, without their name filter.
 */
export interface ContextAccessState extends Pick<
  HostAccessState,
  'users' | 'teams' | 'memberships'
> {
  userContexts: Array<{ userId: string; contextId: string }>
  teamContexts: Array<{ teamId: string; contextId: string }>
}

const asContextState = (state: HostAccessState): ContextAccessState => ({
  users: state.users,
  teams: state.teams,
  memberships: state.memberships,
  userContexts: state.userAgents.map(g => ({ userId: g.userId, contextId: g.agentName })),
  teamContexts: state.teamAgents.map(g => ({ teamId: g.teamId, contextId: g.agentName })),
})

export const referenceContextAccess = (
  state: ContextAccessState,
  userId: string,
  contextId: string
): ContextAccess =>
  referenceAccess(state, userId, {
    users: state.userContexts.filter(g => g.contextId === contextId).map(g => g.userId),
    teams: state.teamContexts.filter(g => g.contextId === contextId).map(g => g.teamId),
  })

/** Every Context of `state` that `userId` reaches. */
export function referenceContextsOf(state: ContextAccessState, userId: string): Set<string> {
  const granted = [...state.userContexts, ...state.teamContexts].map(grant => grant.contextId)
  return new Set(
    granted.filter(contextId => {
      const access = referenceContextAccess(state, userId, contextId)
      return access.direct || access.teams.length > 0
    })
  )
}

/** The access of `userId` to every Context of `state` they reach. */
export const referenceContextAccessOf = (
  state: ContextAccessState,
  userId: string
): Map<string, ContextAccess> =>
  new Map(
    [...referenceContextsOf(state, userId)].map(contextId => [
      contextId,
      referenceContextAccess(state, userId, contextId),
    ])
  )

/** What the Context access query returns over `state`; `values` is the user id. */
export const contextAccessQueryResult = (state: ContextAccessState, values: unknown) =>
  accessRows(referenceContextAccessOf(state, String(Array.isArray(values) ? values[0] : '')))

/** One active user, with the Contexts granted directly and those of each team they are active in. */
export const contextMemberState = (...args: Parameters<typeof memberState>): ContextAccessState =>
  asContextState(memberState(...args))

// One of the two Contexts has an id that is not a k8s name: unlike for Hosts, it counts.
const contextIdOf = (hostRef: string) => (hostRef === SIBLING_HOST ? 'Ctx_A' : hostRef)
const renamed = <T extends { contextId: string }>(grants: T[]): T[] =>
  grants.map(grant => ({ ...grant, contextId: contextIdOf(grant.contextId) }))

export const contextAccessStateArb = hostAccessStateArb.map(asContextState).map(state => ({
  ...state,
  userContexts: renamed(state.userContexts),
  teamContexts: renamed(state.teamContexts),
}))

/** Each user of a state, and one it does not have. */
export const contextAccessUsers = (state: ContextAccessState): string[] => [
  ...state.users.map(user => user.id),
  UNKNOWN_USER,
]
