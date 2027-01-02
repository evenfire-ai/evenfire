import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type AddressInfo, createServer } from 'node:net'
import { Client } from 'pg'
import { DecisionCache } from './cache'
import { GFS_INVALIDATE_CHANNEL, startInvalidation } from './invalidation'

const RECONNECT_MS = 2000
const REFUSED = new Error('password authentication failed')
const KEY = { subjectsKey: 'user:u1', resourceId: 'r1', op: 'read' }
const ALLOW = {
  allowed: true,
  via: 'grant' as const,
  matchedSubject: 'user:u1',
  authorizationSource: 'direct_grant' as const,
}

interface Answer {
  give: () => void
  refuse: (err: Error) => void
}

/** One client that startInvalidation made. Its answers come when the test gives them. */
interface Dialled {
  client: Client
  connect: Answer
  listen?: Answer
}

function pending(): { promise: Promise<never>; answer: Answer } {
  let answer: Answer | undefined
  const promise = new Promise<never>((resolve, reject) => {
    answer = { give: () => resolve(undefined as never), refuse: reject }
  })
  return { promise, answer: answer! }
}

function cacheKeepsDecisions(cache: DecisionCache): boolean {
  cache.set(KEY, ALLOW)
  return cache.get(KEY) !== undefined
}

describe('startInvalidation', () => {
  let dialled: Dialled[]
  let cache: DecisionCache
  let invalidation: { stop: () => Promise<void> } | undefined

  // Lets everything run that waits for a promise only, not for the clock.
  const settle = () => vi.advanceTimersByTimeAsync(0)
  const newest = () => dialled[dialled.length - 1]
  // Every end() that was called, in order, by its client.
  const closed = () => vi.mocked(Client.prototype.end).mock.contexts
  const start = (connectionString = '') => {
    invalidation = startInvalidation(connectionString, cache)
  }
  const makeHealthy = async (one: Dialled) => {
    one.connect.give()
    await settle()
    one.listen!.give()
    await settle()
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    for (const method of ['log', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation(() => undefined)
    }
    cache = new DecisionCache({ ttlMs: 60_000 })
    dialled = []
    // The real client with its real events; only the network is replaced.
    vi.spyOn(Client.prototype, 'connect').mockImplementation(function (this: Client) {
      const { promise, answer } = pending()
      dialled.push({ client: this, connect: answer })
      return promise
    } as never)
    vi.spyOn(Client.prototype, 'query').mockImplementation(function (this: Client, sql: string) {
      expect(sql).toBe(`LISTEN ${GFS_INVALIDATE_CHANNEL}`)
      const { promise, answer } = pending()
      dialled.find(one => one.client === this)!.listen = answer
      return promise
    } as never)
    vi.spyOn(Client.prototype, 'end').mockImplementation((async () => undefined) as never)
  })

  afterEach(async () => {
    await invalidation?.stop()
    invalidation = undefined
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('bypasses the cache before the first client is connected', () => {
    expect(cacheKeepsDecisions(cache)).toBe(true)
    start()
    expect(dialled).toHaveLength(1)
    expect(cacheKeepsDecisions(cache)).toBe(false)
  })

  const refused: Array<[string, (one: Dialled) => void]> = [
    ['only the start is rejected', one => one.connect.refuse(REFUSED)],
    [
      'the start is rejected, then the client ends',
      one => {
        one.connect.refuse(REFUSED)
        one.client.emit('end')
      },
    ],
    [
      'the client reports an error first',
      one => {
        one.client.emit('error', REFUSED)
        one.connect.refuse(REFUSED)
        one.client.emit('end')
      },
    ],
    [
      'the client ends first and reports more than one error',
      one => {
        one.client.emit('end')
        one.client.emit('error', REFUSED)
        one.client.emit('error', REFUSED)
        one.connect.refuse(REFUSED)
      },
    ],
  ]

  it.each(refused)('dials once per refused client: %s', async (_order, refuse) => {
    start()
    for (let attempts = 1; attempts <= 6; attempts += 1) {
      expect(dialled).toHaveLength(attempts)
      refuse(newest())
      await vi.advanceTimersByTimeAsync(RECONNECT_MS - 1)
      expect(dialled).toHaveLength(attempts)
      expect(closed()).toEqual(dialled.map(one => one.client))
      expect(cacheKeepsDecisions(cache)).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
    }
  })

  it('dials once per refused connection with the real client and a real socket', async () => {
    vi.mocked(Client.prototype.connect).mockRestore()
    vi.mocked(Client.prototype.end).mockRestore()
    const connect = vi.spyOn(Client.prototype, 'connect')
    const ended = vi.fn()
    const emit = Client.prototype.emit
    vi.spyOn(Client.prototype, 'emit').mockImplementation(function (
      this: Client,
      ...args: never[]
    ) {
      if ((args[0] as string) === 'end') ended()
      return (emit as (...a: never[]) => boolean).apply(this, args)
    } as never)
    // A port that was free a moment ago, so nothing listens on it.
    const server = createServer()
    await new Promise<void>(resolve => server.listen(0, resolve))
    const { port } = server.address() as AddressInfo
    await new Promise(resolve => server.close(resolve))

    start(`postgresql://localhost:${port}/fixture`)
    for (let attempts = 1; attempts <= 5; attempts += 1) {
      expect(connect).toHaveBeenCalledTimes(attempts)
      await vi.waitFor(() => expect(ended).toHaveBeenCalledTimes(attempts), { timeout: 5000 })
      await vi.advanceTimersByTimeAsync(RECONNECT_MS)
    }
  })

  it('dials once when a healthy client drops, in every round', async () => {
    start()
    for (let attempts = 1; attempts <= 5; attempts += 1) {
      expect(dialled).toHaveLength(attempts)
      expect(cacheKeepsDecisions(cache)).toBe(false)
      await makeHealthy(newest())
      expect(cacheKeepsDecisions(cache)).toBe(true)

      newest().client.emit('error', new Error('terminated'))
      expect(cacheKeepsDecisions(cache)).toBe(false)
      newest().client.emit('end')
      expect(closed()).toEqual(dialled.map(one => one.client))
      expect(vi.mocked(console.error).mock.calls).toEqual(
        dialled.map(() => [
          '[gfsc] invalidation LISTEN lost (cache bypassed), reconnecting: terminated',
        ])
      )
      await vi.advanceTimersByTimeAsync(RECONNECT_MS)
    }
  })

  // PostgreSQL keeps the connection open when it refuses only the LISTEN.
  it('closes a client whose LISTEN is refused, and logs only that', async () => {
    start()
    newest().connect.give()
    await settle()
    newest().listen!.refuse(new Error('permission denied'))
    await settle()
    expect(closed()).toEqual([newest().client])
    newest().client.emit('end')
    expect(vi.mocked(console.error).mock.calls).toEqual([
      ['[gfsc] invalidation LISTEN failed (cache stays bypassed), retrying: permission denied'],
    ])
  })

  it('ignores late events of an old client while the new one is healthy', async () => {
    start()
    const old = newest()
    await makeHealthy(old)
    old.client.emit('error', new Error('terminated'))
    await vi.advanceTimersByTimeAsync(RECONNECT_MS)
    await makeHealthy(newest())
    const { generation } = cache

    old.client.emit('error', new Error('late'))
    old.client.emit('end')
    old.client.emit('notification', { channel: GFS_INVALIDATE_CHANNEL })
    await vi.advanceTimersByTimeAsync(5 * RECONNECT_MS)
    expect(dialled).toHaveLength(2)
    expect(cacheKeepsDecisions(cache)).toBe(true)
    expect(cache.generation).toBe(generation)

    newest().client.emit('notification', { channel: GFS_INVALIDATE_CHANNEL })
    expect(cache.generation).toBe(generation + 1)
    expect(cache.get(KEY)).toBeUndefined()
  })

  // Without a healthy LISTEN a revocation is not heard, so a kept decision
  // could still allow what was revoked.
  describe('keeps the cache bypassed without a healthy LISTEN', () => {
    it('when an old client gets its answer to LISTEN after the new one dropped', async () => {
      start()
      const old = newest()
      old.connect.give()
      await settle()
      old.client.emit('error', new Error('terminated'))
      await vi.advanceTimersByTimeAsync(RECONNECT_MS)
      await makeHealthy(newest())
      expect(cacheKeepsDecisions(cache)).toBe(true)
      newest().client.emit('error', new Error('terminated'))

      old.listen!.give()
      await settle()
      expect(dialled).toHaveLength(2)
      expect(cacheKeepsDecisions(cache)).toBe(false)
    })

    it('when the connection is lost together with the answer to LISTEN', async () => {
      start()
      newest().connect.give()
      await settle()
      newest().listen!.give()
      newest().client.emit('error', new Error('terminated'))
      await settle()
      expect(cacheKeepsDecisions(cache)).toBe(false)

      await vi.advanceTimersByTimeAsync(RECONNECT_MS)
      expect(dialled).toHaveLength(2)
      await makeHealthy(newest())
      expect(cacheKeepsDecisions(cache)).toBe(true)
    })

    it('when it is stopped before the answer to LISTEN', async () => {
      start()
      newest().connect.give()
      await settle()
      await invalidation!.stop()
      newest().listen!.give()
      await settle()
      expect(cacheKeepsDecisions(cache)).toBe(false)
    })

    it('when it is stopped while it is healthy, before the client has ended', async () => {
      start()
      await makeHealthy(newest())
      expect(cacheKeepsDecisions(cache)).toBe(true)
      await invalidation!.stop()
      expect(cacheKeepsDecisions(cache)).toBe(false)
    })
  })

  describe('dials nothing after stop()', () => {
    it('while the timer of the next attempt waits', async () => {
      start()
      newest().connect.refuse(REFUSED)
      await settle()
      expect(vi.getTimerCount()).toBe(1)
      await invalidation!.stop()
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(5 * RECONNECT_MS)
      expect(dialled).toHaveLength(1)
    })

    it('when the stopped client ends or its start is rejected', async () => {
      start()
      await invalidation!.stop()
      newest().connect.refuse(new Error('Connection terminated'))
      newest().client.emit('end')
      await vi.advanceTimersByTimeAsync(5 * RECONNECT_MS)
      expect(Client.prototype.end).toHaveBeenCalled()
      expect(dialled).toHaveLength(1)
      expect(console.error).not.toHaveBeenCalled()
    })
  })
})
