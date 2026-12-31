import { isApprovalTextCommand } from './approvalTextCommand.js'
import type { ThreadState } from './controlApiClient.js'
import {
  type TeamsSenderIdentity,
  isTeamsActionText,
  teamsActivityId,
  teamsConversationMessageId,
  teamsPressAction,
  teamsSenderIdentity,
} from './decisionHandler.js'
import {
  type TeamsNaming,
  teamsCleanText,
  teamsNaming,
  teamsTextWithoutMentions,
} from './teamsNaming.js'

const VERIFY_COMMAND_RE = /^\/?verify\s+\d{6}$/i
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** What control-api is asked about one channel message: its thread, whom it names, and who sent it. */
export type TeamsThreadQuestion = {
  channelId: string
  /** The id of the thread's first message; a top-level post is the root of its own thread. */
  rootId: string
  /** The Microsoft 365 group id of the team; null when the activity carries no GUID there. */
  teamGroupId: string | null
  /** The message carries the bot's own mention. */
  namesThisBot: boolean
  namesAnotherBot: boolean
  /** An own mention with anything but a command or a typed action, or with nothing else. */
  opensThread: boolean
  /** Its `providerChannelId` can differ from `channelId`, which never has a `;messageid=`. */
  sender: TeamsSenderIdentity
}

/** An activity the reader may act on. */
type TeamsActivityOrigin = {
  /** The Microsoft 365 group id of the team; null when the activity carries no GUID there. */
  teamGroupId: string | null
}

export type TeamsMessagePlan = TeamsActivityOrigin & {
  kind: 'message'
  sender: TeamsSenderIdentity
  naming: TeamsNaming
  /** The text without the bot's own mention; other people's names stay. */
  text: string
  textWithoutMentions: string
  thread: TeamsThreadQuestion | null
}

/**
 * What the reader does with an authenticated activity, before any thread state is known:
 *
 * - `ignored`: neither a message nor an `invoke` (an edit, a membership change, …);
 * - `invalid`: a message or an `invoke` without a usable sender, conversation or activity;
 * - `button`: a pressed button, or any `invoke`; whom it names does not matter;
 * - `unaddressed_command`: a text approval command in a shared conversation that does not
 *   name the bot. It is handed off without asking for the thread state: channel-reader
 *   answers it with a notice and decides nothing;
 * - `message`: everything else. `teamsMessageIsForBot` decides it, with the thread state
 *   when `thread` is not null.
 */
export type TeamsActivityPlan =
  | { kind: 'ignored' }
  | { kind: 'invalid' }
  | (TeamsActivityOrigin & { kind: 'button' | 'unaddressed_command' })
  | TeamsMessagePlan

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function teamsTeamGroupId(payload: unknown): string | null {
  const channelData = asRecord(asRecord(payload).channelData)
  const teamGroupId = asString(asRecord(channelData.team).aadGroupId)
  return GUID_RE.test(teamGroupId) ? teamGroupId : null
}

/**
 * The question for a channel message with the bot's own mention or inside a thread; null
 * for every other message, whose thread state decides nothing.
 */
function teamsThreadQuestion(
  payload: unknown,
  naming: TeamsNaming,
  texts: string[],
  sender: TeamsSenderIdentity,
  teamGroupId: string | null
): TeamsThreadQuestion | null {
  if (naming.kind !== 'channel') return null
  const activityId = teamsActivityId(payload)
  const rootId = teamsConversationMessageId(payload) || activityId
  if (!naming.ownMention && rootId === activityId) return null
  const body = asRecord(payload)
  const channelData = asRecord(body.channelData)
  const conversationId = asString(asRecord(body.conversation).id)
  const isCommandOrAction = texts.some(
    text => isApprovalTextCommand(text) || isTeamsActionText(text) || VERIFY_COMMAND_RE.test(text)
  )
  return {
    channelId: asString(asRecord(channelData.channel).id) || conversationId.replace(/;.*$/, ''),
    rootId,
    teamGroupId,
    namesThisBot: naming.ownMention,
    namesAnotherBot: naming.namesAnotherBot,
    opensThread: naming.ownMention && !isCommandOrAction,
    sender,
  }
}

export function planTeamsActivity(payload: unknown): TeamsActivityPlan {
  const type = asString(asRecord(payload).type)
  if (type !== 'message' && type !== 'invoke') return { kind: 'ignored' }
  const sender = teamsSenderIdentity(payload)
  if (!sender) return { kind: 'invalid' }
  const teamGroupId = teamsTeamGroupId(payload)
  if (type === 'invoke' || teamsPressAction(payload)) return { kind: 'button', teamGroupId }
  const naming = teamsNaming(payload)
  const text = teamsCleanText(payload)
  if (naming.kind !== 'personal' && !naming.named && isApprovalTextCommand(text)) {
    return { kind: 'unaddressed_command', teamGroupId }
  }
  const textWithoutMentions = teamsTextWithoutMentions(payload)
  return {
    kind: 'message',
    teamGroupId,
    sender,
    naming,
    text,
    textWithoutMentions,
    thread: teamsThreadQuestion(payload, naming, [text, textWithoutMentions], sender, teamGroupId),
  }
}

/**
 * True when a message is acted on although control-api did not answer its question: it
 * names this bot and no other one, so its own text decides. Any other message needs the
 * answer.
 */
export function teamsQuestionIsOptional(question: TeamsThreadQuestion): boolean {
  return question.namesThisBot && !question.namesAnotherBot
}

/**
 * Whether the reader acts on a message. `threadState` is control-api's answer to
 * `plan.thread`, or null when there was no question or no answer.
 *
 * A `verify` command is read only in a personal chat or behind the bot's own mention. One
 * that is a command only once every mention is removed was meant for somebody else: it is
 * ignored, so its code never reaches the agent. Any other message is acted on in a
 * personal chat, when it names the bot, and inside a thread the bot follows alone.
 */
export function teamsMessageIsForBot(
  plan: TeamsMessagePlan,
  threadState: ThreadState | null
): boolean {
  const { naming } = plan
  const personal = naming.kind === 'personal'
  if (VERIFY_COMMAND_RE.test(plan.text)) return personal || naming.ownMention
  if (VERIFY_COMMAND_RE.test(plan.textWithoutMentions)) return false
  return personal || naming.named || threadState === 'sole'
}
