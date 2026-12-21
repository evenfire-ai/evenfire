import {
  ACCESS_BASE_CHANGED,
  CHANNEL_CHANGED_WHILE_SAVING,
  EVERYONE_CHANGE_NOT_PROCESSED,
  LIST_CHANGE_NOT_PROCESSED,
  SAVE_MAY_BE_INCOMPLETE,
  accessSubjectsNotFoundText,
} from '@constants/communicationChannelAccess'
import {
  type ChannelAccessState,
  type ChannelAccessSubject,
  type ChannelSaveAnswer,
  buildAccessChange,
  opensAgentToEveryone,
} from './communicationChannelAccess'

type ApiFailure = { status?: unknown; code?: unknown; body?: unknown }

function apiFailure(error: unknown): ApiFailure {
  return error && typeof error === 'object' ? (error as ApiFailure) : {}
}

/**
 * What a failed channel write says about the channel.
 * - `refused`: an answer the route gives before it writes the channel: any 4xx
 *   other than `communication_channel_crd_outdated`, and the 503
 *   `slack_app_check_unavailable` of the Slack app check.
 * - `unknown`: no answer arrived (a timeout or a network error throws without
 *   a `status`), a 5xx other than that 503, or the 409
 *   `communication_channel_crd_outdated`, which the route sends after the write.
 */
export function channelWriteFailure(error: unknown): 'refused' | 'unknown' {
  const { status, code } = apiFailure(error)
  if (typeof status !== 'number') return 'unknown'
  if (status >= 400 && status <= 499 && code !== 'communication_channel_crd_outdated') {
    return 'refused'
  }
  if (status === 503 && code === 'slack_app_check_unavailable') return 'refused'
  return 'unknown'
}

function idsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []
}

/**
 * The text of a failed channel write that already says what to do next, or
 * `null` when the error's own message is the one to show.
 */
export function channelWriteErrorText(
  error: unknown,
  nameOf: (subject: ChannelAccessSubject, id: string) => string
): string | null {
  const { status, code } = apiFailure(error)
  const body = (apiFailure(error).body ?? {}) as Record<string, unknown>
  if (status === 409 && body.reason === 'access_base_changed') return ACCESS_BASE_CHANGED
  if (status === 409 && body.reason === 'resource_changed') return CHANNEL_CHANGED_WHILE_SAVING
  if (status === 422 && code === 'access_subject_not_found') {
    return accessSubjectsNotFoundText([
      ...idsOf(body.userIds).map(id => nameOf('user', id)),
      ...idsOf(body.teamIds).map(id => nameOf('team', id)),
    ])
  }
  return status !== 409 && channelWriteFailure(error) === 'unknown' ? SAVE_MAY_BE_INCOMPLETE : null
}

/**
 * The warning for an accepted write whose access change the server did not
 * process: a control-api older than `accessChange` stores the spec and grants
 * nobody. `null` when it was processed or there was nothing to process.
 */
export function unprocessedAccessText(
  access: ChannelAccessState,
  answer: ChannelSaveAnswer | undefined
): string | null {
  if (answer?.accessChangeApplied) return null
  if (opensAgentToEveryone(access)) return EVERYONE_CHANGE_NOT_PROCESSED
  const sent = access.loaded ? buildAccessChange(access).access !== undefined : true
  return sent && access.mode === 'members' ? LIST_CHANGE_NOT_PROCESSED : null
}
