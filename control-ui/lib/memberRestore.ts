import type { ApiRequestError } from './api.types'
import { formatTeamRole } from './teamRoles'

const REMOVED_DATE_FORMAT = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
})

/**
 * A removal time as "3 Dec 2026", in the viewer's time zone. A missing or
 * unreadable time reads "an unknown date": the sentence is display only, and
 * the restore is bound to the lifecycle version, not to this time.
 */
export function formatRemovedDate(value: string | null | undefined): string {
  if (!value) return 'an unknown date'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? 'an unknown date' : REMOVED_DATE_FORMAT.format(date)
}

/** "Dev team (Participant), Platform team (Leader)" for the re-invite confirmation. */
export function formatRestoreInvitationTeams(
  teams: Array<{ name: string; role: string | null | undefined }>
): string {
  if (teams.length === 0) return 'none'
  return teams.map(team => `${team.name} (${formatTeamRole(team.role)})`).join(', ')
}

/** Message for a failed restore, keyed on the Control API error code. */
export function describeRestoreError(error: unknown): string {
  const code = (error as ApiRequestError | null)?.code
  if (code === 'restore_conflict') {
    return 'This member changed since the list loaded. Reload and try again.'
  }
  if (code === 'not_removed') return 'This member is already active.'
  return error instanceof Error ? error.message : 'Failed to restore member'
}
