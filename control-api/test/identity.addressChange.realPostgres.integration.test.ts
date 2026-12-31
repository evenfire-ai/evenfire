import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool, type PoolClient } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { pool as corePool, rateLimitPool } from '../src/db.js'
import type { PinnedFetchOptions } from '../src/http/pinnedFetch.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import type { EffectiveUserAccessPolicy } from '../src/services/access/userAccessPolicy.js'
import { signInOidcMember } from '../src/services/auth/oidcMemberSignIn.js'
import {
  provisionAdminDesktopWorkspace,
  provisionMemberFromAdmin,
} from '../src/services/directory/adminProvisioning.js'
import {
  acceptInvitationForEmail,
  getInvitationByToken,
  listManagedMembersForUser,
  listPendingInvitations,
} from '../src/services/directory/membership.js'
import { endEmailLink } from '../src/services/externalChannelEmailLinkRecheck.js'
import { matchActiveUserByEmail } from '../src/services/externalChannelIdentityService.js'
import { slackChannelMediumAdapter } from '../src/services/externalChannelMediumAdapters.js'
import { actingAdmin } from '../src/services/identity/adminActor.js'
import { publishCanonicalConstraints } from '../src/services/identity/canonicalConstraints.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { signAdminToken, signCanonicalAdminToken } from '../src/utils/auth/adminAuthToken.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import { CONTROL_UI_ADMIN_SESSION_COOKIE } from '../src/utils/auth/sessionCookies.js'
import { fakeChannelGateway } from './helpers/fakeChannelGateway.js'
import { MigrationDatabases, runInitDb } from './helpers/migrationDatabases.js'
import {
  OIDC_MEMBER_SIGN_IN_FAKE_PUBLIC_IP,
  createOidcMemberSignInFakeProvider,
  oidcMemberSignInFakeTransport,
} from './helpers/oidcMemberSignInFakeProvider.js'
import { capturePinoOutput } from './helpers/pinoOutputCapture.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { createTeamsGatewayFake } from './helpers/teamsIdentityFakes.js'
import { TEAMS_FIXTURE, slackFixtureChannel } from './helpers/teamsIdentityFixtures.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.js'

/** The service that sends mails and signs their links. A link is the request in JSON. */
const mail = vi.hoisted(() => ({
  sent: [] as Array<{ path: string; email: string; id: string }>,
  fails: false,
}))
vi.mock('../src/memberRegistrationServiceClient.js', async importActual => ({
  ...(await importActual<object>()),
  memberRegistrationServiceRequest: async (
    _method: string,
    path: string,
    { body, check }: { body: Record<string, string>; check?: () => Promise<void> }
  ) => {
    await check?.()
    if (path.endsWith('/validate')) {
      const link = JSON.parse(body.token!) as { email: string; id: string }
      return { valid: true, email: link.email, confirmationUuid: link.id }
    }
    if (mail.fails) throw new Error('the mail was not sent')
    mail.sent.push({
      path,
      email: body.email!,
      id: (body.confirmationUuid ?? body.invitationUuid)!,
    })
    return { sent: true, registered: true }
  },
}))

vi.mock('node:dns/promises', () => ({
  lookup: async () => [{ address: OIDC_MEMBER_SIGN_IN_FAKE_PUBLIC_IP, family: 4 }],
}))
vi.mock('../src/http/pinnedFetch.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/http/pinnedFetch.js')>()
  return {
    ...actual,
    pinnedFetch: (url: string, field: string, options: PinnedFetchOptions = {}) =>
      actual.pinnedFetch(url, field, { ...options, transport: oidcMemberSignInFakeTransport }),
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const DEPLOYMENT = 'fixture-deployment'
const HASH = 'fixture-hash'
const NEW_PASSWORD = `UPDATE users SET password_hash = 'fixture-new-hash' WHERE id = $1`
const DEMOTE = 'UPDATE users SET is_administrator = false WHERE id = $1'
const PROMOTE = 'UPDATE users SET is_administrator = true WHERE id = $1'
const READDRESS = `UPDATE users SET email = 'moved-' || id || '@example.test' WHERE id = $1`
const ADDRESS_BACK = `UPDATE users SET email = 'fixture-' || id || '@example.test' WHERE id = $1`

type Person = { id: string; email: string }
type Method = 'get' | 'post' | 'put' | 'delete'

const SESSION_POLICY: EffectiveUserAccessPolicy = Object.freeze({
  policyVersion: '1',
  policyRevision: 'address-change-fixture',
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

describeRealPostgres('the address of an account', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  /** With the rules of unified accounts, and one without them. */
  let unified: { owner: Pool; serving: Pool }
  let old: { owner: Pool; serving: Pool }
  let now: { owner: Pool; serving: Pool }
  let floors: string
  let app: Express
  let clients: PoolClient[] = []
  /** What the service has asked the database, and how many transactions were open then. */
  let asked: string[] = []
  let openTransactions = 0
  /** For each read of the cluster, how many transactions were open. */
  let clusterReads: number[] = []
  /** Runs once, around the next statement with this text in a transaction. */
  let hook: { text: string; before?: () => unknown; after?: () => unknown } | undefined
  const outside = AsyncLocalStorage.snapshot()
  const configuredFloor = config.identityFloorDir

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    unified = await database('address_change_unified')
    old = await database('address_change_old')
    await publishRules()

    for (const pool of [corePool, rateLimitPool]) {
      vi.spyOn(pool, 'connect').mockImplementation((() =>
        now.serving.connect()) as typeof corePool.connect)
      vi.spyOn(pool, 'query').mockImplementation(((...args: Parameters<Pool['query']>) =>
        now.serving.query(...args)) as typeof corePool.query)
    }

    floors = await mkdtemp(join(tmpdir(), 'address-change-floor-'))
    await mkdir(join(floors, 'unified'))
    await writeFile(join(floors, 'unified', 'identityAuthority'), 'canonical')
    await writeFile(join(floors, 'unified', 'deploymentId'), DEPLOYMENT)

    const channels = fakeChannelGateway({
      channels: [{ hostRef: 'scribe', mode: 'workspace' }],
      hosts: { scribe: { contextRef: 'desk' } },
    })
    const read =
      <A extends unknown[], R>(ask: (...args: A) => R) =>
      (...args: A) => {
        clusterReads.push(openTransactions)
        return ask(...args)
      }
    app = createApp(
      Object.assign(new MockGateway(), {
        listResource: read(channels.listResource),
        getResource: read(channels.getResource),
      }) as never
    )
  }, 180_000)

  afterAll(async () => {
    try {
      vi.restoreAllMocks()
      config.identityFloorDir = configuredFloor
      for (const each of [unified, old]) if (each) await endPoolAndWaitForClients(each.serving)
      await databases?.close(name => adminPool.query(`DROP DATABASE IF EXISTS ${name}`))
      if (floors) await rm(floors, { recursive: true, force: true })
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    now = unified
    await deployment('canonical')
    asked = []
    clusterReads = []
    hook = undefined
    mail.sent = []
    mail.fails = false
  })

  afterEach(async () => {
    for (const client of clients) {
      await client.query('ROLLBACK')
      client.release()
    }
    clients = []
  })

  // ── The deployment and its people ─────────────────────────────────────────

  async function database(prefix: string) {
    const { pool: owner, url } = await databases.create(prefix)
    await runInitDb(owner)
    const serving = new Pool({
      connectionString: url.toString(),
      options: '-c role=control_api_runtime',
    })
    serving.on('connect', client => {
      const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>
      client.query = (async (statement: unknown, ...rest: unknown[]) => {
        const text = String(statement)
        asked.push(text)
        if (text === 'BEGIN') openTransactions += 1
        if (text === 'COMMIT' || text === 'ROLLBACK') openTransactions -= 1
        // Outside of a transaction the pool asks, and passes a callback.
        const inTransaction = typeof rest.at(-1) !== 'function'
        const due = inTransaction && hook && text.includes(hook.text) ? hook : undefined
        if (due) hook = undefined
        // What somebody else does meanwhile is no part of the request.
        await outside(() => due?.before?.())
        const result = await query(statement, ...rest)
        await outside(() => due?.after?.())
        return result
      }) as unknown as typeof client.query
    })
    return { owner, serving }
  }

  /** Puts the rules in force that a deployment with unified accounts has. */
  async function publishRules() {
    const client = await unified.owner.connect()
    try {
      await client.query('BEGIN')
      await client.query(`UPDATE control_admin_users SET status = 'disabled'`)
      await publishCanonicalConstraints(client)
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }

  async function deployment(mode: 'legacy' | 'canonical') {
    config.identityFloorDir = join(floors, mode === 'legacy' ? 'absent' : 'unified')
    await now.owner.query('DELETE FROM identity_authority')
    await now.owner.query(
      `INSERT INTO identity_authority (singleton, mode, setup_state, deployment_id)
       VALUES (true, $1, 'initialized', $2)`,
      [mode, mode === 'legacy' ? null : DEPLOYMENT]
    )
  }

  async function insert(statement: string, values: unknown[]): Promise<string> {
    const result = await now.owner.query(`${statement} RETURNING id::text AS id`, values)
    return (result.rows[0] as { id: string }).id
  }

  async function person(
    is: { administrator?: boolean; email?: string; hash?: string | null } = {}
  ): Promise<Person> {
    const id = randomUUID()
    const { administrator = false, email = `fixture-${id}@example.test`, hash = HASH } = is
    await insert(
      'INSERT INTO users (id, email, password_hash, is_administrator) VALUES ($1, $2, $3, $4)',
      [id, email, hash, administrator]
    )
    return { id, email }
  }

  async function administrator(is: { email?: string } = {}) {
    const who = await person({ ...is, administrator: true })
    const { generation } = await stateOf(who.id)
    const token = signCanonicalAdminToken(who.id, generation)
    return { ...who, cookie: `${CONTROL_UI_ADMIN_SESSION_COOKIE}=${token}` }
  }

  /** Changes to the database and the deployment of the old accounts, and signs one in. */
  async function oldAdministrator() {
    now = old
    await deployment('legacy')
    const id = await insert(
      `INSERT INTO control_admin_users (username, email, password_hash, role, status)
       VALUES ($1, $2, 'fixture', 'admin', 'active')`,
      [`fixture-${randomUUID().slice(0, 8)}`, `old-${randomUUID()}@example.test`]
    )
    const version = await now.owner.query<{ version: number }>(
      'SELECT session_version AS version FROM control_admin_users WHERE id = $1',
      [id]
    )
    const token = signAdminToken(id, 'admin', Number(version.rows[0]!.version))
    return { id, cookie: `${CONTROL_UI_ADMIN_SESSION_COOKIE}=${token}` }
  }

  /** Retires a user as the product does it: by somebody, with a recorded operation. */
  async function retire(id: string, db: Pick<PoolClient, 'query'> = now.owner) {
    const actor = (await person()).id
    const operation = await insert(
      `INSERT INTO desktop_user_retirement_operations
         (actor_type, actor_desktop_user_id, target_user_id, idempotency_key_hash,
          request_fingerprint, reason, request_id)
       VALUES ('platform_user', $1, $2, $3, repeat('b', 64), 'fixture', 'fixture')`,
      [actor, id, createHash('sha256').update(id).digest('hex')]
    )
    await db.query(
      `UPDATE users
          SET lifecycle_state = 'retired', retired_at = now(), retirement_reason = 'fixture',
              is_administrator = false, retired_by_type = 'platform_user',
              retired_by_desktop_user_id = $2, retirement_operation_id = $3
        WHERE id = $1`,
      [id, actor, operation]
    )
  }

  const stateOf = async (id: string) =>
    (
      await now.owner.query<{
        email: string
        name: string | null
        hash: string | null
        generation: string
        passwordGeneration: string
        /** Changes with every UPDATE of the row. */
        written: string
      }>(
        `SELECT email, name, password_hash AS hash,
                admin_authority_generation::text AS generation,
                password_auth_generation::text AS "passwordGeneration", xmin::text AS written
           FROM users WHERE id = $1`,
        [id]
      )
    ).rows[0]!

  type InvitationIs = {
    status?: string
    purpose?: string
    acceptedBy?: string
    token?: string
  }
  const invitation = (email: string, is: InvitationIs = {}) =>
    insert(
      `INSERT INTO invitations
         (email, role, status, purpose, token, expires_at, accepted_user_id, accepted_at)
       VALUES ($1, 'member', $2, $3, $4, now() + interval '1 day', $5,
               CASE WHEN $2 = 'accepted' THEN now() END)`,
      [
        email,
        is.status ?? 'pending',
        is.purpose ?? 'member_invitation',
        is.token ?? randomUUID(),
        is.acceptedBy ?? null,
      ]
    )
  const statusOf = async (
    table: 'invitations' | 'control_admin_email_change_requests',
    id: string
  ) =>
    (await now.owner.query<{ status: string }>(`SELECT status FROM ${table} WHERE id = $1`, [id]))
      .rows[0]!.status
  const requestStatus = (id: string) => statusOf('control_admin_email_change_requests', id)

  /** A request of an administrator for a new address, as the service stores it. */
  async function requestOf(userId: string, email = `asked-${randomUUID()}@example.test`) {
    const id = await insert(
      `INSERT INTO control_admin_email_change_requests
         (email, subject_user_id, subject_password_generation, subject_admin_generation)
       SELECT $2, id, password_auth_generation, admin_authority_generation
         FROM users WHERE id = $1`,
      [userId, email]
    )
    return { id, email }
  }

  // ── What people send ──────────────────────────────────────────────────────

  async function as(who: { cookie: string }, method: Method, path: string, body?: object) {
    const response = await request(app)
      [method](`/api/v1/admin${path}`)
      .set('Cookie', who.cookie)
      .send(body)
    return { status: response.status, body: response.body as Record<string, unknown> }
  }

  /** What Control UI sends after it has shown the person. */
  async function changeAddress(
    admin: { cookie: string },
    { id }: { id: string },
    email: unknown,
    seen: { observedGeneration?: unknown; observedEmail?: unknown } = {}
  ) {
    const { generation, email: stored } = (await stateOf(id)) ?? {}
    const body = { observedGeneration: generation, observedEmail: stored, email, ...seen }
    return as(admin, 'post', `/users/${id}/email`, body)
  }

  const link = ({ id, email }: { id: string; email: string }) => ({
    token: JSON.stringify({ id, email }),
  })
  async function confirmation(step: 'validate' | 'complete', of: { id: string; email: string }) {
    const response = await request(app)
      .post(`/api/v1/admin/auth/control-admin-email-confirmations/${step}`)
      .send(link(of))
    expect(response.headers['set-cookie']).toBeUndefined()
    return { status: response.status, body: response.body as Record<string, unknown> }
  }

  const newAddress = () => `new-${randomUUID()}@example.test`
  /** As long as a sign-in accepts one is 320 characters. */
  const longAddress = (length: number) => `${randomUUID()}@example.test`.padStart(length, 'x')
  const refused = (status: number, error: string) => ({ status, body: { error } })

  /** Runs `work` and returns what the service has logged meanwhile. */
  async function logged<T>(work: () => Promise<T>) {
    const log = capturePinoOutput('info')
    try {
      const result = await work()
      const changes = log
        .records()
        .filter(({ event }) => event === 'account_authority_changed')
        .map(({ action, userId, actorKind, actorId, generation }) => ({
          action,
          userId,
          actorKind,
          actorId,
          generation,
        }))
      return { result, changes, text: log.lines.join('\n') }
    } finally {
      log.restore()
    }
  }

  /** A second session inside a transaction; afterEach ends what a test leaves open. */
  async function session(...statements: string[]) {
    const client = await now.owner.connect()
    clients.push(client)
    await client.query('BEGIN')
    const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
    return {
      client,
      run: async (id: string) => {
        for (const statement of statements) await client.query(statement, [id])
      },
      commit: () => client.query('COMMIT'),
      blocks: () => waits('$1::int = ANY(pg_blocking_pids(pid))', rows[0]!.pid),
      waits: () => waits('pid = $1::int AND cardinality(pg_blocking_pids(pid)) > 0', rows[0]!.pid),
    }
  }

  async function waits(condition: string, pid: number) {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      const found = await now.owner.query(
        `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND ${condition}`,
        [pid]
      )
      if (found.rows.length > 0) return
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error('nobody waits')
  }

  /** What else can happen to a person while their address is changed. */
  const MEANWHILE: Record<string, (id: string, db: PoolClient) => Promise<unknown>> = {
    'a new password': (id, db) => db.query(NEW_PASSWORD, [id]),
    'another address': (id, db) => db.query(READDRESS, [id]),
    'another address and back': async (id, db) => {
      await db.query(READDRESS, [id])
      await db.query(ADDRESS_BACK, [id])
    },
    'a demotion': (id, db) => db.query(DEMOTE, [id]),
    'a demotion and back': async (id, db) => {
      await db.query(DEMOTE, [id])
      await db.query(PROMOTE, [id])
    },
    'a removal': (id, db) => retire(id, db),
  }

  // ── Name and channels ─────────────────────────────────────────────────────

  describe('saving the name and the channels of a member', () => {
    const channels = ['fixture-channel']
    const save = (who: { cookie: string }, id: string, body: object) =>
      as(who, 'put', `/users/${id}/context`, body)

    it('needs no address, and answers with what is saved', async () => {
      const admin = await administrator()
      const { id, email } = await person()
      const before = await stateOf(id)
      const answer = await save(admin, id, { name: 'Fixture Name', channels })
      expect(answer.status).toBe(200)
      expect(answer.body).toMatchObject({
        isAdministrator: false,
        adminGeneration: before.generation,
      })
      expect(answer.body).toEqual((await as(admin, 'get', `/users/${id}/context`)).body)
      expect(JSON.stringify(answer.body)).toContain('Fixture Name')
      expect(await stateOf(id)).toMatchObject({
        email,
        name: 'Fixture Name',
        generation: before.generation,
        passwordGeneration: before.passwordGeneration,
      })
    })

    it.each([
      ['a former address', 'former@example.test'],
      ['an empty one', ''],
      ['null', null],
      ['a number', 5],
      ['a zero byte', 'fixture\0@example.test'],
    ])('with %s in the form nothing is saved', async (_, email) => {
      const admin = await administrator()
      const { id } = await person()
      const before = await stateOf(id)
      const answer = await save(admin, id, { email, name: 'Fixture Name', channels })
      expect(answer).toEqual(refused(409, 'binding_changed'))
      expect(await stateOf(id)).toEqual(before)
      const profiles = await now.owner.query('SELECT 1 FROM profiles WHERE user_id = $1', [id])
      expect(profiles.rows).toEqual([])
    })

    it('another spelling is the same address, and is not saved', async () => {
      const admin = await administrator()
      const { id, email } = await person({ email: ` Fixture-${randomUUID()}@Example.Test` })
      const given = `${email.trim().toLowerCase()} `
      const answer = await save(admin, id, { email: given, name: 'Fixture Name', channels })
      expect(answer.status).toBe(200)
      expect(await stateOf(id)).toMatchObject({ email, name: 'Fixture Name' })
    })

    it('of nobody is 404', async () => {
      const admin = await administrator()
      expect(await save(admin, randomUUID(), { name: 'Fixture Name' })).toEqual(
        refused(404, 'not_found')
      )
    })

    it('with old accounts still saves the address', async () => {
      const admin = await oldAdministrator()
      const { id } = await person()
      const email = newAddress()
      const open = await invitation((await stateOf(id)).email)
      expect((await save(admin, id, { email, name: 'Fixture Name', channels })).status).toBe(200)
      expect(await stateOf(id)).toMatchObject({ email, name: 'Fixture Name' })
      expect(await statusOf('invitations', open)).toBe('revoked')
    })
  })

  // ── The address of somebody else ──────────────────────────────────────────

  describe('an administrator changes the address of somebody else', () => {
    it('in one update, which ends their sessions in Control UI', async () => {
      const admin = await administrator()
      const target = await administrator()
      await now.owner.query(
        `UPDATE users SET email_set_at = now() - interval '1 day' WHERE id = $1`,
        [target.id]
      )
      const before = await stateOf(target.id)
      const email = newAddress()

      const { result, changes, text } = await logged(() =>
        changeAddress(admin, target, `  ${email.toUpperCase()} `)
      )

      const generation = String(Number(before.generation) + 1)
      expect(result).toEqual({
        status: 200,
        body: { outcome: 'changed', userId: target.id, email, generation },
      })
      expect(await stateOf(target.id)).toMatchObject({
        email,
        hash: HASH,
        generation,
        passwordGeneration: String(Number(before.passwordGeneration) + 1),
      })
      expect(changes).toEqual([
        {
          action: 'email_change',
          userId: target.id,
          actorKind: 'canonical_admin',
          actorId: admin.id,
          generation,
        },
      ])
      expect(text).not.toContain('@example.test')
      // Senders in Slack and Teams that nobody matched before are compared again.
      const set = await now.owner.query(
        `SELECT email_set_at > now() - interval '1 hour' AS now FROM users WHERE id = $1`,
        [target.id]
      )
      expect(set.rows).toEqual([{ now: true }])
      expect((await as(target, 'get', '/settings/me')).status).toBe(401)
      expect((await as(admin, 'get', '/settings/me')).status).toBe(200)
    })

    it('ends what was sent for the former address, and nothing else', async () => {
      const admin = await administrator()
      const target = await person({ email: `Fixture-${randomUUID()}@example.test` })
      const another = await person()
      await now.owner.query(
        `INSERT INTO oidc_connections (id, issuer, client_id)
         VALUES ('fixture', 'https://issuer.example.test', 'fixture')`
      )
      await now.owner.query(
        `INSERT INTO user_oidc_links (user_id, connection_id, issuer, subject)
         VALUES ($1, 'fixture', 'https://issuer.example.test', $2)`,
        [target.id, target.id]
      )
      const ends = {
        invited: await invitation(` ${target.email.toUpperCase()}`),
        reset: await invitation(target.email, { purpose: 'password_reset' }),
      }
      const stays = {
        accepted: await invitation(target.email, { status: 'accepted' }),
        ofAnother: await invitation(another.email),
        resetOfAnother: await invitation(another.email, { purpose: 'password_reset' }),
      }
      const asked = await requestOf(target.id)
      const askedByAnother = await requestOf(another.id)

      expect((await changeAddress(admin, target, newAddress())).status).toBe(200)

      const statuses = async (of: Record<string, string>) =>
        Promise.all(Object.values(of).map(id => statusOf('invitations', id)))
      expect(await statuses(ends)).toEqual(['revoked', 'revoked'])
      expect(await statuses(stays)).toEqual(['accepted', 'pending', 'pending'])
      expect(await requestStatus(asked.id)).toBe('revoked')
      expect(await requestStatus(askedByAnother.id)).toBe('pending')
      const links = await now.owner.query('SELECT 1 FROM user_oidc_links WHERE user_id = $1', [
        target.id,
      ])
      expect(links.rows).toHaveLength(1)
    })

    it('to another spelling, which keeps the invitations and ends the resets', async () => {
      const admin = await administrator()
      const target = await person({ email: ` Fixture-${randomUUID()}@Example.Test ` })
      const before = await stateOf(target.id)
      const invited = await invitation(target.email.trim())
      const reset = await invitation(target.email.trim(), { purpose: 'password_reset' })
      const email = target.email.trim().toLowerCase()

      const answer = await changeAddress(admin, target, email)

      // Another spelling is the same address, so the administrator generation stays.
      const { generation } = before
      expect(answer.body).toEqual({ outcome: 'changed', userId: target.id, email, generation })
      expect(await stateOf(target.id)).toMatchObject({ email, generation })
      expect(await statusOf('invitations', invited)).toBe('pending')
      expect(await statusOf('invitations', reset)).toBe('revoked')
    })

    it('to the mailbox that lower() takes for the former one, which ends its invitations', async () => {
      const admin = await administrator()
      const id = randomUUID()
      const target = await person({ email: `\u212A-${id}@example.test` })
      const { generation } = await stateOf(target.id)
      const invited = await invitation(target.email)
      const answer = await changeAddress(admin, target, `k-${id}@example.test`)
      // The database counts it as another address, and so does what ends with one.
      expect(answer.body.generation).toBe(String(Number(generation) + 1))
      expect(await statusOf('invitations', invited)).toBe('revoked')
    })

    it('to the one they have, which writes nothing', async () => {
      const admin = await administrator()
      const target = await person()
      const before = await stateOf(target.id)
      const { result, changes } = await logged(() =>
        changeAddress(admin, target, target.email.toUpperCase())
      )
      const { email, generation } = before
      expect(result).toEqual({
        status: 200,
        body: { outcome: 'already', userId: target.id, email, generation },
      })
      expect(await stateOf(target.id)).toEqual(before)
      expect(changes).toEqual([])
    })

    it('who is removed, so that somebody else can get the address', async () => {
      const admin = await administrator()
      const target = await person()
      await retire(target.id)
      expect((await changeAddress(admin, target, newAddress())).status).toBe(200)
      expect((await as(admin, 'post', '/users', { email: target.email })).status).toBe(201)
    })

    it.each<[string, object, string]>([
      ['no address', { email: undefined }, 'email is required'],
      ['an empty address', { email: ' ' }, 'email is required'],
      ['a number', { email: 5 }, 'email is required'],
      ['no address at all', { email: 'fixture' }, 'email must be valid'],
      ['a zero byte', { email: 'fixture\0@example.test' }, 'email must be valid'],
      // lower() makes a k of the Kelvin sign.
      ['a letter that becomes another', { email: '\u212A@example.test' }, 'email must be valid'],
      ['321 characters', { email: longAddress(321) }, 'email must be valid'],
      ['no address seen', { observedEmail: undefined }, 'observedEmail is required'],
      ['no generation seen', { observedGeneration: undefined }, 'invalid_observed_generation'],
      ['a generation as a number', { observedGeneration: 1 }, 'invalid_observed_generation'],
      ['a text for a generation', { observedGeneration: 'x' }, 'invalid_observed_generation'],
    ])('%s is refused', async (_, given, error) => {
      const admin = await administrator()
      const target = await person()
      const before = await stateOf(target.id)
      const body = {
        observedGeneration: before.generation,
        observedEmail: target.email,
        email: newAddress(),
        ...given,
      }
      const answer = await as(admin, 'post', `/users/${target.id}/email`, body)
      expect(answer).toEqual(refused(400, error))
      expect(await stateOf(target.id)).toEqual(before)
    })

    it('refuses in this order: who, the own address, what was seen, whose address it is', async () => {
      const admin = await administrator()
      const target = await person()
      const { email: taken } = await person({ email: ` Taken-${randomUUID()}@Example.Test` })
      const before = await stateOf(target.id)
      const old = { observedGeneration: '99', observedEmail: 'former@example.test' }

      const nobody = { id: randomUUID() }
      expect(await changeAddress(admin, nobody, taken, old)).toEqual(refused(404, 'not_found'))
      const own = refused(409, 'own_address_needs_confirmation')
      expect(await changeAddress(admin, admin, taken, old)).toEqual(own)
      const upperCase = as(admin, 'post', `/users/${admin.id.toUpperCase()}/email`, {
        ...old,
        email: taken,
      })
      expect(await upperCase).toEqual(own)
      const changed = refused(409, 'target_changed')
      for (const seen of [
        { observedGeneration: '99' },
        { observedEmail: 'former@example.test' },
        { observedEmail: '\0' },
      ]) {
        expect(await changeAddress(admin, target, taken, seen)).toEqual(changed)
      }
      expect(await changeAddress(admin, target, taken)).toEqual(
        refused(409, 'email_already_exists')
      )
      expect(await stateOf(target.id)).toEqual(before)
    })

    it('is refused by the key when the address is taken at the same moment', async () => {
      const admin = await administrator()
      const target = await person()
      const email = newAddress()
      hook = { text: 'SET email = $2', before: () => person({ email }) }
      expect(await changeAddress(admin, target, email)).toEqual(
        refused(409, 'email_already_exists')
      )
      expect(await stateOf(target.id)).toMatchObject({ email: target.email })
    })

    it('has a route only with unified accounts', async () => {
      const admin = await oldAdministrator()
      const target = await person()
      const body = { observedGeneration: '1', observedEmail: target.email, email: newAddress() }
      expect(await as(admin, 'post', `/users/${target.id}/email`, body)).toEqual(
        refused(409, 'unified_accounts_required')
      )
      expect(await stateOf(target.id)).toMatchObject({ email: target.email })
    })

    it.each(Object.keys(MEANWHILE).concat('a promotion'))(
      'after %s, which came first, it is refused',
      async event => {
        const admin = await administrator()
        const target = event === 'a promotion' ? await person() : await administrator()
        const other = await session(PROMOTE)
        if (event === 'a promotion') await other.run(target.id)
        else await MEANWHILE[event]!(target.id, other.client)

        const email = newAddress()
        const answer = changeAddress(admin, target, email)
        await other.blocks()
        await other.commit()

        expect(await answer).toEqual(refused(409, 'target_changed'))
        expect((await stateOf(target.id)).email).not.toBe(email)
      }
    )

    it.each(Object.keys(MEANWHILE).concat('a promotion'))(
      '%s that comes second waits for it, and finds a new generation',
      async event => {
        const admin = await administrator()
        const target = event === 'a promotion' ? await person() : await administrator()
        const before = await stateOf(target.id)
        const other = await session(PROMOTE)
        let second: Promise<unknown> | undefined
        hook = {
          text: 'SET email = $2',
          after: async () => {
            second =
              event === 'a promotion'
                ? other.run(target.id)
                : MEANWHILE[event]!(target.id, other.client)
            await other.waits()
          },
        }
        const answer = await changeAddress(admin, target, newAddress())
        expect(answer.status).toBe(200)
        // Whoever compares the generation, as the product does, refuses the second one.
        expect(answer.body.generation).not.toBe(before.generation)
        expect((await stateOf(target.id)).generation).toBe(answer.body.generation)
        await second
        await other.commit()
      }
    )

    it('two at once: the second one is refused', async () => {
      const [one, two] = [await administrator(), await administrator()]
      const target = await person()
      const [first, second] = [newAddress(), newAddress()]
      let later: ReturnType<typeof changeAddress> | undefined
      const { generation } = await stateOf(target.id)
      hook = {
        text: 'SET email = $2',
        after: () => {
          later = changeAddress(two, target, second, {
            observedGeneration: generation,
            observedEmail: target.email,
          })
          return waits('$1::int > 0 AND cardinality(pg_blocking_pids(pid)) > 0', 1)
        },
      }
      expect((await changeAddress(one, target, first)).status).toBe(200)
      expect(await later).toEqual(refused(409, 'target_changed'))
      expect(await stateOf(target.id)).toMatchObject({ email: first })
    })
  })

  // ── The own address ───────────────────────────────────────────────────────

  describe('an administrator changes the own address', () => {
    const ask = (who: { cookie: string }, email: unknown) =>
      as(who, 'post', '/settings/email-change', { email })
    const pendingOf = async (who: { cookie: string }) =>
      ((await as(who, 'get', '/settings/me')).body.me as { pendingEmailChange: unknown })
        .pendingEmailChange
    const NOT_VALID = refused(404, 'invalid_confirmation')
    const NOT_FOUND = refused(404, 'not_found')

    async function asks(who: { cookie: string }, email = newAddress()) {
      const answer = await ask(who, email)
      expect(answer.status).toBe(202)
      const { id } = answer.body.confirmation as { id: string }
      return { id, email }
    }

    it('with a link that is sent to the new address', async () => {
      const admin = await administrator()
      const before = await stateOf(admin.id)
      const email = newAddress()

      const answer = await ask(admin, ` ${email.toUpperCase()}`)

      expect(answer).toMatchObject({ status: 202, body: { confirmation: { email } } })
      const { id, expiresAt, createdAt, status } = answer.body.confirmation as Record<
        string,
        string
      >
      expect(status).toBe('pending')
      expect(mail.sent).toEqual([
        { path: '/control-admin-email-confirmations/confirmations', email, id },
      ])
      expect(await stateOf(admin.id)).toEqual(before)
      const stored = await now.owner.query(
        `SELECT admin_id, subject_user_id::text AS subject,
                subject_password_generation::text AS password, subject_admin_generation::text AS admin
           FROM control_admin_email_change_requests WHERE id = $1`,
        [id]
      )
      expect(stored.rows).toEqual([
        {
          admin_id: null,
          subject: admin.id,
          password: before.passwordGeneration,
          admin: before.generation,
        },
      ])
      expect(await pendingOf(admin)).toEqual({ email, expiresAt, createdAt })
      expect(await pendingOf(await administrator())).toBeNull()
    })

    it('when they open the link, without a session', async () => {
      const admin = await administrator()
      const change = await asks(admin)
      const invited = await invitation(admin.email)
      const reset = await invitation(admin.email, { purpose: 'password_reset' })
      const before = await stateOf(admin.id)

      expect(await confirmation('validate', change)).toEqual({
        status: 200,
        body: { valid: true, email: change.email, confirmationUuid: change.id },
      })
      expect(await stateOf(admin.id)).toEqual(before)

      const { result, changes, text } = await logged(() => confirmation('complete', change))
      const login = { username: change.email }
      expect(result).toEqual({
        status: 200,
        body: { completed: true, alreadyConfirmed: false, login },
      })
      const generation = String(Number(before.generation) + 1)
      expect(await stateOf(admin.id)).toMatchObject({ email: change.email, hash: HASH, generation })
      expect(changes).toEqual([
        {
          action: 'email_change',
          userId: admin.id,
          actorKind: 'canonical_admin',
          actorId: admin.id,
          generation,
        },
      ])
      expect(text).not.toContain('@example.test')
      expect((await as(admin, 'get', '/settings/me')).status).toBe(401)
      expect(await statusOf('invitations', invited)).toBe('revoked')
      expect(await statusOf('invitations', reset)).toBe('revoked')
      expect(await requestStatus(change.id)).toBe('confirmed')

      const again = await logged(() => confirmation('complete', change))
      expect(again.result).toEqual({
        status: 200,
        body: { completed: true, alreadyConfirmed: true, login },
      })
      expect(again.changes).toEqual([])
      expect((await stateOf(admin.id)).generation).toBe(generation)
      expect(await confirmation('validate', change)).toEqual(NOT_VALID)

      // The link is no longer good when the address has changed again.
      await now.owner.query(READDRESS, [admin.id])
      expect(await confirmation('complete', change)).toEqual(NOT_FOUND)
    })

    it('to another spelling', async () => {
      const admin = await administrator({ email: `Fixture-${randomUUID()}@Example.Test` })
      const change = await asks(admin, admin.email.toLowerCase())
      expect((await confirmation('complete', change)).status).toBe(200)
      expect(await stateOf(admin.id)).toMatchObject({ email: change.email })
    })

    it.each(Object.keys(MEANWHILE))('not with a link from before %s', async event => {
      const admin = await administrator()
      const change = await asks(admin)
      const other = await session()
      await MEANWHILE[event]!(admin.id, other.client)
      await other.commit()
      const before = await stateOf(admin.id)

      expect(await confirmation('validate', change)).toEqual(NOT_VALID)
      expect(await confirmation('complete', change)).toEqual(NOT_FOUND)
      expect(await stateOf(admin.id)).toEqual(before)
    })

    it.each(Object.keys(MEANWHILE))('not while %s is being saved', async event => {
      const admin = await administrator()
      const change = await asks(admin)
      const other = await session()
      await MEANWHILE[event]!(admin.id, other.client)
      const answer = confirmation('complete', change)
      await other.blocks()
      await other.commit()
      expect(await answer).toEqual(NOT_FOUND)
      expect((await stateOf(admin.id)).email).not.toBe(change.email)
    })

    it.each(Object.keys(MEANWHILE))('%s that comes second waits for it', async event => {
      const admin = await administrator()
      const change = await asks(admin)
      const { generation } = await stateOf(admin.id)
      const other = await session()
      let second: Promise<unknown> | undefined
      hook = {
        text: 'SET email = $2',
        after: async () => {
          second = MEANWHILE[event]!(admin.id, other.client)
          await other.waits()
        },
      }
      expect((await confirmation('complete', change)).status).toBe(200)
      expect((await stateOf(admin.id)).generation).not.toBe(generation)
      await second
      await other.commit()
    })

    it.each([
      ['too late', `SET expires_at = now() - interval '1 second'`],
      ['that was revoked', `SET status = 'revoked'`],
    ])('not with a link %s', async (_, set) => {
      const admin = await administrator()
      const change = await asks(admin)
      await now.owner.query(`UPDATE control_admin_email_change_requests ${set} WHERE id = $1`, [
        change.id,
      ])
      expect(await confirmation('validate', change)).toEqual(NOT_VALID)
      expect(await confirmation('complete', change)).toEqual(NOT_FOUND)
      expect(await pendingOf(admin)).toBeNull()
      expect(await stateOf(admin.id)).toMatchObject({ email: admin.email })
    })

    it('not with a link for another address, or for a request of an old account', async () => {
      const admin = await administrator()
      const change = await asks(admin)
      const oldAccount = await insert(
        `INSERT INTO control_admin_users (username, password_hash, status)
         VALUES ($1, 'fixture', 'disabled')`,
        [`fixture-${randomUUID()}`]
      )
      const email = newAddress()
      const ofOldAccount = await insert(
        'INSERT INTO control_admin_email_change_requests (admin_id, email) VALUES ($1, $2)',
        [oldAccount, email]
      )
      for (const wrong of [
        { ...change, email: newAddress() },
        { id: ofOldAccount, email },
        { id: randomUUID(), email },
      ]) {
        expect(await confirmation('validate', wrong)).toEqual(NOT_VALID)
        expect(await confirmation('complete', wrong)).toEqual(NOT_FOUND)
      }
      expect(await requestStatus(ofOldAccount)).toBe('pending')
    })

    it.each<[string, () => Promise<string>]>([
      ['a member', async () => (await person()).id],
      [
        'an administrator who is removed',
        async () => {
          const { id } = await person()
          await retire(id)
          await now.owner.query(PROMOTE, [id])
          return id
        },
      ],
    ])('not with a request of %s, whatever generations it has', async (_, who) => {
      const id = await who()
      const change = await requestOf(id)
      const before = await stateOf(id)
      expect(await confirmation('validate', change)).toEqual(NOT_VALID)
      expect(await confirmation('complete', change)).toEqual(NOT_FOUND)
      expect(await stateOf(id)).toEqual(before)
    })

    it('not with a link from before another spelling, which raises one generation', async () => {
      const admin = await administrator()
      const change = await asks(admin)
      const { generation } = await stateOf(admin.id)
      await now.owner.query('UPDATE users SET email = upper(email) WHERE id = $1', [admin.id])
      expect((await stateOf(admin.id)).generation).toBe(generation)
      expect(await confirmation('complete', change)).toEqual(NOT_FOUND)
    })

    it('to the one they have, which writes nothing', async () => {
      const admin = await administrator()
      const change = await asks(admin, admin.email)
      const before = await stateOf(admin.id)
      const { result, changes } = await logged(() => confirmation('complete', change))
      expect(result.status).toBe(200)
      expect(await stateOf(admin.id)).toEqual(before)
      expect(changes).toEqual([])
      expect(await requestStatus(change.id)).toBe('confirmed')
    })

    it('not when member accounts stop administering before it has the locks', async () => {
      const admin = await administrator()
      const change = await asks(admin)
      const before = await stateOf(admin.id)
      const complete = (meanwhile: () => unknown) => {
        hook = { text: 'set_config(name', before: meanwhile }
        return confirmation('complete', change)
      }
      expect(await complete(() => now.owner.query('DELETE FROM identity_authority'))).toMatchObject(
        {
          status: 503,
          body: { error: 'authority_unverifiable' },
        }
      )
      await deployment('canonical')
      expect(await complete(() => deployment('legacy'))).toEqual(NOT_FOUND)
      expect(await stateOf(admin.id)).toEqual(before)
    })

    it('gives up while somebody else keeps the request', { timeout: 20_000 }, async () => {
      const admin = await administrator()
      const change = await asks(admin)
      const other = await session(
        'SELECT 1 FROM control_admin_email_change_requests WHERE id = $1 FOR UPDATE'
      )
      await other.run(change.id)
      expect(await confirmation('complete', change)).toMatchObject({
        status: 503,
        body: { error: 'identity_busy' },
      })
      await other.commit()
      expect((await confirmation('complete', change)).status).toBe(200)
    })

    it('with the latest link only', async () => {
      const admin = await administrator()
      const first = await asks(admin)
      const second = await asks(admin)
      expect(await confirmation('complete', first)).toEqual(NOT_FOUND)
      expect((await confirmation('complete', second)).status).toBe(200)
    })

    it('not to the address of somebody else, at the request and at the confirmation', async () => {
      const admin = await administrator()
      const { email: taken } = await person({ email: ` Taken-${randomUUID()}@Example.Test` })
      const DUPLICATE = refused(409, 'duplicate_email')
      expect(await ask(admin, taken)).toEqual(DUPLICATE)

      const change = await asks(admin)
      await person({ email: change.email.toUpperCase() })
      expect(await confirmation('complete', change)).toEqual(DUPLICATE)

      const raced = await asks(admin)
      hook = { text: 'SET email = $2', before: () => person({ email: raced.email }) }
      expect(await confirmation('complete', raced)).toEqual(DUPLICATE)
      expect(await stateOf(admin.id)).toMatchObject({ email: admin.email })
    })

    it('two ask for one address: the second is refused while the first can confirm', async () => {
      const [one, two] = [await administrator(), await administrator()]
      const { id, email } = await asks(one)
      expect(await ask(two, email)).toEqual(refused(409, 'duplicate_email'))
      await now.owner.query(NEW_PASSWORD, [one.id])
      await asks(two, email)
      expect(await requestStatus(id)).toBe('revoked')
    })

    it.each([
      ['no address', '', 'email is required'],
      ['no address at all', 'fixture', 'email must be valid'],
      // lower() makes a k of the Kelvin sign.
      ['a letter that becomes another', '\u212A@example.test', 'email must be valid'],
      ['321 characters', longAddress(321), 'email must be valid'],
    ])('%s is refused', async (_, email, error) => {
      expect(await ask(await administrator(), email)).toEqual(refused(400, error))
    })

    it('a mail that fails ends the request', async () => {
      const admin = await administrator()
      mail.fails = true
      expect((await ask(admin, newAddress())).status).toBe(500)
      expect(await pendingOf(admin)).toBeNull()
    })

    it('no mail is sent for somebody who was demoted after the request', async () => {
      const admin = await administrator()
      hook = {
        text: 'INSERT INTO control_admin_email_change_requests',
        after: () => {
          hook = { text: 'COMMIT', after: () => now.owner.query(DEMOTE, [admin.id]) }
        },
      }
      expect(await ask(admin, newAddress())).toMatchObject(refused(401, 'admin_proof_stale'))
      expect(mail.sent).toEqual([])
      const requests = await now.owner.query(
        'SELECT status FROM control_admin_email_change_requests WHERE subject_user_id = $1',
        [admin.id]
      )
      expect(requests.rows).toEqual([{ status: 'revoked' }])
    })

    it('with old accounts as before', async () => {
      const admin = await oldAdministrator()
      const change = await asks(admin)
      expect((await confirmation('validate', change)).status).toBe(200)
      expect((await confirmation('complete', change)).body).toMatchObject({
        completed: true,
        alreadyConfirmed: false,
      })
      const account = await now.owner.query('SELECT email FROM control_admin_users WHERE id = $1', [
        admin.id,
      ])
      expect(account.rows).toEqual([{ email: change.email }])
    })
  })

  // ── New accounts ──────────────────────────────────────────────────────────

  describe('a new account', () => {
    it('begins with its first generation, and a password raises it once', async () => {
      const admin = await administrator()
      const email = newAddress()
      const answer = await as(admin, 'post', '/users', {
        email: ` ${email.toUpperCase()}`,
        name: 'N',
      })
      expect(answer).toMatchObject({ status: 201, body: { email, name: 'N' } })
      const id = answer.body.id as string
      expect(await stateOf(id)).toMatchObject({ generation: '1', passwordGeneration: '1' })
      const agents = await now.owner.query(
        'SELECT agent_name AS name FROM user_agents WHERE user_id = $1',
        [id]
      )
      expect(agents.rows).toEqual([{ name: 'scribe' }])
      // A slow cluster must not keep the locks of the administrator.
      expect(clusterReads.length).toBeGreaterThan(0)
      expect(new Set(clusterReads)).toEqual(new Set([0]))

      await provisionAdminDesktopWorkspace(workspace(email.toUpperCase()))
      expect(await stateOf(id)).toMatchObject({
        hash: 'fixture-provisioned',
        generation: '2',
        passwordGeneration: '2',
      })
    })

    it.each([
      ['no address', '', 'email is required'],
      ['no address at all', 'fixture', 'email must be valid'],
      // lower() makes a k of the Kelvin sign, which is another mailbox.
      ['a letter that becomes another', '\u212A@example.test', 'email must be valid'],
      ['321 characters', longAddress(321), 'email must be valid'],
    ])('is not made for %s', async (_, email, error) => {
      const admin = await administrator()
      expect(await as(admin, 'post', '/users', { email })).toEqual(refused(400, error))
    })

    it('is made for the longest address that can sign in', async () => {
      const email = longAddress(320)
      const answer = await as(await administrator(), 'post', '/users', { email })
      expect(answer).toMatchObject({ status: 201, body: { email } })
    })

    it('with old accounts is made for what was accepted before', async () => {
      const admin = await oldAdministrator()
      const id = randomUUID()
      for (const [typed, email] of [
        [`\u212A-${id}@example.test`, `k-${id}@example.test`],
        [`Fixture-${id}`, `fixture-${id}`],
      ]) {
        const answer = await as(admin, 'post', '/users', { email: typed })
        expect(answer).toMatchObject({ status: 201, body: { email } })
      }
    })

    it('another spelling of an address is a duplicate', async () => {
      const admin = await administrator()
      const { email } = await person({ email: ` Taken-${randomUUID()}@Example.Test` })
      expect(await as(admin, 'post', '/users', { email })).toMatchObject(
        refused(409, 'email_already_exists')
      )
    })

    const workspace = (email: string, seedPassword = true) => ({
      controlAdminId: randomUUID(),
      email,
      displayName: 'Fixture',
      passwordHash: 'fixture-provisioned',
      agentNames: [],
      contextIds: [],
      linkDesktopOperator: false,
      seedPassword,
    })
    const writesOfUsers = () => asked.filter(text => /^\s*(INSERT INTO|UPDATE) users\b/.test(text))

    it('with a password is one INSERT', async () => {
      const { userId } = await provisionAdminDesktopWorkspace(workspace(newAddress()))
      expect(await stateOf(userId)).toMatchObject({
        hash: 'fixture-provisioned',
        generation: '1',
        passwordGeneration: '1',
      })
      expect(writesOfUsers()).toHaveLength(1)
    })

    it('without a password has none', async () => {
      const { userId } = await provisionAdminDesktopWorkspace(workspace(newAddress(), false))
      expect(await stateOf(userId)).toMatchObject({ hash: null, generation: '1' })
    })

    it('is not made for an address that is stored in another spelling', async () => {
      const { id, email } = await person({ email: ` Fixture-${randomUUID()}@Example.Test` })
      const { generation } = await stateOf(id)
      expect(await provisionAdminDesktopWorkspace(workspace(email))).toEqual({ userId: id })
      expect(writesOfUsers()).toHaveLength(1)
      expect((await stateOf(id)).generation).toBe(String(Number(generation) + 1))
    })

    it('with old accounts gets its password in a second statement, as before', async () => {
      await oldAdministrator()
      asked = []
      await provisionAdminDesktopWorkspace(workspace(newAddress()))
      expect(writesOfUsers()).toHaveLength(2)
    })

    // The rules of unified accounts leave no old account in use, so this is without them.
    it.each([
      ['canonical', 'in one INSERT'],
      ['legacy', 'and then its password'],
    ] as const)('from an old account, %s: %s', async (mode, _) => {
      const { id: adminId } = await oldAdministrator()
      await deployment(mode)
      asked = []
      const input = {
        gateway: fakeChannelGateway({ channels: [] }),
        adminId,
        operatorSub: actingAdmin({ sub: adminId } as never),
        teamAssignments: [],
        seedPassword: true,
      }
      const result = await provisionMemberFromAdmin(input)
      expect(result).toMatchObject({ created: true })
      const { user } = result as { user: Person }
      expect(await stateOf(user.id)).toMatchObject({ hash: 'fixture' })
      const updates = writesOfUsers().filter(text => /^\s*UPDATE/.test(text))
      expect(updates).toHaveLength(mode === 'canonical' ? 0 : 1)

      await now.owner.query(`UPDATE users SET email = ' ' || upper(email) WHERE id = $1`, [user.id])
      if (mode === 'canonical') {
        expect(await provisionMemberFromAdmin(input)).toMatchObject({
          created: false,
          user: { id: user.id },
        })
      }
    })
  })

  // ── The other writes about a member ───────────────────────────────────────

  describe('the other writes about a member', () => {
    const medium = (userId: string, name = 'telegram', workspace: string | null = null) =>
      insert(
        `INSERT INTO workflow_approval_medium_accounts
           (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id, verified_at)
         VALUES ($1, $2, $3, $4, 'fixture', now())`,
        [userId, name, randomUUID(), workspace]
      )
    const waitingForPassword = async () => {
      const who = await person({ hash: null })
      await invitation(who.email, { status: 'accepted', acceptedBy: who.id })
      return who
    }

    type Prepared = { id: string; path: string; body?: object }
    const WRITES: Record<string, [Method, () => Promise<Prepared>, string[]]> = {
      'the name': [
        'put',
        async () => {
          const { id } = await person()
          return { id, path: 'context', body: { name: 'Fixture Name' } }
        },
        ['profiles', 'users'],
      ],
      'the address': [
        'post',
        async () => {
          const { id, email } = await person()
          const { generation } = await stateOf(id)
          const body = { observedGeneration: generation, observedEmail: email, email: newAddress() }
          return { id, path: 'email', body }
        },
        ['users'],
      ],
      'the preferred medium': [
        'put',
        async () => {
          const { id } = await person()
          return { id, path: `workflow-approval-mediums/${await medium(id)}/preference` }
        },
        ['workflow_approval_medium_accounts'],
      ],
      'a medium': [
        'delete',
        async () => {
          const { id } = await person()
          return { id, path: `workflow-approval-mediums/${await medium(id)}` }
        },
        ['external_channel_exclusions', 'workflow_approval_medium_accounts'],
      ],
      // A Slack account without its workspace.
      'a medium that excludes from nothing': [
        'delete',
        async () => {
          const { id } = await person()
          return { id, path: `workflow-approval-mediums/${await medium(id, 'slack')}` }
        },
        ['workflow_approval_medium_accounts'],
      ],
      'an identity of a medium': [
        'delete',
        async () => {
          const { id } = await person()
          const identity = await insert(
            `INSERT INTO external_channel_identities
               (user_id, medium, provider_scope_id, provider_account_id, origin)
             VALUES ($1, 'slack', 'T-fixture', $2, 'code')`,
            [id, randomUUID()]
          )
          return { id, path: `workflow-approval-mediums/identities/${identity}` }
        },
        ['external_channel_exclusions', 'external_channel_identities'],
      ],
      'a new exclusion': [
        'post',
        async () => {
          const { id } = await person()
          const body = { scope: { kind: 'all_channels' } }
          return { id, path: 'external-channel-exclusions', body }
        },
        ['external_channel_exclusions'],
      ],
      'the end of an exclusion': [
        'delete',
        async () => {
          const { id } = await person()
          const exclusion = await insert(
            `INSERT INTO external_channel_exclusions (user_id, scope_kind) VALUES ($1, 'all_channels')`,
            [id]
          )
          return { id, path: `external-channel-exclusions/${exclusion}` }
        },
        ['external_channel_exclusions'],
      ],
      'another mail to set a password': [
        'post',
        async () => {
          const { id } = await waitingForPassword()
          return { id, path: 'invitations/password-setup/resend' }
        },
        ['invitations'],
      ],
    }
    const TABLES = [
      'external_channel_exclusions',
      'external_channel_identities',
      'invitations',
      'profiles',
      'user_agents',
      'users',
      'workflow_approval_medium_accounts',
    ]
    async function stored() {
      const tables: Record<string, string> = {}
      for (const table of TABLES) {
        const { rows } = await now.owner.query<{ content: string }>(
          `SELECT coalesce(md5(string_agg(t::text, '|' ORDER BY t::text)), '') AS content
             FROM ${table} t`
        )
        tables[table] = rows[0]!.content
      }
      return tables
    }
    const changedSince = async (before: Record<string, string>) => {
      const after = await stored()
      return TABLES.filter(table => after[table] !== before[table])
    }

    it.each(Object.keys(WRITES))('%s is saved for a member administrator', async name => {
      const [method, prepare, tables] = WRITES[name]!
      const admin = await administrator()
      const { id, path, body } = await prepare()
      const before = await stored()
      asked = []
      const answer = await as(admin, method, `/users/${id}/${path}`, body)
      expect([200, 201, 204], JSON.stringify(answer)).toContain(answer.status)
      // The transaction that checks the administrator is the only one.
      expect(asked.filter(text => text === 'BEGIN')).toHaveLength(1)
      expect(await changedSince(before)).toEqual(tables)
      const exclusions = await now.owner.query(
        `SELECT coalesce(reverted_by, created_by) AS by,
                coalesce(reverted_by_type, created_by_type) AS kind
           FROM external_channel_exclusions WHERE user_id = $1`,
        [id]
      )
      const byAdmin = { by: admin.id, kind: 'canonical_admin' }
      expect(exclusions.rows).toEqual(
        tables.includes('external_channel_exclusions') ? [byAdmin] : []
      )
    })

    it.each(Object.keys(WRITES))('%s is not saved by somebody demoted meanwhile', async name => {
      const [method, prepare] = WRITES[name]!
      const admin = await administrator()
      const { id, path, body } = await prepare()
      const demotion = await session(DEMOTE)
      await demotion.run(admin.id)
      const before = await stored()
      const answer = as(admin, method, `/users/${id}/${path}`, body)
      await demotion.blocks()
      await demotion.commit()
      expect(await answer).toMatchObject(refused(401, 'admin_proof_stale'))
      expect(await changedSince(before)).toEqual(['users'])
      expect(mail.sent).toEqual([])
    })

    it.each(Object.keys(WRITES))('%s waits for another change of the person', async name => {
      const [method, prepare] = WRITES[name]!
      const admin = await administrator()
      const { id, path, body } = await prepare()
      const change = await session('SELECT 1 FROM users WHERE id = $1 FOR SHARE')
      await change.run(id)
      const answer = as(admin, method, `/users/${id}/${path}`, body)
      await change.blocks()
      await change.commit()
      expect([200, 201, 204]).toContain((await answer).status)
    })

    it('a new member is not created by somebody demoted meanwhile', async () => {
      const admin = await administrator()
      const demotion = await session(DEMOTE)
      await demotion.run(admin.id)
      const before = await stored()
      const answer = as(admin, 'post', '/users', { email: newAddress() })
      await demotion.blocks()
      await demotion.commit()
      expect(await answer).toMatchObject(refused(401, 'admin_proof_stale'))
      expect(await changedSince(before)).toEqual(['users'])
    })

    it('no mail to set a password is sent for somebody demoted before it', async () => {
      const admin = await administrator()
      const { id, email } = await waitingForPassword()
      hook = {
        text: 'INSERT INTO invitations',
        after: () => {
          hook = { text: 'COMMIT', after: () => now.owner.query(DEMOTE, [admin.id]) }
        },
      }
      const answer = await as(admin, 'post', `/users/${id}/invitations/password-setup/resend`)
      expect(answer).toMatchObject(refused(401, 'admin_proof_stale'))
      expect(mail.sent).toEqual([])
      const open = await now.owner.query(
        `SELECT status FROM invitations WHERE email = $1 AND status <> 'accepted'`,
        [email]
      )
      // Nobody can use a draft, and the cleanup removes it.
      expect(open.rows).toEqual([{ status: 'draft' }])
    })

    it('the mail to set a password is offered and sent when the spelling differs', async () => {
      const admin = await administrator()
      const key = `fixture-${randomUUID()}@example.test`
      const { id } = await person({ email: ` ${key}`, hash: null })
      await invitation(key, { status: 'accepted', acceptedBy: id })
      const users = await as(admin, 'get', `/users?q=${key}`)
      expect(users.body.items).toMatchObject([{ id, passwordPendingFromAcceptedInvitation: true }])
      const path = `/users/${id}/invitations/password-setup/resend`
      expect((await as(admin, 'post', path)).status).toBe(200)
      expect(mail.sent).toHaveLength(1)
    })
  })

  // ── Invitations of a person ───────────────────────────────────────────────

  describe('the invitations of a member are found', () => {
    /** The account stores spaces, and the invitation capitals. */
    async function invited() {
      const key = `fixture-${randomUUID()}@example.test`
      const who = await person({ email: ` ${key} `, hash: null })
      return { ...who, key, invitedAs: key.toUpperCase() }
    }

    it('in the list of the open ones', async () => {
      const { email, invitedAs } = await invited()
      const id = await invitation(invitedAs)
      await invitation(newAddress())
      expect(await listPendingInvitations(email)).toMatchObject([{ id }])
    })

    it('by the link of an open one, and of one that they accepted', async () => {
      const { id, invitedAs } = await invited()
      const [open, accepted, ofNobody] = [randomUUID(), randomUUID(), randomUUID()]
      await invitation(invitedAs, { token: open })
      await invitation(invitedAs, { token: accepted, status: 'accepted', acceptedBy: id })
      await invitation(invitedAs, { token: ofNobody, status: 'accepted' })
      expect(await getInvitationByToken(open)).toMatchObject({ userId: id })
      expect(await getInvitationByToken(accepted)).toMatchObject({ userId: id })
      expect(await getInvitationByToken(ofNobody)).toMatchObject({ userId: null })
    })

    it('and can be accepted', async () => {
      const { id, email, invitedAs } = await invited()
      const token = randomUUID()
      await invitation(invitedAs, { token })
      expect(await acceptInvitationForEmail([], email, token)).toMatchObject({
        data: { accepted: true, userId: id },
      })
    })

    it('by a manager, who sees that the password is missing', async () => {
      const { id, invitedAs } = await invited()
      await invitation(invitedAs, { status: 'accepted', acceptedBy: id })
      const manager = await person()
      const teamId = await insert('INSERT INTO teams (name) VALUES ($1)', ['Fixture'])
      for (const [userId, role] of [
        [manager.id, 'admin'],
        [id, 'member'],
      ]) {
        await now.owner.query(
          `INSERT INTO team_members (team_id, user_id, role, status) VALUES ($1, $2, $3, 'active')`,
          [teamId, userId, role]
        )
      }
      for (const targetUserId of [undefined, id]) {
        const members = await listManagedMembersForUser(manager.id, targetUserId)
        expect(members.find(member => member.id === id)).toMatchObject({
          passwordPendingFromAcceptedInvitation: true,
        })
      }
    })

    it('with old accounts only in the spelling of before', async () => {
      await oldAdministrator()
      const { email, key, invitedAs } = await invited()
      const token = randomUUID()
      await invitation(invitedAs, { token })
      expect(await listPendingInvitations(email)).toEqual([])
      expect(await listPendingInvitations(key)).toEqual([])
      expect(await acceptInvitationForEmail([], email, token)).toEqual({ error: 'forbidden' })
    })
  })

  // ── Addresses from a provider ─────────────────────────────────────────────

  describe('a sign-in through a provider', () => {
    /** Account creation is off, so a new person needs an invitation. */
    const fake = createOidcMemberSignInFakeProvider()

    type App = 'Profile UI' | 'Desktop'
    async function signIn(
      email: string,
      {
        app = 'Profile UI',
        link,
      }: { app?: App; link?: { invitationId: string; invitedEmail: string } } = {}
    ) {
      const { provider } = fake
      await now.owner.query(
        `INSERT INTO oidc_connections (id, issuer, client_id) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [provider.registrationId, provider.issuer, provider.clientId]
      )
      const proof = await fake.signIn({ sub: `subject-${email}`, email, email_verified: true })
      const codeChallenge = createHash('sha256').update('fixture').digest('base64url')
      const desktop = { kind: 'desktop_sign_in', codeChallenge } as const
      const result = await signInOidcMember({
        gateway: fakeChannelGateway({ channels: [] }),
        proof: {
          ...proof,
          ...(link ? { signInContext: { kind: 'invitation', ...link } } : {}),
          ...(app === 'Desktop' ? { signInContext: desktop } : {}),
        },
        provider,
        policy: provider.memberSignIn!,
        completion:
          app === 'Desktop'
            ? { kind: 'desktop_code', codeChallenge }
            : { kind: 'session', contract: 'v2', sessionPolicy: SESSION_POLICY },
      })
      const signedIn = app === 'Desktop' ? 'desktop_code_issued' : 'signed_in'
      return result.status === signedIn ? result.userId : result
    }

    /** With the capitals and spaces of the account, and an invitation to a team without them. */
    async function invitedMember() {
      const key = `fixture-${randomUUID()}@example.test`
      const { id } = await person({ email: ` ${key.replace('fixture', 'Fixture')} ` })
      const teamId = await insert('INSERT INTO teams (name) VALUES ($1)', ['Fixture'])
      const invitationId = await invitation(key)
      await now.owner.query('UPDATE invitations SET team_id = $2 WHERE id = $1', [
        invitationId,
        teamId,
      ])
      return { id, key, invitationId }
    }

    describe.each<App>(['Profile UI', 'Desktop'])('of %s', app => {
      it.each(['verified', 'contradicts the floor'])(
        'finds the person and their invitation by the key, when the record is %s',
        async record => {
          const { id, key, invitationId } = await invitedMember()
          if (record !== 'verified') await now.owner.query('DELETE FROM identity_authority')
          expect(await signIn(key, { app })).toBe(id)
          expect(await statusOf('invitations', invitationId)).toBe('accepted')
        }
      )

      it.each(['canonical', 'legacy'] as const)(
        'without the key finds an account and an invitation as before: %s',
        async mode => {
          now = old
          await deployment(mode)
          const { id, key, invitationId } = await invitedMember()
          // Without outer spaces, so the invitation creates an account of its own.
          const created = await signIn(key, { app })
          expect(created).toEqual(expect.any(String))
          expect(created).not.toBe(id)
          expect(await statusOf('invitations', invitationId)).toBe('accepted')

          const spaces = newAddress()
          await invitation(` ${spaces}`)
          expect(await signIn(spaces, { app })).toEqual({ status: 'refused', reason: 'no_account' })
        }
      )

      it('creates the account of an invitation that is stored with outer spaces', async () => {
        const email = newAddress()
        const id = await invitation(` ${email.toUpperCase()} `)
        expect(await signIn(email, { app })).toEqual(expect.any(String))
        expect(await statusOf('invitations', id)).toBe('accepted')
      })
    })

    it('from the link of an invitation ignores outer spaces only where the key is in force', async () => {
      const MISMATCH = { status: 'refused', reason: 'invitation_email_mismatch' }
      const { id, key, invitationId } = await invitedMember()
      const link = { invitationId, invitedEmail: ` ${key}` }
      expect(await signIn(key, { link })).toBe(id)
      // Now the account is linked, and its stored address is compared.
      expect(await signIn(key, { link })).toBe(id)
      const others = { invitationId, invitedEmail: newAddress() }
      expect(await signIn(key, { link: others })).toEqual(MISMATCH)

      const email = newAddress()
      const ofNew = { invitationId: await invitation(` ${email}`), invitedEmail: ` ${email}` }
      expect(await signIn(email, { link: ofNew })).toEqual(expect.any(String))

      now = old
      for (const mode of ['canonical', 'legacy'] as const) {
        await deployment(mode)
        expect(await signIn(key, { link })).toEqual(MISMATCH)
      }
    })

    it('asks nothing about administrators', async () => {
      const { key } = await invitedMember()
      asked = []
      await signIn(key)
      expect(asked.filter(text => text.includes('identity_authority'))).toEqual([])
    })

    it('with old accounts compares invitations with the statements of before', async () => {
      now = old
      await deployment('legacy')
      const email = newAddress()
      const link = { invitationId: await invitation(email), invitedEmail: email }
      asked = []
      expect(await signIn(email)).toEqual(expect.any(String))
      expect(await signIn(email, { link: { ...link, invitedEmail: ` ${email}` } })).toMatchObject({
        status: 'refused',
      })
      const compared = asked.filter(
        text => /FROM invitations/.test(text) && /email\) = /.test(text)
      )
      expect(compared.length).toBeGreaterThan(1)
      expect(asked.filter(text => /CASE WHEN EXISTS/.test(text))).toEqual([])
    })
  })

  describe('an address that Slack sends', () => {
    const SENDER = 'U0FIXTURE'
    const KEY = {
      providerScopeId: TEAMS_FIXTURE.slackWorkspaceId,
      providerAccountId: SENDER,
    }
    afterEach(() => {
      vi.unstubAllGlobals()
    })

    /** Slack says `email` for the sender. Returns how a message of them is answered. */
    function slack(email: string, userId: string) {
      const slackRoot = config.workflowApprovalSlackApiRoot.replace(/\/+$/, '')
      const answers: Record<string, object> = {
        'auth.test': { user_id: 'U0BOT', team_id: KEY.providerScopeId },
        'users.info': { user: { id: SENDER, team_id: KEY.providerScopeId, profile: { email } } },
      }
      vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
        const [method] = String(input)
          .slice(slackRoot.length + 1)
          .split('?')
        const headers = { 'x-oauth-scopes': 'users:read,users:read.email' }
        return Response.json({ ok: true, ...answers[method!] }, { headers })
      })
      const fake = createTeamsGatewayFake()
      const token = Buffer.from(`fixture-token-${randomUUID()}`).toString('base64')
      fake.setSecret(TEAMS_FIXTURE.namespace, TEAMS_FIXTURE.slackSecretName, {
        'slack-bot-token': token,
      })
      fake.setChannel(slackFixtureChannel({ accessUsers: [userId] }))
      const attribution = new DirectRunAttributionBindingService(async work => {
        const client = await corePool.connect()
        try {
          return await work(client)
        } finally {
          client.release()
        }
      })
      const host = express()
        .use(express.json())
        .use(createUserApprovalRequestsRoutes(fake.gateway, attribution))
      const { token: jwt } = issueMcpHostControlJwt(
        'sandbox-recipes',
        'address-change-fixture',
        [TEAMS_FIXTURE.hostRef],
        { scopes: ['workflow:approval:resolve'] }
      )
      return async () => {
        const response = await request(host)
          .post('/workflow-approval-mediums/resolve')
          .set('Authorization', `Bearer ${jwt}`)
          .send({
            providerIdentity: {
              medium: 'slack',
              providerUserId: SENDER,
              providerWorkspaceId: KEY.providerScopeId,
              providerChannelId: 'D0FIXTURE',
              providerChannelType: 'im',
              providerTarget: {
                hostRef: TEAMS_FIXTURE.hostRef,
                communicationChannelNamespace: TEAMS_FIXTURE.namespace,
                communicationChannelName: TEAMS_FIXTURE.slackChannelName,
              },
            },
          })
        return { status: response.status, body: response.body as unknown }
      }
    }

    it('links the account that stores it with outer spaces, and keeps the link', async () => {
      const key = `fixture-${randomUUID()}@example.test`
      const { id: userId } = await person({ email: ` ${key} ` })
      await now.owner.query('INSERT INTO user_agents (user_id, agent_name) VALUES ($1, $2)', [
        userId,
        TEAMS_FIXTURE.hostRef,
      ])
      const send = slack(key.toUpperCase(), userId)
      const found = { status: 200, body: { userId } }
      expect(await send()).toEqual(found)

      const due = await now.owner.query<{ id: string }>(
        `UPDATE external_channel_identities SET email_checked_at = now() - interval '25 hours'
          WHERE user_id = $1 AND origin = 'email' RETURNING id`,
        [userId]
      )
      asked = []
      expect(await send()).toEqual(found)
      // The address is theirs, so nothing began to end the link.
      expect(asked.filter(text => text.includes('AS "hasProviderEmail"'))).toEqual([])
      const [{ id: identityId } = { id: '' }] = due.rows
      const checked = await now.owner.query(
        `SELECT email_checked_at > now() - interval '1 hour' AS checked, disabled_at
           FROM external_channel_identities WHERE id = $1`,
        [identityId]
      )
      expect(checked.rows).toEqual([{ checked: true, disabled_at: null }])

      // The address became theirs while Slack was asked.
      const end = (providerEmail: string) =>
        endEmailLink({
          adapter: slackChannelMediumAdapter,
          key: KEY,
          identityId,
          userId,
          outcome: { kind: 'email_changed', providerEmail },
        })
      expect(await end(key)).toBe('stamped')
      expect(await end(newAddress())).toBe('ended')
    })

    it('belongs to nobody who is removed, or when two accounts have it', async () => {
      const retired = await person()
      await retire(retired.id)
      expect(await matchActiveUserByEmail(corePool, retired.email)).toMatchObject({ userId: null })

      // Without the rules, which do not allow it.
      now = old
      await deployment('canonical')
      const key = newAddress()
      const { id } = await person({ email: ` ${key}` })
      expect(await matchActiveUserByEmail(corePool, key)).toMatchObject({ userId: id })
      await person({ email: key })
      const { result, text } = await logged(() => matchActiveUserByEmail(corePool, key))
      expect(result).toMatchObject({ userId: null })
      expect(text).toContain('account_address_ambiguous')
      expect(text).not.toContain(key)
    })

    it.each(['verified', 'missing'])(
      'is no other mailbox where the key is in force, and the record is %s',
      async record => {
        const outside = `m\u00fcller-${randomUUID()}@example.test`
        const { id } = await person({ email: outside })
        const key = `k-${randomUUID()}@example.test`
        // lower() makes a k of the Kelvin sign.
        const another = key.replace('k', '\u212A')
        const { id: userId } = await person({ email: key })
        const identityId = await insert(
          `INSERT INTO external_channel_identities
             (user_id, medium, provider_scope_id, provider_account_id, origin, email_checked_at)
           VALUES ($1, 'slack', $2, $3, 'email', now() - interval '25 hours')`,
          [userId, KEY.providerScopeId, SENDER]
        )
        if (record === 'missing') await now.owner.query('DELETE FROM identity_authority')

        const found = async (email: string) =>
          (await matchActiveUserByEmail(corePool, email)).userId
        expect(await found(outside)).toBe(id)
        expect(await found(key)).toBe(userId)
        expect(await found(another)).toBeNull()

        // A link that is there ends, as for any address that is not the one of the person.
        await slack(another, userId)()
        const link = await now.owner.query(
          'SELECT disabled_reason AS reason FROM external_channel_identities WHERE id = $1',
          [identityId]
        )
        expect(link.rows).toEqual([{ reason: 'email_revalidation' }])
      }
    )

    it('is compared as before with old accounts, and without the key', async () => {
      await oldAdministrator()
      const key = `k-${randomUUID()}@example.test`
      await person({ email: ` ${key}` })
      expect(await matchActiveUserByEmail(corePool, key)).toMatchObject({ userId: null })
      const { id } = await person({ email: key })
      asked = []
      const another = key.replace('k', '\u212A')
      expect(await matchActiveUserByEmail(corePool, another)).toMatchObject({ userId: id })
      expect(asked.map(text => text.replace(/\s+/g, ' '))).toEqual([
        `SELECT now()::text AS "lookedUpAt", ARRAY( SELECT id::text FROM users` +
          ` WHERE lower(email) = lower($1) AND lifecycle_state = 'active' LIMIT 2 ) AS "userIds"`,
      ])

      await deployment('canonical')
      expect(await matchActiveUserByEmail(corePool, another)).toMatchObject({ userId: id })
    })
  })
})
