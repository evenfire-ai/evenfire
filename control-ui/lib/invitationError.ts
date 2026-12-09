import type { ApiRequestError } from './api.types'

export type RetiredMemberInvitation = {
  /** When the member was removed; null when the answer does not carry it. */
  removedAt: string | null
  userId: string | null
}

function bodyString(body: Record<string, unknown> | undefined, key: string): string | null {
  const value = body?.[key]
  return typeof value === 'string' && value.trim() ? value : null
}

/**
 * Reads a failed invitation request. The invitation guard answers 409
 * `member_email_retired` for a removed member's address, with the removal time
 * and user id in the body; the screen then asks the admin to confirm a restore
 * and resends the request with `restoreRemovedMember`. Keyed on the
 * machine-readable code, not the message text. Returns undefined for any other
 * error, so each screen keeps its own handling.
 */
export function describeRetiredMemberInvitationError(
  error: unknown
): RetiredMemberInvitation | undefined {
  if (!(error instanceof Error)) return undefined
  const apiError = error as ApiRequestError
  if (apiError.code !== 'member_email_retired') return undefined
  return {
    removedAt: bodyString(apiError.body, 'removedAt'),
    userId: bodyString(apiError.body, 'userId'),
  }
}

/**
 * Message for a failed confirmed re-invite. `formatApiError` prefixes every
 * status error with "409 Conflict - "; for `member_not_removed` (the address
 * is no longer a removed member's) the route's own message reads cleaner.
 */
export function describeRestoreInvitationError(error: unknown): string {
  if (!(error instanceof Error)) return 'Failed to create invitation'
  const apiError = error as ApiRequestError
  if (apiError.code === 'member_not_removed') {
    return bodyString(apiError.body, 'message') ?? error.message
  }
  return error.message
}
