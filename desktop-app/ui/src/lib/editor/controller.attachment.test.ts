import { expect, it, vi } from 'vitest'
import type { EditorReadInput } from '../../../../src/gfs/editorAuthority'
import { EditorCandidateController } from './controller'
import { EditorDocumentOwner } from './documentOwner'

const producerModule = new URL('../../../../../gfs-controller/src/api/read.ts', import.meta.url)
  .href
const { toView } = await import(/* @vite-ignore */ producerModule)
const resource = toView({
  resourceId: 'a'.repeat(32),
  drive: 'main',
  parentResourceId: 'b'.repeat(32),
  name: 'report.md',
  kind: 'file',
  pathCache: '/docs/report.md',
  version: 2,
  bytes: 4,
  blobKey: null,
  contentSha256: null,
  deletedAt: null,
  updatedAt: '2026-01-01T00:00:00.000Z',
}) as import('../../../../src/gfs/uriHandler').ResolvedGfsResource

it('does not start an admitted content read without a committed editor tab attachment', async () => {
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
  const bridge = {
    editorResolve: vi.fn(async () => ({ kind: 'resolved' as const, resource })),
    editorRead: vi.fn(async (_input: EditorReadInput) => ({ kind: 'no_launch' as const })),
  }
  try {
    await new EditorCandidateController(owner, bridge).edit({
      uri: resource.gfsUri,
      isIntentCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
    })
    expect(bridge.editorResolve).toHaveBeenCalledTimes(1)
    // No navigation controller or tab attachment is present in this harness.
    expect(bridge.editorRead).not.toHaveBeenCalled()
  } finally {
    owner.destroy()
  }
})

it('keeps a second provisional alias live when the first claim is released', async () => {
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
  const bridge = {
    editorResolve: vi.fn(async () => ({ kind: 'resolved' as const, resource })),
    editorRead: vi.fn(async (_input: EditorReadInput) => ({ kind: 'no_launch' as const })),
  }
  const controller = new EditorCandidateController(owner, bridge)
  const request = {
    uri: resource.gfsUri,
    isIntentCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
  }
  const first = await controller.edit(request)
  const second = await controller.edit(request)
  if (first.kind !== 'admitted' || second.kind !== 'admitted') throw new Error('admission')
  expect(second.entry).toBe(first.entry)
  expect(bridge.editorRead).not.toHaveBeenCalled()
  owner.releaseAttachmentClaim(first.claim)
  expect(owner.getWorkspace()?.registry.isLive(second.entry)).toBe(true)
  expect(owner.commitAttachment(second.claim, () => true)).toBe(true)
  expect(bridge.editorRead).toHaveBeenCalledTimes(1)
  owner.destroy()
})

it('fences a provisional commit if its tab predicate triggers expiry', async () => {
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
  const bridge = {
    editorResolve: vi.fn(async () => ({ kind: 'resolved' as const, resource })),
    editorRead: vi.fn(async (_input: EditorReadInput) => ({ kind: 'no_launch' as const })),
  }
  const result = await new EditorCandidateController(owner, bridge).edit({
    uri: resource.gfsUri,
    isIntentCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
  })
  if (result.kind !== 'admitted') throw new Error('admission')
  expect(
    owner.commitAttachment(result.claim, () => {
      owner.purgeReadEntries(result.entry.workspaceId)
      return true
    })
  ).toBe(false)
  expect(bridge.editorRead).not.toHaveBeenCalled()
  owner.releaseAttachmentClaim(result.claim)
  expect(owner.getWorkspace()?.registry.isLive(result.entry)).toBe(false)
  owner.destroy()
})

it.each(['clean', 'concealed'] as const)(
  'releases only the retired entry attachment associations after %s retirement',
  async mode => {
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
    const bridge = {
      editorResolve: vi.fn(async () => ({ kind: 'resolved' as const, resource })),
      editorRead: vi.fn(async (_input: EditorReadInput) => ({ kind: 'no_launch' as const })),
    }
    const controller = new EditorCandidateController(owner, bridge)
    const request = {
      uri: resource.gfsUri,
      isIntentCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
    }
    const first = await controller.edit(request)
    const alias = await controller.edit(request)
    if (first.kind !== 'admitted' || alias.kind !== 'admitted') throw new Error('admission')
    expect(owner.commitAttachment(first.claim, () => true)).toBe(true)
    const current = owner.getWorkspace()!
    const other = owner.admitProvisionalReadEntry(
      current.workspace.identity.workspaceIncarnation,
      current.registry.begin()!,
      { drive: 'main', resourceId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' },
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
    if (other.kind !== 'admitted' || !other.claim) throw new Error('other admission')
    const internals = owner as unknown as {
      attachmentClaims: Map<unknown, unknown>
      provisionalEntries: Map<unknown, unknown>
    }
    expect(internals.attachmentClaims.size).toBe(3)
    expect(internals.provisionalEntries.size).toBe(2)
    if (mode === 'clean') {
      expect(owner.retireReadEntry(first.entry.workspaceId, first.entry)).toBe(true)
    } else {
      first.entry.value.reader.conceal()
      expect(owner.retireConcealedEntry(first.entry.workspaceId, first.entry.id, () => true)).toBe(
        true
      )
    }
    expect(internals.attachmentClaims.has(first.claim)).toBe(false)
    expect(internals.attachmentClaims.has(alias.claim)).toBe(false)
    expect(internals.provisionalEntries.has(first.entry)).toBe(false)
    expect(internals.attachmentClaims.has(other.claim)).toBe(true)
    expect(internals.provisionalEntries.has(other.entry)).toBe(true)
    expect(owner.commitAttachment(first.claim, () => true)).toBe(false)
    expect(owner.getWorkspace()?.registry.isLive(other.entry)).toBe(true)
    owner.destroy()
  }
)

it('checks exact uncommitted claim ownership without mutating it, including expiry with a surviving attached alias', async () => {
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
  const bridge = {
    editorResolve: vi.fn(async () => ({ kind: 'resolved' as const, resource })),
    editorRead: vi.fn(async (_input: EditorReadInput) => ({ kind: 'no_launch' as const })),
  }
  const request = {
    uri: resource.gfsUri,
    isIntentCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
  }
  const controller = new EditorCandidateController(owner, bridge)
  const first = await controller.edit(request)
  const alias = await controller.edit(request)
  if (first.kind !== 'admitted' || alias.kind !== 'admitted') throw new Error('admission')
  expect(owner.isAttachmentClaimCurrent(first.claim, first.entry)).toBe(true)
  expect(owner.isAttachmentClaimCurrent(first.claim, { ...first.entry })).toBe(false)
  expect(owner.isAttachmentClaimCurrent({ id: Symbol('foreign') }, first.entry)).toBe(false)
  expect(owner.isAttachmentClaimCurrent(first.claim, first.entry)).toBe(true)
  expect(bridge.editorRead).not.toHaveBeenCalled()
  expect(owner.commitAttachment(alias.claim, () => true)).toBe(true)
  expect(owner.isAttachmentClaimCurrent(alias.claim, alias.entry)).toBe(false)
  expect(owner.isAttachmentClaimCurrent(first.claim, first.entry)).toBe(true)
  expect(owner.purgeReadEntries(first.entry.workspaceId)).toBe(true)
  expect(owner.getWorkspace()?.registry.isLive(first.entry)).toBe(true)
  expect(owner.isAttachmentClaimCurrent(first.claim, first.entry)).toBe(false)
  expect(owner.isAttachmentClaimCurrent(alias.claim, alias.entry)).toBe(false)
  owner.destroy()
})

it('rejects the outer attachment if the same claim commits reentrantly', async () => {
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
  const bridge = {
    editorResolve: vi.fn(async () => ({ kind: 'resolved' as const, resource })),
    editorRead: vi.fn(async (_input: EditorReadInput) => ({ kind: 'no_launch' as const })),
  }
  const result = await new EditorCandidateController(owner, bridge).edit({
    uri: resource.gfsUri,
    isIntentCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
  })
  if (result.kind !== 'admitted') throw new Error('admission')
  expect(
    owner.commitAttachment(result.claim, () => {
      expect(owner.commitAttachment(result.claim, () => true)).toBe(true)
      return true
    })
  ).toBe(false)
  expect(bridge.editorRead).toHaveBeenCalledTimes(1)
  owner.destroy()
})

it('recognizes an exact committed attachment across purge and alias no-op until actual retirement', async () => {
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
  const bridge = {
    editorResolve: vi.fn(async () => ({ kind: 'resolved' as const, resource })),
    editorRead: vi.fn(async (_input: EditorReadInput) => ({ kind: 'no_launch' as const })),
  }
  const request = {
    uri: resource.gfsUri,
    isIntentCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
  }
  const controller = new EditorCandidateController(owner, bridge)
  const original = await controller.edit(request)
  const alias = await controller.edit(request)
  if (original.kind !== 'admitted' || alias.kind !== 'admitted') throw new Error('admission')
  expect(owner.hasCommittedAttachment(original.entry)).toBe(false)
  expect(owner.commitAttachment(alias.claim, () => true)).toBe(true)
  expect(owner.hasCommittedAttachment(original.entry)).toBe(true)
  expect(owner.hasCommittedAttachment({ ...original.entry })).toBe(false)
  expect(owner.purgeReadEntries(original.entry.workspaceId)).toBe(true)
  expect(owner.isAttachmentClaimCurrent(original.claim, original.entry)).toBe(false)
  expect(owner.hasCommittedAttachment(original.entry)).toBe(true)
  expect(
    owner.retireConcealedEntry(original.entry.workspaceId, original.entry.id, () => true)
  ).toBe(true)
  expect(owner.hasCommittedAttachment(original.entry)).toBe(false)
  owner.destroy()
})

it('does not infer committed tab attachment from a generic existing entry', async () => {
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
  const current = owner.getWorkspace()!
  const generic = owner.admitReadEntry(
    current.workspace.identity.workspaceIncarnation,
    current.registry.begin()!,
    { drive: 'main', resourceId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' },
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
  if (generic.kind !== 'admitted') throw new Error('generic admission')
  const bridge = {
    editorResolve: vi.fn(async () => ({ kind: 'resolved' as const, resource })),
    editorRead: vi.fn(async (_input: EditorReadInput) => ({ kind: 'no_launch' as const })),
  }
  const alias = await new EditorCandidateController(owner, bridge).edit({
    uri: resource.gfsUri,
    isIntentCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
  })
  if (alias.kind !== 'admitted') throw new Error('alias admission')
  expect(alias.entry).toBe(generic.entry)
  expect(owner.hasCommittedAttachment(alias.entry)).toBe(false)
  owner.releaseAttachmentClaim(alias.claim)
  expect(current.registry.isLive(generic.entry)).toBe(true)
  owner.destroy()
})
