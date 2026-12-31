import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import {
  type Answer,
  type DesignationDeployments,
  createDesignationDeployments,
} from './helpers/designationDeployment.js'
import { MigrationDatabases } from './helpers/migrationDatabases.js'
import './realPostgres.requirement.js'

// The invitations that an administrator sends, resends and cancels in Control UI. Whoever
// is demoted meanwhile stores nothing more and sends no more mail.

type Sent = { email: string; token: string }
const mail = vi.hoisted(() => ({
  sent: [] as Sent[],
  /** Runs once, while the next mail is on its way. */
  meanwhile: undefined as undefined | ((sent: Sent) => unknown),
}))
vi.mock('../src/services/invitationFlowRegistrationService.js', () => ({
  registerAndSendInvitation: async (
    email: string,
    token: string,
    _team: unknown,
    _created: unknown,
    _expires: unknown,
    options?: { check?: () => Promise<void> }
  ) => {
    await options?.check?.()
    const sent = { email, token }
    const meanwhile = mail.meanwhile
    mail.meanwhile = undefined
    await meanwhile?.(sent)
    mail.sent.push(sent)
  },
}))

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const STALE = { status: 401, body: expect.objectContaining({ error: 'admin_proof_stale' }) }

type Request = { method: 'post' | 'delete'; path: string; body?: object }
type Route = {
  prepare: () => Promise<Request>
  /** The first statement of the route after its guard and its reads. */
  first: RegExp
  /** The tables that a normal request changes. */
  changes: string[]
  mails: number
}

/** How the transaction of an administrator with a proof begins. */
const LOCKS = /set_config\(name/
const READS_THE_INVITATION = /SELECT DISTINCT i\.id/
/** The question whether somebody still is an administrator. */
const ASKS_AGAIN = /admin_authority_generation[\s\S]+control_admin_revoked_tokens/

describeRealPostgres('an administrator who invites somebody', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let d: DesignationDeployments
  let releases: (() => void)[] = []

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    d = await createDesignationDeployments(databases, 'admin_invitations')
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
    mail.sent.length = 0
    mail.meanwhile = undefined
  })

  afterEach(() => {
    // A test that has failed can leave a request waiting.
    for (const release of releases) release()
    releases = []
  })

  // ── The routes ──────────────────────────────────────────────────────────────

  const address = () => `fixture-${randomUUID().slice(0, 8)}@example.test`
  const team = () => d.fixture().seedTeam('team')
  const pending = (teamId: string | null) =>
    d.fixture().invite(address(), { purpose: 'member_invitation', teamId })

  const ROUTES: Record<string, Route> = {
    'POST /invitations': {
      prepare: async () => ({
        method: 'post',
        path: '/invitations',
        body: { name: 'Fixture', email: address(), teams: [{ teamId: await team() }] },
      }),
      first: LOCKS,
      changes: ['invitation_teams', 'invitations'],
      mails: 1,
    },
    'POST /teams/:teamId/invitations': {
      prepare: async () => ({
        method: 'post',
        path: `/teams/${await team()}/invitations`,
        body: { name: 'Fixture', email: address(), role: 'inviter' },
      }),
      first: LOCKS,
      changes: ['invitation_teams', 'invitations'],
      mails: 1,
    },
    'POST /invitations/:invitationId/resend': {
      prepare: async () => ({
        method: 'post',
        path: `/invitations/${await pending(null)}/resend`,
      }),
      first: READS_THE_INVITATION,
      changes: [],
      mails: 1,
    },
    'POST /teams/:teamId/invitations/:invitationId/resend': {
      prepare: async () => {
        const teamId = await team()
        return {
          method: 'post',
          path: `/teams/${teamId}/invitations/${await pending(teamId)}/resend`,
        }
      },
      first: READS_THE_INVITATION,
      changes: [],
      mails: 1,
    },
    'DELETE /invitations/:invitationId': {
      prepare: async () => ({ method: 'delete', path: `/invitations/${await pending(null)}` }),
      first: LOCKS,
      changes: ['invitations'],
      mails: 0,
    },
    'DELETE /teams/:teamId/invitations/:invitationId': {
      prepare: async () => {
        const teamId = await team()
        return { method: 'delete', path: `/teams/${teamId}/invitations/${await pending(teamId)}` }
      },
      first: LOCKS,
      changes: ['invitations'],
      mails: 0,
    },
  }
  const each = it.each(Object.entries(ROUTES))
  /** The two that store an invitation and then send it. */
  const sending = it.each(
    Object.entries(ROUTES).filter(([, { changes, mails }]) => changes.length > 0 && mails > 0)
  )

  const ask = (by: { token: string }, { method, path, body }: Request): Promise<Answer> =>
    d.send(by, method, path, body)

  const demote = (id: string) =>
    d.db.query('UPDATE users SET is_administrator = false WHERE id = $1', [id])

  function stopBefore(statement: RegExp) {
    const stop = d.stopBefore(text => statement.test(text))
    releases.push(stop.release)
    return stop
  }

  const statusOf = async (token: string) =>
    (await d.rowsOf('invitations', 'token = $1', [token])).map(row => row.status)

  // ── What a request does ─────────────────────────────────────────────────────

  each('%s: does it for an administrator', async (_name, { prepare, changes, mails }) => {
    const admin = await d.administrator()
    const asked = await prepare()
    const { tables, result } = await d.changesOf(() => ask(admin, asked))
    expect(result.status).toBe(200)
    expect(tables).toEqual(changes)
    expect(mail.sent).toHaveLength(mails)
  })

  each('%s: does it for an old account', async (_name, { prepare, changes, mails }) => {
    await d.use('old')
    const admin = await d.oldAdministrator()
    const asked = await prepare()
    const { tables, result } = await d.changesOf(() => ask(admin, asked))
    expect(result.status).toBe(200)
    expect(tables).toEqual(changes)
    expect(mail.sent).toHaveLength(mails)
  })

  each(
    '%s: does nothing after a demotion between the guard and the effect',
    async (_name, route) => {
      const admin = await d.administrator()
      const asked = await route.prepare()
      const { tables, result } = await d.changesOf(async () => {
        const stop = stopBefore(route.first)
        const answer = ask(admin, asked)
        await Promise.race([stop.arrival, answer])
        await demote(admin.id)
        stop.release()
        return answer
      })
      expect(result).toEqual(STALE)
      // That is the demotion, with its signal for open pages.
      expect(tables).toEqual(['entity_change_outbox', 'users'])
      expect(mail.sent).toEqual([])
    }
  )

  // ── Between the invitation and its mail ─────────────────────────────────────

  sending('%s: sends no mail after a demotion that comes before it', async (_name, route) => {
    const admin = await d.administrator()
    const asked = await route.prepare()
    const { email } = asked.body as { email: string }

    const stored = stopBefore(/^COMMIT$/)
    const answer = ask(admin, asked)
    await Promise.race([stored.arrival, answer])
    const beforeMail = stopBefore(ASKS_AGAIN)
    stored.release()
    await Promise.race([beforeMail.arrival, answer])
    await demote(admin.id)
    beforeMail.release()

    expect(await answer).toEqual(STALE)
    expect(mail.sent).toEqual([])
    // A draft is no invitation yet, and is deleted after a day.
    const [draft, ...more] = await d.rowsOf('invitations', 'email = $1', [email])
    expect(draft).toMatchObject({ status: 'draft' })
    expect(more).toEqual([])
  })

  sending(
    '%s: stores before it sends, and makes the invitation valid last',
    async (_name, route) => {
      const admin = await d.administrator()
      const seen: unknown[] = []
      mail.meanwhile = async ({ token }) => {
        seen.push(...(await statusOf(token)))
        // Once the mail is out the invitation is made valid, whoever they are by then.
        await demote(admin.id)
      }
      const answer = await ask(admin, await route.prepare())
      expect(answer).toMatchObject({ status: 200, body: { status: 'pending' } })
      expect(seen).toEqual(['draft'])
      expect(await statusOf(mail.sent[0]!.token)).toEqual(['pending'])
      expect((await ask(admin, await route.prepare())).status).toBe(401)
    }
  )

  // ── What the answers contain ────────────────────────────────────────────────

  describe.each(['unified', 'old'] as const)('with %s accounts', mode => {
    sending('%s: gives the token to the mail service only', async (_name, route) => {
      await d.use(mode)
      const admin = mode === 'old' ? await d.oldAdministrator() : await d.administrator()
      const created = await ask(admin, await route.prepare())
      expect(created).toMatchObject({ status: 200, body: { status: 'pending' } })
      const id = created.body.id as string
      const [{ team_id: teamId, token } = {}] = await d.rowsOf('invitations', 'id = $1', [id])
      expect(mail.sent).toEqual([{ email: created.body.email, token }])

      const others = {
        overview: await d.send(admin, 'get', '/pending-invitations'),
        list: await d.send(admin, 'get', `/teams/${teamId as string}/invitations`),
        resend: await d.send(admin, 'post', `/teams/${teamId as string}/invitations/${id}/resend`),
      }
      expect(mail.sent).toHaveLength(2)
      for (const { status, body } of [created, ...Object.values(others)]) {
        expect(status).toBe(200)
        const answer = JSON.stringify(body)
        expect(answer).toContain(id)
        expect(answer).not.toContain(token)
        expect(answer).not.toMatch(/"token"/)
      }
    })
  })

  // ── Whose address it is ─────────────────────────────────────────────────────

  describe('the address of a member', () => {
    const invite = async (email: string) => {
      const admin = await d.administrator()
      return [
        await ask(admin, { method: 'post', path: '/invitations', body: { name: 'N', email } }),
        await ask(admin, {
          method: 'post',
          path: `/teams/${await team()}/invitations`,
          body: { name: 'N', email, role: 'member' },
        }),
      ]
    }
    const exists = (memberId: string) => ({
      status: 409,
      body: expect.objectContaining({ error: 'member_email_exists', memberId }),
    })

    it('is found as it is stored, with capitals and outer spaces', async () => {
      const typed = address()
      const id = await d.member(`  ${typed.toUpperCase()} `)
      expect(await invite(typed)).toEqual([exists(id), exists(id)])
      expect(mail.sent).toEqual([])
      expect(await d.rowsOf('invitations', 'email = $1', [typed])).toEqual([])
    })

    it('of a removed member is refused as such, and does not lead to them', async () => {
      const email = address()
      const id = await d.member(email)
      expect(await invite(email)).toEqual([exists(id), exists(id)])
      const removal = await d.retire(await d.administrator(), id)
      expect(removal.status).toBe(200)

      const message = expect.stringContaining('removed member') as string
      const retired = { status: 409, body: { error: 'member_email_retired', message, email } }
      expect(await invite(email)).toEqual([retired, retired])
      expect(mail.sent).toEqual([])
      expect(await d.rowsOf('invitations', 'email = $1', [email])).toEqual([])
    })

    it('is not the one of a mailbox that only looks the same', async () => {
      const local = `kim-${randomUUID().slice(0, 8)}@example.test`
      // The Kelvin sign, which becomes a k in lower case.
      await d.member(local.replace('k', '\u212A'))
      expect((await invite(local)).map(({ status }) => status)).toEqual([200, 200])
      expect(mail.sent.map(({ email }) => email)).toEqual([local, local])
    })

    it('is compared as before with old accounts', async () => {
      await d.use('old')
      const admin = await d.oldAdministrator()
      const [typed, spaced] = [address(), address()]
      const id = await d.member(typed.toUpperCase())
      await d.member(` ${spaced}`)
      const invited = (email: string) =>
        ask(admin, { method: 'post', path: '/invitations', body: { name: 'N', email } })
      expect(await invited(typed)).toEqual(exists(id))
      expect((await invited(spaced)).status).toBe(200)
    })
  })
})
