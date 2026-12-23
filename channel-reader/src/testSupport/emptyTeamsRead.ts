/**
 * Test support: what a hand-built Teams adapter needs for a question in a channel
 * or a group chat to reach the agent. The conversation it reads has no message
 * except the question, so nobody is asked about.
 */
import type { TeamsConversationReader } from '../teamsContextTypes'
import type { ChannelAdapter } from '../types'

export const EMPTY_TEAMS_READ_APP_ID = '00000000-0000-4000-8000-0000000000b1'

const reader: TeamsConversationReader = {
  appId: EMPTY_TEAMS_READ_APP_ID,
  readEntries: async () => ({ root: null, entries: [], hasMore: false }),
  organizationMembers: async () => new Set(),
  remainingMs: () => 30_000,
  assertConnected: () => undefined,
}

export const emptyTeamsRead = {
  beginConversationRead: () => reader,
  ownAppId: () => EMPTY_TEAMS_READ_APP_ID,
} satisfies Partial<ChannelAdapter>

/** The client method of the sender check, which an empty conversation never calls. */
export async function noTeamsSenderCheck(): Promise<never> {
  throw new Error('an empty conversation has no sender to check')
}
