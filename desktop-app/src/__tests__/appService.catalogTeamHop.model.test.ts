/**
 * The session catalog read against the team queue of main. A transient team
 * hop (`runWithTeamContext` to another team: workflow approvals, workflows,
 * RPC tokens of another team's hosts) installs that team's session token
 * between two `switch-team` calls without any change the renderer can see.
 * control-api filters a catalog page by the token's team, so a read that
 * leaves inside the hop lists the other team's sessions, and a tail cursor
 * (hashed with the team) is refused.
 *
 * Only `fetch` is faked: AppService and AuthClient are real. The fake answers
 * as external-rest-api does: `switch-team` mints a new token per call
 * (`testTeamSwitchResult`, the shape of external-rest-api's `switchTeam`),
 * catalog pages come from the contract's `buildSessionCatalogPage`, and a
 * cursor is checked with the contract's `decodeSessionCatalogCursor` against
 * the token's team, as control-api's read service does.
 *
 * Invariants:
 * - S-T1: every catalog request carries a token of the session's deliberate
 *   team at that instant (the last team fixed by sign-in or a deliberate
 *   switch, or the target of a deliberate switch in flight).
 * - K-T1: no `switch-team` call is caused by a catalog read.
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
import { testSessionMe, testTeamSwitchResult } from '../../testSupport/authTestFixtures.js'
import { AppService } from '../appService.js'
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

type Cause = 'catalog' | 'approvals' | 'workflows' | 'deliberate' | 'logout'
const causes = new AsyncLocalStorage<Cause>()

type FakeRequest = { method: string; path: string; teamId: string | null; cause: Cause | null }
type Hold = { matches: (req: FakeRequest) => boolean; hit: () => void; released: Promise<void> }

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

/** A stand-in for external-rest-api behind the real AuthClient. */
function createFakeRest(gate: (label: string) => Promise<void>) {
  const tokenTeam = new Map<string, string>()
  let minted = 0
  const mint = (teamId: string) => {
    minted += 1
    const token = `fixture-session-${TEAM_NAMES[teamId]}-${minted}`
    tokenTeam.set(token, teamId)
    return token
  }
  const holds: Hold[] = []
  const fake = {
    teams: [TEAM_A, TEAM_B, TEAM_C],
    switches: [] as Array<{ from: string; to: string; cause: Cause | null }>,
    sessions: [] as Array<{ token: string; teamId: string | null; cause: Cause | null }>,
    /** Checked at the instant a catalog request leaves (S-T1). */
    onCatalogRequest: (_teamId: string | null) => {},
    mint,
    teamOf: (token: string) => tokenTeam.get(token) ?? null,
    /** The next request matching `matches` waits for `release()`. */
    hold(matches: (req: FakeRequest) => boolean) {
      let release!: () => void
      let hit!: () => void
      const reached = new Promise<void>(resolve => {
        hit = resolve
      })
      const released = new Promise<void>(resolve => {
        release = resolve
      })
      holds.push({ matches, hit, released })
      return { reached, release }
    },
  }

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })

  const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const method = String(init?.method ?? 'GET')
    const headers = (init?.headers ?? {}) as Record<string, string>
    const token = String(headers.authorization ?? headers.Authorization ?? '').replace(
      /^Bearer /,
      ''
    )
    const teamId = tokenTeam.get(token) ?? null
    const cause = causes.getStore() ?? null
    const req: FakeRequest = { method, path: url.pathname, teamId, cause }
    const known = [
      '/api/v1/me',
      '/api/v1/me/switch-team',
      '/api/v1/me/teams',
      '/api/v1/me/sessions',
      '/api/v1/workflow-approvals',
      '/api/v1/workflows',
    ]
    if (!known.includes(url.pathname)) {
      return json(404, { error: `unrouted ${url.pathname}` })
    }
    if (url.pathname === '/api/v1/me/sessions') {
      fake.sessions.push({ token, teamId, cause })
      fake.onCatalogRequest(teamId)
    }
    let switchTarget: string | null = null
    if (url.pathname === '/api/v1/me/switch-team') {
      switchTarget = String((JSON.parse(String(init?.body)) as { teamId?: unknown }).teamId)
      fake.switches.push({ from: teamId ?? '?', to: switchTarget, cause })
    }
    const holdIndex = holds.findIndex(hold => hold.matches(req))
    if (holdIndex >= 0) {
      const [hold] = holds.splice(holdIndex, 1)
      hold!.hit()
      await hold!.released
    }
    await gate(`${method} ${url.pathname} ${teamId ? TEAM_NAMES[teamId] : '-'}`)
    if (!teamId) return json(401, { error: 'invalid_session' })
    switch (url.pathname) {
      case '/api/v1/me':
        return json(200, testSessionMe({ id: USER_ID, teamId, teamName: TEAM_NAMES[teamId] }))
      case '/api/v1/me/switch-team':
        return json(200, testTeamSwitchResult(switchTarget!, mint(switchTarget!)))
      case '/api/v1/me/teams':
        return json(200, {
          currentTeamId: teamId,
          items: fake.teams.map(id => ({ id, name: TEAM_NAMES[id], role: 'member' })),
        })
      case '/api/v1/workflow-approvals':
      case '/api/v1/workflows':
        return json(200, { items: [] })
      default: {
        const limit = Number(url.searchParams.get('limit') ?? 50)
        const cursor = url.searchParams.get('cursor')
        const query = { userId: USER_ID, teamId, agent: null }
        let rows = CATALOG_ROWS
        if (cursor !== null) {
          const position = decodeSessionCatalogCursor(cursor, query)
          if (!position.ok) return json(400, { error: 'invalid_cursor' })
          rows = rows.filter(row => row.lastActivityAt < position.t)
        }
        return json(200, buildSessionCatalogPage(rows.slice(0, limit + 1), { ...query, limit }))
      }
    }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fake
}

type FakeRest = ReturnType<typeof createFakeRest>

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
function signedIn(fake: FakeRest): AppService {
  const service = new AppService()
  const internals = service as unknown as ServiceInternals
  internals.tokenStore = {
    setSessionToken: vi.fn().mockResolvedValue(undefined),
    clearSessionToken: vi.fn().mockResolvedValue(undefined),
    getSessionToken: vi.fn().mockResolvedValue(null),
  }
  internals.desktopGfsUploadStatePath = async () => path.join(stateDir, 'gfs-upload-sessions.json')
  internals.sessionToken = fake.mint(TEAM_A)
  internals.me = testSessionMe({ id: USER_ID, teamId: TEAM_A, teamName: 'a' })
  internals.activateGfsAuthScope()
  return service
}

const readCatalog = (service: AppService, query: CatalogSessionsQuery = { limit: 2 }) =>
  causes.run('catalog', () => service.listCatalogSessions(query))
const listApprovals = (service: AppService) =>
  causes.run('approvals', () => service.listPendingWorkflowApprovals())

async function ticks(ms = 20) {
  await new Promise(resolve => setTimeout(resolve, ms))
}

const ungated = () => Promise.resolve()

describe('the catalog read across a transient team hop', () => {
  it('S-16-1a: a head asked during a hop waits for it and leaves with the home team token', async () => {
    const fake = createFakeRest(ungated)
    fake.teams = [TEAM_A, TEAM_B]
    const service = signedIn(fake)
    // The approvals of team B run inside the hop, between the two switches.
    const inHop = fake.hold(
      req => req.path === '/api/v1/workflow-approvals' && req.teamId === TEAM_B
    )
    const approvals = listApprovals(service)
    await inHop.reached

    const read = readCatalog(service)
    await ticks()
    const sentDuringHop = fake.sessions.length

    inHop.release()
    const page = await read
    await approvals

    expect(sentDuringHop).toBe(0)
    // Liveness witness: the hop really went to team B and back.
    expect(fake.switches.map(s => `${TEAM_NAMES[s.from]}->${TEAM_NAMES[s.to]}`)).toEqual([
      'a->b',
      'b->a',
    ])
    expect(fake.sessions.map(s => s.teamId)).toEqual([TEAM_A])
    expect(page.items.map(item => item.chatId)).toEqual(['chat-1', 'chat-2'])
  })

  it('S-16-1b: a tail asked during a hop keeps its cursor valid', async () => {
    const fake = createFakeRest(ungated)
    fake.teams = [TEAM_A, TEAM_B]
    const service = signedIn(fake)
    const inHop = fake.hold(
      req => req.path === '/api/v1/workflow-approvals' && req.teamId === TEAM_B
    )
    const approvals = listApprovals(service)
    await inHop.reached

    const tail = readCatalog(service, { limit: 2, cursor: cursorFor(TEAM_A) })
    await ticks()
    inHop.release()
    const page = await tail
    await approvals

    expect(fake.sessions.map(s => s.teamId)).toEqual([TEAM_A])
    expect(page.items.map(item => item.chatId)).toEqual(['chat-2', 'chat-3'])
  })

  it('S-16-1c: a read waiting for the queue when the user logs out fails without a request', async () => {
    const fake = createFakeRest(ungated)
    fake.teams = [TEAM_A]
    const service = signedIn(fake)
    // Team A's own approvals hold the queue without the auth lock, so the
    // logout can finish while the read still waits.
    const queued = fake.hold(req => req.path === '/api/v1/workflow-approvals')
    const approvals = listApprovals(service)
    await queued.reached

    const read = readCatalog(service)
    await causes.run('logout', () => service.logout())
    queued.release()
    const outcome = await read.then(
      () => 'resolved',
      (error: Error) => error.message
    )
    await approvals

    // Liveness witness: the logout ran to the end.
    expect((service as unknown as ServiceInternals).sessionToken).toBeNull()
    expect(outcome).toBe('Not authenticated')
    expect(fake.sessions).toEqual([])
  })

  it('S-16-1d: a deliberate switch while the read waits costs no switch of the read', async () => {
    const fake = createFakeRest(ungated)
    fake.teams = [TEAM_A]
    const service = signedIn(fake)
    const queued = fake.hold(req => req.path === '/api/v1/workflow-approvals')
    const approvals = listApprovals(service)
    await queued.reached

    const read = readCatalog(service)
    await causes.run('deliberate', () => service.switchTeam(TEAM_C))
    queued.release()
    await read
    await approvals

    expect(fake.switches.map(s => s.cause)).toEqual(['deliberate'])
    expect(fake.sessions.map(s => s.teamId)).toEqual([TEAM_C])
  })

  it('S-16-1d: a hop queued after the read was asked does not delay it', async () => {
    const fake = createFakeRest(ungated)
    fake.teams = [TEAM_A]
    const service = signedIn(fake)
    const first = fake.hold(req => req.path === '/api/v1/workflow-approvals')
    const before = listApprovals(service)
    await first.reached

    const read = readCatalog(service)
    // Queued after the read: approvals over A and B hop to B.
    fake.teams = [TEAM_A, TEAM_B]
    const later = fake.hold(
      req => req.path === '/api/v1/workflow-approvals' && req.teamId === TEAM_B
    )
    const after = listApprovals(service)
    await ticks()

    first.release()
    await read
    const sessionsWhileLaterHopWaits = fake.sessions.map(s => s.teamId)
    await later.reached
    later.release()
    await Promise.all([before, after])

    expect(sessionsWhileLaterHopWaits).toEqual([TEAM_A])
    // Liveness witness: the later hop did run.
    expect(fake.switches.map(s => `${TEAM_NAMES[s.to]}`)).toEqual(['b', 'a'])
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
    track(real, listApprovals(real.service))
  }
}

class Workflows extends Step {
  label() {
    return 'workflows'
  }
  start(real: Real) {
    track(
      real,
      causes.run('workflows', () => real.service.listWorkflows())
    )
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
      causes.run('deliberate', () => real.service.switchTeam(team)),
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
      causes.run('logout', () => real.service.logout()),
      ok => {
        if (ok) real.loggedOut = true
      }
    )
  }
}

const teamArb = fc.constantFrom(TEAM_A, TEAM_B, TEAM_C)
const commandArbs: Array<fc.Arbitrary<fc.AsyncCommand<Model, Real>>> = [
  settleArb.map(s => new Approvals(s)),
  settleArb.map(s => new Approvals(s)),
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
        real.fake = createFakeRest(label => scheduler.schedule(Promise.resolve(), label))
        real.fake.onCatalogRequest = teamId => {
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
        real.service = signedIn(real.fake)
        await fc.asyncModelRun(() => ({ model: {}, real }), commands)
        await drainAll(real)
        const fromCatalog = real.fake.switches.filter(s => s.cause === 'catalog')
        if (fromCatalog.length > 0) {
          real.violations.push(
            `K-T1: ${fromCatalog.length} switch-team calls caused by a catalog read`
          )
        }
        for (const s of real.fake.switches) count(`switch by ${s.cause}`)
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
    expect(tally.get('switch by approvals') ?? 0).toBeGreaterThan(0)
    expect(tally.get('switch by deliberate') ?? 0).toBeGreaterThan(0)
    expect(tally.get('catalog request') ?? 0).toBeGreaterThan(0)
  }, 120_000)
})
