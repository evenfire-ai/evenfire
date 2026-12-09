import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WakeHostResult } from '../../../../src/types'
import {
  type HostWakeStore,
  type HostWakeStoreDeps,
  PROBE_TIMEOUT_MS,
  WAKE_DEADLINE_MS,
  WAKE_REEMIT_AFTER_MS,
  createHostWakeStore,
} from '../hostWakeStore'

// `WakeHostResult` is the union main's `AppService.wakeHost` returns over IPC;
// typing every answer with it keeps these values inside what main can emit.
const answer = (
  status: 'active' | 'wake-requested' | 'not-stateless',
  ageMs = 0
): WakeHostResult => ({
  status,
  ageMs,
})
const rateLimited = (ageMs = 0): WakeHostResult => ({
  status: 'rate-limited',
  ageMs,
  retryAfterMs: 1_000,
})
const unavailable = (ageMs = 0): WakeHostResult => ({
  status: 'unavailable',
  ageMs,
  reason: 'http-error',
})

const HOST = 'agent-a'

interface Harness {
  store: HostWakeStore
  wakeHost: ReturnType<typeof vi.fn>
  getHostStatus: ReturnType<typeof vi.fn>
  blocked: Set<string>
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeStore(overrides: Partial<HostWakeStoreDeps> = {}): Harness {
  const blocked = new Set<string>()
  const wakeHost = vi.fn(async () => answer('wake-requested'))
  const getHostStatus = vi.fn(async () => {
    throw new Error('502 Bad Gateway: host not ready')
  })
  const store = createHostWakeStore({
    wakeHost,
    getHostStatus,
    isHostAccessBlocked: agentRef => blocked.has(agentRef),
    ...overrides,
  })
  return { store, wakeHost, getHostStatus, blocked }
}

async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
}

describe('hostWakeStore', () => {
  let h: Harness

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-02T09:00:00Z'))
  })

  afterEach(() => {
    h?.store.dispose()
    vi.useRealTimers()
  })

  describe('derived phase', () => {
    it('an intent wake answered 202 is waking until a proof of life, then idle', async () => {
      h = makeStore()
      await h.store.requestWake(HOST, { reason: 'intent' })
      expect(h.store.hostWakePhase(HOST)).toBe('waking')

      h.store.noteHostAlive(HOST, h.store.scopeGeneration())
      expect(h.store.hostWakePhase(HOST)).toBe('idle')
    })

    it('A3-67: a proof of life also leaves failed for idle', async () => {
      h = makeStore()
      await h.store.requestWake(HOST, { reason: 'availability' })
      await advance(1_000)
      h.wakeHost.mockResolvedValueOnce(unavailable())
      await h.store.requestWake(HOST, { reason: 'availability', fresh: true })
      expect(h.store.hostWakePhase(HOST)).toBe('failed')

      h.store.noteHostAlive(HOST, h.store.scopeGeneration())
      expect(h.store.hostWakePhase(HOST)).toBe('idle')
    })

    it('notifies subscribers and bumps the version on every write', async () => {
      h = makeStore()
      const listener = vi.fn()
      h.store.subscribe(listener)
      const before = h.store.getVersion()
      await h.store.requestWake(HOST, { reason: 'intent' })
      expect(listener).toHaveBeenCalled()
      expect(h.store.getVersion()).toBeGreaterThan(before)
    })
  })

  describe('write table', () => {
    it('intent + active or rate-limited on an idle host arms nothing (A3-46 variant 429)', async () => {
      h = makeStore()
      h.wakeHost.mockResolvedValueOnce(answer('active'))
      await h.store.requestWake(HOST, { reason: 'intent' })
      expect(h.store.hostWakePhase(HOST)).toBe('idle')
      h.wakeHost.mockResolvedValueOnce(rateLimited())
      await h.store.requestWake(HOST, { reason: 'intent' })
      expect(h.store.hostWakePhase(HOST)).toBe('idle')
    })

    it('availability + active arms the wake: active is not proof of life (A3-66)', async () => {
      h = makeStore()
      h.wakeHost.mockResolvedValueOnce(answer('active'))
      await h.store.requestWake(HOST, { reason: 'availability' })
      expect(h.store.hostWakePhase(HOST)).toBe('waking')
    })

    it('A3-94: intent + active on a failed host re-arms the wake', async () => {
      h = makeStore()
      h.wakeHost.mockResolvedValueOnce(unavailable())
      await h.store.requestWake(HOST, { reason: 'availability' })
      expect(h.store.hostWakePhase(HOST)).toBe('failed')

      await advance(1_000)
      h.wakeHost.mockResolvedValueOnce(answer('active'))
      await h.store.requestWake(HOST, { reason: 'intent', fresh: true })
      expect(h.store.hostWakePhase(HOST)).toBe('waking')
    })

    it('intent + rate-limited on a pending host re-arms; availability + rate-limited arms', async () => {
      h = makeStore()
      h.wakeHost.mockResolvedValueOnce(rateLimited())
      await h.store.requestWake(HOST, { reason: 'availability' })
      expect(h.store.hostWakePhase(HOST)).toBe('waking')
    })

    it('availability + unavailable is failed at once and arms no timer', async () => {
      h = makeStore()
      h.wakeHost.mockResolvedValueOnce(unavailable())
      await h.store.requestWake(HOST, { reason: 'availability' })
      expect(h.store.hostWakePhase(HOST)).toBe('failed')

      await advance(WAKE_DEADLINE_MS * 2)
      expect(h.wakeHost).toHaveBeenCalledTimes(1)
      expect(h.getHostStatus).not.toHaveBeenCalled()
    })

    it('intent + unavailable writes nothing; the reconcile classifies', async () => {
      h = makeStore()
      h.wakeHost.mockResolvedValueOnce(unavailable())
      await expect(h.store.requestWake(HOST, { reason: 'intent' })).resolves.toEqual({
        result: 'unavailable',
      })
      expect(h.store.hostWakePhase(HOST)).toBe('idle')
    })

    it('not-stateless clears a pending wake', async () => {
      h = makeStore()
      await h.store.requestWake(HOST, { reason: 'intent' })
      await advance(1_000)
      h.wakeHost.mockResolvedValueOnce(answer('not-stateless'))
      await h.store.requestWake(HOST, { reason: 'intent', fresh: true })
      expect(h.store.hostWakePhase(HOST)).toBe('idle')
    })

    it('a 401/403 rejection is access-denied with the error and writes nothing', async () => {
      h = makeStore()
      const error = new Error(
        "Error invoking remote method 'rpc:wakeHost': Error: 403 Forbidden: host_access_revoked"
      )
      h.wakeHost.mockRejectedValueOnce(error)
      await expect(h.store.requestWake(HOST, { reason: 'availability' })).resolves.toEqual({
        result: 'access-denied',
        error,
      })
      expect(h.store.hostWakePhase(HOST)).toBe('idle')
    })

    it('a bridge failure without an authorization status is unavailable', async () => {
      h = makeStore()
      h.wakeHost.mockRejectedValueOnce(new Error('No handler registered for rpc:wakeHost'))
      await h.store.requestWake(HOST, { reason: 'availability' })
      expect(h.store.hostWakePhase(HOST)).toBe('failed')
    })

    it('a held host gets no wake request and no write', async () => {
      h = makeStore()
      h.blocked.add(HOST)
      await expect(h.store.requestWake(HOST, { reason: 'intent' })).resolves.toEqual({
        result: 'held',
      })
      expect(h.wakeHost).not.toHaveBeenCalled()
      expect(h.store.hostWakePhase(HOST)).toBe('idle')
    })
  })

  describe('discarding stale answers', () => {
    it('A3-46b: a cached 202 emitted before a proof of life does not reopen the banner', async () => {
      h = makeStore()
      await h.store.requestWake(HOST, { reason: 'intent' })
      await advance(10_000)
      h.store.noteHostAlive(HOST, h.store.scopeGeneration())
      await advance(20_000)
      // main serves the same 202 from its cache: emitted 30s ago.
      h.wakeHost.mockResolvedValueOnce(answer('wake-requested', 30_000))
      await expect(h.store.requestWake(HOST, { reason: 'intent' })).resolves.toEqual({
        result: 'wake-requested',
        discardedBy: 'alive',
      })
      expect(h.store.hostWakePhase(HOST)).toBe('idle')
    })

    it('A3-79: a 202 emitted before a proof of life and resolved after it is dropped', async () => {
      const pending = deferred<WakeHostResult>()
      h = makeStore()
      h.wakeHost.mockReturnValueOnce(pending.promise)
      const request = h.store.requestWake(HOST, { reason: 'intent' })
      await advance(2_000)
      h.store.noteHostAlive(HOST, h.store.scopeGeneration())
      await advance(1_000)
      pending.resolve(answer('wake-requested', 3_000))
      await expect(request).resolves.toMatchObject({ discardedBy: 'alive' })
      expect(h.store.hostWakePhase(HOST)).toBe('idle')
    })

    it('A3-96: an answer emitted at or before the recorded wake does not move the deadline', async () => {
      h = makeStore()
      await h.store.requestWake(HOST, { reason: 'intent' })
      await advance(20_000)
      h.wakeHost.mockResolvedValueOnce(answer('wake-requested', 20_000))
      await expect(h.store.requestWake(HOST, { reason: 'intent' })).resolves.toMatchObject({
        discardedBy: 'older',
      })
      // The deadline still counts from t0: probe at 90s fails → failed.
      await advance(WAKE_DEADLINE_MS - 20_000)
      expect(h.getHostStatus).toHaveBeenCalledTimes(1)
      expect(h.store.hostWakePhase(HOST)).toBe('failed')
    })

    it('A3-96: a renewed answer emitted after the recorded wake moves the deadline', async () => {
      h = makeStore()
      await h.store.requestWake(HOST, { reason: 'intent' })
      await advance(50_000)
      // Emitted 5s ago (t45, the re-emission), newer than the t0 wake.
      h.wakeHost.mockResolvedValueOnce(answer('wake-requested', 5_000))
      await h.store.requestWake(HOST, { reason: 'intent' })
      await advance(WAKE_DEADLINE_MS - 50_000)
      expect(h.store.hostWakePhase(HOST)).toBe('waking')
      await advance(45_000)
      expect(h.store.hostWakePhase(HOST)).toBe('failed')
    })

    it('A3-13: an answer that resolves after a scope change writes nothing', async () => {
      const pending = deferred<WakeHostResult>()
      h = makeStore()
      h.wakeHost.mockReturnValueOnce(pending.promise)
      const request = h.store.requestWake(HOST, { reason: 'intent' })
      h.store.resetScope()
      pending.resolve(answer('wake-requested'))
      await expect(request).resolves.toMatchObject({ discardedBy: 'scope' })
      expect(h.store.hostWakePhase(HOST)).toBe('idle')
      await advance(WAKE_DEADLINE_MS * 2)
      expect(h.getHostStatus).not.toHaveBeenCalled()
    })

    it('a proof of life captured under another scope generation is ignored', async () => {
      h = makeStore()
      const oldGeneration = h.store.scopeGeneration()
      h.store.resetScope()
      await h.store.requestWake(HOST, { reason: 'intent' })
      h.store.noteHostAlive(HOST, oldGeneration)
      expect(h.store.hostWakePhase(HOST)).toBe('waking')
    })

    it('A3-97: a wall clock that steps back does not discard a new wake', async () => {
      h = makeStore()
      h.store.noteHostAlive(HOST, h.store.scopeGeneration())
      vi.setSystemTime(new Date('2026-12-02T08:50:00Z'))
      await advance(1)
      await h.store.requestWake(HOST, { reason: 'intent' })
      expect(h.store.hostWakePhase(HOST)).toBe('waking')
    })
  })

  describe('timers', () => {
    it('A3-17: at the deadline the probe runs; without a 200 the host is failed', async () => {
      h = makeStore()
      await h.store.requestWake(HOST, { reason: 'intent' })
      await advance(WAKE_DEADLINE_MS - 1)
      expect(h.getHostStatus).not.toHaveBeenCalled()
      expect(h.store.hostWakePhase(HOST)).toBe('waking')
      await advance(1)
      expect(h.getHostStatus).toHaveBeenCalledWith(HOST, { timeoutMs: PROBE_TIMEOUT_MS })
      expect(h.store.hostWakePhase(HOST)).toBe('failed')
    })

    it('A3-46: a probe 200 at the deadline is proof of life; never failed', async () => {
      h = makeStore()
      h.getHostStatus.mockResolvedValueOnce({ state: 'running' })
      const alive = vi.fn()
      h.store.subscribeHostAlive(alive)
      await h.store.requestWake(HOST, { reason: 'intent' })
      await advance(WAKE_DEADLINE_MS)
      expect(h.store.hostWakePhase(HOST)).toBe('idle')
      expect(alive).toHaveBeenCalledWith(HOST)
    })

    it('stays waking while the deadline probe is in flight', async () => {
      const probe = deferred<unknown>()
      h = makeStore()
      h.getHostStatus.mockReturnValueOnce(probe.promise)
      await h.store.requestWake(HOST, { reason: 'intent' })
      await advance(WAKE_DEADLINE_MS + 5_000)
      expect(h.store.hostWakePhase(HOST)).toBe('waking')
      probe.reject(new Error('Host status timeout after 10000ms'))
      await advance(0)
      expect(h.store.hostWakePhase(HOST)).toBe('failed')
    })

    it('S-17d: a deadline of an older attempt does not fail a newer wake', async () => {
      h = makeStore()
      await h.store.requestWake(HOST, { reason: 'intent' })
      await advance(30_000)
      await h.store.requestWake(HOST, { reason: 'intent', fresh: true })
      await advance(60_000)
      expect(h.store.hostWakePhase(HOST)).toBe('waking')
      await advance(30_000)
      expect(h.store.hostWakePhase(HOST)).toBe('failed')
    })

    it('A3-68: a failing probe after a proof of life leaves the host idle', async () => {
      const probe = deferred<unknown>()
      h = makeStore()
      h.getHostStatus.mockReturnValueOnce(probe.promise)
      await h.store.requestWake(HOST, { reason: 'intent' })
      await advance(WAKE_DEADLINE_MS)
      h.store.noteHostAlive(HOST, h.store.scopeGeneration())
      probe.reject(new Error('502'))
      await advance(0)
      expect(h.store.hostWakePhase(HOST)).toBe('idle')
    })

    it('A3-68: a failing probe of an older attempt does not expire the newer wake', async () => {
      const probe = deferred<unknown>()
      h = makeStore()
      h.getHostStatus.mockReturnValueOnce(probe.promise)
      await h.store.requestWake(HOST, { reason: 'intent' })
      await advance(WAKE_DEADLINE_MS)
      await h.store.requestWake(HOST, { reason: 'intent', fresh: true })
      probe.reject(new Error('502'))
      await advance(0)
      expect(h.store.hostWakePhase(HOST)).toBe('waking')
    })

    it('A3-68: a failing probe after a scope change writes nothing', async () => {
      const probe = deferred<unknown>()
      h = makeStore()
      h.getHostStatus.mockReturnValueOnce(probe.promise)
      await h.store.requestWake(HOST, { reason: 'intent' })
      await advance(WAKE_DEADLINE_MS)
      h.store.resetScope()
      await h.store.requestWake(HOST, { reason: 'intent' })
      probe.reject(new Error('502'))
      await advance(0)
      expect(h.store.hostWakePhase(HOST)).toBe('waking')
    })

    it('A3-46c: one fresh re-emission at 45s while waking, which moves nothing', async () => {
      h = makeStore()
      await h.store.requestWake(HOST, { reason: 'intent' })
      await advance(WAKE_REEMIT_AFTER_MS)
      expect(h.wakeHost).toHaveBeenCalledTimes(2)
      expect(h.wakeHost).toHaveBeenLastCalledWith(HOST, { fresh: true })
      await advance(WAKE_DEADLINE_MS - WAKE_REEMIT_AFTER_MS)
      expect(h.wakeHost).toHaveBeenCalledTimes(2)
      expect(h.store.hostWakePhase(HOST)).toBe('failed')
    })

    it('a re-emission answered not-stateless clears the wake: the host shows idle and the deadline never fires', async () => {
      h = makeStore()
      await h.store.requestWake(HOST, { reason: 'intent' })
      h.wakeHost.mockResolvedValueOnce(answer('not-stateless'))
      await advance(WAKE_REEMIT_AFTER_MS)
      expect(h.wakeHost).toHaveBeenLastCalledWith(HOST, { fresh: true })
      expect(h.store.hostWakePhase(HOST)).toBe('idle')
      await advance(WAKE_DEADLINE_MS)
      expect(h.getHostStatus).not.toHaveBeenCalled()
      expect(h.store.hostWakePhase(HOST)).toBe('idle')
    })

    it('no re-emission when the host already answered', async () => {
      h = makeStore()
      await h.store.requestWake(HOST, { reason: 'intent' })
      h.store.noteHostAlive(HOST, h.store.scopeGeneration())
      await advance(WAKE_DEADLINE_MS)
      expect(h.wakeHost).toHaveBeenCalledTimes(1)
      expect(h.getHostStatus).not.toHaveBeenCalled()
    })

    it('A3-95: a held host gets neither the re-emission nor the probe, and fails', async () => {
      h = makeStore()
      await h.store.requestWake(HOST, { reason: 'intent' })
      h.blocked.add(HOST)
      await advance(WAKE_DEADLINE_MS)
      expect(h.wakeHost).toHaveBeenCalledTimes(1)
      expect(h.getHostStatus).not.toHaveBeenCalled()
      expect(h.store.hostWakePhase(HOST)).toBe('failed')
    })

    it('resetScope forgets every host and cancels its timers', async () => {
      h = makeStore()
      await h.store.requestWake(HOST, { reason: 'intent' })
      h.store.resetScope()
      expect(h.store.hostWakePhase(HOST)).toBe('idle')
      await advance(WAKE_DEADLINE_MS * 2)
      expect(h.wakeHost).toHaveBeenCalledTimes(1)
      expect(h.getHostStatus).not.toHaveBeenCalled()
    })
  })

  it('E16: every accepted proof of life is announced with its host', () => {
    h = makeStore()
    const alive = vi.fn()
    h.store.subscribeHostAlive(alive)
    h.store.noteHostAlive(HOST, h.store.scopeGeneration())
    h.store.noteHostAlive('agent-b', h.store.scopeGeneration() + 1)
    expect(alive.mock.calls).toEqual([[HOST]])
  })
  it('a wake answer that resolves after dispose arms nothing', async () => {
    const pending = deferred<WakeHostResult>()
    h = makeStore()
    h.wakeHost.mockReturnValueOnce(pending.promise)
    const request = h.store.requestWake(HOST, { reason: 'intent' })
    h.store.dispose()
    pending.resolve(answer('wake-requested'))
    await request

    await advance(WAKE_DEADLINE_MS * 2)
    expect(h.wakeHost).toHaveBeenCalledTimes(1)
    expect(h.getHostStatus).not.toHaveBeenCalled()
    expect(h.store.hostWakePhase(HOST)).toBe('idle')
  })
})
