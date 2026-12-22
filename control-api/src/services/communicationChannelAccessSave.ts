import {
  type CommunicationChannelAccessMode,
  readCommunicationChannelAccessMode,
} from './communicationChannelAccess.js'
import type { AgentGrantSubjects } from './directory/index.js'

type ChannelSpec = Record<string, unknown>

export type CommunicationChannelAccessIssue = { field: string; message: string }

/**
 * The grants that a channel save writes with the channel. `every_active_user`
 * is for a save that opens the channel, or moves an open channel to another
 * agent.
 */
export type CommunicationChannelGrant = { agentName: string; subjects: AgentGrantSubjects }

export type CommunicationChannelAccessResolution =
  | { kind: 'resolved'; spec: ChannelSpec; grant: CommunicationChannelGrant | null }
  /** The request breaks a rule of the contract. */
  | { kind: 'invalid'; errors: CommunicationChannelAccessIssue[] }
  /** The stored access is not the one the page loaded. */
  | { kind: 'base_changed' }
  /** The save would grant everyone and does not carry the access the page loaded. */
  | { kind: 'access_change_required' }

type ListedSubjects = { userIds: string[]; teamIds: string[] }

const CREATE_KEYS = ['grantUsers', 'grantTeams']
const UPDATE_KEYS = ['base', 'access', ...CREATE_KEYS]

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isMode(value: unknown): value is CommunicationChannelAccessMode {
  return value === 'workspace' || value === 'members'
}

function hostRefOf(spec: ChannelSpec): string {
  return typeof spec.hostRef === 'string' ? spec.hostRef.trim() : ''
}

function listOf(spec: ChannelSpec, key: 'users' | 'teams'): unknown[] {
  const list = isRecord(spec.access) ? spec.access[key] : undefined
  return Array.isArray(list) ? list : []
}

function sameSet(left: unknown[], right: unknown[]): boolean {
  const a = new Set(left)
  const b = new Set(right)
  return a.size === b.size && [...a].every(id => b.has(id))
}

/** Reads the parts of an `accessChange` and collects every rule it breaks. */
class AccessChangeReader {
  readonly errors: CommunicationChannelAccessIssue[] = []

  refuse(field: string, message: string): void {
    this.errors.push({ field, message })
  }

  object(value: unknown, field: string): Record<string, unknown> {
    if (isRecord(value)) return value
    this.refuse(field, 'must be an object')
    return {}
  }

  change(value: unknown, allowedKeys: string[]): Record<string, unknown> {
    const change = this.object(value, 'accessChange')
    for (const key of Object.keys(change)) {
      if (!allowedKeys.includes(key)) this.refuse(`accessChange.${key}`, 'is not accepted here')
    }
    return change
  }

  ids(value: unknown, field: string): string[] {
    if (Array.isArray(value) && value.every(id => typeof id === 'string' && id.trim())) {
      return value as string[]
    }
    this.refuse(field, 'must be an array of ids')
    return []
  }

  mode(value: unknown, field: string): CommunicationChannelAccessMode | null {
    if (isMode(value)) return value
    this.refuse(field, 'mode must be workspace or members')
    return null
  }

  /** The people and teams to grant, or null when the request names none. */
  grants(
    change: Record<string, unknown>,
    list: { mode: CommunicationChannelAccessMode | null; users: unknown[]; teams: unknown[] } | null
  ): ListedSubjects | null {
    const read = (key: 'grantUsers' | 'grantTeams', listed: unknown[]): string[] => {
      if (change[key] === undefined) return []
      const field = `accessChange.${key}`
      const ids = [...new Set(this.ids(change[key], field))]
      if (ids.length === 0) return ids
      if (list?.mode !== 'members') {
        this.refuse(field, 'needs an access list in mode members')
      } else if (!ids.every(id => listed.includes(id))) {
        this.refuse(field, 'every id must be in the access list')
      }
      return ids
    }
    const userIds = read('grantUsers', list?.users ?? [])
    const teamIds = read('grantTeams', list?.teams ?? [])
    return userIds.length + teamIds.length > 0 ? { userIds, teamIds } : null
  }
}

/** Every active user gets the agent when a save opens a channel on that agent. */
function grantToEveryone(
  stored: ChannelSpec | null,
  spec: ChannelSpec
): CommunicationChannelGrant | null {
  if (readCommunicationChannelAccessMode(spec) !== 'workspace') return null
  const agentName = hostRefOf(spec)
  const alreadyOpenOnAgent =
    stored !== null &&
    readCommunicationChannelAccessMode(stored) === 'workspace' &&
    hostRefOf(stored) === agentName
  return alreadyOpenOnAgent ? null : { agentName, subjects: { kind: 'every_active_user' } }
}

function resolved(
  stored: ChannelSpec | null,
  spec: ChannelSpec,
  listed: ListedSubjects | null
): CommunicationChannelAccessResolution {
  return {
    kind: 'resolved',
    spec,
    grant: listed
      ? { agentName: hostRefOf(spec), subjects: { kind: 'listed', ...listed } }
      : grantToEveryone(stored, spec),
  }
}

/** The stored agent, mode and list, whatever the request says of them. */
function keepStoredAccess(stored: ChannelSpec, requested: ChannelSpec): ChannelSpec {
  const { hostRef: _hostRef, access: _access, ...rest } = requested
  return {
    ...rest,
    ...(stored.hostRef === undefined ? {} : { hostRef: stored.hostRef }),
    ...(stored.access === undefined ? {} : { access: stored.access }),
  }
}

/**
 * A client that does not send `accessChange` replaces the list. It may not know
 * the mode, so a body without one keeps the stored one.
 */
function keepStoredMode(stored: ChannelSpec, requested: ChannelSpec): ChannelSpec {
  const storedMode = isRecord(stored.access) ? stored.access.mode : undefined
  const access = requested.access ?? {}
  if (!isMode(storedMode) || !isRecord(access) || access.mode !== undefined) return requested
  return { ...requested, access: { ...access, mode: storedMode } }
}

/**
 * The spec that a PUT writes and the grants that go with it. The access of the
 * channel is kept whole or replaced whole, never merged. Whether the save
 * grants the agent to everyone follows from the stored channel and the result,
 * never from what the request says it does.
 */
export function resolveCommunicationChannelUpdate(params: {
  stored: ChannelSpec
  requested: ChannelSpec
  accessChange: unknown
}): CommunicationChannelAccessResolution {
  const { stored, requested, accessChange } = params
  if (accessChange === undefined) {
    const spec = keepStoredMode(stored, requested)
    // Without a base, nothing shows that the operator saw the access that this
    // save would turn into a grant to every active user.
    if (grantToEveryone(stored, spec) !== null) return { kind: 'access_change_required' }
    return resolved(stored, spec, null)
  }

  const reader = new AccessChangeReader()
  const change = reader.change(accessChange, UPDATE_KEYS)
  if (change.access === undefined) {
    reader.grants(change, null)
    if (reader.errors.length > 0) return { kind: 'invalid', errors: reader.errors }
    return resolved(stored, keepStoredAccess(stored, requested), null)
  }

  const access = reader.object(change.access, 'accessChange.access')
  const mode = reader.mode(access.mode, 'accessChange.access.mode')
  let users: string[] = []
  let teams: string[] = []
  if (mode === 'members') {
    users = reader.ids(access.users, 'accessChange.access.users')
    teams = reader.ids(access.teams, 'accessChange.access.teams')
  } else if (mode === 'workspace') {
    for (const key of ['users', 'teams']) {
      if (access[key] !== undefined) {
        reader.refuse(`accessChange.access.${key}`, 'is not accepted with mode workspace')
      }
    }
  }
  const listed = reader.grants(change, { mode, users, teams })

  const base = reader.object(change.base, 'accessChange.base')
  if (typeof base.hostRef !== 'string') {
    reader.refuse('accessChange.base.hostRef', 'must be a string')
  }
  const baseMode = reader.mode(base.mode, 'accessChange.base.mode')
  const baseUsers = reader.ids(base.users, 'accessChange.base.users')
  const baseTeams = reader.ids(base.teams, 'accessChange.base.teams')
  if (reader.errors.length > 0) return { kind: 'invalid', errors: reader.errors }

  if (
    hostRefOf(base) !== hostRefOf(stored) ||
    baseMode !== readCommunicationChannelAccessMode(stored) ||
    !sameSet(baseUsers, listOf(stored, 'users')) ||
    !sameSet(baseTeams, listOf(stored, 'teams'))
  ) {
    return { kind: 'base_changed' }
  }

  if (mode === 'members') {
    return resolved(stored, { ...requested, access: { mode, users, teams } }, listed)
  }
  // The list of an open channel is not read, but it belongs to one agent: it
  // stays in the channel only while the agent does.
  const sameAgent = hostRefOf(requested) === hostRefOf(stored)
  const list = sameAgent && isRecord(stored.access) ? stored.access : { users: [], teams: [] }
  return resolved(stored, { ...requested, access: { ...list, mode } }, listed)
}

/** The grants that go with a POST, whose mode and list come from the spec. */
export function resolveCommunicationChannelCreate(params: {
  requested: ChannelSpec
  accessChange: unknown
}): CommunicationChannelAccessResolution {
  const { requested, accessChange } = params
  if (accessChange === undefined) return resolved(null, requested, null)

  const reader = new AccessChangeReader()
  const listed = reader.grants(reader.change(accessChange, CREATE_KEYS), {
    mode: readCommunicationChannelAccessMode(requested),
    users: listOf(requested, 'users'),
    teams: listOf(requested, 'teams'),
  })
  if (reader.errors.length > 0) return { kind: 'invalid', errors: reader.errors }
  return resolved(null, requested, listed)
}
