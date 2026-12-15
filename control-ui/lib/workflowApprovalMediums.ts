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

/** An active external channel identity of the user that has no active approval DM of its key. */
export type ExternalChannelIdentityWithoutConversation = {
  id: string
  medium: 'slack' | 'teams'
  providerWorkspaceId: string
  createdAt: string
}

export async function getAdminUserWorkflowApprovalMediums(userId: string) {
  return apiGet(
    `/api/v1/admin/users/${encodeURIComponent(userId)}/workflow-approval-mediums`
  ) as Promise<{
    items?: WorkflowApprovalMediumAccount[]
    identities?: ExternalChannelIdentityWithoutConversation[]
  }>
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
