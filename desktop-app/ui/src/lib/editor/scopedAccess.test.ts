import { expect, it, vi } from 'vitest'
import { QueryClient } from '@tanstack/react-query'
import { desktopQueryKeys } from '@hooks/domain/queryKeys'
import { captureScopedAuthorityRevision, isScopedAuthorityRevisionCurrent } from './scopedAccess'

it('detects held-bit changes and ABA through the actual scoped query state', () => {
  const client = new QueryClient()
  const key = desktopQueryKeys.gfsAffordances('scope', 'resource', 'main', 1)
  client.setQueryData(key, { held: ['read'] })
  const receipt = captureScopedAuthorityRevision(client, key)
  expect(isScopedAuthorityRevisionCurrent(client, receipt)).toBe(true)
  client.setQueryData(key, { held: [] })
  expect(isScopedAuthorityRevisionCurrent(client, receipt)).toBe(false)
  client.setQueryData(key, { held: ['read'] })
  expect(isScopedAuthorityRevisionCurrent(client, receipt)).toBe(false)
  receipt.release()
})

it('detects exact-query creation, removal and recreation without using it as a grant', () => {
  const client = new QueryClient()
  const key = desktopQueryKeys.gfsAffordances('scope', 'resource', 'main', 1)
  const absent = captureScopedAuthorityRevision(client, key)
  expect(isScopedAuthorityRevisionCurrent(client, absent)).toBe(true)
  client.setQueryData(key, { held: ['read'] })
  expect(isScopedAuthorityRevisionCurrent(client, absent)).toBe(false)
  const receipt = captureScopedAuthorityRevision(client, key)
  client.setQueryData(desktopQueryKeys.gfsAffordances('scope', 'other', 'main', 1), { held: [] })
  expect(isScopedAuthorityRevisionCurrent(client, receipt)).toBe(true)
  client.removeQueries({ queryKey: key, exact: true })
  client.setQueryData(key, { held: ['read'] })
  expect(isScopedAuthorityRevisionCurrent(client, receipt)).toBe(false)
  absent.release()
  receipt.release()
})

it('detects creation and removal when the scoped query starts absent', () => {
  const client = new QueryClient()
  const key = desktopQueryKeys.gfsAffordances('scope', 'resource', 'main', 1)
  const receipt = captureScopedAuthorityRevision(client, key)
  client.setQueryData(key, { held: ['read'] })
  client.removeQueries({ queryKey: key, exact: true })
  expect(isScopedAuthorityRevisionCurrent(client, receipt)).toBe(false)
  receipt.release()
})

it('retains an immutable copy of the actual generation qualifier', () => {
  const client = new QueryClient()
  const key = desktopQueryKeys.gfsAffordances('scope', 'resource', 'main', 1)
  const receipt = captureScopedAuthorityRevision(client, key)
  const qualifier = key.at(-1) as { sessionGeneration: number }
  qualifier.sessionGeneration = 2
  expect(receipt.key.at(-1)).toEqual({ sessionGeneration: 1 })
  receipt.release()
})

it('retires its short-lived cache subscription and cannot be reused', () => {
  const client = new QueryClient()
  const key = desktopQueryKeys.gfsAffordances('scope', 'resource', 'main', 1)
  const receipt = captureScopedAuthorityRevision(client, key)
  expect(client.getQueryCache().hasListeners()).toBe(true)
  receipt.release()
  expect(client.getQueryCache().hasListeners()).toBe(false)
  expect(isScopedAuthorityRevisionCurrent(client, receipt)).toBe(false)
})

it('detects absent ABA even when the client uses a custom query hash', () => {
  const client = new QueryClient({
    defaultOptions: { queries: { queryKeyHashFn: key => `custom:${JSON.stringify(key)}` } },
  })
  const key = desktopQueryKeys.gfsAffordances('scope', 'resource', 'main', 1)
  const receipt = captureScopedAuthorityRevision(client, key)
  client.setQueryData(key, { held: ['read'] })
  client.removeQueries({ queryKey: key, exact: true })
  expect(isScopedAuthorityRevisionCurrent(client, receipt)).toBe(false)
  receipt.release()
})

it('does not leak its listener when the initial query lookup throws', () => {
  const client = new QueryClient()
  const cache = client.getQueryCache()
  const find = vi.spyOn(cache, 'find').mockImplementation(() => {
    throw new Error('fixture lookup failure')
  })
  const key = desktopQueryKeys.gfsAffordances('scope', 'resource', 'main', 1)
  expect(() => captureScopedAuthorityRevision(client, key)).toThrow('fixture lookup failure')
  expect(cache.hasListeners()).toBe(false)
  find.mockRestore()
})

it('does not interrupt or confuse an unrelated custom-hashed cyclic key', () => {
  const client = new QueryClient({
    defaultOptions: { queries: { queryKeyHashFn: key => String(key[0]) } },
  })
  const key = desktopQueryKeys.gfsAffordances('scope', 'resource', 'main', 1)
  const receipt = captureScopedAuthorityRevision(client, key)
  const cycle: { self?: unknown } = {}
  cycle.self = cycle
  expect(() => client.setQueryData(['other', cycle], { held: [] })).not.toThrow()
  expect(isScopedAuthorityRevisionCurrent(client, receipt)).toBe(true)
  receipt.release()
})

it('detects a colliding custom-hash query that the exact lookup considers a match', () => {
  const client = new QueryClient({
    defaultOptions: { queries: { queryKeyHashFn: () => 'fixture-collision' } },
  })
  const key = desktopQueryKeys.gfsAffordances('scope', 'resource', 'main', 1)
  const receipt = captureScopedAuthorityRevision(client, key)
  client.setQueryData(['different'], { held: [] })
  client.removeQueries({ queryKey: ['different'], exact: true })
  expect(isScopedAuthorityRevisionCurrent(client, receipt)).toBe(false)
  receipt.release()
})
