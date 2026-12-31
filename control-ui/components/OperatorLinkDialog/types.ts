import type { Administrator } from '@lib/administrators.types'

export type OperatorLinkChange = 'revoke' | 'reactivate'

export type OperatorLinkTarget = { administrator: Administrator; change: OperatorLinkChange }

export type OperatorLinkDialogProps = {
  /** Whose link to change and how. Null closes the dialog. */
  target: OperatorLinkTarget | null
  administrators: readonly Administrator[]
  onClose: () => void
  /** The link has changed, or the page shows an earlier state of it. */
  onChanged: () => void
  onModeChanged: () => void
}
