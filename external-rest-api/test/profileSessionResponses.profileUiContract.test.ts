import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPublicKey, randomUUID } from 'node:crypto'
import request from 'supertest'
// control-api's config needs its signing keys before its token modules are loaded below.
import '../../control-api/test/jwtKeys.setup.ts'
import contractDocument from '../../tests/contracts/profile-session-responses.json'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { PROFILE_SESSION_COOKIE } from '../src/sessionCookie.js'

type ControlApiAnswer =
  | 'unreachable'
  | { status: number; body: unknown; headers?: Record<string, string> }

type ContractEntry = {
  request: { method: 'GET' | 'PUT' | 'POST'; path: string; body?: object }
  /**
   * Whose session the browser holds: the account the page shows, the same with its token expired,
   * another one, or none.
   */
  session: 'page' | 'expired' | 'other' | 'none'
  /** What control-api answers first, when the edge looks up the link of an invitation. */
  link?: ControlApiAnswer
  /** Each answer must lead to the same response. Empty: the edge must not call control-api. */
  controlApi: ControlApiAnswer[]
  status: number
  body: unknown
}

const contract = contractDocument as unknown as Record<string, ContractEntry>
const PAGE_USER_ID = contractDocument.me.body.id
const ORIGIN = 'https://profile.example.test'

const previousConfig = { ...config }
const sessions: Record<string, Record<'v1' | 'v2', string>> = {}
const controlApi = vi.fn<typeof fetch>()

beforeAll(async () => {
  const { config: controlApiConfig } = await import('../../control-api/src/config.js')
  const { signExternalSessionToken } =
    await import('../../control-api/src/utils/auth/externalSessionAuthToken.js')
  const { signUserSessionV2Token } =
    await import('../../control-api/src/utils/auth/userSessionV2Token.js')
  Object.assign(config, {
    corsOrigin: [ORIGIN],
    jwtPublicKey: createPublicKey(controlApiConfig.sessionJwtPrivateKey)
      .export({ type: 'spki', format: 'pem' })
      .toString(),
    jwtIssuer: controlApiConfig.jwtIssuer,
    jwtAudience: controlApiConfig.jwtAudience,
  })
  const HOUR = 60 * 60
  for (const [who, userId, age] of [
    ['page', PAGE_USER_ID, 0],
    ['expired', PAGE_USER_ID, 2 * HOUR],
    ['other', randomUUID(), 0],
  ] as const) {
    const email = `${who}@example.test`
    const now = Math.floor(Date.now() / 1000) - age
    sessions[who] = {
      v1: signExternalSessionToken(
        { userId, email, teamId: randomUUID(), role: 'admin', authGeneration: 1 },
        HOUR - age
      ),
      v2: signUserSessionV2Token(
        {
          sub: userId,
          sid: randomUUID(),
          jti: randomUUID(),
          sv: 1,
          email,
          auth_time: now,
          amr: ['pwd'],
        },
        now
      ),
    }
  }
  vi.stubGlobal('fetch', controlApi)
})

afterAll(() => {
  Object.assign(config, previousConfig)
  vi.unstubAllGlobals()
})

beforeEach(() => {
  controlApi.mockReset()
})

function answerWith(...answers: ControlApiAnswer[]) {
  controlApi.mockImplementation(async () => {
    const answer = answers.length > 1 ? answers.shift()! : answers[0]
    if (answer === 'unreachable') throw new TypeError('fetch failed')
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { 'content-type': 'application/json', ...answer.headers },
    })
  })
}

let senders = 0

/** The request as the browser sends it from Profile UI: the session travels in the cookie. */
function send({ request: { method, path, body }, session }: ContractEntry, version: 'v1' | 'v2') {
  const call = request(createApp())
    [({ GET: 'get', PUT: 'put', POST: 'post' } as const)[method]](`/api/v1${path}`)
    .set('origin', ORIGIN)
    .set('x-correlation-id', 'contract-correlation')
    // The edge limits the invitation routes by address, and here every request is of another case.
    .set('x-forwarded-for', `198.51.100.${++senders}`)
  if (session !== 'none') {
    call.set('cookie', `${PROFILE_SESSION_COOKIE}=${sessions[session][version]}`)
  }
  return body ? call.send(body) : call
}

describe('the edge answers Profile UI as the shared contract says', () => {
  const cases = Object.entries(contract).flatMap(([name, entry]) =>
    (['v1', 'v2'] as const).map(version => [name, version, entry] as const)
  )

  it.each(cases)('%s with a %s session', async (_name, version, entry) => {
    for (const answer of entry.controlApi.length > 0 ? entry.controlApi : [null]) {
      controlApi.mockReset()
      const answers = [entry.link, answer].filter(step => step != null)
      if (answers.length > 0) answerWith(...answers)

      const response = await send(entry, version)

      expect(response.status).toBe(entry.status)
      expect(response.body).toEqual(entry.body)
      expect(controlApi).toHaveBeenCalledTimes(answers.length)
    }
  })

  it('writes to the signed-in account when the request names none', async () => {
    // Why Profile UI must send the `userId` of the profile it shows.
    const { body, ...rest } = contract.profileOfAnotherAccount.request as {
      method: 'PUT'
      path: string
      body: { userId: string }
    }
    const { userId: _named, ...anonymous } = body
    answerWith(contract.profileSaved.controlApi[0])

    const response = await send(
      { ...contract.profileOfAnotherAccount, request: { ...rest, body: anonymous } },
      'v2'
    )

    expect(response.status).toBe(200)
    expect(controlApi).toHaveBeenCalledTimes(1)
  })
})
