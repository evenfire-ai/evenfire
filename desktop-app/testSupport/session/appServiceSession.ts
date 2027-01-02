import { vi } from 'vitest'
import type { AppService, AppServiceOptions } from '../../src/appService.js'
import type { GfsWatchClientDeps } from '../../src/gfs/watchClient.js'
import type { SessionRenewalState } from '../../src/types.js'
import { createNativeCommitTestHarness } from '../appService.nativeCommitTestHarness.js'
import { testSessionMe } from '../authTestFixtures.js'
import { exitsTo } from '../sessionExits.js'
import { sessionUuid, signJwt } from '../sessionTokens.js'
import { FakeSessionServer, claimsOf } from './fakeSessionServer.js'
import { SimClock, type TimerId } from './simClock.js'

/**
 * The real AppService and its real clients, with `fetch` answered by the server the session core
 * was tested against, and the renewals on a clock that the test moves. What is under test is how
 * the app uses the core, so a scenario reads what the server got and what the caller was told.
 */

export type SentRequest = {
  route: string
  origin: string
  token: string
  /** The answer, once it is on its way back. */
  status: number | null
}

type Answer = { status: number; body?: unknown; headers?: Record<string, string> }
type Hold = { route: string; reached: () => void; released: Promise<'network' | null> }

export type AppSessionInternals = {
  sessionToken: string | null
  me: { id: string; teamId: string | null } | null
  sessionGeneration: number
  gfsAuthEpoch: number
  gfsDispatchBlocked: boolean
  sandboxUiSessionEpoch: number
  workflowTeamByKey: Map<string, string>
  applyRuntimeEnvironmentChange(operation: () => Promise<void>): Promise<number>
  accessCatalog: unknown
  teamDirectoryCache: unknown
  issueRpcTokenForHostRefs(scopes: string[], hostRefs: string[]): Promise<unknown>
  readDesktopGfsUploadState(): Promise<unknown>
  withNativeAuthEnvironmentCommit<T>(operation: () => Promise<T>): Promise<T>
}

export const TEAM = { id: '11111111-1111-4111-8111-111111111111', name: 'Team A' }
export const OTHER_TEAM = { id: '22222222-2222-4222-8222-222222222222', name: 'Team B' }
/** Any later than this after it was issued, and the server refuses the token. */
export const TOKEN_LIFE_MS = 60 * 60_000 + 5_000
/** When main renews a token that is in use. */
export const RENEWAL_AT_MS = 54 * 60_000

/** A token of the kind that names no session, as control-api signed them before. */
export const oldKindOfToken = (userName: string): string => {
  const iat = Math.floor(Date.now() / 1000)
  return signJwt({
    userId: sessionUuid(userName),
    email: `${userName}@example.test`,
    teamId: null,
    role: 'member',
    authGeneration: 1,
    iat,
    exp: iat + 30 * 24 * 3_600,
    aud: 'evenfire-external',
    iss: 'evenfire-control-api',
    jti: sessionUuid(`old ${userName}`),
  })
}

export type AppSessionOptions = {
  /** Session-authenticated routes only this test needs, keyed by `METHOD /path`. */
  routes?: Record<string, (body: unknown) => Answer>
  watchFetch?: GfsWatchClientDeps['fetch']
  appService?: Pick<AppServiceOptions, 'beginSessionExit' | 'isWindowBeingReplaced'>
}

export async function createAppSession({
  routes = {},
  watchFetch,
  appService,
}: AppSessionOptions = {}) {
  const clock = new SimClock(Date.now())
  const server = new FakeSessionServer(() => clock.serverNow())
  /** The one of the second environment. */
  const serverB = new FakeSessionServer(() => clock.serverNow(), { prefix: 'b-' })
  const requests: SentRequest[] = []
  const holds: Hold[] = []
  const renewalStates: SessionRenewalState[] = []
  const overrides = new Map<string, Answer>()
  const sessionEnded = vi.fn()
  let offline = false

  const sessionClock = {
    now: () => clock.clientNow(),
    monotonic: () => clock.monoNow(),
    setTimeout: (fn: () => void, ms: number) => clock.setTimeout(fn, ms, 'app'),
    clearTimeout: (id: unknown) => clock.clearTimeout(id as TimerId),
  }
  const harness = await createNativeCommitTestHarness({
    appService: {
      sessionClock,
      ...exitsTo(sessionEnded),
      onSessionRenewalChanged: state => renewalStates.push(state),
      ...(watchFetch
        ? { gfsWatch: { fetch: watchFetch, clock: sessionClock, random: () => 0 } }
        : {}),
      ...appService,
    },
  })
  const app = harness.service as unknown as AppService
  const internals = harness.service as unknown as AppSessionInternals
  const { tokenStore } = harness.service

  const meOf = (userId: string) =>
    testSessionMe({ id: userId, teamId: null, teamName: null, role: null })
  /** Without the contract in the request the server signs in with a session of the old kind. */
  const login = (server: FakeSessionServer, userName: string, contract: string | null): Answer => {
    if (contract !== 'v2')
      return {
        status: 200,
        body: { token: oldKindOfToken(userName), me: meOf(sessionUuid(userName)) },
      }
    const { status, body } = server.login(userName)
    const { token } = body as { token?: string }
    return { status, body: token ? { token, me: meOf(sessionUuid(userName)) } : body }
  }

  const answer = (
    server: FakeSessionServer,
    route: string,
    token: string,
    body: unknown,
    headers: Headers
  ): Answer => {
    const override = overrides.get(route)
    if (override) return override
    if (route === LOGIN)
      return login(
        server,
        String((body as { email: string }).email).split('@')[0]!,
        headers.get('x-evenfire-session-contract')
      )
    if (route === 'GET /api/v1/desktop/environment') return { status: 503 }
    if (route === RENEW) return server.renew(token)
    if (route === LOGOUT) return server.logout(token)
    if (route === 'GET /api/v1/me') {
      const reply = server.me(token)
      return reply.status === 200
        ? { status: 200, body: meOf((reply.body as { id: string }).id) }
        : reply
    }
    const reply = server.protectedRoute(token, route)
    if (reply.status !== 200) return reply
    if (server.faults.refusingRoutes.has(route)) return { status: 401, body: { error: 'other' } }
    // The exchange answers with the token it was asked with.
    if (route === 'POST /api/v1/me/switch-team')
      return { status: 200, body: { token, team: { ...TEAM, role: 'member' } } }
    if (route === 'GET /api/v1/me/gfs/resources')
      return { status: 200, body: { ok: true, data: { items: [] } } }
    return routes[route]?.(body) ?? { status: 200, body: {} }
  }

  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input))
    const route = `${init.method ?? 'GET'} ${url.pathname}`
    const authorization = new Headers(init.headers).get('authorization') ?? ''
    const token = authorization.replace(/^Bearer /, '')
    const request: SentRequest = { route, origin: url.origin, token, status: null }
    requests.push(request)
    init.signal?.throwIfAborted()
    if (offline) throw new TypeError('fetch failed')
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : null
    if (init.body && typeof init.body !== 'string') await new Response(init.body).arrayBuffer()
    // Judged when it arrives, whatever its answer waits for.
    const issuer = url.origin === new URL(harness.restB).origin ? serverB : server
    const reply = answer(issuer, route, token, body, new Headers(init.headers))
    const index = holds.findIndex(hold => hold.route === route)
    if (index >= 0) {
      const [hold] = holds.splice(index, 1)
      hold!.reached()
      const aborted = new Promise<never>((_, reject) =>
        init.signal?.addEventListener('abort', () => reject(init.signal!.reason))
      )
      if ((await Promise.race([hold!.released, aborted])) === 'network')
        throw new TypeError('fetch failed')
    }
    request.status = reply.status
    const response = new Response(JSON.stringify(reply.body ?? {}), {
      status: reply.status,
      headers: { 'content-type': 'application/json', ...reply.headers },
    })
    Object.defineProperty(response, 'url', { value: url.href })
    return response
  })

  /** Lets everything that needs neither the clock nor a held answer finish. */
  const settle = async () => {
    for (let turn = 0; turn < 12; turn += 1) await new Promise(resolve => setImmediate(resolve))
  }
  const sessionRequests = () => requests.filter(({ token }) => token !== '')
  const routesOf = (from = 0) =>
    sessionRequests()
      .slice(from)
      .map(({ route }) => route)

  return {
    ...harness,
    app,
    internals,
    tokenStore,
    clock,
    sessionClock,
    server,
    serverB,
    renewalStates,
    sessionEnded,
    settle,
    /** What a route answers from now on, whatever the server thinks of the token. */
    overrides,
    requests: sessionRequests,
    count: (route: string, from = 0) => routesOf(from).filter(sent => sent === route).length,
    /** Sign-ins carry no token, so `requests` leaves them out. */
    logins: () => requests.filter(({ route }) => route === LOGIN).length,
    renewals: () => routesOf().filter(route => route === RENEW).length,
    signIn: (userName = 'user-a') => app.passwordLogin(`${userName}@example.test`, 'synthetic'),
    sid: () => claimsOf(internals.sessionToken!).sid,
    /** The sessions of both servers, in the order in which they began, and how each one ended. */
    ends: () =>
      [server, serverB].flatMap(({ rows }) => [...rows.values()].map(row => row.revocationReason)),
    setOffline: (next: boolean) => (offline = next),
    /** Time passes with the app open. */
    async advance(ms: number) {
      const end = clock.monoNow() + ms
      await settle()
      while (clock.fireNextDue(end)) await settle()
      clock.moveTo(end)
      await settle()
    },
    /** The next request to `route` gets its answer on `release`. */
    hold(route: string) {
      let reached!: () => void
      let release!: (outcome: 'network' | null) => void
      const arrival = new Promise<void>(resolve => (reached = resolve))
      const released = new Promise<'network' | null>(resolve => (release = resolve))
      holds.push({ route, reached, released })
      return { reached: arrival, release: (outcome?: 'network') => release(outcome ?? null) }
    },
    /** Holds the commit queue: what is asked for meanwhile waits behind it, in order. */
    holdCommits() {
      let release!: () => void
      const held = new Promise<void>(resolve => (release = resolve))
      void internals.withNativeAuthEnvironmentCommit(() => held)
      return { release }
    },
  }
}

export type AppSession = Awaited<ReturnType<typeof createAppSession>>

export const RENEW = 'POST /api/v1/auth/session/renew'
export const ME = 'GET /api/v1/me'
export const LOGOUT = 'POST /api/v1/auth/logout'
export const LOGIN = 'POST /api/v1/auth/password-login'

/** The message a promise rejects with, or what it resolves to. */
export const outcomeOf = (operation: Promise<unknown>): Promise<unknown> =>
  operation.catch((error: Error) => error.message)

/** `operation`'s outcome, or `blocked` when it is still pending after everything settled. */
export async function settledOutcome(session: AppSession, operation: Promise<unknown>) {
  let outcome: unknown = 'blocked'
  void outcomeOf(operation).then(value => (outcome = value))
  for (let turn = 0; turn < 50 && outcome === 'blocked'; turn += 1) await session.settle()
  return outcome
}
