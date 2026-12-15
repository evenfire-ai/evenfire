/**
 * Where a Slack event's fields are, for the verify route's thread
 * participation. This module is the only control-api code that knows it.
 *
 * - A `message_changed` event (an edit) carries the edited message in
 *   `event.message`: its text, author, files, thread, first-post author
 *   (`parent_user_id`, `root`) and `bot_id` are read there, and its `ts` is the
 *   original message's. The conversation is the outer event's `channel`.
 * - Every other event, the `app_mention` copy of an edit included, is read from
 *   its own fields.
 *
 * The reader has its own accessor with the same field map
 * (`workflow-approval-request-reader`); the two services share no code.
 */

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

export type SlackEventFields = {
  /** The outer event's `type`. */
  eventType: string
  /** The outer event's `subtype`; `message_changed` for an edit. */
  subtype: string
  /** The outer event's `channel`. */
  conversationId: string
  /** The message's own `ts`; for an edit, the original message's. */
  ts: string
  threadTs: string
  text: string
  user: string
  botId: string
  files: unknown[]
  parentUserId: string
  /** `root.user`, present on a `thread_broadcast` reply. */
  rootUser: string
  /** The edited message's `edited` object; null when the message has none. */
  edited: Record<string, unknown> | null
  /** For an edit, `previous_message.text`; null when absent or not a string. */
  previousText: string | null
  /** For an edit, whether `event.message.text` is a string. */
  hasText: boolean
}

/** The fields of the event in a Slack Events API body, read as described above. */
export function slackEventFields(payload: unknown): SlackEventFields {
  const event = asRecord(asRecord(payload)?.event) ?? {}
  const eventType = asString(event.type)
  const subtype = asString(event.subtype)
  const isEdit = eventType === 'message' && subtype === 'message_changed'
  const message = isEdit ? (asRecord(event.message) ?? {}) : event
  const previous = isEdit ? asRecord(event.previous_message) : null
  return {
    eventType,
    subtype,
    conversationId: asString(event.channel),
    ts: asString(message.ts),
    threadTs: asString(message.thread_ts),
    text: asString(message.text),
    user: asString(message.user),
    botId: asString(message.bot_id),
    files: Array.isArray(message.files) ? message.files : [],
    parentUserId: asString(message.parent_user_id),
    rootUser: asString(asRecord(message.root)?.user),
    edited: asRecord(message.edited),
    previousText: typeof previous?.text === 'string' ? previous.text : null,
    hasText: typeof message.text === 'string',
  }
}

// Subtypes of a person's post that are read as messages, as the reader admits
// them: a file share and a thread reply also sent to the channel.
const PERSON_MESSAGE_SUBTYPES: ReadonlySet<string> = new Set(['file_share', 'thread_broadcast'])

const SLACK_TS_RE = /^\d+\.\d+$/

/** A person's message or edit, as the participation rule reads it. */
export type SlackPersonMessage = {
  conversationId: string
  text: string
  /** The thread root: `thread_ts` in a thread, the message's own `ts` at top level. */
  threadRootId: string
  /** True when `thread_ts` is present and differs from `ts`. */
  inThread: boolean
  /**
   * The thread's first-post author as the event states it: `parent_user_id`,
   * else `root.user`. Empty at top level, and in a thread when neither is set.
   */
  firstPostAuthor: string
  isEdit: boolean
}

/**
 * The event as a person's message or edit, or null when it is not one: another
 * event type, a post by a bot (`bot_id`), a subtype the reader does not read,
 * an update that is not a text edit (no `edited`, no text, or the text
 * unchanged), or a message without author, conversation or a Slack timestamp.
 */
export function slackPersonMessage(payload: unknown): SlackPersonMessage | null {
  if (asString(asRecord(payload)?.type) !== 'event_callback') return null
  const fields = slackEventFields(payload)
  if (fields.eventType !== 'message' && fields.eventType !== 'app_mention') return null
  const isEdit = fields.eventType === 'message' && fields.subtype === 'message_changed'
  if (isEdit) {
    if (!fields.edited || !fields.hasText || fields.previousText === null) return null
    if (fields.text === fields.previousText) return null
  } else if (fields.subtype && !PERSON_MESSAGE_SUBTYPES.has(fields.subtype)) {
    return null
  }
  if (fields.botId || !fields.user || !fields.conversationId) return null
  if (!SLACK_TS_RE.test(fields.ts)) return null
  if (fields.threadTs && !SLACK_TS_RE.test(fields.threadTs)) return null
  const inThread = !!fields.threadTs && fields.threadTs !== fields.ts
  return {
    conversationId: fields.conversationId,
    text: fields.text,
    threadRootId: inThread ? fields.threadTs : fields.ts,
    inThread,
    firstPostAuthor: inThread ? fields.parentUserId || fields.rootUser : '',
    isEdit,
  }
}
