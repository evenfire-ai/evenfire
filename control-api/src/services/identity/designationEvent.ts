import type { DbTransactionClient } from '../../db.js'
import {
  type PermissionOperator,
  appendControlApiPermissionEventsInTransaction,
} from '../tracing/controlApiPermissionEvents.js'

export type RecoveryKind = 'recovery' | 'recovery_with_new_credential'

/**
 * Records in the administrative history that a member account became an administrator,
 * or stopped being one, in the transaction of the change.
 */
export async function recordDesignationEvent(
  db: DbTransactionClient,
  event: {
    operator: PermissionOperator
    userId: string
    promoted: boolean
    requestId: string | null
    operationId?: string
    /**
     * What brought it about, when it was no administrator in Control UI. The view of an
     * event hides a value that could be a secret, as each one with the word password
     * (SENSITIVE_RE in traceSafeFieldProjection.ts).
     */
    detail?: 'first_setup' | 'activation' | RecoveryKind | `invited_by:${string}`
  }
): Promise<void> {
  const { operator, userId, promoted, requestId, operationId, detail } = event
  await appendControlApiPermissionEventsInTransaction(db, {
    operatorSub: operator,
    operationId,
    requestId,
    changes: [
      {
        action: promoted ? 'grant' : 'revoke',
        resourceClass: 'administrator_designation',
        resourceRef: `administrator:${userId}`,
        subject: { kind: 'user', id: userId },
        status: promoted ? 'promoted' : 'demoted',
        detailRef: detail,
      },
    ],
  })
}
