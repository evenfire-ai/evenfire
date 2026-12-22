import { type DbClient, pool, withTransaction } from '../db.js'
import { lockExternalChannelIdentityKey } from './externalChannelIdentityKeyLock.js'
import {
  disableExternalChannelIdentityKey,
  selectIdentitiesOfKeyForUpdate,
} from './externalChannelIdentityService.js'
import type {
  ExternalChannelIdentityKey,
  ExternalChannelMedium,
  ExternalChannelMediumAdapter,
} from './externalChannelMediumAdapters.js'
import { AdministrativeEventService } from './tracing/administrativeEvents.js'
import { CONTROL_API_LOCAL_ADMINISTRATIVE_PRINCIPAL_V1 } from './tracing/controlApiLocalAdministrativeBindingResolver.js'
import { canonicalTracingEnvironment } from './tracing/environment.js'

/**
 * What a new provider lookup does to an External channel identity that was
 * linked by email: the link is stamped as checked, or it is ended.
 */

const administrativeEvents = new AdministrativeEventService({
  transaction: async () => {
    throw new Error('administrative event append requires the caller transaction')
  },
})

/** The provider answers that end an email link. */
export type EmailLinkEndOutcome =
  | { kind: 'email_changed'; providerEmail: string }
  | { kind: 'not_email_linkable' }

/**
 * Records that the provider confirmed the link now. An identity that was ended,
 * or that a code confirm took over, since the caller read it is left as it is.
 */
export async function stampEmailLink(identityId: string): Promise<void> {
  await stampActiveEmailLink(pool, identityId)
}

async function stampActiveEmailLink(
  db: Pick<DbClient, 'query'>,
  identityId: string
): Promise<void> {
  await db.query(
    `UPDATE external_channel_identities
        SET email_checked_at = now()
      WHERE id = $1 AND disabled_at IS NULL AND origin = 'email'`,
    [identityId]
  )
}

/**
 * Ends the email link `identityId` after a lookup that no longer supports it,
 * in one transaction: the key's identity and account rows are disabled, the
 * preferences that pointed at them are cleared and one administrative event is
 * appended. A failed append rolls all of it back and its error propagates.
 *
 * The lookup ran with no lock held, so the link and the member are read again
 * under the locks, taken in the order `externalChannelIdentityKeyLock.ts`
 * documents, with the event's own lock last:
 *
 * - `unchanged`: the link was ended or became a code link since, or, for
 *   `email_changed`, the member is no longer active. Nothing is written.
 * - `stamped`: the member's email now equals the provider's, so the link holds.
 * - `ended`: the link was ended here.
 */
export async function endEmailLink(params: {
  adapter: ExternalChannelMediumAdapter
  key: ExternalChannelIdentityKey
  identityId: string
  userId: string
  outcome: EmailLinkEndOutcome
}): Promise<'ended' | 'stamped' | 'unchanged'> {
  const { adapter, key, identityId, userId, outcome } = params
  return withTransaction(async db => {
    const memberResult = await db.query(
      `SELECT lifecycle_state = 'active' AS "active",
              lower(email) = lower($2::text) AS "hasProviderEmail"
         FROM users
        WHERE id = $1
          FOR SHARE`,
      [userId, outcome.kind === 'email_changed' ? outcome.providerEmail : null]
    )
    const member = memberResult.rows[0] as
      | { active: boolean; hasProviderEmail: boolean | null }
      | undefined
    await lockExternalChannelIdentityKey(db, adapter.medium, key)
    await selectIdentitiesOfKeyForUpdate(db, adapter, key)
    const link = await db.query(
      `SELECT 1
         FROM external_channel_identities
        WHERE id = $1 AND disabled_at IS NULL AND origin = 'email'`,
      [identityId]
    )
    if ((link.rowCount ?? 0) === 0) return 'unchanged'
    if (outcome.kind === 'email_changed') {
      if (!member?.active) return 'unchanged'
      if (member.hasProviderEmail) {
        await stampActiveEmailLink(db, identityId)
        return 'stamped'
      }
    }
    await disableExternalChannelIdentityKey(db, adapter, key, 'email_revalidation')
    await appendLinkEndedEvent(db, {
      medium: adapter.medium,
      identityId,
      userId,
      reason: outcome.kind,
    })
    return 'ended'
  })
}

/** The event names the identity and the member; no email or provider account id is recorded. */
async function appendLinkEndedEvent(
  db: DbClient,
  params: {
    medium: ExternalChannelMedium
    identityId: string
    userId: string
    reason: EmailLinkEndOutcome['kind']
  }
): Promise<void> {
  const targetRef = `external_channel_identity:${params.identityId}`
  await administrativeEvents.appendInTransaction(
    db,
    CONTROL_API_LOCAL_ADMINISTRATIVE_PRINCIPAL_V1,
    {
      action: 'external_channel_link_ended',
      outcome: 'committed',
      operatorSub: null,
      operationId: null,
      relatedRunId: null,
      requestId: null,
      targetType: 'external_channel_identity',
      targetRef,
      environment: canonicalTracingEnvironment(),
      tenantId: null,
      teamId: null,
      namespace: null,
      sourceAuditRef: null,
      targetUserId: params.userId,
    },
    {
      kind: 'service_action',
      sourceEventId: `${targetRef}:ended`,
      occurredAt: new Date().toISOString(),
      reasonCode: params.reason,
      payload: { resource_class: params.medium },
    }
  )
}
