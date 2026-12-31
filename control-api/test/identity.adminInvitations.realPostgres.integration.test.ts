import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Express } from 'express'
import bcrypt from 'bcryptjs'
import { createHash, randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { pool as corePool } from '../src/db.js'
import type { PinnedFetchOptions } from '../src/http/pinnedFetch.js'
import { readOidcClientSecret } from '../src/oidc/configuration.js'
import { OIDC_ADMIN_ATTEMPT_PURPOSE } from '../src/oidc/protocolAttemptStore.js'
import { OidcProtocolEngine } from '../src/oidc/protocolEngine.js'
import { signInOidcMember } from '../src/services/auth/oidcMemberSignIn.js'
import { acceptInvitationForEmail } from '../src/services/directory/membership.js'
import { MemberRegistrationUnavailableError } from '../src/services/memberRegistrationErrors.js'
import {
  type Administrator,
  type Answer,
  type DesignationDeployments,
  type Row,
  createDesignationDeployments,
} from './helpers/designationDeployment.js'
import { MigrationDatabases } from './helpers/migrationDatabases.js'
import {
  OIDC_MEMBER_SIGN_IN_FAKE_PUBLIC_IP,
  createOidcMemberSignInFakeProvider,
  oidcMemberSignInFakeTransport,
} from './helpers/oidcMemberSignInFakeProvider.js'
import { capturePinoOutput } from './helpers/pinoOutputCapture.js'
import './realPostgres.requirement.js'

/** The service that sends mails and signs their links. A link is its content in JSON. */
const mail = vi.hoisted(() => ({
  sent: [] as Array<{ path: string; body: Record<string, unknown> }>,
  fails: false,
  down: false,
}))
vi.mock('../src/memberRegistrationServiceClient.js', async importActual => ({
  ...(await importActual<object>()),
  memberRegistrationServiceRequest: async (
    _method: string,
    path: string,
    { body, check }: { body: Record<string, unknown>; check?: () => Promise<void> }
  ) => {
    await check?.()
    if (mail.down) throw new MemberRegistrationUnavailableError()
    if (path.endsWith('/validate')) {
      const link = JSON.parse(String(body.token)) as { email: string; id: string }
      return {
        valid: true,
        email: link.email,
        invitationUuid: link.id,
        confirmationUuid: link.id,
      }
    }
    if (mail.fails) throw new Error('the mail was not sent')
    mail.sent.push({ path, body })
    return { sent: true, registered: true }
  },
}))

/** The sign-in provider is a fake one, which answers instead of the network. */
vi.mock('node:dns/promises', () => ({
  lookup: async () => [{ address: OIDC_MEMBER_SIGN_IN_FAKE_PUBLIC_IP, family: 4 }],
}))
vi.mock('../src/http/pinnedFetch.js', async importActual => {
  const actual = await importActual<typeof import('../src/http/pinnedFetch.js')>()
  return {
    ...actual,
    pinnedFetch: (url: string, field: string, options: PinnedFetchOptions = {}) =>
      actual.pinnedFetch(url, field, { ...options, transport: oidcMemberSignInFakeTransport }),
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const PASSWORD = `fixture-${randomUUID()}`
const NAME = 'Fixture Newcomer'
const WAIT_TIMEOUT_MS = 15_000
const NOBODY = { token: 'fixture' }
const BINDING_KEY = 'users_email_binding_key'
const DEMOTE = 'UPDATE users SET is_administrator = false WHERE id = $1'

const refusal = (status: number, error: string): Answer => ({ status, body: { error } })
/** An error that the handler of the application answers, with an id to find it in the log. */
const failure = (status: number, error: string): Answer => ({
  status,
  body: expect.objectContaining({ error }) as Row,
})
const INVALID = refusal(404, 'invalid_invitation')
const ACCOUNT_EXISTS = refusal(409, 'account_exists')
const ALREADY_ACCEPTED = refusal(409, 'already_accepted')

type Stop = (text: string, previous: string) => boolean
const LOCKS_PERSON = /^\s*SELECT 1 FROM users WHERE id = \$1 FOR (SHARE|NO KEY UPDATE|UPDATE)$/
/** The transaction holds all that lockPrincipals takes, and has written nothing. */
const afterPeople: Stop = (text, previous) =>
  LOCKS_PERSON.test(previous) && !LOCKS_PERSON.test(text)
/** The request has done what comes before its transaction, and holds nothing. */
const beforeLocks: Stop = text => text.includes('set_config(name')
const beforeCommit: Stop = text => text === 'COMMIT'
/** The new account is written, and nobody else can see it yet. */
const beforeAccepted: Stop = text => text.includes('accepted_canonical_admin_user_id = $2')
/** The row of the invitation is locked, and nobody has asked whose address it is. */
const afterInvitation: Stop = (_text, previous) =>
  /FROM control_admin_invitations[\s\S]*FOR UPDATE/.test(previous)
/** The invitation is revoked, and nobody else can see it yet. */
const afterRevoking: Stop = (_text, previous) =>
  previous.includes('UPDATE control_admin_invitations')

/** What each request to a public route counts, and the turn of a password hash. */
const isBookkeeping = (table: string) => /rate_limit|^password_verification/.test(table)

describeRealPostgres('invitations of administrators', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let d: DesignationDeployments
  let app: Express
  let by: Administrator
  let running: Promise<unknown>[] = []
  let opened: (() => void)[] = []
  const limits = [config.adminPublicTokenRlPerMin, config.adminPublicTokenIpRlPerMin] as const

  beforeAll(async () => {
    config.adminPublicTokenRlPerMin = 100_000
    config.adminPublicTokenIpRlPerMin = 100_000
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    d = await createDesignationDeployments(databases, 'admin_invitations')
    app = createApp(d.gateway as never)
  }, 180_000)

  afterAll(async () => {
    try {
      config.adminPublicTokenRlPerMin = limits[0]
      config.adminPublicTokenIpRlPerMin = limits[1]
      await d?.close()
      await databases?.close(name => adminPool.query(`DROP DATABASE IF EXISTS ${name}`))
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    await d.use('unified')
    d.waitForLocks(60_000)
    by = await d.administrator()
    mail.sent = []
    mail.fails = false
    mail.down = false
  })

  afterEach(async () => {
    for (const open of opened) open()
    opened = []
    await Promise.all(running)
    running = []
  })

  // ── Requests ────────────────────────────────────────────────────────────────

  const address = (local = 'fixture-quillon') => `${local}-${randomUUID()}@example.test`

  const lookup = (email: unknown, who: { token: string } = by) =>
    d.send(who, 'post', '/control-admin-invitations/lookup', { email })

  type Invite = { by?: { token: string }; key?: string | null; body?: object }
  const invite = (email: unknown, expected: unknown = 'new_account', more: Invite = {}) =>
    d.send(
      more.by ?? by,
      'post',
      '/control-admin-invitations',
      { email, expected, ...more.body },
      more.key === null ? {} : { key: more.key ?? randomUUID() }
    )
  /** What the lookup says about this person. */
  const seen = async (id: string) => ({ userId: id, adminGeneration: await d.generationOf(id) })
  const revoke = (id: string, who: { token: string } = by) =>
    d.send(who, 'delete', `/control-admin-invitations/${id}`)
  const list = () => d.send(by, 'get', '/control-admins')

  const linkOf = (email: string, id: string) => JSON.stringify({ email, id })
  const validate = (email: string, id: string, body: object = {}) =>
    d.send(NOBODY, 'post', '/auth/control-admin-invitations/validate', {
      token: linkOf(email, id),
      email,
      ...body,
    })
  const complete = (email: string, id: string, body: object = {}) =>
    d.send(NOBODY, 'post', '/auth/control-admin-invitations/complete', {
      token: linkOf(email, id),
      email,
      name: NAME,
      password: PASSWORD,
      ...body,
    })
  const COMPLETED = (email: string): Answer => ({
    status: 200,
    body: { completed: true, login: { email } },
  })

  // ── What there is ───────────────────────────────────────────────────────────

  async function newInvitation(email = address(), more: Invite = {}) {
    const answer = await invite(email, 'new_account', more)
    expect(answer.status).toBe(201)
    return { email, id: (answer.body.invitation as { id: string }).id }
  }

  /** A row as it is stored, of whatever kind. */
  async function storedInvitation(is: {
    status?: string
    regime?: 'legacy' | 'canonical'
    inviter?: string
    expired?: boolean
    email?: string
  }) {
    const { status = 'pending', regime = 'canonical', inviter = by.id, expired = false } = is
    const { email = address() } = is
    const { rows } = await d.db.query(
      `INSERT INTO control_admin_invitations
         (email, status, regime, invited_by_canonical_admin_user_id, expires_at)
       VALUES ($1, $2, $3, $4, now() + $5::interval)
       RETURNING id::text AS id`,
      [email, status, regime, regime === 'legacy' ? null : inviter, expired ? '-1 minute' : '1 day']
    )
    return { email, id: (rows[0] as { id: string }).id }
  }

  const invitation = async (id: string) =>
    (await d.rowsOf('control_admin_invitations', 'id = $1', [id]))[0]!
  const statusOf = async (id: string) => (await invitation(id)).status
  const invitationsTo = (email: string) =>
    d.rowsOf('control_admin_invitations', 'lower(btrim(email)) = lower(btrim($1))', [email])
  const accountsWith = (email: string) =>
    d.rowsOf('users', 'lower(btrim(email)) = lower(btrim($1))', [email])
  const agentsOf = async (id: string) =>
    (await d.rowsOf('user_agents', 'user_id = $1 ORDER BY agent_name', [id])).map(
      row => row.agent_name
    )

  async function changedBy<T>(work: () => Promise<T>) {
    const { tables, result } = await d.changesOf(work)
    return { result, tables: tables.filter(table => !isBookkeeping(table)) }
  }

  /** No account, designation, grant, event, receipt or invitation, and no mail. */
  async function withoutTrace(work: () => Promise<Answer>): Promise<Answer> {
    mail.sent = []
    const { result, tables } = await changedBy(work)
    expect(tables).toEqual([])
    expect(mail.sent).toEqual([])
    return result
  }

  /** Neither of the two requests of the page takes it, and nothing is written. */
  async function neither(email: string, id: string, expected: Answer, body: object = {}) {
    expect(await withoutTrace(() => validate(email, id, body))).toEqual(expected)
    expect(await withoutTrace(() => complete(email, id, body))).toEqual(expected)
  }

  /** Removing somebody ends the designation, but the database does not demand it. */
  async function removedWithDesignation() {
    const id = await d.member()
    await d.retire(by, id)
    await d.db.query('UPDATE users SET is_administrator = true WHERE id = $1', [id])
    return id
  }

  /** Somebody who joins with an ordinary invitation, as a member does. */
  async function signUp(email: string, teamId?: string) {
    const id = await d.fixture().invite(email, { purpose: 'member_invitation', teamId })
    return () => acceptInvitationForEmail([], email, '', id)
  }

  // ── Whose address it is ─────────────────────────────────────────────────────

  describe('the lookup', () => {
    it('says whose address it is, whatever its capitals and outer spaces', async () => {
      const email = address()
      const typed = `  ${email.toUpperCase()} `
      expect(await withoutTrace(() => lookup(typed))).toEqual({
        status: 200,
        body: { kind: 'new_account' },
      })

      const id = await d.member(` ${email.replace('fixture', 'Fixture')}`)
      expect((await lookup(typed)).body).toMatchObject({ displayName: null })
      await d.db.query(`UPDATE users SET name = 'Known Member' WHERE id = $1`, [id])
      expect(await withoutTrace(() => lookup(typed))).toEqual({
        status: 200,
        body: {
          kind: 'member',
          userId: id,
          displayName: 'Known Member',
          adminGeneration: await d.generationOf(id),
        },
      })
      await d.db.query(`INSERT INTO profiles (user_id, display_name) VALUES ($1, 'Chosen Name')`, [
        id,
      ])
      expect((await lookup(email)).body).toMatchObject({ displayName: 'Chosen Name' })

      await d.promote(by, id)
      expect(await withoutTrace(() => lookup(typed))).toEqual({
        status: 200,
        body: { kind: 'administrator', userId: id },
      })
      await d.retire(by, id)
      expect(await withoutTrace(() => lookup(typed))).toEqual({
        status: 200,
        body: { kind: 'removed' },
      })
    })

    it('finds a member whose address has letters outside ASCII', async () => {
      const email = address('fixture-m\u00fcller')
      const id = await d.member(email)
      expect((await lookup(` ${email} `)).body).toMatchObject({ kind: 'member', userId: id })
      expect((await invite(email, await seen(id))).status).toBe(200)
      expect((await d.person(id))?.isAdministrator).toBe(true)
    })

    it('does not take a look-alike letter for the one of another address', async () => {
      const email = address('kim')
      const id = await d.member(email)
      const lookalike = email.replace('kim', '\u212Aim')
      const NO_ADDRESS = refusal(400, 'email must be valid')
      expect(await withoutTrace(() => lookup(lookalike))).toEqual(NO_ADDRESS)
      const observed = await seen(id)
      expect(await withoutTrace(() => invite(lookalike, observed))).toEqual(NO_ADDRESS)
      expect((await d.person(id))?.isAdministrator).toBe(false)
    })

    it('refuses what is no address, unless it is the one of a member', async () => {
      expect(await lookup(undefined)).toEqual(refusal(400, 'email is required'))
      const odd = `odd-${randomUUID()}`
      expect(await lookup(odd)).toEqual(refusal(400, 'email must be valid'))
      const id = await d.member(odd)
      expect((await lookup(odd)).body).toMatchObject({ kind: 'member', userId: id })
      expect((await invite(odd, await seen(id))).status).toBe(200)
      expect((await d.person(id))?.isAdministrator).toBe(true)
    })

    it('and the invitation refuse the address of two accounts', async () => {
      const email = address()
      await d.db.query(`DROP INDEX ${BINDING_KEY}`)
      try {
        const id = await d.member(email)
        await d.member(email.toUpperCase())
        const observed = await seen(id)
        const AMBIGUOUS = refusal(409, 'address_ambiguous')
        expect(await withoutTrace(() => lookup(email))).toEqual(AMBIGUOUS)
        expect(await withoutTrace(() => invite(email, observed))).toEqual(AMBIGUOUS)
        expect(await withoutTrace(() => invite(email))).toEqual(refusal(409, 'target_changed'))
      } finally {
        await d.db.query('DELETE FROM users WHERE lower(email) = $1', [email])
        await d.db.query(
          `CREATE UNIQUE INDEX ${BINDING_KEY} ON users USING btree (lower(btrim(email)))`
        )
      }
    })
  })

  // ── A member ────────────────────────────────────────────────────────────────

  describe('inviting a member', () => {
    it('with other capitals and spaces promotes them, and sends and grants nothing', async () => {
      const email = address()
      const id = await d.member(email)
      const observed = await seen(id)
      let events: Row[] = []
      let done!: { result: Answer; tables: string[] }
      const lines = await d.loggedBy(async () => {
        events = await d.eventsOf(async () => {
          done = await changedBy(() => invite(` ${email.toUpperCase()} `, observed))
        })
      })
      const generation = await d.generationOf(id)
      expect(done.result).toEqual({
        status: 200,
        body: { kind: 'promoted', result: { outcome: 'changed', userId: id, generation } },
      })
      expect(done.tables).toEqual([
        'admin_operation_receipts',
        'administrative_events',
        'entity_change_outbox',
        'governed_event_stream',
        'users',
      ])
      expect((await d.person(id))?.isAdministrator).toBe(true)
      expect(events).toMatchObject([
        {
          operator_user_id: by.id,
          target_ref: `administrator:${id}`,
          payload_metadata: { status: 'promoted' },
        },
      ])
      expect(lines).toEqual([
        { action: 'promote', userId: id, actorKind: 'canonical_admin', actorId: by.id, generation },
      ])
      expect(mail.sent).toEqual([])
    })

    it('does not restore a membership that was removed', async () => {
      const email = address()
      const id = await d.member(email)
      const team = await d.fixture().seedTeam('left')
      await d.fixture().addMembership(team, id, 'member', 'deleted')
      expect((await invite(email, await seen(id))).status).toBe(200)
      expect(await d.rowsOf('team_members', 'user_id = $1', [id])).toMatchObject([
        { status: 'deleted' },
      ])
    })

    it('who administers already changes nothing', async () => {
      const administrator = await d.administrator()
      const observed = await seen(administrator.id)
      const { result, tables } = await changedBy(() => invite(administrator.email, observed))
      expect(result).toMatchObject({
        status: 200,
        body: { kind: 'promoted', result: { outcome: 'already' } },
      })
      expect(tables).toEqual(['admin_operation_receipts'])
      expect(mail.sent).toEqual([])
    })

    it('is refused when the address does not lead to the person who was shown', async () => {
      const CHANGED = refusal(409, 'target_changed')
      const email = address()
      const id = await d.member(email)
      const observed = await seen(id)
      const other = await seen(await d.member())
      const unknown = { userId: randomUUID(), adminGeneration: '1' }
      expect(await withoutTrace(() => invite(email, other))).toEqual(CHANGED)
      expect(await withoutTrace(() => invite(address(), observed))).toEqual(CHANGED)
      expect(await withoutTrace(() => invite(email, unknown))).toEqual(CHANGED)

      await d.db.query(`UPDATE users SET password_hash = 'fixture-later' WHERE id = $1`, [id])
      expect(await withoutTrace(() => invite(email, observed))).toEqual(CHANGED)
      await d.db.query('UPDATE users SET email = $2 WHERE id = $1', [id, address()])
      const moved = await seen(id)
      expect(await withoutTrace(() => invite(email, moved))).toEqual(CHANGED)
      expect((await d.person(id))?.isAdministrator).toBe(false)
    })

    it('who was removed is refused', async () => {
      const email = address()
      const id = await d.member(email)
      await d.retire(by, id)
      const observed = await seen(id)
      expect(await withoutTrace(() => invite(email, observed))).toEqual(
        refusal(409, 'target_retired')
      )
    })

    it('with the same key gives the first answer, also after the person has changed', async () => {
      const email = address()
      const id = await d.member(email)
      const observed = await seen(id)
      const other = await seen(await d.member())
      const key = randomUUID()
      const first = await invite(email, observed, { key })
      expect(first.status).toBe(200)
      await d.db.query('UPDATE users SET email = $2 WHERE id = $1', [id, address()])
      expect(await withoutTrace(() => invite(email, observed, { key }))).toEqual(first)
      const REUSED = refusal(409, 'idempotency_key_reused')
      expect(await withoutTrace(() => invite(email, other, { key }))).toEqual(REUSED)
      expect(await withoutTrace(() => invite(address(), 'new_account', { key }))).toEqual(REUSED)
    })
  })

  // ── A new person ────────────────────────────────────────────────────────────

  describe('inviting a new person', () => {
    it('stores the invitation and a receipt without the address, and sends one mail', async () => {
      const email = address()
      const { result, tables } = await changedBy(() => invite(` ${email.toUpperCase()} `))
      expect(tables).toEqual(['admin_operation_receipts', 'control_admin_invitations'])
      const [stored, ...others] = await invitationsTo(email)
      expect(others).toEqual([])
      expect(stored).toMatchObject({
        email,
        status: 'pending',
        regime: 'canonical',
        invited_by_canonical_admin_user_id: by.id,
        invited_by_admin_id: null,
        replace_inviter: false,
      })
      const expiresAt = new Date(stored!.expires_at as string).toISOString()
      const createdAt = new Date(stored!.created_at as string).toISOString()
      expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now())
      expect(result).toEqual({
        status: 201,
        body: {
          kind: 'invited',
          invitation: { id: stored!.id, email, status: 'pending', expiresAt, createdAt },
        },
      })
      expect(mail.sent).toEqual([
        {
          path: '/control-admin-invitations/invitations',
          body: expect.objectContaining({
            email,
            invitationUuid: stored!.id,
            issuedAt: createdAt,
            expiresAt,
            desktopTeamNames: [],
          }) as Row,
        },
      ])
      const receipts = await d.rowsOf('admin_operation_receipts', 'actor_user_id = $1', [by.id])
      expect(receipts).toMatchObject([
        { operation: 'administrator.invite', result: { invitationId: stored!.id } },
      ])
      expect(JSON.stringify(receipts)).not.toContain('quillon')
    })

    const EXPECTED = 'expected_required'
    const NOT_AVAILABLE = 'not_available_with_unified_accounts'
    it.each<[string, () => Promise<Answer>, string]>([
      ['no address', () => invite(undefined), 'email is required'],
      ['what is no address', () => invite('nobody'), 'email must be valid'],
      ['nothing expected', () => invite(address(), null), EXPECTED],
      ['another word', () => invite(address(), 'member'), EXPECTED],
      ['no number', () => invite(address(), { userId: randomUUID() }), EXPECTED],
      [
        'a number that is no text',
        () => invite(address(), { userId: randomUUID(), adminGeneration: 1 }),
        EXPECTED,
      ],
      ['no id', () => invite(address(), { userId: 'nobody', adminGeneration: '1' }), EXPECTED],
      ['no key', () => invite(address(), 'new_account', { key: null }), 'idempotency_key_required'],
      [
        'a key that is too long',
        () => invite(address(), 'new_account', { key: 'x'.repeat(257) }),
        'invalid_retirement_input',
      ],
      [
        'the end of the inviter',
        () => invite(address(), 'new_account', { body: { replaceInviter: true } }),
        NOT_AVAILABLE,
      ],
      [
        'paired Desktop access',
        () => invite(address(), 'new_account', { body: { createDesktopAccess: true } }),
        NOT_AVAILABLE,
      ],
      [
        'an option that is no boolean',
        () => invite(address(), 'new_account', { body: { replaceInviter: 'yes' } }),
        NOT_AVAILABLE,
      ],
    ])('refuses %s', async (_name, ask, error) => {
      expect(await withoutTrace(ask)).toEqual(refusal(400, error))
    })

    it('is refused when somebody has the address by now, whoever they are', async () => {
      const member = address()
      await d.member(`  ${member.toUpperCase()}`)
      const removed = address()
      await d.retire(by, await d.member(removed))
      // PostgreSQL knows the capital of this letter, so the key of the two is the same.
      const capital = address('fixture-m\u00fcller')
      await d.member(capital.toUpperCase())
      for (const email of [member, removed, capital, by.email]) {
        expect(await withoutTrace(() => invite(email))).toEqual(refusal(409, 'target_changed'))
      }
    })

    it('is refused while an invitation is open, and replaces one that has expired', async () => {
      const OPEN = refusal(409, 'invitation_open')
      const email = address()
      const first = await newInvitation(email)
      const other = await d.administrator()
      expect(await withoutTrace(() => invite(` ${email.toUpperCase()}`))).toEqual(OPEN)
      expect(await withoutTrace(() => invite(email, 'new_account', { by: other }))).toEqual(OPEN)
      await validate(email, first.id)
      expect(await withoutTrace(() => invite(email))).toEqual(OPEN)
      const old = await storedInvitation({ regime: 'legacy' })
      expect(await withoutTrace(() => invite(old.email))).toEqual(OPEN)

      for (const status of ['pending', 'opened']) {
        const expired = await storedInvitation({ status, expired: true })
        const next = await newInvitation(expired.email)
        expect(await statusOf(expired.id)).toBe('revoked')
        expect(await statusOf(next.id)).toBe('pending')
      }
    })

    it('leaves nothing open when the mail is not sent', async () => {
      const email = address()
      const key = randomUUID()
      mail.fails = true
      expect(await invite(email, 'new_account', { key })).toEqual(
        failure(500, 'Internal Server Error')
      )
      expect(await invitationsTo(email)).toMatchObject([{ status: 'revoked' }])
      mail.fails = false
      mail.down = true
      const unavailable = address()
      expect(await invite(unavailable)).toEqual(failure(503, 'member_registration_unavailable'))
      expect(await invitationsTo(unavailable)).toMatchObject([{ status: 'revoked' }])
      mail.down = false
      expect(await withoutTrace(() => invite(email, 'new_account', { key }))).toEqual(
        refusal(409, 'invitation_ended')
      )
      await newInvitation(email)
    })

    it('sends no mail for somebody who was demoted after the invitation was stored', async () => {
      const inviter = await d.administrator()
      const email = address()
      const stored = d.stopBefore(beforeCommit)
      opened.push(stored.release)
      const invited = start(() => invite(email, 'new_account', { by: inviter }))
      await stored.arrival
      const effect = d.stopBefore(text => text.includes('AS condition'))
      opened.push(effect.release)
      stored.release()
      await effect.arrival
      await d.db.query(DEMOTE, [inviter.id])
      effect.release()
      expect(await invited.promise).toEqual(failure(401, 'admin_proof_stale'))
      expect(mail.sent).toEqual([])
      expect(await invitationsTo(email)).toMatchObject([{ status: 'revoked' }])
    })
  })

  describe('the same key again', () => {
    it('sends the mail again while nobody has opened the invitation', async () => {
      const email = address()
      const key = randomUUID()
      const first = await invite(email, 'new_account', { key })
      const { result, tables } = await changedBy(() =>
        invite(` ${email.toUpperCase()}`, 'new_account', { key })
      )
      expect(result).toEqual(first)
      expect(tables).toEqual([])
      expect(mail.sent).toHaveLength(2)
      expect(mail.sent[1]).toEqual(mail.sent[0])

      // Each mail has its own link, and both lead to one invitation: one account.
      const { id } = first.body.invitation as { id: string }
      const second = { token: JSON.stringify({ id, email, link: 'second' }) }
      expect(await complete(email, id)).toEqual(COMPLETED(email))
      expect(await withoutTrace(() => complete(email, id, second))).toEqual(ALREADY_ACCEPTED)
      expect(await accountsWith(email)).toHaveLength(1)
    })

    it('gives the first answer without a mail once it is opened or accepted', async () => {
      const email = address()
      const key = randomUUID()
      const first = await invite(email, 'new_account', { key })
      const { id } = first.body.invitation as { id: string }
      await validate(email, id)
      expect(await withoutTrace(() => invite(email, 'new_account', { key }))).toEqual(first)
      expect(await complete(email, id)).toEqual(COMPLETED(email))
      expect(await withoutTrace(() => invite(email, 'new_account', { key }))).toEqual(first)
    })

    it('is refused when the invitation was revoked or has expired', async () => {
      const expire = `UPDATE control_admin_invitations
                         SET expires_at = now() - interval '1 minute' WHERE id = $1`
      for (const end of [revoke, (id: string) => d.db.query(expire, [id])]) {
        const key = randomUUID()
        const { email, id } = await newInvitation(address(), { key })
        await end(id)
        expect(await withoutTrace(() => invite(email, 'new_account', { key }))).toEqual(
          refusal(409, 'invitation_ended')
        )
      }
    })

    it('leaves the invitation open when the repeated mail is not sent', async () => {
      const key = randomUUID()
      const { email, id } = await newInvitation(address(), { key })
      const again = () => invite(email, 'new_account', { key })
      mail.fails = true
      expect(await withoutTrace(again)).toEqual(failure(500, 'Internal Server Error'))
      mail.down = true
      expect(await withoutTrace(again)).toEqual(failure(503, 'member_registration_unavailable'))
      mail.fails = false
      mail.down = false
      expect(await again()).toMatchObject({ status: 201, body: { invitation: { id } } })
      expect(mail.sent).toHaveLength(1)
      // The first mail has arrived, and its link still works.
      expect(await complete(email, id)).toEqual(COMPLETED(email))
    })

    it('is refused for another address or a member, and is free for another administrator', async () => {
      const REUSED = refusal(409, 'idempotency_key_reused')
      const key = randomUUID()
      await newInvitation(address(), { key })
      expect(await withoutTrace(() => invite(address(), 'new_account', { key }))).toEqual(REUSED)
      const email = address()
      const observed = await seen(await d.member(email))
      expect(await withoutTrace(() => invite(email, observed, { key }))).toEqual(REUSED)
      await newInvitation(address(), { key, by: await d.administrator() })
    })
  })

  // ── Accepting ───────────────────────────────────────────────────────────────

  it('opening marks the invitation, and gives nobody anything', async () => {
    const { email, id } = await newInvitation()
    const { result, tables } = await changedBy(() => validate(email, id))
    expect(result).toEqual({ status: 200, body: { valid: true, email, invitationUuid: id } })
    expect(tables).toEqual(['control_admin_invitations'])
    expect(await statusOf(id)).toBe('opened')
    expect(await withoutTrace(() => validate(email, id))).toEqual(result)
  })

  describe('accepting', () => {
    it('creates one account with one INSERT: password, name and designation', async () => {
      const agent = `open-${randomUUID().slice(0, 8)}`
      const channel = `channel-${agent}`
      const { hostsNamespace, communicationChannelsNamespace } = config
      await d.gateway.createResource(
        'hosts',
        { metadata: { name: agent }, spec: { contextRef: 'fixture-context' } },
        hostsNamespace
      )
      await d.gateway.createResource(
        'communicationchannels',
        { metadata: { name: channel }, spec: { hostRef: agent, access: { mode: 'workspace' } } },
        communicationChannelsNamespace
      )
      const { email, id } = await newInvitation()
      let response!: request.Response
      let events: Row[] = []
      let lines: Row[] = []
      d.statements.length = 0
      try {
        lines = await d.loggedBy(async () => {
          events = await d.eventsOf(async () => {
            response = await request(app)
              .post('/api/v1/admin/auth/control-admin-invitations/complete')
              .send({ token: linkOf(email, id), email, name: `  ${NAME} `, password: PASSWORD })
          })
        })
      } finally {
        await d.gateway.deleteResource(
          'communicationchannels',
          channel,
          communicationChannelsNamespace
        )
        await d.gateway.deleteResource('hosts', agent, hostsNamespace)
      }
      expect({ status: response.status, body: response.body as Row }).toEqual(COMPLETED(email))
      expect(response.headers['set-cookie']).toBeUndefined()

      const [user, ...others] = await accountsWith(email)
      expect(others).toEqual([])
      expect(user).toMatchObject({
        email,
        name: NAME,
        is_administrator: true,
        lifecycle_state: 'active',
        admin_authority_generation: 1,
      })
      expect(user!.password_set_at).not.toBeNull()
      expect(await bcrypt.compare(PASSWORD, user!.password_hash as string)).toBe(true)
      const writes = d.statements.filter(text => /^\s*(INSERT INTO|UPDATE) users\b/.test(text))
      expect(writes).toEqual([expect.stringMatching(/^\s*INSERT/)])

      const userId = user!.id as string
      expect(await d.rowsOf('profiles', 'user_id = $1', [userId])).toMatchObject([
        { display_name: NAME },
      ])
      expect(await agentsOf(userId)).toEqual([agent])
      expect(await d.rowsOf('team_members', 'user_id = $1', [userId])).toEqual([])
      expect(await invitation(id)).toMatchObject({
        status: 'accepted',
        accepted_canonical_admin_user_id: userId,
        accepted_admin_id: null,
      })

      // The new person did all of it. Who has invited them is in the details.
      expect(events.length).toBeGreaterThan(1)
      for (const event of events) {
        expect(event).toMatchObject({
          operator_user_id: userId,
          operator_identity_namespace: 'canonical_admin',
          target_user_id: userId,
        })
      }
      expect(events.filter(event => event.target_ref === `administrator:${userId}`)).toMatchObject([
        { payload_metadata: { status: 'promoted', detail_ref: `invited_by:${by.id}` } },
      ])
      expect(lines).toEqual([
        {
          action: 'invitation_accepted',
          userId,
          actorKind: 'canonical_admin',
          actorId: userId,
          generation: '1',
        },
      ])

      const signedIn = await request(app)
        .post('/api/v1/admin/auth/login')
        .send({ username: email, password: PASSWORD })
      expect(signedIn.status).toBe(200)
    })

    it('has one order of its steps', async () => {
      const { email, id } = await newInvitation()
      d.statements.length = 0
      expect(await complete(email, id)).toEqual(COMPLETED(email))
      const transaction = d.statements.slice(d.statements.lastIndexOf('BEGIN'))
      const steps: [string, RegExp][] = [
        ['begin', /^BEGIN$/],
        ['the places in line', /WHEN exclusive THEN pg_advisory_xact_lock/],
        ['the row of the inviter', /^SELECT 1 FROM users WHERE id = \$1 FOR SHARE$/],
        ['the authority', /FROM identity_authority/],
        ['the rules', /users_email_binding_key/],
        ['the invitation', /FROM control_admin_invitations[\s\S]*FOR UPDATE/],
        ['the account', /^\s*INSERT INTO users\b/],
        ['the invitation is accepted', /^\s*UPDATE control_admin_invitations/],
        ['the event', /INSERT INTO administrative_events/],
        ['commit', /^COMMIT$/],
      ]
      const taken = transaction.flatMap(text =>
        steps.filter(([, statement]) => statement.test(text)).map(([step]) => step)
      )
      expect(taken).toEqual(steps.map(([step]) => step))
    })

    it('takes an address outside ASCII and a name of 120 characters', async () => {
      const { email, id } = await newInvitation(address('fixture-m\u00fcller'))
      expect((await validate(email, id)).status).toBe(200)
      expect(await complete(email, id, { name: 'n'.repeat(120) })).toEqual(COMPLETED(email))
      expect(await accountsWith(email)).toMatchObject([{ email, name: 'n'.repeat(120) }])
    })

    it('stores the address of the invitation, however the link spells it', async () => {
      const { email, id } = await newInvitation()
      const token = linkOf(` ${email.toUpperCase()} `, id)
      expect(await complete(email, id, { token })).toEqual(COMPLETED(email))
      expect(await accountsWith(email)).toMatchObject([{ email }])
    })

    const NEEDED = 'token, email, name and password are required'
    const NAME_RULE = 'name must be 1 to 120 characters without control characters'
    const PASSWORD_RULE = 'password must be between 8 and 256 characters'
    it.each<[string, Row, string]>([
      ['a username', { username: 'fixture-admin' }, 'username_not_used'],
      ['an empty username', { username: '' }, 'username_not_used'],
      ['no token', { token: undefined }, NEEDED],
      ['no address', { email: undefined }, NEEDED],
      ['a blank name', { name: '  ' }, NEEDED],
      ['no password', { password: undefined }, NEEDED],
      ['a password that is no text', { password: 1234567890 }, NEEDED],
      ['what is no address', { email: 'nobody' }, 'email must be valid'],
      ['a long name', { name: 'n'.repeat(121) }, NAME_RULE],
      ['a name with a line break', { name: 'Fixture\nName' }, NAME_RULE],
      ['a short password', { password: 'x'.repeat(7) }, PASSWORD_RULE],
      ['a long password', { password: 'x'.repeat(257) }, PASSWORD_RULE],
    ])('refuses %s', async (_name, body, error) => {
      const { email, id } = await newInvitation()
      expect(await withoutTrace(() => complete(email, id, body))).toEqual(refusal(400, error))
      expect(await statusOf(id)).toBe('pending')
    })

    it('leaves the invitation usable when the channels cannot be read', async () => {
      const { email, id } = await newInvitation()
      const read = vi
        .spyOn(d.gateway, 'listResource')
        .mockRejectedValueOnce(new Error('fixture: the cluster does not answer'))
      const hash = vi.spyOn(bcrypt, 'hash')
      try {
        expect(await withoutTrace(() => complete(email, id))).toEqual(
          failure(500, 'Internal Server Error')
        )
        expect(read).toHaveBeenCalledTimes(1)
        expect(hash).not.toHaveBeenCalled()
      } finally {
        read.mockRestore()
        hash.mockRestore()
      }
      expect(await complete(email, id)).toEqual(COMPLETED(email))
    })

    it('reads no channels and hashes nothing for an invitation that is not valid', async () => {
      const read = vi.spyOn(d.gateway, 'listResource')
      const hash = vi.spyOn(bcrypt, 'hash')
      try {
        expect(await complete(address(), randomUUID())).toEqual(INVALID)
        expect(read).not.toHaveBeenCalled()
        expect(hash).not.toHaveBeenCalled()
        const { email, id } = await newInvitation()
        expect(await complete(email, id)).toEqual(COMPLETED(email))
        expect(read).toHaveBeenCalled()
        expect(hash).toHaveBeenCalledTimes(1)
      } finally {
        read.mockRestore()
        hash.mockRestore()
      }
    })

    it('waits for its turn to hash, as every password of a member does', async () => {
      const { email, id } = await newInvitation()
      await d.db.query(
        `INSERT INTO password_verification_work
           (singleton, operation_id, owner_instance, owner_host, owner_pid)
         VALUES (true, gen_random_uuid(), gen_random_uuid(), 'fixture', 1)`
      )
      try {
        expect(await withoutTrace(() => complete(email, id))).toEqual({
          status: 429,
          body: { error: 'rate_limited', retryAfterSeconds: expect.any(Number) as number },
        })
      } finally {
        await d.db.query('DELETE FROM password_verification_work')
      }
      expect(await complete(email, id)).toEqual(COMPLETED(email))
    })

    it('leaves nothing when its last step fails, and no address or password in the log', async () => {
      const { email, id } = await newInvitation()
      await d.owner().query(`
        CREATE FUNCTION fixture_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'fixture: the step fails'; END $$;
        CREATE TRIGGER fixture_refuse BEFORE UPDATE ON control_admin_invitations
          FOR EACH ROW WHEN (NEW.status = 'accepted') EXECUTE FUNCTION fixture_refuse();`)
      const log = capturePinoOutput()
      try {
        expect(await withoutTrace(() => complete(email, id))).toEqual(
          failure(500, 'Internal Server Error')
        )
      } finally {
        log.restore()
        await d.owner().query('DROP FUNCTION fixture_refuse() CASCADE')
      }
      const written = log.lines.join('\n')
      expect(written).toContain('fixture: the step fails')
      for (const secret of ['quillon', PASSWORD, '$2b$', '$2a$']) {
        expect(written.toLowerCase()).not.toContain(secret.toLowerCase())
      }
      expect(await complete(email, id)).toEqual(COMPLETED(email))
    })

    it.each([
      ['from the start', false],
      ['since the request came', true],
    ])('is closed while a rule of unified accounts is not in force, %s', async (_name, late) => {
      const { email, id } = await newInvitation()
      const without = () => d.db.query(`ALTER INDEX ${BINDING_KEY} RENAME TO fixture_moved_key`)
      const hash = vi.spyOn(bcrypt, 'hash')
      const stop = late ? d.stopBefore(beforeLocks) : undefined
      if (!late) await without()
      try {
        const answer = withoutTrace(() => complete(email, id))
        if (stop) {
          await stop.arrival
          await without()
          stop.release()
        }
        expect(await answer).toEqual(refusal(503, 'account_rules_not_in_force'))
        expect(hash).toHaveBeenCalledTimes(late ? 1 : 0)
      } finally {
        hash.mockRestore()
        await d.db.query(`ALTER INDEX fixture_moved_key RENAME TO ${BINDING_KEY}`)
      }
      expect(await complete(email, id)).toEqual(COMPLETED(email))
    })

    it('is closed when the authority cannot be verified since the request came', async () => {
      const { email, id } = await newInvitation()
      const { arrival, release } = d.stopBefore(beforeLocks)
      opened.push(release)
      const answer = withoutTrace(() => complete(email, id))
      await arrival
      d.mountFloor('damaged')
      release()
      expect(await answer).toEqual(failure(503, 'authority_unverifiable'))
      d.mountFloor('canonical')
      expect(await complete(email, id)).toEqual(COMPLETED(email))
    })

    it('is logged as unknown when nobody answers the commit, and asking again tells more', async () => {
      const { email, id } = await newInvitation()
      const pool = vi.mocked(corePool.connect)
      const connect = pool.getMockImplementation() as unknown as () => Promise<PoolClient>
      const loseTheAnswer = async () => {
        const client = await connect()
        let accepts = false
        const query = async (text: string, values?: unknown[]) => {
          accepts ||= text.includes('accepted_canonical_admin_user_id = $2')
          const result = await client.query(text, values)
          if (accepts && text === 'COMMIT') throw new Error('fixture: the connection is lost')
          return result
        }
        return Object.assign(Object.create(client) as PoolClient, { query })
      }
      pool.mockImplementation(loseTheAnswer as unknown as typeof corePool.connect)
      const log = capturePinoOutput('info')
      try {
        expect(await complete(email, id)).toEqual(failure(500, 'Internal Server Error'))
      } finally {
        log.restore()
        pool.mockImplementation(connect as unknown as typeof corePool.connect)
      }
      const [user] = await accountsWith(email)
      const changes = log.records().filter(line => line.event === 'account_authority_changed')
      expect(changes).toMatchObject([
        { action: 'invitation_accepted', userId: user!.id, outcome: 'unknown' },
      ])
      expect(await withoutTrace(() => complete(email, id))).toEqual(ALREADY_ACCEPTED)
    })
  })

  it.each(['validate', 'complete'])('%s is limited per value and per source', async step => {
    const configured = [config.adminPublicTokenRlPerMin, config.adminPublicTokenIpRlPerMin]
    config.adminPublicTokenRlPerMin = 1
    config.adminPublicTokenIpRlPerMin = 2
    const limited = createApp(d.gateway as never)
    config.adminPublicTokenRlPerMin = configured[0]!
    config.adminPublicTokenIpRlPerMin = configured[1]!
    const { email, id } = await newInvitation()
    const ask = async (typed: string, source: string) => {
      const answer = await request(limited)
        .post(`/api/v1/admin/auth/control-admin-invitations/${step}`)
        .set('X-Forwarded-For', source)
        .send({ token: linkOf(typed, id), email: typed, name: NAME, password: PASSWORD })
      return answer.status
    }
    const source = '198.51.100.7'
    const wrong = address()
    expect(await ask(wrong, source)).toBe(404)
    expect(await ask(wrong, source)).toBe(429)
    expect(await ask(address(), source)).toBe(404)
    // The third value of this source, and it is a link that is valid.
    expect(await ask(email, source)).toBe(429)
    expect(await statusOf(id)).toBe('pending')
    expect(await ask(email, '198.51.100.8')).toBe(200)
  })

  // ── What is not valid ───────────────────────────────────────────────────────

  describe('an invitation is not valid', () => {
    it('with a refused token, and nobody knows while the service does not answer', async () => {
      const { email, id } = await newInvitation()
      await neither(email, id, INVALID, { token: 'no link' })
      mail.down = true
      await neither(email, id, failure(503, 'member_registration_unavailable'))
      mail.down = false
      expect(await withoutTrace(() => validate(email, id, { token: ' ' }))).toEqual(
        refusal(400, 'token is required')
      )
    })

    it('for another address, or when there is none', async () => {
      const { email, id } = await newInvitation()
      await neither(address(), id, INVALID)
      await neither(email, randomUUID(), INVALID)
      // lower() in PostgreSQL makes a k of the Kelvin sign, and that is another mailbox.
      const kim = await newInvitation(address('kim'))
      const token = linkOf(kim.email.replace('kim', '\u212Aim'), kim.id)
      await neither(kim.email, kim.id, INVALID, { token })
    })

    it('after it was revoked or has expired, or when it is one of the old accounts', async () => {
      const revoked = await newInvitation()
      await revoke(revoked.id)
      await neither(revoked.email, revoked.id, INVALID)
      for (const status of ['pending', 'opened']) {
        const expired = await storedInvitation({ status, expired: true })
        await neither(expired.email, expired.id, INVALID)
        const old = await storedInvitation({ status, regime: 'legacy' })
        await neither(old.email, old.id, INVALID)
      }
    })

    it('after the inviter was demoted, and a new promotion does not revive it', async () => {
      const inviter = await d.administrator()
      const pending = await newInvitation(address(), { by: inviter })
      const open = await newInvitation(address(), { by: inviter })
      expect((await validate(open.email, open.id)).status).toBe(200)
      await d.demote(by, inviter.id)
      for (const { email, id } of [pending, open]) {
        expect(await statusOf(id)).toBe('revoked')
        await neither(email, id, INVALID)
      }
      expect((await d.promote(by, inviter.id)).status).toBe(200)
      for (const { email, id } of [pending, open]) await neither(email, id, INVALID)
    })

    it('after the inviter was removed', async () => {
      const inviter = await d.administrator()
      const { email, id } = await newInvitation(address(), { by: inviter })
      await d.retire(by, inviter.id)
      expect(await statusOf(id)).toBe('revoked')
      await neither(email, id, INVALID)
    })

    it('of somebody who does not administer, even where it was left open', async () => {
      const removed = await d.member()
      await d.retire(by, removed)
      for (const inviter of [await d.member(), removed, await removedWithDesignation()]) {
        const { email, id } = await storedInvitation({ inviter })
        await neither(email, id, INVALID)
      }
    })

    it.each<[string, Stop, 'inviter' | 'invitation']>([
      ['the inviter administers no more since the password was hashed', beforeLocks, 'inviter'],
      ['it has expired since the password was hashed', beforeLocks, 'invitation'],
      ['it has expired since the locks were taken', afterPeople, 'invitation'],
    ])('when %s', async (_name, stop, whose) => {
      const inviter = await d.administrator()
      const { email, id } = await newInvitation(address(), { by: inviter })
      const { arrival, release } = d.stopBefore(stop)
      opened.push(release)
      const accepting = start(() => complete(email, id))
      await arrival
      // Straight in the database, so the row of the invitation is left open.
      if (whose === 'inviter') await d.db.query(DEMOTE, [inviter.id])
      else {
        await d.db.query(
          'UPDATE control_admin_invitations SET expires_at = clock_timestamp() WHERE id = $1',
          [id]
        )
      }
      release()
      expect(await accepting.promise).toEqual(INVALID)
      expect(await statusOf(id)).toBe('pending')
      expect(await accountsWith(email)).toEqual([])
    })

    it('when an account has the address meanwhile, and that one is not adopted', async () => {
      const joined = await newInvitation()
      await (
        await signUp(joined.email)
      )()
      const spelled = await newInvitation()
      await d.member(`  ${spelled.email.toUpperCase()} `)
      const removed = await storedInvitation({})
      await d.retire(by, await d.member(removed.email))
      await d.db.query(`UPDATE control_admin_invitations SET status = 'pending' WHERE id = $1`, [
        removed.id,
      ])
      const capital = await newInvitation(address('fixture-m\u00fcller'))
      await d.member(capital.email.toUpperCase())
      for (const { email, id } of [joined, spelled, removed, capital]) {
        const before = await accountsWith(email)
        expect(before).toMatchObject([{ is_administrator: false, password_hash: null }])
        await neither(email, id, ACCOUNT_EXISTS)
        expect(await accountsWith(email)).toEqual(before)
      }
      // An administrator sees it until they promote the person or revoke it.
      const listed = { id: joined.id, email: joined.email, status: 'pending' }
      expect((await list()).body.invitations).toContainEqual(expect.objectContaining(listed))
    })

    it('twice: whoever comes again learns that it was accepted', async () => {
      const { email, id } = await newInvitation()
      expect(await complete(email, id)).toEqual(COMPLETED(email))
      await neither(email, id, ALREADY_ACCEPTED)
      await neither(address(), id, INVALID)
    })

    it('but it stays valid when the inviter changes their password or address', async () => {
      const inviter = await d.administrator()
      const first = await newInvitation(address(), { by: inviter })
      const second = await newInvitation(address(), { by: inviter })
      await d.db.query(`UPDATE users SET password_hash = 'fixture-new' WHERE id = $1`, [inviter.id])
      expect(await complete(first.email, first.id)).toEqual(COMPLETED(first.email))
      await d.db.query('UPDATE users SET email = $2 WHERE id = $1', [inviter.id, address()])
      expect(await complete(second.email, second.id)).toEqual(COMPLETED(second.email))
    })
  })

  // ── The end of an address ───────────────────────────────────────────────────

  /** What ends an invitation to somebody who has an account by now. */
  const readdress = async (id: string, email = address()) => {
    const [stored] = await d.rowsOf('users', 'id = $1', [id])
    return d.send(by, 'post', `/users/${id}/email`, {
      observedGeneration: await d.generationOf(id),
      observedEmail: stored!.email,
      email,
    })
  }
  const ownAddress = async (who: { token: string }, email = address()) => {
    const asked = await d.send(who, 'post', '/settings/email-change', { email })
    expect(asked.status).toBe(202)
    const { id } = asked.body.confirmation as { id: string }
    return d.send(NOBODY, 'post', '/auth/control-admin-email-confirmations/complete', {
      token: linkOf(email, id),
      email,
    })
  }
  const removeInTeam = async (id: string) => {
    const manager = await d.member()
    const team = await d.fixture().seedTeam('managed')
    await d.fixture().addMembership(team, manager, 'admin')
    await d.fixture().addMembership(team, id, 'member')
    const session = await d.desktopSession(manager)
    return () => d.removeAsTeamAdmin(session, id)
  }

  describe('an open invitation ends', () => {
    /** An open invitation, with a paired one for the Desktop app as the old accounts have. */
    async function openInvitation(status: 'pending' | 'opened' = 'pending') {
      const { email, id } = await newInvitation()
      if (status === 'opened') await validate(email, id)
      const paired = await d.fixture().invite(email, { purpose: 'admin_desktop_access' })
      const statuses = async () => [
        await statusOf(id),
        (await d.rowsOf('invitations', 'id = $1', [paired]))[0]!.status,
      ]
      expect(await statuses()).toEqual([status, 'pending'])
      return { email, id, statuses }
    }

    it.each<[string, (id: string, email: string) => Promise<Answer>]>([
      ['an administrator changes the address', id => readdress(id)],
      ['the person changes their address', async id => ownAddress(await d.administrator(id))],
      ['the person is promoted', id => d.promote(by, id)],
      [
        'the person is promoted through the invitation',
        async (id, email) => invite(email, await seen(id)),
      ],
      ['an administrator removes the person', id => d.retire(by, id)],
      [
        'an administrator removes the person, who is one too',
        async id => d.retire(by, (await d.administrator(id)).id),
      ],
      ['a team administrator removes the person', async id => (await removeInTeam(id))()],
    ])('when %s', async (_name, end) => {
      const another = await openInvitation()
      const old = await storedInvitation({ regime: 'legacy' })
      expect((await end(await d.member(old.email), old.email)).status).toBe(200)
      expect(await statusOf(old.id)).toBe('pending')
      for (const status of ['pending', 'opened'] as const) {
        const { email, id, statuses } = await openInvitation(status)
        const person = await d.member(` ${email.toUpperCase()}`)
        expect((await end(person, email)).status).toBe(200)
        expect(await statuses()).toEqual(['revoked', 'revoked'])
        await neither(email, id, INVALID)
      }
      expect(await another.statuses()).toEqual(['pending', 'pending'])
    })

    it('but not when only capitals or outer spaces of the address change', async () => {
      const { email, id, statuses } = await openInvitation()
      const person = await d.member(` ${email.toUpperCase()} `)
      expect((await readdress(person, email)).body).toMatchObject({ outcome: 'changed', email })
      expect(await statuses()).toEqual(['pending', 'pending'])
      await neither(email, id, ACCOUNT_EXISTS)
    })

    it.each<[string, (id: string) => Promise<unknown>]>([
      [
        'who changes it and is demoted',
        async id => {
          expect((await ownAddress(await d.signIn(id))).status).toBe(200)
          expect((await d.demote(by, id)).status).toBe(200)
        },
      ],
      [
        'who is removed and gets another one',
        async id => {
          expect((await d.retire(by, id)).status).toBe(200)
          expect((await readdress(id)).status).toBe(200)
        },
      ],
    ])('and is of no use when its address is free again after somebody %s', async (_name, free) => {
      const { email, id } = await newInvitation()
      const joins = await signUp(email)
      expect(await joins()).toMatchObject({ data: { accepted: true } })
      const [member] = await accountsWith(email)
      expect((await d.promote(by, member!.id as string)).status).toBe(200)
      await free(member!.id as string)
      expect(await accountsWith(email)).toEqual([])
      await neither(email, id, INVALID)

      const next = await newInvitation(email)
      expect(await complete(email, next.id)).toEqual(COMPLETED(email))
    })
  })

  // ── Listing, revoking and what is closed ────────────────────────────────────

  it('the list has the administrators and the open invitations, without a username', async () => {
    const inviter = await d.administrator()
    await d.db.query(`UPDATE users SET name = 'Fixture Inviter' WHERE id = $1`, [inviter.id])
    const desktop = await d.member()
    await d.link(by, inviter, desktop)
    const removed = await d.administrator()
    await d.retire(by, removed.id)
    const designated = await removedWithDesignation()
    const pending = await newInvitation(address(), { by: inviter })
    const open = await newInvitation()
    await validate(open.email, open.id)
    const others = [
      await storedInvitation({ expired: true }),
      await storedInvitation({ status: 'revoked' }),
      await storedInvitation({ regime: 'legacy' }),
    ]

    type Listed = { admins: Row[]; invitations: Row[] }
    const { status, body } = await list()
    expect(status).toBe(200)
    const { admins, invitations } = body as Listed
    const admin = (id: string) => admins.find(entry => entry.id === id)
    const stored = (await d.rowsOf('users', 'id = $1', [inviter.id]))[0]!
    expect(admin(inviter.id)).toEqual({
      id: inviter.id,
      name: 'Fixture Inviter',
      email: inviter.email,
      adminGeneration: await d.generationOf(inviter.id),
      createdAt: new Date(stored.created_at as string).toISOString(),
      gfsOperatorLinkStatus: 'active',
      isCurrent: false,
      isSetupOnly: false,
    })
    expect(admin(by.id)).toMatchObject({
      name: null,
      gfsOperatorLinkStatus: 'none',
      isCurrent: true,
    })
    for (const id of [desktop, removed.id, designated]) expect(admin(id)).toBeUndefined()

    const sent = (id: string) => invitations.find(entry => entry.id === id)
    const row = await invitation(pending.id)
    expect(sent(pending.id)).toEqual({
      id: pending.id,
      email: pending.email,
      status: 'pending',
      expiresAt: new Date(row.expires_at as string).toISOString(),
      createdAt: new Date(row.created_at as string).toISOString(),
      invitedBy: { id: inviter.id, displayName: 'Fixture Inviter' },
    })
    expect(sent(open.id)).toMatchObject({
      status: 'opened',
      invitedBy: { id: by.id, displayName: by.email },
    })
    for (const { id } of others) expect(sent(id)).toBeUndefined()
    expect(JSON.stringify(body)).not.toContain('username')

    const link = `/control-admins/${inviter.id}/gfs-operator-link`
    const unlink = () => d.send(by, 'delete', link, { reason: 'fixture' })
    expect((await unlink()).body).toMatchObject({ revoked: true })
    const later = (await list()).body as Listed
    expect(later.admins.find(({ id }) => id === inviter.id)).toMatchObject({
      gfsOperatorLinkStatus: 'revoked',
    })
    // The second time there is nothing to revoke.
    expect((await withoutTrace(unlink)).body).toMatchObject({ revoked: false })
  })

  describe('revoking', () => {
    const REVOKED: Answer = { status: 200, body: { revoked: true } }

    it('is for every administrator, and says the same about an id that is none', async () => {
      const other = await d.administrator()
      for (const open of [false, true]) {
        const { email, id } = await newInvitation()
        if (open) await validate(email, id)
        expect(await revoke(id, other)).toEqual(REVOKED)
        expect(await statusOf(id)).toBe('revoked')
        expect(await withoutTrace(() => revoke(id, other))).toEqual(REVOKED)
      }
      for (const id of [randomUUID(), 'nobody']) {
        expect(await withoutTrace(() => revoke(id))).toEqual(REVOKED)
      }
    })

    it('leaves an accepted one, and one of the old accounts, as they are', async () => {
      const accepted = await newInvitation()
      expect(await complete(accepted.email, accepted.id)).toEqual(COMPLETED(accepted.email))
      const old = await storedInvitation({ regime: 'legacy' })
      for (const { id } of [accepted, old]) {
        expect(await withoutTrace(() => revoke(id))).toEqual(REVOKED)
      }
    })
  })

  it('removing an old account and making one a member are closed, before anything is read', async () => {
    const { rows } = await d.db.query('SELECT id::text AS id FROM control_admin_users LIMIT 1')
    const old = (rows[0] as { id: string }).id
    for (const id of [old, randomUUID(), by.id, 'nobody']) {
      for (const [method, path] of [
        ['delete', `/control-admins/${id}`],
        ['post', `/control-admins/${id}/member`],
      ] as const) {
        d.statements.length = 0
        expect(await d.send(by, method, path)).toEqual(refusal(409, 'unified_accounts'))
        expect(d.statements.filter(text => text.includes('control_admin_users'))).toEqual([])
        expect(d.statements).not.toContain('BEGIN')
        expect(await withoutTrace(() => d.send(by, method, path))).toMatchObject({ status: 409 })
      }
    }
  })

  // ── The three modes ─────────────────────────────────────────────────────────

  it('while it cannot be verified who administers, everything is closed', async () => {
    const { email, id } = await newInvitation()
    d.mountFloor('damaged')
    for (const ask of [
      () => lookup(email),
      () => invite(address()),
      () => list(),
      () => revoke(id),
      () => d.send(by, 'delete', `/control-admins/${by.id}`),
      () => d.send(by, 'post', `/control-admins/${by.id}/member`),
      () => validate(email, id),
      () => complete(email, id),
    ]) {
      expect(await withoutTrace(ask)).toEqual(failure(503, 'authority_unverifiable'))
    }
  })

  it('with old accounts there is no lookup, and an invitation of a member is not valid', async () => {
    await d.use('old')
    const old = await d.oldAdministrator()
    expect(await withoutTrace(() => lookup(address(), old))).toEqual(
      refusal(409, 'unified_accounts_required')
    )
    const { email, id } = await storedInvitation({ inviter: await d.member() })
    expect(await withoutTrace(() => validate(email, id))).toEqual(INVALID)
    expect(await withoutTrace(() => complete(email, id, { username: 'fixture-name' }))).toEqual(
      refusal(404, 'not_found')
    )
  })

  // ── Two at once ─────────────────────────────────────────────────────────────

  function start<T>(work: () => Promise<T>) {
    const state = { done: false }
    const promise = work().finally(() => {
      state.done = true
    })
    running.push(promise.catch(() => undefined))
    return { promise, state }
  }

  /** Until it waits for a lock (`true`) or is done. */
  async function waitsOrEnds(state: { done: boolean }): Promise<boolean> {
    const deadline = Date.now() + WAIT_TIMEOUT_MS
    while (!state.done) {
      const { rows } = await d.owner().query(
        `SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
          WHERE NOT l.granted AND a.datname = current_database()`
      )
      if (rows.length > 0) return true
      if (Date.now() > deadline) throw new Error('timed out: neither waiting nor done')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    return false
  }

  /** The first request is held at `stop`. `meets` says whether the second one waits for it. */
  async function race<A, B>(
    first: () => Promise<A>,
    second: () => Promise<B>,
    { stop = afterPeople, meets = true }: { stop?: Stop; meets?: boolean } = {}
  ): Promise<{ first: A; second: B }> {
    const { arrival, release } = d.stopBefore(stop)
    opened.push(release)
    const held = start(first)
    await Promise.race([
      arrival,
      held.promise.then(result => {
        throw new Error(`done before it was held: ${JSON.stringify(result)}`)
      }),
    ])
    const later = start(second)
    const waited = await waitsOrEnds(later.state)
    release()
    const result = { first: await held.promise, second: await later.promise }
    expect(waited, 'the second request waits for the first').toBe(meets)
    return result
  }

  /**
   * A first sign-in of a member through the provider, which links their account. The
   * provider has said who they are, and nothing of Evenfire is decided yet.
   */
  async function providerSignIn(email: string, app: 'Desktop' | 'Control UI') {
    const { provider, env, authorize, signIn } = createOidcMemberSignInFakeProvider()
    const claims = { sub: `subject-${email}`, email, email_verified: true }
    const common = { gateway: d.gateway, provider, policy: provider.memberSignIn! }
    if (app === 'Desktop') {
      const proof = await signIn(claims)
      const codeChallenge = createHash('sha256').update('fixture').digest('base64url')
      const completion = { kind: 'desktop_code', codeChallenge } as const
      return () => signInOidcMember({ ...common, proof, completion })
    }
    const redirectUri = 'https://control.example.test/api/oidc/callback'
    const engine = new OidcProtocolEngine(provider, {
      purpose: OIDC_ADMIN_ATTEMPT_PURPOSE,
      redirectUri,
      db: d.owner(),
      getClientSecret: () => readOidcClientSecret(provider, env),
      encryptionKeyHex: 'cd'.repeat(32),
    })
    const browserBinding = randomUUID().padEnd(43, 'x')
    const { authorizationUrl } = await engine.beginIdentityProofAttempt({ browserBinding })
    const callback = authorize(authorizationUrl, claims, { redirectUri })
    const proof = await engine.completeIdentityProofAttempt({ ...callback, browserBinding })
    return () => signInOidcMember({ ...common, proof, completion: { kind: 'admin_session' } })
  }

  describe('two at once', () => {
    it('accepting twice makes one account', async () => {
      const { email, id } = await newInvitation()
      const { first, second } = await race(
        () => complete(email, id),
        () => complete(email, id, { name: 'Somebody Else' })
      )
      expect(first).toEqual(COMPLETED(email))
      expect(second).toEqual(ALREADY_ACCEPTED)
      expect(await accountsWith(email)).toMatchObject([{ name: NAME }])
    })

    it('accepting and demoting the inviter: whoever is first decides', async () => {
      const early = await d.administrator()
      const kept = await newInvitation(address(), { by: early })
      const accepted = await race(
        () => complete(kept.email, kept.id),
        () => d.demote(by, early.id)
      )
      expect(accepted.first).toEqual(COMPLETED(kept.email))
      expect(accepted.second.status).toBe(200)
      expect(await accountsWith(kept.email)).toMatchObject([{ is_administrator: true }])

      const late = await d.administrator()
      const lost = await newInvitation(address(), { by: late })
      const demoted = await race(
        () => d.demote(by, late.id),
        () => complete(lost.email, lost.id)
      )
      expect(demoted.first.status).toBe(200)
      expect(demoted.second).toEqual(INVALID)
      expect(await accountsWith(lost.email)).toEqual([])
    })

    it('accepting and revoking: whoever is first decides', async () => {
      const other = await d.administrator()
      const kept = await newInvitation()
      const accepted = await race(
        () => complete(kept.email, kept.id),
        () => revoke(kept.id, other),
        { stop: text => /^\s*INSERT INTO users\b/.test(text) }
      )
      expect(accepted.first).toEqual(COMPLETED(kept.email))
      expect(accepted.second.status).toBe(200)
      expect(await statusOf(kept.id)).toBe('accepted')

      const lost = await newInvitation()
      const revoked = await race(
        () => revoke(lost.id, other),
        () => complete(lost.email, lost.id),
        { stop: beforeCommit }
      )
      expect(revoked.first.status).toBe(200)
      expect(revoked.second).toEqual(INVALID)
      expect(await statusOf(lost.id)).toBe('revoked')
      expect(await accountsWith(lost.email)).toEqual([])
    })

    it('accepting and a sign-up with another spelling: one account, of whoever is first', async () => {
      const spelled = (email: string) => email.replace('fixture-quillon', 'Fixture-Quillon')
      const kept = await newInvitation()
      const joinsLate = await signUp(spelled(kept.email))
      const accepted = await race(() => complete(kept.email, kept.id), joinsLate, {
        stop: beforeAccepted,
      })
      expect(accepted.first).toEqual(COMPLETED(kept.email))
      expect(await accountsWith(kept.email)).toMatchObject([{ is_administrator: true, name: NAME }])

      const lost = await newInvitation()
      const joinsEarly = await signUp(spelled(lost.email))
      const joined = await race(joinsEarly, () => complete(lost.email, lost.id), {
        stop: beforeCommit,
      })
      expect(joined.first).toMatchObject({ data: { accepted: true } })
      expect(joined.second).toEqual(ACCOUNT_EXISTS)
      expect(await accountsWith(lost.email)).toMatchObject([
        { is_administrator: false, password_hash: null },
      ])
      expect(await statusOf(lost.id)).toBe('pending')
    })

    it.each<[string, (id: string) => Promise<() => Promise<Answer>>]>([
      ['a new address of who has it', async id => () => readdress(id)],
      ['removing who has it', async id => () => d.retire(by, id)],
      ['a team administrator who removes who has it', removeInTeam],
    ])('accepting and %s: both end, and the link makes no account', async (_name, prepare) => {
      /** Accepting has found nobody with the address. Then somebody joins in another way. */
      const acceptsLate = async () => {
        const { email, id } = await newInvitation()
        const { arrival, release } = d.stopBefore(beforeLocks)
        opened.push(release)
        const accepting = start(() => complete(email, id))
        await arrival
        const end = await prepare(await d.member(email))
        const accept = () => {
          release()
          return accepting.promise
        }
        const administrators = async () =>
          (await accountsWith(email)).filter(account => account.is_administrator)
        return { id, end, accept, administrators }
      }
      const lost = await acceptsLate()
      const ended = await race(lost.end, lost.accept, { stop: afterRevoking })
      expect(ended.first.status).toBe(200)
      expect(ended.second).toEqual(INVALID)
      expect(await statusOf(lost.id)).toBe('revoked')
      expect(await lost.administrators()).toEqual([])

      const late = await acceptsLate()
      const accepted = await race(late.accept, late.end, { stop: afterInvitation })
      expect(accepted.first).toEqual(ACCOUNT_EXISTS)
      expect(accepted.second.status).toBe(200)
      expect(await statusOf(late.id)).toBe('revoked')
      expect(await late.administrators()).toEqual([])
    })

    it('inviting twice stores one invitation', async () => {
      const email = address()
      const other = await d.administrator()
      const { first, second } = await race(
        () => invite(email),
        () => invite(email.toUpperCase(), 'new_account', { by: other })
      )
      expect(first.status).toBe(201)
      expect(second).toEqual(refusal(409, 'invitation_open'))
      expect(await invitationsTo(email)).toHaveLength(1)
      expect(mail.sent).toHaveLength(1)

      const again = address()
      const key = randomUUID()
      const same = () => invite(again, 'new_account', { key })
      const repeated = await race(same, same)
      expect(repeated.first.status).toBe(201)
      expect(repeated.second).toEqual(repeated.first)
      expect(await invitationsTo(again)).toHaveLength(1)
    })

    it('inviting and a sign-up: the account is seen, or the invitation is of no use', async () => {
      const taken = address()
      const joins = await signUp(taken)
      const { arrival, release } = d.stopBefore(beforeLocks)
      opened.push(release)
      const invited = start(() => invite(taken))
      await arrival
      expect(await joins()).toMatchObject({ data: { accepted: true } })
      release()
      expect(await invited.promise).toEqual(refusal(409, 'target_changed'))
      expect(await invitationsTo(taken)).toEqual([])
      expect(mail.sent).toEqual([])

      const late = address()
      const joinsLate = await signUp(late)
      const both = await race(() => invite(late), joinsLate, { stop: beforeCommit, meets: false })
      expect(both.first.status).toBe(201)
      const { id } = both.first.body.invitation as { id: string }
      expect(await withoutTrace(() => complete(late, id))).toEqual(ACCOUNT_EXISTS)
    })

    it('promoting through the invitation and a demotion: the later one sees the earlier', async () => {
      const other = await d.administrator()
      const kept = await d.administrator()
      const observed = await seen(kept.id)
      const promoted = await race(
        () => invite(kept.email, observed),
        () => d.demote(other, kept.id, { generation: observed.adminGeneration })
      )
      expect(promoted.first.body).toMatchObject({ result: { outcome: 'already' } })
      expect(promoted.second.status).toBe(200)

      const lost = await d.administrator()
      const before = await seen(lost.id)
      const demoted = await race(
        () => d.demote(other, lost.id, { generation: before.adminGeneration }),
        () => invite(lost.email, before)
      )
      expect(demoted.first.status).toBe(200)
      expect(demoted.second).toEqual(refusal(409, 'target_changed'))
      expect((await d.person(lost.id))?.isAdministrator).toBe(false)
    })

    it('promoting and the demotion of the one who promotes: whoever is first decides', async () => {
      const other = await d.administrator()
      for (const promotionFirst of [true, false]) {
        const leaving = await d.administrator()
        const email = address()
        const member = await d.member(email)
        const observed = await seen(member)
        const promote = () => invite(email, observed, { by: leaving })
        const demote = () => d.demote(other, leaving.id)
        const { first, second } = await (promotionFirst
          ? race(promote, demote)
          : race(demote, promote))
        expect(first.status).toBe(200)
        if (promotionFirst) expect(second.status).toBe(200)
        else expect(second).toEqual(failure(401, 'admin_proof_stale'))
        expect((await d.person(member))?.isAdministrator).toBe(promotionFirst)
      }
    })

    it.each([
      ['Desktop', 'desktop_code_issued', 'desktop_code_issued'],
      // Whoever becomes an administrator before it ends has the session of one.
      ['Control UI', 'signed_in', 'not_an_administrator'],
    ] as const)(
      'promoting and the first sign-in of the member through a provider, in %s: both stay',
      async (app, afterPromotion, beforePromotion) => {
        for (const promotionFirst of [true, false]) {
          const email = address()
          const member = await d.member(email)
          const observed = await seen(member)
          const promote = () => invite(email, observed)
          const signIn = await providerSignIn(email, app)
          const { promoted, signedIn } = promotionFirst
            ? await race(promote, signIn, { stop: beforeCommit }).then(({ first, second }) => ({
                promoted: first,
                signedIn: second,
              }))
            : await race(signIn, promote, { stop: beforeCommit }).then(({ first, second }) => ({
                promoted: second,
                signedIn: first,
              }))
          expect(promoted).toMatchObject({ status: 200, body: { result: { outcome: 'changed' } } })
          expect(signedIn).toMatchObject({
            status: promotionFirst ? afterPromotion : beforePromotion,
            userId: member,
            created: { account: false, link: true },
          })
          expect((await d.person(member))?.isAdministrator).toBe(true)
          expect(await d.rowsOf('user_oidc_links', 'user_id = $1', [member])).toHaveLength(1)
          expect(await accountsWith(email)).toHaveLength(1)
        }
      }
    )

    it('promoting and joining a team again: both stay', async () => {
      for (const promotionFirst of [true, false]) {
        const email = address()
        const member = await d.member(email)
        const team = await d.fixture().seedTeam('again')
        await d.fixture().addMembership(team, member, 'member', 'deleted')
        const joins = await signUp(email, team)
        const observed = await seen(member)
        const promote = () => invite(email, observed)
        await (promotionFirst
          ? race<unknown, unknown>(promote, joins, { stop: beforeCommit })
          : race<unknown, unknown>(joins, promote, { stop: beforeCommit }))
        expect((await d.person(member))?.isAdministrator).toBe(true)
        expect(await d.rowsOf('team_members', 'user_id = $1', [member])).toMatchObject([
          { status: 'active' },
        ])
      }
    })
  })
})
