import type { GfsAccessSubjectKind } from '@components/GfsGrantPanel.types'
import type { SelectionDropdownOption } from '@components/SelectionDropdown/types'

export type GfsSubjectPickerOption = SelectionDropdownOption & { kind: GfsAccessSubjectKind }

export interface GfsSubjectPickerProps {
  disabled?: boolean
  loading?: boolean
  onChange: (next: string[]) => void
  options: GfsSubjectPickerOption[]
  value: string[]
}
