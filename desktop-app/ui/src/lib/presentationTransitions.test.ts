import { expect, it, vi } from 'vitest'
import { EditorDocumentOwner } from './editor/documentOwner'
import { PresentationLifetime } from './presentationLifetime'
import { publishDocumentLifetimes, resetDocumentLifetimes } from './presentationTransitions'

const session = (epoch: number, generation: number) => ({
  authenticated: true,
  me: { id: 'member' },
  sessionGeneration: generation,
  sandboxUiSessionEpoch: epoch,
  editorService: {
    environmentKey: 'dev',
    restRouteBase: 'https://service.example.test',
    configuredRpcOrigin: null,
  },
})

function setup() {
  const editor = new EditorDocumentOwner()
  const presentation = new PresentationLifetime()
  editor.publish(session(1, 1) as never, editor.capture())
  presentation.publish({ epoch: 1, generation: 1, account: 'member' }, presentation.capture())
  return { editor, presentation }
}

it('publishes a new lifetime to both owners before either owner notifies', () => {
  const { editor, presentation } = setup()
  const previous = presentation.current()
  const editorNotice = vi.fn(() => expect(presentation.current()).not.toBe(previous))
  const presentationNotice = vi.fn(() =>
    expect(editor.getWorkspace()?.workspace.identity.sandboxUiSessionEpoch).toBe(2)
  )
  editor.subscribe(editorNotice)
  presentation.subscribe(presentationNotice)
  publishDocumentLifetimes(
    editor,
    presentation,
    session(2, 2) as never,
    editor.capture(),
    presentation.capture(),
    true,
    true
  )
  expect(editorNotice).toHaveBeenCalledOnce()
  expect(presentationNotice).toHaveBeenCalledOnce()
})

it('permits a newer reentrant transition without an old batch overwriting it', () => {
  const { editor, presentation } = setup()
  let replace = true
  editor.subscribe(() => {
    if (!replace) return
    replace = false
    publishDocumentLifetimes(
      editor,
      presentation,
      session(3, 3) as never,
      editor.capture(),
      presentation.capture(),
      true,
      true
    )
  })
  expect(() =>
    publishDocumentLifetimes(
      editor,
      presentation,
      session(2, 2) as never,
      editor.capture(),
      presentation.capture(),
      true,
      true
    )
  ).not.toThrow()
  expect(editor.getWorkspace()?.workspace.identity.sandboxUiSessionEpoch).toBe(3)
  expect(presentation.current()).not.toBeNull()
  expect(
    presentation.publish({ epoch: 3, generation: 3, account: 'member' }, presentation.capture())
  ).toBe(presentation.current())
})

it('resets both owners before notifying either listener', () => {
  const { editor, presentation } = setup()
  const editorMount = Symbol('editor')
  const presentationMount = Symbol('presentation')
  editor.attachPresentation(editorMount)
  presentation.attachPresentation(presentationMount)
  const editorNotice = vi.fn(() => expect(presentation.current()).toBeNull())
  const presentationNotice = vi.fn(() => expect(editor.getWorkspace()).toBeNull())
  editor.subscribe(editorNotice)
  presentation.subscribe(presentationNotice)
  resetDocumentLifetimes(editor, presentation, editorMount, presentationMount)
  expect(editorNotice).toHaveBeenCalledOnce()
  expect(presentationNotice).toHaveBeenCalledOnce()
})

it('updates presentation independently when the new editor service is invalid', () => {
  const { editor, presentation } = setup()
  const previous = presentation.current()
  const invalidService = { ...session(2, 2), editorService: null }
  publishDocumentLifetimes(
    editor,
    presentation,
    invalidService as never,
    editor.capture(),
    presentation.capture(),
    true,
    true
  )
  expect(editor.getWorkspace()).toBeNull()
  expect(presentation.current()).not.toBe(previous)
  expect(presentation.current()).not.toBeNull()
})

it('notifies both owners even when a listener throws', () => {
  const { editor, presentation } = setup()
  const presentationNotice = vi.fn()
  editor.subscribe(() => {
    throw new Error('editor listener')
  })
  presentation.subscribe(presentationNotice)
  expect(() =>
    publishDocumentLifetimes(
      editor,
      presentation,
      session(2, 2) as never,
      editor.capture(),
      presentation.capture(),
      true,
      true
    )
  ).toThrow('editor listener')
  expect(presentationNotice).toHaveBeenCalledOnce()
  expect(editor.getWorkspace()?.workspace.identity.sandboxUiSessionEpoch).toBe(2)
})

it('does not establish a presentation lifetime for an unclassifiable authentication state', () => {
  const { editor, presentation } = setup()
  const before = presentation.current()
  const pending = presentation.capture()
  const unclassifiable = { ...session(2, 2), authenticated: undefined }
  publishDocumentLifetimes(
    editor,
    presentation,
    unclassifiable as never,
    editor.capture(),
    presentation.capture(),
    true,
    true
  )
  expect(presentation.current()).toBe(before)
  expect(presentation.publish({ epoch: 2, generation: 2, account: 'member' }, pending)).toBeNull()
  publishDocumentLifetimes(
    editor,
    presentation,
    session(2, 2) as never,
    editor.capture(),
    presentation.capture(),
    true,
    true
  )
  expect(presentation.current()).not.toBe(before)
})

it('returns only the identity accepted by this publication while it is still live', () => {
  const { editor, presentation } = setup()
  const accepted = publishDocumentLifetimes(
    editor,
    presentation,
    session(2, 2) as never,
    editor.capture(),
    presentation.capture(),
    true,
    true
  )
  expect(accepted).toBe(presentation.current())
  expect(accepted).not.toBeNull()
  const rejected = publishDocumentLifetimes(
    editor,
    presentation,
    { ...session(2, 3), me: { id: 'different' } } as never,
    editor.capture(),
    presentation.capture(),
    true,
    true
  )
  expect(rejected).toBeNull()
  expect(presentation.current()).toBe(accepted)
  const remove = editor.subscribe(() => presentation.reset())
  const replaced = publishDocumentLifetimes(
    editor,
    presentation,
    session(3, 4) as never,
    editor.capture(),
    presentation.capture(),
    true,
    true
  )
  remove()
  expect(replaced).toBeNull()
  expect(presentation.current()).toBeNull()
})

it('does not return a publication superseded during notification while identity stays the same', () => {
  const { editor, presentation } = setup()
  const existing = presentation.current()
  const remove = editor.subscribe(() => {
    presentation.publish({ account: '', epoch: 1, generation: 3 }, presentation.capture())
  })
  const result = publishDocumentLifetimes(
    editor,
    presentation,
    session(1, 2) as never,
    editor.capture(),
    presentation.capture(),
    true,
    true
  )
  remove()
  expect(presentation.current()).toBe(existing)
  expect(result).toBeNull()
})

it('rejects an older accepted return when a same-lifetime newer generation is published reentrantly', () => {
  const { editor, presentation } = setup()
  const existing = presentation.current()
  const remove = editor.subscribe(() => {
    presentation.publish({ account: 'member', epoch: 1, generation: 3 }, presentation.capture())
  })
  const result = publishDocumentLifetimes(
    editor,
    presentation,
    session(1, 2) as never,
    editor.capture(),
    presentation.capture(),
    true,
    true
  )
  remove()
  expect(presentation.current()).toBe(existing)
  expect(result).toBeNull()
})
