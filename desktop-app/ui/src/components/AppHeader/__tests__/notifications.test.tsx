// @vitest-environment jsdom
import React from 'react'
import type { PropsWithChildren, ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
import { installAntdDomEnvironment } from '../../../test/antdDomEnvironment'
import { AppHeader } from '../index'

const RENDERER_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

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
  approve: vi.fn(),
  deny: vi.fn(),
  clear: vi.fn(),
  markRead: vi.fn(),
  notifications: [] as AppNotification[],
  unreadCount: 0,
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
    unreadNotificationCount: notificationMocks.unreadCount,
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
    notificationMocks.unreadCount = 0
    notificationMocks.approvals.length = 0
    agentsCatalogMock.catalog = null
    agentsCatalogMock.loading = false
    vi.clearAllMocks()
    vi.unstubAllGlobals()
  })

  it('shows the unread count inside the AntD notification control', () => {
    notificationMocks.unreadCount = 4
    render(<AppHeader />)

    const badge = screen.getByTestId('notification-bell-badge')
    const bell = screen.getByTestId('notification-bell')
    expect(badge.querySelector('.ant-badge-count')?.textContent).toBe('4')
    expect(badge.querySelector('.ant-badge-dot')).toBeNull()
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

  it('does not add an open action to a notification without an open target while loading', () => {
    agentsCatalogMock.loading = true
    notificationMocks.notifications.push({
      id: 'approval-1',
      kind: 'approval_required',
      agentName: 'Workflow agent',
      text: 'Deploy needs your approval.',
      timestamp: Date.now(),
      read: false,
    })

    render(<AppHeader />)
    fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))
    const card = screen.getByTestId('notification-menu-item')

    expect(within(card).queryByRole('button', { name: 'Open notification' })).toBeNull()
    expect(card.getAttribute('role')).toBeNull()
    fireEvent.click(card)
    expect(notificationMocks.open).not.toHaveBeenCalled()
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
      { ...pending, id: 'denied', approvalState: 'denied' }
    )

    render(<AppHeader />)
    fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))
    const [pendingCard, approvedCard, deniedCard] = screen.getAllByTestId('notification-menu-item')
    assert(pendingCard && approvedCard && deniedCard)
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
      const antStyles = Array.from(document.head.querySelectorAll('style'))
        .map(style => style.outerHTML)
        .join('')
      await page.setContent(
        `<!doctype html><html><head>${antStyles}</head><body><div style="position:absolute;top:10px;right:10px">${tray.outerHTML}</div></body></html>`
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
            .evaluateAll(items =>
              items.map(item => {
                const part = (name: string) =>
                  item.querySelector<HTMLElement>(`[data-ui-part="${name}"]`)
                const header = part('notification-header')
                const title = part('notification-title')
                const time = part('notification-time')
                const body = part('notification-body')
                const footer = part('notification-footer')
                const card = item.getBoundingClientRect()
                const tag = item.querySelector<HTMLElement>('.ant-tag')
                const remove = item.querySelector<HTMLElement>('.notification-delete-btn')
                const deny = Array.from(
                  item.querySelectorAll<HTMLElement>('[data-ui-part="notification-actions"] button')
                ).find(button => button.textContent?.trim() === 'Deny')
                const tagRect = tag?.getBoundingClientRect()
                const footerRect = footer?.getBoundingClientRect()
                const removeRect = remove?.getBoundingClientRect()
                const denyRect = deny?.getBoundingClientRect()
                const titleStyle = title ? getComputedStyle(title) : null
                const timeStyle = time ? getComputedStyle(time) : null
                const bodyStyle = body ? getComputedStyle(body) : null
                const tagStyle = tag ? getComputedStyle(tag) : null
                const timeRect = time?.getBoundingClientRect()
                const headerRect = header?.getBoundingClientRect()
                const elements = [header, title, time, body, footer].filter(
                  (element): element is HTMLElement => element !== null
                )
                return {
                  antCard: item.classList.contains('ant-card'),
                  hasContent: elements.length === 5,
                  hasTag: Boolean(item.querySelector('.ant-tag')),
                  hasActions: Boolean(footer?.querySelector('button')),
                  withinBounds: elements.every(element => {
                    const rect = element.getBoundingClientRect()
                    return rect.left >= card.left && rect.right <= card.right
                  }),
                  noHorizontalOverflow: item.scrollWidth <= item.clientWidth,
                  titleTypography: titleStyle && [
                    titleStyle.fontSize,
                    titleStyle.fontWeight,
                    titleStyle.lineHeight,
                  ],
                  timeTypography: timeStyle && [
                    timeStyle.fontSize,
                    timeStyle.fontWeight,
                    timeStyle.lineHeight,
                  ],
                  bodyTypography: bodyStyle && [
                    bodyStyle.fontSize,
                    bodyStyle.fontWeight,
                    bodyStyle.lineHeight,
                  ],
                  timestampRightAligned: Boolean(
                    timeRect &&
                    headerRect &&
                    timeRect.right <= card.right + 1 &&
                    Math.abs(timeRect.right - headerRect.right) < 1
                  ),
                  timestampGeometry: [
                    timeRect?.left,
                    timeRect?.right,
                    timeRect?.top,
                    headerRect?.left,
                    headerRect?.right,
                    headerRect?.top,
                    card.width,
                  ],
                  previewScrollable: Boolean(
                    body &&
                    bodyStyle &&
                    body.scrollHeight > body.clientHeight &&
                    bodyStyle.overflowY === 'auto'
                  ),
                  tagTypography: tagStyle && [
                    tagStyle.fontSize,
                    tagStyle.fontWeight,
                    tagStyle.lineHeight,
                    tagStyle.padding,
                    tagStyle.borderRadius,
                    tagRect?.height,
                  ],
                  tagColor: tagStyle?.backgroundColor,
                  tagAtFooterStart: Boolean(
                    tagRect &&
                    footerRect &&
                    tagRect.left >= footerRect.left - 1 &&
                    tagRect.left - footerRect.left <= 8 &&
                    Math.abs(tagRect.bottom - footerRect.bottom) <= 8
                  ),
                  deleteAtFooterEnd: Boolean(
                    removeRect &&
                    footerRect &&
                    Math.abs(removeRect.right - footerRect.right) < 1 &&
                    Math.abs(removeRect.bottom - footerRect.bottom) < 1
                  ),
                  approvalActionsFit: Boolean(
                    tagRect &&
                    removeRect &&
                    denyRect &&
                    ((denyRect.left >= tagRect.right && denyRect.right < removeRect.left) ||
                      (denyRect.bottom < removeRect.top &&
                        Math.abs(denyRect.right - removeRect.right) < 1))
                  ),
                }
              })
            )

          expect(cards).toHaveLength(5)
          for (const card of cards) {
            expect(card.antCard).toBe(true)
            expect(card.hasContent).toBe(true)
            expect(card.hasTag).toBe(true)
            expect(card.hasActions).toBe(true)
            expect(card.withinBounds).toBe(true)
            expect(card.noHorizontalOverflow).toBe(true)
            expect(card.titleTypography).not.toBeNull()
            expect(card.timeTypography).not.toBeNull()
            expect(card.bodyTypography).not.toBeNull()
            expect(
              card.timestampRightAligned,
              `${theme}/${width}: ${JSON.stringify(card.timestampGeometry)}`
            ).toBe(true)
          }
          const [pendingApproval, replyCard, approvalCard, pluginCard, workflowCard] = cards
          assert(pendingApproval && replyCard && approvalCard && pluginCard && workflowCard)
          for (const card of [approvalCard, pluginCard, workflowCard]) {
            expect(card.titleTypography?.[0]).toEqual(replyCard.titleTypography?.[0])
            expect(card.titleTypography?.[2]).toEqual(replyCard.titleTypography?.[2])
            expect(card.timeTypography).toEqual(replyCard.timeTypography)
            expect(card.bodyTypography).toEqual(replyCard.bodyTypography)
            expect(card.tagTypography?.slice(0, 5)).toEqual(replyCard.tagTypography?.slice(0, 5))
            expect(card.tagTypography?.[5]).toEqual(replyCard.tagTypography?.[5])
            expect(card.tagAtFooterStart).toBe(true)
            expect(card.deleteAtFooterEnd).toBe(true)
          }
          expect(
            new Set([replyCard, approvalCard, pluginCard, workflowCard].map(card => card.tagColor))
              .size
          ).toBeGreaterThanOrEqual(3)
          expect(approvalCard.approvalActionsFit).toBe(true)
          expect(pluginCard.previewScrollable).toBe(true)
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
