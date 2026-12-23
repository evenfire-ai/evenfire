import { apiGet } from './api'
import type { CommunicationChannelProvider } from './communicationChannelProviders'

/** One provider account that links a person in one External Channel. */
export type ExternalChannelLinkedPerson = {
  userId: string
  name: string | null
  email: string
  medium: CommunicationChannelProvider
  providerWorkspaceId: string | null
  providerAccountId: string
  /** How the account was linked; null when the server has no record of it. */
  linkedBy: 'email' | 'code' | null
  /** ISO 8601 timestamp. */
  linkedSince: string
}

/** What the last email lookup of a sender found; null when it was not recorded. */
export type ExternalChannelSenderOutcome = 'provider_only' | 'no_user_match' | 'match_denied' | null

/** A Slack or Teams account that wrote in the channel and has no link. */
export type ExternalChannelUnlinkedSender = {
  medium: 'slack' | 'teams'
  providerWorkspaceId: string
  providerAccountId: string
  outcome: ExternalChannelSenderOutcome
  /** Only on `match_denied`, and only while that user is active. */
  matchedUser: { userId: string; name: string | null; email: string } | null
  /** ISO 8601 timestamp. */
  lastSeenAt: string
}

/** `more` tells whether the server had entries beyond the ones it returned. */
export type ExternalChannelPeopleList<T> = { items: T[]; more: boolean }

/**
 * Reads one of the two lists. The signal also keeps `apiGet` from sharing the
 * request of an earlier opening of the same channel. An answer without its two
 * fields is refused instead of read as empty.
 */
async function readList<T>(
  channelName: string,
  list: 'linked-people' | 'unlinked-senders',
  signal: AbortSignal
): Promise<ExternalChannelPeopleList<T>> {
  const response = (await apiGet(
    `/api/v1/admin/communication-channels/${encodeURIComponent(channelName)}/${list}`,
    {},
    { signal }
  )) as Partial<ExternalChannelPeopleList<T>> | undefined
  if (!Array.isArray(response?.items) || typeof response.more !== 'boolean') {
    throw new Error('The answer is incomplete')
  }
  return { items: response.items, more: response.more }
}

export function getExternalChannelLinkedPeople(channelName: string, signal: AbortSignal) {
  return readList<ExternalChannelLinkedPerson>(channelName, 'linked-people', signal)
}

export function getExternalChannelUnlinkedSenders(channelName: string, signal: AbortSignal) {
  return readList<ExternalChannelUnlinkedSender>(channelName, 'unlinked-senders', signal)
}
