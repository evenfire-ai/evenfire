/**
 * Classification answers (C0 X11/X12 answer shape) that channel-reader's tests
 * feed through the Host stub. Every valid answer here is a function of the
 * `senderIds` the read sent, as the control-api route answers: each list is the
 * subset of the sent ids that it classifies, and `thisBot` is null when the
 * receiving bot is not among them. The integrator replaces the valid answers
 * with recorded X12 output (producer round trip); the invalid shapes stay
 * hand-written.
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
  evenfireBots: [THIS_BOT_ID, OTHER_EVENFIRE_BOT_ID],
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
  const sent = new Set(senderIds)
  return {
    members: directory.members.filter(id => sent.has(id)),
    thisBot: sent.has(directory.thisBot) ? directory.thisBot : null,
    evenfireBots: directory.evenfireBots.filter(id => sent.has(id)),
    readableExternalBots: directory.readableExternalBots.filter(id => sent.has(id)),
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
