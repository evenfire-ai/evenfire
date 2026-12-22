import { createHash } from 'node:crypto'
import { type DbClient, pool } from '../db.js'
import { safeErrorLogMessage } from '../http/errorHandler.js'
import type { K8sGateway } from '../k8s.js'
import { rootLogger } from '../observability/logger.js'
import {
  SLACK_BOT_USER_ID_MAX_ENTRIES,
  SLACK_BOT_USER_ID_TTL_MS,
  type SlackAuthTestResult,
  slackAuthTest,
} from './slackAuthTest.js'
import {
  type SlackChannel,
  type SlackChannelBotIdentity,
  readSlackChannelBotIdentity,
  slackChannelsOf,
} from './slackSharedWorkspaceCheck.js'

/**
 * The sender classification of a Slack context read: which of the sender ids
 * a channel-reader read holds are linked Evenfire members, the receiving
 * channel's own bot, the bots of the other Evenfire Slack channels of the same
 * workspace, and the external bots the receiving channel allows to be read.
 * Every list answered is a subset of the sent ids, in the order they were sent.
 * Nothing is written and no `users.info` call is made. channel-reader looks
 * up the senders this answer leaves unclassified, at most 50 uncached ones per
 * read, the thread root's sender first and then the newest; the senders it
 * does not check on that read are counted as omitted.
 */

export const slackContextSendersLogger = rootLogger.child({ module: 'slack-context-senders' })
const log = slackContextSendersLogger

export type SlackContextSendersAnswer = {
  members: string[]
  thisBot: string | null
  evenfireBots: string[]
  readableExternalBots: string[]
}

export type SlackContextSendersResult =
  | { ok: true; answer: SlackContextSendersAnswer }
  /** The receiving channel's bot team is not `providerWorkspaceId`. */
  | { ok: false; status: 409; error: 'slack_workspace_mismatch' }
  /**
   * The receiving channel is not in the CommunicationChannel list, has no
   * bot token, or its `auth.test` failed or threw: the bot identity the
   * answer is built on is unknown. Not a 404, which the Host reads as an
   * older control-api.
   */
  | { ok: false; status: 502; error: 'receiving_channel_unavailable' }

const WORKSPACE_MISMATCH = { ok: false, status: 409, error: 'slack_workspace_mismatch' } as const
const RECEIVING_CHANNEL_UNAVAILABLE = {
  ok: false,
  status: 502,
  error: 'receiving_channel_unavailable',
} as const

type CachedBotIdentity = { teamId: string; userId: string; expiresAt: number }

// The `{teamId, userId}` of a bot token, kept for `SLACK_BOT_USER_ID_TTL_MS`
// after a complete `auth.test` answer. The key is the sha256 of the token, so
// the token is not held and a rotated token is another key. A failed read, a
// thrown network error and an answer without a team id or a user id are never
// kept. Two lookups that miss together each call Slack and store the same
// value. Insertion order is expiry order: every entry gets the same ttl and a
// key is deleted before it is set again.
const botIdentityByToken = new Map<string, CachedBotIdentity>()

async function cachedSlackAuthTest(botToken: string): Promise<SlackAuthTestResult> {
  const key = createHash('sha256').update(botToken).digest('hex')
  const hit = botIdentityByToken.get(key)
  if (hit && hit.expiresAt > Date.now()) {
    return { ok: true, teamId: hit.teamId, userId: hit.userId, scopes: null }
  }
  const result = await slackAuthTest(botToken)
  if (!result.ok || !result.teamId || !result.userId) return result
  const now = Date.now()
  botIdentityByToken.delete(key)
  for (const [oldKey, old] of botIdentityByToken) {
    if (old.expiresAt > now && botIdentityByToken.size < SLACK_BOT_USER_ID_MAX_ENTRIES) break
    botIdentityByToken.delete(oldKey)
  }
  botIdentityByToken.set(key, {
    teamId: result.teamId,
    userId: result.userId,
    expiresAt: now + SLACK_BOT_USER_ID_TTL_MS,
  })
  return { ok: true, teamId: result.teamId, userId: result.userId, scopes: null }
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function readableExternalBotsOf(spec: Record<string, unknown>): Set<string> {
  const raw = recordValue(spec.slackSettings)?.readableExternalBots
  return new Set(Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string') : [])
}

type ChannelIdentity =
  | { identity: SlackChannelBotIdentity }
  | { channelRef: string; thrown: unknown }

async function channelIdentity(
  gateway: K8sGateway,
  channel: SlackChannel
): Promise<ChannelIdentity> {
  try {
    return { identity: await readSlackChannelBotIdentity(gateway, channel, cachedSlackAuthTest) }
  } catch (err) {
    // Caught for this channel only: the caller decides whether this failure
    // refuses the call (the receiving channel) or leaves one bot out.
    return { channelRef: channel.ref, thrown: err }
  }
}

function failureLogFields(result: ChannelIdentity): Record<string, string> {
  if ('thrown' in result) {
    return { channel: result.channelRef, err: safeErrorLogMessage(result.thrown) }
  }
  const identity = result.identity
  return 'verdict' in identity
    ? { channel: identity.channelRef, providerError: identity.providerError }
    : { channel: identity.channelRef }
}

/**
 * Linked members among `senderIds`: an active External channel identity of
 * the workspace, or an active Slack medium account row of the workspace, of an
 * active user. The receiving channel's access check is not applied.
 */
async function linkedMembers(
  db: DbClient,
  providerWorkspaceId: string,
  senderIds: string[]
): Promise<Set<string>> {
  const result = await db.query(
    `SELECT eci.provider_account_id AS "senderId"
       FROM external_channel_identities eci
       JOIN users u ON u.id = eci.user_id AND u.lifecycle_state = 'active'
      WHERE eci.medium = 'slack'
        AND eci.provider_scope_id = $1
        AND eci.provider_account_id = ANY($2::text[])
        AND eci.disabled_at IS NULL
     UNION
     SELECT wama.provider_user_id AS "senderId"
       FROM workflow_approval_medium_accounts wama
       JOIN users u ON u.id = wama.user_id AND u.lifecycle_state = 'active'
      WHERE wama.medium = 'slack'
        AND wama.provider_workspace_id = $1
        AND wama.provider_user_id = ANY($2::text[])
        AND wama.disabled_at IS NULL`,
    [providerWorkspaceId, senderIds]
  )
  return new Set((result.rows as Array<{ senderId: string }>).map(row => row.senderId))
}

/**
 * Classifies the sender ids of one Slack context read for the receiving
 * channel `receivingChannelRef` (`namespace/name`). The caller has already
 * checked that the requesting Host owns that channel.
 *
 * One CommunicationChannel list, then every Slack channel concurrently: one
 * Secret read and, on a miss of the module's `auth.test` cache, one
 * `auth.test`. A failure of another channel leaves its bot out of
 * `evenfireBots` and writes one log line; a failure of the receiving channel,
 * or its absence from the list, refuses the call. A receiving bot of another
 * team than `providerWorkspaceId` refuses the call. The members query runs
 * only when the call is not refused. Kubernetes list and database errors
 * propagate.
 */
export async function classifySlackContextSenders(
  input: { receivingChannelRef: string; providerWorkspaceId: string; senderIds: string[] },
  deps: { gateway: K8sGateway; db?: DbClient }
): Promise<SlackContextSendersResult> {
  const channels = slackChannelsOf(await deps.gateway.listResource('communicationchannels', '*'))
  const receiving = channels.find(channel => channel.ref === input.receivingChannelRef)
  const identities = await Promise.all(
    channels.map(channel => channelIdentity(deps.gateway, channel))
  )

  let receivingBot: { teamId: string; userId: string } | null = null
  const evenfireBotIds = new Set<string>()
  for (const result of identities) {
    const isReceiving =
      ('thrown' in result ? result.channelRef : result.identity.channelRef) ===
      input.receivingChannelRef
    if ('thrown' in result || 'verdict' in result.identity) {
      if (isReceiving) {
        log.warn(
          {
            event: 'slack_context_senders_receiving_channel_unavailable',
            ...failureLogFields(result),
          },
          'Slack context senders refused: the receiving channel bot identity is unknown'
        )
        return RECEIVING_CHANNEL_UNAVAILABLE
      }
      log.warn(
        { event: 'slack_context_senders_channel_unavailable', ...failureLogFields(result) },
        'Slack context senders left out the bot of a channel whose bot identity is unknown'
      )
      continue
    }
    const { teamId, userId } = result.identity
    if (isReceiving) receivingBot = { teamId, userId }
    else if (teamId === input.providerWorkspaceId) evenfireBotIds.add(userId)
  }

  if (!receiving || !receivingBot) {
    log.warn(
      {
        event: 'slack_context_senders_receiving_channel_unavailable',
        channel: input.receivingChannelRef,
      },
      'Slack context senders refused: the receiving channel is not a listed Slack channel'
    )
    return RECEIVING_CHANNEL_UNAVAILABLE
  }
  if (receivingBot.teamId !== input.providerWorkspaceId) return WORKSPACE_MISMATCH

  const members = await linkedMembers(deps.db ?? pool, input.providerWorkspaceId, input.senderIds)
  const readable = readableExternalBotsOf(receiving.spec)
  return {
    ok: true,
    answer: {
      members: input.senderIds.filter(id => members.has(id)),
      thisBot: input.senderIds.includes(receivingBot.userId) ? receivingBot.userId : null,
      // A channel sharing the receiving channel's token adds the receiving
      // bot to `evenfireBotIds`; that bot is `thisBot`, never another one.
      evenfireBots: input.senderIds.filter(
        id => id !== receivingBot.userId && evenfireBotIds.has(id)
      ),
      readableExternalBots: input.senderIds.filter(id => readable.has(id)),
    },
  }
}
