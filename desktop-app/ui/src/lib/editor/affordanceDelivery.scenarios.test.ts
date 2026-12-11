import { expect, it } from 'vitest'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { desktopQueryKeys } from '@hooks/domain/queryKeys'
import { delegationAffordances } from '../../../../src/gfs/delegation'

it('retains the producer denial in its cache event after a reentrant observer restores current data', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const key = desktopQueryKeys.gfsAffordances('scope', 'resource', 'main', 1)
  const allowed = delegationAffordances(new Set(['read']), false)
  const denied = delegationAffordances(new Set([]), false)
  client.setQueryData(key, allowed)
  const events: Array<{ data: unknown; manual: boolean | undefined; current: unknown }> = []
  const uncache = client.getQueryCache().subscribe(event => {
    if (event.type === 'updated' && event.action.type === 'success')
      events.push({
        data: event.action.data,
        manual: event.action.manual,
        current: event.query.state.data,
      })
  })
  const observer = new QueryObserver(client, {
    queryKey: key,
    queryFn: async () => denied,
    enabled: false,
  })
  let restored = false
  const unobserve = observer.subscribe(result => {
    if (!restored && result.data?.held.length === 0) {
      restored = true
      client.setQueryData(key, allowed)
    }
  })
  const result = await observer.refetch()
  expect(restored).toBe(true)
  expect(result.data).toEqual(allowed)
  expect(
    events.some(
      event =>
        JSON.stringify(event.data) === JSON.stringify(denied) &&
        !event.manual &&
        JSON.stringify(event.current) === JSON.stringify(allowed)
    )
  ).toBe(true)
  unobserve()
  uncache()
})

it('can fence an owned dirty entry from the real producer event before a reentrant restoration', async () => {
  const { EditorEntryReadOwner } = await import('./entry')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const key = desktopQueryKeys.gfsAffordances('scope', 'resource', 'main', 1)
  const allowed = delegationAffordances(new Set(['read']), false)
  const denied = delegationAffordances(new Set([]), false)
  client.setQueryData(key, allowed)
  const owner = new EditorEntryReadOwner({
    read: async () => ({
      kind: 'content',
      text: 'base',
      version: 1,
      bytes: new TextEncoder().encode('base'),
      codec: { bom: false, newline: 'lf' },
      resource: { resourceId: 'resource', drive: 'main', name: 'note.md' } as never,
    }),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'private draft')
  ).toBe(true)
  const uncache = client.getQueryCache().subscribe(event => {
    if (
      event.type === 'updated' &&
      event.action.type === 'success' &&
      !event.action.manual &&
      event.query.queryHash ===
        client.getQueryCache().find({ queryKey: key, exact: true })?.queryHash &&
      Array.isArray((event.action.data as { held?: unknown })?.held) &&
      !(event.action.data as { held: string[] }).held.includes('read')
    )
      owner.conceal()
  })
  const observer = new QueryObserver(client, {
    queryKey: key,
    queryFn: async () => denied,
    enabled: false,
  })
  let restored = false
  const unobserve = observer.subscribe(result => {
    if (!restored && result.data?.held.length === 0) {
      restored = true
      client.setQueryData(key, allowed)
    }
  })
  await observer.refetch()
  expect(restored).toBe(true)
  expect(owner.view()).toEqual({ kind: 'concealed' })
  expect(owner.start()).toBe('started')
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  expect(owner.view()).toMatchObject({ kind: 'visible', text: 'private draft' })
  unobserve()
  uncache()
  owner.dispose()
})
