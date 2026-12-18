import type { EditorDocumentOwner } from './editor/documentOwner'
import type { PresentationLifetime } from './presentationLifetime'

/** Fence both applicable document owners before running any resulting callbacks. */
export function invalidatePresentationOwners(
  editor: EditorDocumentOwner,
  presentation: PresentationLifetime,
  event: { sessionGeneration: number }
): void {
  const notifyEditor = editor.prepareInvalidation(event.sessionGeneration)
  const notifyPresentation = presentation.prepareInvalidation(event.sessionGeneration)
  const errors: unknown[] = []
  for (const notify of [notifyEditor, notifyPresentation]) {
    if (!notify) continue
    try {
      notify()
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1)
    throw new AggregateError(errors, 'document invalidation notifications failed')
}

/** Keep an existing IPC listener's delivery independent of local subscriber failures. */
export function wrapPresentationInvalidation<T extends { sessionGeneration: number }>(
  editor: EditorDocumentOwner,
  presentation: PresentationLifetime,
  existing: (event: T) => void
): (event: T) => void {
  return event => {
    const errors: unknown[] = []
    try {
      invalidatePresentationOwners(editor, presentation, event)
    } catch (error) {
      errors.push(error)
    }
    try {
      existing(event)
    } catch (error) {
      errors.push(error)
    }
    if (errors.length) {
      const error =
        errors.length === 1 ? errors[0] : new AggregateError(errors, 'document invalidation failed')
      reportPresentationError(error)
    }
  }
}

/** Report after the current application callback so existing work can complete. */
export function reportPresentationError(error: unknown): void {
  queueMicrotask(() => {
    try {
      globalThis.reportError(error)
    } catch (reportingError) {
      throw new AggregateError([error, reportingError], 'presentation error reporting failed')
    }
  })
}
