import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'
import type { AuthClaims, TeamRole } from '../src/types.js'

const mocks = vi.hoisted(() => ({ verifyToken: vi.fn(), controlApiFetch: vi.fn() }))

vi.mock('../src/authToken.js', () => ({ verifyToken: mocks.verifyToken }))

const USER_ID = 'abcdef11-1111-4111-8111-11111111abcd'
const TEAM_ID = '22222222-2222-4222-8222-222222222222'
const TARGET_USER_ID = '33333333-3333-4333-8333-333333333333'
const SESSION_TOKEN = 'synthetic-session-token'

function claims(role: TeamRole, overrides: Partial<AuthClaims> = {}): AuthClaims {
  return {
    userId: USER_ID,
    email: 'user@example.test',
    teamId: TEAM_ID,
    role,
    exp: 2_000_000_000,
    ...overrides,
  }
}

type SentRequest = { method: string; path: string; token: string | null; body: unknown }

function sentRequests(): SentRequest[] {
  return mocks.controlApiFetch.mock.calls.map(call => {
    const [url, init] = call as [string, RequestInit]
    return {
      method: String(init.method),
      path: new URL(url).pathname.replace(/^.*(?=\/external\/)/, ''),
      token: new Headers(init.headers).get('x-user-session-token'),
      body: init.body === undefined ? undefined : (JSON.parse(String(init.body)) as unknown),
    }
  })
}

function answer(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

type TeamWrite = Readonly<{
  name: string
  send: (app: ReturnType<typeof createApp>) => request.Test
  upstream: Readonly<{ method: string; path: string; body: unknown }>
  /** What control-api answers when it made the change. */
  changed: unknown
  success: Readonly<{ status: number; body: unknown }>
  refusal: string
}>

const CURRENT_PATH = `/external/teams/${TEAM_ID}/users/${USER_ID}/current`
const ROLE_PATH = `/external/teams/${TEAM_ID}/members/${TARGET_USER_ID}/role`
const CHANGED_MEMBERSHIP = {
  team_id: TEAM_ID,
  user_id: TARGET_USER_ID,
  role: 'inviter',
  status: 'active',
}
const REMOVED_MEMBERSHIP = { ...CHANGED_MEMBERSHIP, role: 'member', status: 'deleted' }
// The answer of POST /external/teams/:teamId/invitations in control-api, taken from
// the real route: the invitation without its token (invitationWithoutToken).
const SENT_INVITATION = {
  id: '44444444-4444-4444-8444-444444444444',
  team_id: TEAM_ID,
  invitee_name: 'invitee',
  email: 'invitee@example.test',
  role: 'member',
  status: 'pending',
  purpose: 'member_invitation',
  created_at: '2026-01-01T00:00:00.000Z',
  expires_at: '2026-01-08T00:00:00.000Z',
  accepted_at: null,
  accepted_user_id: null,
  team_name: 'Core',
  teams: [{ id: TEAM_ID, name: 'Core', role: 'member' }],
}

const teamWrites: readonly TeamWrite[] = [
  {
    name: 'PUT /team/name',
    send: app => request(app).put('/api/v1/team/name').send({ name: 'Renamed' }),
    upstream: {
      method: 'PUT',
      path: `/external/teams/${TEAM_ID}/name`,
      body: { name: 'Renamed' },
    },
    changed: { id: TEAM_ID, name: 'Renamed' },
    success: { status: 200, body: { team: { id: TEAM_ID, name: 'Renamed' } } },
    refusal: 'You are not allowed to rename the team',
  },
  {
    name: 'PATCH /team/members/:userId/role',
    send: app =>
      request(app).patch(`/api/v1/team/members/${TARGET_USER_ID}/role`).send({ role: 'inviter' }),
    upstream: { method: 'PATCH', path: ROLE_PATH, body: { role: 'inviter' } },
    changed: CHANGED_MEMBERSHIP,
    success: { status: 200, body: CHANGED_MEMBERSHIP },
    refusal: 'You are not allowed to change roles',
  },
  {
    name: 'POST /team/members/invite',
    send: app =>
      request(app)
        .post('/api/v1/team/members/invite')
        .send({ email: 'invitee@example.test', role: 'member' }),
    upstream: {
      method: 'POST',
      path: `/external/teams/${TEAM_ID}/invitations`,
      body: { email: 'invitee@example.test', role: 'member' },
    },
    changed: SENT_INVITATION,
    success: { status: 201, body: SENT_INVITATION },
    refusal: 'You are not allowed to invite with those permissions',
  },
  {
    name: 'DELETE /team/members/:userId',
    send: app => request(app).delete(`/api/v1/team/members/${TARGET_USER_ID}`),
    upstream: {
      method: 'DELETE',
      path: `/external/teams/${TEAM_ID}/members/${TARGET_USER_ID}`,
      body: undefined,
    },
    changed: REMOVED_MEMBERSHIP,
    success: { status: 200, body: REMOVED_MEMBERSHIP },
    refusal: 'You are not allowed to delete members',
  },
]

/** control-api's answer to a member who reads their own current membership of the team. */
function currentMembership(role: TeamRole): Response {
  return answer(200, { id: TEAM_ID, name: 'Core', role })
}

/**
 * control-api as these routes see it (control-api/src/routes/external/teams.ts): any
 * live team member may read a member's role and their own current membership, which
 * `current` answers, and `write` answers the change.
 */
function controlApiAnswers(
  write: () => Response,
  current: () => Response = () => currentMembership('admin')
): void {
  mocks.controlApiFetch.mockImplementation(async (url: string, init: RequestInit) => {
    if (init.method === 'GET' && url.endsWith(ROLE_PATH)) return answer(200, { role: 'member' })
    if (init.method === 'GET' && url.endsWith(CURRENT_PATH)) return current()
    return write()
  })
}

describe('team writes leave the role decision to control-api', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.controlApiFetch.mockReset()
    vi.stubGlobal('fetch', mocks.controlApiFetch)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function send(write: TeamWrite) {
    return write.send(createApp()).set('authorization', `Bearer ${SESSION_TOKEN}`)
  }

  function expectWriteSent(write: TeamWrite): void {
    expect(sentRequests().at(-1)).toEqual({ ...write.upstream, token: SESSION_TOKEN })
  }

  describe.each(teamWrites)('$name', write => {
    it('succeeds for a current admin whose token still says member', async () => {
      mocks.verifyToken.mockReturnValue(claims('member'))
      controlApiAnswers(() => answer(200, write.changed))

      const response = await send(write)

      expect(response.status).toBe(write.success.status)
      expect(response.body).toEqual(write.success.body)
      expectWriteSent(write)
    })

    // requireExternalRole answers `Forbidden`, the membership services `forbidden`.
    it.each(['Forbidden', 'forbidden'])(
      'answers 403 when control-api refuses the change to a token that still says admin (%s)',
      async error => {
        mocks.verifyToken.mockReturnValue(claims('admin'))
        controlApiAnswers(() => answer(403, { error }))

        const response = await send(write)

        expect(response.status).toBe(403)
        expect(response.body).toEqual({ error: write.refusal })
        expectWriteSent(write)
      }
    )

    it('passes an ended session and an outage on as they are', async () => {
      mocks.verifyToken.mockReturnValue(claims('admin'))
      controlApiAnswers(() => answer(401, { error: 'Unauthorized' }))
      const ended = await send(write)
      expect(ended.status).toBe(401)
      expect(ended.body).toEqual({ error: 'Unauthorized' })
      expectWriteSent(write)

      controlApiAnswers(() =>
        answer(503, { error: 'authority_unavailable' }, { 'retry-after': '2' })
      )
      const outage = await send(write)
      expect(outage.status).toBe(503)
      expect(outage.body).toEqual({ error: 'authority_unavailable' })
      expect(outage.headers['retry-after']).toBe('2')
      expectWriteSent(write)
    })

    it('refuses a session without a team before control-api is asked', async () => {
      // authToken.ts gives a v2 session, and a v1 session without a team, an empty team id.
      for (const session of [
        claims('member', { teamId: '', sessionContract: 'v2' }),
        claims('admin', { teamId: '' }),
      ]) {
        mocks.verifyToken.mockReturnValue(session)
        const response = await send(write)
        expect(response.status).toBe(403)
        expect(response.body).toEqual({ error: write.refusal })
      }
      expect(mocks.controlApiFetch).not.toHaveBeenCalled()
    })
  })

  // control-api checks the role on a rename since v0.13.0, and this service can run
  // against an older one during an upgrade.
  describe('PUT /team/name reads the current role before the change', () => {
    const rename = teamWrites[0]!
    const roleRead: SentRequest = {
      method: 'GET',
      path: CURRENT_PATH,
      token: SESSION_TOKEN,
      body: undefined,
    }

    it('sends the change after a read that answers admin, whatever the token says', async () => {
      mocks.verifyToken.mockReturnValue(claims('member'))
      controlApiAnswers(() => answer(200, rename.changed))

      expect((await send(rename)).status).toBe(200)
      expect(sentRequests()).toEqual([roleRead, { ...rename.upstream, token: SESSION_TOKEN }])
    })

    it.each([
      ['a current member', () => currentMembership('member')],
      ['a current inviter', () => currentMembership('inviter')],
      ['a person who left the team, on a 403', () => answer(403, { error: 'Forbidden' })],
      ['a person who left the team, on a 404', () => answer(404, { error: 'not_found' })],
      ['an answer without a role', () => answer(200, { id: TEAM_ID, name: 'Core' })],
      ['an empty answer', () => answer(200, null)],
    ] as const)('refuses %s and sends no change', async (_name, current) => {
      mocks.verifyToken.mockReturnValue(claims('admin'))
      controlApiAnswers(() => answer(200, rename.changed), current)

      const response = await send(rename)

      expect(response.status).toBe(403)
      expect(response.body).toEqual({ error: rename.refusal })
      expect(sentRequests()).toEqual([roleRead])
    })

    it.each([
      [401, { error: 'Unauthorized' }],
      [500, { error: 'Internal Server Error' }],
      [503, { error: 'authority_unavailable' }],
    ] as const)('passes a %s of the read on and sends no change', async (status, body) => {
      mocks.verifyToken.mockReturnValue(claims('admin'))
      controlApiAnswers(
        () => answer(200, rename.changed),
        () => answer(status, body)
      )

      const response = await send(rename)

      expect(response.status).toBe(status)
      expect(response.body).toEqual(body)
      expect(sentRequests()).toEqual([roleRead])
    })

    it('answers an error, not a permission, when control-api cannot be reached', async () => {
      mocks.verifyToken.mockReturnValue(claims('admin'))
      controlApiAnswers(
        () => answer(200, rename.changed),
        () => {
          throw new TypeError('fetch failed')
        }
      )

      expect((await send(rename)).status).toBeGreaterThanOrEqual(500)
      expect(sentRequests()).toEqual([roleRead])
    })
  })

  it.each([
    ['as the token has it', USER_ID, USER_ID],
    ['in upper case', USER_ID, USER_ID.toUpperCase()],
    ['in lower case for a token in upper case', USER_ID.toUpperCase(), USER_ID],
  ] as const)(
    'refuses a change to the own role and the own removal, with the user id %s',
    async (_name, tokenUserId, pathUserId) => {
      for (const role of ['admin', 'member'] as const) {
        mocks.verifyToken.mockReturnValue(claims(role, { userId: tokenUserId }))

        const change = await request(createApp())
          .patch(`/api/v1/team/members/${pathUserId}/role`)
          .set('authorization', `Bearer ${SESSION_TOKEN}`)
          .send({ role: 'member' })
        expect(change.status).toBe(400)
        expect(change.body).toEqual({
          error: 'Use dedicated self-role flow; self role change disabled here',
        })

        const removal = await request(createApp())
          .delete(`/api/v1/team/members/${pathUserId}`)
          .set('authorization', `Bearer ${SESSION_TOKEN}`)
        expect(removal.status).toBe(400)
        expect(removal.body).toEqual({ error: 'Cannot delete yourself from this endpoint' })
      }
      expect(mocks.controlApiFetch).not.toHaveBeenCalled()
    }
  )
})
