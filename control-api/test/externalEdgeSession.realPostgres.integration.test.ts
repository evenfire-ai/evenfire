import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import bcrypt from 'bcryptjs'
import { randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import type { PinnedFetchOptions } from '../src/http/pinnedFetch.js'
import { s256Challenge } from '../src/services/auth/oidcDesktopSignInCode.js'
import { type ExternalEdge, startExternalEdge } from './helpers/externalEdge.js'
import {
  OIDC_MEMBER_SIGN_IN_FAKE_PUBLIC_IP,
  createOidcMemberSignInFakeProvider,
  oidcMemberSignInFakeTransport,
} from './helpers/oidcMemberSignInFakeProvider.js'
import {
  type SessionUser,
  type UserSessionV2World,
  createUserSessionV2World,
  userSessionV2Database,
  v2Issuance,
} from './helpers/userSessionV2World.js'
import './realPostgres.requirement.ts'

// What a client of the edge receives when it signs in, through both real services on real Postgres.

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

vi.mock('../src/services/access/userAccessRuntimePolicy.js', async importOriginal => {
  const { v2IssuancePolicyModule } = await import('./helpers/userSessionV2World.js')
  return v2IssuancePolicyModule(importOriginal as never)
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip
const PASSWORD = 'synthetic-edge-session-password'
const ASK_V2 = { 'x-evenfire-session-contract': 'v2' }

describeRealPostgres('signing in through the edge', () => {
  let w: UserSessionV2World
  let edge: ExternalEdge
  let adminPool: Pool | undefined
  const database = userSessionV2Database()
  const provider = createOidcMemberSignInFakeProvider()

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    w = await createUserSessionV2World(adminUrl!, database)
    edge = await startExternalEdge(w.base, w.serviceToken)
  }, 120_000)
  afterAll(async () => {
    try {
      await edge?.close()
      await w?.close()
      await adminPool?.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
    } finally {
      await adminPool?.end()
    }
  })
  beforeEach(() => {
    network.lookup.mockResolvedValue([{ address: OIDC_MEMBER_SIGN_IN_FAKE_PUBLIC_IP, family: 4 }])
    network.transport.mockImplementation(input => oidcMemberSignInFakeTransport(input))
    for (const name of Object.keys(process.env)) {
      if (name.startsWith('CONTROL_API_OIDC_')) vi.stubEnv(name, undefined)
    }
    for (const [name, value] of Object.entries(provider.env)) vi.stubEnv(name, value)
  })
  afterEach(() => {
    v2Issuance.on = true
    vi.unstubAllEnvs()
  })

  const contractOf = (token: string) =>
    (w.claimsOf(token) as { ver?: number }).ver === 2 ? 'v2' : 'v1'

  /** Signs a member in with the provider; `complete` carries the headers of the caller. */
  async function oidcSignIn(
    user: SessionUser,
    headers: Record<string, string>,
    desktopSignIn?: { codeChallenge: string }
  ) {
    const browserBinding = randomBytes(32).toString('base64url')
    const begun = await edge.send('POST', '/oidc/profile-flow/attempts', {
      body: { browserBinding, ...(desktopSignIn ? { desktopSignIn } : {}) },
    })
    expect(begun.status).toBe(200)
    const callback = provider.authorize(begun.body.authorizationUrl, {
      sub: `subject-${user.userId}`,
      email: user.email,
      email_verified: true,
    })
    return edge.send('POST', '/oidc/profile-flow/complete', {
      headers,
      body: { ...callback, browserBinding },
    })
  }

  describe("Profile UI's sign-in with an external provider", () => {
    it.each([
      ['asks for V2', ASK_V2, 'v2'],
      ['asks for nothing', {}, 'v1'],
      ['asks for an unknown contract', { 'x-evenfire-session-contract': 'V2' }, 'v1'],
    ] as const)('when the caller %s', async (_label, headers, contract) => {
      const user = await w.newUser()

      const done = await oidcSignIn(user, headers)

      expect(done.status).toBe(200)
      expect(done.body).toEqual({
        outcome: 'member_signed_in',
        memberAuthenticationActivated: true,
      })
      expect(contractOf(done.sessionCookie)).toBe(contract)
      const me = await edge.send('GET', '/me', { token: done.sessionCookie })
      expect([me.status, me.body.id]).toEqual([200, user.userId])
    })

    it('ends the attempt when V2 is asked for and turned off, and still issues V1', async () => {
      const user = await w.newUser()
      v2Issuance.on = false

      const refused = await oidcSignIn(user, ASK_V2)

      expect(refused.status).toBe(503)
      expect(refused.body).toEqual({ error: 'oidc_storage_unavailable', retrySameAttempt: false })
      expect(refused.sessionCookie).toBe('')
      expect(contractOf((await oidcSignIn(user, {})).sessionCookie)).toBe('v1')
    })
  })

  /** Signs a member in for the Desktop: a one-use code from the browser, then its redeem. */
  async function desktopSignIn(
    user: SessionUser,
    headers: { complete: Record<string, string>; redeem: Record<string, string> }
  ) {
    const codeVerifier = randomBytes(32).toString('base64url')
    const minted = await oidcSignIn(user, headers.complete, {
      codeChallenge: s256Challenge(codeVerifier),
    })
    expect([minted.status, minted.body.outcome]).toEqual([200, 'desktop_code_issued'])
    expect(minted.sessionCookie).toBe('')
    return edge.send('POST', '/oidc/desktop-sign-in/redeem', {
      headers: headers.redeem,
      body: { code: minted.body.code, codeVerifier },
    })
  }

  it('lets the redeem alone choose the contract of a Desktop sign-in', async () => {
    const user = await w.newUser()

    const v1 = await desktopSignIn(user, { complete: ASK_V2, redeem: {} })
    const v2 = await desktopSignIn(user, { complete: {}, redeem: ASK_V2 })

    expect([contractOf(v1.body.token), contractOf(v2.body.token)]).toEqual(['v1', 'v2'])
  })

  it('mints a Desktop code for a caller that asks for V2 while it is turned off', async () => {
    const user = await w.newUser()
    v2Issuance.on = false

    const redeemed = await desktopSignIn(user, { complete: ASK_V2, redeem: {} })

    expect(contractOf(redeemed.body.token)).toBe('v1')
  })

  /** A member who administers one team. */
  async function newTeamAdmin() {
    const user = await w.newUser()
    const { rows } = await w.side.query<{ id: string; name: string }>(
      `INSERT INTO teams(name) VALUES ($1) RETURNING id::text AS id, name`,
      [`team of ${user.userId}`]
    )
    const team = rows[0]!
    await w.side.query(
      `INSERT INTO team_members(team_id, user_id, role, status) VALUES ($1, $2, 'admin', 'active')`,
      [team.id, user.userId]
    )
    return { user, team }
  }

  async function passwordLogin(
    user: SessionUser,
    headers: Record<string, string> = {},
    password = PASSWORD
  ) {
    // One verification at a time is paced for the whole service; the pace is not under test.
    await w.side.query(
      `UPDATE password_verification_pace SET next_permit = clock_timestamp() - interval '1 second'`
    )
    return edge.send('POST', '/auth/password-login', {
      headers,
      body: { email: user.email, password },
    })
  }

  const setPassword = async (user: SessionUser) =>
    w.side.query(`UPDATE users SET password_hash = $2 WHERE id = $1`, [
      user.userId,
      await bcrypt.hash(PASSWORD, 12),
    ])

  const teamOf = ({ teamId, teamName, role }: Record<string, unknown>) => ({
    teamId,
    teamName,
    role,
  })

  describe('the profile a sign-in answers with', () => {
    const signIns = {
      password: async (user: SessionUser, headers: Record<string, string>) => {
        await setPassword(user)
        return passwordLogin(user, headers)
      },
      redeem: (user: SessionUser, headers: Record<string, string>) =>
        desktopSignIn(user, { complete: {}, redeem: headers }),
    }

    it.each(['password', 'redeem'] as const)('names no team with V2: %s', async path => {
      const { user } = await newTeamAdmin()

      const done = await signIns[path](user, ASK_V2)

      expect(done.status).toBe(200)
      expect(contractOf(done.body.token)).toBe('v2')
      expect(done.body.me).toMatchObject({ id: user.userId, email: user.email })
      const me = await edge.send('GET', '/me', { token: done.body.token })
      expect(me.status).toBe(200)
      expect(teamOf(done.body.me)).toEqual(teamOf(me.body))
      expect(teamOf(done.body.me)).toEqual({ teamId: null, teamName: null, role: null })
    })

    it.each(['password', 'redeem'] as const)("names the session's team with V1: %s", async path => {
      const { user, team } = await newTeamAdmin()

      const done = await signIns[path](user, {})

      expect(contractOf(done.body.token)).toBe('v1')
      const me = await edge.send('GET', '/me', { token: done.body.token })
      expect(teamOf(done.body.me)).toEqual(teamOf(me.body))
      expect(teamOf(done.body.me)).toEqual({ teamId: team.id, teamName: team.name, role: 'admin' })
    })
  })
})
