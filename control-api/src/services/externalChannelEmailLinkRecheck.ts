import { type DbClient, pool, withTransaction } from '../db.js'
import type { K8sGateway } from '../k8s.js'
import { rootLogger } from '../observability/logger.js'
import { lockExternalChannelIdentityKey } from './externalChannelIdentityKeyLock.js'
import {
  disableExternalChannelIdentityKey,
  lookupSlackSenderEmail,
  selectIdentitiesOfKeyForUpdate,
} from './externalChannelIdentityService.js'
import { enterLookupGate, settleLookup } from './externalChannelLookupPause.js'
import type {
  ExternalChannelIdentityKey,
  ExternalChannelMedium,
  ExternalChannelMediumAdapter,
} from './externalChannelMediumAdapters.js'
import { hasProviderAddress } from './identity/accountBinding.js'
import { type TeamsMemberCause, lookupTeamsMemberCause } from './teamsMemberLookup.js'
import { AdministrativeEventService } from './tracing/administrativeEvents.js'
import { CONTROL_API_LOCAL_ADMINISTRATIVE_PRINCIPAL_V1 } from './tracing/controlApiLocalAdministrativeBindingResolver.js'
import { canonicalTracingEnvironment } from './tracing/environment.js'

/**
 * The daily recheck of an External channel identity that was linked by email:
 * whether it is due, the provider lookup, and what the answer does to the link,
 * which is stamped as checked, left unstamped or ended.
 *
 * No transaction is open and no lock is held during the lookup. Nothing here
 * logs an email address, a token or a provider response body.
 *
 * `externalChannelIdentityService.ts` and this module may import each other, so
 * nothing of that module is used while this one loads.
 */
const log = rootLogger.child({ module: 'external-channel-email-link-recheck' })

const EMAIL_LINK_RECHECK_INTERVAL = "interval '1 day'"

/**
 * The limit of all provider calls of one recheck together. A decision waits for
 * its recheck, and the approval reader gives up on a decision after 5 s.
 */
const EMAIL_LINK_RECHECK_TIMEOUT_MS = 3000

const administrativeEvents = new AdministrativeEventService({
  transaction: async () => {
    throw new Error('administrative event append requires the caller transaction')
  },
})

/** The CommunicationChannel that received the message, or that the decision is matched with. */
type ReceivingChannel = { hostRef: string; namespace: string; name: string; ref: string }

/**
 * - `not_applicable`: the key has no active email link, or the link is due but
 *   the request names no channel, a channel other than the one it is matched
 *   with, or one that `ownsChannel` refuses.
 * - `fresh`: the link was checked less than a day ago.
 * - `kept`: the link was due and this recheck did not end it.
 * - `ended`: this recheck ended the link.
 */
export type EmailLinkRecheckResult = 'not_applicable' | 'fresh' | 'kept' | 'ended'

type LookupFailure = NonNullable<Parameters<typeof settleLookup>[0]['failure']>

/** What the lookup means for the link, the same for every medium. */
type LinkFinding =
  /** Keeps the link when the member still has this email, else ends it. */
  | { action: 'compare'; providerEmail: string }
  | { action: 'end'; outcome: EmailLinkEndOutcome }
  | { action: 'keep'; cause: string; stamp: boolean; failure: LookupFailure | null }

/**
 * Checks the key's email link with the provider again when its last check is a
 * day old or missing, and stamps, keeps or ends it. The caller runs it before it
 * reads the sender's account or identity, and with no transaction open.
 *
 * A code link and a link that is not due cost one database read:
 * `resolveChannel` and `ownsChannel` are called for a due email link only, and
 * the provider is asked only when `ownsChannel` allows the channel. Requests that
 * read the link as due at the same time each run their own lookup.
 *
 * An error of `resolveChannel`, `ownsChannel` or the database propagates.
 * `conversationId` and `serviceUrl` are those of the request; only the Teams
 * lookup reads them.
 */
export async function recheckEmailLinkIfDue(params: {
  adapter: ExternalChannelMediumAdapter
  key: ExternalChannelIdentityKey
  resolveChannel: () => ReceivingChannel | null | Promise<ReceivingChannel | null>
  gateway: K8sGateway
  ownsChannel: () => Promise<boolean>
  conversationId: string | null
  serviceUrl: string | null
}): Promise<EmailLinkRecheckResult> {
  const { adapter, key } = params
  const { medium } = adapter
  const link = await readActiveIdentity(medium, key)
  if (link?.origin !== 'email') return 'not_applicable'
  if (!link.due) return 'fresh'

  const channel = await params.resolveChannel()
  if (!channel) return 'not_applicable'
  if (!(await params.ownsChannel())) return 'not_applicable'

  const gate = await enterLookupGate(channel.ref, medium)
  if (gate.state === 'paused') return 'kept'
  const finding = await lookUpLink({ ...params, channel })
  await settleLookup({
    ref: channel.ref,
    medium,
    gate,
    failure: finding.action === 'keep' ? finding.failure : null,
  })

  switch (finding.action) {
    case 'keep':
      log.warn(
        { communicationChannelRef: channel.ref, medium, cause: finding.cause },
        'external channel email link kept without a confirmed email'
      )
      if (finding.stamp) await stampEmailLink(link.id)
      return 'kept'
    case 'compare':
      if (await memberHasEmail(link.userId, finding.providerEmail)) {
        await stampEmailLink(link.id)
        return 'kept'
      }
      return endCheckedLink(adapter, key, link, {
        kind: 'email_changed',
        providerEmail: finding.providerEmail,
      })
    case 'end':
      return endCheckedLink(adapter, key, link, finding.outcome)
    default: {
      const unhandled: never = finding
      throw new Error(`Unhandled email link finding: ${(unhandled as { action: string }).action}`)
    }
  }
}

type ActiveIdentity = { id: string; userId: string; origin: 'email' | 'code'; due: boolean }

async function readActiveIdentity(
  medium: ExternalChannelMedium,
  key: ExternalChannelIdentityKey
): Promise<ActiveIdentity | null> {
  const result = await pool.query(
    `SELECT id, user_id AS "userId", origin,
            (email_checked_at IS NULL
             OR email_checked_at < now() - ${EMAIL_LINK_RECHECK_INTERVAL}) AS due
       FROM external_channel_identities
      WHERE medium = $1 AND provider_scope_id = $2 AND provider_account_id = $3
        AND disabled_at IS NULL`,
    [medium, key.providerScopeId, key.providerAccountId]
  )
  return (result.rows[0] as ActiveIdentity | undefined) ?? null
}

/**
 * Compares with the linked member's own row. A search by email would find no
 * single member when two share the address.
 */
async function memberHasEmail(userId: string, email: string): Promise<boolean> {
  const hasThisEmail = await hasProviderAddress(pool, '$2', email)
  const result = await pool.query(
    `SELECT 1 FROM users
      WHERE id = $1 AND lifecycle_state = 'active' AND ${hasThisEmail}`,
    [userId, email]
  )
  return (result.rowCount ?? 0) > 0
}

async function endCheckedLink(
  adapter: ExternalChannelMediumAdapter,
  key: ExternalChannelIdentityKey,
  link: ActiveIdentity,
  outcome: EmailLinkEndOutcome
): Promise<EmailLinkRecheckResult> {
  const end = await endEmailLink({
    adapter,
    key,
    identityId: link.id,
    userId: link.userId,
    outcome,
  })
  return end === 'ended' ? 'ended' : 'kept'
}

/** Asks the provider of the key's medium, all calls under one time limit. */
async function lookUpLink(params: {
  adapter: ExternalChannelMediumAdapter
  key: ExternalChannelIdentityKey
  channel: ReceivingChannel
  gateway: K8sGateway
  conversationId: string | null
  serviceUrl: string | null
}): Promise<LinkFinding> {
  const { key, channel, gateway } = params
  const { medium } = params.adapter
  const signal = AbortSignal.timeout(EMAIL_LINK_RECHECK_TIMEOUT_MS)
  switch (medium) {
    case 'slack':
      return slackFinding(
        await lookupSlackSenderEmail(
          gateway,
          channel,
          key.providerAccountId,
          key.providerScopeId,
          signal
        )
      )
    case 'teams':
      return teamsFinding(
        await lookupTeamsMemberCause(
          {
            gateway,
            channelNamespace: channel.namespace,
            channelName: channel.name,
            communicationChannelRef: channel.ref,
            hostRef: channel.hostRef,
            providerWorkspaceId: key.providerScopeId,
            // The Teams lookup asks by directory object id, which is the key's account.
            providerUserId: key.providerAccountId,
            providerDirectoryUserId: key.providerAccountId,
            providerChannelId: params.conversationId,
            serviceUrl: params.serviceUrl,
          },
          signal
        )
      )
    default: {
      const unhandled: never = medium
      throw new Error(`Unhandled external channel medium: ${String(unhandled)}`)
    }
  }
}

function slackFinding(lookup: Awaited<ReturnType<typeof lookupSlackSenderEmail>>): LinkFinding {
  switch (lookup.kind) {
    case 'email':
      return { action: 'compare', providerEmail: lookup.email }
    case 'not_email_linkable':
      return { action: 'end', outcome: { kind: 'not_email_linkable' } }
    // Slack answered about the sender, so asking again within the day would cost
    // a call per message for the same answer.
    case 'external_team':
    case 'no_email':
    case 'sender_not_found':
      return { action: 'keep', cause: lookup.kind, stamp: true, failure: null }
    // Not stamped: Slack was not asked about the sender, and another channel's
    // bot, of the link's workspace, can check the link.
    case 'workspace_mismatch':
      return { action: 'keep', cause: lookup.kind, stamp: false, failure: null }
    case 'permission_missing':
      return {
        action: 'keep',
        cause: lookup.kind,
        stamp: false,
        failure: { cause: 'permission_missing', retryAfterSeconds: null },
      }
    case 'failed':
      return {
        action: 'keep',
        cause: lookup.kind,
        stamp: false,
        failure: { cause: 'failed', retryAfterSeconds: lookup.retryAfterSeconds },
      }
    default: {
      const unhandled: never = lookup
      throw new Error(
        `Unhandled Slack sender lookup outcome: ${(unhandled as { kind: string }).kind}`
      )
    }
  }
}

function teamsFinding(lookup: TeamsMemberCause): LinkFinding {
  switch (lookup.kind) {
    case 'email':
      return { action: 'compare', providerEmail: lookup.email }
    case 'not_email_linkable':
      return { action: 'end', outcome: { kind: 'not_email_linkable' } }
    // Bot Connector answered about the member. Asking again for every message
    // would cost two calls each, with no bound. Another conversation can answer
    // otherwise to a member that this one does not find, so a changed email can
    // be seen up to a day later.
    case 'external_tenant':
    case 'no_email':
    case 'member_not_found':
    case 'member_mismatch':
    case 'incomplete_answer':
      return { action: 'keep', cause: lookup.kind, stamp: true, failure: null }
    // Not stamped: the provider was not asked, and the next request with a usable
    // address and the channel's tenant checks the link.
    case 'tenant_mismatch':
    case 'address_unusable':
      return { action: 'keep', cause: lookup.kind, stamp: false, failure: null }
    case 'failed':
      return {
        action: 'keep',
        cause: lookup.kind,
        stamp: false,
        failure: { cause: 'failed', retryAfterSeconds: null },
      }
    default: {
      const unhandled: never = lookup
      throw new Error(
        `Unhandled Teams member lookup cause: ${(unhandled as { kind: string }).kind}`
      )
    }
  }
}

/** The provider answers that end an email link. */
export type EmailLinkEndOutcome =
  | { kind: 'email_changed'; providerEmail: string }
  | { kind: 'not_email_linkable' }

/**
 * Records that the link was checked with the provider now. An identity that was
 * ended, or that a code confirm took over, since the caller read it is left as it
 * is.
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
  const providerEmail = outcome.kind === 'email_changed' ? outcome.providerEmail : null
  return withTransaction(async db => {
    const hasProviderEmail = await hasProviderAddress(db, '$2::text', providerEmail ?? '')
    const memberResult = await db.query(
      `SELECT lifecycle_state = 'active' AS "active",
              ${hasProviderEmail} AS "hasProviderEmail"
         FROM users
        WHERE id = $1
          FOR SHARE`,
      [userId, providerEmail]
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
