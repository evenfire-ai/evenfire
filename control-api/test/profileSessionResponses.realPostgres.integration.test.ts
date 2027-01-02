import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import bcrypt from 'bcryptjs'
import { Pool } from 'pg'
import contractDocument from '../../tests/contracts/profile-session-responses.json'
import {
  type ProfileSessionPair,
  UNREACHABLE,
  cookieLeftBy,
  createProfileSessionPair,
} from './helpers/profileSessionPair.js'
import { type SessionUser, userSessionV2Database } from './helpers/userSessionV2World.js'
import { v2Issuance } from './helpers/v2IssuanceSwitch.js'
import './realPostgres.requirement.ts'

// Profile UI's tests answer their requests with this contract. The edge's own test feeds the
// `controlApi` answers written in it to the edge; here control-api produces each of them for real,
// in the situation the entry is about, and the edge in front of it has to answer what it says.

vi.mock('../src/services/access/userAccessRuntimePolicy.js', async importOriginal => {
  const { switchableRuntimePolicy } = await import('./helpers/v2IssuanceSwitch.js')
  return switchableRuntimePolicy(importOriginal)
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

type Said = { status: number; body: unknown; headers?: Record<string, string> }
type Entry = {
  request: {
    method: string
    path: string
    body?: Record<string, unknown>
    headers?: Record<string, string>
  }
  link?: Said
  controlApi: Array<Said | 'unreachable'>
  status: number
  body: unknown
}
type Name = keyof typeof contractDocument
const contract = contractDocument as unknown as Record<Name, Entry>

const MEMBER = contractDocument.me.body
const INVITATION = contractDocument.invitedPasswordSaved.body
const CURRENT_PASSWORD = contractDocument.passwordChanged.request.body.currentPassword
const user: SessionUser = { userId: MEMBER.id, email: MEMBER.email }

/**
 * Every value but the ones that no two runs share, and the text that control-api adds to its 500
 * outside production.
 */
function comparable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(comparable)
  if (!value || typeof value !== 'object') return value
  const broken = (value as { error?: unknown }).error === 'Internal Server Error'
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !(broken && key === 'message'))
      .map(([key, entry]) => {
        const varies = ['acceptedAt', 'absoluteExpiresAt', 'token', 'correlationId'].includes(key)
        return [key, varies ? typeof entry : comparable(entry)]
      })
  )
}

/** The same answer when the limit ends in as many seconds as it does in this run. */
function endingLike<T>(answer: T, got: Said | 'unreachable' | undefined): T {
  const wait = (said: unknown) => (said as Said | undefined)?.headers?.['retry-after']
  const written = wait(contract.passwordRateLimited.controlApi[0])
  const actual = typeof got === 'object' ? wait(got) : undefined
  if (!actual) return answer
  return JSON.parse(JSON.stringify(answer).replaceAll(new RegExp(`\\b${written}\\b`, 'g'), actual))
}

describeRealPostgres('the answers Profile UI is tested with', () => {
  let pair: ProfileSessionPair
  let adminPool: Pool | undefined
  const database = userSessionV2Database()
  let hash: string
  /** What the edge got from control-api, in order. */
  let got: Array<Said | 'unreachable'>
  /** What stops working right before the edge calls that route of control-api. */
  let failure: { route: string; of: 'database' | 'control-api' | 'registration' } | null

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pair = await createProfileSessionPair(adminUrl!, database)
    hash = await bcrypt.hash(CURRENT_PASSWORD, 12)
    const real = globalThis.fetch
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      // In this process only the edge calls control-api, wherever it was told that it is.
      const base = [pair.w.base, UNREACHABLE].find(at => url.startsWith(at))
      if (!base) return real(input, init)
      const route = url.slice(base.length)
      const path = route.split('?')[0]!
      const fails = failure && path.endsWith(failure.route) ? failure.of : null
      if (fails === 'database') databaseDown()
      if (fails === 'registration') pair.registration.up = false
      try {
        const response = await real(fails === 'control-api' ? `${UNREACHABLE}${route}` : url, init)
        const retryAfter = response.status === 429 && response.headers.get('retry-after')
        got.push({
          status: response.status,
          body: await response.clone().json(),
          ...(retryAfter ? { headers: { 'retry-after': retryAfter } } : {}),
        })
        return response
      } catch (error) {
        got.push('unreachable')
        throw error
      }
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
    got = []
    failure = null
    const { side } = pair.w
    await side.query('DELETE FROM rate_limit_buckets')
    await side.query('DELETE FROM users WHERE id = $1', [user.userId])
    await side.query('DELETE FROM teams WHERE id = $1', [MEMBER.teamId])
    await side.query('DELETE FROM invitations WHERE id = $1', [INVITATION.id])
    await side.query('INSERT INTO users(id, email, name, password_hash) VALUES ($1, $2, $3, $4)', [
      user.userId,
      user.email,
      MEMBER.name,
      hash,
    ])
    await side.query('INSERT INTO teams(id, name) VALUES ($1, $2)', [
      MEMBER.teamId,
      MEMBER.teamName,
    ])
    await pair.openPasswordPace()
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await pair.w.side.query('ALTER TABLE IF EXISTS team_members_gone RENAME TO team_members')
    v2Issuance.on = true
    pair.registration.up = true
    pair.edge.callControlApiAt(pair.w.base)
  })

  const signedIn = () => pair.w.login(user)
  const signedOut = async () => null
  const expired = async () => pair.issuedBefore(await signedIn(), 3_700)
  const ended = async () => {
    const token = await signedIn()
    await pair.endSessions(user)
    return token
  }
  const somebodyElse = async () => pair.w.login(await pair.w.newUser())

  /** The database refuses every new connection, as when it is down. */
  function databaseDown() {
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
    const connect = (callback?: (error: Error) => void) =>
      callback ? callback(refused) : Promise.reject(refused)
    vi.spyOn(pair.w.corePool, 'connect').mockImplementation(connect as never)
  }
  const withDatabaseDown = async () => signedIn().finally(databaseDown)
  const withControlApiDown = async () =>
    signedIn().finally(() => pair.edge.callControlApiAt(UNREACHABLE))

  /** Signs in the way of before V2, with the team in the token. */
  async function signedInToTheTeam() {
    await pair.w.side.query(
      `INSERT INTO team_members(team_id, user_id, role, status) VALUES ($1, $2, $3, 'active')`,
      [MEMBER.teamId, user.userId, MEMBER.role]
    )
    const { issueExternalUserSession } =
      await import('../src/services/auth/externalSessionIssuance.js')
    const { resolveEffectiveUserAccessPolicy } =
      await import('../src/services/access/userAccessRuntimePolicy.js')
    const policy = await resolveEffectiveUserAccessPolicy()
    const input = { ...user, teamId: MEMBER.teamId, role: MEMBER.role }
    const issued = await issueExternalUserSession(
      { contract: 'v1', ...input, authenticationMethods: ['pwd'] } as never,
      { policy }
    )
    return issued.token
  }

  /** The invited person has accepted and has no password yet. */
  async function accepted(): Promise<string> {
    await pair.w.side.query('DELETE FROM users WHERE id = $1', [user.userId])
    await pair.w.side.query('INSERT INTO users(id, email, name) VALUES ($1, $2, $3)', [
      user.userId,
      user.email,
      MEMBER.name,
    ])
    const { token: link } = contractDocument.invitedPasswordSaved.request.body
    await pair.invite(user.email, 'member_invitation', {
      id: INVITATION.id,
      link,
      teamId: INVITATION.teamId,
      expiresAt: INVITATION.expiresAt,
    })
    const reply = await pair.send('POST', '/invitations/accept', null, {
      token: link,
      email: user.email,
    })
    expect(reply.status).toBe(200)
    got = []
    return cookieLeftBy(reply)!
  }
  /** Accepted, and then something happens; it may also leave the browser with another cookie. */
  const acceptedThen = (then: (token: string) => unknown) => async (): Promise<string | null> => {
    const token = await accepted()
    const cookie = (await then(token)) as string | null | undefined
    return cookie === undefined ? token : cookie
  }
  const acceptedThenFailing = (of: 'database' | 'control-api') =>
    acceptedThen(() => {
      failure = { route: '/external/invitations/password', of }
    })

  /** For each answer of control-api in the contract, how to get it. Returns the cookie. */
  const SITUATIONS: Record<Name, Array<() => Promise<string | null>>> = {
    me: [signedInToTheTeam],
    meWithoutTeam: [signedIn],
    meSessionEnded: [ended],
    meWithoutSession: [signedOut],
    meBackendUnavailable: [withDatabaseDown],
    meOutage: [
      async () => {
        const token = await signedIn()
        await pair.w.side.query('ALTER TABLE team_members RENAME TO team_members_gone')
        return token
      },
      withControlApiDown,
    ],
    passwordRefused: [
      async () => {
        const other = await bcrypt.hash('fixture-another-password', 12)
        await pair.w.side.query('UPDATE users SET password_hash = $2 WHERE id = $1', [
          user.userId,
          other,
        ])
        return signedIn()
      },
      ended,
    ],
    passwordWithoutSession: [signedOut],
    passwordExpiredSession: [expired],
    passwordChanged: [signedIn],
    passwordChangedMeanwhile: [
      async () => {
        const compare = bcrypt.compare.bind(bcrypt)
        vi.spyOn(bcrypt, 'compare').mockImplementationOnce(async (typed, stored) => {
          const right = await compare(typed, stored)
          await pair.w.side.query('UPDATE users SET password_hash = $2 WHERE id = $1', [
            user.userId,
            await bcrypt.hash('fixture-competing-password', 12),
          ])
          return right
        })
        return signedIn()
      },
    ],
    passwordRateLimited: [
      async () => {
        const token = await signedIn()
        const { path, body } = contract.passwordRefused.request
        await pair.send('PUT', path, token, {
          ...body,
          currentPassword: 'fixture-another-password',
        })
        got = []
        // Also in the next minute, in case it starts before the request.
        await pair.w.side.query(
          `INSERT INTO rate_limit_buckets(bucket_key, window_start_ms, count)
           SELECT bucket_key, window_start_ms + delta, 1000
             FROM rate_limit_buckets, (VALUES (0), (60000)) AS minutes(delta)
           ON CONFLICT (bucket_key, window_start_ms) DO UPDATE SET count = EXCLUDED.count`
        )
        return token
      },
    ],
    passwordUnavailable: [withControlApiDown],
    profileSaved: [signedIn],
    profileOfAnotherAccount: [somebodyElse],
    changeForAnotherAccount: [somebodyElse],
    renewed: [signedIn],
    renewRefused: [ended],
    renewWithoutSession: [signedOut],
    renewUnavailable: [withDatabaseDown],
    invitedPasswordSaved: [accepted],
    invitedPasswordExpiredSession: [acceptedThen(token => pair.issuedBefore(token, 3_700))],
    invitedPasswordSessionEnded: [
      acceptedThen(async token => {
        await pair.send('POST', '/auth/logout', token)
        got = []
      }),
      acceptedThenFailing('database'),
      acceptedThenFailing('control-api'),
    ],
    invitedPasswordOfAnotherAccount: [acceptedThen(somebodyElse)],
    invitedPasswordAlreadySet: [
      acceptedThen(async () => {
        await pair.w.side.query('UPDATE users SET password_hash = $2 WHERE id = $1', [
          user.userId,
          hash,
        ])
      }),
    ],
    invitedPasswordLinkUsed: [acceptedThen(() => null)],
    invitedPasswordUnavailableWithoutSession: [
      acceptedThen(() => {
        failure = { route: '/external/invitations/accept', of: 'registration' }
        return null
      }),
    ],
    loginOutOfDate: [
      async () => {
        v2Issuance.on = false
        return null
      },
    ],
  }

  it('says how to get every answer of the contract', () => {
    for (const name of Object.keys(contract) as Name[]) {
      expect(SITUATIONS[name]?.length, name).toBe(Math.max(1, contract[name].controlApi.length))
    }
    expect(Object.keys(SITUATIONS)).toHaveLength(Object.keys(contract).length)
  })

  const cases = (Object.keys(contract) as Name[]).flatMap(name =>
    SITUATIONS[name].map((reach, index) => [name, index, reach] as const)
  )

  it.each(cases)('%s, answer %i', async (name, index, reach) => {
    const { request, link, controlApi, status, body } = contract[name]
    const cookie = await reach()

    const reply = await pair.send(
      request.method,
      request.path,
      cookie,
      request.body,
      request.headers
    )

    const expected = [link, controlApi[index]].filter(answer => answer !== undefined)
    const last = got.at(-1)
    expect(got.map(comparable)).toEqual(comparable(endingLike(expected, last)))
    expect(reply.status).toBe(status)
    expect(comparable(reply.body)).toEqual(comparable(endingLike(body, last)))
  })
})
