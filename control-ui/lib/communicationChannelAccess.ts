import type {
  CommunicationChannelAccessMode,
  CommunicationChannelItem,
} from './communicationChannels'

/** Agent, mode and list of a channel, as the server stores them. */
export type StoredChannelAccess = {
  hostRef: string
  mode: CommunicationChannelAccessMode
  users: string[]
  teams: string[]
}

/**
 * Where the list on the page comes from. `notStarted`: the page has no list for
 * the selected agent yet, so there is nothing the operator could have reviewed
 * and nothing to send.
 */
export type ChannelAccessListStart = 'notStarted' | 'stored' | 'holders'

/**
 * The access fields of a channel page. `loaded` is the stored access they are
 * compared with; a channel being created has none. Every reset builds a new
 * `loaded` object, also when its values are the same: the page loads the
 * agent's holders again for each one.
 */
export type ChannelAccessState = StoredChannelAccess & {
  grantUsers: string[]
  grantTeams: string[]
  listStart: ChannelAccessListStart
  /**
   * True for a channel with email, which admits senders by its own list: the
   * server refuses to open it to everyone, so the page offers no mode.
   */
  listOnly: boolean
  loaded: StoredChannelAccess | null
}

export type ChannelAccessSubject = 'user' | 'team'

/** The people and teams that hold an agent directly. */
export type AgentHolderIds = { users: string[]; teams: string[] }

/** What a save tells the server about access, beside the spec. */
export type ChannelAccessChange = {
  base?: StoredChannelAccess
  access?: { mode: 'workspace' } | { mode: 'members'; users: string[]; teams: string[] }
  grantUsers?: string[]
  grantTeams?: string[]
}

/** The parts of the channel PUT and POST answers that the pages read. */
export type ChannelSaveAnswer = {
  accessChangeApplied?: boolean
  grantedEveryone?: { agent: string; users: number }
}

export const NEW_CHANNEL_ACCESS: ChannelAccessState = {
  hostRef: '',
  mode: 'workspace',
  users: [],
  teams: [],
  grantUsers: [],
  grantTeams: [],
  listStart: 'notStarted',
  listOnly: false,
  loaded: null,
}

export function storedChannelAccess(item: CommunicationChannelItem): StoredChannelAccess {
  const spec = item.spec || {}
  return {
    hostRef: spec.hostRef || '',
    mode: spec.access?.mode === 'workspace' ? 'workspace' : 'members',
    users: spec.access?.users || [],
    teams: spec.access?.teams || [],
  }
}

/**
 * The one reset of the access fields: a page load, an accepted save and a read
 * of the stored channel made by a save all go through it.
 *
 * A channel with email that is stored open (only a direct write to the cluster
 * can leave one) is shown as a list that has not started. That is an access
 * edit, so a save cannot keep the combination that the server refuses.
 */
export function resetChannelAccess(
  stored: StoredChannelAccess,
  listOnly: boolean
): ChannelAccessState {
  return {
    ...stored,
    mode: listOnly ? 'members' : stored.mode,
    listOnly,
    grantUsers: [],
    grantTeams: [],
    listStart: stored.mode === 'members' ? 'stored' : 'notStarted',
    loaded: { ...stored },
  }
}

/** The access of a new channel copied from `source`. */
export function copiedChannelAccess(source: StoredChannelAccess): ChannelAccessState {
  return source.mode === 'members'
    ? { ...NEW_CHANNEL_ACCESS, ...source, listStart: 'stored' }
    : { ...NEW_CHANNEL_ACCESS, hostRef: source.hostRef }
}

export function changeAccessAgent(state: ChannelAccessState, hostRef: string): ChannelAccessState {
  if (hostRef === state.hostRef) return state
  return {
    ...state,
    hostRef,
    users: [],
    teams: [],
    grantUsers: [],
    grantTeams: [],
    listStart: 'notStarted',
  }
}

/** True when list mode has no list yet. Such an access is never sent. */
export function accessListIsMissing(state: ChannelAccessState): boolean {
  return state.mode === 'members' && state.listStart === 'notStarted'
}

/**
 * Start the list of the selected agent: the loaded list when the loaded channel
 * is a list channel of that agent, otherwise everyone who holds the agent.
 */
export function startAccessList(
  state: ChannelAccessState,
  holders: AgentHolderIds
): ChannelAccessState {
  if (!accessListIsMissing(state)) return state
  const { loaded } = state
  return loaded && loaded.mode === 'members' && loaded.hostRef === state.hostRef
    ? { ...state, users: loaded.users, teams: loaded.teams, listStart: 'stored' }
    : { ...state, users: holders.users, teams: holders.teams, listStart: 'holders' }
}

const LIST_KEYS = {
  user: { list: 'users', grants: 'grantUsers' },
  team: { list: 'teams', grants: 'grantTeams' },
} as const

/**
 * Apply a new selection. A person or team it adds without direct access to the
 * agent is marked to receive it; one it removes loses its mark.
 */
export function selectAccessSubjects(
  state: ChannelAccessState,
  subject: ChannelAccessSubject,
  next: string[],
  holderIds: readonly string[]
): ChannelAccessState {
  const { list, grants } = LIST_KEYS[subject]
  const added = next.filter(id => !state[list].includes(id) && !holderIds.includes(id))
  return {
    ...state,
    [list]: next,
    [grants]: [...state[grants].filter(id => next.includes(id)), ...added],
  }
}

/** Mark an entry of the list to receive the agent with the save. */
export function giveAccessToSubject(
  state: ChannelAccessState,
  subject: ChannelAccessSubject,
  id: string
): ChannelAccessState {
  const { grants } = LIST_KEYS[subject]
  return state[grants].includes(id) ? state : { ...state, [grants]: [...state[grants], id] }
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  const a = new Set(left)
  const b = new Set(right)
  return a.size === b.size && [...a].every(id => b.has(id))
}

export function hasAccessEdits(state: ChannelAccessState): boolean {
  const { loaded } = state
  if (!loaded) return true
  return (
    state.hostRef !== loaded.hostRef ||
    state.mode !== loaded.mode ||
    !sameSet(state.users, loaded.users) ||
    !sameSet(state.teams, loaded.teams) ||
    accessListIsMissing(state) ||
    (state.mode === 'members' && state.grantUsers.length + state.grantTeams.length > 0)
  )
}

/**
 * Whether saving this access gives the agent to every active member: the
 * channel becomes open, or an open channel moves to another agent.
 */
export function opensAgentToEveryone(state: ChannelAccessState): boolean {
  const { loaded } = state
  return (
    state.mode === 'workspace' &&
    (!loaded || loaded.mode !== 'workspace' || loaded.hostRef !== state.hostRef)
  )
}

/**
 * The access the server stores when it accepts a save of this state. An open
 * channel keeps its stored list while it stays on the same agent, and loses it
 * when it moves to another one.
 */
export function accessAfterAcceptedSave(state: ChannelAccessState): StoredChannelAccess {
  const { hostRef, mode, loaded } = state
  if (loaded && !hasAccessEdits(state)) return loaded
  if (mode === 'members') return { hostRef, mode, users: state.users, teams: state.teams }
  return loaded?.hostRef === hostRef
    ? { hostRef, mode, users: loaded.users, teams: loaded.teams }
    : { hostRef, mode, users: [], teams: [] }
}

function markedGrants(
  state: ChannelAccessState
): Pick<ChannelAccessChange, 'grantUsers' | 'grantTeams'> {
  if (state.mode !== 'members' || state.grantUsers.length + state.grantTeams.length === 0) {
    return {}
  }
  return { grantUsers: state.grantUsers, grantTeams: state.grantTeams }
}

/**
 * `accessChange` of a save: empty when the operator did not edit the access, so
 * the server keeps what it stores. Otherwise the access the page shows, and the
 * access it loaded for the server to compare. A new channel has no loaded
 * access: its mode and list travel in the spec.
 */
export function buildAccessChange(state: ChannelAccessState): ChannelAccessChange {
  if (!state.loaded) return markedGrants(state)
  if (!hasAccessEdits(state)) return {}
  return {
    base: state.loaded,
    access:
      state.mode === 'members'
        ? { mode: 'members', users: state.users, teams: state.teams }
        : { mode: 'workspace' },
    ...markedGrants(state),
  }
}
