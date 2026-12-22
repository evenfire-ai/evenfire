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
import { createControlAdminInvitation } from '../src/services/adminAuthService.js'
import { signInOidcMember } from '../src/services/auth/oidcMemberSignIn.js'
import {
  acceptInvitationForEmail,
  createAdminUser,
  createSilentInvitationForTeams,
  googleLoginData,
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

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

type Gateway = ReturnType<typeof fakeChannelGateway>

const operatorSub = randomUUID()
const DESKTOP_CODE_CHALLENGE = 'c'.repeat(43)

let creatingProvider: OidcMemberSignInFakeProvider
let invitationOnlyProvider: OidcMemberSignInFakeProvider

async function signInWithOidc(
  gateway: Gateway,
  fake: OidcMemberSignInFakeProvider,
  email: string,
  invitationId?: string
) {
  const proof = await fake.signIn({ sub: `subject-${email}`, email, email_verified: true })
  return signInOidcMember({
    gateway,
    proof: invitationId
      ? { ...proof, signInContext: { kind: 'invitation', invitationId, invitedEmail: email } }
      : proof,
    provider: fake.provider,
    policy: fake.provider.memberSignIn!,
    completion: { kind: 'desktop_code', codeChallenge: DESKTOP_CODE_CHALLENGE },
  })
}

function invite(email: string) {
  return createSilentInvitationForTeams({ inviteeName: 'Invited Member', email })
}

async function acceptNewInvitation(gateway: Gateway, email: string): Promise<string> {
  const invitation = await invite(email)
  const accepted = await acceptInvitationForEmail(gateway, email, String(invitation.token))
  if ('error' in accepted) throw new Error(`acceptance refused: ${accepted.error}`)
  return accepted.data.userId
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
  {
    name: 'Google sign-in',
    run: async (gateway, email) => {
      const result = await googleLoginData({ gateway, email, name: 'New Member' })
      if ('error' in result) throw new Error(`login refused: ${result.error}`)
      return result.user.id
    },
    operator: userId => userId,
  },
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
    holder.pool = new Pool({ connectionString: url.toString() })
    await initDb({ connect: () => holder.pool.connect() })
    creatingProvider = createOidcMemberSignInFakeProvider({
      memberSignInEnv: {
        CONTROL_API_OIDC_REGISTRATION_ID: 'fake-creating-registration',
        CONTROL_API_OIDC_ACCOUNT_CREATION: 'any_issuer_account',
      },
    })
    invitationOnlyProvider = createOidcMemberSignInFakeProvider()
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

  beforeEach(() => {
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
        userId,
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
      // The user's row is inserted and not committed. The opening of the
      // channel grants every user it can see, and commits.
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

  it('rolls the grants back when OIDC sign-in finds its invitation withdrawn', async () => {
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

  it('keeps the administrator and leaves the member invitation pending when the reads fail', async () => {
    const inviter = await holder.pool.query<{ id: string }>(
      `INSERT INTO control_admin_users (username, email, password_hash, role, status, session_version)
       VALUES ($1, $1, 'fake-password-hash', 'admin', 'active', 1) RETURNING id`,
      [`inviter-${email}`]
    )
    const adminInvitation = await createControlAdminInvitation(email, inviter.rows[0]!.id)
    if ('error' in adminInvitation) throw new Error(adminInvitation.error)
    const memberInvitation = await createSilentInvitationForTeams({
      inviteeName: 'Invited Member',
      email,
      purpose: 'admin_desktop_access',
    })
    registration.validateControlAdminInvitationToken.mockResolvedValue({
      email,
      invitationUuid: adminInvitation.id,
    })
    const gateway = oneOpenChannel()
    gateway.listResource.mockRejectedValue(new Error('channel list unavailable'))
    const app = express()
    app.use(express.json())
    app.use(createAdminAuthRouter(gateway))
    app.use(
      (error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
        res.status(500).json({ message: error.message })
      }
    )

    const response = await request(app)
      .post('/admin/auth/control-admin-invitations/complete')
      .send({
        token: 'fake-control-admin-flow-token',
        email,
        username: `new-${agent}`,
        password: 'fake-admin-password',
        useSameMemberPassword: true,
      })

    expect(response.status).toBe(500)
    expect(response.body).toEqual({ message: 'channel list unavailable' })
    expect(gateway.listResource).toHaveBeenCalledTimes(1)
    const admin = await holder.pool.query(
      `SELECT status FROM control_admin_users WHERE lower(email) = lower($1)`,
      [email]
    )
    expect(admin.rows).toEqual([{ status: 'active' }])
    const pending = await holder.pool.query(`SELECT status FROM invitations WHERE id = $1`, [
      memberInvitation.id,
    ])
    expect(pending.rows).toEqual([{ status: 'pending' }])
    expect(await userIdOf(email)).toBeUndefined()
  })
})
