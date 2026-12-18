// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { AgentTaskTrackerProvider } from '@contexts/AgentTaskTrackerContext'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { installAppControllerClerum } from '@hooks/domain/__tests__/__fixtures__/appControllerHarness'
import { uninstallMockClerum } from '@hooks/domain/__tests__/__fixtures__/mockClerum'
import { openEditorTab } from '@lib/workspaceTabs'
import { App } from '@/App'

const scrollIntoViewBefore = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')

const capture = vi.hoisted(() => ({
  current: null as null | ReturnType<typeof import('@hooks/useAppController').useAppController>,
}))
vi.mock('@hooks/useAppController', async importOriginal => {
  const actual = await importOriginal<typeof import('@hooks/useAppController')>()
  return {
    ...actual,
    useAppController: () => {
      const controller = actual.useAppController()
      capture.current = controller
      return controller
    },
  }
})
afterEach(() => {
  cleanup()
  uninstallMockClerum()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  capture.current = null
  if (scrollIntoViewBefore)
    Object.defineProperty(Element.prototype, 'scrollIntoView', scrollIntoViewBefore)
  else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
})

it('renders a text-free unavailable shell for a restored editor tab without a live owner', async () => {
  installAppControllerClerum({ agentNames: ['agent-x'] })
  const bridge = window.clerum as unknown as Record<string, any>
  bridge.rpc.getHostModels = vi.fn().mockResolvedValue({ models: [] })
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
    setTimeout(() => callback(performance.now()), 0)
  )
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  bridge.app = { rendererReady: vi.fn().mockResolvedValue(undefined) }
  bridge.shortcuts = { onCommand: vi.fn(() => vi.fn()) }
  bridge.pluginSdk = { onOpenGfsResource: vi.fn(() => vi.fn()) }
  bridge.sandboxUi = {
    listApps: vi.fn().mockResolvedValue({ apps: [] }),
    listPendingDeepLinks: vi.fn().mockResolvedValue({ links: [] }),
    clearPendingDeepLinks: vi.fn().mockResolvedValue(undefined),
    onDeepLink: vi.fn(() => vi.fn()),
    onSessionInvalidated: vi.fn(() => vi.fn()),
    onTitleChanged: vi.fn(() => vi.fn()),
    onClosed: vi.fn(() => vi.fn()),
    onRefreshError: vi.fn(() => vi.fn()),
    onFindResult: vi.fn(() => vi.fn()),
    open: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    getLocation: vi.fn().mockResolvedValue(null),
    setVisible: vi.fn().mockResolvedValue(undefined),
    setBounds: vi.fn().mockResolvedValue(undefined),
    capturePreview: vi.fn().mockResolvedValue(null),
    stopFindInPage: vi.fn().mockResolvedValue(undefined),
    focusActive: vi.fn().mockResolvedValue(true),
    reload: vi.fn().mockResolvedValue(undefined),
  }
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }))
  )
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={queryClient}>
      <AgentTaskTrackerProvider>
        <App />
      </AgentTaskTrackerProvider>
    </QueryClientProvider>
  )
  await waitFor(() => expect(capture.current?.isAuthenticated).toBe(true))
  act(() =>
    capture.current!.setWorkspaceTabs(state => {
      const next = openEditorTab(state, {
        id: 'restored-editor',
        workspaceIncarnation: 'retired-workspace',
        entryIncarnation: 'retired-entry',
      })
      return {
        ...next,
        tabs: next.tabs.map(tab =>
          tab.id === 'restored-editor'
            ? { ...tab, title: 'private-notes.md', text: 'private draft text' }
            : tab
        ),
      }
    })
  )
  expect(await screen.findByRole('button', { name: 'Close Editor' })).toBeTruthy()
  expect(capture.current?.workspaceTabs.activeTabId).toBe('restored-editor')
  expect(await screen.findByText('Editor unavailable')).toBeTruthy()
  expect(screen.queryByText('private-notes.md')).toBeNull()
  expect(screen.queryByText('private draft text')).toBeNull()
  expect(screen.queryByRole('button', { name: /^Save$/ })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Close Editor' }))
  await waitFor(() =>
    expect(capture.current!.workspaceTabs.tabs.some(tab => tab.id === 'restored-editor')).toBe(
      false
    )
  )
  queryClient.clear()
})
