import { randomUUID } from 'node:crypto'
import type { DbClient } from '../../db.js'
import {
  type GfsAuditMutationParams,
  auditMutation,
  permissionsDetailRef,
} from '../../gfs/grantAudit.js'
import { deleteUserOAuthGrantsForUser, lockUserOAuthGrantsForUser } from '../../oauth/store.js'
import { linkedItemsLockKey } from '../../shared/generics.js'
import {
  type ControlApiPermissionChange,
  appendControlApiPermissionEventsInTransaction,
} from '../tracing/controlApiPermissionEvents.js'
import { removalLocks } from './memberRemovalBusy.js'
import type { DesktopUserRetirementActor } from './users.js'
import { workflowUserGrantsLockKey } from './workflowGrants.js'

/**
 * Ends the access of a member who is being removed, inside the removal's
 * transaction. The removal (`retireDesktopUser`) calls the steps in this order:
 *
 * 1. `lockMemberAccessWriters`, before it locks the member's `users` row
 * 2. `endMemberRequestsInTransaction`, under that row lock
 * 3. `endAcceptedInvitationsInTransaction`, only when the row is deleted
 * 4. `endMemberGrantsInTransaction`, under that row lock
 *
 * Lock order: personal connector grants, approval requests, sign-in codes, the
 * locks of the replace-set writers, the `users` row, channel identities and
 * medium accounts, teams, invitations, operator links, memberships, the other
 * grants. Every step throws on a failure, so the removal rolls back as a whole.
 *
 * Every step takes the member's id in lower case, as GFS subjects and personal
 * connector grants store it.
 */

type GfsAuditActor = Pick<
  GfsAuditMutationParams,
  'actorKey' | 'actorOnBehalfOf' | 'desktopUserId' | 'authoritySource'
>

type DeletedGfsRow = { drive: string; resource_id: string; permissions: string[] }

/**
 * Who the audit rows name. The gfs_audit columns are the ones `resolveCaller`
 * (routes/gfs/grants.ts) sets: a Control admin acts as the operator, a team
 * admin as their own Desktop session.
 */
function auditActor(actor: DesktopUserRetirementActor): {
  operatorSub: string
  gfs: GfsAuditActor
} {
  switch (actor.kind) {
    case 'control_admin':
      return {
        operatorSub: actor.controlAdminId,
        gfs: { actorKey: 'operator:', actorOnBehalfOf: 'operator:' },
      }
    case 'platform_user':
      return {
        operatorSub: actor.desktopUserId,
        gfs: {
          actorKey: `user:${actor.desktopUserId}`,
          actorOnBehalfOf: null,
          desktopUserId: actor.desktopUserId,
          authoritySource: 'user-session',
        },
      }
    default: {
      const unhandled: never = actor
      throw new Error(`unhandled member removal actor: ${JSON.stringify(unhandled)}`)
    }
  }
}

/**
 * Takes the advisory locks of every replace-set writer that can hold a row of
 * this member: their workflow recipes (`setWorkflowGrants`), their Hosts and
 * their Contexts (`bulkSetLinkedItems`). Ascending order of the hash value, so
 * two removals that share a recipe or a Host wait instead of deadlocking.
 */
async function lockReplaceSetWriters(db: DbClient, userId: string): Promise<void> {
  const recipes = await db.query(
    `SELECT recipe_namespace, recipe_name FROM user_workflow_triggers WHERE user_id = $1::uuid`,
    [userId]
  )
  const agents = await db.query(`SELECT agent_name FROM user_agents WHERE user_id = $1::uuid`, [
    userId,
  ])
  const names = [
    linkedItemsLockKey('user_agents', 'user_id', userId),
    linkedItemsLockKey('user_contexts', 'user_id', userId),
    ...(agents.rows as Array<{ agent_name: string }>).map(row =>
      linkedItemsLockKey('user_agents', 'agent_name', row.agent_name)
    ),
    ...(recipes.rows as Array<{ recipe_namespace: string; recipe_name: string }>).map(row =>
      workflowUserGrantsLockKey(row.recipe_namespace, row.recipe_name)
    ),
  ]
  await db.query(
    `SELECT pg_advisory_xact_lock(ordered.hash)
       FROM (SELECT DISTINCT hashtext(name)::bigint AS hash
               FROM unnest($1::text[]) AS name
              ORDER BY hash) AS ordered`,
    [names]
  )
}

/**
 * The locks a removal needs before the member's `users` row. An approval
 * decision holds the approval row, a redeem the sign-in code, and a save of
 * workflow grants, Hosts or Contexts its advisory lock, while it waits for the
 * `users` row; a removal that took the `users` row first would deadlock with
 * them.
 *
 * The codes that a redeem can hold are deleted here, because the runtime role
 * may not lock a code row in another way. The hour covers a code that expired
 * after a redeem took it. Older codes are deleted under the `users` row: a
 * sign-in holds that row while its mint deletes codes that expired more than a
 * day ago.
 *
 * The personal connector grants come first: a refresh holds its row while it
 * calls the provider, and a removal that waits for it must not hold a lock that
 * the writers for other people need.
 */
export async function lockMemberAccessWriters(db: DbClient, userId: string): Promise<void> {
  await lockUserOAuthGrantsForUser(db, userId)
  await db.query(
    `SELECT id
       FROM workflow_approval_requests
      WHERE target_user_id = $1::uuid
        AND status IN ('pending', 'approved')
      ORDER BY id
      FOR UPDATE`,
    [userId]
  )
  await db.query(
    `DELETE FROM oidc_desktop_sign_in_codes
      WHERE user_id = $1::uuid
        AND expires_at > now() - interval '1 hour'`,
    [userId]
  )
  await lockReplaceSetWriters(db, userId)
  // A save of Hosts with an expected list locks this whole table, whoever it is
  // for, and then waits for that person's `users` row. A team admin who removes
  // a member holds their own `users` row as well.
  await db.query(`LOCK TABLE user_agents IN ROW EXCLUSIVE MODE`)
}

/**
 * SQL condition on `invitations`: one that could still be accepted and that ends
 * when its address stops being the member's, by a removal or by a new address.
 * An `admin_desktop_access` invitation stays: it belongs to a Control Admin
 * invitation, which revokes it (adminAuthService).
 */
const OPEN_MEMBER_INVITATION = `invitations.status IN ('draft', 'pending')
        AND invitations.purpose IN ('member_invitation', 'password_reset')`

/**
 * Cancels the approval requests addressed to the member and revokes the open
 * invitations to their address ({@link OPEN_MEMBER_INVITATION}).
 *
 * The caller holds the member's `users` row `FOR UPDATE`.
 */
export async function endMemberRequestsInTransaction(db: DbClient, userId: string): Promise<void> {
  await db.query(
    `UPDATE workflow_approval_requests
        SET status = 'cancelled',
            cancelled_at = NOW(),
            cancelled_by = 'member-removed'
      WHERE target_user_id = $1::uuid
        AND status IN ('pending', 'approved')`,
    [userId]
  )
  // The deletion of a team holds the team row while it deletes the team's
  // memberships and then its invitations. Wait for it here, before this
  // transaction holds a row of either.
  await db.query(
    `SELECT id
       FROM teams
      WHERE id IN (SELECT team_id FROM team_members WHERE user_id = $1::uuid)
         OR id IN (SELECT invitation.team_id
                     FROM invitations invitation
                     JOIN users member ON lower(member.email) = lower(invitation.email)
                    WHERE member.id = $1::uuid)
        FOR KEY SHARE`,
    [userId]
  )
  await db.query(
    `UPDATE invitations
        SET status = 'revoked'
       FROM users member
      WHERE member.id = $1::uuid
        AND lower(member.email) = lower(invitations.email)
        AND ${OPEN_MEMBER_INVITATION}`,
    [userId]
  )
}

/**
 * Revokes the open invitations ({@link OPEN_MEMBER_INVITATION}) to an address
 * that a member had until this transaction. `address` is trimmed and in lower
 * case. The caller holds the member's `users` row `FOR UPDATE`.
 */
export async function endInvitationsToFormerAddressInTransaction(
  db: DbClient,
  address: string
): Promise<void> {
  await db.query(
    `UPDATE invitations
        SET status = 'revoked'
      WHERE lower(email) = $1
        AND ${OPEN_MEMBER_INVITATION}`,
    [address]
  )
}

/**
 * Revokes the accepted invitations of an account that is about to be deleted,
 * for both purposes that carry teams: an accepted invitation stands for the
 * membership of its account and ends with it. `accepted_at` stays. An accepted
 * one to its address that names no account gives nothing any more, but an
 * earlier release that still runs during an update reads it, so it ends as well.
 * A `password_reset` invitation carries no teams and stays as it is. A retired
 * account keeps its invitations, because every use of one checks the lifecycle
 * of the account.
 */
export async function endAcceptedInvitationsInTransaction(
  db: DbClient,
  userId: string
): Promise<void> {
  await db.query(
    `UPDATE invitations
        SET status = 'revoked'
       FROM users member
      WHERE member.id = $1::uuid
        AND invitations.status = 'accepted'
        AND invitations.purpose IN ('member_invitation', 'admin_desktop_access')
        AND (
          invitations.accepted_user_id = member.id
          OR (
            invitations.accepted_user_id IS NULL
            AND lower(invitations.email) = lower(member.email)
          )
        )`,
    [userId]
  )
}

/**
 * Ends the member's team memberships, direct Host access, Context membership,
 * workflow grants, GFS grants and shares, personal connector grants and Desktop
 * sign-in codes. Each one writes the audit row its own way of revoking writes,
 * and all permission events go into one append under one operation id.
 *
 * The caller holds the member's `users` row `FOR UPDATE` and revokes the
 * sessions itself, after its update of that row.
 */
export async function endMemberGrantsInTransaction(
  db: DbClient,
  input: { userId: string; actor: DesktopUserRetirementActor; requestId: string | null }
): Promise<void> {
  const { userId } = input
  const actor = auditActor(input.actor)
  const operationId = randomUUID()
  const subject = { kind: 'user', id: userId } as const
  const changes: ControlApiPermissionChange[] = []
  // For the member's rows. The audit rows and events go through `db`.
  const locks = removalLocks(db)

  const memberships = await locks.query(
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

  const agents = await locks.query(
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

  const contexts = await locks.query(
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

  // Every statement of a WITH query reads one snapshot, so `before_user_ids` is
  // each recipe's full grantee set as it was before this DELETE.
  const workflowGrants = await locks.query(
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
    // are the recipe's full grantee sets, and the payload carries the operation
    // id of the permission events.
    await db.query(
      `INSERT INTO trigger_grants_audit (
         operator_user_id, target_user_id,
         recipe_namespace, recipe_name,
         action, payload_json
       )
       SELECT $1::uuid, $2::uuid, recipe.namespace, recipe.name, 'revoke', recipe.payload::jsonb
         FROM unnest($3::text[], $4::text[], $5::text[]) AS recipe(namespace, name, payload)`,
      [
        actor.operatorSub,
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

  const recordGfsRevocations = async (rows: DeletedGfsRow[], mutation: 'grant' | 'share') => {
    for (const row of rows) {
      const auditId = await auditMutation(db, {
        ...actor.gfs,
        // The `type:id` subject key (subjectKey in routes/gfs/grants.ts).
        targetKey: `user:${userId}`,
        op: `${mutation}.delete`,
        drive: row.drive,
        resourceId: row.resource_id,
        outcome: 'allowed',
        requestId: input.requestId ?? undefined,
      })
      // The change the GFS delete routes append (appendGfsPermissionEvents).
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
  const gfsGrants = await locks.query(
    `DELETE FROM gfs_grants
      WHERE subject_type = 'user' AND subject_id = $1
    RETURNING drive, resource_id::text AS resource_id, permissions`,
    [userId]
  )
  await recordGfsRevocations(gfsGrants.rows as DeletedGfsRow[], 'grant')
  const gfsShares = await locks.query(
    `DELETE FROM gfs_shares
      WHERE subject_type = 'user' AND subject_id = $1
    RETURNING drive, resource_id::text AS resource_id, permissions`,
    [userId]
  )
  await recordGfsRevocations(gfsShares.rows as DeletedGfsRow[], 'share')

  for (const grant of await deleteUserOAuthGrantsForUser(locks, userId)) {
    changes.push({
      action: 'revoke',
      resourceClass: 'connector_access',
      resourceRef: `${grant.ownerKind}:${grant.recipeNamespace}/${grant.recipeName}`,
      subject,
    })
  }

  // Under the `users` row: the older codes, and one minted since the early step.
  await locks.query(`DELETE FROM oidc_desktop_sign_in_codes WHERE user_id = $1::uuid`, [userId])

  await appendControlApiPermissionEventsInTransaction(db, {
    operatorSub: actor.operatorSub,
    operatorKind: input.actor.kind,
    operationId,
    requestId: input.requestId,
    changes,
  })
}
