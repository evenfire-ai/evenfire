import type { DbClient } from '../db.js'
import { sameBindingKey } from './identity/accountBinding.js'

/**
 * One invitation, or all that an old administrator account or a member account has
 * issued. `memberInvitationId` is one that a member account has issued, and
 * `memberInvitationsTo` are all of those to one address. Both leave an invitation of
 * the old accounts as it is.
 *
 * With unified accounts the invitations to an address end when the account with it gets
 * another one, is removed, or becomes an administrator. A link cannot be used while an
 * account has its address, but without this it would work again once the address is free.
 */
export type RevokedAdminInvitations =
  | { invitationId: string }
  | { memberInvitationId: string }
  | { memberInvitationsTo: string }
  | { invitedByAdminId: string }
  | { invitedByMemberId: string }

/**
 * Revokes pending and opened invitations of administrators. Each one and its
 * paired silent Desktop invitation share the email and are revoked in one
 * statement, so no paired Desktop access remains.
 *
 * What a member account has issued is paired by the key that binds an address to
 * an account there (`users_email_binding_key`), and `memberInvitationsTo` finds them by
 * it. The caller holds the `users` row of who has the address.
 */
export async function revokeControlAdminInvitations(
  db: DbClient,
  selector: RevokedAdminInvitations
): Promise<void> {
  const [predicate, value, address] =
    'invitedByMemberId' in selector
      ? [
          'invited_by_canonical_admin_user_id = $1::uuid',
          selector.invitedByMemberId,
          'lower(btrim(email))',
        ]
      : 'memberInvitationId' in selector
        ? [
            `id = $1::uuid AND regime = 'canonical'`,
            selector.memberInvitationId,
            'lower(btrim(email))',
          ]
        : 'memberInvitationsTo' in selector
          ? [
              `${sameBindingKey('email', '$1::text')} AND regime = 'canonical'`,
              selector.memberInvitationsTo,
              'lower(btrim(email))',
            ]
          : 'invitedByAdminId' in selector
            ? ['invited_by_admin_id = $1::uuid', selector.invitedByAdminId, 'lower(email)']
            : ['id = $1::uuid', selector.invitationId, 'lower(email)']

  await db.query(
    `WITH revoked AS (
       UPDATE control_admin_invitations
          SET status = 'revoked'
        WHERE ${predicate}
          AND status IN ('pending', 'opened')
        RETURNING email
     )
     UPDATE invitations
        SET status = 'revoked'
      WHERE purpose = 'admin_desktop_access'
        AND status = 'pending'
        AND ${address} IN (SELECT ${address} FROM revoked)`,
    [value]
  )
}
