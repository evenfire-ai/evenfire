import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import request from 'supertest'
import answers from '../../tests/contracts/team-creation-answers.json'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { PROFILE_SESSION_COOKIE } from '../src/sessionCookie.js'

/**
 * What the edge makes of each answer that control-api gives to a member who
 * creates a team. The answers are recorded by
 * control-api/test/routes.externalTeams.canonical.test.ts. The refusals needed no
 * change of the edge, so an older edge passes them on in the same way.
 * mixedVersion.baseControlApi.test.ts has the opposite pair: this edge in front
 * of an older control-api.
 */
const MEMBER_SESSION = 'fixture-member-session'
const NEW_SESSION = 'fixture-new-session'
const PROFILE_ORIGIN = 'https://profile.example'

vi.mock('../src/authToken.js', () => ({
  verifyToken: (token: string) =>
    token === 'fixture-member-session'
      ? {
          userId: 'fixture-member',
          email: 'member@example.invalid',
          teamId: 'fixture-team',
          role: 'member',
          exp: 9_999_999_999,
          sessionContract: 'v1',
        }
      : null,
}))

const CREATE = 'POST /external/teams'
const NEW_TOKEN = 'POST /external/auth/session-token'

describe('the answers to a member who creates a team', () => {
  const configured = { baseUrl: config.controlApiBaseUrl, corsOrigin: config.corsOrigin }
  let controlApi: Server
  let answer: keyof typeof answers
  let calls: string[] = []

  beforeAll(async () => {
    controlApi = createServer((req, res) => {
      req.resume()
      const call = `${req.method} ${req.url}`
      calls.push(call)
      const { status, body } =
        call === CREATE
          ? answers[answer]
          : call === NEW_TOKEN
            ? { status: 200, body: { token: NEW_SESSION } }
            : { status: 500, body: { error: `unexpected request: ${call}` } }
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    })
    await new Promise<void>(resolve => controlApi.listen(0, '127.0.0.1', resolve))
    config.controlApiBaseUrl = `http://127.0.0.1:${(controlApi.address() as AddressInfo).port}`
    config.corsOrigin = [PROFILE_ORIGIN]
  })

  afterAll(async () => {
    config.controlApiBaseUrl = configured.baseUrl
    config.corsOrigin = configured.corsOrigin
    await new Promise(resolve => controlApi.close(resolve))
  })

  beforeEach(() => {
    calls = []
  })

  const createTeam = (from: 'browser' | 'native client') => {
    const post = request(createApp()).post('/api/v1/team')
    return (
      from === 'browser'
        ? post
            .set('origin', PROFILE_ORIGIN)
            .set('cookie', `${PROFILE_SESSION_COOKIE}=${MEMBER_SESSION}`)
        : post.set('authorization', `Bearer ${MEMBER_SESSION}`)
    ).send({ name: 'Core Team' })
  }

  describe.each(['browser', 'native client'] as const)('from a %s', from => {
    it.each(['requiresAdministrator', 'unverifiable'] as const)(
      'the refusal %s is passed on, without a new session',
      async refusal => {
        answer = refusal
        const response = await createTeam(from)
        expect(response.status).toBe(answers[refusal].status)
        expect(response.status).toBeGreaterThanOrEqual(400)
        expect(response.body).toEqual(answers[refusal].body)
        expect(response.headers['set-cookie']).toBeUndefined()
        expect(calls).toEqual([CREATE])
      }
    )

    it('a team that is created comes with a session for it', async () => {
      answer = 'created'
      const response = await createTeam(from)
      const team = { ...answers.created.body, role: 'admin' }
      expect(response.status).toBe(201)
      expect(calls).toEqual([CREATE, NEW_TOKEN])
      if (from === 'browser') {
        expect(response.body).toEqual({ team })
        expect(String(response.headers['set-cookie'])).toContain(
          `${PROFILE_SESSION_COOKIE}=${NEW_SESSION}`
        )
      } else {
        expect(response.body).toEqual({ team, token: NEW_SESSION })
        expect(response.headers['set-cookie']).toBeUndefined()
      }
    })
  })

  it('the refusal of a member says that an administrator is needed', () => {
    expect(answers.requiresAdministrator).toEqual({
      status: 403,
      body: { error: 'team_creation_requires_administrator' },
    })
  })
})
