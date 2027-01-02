import { config } from '../../src/config.js'
import type { DbClient } from '../../src/db.js'
import type { K8sGateway } from '../../src/k8s.js'
import { K8sNotFoundError } from '../../src/services/resourceService.js'

/**
 * Copy of the former resolution of the effective targets, with its
 * helpers and its SQL: one query and one Kubernetes list per candidate target.
 * It is the oracle of the current one for active users. Not to be updated along
 * with it. The database is a parameter all the way, and `mapRuntimeWorkflow`
 * keeps only the field that is read.
 */

type Gateway = Pick<K8sGateway, 'listResource'>
type WorkflowApprovalTarget = { targetUserId?: string; targetTeamId?: string }

const RECIPE_NAMESPACES: readonly string[] = [config.sandboxNamespace]
const isRecipeNamespaceAllowed = (ns: string): boolean => RECIPE_NAMESPACES.includes(ns)

function workflowKeyRows(rows: unknown[]): Set<string> {
  return new Set(
    (rows as Array<{ recipe_namespace?: unknown; recipe_name?: unknown }>).flatMap(row => {
      const namespace = String(row.recipe_namespace || '')
      const name = String(row.recipe_name || '')
      return namespace && name ? [`${namespace}/${name}`] : []
    })
  )
}

async function listApprovalTargetWorkflowTriggerKeys(
  params:
    | { mode: 'approval-target-user'; userId: string }
    | { mode: 'approval-target-team'; targetTeamId: string },
  db: DbClient
): Promise<Set<string>> {
  if (params.mode === 'approval-target-user') {
    const result = await db.query(
      `SELECT recipe_namespace, recipe_name
         FROM user_workflow_triggers
        WHERE user_id = $1`,
      [params.userId]
    )
    return workflowKeyRows(result.rows)
  }

  const result = await db.query(
    `SELECT wat.recipe_namespace, wat.recipe_name
       FROM workflow_recipe_allowed_teams wat
       JOIN team_workflow_triggers twt
         ON twt.team_id = wat.team_id
        AND twt.recipe_namespace = wat.recipe_namespace
        AND twt.recipe_name = wat.recipe_name
      WHERE wat.team_id = $1`,
    [params.targetTeamId]
  )
  return workflowKeyRows(result.rows)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

async function listWorkflowRecipeResources(gateway: Gateway): Promise<Record<string, unknown>[]> {
  const byNamespace = await Promise.all(
    RECIPE_NAMESPACES.map(ns =>
      gateway.listResource('workflowrecipes', ns).catch(err => {
        if (err instanceof K8sNotFoundError) return []
        throw err
      })
    )
  )
  return byNamespace.flat() as Record<string, unknown>[]
}

function filterAllowedRecipeKeys(keys: Set<string>): Set<string> {
  return new Set([...keys].filter(key => isRecipeNamespaceAllowed(key.split('/', 1)[0] ?? '')))
}

async function getApprovalTargetAuthorizedRecipeKeys(
  approvalTarget: WorkflowApprovalTarget,
  db: DbClient
): Promise<Set<string>> {
  if (approvalTarget.targetUserId) {
    const keys = await listApprovalTargetWorkflowTriggerKeys(
      {
        mode: 'approval-target-user',
        userId: approvalTarget.targetUserId,
      },
      db
    )
    return filterAllowedRecipeKeys(keys)
  }

  if (approvalTarget.targetTeamId) {
    const keys = await listApprovalTargetWorkflowTriggerKeys(
      {
        mode: 'approval-target-team',
        targetTeamId: approvalTarget.targetTeamId,
      },
      db
    )
    return filterAllowedRecipeKeys(keys)
  }

  return new Set()
}

function getResourceName(resource: Record<string, unknown>): string {
  const metadata = asRecord(resource.metadata)
  return typeof metadata?.name === 'string' ? metadata.name : ''
}

function getResourceNamespace(resource: Record<string, unknown>): string {
  const metadata = asRecord(resource.metadata)
  return typeof metadata?.namespace === 'string' ? metadata.namespace : ''
}

function mapRuntimeWorkflow(resource: Record<string, unknown>): { inputContract: unknown } {
  const spec = asRecord(resource.spec) ?? {}
  return { inputContract: asRecord(spec.inputContract) ?? null }
}

// Only the branch of the shared mcp-host, the one caller the route admits.
async function getAuthorizedRecipeResources(
  gateway: Gateway,
  db: DbClient,
  approvalTarget: WorkflowApprovalTarget
): Promise<Record<string, unknown>[]> {
  const targetAuthorizedKeys = await getApprovalTargetAuthorizedRecipeKeys(approvalTarget, db)
  return (await listWorkflowRecipeResources(gateway)).filter(resource => {
    const key = `${getResourceNamespace(resource)}/${getResourceName(resource)}`
    return targetAuthorizedKeys.has(key)
  })
}

const PERSONAL_TARGET_LABEL = 'Personal'

type EffectiveWorkflowTargetKind = 'user' | 'team'

type EffectiveWorkflowTarget =
  | { kind: 'user'; label: typeof PERSONAL_TARGET_LABEL; userId: string }
  | { kind: 'team'; label: string; teamId: string }

type PublicEffectiveWorkflowTarget = {
  kind: EffectiveWorkflowTargetKind
  label: string
}

type EffectiveWorkflowListItem = {
  namespace: string
  name: string
  inputContract: unknown
  targets: PublicEffectiveWorkflowTarget[]
  duplicateLabels?: true
}

type EffectiveWorkflowTriggerResolution =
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

type ResolveEffectiveWorkflowTargetsParams = {
  gateway: Gateway
  userId: string
  recipeNamespace?: string
  recipeName?: string
  targetLabel?: string
  db: DbClient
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

function toApprovalTarget(target: EffectiveWorkflowTarget): WorkflowApprovalTarget {
  return target.kind === 'user' ? { targetUserId: target.userId } : { targetTeamId: target.teamId }
}

function targetKey(target: EffectiveWorkflowTarget): string {
  return target.kind === 'user' ? `user:${target.userId}` : `team:${target.teamId}`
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

async function listCandidateTargets(
  userId: string,
  db: DbClient
): Promise<EffectiveWorkflowTarget[]> {
  const teams = await db.query(
    `SELECT t.id, t.name
       FROM teams t
       JOIN team_members tm
         ON tm.team_id = t.id
      WHERE tm.user_id = $1
        AND tm.status = 'active'
      ORDER BY LOWER(t.name), t.name, t.id`,
    [userId]
  )

  const targets: EffectiveWorkflowTarget[] = [
    { kind: 'user', label: PERSONAL_TARGET_LABEL, userId },
  ]
  for (const row of teams.rows as Array<{ id?: unknown; name?: unknown }>) {
    const teamId = typeof row.id === 'string' ? row.id.trim() : ''
    const label = typeof row.name === 'string' ? row.name.trim() : ''
    if (teamId && label) targets.push({ kind: 'team', label, teamId })
  }
  return targets
}

async function collectEffectiveWorkflowTargets(
  params: ResolveEffectiveWorkflowTargetsParams
): Promise<RecipeTargetBucket[]> {
  const { db } = params
  const buckets = new Map<string, RecipeTargetBucket>()
  const candidates = await listCandidateTargets(params.userId, db)

  for (const target of candidates) {
    const resources = await getAuthorizedRecipeResources(
      params.gateway,
      db,
      toApprovalTarget(target)
    )
    const seenForTarget = new Set<string>()
    for (const resource of resources) {
      const namespace = getResourceNamespace(resource)
      const name = getResourceName(resource)
      if (!namespace || !name || !isRecipeNamespaceAllowed(namespace)) continue
      if (params.recipeNamespace && namespace !== params.recipeNamespace) continue
      if (params.recipeName && name !== params.recipeName) continue

      const key = `${namespace}/${name}`
      if (seenForTarget.has(key)) continue
      seenForTarget.add(key)

      const workflow = mapRuntimeWorkflow(resource)
      const bucket = buckets.get(key) ?? {
        namespace,
        name,
        inputContract: workflow.inputContract,
        targets: [],
      }
      if (!bucket.targets.some(existing => targetKey(existing) === targetKey(target))) {
        bucket.targets.push(target)
      }
      buckets.set(key, bucket)
    }
  }

  return [...buckets.values()].sort((a, b) =>
    a.namespace === b.namespace
      ? a.name.localeCompare(b.name)
      : a.namespace.localeCompare(b.namespace)
  )
}

export async function formerListEffectiveWorkflowTargets(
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

export async function formerResolveEffectiveWorkflowTriggerTarget(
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
