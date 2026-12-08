import { describe, expect, it, vi } from 'vitest'
import { QueryClient } from '@tanstack/react-query'
import { desktopQueryKeys } from '@hooks/domain/queryKeys'
import { GFS_AUTHORITY_STALE_TIME_MS } from '@lib/gfsAuthorityQueryPolicy'

describe('scoped affordance-query authority premises', () => {
  it('replaces the real query state for a held-bit loss and subsequent restoration', () => {
    const client = new QueryClient()
    const key = desktopQueryKeys.gfsAffordances('scope', 'resource', 'main', 1)
    const fixture = { held: ['read'], canDelegate: false, grantableBits: [], canCreateShare: false }
    client.setQueryData(key, fixture)
    const query = client.getQueryCache().find({ queryKey: key, exact: true })!
    const first = query.state
    client.setQueryData(key, { ...fixture, held: [] })
    const denied = query.state
    expect(denied).not.toBe(first)
    expect((denied.data as typeof fixture).held).toEqual([])
    client.setQueryData(key, { ...fixture, held: ['read'] })
    expect(query.state).not.toBe(denied)
    expect(query.state).not.toBe(first)
    expect((query.state.data as typeof fixture).held).toEqual(['read'])
  })

  it('creates a different real query owner when the exact scoped key is removed and recreated', () => {
    const client = new QueryClient()
    const key = desktopQueryKeys.gfsAffordances('scope', 'resource', 'main', 1)
    client.setQueryData(key, { held: ['read'] })
    const first = client.getQueryCache().find({ queryKey: key, exact: true })!
    client.removeQueries({ queryKey: key, exact: true })
    expect(client.getQueryCache().find({ queryKey: key, exact: true })).toBeUndefined()
    client.setQueryData(key, { held: ['read'] })
    const replacement = client.getQueryCache().find({ queryKey: key, exact: true })!
    expect(replacement).not.toBe(first)
    expect(replacement.state).not.toBe(first.state)
  })

  it('keeps other scope, generation, drive and resource updates on distinct query owners', () => {
    const client = new QueryClient()
    const key = desktopQueryKeys.gfsAffordances('scope', 'resource', 'main', 1)
    const others = [
      desktopQueryKeys.gfsAffordances('other', 'resource', 'main', 1),
      desktopQueryKeys.gfsAffordances('scope', 'resource', 'main', 2),
      desktopQueryKeys.gfsAffordances('scope', 'resource', 'other', 1),
      desktopQueryKeys.gfsAffordances('scope', 'other', 'main', 1),
    ]
    client.setQueryData(key, { held: ['read'] })
    const owner = client.getQueryCache().find({ queryKey: key, exact: true })!
    const state = owner.state
    for (const other of others) {
      client.setQueryData(other, { held: [] })
      expect(client.getQueryCache().find({ queryKey: other, exact: true })).not.toBe(owner)
      expect(owner.state).toBe(state)
    }
  })

  it('can become stale solely as time passes without changing query-state identity', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(10_000)
      const client = new QueryClient()
      const key = desktopQueryKeys.gfsAffordances('scope', 'resource', 'main', 1)
      client.setQueryData(key, { held: ['read'] })
      const query = client.getQueryCache().find({ queryKey: key, exact: true })!
      const state = query.state
      expect(query.isStaleByTime(GFS_AUTHORITY_STALE_TIME_MS)).toBe(false)
      vi.advanceTimersByTime(GFS_AUTHORITY_STALE_TIME_MS + 1)
      expect(query.isStaleByTime(GFS_AUTHORITY_STALE_TIME_MS)).toBe(true)
      expect(query.state).toBe(state)
    } finally {
      vi.useRealTimers()
    }
  })
})
