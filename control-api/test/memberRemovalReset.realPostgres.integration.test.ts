import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import bcrypt from 'bcryptjs'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { config } from '../src/config.js'
import type { DbClient } from '../src/db.js'
import { initDb, pool, withTransaction } from '../src/db.js'
import { deriveOAuthEncryptionKey } from '../src/oauth/encryption.js'
import { upsertOAuthGrant } from '../src/oauth/store.js'
import {
  completeControlAdminInvitation,
  createControlAdminInvitation,
} from '../src/services/adminAuthService.js'
import { mintDesktopSignInCode } from '../src/services/auth/oidcDesktopSignInCode.js'
import { createUserSession } from '../src/services/auth/userSessionService.js'
import { passwordLoginData } from '../src/services/directory/login.js'
import {
  acceptInvitationById,
  createSilentInvitationForTeams,
  deleteManagedUserForUser,
} from '../src/services/directory/membership.js'
import { retireDesktopUser } from '../src/services/directory/users.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.js'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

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

const KEY = deriveOAuthEncryptionKey(config.oauthEncryptionKey)
const MCP_NS = config.mcpServersNamespace
const GFS_DRIVE = 'member-removal-drive'
const AGENT_NAME = 'member-removal-agent'
const RECIPE_NS = 'sandbox-recipes'
const RECIPE_NAME = 'member-removal-recipe'
const MEMBER_PASSWORD = 'member-removal-password-fixture'

describeRealPostgres('member removal resets access on real PostgreSQL', () => {
  const database = `member_removal_reset_${randomBytes(6).toString('hex')}`
  const actorId = randomUUID()
  const connectionId = 'member-removal-connection'
  const gfsResourceId = randomUUID()
  let adminPool: Pool
  let testPool: Pool
  let db: DbClient
  let corePoolConnectSpy: ReturnType<typeof vi.spyOn>
  let corePoolQuerySpy: ReturnType<typeof vi.spyOn>

  async function seedUser(label: string): Promise<{ id: string; email: string }> {
    const id = randomUUID()
    const email = `${label}-${id}@fixture.test`
    await testPool.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, $3)`, [
      id,
      email,
      label,
    ])
    return { id, email }
  }

  async function seedLinkedUser(label: string): Promise<{ id: string; email: string }> {
    const user = await seedUser(label)
    await testPool.query(
      `INSERT INTO user_oidc_links (connection_id, issuer, subject, user_id)
       VALUES ($1, 'https://issuer.example.test', $2, $3::uuid)`,
      [connectionId, `subject-${user.id}`, user.id]
    )
    return user
  }

  async function seedTeam(label: string): Promise<string> {
    const teamId = randomUUID()
    await testPool.query(`INSERT INTO teams (id, name) VALUES ($1, $2)`, [
      teamId,
      `${label}-${teamId}`,
    ])
    return teamId
  }

  async function addMember(teamId: string, userId: string, role: 'admin' | 'member') {
    await testPool.query(
      `INSERT INTO team_members (team_id, user_id, role, status)
       VALUES ($1::uuid, $2::uuid, $3, 'active')`,
      [teamId, userId, role]
    )
  }

  async function grantHost(userId: string) {
    await testPool.query(`INSERT INTO user_agents (user_id, agent_name) VALUES ($1::uuid, $2)`, [
      userId,
      AGENT_NAME,
    ])
  }

  async function openSession(user: { id: string; email: string }) {
    await createUserSession({
      userId: user.id,
      email: user.email,
      authenticationMethods: ['oidc'],
    })
  }

  async function memberships(userId: string) {
    const result = await testPool.query<{ team_id: string; role: string; status: string }>(
      `SELECT team_id::text AS team_id, role, status
         FROM team_members WHERE user_id = $1::uuid ORDER BY team_id`,
      [userId]
    )
    return result.rows
  }

  async function sessions(userId: string) {
    const result = await testPool.query<{ revoked: boolean; revocation_reason: string | null }>(
      `SELECT revoked_at IS NOT NULL AS revoked, revocation_reason
         FROM external_user_sessions WHERE user_id = $1::uuid`,
      [userId]
    )
    return result.rows
  }

  async function lifecycle(userId: string) {
    const result = await testPool.query<{ lifecycle_state: string; lifecycle_version: string }>(
      `SELECT lifecycle_state, lifecycle_version FROM users WHERE id = $1::uuid`,
      [userId]
    )
    return result.rows[0]
  }

  async function count(text: string, values: unknown[]): Promise<number> {
    return (await testPool.query(text, values)).rowCount ?? 0
  }

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE ${quoteIdent(database)}`)
    testPool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
    await initDb({ connect: () => testPool.connect() })
    db = { query: (text, values) => testPool.query(text, values) }
    corePoolConnectSpy = vi
      .spyOn(pool, 'connect')
      .mockImplementation((() => testPool.connect()) as typeof pool.connect)
    corePoolQuerySpy = vi
      .spyOn(pool, 'query')
      .mockImplementation(((text: string, values?: unknown[]) =>
        testPool.query(text, values)) as unknown as typeof pool.query)
    await testPool.query(
      `INSERT INTO control_admin_users (id, username, password_hash, role, status)
       VALUES ($1, $2, 'member-removal-fixture-hash', 'admin', 'active')`,
      [actorId, `member-removal-actor-${actorId}`]
    )
    await testPool.query(
      `INSERT INTO oidc_connections (id, issuer, client_id)
       VALUES ($1, 'https://issuer.example.test', 'fixture-client')`,
      [connectionId]
    )
    await testPool.query(
      `INSERT INTO gfs_resources (resource_id, drive, name, kind)
       VALUES ($1::uuid, $2, '/', 'directory')`,
      [gfsResourceId, GFS_DRIVE]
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

  it('removing an OIDC-linked member resets their access, revokes their v2 sessions and keeps the row retired', async () => {
    const member = await seedLinkedUser('linked-removal')
    const teamId = await seedTeam('linked-removal-team')
    await addMember(teamId, member.id, 'member')
    await grantHost(member.id)
    await withTransaction(tx =>
      mintDesktopSignInCode(tx, {
        userId: member.id,
        teamId,
        codeChallenge: randomBytes(32).toString('base64url'),
        registrationId: 'fixture-registration',
        configurationGeneration: 'fixture-generation',
      })
    )
    await openSession(member)
    expect(await sessions(member.id)).toEqual([{ revoked: false, revocation_reason: null }])
    const before = await lifecycle(member.id)
    expect(before.lifecycle_state).toBe('active')

    const result = await retireDesktopUser(
      { kind: 'control_admin', controlAdminId: actorId },
      member.id,
      'linked member removed',
      'member-removal-linked-v1',
      'member-removal-linked-request'
    )

    expect(result).toMatchObject({ id: member.id, outcome: 'retired', replayed: false })
    expect(await memberships(member.id)).toEqual([
      { team_id: teamId, role: 'member', status: 'deleted' },
    ])
    expect(await count(`SELECT 1 FROM user_agents WHERE user_id = $1::uuid`, [member.id])).toBe(0)
    expect(
      await count(`SELECT 1 FROM oidc_desktop_sign_in_codes WHERE user_id = $1::uuid`, [member.id])
    ).toBe(0)
    expect(await sessions(member.id)).toEqual([
      { revoked: true, revocation_reason: 'member_removed' },
    ])
    const epoch = await testPool.query(
      `SELECT reason FROM external_user_session_security_epochs WHERE user_id = $1::uuid`,
      [member.id]
    )
    expect(epoch.rows).toEqual([{ reason: 'member_removed' }])

    // One lifecycle step: the session revocation asserts the retired version
    // and does not advance it a second time.
    const after = await lifecycle(member.id)
    expect(after.lifecycle_state).toBe('retired')
    expect(Number(after.lifecycle_version)).toBe(Number(before.lifecycle_version) + 1)
    expect(result.lifecycleVersion).toBe(Number(after.lifecycle_version))
    const operation = await testPool.query<{ lifecycle_version: string; status: string }>(
      `SELECT status, lifecycle_version
         FROM desktop_user_retirement_operations WHERE id = $1::uuid`,
      [result.operationId]
    )
    expect(operation.rows).toEqual([
      { status: 'completed', lifecycle_version: after.lifecycle_version },
    ])
    // The identity link stays, so the member can still be told the account was removed.
    expect(await count(`SELECT 1 FROM user_oidc_links WHERE user_id = $1::uuid`, [member.id])).toBe(
      1
    )
    const events = await testPool.query(
      `SELECT payload_metadata->>'resource_class' AS resource_class,
              payload_metadata->>'status' AS status
         FROM administrative_events
        WHERE target_user_id = $1::uuid
          AND action = 'permission_revoke'
          AND payload_metadata->>'resource_class' = 'team_membership'`,
      [member.id]
    )
    expect(events.rows).toEqual([
      { resource_class: 'team_membership', status: 'membership_removed' },
    ])
  })

  it('the team-admin delete resets the access too', async () => {
    const manager = await seedUser('removal-manager')
    const member = await seedLinkedUser('removal-managed')
    const teamId = await seedTeam('removal-managed-team')
    await addMember(teamId, manager.id, 'admin')
    await addMember(teamId, member.id, 'member')
    await grantHost(member.id)
    await openSession(member)

    const result = await deleteManagedUserForUser(manager.id, member.id, {
      reason: 'team admin removed the member',
      idempotencyKey: 'member-removal-managed-v1',
      requestId: 'member-removal-managed-request',
    })

    expect(result).toMatchObject({
      deleted: { ok: true, id: member.id },
      outcome: { outcome: 'retired' },
    })
    expect(await memberships(member.id)).toEqual([
      { team_id: teamId, role: 'member', status: 'deleted' },
    ])
    // The team admin's own membership is not touched.
    expect(await memberships(manager.id)).toEqual([
      { team_id: teamId, role: 'admin', status: 'active' },
    ])
    expect(await count(`SELECT 1 FROM user_agents WHERE user_id = $1::uuid`, [member.id])).toBe(0)
    expect(await sessions(member.id)).toEqual([
      { revoked: true, revocation_reason: 'member_removed' },
    ])
    const operators = await testPool.query(
      `SELECT DISTINCT operator_sub FROM administrative_events
        WHERE target_user_id = $1::uuid AND action = 'permission_revoke'`,
      [member.id]
    )
    expect(operators.rows).toEqual([{ operator_sub: manager.id }])
  })

  it('the control-admin hand-over still copies the old Desktop user teams into the new admin invitation', async () => {
    const inviterId = randomUUID()
    const inviterUsername = `removal-inviter-${inviterId.slice(0, 8)}`
    const inviterEmail = `${inviterUsername}@fixture.test`
    await testPool.query(
      `INSERT INTO control_admin_users (id, username, email, password_hash, role, status, session_version)
       VALUES ($1, $2, $3, 'member-removal-fixture-hash', 'admin', 'active', 1)`,
      [inviterId, inviterUsername, inviterEmail]
    )
    const inviterDesktopId = randomUUID()
    await testPool.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, $3)`, [
      inviterDesktopId,
      inviterEmail,
      inviterUsername,
    ])
    const adminTeam = await seedTeam('handover-admin-team')
    const memberTeam = await seedTeam('handover-member-team')
    await addMember(adminTeam, inviterDesktopId, 'admin')
    await addMember(memberTeam, inviterDesktopId, 'member')

    const clientEmail = `handover-client-${randomUUID()}@fixture.test`
    const handover = await createControlAdminInvitation(clientEmail, inviterId, {
      replaceInviter: true,
    })
    if ('error' in handover) throw new Error(handover.error)
    const desktopInvitation = await createSilentInvitationForTeams({
      inviteeName: clientEmail,
      email: clientEmail,
      teamAssignments: [],
      fallbackRole: 'member',
      purpose: 'admin_desktop_access',
    })

    const completed = await completeControlAdminInvitation({
      email: clientEmail,
      invitationId: handover.id,
      username: `handover-client-${randomUUID().slice(0, 8)}`,
      passwordHash: 'member-removal-fixture-hash',
    })
    if ('error' in completed) throw new Error(completed.error)

    const copied = await testPool.query(
      `SELECT team_id::text AS team_id, role FROM invitation_teams
        WHERE invitation_id = $1::uuid ORDER BY team_id`,
      [desktopInvitation.id]
    )
    expect(copied.rows).toEqual(
      [
        { team_id: adminTeam, role: 'admin' },
        { team_id: memberTeam, role: 'member' },
      ].sort((a, b) => a.team_id.localeCompare(b.team_id))
    )
    expect((await lifecycle(inviterDesktopId)).lifecycle_state).toBe('retired')
    expect(await memberships(inviterDesktopId)).toEqual(
      [
        { team_id: adminTeam, role: 'admin', status: 'deleted' },
        { team_id: memberTeam, role: 'member', status: 'deleted' },
      ].sort((a, b) => a.team_id.localeCompare(b.team_id))
    )

    const accepted = await acceptInvitationById(clientEmail, desktopInvitation.id)
    if ('error' in accepted) throw new Error(String(accepted.error))
    expect(await memberships(accepted.data.userId)).toEqual(
      [
        { team_id: adminTeam, role: 'admin', status: 'active' },
        { team_id: memberTeam, role: 'member', status: 'active' },
      ].sort((a, b) => a.team_id.localeCompare(b.team_id))
    )
  })

  it('password login after removal does not rebuild memberships from accepted invitations', async () => {
    const email = `removal-password-${randomUUID()}@fixture.test`
    const teamId = await seedTeam('removal-password-team')
    const invitation = await createSilentInvitationForTeams({
      inviteeName: 'Removed Member',
      email,
      teamAssignments: [{ teamId, role: 'member' }],
      fallbackRole: 'member',
    })
    const accepted = await acceptInvitationById(email, invitation.id)
    if ('error' in accepted) throw new Error(String(accepted.error))
    const userId = accepted.data.userId
    expect(await memberships(userId)).toEqual([
      { team_id: teamId, role: 'member', status: 'active' },
    ])

    const removal = await withTransaction(tx =>
      retireDesktopUser(
        { kind: 'control_admin', controlAdminId: actorId },
        userId,
        'unlinked member removed',
        'member-removal-password-v1',
        'member-removal-password-request',
        { db: tx, retainWithoutLinkHistory: true }
      )
    )
    expect(removal).toMatchObject({ id: userId, outcome: 'retired' })

    // Fixture: put the row back to active by hand, as if something re-enabled
    // it, and give it a password so the login heal path runs.
    await testPool.query(
      `UPDATE users
          SET lifecycle_state = 'active',
              retired_at = NULL,
              retirement_reason = NULL,
              retired_by_type = NULL,
              retired_by_control_admin_id = NULL,
              retired_by_desktop_user_id = NULL,
              retirement_request_id = NULL,
              retirement_operation_id = NULL,
              password_hash = $2
        WHERE id = $1::uuid`,
      [userId, await bcrypt.hash(MEMBER_PASSWORD, 12)]
    )
    await testPool.query('DELETE FROM password_verification_pace')

    const login = await passwordLoginData({ email, password: MEMBER_PASSWORD })

    expect(login).toMatchObject({
      user: { id: userId },
      membership: { team_id: null, role: 'member' },
    })
    expect(await memberships(userId)).toEqual([
      { team_id: teamId, role: 'member', status: 'deleted' },
    ])
    const stillAccepted = await testPool.query(
      `SELECT status FROM invitations WHERE id = $1::uuid`,
      [invitation.id]
    )
    expect(stillAccepted.rows).toEqual([{ status: 'accepted' }])
  })

  it('the hard-delete path deletes connector grants and GFS grants that have no foreign key', async () => {
    const member = await seedUser('removal-hard-delete')
    const teamId = await seedTeam('removal-hard-delete-team')
    await addMember(teamId, member.id, 'member')
    await testPool.query(
      `INSERT INTO gfs_grants (drive, resource_id, subject_type, subject_id, permissions)
       VALUES ($1, $2::uuid, 'user', $3, ARRAY['read']::text[])`,
      [GFS_DRIVE, gfsResourceId, member.id]
    )
    await testPool.query(
      `INSERT INTO gfs_shares (drive, resource_id, subject_type, subject_id, permissions)
       VALUES ($1, $2::uuid, 'user', $3, ARRAY['read']::text[])`,
      [GFS_DRIVE, gfsResourceId, member.id]
    )
    await upsertOAuthGrant(db, KEY, {
      grantKind: 'user',
      ownerKind: 'mcpserver',
      recipeNamespace: MCP_NS,
      recipeName: 'member-removal-server',
      userId: member.id,
      oauthClientId: 'member-removal-client',
      provider: 'google',
      accessToken: 'fixture-user-access-token',
      refreshToken: 'fixture-user-refresh-token',
    })
    // A workflow grant: its revoke audit row points at the user, and must not
    // stop the user row from being deleted.
    await testPool.query(
      `INSERT INTO user_workflow_triggers (user_id, recipe_namespace, recipe_name)
       VALUES ($1::uuid, $2, $3)`,
      [member.id, RECIPE_NS, RECIPE_NAME]
    )

    const result = await retireDesktopUser(
      { kind: 'control_admin', controlAdminId: actorId },
      member.id,
      'member without history removed',
      'member-removal-hard-delete-v1',
      'member-removal-hard-delete-request'
    )

    expect(result).toMatchObject({ id: member.id, outcome: 'deleted' })
    expect(await count(`SELECT 1 FROM users WHERE id = $1::uuid`, [member.id])).toBe(0)
    expect(await count(`SELECT 1 FROM oauth_grants WHERE user_id = $1`, [member.id])).toBe(0)
    expect(
      await count(`SELECT 1 FROM gfs_grants WHERE subject_type = 'user' AND subject_id = $1`, [
        member.id,
      ])
    ).toBe(0)
    expect(
      await count(`SELECT 1 FROM gfs_shares WHERE subject_type = 'user' AND subject_id = $1`, [
        member.id,
      ])
    ).toBe(0)
  })
})
