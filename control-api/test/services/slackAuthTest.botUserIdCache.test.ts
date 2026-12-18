import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import {
  type SlackAuthTestResult,
  type SlackBotUserIdResult,
  createSlackBotUserIdCache,
} from '../../src/services/slackAuthTest.js'

const TTL_MS = 600_000
const START = new Date('2026-12-03T10:00:00.000Z')

function userIdOf(token: string): string {
  return `U-${token}`
}

/** An injected `auth.test` that answers every token with its own user id. */
function countingAuthTest() {
  const calls: string[] = []
  const authTest = async (token: string): Promise<SlackAuthTestResult> => {
    calls.push(token)
    return { ok: true, userId: userIdOf(token), teamId: 'T0FIXTURE1' }
  }
  return { calls, authTest }
}

describe('createSlackBotUserIdCache', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(START)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('keeps at most maxEntries', async () => {
    const { calls, authTest } = countingAuthTest()
    const cache = createSlackBotUserIdCache({ ttlMs: TTL_MS, maxEntries: 2, authTest })

    for (const token of ['t1', 't2', 't3']) {
      expect(await cache.resolve(token)).toEqual({ ok: true, userId: userIdOf(token) })
    }
    expect(calls).toEqual(['t1', 't2', 't3'])

    // t1 was the oldest and was dropped when t3 was stored; t3 is still kept.
    expect(await cache.resolve('t3')).toEqual({ ok: true, userId: userIdOf('t3') })
    expect(calls).toEqual(['t1', 't2', 't3'])
    expect(await cache.resolve('t1')).toEqual({ ok: true, userId: userIdOf('t1') })
    expect(calls).toEqual(['t1', 't2', 't3', 't1'])
  })

  it('expired entries are dropped on insert', async () => {
    const { calls, authTest } = countingAuthTest()
    const cache = createSlackBotUserIdCache({ ttlMs: TTL_MS, maxEntries: 2, authTest })

    await cache.resolve('t1')
    vi.setSystemTime(START.getTime() + TTL_MS / 2)
    await cache.resolve('t2')
    // t1 expires; t2 is still fresh.
    vi.setSystemTime(START.getTime() + TTL_MS)
    await cache.resolve('t3')
    expect(calls).toEqual(['t1', 't2', 't3'])

    // Dropping the expired t1 made room: t2 was not evicted for t3.
    expect(await cache.resolve('t2')).toEqual({ ok: true, userId: userIdOf('t2') })
    expect(calls).toEqual(['t1', 't2', 't3'])
    // The expired token is fetched again.
    expect(await cache.resolve('t1')).toEqual({ ok: true, userId: userIdOf('t1') })
    expect(calls).toEqual(['t1', 't2', 't3', 't1'])
    // An entry that expires while it is still kept is not served either.
    vi.setSystemTime(START.getTime() + 2 * TTL_MS)
    expect(await cache.resolve('t3')).toEqual({ ok: true, userId: userIdOf('t3') })
    expect(calls).toEqual(['t1', 't2', 't3', 't1', 't3'])
  })

  // Concurrent-state model. The one gap is the await of `authTest`: the
  // scheduler decides when each call answers, so resolves of the same token
  // overlap, a failure can land after a success, and time can pass while a
  // call is in flight. The provider answer of a token flips between ok and a
  // failure. Invariants are checked when every resolve has returned.
  const TOKENS = ['ta', 'tb', 'tc']
  const coverage = { concurrentMisses: 0, failureAfterStoredSuccess: 0, expiries: 0 }

  type Real = {
    s: fc.Scheduler
    cache: ReturnType<typeof createSlackBotUserIdCache>
    maxEntries: number
    providerOk: Map<string, boolean>
    inFlight: Map<string, number>
    calls: number
    /** Time of the latest successful answer per token, as the cache stores it. */
    latestOkAt: Map<string, number>
    everOk: Set<string>
    pending: Promise<void>[]
    violations: string[]
    probing: boolean
  }

  function freshByModel(real: Real, token: string, now: number): boolean {
    const at = real.latestOkAt.get(token)
    return at !== undefined && at + TTL_MS > now
  }

  function checkResult(real: Real, token: string, result: SlackBotUserIdResult): void {
    if (!result.ok) return
    if (result.userId !== userIdOf(token)) {
      real.violations.push(`${token} resolved to ${result.userId}`)
    }
    if (!real.everOk.has(token)) {
      real.violations.push(`${token} resolved ok although every auth.test call failed`)
    }
  }

  /**
   * At rest: a pass over every token with an `authTest` that fails without
   * touching the cache. A failure never stores or evicts, so the tokens that
   * still answer ok are exactly the fresh entries.
   */
  async function probeAtRest(real: Real): Promise<void> {
    const now = Date.now()
    real.probing = true
    let fresh = 0
    for (const token of TOKENS) {
      const result = await real.cache.resolve(token)
      checkResult(real, token, result)
      if (result.ok) fresh += 1
      if (!result.ok && real.maxEntries >= TOKENS.length && freshByModel(real, token, now)) {
        real.violations.push(`${token} has a fresh successful read but is not cached`)
      }
    }
    real.probing = false
    if (fresh > real.maxEntries) {
      real.violations.push(`${fresh} fresh entries exceed maxEntries ${real.maxEntries}`)
    }
  }

  class ResolveCommand implements fc.AsyncCommand<object, Real> {
    constructor(readonly token: string) {}
    check() {
      return true
    }
    async run(_model: object, real: Real) {
      const now = Date.now()
      const callsBefore = real.calls
      const started = real.cache.resolve(this.token)
      const called = real.calls > callsBefore
      if (!called && !freshByModel(real, this.token, now)) {
        real.violations.push(`${this.token} served without auth.test after its entry expired`)
      }
      if (called && real.latestOkAt.has(this.token) && !freshByModel(real, this.token, now)) {
        coverage.expiries += 1
      }
      // Without eviction, a fresh successful read must be served from the cache.
      if (called && real.maxEntries >= TOKENS.length && freshByModel(real, this.token, now)) {
        real.violations.push(`${this.token} called auth.test while a fresh entry exists`)
      }
      real.pending.push(
        started.then(
          result => checkResult(real, this.token, result),
          err => {
            real.violations.push(`${this.token} rejected: ${String(err)}`)
          }
        )
      )
    }
    toString() {
      return `resolve(${this.token})`
    }
  }

  class AdvanceCommand implements fc.AsyncCommand<object, Real> {
    constructor(readonly ms: number) {}
    check() {
      return true
    }
    async run() {
      vi.setSystemTime(Date.now() + this.ms)
    }
    toString() {
      return `advance(${this.ms})`
    }
  }

  class FlipCommand implements fc.AsyncCommand<object, Real> {
    constructor(readonly token: string) {}
    check() {
      return true
    }
    async run(_model: object, real: Real) {
      real.providerOk.set(this.token, !real.providerOk.get(this.token))
    }
    toString() {
      return `flip(${this.token})`
    }
  }

  class AnswerOneCommand implements fc.AsyncCommand<object, Real> {
    check(_model: Readonly<object>) {
      return true
    }
    async run(_model: object, real: Real) {
      if (real.s.count() > 0) await real.s.waitOne()
      // Let the released answer reach the cache before the next command.
      await new Promise(resolve => setImmediate(resolve))
    }
    toString() {
      return 'answerOne'
    }
  }

  class SettleCommand implements fc.AsyncCommand<object, Real> {
    check() {
      return true
    }
    async run(_model: object, real: Real) {
      while (real.s.count() > 0) await real.s.waitAll()
      await Promise.all(real.pending.splice(0))
      await probeAtRest(real)
    }
    toString() {
      return 'settle'
    }
  }

  it('decides only from successful reads of the same token, under any order of provider answers', async () => {
    const token = fc.constantFrom(...TOKENS)
    const commands = [
      token.map(t => new ResolveCommand(t)),
      fc.constantFrom(1, TTL_MS / 2, TTL_MS - 1, TTL_MS).map(ms => new AdvanceCommand(ms)),
      token.map(t => new FlipCommand(t)),
      fc.constant(new AnswerOneCommand()),
      fc.constant(new SettleCommand()),
    ]
    let runs = 0

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.integer({ min: 1, max: TOKENS.length }),
        fc.commands(commands, { size: '+1' }),
        async (s, maxEntries, cmds) => {
          vi.setSystemTime(START)
          const real: Real = {
            s,
            cache: undefined as never,
            maxEntries,
            providerOk: new Map(TOKENS.map(t => [t, true])),
            inFlight: new Map(),
            calls: 0,
            latestOkAt: new Map(),
            everOk: new Set(),
            pending: [],
            violations: [],
            probing: false,
          }
          real.cache = createSlackBotUserIdCache({
            ttlMs: TTL_MS,
            maxEntries,
            authTest: async (botToken: string): Promise<SlackAuthTestResult> => {
              if (real.probing) return { ok: false, providerError: 'probe' }
              real.calls += 1
              const inFlight = real.inFlight.get(botToken) ?? 0
              if (inFlight > 0) coverage.concurrentMisses += 1
              real.inFlight.set(botToken, inFlight + 1)
              const answer: SlackAuthTestResult = real.providerOk.get(botToken)
                ? { ok: true, userId: userIdOf(botToken), teamId: 'T0FIXTURE1' }
                : { ok: false, providerError: 'invalid_auth' }
              const released = await s.schedule(Promise.resolve(answer), `authTest(${botToken})`)
              real.inFlight.set(botToken, (real.inFlight.get(botToken) ?? 1) - 1)
              if (released.ok) {
                real.everOk.add(botToken)
                real.latestOkAt.set(
                  botToken,
                  Math.max(real.latestOkAt.get(botToken) ?? 0, Date.now())
                )
              } else if (freshByModel(real, botToken, Date.now())) {
                coverage.failureAfterStoredSuccess += 1
              }
              return released
            },
          })

          await fc.asyncModelRun(() => ({ model: {}, real }), cmds)
          while (s.count() > 0) await s.waitAll()
          await Promise.all(real.pending.splice(0))
          await probeAtRest(real)
          runs += 1
          expect(real.violations).toEqual([])
        }
      ),
      { numRuns: 300 }
    )

    expect(runs).toBeGreaterThanOrEqual(300)
    expect(coverage.concurrentMisses).toBeGreaterThan(0)
    expect(coverage.failureAfterStoredSuccess).toBeGreaterThan(0)
    expect(coverage.expiries).toBeGreaterThan(0)
  })
})
