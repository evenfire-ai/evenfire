import { onTestFinished, vi } from 'vitest'
import type { PendingWorkflowApproval } from '../src/types.js'
import { testLoginResult, testSessionMe, testTeamSwitchResult } from './authTestFixtures.js'
import { testSessionToken } from './sessionTokens.js'

/**
 * external-rest-api behind the global `fetch`, so a test drives the real
 * AuthClient and reads what left the process from the request log.
 *
 * It answers as the real edge does where session identity is concerned:
 * sign-in and `switch-team` mint a new token per call, an earlier token stays
 * valid after a switch, a token is only good at the host that issued it, and
 * `switch-team` and `decide` refuse a user who has no right to them.
 *
 * What it leaves out:
 * - A decision is not recorded: the approval stays listed and can be decided
 *   again, where the real edge then answers 409.
 * - Approvals do not expire, and `decide` validates only the approval id.
 * - Membership is checked at `switch-team` only: a session whose user left its
 *   team afterwards keeps that team.
 * - `/workflows` is always empty, and a stream sends no snapshot by itself.
 *
 * `fetch` is stubbed with `vi.stubGlobal`: the test file owns the matching
 * `vi.unstubAllGlobals()`.
 */

export type FakeTeam = { id: string; name: string }

export type FakePrincipal = {
  id: string
  email: string
  /** The team of the session a sign-in opens; null for a session with no team. */
  homeTeam: FakeTeam | null
  /** Memberships, in the order `/me/teams` lists them. Read per request, so a test may change them. */
  teams: FakeTeam[]
  /** Every pending approval the user may decide, whatever the session's team. */
  approvals: PendingWorkflowApproval[]
}

type TokenSession = {
  principal: FakePrincipal
  team: FakeTeam | null
  /** Origin of the host that issued the token. */
  environment: string
}

export type LoggedRequest<Cause extends string = string> = {
  method: string
  path: string
  /** Origin the request was sent to. */
  host: string
  /** Who the presented token belongs to; null for a missing or unknown token. */
  userId: string | null
  teamId: string | null
  environment: string | null
  cause: Cause | null
  body: unknown
}

export type RouteContext = {
  userId: string
  teamId: string | null
  url: URL
}

export type RouteReply = { status: number; body: unknown }

export type FakeExternalRestOptions<Cause extends string> = {
  principals: FakePrincipal[]
  /** What the test was doing when the request left. */
  cause?: () => Cause | null
  /** Runs at the instant a request leaves, before any hold or gate. */
  onRequest?: (request: LoggedRequest<Cause>) => void
  /** Every answer waits for it, after the request's hold if it has one. */
  gate?: (request: LoggedRequest<Cause>) => Promise<void>
  /** Session-authenticated routes only this test needs, keyed by `METHOD /path`. */
  routes?: Record<string, (context: RouteContext) => RouteReply>
}

type HoldOutcome = { status: number } | null

type Hold<Cause extends string> = {
  matches: (request: LoggedRequest<Cause>) => boolean
  hit: () => void
  released: Promise<HoldOutcome>
}

const LOGIN = 'POST /api/v1/auth/password-login'
const STREAM = 'GET /api/v1/notifications/stream'
const ENVIRONMENT = 'GET /api/v1/desktop/environment'
const DECIDE = /^POST \/api\/v1\/workflow-approvals\/([^/]+)\/decide$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const isApprovalsListing = (request: LoggedRequest) =>
  request.method === 'GET' && request.path === '/api/v1/workflow-approvals'
export const isApprovalDecision = (request: LoggedRequest) =>
  DECIDE.test(`${request.method} ${request.path}`)
export const isWorkflowsListing = (request: LoggedRequest) =>
  request.method === 'GET' && request.path === '/api/v1/workflows'
export const isTeamSwitch = (request: LoggedRequest) =>
  request.method === 'POST' && request.path === '/api/v1/me/switch-team'

export function createFakeExternalRest<Cause extends string = string>(
  options: FakeExternalRestOptions<Cause>
) {
  const sessions = new Map<string, TokenSession>()
  const log: LoggedRequest<Cause>[] = []
  const holds: Hold<Cause>[] = []
  const streams = new Set<{ userId: string; send: (event: unknown) => void; end: () => void }>()
  let minted = 0

  const mint = (principal: FakePrincipal, team: FakeTeam | null, environment: string) => {
    minted += 1
    const token = testSessionToken(`session-${minted}`, {
      userId: principal.id,
      email: principal.email,
    })
    sessions.set(token, { principal, team, environment })
    return token
  }

  const meOf = ({ principal, team }: Pick<TokenSession, 'principal' | 'team'>) =>
    testSessionMe({
      id: principal.id,
      email: principal.email,
      teamId: team?.id ?? null,
      teamName: team?.name ?? null,
      role: team ? 'member' : null,
    })

  const openStream = (userId: string, signal: AbortSignal | null | undefined) => {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const stream = {
          userId,
          send: (event: unknown) =>
            controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`)),
          end: () => {
            if (streams.delete(stream)) controller.close()
          },
        }
        streams.add(stream)
        signal?.addEventListener('abort', () => {
          if (streams.delete(stream)) controller.error(signal.reason)
        })
      },
    })
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'application/x-ndjson' },
    })
  }
  onTestFinished(() => {
    for (const stream of [...streams]) stream.end()
  })

  // external-rest-api/src/routes/desktop.ts, a deployment with no Profile UI.
  const desktopEnvironment = (origin: string): RouteReply => ({
    status: 200,
    body: {
      appName: 'Evenfire',
      externalRestApiBaseUrl: origin,
      rpcProxyBaseUrl: 'https://rpc.example.test',
      profileUiBaseUrl: null,
    },
  })

  const login = (body: unknown, environment: string): RouteReply => {
    const email = String((body as { email?: unknown } | null)?.email ?? '')
    const principal = options.principals.find(candidate => candidate.email === email)
    if (!principal) return { status: 401, body: { error: 'invalid_credentials' } }
    const team = principal.homeTeam
    return {
      status: 200,
      body: testLoginResult(mint(principal, team, environment), meOf({ principal, team })),
    }
  }

  // control-api/src/routes/external/decisions.routes.ts and
  // control-api/src/middleware/approvalDecisionAccess.ts, for a decision that
  // starts no workflow run.
  const decide = (approvalId: string, principal: FakePrincipal): RouteReply => {
    if (!UUID.test(approvalId)) {
      return { status: 400, body: { error: 'Invalid approval id format' } }
    }
    const canDecide = (candidate: FakePrincipal) =>
      candidate.approvals.some(approval => approval.id === approvalId)
    if (canDecide(principal)) return { status: 200, body: { ok: true } }
    return options.principals.some(canDecide)
      ? { status: 403, body: { error: 'Forbidden' } }
      : { status: 404, body: { error: 'Not found' } }
  }

  // external-rest-api/src/routes/me.ts
  const switchTeam = (teamId: string, { principal, environment }: TokenSession): RouteReply => {
    if (!teamId) return { status: 400, body: { error: 'teamId is required' } }
    const team = principal.teams.find(candidate => candidate.id === teamId)
    if (!team) return { status: 403, body: { error: 'You are not a member of this team' } }
    const switched = testTeamSwitchResult(team.id, mint(principal, team, environment))
    return { status: 200, body: { ...switched, team: { ...switched.team, name: team.name } } }
  }

  // The edge (external-rest-api/src/routes/userApprovalDecisions.ts) refuses a
  // bad limit; control-api clamps a good one.
  const listApprovals = (rawLimit: string, { approvals }: FakePrincipal): RouteReply => {
    const limit = rawLimit ? Number(rawLimit) : 20
    if (!Number.isFinite(limit) || limit <= 0) {
      return { status: 400, body: { error: 'limit must be a positive number' } }
    }
    const newestFirst = [...approvals].sort(
      (left, right) => Date.parse(right.requestedAt) - Date.parse(left.requestedAt)
    )
    const clamped = Math.max(1, Math.min(50, Math.floor(limit)))
    return { status: 200, body: { items: newestFirst.slice(0, clamped) } }
  }

  const answer = (route: string, url: URL, body: unknown, session: TokenSession): RouteReply => {
    const { principal, team } = session
    const extra = options.routes?.[route]
    if (extra) return extra({ userId: principal.id, teamId: team?.id ?? null, url })
    const approvalId = DECIDE.exec(route)?.[1]
    if (approvalId) return decide(decodeURIComponent(approvalId), principal)
    switch (route) {
      case 'GET /api/v1/me':
        return { status: 200, body: meOf(session) }
      case 'GET /api/v1/me/teams':
        return {
          status: 200,
          body: {
            currentTeamId: team?.id ?? '',
            items: principal.teams.map(({ id, name }) => ({ id, name, role: 'member' })),
          },
        }
      case 'POST /api/v1/me/switch-team':
        return switchTeam(
          String((body as { teamId?: unknown } | null)?.teamId ?? '').trim(),
          session
        )
      case 'GET /api/v1/workflow-approvals':
        return listApprovals((url.searchParams.get('limit') ?? '').trim(), principal)
      case 'GET /api/v1/workflows':
        return { status: 200, body: { items: [] } }
      default:
        return { status: 404, body: { error: `unrouted ${route}` } }
    }
  }

  const json = ({ status, body }: RouteReply) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })

  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    const route = `${method} ${url.pathname}`
    const token = (new Headers(init?.headers).get('authorization') ?? '').replace(/^Bearer /, '')
    const session = sessions.get(token) ?? null
    const body: unknown = init?.body ? JSON.parse(String(init.body)) : null
    const request: LoggedRequest<Cause> = {
      method,
      path: url.pathname,
      host: url.origin,
      userId: session?.principal.id ?? null,
      teamId: session?.team?.id ?? null,
      environment: session?.environment ?? null,
      cause: options.cause?.() ?? null,
      body,
    }
    log.push(request)
    options.onRequest?.(request)

    const holdIndex = holds.findIndex(hold => hold.matches(request))
    let outcome: HoldOutcome = null
    if (holdIndex >= 0) {
      const [hold] = holds.splice(holdIndex, 1)
      hold!.hit()
      outcome = await hold!.released
    }
    await options.gate?.(request)

    if (outcome) return json({ status: outcome.status, body: { error: 'held_request_failed' } })
    if (route === LOGIN) return json(login(body, url.origin))
    if (route === ENVIRONMENT) return json(desktopEnvironment(url.origin))
    if (!session || session.environment !== url.origin) {
      return json({ status: 401, body: { error: 'Unauthorized' } })
    }
    if (route === STREAM) return openStream(session.principal.id, init?.signal)
    return json(answer(route, url, body, session))
  })

  return {
    log,
    mint,
    /**
     * The next request matching `matches` waits for `release()`. It then gets
     * its normal answer, or the given HTTP status: a logout makes no request,
     * so the fake cannot tell by itself that a session was revoked.
     */
    hold(matches: (request: LoggedRequest<Cause>) => boolean) {
      let release!: (outcome: HoldOutcome) => void
      let hit!: () => void
      const reached = new Promise<void>(resolve => {
        hit = resolve
      })
      const released = new Promise<HoldOutcome>(resolve => {
        release = resolve
      })
      holds.push({ matches, hit, released })
      return {
        reached,
        release: (failure?: { status: number }) => release(failure ?? null),
      }
    },
    /** Sends one event down every notification stream the user has open. */
    notify(userId: string, event: unknown) {
      const open = [...streams].filter(stream => stream.userId === userId)
      if (open.length === 0) throw new Error(`no notification stream is open for ${userId}`)
      for (const stream of open) stream.send(event)
    },
  }
}

export type FakeExternalRest<Cause extends string = string> = ReturnType<
  typeof createFakeExternalRest<Cause>
>
