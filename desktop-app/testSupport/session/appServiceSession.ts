import { vi } from 'vitest'
import type { AppService } from '../../src/appService.js'
import type { GfsWatchClientDeps } from '../../src/gfs/watchClient.js'
import type { SessionRenewalState } from '../../src/types.js'
import { createNativeCommitTestHarness } from '../appService.nativeCommitTestHarness.js'
import { testSessionMe } from '../authTestFixtures.js'
import { signV1SessionToken } from '../gfsWatch/sessionTokens.js'
import { sessionUuid } from '../sessionTokens.js'
import { FakeSessionServer, type Reply, claimsOf } from './fakeSessionServer.js'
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
  readDesktopGfsUploadState(): Promise<unknown>
  withNativeAuthEnvironmentCommit<T>(operation: () => Promise<T>): Promise<T>
}

export const TEAM = { id: '11111111-1111-4111-8111-111111111111', name: 'Team A' }
export const OTHER_TEAM = { id: '22222222-2222-4222-8222-222222222222', name: 'Team B' }
/** Any later than this after it was issued, and the server refuses the token. */
export const TOKEN_LIFE_MS = 60 * 60_000 + 5_000
/** When main renews a token that is in use. */
export const RENEWAL_AT_MS = 54 * 60_000

export type AppSessionOptions = {
  /** Session-authenticated routes only this test needs, keyed by `METHOD /path`. */
  routes?: Record<string, (body: unknown) => Answer>
  /** `V1`: the server issues V1 sessions, as it does until sign-in asks for the others. */
  version?: 'V1' | 'V2'
  watchFetch?: GfsWatchClientDeps['fetch']
}

export async function createAppSession({
  routes = {},
  version = 'V2',
  watchFetch,
}: AppSessionOptions = {}) {
  const clock = new SimClock(Date.now())
  const server = new FakeSessionServer(() => clock.serverNow())
  const requests: SentRequest[] = []
  const holds: Hold[] = []
  const renewalStates: SessionRenewalState[] = []
  const overrides = new Map<string, Answer>()
  const sessionCleared = vi.fn()
  const v1 = new Map<string, { userName: string; ended: boolean }>()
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
      onSessionCleared: sessionCleared,
      onSessionRenewalChanged: state => renewalStates.push(state),
      ...(watchFetch
        ? { gfsWatch: { fetch: watchFetch, clock: sessionClock, random: () => 0 } }
        : {}),
    },
  })
  const app = harness.service as unknown as AppService
  const internals = harness.service as unknown as AppSessionInternals
  const { tokenStore } = harness.service

  const meOf = (userId: string) =>
    testSessionMe({ id: userId, teamId: null, teamName: null, role: null })
  const v1Reply = (token: string): Reply => {
    const session = v1.get(token)
    const status = session && !session.ended ? 200 : 401
    const id = session ? sessionUuid(session.userName) : ''
    return { status, body: status === 200 ? { id } : { error: 'Unauthorized' }, headers: {} }
  }
  const login = (userName: string): Answer => {
    if (version === 'V2') {
      const { status, body } = server.login(userName)
      const { token } = body as { token?: string }
      return { status, body: token ? { token, me: meOf(sessionUuid(userName)) } : body }
    }
    const token = signV1SessionToken({ userId: sessionUuid(userName), authGeneration: 1 })
    v1.set(token, { userName, ended: false })
    return { status: 200, body: { token, me: meOf(sessionUuid(userName)) } }
  }

  const answer = (route: string, token: string, body: unknown): Answer => {
    const override = overrides.get(route)
    if (override) return override
    if (route === 'POST /api/v1/auth/password-login')
      return login(String((body as { email: string }).email).split('@')[0]!)
    if (route === 'GET /api/v1/desktop/environment') return { status: 503 }
    const isV1 = v1.has(token)
    if (route === 'POST /api/v1/auth/session/renew')
      return isV1 ? { status: 401 } : server.renew(token)
    if (route === 'GET /api/v1/me') {
      const reply = isV1 ? v1Reply(token) : server.me(token)
      return reply.status === 200
        ? { status: 200, body: meOf((reply.body as { id: string }).id) }
        : reply
    }
    const reply = isV1 ? v1Reply(token) : server.protectedRoute(token, route)
    if (reply.status !== 200) return reply
    if (server.faults.refusingRoutes.has(route)) return { status: 401, body: { error: 'other' } }
    // The exchange of a V2 session answers with the token it was asked with.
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
    const reply = answer(route, token, body)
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
    server,
    renewalStates,
    sessionCleared,
    settle,
    /** What a route answers from now on, whatever the server thinks of the token. */
    overrides,
    requests: sessionRequests,
    count: (route: string, from = 0) => routesOf(from).filter(sent => sent === route).length,
    renewals: () => routesOf().filter(route => route === RENEW).length,
    signIn: (userName = 'user-a') => app.passwordLogin(`${userName}@example.test`, 'synthetic'),
    sid: () => claimsOf(internals.sessionToken!).sid,
    endV1Sessions: () => v1.forEach(session => (session.ended = true)),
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
