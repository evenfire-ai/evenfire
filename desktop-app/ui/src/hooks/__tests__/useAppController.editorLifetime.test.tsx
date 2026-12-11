// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act, waitFor } from '@testing-library/react'
import { destroyEditorDocumentOwner, editorDocumentOwner } from '@lib/editor/documentOwner'
import type { EditorRegistry } from '@lib/editor/registry'
import type { EditorWorkspace } from '@lib/editor/workspace'
import {
  HARNESS_ME,
  installAppControllerClerum,
  renderAppController,
} from '../domain/__tests__/__fixtures__/appControllerHarness'
import { uninstallMockClerum } from '../domain/__tests__/__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type Lifetime = { workspace: EditorWorkspace; registry: EditorRegistry<unknown> }
const current = (controller: unknown) =>
  (controller as { getEditorWorkspace?: () => Lifetime | null }).getEditorWorkspace?.()
const service = {
  environmentKey: 'fixture-env',
  restRouteBase: 'https://api.example.test',
  configuredRpcOrigin: 'https://rpc.example.test',
}
const snapshot = (epoch = 3, generation = 10, me = HARNESS_ME) => ({
  authenticated: true,
  me,
  sandboxUiSessionEpoch: epoch,
  sessionGeneration: generation,
  editorService: service,
})
let unmount: (() => void) | undefined
afterEach(() => {
  unmount?.()
  unmount = undefined
  destroyEditorDocumentOwner(document)
  vi.restoreAllMocks()
  uninstallMockClerum()
})

it('creates one document-owned editor lifetime from the trusted authenticated publication', async () => {
  const { handle } = installAppControllerClerum()
  handle.getSessionState.mockResolvedValue(snapshot())
  const app = renderAppController()
  unmount = app.unmount
  await waitFor(() => expect(app.result.current.isAuthenticated).toBe(true))
  expect(current(app.result.current)?.workspace.identity).toMatchObject({
    accountId: HARNESS_ME.id,
    sandboxUiSessionEpoch: 3,
    birthSessionGeneration: 10,
    editorService: service,
  })
})

it('retains a lifetime across same-account team and email changes, and replaces it on a newer epoch', async () => {
  const { handle } = installAppControllerClerum()
  handle.getSessionState.mockResolvedValue(snapshot())
  const app = renderAppController()
  unmount = app.unmount
  await waitFor(() => expect(app.result.current.isAuthenticated).toBe(true))
  const initial = current(app.result.current)
  expect(initial).toBeTruthy()
  const same = { ...HARNESS_ME, email: 'changed@example.test', teamId: 'team-b' }
  handle.getSessionState.mockResolvedValue(snapshot(3, 11, same))
  await act(async () => app.result.current.loadSession())
  expect(current(app.result.current)?.registry).toBe(initial?.registry)
  handle.getSessionState.mockResolvedValue(snapshot(4, 12, same))
  await act(async () => app.result.current.loadSession())
  expect(current(app.result.current)?.registry).not.toBe(initial?.registry)
  expect(initial?.registry.begin()).toBeNull()
})

it('does not revive a retired lifetime when an older authenticated load resolves after external logout', async () => {
  const { handle, clerum } = installAppControllerClerum()
  handle.getSessionState.mockResolvedValue(snapshot())
  const app = renderAppController()
  unmount = app.unmount
  await waitFor(() => expect(app.result.current.isAuthenticated).toBe(true))
  const initial = current(app.result.current)
  expect(initial).toBeTruthy()
  let release!: (value: ReturnType<typeof snapshot>) => void
  handle.getSessionState.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        release = resolve
      })
  )
  let loading!: Promise<void>
  act(() => {
    loading = app.result.current.loadSession()
  })
  const auth = (clerum as unknown as { auth: { onExternalLogout: ReturnType<typeof vi.fn> } }).auth
  const externalLogout = auth.onExternalLogout.mock.calls.at(-1)?.[0] as () => void
  expect(externalLogout).toBeTypeOf('function')
  act(() => externalLogout())
  expect(initial?.registry.begin()).toBeNull()
  await act(async () => {
    release(snapshot())
    await loading
  })
  expect(current(app.result.current)).toBeNull()
})

it('ignores stale publications without hiding the current lifetime and denies a same-epoch mismatch', async () => {
  const { handle } = installAppControllerClerum()
  handle.getSessionState.mockResolvedValue(snapshot())
  const app = renderAppController()
  unmount = app.unmount
  await waitFor(() => expect(app.result.current.isAuthenticated).toBe(true))
  const initial = current(app.result.current)
  expect(initial).toBeTruthy()
  handle.getSessionState.mockResolvedValue(snapshot(2, 30))
  await act(async () => app.result.current.loadSession())
  expect(current(app.result.current)?.registry).toBe(initial?.registry)
  handle.getSessionState.mockResolvedValue(snapshot(3, 9))
  await act(async () => app.result.current.loadSession())
  expect(current(app.result.current)?.registry).toBe(initial?.registry)
  handle.getSessionState.mockResolvedValue(snapshot(3, 11, { ...HARNESS_ME, id: 'other-user' }))
  await act(async () => app.result.current.loadSession())
  expect(current(app.result.current)).toBeNull()
  expect(initial?.registry.begin()).toBeNull()
  handle.getSessionState.mockResolvedValue(snapshot(3, 10))
  await act(async () => app.result.current.loadSession())
  expect(current(app.result.current)?.registry).toBe(initial?.registry)
  // The rejected generation 11 did not advance the accepted generation floor.
  handle.getSessionState.mockResolvedValue(snapshot(4, 10))
  await act(async () => app.result.current.loadSession())
  expect(current(app.result.current)?.workspace.identity.sandboxUiSessionEpoch).toBe(4)
  expect(initial?.registry.begin()).toBeNull()
})

it('ignores invalidation at birth, retires a later invalidation, and rejects a below-floor rebirth', async () => {
  const { handle } = installAppControllerClerum()
  handle.getSessionState.mockResolvedValue(snapshot())
  const app = renderAppController()
  unmount = app.unmount
  await waitFor(() => expect(app.result.current.isAuthenticated).toBe(true))
  const initial = current(app.result.current)
  expect(initial).toBeTruthy()
  act(() => app.result.current.invalidateEditorWorkspace(10))
  expect(current(app.result.current)?.registry).toBe(initial?.registry)
  act(() => app.result.current.invalidateEditorWorkspace(12))
  expect(current(app.result.current)).toBeNull()
  expect(initial?.registry.begin()).toBeNull()
  handle.getSessionState.mockResolvedValue(snapshot(3, 11))
  await act(async () => app.result.current.loadSession())
  expect(current(app.result.current)).toBeNull()
  handle.getSessionState.mockResolvedValue(snapshot(4, 12))
  await act(async () => app.result.current.loadSession())
  expect(current(app.result.current)?.workspace.identity.sandboxUiSessionEpoch).toBe(4)
})

it('keeps a live lifetime on failed logout and retires it on a successful logout reset', async () => {
  const { handle } = installAppControllerClerum()
  handle.getSessionState.mockResolvedValue(snapshot())
  handle.logout.mockRejectedValueOnce(new Error('fixture failure'))
  const app = renderAppController()
  unmount = app.unmount
  await waitFor(() => expect(app.result.current.isAuthenticated).toBe(true))
  const initial = current(app.result.current)
  expect(initial).toBeTruthy()
  await act(async () => app.result.current.handleLogout())
  expect(current(app.result.current)?.registry).toBe(initial?.registry)
  handle.logout.mockResolvedValueOnce({ ok: true, sessionGeneration: 11 })
  handle.getSessionState.mockResolvedValue({ authenticated: false, me: null })
  await act(async () => app.result.current.handleLogout())
  expect(initial?.registry.begin()).toBeNull()
  expect(current(app.result.current)).toBeNull()
})

it('continues an external sign-out when an editor retirement subscriber throws', async () => {
  const { handle, clerum } = installAppControllerClerum()
  handle.getSessionState.mockResolvedValue(snapshot())
  const app = renderAppController()
  unmount = app.unmount
  await waitFor(() => expect(app.result.current.isAuthenticated).toBe(true))
  const failure = new Error('fixture retirement listener')
  const report = vi.fn()
  vi.stubGlobal('reportError', report)
  const remove = editorDocumentOwner(document).subscribe(() => {
    throw failure
  })
  try {
    const auth = (clerum as unknown as { auth: { onExternalLogout: ReturnType<typeof vi.fn> } })
      .auth
    const externalLogout = auth.onExternalLogout.mock.calls.at(-1)?.[0] as () => void
    expect(() => act(() => externalLogout())).not.toThrow()
    expect(app.result.current.isAuthenticated).toBe(false)
    expect(current(app.result.current)).toBeNull()
    await waitFor(() => expect(report).toHaveBeenCalledWith(failure))
  } finally {
    remove()
    vi.unstubAllGlobals()
  }
})

it('continues an authenticated publication when an editor subscriber throws', async () => {
  const { handle } = installAppControllerClerum()
  handle.getSessionState.mockResolvedValue(snapshot())
  const app = renderAppController()
  unmount = app.unmount
  await waitFor(() => expect(app.result.current.isAuthenticated).toBe(true))
  const failure = new Error('fixture publication listener')
  const report = vi.fn()
  vi.stubGlobal('reportError', report)
  const remove = editorDocumentOwner(document).subscribe(() => {
    throw failure
  })
  try {
    const changed = { ...HARNESS_ME, email: 'updated@example.test' }
    handle.getSessionState.mockResolvedValue(snapshot(3, 11, changed))
    await act(async () => app.result.current.loadSession())
    expect(app.result.current.isAuthenticated).toBe(true)
    expect(app.result.current.me?.email).toBe('updated@example.test')
    await waitFor(() => expect(report).toHaveBeenCalledWith(failure))
  } finally {
    remove()
    vi.unstubAllGlobals()
  }
})

it('returns from editor invalidation when an editor subscriber throws', async () => {
  const { handle } = installAppControllerClerum()
  handle.getSessionState.mockResolvedValue(snapshot())
  const app = renderAppController()
  unmount = app.unmount
  await waitFor(() => expect(app.result.current.isAuthenticated).toBe(true))
  const failure = new Error('fixture invalidation listener')
  const report = vi.fn()
  vi.stubGlobal('reportError', report)
  const remove = editorDocumentOwner(document).subscribe(() => {
    throw failure
  })
  try {
    expect(() => act(() => app.result.current.invalidateEditorWorkspace(11))).not.toThrow()
    expect(current(app.result.current)).toBeNull()
    await waitFor(() => expect(report).toHaveBeenCalledWith(failure))
  } finally {
    remove()
    vi.unstubAllGlobals()
  }
})

it('keeps a newer workspace when an older authenticated load settles later', async () => {
  const { handle } = installAppControllerClerum()
  handle.getSessionState.mockResolvedValue(snapshot())
  const app = renderAppController()
  unmount = app.unmount
  await waitFor(() => expect(app.result.current.isAuthenticated).toBe(true))
  const oldWorkspace = current(app.result.current)
  let release!: (value: ReturnType<typeof snapshot>) => void
  handle.getSessionState.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        release = resolve
      })
  )
  let oldLoad!: Promise<void>
  act(() => {
    oldLoad = app.result.current.loadSession()
  })
  handle.getSessionState.mockResolvedValue(snapshot(4, 12))
  await act(async () => app.result.current.loadSession())
  const newer = current(app.result.current)
  expect(newer?.registry).not.toBe(oldWorkspace?.registry)
  await act(async () => {
    release(snapshot(3, 10))
    await oldLoad
  })
  expect(current(app.result.current)?.registry).toBe(newer?.registry)
  expect(current(app.result.current)?.workspace.identity.sandboxUiSessionEpoch).toBe(4)
})

it('allows a fresh local incarnation after external reset even when Main retains the same session epoch', async () => {
  const { handle, clerum } = installAppControllerClerum()
  handle.getSessionState.mockResolvedValue(snapshot())
  const app = renderAppController()
  unmount = app.unmount
  await waitFor(() => expect(app.result.current.isAuthenticated).toBe(true))
  const oldWorkspace = current(app.result.current)
  const auth = (clerum as unknown as { auth: { onExternalLogout: ReturnType<typeof vi.fn> } }).auth
  const externalLogout = auth.onExternalLogout.mock.calls.at(-1)?.[0] as () => void
  act(() => externalLogout())
  expect(current(app.result.current)).toBeNull()
  await act(async () => app.result.current.loadSession())
  const fresh = current(app.result.current)
  expect(fresh?.workspace.identity.sandboxUiSessionEpoch).toBe(3)
  expect(fresh?.workspace.identity.workspaceIncarnation).not.toBe(
    oldWorkspace?.workspace.identity.workspaceIncarnation
  )
  expect(fresh?.registry).not.toBe(oldWorkspace?.registry)
  expect(oldWorkspace?.registry.begin()).toBeNull()
})

it('keeps the document generation floor across a logout reset', async () => {
  const { handle, clerum } = installAppControllerClerum()
  handle.getSessionState.mockResolvedValue(snapshot(3, 20))
  const app = renderAppController()
  unmount = app.unmount
  await waitFor(() => expect(app.result.current.isAuthenticated).toBe(true))
  expect(current(app.result.current)).toBeTruthy()
  const auth = (clerum as unknown as { auth: { onExternalLogout: ReturnType<typeof vi.fn> } }).auth
  const externalLogout = auth.onExternalLogout.mock.calls.at(-1)?.[0] as () => void
  act(() => externalLogout())
  handle.getSessionState.mockResolvedValue(snapshot(3, 19))
  await act(async () => app.result.current.loadSession())
  expect(current(app.result.current)).toBeNull()
  handle.getSessionState.mockResolvedValue(snapshot(3, 20))
  await act(async () => app.result.current.loadSession())
  expect(current(app.result.current)?.workspace.identity.birthSessionGeneration).toBe(20)
})

it('does not let an older signed-out load retire a newer authenticated workspace', async () => {
  const { handle } = installAppControllerClerum()
  handle.getSessionState.mockResolvedValue(snapshot())
  const app = renderAppController()
  unmount = app.unmount
  await waitFor(() => expect(app.result.current.isAuthenticated).toBe(true))
  let release!: (value: { authenticated: false; me: null }) => void
  handle.getSessionState.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        release = resolve
      })
  )
  let oldLoad!: Promise<void>
  act(() => {
    oldLoad = app.result.current.loadSession()
  })
  handle.getSessionState.mockResolvedValue(snapshot(4, 12))
  await act(async () => app.result.current.loadSession())
  const newer = current(app.result.current)
  expect(newer?.workspace.identity.sandboxUiSessionEpoch).toBe(4)
  await act(async () => {
    release({ authenticated: false, me: null })
    await oldLoad
  })
  expect(current(app.result.current)?.registry).toBe(newer?.registry)
  expect(newer?.registry.begin()).not.toBeNull()
})

it('does not let an older signed-out load retire a later same-lifetime authenticated publication', async () => {
  const { handle } = installAppControllerClerum()
  handle.getSessionState.mockResolvedValue(snapshot())
  const app = renderAppController()
  unmount = app.unmount
  await waitFor(() => expect(app.result.current.isAuthenticated).toBe(true))
  let release!: (value: { authenticated: false; me: null }) => void
  handle.getSessionState.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        release = resolve
      })
  )
  let oldLoad!: Promise<void>
  act(() => {
    oldLoad = app.result.current.loadSession()
  })
  handle.getSessionState.mockResolvedValue(snapshot(3, 11))
  await act(async () => app.result.current.loadSession())
  const currentOwner = current(app.result.current)
  expect(currentOwner?.workspace.generationFloor).toBe(11)
  await act(async () => {
    release({ authenticated: false, me: null })
    await oldLoad
  })
  expect(current(app.result.current)?.registry).toBe(currentOwner?.registry)
  expect(currentOwner?.registry.begin()).not.toBeNull()
})

it('retires the document owner on an existing invalidation while no controller is mounted', async () => {
  const { editorDocumentOwner } = await import('@lib/editor/documentOwner')
  let callback!: (event: { sessionGeneration: number }) => void
  const unsubscribe = vi.fn()
  const owner = editorDocumentOwner(document)
  const subscribe = vi.fn((listener: (event: { sessionGeneration: number }) => void) => {
    callback = listener
    return unsubscribe
  })
  owner.bindInvalidation(subscribe)
  owner.bindInvalidation(subscribe)
  expect(subscribe).toHaveBeenCalledOnce()
  const { handle } = installAppControllerClerum()
  handle.getSessionState.mockResolvedValue(snapshot())
  const first = renderAppController()
  unmount = first.unmount
  await waitFor(() => expect(first.result.current.isAuthenticated).toBe(true))
  const oldWorkspace = current(first.result.current)
  expect(oldWorkspace).toBeTruthy()
  first.unmount()
  unmount = undefined
  callback({ sessionGeneration: 11 })
  expect(oldWorkspace?.registry.begin()).toBeNull()
  handle.getSessionState.mockResolvedValue(snapshot(4, 11))
  const second = renderAppController()
  unmount = second.unmount
  await waitFor(() => expect(second.result.current.isAuthenticated).toBe(true))
  expect(current(second.result.current)?.workspace.identity.sandboxUiSessionEpoch).toBe(4)
  expect(current(second.result.current)?.registry).not.toBe(oldWorkspace?.registry)
})

it('does not let an unmounted presentation logout reset retire a newer document workspace', async () => {
  const { handle } = installAppControllerClerum()
  handle.getSessionState.mockResolvedValue(snapshot())
  let release!: (value: { ok: true; sessionGeneration: number }) => void
  handle.logout.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        release = resolve
      })
  )
  const first = renderAppController()
  unmount = first.unmount
  await waitFor(() => expect(first.result.current.isAuthenticated).toBe(true))
  expect(current(first.result.current)).toBeTruthy()
  let oldLogout!: Promise<void>
  act(() => {
    oldLogout = first.result.current.handleLogout()
  })
  expect(handle.logout).toHaveBeenCalledOnce()
  first.unmount()
  unmount = undefined
  handle.getSessionState.mockResolvedValue(snapshot(4, 12))
  const second = renderAppController()
  unmount = second.unmount
  await waitFor(() => expect(second.result.current.isAuthenticated).toBe(true))
  const fresh = current(second.result.current)
  expect(fresh?.workspace.identity.sandboxUiSessionEpoch).toBe(4)
  await act(async () => {
    release({ ok: true, sessionGeneration: 11 })
    await oldLogout
  })
  expect(current(second.result.current)?.registry).toBe(fresh?.registry)
  expect(fresh?.registry.begin()).not.toBeNull()
})

it('retires the workspace installed when a still-mounted presentation commits a delayed logout reset', async () => {
  const { handle } = installAppControllerClerum()
  handle.getSessionState.mockResolvedValue(snapshot())
  let release!: (value: { ok: true; sessionGeneration: number }) => void
  handle.logout.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        release = resolve
      })
  )
  const app = renderAppController()
  unmount = app.unmount
  await waitFor(() => expect(app.result.current.isAuthenticated).toBe(true))
  let logout!: Promise<void>
  act(() => {
    logout = app.result.current.handleLogout()
  })
  handle.getSessionState.mockResolvedValue(snapshot(4, 12))
  await act(async () => app.result.current.loadSession())
  const installed = current(app.result.current)
  expect(installed?.workspace.identity.sandboxUiSessionEpoch).toBe(4)
  let releaseLoad!: (value: { authenticated: false; me: null }) => void
  handle.getSessionState.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        releaseLoad = resolve
      })
  )
  act(() => {
    release({ ok: true, sessionGeneration: 11 })
  })
  await waitFor(() => expect(releaseLoad).toBeTypeOf('function'))
  expect(installed?.registry.begin()).toBeNull()
  expect(current(app.result.current)).toBeNull()
  await act(async () => {
    releaseLoad({ authenticated: false, me: null })
    await logout
  })
})

it('does not let an unmounted presentation signed-out result retire the current document owner', async () => {
  const { handle } = installAppControllerClerum()
  handle.getSessionState.mockResolvedValue(snapshot())
  const first = renderAppController()
  unmount = first.unmount
  await waitFor(() => expect(first.result.current.isAuthenticated).toBe(true))
  const workspace = current(first.result.current)
  expect(workspace).toBeTruthy()
  let releaseOld!: (value: { authenticated: false; me: null }) => void
  handle.getSessionState.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        releaseOld = resolve
      })
  )
  let oldLoad!: Promise<void>
  act(() => {
    oldLoad = first.result.current.loadSession()
  })
  first.unmount()
  unmount = undefined
  let releaseNew!: (value: ReturnType<typeof snapshot>) => void
  handle.getSessionState.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        releaseNew = resolve
      })
  )
  const second = renderAppController()
  unmount = second.unmount
  await waitFor(() => expect(releaseNew).toBeTypeOf('function'))
  await act(async () => {
    releaseOld({ authenticated: false, me: null })
    await oldLoad
  })
  expect(current(second.result.current)?.registry).toBe(workspace?.registry)
  await act(async () => {
    releaseNew(snapshot())
  })
  await waitFor(() => expect(second.result.current.isAuthenticated).toBe(true))
  expect(current(second.result.current)?.registry).toBe(workspace?.registry)
})
