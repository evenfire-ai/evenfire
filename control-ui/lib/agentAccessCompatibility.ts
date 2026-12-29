import type { HostResource } from './api'
import type { ApiRequestError } from './api.types'

export type AgentAccessUpdatePlan = {
  agentNames: string[]
  contextIds: string[]
}

/**
 * Applies the authoritative Agent CAS before its legacy Context compatibility
 * write. A stale Agent snapshot must fail before any Context grant can change.
 */
export async function applyAgentAccessCompatibilityUpdate<AgentResult, ContextResult>(options: {
  hosts: readonly HostResource[]
  loadCurrentContextIds: () => Promise<readonly string[]>
  /** The agents the subject holds directly after this update. */
  nextGrantedAgentNames: readonly string[]
  /** The agents this update takes away. Only their Contexts are dropped. */
  removedAgentNames: readonly string[]
  updateAgents: (agentNames: string[]) => Promise<AgentResult>
  updateContexts: (contextIds: string[]) => Promise<ContextResult>
}): Promise<[AgentResult, ContextResult]> {
  const agentPlan = planAgentAccessUpdate([], options.nextGrantedAgentNames, [], options.hosts)
  const updatedAgents = await options.updateAgents(agentPlan.agentNames)
  // Refresh after the Agent CAS. Context grants may have been revoked by
  // another admin since this page loaded and must not be restored from the
  // stale UI snapshot.
  const currentContextIds = await options.loadCurrentContextIds()
  const contextPlan = planAgentAccessUpdate(
    currentContextIds,
    agentPlan.agentNames,
    options.removedAgentNames,
    options.hosts
  )
  const updatedContexts = await options.updateContexts(contextPlan.contextIds)
  return [updatedAgents, updatedContexts]
}

export const AGENT_ACCESS_CHANNELS_NOTE =
  "Giving access to an agent also adds the person or team to the agent's channels that use a member list. Channels open to everyone need no list."

/**
 * What failed in the agent's channels, when that is why a grant was refused.
 * The server updates the channel lists first, so no agent was granted. It names
 * no channel when it could not read them.
 */
export function channelFailureOfAgentGrant(error: unknown): string | undefined {
  const { code, body } = error as ApiRequestError
  if (code !== 'channel_access_propagation_failed') return undefined
  const { channel } = body as { channel: string | null }
  return channel === null
    ? "the agent's channels could not be read"
    : `the channel ${channel} could not be updated`
}

/** The error of a member or team page whose agent write was refused. */
export function describeAgentSaveError(error: unknown, fallback: string): string {
  const channelFailure = channelFailureOfAgentGrant(error)
  if (channelFailure) {
    return `The agents were not changed: ${channelFailure}. Try again.`
  }
  return error instanceof Error ? error.message : fallback
}

/**
 * The teams of a person that hold the agent too, as "team A" or "teams A, B".
 * They keep the agent for the person whose own grant is revoked. Empty when
 * there is none.
 */
export function teamsKeepingAgent(
  personTeams: readonly { id: string; name: string }[],
  agentTeams: readonly { id: string }[]
): string {
  const agentTeamIds = new Set(agentTeams.map(team => team.id))
  const names = personTeams.filter(team => agentTeamIds.has(team.id)).map(team => team.name)
  if (names.length === 0) return ''
  return `${names.length === 1 ? 'team' : 'teams'} ${names.join(', ')}`
}

/** What the revoke dialog adds when `teamsKeepingAgent` found a team. */
export function teamAccessNote(personName: string, keepingTeams: string): string | undefined {
  if (!keepingTeams) return undefined
  return `${personName} also has this agent through the ${keepingTeams}. Revoking here does not remove that access.`
}

function hostName(host: HostResource): string {
  return String(host.metadata?.name ?? '').trim()
}

// Membership values and Host.spec.contextRef are both Context names, matched exactly as the
// token broker does: an alias or a padded ref must not grant a different Context's Hosts.
function hostContextRef(host: HostResource): string {
  const contextRef = host.spec?.contextRef
  return typeof contextRef === 'string' ? contextRef : ''
}

export function agentNamesForContextAccess(
  assignedContextIds: readonly string[],
  hosts: readonly HostResource[]
): string[] {
  const assigned = new Set(assignedContextIds)

  return hosts
    .filter(host => {
      const contextRef = hostContextRef(host)
      return contextRef !== '' && assigned.has(contextRef)
    })
    .map(hostName)
    .filter(Boolean)
    .sort((left, right) => left.localeCompare(right))
}

/**
 * What to show where a resource points at Contexts: the Agents that use them. A Context is
 * internal, so its name is never a fallback. `hosts` is undefined while the Agent list loads and
 * null when it could not be loaded.
 */
export function contextAgentsLabel(
  contextNames: readonly string[],
  hosts: readonly HostResource[] | null | undefined
): string {
  if (contextNames.length === 0) return 'No agents'
  if (hosts === undefined) return 'Loading agents…'
  if (hosts === null) return 'Agents unavailable'
  return agentNamesForContextAccess(contextNames, hosts).join(', ') || 'No agents'
}

export function effectiveAgentNamesForAccess({
  assignedAgentNames,
  assignedContextIds,
  hosts,
}: {
  assignedAgentNames: readonly string[]
  assignedContextIds: readonly string[]
  hosts: readonly HostResource[]
}): string[] {
  return Array.from(
    new Set([
      ...assignedAgentNames.map(value => value.trim()).filter(Boolean),
      ...agentNamesForContextAccess(assignedContextIds, hosts),
    ])
  ).sort((left, right) => left.localeCompare(right))
}

/**
 * Plans the compatibility payload for an Agent-centric access update.
 *
 * Context mappings remain a runtime compatibility write, but the UI no longer
 * manages arbitrary Contexts. The assigned Contexts are kept, except those of
 * the removed Agents, and the Contexts of the next Agents are added. A removed
 * Agent's Context stays when one of the next Agents references it too. A Context
 * assigned without its Agent is kept: the Agent write does not list that Agent,
 * and that alone must not take the Context away.
 */
export function planAgentAccessUpdate(
  assignedContextIds: readonly string[],
  nextGrantedAgentNames: readonly string[],
  removedAgentNames: readonly string[],
  hosts: readonly HostResource[]
): AgentAccessUpdatePlan {
  const normalizedAgents = Array.from(
    new Set(nextGrantedAgentNames.map(value => value.trim()).filter(Boolean))
  ).sort((left, right) => left.localeCompare(right))
  const hostByName = new Map(
    hosts.map(host => [hostName(host), host] as const).filter(([name]) => Boolean(name))
  )
  const contextIdsOf = (agentNames: readonly string[]) =>
    agentNames
      .map(agentName => hostByName.get(agentName))
      .map(host => (host ? hostContextRef(host) : ''))
      .filter(Boolean)
  const removedContextIds = new Set(contextIdsOf(removedAgentNames))
  const keptContextIds = assignedContextIds.filter(
    contextId => contextId && !removedContextIds.has(contextId)
  )

  return {
    agentNames: normalizedAgents,
    contextIds: Array.from(new Set([...keptContextIds, ...contextIdsOf(normalizedAgents)])).sort(
      (left, right) => left.localeCompare(right)
    ),
  }
}
