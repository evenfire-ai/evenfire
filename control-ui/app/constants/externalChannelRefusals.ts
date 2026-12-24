import { SLACK_EMAIL_SCOPE } from './slackEmailPermission'

/**
 * Labels of the refusal reasons, in the order of their columns. A reason
 * without a label is shown as its code, after these.
 */
export const REFUSAL_REASON_LABELS: ReadonlyMap<string, string> = new Map([
  ['medium_account_not_found', 'Sender not linked'],
  ['agent_missing', 'Agent not assigned'],
  ['channel_missing', "Not in the channel's list"],
  ['excluded', 'Excluded'],
  ['communication_channel_access_denied', 'No access'],
  ['email_lookup_failed', 'Email lookup failed'],
  ['lookup_permission_missing', `Missing ${SLACK_EMAIL_SCOPE}`],
  ['communication_channel_not_allowed', 'Conversation not in the channel'],
  ['communication_channel_binding_mismatch', 'Bot handle does not match'],
])

export const REFUSALS_BY_DAY_SUBTITLE =
  'Last 30 days (UTC). Each message is counted once; an edited Slack message counts again. Days without refusals are not listed. Messages refused before this version are not listed.'

export const REFUSED_MESSAGES_SUBTITLE =
  'The newest 200. Kept for 30 days, then deleted. Only the first 300 characters of each message are stored. Button presses are not listed. Telegram messages that the bot ignores without an answer are not listed either.'
