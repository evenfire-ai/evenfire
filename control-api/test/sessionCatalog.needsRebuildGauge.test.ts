import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  registry,
  sessionCatalogHostsNeedingRebuild,
  setSessionCatalogNeedsRebuildSource,
} from '../src/observability/metrics.js'

async function gauge(): Promise<number> {
  const { values } = await sessionCatalogHostsNeedingRebuild.get()
  return values[0]!.value
}

describe('session_catalog_hosts_needing_rebuild gauge', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  // Runs first in this file: the module has no source yet.
  it('reads NaN before a source is registered, not a 0 that would read as "none"', async () => {
    expect(await gauge()).toBeNaN()
    expect(await registry.metrics()).toMatch(/^session_catalog_hosts_needing_rebuild nan$/im)
  })

  it('reuses one read for 30 s and shares it between concurrent scrapes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    let reads = 0
    let value = 3
    setSessionCatalogNeedsRebuildSource(async () => {
      reads += 1
      return value
    })
    expect(await Promise.all([gauge(), gauge(), gauge()])).toEqual([3, 3, 3])
    expect(reads).toBe(1)
    value = 5
    vi.advanceTimersByTime(29_999)
    expect(await gauge()).toBe(3)
    expect(reads).toBe(1)
    vi.advanceTimersByTime(1)
    expect(await gauge()).toBe(5)
    expect(reads).toBe(2)
  })

  it('keeps the last value when a read fails, and NaN when it never read', async () => {
    let fail = true
    setSessionCatalogNeedsRebuildSource(
      async () => {
        if (fail) throw new Error('database unavailable')
        return 2
      },
      { ttlMs: 0 }
    )
    expect(await gauge()).toBeNaN()
    fail = false
    expect(await gauge()).toBe(2)
    fail = true
    expect(await gauge()).toBe(2)
  })
})
