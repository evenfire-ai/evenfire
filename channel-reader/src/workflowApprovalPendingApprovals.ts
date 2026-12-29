import type { ApprovalRequestedNotificationDelivery } from './notificationDeliveryClient'
import type { ProviderIdentity } from './types'

type PendingWorkflowApprovalState = {
  approvalRequestId: string
  createdAt: Date
}

/** Stale workflow approval command bindings are cleaned up after this interval. */
const PENDING_WORKFLOW_APPROVAL_TTL_MS = 10 * 60 * 1000

type WorkflowApprovalKeyParts = {
  medium: ProviderIdentity['medium']
  providerWorkspaceId?: string | null
  providerChannelId: string
  /** The person, as control-api names the recipient of a claimed delivery. */
  recipientKey: string
}

function workflowApprovalKey(parts: WorkflowApprovalKeyParts, recipeName: string): string {
  return [
    parts.medium,
    parts.providerWorkspaceId ?? '',
    parts.providerChannelId,
    parts.recipientKey,
    recipeName,
  ].join('\0')
}

/**
 * The key a typed command's sender is looked up under. control-api claims a Teams
 * approval for the person's Microsoft Entra object id in lower case, not for the
 * bot-scoped id a Teams message carries, so a Teams sender is matched by
 * `providerDirectoryUserId`. A Teams sender without one has no key: nothing is
 * cached for it and its command is resolved through mcp-host.
 */
function senderKey(identity: ProviderIdentity, recipeName: string): string | null {
  const base = {
    medium: identity.medium,
    providerWorkspaceId: identity.providerWorkspaceId,
    providerChannelId: identity.providerChannelId,
  }
  if (identity.medium !== 'teams') {
    return workflowApprovalKey({ ...base, recipientKey: identity.providerUserId }, recipeName)
  }
  const objectId = identity.providerDirectoryUserId?.trim().toLowerCase()
  return objectId ? workflowApprovalKey({ ...base, recipientKey: objectId }, recipeName) : null
}

export class WorkflowApprovalPendingApprovals {
  private readonly approvalsByKey = new Map<string, PendingWorkflowApprovalState[]>()

  track(delivery: ApprovalRequestedNotificationDelivery): void {
    this.prune()
    const key = workflowApprovalKey(
      {
        medium: delivery.medium,
        providerWorkspaceId: delivery.providerWorkspaceId,
        providerChannelId: delivery.providerChannelId,
        recipientKey: delivery.providerUserId,
      },
      delivery.payload.recipeName
    )
    const existing = this.approvalsByKey.get(key) ?? []
    const next = existing.filter(
      approval => approval.approvalRequestId !== delivery.payload.approvalRequestId
    )
    next.push({
      approvalRequestId: delivery.payload.approvalRequestId,
      createdAt: new Date(),
    })
    this.approvalsByKey.set(key, next)
  }

  list(identity: ProviderIdentity, recipeName: string): PendingWorkflowApprovalState[] {
    this.prune()
    const key = senderKey(identity, recipeName)
    if (!key) return []
    return this.approvalsByKey.get(key) ?? []
  }

  replace(identity: ProviderIdentity, recipeName: string, approvalRequestId: string): void {
    this.prune()
    const key = senderKey(identity, recipeName)
    if (!key) throw new Error('workflow_approval_sender_key_missing')
    this.approvalsByKey.set(key, [{ approvalRequestId, createdAt: new Date() }])
  }

  clear(identity: ProviderIdentity, recipeName: string): void {
    const key = senderKey(identity, recipeName)
    if (!key) throw new Error('workflow_approval_sender_key_missing')
    this.approvalsByKey.delete(key)
  }

  forget(approvalRequestId: string): void {
    for (const [key, approvals] of this.approvalsByKey) {
      const remaining = approvals.filter(
        approval => approval.approvalRequestId !== approvalRequestId
      )
      if (remaining.length > 0) {
        this.approvalsByKey.set(key, remaining)
      } else {
        this.approvalsByKey.delete(key)
      }
    }
  }

  private prune(): void {
    const cutoff = Date.now() - PENDING_WORKFLOW_APPROVAL_TTL_MS
    for (const [key, approvals] of this.approvalsByKey) {
      const active = approvals.filter(approval => approval.createdAt.getTime() >= cutoff)
      if (active.length > 0) {
        this.approvalsByKey.set(key, active)
      } else {
        this.approvalsByKey.delete(key)
      }
    }
  }
}
