import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { config } from '../../src/config.js'
import { withTransaction } from '../../src/db.js'
import { deriveOAuthEncryptionKey } from '../../src/oauth/encryption.js'
import { bootstrapSharedOAuthGrant, upsertOAuthGrant } from '../../src/oauth/store.js'
import {
  hashDesktopSignInCode,
  mintDesktopSignInCode,
  s256Challenge,
} from '../../src/services/auth/oidcDesktopSignInCode.js'
import { createUserSession } from '../../src/services/auth/userSessionService.js'

/**
 * Members with one row of everything a member can be given, for the suites that
 * remove one of them. Every member gets the same Host, Context, recipe, GFS
 * resource and connector, so a statement that loses its user filter also reaches
 * the other member.
 */

const OAUTH_KEY = deriveOAuthEncryptionKey(config.oauthEncryptionKey)
export const MCP_NAMESPACE = config.mcpServersNamespace
export const CONNECTOR_SERVER = 'member-access-connector'
const CONNECTOR_CLIENT = 'member-access-client'
export const HOST_NAME = 'member-access-host'
export const CONTEXT_ID = 'member-access-context'
export const RECIPE_NAMESPACE = 'sandbox-recipes'
export const RECIPE_NAME = 'member-access-recipe'
export const GFS_DRIVE = 'member-access-drive'
export const OLD_TIMESTAMP = '2020-01-01T00:00:00.000Z'
export const DESKTOP_REGISTRATION_ID = 'fixture-registration'
export const DESKTOP_CONFIGURATION_GENERATION = 'fixture-generation'

const OIDC_CONNECTION_ID = 'member-access-connection'
const OIDC_ISSUER = 'https://issuer.example.test'

/** What removing the member leaves behind: a retired row, or no row at all. */
export type RemovalOutcome = 'retired' | 'deleted'

export type FixtureUser = { id: string; email: string }

export type MemberWithAccess = FixtureUser & {
  /** The role in each team the member is active in. */
  roles: Map<string, 'admin' | 'inviter' | 'member'>
  /** A team the member had already left. */
  leftTeamId: string
  sharedConnectorContextId: string
  desktopCode: { code: string; codeVerifier: string }
  sessionToken: string
  approvals: Record<
    'pending' | 'approved' | 'denied' | 'expired' | 'consumed' | 'cancelled',
    string
  >
  invitations: Record<'pending' | 'draft' | 'reset' | 'adminDesktop' | 'accepted', string>
}

export function createMemberAccessFixture(getPool: () => Pool) {
  const gfsResourceId = randomUUID()
  const db = {
    query: (text: string, values?: unknown[]) => getPool().query(text, values),
  }

  /** The rows every member of the fixture shares. */
  async function seedShared(): Promise<void> {
    await db.query(`INSERT INTO oidc_connections (id, issuer, client_id) VALUES ($1, $2, $3)`, [
      OIDC_CONNECTION_ID,
      OIDC_ISSUER,
      'fixture-client',
    ])
    await db.query(
      `INSERT INTO gfs_resources (resource_id, drive, name, kind)
       VALUES ($1::uuid, $2, '/', 'directory')`,
      [gfsResourceId, GFS_DRIVE]
    )
  }

  async function seedControlAdmin(label: string): Promise<FixtureUser & { username: string }> {
    const id = randomUUID()
    const username = `${label}-${id.slice(0, 8)}`
    const email = `${username}@fixture.test`
    await db.query(
      `INSERT INTO control_admin_users
         (id, username, email, password_hash, role, status, session_version)
       VALUES ($1, $2, $3, 'member-access-fixture-hash', 'admin', 'active', 1)`,
      [id, username, email]
    )
    return { id, email, username }
  }

  /** A user with an OIDC link is kept as a retired row; one without is deleted. */
  async function seedUser(label: string, outcome: RemovalOutcome): Promise<FixtureUser> {
    const id = randomUUID()
    const email = `${label}-${id}@fixture.test`
    await db.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, $3)`, [id, email, label])
    if (outcome === 'retired') {
      await db.query(
        `INSERT INTO user_oidc_links (connection_id, issuer, subject, user_id)
         VALUES ($1, $2, $3, $4::uuid)`,
        [OIDC_CONNECTION_ID, OIDC_ISSUER, `subject-${id}`, id]
      )
    }
    return { id, email }
  }

  async function seedTeam(label: string): Promise<string> {
    const id = randomUUID()
    await db.query(`INSERT INTO teams (id, name) VALUES ($1, $2)`, [id, `${label}-${id}`])
    return id
  }

  async function addMembership(
    teamId: string,
    userId: string,
    role: 'admin' | 'inviter' | 'member',
    status: 'active' | 'deleted' = 'active'
  ): Promise<void> {
    await db.query(
      `INSERT INTO team_members (team_id, user_id, role, status, updated_at)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5::timestamptz)`,
      [teamId, userId, role, status, OLD_TIMESTAMP]
    )
  }

  async function grantWorkflow(userId: string, recipeName = RECIPE_NAME): Promise<void> {
    await db.query(
      `INSERT INTO user_workflow_triggers (user_id, recipe_namespace, recipe_name)
       VALUES ($1::uuid, $2, $3)`,
      [userId, RECIPE_NAMESPACE, recipeName]
    )
  }

  async function grantHost(userId: string, hostName = HOST_NAME): Promise<void> {
    await db.query(`INSERT INTO user_agents (user_id, agent_name) VALUES ($1::uuid, $2)`, [
      userId,
      hostName,
    ])
  }

  async function grantContext(userId: string): Promise<void> {
    await db.query(`INSERT INTO user_contexts (user_id, context_id) VALUES ($1::uuid, $2)`, [
      userId,
      CONTEXT_ID,
    ])
  }

  async function grantGfs(
    table: 'gfs_grants' | 'gfs_shares',
    userId: string,
    permissions: string[]
  ): Promise<string> {
    const { rows } = await db.query(
      `INSERT INTO ${table} (drive, resource_id, subject_type, subject_id, permissions)
       VALUES ($1, $2::uuid, 'user', $3, $4::text[])
       RETURNING id::text AS id`,
      [GFS_DRIVE, gfsResourceId, userId, permissions]
    )
    return (rows[0] as { id: string }).id
  }

  async function connectPersonally(userId: string, serverName = CONNECTOR_SERVER): Promise<void> {
    await upsertOAuthGrant(db, OAUTH_KEY, {
      grantKind: 'user',
      ownerKind: 'mcpserver',
      recipeNamespace: MCP_NAMESPACE,
      recipeName: serverName,
      userId,
      oauthClientId: CONNECTOR_CLIENT,
      provider: 'google',
      accessToken: 'fixture-user-access-token',
      refreshToken: 'fixture-user-refresh-token',
    })
  }

  /** A connector the member set up for a whole Context. */
  async function connectForContext(userId: string): Promise<string> {
    const contextId = `member-access-shared-${userId}`
    const shared = await bootstrapSharedOAuthGrant(db, OAUTH_KEY, {
      ownerKind: 'mcpserver',
      recipeNamespace: MCP_NAMESPACE,
      recipeName: CONNECTOR_SERVER,
      contextId,
      oauthClientId: CONNECTOR_CLIENT,
      bootstrappedByUserId: userId,
      provider: 'google',
      accessToken: 'fixture-shared-access-token',
      refreshToken: 'fixture-shared-refresh-token',
    })
    if (!shared.inserted) throw new Error('the shared connector was not written')
    return contextId
  }

  async function requestApproval(userId: string, status: string): Promise<string> {
    const id = randomUUID()
    const cancelled = status === 'cancelled'
    await db.query(
      `INSERT INTO workflow_approval_requests (
         id, recipe_namespace, recipe_name, expires_at, status, target_user_id,
         payload, idempotency_key, payload_hash, cancelled_by, cancelled_at
       ) VALUES ($1::uuid, $2, $3, NOW() + INTERVAL '1 hour', $4, $5::uuid,
                 '{}'::jsonb, $6, 'fixture-hash', $7, $8::timestamptz)`,
      [
        id,
        RECIPE_NAMESPACE,
        RECIPE_NAME,
        status,
        userId,
        `fixture-idempotency-${id}`,
        cancelled ? 'workflow-recipe-delete' : null,
        cancelled ? OLD_TIMESTAMP : null,
      ]
    )
    return id
  }

  async function mintDesktopCode(userId: string, teamId: string | null) {
    const codeVerifier = randomBytes(32).toString('base64url')
    const { code } = await withTransaction(tx =>
      mintDesktopSignInCode(tx, {
        userId,
        teamId,
        codeChallenge: s256Challenge(codeVerifier),
        registrationId: DESKTOP_REGISTRATION_ID,
        configurationGeneration: DESKTOP_CONFIGURATION_GENERATION,
      })
    )
    return { code, codeVerifier }
  }

  /** A sign-in code of the member that expired this long ago, and its hash. */
  async function mintExpiredDesktopCode(userId: string, ago: string): Promise<string> {
    const { code } = await mintDesktopCode(userId, null)
    const hash = hashDesktopSignInCode(code)
    await db.query(
      `UPDATE oidc_desktop_sign_in_codes SET expires_at = now() - $2::interval
        WHERE code_hash = $1`,
      [hash, ago]
    )
    return hash
  }

  async function invite(
    email: string,
    input: {
      purpose: 'member_invitation' | 'password_reset' | 'admin_desktop_access'
      status?: 'draft' | 'pending' | 'accepted'
      teamId?: string | null
      acceptedUserId?: string | null
    }
  ): Promise<string> {
    const { rows } = await db.query(
      `INSERT INTO invitations (team_id, email, role, status, purpose, accepted_user_id)
       VALUES ($1::uuid, $2, 'member', $3, $4, $5::uuid)
       RETURNING id::text AS id`,
      [
        input.teamId ?? null,
        email,
        input.status ?? 'pending',
        input.purpose,
        input.acceptedUserId ?? null,
      ]
    )
    return (rows[0] as { id: string }).id
  }

  /** A member with everything, active in the given teams. */
  async function seedMember(
    label: string,
    outcome: RemovalOutcome,
    teams: { admin: string; member: string; left: string }
  ): Promise<MemberWithAccess> {
    const user = await seedUser(label, outcome)
    await addMembership(teams.admin, user.id, 'admin')
    await addMembership(teams.member, user.id, 'member')
    await addMembership(teams.left, user.id, 'member', 'deleted')
    await grantHost(user.id)
    await grantContext(user.id)
    await grantWorkflow(user.id)
    await grantGfs('gfs_grants', user.id, ['write', 'read'])
    await grantGfs('gfs_shares', user.id, ['read'])
    await connectPersonally(user.id)
    const sharedConnectorContextId = await connectForContext(user.id)
    const approvals = {
      pending: await requestApproval(user.id, 'pending'),
      approved: await requestApproval(user.id, 'approved'),
      denied: await requestApproval(user.id, 'denied'),
      expired: await requestApproval(user.id, 'expired'),
      consumed: await requestApproval(user.id, 'consumed'),
      cancelled: await requestApproval(user.id, 'cancelled'),
    }
    const desktopCode = await mintDesktopCode(user.id, teams.member)
    // The invited address differs from the account's in its capitals only.
    const invited = user.email.toUpperCase()
    const invitations = {
      pending: await invite(invited, { purpose: 'member_invitation', teamId: teams.left }),
      draft: await invite(invited, {
        purpose: 'member_invitation',
        status: 'draft',
        teamId: teams.member,
      }),
      reset: await invite(invited, { purpose: 'password_reset' }),
      adminDesktop: await invite(invited, { purpose: 'admin_desktop_access' }),
      accepted: await invite(invited, {
        purpose: 'member_invitation',
        status: 'accepted',
        teamId: teams.member,
        acceptedUserId: user.id,
      }),
    }
    const session = await createUserSession({
      userId: user.id,
      email: user.email,
      authenticationMethods: ['oidc'],
    })
    return {
      ...user,
      roles: new Map([
        [teams.admin, 'admin'],
        [teams.member, 'member'],
      ]),
      leftTeamId: teams.left,
      sharedConnectorContextId,
      desktopCode,
      sessionToken: session.token,
      approvals,
      invitations,
    }
  }

  /** Every row that names the user, whole, in a stable order. */
  async function snapshot(user: FixtureUser) {
    const read = async (table: string, where: string, values: unknown[]) =>
      (
        await db.query(
          `SELECT to_jsonb(row_data) AS row FROM ${table} row_data
            WHERE ${where} ORDER BY to_jsonb(row_data)::text`,
          values
        )
      ).rows.map(result => (result as { row: Record<string, unknown> }).row)
    return {
      users: await read('users', 'id = $1::uuid', [user.id]),
      memberships: await read('team_members', 'user_id = $1::uuid', [user.id]),
      hosts: await read('user_agents', 'user_id = $1::uuid', [user.id]),
      contexts: await read('user_contexts', 'user_id = $1::uuid', [user.id]),
      workflowGrants: await read('user_workflow_triggers', 'user_id = $1::uuid', [user.id]),
      gfsGrants: await read('gfs_grants', `subject_type = 'user' AND subject_id = $1`, [user.id]),
      gfsShares: await read('gfs_shares', `subject_type = 'user' AND subject_id = $1`, [user.id]),
      connectors: await read('oauth_grants', 'user_id = $1 OR bootstrapped_by_user_id = $1', [
        user.id,
      ]),
      approvals: await read('workflow_approval_requests', 'target_user_id = $1::uuid', [user.id]),
      desktopCodes: await read('oidc_desktop_sign_in_codes', 'user_id = $1::uuid', [user.id]),
      invitations: await read('invitations', 'lower(email) = lower($1)', [user.email]),
      sessions: await read('external_user_sessions', 'user_id = $1::uuid', [user.id]),
      sessionEpochs: await read('external_user_session_security_epochs', 'user_id = $1::uuid', [
        user.id,
      ]),
      events: await read('administrative_events', 'target_user_id = $1::uuid', [user.id]),
      gfsAudit: await read('gfs_audit', 'subject = $1', [`user:${user.id}`]),
      workflowAudit: await read(
        'trigger_grants_audit',
        `target_user_id = $1::uuid OR payload_json->'before' ? $1::text`,
        [user.id]
      ),
      removals: await read('desktop_user_retirement_operations', 'target_user_id = $1::uuid', [
        user.id,
      ]),
    }
  }

  return {
    gfsResourceId,
    seedShared,
    seedControlAdmin,
    seedUser,
    seedTeam,
    addMembership,
    grantWorkflow,
    grantHost,
    grantContext,
    grantGfs,
    connectPersonally,
    requestApproval,
    mintDesktopCode,
    mintExpiredDesktopCode,
    invite,
    seedMember,
    snapshot,
  }
}

export type MemberAccessFixture = ReturnType<typeof createMemberAccessFixture>
export type MemberAccessSnapshot = Awaited<ReturnType<MemberAccessFixture['snapshot']>>
