import type { PendingWorkflowApproval } from '../src/types.js'

/**
 * Workflow approvals as control-api serves them. The producer,
 * `listPendingApprovalsForUser` in
 * control-api/src/services/userApprovalRequestService.ts, reads PostgreSQL, so
 * it cannot run here: `pendingApproval` repeats its row-to-response map, and
 * the notification envelopes repeat
 * control-api/src/routes/external/notifications.routes.ts, with the cursor of
 * control-api/src/services/notificationStreamService.ts.
 */

/**
 * An approval targets a user or a team, never both (a CHECK of the
 * `workflow_approval_requests` table).
 */
export type ApprovalTarget = { userId: string } | { team: { id: string; name: string } }

export type PendingApprovalInput = {
  id: string
  target: ApprovalTarget
  requestedAt?: string
}

/** One row of the producer's query, before its response map. */
function pendingApprovalRow(input: PendingApprovalInput) {
  const team = 'team' in input.target ? input.target.team : null
  return {
    id: input.id,
    recipeNamespace: 'sandbox-recipes',
    recipeName: 'approve-release',
    requestedAt: input.requestedAt ?? '2026-12-01T10:00:00.000Z',
    // The renderer drops expired approvals by the real clock.
    expiresAt: '2099-12-01T10:00:00.000Z',
    payload: { message: 'Approve the release?' },
    correlation: null,
    targetUserId: 'userId' in input.target ? input.target.userId : null,
    targetTeamId: team?.id ?? null,
    targetTeamName: team?.name ?? null,
  }
}

export function pendingApproval(input: PendingApprovalInput): PendingWorkflowApproval {
  const row = pendingApprovalRow(input)
  return {
    id: row.id,
    recipeNamespace: row.recipeNamespace,
    recipeName: row.recipeName,
    requestedAt: row.requestedAt,
    expiresAt: row.expiresAt,
    payload: row.payload,
    correlation: row.correlation,
    target: {
      userId: row.targetUserId,
      teamId: row.targetTeamId,
      teamName: row.targetTeamName,
    },
  }
}

export function approvalRequestedEvent(approval: PendingWorkflowApproval) {
  const id = crypto.randomUUID()
  return {
    type: 'approval.requested' as const,
    id,
    cursor: `${new Date(approval.requestedAt).toISOString()}::${id}`,
    approval,
    observedAt: new Date().toISOString(),
  }
}

export function notificationSnapshotEvent(items: PendingWorkflowApproval[]) {
  return {
    type: 'notification.snapshot' as const,
    items,
    cursor: items.map(item => approvalRequestedEvent(item).cursor).at(-1) ?? null,
    observedAt: new Date().toISOString(),
  }
}
