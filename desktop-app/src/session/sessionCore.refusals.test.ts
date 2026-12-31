import { describe, expect, it } from 'vitest'
import {
  MIB,
  MIN,
  SessionScenario,
  flush,
  outcomeOf,
} from '../../testSupport/session/sessionScenario.js'

const signedIn = SessionScenario.signedIn
const LIFE = 60 * MIN

/** The server sees an expired token and the client, whose clock is behind, a fresh one. */
async function expiredOnlyForTheServer(): Promise<SessionScenario> {
  const s = await signedIn()
  s.world.skew(-70 * MIN)
  await s.world.sleep(70 * MIN)
  return s
}

describe('several requests refused at once', () => {
  it('because the token expired: one renewal, one question, and the session goes on', async () => {
    const s = await expiredOnlyForTheServer()
    const { sid } = s.credential
    for (let i = 0; i < 5; i += 1) void s.desktop.send()
    await s.world.settle()
    expect(s.requests('protected').map(l => l.status)).toEqual(Array(5).fill(401))
    expect(s.count('renew')).toBe(1)
    expect(s.count('me')).toBe(1)
    expect(s.credential.sid).toBe(sid)
    expect(s.oracle.atTheEnd()).toEqual([])
  })

  it('because the session is over: one renewal, one question, and it ends once', async () => {
    const s = await signedIn()
    const { sid } = s.credential
    s.world.endSessionElsewhere()
    const sent = Array.from({ length: 5 }, () => outcomeOf(s.desktop.send()))
    await s.world.settle()
    expect(s.count('renew')).toBe(1)
    expect(s.count('me')).toBe(1)
    expect(s.core.credential).toBeNull()
    expect(s.world.store.slots[0]).toBeNull()
    expect(s.timesEnded(sid)).toBe(1)
    expect(sent.map(o => o.value)).toEqual(Array(5).fill('refused'))
  })
})

describe('the verdict', () => {
  it('is `ended` only when the session is gone from the app', async () => {
    const s = await signedIn()
    s.world.endSessionElsewhere()
    s.world.store.slowMs = 10_000
    const verdict = outcomeOf(s.core.onRefused(s.credential.token))
    await s.world.advance(5_000)
    expect(verdict).toEqual({})
    await s.world.run(20_000)
    expect(verdict.value).toBe('ended')
    expect(s.core.credential).toBeNull()
    expect(await s.core.onRefused('any')).toBe('ended')
    expect(await s.core.checkSession()).toBe('ended')
  })

  it('is `superseded` for a token that is not the current one, and nobody is asked', async () => {
    const s = await signedIn()
    const old = s.credential.token
    await s.toDeadline(5_000)
    await s.world.settle()
    expect(await s.core.onRefused(old)).toBe('superseded')
    expect(s.count('renew')).toBe(1)
    expect(s.count('me')).toBe(0)
  })

  it('is `superseded` when another session took its place while it waited', async () => {
    const s = await signedIn()
    const { token } = s.credential
    const release = await s.holdQueue()
    s.world.login('u2')
    await s.world.settle()
    const verdict = outcomeOf(s.core.onRefused(token))
    await flush()
    release()
    await s.world.settle()
    expect(verdict.value).toBe('superseded')
    expect(s.desktop.userName).toBe('u2')
    expect(s.count('renew')).toBe(0)
    expect(s.count('me')).toBe(0)
  })

  it('waits for the renewal on its way before it asks `/me`', async () => {
    const s = await signedIn()
    await s.toDeadline()
    const verdict = outcomeOf(s.core.checkSession())
    await s.world.settle()
    expect(verdict.value).toBe('alive')
    expect(s.requests('me').map(l => l.jti)).toEqual([s.credential.jti])
  })

  it('stops at the second token when `/me` keeps refusing replaced ones', async () => {
    const s = await signedIn()
    const { sid } = s.credential
    const [server] = s.world.network.servers
    const environment = { envKey: 'env-0', restBaseUrl: 'http://rest-0.test' }
    server.me = () => {
      const { token } = server.renew(s.credential.token).body as { token: string }
      s.core.install(token, environment)
      return { status: 401, body: {}, headers: {} }
    }
    s.world.clock.sleep(20_000)
    const verdict = outcomeOf(s.core.checkSession())
    // Each answer replaces the token once the overlap of the last one is over.
    for (let i = 0; i < 6; i += 1) {
      await s.scheduler.waitNext(1)
      s.world.clock.sleep(12_000)
    }
    await s.world.settle()
    expect(verdict.value).toBe('inconclusive')
    expect(s.count('me')).toBe(2)
    expect(s.credential.sid).toBe(sid)
  })

  it('ends one wait when its caller aborts, and still ends the session for the rest', async () => {
    const s = await signedIn()
    const { token, sid } = s.credential
    s.world.endSessionElsewhere()
    const abort = new AbortController()
    const cut = outcomeOf(s.core.onRefused(token, abort.signal))
    const other = outcomeOf(s.core.onRefused(token))
    await flush()
    abort.abort()
    await flush()
    expect(cut.error).toBe(abort.signal.reason)
    await expect(s.core.onRefused(token, abort.signal)).rejects.toBe(abort.signal.reason)
    await s.world.settle()
    expect(other.value).toBe('ended')
    expect(s.count('me')).toBe(1)
    expect(s.timesEnded(sid)).toBe(1)
  })

  it('is asked with the new token when `/me` refused one that was replaced meanwhile', async () => {
    const s = await signedIn()
    const { sid } = s.credential
    await s.toDeadline(-1)
    const verdict = outcomeOf(s.core.checkSession()) // `/me` leaves with the old token
    await s.world.advance(2)
    for (const step of ['renew#3:request', 'renew#3:response', 'keychain'])
      await s.scheduler.release(step)
    s.world.endSessionElsewhere()
    await s.world.settle()
    const asked = s.requests('me').map(l => l.jti)
    expect(asked).toHaveLength(2)
    expect(asked[1]).not.toBe(asked[0])
    expect(verdict.value).toBe('inconclusive')
    // The new token has just come from a renewal, so its refusal waits for the next one.
    expect(s.credential.sid).toBe(sid)
    await s.world.run(30_000)
    void s.desktop.send()
    await s.world.settle()
    expect(s.core.credential).toBeNull()
    expect(s.timesEnded(sid)).toBe(1)
  })
})

describe('`/me` ends the session after a refused renewal', () => {
  it.each([401, 403, 410])('with a %s', async status => {
    const s = await signedIn()
    const { sid } = s.credential
    s.world.endSessionElsewhere()
    const [server] = s.world.network.servers
    server.me = () => ({ status, body: {}, headers: {} })
    const verdict = outcomeOf(s.core.onRefused(s.credential.token))
    await s.world.settle()
    expect(verdict.value).toBe('ended')
    expect(s.timesEnded(sid)).toBe(1)
  })
})

describe('`/me` does not end a live session', () => {
  for (const status of [404, 426, 429, 500, 503])
    it(`with a ${status} after a refused renewal`, async () => {
      const s = await signedIn()
      const [server] = s.world.network.servers
      server.me = () => ({ status, body: {}, headers: {} })
      s.world.fault({ policyOff: 'issuance' })
      const verdict = outcomeOf(s.core.onRefused(s.credential.token))
      await s.world.settle()
      expect(verdict.value).toBe('inconclusive')
      expect(s.core.credential).not.toBeNull()
      // The next renewal goes out: that refusal does not outlive its question.
      s.world.fault({ policyOff: null })
      const { jti } = s.credential
      s.world.wake()
      await s.toDeadline(3_000)
      await s.world.settle()
      expect(s.credential.jti).not.toBe(jti)
    })

  it('nor without an answer', async () => {
    const s = await signedIn()
    s.world.fault({ policyOff: 'issuance' })
    s.world.network.stallNext = { route: 'me', leg: 'request' }
    const verdict = outcomeOf(s.core.onRefused(s.credential.token))
    await s.world.advance(5_000)
    s.world.network.dropConnections()
    await s.world.settle()
    expect(verdict.value).toBe('inconclusive')
    expect(s.desktop.events.at(-1)?.type).toBe('checkFailed')
  })

  it('by saying that it is alive: the refused renewal is forgotten and asked again', async () => {
    const s = await signedIn()
    const { sid, jti } = s.credential
    s.world.fault({ policyOff: 'issuance' })
    await s.toDeadline()
    await s.world.settle()
    expect(s.requests('me').map(l => l.status)).toEqual([200])
    s.world.fault({ policyOff: null })
    await s.world.run(35_000)
    expect(s.credential.jti).not.toBe(jti)
    expect(s.credential.sid).toBe(sid)
    expect(s.oracle.atTheEnd()).toEqual([])
  })

  it('with a 401 when no renewal was refused: the token may just have expired', async () => {
    const s = await expiredOnlyForTheServer()
    const { sid } = s.credential
    s.world.fault({ databaseDown: true })
    expect(s.world.network.servers[0].me(s.credential.token).status).toBe(401)
    const refused = outcomeOf(s.core.onRefused(s.credential.token))
    await s.world.settle()
    expect(refused.value).toBe('inconclusive')
    expect(s.requests('me').map(l => l.status)).toEqual([401])
    const asked = outcomeOf(s.core.checkSession())
    await s.world.settle()
    expect(asked.value).toBe('inconclusive')
    s.world.fault({ databaseDown: false })
    await s.world.run(35_000)
    void s.desktop.send()
    await s.world.settle()
    expect(s.credential.sid).toBe(sid)
    expect(s.oracle.atTheEnd()).toEqual([])
  })
})

describe('a token that this clock sees expired and no renewal could replace', () => {
  it('is not taken to `/me`, which would refuse it for its age', async () => {
    const s = await signedIn()
    await s.world.advanceTo(s.credential.expiresAtMs, -6 * MIN - 10_000)
    s.world.skew(6 * MIN + 6_000)
    s.world.fault({ databaseDown: true })
    const verdict = outcomeOf(s.core.onRefused(s.credential.token))
    await s.world.settle()
    expect(verdict.value).toBe('inconclusive')
    expect(s.count('renew')).toBe(1)
    expect(s.count('me')).toBe(0)
  })
})

describe('a route that answers 401 for a reason of its own', () => {
  it('costs one renewal and one question, however many times it is asked', async () => {
    const s = await signedIn()
    const { sid } = s.credential
    s.world.fault({ refusingRoutes: new Set(['protected']) })
    for (let i = 0; i < 8; i += 1) {
      const sent = outcomeOf(s.desktop.send())
      await s.world.run(1_000)
      expect(sent.value).toBe('refused')
    }
    expect(s.count('renew')).toBe(1)
    expect(s.count('me')).toBe(1)
    expect(s.credential.sid).toBe(sid)
    expect(s.oracle.atRest()).toEqual([])
  })

  it('opens another check 30 s after that renewal, which its refusals do not put off', async () => {
    const s = await signedIn()
    s.world.fault({ refusingRoutes: new Set(['protected']) })
    for (let i = 0; i < 40; i += 1) {
      void s.desktop.send()
      await s.world.run(1_000)
    }
    const [first, second] = s.requests('renew')
    expect(s.count('renew')).toBe(2)
    expect(second!.dispatchedAt - first!.answeredAt!).toBeGreaterThanOrEqual(30_000)
    expect(second!.dispatchedAt - first!.answeredAt!).toBeLessThan(32_000)
  })

  it('does not hide a session that ended meanwhile: the first refusal after those 30 s tells', async () => {
    const s = await signedIn()
    const { sid } = s.credential
    s.world.fault({ refusingRoutes: new Set(['protected']) })
    void s.desktop.send()
    await s.world.run(5_000)
    s.world.endSessionElsewhere()
    for (let i = 0; i < 4; i += 1) {
      expect(await outcomeAfter(s, 5_000)).toBe('inconclusive')
      expect(s.credential.sid).toBe(sid)
    }
    await s.world.run(6_000)
    expect(await outcomeAfter(s, 0)).toBe('ended')
    expect(s.timesEnded(sid)).toBe(1)
  })

  it('is acted on after a sign-in, which renewed nothing', async () => {
    const s = await signedIn()
    s.world.endSessionElsewhere()
    expect(await outcomeAfter(s, 0)).toBe('ended')
  })

  it('does not stop the renewals that something else asks for, nor a question to `/me`', async () => {
    const s = await signedIn()
    await s.toDeadline(1_000)
    await s.world.settle()
    expect(s.count('renew')).toBe(1)
    void s.core.onRefused(s.credential.token)
    const asked = outcomeOf(s.core.checkSession())
    await s.world.settle()
    expect(asked.value).toBe('alive')
    expect(s.count('me')).toBe(1)
    s.world.skew(2 * LIFE)
    const sent = outcomeOf(s.desktop.send())
    await s.world.settle()
    expect(sent.value).toBe('ok')
    expect(s.count('renew')).toBeGreaterThan(1)
  })

  for (const latencyMs of [100, 11_000, 45_000])
    it(`that is \`/me\` itself, answering in ${latencyMs} ms, does not start a chain`, async () => {
      const s = await signedIn()
      const [server] = s.world.network.servers
      server.me = () => ({ status: 403, body: {}, headers: {} })
      // Each answer waits; nothing else is in flight when it leaves.
      s.world.network.stallNext = { route: 'me', leg: 'response' }
      const verdict = outcomeOf(s.core.onRefused(s.credential.token))
      for (let i = 0; i < 5; i += 1) {
        await s.world.advance(latencyMs)
        await s.world.settle()
        s.world.network.stallNext = { route: 'me', leg: 'response' }
      }
      expect(verdict.value).toBe('inconclusive')
      expect(s.count('renew')).toBe(1)
      expect(s.count('me')).toBe(1)
      expect(s.core.credential).not.toBeNull()
    })
})

describe('`/me` refusing a token that was replaced while it answered', () => {
  it('is asked once more with the new one, and that answer starts nothing either', async () => {
    const s = await signedIn()
    const [server] = s.world.network.servers
    server.me = () => ({ status: 403, body: {}, headers: {} })
    const slowly = () => (s.world.network.stallNext = { route: 'me', leg: 'response' })
    slowly()
    void s.core.onRefused(s.credential.token)
    await s.world.advance(12_000) // the overlap is over
    const asked = s.credential.jti
    // The clock goes wrong for a moment, and a use replaces the token that `/me` was asked about.
    s.world.skew(70 * MIN)
    void s.desktop.send()
    await s.world.advance(4_000)
    s.world.skew(-70 * MIN)
    await s.world.advance(8_000)
    expect(s.credential.jti).not.toBe(asked)
    const renewals = s.count('renew')
    slowly()
    await s.scheduler.release(`${s.requests('me')[0]!.tag}:response`)
    await s.world.advance(45_000) // longer than a refusal is ignored after a renewal
    await s.world.settle()
    expect(s.requests('me').map(l => l.answeredAt !== undefined)).toEqual([true, true])
    expect(s.count('renew')).toBe(renewals)
  })
})

describe('a refused renewal while `/me` is slow to answer about the last one', () => {
  async function refusedTwice(): Promise<SessionScenario> {
    const s = await signedIn()
    await s.toDeadline(-1_000)
    s.world.fault({ policyOff: 'issuance' })
    s.world.network.stallNext = { route: 'me', leg: 'response' }
    await s.world.advance(8_000)
    const [slow] = s.requests('me')
    void s.core.checkSession() // answered at once: the next renewal may go out
    await s.world.advance(35_000)
    expect(s.requests('renew').map(l => l.status)).toEqual([401, 401])
    expect(slow!.answeredAt).toBeUndefined()
    await s.scheduler.release(`${slow!.tag}:response`)
    await s.world.settle()
    return s
  }

  it('asks for itself, so the session is renewed once the server allows it', async () => {
    const s = await refusedTwice()
    const { jti, sid } = s.credential
    s.world.fault({ policyOff: null })
    await s.world.run(10 * MIN)
    expect(s.credential.jti).not.toBe(jti)
    expect(await outcomeAfterCheck(s)).toBe('alive')
    expect(s.credential.sid).toBe(sid)
    expect(s.desktop.ended).toEqual([])
    expect(s.oracle.atTheEnd()).toEqual([])
  })

  it('is asked for by a 401 that comes while a recheck waits for its answer', async () => {
    const s = await signedIn()
    const { jti } = s.credential
    s.world.network.slowNext = { route: 'me', ms: 40_000 }
    void s.core.checkSession()
    await s.world.advance(5_000)
    s.world.network.refuseNext = 'protected'
    void s.desktop.send()
    await s.world.advance(15_000)
    expect(s.requests('me')[0]!.answeredAt).toBeUndefined()
    expect(s.requests('renew').map(l => l.status)).toEqual([200])
    expect(s.credential.jti).not.toBe(jti)
  })

  it('gives its own answer to every request that waits for it', async () => {
    const s = await signedIn()
    s.world.fault({ policyOff: 'issuance' })
    await s.toDeadline() // the renewal of the deadline is on its way
    const waiting = [1, 2].map(() => outcomeOf(s.core.onRefused(s.credential.token)))
    await s.world.settle()
    expect(waiting.map(o => o.value)).toEqual(['alive', 'alive'])
    expect(s.count('renew')).toBe(1)
    expect(s.count('me')).toBe(1)
  })
})

async function outcomeAfterCheck(s: SessionScenario) {
  const verdict = outcomeOf(s.core.checkSession())
  await s.world.settle()
  return verdict.value
}

describe('an answer of `/me` to a question older than the last refused renewal', () => {
  /** \`/me\` has answered and the answer is on its way while the deadline renews and is refused. */
  async function crossing(
    before: (s: SessionScenario) => void,
    after: (s: SessionScenario) => void
  ) {
    const s = await signedIn()
    await s.toDeadline(-10)
    before(s)
    const verdict = outcomeOf(s.core.checkSession())
    await s.scheduler.release('me#2:request')
    after(s)
    await s.world.advance(20)
    await s.scheduler.release('renew#3:request')
    return { s, verdict }
  }

  it('does not end a live session', async () => {
    const { s, verdict } = await crossing(
      x => x.world.fault({ policyOff: 'acceptance' }),
      () => undefined
    )
    const { sid } = s.credential
    s.world.fault({ policyOff: null })
    await s.scheduler.release('renew#3:response')
    await s.scheduler.release('me#2:response') // 401, from before
    await s.world.settle()
    expect(s.requests('me').map(l => l.status)).toEqual([401, 200])
    expect(verdict.value).toBe('inconclusive')
    expect(s.credential.sid).toBe(sid)
    await s.world.run(35_000)
    expect(s.requests('renew').map(l => l.status)).toEqual([401, 200])
  })

  it('does not hide the end of one', async () => {
    const { s } = await crossing(
      () => undefined,
      x => x.world.endSessionElsewhere()
    )
    const { sid } = s.credential
    await s.scheduler.release('renew#3:response')
    await s.scheduler.release('me#4:request')
    await s.scheduler.release('me#2:response') // 200, from before
    await s.world.settle()
    expect(s.core.credential).toBeNull()
    expect(s.timesEnded(sid)).toBe(1)
  })
})

describe('a refusal with a large body of the same token on its way', () => {
  async function sendingLargeBody(): Promise<SessionScenario> {
    const s = await signedIn()
    // About 14 min; the server checks its token in the first one.
    void s.desktop.send({ bodyBytes: 16 * MIB, bytesPerSecond: 20_000 })
    await s.world.run(90_000)
    return s
  }

  it('neither renews nor asks, and is not kept', async () => {
    const s = await sendingLargeBody()
    expect(await s.core.onRefused(s.credential.token)).toBe('inconclusive')
    await s.world.run(20 * MIN)
    expect(s.count('renew')).toBe(0)
    expect(s.count('me')).toBe(0)
  })

  it('does not either when the body leaves while the refusal waits for the queue', async () => {
    const s = await signedIn()
    const release = await s.holdQueue()
    const verdict = outcomeOf(s.core.onRefused(s.credential.token))
    await flush()
    const { sid, token } = s.credential
    const bodyBytes = 16 * MIB
    void s.core.sendInCommit(
      access =>
        s.world.network.request(s.desktop.process, {
          ...access,
          route: 'protected',
          bodyBytes,
          bytesPerSecond: 20_000,
        }),
      { bodyBytes }
    )
    release()
    await s.world.settle()
    expect(verdict.value).toBe('inconclusive')
    expect(s.count('renew')).toBe(0)
    expect(s.count('me')).toBe(0)
    // Nor does it start the 5 min that the deadline may need for another body.
    await s.toDeadline(-5_000)
    expect(s.credential.token).toBe(token)
    void s.desktop.send({ bodyBytes, bytesPerSecond: 60_000 })
    await s.world.run(6 * MIN)
    expect(s.reuses).toEqual([])
    expect(s.credential.sid).toBe(sid)
  })

  it('answers at once, whoever holds the queue', async () => {
    const s = await sendingLargeBody()
    await s.holdQueue()
    const verdict = outcomeOf(s.core.onRefused(s.credential.token))
    await flush()
    expect(verdict.value).toBe('inconclusive')
  })

  it('leaves the end of the session for the first refusal after that body', async () => {
    const s = await sendingLargeBody()
    const { sid } = s.credential
    s.world.endSessionElsewhere()
    for (let i = 0; i < 3; i += 1) {
      const sent = outcomeOf(s.desktop.send())
      await s.world.run(30_000)
      expect(sent.value).toBe('refused')
      expect(s.credential.sid).toBe(sid)
    }
    expect(s.oracle.atTheEnd()).toEqual([])
    await s.world.run(15 * MIN)
    void s.desktop.send()
    await s.world.settle()
    expect(s.core.credential).toBeNull()
    expect(s.oracle.atTheEnd()).toEqual([])
  })

  it('does not spend the deferral that the deadline may need', async () => {
    const s = await sendingLargeBody()
    const { sid } = s.credential
    void s.core.onRefused(s.credential.token)
    await s.toDeadline(-5_000)
    // The server checks this one 17 s after it leaves, too late for a renewal at the deadline.
    void s.desktop.send({ bodyBytes: 16 * MIB, bytesPerSecond: 60_000 })
    await s.world.run(6 * MIN)
    expect(s.reuses).toEqual([])
    expect(s.credential.sid).toBe(sid)
    expect(s.desktop.episodes.map(e => e.overLargeBody)).toEqual([false])
  })
})

describe('a refusal that joins a renewal', () => {
  it('asks for its own when that one never left', async () => {
    const s = await signedIn()
    const { sid } = s.credential
    s.world.endSessionElsewhere()
    const release = await s.holdQueue()
    s.world.wake() // its deadline is far, so it will not renew
    const verdict = outcomeOf(s.core.onRefused(s.credential.token))
    await flush()
    release()
    await s.world.settle()
    expect(verdict.value).toBe('ended')
    expect(s.timesEnded(sid)).toBe(1)
  })

  it('shares the question that a refused renewal leaves', async () => {
    const s = await signedIn()
    const { sid } = s.credential
    s.world.endSessionElsewhere()
    await s.toDeadline() // the renewal of the deadline is on its way
    const verdict = outcomeOf(s.core.onRefused(s.credential.token))
    await s.world.settle()
    expect(s.count('renew')).toBe(1)
    expect(s.count('me')).toBe(1)
    expect(verdict.value).toBe('ended')
    expect(s.timesEnded(sid)).toBe(1)
  })

  it('that has to wait gets no answer until the wait is over', async () => {
    const s = await signedIn()
    s.world.fault({ databaseDown: true })
    for (let i = 0; i < 8; i += 1) {
      expect(await outcomeAfter(s, 2_000)).toBe('inconclusive')
    }
    expect(s.count('renew')).toBe(1)
    expect(s.count('me')).toBe(1)
    // A consumer that stopped may still ask.
    s.world.fault({ databaseDown: false })
    const asked = outcomeOf(s.core.checkSession())
    await s.world.settle()
    expect(asked.value).toBe('alive')
    expect(s.count('renew')).toBe(1)
  })
})

async function outcomeAfter(s: SessionScenario, ms: number) {
  const verdict = outcomeOf(s.core.onRefused(s.credential.token))
  await s.world.run(ms)
  return verdict.value
}

describe('a session found over during a sign-in', () => {
  async function foundOverDuringSignIn(): Promise<SessionScenario> {
    const s = await signedIn()
    s.world.endSessionElsewhere()
    s.world.network.stallNext = { route: 'login', leg: 'request' }
    s.world.login('u2')
    const verdict = outcomeOf(s.core.onRefused(s.credential.token))
    await s.world.advance(20_000)
    expect(verdict.value).toBe('inconclusive')
    expect(s.core.credential).not.toBeNull()
    return s
  }

  it('is replaced by the new one, which nothing ends', async () => {
    const s = await foundOverDuringSignIn()
    await s.world.settle()
    expect(s.desktop.userName).toBe('u2')
    expect(s.desktop.ended).toEqual([])
    expect(s.oracle.atTheEnd()).toEqual([])
  })

  it('ends when the sign-in fails', async () => {
    const s = await foundOverDuringSignIn()
    const { sid } = s.credential
    s.world.network.dropConnections()
    await s.world.settle()
    expect(s.core.credential).toBeNull()
    expect(s.timesEnded(sid)).toBe(1)
    expect(s.desktop.queueDepth).toBe(0)
  })

  it('is not the next one: an answer that arrives after the sign-in is dropped', async () => {
    const s = await signedIn()
    s.world.endSessionElsewhere()
    s.world.network.stallNext = { route: 'me', leg: 'response' }
    const verdict = outcomeOf(s.core.onRefused(s.credential.token))
    await s.world.advance(5_000)
    s.world.login('u2')
    await s.world.advance(5_000)
    expect(s.desktop.userName).toBe('u2')
    await s.world.settle()
    expect(verdict.value).toBe('superseded')
    expect(s.count('me')).toBe(1)
    expect(s.desktop.userName).toBe('u2')
    expect(s.desktop.ended).toEqual([])
    // Nor does the refused renewal of the old session hold those of the new one.
    const { jti } = s.credential
    await s.toDeadline(5_000)
    await s.world.settle()
    expect(s.credential.jti).not.toBe(jti)
  })

  it('is asked about again once the sign-in frees the queue, with the token of that moment', async () => {
    const s = await signedIn()
    await s.toDeadline(-20_000)
    s.world.fault({ policyOff: 'acceptance' })
    s.core.loginStarted()
    void s.core.onRefused(s.credential.token)
    await s.world.settle() // found over, and kept for the end of the sign-in
    s.world.fault({ policyOff: null })
    const { jti } = s.credential
    void s.core.checkSession() // alive after all
    await s.world.run(60_000)
    expect(s.credential.jti).not.toBe(jti)
    const asked = s.count('me')
    await s.desktop.commit(async () => {
      s.core.loginSettled()
      await flush()
      expect(s.count('me')).toBe(asked)
    })
    await s.world.settle()
    expect(s.count('me')).toBe(asked + 1)
    expect(s.requests('me').at(-1)!.jti).toBe(s.credential.jti)
    expect(s.core.credential).not.toBeNull()
  })

  it('does not cancel one that began while the end waited for the queue', async () => {
    const s = await signedIn()
    s.world.endSessionElsewhere()
    void s.core.onRefused(s.credential.token)
    for (const step of ['renew#2:request', 'renew#2:response', 'me#3:request'])
      await s.scheduler.release(step)
    const release = await s.holdQueue()
    await s.scheduler.release('me#3:response') // over: the end waits for the queue
    s.world.login('u2')
    release()
    await s.world.settle()
    expect(s.desktop.userName).toBe('u2')
    expect(s.world.trace.join()).toContain('sign-in of u2: installed')
  })
})

describe('an end that fails in the app', () => {
  it('still leaves no session in the core', async () => {
    const s = await signedIn()
    s.world.endSessionElsewhere()
    // Before it gets to clear the session.
    Object.assign(s.desktop, { suspendUploads: () => Promise.reject(new Error('uploads')) })
    const verdict = outcomeOf(s.core.onRefused(s.credential.token))
    await s.world.settle()
    expect(verdict.value).toBe('ended')
    expect(s.core.credential).toBeNull()
    expect(s.desktop.events.at(-1)?.type).toBe('endFailed')
  })
})

describe('recovering a saved token', () => {
  it('renews one that expired and saves the new one before it is used', async () => {
    const s = await signedIn()
    const { sid, jti } = s.credential
    await s.world.restart(false)
    await s.world.settle()
    await s.world.sleep(2 * LIFE)
    await s.world.restart(false)
    await s.world.settle()
    expect(s.credential.sid).toBe(sid)
    expect(s.credential.jti).not.toBe(jti)
    expect(s.world.store.slots[0]).toBe(s.credential.token)
    expect(s.oracle.atTheEnd()).toEqual([])
  })

  it('does not wait after an earlier failure, and leaves the wait to the renewer', async () => {
    const s = await signedIn()
    const { sid } = s.credential
    await s.world.sleep(2 * LIFE)
    s.world.fault({ databaseDown: true })
    await s.world.restart(true)
    await s.world.settle()
    expect(s.core.credential).toBeNull()
    expect(s.count('renew')).toBe(1)
    s.world.fault({ databaseDown: false })
    await s.world.advance(6_000)
    s.world.askForSession()
    await s.world.settle()
    expect(s.count('renew')).toBe(2)
    expect(s.credential.sid).toBe(sid)
    expect(s.desktop.restoreRenewals).toEqual([1, 1])
  })

  it('ends one whose session is over, with one renewal and one question', async () => {
    const s = await signedIn()
    const { sid } = s.credential
    s.world.endSessionElsewhere()
    await s.world.sleep(2 * LIFE)
    await s.world.restart(true)
    await s.world.settle()
    expect(s.core.credential).toBeNull()
    expect(s.world.store.slots[0]).toBeNull()
    expect(s.count('renew')).toBe(1)
    expect(s.count('me')).toBe(1)
    expect(s.timesEnded(sid)).toBe(1)
  })

  it('refused but alive, does not keep the renewer from renewing it later', async () => {
    const s = await signedIn()
    const { sid, jti } = s.credential
    await s.world.advanceTo(s.credential.expiresAtMs, -8 * MIN)
    s.world.skew(9 * MIN) // the client takes it for expired and `/me` does not
    s.world.fault({ policyOff: 'issuance' })
    await s.world.restart(true)
    await s.world.settle()
    expect(s.core.credential).toBeNull()
    s.world.skew(-9 * MIN)
    s.world.fault({ policyOff: null })
    await s.world.advance(5_000)
    s.world.askForSession()
    await s.world.settle()
    expect(s.credential.jti).toBe(jti)
    await s.toDeadline(5_000)
    await s.world.settle()
    expect(s.credential.jti).not.toBe(jti)
    expect(s.credential.sid).toBe(sid)
  })
})
