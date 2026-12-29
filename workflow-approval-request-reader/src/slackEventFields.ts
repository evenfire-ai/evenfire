/**
 * The reader's one edit accessor: the only code that knows where a Slack event's
 * message fields are. Every reader of a Slack event's text, author, files, thread, ts or
 * edit marker (the gate, the command test, the mention strip, `mentionedTargetBot`,
 * `opensThread`, the message and enrollment normalizers) reads them through
 * `slackEventFields`.
 *
 * A `message_changed` event carries the edited message in `event.message`: its text,
 * author, files, subtype, thread, ts (the original message's ts) and `edited` come from
 * there, and only the conversation comes from the outer event, whose own `ts` is the time
 * of the change. Every other event, the `app_mention` copy of an edit included, carries
 * its fields on the event itself.
 */

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export type SlackEventFields = {
  /** The outer `event.type`: `message`, `app_mention`, or another subscription's type. */
  type: string
  /** True for a `message_changed` event, whose message fields come from `event.message`. */
  changed: boolean
  /** The message's own subtype (`file_share`, `thread_broadcast`, ...); empty when none. */
  subtype: string
  /** The message text, trimmed. */
  text: string
  user: string
  botId: string
  /** The conversation id, always from the outer event. */
  channel: string
  team: string
  /** The message's ts: for an edit, the original message's ts, never the change event's. */
  ts: string
  /** The message's `thread_ts`; empty when it has none. */
  threadTs: string
  parentUserId: string
  root: Record<string, unknown>
  /** The message's `files`, as sent. */
  files: unknown[]
  /** The message's `attachments` (forwarded messages are the ones with `is_share`), as sent. */
  attachments: unknown[]
  clientMsgId: string
  /** `edited.ts` of the message; empty when the message carries no `edited`. */
  editedTs: string
}

/** The message fields of a Slack `event_callback` payload's event; see the module comment. */
export function slackEventFields(payload: unknown): SlackEventFields {
  const event = asRecord(asRecord(payload).event)
  const type = asString(event.type)
  const changed = type === 'message' && asString(event.subtype) === 'message_changed'
  const message = changed ? asRecord(event.message) : event
  return {
    type,
    changed,
    subtype: asString(message.subtype),
    text: asString(message.text),
    user: asString(message.user),
    botId: asString(message.bot_id),
    channel: asString(event.channel),
    team: asString(message.team) || asString(event.team),
    ts: asString(message.ts),
    threadTs: asString(message.thread_ts),
    parentUserId: asString(message.parent_user_id),
    root: asRecord(message.root),
    files: Array.isArray(message.files) ? message.files : [],
    attachments: Array.isArray(message.attachments) ? message.attachments : [],
    clientMsgId: asString(message.client_msg_id),
    editedTs: asString(asRecord(message.edited).ts),
  }
}

/**
 * How a `message_changed` event reads as an edit:
 * - `edit`: it carries `edited` and its text differs from `previous_message.text`;
 * - `no_edited`: no `edited` (a link preview or another update Slack makes itself);
 * - `unchanged`: `edited`, with the same text as before;
 * - `malformed`: `edited`, but the new or the previous text is missing, so whether the
 *   text changed cannot be told.
 * `not_changed_event` for every other event.
 */
export type SlackEditCheck = 'not_changed_event' | 'edit' | 'no_edited' | 'unchanged' | 'malformed'

export function slackEditCheck(payload: unknown): SlackEditCheck {
  const fields = slackEventFields(payload)
  if (!fields.changed) return 'not_changed_event'
  if (!fields.editedTs) return 'no_edited'
  const event = asRecord(asRecord(payload).event)
  const text = asRecord(event.message).text
  const previousText = asRecord(event.previous_message).text
  if (typeof text !== 'string' || typeof previousText !== 'string') return 'malformed'
  return text === previousText ? 'unchanged' : 'edit'
}

/** SP-3: in a thread when the message has a `thread_ts` that differs from its own `ts`. */
export function slackEventIsInThread(fields: SlackEventFields): boolean {
  return fields.threadTs !== '' && fields.threadTs !== fields.ts
}

/**
 * The reader's event id: the edit identity `<ts>:edited:<edited.ts>` for a message that
 * carries `edited` (both copies of one edit get it), otherwise `client_msg_id`, then the
 * message's ts, then the envelope's `event_id`. Empty when none is present, and for an
 * edit without a ts.
 */
export function slackEventId(payload: unknown, fields: SlackEventFields): string {
  if (fields.editedTs) return fields.ts ? `${fields.ts}:edited:${fields.editedTs}` : ''
  return fields.clientMsgId || fields.ts || asString(asRecord(payload).event_id)
}
