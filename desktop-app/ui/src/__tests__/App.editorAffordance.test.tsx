// @vitest-environment jsdom
import { StrictMode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { AgentTaskTrackerProvider } from '@contexts/AgentTaskTrackerContext'
import { QueryClientProvider, QueryObserver } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { installAppControllerClerum } from '@hooks/domain/__tests__/__fixtures__/appControllerHarness'
import { uninstallMockClerum } from '@hooks/domain/__tests__/__fixtures__/mockClerum'
import { desktopQueryKeys } from '@hooks/domain/queryKeys'
import { useGfsResourceAccess } from '@hooks/domain/useGfsResourceAccess'
import { destroyEditorDocumentOwner, editorDocumentOwner } from '@lib/editor/documentOwner'
import { gfsSessionScope } from '@lib/gfsSessionAuthority'
import { desktopQueryClient } from '@lib/queryClient'
import { App } from '@/App'
import { delegationAffordances } from '../../../src/gfs/delegation'
import type { GfsWatchEvent } from '../../../src/types'

const scrollIntoViewBefore = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
const pendingReadReleases = new Set<() => void>()

const capture = vi.hoisted(() => ({
  current: null as null | ReturnType<typeof import('@hooks/useAppController').useAppController>,
  useRealHook: false,
}))
const hookResourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
function AffordanceProbe() {
  useGfsResourceAccess({ resourceId: hookResourceId }, false, {
    handleAuthorityFailure: () => 'not-authority',
  })
  return null
}
vi.mock('@components/GfsActionHost', async importOriginal => {
  const actual = await importOriginal<typeof import('@components/GfsActionHost')>()
  return {
    ...actual,
    GfsActionHost: (props: React.ComponentProps<typeof actual.GfsActionHost>) => (
      <actual.GfsActionHost {...props}>
        {capture.useRealHook && <AffordanceProbe />}
        {props.children}
      </actual.GfsActionHost>
    ),
  }
})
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
  for (const release of pendingReadReleases) release()
  pendingReadReleases.clear()
  desktopQueryClient.clear()
  destroyEditorDocumentOwner(document)
  uninstallMockClerum()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  capture.current = null
  capture.useRealHook = false
  if (scrollIntoViewBefore)
    Object.defineProperty(Element.prototype, 'scrollIntoView', scrollIntoViewBefore)
  else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
})

it.each([
  [false, false, false, false, false, false, false],
  [true, false, false, false, false, false, false],
  [false, true, false, false, false, false, false],
  [true, true, false, false, false, false, false],
  [true, true, true, false, false, false, false],
  [false, true, false, true, false, false, false],
  [true, true, false, true, false, false, false],
  [true, true, false, false, true, false, false],
  [true, true, false, false, false, true, false],
  [true, true, false, true, false, true, false],
  [true, true, false, false, true, true, false],
  [false, true, false, false, false, false, true],
])(
  'uses committed App scope to apply read denial when config is pending: %s (real hook: %s, config advances: %s, external reset: %s, team round trip: %s, strict: %s, pending remount: %s)',
  async (
    pendingConfig,
    realHook,
    configAdvances,
    externalReset,
    teamRoundTrip,
    strict,
    pendingRemount
  ) => {
    capture.useRealHook = realHook
    const installed = installAppControllerClerum({ agentNames: ['agent-x'] })
    const initialConfig = await installed.handle.getRuntimeConfigState()
    const releaseConfig: Array<(value: typeof initialConfig) => void> = []
    if (pendingConfig)
      vi.mocked(installed.handle.getRuntimeConfigState).mockImplementation(
        () =>
          new Promise(resolve => {
            releaseConfig.push(resolve)
          })
      )
    const baseSession = await window.clerum.auth.getSessionState()
    installed.handle.getSessionState.mockImplementation(
      async () =>
        ({
          ...baseSession,
          sandboxUiSessionEpoch: 1,
          sessionGeneration: 1,
          editorService: {
            environmentKey: 'harness-environment',
            restRouteBase: 'https://service.example.test',
            configuredRpcOrigin: null,
          },
        }) as never
    )
    const bridge = window.clerum as unknown as Record<string, any>
    if (teamRoundTrip)
      bridge.team.switch = vi.fn(async (teamId: string) => ({
        ...baseSession,
        me: { ...baseSession.me!, teamId },
        sandboxUiSessionEpoch: 1,
        sessionGeneration: 1,
        editorService: {
          environmentKey: 'harness-environment',
          restRouteBase: 'https://service.example.test',
          configuredRpcOrigin: null,
        },
      }))
    let externalLogout: (() => void) | undefined
    if (externalReset)
      bridge.auth.onExternalLogout = vi.fn((listener: () => void) => {
        externalLogout = listener
        return () => {
          if (externalLogout === listener) externalLogout = undefined
        }
      })
    const releaseAffordances: Array<(value: unknown) => void> = []
    if (realHook) {
      bridge.gfs = {
        ...bridge.gfs,
        affordances: vi.fn(
          () =>
            new Promise(resolve => {
              releaseAffordances.push(resolve)
            })
        ),
        listGrants: vi.fn().mockResolvedValue([]),
        listShares: vi.fn().mockResolvedValue([]),
      }
    }
    bridge.rpc.getHostModels = vi.fn().mockResolvedValue({ models: [] })
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
      setTimeout(() => callback(performance.now()), 0)
    )
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    })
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
    const queryClient = desktopQueryClient
    queryClient.clear()
    const appTree = (
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )
    const app = render(strict ? <StrictMode>{appTree}</StrictMode> : appTree)
    const owner = editorDocumentOwner(document)
    await waitFor(() => expect(owner.getWorkspace()).toBeTruthy())
    await waitFor(() => expect(deliver).toBeTypeOf('function'))
    if (pendingConfig) await waitFor(() => expect(capture.current?.isAuthenticated).toBe(true))
    else
      await waitFor(() =>
        expect(capture.current?.runtimeConfigState?.envKey).toBe('harness-environment')
      )
    const workspace = owner.getWorkspace()!
    const workspaceId = workspace.workspace.identity.workspaceIncarnation
    owner.bindReadRestrictionIngress(queryClient, error => {
      throw error
    })
    const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    const result = owner.admitReadEntry(
      workspaceId,
      workspace.registry.begin()!,
      { drive: 'main', resourceId },
      () => true,
      {
        isCurrent: () => true,
        canRead: () => true,
        canExpose: () => true,
        accepts: () => true,
        onSessionExpired: () => {},
        read: async () => ({
          kind: 'content',
          text: 'base',
          bytes: new TextEncoder().encode('base'),
          version: 1,
          codec: { bom: false, newline: 'lf' },
          resource: { drive: 'main', resourceId, name: 'note.md' } as never,
        }),
      }
    )
    if (result.kind !== 'admitted') throw new Error('entry admission failed')
    const reader = result.entry.value.reader
    expect(reader.start()).toBe('started')
    await waitFor(() => expect(reader.view()).toMatchObject({ text: 'base' }))
    const input = reader.attachInput(
      () => true,
      () => 0
    )!
    expect(input.accept(0, 'private draft')).toBe(true)
    const vm = capture.current!
    const scope = gfsSessionScope({
      isAuthenticated: vm.isAuthenticated,
      me: vm.me,
      runtimeConfigState: vm.runtimeConfigState,
    })
    expect(scope).toBeTruthy()
    const key = desktopQueryKeys.gfsAffordances(scope!, resourceId, 'main', vm.sessionGeneration)
    if (realHook) {
      await waitFor(() => expect(releaseAffordances).toHaveLength(1))
      expect(bridge.gfs.affordances).toHaveBeenCalledTimes(1)
      expect(bridge.gfs.affordances).toHaveBeenCalledWith(resourceId, 'main')
      if (pendingConfig) expect(scope).toMatch(/^:/)
      else expect(scope).toMatch(/^harness-environment:/)
      expect(queryClient.getQueryCache().find({ queryKey: key, exact: true })).toBeDefined()
      if (pendingRemount) {
        const oldQuery = queryClient.getQueryCache().find({ queryKey: key, exact: true })!
        app.unmount()
        await waitFor(() => expect(oldQuery.getObserversCount()).toBe(0))
        expect(oldQuery.state.fetchStatus).toBe('fetching')
        vi.mocked(installed.handle.getRuntimeConfigState).mockImplementation(
          () => new Promise(() => {})
        )
        const replacement = render(appTree)
        await waitFor(() => expect(capture.current?.isAuthenticated).toBe(true))
        await waitFor(() =>
          expect(owner.getWorkspace()?.workspace.identity.workspaceIncarnation).toBe(workspaceId)
        )
        expect(capture.current?.runtimeConfigState).toBeNull()
        await waitFor(() => expect(releaseAffordances).toHaveLength(2))
        expect(queryClient.getQueryCache().find({ queryKey: key, exact: true })).toBe(oldQuery)
        expect(reader.view()).toMatchObject({ text: 'private draft', revision: 1 })
        await act(async () => {
          releaseAffordances[0]!(delegationAffordances(new Set(), false))
        })
        await waitFor(() => expect(queryClient.getQueryData(key)).toMatchObject({ held: [] }))
        await waitFor(() => expect(reader.view()).toEqual({ kind: 'concealed' }))
        expect(input.accept(1, 'obsolete input')).toBe(false)
        expect(reader.start()).toBe('started')
        await waitFor(() =>
          expect(reader.view()).toMatchObject({ text: 'private draft', revision: 1 })
        )
        replacement.unmount()
        return
      }
      if (teamRoundTrip) {
        const initialTeam = vm.me!.teamId!
        expect(reader.restrictWrite()).toBe(true)
        const restrictionBeforeTeamChanges = reader.writeRestrictionState()
        const otherTeam = 'team-2'
        const oldQuery = queryClient.getQueryCache().find({ queryKey: key, exact: true })!
        await act(async () => {
          expect(await capture.current!.handleEnsureTeamContext({ teamId: otherTeam })).toBe(true)
        })
        await waitFor(() => expect(capture.current?.me?.teamId).toBe(otherTeam))
        await waitFor(() => expect(releaseAffordances).toHaveLength(2))
        expect(oldQuery.state.fetchStatus).toBe('fetching')
        const beforeReturn = owner.capture().publicationSequence
        let delivered = false
        let concealedBeforeReturn = false
        let nonmanual = false
        let rendererTeamAtDelivery: string | null | undefined
        const stopCache = queryClient.getQueryCache().subscribe(event => {
          if (
            event.type === 'updated' &&
            event.query === oldQuery &&
            event.action.type === 'success' &&
            !event.action.manual
          )
            nonmanual = true
        })
        const stopOwner = owner.subscribe(() => {
          if (delivered || owner.capture().publicationSequence <= beforeReturn) return
          delivered = true
          rendererTeamAtDelivery = capture.current?.me?.teamId
          oldQuery.setData(delegationAffordances(new Set(), false))
          concealedBeforeReturn = reader.view().kind === 'concealed'
        })
        try {
          await act(async () => {
            expect(await capture.current!.handleEnsureTeamContext({ teamId: initialTeam })).toBe(
              true
            )
          })
          expect(delivered).toBe(true)
          expect(nonmanual).toBe(true)
          expect(rendererTeamAtDelivery).toBe(otherTeam)
          expect(concealedBeforeReturn).toBe(true)
          expect(reader.view()).toEqual({ kind: 'concealed' })
          expect(input.accept(1, 'obsolete input')).toBe(false)
          await act(async () => {
            for (const release of releaseAffordances)
              release(delegationAffordances(new Set(['read']), false))
          })
          expect(reader.view()).toEqual({ kind: 'concealed' })
          const restrictionAfterTeamDenials = reader.writeRestrictionState()
          expect(restrictionAfterTeamDenials.active).toBe(true)
          expect(restrictionAfterTeamDenials.sequence).toBeGreaterThanOrEqual(
            restrictionBeforeTeamChanges.sequence
          )
          expect(reader.start()).toBe('started')
          await waitFor(() =>
            expect(reader.view()).toMatchObject({ text: 'private draft', revision: 1 })
          )
          expect(reader.writeRestrictionState()).toEqual(restrictionAfterTeamDenials)
        } finally {
          stopOwner()
          stopCache()
        }
        app.unmount()
        return
      }
      if (externalReset) {
        const oldQuery = queryClient.getQueryCache().find({ queryKey: key, exact: true })
        await waitFor(() => expect(externalLogout).toBeTypeOf('function'))
        await act(async () => {
          externalLogout!()
        })
        await waitFor(() => expect(owner.getWorkspace()).toBeNull())
        await waitFor(() => expect(capture.current?.isAuthenticated).toBe(false))
        expect(input.accept(1, 'obsolete draft')).toBe(false)
        expect(queryClient.getQueryCache().find({ queryKey: key, exact: true })).toBe(oldQuery)
        await waitFor(() => expect(oldQuery?.getObserversCount()).toBe(0))
        expect(oldQuery?.state.fetchStatus).toBe('fetching')
        await act(async () => {
          await capture.current!.loadSession()
        })
        await waitFor(() => expect(capture.current?.isAuthenticated).toBe(true))
        await waitFor(() => expect(owner.getWorkspace()).toBeTruthy())
        const successor = owner.getWorkspace()!
        const successorId = successor.workspace.identity.workspaceIncarnation
        expect(successorId).not.toBe(workspaceId)
        const successorVm = capture.current!
        expect(
          gfsSessionScope({
            isAuthenticated: successorVm.isAuthenticated,
            me: successorVm.me,
            runtimeConfigState: successorVm.runtimeConfigState,
          })
        ).toBe(scope)
        expect(successorVm.sessionGeneration).toBe(vm.sessionGeneration)
        const next = owner.admitReadEntry(
          successorId,
          successor.registry.begin()!,
          { drive: 'main', resourceId },
          () => true,
          {
            isCurrent: () => true,
            canRead: () => true,
            canExpose: () => true,
            accepts: () => true,
            onSessionExpired: () => {},
            read: async () => ({
              kind: 'content',
              text: 'base',
              bytes: new TextEncoder().encode('base'),
              version: 1,
              codec: { bom: false, newline: 'lf' },
              resource: { drive: 'main', resourceId, name: 'note.md' } as never,
            }),
          }
        )
        if (next.kind !== 'admitted') throw new Error('successor admission failed')
        expect(next.entry.value.reader.start()).toBe('started')
        await waitFor(() => expect(next.entry.value.reader.view()).toMatchObject({ text: 'base' }))
        const successorInput = next.entry.value.reader.attachInput(
          () => true,
          () => 0
        )!
        expect(successorInput.accept(0, 'new private draft')).toBe(true)
        expect(queryClient.getQueryCache().find({ queryKey: key, exact: true })).toBe(oldQuery)
        await waitFor(() => expect(oldQuery?.getObserversCount()).toBeGreaterThan(0))
        expect(bridge.gfs.affordances).toHaveBeenCalledTimes(1)
        await act(async () => {
          releaseAffordances[0]!(delegationAffordances(new Set(), false))
        })
        await waitFor(() => expect(queryClient.getQueryData(key)).toMatchObject({ held: [] }))
        await waitFor(() => expect(next.entry.value.reader.view()).toEqual({ kind: 'concealed' }))
        expect(successorInput.accept(1, 'obsolete input')).toBe(false)
        await act(async () => {
          queryClient.setQueryData(key, delegationAffordances(new Set(['read']), false))
        })
        expect(next.entry.value.reader.view()).toEqual({ kind: 'concealed' })
        expect(next.entry.value.reader.start()).toBe('started')
        await waitFor(() =>
          expect(next.entry.value.reader.view()).toMatchObject({
            text: 'new private draft',
            revision: 1,
          })
        )
        app.unmount()
        return
      }
      if (configAdvances) {
        expect(releaseConfig.length).toBeGreaterThan(0)
        await act(async () => {
          for (const release of releaseConfig) release(initialConfig)
        })
        await waitFor(() =>
          expect(capture.current?.runtimeConfigState?.envKey).toBe('harness-environment')
        )
        await waitFor(() => expect(releaseAffordances).toHaveLength(2))
        expect(bridge.gfs.affordances).toHaveBeenCalledTimes(2)
        expect(bridge.gfs.affordances).toHaveBeenNthCalledWith(2, resourceId, 'main')
        await act(async () => {
          releaseAffordances[0]!(delegationAffordances(new Set(), false))
        })
        await waitFor(() => expect(queryClient.getQueryData(key)).toMatchObject({ held: [] }))
        expect(reader.view()).toEqual({ kind: 'concealed' })
        expect(input.accept(1, 'old input')).toBe(false)
        await act(async () => {
          queryClient.setQueryData(key, delegationAffordances(new Set(['read']), false))
        })
        expect(reader.view()).toEqual({ kind: 'concealed' })
        expect(reader.start()).toBe('started')
        await waitFor(() =>
          expect(reader.view()).toMatchObject({ text: 'private draft', revision: 1 })
        )
        expect(reader.writeRestrictionState().active).toBe(true)
        expect(
          reader.attachInput(
            () => true,
            () => 0
          )
        ).toBeNull()
        const configuredScope = gfsSessionScope({
          isAuthenticated: capture.current!.isAuthenticated,
          me: capture.current!.me,
          runtimeConfigState: capture.current!.runtimeConfigState,
        })!
        const configuredKey = desktopQueryKeys.gfsAffordances(
          configuredScope,
          resourceId,
          'main',
          vm.sessionGeneration
        )
        expect(configuredScope).toMatch(/^harness-environment:/)
        const accessKey = desktopQueryKeys.gfsAccessState(configuredScope, vm.sessionGeneration)
        await act(async () => {
          releaseAffordances[1]!(delegationAffordances(new Set(), false))
        })
        await waitFor(() =>
          expect(queryClient.getQueryData(configuredKey)).toMatchObject({ held: [] })
        )
        await waitFor(() => expect(reader.view()).toEqual({ kind: 'concealed' }))
        expect(reader.writeRestrictionState().active).toBe(true)
        expect(reader.start()).toBe('started')
        await waitFor(() =>
          expect(reader.view()).toMatchObject({ text: 'private draft', revision: 1 })
        )
        const restrictionBeforeAccessTransition = reader.writeRestrictionState()
        await act(async () => {
          queryClient.setQueryData(accessKey, 'revoked')
        })
        expect(reader.writeRestrictionState()).toEqual(restrictionBeforeAccessTransition)
        await act(async () => {
          queryClient.setQueryData(accessKey, 'active')
        })
        expect(reader.writeRestrictionState()).toEqual(restrictionBeforeAccessTransition)
        expect(bridge.gfs.affordances).toHaveBeenCalledTimes(2)
        app.unmount()
        return
      }
      await act(async () => {
        releaseAffordances[0]!(delegationAffordances(new Set(), false))
      })
      await waitFor(() => expect(queryClient.getQueryData(key)).toMatchObject({ held: [] }))
      await waitFor(() => expect(reader.view()).toEqual({ kind: 'concealed' }))
      expect(input.accept(1, 'old input')).toBe(false)
      app.unmount()
      return
    }
    const observer = new QueryObserver(queryClient, {
      queryKey: key,
      queryFn: async () => delegationAffordances(new Set(['read']), false),
      enabled: false,
    })
    await act(async () => {
      await observer.refetch()
    })
    expect(reader.view()).toMatchObject({ text: 'private draft' })
    observer.setOptions({
      queryKey: key,
      queryFn: async () => delegationAffordances(new Set(), false),
      enabled: false,
    })
    await act(async () => {
      await observer.refetch()
    })
    expect(reader.view()).toEqual({ kind: 'concealed' })
    expect(input.accept(1, 'old input')).toBe(false)
    app.unmount()
  }
)
