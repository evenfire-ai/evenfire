import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { config } from '../src/config.js'
import { createInvitationsRouter } from '../src/routes/invitations.js'

// control-api refuses the first password of an administrator who has accepted an
// invitation. The edge passes that on, and says what to do instead.

vi.mock('../src/authToken.js', () => ({
  verifyToken: () => ({
    userId: 'synthetic-user-id',
    email: 'member@example.invalid',
    teamId: '',
    role: 'member',
    exp: 4_102_444_800,
  }),
}))

const fetchMock = vi.fn<typeof fetch>()

const answerOfControlApi = (status: number, body: unknown) =>
  fetchMock.mockResolvedValueOnce(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  )

function edge() {
  const app = express()
  app.use(express.json())
  app.use(createInvitationsRouter())
  return request(app)
}

const submitPassword = () =>
  edge()
    .post('/invitations/password')
    .set('authorization', 'Bearer test-session')
    .send({ invitationId: 'synthetic-invitation-row', password: 'Synthetic-Password-123' })

const TEXT =
  'An administrator cannot set a password with an invitation. Use "Forgot password" on the sign-in page.'

describe('the first password of an administrator through an invitation', () => {
  const { controlApiBaseUrl, controlApiServiceToken } = config

  beforeEach(() => {
    config.controlApiBaseUrl = 'http://control-api.synthetic.test/api/v1'
    config.controlApiServiceToken = 'synthetic-internal-service-token'
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    Object.assign(config, { controlApiBaseUrl, controlApiServiceToken })
    vi.unstubAllGlobals()
  })

  it('is refused with a code of its own and a text that says what to do', async () => {
    answerOfControlApi(403, { error: 'target_is_administrator' })
    const refused = await submitPassword()
    expect(refused.status).toBe(403)
    expect(refused.body).toEqual({
      error: TEXT,
      code: 'target_is_administrator',
    })
    expect(refused.headers['set-cookie']).toBeUndefined()
  })

  it('keeps the text of the other refusal with the same status', async () => {
    answerOfControlApi(403, { error: 'forbidden' })
    const refused = await submitPassword()
    expect(refused.status).toBe(403)
    expect(refused.body).toEqual({ error: 'Invitation is invalid or unavailable' })
  })

  describe('that accepts the invitation as well', () => {
    const link = { token: 'fixture-invitation-link', email: 'member@example.invalid' }
    const team = (name: string) => ({ id: `synthetic-${name}`, name, role: 'member' })
    const accepted = (teams: ReturnType<typeof team>[], state: object) => ({
      accepted: true,
      id: 'synthetic-invitation-row',
      teamId: teams[0]?.id ?? null,
      teamName: teams[0]?.name ?? null,
      teams,
      role: 'member',
      email: link.email,
      userId: 'synthetic-user-id',
      replay: true,
      ...state,
    })
    const inOneStep = () =>
      edge()
        .post('/invitations/password')
        .send({
          ...link,
          invitationId: 'synthetic-invitation-row',
          password: 'Synthetic-Password-123',
        })

    it.each([
      {
        named: 'one team',
        teams: [team('one')],
        says: `The team was added to your account. ${TEXT}`,
      },
      {
        named: 'two teams',
        teams: [team('one'), team('two')],
        says: `The teams were added to your account. ${TEXT}`,
      },
      { named: 'no team', teams: [], says: TEXT },
    ])('is refused after $named, and says what was added', async ({ teams, says }) => {
      answerOfControlApi(200, { id: 'synthetic-invitation-row', purpose: 'member_invitation' })
      answerOfControlApi(200, accepted(teams, { signInRequired: true }))
      const refused = await inOneStep()
      expect(refused.status).toBe(403)
      expect(refused.body).toEqual({ error: says, code: 'target_is_administrator' })
      expect(refused.headers['set-cookie']).toBeUndefined()
      // The link was looked up and accepted, and no password was sent on.
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('says that the invitation was used when somebody has accepted it before', async () => {
      answerOfControlApi(200, { id: 'synthetic-invitation-row', purpose: 'member_invitation' })
      answerOfControlApi(200, accepted([team('one')], {}))
      const refused = await inOneStep()
      expect(refused.status).toBe(400)
      expect(refused.body).toEqual({
        error: 'Invitation is not pending',
        code: 'invitation_not_pending',
      })
    })

    it('passes on that they have to sign in, when it only accepts', async () => {
      const answer = accepted([team('one')], { signInRequired: true })
      answerOfControlApi(200, answer)
      const result = await edge().post('/invitations/accept').send(link)
      expect(result.status).toBe(200)
      expect(result.body).toEqual(answer)
      expect(result.headers['set-cookie']).toBeUndefined()
    })
  })
})
