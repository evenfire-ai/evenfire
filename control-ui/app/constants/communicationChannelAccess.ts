import type { CommunicationChannelProvider } from '@lib/communicationChannelProviders'

/** Copy of the access step, the confirmation and the save outcomes of a channel. */

export const ACCESS_MODE_LABEL = 'Who can talk to this agent'
export const ACCESS_MODE_EVERYONE = 'Everyone in Evenfire'
export const ACCESS_MODE_MEMBERS = 'Only selected members and teams'

/** Shown under "Everyone in Evenfire" while a channel is being created. */
export const NEW_CHANNEL_EVERYONE_HINT: Record<CommunicationChannelProvider, string> = {
  slack:
    'Every active Evenfire member gets access to this agent when you create the channel, and can talk to it here once their Slack account is linked. The Slack app needs the users:read.email permission.',
  teams:
    'Every active Evenfire member gets access to this agent when you create the channel, and can talk to it here once their Teams account is linked.',
  telegram:
    'Every active Evenfire member gets access to this agent when you create the channel, and can talk to it here after linking their Telegram account with a code.',
}

export function newChannelEveryoneNotice(agent: string): string {
  return `Creating this channel gives the agent ${agent} to every active Evenfire member and to members who join later, except guests who sign in without an invitation. They get the same access as a person you add on the agent's page: the agent in Desktop, its MCP tools and its files, and they can disconnect a shared connector of this agent for everyone. Members you removed from this agent earlier get it back. To keep a person out afterwards, remove them on the agent's page, unless they also have it through a team. Deleting or restricting this channel later does not remove the access given here.`
}

export const OPEN_CHANNEL_CONNECTORS_NOTICE =
  'Shared connectors of this agent can be used, through the agent, by every member who can talk to it in this channel.'

export const AGGRESSIVE_MODE_NOTICE =
  'This channel runs in aggressive mode: the agent runs its tools without asking for approval.'
export const APPROVAL_SETTINGS_NOTICE =
  'In this channel the agent follows its approval settings and may refuse or ask before running some tools.'

export function openChannelNotice(agent: string): string {
  return `Everyone who has the agent ${agent} can talk to it here. To keep a person out, remove them on the agent's page, unless they also have it through a team. Saving this page does not give the agent again.`
}

export function membersWithoutAgentNotice(count: number, agentHasTeams: boolean): string {
  if (count === 1) {
    return agentHasTeams
      ? '1 active member does not have this agent personally. Without it through a team, they cannot talk here.'
      : '1 active member does not have this agent and cannot talk here.'
  }
  return agentHasTeams
    ? `${count} active members do not have this agent personally. Those who do not have it through a team cannot talk here.`
    : `${count} active members do not have this agent and cannot talk here.`
}

export const ALL_HOLDERS_SELECTED_NOTICE =
  "Everyone who has the agent is selected. Remove the people and teams that should not use this channel, then save. This does not remove anyone's access to the agent: do that on the agent's page."

export const ACCESS_LIST_NOTICE =
  "Adding a person or team here also gives them the agent: Desktop, MCP tools and files. It does not add them to the agent's other channels; if they are still listed in another channel of this agent, or the agent has a channel open to everyone, they can use that one too. Removing them here removes them from this channel only; they keep the agent."

export function holdersUnavailableText(agent: string): string {
  return `Could not load who has the agent ${agent}.`
}

export const NO_DIRECT_ACCESS_TITLE = 'In this channel without direct access to the agent'

/** In place of "Give access": the server gives no agent to a retired person. */
export const RETIRED_ENTRY_NOTE = 'No longer active'

/** A conversation cannot be deleted while a channel with email is stored open. */
export const EMAIL_CHANNEL_NEEDS_LIST =
  'A channel with email cannot be open to everyone. Review the members and teams, save, and then delete the conversation.'

export const EMPTY_ACCESS_LIST_NOTICE =
  'Nobody can talk to the agent in this channel until you add a person or a team.'

export function grantEveryoneTitle(agent: string): string {
  return `Give ${agent} to everyone?`
}

export function grantEveryoneText({
  agent,
  agentHasTeams,
  membersWithoutAgent,
  previousAgent,
}: {
  agent: string
  agentHasTeams: boolean
  membersWithoutAgent: number
  previousAgent: string | null
}): string {
  const lack = agentHasTeams ? 'not have the agent personally' : `not have the agent ${agent}`
  const receives =
    membersWithoutAgent === 0
      ? `Every active member already has the agent ${agent}. Members who join later will get it too, except guests who sign in without an invitation. Members who join later include anyone that a team Leader or Inviter invites; no operator approves those invitations.`
      : `${membersWithoutAgent} ${membersWithoutAgent === 1 ? 'member who does' : 'members who do'} ${lack} will get it now, and members who join later will get it too, except guests who sign in without an invitation. They get the agent in Desktop, its MCP tools and its files. Members who join later include anyone that a team Leader or Inviter invites; no operator approves those invitations.`
  return previousAgent
    ? `${receives} Members keep the access they have to ${previousAgent}.`
    : receives
}

export const CREATE_AND_GIVE_ACCESS = 'Create and give access'
export const SAVE_AND_GIVE_ACCESS = 'Save and give access'

export const MEMBER_COUNT_UNAVAILABLE =
  'Could not load how many members would get this agent. Try again.'

export function grantedEveryoneText({ agent, users }: { agent: string; users: number }): string {
  return `${users} ${users === 1 ? 'member' : 'members'} got the agent ${agent}.`
}

export const ACCESS_BASE_CHANGED =
  "This channel's agent, access mode or list changed while you were editing. Reload the page; your changes were not saved."

export function accessSubjectsNotFoundText(names: string[]): string {
  const gone =
    names.length === 1
      ? `${names[0]} is no longer active or was deleted.`
      : `${names.join(', ')} are no longer active or were deleted.`
  return `${gone} Remove them from the list and save again.`
}

export const CHANNEL_CHANGED_WHILE_SAVING =
  'This channel changed while it was being saved. Save again.'

export const SETTINGS_BASE_CHANGED =
  "This channel's settings changed while you were editing, so your version of them was not saved. Reload the page and apply your changes again."

export const PROVIDER_HAS_CONVERSATIONS =
  'Someone confirmed a new conversation while you were editing, so the channel was not saved. Reload the page to see it and make your changes again. To turn the provider off, delete that conversation too.'

export const CHANNEL_GONE = 'This channel no longer exists. Go back to the External Channels list.'

export const CHANNEL_NAME_TOO_LONG = 'Channel name can have at most 63 characters.'

export function channelNameTakenText(name: string): string {
  return `A channel named "${name}" already exists. Choose another name in the Channel step.`
}

export const SAVE_MAY_BE_INCOMPLETE =
  "Reload the page to see the channel's access and who has the agent before saving again."

export const CREATE_MAY_BE_INCOMPLETE =
  'Check the External Channels list in another tab before you create it again. Do not leave or reload this page: that clears the form.'

/** The title of the message of a save that did not end well, by what it left. */
export const CHANNEL_SAVE_TITLES = {
  notSaved: 'The channel was not saved',
  maybeNotSaved: 'The channel may not have been saved',
  maybeCreated: 'The channel may have been created',
  credentialsNotSaved: 'The credentials were not saved',
  credentialsMaybeNotSaved: 'The credentials may not have been saved',
  someNotSaved: 'Some changes were not saved',
  someMaybeNotSaved: 'Some changes may not have been saved',
  accessNotProcessed: 'The access change was not processed',
  notRefreshed: 'The page could not be refreshed after saving',
} as const

export const LIST_CHANGE_NOT_PROCESSED =
  'The server saved the channel but did not process the access change. People you added may not have the agent. Reload the page and check.'
export const EVERYONE_CHANGE_NOT_PROCESSED =
  'The server saved the channel but did not give the agent to anyone. Set the channel to selected members, save, then set it to Everyone again.'
