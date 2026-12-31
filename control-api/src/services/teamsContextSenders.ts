import { type DbClient, pool } from '../db.js'
import type { K8sGateway } from '../k8s.js'
import { rootLogger } from '../observability/logger.js'
import {
  type CommunicationChannelResource,
  projectTeamsChannel,
} from './workflowApprovalMediumTeamsVerificationService.js'

/**
 * The sender classification of a Teams context read: which of the people a
 * channel-reader read holds are linked Evenfire members, and which of the apps
 * are the receiving channel's own bot or the bot of another Evenfire Teams
 * channel of the same tenant. Every id answered was sent, in the order it was
 * sent. Nothing is written, no Secret is read and Microsoft is not called:
 * unlike a Slack bot token, a Teams channel states its app and tenant in its
 * spec. channel-reader decides about the ids this answer leaves out.
 */

export const teamsContextSendersLogger = rootLogger.child({ module: 'teams-context-senders' })
const log = teamsContextSendersLogger

export type TeamsContextSendersAnswer = {
  members: string[]
  thisBot: string | null
  evenfireBots: string[]
}

export type TeamsContextSendersResult =
  | { ok: true; answer: TeamsContextSendersAnswer }
  /** The receiving channel's tenant is not `providerWorkspaceId`. */
  | { ok: false; status: 409; error: 'teams_tenant_mismatch' }
  /**
   * The receiving channel is not in the CommunicationChannel list or has no
   * ready Teams projection: its app and tenant are unknown. Not a 404, which
   * the Host reads as an older control-api.
   */
  | { ok: false; status: 502; error: 'receiving_channel_unavailable' }

type TeamsChannelApp = { ref: string; appId: string; tenantId: string }

/**
 * The app and tenant of a channel with a ready Teams projection, in lower case:
 * a channel's spec keeps the letter case an administrator typed.
 */
function teamsChannelAppOf(channel: CommunicationChannelResource): TeamsChannelApp[] {
  const projection = projectTeamsChannel(channel)
  if (!projection) return []
  const { channelNamespace, channelName } = projection.target
  return [
    {
      ref: `${channelNamespace}/${channelName}`,
      appId: projection.appId.toLowerCase(),
      tenantId: projection.tenantId.toLowerCase(),
    },
  ]
}

/**
 * Linked members among `userIds` (lower-case Entra object ids, as both tables
 * store them): an active External channel identity of the tenant, or an active
 * Teams medium account row of the tenant, of an active user. The tenant is
 * matched as Teams sent it, which is how both tables store it. The receiving
 * channel's access check is not applied.
 */
async function linkedMembers(
  db: DbClient,
  providerWorkspaceId: string,
  userIds: string[]
): Promise<Set<string>> {
  const result = await db.query(
    `SELECT eci.provider_account_id AS "userId"
       FROM external_channel_identities eci
       JOIN users u ON u.id = eci.user_id AND u.lifecycle_state = 'active'
      WHERE eci.medium = 'teams'
        AND eci.provider_scope_id = $1
        AND eci.provider_account_id = ANY($2::text[])
        AND eci.disabled_at IS NULL
     UNION
     SELECT wama.provider_directory_user_id AS "userId"
       FROM workflow_approval_medium_accounts wama
       JOIN users u ON u.id = wama.user_id AND u.lifecycle_state = 'active'
      WHERE wama.medium = 'teams'
        AND wama.provider_workspace_id = $1
        AND wama.provider_directory_user_id = ANY($2::text[])
        AND wama.disabled_at IS NULL`,
    [providerWorkspaceId, userIds]
  )
  return new Set((result.rows as Array<{ userId: string }>).map(row => row.userId))
}

/**
 * Classifies the people and apps of one Teams context read for the receiving
 * channel `receivingChannelRef` (`namespace/name`). The caller has already
 * checked that the requesting Host owns that channel, and that the ids are
 * lower-case GUIDs.
 *
 * One CommunicationChannel list and one members query, which runs only when the
 * call is not refused. A channel without a ready Teams projection, or of another
 * tenant, gives no app id. Kubernetes list and database errors propagate.
 */
export async function classifyTeamsContextSenders(
  input: {
    receivingChannelRef: string
    providerWorkspaceId: string
    userIds: string[]
    applicationIds: string[]
  },
  deps: { gateway: K8sGateway; db?: DbClient }
): Promise<TeamsContextSendersResult> {
  const channels = (await deps.gateway.listResource(
    'communicationchannels',
    '*'
  )) as CommunicationChannelResource[]
  const apps = channels.flatMap(teamsChannelAppOf)
  const receiving = apps.find(app => app.ref === input.receivingChannelRef)
  if (!receiving) {
    log.warn(
      {
        event: 'teams_context_senders_receiving_channel_unavailable',
        channel: input.receivingChannelRef,
      },
      'Teams context senders refused: the receiving channel is not a listed, ready Teams channel'
    )
    return { ok: false, status: 502, error: 'receiving_channel_unavailable' }
  }
  if (receiving.tenantId !== input.providerWorkspaceId.toLowerCase()) {
    return { ok: false, status: 409, error: 'teams_tenant_mismatch' }
  }

  // Another channel can use the receiving channel's app; that app is
  // `thisBot`, never another bot.
  const evenfireBotIds = new Set(
    apps
      .filter(app => app.tenantId === receiving.tenantId && app.appId !== receiving.appId)
      .map(app => app.appId)
  )
  const members = await linkedMembers(deps.db ?? pool, input.providerWorkspaceId, input.userIds)
  return {
    ok: true,
    answer: {
      members: input.userIds.filter(id => members.has(id)),
      thisBot: input.applicationIds.includes(receiving.appId) ? receiving.appId : null,
      evenfireBots: input.applicationIds.filter(id => evenfireBotIds.has(id)),
    },
  }
}
