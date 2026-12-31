import { config } from '../config.js'
import type { K8sGateway } from '../k8s.js'
import { readCommunicationChannelAccessMode } from './communicationChannelAccess.js'
import type { EffectCheck } from './identity/adminEffect.js'
import { isAdminRefusal } from './identity/adminRefusal.js'

type CommunicationChannelResource = {
  metadata: { name: string }
  spec?: Record<string, unknown>
}

/** `channel` is null when the list of channels could not be read, so none has a name. */
export class ChannelAccessPropagationError extends Error {
  constructor(
    readonly channel: string | null,
    cause: unknown
  ) {
    super('channel access propagation failed', { cause })
    this.name = 'ChannelAccessPropagationError'
  }
}

function withMissing(stored: unknown, ids: string[]): string[] | null {
  const entries = Array.isArray(stored) ? (stored as string[]) : []
  const missing = ids.filter(id => !entries.includes(id))
  return missing.length > 0 ? [...entries, ...missing] : null
}

/**
 * The spec with every subject in the member list, or null when there is nothing
 * to write: the channel is open to everyone, belongs to another agent, or
 * already lists them all.
 */
function specWithSubjects(
  spec: Record<string, unknown> | undefined,
  agentName: string,
  subjects: { userIds: string[]; teamIds: string[] }
): Record<string, unknown> | null {
  if (String(spec?.hostRef ?? '').trim() !== agentName) return null
  if (readCommunicationChannelAccessMode(spec) === 'workspace') return null
  const access = (spec?.access ?? {}) as Record<string, unknown>
  const users = withMissing(access.users, subjects.userIds)
  const teams = withMissing(access.teams, subjects.teamIds)
  if (!users && !teams) return null
  return { ...spec, access: { ...access, ...(users && { users }), ...(teams && { teams }) } }
}

/**
 * Adds the subjects to the member list of every list channel of the agents. The
 * caller runs it before it writes the grant, and outside any transaction. A
 * failure in between leaves an entry, which admits only a person who already has
 * the agent, for example through a team. Repeating the request completes it.
 *
 * `check` runs before each attempt to write a channel. What it throws reaches the
 * caller as it is, and the entries written until then stay.
 */
export async function addSubjectsToAgentListChannels(
  params: {
    gateway: K8sGateway
    agentNames: string[]
    subjects: { userIds: string[]; teamIds: string[] }
  },
  ...check: [EffectCheck?]
): Promise<void> {
  const { gateway, agentNames, subjects } = params
  if (agentNames.length === 0) return
  if (subjects.userIds.length === 0 && subjects.teamIds.length === 0) return

  // The namespace is explicit because the gateway's '*' list hides its errors,
  // and a channel it left out would be skipped without a word.
  const namespace = config.communicationChannelsNamespace
  let channels: CommunicationChannelResource[]
  try {
    channels = (await gateway.listResource(
      'communicationchannels',
      namespace
    )) as CommunicationChannelResource[]
  } catch (error) {
    throw new ChannelAccessPropagationError(null, error)
  }

  for (const agentName of [...agentNames].sort()) {
    for (const channel of channels) {
      if (!specWithSubjects(channel.spec, agentName, subjects)) continue
      const { name } = channel.metadata
      try {
        // The channel may have been opened, or moved to another agent, since the
        // list, so each attempt decides again on the version it replaces.
        await gateway.mutateResource(
          'communicationchannels',
          name,
          current => {
            const spec = specWithSubjects(current.spec, agentName, subjects)
            return spec && { spec }
          },
          namespace,
          ...check
        )
      } catch (error) {
        if (isAdminRefusal(error)) throw error
        throw new ChannelAccessPropagationError(name, error)
      }
    }
  }
}
