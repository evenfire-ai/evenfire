import { expect, it, vi } from 'vitest'
import { EditorDocumentOwner } from './documentOwner'

async function createLiveEntry(onChange: () => void) {
  const owner = new EditorDocumentOwner()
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
      onChange,
    }
  )
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  const reader = admitted.entry.value.reader
  reader.start()
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  return { owner, reader }
}

it('publishes live entry changes to the existing document subscription and fences retired callbacks', async () => {
  const owner = new EditorDocumentOwner()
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
  const id = workspace.workspace.identity.workspaceIncarnation
  const existingNotification = vi.fn()
  const admitted = owner.admitReadEntry(
    id,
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
      onChange: existingNotification,
    }
  )
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  try {
    const reader = admitted.entry.value.reader
    reader.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    const listener = vi.fn()
    const unsubscribe = owner.subscribe(listener)
    const revision = owner.getSnapshot()
    const input = reader.attachInput(
      () => true,
      () => 0
    )!
    expect(input.accept(0, 'dirty')).toBe(true)
    expect(owner.getSnapshot()).toBeGreaterThan(revision)
    expect(listener).toHaveBeenCalledOnce()
    expect(existingNotification).toHaveBeenCalled()
    expect(reader.view()).toMatchObject({ kind: 'visible', text: 'dirty' })
    unsubscribe()
    owner.retire()
    const after = owner.getSnapshot()
    expect(input.accept(1, 'obsolete')).toBe(false)
    expect(owner.getSnapshot()).toBe(after)
  } finally {
    owner.destroy()
  }
})

it('does not invoke the old reader callback after a document listener retires its owner', async () => {
  const callback = vi.fn()
  const { owner, reader } = await createLiveEntry(callback)
  try {
    const input = reader.attachInput(
      () => true,
      () => 0
    )!
    callback.mockClear()
    const unsubscribe = owner.subscribe(() => {
      unsubscribe()
      owner.retire()
    })
    expect(input.accept(0, 'dirty')).toBe(true)
    expect(callback).not.toHaveBeenCalled()
    expect(owner.getWorkspace()).toBeNull()
  } finally {
    owner.destroy()
  }
})

it('defers reader callbacks in a cross-owner batch and discards them if the entry retires first', async () => {
  const callback = vi.fn()
  const { owner, reader } = await createLiveEntry(callback)
  try {
    const input = reader.attachInput(
      () => true,
      () => 0
    )!
    callback.mockClear()
    const end = owner.beginNotificationBatch()
    expect(input.accept(0, 'dirty')).toBe(true)
    expect(callback).not.toHaveBeenCalled()
    const notify = end()
    owner.retire()
    notify()
    expect(callback).not.toHaveBeenCalled()
  } finally {
    owner.destroy()
  }
})

it('delivers a still-current batch once after release', async () => {
  const callback = vi.fn()
  const { owner, reader } = await createLiveEntry(callback)
  try {
    const input = reader.attachInput(
      () => true,
      () => 0
    )!
    callback.mockClear()
    const listener = vi.fn()
    const unsubscribe = owner.subscribe(listener)
    const end = owner.beginNotificationBatch()
    expect(input.accept(0, 'dirty')).toBe(true)
    expect(callback).not.toHaveBeenCalled()
    expect(listener).not.toHaveBeenCalled()
    end()()
    expect(callback).toHaveBeenCalledOnce()
    expect(listener).toHaveBeenCalledOnce()
    unsubscribe()
  } finally {
    owner.destroy()
  }
})

it('delivers a current reader callback even if another document listener throws', async () => {
  const callback = vi.fn()
  const { owner, reader } = await createLiveEntry(callback)
  try {
    const input = reader.attachInput(
      () => true,
      () => 0
    )!
    callback.mockClear()
    const failure = new Error('controlled subscriber failure')
    const unsubscribe = owner.subscribe(() => {
      throw failure
    })
    expect(() => input.accept(0, 'dirty')).toThrow(failure)
    expect(callback).toHaveBeenCalledOnce()
    expect(reader.view()).toMatchObject({ kind: 'visible', text: 'dirty' })
    unsubscribe()
  } finally {
    owner.destroy()
  }
})
