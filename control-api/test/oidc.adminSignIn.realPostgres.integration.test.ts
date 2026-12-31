import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import {
  type DbTransactionClient,
  pool as corePool,
  rateLimitPool,
  withTransaction,
} from '../src/db.js'
import type { PinnedFetchOptions } from '../src/http/pinnedFetch.js'
import {
  OIDC_ADMIN_SIGN_IN_MIGRATION,
  applyOidcAdminSignIn,
} from '../src/migrations/oidcAdminSignIn.js'
import { deriveOAuthEncryptionKey, encryptAes256Gcm } from '../src/oauth/encryption.js'
import { type OidcProviderConfiguration, readOidcClientSecret } from '../src/oidc/configuration.js'
import {
  OIDC_ADMIN_ATTEMPT_PURPOSE,
  OIDC_MEMBER_ATTEMPT_PURPOSE,
} from '../src/oidc/protocolAttemptStore.js'
import { OidcProtocolEngine, type OidcSignInTarget } from '../src/oidc/protocolEngine.js'
import { createExternalOidcProfileFlowRouter } from '../src/routes/external/oidcProfileFlow.js'
import { authenticateAdminSession } from '../src/services/adminSessionAuth.js'
import { type MemberTransaction, signInOidcMember } from '../src/services/auth/oidcMemberSignIn.js'
import { insertInvitationForTeams } from '../src/services/directory/invitationStore.js'
import { currentAuthority } from '../src/services/identity/currentAuthority.js'
import { CONTROL_UI_ADMIN_SESSION_COOKIE } from '../src/utils/auth/sessionCookies.js'
import { fakeChannelGateway } from './helpers/fakeChannelGateway.js'
import {
  type MigrationDatabase,
  MigrationDatabases,
  grantsOf,
  refusedAs,
  runInitDb,
} from './helpers/migrationDatabases.js'
import {
  type FakeIdTokenClaims,
  OIDC_MEMBER_SIGN_IN_FAKE_PUBLIC_IP,
  createOidcMemberSignInFakeProvider,
  oidcMemberSignInFakeTransport,
} from './helpers/oidcMemberSignInFakeProvider.js'
import { capturePinoOutput } from './helpers/pinoOutputCapture.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.js'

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

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

/**
 * What the routes answer, for the tests of Control UI, which read this file and
 * write none of it by hand. After a change that is meant, run this suite with
 * UPDATE_WIRE_GOLDENS=1 and read the difference.
 */
const WIRE_FILE = new URL('./fixtures/wire/oidcAdminSignIn.wire.json', import.meta.url)

const TABLE = 'oidc_protocol_attempts'
const RUNTIME = 'control_api_runtime'
const CHECK_VIOLATION = '23514'
const PERMISSION_DENIED = '42501'
const LOCK_NOT_AVAILABLE = '55P03'
const UNIQUE_VIOLATION = '23505'

const DEPLOYMENT = 'fixture-deployment'
const CONTROL_UI = 'https://control.example.test'
const ADMIN_CALLBACK = `${CONTROL_UI}/api/oidc/callback`
const DEMOTE = 'UPDATE users SET is_administrator = false WHERE id = $1'

/** The generation that the release before computes for the fake provider's configuration. */
const PREVIOUS_GENERATION = 'v1:97cb6c2ccd6bcc071d9d5a071f1b59715b4bbd2f6b0cbb75970c797bfdb4bbbd'
/** The key of the fake provider's engine. */
const ENCRYPTION_KEY = 'cd'.repeat(32)

/** The statement with which the release before starts an attempt. */
const PREVIOUS_INSERT = `
  INSERT INTO ${TABLE} (
    id, state_hash, registration_id, configuration_generation, issuer, client_id,
    redirect_uri, response_mode, purpose, browser_binding_hash, pkce_verifier_encrypted,
    nonce_encrypted, status, expires_at
  ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'query', 'identity-proof-v1', $8, $9, $10, 'pending',
            now() + interval '10 minutes')`

const random = () => randomBytes(32).toString('base64url')
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

const fake = createOidcMemberSignInFakeProvider({
  memberSignInEnv: { CONTROL_API_OIDC_ACCOUNT_CREATION: 'any_issuer_account' },
})

/** An attempt as the release before writes it, and the address it sends the browser to. */
function previousAttempt(provider: OidcProviderConfiguration) {
  const id = randomUUID()
  const [state, nonce, verifier, browserBinding] = [random(), random(), random(), random()]
  const sealed = (field: 'pkce-verifier' | 'nonce', value: string) => {
    const envelope = encryptAes256Gcm(
      deriveOAuthEncryptionKey(ENCRYPTION_KEY),
      Buffer.from(value, 'utf8'),
      Buffer.from(`v1:identity-proof-v1:${id}:${field}`, 'utf8')
    )
    return `v1.${envelope.nonce.toString('base64url')}.${envelope.ciphertext.toString('base64url')}`
  }
  const url = new URL(`${provider.issuer}/authorize`)
  url.search = new URLSearchParams({
    client_id: provider.clientId,
    redirect_uri: provider.redirectUri,
    response_type: 'code',
    state,
    nonce,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  }).toString()
  return {
    browserBinding,
    authorizationUrl: url.href,
    values: [
      id,
      sha256(state),
      provider.registrationId,
      PREVIOUS_GENERATION,
      provider.issuer,
      provider.clientId,
      provider.redirectUri,
      sha256(browserBinding),
      sealed('pkce-verifier', verifier),
      sealed('nonce', nonce),
    ],
  }
}

describeRealPostgres('administrators sign in through the provider, on real PostgreSQL', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let database: MigrationDatabase
  let serving: Pool
  let floors: string
  const configured = { ...config }
  /** What the service has asked the database. */
  let asked: string[] = []

  /** A member sign-in that is open while the database is updated. */
  const open = previousAttempt(fake.provider)
  let beforeUpdate: { snapshot: Awaited<ReturnType<typeof snapshot>>; checks: Map<string, string> }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    database = await databases.before(OIDC_ADMIN_SIGN_IN_MIGRATION, 'oidc_admin')
    await database.pool.query(PREVIOUS_INSERT, open.values)
    const known = await columns()
    beforeUpdate = { snapshot: await snapshot(known), checks: await checks() }
    await runInitDb(database.pool)

    serving = new Pool({
      connectionString: database.url.toString(),
      options: `-c role=${RUNTIME}`,
    })
    serving.on('connect', client => {
      const query = client.query.bind(client) as (...args: unknown[]) => unknown
      client.query = ((text: unknown, ...rest: unknown[]) => {
        asked.push(String(text))
        return query(text, ...rest)
      }) as typeof client.query
    })
    for (const pool of [corePool, rateLimitPool]) {
      vi.spyOn(pool, 'connect').mockImplementation((() =>
        serving.connect()) as typeof corePool.connect)
      vi.spyOn(pool, 'query').mockImplementation(((...args: Parameters<Pool['query']>) =>
        serving.query(...args)) as typeof corePool.query)
    }

    floors = await mkdtemp(join(tmpdir(), 'oidc-admin-floor-'))
    await writeFile(join(floors, 'identityAuthority'), 'canonical')
    await writeFile(join(floors, 'deploymentId'), DEPLOYMENT)
  }, 120_000)

  afterAll(async () => {
    try {
      vi.restoreAllMocks()
      Object.assign(config, configured)
      if (serving) await endPoolAndWaitForClients(serving)
      await databases?.close(name => adminPool.query(`DROP DATABASE IF EXISTS ${name}`))
      if (floors) await rm(floors, { recursive: true, force: true })
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    network.lookup
      .mockReset()
      .mockResolvedValue([{ address: OIDC_MEMBER_SIGN_IN_FAKE_PUBLIC_IP, family: 4 }])
    network.transport.mockReset().mockImplementation(input => oidcMemberSignInFakeTransport(input))
    await deployment('canonical')
    asked = []
  })

  /** Who administers the deployment, in the record and in the release floor. */
  async function deployment(
    mode: 'legacy' | 'canonical',
    setup: 'initialized' | 'setup_pending' = 'initialized'
  ) {
    config.identityFloorDir = mode === 'canonical' ? floors : join(floors, 'absent')
    await database.pool.query('DELETE FROM identity_authority')
    await database.pool.query(
      `INSERT INTO identity_authority (singleton, mode, setup_state, deployment_id)
       VALUES (true, $1, $2, $3)`,
      [mode, setup, mode === 'canonical' ? DEPLOYMENT : null]
    )
  }

  const columns = async () =>
    (
      await database.pool.query<{ name: string }>(
        `SELECT attname AS name FROM pg_attribute
          WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum`,
        [TABLE]
      )
    ).rows.map(row => row.name)

  async function checks(): Promise<Map<string, string>> {
    const found = await database.pool.query<{ name: string; definition: string }>(
      `SELECT conname AS name, pg_get_constraintdef(oid) || ' ' || convalidated AS definition
         FROM pg_constraint WHERE conrelid = $1::regclass ORDER BY conname`,
      [TABLE]
    )
    return new Map(found.rows.map(row => [row.name, row.definition]))
  }

  const snapshot = async (known: string[]) => ({
    columns: known,
    rows: (await database.pool.query(`SELECT ${known.join(', ')} FROM ${TABLE}`)).rows,
    file: (await database.pool.query('SELECT pg_relation_filenode($1::regclass) AS f', [TABLE]))
      .rows,
    privileges: await grantsOf(database.pool, RUNTIME),
  })

  function engineFor(
    target: OidcSignInTarget,
    provider: OidcProviderConfiguration = fake.provider
  ) {
    return new OidcProtocolEngine(provider, {
      ...target,
      db: database.pool,
      getClientSecret: () => readOidcClientSecret(provider, fake.env),
      encryptionKeyHex: ENCRYPTION_KEY,
    })
  }

  const attemptOf = async (state: string) =>
    (
      await database.pool.query(
        `SELECT purpose, status, created_user FROM ${TABLE} WHERE state_hash = $1`,
        [sha256(state)]
      )
    ).rows[0]

  describe('the attempts in the schema', () => {
    it('a member sign-in that is open during the update is finished after it', async () => {
      const { snapshot: before, checks: checksBefore } = beforeUpdate
      expect(before.rows).toHaveLength(1)
      expect(await snapshot(before.columns)).toEqual(before)
      expect(await columns()).toEqual([...before.columns, 'created_user'])
      const checksAfter = await checks()
      expect([...checksAfter.keys()]).toEqual([...checksBefore.keys()])
      const changed = [...checksAfter].filter(([name, text]) => checksBefore.get(name) !== text)
      expect(changed).toEqual([
        [
          'oidc_protocol_attempts_purpose_check',
          "CHECK ((purpose = ANY (ARRAY['identity-proof-v1'::text, 'admin-identity-proof-v1'::text]))) true",
        ],
      ])

      const callback = fake.authorize(open.authorizationUrl, { sub: 'open-during-the-update' })
      const proof = await engineFor({
        purpose: OIDC_MEMBER_ATTEMPT_PURPOSE,
      }).completeIdentityProofAttempt({ ...callback, browserBinding: open.browserBinding })
      expect(proof.subject).toBe('open-during-the-update')
      expect(await attemptOf(callback.state)).toEqual({
        purpose: 'identity-proof-v1',
        status: 'completed',
        created_user: null,
      })
    })

    it('the release before it still starts a sign-in, as the runtime role', async () => {
      const { pool } = database
      const { values } = previousAttempt(fake.provider)
      expect(await refusedAs(pool, RUNTIME, PREVIOUS_INSERT, values)).toBeNull()
      const stored = await pool.query(`SELECT created_user FROM ${TABLE} WHERE id = $1`, [
        values[0],
      ])
      expect(stored.rows).toEqual([{ created_user: null }])
    })

    it('knows the two purposes, and the runtime role writes the new column', async () => {
      const { pool } = database
      const { values } = previousAttempt(fake.provider)
      await pool.query(PREVIOUS_INSERT, values)
      const purpose = (value: string) =>
        refusedAs(pool, RUNTIME, `UPDATE ${TABLE} SET purpose = $2 WHERE id = $1`, [
          values[0],
          value,
        ])
      expect(await purpose('admin-identity-proof-v1')).toBeNull()
      expect(await purpose('other-proof-v1')).toBe(CHECK_VIOLATION)
      const write = `UPDATE ${TABLE} SET created_user = false WHERE id = $1`
      expect(await refusedAs(pool, RUNTIME, write, [values[0]])).toBeNull()
      for (const role of ['workflow_recipes_runtime', 'trace_maintenance_runtime']) {
        expect(await refusedAs(pool, role, `SELECT created_user FROM ${TABLE}`), role).toBe(
          PERMISSION_DENIED
        )
      }
    })

    it('a second run changes nothing', async () => {
      const all = async () => ({
        rows: (await database.pool.query(`SELECT * FROM ${TABLE} ORDER BY id`)).rows,
        checks: (
          await database.pool.query(
            'SELECT oid, conname FROM pg_constraint WHERE conrelid = $1::regclass ORDER BY oid',
            [TABLE]
          )
        ).rows,
        columns: await columns(),
      })
      const before = await all()
      await applyOidcAdminSignIn(database.pool)
      expect(await all()).toEqual(before)
    })
  })

  describe('what an attempt is for', () => {
    const { redirectUri } = fake.provider
    const MEMBER: OidcSignInTarget = { purpose: OIDC_MEMBER_ATTEMPT_PURPOSE }
    // The same callback as a member's, so that only the purpose differs.
    const ADMIN: OidcSignInTarget = { purpose: OIDC_ADMIN_ATTEMPT_PURPOSE, redirectUri }

    it.each([
      ['a member attempt', 'an administrator', MEMBER, ADMIN],
      ['an administrator attempt', 'a member', ADMIN, MEMBER],
    ])('%s cannot be finished or cancelled as one of %s', async (_a, _b, own, other) => {
      const browserBinding = random()
      const { authorizationUrl } = await engineFor(own).beginIdentityProofAttempt({
        browserBinding,
      })
      const callback = fake.authorize(authorizationUrl, { sub: 'crossed' })
      const input = { ...callback, browserBinding }

      await expect(engineFor(other).completeIdentityProofAttempt(input)).rejects.toMatchObject({
        attemptReason: 'expired-or-replayed',
      })
      expect(await engineFor(other).cancelIdentityProofAttempt(input)).toBe(false)
      expect(await attemptOf(callback.state)).toMatchObject({
        purpose: own.purpose,
        status: 'pending',
      })

      const proof = await engineFor(own).completeIdentityProofAttempt(input)
      expect(proof.subject).toBe('crossed')
    })

    it('is sealed into the secrets of the attempt', async () => {
      const browserBinding = random()
      const { authorizationUrl, attemptId } = await engineFor(MEMBER).beginIdentityProofAttempt({
        browserBinding,
      })
      const callback = fake.authorize(authorizationUrl, { sub: 'renamed' })
      await database.pool.query(`UPDATE ${TABLE} SET purpose = $2 WHERE id = $1`, [
        attemptId,
        ADMIN.purpose,
      ])
      await expect(
        engineFor(ADMIN).completeIdentityProofAttempt({ ...callback, browserBinding })
      ).rejects.toMatchObject({ operation: 'claim' })
    })

    it('an administrator attempt belongs to its own callback', async () => {
      const home = 'https://control.example.test/api/oidc/callback'
      const elsewhere = 'https://elsewhere.example.test/api/oidc/callback'
      const target = (address: string): OidcSignInTarget => ({
        purpose: OIDC_ADMIN_ATTEMPT_PURPOSE,
        redirectUri: address,
      })
      const browserBinding = random()
      const { authorizationUrl } = await engineFor(target(home)).beginIdentityProofAttempt({
        browserBinding,
      })
      expect(new URL(authorizationUrl).searchParams.get('redirect_uri')).toBe(home)
      const callback = fake.authorize(authorizationUrl, { sub: 'moved' }, { redirectUri: home })
      const input = { ...callback, browserBinding }

      await expect(
        engineFor(target(elsewhere)).completeIdentityProofAttempt(input)
      ).rejects.toMatchObject({ attemptReason: 'expired-or-replayed' })
      expect(await attemptOf(callback.state)).toMatchObject({ status: 'pending' })

      // The provider compares the address again when the code is redeemed.
      const proof = await engineFor(target(home)).completeIdentityProofAttempt(input)
      expect(proof).toMatchObject({
        subject: 'moved',
        configurationGeneration: fake.provider.configurationGeneration,
      })
    })
  })

  // ── The sign-in itself ────────────────────────────────────────────────────

  type Person = { id: string; email: string; claims: FakeIdTokenClaims }

  /** Somebody who has an account, linked to the provider unless `linked` is false. */
  async function person(
    is: { administrator?: boolean; linked?: boolean } = {}
  ): Promise<Person & { administrator: boolean }> {
    const id = randomUUID()
    const email = `fixture-${id}@example.test`
    const { administrator = false, linked = true } = is
    await database.pool.query(
      'INSERT INTO users (id, email, is_administrator) VALUES ($1, $2, $3)',
      [id, email, administrator]
    )
    const claims = { sub: `subject-${id}`, email, email_verified: true }
    if (linked) {
      const { registrationId, issuer, clientId } = fake.provider
      await database.pool.query(
        `INSERT INTO oidc_connections (id, issuer, client_id) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [registrationId, issuer, clientId]
      )
      await database.pool.query(
        'INSERT INTO user_oidc_links (connection_id, issuer, subject, user_id) VALUES ($1, $2, $3, $4)',
        [registrationId, issuer, claims.sub, id]
      )
    }
    return { id, email, claims, administrator }
  }

  /** Somebody whom Evenfire does not know yet. */
  function stranger(): { email: string; claims: FakeIdTokenClaims } {
    const id = randomUUID()
    const email = `fixture-${id}@example.test`
    return { email, claims: { sub: `subject-${id}`, email, email_verified: true } }
  }

  const accountOf = async (email: string) =>
    (
      await database.pool.query<{ id: string; is_administrator: boolean; links: number }>(
        `SELECT id::text AS id, is_administrator,
                (SELECT count(*)::int FROM user_oidc_links WHERE user_id = users.id) AS links
           FROM users WHERE email = $1`,
        [email]
      )
    ).rows[0]

  /** The provider says who somebody is. Nothing of Evenfire is decided yet. */
  async function proofOf(
    claims: FakeIdTokenClaims,
    target: OidcSignInTarget = {
      purpose: OIDC_ADMIN_ATTEMPT_PURPOSE,
      redirectUri: ADMIN_CALLBACK,
    }
  ) {
    const engine = engineFor(target)
    const browserBinding = random()
    const { authorizationUrl } = await engine.beginIdentityProofAttempt({ browserBinding })
    const redirectUri = 'redirectUri' in target ? target.redirectUri : undefined
    const callback = fake.authorize(authorizationUrl, claims, { redirectUri })
    return engine.completeIdentityProofAttempt({ ...callback, browserBinding })
  }

  const signIn = async (
    proof: Awaited<ReturnType<typeof proofOf>>,
    transaction?: MemberTransaction,
    gateway = fakeChannelGateway({ channels: [] })
  ) =>
    signInOidcMember(
      {
        gateway,
        proof,
        provider: fake.provider,
        policy: fake.provider.memberSignIn!,
        completion: { kind: 'admin_session' },
      },
      { transaction }
    )

  const createdUser = async (attemptId: string) =>
    (await database.pool.query(`SELECT created_user FROM ${TABLE} WHERE id = $1`, [attemptId]))
      .rows[0]?.created_user

  describe('how a sign-in ends', () => {
    it('a designated user with an existing link gets a session that a demotion ends', async () => {
      const administrator = await person({ administrator: true })
      const proof = await proofOf(administrator.claims)

      const result = await signIn(proof)

      expect(result).toEqual({
        status: 'signed_in',
        userId: administrator.id,
        token: expect.any(String),
        created: { account: false, link: false },
        invitationsApplied: 0,
      })
      const { token } = result as { token: string }
      expect(await authenticateAdminSession(token)).toMatchObject({ sub: administrator.id })
      expect(await createdUser(proof.attemptId)).toBe(false)

      await database.pool.query(DEMOTE, [administrator.id])
      expect(await authenticateAdminSession(token)).toBeNull()
    })

    it('an ordinary user gets none, and keeps what the sign-in did for them', async () => {
      const member = await person({ linked: false })
      const team = (
        await database.pool.query<{ id: string }>(
          'INSERT INTO teams (name) VALUES ($1) RETURNING id::text AS id',
          [`Team ${randomUUID()}`]
        )
      ).rows[0]!.id
      await insertInvitationForTeams(database.pool, {
        inviteeName: 'Fixture',
        email: member.email,
        teamAssignments: [{ teamId: team, role: 'member' }],
        purpose: 'member_invitation',
        status: 'pending',
      })
      const proof = await proofOf(member.claims)

      expect(await signIn(proof)).toEqual({
        status: 'not_an_administrator',
        userId: member.id,
        created: { account: false, link: true },
        invitationsApplied: 1,
      })
      expect(await accountOf(member.email)).toMatchObject({ id: member.id, links: 1 })
      const joined = await database.pool.query(
        `SELECT status FROM team_members WHERE team_id = $1 AND user_id = $2`,
        [team, member.id]
      )
      expect(joined.rows).toEqual([{ status: 'active' }])
      expect(await createdUser(proof.attemptId)).toBe(false)
    })

    it('an account that it creates gets the agents of the open channels', async () => {
      const { email, claims } = stranger()
      const gateway = fakeChannelGateway({
        channels: [{ hostRef: 'scribe', mode: 'workspace' }, { hostRef: 'closed' }],
        hosts: { scribe: { contextRef: 'desk' }, closed: {} },
      })
      const proof = await proofOf(claims)

      const result = await signIn(proof, undefined, gateway)

      const { id } = (await accountOf(email))!
      expect(result).toMatchObject({ status: 'not_an_administrator', created: { account: true } })
      const granted = await database.pool.query(
        `SELECT (SELECT array_agg(agent_name) FROM user_agents WHERE user_id = $1) AS agents,
                (SELECT array_agg(context_id) FROM user_contexts WHERE user_id = $1) AS contexts`,
        [id]
      )
      expect(granted.rows).toEqual([{ agents: ['scribe'], contexts: ['desk'] }])
      expect(await createdUser(proof.attemptId)).toBe(true)
    })

    describe('when everybody is promoted as soon as their account exists', () => {
      beforeEach(async () => {
        await database.pool.query(`
          CREATE FUNCTION fixture_promote() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN NEW.is_administrator := true; RETURN NEW; END $$;
          CREATE TRIGGER fixture_promote BEFORE INSERT ON users
            FOR EACH ROW EXECUTE FUNCTION fixture_promote();
        `)
      })
      afterEach(async () => {
        await database.pool.query('DROP FUNCTION fixture_promote() CASCADE')
      })

      it('the attempt that created the account still ends without a session', async () => {
        const { email, claims } = stranger()
        const first = await proofOf(claims)

        const result = await signIn(first)

        const account = await accountOf(email)
        expect(account).toMatchObject({ is_administrator: true, links: 1 })
        expect(result).toEqual({
          status: 'not_an_administrator',
          userId: account!.id,
          created: { account: true, link: true },
          invitationsApplied: 0,
        })
        expect(await createdUser(first.attemptId)).toBe(true)

        // The next attempt creates nothing, and is one of an administrator.
        const second = await proofOf(claims)
        expect(await signIn(second)).toMatchObject({ status: 'signed_in', userId: account!.id })
        expect(await createdUser(second.attemptId)).toBe(false)
      })

      /** Undoes the first whole run as a unique conflict does, then does `between`. */
      const conflictOnce = (between: () => Promise<unknown>): MemberTransaction => {
        const conflict = Object.assign(new Error('fixture conflict'), { code: UNIQUE_VIOLATION })
        let undone = false
        return async work => {
          if (undone) return withTransaction(work)
          const run = withTransaction(async db => {
            await work(db)
            undone = true
            throw conflict
          })
          return run.catch(async (error: unknown) => {
            if (error === conflict) await between()
            throw error
          })
        }
      }

      it('nor when it creates the account in the second run after a conflict', async () => {
        const { email, claims } = stranger()
        const proof = await proofOf(claims)
        const result = await signIn(
          proof,
          conflictOnce(async () => expect(await accountOf(email)).toBeUndefined())
        )
        expect(result).toMatchObject({
          status: 'not_an_administrator',
          created: { account: true },
        })
        expect(await createdUser(proof.attemptId)).toBe(true)
      })

      it('but an account that another attempt created counts as existing', async () => {
        const { email, claims } = stranger()
        const [proof, other] = [await proofOf(claims), await proofOf(claims)]
        const result = await signIn(
          proof,
          conflictOnce(async () => {
            expect(await signIn(other)).toMatchObject({ status: 'not_an_administrator' })
          })
        )
        expect(result).toMatchObject({
          status: 'signed_in',
          userId: (await accountOf(email))!.id,
          created: { account: false, link: false },
        })
        expect(await createdUser(proof.attemptId)).toBe(false)
        expect(await createdUser(other.attemptId)).toBe(true)
      })
    })

    it('a demotion that commits while the sign-in waits for the account is seen', async () => {
      const administrator = await person({ administrator: true })
      const proof = await proofOf(administrator.claims)
      const demotion = await database.pool.connect()
      try {
        await demotion.query('BEGIN')
        await demotion.query(DEMOTE, [administrator.id])
        const signingIn = signIn(proof)
        await vi.waitFor(async () => {
          const waiting = await database.pool.query(
            `SELECT 1 FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`
          )
          expect(waiting.rowCount).toBe(1)
        }, 10_000)
        await demotion.query('COMMIT')
        expect(await signingIn).toMatchObject({
          status: 'not_an_administrator',
          userId: administrator.id,
        })
      } finally {
        demotion.release()
      }
    })

    it('a refusal of the account keeps its reason', async () => {
      const { claims } = await person({ linked: false })
      const proof = await proofOf({ ...claims, email_verified: false })
      expect(await signIn(proof)).toEqual({ status: 'refused', reason: 'email_unverified' })
      expect(await createdUser(proof.attemptId)).toBeNull()
    })

    it('the attempt of a member never ends as an administrator', async () => {
      const administrator = await person({ administrator: true, linked: false })
      const proof = await proofOf(administrator.claims, { purpose: OIDC_MEMBER_ATTEMPT_PURPOSE })
      await expect(signIn(proof)).rejects.toThrow('administrator attempt')
      // The transaction got as far as the link, which is undone.
      expect(asked.some(text => text.includes('INSERT INTO user_oidc_links'))).toBe(true)
      expect(await accountOf(administrator.email)).toMatchObject({ links: 0 })
    })
  })

  describe('who administers the deployment', () => {
    it.each([
      ['with the old administrators', 'unified_accounts_required', () => deployment('legacy')],
      [
        'before the first setup is done',
        'setup_pending',
        () => deployment('canonical', 'setup_pending'),
      ],
    ])('%s the sign-in is closed and writes nothing', async (_when, reason, prepare) => {
      const administrator = await person({ administrator: true, linked: false })
      const proof = await proofOf(administrator.claims)
      await prepare()
      asked = []

      expect(await signIn(proof)).toEqual({ status: 'closed', reason })

      expect(asked.filter(text => /^\s*(INSERT|UPDATE|DELETE)/i.test(text))).toEqual([])
      expect(await accountOf(administrator.email)).toMatchObject({ links: 0 })
      expect(await createdUser(proof.attemptId)).toBeNull()

      await deployment('canonical')
      expect(await signIn(proof)).toMatchObject({ status: 'signed_in' })
    })

    it('while it cannot be verified the sign-in fails and writes nothing', async () => {
      const administrator = await person({ administrator: true, linked: false })
      const proof = await proofOf(administrator.claims)
      await deployment('legacy')
      config.identityFloorDir = floors
      asked = []

      await expect(signIn(proof)).rejects.toMatchObject({
        status: 503,
        code: 'authority_unverifiable',
      })

      expect(asked.some(text => text.includes('FROM identity_authority'))).toBe(true)
      expect(asked.filter(text => /^\s*(INSERT|UPDATE|DELETE)/i.test(text))).toEqual([])
      expect(await accountOf(administrator.email)).toMatchObject({ links: 0 })
      expect(await createdUser(proof.attemptId)).toBeNull()
    })

    it('cannot change while a sign-in is open', async () => {
      const administrator = await person({ administrator: true })
      const proof = await proofOf(administrator.claims)
      // The first statement of a command that changes the mode.
      const change = () =>
        withTransaction(async db => {
          await db.query(`SET LOCAL lock_timeout = '100ms'`)
          await db.query('LOCK TABLE identity_authority IN ACCESS EXCLUSIVE MODE')
        }, database.pool).then(
          () => null,
          (error: { code?: string }) => error.code
        )
      let during: unknown
      const result = await signIn(proof, work =>
        withTransaction(async (db: DbTransactionClient) => {
          const ended = await work(db)
          during = await change()
          return ended
        })
      )
      expect(result).toMatchObject({ status: 'signed_in' })
      expect(during).toBe(LOCK_NOT_AVAILABLE)
      expect(await change()).toBeNull()
    })
  })

  // ── The routes ────────────────────────────────────────────────────────────

  describe('the routes', () => {
    const PATH = '/api/v1/admin/auth/oidc'
    const ACTIONS = ['attempts', 'complete', 'cancel'] as const
    let app: Express

    beforeAll(() => {
      app = createApp(new MockGateway() as never)
    })

    beforeEach(async () => {
      Object.assign(config, configured, {
        identityFloorDir: floors,
        controlUiBaseUrl: CONTROL_UI,
      })
      provider(fake.env)
      await database.pool.query('DELETE FROM rate_limit_buckets')
    })

    afterEach(() => {
      vi.unstubAllEnvs()
      Object.assign(config, configured)
    })

    /** The routes read the provider from process.env: exactly these settings. */
    function provider(env: Record<string, string | undefined>) {
      for (const name of Object.keys(process.env)) {
        if (name.startsWith('CONTROL_API_OIDC_') && !(name in env)) vi.stubEnv(name, undefined)
      }
      for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
    }

    const post = (action: (typeof ACTIONS)[number], body: object, address = '198.51.100.7') =>
      request(app)
        .post(`${PATH}/${action}`)
        .set('X-Forwarded-For', address)
        .set('X-Forwarded-Proto', 'https')
        .send(body)

    async function begin(claims: FakeIdTokenClaims) {
      const browserBinding = random()
      const begun = await post('attempts', { browserBinding })
      expect(begun.status).toBe(200)
      const callback = fake.authorize(begun.body.authorizationUrl, claims, {
        redirectUri: ADMIN_CALLBACK,
      })
      return { begun, input: { ...callback, browserBinding } }
    }

    /** Runs a change while the provider answers, so after the claim of the attempt. */
    function afterTheClaim(change: () => Promise<unknown>) {
      network.transport.mockImplementation(async call => {
        const answer = await oidcMemberSignInFakeTransport(call)
        if (call.url.endsWith('/token')) await change()
        return answer
      })
    }

    /**
     * Runs a call while the provider is away, later than the engine trusts what it
     * discovered. Later on every use: the engine remembers the time of its last one.
     */
    let later = 0
    async function whileProviderIsAway<T>(call: () => PromiseLike<T>): Promise<T> {
      later += 6 * 60_000
      const now = Date.now
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + later)
      network.transport.mockRejectedValue(new Error('fixture outage'))
      try {
        return await call()
      } finally {
        clock.mockRestore()
        network.transport.mockImplementation(input => oidcMemberSignInFakeTransport(input))
      }
    }

    const count = async (table: string) =>
      (await database.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!
        .n

    const cookiesOf = (response: request.Response) =>
      (response.headers['set-cookie'] as unknown as string[] | undefined) ?? []

    /** Finishes an attempt, and returns what the service has logged on the way. */
    async function completeAndRead(input: object, cookie = '') {
      const log = capturePinoOutput()
      try {
        const response = await post('complete', input).set('Cookie', cookie)
        return { response, records: log.records(), text: log.lines.join('\n') }
      } finally {
        log.restore()
      }
    }

    /** The log says neither who the person is nor anything that the attempt is bound with. */
    function expectNothingOf(
      claims: FakeIdTokenClaims,
      input: Readonly<{ state: string; code: string; browserBinding: string }>,
      text: string
    ) {
      const { sub, email } = claims as { sub: string; email: string }
      for (const secret of [sub, email, input.state, input.code, input.browserBinding]) {
        expect(secret.length).toBeGreaterThan(0)
        expect(text).not.toContain(secret)
      }
    }

    describe('while they are not ready', () => {
      const MEMBER_CALLBACK_ORIGIN = 'https://control.example.test'
      const without = (...names: string[]) =>
        Object.fromEntries(Object.entries(fake.env).filter(([name]) => !names.includes(name)))
      const callback = (value: string) => () => {
        config.controlUiBaseUrl = value
      }

      it.each<[string, string, () => unknown]>([
        ['old administrators', 'unified_accounts_required', () => deployment('legacy')],
        ['first setup', 'setup_pending', () => deployment('canonical', 'setup_pending')],
        ['no provider', 'oidc_not_configured', () => provider({})],
        [
          'an incomplete provider',
          'oidc_configuration_unavailable',
          () => provider(without('CONTROL_API_OIDC_ISSUER')),
        ],
        [
          'sign-in switched off',
          'oidc_sign_in_not_activated',
          () => provider(without('CONTROL_API_OIDC_MEMBER_SIGN_IN', 'CONTROL_API_OIDC_UNRELEASED')),
        ],
        ['http', 'admin_callback_unready', callback('http://control.example.test')],
        ['a path', 'admin_callback_unready', callback('https://control.example.test/ui')],
        ['a query', 'admin_callback_unready', callback('https://control.example.test/?a=b')],
        ['a fragment', 'admin_callback_unready', callback('https://control.example.test/#a')],
        ['credentials', 'admin_callback_unready', callback('https://name@control.example.test')],
        ['an address', 'admin_callback_unready', callback('https://192.0.2.1')],
        ['no URL', 'admin_callback_unready', callback('control.example.test')],
        [
          'the callback of the members',
          'admin_callback_unready',
          () =>
            provider({
              ...fake.env,
              CONTROL_API_OIDC_REDIRECT_URI: `${MEMBER_CALLBACK_ORIGIN}/api/oidc/callback`,
            }),
        ],
      ])('%s: they say %s and write nothing', async (_when, reason, prepare) => {
        await prepare()
        const attempts = await count(TABLE)
        asked = []

        const configuration = await request(app).get(`${PATH}/configuration`)
        expect(configuration.status).toBe(200)
        expect(configuration.headers['cache-control']).toBe('no-store')
        expect(configuration.body).toEqual({
          ready: false,
          reason,
          displayLabel: null,
          redirectUri: null,
        })
        for (const action of ACTIONS) {
          const response = await post(action, { browserBinding: random(), state: random() })
          expect(response.status, action).toBe(409)
          expect(response.body, action).toEqual({ error: reason })
          expect(cookiesOf(response), action).toEqual([])
        }
        expect(await count(TABLE)).toBe(attempts)
        expect(await count('rate_limit_buckets')).toBe(0)
        expect(asked.filter(text => !/^\s*SELECT/i.test(text))).toEqual([])
      })

      it('a configuration that cannot be used is logged once a minute for each cause', async () => {
        const [issuer, client] = ['CONTROL_API_OIDC_ISSUER', 'CONTROL_API_OIDC_CLIENT_ID']
        // Later than any line of the tests before.
        let later = 10 * 60_000
        const now = Date.now
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + later)
        const log = capturePinoOutput()
        const ask = () => request(app).get(`${PATH}/configuration`)
        try {
          provider(without(issuer))
          await ask()
          await ask()
          await post('attempts', { browserBinding: random() })
          provider(without(client))
          await ask()
          later += 61_000
          provider(without(issuer))
          expect((await ask()).body.reason).toBe('oidc_configuration_unavailable')
        } finally {
          log.restore()
          clock.mockRestore()
        }
        const lines = log
          .records()
          .filter(({ event }) => event === 'oidc_configuration_unavailable')
          .map(({ fields, suppressed }) => ({ fields, suppressed }))
        expect(lines).toEqual([
          { fields: [issuer], suppressed: undefined },
          { fields: [client], suppressed: undefined },
          { fields: [issuer], suppressed: 2 },
        ])
      })

      it('the first reason counts when there are several', async () => {
        const reason = async () =>
          (await request(app).get(`${PATH}/configuration`)).body.reason as unknown
        provider({})
        config.controlUiBaseUrl = 'http://control.example.test'
        await database.pool.query('DELETE FROM identity_authority')
        expect(await reason()).toBe('authority_unverifiable')
        await deployment('legacy')
        expect(await reason()).toBe('unified_accounts_required')
        await deployment('canonical', 'setup_pending')
        expect(await reason()).toBe('setup_pending')
        await deployment('canonical')
        expect(await reason()).toBe('oidc_not_configured')
        provider(without('CONTROL_API_OIDC_MEMBER_SIGN_IN', 'CONTROL_API_OIDC_UNRELEASED'))
        expect(await reason()).toBe('oidc_sign_in_not_activated')
        provider(fake.env)
        expect(await reason()).toBe('admin_callback_unready')
      })
    })

    describe.each<[string, string, () => Promise<unknown>]>([
      [
        'a deleted record',
        'record_missing',
        () => database.pool.query('DELETE FROM identity_authority'),
      ],
      [
        'a restored old backup',
        'floor_says_canonical',
        async () => {
          await deployment('legacy')
          config.identityFloorDir = floors
        },
      ],
      [
        'an interrupted activation',
        'floor_record_missing',
        async () => {
          config.identityFloorDir = join(floors, 'absent')
        },
      ],
      [
        'a floor that cannot be read',
        'floor_unreadable',
        async () => {
          config.identityFloorDir = join(floors, 'deploymentId')
        },
      ],
    ])('with %s', (_name, reason, prepare) => {
      it('the authority cannot be verified, and a valid attempt stays unclaimed', async () => {
        const administrator = await person({ administrator: true })
        const { input } = await begin(administrator.claims)
        const attempts = await count(TABLE)
        await prepare()
        expect(await currentAuthority()).toEqual({ mode: 'unverifiable', reason })

        const configuration = await request(app).get(`${PATH}/configuration`)
        expect(configuration.status).toBe(200)
        expect(configuration.body).toEqual({
          ready: false,
          reason: 'authority_unverifiable',
          displayLabel: null,
          redirectUri: null,
        })
        for (const action of ACTIONS) {
          const response = await post(action, input)
          expect(response.status, action).toBe(503)
          expect(response.body, action).toEqual({
            error: 'authority_unverifiable',
            correlationId: expect.any(String),
          })
          expect(cookiesOf(response), action).toEqual([])
        }
        expect(await count(TABLE)).toBe(attempts)
        expect(await attemptOf(input.state)).toEqual({
          purpose: OIDC_ADMIN_ATTEMPT_PURPOSE,
          status: 'pending',
          created_user: null,
        })

        await deployment('canonical')
        expect((await post('complete', input)).body).toEqual({
          outcome: 'administrator_signed_in',
        })
      })
    })

    it('the configuration is public, and says where the provider returns to', async () => {
      const response = await request(app).get(`${PATH}/configuration`)
      expect(response.status).toBe(200)
      expect(response.body).toEqual({
        ready: true,
        reason: null,
        displayLabel: fake.provider.displayLabel,
        redirectUri: ADMIN_CALLBACK,
      })
      // Without a session every other route is closed, so this one is open on purpose.
      expect((await request(app).get('/api/v1/admin/teams')).status).toBe(401)
    })

    it('nobody who asks can choose where the provider returns to', async () => {
      const foreign = 'https://attacker.example.test'
      const begun = await post('attempts', {
        browserBinding: random(),
        redirectUri: `${foreign}/api/oidc/callback`,
        redirect_uri: `${foreign}/api/oidc/callback`,
      })
        .set('X-Forwarded-Host', new URL(foreign).host)
        .set('Host', new URL(foreign).host)
        .set('Origin', foreign)
      expect(begun.status).toBe(200)
      const authorization = new URL(begun.body.authorizationUrl)
      expect(authorization.searchParams.getAll('redirect_uri')).toEqual([ADMIN_CALLBACK])
      expect(begun.body.authorizationUrl).not.toContain(new URL(foreign).host)
    })

    it('a designated user with an existing link signs in to Control UI', async () => {
      const administrator = await person({ administrator: true })
      const { begun, input } = await begin(administrator.claims)
      const authorization = new URL(begun.body.authorizationUrl)
      expect(authorization.searchParams.get('redirect_uri')).toBe(ADMIN_CALLBACK)
      expect(Object.keys(begun.body).sort()).toEqual(['authorizationUrl', 'expiresAt'])

      const { response: completed, records, text } = await completeAndRead(input)

      expect(completed.status).toBe(200)
      expect(completed.headers['cache-control']).toBe('no-store')
      expect(completed.body).toEqual({ outcome: 'administrator_signed_in' })
      const [cookie, ...others] = cookiesOf(completed)
      expect(others).toEqual([])
      expect(cookie).toMatch(
        new RegExp(
          `^${CONTROL_UI_ADMIN_SESSION_COOKIE}=[^;]+; Max-Age=${config.adminJwtTtlSeconds}; ` +
            'Path=/; Expires=[^;]+; HttpOnly; Secure; SameSite=Lax$'
        )
      )
      const token = cookie!.split(';')[0]!.slice(CONTROL_UI_ADMIN_SESSION_COOKIE.length + 1)
      expect(token.split('.')).toHaveLength(3)

      expect(records.find(({ event }) => event === 'oidc_admin_signed_in')).toMatchObject({
        component: 'oidc_admin_sign_in',
        registrationId: fake.provider.registrationId,
        userId: administrator.id,
      })
      expect(text).not.toContain(token)
      expectNothingOf(administrator.claims, input, text)

      const open = () =>
        request(app).get('/api/v1/admin/teams').set('Cookie', cookie!.split(';')[0]!)
      expect((await open()).status).toBe(200)
      await database.pool.query(DEMOTE, [administrator.id])
      expect((await open()).status).toBe(401)
    })

    it('the session is of the generation that the administrator has', async () => {
      const administrator = await person({ administrator: true })
      const raise = () =>
        database.pool.query(
          `UPDATE users SET admin_authority_generation = admin_authority_generation + 1
            WHERE id = $1`,
          [administrator.id]
        )
      await raise()
      const { input } = await begin(administrator.claims)
      const [cookie] = cookiesOf(await post('complete', input))
      const open = () =>
        request(app).get('/api/v1/admin/teams').set('Cookie', cookie!.split(';')[0]!)
      expect((await open()).status).toBe(200)
      await raise()
      expect((await open()).status).toBe(401)
    })

    it('a claim that the deployment requires of members counts here too', async () => {
      const [name, value] = ['fixture_department', 'fixture-department']
      provider({
        ...fake.env,
        CONTROL_API_OIDC_ACCOUNT_CREATION: 'enabled',
        CONTROL_API_OIDC_REQUIRED_CLAIM_NAME: name,
        CONTROL_API_OIDC_REQUIRED_CLAIM_VALUE: value,
      })
      const administrator = await person({ administrator: true })
      const outcome = async (claims: FakeIdTokenClaims) =>
        (await post('complete', (await begin(claims)).input)).body
      expect(await outcome({ ...administrator.claims, [name]: value })).toEqual({
        outcome: 'administrator_signed_in',
      })
      for (const claims of [{ ...administrator.claims, [name]: 'other' }, administrator.claims]) {
        expect(await outcome(claims)).toEqual({ outcome: 'refused', reason: 'not_eligible' })
      }
    })

    it('an ordinary user is refused and no admin cookie is set', async () => {
      const member = await person()
      const { input } = await begin(member.claims)
      // The browser may hold a session that somebody else is using. It stays.
      const session = `${CONTROL_UI_ADMIN_SESSION_COOKIE}=fixture`
      const { response: refused, records, text } = await completeAndRead(input, session)
      expect(refused.status).toBe(200)
      expect(refused.body).toEqual({ outcome: 'refused', reason: 'not_an_administrator' })
      expect(cookiesOf(refused)).toEqual([])
      expect(await attemptOf(input.state)).toMatchObject({
        status: 'completed',
        created_user: false,
      })

      expect(records.find(({ event }) => event === 'oidc_admin_refused')).toMatchObject({
        component: 'oidc_admin_sign_in',
        reason: 'not_an_administrator',
        registrationId: fake.provider.registrationId,
        userId: member.id,
      })
      expectNothingOf(member.claims, input, text)
    })

    it('a refusal of the account gives its own reason and no cookie', async () => {
      const { claims } = await person({ administrator: true, linked: false })
      const { input } = await begin({ ...claims, email_verified: false })
      const { response: refused, records, text } = await completeAndRead(input)
      expect(refused.status).toBe(200)
      expect(refused.body).toEqual({ outcome: 'refused', reason: 'email_unverified' })
      expect(cookiesOf(refused)).toEqual([])
      expect(records.find(({ event }) => event === 'oidc_admin_refused')).toMatchObject({
        component: 'oidc_admin_sign_in',
        reason: 'email_unverified',
        registrationId: fake.provider.registrationId,
      })
      expectNothingOf(claims, input, text)
    })

    it('the attempt that created the account never yields an admin session', async () => {
      const { email, claims } = stranger()
      const { input } = await begin(claims)
      const log = capturePinoOutput()
      let first: request.Response
      try {
        first = await post('complete', input)
      } finally {
        log.restore()
      }
      expect(first.body).toEqual({ outcome: 'refused', reason: 'not_an_administrator' })
      expect(cookiesOf(first)).toEqual([])
      expect(await accountOf(email)).toMatchObject({ links: 1 })
      expect(await attemptOf(input.state)).toMatchObject({ created_user: true })
      expect(log.records().map(({ event }) => event)).toEqual(
        expect.arrayContaining(['oidc_member_account_created', 'oidc_member_link_created'])
      )
    })

    it('a demotion between claim and issue is refused', async () => {
      const administrator = await person({ administrator: true })
      const { input } = await begin(administrator.claims)
      let during: unknown
      afterTheClaim(async () => {
        during = await attemptOf(input.state)
        await database.pool.query(DEMOTE, [administrator.id])
      })
      const refused = await post('complete', input)
      expect(during).toMatchObject({ status: 'redeeming' })
      expect(refused.body).toEqual({ outcome: 'refused', reason: 'not_an_administrator' })
      expect(cookiesOf(refused)).toEqual([])
    })

    it.each<[string, () => Promise<unknown>, number, object]>([
      [
        'to the old administrators',
        () => deployment('legacy'),
        409,
        { error: 'unified_accounts_required' },
      ],
      [
        'to one that cannot be verified',
        () => database.pool.query('DELETE FROM identity_authority'),
        503,
        { error: 'authority_unverifiable', correlationId: expect.any(String) },
      ],
    ])(
      'a change of the authority after the claim, %s, is refused',
      async (_to, change, ...ends) => {
        const administrator = await person({ administrator: true, linked: false })
        const { input } = await begin(administrator.claims)
        afterTheClaim(change)
        const refused = await post('complete', input)
        expect([refused.status, refused.body]).toEqual(ends)
        expect(cookiesOf(refused)).toEqual([])
        expect(await attemptOf(input.state)).toMatchObject({ status: 'completed' })
        expect(await accountOf(administrator.email)).toMatchObject({ links: 0 })
      }
    )

    it('another browser, redirect or provider configuration is refused', async () => {
      const administrator = await person({ administrator: true })
      const { input } = await begin(administrator.claims)
      const rejected = async (body: object) => {
        const response = await post('complete', body)
        expect([response.status, response.body]).toEqual([400, { error: 'oidc_attempt_rejected' }])
        expect(cookiesOf(response)).toEqual([])
        expect(await attemptOf(input.state)).toMatchObject({ status: 'pending' })
      }
      await rejected({ ...input, browserBinding: random() })
      config.controlUiBaseUrl = 'https://elsewhere.example.test'
      await rejected(input)
      config.controlUiBaseUrl = CONTROL_UI
      provider({ ...fake.env, CONTROL_API_OIDC_TRUST_GENERATION: 'another-generation' })
      await rejected(input)
      provider(fake.env)
      expect((await post('complete', input)).body).toEqual({ outcome: 'administrator_signed_in' })
      // Once only.
      expect((await post('complete', input)).status).toBe(400)
    })

    it('a provider that is away for a moment leaves the attempt for another try', async () => {
      const administrator = await person({ administrator: true })
      const { input } = await begin(administrator.claims)
      const failed = await whileProviderIsAway(() => post('complete', input))
      expect([failed.status, failed.body]).toEqual([
        503,
        { error: 'oidc_provider_unavailable', retrySameAttempt: true },
      ])
      expect(cookiesOf(failed)).toEqual([])
      expect((await post('complete', input)).body).toEqual({ outcome: 'administrator_signed_in' })
    })

    const LINKS = 'SELECT ON user_oidc_links'

    it('a failure of the database ends the attempt', async () => {
      const administrator = await person({ administrator: true })
      const { input } = await begin(administrator.claims)
      afterTheClaim(() => database.pool.query(`REVOKE ${LINKS} FROM ${RUNTIME}`))
      const log = capturePinoOutput()
      let failed: request.Response
      try {
        failed = await post('complete', input)
      } finally {
        log.restore()
        await database.pool.query(`GRANT ${LINKS} TO ${RUNTIME}`)
      }
      expect([failed.status, failed.body]).toEqual([
        503,
        { error: 'oidc_storage_unavailable', retrySameAttempt: false },
      ])
      expect(cookiesOf(failed)).toEqual([])
      expect(await attemptOf(input.state)).toMatchObject({ status: 'completed' })
      expect(
        log.records().find(({ event }) => event === 'oidc_admin_sign_in_failed')
      ).toMatchObject({
        code: PERMISSION_DENIED,
        registrationId: fake.provider.registrationId,
      })
      expect(log.lines.join('\n')).not.toContain((administrator.claims as { sub: string }).sub)
    })

    it('what Control UI reads is recorded', async () => {
      const records: Record<string, unknown> = {}
      const record = (name: string, response: request.Response) => {
        const { headers, status } = response
        const body = structuredClone(response.body as Record<string, unknown>)
        if ('correlationId' in body) body.correlationId = 'fixture-correlation-id'
        if ('expiresAt' in body) body.expiresAt = 'FIXTURE_EXPIRES_AT'
        if ('retryAfterSeconds' in body) {
          body.retryAfterSeconds = 60
          body.message = String(body.message).replace(/\d+ seconds?/, '60 seconds')
        }
        if (typeof body.authorizationUrl === 'string') {
          const url = new URL(body.authorizationUrl)
          for (const key of ['state', 'nonce', 'code_challenge']) {
            expect(url.searchParams.get(key)).toHaveLength(43)
            url.searchParams.set(key, key[0]!.toUpperCase().repeat(43))
          }
          body.authorizationUrl = url.href
        }
        records[name] = {
          status,
          body,
          setCookie: cookiesOf(response).map(cookie =>
            cookie
              .replace(/=[^;]+/, '=fixture-session')
              .replace(/Expires=[^;]+/, 'Expires=Wed, 30 Dec 2026 12:00:00 GMT')
          ),
          retryAfter: headers['retry-after'] === undefined ? null : '60',
        }
      }
      const configuration = () => request(app).get(`${PATH}/configuration`)
      const administrator = await person({ administrator: true })

      record('configuration ready', await configuration())
      const started = await begin(administrator.claims)
      record('attempts started', started.begun)
      const wrong = { ...started.input, browserBinding: random() }
      record('complete rejected', await post('complete', wrong))
      record('complete signed-in', await post('complete', started.input))
      const member = await begin((await person()).claims)
      record('complete not-an-administrator', await post('complete', member.input))
      const cancelled = await begin((await person()).claims)
      record('cancel cancelled', await post('cancel', cancelled.input))

      const storage = await begin(administrator.claims)
      afterTheClaim(() => database.pool.query(`REVOKE ${LINKS} FROM ${RUNTIME}`))
      try {
        record('complete storage-unavailable', await post('complete', storage.input))
      } finally {
        await database.pool.query(`GRANT ${LINKS} TO ${RUNTIME}`)
      }
      network.transport.mockImplementation(call => oidcMemberSignInFakeTransport(call))

      // As a page for maintenance does it. The code has been sent to the provider by then.
      const redirected = await begin(administrator.claims)
      network.transport.mockImplementation(async call =>
        call.url.endsWith('/token')
          ? { status: 302, headers: { location: 'https://elsewhere.example.test/' }, bodyText: '' }
          : oidcMemberSignInFakeTransport(call)
      )
      record('complete provider-incompatible', await post('complete', redirected.input))
      expect(await attemptOf(redirected.input.state)).toMatchObject({ status: 'failed' })
      network.transport.mockImplementation(call => oidcMemberSignInFakeTransport(call))

      const outage = await begin(administrator.claims)
      record(
        'complete provider-unavailable',
        await whileProviderIsAway(() => post('complete', outage.input))
      )

      config.adminPublicTokenRlPerMin = 1
      app = createApp(new MockGateway() as never)
      try {
        await database.pool.query('DELETE FROM rate_limit_buckets')
        await post('complete', wrong)
        record('complete rate-limited', await post('complete', wrong))
      } finally {
        Object.assign(config, configured, {
          identityFloorDir: floors,
          controlUiBaseUrl: CONTROL_UI,
        })
        app = createApp(new MockGateway() as never)
      }

      await deployment('legacy')
      record('configuration not-ready', await configuration())
      record('complete not-ready', await post('complete', outage.input))
      await database.pool.query('DELETE FROM identity_authority')
      record('complete authority-unverifiable', await post('complete', outage.input))

      if (process.env.UPDATE_WIRE_GOLDENS === '1') {
        writeFileSync(WIRE_FILE, `${JSON.stringify(records, null, 2)}\n`)
      }
      expect(existsSync(WIRE_FILE), 'the recorded answers are committed').toBe(true)
      expect(records).toEqual(JSON.parse(readFileSync(WIRE_FILE, 'utf8')))
    })

    it('an attempt is cancelled only by its own browser', async () => {
      const { input } = await begin((await person()).claims)
      const other = await post('cancel', { ...input, browserBinding: random() })
      expect([other.status, other.body]).toEqual([400, { error: 'oidc_attempt_rejected' }])
      const own = await post('cancel', input)
      expect([own.status, own.body]).toEqual([200, { outcome: 'attempt_cancelled' }])
      expect(await attemptOf(input.state)).toMatchObject({ status: 'cancelled' })
      expect((await post('complete', input)).status).toBe(400)
    })

    it('a cancellation that the database refuses is not to be repeated', async () => {
      const { input } = await begin((await person()).claims)
      await database.pool.query(`REVOKE UPDATE ON ${TABLE} FROM ${RUNTIME}`)
      try {
        const failed = await post('cancel', input)
        expect([failed.status, failed.body]).toEqual([
          503,
          { error: 'oidc_storage_unavailable', retrySameAttempt: false },
        ])
      } finally {
        await database.pool.query(`GRANT UPDATE ON ${TABLE} TO ${RUNTIME}`)
      }
      expect(await attemptOf(input.state)).toMatchObject({ status: 'pending' })
      expect((await post('cancel', input)).status).toBe(200)
    })

    it('a malformed request is refused before the engine', async () => {
      const { input } = await begin((await person()).claims)
      const invalid = [
        post('attempts', {}),
        post('attempts', { browserBinding: 'short' }),
        post('complete', { ...input, state: 'short' }),
        post('complete', { ...input, state: { toString: 1, valueOf: 1 } }),
        post('cancel', { ...input, state: { toString: 1, valueOf: 1 } }),
        post('complete', { ...input, code: '' }),
        post('complete', { ...input, issuer: 1 }),
        post('complete', { ...input, browserBinding: null }),
        post('cancel', { state: input.state }),
      ]
      for (const response of await Promise.all(invalid)) {
        expect([response.status, response.body]).toEqual([400, { error: 'invalid_oidc_attempt' }])
      }
      expect(await attemptOf(input.state)).toMatchObject({ status: 'pending' })
    })

    it('are limited per attempt and per address', async () => {
      config.adminPublicTokenRlPerMin = 2
      config.adminPublicTokenIpRlPerMin = 4
      app = createApp(new MockGateway() as never)
      const statuses = async (times: number, call: () => PromiseLike<request.Response>) => {
        const found: number[] = []
        for (let i = 0; i < times; i += 1) found.push((await call()).status)
        return found
      }
      try {
        const input = { state: random(), code: 'fixture-code', browserBinding: random() }
        for (const action of ['complete', 'cancel'] as const) {
          // The same attempt again, then others from the same address, then from elsewhere.
          const same = await statuses(3, () => post(action, input))
          expect(same, action).toEqual([400, 400, 429])
          const another = (address?: string) => () =>
            post(action, { ...input, state: random() }, address)
          expect(await statuses(3, another()), action).toEqual([400, 400, 429])
          expect(await statuses(1, another('198.51.100.8')), action).toEqual([400])
          // Counted as well when the state is none, whatever it is instead.
          const none = [{ toString: 1, valueOf: 1 }, ['a'], null]
          const odd = () => post(action, { ...input, state: none.shift() }, '198.51.100.9')
          expect(await statuses(3, odd), action).toEqual([400, 400, 429])
        }
        const start = (address?: string) => () =>
          post('attempts', { browserBinding: random() }, address)
        expect(await statuses(5, start())).toEqual([200, 200, 200, 200, 429])
        expect(await statuses(1, start('198.51.100.8'))).toEqual([200])
        // Nothing that a person sent is stored in the clear.
        const keys = await database.pool.query('SELECT * FROM rate_limit_buckets')
        expect(JSON.stringify(keys.rows)).not.toContain(input.state)
      } finally {
        Object.assign(config, configured)
        app = createApp(new MockGateway() as never)
      }
    })

    describe('and the sign-in of members', () => {
      const members = () =>
        express()
          .use(express.json())
          .use(createExternalOidcProfileFlowRouter(fakeChannelGateway({ channels: [] }) as never))
      const member = (action: string, body: object) =>
        request(members()).post(`/external/oidc/profile-flow/${action}`).send(body)

      it('a member attempt cannot be finished on the admin callback, nor the reverse', async () => {
        const administrator = await person({ administrator: true })
        const browserBinding = random()
        const begun = await member('attempts', { browserBinding })
        const asMember = {
          ...fake.authorize(begun.body.authorizationUrl, administrator.claims),
          browserBinding,
        }
        const { input: asAdministrator } = await begin(administrator.claims)

        const crossed = [
          await post('complete', asMember),
          await member('complete', asAdministrator),
        ]
        for (const response of crossed) {
          expect(response.status).toBe(400)
          expect(response.body).toEqual({ error: 'oidc_attempt_rejected' })
          expect(cookiesOf(response)).toEqual([])
        }
        expect((await member('complete', asMember)).body.outcome).toBe('member_signed_in')
        expect((await post('complete', asAdministrator)).body.outcome).toBe(
          'administrator_signed_in'
        )
      })

      it.each([
        ['Profile', {}, 'member_signed_in'],
        [
          'Desktop',
          {
            desktopSignIn: { codeChallenge: createHash('sha256').update('v').digest('base64url') },
          },
          'desktop_code_issued',
        ],
      ])('%s sign-in is unchanged', async (_app, context, outcome) => {
        const administrator = await person({ administrator: true })
        const browserBinding = random()
        const begun = await member('attempts', { browserBinding, ...context })
        const callback = fake.authorize(begun.body.authorizationUrl, administrator.claims)
        asked = []

        const completed = await member('complete', { ...callback, browserBinding })

        expect(completed.body).toMatchObject({ outcome, memberAuthenticationActivated: true })
        expect(cookiesOf(completed)).toEqual([])
        expect(asked.some(text => text.includes('FROM users'))).toBe(true)
        // Nothing of an administrator is read or written on the way.
        const foreign = /created_user|identity_authority|is_administrator|admin_authority/
        expect(asked.filter(text => foreign.test(text))).toEqual([])
        expect(await attemptOf(callback.state)).toEqual({
          purpose: OIDC_MEMBER_ATTEMPT_PURPOSE,
          status: 'completed',
          created_user: null,
        })
      })
    })
  })
})
