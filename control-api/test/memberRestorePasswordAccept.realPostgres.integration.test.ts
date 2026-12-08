import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import bcrypt from 'bcryptjs'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { initDb } from '../src/db.js'
import { rootLogger } from '../src/observability/logger.js'
import { createExternalInvitationsRouter } from '../src/routes/external/invitations.js'
import type { EffectiveUserAccessPolicy } from '../src/services/access/userAccessPolicy.js'
import { authenticateExternalUserSession } from '../src/services/auth/externalSessionAuthentication.js'
import {
  createInvitationForTeams,
  createPasswordSetupInvitationForUser,
  googleLoginData,
  listManagedMembersForUser,
  listUsers,
  restoreRemovedMemberFromControlUi,
  retireDesktopUser,
  setInvitationPasswordForUser,
} from '../src/services/directory/index.js'
import { insertInvitationForTeams } from '../src/services/directory/invitationStore.js'
import { verifyExternalSessionToken } from '../src/utils/auth/externalSessionAuthToken.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.js'

// `openTransactions` counts the mocked withTransaction calls still running,
// so a log line can be checked to come after its transaction committed.
// `observeQuery`, when set, sees the text of each statement a mocked
// transaction ran, after it returned.
const holder = vi.hoisted(() => ({
  pool: null as unknown as Pool,
  openTransactions: 0,
  observeQuery: null as ((text: string) => void) | null,
}))
const flow = vi.hoisted(() => ({
  validateInvitationFlowToken: vi.fn(),
  storeDesktopAuthorizationToken: vi.fn(),
  registerAndSendInvitation: vi.fn(),
}))
const accessPolicy = vi.hoisted(() => ({ resolveEffectiveUserAccessPolicy: vi.fn() }))

vi.mock('../src/services/invitationFlowRegistrationService.js', () => flow)
vi.mock('../src/services/access/userAccessRuntimePolicy.js', () => accessPolicy)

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
    withTransaction: async (
      work: Parameters<typeof real.withTransaction>[0],
      _txPool?: Parameters<typeof real.withTransaction>[1],
      options?: Parameters<typeof real.withTransaction>[2]
    ) => {
      holder.openTransactions += 1
      const observe = holder.observeQuery
      const observed: typeof work =
        observe === null
          ? work
          : db => {
              const query = async (...args: unknown[]) => {
                const result = await (db.query as (...a: unknown[]) => Promise<unknown>).apply(
                  db,
                  args
                )
                if (typeof args[0] === 'string') observe(args[0])
                return result
              }
              return work(
                new Proxy(db, {
                  get: (target, key) => (key === 'query' ? query : Reflect.get(target, key)),
                })
              )
            }
      try {
        return await real.withTransaction(observed, holder.pool, options)
      } finally {
        holder.openTransactions -= 1
      }
    },
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

const policy: EffectiveUserAccessPolicy = Object.freeze({
  policyVersion: '1',
  policyRevision: 'member-restore-password-accept-fixture',
  acceptV1: true,
  issueV1: true,
  acceptV2: true,
  issueV2: true,
  renewV2: true,
  switchCompatibility: false,
  actionContextV2: false,
  rpcDelegationV2: false,
  minimumClientVersion: null,
  enforceMinimumClient: false,
})

type Member = { id: string; email: string }
type Removal = { lifecycleVersion: number }
type Invitation = { id: string; flowToken: string }

function app(): express.Express {
  const a = express()
  a.use(express.json())
  a.use(createExternalInvitationsRouter())
  a.use(
    (err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      const message = err instanceof Error ? err.message : 'unknown route failure'
      res.status(500).json({ error: 'Internal Server Error', message })
    }
  )
  return a
}

describeRealPostgres('password acceptance of a removed member on real PostgreSQL', () => {
  const database = `member_restore_password_${randomBytes(6).toString('hex')}`
  const controlAdminId = randomUUID()
  const flowTokens = new Map<string, { capability: string; email: string }>()
  let adminPool: Pool

  async function seedUser(label: string): Promise<Member> {
    const id = randomUUID()
    const email = `${label}-${id}@fixture.test`
    await holder.pool.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, $3)`, [
      id,
      email,
      label,
    ])
    return { id, email }
  }

  async function seedTeam(label: string): Promise<string> {
    const id = randomUUID()
    await holder.pool.query(`INSERT INTO teams (id, name) VALUES ($1, $2)`, [id, `${label}-${id}`])
    return id
  }

  async function addMember(teamId: string, userId: string, role: 'admin' | 'member') {
    await holder.pool.query(
      `INSERT INTO team_members (team_id, user_id, role, status)
       VALUES ($1::uuid, $2::uuid, $3, 'active')`,
      [teamId, userId, role]
    )
  }

  function flowTokenFor(capability: string, email: string): string {
    const flowToken = `flow-${randomUUID()}`
    flowTokens.set(flowToken, { capability, email })
    return flowToken
  }

  /** A plain member invitation with one team, written as an admin invite stores it. */
  async function insertInvitation(
    email: string,
    teamId: string,
    role: 'admin' | 'member',
    status: 'pending' | 'accepted',
    acceptedUserId: string | null = null
  ): Promise<Invitation> {
    const capability = `fixture-invitation-token-${randomUUID()}`
    const inserted = await holder.pool.query<{ id: string }>(
      `INSERT INTO invitations (email, role, token, status, purpose, expires_at,
                                accepted_at, accepted_user_id)
       VALUES ($1, $2, $3, $4, 'member_invitation', NOW() + INTERVAL '1 hour',
               CASE WHEN $4 = 'accepted' THEN NOW() - INTERVAL '1 day' END, $5::uuid)
       RETURNING id::text AS id`,
      [email, role, capability, status, acceptedUserId]
    )
    const id = inserted.rows[0]!.id
    await holder.pool.query(
      `INSERT INTO invitation_teams (invitation_id, team_id, role) VALUES ($1, $2, $3)`,
      [id, teamId, role]
    )
    return { id, flowToken: flowTokenFor(capability, email) }
  }

  /** No OIDC link, so the password setup resend and its flag are not refused for a link. */
  async function remove(member: Member, key: string): Promise<Removal> {
    const result = await retireDesktopUser(
      { kind: 'control_admin', controlAdminId },
      member.id,
      'member restore password fixture removal',
      key,
      `${key}-request`,
      { retainWithoutLinkHistory: true }
    )
    expect(result).toMatchObject({ id: member.id, outcome: 'retired', replayed: false })
    return { lifecycleVersion: Number(result.lifecycleVersion) }
  }

  /** The Control admin's confirmed re-invite (spec §5.5): an invitation and a pending record. */
  async function restoreInvitation(
    member: Member,
    teamId: string,
    role: 'admin' | 'member',
    confirmingAdminId: string = controlAdminId
  ): Promise<Invitation> {
    const created = (await createInvitationForTeams({
      inviteeName: 'Restored Member',
      email: member.email,
      purpose: 'member_invitation',
      teamAssignments: [{ teamId, role }],
      fallbackRole: 'member',
      restore: { controlAdminId: confirmingAdminId, userId: member.id, reason: 'Back from leave' },
    })) as { id: string }
    const token = await holder.pool.query<{ token: string; status: string }>(
      `SELECT token, status FROM invitations WHERE id = $1::uuid`,
      [created.id]
    )
    expect(token.rows[0]?.status).toBe('pending')
    return { id: created.id, flowToken: flowTokenFor(token.rows[0]!.token, member.email) }
  }

  /**
   * A pending restore record a Control admin confirmed for `invitationId`,
   * written by SQL: the directory service writes one only for a member
   * invitation. It binds to the member's current removal, as the service's
   * would, so it qualifies in every respect the invitation does not decide.
   */
  async function insertRestoreRecord(member: Member, invitationId: string): Promise<void> {
    const inserted = await holder.pool.query(
      `INSERT INTO user_restoration_operations (
         target_user_id, actor_control_admin_id, reason, via, invitation_id,
         retired_lifecycle_version, retirement_operation_id, teams, status
       )
       SELECT u.id, $2::uuid, 'Back from leave', 'invitation', $3::uuid,
              u.lifecycle_version, u.retirement_operation_id, '[]'::jsonb, 'pending'
         FROM users u
        WHERE u.id = $1::uuid AND u.lifecycle_state = 'retired'`,
      [member.id, controlAdminId, invitationId]
    )
    expect(inserted.rowCount).toBe(1)
  }

  async function accept(invitation: Invitation, email: string, contract: 'v1' | 'v2' = 'v2') {
    return request(app())
      .post('/external/invitations/accept')
      .send({ email, token: invitation.flowToken, sessionContract: contract })
  }

  async function userRow(userId: string) {
    const result = await holder.pool.query<{
      lifecycle_state: string
      lifecycle_version: string
      password_hash: string | null
      retired_at: Date | null
      retirement_operation_id: string | null
    }>(
      `SELECT lifecycle_state, lifecycle_version, password_hash, retired_at,
              retirement_operation_id::text AS retirement_operation_id
         FROM users WHERE id = $1::uuid`,
      [userId]
    )
    return result.rows[0]!
  }

  async function memberships(userId: string) {
    const result = await holder.pool.query<{ team_id: string; role: string; status: string }>(
      `SELECT team_id::text AS team_id, role, status
         FROM team_members WHERE user_id = $1::uuid ORDER BY team_id`,
      [userId]
    )
    return result.rows
  }

  async function records(userId: string) {
    const result = await holder.pool.query<{
      invitation_id: string | null
      status: string
      restored_lifecycle_version: string | null
      completed: boolean
    }>(
      `SELECT invitation_id::text AS invitation_id, status, restored_lifecycle_version,
              completed_at IS NOT NULL AS completed
         FROM user_restoration_operations
        WHERE target_user_id = $1::uuid
        ORDER BY created_at, id`,
      [userId]
    )
    return result.rows
  }

  async function invitationState(invitationId: string) {
    const result = await holder.pool.query<{ status: string; accepted_user_id: string | null }>(
      `SELECT status, accepted_user_id::text AS accepted_user_id
         FROM invitations WHERE id = $1::uuid`,
      [invitationId]
    )
    return result.rows[0]!
  }

  async function activeSessionCount(userId: string): Promise<number> {
    const result = await holder.pool.query<{ count: number }>(
      `SELECT count(*)::int AS count
         FROM external_user_sessions
        WHERE user_id = $1::uuid AND revoked_at IS NULL`,
      [userId]
    )
    return result.rows[0]!.count
  }

  async function usersCount(): Promise<number> {
    const result = await holder.pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM users`
    )
    return result.rows[0]!.count
  }

  async function passwordPendingFlag(member: Member): Promise<boolean> {
    const users = await listUsers(member.email)
    const user = users.find(item => item.id === member.id)
    if (!user) throw new Error(`user ${member.id} is not in the Users list`)
    return user.passwordPendingFromAcceptedInvitation
  }

  async function newestPendingInvitationTeams(email: string) {
    const result = await holder.pool.query<{ team_id: string; role: string }>(
      `SELECT it.team_id::text AS team_id, it.role
         FROM invitations i
         JOIN invitation_teams it ON it.invitation_id = i.id
        WHERE lower(i.email) = lower($1)
          AND i.status = 'pending'
          AND i.id = (
            SELECT newest.id FROM invitations newest
             WHERE lower(newest.email) = lower($1) AND newest.status = 'pending'
             ORDER BY newest.created_at DESC, newest.id DESC
             LIMIT 1
          )
        ORDER BY it.team_id`,
      [email]
    )
    return result.rows
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    const connection = new URL(adminUrl!)
    connection.pathname = `/${database}`
    holder.pool = new Pool({ connectionString: connection.toString() })
    await initDb(holder.pool)
    await holder.pool.query(
      `INSERT INTO control_admin_users (id, username, password_hash, role, status)
       VALUES ($1, $2, 'member-restore-password-fixture-hash', 'admin', 'active')`,
      [controlAdminId, `member-restore-password-actor-${controlAdminId}`]
    )
    accessPolicy.resolveEffectiveUserAccessPolicy.mockResolvedValue(policy)
    flow.validateInvitationFlowToken.mockImplementation(async (token: string) => {
      const fixture = flowTokens.get(token)
      if (!fixture) throw new Error(`invalid invitation flow token ${token}`)
      return { email: fixture.email, invitationUuid: fixture.capability }
    })
  }, 60_000)

  afterAll(async () => {
    try {
      await endPoolAndWaitForClients(holder.pool)
      if (adminPool) {
        await adminPool.query(
          `SELECT pg_terminate_backend(pid)
             FROM pg_stat_activity
            WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [database]
        )
        await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
      }
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(() => {
    flow.registerAndSendInvitation.mockReset()
    flow.registerAndSendInvitation.mockResolvedValue(undefined)
  })

  it.each(['v2', 'v1'] as const)(
    'accepting a confirmed restore invitation with a password restores the same row and issues a session (%s)',
    async contract => {
      const member = await seedUser(`restore-accept-${contract}`)
      await holder.pool.query(
        `UPDATE users SET password_hash = 'fixture-pre-removal-hash' WHERE id = $1::uuid`,
        [member.id]
      )
      const restoreTeam = await seedTeam('restore-accept-team')
      const previousTeam = await seedTeam('restore-accept-previous')
      await addMember(restoreTeam, member.id, 'member')
      await addMember(previousTeam, member.id, 'member')
      const removal = await remove(member, `restore-accept-${contract}-${member.id}`)
      const invitation = await restoreInvitation(member, restoreTeam, 'admin')
      const usersBefore = await usersCount()
      const restoredVersion = removal.lifecycleVersion + 1

      const response = await accept(invitation, member.email, contract)

      expect(response.status).toBe(200)
      expect(response.body).toMatchObject({
        accepted: true,
        id: invitation.id,
        userId: member.id,
        status: 'accepted',
        sessionContract: contract,
        // The response is built from the user row read after the restore.
        authGeneration: restoredVersion,
        lifecycleState: 'active',
        passwordPending: true,
      })
      expect(response.body).not.toHaveProperty('replay')
      const token = String(response.body.token)
      expect(token).not.toBe('')

      // The same row, active at a new generation, without the old password.
      expect(await userRow(member.id)).toEqual({
        lifecycle_state: 'active',
        lifecycle_version: String(restoredVersion),
        password_hash: null,
        retired_at: null,
        retirement_operation_id: null,
      })
      expect(await usersCount()).toBe(usersBefore)
      // The invitation's team is active over its deleted row; the other stays deleted.
      expect(await memberships(member.id)).toEqual(
        [
          { team_id: restoreTeam, role: 'admin', status: 'active' },
          { team_id: previousTeam, role: 'member', status: 'deleted' },
        ].sort((a, b) => a.team_id.localeCompare(b.team_id))
      )
      expect(await records(member.id)).toEqual([
        {
          invitation_id: invitation.id,
          status: 'completed',
          restored_lifecycle_version: String(restoredVersion),
          completed: true,
        },
      ])
      expect(await invitationState(invitation.id)).toEqual({
        status: 'accepted',
        accepted_user_id: member.id,
      })

      // The session authenticates at the restored generation.
      const authenticated = await authenticateExternalUserSession(token, {
        purpose: 'protected',
        policy,
      })
      expect(authenticated).toMatchObject({ status: 'authenticated', contract })
      if (authenticated.status !== 'authenticated') throw new Error('session did not authenticate')
      expect(authenticated.claims.userId).toBe(member.id)
      if (contract === 'v1') {
        expect(verifyExternalSessionToken(token)?.authGeneration).toBe(restoredVersion)
        expect(authenticated.authorityContext).toMatchObject({
          contract: 'v1',
          authGeneration: restoredVersion,
        })
      } else {
        expect(await activeSessionCount(member.id)).toBe(1)
      }

      // The restore cleared the old hash, so the first password can be set.
      const password = `synthetic-Restored-Password-${contract}-1!`
      await expect(
        setInvitationPasswordForUser(member.id, member.email, invitation.id, password, undefined, {
          rejectIfPasswordAlreadySet: true,
        })
      ).resolves.toMatchObject({ data: { passwordUpdated: true } })
      const stored = (await userRow(member.id)).password_hash
      expect(stored).toEqual(expect.any(String))
      await expect(bcrypt.compare(password, stored!)).resolves.toBe(true)
    }
  )

  it('logs member_restored once the restoring acceptance has committed, never the email', async () => {
    const member = await seedUser('restore-log')
    const team = await seedTeam('restore-log-team')
    await addMember(team, member.id, 'member')
    await remove(member, `restore-log-${member.id}`)
    const invitation = await restoreInvitation(member, team, 'member')
    const logged: Array<{ payload: Record<string, unknown>; openTransactions: number }> = []
    const info = vi.spyOn(rootLogger, 'info').mockImplementation(((
      payload: Record<string, unknown>
    ) => {
      logged.push({ payload, openTransactions: holder.openTransactions })
    }) as never)
    const restoreLogs = () => logged.filter(entry => entry.payload.event === 'member_restored')
    try {
      const restored = await accept(invitation, member.email)

      expect(restored.status).toBe(200)
      expect(restored.body).toMatchObject({ userId: member.id, lifecycleState: 'active' })
      expect(restored.body).not.toHaveProperty('restored')
      const record = await holder.pool.query<{ id: string }>(
        `SELECT id::text AS id FROM user_restoration_operations
          WHERE target_user_id = $1::uuid AND status = 'completed'`,
        [member.id]
      )
      expect(record.rows).toHaveLength(1)
      expect(restoreLogs()).toEqual([
        {
          payload: {
            event: 'member_restored',
            userId: member.id,
            via: 'invitation',
            operationId: record.rows[0]!.id,
          },
          // Written after the acceptance's transaction, not inside it.
          openTransactions: 0,
        },
      ])
      expect(JSON.stringify(restoreLogs())).not.toContain(member.email)

      // A replay of the same invitation restores nothing and logs nothing.
      const replay = await accept(invitation, member.email)
      expect(replay.status).toBe(200)
      expect(replay.body).toMatchObject({ userId: member.id, replay: true })
      // Nor does a plain acceptance by an active member.
      const other = await seedUser('restore-log-plain')
      const plain = await insertInvitation(other.email, team, 'member', 'pending')
      const plainAccepted = await accept(plain, other.email)
      expect(plainAccepted.status).toBe(200)
      expect(restoreLogs()).toHaveLength(1)
    } finally {
      info.mockRestore()
    }
  })

  it('an invitation without a restore record still refuses a removed member', async () => {
    const member = await seedUser('restore-no-record')
    const team = await seedTeam('restore-no-record-team')
    await addMember(team, member.id, 'member')
    const removal = await remove(member, `restore-no-record-${member.id}`)
    const plain = await insertInvitation(member.email, team, 'member', 'pending')

    const refused = await accept(plain, member.email)

    expect(refused.status).toBe(401)
    expect(refused.body).not.toHaveProperty('token')
    expect(await userRow(member.id)).toMatchObject({
      lifecycle_state: 'retired',
      lifecycle_version: String(removal.lifecycleVersion),
    })
    expect(await invitationState(plain.id)).toEqual({ status: 'pending', accepted_user_id: null })
    expect(await records(member.id)).toEqual([])
    expect(await memberships(member.id)).toEqual([
      { team_id: team, role: 'member', status: 'deleted' },
    ])
    expect(await activeSessionCount(member.id)).toBe(0)

    // Positive control: the same member is restored by a confirmed invitation.
    const confirmed = await restoreInvitation(member, team, 'member')
    const restored = await accept(confirmed, member.email)
    expect(restored.status).toBe(200)
    expect(restored.body).toMatchObject({ userId: member.id, lifecycleState: 'active' })
    expect(await userRow(member.id)).toMatchObject({ lifecycle_state: 'active' })
  })

  it('a restore confirmed by a Control admin who was disabled since no longer restores', async () => {
    const confirmingAdminId = randomUUID()
    await holder.pool.query(
      `INSERT INTO control_admin_users (id, username, password_hash, role, status)
       VALUES ($1, $2, 'member-restore-password-fixture-hash', 'admin', 'active')`,
      [confirmingAdminId, `member-restore-password-disabled-${confirmingAdminId}`]
    )
    const member = await seedUser('restore-disabled-admin')
    const team = await seedTeam('restore-disabled-admin-team')
    await addMember(team, member.id, 'member')
    const removal = await remove(member, `restore-disabled-admin-${member.id}`)
    const invitation = await restoreInvitation(member, team, 'member', confirmingAdminId)
    const setAdminStatus = (status: 'active' | 'disabled') =>
      holder.pool.query(`UPDATE control_admin_users SET status = $2 WHERE id = $1::uuid`, [
        confirmingAdminId,
        status,
      ])
    await setAdminStatus('disabled')

    const refused = await accept(invitation, member.email)

    expect(refused.status).toBe(401)
    expect(refused.body).not.toHaveProperty('token')
    expect(await userRow(member.id)).toMatchObject({
      lifecycle_state: 'retired',
      lifecycle_version: String(removal.lifecycleVersion),
    })
    expect(await records(member.id)).toEqual([
      {
        invitation_id: invitation.id,
        status: 'pending',
        restored_lifecycle_version: null,
        completed: false,
      },
    ])
    expect(await invitationState(invitation.id)).toEqual({
      status: 'pending',
      accepted_user_id: null,
    })
    expect(await memberships(member.id)).toEqual([
      { team_id: team, role: 'member', status: 'deleted' },
    ])
    expect(await activeSessionCount(member.id)).toBe(0)

    // Positive control: the same invitation restores once the admin is active.
    await setAdminStatus('active')
    const restored = await accept(invitation, member.email)
    expect(restored.status).toBe(200)
    expect(restored.body).toMatchObject({ userId: member.id, lifecycleState: 'active' })
    expect(await records(member.id)).toEqual([
      {
        invitation_id: invitation.id,
        status: 'completed',
        restored_lifecycle_version: String(removal.lifecycleVersion + 1),
        completed: true,
      },
    ])
  })

  it('a refusal decided after the restore rolls the restore back', async () => {
    const member = await seedUser('restore-refused-after')
    await holder.pool.query(
      `UPDATE users SET password_hash = 'fixture-pre-removal-hash' WHERE id = $1::uuid`,
      [member.id]
    )
    const team = await seedTeam('restore-refused-after-team')
    await addMember(team, member.id, 'member')
    const removal = await remove(member, `restore-refused-after-${member.id}`)
    const invitation = await restoreInvitation(member, team, 'member')
    // Close enough that the clock below can move past it without moving far.
    const shortened = await holder.pool.query<{ expires_at: Date }>(
      `UPDATE invitations SET expires_at = NOW() + INTERVAL '1 minute'
        WHERE id = $1::uuid RETURNING expires_at`,
      [invitation.id]
    )
    const expiresAt = shortened.rows[0]!.expires_at.getTime()

    // The candidate check and the restore's SQL (now()) see the invitation
    // unexpired. Once the restore has made the row active, the application
    // clock passes the expiry, so the re-check on the locked invitation
    // refuses `expired` after the restore wrote.
    const realNow = Date.now.bind(Date)
    let restoreWrites = 0
    const clock = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => (restoreWrites > 0 ? expiresAt + 1 : realNow()))
    holder.observeQuery = text => {
      if (/SET lifecycle_state = 'active',\s+retired_at = NULL/.test(text)) restoreWrites += 1
    }
    let refused: Awaited<ReturnType<typeof accept>>
    try {
      refused = await accept(invitation, member.email)
    } finally {
      holder.observeQuery = null
      clock.mockRestore()
    }

    // The restore ran inside the refused acceptance.
    expect(restoreWrites).toBe(1)
    expect(refused.status).toBe(410)
    expect(refused.body).toEqual({ error: 'expired' })
    // Nothing the restore wrote was committed with the refusal.
    expect(await userRow(member.id)).toEqual({
      lifecycle_state: 'retired',
      lifecycle_version: String(removal.lifecycleVersion),
      password_hash: 'fixture-pre-removal-hash',
      retired_at: expect.any(Date),
      retirement_operation_id: expect.any(String),
    })
    expect(await records(member.id)).toEqual([
      {
        invitation_id: invitation.id,
        status: 'pending',
        restored_lifecycle_version: null,
        completed: false,
      },
    ])
    expect(await invitationState(invitation.id)).toEqual({
      status: 'pending',
      accepted_user_id: null,
    })
    expect(await memberships(member.id)).toEqual([
      { team_id: team, role: 'member', status: 'deleted' },
    ])
    expect(await activeSessionCount(member.id)).toBe(0)

    // Positive control: on the real clock the same invitation restores.
    const restored = await accept(invitation, member.email)
    expect(restored.status).toBe(200)
    expect(restored.body).toMatchObject({
      userId: member.id,
      lifecycleState: 'active',
      authGeneration: removal.lifecycleVersion + 1,
    })
  })

  it('a password_reset invitation never restores a removed member, even with a confirmed restore record', async () => {
    const member = await seedUser('restore-password-reset')
    await holder.pool.query(
      `UPDATE users SET password_hash = 'fixture-pre-removal-hash' WHERE id = $1::uuid`,
      [member.id]
    )
    const team = await seedTeam('restore-password-reset-team')
    await addMember(team, member.id, 'member')
    const removal = await remove(member, `restore-password-reset-${member.id}`)
    // No route sends a removed member a password reset, and removal revokes
    // pending ones. The directory service refuses a restore record on any
    // purpose but a member invitation, so the worst case is written by SQL:
    // a reset sent after the removal, with a pending confirmed record.
    const created = (await createInvitationForTeams({
      inviteeName: 'Removed Member',
      email: member.email,
      purpose: 'password_reset',
      teamAssignments: [],
      fallbackRole: 'member',
    })) as { id: string }
    await insertRestoreRecord(member, created.id)
    const stored = await holder.pool.query<{ token: string; status: string; purpose: string }>(
      `SELECT token, status, purpose FROM invitations WHERE id = $1::uuid`,
      [created.id]
    )
    expect(stored.rows[0]).toMatchObject({ status: 'pending', purpose: 'password_reset' })
    const reset: Invitation = {
      id: created.id,
      flowToken: flowTokenFor(stored.rows[0]!.token, member.email),
    }
    const pendingRecord = {
      invitation_id: reset.id,
      status: 'pending',
      restored_lifecycle_version: null,
      completed: false,
    }
    expect(await records(member.id)).toEqual([pendingRecord])

    // The invitation acceptance refuses a password reset before any restore.
    const accepted = await accept(reset, member.email)
    expect(accepted.status).toBe(400)
    expect(accepted.body).toEqual({ error: 'not_pending' })
    // The password reset path refuses a removed member.
    const passwordSet = await request(app())
      .post('/external/invitations/password-token')
      .send({
        email: member.email,
        token: reset.flowToken,
        invitationId: reset.id,
        password: `fixture-Reset-Password-${member.id}`,
      })
    expect(passwordSet.status).toBe(401)
    expect(passwordSet.body).toEqual({ error: 'user_retired' })

    expect(await userRow(member.id)).toEqual({
      lifecycle_state: 'retired',
      lifecycle_version: String(removal.lifecycleVersion),
      password_hash: 'fixture-pre-removal-hash',
      retired_at: expect.any(Date),
      retirement_operation_id: expect.any(String),
    })
    expect(await records(member.id)).toEqual([pendingRecord])
    expect(await invitationState(reset.id)).toEqual({ status: 'pending', accepted_user_id: null })
    expect(await memberships(member.id)).toEqual([
      { team_id: team, role: 'member', status: 'deleted' },
    ])
    expect(await activeSessionCount(member.id)).toBe(0)

    // Positive control: a confirmed member invitation restores the same member.
    const confirmed = await restoreInvitation(member, team, 'member')
    const restored = await accept(confirmed, member.email)
    expect(restored.status).toBe(200)
    expect(restored.body).toMatchObject({
      userId: member.id,
      lifecycleState: 'active',
      authGeneration: removal.lifecycleVersion + 1,
    })
  })

  it('an admin Desktop access invitation never restores a removed member, even with a confirmed restore record', async () => {
    const member = await seedUser('restore-desktop-access')
    await holder.pool.query(
      `UPDATE users SET password_hash = 'fixture-pre-removal-hash' WHERE id = $1::uuid`,
      [member.id]
    )
    const team = await seedTeam('restore-desktop-access-team')
    await addMember(team, member.id, 'member')
    const removal = await remove(member, `restore-desktop-access-${member.id}`)
    // Written by the directory's insert as a Control admin invite with Desktop
    // access writes it, sent after the removal, so it is pending. Acceptance
    // does not refuse this purpose up front, as it does a password reset, so
    // only the qualifying-restore predicate stands between it and a restore.
    const desktopAccess = await insertInvitationForTeams(holder.pool, {
      inviteeName: member.email,
      email: member.email,
      teamAssignments: [{ teamId: team, role: 'member' }],
      fallbackRole: 'member',
      purpose: 'admin_desktop_access',
      status: 'pending',
    })
    const invitation: Invitation = {
      id: desktopAccess.invitation.id,
      flowToken: flowTokenFor(desktopAccess.invitation.token, member.email),
    }
    await insertRestoreRecord(member, invitation.id)
    const pendingRecord = {
      invitation_id: invitation.id,
      status: 'pending',
      restored_lifecycle_version: null,
      completed: false,
    }
    expect(await records(member.id)).toEqual([pendingRecord])

    const refused = await accept(invitation, member.email)

    expect(refused.status).toBe(401)
    expect(refused.body).toEqual({ error: 'Unauthorized' })
    expect(await userRow(member.id)).toEqual({
      lifecycle_state: 'retired',
      lifecycle_version: String(removal.lifecycleVersion),
      password_hash: 'fixture-pre-removal-hash',
      retired_at: expect.any(Date),
      retirement_operation_id: expect.any(String),
    })
    expect(await records(member.id)).toEqual([pendingRecord])
    expect(await invitationState(invitation.id)).toEqual({
      status: 'pending',
      accepted_user_id: null,
    })
    expect(await memberships(member.id)).toEqual([
      { team_id: team, role: 'member', status: 'deleted' },
    ])
    expect(await activeSessionCount(member.id)).toBe(0)

    // Positive control: a confirmed member invitation restores the same member.
    const confirmed = await restoreInvitation(member, team, 'member')
    const restored = await accept(confirmed, member.email)
    expect(restored.status).toBe(200)
    expect(restored.body).toMatchObject({
      userId: member.id,
      lifecycleState: 'active',
      authGeneration: removal.lifecycleVersion + 1,
    })
  })

  it('a replay of an old accepted invitation never restores (#1348)', async () => {
    const team = await seedTeam('restore-replay-team')
    const firstEmail = `restore-replay-${randomUUID()}@fixture.test`
    const first = await insertInvitation(firstEmail, team, 'member', 'pending')
    const accepted = await accept(first, firstEmail)
    expect(accepted.status).toBe(200)
    const member: Member = { id: String(accepted.body.userId), email: firstEmail }
    const removal = await remove(member, `restore-replay-${member.id}`)
    // A pending restore on another invitation must not be reached through the replay.
    const confirmed = await restoreInvitation(member, team, 'member')

    const replay = await accept(first, member.email)

    expect(replay.status).toBe(401)
    expect(replay.body).not.toHaveProperty('token')
    expect(await userRow(member.id)).toMatchObject({
      lifecycle_state: 'retired',
      lifecycle_version: String(removal.lifecycleVersion),
    })
    expect(await records(member.id)).toEqual([
      {
        invitation_id: confirmed.id,
        status: 'pending',
        restored_lifecycle_version: null,
        completed: false,
      },
    ])
    expect(await invitationState(confirmed.id)).toEqual({
      status: 'pending',
      accepted_user_id: null,
    })
    expect(await memberships(member.id)).toEqual([
      { team_id: team, role: 'member', status: 'deleted' },
    ])
    expect(await activeSessionCount(member.id)).toBe(0)

    // Positive control: the confirmed invitation itself restores the member.
    const restored = await accept(confirmed, member.email)
    expect(restored.status).toBe(200)
    expect(restored.body).toMatchObject({ userId: member.id, lifecycleState: 'active' })
  })

  it('password setup resend after a restore ignores invitations accepted before it (#1219)', async () => {
    const previousTeam = await seedTeam('resend-previous')
    const restoredTeam = await seedTeam('resend-restored')
    const laterTeam = await seedTeam('resend-later')
    const manager = await seedUser('resend-manager')
    await addMember(restoredTeam, manager.id, 'admin')
    const member = await seedUser('resend-control-ui')
    await addMember(previousTeam, member.id, 'admin')
    await insertInvitation(member.email, previousTeam, 'admin', 'accepted', member.id)
    // Witness: before the removal, the pre-removal invitation is offered.
    expect(await passwordPendingFlag(member)).toBe(true)
    const removal = await remove(member, `resend-control-ui-${member.id}`)

    await restoreRemovedMemberFromControlUi({
      via: 'control_ui',
      controlAdminId,
      userId: member.id,
      reason: 'Back from leave',
      lifecycleVersion: removal.lifecycleVersion,
      teams: [{ teamId: restoredTeam, role: 'member' }],
      idempotencyKey: `resend-restore-${member.id}`,
      requestId: null,
    })
    expect(await userRow(member.id)).toMatchObject({
      lifecycle_state: 'active',
      password_hash: null,
    })

    await expect(createPasswordSetupInvitationForUser(member.id)).resolves.toEqual({
      error: 'no_accepted_invitation',
    })
    expect(await passwordPendingFlag(member)).toBe(false)
    const managed = await listManagedMembersForUser(manager.id)
    expect(managed.find(item => item.id === member.id)).toMatchObject({
      passwordPendingFromAcceptedInvitation: false,
    })
    expect(await listManagedMembersForUser(manager.id, member.id)).toEqual([
      expect.objectContaining({ id: member.id, passwordPendingFromAcceptedInvitation: false }),
    ])
    expect(flow.registerAndSendInvitation).not.toHaveBeenCalled()

    // An invitation accepted after the restore is offered again.
    const later = await insertInvitation(member.email, laterTeam, 'member', 'pending')
    const accepted = await accept(later, member.email)
    expect(accepted.status).toBe(200)
    expect(await passwordPendingFlag(member)).toBe(true)
    expect(await listManagedMembersForUser(manager.id, member.id)).toEqual([
      expect.objectContaining({ id: member.id, passwordPendingFromAcceptedInvitation: true }),
    ])
    await expect(createPasswordSetupInvitationForUser(member.id)).resolves.toMatchObject({
      sent: true,
    })
    expect(await newestPendingInvitationTeams(member.email)).toEqual([
      { team_id: laterTeam, role: 'member' },
    ])
  })

  it('Google login after a restore ignores invitations accepted before it (#1219)', async () => {
    // Witness: a member never restored is healed from an accepted invitation
    // by email, its role raised to the invitation's.
    const plainTeam = await seedTeam('google-heal-plain')
    const plain = await seedUser('google-heal-plain')
    await addMember(plainTeam, plain.id, 'member')
    const plainInvitation = await insertInvitation(plain.email, plainTeam, 'admin', 'accepted')
    await expect(googleLoginData({ email: plain.email })).resolves.toMatchObject({
      user: { id: plain.id },
      membership: { team_id: plainTeam, role: 'admin' },
    })
    expect(await memberships(plain.id)).toEqual([
      { team_id: plainTeam, role: 'admin', status: 'active' },
    ])
    expect(await invitationState(plainInvitation.id)).toEqual({
      status: 'accepted',
      accepted_user_id: plain.id,
    })

    // The same rows for a member a Control admin restores into the team as a member.
    const team = await seedTeam('google-heal-restored')
    const member = await seedUser('google-heal-restored')
    await addMember(team, member.id, 'admin')
    const previous = await insertInvitation(member.email, team, 'admin', 'accepted')
    const removal = await remove(member, `google-heal-restored-${member.id}`)
    await restoreRemovedMemberFromControlUi({
      via: 'control_ui',
      controlAdminId,
      userId: member.id,
      reason: 'Back from leave',
      lifecycleVersion: removal.lifecycleVersion,
      teams: [{ teamId: team, role: 'member' }],
      idempotencyKey: `google-heal-restore-${member.id}`,
      requestId: null,
    })

    await expect(googleLoginData({ email: member.email })).resolves.toMatchObject({
      isNewUser: false,
      user: { id: member.id },
      membership: { team_id: team, role: 'member' },
    })
    expect(await memberships(member.id)).toEqual([
      { team_id: team, role: 'member', status: 'active' },
    ])
    // Nor is the invitation from before the restore adopted by the restored row.
    expect(await invitationState(previous.id)).toEqual({
      status: 'accepted',
      accepted_user_id: null,
    })

    // An invitation accepted after the restore is healed and adopted as before.
    const laterTeam = await seedTeam('google-heal-later')
    const later = await insertInvitation(member.email, laterTeam, 'admin', 'accepted')
    await holder.pool.query(`UPDATE invitations SET accepted_at = NOW() WHERE id = $1::uuid`, [
      later.id,
    ])
    await googleLoginData({ email: member.email })
    expect(await memberships(member.id)).toEqual(
      [
        { team_id: team, role: 'member', status: 'active' },
        { team_id: laterTeam, role: 'admin', status: 'active' },
      ].sort((a, b) => a.team_id.localeCompare(b.team_id))
    )
    expect(await invitationState(later.id)).toEqual({
      status: 'accepted',
      accepted_user_id: member.id,
    })
  })

  it('password setup resend after an invitation restore copies the restore invitation', async () => {
    const previousTeam = await seedTeam('resend-invite-previous')
    const restoreTeam = await seedTeam('resend-invite-restore')
    const member = await seedUser('resend-invitation-restore')
    await addMember(previousTeam, member.id, 'admin')
    await insertInvitation(member.email, previousTeam, 'admin', 'accepted', member.id)
    await remove(member, `resend-invitation-restore-${member.id}`)
    const invitation = await restoreInvitation(member, restoreTeam, 'member')
    const restored = await accept(invitation, member.email)
    expect(restored.status).toBe(200)
    flow.registerAndSendInvitation.mockClear()

    expect(await passwordPendingFlag(member)).toBe(true)
    await expect(createPasswordSetupInvitationForUser(member.id)).resolves.toMatchObject({
      sent: true,
      email: member.email,
    })
    expect(await newestPendingInvitationTeams(member.email)).toEqual([
      { team_id: restoreTeam, role: 'member' },
    ])
    expect(flow.registerAndSendInvitation).toHaveBeenCalledTimes(1)
  })
})
