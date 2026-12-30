import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createApp } from '../src/app.js'

const mocks = vi.hoisted(() => ({ verifyToken: vi.fn(), controlApiFetch: vi.fn() }))
vi.mock('../src/authToken.js', () => ({ verifyToken: mocks.verifyToken }))

const USER = 'a1111111-1111-4111-8111-111111111111'
const TEAM = 'b2222222-2222-4222-8222-222222222222'
const TARGET = 'c3333333-3333-4333-8333-333333333333'
const SESSION_TEAM = 'd4444444-4444-4444-8444-444444444444'

type Call = { method: string; path: string; body?: unknown }

// Over a raw socket: an HTTP client that parses the URL would resolve `..` before sending it.
async function send({ method, path, body }: Call, session = 'session') {
  const server = createApp().listen(0)
  await new Promise<void>(resolve => server.once('listening', resolve))
  try {
    return await new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const request = http.request(
        {
          host: '127.0.0.1',
          port: (server.address() as AddressInfo).port,
          path: `/api/v1${path}`,
          method,
          headers: { authorization: `Bearer ${session}`, 'content-type': 'application/json' },
        },
        response => {
          let raw = ''
          response.on('data', chunk => (raw += String(chunk)))
          response.on('end', () =>
            resolve({ status: response.statusCode ?? 0, body: JSON.parse(raw) })
          )
        }
      )
      request.on('error', reject)
      request.end(body === undefined ? undefined : JSON.stringify(body))
    })
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

/** The six routes for a team as written in the path, in one valid request each. */
const requestsFor = (team: string, target = TARGET): Call[] => [
  { method: 'GET', path: `/teams/${team}` },
  { method: 'GET', path: `/teams/${team}/directory/search?q=ana` },
  { method: 'PUT', path: `/teams/${team}/name`, body: { name: 'New' } },
  { method: 'POST', path: `/teams/${team}/members/invite`, body: { email: 'a@example.test' } },
  { method: 'PATCH', path: `/teams/${team}/members/${target}/role`, body: { role: 'member' } },
  { method: 'DELETE', path: `/teams/${team}/members/${target}` },
]

describe('team routes that name the team in the path', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.verifyToken.mockReturnValue({ userId: USER, teamId: SESSION_TEAM, role: 'member' })
    mocks.controlApiFetch.mockImplementation(async () => Response.json({ id: TEAM, name: 'New' }))
    vi.stubGlobal('fetch', mocks.controlApiFetch)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('sends one request each to Control API, for the team of the path', async () => {
    const base = `/api/v1/external/teams/${TEAM}`
    const expected = [
      ['GET', `${base}/users/${USER}/current`, undefined],
      ['GET', `/api/v1/external/directory/search?teamId=${TEAM}&q=ana`, undefined],
      ['PUT', `${base}/name`, { name: 'New' }],
      ['POST', `${base}/invitations`, { email: 'a@example.test', role: 'member' }],
      ['PATCH', `${base}/members/${TARGET}/role`, { role: 'member' }],
      ['DELETE', `${base}/members/${TARGET}`, undefined],
    ]
    for (const call of requestsFor(TEAM)) {
      expect((await send(call)).status, call.path).toBe(call.method === 'POST' ? 201 : 200)
    }
    const sent = mocks.controlApiFetch.mock.calls.map(([url, init]) => {
      const { pathname, search } = new URL(url as string)
      const { method, body } = init as { method: string; body?: string }
      return [method, `${pathname}${search}`, body && JSON.parse(body)]
    })
    expect(sent).toEqual(expected)
  })

  const NOT_CANONICAL = {
    'in uppercase': TEAM.toUpperCase(),
    'with one uppercase letter': `B${TEAM.slice(1)}`,
    'in braces': `%7B${TEAM}%7D`,
    'without hyphens': TEAM.replaceAll('-', ''),
    'with a character too many': `${TEAM}0`,
    'with a character too few': TEAM.slice(0, -1),
    'with a non-hexadecimal character': `g${TEAM.slice(1)}`,
    padded: `%20${TEAM}`,
    'with a line break': `${TEAM}%0A`,
    'with an encoded slash': `${TEAM}%2Fx`,
    'with a doubly encoded slash': `${TEAM}%252Fx`,
    'that is a word': 'not-a-uuid',
    'that is a dot segment': '..',
    'that is an encoded dot segment': '%2e%2e',
    'that climbs': '..%2Fx',
    'with an encoded query': `${TEAM}%3Fx`,
    'with an encoded fragment': `${TEAM}%23x`,
  }

  it.each(Object.entries(NOT_CANONICAL))('refuses a team id %s', async (_label, id) => {
    for (const call of requestsFor(id)) {
      expect(await send(call), call.path).toEqual({
        status: 400,
        body: { error: 'invalid_team_id' },
      })
    }
    expect(mocks.controlApiFetch).not.toHaveBeenCalled()
  })

  it.each(Object.entries(NOT_CANONICAL))('refuses a member id %s', async (_label, id) => {
    for (const method of ['PATCH', 'DELETE']) {
      const call = requestsFor(TEAM, id).find(request => request.method === method)!
      expect(await send(call), call.path).toEqual({
        status: 400,
        body: { error: 'invalid_target' },
      })
    }
    expect(mocks.controlApiFetch).not.toHaveBeenCalled()
  })

  it.each([
    ['a blank name', 'PUT', '/name', { name: ' ' }, 'Team name is required'],
    [
      'an unknown role',
      'PATCH',
      `/members/${TARGET}/role`,
      { role: 'owner' },
      'Target user and valid role are required',
    ],
    [
      'an invitation without an address',
      'POST',
      '/members/invite',
      { role: 'member' },
      'email and valid role are required',
    ],
    [
      'an invitation with an unknown role',
      'POST',
      '/members/invite',
      { email: 'a@example.test', role: 'owner' },
      'email and valid role are required',
    ],
    ['a search without q', 'GET', '/directory/search', undefined, 'invalid_query'],
    ['a search for blanks', 'GET', '/directory/search?q=%20', undefined, 'invalid_query'],
    ['a search with two q', 'GET', '/directory/search?q=a&q=b', undefined, 'invalid_query'],
  ])('refuses %s', async (_label, method, path, body, error) => {
    expect(await send({ method, path: `/teams/${TEAM}${path}`, body })).toEqual({
      status: 400,
      body: { error },
    })
    expect(mocks.controlApiFetch).not.toHaveBeenCalled()
  })

  it('needs a session, before looking at the team', async () => {
    mocks.verifyToken.mockReturnValue(null)
    for (const call of [...requestsFor(TEAM), ...requestsFor('not-a-uuid')]) {
      expect((await send(call)).status, call.path).toBe(401)
    }
    expect(mocks.controlApiFetch).not.toHaveBeenCalled()
  })

  it.each([
    [400, 400],
    [401, 401],
    [403, 403],
    [404, 404],
    [409, 409],
    [429, 429],
    [500, 502],
    [502, 502],
    [503, 503],
    [504, 502],
  ])('answers a %i of Control API with a %i on every route', async (upstream, status) => {
    mocks.controlApiFetch.mockImplementation(async () =>
      Response.json({ error: 'from_control_api' }, { status: upstream })
    )
    const error = [500, 504].includes(upstream) ? 'upstream_unavailable' : 'from_control_api'
    for (const call of requestsFor(TEAM)) {
      expect(await send(call), call.path).toEqual({ status, body: { error } })
    }
  })

  it('answers the text 429 of the limiter of Control API as a 429 on every route', async () => {
    mocks.controlApiFetch.mockImplementation(
      async () =>
        new Response('Too many requests', { status: 429, headers: { 'retry-after': '7' } })
    )
    for (const call of requestsFor(TEAM)) {
      expect(await send(call), call.path).toEqual({
        status: 429,
        body: { error: 'rate_limited', retryAfterSeconds: 7 },
      })
    }
  })

  it('refuses to change or remove the membership of the caller, without calling Control API', async () => {
    const errors = []
    for (const call of requestsFor(TEAM, USER).filter(({ path }) => path.includes(USER))) {
      const { status, body } = await send(call)
      errors.push([call.method, status, (body as { error: string }).error])
    }
    expect(errors).toEqual([
      ['PATCH', 400, 'Use dedicated self-role flow; self role change disabled here'],
      ['DELETE', 400, 'Cannot delete yourself from this endpoint'],
    ])
    expect(mocks.controlApiFetch).not.toHaveBeenCalled()
  })

  // The page of a proxy in between is no answer of Control API, whatever its status.
  it.each([200, 403, 404, 503])('answers 502 for a %i that is not JSON', async status => {
    mocks.controlApiFetch.mockImplementation(async () => new Response('<html>', { status }))
    for (const call of requestsFor(TEAM)) {
      expect(await send(call), call.path).toEqual({
        status: 502,
        body: { error: 'upstream_unavailable' },
      })
    }
  })
})
