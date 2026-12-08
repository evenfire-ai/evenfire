// @vitest-environment jsdom
import React from 'react'
import type { PropsWithChildren, ReactElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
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
import { AppHeader } from '../index'

function AuthContextTestWrapper({ children }: PropsWithChildren) {
  return (
    <AuthContext.Provider
      value={
        {
          isAuthenticated: true,
          me: { id: 'fixture-member' },
          presentationLifetimeId: 'fixture-lifetime',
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
  clear: vi.fn(),
  markRead: vi.fn(),
  notifications: [] as AppNotification[],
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

const renderMarkdown = vi.hoisted(() => vi.fn())
vi.mock('react-markdown', () => ({
  default: ({ children }: { children: string }) => {
    renderMarkdown(children)
    if (children === 'broken notification') throw new Error('private notification diagnostic')
    return <p>{children}</p>
  },
}))

afterEach(() => {
  cleanup()
  notificationMocks.notifications.length = 0
  vi.restoreAllMocks()
})

it('contains one failing notification without losing sibling actions or retrying unchanged text', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  notificationMocks.notifications.push(
    {
      id: 'broken',
      kind: 'assistant_reply',
      agentName: 'agent',
      text: 'broken notification',
      timestamp: 1,
      read: false,
    },
    {
      id: 'sibling',
      kind: 'assistant_reply',
      agentName: 'agent',
      text: 'healthy notification',
      timestamp: 2,
      read: false,
    }
  )
  const view = render(<AppHeader />)
  fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))
  expect(screen.getByText('Could not display Markdown.').getAttribute('role')).toBe('status')
  expect(screen.getByText('healthy notification')).toBeTruthy()
  expect(screen.getAllByTestId('notification-menu-item')).toHaveLength(2)
  fireEvent.click(screen.getAllByTitle('Delete notification')[1]!)
  expect(notificationMocks.remove).toHaveBeenCalledWith('sibling')
  const attempts = renderMarkdown.mock.calls.filter(
    ([text]) => text === 'broken notification'
  ).length
  notificationMocks.notifications[0] = { ...notificationMocks.notifications[0]!, read: true }
  view.rerender(<AppHeader />)
  expect(renderMarkdown.mock.calls.filter(([text]) => text === 'broken notification')).toHaveLength(
    attempts
  )
  notificationMocks.notifications[0] = {
    ...notificationMocks.notifications[0]!,
    text: 'revised notification',
  }
  view.rerender(<AppHeader />)
  expect(screen.getByText('revised notification')).toBeTruthy()
  expect(screen.queryByText('Could not display Markdown.')).toBeNull()
})

it('contains a non-reply notification and a new tray presentation can retry', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  notificationMocks.notifications.push({
    id: 'sdk',
    kind: 'sdk_notification',
    agentName: 'agent',
    text: 'broken notification',
    timestamp: 1,
    read: false,
  })
  render(<AppHeader />)
  const toggle = screen.getByRole('button', { name: 'Notifications and approvals' })
  fireEvent.click(toggle)
  expect(screen.getByText('Could not display Markdown.')).toBeTruthy()
  fireEvent.click(screen.getByTitle('Delete notification'))
  expect(notificationMocks.remove).toHaveBeenCalledWith('sdk')
  const firstAttempts = renderMarkdown.mock.calls.filter(
    ([text]) => text === 'broken notification'
  ).length
  fireEvent.click(toggle)
  expect(screen.queryByText('Could not display Markdown.')).toBeNull()
  fireEvent.click(toggle)
  expect(screen.getByText('Could not display Markdown.')).toBeTruthy()
  expect(
    renderMarkdown.mock.calls.filter(([text]) => text === 'broken notification').length
  ).toBeGreaterThan(firstAttempts)
})

it('does not carry a prior team’s Markdown failure into a replacement authority scope', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  notificationMocks.notifications.push({
    id: 'same',
    kind: 'assistant_reply',
    agentName: 'agent',
    text: 'broken notification',
    timestamp: 1,
    read: false,
  })
  const tree = (teamId: string) => (
    <AuthContext.Provider
      value={
        {
          isAuthenticated: true,
          sessionGeneration: 1,
          me: { id: 'member', teamId },
          runtimeConfigState: null,
          presentationLifetimeId: 'fixture-lifetime',
        } as unknown as AuthContextValue
      }
    >
      <AppHeader />
    </AuthContext.Provider>
  )
  const view = testingLibraryRender(tree('team-a'))
  fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))
  expect(screen.getByText('Could not display Markdown.')).toBeTruthy()
  const attempts = renderMarkdown.mock.calls.filter(
    ([text]) => text === 'broken notification'
  ).length
  view.rerender(tree(' team-a '))
  expect(renderMarkdown.mock.calls.filter(([text]) => text === 'broken notification')).toHaveLength(
    attempts
  )
  view.rerender(tree('team-b'))
  expect(screen.getByText('Could not display Markdown.')).toBeTruthy()
  expect(
    renderMarkdown.mock.calls.filter(([text]) => text === 'broken notification').length
  ).toBeGreaterThan(attempts)
})

it('does not retry unchanged failed Markdown when runtime configuration merely hydrates', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  notificationMocks.notifications.push({
    id: 'same',
    kind: 'assistant_reply',
    agentName: 'agent',
    text: 'broken notification',
    timestamp: 1,
    read: false,
  })
  const tree = (runtimeConfigState: unknown) => (
    <AuthContext.Provider
      value={
        {
          isAuthenticated: true,
          sessionGeneration: 1,
          me: { id: 'member', teamId: 'team-a' },
          runtimeConfigState,
          presentationLifetimeId: 'fixture-lifetime',
        } as unknown as AuthContextValue
      }
    >
      <AppHeader />
    </AuthContext.Provider>
  )
  const view = testingLibraryRender(tree(null))
  fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))
  expect(screen.getByText('Could not display Markdown.')).toBeTruthy()
  const attempts = renderMarkdown.mock.calls.filter(
    ([text]) => text === 'broken notification'
  ).length
  view.rerender(tree({ envKey: 'same-environment' }))
  expect(screen.getByText('Could not display Markdown.')).toBeTruthy()
  expect(renderMarkdown.mock.calls.filter(([text]) => text === 'broken notification')).toHaveLength(
    attempts
  )
})

it('does not retry unchanged failed Markdown for an email-only account update', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  notificationMocks.notifications.push({
    id: 'same',
    kind: 'assistant_reply',
    agentName: 'agent',
    text: 'broken notification',
    timestamp: 1,
    read: false,
  })
  const tree = (email: string) => (
    <AuthContext.Provider
      value={
        {
          isAuthenticated: true,
          sessionGeneration: 1,
          me: { id: 'member', email, teamId: 'team-a' },
          presentationLifetimeId: 'fixture-lifetime',
        } as unknown as AuthContextValue
      }
    >
      <AppHeader />
    </AuthContext.Provider>
  )
  const view = testingLibraryRender(tree('first@example.test'))
  fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))
  expect(screen.getByText('Could not display Markdown.')).toBeTruthy()
  const attempts = renderMarkdown.mock.calls.filter(
    ([text]) => text === 'broken notification'
  ).length
  view.rerender(tree('changed@example.test'))
  expect(screen.getByText('Could not display Markdown.')).toBeTruthy()
  expect(renderMarkdown.mock.calls.filter(([text]) => text === 'broken notification')).toHaveLength(
    attempts
  )
})

it('does not carry a failed notification into a new authenticated presentation lifetime', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  notificationMocks.notifications.push({
    id: 'same',
    kind: 'assistant_reply',
    agentName: 'agent',
    text: 'broken notification',
    timestamp: 1,
    read: false,
  })
  const tree = (presentationLifetimeId: string) => (
    <AuthContext.Provider
      value={
        {
          isAuthenticated: true,
          sessionGeneration: 1,
          me: { id: 'member', teamId: 'team-a' },
          runtimeConfigState: null,
          presentationLifetimeId,
        } as unknown as unknown as AuthContextValue
      }
    >
      <AppHeader />
    </AuthContext.Provider>
  )
  const view = testingLibraryRender(tree('lifetime-a'))
  fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))
  expect(screen.getByText('Could not display Markdown.')).toBeTruthy()
  const attempts = renderMarkdown.mock.calls.filter(
    ([text]) => text === 'broken notification'
  ).length
  view.rerender(tree('lifetime-b'))
  expect(screen.getByText('Could not display Markdown.')).toBeTruthy()
  expect(
    renderMarkdown.mock.calls.filter(([text]) => text === 'broken notification').length
  ).toBeGreaterThan(attempts)
})

it('conceals a failed status when the current lifetime or authentication is lost', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  notificationMocks.notifications.push({
    id: 'same',
    kind: 'assistant_reply',
    agentName: 'agent',
    text: 'broken notification',
    timestamp: 1,
    read: false,
  })
  const tree = (id: string | null, authenticated: boolean) => (
    <AuthContext.Provider
      value={
        {
          isAuthenticated: authenticated,
          me: { id: 'member', teamId: 'team-a' },
          presentationLifetimeId: id,
        } as unknown as AuthContextValue
      }
    >
      <AppHeader />
    </AuthContext.Provider>
  )
  const view = testingLibraryRender(tree('current', true))
  fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))
  expect(screen.getByText('Could not display Markdown.')).toBeTruthy()
  const attempts = renderMarkdown.mock.calls.filter(
    ([text]) => text === 'broken notification'
  ).length
  view.rerender(tree(null, true))
  expect(screen.queryByText('Could not display Markdown.')).toBeNull()
  expect(renderMarkdown.mock.calls.filter(([text]) => text === 'broken notification')).toHaveLength(
    attempts
  )
  view.rerender(tree('other', false))
  expect(screen.queryByText('Could not display Markdown.')).toBeNull()
  expect(renderMarkdown.mock.calls.filter(([text]) => text === 'broken notification')).toHaveLength(
    attempts
  )
})

it('retires the fallback when a notification leaves the currently visible list', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const notification: AppNotification = {
    id: 'withdrawn',
    kind: 'assistant_reply',
    agentName: 'agent',
    text: 'broken notification',
    timestamp: 1,
    read: false,
  }
  notificationMocks.notifications.push(notification)
  const view = render(<AppHeader />)
  fireEvent.click(screen.getByRole('button', { name: 'Notifications and approvals' }))
  expect(screen.getByText('Could not display Markdown.')).toBeTruthy()
  const attempts = renderMarkdown.mock.calls.filter(
    ([text]) => text === 'broken notification'
  ).length
  notificationMocks.notifications.length = 0
  view.rerender(<AppHeader />)
  expect(screen.queryByText('Could not display Markdown.')).toBeNull()
  notificationMocks.notifications.push(notification)
  view.rerender(<AppHeader />)
  expect(screen.getByText('Could not display Markdown.')).toBeTruthy()
  expect(
    renderMarkdown.mock.calls.filter(([text]) => text === 'broken notification').length
  ).toBeGreaterThan(attempts)
})
