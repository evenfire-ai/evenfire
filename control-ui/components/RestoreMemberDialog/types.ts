import type { RemovedUser, TeamRole } from '@lib/api'

export type RestoreMemberDialogTeam = {
  id: string
  name: string
}

export type RestoreMemberDialogProps = {
  /** The removed member to restore. The dialog is open while it is mounted. */
  member: RemovedUser
  /** Every current team; previous teams are left out of "Add to other teams". */
  teams: RestoreMemberDialogTeam[]
  onDismiss: () => void
  /** Called once, after the Control API confirmed the restore. */
  onRestored: (result: { id: string; lifecycleVersion: number }) => void
}

export type RestoreRoleSelectProps = {
  ariaLabel: string
  disabled: boolean
  onChange: (role: TeamRole) => void
  value: TeamRole
}
