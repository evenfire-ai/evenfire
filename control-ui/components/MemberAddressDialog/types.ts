import type { ObservedPerson } from '@lib/observedPerson.types'

export type MemberAddressDialogProps = {
  open: boolean
  person: ObservedPerson
  /** The administrator who asks. Their own address changes only after a confirmation. */
  isCurrent: boolean
  onClose: () => void
  /** The person as they are now, after the change or because somebody else changed them. */
  onPerson: (person: ObservedPerson) => void
  /** A mail to this address asks to confirm it. */
  onConfirmationSent: (email: string) => void
  onModeChanged: () => void
}
