import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import bcrypt from 'bcryptjs'
import { Pool } from 'pg'
import { FakeServer, type Outage, type Token } from '../../profile-ui/session-model/fakeServer.js'
import type { EdgeReply } from './helpers/externalEdge.js'
import {
  type ProfileSessionPair,
  UNREACHABLE,
  cookieLeftBy,
  createProfileSessionPair,
  serve,
} from './helpers/profileSessionPair.js'
import { type SessionUser, userSessionV2Database } from './helpers/userSessionV2World.js'
import { v2Issuance } from './helpers/v2IssuanceSwitch.js'
import './realPostgres.requirement.ts'

// The model of Profile UI's session runs on a fake of the edge and control-api. Here the fake gets
// the same requests as both real services on real Postgres, with every cookie a browser can present,
// and has to answer the same and leave the same sessions, passwords and invitation behind. What is
// not compared is listed in the fake.
//
// Time passes by moving the sessions into the past and signing the same claims again.

vi.mock('../src/services/access/userAccessRuntimePolicy.js', async importOriginal => {
  const { switchableRuntimePolicy } = await import('./helpers/v2IssuanceSwitch.js')
  return switchableRuntimePolicy(importOriginal)
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

// Each limit is tried from both sides. Postgres' clock keeps running, so the margins are seconds.
const DAY = 86_400
/** A token lives 3,600 s, and 5 more are tolerated. */
const TOLERATED = 3_602
const PAST_EXPIRY = 3_610
/** The overlap lasts 10 s, and up to one more in Postgres, which truncates to the second. */
const IN_OVERLAP = 5
const PAST_OVERLAP = 14
const IDLE = 14 * DAY
const ABSOLUTE = 30 * DAY
const MINUTE = 60
/** How far apart two counts of seconds of the same thing may be. */
const COUNT_MARGIN = 3
const PEOPLE = ['ana', 'luis', 'ines'] as const
type Person = (typeof PEOPLE)[number]
const passwordOf = (who: Person) => `fixture-password-of-${who}`
const WRONG = 'fixture-wrong-password'

/** Why control-api ended a session, in the words of the fake. */
const REASONS: Record<string, string> = {
  representation_reuse: 'reuse',
  logout_all: 'elsewhere',
  password_changed: 'password',
  idle_expired: 'expired',
  absolute_expired: 'expired',
}

const CONDITIONS = [
  'in force',
  'expired',
  'revoked, in force',
  'revoked, expired',
  'superseded, in force',
  'superseded, expired',
] as const
/** Only for the routes about the session itself. */
const LIMITS = [
  'just rotated',
  'previous in the overlap, in force',
  'previous in the overlap, expired',
  'in the tolerance',
  'a minute before the idle limit',
  'a minute past the idle limit',
  'a minute before the idle limit since its last use',
  'past the idle limit, its previous one renewed in the overlap',
  'a minute before the absolute limit',
  'a minute past the absolute limit',
] as const
type Condition = (typeof CONDITIONS)[number] | (typeof LIMITS)[number]
type Cookie = 'none' | 'malformed' | `${'own' | 'other'} · ${Condition}`
const COOKIES: Cookie[] = [
  'none',
  'malformed',
  ...CONDITIONS.map(condition => `own · ${condition}` as const),
  'other · in force',
  'other · expired',
  'other · revoked, in force',
  'other · revoked, expired',
]
const SESSION_COOKIES: Cookie[] = [
  ...COOKIES,
  ...LIMITS.map(condition => `own · ${condition}` as const),
]

/**
 * For the routes that never read the cookie and hash a password on every request, which is slow:
 * enough to see that no session on the browser changes the answer.
 */
const COOKIES_IGNORED: Cookie[] = [
  'none',
  'own · in force',
  'own · revoked, in force',
  'other · in force',
]

type World = {
  people: Record<Person, SessionUser>
  invitation: { id: string; link: string }
  reset: { id: string; link: string }
}
/** Ids and passwords are written differently on each side. */
type Bodies = { real: Record<string, unknown>; fake: Record<string, unknown> }
type Case = {
  name: string
  method: string
  path: string
  /** The route of the edge that stands for this one of the fake. */
  realRoute?: [string, string]
  cookies?: Cookie[]
  /** Whose request it is. */
  owner: Person
  /** What happened to the invitation before. */
  invitation?: 'pending' | 'accepted' | 'password set'
  usedReset?: boolean
  /** For whom it says it is: Ana, who the page shows, or nobody. */
  expects?: 'ana' | 'nobody'
  body?: (world: World) => Bodies
}

const linkOf = ({ invitation, people }: World) => ({
  token: invitation.link,
  email: people.ines.email,
})
const login =
  (who: Person, right: boolean) =>
  ({ people }: World): Bodies => {
    const { email } = people[who]
    return {
      real: { email, password: right ? passwordOf(who) : WRONG },
      fake: { email, password: right ? 'right' : 'wrong' },
    }
  }
const change = (who: Person, right: boolean) => (): Bodies => ({
  real: { currentPassword: right ? passwordOf(who) : WRONG, newPassword: 'fixture-new-password' },
  fake: { currentPassword: JSON.stringify({ op: 1, right, of: who }) },
})
const firstPassword =
  (withLink: boolean) =>
  (world: World): Bodies => {
    const proof = withLink ? linkOf(world) : {}
    return {
      real: { ...proof, invitationId: world.invitation.id, password: 'fixture-first-password' },
      fake: { ...proof, invitationId: 'ines', op: 1 },
    }
  }
const reset = ({ reset: { id, link }, people }: World): Bodies => {
  const proof = { token: link, email: people.ana.email, invitationId: id }
  return { real: { ...proof, password: 'fixture-reset-password' }, fake: proof }
}
const profile =
  (saysWhose: boolean) =>
  ({ people }: World): Bodies => ({
    real: {
      ...(saysWhose ? { userId: people.ana.userId } : {}),
      displayName: 'Saved',
      channels: [],
    },
    fake: { ...(saysWhose ? { userId: 'ana' } : {}), op: 1 },
  })

const post = { method: 'POST', owner: 'ana' } as const
const signIn = { ...post, path: '/auth/password-login', cookies: COOKIES_IGNORED }
const recover = { ...post, path: '/invitations/password-reset', cookies: COOKIES_IGNORED }
const put = { method: 'PUT', owner: 'ana' } as const
const STATES = ['pending', 'accepted', 'password set'] as const
const PREFERENCES = '/me/notification-preferences'
const write = {
  ...post,
  path: '/mutate',
  realRoute: ['PUT', PREFERENCES] as [string, string],
  body: () => ({
    real: { preferredMedium: null, channelFallbackEnabled: false },
    fake: { op: 1 },
  }),
}
const read = {
  method: 'GET',
  owner: 'ana',
  path: '/data',
  realRoute: ['GET', PREFERENCES],
} satisfies Omit<Case, 'name'>
const CASES: Case[] = [
  { name: 'renew', ...post, path: '/auth/session/renew', cookies: SESSION_COOKIES },
  { name: 'me', method: 'GET', owner: 'ana', path: '/me', cookies: SESSION_COOKIES },
  { name: 'logout', ...post, path: '/auth/logout', cookies: SESSION_COOKIES },
  { name: 'login', ...signIn, body: login('ana', true) },
  { name: 'login, wrong', ...signIn, body: login('ana', false) },
  { name: 'login, account without password', ...signIn, body: login('ines', true) },
  ...STATES.map(invitation => ({
    name: `accept, ${invitation}`,
    ...post,
    path: '/invitations/accept',
    owner: 'ines' as const,
    invitation,
    body: (world: World) => ({ real: linkOf(world), fake: linkOf(world) }),
  })),
  ...[true, false].flatMap(withLink =>
    STATES.map(invitation => ({
      name: `first password, ${invitation}, ${withLink ? 'with' : 'without'} the link`,
      ...post,
      path: '/invitations/password',
      owner: 'ines' as const,
      invitation,
      body: firstPassword(withLink),
    }))
  ),
  { name: 'reset', ...recover, body: reset },
  { name: 'reset, used link', ...recover, usedReset: true, body: reset },
  { name: 'profile, says whose', ...put, path: '/me/profile', body: profile(true) },
  { name: 'profile, does not say whose', ...put, path: '/me/profile', body: profile(false) },
  { name: 'password, right', ...put, path: '/me/password', body: change('ana', true) },
  { name: 'password, wrong', ...put, path: '/me/password', body: change('ana', false) },
  {
    name: 'password, account without one',
    ...put,
    path: '/me/password',
    owner: 'ines',
    invitation: 'accepted',
    body: change('ines', true),
  },
  // Any other read and any other write of the session stand behind these two.
  { name: 'read', ...read },
  { name: 'write', ...write },
  // And what says for whom it is: the page sends it with its changes, and the edge looks at it
  // wherever it authenticates in the common way.
  ...[
    { name: 'write', ...write },
    { name: 'profile', ...put, path: '/me/profile', body: profile(true) },
    { name: 'password, right', ...put, path: '/me/password', body: change('ana', true) },
    { name: 'read', ...read },
    { name: 'me', method: 'GET', owner: 'ana' as const, path: '/me' },
    { name: 'logout', ...post, path: '/auth/logout' },
  ].map(c => ({ ...c, name: `${c.name}, for ana`, expects: 'ana' as const })),
  { name: 'write, for nobody', ...write, expects: 'nobody' },
]

type Side = {
  status: number
  code: string
  cookie: string
  session: string
  alive: string
  passwords: string
  invitation: string
  /** Whose data the answer brings, on the routes where the page reads it. */
  me?: string
  expiresIn?: number
  next?: string
}

describeRealPostgres('the fake server of the session model', () => {
  let pair: ProfileSessionPair
  let adminPool: Pool | undefined
  const database = userSessionV2Database()
  let hashes: Record<Person, string>
  /** What the cases without a working control-api open. */
  const closing: Array<() => Promise<void>> = []

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pair = await createProfileSessionPair(adminUrl!, database)
    const [ana, luis, ines] = await Promise.all(PEOPLE.map(who => bcrypt.hash(passwordOf(who), 12)))
    hashes = { ana: ana!, luis: luis!, ines: ines! }
  }, 120_000)
  afterAll(async () => {
    try {
      try {
        for (const close of closing) await close()
      } finally {
        try {
          await pair?.close()
        } finally {
          await adminPool?.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
        }
      }
    } finally {
      await adminPool?.end()
    }
  })

  const codeOf = (status: number, body: any): string => {
    if (status >= 400) {
      const error = typeof body?.error === 'string' ? body.error : body?.error?.code
      return [error, body?.code].filter(Boolean).join(' / ')
    }
    const presented = body?.sessionPresented
    return `${body?.replay ? 'replay' : ''}${presented === undefined ? '' : `presented ${presented}`}`
  }

  /** One browser over the real pair and its double, taken to where the request is made. */
  async function openWorld() {
    const { w } = pair
    const people = {} as Record<Person, SessionUser>
    for (const who of PEOPLE) {
      people[who] = await w.newUser()
      if (who === 'ines') continue
      await w.side.query('UPDATE users SET password_hash = $2 WHERE id = $1', [
        people[who].userId,
        hashes[who],
      ])
    }
    const world: World = {
      people,
      invitation: await pair.invite(people.ines.email, 'member_invitation'),
      reset: await pair.invite(people.ana.email, 'password_reset'),
    }
    const users = PEOPLE.map(who => ({ id: who, email: people[who].email }))
    let now = 1_000_000
    const fake = new FakeServer(
      () => now,
      users,
      0,
      () => {}
    )
    fake.passwordless.add('ines')
    const pass = async (seconds: number) => {
      now += seconds
      for (const who of PEOPLE) await w.age(w.side, people[who].userId, seconds)
    }
    return { world, users, fake, pass }
  }
  type Opened = Awaited<ReturnType<typeof openWorld>>

  async function prepareLinks(c: Case, { world, fake }: Opened) {
    if (c.invitation && c.invitation !== 'pending') {
      const accepted = await pair.send('POST', '/invitations/accept', null, linkOf(world))
      const double = fake.handle('POST', '/invitations/accept', null, linkOf(world))
      if (c.invitation === 'password set') {
        const body = firstPassword(true)(world)
        await pair.send('POST', '/invitations/password', cookieLeftBy(accepted)!, body.real)
        fake.handle('POST', '/invitations/password', double.cookie!, body.fake)
        fake.effects.length = 0
      }
    }
    if (c.usedReset) {
      const used = reset(world)
      await pair.send('POST', c.path, null, used.real)
      fake.handle('POST', c.path, null, used.fake)
    }
  }

  async function present(
    cookie: Cookie,
    owner: Person,
    { world, users, fake, pass }: Opened
  ): Promise<{ real: string | null; double: Token | null }> {
    if (cookie === 'none') return { real: null, double: null }
    if (cookie === 'malformed') {
      const double = { name: 'malformed', sid: 'none', iat: 0, exp: -Infinity }
      return { real: 'fixture-unreadable-token', double }
    }
    const [whose, condition] = cookie.split(' · ') as ['own' | 'other', Condition]
    const holder = whose === 'own' ? owner : owner === 'ana' ? 'luis' : 'ana'
    const user = users.find(({ id }) => id === holder)!
    const issued = await pair.w.login(world.people[holder])
    const opened = fake.open(user)
    type Held = { real: string; double: Token }
    const first: Held = { real: issued, double: opened }
    const renew = async ({ real, double }: Held): Promise<Held> => ({
      real: cookieLeftBy(await pair.send('POST', '/auth/session/renew', real))!,
      double: fake.handle('POST', '/auth/session/renew', double, {}).cookie!,
    })
    /** Lets `seconds` pass for a token that has just been issued. */
    const after = async (seconds: number, { real, double }: Held = first): Promise<Held> => {
      await pass(seconds)
      return { real: pair.issuedBefore(real, seconds), double }
    }
    const age = condition.endsWith('expired') ? PAST_EXPIRY : PAST_OVERLAP
    switch (condition) {
      case 'just rotated':
        return renew(first)
      case 'previous in the overlap, in force':
        await renew(first)
        return after(IN_OVERLAP)
      case 'previous in the overlap, expired':
        await renew(await after(PAST_EXPIRY))
        await pass(IN_OVERLAP)
        return { real: pair.issuedBefore(issued, PAST_EXPIRY + IN_OVERLAP), double: opened }
      case 'in the tolerance':
        return after(TOLERATED)
      case 'a minute before the idle limit':
        return after(IDLE - MINUTE)
      case 'a minute past the idle limit':
        return after(IDLE + MINUTE)
      case 'a minute before the idle limit since its last use': {
        const used = await after(MINUTE * 30)
        await pair.send('GET', '/me', used.real)
        fake.handle('GET', '/me', used.double, {})
        await pass(IDLE - MINUTE)
        return {
          real: pair.issuedBefore(issued, MINUTE * 30 + IDLE - MINUTE),
          double: opened,
        }
      }
      case 'past the idle limit, its previous one renewed in the overlap': {
        // Past the limit counted from the rotation, and short of it from that second renewal.
        const current = await renew(first)
        await pass(IN_OVERLAP)
        const again = await renew({
          real: pair.issuedBefore(issued, IN_OVERLAP),
          double: opened,
        })
        expect(again.double).toBe(current.double)
        const rest = IDLE - IN_OVERLAP + 2
        await pass(rest)
        return { real: pair.issuedBefore(current.real, IN_OVERLAP + rest), double: current.double }
      }
      case 'a minute before the absolute limit':
      case 'a minute past the absolute limit': {
        // Renewed on the way, so that it is never idle for too long.
        const third = ABSOLUTE / 3
        const second = await renew(await after(third))
        const last = await renew(await after(third, second))
        return after(third + (condition.includes('past') ? MINUTE : -MINUTE), last)
      }
    }
    if (condition.startsWith('superseded')) await renew(first)
    const old = await after(age)
    if (condition.startsWith('revoked')) {
      await pair.endSessions(world.people[holder])
      fake.revokeUser(user, 'elsewhere')
    }
    return old
  }

  /** The person a body names, with the id and the address of the same one. */
  const personIn = (people: World['people'], me: any): string => {
    const named = PEOPLE.find(who => [who, people[who].userId].includes(me?.id))
    return `${named} at the address of ${PEOPLE.find(who => people[who].email === me?.email)}`
  }
  const readByThePage = (c: Pick<Case, 'path'>, { people }: World, status: number, body: any) => ({
    ...(status === 200 && c.path === '/me' ? { me: personIn(people, body) } : {}),
    ...(status === 200 && c.path === '/auth/password-login'
      ? { me: personIn(people, body.me) }
      : {}),
    ...(status === 200 && c.path === '/auth/session/renew'
      ? { expiresIn: body.expiresInSeconds as number }
      : {}),
  })

  async function passwordsOf({ people }: World) {
    const { rows } = await pair.w.side.query(
      'SELECT id::text AS id, password_hash FROM users WHERE id = ANY($1)',
      [PEOPLE.map(who => people[who].userId)]
    )
    return new Map(rows.map(row => [row.id, row.password_hash] as const))
  }

  async function leftBehind(
    { world }: Opened,
    reply: EdgeReply,
    token: string | null,
    before: Map<string, string | null>
  ): Promise<Side> {
    const { people } = world
    const { rows } = await pair.w.side.query(
      `SELECT sid::text AS sid, user_id::text AS user_id, revoked_at, revocation_reason
         FROM external_user_sessions WHERE user_id = ANY($1)`,
      [PEOPLE.map(who => people[who].userId)]
    )
    const after = await passwordsOf(world)
    const sid = token?.includes('.') ? pair.w.claimsOf(token).sid : null
    const row = rows.find(r => r.sid === sid)
    const cookie = cookieLeftBy(reply)
    const ownerOf = (value: string) =>
      PEOPLE.find(who => people[who].userId === pair.w.claimsOf(value).sub)
    const invitation = await pair.w.side.query('SELECT status FROM invitations WHERE id = $1', [
      world.invitation.id,
    ])
    return {
      status: reply.status,
      code: codeOf(reply.status, reply.body),
      cookie:
        cookie === undefined
          ? 'kept'
          : cookie === null
            ? 'deleted'
            : cookie === token
              ? 'the same'
              : `new, of ${ownerOf(cookie)}`,
      session: row
        ? row.revoked_at
          ? (REASONS[row.revocation_reason] ?? row.revocation_reason)
          : 'alive'
        : sid
          ? 'purged'
          : 'none',
      alive: PEOPLE.map(
        who => rows.filter(r => r.user_id === people[who].userId && !r.revoked_at).length
      ).join(),
      passwords: PEOPLE.filter(
        who => before.get(people[who].userId) !== after.get(people[who].userId)
      ).join(),
      invitation: invitation.rows[0].status,
    }
  }

  function leftByTheFake(
    c: Case,
    { fake }: Opened,
    answer: ReturnType<FakeServer['handle']>,
    token: Token | null,
    real: Side
  ): Side {
    const row = token && fake.sessions.get(token.sid)
    const { cookie } = answer
    const isReset = c.path === '/invitations/password-reset'
    return {
      status: answer.status,
      code: codeOf(answer.status, answer.body),
      cookie:
        cookie === undefined
          ? 'kept'
          : cookie === null
            ? 'deleted'
            : cookie === token
              ? 'the same'
              : `new, of ${fake.alive(cookie)?.id}`,
      // A sign-in purges the rows that were over, which nobody outside can tell.
      session: !row
        ? 'none'
        : row.revoked && real.session === 'purged'
          ? 'purged'
          : (row.revoked ?? 'alive'),
      alive: PEOPLE.map(
        who => [...fake.sessions.values()].filter(s => s.user.id === who && !s.revoked).length
      ).join(),
      passwords:
        isReset && answer.status === 200
          ? 'ana'
          : fake.effects
              .filter(effect => effect.kind.endsWith('password'))
              .map(effect => effect.user.id)
              .join(),
      invitation: fake.accepted.has('ines') ? 'accepted' : 'pending',
    }
  }

  type Mode = { v2: boolean; outage?: { kind: Outage; controlApi: string } }

  async function compareOne(c: Case, cookie: Cookie, { v2, outage }: Mode) {
    const opened = await openWorld()
    const { world, fake } = opened
    await prepareLinks(c, opened)
    const { real: token, double } = await present(cookie, c.owner, opened)
    const before = await passwordsOf(world)
    const body = c.body?.(world)
    const [method, path] = c.realRoute ?? [c.method, c.path]
    await pair.openPasswordPace()

    fake.issuesV2 = v2
    v2Issuance.on = v2
    if (outage) pair.edge.callControlApiAt(outage.controlApi)
    // The page knows whose it is by the id that `/me` gave it.
    const idOf = { ana: world.people.ana.userId, nobody: '' }
    const headers = c.expects ? { 'x-evenfire-expected-user': idOf[c.expects] } : undefined
    const expected = c.expects ? { ana: 'ana', nobody: '' }[c.expects] : null
    const reply = await pair.send(method, path, token, body?.real, headers).finally(() => {
      v2Issuance.on = true
      pair.edge.callControlApiAt(pair.w.base)
    })
    const answer = outage
      ? fake.fail(outage.kind, c.method, c.path, double, body?.fake ?? {}, expected)
      : fake.handle(c.method, c.path, double, body?.fake ?? {}, true, expected)

    const real = await leftBehind(opened, reply, token, before)
    const said = leftByTheFake(c, opened, answer, double, real)
    Object.assign(real, readByThePage(c, world, reply.status, reply.body))
    Object.assign(said, readByThePage(c, world, answer.status, answer.body))
    if (Math.abs(real.expiresIn! - said.expiresIn!) <= COUNT_MARGIN) {
      said.expiresIn = real.expiresIn
    }
    if (c.cookies === SESSION_COOKIES) {
      // What the browser is told next, with the cookie it was left with.
      const left = cookieLeftBy(reply)
      const next = await pair.send('GET', '/me', left === undefined ? token : left)
      const nextSaid = fake.handle(
        'GET',
        '/me',
        answer.cookie === undefined ? double : answer.cookie,
        {}
      )
      const seen = ({ status, body }: { status: number; body: unknown }) =>
        `${status} ${status === 200 ? personIn(world.people, body) : codeOf(status, body)}`
      real.next = seen(next)
      said.next = seen(nextSaid)
    }
    return { real, said }
  }

  async function compare(c: Case, mode: Mode) {
    const real: Record<string, Side> = {}
    const said: Record<string, Side> = {}
    for (const cookie of c.cookies ?? COOKIES) {
      const one = await compareOne(c, cookie, mode)
      real[cookie] = one.real
      said[cookie] = one.said
    }
    expect(said).toEqual(real)
  }

  it.each(CASES.map(c => [c.name, c] as const))(
    'answers like the real one: %s',
    (_name, c) => compare(c, { v2: true }),
    60_000
  )

  it.each(CASES.map(c => [c.name, c] as const))(
    'answers like the real one with V2 turned off: %s',
    (_name, c) => compare(c, { v2: false }),
    60_000
  )

  describe('while control-api fails', () => {
    type Said = { status: number; headers: Record<string, string>; text: string }
    const outages = {} as Record<Outage, string>

    beforeAll(async () => {
      const { w, config } = pair
      const ask = async (
        base: string,
        method: string,
        path: string,
        o: { token?: string; body?: unknown } = {}
      ): Promise<Said> => {
        const reply = await fetch(`${base}${path}`, {
          method,
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${w.serviceToken}`,
            'x-service-token': 'external-rest-api',
            ...(o.token ? { 'x-user-session-token': o.token } : {}),
          },
          ...(o.body ? { body: JSON.stringify(o.body) } : {}),
        })
        const headers = Object.fromEntries(
          ['content-type', 'retry-after'].flatMap(name => {
            const value = reply.headers.get(name)
            return value ? [[name, value]] : []
          })
        )
        return { status: reply.status, headers, text: await reply.text() }
      }
      const user = await w.newUser()
      const token = await w.login(user)
      const me = `/external/users/${user.userId}/me`

      // A session that is fine, whose profile is read from a table that is not there.
      await w.side.query('ALTER TABLE team_members RENAME TO team_members_gone')
      const broken = await ask(w.base, 'GET', me, { token })
      await w.side.query('ALTER TABLE team_members_gone RENAME TO team_members')

      // Its limits are read once, when it starts.
      const limits = {
        approvalRlExternalClientIpPerMin: config.approvalRlExternalClientIpPerMin,
        approvalRlExternalEdgePerMin: config.approvalRlExternalEdgePerMin,
      }
      Object.assign(config, {
        approvalRlExternalClientIpPerMin: 0,
        approvalRlExternalEdgePerMin: 0,
      })
      const { createApp } = await import('../src/app.js')
      const { MockGateway } = await import('./mockGateway.js')
      const strict = await serve(createApp(new MockGateway() as never))
      closing.push(strict.close)
      Object.assign(config, limits)
      const limited = await ask(`${strict.url}/api/v1`, 'GET', me, { token })

      // The second of two sign-ins in a row goes over the pace of the whole service.
      const attempt = { body: { email: user.email, password: WRONG } }
      await ask(w.base, 'POST', '/external/auth/password-login', attempt)
      const paced = await ask(w.base, 'POST', '/external/auth/password-login', attempt)

      expect([broken.status, limited.status, paced.status]).toEqual([500, 429, 429])
      outages.down = UNREACHABLE
      for (const [kind, said] of [
        ['500', broken],
        ['429', limited],
        ['429 json', paced],
      ] as const) {
        const double = await serve((_req, res) => {
          res.writeHead(said.status, said.headers).end(said.text)
        })
        closing.push(double.close)
        outages[kind] = `${double.url}/api/v1`
      }
    }, 60_000)

    // Without control-api the state of the invitation or of the link changes nothing.
    const cases = CASES.filter(c => (c.invitation ?? 'accepted') === 'accepted' && !c.usedReset)

    it.each(
      (['down', '500', '429', '429 json'] as const).flatMap(kind =>
        cases.map(c => [kind, c.name, c] as const)
      )
    )(
      'answers like the edge does (%s): %s',
      (kind, _name, c) =>
        compare(
          { ...c, cookies: c.cookies === SESSION_COOKIES ? COOKIES : c.cookies },
          { v2: true, outage: { kind, controlApi: outages[kind] } }
        ),
      60_000
    )
  })
})
