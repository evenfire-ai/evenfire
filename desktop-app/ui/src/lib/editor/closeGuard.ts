import type { EditorDocumentOwner } from './documentOwner'

/**
 * Install before React so close protection survives every App mount.
 *
 * `onCloseRefused` is main's word that the user wanted to close the window. The veto alone does not
 * tell: main also reloads a window by itself, and then there is nothing to ask the user.
 */
export function installEditorCloseGuard(
  target: Window,
  owner: EditorDocumentOwner,
  onCloseRefused: (ask: () => void) => () => void
): () => void {
  const beforeUnload = (event: BeforeUnloadEvent) => {
    if (!owner.hasReadOwnerObligations()) return
    event.preventDefault()
    event.returnValue = ''
  }
  target.addEventListener('beforeunload', beforeUnload)
  const unsubscribe = onCloseRefused(() =>
    target.dispatchEvent(new Event('editor:close-resolution-requested'))
  )
  return () => {
    target.removeEventListener('beforeunload', beforeUnload)
    unsubscribe()
  }
}
