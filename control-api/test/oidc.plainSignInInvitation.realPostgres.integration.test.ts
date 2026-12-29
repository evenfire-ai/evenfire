import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import {
  type DbClient,
  type DbTransactionClient,
  initDb,
  pool,
  withTransaction,
} from '../src/db.js'
import type { PinnedFetchOptions } from '../src/http/pinnedFetch.js'
import type {
  OidcMemberSignInPolicy,
  OidcProviderConfiguration,
} from '../src/oidc/configuration.js'
import type { VerifiedOidcIdentityProof } from '../src/oidc/protocol.js'
import type { EffectiveUserAccessPolicy } from '../src/services/access/userAccessPolicy.js'
import { s256Challenge } from '../src/services/auth/oidcDesktopSignInCode.js'
import {
  type OidcMemberSignInResult,
  signInOidcMember,
} from '../src/services/auth/oidcMemberSignIn.js'
import {
  type InvitationPurpose,
  insertInvitationForTeams,
} from '../src/services/directory/invitationStore.js'
import { acceptInvitationForEmailInTransaction } from '../src/services/directory/membership.js'
import type { InviteRole } from '../src/services/directory/types.js'
import { fakeChannelGateway } from './helpers/fakeChannelGateway.js'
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
 * A plain OIDC sign-in (no invitation link) while account creation is off.
 * When the provider proves the mailbox (`email_verified`
 * true) and the person is not a guest, the newest pending member invitation
 * to the verified address creates the account, exactly as the invitation
 * link's own invitation does. Every statement the app runs goes through a pool
 * whose connections start as `control_api_runtime`, so the grants are part of
 * what is proved. Fixtures, reads and the password acceptance that races the
 * sign-in use the owner pool.
 */

const holder = vi.hoisted(() => ({ pool: null as unknown as Pool }))
const network = vi.hoisted(() => ({ lookup: vi.fn(), transport: vi.fn() }))

vi.mock('node:dns/promises', () => ({ lookup: () => network.lookup() }))

vi.mock('../src/http/pinnedFetch.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/http/pinnedFetch.js')>()
  return {
    ...actual,
    pinnedFetch: (url: string, field: string, options: PinnedFetchOptions = {}) =>
      actual.pinnedFetch(url, field, { ...options, transport: input => network.transport(input) }),
  }
})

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
})

afterEach(() => {
  vi.unstubAllEnvs()
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

const ENTRA_TENANT_ID = '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f'
const ENTRA_ISSUER = `https://login.microsoftonline.com/${ENTRA_TENANT_ID}/v2.0`
const MEMBER_ROLE = 'Evenfire.Member'

const WATCHED_TABLES = [
  'users',
  'profiles',
  'user_oidc_links',
  'team_members',
  'invitations',
  'external_user_sessions',
]

const sessionPolicy: EffectiveUserAccessPolicy = Object.freeze({
  policyVersion: '1',
  policyRevision: 'oidc-plain-sign-in-invitation-fixture',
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

function settle<T>(promise: Promise<T>): Promise<PromiseSettledResult<T>> {
  return promise.then(
    value => ({ status: 'fulfilled', value }),
    (reason: unknown) => ({ status: 'rejected', reason })
  )
}

function valueOf<T>(outcome: PromiseSettledResult<T>): T {
  if (outcome.status === 'rejected') throw outcome.reason
  return outcome.value
}

function signedIn(result: OidcMemberSignInResult) {
  if (result.status === 'refused') {
    throw new Error(`expected signed_in, got refused: ${result.reason}`)
  }
  if (result.status !== 'signed_in') throw new Error(`expected signed_in, got ${result.status}`)
  return result
}

/** Teams sorted as membershipsOf returns them. */
function byTeam(rows: Array<{ team_id: string; role: string }>) {
  return [...rows].sort((a, b) => (a.team_id < b.team_id ? -1 : a.team_id > b.team_id ? 1 : 0))
}

describeRealPostgres('OIDC plain sign-in with a pending invitation on real PostgreSQL', () => {
  const database = `oidc_plain_sign_in_invitation_${randomBytes(6).toString('hex')}`
  let adminPool: Pool
  /** The database owner: schema, fixtures and every read a test makes. */
  let testPool: Pool
  /** `control_api_runtime`: every statement the app runs. */
  let runtimePool: Pool
  /** The non-Entra default: account creation is off. */
  let defaultFake: OidcMemberSignInFakeProvider

  // The mocked db.js transaction: it runs on holder.pool, the runtime pool.
  const committed: TransactionRunner = work => withTransaction(work)

  function policyOf(fake: OidcMemberSignInFakeProvider): OidcMemberSignInPolicy {
    const policy = fake.provider.memberSignIn
    if (!policy) throw new Error('fake provider has member sign-in switched off')
    return policy
  }

  /**
   * An Entra registration that admits guests holding the member role, with
   * account creation off. Configuration gives every Entra issuer account
   * creation (`entra`), so an `xms_edov` proof or a guest never meets
   * creation off through a loaded configuration today. This policy turns it
   * off to prove the plain sign-in's mailbox-proof and guest conditions hold
   * by themselves, should that ever change.
   */
  function entraCreationOff(registrationId: string): {
    fake: OidcMemberSignInFakeProvider
    policy: OidcMemberSignInPolicy
  } {
    const fake = createOidcMemberSignInFakeProvider({
      issuer: ENTRA_ISSUER,
      memberSignInEnv: {
        CONTROL_API_OIDC_REGISTRATION_ID: registrationId,
        CONTROL_API_OIDC_TENANT_ID: ENTRA_TENANT_ID,
        CONTROL_API_OIDC_REQUIRED_CLAIM_NAME: 'roles',
        CONTROL_API_OIDC_REQUIRED_CLAIM_VALUE: MEMBER_ROLE,
        CONTROL_API_OIDC_ALLOW_GUESTS: 'true',
      },
    })
    const loaded = policyOf(fake)
    expect(loaded).toMatchObject({ accountCreation: 'entra', allowGuests: true })
    return { fake, policy: Object.freeze({ ...loaded, accountCreation: 'disabled' as const }) }
  }

  function signIn(
    fake: OidcMemberSignInFakeProvider,
    proof: VerifiedOidcIdentityProof,
    options: { policy?: OidcMemberSignInPolicy; transaction?: TransactionRunner } = {}
  ): Promise<OidcMemberSignInResult> {
    return signInOidcMember(
      {
        gateway: fakeChannelGateway({ channels: [] }),
        proof,
        provider: fake.provider,
        policy: options.policy ?? policyOf(fake),
        completion: { kind: 'session', contract: 'v2', sessionPolicy },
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
    return { ...proof, signInContext: { kind: 'invitation', ...invitation } }
  }

  async function seedConnection(provider: OidcProviderConfiguration): Promise<void> {
    await testPool.query(
      `INSERT INTO oidc_connections (id, issuer, client_id) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING`,
      [provider.registrationId, provider.issuer, provider.clientId]
    )
  }

  async function seedTeam(label: string): Promise<string> {
    const id = randomUUID()
    await testPool.query(`INSERT INTO teams (id, name) VALUES ($1, $2)`, [id, uniqueLabel(label)])
    return id
  }

  async function seedUser(email: string): Promise<string> {
    const result = await testPool.query<{ id: string }>(
      `INSERT INTO users (email, name) VALUES ($1, 'Existing Member') RETURNING id::text AS id`,
      [email]
    )
    return result.rows[0]!.id
  }

  async function seedLink(
    provider: OidcProviderConfiguration,
    subject: string,
    userId: string
  ): Promise<void> {
    await testPool.query(
      `INSERT INTO user_oidc_links (connection_id, issuer, subject, user_id)
       VALUES ($1, $2, $3, $4::uuid)`,
      [provider.registrationId, provider.issuer, subject, userId]
    )
  }

  async function retireUser(userId: string): Promise<void> {
    const actor = await testPool.query<{ id: string }>(
      `INSERT INTO control_admin_users (username, email, password_hash, role, status, session_version)
       VALUES ($1, $1, 'fake-password-hash', 'admin', 'active', 1)
       RETURNING id::text AS id`,
      [`${uniqueLabel('retiring-admin')}@fixture.test`]
    )
    const actorId = actor.rows[0]!.id
    const operation = await testPool.query<{ id: string }>(
      `INSERT INTO desktop_user_retirement_operations(
         actor_type, actor_control_admin_id, target_user_id,
         idempotency_key_hash, request_fingerprint, reason, request_id
       )
       VALUES ('control_admin', $1::uuid, $2::uuid, repeat('a', 64), repeat('b', 64),
               'oidc plain sign-in fixture', 'oidc-plain-sign-in-fixture')
       RETURNING id::text AS id`,
      [actorId, userId]
    )
    const operationId = operation.rows[0]!.id
    await testPool.query(
      `UPDATE users
          SET lifecycle_state = 'retired',
              retired_at = NOW(),
              retirement_reason = 'oidc plain sign-in fixture',
              retired_by_type = 'control_admin',
              retired_by_control_admin_id = $3::uuid,
              retirement_request_id = 'oidc-plain-sign-in-fixture',
              retirement_operation_id = $2::uuid,
              lifecycle_version = lifecycle_version + 1,
              updated_at = NOW()
        WHERE id = $1::uuid`,
      [userId, operationId, actorId]
    )
    await testPool.query(
      `UPDATE desktop_user_retirement_operations
          SET status = 'completed', outcome = 'retired', lifecycle_version = 2,
              lifecycle_operation_id = id, completed_at = NOW()
        WHERE id = $1::uuid`,
      [operationId]
    )
  }

  /** Runs `then` after each email lookup, with the number of accounts it found. */
  function afterEmailLookup(then: (rows: number) => Promise<void>): TransactionRunner {
    // Only the lookup has LIMIT 2; the reselect after the insert does not.
    const emailLookup = /FROM users\s+WHERE lower\(email\) = lower\(\$1\)[\s\S]*LIMIT 2/
    return work =>
      committed(db => {
        const query: DbTransactionClient['query'] = async (text, values) => {
          const result = await db.query(text, values)
          if (emailLookup.test(text)) await then(result.rowCount ?? 0)
          return result
        }
        return work(
          new Proxy(db, {
            get: (target, key) => (key === 'query' ? query : Reflect.get(target, key)),
          })
        )
      })
  }

  /** A pending invitation written by the directory's own invitation insert. */
  async function seedInvitation(input: {
    email: string
    /** The primary team, as a `member`. */
    teamId: string
    /** Further teams, after the primary one. */
    moreTeams?: ReadonlyArray<{ teamId: string; role: InviteRole }>
    purpose?: InvitationPurpose
  }): Promise<string> {
    const created = await insertInvitationForTeams(testPool, {
      inviteeName: 'Invited Member',
      email: input.email,
      teamAssignments: [{ teamId: input.teamId, role: 'member' }, ...(input.moreTeams ?? [])],
      purpose: input.purpose ?? 'member_invitation',
      status: 'pending',
    })
    return created.invitation.id
  }

  async function invitationState(id: string) {
    const result = await testPool.query<{ status: string; accepted_user_id: string | null }>(
      `SELECT status, accepted_user_id::text AS accepted_user_id FROM invitations WHERE id = $1`,
      [id]
    )
    return result.rows[0]
  }

  async function membershipsOf(userId: string) {
    const result = await testPool.query<{ team_id: string; role: string }>(
      `SELECT team_id::text AS team_id, role FROM team_members
        WHERE user_id = $1::uuid AND status = 'active' ORDER BY team_id`,
      [userId]
    )
    return result.rows
  }

  async function storedEmailOf(userId: string): Promise<string | undefined> {
    const result = await testPool.query<{ email: string }>(
      `SELECT email FROM users WHERE id = $1::uuid`,
      [userId]
    )
    return result.rows[0]?.email
  }

  async function linkCount(subject: string): Promise<number> {
    const result = await testPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM user_oidc_links WHERE subject = $1`,
      [subject]
    )
    return result.rows[0]!.n
  }

  async function profileCount(userId: string): Promise<number> {
    const result = await testPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM profiles WHERE user_id = $1::uuid`,
      [userId]
    )
    return result.rows[0]!.n
  }

  async function connectionCount(registrationId: string): Promise<number> {
    const result = await testPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM oidc_connections WHERE id = $1`,
      [registrationId]
    )
    return result.rows[0]!.n
  }

  async function userCount(email: string): Promise<number> {
    const result = await testPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM users WHERE lower(email) = lower($1)`,
      [email]
    )
    return result.rows[0]!.n
  }

  async function desktopCodeCount(): Promise<number> {
    const result = await testPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM oidc_desktop_sign_in_codes`
    )
    return result.rows[0]!.n
  }

  async function desktopCodesOf(userId: string) {
    const result = await testPool.query<{
      team_id: string | null
      code_challenge: string
      registration_id: string
    }>(
      `SELECT team_id::text AS team_id, code_challenge, registration_id
         FROM oidc_desktop_sign_in_codes WHERE user_id = $1::uuid`,
      [userId]
    )
    return result.rows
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

  /**
   * Resolves true once another backend in this database waits on a row or key
   * lock, or false once `signingIn` settles without having waited: a sign-in
   * that never reached the lock then fails on its outcome.
   */
  async function waitForLockWaiter(signingIn: Promise<unknown>): Promise<boolean> {
    let settled = false
    const markSettled = () => {
      settled = true
    }
    void signingIn.then(markSettled, markSettled)
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const waiting = await adminPool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = $1 AND wait_event_type = 'Lock'`,
        [database]
      )
      if (waiting.rows[0]!.n > 0) return true
      if (settled) return false
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error('no transaction ever waited on a lock')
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
    // Through the only two ways the app reaches the database: the mocked db.js
    // transaction and pool. Both read holder.pool, so a suite that stopped
    // pointing it at the runtime pool would run every sign-in as the owner.
    const transactionRole = await withTransaction(db => db.query('SELECT current_user'))
    expect(transactionRole.rows).toEqual([{ current_user: 'control_api_runtime' }])
    const poolRole = await pool.query<{ current_user: string }>('SELECT current_user')
    expect(poolRole.rows).toEqual([{ current_user: 'control_api_runtime' }])

    defaultFake = createOidcMemberSignInFakeProvider()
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

  it('creates the invited account on a plain sign-in with email_verified true', async () => {
    const newMemberTeamId = await seedTeam('plain-new-member-team')
    const fake = createOidcMemberSignInFakeProvider({
      memberSignInEnv: {
        CONTROL_API_OIDC_REGISTRATION_ID: 'fake-plain-invitation-creates',
        CONTROL_API_OIDC_NEW_MEMBER_TEAM_ID: newMemberTeamId,
      },
    })
    await seedConnection(fake.provider)
    expect(policyOf(fake)).toMatchObject({ accountCreation: 'disabled', newMemberTeamId })
    const alice = `${uniqueLabel('alice')}@fixture.test`
    const subject = uniqueLabel('plain-creates-subject')
    const firstTeamId = await seedTeam('plain-first-team')
    const secondTeamId = await seedTeam('plain-second-team')
    const invitationId = await seedInvitation({
      email: alice,
      teamId: firstTeamId,
      moreTeams: [{ teamId: secondTeamId, role: 'inviter' }],
    })
    // A plain sign-in: no invitation link, so no sign-in context.
    const proof = await fake.signIn({ sub: subject, email: alice, email_verified: true })
    expect(proof.signInContext).toBeNull()

    const outcome = await signIn(fake, proof)
    expect(outcome.status).toBe('signed_in')
    const result = signedIn(outcome)
    expect(result.created).toStrictEqual({
      account: true,
      link: true,
      byInvitation: true,
      plainSignIn: true,
    })
    expect(result.invitationsApplied).toBe(1)
    expect(await userCount(alice)).toBe(1)
    expect(await profileCount(result.userId)).toBe(1)
    expect(await linkCount(subject)).toBe(1)
    expect(await invitationState(invitationId)).toEqual({
      status: 'accepted',
      accepted_user_id: result.userId,
    })
    // Only the invitation's teams: no new-member team.
    expect(await membershipsOf(result.userId)).toEqual(
      byTeam([
        { team_id: firstTeamId, role: 'member' },
        { team_id: secondTeamId, role: 'inviter' },
      ])
    )
  })

  it('applies to a Desktop sign-in: email_verified true creates the invited account and mints a code for the invited team, false refuses writing nothing', async () => {
    const codeChallenge = s256Challenge('fixture-plain-desktop-verifier-'.padEnd(43, 'v'))
    // As the Desktop route runs it: the attempt carries its Desktop context,
    // not an invitation, and completes with a one-use code.
    const desktopSignIn = async (claims: FakeIdTokenClaims) => {
      const proof = await defaultFake.signIn(claims)
      return signInOidcMember(
        {
          gateway: fakeChannelGateway({ channels: [] }),
          proof: { ...proof, signInContext: { kind: 'desktop_sign_in', codeChallenge } },
          provider: defaultFake.provider,
          policy: policyOf(defaultFake),
          completion: { kind: 'desktop_code', codeChallenge },
        },
        { transaction: committed }
      )
    }
    const email = `${uniqueLabel('desktop-plain')}@fixture.test`
    const subject = uniqueLabel('desktop-plain-subject')
    const teamId = await seedTeam('desktop-plain-team')
    const invitationId = await seedInvitation({ email, teamId })
    const before = await watchedTables()
    const codesBefore = await desktopCodeCount()

    expect(await desktopSignIn({ sub: subject, email, email_verified: false })).toEqual({
      status: 'refused',
      reason: 'email_unverified',
    })
    expect(await watchedTables()).toEqual(before)
    expect(await desktopCodeCount()).toBe(codesBefore)
    expect(await userCount(email)).toBe(0)
    expect(await invitationState(invitationId)).toEqual({
      status: 'pending',
      accepted_user_id: null,
    })

    const minted = await desktopSignIn({ sub: subject, email, email_verified: true })
    if (minted.status !== 'desktop_code_issued') {
      throw new Error(`expected desktop_code_issued, got ${JSON.stringify(minted)}`)
    }
    expect(minted.created).toStrictEqual({
      account: true,
      link: true,
      byInvitation: true,
      plainSignIn: true,
    })
    expect(minted).toMatchObject({ teamless: false, invitationsApplied: 1 })
    expect(await userCount(email)).toBe(1)
    expect(await linkCount(subject)).toBe(1)
    expect(await invitationState(invitationId)).toEqual({
      status: 'accepted',
      accepted_user_id: minted.userId,
    })
    expect(await membershipsOf(minted.userId)).toEqual([{ team_id: teamId, role: 'member' }])
    // The one code, for the invited team, bound to the Desktop's challenge.
    expect(await desktopCodesOf(minted.userId)).toEqual([
      {
        team_id: teamId,
        code_challenge: codeChallenge,
        registration_id: defaultFake.provider.registrationId,
      },
    ])
  })

  it('refuses no_account for an xms_edov proof, a guest or no pending invitation, and email_unverified for email_verified false, writing nothing', async () => {
    const entra = entraCreationOff('fake-plain-invitation-entra')
    await seedConnection(entra.fake.provider)
    const memberOf = (email: string, subject: string) => ({
      sub: subject,
      tid: ENTRA_TENANT_ID,
      roles: [MEMBER_ROLE],
      email,
    })

    type Case = Readonly<{
      label: string
      fake: OidcMemberSignInFakeProvider
      policy?: OidcMemberSignInPolicy
      /** The refused attempt's claims, for an address with or without an invitation. */
      refused: (email: string, subject: string) => FakeIdTokenClaims
      reason: 'no_account' | 'email_unverified' | 'provider_configuration'
      /** Invitations seeded before the refusal; the positive control adds a pending one. */
      seedRefused: (email: string, teamId: string) => Promise<string[]>
      /** The same person with a mailbox proof, a member and a pending invitation. */
      control: (email: string, subject: string) => FakeIdTokenClaims
    }>
    const pendingInvitation = async (email: string, teamId: string) => [
      await seedInvitation({ email, teamId }),
    ]
    const cases: Case[] = [
      {
        // Entra's domain-only proof: oidcEmailState accepts it as verified.
        label: 'xms_edov',
        fake: entra.fake,
        policy: entra.policy,
        refused: (email, subject) => ({ ...memberOf(email, subject), xms_edov: true }),
        reason: 'no_account',
        seedRefused: pendingInvitation,
        control: (email, subject) => ({ ...memberOf(email, subject), email_verified: true }),
      },
      {
        // Neither claim: the app registration does not send the proof.
        label: 'entra without email_verified',
        fake: entra.fake,
        policy: entra.policy,
        refused: (email, subject) => memberOf(email, subject),
        reason: 'provider_configuration',
        seedRefused: pendingInvitation,
        control: (email, subject) => ({ ...memberOf(email, subject), email_verified: true }),
      },
      {
        label: 'email_verified absent',
        fake: defaultFake,
        refused: (email, subject) => ({ sub: subject, email }),
        reason: 'email_unverified',
        seedRefused: pendingInvitation,
        control: (email, subject) => ({ sub: subject, email, email_verified: true }),
      },
      {
        label: 'guest',
        fake: entra.fake,
        policy: entra.policy,
        refused: (email, subject) => ({
          ...memberOf(email, subject),
          email_verified: true,
          acct: 1,
        }),
        reason: 'no_account',
        seedRefused: pendingInvitation,
        control: (email, subject) => ({ ...memberOf(email, subject), email_verified: true }),
      },
      {
        // Refused before the account lookup, as every unverified email is.
        label: 'email_verified false',
        fake: defaultFake,
        refused: (email, subject) => ({ sub: subject, email, email_verified: false }),
        reason: 'email_unverified',
        seedRefused: pendingInvitation,
        control: (email, subject) => ({ sub: subject, email, email_verified: true }),
      },
      {
        // Invitations to the address, none of them a pending, unexpired member invitation.
        label: 'no pending invitation',
        fake: defaultFake,
        refused: (email, subject) => ({ sub: subject, email, email_verified: true }),
        reason: 'no_account',
        seedRefused: async (email, teamId) => {
          const revoked = await seedInvitation({ email, teamId })
          await testPool.query(`UPDATE invitations SET status = 'revoked' WHERE id = $1`, [revoked])
          const expired = await seedInvitation({ email, teamId })
          await testPool.query(
            `UPDATE invitations SET expires_at = now() - interval '1 minute' WHERE id = $1`,
            [expired]
          )
          // Accepted with no account at the address, so nothing resolves by email.
          const accepted = await seedInvitation({ email, teamId })
          await testPool.query(
            `UPDATE invitations SET status = 'accepted', accepted_at = now() WHERE id = $1`,
            [accepted]
          )
          const desktopAccess = await seedInvitation({
            email,
            teamId,
            purpose: 'admin_desktop_access',
          })
          const passwordReset = await seedInvitation({
            email,
            teamId,
            purpose: 'password_reset',
          })
          return [revoked, expired, accepted, desktopAccess, passwordReset]
        },
        control: (email, subject) => ({ sub: subject, email, email_verified: true }),
      },
    ]

    for (const entry of cases) {
      const email = `${uniqueLabel(entry.label.replaceAll(' ', '-'))}@fixture.test`
      const subject = uniqueLabel(`refused-${entry.label.replaceAll(' ', '-')}-subject`)
      const teamId = await seedTeam(`refused-${entry.label.replaceAll(' ', '-')}`)
      const seeded = await entry.seedRefused(email, teamId)
      const statusesBefore = await Promise.all(seeded.map(id => invitationState(id)))
      const proof = await entry.fake.signIn(entry.refused(email, subject))
      expect(proof.signInContext, entry.label).toBeNull()
      const before = await watchedTables()

      expect(await signIn(entry.fake, proof, { policy: entry.policy }), entry.label).toEqual({
        status: 'refused',
        reason: entry.reason,
        ...(entry.reason === 'provider_configuration'
          ? { cause: 'email_domain_claim_missing' }
          : {}),
      })
      expect(await watchedTables(), entry.label).toEqual(before)
      expect(await userCount(email), entry.label).toBe(0)
      expect(await linkCount(subject), entry.label).toBe(0)
      expect(await Promise.all(seeded.map(id => invitationState(id))), entry.label).toEqual(
        statusesBefore
      )

      // Positive control: the same person, with a mailbox proof, as a member,
      // and a pending invitation, reaches the plain sign-in's creation.
      const pending =
        entry.label === 'no pending invitation'
          ? await seedInvitation({ email, teamId })
          : seeded[0]!
      const control = await entry.fake.signIn(entry.control(email, subject))
      const created = signedIn(await signIn(entry.fake, control, { policy: entry.policy }))
      expect(created.created, entry.label).toStrictEqual({
        account: true,
        link: true,
        byInvitation: true,
        plainSignIn: true,
      })
      expect(await invitationState(pending), entry.label).toEqual({
        status: 'accepted',
        accepted_user_id: created.userId,
      })
      expect(await membershipsOf(created.userId), entry.label).toEqual([
        { team_id: teamId, role: 'member' },
      ])
    }
  })

  it('refuses not_eligible without the required claim although an invitation is pending, writing nothing', async () => {
    // Never seeded: eligibility is decided before the connection record is written.
    const registrationId = 'fake-plain-invitation-required-claim'
    const fake = createOidcMemberSignInFakeProvider({
      memberSignInEnv: {
        CONTROL_API_OIDC_REGISTRATION_ID: registrationId,
        CONTROL_API_OIDC_REQUIRED_CLAIM_NAME: 'groups',
        CONTROL_API_OIDC_REQUIRED_CLAIM_VALUE: 'evenfire-members',
      },
    })
    expect(policyOf(fake)).toMatchObject({
      accountCreation: 'disabled',
      requiredClaim: { name: 'groups', value: 'evenfire-members' },
    })
    const alice = `${uniqueLabel('alice')}@fixture.test`
    const subject = uniqueLabel('plain-required-claim-subject')
    const teamId = await seedTeam('plain-required-claim-team')
    const invitationId = await seedInvitation({ email: alice, teamId })
    const claims = { sub: subject, email: alice, email_verified: true }
    const proof = await fake.signIn(claims)
    expect(proof.signInContext).toBeNull()
    const before = await watchedTables()

    expect(await signIn(fake, proof)).toEqual({ status: 'refused', reason: 'not_eligible' })
    expect(await watchedTables()).toEqual(before)
    expect(await connectionCount(registrationId)).toBe(0)
    expect(await userCount(alice)).toBe(0)
    expect(await linkCount(subject)).toBe(0)
    expect(await invitationState(invitationId)).toEqual({
      status: 'pending',
      accepted_user_id: null,
    })

    // Positive control: with the claim, the same plain sign-in creates the
    // account from the pending invitation.
    const withClaim = await fake.signIn({ ...claims, groups: ['evenfire-members'] })
    const result = signedIn(await signIn(fake, withClaim))
    expect(result.created).toStrictEqual({
      account: true,
      link: true,
      byInvitation: true,
      plainSignIn: true,
    })
    expect(await invitationState(invitationId)).toEqual({
      status: 'accepted',
      accepted_user_id: result.userId,
    })
    expect(await membershipsOf(result.userId)).toEqual([{ team_id: teamId, role: 'member' }])
  })

  it('a withdrawn invitation still answers no_account', async () => {
    // Never seeded, so the connection record exists only if the sign-in commits.
    const registrationId = 'fake-plain-invitation-revoke-race'
    const fake = createOidcMemberSignInFakeProvider({
      memberSignInEnv: { CONTROL_API_OIDC_REGISTRATION_ID: registrationId },
    })
    const alice = `${uniqueLabel('alice')}@fixture.test`
    const subject = uniqueLabel('plain-revoke-race-subject')
    const teamId = await seedTeam('plain-revoke-race-team')
    const invitationId = await seedInvitation({ email: alice, teamId })
    const proof = await fake.signIn({ sub: subject, email: alice, email_verified: true })
    expect(proof.signInContext).toBeNull()

    const revoke = await testPool.connect()
    let signingIn: Promise<PromiseSettledResult<OidcMemberSignInResult>> | undefined
    let waited = false
    try {
      await revoke.query('BEGIN')
      // The statement revokePendingInvitation runs, left uncommitted.
      const revoked = await revoke.query(
        `UPDATE invitations SET status = 'revoked' WHERE id = $1 AND status = 'pending'`,
        [invitationId]
      )
      expect(revoked.rowCount).toBe(1)
      signingIn = settle(signIn(fake, proof))
      waited = await waitForLockWaiter(signingIn)
      await revoke.query('COMMIT')
    } catch (error) {
      await revoke.query('ROLLBACK')
      throw error
    } finally {
      revoke.release()
      if (signingIn) await signingIn
    }

    expect(valueOf(await signingIn!)).toEqual({ status: 'refused', reason: 'no_account' })
    expect(await userCount(alice)).toBe(0)
    expect(await linkCount(subject)).toBe(0)
    // The rollback undoes the connection record too.
    expect(await connectionCount(registrationId)).toBe(0)
    expect(await invitationState(invitationId)).toEqual({
      status: 'revoked',
      accepted_user_id: null,
    })
    expect(waited, 'the sign-in waited on the invitation lock').toBe(true)
  })

  it('the newest pending invitation creates the account', async () => {
    const alice = `${uniqueLabel('alice')}@fixture.test`
    const subject = uniqueLabel('plain-newest-subject')
    const olderTeamId = await seedTeam('plain-newest-older-team')
    const newerTeamId = await seedTeam('plain-newest-newer-team')
    const olderInvitationId = await seedInvitation({ email: alice, teamId: olderTeamId })
    const newerInvitationId = await seedInvitation({ email: alice, teamId: newerTeamId })
    // The newest is decided by created_at, then by the random id: make the order explicit.
    await testPool.query(
      `UPDATE invitations SET created_at = created_at - INTERVAL '1 hour' WHERE id = $1`,
      [olderInvitationId]
    )
    const proof = await defaultFake.signIn({ sub: subject, email: alice, email_verified: true })
    expect(proof.signInContext).toBeNull()

    // Both invitations are applied to the new account, so which one created
    // it shows only when they part between the unlocked read that picks it
    // and its locked re-check: the older one is revoked, committed, right
    // after that read. The newest still qualifies and creates the account;
    // had the older one been picked, its re-check would withdraw the sign-in.
    const picked: string[] = []
    const revokingOlderAfterPick: TransactionRunner = work =>
      committed(db => {
        const query: DbTransactionClient['query'] = async (text, values) => {
          const result = await db.query(text, values)
          if (picked.length === 0 && /FROM invitations[\s\S]*ORDER BY created_at/.test(text)) {
            picked.push(String((result.rows[0] as { id: unknown } | undefined)?.id))
            const revoked = await testPool.query(
              `UPDATE invitations SET status = 'revoked' WHERE id = $1 AND status = 'pending'`,
              [olderInvitationId]
            )
            expect(revoked.rowCount).toBe(1)
          }
          return result
        }
        return work(
          new Proxy(db, {
            get: (target, key) => (key === 'query' ? query : Reflect.get(target, key)),
          })
        )
      })

    const result = signedIn(
      await signIn(defaultFake, proof, { transaction: revokingOlderAfterPick })
    )

    expect(result.created).toStrictEqual({
      account: true,
      link: true,
      byInvitation: true,
      plainSignIn: true,
    })
    expect(result.invitationsApplied).toBe(1)
    expect(await invitationState(newerInvitationId)).toEqual({
      status: 'accepted',
      accepted_user_id: result.userId,
    })
    expect(await invitationState(olderInvitationId)).toEqual({
      status: 'revoked',
      accepted_user_id: null,
    })
    expect(await membershipsOf(result.userId)).toEqual([{ team_id: newerTeamId, role: 'member' }])
    expect(picked).toEqual([newerInvitationId])
  })

  it.each([
    ['someone else', (local: string) => `other-${local}`],
    ['the same name with a plus-tag', (local: string) => `${local}+team`],
    ['the same name with a dot', (local: string) => `${local.slice(0, 2)}.${local.slice(2)}`],
  ])('never creates an account from a pending invitation to %s', async (_label, otherLocalPart) => {
    const local = uniqueLabel('bea')
    const alice = `${local}@fixture.test`
    const invited = `${otherLocalPart(local)}@fixture.test`
    const subject = uniqueLabel('plain-other-address-subject')
    const otherTeamId = await seedTeam('plain-other-address-team')
    const otherInvitationId = await seedInvitation({ email: invited, teamId: otherTeamId })
    const claims = { sub: subject, email: alice, email_verified: true }
    const proof = await defaultFake.signIn(claims)
    const before = await watchedTables()

    expect(await signIn(defaultFake, proof)).toEqual({ status: 'refused', reason: 'no_account' })
    expect(await watchedTables()).toEqual(before)
    expect(await userCount(alice)).toBe(0)
    expect(await invitationState(otherInvitationId)).toEqual({
      status: 'pending',
      accepted_user_id: null,
    })

    // With an invitation of their own, older than the other one, the person
    // gets their own, whatever the case of the claim.
    const ownTeamId = await seedTeam('plain-own-address-team')
    const ownInvitationId = await seedInvitation({ email: alice, teamId: ownTeamId })
    await testPool.query(
      `UPDATE invitations SET created_at = created_at - INTERVAL '1 hour' WHERE id = $1`,
      [ownInvitationId]
    )
    const upperCased = await defaultFake.signIn({ ...claims, email: alice.toUpperCase() })
    const result = signedIn(await signIn(defaultFake, upperCased))
    expect(result.created).toStrictEqual({
      account: true,
      link: true,
      byInvitation: true,
      plainSignIn: true,
    })
    expect(await storedEmailOf(result.userId)).toBe(alice)
    expect(await invitationState(ownInvitationId)).toEqual({
      status: 'accepted',
      accepted_user_id: result.userId,
    })
    expect(await invitationState(otherInvitationId)).toEqual({
      status: 'pending',
      accepted_user_id: null,
    })
    expect(await membershipsOf(result.userId)).toEqual([{ team_id: ownTeamId, role: 'member' }])
  })

  it('ignores case between the invitation address and the claim', async () => {
    const local = uniqueLabel('ana')
    const teamId = await seedTeam('plain-case-team')
    const invitationId = await seedInvitation({ email: `${local}@fixture.test`, teamId })
    // The directory's insert lower-cases; a row from before that rule keeps
    // the address as typed.
    const invited = `${local.toUpperCase().slice(0, 1)}${local.slice(1)}@Fixture.Test`
    await testPool.query(`UPDATE invitations SET email = $2 WHERE id = $1`, [invitationId, invited])
    const claimed = `${local.toUpperCase()}@fixture.test`
    expect(new Set([invited, claimed, `${local}@fixture.test`]).size).toBe(3)
    const subject = uniqueLabel('plain-case-subject')
    const proof = await defaultFake.signIn({ sub: subject, email: claimed, email_verified: true })

    const result = signedIn(await signIn(defaultFake, proof))
    expect(result.created).toStrictEqual({
      account: true,
      link: true,
      byInvitation: true,
      plainSignIn: true,
    })
    expect(await storedEmailOf(result.userId)).toBe(`${local}@fixture.test`)
    expect(await invitationState(invitationId)).toEqual({
      status: 'accepted',
      accepted_user_id: result.userId,
    })
    expect(await membershipsOf(result.userId)).toEqual([{ team_id: teamId, role: 'member' }])
  })

  it('a link attempt whose own invitation no longer qualifies does not take the newest pending one', async () => {
    const alice = `${uniqueLabel('alice')}@fixture.test`
    const subject = uniqueLabel('link-own-invitation-subject')
    const linkTeamId = await seedTeam('link-own-invitation-team')
    const newerTeamId = await seedTeam('link-newer-invitation-team')
    const linkInvitationId = await seedInvitation({ email: alice, teamId: linkTeamId })
    await testPool.query(`UPDATE invitations SET status = 'revoked' WHERE id = $1`, [
      linkInvitationId,
    ])
    const newerInvitationId = await seedInvitation({ email: alice, teamId: newerTeamId })
    const claims = { sub: subject, email: alice, email_verified: true }
    const fromLink = await invitationProof(defaultFake, claims, {
      invitationId: linkInvitationId,
      invitedEmail: alice,
    })
    const before = await watchedTables()

    expect(await signIn(defaultFake, fromLink)).toEqual({
      status: 'refused',
      reason: 'no_account',
    })
    expect(await watchedTables()).toEqual(before)
    expect(await userCount(alice)).toBe(0)
    expect(await invitationState(newerInvitationId)).toEqual({
      status: 'pending',
      accepted_user_id: null,
    })

    // Positive control: the same person, signing in plainly, takes the newer one.
    const plain = await defaultFake.signIn(claims)
    const result = signedIn(await signIn(defaultFake, plain))
    expect(result.created).toStrictEqual({
      account: true,
      link: true,
      byInvitation: true,
      plainSignIn: true,
    })
    expect(await invitationState(newerInvitationId)).toEqual({
      status: 'accepted',
      accepted_user_id: result.userId,
    })
    expect(await invitationState(linkInvitationId)).toEqual({
      status: 'revoked',
      accepted_user_id: null,
    })
    expect(await membershipsOf(result.userId)).toEqual([{ team_id: newerTeamId, role: 'member' }])
  })

  it.each(['revoked', 'expired', 'password_reset', 'admin_desktop_access'] as const)(
    'a newer %s invitation does not hide the older pending member invitation',
    async kind => {
      const alice = `${uniqueLabel('alice')}@fixture.test`
      const subject = uniqueLabel('plain-shadow-subject')
      const olderTeamId = await seedTeam('plain-shadow-older-team')
      const newerTeamId = await seedTeam('plain-shadow-newer-team')
      const olderInvitationId = await seedInvitation({ email: alice, teamId: olderTeamId })
      await testPool.query(
        `UPDATE invitations SET created_at = created_at - INTERVAL '1 hour' WHERE id = $1`,
        [olderInvitationId]
      )
      const newerInvitationId = await seedInvitation({
        email: alice,
        teamId: newerTeamId,
        purpose: kind === 'revoked' || kind === 'expired' ? 'member_invitation' : kind,
      })
      if (kind === 'revoked') {
        await testPool.query(`UPDATE invitations SET status = 'revoked' WHERE id = $1`, [
          newerInvitationId,
        ])
      }
      if (kind === 'expired') {
        await testPool.query(
          `UPDATE invitations SET expires_at = now() - interval '1 minute' WHERE id = $1`,
          [newerInvitationId]
        )
      }
      const newerBefore = await invitationState(newerInvitationId)
      const proof = await defaultFake.signIn({ sub: subject, email: alice, email_verified: true })

      const result = signedIn(await signIn(defaultFake, proof))
      expect(result.created).toStrictEqual({
        account: true,
        link: true,
        byInvitation: true,
        plainSignIn: true,
      })
      expect(result.invitationsApplied).toBe(1)
      expect(await invitationState(olderInvitationId)).toEqual({
        status: 'accepted',
        accepted_user_id: result.userId,
      })
      expect(await invitationState(newerInvitationId)).toEqual(newerBefore)
      expect(await membershipsOf(result.userId)).toEqual([{ team_id: olderTeamId, role: 'member' }])
    }
  )

  /** The invitation link's own password acceptance, inside the caller's transaction. */
  async function acceptByPasswordOn(
    client: PoolClient,
    email: string,
    invitationId: string
  ): Promise<string> {
    const token = await testPool.query<{ token: string }>(
      `SELECT token FROM invitations WHERE id = $1`,
      [invitationId]
    )
    const accepted = await acceptInvitationForEmailInTransaction(
      client as unknown as DbClient,
      [],
      email,
      token.rows[0]!.token
    )
    if (!('data' in accepted) || !accepted.data) {
      throw new Error('the password acceptance was refused')
    }
    return accepted.data.userId
  }

  it('signs in to the account a password acceptance holds uncommitted, once it commits', async () => {
    const alice = `${uniqueLabel('alice')}@fixture.test`
    const subject = uniqueLabel('plain-lost-insert-subject')
    const teamId = await seedTeam('plain-lost-insert-team')
    const invitationId = await seedInvitation({ email: alice, teamId })
    const proof = await defaultFake.signIn({ sub: subject, email: alice, email_verified: true })

    const acceptance = await testPool.connect()
    let signingIn: Promise<PromiseSettledResult<OidcMemberSignInResult>> | undefined
    let acceptedUserId = ''
    let waited = false
    try {
      await acceptance.query('BEGIN')
      acceptedUserId = await acceptByPasswordOn(acceptance, alice, invitationId)
      signingIn = settle(signIn(defaultFake, proof))
      waited = await waitForLockWaiter(signingIn)
      await acceptance.query('COMMIT')
    } catch (error) {
      await acceptance.query('ROLLBACK')
      throw error
    } finally {
      acceptance.release()
      if (signingIn) await signingIn
    }

    const result = valueOf(await signingIn!)
    expect(result).toMatchObject({
      status: 'signed_in',
      userId: acceptedUserId,
      invitationsApplied: 0,
    })
    expect(signedIn(result).created).toStrictEqual({ account: false, link: true })
    expect(await userCount(alice)).toBe(1)
    expect(await linkCount(subject)).toBe(1)
    expect(await membershipsOf(acceptedUserId)).toEqual([{ team_id: teamId, role: 'member' }])
    expect(waited, 'the sign-in waited on the users insert').toBe(true)
  })

  it('signs in to the account a password acceptance created after the email lookup found none', async () => {
    const alice = `${uniqueLabel('alice')}@fixture.test`
    const subject = uniqueLabel('plain-lookup-race-subject')
    const teamId = await seedTeam('plain-lookup-race-team')
    const invitationId = await seedInvitation({ email: alice, teamId })
    const proof = await defaultFake.signIn({ sub: subject, email: alice, email_verified: true })

    let acceptedUserId = ''
    async function acceptByPassword(): Promise<void> {
      const acceptance = await testPool.connect()
      try {
        await acceptance.query('BEGIN')
        // The sign-in holds no lock this needs, so a wait here is a defect.
        await acceptance.query(`SET LOCAL lock_timeout = '5s'`)
        acceptedUserId = await acceptByPasswordOn(acceptance, alice, invitationId)
        await acceptance.query('COMMIT')
      } catch (error) {
        await acceptance.query('ROLLBACK')
        throw error
      } finally {
        acceptance.release()
      }
    }

    const lookups: number[] = []
    const result = signedIn(
      await signIn(defaultFake, proof, {
        transaction: afterEmailLookup(async rows => {
          lookups.push(rows)
          if (lookups.length === 1) await acceptByPassword()
        }),
      })
    )

    expect(lookups[0]).toBe(0)
    expect(acceptedUserId).not.toBe('')
    expect(result.userId).toBe(acceptedUserId)
    expect(result.created).toStrictEqual({ account: false, link: true })
    expect(await userCount(alice)).toBe(1)
    expect(await linkCount(subject)).toBe(1)
    expect(await membershipsOf(acceptedUserId)).toEqual([{ team_id: teamId, role: 'member' }])
  })

  it('two plain sign-ins at once create one account', async () => {
    const alice = `${uniqueLabel('alice')}@fixture.test`
    const subject = uniqueLabel('plain-twice-subject')
    const teamId = await seedTeam('plain-twice-team')
    const invitationId = await seedInvitation({ email: alice, teamId })
    const claims = { sub: subject, email: alice, email_verified: true }
    const proofs = [await defaultFake.signIn(claims), await defaultFake.signIn(claims)]

    // A sign-in that creates an account runs twice: the first run rolls back to
    // read the agents of the open channels. Neither second run, the one that
    // commits, goes on to the insert until both have found no account.
    let arrived = 0
    let release!: () => void
    const both = new Promise<void>(resolve => {
      release = resolve
    })
    const holdingSecondRun = () => {
      let runs = 0
      return afterEmailLookup(async rows => {
        runs += 1
        if (runs !== 2) return
        expect(rows).toBe(0)
        arrived += 1
        if (arrived === 2) release()
        await both
      })
    }

    const results = (
      await Promise.all(
        proofs.map(proof => signIn(defaultFake, proof, { transaction: holdingSecondRun() }))
      )
    ).map(signedIn)

    expect(arrived).toBe(2)
    expect(results[1]!.userId).toBe(results[0]!.userId)
    expect(results.map(result => result.created.account).sort()).toEqual([false, true])
    expect(await userCount(alice)).toBe(1)
    expect(await linkCount(subject)).toBe(1)
    expect(await invitationState(invitationId)).toEqual({
      status: 'accepted',
      accepted_user_id: results[0]!.userId,
    })
    expect(await membershipsOf(results[0]!.userId)).toEqual([{ team_id: teamId, role: 'member' }])
  })

  it('decides for an existing active account as before: it links it and creates nothing', async () => {
    const alice = `${uniqueLabel('alice')}@fixture.test`
    const subject = uniqueLabel('plain-existing-subject')
    const userId = await seedUser(alice)
    const teamId = await seedTeam('plain-existing-team')
    const invitationId = await seedInvitation({ email: alice, teamId })
    const proof = await defaultFake.signIn({ sub: subject, email: alice, email_verified: true })

    const result = signedIn(await signIn(defaultFake, proof))
    expect(result.userId).toBe(userId)
    expect(result.created).toStrictEqual({ account: false, link: true })
    expect(await userCount(alice)).toBe(1)
    expect(await invitationState(invitationId)).toEqual({
      status: 'accepted',
      accepted_user_id: userId,
    })
  })

  it.each([
    ['found by email', false, 'account_needs_attention'],
    ['found by its link', true, 'account_disabled'],
  ] as const)(
    'refuses a retired account %s as before, although an invitation is pending',
    async (_label, linked, reason) => {
      const alice = `${uniqueLabel('alice')}@fixture.test`
      const subject = uniqueLabel('plain-retired-subject')
      const userId = await seedUser(alice)
      if (linked) await seedLink(defaultFake.provider, subject, userId)
      await retireUser(userId)
      const teamId = await seedTeam('plain-retired-team')
      const invitationId = await seedInvitation({ email: alice, teamId })
      const proof = await defaultFake.signIn({ sub: subject, email: alice, email_verified: true })
      const before = await watchedTables()

      expect(await signIn(defaultFake, proof)).toEqual({ status: 'refused', reason })
      expect(await watchedTables()).toEqual(before)
      expect(await invitationState(invitationId)).toEqual({
        status: 'pending',
        accepted_user_id: null,
      })
    }
  )

  it('with account creation on, a plain sign-in creates by the normal policy, new-member team included', async () => {
    const newMemberTeamId = await seedTeam('plain-creation-on-new-member-team')
    const fake = createOidcMemberSignInFakeProvider({
      memberSignInEnv: {
        CONTROL_API_OIDC_REGISTRATION_ID: 'fake-plain-invitation-creation-on',
        // Loads as the `enabled` policy, with no required claim to carry.
        CONTROL_API_OIDC_ACCOUNT_CREATION: 'any_issuer_account',
        CONTROL_API_OIDC_NEW_MEMBER_TEAM_ID: newMemberTeamId,
      },
    })
    await seedConnection(fake.provider)
    expect(policyOf(fake).accountCreation).toBe('enabled')
    const alice = `${uniqueLabel('alice')}@fixture.test`
    const teamId = await seedTeam('plain-creation-on-invited-team')
    const invitationId = await seedInvitation({ email: alice, teamId })
    const proof = await fake.signIn({
      sub: uniqueLabel('plain-creation-on-subject'),
      email: alice,
      email_verified: true,
    })

    const result = signedIn(await signIn(fake, proof))
    // No byInvitation or plainSignIn key at all: toEqual would also accept an undefined one.
    expect(result.created).toStrictEqual({ account: true, link: true })
    expect(await invitationState(invitationId)).toEqual({
      status: 'accepted',
      accepted_user_id: result.userId,
    })
    expect(await membershipsOf(result.userId)).toEqual(
      byTeam([
        { team_id: teamId, role: 'member' },
        { team_id: newMemberTeamId, role: 'member' },
      ])
    )
  })
})
