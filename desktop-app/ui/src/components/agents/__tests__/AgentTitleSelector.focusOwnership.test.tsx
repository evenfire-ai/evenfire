// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Dropdown } from 'antd'
import { installAntdDomEnvironment } from '../../../test/antdDomEnvironment'
import { AgentTitleSelector } from '../AgentTitleSelector'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => cleanup())

function renderWithEarlierPopup(options: Array<{ id: string; label: string }>) {
  installAntdDomEnvironment()
  render(
    <>
      <Dropdown
        open
        autoFocus={false}
        menu={{ items: [{ key: 'other', label: <button>Other menu target</button> }] }}
      >
        <button>Other menu trigger</button>
      </Dropdown>
      <AgentTitleSelector
        ariaLabel="Switch chat agent"
        emptyLabel="No agents"
        options={options}
        selectedId="alpha"
        selectedLabel="Alpha"
        onSelectAgent={() => undefined}
        onOpenRoute={() => undefined}
      />
    </>
  )
}

describe('AgentTitleSelector focus ownership', () => {
  it('focuses its own enabled action when another AntD popup is mounted first', async () => {
    renderWithEarlierPopup([{ id: 'alpha', label: 'Alpha' }])

    fireEvent.click(screen.getByRole('button', { name: 'Switch chat agent' }))
    const otherTarget = screen.getByRole('button', { name: 'Other menu target' })
    const ownTarget = screen.getByRole('menuitem', { name: 'Alpha' })
    await new Promise(resolve => window.setTimeout(resolve, 100))

    expect(document.activeElement).toBe(ownTarget)
    expect(document.activeElement).not.toBe(otherTarget)
  })

  it('focuses this row route action when another AntD popup is mounted first', async () => {
    renderWithEarlierPopup([{ id: 'alpha', label: 'Alpha' }])

    fireEvent.click(screen.getByRole('button', { name: 'Switch chat agent' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open Alpha sections' }))
    const firstRouteAction = screen.getByRole('menuitem', { name: 'Connectors' })
    const routeMenu = screen.getAllByRole('menu').find(menu => menu.contains(firstRouteAction))
    if (!routeMenu) throw new Error('Expected the AgentTitleSelector route menu')
    const otherTarget = screen.getByRole('button', { name: 'Other menu target' })
    await new Promise(resolve => window.setTimeout(resolve, 100))

    expect(routeMenu.contains(firstRouteAction)).toBe(true)
    expect(document.activeElement).toBe(firstRouteAction)
    expect(document.activeElement).not.toBe(otherTarget)
  })

  it('leaves focus on the trigger when the empty menu has no enabled action', async () => {
    renderWithEarlierPopup([])

    const trigger = screen.getByRole('button', { name: 'Switch chat agent' })
    trigger.focus()
    fireEvent.click(trigger)
    await new Promise(resolve => window.setTimeout(resolve, 100))

    expect(screen.getByText('No agents')).not.toBeNull()
    expect(document.activeElement).toBe(trigger)
    expect(document.activeElement).not.toBe(
      screen.getByRole('button', { name: 'Other menu target' })
    )
    expect(screen.getAllByRole('menu')[1]?.querySelector('[role="menuitem"]')).toBeNull()
  })
})
