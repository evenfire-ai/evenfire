import type {
  AddressChange,
  AddressLookup,
  AdministratorList,
  DesignationResult,
  ExpectedAccount,
  InvitationOutcome,
  ObservedChange,
  OnboardingMailRequest,
  OperatorLink,
} from './administrators.types'
import { apiGet, apiSend } from './api'

/**
 * The requests with which administrators manage administrators when an administrator is a
 * member account. The ones for the old accounts are in ./api.
 */

const userPath = (userId: string) => `/api/v1/admin/users/${encodeURIComponent(userId)}`

const operatorLinkPath = (userId: string) =>
  `/api/v1/admin/control-admins/${encodeURIComponent(userId)}/gfs-operator-link`

const once = (idempotencyKey: string) => ({ 'Idempotency-Key': idempotencyKey })

/** With a signal a read is not shared with one that began earlier, before a change. */
export async function getAdministrators(signal: AbortSignal): Promise<AdministratorList> {
  return apiGet('/api/v1/admin/control-admins', {}, { signal }) as Promise<AdministratorList>
}

export async function lookUpAddress(email: string): Promise<AddressLookup> {
  return apiSend('POST', '/api/v1/admin/control-admin-invitations/lookup', {
    email,
  }) as Promise<AddressLookup>
}

/** Promotes the member who has the address, or invites somebody without an account. */
export async function inviteAdministrator(
  email: string,
  expected: ExpectedAccount,
  idempotencyKey: string
): Promise<InvitationOutcome> {
  return apiSend(
    'POST',
    '/api/v1/admin/control-admin-invitations',
    { email, expected },
    {},
    once(idempotencyKey)
  ) as Promise<InvitationOutcome>
}

export async function promoteMember({
  userId,
  observedGeneration,
  idempotencyKey,
}: ObservedChange): Promise<DesignationResult> {
  return apiSend(
    'POST',
    `${userPath(userId)}/promote`,
    { observedGeneration },
    {},
    once(idempotencyKey)
  ) as Promise<DesignationResult>
}

/** Tells an administrator by mail that they are one. The same key sends the same mail again. */
export async function sendOnboardingEmail({
  userId,
  observedGeneration,
  observedEmail,
  idempotencyKey,
}: OnboardingMailRequest): Promise<{ sent: true }> {
  return apiSend(
    'POST',
    `/api/v1/admin/control-admins/${encodeURIComponent(userId)}/onboarding-email`,
    { observedGeneration, observedEmail },
    {},
    once(idempotencyKey)
  ) as Promise<{ sent: true }>
}

export async function demoteAdministrator({
  userId,
  observedGeneration,
  idempotencyKey,
}: ObservedChange): Promise<DesignationResult> {
  return apiSend(
    'POST',
    `${userPath(userId)}/demote`,
    { observedGeneration, confirm: { action: 'demote', userId } },
    {},
    once(idempotencyKey)
  ) as Promise<DesignationResult>
}

/** Removes a person, administrator or not. */
export async function removePerson({
  userId,
  observedGeneration,
  idempotencyKey,
}: ObservedChange): Promise<{ deleted: boolean; id: string }> {
  return apiSend(
    'DELETE',
    userPath(userId),
    {
      reason: 'control_ui_user_retirement',
      observedGeneration,
      confirm: { action: 'retire', userId },
    },
    {},
    once(idempotencyKey)
  ) as Promise<{ deleted: boolean; id: string }>
}

/** For somebody else. The own address changes only after a confirmation by mail. */
export async function changeMemberAddress({
  userId,
  ...change
}: AddressChange): Promise<DesignationResult & { email: string }> {
  return apiSend('POST', `${userPath(userId)}/email`, change) as Promise<
    DesignationResult & { email: string }
  >
}

export async function getOperatorLink(userId: string, signal?: AbortSignal): Promise<OperatorLink> {
  return apiGet(operatorLinkPath(userId), {}, { signal }) as Promise<OperatorLink>
}

/** `revoked: false`: there was nothing left to revoke. */
export async function revokeOperatorLink(link: OperatorLink): Promise<{ revoked: boolean }> {
  return apiSend('DELETE', operatorLinkPath(link.canonicalAdminUserId), {
    generation: link.generation,
    rowVersion: link.rowVersion,
    reason: 'control_ui_revoke',
  }) as Promise<{ revoked: boolean }>
}

/** Sends back what was read. If one value is not the current one any more, nothing is changed. */
export async function reactivateOperatorLink(link: OperatorLink): Promise<{ reactivated: true }> {
  const { parentGeneration, predecessorId, lineageGeneration, rowVersion } = link
  return apiSend('POST', `${operatorLinkPath(link.canonicalAdminUserId)}/reactivate`, {
    parentGeneration,
    predecessorId,
    lineageGeneration,
    rowVersion,
    reason: 'control_ui_reactivate',
  }) as Promise<{ reactivated: true }>
}
