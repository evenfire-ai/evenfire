import React from 'react'
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { HostAdvancedTab } from '../HostAdvancedTab'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('../HostEnvTable', () => ({ HostEnvTable: () => <div>Environment variables</div> }))
vi.mock('../HostGuardrailsSection', () => ({ HostGuardrailsSection: () => <div>Hooks</div> }))

function renderHeaderMode(initialLoading = false) {
  function HeaderMode() {
    const [actions, setActions] = React.useState<React.ReactNode>(null)
    return (
      <>
        <div aria-label="Header actions">{actions}</div>
        <HostAdvancedTab
          busy={false}
          agentType="stateless"
          onSaveAgentType={vi.fn().mockResolvedValue(true)}
          hostName="foo"
          initialGuardrails={undefined}
          initialLoading={initialLoading}
          onActionsChange={setActions}
          onSaveGuardrails={vi.fn()}
        />
      </>
    )
  }

  return render(<HeaderMode />)
}

describe('HostAdvancedTab title actions', () => {
  it('registers Add hook only for the loaded Hooks subtab', () => {
    renderHeaderMode()

    expect(screen.getByRole('button', { name: 'Add hook' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'Env vars' }))
    expect(screen.queryByRole('button', { name: 'Add hook' })).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'Hooks' }))
    expect(screen.getByRole('button', { name: 'Add hook' })).toBeInTheDocument()
  })

  it('does not register Add hook while hooks are initially loading', () => {
    renderHeaderMode(true)

    expect(screen.queryByRole('button', { name: 'Add hook' })).toBeNull()
    expect(screen.getByRole('status', { name: 'Loading guardrail hooks' })).toBeInTheDocument()
  })
})

describe('HostAdvancedTab sub-tabs', () => {
  it('Advanced shows Hooks, Env vars and the pointer link', () => {
    renderHeaderMode()

    expect(screen.getByRole('tab', { name: 'Hooks' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Env vars' })).toBeInTheDocument()
    expect(screen.getByText(/Per-tool approval moved to the/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Approvals tab' })).toHaveAttribute(
      'href',
      '/agents/foo/approval-settings'
    )
  })

  it('shows the pointer inside the Hooks panel, which follows the tablist, as a cu-link', () => {
    renderHeaderMode()

    const tablist = screen.getByRole('tablist', { name: 'Advanced settings' })
    const panel = tablist.nextElementSibling as HTMLElement
    expect(panel, 'the panel follows the tablist').toHaveClass('cu-advanced-section')
    expect(within(panel).getByText('Hooks'), 'the Hooks panel').toBeInTheDocument()
    expect(within(panel).getByText(/Per-tool approval moved to the/)).toBeInTheDocument()
    expect(within(panel).getByRole('link', { name: 'Approvals tab' })).toHaveClass('cu-link')
  })

  it('does not show the pointer on Env vars', () => {
    renderHeaderMode()
    fireEvent.click(screen.getByRole('tab', { name: 'Env vars' }))

    expect(screen.getByText('Environment variables'), 'the Env vars panel').toBeInTheDocument()
    expect(screen.queryByText(/Per-tool approval moved to the/)).toBeNull()
    expect(screen.queryByRole('link', { name: 'Approvals tab' })).toBeNull()
  })

  it('allows changing the agent type in Advanced', () => {
    const save = vi.fn().mockResolvedValue(true)
    render(
      <HostAdvancedTab
        busy={false}
        hostName="foo"
        initialLoading={false}
        initialGuardrails={undefined}
        onSaveGuardrails={vi.fn()}
        agentType="stateless"
        onSaveAgentType={save}
      />
    )
    fireEvent.click(screen.getByRole('tab', { name: 'Agent type' }))
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Agent type'), { target: { value: 'stateful' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(save).toHaveBeenCalledWith('stateful')
  })

  it('Advanced renders no Per-tool approval sub-tab', () => {
    renderHeaderMode()

    expect(screen.queryByRole('tab', { name: 'Per-tool approval' })).toBeNull()
    expect(screen.getAllByRole('tab')).toHaveLength(3)
  })
})
