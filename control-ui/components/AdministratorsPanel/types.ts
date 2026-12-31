import type { PersonChangeTarget } from '@components/PersonChangeDialog/types'
import type { RowActionMenuItem } from '@components/RowActionsMenu/types'
import type { AdministratorsState } from '@lib/hooks/useAdministrators'

export type AdministratorsPanelProps = {
  administrators: AdministratorsState
  highlightedAdminId?: string
  searchInput?: string
  /** Opens the confirmation for a change of a person. */
  onChoose: (target: PersonChangeTarget) => void
  /** The mail for a missing password. Nothing when they have one, or while nobody knows. */
  passwordMailActions: (userId: string) => RowActionMenuItem[]
  onModeChanged: () => void
}
