// @vitest-environment jsdom
import React from 'react'
import type { PropsWithChildren, ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthContext } from '@contexts/AuthContext'
import type { AuthContextValue } from '@contexts/AuthContext.types'
import {
  type RenderOptions,
  cleanup,
  fireEvent,
  screen,
  render as testingLibraryRender,
  waitFor,
} from '@testing-library/react'
import type { AppNotification } from '@/uiTypes'
import { installAntdDomEnvironment } from '../../../test/antdDomEnvironment'
import { AppHeader } from '../index'

function AuthContextTestWrapper({ children }: PropsWithChildren) {
  return (
    <AuthContext.Provider value={{ me: null } as AuthContextValue}>{children}</AuthContext.Provider>
  )
}

function render(ui: ReactElement, options?: RenderOptions) {
  return testingLibraryRender(ui, { ...options, wrapper: AuthContextTestWrapper })
}

beforeEach(installAntdDomEnvironment)

const notificationMocks = vi.hoisted(() => ({
  clear: vi.fn(),
  markRead: vi.fn(),
  notifications: [] as AppNotification[],
  unreadCount: 0,
  open: vi.fn(),
  remove: vi.fn(),
  // Mirrors `handleRefreshPendingApprovals` in NotificationsContext, which
  // resolves `void` — `async () => undefined` would pin it to `Promise<undefined>`
  // and reject a `Promise<void>` handed to `mockReturnValueOnce`.
  refresh: vi.fn(async (_options?: { silent?: boolean }): Promise<void> => undefined),
}))

// Rename propagation tests swap this catalog in; default null keeps the
// identifier-fallback path (no catalog) that the legacy assertions rely on.
type AgentsCatalogStub = null | {
  agentNames: string[]
  userAgentNames: string[]
  teamAgentNames: string[]
  agentDisplayByName: Record<string, string>
}
const agentsCatalogMock = vi.hoisted(() => ({
  catalog: null as AgentsCatalogStub,
  loading: false,
}))

vi.mock('@hooks/domain/useAgentsDataController', () => ({
  useAgentsDataController: () => ({
    accessCatalog: agentsCatalogMock.catalog,
    loading: agentsCatalogMock.loading,
  }),
}))

vi.mock('@hooks/domain/useContextsDataController', () => ({
  useContextsDataController: () => ({ contextIds: [] }),
}))

vi.mock('@hooks/domain/useMcpServersDataController', () => ({
  useMcpServersDataController: () => ({ globalMcpServers: [], mcpServersByAgent: {} }),
}))

vi.mock('@hooks/domain/useSearchPluginsAppsController', () => ({
  useSearchPluginsAppsController: () => ({
    plugins: [],
    apps: [],
    loading: false,
    error: null,
    ensureLoaded: vi.fn(async () => undefined),
  }),
}))

vi.mock('@hooks/domain/useTeamsDataController', () => ({
  useTeamsDataController: () => ({
    teams: [],
    teamMembers: [],
    teamDirectory: {},
    loading: false,
    teamDirectoryHydrated: true,
    currentTeamId: '',
    ensureHydrated: vi.fn(async () => undefined),
  }),
}))

vi.mock('@contexts/NavigationContext', () => ({
  useNavigationContext: () => ({
    navItem: 'apps',
    handleNavSelect: vi.fn(),
  }),
}))

vi.mock('@contexts/NotificationsContext', () => ({
  useNotificationsContext: () => ({
    notifications: notificationMocks.notifications,
    unreadNotificationCount: notificationMocks.unreadCount,
    notificationActionById: {},
    pendingApprovals: [],
    pendingApprovalsLoading: false,
    pendingApprovalActionId: null,
    markNotificationsRead: notificationMocks.markRead,
    clearNotifications: notificationMocks.clear,
    removeNotification: notificationMocks.remove,
    handleOpenNotification: notificationMocks.open,
    handleApproveNotification: vi.fn(),
    handleDenyNotification: vi.fn(),
    handleRefreshPendingApprovals: notificationMocks.refresh,
    handleDecidePendingApproval: vi.fn(),
  }),
}))

vi.mock('@hooks/useClickOutside', () => ({ useClickOutside: vi.fn() }))

describe('AppHeader notification tray presentation', () => {
  afterEach(() => {
    cleanup()
    notificationMocks.notifications.length = 0
    notificationMocks.unreadCount = 0
    agentsCatalogMock.catalog = null
    agentsCatalogMock.loading = false
    vi.clearAllMocks()
    vi.unstubAllGlobals()
  })

  it('keeps the unread indicator as a dot inside the notification control', () => {
    notificationMocks.unreadCount = 4
    render(<AppHeader />)

    const badge = screen.getByTestId('notification-bell-badge')
    const bell = screen.getByTestId('notification-bell')
    expect(badge.querySelector('.ant-badge-dot')).toBeTruthy()
    expect(badge.querySelector('.ant-badge-count')).toBeNull()
    expect(badge.contains(bell)).toBe(true)
  })

  // Rename propagation: the tray header shows the catalog display name
  // (spec.host); pseudo-agents absent from the catalog pass through as-is.
  it('shows the agent display name from the access catalog in the tray', () => {
    agentsCatalogMock.catalog = {
      agentNames: ['research-agent'],
      userAgentNames: ['research-agent'],
      teamAgentNames: [],
      agentDisplayByName: { 'research-agent': 'Research agent' },
    }
    notificationMocks.notifications.push(
      {
        id: 'notification-1',
        kind: 'assistant_reply' as const,
        agentName: 'research-agent',
        text: 'Your answer is ready.',
        timestamp: Date.now(),
        read: true,
      },
      {
        id: 'notification-2',
        kind: 'assistant_reply' as const,
        agentName: 'Workflows',
        text: 'Workflow finished.',
        timestamp: Date.now(),
        read: true,
      }
    )

    render(<AppHeader />)
    fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))

    expect(screen.getByText('Research agent')).toBeTruthy()
    expect(screen.getByText('Workflows')).toBeTruthy()
    expect(screen.queryByText('research-agent')).toBeNull()
  })

  // QA parity with the control-ui header fix: while the access catalog (the
  // display-name map) is still loading, the tray agent line is a skeleton —
  // never a flash of the raw slug.
  it('skeletonizes the tray agent line while the access catalog loads', () => {
    agentsCatalogMock.loading = true
    notificationMocks.notifications.push({
      id: 'notification-1',
      kind: 'assistant_reply' as const,
      agentName: 'research-agent',
      text: 'Your answer is ready.',
      timestamp: Date.now(),
      read: true,
    })

    render(<AppHeader />)
    fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))

    expect(screen.getByRole('status', { name: 'Loading agent name' })).toBeTruthy()
    expect(screen.queryByText('research-agent')).toBeNull()
  })

  it('opens a notification when its card surface is clicked', async () => {
    const notification = {
      id: 'notification-1',
      kind: 'assistant_reply' as const,
      agentName: 'Research agent',
      text: 'Your answer is ready.',
      timestamp: Date.now(),
      read: true,
    }
    notificationMocks.notifications.push(notification)

    render(<AppHeader />)
    fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))
    expect(screen.getByText('Inbox (1)')).toBeTruthy()
    expect(screen.queryByText('1 item')).toBeNull()
    fireEvent.click(screen.getByTestId('notification-menu-item'))

    expect(notificationMocks.open).toHaveBeenCalledWith(notification)
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Notifications and approvals' })).toBeNull()
    })
  })

  it('opens through the controlled command request and preserves tray lifecycle', async () => {
    const { rerender } = render(<AppHeader notificationOpenRequestId={0} />)

    rerender(<AppHeader notificationOpenRequestId={1} />)

    expect(screen.getByRole('dialog', { name: 'Notifications and approvals' })).toBeTruthy()
    await waitFor(() => expect(notificationMocks.refresh).toHaveBeenCalledOnce())
  })

  it('does not show the empty notification state before the open refresh settles', async () => {
    let resolveRefresh: (() => void) | undefined
    notificationMocks.refresh.mockReturnValueOnce(
      new Promise<void>(resolve => {
        resolveRefresh = resolve
      })
    )

    render(<AppHeader />)
    fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))

    expect(screen.getByRole('dialog', { name: 'Notifications and approvals' })).toBeTruthy()
    expect(screen.queryByText('No notifications or pending approvals right now.')).toBeNull()

    resolveRefresh?.()

    await waitFor(() => {
      expect(screen.getByText('No notifications or pending approvals right now.')).toBeTruthy()
    })
  })

  it('renders the empty tray content on a single transparent card surface', async () => {
    render(<AppHeader />)
    fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))

    await waitFor(() => {
      expect(screen.getByText('No notifications or pending approvals right now.')).toBeTruthy()
    })

    const tray = screen.getByRole('dialog', { name: 'Notifications and approvals' })
    const card = tray.matches('.notification-tray-content')
      ? tray
      : tray.querySelector<HTMLElement>('.notification-tray-content')
    expect(card).toBeTruthy()
    expect(card?.classList.contains('ant-card-bordered')).toBe(false)
    expect(card?.style.backgroundColor).toBe('transparent')
    expect(card?.style.boxShadow).toBe('none')
  })

  it('opens a clickable notification card with the keyboard', () => {
    const notification = {
      id: 'notification-1',
      kind: 'assistant_reply' as const,
      agentName: 'Research agent',
      text: 'Your answer is ready.',
      timestamp: Date.now(),
      read: true,
    }
    notificationMocks.notifications.push(notification)

    render(<AppHeader />)
    fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))
    const card = screen.getByTestId('notification-menu-item')

    expect(card.getAttribute('role')).toBe('button')
    expect(card.getAttribute('tabindex')).toBe('0')
    fireEvent.keyDown(card, { key: 'Enter' })

    expect(notificationMocks.open).toHaveBeenCalledWith(notification)
  })

  it('keeps approval-required notification cards non-clickable', () => {
    const notification = {
      id: 'approval-1',
      kind: 'approval_required' as const,
      agentName: 'Workflow agent',
      text: 'Deploy needs your approval.',
      timestamp: Date.now(),
      read: false,
      approval: {
        taskId: 'task-1',
        requestId: 'request-1',
        displayName: 'Deploy',
      },
    }
    notificationMocks.notifications.push(notification)

    render(<AppHeader />)
    fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))
    const card = screen.getByTestId('notification-menu-item')

    expect(card.getAttribute('role')).toBeNull()
    expect(card.getAttribute('tabindex')).toBeNull()
    fireEvent.click(card)

    expect(notificationMocks.open).not.toHaveBeenCalled()
  })

  it('does not open a notification when its delete button is clicked', () => {
    const notification = {
      id: 'notification-1',
      kind: 'assistant_reply' as const,
      agentName: 'Research agent',
      text: 'Your answer is ready.',
      timestamp: Date.now(),
      read: true,
    }
    notificationMocks.notifications.push(notification)

    render(<AppHeader />)
    fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete notification' }))

    expect(notificationMocks.remove).toHaveBeenCalledWith(notification.id)
    expect(notificationMocks.open).not.toHaveBeenCalled()
  })

  it('waits for embedded app bounds before showing the drawer', async () => {
    const onShellOverlayOpenChange = vi.fn()
    const onNotificationTrayOpenChange = vi.fn()
    const { rerender } = render(
      <AppHeader
        notificationTrayMode="drawer"
        notificationTrayReady={false}
        onNotificationTrayOpenChange={onNotificationTrayOpenChange}
        onShellOverlayOpenChange={onShellOverlayOpenChange}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))

    await waitFor(() => {
      expect(onNotificationTrayOpenChange).toHaveBeenLastCalledWith(true)
      expect(onShellOverlayOpenChange).toHaveBeenLastCalledWith(false)
    })
    expect(screen.queryByRole('dialog', { name: 'Notifications and approvals' })).toBeNull()

    rerender(
      <AppHeader
        notificationTrayMode="drawer"
        notificationTrayReady
        onNotificationTrayOpenChange={onNotificationTrayOpenChange}
        onShellOverlayOpenChange={onShellOverlayOpenChange}
      />
    )

    expect(document.querySelector('.ant-drawer')).not.toBeNull()
  })

  it('aligns the embedded-app drawer to the measured embed slot edge', () => {
    render(
      <AppHeader notificationTrayMode="drawer" notificationTrayReady notificationTrayLeft={416} />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))

    const tray = screen.getByRole('dialog', { name: 'Notifications and approvals' })
    const wrapper = tray.closest('.ant-drawer-content-wrapper') as HTMLElement | null
    expect(wrapper).not.toBeNull()
    expect(wrapper?.style.left).toBe('416px')
  })

  it('keeps the existing floating overlay outside embedded apps', async () => {
    const onShellOverlayOpenChange = vi.fn()
    render(<AppHeader onShellOverlayOpenChange={onShellOverlayOpenChange} />)

    fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))

    await waitFor(() => {
      expect(onShellOverlayOpenChange).toHaveBeenLastCalledWith(true)
    })
    expect(document.querySelector('.ant-drawer')).toBeNull()
  })

  it('uses the shared search label at constrained widths', () => {
    vi.stubGlobal('innerWidth', 1200)

    render(<AppHeader />)

    const search = screen.getByRole('textbox', { name: 'Search' })
    expect(search.getAttribute('placeholder')).toBe('Search')
    expect(search.getAttribute('title')).toBe('Search')
  })

  it('uses the shared search label above the constrained-width breakpoint', () => {
    vi.stubGlobal('innerWidth', 1400)

    render(<AppHeader />)

    const search = screen.getByRole('textbox', { name: 'Search' })
    expect(search.getAttribute('placeholder')).toBe('Search')
    expect(search.getAttribute('title')).toBe('Search')
  })

  it('opens and focuses the existing global search for a command request', () => {
    const { rerender } = render(<AppHeader searchFocusRequestId={0} />)
    const other = document.createElement('button')
    document.body.append(other)
    other.focus()

    rerender(<AppHeader searchFocusRequestId={1} />)

    const search = screen.getByRole('textbox', { name: 'Search' })
    expect(document.activeElement).toBe(search)
    expect(search.getAttribute('aria-label')).toBe('Search')
    other.remove()
  })
})
