// @vitest-environment jsdom
import { type ReactNode, StrictMode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { AgentTaskTrackerProvider } from '@contexts/AgentTaskTrackerContext'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { destroyEditorDocumentOwner, editorDocumentOwner } from '@lib/editor/documentOwner'
import { openAppTab } from '@lib/workspaceTabs'
import {
  HARNESS_ME,
  installAppControllerClerum,
  renderAppController,
} from '../domain/__tests__/__fixtures__/appControllerHarness'
import { uninstallMockClerum } from '../domain/__tests__/__fixtures__/mockClerum'
import { useAppController } from '../useAppController'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let unmount: (() => void) | undefined
afterEach(() => {
  unmount?.()
  unmount = undefined
  destroyEditorDocumentOwner(document)
  vi.restoreAllMocks()
  uninstallMockClerum()
})

it('retains the admitted document entry when controller presentation remounts in the same document', async () => {
  const { handle } = installAppControllerClerum()
  handle.getSessionState.mockResolvedValue({
    authenticated: true,
    me: HARNESS_ME,
    sandboxUiSessionEpoch: 3,
    sessionGeneration: 10,
    editorService: {
      environmentKey: 'fixture-env',
      restRouteBase: 'https://api.example.test',
      configuredRpcOrigin: 'https://rpc.example.test',
    },
  })
  const originalDocument = document
  const first = renderAppController()
  unmount = first.unmount
  await waitFor(() => expect(first.result.current.isAuthenticated).toBe(true))
  const before = first.result.current.getEditorWorkspace()
  expect(before).not.toBeNull()
  if (!before) throw new Error('expected current workspace')
  const key = { drive: 'main', resourceId: 'fixture-resource' }
  const candidate = before.registry.begin()
  if (!candidate) throw new Error('expected admission candidate')
  const admitted = editorDocumentOwner(document).admitReadEntry(
    before.workspace.identity.workspaceIncarnation,
    candidate,
    key,
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: 'retained draft',
        version: 1,
        codec: { bom: false, newline: 'lf' },
        bytes: new TextEncoder().encode('retained draft'),
        resource: { drive: 'main', resourceId: 'fixture-resource' } as never,
      }),
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (admitted.kind !== 'admitted') throw new Error('expected admitted entry')
  admitted.entry.value.reader.start()
  await waitFor(() =>
    expect(admitted.entry.value.reader.view()).toMatchObject({
      kind: 'visible',
      text: 'retained draft',
    })
  )
  const tabIdentity = { workspaceId: admitted.entry.workspaceId, entryId: admitted.entry.id }
  first.unmount()
  unmount = undefined
  expect(document).toBe(originalDocument)
  const second = renderAppController()
  unmount = second.unmount
  await waitFor(() => expect(second.result.current.isAuthenticated).toBe(true))
  const after = second.result.current.getEditorWorkspace()
  expect(after).not.toBeNull()
  expect(after?.workspace.identity.workspaceIncarnation).toBe(tabIdentity.workspaceId)
  expect(after?.registry.getById(tabIdentity.workspaceId, tabIdentity.entryId)).toBe(admitted.entry)
  expect(after?.registry.get(key)?.value.reader.view()).toMatchObject({
    kind: 'visible',
    text: 'retained draft',
  })
})

it('registers the active presentation through StrictMode replay and retires it on committed logout', async () => {
  const { handle } = installAppControllerClerum()
  handle.getSessionState.mockResolvedValue({
    authenticated: true,
    me: HARNESS_ME,
    sandboxUiSessionEpoch: 3,
    sessionGeneration: 10,
    editorService: {
      environmentKey: 'fixture-env',
      restRouteBase: 'https://api.example.test',
      configuredRpcOrigin: null,
    },
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const app = renderHook(() => useAppController(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <StrictMode>
        <QueryClientProvider client={client}>
          <AgentTaskTrackerProvider>{children}</AgentTaskTrackerProvider>
        </QueryClientProvider>
      </StrictMode>
    ),
  })
  unmount = app.unmount
  await waitFor(() => expect(app.result.current.isAuthenticated).toBe(true))
  const lifetime = app.result.current.getEditorWorkspace()
  expect(lifetime).not.toBeNull()
  if (!lifetime) throw new Error('expected current workspace')
  const candidate = lifetime.registry.begin()
  if (!candidate) throw new Error('expected admission candidate')
  const admitted = editorDocumentOwner(document).admitReadEntry(
    lifetime.workspace.identity.workspaceIncarnation,
    candidate,
    { drive: 'main', resourceId: 'fixture' },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: 'draft',
        version: 1,
        codec: { bom: false, newline: 'lf' },
        bytes: new TextEncoder().encode('draft'),
        resource: { drive: 'main', resourceId: 'fixture' } as never,
      }),
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  expect(admitted.kind).toBe('admitted')
  handle.logout.mockResolvedValueOnce({ ok: true, sessionGeneration: 11 })
  handle.getSessionState.mockResolvedValue({ authenticated: false, me: null })
  await act(async () => app.result.current.handleLogout())
  expect(lifetime.registry.begin()).toBeNull()
  expect(app.result.current.getEditorWorkspace()).toBeNull()
})

it('does not let an old unmounted controller retire a successor workspace on its delayed logout continuation', async () => {
  const { handle } = installAppControllerClerum()
  handle.getSessionState.mockResolvedValue({
    authenticated: true,
    me: HARNESS_ME,
    sandboxUiSessionEpoch: 3,
    sessionGeneration: 10,
    editorService: {
      environmentKey: 'fixture-env',
      restRouteBase: 'https://api.example.test',
      configuredRpcOrigin: null,
    },
  })
  let finishLogout!: (value: { ok: true; sessionGeneration: number }) => void
  handle.logout.mockReturnValueOnce(
    new Promise(resolve => {
      finishLogout = resolve
    })
  )
  const first = renderAppController()
  unmount = first.unmount
  await waitFor(() => expect(first.result.current.isAuthenticated).toBe(true))
  let pending!: Promise<unknown>
  act(() => {
    pending = first.result.current.handleLogout()
  })
  expect(handle.logout).toHaveBeenCalledOnce()
  first.unmount()
  unmount = undefined
  const second = renderAppController()
  unmount = second.unmount
  await waitFor(() => expect(second.result.current.isAuthenticated).toBe(true))
  const successor = second.result.current.getEditorWorkspace()
  expect(successor).not.toBeNull()
  act(() =>
    second.result.current.setWorkspaceTabs(state =>
      openAppTab(state, { id: 'successor-app', appRef: 'ns/app' })
    )
  )
  expect(second.result.current.workspaceTabs.activeTabId).toBe('successor-app')
  await act(async () => {
    finishLogout({ ok: true, sessionGeneration: 11 })
    await pending
  })
  expect(second.result.current.getEditorWorkspace()?.workspace.identity.workspaceIncarnation).toBe(
    successor!.workspace.identity.workspaceIncarnation
  )
  expect(second.result.current.workspaceTabs.activeTabId).toBe('successor-app')
})
