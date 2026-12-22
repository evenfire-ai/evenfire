import { apiGet, apiSend } from './api'

export type WorkflowApprovalMediumAccount = {
  id: string
  userId: string
  medium: 'telegram' | 'slack' | 'teams'
  providerUserId: string
  providerWorkspaceId: string | null
  providerChannelId: string | null
  /** The name stored with the account, when it has one. */
  displayName: string | null
  isPreferred?: boolean
}

/**
 * The name shown for an account: its own, or the member's when it has none. A blank name counts as
 * none, and so does an answer without the field.
 */
export function approvalMediumAccountName(
  account: WorkflowApprovalMediumAccount,
  memberName: string
): string {
  return account.displayName?.trim() || memberName
}

/** An active Slack or Teams identity of the user; its key has no active account with a conversation. */
export type ExternalChannelIdentityWithoutConversation = {
  id: string
  medium: 'slack' | 'teams'
  /** The scope of the identity's key: the Slack workspace or the Teams tenant. */
  providerWorkspaceId: string
  createdAt: string
}

export type ExternalChannelLinkEndReason =
  | 'user_unlink'
  | 'admin_removal'
  | 'retire'
  | 'email_revalidation'

/** A Slack or Teams identity of the user that no longer links the user to the medium. */
export type EndedExternalChannelIdentity = {
  id: string
  medium: 'slack' | 'teams'
  reason: ExternalChannelLinkEndReason
  /** ISO 8601 timestamp of the end of the link. */
  endedAt: string
}

export type AdminUserWorkflowApprovalMediumList = {
  items: WorkflowApprovalMediumAccount[]
  identities: ExternalChannelIdentityWithoutConversation[]
  /** Newest first; the server bounds the list. */
  endedIdentities: EndedExternalChannelIdentity[]
}

/**
 * Reads the user's accounts with a conversation, identities without a conversation and ended links. The list
 * answer always carries the three arrays; an answer that lacks one of them is refused instead of
 * read as empty.
 */
export async function getAdminUserWorkflowApprovalMediums(
  userId: string
): Promise<AdminUserWorkflowApprovalMediumList> {
  const response = (await apiGet(
    `/api/v1/admin/users/${encodeURIComponent(userId)}/workflow-approval-mediums`
  )) as Partial<AdminUserWorkflowApprovalMediumList> | undefined
  if (
    !Array.isArray(response?.items) ||
    !Array.isArray(response?.identities) ||
    !Array.isArray(response?.endedIdentities)
  ) {
    throw new Error('Linked accounts answer is incomplete')
  }
  return {
    items: response.items,
    identities: response.identities,
    endedIdentities: response.endedIdentities,
  }
}

export async function preferAdminUserWorkflowApprovalMedium(userId: string, accountId: string) {
  return apiSend(
    'PUT',
    `/api/v1/admin/users/${encodeURIComponent(userId)}/workflow-approval-mediums/${encodeURIComponent(accountId)}/preference`,
    {}
  ) as Promise<{ ok: true; account: WorkflowApprovalMediumAccount }>
}

export async function revokeAdminUserWorkflowApprovalMedium(userId: string, accountId: string) {
  return apiSend(
    'DELETE',
    `/api/v1/admin/users/${encodeURIComponent(userId)}/workflow-approval-mediums/${encodeURIComponent(accountId)}`,
    {}
  ) as Promise<void>
}

export async function removeAdminUserExternalChannelIdentity(userId: string, identityId: string) {
  return apiSend(
    'DELETE',
    `/api/v1/admin/users/${encodeURIComponent(userId)}/workflow-approval-mediums/identities/${encodeURIComponent(identityId)}`,
    {}
  ) as Promise<void>
}
