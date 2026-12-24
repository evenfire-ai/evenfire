/**
 * Teams context read: the body that one question takes to mcp-host with the
 * conversation it was sent in.
 *
 * This module does no I/O of its own. The entries of the conversation and the
 * member checks come from the adapter (`TeamsConversationReader`), and who is
 * linked or an Evenfire app from mcp-host (`TeamsContextSenders`).
 *
 * Only the text of an included author (a linked member, a full member of the
 * organization, this bot, another Evenfire bot) enters the body. Every other
 * message is counted in `omittedOutside` and its text dropped here, so it never
 * reaches the Host. The same holds for the text that a message quotes.
 */
import {
  CONTEXT_UNNAMED_LABEL,
  UniqueLabels,
  distinctMentions,
  includeMessages,
  keepNewestWithinTextLimit,
  normalizeContextName,
  senderAskOrder,
} from './contextShared'
import {
  TEAMS_CONTEXT_KIND,
  TEAMS_CONTEXT_MAX_QUOTED,
  TEAMS_CONTEXT_MAX_SENDER_IDS,
  type TeamsChannelContextMessageV1,
  type TeamsChannelContextQuoteV1,
  type TeamsChannelContextV1,
  type TeamsContextAuthor,
  TeamsContextReadError,
  type TeamsContextReadFailureReason,
  type TeamsContextSenders,
  type TeamsContextSendersRequest,
  type TeamsConversationEntries,
  type TeamsConversationReader,
  type TeamsGraphMessage,
  type TeamsMention,
  type TeamsMentionKind,
  type TeamsQuestionQuote,
  type TeamsReadTarget,
} from './teamsContextTypes'
import { teamsHtmlToText } from './teamsMessageText'
import type { ProviderTargetIdentity } from './types'

/** Most time one sender check gets; less when the read has less left. */
const SENDER_CHECK_MAX_MS = 15_000

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function asGuid(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const id = value.toLowerCase()
  return GUID.test(id) ? id : null
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

const nameOf = (value: unknown): string | null =>
  typeof value === 'string' ? normalizeContextName(value) : null

/** A person or an app. `key` tells a person from an app that has the same id. */
interface Sender {
  key: string
  id: string
  name: string | null
}

const USER_KEY = 'user:'
const APPLICATION_KEY = 'application:'

function senderFrom(prefix: string, identity: Record<string, unknown>): Sender | null {
  const id = asGuid(identity.id)
  return id === null ? null : { key: prefix + id, id, name: nameOf(identity.displayName) }
}

/** The author in a Graph identity set, or null when it names nobody with a GUID. */
function senderOf(identitySet: unknown): Sender | null {
  const set = recordOf(identitySet)
  const user = recordOf(set?.user)
  if (user) return senderFrom(USER_KEY, user)
  const application = recordOf(set?.application)
  return application ? senderFrom(APPLICATION_KEY, application) : null
}

/** What a message says about the message it quotes. */
interface QuoteReference {
  messageId: string
  sender: Sender | null
  preview: string
}

/** Null for a reference that cannot be read: its quote is not shown. */
function quoteReference(content: unknown): QuoteReference | null {
  if (typeof content !== 'string') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    // The reference comes from whoever wrote the message; the text says that its quote is not shown.
    return null
  }
  const record = recordOf(parsed)
  if (typeof record?.messageId !== 'string' || typeof record.messagePreview !== 'string') {
    return null
  }
  return {
    messageId: record.messageId,
    sender: senderOf(record.messageSender),
    preview: record.messagePreview,
  }
}

/** The quotes of a message, by the attachment id that its body refers to. */
function quoteReferences(entry: TeamsGraphMessage): Map<string, QuoteReference | null> {
  const references = new Map<string, QuoteReference | null>()
  for (const item of listOf(entry.attachments)) {
    const attachment = recordOf(item)
    if (attachment?.contentType !== 'messageReference' || typeof attachment.id !== 'string') {
      continue
    }
    references.set(attachment.id, quoteReference(attachment.content))
  }
  return references
}

/** An entry that people see as a message, with what the read needs before it knows who is included. */
interface WindowMessage {
  entry: TeamsGraphMessage
  sender: Sender | null
  references: ReadonlyMap<string, QuoteReference | null>
}

interface TeamsWindow {
  root: WindowMessage | null
  oldestFirst: WindowMessage[]
  omittedEarlier: number
  /** The quotes of the question's own entry; none when Graph did not list it. */
  questionReferences: (QuoteReference | null)[]
  /** The author of that entry, or null. */
  questionSender: Sender | null
}

const isKept = (entry: TeamsGraphMessage): boolean =>
  entry.messageType === 'message' &&
  (entry.deletedDateTime === null || entry.deletedDateTime === undefined)

const windowMessage = (entry: TeamsGraphMessage): WindowMessage => ({
  entry,
  sender: senderOf(entry.from),
  references: quoteReferences(entry),
})

function createdAt(entry: TeamsGraphMessage): number {
  const time =
    typeof entry.createdDateTime === 'string' ? Date.parse(entry.createdDateTime) : Number.NaN
  if (Number.isNaN(time)) {
    throw new TeamsContextReadError(
      'teams_unavailable',
      'a message has no valid creation time',
      'created_time_invalid'
    )
  }
  return time
}

/** Ids are digits of any length, so a number could round two of them to one. */
function compareIds(a: string, b: string): number {
  if (a.length !== b.length) return a.length - b.length
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * The thread's first post, outside N, and the newest N of the other entries by
 * creation time, the question removed. System and deleted entries use a place
 * in N and are never shown or counted.
 */
function teamsWindow(
  read: TeamsConversationEntries,
  questionId: string,
  maxMessages: number
): TeamsWindow {
  const entries = new Map<string, TeamsGraphMessage>()
  for (const entry of read.entries) {
    // A message written between two page requests moves the others, so one can come twice.
    if (!entries.has(entry.id)) entries.set(entry.id, entry)
  }
  const question = entries.get(questionId)
  entries.delete(questionId)
  if (read.root) entries.delete(read.root.id)

  const newestFirst = [...entries.values()]
    .map(entry => ({ entry, time: createdAt(entry) }))
    .sort((a, b) => b.time - a.time || compareIds(b.entry.id, a.entry.id))
    .map(({ entry }) => entry)
  return {
    root: read.root && isKept(read.root) ? windowMessage(read.root) : null,
    oldestFirst: newestFirst.slice(0, maxMessages).filter(isKept).reverse().map(windowMessage),
    omittedEarlier: newestFirst.slice(maxMessages).filter(isKept).length + (read.hasMore ? 1 : 0),
    questionReferences: question ? [...quoteReferences(question).values()] : [],
    questionSender: question ? senderOf(question.from) : null,
  }
}

function idSet(value: unknown): ReadonlySet<string> | null {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
    ? new Set(value as string[])
    : null
}

/**
 * Check the answer of the sender check: every field with its type, and every id
 * one of those sent in its list. Anything else refuses the read.
 */
export function parseTeamsContextSendersAnswer(
  answer: unknown,
  request: TeamsContextSendersRequest
): { members: ReadonlySet<string>; thisBot: string | null; evenfireBots: ReadonlySet<string> } {
  const record = recordOf(answer)
  const members = idSet(record?.members)
  const evenfireBots = idSet(record?.evenfireBots)
  const thisBot = record?.thisBot
  if (!members || !evenfireBots || !(thisBot === null || typeof thisBot === 'string')) {
    throw new TeamsContextReadError(
      'sender_check_unavailable',
      'the sender check answer has an invalid shape',
      'answer_shape_invalid'
    )
  }
  const users = new Set(request.userIds)
  const applications = new Set(request.applicationIds)
  if (
    ![...members].every(id => users.has(id)) ||
    ![...evenfireBots, ...(thisBot === null ? [] : [thisBot])].every(id => applications.has(id))
  ) {
    throw new TeamsContextReadError(
      'sender_check_unavailable',
      'the sender check answer holds an id that was not sent',
      'answer_id_not_sent'
    )
  }
  return { members, thisBot, evenfireBots }
}

type IncludedAuthor = Exclude<TeamsContextAuthor, 'evenfire_notice'>

/** The included people and apps, by `Sender.key`. */
type IncludedAuthors = ReadonlyMap<string, IncludedAuthor>

/**
 * One sender check for the candidates, then the member checks of the people it
 * did not name, both in the order given. No request without a candidate.
 */
async function classifySenders(
  candidateKeys: readonly string[],
  input: TeamsContextReadInput,
  reader: TeamsConversationReader,
  contextSenders: TeamsContextSenders
): Promise<IncludedAuthors> {
  const included = new Map<string, IncludedAuthor>()
  if (candidateKeys.length === 0) return included
  const idsWith = (prefix: string): string[] =>
    candidateKeys.filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length))
  const request: TeamsContextSendersRequest = {
    providerTarget: input.providerTarget,
    providerWorkspaceId: input.providerWorkspaceId,
    userIds: idsWith(USER_KEY),
    applicationIds: idsWith(APPLICATION_KEY),
  }
  const timeoutMs = Math.min(SENDER_CHECK_MAX_MS, reader.remainingMs())
  if (timeoutMs <= 0) {
    throw new TeamsContextReadError(
      'sender_check_unavailable',
      'the time of the read ended before the sender check',
      'read_time_ended'
    )
  }
  const result = await contextSenders(request, timeoutMs)
  reader.assertConnected()
  if (!result.ok) {
    const { reason, error } = result
    // The log prints the message of this error, not the one of its cause.
    const message = error instanceof Error ? error.message : 'the sender check failed'
    throw new TeamsContextReadError(reason, message, null, { cause: error })
  }
  const answer = parseTeamsContextSendersAnswer(result.answer, request)
  for (const id of answer.members) included.set(USER_KEY + id, 'member')
  for (const id of answer.evenfireBots) included.set(APPLICATION_KEY + id, 'evenfire_bot')
  if (answer.thisBot !== null) included.set(APPLICATION_KEY + answer.thisBot, 'this_bot')

  const unresolved = request.userIds.filter(id => !answer.members.has(id))
  if (unresolved.length > 0) {
    for (const id of await reader.organizationMembers(unresolved)) {
      included.set(USER_KEY + id, 'workspace_member')
    }
  }
  return included
}

/** The labels of one body, from the names Teams shows. */
class TeamsNames {
  private readonly labels = new UniqueLabels()
  private readonly names = new Map<string, string>()

  /** Labels go in the order given; the first name seen for a person or app is the one used. */
  constructor(senders: readonly Sender[]) {
    for (const { key, name } of senders) {
      if (name !== null && !this.names.has(key)) this.names.set(key, name)
    }
    for (const sender of senders) this.labelOf(sender)
  }

  labelOf(sender: Sender): string {
    return this.labels.labelOf(sender.key, this.names.get(sender.key) ?? sender.name)
  }

  /** The label of the person with this Entra object id, or null when no name of theirs was given. */
  labelOfPerson(directoryId: string | null): string | null {
    const id = asGuid(directoryId)
    const name = id === null ? undefined : this.names.get(USER_KEY + id)
    return name === undefined ? null : this.labels.labelOf(USER_KEY + id, name)
  }
}

interface MentionedParty {
  kind: TeamsMentionKind
  /** Set for a person or an app, whose label is the one its own messages have. */
  sender: Sender | null
  name: string | null
}

function mentionedParty(mention: Record<string, unknown>, appId: string): MentionedParty {
  const mentioned = recordOf(mention.mentioned)
  const written = nameOf(mention.mentionText)
  const application = recordOf(mentioned?.application)
  if (application) {
    const sender = senderFrom(APPLICATION_KEY, application)
    const name = nameOf(application.displayName) ?? written
    return {
      kind: sender?.id === appId ? 'self' : 'bot',
      sender: sender && { ...sender, name },
      name,
    }
  }
  const user = recordOf(mentioned?.user)
  if (user) {
    const sender = senderFrom(USER_KEY, user)
    const name = nameOf(user.displayName) ?? written
    return { kind: 'person', sender: sender && { ...sender, name }, name }
  }
  const conversation = recordOf(mentioned?.conversation)
  if (conversation) {
    const type = conversation.conversationIdentityType
    const kind =
      type === 'channel' ? 'channel' : type === 'team' || type === 'chat' ? 'user_group' : 'unknown'
    return { kind, sender: null, name: nameOf(conversation.displayName) ?? written }
  }
  const tag = recordOf(mentioned?.tag)
  if (tag) return { kind: 'user_group', sender: null, name: nameOf(tag.displayName) ?? written }
  return { kind: 'unknown', sender: null, name: written }
}

/** The line with the title of a channel post, or nothing. */
function titleLine(entry: TeamsGraphMessage): string {
  const title = typeof entry.subject === 'string' ? entry.subject.replace(/\s+/g, ' ').trim() : ''
  return title === '' ? '' : `[title: "${title}"]`
}

/** The title and text of an included message, and what each mention in it is. */
function renderMessage(
  message: WindowMessage,
  included: IncludedAuthors,
  names: TeamsNames,
  appId: string
): { text: string; mentions: TeamsMention[] } {
  const { text, mentions } = renderBody(message, included, names, appId)
  return { text: [titleLine(message.entry), text].filter(Boolean).join('\n'), mentions }
}

function renderBody(
  message: WindowMessage,
  included: IncludedAuthors,
  names: TeamsNames,
  appId: string
): { text: string; mentions: TeamsMention[] } {
  const body = recordOf(message.entry.body)
  if (typeof body?.content !== 'string') return { text: '', mentions: [] }
  if (body.contentType === 'text') return { text: body.content, mentions: [] }

  const parties = new Map<string, MentionedParty>()
  for (const item of listOf(message.entry.mentions)) {
    const mention = recordOf(item)
    if (mention) parties.set(String(mention.id), mentionedParty(mention, appId))
  }
  const mentions: TeamsMention[] = []
  // A body can refer to one quote many times: it is shown once, so the text
  // cannot grow to many times the size of the message.
  const quotesLeft = new Map(message.references)
  const text = teamsHtmlToText(body.content, {
    mention(id, written) {
      const party = id === null ? undefined : parties.get(id)
      const name = party?.sender
        ? names.labelOf(party.sender)
        : (party?.name ?? nameOf(written) ?? CONTEXT_UNNAMED_LABEL)
      const mention: TeamsMention = { kind: party?.kind ?? 'unknown', text: `@${name}` }
      mentions.push(mention)
      return mention.text
    },
    attachment(id) {
      if (id === null || !quotesLeft.has(id)) return ''
      const reference = quotesLeft.get(id)
      quotesLeft.delete(id)
      if (!reference?.sender || !included.has(reference.sender.key)) return '[quote not shown]'
      return `[quote of ${names.labelOf(reference.sender)}: "${reference.preview}"]`
    },
  })
  return { text, mentions }
}

const hasCard = (entry: TeamsGraphMessage): boolean =>
  listOf(entry.attachments).some(
    item => recordOf(item)?.contentType === 'application/vnd.microsoft.card.adaptive'
  )

interface IncludedMessage extends WindowMessage {
  sender: Sender
  author: IncludedAuthor
}

function bodyMessage(
  { entry, sender, author }: IncludedMessage,
  text: string,
  names: TeamsNames
): TeamsChannelContextMessageV1 {
  // Read only on an Evenfire app's message, so nobody else can mark its own text as a notice.
  const isNotice = (author === 'this_bot' || author === 'evenfire_bot') && hasCard(entry)
  return {
    ts: entry.id,
    author: isNotice ? 'evenfire_notice' : author,
    authorId: sender.id,
    authorName: names.labelOf(sender),
    text,
  }
}

/** A quote of the question whose text and author are known. */
interface QuestionQuote {
  messageId: string
  sender: Sender
  /** Null for the author of an `other` quote, who is shown only when the read includes them. */
  author: IncludedAuthor | null
  text: string
}

function questionQuote(
  quote: TeamsQuestionQuote,
  appId: string | null,
  senderDirectoryId: string | null,
  references: readonly (QuoteReference | null)[]
): QuestionQuote | null {
  const { messageId } = quote
  if (quote.author === 'other') {
    const reference = references.find(candidate => candidate?.messageId === messageId)
    return reference?.sender
      ? { messageId, sender: reference.sender, author: null, text: reference.preview }
      : null
  }
  const own = quote.author === 'this_bot'
  const id = asGuid(own ? appId : senderDirectoryId)
  if (id === null || quote.text === undefined) return null
  return {
    messageId,
    sender: { key: (own ? APPLICATION_KEY : USER_KEY) + id, id, name: nameOf(quote.name) },
    author: own ? 'this_bot' : 'member',
    text: quote.text,
  }
}

/**
 * The quotes of a question that can be shown, in its order, each message once,
 * and how many of the others there are. Only the first
 * TEAMS_CONTEXT_MAX_QUOTED messages are looked at.
 */
function questionQuotes(
  quotes: readonly TeamsQuestionQuote[],
  appId: string | null,
  senderDirectoryId: string | null,
  references: readonly (QuoteReference | null)[]
): { found: QuestionQuote[]; omitted: number } {
  const seen = new Set<string>()
  const found: QuestionQuote[] = []
  let omitted = 0
  for (const quote of quotes) {
    if (seen.has(quote.messageId)) continue
    const valid = /^\d+$/.test(quote.messageId)
    if (valid) seen.add(quote.messageId)
    const entry =
      valid && seen.size <= TEAMS_CONTEXT_MAX_QUOTED
        ? questionQuote(quote, appId, senderDirectoryId, references)
        : null
    if (entry) found.push(entry)
    else omitted += 1
  }
  return { found, omitted }
}

type ShownQuote = QuestionQuote & { author: IncludedAuthor }

/** The two quote fields of a body, each absent when it has nothing to say. */
function quoteFields(
  shown: readonly ShownQuote[],
  omittedQuotes: number,
  names: TeamsNames
): Pick<TeamsChannelContextV1, 'quoted' | 'omittedQuotes'> {
  const quoted = shown.map(
    ({ messageId, author, sender, text }): TeamsChannelContextQuoteV1 => ({
      ts: messageId,
      author,
      authorId: sender.id,
      authorName: names.labelOf(sender),
      text,
    })
  )
  return {
    ...(quoted.length > 0 ? { quoted } : {}),
    ...(omittedQuotes > 0 ? { omittedQuotes } : {}),
  }
}

/** What goes to mcp-host with a question. */
interface TeamsQuestionContext {
  channelContext: TeamsChannelContextV1
  /** The name of the person who asks, as the context shows it; null when it is not known. */
  senderName: string | null
}

/**
 * The context of a 1:1 question with quotes; null when it has none. Nothing is
 * read there, so a quote of anybody but this bot and the person who asks is
 * only counted, and so is one whose author's id is not known (`appId` or
 * `senderDirectoryId` null). The name of the person who asks comes from a quote
 * of their own.
 */
export function teamsPersonalContext(input: {
  quotes: readonly TeamsQuestionQuote[]
  appId: string | null
  senderDirectoryId: string | null
}): TeamsQuestionContext | null {
  if (input.quotes.length === 0) return null
  const { found, omitted } = questionQuotes(input.quotes, input.appId, input.senderDirectoryId, [])
  const shown = found.filter((quote): quote is ShownQuote => quote.author !== null)
  const names = new TeamsNames(shown.map(quote => quote.sender))
  return {
    channelContext: {
      kind: TEAMS_CONTEXT_KIND,
      scope: 'personal',
      messages: [],
      omittedOutside: 0,
      omittedEarlier: 0,
      ...quoteFields(shown, omitted + found.length - shown.length, names),
    },
    senderName: names.labelOfPerson(input.senderDirectoryId),
  }
}

export interface TeamsContextReadInput {
  target: TeamsReadTarget
  /** The question's message id. */
  messageId: string
  /** N. */
  maxMessages: number
  providerTarget: ProviderTargetIdentity
  providerWorkspaceId: string
  /** The question does not name the bot. */
  unmentioned: boolean
  quotes: readonly TeamsQuestionQuote[]
  /** Entra object id of the person who asks, or null. */
  senderDirectoryId: string | null
}

export type TeamsContextReadResult =
  | ({ ok: true } & TeamsQuestionContext)
  | { ok: false; reason: TeamsContextReadFailureReason; error: unknown; detail: string | null }

async function buildContext(
  input: TeamsContextReadInput,
  reader: TeamsConversationReader,
  contextSenders: TeamsContextSenders
): Promise<TeamsQuestionContext> {
  const read = await reader.readEntries(input.target, input.maxMessages, input.messageId)
  const window = teamsWindow(read, input.messageId, input.maxMessages)
  const quotes = questionQuotes(
    input.quotes,
    reader.appId,
    input.senderDirectoryId,
    window.questionReferences
  )

  const newestFirst = [...window.oldestFirst].reverse()
  const quotedKeys = [...(window.root ? [window.root] : []), ...newestFirst].flatMap(message =>
    [...message.references.values()].flatMap(reference => reference?.sender?.key ?? [])
  )
  const rootKey = window.root?.sender?.key ?? null
  // The first post and the question's own quotes matter most to the question. All
  // authors of messages fit in one check: past its limit is only somebody a message quotes.
  const candidateKeys = [
    ...new Set([
      ...(rootKey === null ? [] : [rootKey]),
      ...quotes.found.filter(quote => quote.author === null).map(quote => quote.sender.key),
      ...senderAskOrder(
        rootKey,
        window.oldestFirst.map(message => message.sender?.key ?? null)
      ),
      ...quotedKeys,
    ]),
  ].slice(0, TEAMS_CONTEXT_MAX_SENDER_IDS)
  const authors = await classifySenders(candidateKeys, input, reader, contextSenders)
  // After the last await: no body is built from the answers of an earlier connection.
  reader.assertConnected()

  const included = includeMessages(
    window.root,
    window.oldestFirst,
    (message): IncludedMessage | null => {
      const author = message.sender ? authors.get(message.sender.key) : undefined
      return message.sender && author ? { ...message, sender: message.sender, author } : null
    }
  )
  const shownQuotes = quotes.found.flatMap((quote): ShownQuote[] => {
    const author = quote.author ?? authors.get(quote.sender.key)
    return author ? [{ ...quote, author }] : []
  })
  const names = new TeamsNames([
    ...(included.root ? [included.root.sender] : []),
    ...included.newestFirst.map(message => message.sender),
    ...shownQuotes.map(quote => quote.sender),
    // Last: the name of a message that is shown comes first.
    ...(window.questionSender ? [window.questionSender] : []),
  ])
  const render = (message: IncludedMessage): { text: string; mentions: TeamsMention[] } =>
    renderMessage(message, authors, names, reader.appId)
  const root = included.root && { message: included.root, rendered: render(included.root) }
  const quoteChars = shownQuotes.reduce((chars, quote) => chars + quote.text.length, 0)
  const { keptNewestFirst, dropped } = keepNewestWithinTextLimit(
    included.newestFirst,
    quoteChars + (root ? root.rendered.text.length : 0),
    render
  )
  const mentions = distinctMentions(
    [...(root ? [root] : []), ...keptNewestFirst].flatMap(({ rendered }) => rendered.mentions)
  )
  const channelContext: TeamsChannelContextV1 = {
    kind: TEAMS_CONTEXT_KIND,
    scope: input.target.scope,
    messages: [
      ...(root
        ? [{ ...bodyMessage(root.message, root.rendered.text, names), root: true as const }]
        : []),
      ...keptNewestFirst
        .map(({ message, rendered }) => bodyMessage(message, rendered.text, names))
        .reverse(),
    ],
    omittedOutside: included.omittedOutside,
    omittedEarlier: window.omittedEarlier + dropped,
    ...(mentions.length > 0 ? { mentions } : {}),
    ...(input.unmentioned ? { unmentioned: true as const } : {}),
    ...quoteFields(shownQuotes, quotes.omitted + quotes.found.length - shownQuotes.length, names),
  }
  return { channelContext, senderName: names.labelOfPerson(input.senderDirectoryId) }
}

/**
 * One read for one question: the entries, one sender check (none without a
 * candidate), the member checks and the body. A failure of any step fails the
 * whole read: no partial body. That includes a member check that Teams refuses.
 * A person left without an answer because the checks stopped (their limit, the
 * time, or a service that cannot serve now) is not a failure: they are excluded
 * and counted.
 */
export async function readTeamsContext(
  input: TeamsContextReadInput,
  reader: TeamsConversationReader,
  contextSenders: TeamsContextSenders
): Promise<TeamsContextReadResult> {
  try {
    return { ok: true, ...(await buildContext(input, reader, contextSenders)) }
  } catch (error) {
    const known = error instanceof TeamsContextReadError ? error : null
    return {
      ok: false,
      reason: known?.reason ?? 'teams_unavailable',
      error,
      detail: known?.detail ?? null,
    }
  }
}

/** The one text posted for a failed read. A follow-up did not mention the bot, so it is not asked to. */
export function teamsContextFailureReplyText(
  reason: TeamsContextReadFailureReason,
  question: { scope: 'thread' | 'channel' | 'chat'; unmentioned: boolean }
): string {
  if (reason === 'permission_missing') {
    const [place, who] =
      question.scope === 'chat'
        ? ['chat', 'someone in the chat']
        : ['team', 'someone who manages the team']
    return `I cannot read this conversation: I do not have permission to read messages in this ${place}. Ask ${who} to accept the update of my app in Teams. If Teams shows no update, ask your administrator. Then send your question again and mention me.`
  }
  const next = question.unmentioned
    ? 'Send your message again.'
    : 'Send your question again and mention me.'
  return `I could not read this conversation (${reason}). ${next}`
}
