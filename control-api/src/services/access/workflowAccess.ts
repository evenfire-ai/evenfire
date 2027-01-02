import type { DbClient } from '../../db.js'
import { isRecipeNamespaceAllowed } from '../workflows/recipeNamespaces.js'
import { isCanonicalUuid, isValidK8sName } from './brokerHostBinding.js'
import { ACTIVE_USER, directGrants, teamGrants } from './membershipGrants.js'

export interface RecipeRef {
  namespace: string
  name: string
}

/** The ways a user reaches a workflow recipe: granted directly, and through each of their teams. */
export interface WorkflowAccess {
  direct: boolean
  /** Without duplicates, oldest membership first, then by team id. */
  teams: Array<{ teamId: string }>
  /** Those of `teams`, in the same order, that may approve the recipe's triggers. */
  approvalTeams: Array<{ teamId: string }>
}

const WORKFLOW_GRANTS = { user: 'user_workflow_triggers', team: 'team_workflow_triggers' }

// One row per recipe the user reaches. The order is by first join: reactivating
// a deleted membership keeps its `created_at`. It is resolved here because a JS
// Date drops the microseconds.
const accessSql = (onlyRecipe: (grant: string) => string) => `
  SELECT granted.recipe_namespace,
         granted.recipe_name,
         bool_or(granted.team_id IS NULL) AS direct,
         COALESCE(
           array_agg(granted.team_id::text ORDER BY granted.joined_at, granted.team_id)
             FILTER (WHERE granted.team_id IS NOT NULL),
           '{}'
         ) AS team_ids,
         COALESCE(
           array_agg(granted.team_id::text ORDER BY granted.joined_at, granted.team_id)
             FILTER (WHERE granted.approves),
           '{}'
         ) AS approval_team_ids
    FROM (SELECT u.id FROM ${ACTIVE_USER}) u
   CROSS JOIN LATERAL (
           SELECT direct.recipe_namespace, direct.recipe_name,
                  NULL::uuid AS team_id, NULL::timestamptz AS joined_at, FALSE AS approves
             FROM ${directGrants(WORKFLOW_GRANTS)}${onlyRecipe('direct')}
           UNION ALL
           SELECT via_team.recipe_namespace, via_team.recipe_name,
                  tm.team_id, tm.created_at,
                  EXISTS (
                    SELECT 1
                      FROM workflow_recipe_allowed_teams approver
                     WHERE approver.team_id = via_team.team_id
                       AND approver.recipe_namespace = via_team.recipe_namespace
                       AND approver.recipe_name = via_team.recipe_name
                  )
             FROM ${teamGrants(WORKFLOW_GRANTS)}${onlyRecipe('via_team')}
         ) granted
   GROUP BY granted.recipe_namespace, granted.recipe_name`

export const WORKFLOW_ACCESS_SQL = accessSql(
  grant => ` AND ${grant}.recipe_namespace = $2 AND ${grant}.recipe_name = $3`
)
export const WORKFLOWS_OF_USER_SQL = accessSql(() => '')

interface AccessRow {
  recipe_namespace: string
  recipe_name: string
  direct: boolean
  team_ids: string[]
  approval_team_ids: string[]
}

const toAccess = (row: AccessRow): WorkflowAccess => ({
  direct: row.direct,
  teams: row.team_ids.map(teamId => ({ teamId })),
  approvalTeams: row.approval_team_ids.map(teamId => ({ teamId })),
})

const isRecipeRef = ({ namespace, name }: RecipeRef) =>
  isRecipeNamespaceAllowed(namespace) && isValidK8sName(name)

export const recipeKey = ({ namespace, name }: RecipeRef) => `${namespace}/${name}`

/**
 * How `userId` reaches `recipe`. This does not authenticate: the caller must
 * take `userId` from a principal it has already verified. Nor does it look at
 * the recipe itself, which may no longer exist in Kubernetes.
 *
 * A non-canonical `userId`, a namespace that holds no recipes or a name that is
 * not a k8s name is no access, without touching the DB; none is normalized.
 * Throws on a DB error so the caller decides how to fail.
 */
export async function resolveWorkflowAccess(
  db: Pick<DbClient, 'query'>,
  userId: string,
  recipe: RecipeRef
): Promise<WorkflowAccess> {
  const none: WorkflowAccess = { direct: false, teams: [], approvalTeams: [] }
  if (!isCanonicalUuid(userId) || !isRecipeRef(recipe)) return none
  const result = await db.query(WORKFLOW_ACCESS_SQL, [userId, recipe.namespace, recipe.name])
  const row = result.rows[0] as AccessRow | undefined
  return row ? toAccess(row) : none
}

/**
 * Every recipe `userId` reaches, by `recipeKey`, each with the access that
 * `resolveWorkflowAccess` gives for it and under the same conditions.
 */
export async function workflowAccessOf(
  db: Pick<DbClient, 'query'>,
  userId: string
): Promise<Map<string, WorkflowAccess>> {
  if (!isCanonicalUuid(userId)) return new Map()
  const result = await db.query(WORKFLOWS_OF_USER_SQL, [userId])
  return new Map(
    (result.rows as AccessRow[]).flatMap(row => {
      const recipe = { namespace: row.recipe_namespace, name: row.recipe_name }
      return isRecipeRef(recipe) ? [[recipeKey(recipe), toAccess(row)] as const] : []
    })
  )
}

export function isWorkflowAccessAllowed(access: WorkflowAccess): boolean {
  return access.direct || access.teams.length > 0
}

/** Who is asked to approve a trigger: one user, or any active member of one team. */
export type ApprovalTarget = { userId: string } | { teamId: string }

/**
 * Who may approve a trigger of `userId`, whose access to the recipe is `access`,
 * in order of preference. The user is a candidate only through a direct grant.
 * This does not separate duties: when a team approves, any of its active members
 * may decide, and that includes the user who asked.
 */
export function approvalCandidates(userId: string, access: WorkflowAccess): ApprovalTarget[] {
  return [...(access.direct ? [{ userId }] : []), ...access.approvalTeams]
}

/** Who approves a trigger when nobody chooses, or undefined when nobody may. */
export function defaultApprover(
  userId: string,
  access: WorkflowAccess
): ApprovalTarget | undefined {
  return approvalCandidates(userId, access)[0]
}

/** Whether `target`, whose ids may come in upper case, is one of `approvalCandidates`. */
export function isApprovalCandidate(
  userId: string,
  access: WorkflowAccess,
  target: ApprovalTarget
): boolean {
  const key = (t: ApprovalTarget) =>
    ('userId' in t ? `user:${t.userId}` : `team:${t.teamId}`).toLowerCase()
  return approvalCandidates(userId, access).some(candidate => key(candidate) === key(target))
}
