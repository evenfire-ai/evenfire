import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import bcrypt from 'bcryptjs'
import { randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import type { PinnedFetchOptions } from '../src/http/pinnedFetch.js'
import { s256Challenge } from '../src/services/auth/oidcDesktopSignInCode.js'
import {
  OIDC_MEMBER_SIGN_IN_FAKE_PUBLIC_IP,
  createOidcMemberSignInFakeProvider,
  oidcMemberSignInFakeTransport,
} from './helpers/oidcMemberSignInFakeProvider.js'
import { type ProfileSessionPair, createProfileSessionPair } from './helpers/profileSessionPair.js'
import { type SessionUser, userSessionV2Database } from './helpers/userSessionV2World.js'
import { v2Issuance } from './helpers/v2IssuanceSwitch.js'
import './realPostgres.requirement.ts'

// Which session each way into Profile UI leaves in the browser. Profile UI's own client and its
// own OIDC routes send the requests, and the edge and control-api answer them on real Postgres.
// Nothing here writes the header that asks for a contract.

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
  const { switchableRuntimePolicy } = await import('./helpers/v2IssuanceSwitch.js')
  return switchableRuntimePolicy(importOriginal)
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

const PASSWORD = 'fixture-password-of-this-suite'
/** Where Profile UI's rewrite takes the browser to the edge. */
const REWRITE = '/external-rest-api/'

describeRealPostgres('the session Profile UI asks for', () => {
  let pair: ProfileSessionPair
  let adminPool: Pool | undefined
  const database = userSessionV2Database()
  let api: typeof import('../../profile-ui/lib/api')
  let start: typeof import('../../profile-ui/app/api/oidc/start/route')
  let desktopStart: typeof import('../../profile-ui/app/api/oidc/desktop-start/route')
  let callback: typeof import('../../profile-ui/app/api/oidc/callback/route')
  /** The session cookie of the browser. */
  let session: string | null
  const provider = createOidcMemberSignInFakeProvider()
  const profileOrigin = new URL(provider.env.CONTROL_API_OIDC_REDIRECT_URI!).origin

  function keepSessionOf(answer: Response) {
    const written = answer.headers.getSetCookie().find(line => line.startsWith('profile_session='))
    if (written) session = decodeURIComponent(written.split(';')[0]!.split('=')[1]!) || null
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pair = await createProfileSessionPair(adminUrl!, database)
    vi.stubEnv('EXTERNAL_REST_API_INTERNAL_URL', pair.edge.url)
    api = await import('../../profile-ui/lib/api')
    start = await import('../../profile-ui/app/api/oidc/start/route')
    desktopStart = await import('../../profile-ui/app/api/oidc/desktop-start/route')
    callback = await import('../../profile-ui/app/api/oidc/callback/route')

    const real = globalThis.fetch
    // A relative address is a request of the page: it goes through the rewrite with its cookie.
    vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
      const url = String(input)
      if (!url.startsWith(REWRITE)) return real(input, init)
      const headers = new Headers(init.headers)
      headers.set('origin', pair.edge.browserOrigin)
      if (session !== null) headers.set('cookie', `profile_session=${session}`)
      const answer = await real(`${pair.edge.url}/${url.slice(REWRITE.length)}`, {
        ...init,
        headers,
      })
      keepSessionOf(answer)
      return answer
    })
  }, 120_000)
  afterAll(async () => {
    try {
      vi.unstubAllGlobals()
      try {
        await pair?.close()
      } finally {
        await adminPool?.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
      }
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    session = null
    api.resetSession()
    network.lookup.mockResolvedValue([{ address: OIDC_MEMBER_SIGN_IN_FAKE_PUBLIC_IP, family: 4 }])
    network.transport.mockImplementation(input => oidcMemberSignInFakeTransport(input))
    for (const name of Object.keys(process.env)) {
      if (name.startsWith('CONTROL_API_OIDC_')) vi.stubEnv(name, undefined)
    }
    for (const [name, value] of Object.entries(provider.env)) vi.stubEnv(name, value)
    await pair.openPasswordPace()
  })
  afterEach(() => {
    v2Issuance.on = true
    vi.unstubAllEnvs()
  })

  const contractOf = (token: string | null) =>
    token && ((pair.w.claimsOf(token) as { ver?: number }).ver === 2 ? 'v2' : 'v1')

  async function memberWithPassword() {
    const user = await pair.w.newUser()
    await pair.w.side.query('UPDATE users SET password_hash = $2 WHERE id = $1', [
      user.userId,
      await bcrypt.hash(PASSWORD, 12),
    ])
    return user
  }

  /** Somebody with an invitation nobody has accepted, and without a password. */
  async function invited() {
    const user = await pair.w.newUser()
    const { id, link } = await pair.invite(user.email, 'member_invitation')
    const stored = async () => {
      const { rows } = await pair.w.side.query(
        `SELECT i.status, u.password_hash IS NOT NULL AS "hasPassword"
           FROM invitations i, users u WHERE i.id = $1 AND u.id = $2`,
        [id, user.userId]
      )
      return rows[0]
    }
    return {
      user,
      stored,
      accept: () => api.acceptInvitation(link, user.email),
      setPassword: () =>
        api.setupAcceptedInvitationPasswordWithToken(link, user.email, id, PASSWORD),
    }
  }

  const failure = (work: Promise<unknown>) =>
    work.then(
      () => null,
      (error: Error & { status?: number; code?: string }) => ({
        status: error.status,
        code: error.code,
        message: error.message,
      })
    )

  /** The browser's round trip to the provider, from the answer of a start route to the callback. */
  async function returnFromProvider(user: SessionUser, started: Response) {
    expect(started.status).toBe(303)
    const { state, code, issuer } = provider.authorize(started.headers.get('location')!, {
      sub: `subject-${user.userId}`,
      email: user.email,
      email_verified: true,
    })
    const cookie = started.headers
      .getSetCookie()
      .map(line => line.split(';')[0])
      .join('; ')
    const back = new URL(provider.env.CONTROL_API_OIDC_REDIRECT_URI!)
    back.search = new URLSearchParams({ state, code, iss: issuer }).toString()
    const answer = await callback.GET(new Request(back, { headers: { cookie } }))
    keepSessionOf(answer)
    return answer
  }

  const oidcSignIn = async (user: SessionUser) =>
    returnFromProvider(
      user,
      await start.POST(
        new Request(`${profileOrigin}/api/oidc/start`, {
          method: 'POST',
          headers: { origin: profileOrigin },
        })
      )
    )

  describe('is a V2 session', () => {
    it('after signing in with a password', async () => {
      const user = await memberWithPassword()

      const me = await api.loginWithPassword(user.email, PASSWORD)

      expect(me.id).toBe(user.userId)
      expect(contractOf(session)).toBe('v2')
    })

    it('after accepting an invitation', async () => {
      const guest = await invited()

      await guest.accept()

      expect(contractOf(session)).toBe('v2')
      expect(await guest.stored()).toEqual({ status: 'accepted', hasPassword: false })
    })

    it('while the password of an invitation is set from its link alone', async () => {
      const guest = await invited()

      await guest.setPassword()

      expect(await guest.stored()).toEqual({ status: 'accepted', hasPassword: true })
      // The session ends with the change and never reaches the browser. Only V2 leaves a row.
      expect(session).toBeNull()
      expect(await pair.w.rows(guest.user.userId)).toMatchObject([
        { revoked: true, revocation_reason: 'password_changed' },
      ])
    })

    it('after signing in with an external provider', async () => {
      const user = await pair.w.newUser()

      const answer = await oidcSignIn(user)

      expect([answer.status, answer.headers.get('location')]).toEqual([303, '/oidc/signed-in'])
      expect(contractOf(session)).toBe('v2')
      expect((await api.checkSession()).id).toBe(user.userId)
    })
  })

  describe('is not another one when the server does not issue V2', () => {
    beforeEach(() => {
      v2Issuance.on = false
    })

    it('a password sign-in asks to load the page again, and works once V2 is back', async () => {
      const user = await memberWithPassword()

      expect(await failure(api.loginWithPassword(user.email, PASSWORD))).toEqual({
        status: 426,
        code: 'upgrade_required',
        message: "This page can't sign you in because it's out of date. Reload it and try again.",
      })
      expect(session).toBeNull()

      v2Issuance.on = true
      await pair.openPasswordPace()
      await api.loginWithPassword(user.email, PASSWORD)
      expect(contractOf(session)).toBe('v2')
    })

    it('an invitation is refused without using it up', async () => {
      const guest = await invited()

      expect(await failure(guest.accept())).toEqual({
        status: 400,
        code: 'Invitation is not pending',
        message: '400 Bad Request - Invitation is not pending',
      })
      expect(session).toBeNull()
      expect(await guest.stored()).toEqual({ status: 'pending', hasPassword: false })

      v2Issuance.on = true
      await guest.accept()
      expect(contractOf(session)).toBe('v2')
    })

    it('the password of an invitation is refused without using it up', async () => {
      const guest = await invited()

      // This code takes the page to its last panel, with the ways to sign in and to recover.
      expect(await failure(guest.setPassword())).toMatchObject({
        status: 400,
        code: 'invitation_not_pending',
      })
      expect(await guest.stored()).toEqual({ status: 'pending', hasPassword: false })

      v2Issuance.on = true
      await guest.setPassword()
      expect(await guest.stored()).toEqual({ status: 'accepted', hasPassword: true })
    })

    it('a sign-in with a provider ends its attempt, and a new one works once V2 is back', async () => {
      const user = await pair.w.newUser()

      const refused = await oidcSignIn(user)

      expect(refused.status).toBe(503)
      expect(await refused.text()).toBe(
        'This sign-in attempt cannot be reused. Start a new sign-in attempt.'
      )
      expect(session).toBeNull()
      const cookies = refused.headers.getSetCookie()
      expect(cookies.map(line => /^__Host-ef_oidc_[^=]+=; .*Max-Age=0/.test(line))).toEqual([true])

      v2Issuance.on = true
      expect((await oidcSignIn(user)).status).toBe(303)
      expect(contractOf(session)).toBe('v2')
    })

    it('a Desktop sign-in still gets its code: Desktop asks for its own session', async () => {
      const user = await pair.w.newUser()
      const form = new URLSearchParams({
        desktopChallenge: s256Challenge(randomBytes(32).toString('base64url')),
        desktopState: randomBytes(32).toString('base64url'),
      }).toString()
      const started = await desktopStart.POST(
        new Request(`${profileOrigin}/api/oidc/desktop-start`, {
          method: 'POST',
          headers: {
            origin: profileOrigin,
            'content-type': 'application/x-www-form-urlencoded',
            'content-length': String(form.length),
          },
          body: form,
        })
      )

      const answer = await returnFromProvider(user, started)

      expect(answer.status).toBe(200)
      expect(await answer.text()).toContain('Return to Evenfire Desktop')
      expect(session).toBeNull()
    })
  })
})
