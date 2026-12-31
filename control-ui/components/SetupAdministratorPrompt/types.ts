import type { PersonChangeTarget } from '@components/PersonChangeDialog/types'
import type { Administrator } from '@lib/administrators.types'

export type SetupAdministratorPromptProps = {
  administrators: readonly Administrator[]
  /** Opens the ordinary confirmation. */
  onChoose: (target: PersonChangeTarget) => void
}
