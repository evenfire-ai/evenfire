import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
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
})
