import { type DbClient, pool } from '../../db.js'
import type { K8sGateway } from '../../k8s.js'
import {
  type ApprovalTarget,
  approvalCandidates,
  recipeKey,
  workflowAccessOf,
} from '../access/workflowAccess.js'
import {
  getResourceName,
  getResourceNamespace,
  isRecipeNamespaceAllowed,
  listWorkflowRecipeResources,
  mapRuntimeWorkflow,
} from './workflowRecipeAccessService.js'

const PERSONAL_TARGET_LABEL = 'Personal'

export type EffectiveWorkflowTargetKind = 'user' | 'team'

export type EffectiveWorkflowTarget =
  | { kind: 'user'; label: typeof PERSONAL_TARGET_LABEL; userId: string }
  | { kind: 'team'; label: string; teamId: string }

export type PublicEffectiveWorkflowTarget = {
  kind: EffectiveWorkflowTargetKind
  label: string
}

export type EffectiveWorkflowListItem = {
  namespace: string
  name: string
  inputContract: unknown
  targets: PublicEffectiveWorkflowTarget[]
  duplicateLabels?: true
}

export type EffectiveWorkflowTriggerResolution =
  | { status: 'none' }
  | {
      status: 'unique'
      target: PublicEffectiveWorkflowTarget & { userId?: string; teamId?: string }
    }
  | {
      status: 'ambiguous'
      targets: PublicEffectiveWorkflowTarget[]
      duplicateLabels?: true
    }

/**
 * Whoever asks may name any `userId`: this does not authorize the caller, who
 * must have been checked before. The only one allowed is the shared mcp-host.
 */
export type ResolveEffectiveWorkflowTargetsParams = {
  gateway: K8sGateway
  userId: string
  recipeNamespace?: string
  recipeName?: string
  targetLabel?: string
  db?: DbClient
}

type RecipeTargetBucket = {
  namespace: string
  name: string
  inputContract: unknown
  targets: EffectiveWorkflowTarget[]
}

function normalizeLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US')
}

function publicTarget(target: EffectiveWorkflowTarget): PublicEffectiveWorkflowTarget {
  return { kind: target.kind, label: target.label }
}

function internalTarget(target: EffectiveWorkflowTarget) {
  return target.kind === 'user'
    ? { ...publicTarget(target), userId: target.userId }
    : { ...publicTarget(target), teamId: target.teamId }
}

function hasDuplicateLabels(targets: EffectiveWorkflowTarget[]): boolean {
  const seen = new Set<string>()
  for (const target of targets) {
    const label = normalizeLabel(target.label)
    if (seen.has(label)) return true
    seen.add(label)
  }
  return false
}

const teamIdsOf = (candidates: ApprovalTarget[]): Set<string> =>
  new Set(candidates.flatMap(c => ('teamId' in c ? [c.teamId] : [])))

type TeamTarget = Extract<EffectiveWorkflowTarget, { kind: 'team' }>

/**
 * The teams of `teamIds` that can be shown, in the order they are shown. The
 * order is resolved here because it depends on the collation of the database.
 */
async function labelTeams(teamIds: string[], db: DbClient): Promise<TeamTarget[]> {
  const teams = await db.query(
    `SELECT t.id::text AS id, t.name
       FROM teams t
      WHERE t.id = ANY($1::uuid[])
      ORDER BY LOWER(t.name), t.name, t.id`,
    [teamIds]
  )
  return (teams.rows as Array<{ id: string; name: string }>).flatMap(({ id, name }) => {
    const label = name.trim()
    return label ? [{ kind: 'team' as const, label, teamId: id }] : []
  })
}

async function collectEffectiveWorkflowTargets(
  params: ResolveEffectiveWorkflowTargetsParams
): Promise<RecipeTargetBucket[]> {
  const { userId, gateway, db = pool } = params
  const candidatesByRecipe = new Map(
    [...(await workflowAccessOf(db, userId))].map(([key, access]) => [
      key,
      approvalCandidates(userId, access),
    ])
  )
  if (candidatesByRecipe.size === 0) return []

  const [teams, resources] = await Promise.all([
    labelTeams([...teamIdsOf([...candidatesByRecipe.values()].flat())], db),
    listWorkflowRecipeResources(gateway),
  ])

  const buckets: RecipeTargetBucket[] = []
  for (const resource of resources) {
    const namespace = getResourceNamespace(resource)
    const name = getResourceName(resource)
    if (params.recipeNamespace && namespace !== params.recipeNamespace) continue
    if (params.recipeName && name !== params.recipeName) continue

    const candidates = candidatesByRecipe.get(recipeKey({ namespace, name })) ?? []
    const candidateTeams = teamIdsOf(candidates)
    const targets: EffectiveWorkflowTarget[] = [
      ...(candidates.some(c => 'userId' in c)
        ? [{ kind: 'user', label: PERSONAL_TARGET_LABEL, userId } as const]
        : []),
      ...teams.filter(team => candidateTeams.has(team.teamId)),
    ]
    if (targets.length === 0) continue
    buckets.push({
      namespace,
      name,
      inputContract: mapRuntimeWorkflow(resource).inputContract,
      targets,
    })
  }

  return buckets.sort((a, b) =>
    a.namespace === b.namespace
      ? a.name.localeCompare(b.name)
      : a.namespace.localeCompare(b.namespace)
  )
}

export async function listEffectiveWorkflowTargets(
  params: ResolveEffectiveWorkflowTargetsParams
): Promise<{ items: EffectiveWorkflowListItem[] }> {
  const buckets = await collectEffectiveWorkflowTargets(params)
  return {
    items: buckets.map(bucket => ({
      namespace: bucket.namespace,
      name: bucket.name,
      inputContract: bucket.inputContract,
      targets: bucket.targets.map(publicTarget),
      ...(hasDuplicateLabels(bucket.targets) ? { duplicateLabels: true as const } : {}),
    })),
  }
}

export async function resolveEffectiveWorkflowTriggerTarget(
  params: ResolveEffectiveWorkflowTargetsParams
): Promise<EffectiveWorkflowTriggerResolution> {
  if (
    !params.recipeNamespace ||
    !params.recipeName ||
    !isRecipeNamespaceAllowed(params.recipeNamespace)
  ) {
    return { status: 'none' }
  }

  const bucket = (await collectEffectiveWorkflowTargets(params))[0]
  if (!bucket || bucket.targets.length === 0) return { status: 'none' }

  const requestedLabel = params.targetLabel?.trim()
  const targets = requestedLabel
    ? bucket.targets.filter(
        target => normalizeLabel(target.label) === normalizeLabel(requestedLabel)
      )
    : bucket.targets

  if (targets.length === 0) return { status: 'none' }

  if (targets.length === 1) {
    return { status: 'unique', target: internalTarget(targets[0]) }
  }

  return {
    status: 'ambiguous',
    targets: targets.map(publicTarget),
    ...(hasDuplicateLabels(targets) ? { duplicateLabels: true as const } : {}),
  }
}
