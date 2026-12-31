import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Request, Response } from 'express'
import { EventEmitter } from 'node:events'
import {
  AUTHORIZATION_RECHECK_MS,
  BACKPRESSURE_TIMEOUT_MS,
  closeActiveEntityChangeStreams,
  streamEntityChanges,
} from '../src/routes/entityChangeStream.js'

/**
 * How long the feed of Control UI can outlive its administrator when the client
 * is slow or takes nothing, on a virtual clock. The same with a real connection
 * is in entityChangeStream.canonicalAdmin.realPostgres.integration.test.ts.
 */

const CURSOR = 'd119f895-1ef8-4e73-8f08-f9754919682a'

const feed = vi.hoisted(() => ({
  readEntityChangeCheckpoint: vi.fn(),
  subscribeEntityChangeFeedWake: vi.fn(() => () => {}),
  isEntityChangeCursor: vi.fn(),
}))
const config = vi.hoisted(() => ({
  entityChangeStreamHeartbeatMs: 20_000,
  entityChangeStreamMaxLifetimeMs: 600_000,
  entityChangeStreamPollMs: 1_000,
  entityChangeStreamMaxConnections: 100,
  entityChangeStreamMaxConnectionsPerPrincipal: 1,
}))
vi.mock('../src/config.js', () => ({ config }))
vi.mock('../src/services/entityChangeService.js', () => feed)
vi.mock('../src/observability/logger.js', () => ({
  rootLogger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) },
}))

/**
 * A response whose client needs `takesMs` for what is written, or never takes
 * it. While it has room, a write does not wait for the client.
 */
class FakeResponse extends EventEmitter {
  statusCode = 200
  headersSent = false
  destroyed = false
  writableEnded = false
  writableLength = 0
  frames: Array<{ type: string }> = []
  constructor(
    private readonly takesMs: number,
    private readonly room: boolean
  ) {
    super()
  }
  status(code: number): this {
    this.statusCode = code
    return this
  }
  setHeader(): this {
    return this
  }
  flushHeaders(): void {
    this.headersSent = true
  }
  json(): this {
    return this
  }
  write(frame: string): boolean {
    this.frames.push(JSON.parse(frame) as { type: string })
    if (this.takesMs === 0 || this.room) return true
    if (this.takesMs < Infinity) setTimeout(() => this.emit('drain'), this.takesMs)
    return false
  }
  end(): void {
    this.writableEnded = true
    if (this.takesMs < Infinity) this.destroy()
  }
  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.emit('close')
  }
}

const later = (ms: number) => vi.advanceTimersByTimeAsync(ms)

describe('the feed and a slow client', () => {
  let responses: FakeResponse[] = []

  beforeEach(() => {
    vi.useFakeTimers()
    config.entityChangeStreamPollMs = 1_000
    config.entityChangeStreamHeartbeatMs = 20_000
    somethingChanges(false)
  })
  afterEach(() => {
    closeActiveEntityChangeStreams()
    for (const res of responses.splice(0)) res.destroy()
    vi.useRealTimers()
  })

  function somethingChanges(always: boolean) {
    feed.readEntityChangeCheckpoint.mockResolvedValue({
      resyncRequired: false,
      cursor: CURSOR,
      scopes: always ? ['gfs'] : [],
    })
  }

  async function open(account: {
    member: boolean
    takesMs: number
    room?: boolean
    isAuthorized?: () => Promise<boolean>
  }): Promise<FakeResponse> {
    const req = Object.assign(new EventEmitter(), { query: {}, setTimeout: () => {} })
    const res = new FakeResponse(account.takesMs, account.room ?? false)
    responses.push(res)
    streamEntityChanges(
      req as unknown as Request,
      res as unknown as Response,
      CURSOR,
      account.isAuthorized ?? (async () => true),
      'operator:fixture',
      account.member
    )
    await later(0)
    return res
  }

  it.each(
    [1_000, 5_000].flatMap(pollMs =>
      [1_000, 14_000, 20_000, 60_000].flatMap(heartbeatMs =>
        [false, true].map(changes => ({ pollMs, heartbeatMs, changes }))
      )
    )
  )(
    'the cookie of a member account is checked in time however slow the client is: $pollMs, $heartbeatMs, $changes',
    async ({ pollMs, heartbeatMs, changes }) => {
      config.entityChangeStreamPollMs = pollMs
      config.entityChangeStreamHeartbeatMs = heartbeatMs
      somethingChanges(changes)
      const checks: number[] = []
      const res = await open({
        member: true,
        takesMs: BACKPRESSURE_TIMEOUT_MS - 1,
        isAuthorized: async () => {
          checks.push(Date.now())
          return true
        },
      })
      await later(300_000)
      expect(res.frames.length).toBeGreaterThan(3)
      expect(res.writableEnded).toBe(false)
      const gaps = checks.slice(1).map((at, n) => at - checks[n]!)
      expect(gaps.length).toBeGreaterThan(10)
      expect(Math.max(...gaps)).toBeLessThanOrEqual(AUTHORIZATION_RECHECK_MS + pollMs)
    }
  )

  it.each([{ room: true }, { room: false }])(
    'a member account that takes nothing is cut off, and counts until then: $room',
    async ({ room }) => {
      let administers = true
      const res = await open({
        member: true,
        takesMs: Infinity,
        room,
        isAuthorized: async () => administers,
      })
      administers = false
      await later(AUTHORIZATION_RECHECK_MS)
      expect(res.frames.map(({ type }) => type)).toEqual(['stream.closing'])
      // The time to say that the stream ends is part of the time that is left.
      expect(res.writableEnded).toBe(room)

      await later(BACKPRESSURE_TIMEOUT_MS - 1)
      expect(res.destroyed).toBe(false)
      expect((await open({ member: true, takesMs: 0 })).statusCode).toBe(429)
      await later(1)
      expect(res.destroyed).toBe(true)
      expect((await open({ member: true, takesMs: 0 })).statusCode).toBe(200)
    }
  )

  it('nothing is left behind when a member account has taken the end', async () => {
    const before = vi.getTimerCount()
    const res = await open({ member: true, takesMs: 0 })
    expect(vi.getTimerCount()).toBeGreaterThan(before)
    closeActiveEntityChangeStreams()
    await later(0)
    expect(res.frames.map(({ type }) => type)).toEqual(['stream.closing'])
    expect(res.writableEnded).toBe(true)
    expect(vi.getTimerCount()).toBe(before)
  })

  it.each([
    { member: true, frames: ['stream.closing'] },
    { member: false, frames: ['heartbeat', 'heartbeat', 'heartbeat', 'stream.closing'] },
  ])('only a member account is checked before a heartbeat: $member', async ({ member, frames }) => {
    config.entityChangeStreamHeartbeatMs = 4_000
    let administers = true
    const res = await open({ member, takesMs: 0, isAuthorized: async () => administers })
    administers = false
    await later(AUTHORIZATION_RECHECK_MS)
    expect(res.frames.map(({ type }) => type)).toEqual(frames)
  })

  it('an old account is not cut off, and counts until its stream has ended', async () => {
    let administers = true
    const res = await open({
      member: false,
      takesMs: Infinity,
      isAuthorized: async () => administers,
    })
    administers = false
    await later(AUTHORIZATION_RECHECK_MS + BACKPRESSURE_TIMEOUT_MS)
    expect(res.frames.map(({ type }) => type)).toEqual(['stream.closing'])
    expect(res.writableEnded).toBe(true)
    expect((await open({ member: false, takesMs: 0 })).statusCode).toBe(200)
    await later(60_000)
    expect(res.destroyed).toBe(false)
  })
})
