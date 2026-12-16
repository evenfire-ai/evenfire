// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { EditorCandidateController } from '../../../lib/editor/controller'
import { EditorDocumentOwner } from '../../../lib/editor/documentOwner'
import { attachEditorTab } from '../../../lib/editor/navigationAttachment'
import { useNavigationController } from '../useNavigationController'

const producerModule = pathToFileURL(
  resolve(process.cwd(), '../gfs-controller/src/api/read.ts')
).href
const { toView } = await import(/* @vite-ignore */ producerModule)
const resource = toView({
  resourceId: 'a'.repeat(32),
  drive: 'main',
  parentResourceId: null,
  name: 'note.md',
  kind: 'file',
  pathCache: '/note.md',
  version: 1,
  bytes: 4,
  blobKey: null,
  contentSha256: null,
  deletedAt: null,
  updatedAt: '2026-01-01T00:00:00.000Z',
}) as import('../../../../../src/gfs/uriHandler').ResolvedGfsResource
const owners: EditorDocumentOwner[] = []
afterEach(() => {
  owners.forEach(owner => owner.destroy())
  owners.length = 0
  vi.restoreAllMocks()
})
function setup() {
  const owner = new EditorDocumentOwner()
  owners.push(owner)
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
    editorRead: vi.fn(() => new Promise<never>(() => {})),
  }
  return { owner, bridge, controller: new EditorCandidateController(owner, bridge) }
}
const request = {
  uri: resource.gfsUri,
  isIntentCurrent: () => true,
  canRead: () => true,
  canExpose: () => true,
}

it('commits the exact editor tab before the first content read', async () => {
  const { owner, bridge, controller } = setup()
  const { result } = renderHook(() => useNavigationController())
  const admitted = await controller.edit(request)
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  expect(bridge.editorRead).not.toHaveBeenCalled()
  bridge.editorRead.mockImplementation(() => {
    const state = result.current.getWorkspaceTabsSnapshot()
    const tab = state.tabs.find(item => item.id === state.activeTabId)
    expect(tab?.editor?.entryIncarnation).toBe(admitted.entry.id)
    return new Promise<never>(() => {})
  })
  const intent = result.current.beginUserNavigationIntent()
  let attached: ReturnType<typeof attachEditorTab> | undefined
  act(() => {
    attached = attachEditorTab(result.current, owner, admitted, intent)
  })
  expect(attached?.kind).toBe('attached')
  expect(bridge.editorRead).toHaveBeenCalledTimes(1)
  const active = result.current
    .getWorkspaceTabsSnapshot()
    .tabs.find(tab => tab.id === result.current.getWorkspaceTabsSnapshot().activeTabId)
  expect(active).toMatchObject({
    kind: 'editor',
    title: 'Editor',
    editor: {
      workspaceIncarnation: admitted.entry.workspaceId,
      entryIncarnation: admitted.entry.id,
    },
  })
})

it('does not insert or read after the claim is invalidated while the entry survives', async () => {
  const { owner, bridge, controller } = setup()
  const { result } = renderHook(() => useNavigationController())
  const first = await controller.edit(request)
  const alias = await controller.edit(request)
  if (first.kind !== 'admitted' || alias.kind !== 'admitted') throw new Error('expected admission')
  owner.releaseAttachmentClaim(first.claim)
  expect(owner.getWorkspace()?.registry.isLive(alias.entry)).toBe(true)
  const intent = result.current.beginUserNavigationIntent()
  act(() => {
    expect(attachEditorTab(result.current, owner, first, intent).kind).toBe('obsolete')
  })
  expect(result.current.getWorkspaceTabsSnapshot().tabs.some(tab => tab.kind === 'editor')).toBe(
    false
  )
  expect(bridge.editorRead).not.toHaveBeenCalled()
  owner.releaseAttachmentClaim(alias.claim)
})

it('does not leave a provisional tab if the claim is invalidated just after insertion', async () => {
  const { owner, bridge, controller } = setup()
  const { result } = renderHook(() => useNavigationController())
  const admitted = await controller.edit(request)
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  const actual = owner.isAttachmentClaimCurrent.bind(owner)
  let calls = 0
  vi.spyOn(owner, 'isAttachmentClaimCurrent').mockImplementation((claim, entry) => {
    if (++calls === 2) owner.purgeReadEntries(entry.workspaceId)
    return actual(claim, entry)
  })
  const intent = result.current.beginUserNavigationIntent()
  act(() => {
    expect(attachEditorTab(result.current, owner, admitted, intent).kind).toBe('obsolete')
  })
  expect(result.current.getWorkspaceTabsSnapshot().tabs.some(tab => tab.kind === 'editor')).toBe(
    false
  )
  expect(bridge.editorRead).not.toHaveBeenCalled()
})

it('preserves a reentrant alias attachment when the outer tab transaction is superseded', async () => {
  const { owner, bridge, controller } = setup()
  const { result } = renderHook(() => useNavigationController())
  const first = await controller.edit(request)
  const alias = await controller.edit(request)
  if (first.kind !== 'admitted' || alias.kind !== 'admitted') throw new Error('expected admission')
  const actual = owner.isAttachmentClaimCurrent.bind(owner)
  let nested = false
  const intent = result.current.beginUserNavigationIntent()
  vi.spyOn(owner, 'isAttachmentClaimCurrent').mockImplementation((claim, entry) => {
    if (!nested) {
      nested = true
      expect(attachEditorTab(result.current, owner, alias, intent).kind).toBe('attached')
    }
    return actual(claim, entry)
  })
  act(() => {
    expect(attachEditorTab(result.current, owner, first, intent).kind).toBe('obsolete')
  })
  const editors = result.current
    .getWorkspaceTabsSnapshot()
    .tabs.filter(tab => tab.kind === 'editor')
  expect(editors).toHaveLength(1)
  expect(editors[0]?.editor?.entryIncarnation).toBe(alias.entry.id)
  expect(owner.getWorkspace()?.registry.isLive(alias.entry)).toBe(true)
  expect(bridge.editorRead).toHaveBeenCalledTimes(1)
})

it('rejects superseded intent before inserting or reading', async () => {
  const { owner, bridge, controller } = setup()
  const { result } = renderHook(() => useNavigationController())
  const admitted = await controller.edit(request)
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  const oldIntent = result.current.beginUserNavigationIntent()
  result.current.beginUserNavigationIntent()
  act(() => {
    expect(attachEditorTab(result.current, owner, admitted, oldIntent).kind).toBe('obsolete')
  })
  expect(result.current.getWorkspaceTabsSnapshot().tabs.some(tab => tab.kind === 'editor')).toBe(
    false
  )
  expect(bridge.editorRead).not.toHaveBeenCalled()
})

it('preserves a reentrant alias attached to the same tab after outer insertion', async () => {
  const { owner, bridge, controller } = setup()
  const { result } = renderHook(() => useNavigationController())
  const first = await controller.edit(request)
  const alias = await controller.edit(request)
  if (first.kind !== 'admitted' || alias.kind !== 'admitted') throw new Error('expected admission')
  const actual = owner.isAttachmentClaimCurrent.bind(owner)
  let calls = 0
  const intent = result.current.beginUserNavigationIntent()
  vi.spyOn(owner, 'isAttachmentClaimCurrent').mockImplementation((claim, entry) => {
    if (++calls === 2) {
      expect(attachEditorTab(result.current, owner, alias, intent).kind).toBe('attached')
      owner.releaseAttachmentClaim(first.claim)
    }
    return actual(claim, entry)
  })
  act(() => {
    expect(attachEditorTab(result.current, owner, first, intent).kind).toBe('obsolete')
  })
  const editors = result.current
    .getWorkspaceTabsSnapshot()
    .tabs.filter(tab => tab.kind === 'editor')
  expect(editors).toHaveLength(1)
  expect(editors[0]?.editor?.entryIncarnation).toBe(alias.entry.id)
  expect(owner.getWorkspace()?.registry.isLive(alias.entry)).toBe(true)
  expect(bridge.editorRead).toHaveBeenCalledTimes(1)
})

it('removes only the unowned provisional tab when another tab becomes active', async () => {
  const { owner, bridge, controller } = setup()
  const { result } = renderHook(() => useNavigationController())
  const admitted = await controller.edit(request)
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  const actual = owner.isAttachmentClaimCurrent.bind(owner)
  let calls = 0
  const intent = result.current.beginUserNavigationIntent()
  vi.spyOn(owner, 'isAttachmentClaimCurrent').mockImplementation((claim, entry) => {
    if (++calls === 2) {
      result.current.selectWorkspaceTabById('chat-tab-1')
      owner.purgeReadEntries(entry.workspaceId)
    }
    return actual(claim, entry)
  })
  act(() => {
    expect(attachEditorTab(result.current, owner, admitted, intent).kind).toBe('obsolete')
  })
  const state = result.current.getWorkspaceTabsSnapshot()
  expect(state.activeTabId).toBe('chat-tab-1')
  expect(state.tabs.map(tab => tab.id)).toEqual(['chat-tab-1'])
  expect(bridge.editorRead).not.toHaveBeenCalled()
})

it('keeps an already admitted read offscreen when its loading notification changes navigation', async () => {
  const { owner, bridge, controller } = setup()
  const { result } = renderHook(() => useNavigationController())
  let changed = 0
  const admitted = await controller.edit({
    ...request,
    onChange: () => {
      changed += 1
      result.current.selectWorkspaceTabById('chat-tab-1')
    },
  })
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  const intent = result.current.beginUserNavigationIntent()
  act(() => {
    attachEditorTab(result.current, owner, admitted, intent)
  })
  expect(changed).toBeGreaterThan(0)
  expect(result.current.getWorkspaceTabsSnapshot().activeTabId).toBe('chat-tab-1')
  expect(bridge.editorRead).toHaveBeenCalledTimes(1)
})
