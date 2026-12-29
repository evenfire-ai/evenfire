// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { AgentTaskTrackerProvider } from '@contexts/AgentTaskTrackerContext'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { installAppControllerClerum } from '@hooks/domain/__tests__/__fixtures__/appControllerHarness'
import { uninstallMockClerum } from '@hooks/domain/__tests__/__fixtures__/mockClerum'
import { desktopQueryKeys } from '@hooks/domain/queryKeys'
import { installEditorCloseGuard } from '@lib/editor/closeGuard'
import { destroyEditorDocumentOwner, editorDocumentOwner } from '@lib/editor/documentOwner'
import { gfsSessionScope } from '@lib/gfsSessionAuthority'
import { desktopQueryClient } from '@lib/queryClient'
import { closeWorkspaceTab, openEditorTab, openPreviewTab } from '@lib/workspaceTabs'
import { App } from '@/App'
import type { GfsWatchEvent } from '../../../src/types'

const scrollIntoViewBefore = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
const pendingReadReleases = new Set<() => void>()
let disposeCloseGuard: (() => void) | undefined
let resolveEditorClosePrompt: ((result: { kind: 'resolve' | 'cancelled' }) => void) | undefined
let rejectEditorClosePrompt: ((error: Error) => void) | undefined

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
  disposeCloseGuard?.()
  disposeCloseGuard = undefined
  for (const release of pendingReadReleases) release()
  pendingReadReleases.clear()
  desktopQueryClient.clear()
  destroyEditorDocumentOwner(document)
  uninstallMockClerum()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  capture.current = null
  if (scrollIntoViewBefore)
    Object.defineProperty(Element.prototype, 'scrollIntoView', scrollIntoViewBefore)
  else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
})

it('an applicable expiry of unproven origin conceals every live editor and re-fences recovery', async () => {
  const installed = installAppControllerClerum({
    agentNames: ['agent-x'],
    runtimeConfigState: {
      configured: true,
      isLocalhost: false,
      selectorVisible: true,
      activeOptionId: null,
      currentConfig: {
        externalRestApiBaseUrl: 'https://service.example.test',
        rpcProxyBaseUrl: '',
      },
      envKey: 'dev',
      storagePath: '/harness/runtime-configs',
      options: [],
    },
  })
  const baseSession = await window.clerum.auth.getSessionState()
  installed.handle.getSessionState.mockImplementation(
    async () =>
      ({
        ...baseSession,
        sandboxUiSessionEpoch: 1,
        sessionGeneration: 1,
        editorService: {
          environmentKey: 'dev',
          restRouteBase: 'https://service.example.test',
          configuredRpcOrigin: null,
        },
      }) as never
  )
  const bridge = window.clerum as unknown as Record<string, any>
  bridge.rpc.getHostModels = vi.fn().mockResolvedValue({ models: [] })
  bridge.gfs = {
    editorSave: vi.fn(async ({ ifMatch }: { ifMatch: number }) => ({
      kind: 'saved',
      version: ifMatch + 1,
    })),
    resolveWithEditorEvidence: vi.fn(async (uri: string) => ({
      legacy: {
        kind: 'resolved',
        resource: { kind: 'file', gfsUri: uri, name: 'ordinary.md', bytes: 7, version: 4 },
      },
      editorEvidence: 'session_expired',
    })),
  }
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
    setTimeout(() => callback(performance.now()), 0)
  )
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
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
        new Promise<{ kind: 'resolve' | 'cancelled' }>((resolve, reject) => {
          resolveEditorClosePrompt = resolve
          rejectEditorClosePrompt = reject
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
  const watchSubscriptions: string[][] = []
  bridge.gfsWatch = {
    open: vi.fn(async (listener: (event: GfsWatchEvent) => void) => {
      deliver = listener
      return {
        sessionExpired: false,
        close: vi.fn(async () => {}),
        setSubscriptions: vi.fn(async (input: { keys: string[] }) => {
          watchSubscriptions.push(input.keys)
          return { sessionExpired: false }
        }),
      }
    }),
  }
  const queryClient = desktopQueryClient
  queryClient.clear()
  const appTree = (
    <QueryClientProvider client={queryClient}>
      <AgentTaskTrackerProvider>
        <App />
      </AgentTaskTrackerProvider>
    </QueryClientProvider>
  )
  const app = render(appTree)
  const owner = editorDocumentOwner(document)
  await waitFor(() => expect(owner.getWorkspace()).toBeTruthy())
  await waitFor(() => expect(deliver).toBeTypeOf('function'))
  const workspace = owner.getWorkspace()!
  const workspaceId = workspace.workspace.identity.workspaceIncarnation
  let releaseRecovery: (() => void) | undefined
  let holdRecovery = false
  let readAllowed = true
  let dropAtAcceptance = false
  const entries = ['first', 'second'].map(id => {
    const result = owner.admitReadEntry(
      workspaceId,
      workspace.registry.begin()!,
      { drive: 'main', resourceId: id },
      () => true,
      {
        isCurrent: () => true,
        canRead: () => readAllowed,
        canExpose: () => readAllowed,
        accepts: () => {
          if (id === 'first' && dropAtAcceptance) {
            dropAtAcceptance = false
            readAllowed = false
          }
          return true
        },
        onSessionExpired: () => {},
        read: async () => {
          if (id === 'first' && holdRecovery) {
            await new Promise<void>(resolve => {
              const release = () => {
                pendingReadReleases.delete(release)
                resolve()
              }
              pendingReadReleases.add(release)
              releaseRecovery = release
            })
          }
          return {
            kind: 'content',
            text: `private-${id}`,
            bytes: new TextEncoder().encode(`private-${id}`),
            version: 1,
            codec: { bom: false, newline: 'lf' },
            resource: { drive: 'main', resourceId: id, name: `${id}.md` } as never,
          }
        },
      }
    )
    if (result.kind !== 'admitted') throw new Error('entry admission failed')
    result.entry.value.reader.start()
    return result.entry
  })
  await waitFor(() =>
    entries.forEach(entry => expect(entry.value.reader.view().kind).toBe('visible'))
  )
  const input = entries[0]!.value.reader.attachInput(
    () => true,
    () => 0
  )
  expect(input?.accept(0, 'accepted dirty work')).toBe(true)
  act(() =>
    capture.current!.setWorkspaceTabs(state =>
      openEditorTab(state, {
        id: 'editor-first-test',
        workspaceIncarnation: workspaceId,
        entryIncarnation: entries[0]!.id,
      })
    )
  )
  await waitFor(() => expect(capture.current?.activeWorkspaceTab?.id).toBe('editor-first-test'))
  expect(await screen.findByRole('textbox', { name: 'Edit Editor' })).toBeTruthy()
  fireEvent.click(screen.getByTestId('nav-sandbox-ui'))
  await waitFor(() => expect(capture.current?.navItem).toBe('sandbox-ui'))
  fireEvent.click(screen.getByRole('button', { name: 'Editor' }))
  await waitFor(() => expect(capture.current?.navItem).toBe('editor'))
  expect(
    await screen.findByRole('textbox', { name: 'Edit Editor' }, { timeout: 3000 })
  ).toHaveProperty('value', 'accepted dirty work')
  const watchedResourceId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
  const watchedRead = vi.fn(async () => ({
    kind: 'content' as const,
    text: 'watched base',
    bytes: new TextEncoder().encode('watched base'),
    version: watchedRead.mock.calls.length,
    codec: { bom: false, newline: 'lf' as const },
    resource: { drive: 'main', resourceId: watchedResourceId, name: 'watched.md' } as never,
  }))
  const watchedAdmission = owner.admitReadEntry(
    workspaceId,
    workspace.registry.begin()!,
    { drive: 'main', resourceId: watchedResourceId },
    () => true,
    {
      read: watchedRead,
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (watchedAdmission.kind !== 'admitted') throw new Error('editor watch admission failed')
  act(() =>
    capture.current!.setWorkspaceTabs(state =>
      openEditorTab(state, {
        id: 'editor-watch-test',
        workspaceIncarnation: workspaceId,
        entryIncarnation: watchedAdmission.entry.id,
      })
    )
  )
  await waitFor(() => expect(capture.current?.activeWorkspaceTab?.id).toBe('editor-watch-test'))
  await waitFor(() =>
    expect(watchedAdmission.entry.value.reader.view()).toMatchObject({ text: 'watched base' })
  )
  await waitFor(() =>
    expect(screen.getByRole('textbox', { name: 'Edit Editor' })).toHaveProperty(
      'value',
      'watched base'
    )
  )
  const watchedInput = watchedAdmission.entry.value.reader.attachInput(
    () => true,
    () => 0
  )
  act(() => expect(watchedInput?.accept(0, 'watched dirty work')).toBe(true))
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(false)
  )
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(bridge.gfs.editorSave).toHaveBeenCalledOnce())
  expect(bridge.gfs.editorSave.mock.calls[0]![0]).toMatchObject({
    entryIncarnation: watchedAdmission.entry.id,
    ifMatch: watchedRead.mock.calls.length,
    resourceId: watchedResourceId,
    text: 'watched dirty work',
  })
  await waitFor(() =>
    expect(watchedAdmission.entry.value.reader.saveResult()).toMatchObject({ kind: 'saved' })
  )
  const watchedAfterSave = watchedAdmission.entry.value.reader.attachInput(
    () => true,
    () => 0
  )
  const watchedAfterSaveView = watchedAdmission.entry.value.reader.view()
  if (watchedAfterSaveView.kind !== 'visible') throw new Error('expected visible saved entry')
  expect(
    watchedAfterSave?.accept(watchedAfterSaveView.revision, 'watched dirty work after Save')
  ).toBe(true)
  act(() => {
    window.dispatchEvent(new Event('editor:close-resolution-requested'))
  })
  await waitFor(() => expect(bridge.window.showEditorClosePrompt).toHaveBeenCalledOnce())
  expect(owner.hasEditorCloseInteraction()).toBe(true)
  await act(async () => resolveEditorClosePrompt?.({ kind: 'resolve' }))
  await waitFor(() => expect(screen.getByText(/Unsaved work in watched\.md/)).toBeTruthy())
  expect(owner.hasEditorCloseInteraction()).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
  await waitFor(() => expect(screen.queryByText(/Unsaved work in watched\.md/)).toBeNull())
  expect(owner.hasEditorCloseInteraction()).toBe(false)
  act(() => window.dispatchEvent(new Event('editor:close-resolution-requested')))
  await waitFor(() => expect(bridge.window.showEditorClosePrompt).toHaveBeenCalledTimes(2))
  expect(owner.hasEditorCloseInteraction()).toBe(true)
  await act(async () => resolveEditorClosePrompt?.({ kind: 'cancelled' }))
  await waitFor(() => expect(owner.hasEditorCloseInteraction()).toBe(false))
  await waitFor(() =>
    expect(
      watchSubscriptions.some(keys =>
        keys.includes(`file:gfs://main/${watchedResourceId.replace(/-/g, '')}`)
      )
    ).toBe(true)
  )
  const inactiveResourceId = 'cccccccc-cccc-cccc-cccc-cccccccccccc'
  const inactiveRead = vi.fn(async () => ({
    kind: 'content' as const,
    text: 'inactive base',
    bytes: new TextEncoder().encode('inactive base'),
    version: inactiveRead.mock.calls.length,
    codec: { bom: false, newline: 'lf' as const },
    resource: { drive: 'main', resourceId: inactiveResourceId, name: 'inactive.md' } as never,
  }))
  const inactiveAdmission = owner.admitReadEntry(
    workspaceId,
    workspace.registry.begin()!,
    { drive: 'main', resourceId: inactiveResourceId },
    () => true,
    {
      read: inactiveRead,
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (inactiveAdmission.kind !== 'admitted') throw new Error('inactive editor admission failed')
  act(() =>
    capture.current!.setWorkspaceTabs(state =>
      openEditorTab(state, {
        id: 'editor-watch-inactive',
        workspaceIncarnation: workspaceId,
        entryIncarnation: inactiveAdmission.entry.id,
      })
    )
  )
  expect(capture.current?.activeWorkspaceTab).toMatchObject({ kind: 'editor' })
  act(() => {
    inactiveAdmission.entry.value.reader.start()
  })
  await waitFor(() =>
    expect(inactiveAdmission.entry.value.reader.view()).toMatchObject({ text: 'inactive base' })
  )
  expect(capture.current?.activeWorkspaceTab?.id).toBe('editor-watch-inactive')
  const watchedUri = `gfs://main/${watchedResourceId.replace(/-/g, '')}`
  const watchedKey = `file:${watchedUri}`
  act(() =>
    capture.current!.setWorkspaceTabs(state =>
      openPreviewTab(state, {
        id: 'watch-overlay',
        gfsUri: watchedUri,
        fileKind: 'markdown',
        byteLength: 12,
      })
    )
  )
  await waitFor(() => expect(watchSubscriptions.at(-1)).toContain(watchedKey))
  expect(watchSubscriptions.at(-1)).not.toContain(
    `file:gfs://main/${inactiveResourceId.replace(/-/g, '')}`
  )
  act(() => deliver!({ type: 'changed', keys: [watchedKey] }))
  await waitFor(() => expect(watchedRead).toHaveBeenCalledTimes(2))
  expect(inactiveRead).toHaveBeenCalledOnce()
  const inactiveUri = `gfs://main/${inactiveResourceId.replace(/-/g, '')}`
  const inactiveKey = `file:${inactiveUri}`
  act(() =>
    capture.current!.setWorkspaceTabs(state =>
      openPreviewTab(closeWorkspaceTab(state, 'watch-overlay'), {
        id: 'inactive-watch-overlay',
        gfsUri: inactiveUri,
        fileKind: 'markdown',
        byteLength: 13,
      })
    )
  )
  await waitFor(() => expect(watchSubscriptions.at(-1)).toContain(inactiveKey))
  act(() => deliver!({ type: 'changed', keys: [inactiveKey] }))
  await waitFor(() => expect(inactiveRead).toHaveBeenCalledTimes(2))
  const ordinaryUri = 'gfs://main/eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
  const ordinaryKey = `file:${ordinaryUri}`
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
  await waitFor(() => expect(watchSubscriptions.at(-1)).toContain(ordinaryKey))
  bridge.gfs.resolveWithEditorEvidence.mockResolvedValueOnce({
    legacy: {
      kind: 'resolved',
      resource: {
        kind: 'file',
        gfsUri: ordinaryUri,
        name: 'ordinary.md',
        bytes: 7,
        version: 4,
        pathCache: null,
      },
    },
    editorEvidence: null,
  })
  bridge.gfs.resolveWithEditorEvidence.mockClear()
  const beforeFalseAuthority = entries.map(entry => entry.value.reader.view())
  act(() => deliver!({ type: 'changed', keys: [ordinaryKey] }))
  await waitFor(() =>
    expect(
      bridge.gfs.resolveWithEditorEvidence.mock.calls.some(([uri]: [string]) => uri === ordinaryUri)
    ).toBe(true)
  )
  await waitFor(() =>
    expect(
      capture.current!.workspaceTabs.tabs.find(tab => tab.id === 'ordinary-file-view')?.title
    ).toBe('ordinary.md')
  )
  const evidenceCall = bridge.gfs.resolveWithEditorEvidence.mock.calls.find(
    ([uri]: [string]) => uri === ordinaryUri
  )
  expect(evidenceCall?.[1]).toMatchObject({
    workspaceIncarnation: workspaceId,
    accountId: workspace.workspace.identity.accountId,
  })
  entries.forEach((entry, index) =>
    expect(entry.value.reader.view()).toEqual(beforeFalseAuthority[index])
  )

  const failedUri = 'gfs://main/12121212121212121212121212121212'
  const failedKey = `file:${failedUri}`
  act(() =>
    capture.current!.setWorkspaceTabs(state =>
      openPreviewTab(state, {
        id: 'failed-file-view',
        gfsUri: failedUri,
        fileKind: 'markdown',
        byteLength: 7,
      })
    )
  )
  await waitFor(() => expect(watchSubscriptions.at(-1)).toContain(failedKey))
  bridge.gfs.resolveWithEditorEvidence.mockResolvedValueOnce({
    legacy: { kind: 'error', message: 'httpStatus=404' },
    editorEvidence: null,
  })
  const beforeReadFailure = entries.map(entry => entry.value.reader.view())
  act(() => deliver!({ type: 'changed', keys: [failedKey] }))
  await waitFor(() =>
    expect(
      bridge.gfs.resolveWithEditorEvidence.mock.calls.some(([uri]: [string]) => uri === failedUri)
    ).toBe(true)
  )
  await waitFor(() =>
    expect(
      capture.current!.workspaceTabs.tabs.find(tab => tab.id === 'failed-file-view')?.title
    ).toBe('File unavailable')
  )
  entries.forEach((entry, index) =>
    expect(entry.value.reader.view()).toEqual(beforeReadFailure[index])
  )

  const expiredUri = 'gfs://main/ffffffffffffffffffffffffffffffff'
  const expiredKey = `file:${expiredUri}`
  act(() =>
    capture.current!.setWorkspaceTabs(state =>
      openPreviewTab(state, {
        id: 'expired-file-view',
        gfsUri: expiredUri,
        fileKind: 'markdown',
        byteLength: 7,
      })
    )
  )
  await waitFor(() => expect(watchSubscriptions.at(-1)).toContain(expiredKey))
  bridge.gfs.resolveWithEditorEvidence.mockClear()
  act(() => deliver!({ type: 'changed', keys: [expiredKey] }))
  await waitFor(() =>
    expect(
      bridge.gfs.resolveWithEditorEvidence.mock.calls.some(([uri]: [string]) => uri === expiredUri)
    ).toBe(true)
  )
  await waitFor(() =>
    expect(
      capture.current!.workspaceTabs.tabs.find(tab => tab.id === 'expired-file-view')?.title
    ).toBe('ordinary.md')
  )
  entries.forEach(entry => expect(entry.value.reader.view()).toEqual({ kind: 'concealed' }))
  // An unmounted App's old watch handle must not affect the retained document workspace.
  const obsoleteDeliver = deliver!
  app.unmount()
  deliver = undefined
  render(appTree)
  await waitFor(() => expect(deliver).toBeTypeOf('function'))
  expect(deliver).not.toBe(obsoleteDeliver)
  const beforeObsoleteExpiry = entries.map(entry => entry.value.reader.view())
  act(() => obsoleteDeliver({ type: 'sessionExpired' }))
  entries.forEach((entry, index) =>
    expect(entry.value.reader.view()).toEqual(beforeObsoleteExpiry[index])
  )
  // The legacy purge still updates the existing shared access state.
  const vm = capture.current!
  const scope = gfsSessionScope({
    isAuthenticated: vm.isAuthenticated,
    me: vm.me,
    runtimeConfigState: vm.runtimeConfigState,
  })
  expect(scope).toBeTruthy()
  const accessKey = desktopQueryKeys.gfsAccessState(scope!, vm.sessionGeneration)
  act(() => queryClient.setQueryData(accessKey, 'active'))
  // The existing notification has no origin field; this delivery uses the applicable handle.
  act(() => deliver!({ type: 'sessionExpired' }))
  expect(queryClient.getQueryData(accessKey)).toBe('revoked')
  entries.forEach(entry => expect(entry.value.reader.view()).toEqual({ kind: 'concealed' }))
  expect(input!.accept(1, 'obsolete input')).toBe(false)
  const send = vi.fn(async () => ({ kind: 'unknown' as const }))
  expect(entries[0]!.value.reader.hasUnresolvedText()).toBe(true)
  expect(
    entries[0]!.value.reader.startSave({
      budgetMs: 300_000,
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => 0,
      send,
    })
  ).toBe('unavailable')
  expect(send).not.toHaveBeenCalled()
  expect(entries[0]!.value.reader.saveResult()).toBeNull()
  // The ordinary Retry action changes the shared flag; it does not expose an editor draft.
  fireEvent.click(screen.getByRole('button', { name: 'Files' }))
  const retryActions = await screen.findAllByRole('button', { name: 'Retry file access' })
  const retryAccess = retryActions.find(button => button.closest('.da-gfs-footer-actions'))
  expect(retryAccess).toBeTruthy()
  fireEvent.click(retryAccess!)
  await waitFor(() => expect(queryClient.getQueryData(accessKey)).toBe('active'))
  entries.forEach(entry => expect(entry.value.reader.view()).toEqual({ kind: 'concealed' }))
  expect(
    entries[0]!.value.reader.startSave({
      budgetMs: 300_000,
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => 0,
      send,
    })
  ).toBe('unavailable')
  expect(send).not.toHaveBeenCalled()
  readAllowed = false
  expect(entries[0]!.value.reader.start()).toBe('unavailable')
  expect(entries[0]!.value.reader.view()).toEqual({ kind: 'concealed' })
  readAllowed = true
  holdRecovery = true
  entries.forEach(entry => entry.value.reader.start())
  await waitFor(() => expect(releaseRecovery).toBeTypeOf('function'))
  await waitFor(() => expect(entries[1]!.value.reader.view().kind).toBe('visible'))
  expect(entries[0]!.value.reader.view()).toEqual({ kind: 'concealed' })
  // A read admitted under an allowed predicate cannot publish if that predicate is lost in flight.
  const readFenceBeforeDenial = entries[0]!.value.reader.captureConcealmentFence()
  readAllowed = false
  await act(async () => releaseRecovery!())
  expect(entries[0]!.value.reader.captureConcealmentFence()).toBeGreaterThan(readFenceBeforeDenial)
  expect(entries[0]!.value.reader.view()).toEqual({ kind: 'concealed' })
  readAllowed = true
  expect(entries[0]!.value.reader.view()).toEqual({ kind: 'concealed' })
  releaseRecovery = undefined
  expect(entries[0]!.value.reader.start()).toBe('started')
  await waitFor(() => expect(releaseRecovery).toBeTypeOf('function'))
  // Also revoke reentrantly after the first settlement check, during applicability.
  const readFenceBeforeAcceptance = entries[0]!.value.reader.captureConcealmentFence()
  dropAtAcceptance = true
  await act(async () => releaseRecovery!())
  expect(readAllowed).toBe(false)
  expect(entries[0]!.value.reader.captureConcealmentFence()).toBeGreaterThan(
    readFenceBeforeAcceptance
  )
  readAllowed = true
  expect(entries[0]!.value.reader.view()).toEqual({ kind: 'concealed' })
  releaseRecovery = undefined
  expect(entries[0]!.value.reader.start()).toBe('started')
  await waitFor(() => expect(releaseRecovery).toBeTypeOf('function'))
  act(() => deliver!({ type: 'sessionExpired' }))
  entries.forEach(entry => expect(entry.value.reader.view()).toEqual({ kind: 'concealed' }))
  expect(queryClient.getQueryData(accessKey)).toBe('revoked')
  await act(async () => releaseRecovery!())
  expect(entries[0]!.value.reader.view()).toEqual({ kind: 'concealed' })
  const retryAgain = (await screen.findAllByRole('button', { name: 'Retry file access' })).find(
    button => button.closest('.da-gfs-footer-actions')
  )
  expect(retryAgain).toBeTruthy()
  fireEvent.click(retryAgain!)
  await waitFor(() => expect(queryClient.getQueryData(accessKey)).toBe('active'))
  entries.forEach(entry => expect(entry.value.reader.view()).toEqual({ kind: 'concealed' }))
  holdRecovery = false
  entries.forEach(entry => entry.value.reader.start())
  await waitFor(() =>
    entries.forEach(entry =>
      expect(entry.value.reader.view()).toMatchObject({
        kind: 'visible',
        text: entry.key.resourceId === 'first' ? 'accepted dirty work' : 'private-second',
      })
    )
  )
  // A separate explicit attempt can reach the mock send seam after recovery.
  expect(
    entries[0]!.value.reader.startSave({
      budgetMs: 300_000,
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => 0,
      send,
    })
  ).toBe('started')
  await waitFor(() => expect(send).toHaveBeenCalledOnce())
  await waitFor(() => expect(entries[0]!.value.reader.saveResult()).toEqual({ kind: 'unknown' }))
  expect(entries[0]!.value.reader.mayStillChange()).toBe(true)
  // Expiry retained the accepted draft; a committed logout reset disposes it.
  expect(entries[0]!.value.reader.hasUnresolvedText()).toBe(true)
  const recoveredInput = entries[0]!.value.reader.attachInput(
    () => true,
    () => 0
  )
  expect(recoveredInput?.accept(1, 'fresh input after recovery')).toBe(true)
  disposeCloseGuard = installEditorCloseGuard(window, owner)
  const nativeClose = new Event('beforeunload', { cancelable: true })
  act(() => window.dispatchEvent(nativeClose))
  expect(nativeClose.defaultPrevented).toBe(true)
  await waitFor(() => expect(bridge.window.showEditorClosePrompt).toHaveBeenCalledTimes(3))
  await act(async () => resolveEditorClosePrompt?.({ kind: 'resolve' }))
  expect(await screen.findByText(/Unsaved work in first\.md/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
  await waitFor(() => expect(screen.queryByText(/Unsaved work in first\.md/)).toBeNull())
  const reportError = vi.fn()
  vi.stubGlobal('reportError', reportError)
  act(() => window.dispatchEvent(new Event('editor:close-resolution-requested')))
  await waitFor(() => expect(bridge.window.showEditorClosePrompt).toHaveBeenCalledTimes(4))
  expect(owner.hasEditorCloseInteraction()).toBe(true)
  await act(async () => rejectEditorClosePrompt?.(new Error('native prompt failed')))
  await waitFor(() => expect(owner.hasEditorCloseInteraction()).toBe(false))
  expect(reportError).toHaveBeenCalledOnce()
  holdRecovery = true
  releaseRecovery = undefined
  expect(entries[0]!.value.reader.start()).toBe('started')
  await waitFor(() => expect(releaseRecovery).toBeTypeOf('function'))
  installed.handle.logout.mockResolvedValueOnce({ ok: true, sessionGeneration: 2 })
  let releaseSignedOut!: (session: unknown) => void
  installed.handle.getSessionState.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        releaseSignedOut = resolve
      })
  )
  let logout!: Promise<void>
  act(() => {
    logout = capture.current!.handleLogout()
  })
  await waitFor(() => expect(releaseSignedOut).toBeTypeOf('function'))
  expect(installed.handle.logout).toHaveBeenCalledOnce()
  try {
    expect(owner.getWorkspace()).toBeNull()
    expect(entries[0]!.value.reader.hasUnresolvedText()).toBe(false)
    expect(entries[0]!.value.reader.mayStillChange()).toBe(false)
    expect(entries[0]!.value.reader.view()).toEqual({ kind: 'concealed' })
    expect(entries[0]!.value.reader.start()).toBe('unavailable')
    expect(input!.accept(1, 'after logout')).toBe(false)
    expect(recoveredInput!.accept(2, 'after logout')).toBe(false)
  } finally {
    await act(async () => {
      releaseSignedOut({ authenticated: false, me: null, sessionGeneration: 2 })
      await logout
    })
  }
  installed.handle.getSessionState.mockResolvedValue({
    ...baseSession,
    sandboxUiSessionEpoch: 2,
    sessionGeneration: 3,
    editorService: {
      environmentKey: 'dev',
      restRouteBase: 'https://service.example.test',
      configuredRpcOrigin: null,
    },
  } as never)
  await act(async () => capture.current!.loadSession())
  const replacement = owner.getWorkspace()!
  expect(replacement.workspace.identity.workspaceIncarnation).not.toBe(workspaceId)
  const next = owner.admitReadEntry(
    replacement.workspace.identity.workspaceIncarnation,
    replacement.registry.begin()!,
    { drive: 'main', resourceId: 'first' },
    () => true,
    {
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
      read: async () => ({
        kind: 'content',
        text: 'new workspace',
        bytes: new TextEncoder().encode('new workspace'),
        version: 2,
        codec: { bom: false, newline: 'lf' },
        resource: { drive: 'main', resourceId: 'first', name: 'first.md' } as never,
      }),
    }
  )
  if (next.kind !== 'admitted') throw new Error('replacement entry admission failed')
  next.entry.value.reader.start()
  await waitFor(() =>
    expect(next.entry.value.reader.view()).toMatchObject({ kind: 'visible', text: 'new workspace' })
  )
  await act(async () => releaseRecovery!())
  expect(entries[0]!.value.reader.view()).toEqual({ kind: 'concealed' })
  expect(recoveredInput!.accept(2, 'obsolete after replacement')).toBe(false)
  expect(next.entry.value.reader.view()).toMatchObject({ kind: 'visible', text: 'new workspace' })
  queryClient.clear()
})
