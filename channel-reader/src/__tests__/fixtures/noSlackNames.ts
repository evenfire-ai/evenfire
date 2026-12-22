import type { SlackNameLookup } from '../../slackNames'

/** The `lookUpNames` of a stub Slack adapter: it knows no name, so every id stays unnamed. */
export const noSlackNames: SlackNameLookup = async () => ({
  users: new Map(),
  userKinds: new Map(),
  channels: new Map(),
  selfUserId: null,
})
