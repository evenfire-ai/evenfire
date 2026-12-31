import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { initDb } from '../src/db.js'
import { createExternalInvitationsRouter } from '../src/routes/external/invitations.js'
import { createExternalTeamsRouter } from '../src/routes/external/teams.js'
import type { EffectiveUserAccessPolicy } from '../src/services/access/userAccessPolicy.js'
import { issueExternalUserSession } from '../src/services/auth/externalSessionIssuance.js'
import {
  acceptInvitationForEmail,
  createInvitationForTeams,
  createPasswordSetupInvitationForUser,
  findMemberRole,
  setInvitationPasswordForUser,
  softDeleteMember,
  updateMemberRole,
} from '../src/services/directory/index.js'
import { passwordLoginData } from '../src/services/directory/login.js'
import type { TeamRole } from '../src/services/directory/types.js'
import { retireDesktopUser } from '../src/services/directory/users.js'
import { fakeChannelGateway } from './helpers/fakeChannelGateway.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.js'

const holder = vi.hoisted(() => ({ pool: null as unknown as Pool }))
const rateLimit = vi.hoisted(() => ({ checkAndIncrement: vi.fn() }))
const accessPolicy = vi.hoisted(() => ({ resolveEffectiveUserAccessPolicy: vi.fn() }))
const invitationFlow = vi.hoisted(() => ({
  registerAndSendInvitation: vi.fn(),
  validateInvitationFlowToken: vi.fn(),
  storeDesktopAuthorizationToken: vi.fn(),
}))

vi.mock('../src/services/rateLimiterService.js', () => rateLimit)
vi.mock('../src/services/access/userAccessRuntimePolicy.js', () => accessPolicy)
vi.mock('../src/services/invitationFlowRegistrationService.js', () => invitationFlow)
vi.mock('../src/db.js', async importOriginal => {
  const real = await importOriginal<typeof import('../src/db.js')>()
  const proxy = {
    query: (...args: unknown[]) => (holder.pool.query as Function)(...args),
    connect: () => holder.pool.connect(),
  }
  return {
    ...real,
    pool: proxy,
    rateLimitPool: proxy,
    withTransaction: (
      work: Parameters<typeof real.withTransaction>[0],
      _txPool?: Parameters<typeof real.withTransaction>[1],
      options?: Parameters<typeof real.withTransaction>[2]
    ) => real.withTransaction(work, holder.pool, options),
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

const policy = {
  policyVersion: '1',
  policyRevision: 'team-role-authority-test',
  acceptV1: true,
  issueV1: true,
  acceptV2: true,
  issueV2: true,
  renewV2: true,
  switchCompatibility: false,
  minimumClientVersion: null,
  enforceMinimumClient: false,
} as EffectiveUserAccessPolicy

type Person = { id: string; email: string }

describeRealPostgres('team role authority on real PostgreSQL', () => {
  const database = `team_role_authority_${randomBytes(6).toString('hex')}`
  let adminPool: Pool

  async function seedUser(label: string): Promise<Person> {
    const email = `${label}-${randomUUID()}@example.test`
    const result = await holder.pool.query<{ id: string }>(
      'INSERT INTO users(email, name) VALUES ($1, $2) RETURNING id::text AS id',
      [email, label]
    )
    return { id: result.rows[0]!.id, email }
  }

  async function seedTeam(name: string): Promise<string> {
    const result = await holder.pool.query<{ id: string }>(
      'INSERT INTO teams(name) VALUES ($1) RETURNING id::text AS id',
      [name]
    )
    return result.rows[0]!.id
  }

  async function seedMembership(
    teamId: string,
    userId: string,
    role: TeamRole,
    status: 'active' | 'deleted' = 'active'
  ): Promise<void> {
    await holder.pool.query(
      'INSERT INTO team_members(team_id, user_id, role, status) VALUES ($1, $2, $3, $4)',
      [teamId, userId, role, status]
    )
  }

  async function membership(teamId: string, userId: string) {
    const result = await holder.pool.query<{ role: string; status: string }>(
      'SELECT role, status FROM team_members WHERE team_id = $1 AND user_id = $2',
      [teamId, userId]
    )
    return result.rows[0]
  }

  /** A v1 session whose token names `role`, whatever role the person holds now. */
  async function sessionToken(person: Person, teamId: string, role: TeamRole): Promise<string> {
    const issued = await issueExternalUserSession(
      {
        contract: 'v1',
        userId: person.id,
        email: person.email,
        teamId,
        role,
        authenticationMethods: ['password'],
      },
      { policy }
    )
    return issued.token
  }

  function app(): express.Express {
    const server = express()
    server.use(express.json())
    server.use(createExternalTeamsRouter(fakeChannelGateway({ channels: [] }) as never))
    server.use(createExternalInvitationsRouter(fakeChannelGateway({ channels: [] })))
    return server
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    const connection = new URL(adminUrl!)
    connection.pathname = `/${database}`
    holder.pool = new Pool({ connectionString: connection.toString() })
    await initDb(holder.pool)
  }, 60_000)

  beforeEach(() => {
    invitationFlow.registerAndSendInvitation.mockReset().mockResolvedValue(undefined)
    invitationFlow.validateInvitationFlowToken.mockReset()
    accessPolicy.resolveEffectiveUserAccessPolicy.mockReset().mockResolvedValue(policy)
    rateLimit.checkAndIncrement.mockReset().mockResolvedValue({
      allowed: true,
      count: 1,
      remaining: 9,
      resetMs: Date.now() + 60_000,
      windowStartMs: Date.now(),
    })
  })

  afterAll(async () => {
    try {
      await endPoolAndWaitForClients(holder.pool)
      await adminPool?.query(`DROP DATABASE IF EXISTS "${database}"`)
    } finally {
      await adminPool?.end()
    }
  })

  describe('member role lookup', () => {
    it("returns the role of the team membership, not the account's global role", async () => {
      const teamId = await seedTeam('Core')
      const person = await seedUser('lookup-active')
      await seedMembership(teamId, person.id, 'inviter')
      await holder.pool.query(`UPDATE users SET role = 'admin' WHERE id = $1`, [person.id])

      expect(await findMemberRole(teamId, person.id)).toEqual({ role: 'inviter' })
    })

    it('returns null for a removed membership', async () => {
      const teamId = await seedTeam('Core')
      const person = await seedUser('lookup-removed')
      await seedMembership(teamId, person.id, 'admin', 'deleted')

      expect(await findMemberRole(teamId, person.id)).toBeNull()
    })

    it('returns null for a retired user whose membership row is still active', async () => {
      const teamId = await seedTeam('Core')
      const person = await seedUser('lookup-retired')
      const actor = await seedUser('lookup-retirement-actor')
      await seedMembership(teamId, person.id, 'admin')
      const retirement = await retireDesktopUser(
        { kind: 'platform_user', desktopUserId: actor.id },
        person.id,
        'member role lookup test',
        `member-role-lookup-${randomUUID()}`,
        null,
        { retainWithoutLinkHistory: true }
      )
      expect(retirement.outcome).toBe('retired')
      // The retirement ends the membership. An earlier release left the row active.
      await holder.pool.query(
        `UPDATE team_members SET status = 'active' WHERE team_id = $1 AND user_id = $2`,
        [teamId, person.id]
      )
      expect(await membership(teamId, person.id)).toEqual({ role: 'admin', status: 'active' })

      expect(await findMemberRole(teamId, person.id)).toBeNull()
    })

    it('returns null for a person of another team', async () => {
      const teamId = await seedTeam('Core')
      const otherTeamId = await seedTeam('Ops')
      const person = await seedUser('lookup-other-team')
      await seedMembership(otherTeamId, person.id, 'admin')

      expect(await findMemberRole(teamId, person.id)).toBeNull()
      expect(await findMemberRole(otherTeamId, person.id)).toEqual({ role: 'admin' })
    })
  })

  describe('member role change with the lookup before it', () => {
    async function teamWithAdmin() {
      const teamId = await seedTeam('Core')
      const admin = await seedUser('role-change-admin')
      await seedMembership(teamId, admin.id, 'admin')
      return { teamId, admin, token: await sessionToken(admin, teamId, 'admin') }
    }

    // external-rest-api reads the role first and sends the PATCH only after a 200.
    it('answers the current role, changes it, and answers the new one', async () => {
      const { teamId, token } = await teamWithAdmin()
      const target = await seedUser('role-change-target')
      await seedMembership(teamId, target.id, 'member')
      const path = `/external/teams/${teamId}/members/${target.id}/role`

      const before = await request(app()).get(path).set('x-user-session-token', token)
      expect(before.status).toBe(200)
      expect(before.body).toEqual({ role: 'member' })

      const changed = await request(app())
        .patch(path)
        .set('x-user-session-token', token)
        .send({ role: 'inviter' })
      expect(changed.status).toBe(200)
      expect(changed.body).toMatchObject({ user_id: target.id, role: 'inviter', status: 'active' })
      expect(await membership(teamId, target.id)).toEqual({ role: 'inviter', status: 'active' })

      const after = await request(app()).get(path).set('x-user-session-token', token)
      expect(after.status).toBe(200)
      expect(after.body).toEqual({ role: 'inviter' })
    })

    it('answers not_found for a removed member and leaves the membership removed', async () => {
      const { teamId, token } = await teamWithAdmin()
      const target = await seedUser('role-change-removed')
      await seedMembership(teamId, target.id, 'member', 'deleted')
      const path = `/external/teams/${teamId}/members/${target.id}/role`

      const lookup = await request(app()).get(path).set('x-user-session-token', token)
      expect(lookup.status).toBe(404)
      expect(lookup.body).toEqual({ error: 'not_found' })

      const change = await request(app())
        .patch(path)
        .set('x-user-session-token', token)
        .send({ role: 'admin' })
      expect(change.status).toBe(404)
      expect(await membership(teamId, target.id)).toEqual({ role: 'member', status: 'deleted' })
    })
  })

  describe('password setup reissue', () => {
    const MEMBER_PASSWORD = 'reissued-invitation-password-fixture'
    const OPERATOR = randomUUID()

    async function accept(email: string, token: string): Promise<string> {
      const accepted = await acceptInvitationForEmail([], email, token)
      if (!('data' in accepted) || !accepted.data) {
        throw new Error(`invitation acceptance failed: ${JSON.stringify(accepted)}`)
      }
      expect(accepted.data).not.toHaveProperty('replay')
      return accepted.data.userId
    }

    /** A person without a password who accepted an invitation to one team. */
    async function invitedMember(teamId: string, role: TeamRole): Promise<Person> {
      const email = `reissue-${randomUUID()}@example.test`
      const invitation = await createInvitationForTeams({
        inviteeName: 'Invited Member',
        email,
        teamAssignments: [{ teamId, role }],
      })
      const id = await accept(email, invitation.token)
      expect(await membership(teamId, id)).toEqual({ role, status: 'active' })
      return { id, email }
    }

    /** An invitation from before invitation_teams existed names its team only in its own row. */
    async function dropInvitationTeams(email: string): Promise<void> {
      const dropped = await holder.pool.query(
        `DELETE FROM invitation_teams
          WHERE invitation_id IN (SELECT id FROM invitations WHERE email = $1)`,
        [email]
      )
      expect(dropped.rowCount).toBe(1)
    }

    async function reissue(person: Person) {
      invitationFlow.registerAndSendInvitation.mockClear()
      const result = await createPasswordSetupInvitationForUser(person.id)
      if ('error' in result) throw new Error(`password setup reissue failed: ${result.error}`)
      expect(result).toMatchObject({ sent: true, email: person.email })
      const stored = await holder.pool.query<{ token: string }>(
        'SELECT token FROM invitations WHERE id = $1',
        [result.id]
      )
      return { ...result, token: stored.rows[0]!.token }
    }

    async function membershipRows(userId: string) {
      const result = await holder.pool.query(
        'SELECT * FROM team_members WHERE user_id = $1 ORDER BY team_id',
        [userId]
      )
      return result.rows
    }

    async function setPassword(person: Person, invitationId: string): Promise<void> {
      const result = await setInvitationPasswordForUser(
        person.id,
        person.email,
        invitationId,
        MEMBER_PASSWORD
      )
      expect(result).toMatchObject({ data: { passwordUpdated: true } })
    }

    /** One password login; the global pace permit is cleared first, as the password suites do. */
    async function logIn(person: Person) {
      await holder.pool.query('DELETE FROM password_verification_pace')
      const login = await passwordLoginData({ email: person.email, password: MEMBER_PASSWORD })
      if (!login) throw new Error('password login was refused')
      expect(login.user.id).toBe(person.id)
      return login.membership
    }

    it('names no team and no earlier role, in the row, the answer and the email', async () => {
      const teamId = await seedTeam('Core')
      const person = await invitedMember(teamId, 'admin')

      const reissued = await reissue(person)

      expect(reissued.teamId).toBeNull()
      const stored = await holder.pool.query(
        'SELECT team_id, role, invitee_name, status, purpose FROM invitations WHERE id = $1',
        [reissued.id]
      )
      expect(stored.rows).toEqual([
        {
          team_id: null,
          role: 'member',
          invitee_name: 'Invited Member',
          status: 'pending',
          purpose: 'member_invitation',
        },
      ])
      const teams = await holder.pool.query(
        'SELECT team_id FROM invitation_teams WHERE invitation_id = $1',
        [reissued.id]
      )
      expect(teams.rows).toEqual([])
      expect(invitationFlow.registerAndSendInvitation).toHaveBeenCalledExactlyOnceWith(
        person.email,
        reissued.token,
        null,
        expect.any(String),
        expect.any(String),
        { purpose: 'member_invitation', teamNames: [] }
      )
    })

    describe.each([
      ['an invitation with its teams listed', async () => {}],
      ['an older invitation that names its team only in its own row', dropInvitationTeams],
    ] as const)('after %s', (_name, prepareOriginal) => {
      it('keeps a demoted admin a member', async () => {
        const teamId = await seedTeam('Core')
        const person = await invitedMember(teamId, 'admin')
        await prepareOriginal(person.email)
        await updateMemberRole(teamId, person.id, 'member', OPERATOR)

        const reissued = await reissue(person)
        expect(await accept(person.email, reissued.token)).toBe(person.id)
        expect(await membership(teamId, person.id)).toEqual({ role: 'member', status: 'active' })

        await setPassword(person, reissued.id)
        expect(await logIn(person)).toMatchObject({ team_id: teamId, role: 'member' })
        expect(await membership(teamId, person.id)).toEqual({ role: 'member', status: 'active' })
      })

      it('keeps a removed membership removed, also after the next password login', async () => {
        const teamId = await seedTeam('Core')
        const person = await invitedMember(teamId, 'admin')
        await prepareOriginal(person.email)
        await softDeleteMember(teamId, person.id, OPERATOR)

        const reissued = await reissue(person)
        expect(await accept(person.email, reissued.token)).toBe(person.id)
        expect(await membership(teamId, person.id)).toEqual({ role: 'admin', status: 'deleted' })

        await setPassword(person, reissued.id)
        expect(await logIn(person)).toMatchObject({ team_id: null, role: 'member' })
        expect(await membership(teamId, person.id)).toEqual({ role: 'admin', status: 'deleted' })
      })
    })

    it('leaves every active membership row untouched', async () => {
      const teamId = await seedTeam('Core')
      const otherTeamId = await seedTeam('Ops')
      const person = await invitedMember(teamId, 'inviter')
      await seedMembership(otherTeamId, person.id, 'admin')
      const before = await membershipRows(person.id)
      expect(before).toHaveLength(2)

      const reissued = await reissue(person)
      await accept(person.email, reissued.token)

      expect(await membershipRows(person.id)).toEqual(before)
    })

    it('sets the password through the routes and signs the person in to their team', async () => {
      const teamId = await seedTeam('Core')
      const person = await invitedMember(teamId, 'admin')
      await updateMemberRole(teamId, person.id, 'inviter', OPERATOR)
      const reissued = await reissue(person)
      invitationFlow.validateInvitationFlowToken.mockResolvedValue({
        email: person.email,
        invitationUuid: reissued.token,
      })

      const accepted = await request(app())
        .post('/external/invitations/accept')
        .send({ email: person.email, token: 'flow-test-token' })
      expect(accepted.status).toBe(200)
      expect(accepted.body).toMatchObject({
        accepted: true,
        id: reissued.id,
        userId: person.id,
        teamId: null,
        teamName: null,
        teams: [],
        role: 'member',
        passwordPending: true,
      })

      const updated = await request(app())
        .post('/external/invitations/password')
        .set('x-user-session-token', accepted.body.token)
        .send({
          userId: person.id,
          email: person.email,
          invitationId: reissued.id,
          password: MEMBER_PASSWORD,
        })
      expect(updated.status).toBe(200)
      expect(updated.body).toMatchObject({ passwordUpdated: true })

      expect(await logIn(person)).toEqual({ team_id: teamId, role: 'inviter', team_name: 'Core' })
    })

    it('can be sent again after the first one was accepted without setting a password', async () => {
      const teamId = await seedTeam('Core')
      const removedTeamId = await seedTeam('Ops')
      const person = await invitedMember(teamId, 'admin')
      await seedMembership(removedTeamId, person.id, 'admin', 'deleted')
      await updateMemberRole(teamId, person.id, 'member', OPERATOR)
      const before = await membershipRows(person.id)

      const first = await reissue(person)
      await accept(person.email, first.token)
      const second = await reissue(person)
      expect(second.id).not.toBe(first.id)
      expect(second.teamId).toBeNull()
      await accept(person.email, second.token)
      expect(await membershipRows(person.id)).toEqual(before)

      await setPassword(person, second.id)
      expect(await logIn(person)).toMatchObject({ team_id: teamId, role: 'member' })
    })

    it('leaves a missing membership to the repair at login, which reads the original invitation', async () => {
      const teamId = await seedTeam('Core')
      const person = await invitedMember(teamId, 'inviter')
      await holder.pool.query('DELETE FROM team_members WHERE user_id = $1', [person.id])

      const reissued = await reissue(person)
      await accept(person.email, reissued.token)
      expect(await membershipRows(person.id)).toEqual([])

      await setPassword(person, reissued.id)
      expect(await logIn(person)).toMatchObject({ team_id: teamId, role: 'inviter' })
      expect(await membership(teamId, person.id)).toEqual({ role: 'inviter', status: 'active' })
    })
  })

  // external-rest-api reads this route before it renames a team (renameTeam in teamService.ts).
  describe('current membership read', () => {
    it.each(['admin', 'inviter', 'member'] as const)(
      'answers the current %s role, whatever role the token names',
      async role => {
        const teamId = await seedTeam('Core')
        const caller = await seedUser('current-membership')
        await seedMembership(teamId, caller.id, role)

        for (const tokenRole of ['admin', 'inviter', 'member'] as const) {
          const response = await request(app())
            .get(`/external/teams/${teamId}/users/${caller.id}/current`)
            .set('x-user-session-token', await sessionToken(caller, teamId, tokenRole))
          expect(response.status).toBe(200)
          expect(response.body).toEqual({ id: teamId, name: 'Core', role })
        }
      }
    )

    it('refuses a removed admin', async () => {
      const teamId = await seedTeam('Core')
      const removed = await seedUser('current-membership-removed')
      await seedMembership(teamId, removed.id, 'admin', 'deleted')

      const response = await request(app())
        .get(`/external/teams/${teamId}/users/${removed.id}/current`)
        .set('x-user-session-token', await sessionToken(removed, teamId, 'admin'))
      expect(response.status).toBe(403)
    })
  })

  // external-rest-api leaves the role decision of these four routes to control-api.
  describe('team write routes decide by the current role', () => {
    type Fixture = { teamId: string; targetId: string; inviteeEmail: string }
    type WriteRoute = Readonly<{
      name: string
      allowed: readonly TeamRole[]
      send: (server: express.Express, fixture: Fixture) => request.Test
      assertChanged: (fixture: Fixture) => Promise<void>
    }>

    const routes: readonly WriteRoute[] = [
      {
        name: 'renaming the team',
        allowed: ['admin'],
        send: (server, { teamId }) =>
          request(server).put(`/external/teams/${teamId}/name`).send({ name: 'Renamed' }),
        assertChanged: async ({ teamId }) => {
          const team = await holder.pool.query('SELECT name FROM teams WHERE id = $1', [teamId])
          expect(team.rows).toEqual([{ name: 'Renamed' }])
        },
      },
      {
        name: 'changing a member role',
        allowed: ['admin'],
        send: (server, { teamId, targetId }) =>
          request(server)
            .patch(`/external/teams/${teamId}/members/${targetId}/role`)
            .send({ role: 'inviter' }),
        assertChanged: async ({ teamId, targetId }) => {
          expect(await membership(teamId, targetId)).toEqual({ role: 'inviter', status: 'active' })
        },
      },
      {
        name: 'inviting a member',
        allowed: ['admin', 'inviter'],
        send: (server, { teamId, inviteeEmail }) =>
          request(server)
            .post(`/external/teams/${teamId}/invitations`)
            .send({ email: inviteeEmail, role: 'member' }),
        assertChanged: async ({ teamId, inviteeEmail }) => {
          const invitations = await holder.pool.query(
            'SELECT team_id::text AS team_id, role, status FROM invitations WHERE email = $1',
            [inviteeEmail]
          )
          expect(invitations.rows).toEqual([{ team_id: teamId, role: 'member', status: 'pending' }])
        },
      },
      {
        name: 'removing a member',
        allowed: ['admin'],
        send: (server, { teamId, targetId }) =>
          request(server).delete(`/external/teams/${teamId}/members/${targetId}`),
        assertChanged: async ({ teamId, targetId }) => {
          expect(await membership(teamId, targetId)).toEqual({ role: 'member', status: 'deleted' })
        },
      },
    ]

    async function teamWithTarget(): Promise<Fixture> {
      const teamId = await seedTeam('Core')
      const target = await seedUser('team-write-target')
      await seedMembership(teamId, target.id, 'member')
      return {
        teamId,
        targetId: target.id,
        inviteeEmail: `team-write-invitee-${randomUUID()}@example.test`,
      }
    }

    /** Everything one of the four routes could write for this team. */
    async function teamState({ teamId, targetId, inviteeEmail }: Fixture) {
      const team = await holder.pool.query('SELECT name FROM teams WHERE id = $1', [teamId])
      const invitations = await holder.pool.query('SELECT id FROM invitations WHERE email = $1', [
        inviteeEmail,
      ])
      return {
        teams: team.rows,
        target: await membership(teamId, targetId),
        invitations: invitations.rows,
      }
    }

    async function expectRefused(
      route: WriteRoute,
      fixture: Fixture,
      token: string
    ): Promise<void> {
      const before = await teamState(fixture)
      const response = await route.send(app(), fixture).set('x-user-session-token', token)
      expect(response.status).toBe(403)
      expect(response.body).toEqual({ error: 'Forbidden' })
      expect(await teamState(fixture)).toEqual(before)
      expect(invitationFlow.registerAndSendInvitation).not.toHaveBeenCalled()
    }

    describe.each(routes)('$name', route => {
      it.each(['admin', 'inviter', 'member'] as const)(
        'follows a current %s role, whatever role the token names',
        async role => {
          for (const tokenRole of ['admin', 'inviter', 'member'] as const) {
            const fixture = await teamWithTarget()
            const caller = await seedUser('team-write-caller')
            await seedMembership(fixture.teamId, caller.id, role)
            const token = await sessionToken(caller, fixture.teamId, tokenRole)
            invitationFlow.registerAndSendInvitation.mockClear()

            if (!route.allowed.includes(role)) {
              await expectRefused(route, fixture, token)
              continue
            }
            const response = await route.send(app(), fixture).set('x-user-session-token', token)
            expect(response.status).toBe(200)
            await route.assertChanged(fixture)
          }
        }
      )

      it('refuses an admin of another team and a removed admin of this one', async () => {
        const fixture = await teamWithTarget()
        const otherTeamId = await seedTeam('Ops')
        const outsider = await seedUser('team-write-outsider')
        await seedMembership(otherTeamId, outsider.id, 'admin')
        await expectRefused(route, fixture, await sessionToken(outsider, otherTeamId, 'admin'))

        const removed = await seedUser('team-write-removed')
        await seedMembership(fixture.teamId, removed.id, 'admin', 'deleted')
        await expectRefused(route, fixture, await sessionToken(removed, fixture.teamId, 'admin'))
      })
    })
  })
})
