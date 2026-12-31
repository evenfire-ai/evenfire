// @vitest-environment jsdom
import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { AgentTaskTrackerProvider } from '@contexts/AgentTaskTrackerContext'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { installAppControllerClerum } from '@hooks/domain/__tests__/__fixtures__/appControllerHarness'
import { uninstallMockClerum } from '@hooks/domain/__tests__/__fixtures__/mockClerum'
import { destroyEditorDocumentOwner, editorDocumentOwner } from '@lib/editor/documentOwner'
import { desktopQueryClient } from '@lib/queryClient'
import { openPreviewTab } from '@lib/workspaceTabs'
import { App } from '@/App'
import { cleanupNativeCommitTestHarness } from '../../../testSupport/appService.nativeCommitTestHarness.js'
import { createEditorProducerComposition } from '../../../testSupport/editorProducerComposition.js'
import { testV1SessionToken } from '../../../testSupport/gfsWatch/sessionTokens.js'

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

afterEach(async () => {
  cleanup()
  desktopQueryClient.clear()
  destroyEditorDocumentOwner(document)
  uninstallMockClerum()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  capture.current = null
  await cleanupNativeCommitTestHarness()
})

it('keeps a close hold through ordinary File View expiry from Main, IPC and preload', async () => {
  const leftId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
  const rightId = 'cccccccc-cccc-cccc-cccc-cccccccccccc'
  // Main, its registered IPC handlers, the real preload bridge and GFS producer
  // responses; only the GFS storage rows are controlled.
  // The 401 below ends a V1 session by itself; a V2 one would be renewed.
  const composition = await createEditorProducerComposition({
    sessionToken: testV1SessionToken('fixture-token'),
    resourceId: leftId,
    name: 'left.md',
    text: 'private-left',
    extraFiles: [{ resourceId: rightId, name: 'right.md', text: 'private-right' }],
  })
  const { state, runtimeConfig, restA, exposed, handlers, ipcInvoke } = composition
  let resolveEditorClosePrompt: ((result: { kind: 'resolve' | 'cancelled' }) => void) | undefined

  const installed = installAppControllerClerum({
    agentNames: ['agent-x'],
    me: { id: state.me.id, teamId: 'team-a' },
    runtimeConfigState: {
      configured: true,
      isLocalhost: false,
      selectorVisible: true,
      activeOptionId: null,
      currentConfig: {
        externalRestApiBaseUrl: restA,
        rpcProxyBaseUrl: runtimeConfig.config.rpcProxyBaseUrl,
      },
      envKey: runtimeConfig.getActiveEnvKey(),
      storagePath: '/harness/runtime-configs',
      options: [],
    },
  })
  installed.handle.getSessionState.mockResolvedValue((await composition.session()) as never)
  const bridge = window.clerum as unknown as Record<string, any>
  bridge.gfs = exposed.gfs
  bridge.rpc = { ...bridge.rpc, getHostModels: vi.fn().mockResolvedValue({ models: [] }) }
  bridge.app = { rendererReady: vi.fn().mockResolvedValue(undefined) }
  bridge.window = {
    ...bridge.window,
    getVisibility: vi.fn().mockResolvedValue({ visible: true, focused: true }),
    onVisibilityChange: vi.fn(() => vi.fn()),
    getControlsState: vi.fn().mockResolvedValue({ fullscreen: false, maximized: false }),
    onControlsStateChange: vi.fn(() => vi.fn()),
    close: vi.fn().mockResolvedValue(undefined),
    minimize: vi.fn().mockResolvedValue(undefined),
    toggleMaximize: vi.fn().mockResolvedValue(undefined),
    showEditorClosePrompt: vi.fn(
      () =>
        new Promise<{ kind: 'resolve' | 'cancelled' }>(resolve => {
          resolveEditorClosePrompt = resolve
        })
    ),
    cancelEditorClosePrompt: vi.fn().mockResolvedValue(true),
  }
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
  let deliver: ((event: { type: 'changed'; keys: string[] }) => void) | undefined
  bridge.gfsWatch = {
    open: vi.fn(async (listener: typeof deliver) => {
      deliver = listener
      return {
        sessionExpired: false,
        close: vi.fn(async () => {}),
        setSubscriptions: vi.fn(async () => ({ sessionExpired: false })),
      }
    }),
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
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
    setTimeout(() => callback(performance.now()), 0)
  )
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  const app = render(
    <QueryClientProvider client={desktopQueryClient}>
      <AgentTaskTrackerProvider>
        <App />
      </AgentTaskTrackerProvider>
    </QueryClientProvider>
  )
  const owner = editorDocumentOwner(document)
  await waitFor(() => expect(owner.getWorkspace()).toBeTruthy())
  await waitFor(() => expect(deliver).toBeTypeOf('function'))
  const workspace = owner.getWorkspace()!
  const workspaceId = workspace.workspace.identity.workspaceIncarnation
  const entries = [leftId, rightId].map(resourceId => {
    let entryId = ''
    const result = owner.admitReadEntry(
      workspaceId,
      workspace.registry.begin()!,
      { drive: 'main', resourceId },
      () => true,
      {
        // The production read: the preload bridge to Main's admitted editor route.
        read: budget =>
          bridge.gfs.editorRead({
            workspace: workspace.workspace.identity,
            entryIncarnation: entryId,
            requestId: crypto.randomUUID(),
            drive: 'main',
            resourceId,
            uri: composition.uriOf(resourceId),
            ...budget,
          }),
        isCurrent: () => true,
        canRead: () => true,
        canExpose: () => true,
        accepts: () => true,
        onSessionExpired: () => {},
      }
    )
    if (result.kind !== 'admitted') throw new Error('entry admission failed')
    entryId = result.entry.id
    result.entry.value.reader.start()
    return result.entry
  })
  await waitFor(() =>
    entries.forEach(entry => expect(entry.value.reader.view().kind).toBe('visible'))
  )
  expect(entries.map(entry => entry.value.reader.view())).toMatchObject([
    { text: 'private-left' },
    { text: 'private-right' },
  ])
  const leftInput = entries[0]!.value.reader.attachInput(
    () => true,
    () => 0
  )
  expect(leftInput?.accept(0, 'private left draft')).toBe(true)
  const ordinaryUri = 'gfs://main/eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
  act(() =>
    capture.current!.setWorkspaceTabs(state =>
      openPreviewTab(state, {
        id: 'ordinary-file-view',
        gfsUri: ordinaryUri,
        fileKind: 'markdown',
        byteLength: 7,
      })
    )
  )
  await waitFor(() => expect(deliver).toBeTypeOf('function'))
  const fetcher = vi.fn(async (url: string | URL | Request) => {
    const response = new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 })
    Object.defineProperty(response, 'url', { value: String(url) })
    return response
  })
  vi.stubGlobal('fetch', fetcher)
  act(() => {
    window.dispatchEvent(
      new CustomEvent('editor:close-resolution-requested', {
        detail: {
          target: { workspaceId, entryId: entries[0]!.id },
        },
      })
    )
  })
  await waitFor(() => expect(bridge.window.showEditorClosePrompt).toHaveBeenCalledOnce())
  expect(owner.hasEditorCloseInteraction()).toBe(true)
  act(() => deliver!({ type: 'changed', keys: [`file:${ordinaryUri}`] }))
  await waitFor(() =>
    entries.forEach(entry => expect(entry.value.reader.view()).toEqual({ kind: 'concealed' }))
  )
  expect(owner.classifyEntry(workspaceId, entries[0]!.id)).toBe('live')
  expect(owner.hasEditorCloseInteraction()).toBe(true)
  await act(async () => resolveEditorClosePrompt?.({ kind: 'resolve' }))
  expect(await screen.findByRole('button', { name: 'Abandon hidden editor work' })).toBeTruthy()
  expect(owner.hasEditorCloseInteraction()).toBe(true)
  expect(fetcher).toHaveBeenCalled()
  expect(handlers.has('gfs:resolve')).toBe(true)
  expect(ipcInvoke).toHaveBeenCalledWith(
    'gfs:resolve',
    expect.objectContaining({ uri: ordinaryUri, editorWorkspace: expect.any(Object) })
  )
  expect(app.container.textContent).toContain('File unavailable')
})
