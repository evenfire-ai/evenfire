import { pool } from '../db.js'
import { getTeamAgents, getUserAgents, listTeams } from './directory/index.js'
import {
  type ActiveExternalChannelExclusion,
  type ExternalChannelReceivingScope,
  isExcludedFrom,
  readActiveExclusions,
} from './externalChannelExclusions.js'

export type CommunicationChannelAccessMode = 'workspace' | 'members'

/** Why a person may not talk to the agent of a channel. */
export type CommunicationChannelAccessRefusal = 'excluded' | 'agent_missing' | 'channel_missing'

/**
 * Whether a person may use one channel of a Host. `accessRefusal` is `null` when
 * the refusal is not about the person: the channel does not exist or belongs to
 * another Host.
 */
export type CommunicationChannelAccessResult =
  | { allowed: true }
  | { allowed: false; accessRefusal: CommunicationChannelAccessRefusal | null }

/** The same answer, with the channel that was read when the person may use it. */
export type CommunicationChannelAccessWithChannel<Channel> =
  | { allowed: true; channel: Channel }
  | Extract<CommunicationChannelAccessResult, { allowed: false }>

/**
 * The agents a user holds, directly or through a team, the user's teams, and
 * the active exclusions of the user from the external channels.
 */
export type CommunicationChannelAccessSubject = {
  userId: string
  agentNames: ReadonlySet<string>
  teamIds: ReadonlySet<string>
  exclusions: readonly ActiveExternalChannelExclusion[]
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

function idList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map(raw => String(raw ?? '').trim()).filter(Boolean)
}

/** The mode of a stored channel. A missing or unknown value is `members`, the narrower one. */
export function readCommunicationChannelAccessMode(spec: unknown): CommunicationChannelAccessMode {
  return record(record(spec).access).mode === 'workspace' ? 'workspace' : 'members'
}

/**
 * What the check needs to know about a user. `getUserAgents` and `listTeams`
 * return rows of active users only, so a retired user holds no agent.
 */
export async function loadCommunicationChannelAccessSubject(
  userId: string
): Promise<CommunicationChannelAccessSubject> {
  const [directAgents, teams, exclusions] = await Promise.all([
    getUserAgents(userId),
    listTeams(userId, ''),
    readActiveExclusions(pool, userId),
  ])
  const teamItems = Array.isArray(teams.items) ? teams.items : []
  const teamIds = new Set(teamItems.map(team => String(team.id)).filter(Boolean))
  const agentNames = new Set(directAgents.agentNames)
  await Promise.all(
    [...teamIds].map(async teamId => {
      const teamAgents = await getTeamAgents(teamId)
      for (const agentName of teamAgents.agentNames) {
        agentNames.add(agentName)
      }
    })
  )
  return { userId, agentNames, teamIds, exclusions }
}

/**
 * Whether the user may talk to the agent of a Slack, Teams or Telegram channel;
 * `null` is yes. An exclusion comes first: when one covers `receiving`, where
 * the message, link or button came from, the answer is `excluded`, so no grant
 * of an agent and no list lets the user in. Then the agent: without it the
 * answer is `agent_missing`, whatever the mode and the list say. A `workspace`
 * channel asks for nothing else, and its stored list is not read. A `members`
 * channel also needs the user, or one of the user's teams, in its list.
 */
export function checkCommunicationChannelAccess(
  spec: unknown,
  subject: CommunicationChannelAccessSubject,
  receiving: ExternalChannelReceivingScope
): CommunicationChannelAccessRefusal | null {
  if (isExcludedFrom(subject.exclusions, receiving)) return 'excluded'
  const hostRef = String(record(spec).hostRef ?? '').trim()
  if (!hostRef || !subject.agentNames.has(hostRef)) return 'agent_missing'
  if (readCommunicationChannelAccessMode(spec) === 'workspace') return null
  const access = record(record(spec).access)
  if (idList(access.users).includes(subject.userId)) return null
  if (idList(access.teams).some(teamId => subject.teamIds.has(teamId))) return null
  return 'channel_missing'
}

/** `checkCommunicationChannelAccess` for a user id, as a result that keeps the refusal. */
export async function readCommunicationChannelAccessResult(
  spec: unknown,
  userId: string,
  receiving: ExternalChannelReceivingScope
): Promise<CommunicationChannelAccessResult> {
  const subject = await loadCommunicationChannelAccessSubject(userId)
  const accessRefusal = checkCommunicationChannelAccess(spec, subject, receiving)
  return accessRefusal === null ? { allowed: true } : { allowed: false, accessRefusal }
}
