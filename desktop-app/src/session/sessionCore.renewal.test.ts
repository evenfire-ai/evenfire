import { describe, expect, it } from 'vitest'
import {
  KIB,
  MIB,
  MIN,
  SessionScenario,
  flush,
  outcomeOf,
} from '../../testSupport/session/sessionScenario.js'
import { restBaseUrlOf } from '../../testSupport/session/simNetwork.js'
import { signJwt, testSessionToken } from '../../testSupport/sessionTokens.js'
import { RenewalHold } from './sessionRenewal.js'

const signedIn = SessionScenario.signedIn
const LIFE = 60 * MIN
const ENVIRONMENT = { envKey: 'env-0', restBaseUrl: restBaseUrlOf(0) }

describe('the deadline', () => {
  it('renews once, saves the new token and tells nobody that the session changed', async () => {
    const s = await signedIn()
    const old = s.credential
    await s.toDeadline(-1)
    await s.world.settle()
    expect(s.count('renew')).toBe(0)
    await s.world.run(2_000)
    expect(s.count('renew')).toBe(1)
    expect(s.credential.jti).not.toBe(old.jti)
    expect(s.credential.sid).toBe(old.sid)
    expect(s.world.store.slots[0]).toBe(s.credential.token)
    expect(s.desktop.ended).toEqual([])
    expect(s.desktop.states).toEqual([])
    expect(s.oracle.atTheEnd()).toEqual([])
  })

  it('looks at the clock every 5 min without taking the commit queue', async () => {
    const s = await signedIn()
    const looks = () => s.world.clock.pendingTimers().map(t => t.at - s.world.clock.monoNow())
    for (let passed = 5; passed <= 50; passed += 5) {
      await s.world.run(5 * MIN)
      expect(looks()).toEqual([Math.min(5, 54 - passed) * MIN])
    }
    expect(s.desktop.coreSections).toEqual([])
    s.world.logout()
    await s.world.settle()
    expect(looks()).toEqual([])
  })

  it('gives a request the new token only once it is saved', async () => {
    const s = await signedIn()
    s.world.store.slowMs = 30_000
    await s.toDeadline(5_000)
    const sent = outcomeOf(s.desktop.send())
    await s.world.advance(20_000)
    expect(s.world.store.waitsForKeychain).toBe(true)
    expect(s.count('protected')).toBe(0)
    await s.world.run(10_000)
    expect(sent.value).toBe('ok')
    expect(s.requests('protected')[0]!.jti).toBe(s.credential.jti)
  })

  it('goes on with the new token when it cannot be saved, and stays armed', async () => {
    const s = await signedIn()
    const old = s.credential
    s.world.store.failing.save = true
    await s.toDeadline(5_000)
    await s.world.settle()
    expect(s.credential.jti).not.toBe(old.jti)
    expect(s.world.store.slots[0]).toBeNull()
    expect(s.desktop.events.map(e => e.type)).toEqual(['renewal', 'persistFailed'])
    s.world.store.failing.save = false
    await s.toDeadline(5_000)
    await s.world.settle()
    expect(s.count('renew')).toBe(2)
    expect(s.world.store.slots[0]).toBe(s.credential.token)
    expect(s.oracle.atTheEnd()).toEqual([])
  })

  for (const behind of [10, 60, 120, 180])
    it(`follows a clock ${behind} min behind that is corrected afterwards`, async () => {
      const s = new SessionScenario()
      s.world.skew(-behind * MIN)
      s.world.login('u1')
      await s.world.run(10_000)
      s.world.skew(behind * MIN)
      await s.world.run(53 * MIN)
      expect(s.count('renew')).toBe(0)
      await s.world.run(6 * MIN)
      expect(s.count('renew')).toBe(1)
      expect(s.oracle.atTheEnd()).toEqual([])
      expect(s.oracle.names()).toEqual([])
    })

  for (const ahead of [50, 55, 60, 120])
    it(`does not renew in a loop with the clock ${ahead} min ahead`, async () => {
      const s = new SessionScenario()
      s.world.skew(ahead * MIN)
      s.world.login('u1')
      await s.world.run(2_000)
      const before = s.count('renew')
      await s.world.run(MIN)
      expect(s.count('renew') - before).toBeLessThanOrEqual(3)
      expect(s.oracle.atRest()).toEqual([])
    })

  it('does not renew within those 30 s either when a large body ends', async () => {
    const s = new SessionScenario()
    s.world.skew(58 * MIN)
    s.world.login('u1')
    await s.world.settle()
    const before = s.count('renew')
    const sent = outcomeOf(s.desktop.send({ bodyBytes: 300 * KIB, bytesPerSecond: 60_000 }))
    await flush()
    s.world.wake() // past the deadline already: the body puts the renewal off
    await s.world.run(10_000)
    expect(sent.value).toBe('ok')
    expect(s.count('renew')).toBe(before)
    await s.world.run(25_000)
    expect(s.count('renew')).toBe(before + 1)
  })

  it('counts those 30 s from the answer: a token that expired while it was saved is renewed at once', async () => {
    const s = await signedIn()
    await s.toDeadline(-1_000)
    s.world.store.slowMs = 70 * MIN
    await s.world.advance(70 * MIN + 3_000)
    s.world.store.slowMs = 0
    await s.world.advance(3_000)
    expect(s.count('renew')).toBe(2)
    expect(s.oracle.atRest()).toEqual([])
  })

  it('does not wait those 30 s after a sign-in answered an hour late', async () => {
    const s = new SessionScenario()
    s.world.network.stallNext = { route: 'login', leg: 'response' }
    s.world.login('u1')
    await s.world.advance(LIFE + 12_000)
    await s.world.settle()
    expect(s.desktop.installed.map(i => i.via)).toEqual(['login', 'renewal'])
    expect(s.oracle.atRest()).toEqual([])
  })

  it('is not lost when it joins a renewal that ends without renewing', async () => {
    const s = await signedIn()
    await s.toDeadline(-1_000)
    const release = await s.holdQueue()
    // A use asks to renew while the clock is ahead; by its turn the token is no longer expired.
    s.world.skew(50 * MIN)
    void s.desktop.send()
    await flush()
    s.world.skew(-50 * MIN)
    await s.world.advance(2_000)
    release()
    await s.world.run(10_000)
    expect(s.desktop.episodes.map(e => e.trigger)).toEqual(['deadline'])
    expect(s.oracle.atRest()).toEqual([])
  })
})

describe('waking up', () => {
  it('renews an expired token before anything concludes from it', async () => {
    const s = await signedIn()
    s.desktop.startWatch()
    s.desktop.startNotifications()
    await s.world.settle()
    const { sid } = s.credential
    await s.world.sleep(2 * 60 * MIN)
    s.world.wake()
    void s.desktop.send()
    await s.world.run(30_000)
    expect(s.count('renew')).toBe(1)
    expect(s.requests('protected').map(l => l.status)).toEqual([200])
    expect(s.credential.sid).toBe(sid)
    expect(s.count('me')).toBe(0)
    expect(s.oracle.atTheEnd()).toEqual([])
  })

  it('looks again after a renewal that began before the machine slept', async () => {
    const s = await signedIn()
    await s.world.sleep(2 * 60 * MIN)
    s.world.wake()
    await flush()
    await s.scheduler.release('renew#2:request')
    await s.scheduler.release('renew#2:response') // the new token is being saved
    await s.world.sleep(2 * 60 * MIN)
    s.world.wake()
    await s.world.settle()
    expect(s.count('renew')).toBe(2)
    expect(s.oracle.atRest()).toEqual([])
  })

  it('without network suspends the session and keeps it; it comes back by itself', async () => {
    const s = await signedIn()
    const { token, sid } = s.credential
    await s.world.sleep(70 * MIN)
    s.world.network.down = true
    s.world.wake()
    await s.world.run(10_000)
    const sent = outcomeOf(s.desktop.send())
    await s.world.settle()
    expect(sent.value).toBe('suspended')
    expect(s.credential.token).toBe(token)
    expect(s.world.store.slots[0]).toBe(token)
    expect(s.core.renewalState).toBe('unrenewed')
    s.world.network.down = false
    await s.world.run(5 * MIN + 5_000)
    expect(s.credential.sid).toBe(sid)
    expect(s.desktop.states.map(x => x.state)).toEqual(['unrenewed', 'ok'])
    expect(s.desktop.ended).toEqual([])
    expect(s.oracle.atTheEnd()).toEqual([])
  })

  it('recovers a suspended session although the clock was set back and the token looks fresh', async () => {
    const s = await signedIn()
    s.world.fault({ databaseDown: true })
    await s.world.advanceTo(s.credential.expiresAtMs, 12_000)
    s.world.skew(-20 * MIN)
    await s.world.settle()
    expect(s.core.renewalState).toBe('unrenewed')
    s.world.fault({ databaseDown: false })
    await s.world.run(5 * MIN + 10_000)
    expect(s.core.renewalState).toBe('ok')
    expect(s.oracle.recoveredAlone()).toEqual([])
  })
})

describe('a suspended session', () => {
  it('leaves nothing to the one that follows it', async () => {
    const s = await signedIn()
    s.world.fault({ databaseDown: true })
    await s.world.advanceTo(s.credential.expiresAtMs, 12_000)
    await s.world.settle()
    expect(s.core.renewalState).toBe('unrenewed')
    s.world.fault({ databaseDown: false })
    s.world.login('u2')
    await s.world.settle()
    expect(s.core.renewalState).toBe('ok')
    const sent = outcomeOf(s.desktop.send())
    await s.world.settle()
    expect(sent.value).toBe('ok')
    expect(s.count('renew')).toBeLessThan(6)
  })

  it('is renewed over a large body, also with the clock set back', async () => {
    const s = await signedIn()
    void s.desktop.send({ bodyBytes: 16 * MIB, bytesPerSecond: 3_000 }) // an hour and a half
    s.world.fault({ databaseDown: true })
    await s.world.advanceTo(s.credential.expiresAtMs, 12_000)
    await s.world.settle()
    s.world.skew(-20 * MIN)
    s.world.fault({ databaseDown: false })
    await s.world.run(5 * MIN + 10_000)
    expect(s.requests('protected')[0]!.endedAt).toBeUndefined()
    expect(s.core.renewalState).toBe('ok')
  })
})

describe('a renewal that fails minutes before the expiry', () => {
  it('stops no request and tells nothing: the token is still good', async () => {
    const s = await signedIn()
    s.world.fault({ databaseDown: true })
    await s.toDeadline(5_000)
    await s.world.settle()
    s.world.fault({ databaseDown: false })
    const sent = outcomeOf(s.desktop.send())
    await s.world.settle()
    expect(s.requests('renew').map(l => l.status)).toEqual([503])
    expect(sent.value).toBe('ok')
    expect(s.desktop.states).toEqual([])
    expect(s.oracle.atRest()).toEqual([])
  })
})

describe('an attempt without a useful answer', () => {
  it('is repeated in time: a rotation whose answer got lost gives the same new token', async () => {
    const s = await signedIn()
    await s.toDeadline(-1)
    s.world.network.stallNext = { route: 'renew', leg: 'response' }
    await s.world.advance(1_500)
    // The server checks the token of this body about 10 s after it leaves.
    void s.desktop.send({ bodyBytes: 4 * MIB, bytesPerSecond: 105_000 })
    await s.world.advance(MIN)
    await s.world.settle()
    expect(s.count('renew')).toBe(2)
    expect(s.requests('protected')[0]!.jti).toBe(s.credential.jti)
    expect(s.reuses).toEqual([])
    expect(s.oracle.atTheEnd()).toEqual([])
  })

  for (const [name, fault] of [
    ['a 500', { controlApiDown: true }],
    ['a 503 with Retry-After', { databaseDown: true }],
  ] as const)
    it(`is repeated after ${name} when an earlier one may have renewed`, async () => {
      const s = await signedIn({ maxLatencyMs: 200 })
      await s.toDeadline(-1)
      s.world.network.stallNext = { route: 'renew', leg: 'request' }
      await s.world.advance(2)
      s.world.fault(fault)
      await s.world.advance(4_300) // the first attempt is given up and the second one fails
      s.world.fault({ controlApiDown: false, databaseDown: false })
      await s.scheduler.release('renew#2:request') // the first one arrives and renews
      await s.world.run(35_000)
      expect(s.count('renew')).toBe(3)
      expect(s.reuses).toEqual([])
      expect(s.oracle.atTheEnd()).toEqual([])
    })

  it('is repeated after a 503 with Retry-After when the connection of an earlier one broke', async () => {
    const s = await signedIn()
    await s.toDeadline()
    await s.scheduler.release('renew#2:request') // renewed, and its answer is lost
    s.world.network.dropConnections()
    await s.scheduler.release('renew#2:response')
    s.world.fault({ databaseDown: true })
    await s.world.advance(500)
    await s.scheduler.release('renew#3:request')
    s.world.fault({ databaseDown: false })
    await s.world.run(35_000)
    expect(s.requests('renew').map(l => l.status)).toEqual([200, 503, 200])
    expect(s.reuses).toEqual([])
    expect(s.oracle.atTheEnd()).toEqual([])
  })

  it('leaves a pause before the next one', async () => {
    const s = await signedIn()
    s.world.fault({ controlApiDown: true })
    await s.toDeadline(5_000)
    await s.world.settle()
    const sent = s.requests('renew')
    expect(sent.length).toBeGreaterThan(1)
    for (const [i, r] of sent.slice(1).entries())
      expect(r.dispatchedAt - sent[i]!.answeredAt!).toBe(500)
  })

  it('is not repeated after a 503 with Retry-After when nothing may have renewed', async () => {
    const s = await signedIn()
    s.world.fault({ databaseDown: true })
    await s.toDeadline(5_000)
    await s.world.settle()
    expect(s.requests('renew').map(l => [l.status, l.retryAfterMs])).toEqual([[503, 2_000]])
  })

  it('is given up after 4 s, and no attempt leaves once the server may refuse the old token', async () => {
    const s = await signedIn()
    await s.toDeadline(-1)
    for (let passed = 0; passed < 20_000; passed += 100) {
      s.world.network.stallNext = { route: 'renew', leg: 'request' }
      await s.world.advance(100)
    }
    const sent = s.requests('renew')
    expect(sent.map(l => l.dispatchedAt - sent[0]!.dispatchedAt)).toEqual([0, 4_000])
    expect(sent.map(l => l.answeredAt)).toEqual([undefined, undefined])
  })

  it('is not repeated after a sleep that outlasted the overlap', async () => {
    const s = await signedIn()
    await s.toDeadline(1_600) // the server has renewed; its answer is on its way
    await s.world.sleep(30 * MIN)
    s.world.wake()
    await s.world.advance(4_900)
    expect(s.count('renew')).toBe(1)
  })

  it('is a failure when it brings the token of another session or something else', async () => {
    for (const brought of ['another session', 'another user', 'not a token']) {
      const s = await signedIn()
      const old = s.credential
      const [server] = s.world.network.servers
      const { sid, sv } = old
      const token =
        brought === 'another session'
          ? server.issue('u1')
          : brought === 'another user'
            ? testSessionToken('stranger', { userId: 'u2', sid, sv })
            : brought
      server.renew = () => ({ status: 200, body: { token }, headers: {} })
      const saved = outcomeOf(s.core.recoverInCommit(old, ENVIRONMENT, true))
      await s.world.settle()
      expect(saved.value).toEqual({ kind: 'inconclusive' })
      await s.world.advance(31_000)
      s.desktop.events.length = 0
      await s.toDeadline(5_000)
      await s.world.settle()
      expect(s.credential.token).toBe(old.token)
      expect(s.world.store.slots[0]).toBe(old.token)
      expect(s.desktop.events).toEqual([expect.objectContaining({ outcome: 'failed' })])
    }
  })
})

describe('after a renewal without a new token', () => {
  it('waits 30 s, then twice as long each time and never more than 5 min', async () => {
    const s = await signedIn()
    s.world.fault({ databaseDown: true })
    await s.toDeadline()
    for (let i = 0; i < 400; i += 1) {
      if (i % 5 === 0) void s.desktop.send()
      if (i % 7 === 0) s.world.wake()
      await s.world.advance(5_000)
    }
    const ended = s.desktop.episodes.map(e => e.endedAt!)
    const waits = s.desktop.episodes.slice(1).map((e, i) => e.startedAt - ended[i]!)
    const steps = [30, 60, 120, 240, 300, 300]
    expect(waits.length).toBeGreaterThanOrEqual(steps.length)
    for (const [i, step] of steps.entries()) {
      // The expiry is a deadline too, but it does not shorten a wait.
      expect(waits[i]).toBeGreaterThanOrEqual(step * 1000)
      expect(waits[i]).toBeLessThan((step + 10) * 1000)
    }
    expect(s.oracle.atRest()).toEqual([])
  })

  it('starts again from 30 s in another session', async () => {
    const s = await signedIn()
    s.world.fault({ databaseDown: true })
    await s.toDeadline()
    await s.world.run(30 * MIN)
    s.world.fault({ databaseDown: false })
    s.world.logout()
    await s.world.settle()
    s.world.login('u2')
    await s.world.settle()
    s.world.fault({ databaseDown: true })
    const before = s.count('renew')
    await s.toDeadline(3_000)
    await s.world.run(33_000)
    expect(s.count('renew') - before).toBe(2)
  })

  it('waits what the server asks for when that is longer', async () => {
    const s = await signedIn()
    const [server] = s.world.network.servers
    server.renew = () => ({ status: 503, body: {}, headers: { 'retry-after': '100' } })
    await s.toDeadline()
    await s.world.run(3 * MIN)
    const [first, second] = s.requests('renew')
    expect(second!.dispatchedAt - first!.dispatchedAt).toBeGreaterThanOrEqual(100_000)
  })

  it('never waits more than 5 min for a `Retry-After`, nor heeds one that is not a time', async () => {
    const [step, cap] = [30_000, 5 * MIN]
    for (const [asked, waited] of [
      ['600', cap],
      ['1000000000', cap],
      ['Infinity', step],
      ['soon', step],
      ['-5', step],
    ] as const) {
      const s = await signedIn()
      const [server] = s.world.network.servers
      server.renew = () => ({ status: 503, body: {}, headers: { 'retry-after': asked } })
      await s.toDeadline()
      await s.world.run(6 * MIN)
      expect(s.desktop.episodes.length).toBeGreaterThan(1)
      const [first, second] = s.desktop.episodes
      const wait = second!.startedAt - first!.endedAt!
      // Without a time to wait it is any other 5xx, which is asked again at once.
      expect(first!.attempts.length > 1).toBe(waited !== cap)
      expect(s.oracle.atRest()).toEqual([])
      expect(wait).toBeGreaterThanOrEqual(waited)
      expect(wait).toBeLessThan(waited + 2_000)
    }
  })

  it('goes on from the same step after a server that asks for a newer app', async () => {
    const s = await signedIn()
    s.world.fault({ databaseDown: true })
    await s.toDeadline()
    await s.world.run(31_000)
    s.world.fault({ databaseDown: false, minimumVersion: true })
    await s.world.run(62_000)
    s.world.fault({ databaseDown: true, minimumVersion: false })
    await s.world.run(12 * MIN)
    const sent = s.requests('renew')
    expect(sent.slice(0, 4).map(l => l.status)).toEqual([503, 503, 426, 503])
    // 30 s and 60 s came before the 426, so 120 s come after it.
    expect(sent[4]!.dispatchedAt - sent[3]!.answeredAt!).toBeGreaterThanOrEqual(120_000)
  })

  it('a clock set back does not lengthen the wait, and one set forward ends it', async () => {
    for (const [jump, waited] of [
      [-20_000, 30_000],
      [20_000, 10_000],
    ] as const) {
      const s = await signedIn()
      s.world.fault({ databaseDown: true })
      await s.toDeadline()
      await s.world.settle()
      s.world.fault({ databaseDown: false })
      s.world.skew(jump)
      const wake = async (ms: number) => {
        await s.world.advance(ms)
        s.world.wake()
        await s.world.settle()
      }
      await wake(waited - 2_000)
      expect(s.count('renew')).toBe(1)
      await wake(2_500)
      expect(s.count('renew')).toBe(2)
    }
  })

  it('tries again later, never in the same instant, when a fraction of a millisecond is left', () => {
    let wall = Date.UTC(2026, 11, 22, 12)
    let monotonic = 0
    const hold = new RenewalHold({
      now: () => wall,
      monotonic: () => monotonic,
      setTimeout: () => null,
      clearTimeout: () => undefined,
    })
    hold.start('sid', { kind: 'unanswered', answered: false })
    wall -= 10_000 // only the monotonic clock ends the wait now
    monotonic = 30_000 - 0.00003
    expect(hold.leftMs('sid')).toBeGreaterThan(0)
    expect(wall + hold.nextTryMs('sid')).toBeGreaterThan(wall)
  })

  it('a refused renewal is asked again although the policy came back while `/me` was answering', async () => {
    const s = await signedIn()
    s.world.fault({ policyOff: 'issuance' })
    s.world.network.stallNext = { route: 'me', leg: 'request' }
    await s.world.sleep(LIFE + 200)
    s.world.wake()
    // The expiry finds `/me` still unanswered. Nothing else asks for a renewal afterwards.
    await s.world.advance(20_000)
    expect(s.count('me')).toBe(1)
    expect(s.core.renewalState).toBe('unrenewed')
    expect(s.oracle.atRest()).toEqual([])
  })
})

describe('after a renewal that nobody answered', () => {
  const tryIsOver = async (s: SessionScenario) => {
    while (s.desktop.renewing) await s.world.advance(100)
  }
  /** The token expired in a sleep, and `ms` have passed since the first try without network. */
  async function offline(ms = 0) {
    const s = await signedIn()
    await s.world.sleep(LIFE + MIN)
    s.world.network.down = true
    s.world.wake()
    await flush()
    await tryIsOver(s)
    await s.world.advance(ms)
    return s
  }
  const answerTo = async (s: SessionScenario) => {
    const sent = outcomeOf(s.desktop.send())
    await s.world.settle()
    return sent.value
  }
  const startsOf = (s: SessionScenario) => s.desktop.episodes.map(e => e.startedAt)
  const waitsOf = (s: SessionScenario) =>
    s.desktop.episodes.slice(1).map((e, i) => e.startedAt - s.desktop.episodes[i]!.endedAt!)

  it.each([
    ['a request', (s: SessionScenario) => void s.desktop.send()],
    ['waking up', (s: SessionScenario) => s.world.wake()],
  ])('the network is back and %s brings the session back', async (_what, act) => {
    const s = await offline(12 * MIN)
    expect(s.core.renewalState).toBe('unrenewed')
    s.world.network.down = false
    act(s)
    await s.world.settle()
    expect(s.core.renewalState).toBe('ok')
    expect(await answerTo(s)).toBe('ok')
    expect(s.oracle.atTheEnd()).toEqual([])
  })

  it('the request that asks for it waits, and the ones behind it join', async () => {
    const s = await offline(12 * MIN)
    s.world.network.down = false
    const before = s.count('renew')
    const sent = [s.desktop.send(), s.desktop.send(), s.desktop.send()].map(outcomeOf)
    await s.world.settle()
    expect(sent.map(o => o.value)).toEqual(['ok', 'ok', 'ok'])
    expect(s.count('renew') - before).toBe(1)
  })

  it('whoever insists tries every 5 s, and moves neither the end of the wait nor the next one', async () => {
    const quiet = await offline()
    const insisted = await offline()
    const [first] = startsOf(insisted)
    for (let i = 0; i < 130; i += 1) {
      void insisted.desktop.send()
      await Promise.all([insisted.world.advance(1_000), quiet.world.advance(1_000)])
    }
    await insisted.world.settle()
    expect(Math.min(...waitsOf(insisted))).toBeGreaterThanOrEqual(5_000)
    expect(insisted.desktop.episodes.filter(e => e.trigger === 'use').length).toBeGreaterThan(5)
    // As for a session that nobody uses, but for the 5 s after a try of that moment.
    const byDeadline = (s: SessionScenario) =>
      s.desktop.episodes.filter(e => e.trigger === 'deadline').map(e => e.startedAt)
    const [expected, got] = [byDeadline(quiet), byDeadline(insisted)].map(starts =>
      starts.map(at => at - first!).filter(at => at > 0)
    )
    expect(expected!.length).toBe(2)
    expect(got!.length).toBe(2)
    for (const [i, at] of got!.entries()) {
      expect(at).toBeGreaterThanOrEqual(expected![i]! - 1_000)
      expect(at).toBeLessThan(expected![i]! + 25_000)
    }
    expect(insisted.oracle.atRest()).toEqual([])
  })

  it.each([
    ['ends 2 s before the end of the wait', 30_000 - 2_000, false],
    ['is still trying when the wait ends', 30_000 - 1_000, true],
  ])('a try that %s puts the deadline 5 s after it, no more', async (_what, endsAt, overtaken) => {
    const s = await offline()
    const [first] = s.desktop.episodes
    // Without a network a try lasts always the same.
    const lasts = first!.endedAt! - first!.startedAt
    await s.world.advance(overtaken ? endsAt : endsAt - lasts)
    void s.desktop.send()
    await flush()
    await tryIsOver(s)
    const early = s.desktop.episodes.at(-1)!
    const waitEnds = first!.endedAt! + 30_000
    expect(early.trigger).toBe('use')
    if (overtaken) expect(early.endedAt!).toBeGreaterThan(waitEnds)
    else expect(waitEnds - early.endedAt!).toBeGreaterThanOrEqual(1_900)

    await s.world.advance(4_990)
    expect(s.desktop.episodes).toHaveLength(2)
    await s.world.advance(20)
    await tryIsOver(s)
    const deadline = s.desktop.episodes.at(-1)!
    expect(deadline).toMatchObject({ trigger: 'deadline', startedAt: early.endedAt! + 5_000 })
    // The step did not grow with the early one: 60 s come after 30.
    await s.world.advance(59_000)
    expect(s.desktop.episodes).toHaveLength(3)
    await s.world.advance(1_100)
    expect(s.desktop.renewing).toBe(true)
    await tryIsOver(s)
    expect(s.oracle.atRest()).toEqual([])
  })

  it('counts the 5 s awake, whatever the wall clock says', async () => {
    const s = await offline()
    const again = async () => {
      void s.desktop.send()
      await s.world.settle()
      return s.desktop.episodes.length
    }
    await s.world.sleep(10_000)
    expect(await again()).toBe(1)
    await s.world.advance(4_990)
    expect(await again()).toBe(1)
    await s.world.advance(20)
    expect(await again()).toBe(2)
  })

  describe('waking up again before 5 s', () => {
    /** Suspended for 12 min; it wakes up, nobody answers, and 3 s later it wakes up again. */
    async function wokenTwice() {
      const s = await offline(12 * MIN)
      s.world.wake()
      await flush()
      await tryIsOver(s)
      await s.world.advance(3_000)
      s.world.wake()
      await s.world.settle()
      return { s, tries: s.desktop.episodes.length, failedAt: s.desktop.episodes.at(-1)!.endedAt! }
    }

    it('tries when they are over, without anybody using the app', async () => {
      const { s, tries, failedAt } = await wokenTwice()
      s.world.network.down = false
      expect(s.desktop.episodes).toHaveLength(tries)
      await s.world.advance(1_990)
      expect(s.desktop.episodes).toHaveLength(tries)
      await s.world.run(3_000)
      expect(s.desktop.episodes.at(-1)).toMatchObject({
        trigger: 'wake',
        startedAt: failedAt + 5_000,
      })
      expect(s.core.renewalState).toBe('ok')
      expect(s.oracle.atTheEnd()).toEqual([])
    })

    it('does not wait for the 30 s of a token that was renewed just before the machine slept', async () => {
      const s = await signedIn()
      await s.toDeadline()
      await s.world.settle()
      expect(s.desktop.episodes).toHaveLength(1)
      await s.world.sleep(LIFE + MIN)
      s.world.network.down = true
      s.world.wake()
      await flush()
      await tryIsOver(s)
      s.world.network.down = false
      s.world.wake()
      await s.world.run(5_000)
      expect(s.core.renewalState).toBe('ok')
    })

    it('tries once, and leaves the end of the wait where it was', async () => {
      const quiet = await offline(12 * MIN)
      quiet.world.wake()
      await flush()
      await tryIsOver(quiet)
      const { s, tries, failedAt } = await wokenTwice()
      const next = async (x: SessionScenario, count: number) => {
        while (x.desktop.episodes.length <= count) await x.world.advance(100)
        return x.desktop.episodes[count]!
      }
      await next(s, tries)
      await tryIsOver(s)
      const own = await next(s, tries + 1)
      await tryIsOver(s)
      const expected = await next(quiet, quiet.desktop.episodes.length)
      expect(own.trigger).toBe('deadline')
      expect(own.startedAt - failedAt).toBe(
        expected.startedAt - quiet.desktop.episodes.at(-2)!.endedAt!
      )
      expect(s.oracle.atRest()).toEqual([])
    })

    it.each([
      ['a request held meanwhile does not drop it', 1_000, 1],
      ['a request that renews first takes its place', 2_000, 1],
    ])('%s', async (_what, after, more) => {
      const { s, tries } = await wokenTwice()
      await s.world.advance(after)
      void s.desktop.send()
      await s.world.advance(20_000)
      expect(s.desktop.episodes).toHaveLength(tries + more)
      expect(s.oracle.atRest()).toEqual([])
    })

    it('joins a request that is waiting for the queue when the 5 s are over', async () => {
      const { s, tries } = await wokenTwice()
      const release = await s.holdQueue()
      void s.desktop.send()
      await s.world.advance(3_000)
      release()
      await flush()
      await tryIsOver(s)
      expect(s.desktop.episodes.slice(tries).map(e => e.trigger)).toEqual(['use'])
      // Nobody is left who asks for another.
      await s.world.advance(20_000)
      expect(s.desktop.episodes).toHaveLength(tries + 1)
    })

    it('goes away with the session', async () => {
      const { s, tries } = await wokenTwice()
      s.world.network.down = false
      s.world.logout()
      await s.world.settle()
      s.world.login('u2')
      await s.world.run(20_000)
      expect(s.desktop.episodes).toHaveLength(tries)
      expect(s.oracle.atRest()).toEqual([])
    })
  })

  it('an early one does not forget that the server asked for a newer app', async () => {
    const s = await signedIn()
    await s.world.sleep(LIFE + MIN)
    s.world.fault({ minimumVersion: true })
    s.world.wake()
    await s.world.settle()
    expect(s.core.renewalState).toBe('upgrade')
    s.world.network.down = true
    await s.world.advance(5 * MIN)
    await tryIsOver(s)
    await s.world.advance(5_000)
    void s.desktop.send()
    await flush()
    await tryIsOver(s)
    expect(s.desktop.episodes.map(e => [e.trigger, e.status])).toEqual([
      ['wake', 426],
      ['deadline', undefined],
      ['use', undefined],
    ])
    expect(s.core.renewalState).toBe('upgrade')
    expect(s.desktop.states.map(x => x.state)).toEqual(['upgrade'])
    expect(s.oracle.atRest()).toEqual([])
  })

  it('a refusal does not shorten the wait', async () => {
    const s = await signedIn()
    await s.toDeadline(-1_000)
    s.world.network.down = true
    await s.world.advance(1_000)
    await tryIsOver(s)
    s.world.network.down = false
    expect(s.desktop.episodes).toHaveLength(1)
    const before = s.count('renew')
    s.world.fault({ refusingRoutes: new Set(['protected']) })
    await s.world.run(10_000)
    expect(await answerTo(s)).toBe('refused')
    expect(s.count('renew')).toBe(before)
  })

  it.each([
    ['a 503', { databaseDown: true }, MIN],
    ['a 426', { minimumVersion: true }, 5 * MIN],
    ['a 401', { policyOff: 'issuance' as const }, MIN],
  ])('%s is an answer: nobody goes before the end of the wait', async (_what, fault, wait) => {
    const s = await offline()
    s.world.network.down = false
    s.world.fault(fault)
    await s.world.advance(5_000)
    s.world.wake()
    await flush()
    await tryIsOver(s)
    const answered = s.desktop.episodes.at(-1)!
    expect(answered.status).toBeGreaterThan(400)
    const count = s.desktop.episodes.length
    for (let ms = 0; ms < wait - 2_000; ms += 2_000) {
      void s.desktop.send()
      s.world.wake()
      await s.world.advance(2_000)
    }
    expect(s.desktop.episodes).toHaveLength(count)
    expect(s.oracle.atRest()).toEqual([])
  })

  it('one lost attempt after an answer does not make it a renewal without one', async () => {
    const s = await signedIn()
    const [server] = s.world.network.servers
    const renew = server.renew
    server.renew = () => ({ status: 500, body: {}, headers: {} })
    await s.toDeadline(-1)
    await s.world.advance(1)
    for (let i = 0; s.requests('renew')[0]?.answeredAt === undefined && i < 100; i += 1)
      await s.world.advance(50)
    s.world.network.down = true
    await tryIsOver(s)
    await s.world.advance(6_000)
    expect(s.desktop.episodes).toHaveLength(1)
    expect(s.desktop.episodes[0]!.status).toBeUndefined()
    server.renew = renew
    s.world.network.down = false
    s.world.wake()
    await s.world.settle()
    expect(s.desktop.episodes).toHaveLength(1)
  })
})

describe('a server that asks for a newer app', () => {
  it('is asked every 5 min and told once; the session is kept, suspended at its expiry', async () => {
    const s = await signedIn()
    const old = s.credential
    s.world.fault({ minimumVersion: true })
    await s.world.run(2 * LIFE)
    const at = s.requests('renew').map(l => l.dispatchedAt)
    expect(at.length).toBeGreaterThan(10)
    for (const [i, t] of at.slice(1).entries()) expect(t - at[i]!).toBeGreaterThanOrEqual(5 * MIN)
    expect(s.desktop.states.map(x => x.state)).toEqual(['upgrade'])
    expect(s.credential.token).toBe(old.token)
    const sent = outcomeOf(s.desktop.send())
    await s.world.settle()
    expect(sent.value).toBe('suspended')
    s.world.fault({ minimumVersion: false })
    await s.world.run(5 * MIN + 2_000)
    expect(s.core.renewalState).toBe('ok')
    expect(s.oracle.atTheEnd()).toEqual([])
  })

  it('is asked again long before the deadline', async () => {
    const s = await signedIn()
    s.world.fault({ minimumVersion: true })
    void s.core.onRefused(s.credential.token)
    await s.world.settle()
    expect(s.core.renewalState).toBe('upgrade')
    s.world.fault({ minimumVersion: false })
    await s.world.run(5 * MIN + 2_000)
    expect(s.core.renewalState).toBe('ok')
    expect(s.count('renew')).toBe(2)
  })

  it('is asked again soon also when a restore was the one to hear it', async () => {
    const s = await signedIn()
    const old = s.credential
    s.core.clear()
    s.world.fault({ minimumVersion: true })
    void s.core.recoverInCommit(old, ENVIRONMENT, false)
    await s.world.settle()
    s.world.fault({ minimumVersion: false })
    s.core.install(old.token, ENVIRONMENT)
    expect(s.core.renewalState).toBe('upgrade')
    await s.world.run(5 * MIN + 2_000)
    expect(s.core.renewalState).toBe('ok')
  })

  it('is asked again after a large body, without spending the deferral of the deadline', async () => {
    const s = await signedIn()
    s.world.fault({ minimumVersion: true })
    void s.core.onRefused(s.credential.token)
    await s.world.settle()
    s.world.fault({ minimumVersion: false })
    // The question comes due with a body on its way, and there is always another behind it.
    await s.world.advance(4 * MIN)
    for (let i = 0; i < 80; i += 1) {
      void s.desktop.send({ bodyBytes: 16 * MIB, bytesPerSecond: 60_000 })
      await s.world.advance(6_000)
    }
    expect(s.count('renew')).toBe(1)
    expect(s.oracle.atRest()).toEqual([])
    await s.world.run(5 * MIN) // the last body ends, and that is when it is asked
    expect(s.count('renew')).toBe(2)
    expect(s.requests('renew')[1]!.dispatchedAt).toBe(s.requests('protected').at(-1)!.endedAt)
    expect(s.core.renewalState).toBe('ok')
    expect(s.reuses).toEqual([])
  })

  it('keeps suspended a token that expired before a restore installed it, and goes on asking', async () => {
    const s = await signedIn()
    const old = s.credential
    s.core.clear()
    await s.world.advance(70 * MIN)
    s.world.fault({ minimumVersion: true })
    void s.core.recoverInCommit(old, ENVIRONMENT, false)
    await s.world.settle()
    s.core.install(old.token, ENVIRONMENT)
    const sent = outcomeOf(s.core.sendInCommit(async () => 'sent'))
    await flush()
    expect(sent.error).toMatchObject({ reason: 'suspended' })
    s.world.fault({ minimumVersion: false })
    await s.world.run(5 * MIN + 2_000)
    expect(s.credential.token).not.toBe(old.token)
    expect(s.core.renewalState).toBe('ok')
  })

  it('is not forgotten because of another failure in between', async () => {
    const s = await signedIn()
    s.world.fault({ minimumVersion: true })
    void s.core.onRefused(s.credential.token)
    await s.world.settle()
    s.world.fault({ minimumVersion: false, databaseDown: true })
    await s.world.run(5 * MIN + 2_000)
    expect(s.requests('renew').map(l => l.status)).toEqual([426, 503])
    expect(s.core.renewalState).toBe('upgrade')
    // Nor does that failure put the next question off until the deadline.
    s.world.fault({ databaseDown: false })
    await s.world.run(35_000)
    expect(s.desktop.states.map(x => x.state)).toEqual(['upgrade', 'ok'])
  })

  it('says nothing without a session, nor to the next one', async () => {
    const s = await signedIn()
    s.world.fault({ minimumVersion: true })
    await s.world.run(LIFE)
    s.world.logout()
    await s.world.settle()
    expect(s.core.renewalState).toBe('ok')
    s.world.login('u2') // refused as well
    await s.world.settle()
    expect(s.core.renewalState).toBe('ok')
    s.world.fault({ minimumVersion: false })
    s.world.login('u2')
    await s.world.settle()
    expect(s.core.renewalState).toBe('ok')
    expect(s.desktop.states.map(x => x.state)).toEqual(['upgrade', 'ok'])
  })
})

describe('large bodies on their way', () => {
  it('put the renewal off until they end', async () => {
    const s = await signedIn()
    await s.toDeadline(-1_000)
    const sent = outcomeOf(s.desktop.send({ bodyBytes: 16 * MIB, bytesPerSecond: 60_000 }))
    await s.world.run(4 * MIN)
    expect(s.count('renew')).toBe(0)
    await s.world.run(MIN)
    expect(sent.value).toBe('ok')
    expect(s.count('renew')).toBe(1)
    expect(s.requests('renew')[0]!.dispatchedAt).toBe(s.requests('protected')[0]!.endedAt)
    expect(s.oracle.atTheEnd()).toEqual([])
  })

  it('of less than 256 KiB do not', async () => {
    const s = await signedIn()
    await s.toDeadline(-1_000)
    void s.desktop.send({ bodyBytes: 256 * KIB - 1, bytesPerSecond: 20_000 })
    await s.world.run(3_000)
    expect(s.count('renew')).toBe(1)
  })

  it('of exactly 256 KiB do', async () => {
    const s = await signedIn()
    await s.toDeadline(-1_000)
    void s.desktop.send({ bodyBytes: 256 * KIB, bytesPerSecond: 20_000 })
    await s.world.run(3_000)
    expect(s.count('renew')).toBe(0)
  })

  it('one after another put it off for 5 min, not for ever', async () => {
    const s = await signedIn()
    await s.toDeadline(-1_000)
    for (let i = 0; i < 40; i += 1) {
      void s.desktop.send({ bodyBytes: 2 * MIB, bytesPerSecond: 105_000 }) // 20 s each
      if (i % 3 === 0) s.world.wake()
      await s.world.advance(10_000)
    }
    const [first] = s.desktop.episodes
    expect(first!.overLargeBody).toBe(true)
    expect(first!.startedAt).toBeLessThanOrEqual(
      s.requests('protected')[0]!.dispatchedAt + 1_000 + 5 * MIN + 10
    )
    expect(s.oracle.atRest()).toEqual([])
  })

  it('of the last session do not put off the renewal of the next one', async () => {
    const s = await signedIn()
    void s.desktop.send({ bodyBytes: 16 * MIB, bytesPerSecond: 4_000 }) // more than an hour
    await s.world.run(10_000)
    s.world.login('u2')
    await s.world.settle()
    await s.toDeadline(3_000)
    expect(s.count('renew')).toBe(1)
    expect(s.requests('protected')[0]!.endedAt).toBeUndefined()
  })

  it('do not put it off once the token has surely expired', async () => {
    const s = await signedIn()
    await s.world.sleep(LIFE - 20_000)
    void s.desktop.send({ bodyBytes: 16 * MIB, bytesPerSecond: 60_000 })
    s.world.wake()
    await s.world.run(24_000)
    expect(s.count('renew')).toBe(0)
    await s.world.run(3_000)
    expect(s.count('renew')).toBe(1)
    expect(s.oracle.atTheEnd()).toEqual([])
  })

  it('hold back a use whose token only looks expired: the clock may be some seconds ahead', async () => {
    const s = await signedIn()
    s.world.skew(8_000)
    await s.world.sleep(s.credential.expiresAtMs - 52_000 - s.world.clock.serverNow())
    // The server checks this token about 53 s after it leaves.
    void s.desktop.send({ bodyBytes: 16 * MIB, bytesPerSecond: 20_000 })
    await s.world.settle()
    s.world.wake()
    await s.world.advance(40_000)
    void s.desktop.send()
    await s.world.run(20_000)
    expect(s.reuses).toEqual([])
    await s.world.run(40_000)
    expect(s.count('renew')).toBe(1)
    expect(s.reuses).toEqual([])
  })
})

describe('a session that goes away', () => {
  it('while a renewal waits for the queue: nothing is sent', async () => {
    const s = await signedIn()
    await s.toDeadline(-1_000)
    s.world.logout()
    await flush()
    await s.world.run(5_000)
    expect(s.count('renew')).toBe(0)
    expect(s.world.clock.pendingTimers()).toEqual([])
    expect(s.world.store.slots[0]).toBeNull()
  })

  it('while its renewal is on its way: a sign-out waits for it and takes the new token too', async () => {
    const s = await signedIn()
    await s.toDeadline()
    s.world.logout()
    await s.world.settle()
    expect(s.count('renew')).toBe(1)
    expect(s.core.credential).toBeNull()
    expect(s.world.store.slots[0]).toBeNull()
  })

  it('without the queue: the token that comes back is not installed over it', async () => {
    const s = await signedIn()
    await s.toDeadline()
    s.core.clear()
    await s.world.settle()
    expect(s.requests('renew')[0]!.status).toBe(200)
    expect(s.core.credential).toBeNull()
    expect(s.desktop.installed.map(i => i.via)).toEqual(['login'])
  })
})

describe('installing a token', () => {
  it('takes only a V2 session token', async () => {
    const s = await signedIn()
    const { token } = s.credential
    const environment = { envKey: 'env-0', restBaseUrl: restBaseUrlOf(0) }
    const claims = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8'))
    for (const change of [
      { ver: 1 },
      { typ: 'user' },
      { sid: undefined },
      { jti: 'x' },
      { sv: 0 },
      { exp: undefined },
      { sub: undefined },
    ])
      expect(s.core.install(signJwt({ ...claims, ...change }), environment)).toBeNull()
    expect(s.core.install('opaque', environment)).toBeNull()
    for (const broken of [`${token}\n`, token.replace(/.$/, '\n'), `${token}.x`, `Bearer ${token}`])
      expect(s.core.install(broken, environment)).toBeNull()
    expect(s.core.install(token + 'x'.repeat(20_000), environment)).toBeNull()
    expect(s.credential.token).toBe(token)
    expect(s.core.install(signJwt(claims), environment)?.jti).toBe(s.credential.jti)
  })

  it('a listener that fails does not stop a renewal', async () => {
    const s = await signedIn()
    const renewed = s.desktop.installed
    Object.defineProperty(renewed, 'push', {
      value: () => {
        throw new Error('listener')
      },
    })
    const { jti } = s.credential
    await s.toDeadline(5_000)
    await s.world.settle()
    expect(s.credential.jti).not.toBe(jti)
    expect(s.world.store.slots[0]).toBe(s.credential.token)
    expect(s.desktop.events.map(e => e.type)).toEqual(['renewal', 'listenerFailed'])
  })

  it('a log that fails does not stop one either', async () => {
    const s = await signedIn()
    const { jti } = s.credential
    Object.defineProperty(s.desktop.events, 'push', {
      value: () => {
        throw new Error('log')
      },
    })
    await s.toDeadline(5_000)
    await s.world.settle()
    expect(s.credential.jti).not.toBe(jti)
    expect(s.world.store.slots[0]).toBe(s.credential.token)
  })

  it('tells the class and the code of an error, never its message', async () => {
    const s = await signedIn()
    const cause = Object.assign(new Error('x'), { code: 'ECONNRESET' })
    const errors = [
      new TypeError(`bad header Bearer ${s.credential.token}`),
      new TypeError('fetch failed', { cause }),
      Object.assign(new Error('x'), { code: `not a code ${s.credential.token}` }),
      s.credential.token,
    ]
    for (const error of errors) {
      s.world.network.request = () => Promise.reject(error)
      await s.core.checkSession()
    }
    expect(s.desktop.events).toEqual([
      { type: 'checkFailed', error: { name: 'TypeError' } },
      { type: 'checkFailed', error: { name: 'TypeError', code: 'ECONNRESET' } },
      { type: 'checkFailed', error: { name: 'Error' } },
      { type: 'checkFailed', error: { name: 'string' } },
    ])
  })
})
