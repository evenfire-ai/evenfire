/**
 * Classification answers (C0 X11/X12 answer shape) that channel-reader's tests
 * feed through the Host stub. Every valid answer is built the way
 * control-api's `classifySlackContextSenders` builds it
 * (`control-api/src/services/slackContextSenders.ts`): each list is
 * `senderIds.filter(...)`, so it keeps the order the read sent, `thisBot` is
 * null when the receiving bot was not sent, and `evenfireBots` never holds the
 * receiving bot, only the bots of the workspace's other Slack channels.
 * `contextSendersAnswers.producer.test.ts` checks this builder against answers
 * recorded from the control-api route. The invalid shapes stay hand-written.
 */

export const THIS_BOT_ID = 'U0THISBOT01'
export const OTHER_EVENFIRE_BOT_ID = 'U0EVENBOT02'
export const ALLOWLISTED_BOT_ID = 'U0EXTBOT001'
export const UNLISTED_BOT_ID = 'U0EXTBOT002'
export const MEMBER_IDS = ['U0MEMBER001', 'U0MEMBER002', 'U0MEMBER003'] as const
export const NON_MEMBER_ID = 'U0OUTSIDE01'

/** Who control-api links, recognises as an Evenfire bot, or allowlists. */
export interface ContextSendersDirectory {
  members: readonly string[]
  thisBot: string
  evenfireBots: readonly string[]
  readableExternalBots: readonly string[]
}

export const DEFAULT_DIRECTORY: ContextSendersDirectory = {
  members: MEMBER_IDS,
  thisBot: THIS_BOT_ID,
  evenfireBots: [OTHER_EVENFIRE_BOT_ID],
  readableExternalBots: [ALLOWLISTED_BOT_ID],
}

/** The answer the route gives for `senderIds` against `directory`. */
export function contextSendersAnswer(
  senderIds: readonly string[],
  directory: ContextSendersDirectory = DEFAULT_DIRECTORY
): {
  members: string[]
  thisBot: string | null
  evenfireBots: string[]
  readableExternalBots: string[]
} {
  const members = new Set(directory.members)
  const evenfireBots = new Set(directory.evenfireBots)
  const readable = new Set(directory.readableExternalBots)
  return {
    members: senderIds.filter(id => members.has(id)),
    thisBot: senderIds.includes(directory.thisBot) ? directory.thisBot : null,
    evenfireBots: senderIds.filter(id => evenfireBots.has(id)),
    readableExternalBots: senderIds.filter(id => readable.has(id)),
  }
}

/** Invalid: holds an id that was not sent (R20). */
export function answerWithForeignId(senderIds: readonly string[]) {
  const answer = contextSendersAnswer(senderIds)
  return { ...answer, members: [...answer.members, 'U0FOREIGN99'] }
}

/** Invalid: a list field of the wrong type. */
export function answerWithWrongFieldType(senderIds: readonly string[]) {
  return { ...contextSendersAnswer(senderIds), evenfireBots: 'U0EVENBOT02' }
}

/** Invalid: a required field missing. */
export function answerWithMissingField(senderIds: readonly string[]) {
  const { readableExternalBots: _dropped, ...rest } = contextSendersAnswer(senderIds)
  return rest
}
