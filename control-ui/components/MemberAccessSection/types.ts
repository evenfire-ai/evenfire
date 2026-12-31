import type { PersonChange } from '@components/PersonChangeDialog/types'
import type { AdministratorsState } from '@lib/hooks/useAdministrators'
import type { ObservedPerson } from '@lib/observedPerson.types'

export type MemberAccessSectionProps = {
  person: ObservedPerson
  /** Whether this is whoever looks at the page. Undefined until the list has been read. */
  isCurrent: boolean | undefined
  administrators: AdministratorsState
  onChoose: (change: PersonChange) => void
}
