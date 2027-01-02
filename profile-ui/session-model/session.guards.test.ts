// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createSessionCoordinator } from '../lib/sessionCoordinator'
import { Bench } from './bench'
import { act } from './commands'
import { ANA, INES, LUIS, type WorldOptions } from './world'

const FENCE = 'profile_logout_unconfirmed'

const noStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} }

/** One order per guard of the coordinator: each of these fails if its guard is removed. */
describe('guards of the session coordinator', () => {
  let b: Bench
  /** The accepted cases this order needs. Anything else that breaks or is excused fails it. */
  let accepted: string[]
  const open = async (o: Partial<WorldOptions> = {}) => void (b = await Bench.open(o))
  beforeEach(() => void (accepted = []))
  afterEach(() => {
    const { broken, excused } = b.verdict()
    expect(broken).toEqual([])
    expect(excused.sort()).toEqual(accepted.sort())
  })
  /** Luis enters in the other page and Ana's page has not noticed. */
  const luisElsewhere = () => b.run(act.logout(1), act.rest(), act.login(1, 'luis'), act.rest())
  /** A page that forgot who it was takes the next person; one that did not would load again. */
  const belongsToNobody = async () => {
    expect(b.w.tabs[0]!.shown).toBeNull()
    await luisElsewhere()
    await b.run(act.check(0), act.rest())
    expect(b.count('reload')).toBe(0)
    expect(b.w.tabs[0]!.shown).toEqual(LUIS)
  }
  /** A page only sends a click again for the person it knows it belongs to. */
  const stillBelongsToAna = async () => {
    expect(b.w.tabs[0]!.shown).toEqual(ANA)
    await b.run(act.expire(), act.mutate(0), act.rest())
    expect(b.op('mutate').outcome).toMatchObject({ kind: 'response', status: 200 })
    expect(b.w.server.effects.at(-1)).toMatchObject({ kind: 'mutation', user: ANA })
  }

  // ── An answer that belongs to the session before ─────────────────────────

  it('a 401 from before signing out and in again does not send the click', async () => {
    await open()
    await b.run(act.expire(), act.mutate(0))
    await b.f.until(b.w, /mutate #\d+ headers/)
    await b.run(act.logout(0))
    await b.allBut(/mutate/)
    await b.run(act.login(0, 'ana'))
    await b.allBut(/mutate/)
    const before = b.w.requests.length
    await b.run(act.rest())
    expect(b.w.server.effects).toEqual([])
    expect(b.op('mutate').outcome).toEqual({ kind: 'dropped' })
    expect(b.paths(before)).toEqual([])
  })

  it('a click whose page signs out and in during its renewal is not sent', async () => {
    // Without the lock, the sign-in does not wait for that renewal.
    await open({ locks: 'absent' })
    await b.run(act.expire(), act.mutate(0))
    await b.f.until(b.w, /\/me #\d+ arrives/)
    const held = new RegExp(`/me #${b.w.requests.length} `)
    await b.run(act.logout(0))
    await b.allBut(held)
    await b.run(act.login(0, 'ana'))
    await b.allBut(held)
    const before = b.w.requests.length
    await b.run(act.rest())
    expect(b.w.server.effects).toEqual([])
    expect(b.op('mutate').outcome).toEqual({ kind: 'dropped' })
    expect(b.paths(before)).toEqual([])
  })

  it.each([
    ['401', false],
    ['200', true],
  ])('a late %s of the password change does nothing to the next session', async (_n, right) => {
    await open({ tabs: 1 })
    await b.run(act.password(0, right))
    await b.f.until(b.w, /me\/password #\d+ headers/)
    await b.run(act.logout(0))
    await b.allBut(/me\/password/)
    await b.run(act.login(0, 'luis'))
    await b.allBut(/me\/password/)
    const before = b.w.requests.length
    await b.run(act.rest())
    expect(b.op('password').outcome).toEqual({ kind: 'dropped' })
    expect(b.paths(before)).toEqual([])
    expect(b.w.server.alive(b.w.jar)).toEqual(LUIS)
    expect(b.w.tabs[0]!.shown).toEqual(LUIS)
  })

  it('a late 401 of the session check does not open a renewal', async () => {
    await open({ tabs: 1 })
    await b.run(act.expire(), act.check(0))
    await b.f.until(b.w, /\/me #\d+ headers/)
    const held = new RegExp(`/me #${b.w.requests.length} `)
    await b.run(act.logout(0))
    await b.allBut(held)
    await b.run(act.login(0, 'ana'))
    await b.allBut(held)
    const before = b.w.requests.length
    await b.run(act.rest())
    expect(b.paths(before)).toEqual([])
    expect(b.op('check').outcome).toEqual({ kind: 'dropped' })
  })

  it('a /me asked before signing in does not reload the page of who has just entered', async () => {
    await open()
    await b.run(act.logout(0), act.rest(), act.login(1, 'ana'), act.rest(), act.check(1))
    await b.run(act.rest(), act.login(1, 'ana'), act.rest(), act.check(0))
    await b.f.until(b.w, /0\.1 GET \/me #\d+ headers 200/)
    const held = new RegExp(`/me #${b.w.requests.length} `)
    await b.run(act.login(0, 'luis'))
    await b.allBut(held)
    await b.run(act.rest())
    expect(b.count('reload')).toBe(0)
    expect(b.w.tabs[0]!.shown).toEqual(LUIS)
  })

  it('a renewal of the session before does not close the one of the next', async () => {
    await open({ locks: 'absent' })
    await b.run(act.expire(), act.get(0, 1))
    await b.f.until(b.w, /\/me #\d+ arrives/)
    const old = `/me #${b.w.requests.length} `
    await b.run(act.logout(0))
    await b.allBut(new RegExp(old))
    await b.run(act.login(0, 'ana'))
    await b.allBut(new RegExp(old))
    await b.run(act.expire(), act.get(0, 1))
    const renewal = /GET \/me #\d+ arrives/
    await b.allBut(renewal)
    await b.f.only(b.w, new RegExp(`${old}arrives`))
    await b.allBut(renewal)
    // The renewal of the new session is still open: this read joins it.
    const before = b.w.requests.length
    await b.run(act.get(0, 1))
    await b.allBut(renewal)
    expect(b.paths(before)).toEqual(['/data'])
    await b.run(act.rest())
    expect(b.op('get').outcome).toMatchObject({ status: 200 })
  })

  it('a /me that is always old concludes nothing', async () => {
    await open()
    await b.run(act.expire(), act.get(0, 1))
    const before = b.sent('/me').length
    for (let i = 0; i < 2; i += 1) {
      await b.f.until(b.w, /\/me #\d+ arrives/)
      await b.run(act.sleep(6_000, false), act.step(3))
    }
    await b.run(act.rest())
    expect(b.sent('/me').length - before).toBe(2)
    expect(b.op('get').outcome).toEqual({ kind: 'unavailable' })
  })

  // ── One page, one person ─────────────────────────────────────────────────

  it('Settings reads somebody else, and the page reloads without painting them', async () => {
    await open()
    await luisElsewhere()
    await b.run(act.readMe(0))
    await b.f.until(b.w, /reloads/)
    expect(b.op('me').outcome).toEqual({ kind: 'dropped' })
    expect(b.w.tabs[0]!.shown).toEqual(ANA)
    // Until it unloads, the page sends nothing more. Each click asks for the reload again, in case
    // the user cancelled it, and none of them makes the new page reload.
    const before = b.w.requests.length
    const { generation } = b.w.tabs[0]!
    await b.run(act.mutate(0), act.check(0), act.readMe(0), act.password(0, true))
    expect(b.paths(before)).toEqual([])
    await b.run(act.rest())
    expect(b.count('painted')).toBe(0)
    expect(b.count('reload')).toBe(5)
    expect(b.w.tabs[0]!.generation).toBe(generation + 1)
    expect(b.w.seen.filter(e => e.type === 'notice')).toMatchObject([{ me: LUIS }])
  })

  it('answers on their way when the page decides to reload are discarded', async () => {
    await open()
    await b.run(act.expire(), act.mutate(0))
    await b.f.until(b.w, /mutate #\d+ headers/)
    await b.run(act.logout(1))
    await b.allBut(/mutate/)
    await b.run(act.login(1, 'luis'))
    await b.allBut(/mutate/)
    await b.run(act.readMe(0), act.readMe(0))
    await b.allBut(/mutate|reloads/)
    const before = b.w.requests.length
    await b.allBut(/reloads/)
    expect(b.paths(before)).toEqual([])
    expect(b.op('mutate').outcome).toEqual({ kind: 'dropped' })
    await b.run(act.rest())
    expect(b.count('reload')).toBe(1)
  })

  it('a renewal still waiting for its turn when the page decides to reload asks nothing', async () => {
    await open()
    await b.run(act.expire(), act.mutate(0))
    await b.f.until(b.w, /asks for the lock/)
    await b.run(act.logout(1))
    await b.allBut(/0\.1 asks for the lock/)
    // The sign-in takes the lock first, and is still busy when its cookie has already arrived.
    await b.run(act.login(1, 'luis'))
    await b.f.only(b.w, /1\.1 asks for the lock/)
    await b.f.only(b.w, /password-login #\d+ arrives/)
    await b.f.only(b.w, /password-login #\d+ headers/)
    await b.f.only(b.w, /0\.1 asks for the lock/)
    await b.run(act.readMe(0))
    const mine = new RegExp(`/me #${b.w.requests.length} `)
    for (let i = 0; i < 3; i += 1) await b.f.only(b.w, mine)
    const before = b.w.requests.length
    await b.allBut(/reloads/)
    const ownRequests = b.w.requests.slice(before).filter(x => x.tab.slot === 0)
    expect(ownRequests).toEqual([])
    expect(b.op('mutate').outcome).toEqual({ kind: 'dropped' })
    await b.run(act.rest())
    expect(b.count('reload')).toBe(1)
  })

  it('a password change answered while the page reloads does not sign out who entered', async () => {
    await open()
    await b.run(act.password(0, true))
    await b.f.until(b.w, /me\/password #\d+ headers/)
    await b.run(act.logout(1))
    await b.allBut(/me\/password/)
    await b.run(act.login(1, 'luis'))
    await b.allBut(/me\/password/)
    await b.run(act.readMe(0))
    await b.allBut(/me\/password|reloads/)
    await b.allBut(/reloads/)
    await b.run(act.rest())
    expect(b.op('password').outcome).toEqual({ kind: 'dropped' })
    expect(b.w.server.alive(b.w.jar)).toEqual(LUIS)
  })

  it('a /me that Settings sends again after renewing is compared too', async () => {
    await open()
    await b.run(act.readMe(0))
    await b.run(act.rest(), act.logout(1), act.rest(), act.check(0), act.rest())
    await b.run(act.login(0, 'ana'), act.rest(), act.expire(), act.readMe(0))
    await b.f.until(b.w, /renew #\d+ body/)
    await b.run(act.step(1))
    await b.f.only(b.w, /GET \/me #\d+ arrives/)
    b.w.oidc(b.w.tabs[1]!, LUIS)
    await b.f.only(b.w, /oidc luis answers/)
    await b.run(act.rest())
    expect(b.op('me').outcome).toEqual({ kind: 'dropped' })
    expect(b.count('reload')).toBe(1)
  })

  it('the profile that was read is not saved in the account that entered later', async () => {
    await open()
    await b.run(act.readMe(0), act.rest())
    await luisElsewhere()
    await b.run(act.save(0), act.rest())
    expect(b.op('save').outcome).toEqual({ kind: 'dropped' })
    expect(b.count('reload')).toBe(1)
    expect(b.w.server.effects).toEqual([])
  })

  // ── A change for somebody else than who is signed in ─────────────────────

  it('the refusal of a change does not reload the page of who has signed in since', async () => {
    await open()
    await luisElsewhere()
    await b.run(act.mutate(0))
    await b.f.until(b.w, /mutate #\d+ headers 409/)
    await b.run(act.logout(0))
    await b.allBut(/mutate/)
    await b.run(act.login(0, 'ana'))
    await b.allBut(/mutate/)
    const before = b.w.requests.length
    await b.run(act.rest())
    expect(b.op('mutate').outcome).toEqual({ kind: 'dropped' })
    expect(b.count('reload')).toBe(0)
    expect(b.paths(before)).toEqual([])
    expect(b.w.tabs[0]!.shown).toEqual(ANA)
  })

  it.each([
    ['ends the session', false],
    ['ends the session and another one brings who entered elsewhere', true],
  ])('who signs in is known even if, meanwhile, a late read %s', async (_n, readsMe) => {
    await open()
    await b.run(act.logout(0), act.rest(), act.login(0, 'ana'))
    await b.f.until(b.w, /0\.1 GET \/me #\d+ arrives/)
    const me = new RegExp(`/me #${b.w.requests.length} `)
    // The screen from before the sign-in is still at work when another page signs out.
    const page = b.w.tabs[0]!
    const lateRead = (kind: string, path: string) =>
      b.w.run(kind, page, op => page.coordinator.request('GET', path, { op: op.id }))
    await b.run(act.logout(1))
    lateRead('get', '/api/v1/data')
    await b.allBut(me)
    expect(b.op('get').outcome).toEqual({ kind: 'ended' })
    await b.run(act.oidc(1, 'luis'))
    await b.allBut(me)
    if (readsMe) {
      lateRead('me', '/api/v1/me')
      await b.allBut(me)
      expect(b.op('me').outcome).toMatchObject({ status: 200, body: { id: LUIS.id } })
    }
    await b.run(act.rest())
    expect(b.op('login').outcome).toMatchObject({ status: 200, me: null })
    expect(page.shown).toEqual(ANA)

    await b.run(act.mutate(0), act.rest())
    expect(b.op('mutate')).toMatchObject({ user: ANA, outcome: { kind: 'dropped' } })
    expect(b.sent('/mutate')).toMatchObject([{ status: 409, expectedUser: ANA.id }])
    expect(b.w.server.effects).toEqual([])
    expect(b.w.tabs[0]!.shown).toEqual(LUIS)
  })

  it('a silent request that finds the session over does not forget whose page it is', async () => {
    await open()
    await b.run(act.revoke('ana'), act.get(0, 1, true), act.rest())
    expect(b.op('silent').outcome).toEqual({ kind: 'ended' })
    expect(b.w.tabs[0]!.shown).toEqual(ANA)
    await b.run(act.logout(1), act.rest(), act.login(1, 'luis'), act.rest())
    await b.run(act.mutate(0), act.rest())
    expect(b.sent('/mutate')).toMatchObject([{ status: 409, expectedUser: ANA.id }])
    expect(b.w.server.effects).toEqual([])
    expect(b.count('reload')).toBe(1)
  })

  it('several changes refused at once reload the page once, with its notice', async () => {
    await open()
    await luisElsewhere()
    await b.run(act.mutate(0), act.mutate(0), act.password(0, true), act.rest())
    expect(b.w.server.effects).toEqual([])
    expect(b.w.server.attempts).toEqual([])
    expect(b.count('reload')).toBe(1)
    expect(b.w.seen.filter(e => e.type === 'notice')).toMatchObject([{ me: LUIS }])
    // The page that loaded is of Luis, and works.
    await b.run(act.mutate(0), act.rest())
    expect(b.op('mutate').outcome).toMatchObject({ kind: 'response', status: 200 })
    expect(b.w.server.effects).toMatchObject([{ user: LUIS }])
    expect(b.count('reload')).toBe(1)
  })

  it.each([
    ['a 409 with another code', 409, { error: { code: 'fixture_other_conflict' } }],
    ['a 409 with the code in another place', 409, { error: 'session_account_changed' }],
    ['a 409 with no body', 409, null],
    ['the code with another status', 403, { error: { code: 'session_account_changed' } }],
  ])('%s reaches the page as it is', async (_n, status, body) => {
    await open()
    b.answers('/mutate', a => ({ ...a, status, body }))
    await b.run(act.mutate(0), act.rest())
    expect(b.op('mutate').outcome).toMatchObject({ kind: 'response', status, body })
    expect(b.count('reload')).toBe(0)
  })

  it('a 409 of the password change that is not of the account reaches the page too', async () => {
    await open()
    b.w.server.passwordless.add(ANA.id)
    await b.run(act.password(0, true), act.rest())
    expect(b.op('password').outcome).toMatchObject({ kind: 'response', status: 409 })
    expect(b.count('reload')).toBe(0)
  })

  it('an expired token is refused before anybody looks at whose page it is', async () => {
    await open()
    await luisElsewhere()
    await b.run(act.expire(), act.mutate(0), act.rest())
    expect(b.sent('/mutate').map(r => r.status)).toEqual([401])
    expect(b.op('mutate').outcome).toEqual({ kind: 'dropped' })
    expect(b.count('reload')).toBe(1)
  })

  it('a sign-out in the page of one ends the session of the other, and a read brings their data', async () => {
    await open()
    await luisElsewhere()
    await b.run(act.get(0, 1), act.rest())
    expect(b.op('get').outcome).toMatchObject({ status: 200, body: { owner: LUIS.id } })
    await b.run(act.logout(0), act.rest())
    expect(b.op('logout').outcome).toMatchObject({ confirmed: true })
    expect(b.w.server.alive(b.w.jar)).toBeNull()
  })

  it.each([
    ['accept', () => act.accept(0)],
    ['reset', () => act.reset(0, 'luis')],
  ])('after %s the page forgets who it was', async (_n, click) => {
    await open()
    await b.run(click(), act.rest())
    await belongsToNobody()
  })

  it('after setting the invited password the page forgets who it was', async () => {
    await open()
    await b.run(act.accept(0), act.rest(), act.check(0), act.rest())
    expect(b.w.tabs[0]!.shown).toEqual(INES)
    await b.run(act.invitationPassword(0), act.rest())
    await belongsToNobody()
  })

  it('a sign-in belongs to who /me says, if somebody entered outside in between', async () => {
    await open({ cookie: 'none' })
    await b.run(act.login(0, 'luis'))
    await b.f.until(b.w, /password-login #\d+ body/)
    b.w.oidc(b.w.tabs[1]!, ANA)
    await b.f.only(b.w, /oidc ana answers/)
    await b.run(act.rest(), act.check(0), act.rest())
    expect(b.w.tabs[0]!.shown).toEqual(ANA)
    expect(b.count('reload')).toBe(0)
  })

  it('a sign-in shows what /me says, asked in the same turn', async () => {
    await open({ tabs: 1, cookie: 'none' })
    const fresh = { ...LUIS, email: 'luis.new@example.test' }
    b.answers('/me', a => (a.status === 200 ? { ...a, body: fresh } : a))
    const before = b.w.requests.length
    await b.run(act.login(0, 'luis'), act.rest())
    expect(b.paths(before)).toEqual(['/auth/password-login', '/me'])
    expect(b.w.tabs[0]!.shown).toEqual(fresh)
  })

  // ── The notice of the reload ─────────────────────────────────────────────

  /** Page 1 reloads because Luis entered, and then it cannot know who is there. */
  async function reloadedWithoutKnowing() {
    await open()
    await b.run(act.logout(0), act.rest(), act.login(0, 'luis'), act.rest(), act.expire())
    await b.run(act.mutate(1))
    await b.f.until(b.w, /reloads/)
    await b.run(act.fault('/me', '503'), act.rest())
    expect(b.w.tabs[1]!.view).toBe('unavailable')
    expect(b.w.tabs[1]!.storage.size).toBe(1)
  }

  it('the notice waits until the session can be read', async () => {
    await reloadedWithoutKnowing()
    await b.run(act.check(1), act.rest())
    expect(b.count('notice')).toBe(1)
  })

  it('a sign-out deletes the pending notice', async () => {
    await reloadedWithoutKnowing()
    await b.run(act.unavailableLogout(1))
    expect(b.w.tabs[1]!.storage.size).toBe(0)
    await b.run(act.rest(), act.login(1, 'ana'), act.rest(), act.check(1), act.rest())
    expect(b.count('notice')).toBe(0)
  })

  it('accepting an invitation deletes the pending notice', async () => {
    await reloadedWithoutKnowing()
    await b.run(act.accept(1), act.rest(), act.check(1), act.rest())
    expect(b.w.tabs[1]!.shown).toEqual(INES)
    expect(b.count('notice')).toBe(0)
  })

  it('an invitation accepted while the page is about to reload leaves no notice', async () => {
    await open()
    await luisElsewhere()
    await b.run(act.accept(0))
    await b.f.until(b.w, /invitations\/accept #\d+ body/)
    await b.run(act.readMe(0))
    const read = new RegExp(`/me #${b.w.requests.length} `)
    // The cookie of the invited person has arrived and its answer has not been read yet.
    for (let i = 0; i < 3; i += 1) await b.f.only(b.w, read)
    expect(b.count('reload')).toBe(1)
    await b.run(act.rest())
    expect(b.w.tabs[0]!.shown).toEqual(INES)
    expect(b.count('notice')).toBe(0)
  })

  it('the notice stays if the account changes again before the sign-in has finished', async () => {
    // Without the lock, somebody else enters while this page still asks who it is.
    await open({ locks: 'absent' })
    await b.run(act.logout(0), act.rest(), act.check(1), act.rest(), act.login(0, 'luis'))
    await b.f.until(b.w, /0\.1 GET \/me #\d+ headers/)
    const held = new RegExp(`/me #${b.w.requests.length} `)
    await b.run(act.login(1, 'ana'))
    await b.allBut(held)
    // No page asks while it signs in; the rule does not depend on that.
    const page = b.w.tabs[0]!
    b.w.run('check', page, () => page.coordinator.checkSession())
    await b.allBut(new RegExp(`${held.source}|reloads`))
    expect(b.count('reload')).toBe(1)
    await b.allBut(/reloads/)
    await b.run(act.rest())
    expect(b.w.seen.filter(e => e.type === 'notice')).toMatchObject([{ me: ANA }])
  })

  it('a page that wakes up with an acceptance and somebody else in /me gives no notice', async () => {
    await open()
    await b.run(act.accept(0))
    await b.f.until(b.w, /accept #\d+ headers/)
    await b.run(act.step(1), act.check(0))
    const check = new RegExp(`/me #${b.w.requests.length} `)
    await b.f.only(b.w, check)
    await b.f.only(b.w, check)
    await b.run(act.freeze(0))
    await b.f.only(b.w, /accept #\d+ body/)
    await b.f.only(b.w, check)
    // It decides to reload and forgets who it was in the same task.
    await b.run(act.thaw(0))
    expect(b.count('reload')).toBe(1)
    await b.run(act.rest())
    expect(b.w.tabs[0]!.shown).toEqual(INES)
    expect(b.count('notice')).toBe(0)
  })

  it('a sign-in deletes the pending notice by itself', async () => {
    await reloadedWithoutKnowing()
    // No screen offers this today; the rule does not depend on which one does.
    const page = b.w.tabs[1]!
    b.w.run('login', page, () => page.coordinator.login(ANA.email, 'right'))
    await b.run(act.rest(), act.check(1), act.rest())
    expect(b.w.tabs[1]!.shown).toEqual(ANA)
    expect(b.count('notice')).toBe(0)
  })

  it('the end of the session deletes the pending notice, also for an external sign-in', async () => {
    await reloadedWithoutKnowing()
    await b.run(act.revoke('luis'), act.check(1), act.rest())
    expect(b.w.tabs[1]!.view).toBe('signin')
    await b.run(act.oidc(1, 'ana'), act.rest())
    expect(b.w.tabs[1]!.shown).toEqual(ANA)
    expect(b.count('notice')).toBe(0)
  })

  // ── Invitations ──────────────────────────────────────────────────────────

  it('the check of the page ends the session while the form waits: it says so', async () => {
    await open({ tabs: 1 })
    await b.run(act.accept(0), act.rest(), act.expire(), act.revoke('ines'), act.reloadByUser(0))
    await b.run(act.step(4), act.invitationPassword(0), act.rest())
    expect(b.op('invitation-password').outcome).toEqual({ kind: 'ended' })
    expect(b.w.jar).toBeNull()
  })

  it('the invitation password is not sent again after the computer slept', async () => {
    await open()
    await b.run(act.accept(0), act.rest(), act.expire(), act.invitationPassword(0))
    await b.f.until(b.w, /renew #\d+ body/)
    await b.run(act.sleep(3_000_000, false), act.rest())
    expect(b.sent('/invitations/password')).toHaveLength(1)
    expect(b.op('invitation-password').outcome).toEqual({ kind: 'unavailable' })
  })

  it('nor with one second left', async () => {
    await open()
    const hang = act.fault('/auth/session/renew', 'hang-before')
    await b.run(act.accept(0), act.rest(), act.expire(), hang, act.invitationPassword(0))
    await b.slow(/\/me/, 3_000)
    await b.f.until(b.w, /renew #\d+ arrives/)
    await b.run(act.step(1))
    await b.w.advance(4_000)
    await b.slow(/\/me/, 2_000)
    await b.slow(/renew/, 3_000)
    await b.slow(/\/me/, 1_000)
    await b.run(act.rest())
    expect(b.sent('/invitations/password')).toHaveLength(1)
    expect(b.op('invitation-password').outcome).toEqual({ kind: 'unavailable' })
  })

  it('the invited address is compared without looking at capitals, on either side', async () => {
    await open({ tabs: 1 })
    await b.run(act.accept(0), act.rest())
    b.answers('/me', a => ({ ...a, body: { id: INES.id, email: 'Ines@Example.Test' } }))
    await b.run(act.expire())
    const page = b.w.tabs[0]!
    b.w.run('invitation-password', page, op =>
      page.coordinator.setInvitationPassword('INES@example.test', {
        invitationId: INES.id,
        password: 'x',
        op: op.id,
      } as never)
    )
    await b.run(act.rest())
    expect(b.op('invitation-password').outcome).toMatchObject({ status: 200 })
  })

  it('an invitation accepted before does not lift the fence of a sign-out', async () => {
    await open()
    await b.run(act.accept(1), act.rest(), act.fault('/auth/logout', '503'))
    await b.run(act.check(0), act.rest(), act.logout(0), act.rest())
    expect(b.w.storage.get(FENCE)).toBe('true')
    await b.run(act.accept(0), act.rest())
    expect(b.op('accept').outcome.body).toEqual({ replay: true })
    expect(b.w.storage.get(FENCE)).toBe('true')
  })

  it('deleting the dead cookie of an invitation does not confirm the sign-out of another page', async () => {
    await open()
    await b.run(act.check(1), act.accept(0), act.rest(), act.revoke('ines'))
    await b.run(act.invitationPassword(0))
    await b.f.until(b.w, /0\.1 POST \/auth\/logout #\d+ arrives/)
    const own = new RegExp(`logout #${b.w.requests.length} `)
    await b.run(act.logout(1))
    await b.f.only(b.w, own)
    await b.f.only(b.w, own)
    await b.run(act.close(1, true), act.rest())
    expect(b.op('invitation-password').outcome).toEqual({ kind: 'ended' })
    expect(b.w.storage.get(FENCE)).toBe('true')
  })

  it('a sign-out elsewhere before a 403 arrives: nobody is asked about', async () => {
    await open()
    await b.run(act.invitationPassword(0))
    await b.f.until(b.w, /invitations\/password #\d+ headers/)
    await b.run(act.fault('/auth/logout', '503'), act.logout(1))
    const before = b.w.requests.length
    await b.run(act.rest())
    expect(b.paths(before)).toEqual([])
    expect(b.op('invitation-password').outcome).toEqual({ kind: 'ended' })
  })

  it('a page that decides to reload while it sends the invited password sends nothing else', async () => {
    await open()
    await b.run(act.accept(1), act.rest(), act.check(0))
    const check = new RegExp(`/me #${b.w.requests.length} `)
    await b.f.only(b.w, check)
    await b.run(act.expire(), act.invitationPassword(0))
    await b.allBut(new RegExp(`${check.source}|/me #\\d+ body`))
    await b.f.only(b.w, check)
    await b.f.only(b.w, check)
    const before = b.w.requests.length
    await b.allBut(/reloads/)
    expect(b.paths(before)).toEqual([])
    expect(b.op('invitation-password').outcome).toEqual({ kind: 'dropped' })
    await b.run(act.rest())
  })

  it.each([
    ['accept', () => act.accept(0), INES],
    ['reset', () => act.reset(0, 'ana'), null],
  ])('%s lifts the fence of an unconfirmed sign-out', async (_n, click, next) => {
    await open()
    await b.run(act.fault('/auth/logout', '503'), act.logout(0), act.rest())
    expect(b.w.storage.get(FENCE)).toBe('true')
    await b.run(click(), act.rest())
    expect(b.w.storage.has(FENCE)).toBe(false)
    const before = b.w.requests.length
    await b.run(act.check(0), act.rest())
    expect(b.paths(before)[0]).toBe('/me')
    expect(b.w.tabs[0]!.shown).toEqual(next)
  })

  it('a sign-out elsewhere while a 403 is being explained: the account is not named', async () => {
    await open()
    await b.run(act.invitationPassword(0))
    await b.f.until(b.w, /0\.1 GET \/me #\d+ body/)
    await b.run(act.fault('/auth/logout', '503'), act.logout(1), act.rest())
    expect(b.op('invitation-password').outcome).toEqual({ kind: 'ended' })
  })

  // ── Sign-out ─────────────────────────────────────────────────────────────

  it('the sign-out is not tried again while somebody signs in', async () => {
    await open({ storage: 'blocked', tabs: 1 })
    await b.run(act.fault('/auth/logout', 'lost-before'), act.logout(0), act.rest())
    await b.run(act.login(0, 'luis'))
    await b.f.until(b.w, /password-login #\d+ headers/)
    await b.run(act.retrySignOut(0))
    expect(b.sent('/auth/logout')).toHaveLength(1)
    await b.run(act.rest())
    expect(b.w.server.alive(b.w.jar)).toEqual(LUIS)
  })

  it('a check answered while somebody signs in does not replace the form', async () => {
    await open()
    await b.run(act.logout(0), act.rest(), act.login(1, 'ana'), act.rest(), act.check(1))
    await b.run(act.rest(), act.login(1, 'ana'), act.rest(), act.check(0))
    const check = new RegExp(`/me #${b.w.requests.length} `)
    await b.run(act.login(0, 'luis'))
    for (let i = 0; i < 3; i += 1) await b.f.only(b.w, check)
    expect(b.op('check').outcome).toMatchObject({ status: 200 })
    expect(b.w.tabs[0]!.view).toBe('signin')
    await b.run(act.logout(0), act.rest())
    expect(b.w.server.alive(b.w.jar)).toEqual(LUIS)
    expect(b.w.tabs[0]!.shown).toEqual(LUIS)
  })

  it.each([
    ['accept', act.accept],
    ['invitation password', act.invitationPassword],
    ['reset', (slot: number) => act.reset(slot, 'ana')],
  ])('no page signs out while its %s is being sent', async (_n, click) => {
    for (const view of ['in', 'unavailable']) {
      await open()
      if (view === 'unavailable') {
        await b.run(act.fault('/me', '503'), act.reloadByUser(0), act.rest())
      }
      expect(b.w.tabs[0]!.view).toBe(view)
      await b.run(click(0), act.step(2), act.logout(0), act.unavailableLogout(0))
      expect(b.count('logout-click')).toBe(0)
      await b.run(act.rest())
    }
  })

  it('a sign-out with no cookie says that there was no session', async () => {
    await open({ tabs: 1 })
    await b.run(act.reset(0, 'ana'), act.rest())
    expect(b.w.jar).toBeNull()
    const page = b.w.tabs[0]!
    b.w.run('logout', page, () => page.coordinator.logout())
    await b.run(act.rest())
    expect(b.op('logout').outcome).toMatchObject({ confirmed: false, sessionAbsent: true })
  })

  // ── The session is over: its page goes to the sign-in form ───────────────

  it.each([
    ['a read', () => act.get(0, 1), 'get'],
    ['a click that changes something', () => act.mutate(0), 'mutate'],
    ['the profile', () => act.save(0), 'save'],
    ['the password', () => act.password(0, true), 'password'],
    ['the check', () => act.check(0), 'check'],
  ])('the session is over for %s: the page shows the sign-in form', async (_n, click, kind) => {
    await open()
    await b.run(act.readMe(0), act.rest(), act.revoke('ana'), click(), act.rest())
    expect(b.op(kind).outcome).toEqual({ kind: 'ended' })
    expect(b.op(kind).viewAfter).toBe('signin')
  })

  it('the session ends with the password on its way: the page shows the sign-in form', async () => {
    await open()
    await b.run(act.password(0, true))
    await b.f.until(b.w, /me\/password #\d+ arrives/)
    await b.run(act.revoke('ana'), act.rest())
    expect(b.op('password').outcome).toEqual({ kind: 'ended' })
    expect(b.op('password').viewAfter).toBe('signin')
  })

  it.each([
    ['first', [true, false], 'signin'],
    ['last', [false, true], 'signin'],
    ['alone', [true, true], 'in'],
  ])('with the silent request %s in the renewal', async (_n, silent, view) => {
    await open()
    await b.run(act.revoke('ana'), act.get(0, 1, silent[0]), act.get(0, 1, silent[1]), act.rest())
    expect(b.sent('/auth/session/renew')).toHaveLength(1)
    expect(b.w.ops.slice(-2).map(o => o.outcome)).toEqual([{ kind: 'ended' }, { kind: 'ended' }])
    expect(b.w.tabs[0]!.view).toBe(view)
  })

  it('a click behind the fence of another page sends nothing and shows the sign-in form', async () => {
    await open()
    await b.run(act.fault('/auth/logout', '503'), act.logout(1), act.rest())
    const before = b.w.requests.length
    await b.run(act.mutate(0), act.rest())
    expect(b.paths(before)).toEqual([])
    expect(b.op('mutate').viewAfter).toBe('signin')
  })

  it('the invitation whose session is over stops being the page of who accepted it', async () => {
    await open()
    await b.run(act.accept(0), act.rest(), act.check(0), act.rest(), act.revoke('ines'))
    expect(b.w.tabs[0]!.shown).toEqual(INES)
    await b.run(act.invitationPassword(0), act.rest())
    expect(b.op('invitation-password').outcome).toEqual({ kind: 'ended' })
    await belongsToNobody()
  })

  it('a /me from before the session ended does not bring its person back', async () => {
    await open()
    await b.run(act.check(0))
    await b.f.until(b.w, /\/me #\d+ headers 200/)
    const held = new RegExp(`/me #${b.w.requests.length} `)
    await b.run(act.revoke('ana'), act.get(0, 1))
    await b.allBut(held)
    expect(b.w.tabs[0]!.view).toBe('signin')
    await b.run(act.rest())
    expect(b.op('check').outcome).toEqual({ kind: 'dropped' })
    expect(b.w.tabs[0]!.view).toBe('signin')
  })

  it.each([
    ['password', () => act.password(0, true)],
    ['mutate', () => act.mutate(0)],
  ])(
    'a sign-out elsewhere confirmed just as it stops the %s: it is not silent',
    async (kind, click) => {
      await open()
      await b.run(act.expire(), click())
      await b.f.until(b.w, /0\.1 GET \/me #\d+ arrives/)
      await b.run(act.logout(1))
      await b.f.only(b.w, /logout #\d+ arrives/)
      await b.f.only(b.w, /logout #\d+ headers/)
      await b.f.only(b.w, /0\.1 GET \/me #\d+ arrives/)
      await b.f.only(b.w, /0\.1 GET \/me #\d+ headers/)
      // The page reads the fence and stops; the answer that lowers it is read right after.
      await b.f.together(b.w, [/0\.1 GET \/me #\d+ body/, /logout #\d+ body/])
      expect(b.op(kind).outcome).toEqual({ kind: 'ended' })
      expect(b.op(kind).viewAfter).toBe('signin')
      await b.run(act.rest())
    }
  )

  it('two pages wake up at once, one with its sign-out confirmed: the other saw the fence', async () => {
    await open({ locks: 'absent' })
    await b.run(act.expire(), act.mutate(1))
    await b.f.until(b.w, /mutate #\d+ headers/)
    await b.run(act.step(1), act.logout(0))
    await b.f.only(b.w, /logout #\d+ arrives/)
    await b.f.only(b.w, /logout #\d+ headers/)
    await b.run(act.freeze(0), act.freeze(1))
    await b.f.only(b.w, /mutate #\d+ body/)
    await b.f.only(b.w, /logout #\d+ body/)
    b.w.thaw(b.w.tabs[0]!)
    b.w.thaw(b.w.tabs[1]!)
    await b.run(act.rest())
    expect(b.op('mutate').outcome).toEqual({ kind: 'ended' })
    expect(b.op('logout').outcome).toMatchObject({ confirmed: true })
  })

  it('a sign-out elsewhere between the last answer and the replay: nothing is sent again', async () => {
    await open()
    await b.run(act.expire(), act.mutate(0))
    await b.f.until(b.w, /renew #\d+ body/)
    await b.f.until(b.w, /\/me #\d+ body/)
    // Another process writes `localStorage` whenever it wants, also between two reads of this one.
    const { storage } = b.w
    const read = storage.get.bind(storage)
    const page = b.w.tabs[1]!
    storage.get = key => {
      const value = read(key)
      if (key === FENCE) {
        storage.get = read
        b.w.run('logout', page, () => page.coordinator.logout())
      }
      return value
    }
    await b.run(act.rest())
    expect(b.sent('/mutate')).toHaveLength(1)
    expect(b.op('mutate').outcome).toEqual({ kind: 'ended' })
  })

  it('an invitation accepted between the last answer and the replay: nothing is sent again', async () => {
    await open({ locks: 'absent' })
    await b.run(act.expire(), act.mutate(0))
    await b.f.until(b.w, /renew #\d+ body/)
    await b.f.until(b.w, /\/me #\d+ headers/)
    const last = new RegExp(`/me #${b.w.requests.length} `)
    await b.run(act.accept(0))
    await b.f.only(b.w, last)
    await b.f.only(b.w, /accept #\d+ arrives/)
    await b.f.only(b.w, /accept #\d+ headers/)
    await b.f.together(b.w, [last, /accept #\d+ body/])
    await b.run(act.rest())
    expect(b.sent('/mutate')).toHaveLength(1)
    expect(b.op('mutate').outcome).toEqual({ kind: 'dropped' })
  })

  it('a replay refused again is an error, and the page stays', async () => {
    await open()
    await b.run(act.expire(), act.mutate(0))
    await b.f.until(b.w, /mutate #\d+ headers/)
    await b.run(act.step(1))
    await b.f.until(b.w, /mutate #\d+ arrives/)
    await b.run(act.revoke('ana'), act.rest())
    expect(b.op('mutate').outcome).toEqual({ kind: 'rejected' })
    expect(b.w.tabs[0]!.view).toBe('in')
  })

  // ── The password ─────────────────────────────────────────────────────────

  it('a password change nobody answered may have been done', async () => {
    await open()
    await b.run(act.fault('/me/password', 'lost-after'), act.password(0, true), act.rest())
    expect(b.w.server.effects).toMatchObject([{ kind: 'password' }])
    expect(b.op('password').outcome).toMatchObject({ kind: 'no-answer' })
  })

  it('refused, and then nothing can be concluded: it does not say that it was wrong', async () => {
    await open()
    await b.run(act.password(0, false))
    await b.f.until(b.w, /me\/password #\d+ arrives/)
    await b.run(act.fault('/me', '503'), act.rest())
    expect(b.op('password').outcome).toEqual({ kind: 'password-not-changed' })
  })

  it('refused, renewed and refused again: it does not say that it was wrong either', async () => {
    await open()
    await b.run(act.almostExpire(), act.password(0, true))
    await b.f.until(b.w, /me\/password #\d+ arrives/)
    await b.w.advance(2_000)
    await b.f.until(b.w, /renew #\d+ body/)
    await b.run(act.revoke('ana'), act.rest())
    expect(b.sent('/me').at(-1)!.status).toBe(401)
    expect(b.op('password').outcome).toEqual({ kind: 'password-not-changed' })
    expect(b.w.tabs[0]!.view).toBe('in')
  })

  it('a right password refused for its token, renewed elsewhere while the page was stopped', async () => {
    // Without the lock the other page does not wait for this one.
    await open({ locks: 'absent' })
    await b.run(act.almostExpire(), act.password(0, true))
    await b.f.until(b.w, /me\/password #\d+ arrives/)
    await b.w.advance(2_000)
    await b.f.until(b.w, /0\.1 GET \/me #\d+ headers 401/)
    const own = new RegExp(`/me #${b.w.requests.length} `)
    await b.run(act.get(1, 1))
    await b.allBut(own)
    await b.run(act.sleep(6_000, false), act.rest())
    expect(b.op('password').outcome).toEqual({ kind: 'password-not-changed' })
  })

  // ── What enters waits for the sign-out of its own page ───────────────────

  it.each([
    ['login', '/auth/password-login', () => act.login(0, 'luis'), 200],
    ['accept', '/invitations/accept', () => act.accept(0), 200],
    ['reset', '/invitations/password-reset', () => act.reset(0, 'luis'), 200],
    ['invitation-password', '/invitations/password', () => act.invitationPassword(0), 200],
  ])('%s waits for the sign-out of its page', async (kind, path, click, status) => {
    await open({ locks: 'absent', tabs: 1 })
    await b.run(act.logout(0), click())
    await b.allBut(/logout/)
    expect(b.sent(path)).toEqual([])
    await b.run(act.rest())
    expect(b.op(kind).outcome).toMatchObject({ kind: 'response', status })
  })

  it('a refused sign-in leaves the page with the session it had', async () => {
    await open()
    // No screen offers this today; the rule does not depend on which one does.
    const page = b.w.tabs[0]!
    b.w.run('login', page, () => page.coordinator.login(LUIS.email, 'wrong'))
    await b.run(act.rest())
    await stillBelongsToAna()
  })

  it.each([
    ['a refused reset', '/invitations/password-reset', '503' as const, () => act.reset(0, 'ana')],
    [
      'an unreadable reset',
      '/invitations/password-reset',
      'garbled' as const,
      () => act.reset(0, 'ana'),
    ],
    [
      'an unreadable sign-in',
      '/auth/password-login',
      'garbled' as const,
      () => act.login(0, 'ana'),
    ],
  ])('%s keeps the fence of an unconfirmed sign-out', async (_n, path, fault, click) => {
    await open()
    await b.run(act.fault('/auth/logout', '503'), act.logout(0), act.rest())
    await b.run(act.fault(path, fault), click(), act.rest())
    expect(b.w.storage.get(FENCE)).toBe('true')
    const before = b.w.requests.length
    await b.run(act.mutate(1), act.rest())
    expect(b.paths(before)).toEqual([])
  })

  it('every request carries the cookie and skips the cache', async () => {
    await open()
    await b.run(act.expire(), act.mutate(0), act.rest(), act.password(0, false), act.rest())
    await b.run(act.invitationPassword(0), act.rest(), act.logout(0), act.rest())
    await b.run(act.login(0, 'ana'), act.rest(), act.accept(0), act.rest(), act.reset(0, 'ana'))
    await b.run(act.rest())
    const ways = new Set(b.w.requests.map(r => `${r.credentials} ${r.cache}`))
    expect([...ways]).toEqual(['include no-store'])
  })

  // ── A 200 that nobody can read ───────────────────────────────────────────

  it('an unreadable /me when the page opens concludes nothing', async () => {
    await open()
    await b.run(act.fault('/me', 'garbled'), act.reloadByUser(0), act.rest())
    expect(b.op('check').outcome).toEqual({ kind: 'unavailable' })
    expect(b.w.tabs[0]!.view).toBe('unavailable')
    await b.run(act.check(0), act.rest())
    expect(b.w.tabs[0]!.shown).toEqual(ANA)
  })

  it.each([1, 2])('an unreadable /me number %i of a renewal concludes nothing', async n => {
    await open()
    await b.run(act.expire(), act.mutate(0))
    if (n === 2) await b.f.until(b.w, /renew #\d+ arrives/)
    b.answers('/me', a => ({ ...a, status: 200, body: { error: 'not a person' } }))
    await b.run(act.rest())
    expect(b.op('mutate').outcome).toEqual({ kind: 'unavailable' })
    expect(b.sent('/mutate')).toHaveLength(1)
    expect(b.sent('/auth/session/renew')).toHaveLength(n - 1)
  })

  it('an unreadable /me read by Settings paints nothing', async () => {
    await open()
    await b.run(act.fault('/me', 'garbled'), act.readMe(0), act.rest())
    expect(b.op('me').outcome).toEqual({ kind: 'unavailable' })
    expect(b.w.tabs[0]!.shown).toEqual(ANA)
  })

  it.each([null, { error: 'not a person' }])(
    'a /me of %o after a 403 leaves the 403',
    async body => {
      await open()
      await b.run(act.invitationPassword(0))
      await b.f.until(b.w, /invitations\/password #\d+ body/)
      b.answers('/me', a => ({ ...a, body }))
      await b.run(act.rest())
      b.sent('/me').at(-1)!.garbled = true
      expect(b.op('invitation-password').outcome).toMatchObject({ status: 403 })
    }
  )

  it('an unreadable /me after signing in leaves who signed in', async () => {
    await open({ tabs: 1, cookie: 'none' })
    await b.run(act.fault('/me', 'garbled'), act.login(0, 'luis'), act.rest())
    expect(b.w.tabs[0]!.shown).toEqual(LUIS)
  })

  it.each([
    ['login', '/auth/password-login', () => act.login(0, 'luis')],
    ['accept', '/invitations/accept', () => act.accept(0)],
    ['reset', '/invitations/password-reset', () => act.reset(0, 'ana')],
  ])('an unreadable answer of %s may have had its effect', async (kind, path, click) => {
    await open({ tabs: 1, cookie: 'none' })
    await b.run(act.fault(path, 'garbled'), click(), act.rest())
    expect(b.op(kind).outcome).toMatchObject({ kind: 'no-answer' })
  })

  it('the page ends the session while the invitation is being sent: it says so too', async () => {
    await open({ tabs: 1, locks: 'absent' })
    await b.run(act.accept(0), act.rest(), act.expire(), act.revoke('ines'), act.reloadByUser(0))
    await b.f.until(b.w, /renew #\d+ arrives/)
    await b.run(act.invitationPassword(0))
    await b.allBut(/invitations\/password/)
    await b.run(act.rest())
    expect(b.op('invitation-password').outcome).toEqual({ kind: 'ended' })
    expect(b.w.jar).toBeNull()
  })

  // ── A 503 of the invitation ──────────────────────────────────────────────

  it('a 503 with the invited session alive: the error, and nothing is sent again', async () => {
    await open()
    await b.run(act.accept(0), act.rest(), act.fault('/invitations/password', '503'))
    const before = b.w.requests.length
    await b.run(act.invitationPassword(0), act.rest())
    expect(b.paths(before)).toEqual(['/invitations/password', '/me'])
    expect(b.op('invitation-password').outcome).toMatchObject({ kind: 'response', status: 503 })
    expect(b.w.server.alive(b.w.jar)).toEqual(INES)
    await b.run(act.invitationPassword(0), act.rest())
    expect(b.op('invitation-password').outcome).toMatchObject({ status: 200 })
  })

  it('a 429 is not a 503: nobody is asked about', async () => {
    await open()
    await b.run(act.accept(0), act.rest(), act.fault('/invitations/password', '429'))
    const before = b.w.requests.length
    await b.run(act.invitationPassword(0), act.rest())
    expect(b.paths(before)).toEqual(['/invitations/password'])
    expect(b.op('invitation-password').outcome).toMatchObject({ kind: 'response', status: 429 })
  })

  it('a 503 after the password was saved: it is not sent again, and the invitation ends', async () => {
    await open()
    await b.run(act.accept(0), act.rest(), act.fault('/invitations/password', '503-applied'))
    await b.run(act.invitationPassword(0), act.rest())
    expect(b.sent('/invitations/password')).toHaveLength(1)
    expect(b.op('invitation-password').outcome).toEqual({ kind: 'ended' })
    expect(b.w.jar).toBeNull()
  })

  it('a 503 with the cookie of somebody else: the account is named and left alone', async () => {
    await open()
    await b.run(act.fault('/invitations/password', '503'), act.invitationPassword(0), act.rest())
    expect(b.op('invitation-password').outcome).toEqual({ kind: 'other-account', email: ANA.email })
    expect(b.w.server.alive(b.w.jar)).toEqual(ANA)
    expect(b.count('reload')).toBe(0)
  })

  it.each([
    ['/me', '503', 'a 5xx'],
    ['/auth/session/renew', '503', 'a 5xx'],
    ['/me', '429', 'a 429'],
    ['/me', 'api-down', 'the 404 of /me'],
    ['/me', 'api-429', 'the 404 of /me'],
    ['/auth/session/renew', '429', 'a 429'],
    ['/me', 'lost-before', 'without an answer'],
    ['/me', 'hang-before', 'out of time'],
  ] as const)('a 503 that %s (%s) does not explain keeps its error', async (path, fault, why) => {
    accepted = [`accepted dead-cookie: nothing could be concluded, ${why}`]
    await open()
    await b.run(act.accept(0), act.rest(), act.revoke('ines'), act.fault(path, fault))
    await b.run(act.invitationPassword(0), act.rest())
    expect(b.op('invitation-password').outcome).toMatchObject({ kind: 'response', status: 503 })
    expect(b.sent('/auth/logout')).toEqual([])
    await b.run(act.invitationPassword(0), act.rest())
    expect(b.op('invitation-password').outcome).toEqual({ kind: 'ended' })
    expect(b.w.jar).toBeNull()
  })

  it('a 503 that the renewed session does not clear up keeps its error too', async () => {
    accepted = ['accepted server setup: renewal, renews a token in force']
    // The token expires right after the 503, and an edge that is behind refuses the new one.
    await open({ edgeAhead: -8 })
    await b.run(act.accept(0), act.rest(), act.almostExpire())
    await b.run(act.fault('/invitations/password', '503'), act.invitationPassword(0))
    await b.slow(/\/me/, 2_000)
    await b.run(act.rest())
    expect(b.sent('/auth/session/renew').at(-1)!.status).toBe(200)
    expect(b.sent('/me').at(-1)!.status).toBe(401)
    expect(b.op('invitation-password').outcome).toMatchObject({ kind: 'response', status: 503 })
  })

  it('renewed, sent again and over by then: the 503 of the second is explained as well', async () => {
    await open()
    await b.run(act.accept(0), act.rest(), act.expire())
    const before = b.w.requests.length
    await b.run(act.invitationPassword(0))
    await b.f.until(b.w, /renew #\d+ body/)
    await b.f.until(b.w, /invitations\/password #\d+ arrives/)
    await b.run(act.revoke('ines'), act.rest())
    expect(b.op('invitation-password').outcome).toEqual({ kind: 'ended' })
    expect(b.w.jar).toBeNull()
    const inside = b.paths(before)
    expect(inside.filter(p => p === '/auth/session/renew')).toHaveLength(2)
    expect(inside.filter(p => p === '/me')).toHaveLength(4)
  })

  it('the second 503 of a turn that spent its two renews concludes nothing', async () => {
    accepted = [
      'accepted dead-cookie: nothing could be concluded, both renews, one of them without an answer',
    ]
    await open()
    await b.run(act.accept(0), act.rest(), act.expire())
    await b.run(act.fault('/auth/session/renew', 'lost-after'))
    const before = b.sent('/auth/session/renew').length
    await b.run(act.invitationPassword(0))
    await b.f.until(b.w, /invitations\/password #\d+ body/)
    await b.f.until(b.w, /invitations\/password #\d+ arrives/)
    await b.run(act.revoke('ines'), act.rest())
    expect(b.sent('/auth/session/renew')).toHaveLength(before + 2)
    expect(b.op('invitation-password').outcome).toMatchObject({ kind: 'response', status: 503 })
    await b.run(act.invitationPassword(0), act.rest())
    expect(b.w.jar).toBeNull()
  })

  it('a sign-out elsewhere while a 503 is being explained: its cookie is not touched', async () => {
    await open()
    await b.run(act.check(1), act.accept(0), act.rest(), act.revoke('ines'))
    await b.run(act.invitationPassword(0))
    await b.f.until(b.w, /0\.1 GET \/me #\d+ arrives/)
    await b.run(act.fault('/auth/logout', 'hang-before'), act.logout(1))
    const before = b.w.requests.length
    await b.run(act.rest())
    expect(b.paths(before)).toEqual([])
    expect(b.op('invitation-password').outcome).toEqual({ kind: 'ended' })
    expect(b.w.storage.get(FENCE)).toBe('true')
  })

  it('a second 401 of the invitation is an error: its session is alive', async () => {
    await open()
    await b.run(act.accept(0), act.rest(), act.expire(), act.invitationPassword(0))
    await b.f.until(b.w, /renew #\d+ body/)
    await b.f.until(b.w, /invitations\/password #\d+ arrives/)
    await b.run(act.expire(), act.rest())
    expect(b.sent('/invitations/password').map(r => r.status)).toEqual([401, 401])
    expect(b.op('invitation-password').outcome).toEqual({ kind: 'rejected' })
    expect(b.w.server.alive(b.w.jar)).toEqual(INES)
  })

  /** Renewed and sent again, and on the way its session ends and its new token expires. */
  async function refusedTwiceAndOver() {
    accepted = ['accepted dead-cookie: the second send got another 401']
    await open()
    await b.run(act.accept(0), act.rest(), act.expire(), act.invitationPassword(0))
    await b.f.until(b.w, /renew #\d+ body/)
    await b.f.until(b.w, /invitations\/password #\d+ arrives/)
    await b.run(act.revoke('ines'), act.expire(), act.rest())
  }

  it('a second 401 with its session over is an error too, and the dead cookie stays', async () => {
    await refusedTwiceAndOver()
    expect(b.sent('/invitations/password').map(r => r.status)).toEqual([401, 401])
    expect(b.op('invitation-password').outcome).toEqual({ kind: 'rejected' })
    expect(b.w.jar).not.toBeNull()
    expect(b.w.server.alive(b.w.jar)).toBeNull()
  })

  it('and the next attempt deletes it and shows the last screen', async () => {
    await refusedTwiceAndOver()
    await b.run(act.invitationPassword(0), act.rest())
    expect(b.op('invitation-password').outcome).toEqual({ kind: 'ended' })
    expect(b.w.jar).toBeNull()
    expect(b.w.server.effects).toEqual([])
  })

  it('a 429 of the invitation whose session is over keeps the cookie for a minute', async () => {
    accepted = ['accepted dead-cookie: nothing could be concluded, a 429 of the send']
    await open()
    await b.run(act.accept(0), act.rest(), act.revoke('ines'))
    await b.run(act.fault('/invitations/password', '429'), act.invitationPassword(0), act.rest())
    expect(b.op('invitation-password').outcome).toMatchObject({ kind: 'response', status: 429 })
    expect(b.w.jar).not.toBeNull()
    await b.run(act.advance(60_000), act.invitationPassword(0), act.rest())
    expect(b.op('invitation-password').outcome).toEqual({ kind: 'ended' })
    expect(b.w.jar).toBeNull()
  })

  it('somebody signs in outside before the password is sent again: its 403 is explained', async () => {
    await open()
    await b.run(act.logout(1), act.rest(), act.accept(0), act.rest(), act.expire())
    await b.run(act.invitationPassword(0))
    await b.f.until(b.w, /renew #\d+ body/)
    await b.f.until(b.w, /\/me #\d+ body/)
    await b.run(act.oidc(1, 'luis'))
    await b.f.only(b.w, /oidc luis/)
    await b.run(act.rest())
    expect(b.sent('/invitations/password').map(r => r.status)).toEqual([401, 403])
    const outcome = { kind: 'other-account', email: LUIS.email }
    expect(b.op('invitation-password').outcome).toEqual(outcome)
    expect(b.w.server.alive(b.w.jar)).toEqual(LUIS)
  })

  // ── control-api down: the edge says 404 to whoever asks who it is ────────

  it.each(['api-down', 'api-500', 'api-429'] as const)('%s when the page opens', async fault => {
    await open()
    await b.run(act.fault('/me', fault), act.reloadByUser(0), act.rest())
    expect(b.sent('/me').at(-1)!.status).toBe(404)
    expect(b.w.tabs[0]!.view).toBe('unavailable')
    expect(b.sent('/auth/session/renew')).toEqual([])
    await b.run(act.check(0), act.rest())
    expect(b.w.tabs[0]!.shown).toEqual(ANA)
  })

  it('a 404 of /me after renewing: the session is kept, and the click has no effect', async () => {
    await open()
    // The edge refuses the expired token by itself, without asking control-api.
    const down = act.fault('/me', 'api-down')
    await b.run(act.expire(), down, down, act.mutate(0), act.rest())
    expect(
      b
        .sent('/me')
        .slice(-2)
        .map(r => r.status)
    ).toEqual([401, 404])
    expect(b.op('mutate').outcome).toEqual({ kind: 'unavailable' })
    expect(b.count('ended')).toBe(0)
    expect(b.w.server.alive(b.w.jar)).toEqual(ANA)
    await b.run(act.mutate(0), act.rest())
    expect(b.op('mutate').outcome).toMatchObject({ status: 200 })
  })

  it('a 404 of /me before the password: nothing is sent, and nothing is renewed', async () => {
    await open()
    await b.run(act.fault('/me', 'api-down'), act.password(0, true), act.rest())
    expect(b.op('password').outcome).toEqual({ kind: 'unavailable' })
    expect(b.sent('/me/password')).toEqual([])
    expect(b.sent('/auth/session/renew')).toEqual([])
    expect(b.count('ended')).toBe(0)
  })

  it('a 404 of /me after the password: it does not say that it was wrong', async () => {
    await open()
    await b.run(act.password(0, false))
    await b.f.until(b.w, /me\/password #\d+ headers/)
    await b.run(act.fault('/me', 'api-down'), act.rest())
    expect(b.op('password').outcome).toEqual({ kind: 'password-not-changed' })
    expect(b.sent('/auth/session/renew')).toEqual([])
    expect(b.count('ended')).toBe(0)
  })

  it('a 404 of /me does not explain a 403 of the invitation: its error stays', async () => {
    await open()
    await b.run(act.fault('/me', 'api-down'), act.invitationPassword(0), act.rest())
    expect(b.op('invitation-password').outcome).toMatchObject({ kind: 'response', status: 403 })
    expect(b.w.server.alive(b.w.jar)).toEqual(ANA)
    expect(b.count('ended')).toBe(0)
  })

  // ── One submit of the sign-in at a time ──────────────────────────────────

  it('the form that is mounted again knows that its submit is on its way', async () => {
    await open({ cookie: 'none' })
    await b.run(act.login(0, 'ana'), act.leaveForm(0), act.backToForm(0), act.login(0, 'luis'))
    await b.run(act.rest())
    expect(b.sent('/auth/password-login')).toHaveLength(1)
    expect(b.w.tabs[0]!.shown).toEqual(ANA)
  })

  /**
   * Contract of the page, not of the coordinator, which sends whatever it is asked to: these two
   * show what the person gets from a form that forgets its submit when it is unmounted.
   */
  const forgetful = (user: { email: string }) => {
    const page = b.w.tabs[0]!
    b.w.run('login', page, () => page.coordinator.login(user.email, 'right'))
  }

  it('page contract: with a second submit, the page of Ana becomes the one of Luis', async () => {
    await open({ cookie: 'none' })
    forgetful(ANA)
    forgetful(LUIS)
    await b.f.until(b.w, /password-login #\d+ arrives/)
    await b.f.only(b.w, /password-login #\d+ arrives/)
    await b.f.until(b.w, /password-login #\d+ arrives/)
    expect(b.w.tabs[0]!.shown).toEqual(ANA)
    await b.run(act.rest())
    expect(b.w.tabs[0]!.shown).toEqual(LUIS)
    expect(b.count('reload')).toBe(0)
  })

  it('page contract: with a sign-out in between, the page stays inside without a cookie', async () => {
    await open({ cookie: 'none' })
    forgetful(ANA)
    forgetful(ANA)
    await b.f.until(b.w, /password-login #\d+ arrives/)
    await b.f.only(b.w, /password-login #\d+ arrives/)
    await b.f.until(b.w, /password-login #\d+ arrives/)
    await b.run(act.logout(0), act.rest())
    expect(b.w.tabs[0]!.view).toBe('in')
    expect(b.w.jar).toBeNull()
    await b.run(act.get(0, 1), act.rest())
    expect(b.w.tabs[0]!.view).toBe('signin')
    // Of the page's own doing, so nothing excuses it.
    const { broken } = b.verdict()
    expect(broken).toEqual([expect.stringMatching(/^cookie: .*auth\/logout/)])
    await open()
  })

  // ── What a request carries, and for how long ─────────────────────────────

  it('what is sent again keeps its idempotency key', async () => {
    await open()
    await b.run(act.expire(), act.mutate(0), act.rest())
    const key = `op ${b.op('mutate').id}`
    expect(b.sent('/mutate').map(r => r.idempotencyKey)).toEqual([key, key])
    expect(b.op('mutate').outcome).toMatchObject({ status: 200 })
  })

  it.each(['Content-Type', 'content-type'])(
    'whoever sends a request does not choose its %s, and the rest of its headers go',
    async name => {
      await open()
      const headers = { [name]: 'text/plain', 'x-correlation-id': 'c' }
      const sent: RequestInit[] = []
      const coordinator = createSessionCoordinator({
        fetch: async (_path, init) => {
          sent.push(init)
          return { status: 200, statusText: '', text: async () => '' }
        },
        locks: null,
        storage: noStorage,
        tabStorage: noStorage,
        clock: { wall: () => 0, mono: () => 0, after: () => () => {} },
        issuanceHeaders: {},
        accountSwitch: { reload: () => {}, announce: () => {} },
        onSessionEnded: () => {},
      })
      await coordinator.request('POST', '/api/v1/mutate', {}, { headers })
      expect(new Headers(sent[0]!.headers).get('content-type')).toBe('application/json')
      expect(new Headers(sent[0]!.headers).get('x-correlation-id')).toBe('c')
    }
  )

  // ── Refusals of the server that leave the page as it was ─────────────────

  it.each([403, 404, 426])('a %i of the renew concludes nothing', async status => {
    await open()
    let refuses = true
    b.answers('/auth/session/renew', a => (refuses ? { status, body: { error: {} } } : a))
    await b.run(act.expire(), act.mutate(0))
    const before = b.w.requests.length
    await b.run(act.rest())
    expect(b.paths(before)).toEqual(['/me', '/auth/session/renew'])
    expect(b.op('mutate').outcome).toEqual({ kind: 'unavailable' })
    expect(b.count('ended')).toBe(0)
    refuses = false
    await b.run(act.mutate(0), act.rest())
    expect(b.op('mutate').outcome).toMatchObject({ status: 200 })
  })

  it('a sign-in whose /me is refused leaves inside who signed in', async () => {
    await open({ edgeAhead: -8, cookie: 'none' })
    await b.run(act.login(0, 'ana'), act.rest())
    expect(b.sent('/me').at(-1)!.status).toBe(401)
    expect(b.w.tabs[0]!.shown).toEqual(ANA)
    expect(b.w.tabs[0]!.view).toBe('in')
  })

  it.each(['api-down', '503', 'lost-before'] as const)(
    'a sign-in whose /me fails (%s) leaves inside who signed in',
    async fault => {
      await open({ tabs: 1, cookie: 'none' })
      await b.run(act.fault('/me', fault), act.login(0, 'ana'), act.rest())
      expect(b.sent('/me').at(-1)!.status).not.toBe(200)
      expect(b.w.tabs[0]!.view).toBe('in')
      await stillBelongsToAna()
    }
  )

  it('a refused renew followed by a 404 of /me does not end the session', async () => {
    await open()
    b.answers('/auth/session/renew', () => ({ status: 401, body: {} }))
    b.answers('/me', a =>
      b.sent('/auth/session/renew').length > 0 ? { status: 404, body: {} } : a
    )
    await b.run(act.expire(), act.mutate(0), act.rest())
    expect(b.sent('/me').at(-1)!.status).toBe(404)
    expect(b.op('mutate').outcome).toEqual({ kind: 'unavailable' })
    expect(b.count('ended')).toBe(0)
  })

  it('a /me of before signing in, answered while the sign-in asks its own, is discarded', async () => {
    await open()
    await b.run(act.logout(0), act.rest(), act.check(1), act.rest(), act.login(1, 'ana'))
    await b.run(act.rest(), act.check(0))
    await b.f.until(b.w, /0\.1 GET \/me #\d+ headers 200/)
    const held = new RegExp(`/me #${b.w.requests.length} `)
    await b.run(act.login(0, 'luis'))
    await b.allBut(/GET \/me/)
    await b.f.only(b.w, held)
    await b.f.only(b.w, held)
    expect(b.op('check').outcome).toEqual({ kind: 'dropped' })
    await b.run(act.rest())
    expect(b.count('reload')).toBe(0)
    expect(b.w.tabs[0]!.shown).toEqual(LUIS)
  })

  it.each(['503', 'lost-before', 'garbled'] as const)(
    'a sign-out that fails (%s) does not say that there was no session',
    async fault => {
      await open()
      await b.run(act.fault('/auth/logout', fault), act.logout(0), act.rest())
      expect(b.op('logout').outcome).toMatchObject({ confirmed: false, sessionAbsent: false })
    }
  )

  it('an invitation already used leaves the page with the person it had', async () => {
    await open()
    await b.run(act.accept(1), act.rest(), act.accept(0), act.rest())
    expect(b.op('accept').outcome.body).toEqual({ replay: true })
    expect(b.w.tabs[0]!.shown).toEqual(ANA)
    await b.run(act.check(0), act.rest())
    expect(b.count('reload')).toBe(1)
  })

  it('with V2 off an invitation is refused, not spent, and nobody is signed out', async () => {
    await open()
    await b.run(act.v2Off(), act.accept(0), act.rest())
    expect(b.op('accept').outcome).toMatchObject({ kind: 'response', status: 400 })
    expect(b.w.server.alive(b.w.jar)).toEqual(ANA)
    await b.run(act.v2On())
    await stillBelongsToAna()
    await b.run(act.accept(0), act.rest())
    expect(b.op('accept').outcome.body).toEqual({ me: INES })
  })

  it('a reset saved without an answer: trying the same link again keeps the fence', async () => {
    await open()
    await b.run(act.fault('/auth/logout', '503'), act.logout(0), act.rest())
    await b.run(act.fault('/invitations/password-reset', 'lost-after'))
    await b.run(act.reset(0, 'ana'), act.rest())
    expect(b.op('reset').outcome).toMatchObject({ kind: 'no-answer' })
    await b.run(act.reset(0, 'ana'), act.rest())
    expect(b.op('reset').outcome).toMatchObject({ kind: 'response', status: 409 })
    expect(b.w.storage.get(FENCE)).toBe('true')
  })

  // ── Accepted cases: they happen, and for the reason that was accepted ────

  /** Ana is in the first page, and the second shows the sign-in form. */
  async function anaAndAForm() {
    await open()
    await b.run(act.logout(1), act.rest(), act.check(0), act.rest())
    await b.run(act.login(0, 'ana'), act.rest())
  }
  /** Luis comes back from the provider in the second page, with that request on its way. */
  async function luisReturns() {
    await b.run(act.oidc(1, 'luis'))
    await b.f.only(b.w, /oidc luis/)
    expect(b.w.server.alive(b.w.jar)).toEqual(LUIS)
    await b.run(act.rest())
  }

  it('a sign-out with the lock deletes the cookie of an external sign-in', async () => {
    accepted = [
      'accepted external sign-in: cookie, a sign-out with the lock beats an external sign-in',
    ]
    await anaAndAForm()
    await b.run(act.logout(0))
    await b.f.only(b.w, /asks for the lock/)
    await luisReturns()
    expect(b.sent('/auth/logout').at(-1)!.coveredSeq).not.toBeNull()
    // Luis' session is alive, and his next action shows the sign-in form.
    expect(b.w.jar).toBeNull()
    await b.run(act.get(1, 1), act.rest())
    expect(b.w.tabs[1]!.view).toBe('signin')
  })

  it('a reset deletes the cookie of an external sign-in', async () => {
    accepted = ['accepted external sign-in: cookie, a reset beats an external sign-in']
    await anaAndAForm()
    await b.run(act.reset(0, 'ana'))
    await b.f.until(b.w, /password-reset #\d+ arrives/)
    await luisReturns()
    expect(b.w.jar).toBeNull()
  })

  it('a renew puts back the account before an external sign-in', async () => {
    accepted = ['accepted external sign-in: cookie, a renew beats an external sign-in']
    await anaAndAForm()
    await b.run(act.expire(), act.get(0, 1))
    await b.f.until(b.w, /renew #\d+ headers/)
    await b.run(act.oidc(1, 'luis'))
    await b.f.only(b.w, /oidc luis/)
    await b.run(act.rest())
    expect(b.w.server.alive(b.w.jar)).toEqual(ANA)
  })

  it('an invitation whose session is over deletes the cookie of an external sign-in', async () => {
    accepted = [
      'accepted external sign-in: cookie, the form of an invitation that is over beats an external sign-in',
    ]
    await open()
    await b.run(act.logout(1), act.rest(), act.accept(0), act.rest(), act.revoke('ines'))
    await b.run(act.invitationPassword(0))
    await b.f.until(b.w, /logout #\d+ headers/)
    await luisReturns()
    expect(b.op('invitation-password').outcome).toEqual({ kind: 'ended' })
    expect(b.w.jar).toBeNull()
  })

  it('a page that was renewing says that the session is over, with Luis just inside', async () => {
    accepted = [
      'accepted external sign-in: session-over, over with another live session in the cookie',
    ]
    await anaAndAForm()
    await b.run(act.revoke('ana'), act.get(0, 1))
    await b.f.until(b.w, /renew #\d+ body/)
    await b.f.until(b.w, /\/me #\d+ headers/)
    await b.run(act.oidc(1, 'luis'))
    await b.f.only(b.w, /oidc luis/)
    await b.run(act.rest())
    expect(b.op('get').outcome).toEqual({ kind: 'ended' })
    expect(b.w.server.alive(b.w.jar)).toEqual(LUIS)
  })

  it('an invited password that is saved deletes the cookie of an external sign-in', async () => {
    accepted = [
      'accepted external sign-in: cookie, saving an invited password beats an external sign-in',
    ]
    await open()
    await b.run(act.logout(1), act.rest(), act.accept(0), act.rest(), act.invitationPassword(0))
    await b.f.until(b.w, /invitations\/password #\d+ headers/)
    await luisReturns()
    expect(b.op('invitation-password').outcome).toMatchObject({ status: 200 })
    expect(b.w.jar).toBeNull()
  })

  /** The invited password is about to be answered, and Luis signs in with his in the other page. */
  async function luisWhileThePasswordIsSaved(lockFails: boolean) {
    await open()
    await b.run(act.logout(1), act.rest(), act.accept(0), act.rest(), act.invitationPassword(0))
    await b.f.until(b.w, /invitations\/password #\d+ headers/)
    if (lockFails) (b.w as any).held = null
    await b.run(act.login(1, 'luis'))
    await b.allBut(/invitations\/password/)
  }

  it('a sign-in with a password waits for the invited one, and keeps its cookie', async () => {
    await luisWhileThePasswordIsSaved(false)
    expect(b.sent('/auth/password-login')).toEqual([])
    await b.run(act.rest())
    expect(b.w.server.alive(b.w.jar)).toEqual(LUIS)
  })

  it('the oracle does not accept that a password sign-in loses its cookie that way', async () => {
    // Two pages with the lock at once, which no browser does.
    await luisWhileThePasswordIsSaved(true)
    expect(b.w.server.alive(b.w.jar)).toEqual(LUIS)
    await b.run(act.rest())
    expect(b.w.jar).toBeNull()
    const { broken, excused } = b.verdict()
    expect(broken).toContainEqual(expect.stringMatching(/^cookie: .*invitations\/password/))
    expect(excused).toEqual([])
    await open()
  })

  it('the wait runs out behind slow turns of live pages', async () => {
    accepted = [
      'accepted no exclusion (queue of slow turns): cookie, /auth/session/renew: one of the two without the lock',
    ]
    await open({ tabs: 3 })
    await b.run(act.logout(2), act.rest())
    for (const x of [0, 1]) await b.run(act.check(x), act.rest())
    await b.run(act.login(0, 'ana'), act.rest(), act.reloadByUser(1), act.rest(), act.expire())
    for (let i = 0; i < 3; i += 1) await b.run(act.fault('/auth/session/renew', 'hang-before'))
    await b.run(act.get(0, 1), act.step(6), act.get(1, 1), act.step(8))
    await b.run(act.login(2, 'luis'), act.step(3))
    while (b.w.mono < 15_500) {
      await b.allBut(/renew #\d+ headers/)
      await b.w.advance(100)
    }
    await b.run(act.rest())
    const gaveUp = b.w.seen.filter(e => e.type === 'wait-expired')
    expect(gaveUp).toMatchObject([{ stopped: false, turns: 2 }])
    expect(b.w.tabs[2]!.shown).toEqual(LUIS)
    expect(b.w.server.alive(b.w.jar)).toEqual(ANA)
  })

  it('a sign-in that gave up waiting changes the cookie under the turn of its own page', async () => {
    accepted = ['accepted no exclusion (queue of slow turns): renewal, renews a token in force']
    await open()
    const hang = act.fault('/auth/session/renew', 'hang-before')
    await b.run(act.accept(0), act.rest(), act.expire(), hang, hang, act.get(1, 1))
    await b.f.until(b.w, /1\.1 GET \/me #\d+ arrives/)
    await b.run(act.invitationPassword(0))
    // No page sends the two at once; the rule does not depend on that.
    const page = b.w.tabs[0]!
    b.w.run('login', page, () => page.coordinator.login(ANA.email, 'right'))
    for (let i = 0; i < 2; i += 1) {
      await b.slow(/1\.1 GET \/me/, 3_000)
      await b.f.until(b.w, /renew #\d+ arrives/)
      await b.run(act.step(1))
      await b.w.advance(4_000)
    }
    await b.f.until(b.w, /0\.1 GET \/me #\d+ arrives/)
    const held = new RegExp(`/me #${b.w.requests.length} `)
    await b.w.advance(1_000)
    // The sign-in enters alone, and asks its own /me before the older one is answered.
    await b.allBut(held)
    expect(b.op('login').outcome).toMatchObject({ status: 200 })
    await b.run(act.rest())
    expect(b.w.seen.filter(e => e.type === 'wait-expired')).toMatchObject([{ stopped: false }])
  })

  it('without the lock, an invitation with its session over deletes a cookie written meanwhile', async () => {
    accepted = [
      'accepted no exclusion (no Web Locks): cookie, /auth/logout: one of the two without the lock',
    ]
    await open({ locks: 'absent' })
    await b.run(act.logout(1), act.rest(), act.accept(0), act.rest())
    await b.run(act.expire(), act.revoke('ines'), act.reloadByUser(0))
    // The check of the page and the form run at once; the check ends the session first.
    await b.f.until(b.w, /renew #\d+ arrives/)
    await b.run(act.invitationPassword(0))
    await b.allBut(/invitations\/password/)
    await b.allBut(/logout/)
    await b.run(act.login(1, 'luis'))
    await b.allBut(/logout/)
    expect(b.w.server.alive(b.w.jar)).toEqual(LUIS)
    await b.run(act.rest())
    expect(b.op('invitation-password').outcome).toEqual({ kind: 'ended' })
    expect(b.w.jar).toBeNull()
  })

  it('closing one page during its renew ends the session of the other', async () => {
    accepted = [
      'accepted lost renewal: reuse, the page that renewed was closed, and another page pays for it',
    ]
    await open()
    await b.run(act.expire(), act.get(0, 1))
    await b.f.until(b.w, /renew #\d+ headers/)
    await b.run(act.close(0, false), act.rest())
    await b.w.advance(11_000)
    await b.run(act.mutate(1), act.rest())
    expect(b.op('mutate').outcome).toEqual({ kind: 'ended' })
  })

  it.each([
    ['reload', 'the page that renewed was reloaded', () => act.reloadByUser(0)],
    ['network that drops', 'the network dropped while asleep', () => act.sleep(0, true)],
  ])('a renew cut by a %s ends the session if nobody asks within 10 s', async (_n, why, cut) => {
    accepted = [`accepted lost renewal: reuse, ${why}`]
    await open()
    await b.run(act.expire(), act.get(0, 1))
    await b.f.until(b.w, /renew #\d+ headers/)
    await b.run(act.fault('/me', 'hang-before'), cut())
    await b.w.advance(11_000)
    await b.run(act.rest(), act.check(0), act.rest())
    expect(b.op('check').outcome).toEqual({ kind: 'ended' })
  })

  it('the same when the page that renews goes to another site', async () => {
    accepted = [
      'accepted lost renewal: reuse, the page that renewed went elsewhere, and another page pays for it',
    ]
    await open()
    await b.run(act.expire(), act.get(0, 1))
    await b.f.until(b.w, /renew #\d+ headers/)
    b.w.closeTab(b.w.tabs[0]!, 'navigation', false)
    await b.w.advance(11_000)
    await b.run(act.mutate(1), act.rest())
    expect(b.op('mutate').outcome).toEqual({ kind: 'ended' })
  })

  it('a sign-out without the lock deletes the cookie of an invitation just accepted', async () => {
    accepted = [
      'accepted sign-out without the lock: cookie, a sign-out without the lock deletes the cookie of an invitation just accepted in another page',
    ]
    await open()
    await b.run(act.accept(0))
    await b.f.until(b.w, /invitations\/accept #\d+ arrives/)
    await b.run(act.logout(1))
    await b.allBut(/logout/)
    expect(b.w.server.alive(b.w.jar)).toEqual(INES)
    await b.run(act.rest())
    expect(b.w.jar).toBeNull()
    // The way out is the recovery link: the invitation is spent and there is no password yet.
    await b.run(act.accept(0), act.rest(), act.invitationPassword(0), act.rest())
    expect(b.op('accept').outcome.body).toEqual({ replay: true })
    expect(b.op('invitation-password').outcome).toMatchObject({ status: 400 })
  })

  it.each([
    ['expires', 0, 4, 'the token expired on the way'],
    ['is refused by a fast edge', 8, -4, 'a fast edge took it for expired'],
  ])('the token %s after /me and another page renews', async (_n, edgeAhead, s, why) => {
    accepted = [`accepted refused on the way: wrong-password, ${why} and another page renewed`]
    if (edgeAhead) accepted.push('accepted server setup: renewal, renews a token in force')
    await open({ edgeAhead })
    b.w.serverMs = (b.w.jar!.exp + s) * 1_000
    await b.run(act.password(0, true))
    await b.f.until(b.w, /me\/password #\d+ arrives/)
    await b.w.advance(2_000)
    await b.f.until(b.w, /me\/password #\d+ headers 401/)
    await b.run(act.get(1, 1))
    await b.allBut(/me\/password/)
    await b.run(act.rest())
    expect(b.op('password').outcome).toEqual({ kind: 'wrong-password' })
    await b.run(act.password(0, true), act.rest())
    expect(b.op('password').outcome).toMatchObject({ status: 200 })
  })

  it('the token expires after /me and the same person signs in in another page', async () => {
    accepted = [
      'accepted refused on the way: wrong-password, the token expired on the way and the same person signed in in another page',
    ]
    await open()
    await b.run(act.logout(1), act.rest(), act.check(0), act.rest())
    await b.run(act.login(0, 'ana'), act.rest(), act.almostExpire(), act.password(0, true))
    await b.f.until(b.w, /me\/password #\d+ arrives/)
    await b.w.advance(2_000)
    await b.f.until(b.w, /me\/password #\d+ headers 401/)
    await b.run(act.login(1, 'ana'))
    await b.allBut(/me\/password/)
    await b.run(act.rest())
    expect(b.op('password').outcome).toEqual({ kind: 'wrong-password' })
    await b.run(act.password(0, true), act.rest())
    expect(b.op('password').outcome).toMatchObject({ status: 200 })
  })

  /** The other page signs out while the change is on its way, and somebody enters there. */
  async function reenteredElsewhere(who: string) {
    await open()
    await b.run(act.password(0, true))
    await b.f.until(b.w, /me\/password #\d+ arrives/)
    await b.run(act.logout(1))
    await b.allBut(/me\/password/)
    await b.f.until(b.w, /me\/password #\d+ headers 401/)
    await b.run(act.login(1, who))
    await b.allBut(/me\/password/)
    await b.run(act.rest())
  }

  it('the session is closed after /me and the same person signs in again there', async () => {
    accepted = [
      'accepted refused on the way: wrong-password, the session was closed in another page and the same person signed in there',
    ]
    await reenteredElsewhere('ana')
    expect(b.op('password').outcome).toEqual({ kind: 'wrong-password' })
    await b.run(act.password(0, true), act.rest())
    expect(b.op('password').outcome).toMatchObject({ status: 200 })
  })

  /** The session ends on another device with the change on its way, and somebody enters here. */
  async function closedOnAnotherDevice(who: string) {
    await anaAndAForm()
    await b.run(act.password(0, true))
    await b.f.until(b.w, /me\/password #\d+ arrives/)
    await b.run(act.revoke('ana'))
    await b.f.until(b.w, /me\/password #\d+ headers 401/)
    await b.run(act.login(1, who))
    await b.allBut(/me\/password/)
    await b.run(act.rest())
  }

  it('the session is closed on another device and the same person signs in in another page', async () => {
    accepted = [
      'accepted refused on the way: wrong-password, the session was closed on another device and the same person signed in in another page',
    ]
    await closedOnAnotherDevice('ana')
    expect(b.op('password').outcome).toEqual({ kind: 'wrong-password' })
    await b.run(act.password(0, true), act.rest())
    expect(b.op('password').outcome).toMatchObject({ status: 200 })
  })

  it('if it is somebody else who signs in, no password is called wrong', async () => {
    await closedOnAnotherDevice('luis')
    expect(b.op('password').outcome).toEqual({ kind: 'dropped' })
    expect(b.count('reload')).toBe(1)
  })

  /** One page signs out while the change is on its way, and somebody enters in a third one. */
  async function closedInOneEnteredInAnother(who: string) {
    await open({ tabs: 3 })
    await b.run(act.logout(1), act.rest(), act.check(0), act.rest())
    await b.run(act.login(0, 'ana'), act.rest(), act.check(2), act.rest())
    expect(b.w.tabs.map(t => t.view)).toEqual(['in', 'signin', 'in'])
    await b.run(act.password(2, true))
    await b.f.until(b.w, /me\/password #\d+ arrives/)
    await b.run(act.logout(0))
    await b.allBut(/me\/password/)
    await b.f.until(b.w, /me\/password #\d+ headers 401/)
    await b.run(act.login(1, who))
    await b.allBut(/me\/password/)
    await b.run(act.rest())
  }

  it('the session is closed in one page and the same person signs in in a third', async () => {
    accepted = [
      'accepted refused on the way: wrong-password, the session was closed in one page and the same person signed in in a third',
    ]
    await closedInOneEnteredInAnother('ana')
    expect(b.op('password').outcome).toEqual({ kind: 'wrong-password' })
    await b.run(act.password(2, true), act.rest())
    expect(b.op('password').outcome).toMatchObject({ status: 200 })
  })

  it('if somebody else signs in in the third, no password is called wrong either', async () => {
    await closedInOneEnteredInAnother('luis')
    expect(b.op('password').outcome).toEqual({ kind: 'dropped' })
    expect(b.count('reload')).toBe(1)
  })

  it('if somebody else signs in there, the page reloads and no password is called wrong', async () => {
    await reenteredElsewhere('luis')
    expect(b.op('password').outcome).toEqual({ kind: 'dropped' })
    expect(b.count('reload')).toBe(1)
  })

  it('with V2 off the invitation form closes the expired session of Ana', async () => {
    accepted = ['accepted server setup: session-over, the invitation form closes a live session']
    await open()
    await b.run(act.expire(), act.v2Off(), act.invitationPassword(0), act.rest())
    expect(b.w.server.sessions.get('s1')!.revoked).toBe('logout')
  })
})
