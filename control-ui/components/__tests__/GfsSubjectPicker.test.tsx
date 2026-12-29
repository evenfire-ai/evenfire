import { useState } from 'react'
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { GfsSubjectPicker } from '../GfsSubjectPicker'
import type { GfsSubjectPickerOption } from '../GfsSubjectPicker/types'
import { IconRobot, IconShield, IconUser, IconUsers, IconWorkflow } from '../Sidebar/icons'

const options: GfsSubjectPickerOption[] = [
  { value: 'user:ada', label: 'Ada Lovelace', badge: 'User', kind: 'user' },
  { value: 'team:research', label: 'Research', badge: 'Team', kind: 'team' },
  {
    value: 'host:first-party',
    label: 'First-party agent runtime',
    badge: 'Agent',
    kind: 'agent',
  },
  { value: 'host:workflow', label: 'daily-report', badge: 'Plugin', kind: 'workflow' },
]

function ControlledSubjectPicker() {
  const [value, setValue] = useState<string[]>([])
  return <GfsSubjectPicker onChange={setValue} options={options} value={value} />
}

describe('GfsSubjectPicker', () => {
  it('returns focus to the combobox after each keyboard selection in a multi-select flow', async () => {
    const user = userEvent.setup({ delay: null })
    render(<ControlledSubjectPicker />)

    const combobox = screen.getByRole('combobox', {
      name: 'Add people, teams, agents, or plugins',
    })
    await user.tab()
    expect(combobox).toHaveFocus()

    await user.tab()
    expect(screen.getByRole('option', { name: 'Ada Lovelace' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(combobox).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Remove Ada Lovelace' })).toBeTruthy()

    await user.tab()
    expect(screen.getByRole('option', { name: 'Research' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(combobox).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Remove Research' })).toBeTruthy()
  })

  it('renders entity-specific icons in the available subject options', async () => {
    const user = userEvent.setup({ delay: null })
    render(<ControlledSubjectPicker />)

    await user.click(
      screen.getByRole('combobox', { name: 'Add people, teams, agents, or plugins' })
    )
    expect(screen.getByRole('option', { name: 'Research' }).querySelector('svg')).not.toBeNull()
    expect(
      screen.getByRole('option', { name: 'First-party agent runtime' }).querySelector('svg')
    ).not.toBeNull()
    expect(screen.getByRole('option', { name: 'daily-report' }).querySelector('svg')).not.toBeNull()
    expect(screen.getByRole('option', { name: 'Ada Lovelace' }).querySelector('svg')).not.toBeNull()
  })

  it.each([
    ['user', <IconUser key="icon" />],
    ['team', <IconUsers key="icon" />],
    ['agent', <IconRobot key="icon" />],
    ['workflow', <IconWorkflow key="icon" />],
    ['operator', <IconShield key="icon" />],
  ] as const)('draws the %s kind, whatever the label says', async (kind, icon) => {
    const user = userEvent.setup({ delay: null })
    const expected = render(icon).container.innerHTML
    render(
      <GfsSubjectPicker
        onChange={() => undefined}
        options={[{ value: 'subject', label: 'Subject', badge: 'Etiqueta traducida', kind }]}
        value={[]}
      />
    )

    await user.click(
      screen.getByRole('combobox', { name: 'Add people, teams, agents, or plugins' })
    )
    const avatar = screen
      .getByRole('option', { name: 'Subject' })
      .querySelector('.cu-gfs-subject-picker__avatar')
    expect(avatar).toHaveClass(`cu-gfs-subject-picker__avatar--${kind}`)
    expect(avatar?.innerHTML).toBe(expected)
    expect(screen.getByText('Etiqueta traducida')).toBeInTheDocument()
  })

  it('searches by the visible label of the type, not by its internal kind', async () => {
    const user = userEvent.setup({ delay: null })
    render(<ControlledSubjectPicker />)

    const combobox = screen.getByRole('combobox', {
      name: 'Add people, teams, agents, or plugins',
    })
    await user.type(combobox, 'plugin')
    expect(screen.getAllByRole('option').map(option => option.getAttribute('aria-label'))).toEqual([
      'daily-report',
    ])
    await user.clear(combobox)
    await user.type(combobox, 'workflow')
    expect(screen.queryAllByRole('option')).toEqual([])
  })
})
