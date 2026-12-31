import type { DbClient } from '../../db.js'
import { revokeControlAdminInvitations } from '../controlAdminInvitationRevocation.js'
import { gfsDesktopOperatorLinkService } from '../gfsDesktopOperatorLinkService.js'

/**
 * Ends what a member account holds only as an administrator: the open invitations
 * of administrators that it has issued, and the link of the Desktop user who works
 * with its rights in the file system. That Desktop user goes on as a member. While
 * the link of somebody who does not administer any more is active, all of their
 * requests for files are refused, those for their own included.
 *
 * It belongs into the transaction that demotes or removes the person, after the
 * `users` rows are locked and before a membership or a grant is.
 */
export async function endAdministrationInTransaction(
  db: DbClient,
  input: {
    userId: string
    /** The administrator who does it. */
    byUserId: string
    /** The person goes on as a member. */
    demoted: boolean
    reason: string
    requestId: string | null
    operationId: string
  }
): Promise<void> {
  const { userId, byUserId, demoted, reason, requestId, operationId } = input
  await revokeControlAdminInvitations(db, { invitedByMemberId: userId })
  await gfsDesktopOperatorLinkService.retireParentInTransaction(db, {
    kind: 'canonical_admin',
    parentId: userId,
    actor: { kind: 'canonical_admin', userId: byUserId },
    reason,
    requestId,
    operationId,
    demoted,
  })
}
