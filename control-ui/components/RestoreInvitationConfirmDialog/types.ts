import type { TeamRole } from '@lib/api'

export type RestoreInvitationConfirmDialogProps = {
  /** From the 409 `member_email_retired` body; null when the answer did not carry it. */
  removedAt: string | null
  /** The teams of the invitation being resent, which are all the restore grants. */
  teams: Array<{ name: string; role: TeamRole }>
  /** True while the confirmed invitation is being sent. */
  busy: boolean
  error?: string
  onCancel: () => void
  onConfirm: (reason: string) => void
}
