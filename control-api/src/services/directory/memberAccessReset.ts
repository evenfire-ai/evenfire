import { randomUUID } from 'node:crypto'
import type { DbClient } from '../../db.js'
import {
  type GfsAuditMutationParams,
  auditMutation,
  permissionsDetailRef,
} from '../../gfs/grantAudit.js'
import { deleteUserOAuthGrantsForUser } from '../../oauth/store.js'
import { rootLogger } from '../../observability/logger.js'
import {
  type ControlApiPermissionChange,
  appendControlApiPermissionEventsInTransaction,
} from '../tracing/controlApiPermissionEvents.js'
import type { DesktopUserRetirementActor } from './users.js'

const logger = rootLogger.child({ module: 'member-access-reset' })

export type MemberAccessResetActor = DesktopUserRetirementActor

export type MemberAccessResetInput = {
  userId: string
  email: string
  actor: MemberAccessResetActor
  requestId: string | null
  /** An invitation that must stay pending: the restore invitation being consumed. */
  keepInvitationId?: string
}

export type MemberAccessResetResult = {
  memberships: number
  hostAccess: number
  contexts: number
  workflowGrants: number
  gfsGrants: number
  gfsShares: number
  connectorGrants: number
  approvalRequests: number
  desktopCodes: number
  invitations: number
}

type GfsAuditActor = Pick<
  GfsAuditMutationParams,
  'actorKey' | 'actorOnBehalfOf' | 'desktopUserId' | 'authoritySource'
>

type DeletedGfsRow = { drive: string; resource_id: string; permissions: string[] }

function actorId(actor: MemberAccessResetActor): string {
  return actor.kind === 'control_admin' ? actor.controlAdminId : actor.desktopUserId
}

/**
 * The gfs_audit actor columns, as `resolveCaller` (routes/gfs/grants.ts) sets
 * them: a Control admin acts as the operator, a team admin as their own
 * Desktop session.
 */
function gfsAuditActor(actor: MemberAccessResetActor): GfsAuditActor {
  if (actor.kind === 'control_admin') {
    return { actorKey: 'operator:', actorOnBehalfOf: 'operator:' }
  }
  return {
    actorKey: `user:${actor.desktopUserId}`,
    actorOnBehalfOf: null,
    desktopUserId: actor.desktopUserId,
    authoritySource: 'user-session',
  }
}

/**
 * Revoke every per-user access of one member inside the caller's transaction:
 * team memberships, direct Host access, Context membership, workflow grants,
 * GFS grants and shares, personal connector grants, approval requests
 * addressed to them, Desktop sign-in codes, and their pending member and
 * password-reset invitations. Each revocation writes the audit the path that
 * normally revokes it writes, and every permission event goes into one
 * append under one fresh operation id.
 *
 * The caller holds the target `users` row `FOR UPDATE`; this function never
 * locks it, never opens a transaction and never revokes sessions (the caller
 * does that after its `users` update). Every failure throws so the caller's
 * transaction rolls back whole.
 *
 * Lock order after the users row: approval requests, then memberships, then
 * grant rows. Approval decisions, approval consumes and the workflow-recipes
 * recipe delete take approval rows before membership and grant rows too.
 * Workflow grant rows are taken after their recipes' advisory locks, the order
 * setWorkflowGrants uses.
 */
export async function revokeMemberAccessInTransaction(
  db: DbClient,
  input: MemberAccessResetInput
): Promise<MemberAccessResetResult> {
  // GFS subjects and personal connector grants store the lower-case UUID.
  const userId = input.userId.toLowerCase()
  const operatorSub = actorId(input.actor)
  const operationId = randomUUID()
  const subject = { kind: 'user', id: userId } as const
  const changes: ControlApiPermissionChange[] = []

  const approvals = await db.query(
    `UPDATE workflow_approval_requests
        SET status = 'cancelled',
            cancelled_at = NOW(),
            cancelled_by = 'member-removed'
      WHERE target_user_id = $1::uuid
        AND status IN ('pending', 'approved')`,
    [userId]
  )

  const memberships = await db.query(
    `UPDATE team_members
        SET status = 'deleted',
            updated_at = NOW()
      WHERE user_id = $1::uuid
        AND status = 'active'
    RETURNING team_id::text AS team_id, role`,
    [userId]
  )
  for (const row of memberships.rows as Array<{ team_id: string; role: string }>) {
    changes.push({
      action: 'revoke',
      resourceClass: 'team_membership',
      resourceRef: `team_membership:${row.team_id}:role:${row.role}`,
      subject,
      teamId: row.team_id,
      status: 'membership_removed',
    })
  }

  const agents = await db.query(
    `DELETE FROM user_agents WHERE user_id = $1::uuid RETURNING agent_name`,
    [userId]
  )
  for (const row of agents.rows as Array<{ agent_name: string }>) {
    changes.push({
      action: 'revoke',
      resourceClass: 'agent_access',
      resourceRef: `agent:${row.agent_name}`,
      subject,
    })
  }

  const contexts = await db.query(
    `DELETE FROM user_contexts WHERE user_id = $1::uuid RETURNING context_id`,
    [userId]
  )
  for (const row of contexts.rows as Array<{ context_id: string }>) {
    changes.push({
      action: 'revoke',
      resourceClass: 'context_access',
      resourceRef: `context:${row.context_id}`,
      subject,
    })
  }

  // setWorkflowGrants serializes every replace-set of a recipe on this advisory
  // lock and then takes the recipe's rows. Take the same locks, in a fixed
  // order, so the grantee sets read below are the ones this delete changes.
  const grantedRecipes = await db.query(
    `SELECT recipe_namespace, recipe_name
       FROM user_workflow_triggers
      WHERE user_id = $1::uuid
   ORDER BY recipe_namespace, recipe_name`,
    [userId]
  )
  for (const row of grantedRecipes.rows as Array<{
    recipe_namespace: string
    recipe_name: string
  }>) {
    await db.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, [
      `workflow_user_grants:${row.recipe_namespace}:${row.recipe_name}`,
    ])
  }
  // Every statement of a WITH query reads one snapshot, so `before_user_ids`
  // is each recipe's full grantee set as it was before this DELETE.
  const workflowGrants = await db.query(
    `WITH removed AS (
       DELETE FROM user_workflow_triggers
        WHERE user_id = $1::uuid
       RETURNING recipe_namespace, recipe_name
     )
     SELECT removed.recipe_namespace,
            removed.recipe_name,
            ARRAY(
              SELECT grantee.user_id::text
                FROM user_workflow_triggers grantee
               WHERE grantee.recipe_namespace = removed.recipe_namespace
                 AND grantee.recipe_name = removed.recipe_name
            ORDER BY grantee.user_id ASC
            ) AS before_user_ids
       FROM removed
   ORDER BY removed.recipe_namespace, removed.recipe_name`,
    [userId]
  )
  const recipes = workflowGrants.rows as Array<{
    recipe_namespace: string
    recipe_name: string
    before_user_ids: string[]
  }>
  if (recipes.length > 0) {
    // One revoke row per recipe. As in setWorkflowGrants, `before` and `after`
    // are the recipe's full grantee sets, and the payload carries the
    // operation id the permission events below use.
    await db.query(
      `INSERT INTO trigger_grants_audit (
         operator_user_id, target_user_id,
         recipe_namespace, recipe_name,
         action, payload_json
       )
       SELECT $1::uuid, $2::uuid, recipe.namespace, recipe.name, 'revoke', recipe.payload::jsonb
         FROM unnest($3::text[], $4::text[], $5::text[]) AS recipe(namespace, name, payload)`,
      [
        operatorSub,
        userId,
        recipes.map(row => row.recipe_namespace),
        recipes.map(row => row.recipe_name),
        recipes.map(row =>
          JSON.stringify({
            before: row.before_user_ids,
            after: row.before_user_ids.filter(id => id !== userId),
            administrative_operation_id: operationId,
          })
        ),
      ]
    )
    for (const row of recipes) {
      changes.push({
        action: 'revoke',
        resourceClass: 'workflow_trigger_access',
        resourceRef: `workflow_recipe:${row.recipe_namespace}/${row.recipe_name}`,
        subject,
        namespace: row.recipe_namespace,
        sourceAuditRef: `trigger_grants_audit:operation:${operationId}:action:revoke`,
      })
    }
  }

  const gfsActor = gfsAuditActor(input.actor)
  // The canonical `type:id` subject key (subjectKey in routes/gfs/grants.ts).
  const gfsTargetKey = `user:${userId}`
  const revokeGfsRows = async (rows: DeletedGfsRow[], mutation: 'grant' | 'share') => {
    for (const row of rows) {
      const auditId = await auditMutation(db, {
        ...gfsActor,
        targetKey: gfsTargetKey,
        op: `${mutation}.delete`,
        drive: row.drive,
        resourceId: row.resource_id,
        outcome: 'allowed',
        requestId: input.requestId ?? undefined,
      })
      // The same change the GFS delete routes append (appendGfsPermissionEvents).
      changes.push({
        action: 'revoke',
        resourceClass: mutation === 'grant' ? 'gfs_folder_grant' : 'gfs_share',
        resourceRef: `gfs://${row.drive}/${row.resource_id}`,
        subject,
        sourceAuditRef: auditId ? `gfs_audit:${auditId}` : null,
        status: `${mutation}_revoked`,
        detailRef: permissionsDetailRef(row.permissions),
        count: new Set(row.permissions).size,
        outcome: 'committed',
        authorizationDecision: 'allow',
      })
    }
  }
  const gfsGrants = await db.query(
    `DELETE FROM gfs_grants
      WHERE subject_type = 'user' AND subject_id = $1
    RETURNING drive, resource_id::text AS resource_id, permissions`,
    [userId]
  )
  await revokeGfsRows(gfsGrants.rows as DeletedGfsRow[], 'grant')
  const gfsShares = await db.query(
    `DELETE FROM gfs_shares
      WHERE subject_type = 'user' AND subject_id = $1
    RETURNING drive, resource_id::text AS resource_id, permissions`,
    [userId]
  )
  await revokeGfsRows(gfsShares.rows as DeletedGfsRow[], 'share')

  const connectorGrants = await deleteUserOAuthGrantsForUser(db, userId)
  for (const grant of connectorGrants) {
    changes.push({
      action: 'revoke',
      resourceClass: 'connector_access',
      resourceRef: `${grant.ownerKind}:${grant.recipeNamespace}/${grant.recipeName}`,
      subject,
    })
    // The event the admin force-revoke routes log. It is written before the
    // caller commits; the permission events, which commit with the delete, are
    // the durable record.
    logger.info(
      {
        event: 'oauth_user_grant_force_revoked',
        ownerKind: grant.ownerKind,
        recipeNamespace: grant.recipeNamespace,
        recipeName: grant.recipeName,
        oauthClientId: grant.oauthClientId,
        targetUserId: userId,
        actorKind: input.actor.kind,
        actorId: operatorSub,
        operationId,
      },
      'revoked user grant with the member access reset'
    )
  }

  const desktopCodes = await db.query(
    `DELETE FROM oidc_desktop_sign_in_codes WHERE user_id = $1::uuid`,
    [userId]
  )

  const invitations = await db.query(
    `UPDATE invitations
        SET status = 'revoked'
      WHERE lower(email) = lower($1)
        AND status IN ('draft', 'pending')
        AND purpose IN ('member_invitation', 'password_reset')
        AND ($2::uuid IS NULL OR id <> $2::uuid)`,
    [input.email, input.keepInvitationId ?? null]
  )

  await appendControlApiPermissionEventsInTransaction(db, {
    operatorSub,
    operatorKind: input.actor.kind,
    operationId,
    requestId: input.requestId,
    changes,
  })

  return {
    memberships: memberships.rows.length,
    hostAccess: agents.rows.length,
    contexts: contexts.rows.length,
    workflowGrants: recipes.length,
    gfsGrants: gfsGrants.rows.length,
    gfsShares: gfsShares.rows.length,
    connectorGrants: connectorGrants.length,
    approvalRequests: approvals.rowCount ?? 0,
    desktopCodes: desktopCodes.rowCount ?? 0,
    invitations: invitations.rowCount ?? 0,
  }
}
