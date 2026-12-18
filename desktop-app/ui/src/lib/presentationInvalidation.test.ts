import { expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { EditorDocumentOwner } from './editor/documentOwner'
import {
  invalidatePresentationOwners,
  wrapPresentationInvalidation,
} from './presentationInvalidation'
import { PresentationLifetime } from './presentationLifetime'

function setup() {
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
  return { editor, presentation }
}

it('fences both exact current owners before either invalidation subscriber runs', () => {
  const { editor, presentation } = setup()
  const editorNotification = vi.fn(() => expect(presentation.current()).toBeNull())
  const presentationNotification = vi.fn(() => expect(editor.getWorkspace()).toBeNull())
  editor.subscribe(editorNotification)
  presentation.subscribe(presentationNotification)
  invalidatePresentationOwners(editor, presentation, { sessionGeneration: 2 })
  expect(editorNotification).toHaveBeenCalledOnce()
  expect(presentationNotification).toHaveBeenCalledOnce()
  expect(editor.getWorkspace()).toBeNull()
  expect(presentation.current()).toBeNull()
})

it('ignores an event no newer than either current owner birth', () => {
  const { editor, presentation } = setup()
  const oldEditor = editor.getWorkspace()
  const oldPresentation = presentation.current()
  const notify = vi.fn()
  editor.subscribe(notify)
  presentation.subscribe(notify)
  invalidatePresentationOwners(editor, presentation, { sessionGeneration: 1 })
  expect(editor.getWorkspace()).toEqual(oldEditor)
  expect(presentation.current()).toBe(oldPresentation)
  expect(notify).not.toHaveBeenCalled()
})

it('qualifies each owner separately when the presentation owner is newer', () => {
  const { editor, presentation } = setup()
  const newer = presentation.publish(
    { epoch: 2, generation: 3, account: 'member' },
    presentation.capture()
  )
  const editorNotification = vi.fn()
  const presentationNotification = vi.fn()
  editor.subscribe(editorNotification)
  presentation.subscribe(presentationNotification)
  invalidatePresentationOwners(editor, presentation, { sessionGeneration: 2 })
  expect(editor.getWorkspace()).toBeNull()
  expect(presentation.current()).toBe(newer)
  expect(editorNotification).toHaveBeenCalledOnce()
  expect(presentationNotification).not.toHaveBeenCalled()
})

it('qualifies each owner separately when the editor owner is newer', () => {
  const { editor, presentation } = setup()
  editor.publish(
    {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 3,
      sandboxUiSessionEpoch: 2,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    editor.capture()
  )
  const newer = editor.getWorkspace()
  const editorNotification = vi.fn()
  const presentationNotification = vi.fn()
  editor.subscribe(editorNotification)
  presentation.subscribe(presentationNotification)
  invalidatePresentationOwners(editor, presentation, { sessionGeneration: 2 })
  expect(editor.getWorkspace()).toEqual(newer)
  expect(presentation.current()).toBeNull()
  expect(editorNotification).not.toHaveBeenCalled()
  expect(presentationNotification).toHaveBeenCalledOnce()
})

it('does not retire a successor published reentrantly during old-owner notification', () => {
  const { editor, presentation } = setup()
  let replace = true
  const presentationNotification = vi.fn()
  editor.subscribe(() => {
    if (!replace) return
    replace = false
    editor.publish(
      {
        authenticated: true,
        me: { id: 'member' },
        sessionGeneration: 3,
        sandboxUiSessionEpoch: 2,
        editorService: {
          environmentKey: 'dev',
          restRouteBase: 'https://service.example.test',
          configuredRpcOrigin: null,
        },
      } as never,
      editor.capture()
    )
    presentation.publish({ epoch: 2, generation: 3, account: 'member' }, presentation.capture())
  })
  presentation.subscribe(presentationNotification)
  invalidatePresentationOwners(editor, presentation, { sessionGeneration: 2 })
  expect(editor.getWorkspace()?.workspace.identity.sandboxUiSessionEpoch).toBe(2)
  expect(presentation.current()).not.toBeNull()
  expect(presentationNotification).toHaveBeenCalledOnce()
})

it('notifies both fenced owners before surfacing a listener failure', () => {
  const { editor, presentation } = setup()
  const failure = new Error('fixture editor listener failure')
  const presentationNotification = vi.fn(() => expect(editor.getWorkspace()).toBeNull())
  editor.subscribe(() => {
    throw failure
  })
  presentation.subscribe(presentationNotification)
  expect(() =>
    invalidatePresentationOwners(editor, presentation, { sessionGeneration: 2 })
  ).toThrow(failure)
  expect(presentationNotification).toHaveBeenCalledOnce()
  expect(editor.getWorkspace()).toBeNull()
  expect(presentation.current()).toBeNull()
})

it('preserves later IPC listeners even if notification and deferred error reporting fail', () => {
  const { editor, presentation } = setup()
  const failure = new Error('fixture subscriber failure')
  const reportingFailure = new Error('fixture reporter failure')
  editor.subscribe(() => {
    throw failure
  })
  const legacy = vi.fn((event: { sessionGeneration: number }) =>
    editor.invalidate(event.sessionGeneration)
  )
  const later = vi.fn()
  const queue: VoidFunction[] = []
  vi.stubGlobal('queueMicrotask', (callback: VoidFunction) => {
    queue.push(callback)
  })
  vi.stubGlobal('reportError', () => {
    throw reportingFailure
  })
  try {
    const emitter = new EventEmitter()
    emitter.on('invalidation', wrapPresentationInvalidation(editor, presentation, legacy))
    emitter.on('invalidation', later)
    const event = { sessionGeneration: 2 }
    expect(emitter.emit('invalidation', event)).toBe(true)
    expect(legacy).toHaveBeenCalledExactlyOnceWith(event)
    expect(later).toHaveBeenCalledExactlyOnceWith(event)
    expect(editor.getWorkspace()).toBeNull()
    expect(presentation.current()).toBeNull()
    expect(queue).toHaveLength(1)
    let reported: unknown
    try {
      queue[0]!()
    } catch (error) {
      reported = error
    }
    expect(reported).toBeInstanceOf(AggregateError)
    expect((reported as AggregateError).errors).toEqual([failure, reportingFailure])
  } finally {
    vi.unstubAllGlobals()
  }
})

it('does not let the existing old-event callback retire a reentrant successor', () => {
  const { editor, presentation } = setup()
  let replace = true
  editor.subscribe(() => {
    if (!replace) return
    replace = false
    editor.publish(
      {
        authenticated: true,
        me: { id: 'member' },
        sessionGeneration: 3,
        sandboxUiSessionEpoch: 2,
        editorService: {
          environmentKey: 'dev',
          restRouteBase: 'https://service.example.test',
          configuredRpcOrigin: null,
        },
      } as never,
      editor.capture()
    )
    presentation.publish({ epoch: 2, generation: 3, account: 'member' }, presentation.capture())
  })
  const legacy = vi.fn((event: { sessionGeneration: number }) =>
    editor.invalidate(event.sessionGeneration)
  )
  wrapPresentationInvalidation(editor, presentation, legacy)({ sessionGeneration: 2 })
  expect(legacy).toHaveBeenCalledOnce()
  expect(editor.getWorkspace()?.workspace.identity.sandboxUiSessionEpoch).toBe(2)
  expect(presentation.current()).not.toBeNull()
})

it('fences and disposes the old reader before a late pending result can publish', async () => {
  const { editor, presentation } = setup()
  const workspace = editor.getWorkspace()!
  let release!: (value: import('../../../src/gfs/editorOutcome').EditorReadResult) => void
  const pending = new Promise<import('../../../src/gfs/editorOutcome').EditorReadResult>(
    resolve => {
      release = resolve
    }
  )
  const entry = editor.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    { drive: 'main', resourceId: 'resource' },
    () => true,
    {
      read: () => pending,
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (entry.kind !== 'admitted') throw new Error('expected admitted entry')
  expect(entry.entry.value.reader.start()).toBe('started')
  const observer = vi.fn(() =>
    expect(entry.entry.value.reader.view()).toEqual({ kind: 'concealed' })
  )
  presentation.subscribe(observer)
  invalidatePresentationOwners(editor, presentation, { sessionGeneration: 2 })
  expect(observer).toHaveBeenCalledOnce()
  release({
    kind: 'content',
    text: 'obsolete',
    version: 1,
    bytes: new TextEncoder().encode('obsolete'),
    codec: { bom: false, newline: 'lf' },
    resource: { resourceId: 'resource', drive: 'main', name: 'note.md' } as never,
  })
  await Promise.resolve()
  await Promise.resolve()
  expect(entry.entry.value.reader.view()).toEqual({ kind: 'concealed' })
})

it('disposes an old active Save and fences its late result at lifetime invalidation', async () => {
  const { editor, presentation } = setup()
  const workspace = editor.getWorkspace()!
  const value = {
    kind: 'content' as const,
    text: 'base',
    version: 1,
    bytes: new TextEncoder().encode('base'),
    codec: { bom: false, newline: 'lf' as const },
    resource: { resourceId: 'resource', drive: 'main', name: 'note.md' } as never,
  }
  let release!: (value: import('../../../src/gfs/editorOutcome').EditorSaveResult) => void
  const pending = new Promise<import('../../../src/gfs/editorOutcome').EditorSaveResult>(
    resolve => {
      release = resolve
    }
  )
  const admitted = editor.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    { drive: 'main', resourceId: 'resource' },
    () => true,
    {
      read: async () => value,
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (admitted.kind !== 'admitted') throw new Error('expected admitted entry')
  const reader = admitted.entry.value.reader
  expect(reader.start()).toBe('started')
  await Promise.resolve()
  await Promise.resolve()
  expect(
    reader
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'dirty')
  ).toBe(true)
  expect(
    reader.startSave({
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => 0,
      budgetMs: 300_000,
      send: () => pending,
    })
  ).toBe('started')
  expect(reader.saveResult()).toBe('saving')
  invalidatePresentationOwners(editor, presentation, { sessionGeneration: 2 })
  expect(reader.view()).toEqual({ kind: 'concealed' })
  expect((reader as unknown as { activeSave: unknown }).activeSave).toBeNull()
  release({ kind: 'saved', version: 2 })
  await Promise.resolve()
  await Promise.resolve()
  expect(reader.view()).toEqual({ kind: 'concealed' })
  expect(editor.getWorkspace()).toBeNull()
})
