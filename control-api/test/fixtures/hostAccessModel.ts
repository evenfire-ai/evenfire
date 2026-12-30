import fc from 'fast-check'
import type { HostAccess } from '../../src/services/access/hostAccess.js'

/**
 * Reference model of a user's access to a Host, written without the query it
 * checks: the rows of the five tables involved, and the rule over them.
 */
export interface HostAccessState {
  users: Array<{ id: string; lifecycle: 'active' | 'retired' }>
  teams: string[]
  memberships: Array<{
    teamId: string
    userId: string
    status: 'active' | 'deleted'
    /** `created_at` in microseconds, the precision Postgres keeps, from a fixed instant. */
    joinedAtUs: number
  }>
  userAgents: Array<{ userId: string; agentName: string }>
  teamAgents: Array<{ teamId: string; agentName: string }>
}

export const EMPTY_HOST_ACCESS_STATE: HostAccessState = {
  users: [],
  teams: [],
  memberships: [],
  userAgents: [],
  teamAgents: [],
}

/** One active user, with the Hosts granted directly and those of each team they are active in. */
export function memberState(
  userId: string,
  grants: { direct?: string[]; teams?: Record<string, string[]> }
): HostAccessState {
  const teams = Object.entries(grants.teams ?? {})
  return {
    users: [{ id: userId, lifecycle: 'active' }],
    teams: teams.map(([teamId]) => teamId),
    memberships: teams.map(([teamId], index) => ({
      teamId,
      userId,
      status: 'active',
      joinedAtUs: index,
    })),
    userAgents: (grants.direct ?? []).map(agentName => ({ userId, agentName })),
    teamAgents: teams.flatMap(([teamId, hosts]) => hosts.map(agentName => ({ teamId, agentName }))),
  }
}

const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const K8S_LABEL_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/

const isK8sName = (name: string) =>
  name.length <= 253 && name.split('.').every(label => K8S_LABEL_RE.test(label))

const NO_ACCESS: HostAccess = { direct: false, teams: [] }

/**
 * The part of the rule that does not depend on what is granted: how `userId`
 * reaches something granted to the users and the teams of `grantedTo`.
 */
export function referenceAccess(
  state: Pick<HostAccessState, 'users' | 'memberships'>,
  userId: string,
  grantedTo: { users: string[]; teams: string[] }
): HostAccess {
  if (!UUID_RE.test(userId)) return NO_ACCESS
  const id = userId.toLowerCase()
  if (!state.users.some(user => user.id === id && user.lifecycle === 'active')) return NO_ACCESS
  return {
    direct: grantedTo.users.includes(id),
    teams: state.memberships
      .filter(m => m.userId === id && m.status === 'active' && grantedTo.teams.includes(m.teamId))
      .sort((a, b) => a.joinedAtUs - b.joinedAtUs || (a.teamId < b.teamId ? -1 : 1))
      .map(m => ({ teamId: m.teamId })),
  }
}

export function referenceHostAccess(
  state: HostAccessState,
  userId: string,
  hostRef: string
): HostAccess {
  if (!isK8sName(hostRef)) return NO_ACCESS
  return referenceAccess(state, userId, {
    users: state.userAgents.filter(g => g.agentName === hostRef).map(g => g.userId),
    teams: state.teamAgents.filter(g => g.agentName === hostRef).map(g => g.teamId),
  })
}

/** Every Host of `state` that `userId` enters. */
export function referenceHostsOf(state: HostAccessState, userId: string): Set<string> {
  const granted = [...state.userAgents, ...state.teamAgents].map(grant => grant.agentName)
  return new Set(
    granted.filter(hostRef => {
      const access = referenceHostAccess(state, userId, hostRef)
      return access.direct || access.teams.length > 0
    })
  )
}

/** The access of `userId` to every Host of `state` they enter. */
export const referenceHostAccessOf = (
  state: HostAccessState,
  userId: string
): Map<string, HostAccess> =>
  new Map(
    [...referenceHostsOf(state, userId)].map(hostRef => [
      hostRef,
      referenceHostAccess(state, userId, hostRef),
    ])
  )

type AccessRow = { resource: string; direct: boolean; team_ids: string[] }

/** `access` as the rows of an access query, as the driver delivers them. */
export function accessRows(access: Map<string, HostAccess>): {
  rows: AccessRow[]
  rowCount: number
} {
  const rows = [...access].map(([resource, { direct, teams }]) => ({
    resource,
    direct,
    team_ids: teams.map(team => team.teamId),
  }))
  return { rows, rowCount: rows.length }
}

/**
 * What the Host access queries return over `state`: `values` is the user id, and
 * the Host for the query of a single one.
 */
export function hostAccessQueryResult(state: HostAccessState, values: unknown) {
  const [userId, hostRef] = (Array.isArray(values) ? values : []).map(String)
  const access = [...referenceHostAccessOf(state, userId ?? '')]
  return accessRows(new Map(access.filter(([name]) => hostRef === undefined || name === hostRef)))
}

export const HOST = 'agent-host'
export const SIBLING_HOST = 'agent-host-2'
export const HOSTS = [HOST, SIBLING_HOST] as const

// Ties, differences below a millisecond and differences above it.
const joinedAtUsArb = fc.constantFrom(0, 1, 2, 999, 1000, 1001, 5_000_000)

/** Two users, so that access held by one never shows up as the other's. */
export const hostAccessStateArb: fc.Arbitrary<HostAccessState> = fc
  .record({
    userIds: fc.uniqueArray(fc.uuid(), { minLength: 2, maxLength: 2 }),
    teams: fc.uniqueArray(fc.uuid(), { maxLength: 4 }),
  })
  .chain(({ userIds, teams }) =>
    fc.record({
      users: fc.tuple(
        ...userIds.map(id =>
          fc.record({
            id: fc.constant(id),
            lifecycle: fc.constantFrom('active' as const, 'active' as const, 'retired' as const),
          })
        )
      ),
      teams: fc.constant(teams),
      memberships: fc
        .tuple(
          ...userIds.flatMap(userId =>
            teams.map(teamId =>
              fc.option(
                fc.record({
                  teamId: fc.constant(teamId),
                  userId: fc.constant(userId),
                  status: fc.constantFrom('active' as const, 'active' as const, 'deleted' as const),
                  joinedAtUs: joinedAtUsArb,
                }),
                { freq: 5 }
              )
            )
          )
        )
        .map(rows => rows.filter(row => row !== null)),
      userAgents: fc.subarray(
        userIds.flatMap(userId => HOSTS.map(agentName => ({ userId, agentName })))
      ),
      teamAgents: fc.subarray(
        teams.flatMap(teamId => HOSTS.map(agentName => ({ teamId, agentName })))
      ),
    })
  )

const USER = '5b0f0c52-6a0e-4a7e-8a54-0d2f3c9b1e01'
const OTHER_USER = '5b0f0c52-6a0e-4a7e-8a54-0d2f3c9b1e02'
export const UNKNOWN_USER = '5b0f0c52-6a0e-4a7e-8a54-0d2f3c9b1eff'
const TEAM_A = 'a1111111-1111-4111-8111-111111111111'
const TEAM_B = 'b2222222-2222-4222-8222-222222222222'
const TEAM_C = 'c3333333-3333-4333-8333-333333333333'

const member = (
  teamId: string,
  joinedAtUs: number,
  status: 'active' | 'deleted' = 'active',
  userId = USER
) => ({ teamId, userId, status, joinedAtUs })

const caseState = (overrides: Partial<HostAccessState>): HostAccessState => ({
  users: [
    { id: USER, lifecycle: 'active' },
    { id: OTHER_USER, lifecycle: 'active' },
  ],
  teams: [TEAM_A, TEAM_B, TEAM_C],
  memberships: [],
  userAgents: [],
  teamAgents: [TEAM_A, TEAM_B, TEAM_C].map(teamId => ({ teamId, agentName: HOST })),
  ...overrides,
})

const directGrant = { userId: USER, agentName: HOST }
// Entitled both ways, so only the rule under test can take the access away.
const entitled = caseState({ userAgents: [directGrant], memberships: [member(TEAM_A, 0)] })
const MIXED_CASE_HOST = 'Agent-Host'
const entitledToMixedCaseHost = caseState({
  userAgents: [{ userId: USER, agentName: MIXED_CASE_HOST }],
  memberships: [member(TEAM_A, 0)],
  teamAgents: [{ teamId: TEAM_A, agentName: MIXED_CASE_HOST }],
})

export interface HostAccessCase {
  name: string
  state: HostAccessState
  userId: string
  hostRef: string
  expected: HostAccess
  /** False when the input is refused before any query. */
  queries: boolean
}

export const HOST_ACCESS_CASES: HostAccessCase[] = [
  {
    name: 'no grant of any kind',
    state: caseState({}),
    expected: NO_ACCESS,
  },
  {
    name: 'assigned directly',
    state: caseState({ userAgents: [directGrant] }),
    expected: { direct: true, teams: [] },
  },
  {
    name: 'only through a team',
    state: caseState({ memberships: [member(TEAM_B, 0)] }),
    expected: { direct: false, teams: [{ teamId: TEAM_B }] },
  },
  {
    name: 'directly and through a team',
    state: entitled,
    expected: { direct: true, teams: [{ teamId: TEAM_A }] },
  },
  {
    name: 'assigned another Host only',
    state: caseState({
      userAgents: [{ userId: USER, agentName: SIBLING_HOST }],
      memberships: [member(TEAM_A, 0)],
      teamAgents: [{ teamId: TEAM_A, agentName: SIBLING_HOST }],
    }),
    expected: NO_ACCESS,
  },
  {
    name: 'access held by another user',
    state: caseState({
      userAgents: [{ userId: OTHER_USER, agentName: HOST }],
      memberships: [member(TEAM_A, 0, 'active', OTHER_USER)],
    }),
    expected: NO_ACCESS,
  },
  {
    name: 'teams ordered by when the user joined, not by id',
    state: caseState({
      memberships: [member(TEAM_A, 3_000_000), member(TEAM_B, 1_000_000), member(TEAM_C, 0)],
    }),
    expected: {
      direct: false,
      teams: [{ teamId: TEAM_C }, { teamId: TEAM_B }, { teamId: TEAM_A }],
    },
  },
  {
    name: 'memberships one microsecond apart keep their order',
    state: caseState({ memberships: [member(TEAM_A, 1), member(TEAM_B, 0)] }),
    expected: { direct: false, teams: [{ teamId: TEAM_B }, { teamId: TEAM_A }] },
  },
  {
    name: 'memberships of the same instant ordered by team id',
    state: caseState({
      memberships: [member(TEAM_C, 0), member(TEAM_A, 0), member(TEAM_B, 0)],
      teamAgents: [TEAM_C, TEAM_A, TEAM_B].map(teamId => ({ teamId, agentName: HOST })),
    }),
    expected: {
      direct: false,
      teams: [{ teamId: TEAM_A }, { teamId: TEAM_B }, { teamId: TEAM_C }],
    },
  },
  {
    name: 'a deleted membership does not count, the others do',
    state: caseState({ memberships: [member(TEAM_A, 0, 'deleted'), member(TEAM_B, 1)] }),
    expected: { direct: false, teams: [{ teamId: TEAM_B }] },
  },
  {
    name: 'a retired user, assigned directly and through a team',
    state: { ...entitled, users: [{ id: USER, lifecycle: 'retired' as const }] },
    expected: NO_ACCESS,
  },
  {
    name: 'a user that does not exist',
    state: entitled,
    userId: UNKNOWN_USER,
    expected: NO_ACCESS,
  },
  {
    name: 'an upper-case user id is the same user',
    state: entitled,
    userId: USER.toUpperCase(),
    expected: { direct: true, teams: [{ teamId: TEAM_A }] },
  },
  // Postgres accepts the first two spellings as the entitled user's uuid.
  ...[`{${USER}}`, USER.replace(/-/g, ''), 'U024BE7LH', ''].map(userId => ({
    name: `a user id that is not a canonical uuid: ${JSON.stringify(userId)}`,
    state: entitled,
    userId,
    expected: NO_ACCESS,
    queries: false,
  })),
  {
    name: 'a mixed-case Host name, although a grant spells it the same way',
    state: entitledToMixedCaseHost,
    hostRef: MIXED_CASE_HOST,
    expected: NO_ACCESS,
    queries: false,
  },
  ...[`${HOST}\0`, ` ${HOST}`, `${HOST}\n`, `mcp-host/${HOST}`, ''].map(hostRef => ({
    name: `a Host name that is not a k8s name: ${JSON.stringify(hostRef)}`,
    state: entitled,
    hostRef,
    expected: NO_ACCESS,
    queries: false,
  })),
].map(c => ({ userId: USER, hostRef: HOST, queries: true, ...c }))

/** Every question worth asking of a state: each user, and one it does not have, at each Host. */
export function hostAccessQuestions(
  state: HostAccessState
): Array<{ userId: string; hostRef: string }> {
  return [...state.users.map(user => user.id), UNKNOWN_USER].flatMap(userId =>
    HOSTS.map(hostRef => ({ userId, hostRef }))
  )
}
