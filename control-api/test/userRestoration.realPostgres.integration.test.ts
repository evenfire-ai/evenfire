import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { config } from '../src/config.js'
import type { DbClient } from '../src/db.js'
import { initDb, pool, withTransaction } from '../src/db.js'
import { deriveOAuthEncryptionKey } from '../src/oauth/encryption.js'
import { upsertOAuthGrant } from '../src/oauth/store.js'
import type { EffectiveUserAccessPolicy } from '../src/services/access/userAccessPolicy.js'
import { mintDesktopSignInCode, s256Challenge } from '../src/services/auth/oidcDesktopSignInCode.js'
import { redeemDesktopSignInCode } from '../src/services/auth/oidcDesktopSignInRedeem.js'
import {
  createUserSession,
  validateUserSessionClaims,
} from '../src/services/auth/userSessionService.js'
import {
  UserRestorationError,
  findNewestQualifyingRestore,
  findQualifyingRestore,
  insertPendingInvitationRestore,
  listRemovedMembers,
  restoreRemovedMember,
  restoreRemovedMemberFromControlUi,
  retireDesktopUser,
  softDeleteMember,
} from '../src/services/directory/index.js'
import type { RestoreRemovedMemberInput } from '../src/services/directory/index.js'
import { verifyUserSessionV2Token } from '../src/utils/auth/userSessionV2Token.js'
import { createOidcMemberSignInFakeProvider } from './helpers/oidcMemberSignInFakeProvider.js'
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

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

const KEY = deriveOAuthEncryptionKey(config.oauthEncryptionKey)
const MCP_NS = config.mcpServersNamespace
const AGENT_NAME = 'member-restore-agent'
const CODE_VERIFIER = 'fixture-restore-verifier-'.padEnd(43, 'v')
const provider = createOidcMemberSignInFakeProvider().provider

const sessionPolicy: EffectiveUserAccessPolicy = Object.freeze({
  policyVersion: '1',
  policyRevision: 'member-restore-fixture',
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
type Removal = { operationId: string; lifecycleVersion: number }

describeRealPostgres('restoring a removed member on real PostgreSQL', () => {
  const database = `member_restore_${randomBytes(6).toString('hex')}`
  const actorId = randomUUID()
  const connectionId = 'member-restore-connection'
  let adminPool: Pool
  let testPool: Pool
  let db: DbClient
  let corePoolConnectSpy: ReturnType<typeof vi.spyOn>
  let corePoolQuerySpy: ReturnType<typeof vi.spyOn>

  async function seedUser(label: string, emailOverride?: string): Promise<Member> {
    const id = randomUUID()
    const email = emailOverride ?? `${label}-${id}@fixture.test`
    await testPool.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, $3)`, [
      id,
      email,
      label,
    ])
    return { id, email }
  }

  async function seedLinkedUser(label: string, emailOverride?: string): Promise<Member> {
    const user = await seedUser(label, emailOverride)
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

  async function teamName(teamId: string): Promise<string> {
    const result = await testPool.query<{ name: string }>(`SELECT name FROM teams WHERE id = $1`, [
      teamId,
    ])
    return result.rows[0]!.name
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

  async function grantConnector(userId: string) {
    await upsertOAuthGrant(db, KEY, {
      grantKind: 'user',
      ownerKind: 'mcpserver',
      recipeNamespace: MCP_NS,
      recipeName: 'member-restore-server',
      userId,
      oauthClientId: 'member-restore-client',
      provider: 'google',
      accessToken: 'fixture-user-access-token',
      refreshToken: 'fixture-user-refresh-token',
    })
  }

  async function memberships(userId: string, client: DbClient = db) {
    const result = await client.query(
      `SELECT team_id::text AS team_id, role, status
         FROM team_members WHERE user_id = $1::uuid ORDER BY team_id`,
      [userId]
    )
    return result.rows as Array<{ team_id: string; role: string; status: string }>
  }

  async function lifecycle(userId: string) {
    const result = await testPool.query<{ lifecycle_state: string; lifecycle_version: string }>(
      `SELECT lifecycle_state, lifecycle_version FROM users WHERE id = $1::uuid`,
      [userId]
    )
    return result.rows[0]
  }

  async function count(text: string, values: unknown[], client: DbClient = db): Promise<number> {
    return (await client.query(text, values)).rowCount ?? 0
  }

  async function hostGrants(userId: string, client: DbClient = db): Promise<number> {
    return count(`SELECT 1 FROM user_agents WHERE user_id = $1::uuid`, [userId], client)
  }

  async function records(userId: string) {
    const result = await testPool.query(
      `SELECT id::text AS id, status, via, invitation_id::text AS invitation_id,
              retired_lifecycle_version, restored_lifecycle_version,
              retirement_operation_id::text AS retirement_operation_id
         FROM user_restoration_operations
        WHERE target_user_id = $1::uuid
        ORDER BY created_at, id`,
      [userId]
    )
    return result.rows
  }

  async function events(operationId: string) {
    const result = await testPool.query(
      `SELECT action,
              target_ref,
              team_id,
              operator_sub,
              target_user_id::text AS target_user_id,
              payload_metadata->>'resource_class' AS resource_class,
              payload_metadata->>'status' AS status,
              payload_metadata->>'detail_ref' AS detail_ref
         FROM administrative_events
        WHERE operation_id = $1::uuid
        ORDER BY source_event_id`,
      [operationId]
    )
    return result.rows as Array<Record<string, string | null>>
  }

  async function epochReason(userId: string): Promise<string | undefined> {
    const result = await testPool.query<{ reason: string }>(
      `SELECT reason FROM external_user_session_security_epochs WHERE user_id = $1::uuid`,
      [userId]
    )
    return result.rows[0]?.reason
  }

  async function retire(member: Member, key: string): Promise<Removal> {
    const result = await retireDesktopUser(
      { kind: 'control_admin', controlAdminId: actorId },
      member.id,
      'member restore fixture removal',
      key,
      `${key}-request`
    )
    expect(result).toMatchObject({ id: member.id, outcome: 'retired', replayed: false })
    return { operationId: result.operationId, lifecycleVersion: Number(result.lifecycleVersion) }
  }

  /**
   * The retired state a removal left before removal reset access: a completed
   * retirement operation and the retired row, with memberships, grants,
   * sessions and codes all left in place.
   */
  async function retireAsOldCodeDid(userId: string): Promise<Removal> {
    const operationId = randomUUID()
    const before = await lifecycle(userId)
    const lifecycleVersion = Number(before!.lifecycle_version) + 1
    await testPool.query(
      `INSERT INTO desktop_user_retirement_operations (
         id, actor_type, actor_control_admin_id, target_user_id,
         idempotency_key_hash, request_fingerprint, reason,
         status, outcome, lifecycle_version, lifecycle_operation_id, completed_at
       )
       VALUES ($1::uuid, 'control_admin', $2::uuid, $3::uuid, $4, $5,
               'legacy removal fixture', 'completed', 'retired', $6, $1::uuid, NOW())`,
      [
        operationId,
        actorId,
        userId,
        sha256(`legacy-removal-key-${operationId}`),
        sha256(`legacy-removal-request-${operationId}`),
        lifecycleVersion,
      ]
    )
    await testPool.query(
      `UPDATE users
          SET lifecycle_state = 'retired',
              retired_at = NOW(),
              retirement_reason = 'legacy removal fixture',
              retired_by_type = 'control_admin',
              retired_by_control_admin_id = $2::uuid,
              retirement_operation_id = $3::uuid,
              lifecycle_version = $4,
              updated_at = NOW()
        WHERE id = $1::uuid`,
      [userId, actorId, operationId, lifecycleVersion]
    )
    return { operationId, lifecycleVersion }
  }

  async function seedInvitation(email: string, createdAgo = '0 minutes'): Promise<string> {
    const result = await testPool.query<{ id: string }>(
      `INSERT INTO invitations (email, role, status, purpose, created_at)
       VALUES ($1, 'member', 'pending', 'member_invitation', NOW() - $2::interval)
       RETURNING id::text AS id`,
      [email, createdAgo]
    )
    return result.rows[0]!.id
  }

  async function invitationStatus(invitationId: string): Promise<string> {
    const result = await testPool.query<{ status: string }>(
      `SELECT status FROM invitations WHERE id = $1::uuid`,
      [invitationId]
    )
    return result.rows[0]!.status
  }

  async function openSession(member: Member) {
    const issued = await createUserSession({
      userId: member.id,
      email: member.email,
      authenticationMethods: ['oidc'],
    })
    const claims = verifyUserSessionV2Token(issued.token)
    if (!claims) throw new Error('the session fixture did not issue a v2 token')
    return claims
  }

  async function mintCode(userId: string, teamId: string): Promise<string> {
    const minted = await withTransaction(tx =>
      mintDesktopSignInCode(tx, {
        userId,
        teamId,
        codeChallenge: s256Challenge(CODE_VERIFIER),
        registrationId: provider.registrationId,
        configurationGeneration: provider.configurationGeneration,
      })
    )
    return minted.code
  }

  function controlUiInput(
    member: Member,
    removal: Removal,
    overrides: Partial<Extract<RestoreRemovedMemberInput, { via: 'control_ui' }>> = {}
  ): Extract<RestoreRemovedMemberInput, { via: 'control_ui' }> {
    return {
      via: 'control_ui',
      controlAdminId: actorId,
      userId: member.id,
      reason: 'member restore fixture reason',
      lifecycleVersion: removal.lifecycleVersion,
      teams: [],
      idempotencyKey: `restore-${member.id}`,
      requestId: `restore-request-${member.id}`,
      ...overrides,
    }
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
       VALUES ($1, $2, 'member-restore-fixture-hash', 'admin', 'active')`,
      [actorId, `member-restore-actor-${actorId}`]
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

  it('restores the same row with only the chosen teams and a new generation', async () => {
    const member = await seedLinkedUser('restore-same-row')
    await testPool.query(
      `UPDATE users SET password_hash = 'member-restore-fixture-hash' WHERE id = $1::uuid`,
      [member.id]
    )
    const chosenTeam = await seedTeam('restore-chosen')
    const otherTeam = await seedTeam('restore-other')
    await addMember(chosenTeam, member.id, 'member')
    await addMember(otherTeam, member.id, 'member')
    const removal = await retire(member, 'restore-same-row-removal')
    const usersBefore = await count(`SELECT 1 FROM users`, [])
    const linksBefore = await count(`SELECT 1 FROM user_oidc_links`, [])

    const result = await restoreRemovedMemberFromControlUi(
      controlUiInput(member, removal, {
        reason: 'back from leave',
        teams: [{ teamId: chosenTeam, role: 'admin' }],
        idempotencyKey: 'restore-same-row-v1',
        requestId: 'restore-same-row-request',
      })
    )

    expect(result).toEqual({
      userId: member.id,
      operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      lifecycleVersion: removal.lifecycleVersion + 1,
      replayed: false,
    })
    const row = await testPool.query(
      `SELECT id::text AS id, lifecycle_state, lifecycle_version, password_hash,
              retired_at, retirement_reason, retired_by_type, retired_by_control_admin_id,
              retired_by_desktop_user_id, retirement_request_id, retirement_operation_id
         FROM users WHERE id = $1::uuid`,
      [member.id]
    )
    expect(row.rows).toEqual([
      {
        id: member.id,
        lifecycle_state: 'active',
        lifecycle_version: String(removal.lifecycleVersion + 1),
        password_hash: null,
        retired_at: null,
        retirement_reason: null,
        retired_by_type: null,
        retired_by_control_admin_id: null,
        retired_by_desktop_user_id: null,
        retirement_request_id: null,
        retirement_operation_id: null,
      },
    ])
    expect(await memberships(member.id)).toEqual(
      [
        { team_id: chosenTeam, role: 'admin', status: 'active' },
        { team_id: otherTeam, role: 'member', status: 'deleted' },
      ].sort((a, b) => a.team_id.localeCompare(b.team_id))
    )
    expect(await count(`SELECT 1 FROM users`, [])).toBe(usersBefore)
    expect(await count(`SELECT 1 FROM user_oidc_links`, [])).toBe(linksBefore)

    const record = await testPool.query(
      `SELECT target_user_id::text AS target_user_id,
              actor_control_admin_id::text AS actor_control_admin_id,
              reason, via, invitation_id, status, teams, request_id,
              retired_lifecycle_version, restored_lifecycle_version,
              retirement_operation_id::text AS retirement_operation_id,
              completed_at IS NOT NULL AS completed
         FROM user_restoration_operations WHERE id = $1::uuid`,
      [result.operationId]
    )
    expect(record.rows).toEqual([
      {
        target_user_id: member.id,
        actor_control_admin_id: actorId,
        reason: 'back from leave',
        via: 'control_ui',
        invitation_id: null,
        status: 'completed',
        teams: [{ teamId: chosenTeam, role: 'admin' }],
        request_id: 'restore-same-row-request',
        retired_lifecycle_version: String(removal.lifecycleVersion),
        restored_lifecycle_version: String(removal.lifecycleVersion + 1),
        retirement_operation_id: removal.operationId,
        completed: true,
      },
    ])

    const restoreEvents = await events(result.operationId)
    expect(restoreEvents).toEqual([
      {
        action: 'permission_grant',
        target_ref: `team_membership:${chosenTeam}:role:admin`,
        team_id: chosenTeam,
        operator_sub: actorId,
        target_user_id: member.id,
        resource_class: 'team_membership',
        status: 'membership_restored',
        detail_ref: null,
      },
      {
        action: 'permission_grant',
        target_ref: `user_account:${member.id}`,
        team_id: null,
        operator_sub: actorId,
        target_user_id: member.id,
        resource_class: 'user_account',
        status: 'restored',
        detail_ref: expect.any(String),
      },
    ])
    const detail = String(restoreEvents[1]!.detail_ref).split(';')
    expect(detail).toEqual(
      expect.arrayContaining([
        'via:control_ui',
        `actor_control_admin_id:${actorId}`,
        `retirement_operation_id:${removal.operationId}`,
        'reason:back from leave',
      ])
    )
    expect(await epochReason(member.id)).toBe('member_restored')
  })

  it('refuses sessions and codes minted before the removal', async () => {
    const current = await seedLinkedUser('restore-sessions-current')
    const legacy = await seedLinkedUser('restore-sessions-legacy')
    const teamId = await seedTeam('restore-sessions-team')
    await addMember(teamId, current.id, 'member')
    await addMember(teamId, legacy.id, 'member')
    const currentClaims = await openSession(current)
    const legacyClaims = await openSession(legacy)
    const currentCode = await mintCode(current.id, teamId)
    const legacyCode = await mintCode(legacy.id, teamId)
    await expect(validateUserSessionClaims(currentClaims, { touch: false })).resolves.toMatchObject(
      { status: 'valid' }
    )
    await expect(validateUserSessionClaims(legacyClaims, { touch: false })).resolves.toMatchObject({
      status: 'valid',
    })

    const currentRemoval = await retire(current, 'restore-sessions-current-removal')
    const legacyRemoval = await retireAsOldCodeDid(legacy.id)
    // The old removal left the session and the code in place: only the
    // restore stands between them and the restored account.
    expect(
      await count(
        `SELECT 1 FROM external_user_sessions WHERE user_id = $1::uuid AND revoked_at IS NULL`,
        [legacy.id]
      )
    ).toBe(1)
    expect(
      await count(`SELECT 1 FROM oidc_desktop_sign_in_codes WHERE user_id = $1::uuid`, [legacy.id])
    ).toBe(1)

    await restoreRemovedMemberFromControlUi(
      controlUiInput(current, currentRemoval, { teams: [{ teamId, role: 'member' }] })
    )
    await restoreRemovedMemberFromControlUi(
      controlUiInput(legacy, legacyRemoval, { teams: [{ teamId, role: 'member' }] })
    )

    await expect(validateUserSessionClaims(currentClaims, { touch: false })).resolves.toMatchObject(
      { status: 'revoked' }
    )
    await expect(validateUserSessionClaims(legacyClaims, { touch: false })).resolves.toEqual({
      status: 'revoked',
      reason: 'member_restored',
    })
    for (const code of [currentCode, legacyCode]) {
      await expect(
        redeemDesktopSignInCode({
          code,
          codeVerifier: CODE_VERIFIER,
          provider,
          contract: 'v2',
          sessionPolicy,
        })
      ).resolves.toEqual({ status: 'invalid_code', verifierMismatch: false })
    }
    expect(await epochReason(current.id)).toBe('member_restored')
    expect(await epochReason(legacy.id)).toBe('member_restored')
  })

  it('starts fresh for a member removed before this change', async () => {
    const member = await seedLinkedUser('restore-legacy')
    const chosenTeam = await seedTeam('restore-legacy-chosen')
    const otherTeam = await seedTeam('restore-legacy-other')
    await addMember(chosenTeam, member.id, 'admin')
    await addMember(otherTeam, member.id, 'member')
    await grantHost(member.id)
    await grantConnector(member.id)
    const removal = await retireAsOldCodeDid(member.id)
    expect(await memberships(member.id)).toEqual(
      [
        { team_id: chosenTeam, role: 'admin', status: 'active' },
        { team_id: otherTeam, role: 'member', status: 'active' },
      ].sort((a, b) => a.team_id.localeCompare(b.team_id))
    )
    expect(await hostGrants(member.id)).toBe(1)
    expect(await count(`SELECT 1 FROM oauth_grants WHERE user_id = $1`, [member.id])).toBe(1)

    const result = await restoreRemovedMemberFromControlUi(
      controlUiInput(member, removal, { teams: [{ teamId: chosenTeam, role: 'member' }] })
    )

    expect(result.lifecycleVersion).toBe(removal.lifecycleVersion + 1)
    expect(await memberships(member.id)).toEqual(
      [
        { team_id: chosenTeam, role: 'member', status: 'active' },
        { team_id: otherTeam, role: 'member', status: 'deleted' },
      ].sort((a, b) => a.team_id.localeCompare(b.team_id))
    )
    expect(await hostGrants(member.id)).toBe(0)
    expect(await count(`SELECT 1 FROM oauth_grants WHERE user_id = $1`, [member.id])).toBe(0)
    expect(await records(member.id)).toEqual([
      expect.objectContaining({
        id: result.operationId,
        status: 'completed',
        retirement_operation_id: removal.operationId,
      }),
    ])
  })

  it('binds to the retired version', async () => {
    const member = await seedLinkedUser('restore-binding')
    const teamId = await seedTeam('restore-binding-team')
    await addMember(teamId, member.id, 'member')
    const firstRemoval = await retire(member, 'restore-binding-removal-1')
    const invitationId = await seedInvitation(member.email.toUpperCase())
    const pending = await withTransaction(tx =>
      insertPendingInvitationRestore(tx, {
        controlAdminId: actorId,
        userId: member.id,
        reason: 'restore binding fixture',
        invitationId,
        teams: [{ teamId, role: 'member' }],
      })
    )
    await expect(
      withTransaction(tx =>
        findQualifyingRestore(tx, {
          userId: member.id,
          lifecycleVersion: String(firstRemoval.lifecycleVersion),
          email: member.email,
          invitationId,
        })
      )
    ).resolves.toEqual({ id: pending.id, invitationId })

    await restoreRemovedMemberFromControlUi(controlUiInput(member, firstRemoval))
    const secondRemoval = await retire(member, 'restore-binding-removal-2')
    // The restore and the second removal revoked the invitation. Put it back
    // to pending so only the version binding stands between the first
    // removal's record and the second removal.
    await testPool.query(`UPDATE invitations SET status = 'pending' WHERE id = $1::uuid`, [
      invitationId,
    ])
    // An admin granted Host access while the member was removed.
    await grantHost(member.id)

    await expect(
      withTransaction(tx =>
        findQualifyingRestore(tx, {
          userId: member.id,
          lifecycleVersion: String(secondRemoval.lifecycleVersion),
          email: member.email,
          invitationId,
        })
      )
    ).resolves.toBeNull()
    await withTransaction(async tx => {
      await expect(
        restoreRemovedMember(tx, {
          via: 'invitation',
          userId: member.id,
          restoreOperationId: pending.id,
          invitationId,
        })
      ).rejects.toMatchObject({ code: 'restore_conflict' })
      // Refused before the reset: in the same transaction the grant is still there.
      expect(await hostGrants(member.id, tx)).toBe(1)
    })
    expect(await lifecycle(member.id)).toEqual({
      lifecycle_state: 'retired',
      lifecycle_version: String(secondRemoval.lifecycleVersion),
    })
    expect((await records(member.id)).find(row => row.id === pending.id)).toMatchObject({
      status: 'pending',
    })
  })

  it('refuses an unknown team and writes nothing', async () => {
    const member = await seedLinkedUser('restore-unknown-team')
    const keptTeam = await seedTeam('restore-kept-team')
    const deletedTeam = await seedTeam('restore-deleted-team')
    await addMember(keptTeam, member.id, 'member')
    await addMember(deletedTeam, member.id, 'member')
    const removal = await retire(member, 'restore-unknown-team-removal')
    await grantHost(member.id)
    // The team is deleted after the Restore dialog loaded it.
    await testPool.query(`DELETE FROM teams WHERE id = $1::uuid`, [deletedTeam])
    const teams = [
      { teamId: keptTeam, role: 'member' as const },
      { teamId: deletedTeam, role: 'member' as const },
    ]

    const refusal = restoreRemovedMemberFromControlUi(controlUiInput(member, removal, { teams }))
    await expect(refusal).rejects.toBeInstanceOf(UserRestorationError)
    await expect(refusal).rejects.toMatchObject({ code: 'invalid_input' })
    expect(await lifecycle(member.id)).toEqual({
      lifecycle_state: 'retired',
      lifecycle_version: String(removal.lifecycleVersion),
    })
    expect(await records(member.id)).toEqual([])

    await withTransaction(async tx => {
      await expect(
        restoreRemovedMember(tx, controlUiInput(member, removal, { teams }))
      ).rejects.toMatchObject({ code: 'invalid_input' })
      // Refused before any write, in the caller's transaction too.
      expect(await hostGrants(member.id, tx)).toBe(1)
      expect(await memberships(member.id, tx)).toEqual([
        { team_id: keptTeam, role: 'member', status: 'deleted' },
      ])
    })
  })

  it('allows an empty team list', async () => {
    const member = await seedLinkedUser('restore-teamless')
    const teamId = await seedTeam('restore-teamless-team')
    await addMember(teamId, member.id, 'admin')
    const removal = await retire(member, 'restore-teamless-removal')

    const result = await restoreRemovedMemberFromControlUi(
      controlUiInput(member, removal, { teams: [] })
    )

    expect(result).toMatchObject({ userId: member.id, replayed: false })
    expect((await lifecycle(member.id))?.lifecycle_state).toBe('active')
    expect(
      await count(`SELECT 1 FROM team_members WHERE user_id = $1::uuid AND status = 'active'`, [
        member.id,
      ])
    ).toBe(0)
    expect((await events(result.operationId)).map(row => [row.resource_class, row.status])).toEqual(
      [['user_account', 'restored']]
    )
  })

  it('replays an identical Control UI request and refuses a changed one', async () => {
    const member = await seedLinkedUser('restore-replay')
    const teamId = await seedTeam('restore-replay-team')
    await addMember(teamId, member.id, 'member')
    const removal = await retire(member, 'restore-replay-removal')
    const input = controlUiInput(member, removal, {
      teams: [{ teamId, role: 'member' }],
      idempotencyKey: 'restore-replay-v1',
    })

    const first = await restoreRemovedMemberFromControlUi(input)
    const replay = await restoreRemovedMemberFromControlUi(input)

    expect(first.replayed).toBe(false)
    expect(replay).toEqual({ ...first, replayed: true })
    expect(await lifecycle(member.id)).toEqual({
      lifecycle_state: 'active',
      lifecycle_version: String(first.lifecycleVersion),
    })
    expect(await records(member.id)).toHaveLength(1)
    await expect(
      restoreRemovedMemberFromControlUi({ ...input, reason: 'a different reason' })
    ).rejects.toMatchObject({ code: 'idempotency_conflict' })
    await expect(
      restoreRemovedMemberFromControlUi({ ...input, teams: [{ teamId, role: 'admin' }] })
    ).rejects.toMatchObject({ code: 'idempotency_conflict' })
    expect(await records(member.id)).toHaveLength(1)
  })

  it('refuses an active user with not_removed and a stale version with restore_conflict', async () => {
    const active = await seedLinkedUser('restore-active')
    const activeVersion = Number((await lifecycle(active.id))!.lifecycle_version)
    // Retired first: an active row is not_removed even with a version that is stale.
    await expect(
      restoreRemovedMemberFromControlUi(
        controlUiInput(active, { operationId: randomUUID(), lifecycleVersion: activeVersion + 7 })
      )
    ).rejects.toMatchObject({ code: 'not_removed' })
    await expect(
      withTransaction(tx =>
        insertPendingInvitationRestore(tx, {
          controlAdminId: actorId,
          userId: active.id,
          reason: 'restore active fixture',
          invitationId: randomUUID(),
          teams: [],
        })
      )
    ).rejects.toMatchObject({ code: 'not_removed' })
    await expect(
      restoreRemovedMemberFromControlUi(
        controlUiInput(
          { id: randomUUID(), email: 'missing@fixture.test' },
          { operationId: randomUUID(), lifecycleVersion: 2 }
        )
      )
    ).rejects.toMatchObject({ code: 'not_found' })

    const member = await seedLinkedUser('restore-stale')
    const removal = await retire(member, 'restore-stale-removal')
    await grantHost(member.id)
    const stale = { ...removal, lifecycleVersion: removal.lifecycleVersion - 1 }

    await expect(
      restoreRemovedMemberFromControlUi(controlUiInput(member, stale))
    ).rejects.toMatchObject({ code: 'restore_conflict' })
    await withTransaction(async tx => {
      await expect(
        restoreRemovedMember(tx, controlUiInput(member, stale, { idempotencyKey: 'stale-v2' }))
      ).rejects.toMatchObject({ code: 'restore_conflict' })
      // Refused before the reset: in the same transaction the grant is still there.
      expect(await hostGrants(member.id, tx)).toBe(1)
    })
    expect(await lifecycle(member.id)).toEqual({
      lifecycle_state: 'retired',
      lifecycle_version: String(removal.lifecycleVersion),
    })
    expect(await records(member.id)).toEqual([])
  })

  it('completes a qualifying invitation restore, sparing only its invitation', async () => {
    const member = await seedLinkedUser('restore-invitation')
    const previousTeam = await seedTeam('restore-invitation-previous')
    const invitedTeam = await seedTeam('restore-invitation-invited')
    await addMember(previousTeam, member.id, 'member')
    const removal = await retire(member, 'restore-invitation-removal')
    const olderInvitation = await seedInvitation(member.email, '1 hour')
    const newerInvitation = await seedInvitation(member.email.toUpperCase())
    const reset = await testPool.query<{ id: string }>(
      `INSERT INTO invitations (email, role, status, purpose)
       VALUES ($1, 'member', 'pending', 'password_reset')
       RETURNING id::text AS id`,
      [member.email]
    )
    const pendingRecord = (invitationId: string) =>
      withTransaction(tx =>
        insertPendingInvitationRestore(tx, {
          controlAdminId: actorId,
          userId: member.id,
          reason: 'restore invitation fixture',
          invitationId,
          teams: [{ teamId: invitedTeam, role: 'member' }],
        })
      )
    // The records are written in the opposite order to the invitations, so
    // only the invitation's age can make this record the newest.
    const newer = await pendingRecord(newerInvitation)
    const older = await pendingRecord(olderInvitation)

    await expect(
      withTransaction(tx =>
        findNewestQualifyingRestore(tx, {
          userId: member.id,
          lifecycleVersion: String(removal.lifecycleVersion),
          email: member.email,
        })
      )
    ).resolves.toEqual({ id: newer.id, invitationId: newerInvitation })

    const result = await withTransaction(tx =>
      restoreRemovedMember(tx, {
        via: 'invitation',
        userId: member.id,
        restoreOperationId: newer.id,
        invitationId: newerInvitation,
      })
    )

    expect(result).toEqual({
      userId: member.id,
      operationId: newer.id,
      lifecycleVersion: removal.lifecycleVersion + 1,
      replayed: false,
    })
    expect(await lifecycle(member.id)).toEqual({
      lifecycle_state: 'active',
      lifecycle_version: String(removal.lifecycleVersion + 1),
    })
    expect(await records(member.id)).toEqual([
      expect.objectContaining({
        id: newer.id,
        status: 'completed',
        via: 'invitation',
        invitation_id: newerInvitation,
        restored_lifecycle_version: String(removal.lifecycleVersion + 1),
        retirement_operation_id: removal.operationId,
      }),
      expect.objectContaining({ id: older.id, status: 'pending' }),
    ])
    // The acceptance consumes the restore invitation; every other one is revoked.
    expect(await invitationStatus(newerInvitation)).toBe('pending')
    expect(await invitationStatus(olderInvitation)).toBe('revoked')
    expect(await invitationStatus(reset.rows[0]!.id)).toBe('revoked')
    // The invitation's acceptance writes its teams, not the restore.
    expect(await memberships(member.id)).toEqual([
      { team_id: previousTeam, role: 'member', status: 'deleted' },
    ])
    const restoreEvents = await events(newer.id)
    expect(restoreEvents.map(row => [row.resource_class, row.status, row.operator_sub])).toEqual([
      ['user_account', 'restored', actorId],
    ])
    expect(String(restoreEvents[0]!.detail_ref).split(';')).toEqual(
      expect.arrayContaining(['via:invitation', `invitation_id:${newerInvitation}`])
    )
    expect(await epochReason(member.id)).toBe('member_restored')
  })

  it('lists removed members with their previous teams', async () => {
    const current = await seedLinkedUser('list-current')
    const legacy = await seedLinkedUser('list-legacy')
    const stillActive = await seedLinkedUser('list-active')
    // Neither its email nor its name contains its id.
    const byIdOnly = await seedLinkedUser(
      'list-by-id',
      `list-by-id-${randomBytes(6).toString('hex')}@fixture.test`
    )
    expect(byIdOnly.email).not.toContain(byIdOnly.id)
    await testPool.query(`INSERT INTO profiles (user_id, display_name) VALUES ($1::uuid, $2)`, [
      current.id,
      'Listed Current',
    ])
    const adminTeam = await seedTeam('list-admin')
    const memberTeam = await seedTeam('list-member')
    const earlierTeam = await seedTeam('list-earlier')
    const doomedTeam = await seedTeam('list-doomed')
    await addMember(adminTeam, current.id, 'admin')
    await addMember(memberTeam, current.id, 'member')
    await addMember(earlierTeam, current.id, 'member')
    await addMember(doomedTeam, current.id, 'member')
    await addMember(adminTeam, legacy.id, 'member')
    await addMember(earlierTeam, legacy.id, 'member')
    await addMember(adminTeam, stillActive.id, 'member')
    // Removed from a team a week before the removal.
    for (const userId of [current.id, legacy.id]) {
      await softDeleteMember(earlierTeam, userId, actorId)
      await testPool.query(
        `UPDATE team_members SET updated_at = updated_at - interval '7 days'
          WHERE team_id = $1::uuid AND user_id = $2::uuid`,
        [earlierTeam, userId]
      )
    }
    const currentRemoval = await retire(current, 'list-current-removal')
    await testPool.query(`DELETE FROM teams WHERE id = $1::uuid`, [doomedTeam])
    const legacyRemoval = await retireAsOldCodeDid(legacy.id)
    await retire(byIdOnly, 'list-by-id-removal')

    const listed = await listRemovedMembers('')

    const ids = listed.map(item => item.id)
    expect(ids).toContain(current.id)
    expect(ids).not.toContain(stillActive.id)
    // Newest removal first.
    expect(ids.indexOf(legacy.id)).toBeGreaterThanOrEqual(0)
    expect(ids.indexOf(legacy.id)).toBeLessThan(ids.indexOf(current.id))
    const currentItem = listed.find(item => item.id === current.id)
    expect(currentItem).toEqual({
      id: current.id,
      email: current.email,
      name: 'list-current',
      displayName: 'Listed Current',
      removedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      removedByType: 'control_admin',
      lifecycleVersion: currentRemoval.lifecycleVersion,
      previousTeams: [
        { teamId: adminTeam, teamName: await teamName(adminTeam), role: 'admin' },
        { teamId: memberTeam, teamName: await teamName(memberTeam), role: 'member' },
      ],
    })
    expect(listed.find(item => item.id === legacy.id)).toMatchObject({
      lifecycleVersion: legacyRemoval.lifecycleVersion,
      previousTeams: [{ teamId: adminTeam, teamName: await teamName(adminTeam), role: 'member' }],
    })
    expect((await listRemovedMembers(current.email)).map(item => item.id)).toEqual([current.id])
    expect((await listRemovedMembers(byIdOnly.id)).map(item => item.id)).toEqual([byIdOnly.id])
  })
})
