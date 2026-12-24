import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { SelectionDropdown } from '../SelectionDropdown'

describe('SelectionDropdown accessible option names', () => {
  it('uses the label when no badge is present', () => {
    render(
      <SelectionDropdown
        inline
        multiple={false}
        onChange={vi.fn()}
        options={[{ label: 'Alpha', value: 'alpha' }]}
        placeholder="Choose"
        searchable={false}
        value={[]}
      />
    )

    expect(screen.getByRole('option', { name: 'Alpha', exact: true })).toBeInTheDocument()
  })

  it('includes a distinct identifier badge in the accessible name', () => {
    render(
      <SelectionDropdown
        inline
        multiple={false}
        onChange={vi.fn()}
        options={[{ label: 'admin', badge: 'control-admin-1', value: 'admin' }]}
        placeholder="Choose"
        searchable={false}
        value={[]}
      />
    )

    expect(
      screen.getByRole('option', { name: 'admin, control-admin-1', exact: true })
    ).toBeInTheDocument()
  })

  it('includes a distinct status badge in the accessible name', () => {
    render(
      <SelectionDropdown
        inline
        multiple={false}
        onChange={vi.fn()}
        options={[{ label: 'gpt-5.4', badge: 'out of allowlist', value: 'gpt-5.4' }]}
        placeholder="Choose"
        searchable={false}
        value={[]}
      />
    )

    expect(
      screen.getByRole('option', { name: 'gpt-5.4, out of allowlist', exact: true })
    ).toBeInTheDocument()
  })

  it('does not repeat a badge that matches the label', () => {
    render(
      <SelectionDropdown
        inline
        multiple={false}
        onChange={vi.fn()}
        options={[
          {
            label: 'user-from-shared-url',
            badge: 'user-from-shared-url',
            value: 'user-from-shared-url',
          },
        ]}
        placeholder="Choose"
        searchable={false}
        value={[]}
      />
    )

    expect(
      screen.getByRole('option', { name: 'user-from-shared-url', exact: true })
    ).toBeInTheDocument()
  })
})

it('shows the full team list on option focus and overflow hover without an extra listbox tab stop', () => {
  render(
    <SelectionDropdown
      inline
      value={['alice']}
      onChange={() => {}}
      placeholder="Select members"
      options={[
        { value: 'alice', label: 'Alice', badges: ['Product', 'Design', 'Growth', 'Support'] },
      ]}
    />
  )
  expect(screen.getByText('Product')).toBeInTheDocument()
  expect(screen.getByText('Design')).toBeInTheDocument()
  expect(screen.getByText('Growth')).toBeInTheDocument()
  expect(screen.queryByText('Support')).not.toBeInTheDocument()
  const overflow = screen.getByText('...')
  expect(overflow).not.toHaveAttribute('tabindex', '0')
  const option = screen.getByRole('option', { name: /Alice.*Product.*Design.*Growth.*Support/i })
  fireEvent.focus(option)
  expect(screen.getByRole('tooltip')).toHaveTextContent('Product, Design, Growth, Support')
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  fireEvent.blur(option)
  fireEvent.mouseLeave(overflow)
  fireEvent.mouseEnter(overflow)
  expect(screen.getByRole('tooltip')).toHaveTextContent('Product, Design, Growth, Support')
})
