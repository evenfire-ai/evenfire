import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let adminCreateTeamForUser: typeof import('./e2e-playwright/workflow-approval-quadrants/recipes').adminCreateTeamForUser
beforeEach(async () => {
  // The module keeps its session, so every test gets a new one.
  vi.resetModules()
  ;({ adminCreateTeamForUser } =
    await import('./e2e-playwright/workflow-approval-quadrants/recipes'))
}, 60_000)

const TEAM_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const SESSION_COOKIE = 'control_ui_admin_session=synthetic-admin-session'

const LOGIN = '/api/v1/admin/auth/login'

function stubAdminApi(memberStatus: number, refusedSignIns = 0) {
  const requests: Array<{ path: string; body: unknown; cookie: string | null }> = []
  const fetchMock = vi.fn(async (input: string, init: RequestInit) => {
    const url = new URL(input)
    requests.push({
      path: url.pathname,
      body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
      cookie: new Headers(init.headers).get('cookie'),
    })
    if (url.pathname === '/api/v1/admin/auth/capabilities') {
      return new Response(JSON.stringify({ identityMode: 'legacy', setup: 'done' }))
    }
    if (url.pathname === LOGIN) {
      if (refusedSignIns-- > 0) return new Response('{}', { status: 401 })
      return new Response(JSON.stringify({ me: { id: USER_ID } }), {
        headers: { 'Set-Cookie': `${SESSION_COOKIE}; Path=/; HttpOnly` },
      })
    }
    if (url.pathname === '/api/v1/admin/teams') {
      return new Response(JSON.stringify({ id: TEAM_ID }), { status: 200 })
    }
    if (url.pathname === `/api/v1/admin/teams/${TEAM_ID}/members`) {
      return new Response(JSON.stringify({ teamId: TEAM_ID }), { status: memberStatus })
    }
    throw new Error(`unexpected admin request: ${url.pathname}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  return requests
}

describe('adminCreateTeamForUser', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('creates the team, then makes the user a member of it', async () => {
    const requests = stubAdminApi(200)

    await expect(adminCreateTeamForUser('e2e team', USER_ID)).resolves.toBe(TEAM_ID)

    expect(requests.map(request => request.path)).toEqual([
      '/api/v1/admin/auth/capabilities',
      '/api/v1/admin/auth/login',
      '/api/v1/admin/teams',
      `/api/v1/admin/teams/${TEAM_ID}/members`,
    ])
    expect(requests[2]).toMatchObject({
      body: { name: 'e2e team' },
      cookie: SESSION_COOKIE,
    })
    expect(requests[3]).toMatchObject({
      body: { userId: USER_ID, role: 'admin' },
      cookie: SESSION_COOKIE,
    })
  })

  it('signs in once for all calls, and again only after a refused sign-in', async () => {
    const requests = stubAdminApi(200, 1)
    const signIns = () => requests.filter(({ path }) => path === LOGIN).length

    await expect(adminCreateTeamForUser('e2e team', USER_ID)).rejects.toThrow(/HTTP 401/)
    expect(signIns()).toBe(1)

    await Promise.all([
      adminCreateTeamForUser('e2e team', USER_ID),
      adminCreateTeamForUser('e2e team', USER_ID),
    ])
    await adminCreateTeamForUser('e2e team', USER_ID)
    expect(signIns()).toBe(2)
    const teams = requests.filter(({ path }) => path === '/api/v1/admin/teams')
    expect(teams.map(({ cookie }) => cookie)).toEqual(Array(3).fill(SESSION_COOKIE))
  })

  it('rejects when the membership call fails', async () => {
    const requests = stubAdminApi(500)

    await expect(adminCreateTeamForUser('e2e team', USER_ID)).rejects.toThrow()

    // Witness: the team call succeeded and the failure came from the second call.
    expect(requests.at(-1)?.path).toBe(`/api/v1/admin/teams/${TEAM_ID}/members`)
  })
})
