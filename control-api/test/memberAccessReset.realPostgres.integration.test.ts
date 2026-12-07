import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { config } from '../src/config.js'
import type { DbClient } from '../src/db.js'
import { initDb, pool, withTransaction } from '../src/db.js'
import { deriveOAuthEncryptionKey } from '../src/oauth/encryption.js'
import { bootstrapSharedOAuthGrant, upsertOAuthGrant } from '../src/oauth/store.js'
import { mintDesktopSignInCode } from '../src/services/auth/oidcDesktopSignInCode.js'
import {
  type MemberAccessResetActor,
  type MemberAccessResetInput,
  revokeMemberAccessInTransaction,
} from '../src/services/directory/memberAccessReset.js'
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
const GFS_DRIVE = 'member-reset-drive'
// Every seeded member gets the same names, so a statement that loses its user
// filter would also reach the other member.
const AGENT_NAME = 'member-reset-agent'
const CONTEXT_ID = 'member-reset-context'
const RECIPE_NS = 'sandbox-recipes'
const RECIPE_NAME = 'member-reset-recipe'
const OAUTH_SERVER = 'member-reset-drive-server'
const OAUTH_CLIENT = 'member-reset-client'
const OLD_UPDATED_AT = '2020-01-01T00:00:00.000Z'

type SeededMember = {
  userId: string
  email: string
  activeTeams: Array<{ teamId: string; role: 'member' | 'admin' }>
  deletedTeamId: string
  sharedContextId: string
  approvals: {
    pending: string
    approved: string
    denied: string
    expired: string
    consumed: string
    cancelledElsewhere: string
  }
  invitations: {
    member: string
    draft: string
    reset: string
    adminDesktop: string
    accepted: string
  }
}

describeRealPostgres('revokeMemberAccessInTransaction on real PostgreSQL', () => {
  const database = `member_access_reset_${randomBytes(6).toString('hex')}`
  const actorId = randomUUID()
  const gfsResourceId = randomUUID()
  let adminPool: Pool
  let testPool: Pool
  let db: DbClient
  let corePoolConnectSpy: ReturnType<typeof vi.spyOn>

  async function seedTeam(): Promise<string> {
    const teamId = randomUUID()
    await testPool.query(`INSERT INTO teams (id, name) VALUES ($1, $2)`, [
      teamId,
      `member-reset-team-${teamId}`,
    ])
    return teamId
  }

  async function seedMember(label: string): Promise<SeededMember> {
    const userId = randomUUID()
    const email = `${label}-${userId}@fixture.test`
    await testPool.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, $3)`, [
      userId,
      email,
      label,
    ])

    const activeTeams: SeededMember['activeTeams'] = [
      { teamId: await seedTeam(), role: 'member' },
      { teamId: await seedTeam(), role: 'admin' },
    ]
    for (const team of activeTeams) {
      await testPool.query(
        `INSERT INTO team_members (team_id, user_id, role, status)
         VALUES ($1, $2::uuid, $3, 'active')`,
        [team.teamId, userId, team.role]
      )
    }
    const deletedTeamId = await seedTeam()
    await testPool.query(
      `INSERT INTO team_members (team_id, user_id, role, status, updated_at)
       VALUES ($1, $2::uuid, 'member', 'deleted', $3::timestamptz)`,
      [deletedTeamId, userId, OLD_UPDATED_AT]
    )

    await testPool.query(`INSERT INTO user_agents (user_id, agent_name) VALUES ($1::uuid, $2)`, [
      userId,
      AGENT_NAME,
    ])
    await testPool.query(`INSERT INTO user_contexts (user_id, context_id) VALUES ($1::uuid, $2)`, [
      userId,
      CONTEXT_ID,
    ])
    await testPool.query(
      `INSERT INTO user_workflow_triggers (user_id, recipe_namespace, recipe_name)
       VALUES ($1::uuid, $2, $3)`,
      [userId, RECIPE_NS, RECIPE_NAME]
    )

    await testPool.query(
      `INSERT INTO gfs_grants (drive, resource_id, subject_type, subject_id, permissions)
       VALUES ($1, $2::uuid, 'user', $3, ARRAY['write', 'read']::text[])`,
      [GFS_DRIVE, gfsResourceId, userId]
    )
    await testPool.query(
      `INSERT INTO gfs_shares (drive, resource_id, subject_type, subject_id, permissions)
       VALUES ($1, $2::uuid, 'user', $3, ARRAY['read']::text[])`,
      [GFS_DRIVE, gfsResourceId, userId]
    )

    await upsertOAuthGrant(db, KEY, {
      grantKind: 'user',
      ownerKind: 'mcpserver',
      recipeNamespace: MCP_NS,
      recipeName: OAUTH_SERVER,
      userId,
      oauthClientId: OAUTH_CLIENT,
      provider: 'google',
      accessToken: 'fixture-user-access-token',
      refreshToken: 'fixture-user-refresh-token',
    })
    const sharedContextId = `member-reset-shared-${label}-${userId}`
    const shared = await bootstrapSharedOAuthGrant(db, KEY, {
      ownerKind: 'mcpserver',
      recipeNamespace: MCP_NS,
      recipeName: OAUTH_SERVER,
      contextId: sharedContextId,
      oauthClientId: OAUTH_CLIENT,
      bootstrappedByUserId: userId,
      provider: 'google',
      accessToken: 'fixture-shared-access-token',
      refreshToken: 'fixture-shared-refresh-token',
    })
    expect(shared.inserted).toBe(true)

    // Two the reset cancels, and four terminal ones it must leave alone.
    const approval = async (
      status: string,
      cancelled: { by: string; at: string } | null = null
    ): Promise<string> => {
      const id = randomUUID()
      await testPool.query(
        `INSERT INTO workflow_approval_requests (
           id, recipe_namespace, recipe_name, expires_at, status, target_user_id,
           target_team_id, payload, idempotency_key, payload_hash, cancelled_by, cancelled_at
         ) VALUES ($1::uuid, $2, $3, NOW() + INTERVAL '1 hour', $4, $5::uuid, NULL,
                   '{}'::jsonb, $6, 'fixture-hash', $7, $8::timestamptz)`,
        [
          id,
          RECIPE_NS,
          RECIPE_NAME,
          status,
          userId,
          `fixture-idempotency-${randomUUID()}`,
          cancelled?.by ?? null,
          cancelled?.at ?? null,
        ]
      )
      return id
    }
    const approvals = {
      pending: await approval('pending'),
      approved: await approval('approved'),
      denied: await approval('denied'),
      expired: await approval('expired'),
      consumed: await approval('consumed'),
      cancelledElsewhere: await approval('cancelled', {
        by: 'workflow-recipe-delete',
        at: OLD_UPDATED_AT,
      }),
    }

    await withTransaction(tx =>
      mintDesktopSignInCode(tx, {
        userId,
        teamId: activeTeams[0].teamId,
        codeChallenge: randomBytes(32).toString('base64url'),
        registrationId: 'fixture-registration',
        configurationGeneration: 'fixture-generation',
      })
    )

    const invitedEmail = email.toUpperCase()
    const invitation = async (
      purpose: string,
      teamId: string | null,
      status: 'pending' | 'draft' | 'accepted' = 'pending'
    ): Promise<string> => {
      const result = await testPool.query<{ id: string }>(
        `INSERT INTO invitations (team_id, email, role, status, purpose)
         VALUES ($1::uuid, $2, 'member', $4, $3)
         RETURNING id::text AS id`,
        [teamId, invitedEmail, purpose, status]
      )
      return result.rows[0].id
    }
    const invitations = {
      member: await invitation('member_invitation', activeTeams[0].teamId),
      draft: await invitation('member_invitation', activeTeams[1].teamId, 'draft'),
      reset: await invitation('password_reset', null),
      adminDesktop: await invitation('admin_desktop_access', null),
      accepted: await invitation('member_invitation', activeTeams[0].teamId, 'accepted'),
    }

    return {
      userId,
      email,
      activeTeams,
      deletedTeamId,
      sharedContextId,
      approvals,
      invitations,
    }
  }

  async function resetMember(
    member: SeededMember,
    overrides: Partial<MemberAccessResetInput> = {}
  ) {
    const actor: MemberAccessResetActor = { kind: 'control_admin', controlAdminId: actorId }
    return withTransaction(async tx => {
      // The callers hold the target users row; the reset itself never locks it.
      await tx.query(`SELECT 1 FROM users WHERE id = $1::uuid FOR UPDATE`, [member.userId])
      return revokeMemberAccessInTransaction(tx, {
        userId: member.userId,
        email: member.email,
        actor,
        requestId: 'member-reset-request',
        ...overrides,
      })
    })
  }

  /** Every per-user row the reset could reach, read in a stable order. */
  async function accessSnapshot(member: SeededMember) {
    const read = async (text: string, values: unknown[]) =>
      (await testPool.query(text, values)).rows
    return {
      memberships: await read(
        `SELECT team_id::text, role, status, updated_at
           FROM team_members WHERE user_id = $1::uuid ORDER BY team_id`,
        [member.userId]
      ),
      agents: await read(`SELECT agent_name FROM user_agents WHERE user_id = $1::uuid`, [
        member.userId,
      ]),
      contexts: await read(`SELECT context_id FROM user_contexts WHERE user_id = $1::uuid`, [
        member.userId,
      ]),
      workflowGrants: await read(
        `SELECT recipe_namespace, recipe_name FROM user_workflow_triggers WHERE user_id = $1::uuid`,
        [member.userId]
      ),
      gfsGrants: await read(
        `SELECT id::text FROM gfs_grants WHERE subject_type = 'user' AND subject_id = $1`,
        [member.userId]
      ),
      gfsShares: await read(
        `SELECT id::text FROM gfs_shares WHERE subject_type = 'user' AND subject_id = $1`,
        [member.userId]
      ),
      oauthGrants: await read(
        `SELECT grant_kind, context_id FROM oauth_grants
          WHERE user_id = $1 OR bootstrapped_by_user_id = $1
          ORDER BY grant_kind`,
        [member.userId]
      ),
      approvals: await read(
        `SELECT id::text, status, cancelled_by, cancelled_at FROM workflow_approval_requests
          WHERE target_user_id = $1::uuid ORDER BY id`,
        [member.userId]
      ),
      codes: await read(`SELECT code_hash FROM oidc_desktop_sign_in_codes WHERE user_id = $1`, [
        member.userId,
      ]),
      invitations: await read(
        `SELECT id::text, purpose, status FROM invitations
          WHERE lower(email) = lower($1) ORDER BY id`,
        [member.email]
      ),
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
    await testPool.query(
      `INSERT INTO control_admin_users (id, username, password_hash, role, status)
       VALUES ($1, $2, 'real-pg-member-reset-fixture', 'admin', 'active')`,
      [actorId, `member-reset-actor-${actorId}`]
    )
    await testPool.query(
      `INSERT INTO gfs_resources (resource_id, drive, name, kind)
       VALUES ($1::uuid, $2, '/', 'directory')`,
      [gfsResourceId, GFS_DRIVE]
    )
  }, 60_000)

  afterAll(async () => {
    try {
      corePoolConnectSpy?.mockRestore()
      await endPoolAndWaitForClients(testPool)
      if (!adminPool) return
      await waitForDatabaseConnectionsToClose(adminPool, database)
      await adminPool.query(`DROP DATABASE IF EXISTS ${quoteIdent(database)}`)
    } finally {
      await adminPool?.end()
    }
  })

  it('revokes every per-user access of the member and records each revocation', async () => {
    const member = await seedMember('reset')
    // A second grantee of the same recipe: the workflow grant audit records the
    // recipe's full grantee sets, as setWorkflowGrants does.
    const coGranteeId = randomUUID()
    await testPool.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, 'co-grantee')`, [
      coGranteeId,
      `co-grantee-${coGranteeId}@fixture.test`,
    ])
    await testPool.query(
      `INSERT INTO user_workflow_triggers (user_id, recipe_namespace, recipe_name)
       VALUES ($1::uuid, $2, $3)`,
      [coGranteeId, RECIPE_NS, RECIPE_NAME]
    )
    const granteesBefore = (
      await testPool.query<{ user_id: string }>(
        `SELECT user_id::text AS user_id FROM user_workflow_triggers
          WHERE recipe_namespace = $1 AND recipe_name = $2
          ORDER BY user_id ASC`,
        [RECIPE_NS, RECIPE_NAME]
      )
    ).rows.map(row => row.user_id)
    expect(granteesBefore).toEqual(expect.arrayContaining([member.userId, coGranteeId]))

    const result = await resetMember(member)

    expect(result).toEqual({
      memberships: 2,
      hostAccess: 1,
      contexts: 1,
      workflowGrants: 1,
      gfsGrants: 1,
      gfsShares: 1,
      connectorGrants: 1,
      approvalRequests: 2,
      desktopCodes: 1,
      invitations: 3,
    })

    const after = await accessSnapshot(member)
    const membershipByTeam = new Map(
      after.memberships.map(row => [String(row.team_id), row as Record<string, unknown>])
    )
    for (const team of member.activeTeams) {
      expect(membershipByTeam.get(team.teamId)).toMatchObject({
        role: team.role,
        status: 'deleted',
      })
    }
    expect(membershipByTeam.get(member.deletedTeamId)).toMatchObject({ status: 'deleted' })
    expect((membershipByTeam.get(member.deletedTeamId)?.updated_at as Date).toISOString()).toBe(
      OLD_UPDATED_AT
    )
    expect(after.agents).toEqual([])
    expect(after.contexts).toEqual([])
    expect(after.workflowGrants).toEqual([])
    expect(after.gfsGrants).toEqual([])
    expect(after.gfsShares).toEqual([])
    expect(after.codes).toEqual([])
    // The shared grant belongs to its Context, not to the member who bootstrapped it.
    expect(after.oauthGrants).toEqual([
      { grant_kind: 'shared', context_id: member.sharedContextId },
    ])
    const approvalById = new Map(
      after.approvals.map(row => [String(row.id), row as Record<string, unknown>])
    )
    for (const id of [member.approvals.pending, member.approvals.approved]) {
      expect(approvalById.get(id)).toMatchObject({
        status: 'cancelled',
        cancelled_by: 'member-removed',
      })
      expect(approvalById.get(id)?.cancelled_at).toBeInstanceOf(Date)
    }
    for (const status of ['denied', 'expired', 'consumed'] as const) {
      expect(approvalById.get(member.approvals[status])).toMatchObject({
        status,
        cancelled_by: null,
        cancelled_at: null,
      })
    }
    const cancelledElsewhere = approvalById.get(member.approvals.cancelledElsewhere)
    expect(cancelledElsewhere).toMatchObject({
      status: 'cancelled',
      cancelled_by: 'workflow-recipe-delete',
    })
    expect((cancelledElsewhere?.cancelled_at as Date).toISOString()).toBe(OLD_UPDATED_AT)
    const invitationStatus = new Map(
      after.invitations.map(row => [String(row.id), String(row.status)])
    )
    expect(invitationStatus.get(member.invitations.member)).toBe('revoked')
    expect(invitationStatus.get(member.invitations.draft)).toBe('revoked')
    expect(invitationStatus.get(member.invitations.reset)).toBe('revoked')
    expect(invitationStatus.get(member.invitations.adminDesktop)).toBe('pending')
    expect(invitationStatus.get(member.invitations.accepted)).toBe('accepted')

    const events = await testPool.query<{
      action: string
      operation_id: string
      operator_sub: string
      request_id: string | null
      target_ref: string
      team_id: string | null
      namespace: string | null
      source_audit_ref: string | null
      resource_class: string
      status: string
      detail_ref: string | null
      count: string | null
    }>(
      `SELECT action,
              operation_id::text AS operation_id,
              operator_sub,
              request_id,
              target_ref,
              team_id,
              namespace,
              source_audit_ref,
              payload_metadata->>'resource_class' AS resource_class,
              payload_metadata->>'status' AS status,
              payload_metadata->>'detail_ref' AS detail_ref,
              payload_metadata->>'count' AS count
         FROM administrative_events
        WHERE target_user_id = $1::uuid
        ORDER BY ingest_sequence ASC`,
      [member.userId]
    )
    expect(events.rows).toHaveLength(8)
    const operationIds = new Set(events.rows.map(row => row.operation_id))
    expect(operationIds.size).toBe(1)
    const [operationId] = [...operationIds]
    for (const event of events.rows) {
      expect(event).toMatchObject({
        action: 'permission_revoke',
        operator_sub: actorId,
        request_id: 'member-reset-request',
      })
    }

    const triggerAudit = await testPool.query(
      `SELECT operator_user_id::text AS operator_user_id, action, recipe_namespace, recipe_name,
              payload_json->'before' AS before,
              payload_json->'after' AS after,
              payload_json->>'administrative_operation_id' AS operation_id
         FROM trigger_grants_audit
        WHERE target_user_id = $1::uuid`,
      [member.userId]
    )
    expect(triggerAudit.rows).toEqual([
      {
        operator_user_id: actorId,
        action: 'revoke',
        recipe_namespace: RECIPE_NS,
        recipe_name: RECIPE_NAME,
        before: granteesBefore,
        after: granteesBefore.filter(id => id !== member.userId),
        operation_id: operationId,
      },
    ])
    expect(triggerAudit.rows[0].after).toContain(coGranteeId)

    const gfsAudit = await testPool.query<{ id: string; op: string }>(
      `SELECT sequence_no::text AS id, op, gfs_uri, outcome, request_id,
              actor_on_behalf_of, desktop_user_id::text AS desktop_user_id, authority_source
         FROM gfs_audit
        WHERE subject = $1
        ORDER BY sequence_no ASC`,
      [`user:${member.userId}`]
    )
    expect(gfsAudit.rows).toEqual([
      {
        id: expect.any(String),
        op: 'grant.delete',
        gfs_uri: `gfs://${GFS_DRIVE}/${gfsResourceId}`,
        outcome: 'allowed',
        request_id: 'member-reset-request',
        // A Control admin acts as the operator, as on the Control UI GFS routes.
        actor_on_behalf_of: 'operator:',
        desktop_user_id: null,
        authority_source: null,
      },
      {
        id: expect.any(String),
        op: 'share.delete',
        gfs_uri: `gfs://${GFS_DRIVE}/${gfsResourceId}`,
        outcome: 'allowed',
        request_id: 'member-reset-request',
        // A Control admin acts as the operator, as on the Control UI GFS routes.
        actor_on_behalf_of: 'operator:',
        desktop_user_id: null,
        authority_source: null,
      },
    ])
    const grantAuditId = gfsAudit.rows[0].id
    const shareAuditId = gfsAudit.rows[1].id
    const byRefAndClass = (
      a: { target_ref: string; resource_class: string },
      b: { target_ref: string; resource_class: string }
    ) =>
      a.target_ref.localeCompare(b.target_ref) || a.resource_class.localeCompare(b.resource_class)

    const summary = events.rows
      .map(event => ({
        resource_class: event.resource_class,
        target_ref: event.target_ref,
        team_id: event.team_id,
        namespace: event.namespace,
        source_audit_ref: event.source_audit_ref,
        status: event.status,
        detail_ref: event.detail_ref,
        count: event.count,
      }))
      .sort(byRefAndClass)
    const expected = [
      ...member.activeTeams.map(team => ({
        resource_class: 'team_membership',
        target_ref: `team_membership:${team.teamId}:role:${team.role}`,
        team_id: team.teamId,
        namespace: null,
        source_audit_ref: null,
        status: 'membership_removed',
      })),
      {
        resource_class: 'agent_access',
        target_ref: `agent:${AGENT_NAME}`,
        team_id: null,
        namespace: null,
        source_audit_ref: null,
        status: 'revoked',
      },
      {
        resource_class: 'context_access',
        target_ref: `context:${CONTEXT_ID}`,
        team_id: null,
        namespace: null,
        source_audit_ref: null,
        status: 'revoked',
      },
      {
        resource_class: 'workflow_trigger_access',
        target_ref: `workflow_recipe:${RECIPE_NS}/${RECIPE_NAME}`,
        team_id: null,
        namespace: RECIPE_NS,
        source_audit_ref: `trigger_grants_audit:operation:${operationId}:action:revoke`,
        status: 'revoked',
      },
      {
        resource_class: 'gfs_folder_grant',
        target_ref: `gfs://${GFS_DRIVE}/${gfsResourceId}`,
        team_id: null,
        namespace: null,
        source_audit_ref: `gfs_audit:${grantAuditId}`,
        status: 'grant_revoked',
        // Seeded as ['write', 'read']: sorted, de-duplicated bits and their count.
        detail_ref: 'gfs_permissions/read.write',
        count: '2',
      },
      {
        resource_class: 'gfs_share',
        target_ref: `gfs://${GFS_DRIVE}/${gfsResourceId}`,
        team_id: null,
        namespace: null,
        source_audit_ref: `gfs_audit:${shareAuditId}`,
        status: 'share_revoked',
        detail_ref: 'gfs_permissions/read',
        count: '1',
      },
      {
        resource_class: 'connector_access',
        target_ref: `mcpserver:${MCP_NS}/${OAUTH_SERVER}`,
        team_id: null,
        namespace: null,
        source_audit_ref: null,
        status: 'revoked',
      },
    ]
      .map(event => ({ detail_ref: null, count: null, ...event }))
      .sort(byRefAndClass)
    expect(summary).toEqual(expected)
  })

  it('spares keepInvitationId', async () => {
    const member = await seedMember('keep')

    const result = await resetMember(member, { keepInvitationId: member.invitations.member })

    expect(result.invitations).toBe(2)
    expect(result.memberships).toBe(2)
    const after = await accessSnapshot(member)
    const invitationStatus = new Map(
      after.invitations.map(row => [String(row.id), String(row.status)])
    )
    expect(invitationStatus.get(member.invitations.member)).toBe('pending')
    expect(invitationStatus.get(member.invitations.draft)).toBe('revoked')
    expect(invitationStatus.get(member.invitations.reset)).toBe('revoked')
    expect(invitationStatus.get(member.invitations.adminDesktop)).toBe('pending')
  })

  it('touches no other user', async () => {
    const target = await seedMember('target')
    const other = await seedMember('other')
    const otherBefore = await accessSnapshot(other)

    const result = await resetMember(target)

    // The reset ran for the target.
    expect(result.memberships).toBe(2)
    expect(result.gfsGrants).toBe(1)
    expect((await accessSnapshot(target)).agents).toEqual([])
    // Nothing of the other member changed.
    expect(await accessSnapshot(other)).toEqual(otherBefore)
    const otherEvents = await testPool.query(
      `SELECT 1 FROM administrative_events WHERE target_user_id = $1::uuid`,
      [other.userId]
    )
    expect(otherEvents.rowCount).toBe(0)
  })

  it('matches GFS subjects and connector grants when the caller passes an upper-case id', async () => {
    const member = await seedMember('upper-case')

    const result = await resetMember(member, { userId: member.userId.toUpperCase() })

    expect(result).toMatchObject({ gfsGrants: 1, gfsShares: 1, connectorGrants: 1, memberships: 2 })
    const after = await accessSnapshot(member)
    expect(after.gfsGrants).toEqual([])
    expect(after.gfsShares).toEqual([])
    expect(after.oauthGrants).toEqual([
      { grant_kind: 'shared', context_id: member.sharedContextId },
    ])
    const gfsAudit = await testPool.query(`SELECT op FROM gfs_audit WHERE subject = $1`, [
      `user:${member.userId}`,
    ])
    expect(gfsAudit.rowCount).toBe(2)
    const subjects = await testPool.query<{ target_human_sub: string }>(
      `SELECT DISTINCT target_human_sub FROM administrative_events WHERE target_user_id = $1::uuid`,
      [member.userId]
    )
    expect(subjects.rows).toEqual([{ target_human_sub: member.userId }])
  })

  it('records a team admin reset against the Desktop actor', async () => {
    const teamAdminId = randomUUID()
    await testPool.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, 'team-admin')`, [
      teamAdminId,
      `team-admin-${teamAdminId}@fixture.test`,
    ])
    const member = await seedMember('team-admin-target')

    await resetMember(member, {
      actor: { kind: 'platform_user', desktopUserId: teamAdminId },
    })

    const gfsAudit = await testPool.query(
      `SELECT op, actor_on_behalf_of, desktop_user_id::text AS desktop_user_id, authority_source
         FROM gfs_audit
        WHERE subject = $1
        ORDER BY sequence_no ASC`,
      [`user:${member.userId}`]
    )
    expect(gfsAudit.rows).toEqual([
      {
        op: 'grant.delete',
        actor_on_behalf_of: null,
        desktop_user_id: teamAdminId,
        authority_source: 'user-session',
      },
      {
        op: 'share.delete',
        actor_on_behalf_of: null,
        desktop_user_id: teamAdminId,
        authority_source: 'user-session',
      },
    ])
    const events = await testPool.query<{ operator_sub: string }>(
      `SELECT operator_sub FROM administrative_events WHERE target_user_id = $1::uuid`,
      [member.userId]
    )
    expect(events.rows).toHaveLength(8)
    expect(new Set(events.rows.map(row => row.operator_sub))).toEqual(new Set([teamAdminId]))
  })
})
