import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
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

  it('does not submit the form around it with Enter', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault())
    render(
      <form onSubmit={onSubmit}>
        <input aria-label="Name" />
        <SelectionDropdown
          inline
          onChange={vi.fn()}
          options={[{ label: 'Alpha', value: 'alpha' }]}
          placeholder="Choose"
          searchPlaceholder="Search letters..."
          value={[]}
        />
        <button type="submit">Save</button>
      </form>
    )
    const search = screen.getByRole('textbox', { name: 'Search letters...' })
    await user.type(search, 'alp{Enter}')
    expect(search).toHaveValue('alp')
    expect(onSubmit).not.toHaveBeenCalled()

    // Another field of the same form does submit it.
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'x{Enter}')
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })
})
