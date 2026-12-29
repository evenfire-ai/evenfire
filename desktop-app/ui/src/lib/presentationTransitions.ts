import type { SessionState } from '../../../src/types'
import type { EditorDocumentOwner, EditorPublicationReceipt } from './editor/documentOwner'
import type {
  PresentationIdentity,
  PresentationLifetime,
  PresentationReceipt,
} from './presentationLifetime'

/** Both operations must be synchronous local owner transitions; they grant no authority. */
function transition(
  editor: EditorDocumentOwner,
  presentation: PresentationLifetime,
  edit: () => void,
  present: () => void
): void {
  const finishEditor = editor.beginNotificationBatch()
  let finishPresentation: (() => () => void) | null = null
  const errors: unknown[] = []
  try {
    finishPresentation = presentation.beginNotificationBatch()
    try {
      edit()
    } catch (error) {
      errors.push(error)
    }
    try {
      present()
    } catch (error) {
      errors.push(error)
    }
  } finally {
    let flushEditor: (() => void) | undefined
    let flushPresentation: (() => void) | undefined
    try {
      flushEditor = finishEditor()
    } catch (error) {
      errors.push(error)
    }
    try {
      flushPresentation = finishPresentation?.()
    } catch (error) {
      errors.push(error)
    }
    try {
      flushEditor?.()
    } catch (error) {
      errors.push(error)
    }
    try {
      flushPresentation?.()
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, 'document presentation transition failed')
}

export function publishDocumentLifetimes(
  editor: EditorDocumentOwner,
  presentation: PresentationLifetime,
  session: SessionState,
  editorReceipt: EditorPublicationReceipt,
  presentationReceipt: PresentationReceipt,
  useEditor: boolean,
  usePresentation: boolean
): PresentationIdentity | null {
  let accepted: PresentationIdentity | null = null
  let acceptedReceipt: PresentationReceipt | null = null
  transition(
    editor,
    presentation,
    () => {
      if (useEditor) editor.publish(session, editorReceipt)
    },
    () => {
      if (!usePresentation) return
      if (session.authenticated === false)
        presentation.publishSignedOut(presentationReceipt, session.sessionGeneration as number)
      else {
        accepted = presentation.publish(
          {
            account: session.authenticated === true ? (session.me?.id ?? '') : '',
            epoch: session.sandboxUiSessionEpoch as number,
            generation: session.sessionGeneration as number,
          },
          presentationReceipt
        )
        if (accepted) acceptedReceipt = presentation.capture()
      }
    }
  )
  return accepted &&
    acceptedReceipt &&
    presentation.current() === accepted &&
    presentation.isCurrentReceipt(acceptedReceipt)
    ? accepted
    : null
}

export function resetDocumentLifetimes(
  editor: EditorDocumentOwner,
  presentation: PresentationLifetime,
  editorMount: symbol,
  presentationMount: symbol
): void {
  transition(
    editor,
    presentation,
    () => editor.retirePresentation(editorMount),
    () => {
      if (presentation.isCurrentPresentation(presentationMount)) presentation.reset()
    }
  )
}
