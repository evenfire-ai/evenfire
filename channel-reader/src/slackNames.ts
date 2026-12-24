/**
 * Readable names for Slack ids: the name taken from a Slack user object, the
 * label each id gets inside one delivery, the replacement of Slack's mention
 * tokens in a text, and what each replaced mention is. A delivery is one Slack
 * message on its way to mcp-host.
 *
 * This module does no I/O of its own: the lookup is passed in by the caller
 * (`SlackAdapter.lookUpNames`).
 */

/** Longest name or label, in code points. */
export const SLACK_NAME_MAX_CODE_POINTS = 80

/** The label of a person or app whose name is not known. */
export const SLACK_UNNAMED_LABEL = 'unnamed account'

/** Most UTF-16 code units a text may grow to when its mentions are replaced. */
export const SLACK_READABLE_TEXT_MAX_CHARS = 256_000
const CUT_MARK = ' [cut]'

/**
 * Slackbot's user id. Slack answers `users.info` for it with the workspace's
 * team and `is_bot: false`, so a lookup would make it a `workspace_member`. It
 * is never looked up: its name, and that it is a bot, are known without a call.
 * A context read excludes and counts its messages, except a post with `bot_id`
 * when `readableExternalBots` lists the id: that one is read as `external_bot`.
 */
export const SLACK_SLACKBOT_USER_ID = 'USLACKBOT'
const SLACKBOT_NAME = 'Slackbot'

/**
 * Most `users.info` calls one delivery makes, account checks and names
 * together. Slack limits `users.info` (Tier 4, "100+ per minute") per method,
 * workspace and app, so the limit is shared with control-api's own `users.info`
 * callers; at 50 one delivery, or two at once, stays inside it. Cached answers
 * do not count.
 */
export const SLACK_USER_LOOKUP_MAX_PER_DELIVERY = 50

/**
 * The `users.info` calls one delivery may still make. `stopped` is set by a
 * call that failed or that Slack did not answer: no new call starts after it.
 */
export interface SlackUserLookupBudget {
  remaining: number
  stopped: boolean
}

export function newSlackUserLookupBudget(): SlackUserLookupBudget {
  return { remaining: SLACK_USER_LOOKUP_MAX_PER_DELIVERY, stopped: false }
}

/** What Slack says about one channel: `name` is normalized, or null when it has none. */
export interface SlackChannelNameFact {
  name: string | null
  isPrivate: boolean
  /** A group direct message. Slack names it after the accounts in it, so that name is not where the message was sent. */
  isGroupDirect: boolean
}

/**
 * The conversation a message was sent in, for the agent. mcp-host refuses a kind
 * it does not know, so a release that adds one deploys mcp-host first.
 */
export type SlackConversation =
  | { kind: 'direct' }
  | { kind: 'group_direct' }
  | { kind: 'channel'; name: string }

/**
 * Slack gives a 1:1 direct message a conversation id that starts with `D`; the
 * approval reader tells DMs apart the same way (`slackCanUseEvent` in
 * `workflow-approval-request-reader/src/server.ts`).
 */
export function isSlackDirectMessageChannel(channelId: string): boolean {
  return channelId.startsWith('D')
}

/** What Slack says an account is. */
export type SlackUserKind = 'person' | 'bot'

export type SlackMentionKind = SlackUserKind | 'self' | 'channel' | 'user_group' | 'unknown'

/**
 * One replaced mention. `text` is exactly what its token is shown as: a name
 * with its `@` or `#`, or the text for a channel or group without a name, such
 * as `a private channel`. `self` is the account the adapter posts as; `unknown` is an
 * account Slack did not say the kind of, which is never called a person.
 * mcp-host refuses a kind it does not know, so a release that adds one deploys
 * mcp-host first.
 */
export interface SlackMention {
  kind: SlackMentionKind
  text: string
}

/** Most entries of one list of mentions; mcp-host refuses a longer one. */
export const SLACK_MENTIONS_MAX = 50

/** What a lookup learned, by id. An id with no key is not known. */
export interface SlackNameFacts {
  users: ReadonlyMap<string, string | null>
  /** An id with no key is of unknown kind, also when `users` has its name. */
  userKinds: ReadonlyMap<string, SlackUserKind>
  channels: ReadonlyMap<string, SlackChannelNameFact>
  /** The user id of the account that made the lookup, or null when it is not known. */
  selfUserId: string | null
}

export interface SlackNameRequest {
  userIds: readonly string[]
  channelIds: readonly string[]
}

/** Does not reject for an id it got no answer about: that id has no key. */
export type SlackNameLookup = (
  request: SlackNameRequest,
  budget: SlackUserLookupBudget
) => Promise<SlackNameFacts>

const LINE_BREAKS_AND_TABS = /[\t\n\v\f\r\u0085\u2028\u2029]/g
// Control, format, surrogate, line and paragraph separator and invisible
// characters, and the brackets of Slack's mention tokens and of tags.
const REMOVED_FROM_NAMES = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}<>]/gu

function firstCodePoints(text: string, count: number): string {
  // No code point is longer than two units, so the slice bounds the split.
  return [...text.slice(0, count * 2)].slice(0, count).join('')
}

/**
 * A name as it may be shown: one line, no invisible character, no `<` or `>`
 * (so it can form neither a mention token nor a closing tag), at most
 * SLACK_NAME_MAX_CODE_POINTS code points. Null when nothing is left.
 */
export function normalizeSlackName(raw: string): string | null {
  const name = raw
    .replace(LINE_BREAKS_AND_TABS, ' ')
    .replace(REMOVED_FROM_NAMES, '')
    .replace(/\s+/g, ' ')
    .trim()
    .normalize('NFC')
  return firstCodePoints(name, SLACK_NAME_MAX_CODE_POINTS) || null
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * The name of a `users.info` `user` object: its display name, else its real
 * name, or null. The top-level `name` is a handle Slack asks apps not to use.
 */
export function slackPersonName(user: unknown): string | null {
  const record = recordOf(user)
  const profile = recordOf(record?.profile)
  for (const raw of [profile?.display_name, profile?.real_name, record?.real_name]) {
    const name = typeof raw === 'string' ? normalizeSlackName(raw) : null
    if (name) return name
  }
  return null
}

/**
 * What a `users.info` `user` object says the account is, or null when its
 * `is_bot` is not a boolean. An absent flag is null here, while the account
 * check of a context read takes it as "not a bot".
 */
export function slackUserKind(user: unknown): SlackUserKind | null {
  const isBot = recordOf(user)?.is_bot
  if (typeof isBot !== 'boolean') return null
  return isBot ? 'bot' : 'person'
}

/**
 * Slack's mention tokens: a person or app `<@U…>`, a channel `<#C…>`, a user
 * group `<!subteam^S…>` and the mentions of everyone in a channel, `<!here>`,
 * `<!channel>` and `<!everyone>`, each with an optional `|label`. An id has at
 * most 30 characters and a label holds neither `<` nor `>`, so an unclosed
 * opening ends at the next `<` and a scan is linear in the length of the text.
 */
const MENTION_TOKEN =
  /<(?:@([UW][A-Z0-9]{1,29})|#([CDG][A-Z0-9]{1,29})|!(here|channel|everyone)|!subteam\^S[A-Z0-9]{1,29})(?:\|([^<>]*))?>/g

/** The label of a channel token as it is shown, or null when it has none to show. */
function channelTokenLabel(tokenLabel: string | undefined): string | null {
  return tokenLabel ? normalizeSlackName(tokenLabel) : null
}

/**
 * The distinct people the texts mention, and the channels they mention at least
 * once without a label to show, in the order they appear.
 */
export function slackMentionedIds(texts: Iterable<string>): {
  userIds: string[]
  channelIds: string[]
} {
  const userIds = new Set<string>()
  const channelIds = new Set<string>()
  for (const text of texts) {
    for (const [, userId, channelId, , tokenLabel] of text.matchAll(MENTION_TOKEN)) {
      if (userId) userIds.add(userId)
      if (channelId && !channelTokenLabel(tokenLabel)) channelIds.add(channelId)
    }
  }
  return { userIds: [...userIds], channelIds: [...channelIds] }
}

/** Cut a text that grew over the limit, never inside a surrogate pair. */
function cutToLimit(text: string): string {
  let end = SLACK_READABLE_TEXT_MAX_CHARS - CUT_MARK.length
  const lastKept = text.charCodeAt(end - 1)
  if (lastKept >= 0xd800 && lastKept <= 0xdbff) end -= 1
  return text.slice(0, end) + CUT_MARK
}

/** The labels of one delivery: each id has one, and no two ids share one. */
export class SlackDeliveryNames {
  private readonly labels = new Map<string, string>()
  private readonly taken = new Set<string>()
  /** The last number given per name. Labels are never freed, so the next search starts there. */
  private readonly lastNumber = new Map<string, number>()

  /**
   * `userIds` get their labels in the order given. `conversationId` is where the
   * message was sent: the name Slack gives for a private channel is shown only
   * there. A label inside the mention token is shown anywhere: Slack put it there.
   */
  constructor(
    userIds: Iterable<string>,
    private readonly facts: SlackNameFacts,
    private readonly conversationId: string
  ) {
    for (const userId of userIds) this.labelOf(userId)
  }

  /**
   * The label of a person or app: its name, or the unnamed label, with ` (2)`,
   * ` (3)`, … when an earlier id of this delivery has it.
   */
  labelOf(userId: string): string {
    const known = this.labels.get(userId)
    if (known !== undefined) return known
    const name =
      (userId === SLACK_SLACKBOT_USER_ID ? SLACKBOT_NAME : this.facts.users.get(userId)) ??
      SLACK_UNNAMED_LABEL
    let number = this.lastNumber.get(name) ?? 0
    let label: string
    do {
      number += 1
      const suffix = number === 1 ? '' : ` (${number})`
      label = firstCodePoints(name, SLACK_NAME_MAX_CODE_POINTS - suffix.length) + suffix
    } while (this.taken.has(label))
    this.lastNumber.set(name, number)
    this.taken.add(label)
    this.labels.set(userId, label)
    return label
  }

  private channelText(channelId: string, tokenLabel: string | undefined): string {
    const label = channelTokenLabel(tokenLabel)
    if (label) return `#${label}`
    const fact = this.facts.channels.get(channelId)
    if (!fact) return 'a channel'
    if (fact.name && (channelId === this.conversationId || !fact.isPrivate)) return `#${fact.name}`
    return fact.isPrivate ? 'a private channel' : 'a channel'
  }

  /**
   * Where the message was sent, or null when Slack did not say it or gave a
   * channel without a name: nothing is guessed.
   */
  conversation(): SlackConversation | null {
    if (isSlackDirectMessageChannel(this.conversationId)) return { kind: 'direct' }
    const fact = this.facts.channels.get(this.conversationId)
    if (fact?.isGroupDirect) return { kind: 'group_direct' }
    return fact?.name ? { kind: 'channel', name: fact.name } : null
  }

  private kindOf(userId: string): SlackMentionKind {
    if (userId === this.facts.selfUserId) return 'self'
    if (userId === SLACK_SLACKBOT_USER_ID) return 'bot'
    return this.facts.userKinds.get(userId) ?? 'unknown'
  }

  /**
   * What one mention token is shown as, and its kind. The token says that it is
   * a channel or a user group, so one without a name has its kind too.
   */
  private shown(
    userId: string | undefined,
    channelId: string | undefined,
    tokenLabel: string | undefined
  ): SlackMention {
    if (userId) return { text: `@${this.labelOf(userId)}`, kind: this.kindOf(userId) }
    if (channelId) return { text: this.channelText(channelId, tokenLabel), kind: 'channel' }
    const group = tokenLabel ? normalizeSlackName(tokenLabel.replace(/^@/, '')) : null
    return { text: group ? `@${group}` : 'a group', kind: 'user_group' }
  }

  /**
   * `text` with every mention token replaced, in one pass: the text a token is
   * replaced with is not scanned again. `<!here>`, `<!channel>` and
   * `<!everyone>` are shown as people see them, whatever their label is.
   * Everything else stays as Slack sent it.
   * A result longer than the original and than SLACK_READABLE_TEXT_MAX_CHARS is
   * cut to at most that length and ends with ` [cut]`.
   */
  replaceMentions(text: string): string {
    const readable = text.replace(
      MENTION_TOKEN,
      (
        _token: string,
        userId: string | undefined,
        channelId: string | undefined,
        everyone: string | undefined,
        tokenLabel: string | undefined
      ) => (everyone ? `@${everyone}` : this.shown(userId, channelId, tokenLabel).text)
    )
    return readable.length > text.length && readable.length > SLACK_READABLE_TEXT_MAX_CHARS
      ? cutToLimit(readable)
      : readable
  }

  /**
   * What each mention of `texts` is, given the texts as Slack sent them: the
   * mentions `replaceMentions` replaces, each kind and text once, in the order
   * they appear, the first SLACK_MENTIONS_MAX. `@here`, `@channel` and
   * `@everyone` name no account and are not listed.
   */
  mentionsIn(texts: Iterable<string>): SlackMention[] {
    const found = new Map<string, SlackMention>()
    for (const original of texts) {
      for (const [, userId, channelId, everyone, tokenLabel] of original.matchAll(MENTION_TOKEN)) {
        if (everyone) continue
        const { text, kind } = this.shown(userId, channelId, tokenLabel)
        const key = `${kind} ${text}`
        if (!found.has(key) && found.size < SLACK_MENTIONS_MAX) {
          found.set(key, { kind, text })
        }
      }
    }
    return [...found.values()]
  }
}

export interface SlackDeliveryNamesInput {
  /** The sender of the delivery. */
  senderId: string
  /** The authors of the included messages, in the order they get their labels and are asked for. */
  authorIds: readonly string[]
  /** The delivery's own text, then the texts of the included messages in that order. */
  texts: readonly string[]
  /** The conversation the message was sent in. */
  conversationId: string
}

/**
 * Look up the names one delivery shows and label its ids. Names are asked for
 * the sender first, then the people the delivery's own text mentions, then the
 * authors, then the people only the other texts mention: when the calls run
 * out, the people the sender asks about are the last to stay without a name.
 * Labels are given to the authors before the mentions, so the order of the
 * calls does not decide who is numbered ` (2)`. The conversation of the
 * message, unless it is a 1:1 DM, is asked for before the channels the texts
 * mention.
 */
export async function nameSlackDelivery(
  input: SlackDeliveryNamesInput,
  lookUpNames: SlackNameLookup,
  budget: SlackUserLookupBudget
): Promise<SlackDeliveryNames> {
  const mentioned = slackMentionedIds(input.texts)
  const labelled = [...new Set([input.senderId, ...input.authorIds, ...mentioned.userIds])]
  const ownMentions = slackMentionedIds(input.texts.slice(0, 1)).userIds
  const asked = new Set([input.senderId, ...ownMentions, ...labelled])
  const facts = await lookUpNames(
    {
      userIds: [...asked].filter(id => id !== SLACK_SLACKBOT_USER_ID),
      channelIds: isSlackDirectMessageChannel(input.conversationId)
        ? mentioned.channelIds
        : [input.conversationId, ...mentioned.channelIds],
    },
    budget
  )
  return new SlackDeliveryNames(labelled, facts, input.conversationId)
}
