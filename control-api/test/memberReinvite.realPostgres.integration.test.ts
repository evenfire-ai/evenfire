import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { Router } from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { initDb, pool } from '../src/db.js'
import { registerAdminTeamInvitationRoutes } from '../src/routes/admin/teamInvitations.js'
import {
  UserRestorationError,
  createInvitationForTeams,
  createManagedInvitationForUser,
  retireDesktopUser,
} from '../src/services/directory/index.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.js'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

const mailer = vi.hoisted(() => ({ registerAndSendInvitation: vi.fn() }))
vi.mock('../src/services/invitationFlowRegistrationService.js', () => mailer)

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function quoteIdent(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

type Member = { id: string; email: string }

describeRealPostgres('re-inviting a removed member on real PostgreSQL', () => {
  const database = `member_reinvite_${randomBytes(6).toString('hex')}`
  const controlAdminId = randomUUID()
  const connectionId = 'member-reinvite-connection'
  let adminPool: Pool
  let testPool: Pool
  let corePoolConnectSpy: ReturnType<typeof vi.spyOn>
  let corePoolQuerySpy: ReturnType<typeof vi.spyOn>

  async function seedUser(label: string, email?: string): Promise<Member> {
    const id = randomUUID()
    const address = email ?? `${label}-${id}@fixture.test`
    await testPool.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, $3)`, [
      id,
      address,
      label,
    ])
    return { id, email: address }
  }

  async function seedTeam(label: string): Promise<{ id: string; name: string }> {
    const id = randomUUID()
    const name = `${label}-${id}`
    await testPool.query(`INSERT INTO teams (id, name) VALUES ($1, $2)`, [id, name])
    return { id, name }
  }

  async function addMember(teamId: string, userId: string, role: 'admin' | 'member') {
    await testPool.query(
      `INSERT INTO team_members (team_id, user_id, role, status)
       VALUES ($1::uuid, $2::uuid, $3, 'active')`,
      [teamId, userId, role]
    )
  }

  /** An OIDC link is history, so removal retires the row instead of deleting it. */
  async function seedRemovedMember(label: string, email?: string): Promise<Member> {
    const member = await seedUser(label, email)
    await testPool.query(
      `INSERT INTO user_oidc_links (connection_id, issuer, subject, user_id)
       VALUES ($1, 'https://issuer.example.test', $2, $3::uuid)`,
      [connectionId, `subject-${member.id}`, member.id]
    )
    const result = await retireDesktopUser(
      { kind: 'control_admin', controlAdminId },
      member.id,
      'member reinvite fixture removal',
      `${label}-removal-${member.id}`,
      `${label}-removal-request`
    )
    expect(result).toMatchObject({ id: member.id, outcome: 'retired' })
    return member
  }

  async function userRow(userId: string) {
    const result = await testPool.query<{
      lifecycle_state: string
      lifecycle_version: string
      retirement_operation_id: string | null
      retired_at: Date | null
    }>(
      `SELECT lifecycle_state, lifecycle_version,
              retirement_operation_id::text AS retirement_operation_id, retired_at
         FROM users WHERE id = $1::uuid`,
      [userId]
    )
    return result.rows[0]!
  }

  async function invitationsFor(email: string) {
    const result = await testPool.query<{ id: string; status: string; purpose: string }>(
      `SELECT id::text AS id, status, purpose
         FROM invitations WHERE lower(email) = lower($1) ORDER BY created_at, id`,
      [email]
    )
    return result.rows
  }

  async function records(userId: string) {
    const result = await testPool.query(
      `SELECT via, status, invitation_id::text AS invitation_id,
              actor_control_admin_id::text AS actor_control_admin_id, reason,
              retired_lifecycle_version::text AS retired_lifecycle_version,
              retirement_operation_id::text AS retirement_operation_id,
              restored_lifecycle_version, completed_at, teams
         FROM user_restoration_operations
        WHERE target_user_id = $1::uuid
        ORDER BY created_at, id`,
      [userId]
    )
    return result.rows
  }

  function adminInvitationApp() {
    const app = express()
    app.use(express.json())
    app.use((req, _res, next) => {
      ;(req as unknown as { adminAuth: { sub: string } }).adminAuth = { sub: controlAdminId }
      next()
    })
    const router = Router()
    registerAdminTeamInvitationRoutes(router)
    app.use(router)
    return app
  }

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE ${quoteIdent(database)}`)
    testPool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
    await initDb({ connect: () => testPool.connect() })
    corePoolConnectSpy = vi
      .spyOn(pool, 'connect')
      .mockImplementation((() => testPool.connect()) as typeof pool.connect)
    corePoolQuerySpy = vi
      .spyOn(pool, 'query')
      .mockImplementation(((text: string, values?: unknown[]) =>
        testPool.query(text, values)) as unknown as typeof pool.query)
    await testPool.query(
      `INSERT INTO control_admin_users (id, username, password_hash, role, status)
       VALUES ($1, $2, 'member-reinvite-fixture-hash', 'admin', 'active')`,
      [controlAdminId, `member-reinvite-actor-${controlAdminId}`]
    )
    await testPool.query(
      `INSERT INTO oidc_connections (id, issuer, client_id)
       VALUES ($1, 'https://issuer.example.test', 'fixture-client')`,
      [connectionId]
    )
  }, 60_000)

  afterAll(async () => {
    try {
      corePoolQuerySpy?.mockRestore()
      corePoolConnectSpy?.mockRestore()
      await endPoolAndWaitForClients(testPool)
      if (!adminPool) return
      await waitForDatabaseConnectionsToClose(adminPool, database)
      await adminPool.query(`DROP DATABASE IF EXISTS ${quoteIdent(database)}`)
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(() => {
    mailer.registerAndSendInvitation.mockReset()
    mailer.registerAndSendInvitation.mockResolvedValue(undefined)
  })

  it.each([
    { label: 'no-team route', teamRoute: false },
    { label: 'team route', teamRoute: true },
  ])(
    'a confirmed re-invite stores a pending restore bound to the retired version ($label)',
    async ({ teamRoute }) => {
      const team = await seedTeam('reinvite-team')
      const member = await seedRemovedMember(teamRoute ? 'reinvite-team-route' : 'reinvite-no-team')
      const removed = await userRow(member.id)
      expect(removed.lifecycle_state).toBe('retired')
      const route = teamRoute ? `/admin/teams/${team.id}/invitations` : '/admin/invitations'
      const body = teamRoute
        ? { name: 'Removed Member', email: member.email.toUpperCase(), role: 'member' }
        : {
            name: 'Removed Member',
            email: member.email.toUpperCase(),
            role: 'member',
            teams: [{ teamId: team.id, role: 'member' }],
          }

      const refused = await request(adminInvitationApp()).post(route).send(body).expect(409)
      expect(refused.body).toMatchObject({
        error: 'member_email_retired',
        email: member.email,
        userId: member.id,
        removedAt: removed.retired_at!.toISOString(),
      })
      expect(refused.body).not.toHaveProperty('memberId')
      expect(await invitationsFor(member.email)).toEqual([])
      expect(await records(member.id)).toEqual([])

      const created = await request(adminInvitationApp())
        .post(route)
        .send({ ...body, restoreRemovedMember: { reason: '  Back from leave  ' } })
        .expect(200)

      const invitations = await invitationsFor(member.email)
      expect(invitations).toEqual([
        { id: created.body.id, status: 'pending', purpose: 'member_invitation' },
      ])
      expect(await records(member.id)).toEqual([
        {
          via: 'invitation',
          status: 'pending',
          invitation_id: created.body.id,
          actor_control_admin_id: controlAdminId,
          reason: 'Back from leave',
          retired_lifecycle_version: String(removed.lifecycle_version),
          retirement_operation_id: removed.retirement_operation_id,
          restored_lifecycle_version: null,
          completed_at: null,
          teams: [{ teamId: team.id, role: 'member' }],
        },
      ])
      // The invitation does not restore anyone by itself.
      expect(await userRow(member.id)).toMatchObject({
        lifecycle_state: 'retired',
        lifecycle_version: removed.lifecycle_version,
      })
      expect(mailer.registerAndSendInvitation).toHaveBeenCalledTimes(1)
    }
  )

  it('a refused restore record leaves no invitation', async () => {
    const active = await seedUser('reinvite-active')

    const refusal = await createInvitationForTeams({
      inviteeName: 'Active Member',
      email: active.email,
      purpose: 'member_invitation',
      teamAssignments: [],
      fallbackRole: 'member',
      restore: { controlAdminId, userId: active.id, reason: 'Back from leave' },
    }).catch((error: unknown) => error)

    expect(refusal).toBeInstanceOf(UserRestorationError)
    expect((refusal as UserRestorationError).code).toBe('not_removed')
    expect(await invitationsFor(active.email)).toEqual([])
    expect(await records(active.id)).toEqual([])
    expect(mailer.registerAndSendInvitation).not.toHaveBeenCalled()
  })

  it.each(['password_reset', 'admin_desktop_access'] as const)(
    'a restore option is refused before any write when the purpose is %s',
    async purpose => {
      const member = await seedRemovedMember(`reinvite-${purpose.replaceAll('_', '-')}`)
      const removed = await userRow(member.id)
      const invite = (invitationPurpose: typeof purpose | 'member_invitation') =>
        createInvitationForTeams({
          inviteeName: 'Removed Member',
          email: member.email,
          purpose: invitationPurpose,
          teamAssignments: [],
          fallbackRole: 'member',
          restore: { controlAdminId, userId: member.id, reason: 'Back from leave' },
        })

      const refusal = await invite(purpose).catch((error: unknown) => error)

      // A programming error, not a restore refusal a route maps to a status.
      expect(refusal).toBeInstanceOf(Error)
      expect(refusal).not.toBeInstanceOf(UserRestorationError)
      expect((refusal as Error).message).toBe(
        `A restore confirmation needs a member_invitation, not ${purpose}`
      )
      expect(await invitationsFor(member.email)).toEqual([])
      expect(await records(member.id)).toEqual([])
      expect(mailer.registerAndSendInvitation).not.toHaveBeenCalled()
      expect(await userRow(member.id)).toEqual(removed)

      // Positive control: the same confirmation on a member invitation writes both.
      const created = (await invite('member_invitation')) as { id: string }
      expect(await invitationsFor(member.email)).toEqual([
        { id: created.id, status: 'pending', purpose: 'member_invitation' },
      ])
      expect(await records(member.id)).toMatchObject([
        { via: 'invitation', status: 'pending', invitation_id: created.id },
      ])
    }
  )

  it('a team admin cannot invite a removed address', async () => {
    const team = await seedTeam('reinvite-managed')
    const manager = await seedUser('reinvite-manager')
    await addMember(team.id, manager.id, 'admin')
    const suffix = randomUUID()
    const member = await seedRemovedMember('reinvite-managed-removed', `Ana-${suffix}@Fixture.test`)

    const refused = await createManagedInvitationForUser(
      manager.id,
      `ana-${suffix}@fixture.test`,
      [{ teamId: team.id, role: 'member' }],
      'Ana'
    )

    expect(refused).toEqual({ error: 'member_email_retired' })
    expect(await invitationsFor(member.email)).toEqual([])
    expect(await records(member.id)).toEqual([])
    expect(mailer.registerAndSendInvitation).not.toHaveBeenCalled()

    // The same team admin still invites an address that is not removed.
    const fresh = `fresh-${suffix}@fixture.test`
    const invited = await createManagedInvitationForUser(
      manager.id,
      fresh,
      [{ teamId: team.id, role: 'member' }],
      'Fresh'
    )
    expect(invited).toMatchObject({ invitation: { email: fresh, status: 'pending' } })
    expect(await invitationsFor(fresh)).toHaveLength(1)
    expect(mailer.registerAndSendInvitation).toHaveBeenCalledTimes(1)
  })
})
