/**
 * The session catalog read against the team queue of main. A transient team
 * hop (`runWithTeamContext` to another team: workflows, RPC tokens of another
 * team's hosts) installs that team's session token
 * between two `switch-team` calls without any change the renderer can see.
 * control-api filters a catalog page by the token's team, so a read that
 * leaves inside the hop lists the other team's sessions, and a tail cursor
 * (hashed with the team) is refused.
 *
 * Only `fetch` is faked (`createFakeExternalRest`): AppService and AuthClient
 * are real. This file adds the catalog route: its pages come from the
 * contract's `buildSessionCatalogPage`, and a cursor is checked with the
 * contract's `decodeSessionCatalogCursor` against the token's team, as
 * control-api's read service does.
 *
 * Invariants:
 * - S-T1: every catalog request carries a token of the session's deliberate
 *   team at that instant (the last team fixed by sign-in or a deliberate
 *   switch, or the target of a deliberate switch in flight).
 * - K-T1: no `switch-team` call is caused by a catalog read, nor by a listing of
 *   workflow approvals.
 *
 * Seed: CATALOG_HOP_MODEL_SEED, runs: CATALOG_HOP_MODEL_RUNS.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fc, { type Scheduler } from 'fast-check'
import { AsyncLocalStorage } from 'node:async_hooks'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  type SessionCatalogDbRow,
  buildSessionCatalogPage,
  decodeSessionCatalogCursor,
} from '@clerum/session-catalog-contract'
import { testSessionMe } from '../../testSupport/authTestFixtures.js'
import {
  type FakeExternalRest,
  type FakePrincipal,
  type FakeTeam,
  type LoggedRequest,
  type RouteContext,
  type RouteReply,
  createFakeExternalRest,
  isTeamSwitch,
  isWorkflowsListing,
} from '../../testSupport/fakeExternalRest.js'
import { AppService } from '../appService.js'
import { config } from '../config.js'
import type { CatalogSessionsPage, CatalogSessionsQuery } from '../types.js'

vi.mock('../chatStoreBinding.js', () => ({
  bindChatStoreForUser: vi.fn(),
  getChatStore: vi.fn(),
  unbindChatStore: vi.fn(),
}))

const RUNS = Number(process.env.CATALOG_HOP_MODEL_RUNS ?? 100)
const SEED = Number(process.env.CATALOG_HOP_MODEL_SEED ?? 16_101)

const USER_ID = '0b9f6a4e-6d1c-4c3e-9a51-2f0d3c8e7a10'
// control-api only scopes a cursor by a team id that is a UUID.
const TEAM_A = '11111111-1111-4111-8111-111111111111'
const TEAM_B = '22222222-2222-4222-8222-222222222222'
const TEAM_C = '33333333-3333-4333-8333-333333333333'
const TEAM_NAMES: Record<string, string> = { [TEAM_A]: 'a', [TEAM_B]: 'b', [TEAM_C]: 'c' }
const teamsOf = (...ids: string[]): FakeTeam[] => ids.map(id => ({ id, name: TEAM_NAMES[id]! }))

type Cause = 'catalog' | 'approvals' | 'workflows' | 'deliberate' | 'logout'
const causes = new AsyncLocalStorage<Cause>()
const causedBy = <T>(cause: Cause, operation: () => Promise<T>) => causes.run(cause, operation)

function catalogRow(chatId: string, at: number): SessionCatalogDbRow {
  return {
    hostRef: 'agent-a',
    chatId,
    title: chatId,
    lastActivityAt: at,
    turnCount: 1,
    messageCount: 2,
    state: 'idle',
    activeTaskId: null,
    pendingApproval: false,
  }
}

const CATALOG_ROWS = [
  catalogRow('chat-1', Date.UTC(2026, 11, 1, 12)),
  catalogRow('chat-2', Date.UTC(2026, 11, 1, 11)),
  catalogRow('chat-3', Date.UTC(2026, 11, 1, 10)),
]

/** The cursor control-api issues for team `teamId` after the first row. */
function cursorFor(teamId: string): string {
  const page = buildSessionCatalogPage(CATALOG_ROWS.slice(0, 2), {
    userId: USER_ID,
    teamId,
    agent: null,
    limit: 1,
  })
  if (!page.nextCursor) throw new Error('the contract issued no cursor')
  return page.nextCursor
}

const CATALOG_PATH = '/api/v1/me/sessions'

function catalogRoute({ userId, teamId, url }: RouteContext): RouteReply {
  const limit = Number(url.searchParams.get('limit') ?? 50)
  const cursor = url.searchParams.get('cursor')
  const query = { userId, teamId, agent: null }
  let rows = CATALOG_ROWS
  if (cursor !== null) {
    const position = decodeSessionCatalogCursor(cursor, query)
    if (!position.ok) return { status: 400, body: { error: 'invalid_cursor' } }
    rows = rows.filter(row => row.lastActivityAt < position.t)
  }
  return {
    status: 200,
    body: buildSessionCatalogPage(rows.slice(0, limit + 1), { ...query, limit }),
  }
}

type FakeRest = { rest: FakeExternalRest<Cause>; user: FakePrincipal }

/** One user, a member of `teams`, whose session starts on team A. */
function createFakeRest(
  teams: string[],
  model: {
    gate?: (request: LoggedRequest<Cause>) => Promise<void>
    onRequest?: (request: LoggedRequest<Cause>) => void
  } = {}
): FakeRest {
  const user: FakePrincipal = {
    id: USER_ID,
    email: 'user-a@example.test',
    homeTeam: teamsOf(TEAM_A)[0]!,
    teams: teamsOf(...teams),
    approvals: [],
  }
  const rest = createFakeExternalRest<Cause>({
    principals: [user],
    cause: () => causes.getStore() ?? null,
    routes: { [`GET ${CATALOG_PATH}`]: catalogRoute },
    ...model,
  })
  return { rest, user }
}

const catalogTeams = ({ rest }: FakeRest) =>
  rest.log.filter(request => request.path === CATALOG_PATH).map(request => request.teamId)

const switches = ({ rest }: FakeRest) =>
  rest.log.filter(isTeamSwitch).map(request => ({
    from: request.teamId ?? '?',
    to: (request.body as { teamId: string }).teamId,
    cause: request.cause,
  }))

const workflowsOfTeam = (teamId: string) => (request: LoggedRequest) =>
  isWorkflowsListing(request) && request.teamId === teamId

type ServiceInternals = {
  sessionToken: string | null
  me: unknown
  tokenStore: unknown
  desktopGfsUploadStatePath: () => Promise<string>
  activateGfsAuthScope: () => void
}

let stateDir: string

beforeEach(async () => {
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'catalog-team-hop-'))
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await fs.rm(stateDir, { recursive: true, force: true })
})

/** Signed in on team A, as a completed sign-in leaves the session. */
function signedIn({ rest, user }: FakeRest): AppService {
  const service = new AppService()
  const internals = service as unknown as ServiceInternals
  internals.tokenStore = {
    setSessionToken: vi.fn().mockResolvedValue(undefined),
    clearSessionToken: vi.fn().mockResolvedValue(undefined),
    getSessionToken: vi.fn().mockResolvedValue(null),
  }
  internals.desktopGfsUploadStatePath = async () => path.join(stateDir, 'gfs-upload-sessions.json')
  internals.sessionToken = rest.mint(
    user,
    user.homeTeam,
    new URL(config.externalRestApiBaseUrl).origin
  )
  internals.me = testSessionMe({ id: USER_ID, teamId: TEAM_A, teamName: 'a' })
  internals.activateGfsAuthScope()
  return service
}

const readCatalog = (service: AppService, query: CatalogSessionsQuery = { limit: 2 }) =>
  causedBy('catalog', () => service.listCatalogSessions(query))
const listWorkflows = (service: AppService) => causedBy('workflows', () => service.listWorkflows())

async function ticks(ms = 20) {
  await new Promise(resolve => setTimeout(resolve, ms))
}

describe('the catalog read across a transient team hop', () => {
  it('S-16-1a: a head asked during a hop waits for it and leaves with the home team token', async () => {
    const fake = createFakeRest([TEAM_A, TEAM_B])
    const service = signedIn(fake)
    // The workflows of team B are listed inside the hop, between the two switches.
    const inHop = fake.rest.hold(workflowsOfTeam(TEAM_B))
    const workflows = listWorkflows(service)
    await inHop.reached

    const read = readCatalog(service)
    await ticks()
    const sentDuringHop = catalogTeams(fake).length

    inHop.release()
    const page = await read
    await workflows

    expect(sentDuringHop).toBe(0)
    // Liveness witness: the hop really went to team B and back.
    expect(switches(fake).map(s => `${TEAM_NAMES[s.from]}->${TEAM_NAMES[s.to]}`)).toEqual([
      'a->b',
      'b->a',
    ])
    expect(catalogTeams(fake)).toEqual([TEAM_A])
    expect(page.items.map(item => item.chatId)).toEqual(['chat-1', 'chat-2'])
  })

  it('S-16-1b: a tail asked during a hop keeps its cursor valid', async () => {
    const fake = createFakeRest([TEAM_A, TEAM_B])
    const service = signedIn(fake)
    const inHop = fake.rest.hold(workflowsOfTeam(TEAM_B))
    const workflows = listWorkflows(service)
    await inHop.reached

    const tail = readCatalog(service, { limit: 2, cursor: cursorFor(TEAM_A) })
    await ticks()
    inHop.release()
    const page = await tail
    await workflows

    expect(catalogTeams(fake)).toEqual([TEAM_A])
    expect(page.items.map(item => item.chatId)).toEqual(['chat-2', 'chat-3'])
  })

  it('S-16-1c: a read waiting for the queue when the user logs out fails without a request', async () => {
    const fake = createFakeRest([TEAM_A])
    const service = signedIn(fake)
    // Team A's own workflows hold the queue without the auth lock, so the
    // logout can finish while the read still waits.
    const queued = fake.rest.hold(isWorkflowsListing)
    const workflows = listWorkflows(service)
    await queued.reached

    const read = readCatalog(service)
    await causedBy('logout', () => service.logout())
    queued.release()
    const outcome = await read.then(
      () => 'resolved',
      (error: Error) => error.message
    )
    // The workflow listing belongs to the session that ended, so it rejects.
    await workflows.catch(() => undefined)

    // Liveness witness: the logout ran to the end.
    expect((service as unknown as ServiceInternals).sessionToken).toBeNull()
    expect(outcome).toBe('Not authenticated')
    expect(catalogTeams(fake)).toEqual([])
  })

  it('S-16-1d: a deliberate switch while the read waits costs no switch of the read', async () => {
    const fake = createFakeRest([TEAM_A])
    const service = signedIn(fake)
    const queued = fake.rest.hold(isWorkflowsListing)
    const workflows = listWorkflows(service)
    await queued.reached

    const read = readCatalog(service)
    // The listing in flight read its teams before the user joined team C.
    fake.user.teams = teamsOf(TEAM_A, TEAM_C)
    await causedBy('deliberate', () => service.switchTeam(TEAM_C))
    queued.release()
    await read
    await workflows

    expect(switches(fake).map(s => s.cause)).toEqual(['deliberate'])
    expect(catalogTeams(fake)).toEqual([TEAM_C])
  })

  it('S-16-1d: a hop queued after the read was asked does not delay it', async () => {
    const fake = createFakeRest([TEAM_A])
    const service = signedIn(fake)
    const first = fake.rest.hold(isWorkflowsListing)
    const before = listWorkflows(service)
    await first.reached

    const read = readCatalog(service)
    // Queued after the read: workflows over A and B hop to B.
    fake.user.teams = teamsOf(TEAM_A, TEAM_B)
    const later = fake.rest.hold(workflowsOfTeam(TEAM_B))
    const after = listWorkflows(service)
    await ticks()

    first.release()
    await read
    const sessionsWhileLaterHopWaits = catalogTeams(fake)
    await later.reached
    later.release()
    await Promise.all([before, after])

    expect(sessionsWhileLaterHopWaits).toEqual([TEAM_A])
    // Liveness witness: the later hop did run.
    expect(switches(fake).map(s => `${TEAM_NAMES[s.to]}`)).toEqual(['b', 'a'])
  })
})

// ─── Model ───────────────────────────────────────────────────────────────────

type Real = {
  service: AppService
  fake: FakeRest
  scheduler: Scheduler
  /** The session's deliberate team, as sign-in and deliberate switches fix it. */
  deliberate: string
  /** Targets of deliberate switches not yet resolved. */
  switching: Set<string>
  loggedOut: boolean
  pending: Array<{ promise: Promise<unknown>; settled: boolean }>
  violations: string[]
}
type Model = Record<string, never>

const tally = new Map<string, number>()
const count = (what: string) => tally.set(what, (tally.get(what) ?? 0) + 1)

function track(real: Real, promise: Promise<unknown>, onSettled?: (ok: boolean) => void) {
  const entry = { promise, settled: false }
  real.pending.push(entry)
  promise.then(
    () => {
      entry.settled = true
      onSettled?.(true)
    },
    () => {
      entry.settled = true
      onSettled?.(false)
    }
  )
}

type Settle = 'none' | 'one' | 'all'
const settleArb = fc.constantFrom<Settle>('none', 'none', 'one', 'all')

abstract class Step implements fc.AsyncCommand<Model, Real> {
  constructor(readonly after: Settle) {}
  check() {
    return true
  }
  abstract start(real: Real): void
  abstract label(): string
  async run(_model: Model, real: Real) {
    this.start(real)
    await ticks(0)
    if (this.after === 'one' && real.scheduler.count() > 0) await real.scheduler.waitOne()
    if (this.after === 'all') await real.scheduler.waitAll()
  }
  toString() {
    return `${this.label()}·${this.after}`
  }
}

class Approvals extends Step {
  label() {
    return 'approvals'
  }
  start(real: Real) {
    track(
      real,
      causedBy('approvals', () => real.service.listPendingWorkflowApprovals()),
      ok => count(ok ? 'approvals ok' : 'approvals failed')
    )
  }
}

class Workflows extends Step {
  label() {
    return 'workflows'
  }
  start(real: Real) {
    track(real, listWorkflows(real.service))
  }
}

class CatalogHead extends Step {
  label() {
    return 'head'
  }
  start(real: Real) {
    track(real, readCatalog(real.service), ok => count(ok ? 'catalog ok' : 'catalog failed'))
  }
}

class CatalogTail extends Step {
  label() {
    return 'tail'
  }
  start(real: Real) {
    // Issued for the team the renderer sees now, as the feed's cursor would be.
    const read: Promise<CatalogSessionsPage> = readCatalog(real.service, {
      limit: 2,
      cursor: cursorFor(real.deliberate),
    })
    track(real, read)
  }
}

class DeliberateSwitch extends Step {
  constructor(
    readonly team: string,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `switch(${TEAM_NAMES[this.team]})`
  }
  start(real: Real) {
    const team = this.team
    real.switching.add(team)
    track(
      real,
      causedBy('deliberate', () => real.service.switchTeam(team)),
      ok => {
        real.switching.delete(team)
        if (ok) real.deliberate = team
      }
    )
  }
}

class Logout extends Step {
  label() {
    return 'logout'
  }
  start(real: Real) {
    track(
      real,
      causedBy('logout', () => real.service.logout()),
      ok => {
        if (ok) real.loggedOut = true
      }
    )
  }
}

const teamArb = fc.constantFrom(TEAM_A, TEAM_B, TEAM_C)
const commandArbs: Array<fc.Arbitrary<fc.AsyncCommand<Model, Real>>> = [
  settleArb.map(s => new Approvals(s)),
  settleArb.map(s => new Workflows(s)),
  settleArb.map(s => new Workflows(s)),
  settleArb.map(s => new CatalogHead(s)),
  settleArb.map(s => new CatalogHead(s)),
  settleArb.map(s => new CatalogTail(s)),
  fc.tuple(teamArb, settleArb).map(([team, s]) => new DeliberateSwitch(team, s)),
  fc.constantFrom<Settle>('none', 'all').map(s => new Logout(s)),
]

async function drainAll(real: Real) {
  for (let round = 0; round < 200; round += 1) {
    await ticks(0)
    if (real.scheduler.count() > 0) {
      await real.scheduler.waitAll()
      continue
    }
    if (real.pending.every(entry => entry.settled)) return
    await ticks(5)
  }
  throw new Error('operations still pending after the scheduler drained')
}

async function runModel(seed: number, numRuns: number, replayPath?: string) {
  await fc.assert(
    fc.asyncProperty(
      fc.scheduler(),
      fc.commands(commandArbs, { maxCommands: 14 }),
      async (scheduler, commands) => {
        const real: Real = {
          service: undefined as unknown as AppService,
          fake: undefined as unknown as FakeRest,
          scheduler,
          deliberate: TEAM_A,
          switching: new Set(),
          loggedOut: false,
          pending: [],
          violations: [],
        }
        const onCatalogRequest = (teamId: string | null) => {
          count('catalog request')
          if (real.loggedOut) {
            real.violations.push('S-T1: a catalog request left after the logout ended')
            return
          }
          const allowed = new Set([real.deliberate, ...real.switching])
          if (teamId === null || !allowed.has(teamId)) {
            real.violations.push(
              `S-T1: catalog request with a token of ${teamId ? TEAM_NAMES[teamId] : 'no team'}` +
                ` (deliberate ${[...allowed].map(t => TEAM_NAMES[t]).join('/')})`
            )
          }
        }
        real.fake = createFakeRest([TEAM_A, TEAM_B, TEAM_C], {
          gate: ({ method, path: route, teamId }) =>
            scheduler.schedule(
              Promise.resolve(),
              `${method} ${route} ${teamId ? TEAM_NAMES[teamId] : '-'}`
            ),
          onRequest: request => {
            if (request.path === CATALOG_PATH) onCatalogRequest(request.teamId)
          },
        })
        real.service = signedIn(real.fake)
        await fc.asyncModelRun(() => ({ model: {}, real }), commands)
        await drainAll(real)
        for (const cause of ['catalog', 'approvals'] as const) {
          const caused = switches(real.fake).filter(s => s.cause === cause).length
          if (caused > 0) {
            real.violations.push(`K-T1: ${caused} switch-team calls caused by a read of ${cause}`)
          }
        }
        for (const s of switches(real.fake)) count(`switch by ${s.cause}`)
        expect(real.violations, `${commands.toString()}`).toEqual([])
      }
    ),
    { seed, numRuns, ...(replayPath ? { path: replayPath } : {}), endOnFailure: true }
  )
}

describe('catalog reads and team hops — reference model', () => {
  it('every catalog request carries the deliberate team token and causes no switch', async () => {
    tally.clear()
    await runModel(SEED, RUNS, process.env.CATALOG_HOP_MODEL_PATH)
    // Liveness witnesses: hops happened, and catalog reads went out among them.
    expect(tally.get('switch by workflows') ?? 0).toBeGreaterThan(0)
    expect(tally.get('switch by deliberate') ?? 0).toBeGreaterThan(0)
    expect(tally.get('catalog request') ?? 0).toBeGreaterThan(0)
    expect(tally.get('approvals ok') ?? 0).toBeGreaterThan(0)
  }, 120_000)
})
