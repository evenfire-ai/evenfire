// @vitest-environment jsdom
import React from 'react'
import type { PropsWithChildren, ReactElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AuthContext } from '@contexts/AuthContext'
import type { AuthContextValue } from '@contexts/AuthContext.types'
import {
  type RenderOptions,
  act,
  cleanup,
  fireEvent,
  screen,
  render as testingLibraryRender,
  waitFor,
  within,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import type { AppNotification } from '@/uiTypes'
import type { PendingWorkflowApproval } from '../../../../../src/types'
import { AppHeader } from '../index'

const RENDERER_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

function AuthContextTestWrapper({ children }: PropsWithChildren) {
  return (
    <AuthContext.Provider
      value={
        {
          isAuthenticated: true,
          me: null,
          presentationLifetimeId: 'notification-test-lifetime',
        } as unknown as AuthContextValue
      }
    >
      {children}
    </AuthContext.Provider>
  )
}

function render(ui: ReactElement, options?: RenderOptions) {
  return testingLibraryRender(ui, { ...options, wrapper: AuthContextTestWrapper })
}

const notificationMocks = vi.hoisted(() => ({
  approve: vi.fn(),
  deny: vi.fn(),
  clear: vi.fn(),
  markRead: vi.fn(),
  notifications: [] as AppNotification[],
  approvals: [] as PendingWorkflowApproval[],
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
    unreadNotificationCount: 0,
    notificationActionById: {},
    pendingApprovals: notificationMocks.approvals,
    pendingApprovalsLoading: false,
    pendingApprovalActionId: null,
    markNotificationsRead: notificationMocks.markRead,
    clearNotifications: notificationMocks.clear,
    removeNotification: notificationMocks.remove,
    handleOpenNotification: notificationMocks.open,
    handleApproveNotification: notificationMocks.approve,
    handleDenyNotification: notificationMocks.deny,
    handleRefreshPendingApprovals: notificationMocks.refresh,
    handleDecidePendingApproval: vi.fn(),
  }),
}))

vi.mock('@hooks/useClickOutside', () => ({ useClickOutside: vi.fn() }))

describe('AppHeader notification tray presentation', () => {
  afterEach(() => {
    cleanup()
    notificationMocks.notifications.length = 0
    notificationMocks.approvals.length = 0
    agentsCatalogMock.catalog = null
    agentsCatalogMock.loading = false
    vi.clearAllMocks()
    vi.unstubAllGlobals()
  })

  it('keeps real tray loading and empty heights stable and top-aligns populated overlay and drawer lists', async () => {
    let settleRefresh: () => void = () => undefined
    notificationMocks.refresh.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          settleRefresh = resolve
        })
    )

    const { rerender } = render(<AppHeader />)
    fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))
    await screen.findByRole('status', { name: 'Loading notifications and approvals' })

    const browser = await chromium.launch()
    try {
      const page = await browser.newPage({ viewport: { width: 720, height: 480 } })
      const installTray = async (tray: HTMLElement) => {
        await page.setContent(
          `<!doctype html><div id="tray-host" style="position:absolute;top:10px;right:10px">${tray.outerHTML}</div>`
        )
        await page.addStyleTag({
          content: readFileSync(path.join(RENDERER_SRC, 'styles.css'), 'utf8'),
        })
        await page.addStyleTag({
          content: readFileSync(path.join(RENDERER_SRC, 'styles/tokens.css'), 'utf8'),
        })
        await page.addStyleTag({ content: '* { transition: none !important; }' })
      }

      await installTray(screen.getByRole('dialog', { name: 'Notifications and approvals' }))
      const loading = await page.locator('.notification-menu-body').evaluate(element => {
        const body = element as HTMLElement
        const child = body.firstElementChild as HTMLElement
        return {
          bodyHeight: body.getBoundingClientRect().height,
          minHeight: getComputedStyle(body).minHeight,
          childTop: child.getBoundingClientRect().top,
          bodyTop: body.getBoundingClientRect().top,
          childHeight: child.getBoundingClientRect().height,
          bodyCenter: body.getBoundingClientRect().top + body.getBoundingClientRect().height / 2,
          childCenter: child.getBoundingClientRect().top + child.getBoundingClientRect().height / 2,
        }
      })
      expect(loading.minHeight).toBe('54px')
      expect(Math.abs(loading.childCenter - loading.bodyCenter)).toBeLessThan(1)

      await act(async () => settleRefresh())
      const emptyTray = screen.getByRole('dialog', { name: 'Notifications and approvals' })
      expect(emptyTray.querySelector('.notification-menu-empty')).not.toBeNull()
      await installTray(emptyTray)
      const empty = await page.locator('.notification-menu-body').evaluate(element => {
        const body = element as HTMLElement
        const child = body.firstElementChild as HTMLElement
        return {
          bodyHeight: body.getBoundingClientRect().height,
          minHeight: getComputedStyle(body).minHeight,
          bodyCenter: body.getBoundingClientRect().top + body.getBoundingClientRect().height / 2,
          childCenter: child.getBoundingClientRect().top + child.getBoundingClientRect().height / 2,
        }
      })
      expect(empty.bodyHeight).toBe(loading.bodyHeight)
      expect(empty.minHeight).toBe('54px')
      expect(Math.abs(empty.childCenter - empty.bodyCenter)).toBeLessThan(1)

      const timestamp = Date.now()
      notificationMocks.notifications.push(
        ...Array.from(
          { length: 3 },
          (_, index): AppNotification => ({
            id: `notification-${index}`,
            kind: 'assistant_reply',
            agentName: `Agent ${index}`,
            text: `Notification ${index}: The deployment is ready.`,
            timestamp: timestamp - index,
            read: true,
          })
        )
      )
      rerender(<AppHeader />)
      const overlayTray = screen.getByRole('dialog', { name: 'Notifications and approvals' })
      expect(overlayTray.querySelectorAll('[data-testid="notification-menu-item"]')).toHaveLength(3)
      await installTray(overlayTray)

      for (const mode of ['overlay', 'drawer'] as const) {
        if (mode === 'drawer') {
          rerender(<AppHeader notificationTrayMode="drawer" notificationTrayReady />)
        }
        const tray = screen.getByRole('dialog', { name: 'Notifications and approvals' })
        if (mode === 'drawer') {
          expect(tray.classList.contains('notification-menu--app-drawer')).toBe(true)
          await page.setViewportSize({ width: 1280, height: 800 })
          await page.setContent(
            `<!doctype html><html><body style="margin:0">${tray.outerHTML}</body></html>`
          )
          await page.addStyleTag({
            content: readFileSync(path.join(RENDERER_SRC, 'styles.css'), 'utf8'),
          })
          await page.addStyleTag({
            content: readFileSync(path.join(RENDERER_SRC, 'styles/tokens.css'), 'utf8'),
          })
        }
        const populated = await page.locator('.notification-menu-body').evaluate(element => {
          const body = element as HTMLElement
          const firstContent = body.firstElementChild as HTMLElement
          const bodyStyle = getComputedStyle(body)
          const firstContentOffset =
            firstContent.getBoundingClientRect().top - body.getBoundingClientRect().top
          const before = body.scrollTop
          body.scrollTop = body.scrollHeight
          return {
            minHeight: bodyStyle.minHeight,
            firstContentOffset,
            paddingTop: Number.parseFloat(bodyStyle.paddingTop),
            canScroll: body.scrollHeight > body.clientHeight,
            reachedEnd: body.scrollTop > before,
            contentFits: firstContent.scrollHeight === firstContent.clientHeight,
          }
        })
        expect(populated.minHeight).toBe('54px')
        expect(populated.firstContentOffset).toBeGreaterThanOrEqual(populated.paddingTop)
        expect(populated.firstContentOffset - populated.paddingTop).toBeLessThan(2)
      }

      notificationMocks.notifications.push(
        ...Array.from(
          { length: 15 },
          (_, index): AppNotification => ({
            id: `long-notification-${index}`,
            kind: 'assistant_reply',
            agentName: `Long agent ${index}`,
            text: `Notification ${index}: ${'Additional detail that should expand naturally. '.repeat(8)}`,
            timestamp: timestamp - index - 3,
            read: true,
          })
        )
      )
      for (const mode of ['overlay', 'drawer'] as const) {
        rerender(
          <AppHeader notificationTrayMode={mode} notificationTrayReady={mode === 'drawer'} />
        )
        const tray = screen.getByRole('dialog', { name: 'Notifications and approvals' })
        if (mode === 'drawer') {
          expect(tray.classList.contains('notification-menu--app-drawer')).toBe(true)
          await page.setViewportSize({ width: 1280, height: 800 })
          await page.setContent(
            `<!doctype html><html><body style="margin:0">${tray.outerHTML}</body></html>`
          )
          await page.addStyleTag({
            content: readFileSync(path.join(RENDERER_SRC, 'styles.css'), 'utf8'),
          })
          await page.addStyleTag({
            content: readFileSync(path.join(RENDERER_SRC, 'styles/tokens.css'), 'utf8'),
          })
        } else {
          await page.setViewportSize({ width: 720, height: 480 })
          await installTray(tray)
        }
        const longContent = await page.locator('.notification-menu-body').evaluate(element => {
          const body = element as HTMLElement
          const firstContent = body.firstElementChild as HTMLElement
          const before = body.scrollTop
          body.scrollTop = body.scrollHeight
          return {
            canScroll: body.scrollHeight > body.clientHeight,
            reachedEnd: body.scrollTop > before,
            contentFits: firstContent.scrollHeight === firstContent.clientHeight,
          }
        })
        expect(longContent.canScroll).toBe(true)
        expect(longContent.reachedEnd).toBe(true)
        expect(longContent.contentFits).toBe(true)
      }
    } finally {
      await browser.close()
    }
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

    expect(
      screen.getByText('Research agent', { selector: '.notification-menu-agent' })
    ).toBeTruthy()
    expect(screen.getByText('Workflows', { selector: '.notification-menu-agent' })).toBeTruthy()
    expect(
      screen.queryByText('research-agent', { selector: '.notification-menu-agent' })
    ).toBeNull()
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

    const agentLine = screen
      .getByTestId('notification-menu-item')
      .querySelector('.notification-menu-agent')
    expect(agentLine?.querySelector('.notification-menu-agent-skeleton')).not.toBeNull()
    expect(
      screen.queryByText('research-agent', { selector: '.notification-menu-agent' })
    ).toBeNull()
  })

  it('opens a notification when its card surface is clicked', () => {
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
    expect(screen.queryByRole('dialog', { name: 'Notifications and approvals' })).toBeNull()
  })

  it('opens through the controlled command request and preserves tray lifecycle', async () => {
    const { rerender } = render(<AppHeader notificationOpenRequestId={0} />)

    rerender(<AppHeader notificationOpenRequestId={1} />)

    expect(screen.getByRole('dialog', { name: 'Notifications and approvals' })).toBeTruthy()
    await waitFor(() => expect(notificationMocks.refresh).toHaveBeenCalledOnce())
  })

  it('shows a loading indicator until an empty notification tray is confirmed', async () => {
    let resolveRefresh: (() => void) | undefined
    notificationMocks.refresh.mockReturnValueOnce(
      new Promise<void>(resolve => {
        resolveRefresh = resolve
      })
    )

    render(<AppHeader />)
    fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))

    expect(screen.getByRole('dialog', { name: 'Notifications and approvals' })).toBeTruthy()
    expect(screen.getByRole('status', { name: 'Loading notifications and approvals' })).toBeTruthy()
    expect(screen.queryByText('No notifications or pending approvals right now.')).toBeNull()

    resolveRefresh?.()

    await waitFor(() => {
      expect(screen.getByText('No notifications or pending approvals right now.')).toBeTruthy()
    })
  })

  it('shows available inbox items during refresh and the empty state when cleared', async () => {
    const notification = {
      id: 'notification-1',
      kind: 'assistant_reply' as const,
      agentName: 'Research agent',
      text: 'Your answer is ready.',
      timestamp: Date.now(),
      read: true,
    }
    notificationMocks.notifications.push(notification)
    let resolveRefresh = () => {}
    notificationMocks.refresh.mockReturnValueOnce(
      new Promise<void>(resolve => {
        resolveRefresh = resolve
      })
    )

    const { rerender } = render(<AppHeader />)
    fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))
    expect(screen.getByText('Your answer is ready.')).toBeTruthy()
    expect(screen.queryByRole('status', { name: 'Loading notifications and approvals' })).toBeNull()
    await act(async () => resolveRefresh())

    notificationMocks.clear.mockImplementationOnce(() => {
      notificationMocks.notifications.length = 0
    })
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    rerender(<AppHeader />)

    expect(screen.getByText('No notifications or pending approvals right now.')).toBeTruthy()
    expect(screen.queryByText('Your answer is ready.')).toBeNull()
  })

  it.each(['{Enter}', ' '])('opens a notification from its title with %s', async key => {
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

    const title = within(card).getByRole('button', { name: 'Research agent' })
    expect(within(card).queryByRole('button', { name: 'Open' })).toBeNull()
    title.focus()
    await userEvent.keyboard(key)

    expect(notificationMocks.open).toHaveBeenCalledExactlyOnceWith(notification)
    expect(screen.queryByRole('dialog', { name: 'Notifications and approvals' })).toBeNull()
  })

  it('keeps a plugin link independent of the notification title action', () => {
    const notification: AppNotification = {
      id: 'notification-plugin-target',
      kind: 'sdk_notification',
      agentName: 'Report plugin',
      text: '[Read the report](https://example.test/report)',
      timestamp: Date.now(),
      read: true,
      sdk: {
        deliveryId: 'delivery',
        notificationId: 'plugin-alert',
        recipeNamespace: 'reports',
        recipeName: 'report-plugin',
        callerRef: 'caller',
        eventType: 'report.ready',
        title: 'Report ready',
        body: 'Read the report',
      },
    }
    notificationMocks.notifications.push(notification)

    render(<AppHeader />)
    fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))
    const card = screen.getByTestId('notification-menu-item')
    const link = within(card).getByRole('link', { name: 'Read the report' })
    expect(link.getAttribute('href')).toBe('https://example.test/report')
    link.addEventListener('click', event => event.preventDefault(), { once: true })
    fireEvent.click(link)
    expect(notificationMocks.open).not.toHaveBeenCalled()

    fireEvent.click(within(card).getByRole('button', { name: 'Report plugin' }))
    expect(notificationMocks.open).toHaveBeenCalledExactlyOnceWith(notification)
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

  it('keeps pending approval actions independent and removes only the Approved chip', () => {
    const pending: AppNotification = {
      id: 'pending-approval',
      kind: 'approval_required',
      agentName: 'Workflow agent',
      text: 'Waiting.',
      timestamp: Date.now(),
      read: true,
      approval: { taskId: 'task', requestId: 'request', displayName: 'Review deployment' },
    }
    notificationMocks.notifications.push(
      pending,
      { ...pending, id: 'approved', approvalState: 'approved' },
      { ...pending, id: 'denied', approvalState: 'denied' },
      { ...pending, id: 'decided-elsewhere', approvalState: 'already_decided' }
    )

    render(<AppHeader />)
    fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))
    const [pendingCard, approvedCard, deniedCard, neutralCard] =
      screen.getAllByTestId('notification-menu-item')
    assert(pendingCard && approvedCard && deniedCard && neutralCard)
    const approve = within(pendingCard).getByRole('button', { name: 'Approve' })
    const deny = within(pendingCard).getByRole('button', { name: 'Deny' })
    const remove = within(pendingCard).getByRole('button', { name: 'Delete notification' })
    fireEvent.click(approve)
    fireEvent.click(deny)
    fireEvent.click(remove)

    expect(notificationMocks.approve).toHaveBeenCalledExactlyOnceWith(pending)
    expect(notificationMocks.deny).toHaveBeenCalledExactlyOnceWith(pending)
    expect(notificationMocks.remove).toHaveBeenCalledExactlyOnceWith(pending.id)
    expect(notificationMocks.open).not.toHaveBeenCalled()
    expect(deny.compareDocumentPosition(remove) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(within(approvedCard).getByText('Approval needed')).toBeTruthy()
    expect(within(approvedCard).queryByText('Approved', { exact: true })).toBeNull()
    expect(within(approvedCard).queryByRole('button', { name: 'Approve' })).toBeNull()
    expect(within(deniedCard).getByText('Denied', { exact: true })).toBeTruthy()
    // A request the Host says was decided elsewhere offers no decision and claims none.
    expect(within(neutralCard).queryByRole('button', { name: 'Approve' })).toBeNull()
    expect(within(neutralCard).queryByRole('button', { name: 'Deny' })).toBeNull()
    expect(within(neutralCard).queryByText('Denied', { exact: true })).toBeNull()
  })

  it('renders a plugin alert without a target as a non-interactive card', () => {
    notificationMocks.notifications.push({
      id: 'plugin-notification',
      kind: 'sdk_notification',
      agentName: 'Plugin report',
      text: '# Summary\n\nUse the [report](https://example.test/report) for details.',
      timestamp: Date.now(),
      read: true,
    })

    render(<AppHeader />)
    fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))
    const card = screen.getByTestId('notification-menu-item')

    expect(within(card).getByRole('heading', { name: 'Summary' })).toBeTruthy()
    expect(within(card).getByRole('link', { name: 'report' }).getAttribute('href')).toBe(
      'https://example.test/report'
    )
    expect(within(card).getByText('Plugin notification')).toBeTruthy()
    expect(
      within(card)
        .getAllByRole('button')
        .map(button => button.getAttribute('aria-label'))
    ).toEqual(['Delete notification'])
    expect(card.getAttribute('role')).toBeNull()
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

  it('aligns inbox typography, previews, chips, and footer controls in Chromium', async () => {
    const timestamp = Date.now()
    const longBody = [
      '# Report ready',
      'A short paragraph with **important text** and `details`.',
      ...Array.from({ length: 12 }, () => 'Additional details are available here.'),
    ].join('\n\n')
    const reply: AppNotification = {
      id: 'reply',
      kind: 'assistant_reply',
      agentName: 'Research agent',
      text: longBody,
      timestamp,
      read: true,
    }
    notificationMocks.notifications.push(
      reply,
      {
        ...reply,
        id: 'approval',
        kind: 'approval_required',
        agentName: 'Release agent',
        text: 'Review deployment.',
        approval: { taskId: 'task', requestId: 'request' },
      },
      {
        ...reply,
        id: 'plugin',
        kind: 'sdk_notification',
        agentName: 'A plugin with a long title that should not push the timestamp out',
        text: longBody,
        sdk: {
          deliveryId: 'receipt',
          notificationId: 'report-update',
          recipeNamespace: 'reports',
          recipeName: 'report-plugin',
          callerRef: 'caller',
          eventType: 'report.ready',
          title: 'Report ready',
          body: longBody,
        },
      },
      {
        ...reply,
        id: 'workflow',
        kind: 'workflow_completed',
        agentName: 'Workflows',
        text: 'Results are ready.',
        workflow: {
          namespace: 'workspace',
          name: 'release',
          runId: 'workflow-run',
          approvalRequestId: 'workflow-approval',
          phase: 'Succeeded',
          completedAt: new Date(timestamp).toISOString(),
        },
      }
    )
    notificationMocks.approvals.push({
      id: 'workflow-approval',
      recipeNamespace: 'workspace',
      recipeName: 'Release workflow',
      requestedAt: new Date(timestamp).toISOString(),
      expiresAt: new Date(timestamp + 600_000).toISOString(),
      payload: { message: 'Authorize the release?' },
      correlation: { stepId: 'review' },
      target: { userId: null, teamId: null, teamName: null },
    })

    render(<AppHeader />)
    fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))
    const tray = screen.getByRole('dialog', { name: 'Notifications and approvals' })
    const browser = await chromium.launch()
    try {
      const page = await browser.newPage({ viewport: { width: 720, height: 1100 } })
      await page.setContent(
        `<!doctype html><div style="position:absolute;top:10px;right:10px">${tray.outerHTML}</div>`
      )
      await page.addStyleTag({
        content: readFileSync(path.join(RENDERER_SRC, 'styles.css'), 'utf8'),
      })
      await page.addStyleTag({
        content: readFileSync(path.join(RENDERER_SRC, 'styles/tokens.css'), 'utf8'),
      })

      await page.addStyleTag({ content: '* { transition: none !important; }' })

      for (const theme of ['light', 'dark']) {
        for (const width of [720, 320]) {
          await page.setViewportSize({ width, height: 1100 })
          await page
            .locator('html')
            .evaluate((html, value) => html.setAttribute('data-theme', value), theme)
          const cards = await page
            .locator(
              '[data-testid="notification-menu-item"], [data-testid="workflow-approval-card"]'
            )
            .evaluateAll(items => {
              function typography(element: Element) {
                const css = getComputedStyle(element)
                return [css.fontSize, css.fontWeight, css.lineHeight] as const
              }
              function requirePart(item: Element, selector: string) {
                const part = item.querySelector<HTMLElement>(selector)
                if (!part) throw new Error(`Notification is missing ${selector}`)
                return part
              }
              return items.map(item => {
                const header = requirePart(
                  item,
                  '.notification-menu-item-header, .notification-item-head'
                )
                const title = requirePart(
                  item,
                  '.notification-menu-agent, .notification-item-recipe'
                )
                const time = requirePart(item, '.notification-menu-time, .notification-item-time')
                const body = requirePart(
                  item,
                  '.notification-menu-text, .notification-item-message'
                )
                const footer = item.querySelector('.notification-menu-footer')
                const chip = footer?.querySelector('.ui-pill')
                const remove = footer?.querySelector('.notification-delete-btn')
                const deny = footer?.querySelector('.notification-action-btn.deny')
                const cardRect = item.getBoundingClientRect()
                const timestamp = time.getBoundingClientRect()
                const footerRect = footer?.getBoundingClientRect()
                const chipRect = chip?.getBoundingClientRect()
                const deleteRect = remove?.getBoundingClientRect()
                const denyRect = deny?.getBoundingClientRect()
                const chipStyle = chip && getComputedStyle(chip)
                return {
                  title: typography(title),
                  time: typography(time),
                  body: typography(body),
                  rich: Array.from(body.querySelectorAll('h1, p, strong, code'), typography),
                  previewLimit: getComputedStyle(body).maxBlockSize,
                  scrollable:
                    body.scrollHeight > body.clientHeight &&
                    getComputedStyle(body).overflowY === 'auto',
                  timestampOnRight:
                    timestamp.right <= cardRect.right &&
                    Math.abs(timestamp.right - header.getBoundingClientRect().right) < 1 &&
                    Math.abs(timestamp.top - header.getBoundingClientRect().top) < 1,
                  chip: chipStyle && [
                    chipStyle.fontSize,
                    chipStyle.fontWeight,
                    chipStyle.lineHeight,
                    chipStyle.padding,
                    chipStyle.borderRadius,
                    chipRect?.height,
                  ],
                  color: chipStyle?.backgroundColor,
                  deleteAtBottomRight:
                    footerRect &&
                    deleteRect &&
                    deleteRect.right <= cardRect.right &&
                    Math.abs(deleteRect.right - footerRect.right) < 1 &&
                    Math.abs(deleteRect.bottom - footerRect.bottom) < 1,
                  chipAtBottomLeft:
                    footerRect &&
                    chipRect &&
                    Math.abs(chipRect.left - footerRect.left) < 1 &&
                    Math.abs(chipRect.bottom - footerRect.bottom) < 1,
                  actionsFit: !!(
                    denyRect &&
                    chipRect &&
                    deleteRect &&
                    ((denyRect.left >= chipRect.right && denyRect.right < deleteRect.left) ||
                      (denyRect.bottom < deleteRect.top &&
                        Math.abs(denyRect.right - deleteRect.right) < 1))
                  ),
                }
              })
            })

          expect(cards).toHaveLength(5)
          const [pending, replyCard, approvalCard, pluginCard, workflowCard] = cards
          assert(pending && replyCard && approvalCard && pluginCard && workflowCard)
          for (const card of cards) {
            expect(card.title).toEqual(pending.title)
            expect(card.time).toEqual(pending.time)
            expect(card.body).toEqual(pending.body)
            expect(card.previewLimit).toEqual(pending.previewLimit)
            expect(card.timestampOnRight).toBe(true)
            for (const rich of card.rich) expect(rich).toEqual(card.body)
          }
          const inbox = cards.slice(1)
          for (const card of inbox) {
            expect(card.chip?.slice(0, 5)).toEqual(replyCard.chip?.slice(0, 5))
            expect(Number.parseFloat(String(card.chip?.[0]))).toBeLessThanOrEqual(
              Number.parseFloat(card.body[0])
            )
            expect(card.chip?.[5]).toEqual(replyCard.chip?.[5])
            expect(card.chipAtBottomLeft).toBe(true)
            expect(card.deleteAtBottomRight).toBe(true)
          }
          expect(new Set(inbox.map(card => card.color)).size).toBeGreaterThanOrEqual(3)
          expect(approvalCard.actionsFit).toBe(true)
          expect(pluginCard.scrollable).toBe(true)
        }
      }
    } finally {
      await browser.close()
    }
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

    expect(
      screen
        .getByRole('dialog', { name: 'Notifications and approvals' })
        .classList.contains('notification-menu--app-drawer')
    ).toBe(true)
  })

  it('aligns the embedded-app drawer to the measured embed slot edge', () => {
    render(
      <AppHeader notificationTrayMode="drawer" notificationTrayReady notificationTrayLeft={416} />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))

    const tray = screen.getByRole('dialog', { name: 'Notifications and approvals' })
    expect(tray.classList.contains('notification-menu--embed-aligned')).toBe(true)
    expect(tray.style.getPropertyValue('--notification-drawer-left')).toBe('416px')
  })

  it('keeps the existing floating overlay outside embedded apps', async () => {
    const onShellOverlayOpenChange = vi.fn()
    render(<AppHeader onShellOverlayOpenChange={onShellOverlayOpenChange} />)

    fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))

    await waitFor(() => {
      expect(onShellOverlayOpenChange).toHaveBeenLastCalledWith(true)
    })
    expect(
      screen
        .getByRole('dialog', { name: 'Notifications and approvals' })
        .classList.contains('notification-menu--app-drawer')
    ).toBe(false)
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
