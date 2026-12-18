import { expect, it, vi } from 'vitest'
import { QueryObserver } from '@tanstack/react-query'
import { desktopQueryKeys } from '@hooks/domain/queryKeys'
import { desktopQueryClient } from '@lib/queryClient'
import { delegationAffordances } from '../../../../src/gfs/delegation'
import { EditorDocumentOwner } from './documentOwner'

it('keeps one passive singleton cache listener through live entry lifetimes and releases it last', async () => {
  const client = desktopQueryClient
  client.clear()
  const cache = client.getQueryCache()
  const originalSubscribe = cache.subscribe.bind(cache)
  let activeSubscriptions = 0
  const subscribe = vi.spyOn(cache, 'subscribe').mockImplementation(listener => {
    activeSubscriptions += 1
    const release = originalSubscribe(listener)
    let active = true
    return () => {
      if (!active) return
      active = false
      activeSubscriptions -= 1
      release()
    }
  })
  const fetchQuery = vi.spyOn(client, 'fetchQuery')
  const refetchQueries = vi.spyOn(client, 'refetchQueries')
  const invalidateQueries = vi.spyOn(client, 'invalidateQueries')
  const owner = new EditorDocumentOwner()
  owner.publish(
    {
      authenticated: true,
      me: { id: 'member', teamId: 'team-a' },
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
  const firstId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const secondId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
  const denied = delegationAffordances(new Set(), false)
  const producerQuery = vi.fn(async () => denied)
  const producer = new QueryObserver(client, {
    queryKey: desktopQueryKeys.gfsAffordances('dev:member:team-a', firstId, 'main', 1),
    queryFn: producerQuery,
    enabled: false,
  })
  const releaseIngress = owner.bindReadRestrictionIngress(client, error => {
    throw error
  })
  const admit = (resourceId: string) =>
    owner.admitReadEntry(
      workspaceId,
      workspace.registry.begin()!,
      { drive: 'main', resourceId },
      () => true,
      {
        read: async () => ({
          kind: 'content',
          text: 'base',
          version: 1,
          bytes: new TextEncoder().encode('base'),
          codec: { bom: false, newline: 'lf' },
          resource: { resourceId, drive: 'main', name: 'note.md' } as never,
        }),
        isCurrent: () => true,
        canRead: () => true,
        canExpose: () => true,
        accepts: () => true,
        onSessionExpired: () => {},
      }
    )
  try {
    await producer.refetch()
    expect(producerQuery).toHaveBeenCalledOnce()
    const first = admit(firstId)
    if (first.kind !== 'admitted') throw new Error('first entry admission failed')
    expect(first.entry.value.reader.writeRestrictionState()).toEqual({ active: true, sequence: 1 })
    expect(subscribe).toHaveBeenCalledOnce()
    expect(activeSubscriptions).toBe(1)
    const second = admit(secondId)
    if (second.kind !== 'admitted') throw new Error('second entry admission failed')
    expect(subscribe).toHaveBeenCalledOnce()
    first.entry.value.reader.detach()
    first.entry.value.reader.attach()
    expect(activeSubscriptions).toBe(1)
    expect(producerQuery).toHaveBeenCalledOnce()
    expect(fetchQuery).not.toHaveBeenCalled()
    expect(refetchQueries).not.toHaveBeenCalled()
    expect(invalidateQueries).not.toHaveBeenCalled()
    expect(cache.getAll().every(query => query.getObserversCount() === 0)).toBe(true)
    expect(owner.retireReadEntry(workspaceId, first.entry)).toBe(true)
    expect(activeSubscriptions).toBe(1)
    const firstRestriction = first.entry.value.reader.writeRestrictionState()
    expect(owner.retireReadEntry(workspaceId, second.entry)).toBe(true)
    expect(activeSubscriptions).toBe(0)
    client.setQueryData(
      desktopQueryKeys.gfsAffordances('dev:member:team-a', firstId, 'main', 1),
      denied
    )
    expect(first.entry.value.reader.writeRestrictionState()).toEqual(firstRestriction)
  } finally {
    releaseIngress()
    owner.destroy()
    producer.destroy()
    subscribe.mockRestore()
    fetchQuery.mockRestore()
    refetchQueries.mockRestore()
    invalidateQueries.mockRestore()
    client.clear()
  }
})
