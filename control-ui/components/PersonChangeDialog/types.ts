export type PersonChange = 'promote' | 'demote' | 'remove'

export type PersonChangeTarget = { userId: string; change: PersonChange }

export type PersonChangeDialogProps = {
  /** Whom to change and how. Null closes the dialog. */
  target: PersonChangeTarget | null
  onClose: () => void
  onChanged: (target: PersonChangeTarget) => void
  /** The page shows an earlier state of this person. */
  onOutdated: () => void
  /** Administrators are other accounts than the page was built for. */
  onModeChanged: () => void
}
