import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import {
  type DbClient,
  type DbTransactionClient,
  initDb,
  pool,
  withTransaction,
} from '../src/db.js'
import type { PinnedFetchOptions } from '../src/http/pinnedFetch.js'
import { rootLogger } from '../src/observability/logger.js'
import type { OidcProviderConfiguration } from '../src/oidc/configuration.js'
import type { VerifiedOidcIdentityProof } from '../src/oidc/protocol.js'
import type { EffectiveUserAccessPolicy } from '../src/services/access/userAccessPolicy.js'
import { authenticateExternalUserSession } from '../src/services/auth/externalSessionAuthentication.js'
import { issueExternalUserSession } from '../src/services/auth/externalSessionIssuance.js'
import { OidcRestoreWithdrawnError } from '../src/services/auth/oidcAccountResolution.js'
import { s256Challenge } from '../src/services/auth/oidcDesktopSignInCode.js'
import { redeemDesktopSignInCode } from '../src/services/auth/oidcDesktopSignInRedeem.js'
import {
  type OidcMemberSignInResult,
  signInOidcMember,
} from '../src/services/auth/oidcMemberSignIn.js'
import { createUserSession } from '../src/services/auth/userSessionService.js'
import {
  createInvitationForTeams,
  restoreRemovedMemberFromControlUi,
  retireDesktopUser,
} from '../src/services/directory/index.js'
import { insertInvitationForTeams } from '../src/services/directory/invitationStore.js'
import type { TeamRole } from '../src/services/directory/types.js'
import { verifyExternalSessionToken } from '../src/utils/auth/externalSessionAuthToken.js'
import {
  type FakeIdTokenClaims,
  OIDC_MEMBER_SIGN_IN_FAKE_PUBLIC_IP,
  type OidcMemberSignInFakeProvider,
  createOidcMemberSignInFakeProvider,
  oidcMemberSignInFakeTransport,
} from './helpers/oidcMemberSignInFakeProvider.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.js'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

/**
 * A provider sign-in completes a restore a Control admin confirmed (spec
 * §5.6): from the restore invitation's link, or from a plain sign-in with a
 * mailbox proof. The member comes back on the same row, at a new
 * lifecycle_version, with only the restore invitation's teams. Every statement
 * the app runs goes through a pool whose connections start as
 * `control_api_runtime`, so the grants are part of what is proved. Fixtures
 * and reads use the owner pool; removals and confirmed re-invites go through
 * the directory's own services.
 */

const holder = vi.hoisted(() => ({ pool: null as unknown as Pool }))
const network = vi.hoisted(() => ({ lookup: vi.fn(), transport: vi.fn() }))
const mailer = vi.hoisted(() => ({ registerAndSendInvitation: vi.fn() }))

vi.mock('node:dns/promises', () => ({ lookup: () => network.lookup() }))

vi.mock('../src/http/pinnedFetch.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/http/pinnedFetch.js')>()
  return {
    ...actual,
    pinnedFetch: (url: string, field: string, options: PinnedFetchOptions = {}) =>
      actual.pinnedFetch(url, field, { ...options, transport: input => network.transport(input) }),
  }
})

// A confirmed re-invite sends its email through the hub; nothing leaves the test.
vi.mock('../src/services/invitationFlowRegistrationService.js', () => mailer)

// Member sign-in's default transaction runner and the directory services use
// the module-level pool; point it at this suite's runtime pool.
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

beforeEach(() => {
  network.lookup
    .mockReset()
    .mockResolvedValue([{ address: OIDC_MEMBER_SIGN_IN_FAKE_PUBLIC_IP, family: 4 }])
  network.transport.mockReset().mockImplementation(input => oidcMemberSignInFakeTransport(input))
  mailer.registerAndSendInvitation.mockReset().mockResolvedValue(undefined)
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

const ENTRA_TENANT_ID = '6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f'
const ENTRA_ISSUER = `https://login.microsoftonline.com/${ENTRA_TENANT_ID}/v2.0`
const MEMBER_ROLE = 'Evenfire.Member'
const CODE_VERIFIER = 'fixture-oidc-restore-verifier-'.padEnd(43, 'v')

const WATCHED_TABLES = [
  'users',
  'profiles',
  'user_oidc_links',
  'team_members',
  'invitations',
  'external_user_sessions',
  'user_restoration_operations',
]

const sessionPolicy: EffectiveUserAccessPolicy = Object.freeze({
  policyVersion: '1',
  policyRevision: 'oidc-member-restore-fixture',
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

type TransactionRunner = <T>(work: (db: DbTransactionClient) => Promise<T>) => Promise<T>
type Member = { id: string; email: string }
type TeamGrant = { teamId: string; role: TeamRole }
type Membership = { team_id: string; role: string; status: string }
type Completion = Parameters<typeof signInOidcMember>[0]['completion']

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function quoteIdent(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

function uniqueLabel(label: string): string {
  return `${label}-${randomBytes(4).toString('hex')}`
}

function byTeam(rows: Membership[]): Membership[] {
  return [...rows].sort((a, b) => a.team_id.localeCompare(b.team_id))
}

function signedIn(result: OidcMemberSignInResult) {
  if (result.status === 'refused') {
    throw new Error(`expected signed_in, got refused: ${result.reason}`)
  }
  if (result.status !== 'signed_in') throw new Error(`expected signed_in, got ${result.status}`)
  return result
}

describeRealPostgres('OIDC sign-in completes a confirmed restore on real PostgreSQL', () => {
  const database = `oidc_member_restore_${randomBytes(6).toString('hex')}`
  const actorId = randomUUID()
  let adminPool: Pool
  /** The database owner: schema, fixtures and every read a test makes. */
  let testPool: Pool
  /** `control_api_runtime`: every statement the app runs. */
  let runtimePool: Pool
  let defaultFake: OidcMemberSignInFakeProvider

  // The mocked db.js transaction: it runs on holder.pool, the runtime pool.
  const committed: TransactionRunner = work => withTransaction(work)

  function entraFake(
    registrationId: string,
    env: Record<string, string | undefined> = {}
  ): OidcMemberSignInFakeProvider {
    return createOidcMemberSignInFakeProvider({
      issuer: ENTRA_ISSUER,
      memberSignInEnv: {
        CONTROL_API_OIDC_REGISTRATION_ID: registrationId,
        CONTROL_API_OIDC_TENANT_ID: ENTRA_TENANT_ID,
        ...env,
      },
    })
  }

  /** A provider whose connection record no other test writes. */
  function unseededFake(registrationId: string): OidcMemberSignInFakeProvider {
    return createOidcMemberSignInFakeProvider({
      memberSignInEnv: { CONTROL_API_OIDC_REGISTRATION_ID: registrationId },
    })
  }

  function policyOf(fake: OidcMemberSignInFakeProvider) {
    const policy = fake.provider.memberSignIn
    if (!policy) throw new Error('fake provider has member sign-in switched off')
    return policy
  }

  function signIn(
    fake: OidcMemberSignInFakeProvider,
    proof: VerifiedOidcIdentityProof,
    options: { transaction?: TransactionRunner; completion?: Completion } = {}
  ): Promise<OidcMemberSignInResult> {
    return signInOidcMember(
      {
        proof,
        provider: fake.provider,
        policy: policyOf(fake),
        completion: options.completion ?? { kind: 'session', contract: 'v2', sessionPolicy },
      },
      { transaction: options.transaction ?? committed }
    )
  }

  /** A real proof from the fake provider, as an invitation attempt's claim would carry it. */
  async function invitationProof(
    fake: OidcMemberSignInFakeProvider,
    claims: FakeIdTokenClaims,
    invitation: { invitationId: string; invitedEmail: string }
  ): Promise<VerifiedOidcIdentityProof> {
    const proof = await fake.signIn(claims)
    // The context carries the invited address lower-cased, as its schema requires.
    return {
      ...proof,
      signInContext: {
        kind: 'invitation',
        invitationId: invitation.invitationId,
        invitedEmail: invitation.invitedEmail.toLowerCase(),
      },
    }
  }

  async function seedConnection(provider: OidcProviderConfiguration): Promise<void> {
    await testPool.query(
      `INSERT INTO oidc_connections (id, issuer, client_id) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING`,
      [provider.registrationId, provider.issuer, provider.clientId]
    )
  }

  async function seedMember(label: string, email?: string): Promise<Member> {
    const id = randomUUID()
    const address = email ?? `${uniqueLabel(label)}@fixture.test`
    await testPool.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, 'Removed Member')`, [
      id,
      address,
    ])
    return { id, email: address }
  }

  async function seedLink(
    provider: OidcProviderConfiguration,
    subject: string,
    userId: string
  ): Promise<void> {
    await seedConnection(provider)
    await testPool.query(
      `INSERT INTO user_oidc_links (connection_id, issuer, subject, user_id)
       VALUES ($1, $2, $3, $4::uuid)`,
      [provider.registrationId, provider.issuer, subject, userId]
    )
  }

  async function seedTeam(label: string): Promise<string> {
    const id = randomUUID()
    await testPool.query(`INSERT INTO teams (id, name) VALUES ($1, $2)`, [id, uniqueLabel(label)])
    return id
  }

  async function addMember(teamId: string, userId: string, role: TeamRole): Promise<void> {
    await testPool.query(
      `INSERT INTO team_members (team_id, user_id, role, status)
       VALUES ($1::uuid, $2::uuid, $3, 'active')`,
      [teamId, userId, role]
    )
  }

  /**
   * The product's removal, which keeps a retired row and resets access. An
   * unlinked member's row is kept as it is with member sign-in configured.
   * Returns the retired row's lifecycle_version.
   */
  async function remove(member: Member): Promise<number> {
    const result = await retireDesktopUser(
      { kind: 'control_admin', controlAdminId: actorId },
      member.id,
      'oidc member restore fixture removal',
      uniqueLabel('oidc-restore-removal-key'),
      uniqueLabel('oidc-restore-removal-request'),
      { retainWithoutLinkHistory: true }
    )
    expect(result).toMatchObject({ id: member.id, outcome: 'retired', replayed: false })
    return Number(result.lifecycleVersion)
  }

  /** The Control admin's confirmed re-invite (spec §5.5): an invitation and a pending record. */
  async function restoreInvitation(
    member: Member,
    teams: TeamGrant[],
    confirmingAdminId: string = actorId
  ): Promise<string> {
    const created = (await createInvitationForTeams({
      inviteeName: 'Restored Member',
      email: member.email,
      purpose: 'member_invitation',
      teamAssignments: teams,
      fallbackRole: 'member',
      restore: {
        controlAdminId: confirmingAdminId,
        userId: member.id,
        reason: 'oidc member restore fixture reason',
      },
    })) as { id: string }
    expect(await invitationState(created.id)).toEqual({ status: 'pending', accepted_user_id: null })
    return created.id
  }

  /**
   * A pending restore record a Control admin confirmed for `invitationId`,
   * written by SQL: the directory service writes one only for a member
   * invitation. It binds to the member's current removal, as the service's
   * would, so it qualifies in every respect the invitation does not decide.
   */
  async function insertRestoreRecord(member: Member, invitationId: string): Promise<void> {
    const inserted = await testPool.query(
      `INSERT INTO user_restoration_operations (
         target_user_id, actor_control_admin_id, reason, via, invitation_id,
         retired_lifecycle_version, retirement_operation_id, teams, status
       )
       SELECT u.id, $2::uuid, 'oidc member restore fixture reason', 'invitation', $3::uuid,
              u.lifecycle_version, u.retirement_operation_id, '[]'::jsonb, 'pending'
         FROM users u
        WHERE u.id = $1::uuid AND u.lifecycle_state = 'retired'`,
      [member.id, actorId, invitationId]
    )
    expect(inserted.rowCount).toBe(1)
  }

  /** A pending member invitation with no restore record, written by the directory's insert. */
  async function plainInvitation(email: string, teamId: string): Promise<string> {
    const created = await insertInvitationForTeams(testPool, {
      inviteeName: 'Invited Member',
      email,
      teamAssignments: [{ teamId, role: 'member' }],
      purpose: 'member_invitation',
      status: 'pending',
    })
    return created.invitation.id
  }

  async function userRow(userId: string) {
    const result = await testPool.query<{
      lifecycle_state: string
      lifecycle_version: string
      password_hash: string | null
      retired_at: Date | null
    }>(
      `SELECT lifecycle_state, lifecycle_version::text AS lifecycle_version, password_hash,
              retired_at
         FROM users WHERE id = $1::uuid`,
      [userId]
    )
    return result.rows[0]
  }

  function activeAt(version: number) {
    return {
      lifecycle_state: 'active',
      lifecycle_version: String(version),
      password_hash: null,
      retired_at: null,
    }
  }

  async function lifecycleOf(userId: string) {
    const row = await userRow(userId)
    return { state: row?.lifecycle_state, version: Number(row?.lifecycle_version) }
  }

  async function memberships(userId: string): Promise<Membership[]> {
    const result = await testPool.query<Membership>(
      `SELECT team_id::text AS team_id, role, status
         FROM team_members WHERE user_id = $1::uuid ORDER BY team_id`,
      [userId]
    )
    return result.rows
  }

  async function records(userId: string) {
    const result = await testPool.query<{
      invitation_id: string | null
      status: string
      restored_lifecycle_version: string | null
    }>(
      `SELECT invitation_id::text AS invitation_id, status,
              restored_lifecycle_version::text AS restored_lifecycle_version
         FROM user_restoration_operations
        WHERE target_user_id = $1::uuid AND via = 'invitation'
        ORDER BY created_at, id`,
      [userId]
    )
    return result.rows
  }

  async function invitationState(id: string) {
    const result = await testPool.query<{ status: string; accepted_user_id: string | null }>(
      `SELECT status, accepted_user_id::text AS accepted_user_id FROM invitations WHERE id = $1`,
      [id]
    )
    return result.rows[0]
  }

  async function linkedSubjects(userId: string): Promise<string[]> {
    const result = await testPool.query<{ subject: string }>(
      `SELECT subject FROM user_oidc_links WHERE user_id = $1::uuid ORDER BY subject`,
      [userId]
    )
    return result.rows.map(row => row.subject)
  }

  async function linkCount(subject: string): Promise<number> {
    const result = await testPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM user_oidc_links WHERE subject = $1`,
      [subject]
    )
    return result.rows[0]!.n
  }

  async function totalUsers(): Promise<number> {
    const result = await testPool.query<{ n: number }>(`SELECT count(*)::int AS n FROM users`)
    return result.rows[0]!.n
  }

  async function connectionCount(registrationId: string): Promise<number> {
    const result = await testPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM oidc_connections WHERE id = $1`,
      [registrationId]
    )
    return result.rows[0]!.n
  }

  async function activeSessions(userId: string): Promise<number> {
    const result = await testPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM external_user_sessions
        WHERE user_id = $1::uuid AND revoked_at IS NULL`,
      [userId]
    )
    return result.rows[0]!.n
  }

  /** Row count and content digest of every table a refusal must leave untouched. */
  async function watchedTables(): Promise<Record<string, string>> {
    const snapshot: Record<string, string> = {}
    for (const table of WATCHED_TABLES) {
      const result = await testPool.query<{ n: number; digest: string }>(
        `SELECT count(*)::int AS n,
                md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS digest
           FROM ${table} t`
      )
      snapshot[table] = `${result.rows[0]!.n}:${result.rows[0]!.digest}`
    }
    return snapshot
  }

  async function authenticates(token: string): Promise<boolean> {
    const outcome = await authenticateExternalUserSession(token, {
      purpose: 'protected',
      policy: sessionPolicy,
    })
    return outcome.status === 'authenticated'
  }

  /** A removed member with an OIDC link, and the subject it is linked to. */
  async function removedLinkedMember(
    fake: OidcMemberSignInFakeProvider,
    label: string,
    teams: TeamGrant[] = []
  ) {
    const member = await seedMember(label)
    const subject = uniqueLabel(`${label}-subject`)
    await seedLink(fake.provider, subject, member.id)
    for (const team of teams) await addMember(team.teamId, member.id, team.role)
    const removedVersion = await remove(member)
    return { member, subject, removedVersion }
  }

  /** A removed member without an OIDC link, found by the claim email. */
  async function removedUnlinkedMember(label: string, teams: TeamGrant[] = [], email?: string) {
    const member = await seedMember(label, email)
    for (const team of teams) await addMember(team.teamId, member.id, team.role)
    const removedVersion = await remove(member)
    return { member, subject: uniqueLabel(`${label}-subject`), removedVersion }
  }

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE ${quoteIdent(database)}`)
    testPool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
    holder.pool = testPool
    await initDb({ connect: () => testPool.connect() })

    // The role is a startup parameter, so it is set before the first query on
    // each connection. Every statement the app runs from here uses this pool.
    runtimePool = new Pool({
      connectionString: databaseUrl(adminUrl, database),
      options: '-c role=control_api_runtime',
    })
    holder.pool = runtimePool
    const transactionRole = await withTransaction(db => db.query('SELECT current_user'))
    expect(transactionRole.rows).toEqual([{ current_user: 'control_api_runtime' }])
    const poolRole = await pool.query<{ current_user: string }>('SELECT current_user')
    expect(poolRole.rows).toEqual([{ current_user: 'control_api_runtime' }])

    await testPool.query(
      `INSERT INTO control_admin_users (id, username, password_hash, role, status)
       VALUES ($1, $2, 'fixture-password-hash', 'admin', 'active')`,
      [actorId, `oidc-member-restore-actor-${actorId}`]
    )
    defaultFake = createOidcMemberSignInFakeProvider({
      memberSignInEnv: { CONTROL_API_OIDC_REGISTRATION_ID: 'fake-member-restore' },
    })
    expect(policyOf(defaultFake).accountCreation).toBe('disabled')
    await seedConnection(defaultFake.provider)
  }, 60_000)

  afterAll(async () => {
    try {
      await endPoolAndWaitForClients(runtimePool)
      await endPoolAndWaitForClients(testPool)
      if (!adminPool) return
      await waitForDatabaseConnectionsToClose(adminPool, database)
      await adminPool.query(`DROP DATABASE IF EXISTS ${quoteIdent(database)}`)
    } finally {
      await adminPool?.end()
    }
  })

  it('restores a linked removed member from the restore invitation link', async () => {
    const restoreTeam = await seedTeam('linked-link-restore')
    const previousTeam = await seedTeam('linked-link-previous')
    // The invited role differs from the role the member held, so only an
    // upsert over the deleted row makes it the invited one.
    const { member, subject, removedVersion } = await removedLinkedMember(
      defaultFake,
      'linked-link',
      [
        { teamId: restoreTeam, role: 'admin' },
        { teamId: previousTeam, role: 'member' },
      ]
    )
    const invitationId = await restoreInvitation(member, [{ teamId: restoreTeam, role: 'member' }])
    const usersBefore = await totalUsers()
    const proof = await invitationProof(
      defaultFake,
      { sub: subject, email: member.email, email_verified: true },
      { invitationId, invitedEmail: member.email }
    )

    const result = signedIn(await signIn(defaultFake, proof))

    expect(result.userId).toBe(member.id)
    expect(result.created).toStrictEqual({
      account: false,
      link: false,
      restored: { invitationId },
    })
    expect(result.invitationsApplied).toBe(1)
    // The same row, active at a new generation, without a password.
    expect(await userRow(member.id)).toEqual(activeAt(removedVersion + 1))
    expect(await totalUsers()).toBe(usersBefore)
    expect(await linkedSubjects(member.id)).toEqual([subject])
    expect(await linkCount(subject)).toBe(1)
    // The invitation's team is active as the invited role over its deleted row.
    expect(await memberships(member.id)).toEqual(
      byTeam([
        { team_id: restoreTeam, role: 'member', status: 'active' },
        { team_id: previousTeam, role: 'member', status: 'deleted' },
      ])
    )
    expect(await records(member.id)).toEqual([
      {
        invitation_id: invitationId,
        status: 'completed',
        restored_lifecycle_version: String(removedVersion + 1),
      },
    ])
    expect(await invitationState(invitationId)).toEqual({
      status: 'accepted',
      accepted_user_id: member.id,
    })
    expect(await activeSessions(member.id)).toBe(1)
    expect(await authenticates(result.token)).toBe(true)
  })

  it('restores a removed member found by email from the link and links them', async () => {
    const teamId = await seedTeam('by-email-link')
    const { member, subject, removedVersion } = await removedUnlinkedMember('by-email-link', [
      { teamId, role: 'admin' },
    ])
    const invitationId = await restoreInvitation(member, [{ teamId, role: 'member' }])
    const usersBefore = await totalUsers()
    const proof = await invitationProof(
      defaultFake,
      { sub: subject, email: member.email, email_verified: true },
      { invitationId, invitedEmail: member.email }
    )

    const result = signedIn(await signIn(defaultFake, proof))

    expect(result.userId).toBe(member.id)
    expect(result.created).toStrictEqual({
      account: false,
      link: true,
      restored: { invitationId },
    })
    expect(await totalUsers()).toBe(usersBefore)
    // One new link, to the same row.
    expect(await linkedSubjects(member.id)).toEqual([subject])
    expect(await linkCount(subject)).toBe(1)
    expect(await userRow(member.id)).toEqual(activeAt(removedVersion + 1))
    expect(await memberships(member.id)).toEqual([
      { team_id: teamId, role: 'member', status: 'active' },
    ])
    expect(await records(member.id)).toEqual([
      {
        invitation_id: invitationId,
        status: 'completed',
        restored_lifecycle_version: String(removedVersion + 1),
      },
    ])
    expect(await invitationState(invitationId)).toEqual({
      status: 'accepted',
      accepted_user_id: member.id,
    })
  })

  it('a plain sign-in with email_verified true completes a pending restore', async () => {
    // A linked member with two confirmed re-invites: the newest one restores.
    const olderTeam = await seedTeam('plain-older')
    const newerTeam = await seedTeam('plain-newer')
    const linked = await removedLinkedMember(defaultFake, 'plain-linked', [
      { teamId: olderTeam, role: 'member' },
    ])
    const olderInvitation = await restoreInvitation(linked.member, [
      { teamId: olderTeam, role: 'member' },
    ])
    const newerInvitation = await restoreInvitation(linked.member, [
      { teamId: newerTeam, role: 'inviter' },
    ])
    const linkedProof = await defaultFake.signIn({
      sub: linked.subject,
      email: linked.member.email,
      email_verified: true,
    })
    expect(linkedProof.signInContext ?? null).toBeNull()

    const linkedResult = signedIn(
      await signIn(defaultFake, linkedProof, {
        completion: { kind: 'session', contract: 'v1', sessionPolicy },
      })
    )

    expect(linkedResult.userId).toBe(linked.member.id)
    expect(linkedResult.created).toStrictEqual({
      account: false,
      link: false,
      restored: { invitationId: newerInvitation },
    })
    expect(await userRow(linked.member.id)).toEqual(activeAt(linked.removedVersion + 1))
    // Only the newest invitation's team; the restore revoked the older one.
    expect(await memberships(linked.member.id)).toEqual(
      byTeam([
        { team_id: olderTeam, role: 'member', status: 'deleted' },
        { team_id: newerTeam, role: 'inviter', status: 'active' },
      ])
    )
    expect(await invitationState(newerInvitation)).toEqual({
      status: 'accepted',
      accepted_user_id: linked.member.id,
    })
    expect(await invitationState(olderInvitation)).toEqual({
      status: 'revoked',
      accepted_user_id: null,
    })
    expect(verifyExternalSessionToken(linkedResult.token)).toMatchObject({
      userId: linked.member.id,
      teamId: newerTeam,
      role: 'inviter',
      authGeneration: linked.removedVersion + 1,
    })

    // A member found by email is restored and linked the same way.
    const teamId = await seedTeam('plain-by-email')
    const byEmail = await removedUnlinkedMember('plain-by-email', [{ teamId, role: 'member' }])
    const invitationId = await restoreInvitation(byEmail.member, [{ teamId, role: 'member' }])
    const byEmailProof = await defaultFake.signIn({
      sub: byEmail.subject,
      email: byEmail.member.email,
      email_verified: true,
    })

    const byEmailResult = signedIn(await signIn(defaultFake, byEmailProof))

    expect(byEmailResult.userId).toBe(byEmail.member.id)
    expect(byEmailResult.created).toStrictEqual({
      account: false,
      link: true,
      restored: { invitationId },
    })
    expect(await linkedSubjects(byEmail.member.id)).toEqual([byEmail.subject])
    expect(await userRow(byEmail.member.id)).toEqual(activeAt(byEmail.removedVersion + 1))
    expect(await memberships(byEmail.member.id)).toEqual([
      { team_id: teamId, role: 'member', status: 'active' },
    ])
  })

  it('a sign-in from an older restore invitation link restores with that invitation, not the newest', async () => {
    const olderTeam = await seedTeam('link-older')
    const newerTeam = await seedTeam('link-newer')
    const { member, subject, removedVersion } = await removedLinkedMember(
      defaultFake,
      'link-older',
      [{ teamId: olderTeam, role: 'admin' }]
    )
    const older = await restoreInvitation(member, [{ teamId: olderTeam, role: 'member' }])
    const newer = await restoreInvitation(member, [{ teamId: newerTeam, role: 'inviter' }])
    // The newest is decided by created_at, then by the random id: make the order explicit.
    await testPool.query(
      `UPDATE invitations SET created_at = created_at - INTERVAL '1 hour' WHERE id = $1`,
      [older]
    )
    // Both restores qualify, so a plain sign-in would take the newer one.
    expect(await records(member.id)).toEqual([
      { invitation_id: older, status: 'pending', restored_lifecycle_version: null },
      { invitation_id: newer, status: 'pending', restored_lifecycle_version: null },
    ])
    const proof = await invitationProof(
      defaultFake,
      { sub: subject, email: member.email, email_verified: true },
      { invitationId: older, invitedEmail: member.email }
    )

    const result = signedIn(
      await signIn(defaultFake, proof, {
        completion: { kind: 'session', contract: 'v1', sessionPolicy },
      })
    )

    expect(result.userId).toBe(member.id)
    expect(result.created).toStrictEqual({
      account: false,
      link: false,
      restored: { invitationId: older },
    })
    expect(await userRow(member.id)).toEqual(activeAt(removedVersion + 1))
    // The link's invitation's team and role; the newer invitation's team never.
    expect(await memberships(member.id)).toEqual([
      { team_id: olderTeam, role: 'member', status: 'active' },
    ])
    expect(await invitationState(older)).toEqual({
      status: 'accepted',
      accepted_user_id: member.id,
    })
    // The restore's reset revoked the newer invitation, so its record no longer qualifies.
    expect(await invitationState(newer)).toEqual({ status: 'revoked', accepted_user_id: null })
    expect(await records(member.id)).toEqual([
      {
        invitation_id: older,
        status: 'completed',
        restored_lifecycle_version: String(removedVersion + 1),
      },
      { invitation_id: newer, status: 'pending', restored_lifecycle_version: null },
    ])
    expect(verifyExternalSessionToken(result.token)).toMatchObject({
      userId: member.id,
      teamId: olderTeam,
      role: 'member',
      authGeneration: removedVersion + 1,
    })
  })

  it('a plain sign-in with an xms_edov proof does not restore', async () => {
    const entra = entraFake('fake-member-restore-entra')
    await seedConnection(entra.provider)
    const teamId = await seedTeam('xms-edov')
    const byEmail = await removedUnlinkedMember('xms-edov-by-email', [{ teamId, role: 'member' }])
    const byEmailInvitation = await restoreInvitation(byEmail.member, [{ teamId, role: 'member' }])
    const linked = await removedLinkedMember(entra, 'xms-edov-linked', [{ teamId, role: 'member' }])
    const linkedInvitation = await restoreInvitation(linked.member, [{ teamId, role: 'member' }])
    const before = await watchedTables()

    for (const { member, subject } of [byEmail, linked]) {
      // The Entra domain proof: the email state is verified, the mailbox is not.
      const domainProof = await entra.signIn({
        sub: subject,
        tid: ENTRA_TENANT_ID,
        email: member.email,
        xms_edov: true,
      })
      expect(await signIn(entra, domainProof), member.email).toEqual({
        status: 'refused',
        reason: 'account_disabled',
      })
    }

    expect(await watchedTables()).toEqual(before)
    expect(await lifecycleOf(byEmail.member.id)).toEqual({
      state: 'retired',
      version: byEmail.removedVersion,
    })
    expect(await lifecycleOf(linked.member.id)).toEqual({
      state: 'retired',
      version: linked.removedVersion,
    })
    expect((await records(byEmail.member.id)).map(record => record.status)).toEqual(['pending'])
    expect(await invitationState(byEmailInvitation)).toEqual({
      status: 'pending',
      accepted_user_id: null,
    })
    expect(await invitationState(linkedInvitation)).toEqual({
      status: 'pending',
      accepted_user_id: null,
    })

    // Positive control: the same identity with a mailbox proof is restored.
    const mailboxProof = await entra.signIn({
      sub: byEmail.subject,
      tid: ENTRA_TENANT_ID,
      email: byEmail.member.email,
      email_verified: true,
    })
    const restored = signedIn(await signIn(entra, mailboxProof))
    expect(restored.userId).toBe(byEmail.member.id)
    expect(restored.created).toStrictEqual({
      account: false,
      link: true,
      restored: { invitationId: byEmailInvitation },
    })

    // The invitation link is the way back for a domain proof: the same proof
    // from the restore invitation's link restores the linked member.
    const fromLink = await invitationProof(
      entra,
      { sub: linked.subject, tid: ENTRA_TENANT_ID, email: linked.member.email, xms_edov: true },
      { invitationId: linkedInvitation, invitedEmail: linked.member.email }
    )
    const linkRestored = signedIn(await signIn(entra, fromLink))
    expect(linkRestored.userId).toBe(linked.member.id)
    expect(linkRestored.created).toStrictEqual({
      account: false,
      link: false,
      restored: { invitationId: linkedInvitation },
    })
    expect(await userRow(linked.member.id)).toEqual(activeAt(linked.removedVersion + 1))
  })

  it('a plain sign-in restores a linked member only when the verified claim is the stored address', async () => {
    const teamId = await seedTeam('other-address')
    const { member, subject, removedVersion } = await removedLinkedMember(
      defaultFake,
      'other-address',
      [{ teamId, role: 'member' }]
    )
    const invitationId = await restoreInvitation(member, [{ teamId, role: 'member' }])
    const before = await watchedTables()

    // The link finds the member, but the provider now proves another mailbox.
    const otherMailbox = await defaultFake.signIn({
      sub: subject,
      email: `${uniqueLabel('other-address-claim')}@fixture.test`,
      email_verified: true,
    })
    expect(await signIn(defaultFake, otherMailbox)).toEqual({
      status: 'refused',
      reason: 'account_disabled',
    })

    expect(await watchedTables()).toEqual(before)
    expect(await lifecycleOf(member.id)).toEqual({ state: 'retired', version: removedVersion })
    expect(await records(member.id)).toEqual([
      { invitation_id: invitationId, status: 'pending', restored_lifecycle_version: null },
    ])
    expect(await invitationState(invitationId)).toEqual({
      status: 'pending',
      accepted_user_id: null,
    })

    // Positive control: the same identity proving the stored mailbox is restored.
    const storedMailbox = await defaultFake.signIn({
      sub: subject,
      email: member.email,
      email_verified: true,
    })
    const restored = signedIn(await signIn(defaultFake, storedMailbox))
    expect(restored.created).toStrictEqual({
      account: false,
      link: false,
      restored: { invitationId },
    })
    expect(await userRow(member.id)).toEqual(activeAt(removedVersion + 1))
  })

  it('a restore needs a verified email, also for a linked member from the link', async () => {
    const teamId = await seedTeam('unverified-email')
    const { member, subject, removedVersion } = await removedLinkedMember(
      defaultFake,
      'unverified-email',
      [{ teamId, role: 'member' }]
    )
    const invitationId = await restoreInvitation(member, [{ teamId, role: 'member' }])
    const context = { invitationId, invitedEmail: member.email }
    const before = await watchedTables()

    // A linked sign-in needs no email claim, but a restore does.
    for (const claims of [
      { sub: subject, email: member.email, email_verified: false },
      { sub: subject, email_verified: true },
    ]) {
      const unverified = await invitationProof(defaultFake, claims, context)
      expect(await signIn(defaultFake, unverified), JSON.stringify(claims)).toEqual({
        status: 'refused',
        reason: 'account_disabled',
      })
    }

    expect(await watchedTables()).toEqual(before)
    expect(await lifecycleOf(member.id)).toEqual({ state: 'retired', version: removedVersion })

    // Positive control: the same identity with a verified email is restored.
    const verified = await invitationProof(
      defaultFake,
      { sub: subject, email: member.email, email_verified: true },
      context
    )
    const restored = signedIn(await signIn(defaultFake, verified))
    expect(restored.created).toStrictEqual({
      account: false,
      link: false,
      restored: { invitationId },
    })
    expect(await userRow(member.id)).toEqual(activeAt(removedVersion + 1))
  })

  it('a guest never restores', async () => {
    const fake = entraFake('fake-member-restore-guests', {
      CONTROL_API_OIDC_REQUIRED_CLAIM_NAME: 'roles',
      CONTROL_API_OIDC_REQUIRED_CLAIM_VALUE: MEMBER_ROLE,
      CONTROL_API_OIDC_ALLOW_GUESTS: 'true',
    })
    await seedConnection(fake.provider)
    expect(policyOf(fake).allowGuests).toBe(true)
    const teamId = await seedTeam('guest')
    const byEmail = await removedUnlinkedMember('guest-by-email', [{ teamId, role: 'member' }])
    const byEmailInvitation = await restoreInvitation(byEmail.member, [{ teamId, role: 'member' }])
    const linked = await removedLinkedMember(fake, 'guest-linked', [{ teamId, role: 'member' }])
    const linkedInvitation = await restoreInvitation(linked.member, [{ teamId, role: 'member' }])
    const claimsOf = (member: Member, subject: string) => ({
      sub: subject,
      tid: ENTRA_TENANT_ID,
      roles: [MEMBER_ROLE],
      email: member.email,
      email_verified: true,
    })
    const guest = { acct: 1 }
    const before = await watchedTables()

    // Found by email, from the restore invitation's link and from a plain sign-in.
    const fromLink = await invitationProof(
      fake,
      { ...claimsOf(byEmail.member, byEmail.subject), ...guest },
      { invitationId: byEmailInvitation, invitedEmail: byEmail.member.email }
    )
    expect(await signIn(fake, fromLink)).toEqual({
      status: 'refused',
      reason: 'account_needs_attention',
    })
    const plain = await fake.signIn({ ...claimsOf(byEmail.member, byEmail.subject), ...guest })
    expect(await signIn(fake, plain)).toEqual({
      status: 'refused',
      reason: 'account_needs_attention',
    })
    // Linked, from a plain sign-in.
    const linkedPlain = await fake.signIn({ ...claimsOf(linked.member, linked.subject), ...guest })
    expect(await signIn(fake, linkedPlain)).toEqual({
      status: 'refused',
      reason: 'account_disabled',
    })

    expect(await watchedTables()).toEqual(before)
    expect(await lifecycleOf(byEmail.member.id)).toEqual({
      state: 'retired',
      version: byEmail.removedVersion,
    })
    expect(await lifecycleOf(linked.member.id)).toEqual({
      state: 'retired',
      version: linked.removedVersion,
    })
    expect(await invitationState(linkedInvitation)).toEqual({
      status: 'pending',
      accepted_user_id: null,
    })

    // Positive control: the same identity without the guest marker is restored.
    const member = await invitationProof(fake, claimsOf(byEmail.member, byEmail.subject), {
      invitationId: byEmailInvitation,
      invitedEmail: byEmail.member.email,
    })
    const restored = signedIn(await signIn(fake, member))
    expect(restored.userId).toBe(byEmail.member.id)
    expect(restored.created).toStrictEqual({
      account: false,
      link: true,
      restored: { invitationId: byEmailInvitation },
    })
  })

  it('a linked guest restores from the restore invitation link', async () => {
    // Eligibility admitted the guest, and the link proves the identity: the
    // invitation link restores as it would sign a linked guest in.
    const fake = entraFake('fake-member-restore-linked-guest', {
      CONTROL_API_OIDC_REQUIRED_CLAIM_NAME: 'roles',
      CONTROL_API_OIDC_REQUIRED_CLAIM_VALUE: MEMBER_ROLE,
      CONTROL_API_OIDC_ALLOW_GUESTS: 'true',
    })
    const teamId = await seedTeam('linked-guest')
    const { member, subject, removedVersion } = await removedLinkedMember(fake, 'linked-guest', [
      { teamId, role: 'member' },
    ])
    const invitationId = await restoreInvitation(member, [{ teamId, role: 'member' }])
    const proof = await invitationProof(
      fake,
      {
        sub: subject,
        tid: ENTRA_TENANT_ID,
        roles: [MEMBER_ROLE],
        email: member.email,
        email_verified: true,
        acct: 1,
      },
      { invitationId, invitedEmail: member.email }
    )

    const result = signedIn(await signIn(fake, proof))

    expect(result.userId).toBe(member.id)
    expect(result.created).toStrictEqual({
      account: false,
      link: false,
      restored: { invitationId },
    })
    expect(await userRow(member.id)).toEqual(activeAt(removedVersion + 1))
  })

  it('a missing required claim refuses before any restore', async () => {
    const fake = createOidcMemberSignInFakeProvider({
      memberSignInEnv: {
        CONTROL_API_OIDC_REGISTRATION_ID: 'fake-member-restore-required-claim',
        CONTROL_API_OIDC_REQUIRED_CLAIM_VALUE: 'evenfire-member',
      },
    })
    await seedConnection(fake.provider)
    expect(policyOf(fake).requiredClaim).toEqual({ name: 'roles', value: 'evenfire-member' })
    const teamId = await seedTeam('required-claim')
    const { member, subject, removedVersion } = await removedUnlinkedMember('required-claim', [
      { teamId, role: 'member' },
    ])
    const invitationId = await restoreInvitation(member, [{ teamId, role: 'member' }])
    const context = { invitationId, invitedEmail: member.email }
    const before = await watchedTables()

    const ineligible = await invitationProof(
      fake,
      { sub: subject, email: member.email, email_verified: true },
      context
    )
    expect(await signIn(fake, ineligible)).toEqual({ status: 'refused', reason: 'not_eligible' })

    expect(await watchedTables()).toEqual(before)
    expect(await lifecycleOf(member.id)).toEqual({ state: 'retired', version: removedVersion })
    expect(await records(member.id)).toEqual([
      { invitation_id: invitationId, status: 'pending', restored_lifecycle_version: null },
    ])

    // Positive control: with the required role, the invitation restores.
    const eligible = await invitationProof(
      fake,
      { sub: subject, email: member.email, email_verified: true, roles: ['evenfire-member'] },
      context
    )
    const restored = signedIn(await signIn(fake, eligible))
    expect(restored.userId).toBe(member.id)
    expect(restored.created).toStrictEqual({
      account: false,
      link: true,
      restored: { invitationId },
    })
  })

  it('an invitation without a restore record leaves the member removed', async () => {
    const teamId = await seedTeam('no-record')
    const linked = await removedLinkedMember(defaultFake, 'no-record-linked', [
      { teamId, role: 'member' },
    ])
    const byEmail = await removedUnlinkedMember('no-record-by-email', [{ teamId, role: 'member' }])
    // Written past the admin route's guard, as an invitation from before this
    // change would be: a pending invitation without a restore record.
    const invitations = new Map([
      [linked.member.id, await plainInvitation(linked.member.email, teamId)],
      [byEmail.member.id, await plainInvitation(byEmail.member.email, teamId)],
    ])
    const before = await watchedTables()

    for (const { member, subject } of [linked, byEmail]) {
      const claims = { sub: subject, email: member.email, email_verified: true }
      const fromLink = await invitationProof(defaultFake, claims, {
        invitationId: invitations.get(member.id)!,
        invitedEmail: member.email,
      })
      expect(await signIn(defaultFake, fromLink), `${member.email} from the link`).toEqual({
        status: 'refused',
        reason: 'account_disabled',
      })
      const plain = await defaultFake.signIn(claims)
      expect(await signIn(defaultFake, plain), `${member.email} plain`).toEqual({
        status: 'refused',
        reason: 'account_disabled',
      })
    }

    expect(await watchedTables()).toEqual(before)
    for (const { member, removedVersion } of [linked, byEmail]) {
      expect(await lifecycleOf(member.id)).toEqual({ state: 'retired', version: removedVersion })
      expect(await invitationState(invitations.get(member.id)!)).toEqual({
        status: 'pending',
        accepted_user_id: null,
      })
    }

    // Positive control: a confirmed re-invite restores, and the restore
    // revokes the invitation without a record instead of applying it.
    const otherTeam = await seedTeam('no-record-confirmed')
    const confirmed = await restoreInvitation(byEmail.member, [
      { teamId: otherTeam, role: 'member' },
    ])
    const proof = await invitationProof(
      defaultFake,
      { sub: byEmail.subject, email: byEmail.member.email, email_verified: true },
      { invitationId: confirmed, invitedEmail: byEmail.member.email }
    )
    const restored = signedIn(await signIn(defaultFake, proof))
    expect(restored).toMatchObject({ userId: byEmail.member.id, invitationsApplied: 1 })
    expect(await invitationState(invitations.get(byEmail.member.id)!)).toEqual({
      status: 'revoked',
      accepted_user_id: null,
    })
    expect(await memberships(byEmail.member.id)).toEqual(
      byTeam([
        { team_id: teamId, role: 'member', status: 'deleted' },
        { team_id: otherTeam, role: 'member', status: 'active' },
      ])
    )
  })

  it.each(['from its link', 'plain'] as const)(
    'an admin Desktop access invitation with a confirmed restore record never restores (%s)',
    async attempt => {
      // Never seeded, so the connection record tells a committed refusal (one
      // record) from a restore that ran and was rolled back (none).
      const registrationId = `fake-member-restore-desktop-access-${attempt === 'plain' ? 'plain' : 'link'}`
      const fake = unseededFake(registrationId)
      const teamId = await seedTeam('desktop-access')
      const { member, subject, removedVersion } = await removedUnlinkedMember('desktop-access', [
        { teamId, role: 'member' },
      ])
      // Written by the directory's insert as a Control admin invite with
      // Desktop access writes it, after the removal, so it is pending.
      const desktopAccess = await insertInvitationForTeams(testPool, {
        inviteeName: member.email,
        email: member.email,
        teamAssignments: [{ teamId, role: 'member' }],
        fallbackRole: 'member',
        purpose: 'admin_desktop_access',
        status: 'pending',
      })
      const invitationId = desktopAccess.invitation.id
      await insertRestoreRecord(member, invitationId)
      const pendingRecord = {
        invitation_id: invitationId,
        status: 'pending',
        restored_lifecycle_version: null,
      }
      expect(await records(member.id)).toEqual([pendingRecord])
      const claims = { sub: subject, email: member.email, email_verified: true }
      const proofFor = (invitation: string) =>
        attempt === 'plain'
          ? fake.signIn(claims)
          : invitationProof(fake, claims, { invitationId: invitation, invitedEmail: member.email })

      expect(await signIn(fake, await proofFor(invitationId))).toEqual({
        status: 'refused',
        reason: 'account_disabled',
      })

      // The refusal committed: the record never qualified, so no restore ran
      // for the sign-in to roll back.
      expect(await connectionCount(registrationId)).toBe(1)
      expect(await linkCount(subject)).toBe(0)
      expect(await lifecycleOf(member.id)).toEqual({ state: 'retired', version: removedVersion })
      expect(await records(member.id)).toEqual([pendingRecord])
      expect(await invitationState(invitationId)).toEqual({
        status: 'pending',
        accepted_user_id: null,
      })
      expect(await memberships(member.id)).toEqual([
        { team_id: teamId, role: 'member', status: 'deleted' },
      ])
      expect(await activeSessions(member.id)).toBe(0)

      // Positive control: a confirmed member invitation restores the same member.
      const confirmed = await restoreInvitation(member, [{ teamId, role: 'member' }])
      const restored = signedIn(await signIn(fake, await proofFor(confirmed)))
      expect(restored).toMatchObject({
        userId: member.id,
        created: { restored: { invitationId: confirmed } },
      })
      expect(await lifecycleOf(member.id)).toEqual({ state: 'active', version: removedVersion + 1 })
    }
  )

  it('a restore confirmed by a Control admin who was disabled since answers account_disabled', async () => {
    const confirmingAdminId = randomUUID()
    await testPool.query(
      `INSERT INTO control_admin_users (id, username, password_hash, role, status)
       VALUES ($1, $2, 'fixture-password-hash', 'admin', 'active')`,
      [confirmingAdminId, `oidc-member-restore-disabled-${confirmingAdminId}`]
    )
    const setAdminStatus = (status: 'active' | 'disabled') =>
      testPool.query(`UPDATE control_admin_users SET status = $2 WHERE id = $1::uuid`, [
        confirmingAdminId,
        status,
      ])
    const teamId = await seedTeam('disabled-admin')
    const { member, subject, removedVersion } = await removedLinkedMember(
      defaultFake,
      'disabled-admin',
      [{ teamId, role: 'member' }]
    )
    const invitationId = await restoreInvitation(
      member,
      [{ teamId, role: 'member' }],
      confirmingAdminId
    )
    const claims = { sub: subject, email: member.email, email_verified: true }
    await setAdminStatus('disabled')
    const before = await watchedTables()

    const fromLink = await invitationProof(defaultFake, claims, {
      invitationId,
      invitedEmail: member.email,
    })
    expect(await signIn(defaultFake, fromLink)).toEqual({
      status: 'refused',
      reason: 'account_disabled',
    })
    const plain = await defaultFake.signIn(claims)
    expect(await signIn(defaultFake, plain)).toEqual({
      status: 'refused',
      reason: 'account_disabled',
    })

    expect(await watchedTables()).toEqual(before)
    expect(await lifecycleOf(member.id)).toEqual({ state: 'retired', version: removedVersion })
    expect(await records(member.id)).toEqual([
      { invitation_id: invitationId, status: 'pending', restored_lifecycle_version: null },
    ])
    expect(await invitationState(invitationId)).toEqual({
      status: 'pending',
      accepted_user_id: null,
    })

    // Positive control: the same restore completes once the admin is active.
    await setAdminStatus('active')
    const restored = signedIn(
      await signIn(
        defaultFake,
        await invitationProof(defaultFake, claims, { invitationId, invitedEmail: member.email })
      )
    )
    expect(restored.created).toStrictEqual({
      account: false,
      link: false,
      restored: { invitationId },
    })
    expect(await userRow(member.id)).toEqual(activeAt(removedVersion + 1))
    expect(await memberships(member.id)).toEqual([
      { team_id: teamId, role: 'member', status: 'active' },
    ])
  })

  it('a restore invitation from an earlier removal does not restore', async () => {
    // Never seeded: a committed refusal leaves the connection record, a
    // rolled-back restore does not.
    const registrationId = 'fake-member-restore-earlier-removal'
    const fake = unseededFake(registrationId)
    const teamId = await seedTeam('earlier-removal')
    const { member, subject, removedVersion } = await removedUnlinkedMember('earlier-removal', [
      { teamId, role: 'member' },
    ])
    const earlierInvitation = await restoreInvitation(member, [{ teamId, role: 'member' }])
    // Restored from Control UI instead, then removed again.
    await restoreRemovedMemberFromControlUi({
      via: 'control_ui',
      controlAdminId: actorId,
      userId: member.id,
      reason: 'oidc member restore fixture reason',
      lifecycleVersion: removedVersion,
      teams: [{ teamId, role: 'member' }],
      idempotencyKey: uniqueLabel('earlier-removal-restore'),
      requestId: null,
    })
    const removedAgainVersion = await remove(member)
    expect(removedAgainVersion).toBe(removedVersion + 2)
    // The Control UI restore revoked the earlier invitation. Set it pending
    // again, so the record's binding to the first removal is the only thing
    // that keeps it from restoring the second.
    expect(await invitationState(earlierInvitation)).toEqual({
      status: 'revoked',
      accepted_user_id: null,
    })
    await testPool.query(`UPDATE invitations SET status = 'pending' WHERE id = $1`, [
      earlierInvitation,
    ])
    expect(await records(member.id)).toEqual([
      { invitation_id: earlierInvitation, status: 'pending', restored_lifecycle_version: null },
    ])
    const claims = { sub: subject, email: member.email, email_verified: true }
    const before = await watchedTables()

    const fromLink = await invitationProof(fake, claims, {
      invitationId: earlierInvitation,
      invitedEmail: member.email,
    })
    expect(await signIn(fake, fromLink)).toEqual({ status: 'refused', reason: 'account_disabled' })
    expect(await signIn(fake, await fake.signIn(claims))).toEqual({
      status: 'refused',
      reason: 'account_disabled',
    })

    expect(await watchedTables()).toEqual(before)
    // A refusal that committed: no restore was started and rolled back.
    expect(await connectionCount(registrationId)).toBe(1)
    expect(await lifecycleOf(member.id)).toEqual({
      state: 'retired',
      version: removedAgainVersion,
    })
    expect(await invitationState(earlierInvitation)).toEqual({
      status: 'pending',
      accepted_user_id: null,
    })

    // Positive control: a re-invite confirmed for the second removal restores.
    const laterInvitation = await restoreInvitation(member, [{ teamId, role: 'member' }])
    const restored = signedIn(
      await signIn(
        fake,
        await invitationProof(fake, claims, {
          invitationId: laterInvitation,
          invitedEmail: member.email,
        })
      )
    )
    expect(restored.created).toStrictEqual({
      account: false,
      link: true,
      restored: { invitationId: laterInvitation },
    })
    expect(await userRow(member.id)).toEqual(activeAt(removedAgainVersion + 1))
  })

  it('address case does not matter', async () => {
    const teamId = await seedTeam('address-case')
    // The row as the directory stores it, the invitation as it was typed, and
    // the claim as the provider sends it.
    const local = uniqueLabel('ana')
    const rowEmail = `${local}@fixture.test`
    const invitedEmail = `A${local.slice(1)}@Fixture.Test`
    const claimEmail = `${local.toUpperCase()}@fixture.test`
    const byEmail = await removedUnlinkedMember(
      'address-case',
      [{ teamId, role: 'member' }],
      rowEmail
    )
    const invitationId = await restoreInvitation(byEmail.member, [{ teamId, role: 'member' }])
    // The directory insert lower-cases the address; put the typed case back.
    await testPool.query(`UPDATE invitations SET email = $2 WHERE id = $1`, [
      invitationId,
      invitedEmail,
    ])

    const fromLink = await invitationProof(
      defaultFake,
      { sub: byEmail.subject, email: claimEmail, email_verified: true },
      { invitationId, invitedEmail }
    )
    const restored = signedIn(await signIn(defaultFake, fromLink))
    expect(restored.userId).toBe(byEmail.member.id)
    expect(restored.created).toStrictEqual({
      account: false,
      link: true,
      restored: { invitationId },
    })

    // A linked member's plain sign-in compares the claim with the stored address.
    const linkedLocal = uniqueLabel('ana-linked')
    const linkedMember = await seedMember('address-case-linked', `${linkedLocal}@fixture.test`)
    const linkedSubject = uniqueLabel('address-case-linked-subject')
    await seedLink(defaultFake.provider, linkedSubject, linkedMember.id)
    const linkedRemovedVersion = await remove(linkedMember)
    const linkedInvitation = await restoreInvitation(linkedMember, [{ teamId, role: 'member' }])
    await testPool.query(`UPDATE invitations SET email = $2 WHERE id = $1`, [
      linkedInvitation,
      `A${linkedLocal.slice(1)}@Fixture.Test`,
    ])
    const plain = await defaultFake.signIn({
      sub: linkedSubject,
      email: `${linkedLocal.toUpperCase()}@fixture.test`,
      email_verified: true,
    })
    const linkedRestored = signedIn(await signIn(defaultFake, plain))
    expect(linkedRestored.created).toStrictEqual({
      account: false,
      link: false,
      restored: { invitationId: linkedInvitation },
    })
    expect(await userRow(linkedMember.id)).toEqual(activeAt(linkedRemovedVersion + 1))
  })

  it.each(['record cancelled', 'restore invitation revoked'] as const)(
    'a %s while the sign-in waits rolls back and answers account_disabled',
    async withdrawal => {
      // Never seeded, so the connection record exists only if the sign-in commits.
      const registrationId = `fake-member-restore-${withdrawal.replaceAll(' ', '-')}`
      const fake = unseededFake(registrationId)
      const teamId = await seedTeam('withdrawn')
      const { member, subject, removedVersion } = await removedUnlinkedMember('withdrawn', [
        { teamId, role: 'member' },
      ])
      const invitationId = await restoreInvitation(member, [{ teamId, role: 'member' }])
      const proof = await invitationProof(
        fake,
        { sub: subject, email: member.email, email_verified: true },
        { invitationId, invitedEmail: member.email }
      )

      /** The withdrawal, committed in full while the sign-in is paused. */
      async function withdraw(): Promise<void> {
        const client = await testPool.connect()
        try {
          await client.query('BEGIN')
          // The sign-in holds no lock this needs, so a wait here is a defect, not the pause.
          await client.query(`SET LOCAL lock_timeout = '5s'`)
          const changed =
            withdrawal === 'record cancelled'
              ? await client.query(
                  `UPDATE user_restoration_operations SET status = 'cancelled'
                    WHERE invitation_id = $1::uuid AND status = 'pending'`,
                  [invitationId]
                )
              : await client.query(
                  `UPDATE invitations SET status = 'revoked' WHERE id = $1 AND status = 'pending'`,
                  [invitationId]
                )
          expect(changed.rowCount).toBe(1)
          await client.query('COMMIT')
        } catch (error) {
          await client.query('ROLLBACK')
          throw error
        } finally {
          client.release()
        }
      }

      // The first read of a restore record: the sign-in has found one that
      // qualifies, without locking it yet.
      const pauses: Array<{ locked: boolean }> = []
      const pausingAfterQualification: TransactionRunner = work =>
        committed(db => {
          const query: DbClient['query'] = async (text, values) => {
            const result = await db.query(text, values)
            if (pauses.length === 0 && /user_restoration_operations/.test(text)) {
              pauses.push({ locked: /FOR UPDATE/.test(text) })
              await withdraw()
            }
            return result
          }
          return work(
            new Proxy(db, {
              get: (target, key) => (key === 'query' ? query : Reflect.get(target, key)),
            })
          )
        })

      const warnings: Array<{ fields: Record<string, unknown>; message: unknown }> = []
      const warn = vi.spyOn(rootLogger, 'warn').mockImplementation(((
        fields: Record<string, unknown>,
        message: unknown
      ) => {
        warnings.push({ fields, message })
      }) as never)
      let outcome: OidcMemberSignInResult
      try {
        outcome = await signIn(fake, proof, { transaction: pausingAfterQualification })
      } finally {
        warn.mockRestore()
      }

      expect(pauses).toEqual([{ locked: false }])
      expect(outcome).toEqual({ status: 'refused', reason: 'account_disabled' })
      // The withdrawal is logged, as the other two withdrawn-restore refusals
      // are, with the member and the invitation only: never the email.
      const withdrawnLogs = warnings.filter(
        entry => entry.fields.event === 'oidc_member_restore_withdrawn'
      )
      expect(withdrawnLogs).toEqual([
        {
          fields: {
            component: 'oidc_member_sign_in',
            event: 'oidc_member_restore_withdrawn',
            userId: member.id,
            invitationId,
          },
          message: expect.any(String),
        },
      ])
      expect(JSON.stringify(warnings)).not.toContain(member.email)
      // The rollback undoes the connection record too.
      expect(await connectionCount(registrationId)).toBe(0)
      expect(await linkCount(subject)).toBe(0)
      expect(await lifecycleOf(member.id)).toEqual({ state: 'retired', version: removedVersion })
      expect(await memberships(member.id)).toEqual([
        { team_id: teamId, role: 'member', status: 'deleted' },
      ])
      expect(await activeSessions(member.id)).toBe(0)
      expect(await records(member.id)).toEqual([
        {
          invitation_id: invitationId,
          status: withdrawal === 'record cancelled' ? 'cancelled' : 'pending',
          restored_lifecycle_version: null,
        },
      ])
    }
  )

  it('a restore invitation the sign-in could not apply rolls the restore back and answers account_disabled', async () => {
    // Never seeded, so the connection record exists only if the sign-in commits.
    const registrationId = 'fake-member-restore-not-applied'
    const fake = unseededFake(registrationId)
    const teamId = await seedTeam('not-applied')
    const { member, subject, removedVersion } = await removedUnlinkedMember('not-applied', [
      { teamId, role: 'member' },
    ])
    const invitationId = await restoreInvitation(member, [{ teamId, role: 'member' }])
    const proof = await invitationProof(
      fake,
      { sub: subject, email: member.email, email_verified: true },
      { invitationId, invitedEmail: member.email }
    )

    // Resolution locks the restore invitation pending, so its acceptance
    // finding no pending row is a fault: the single-use transition of the
    // restore invitation is not run and answers no row. Every other
    // statement runs, the restore's included.
    const seen = { restoreWrites: 0, acceptancesDropped: 0 }
    const droppingTheRestoreAcceptance: TransactionRunner = work =>
      committed(db => {
        const query: DbClient['query'] = async (text, values) => {
          if (
            /UPDATE invitations\s+SET status = 'accepted'/.test(text) &&
            values?.[0] === invitationId
          ) {
            seen.acceptancesDropped += 1
            return { command: 'UPDATE', rowCount: 0, oid: 0, rows: [], fields: [] } as never
          }
          const result = await db.query(text, values)
          if (/SET lifecycle_state = 'active',\s+retired_at = NULL/.test(text)) {
            seen.restoreWrites += 1
          }
          return result
        }
        return work(
          new Proxy(db, {
            get: (target, key) => (key === 'query' ? query : Reflect.get(target, key)),
          })
        )
      })
    const warnings: Array<{ fields: Record<string, unknown>; message: unknown }> = []
    const warn = vi.spyOn(rootLogger, 'warn').mockImplementation(((
      fields: Record<string, unknown>,
      message: unknown
    ) => {
      warnings.push({ fields, message })
    }) as never)
    let outcome: OidcMemberSignInResult
    try {
      outcome = await signIn(fake, proof, { transaction: droppingTheRestoreAcceptance })
    } finally {
      warn.mockRestore()
    }

    // The restore ran, and only the restore invitation's acceptance was dropped.
    expect(seen).toEqual({ restoreWrites: 1, acceptancesDropped: 1 })
    expect(outcome).toEqual({ status: 'refused', reason: 'account_disabled' })
    expect(
      warnings.filter(entry => entry.fields.event === 'oidc_member_restore_invitation_not_applied')
    ).toEqual([
      {
        fields: {
          component: 'oidc_member_sign_in',
          event: 'oidc_member_restore_invitation_not_applied',
          userId: member.id,
          invitationId,
        },
        message: expect.any(String),
      },
    ])
    expect(JSON.stringify(warnings)).not.toContain(member.email)
    // The rollback undoes the restore, the link and the connection record.
    expect(await connectionCount(registrationId)).toBe(0)
    expect(await linkCount(subject)).toBe(0)
    expect(await userRow(member.id)).toMatchObject({
      lifecycle_state: 'retired',
      lifecycle_version: String(removedVersion),
    })
    expect(await memberships(member.id)).toEqual([
      { team_id: teamId, role: 'member', status: 'deleted' },
    ])
    expect(await activeSessions(member.id)).toBe(0)
    expect(await records(member.id)).toEqual([
      { invitation_id: invitationId, status: 'pending', restored_lifecycle_version: null },
    ])
    expect(await invitationState(invitationId)).toEqual({
      status: 'pending',
      accepted_user_id: null,
    })
  })

  it('a teamless restore signs in teamless', async () => {
    const previousTeam = await seedTeam('teamless-previous')
    const { member, subject, removedVersion } = await removedLinkedMember(defaultFake, 'teamless', [
      { teamId: previousTeam, role: 'admin' },
    ])
    const invitationId = await restoreInvitation(member, [])
    const proof = await invitationProof(
      defaultFake,
      { sub: subject, email: member.email, email_verified: true },
      { invitationId, invitedEmail: member.email }
    )

    // The Desktop completion: a code minted in the restore's transaction.
    const result = await signIn(defaultFake, proof, {
      completion: { kind: 'desktop_code', codeChallenge: s256Challenge(CODE_VERIFIER) },
    })

    expect(result).toMatchObject({
      status: 'desktop_code_issued',
      userId: member.id,
      teamless: true,
      invitationsApplied: 1,
    })
    if (result.status !== 'desktop_code_issued') throw new Error('no Desktop code was minted')
    expect(result.created).toStrictEqual({
      account: false,
      link: false,
      restored: { invitationId },
    })
    expect(await memberships(member.id)).toEqual([
      { team_id: previousTeam, role: 'admin', status: 'deleted' },
    ])
    expect(await userRow(member.id)).toEqual(activeAt(removedVersion + 1))

    // The code redeems for a teamless session at the restored generation.
    const redeemed = await redeemDesktopSignInCode({
      code: result.code,
      codeVerifier: CODE_VERIFIER,
      provider: defaultFake.provider,
      contract: 'v1',
      sessionPolicy,
    })
    if (redeemed.status !== 'signed_in') throw new Error(`redeem answered ${redeemed.status}`)
    expect(redeemed.body.me).toMatchObject({ id: member.id, teamId: null })
    expect(verifyExternalSessionToken(redeemed.body.token)).toMatchObject({
      userId: member.id,
      teamId: null,
      authGeneration: removedVersion + 1,
    })
    expect(await authenticates(redeemed.body.token)).toBe(true)
  })

  it.each(['v1', 'v2'] as const)(
    'the issued %s session works at the new generation',
    async contract => {
      const teamId = await seedTeam(`session-${contract}`)
      const { member, subject, removedVersion } = await removedLinkedMember(
        defaultFake,
        `session-${contract}`,
        [{ teamId, role: 'member' }]
      )
      const invitationId = await restoreInvitation(member, [{ teamId, role: 'member' }])
      const proof = await invitationProof(
        defaultFake,
        { sub: subject, email: member.email, email_verified: true },
        { invitationId, invitedEmail: member.email }
      )

      const result = signedIn(
        await signIn(defaultFake, proof, {
          completion: { kind: 'session', contract, sessionPolicy },
        })
      )

      expect(result.contract).toBe(contract)
      const authenticated = await authenticateExternalUserSession(result.token, {
        purpose: 'protected',
        policy: sessionPolicy,
      })
      expect(authenticated).toMatchObject({ status: 'authenticated', contract })
      if (authenticated.status !== 'authenticated') throw new Error('session did not authenticate')
      expect(authenticated.claims.userId).toBe(member.id)
      if (contract === 'v1') {
        // Signed with the generation read after the restore.
        expect(verifyExternalSessionToken(result.token)).toMatchObject({
          userId: member.id,
          teamId,
          authGeneration: removedVersion + 1,
        })
      } else {
        expect(await activeSessions(member.id)).toBe(1)
      }
    }
  )

  it('a session from before the removal stays refused after the restore', async () => {
    const teamId = await seedTeam('pre-removal-session')
    const member = await seedMember('pre-removal-session')
    const subject = uniqueLabel('pre-removal-session-subject')
    await seedLink(defaultFake.provider, subject, member.id)
    await addMember(teamId, member.id, 'member')
    const v2 = await createUserSession({
      userId: member.id,
      email: member.email,
      authenticationMethods: ['oidc'],
    })
    const v1 = await issueExternalUserSession(
      {
        contract: 'v1',
        userId: member.id,
        email: member.email,
        teamId,
        role: 'member',
        authenticationMethods: ['oidc'],
      },
      { policy: sessionPolicy }
    )
    // Witness: both work before the removal.
    expect(await authenticates(v2.token)).toBe(true)
    expect(await authenticates(v1.token)).toBe(true)
    await remove(member)
    const invitationId = await restoreInvitation(member, [{ teamId, role: 'member' }])
    const proof = await invitationProof(
      defaultFake,
      { sub: subject, email: member.email, email_verified: true },
      { invitationId, invitedEmail: member.email }
    )

    const restored = signedIn(await signIn(defaultFake, proof))

    expect(restored.created).toStrictEqual({
      account: false,
      link: false,
      restored: { invitationId },
    })
    expect(await authenticates(restored.token)).toBe(true)
    expect(await authenticates(v2.token)).toBe(false)
    expect(await authenticates(v1.token)).toBe(false)
  })

  it('refuses identity_conflict before any restore when the removed row is linked to another subject', async () => {
    const teamId = await seedTeam('other-subject')
    const { member, subject, removedVersion } = await removedLinkedMember(
      defaultFake,
      'other-subject',
      [{ teamId, role: 'member' }]
    )
    const invitationId = await restoreInvitation(member, [{ teamId, role: 'member' }])
    const otherSubject = uniqueLabel('other-subject-second')
    const before = await watchedTables()

    // A second subject with the member's verified address finds the row by email.
    const second = await invitationProof(
      defaultFake,
      { sub: otherSubject, email: member.email, email_verified: true },
      { invitationId, invitedEmail: member.email }
    )
    expect(await signIn(defaultFake, second)).toEqual({
      status: 'refused',
      reason: 'identity_conflict',
    })

    expect(await watchedTables()).toEqual(before)
    expect(await linkCount(otherSubject)).toBe(0)
    expect(await lifecycleOf(member.id)).toEqual({ state: 'retired', version: removedVersion })
    expect(await records(member.id)).toEqual([
      { invitation_id: invitationId, status: 'pending', restored_lifecycle_version: null },
    ])

    // Positive control: the linked subject itself is restored.
    const linked = await invitationProof(
      defaultFake,
      { sub: subject, email: member.email, email_verified: true },
      { invitationId, invitedEmail: member.email }
    )
    expect(signedIn(await signIn(defaultFake, linked)).userId).toBe(member.id)
    expect(await linkedSubjects(member.id)).toEqual([subject])
  })

  it('maps a withdrawn restore to account_disabled on the first run and on the 23505 rerun, without a retry of its own', async () => {
    const proof = await defaultFake.signIn({
      sub: uniqueLabel('withdrawn-restore-subject'),
      email: `${uniqueLabel('withdrawn-restore')}@fixture.test`,
      email_verified: true,
    })

    let firstRunCalls = 0
    const withdrawnAtOnce: TransactionRunner = async () => {
      firstRunCalls += 1
      throw new OidcRestoreWithdrawnError()
    }
    await expect(signIn(defaultFake, proof, { transaction: withdrawnAtOnce })).resolves.toEqual({
      status: 'refused',
      reason: 'account_disabled',
    })
    expect(firstRunCalls).toBe(1)

    let rerunCalls = 0
    const withdrawnOnRerun: TransactionRunner = async () => {
      rerunCalls += 1
      if (rerunCalls === 1) {
        throw Object.assign(new Error('duplicate key value violates unique constraint'), {
          code: '23505',
        })
      }
      throw new OidcRestoreWithdrawnError()
    }
    await expect(signIn(defaultFake, proof, { transaction: withdrawnOnRerun })).resolves.toEqual({
      status: 'refused',
      reason: 'account_disabled',
    })
    expect(rerunCalls).toBe(2)
  })
})
