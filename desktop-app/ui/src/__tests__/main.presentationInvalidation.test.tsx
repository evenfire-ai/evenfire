// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { destroyEditorDocumentOwner, editorDocumentOwner } from '@lib/editor/documentOwner'
import { presentationLifetimeFor } from '@lib/presentationLifetime'

const root = vi.hoisted(() => ({ render: vi.fn(), create: vi.fn() }))
vi.mock('react-dom/client', () => ({ createRoot: root.create }))
vi.mock('@/App', () => ({ App: () => null }))

afterEach(() => {
  destroyEditorDocumentOwner(document)
  presentationLifetimeFor(document).reset()
  vi.unstubAllGlobals()
  vi.resetModules()
  document.body.innerHTML = ''
})

it('registers the existing document-owned ingress once and fences both owners', async () => {
  root.create.mockReturnValue({ render: root.render })
  document.body.innerHTML = '<div id="root"></div>'
  let deliver: ((event: { sessionGeneration: number }) => void) | undefined
  const unsubscribe = vi.fn()
  const onSessionInvalidated = vi.fn((callback: (event: { sessionGeneration: number }) => void) => {
    deliver = callback
    return unsubscribe
  })
  vi.stubGlobal('clerum', {
    sandboxUi: { onSessionInvalidated },
    window: { onEditorCloseRefused: () => () => {} },
  })
  await import('../main')
  expect(onSessionInvalidated).toHaveBeenCalledOnce()
  const editor = editorDocumentOwner(document)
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
  const presentation = presentationLifetimeFor(document)
  presentation.publish({ epoch: 1, generation: 1, account: 'member' }, presentation.capture())
  expect(editor.getWorkspace()).not.toBeNull()
  expect(presentation.current()).not.toBeNull()
  deliver!({ sessionGeneration: 2 })
  expect(editor.getWorkspace()).toBeNull()
  expect(presentation.current()).toBeNull()
  destroyEditorDocumentOwner(document)
  expect(unsubscribe).toHaveBeenCalledOnce()
})
