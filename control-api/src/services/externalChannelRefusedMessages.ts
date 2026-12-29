import { type DbClient, pool } from '../db.js'
import type { K8sGateway } from '../k8s.js'
import { rootLogger } from '../observability/logger.js'
import { readCommunicationChannelOwner } from './communicationChannelReader.js'
import {
  type ExternalChannelIdentityInput,
  externalChannelMediumAdapterFor,
} from './externalChannelMediumAdapters.js'
import type { ProviderTargetBindingInput } from './workflowApprovalMediumOperationalIdentityService.js'

/**
 * The messages that an External channel refused, for the Refusals page of
 * Control UI: the write of the resolve route, the cleanup of a deleted channel,
 * the retention and the read. Rows belong to the `metadata.uid` of the channel,
 * so a channel created again with the same name does not get the earlier rows.
 */
const log = rootLogger.child({ module: 'external-channel-refused-messages' })

const REFUSED_MESSAGE_ID_MAX_UNITS = 256
const REFUSED_MESSAGE_TEXT_MAX_UNITS = 300
/** Rows a channel stores per UTC day. It bounds the storage; it is not a count of refusals. */
const REFUSED_MESSAGES_DAILY_LIMIT = 1_000
const REFUSED_MESSAGES_LISTED = 200
/** The sender waits for the store: a slow Kubernetes costs the row, not the answer. */
const REFUSED_MESSAGE_OWNER_READ_TIMEOUT_MS = 2_000

const START_OF_UTC_DAY = `date_trunc('day', now() AT TIME ZONE 'UTC')`

/** The id and the start of the text of a message, as channel-reader sends them. */
export type RefusedMessageCopy = { id: string; text: string }

export type RefusedMessageCopyParseResult =
  | { ok: true; message: RefusedMessageCopy | null }
  | { ok: false; error: 'invalid_message' }

/** Reads the optional `message` of a resolve body. An absent one is `null`. */
export function parseRefusedMessageCopy(value: unknown): RefusedMessageCopyParseResult {
  if (value === undefined) return { ok: true, message: null }
  if (!value || typeof value !== 'object') return { ok: false, error: 'invalid_message' }
  const { id, text } = value as { id?: unknown; text?: unknown }
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    id.length > REFUSED_MESSAGE_ID_MAX_UNITS ||
    typeof text !== 'string' ||
    text.length > REFUSED_MESSAGE_TEXT_MAX_UNITS
  ) {
    return { ok: false, error: 'invalid_message' }
  }
  return { ok: true, message: { id, text } }
}

/**
 * The scope and account a row is stored with: the identity key of the medium's
 * adapter, which the identity tables store too. Telegram has no adapter, and a
 * Teams sender without a directory user id has no key: both keep the request's
 * own workspace and user id.
 */
function accountKey(
  medium: string,
  sender: ExternalChannelIdentityInput
): { providerScopeId: string; providerAccountId: string } {
  return (
    externalChannelMediumAdapterFor(medium)?.identityKey(sender) ?? {
      providerScopeId: sender.providerWorkspaceId?.trim() || '',
      providerAccountId: sender.providerUserId,
    }
  )
}

/**
 * Stores a message that the resolve route refuses, once per message: a repeat
 * keeps the first reason. It writes only for a channel that the target Host
 * owns, read live. It never throws, because the sender gets the same answer
 * whether the row was written or not; the log of a failure names neither the
 * sender nor the message.
 */
export async function recordRefusedMessage(params: {
  gateway: K8sGateway
  medium: string
  sender: ExternalChannelIdentityInput
  conversationId: string
  target: ProviderTargetBindingInput | null | undefined
  message: RefusedMessageCopy
  reason: string
}): Promise<void> {
  const { medium } = params
  if (medium !== 'slack' && medium !== 'teams' && medium !== 'telegram') return
  const hostRef = params.target?.hostRef?.trim()
  const namespace = params.target?.communicationChannelNamespace?.trim()
  const name = params.target?.communicationChannelName?.trim()
  if (!hostRef || !namespace || !name) return
  const communicationChannelRef = `${namespace}/${name}`
  try {
    const channel = await readCommunicationChannelOwner({
      gateway: params.gateway,
      communicationChannelRef,
      signal: AbortSignal.timeout(REFUSED_MESSAGE_OWNER_READ_TIMEOUT_MS),
    })
    if (channel.kind !== 'owner' || channel.owner !== hostRef) return
    const key = accountKey(medium, params.sender)
    await pool.query(
      `INSERT INTO external_channel_refused_messages
         (channel_uid, medium, conversation_id, message_id,
          provider_scope_id, provider_account_id, reason, message_text)
       SELECT $1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text
        WHERE (SELECT count(*)
                 FROM external_channel_refused_messages
                WHERE channel_uid = $1::text
                  AND refused_at >= ${START_OF_UTC_DAY} AT TIME ZONE 'UTC') < $9::int
       ON CONFLICT (channel_uid, medium, conversation_id, message_id) DO NOTHING`,
      [
        channel.uid,
        medium,
        // Trimmed, as the route measured them.
        params.conversationId.trim(),
        params.message.id,
        key.providerScopeId,
        key.providerAccountId.trim(),
        params.reason,
        // PostgreSQL text cannot hold U+0000.
        params.message.text.replaceAll('\u0000', ''),
        REFUSED_MESSAGES_DAILY_LIMIT,
      ]
    )
  } catch (err) {
    log.warn(
      {
        event: 'external_channel_refused_message_not_stored',
        communicationChannelRef,
        medium,
        reason: params.reason,
        errorClass: errorClass(err),
      },
      'refused message not stored'
    )
  }
}

/** A SQLSTATE or the name of the error. The message of a database error can quote the row. */
function errorClass(err: unknown): string {
  if (!(err instanceof Error)) return typeof err
  const { code } = err as { code?: unknown }
  return typeof code === 'string' ? code : err.name
}

/** Deletes the rows of a deleted channel. */
export async function deleteRefusedMessagesOfChannel(channelUid: string): Promise<number> {
  const result = await pool.query(
    'DELETE FROM external_channel_refused_messages WHERE channel_uid = $1',
    [channelUid]
  )
  return result.rowCount ?? 0
}

/** Deletes the rows older than 30 days. */
export async function pruneRefusedMessages(db: Pick<DbClient, 'query'> = pool): Promise<number> {
  const result = await db.query(
    `DELETE FROM external_channel_refused_messages WHERE refused_at < now() - INTERVAL '30 days'`
  )
  return result.rowCount ?? 0
}

export type RefusedMessagesDay = {
  /** UTC day, `YYYY-MM-DD`. */
  day: string
  medium: string
  reason: string
  count: number
}

export type RefusedMessage = {
  refusedAt: Date
  medium: string
  providerScopeId: string
  providerAccountId: string
  user: { userId: string; name: string | null; email: string } | null
  conversationId: string
  conversationTitle: string | null
  reason: string
  text: string
}

export type RefusedMessagesOverview = {
  today: string
  dailyLimit: number
  days: RefusedMessagesDay[]
  messages: RefusedMessage[]
  more: boolean
}

type RefusedMessageRow = Omit<RefusedMessage, 'user' | 'conversationTitle'> & {
  userId: string | null
  userName: string | null
  userEmail: string | null
}

/** Today and the 29 UTC days before it. */
const IN_LISTED_DAYS = `refused_at >= (${START_OF_UTC_DAY} - INTERVAL '29 days') AT TIME ZONE 'UTC'`

function conversationTitle(spec: unknown, medium: string, conversationId: string): string | null {
  const conversations = (spec as Record<string, unknown> | undefined)?.[medium]
  if (!Array.isArray(conversations)) return null
  const conversation = (conversations as { channelId?: unknown; title?: unknown }[]).find(
    entry => entry?.channelId === conversationId
  )
  return typeof conversation?.title === 'string' && conversation.title ? conversation.title : null
}

/**
 * The refused messages of one channel: the counts per UTC day, medium and
 * reason, and the newest messages. The user of a message is the active user who
 * has the account now, or the one that the last email lookup of the sender
 * matched and refused. A Telegram account can have one row per conversation: the
 * row of the message's conversation comes first, then the latest verified one.
 */
export async function readRefusedMessages(channel: {
  uid: string
  ref: string
  spec: unknown
}): Promise<RefusedMessagesOverview> {
  const counted = await pool.query<{ today: string; days: RefusedMessagesDay[] }>(
    `WITH counts AS (
       SELECT to_char(refused_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
              medium,
              reason,
              count(*)::int AS count
         FROM external_channel_refused_messages
        WHERE channel_uid = $1 AND ${IN_LISTED_DAYS}
        GROUP BY 1, 2, 3
     )
     SELECT to_char(${START_OF_UTC_DAY}, 'YYYY-MM-DD') AS today,
            COALESCE(
              (SELECT json_agg(counts ORDER BY day DESC, medium, reason) FROM counts),
              '[]'::json
            ) AS days`,
    [channel.uid]
  )
  const listed = await pool.query<RefusedMessageRow>(
    `WITH listed AS (
       SELECT *
         FROM external_channel_refused_messages
        WHERE channel_uid = $1 AND ${IN_LISTED_DAYS}
        ORDER BY refused_at DESC, medium, conversation_id, message_id
        LIMIT $3
     )
     SELECT m.refused_at AS "refusedAt",
            m.medium,
            m.provider_scope_id AS "providerScopeId",
            m.provider_account_id AS "providerAccountId",
            m.conversation_id AS "conversationId",
            m.reason,
            m.message_text AS text,
            u.id AS "userId",
            u.name AS "userName",
            u.email AS "userEmail"
       FROM listed m
       LEFT JOIN users u ON u.id = COALESCE(
         (SELECT holder.id
            FROM external_channel_identities eci
            JOIN users holder ON holder.id = eci.user_id AND holder.lifecycle_state = 'active'
           WHERE eci.medium = m.medium
             AND eci.provider_scope_id = m.provider_scope_id
             AND eci.provider_account_id = m.provider_account_id
             AND eci.disabled_at IS NULL),
         (SELECT holder.id
            FROM workflow_approval_medium_accounts account
            JOIN users holder ON holder.id = account.user_id AND holder.lifecycle_state = 'active'
           WHERE m.medium = 'telegram'
             AND account.medium = m.medium
             AND account.provider_user_id = m.provider_account_id
             AND account.disabled_at IS NULL
           ORDER BY (account.provider_channel_id IS NOT DISTINCT FROM m.conversation_id) DESC,
                    account.verified_at DESC,
                    account.id
           LIMIT 1),
         (SELECT matched.id
            FROM external_channel_unmatched_senders sender
            JOIN users matched
              ON matched.id = sender.matched_user_id AND matched.lifecycle_state = 'active'
           WHERE sender.communication_channel_ref = $2
             AND sender.medium = m.medium
             AND sender.provider_scope_id = m.provider_scope_id
             AND sender.provider_account_id = m.provider_account_id)
       )
      ORDER BY m.refused_at DESC, m.medium, m.conversation_id, m.message_id`,
    [channel.uid, channel.ref, REFUSED_MESSAGES_LISTED + 1]
  )
  const { today, days } = counted.rows[0]
  return {
    today,
    dailyLimit: REFUSED_MESSAGES_DAILY_LIMIT,
    days,
    messages: listed.rows
      .slice(0, REFUSED_MESSAGES_LISTED)
      .map(({ userId, userName, userEmail, ...message }) => ({
        ...message,
        user:
          userId !== null && userEmail !== null
            ? { userId, name: userName, email: userEmail }
            : null,
        conversationTitle: conversationTitle(channel.spec, message.medium, message.conversationId),
      })),
    more: listed.rows.length > REFUSED_MESSAGES_LISTED,
  }
}
