import { expect, it, vi } from 'vitest'
import { EditorDocumentOwner } from './documentOwner'

const producerModule = new URL('../../../../../gfs-controller/src/api/read.ts', import.meta.url)
  .href
const { toView } = await import(/* @vite-ignore */ producerModule)
const resource = (id: string, name: string) =>
  toView({
    resourceId: id.repeat(32),
    drive: 'main',
    parentResourceId: null,
    name,
    kind: 'file',
    pathCache: `/${name}`,
    version: 1,
    bytes: 6,
    blobKey: null,
    contentSha256: null,
    deletedAt: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  }) as import('../../../../src/gfs/uriHandler').ResolvedGfsResource
const flush = async () => {
  await Promise.resolve()
  await Promise.resolve()
}
const setup = () => {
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
  return owner
}
const admit = (owner: EditorDocumentOwner, id: string, name: string, canExpose = () => true) => {
  const workspace = owner.getWorkspace()!
  const source = resource(id, name)
  const entry = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    { drive: 'main', resourceId: source.resourceId },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        resource: source,
        version: 1,
        bytes: new TextEncoder().encode(`text-${id}`),
        text: `text-${id}`,
        codec: { bom: false, newline: 'lf' },
      }),
      isCurrent: () => true,
      canRead: () => true,
      canExpose,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (entry.kind !== 'admitted') throw new Error('admission')
  return entry.entry
}

it('projects only the exact entry with a current authorized coherent proof', async () => {
  const owner = setup()
  let bAccess = false
  const a = admit(owner, 'a', 'a.md')
  const b = admit(owner, 'b', 'private.txt', () => bAccess)
  a.value.reader.start()
  b.value.reader.start()
  await flush()
  expect(owner.projectEntry(a.workspaceId, a.id)).toMatchObject({
    kind: 'visible',
    name: 'a.md',
    text: 'text-a',
  })
  expect(owner.projectEntry(b.workspaceId, b.id)).toEqual({ kind: 'unavailable' })
  expect(owner.projectEntry('wrong', a.id)).toEqual({ kind: 'unavailable' })
  bAccess = true
  expect(owner.projectEntry(b.workspaceId, b.id)).toEqual({ kind: 'unavailable' })
  expect(owner.requestConcealedProof(b.workspaceId, b.id)).toBe('started')
  await flush()
  expect(owner.projectEntry(b.workspaceId, b.id)).toMatchObject({
    kind: 'visible',
    name: 'private.txt',
    text: 'text-b',
  })
  owner.destroy()
})

it.each(['loss', 'retirement'] as const)(
  'withholds projection after reentrant %s during access check',
  async action => {
    const owner = setup()
    let trigger = false
    let entry: ReturnType<typeof admit>
    entry = admit(owner, 'a', 'secret.md', () => {
      if (trigger) {
        trigger = false
        if (action === 'loss') owner.purgeReadEntries(entry.workspaceId)
        else owner.retireReadEntry(entry.workspaceId, entry)
      }
      return true
    })
    entry.value.reader.start()
    await flush()
    expect(owner.projectEntry(entry.workspaceId, entry.id)).toMatchObject({
      kind: 'visible',
      name: 'secret.md',
    })
    trigger = true
    expect(owner.projectEntry(entry.workspaceId, entry.id)).toEqual({ kind: 'unavailable' })
    owner.destroy()
  }
)

it('latches observed access loss, fences a late read, and requires fresh proof without affecting a sibling', async () => {
  const owner = setup()
  let access = true
  let resolveLate!: (
    value: Awaited<ReturnType<import('./entry').EditorEntryReadDependencies['read']>>
  ) => void
  const workspace = owner.getWorkspace()!
  const source = resource('a', 'secret.md')
  let calls = 0
  const onChange = vi.fn()
  const a = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    { drive: 'main', resourceId: source.resourceId },
    () => true,
    {
      read: () =>
        ++calls === 1
          ? Promise.resolve({
              kind: 'content',
              resource: source,
              version: 1,
              bytes: new TextEncoder().encode('text-a'),
              text: 'text-a',
              codec: { bom: false, newline: 'lf' },
            })
          : calls === 2
            ? new Promise(resolve => {
                resolveLate = resolve
              })
            : Promise.resolve({
                kind: 'content',
                resource: source,
                version: 2,
                bytes: new TextEncoder().encode('fresh'),
                text: 'fresh',
                codec: { bom: false, newline: 'lf' },
              }),
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => access,
      accepts: () => true,
      onSessionExpired: () => {},
      onChange,
    }
  )
  if (a.kind !== 'admitted') throw new Error('admission')
  const b = admit(owner, 'b', 'other.md')
  a.entry.value.reader.start()
  b.value.reader.start()
  await flush()
  expect(owner.projectEntry(a.entry.workspaceId, a.entry.id)).toMatchObject({
    kind: 'visible',
    name: 'secret.md',
    text: 'text-a',
  })
  expect(a.entry.value.reader.start()).toBe('started')
  onChange.mockClear()
  access = false
  expect(owner.projectEntry(a.entry.workspaceId, a.entry.id)).toEqual({ kind: 'unavailable' })
  expect(onChange).not.toHaveBeenCalled()
  access = true
  expect(owner.projectEntry(a.entry.workspaceId, a.entry.id)).toEqual({ kind: 'unavailable' })
  resolveLate({
    kind: 'content',
    resource: source,
    version: 2,
    bytes: new TextEncoder().encode('late'),
    text: 'late',
    codec: { bom: false, newline: 'lf' },
  })
  await flush()
  expect(owner.projectEntry(a.entry.workspaceId, a.entry.id)).toEqual({ kind: 'unavailable' })
  expect(owner.projectEntry(b.workspaceId, b.id)).toMatchObject({
    kind: 'visible',
    name: 'other.md',
    text: 'text-b',
  })
  expect(owner.requestConcealedProof(a.entry.workspaceId, a.entry.id)).toBe('started')
  await flush()
  expect(owner.projectEntry(a.entry.workspaceId, a.entry.id)).toMatchObject({
    kind: 'visible',
    name: 'secret.md',
    verifiedFloor: 2,
  })
  owner.destroy()
})
