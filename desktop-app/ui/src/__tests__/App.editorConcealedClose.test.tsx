// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { AgentTaskTrackerProvider } from '@contexts/AgentTaskTrackerContext'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { installAppControllerClerum } from '@hooks/domain/__tests__/__fixtures__/appControllerHarness'
import { uninstallMockClerum } from '@hooks/domain/__tests__/__fixtures__/mockClerum'
import { destroyEditorDocumentOwner, editorDocumentOwner } from '@lib/editor/documentOwner'
import { openEditorTab, selectWorkspaceTab } from '@lib/workspaceTabs'
import { App } from '@/App'
import type { GfsWatchEvent } from '../../../src/types'

const scrollIntoViewBefore = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
let queryClient: QueryClient | undefined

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
  queryClient?.clear()
  queryClient = undefined
  destroyEditorDocumentOwner(document)
  uninstallMockClerum()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  capture.current = null
  if (scrollIntoViewBefore)
    Object.defineProperty(Element.prototype, 'scrollIntoView', scrollIntoViewBefore)
  else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
})

it('offers only a text-free close decision for concealed retained work', async () => {
  const installed = installAppControllerClerum({ agentNames: ['agent-x'] })
  const baseSession = await window.clerum.auth.getSessionState()
  installed.handle.getSessionState.mockImplementation(
    async () =>
      ({
        ...baseSession,
        sandboxUiSessionEpoch: 1,
        editorService: {
          environmentKey: 'dev',
          restRouteBase: 'https://service.example.test',
          configuredRpcOrigin: null,
        },
      }) as never
  )
  const bridge = window.clerum as unknown as Record<string, any>
  bridge.rpc.getHostModels = vi.fn().mockResolvedValue({ models: [] })
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
    setTimeout(() => callback(performance.now()), 0)
  )
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  bridge.app = { rendererReady: vi.fn().mockResolvedValue(undefined) }
  let sendCommand: ((commandId: string, source: 'host' | 'sandbox') => void) | undefined
  bridge.shortcuts = {
    onCommand: vi.fn((callback: typeof sendCommand) => {
      sendCommand = callback
      return vi.fn()
    }),
  }
  bridge.window = {
    ...(bridge.window ?? {}),
    getVisibility: vi.fn().mockResolvedValue({ visible: true, focused: true }),
    onVisibilityChange: vi.fn(() => vi.fn()),
    getControlsState: vi.fn().mockResolvedValue({ fullscreen: false, maximized: false }),
    onControlsStateChange: vi.fn(() => vi.fn()),
    close: vi.fn().mockResolvedValue(undefined),
    minimize: vi.fn().mockResolvedValue(undefined),
    toggleMaximize: vi.fn().mockResolvedValue(undefined),
    showEditorClosePrompt: vi.fn(async () => ({ kind: 'resolve' })),
    cancelEditorClosePrompt: vi.fn(async () => true),
  }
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
  let deliver: ((event: GfsWatchEvent) => void) | undefined
  bridge.gfsWatch = {
    open: vi.fn(async (listener: (event: GfsWatchEvent) => void) => {
      deliver = listener
      return {
        sessionExpired: false,
        close: vi.fn(async () => {}),
        setSubscriptions: vi.fn(async () => ({ sessionExpired: false })),
      }
    }),
  }
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={queryClient}>
      <AgentTaskTrackerProvider>
        <App />
      </AgentTaskTrackerProvider>
    </QueryClientProvider>
  )
  const owner = editorDocumentOwner(document)
  await waitFor(() => expect(owner.getWorkspace()).toBeTruthy())
  await waitFor(() => expect(deliver).toBeTypeOf('function'))
  const workspace = owner.getWorkspace()!
  expect(capture.current!.getEditorWorkspace()?.workspace.identity.workspaceIncarnation).toBe(
    workspace.workspace.identity.workspaceIncarnation
  )
  const workspaceId = workspace.workspace.identity.workspaceIncarnation
  const entries = ['first', 'second', 'third'].map(id => {
    const result = owner.admitReadEntry(
      workspaceId,
      workspace.registry.begin()!,
      { drive: 'main', resourceId: id },
      () => true,
      {
        isCurrent: () => true,
        canRead: () => true,
        canExpose: () => true,
        accepts: () => true,
        onSessionExpired: () => {},
        read: async () => ({
          kind: 'content',
          text: `private-${id}`,
          bytes: new TextEncoder().encode(`private-${id}`),
          version: 1,
          codec: { bom: false, newline: 'lf' },
          resource: { drive: 'main', resourceId: id, name: `${id}.md` } as never,
        }),
      }
    )
    if (result.kind !== 'admitted') throw new Error('entry admission failed')
    result.entry.value.reader.start()
    return result.entry
  })
  await waitFor(() =>
    entries.forEach(entry => expect(entry.value.reader.view().kind).toBe('visible'))
  )
  const firstView = entries[0]!.value.reader.view()
  if (firstView.kind !== 'visible') throw new Error('expected visible entry')
  const input = entries[0]!.value.reader.attachInput(
    () => true,
    () => 0
  )
  if (!input) throw new Error('expected input owner')
  input.accept(firstView.revision, 'private retained draft')
  expect(input.beginComposition()).not.toBeNull()
  const otherInputs = entries.slice(1).map(entry => {
    const view = entry.value.reader.view()
    if (view.kind !== 'visible') throw new Error('expected visible detached entry')
    entry.value.reader.attach()
    const entryInput = entry.value.reader.attachInput(
      () => true,
      () => 0
    )
    if (!entryInput) throw new Error('expected detached input owner')
    expect(entryInput.accept(view.revision, `draft-${entry.id}`)).toBe(true)
    return entryInput
  })
  act(() =>
    capture.current!.setWorkspaceTabs(state =>
      openEditorTab(state, {
        id: 'live-editor',
        workspaceIncarnation: workspaceId,
        entryIncarnation: entries[0]!.id,
      })
    )
  )
  act(() => owner.purgeReadEntries(workspaceId))
  expect(entries[0]!.value.reader.view()).toEqual({ kind: 'concealed' })
  expect(entries[0]!.value.reader.hasUnresolvedText()).toBe(true)
  expect(owner.hasOffscreenUnresolvedWork(workspaceId, entries[0]!.id)).toBe(true)
  expect(sendCommand).toBeTypeOf('function')
  expect(capture.current?.isAuthenticated).toBe(true)
  const captureTarget = vi.spyOn(owner, 'captureNextOffscreenCloseTarget')
  for (const expected of entries.slice(1).concat(entries.slice(1, 2))) {
    act(() => sendCommand?.('commands.open', 'host'))
    expect(await screen.findByRole('dialog', { name: 'Command palette' })).toBeTruthy()
    fireEvent.click(await screen.findByRole('option', { name: /Unsaved edits…/ }))
    await waitFor(() =>
      expect(bridge.window.showEditorClosePrompt).toHaveBeenCalledTimes(
        captureTarget.mock.calls.length
      )
    )
    await screen.findByRole('dialog', { name: 'Editor unavailable' })
    expect(captureTarget.mock.results.at(-1)?.value).toEqual({
      workspaceId,
      entryId: expected!.id,
    })
    expect(document.body.textContent).not.toContain(`draft-${expected!.id}`)
    fireEvent.click(screen.getByRole('button', { name: 'Keep editor work' }))
  }
  expect(owner.getLiveEntryForLifecycle(workspaceId, entries[0]!.id)).toBe(entries[0])
  expect(capture.current!.getEditorWorkspace()?.workspace.identity.workspaceIncarnation).toBe(
    workspaceId
  )
  fireEvent.click(screen.getByRole('button', { name: 'Close Editor' }))
  expect(await screen.findByRole('dialog', { name: 'Editor unavailable' })).toBeTruthy()
  expect(document.body.textContent).not.toContain('private retained draft')
  expect(document.body.textContent).not.toContain('first.md')
  fireEvent.click(screen.getByRole('button', { name: 'Abandon unfinished composition' }))
  await waitFor(() => expect(entries[0]!.value.reader.captureComposition()).toBeNull())
  expect(entries[0]!.value.reader.hasUnresolvedText()).toBe(true)
  expect(capture.current!.workspaceTabs.tabs.some(tab => tab.id === 'live-editor')).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Keep editor work' }))
  expect(capture.current!.workspaceTabs.tabs.some(tab => tab.id === 'live-editor')).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Close Editor' }))
  expect(await screen.findByRole('dialog', { name: 'Editor unavailable' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Abandon hidden editor work' }))
  await waitFor(() =>
    expect(capture.current!.workspaceTabs.tabs.some(tab => tab.id === 'live-editor')).toBe(false)
  )
  expect(owner.getLiveEntryForLifecycle(workspaceId, entries[0]!.id)).toBeNull()
  expect(document.body.textContent).not.toContain('private retained draft')

  const revealAdmission = owner.admitReadEntry(
    workspaceId,
    workspace.registry.begin()!,
    { drive: 'main', resourceId: 'reveal-target' },
    () => true,
    {
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
      read: async () => ({
        kind: 'content',
        text: 'revealed work',
        bytes: new TextEncoder().encode('revealed work'),
        version: 1,
        codec: { bom: false, newline: 'lf' },
        resource: { drive: 'main', resourceId: 'reveal-target', name: 'reveal.md' } as never,
      }),
    }
  )
  if (revealAdmission.kind !== 'admitted') throw new Error('expected reveal target admission')
  revealAdmission.entry.value.reader.start()
  await waitFor(() =>
    expect(revealAdmission.entry.value.reader.view()).toMatchObject({ kind: 'visible' })
  )
  const revealInput = revealAdmission.entry.value.reader.attachInput(
    () => true,
    () => 0
  )
  expect(revealInput?.accept(0, 'revealed draft')).toBe(true)
  act(() =>
    capture.current!.setWorkspaceTabs(state =>
      openEditorTab(state, {
        id: 'remaining-hidden-editor',
        workspaceIncarnation: workspaceId,
        entryIncarnation: entries[1]!.id,
      })
    )
  )
  act(() =>
    capture.current!.setWorkspaceTabs(state =>
      openEditorTab(state, {
        id: 'exact-reveal-editor',
        workspaceIncarnation: workspaceId,
        entryIncarnation: revealAdmission.entry.id,
      })
    )
  )
  act(() =>
    capture.current!.setWorkspaceTabs(state => selectWorkspaceTab(state, 'remaining-hidden-editor'))
  )
  act(() => sendCommand?.('commands.open', 'host'))
  fireEvent.click(await screen.findByRole('option', { name: /Unsaved edits…/ }))
  await screen.findByRole('dialog', { name: 'Editor unavailable' })
  fireEvent.click(screen.getByRole('button', { name: 'Keep editor work' }))
  act(() => sendCommand?.('commands.open', 'host'))
  fireEvent.click(await screen.findByRole('option', { name: /Unsaved edits…/ }))
  await screen.findByRole('dialog', { name: 'Resolve editor work before closing' })
  fireEvent.click(screen.getByRole('button', { name: 'Reveal' }))
  await waitFor(() =>
    expect(capture.current!.workspaceTabs.activeTabId).toBe('exact-reveal-editor')
  )
  revealInput?.dispose()
  otherInputs.forEach(entryInput => entryInput.dispose())
  input.dispose()
  queryClient.clear()
})
