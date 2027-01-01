// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { installEditorCloseGuard } from './closeGuard'
import { EditorDocumentOwner } from './documentOwner'

let dispose: (() => void) | undefined
let owner: EditorDocumentOwner | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  owner?.destroy()
  owner = undefined
})

it('vetoes a cancelable document close while the document owner retains editor work', async () => {
  owner = new EditorDocumentOwner()
  owner.publish(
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
    owner.capture()
  )
  const workspace = owner.getWorkspace()!
  const admitted = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    { drive: 'main', resourceId: 'resource' },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: 'base',
        version: 1,
        bytes: new TextEncoder().encode('base'),
        codec: { bom: false, newline: 'lf' },
        resource: { drive: 'main', resourceId: 'resource', name: 'note.md' } as never,
      }),
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (admitted.kind !== 'admitted') throw new Error('expected entry')
  admitted.entry.value.reader.start()
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  const view = admitted.entry.value.reader.view()
  if (view.kind !== 'visible') throw new Error('expected visible source')
  const input = admitted.entry.value.reader.attachInput(
    () => true,
    () => 0
  )
  if (!input) throw new Error('expected input owner')
  input.accept(view.revision, 'draft')
  expect(owner.captureCloseTarget()).toEqual({
    workspaceId: admitted.entry.workspaceId,
    entryId: admitted.entry.id,
  })
  const requested = vi.fn()
  window.addEventListener('editor:close-resolution-requested', requested)
  let closeRefused!: () => void
  const unsubscribe = vi.fn()
  dispose = installEditorCloseGuard(window, owner, ask => {
    closeRefused = ask
    return unsubscribe
  })
  const clean = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(clean)
  expect(clean.defaultPrevented).toBe(true)
  // Main may have wanted to reload the window, and then the user is asked nothing.
  expect(requested).not.toHaveBeenCalled()
  closeRefused()
  expect(requested).toHaveBeenCalledOnce()
  dispose()
  expect(unsubscribe).toHaveBeenCalledOnce()
  window.removeEventListener('editor:close-resolution-requested', requested)
  input.dispose()
})

it('keeps an open editor decision in the close guard after its work is otherwise clean', () => {
  owner = new EditorDocumentOwner()
  const hold = owner.holdCloseDecision()
  dispose = installEditorCloseGuard(window, owner, () => () => undefined)
  const pending = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(pending)
  expect(pending.defaultPrevented).toBe(true)
  hold.release()
  const clear = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(clear)
  expect(clear.defaultPrevented).toBe(false)
})
