import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { initDb, withTransaction } from '../src/db.js'
import type { PinnedFetchOptions } from '../src/http/pinnedFetch.js'
import { rootLogger } from '../src/observability/logger.js'
import { createAdminAuthRouter } from '../src/routes/admin/auth.js'
import { HOST_APPROVAL_CHANNEL_LOOKUP_TIMEOUT_MS } from '../src/routes/admin/hostSpecValidation.js'
import { createExternalInvitationsRouter } from '../src/routes/external/invitations.js'
import type { EffectiveUserAccessPolicy } from '../src/services/access/userAccessPolicy.js'
import { createControlAdminInvitation } from '../src/services/adminAuthService.js'
import { type MemberTransaction, signInOidcMember } from '../src/services/auth/oidcMemberSignIn.js'
import {
  createAdminUser,
  createSilentInvitationForTeams,
  grantAgentAdditively,
  provisionMemberFromAdmin,
} from '../src/services/directory/index.js'
import { type FakeChannel, fakeChannelGateway } from './helpers/fakeChannelGateway.js'
import {
  OIDC_MEMBER_SIGN_IN_FAKE_PUBLIC_IP,
  type OidcMemberSignInFakeProvider,
  createOidcMemberSignInFakeProvider,
  oidcMemberSignInFakeTransport,
} from './helpers/oidcMemberSignInFakeProvider.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

const holder = vi.hoisted(() => ({ pool: null as unknown as Pool }))
const network = vi.hoisted(() => ({ lookup: vi.fn(), transport: vi.fn() }))
const registration = vi.hoisted(() => ({ validateControlAdminInvitationToken: vi.fn() }))
const passwordWork = vi.hoisted(() => ({ held: 0, taken: 0 }))

vi.mock('node:dns/promises', () => ({ lookup: () => network.lookup() }))

vi.mock('../src/http/pinnedFetch.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/http/pinnedFetch.js')>()
  return {
    ...actual,
    pinnedFetch: (url: string, field: string, options: PinnedFetchOptions = {}) =>
      actual.pinnedFetch(url, field, { ...options, transport: input => network.transport(input) }),
  }
})

// The services use the module-level pool; point it at this suite's database.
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

vi.mock('../src/services/controlAdminInvitationRegistrationService.js', async importOriginal => ({
  ...(await importOriginal<
    typeof import('../src/services/controlAdminInvitationRegistrationService.js')
  >()),
  validateControlAdminInvitationToken: registration.validateControlAdminInvitationToken,
}))

// The flow token is the stored invitation token here; the registration service that maps one to
// the other is not part of these tests.
vi.mock('../src/services/invitationFlowRegistrationService.js', async importOriginal => ({
  ...(await importOriginal<
    typeof import('../src/services/invitationFlowRegistrationService.js')
  >()),
  validateInvitationFlowToken: async (token: string, email: string) => ({
    email,
    invitationUuid: token,
  }),
}))

vi.mock('../src/services/access/userAccessRuntimePolicy.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/access/userAccessRuntimePolicy.js')>()),
  resolveEffectiveUserAccessPolicy: async (): Promise<EffectiveUserAccessPolicy> => ({
    policyVersion: '1',
    policyRevision: 'new-user-channel-grants-test',
    acceptV1: false,
    issueV1: false,
    acceptV2: true,
    issueV2: true,
    renewV2: true,
    switchCompatibility: false,
    minimumClientVersion: null,
    enforceMinimumClient: false,
  }),
}))

// Counts the password work slots, so a test can see whether one is held during the reads.
vi.mock('../src/services/auth/passwordWorkOwnership.js', async importOriginal => {
  const actual =
    await importOriginal<typeof import('../src/services/auth/passwordWorkOwnership.js')>()
  return {
    ...actual,
    withPasswordWorkLease: (work: Parameters<typeof actual.withPasswordWorkLease>[0]) =>
      actual.withPasswordWorkLease(async lease => {
        passwordWork.held += 1
        passwordWork.taken += 1
        try {
          return await work(lease)
        } finally {
          passwordWork.held -= 1
        }
      }),
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

type Gateway = ReturnType<typeof fakeChannelGateway>

const operatorSub = randomUUID()
const DESKTOP_CODE_CHALLENGE = 'c'.repeat(43)
const ENTRA_TENANT_ID = '6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f'
/** The claims of an organization account and of a guest in the same Entra tenant. */
const ORGANIZATION_CLAIMS = { tid: ENTRA_TENANT_ID, acct: 0, roles: ['Evenfire.Member'] }
const GUEST_CLAIMS = { ...ORGANIZATION_CLAIMS, acct: 1 }

let creatingProvider: OidcMemberSignInFakeProvider
let invitationOnlyProvider: OidcMemberSignInFakeProvider
let guestProvider: OidcMemberSignInFakeProvider

async function signInWithOidc(
  gateway: Gateway,
  fake: OidcMemberSignInFakeProvider,
  email: string,
  invitationId?: string,
  options: { transaction?: MemberTransaction; claims?: Record<string, unknown> } = {}
) {
  const { claims, ...deps } = options
  const proof = await fake.signIn({
    sub: `subject-${email}`,
    email,
    email_verified: true,
    ...claims,
  })
  return signInOidcMember(
    {
      gateway,
      proof: invitationId
        ? { ...proof, signInContext: { kind: 'invitation', invitationId, invitedEmail: email } }
        : proof,
      provider: fake.provider,
      policy: fake.provider.memberSignIn!,
      completion: { kind: 'desktop_code', codeChallenge: DESKTOP_CODE_CHALLENGE },
    },
    deps
  )
}

function invite(email: string) {
  return createSilentInvitationForTeams({ inviteeName: 'Invited Member', email })
}

async function acceptNewInvitation(gateway: Gateway, email: string): Promise<string> {
  const invitation = await invite(email)
  const accepted = await acceptByLink(gateway, email, String(invitation.token))
  if (accepted.status !== 200) throw new Error(accepted.body.message ?? accepted.body.error)
  return accepted.body.userId
}

function appWith(router: express.Router): express.Express {
  const app = express()
  app.use(express.json())
  app.use(router)
  app.use(
    (error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(500).json({ message: error.message })
    }
  )
  return app
}

function acceptByLink(gateway: Gateway, email: string, token: string) {
  return request(appWith(createExternalInvitationsRouter(gateway)))
    .post('/external/invitations/accept')
    .send({ email, token, sessionContract: 'v2' })
}

/** An administrator who hands over to `email`, and the pending Desktop invitation of that address. */
async function handOverTo(email: string) {
  const inviterEmail = `inviter-${email}`
  const inviter = await holder.pool.query<{ id: string }>(
    `INSERT INTO control_admin_users (username, email, password_hash, role, status, session_version)
     VALUES ($1, $2, 'fake-password-hash', 'admin', 'active', 1) RETURNING id`,
    [inviterEmail.split('@')[0], inviterEmail]
  )
  await holder.pool.query(`INSERT INTO users (email, name) VALUES ($1, 'Inviter')`, [inviterEmail])
  const adminInvitation = await createControlAdminInvitation(email, inviter.rows[0]!.id, {
    replaceInviter: true,
  })
  if (!('id' in adminInvitation)) throw new Error('the administrator invitation was not created')
  const desktopInvitation = await createSilentInvitationForTeams({
    inviteeName: 'Invited Member',
    email,
    purpose: 'admin_desktop_access',
  })
  registration.validateControlAdminInvitationToken.mockResolvedValue({
    email,
    invitationUuid: adminInvitation.id,
  })
  return {
    desktopInvitationId: String(desktopInvitation.id),
    /** What the completion writes, read back. */
    state: async () => {
      const result = await holder.pool.query(
        `SELECT (SELECT status FROM control_admin_users WHERE id = $1) AS "inviterAdmin",
                (SELECT lifecycle_state FROM users WHERE email = $2) AS "inviterUser",
                (SELECT status FROM control_admin_invitations WHERE id = $3) AS "adminInvitation",
                (SELECT status FROM invitations WHERE id = $4) AS "desktopInvitation"`,
        [inviter.rows[0]!.id, inviterEmail, adminInvitation.id, desktopInvitation.id]
      )
      return result.rows[0]
    },
  }
}

function completeHandOver(gateway: Gateway, email: string) {
  return request(appWith(createAdminAuthRouter(gateway)))
    .post('/admin/auth/control-admin-invitations/complete')
    .send({
      token: 'fake-control-admin-flow-token',
      email,
      username: `new-${email.split('@')[0]}`,
      password: 'fake-admin-password',
      useSameMemberPassword: true,
    })
}

type Site = {
  name: string
  /** Runs the path once. It creates the user, or finds the one that exists. */
  run: (gateway: Gateway, email: string) => Promise<string>
  /** Who the permission events name; the new user where no administrator acts. */
  operator: (userId: string) => string
}

const adminCreation: Site = {
  name: 'admin user creation',
  run: async (gateway, email) =>
    (await createAdminUser({ gateway, operatorSub, email, name: 'New Member' })).id,
  operator: () => operatorSub,
}

const oidcSignIn: Site = {
  name: 'OIDC sign-in',
  run: async (gateway, email) => {
    const result = await signInWithOidc(gateway, creatingProvider, email)
    if (result.status === 'refused') throw new Error(`sign-in refused: ${result.reason}`)
    return result.userId
  },
  operator: userId => userId,
}

const invitationAcceptance: Site = {
  name: 'invitation acceptance',
  run: acceptNewInvitation,
  operator: userId => userId,
}

const SITES: Site[] = [
  oidcSignIn,
  {
    name: 'admin provisioning',
    run: async (gateway, email) => {
      const admin = await holder.pool.query<{ id: string }>(
        `INSERT INTO control_admin_users (username, email, password_hash, role, status, session_version)
         VALUES ($1, $1, 'fake-password-hash', 'admin', 'active', 1)
         ON CONFLICT (username) DO UPDATE SET email = EXCLUDED.email
         RETURNING id`,
        [email]
      )
      const result = await provisionMemberFromAdmin({
        gateway,
        adminId: admin.rows[0]!.id,
        operatorSub,
        teamAssignments: [],
        seedPassword: false,
      })
      if ('error' in result) throw new Error(`provisioning refused: ${result.error}`)
      return result.user.id
    },
    operator: () => operatorSub,
  },
  invitationAcceptance,
  adminCreation,
]

describeRealPostgres('agents of open channels for new users on real PostgreSQL', () => {
  const database = `new_user_channel_grants_${randomBytes(6).toString('hex')}`
  let adminPool: Pool
  let email: string
  let agent: string

  beforeAll(async () => {
    const url = new URL(adminUrl!)
    url.pathname = `/${database}`
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    // A request that reads inside its transaction blocks the other requests of these tests. The
    // limit turns that into an error instead of a wait that never ends.
    await adminPool.query(`ALTER DATABASE "${database}" SET lock_timeout = '10s'`)
    holder.pool = new Pool({ connectionString: url.toString() })
    await initDb({ connect: () => holder.pool.connect() })
    creatingProvider = createOidcMemberSignInFakeProvider({
      memberSignInEnv: {
        CONTROL_API_OIDC_REGISTRATION_ID: 'fake-creating-registration',
        CONTROL_API_OIDC_ACCOUNT_CREATION: 'any_issuer_account',
      },
    })
    invitationOnlyProvider = createOidcMemberSignInFakeProvider()
    guestProvider = createOidcMemberSignInFakeProvider({
      issuer: `https://login.microsoftonline.com/${ENTRA_TENANT_ID}/v2.0`,
      memberSignInEnv: {
        CONTROL_API_OIDC_REGISTRATION_ID: 'fake-guest-registration',
        CONTROL_API_OIDC_TENANT_ID: ENTRA_TENANT_ID,
        CONTROL_API_OIDC_REQUIRED_CLAIM_NAME: 'roles',
        CONTROL_API_OIDC_REQUIRED_CLAIM_VALUE: 'Evenfire.Member',
        CONTROL_API_OIDC_ALLOW_GUESTS: 'true',
      },
    })
  }, 60_000)

  afterAll(async () => {
    try {
      await endPoolAndWaitForClients(holder.pool)
      if (!adminPool) return
      await waitForDatabaseConnectionsToClose(adminPool, database)
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    // The hand-over route admits few requests a minute from one address.
    await holder.pool.query(`DELETE FROM rate_limit_buckets`)
    registration.validateControlAdminInvitationToken.mockReset()
    const suffix = randomBytes(4).toString('hex')
    email = `person-${suffix}@example.test`
    agent = `agent-${suffix}`
    network.lookup
      .mockReset()
      .mockResolvedValue([{ address: OIDC_MEMBER_SIGN_IN_FAKE_PUBLIC_IP, family: 4 }])
    network.transport.mockReset().mockImplementation(input => oidcMemberSignInFakeTransport(input))
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  const openChannel = (hostRef: string): FakeChannel => ({ hostRef, mode: 'workspace' })

  /** One open channel on this test's agent, whose Host has a Context. */
  function oneOpenChannel(): Gateway {
    return fakeChannelGateway({
      channels: [openChannel(agent)],
      hosts: { [agent]: { contextRef: `${agent}-context` } },
    })
  }

  async function names(sql: string, userId: string): Promise<string[]> {
    const result = await holder.pool.query<{ name: string }>(sql, [userId])
    return result.rows.map(row => row.name)
  }
  const agentsOf = (userId: string) =>
    names(`SELECT agent_name AS name FROM user_agents WHERE user_id = $1 ORDER BY 1`, userId)
  const contextsOf = (userId: string) =>
    names(`SELECT context_id AS name FROM user_contexts WHERE user_id = $1 ORDER BY 1`, userId)

  async function userIdOf(address: string): Promise<string | undefined> {
    const result = await holder.pool.query<{ id: string }>(
      `SELECT id FROM users WHERE lower(email) = lower($1)`,
      [address]
    )
    return result.rows[0]?.id
  }

  /** The agent and Context grant events of a user, with the operator and the detail each names. */
  async function grantEvents(userId: string) {
    const result = await holder.pool.query<{
      target_ref: string
      operator_sub: string
      detail_ref: string | null
    }>(
      `SELECT target_ref, operator_sub, payload_metadata->>'detail_ref' AS detail_ref
         FROM administrative_events
        WHERE target_user_id = $1 AND action = 'permission_grant'
          AND (target_ref LIKE 'agent:%' OR target_ref LIKE 'context:%')
     ORDER BY target_ref`,
      [userId]
    )
    return result.rows
  }

  describe.each(SITES)('$name', site => {
    it('gives the new user the agents of the open channels and their Contexts', async () => {
      const second = `${agent}-second`
      const listed = `${agent}-listed`
      const unset = `${agent}-unset`
      const gateway = fakeChannelGateway({
        channels: [
          openChannel(second),
          openChannel(agent),
          { hostRef: listed, mode: 'members' },
          { hostRef: unset },
          openChannel(agent),
        ],
        hosts: {
          [agent]: { contextRef: `${agent}-context` },
          [second]: {},
          [listed]: {},
          [unset]: {},
        },
      })

      const userId = await site.run(gateway, email)

      expect(await userIdOf(email)).toBe(userId)
      expect(await agentsOf(userId)).toEqual([agent, second])
      expect(await contextsOf(userId)).toEqual([`${agent}-context`])
      const operator = site.operator(userId)
      // The gateway names channels by index. Two open channels name `agent`: the first one counts.
      expect(await grantEvents(userId)).toEqual([
        {
          target_ref: `agent:${agent}`,
          operator_sub: operator,
          detail_ref: 'open_channel:channel-1',
        },
        {
          target_ref: `agent:${second}`,
          operator_sub: operator,
          detail_ref: 'open_channel:channel-0',
        },
        {
          target_ref: `context:${agent}-context`,
          operator_sub: operator,
          detail_ref: 'open_channel:channel-1',
        },
      ])
      expect(gateway.listResource).toHaveBeenCalledTimes(1)
      // One Host read per distinct agent of the open channels.
      expect(gateway.getResource.mock.calls.map(call => call[1])).toEqual([agent, second])
    })

    it('creates no user when the channels cannot be listed', async () => {
      const gateway = oneOpenChannel()
      gateway.listResource.mockRejectedValue(new Error('channel list unavailable'))

      await expect(site.run(gateway, email)).rejects.toThrow('channel list unavailable')

      expect(gateway.listResource).toHaveBeenCalledTimes(1)
      expect(await userIdOf(email)).toBeUndefined()

      const retried = await site.run(oneOpenChannel(), email)
      expect(await agentsOf(retried)).toEqual([agent])
    })
  })

  describe.each(SITES.filter(site => site !== adminCreation))('$name again', site => {
    it('does not give back an agent that was removed from an existing user', async () => {
      const gateway = oneOpenChannel()
      const userId = await site.run(gateway, email)
      expect(await agentsOf(userId)).toEqual([agent])
      await holder.pool.query(`DELETE FROM user_agents WHERE user_id = $1`, [userId])
      await holder.pool.query(`DELETE FROM user_contexts WHERE user_id = $1`, [userId])

      expect(await site.run(gateway, email)).toBe(userId)

      expect(await agentsOf(userId)).toEqual([])
      expect(await contextsOf(userId)).toEqual([])
      expect(gateway.listResource).toHaveBeenCalledTimes(1)
    })
  })

  it('refuses to create a user that exists, and grants nothing', async () => {
    const gateway = oneOpenChannel()
    const userId = await adminCreation.run(gateway, email)
    await holder.pool.query(`DELETE FROM user_agents WHERE user_id = $1`, [userId])

    await expect(adminCreation.run(gateway, email)).rejects.toMatchObject({ code: '23505' })

    expect(await agentsOf(userId)).toEqual([])
    expect(gateway.listResource).toHaveBeenCalledTimes(1)
  })

  it.each([oidcSignIn, invitationAcceptance])(
    '$name grants nothing when its insert finds the row of another transaction',
    async site => {
      const gateway = oneOpenChannel()
      const other = await holder.pool.connect()
      try {
        await other.query('BEGIN')
        const inserted = await other.query<{ id: string }>(
          `INSERT INTO users (email, name) VALUES ($1, 'Other Transaction') RETURNING id`,
          [email]
        )
        const running = site.run(gateway, email)
        await vi.waitFor(
          async () => {
            const waiting = await adminPool.query(
              `SELECT 1 FROM pg_stat_activity
                WHERE datname = $1 AND wait_event_type = 'Lock' AND query LIKE '%INSERT INTO users%'`,
              [database]
            )
            expect(waiting.rowCount).toBe(1)
          },
          { timeout: 10_000, interval: 50 }
        )
        await other.query('COMMIT')

        expect(await running).toBe(inserted.rows[0]!.id)
        expect(await agentsOf(inserted.rows[0]!.id)).toEqual([])
        expect(gateway.listResource).not.toHaveBeenCalled()
      } finally {
        other.release()
      }
    }
  )

  it('creates no user when a Host cannot be read', async () => {
    const gateway = oneOpenChannel()
    gateway.getResource.mockRejectedValue(new Error('Host read unavailable'))

    await expect(adminCreation.run(gateway, email)).rejects.toThrow('Host read unavailable')

    expect(gateway.listResource).toHaveBeenCalledTimes(1)
    expect(gateway.getResource).toHaveBeenCalledTimes(1)
    expect(await userIdOf(email)).toBeUndefined()
  })

  it.each(['listResource', 'getResource'] as const)(
    'creates no user when %s passes the time limit that the reads share',
    async slowRead => {
      const realTimeout = AbortSignal.timeout.bind(AbortSignal)
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => realTimeout(50))
      const gateway = oneOpenChannel()
      const untilAborted = (signal: AbortSignal | undefined) =>
        new Promise<never>((_resolve, reject) => {
          signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })
        })
      if (slowRead === 'listResource') {
        gateway.listResource.mockImplementation((_plural, _namespace, signal) =>
          untilAborted(signal)
        )
      } else {
        gateway.getResource.mockImplementation((_plural, _name, _namespace, signal) =>
          untilAborted(signal)
        )
      }

      await expect(adminCreation.run(gateway, email)).rejects.toMatchObject({
        name: 'TimeoutError',
      })

      expect(timeout.mock.calls).toEqual([[HOST_APPROVAL_CHANNEL_LOOKUP_TIMEOUT_MS]])
      const signal = gateway.listResource.mock.calls[0]![2]
      expect(signal).toBe(timeout.mock.results[0]!.value)
      for (const call of gateway.getResource.mock.calls) expect(call[3]).toBe(signal)
      expect(gateway.getResource).toHaveBeenCalledTimes(slowRead === 'getResource' ? 1 : 0)
      expect(await userIdOf(email)).toBeUndefined()
    }
  )

  it('skips an open channel whose Host does not exist, with a warning', async () => {
    const missing = `${agent}-missing`
    const gateway = fakeChannelGateway({
      channels: [openChannel(missing), openChannel(agent)],
      hosts: { [agent]: {} },
    })
    const warn = vi.spyOn(rootLogger, 'warn')

    const userId = await adminCreation.run(gateway, email)

    expect(await agentsOf(userId)).toEqual([agent])
    expect(gateway.getResource.mock.calls.map(call => call[1])).toEqual([agent, missing])
    expect(warn.mock.calls.map(call => call[0])).toEqual([
      expect.objectContaining({
        event: 'new_user_channel_grant_skipped',
        agentName: missing,
      }),
    ])
  })

  it('reads no Host when no channel is open', async () => {
    const gateway = fakeChannelGateway({
      channels: [{ hostRef: agent, mode: 'members' }, { hostRef: agent }],
      hosts: { [agent]: {} },
    })

    const userId = await adminCreation.run(gateway, email)

    expect(await userIdOf(email)).toBe(userId)
    expect(await agentsOf(userId)).toEqual([])
    expect(gateway.listResource).toHaveBeenCalledTimes(1)
    expect(gateway.getResource).not.toHaveBeenCalled()
  })

  it('grants nobody but the new user when a channel was opened outside the admin routes', async () => {
    const earlier = await adminCreation.run(
      fakeChannelGateway({ channels: [] }),
      `earlier-${email}`
    )

    const userId = await adminCreation.run(oneOpenChannel(), email)

    expect(await agentsOf(userId)).toEqual([agent])
    expect(await agentsOf(earlier)).toEqual([])
  })

  it('known gap: a user created while the channel is being opened does not get the agent', async () => {
    const earlier = await adminCreation.run(
      fakeChannelGateway({ channels: [] }),
      `earlier-${email}`
    )
    const gateway = fakeChannelGateway({ channels: [{ hostRef: agent, mode: 'members' }] })
    const listStored = gateway.listResource.getMockImplementation()!
    gateway.listResource.mockImplementation(async (...args) => {
      // No row of the new user exists yet. The opening of the channel grants
      // every user it can see, and commits.
      await withTransaction(db =>
        grantAgentAdditively({
          db,
          agentName: agent,
          contextRef: null,
          subjects: { kind: 'every_active_user' },
          operatorSub,
          detailRef: null,
        })
      )
      // The list was answered before the channel was stored as open.
      return listStored(...args)
    })

    const userId = await adminCreation.run(gateway, email)

    expect(gateway.listResource).toHaveBeenCalledTimes(1)
    expect(await agentsOf(earlier)).toEqual([agent])
    expect(await userIdOf(email)).toBe(userId)
    expect(await agentsOf(userId)).toEqual([])
  })

  it('OIDC sign-in is refused, and creates nothing, when its invitation is withdrawn during the reads', async () => {
    const invitation = await invite(email)
    const gateway = oneOpenChannel()
    const readHost = gateway.getResource.getMockImplementation()!
    gateway.getResource.mockImplementation(async (...args) => {
      await holder.pool.query(`UPDATE invitations SET status = 'revoked' WHERE id = $1`, [
        invitation.id,
      ])
      return readHost(...args)
    })

    const result = await signInWithOidc(
      gateway,
      invitationOnlyProvider,
      email,
      String(invitation.id)
    )

    expect(result).toEqual({ status: 'refused', reason: 'no_account' })
    expect(gateway.getResource).toHaveBeenCalledTimes(1)
    expect(await userIdOf(email)).toBeUndefined()
    const rows = await holder.pool.query(`SELECT 1 FROM user_agents WHERE agent_name = $1`, [agent])
    expect(rows.rowCount).toBe(0)

    // The same sign-in with an invitation that stays valid creates the account.
    const valid = await invite(email)
    const accepted = await signInWithOidc(
      oneOpenChannel(),
      invitationOnlyProvider,
      email,
      String(valid.id)
    )
    expect(accepted.status).toBe('desktop_code_issued')
    expect(await agentsOf((await userIdOf(email))!)).toEqual([agent])
  })

  it('OIDC sign-in rolls the new user back when its invitation is withdrawn after the insert', async () => {
    const invitation = await invite(email)
    const gateway = oneOpenChannel()
    const inserted: number[] = []
    // The invitation is withdrawn between the insert of the user and the lock on the invitation.
    const transaction: MemberTransaction = work =>
      withTransaction(db =>
        work({
          ...db,
          query: async (...args: Parameters<typeof db.query>) => {
            const result = await db.query(...args)
            if (/INSERT INTO users/.test(String(args[0]))) {
              inserted.push(result.rowCount ?? 0)
              await holder.pool.query(`UPDATE invitations SET status = 'revoked' WHERE id = $1`, [
                invitation.id,
              ])
            }
            return result
          },
        } as typeof db)
      )

    const result = await signInWithOidc(
      gateway,
      invitationOnlyProvider,
      email,
      String(invitation.id),
      { transaction }
    )

    expect(result).toEqual({ status: 'refused', reason: 'no_account' })
    expect(inserted).toEqual([1])
    expect(await userIdOf(email)).toBeUndefined()
    expect(gateway.listResource).not.toHaveBeenCalled()
  })

  it('OIDC sign-in gives an account a plain sign-in created the agents it gives one created from the link', async () => {
    const linkEmail = `link-${email}`
    const linkInvitation = await invite(linkEmail)
    const fromLink = await signInWithOidc(
      oneOpenChannel(),
      invitationOnlyProvider,
      linkEmail,
      String(linkInvitation.id)
    )
    await invite(email)
    const plain = await signInWithOidc(oneOpenChannel(), invitationOnlyProvider, email)

    if (fromLink.status === 'refused' || plain.status === 'refused') {
      throw new Error('a sign-in was refused')
    }
    expect(fromLink.created).toStrictEqual({ account: true, link: true, byInvitation: true })
    expect(plain.created).toStrictEqual({
      account: true,
      link: true,
      byInvitation: true,
      plainSignIn: true,
    })
    expect(await agentsOf(fromLink.userId)).toEqual([agent])
    expect(await agentsOf(plain.userId)).toEqual(await agentsOf(fromLink.userId))
    // The grant events too: each is the new user's own, on the same targets.
    const grants = async (userId: string) =>
      (await grantEvents(userId)).map(event => ({
        target: event.target_ref,
        detail: event.detail_ref,
        byTheNewUser: event.operator_sub === userId,
      }))
    expect(await grants(fromLink.userId)).not.toEqual([])
    expect(await grants(plain.userId)).toEqual(await grants(fromLink.userId))
  })

  it('commits nothing of a hand-over when the channels cannot be listed, and the repeated request completes', async () => {
    const handOver = await handOverTo(email)
    const before = await handOver.state()
    const failing = oneOpenChannel()
    failing.listResource.mockRejectedValue(new Error('channel list unavailable'))

    const refused = await completeHandOver(failing, email)

    expect(refused.status).toBe(500)
    expect(refused.body).toEqual({ message: 'channel list unavailable' })
    expect(failing.listResource).toHaveBeenCalledTimes(1)
    expect(before).toEqual({
      inviterAdmin: 'active',
      inviterUser: 'active',
      adminInvitation: 'pending',
      desktopInvitation: 'pending',
    })
    expect(await handOver.state()).toEqual(before)
    expect(await userIdOf(email)).toBeUndefined()

    const answering = oneOpenChannel()
    const completed = await completeHandOver(answering, email)

    expect(completed.status).toBe(200)
    expect(completed.body).toMatchObject({ completed: true, desktopAccessCompleted: true })
    expect(await handOver.state()).toEqual({
      inviterAdmin: 'disabled',
      inviterUser: 'retired',
      adminInvitation: 'accepted',
      desktopInvitation: 'accepted',
    })
    expect(answering.listResource).toHaveBeenCalledTimes(1)
    expect(await agentsOf((await userIdOf(email))!)).toEqual([agent])
  })

  it('reads no channel for a hand-over whose token is refused', async () => {
    const handOver = await handOverTo(email)
    registration.validateControlAdminInvitationToken.mockRejectedValue(new Error('token refused'))
    const gateway = oneOpenChannel()

    const response = await completeHandOver(gateway, email)

    expect(response.status).toBe(500)
    expect(response.body).toEqual({ message: 'token refused' })
    expect(registration.validateControlAdminInvitationToken).toHaveBeenCalledTimes(1)
    expect(await handOver.state()).toMatchObject({ desktopInvitation: 'pending' })
    expect(gateway.listResource).not.toHaveBeenCalled()
  })

  it('completes a hand-over whose Desktop invitation another request accepts during the reads', async () => {
    const handOver = await handOverTo(email)
    const { token } = (
      await holder.pool.query<{ token: string }>(`SELECT token FROM invitations WHERE id = $1`, [
        handOver.desktopInvitationId,
      ])
    ).rows[0]!
    const gateway = duringTheReads(oneOpenChannel(), async () => {
      const accepted = await acceptByLink(fakeChannelGateway({ channels: [] }), email, token)
      expect(accepted.status).toBe(200)
    })

    const response = await completeHandOver(gateway, email)

    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({
      completed: true,
      desktopAccessCompleted: false,
      desktopAccessReason: 'desktop_invitation_already_accepted',
    })
    expect(gateway.listResource).toHaveBeenCalledTimes(1)
    expect(await agentsOf((await userIdOf(email))!)).toEqual([])
  })

  const handOver: Site = {
    name: 'administrator hand-over',
    run: async (gateway, address) => {
      await handOverTo(address)
      const response = await completeHandOver(gateway, address)
      if (response.status !== 200) throw new Error(response.body.message ?? response.body.error)
      return (await userIdOf(address))!
    },
    operator: userId => userId,
  }

  it.each([...SITES, handOver])(
    '$name holds no transaction and no password work slot during the reads',
    async site => {
      const gateway = oneOpenChannel()
      const during: Array<{ read: string; transactions: unknown[]; passwordWork: number }> = []
      const observe = async (read: string) => {
        const open = await adminPool.query(
          `SELECT state, query FROM pg_stat_activity
            WHERE datname = $1 AND xact_start IS NOT NULL`,
          [database]
        )
        during.push({ read, transactions: open.rows, passwordWork: passwordWork.held })
      }
      const listStored = gateway.listResource.getMockImplementation()!
      const readHost = gateway.getResource.getMockImplementation()!
      gateway.listResource.mockImplementation(async (...args) => {
        await observe('channels')
        return listStored(...args)
      })
      gateway.getResource.mockImplementation(async (...args) => {
        await observe('host')
        return readHost(...args)
      })
      const slotsBefore = passwordWork.taken

      const userId = await site.run(gateway, email)

      expect(during).toEqual([
        { read: 'channels', transactions: [], passwordWork: 0 },
        { read: 'host', transactions: [], passwordWork: 0 },
      ])
      expect(await agentsOf(userId)).toEqual([agent])
      expect(passwordWork.taken - slotsBefore).toBe(site === handOver ? 1 : 0)
    }
  )

  it('an accepted invitation gives the new user one session, after one read of the channels', async () => {
    const gateway = oneOpenChannel()

    const userId = await acceptNewInvitation(gateway, email)

    expect(gateway.listResource).toHaveBeenCalledTimes(1)
    expect(await agentsOf(userId)).toEqual([agent])
    const sessions = await holder.pool.query(
      `SELECT 1 FROM external_user_sessions WHERE user_id = $1`,
      [userId]
    )
    expect(sessions.rowCount).toBe(1)
  })

  it('refuses without a read what it refused before the user is inserted', async () => {
    const gateway = oneOpenChannel()
    gateway.listResource.mockRejectedValue(new Error('channel list unavailable'))
    const existing = await userIdOfNew(`existing-${email}`)
    const withoutEmail = await holder.pool.query<{ id: string }>(
      `INSERT INTO control_admin_users (username, password_hash, role, status, session_version)
       VALUES ($1, 'fake-password-hash', 'admin', 'active', 1) RETURNING id`,
      [`no-email-${agent}`]
    )
    const provision = (adminId: string) =>
      provisionMemberFromAdmin({
        gateway,
        adminId,
        operatorSub,
        teamAssignments: [],
        seedPassword: false,
      })
    const expired = await invite(email)
    await holder.pool.query(
      `UPDATE invitations SET expires_at = NOW() - INTERVAL '1 hour' WHERE id = $1`,
      [expired.id]
    )
    const withdrawn = await invite(`withdrawn-${email}`)
    await holder.pool.query(`UPDATE invitations SET status = 'revoked' WHERE id = $1`, [
      withdrawn.id,
    ])

    await expect(adminCreation.run(gateway, `existing-${email}`)).rejects.toMatchObject({
      code: '23505',
    })
    expect(await provision(randomUUID())).toEqual({ error: 'admin_not_found' })
    expect(await provision(withoutEmail.rows[0]!.id)).toEqual({ error: 'admin_email_required' })
    expect((await acceptByLink(gateway, email, String(expired.token))).status).toBe(410)
    const refused = await acceptByLink(gateway, `withdrawn-${email}`, String(withdrawn.token))
    expect(refused.status).toBe(400)
    expect(refused.body).toEqual({ error: 'not_pending' })

    expect(gateway.listResource).not.toHaveBeenCalled()
    expect(await userIdOf(`existing-${email}`)).toBe(existing)
    expect(await userIdOf(email)).toBeUndefined()
    expect(await userIdOf(`withdrawn-${email}`)).toBeUndefined()

    // The same gateway fails a request that does insert a user.
    await expect(adminCreation.run(gateway, email)).rejects.toThrow('channel list unavailable')
  })

  /** Runs `event` once, while the channels are being listed: between the two runs of the request. */
  function duringTheReads(gateway: Gateway, event: () => Promise<unknown>): Gateway {
    const listStored = gateway.listResource.getMockImplementation()!
    gateway.listResource.mockImplementationOnce(async (...args) => {
      await event()
      return listStored(...args)
    })
    return gateway
  }

  async function userIdOfNew(address: string): Promise<string> {
    const inserted = await holder.pool.query<{ id: string }>(
      `INSERT INTO users (email, name) VALUES ($1, 'Other Request') RETURNING id`,
      [address]
    )
    return inserted.rows[0]!.id
  }

  describe('another request creates the user during the reads', () => {
    it.each([...SITES.filter(site => site !== adminCreation), handOver])(
      '$name finds that user and grants nothing',
      async site => {
        let other: string | undefined
        const gateway = duringTheReads(oneOpenChannel(), async () => {
          other = await userIdOfNew(email)
        })

        const userId = await site.run(gateway, email)

        expect(userId).toBe(other)
        expect(gateway.listResource).toHaveBeenCalledTimes(1)
        expect(await agentsOf(userId)).toEqual([])
      }
    )

    it('admin user creation answers the duplicate address', async () => {
      let other: string | undefined
      const gateway = duringTheReads(oneOpenChannel(), async () => {
        other = await userIdOfNew(email)
      })

      await expect(adminCreation.run(gateway, email)).rejects.toMatchObject({ code: '23505' })

      expect(gateway.listResource).toHaveBeenCalledTimes(1)
      expect(await userIdOf(email)).toBe(other)
      expect(await agentsOf(other!)).toEqual([])
    })
  })

  it('refuses an acceptance whose invitation is withdrawn during the reads', async () => {
    const invitation = await invite(email)
    const gateway = duringTheReads(oneOpenChannel(), () =>
      holder.pool.query(`UPDATE invitations SET status = 'revoked' WHERE id = $1`, [invitation.id])
    )

    const response = await acceptByLink(gateway, email, String(invitation.token))

    expect(response.status).toBe(400)
    expect(response.body).toEqual({ error: 'not_pending' })
    expect(gateway.listResource).toHaveBeenCalledTimes(1)
    expect(await userIdOf(email)).toBeUndefined()
  })

  it('answers a replay, with no session, when another request accepts the invitation during the reads', async () => {
    const invitation = await invite(email)
    const token = String(invitation.token)
    const gateway = duringTheReads(oneOpenChannel(), async () => {
      const first = await acceptByLink(fakeChannelGateway({ channels: [] }), email, token)
      expect(first.body.token).toEqual(expect.any(String))
    })

    const response = await acceptByLink(gateway, email, token)

    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ accepted: true, replay: true })
    expect(response.body).not.toHaveProperty('token')
    expect(gateway.listResource).toHaveBeenCalledTimes(1)
    expect(await agentsOf((await userIdOf(email))!)).toEqual([])
  })

  it('an accepted invitation whose user was deleted creates the user again, without agents', async () => {
    const invitation = await invite(email)
    const token = String(invitation.token)
    const first = await acceptByLink(oneOpenChannel(), email, token)
    expect(first.status).toBe(200)
    await holder.pool.query(`DELETE FROM users WHERE id = $1`, [first.body.userId])
    const gateway = oneOpenChannel()

    const response = await acceptByLink(gateway, email, token)

    expect(response.body).toMatchObject({ accepted: true, replay: true })
    const userId = (await userIdOf(email))!
    expect(userId).not.toBe(first.body.userId)
    expect(gateway.listResource).not.toHaveBeenCalled()
    expect(await agentsOf(userId)).toEqual([])
  })

  describe('OIDC sign-in where the configuration creates the accounts of guests', () => {
    it('gives a guest without an invitation no agent, and reads no channel', async () => {
      const gateway = oneOpenChannel()
      gateway.listResource.mockRejectedValue(new Error('channel list unavailable'))

      const result = await signInWithOidc(gateway, guestProvider, email, undefined, {
        claims: GUEST_CLAIMS,
      })

      expect(result).toMatchObject({
        status: 'desktop_code_issued',
        created: { account: true, link: true },
        invitationsApplied: 0,
      })
      expect(await agentsOf((await userIdOf(email))!)).toEqual([])
      expect(gateway.listResource).not.toHaveBeenCalled()

      // An organization account of the same provider needs the read, and gets the agent.
      const member = `member-${email}`
      const memberOptions = { claims: ORGANIZATION_CLAIMS }
      await expect(
        signInWithOidc(gateway, guestProvider, member, undefined, memberOptions)
      ).rejects.toThrow('channel list unavailable')
      await signInWithOidc(oneOpenChannel(), guestProvider, member, undefined, memberOptions)
      expect(await agentsOf((await userIdOf(member))!)).toEqual([agent])
    })

    it.each(['from the link of the invitation', 'with only the address of the invitation'])(
      'gives a guest the agents when the sign-in applies an invitation, started %s',
      async start => {
        const invitation = await invite(email)
        const gateway = oneOpenChannel()

        const result = await signInWithOidc(
          gateway,
          guestProvider,
          email,
          start === 'from the link of the invitation' ? String(invitation.id) : undefined,
          { claims: GUEST_CLAIMS }
        )

        expect(result).toMatchObject({
          status: 'desktop_code_issued',
          created: { account: true, link: true },
          invitationsApplied: 1,
        })
        expect(await agentsOf((await userIdOf(email))!)).toEqual([agent])
        expect(gateway.listResource).toHaveBeenCalledTimes(1)
      }
    )

    it('gives a guest no agent when the invitation of the address has expired', async () => {
      const invitation = await invite(email)
      await holder.pool.query(
        `UPDATE invitations SET expires_at = NOW() - INTERVAL '1 hour' WHERE id = $1`,
        [invitation.id]
      )
      const gateway = oneOpenChannel()

      const result = await signInWithOidc(gateway, guestProvider, email, undefined, {
        claims: GUEST_CLAIMS,
      })

      expect(result).toMatchObject({ created: { account: true }, invitationsApplied: 0 })
      expect(await agentsOf((await userIdOf(email))!)).toEqual([])
      expect(gateway.listResource).not.toHaveBeenCalled()
    })
  })

  it('OIDC sign-in runs again after a unique-key conflict, with the agents it already read', async () => {
    const gateway = oneOpenChannel()
    let runs = 0
    // The first run of each pair, without and with the agents, loses to a parallel sign-in.
    const transaction: MemberTransaction = work => {
      runs += 1
      if (runs === 1 || runs === 3) {
        return Promise.reject(Object.assign(new Error('duplicate key'), { code: '23505' }))
      }
      return withTransaction(work)
    }

    const result = await signInWithOidc(gateway, creatingProvider, email, undefined, {
      transaction,
    })

    expect(result).toMatchObject({ status: 'desktop_code_issued', created: { account: true } })
    expect(runs).toBe(4)
    expect(gateway.listResource).toHaveBeenCalledTimes(1)
    expect(await agentsOf((await userIdOf(email))!)).toEqual([agent])
  })
})
