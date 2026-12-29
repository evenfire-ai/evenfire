import { apiGet, apiSend } from './api'

export type WorkflowApprovalMediumAccount = {
  id: string
  userId: string
  medium: 'telegram' | 'slack' | 'teams'
  providerUserId: string
  providerWorkspaceId: string | null
  providerChannelId: string | null
  isPreferred?: boolean
}

/** An active Slack or Teams identity of the user that has no active approval DM of its key. */
export type ExternalChannelIdentityWithoutConversation = {
  id: string
  medium: 'slack' | 'teams'
  /** The scope of the identity's key: the Slack workspace or the Teams tenant. */
  providerWorkspaceId: string
  createdAt: string
}

export type AdminUserWorkflowApprovalMediumList = {
  items: WorkflowApprovalMediumAccount[]
  identities: ExternalChannelIdentityWithoutConversation[]
}

/**
 * Reads the user's approval DMs and identities without a conversation. The list answer always
 * carries both arrays; an answer that lacks one of them is refused instead of read as empty.
 */
export async function getAdminUserWorkflowApprovalMediums(
  userId: string
): Promise<AdminUserWorkflowApprovalMediumList> {
  const response = (await apiGet(
    `/api/v1/admin/users/${encodeURIComponent(userId)}/workflow-approval-mediums`
  )) as Partial<AdminUserWorkflowApprovalMediumList> | undefined
  if (!Array.isArray(response?.items) || !Array.isArray(response?.identities)) {
    throw new Error('Approval DM list answer is incomplete')
  }
  return { items: response.items, identities: response.identities }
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
