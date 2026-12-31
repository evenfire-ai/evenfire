import { type DbClient, pool, withTransaction } from '../db.js'
import type { K8sGateway } from '../k8s.js'
import { rootLogger } from '../observability/logger.js'
import type {
  CommunicationChannelAccessRefusal,
  CommunicationChannelAccessResult,
} from './communicationChannelAccess.js'
import { hostOwnsCommunicationChannel } from './communicationChannelReader.js'
import { recheckEmailLinkIfDue } from './externalChannelEmailLinkRecheck.js'
import {
  isExcludedFrom,
  readActiveExclusions,
  readKeyLinkState,
} from './externalChannelExclusions.js'
import { lockExternalChannelIdentityKey } from './externalChannelIdentityKeyLock.js'
import { enterLookupGate, settleLookup } from './externalChannelLookupPause.js'
import type {
  ExternalChannelIdentityKey,
  ExternalChannelLookupOutcome,
  ExternalChannelMediumAdapter,
} from './externalChannelMediumAdapters.js'
import {
  AmbiguousAddressError,
  findUserByBinding,
  hasProviderAddress,
  hasProviderAddressWithoutKey,
  usesBindingKey,
} from './identity/accountBinding.js'
import {
  createSlackAuthTestCache,
  isSlackUserNotFoundError,
  slackAuthTest,
  slackUsersInfoEmail,
} from './slackAuthTest.js'
import type { ProviderTargetBindingInput } from './workflowApprovalMediumOperationalIdentityService.js'
import { findVerifiedOperationalMediumAccount } from './workflowApprovalMediumOperationalIdentityService.js'

/**
 * External channel identities (migration 0163_external_channel_identities): one
 * active identity maps an external channel key (Slack workspace and user,
 * Teams tenant and directory object id) to one Evenfire user. This module holds
 * the sender resolve (`resolveExternalChannelSender`, for the mcp-host resolve
 * route and the Teams thread-participation route of the workflow approval
 * reader), the email match, the store that remembers what the
 * lookup of an unlinked sender found (`external_channel_unmatched_senders`),
 * the key-wide disable the unlink and retire paths share, and the account-row
 * disable of a deleted channel.
 *
 * Nothing here logs an email address, a token or a provider response body.
 */
const log = rootLogger.child({ module: 'external-channel-identity' })

const SLACK_EMAIL_SCOPE = 'users:read.email'
const REMEMBERED_LOOKUP_INTERVAL = "interval '1 day'"

/** `auth.test` for the sender email lookup only; the admin permission read asks Slack each time. */
const slackEmailLookupAuthTest = createSlackAuthTestCache()

export type ExternalChannelDisableReason =
  | 'user_unlink'
  | 'admin_removal'
  | 'retire'
  | 'email_revalidation'

export type ResolveExternalChannelSenderInput = {
  providerUserId: string
  providerWorkspaceId: string | null
  providerDirectoryUserId: string | null
  serviceUrl: string | null
  providerChannelId: string
  providerChannelType?: string | null
  providerTarget?: ProviderTargetBindingInput | null
}

export type ResolveExternalChannelSenderDeps = { gateway: K8sGateway }

export type ResolveExternalChannelSenderResult =
  | { ok: true; userId: string }
  | {
      ok: false
      status: 403 | 404 | 502
      error: 'medium_account_not_found' | 'lookup_permission_missing' | 'email_lookup_failed'
    }
  | {
      ok: false
      status: 403
      error: 'communication_channel_access_denied'
      /** `null`: the refusal does not come from the access check of a person. */
      accessRefusal: CommunicationChannelAccessRefusal | null
    }

type ReceivingChannel = { hostRef: string; namespace: string; name: string; ref: string }

const NOT_FOUND = { ok: false, status: 404, error: 'medium_account_not_found' } as const
function accessDenied(
  accessRefusal: CommunicationChannelAccessRefusal | null
): ResolveExternalChannelSenderResult {
  return { ok: false, status: 403, error: 'communication_channel_access_denied', accessRefusal }
}
const LOOKUP_FAILED = { ok: false, status: 502, error: 'email_lookup_failed' } as const
const PERMISSION_MISSING = { ok: false, status: 403, error: 'lookup_permission_missing' } as const

function trimmed(value: string | null | undefined): string {
  return value?.trim() || ''
}

function receivingChannel(target: ProviderTargetBindingInput | null | undefined): {
  hostRef: string
  channel: ReceivingChannel | null
} {
  const hostRef = trimmed(target?.hostRef)
  const namespace = trimmed(target?.communicationChannelNamespace)
  const name = trimmed(target?.communicationChannelName)
  return {
    hostRef,
    channel:
      hostRef && namespace && name
        ? { hostRef, namespace, name, ref: `${namespace}/${name}` }
        : null,
  }
}

/**
 * Resolves a sender of a medium with an adapter to an Evenfire user. Every
 * provider-specific read goes through `adapter`.
 *
 * It has two callers, and neither passes on a `providerTarget.hostRef` it has
 * not checked. The mcp-host resolve route has already refused one that is not
 * among the caller's `hostRefs`. The Teams thread-participation route of the
 * workflow approval reader takes it from the channel resource, not from its
 * caller.
 *
 * First, an active email link of the key whose last
 * check is a day old is checked with the provider again
 * (`recheckEmailLinkIfDue`), so a link that check ends is not found below. Then,
 * in order:
 *
 * 1. An account row of the conversation whose key column holds the adapter's
 *    key value (Slack: sender id; Teams: lower-case directory object id).
 * 2. An active identity of the adapter's key whose user is active; then, with
 *    no active identity (`readKeyLinkState`), the key of an excluded or removed
 *    person answers 403, and a key whose ended identities block an email link
 *    answers 404; and a receiving channel whose `spec.hostRef` is not
 *    `providerTarget.hostRef` answers 403.
 * 3. A sender remembered for the receiving channel and the adapter's medium.
 *    One that could not be matched answers 404 with no lookup. One whose
 *    matched user was denied gets that user's access checked again and, while
 *    it is denied, answers 403 with no lookup. A lookup is remembered for a
 *    day; one that compared emails is forgotten earlier when a user is added
 *    or given another email.
 * 4. The adapter's lookup and match, unless the channel's lookups are paused:
 *    then the provider is not asked and the answer is the one of the failure
 *    that paused them. A missing scope or a failed lookup pauses the channel's
 *    lookups and stores nothing about the sender. A refusal that cannot be
 *    remembered, such as a message workspace other than the bot's, answers 404
 *    with nothing stored; a refusal remembered as `provider_only` answers 404
 *    and is stored. A Slack answer that the sender is not found or not visible
 *    is a refusal that is remembered, not a failure.
 * 5. For an email match, the matched user's access check for the receiving
 *    channel (denied: the sender is remembered and the answer is 403; thrown:
 *    nothing written), then one transaction that writes the identity and the
 *    projected account row together. It reads the exclusions again under its
 *    locks: an excluded user or key answers 403 with nothing written.
 *
 * After steps 1 and 2, the access check and the projection of an account row
 * for the receiving channel. When the identity ended before that projection,
 * the answer is 403 for the key of an excluded or removed person, else 404.
 */
export async function resolveExternalChannelSender(
  input: ResolveExternalChannelSenderInput,
  deps: ResolveExternalChannelSenderDeps,
  adapter: ExternalChannelMediumAdapter
): Promise<ResolveExternalChannelSenderResult> {
  const { hostRef, channel } = receivingChannel(input.providerTarget)
  const key = adapter.identityKey({
    providerWorkspaceId: input.providerWorkspaceId,
    providerUserId: input.providerUserId,
    providerDirectoryUserId: input.providerDirectoryUserId,
  })
  if (channel && key) {
    await recheckEmailLinkIfDue({
      adapter,
      key,
      resolveChannel: () => channel,
      gateway: deps.gateway,
      ownsChannel: () =>
        hostOwnsCommunicationChannel({
          gateway: deps.gateway,
          hostRef,
          communicationChannelRef: channel.ref,
        }),
      conversationId: input.providerChannelId ?? null,
      serviceUrl: input.serviceUrl ?? null,
    })
  }
  const account = await findVerifiedOperationalMediumAccount(
    {
      medium: adapter.medium,
      providerUserId: input.providerUserId,
      providerWorkspaceId: input.providerWorkspaceId,
      providerDirectoryUserId: input.providerDirectoryUserId,
      providerChannelId: input.providerChannelId,
      providerChannelType: input.providerChannelType,
      providerTarget: input.providerTarget,
    },
    undefined,
    adapter.accountRowKey,
    { channelBinding: 'identity-only' }
  )

  if (account) {
    return finishResolve(input, deps, adapter, account.userId, account.communicationChannelRef)
  }

  if (!key) {
    log.warn(
      {
        communicationChannelRef: channel?.ref ?? null,
        outcome: 'identity_key_missing',
      },
      'external channel sender has no identity key'
    )
    return NOT_FOUND
  }

  const identityUserId = await findActiveIdentityUser(pool, adapter, key)
  if (identityUserId) return finishResolve(input, deps, adapter, identityUserId, null)
  const linkState = await readKeyLinkState(pool, { medium: adapter.medium, ...key })
  if (linkState.excluded) return accessDenied('excluded')
  if (linkState.emailLinkBlocked) return NOT_FOUND
  if (!channel) return NOT_FOUND
  // The receiving channel must belong to the Host the caller named before any
  // row of that channel is written or its credentials are read.
  if (
    !(await hostOwnsCommunicationChannel({
      gateway: deps.gateway,
      hostRef,
      communicationChannelRef: channel.ref,
    }))
  ) {
    return accessDenied(null)
  }
  const remembered = await readRememberedSender(channel.ref, adapter, key)
  if (remembered) {
    if (remembered.outcome !== 'match_denied') return NOT_FOUND
    // The remembered user only decides whether a new lookup is worth a provider
    // call. Who gets linked is always the match of the lookup below.
    const access = await readReceivingChannelAccess(
      deps.gateway,
      adapter,
      remembered.matchedUserId,
      channel,
      key.providerScopeId
    )
    if (!access.allowed) return accessDenied(access.accessRefusal)
  }

  const gate = await enterLookupGate(channel.ref, adapter.medium)
  if (gate.state === 'paused') {
    return gate.cause === 'permission_missing' ? PERMISSION_MISSING : LOOKUP_FAILED
  }
  const lookup = await adapter.lookupSenderEmail({
    gateway: deps.gateway,
    channelNamespace: channel.namespace,
    channelName: channel.name,
    communicationChannelRef: channel.ref,
    hostRef: channel.hostRef,
    providerWorkspaceId: input.providerWorkspaceId,
    providerUserId: input.providerUserId,
    providerDirectoryUserId: input.providerDirectoryUserId,
    providerChannelId: input.providerChannelId,
    serviceUrl: input.serviceUrl,
  })
  await settleLookup({
    ref: channel.ref,
    medium: adapter.medium,
    gate,
    failure: lookupFailure(lookup),
  })
  switch (lookup.kind) {
    case 'failed':
      return LOOKUP_FAILED
    case 'permission_missing':
      return PERMISSION_MISSING
    case 'refused_unremembered':
      return NOT_FOUND
    case 'refused_remembered':
      await rememberSender(channel.ref, adapter, key, {
        outcome: 'provider_only',
        matchedUserId: null,
        lookedUpAt: null,
      })
      return NOT_FOUND
    case 'email': {
      const { userId: matchedUserId, lookedUpAt } = await matchActiveUserByEmail(pool, lookup.email)
      if (!matchedUserId) {
        await rememberSender(channel.ref, adapter, key, {
          outcome: 'no_user_match',
          matchedUserId: null,
          lookedUpAt,
        })
        return NOT_FOUND
      }
      // The access read comes before any write: a read that throws leaves
      // nothing, and a denied user leaves no identity and no account row.
      const access = await readReceivingChannelAccess(
        deps.gateway,
        adapter,
        matchedUserId,
        channel,
        key.providerScopeId
      )
      if (!access.allowed) {
        await rememberSender(channel.ref, adapter, key, {
          outcome: 'match_denied',
          matchedUserId,
          lookedUpAt,
        })
        return accessDenied(access.accessRefusal)
      }
      const link = await linkIdentityAndAccountByEmail({
        adapter,
        key,
        userId: matchedUserId,
        providerUserId: input.providerUserId,
        email: lookup.email,
        providerChannelId: input.providerChannelId,
        communicationChannelRef: channel.ref,
      })
      switch (link.kind) {
        case 'linked':
          if (link.created) {
            log.info(
              {
                communicationChannelRef: channel.ref,
                userId: matchedUserId,
                providerScopeId: key.providerScopeId,
                providerAccountId: key.providerAccountId,
              },
              `${adapter.medium} email link created`
            )
          }
          return { ok: true, userId: matchedUserId }
        case 'held':
          return finishResolve(input, deps, adapter, link.userId, null)
        case 'refused':
          return NOT_FOUND
        case 'excluded':
          return accessDenied('excluded')
        default: {
          const unhandled: never = link
          throw new Error(`Unhandled email link outcome: ${(unhandled as { kind: string }).kind}`)
        }
      }
    }
    default: {
      const unhandled: never = lookup
      throw new Error(
        `Unhandled external channel sender lookup outcome: ${(unhandled as { kind: string }).kind}`
      )
    }
  }
}

function readReceivingChannelAccess(
  gateway: K8sGateway,
  adapter: ExternalChannelMediumAdapter,
  userId: string,
  channel: ReceivingChannel,
  providerScopeId: string | null
): Promise<CommunicationChannelAccessResult> {
  return adapter.readChannelAccess({
    gateway,
    userId,
    hostRef: channel.hostRef,
    channelName: channel.name,
    channelNamespace: channel.namespace,
    providerScopeId,
  })
}

async function finishResolve(
  input: ResolveExternalChannelSenderInput,
  deps: ResolveExternalChannelSenderDeps,
  adapter: ExternalChannelMediumAdapter,
  userId: string,
  stepOneRef: string | null
): Promise<ResolveExternalChannelSenderResult> {
  const { channel } = receivingChannel(input.providerTarget)
  if (!channel) return accessDenied(null)
  const access = await readReceivingChannelAccess(
    deps.gateway,
    adapter,
    userId,
    channel,
    input.providerWorkspaceId
  )
  if (!access.allowed) return accessDenied(access.accessRefusal)
  if (stepOneRef === channel.ref) return { ok: true, userId }
  const key = adapter.identityKey({
    providerWorkspaceId: input.providerWorkspaceId,
    providerUserId: input.providerUserId,
    providerDirectoryUserId: input.providerDirectoryUserId,
  })
  if (!key) {
    log.warn(
      {
        communicationChannelRef: channel.ref,
        outcome: 'identity_key_missing',
      },
      'external channel sender has no identity key'
    )
    return accessDenied(null)
  }
  const projected = await projectAccountRow(adapter, {
    userId,
    providerUserId: input.providerUserId,
    key,
    providerChannelId: input.providerChannelId,
    communicationChannelRef: channel.ref,
  })
  if (projected) return { ok: true, userId }
  const linkState = await readKeyLinkState(pool, { medium: adapter.medium, ...key })
  return linkState.excluded ? accessDenied('excluded') : NOT_FOUND
}

async function findActiveIdentityUser(
  db: DbClient,
  adapter: ExternalChannelMediumAdapter,
  key: ExternalChannelIdentityKey
): Promise<string | null> {
  const result = await db.query(
    `SELECT eci.user_id AS "userId"
       FROM external_channel_identities eci
       JOIN users u ON u.id = eci.user_id AND u.lifecycle_state = 'active'
      WHERE eci.medium = $1
        AND eci.provider_scope_id = $2
        AND eci.provider_account_id = $3
        AND eci.disabled_at IS NULL
      LIMIT 1`,
    [adapter.medium, key.providerScopeId, key.providerAccountId]
  )
  return (result.rows[0] as { userId: string } | undefined)?.userId ?? null
}

/** What the last lookup of an unlinked sender found, per receiving channel. */
type RememberedSender =
  | { outcome: 'provider_only' | 'no_user_match'; matchedUserId: null }
  | { outcome: 'match_denied'; matchedUserId: string }

/**
 * A lookup to remember. `lookedUpAt` is the time `matchActiveUserByEmail`
 * returned with the match; it is null for `provider_only`, which compared no
 * email with the users.
 */
type SenderLookup =
  | { outcome: 'provider_only'; matchedUserId: null; lookedUpAt: null }
  | { outcome: 'no_user_match'; matchedUserId: null; lookedUpAt: string }
  | { outcome: 'match_denied'; matchedUserId: string; lookedUpAt: string }

/**
 * Step 3: the sender's row when its lookup is less than a day old, with this
 * message as its last seen time; else null. A row with no outcome was written before
 * migration 0165_external_channel_remembered_senders and is not remembered. A
 * row whose lookup compared the email with the users is not remembered once a
 * user was added, or changed email, after that lookup: the sender may match
 * now. A `provider_only` row compared no email, so no user change concerns it.
 *
 * `users.email_set_at` is the start time of its transaction. A user change that
 * was open while the lookup read `users` therefore has an earlier time than the
 * lookup that missed it, and the row stays remembered until its day ends. The
 * sender is not linked meanwhile; a code links them at once.
 */
async function readRememberedSender(
  ref: string,
  adapter: ExternalChannelMediumAdapter,
  key: ExternalChannelIdentityKey
): Promise<RememberedSender | null> {
  const result = await pool.query(
    `UPDATE external_channel_unmatched_senders sender
        SET last_seen_at = now()
      WHERE sender.communication_channel_ref = $1
        AND sender.medium = $2
        AND sender.provider_scope_id = $3
        AND sender.provider_account_id = $4
        AND sender.outcome IS NOT NULL
        AND sender.looked_up_at > now() - ${REMEMBERED_LOOKUP_INTERVAL}
        AND (sender.outcome = 'provider_only'
             OR COALESCE((SELECT max(email_set_at) FROM users) <= sender.looked_up_at, true))
      RETURNING sender.outcome, sender.matched_user_id AS "matchedUserId"`,
    [ref, adapter.medium, key.providerScopeId, key.providerAccountId]
  )
  return (result.rows[0] as RememberedSender | undefined) ?? null
}

/**
 * Records what one lookup found for the sender; the email itself is not stored.
 * The outcome, the matched user and the lookup time always come from the same
 * lookup, also when the row already exists.
 */
async function rememberSender(
  ref: string,
  adapter: ExternalChannelMediumAdapter,
  key: ExternalChannelIdentityKey,
  lookup: SenderLookup
): Promise<void> {
  await pool.query(
    `INSERT INTO external_channel_unmatched_senders
       (communication_channel_ref, medium, provider_scope_id, provider_account_id,
        first_seen_at, last_seen_at, looked_up_at, outcome, matched_user_id)
     VALUES ($1, $2, $3, $4, now(), now(), COALESCE($5::timestamptz, now()), $6, $7)
     ON CONFLICT (communication_channel_ref, medium, provider_scope_id, provider_account_id)
     DO UPDATE SET last_seen_at = now(),
                   looked_up_at = EXCLUDED.looked_up_at,
                   outcome = EXCLUDED.outcome,
                   matched_user_id = EXCLUDED.matched_user_id`,
    [
      ref,
      adapter.medium,
      key.providerScopeId,
      key.providerAccountId,
      lookup.lookedUpAt,
      lookup.outcome,
      lookup.matchedUserId,
    ]
  )
}

/** Deletes the key's remembered rows in every channel, inside an identity write. */
export async function deleteUnmatchedSendersOfKey(
  db: DbClient,
  adapter: ExternalChannelMediumAdapter,
  key: ExternalChannelIdentityKey
): Promise<void> {
  await db.query(
    `DELETE FROM external_channel_unmatched_senders
      WHERE medium = $1 AND provider_scope_id = $2 AND provider_account_id = $3`,
    [adapter.medium, key.providerScopeId, key.providerAccountId]
  )
}

/**
 * The one active user whose email equals `email`, ignoring case, or null when
 * no user or several match, and the database time of that read as text with its
 * microseconds. With unified accounts it is the user of its binding key, and nobody
 * for an address of another mailbox that lower() takes for the stored one. Both come
 * from one statement, or the time from the first of two, so the time is never later
 * than the view of `users` the match was read from, and a user whose email was set
 * after it (`users.email_set_at`) is one the match may have missed. The match
 * also misses a change still uncommitted at that time, whose `email_set_at` can
 * be earlier (see `readRememberedSender`).
 */
export async function matchActiveUserByEmail(
  db: DbClient,
  email: string
): Promise<{ userId: string | null; lookedUpAt: string }> {
  if (await usesBindingKey(email, db)) {
    const read = await db.query(`SELECT now()::text AS "lookedUpAt"`)
    const { lookedUpAt } = read.rows[0] as { lookedUpAt: string }
    return { userId: await activeUserOfBinding(db, email), lookedUpAt }
  }
  const result = await db.query(
    `SELECT now()::text AS "lookedUpAt",
            ARRAY(
              SELECT id::text FROM users
               WHERE ${await hasProviderAddressWithoutKey('$1')} AND lifecycle_state = 'active'
               LIMIT 2
            ) AS "userIds"`,
    [email]
  )
  const row = result.rows[0] as { lookedUpAt: string; userIds: string[] }
  const [userId, secondUserId] = row.userIds
  return {
    userId: userId !== undefined && secondUserId === undefined ? userId : null,
    lookedUpAt: row.lookedUpAt,
  }
}

/** Two accounts of one address are nobody's match, and findUserByBinding logs them. */
async function activeUserOfBinding(db: DbClient, email: string): Promise<string | null> {
  try {
    const match = await findUserByBinding(db, email)
    return match?.lifecycleState === 'active' ? match.userId : null
  } catch (error) {
    if (error instanceof AmbiguousAddressError) return null
    throw error
  }
}

/** The part of a lookup outcome that pauses the channel's lookups; null when none does. */
function lookupFailure(
  lookup: ExternalChannelLookupOutcome
): Parameters<typeof settleLookup>[0]['failure'] {
  switch (lookup.kind) {
    case 'failed':
      return { cause: 'failed', retryAfterSeconds: lookup.retryAfterSeconds ?? null }
    case 'permission_missing':
      return { cause: 'permission_missing', retryAfterSeconds: null }
    default:
      return null
  }
}

/** The cause the Slack sender lookup ends with; the caller decides the answer and the write. */
type SlackLookupOutcome =
  | { kind: 'email'; email: string }
  | { kind: 'no_email' }
  | { kind: 'sender_not_found' }
  | { kind: 'external_team' }
  | { kind: 'not_email_linkable' }
  | { kind: 'workspace_mismatch' }
  | { kind: 'permission_missing' }
  /** `retryAfterSeconds`: the wait Slack asked for, when it named one. */
  | { kind: 'failed'; retryAfterSeconds: number | null }

/**
 * Step 4: the bot token of the receiving channel, `auth.test` (through a short
 * cache) for its team and scopes (the team must equal the message's workspace `providerScopeId` before
 * `users.info` is called), then `users.info` for the sender's email. Returns
 * one outcome per cause: `sender_not_found` (Slack answers `user_not_found` or
 * `user_not_visible` for the sender), `failed` (token unreadable or missing, or
 * a Slack call that failed for another reason), `workspace_mismatch` (the
 * message's workspace is not the bot's team), `permission_missing` (no
 * `users:read.email` scope), `external_team` (the sender's team is missing or is
 * not the bot's team), `not_email_linkable` (the sender is a guest, a bot or a
 * deactivated account), `no_email` or `email`. Each failure is logged with its provider error code only.
 * `signal` ends the Slack calls early, as their own timeouts do.
 */
export async function lookupSlackSenderEmail(
  gateway: K8sGateway,
  channel: ReceivingChannel,
  providerUserId: string,
  providerScopeId: string,
  signal: AbortSignal | null
): Promise<SlackLookupOutcome> {
  const failed = (
    reason: string,
    retryAfterSeconds: number | null,
    err?: unknown
  ): SlackLookupOutcome => {
    log.warn(
      {
        communicationChannelRef: channel.ref,
        providerError: reason,
        errorName: err instanceof Error ? err.name : undefined,
      },
      'slack email lookup failed'
    )
    return { kind: 'failed', retryAfterSeconds }
  }
  let botToken: string | null
  try {
    botToken = await readSlackChannelBotToken(gateway, channel.namespace, channel.name)
  } catch (err) {
    return failed('bot_token_unreadable', null, err)
  }
  if (!botToken) return failed('bot_token_missing', null)
  let auth: Awaited<ReturnType<typeof slackEmailLookupAuthTest>>
  try {
    auth = await slackEmailLookupAuthTest(botToken, { signal })
  } catch (err) {
    return failed('auth_test_network_error', null, err)
  }
  if (!auth.ok) return failed(auth.providerError, auth.retryAfterSeconds)
  if (auth.teamId !== providerScopeId) {
    log.warn(
      { communicationChannelRef: channel.ref, workspaceMatch: false },
      'slack message workspace differs from the bot team'
    )
    return { kind: 'workspace_mismatch' }
  }
  if (!auth.scopes?.includes(SLACK_EMAIL_SCOPE)) {
    return { kind: 'permission_missing' }
  }
  let info: Awaited<ReturnType<typeof slackUsersInfoEmail>>
  try {
    info = await slackUsersInfoEmail(botToken, providerUserId, { signal })
  } catch (err) {
    return failed('users_info_network_error', null, err)
  }
  if (!info.ok) {
    if (!isSlackUserNotFoundError(info.providerError)) {
      return failed(info.providerError, info.retryAfterSeconds)
    }
    // About this sender only, so it must not pause the channel as a failure does.
    log.warn(
      { communicationChannelRef: channel.ref, providerError: info.providerError },
      'slack sender is not visible to the bot'
    )
    return { kind: 'sender_not_found' }
  }
  if (!info.teamId || info.teamId !== auth.teamId) {
    log.warn(
      { communicationChannelRef: channel.ref, teamMatch: false },
      'slack sender team differs from the bot team'
    )
    return { kind: 'external_team' }
  }
  // Only active full members of the workspace are linked by email, even when the
  // email of another kind of account matches a user.
  if (info.isGuest || info.isBot || info.isDeactivated) {
    return { kind: 'not_email_linkable' }
  }
  return info.email ? { kind: 'email', email: info.email } : { kind: 'no_email' }
}

function isNotFoundError(err: unknown): boolean {
  const e = err as {
    statusCode?: number
    code?: number
    httpStatus?: number
    response?: { statusCode?: number; status?: number }
  }
  return (
    (e?.statusCode ??
      e?.httpStatus ??
      e?.code ??
      e?.response?.statusCode ??
      e?.response?.status) === 404
  )
}

/**
 * The `slack-bot-token` of a CommunicationChannel's credentials Secret (the
 * operator's `credentialsSecretRef`, else `cc-<name>-credentials`, as the
 * credentials route resolves it). Null when the channel, the Secret or the key
 * is absent; any other read error is thrown.
 */
export async function readSlackChannelBotToken(
  gateway: K8sGateway,
  namespace: string,
  name: string
): Promise<string | null> {
  let channel: { spec?: { credentialsSecretRef?: { name?: string } } }
  try {
    channel = (await gateway.getResource(
      'communicationchannels',
      name,
      namespace
    )) as typeof channel
  } catch (err) {
    if (isNotFoundError(err)) return null
    throw err
  }
  const secretName = channel.spec?.credentialsSecretRef?.name || `cc-${name}-credentials`
  let secret: { data?: Record<string, string> }
  try {
    secret = (await gateway.getSecret(secretName, namespace)) as typeof secret
  } catch (err) {
    if (isNotFoundError(err)) return null
    throw err
  }
  const encoded = secret.data?.['slack-bot-token']
  if (!encoded) return null
  return Buffer.from(encoded, 'base64').toString('utf8').trim() || null
}

type EmailLinkResult =
  | { kind: 'linked'; created: boolean }
  | { kind: 'held'; userId: string }
  | { kind: 'refused' }
  | { kind: 'excluded' }

/**
 * Thrown inside the match transaction to roll it back when the key has an
 * ended identity that the transaction did not read before its insert.
 */
class EmailLinkKeyUnlinked extends Error {
  constructor() {
    super('slack_email_link_key_unlinked')
    this.name = 'EmailLinkKeyUnlinked'
  }
}

/**
 * The match transaction, run after the access read passed: the matched user is
 * still active and still has the email the sender was matched by (`email`,
 * compared as `matchActiveUserByEmail` compares it) and is not excluded from the
 * key's workspace or tenant, the key has no active identity and is neither
 * excluded nor blocked, then the identity is written with
 * `origin = 'email'`, then the projected account row of the receiving channel,
 * and last the key's unmatched rows are deleted. The locks are taken in the
 * order `lockExternalChannelIdentityKey` documents: the user row, the key lock,
 * the identities of the key, the account row, the unmatched rows.
 *
 * `held` names the user of an active identity the transaction found. Writers
 * hold the key lock, so only a process of an earlier release can write an
 * identity of the key after that read. For that case `linked` carries
 * `created`, false when an identity of the same user won the insert, and `held`
 * also names another user whose identity won it (no row is written for it here).
 *
 * `refused` means no identity and no account row were created: the user is no
 * longer active or no longer has that email, an ended identity blocks the key,
 * or no active identity could be read after the insert. In that last case the
 * delete of the unmatched rows still commits. When this call created the identity
 * and the key then shows an ended identity that this transaction did not read
 * before, everything rolls back and the unmatched rows stay.
 *
 * `excluded` means nothing was written because an exclusion reaches the matched
 * user or the key. An exclusion locks the user row against `FOR SHARE`: one that
 * committed before this read is seen, and a later one waits for this transaction
 * and then ends the link it wrote.
 *
 * The user row is read `FOR SHARE`: a user whose committed email already differs
 * is refused at once, a change still uncommitted on a user who matches is waited
 * for and the row is compared again, and a later change waits for this
 * transaction. The user check comes first, so a user who fails it answers
 * `refused` even when the key has an active identity.
 */
async function linkIdentityAndAccountByEmail(params: {
  adapter: ExternalChannelMediumAdapter
  key: ExternalChannelIdentityKey
  userId: string
  providerUserId: string
  email: string
  providerChannelId: string
  communicationChannelRef: string
}): Promise<EmailLinkResult> {
  const { adapter, key, userId } = params
  try {
    return await withTransaction(async db => {
      const hasThisEmail = await hasProviderAddress(db, '$2', params.email)
      const user = await db.query(
        `SELECT 1 FROM users
          WHERE id = $1 AND lifecycle_state = 'active' AND ${hasThisEmail}
            FOR SHARE`,
        [userId, params.email]
      )
      if ((user.rowCount ?? 0) === 0) return { kind: 'refused' }
      const receiving = { medium: adapter.medium, providerScopeId: key.providerScopeId }
      if (isExcludedFrom(await readActiveExclusions(db, userId), receiving)) {
        return { kind: 'excluded' }
      }
      await lockExternalChannelIdentityKey(db, adapter.medium, key)
      const rows = await selectIdentitiesOfKeyForUpdate(db, adapter, key)
      const active = rows.find(row => row.disabledAt === null)
      if (active) return { kind: 'held', userId: active.userId }
      const linkState = await readKeyLinkState(db, { medium: adapter.medium, ...key })
      if (linkState.excluded) return { kind: 'excluded' }
      if (linkState.emailLinkBlocked) return { kind: 'refused' }
      const { holder, inserted } = await insertIdentity(db, adapter, key, userId, 'email')
      if (holder !== userId) {
        await deleteUnmatchedSendersOfKey(db, adapter, key)
        return holder === null ? { kind: 'refused' } : { kind: 'held', userId: holder }
      }
      // The check above locks only the identities that existed then. One that a
      // process of an earlier release, which takes no key lock, created and
      // ended since leaves the key free for this insert.
      const knownIds = rows.map(row => row.id)
      if (inserted && (await keyHasUnseenEnd(db, adapter, key, knownIds))) {
        throw new EmailLinkKeyUnlinked()
      }
      await insertProjectedAccountRow(db, adapter, {
        userId,
        providerUserId: params.providerUserId,
        key,
        providerChannelId: params.providerChannelId,
        communicationChannelRef: params.communicationChannelRef,
      })
      const row = await db.query(
        `SELECT 1
           FROM workflow_approval_medium_accounts
          WHERE medium = $1 AND provider_workspace_id = $2 AND ${adapter.accountRowKey.column} = $3
            AND user_id = $4 AND disabled_at IS NULL
          LIMIT 1`,
        [adapter.medium, key.providerScopeId, key.providerAccountId, userId]
      )
      if ((row.rowCount ?? 0) === 0) {
        // The insert was skipped over an identical active row, and a disable of
        // that row committed before this read: roll back the identity too.
        throw new Error(`${adapter.medium}_email_link_account_row_missing`)
      }
      await deleteUnmatchedSendersOfKey(db, adapter, key)
      return { kind: 'linked', created: inserted }
    })
  } catch (err) {
    if (!(err instanceof EmailLinkKeyUnlinked)) throw err
    log.warn(
      { communicationChannelRef: params.communicationChannelRef },
      `${adapter.medium} email link rolled back: the sender's link was ended while it ran`
    )
    return { kind: 'refused' }
  }
}

/**
 * Whether the key has an ended identity that is not in `knownIds`. The known ones
 * were judged by `readKeyLinkState`, which may let them pass (an administrator's
 * removal whose exclusion was reverted); one that ended since blocks the link
 * whatever its reason.
 */
async function keyHasUnseenEnd(
  db: DbClient,
  adapter: ExternalChannelMediumAdapter,
  key: ExternalChannelIdentityKey,
  knownIds: string[]
): Promise<boolean> {
  const result = await db.query(
    `SELECT 1
       FROM external_channel_identities
      WHERE medium = $1 AND provider_scope_id = $2 AND provider_account_id = $3
        AND disabled_at IS NOT NULL AND id <> ALL($4::uuid[])
      LIMIT 1`,
    [adapter.medium, key.providerScopeId, key.providerAccountId, knownIds]
  )
  return (result.rowCount ?? 0) > 0
}

type IdentityRow = {
  id: string
  userId: string
  disabledAt: string | null
  disabledReason: ExternalChannelDisableReason | null
}

/**
 * Every identity of the key, newest first, locked. The caller holds the key
 * lock (`lockExternalChannelIdentityKey`): a key with no identity has no row to
 * lock here.
 */
export async function selectIdentitiesOfKeyForUpdate(
  db: DbClient,
  adapter: ExternalChannelMediumAdapter,
  key: ExternalChannelIdentityKey
): Promise<IdentityRow[]> {
  const result = await db.query(
    `SELECT id,
            user_id AS "userId",
            disabled_at AS "disabledAt",
            disabled_reason AS "disabledReason"
       FROM external_channel_identities
      WHERE medium = $1 AND provider_scope_id = $2 AND provider_account_id = $3
      ORDER BY created_at DESC
      FOR UPDATE`,
    [adapter.medium, key.providerScopeId, key.providerAccountId]
  )
  return result.rows as IdentityRow[]
}

/**
 * Inserts an active identity. The caller holds the key lock
 * (`lockExternalChannelIdentityKey`), so every other writer of the key waits
 * until the caller's transaction ends, with the account row it writes next. A
 * process of an earlier release takes no key lock: its concurrent insert of the
 * key wins through the active-key unique index, and the re-select returns
 * whichever user holds the key and locks that row.
 * `inserted` is true when this call created the row. An email link is stamped as
 * checked now, because the lookup that matched it has just run; a code link is
 * never checked and keeps no time.
 */
export async function insertIdentity(
  db: DbClient,
  adapter: ExternalChannelMediumAdapter,
  key: ExternalChannelIdentityKey,
  userId: string,
  origin: 'email' | 'code'
): Promise<{ holder: string | null; inserted: boolean }> {
  const insert = await db.query(
    `INSERT INTO external_channel_identities
       (user_id, medium, provider_scope_id, provider_account_id, origin, email_checked_at)
     VALUES ($1, $2, $3, $4, $5::text, CASE WHEN $5::text = 'email' THEN now() END)
     ON CONFLICT DO NOTHING`,
    [userId, adapter.medium, key.providerScopeId, key.providerAccountId, origin]
  )
  const result = await db.query(
    `SELECT user_id AS "userId"
       FROM external_channel_identities
      WHERE medium = $1 AND provider_scope_id = $2 AND provider_account_id = $3
        AND disabled_at IS NULL
      FOR SHARE`,
    [adapter.medium, key.providerScopeId, key.providerAccountId]
  )
  return {
    holder: (result.rows[0] as { userId: string } | undefined)?.userId ?? null,
    inserted: insert.rowCount === 1,
  }
}

/**
 * The account row of (conversation, receiving channel) for a user whose
 * identity is still active, `projected = true`. False when a disabler committed
 * after the identity was read. It holds the key lock, so a disable of the key
 * runs before the read below or after the row is written.
 */
async function projectAccountRow(
  adapter: ExternalChannelMediumAdapter,
  params: {
    userId: string
    providerUserId: string
    key: ExternalChannelIdentityKey
    providerChannelId: string
    communicationChannelRef: string
  }
): Promise<boolean> {
  return withTransaction(async db => {
    await lockExternalChannelIdentityKey(db, adapter.medium, params.key)
    const identity = await db.query(
      `SELECT 1
         FROM external_channel_identities
        WHERE medium = $1 AND provider_scope_id = $2 AND provider_account_id = $3
          AND user_id = $4 AND disabled_at IS NULL
        FOR SHARE`,
      [adapter.medium, params.key.providerScopeId, params.key.providerAccountId, params.userId]
    )
    if ((identity.rowCount ?? 0) === 0) return false
    await insertProjectedAccountRow(db, adapter, params)
    return true
  })
}

/** The projected account row of (conversation, receiving channel), inside the caller's transaction. */
async function insertProjectedAccountRow(
  db: DbClient,
  adapter: ExternalChannelMediumAdapter,
  params: {
    userId: string
    providerUserId: string
    key: ExternalChannelIdentityKey
    providerChannelId: string
    communicationChannelRef: string
  }
): Promise<void> {
  const directoryUserId =
    adapter.accountRowKey.column === 'provider_directory_user_id'
      ? adapter.accountRowKey.value({
          providerWorkspaceId: params.key.providerScopeId,
          providerUserId: params.providerUserId,
          providerDirectoryUserId: params.key.providerAccountId,
        })
      : null
  if (adapter.accountRowKey.column === 'provider_directory_user_id') {
    // Migration 0170_workflow_approval_medium_directory_user_id disables every
    // active Teams row without a directory id, because the directory-id readers
    // cannot match it. The previous image keeps writing such rows after the
    // migration (during the rollout and after a rollback), and that migration
    // never runs again. Such a row holds the
    // unique key of the insert below while staying invisible to those readers,
    // so it is disabled here the same way, with its preferences cleared. Only
    // the one row of this insert's key is touched, and never a row that has a
    // directory id.
    const disabled = await db.query(
      `UPDATE workflow_approval_medium_accounts
          SET disabled_at = now(), updated_at = now()
        WHERE medium = $1 AND provider_user_id = $2
          AND COALESCE(provider_workspace_id, '') = COALESCE($3, '')
          AND COALESCE(provider_channel_id, '') = COALESCE($4, '')
          AND COALESCE(communication_channel_ref, '') = COALESCE($5, '')
          AND disabled_at IS NULL
          AND provider_directory_user_id IS NULL
        RETURNING id`,
      [
        adapter.medium,
        params.providerUserId,
        params.key.providerScopeId,
        params.providerChannelId,
        params.communicationChannelRef,
      ]
    )
    const ids = (disabled.rows as Array<{ id: string }>).map(row => row.id)
    await clearPreferredAccounts(db, ids)
    if (ids.length > 0) {
      log.warn(
        {
          communicationChannelRef: params.communicationChannelRef,
          disabledTeamsAccounts: ids.length,
        },
        'Teams account rows without a directory user id disabled'
      )
    }
  }
  await db.query(
    `INSERT INTO workflow_approval_medium_accounts
       (user_id, medium, provider_user_id, provider_directory_user_id, provider_workspace_id,
        provider_channel_id, communication_channel_ref, verified_at, projected)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now(), true)
     ON CONFLICT DO NOTHING`,
    [
      params.userId,
      adapter.medium,
      params.providerUserId,
      directoryUserId,
      params.key.providerScopeId,
      params.providerChannelId,
      params.communicationChannelRef,
    ]
  )
}

/**
 * Key-wide disable, inside the caller's transaction: the key's active identity
 * first, then every active account row of the key for the adapter's medium,
 * then, for the unlinks (not the retire, whose base path leaves preferences as
 * they are), any preference pointing at a disabled row. Returns the disabled
 * account rows with each row's sender id.
 *
 * The caller holds the key lock (`lockExternalChannelIdentityKey`). The account
 * rows are also locked by ascending id: a channel delete disables some of the
 * same rows without the key lock, in the same order, so the two cannot deadlock.
 */
export async function disableExternalChannelIdentityKey(
  db: DbClient,
  adapter: ExternalChannelMediumAdapter,
  key: ExternalChannelIdentityKey,
  reason: ExternalChannelDisableReason
): Promise<
  Array<{
    id: string
    userId: string
    providerUserId: string
    providerChannelId: string | null
  }>
> {
  await db.query(
    `UPDATE external_channel_identities
        SET disabled_at = now(), disabled_reason = $4
      WHERE medium = $1 AND provider_scope_id = $2 AND provider_account_id = $3
        AND disabled_at IS NULL`,
    [adapter.medium, key.providerScopeId, key.providerAccountId, reason]
  )
  const locked = await db.query(
    `SELECT id
       FROM workflow_approval_medium_accounts
      WHERE medium = $1 AND provider_workspace_id = $2 AND ${adapter.accountRowKey.column} = $3
        AND disabled_at IS NULL
      ORDER BY id
        FOR NO KEY UPDATE`,
    [adapter.medium, key.providerScopeId, key.providerAccountId]
  )
  const disabled = await db.query(
    `UPDATE workflow_approval_medium_accounts
        SET disabled_at = now(), updated_at = now()
      WHERE id = ANY($1::uuid[])
      RETURNING id,
                user_id AS "userId",
                provider_user_id AS "providerUserId",
                provider_channel_id AS "providerChannelId"`,
    [(locked.rows as Array<{ id: string }>).map(row => row.id)]
  )
  const rows = disabled.rows as Array<{
    id: string
    userId: string
    providerUserId: string
    providerChannelId: string | null
  }>
  if (reason !== 'retire') {
    await clearPreferredAccounts(
      db,
      rows.map(row => row.id)
    )
  }
  return rows
}

export async function clearPreferredAccounts(db: DbClient, accountIds: string[]): Promise<void> {
  if (accountIds.length === 0) return
  await db.query(
    `UPDATE user_notification_preferences
        SET preferred_account_id = NULL, updated_at = now()
      WHERE preferred_account_id = ANY($1::uuid[])`,
    [accountIds]
  )
}

/**
 * After a CommunicationChannel is deleted, its active account rows are
 * disabled, preferences pointing at them cleared, and its unmatched rows and
 * lookup pauses deleted, in one transaction. Identities stay: this function
 * neither reads nor locks one, and takes no key lock, because it knows no key
 * before it reads the rows. It locks the account rows by ascending id, as
 * `disableExternalChannelIdentityKey` does, so the two cannot deadlock.
 */
export async function disableCommunicationChannelAccounts(ref: string): Promise<number> {
  return withTransaction(async db => {
    const locked = await db.query(
      `SELECT id
         FROM workflow_approval_medium_accounts
        WHERE communication_channel_ref = $1 AND disabled_at IS NULL
        ORDER BY id
          FOR NO KEY UPDATE`,
      [ref]
    )
    const ids = (locked.rows as Array<{ id: string }>).map(row => row.id)
    await db.query(
      `UPDATE workflow_approval_medium_accounts
          SET disabled_at = now(), updated_at = now()
        WHERE id = ANY($1::uuid[])`,
      [ids]
    )
    await clearPreferredAccounts(db, ids)
    await db.query(
      `DELETE FROM external_channel_unmatched_senders WHERE communication_channel_ref = $1`,
      [ref]
    )
    await db.query(
      `DELETE FROM external_channel_lookup_pauses WHERE communication_channel_ref = $1`,
      [ref]
    )
    return ids.length
  })
}

export type SlackEmailPermissionState = 'granted' | 'missing' | 'unknown'

/**
 * Whether a Slack channel's bot token holds `users:read.email`, from one
 * direct `auth.test` call. `unknown` when the token is absent or unreadable or
 * the call fails; `missing` when the scopes header lacks the scope or is absent.
 */
export async function slackEmailPermissionState(
  gateway: K8sGateway,
  namespace: string,
  name: string
): Promise<SlackEmailPermissionState> {
  const ref = `${namespace}/${name}`
  let botToken: string | null
  try {
    botToken = await readSlackChannelBotToken(gateway, namespace, name)
  } catch (err) {
    log.warn(
      { communicationChannelRef: ref, errorName: err instanceof Error ? err.name : undefined },
      'slack email permission: bot token unreadable'
    )
    return 'unknown'
  }
  if (!botToken) return 'unknown'
  let auth: Awaited<ReturnType<typeof slackAuthTest>>
  try {
    auth = await slackAuthTest(botToken)
  } catch (err) {
    log.warn(
      { communicationChannelRef: ref, errorName: err instanceof Error ? err.name : undefined },
      'slack email permission: auth.test failed'
    )
    return 'unknown'
  }
  if (!auth.ok) {
    log.warn(
      { communicationChannelRef: ref, providerError: auth.providerError },
      'slack email permission: auth.test refused'
    )
    return 'unknown'
  }
  return auth.scopes?.includes(SLACK_EMAIL_SCOPE) ? 'granted' : 'missing'
}
