// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { QueryObserver } from '@tanstack/react-query'
import { desktopQueryKeys } from '@hooks/domain/queryKeys'
import { destroyEditorDocumentOwner, editorDocumentOwner } from '@lib/editor/documentOwner'
import { desktopQueryClient } from '@lib/queryClient'
import { delegationAffordances } from '../../../src/gfs/delegation'

const root = vi.hoisted(() => ({ render: vi.fn(), create: vi.fn() }))
vi.mock('react-dom/client', () => ({ createRoot: root.create }))
vi.mock('@/App', () => ({ App: () => null }))
afterEach(() => {
  destroyEditorDocumentOwner(document)
  desktopQueryClient.clear()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

it('keeps the existing affordance delivery ingress alive at document lifetime', async () => {
  root.create.mockReturnValue({ render: root.render })
  document.body.innerHTML = '<div id="root"></div>'
  vi.stubGlobal('clerum', {
    sandboxUi: { onSessionInvalidated: () => () => {} },
    window: { onEditorCloseRefused: () => () => {} },
  })
  await import('../main')
  const owner = editorDocumentOwner(document)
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
  const workspaceId = workspace.workspace.identity.workspaceIncarnation
  const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const admitted = owner.admitReadEntry(
    workspaceId,
    workspace.registry.begin()!,
    { drive: 'main', resourceId },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: 'private',
        version: 1,
        codec: { bom: false, newline: 'lf' },
        bytes: new TextEncoder().encode('private'),
        resource: { resourceId, drive: 'main', name: 'note.md' } as never,
      }),
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  const reader = admitted.entry.value.reader
  expect(reader.start()).toBe('started')
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  expect(reader.view()).toMatchObject({ text: 'private' })
  const observer = new QueryObserver(desktopQueryClient, {
    queryKey: desktopQueryKeys.gfsAffordances('dev:member:', resourceId, 'main', 1),
    queryFn: async () => delegationAffordances(new Set(), false),
    enabled: false,
  })
  await observer.refetch()
  expect(reader.view()).toEqual({ kind: 'concealed' })
})
