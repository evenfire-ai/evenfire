import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { SelectionDropdown } from '../SelectionDropdown'

afterEach(cleanup)

function renderInline() {
  render(
    <SelectionDropdown
      inline
      onChange={vi.fn()}
      options={[{ label: 'Alpha', value: 'alpha' }]}
      placeholder="Choose"
      searchPlaceholder="Search letters..."
      value={[]}
    />
  )
}

describe('SelectionDropdown search', () => {
  it('takes the focus when the menu appears, unless the caller opts out', async () => {
    renderInline()
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Search letters...' })).toHaveFocus()
    )
  })
})
