import { type SlackFollowUp, channelRunErrorText, planSlackReply } from './slackText'

export interface SlackAnswerDelivery {
  taskId: string
  edit: (text: string) => Promise<void>
  post: (text: string) => Promise<void>
  uploadSnippet: (filename: string, text: string) => Promise<void>
  onApiError: (err: unknown, op: 'chat.update' | 'chat.postMessage' | 'files.upload') => void
}

export type SlackAnswerResult = 'delivered' | 'error' | 'unposted'

/**
 * Edit the acknowledgement with the first chunk and send the rest as
 * follow-up messages or snippet files. When the acknowledgement edit fails,
 * every piece of the answer is posted or uploaded as a new message and the
 * acknowledgement is then edited to point to them; if that pointer edit
 * fails, the failure is reported through `onApiError` and the result is still
 * `'delivered'`, because every piece was written. When a Slack API failure
 * leaves the answer incomplete, the delivery attempts an error edit, or an
 * error post when the acknowledgement was already edited or that edit fails,
 * and the result is `'error'`. When no Slack call succeeded the result is
 * `'unposted'` and the caller retries, unless the last call (the post of the
 * error text) failed with a permanent Slack error code: then the result is
 * `'error'` with nothing written. An `'unposted'` delivery edits nothing
 * itself: the result loop leaves the status message as it is, and the
 * terminal-event and stream-error callers write their own status text over it.
 */
export async function deliverSlackAnswer(
  delivery: SlackAnswerDelivery,
  text: string
): Promise<SlackAnswerResult> {
  const plan = planSlackReply(text)
  let reason = 'the reply could not be posted'
  let reasonSet = false
  const noteFailure = (err: unknown) => {
    if (reasonSet) return
    reason = slackFailureReason(err)
    reasonSet = true
  }
  let editedAcknowledgement = false

  try {
    await delivery.edit(plan.acknowledgement)
    editedAcknowledgement = true
  } catch (err) {
    noteFailure(err)
    delivery.onApiError(err, 'chat.update')
  }

  const pending: SlackFollowUp[] = editedAcknowledgement
    ? plan.followUps
    : [
        plan.acknowledgementIsPlaceholder
          ? null
          : ({ kind: 'message', text: plan.acknowledgement } as SlackFollowUp),
        ...plan.followUps,
      ].filter((part): part is SlackFollowUp => part !== null)

  let followUpsDelivered = true
  let followUpsWritten = 0
  for (const part of pending) {
    try {
      if (part.kind === 'message') await delivery.post(part.text)
      else await delivery.uploadSnippet(part.filename, part.text)
      followUpsWritten += 1
    } catch (err) {
      noteFailure(err)
      delivery.onApiError(err, part.kind === 'message' ? 'chat.postMessage' : 'files.upload')
      followUpsDelivered = false
      break
    }
  }

  if (editedAcknowledgement && followUpsDelivered) return 'delivered'
  if (!editedAcknowledgement && followUpsDelivered && pending.length > 0) {
    try {
      await delivery.edit('The answer is in the following message.')
    } catch (err) {
      // Every piece of the answer is posted or uploaded. Only this pointer on
      // the status message failed, so the answer is delivered and the status
      // message keeps its last content.
      delivery.onApiError(err, 'chat.update')
    }
    return 'delivered'
  }

  const errorText = channelRunErrorText(reason)
  if (editedAcknowledgement) {
    // The acknowledgement already shows the first chunk. A second edit would
    // wipe it, so the error is a follow-up and the run is still terminal.
    try {
      await delivery.post(errorText)
    } catch (err) {
      delivery.onApiError(err, 'chat.postMessage')
    }
    return 'error'
  }

  try {
    await delivery.edit(errorText)
  } catch (err) {
    delivery.onApiError(err, 'chat.update')
    try {
      await delivery.post(errorText)
    } catch (postErr) {
      delivery.onApiError(postErr, 'chat.postMessage')
      if (followUpsWritten === 0 && !isPermanentSlackError(postErr)) return 'unposted'
    }
  }
  return 'error'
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

export function slackFailureReason(err: unknown): string {
  const code = slackErrorCode(err)
  if (!code || code === 'unknown') return 'Slack rejected the reply'
  return `Slack ${code}`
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
