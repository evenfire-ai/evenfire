// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Bench } from './bench'
import { act } from './commands'
import type { Request, WorldOptions } from './world'

/** Each limit at its exact value: one millisecond more or less changes what happens. */
describe('limits of the session coordinator', () => {
  let b: Bench
  const open = async (o: Partial<WorldOptions> = {}) => void (b = await Bench.open(o))
  const lasted = (r: Request) => r.cutMono! - r.mono
  let accepted: string[]
  beforeEach(() => void (accepted = []))
  afterEach(() => expect(b.verdict()).toEqual({ broken: [], excused: accepted }))

  it('one /me: 4 s', async () => {
    await open()
    await b.run(act.expire(), act.fault('/me', 'hang-before'), act.mutate(0), act.rest())
    expect(lasted(b.sent('/me').at(-1)!)).toBe(4_000)
  })

  it('one renew: 4 s', async () => {
    await open()
    const hang = act.fault('/auth/session/renew', 'hang-before')
    await b.run(act.expire(), hang, act.mutate(0), act.rest())
    expect(lasted(b.sent('/auth/session/renew')[0]!)).toBe(4_000)
  })

  it.each([
    ['/auth/password-login', act.login(0, 'ana')],
    ['/invitations/accept', act.accept(0)],
    ['/invitations/password', act.invitationPassword(0)],
    ['/invitations/password-reset', act.reset(0, 'ana')],
    ['/auth/logout', act.logout(0)],
  ])('%s: 10 s', async (path, click) => {
    await open()
    if (path === '/auth/password-login') await b.run(act.logout(0), act.rest())
    await b.run(act.fault(path, 'hang-before'), click, act.rest())
    expect(lasted(b.sent(path).at(-1)!)).toBe(10_000)
  })

  // The headers are not the answer: whoever waits for the body waits with the same limit.
  it.each([
    ['/me', 4_000, 0],
    ['/auth/session/renew', 4_000, 0],
    ['/auth/password-login', 10_000, act.login(0, 'ana')],
    ['/invitations/accept', 10_000, act.accept(0)],
    ['/invitations/password', 10_000, act.invitationPassword(0)],
    ['/invitations/password-reset', 10_000, act.reset(0, 'ana')],
    ['/auth/logout', 10_000, act.logout(0)],
  ] as const)('%s with a body that never arrives: %i ms', async (path, ms, click) => {
    await open()
    if (path === '/auth/password-login') await b.run(act.logout(0), act.rest())
    if (!click) await b.run(act.expire())
    const before = b.w.requests.length
    await b.run(act.fault(path, 'stall-body'), click || act.mutate(0), act.rest())
    const stalled = b.w.requests.slice(before).find(r => r.path === path)!
    expect(stalled.landedSeq).not.toBeNull()
    expect(lasted(stalled)).toBe(ms)
    const held = b.w.seen.filter(e => e.type === 'lock-released' && e.seq > stalled.seq)
    expect((held[0] as any).mono).toBeLessThanOrEqual(14_000)
  })

  it.each([
    [1_000, 'ended'],
    [1_001, 'response'],
  ])('a 503 of the invitation after 9 s and a /me of %i ms', async (ms, kind) => {
    if (kind === 'response') accepted = ['accepted dead-cookie: the turn ran out']
    await open()
    await b.run(act.accept(0), act.rest(), act.revoke('ines'), act.invitationPassword(0))
    await b.slow(/invitations\/password/, 9_000)
    await b.slow(/\/me/, ms)
    await b.run(act.rest())
    // Without four seconds for the renew nothing is concluded: today's error, and the form stays.
    expect(b.op('invitation-password').outcome.kind).toBe(kind)
    expect(b.w.jar === null).toBe(kind === 'ended')
    await b.run(act.invitationPassword(0), act.rest())
    expect(b.w.jar).toBeNull()
  })

  it('the sign-out after a 503 of the invitation gets what is left of the turn', async () => {
    await open()
    await b.run(act.accept(0), act.rest(), act.revoke('ines'), act.invitationPassword(0))
    await b.slow(/invitations\/password/, 7_000)
    await b.slow(/\/me/, 1_000)
    await b.slow(/renew/, 3_000)
    await b.slow(/\/me/, 1_000)
    await b.run(act.fault('/auth/logout', 'hang-before'), act.rest())
    expect(lasted(b.sent('/auth/logout').at(-1)!)).toBe(2_000)
    // The last screen is right even so. The dead cookie stays until somebody signs in.
    expect(b.op('invitation-password').outcome).toEqual({ kind: 'ended' })
    expect(b.w.server.alive(b.w.jar)).toBeNull()
  })

  it('the /me of a sign-in: 4 s', async () => {
    await open({ tabs: 1, cookie: 'none' })
    await b.run(act.fault('/me', 'hang-before'), act.login(0, 'ana'), act.rest())
    expect(lasted(b.sent('/me').at(-1)!)).toBe(4_000)
  })

  it('a request without credentials has no limit of its own', async () => {
    await open()
    await b.run(act.get(0, 1), act.mutate(0))
    await b.slow(/\/data/, 29_000)
    await b.run(act.rest())
    expect(b.op('get').outcome).toMatchObject({ kind: 'response', status: 200 })
    expect(b.op('mutate').outcome).toMatchObject({ kind: 'response', status: 200 })
  })

  /** Renewed after sleeping in some of its `/me`, and closed elsewhere before it is sent again. */
  async function invitationAsleep(sleeps: number) {
    await open()
    await b.run(act.accept(0), act.rest(), act.expire())
    const before = b.sent('/me').length
    const asleep = async () => {
      await b.f.until(b.w, /\/me #\d+ body/)
      await b.run(act.sleep(6_000, false), act.step(1))
    }
    await b.run(act.invitationPassword(0))
    if (sleeps > 0) await asleep()
    await b.f.until(b.w, /renew #\d+ body/)
    await b.f.until(b.w, /invitations\/password #\d+ arrives/)
    await b.run(act.revoke('ines'))
    if (sleeps > 1) await asleep()
    await b.run(act.rest())
    expect(b.op('invitation-password').outcome).toEqual({ kind: 'ended' })
    expect(b.w.jar).toBeNull()
    return b.sent('/me').length - before
  }

  it.each([
    [0, 4],
    [1, 5],
  ])('an invitation that sleeps %i times and is closed elsewhere: %i /me', async (n, mes) => {
    expect(await invitationAsleep(n)).toBe(mes)
  })

  it('the sign-out of an invitation whose session is over: 10 s', async () => {
    await open()
    await b.run(act.accept(0), act.rest(), act.revoke('ines'))
    await b.run(act.fault('/auth/logout', 'hang-before'), act.invitationPassword(0), act.rest())
    expect(lasted(b.sent('/auth/logout').at(-1)!)).toBe(10_000)
  })

  it('one turn: 14 s, and its last request gets what is left', async () => {
    await open()
    await b.run(act.accept(0), act.rest(), act.expire(), act.invitationPassword(0))
    await b.slow(/invitations\/password/, 8_000)
    await b.run(act.fault('/auth/session/renew', 'hang-before'))
    await b.f.until(b.w, /renew #\d+ arrives/)
    await b.run(act.fault('/me', 'hang-before'), act.rest())
    expect(lasted(b.sent('/me').at(-1)!)).toBe(2_000)
    const at = (type: string) => (b.w.seen.filter(e => e.type === type).at(-1) as any).mono
    expect(at('lock-released') - at('lock-granted')).toBe(14_000)
  })

  it('the wait for the lock: 15 s', async () => {
    await open()
    await b.run(act.expire(), act.get(0, 1))
    await b.f.until(b.w, /\/me #\d+ arrives/)
    await b.run(act.freeze(0), act.get(1, 1), act.step(6))
    const asked = b.w.mono
    await b.run(act.rest())
    const gaveUp = b.w.seen.find(e => e.type === 'wait-expired') as any
    expect(gaveUp).toMatchObject({ stopped: true, mono: asked + 15_000 })
  })

  it('renews in a turn: two, although there is time for a third', async () => {
    await open()
    const hang = act.fault('/auth/session/renew', 'hang-before')
    await b.run(act.expire(), hang, hang, hang, act.get(0, 1), act.rest())
    expect(b.sent('/auth/session/renew')).toHaveLength(2)
    expect(b.op('get').outcome).toEqual({ kind: 'unavailable' })
    expect(b.op('get').outcomeMono).toBe(8_000)
  })

  it.each([
    [4_000, 2],
    [3_999, 1],
  ])('the second renew with %i ms left', async (left, renews) => {
    await open()
    await b.run(act.expire(), act.fault('/auth/session/renew', 'hang-before'), act.get(0, 1))
    await b.slow(/\/me/, 3_000)
    await b.f.until(b.w, /renew #\d+ arrives/)
    await b.run(act.step(1))
    await b.w.advance(4_000)
    await b.slow(/\/me/, 14_000 - 7_000 - left)
    await b.run(act.rest())
    expect(b.sent('/auth/session/renew')).toHaveLength(renews)
  })

  it.each([
    [5_000, 1],
    [5_001, 2],
    [-1, 2],
  ])('a 401 of /me that is %i ms old', async (age, asks) => {
    await open()
    await b.run(act.expire(), act.get(0, 1))
    await b.f.until(b.w, /\/me #\d+ arrives/)
    const before = b.sent('/me').length - 1
    if (age < 0) b.w.wallOffset += age
    else await b.run(act.sleep(age, false))
    await b.f.until(b.w, /renew #\d+ arrives/)
    expect(b.sent('/me').length - before).toBe(asks)
    await b.run(act.rest())
    expect(b.op('get').outcome).toMatchObject({ status: 200 })
  })

  it.each([
    [60_000, 2],
    [60_001, 1],
    [-1, 1],
  ])('a mutation clicked %i ms before', async (age, times) => {
    await open()
    await b.run(act.expire(), act.mutate(0))
    await b.f.until(b.w, /asks for the lock/)
    if (age < 0) b.w.wallOffset += age
    else await b.run(act.sleep(age, false))
    await b.run(act.rest())
    expect(b.sent('/mutate')).toHaveLength(times)
    if (times === 1) expect(b.op('mutate').outcome).toEqual({ kind: 'stale' })
  })

  it.each([
    [60_000, 1],
    [60_001, 0],
  ])('a password change clicked %i ms before', async (age, times) => {
    await open()
    await b.run(act.password(0, true))
    await b.f.until(b.w, /asks for the lock/)
    await b.run(act.sleep(age, false), act.rest())
    expect(b.sent('/me/password')).toHaveLength(times)
  })

  it('a password change looks at the fence before its minute', async () => {
    await open()
    await b.run(act.password(0, true))
    await b.f.until(b.w, /0\.1 asks for the lock/)
    await b.run(act.fault('/auth/logout', '503'), act.logout(1), act.sleep(61_000, false))
    await b.run(act.rest())
    expect(b.sent('/me/password')).toEqual([])
    expect(b.op('password').outcome).toEqual({ kind: 'ended' })
  })

  it('and its minute after /me, right before the change', async () => {
    await open()
    await b.run(act.password(0, true))
    await b.f.until(b.w, /\/me #\d+ headers/)
    await b.run(act.sleep(60_001, false), act.rest())
    expect(b.sent('/me/password')).toEqual([])
    expect(b.op('password').outcome).toEqual({ kind: 'stale' })
  })

  it.each(
    [
      ['login', '/auth/password-login', () => act.login(0, 'ana')] as const,
      ['accept', '/invitations/accept', () => act.accept(0)] as const,
      ['reset', '/invitations/password-reset', () => act.reset(0, 'ana')] as const,
      ['invitation-password', '/invitations/password', () => act.invitationPassword(0)] as const,
    ].flatMap(form => [
      [form[0], 60_000, 1, form[1], form[2]] as const,
      [form[0], 60_001, 0, form[1], form[2]] as const,
      [form[0], -1, 0, form[1], form[2]] as const,
    ])
  )('%s clicked %i ms before its turn', async (kind, age, times, path, click) => {
    await open()
    if (kind === 'login') await b.run(act.logout(0), act.rest())
    if (kind === 'invitation-password') await b.run(act.accept(0), act.rest())
    await b.run(click())
    await b.f.until(b.w, /0\.1 asks for the lock/)
    if (age < 0) b.w.wallOffset += age
    else await b.run(act.sleep(age, false))
    await b.run(act.rest())
    expect(b.sent(path)).toHaveLength(times)
    if (times === 0) expect(b.op(kind).outcome).toEqual({ kind: 'stale' })
    // It was not sent, so the same form can be sent again.
    await b.run(click(), act.rest())
    expect(b.op(kind).outcome).toMatchObject({ kind: 'response' })
  })

  it('the invitation password counts its minute from the click, not from its turn', async () => {
    await open()
    await b.run(act.accept(0), act.rest(), act.expire(), act.invitationPassword(0))
    await b.f.until(b.w, /0\.1 asks for the lock/)
    await b.run(act.sleep(40_000, false))
    await b.f.until(b.w, /renew #\d+ body/)
    await b.run(act.sleep(20_001, false), act.rest())
    expect(b.sent('/invitations/password')).toHaveLength(1)
    expect(b.op('invitation-password').outcome).toEqual({ kind: 'unavailable' })
  })

  it('a read has no age: it is sent again however late', async () => {
    await open()
    await b.run(act.expire(), act.get(0, 1))
    await b.f.until(b.w, /asks for the lock/)
    await b.run(act.sleep(3_000_000, false), act.rest())
    expect(b.op('get').outcome).toMatchObject({ kind: 'response', status: 200 })
  })

  it.each([
    [60_000, 2],
    [60_001, 1],
    [-1, 1],
  ])('the invitation password clicked %i ms before', async (age, times) => {
    await open()
    await b.run(act.accept(0), act.rest(), act.expire(), act.invitationPassword(0))
    await b.f.until(b.w, /renew #\d+ body/)
    if (age < 0) b.w.wallOffset += age
    else await b.run(act.sleep(age, false))
    await b.run(act.rest())
    expect(b.sent('/invitations/password')).toHaveLength(times)
    if (times === 1) expect(b.op('invitation-password').outcome).toEqual({ kind: 'unavailable' })
  })

  it.each([
    [4_000, 2],
    [4_001, 1],
  ])('the invitation password renewed in %i ms', async (spent, times) => {
    await open()
    await b.run(act.accept(0), act.rest(), act.expire(), act.invitationPassword(0))
    await b.slow(/invitations\/password/, spent - 3_000)
    await b.slow(/renew/, 3_000)
    await b.f.until(b.w, /\/me #\d+ arrives/)
    if (times === 2) await b.run(act.fault('/invitations/password', 'hang-before'))
    await b.run(act.rest())
    expect(b.sent('/invitations/password')).toHaveLength(times)
    if (times === 2) return expect(lasted(b.sent('/invitations/password')[1]!)).toBe(10_000)
    expect(b.op('invitation-password').outcome).toEqual({ kind: 'unavailable' })
    // It is not a dead end: the session is renewed now, and one trip is enough.
    const before = b.w.requests.length
    await b.run(act.invitationPassword(0), act.rest())
    expect(b.op('invitation-password').outcome).toMatchObject({ status: 200 })
    expect(b.paths(before)).toEqual(['/invitations/password'])
  })

  it.each([
    [250, 200],
    [500, 200],
    [1_000, 200],
    [1_001, undefined],
  ])('the usual recovery of the invitation with trips of %i ms', async (trip, status) => {
    await open()
    await b.run(act.accept(0), act.rest(), act.expire(), act.invitationPassword(0))
    for (const path of [/invitations\/password/, /\/me/, /renew/, /\/me/]) await b.slow(path, trip)
    await b.run(act.rest())
    expect(b.op('invitation-password').outcome.status).toBe(status)
  })
})
