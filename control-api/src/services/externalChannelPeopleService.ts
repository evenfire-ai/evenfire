import { pool } from '../db.js'

/**
 * The two reads of an External channel's People page: who is linked in the
 * channel, and which senders the last lookup left without a link. Each runs one
 * query and returns no message, conversation or credential.
 */

const PEOPLE_LIMIT = 200

type LinkedPerson = {
  userId: string
  name: string | null
  email: string
  medium: 'slack' | 'teams' | 'telegram'
  /** The Slack workspace or the Teams tenant; null for Telegram. */
  providerWorkspaceId: string | null
  /** The Slack or Telegram user id; for Teams the Entra object id. */
  providerAccountId: string
  /** How the person was linked; null when no active identity records it. */
  linkedBy: 'email' | 'code' | null
  /** ISO 8601 timestamp of the current link; for Telegram, see `listLinkedPeople`. */
  linkedSince: string
}

type UnlinkedSender = {
  medium: 'slack' | 'teams'
  providerWorkspaceId: string
  providerAccountId: string
  /** What the last lookup found; null on a row written before that was recorded. */
  outcome: 'provider_only' | 'no_user_match' | 'match_denied' | null
  /** The active user of a `match_denied` row. */
  matchedUser: { userId: string; name: string | null; email: string } | null
  /** ISO 8601 timestamp. */
  lastSeenAt: string
}

/** At most 200 items; `more` says whether at least one was left out. */
type LimitedList<T> = { items: T[]; more: boolean }

/** One entry of `spec.telegram[]` of a CommunicationChannel. */
export type TelegramConversationEntry = {
  channelId: string
  chatType: string
  confirmedByUserId?: string
  confirmedAt?: string
}

function limitedList<T>(rows: T[]): LimitedList<T> {
  return { items: rows.slice(0, PEOPLE_LIMIT), more: rows.length > PEOPLE_LIMIT }
}

/**
 * The date of a confirmation, or null when the entry has none. A saved channel
 * may hold any text, and `Date.parse` alone reads "step 1" as a year.
 */
function confirmationDate(confirmedAt: string | undefined): Date | null {
  const text = confirmedAt?.trim() ?? ''
  if (!/^\d{4}-\d{2}-\d{2}(T|$)/.test(text)) return null
  const date = new Date(text)
  return Number.isNaN(date.getTime()) ? null : date
}

/**
 * The people with an active account row in this channel, one entry per user and
 * provider account.
 *
 * Slack and Teams rows name the channel they were written for. A Telegram row
 * does not decide its channel: it names the last bot the person confirmed with,
 * so a person counts here when an entry of the channel's `spec.telegram[]` has
 * their conversation and names them as its confirmer. An entry without a
 * confirmer counts only for a private chat, which has one person.
 *
 * The date of a Telegram person is the newest recorded confirmation in this
 * channel. The account row's `verified_at` is the last confirmation in any
 * channel, so it counts when the row names this one. When the row names another
 * channel, the date is the entry's `confirmedAt`, and `verified_at` stands in
 * only for an entry without a date. A person who confirms again leaves the entry
 * with its first `confirmedAt`, also after an administrator unlinked them: once
 * they confirm the same conversation in another channel, this one shows that
 * first date again.
 */
export async function listLinkedPeople(
  communicationChannelRef: string,
  telegramEntries: TelegramConversationEntry[]
): Promise<LimitedList<LinkedPerson>> {
  const conversations = telegramEntries
    .map(entry => ({
      channelId: entry.channelId.trim(),
      chatType: entry.chatType,
      confirmedByUserId: entry.confirmedByUserId?.trim() || null,
      confirmedAt: confirmationDate(entry.confirmedAt),
    }))
    .filter(entry => entry.confirmedByUserId !== null || entry.chatType === 'private')
  // The confirmer is compared as text: the spec may hold a value that is no UUID.
  const result = await pool.query(
    `WITH linked AS (
       SELECT account.user_id,
              account.medium,
              account.provider_workspace_id,
              CASE account.medium
                WHEN 'teams'
                  THEN COALESCE(account.provider_directory_user_id, account.provider_user_id)
                ELSE account.provider_user_id
              END AS provider_account_id,
              min(account.verified_at) AS oldest_verified_at,
              max(telegram.confirmed_at) AS telegram_confirmed_at
         FROM workflow_approval_medium_accounts account
         LEFT JOIN LATERAL (
           SELECT max(CASE
                        WHEN account.communication_channel_ref = $1 THEN account.verified_at
                        ELSE COALESCE(entry.confirmed_at, account.verified_at)
                      END) AS confirmed_at
             FROM unnest($2::text[], $3::text[], $4::timestamptz[])
                    AS entry(channel_id, confirmed_by, confirmed_at)
            WHERE account.medium = 'telegram'
              AND entry.channel_id = account.provider_channel_id
              AND (entry.confirmed_by IS NULL OR entry.confirmed_by = account.user_id::text)
         ) telegram ON true
        WHERE account.disabled_at IS NULL
          AND ((account.medium IN ('slack', 'teams') AND account.communication_channel_ref = $1)
               OR telegram.confirmed_at IS NOT NULL)
        GROUP BY 1, 2, 3, 4
     )
     SELECT users.id AS "userId",
            users.name,
            users.email,
            linked.medium,
            linked.provider_workspace_id AS "providerWorkspaceId",
            linked.provider_account_id AS "providerAccountId",
            CASE linked.medium WHEN 'telegram' THEN 'code' ELSE identity.origin END AS "linkedBy",
            CASE linked.medium
              WHEN 'telegram' THEN linked.telegram_confirmed_at
              ELSE COALESCE(identity.created_at, linked.oldest_verified_at)
            END AS "linkedSince"
       FROM linked
       JOIN users ON users.id = linked.user_id
       LEFT JOIN external_channel_identities identity
         ON identity.medium = linked.medium
        AND identity.provider_scope_id = linked.provider_workspace_id
        AND identity.provider_account_id = linked.provider_account_id
        AND identity.user_id = linked.user_id
        AND identity.disabled_at IS NULL
      ORDER BY users.name, users.email, users.id, linked.medium,
               linked.provider_workspace_id, linked.provider_account_id
      LIMIT $5`,
    [
      communicationChannelRef,
      conversations.map(entry => entry.channelId),
      conversations.map(entry => entry.confirmedByUserId),
      conversations.map(entry => entry.confirmedAt),
      PEOPLE_LIMIT + 1,
    ]
  )
  const rows = result.rows as Array<Omit<LinkedPerson, 'linkedSince'> & { linkedSince: Date }>
  return limitedList(rows.map(row => ({ ...row, linkedSince: row.linkedSince.toISOString() })))
}

/**
 * The Slack and Teams senders seen in this channel in the last 30 days that an
 * email lookup did not link and whose provider account has no active link,
 * newest first. A sender linked through another channel is linked here too, so
 * the row is left out.
 *
 * This is not every sender without a link. A lookup that was paused, failed or
 * lacked the provider permission writes no row. Linking an account deletes its
 * rows in every channel, and ending the link does not write them back: the next
 * messages of that person are refused without a lookup until they link again
 * with a code.
 */
export async function listUnlinkedSenders(
  communicationChannelRef: string
): Promise<LimitedList<UnlinkedSender>> {
  const result = await pool.query(
    `SELECT sender.medium,
            sender.provider_scope_id AS "providerWorkspaceId",
            sender.provider_account_id AS "providerAccountId",
            sender.outcome,
            CASE WHEN users.id IS NOT NULL
              THEN json_build_object('userId', users.id, 'name', users.name, 'email', users.email)
            END AS "matchedUser",
            sender.last_seen_at AS "lastSeenAt"
       FROM external_channel_unmatched_senders sender
       LEFT JOIN users
         ON users.id = sender.matched_user_id AND users.lifecycle_state = 'active'
      WHERE sender.communication_channel_ref = $1
        AND sender.last_seen_at >= now() - interval '30 days'
        AND NOT EXISTS (
          SELECT 1
            FROM external_channel_identities identity
           WHERE identity.medium = sender.medium
             AND identity.provider_scope_id = sender.provider_scope_id
             AND identity.provider_account_id = sender.provider_account_id
             AND identity.disabled_at IS NULL)
      ORDER BY sender.last_seen_at DESC, sender.medium, sender.provider_scope_id,
               sender.provider_account_id
      LIMIT $2`,
    [communicationChannelRef, PEOPLE_LIMIT + 1]
  )
  const rows = result.rows as Array<Omit<UnlinkedSender, 'lastSeenAt'> & { lastSeenAt: Date }>
  return limitedList(rows.map(row => ({ ...row, lastSeenAt: row.lastSeenAt.toISOString() })))
}
