import type { ReactNode } from 'react'

export type SelectionDropdownOption = {
  value: string
  label: string
  icon?: ReactNode
  description?: string
  badge?: string
  badges?: string[]
  disabled?: boolean
  selectionUnknown?: boolean
}

export type SelectionDropdownProps = {
  ariaLabel?: string
  className?: string
  id?: string
  options: SelectionDropdownOption[]
  value: string[]
  onChange: (next: string[]) => void
  onSearchQueryChange?: (query: string) => void
  placeholder: string
  disabled?: boolean
  emptyLabel?: ReactNode
  searchPlaceholder?: string
  selectionLabel?: string
  multiple?: boolean
  inline?: boolean
  /** Render the menu at document.body so ancestor overflow cannot clip it. */
  portal?: boolean
  searchable?: boolean
  /**
   * Focus the search when the menu appears. False for an inline menu that the
   * page shows as part of a form step, where nobody asked to search yet.
   */
  focusSearch?: boolean
  invalid?: boolean
  menuClassName?: string
  showSelectedChips?: boolean
}
