import { config } from '../../config.js'
import type { DbClient } from '../../db.js'
import type { K8sGateway } from '../../k8s.js'
import { rootLogger } from '../../observability/logger.js'
import { HOST_APPROVAL_CHANNEL_LOOKUP_TIMEOUT_MS } from '../../routes/admin/hostSpecValidation.js'
import { readCommunicationChannelAccessMode } from '../communicationChannelAccess.js'
import { K8sNotFoundError } from '../resourceService.js'
import { grantAgentAdditively } from './agentGrantAdditive.js'

/** The two gateway reads that the creation of a user needs. */
export type NewUserChannelGrantsGateway = Pick<K8sGateway, 'listResource' | 'getResource'>

type OpenChannelAgent = { agentName: string; channelName: string }

/** The agents of the open channels, each with the first channel of the list that names it. */
function agentsOfOpenChannels(channels: readonly unknown[]): OpenChannelAgent[] {
  const channelNames = new Map<string, string>()
  for (const channel of channels) {
    const { metadata, spec } = channel as {
      metadata: { name: string }
      spec?: { hostRef?: unknown }
    }
    if (readCommunicationChannelAccessMode(spec) !== 'workspace') continue
    const agentName = String(spec?.hostRef ?? '').trim()
    // The access check admits nobody on a channel without an agent.
    if (agentName && !channelNames.has(agentName)) channelNames.set(agentName, metadata.name)
  }
  return [...channelNames.keys()]
    .sort()
    .map(agentName => ({ agentName, channelName: channelNames.get(agentName)! }))
}

/**
 * Gives a user who was just created the agent, and its Context, of every
 * channel that is open to everyone in Evenfire.
 *
 * Call it in the transaction that inserted the user, and only when that insert
 * returned a row: later, nothing tells a person who never had an agent from one
 * whose agent an operator removed.
 *
 * A failed or slow read throws, so the caller's transaction rolls the new user
 * back and the person can repeat the request. The channels namespace is named
 * because a list of every namespace skips the ones that fail. All the reads
 * share one time limit, because the transaction holds a pool connection.
 *
 * The grant events name the open channel, because their operator can be the new
 * user, who did not choose the agent.
 */
export async function grantWorkspaceChannelAgentsToNewUser(params: {
  db: DbClient
  gateway: NewUserChannelGrantsGateway
  userId: string
  operatorSub: string
}): Promise<void> {
  const { db, gateway, userId, operatorSub } = params
  const signal = AbortSignal.timeout(HOST_APPROVAL_CHANNEL_LOOKUP_TIMEOUT_MS)
  const channels = await gateway.listResource(
    'communicationchannels',
    config.communicationChannelsNamespace,
    signal
  )

  const grants: Array<OpenChannelAgent & { contextRef: string | null }> = []
  for (const { agentName, channelName } of agentsOfOpenChannels(channels)) {
    let host: { spec?: { contextRef?: unknown } }
    try {
      host = (await gateway.getResource(
        'hosts',
        agentName,
        config.hostsNamespace,
        signal
      )) as typeof host
    } catch (error) {
      if (!(error instanceof K8sNotFoundError)) throw error
      rootLogger.warn(
        {
          component: 'new_user_channel_grants',
          event: 'new_user_channel_grant_skipped',
          agentName,
          userId,
        },
        'An open channel names an agent that does not exist; the new user does not get it'
      )
      continue
    }
    grants.push({
      agentName,
      channelName,
      contextRef: String(host.spec?.contextRef ?? '').trim() || null,
    })
  }

  for (const { agentName, channelName, contextRef } of grants) {
    await grantAgentAdditively({
      db,
      agentName,
      contextRef,
      subjects: { kind: 'listed', userIds: [userId], teamIds: [] },
      operatorSub,
      detailRef: `open_channel:${channelName}`,
    })
  }
}
