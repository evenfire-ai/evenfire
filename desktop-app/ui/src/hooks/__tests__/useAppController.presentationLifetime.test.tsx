// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act, waitFor } from '@testing-library/react'
import { destroyEditorDocumentOwner, editorDocumentOwner } from '@lib/editor/documentOwner'
import { presentationLifetimeFor } from '@lib/presentationLifetime'
import {
  HARNESS_ME,
  installAppControllerClerum,
  renderAppController,
} from '../domain/__tests__/__fixtures__/appControllerHarness'
import { uninstallMockClerum } from '../domain/__tests__/__fixtures__/mockClerum'

let unmount: (() => void) | undefined
afterEach(() => {
  unmount?.()
  unmount = undefined
  destroyEditorDocumentOwner(document)
  presentationLifetimeFor(document).reset()
  vi.restoreAllMocks()
  uninstallMockClerum()
})

it('publishes presentation lifetime independently of unavailable editor service', async () => {
  const { handle, clerum } = installAppControllerClerum()
  const session = {
    authenticated: true,
    me: HARNESS_ME,
    sandboxUiSessionEpoch: 3,
    sessionGeneration: 10,
    editorService: null,
  }
  handle.getSessionState.mockResolvedValue(session as never)
  const app = renderAppController()
  unmount = app.unmount
  await waitFor(() => expect(app.result.current.isAuthenticated).toBe(true))
  const lifetime = presentationLifetimeFor(document)
  const first = lifetime.current()
  expect(first).not.toBeNull()
  expect(app.result.current.getEditorWorkspace()).toBeNull()
  handle.getSessionState.mockResolvedValue({ ...session, sessionGeneration: 11 } as never)
  await act(async () => app.result.current.loadSession())
  expect(lifetime.current()).toBe(first)
  handle.getSessionState.mockResolvedValue({
    ...session,
    sandboxUiSessionEpoch: 4,
    sessionGeneration: 12,
  } as never)
  await act(async () => app.result.current.loadSession())
  expect(lifetime.current()).not.toBeNull()
  expect(lifetime.current()).not.toBe(first)
  const owner = editorDocumentOwner(document)
  handle.getSessionState.mockResolvedValue({
    ...session,
    sandboxUiSessionEpoch: 5,
    sessionGeneration: 13,
    editorService: {
      environmentKey: 'fixture-env',
      restRouteBase: 'https://api.example.test',
      configuredRpcOrigin: 'https://rpc.example.test',
    },
  } as never)
  await act(async () => app.result.current.loadSession())
  expect(owner.getWorkspace()).not.toBeNull()
  const currentPresentation = () =>
    (app.result.current as unknown as { presentationLifetimeId: string | null })
      .presentationLifetimeId
  expect(currentPresentation()).toBe(lifetime.current()?.id)
  handle.getSessionState.mockResolvedValue({
    ...session,
    sandboxUiSessionEpoch: 5,
    sessionGeneration: 14,
    me: { ...HARNESS_ME, id: 'different-member' },
  } as never)
  await act(async () => app.result.current.loadSession())
  expect(lifetime.current()).not.toBeNull()
  expect(currentPresentation()).toBeNull()
  handle.getSessionState.mockResolvedValue({
    ...session,
    sandboxUiSessionEpoch: 5,
    sessionGeneration: 15,
    editorService: {
      environmentKey: 'fixture-env',
      restRouteBase: 'https://api.example.test',
      configuredRpcOrigin: 'https://rpc.example.test',
    },
  } as never)
  await act(async () => app.result.current.loadSession())
  expect(currentPresentation()).toBe(lifetime.current()?.id)
  let releaseOlder!: (value: unknown) => void
  handle.getSessionState.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        releaseOlder = resolve
      })
  )
  let older!: Promise<void>
  act(() => {
    older = app.result.current.loadSession()
  })
  handle.getSessionState.mockResolvedValue({
    ...session,
    sandboxUiSessionEpoch: 5,
    sessionGeneration: 16,
    editorService: {
      environmentKey: 'fixture-env',
      restRouteBase: 'https://api.example.test',
      configuredRpcOrigin: 'https://rpc.example.test',
    },
  } as never)
  await act(async () => app.result.current.loadSession())
  const newerPresentation = currentPresentation()
  expect(newerPresentation).toBe(lifetime.current()?.id)
  await act(async () => {
    releaseOlder({
      ...session,
      sandboxUiSessionEpoch: 5,
      sessionGeneration: 15,
      editorService: {
        environmentKey: 'fixture-env',
        restRouteBase: 'https://api.example.test',
        configuredRpcOrigin: 'https://rpc.example.test',
      },
    })
    await older
  })
  expect(app.result.current.sessionGeneration).toBe(15)
  expect(currentPresentation()).toBeNull()
  handle.getSessionState.mockResolvedValue({
    ...session,
    sandboxUiSessionEpoch: 5,
    sessionGeneration: 16,
    editorService: {
      environmentKey: 'fixture-env',
      restRouteBase: 'https://api.example.test',
      configuredRpcOrigin: 'https://rpc.example.test',
    },
  } as never)
  await act(async () => app.result.current.loadSession())
  expect(currentPresentation()).toBe(newerPresentation)
  const editorNotice = vi.fn(() => expect(lifetime.current()).toBeNull())
  const presentationNotice = vi.fn(() => expect(owner.getWorkspace()).toBeNull())
  const removeEditor = owner.subscribe(editorNotice)
  const removePresentation = lifetime.subscribe(presentationNotice)
  const auth = (clerum as unknown as { auth: { onExternalLogout: ReturnType<typeof vi.fn> } }).auth
  const externalLogout = auth.onExternalLogout.mock.calls.at(-1)?.[0] as () => void
  act(() => externalLogout())
  expect(editorNotice).toHaveBeenCalledOnce()
  expect(presentationNotice).toHaveBeenCalledOnce()
  expect(lifetime.current()).toBeNull()
  removeEditor()
  removePresentation()
})

it('does not bind an outer renderer projection to a reentrant newer lifetime', async () => {
  const { handle } = installAppControllerClerum()
  const session = {
    authenticated: true,
    me: HARNESS_ME,
    sandboxUiSessionEpoch: 1000,
    sessionGeneration: 1000,
    editorService: null,
  }
  handle.getSessionState.mockResolvedValue(session as never)
  const app = renderAppController()
  unmount = app.unmount
  await waitFor(() => expect(app.result.current.presentationLifetimeId).toBeTruthy())
  const lifetime = presentationLifetimeFor(document)
  let nested = false
  const stop = lifetime.subscribe(() => {
    if (nested) return
    nested = true
    lifetime.publish({ account: HARNESS_ME.id, epoch: 1002, generation: 1002 }, lifetime.capture())
  })
  handle.getSessionState.mockResolvedValue({
    ...session,
    sandboxUiSessionEpoch: 1001,
    sessionGeneration: 1001,
  } as never)
  await act(async () => {
    await app.result.current.loadSession()
  })
  stop()
  expect(nested).toBe(true)
  expect(lifetime.current()).not.toBeNull()
  expect(app.result.current.sessionGeneration).toBe(1001)
  expect(app.result.current.presentationLifetimeId).toBeNull()
  handle.getSessionState.mockResolvedValue({
    ...session,
    sandboxUiSessionEpoch: 1002,
    sessionGeneration: 1002,
  } as never)
  await act(async () => {
    await app.result.current.loadSession()
  })
  expect(app.result.current.presentationLifetimeId).toBe(lifetime.current()?.id)
})
