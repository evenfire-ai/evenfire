import type { EditorDocumentOwner } from './documentOwner'

/** Install before React so close protection survives every App mount. */
export function installEditorCloseGuard(target: Window, owner: EditorDocumentOwner): () => void {
  const beforeUnload = (event: BeforeUnloadEvent) => {
    if (!owner.hasReadOwnerObligations()) return
    event.preventDefault()
    event.returnValue = ''
    target.dispatchEvent(new Event('editor:close-resolution-requested'))
  }
  target.addEventListener('beforeunload', beforeUnload)
  return () => target.removeEventListener('beforeunload', beforeUnload)
}
