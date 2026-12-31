/**
 * Workflow approvals listed and decided from main against everything that moves
 * the session: logout, a user's login (over a live session too), a change of
 * runtime profile, a transient team hop, and a request of the current team that
 * holds the team queue with the auth owner free.
 *
 * AppService and AuthClient are real; only `fetch` is faked. fast-check chooses
 * the operations and, through its scheduler, the order of the answers. The
 * reference is a table of approvals per user, plus the user each operation was
 * asked by.
 *
 * Invariants, checked once nothing is pending:
 * - list-one-request: a listing makes one request, and it is the listing itself. After a 401 main
 *   also asks whether the session is over, which is not counted here. It makes none if it was
 *   asked during a renewal and the session changed meanwhile, and then it rejects.
 * - decide-no-switch: a decision never calls `switch-team`.
 * - list-owner: a listing answered after the session's user changed rejects as
 *   `stale_auth_epoch`; with the same user, a backend error arrives as it is, and a 401 as the
 *   error that does not end the session.
 * - list-content: with the same user, an answered listing returns exactly the
 *   user's approvals, in the backend's order.
 * - decide-owner: a decision only leaves with a token of the user who asked for
 *   it, while that user is signed in, and it rejects if it did not leave.
 * - decide-sent: asked with the user signed in, a decision leaves once and
 *   resolves, whatever is asked afterwards. The exception is a logout, a login
 *   or a change of backend that was already on its way to the auth owner, or that got there while
 *   the decision waited for a renewal of the session. It then rejects.
 *
 * Seed: APPROVALS_MODEL_SEED, runs: APPROVALS_MODEL_RUNS, replay of a failed
 * run: APPROVALS_MODEL_PATH. APPROVALS_MODEL_INVARIANTS limits the check to a
 * comma-separated list of the names above.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fc, { type Scheduler } from 'fast-check'
import { AsyncLocalStorage } from 'node:async_hooks'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
} from '../../testSupport/appService.nativeCommitTestHarness.js'
import {
  type FakeExternalRest,
  type FakePrincipal,
  type FakeTeam,
  type LoggedRequest,
  createFakeExternalRest,
  isApprovalDecision,
  isApprovalsListing,
  isTeamSwitch,
  isWorkflowsListing,
} from '../../testSupport/fakeExternalRest.js'
import { pendingApproval } from '../../testSupport/workflowApprovalFixtures.js'
import type { PendingWorkflowApproval, WorkflowApprovalDecisionResult } from '../types.js'

const RUNS = Number(process.env.APPROVALS_MODEL_RUNS ?? 400)
const SEED = Number(process.env.APPROVALS_MODEL_SEED ?? 43_004)
const REPLAY_PATH = process.env.APPROVALS_MODEL_PATH

const INVARIANTS = [
  'list-one-request',
  'decide-no-switch',
  'list-owner',
  'list-content',
  'decide-owner',
  'decide-sent',
] as const
type Invariant = (typeof INVARIANTS)[number]
const checked = new Set<string>(process.env.APPROVALS_MODEL_INVARIANTS?.split(',') ?? INVARIANTS)

type App = {
  tokenStore: unknown
  getCachedUserId(): string | null
  passwordLogin(email: string, password: string): Promise<unknown>
  logout(): Promise<number>
  selectRuntimeConfig(optionId: string): Promise<unknown>
  listWorkflows(): Promise<unknown>
  listPendingWorkflowApprovals(): Promise<PendingWorkflowApproval[]>
  decideWorkflowApproval(
    approvalId: string,
    decision: 'approve' | 'deny'
  ): Promise<WorkflowApprovalDecisionResult>
}

// ─── Reference ───────────────────────────────────────────────────────────────

const HOME: FakeTeam = { id: '11111111-1111-4111-8111-111111111111', name: 'home' }
const SHARED: FakeTeam = { id: '22222222-2222-4222-8222-222222222222', name: 'shared' }
const USER_A = '0b9f6a4e-6d1c-4c3e-9a51-2f0d3c8e7a10'
const USER_B = '5d2c7b18-93fe-4a06-8c4d-71e0b6a9f325'

const teamApproval = pendingApproval({
  id: 'cccccccc-0000-4000-8000-000000000001',
  target: { team: SHARED },
  requestedAt: '2026-12-01T10:00:00.000Z',
})
const ownApproval = (id: string, userId: string) =>
  pendingApproval({ id, target: { userId }, requestedAt: '2026-12-01T11:00:00.000Z' })

type User = 'A' | 'B'
// Both belong to the same two teams, the home one first: `listWorkflows` sends
// the home team's request (team queue held, owner free) and then hops.
const PRINCIPALS: Record<User, FakePrincipal> = {
  A: {
    id: USER_A,
    email: 'user-a@example.test',
    homeTeam: HOME,
    teams: [HOME, SHARED],
    approvals: [ownApproval('aaaaaaaa-0000-4000-8000-000000000001', USER_A), teamApproval],
  },
  B: {
    id: USER_B,
    email: 'user-b@example.test',
    homeTeam: HOME,
    teams: [HOME, SHARED],
    approvals: [ownApproval('bbbbbbbb-0000-4000-8000-000000000001', USER_B), teamApproval],
  },
}
/** Newest first, as the backend lists them. */
const approvalIdsOf = (userId: string) =>
  Object.values(PRINCIPALS)
    .find(principal => principal.id === userId)!
    .approvals.map(approval => approval.id)

// ─── What the run records ────────────────────────────────────────────────────

type Hold = ReturnType<FakeExternalRest['hold']>
type Outcome<T> = { ok: true; value: T } | { ok: false; error: Error & { status?: number } }

type Listing = {
  cause: string
  user: string | null
  failWith: number | null
  /** The signed-in user when it settled, which is when the listing had to look. */
  userAtSettle: string | null
  outcome: Outcome<string[]> | null
  /** A logout, a login or a change of backend was open at some point of its life. */
  sessionMoved: boolean
  /** Asked while the session was being renewed. */
  renewing: boolean
}
type Decision = {
  cause: string
  user: string | null
  /** Asked with the user signed in and nothing holding, or about to take, the owner. */
  ownerFree: boolean
  /**
   * Asked with the user signed in and nothing under way that could change the
   * user. The owner runs in order, so what is asked later cannot get ahead. A
   * change to a profile of the same backend does not count: it keeps the user.
   */
  userSettled: boolean
  queueHeld: boolean
  /** Asked while the session was being renewed. */
  renewing: boolean
  outcome: Outcome<WorkflowApprovalDecisionResult> | null
}
/** A `listWorkflows`, stopped at its home team request or inside its hop. */
type WorkflowsRun = {
  cause: string
  stop: 'home request' | 'hop'
  hold: Hold
  stopped: boolean
  released: boolean
  settled: boolean
}
type Login = { hold: Hold; stopped: boolean; released: boolean; settled: boolean }

type Real = {
  app: App
  rest: FakeExternalRest
  scheduler: Scheduler
  profiles: { local: string; localCopy: string; otherBackend: string }
  /** The profile the last change asked for: changes run in the order they are asked. */
  profile: string
  listings: Listing[]
  decisions: Decision[]
  workflows: WorkflowsRun[]
  logins: Login[]
  /** Logouts and profile changes still running. */
  transitions: Set<string>
  open: Set<Promise<unknown>>
  violations: string[]
  seen: Set<string>
  operations: number
}
type Model = Record<string, never>

const causes = new AsyncLocalStorage<string>()

const report = (real: Real, invariant: Invariant, detail: string) => {
  if (checked.has(invariant)) real.violations.push(`${invariant}: ${detail}`)
}

const nextCause = (real: Real, kind: string) => `${kind}:${(real.operations += 1)}`

/** Runs `operation` under its cause and keeps it open until it settles. */
function start<T>(real: Real, cause: string, operation: () => Promise<T>) {
  const settled = causes.run(cause, operation).then(
    (value): Outcome<T> => ({ ok: true, value }),
    (error: Error): Outcome<T> => ({ ok: false, error })
  )
  real.open.add(settled)
  void settled.then(() => real.open.delete(settled))
  return settled
}

const loginOpen = (real: Real) => real.logins.some(login => !login.settled)
const sessionMoving = (real: Real) =>
  loginOpen(real) || [...real.transitions].some(cause => !cause.startsWith('same-backend'))

function markSessionMove(real: Real) {
  for (const listing of real.listings) {
    if (!listing.outcome) listing.sessionMoved = true
  }
}

const atHomeRequest = (run: WorkflowsRun) =>
  run.stop === 'home request' && run.stopped && !run.released && !run.settled

/**
 * Derived from what the run opened, never from main's private queue. A login
 * whose answer is still held has not asked for the owner to install itself, and
 * a workflows listing stopped at its home team request keeps every other hop
 * waiting behind the team queue.
 */
function ownerFree(real: Real): boolean {
  return (
    real.transitions.size === 0 &&
    real.logins.every(login => login.settled || (login.stopped && !login.released)) &&
    (real.workflows.every(run => run.settled) || real.workflows.some(atHomeRequest))
  )
}

function startListing(real: Real, failWith: number | null = null) {
  const cause = nextCause(real, 'list')
  const listing: Listing = {
    cause,
    user: real.app.getCachedUserId(),
    failWith,
    userAtSettle: null,
    outcome: null,
    sessionMoved: sessionMoving(real),
    renewing: isRenewing(real),
  }
  real.listings.push(listing)
  // Released at once: it only fixes the status. The scheduler still decides
  // when the answer arrives.
  if (failWith !== null) {
    real.rest
      .hold(request => isApprovalsListing(request) && request.cause === cause)
      .release({ status: failWith })
  }
  void start(real, cause, async () => {
    const items = await real.app.listPendingWorkflowApprovals()
    return items.map(item => item.id)
  }).then(outcome => {
    listing.userAtSettle = real.app.getCachedUserId()
    listing.outcome = outcome
  })
}

// ─── Commands ────────────────────────────────────────────────────────────────

/**
 * Waits until nothing advances by itself: profile changes, logouts and logins
 * write files, and a command that started halfway through one would make the
 * run depend on the disk and not on the seed.
 */
async function quiet() {
  for (let still = 0; still < 3; ) {
    await new Promise<void>(resolve => setImmediate(resolve))
    const onDisk = process
      .getActiveResourcesInfo()
      .some(name => /^(FSReq|FileHandle|CloseReq)/.test(name))
    still = onDisk ? 0 : still + 1
  }
}

/** Answers every request, and those that follow, until only the stopped ones are left. */
async function answerAll(real: Real) {
  while (real.scheduler.count() > 0) {
    await real.scheduler.waitAll()
    await quiet()
  }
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
    await quiet()
    if (this.after === 'one' && real.scheduler.count() > 0) await real.scheduler.waitOne()
    if (this.after === 'all') await answerAll(real)
    await quiet()
  }
  toString() {
    return `${this.label()}·${this.after}`
  }
}

class ListPending extends Step {
  label() {
    return 'list'
  }
  start(real: Real) {
    startListing(real)
  }
}

class ListPendingFails extends Step {
  constructor(
    readonly status: number,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `listFails(${this.status})`
  }
  start(real: Real) {
    startListing(real, this.status)
  }
}

class Decide extends Step {
  constructor(
    readonly which: 0 | 1,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `decide(${this.which === 0 ? 'own' : 'team'})`
  }
  start(real: Real) {
    const user = real.app.getCachedUserId()
    const decision: Decision = {
      cause: nextCause(real, 'decide'),
      user,
      ownerFree: user !== null && ownerFree(real),
      userSettled: user !== null && !sessionMoving(real),
      queueHeld: real.workflows.some(atHomeRequest),
      renewing: isRenewing(real),
      outcome: null,
    }
    real.decisions.push(decision)
    const approvalId = approvalIdsOf(user ?? USER_A)[this.which]!
    void start(real, decision.cause, () =>
      real.app.decideWorkflowApproval(approvalId, 'approve')
    ).then(outcome => {
      decision.outcome = outcome
      // The renderer refreshes the list after a decision that went through.
      if (outcome.ok) startListing(real)
    })
  }
}

class Logout extends Step {
  label() {
    return 'logout'
  }
  start(real: Real) {
    const cause = nextCause(real, 'logout')
    real.transitions.add(cause)
    markSessionMove(real)
    void start(real, cause, () => real.app.logout()).then(() => real.transitions.delete(cause))
  }
}

class LoginDispatch extends Step {
  constructor(
    readonly user: User,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `login(${this.user})`
  }
  start(real: Real) {
    const cause = nextCause(real, 'login')
    const hold = real.rest.hold(request => isLogin(request) && request.cause === cause)
    const login: Login = { hold, stopped: false, released: false, settled: false }
    void hold.reached.then(() => (login.stopped = true))
    real.logins.push(login)
    markSessionMove(real)
    void start(real, cause, () =>
      real.app.passwordLogin(PRINCIPALS[this.user].email, 'synthetic-password')
    ).then(() => (login.settled = true))
  }
}

class LoginRespond extends Step {
  label() {
    return 'loginResponds'
  }
  start(real: Real) {
    release(real.logins)
  }
}

class EnvChange extends Step {
  constructor(
    readonly to: 'same backend' | 'other backend',
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `profile(${this.to})`
  }
  start(real: Real) {
    const { local, localCopy, otherBackend } = real.profiles
    const cause = nextCause(real, this.to === 'same backend' ? 'same-backend' : 'other-backend')
    if (this.to === 'other backend') {
      real.profile = real.profile === otherBackend ? localCopy : otherBackend
      markSessionMove(real)
    } else if (real.profile !== otherBackend) {
      real.profile = real.profile === local ? localCopy : local
    }
    // The other backend has a single profile: choosing it again keeps the session too.
    const target = real.profile
    real.transitions.add(cause)
    void start(real, cause, () => real.app.selectRuntimeConfig(target)).then(() =>
      real.transitions.delete(cause)
    )
  }
}

class OpenWorkflows extends Step {
  constructor(
    readonly stop: WorkflowsRun['stop'],
    after: Settle
  ) {
    super(after)
  }
  label() {
    return this.stop === 'hop' ? 'openHop' : 'openHomeRequest'
  }
  start(real: Real) {
    const cause = nextCause(real, 'workflows')
    const team = this.stop === 'hop' ? SHARED : HOME
    const hold = real.rest.hold(
      request =>
        isWorkflowsListing(request) && request.cause === cause && request.teamId === team.id
    )
    const run: WorkflowsRun = {
      cause,
      stop: this.stop,
      hold,
      stopped: false,
      released: false,
      settled: false,
    }
    void hold.reached.then(() => (run.stopped = true))
    real.workflows.push(run)
    void start(real, cause, () => real.app.listWorkflows()).then(() => (run.settled = true))
  }
}

class ReleaseWorkflows extends Step {
  constructor(
    readonly stop: WorkflowsRun['stop'],
    after: Settle
  ) {
    super(after)
  }
  label() {
    return this.stop === 'hop' ? 'releaseHop' : 'releaseHomeRequest'
  }
  start(real: Real) {
    release(real.workflows.filter(run => run.stop === this.stop))
  }
}

/** Lets the oldest one that is still stopped go on. */
function release(stopped: Array<{ hold: Hold; stopped: boolean; released: boolean }>) {
  const oldest = stopped.find(entry => entry.stopped && !entry.released)
  if (!oldest) return
  oldest.released = true
  oldest.hold.release()
}

const isLogin = (request: LoggedRequest) => request.path === '/api/v1/auth/password-login'

const step = (make: (after: Settle) => Step) => settleArb.map(make)
/** With its weight: a session that nobody opens again makes the rest of the run idle. */
const commandArb = fc.oneof(
  { weight: 2, arbitrary: step(after => new ListPending(after)) },
  {
    weight: 1,
    arbitrary: fc
      .tuple(fc.constantFrom(401, 500), settleArb)
      .map(([status, after]) => new ListPendingFails(status, after)),
  },
  {
    weight: 3,
    arbitrary: fc
      .tuple(fc.constantFrom<0 | 1>(0, 1), settleArb)
      .map(([which, after]) => new Decide(which, after)),
  },
  { weight: 1, arbitrary: step(after => new Logout(after)) },
  {
    weight: 3,
    arbitrary: fc
      .tuple(fc.constantFrom<User>('A', 'B'), settleArb)
      .map(([user, after]) => new LoginDispatch(user, after)),
  },
  { weight: 3, arbitrary: step(after => new LoginRespond(after)) },
  {
    weight: 1,
    arbitrary: fc
      .tuple(fc.constantFrom('same backend' as const, 'other backend' as const), settleArb)
      .map(([to, after]) => new EnvChange(to, after)),
  },
  { weight: 2, arbitrary: step(after => new OpenWorkflows('hop', after)) },
  { weight: 1, arbitrary: step(after => new ReleaseWorkflows('hop', after)) },
  { weight: 1, arbitrary: step(after => new OpenWorkflows('home request', after)) },
  { weight: 1, arbitrary: step(after => new ReleaseWorkflows('home request', after)) }
)

// ─── Checks at rest ──────────────────────────────────────────────────────────

const isSessionCheck = ({ path }: { path: string }) =>
  path === '/api/v1/auth/session/renew' || path === '/api/v1/me'

const isStale = (error: Error) => /^stale_auth_epoch:/.test(error.message)
const isRenewing = ({ app }: Real) =>
  !(app as unknown as { sessionCore: { isReady: boolean } }).sessionCore.isReady
const isNotSent = (error: Error) => isStale(error) || error.message === 'Not authenticated'

function checkListing(real: Real, listing: Listing) {
  const { cause, user, outcome, failWith } = listing
  const requests = real.rest.log.filter(
    request => request.cause === cause && !isSessionCheck(request)
  )
  if (!outcome) throw new Error(`${cause} never settled`)
  const answer = outcome.ok ? `[${outcome.value.join()}]` : outcome.error.message

  if (user === null) {
    if (outcome.ok) report(real, 'list-owner', `${cause} with no session returned ${answer}`)
    if (requests.length > 0) report(real, 'list-one-request', `${cause} left with no session`)
    return
  }
  if (requests.length === 0 && listing.renewing && !outcome.ok) {
    real.seen.add('listing not sent after the session changed')
    if (!isNotSent(outcome.error))
      report(real, 'list-owner', `${cause} of ${user} got ${answer} and was not sent`)
    return
  }
  if (requests.length !== 1 || !isApprovalsListing(requests[0]!)) {
    const sent = requests.map(request => `${request.method} ${request.path}`).join(', ')
    report(real, 'list-one-request', `${cause} sent ${sent || 'nothing'}`)
  }

  // A change of user with no logout, login or change of backend to explain it is
  // no excuse: the listing still owes its exact answer.
  if (listing.sessionMoved && listing.userAtSettle !== user) {
    real.seen.add('user changed under an open listing')
    if (outcome.ok || !isStale(outcome.error)) {
      report(real, 'list-owner', `${cause} of ${user} got ${answer} after the user changed`)
    }
    return
  }
  if (failWith !== null) {
    real.seen.add('listing failed under the same user')
    const arrived =
      !outcome.ok &&
      (failWith === 401
        ? outcome.error.message.startsWith('session_unconfirmed:')
        : outcome.error.status === failWith)
    if (!arrived) {
      report(real, 'list-owner', `${cause} of ${user} got ${answer} for a backend ${failWith}`)
    }
    return
  }
  if (!outcome.ok || outcome.value.join() !== approvalIdsOf(user).join()) {
    report(real, 'list-content', `${cause} of ${user} got ${answer}`)
  }
}

function checkDecision(real: Real, decision: Decision) {
  const { cause, user, outcome } = decision
  const requests = real.rest.log.filter(request => request.cause === cause)
  const sent = requests.filter(isApprovalDecision)
  if (!outcome) throw new Error(`${cause} never settled`)
  const answer = outcome.ok ? 'resolved' : outcome.error.message

  const hops = requests.filter(isTeamSwitch).length
  if (hops > 0) report(real, 'decide-no-switch', `${cause} made ${hops} switch-team calls`)

  for (const request of sent) {
    if (user === null || request.userId !== user) {
      report(real, 'decide-owner', `${cause} of ${user} left with a token of ${request.userId}`)
    }
  }
  if (outcome.ok !== (sent.length === 1)) {
    report(real, 'decide-owner', `${cause} of ${user} left ${sent.length} times and: ${answer}`)
  }
  if (!outcome.ok && isStale(outcome.error)) real.seen.add('decision rejected as stale')

  if (!decision.ownerFree && !decision.userSettled) return
  if (decision.renewing && sent.length === 0 && !outcome.ok && isNotSent(outcome.error)) {
    real.seen.add('decision overtaken during a renewal')
    return
  }
  real.seen.add(
    decision.ownerFree ? 'decision with the owner free' : 'decision waiting for the owner'
  )
  const own = sent.filter(request => request.userId === user).length
  if (own !== 1 || !outcome.ok) {
    report(real, 'decide-sent', `${cause} of ${user} left ${own} times as them and: ${answer}`)
  }
}

// ─── Run ─────────────────────────────────────────────────────────────────────

/** Runs in which each situation came up. */
const tally = new Map<string, number>()

async function drain(real: Real) {
  for (let round = 0; round < 100; round += 1) {
    await quiet()
    await answerAll(real)
    if (real.open.size === 0) return
    release(real.logins)
    release(real.workflows)
  }
  throw new Error('operations still pending after the scheduler drained')
}

type Harness = Awaited<ReturnType<typeof createNativeCommitTestHarness>>

/** A process that starts signed out, on the saved copy of Localhost. */
async function newApp({ service, runtimeConfig }: Harness, profile: string): Promise<App> {
  await runtimeConfig.selectDesktopRuntimeConfigOption(profile)
  const AppService = service.constructor as new () => App
  const app = new AppService()
  app.tokenStore = service.tokenStore
  return app
}

async function runOnce(
  harness: Harness,
  profiles: Real['profiles'],
  scheduler: Scheduler,
  commands: Iterable<fc.AsyncCommand<Model, Real>>
) {
  const real: Real = {
    app: await newApp(harness, profiles.localCopy),
    rest: undefined as unknown as FakeExternalRest,
    scheduler,
    profiles,
    profile: profiles.localCopy,
    listings: [],
    decisions: [],
    workflows: [],
    logins: [],
    transitions: new Set(),
    open: new Set(),
    violations: [],
    seen: new Set(),
    operations: 0,
  }
  // A workflows listing runs by itself up to its stop; the scheduler orders what follows.
  const scheduled = (request: LoggedRequest) => {
    const run = real.workflows.find(candidate => candidate.cause === request.cause)
    if (run) return run.released && (isTeamSwitch(request) || isWorkflowsListing(request))
    return (
      isApprovalsListing(request) ||
      isApprovalDecision(request) ||
      isTeamSwitch(request) ||
      (isLogin(request) && request.cause !== 'setup')
    )
  }
  real.rest = createFakeExternalRest({
    principals: Object.values(PRINCIPALS),
    cause: () => causes.getStore() ?? null,
    gate: async request => {
      if (scheduled(request)) {
        await scheduler.schedule(Promise.resolve(), `${request.cause} ${request.path}`)
      }
      if (isApprovalDecision(request)) {
        const user = real.app.getCachedUserId()
        if (user !== request.userId) {
          report(real, 'decide-owner', `${request.cause} was still in flight for ${user}`)
        }
      }
    },
  })
  await causes.run('setup', () => real.app.passwordLogin(PRINCIPALS.A.email, 'synthetic-password'))
  await quiet()

  await fc.asyncModelRun(() => ({ model: {}, real }), commands)
  await drain(real)

  for (const listing of real.listings) checkListing(real, listing)
  for (const decision of real.decisions) {
    checkDecision(real, decision)
    if (decision.user !== null && decision.queueHeld) real.seen.add('decision with the queue held')
  }
  for (const situation of real.seen) tally.set(situation, (tally.get(situation) ?? 0) + 1)
  expect(real.violations.join('\n'), String(commands)).toBe('')
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await cleanupNativeCommitTestHarness()
})

describe('workflow approvals and a session that moves — reference model', () => {
  it('lists and decides only for the user who asked', async () => {
    const harness = await createNativeCommitTestHarness()
    // The only profile with a sibling on the same backend: saved profiles are
    // deduplicated by their REST address.
    await harness.runtimeConfig.saveDesktopRuntimeConfig({
      externalRestApiBaseUrl: 'http://127.0.0.1:8091',
      rpcProxyBaseUrl: 'http://127.0.0.1:8094',
      appName: 'Local copy',
    })
    const localCopy = harness.runtimeConfig.getDesktopRuntimeConfigState().activeOptionId
    if (!localCopy || localCopy === '__localhost__') throw new Error('no saved copy of Localhost')
    const profiles = {
      local: '__localhost__',
      localCopy,
      otherBackend: harness.optionB.id,
    }

    tally.clear()
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.commands([commandArb], { maxCommands: 24, size: 'max' }),
        (scheduler, commands) => runOnce(harness, profiles, scheduler, commands)
      ),
      {
        seed: SEED,
        numRuns: RUNS,
        endOnFailure: true,
        ...(REPLAY_PATH ? { path: REPLAY_PATH } : {}),
      }
    )

    if (REPLAY_PATH) return
    // Witnesses: the situations the invariants speak about did come up.
    for (const situation of [
      'user changed under an open listing',
      'listing failed under the same user',
      'decision with the queue held',
      'decision with the owner free',
      'decision waiting for the owner',
      'decision rejected as stale',
    ]) {
      expect(tally.get(situation) ?? 0, situation).toBeGreaterThan(0)
    }
  }, 120_000)
})
