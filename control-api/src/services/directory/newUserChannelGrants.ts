import { config } from '../../config.js'
import type { DbClient } from '../../db.js'
import type { K8sGateway } from '../../k8s.js'
import { rootLogger } from '../../observability/logger.js'
import { HOST_APPROVAL_CHANNEL_LOOKUP_TIMEOUT_MS } from '../../routes/admin/hostSpecValidation.js'
import { readCommunicationChannelAccessMode } from '../communicationChannelAccess.js'
import { K8sNotFoundError } from '../resourceService.js'
import type { PermissionOperator } from '../tracing/controlApiPermissionEvents.js'
import { grantAgentAdditively } from './agentGrantAdditive.js'

/** The two gateway reads that the creation of a user needs. */
export type NewUserChannelGrantsGateway = Pick<K8sGateway, 'listResource' | 'getResource'>

type OpenChannelAgent = { agentName: string; channelName: string; contextRef: string | null }

/** What `readOpenChannelAgents` answered. */
export type OpenChannelAgents = readonly OpenChannelAgent[]

/** The same, or that the caller has not read them yet; see `withOpenChannelAgents`. */
export type OpenChannelAgentsInput = OpenChannelAgents | 'not_read'

/** The agents of the open channels, each with the first channel of the list that names it. */
function agentsOfOpenChannels(
  channels: readonly unknown[]
): Array<Pick<OpenChannelAgent, 'agentName' | 'channelName'>> {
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
 * Reads the agent, and its Context, of every channel that is open to everyone
 * in Evenfire. Call it with no transaction open: a transaction would hold its
 * pool connection and its locks during the reads.
 *
 * A failed or slow read throws, so no user is created and the person can repeat
 * the request. The channels namespace is named because a list of every
 * namespace skips the ones that fail. All the reads share one time limit,
 * because a person waits for the answer.
 */
export async function readOpenChannelAgents(
  gateway: NewUserChannelGrantsGateway
): Promise<OpenChannelAgents> {
  const signal = AbortSignal.timeout(HOST_APPROVAL_CHANNEL_LOOKUP_TIMEOUT_MS)
  const channels = await gateway.listResource(
    'communicationchannels',
    config.communicationChannelsNamespace,
    signal
  )

  const agents: OpenChannelAgent[] = []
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
        },
        'An open channel names an agent that does not exist; the new user does not get it'
      )
      continue
    }
    agents.push({
      agentName,
      channelName,
      contextRef: String(host.spec?.contextRef ?? '').trim() || null,
    })
  }
  return agents
}

/**
 * A transaction inserted a user before the open channels were read. Only
 * `withOpenChannelAgents` catches it, after that transaction rolled back.
 */
class OpenChannelAgentsNotReadError extends Error {
  constructor() {
    super('The agents of the open channels were not read before a user was created')
    this.name = 'OpenChannelAgentsNotReadError'
  }
}

/**
 * Runs `run`, which opens and ends its own transaction, and reads the open
 * channels only when that transaction creates a user. The first run is told
 * that nothing was read. If it creates a user, its grant throws, the
 * transaction rolls back whole, the channels are read with no transaction open,
 * and `run` runs once more with the agents.
 *
 * `run` must do nothing outside its transaction before the grant, because the
 * first run is undone only there. A failed read and every other error reach the
 * caller unchanged.
 */
export async function withOpenChannelAgents<T>(
  gateway: NewUserChannelGrantsGateway,
  run: (openChannelAgents: OpenChannelAgentsInput) => Promise<T>
): Promise<T> {
  try {
    return await run('not_read')
  } catch (error) {
    if (!(error instanceof OpenChannelAgentsNotReadError)) throw error
  }
  return run(await readOpenChannelAgents(gateway))
}

/**
 * Gives a user who was just created the agents of the open channels.
 *
 * Call it in the transaction that inserted the user, and only when that insert
 * returned a row: later, nothing tells a person who never had an agent from one
 * whose agent an operator removed.
 *
 * The grant events name the open channel, because their operator can be the new
 * user, who did not choose the agent.
 */
export async function grantOpenChannelAgentsToNewUser(params: {
  db: DbClient
  userId: string
  /** The person themselves when they signed up, otherwise who created the account. */
  operatorSub: PermissionOperator
  openChannelAgents: OpenChannelAgentsInput
}): Promise<void> {
  const { db, userId, operatorSub, openChannelAgents } = params
  if (openChannelAgents === 'not_read') throw new OpenChannelAgentsNotReadError()
  for (const { agentName, channelName, contextRef } of openChannelAgents) {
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
