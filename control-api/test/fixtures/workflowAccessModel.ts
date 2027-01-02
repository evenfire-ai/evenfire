import fc from 'fast-check'
import { config } from '../../src/config.js'
import type { RecipeRef, WorkflowAccess } from '../../src/services/access/workflowAccess.js'
import {
  type HostAccessState,
  UNKNOWN_USER,
  hostAccessStateArb,
  referenceAccess,
} from './hostAccessModel.js'

/**
 * Reference model of a user's access to a workflow recipe, written without the
 * queries it checks: who reaches a grant is the rule of Hosts, and a team also
 * approves a recipe while it is in the recipe's allowlist.
 */
export interface WorkflowAccessState extends Pick<
  HostAccessState,
  'users' | 'teams' | 'memberships'
> {
  userTriggers: Array<{ userId: string; recipe: RecipeRef }>
  teamTriggers: Array<{ teamId: string; recipe: RecipeRef }>
  allowedTeams: Array<{ teamId: string; recipe: RecipeRef }>
}

export const NO_WORKFLOW_ACCESS: WorkflowAccess = { direct: false, teams: [], approvalTeams: [] }

const NAMESPACE = config.sandboxNamespace
export const RECIPE: RecipeRef = { namespace: NAMESPACE, name: 'report' }
export const SIBLING_RECIPE: RecipeRef = { namespace: NAMESPACE, name: 'report-2' }
// Granted like any other, but never reached: recipes live in one namespace and
// their names are k8s names.
const RECIPE_ELSEWHERE: RecipeRef = { namespace: `${NAMESPACE}-other`, name: RECIPE.name }
const MISNAMED_RECIPE: RecipeRef = { namespace: NAMESPACE, name: 'Report' }
export const RECIPES = [RECIPE, SIBLING_RECIPE, RECIPE_ELSEWHERE, MISNAMED_RECIPE] as const

const same = (a: RecipeRef, b: RecipeRef) => a.namespace === b.namespace && a.name === b.name
const canBeReached = (recipe: RecipeRef) => same(recipe, RECIPE) || same(recipe, SIBLING_RECIPE)

function grantedAccess(
  state: WorkflowAccessState,
  userId: string,
  recipe: RecipeRef
): WorkflowAccess {
  const { direct, teams } = referenceAccess(state, userId, {
    users: state.userTriggers.filter(g => same(g.recipe, recipe)).map(g => g.userId),
    teams: state.teamTriggers.filter(g => same(g.recipe, recipe)).map(g => g.teamId),
  })
  const approvers = state.allowedTeams.filter(a => same(a.recipe, recipe)).map(a => a.teamId)
  return { direct, teams, approvalTeams: teams.filter(t => approvers.includes(t.teamId)) }
}

export const referenceWorkflowAccess = (
  state: WorkflowAccessState,
  userId: string,
  recipe: RecipeRef
): WorkflowAccess =>
  canBeReached(recipe) ? grantedAccess(state, userId, recipe) : NO_WORKFLOW_ACCESS

const reached = (access: WorkflowAccess) => access.direct || access.teams.length > 0

/** Every recipe of `state` that `userId` reaches, by `namespace/name`. */
export const referenceWorkflowsOf = (
  state: WorkflowAccessState,
  userId: string
): Map<string, WorkflowAccess> =>
  new Map(
    RECIPES.map(
      recipe =>
        [
          `${recipe.namespace}/${recipe.name}`,
          referenceWorkflowAccess(state, userId, recipe),
        ] as const
    ).filter(([, access]) => reached(access))
  )

/**
 * What the access queries return over `state`, as the driver delivers it: the
 * one of a recipe for `[userId, namespace, name]`, the listing for `[userId]`.
 */
export function workflowAccessQueryResult(state: WorkflowAccessState, values: unknown) {
  const [userId, namespace, name] = (Array.isArray(values) ? values : []).map(String)
  const grants = [...state.userTriggers, ...state.teamTriggers].map(grant => grant.recipe)
  const recipes = grants.filter((recipe, i) => grants.findIndex(r => same(r, recipe)) === i)
  const rows = recipes
    .filter(recipe => namespace === undefined || same(recipe, { namespace, name }))
    .map(recipe => ({ recipe, access: grantedAccess(state, userId, recipe) }))
    .filter(({ access }) => reached(access))
    .map(({ recipe, access }) => ({
      recipe_namespace: recipe.namespace,
      recipe_name: recipe.name,
      direct: access.direct,
      team_ids: access.teams.map(team => team.teamId),
      approval_team_ids: access.approvalTeams.map(team => team.teamId),
    }))
  return { rows, rowCount: rows.length }
}

/** One active user, with the recipes granted directly and those of each team they are active in. */
export function workflowMemberState(
  userId: string,
  grants: { direct?: RecipeRef[]; teams?: Record<string, RecipeRef[]> }
): WorkflowAccessState {
  const teams = Object.entries(grants.teams ?? {})
  return {
    users: [{ id: userId, lifecycle: 'active' }],
    teams: teams.map(([teamId]) => teamId),
    memberships: teams.map(([teamId], joinedAtUs) => ({
      teamId,
      userId,
      status: 'active',
      joinedAtUs,
    })),
    userTriggers: (grants.direct ?? []).map(recipe => ({ userId, recipe })),
    teamTriggers: teams.flatMap(([teamId, recipes]) => recipes.map(recipe => ({ teamId, recipe }))),
    allowedTeams: [],
  }
}

export const workflowAccessStateArb: fc.Arbitrary<WorkflowAccessState> = hostAccessStateArb.chain(
  ({ users, teams, memberships }) => {
    const ofTeams = teams.flatMap(teamId => RECIPES.map(recipe => ({ teamId, recipe })))
    return fc.record({
      users: fc.constant(users),
      teams: fc.constant(teams),
      memberships: fc.constant(memberships),
      userTriggers: fc.subarray(
        users.flatMap(({ id: userId }) => RECIPES.map(recipe => ({ userId, recipe })))
      ),
      teamTriggers: fc.subarray(ofTeams),
      // Also of teams without the grant, which the allowlist does not require.
      allowedTeams: fc.subarray(ofTeams),
    })
  }
)

/** Every question worth asking of a state: each user, and one it does not have, at each recipe. */
export const workflowAccessQuestions = (state: WorkflowAccessState) =>
  workflowAccessUsers(state).flatMap(userId => RECIPES.map(recipe => ({ userId, recipe })))

export const workflowAccessUsers = (state: WorkflowAccessState): string[] => [
  ...state.users.map(user => user.id),
  UNKNOWN_USER,
]

const USER = '5b0f0c52-6a0e-4a7e-8a54-0d2f3c9b1e01'
const OTHER_USER = '5b0f0c52-6a0e-4a7e-8a54-0d2f3c9b1e02'
const TEAM_A = 'a1111111-1111-4111-8111-111111111111'
const TEAM_B = 'b2222222-2222-4222-8222-222222222222'
const TEAM_C = 'c3333333-3333-4333-8333-333333333333'
const TEAMS = [TEAM_A, TEAM_B, TEAM_C]

const member = (
  teamId: string,
  joinedAtUs: number,
  status: 'active' | 'deleted' = 'active',
  userId = USER
) => ({ teamId, userId, status, joinedAtUs })
const ids = (...teamIds: string[]) => teamIds.map(teamId => ({ teamId }))
const forTeams = (teamIds: string[], recipe = RECIPE) => teamIds.map(teamId => ({ teamId, recipe }))

const caseState = (overrides: Partial<WorkflowAccessState>): WorkflowAccessState => ({
  users: [
    { id: USER, lifecycle: 'active' },
    { id: OTHER_USER, lifecycle: 'active' },
  ],
  teams: TEAMS,
  memberships: [],
  userTriggers: [],
  teamTriggers: forTeams(TEAMS),
  allowedTeams: forTeams(TEAMS),
  ...overrides,
})

const directTrigger = { userId: USER, recipe: RECIPE }
// Entitled both ways and to every recipe, so only the rule under test can take the access away.
const entitled = caseState({
  userTriggers: RECIPES.map(recipe => ({ userId: USER, recipe })),
  memberships: [member(TEAM_A, 0)],
  teamTriggers: RECIPES.flatMap(recipe => forTeams([TEAM_A], recipe)),
  allowedTeams: RECIPES.flatMap(recipe => forTeams([TEAM_A], recipe)),
})

export interface WorkflowAccessCase {
  name: string
  state: WorkflowAccessState
  userId: string
  recipe: RecipeRef
  expected: WorkflowAccess
  /** False when the input is refused before any query. */
  queries: boolean
}

export const WORKFLOW_ACCESS_CASES: WorkflowAccessCase[] = [
  { name: 'no grant of any kind', state: caseState({}), expected: NO_WORKFLOW_ACCESS },
  {
    name: 'granted directly',
    state: caseState({ userTriggers: [directTrigger] }),
    expected: { direct: true, teams: [], approvalTeams: [] },
  },
  {
    name: 'only through a team',
    state: caseState({ memberships: [member(TEAM_B, 0)] }),
    expected: { direct: false, teams: ids(TEAM_B), approvalTeams: ids(TEAM_B) },
  },
  {
    name: 'directly and through a team',
    state: entitled,
    expected: { direct: true, teams: ids(TEAM_A), approvalTeams: ids(TEAM_A) },
  },
  {
    name: 'granted other recipes only',
    state: caseState({
      userTriggers: [SIBLING_RECIPE, RECIPE_ELSEWHERE].map(recipe => ({ userId: USER, recipe })),
      memberships: [member(TEAM_A, 0)],
      teamTriggers: [SIBLING_RECIPE, RECIPE_ELSEWHERE].flatMap(r => forTeams([TEAM_A], r)),
    }),
    expected: NO_WORKFLOW_ACCESS,
  },
  {
    name: 'access held by another user',
    state: caseState({
      userTriggers: [{ userId: OTHER_USER, recipe: RECIPE }],
      memberships: [member(TEAM_A, 0, 'active', OTHER_USER)],
    }),
    expected: NO_WORKFLOW_ACCESS,
  },
  {
    name: 'teams ordered by when the user joined, not by id',
    state: caseState({
      memberships: [member(TEAM_A, 3_000_000), member(TEAM_B, 1_000_000), member(TEAM_C, 0)],
      allowedTeams: forTeams([TEAM_A, TEAM_C]),
    }),
    expected: {
      direct: false,
      teams: ids(TEAM_C, TEAM_B, TEAM_A),
      approvalTeams: ids(TEAM_C, TEAM_A),
    },
  },
  {
    name: 'memberships one microsecond apart keep their order',
    state: caseState({ memberships: [member(TEAM_A, 1), member(TEAM_B, 0)] }),
    expected: { direct: false, teams: ids(TEAM_B, TEAM_A), approvalTeams: ids(TEAM_B, TEAM_A) },
  },
  {
    name: 'memberships of the same instant ordered by team id',
    state: caseState({
      memberships: [member(TEAM_C, 0), member(TEAM_A, 0), member(TEAM_B, 0)],
      teamTriggers: forTeams([TEAM_C, TEAM_A, TEAM_B]),
    }),
    expected: {
      direct: false,
      teams: ids(TEAM_A, TEAM_B, TEAM_C),
      approvalTeams: ids(TEAM_A, TEAM_B, TEAM_C),
    },
  },
  {
    name: 'a team allowed to approve another recipe only does not approve this one',
    state: caseState({
      memberships: [member(TEAM_A, 0)],
      allowedTeams: [SIBLING_RECIPE, RECIPE_ELSEWHERE].flatMap(r => forTeams([TEAM_A], r)),
    }),
    expected: { direct: false, teams: ids(TEAM_A), approvalTeams: [] },
  },
  {
    name: 'a team allowed to approve gives no access without the grant',
    state: caseState({ memberships: [member(TEAM_A, 0)], teamTriggers: forTeams([TEAM_B]) }),
    expected: NO_WORKFLOW_ACCESS,
  },
  {
    name: 'a deleted membership does not count, the others do',
    state: caseState({ memberships: [member(TEAM_A, 0, 'deleted'), member(TEAM_B, 1)] }),
    expected: { direct: false, teams: ids(TEAM_B), approvalTeams: ids(TEAM_B) },
  },
  {
    name: 'a retired user, granted directly and through a team',
    state: { ...entitled, users: [{ id: USER, lifecycle: 'retired' as const }] },
    expected: NO_WORKFLOW_ACCESS,
  },
  {
    name: 'a user that does not exist',
    state: entitled,
    userId: UNKNOWN_USER,
    expected: NO_WORKFLOW_ACCESS,
  },
  {
    name: 'an upper-case user id is the same user',
    state: entitled,
    userId: USER.toUpperCase(),
    expected: { direct: true, teams: ids(TEAM_A), approvalTeams: ids(TEAM_A) },
  },
  // Postgres accepts the first two spellings as the entitled user's uuid.
  ...[`{${USER}}`, USER.replace(/-/g, ''), 'U024BE7LH', ''].map(userId => ({
    name: `a user id that is not a canonical uuid: ${JSON.stringify(userId)}`,
    state: entitled,
    userId,
    expected: NO_WORKFLOW_ACCESS,
    queries: false,
  })),
  ...[
    RECIPE_ELSEWHERE,
    MISNAMED_RECIPE,
    { ...RECIPE, name: `${RECIPE.name}\0` },
    { ...RECIPE, name: ` ${RECIPE.name}` },
    { ...RECIPE, name: '' },
    { ...RECIPE, namespace: '' },
  ].map(recipe => ({
    name: `a recipe that cannot exist, although a grant may name it: ${JSON.stringify(recipe)}`,
    state: entitled,
    recipe,
    expected: NO_WORKFLOW_ACCESS,
    queries: false,
  })),
].map(c => ({ userId: USER, recipe: RECIPE, queries: true, ...c }))
