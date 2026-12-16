import { planSlackReply, runErrorText } from './slackText'

const ANSWER_CONTINUES =
  'The answer is too long for one Slack edit. The rest is in the following message.'

/**
 * The Slack calls of one answer. A write that Slack did not take must reject:
 * a `post` that returns no message id is a failed post.
 *
 * `edit` and `post` get `fallbackText` for a piece of the answer: `content` is
 * then the Markdown as sent (`slackMarkdown`) and `fallbackText` the plain text
 * beside it. Without it `content` is a fixed plain text, to send with no block.
 */
export interface SlackAnswerDelivery {
  taskId: string
  /** Writes over the status message. Absent when the run has none. */
  edit?: (content: string, fallbackText?: string) => Promise<void>
  post: (content: string, fallbackText?: string) => Promise<void>
  uploadSnippet: (filename: string, text: string) => Promise<void>
  /** Logs the failure: its reason reaches no chat. */
  onApiError: (err: unknown, op: 'chat.update' | 'chat.postMessage' | 'files.upload') => void
  /**
   * True to skip the error text when it would be the only thing written: a
   * failure that leaves nothing of the answer in the conversation, with a code
   * a later attempt can clear, then returns `'unposted'` at once. Only the
   * scheduled-result delivery passes true, inside its silent-retry window. The
   * run loop and the answer reply pass false; the run loop still retries after
   * an `'unposted'` result, which it gets only when the error text also failed.
   */
  retryWhenNothingPosted: boolean
}

export type SlackAnswerResult = 'delivered' | 'error' | 'unposted'

export interface SlackAnswerOutcome {
  result: SlackAnswerResult
  /**
   * True when the conversation shows something of this delivery: at least one
   * piece was written, or the error text was. An `'error'` result can have
   * either value. With `retryWhenNothingPosted`, no error text is written
   * when no piece was, the status message was not edited and the failure code
   * is not permanent.
   */
  posted: boolean
}

/** `deliverSlackAnswerOutcome` for a caller that needs only the result. */
export async function deliverSlackAnswer(
  delivery: SlackAnswerDelivery,
  text: string
): Promise<SlackAnswerResult> {
  return (await deliverSlackAnswerOutcome(delivery, text)).result
}

/**
 * Write the pieces of an answer in order, as messages or snippet files, and
 * stop at the first piece that fails.
 *
 * With `edit`, the first piece goes over the status message. When that edit
 * fails, every piece is posted or uploaded and the status message is then
 * edited to point to them; if that pointer edit fails, the failure is reported
 * through `onApiError` and the result is still `'delivered'`, because every
 * piece was written. Without `edit` every piece is posted or uploaded and
 * nothing is edited.
 *
 * When a piece fails and nothing of the answer was written, the status message
 * was not edited, the failure code is not permanent and the caller sets
 * `retryWhenNothingPosted`, the delivery writes nothing more and returns
 * `'unposted'`: the caller tries the whole answer again.
 *
 * Otherwise, when a piece fails, the delivery writes the error text: as an
 * edit while it has not edited the status message, otherwise, or when that
 * edit fails, as a post.
 * The result is then `'error'`. When nothing at all was written it is
 * `'unposted'` and the caller retries, unless the last call (the post of the
 * error text) failed with a permanent Slack error code: then the result is
 * `'error'` with nothing written. An `'unposted'` delivery edits nothing
 * itself: the result loop leaves the status message as it is, and the
 * terminal-event and stream-error callers write their own status text over it.
 */
export async function deliverSlackAnswerOutcome(
  delivery: SlackAnswerDelivery,
  text: string
): Promise<SlackAnswerOutcome> {
  const { edit } = delivery
  const pieces = planSlackReply(text)
  const first = pieces[0]
  let pending = pieces
  let posted = false
  let statusEdited = false
  // The first failure decides the error text.
  let failureCode: string | null = null
  const noteFailure = (err: unknown) => {
    failureCode ??= slackErrorCode(err)
  }

  if (edit && first) {
    try {
      if (first.kind === 'message') await edit(first.markdown, first.text)
      else await edit(ANSWER_CONTINUES)
      statusEdited = true
      if (first.kind === 'message') {
        posted = true
        pending = pieces.slice(1)
      }
    } catch (err) {
      noteFailure(err)
      delivery.onApiError(err, 'chat.update')
    }
  }

  let complete = true
  for (const piece of pending) {
    try {
      if (piece.kind === 'message') await delivery.post(piece.markdown, piece.text)
      else await delivery.uploadSnippet(piece.filename, piece.text)
      posted = true
    } catch (err) {
      noteFailure(err)
      delivery.onApiError(err, piece.kind === 'message' ? 'chat.postMessage' : 'files.upload')
      complete = false
      break
    }
  }

  if (complete) {
    if (edit && first && !statusEdited) {
      try {
        await edit('The answer is in the following message.')
      } catch (err) {
        // Every piece of the answer is posted or uploaded. Only this pointer on
        // the status message failed, so the answer is delivered and the status
        // message keeps its last content.
        delivery.onApiError(err, 'chat.update')
      }
    }
    return { result: 'delivered', posted }
  }

  const permanent = SLACK_PERMANENT_ERROR_CODES.has(failureCode ?? '')
  // Nothing of the answer is in the conversation and a later attempt can clear
  // the failure: the caller tries again, so no error text is spent on it. With
  // the status message edited, it already says that the answer follows.
  if (delivery.retryWhenNothingPosted && !posted && !statusEdited && !permanent) {
    return { result: 'unposted', posted: false }
  }
  const errorText = runErrorText(!permanent)
  // The status message already shows the first piece, or says that the answer
  // follows. A second edit would wipe it, so the error is a post of its own and
  // the run is still terminal.
  if (edit && !statusEdited) {
    try {
      await edit(errorText)
      return { result: 'error', posted: true }
    } catch (err) {
      delivery.onApiError(err, 'chat.update')
    }
  }
  try {
    await delivery.post(errorText)
    return { result: 'error', posted: true }
  } catch (err) {
    delivery.onApiError(err, 'chat.postMessage')
    const retry = !posted && !statusEdited && !isPermanentSlackError(err)
    return { result: retry ? 'unposted' : 'error', posted }
  }
}

/**
 * Slack error codes that a later attempt cannot clear: the channel is gone,
 * archived or closed to the app, or the token is no longer valid or lacks the
 * scope. `chat.postMessage` documents all seven.
 */
const SLACK_PERMANENT_ERROR_CODES: ReadonlySet<string> = new Set([
  'not_in_channel',
  'channel_not_found',
  'is_archived',
  'invalid_auth',
  'account_inactive',
  'token_revoked',
  'missing_scope',
])

function isPermanentSlackError(err: unknown): boolean {
  return SLACK_PERMANENT_ERROR_CODES.has(slackErrorCode(err))
}

export function slackErrorCode(err: unknown): string {
  if (err && typeof err === 'object') {
    const data = (err as { data?: { error?: unknown } }).data
    if (typeof data?.error === 'string' && data.error.trim()) return data.error.trim()
    const code = (err as { code?: unknown }).code
    if (typeof code === 'string' && code.trim() && code !== 'slack_webapi_platform_error') {
      return code.trim()
    }
  }
  if (err instanceof Error && err.message.trim()) return err.message.trim().slice(0, 120)
  return 'unknown'
}
