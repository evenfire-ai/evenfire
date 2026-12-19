// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, waitFor } from '@testing-library/react'
import { AGENT_WORKSPACE_ROUTES, DESKTOP_ROUTES } from '@constants/navigation'
import {
  installAppControllerClerum,
  renderAppController,
} from '../domain/__tests__/__fixtures__/appControllerHarness'
import { uninstallMockClerum } from '../domain/__tests__/__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/**
 * Settings > Agents and the side chat share a screen. Opening the drawer
 * selects a conversation (`keepNavItem`) and must not open that agent's
 * workspace or change the section the user already opened. The Agents
 * breadcrumb leaves the workspace and leaves the drawer's chat in place.
 */
describe('useAppController — agents page with the side chat open', () => {
  let unmount: (() => void) | null = null

  afterEach(() => {
    unmount?.()
    unmount = null
    vi.restoreAllMocks()
    uninstallMockClerum()
  })

  it('does not open an agent workspace or change its section when the drawer selects a chat', async () => {
    installAppControllerClerum({ agentNames: ['jose', 'alpha'] })
    const app = renderAppController()
    unmount = app.unmount

    await waitFor(() => expect(app.result.current.isAuthenticated).toBe(true))
    await waitFor(() => expect(app.result.current.initialExperienceLoading).toBe(false))

    act(() => {
      app.result.current.handleNavSelect(DESKTOP_ROUTES.agents)
    })
    expect(app.result.current.navItem).toBe(DESKTOP_ROUTES.agents)
    expect(app.result.current.agentWorkspaceAgent).toBeNull()

    act(() => {
      app.result.current.handleSelectChatAgent('jose', {
        chatId: 'chat-jose',
        title: "Jose's Agent",
        selectLatest: false,
        keepNavItem: true,
      })
    })

    expect(app.result.current.navItem).toBe(DESKTOP_ROUTES.agents)
    expect(app.result.current.selectedAgent).toBe('jose')
    expect(app.result.current.agentWorkspaceAgent).toBeNull()
    expect(app.result.current.selectedAgentRoute).toBe(AGENT_WORKSPACE_ROUTES.connectors)

    act(() => {
      app.result.current.handleOpenAgentWorkspace('alpha', AGENT_WORKSPACE_ROUTES.members)
    })
    expect(app.result.current.agentWorkspaceAgent).toBe('alpha')
    expect(app.result.current.selectedAgentRoute).toBe(AGENT_WORKSPACE_ROUTES.members)

    act(() => {
      app.result.current.handleSelectChatAgent('jose', {
        chatId: 'chat-jose',
        title: "Jose's Agent",
        selectLatest: false,
        keepNavItem: true,
      })
    })

    expect(app.result.current.navItem).toBe(DESKTOP_ROUTES.agents)
    expect(app.result.current.selectedAgent).toBe('jose')
    expect(app.result.current.agentWorkspaceAgent).toBe('alpha')
    expect(app.result.current.selectedAgentRoute).toBe(AGENT_WORKSPACE_ROUTES.members)

    act(() => {
      app.result.current.handleBackToAgents()
    })

    expect(app.result.current.navItem).toBe(DESKTOP_ROUTES.agents)
    expect(app.result.current.agentWorkspaceAgent).toBeNull()
    expect(app.result.current.selectedAgent).toBe('jose')
    expect(app.result.current.selectedAgentRoute).toBe(AGENT_WORKSPACE_ROUTES.connectors)
  })
})
