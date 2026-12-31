import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import bcrypt from 'bcryptjs'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import { createExternalAuthRouter } from '../src/routes/external/auth.js'
import { createExternalInvitationsRouter } from '../src/routes/external/invitations.js'
import { createExternalMembersRouter } from '../src/routes/external/members.js'
import { createExternalTeamsRouter } from '../src/routes/external/teams.js'
import { createExternalUsersRouter } from '../src/routes/external/users.js'
import { CONTROL_UI_ADMIN_SESSION_COOKIE } from '../src/utils/auth/sessionCookies.js'
import {
  type Answer,
  type DesignationDeployments,
  type Row,
  createDesignationDeployments,
} from './helpers/designationDeployment.js'
import { fakeChannelGateway } from './helpers/fakeChannelGateway.js'
import { MigrationDatabases } from './helpers/migrationDatabases.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.js'

/** `token` is the one of the link, `row` the one that the invitation is stored with. */
type Sent = { email: string; token: string; row: string; purpose?: string }
const mail = vi.hoisted(() => ({
  sent: [] as Sent[],
  /** What happens once, while the next mail is on its way. */
  meanwhile: undefined as (() => Promise<unknown>) | undefined,
}))
vi.mock('../src/services/invitationFlowRegistrationService.js', () => ({
  registerAndSendInvitation: async (
    email: string,
    row: string,
    _team: unknown,
    _created: unknown,
    _expires: unknown,
    options?: { purpose?: string; check?: () => Promise<void> }
  ) => {
    await options?.check?.()
    // The mail service signs a token of its own for every link.
    const token = `fixture.${randomUUID()}.signature`
    mail.sent.push({ email, token, row, purpose: options?.purpose })
    const { meanwhile } = mail
    mail.meanwhile = undefined
    await meanwhile?.()
  },
  storeDesktopAuthorizationToken: vi.fn(),
  // Only a token of a link is accepted, for the address that it was sent to.
  validateInvitationFlowToken: async (token: string, email?: string) => {
    const link = mail.sent.find(sent => sent.token === token)
    if (!link || (email && link.email !== email)) throw new Error('not a link of this address')
    return { email: link.email, invitationUuid: link.row }
  },
}))

// Sessions that are stored, so that a test can see whether there is one.
vi.mock('../src/services/access/userAccessRuntimePolicy.js', async importOriginal => {
  const actual =
    await importOriginal<typeof import('../src/services/access/userAccessRuntimePolicy.js')>()
  return {
    ...actual,
    resolveEffectiveUserAccessPolicy: async (
      ...args: Parameters<typeof actual.resolveEffectiveUserAccessPolicy>
    ) => ({
      ...(await actual.resolveEffectiveUserAccessPolicy(...args)),
      acceptV2: true,
      issueV2: true,
    }),
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const PASSWORD = `fixture-${randomUUID()}`
const NEW_PASSWORD = `fixture-${randomUUID()}`

type Role = 'admin' | 'inviter' | 'member'
type Person = { id: string; email: string }
/** Somebody who administers two teams, with a session of the Profile UI. */
type TeamAdmin = Person & { session: string; team: string; second: string }
/** What the mail to the invited address contains. */
type Link = { id: string; email: string; token: string }

const uniqueAddress = (local = 'fixture') => `${local}-${randomUUID().slice(0, 8)}@example.test`
const refusal = (status: number, error: string) => ({ status, body: { error } })
const IS_ADMINISTRATOR = refusal(403, 'target_is_administrator')
const PROMOTED = { status: 200, body: expect.objectContaining({ outcome: 'changed' }) }

/** The last statement that changes the row of the person in a promotion or demotion. */
const CHANGES_THE_MARK = /UPDATE users\s+SET is_administrator/
const ACCEPTS = /UPDATE invitations\s+SET status = 'accepted'/
const NEW_HASH = /UPDATE users\s+SET password_hash/
const NEW_ROLE = /UPDATE team_members\s+SET role/
const RETIRES = /UPDATE users[\s\S]+lifecycle_state = 'retired'/
const STORES_AN_INVITATION = /INSERT INTO invitations\(/
/** The question whether the database has recorded old accounts. */
const RECORDED_MODE = 'SELECT mode FROM identity_authority'
/** The question whether whoever sends the request still is an administrator. */
const ASKS_AGAIN = /admin_authority_generation[\s\S]+control_admin_revoked_tokens/

describeRealPostgres('a team administrator and an administrator', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let d: DesignationDeployments
  let app: Express
  let members: Express
  let passwordHash: string
  let releases: (() => void)[] = []
  let running: Promise<unknown>[] = []

  beforeAll(async () => {
    passwordHash = await bcrypt.hash(PASSWORD, 12)
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    d = await createDesignationDeployments(databases, 'team_guards')
    app = createApp(new MockGateway() as never)
    members = express()
    members.use(express.json())
    members.use((req, _res, next) => {
      req.internalService = { name: 'external-rest-api' } as typeof req.internalService
      next()
    })
    const gateway = fakeChannelGateway({ channels: [] })
    members.use(createExternalAuthRouter(gateway))
    members.use(createExternalUsersRouter(gateway))
    members.use(createExternalTeamsRouter(gateway))
    members.use(createExternalInvitationsRouter(gateway))
    members.use(createExternalMembersRouter())
    members.use(clerumErrorHandler)
  }, 180_000)

  afterAll(async () => {
    try {
      await d?.close()
      await databases?.close(name => adminPool.query(`DROP DATABASE IF EXISTS ${name}`))
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    await d.use('unified')
    d.waitForLocks(60_000)
    await budgetsStartOver()
    mail.sent.length = 0
  })

  afterEach(async () => {
    // A test that has failed can leave somebody waiting, who would hold up the next one.
    for (const release of releases) release()
    releases = []
    await Promise.allSettled(running)
    running = []
  })

  // ── People ──────────────────────────────────────────────────────────────────

  /** So that no test waits for the pace of the checks, or for the limit of an address. */
  async function budgetsStartOver() {
    await d.db.query('TRUNCATE password_verification_pace')
    await d.db.query('DELETE FROM rate_limit_buckets')
  }

  /** Without a password: somebody who signs in through a provider only. */
  async function person(
    is: { administrator?: boolean; email?: string; hash?: string | null } = {}
  ): Promise<Person> {
    const { administrator = false, email = uniqueAddress(), hash = null } = is
    const { rows } = await d.db.query(
      `INSERT INTO users (email, name, password_hash, is_administrator)
       VALUES ($1, 'Fixture Name', $2, $3) RETURNING id::text AS id`,
      [email, hash, administrator]
    )
    return { id: (rows[0] as { id: string }).id, email }
  }

  const join = (team: string, id: string, role: Role = 'member') =>
    d.fixture().addMembership(team, id, role)

  async function teamAdmin(): Promise<TeamAdmin> {
    const who = await person()
    const [team, second] = [await d.fixture().seedTeam('team'), await d.fixture().seedTeam('team')]
    for (const id of [team, second]) await join(id, who.id, 'admin')
    return { ...who, team, second, session: await d.desktopSession(who.id, who.email) }
  }

  /** All of the account that a team administrator must not change. */
  async function accountOf(id: string): Promise<Row> {
    const [row] = await d.rowsOf('users', 'id = $1', [id])
    return row!
  }

  const rolesOf = async (id: string) =>
    Object.fromEntries(
      (await d.rowsOf('team_members', `user_id = $1 AND status = 'active'`, [id])).map(row => [
        row.team_id as string,
        row.role as Role,
      ])
    )

  const sessionsOf = (id: string) =>
    d.rowsOf('external_user_sessions', 'user_id = $1 AND revoked_at IS NULL', [id])

  /** An administrator gives somebody else another address. */
  async function changeAddress(who: Person, email: string) {
    const change = await d.send(await d.administrator(), 'post', `/users/${who.id}/email`, {
      email,
      observedEmail: who.email,
      observedGeneration: await d.generationOf(who.id),
    })
    expect(change.status).toBe(200)
  }

  const setPassword = (id: string) =>
    d.db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [id, passwordHash])

  // ── Requests with a session of a member ─────────────────────────────────────

  async function send(
    session: string | null,
    method: 'get' | 'post' | 'put' | 'patch' | 'delete',
    path: string,
    body: object = {}
  ): Promise<Answer> {
    const answer = await request(members)
      [method](`/external${path}`)
      .set(session === null ? {} : { 'x-user-session-token': session })
      .set('Idempotency-Key', randomUUID())
      .send(method === 'get' ? undefined : body)
    return { status: answer.status, body: answer.body as Row }
  }

  /** The link that the invited address gets. The team administrator never sees it. */
  async function invite(
    by: TeamAdmin,
    email: string,
    teams: Record<string, Role> = { [by.team]: 'member' }
  ): Promise<Link> {
    const answer = await send(by.session, 'post', '/members/invitations', {
      email,
      teams: Object.entries(teams).map(([teamId, role]) => ({ teamId, role })),
    })
    expect(answer.status).toBe(201)
    return { id: answer.body.id as string, email, token: mail.sent.at(-1)!.token }
  }

  const accept = ({ email, token }: Link) =>
    send(null, 'post', '/invitations/accept', { email, token, sessionContract: 'v2' })

  const firstPassword = (session: string, who: Person, link: Link, password = NEW_PASSWORD) =>
    send(session, 'post', '/invitations/password', {
      userId: who.id,
      email: who.email,
      invitationId: link.id,
      password,
    })

  /** "Forgot password" on the sign-in page. */
  async function askForReset(email: string) {
    const asked = await send(null, 'post', '/auth/password-reset/request', { email })
    expect(asked).toEqual({ status: 200, body: { requested: true } })
    const sent = mail.sent.at(-1)!
    expect(sent).toMatchObject({ email, purpose: 'password_reset' })
    const [row] = await d.rowsOf('invitations', 'token = $1', [sent.row])
    return { ...sent, id: row!.id as string }
  }

  /** Somebody opens the link of a reset and sets the password. */
  async function redeem({ email, token, row }: Sent): Promise<Answer> {
    const [reset] = await d.rowsOf('invitations', 'token = $1', [row])
    return send(null, 'post', '/invitations/password-token', {
      email,
      token,
      invitationId: reset!.id,
      password: NEW_PASSWORD,
    })
  }

  /** "Resend invite" in Control UI, for somebody who has no password yet. */
  const resendInvite = (by: { token: string }, id: string) =>
    d.send(by, 'post', `/users/${id}/invitations/password-setup/resend`)

  const removeAccount = (by: TeamAdmin, id: string) =>
    send(by.session, 'delete', `/members/${id}`, { reason: 'fixture' })

  const signInToControlUi = async (username: string, password: string) => {
    await budgetsStartOver()
    const { status } = await request(app)
      .post('/api/v1/admin/auth/login')
      .send({ username, password })
    return status
  }

  // ── Two at the same time ────────────────────────────────────────────────────

  /** Lets `work` go on until its transaction, which contains `statement`, would commit. */
  async function untilCommit<T>(statement: RegExp, work: () => Promise<T>) {
    const write = d.stopBefore(text => statement.test(text))
    releases.push(write.release)
    const result = work()
    running.push(result)
    await Promise.race([write.arrival, result])
    const commit = d.stopBefore(text => text === 'COMMIT')
    releases.push(commit.release)
    write.release()
    await Promise.race([commit.arrival, result])
    return { result, commit: commit.release }
  }

  const someoneWaits = () =>
    vi.waitFor(async () => {
      const { rows } = await d.owner().query(
        `SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`
      )
      expect(rows.length).toBeGreaterThan(0)
    }, 10_000)

  /** `second` begins when `first` has written and not committed, and has to wait for it. */
  async function race<A, B>(
    first: { statement: RegExp; run: () => Promise<A> },
    second: () => Promise<B>
  ): Promise<[A, B]> {
    const held = await untilCommit(first.statement, first.run)
    const later = second()
    running.push(later)
    await someoneWaits()
    held.commit()
    return [await held.result, await later]
  }

  // ── What is refused ─────────────────────────────────────────────────────────

  it('a team admin cannot reset, re-email, demote or retire a designated user', async () => {
    const by = await teamAdmin()
    const admin = await person({ administrator: true, hash: passwordHash })
    const colleague = await person({ hash: passwordHash })
    for (const { id } of [admin, colleague]) await join(by.team, id)
    const before = await accountOf(admin.id)

    /** What Control UI offers for a person, asked for with the session of the team admin. */
    const inControlUi = async (method: 'post' | 'delete', path: string) => {
      const answer = await request(app)
        [method](`/api/v1/admin/users/${admin.id}${path}`)
        .set('Cookie', `${CONTROL_UI_ADMIN_SESSION_COOKIE}=${by.session}`)
        .set('Idempotency-Key', randomUUID())
        .send({
          observedGeneration: before.admin_authority_generation,
          confirm: { action: path === '/demote' ? 'demote' : 'retire', userId: admin.id },
          email: uniqueAddress(),
          reason: 'fixture',
        })
      return answer.status
    }
    const own = {
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
      name: 'Other',
      email: by.email,
    }
    const refused = await d.changesOf(async () => ({
      demote: await inControlUi('post', '/demote'),
      email: await inControlUi('post', '/email'),
      setup: await inControlUi('post', '/invitations/password-setup/resend'),
      retire: await inControlUi('delete', ''),
      password: (await send(by.session, 'put', `/users/${admin.id}/password`, own)).status,
      profile: (await send(by.session, 'put', `/users/${admin.id}/profile`, own)).status,
      remove: await removeAccount(by, admin.id),
    }))

    expect(refused.result).toEqual({
      demote: 401,
      email: 401,
      setup: 401,
      retire: 401,
      password: 403,
      profile: 403,
      remove: IS_ADMINISTRATOR,
    })
    expect(refused.tables).not.toContain('users')
    expect(refused.tables).not.toContain('invitations')
    expect(refused.tables).not.toContain('team_members')
    expect(await accountOf(admin.id)).toEqual(before)
    // The same request about an ordinary member of the team.
    expect((await removeAccount(by, colleague.id)).status).toBe(200)
  })

  describe('an invitation of a team admin that an administrator has the address of', () => {
    type Scene = { by: TeamAdmin; link: Link; who: Person }
    const invited = async (is: { administrator: boolean }): Promise<Scene> => {
      const by = await teamAdmin()
      const who = await person(is)
      return { by, who, link: await invite(by, who.email) }
    }

    const states: Record<string, () => Promise<Scene>> = {
      pending: () => invited({ administrator: true }),
      resent: async () => {
        const scene = await invited({ administrator: true })
        const { by, link } = scene
        expect(await send(by.session, 'post', `/members/invitations/${link.id}/resend`)).toEqual({
          status: 200,
          body: { resent: true, id: link.id, email: link.email },
        })
        const [first, again] = mail.sent
        expect(again).toMatchObject({ email: link.email, row: first!.row })
        return { ...scene, link: { ...link, token: again!.token } }
      },
      'to an address that became the one of the administrator later': async () => {
        const by = await teamAdmin()
        const link = await invite(by, uniqueAddress('later'))
        const who = await person({ administrator: true })
        await changeAddress(who, link.email)
        return { by, link, who: { ...who, email: link.email } }
      },
      'to somebody who was promoted later': async () => {
        const scene = await invited({ administrator: false })
        expect(await d.promote(await d.administrator(), scene.who.id)).toEqual(PROMOTED)
        return scene
      },
    }

    it.each(Object.keys(states))('%s: gives its team and no session', async state => {
      const { by, link, who } = await states[state]!()
      const other = await d.fixture().seedTeam('other')
      await join(other, who.id, 'inviter')
      const before = await accountOf(who.id)

      const { result, tables } = await d.changesOf(() => accept(link))

      expect(result).toEqual({
        status: 200,
        body: expect.objectContaining({
          accepted: true,
          replay: true,
          signInRequired: true,
          userId: who.id,
        }),
      })
      expect(result.body).not.toHaveProperty('token')
      expect(result.body).not.toHaveProperty('sessionContract')
      expect(await sessionsOf(who.id)).toEqual([])
      expect(tables).not.toContain('users')
      expect(tables).not.toContain('external_user_sessions')
      expect(await accountOf(who.id)).toEqual(before)
      expect(await rolesOf(who.id)).toEqual({ [by.team]: 'member', [other]: 'inviter' })
    })

    it('accepted before: a second use changes nothing', async () => {
      const { link, who } = await invited({ administrator: true })
      expect((await accept(link)).status).toBe(200)
      const again = await d.changesOf(() => accept(link))
      expect(again.result).toMatchObject({ status: 200, body: { replay: true } })
      expect(again.result.body).not.toHaveProperty('token')
      // Nothing was added this time.
      expect(again.result.body).not.toHaveProperty('signInRequired')
      expect(again.tables).not.toContain('users')
      expect(again.tables).not.toContain('team_members')
      expect(await sessionsOf(who.id)).toEqual([])
    })

    it('changes the role in a team where the administrator is already, and only there', async () => {
      const by = await teamAdmin()
      const who = await person({ administrator: true })
      await join(by.team, who.id, 'inviter')
      await join(by.second, who.id, 'inviter')
      await accept(await invite(by, who.email, { [by.team]: 'admin' }))
      expect(await rolesOf(who.id)).toEqual({ [by.team]: 'admin', [by.second]: 'inviter' })
    })

    it('gives an ordinary member the session as before, and the first password', async () => {
      const { by, link, who } = await invited({ administrator: false })
      const answer = await accept(link)
      expect(answer).toMatchObject({ status: 200, body: { accepted: true, userId: who.id } })
      expect(answer.body).not.toHaveProperty('replay')
      expect(answer.body).not.toHaveProperty('signInRequired')
      expect(await sessionsOf(who.id)).toHaveLength(1)
      expect(await firstPassword(answer.body.token as string, who, link)).toMatchObject({
        status: 200,
        body: { passwordUpdated: true },
      })
      expect(await rolesOf(who.id)).toEqual({ [by.team]: 'member' })
    })

    it('gives no first password, whatever session the request has', async () => {
      const { link, who } = await invited({ administrator: true })
      await accept(link)
      const session = await d.desktopSession(who.id, who.email)
      const before = await accountOf(who.id)
      expect(await firstPassword(session, who, link)).toEqual(IS_ADMINISTRATOR)
      expect(await accountOf(who.id)).toEqual(before)
      expect(await sessionsOf(who.id)).toHaveLength(1)
      expect(await signInToControlUi(who.email, NEW_PASSWORD)).toBe(401)
    })

    it('gives none to somebody who was promoted after accepting', async () => {
      const { link, who } = await invited({ administrator: false })
      const session = (await accept(link)).body.token as string
      expect(await d.promote(await d.administrator(), who.id)).toEqual(PROMOTED)
      const before = await accountOf(who.id)
      expect(await firstPassword(session, who, link)).toEqual(IS_ADMINISTRATOR)
      expect(await accountOf(who.id)).toEqual(before)
      // The same session, once they are none.
      expect((await d.demote(await d.administrator(), who.id)).status).toBe(200)
      expect((await firstPassword(session, who, link)).status).toBe(200)
    })

    it('says that there is a password already, as before, to an administrator with one', async () => {
      const { link, who } = await invited({ administrator: true })
      await accept(link)
      await setPassword(who.id)
      expect(await firstPassword(await d.desktopSession(who.id, who.email), who, link)).toEqual(
        refusal(409, 'password_already_set')
      )
    })

    it('an administrator without a password gets one with a reset, and signs in', async () => {
      const { link, who } = await invited({ administrator: true })
      await accept(link)
      const session = await d.desktopSession(who.id, who.email)
      expect(await firstPassword(session, who, link)).toEqual(IS_ADMINISTRATOR)

      expect(await redeem(await askForReset(who.email))).toMatchObject({
        status: 200,
        body: { passwordUpdated: true },
      })
      expect(await signInToControlUi(who.email, NEW_PASSWORD)).toBe(200)
    })
  })

  describe('an invitation without a team', () => {
    /** Control UI sends it to a free address, and an administrator gets that one later. */
    async function olderThanTheAddress(hash: string | null) {
      const admin = await d.administrator()
      const email = uniqueAddress('free')
      const created = await d.send(admin, 'post', '/invitations', { email, name: 'Fixture' })
      expect(created.status).toBe(200)
      const link = { id: created.body.id as string, email, token: mail.sent.at(-1)!.token }
      const who = await person({ administrator: true, hash })
      await changeAddress(who, email)
      return { link, who: { ...who, email } }
    }

    it.each([
      { is: 'without a password', hash: () => null, refused: IS_ADMINISTRATOR },
      { is: 'with one', hash: () => passwordHash, refused: refusal(409, 'password_already_set') },
    ])('gives nothing of an administrator $is', async ({ hash, refused }) => {
      const { link, who } = await olderThanTheAddress(hash())
      const before = await accountOf(who.id)
      const accepted = await accept(link)
      expect(accepted).toMatchObject({ status: 200, body: { replay: true, userId: who.id } })
      expect(accepted.body).not.toHaveProperty('token')
      expect(await sessionsOf(who.id)).toEqual([])

      const session = await d.desktopSession(who.id, who.email)
      expect(await firstPassword(session, who, link)).toEqual(refused)
      expect(await accountOf(who.id)).toEqual(before)
      expect(await signInToControlUi(who.email, NEW_PASSWORD)).toBe(401)
    })

    it('gives an ordinary member the session and the first password as before', async () => {
      const email = uniqueAddress('colleague')
      const created = await d.send(await d.administrator(), 'post', '/invitations', {
        email,
        name: 'Fixture',
      })
      const link = { id: created.body.id as string, email, token: mail.sent.at(-1)!.token }
      const accepted = await accept(link)
      expect(accepted).toMatchObject({ status: 200, body: { accepted: true } })
      expect(accepted.body).not.toHaveProperty('replay')
      const who = { id: accepted.body.userId as string, email }
      expect(await firstPassword(accepted.body.token as string, who, link)).toMatchObject({
        status: 200,
        body: { passwordUpdated: true },
      })
    })
  })

  describe('an invitation of an old Control Admin account to the Desktop app', () => {
    /** It is still open although the accounts are unified. */
    async function stillOpen(is: { administrator: boolean }) {
      const team = await d.fixture().seedTeam('team')
      const who = await person(is)
      const purpose = 'admin_desktop_access'
      const id = await d.fixture().invite(who.email, { purpose, teamId: team })
      const [stored] = await d.rowsOf('invitations', 'id = $1', [id])
      const token = `fixture.${randomUUID()}.signature`
      mail.sent.push({ email: who.email, token, row: stored!.token as string, purpose })
      return { team, who, link: { id, email: who.email, token } }
    }

    it('gives an administrator its team only, like every other', async () => {
      const { team, who, link } = await stillOpen({ administrator: true })
      const before = await accountOf(who.id)
      const accepted = await accept(link)
      expect(accepted).toMatchObject({
        status: 200,
        body: { replay: true, signInRequired: true, userId: who.id },
      })
      expect(accepted.body).not.toHaveProperty('token')
      expect(await sessionsOf(who.id)).toEqual([])
      expect(await rolesOf(who.id)).toEqual({ [team]: 'member' })

      const session = await d.desktopSession(who.id, who.email)
      expect(await firstPassword(session, who, link)).toEqual(IS_ADMINISTRATOR)
      expect(await accountOf(who.id)).toEqual(before)
    })

    it('gives an ordinary member the session and the first password as before', async () => {
      const { who, link } = await stillOpen({ administrator: false })
      const accepted = await accept(link)
      expect(accepted.body).not.toHaveProperty('replay')
      const session = accepted.body.token as string
      expect((await firstPassword(session, who, link)).status).toBe(200)
    })
  })

  // ── Somebody else has a session from before the promotion ───────────────────

  describe('a member session from before the promotion', () => {
    /** Somebody else used the link of the member, who has no password yet. */
    async function stolen() {
      const by = await teamAdmin()
      const admin = await d.administrator()
      const who = await person()
      const link = await invite(by, who.email)
      const session = (await accept(link)).body.token as string
      return { admin, who, link, session, promote: () => d.promote(admin, who.id) }
    }
    const pendingFor = async (session: string) =>
      (await send(session, 'get', '/invitations/pending')).body.items

    it('sets no password after "Resend invite", which sends the administrator a reset', async () => {
      const { admin, who, link, session, promote } = await stolen()
      expect(await promote()).toEqual(PROMOTED)
      const sent = await resendInvite(admin, who.id)
      expect(sent.status).toBe(200)
      expect(await pendingFor(session)).toEqual([])

      const before = await accountOf(who.id)
      for (const id of [link.id, sent.body.id as string]) {
        expect(await firstPassword(session, who, { ...link, id })).toEqual(IS_ADMINISTRATOR)
      }
      expect(await accountOf(who.id)).toEqual(before)

      expect(await redeem(mail.sent.at(-1)!)).toMatchObject({ status: 200 })
      expect((await send(session, 'get', '/invitations/pending')).status).toBe(401)
      expect(await signInToControlUi(who.email, NEW_PASSWORD)).toBe(200)
    })

    it('sets none with an invitation that was sent before the promotion either', async () => {
      const { admin, who, session, promote } = await stolen()
      const sent = await resendInvite(admin, who.id)
      const setup = { ...mail.sent.at(-1)!, id: sent.body.id as string }
      expect(setup.purpose).toBe('member_invitation')
      expect(await pendingFor(session)).toHaveLength(1)
      expect(await promote()).toEqual(PROMOTED)

      expect((await accept(setup)).body).not.toHaveProperty('token')
      const before = await accountOf(who.id)
      expect(await firstPassword(session, who, setup)).toEqual(IS_ADMINISTRATOR)
      expect(await accountOf(who.id)).toEqual(before)
    })
  })

  // ── The reset ───────────────────────────────────────────────────────────────

  describe('a password reset', () => {
    it('is redeemed by an administrator with its link only, not with a session', async () => {
      const who = await person({ administrator: true, hash: passwordHash })
      const reset = await askForReset(who.email)
      const session = await d.desktopSession(who.id, who.email)
      const before = await accountOf(who.id)
      expect(await firstPassword(session, who, reset)).toEqual(IS_ADMINISTRATOR)
      expect(await accountOf(who.id)).toEqual(before)
      expect((await redeem(reset)).status).toBe(200)
      expect(await signInToControlUi(who.email, NEW_PASSWORD)).toBe(200)
    })

    it('is redeemed by an ordinary member with a session as before', async () => {
      const who = await person({ hash: passwordHash })
      const reset = await askForReset(who.email)
      const session = await d.desktopSession(who.id, who.email)
      expect((await firstPassword(session, who, reset)).status).toBe(200)
    })

    it.each(['old', 'unified'] as const)(
      'is never redeemed with the session of another account, %s accounts',
      async accounts => {
        await d.use(accounts)
        const who = await person({ administrator: true, hash: passwordHash })
        const reset = await askForReset(who.email)
        const other = await person()
        const session = await d.desktopSession(other.id, other.email)
        const before = await accountOf(who.id)
        // As themselves, with the address of the reset or their own, and as the other person.
        const own = { id: other.id, email: who.email }
        expect(await firstPassword(session, own, reset)).toEqual(refusal(403, 'forbidden'))
        expect(await firstPassword(session, other, reset)).toEqual(refusal(403, 'forbidden'))
        expect(await firstPassword(session, who, reset)).toEqual(refusal(403, 'Forbidden'))
        expect(await accountOf(who.id)).toEqual(before)
      }
    )

    it('from before a new address is for nobody, whoever has the former one', async () => {
      const who = await person({ administrator: true, hash: passwordHash })
      const reset = await askForReset(who.email)
      const email = uniqueAddress('new')
      await changeAddress(who, email)
      const next = await person({ administrator: true, email: who.email })
      const before = [await accountOf(who.id), await accountOf(next.id)]
      expect(await redeem(reset)).toEqual(refusal(403, 'forbidden'))
      expect([await accountOf(who.id), await accountOf(next.id)]).toEqual(before)
      // One for the address of now works.
      expect((await redeem(await askForReset(email))).status).toBe(200)
      expect(await signInToControlUi(email, NEW_PASSWORD)).toBe(200)
    })
  })

  describe('"Resend invite" to somebody who has no password', () => {
    /** They have accepted an invitation, without which nothing is sent. */
    async function invitedBefore(is: { administrator: boolean }) {
      const who = await person(is)
      await accept(await invite(await teamAdmin(), who.email))
      mail.sent.length = 0
      return who
    }
    const purposes = () => mail.sent.map(({ purpose }) => purpose)

    it('sends an administrator the reset of "Forgot password", with the answer of an invitation', async () => {
      const who = await invitedBefore({ administrator: true })
      const { result, tables } = await d.changesOf(async () =>
        resendInvite(await d.administrator(), who.id)
      )
      const id = expect.any(String) as string
      expect(result).toEqual({
        status: 200,
        body: { sent: true, id, email: who.email, teamId: null },
      })
      expect(tables).toEqual(expect.arrayContaining(['invitations']))
      expect(purposes()).toEqual(['password_reset'])
      await askForReset(who.email)

      const what = async ({ row }: Sent) => {
        const [stored] = await d.rowsOf('invitations', 'token = $1', [row])
        const lifetime =
          Date.parse(stored!.expires_at as string) - Date.parse(stored!.created_at as string)
        return {
          ...stored,
          id: 0,
          token: 0,
          created_at: 0,
          expires_at: 0,
          invitee_name: 0,
          lifetime,
        }
      }
      const [resent, asked] = mail.sent
      expect(await what(resent!)).toEqual(await what(asked!))
      expect(await what(resent!)).toMatchObject({ status: 'pending', subject_user_id: who.id })
      expect(await redeem(resent!)).toMatchObject({ status: 200 })
      expect(await signInToControlUi(who.email, NEW_PASSWORD)).toBe(200)
    })

    it('sends an ordinary member an invitation, also after they were administrator', async () => {
      const who = await invitedBefore({ administrator: true })
      const admin = await d.administrator()
      const reset = await resendInvite(admin, who.id)
      expect((await d.demote(admin, who.id)).status).toBe(200)
      expect(await redeem(mail.sent.at(-1)!)).toEqual(refusal(409, 'invitation_not_pending'))

      const sent = await resendInvite(admin, who.id)
      expect(sent.status).toBe(200)
      expect(sent.body.id).not.toBe(reset.body.id)
      expect(purposes()).toEqual(['password_reset', 'member_invitation'])
      const link = { ...mail.sent.at(-1)!, id: sent.body.id as string }
      const accepted = await accept(link)
      expect(accepted.body).not.toHaveProperty('replay')
      const session = accepted.body.token as string
      expect(await firstPassword(session, who, link)).toMatchObject({
        status: 200,
        body: { passwordUpdated: true },
      })
    })

    it('refuses as before when an administrator needs none', async () => {
      const admin = await d.administrator()
      const never = await person({ administrator: true })
      expect(await resendInvite(admin, never.id)).toEqual(refusal(409, 'no_accepted_invitation'))
      const who = await invitedBefore({ administrator: true })
      await setPassword(who.id)
      expect(await resendInvite(admin, who.id)).toEqual(refusal(409, 'password_already_set'))
      expect(mail.sent).toEqual([])
    })

    it('sends nothing after the demotion of whoever asks for it', async () => {
      const who = await invitedBefore({ administrator: true })
      const admin = await d.administrator()
      const stopBefore = (statement: RegExp) => {
        const stop = d.stopBefore(text => statement.test(text))
        releases.push(stop.release)
        return stop
      }
      const stored = stopBefore(/^COMMIT$/)
      const answer = resendInvite(admin, who.id)
      running.push(answer)
      await Promise.race([stored.arrival, answer])
      const beforeMail = stopBefore(ASKS_AGAIN)
      stored.release()
      await Promise.race([beforeMail.arrival, answer])
      await d.db.query('UPDATE users SET is_administrator = false WHERE id = $1', [admin.id])
      beforeMail.release()
      expect(await answer).toMatchObject({ status: 401, body: { error: 'admin_proof_stale' } })
      expect(mail.sent).toEqual([])
      const resets = await d.rowsOf('invitations', 'subject_user_id = $1', [who.id])
      expect(resets.map(({ status }) => status)).toEqual(['draft'])
    })

    it('sends a reset that is not valid when the account changes during the mail', async () => {
      const who = await invitedBefore({ administrator: true })
      const admin = await d.administrator()
      mail.meanwhile = () => d.demote(admin, who.id)
      expect((await resendInvite(admin, who.id)).status).toBe(200)
      const resets = await d.rowsOf('invitations', 'subject_user_id = $1', [who.id])
      expect(resets.map(({ status }) => status)).toEqual(['revoked'])
    })

    it('decides at the same time as a promotion, in both orders', async () => {
      const admin = await d.administrator()
      const promoted = await invitedBefore({ administrator: false })
      const [promotion, sent] = await race(
        { statement: CHANGES_THE_MARK, run: () => d.promote(admin, promoted.id) },
        () => resendInvite(admin, promoted.id)
      )
      expect(promotion).toEqual(PROMOTED)
      expect(sent.status).toBe(200)
      expect(purposes()).toEqual(['password_reset'])

      const early = await invitedBefore({ administrator: false })
      const [first, after] = await race(
        { statement: STORES_AN_INVITATION, run: () => resendInvite(admin, early.id) },
        () => d.promote(admin, early.id)
      )
      expect(first.status).toBe(200)
      expect(after).toEqual(PROMOTED)
      expect(purposes()).toEqual(['member_invitation'])
      const link = { ...mail.sent.at(-1)!, id: first.body.id as string }
      expect((await accept(link)).body).not.toHaveProperty('token')
    })
  })

  // ── What stays allowed ──────────────────────────────────────────────────────

  describe('a team admin can still', () => {
    const teamOnly = ['team_members']
    /** The tables that a change of the rights in a team writes besides its record. */
    const withoutRecords = (tables: string[]) =>
      tables.filter(name => !/event|audit|outbox|feed|rate_limit|sequence/.test(name))

    async function together() {
      const by = await teamAdmin()
      const admin = await d.administrator()
      const session = await d.desktopSession(admin.id, admin.email)
      await join(by.team, admin.id)
      await join(by.second, admin.id, 'inviter')
      return { by, admin, session, before: await accountOf(admin.id) }
    }
    type Together = Awaited<ReturnType<typeof together>>

    /** Neither the account nor any session of the administrator has changed. */
    async function expectUntouched({ admin, before }: Together) {
      expect(await accountOf(admin.id)).toEqual(before)
      expect(await sessionsOf(admin.id)).toHaveLength(1)
      expect((await d.send(admin, 'get', '/auth/me')).status).toBe(200)
    }

    it('change that user’s role in their team', async () => {
      const scene = await together()
      const { by, admin } = scene
      for (const [path, role] of [
        [`/members/${admin.id}/teams/${by.team}/role`, 'inviter'],
        [`/teams/${by.team}/members/${admin.id}/role`, 'admin'],
      ] as const) {
        const { result, tables } = await d.changesOf(() =>
          send(by.session, 'patch', path, { role })
        )
        expect(result).toMatchObject({ status: 200, body: { role } })
        expect(withoutRecords(tables)).toEqual(teamOnly)
        expect(await rolesOf(admin.id)).toEqual({ [by.team]: role, [by.second]: 'inviter' })
      }
      await expectUntouched(scene)
    })

    it('remove them from the team', async () => {
      const scene = await together()
      const { by, admin } = scene
      for (const [path, left] of [
        [`/members/${admin.id}/teams/${by.team}`, { [by.second]: 'inviter' }],
        [`/teams/${by.second}/members/${admin.id}`, {}],
      ] as const) {
        const { result, tables } = await d.changesOf(() => send(by.session, 'delete', path))
        expect(result.status).toBe(200)
        expect(withoutRecords(tables)).toEqual(teamOnly)
        expect(await rolesOf(admin.id)).toEqual(left)
      }
      await expectUntouched(scene)
    })

    it('invite them into another team that they administer', async () => {
      const scene = await together()
      const { by, admin } = scene
      const third = await d.fixture().seedTeam('third')
      await join(third, by.id, 'admin')
      const invited = await d.changesOf(() => invite(by, admin.email, { [third]: 'inviter' }))
      expect(withoutRecords(invited.tables)).toEqual(['invitation_teams', 'invitations'])
      expect((await accept(invited.result)).status).toBe(200)
      expect(await rolesOf(admin.id)).toEqual({
        [by.team]: 'member',
        [by.second]: 'inviter',
        [third]: 'inviter',
      })
      await expectUntouched(scene)
    })

    it('rename the team', async () => {
      const scene = await together()
      const name = `team-${randomUUID()}`
      const { result, tables } = await d.changesOf(() =>
        send(scene.by.session, 'put', `/teams/${scene.by.team}/name`, { name })
      )
      expect(result).toMatchObject({ status: 200, body: { name } })
      expect(withoutRecords(tables)).toEqual(['teams'])
      await expectUntouched(scene)
    })
  })

  // ── Between page load and click ─────────────────────────────────────────────

  describe('a target promoted between page load and click is protected', () => {
    async function scene(is: { administrator: boolean }) {
      const by = await teamAdmin()
      const who = await person(is)
      const link = await invite(by, who.email)
      const admin = await d.administrator()
      return {
        by,
        who,
        link,
        promote: { statement: CHANGES_THE_MARK, run: () => d.promote(admin, who.id) },
        demote: { statement: CHANGES_THE_MARK, run: () => d.demote(admin, who.id) },
      }
    }
    const withSession = async ({ who, link }: Awaited<ReturnType<typeof scene>>) => {
      expect((await accept(link)).status).toBe(200)
      return d.desktopSession(who.id, who.email)
    }

    it('accepting the invitation', async () => {
      const promoted = await scene({ administrator: false })
      const [, late] = await race(promoted.promote, () => accept(promoted.link))
      expect(late).toMatchObject({ status: 200, body: { replay: true } })
      expect(late.body).not.toHaveProperty('token')
      expect(await sessionsOf(promoted.who.id)).toEqual([])
      expect(await rolesOf(promoted.who.id)).toEqual({ [promoted.by.team]: 'member' })

      // Whoever is first gets what a member gets, and the promotion follows.
      const early = await scene({ administrator: false })
      const [accepted, promotion] = await race(
        { statement: ACCEPTS, run: () => accept(early.link) },
        early.promote.run
      )
      expect(accepted.body).toHaveProperty('token')
      expect(promotion).toEqual(PROMOTED)
      expect(await firstPassword(accepted.body.token as string, early.who, early.link)).toEqual(
        IS_ADMINISTRATOR
      )
    })

    it('accepting the invitation, and a demotion', async () => {
      const demoted = await scene({ administrator: true })
      const [demotion, late] = await race(demoted.demote, () => accept(demoted.link))
      expect(demotion).toEqual(PROMOTED)
      expect(late.body).toHaveProperty('token')

      const early = await scene({ administrator: true })
      const [accepted, after] = await race(
        { statement: ACCEPTS, run: () => accept(early.link) },
        early.demote.run
      )
      expect(accepted).toMatchObject({ status: 200, body: { replay: true } })
      expect(after).toEqual(PROMOTED)
      expect(await sessionsOf(early.who.id)).toEqual([])
    })

    it('the first password', async () => {
      const promoted = await scene({ administrator: false })
      const session = await withSession(promoted)
      const before = await accountOf(promoted.who.id)
      const [, late] = await race(promoted.promote, () =>
        firstPassword(session, promoted.who, promoted.link)
      )
      expect(late).toEqual(IS_ADMINISTRATOR)
      expect((await accountOf(promoted.who.id)).password_hash).toBe(before.password_hash)

      // The password is there first. The administrator who promotes has not seen that.
      const early = await scene({ administrator: false })
      const own = await withSession(early)
      const [set, promotion] = await race(
        { statement: NEW_HASH, run: () => firstPassword(own, early.who, early.link) },
        early.promote.run
      )
      expect(set.status).toBe(200)
      expect(promotion).toMatchObject(refusal(409, 'target_changed'))
      expect((await accountOf(early.who.id)).is_administrator).toBe(false)
    })

    it('the first password, and a demotion', async () => {
      const demoted = await scene({ administrator: true })
      const session = await withSession(demoted)
      const [demotion, late] = await race(demoted.demote, () =>
        firstPassword(session, demoted.who, demoted.link)
      )
      expect(demotion).toEqual(PROMOTED)
      expect(late.status).toBe(200)
      expect((await accountOf(demoted.who.id)).is_administrator).toBe(false)
    })

    it('the removal of the account, and a demotion', async () => {
      const promoted = await scene({ administrator: false })
      await join(promoted.by.team, promoted.who.id)
      const [, late] = await race(promoted.promote, () =>
        removeAccount(promoted.by, promoted.who.id)
      )
      expect(late).toEqual(IS_ADMINISTRATOR)

      const early = await scene({ administrator: false })
      await join(early.by.team, early.who.id)
      const [removed, promotion] = await race(
        { statement: RETIRES, run: () => removeAccount(early.by, early.who.id) },
        early.promote.run
      )
      expect(removed.status).toBe(200)
      expect(promotion).toEqual(refusal(409, 'target_retired'))

      // Asked before the locks as well, so nobody waits for the demotion.
      const demoted = await scene({ administrator: true })
      await join(demoted.by.team, demoted.who.id)
      const held = await untilCommit(demoted.demote.statement, demoted.demote.run)
      expect(await removeAccount(demoted.by, demoted.who.id)).toEqual(IS_ADMINISTRATOR)
      held.commit()
      expect(await held.result).toEqual(PROMOTED)
      expect((await removeAccount(demoted.by, demoted.who.id)).status).toBe(200)
    })

    it('the role in the team, which neither of the two stops', async () => {
      const s = await scene({ administrator: false })
      await join(s.by.team, s.who.id)
      const role = () =>
        send(s.by.session, 'patch', `/members/${s.who.id}/teams/${s.by.team}/role`, {
          role: 'inviter',
        })
      const promotion = await untilCommit(s.promote.statement, s.promote.run)
      expect((await role()).status).toBe(200)
      promotion.commit()
      expect(await promotion.result).toEqual(PROMOTED)

      const change = await untilCommit(NEW_ROLE, () =>
        send(s.by.session, 'patch', `/members/${s.who.id}/teams/${s.by.team}/role`, {
          role: 'admin',
        })
      )
      expect((await s.demote.run()).status).toBe(200)
      change.commit()
      expect((await change.result).status).toBe(200)
      expect(await rolesOf(s.who.id)).toEqual({ [s.by.team]: 'admin' })
    })
  })

  // ── What somebody learns about themselves ───────────────────────────────────

  describe('the own profile', () => {
    const profileOf = async (who: Person, team = '') =>
      send(await d.desktopSession(who.id, who.email), 'get', `/users/${who.id}/me?teamId=${team}`)

    it('says that somebody is an administrator, for as long as they are one', async () => {
      const by = await teamAdmin()
      const who = await person()
      await join(by.team, who.id)
      const ordinary = await profileOf(who, by.team)
      expect(ordinary.status).toBe(200)
      expect(ordinary.body).toMatchObject({ id: who.id, role: 'member' })
      expect(ordinary.body).not.toHaveProperty('isAdministrator')

      expect(await d.promote(await d.administrator(), who.id)).toEqual(PROMOTED)
      expect(await profileOf(who, by.team)).toEqual({
        status: 200,
        body: { ...ordinary.body, isAdministrator: true },
      })

      expect((await d.demote(await d.administrator(), who.id)).status).toBe(200)
      expect(await profileOf(who, by.team)).toEqual(ordinary)
    })

    it('says it to nobody else', async () => {
      const by = await teamAdmin()
      const admin = await person({ administrator: true })
      await join(by.team, admin.id)

      expect((await send(by.session, 'get', `/users/${admin.id}/me`)).status).toBe(403)
      const others = [
        await send(by.session, 'get', '/members'),
        await send(by.session, 'get', `/teams/${by.team}/members`),
        await send(by.session, 'get', `/members/${admin.id}`),
      ]
      for (const { status, body } of others) {
        expect(status).toBe(200)
        expect(JSON.stringify(body)).toContain(admin.id)
        expect(JSON.stringify(body)).not.toMatch(/is_?administrator/i)
      }
    })

    it('with old accounts says nothing, and asks only for the record', async () => {
      await d.use('old')
      const by = await teamAdmin()
      const who = await person({ administrator: true })
      await join(by.team, who.id)
      const session = await d.desktopSession(who.id, who.email)
      d.statements.length = 0
      const { status, body } = await send(session, 'get', `/users/${who.id}/me?teamId=${by.team}`)
      expect({ status, body }).toEqual({
        status: 200,
        body: {
          id: who.id,
          email: who.email,
          name: 'Fixture Name',
          picture: null,
          teamId: by.team,
          teamName: expect.any(String),
          role: 'member',
          profile: { displayName: 'Fixture Name', channels: expect.any(Object) },
        },
      })
      const profile = d.statements.findIndex(text => text.includes('LEFT JOIN profiles'))
      expect(profile).toBeGreaterThanOrEqual(0)
      // Only the record tells a deployment with old accounts from one that has lost its floor.
      expect(d.statements.slice(profile + 1)).toEqual([RECORDED_MODE])
      expect(d.statements.join()).not.toContain('is_administrator')
    })

    it('says it while the floor cannot be read, and an ordinary member stays one', async () => {
      const admin = await person({ administrator: true })
      const member = await person()
      d.mountFloor('damaged')
      expect((await profileOf(admin)).body).toMatchObject({ id: admin.id, isAdministrator: true })
      const answer = await profileOf(member)
      expect(answer.body).toMatchObject({ id: member.id })
      expect(answer.body).not.toHaveProperty('isAdministrator')
    })
  })

  // ── Which accounts there are ────────────────────────────────────────────────

  it('with old accounts an invitation gives the session and the password as before', async () => {
    await d.use('old')
    const by = await teamAdmin()
    // Nothing gives the mark while old accounts administer. It would mean nothing.
    const who = await person({ administrator: true })
    const link = await invite(by, who.email)
    d.statements.length = 0
    const accepted = await accept(link)
    expect(accepted.body).toHaveProperty('token')
    expect(accepted.body).not.toHaveProperty('replay')
    expect((await resendInvite(await d.oldAdministrator(), who.id)).status).toBe(200)
    expect(mail.sent.at(-1)).toMatchObject({ purpose: 'member_invitation' })
    expect(await firstPassword(accepted.body.token as string, who, link)).toMatchObject({
      status: 200,
      body: { passwordUpdated: true },
    })
    const reset = await askForReset(who.email)
    const session = await d.desktopSession(who.id, who.email)
    expect((await firstPassword(session, who, reset)).status).toBe(200)
    // Nor does anybody ask for it. They ask for the record instead.
    expect(d.statements.filter(text => text.includes('is_administrator'))).toEqual([])
    expect(d.statements).toContain(RECORDED_MODE)
  })

  it('with old accounts a team admin removes somebody with the mark as before', async () => {
    await d.use('old')
    const by = await teamAdmin()
    const who = await person({ administrator: true })
    await join(by.team, who.id)
    d.statements.length = 0
    expect((await removeAccount(by, who.id)).status).toBe(200)
    expect(await d.rowsOf('users', 'id = $1', [who.id])).toEqual([])
    expect(d.statements.filter(text => text.includes('is_administrator'))).toEqual([])
  })

  it('an administrator stays protected while the floor cannot be read', async () => {
    const by = await teamAdmin()
    const who = await person({ administrator: true })
    const member = await person()
    const links = [await invite(by, who.email), await invite(by, member.email)] as const
    d.mountFloor('damaged')
    expect((await accept(links[0])).body).not.toHaveProperty('token')
    expect((await accept(links[1])).body).toHaveProperty('token')
    const session = await d.desktopSession(who.id, who.email)
    expect(await firstPassword(session, who, links[0])).toEqual(IS_ADMINISTRATOR)
  })

  /** The record still says unified accounts. The ConfigMap was set back or deleted. */
  describe('while the release floor has lost its keys after the switch', () => {
    it('an invitation gives an administrator no session and no first password', async () => {
      const by = await teamAdmin()
      const who = await person({ administrator: true })
      const member = await person()
      const links = [await invite(by, who.email), await invite(by, member.email)] as const
      d.mountFloor('absent')

      const accepted = await accept(links[0])
      expect(accepted).toMatchObject({ status: 200, body: { signInRequired: true } })
      expect(accepted.body).not.toHaveProperty('token')
      expect(await sessionsOf(who.id)).toEqual([])
      const session = await d.desktopSession(who.id, who.email)
      expect(await firstPassword(session, who, links[0])).toEqual(IS_ADMINISTRATOR)
      expect((await accountOf(who.id)).password_hash).toBeNull()

      const asMember = await accept(links[1])
      expect(asMember.body).toHaveProperty('token')
      expect((await firstPassword(asMember.body.token as string, member, links[1])).status).toBe(
        200
      )
    })

    it('a team admin cannot remove an administrator, not even the last one', async () => {
      const by = await teamAdmin()
      const who = await person({ administrator: true })
      const member = await person()
      for (const { id } of [who, member]) await join(by.team, id)
      await d.db.query('UPDATE users SET is_administrator = false WHERE id <> $1', [who.id])
      const before = await accountOf(who.id)
      d.mountFloor('absent')

      expect(await removeAccount(by, who.id)).toEqual(IS_ADMINISTRATOR)
      expect(await accountOf(who.id)).toEqual(before)
      expect(await rolesOf(who.id)).toEqual({ [by.team]: 'member' })
      expect((await removeAccount(by, member.id)).status).toBe(200)
    })

    it('protects an administrator as well when the record is lost', async () => {
      const by = await teamAdmin()
      const who = await person({ administrator: true })
      await join(by.team, who.id)
      d.mountFloor('absent')
      await d.db.query('DELETE FROM identity_authority')
      expect(await removeAccount(by, who.id)).toEqual(IS_ADMINISTRATOR)
      expect(await d.person(who.id)).toMatchObject({ state: 'active' })
    })
  })
})
