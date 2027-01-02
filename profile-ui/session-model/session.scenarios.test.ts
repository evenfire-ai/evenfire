// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import { act } from './commands'
import { Fifo } from './fifo'
import { LIMITS, violations } from './oracle'
import { ANA, LUIS, type Op, World, type WorldOptions } from './world'

/** One exact order each: cases that the model does not reach, or reaches too rarely. */
describe('session coordinator, one order at a time', () => {
  let w: World
  let f: Fifo

  async function world(o: Partial<WorldOptions> = {}): Promise<void> {
    f = new Fifo()
    w = new World(f.asScheduler(), {
      tabs: 2,
      locks: 'ok',
      edgeAhead: 0,
      cookie: 'ana',
      storage: 'ok',
      ...o,
    })
    await w.settle()
  }
  const run = async (...commands: ReturnType<typeof act.rest>[]) => {
    for (const c of commands) await c.run({}, w)
  }
  const op = (kind: string): Op => w.ops.filter(o => o.kind === kind).at(-1)!
  const sent = (path: string) => w.requests.filter(r => r.path === path)

  afterEach(() => {
    expect(violations(w)).toEqual([])
  })

  it('a click with an expired token ends with data and costs four trips more', async () => {
    await world()
    const before = w.requests.length
    await run(act.expire(), act.mutate(0), act.rest())
    expect(op('mutate').outcome).toMatchObject({ kind: 'response', status: 200 })
    expect(w.requests.slice(before).map(r => r.path)).toEqual([
      '/mutate',
      '/me',
      '/auth/session/renew',
      '/me',
      '/mutate',
    ])
  })

  it('three requests refused at once share one renewal', async () => {
    await world()
    const before = w.requests.length
    await run(act.expire(), act.get(0, 3), act.rest())
    expect(w.requests.length - before).toBe(3 + 3 + 3)
    expect(sent('/auth/session/renew')).toHaveLength(1)
  })

  it('the renew of a closed page does not write over a later sign-in', async () => {
    await world()
    await run(act.logout(1), act.rest(), act.check(0), act.rest())
    await run(act.login(0, 'ana'), act.rest(), act.expire(), act.mutate(0))
    await f.until(w, /renew #\d+ headers/)
    const late = /renew #\d+ headers/
    await run(act.close(0, false), act.login(1, 'luis'))
    while (!f.labels().every(l => late.test(l))) await f.only(w, /^(?!.*renew #\d+ headers)/)
    await run(act.rest())
    expect(w.server.alive(w.jar)).toEqual(LUIS)
  })

  it('ten pages restored with an expired token renew once', async () => {
    await world({ tabs: 10 })
    await run(act.expire())
    for (let slot = 0; slot < 10; slot += 1) await run(act.reloadByUser(slot))
    await run(act.rest())
    expect(w.tabs.map(t => t.shown?.id)).toEqual(Array(10).fill('ana'))
    expect(sent('/auth/session/renew')).toHaveLength(1)
  })

  it('an answer lost with the page open is recovered in the same click', async () => {
    await world()
    await run(
      act.expire(),
      act.fault('/auth/session/renew', 'lost-after'),
      act.get(0, 1),
      act.rest()
    )
    expect(op('get').outcome).toMatchObject({ kind: 'response', status: 200 })
    expect(w.server.alive(w.jar)).toEqual(ANA)
  })

  it('an answer that never comes is recovered too, inside the overlap', async () => {
    await world()
    await run(
      act.expire(),
      act.fault('/auth/session/renew', 'hang-after'),
      act.get(0, 1),
      act.rest()
    )
    expect(op('get').outcome).toMatchObject({ kind: 'response', status: 200 })
    expect(w.server.alive(w.jar)).toEqual(ANA)
  })

  it('a second renew does not start without its whole step ahead', async () => {
    await world()
    await run(act.expire(), act.fault('/auth/session/renew', 'hang-after'), act.get(0, 1))
    await f.until(w, /me #\d+ arrives/)
    await w.advance(LIMITS.step - 500)
    await f.until(w, /renew #\d+ arrives/)
    await run(act.step(1))
    await w.advance(LIMITS.step)
    await f.until(w, /me #\d+ arrives/)
    await w.advance(LIMITS.step - 500)
    await run(act.rest())
    expect(sent('/auth/session/renew')).toHaveLength(1)
    expect(op('get').outcome).toEqual({ kind: 'unavailable' })
  })

  it('a 503 after rotating is recovered by the next click within 10 s', async () => {
    await world()
    await run(
      act.expire(),
      act.fault('/auth/session/renew', '503-applied'),
      act.get(0, 1),
      act.rest()
    )
    expect(op('get').outcome).toEqual({ kind: 'unavailable' })
    await w.advance(5_000)
    await run(act.get(0, 1), act.rest())
    expect(op('get').outcome).toMatchObject({ kind: 'response', status: 200 })
  })

  it('a 401 of a new session does not join the renewal of the old one', async () => {
    await world({ locks: 'absent' })
    await run(act.expire(), act.get(0, 1))
    await f.until(w, /renew #\d+ arrives/)
    await run(act.logout(0))
    await f.only(w, /logout #\d+ arrives/)
    await f.only(w, /logout #\d+ headers/)
    await f.only(w, /logout #\d+ body/)
    await run(act.check(0))
    await f.only(w, /GET \/me #7 arrives/)
    await f.only(w, /GET \/me #7 headers 401/)
    await f.only(w, /GET \/me #7 body/)
    await run(act.rest())
    expect(op('get').outcome).toEqual({ kind: 'dropped' })
    expect(op('check').outcome).toEqual({ kind: 'ended' })
  })

  it('a right password with an expired token, renewed by another page', async () => {
    await world()
    await run(act.expire(), act.password(0, true), act.get(1, 1), act.rest())
    expect(op('password').outcome).toMatchObject({ kind: 'response', status: 200 })
    expect(w.server.attempts).toHaveLength(1)
  })

  it('a wrong password is evaluated once and said to be wrong', async () => {
    await world()
    await run(act.expire(), act.password(0, false), act.rest())
    expect(op('password').outcome).toEqual({ kind: 'wrong-password' })
    expect(w.server.attempts).toHaveLength(1)
  })

  it('the token expires between /me and the change: nobody is told the password is wrong', async () => {
    await world()
    await run(act.almostExpire(), act.password(0, true))
    await f.until(w, /me\/password #\d+ arrives/)
    await w.advance(2_000)
    await run(act.rest())
    expect(op('password').outcome).toEqual({ kind: 'password-not-changed' })
    expect(w.server.attempts).toHaveLength(0)
  })

  it('the invited person sets the password an hour after accepting', async () => {
    await world()
    await run(act.accept(0), act.rest(), act.expire(), act.invitationPassword(0), act.rest())
    expect(op('invitation-password').outcome).toMatchObject({ kind: 'response', status: 200 })
  })

  it.each([
    ['in force', 503, []],
    ['expired', 401, [act.expire()]],
  ])(
    'with the invited session over and its token %s, the cookie is deleted',
    async (_n, status, wait) => {
      await world()
      await run(act.accept(0), act.rest(), act.revoke('ines'), ...wait)
      const before = w.requests.length
      await run(act.invitationPassword(0), act.rest())
      expect(sent('/invitations/password').map(r => r.status)).toEqual([status])
      expect(w.requests.slice(before).map(r => r.path)).toEqual([
        '/invitations/password',
        '/me',
        '/auth/session/renew',
        '/me',
        '/auth/logout',
      ])
      expect(op('invitation-password').outcome).toEqual({ kind: 'ended' })
      expect(w.jar).toBeNull()
    }
  )

  it.each([
    ['lost-after', 20_000],
    ['hang-after', 1_200_000],
  ] as const)(
    'saved without an answer (%s), the next try within the hour ends the invitation',
    async (fault, ms) => {
      await world()
      await run(act.accept(0), act.rest(), act.fault('/invitations/password', fault))
      await run(act.invitationPassword(0), act.rest())
      expect(op('invitation-password').outcome).toMatchObject({ kind: 'no-answer' })
      expect(w.server.alive(w.jar)).toBeNull()
      await run(act.sleep(ms, false), act.invitationPassword(0), act.rest())
      expect(op('invitation-password').outcome).toEqual({ kind: 'ended' })
      expect(w.jar).toBeNull()
      expect(w.server.effects).toHaveLength(1)
    }
  )

  it('an expired cookie of somebody else does not set the invited password', async () => {
    await world()
    await run(act.expire(), act.invitationPassword(0), act.rest())
    expect(op('invitation-password').outcome).toEqual({ kind: 'other-account', email: ANA.email })
    expect(w.server.effects).toEqual([])
    expect(w.seen.filter(e => e.type === 'reload')).toEqual([])
    expect(w.server.alive(w.jar)).toEqual(ANA)
  })

  it('a live cookie of somebody else is named, and signs out on request', async () => {
    await world()
    await run(act.invitationPassword(0), act.rest())
    expect(sent('/invitations/password').map(r => r.status)).toEqual([403])
    expect(op('invitation-password').outcome).toEqual({ kind: 'other-account', email: ANA.email })
    expect(w.server.alive(w.jar)).toEqual(ANA)
    expect(sent('/auth/logout')).toEqual([])
    await run(act.invitationLogout(0), act.rest())
    expect(w.server.sessions.get('s1')!.revoked).toBe('logout')
    expect(w.jar).toBeNull()
  })

  it('a 403 that /me cannot explain keeps its own error', async () => {
    await world()
    await run(act.fault('/me', '503'), act.invitationPassword(0), act.rest())
    expect(op('invitation-password').outcome).toMatchObject({ kind: 'response', status: 403 })
  })

  it('the sign-out has left before the click gives the control back', async () => {
    await world()
    const before = w.requests.length
    const page = w.tabs[0]!
    w.run('logout', page, () => page.coordinator.logout())
    expect(w.requests.slice(before).map(r => r.path)).toEqual(['/auth/logout'])
    await run(act.rest())
    expect(sent('/auth/logout')[0]!.coveredSeq).not.toBeNull()
  })

  it('the page of the other account says so once, after reloading', async () => {
    await world()
    await run(act.logout(0), act.rest(), act.login(0, 'luis'), act.rest())
    await run(act.expire(), act.mutate(1), act.rest())
    expect(w.seen.filter(e => e.type === 'notice')).toMatchObject([{ me: LUIS }])
    await run(act.reloadByUser(1), act.rest())
    expect(w.seen.filter(e => e.type === 'notice')).toHaveLength(1)
  })

  it('a 429 of the renew concludes nothing', async () => {
    await world()
    await run(act.expire(), act.fault('/auth/session/renew', '429'), act.mutate(0), act.rest())
    expect(op('mutate').outcome).toEqual({ kind: 'unavailable' })
    expect(sent('/auth/session/renew')).toHaveLength(1)
    await run(act.mutate(0), act.rest())
    expect(op('mutate').outcome).toMatchObject({ status: 200 })
  })

  it('without localStorage the page that signed out stays out, and a reload brings the session back', async () => {
    await world({ storage: 'blocked' })
    await run(act.fault('/auth/logout', 'lost-before'), act.logout(0), act.rest())
    expect(op('logout').outcome).toMatchObject({ confirmed: false, fencePersisted: false })
    await run(act.check(0), act.rest())
    expect(op('check').outcome).toEqual({ kind: 'ended' })
    await run(act.reloadByUser(0), act.rest())
    expect(w.tabs[0]!.shown).toEqual(ANA)
  })

  it('a renew whose body is cut does not turn a right password into a wrong one', async () => {
    await world()
    await run(act.almostExpire(), act.password(0, true))
    await f.until(w, /me\/password #\d+ arrives/)
    await w.advance(2_000)
    await run(act.fault('/auth/session/renew', 'cut-body'), act.rest())
    expect(op('password').outcome).toEqual({ kind: 'password-not-changed' })
  })

  it('a sign-in whose /me is refused does not wait for itself', async () => {
    await world({ edgeAhead: -8, cookie: 'none' })
    await run(act.login(0, 'ana'), act.rest())
    expect(sent('/me').at(-1)!.status).toBe(401)
    expect(op('login').outcome).toMatchObject({ kind: 'response', status: 200 })
    expect(w.mono).toBe(0)
  })

  it('a sign-out leaves although another page has the lock, and survives a close', async () => {
    await world()
    await run(act.expire(), act.mutate(1))
    await f.until(w, /renew #\d+ arrives/)
    await run(act.logout(0))
    expect(sent('/auth/logout')).toHaveLength(1)
    await run(act.close(0, false), act.rest())
    expect(w.server.sessions.get('s1')!.revoked).toBe('logout')
  })

  it('with the lock held by a frozen page, a sign-in waits 15 s and enters', async () => {
    await world()
    await run(act.logout(0), act.rest(), act.expire(), act.check(1))
    await f.until(w, /1\.1 GET \/me #\d+ arrives/)
    await run(act.step(6), act.freeze(1), act.login(0, 'luis'))
    expect(w.lockIsHeld()).toBe(true)
    await run(act.rest())
    expect(op('login').outcome).toMatchObject({ kind: 'response', status: 200 })
    expect(sent('/auth/password-login')[0]!.mono).toBe(LIMITS.wait)
    await run(act.thaw(1), act.rest())
    expect(w.server.alive(w.jar)).toEqual(LUIS)
  })

  it('with the network stuck, the lock is held for less than a wait', async () => {
    await world()
    const hang = act.fault('/auth/session/renew', 'hang-before')
    await run(act.expire(), hang, hang, act.get(0, 1), act.step(1), act.get(1, 1), act.rest())
    const held = w.seen.find(e => e.type === 'lock-released' && e.tab.slot === 0)!
    expect((held as { mono: number }).mono).toBeLessThanOrEqual(LIMITS.turn)
    expect(w.seen.some(e => e.type === 'wait-expired')).toBe(false)
  })

  it('a click from before the computer slept is not sent after it', async () => {
    await world()
    await run(act.expire(), act.mutate(0))
    await f.until(w, /asks for the lock/)
    await run(act.sleep(LIMITS.clickAge + 1, false), act.rest())
    expect(op('mutate').outcome).toEqual({ kind: 'stale' })
    expect(w.server.effects).toEqual([])
    expect(w.server.alive(w.jar)).toEqual(ANA)
  })

  it('V2 switched off with an expired token ends in the sign-in form', async () => {
    await world()
    await run(act.expire(), act.v2Off(), act.get(0, 1), act.rest())
    expect(op('get').outcome).toEqual({ kind: 'ended' })
  })

  it('a visitor with no cookie costs four requests', async () => {
    await world({ tabs: 1, cookie: 'none' })
    expect(w.requests.map(r => r.path)).toEqual(['/me', '/me', '/auth/session/renew', '/me'])
  })

  // ── Accepted by a closed decision: what each one costs ───────────────────

  it('a sign-out without the lock deletes the cookie of a later sign-in elsewhere', async () => {
    await world({ tabs: 3 })
    await run(act.logout(0), act.rest(), act.check(1), act.rest())
    await run(act.login(0, 'ana'), act.rest(), act.expire(), act.check(2))
    // Page 2 has the lock while page 0 signs out; Luis enters in page 1 before that answer lands.
    await f.until(w, /2\.1 POST \/auth\/session\/renew #\d+ arrives/)
    await run(act.logout(0))
    await f.only(w, /0\.1 asks for the lock/)
    await f.only(w, /0\.1 POST \/auth\/logout #\d+ arrives/)
    await run(act.login(1, 'luis'))
    while (!f.labels().every(l => /logout/.test(l))) {
      await f.only(w, /^(?!.*logout)/)
    }
    expect(op('login').outcome).toMatchObject({ kind: 'response', status: 200 })
    expect(w.server.alive(w.jar)).toEqual(LUIS)
    await run(act.rest())
    // Luis is inside, his session is alive on the server and his browser has no cookie.
    expect(w.jar).toBeNull()
    expect(w.tabs[1]!.shown).toEqual(LUIS)
    await run(act.get(1, 1), act.rest())
    expect(op('get').outcome).toEqual({ kind: 'ended' })
  })

  // ── Two accounts in one browser ──────────────────────────────────────────

  const luisEnters = {
    'with a password': async () => {
      await run(act.logout(1), act.rest(), act.login(1, 'luis'), act.rest())
    },
    'from an external provider': async () => {
      await run(act.logout(1), act.rest(), act.oidc(1, 'luis'), act.rest())
    },
  }

  it.each(Object.entries(luisEnters))(
    'with somebody else signed in %s, the first click reloads the page and the next ones are theirs',
    async (_n, enter) => {
      await world()
      await enter()
      for (let click = 0; click < 5; click += 1) {
        await run(act.mutate(0), act.rest())
        await w.advance(600_000)
      }
      const clicks = w.ops.filter(o => o.kind === 'mutate')
      expect(clicks.map(o => o.user)).toEqual([ANA, LUIS, LUIS, LUIS, LUIS])
      expect(clicks[0]!.outcome).toEqual({ kind: 'dropped' })
      expect(w.server.effects.map(e => e.op)).toEqual(clicks.slice(1).map(o => o.id))
      expect(w.tabs[0]!.shown).toEqual(LUIS)
      expect(w.seen.filter(e => e.type === 'notice')).toMatchObject([{ me: LUIS }])
    }
  )

  /** Ana in page 0 and Luis about to come back from the provider in page 1. */
  async function anaAndTheProvider() {
    await world()
    await run(act.logout(1), act.rest(), act.check(0), act.rest())
    await run(act.login(0, 'ana'), act.rest())
  }
  async function luisComesBack() {
    w.oidc(w.tabs[1]!, LUIS)
    await f.only(w, /oidc luis answers/)
    await run(act.rest())
    expect(w.tabs[0]!.shown).toEqual(LUIS)
    expect(w.seen.filter(e => e.type === 'notice')).toMatchObject([{ me: LUIS }])
  }

  it('an OIDC sign-in between /me and the replay does not run the click in the other account', async () => {
    await anaAndTheProvider()
    await run(act.expire(), act.mutate(0))
    await f.until(w, /renew #\d+ body/)
    await run(act.step(1))
    await f.only(w, /GET \/me #\d+ arrives/)
    await luisComesBack()
    expect(sent('/mutate').map(r => r.status)).toEqual([401, 409])
    expect(sent('/mutate').map(r => r.expectedUser)).toEqual([ANA.id, ANA.id])
    expect(op('mutate')).toMatchObject({ user: ANA, outcome: { kind: 'dropped' } })
    expect(w.server.effects).toEqual([])
  })

  it('an OIDC sign-in between /me and the password change spends no attempt of the other account', async () => {
    await anaAndTheProvider()
    await run(act.password(0, true))
    await f.until(w, /GET \/me #\d+ arrives/)
    await run(act.step(1))
    await luisComesBack()
    expect(sent('/me/password').map(r => r.status)).toEqual([409])
    expect(op('password').outcome).toEqual({ kind: 'dropped' })
    expect(w.server.attempts).toEqual([])
    expect(w.server.effects).toEqual([])
  })
})
