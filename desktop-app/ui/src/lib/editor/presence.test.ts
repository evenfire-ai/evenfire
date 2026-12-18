import { expect, it, vi } from 'vitest'
import { EditorDocumentOwner } from './documentOwner'

it('reports exact concealed live entries without exposing metadata or invoking access predicates', async () => {
  const owner = new EditorDocumentOwner()
  const publication = (id: string) =>
    ({
      authenticated: true,
      me: { id },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    }) as never
  owner.publish(publication('member'), owner.capture())
  const workspace = owner.getWorkspace()!
  const id = workspace.workspace.identity.workspaceIncarnation
  const expose = vi.fn(() => true)
  const entry = owner.admitReadEntry(
    id,
    workspace.registry.begin()!,
    { drive: 'main', resourceId: 'secret-resource' },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: 'secret',
        version: 1,
        bytes: new TextEncoder().encode('secret'),
        codec: { bom: false, newline: 'lf' },
        resource: { name: 'secret.md' } as never,
      }),
      isCurrent: () => true,
      canRead: () => true,
      canExpose: expose,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (entry.kind !== 'admitted') throw new Error('admission')
  entry.entry.value.reader.start()
  await Promise.resolve()
  await Promise.resolve()
  owner.publish(publication('other'), owner.capture())
  expect(owner.getWorkspace()).toBeNull()
  expose.mockClear()
  expect(owner.classifyEntry(id, entry.entry.id)).toBe('live')
  expect(expose).not.toHaveBeenCalled()
  expect(owner.classifyEntry('foreign', entry.entry.id)).toBe('absent')
  expect(owner.classifyEntry(id, 'foreign')).toBe('absent')
  expect(owner.retireConcealedEntry(id, entry.entry.id, () => true)).toBe(true)
  expect(owner.classifyEntry(id, entry.entry.id)).toBe('absent')
  owner.destroy()
})

it('reports a retired workspace absent after a reentrant replacement, without reviving an old identity', () => {
  const owner = new EditorDocumentOwner()
  const session = (epoch: number) =>
    ({
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: epoch,
      sandboxUiSessionEpoch: epoch,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    }) as never
  owner.publish(session(1), owner.capture())
  const original = owner.getWorkspace()!
  const id = original.workspace.identity.workspaceIncarnation
  const entry = owner.admitReadEntry(
    id,
    original.registry.begin()!,
    { drive: 'main', resourceId: 'old' },
    () => true,
    {
      read: async () => ({ kind: 'no_launch' }),
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (entry.kind !== 'admitted') throw new Error('admission')
  const seen = vi.fn(() => owner.classifyEntry(id, entry.entry.id))
  const unsubscribe = owner.subscribe(seen)
  owner.publish(session(2), owner.capture())
  expect(seen).toHaveReturnedWith('absent')
  expect(owner.classifyEntry(id, entry.entry.id)).toBe('absent')
  unsubscribe()
  owner.destroy()
})
