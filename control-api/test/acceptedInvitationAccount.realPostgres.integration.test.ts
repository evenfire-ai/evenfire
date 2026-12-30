import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import bcrypt from 'bcryptjs'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { initDb, pool } from '../src/db.js'
import { passwordLoginData } from '../src/services/directory/login.js'
import { setInvitationPasswordForUser } from '../src/services/directory/memberPassword.js'
import {
  acceptInvitationById,
  createPasswordSetupInvitationForUser,
  getInvitationByToken,
  listManagedMembersForUser,
} from '../src/services/directory/membership.js'
import { listUsers } from '../src/services/directory/users.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.js'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

// An accepted invitation belongs to the account that accepted it. A row that
// names no account belongs to the one that existed when it was accepted.

const sendInvitation = vi.hoisted(() => vi.fn())
vi.mock('../src/services/invitationFlowRegistrationService.js', () => ({
  registerAndSendInvitation: sendInvitation,
}))

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip
const PASSWORD = 'accepted-invitation-fixture'
const ACCEPTED_AT = '2026-06-01T12:00:00Z'
const EARLIER = '2026-05-01T12:00:00Z'
const LATER = '2026-07-01T12:00:00Z'

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

describeRealPostgres('the account of an accepted invitation on real PostgreSQL', () => {
  const database = `accepted_invitation_${randomBytes(6).toString('hex')}`
  let adminPool: Pool
  let testPool: Pool
  let passwordHash: string
  let connectSpy: ReturnType<typeof vi.spyOn>
  let querySpy: ReturnType<typeof vi.spyOn>
  let email: string
  let teamId: string

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    testPool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    await initDb({ connect: () => testPool.connect() })
    connectSpy = vi
      .spyOn(pool, 'connect')
      .mockImplementation((() => testPool.connect()) as typeof pool.connect)
    querySpy = vi
      .spyOn(pool, 'query')
      .mockImplementation(((text: string, values?: unknown[]) =>
        testPool.query(text, values)) as unknown as typeof pool.query)
    passwordHash = await bcrypt.hash(PASSWORD, 12)
  }, 60_000)

  afterAll(async () => {
    try {
      querySpy?.mockRestore()
      connectSpy?.mockRestore()
      if (testPool) await endPoolAndWaitForClients(testPool)
      if (!adminPool) return
      await waitForDatabaseConnectionsToClose(adminPool, database)
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    sendInvitation.mockReset().mockResolvedValue(undefined)
    email = `accepted-${randomUUID()}@fixture.test`
    teamId = await insert(`INSERT INTO teams (name) VALUES ('accepted') RETURNING id`)
  })

  async function insert(sql: string, values: unknown[] = []): Promise<string> {
    return (await testPool.query<{ id: string }>(sql, values)).rows[0]!.id
  }
  const account = (address: string, createdAt: string, hash: string | null = passwordHash) =>
    insert(
      `INSERT INTO users (email, created_at, password_hash) VALUES ($1, $2, $3) RETURNING id`,
      [address, createdAt, hash]
    )
  const invitation = (acceptedUserId: string | null, acceptedAt: string | null = ACCEPTED_AT) =>
    insert(
      `INSERT INTO invitations
         (team_id, email, role, status, purpose, accepted_user_id, accepted_at, expires_at)
       VALUES ($1, $2, 'admin', 'accepted', 'member_invitation', $3, $4, NOW() + INTERVAL '1 day')
       RETURNING id`,
      [teamId, email, acceptedUserId, acceptedAt]
    )
  const acceptedBy = async (invitationId: string) =>
    (
      await testPool.query(`SELECT status, accepted_user_id FROM invitations WHERE id = $1`, [
        invitationId,
      ])
    ).rows[0]
  const teamMembers = async () =>
    (
      await testPool.query(`SELECT user_id, role, status FROM team_members WHERE team_id = $1`, [
        teamId,
      ])
    ).rows
  const accounts = async () =>
    (await testPool.query(`SELECT id FROM users WHERE email = $1`, [email])).rows
  const signIn = async () => {
    // The next password check must not wait for the pace of an earlier one.
    await testPool.query('DELETE FROM password_verification_pace')
    return passwordLoginData({ email, password: PASSWORD })
  }

  /** What the page of the invitation link shows. */
  const preview = async (invitationId: string) => {
    const { rows } = await testPool.query<{ token: string }>(
      `SELECT token FROM invitations WHERE id = $1`,
      [invitationId]
    )
    return getInvitationByToken(rows[0]!.token)
  }

  /** Where password setup is offered for a member: the admin list and a team admin's two lists. */
  const passwordSetupOffers = async (userId: string) => {
    const manager = await account(`manager-${email}`, EARLIER)
    const managed = await insert(`INSERT INTO teams (name) VALUES ('managed') RETURNING id`)
    await testPool.query(
      `INSERT INTO team_members (team_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
      [managed, manager, userId]
    )
    const lists = [
      await listUsers(),
      await listManagedMembersForUser(manager),
      await listManagedMembersForUser(manager, userId),
    ]
    return lists.map(
      list => list.find(user => user.id === userId)?.passwordPendingFromAcceptedInvitation
    )
  }
  const openInvitations = async () =>
    (
      await testPool.query(
        `SELECT team_id, email, role, purpose, status FROM invitations
          WHERE status IN ('draft', 'pending') AND email = $1`,
        [email]
      )
    ).rows

  describe.each([
    ['that the invitation names', EARLIER, ACCEPTED_AT, true],
    ['that the invitation names, created after it', LATER, ACCEPTED_AT, true],
    ['older than the acceptance', EARLIER, ACCEPTED_AT, false],
    ['created with the acceptance', ACCEPTED_AT, ACCEPTED_AT, false],
    ['of an invitation without the time of its acceptance', LATER, null, false],
  ] as const)('an account %s', (_label, createdAt, acceptedAt, named) => {
    it('replays the link and keeps the invitation', async () => {
      const userId = await account(email, createdAt)
      const invitationId = await invitation(named ? userId : null, acceptedAt)

      expect(await acceptInvitationById([], email, invitationId)).toMatchObject({
        data: { accepted: true, replay: true, userId },
      })

      expect(await acceptedBy(invitationId)).toEqual({
        status: 'accepted',
        accepted_user_id: userId,
      })
      expect(await accounts()).toEqual([{ id: userId }])
    })

    it('signs in with the membership of the invitation', async () => {
      const userId = await account(email, createdAt)
      const invitationId = await invitation(named ? userId : null, acceptedAt)

      expect(await signIn()).toMatchObject({
        user: { id: userId },
        membership: { team_id: teamId, role: 'admin' },
      })

      expect(await teamMembers()).toEqual([{ user_id: userId, role: 'admin', status: 'active' }])
      expect(await acceptedBy(invitationId)).toMatchObject({ accepted_user_id: userId })
    })

    it('is shown at the link of the invitation', async () => {
      const userId = await account(email, createdAt)
      const invitationId = await invitation(named ? userId : null, acceptedAt)

      expect(await preview(invitationId)).toMatchObject({
        id: invitationId,
        status: 'accepted',
        userId,
        passwordPending: false,
        lifecycleState: 'active',
      })
    })

    it('is offered the password setup with the teams of the invitation', async () => {
      const userId = await account(email, createdAt, null)
      await invitation(named ? userId : null, acceptedAt)

      expect(await passwordSetupOffers(userId)).toEqual([true, true, true])
      expect(await createPasswordSetupInvitationForUser(userId)).toMatchObject({
        sent: true,
        email,
        teamId,
      })
      expect(await openInvitations()).toEqual([
        { team_id: teamId, email, role: 'admin', purpose: 'member_invitation', status: 'pending' },
      ])
      expect(sendInvitation).toHaveBeenCalledTimes(1)
    })
  })

  describe('an account created after the acceptance', () => {
    it('is refused at the link and does not get the invitation', async () => {
      const userId = await account(email, LATER)
      const invitationId = await invitation(null)

      expect(await acceptInvitationById([], email, invitationId)).toEqual({ error: 'not_pending' })

      expect(await acceptedBy(invitationId)).toEqual({ status: 'accepted', accepted_user_id: null })
      expect(await accounts()).toEqual([{ id: userId }])
    })

    it('is not shown at the link of the invitation', async () => {
      await account(email, LATER)
      const invitationId = await invitation(null)

      expect(await preview(invitationId)).toMatchObject({
        id: invitationId,
        status: 'accepted',
        userId: null,
        passwordPending: true,
        lifecycleState: null,
      })
    })

    it('is shown at the link of an invitation that is open', async () => {
      const userId = await account(email, LATER)
      const invitationId = await insert(
        `INSERT INTO invitations (team_id, email, role) VALUES ($1, $2, 'admin') RETURNING id`,
        [teamId, email]
      )

      expect(await preview(invitationId)).toMatchObject({ status: 'pending', userId })
    })

    it('signs in without the membership of the invitation', async () => {
      const userId = await account(email, LATER)
      const invitationId = await invitation(null)

      expect(await signIn()).toMatchObject({ user: { id: userId }, membership: { team_id: null } })

      expect(await teamMembers()).toEqual([])
      expect(await acceptedBy(invitationId)).toEqual({ status: 'accepted', accepted_user_id: null })
    })
  })

  it.each([
    ['created after the acceptance', LATER, () => invitation(null)],
    [
      'of an invitation that another account accepted',
      EARLIER,
      async () => invitation(await account(`other-${email}`, EARLIER)),
    ],
    [
      'of an invitation that was revoked',
      EARLIER,
      async (userId: string) => {
        const id = await invitation(userId)
        await testPool.query(`UPDATE invitations SET status = 'revoked' WHERE id = $1`, [id])
      },
    ],
  ])('offers no password setup to an account %s', async (_label, createdAt, invite) => {
    const userId = await account(email, createdAt, null)
    await invite(userId)

    expect(await passwordSetupOffers(userId)).toEqual([false, false, false])
    expect(await createPasswordSetupInvitationForUser(userId)).toEqual({
      error: 'no_accepted_invitation',
    })
    expect(await openInvitations()).toEqual([])
    expect(sendInvitation).not.toHaveBeenCalled()
  })

  it('does not give the membership of an invitation that another account accepted', async () => {
    const other = await account(`former-${email}`, EARLIER)
    const userId = await account(email, EARLIER)
    const invitationId = await invitation(other)

    expect(await acceptInvitationById([], email, invitationId)).toEqual({ error: 'forbidden' })
    expect(await signIn()).toMatchObject({ user: { id: userId }, membership: { team_id: null } })

    expect(await teamMembers()).toEqual([])
    expect(await acceptedBy(invitationId)).toMatchObject({ accepted_user_id: other })
  })

  it('creates no account at the link of an invitation whose account was deleted', async () => {
    const invitationId = await insert(
      `INSERT INTO invitations (team_id, email, role) VALUES ($1, $2, 'admin') RETURNING id`,
      [teamId, email]
    )
    const accepted = await acceptInvitationById([], email, invitationId)
    if ('error' in accepted) throw new Error(String(accepted.error))
    expect(await acceptInvitationById([], email, invitationId)).toMatchObject({
      data: { replay: true, userId: accepted.data.userId },
    })
    await testPool.query(`DELETE FROM users WHERE id = $1`, [accepted.data.userId])

    expect(await acceptInvitationById([], email, invitationId)).toEqual({ error: 'not_pending' })

    expect(await accounts()).toEqual([])
    expect(await acceptedBy(invitationId)).toEqual({ status: 'accepted', accepted_user_id: null })
  })

  it.each([
    ['older than the acceptance keeps', EARLIER, true],
    ['created after the acceptance does not get', LATER, false],
  ] as const)(
    'a first password of an account %s the invitation',
    async (_label, createdAt, keeps) => {
      const userId = await account(email, createdAt, null)
      const invitationId = await invitation(null)

      expect(
        await setInvitationPasswordForUser(userId, email, invitationId, PASSWORD)
      ).toMatchObject({ data: { passwordUpdated: true } })

      expect(await acceptedBy(invitationId)).toEqual({
        status: 'accepted',
        accepted_user_id: keeps ? userId : null,
      })
      expect(await signIn()).toMatchObject({
        user: { id: userId },
        membership: { team_id: keeps ? teamId : null },
      })
    }
  )
})
