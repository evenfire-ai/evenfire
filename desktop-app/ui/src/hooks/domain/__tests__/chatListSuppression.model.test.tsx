// @vitest-environment jsdom
/**
 * Model-based oracle for the `none` request that suppresses the facade's
 * deferred auto-select. The REAL chat controller (`useAgentChatController` →
 * `useChatListController` → `catalogFeeds`) runs over the fake IPC bridge;
 * `fc.scheduler()` owns every local index read and every catalog request, so
 * the holes of the selection flow (the facade's index read, the head in flight,
 * the deferred head, the continuation) resolve in an order fast-check chooses.
 *
 * Reference model. It keeps its own requests `{agent, rev, served, judged}`,
 * fed by the commands (a write creates one, leaving an agent ends the one it
 * served) and by the moments the controller exposes: when a run of the
 * selection effect starts, which facade it asked for, and when that facade is
 * judged. It never reads the controller's pending selections to decide what a
 * request is; it predicts what each run must read and compares.
 *
 * Probes, which only record and delegate:
 * - around `useChatListController`: each `loadChatList` call (a run, with the
 *   selection the controller handed it), its `releaseFacade`, and the host's
 *   `markAutoSelectedChat`. Oracle assumption: `markAutoSelectedChat` with a
 *   non-null chat id is called by the facade's auto-select in `settleFacade`
 *   and by nothing else, so each such call is an auto-select of the facade
 *   judged just before it;
 * - around `createCatalogFeeds`: the facade each head request carries and the
 *   two ways a facade settles (its head published, or the published view
 *   within the cooldown). A facade judged is an observed event, never inferred
 *   from the flow reaching rest: a facade can also be dropped (a failed head
 *   leaves the feed in its back-off with nothing published).
 * The selection revision is read from the controller as an input, like the
 * clock: commands and switches move it, the model only compares it.
 *
 * Invariants:
 * - Reads (R12, R18, R20): a run reads the request the model holds for its
 *   agent: an unserved `none` must be read; a `none` the agent was left with
 *   after serving it must not; with none held, nothing is read.
 * - S3: no auto-select after a judgment the model decides suppresses: the
 *   facade's revision is the served request's, or an unserved `none` is held
 *   and the revision has not moved since the facade was asked for.
 * - V1 at rest: when the current facade was judged without suppression under
 *   its own revision and nothing moved the revision after, the open chat is
 *   the newest session the list shows.
 * - V2: each judgment consumes what suppressed it, so a later facade judges
 *   against what is left.
 * - S1 and S2 (where a served request is kept) are internal; a leaked or
 *   outdated token shows as an S3 suppression the model does not expect, which
 *   fails V1, or as a read the model does not expect.
 *
 * Seed: every run uses SUPPRESSION_MODEL_SEED if set, else a fixed seed, so a
 * red in CI replays as is; SUPPRESSION_MODEL_PATH narrows to one run.
 * SUPPRESSION_MODEL_RUNS (default 100) sets the runs.
 */
import { useCallback, useMemo } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, waitFor } from '@testing-library/react'
import fc, { type Scheduler } from 'fast-check'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import type { CatalogSessionsQuery } from '../../../../../src/types'
import type { CatalogFacadeIntent } from '../catalogFeeds.types'
import { localIndex } from './__fixtures__/catalogFixtures'
import { renderController } from './__fixtures__/controllerHarness'
import { serverError } from './__fixtures__/fakeCatalogServer'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const RUNS = Number(process.env.SUPPRESSION_MODEL_RUNS ?? 100)
const SEED = Number(process.env.SUPPRESSION_MODEL_SEED ?? 38_413)
const A = 'agent-a'
const B = 'agent-b'
const DAY = 86_400_000
/** Longer than the feeds' 30 s head cooldown. */
const PAST_COOLDOWN_MS = 31_000

type Mode = 'none' | 'latest' | 'specific'

type ProbeEvent =
  // Commands
  | { kind: 'write'; agent: string; mode: 'none' | 'latest'; rev: number }
  | { kind: 'select'; agent: string }
  | { kind: 'bump' }
  | { kind: 'rest' }
  | { kind: 'headFail'; agent: string }
  // Controller
  | { kind: 'run'; id: number; agent: string; rev: number; read: Mode | undefined }
  | { kind: 'ask'; agent: string; intent: CatalogFacadeIntent }
  | { kind: 'settle'; intent: CatalogFacadeIntent; via: 'head' | 'view'; rev: number }
  | { kind: 'release'; id: number; rev: number }
  | { kind: 'auto'; chatId: string; rev: number }

const probe = vi.hoisted(() => ({
  timeline: [] as ProbeEvent[],
  nextRunId: 1,
  readRevision: null as null | (() => number | undefined),
}))

vi.mock('../catalogFeeds', async importOriginal => {
  const mod = await importOriginal<typeof import('../catalogFeeds')>()
  const revision = () => probe.readRevision?.() ?? Number.NaN
  return {
    ...mod,
    createCatalogFeeds: (deps: Parameters<typeof mod.createCatalogFeeds>[0]) => {
      const feeds = mod.createCatalogFeeds({
        ...deps,
        onPublish: publication => {
          if (publication.kind === 'head' && publication.facade !== null) {
            probe.timeline.push({
              kind: 'settle',
              intent: publication.facade,
              via: 'head',
              rev: revision(),
            })
          }
          deps.onPublish(publication)
        },
        onFacadeSettled: (key, facade) => {
          probe.timeline.push({ kind: 'settle', intent: facade, via: 'view', rev: revision() })
          deps.onFacadeSettled(key, facade)
        },
      })
      return {
        ...feeds,
        requestHead: (...args: Parameters<typeof feeds.requestHead>) => {
          const [key, trigger] = args
          if (trigger?.facade && key !== 'all') {
            probe.timeline.push({
              kind: 'ask',
              agent: key.slice('agent:'.length),
              intent: trigger.facade,
            })
          }
          feeds.requestHead(...args)
        },
      }
    },
  }
})

vi.mock('../useChatListController', async importOriginal => {
  const mod = await importOriginal<typeof import('../useChatListController')>()
  type Params = Parameters<typeof mod.useChatListController>[0]
  function useProbedChatListController(params: Params) {
    const hostRef = params.host
    const probedHost = useMemo(
      () =>
        ({
          get current() {
            const host = hostRef.current
            if (!host) return host
            return {
              ...host,
              markAutoSelectedChat: (chatId: string | null) => {
                if (chatId !== null) {
                  probe.timeline.push({
                    kind: 'auto',
                    chatId,
                    rev: host.getSelectionIntentRevision(),
                  })
                }
                host.markAutoSelectedChat(chatId)
              },
            }
          },
          set current(value) {
            hostRef.current = value
          },
        }) as Params['host'],
      [hostRef]
    )
    const api = mod.useChatListController({ ...params, host: probedHost })
    probe.readRevision = () => hostRef.current?.getSelectionIntentRevision()
    const realLoad = api.loadChatList
    const readPending = api.readPendingSelection
    const loadChatList = useCallback(
      async (...args: Parameters<typeof realLoad>) => {
        const [agent, rev] = args
        const id = probe.nextRunId++
        probe.timeline.push({ kind: 'run', id, agent, rev, read: readPending(agent)?.mode })
        const result = await realLoad(...args)
        if (!result) return result
        return {
          ...result,
          releaseFacade: () => {
            probe.timeline.push({ kind: 'release', id, rev: probe.readRevision?.() ?? Number.NaN })
            result.releaseFacade()
          },
        }
      },
      [realLoad, readPending]
    )
    return { ...api, loadChatList }
  }
  return { ...mod, useChatListController: useProbedChatListController }
})

// ─── Reference model ──────────────────────────────────────────────────────────

type Request = {
  id: number
  agent: string
  mode: 'none' | 'latest'
  rev: number
  served: boolean
  /** Served, so the continuation of its run may have cleared it already. */
  maybeGone: boolean
}
type RunState = {
  id: number
  agent: string
  rev: number
  intent?: CatalogFacadeIntent
  released: boolean
  settledByView: boolean
  judgment?: { suppressed: boolean | 'either'; rev: number; at: number }
}
type ModelState = {
  selected: string
  pending: Map<string, Request>
  token: Map<string, { rev: number; requestId: number }>
  runs: RunState[]
  lastRun?: RunState
  /** Timeline index of the last judgment and whether an auto-select may follow it. */
  autoMayFollow: number
}

class ModelViolation extends Error {}

/** Replays the timeline through the request model; throws on the first violation. */
function replay(): ModelState {
  const state: ModelState = {
    selected: B,
    pending: new Map(),
    token: new Map(),
    runs: [],
    autoMayFollow: -1,
  }
  let nextRequestId = 1
  const fail = (rule: string, detail: string) => {
    throw new ModelViolation(`${rule}: ${detail}\n${JSON.stringify(probe.timeline)}`)
  }
  const isCurrent = (run: RunState) =>
    state.lastRun === run && run.agent === state.selected && run.intent !== undefined
  const judge = (run: RunState, rev: number, at: number) => {
    if (run.judgment) return
    const intent = run.intent!
    const token = state.token.get(run.agent)
    state.token.delete(run.agent)
    let suppressed: boolean | 'either' = token?.rev === intent.rev
    if (!suppressed) {
      const request = state.pending.get(run.agent)
      if (request?.mode === 'none' && rev === intent.rev) {
        suppressed = request.maybeGone ? 'either' : true
        state.pending.delete(run.agent)
      }
    }
    run.judgment = { suppressed, rev, at }
    state.autoMayFollow = suppressed === true ? -1 : at
  }

  probe.timeline.forEach((event, at) => {
    switch (event.kind) {
      case 'write':
        state.pending.set(event.agent, {
          id: nextRequestId++,
          agent: event.agent,
          mode: event.mode,
          rev: event.rev,
          served: false,
          maybeGone: false,
        })
        return
      case 'select': {
        const previous = state.selected
        if (previous === event.agent) return
        const token = state.token.get(previous)
        if (token && state.pending.get(previous)?.id === token.requestId) {
          state.pending.delete(previous)
        }
        state.token.delete(previous)
        state.selected = event.agent
        return
      }
      case 'run': {
        const held = state.pending.get(event.agent)
        if (!held) {
          if (event.read !== undefined) {
            fail('reads', `run ${event.id} of ${event.agent} read ${event.read}; nothing is held`)
          }
        } else if (event.read === undefined) {
          if (!held.maybeGone) {
            fail('reads', `run ${event.id} of ${event.agent} did not read the ${held.mode} held`)
          }
          state.pending.delete(event.agent)
        } else if (event.read !== held.mode) {
          fail('reads', `run ${event.id} of ${event.agent} read ${event.read}; ${held.mode} held`)
        }
        const read = state.pending.get(event.agent)
        if (read) {
          read.served = true
          read.maybeGone = true
          if (read.mode === 'none') {
            state.token.set(event.agent, { rev: event.rev, requestId: read.id })
          }
        }
        const run: RunState = {
          id: event.id,
          agent: event.agent,
          rev: event.rev,
          released: false,
          settledByView: false,
        }
        state.runs.push(run)
        state.lastRun = run
        return
      }
      case 'ask':
        if (state.lastRun && state.lastRun.agent === event.agent && !state.lastRun.intent) {
          state.lastRun.intent = event.intent
        }
        return
      case 'settle': {
        const run = state.runs.find(candidate => candidate.intent === event.intent)
        if (!run || !isCurrent(run)) return
        if (event.via === 'head' || run.released) judge(run, event.rev, at)
        else run.settledByView = true
        return
      }
      case 'release': {
        const run = state.runs.find(candidate => candidate.id === event.id)
        if (!run) return
        run.released = true
        if (run.settledByView && isCurrent(run)) judge(run, event.rev, at)
        return
      }
      case 'auto':
        if (state.autoMayFollow !== at - 1) {
          fail('S3', `auto-select of ${event.chatId} without a judgment that allows it`)
        }
        return
      default:
        return
    }
  })
  return state
}

/** V1 at rest: the current facade, judged without suppression, opened the newest session. */
function checkV1(real: Real, state: ModelState) {
  if (real.props.navItem !== 'chat') return
  const run = state.lastRun
  if (!run || run.agent !== real.props.selectedAgent || !run.intent) return
  const judgment = run.judgment
  if (!judgment || judgment.suppressed !== false || judgment.rev !== run.intent.rev) return
  const after = probe.timeline.slice(judgment.at + 1)
  if (after.some(e => e.kind === 'bump' || e.kind === 'headFail')) return
  const list = real.view.result.current.chatList.map(chat => chat.id)
  if (list.length === 0) return
  expect(
    real.view.result.current.activeChatId,
    `V1: ${run.agent} on chat, list ${JSON.stringify(list)}\n${JSON.stringify(probe.timeline)}`
  ).toBe(list[0])
}

// ─── Real side ────────────────────────────────────────────────────────────────

type Agent = typeof A | typeof B
type Route = 'chat' | 'files'
type Props = { selectedAgent: Agent; navItem: Route; team: 'team-1' | 'team-2' }

type Real = {
  clerum: MockClerum
  view: ReturnType<typeof renderController>
  scheduler: Scheduler
  props: Props
  clock: { offset: number }
  rows: ReturnType<typeof dbRow>[]
  failNextHead: boolean
  failure: Error
}

/** The model lives in the timeline; commands keep no state of their own. */
type Model = Record<string, never>

async function settle(rounds = 1) {
  for (let round = 0; round < rounds; round += 1) {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0))
    })
  }
}

async function drain(real: Real) {
  for (let round = 0; round < 60; round += 1) {
    await settle(3)
    if (real.scheduler.count() === 0) {
      await settle(6)
      if (real.scheduler.count() === 0) {
        probe.timeline.push({ kind: 'rest' })
        return
      }
    }
    await act(async () => {
      await real.scheduler.waitAll()
    })
  }
  throw new Error(`the scheduler did not drain\n${real.scheduler.report().join('\n')}`)
}

async function release(real: Real, releases: number) {
  for (let step = 0; step < releases && real.scheduler.count() > 0; step += 1) {
    await act(async () => {
      await real.scheduler.waitOne()
    })
    await settle()
  }
}

function rerender(real: Real) {
  real.view.rerender({
    selectedAgent: real.props.selectedAgent,
    agentNames: [A, B],
    navItem: real.props.navItem,
    currentTeamId: real.props.team,
    chatAuthorityTeamId: real.props.team,
  })
}

function revision(): number {
  return probe.readRevision?.() ?? Number.NaN
}

// ─── Commands ─────────────────────────────────────────────────────────────────

type Settle = 'rest' | 'raw' | 1 | 2
const settleArb = fc.constantFrom<Settle>('rest', 'rest', 'rest', 'raw', 1, 2)

abstract class Step implements fc.AsyncCommand<Model, Real> {
  constructor(readonly after: Settle) {}
  check() {
    return true
  }
  abstract apply(real: Real): Promise<void>
  abstract label(): string
  async run(_model: Model, real: Real) {
    await this.apply(real)
    replay()
    if (this.after === 'rest') {
      await drain(real)
      checkV1(real, replay())
    } else if (this.after !== 'raw') {
      await release(real, this.after)
      replay()
    }
  }
  toString() {
    return `${this.label()}·${this.after}`
  }
}

/** A commit that may re-run the selection effect. */
function commit(real: Real, next: Partial<Props>) {
  if (next.selectedAgent && next.selectedAgent !== real.props.selectedAgent) {
    probe.timeline.push({ kind: 'select', agent: next.selectedAgent })
  }
  real.props = { ...real.props, ...next }
  rerender(real)
}

/** Runs a gesture and records whether it moved the revision. */
async function gesture(fn: () => void) {
  const before = revision()
  await act(async () => {
    fn()
  })
  if (revision() !== before) probe.timeline.push({ kind: 'bump' })
}

function write(agent: Agent, mode: 'none' | 'latest') {
  probe.timeline.push({ kind: 'write', agent, mode, rev: revision() })
}

/** A `none` for A: from a notification, the drawer or a picker. */
class WriteNone extends Step {
  label() {
    return 'writeNone(A)'
  }
  async apply(real: Real) {
    await gesture(() =>
      real.view.result.current.setPendingChatSelection(A, null, { suppressAutoSelect: true })
    )
    write(A, 'none')
  }
}

/** Picking A without a chat: `none`, the active chat cleared, A selected on chat. */
class SelectAWithNone extends Step {
  label() {
    return 'selectAWithNone'
  }
  async apply(real: Real) {
    await gesture(() => real.view.result.current.setPendingChatSelection(A, null))
    write(A, 'none')
    await gesture(() => real.view.result.current.clearActiveChat())
    commit(real, { selectedAgent: A, navItem: 'chat' })
  }
}

class WriteLatest extends Step {
  label() {
    return 'writeLatest(A)'
  }
  async apply(real: Real) {
    await gesture(() =>
      real.view.result.current.setPendingChatSelection(A, null, { selectLatest: true })
    )
    write(A, 'latest')
  }
}

/** Leaving the agent, or coming back without writing a selection. */
class Select extends Step {
  constructor(
    readonly agent: Agent,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `select(${this.agent})`
  }
  async apply(real: Real) {
    commit(real, { selectedAgent: this.agent })
  }
}

class GoTo extends Step {
  constructor(
    readonly route: Route,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `route(${this.route})`
  }
  async apply(real: Real) {
    commit(real, { navItem: this.route })
  }
}

/** A send, a switch or a New chat: the revision moves, the open chat clears. */
class ClearActiveChat extends Step {
  label() {
    return 'clearActiveChat'
  }
  async apply(real: Real) {
    await gesture(() => real.view.result.current.clearActiveChat())
  }
}

class TeamSwitch extends Step {
  label() {
    return 'teamSwitch'
  }
  async apply(real: Real) {
    commit(real, { team: real.props.team === 'team-1' ? 'team-2' : 'team-1' })
  }
}

class FailNextHead extends Step {
  label() {
    return 'failNextHead'
  }
  async apply(real: Real) {
    real.failNextHead = true
  }
}

class NewSession extends Step {
  constructor(
    readonly agent: Agent,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `newSession(${this.agent})`
  }
  async apply(real: Real) {
    real.clock.offset += 1_000
    real.rows = [...real.rows, dbRow(this.agent, `s-${real.rows.length + 1}`, Date.now())]
    real.clerum.catalogServer.setRows(real.rows)
  }
}

/** Minutes later: a newer session for the agent, past the head cooldown. */
class LaterNewSession extends NewSession {
  label() {
    return `later+newSession(${this.agent})`
  }
  async apply(real: Real) {
    real.clock.offset += PAST_COOLDOWN_MS
    await super.apply(real)
  }
}

class AdvanceClock extends Step {
  label() {
    return 'advanceClock'
  }
  async apply(real: Real) {
    real.clock.offset += PAST_COOLDOWN_MS
  }
}

const agentArb = fc.constantFrom<Agent>(A, B)
const routeArb = fc.constantFrom<Route>('chat', 'files')

const commandArbs: Array<fc.Arbitrary<fc.AsyncCommand<Model, Real>>> = [
  settleArb.map(after => new WriteNone(after)),
  settleArb.map(after => new SelectAWithNone(after)),
  settleArb.map(after => new SelectAWithNone(after)),
  settleArb.map(after => new WriteLatest(after)),
  ...[1, 2, 3].map(() =>
    fc.tuple(agentArb, settleArb).map(([agent, after]) => new Select(agent, after))
  ),
  ...[1, 2, 3].map(() =>
    fc.tuple(routeArb, settleArb).map(([route, after]) => new GoTo(route, after))
  ),
  settleArb.map(after => new ClearActiveChat(after)),
  settleArb.map(after => new TeamSwitch(after)),
  settleArb.map(after => new FailNextHead(after)),
  fc.tuple(agentArb, settleArb).map(([agent, after]) => new NewSession(agent, after)),
  settleArb.map(after => new AdvanceClock(after)),
  ...[1, 2].map(() =>
    fc.tuple(agentArb, settleArb).map(([agent, after]) => new LaterNewSession(agent, after))
  ),
]

// ─── Setup ────────────────────────────────────────────────────────────────────

async function setup(scheduler: Scheduler): Promise<{ model: Model; real: Real }> {
  probe.timeline = []
  probe.nextRunId = 1
  const clerum = installMockClerum()
  // The clock moves only with the commands: cooldowns and back-offs then pass
  // the same way on a loaded CI machine, and a seed replays the same run.
  const clock = { offset: 0 }
  const frozenNow = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => frozenNow + clock.offset)
  const now = Date.now()
  // B starts without sessions: leaving A for B then opens nothing, so the
  // revision stays and a request kept across the visit would still match it.
  const rows = [dbRow(A, 's-a', now - DAY)]
  clerum.catalogServer.setRows(rows)
  clerum.chat.getIndex.mockResolvedValue(localIndex([]))
  const failure = await serverError()
  const view = renderController({
    selectedAgent: B,
    agentNames: [A, B],
    navItem: 'chat',
    currentTeamId: 'team-1',
    chatAuthorityTeamId: 'team-1',
  })
  await waitFor(
    () => expect(clerum.catalogServer.calls.some(call => call.query.agent === B)).toBe(true),
    { timeout: 10_000 }
  )
  await settle(3)
  const real: Real = {
    clerum,
    view,
    scheduler,
    props: { selectedAgent: B, navItem: 'chat', team: 'team-1' },
    clock,
    rows,
    failNextHead: false,
    failure,
  }
  // Boot runs unscheduled; from here on the scheduler owns every read.
  clerum.chat.getIndex.mockImplementation(
    scheduler.scheduleFunction(async function getIndex(_agentRef: string) {
      return localIndex([])
    })
  )
  clerum.catalog.listSessions.mockImplementation(
    scheduler.scheduleFunction(function listSessions(query: CatalogSessionsQuery = {}) {
      if (real.failNextHead && query.agent && !query.cursor) {
        real.failNextHead = false
        probe.timeline.push({ kind: 'headFail', agent: query.agent })
        // The scheduler subscribes to this promise only when it releases it; a
        // run can end before that, which must not read as an unhandled rejection.
        const rejected = Promise.reject(real.failure)
        rejected.catch(() => undefined)
        return rejected
      }
      return clerum.catalogServer.listSessions(query)
    })
  )
  return { model: {}, real }
}

async function runModel(options: { seed: number; numRuns: number; path?: string }) {
  await fc.assert(
    fc.asyncProperty(
      fc.scheduler(),
      fc.commands(commandArbs, { maxCommands: 16, size: 'max' }),
      async (scheduler, commands) => {
        const { model, real } = await setup(scheduler)
        try {
          await fc.asyncModelRun(() => ({ model, real }), commands)
          await drain(real)
          checkV1(real, replay())
        } finally {
          cleanup()
          vi.restoreAllMocks()
          uninstallMockClerum()
        }
      }
    ),
    { ...options, endOnFailure: true }
  )
}

describe('suppression of the facade auto-select — reference model', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    uninstallMockClerum()
  })

  it('agrees with the request model for scheduled sequences', async () => {
    await runModel({ seed: SEED, numRuns: RUNS, path: process.env.SUPPRESSION_MODEL_PATH })
  }, 600_000)

  // A facade dropped by a failed head's back-off is never judged: a re-run
  // under the same revision must still be suppressed by the request it served.
  // The replayed path covers leaving an agent: only the pending selection its
  // `none` request served is cleared, not one written after it. The default
  // run count does not reach that case.
  it.each<{ seed: number; numRuns: number; path?: string }>([
    { seed: -782876246, numRuns: 333 },
    { seed: -1498205928, numRuns: 178 },
    { seed: 38413, numRuns: 1, path: '296' },
  ])(
    'keeps the regression of seed $seed green',
    async options => {
      await runModel(options)
    },
    600_000
  )
})
