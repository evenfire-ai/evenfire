import { afterEach, expect, it, vi } from 'vitest'
import { EditorDocumentOwner } from '../../ui/src/lib/editor/documentOwner'
import { wrapPresentationInvalidation } from '../../ui/src/lib/presentationInvalidation'
import { PresentationLifetime } from '../../ui/src/lib/presentationLifetime'

const mocked = vi.hoisted(() => ({
  expose: vi.fn(),
  listeners: [] as Array<(_event: unknown, payload: unknown) => void>,
}))
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: mocked.expose },
  ipcRenderer: {
    invoke: vi.fn(),
    on: (channel: string, listener: (_event: unknown, payload: unknown) => void) => {
      if (channel === 'sandboxUi:sessionInvalidated') mocked.listeners.push(listener)
    },
    off: vi.fn(),
    removeListener: vi.fn(),
  },
  webUtils: { getPathForFile: vi.fn() },
}))
afterEach(() => {
  mocked.listeners.length = 0
  mocked.expose.mockReset()
  vi.unstubAllGlobals()
  vi.resetModules()
})

it('preserves separate preload listeners after atomic fencing and deferred reporter failure', async () => {
  await import('../preload.js')
  const exposed = mocked.expose.mock.calls.find(
    ([name]) => name === 'clerum'
  )?.[1] as typeof window.clerum
  const editor = new EditorDocumentOwner()
  editor.publish(
    {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 1,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    editor.capture()
  )
  const presentation = new PresentationLifetime()
  presentation.publish({ epoch: 1, generation: 1, account: 'member' }, presentation.capture())
  const failure = new Error('fixture listener failure')
  const reportingFailure = new Error('fixture reporting failure')
  editor.subscribe(() => {
    throw failure
  })
  const legacy = vi.fn((event: { sessionGeneration: number }) =>
    editor.invalidate(event.sessionGeneration)
  )
  const second = vi.fn()
  const queued: VoidFunction[] = []
  vi.stubGlobal('queueMicrotask', (callback: VoidFunction) => {
    queued.push(callback)
  })
  vi.stubGlobal('reportError', () => {
    throw reportingFailure
  })
  exposed.sandboxUi.onSessionInvalidated(wrapPresentationInvalidation(editor, presentation, legacy))
  exposed.sandboxUi.onSessionInvalidated(second)
  expect(mocked.listeners).toHaveLength(2)
  for (const listener of mocked.listeners)
    listener({}, { sessionGeneration: -1, appDeepLinkMinimumId: 1, gfsDeepLinkMinimumId: 1 })
  expect(legacy).not.toHaveBeenCalled()
  expect(second).not.toHaveBeenCalled()
  const event = { sessionGeneration: 2, appDeepLinkMinimumId: 3, gfsDeepLinkMinimumId: 7 }
  for (const listener of mocked.listeners) listener({}, event)
  expect(legacy).toHaveBeenCalledExactlyOnceWith(event)
  expect(second).toHaveBeenCalledExactlyOnceWith(event)
  expect(editor.getWorkspace()).toBeNull()
  expect(presentation.current()).toBeNull()
  expect(queued).toHaveLength(1)
  let reported: unknown
  try {
    queued[0]!()
  } catch (error) {
    reported = error
  }
  expect((reported as AggregateError).errors).toEqual([failure, reportingFailure])
})
