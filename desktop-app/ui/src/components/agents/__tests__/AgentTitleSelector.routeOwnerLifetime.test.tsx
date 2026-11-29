// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { installAntdDomEnvironment } from '../../../test/antdDomEnvironment'
import { AgentTitleSelector } from '../AgentTitleSelector'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => cleanup())

describe('AgentTitleSelector route-menu ownership', () => {
  it('keeps route actions available when their catalog row disappears', async () => {
    installAntdDomEnvironment()
    const onSelectAgent = vi.fn()
    const onOpenRoute = vi.fn()
    const props = {
      ariaLabel: 'Switch chat agent',
      emptyLabel: 'No agents',
      selectedId: 'alpha',
      selectedLabel: 'Alpha',
      onSelectAgent,
      onOpenRoute,
    }
    const view = render(
      <AgentTitleSelector
        {...props}
        options={[
          { id: 'alpha', label: 'Alpha' },
          { id: 'beta', label: 'Beta' },
        ]}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Switch chat agent' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open Beta sections' }))
    view.rerender(<AgentTitleSelector {...props} options={[{ id: 'alpha', label: 'Alpha' }]} />)

    expect(screen.queryByRole('menuitem', { name: 'Beta' })).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Connectors' }))

    expect(onOpenRoute).toHaveBeenCalledOnce()
    expect(onOpenRoute).toHaveBeenCalledWith('beta', 'mcp-servers')
    expect(onSelectAgent).not.toHaveBeenCalled()
  })
})
