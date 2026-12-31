// Who a Teams activity names, and the text a person wrote in it. Both are read from the
// activity's entities: an `<at>` tag in the text says a name, never whose it is.

export type TeamsConversationKind = 'personal' | 'group' | 'channel'

export interface TeamsNaming {
  /** `group` is every conversation that is neither personal nor a channel, a missing type included. */
  kind: TeamsConversationKind
  /** A mention of the bot that received the activity. */
  ownMention: boolean
  /** A mention of a bot other than the one that received the activity. */
  namesAnotherBot: boolean
  /** In a group, a quote of a message the receiving bot wrote. Always false elsewhere. */
  quotesThisBot: boolean
  /** The activity is addressed to the receiving bot: `ownMention` or `quotesThisBot`. */
  named: boolean
}

/** A message that the activity quotes. */
export type TeamsQuote = {
  /** As Teams sent it, not checked; '' when the entity carries none. */
  messageId: string
  author: 'this_bot' | 'sender' | 'other'
  /** Never set for `other`: whether that author may be shown is not known here. */
  name?: string
  /** Never set for `other`; absent too when Teams sent none or it does not fit the limit. */
  text?: string
}

type TeamsMention = {
  /** The literal tag the text carries for this mention, for example `<at>Ana</at>`. */
  tag: string
  name: string
  own: boolean
}

type MentionReplacement = {
  mention: (mention: TeamsMention) => string
  /** For an `<at>` tag that no mention entity stands for. */
  tagWithoutEntity: (name: string) => string
}

/** Microsoft gives a bot the id `28:<app id>`; a person's id starts with `29:`. */
const TEAMS_BOT_ID_PREFIX = '28:'
/**
 * Most bytes the quoted texts of one activity take, each as a JSON string. channel-reader
 * refuses a hand-off over 256 KiB, and the message itself would be lost with it.
 */
const QUOTED_TEXTS_MAX_BYTES = 64 * 1024
const QUOTED_MESSAGE_RE = /<quoted\b[^<>]*\/>/gi
const AT_TAG_RE = /<at>([^<]*)<\/at>/gi

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function teamsEntities(
  payload: unknown,
  type: 'mention' | 'quotedReply'
): Record<string, unknown>[] {
  const entities = asRecord(payload).entities
  return Array.isArray(entities)
    ? entities.map(asRecord).filter(entity => asString(entity.type) === type)
    : []
}

function teamsRecipientId(payload: unknown): string {
  return asString(asRecord(asRecord(payload).recipient).id)
}

function teamsConversationKind(payload: unknown): TeamsConversationKind {
  const type = asString(asRecord(asRecord(payload).conversation).conversationType)
  return type === 'personal' || type === 'channel' ? type : 'group'
}

/** Without a `recipient.id` no id is the receiving bot's, an empty one included. */
function isRecipient(id: string, recipientId: string): boolean {
  return recipientId !== '' && id === recipientId
}

export function teamsNaming(payload: unknown): TeamsNaming {
  const recipientId = teamsRecipientId(payload)
  const kind = teamsConversationKind(payload)
  const mentionedIds = teamsEntities(payload, 'mention').map(entity =>
    asString(asRecord(entity.mentioned).id)
  )
  const ownMention = mentionedIds.some(id => isRecipient(id, recipientId))
  const namesAnotherBot = mentionedIds.some(
    id => id.startsWith(TEAMS_BOT_ID_PREFIX) && !isRecipient(id, recipientId)
  )
  const quotesThisBot =
    kind === 'group' &&
    teamsEntities(payload, 'quotedReply').some(entity =>
      isRecipient(asString(asRecord(entity.quotedReply).senderId), recipientId)
    )
  return { kind, ownMention, namesAnotherBot, quotesThisBot, named: ownMention || quotesThisBot }
}

/**
 * The messages the activity quotes, one per message id, in the order of its entities; the
 * first entity of an id counts. An entity without an id cannot be compared with another,
 * so each stays an entry of its own and channel-reader counts it as a quote not shown.
 */
export function teamsQuotes(payload: unknown): TeamsQuote[] {
  const recipientId = teamsRecipientId(payload)
  const fromId = asString(asRecord(asRecord(payload).from).id)
  const seen = new Set<string>()
  const quotes: TeamsQuote[] = []
  let textBytes = 0
  for (const entity of teamsEntities(payload, 'quotedReply')) {
    const { messageId, senderId, senderName, preview } = asRecord(entity.quotedReply)
    if (typeof messageId !== 'string' || messageId === '') {
      quotes.push({ messageId: '', author: 'other' })
      continue
    }
    if (seen.has(messageId)) continue
    seen.add(messageId)
    const authorId = asString(senderId)
    const ownQuote = isRecipient(authorId, recipientId)
    if (!ownQuote && (fromId === '' || authorId !== fromId)) {
      quotes.push({ messageId, author: 'other' })
      continue
    }
    const quote: TeamsQuote = { messageId, author: ownQuote ? 'this_bot' : 'sender' }
    const name = asString(senderName)
    if (name) quote.name = name
    if (typeof preview === 'string' && preview.trim()) {
      const bytes = Buffer.byteLength(JSON.stringify(preview), 'utf8')
      if (textBytes + bytes <= QUOTED_TEXTS_MAX_BYTES) {
        textBytes += bytes
        quote.text = preview
      }
    }
    quotes.push(quote)
  }
  return quotes
}

function teamsMentions(payload: unknown): TeamsMention[] {
  const recipientId = teamsRecipientId(payload)
  return teamsEntities(payload, 'mention').map(entity => {
    const mentioned = asRecord(entity.mentioned)
    const tag = asString(entity.text)
    return {
      tag,
      // The tag spells the same display name, so it names a mention sent without one.
      name: asString(mentioned.name) || tag.replace(/<\/?at>/gi, ''),
      own: isRecipient(asString(mentioned.id), recipientId),
    }
  })
}

/** A character that `tags` does not contain. */
function characterOutside(tags: string): string {
  const used = new Set(tags.split(''))
  for (let code = 0; code <= 0xffff; code += 1) {
    const character = String.fromCharCode(code)
    if (!used.has(character)) return character
  }
  throw new Error('teams_mention_tags_use_every_character')
}

/** A display name as the text of a tag spells it, whether or not its `&` is escaped. */
function comparableName(name: string): string {
  return name.replace(/&amp;/gi, '&').trim()
}

/**
 * The text with its quotes dropped and each mention replaced. A mention entity stands for
 * one occurrence of its tag, so a person who shares the bot's display name is told apart
 * from it by the order of the entities: each takes the next free occurrence after the
 * previous one, or the first free one when none follows. An own mention whose tag the text
 * does not contain stands for one leftover tag with the bot's name. The replacements go in
 * at the end, so a display name is never read as a tag.
 */
function rewriteTeamsText(payload: unknown, replacement: MentionReplacement): string {
  const rawText = asRecord(payload).text
  const text = (typeof rawText === 'string' ? rawText : '').replace(QUOTED_MESSAGE_RE, ' ')

  const taken: Array<{ start: number; end: number; content: string }> = []
  const mentions = teamsMentions(payload)
  // No tag contains it, so a blanked occurrence is never found again.
  const blank = characterOutside(mentions.map(mention => mention.tag).join(''))
  const unplacedOwn = new Map<string, TeamsMention[]>()
  let free = text
  let cursor = 0
  for (const mention of mentions) {
    let start = mention.tag ? free.indexOf(mention.tag, cursor) : -1
    if (start === -1 && mention.tag) start = free.indexOf(mention.tag)
    if (start === -1) {
      if (mention.own && mention.name) {
        const name = comparableName(mention.name)
        const sameName = unplacedOwn.get(name)
        if (sameName) sameName.push(mention)
        else unplacedOwn.set(name, [mention])
      }
      continue
    }
    cursor = start + mention.tag.length
    free = free.slice(0, start) + blank.repeat(mention.tag.length) + free.slice(cursor)
    taken.push({ start, end: cursor, content: replacement.mention(mention) })
  }
  taken.sort((a, b) => a.start - b.start)

  const leftoverTag = (name: string): string => {
    const mention = unplacedOwn.get(comparableName(name))?.pop()
    return mention ? replacement.mention(mention) : replacement.tagWithoutEntity(name)
  }
  const untaken = (start: number, end?: number): string =>
    text.slice(start, end).replace(AT_TAG_RE, (_tag, name: string) => leftoverTag(name))
  let result = ''
  let position = 0
  for (const range of taken) {
    result += untaken(position, range.start) + range.content
    position = range.end
  }
  result += untaken(position)
  return result
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Own mention removed, other names kept as `@Name`, quotes dropped, whitespace collapsed. */
export function teamsCleanText(payload: unknown): string {
  return rewriteTeamsText(payload, {
    mention: mention => (mention.own ? ' ' : `@${mention.name}`),
    tagWithoutEntity: name => `@${name}`,
  })
}

/**
 * The same text with every mention removed, whoever it names. For a message it only serves
 * to recognise a command hidden behind somebody else's mention.
 */
export function teamsTextWithoutMentions(payload: unknown): string {
  return rewriteTeamsText(payload, { mention: () => ' ', tagWithoutEntity: () => ' ' })
}
