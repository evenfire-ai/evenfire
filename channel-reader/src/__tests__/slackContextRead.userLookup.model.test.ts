/**
 * S18 (D-R2-1, R2-M1): a model-based test of the `users.info` lookups of a
 * context read, `SlackAdapter.readUserAccounts`.
 *
 * `fc.commands` drives the C2 events on one real SlackAdapter: `Read(ids)`
 * starts `readUserAccounts` on an ordered subset of a pool of 70 ids (some
 * with more than 50) and does not await it; `Connect` (P3); `Disconnect`
 * (P4); `SetAnswer(id, kind)` sets what the fake answers for an id from then
 * on (full member, guest, `user_not_found`, each class of the "no answer"
 * list U, read-failing, malformed); `Step` releases one pending `users.info`
 * call. Every call of the fake is `s.schedule(...)`, so `fc.scheduler()`
 * picks which pending call settles next; the run ends with every call
 * released.
 *
 * The real `readUserAccounts`, `lookUpContextUser`, parser, cache and
 * connection token run; the mock sits only at `@slack/web-api`, plus a spy on
 * `console.warn`. The fake records, per call: the read, the id, the client
 * instance, the start and settle ticks, the answer kind, and whether the
 * instance was still the adapter's read client at settle. From those records
 * alone a trivial reference computes, at rest, each read's outcome and checks
 * C4: L1-L3, S-a..S-d, S-f, S-g and C-a..C-d.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { AsyncLocalStorage } from 'node:async_hooks'
import { SlackAdapter } from '../channels/slack'
import { slackErrorCode } from '../channels/slackDelivery'
import { SlackContextReadError, type SlackContextUserAccount } from '../slackContextRead'
import { newSlackUserLookupBudget } from '../slackNames'

type FakeInstance = { instanceId: number }

const slack = vi.hoisted(() => ({
  nextInstanceId: 0,
  usersInfo: null as null | ((instanceId: number, args: unknown) => Promise<unknown>),
}))

// Plain functions, not vi.fn: a mock function keeps every call and result, and
// the property builds thousands of clients, so recording them grows the heap
// with the run count (a 20,000-run soak ran out of memory).
vi.mock('@slack/web-api', () => ({
  WebClient: function WebClient(this: Record<string, unknown>) {
    slack.nextInstanceId += 1
    const instanceId = slack.nextInstanceId
    this.instanceId = instanceId
    this.auth = {
      test: async () => ({ ok: true, user: 'bot', user_id: 'U_BOT', team_id: 'T1' }),
    }
    this.users = {
      info: (args: unknown) => {
        if (!slack.usersInfo) throw new Error('S18: users.info outside a run')
        return slack.usersInfo(instanceId, args)
      },
    }
  },
}))

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const RUNS = process.env.S18_RUNS === undefined ? 120 : Number(process.env.S18_RUNS)
const SEED = process.env.S18_SEED === undefined ? undefined : Number(process.env.S18_SEED)

const WORKSPACE = 'T0MODELWS1'
const TOKEN = 'xoxb-fixture-token'
const LOOKUP_CAP = 50
const CONCURRENCY = 8
const POOL = Array.from({ length: 70 }, (_, index) => `U0POOL${String(index).padStart(3, '0')}`)

const KINDS = [
  'full',
  'guest',
  'not_found',
  'u_rate',
  'u_request',
  'u_http503',
  'u_body_ratelimited',
  'rf_scope',
  'rf_plain',
  'rf_http404',
  'mal_array',
  'mal_flag',
] as const
type Kind = (typeof KINDS)[number]

/** The code the warn line reports for each unanswered kind (`slackErrorCode`). */
const UNANSWERED_CODE: Partial<Record<Kind, string>> = {
  u_rate: 'slack_webapi_rate_limited_error',
  u_request: 'slack_webapi_request_error',
  u_http503: 'slack_webapi_http_error',
  u_body_ratelimited: 'ratelimited',
}

function platformError(error: string): Error {
  return Object.assign(new Error(`An API error occurred: ${error}`), {
    code: 'slack_webapi_platform_error',
    data: { ok: false, error },
  })
}

function httpError(statusCode: number): Error {
  return Object.assign(new Error(`An HTTP protocol error occurred: statusCode = ${statusCode}`), {
    code: 'slack_webapi_http_error',
    statusCode,
    statusMessage: 'fixture',
    headers: {},
    body: '',
  })
}

/** What the fake answers for one call of `kind`: a resolved body or a thrown error. */
function answerFor(kind: Kind, id: string): { body: unknown } | { error: Error } {
  const user = {
    id,
    team_id: WORKSPACE,
    name: 'someone',
    deleted: false,
    is_bot: false,
    is_restricted: false,
    is_ultra_restricted: false,
  }
  switch (kind) {
    case 'full':
      return { body: { ok: true, user } }
    case 'guest':
      return { body: { ok: true, user: { ...user, is_restricted: true } } }
    case 'not_found':
      return { error: platformError('user_not_found') }
    case 'u_rate':
      return {
        error: Object.assign(
          new Error('A rate-limit has been reached, you may retry this request in 30 seconds'),
          { code: 'slack_webapi_rate_limited_error', retryAfter: 30 }
        ),
      }
    case 'u_request':
      return {
        error: Object.assign(new Error('A request error occurred: socket hang up'), {
          code: 'slack_webapi_request_error',
          original: new Error('socket hang up'),
        }),
      }
    case 'u_http503':
      return { error: httpError(503) }
    case 'u_body_ratelimited':
      return { error: platformError('ratelimited') }
    case 'rf_scope':
      return { error: platformError('missing_scope') }
    case 'rf_plain':
      return { error: new Error('socket closed by the fixture') }
    case 'rf_http404':
      return { error: httpError(404) }
    case 'mal_array':
      return { body: { ok: true, user: [user] } }
    case 'mal_flag':
      return { body: { ok: true, user: { ...user, is_bot: 'false' } } }
  }
}

function accountFor(kind: Kind): SlackContextUserAccount | null {
  if (kind === 'not_found') return null
  return { teamId: WORKSPACE, isBot: false, isGuest: kind === 'guest', isDeleted: false }
}

type Outcome =
  | { type: 'answered'; account: SlackContextUserAccount | null }
  | { type: 'unanswered'; code: string }
  | { type: 'failing'; check: (error: unknown) => boolean; label: string }

/** The verdict C4 gives one call, from its record alone (S-c, S-f). */
const READ_FAILING_KINDS: ReadonlySet<Kind> = new Set(['rf_scope', 'rf_plain', 'rf_http404'])

function outcomeOf(call: CallRecord): Outcome {
  // C3 R28 (AD-5): a read-failing error is thrown as it came, with no token
  // check, also when the connection was replaced while the call ran.
  if (!call.currentAtSettle && !READ_FAILING_KINDS.has(call.kind)) {
    return {
      type: 'failing',
      label: 'slack_connection_replaced',
      check: error =>
        error instanceof SlackContextReadError && error.message === 'slack_connection_replaced',
    }
  }
  if (call.kind === 'full' || call.kind === 'guest' || call.kind === 'not_found') {
    return { type: 'answered', account: accountFor(call.kind) }
  }
  const unansweredCode = UNANSWERED_CODE[call.kind]
  if (unansweredCode) return { type: 'unanswered', code: unansweredCode }
  if (call.kind === 'mal_array' || call.kind === 'mal_flag') {
    return {
      type: 'failing',
      label: 'users_info_shape_invalid',
      check: error =>
        error instanceof SlackContextReadError && error.detail === 'users_info_shape_invalid',
    }
  }
  const thrown = call.thrown
  return { type: 'failing', label: call.kind, check: error => error === thrown }
}

type CallRecord = {
  read: ReadRecord
  id: string
  instanceId: number
  kind: Kind
  startTick: number
  settleTick: number | null
  currentAtSettle: boolean | null
  thrown: Error | null
}

type ReadRecord = {
  index: number
  ids: string[]
  startTick: number
  instanceAtStart: number | null
  calls: CallRecord[]
  warnLines: string[]
  result:
    | { settled: false }
    | { settled: true; ok: true; accounts: Map<string, SlackContextUserAccount | null> }
    | { settled: true; ok: false; error: unknown }
}

type Coverage = {
  runs: number
  reads: number
  onlyUnansweredResolved: number
  failingAfterUnanswered: number
  failingBeforeUnanswered: number
  replacedWithListUInFlight: number
  replacedWithReadFailingInFlight: number
  capWithFailure: number
  cacheHit: number
}

/** Pending calls of the fake: released by the property's scheduler, or by name in the prelude. */
type Release = (label: string) => Promise<void>

class Real {
  readonly adapter = new SlackAdapter()
  readonly als = new AsyncLocalStorage<ReadRecord>()
  readonly reads: ReadRecord[] = []
  readonly answers = new Map<string, Kind>()
  readonly violations: string[] = []
  readonly manual = new Map<string, () => void>()
  useManual = false
  ticks = 0

  constructor(readonly s: fc.Scheduler) {}

  tick(): number {
    this.ticks += 1
    return this.ticks
  }

  currentInstanceId(): number | null {
    const client = (this.adapter as unknown as { readClient: FakeInstance | null }).readClient
    return client?.instanceId ?? null
  }

  usersInfo(instanceId: number, rawArgs: unknown): Promise<unknown> {
    const id = (rawArgs as { user: string }).user
    const read = this.als.getStore()
    if (!read) {
      this.violations.push(`users.info of ${id} outside a read`)
      return Promise.reject(new Error('S18: users.info outside a read'))
    }
    const kind = this.answers.get(id) ?? 'full'
    const call: CallRecord = {
      read,
      id,
      instanceId,
      kind,
      startTick: this.tick(),
      settleTick: null,
      currentAtSettle: null,
      thrown: null,
    }
    read.calls.push(call)
    const label = `r${read.index}:${id}`
    const gate = this.useManual
      ? new Promise<void>(resolve => this.manual.set(label, resolve))
      : this.s.schedule(Promise.resolve(), label)
    return gate.then(() => {
      call.settleTick = this.tick()
      call.currentAtSettle = this.currentInstanceId() === instanceId
      const answer = answerFor(kind, id)
      if ('error' in answer) {
        call.thrown = answer.error
        throw answer.error
      }
      return answer.body
    })
  }

  startRead(ids: string[]): void {
    const read: ReadRecord = {
      index: this.reads.length,
      ids,
      startTick: this.tick(),
      instanceAtStart: this.currentInstanceId(),
      calls: [],
      warnLines: [],
      result: { settled: false },
    }
    this.reads.push(read)
    void this.als.run(read, () =>
      this.adapter.readUserAccounts(ids, newSlackUserLookupBudget()).then(
        accounts => {
          read.result = { settled: true, ok: true, accounts }
        },
        error => {
          read.result = { settled: true, ok: false, error }
        }
      )
    )
  }

  warn(line: unknown): void {
    if (typeof line !== 'string' || !line.startsWith('{')) return
    const parsed = JSON.parse(line) as { msg?: unknown }
    if (parsed.msg !== 'slack_context_user_lookup_unanswered') return
    const read = this.als.getStore()
    if (!read) {
      this.violations.push('unanswered warn line outside a read')
      return
    }
    read.warnLines.push(line)
  }

  /** Release one named call of the prelude and let the adapter run to rest. */
  async release(label: string): Promise<void> {
    const resolve = this.manual.get(label)
    if (!resolve) throw new Error(`S18 prelude: no pending call ${label}`)
    this.manual.delete(label)
    resolve()
    await flush()
  }
}

async function flush(): Promise<void> {
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
}

async function rest(real: Real): Promise<void> {
  for (let round = 0; round < 1000; round += 1) {
    await flush()
    if (real.s.count() === 0) return
    await real.s.waitOne()
  }
  throw new Error(`S18 rest not reached: ${real.s.count()} calls scheduled`)
}

/** C4 at rest for every read, from the call records alone. */
function check(real: Real, coverage: Coverage): string[] {
  const violations = [...real.violations]
  const allCalls = real.reads.flatMap(read => read.calls)
  for (const read of real.reads) {
    const tag = `read ${read.index}`
    coverage.reads += 1
    // L1.
    if (!read.result.settled) {
      violations.push(`L1 ${tag}: not settled at rest`)
      continue
    }
    for (const call of read.calls) {
      if (call.settleTick === null) violations.push(`L1 ${tag}: call ${call.id} pending at rest`)
    }
    // The cache at the start (S-d, C-d): answers of the connection current at
    // the start that settled before it on that same, still current, client.
    const cached = new Map<string, SlackContextUserAccount | null>()
    if (read.instanceAtStart !== null) {
      const answered = allCalls
        .filter(
          call =>
            call.instanceId === read.instanceAtStart &&
            call.settleTick !== null &&
            call.settleTick < read.startTick &&
            outcomeOf(call).type === 'answered'
        )
        .sort((a, b) => a.settleTick! - b.settleTick!)
      for (const call of answered) {
        cached.set(
          call.id,
          (outcomeOf(call) as { account: SlackContextUserAccount | null }).account
        )
      }
    }
    const distinct = [...new Set(read.ids)]
    const uncached = distinct.filter(id => !cached.has(id))
    const misses = uncached.slice(0, LOOKUP_CAP)
    if (distinct.some(id => cached.has(id))) coverage.cacheHit += 1

    if (read.instanceAtStart === null) {
      if (read.calls.length > 0) violations.push(`${tag}: users.info while disconnected`)
      if (misses.length > 0) {
        const error = read.result.ok ? null : read.result.error
        if (!(error instanceof SlackContextReadError && error.message === 'slack_not_connected')) {
          violations.push(`${tag}: a disconnected read did not fail as slack_not_connected`)
        }
      } else if (!read.result.ok) {
        violations.push(`${tag}: a read with nothing to ask rejected`)
      }
      if (read.warnLines.length > 0) violations.push(`S-g ${tag}: warn line while disconnected`)
      continue
    }

    // C-a: a prefix of the misses, at most 50.
    const asked = read.calls.map(call => call.id)
    if (asked.length > LOOKUP_CAP) violations.push(`C-a ${tag}: ${asked.length} calls`)
    if (asked.join(',') !== misses.slice(0, asked.length).join(',')) {
      violations.push(`C-a ${tag}: asked ${asked.join(',')} for misses ${misses.join(',')}`)
    }
    for (const call of read.calls) {
      if (call.instanceId !== read.instanceAtStart) {
        violations.push(`${tag}: call ${call.id} on client ${call.instanceId}`)
      }
    }
    // C-b: at most 8 in flight.
    for (const call of read.calls) {
      const inFlight = read.calls.filter(
        other =>
          other.startTick <= call.startTick &&
          (other.settleTick === null || other.settleTick > call.startTick)
      ).length
      if (inFlight > CONCURRENCY) violations.push(`C-b ${tag}: ${inFlight} in flight`)
    }
    const settled = [...read.calls].sort((a, b) => a.settleTick! - b.settleTick!)
    const outcomes = settled.map(call => ({ call, outcome: outcomeOf(call) }))
    const failures = outcomes.filter(({ outcome }) => outcome.type !== 'answered')
    // C-c: no call starts after the first failure settled; with none, all misses asked.
    if (failures.length > 0) {
      const firstFailure = failures[0]!.call.settleTick!
      for (const call of read.calls) {
        if (call.startTick > firstFailure) {
          violations.push(`C-c ${tag}: ${call.id} started after the first failure settled`)
        }
      }
      if (uncached.length > LOOKUP_CAP) coverage.capWithFailure += 1
    } else if (asked.length !== misses.length) {
      violations.push(
        `C-a ${tag}: ${asked.length} calls for ${misses.length} misses with no failure`
      )
    }
    const unanswered = outcomes.filter(({ outcome }) => outcome.type === 'unanswered')
    const failing = outcomes.filter(({ outcome }) => outcome.type === 'failing')
    if (unanswered.length > 0 && failing.length > 0) {
      const firstUnanswered = unanswered[0]!.call.settleTick!
      const firstFailing = failing[0]!.call.settleTick!
      if (firstFailing > firstUnanswered) coverage.failingAfterUnanswered += 1
      else coverage.failingBeforeUnanswered += 1
    }
    for (const { call } of outcomes) {
      if (UNANSWERED_CODE[call.kind] && call.currentAtSettle === false) {
        coverage.replacedWithListUInFlight += 1
      }
      if (READ_FAILING_KINDS.has(call.kind) && call.currentAtSettle === false) {
        coverage.replacedWithReadFailingInFlight += 1
      }
    }

    // S-a / L2: the first read-failing lookup in settle order decides.
    if (failing.length > 0) {
      const first = failing[0]!.outcome as Extract<Outcome, { type: 'failing' }>
      if (read.result.ok) {
        violations.push(`S-a ${tag}: resolved although ${first.label} failed`)
      } else if (!first.check(read.result.error)) {
        violations.push(
          `S-a ${tag}: rejected with ${slackErrorCode(read.result.error)}, expected ${first.label}`
        )
      }
    } else if (!read.result.ok) {
      violations.push(`L2 ${tag}: rejected with ${slackErrorCode(read.result.error)}`)
    } else {
      if (unanswered.length > 0) coverage.onlyUnansweredResolved += 1
      // L3 / S-b: keys for the cached ids and the answered ids, no other.
      const expected = new Map<string, SlackContextUserAccount | null>()
      for (const id of distinct) if (cached.has(id)) expected.set(id, cached.get(id)!)
      for (const { call, outcome } of outcomes) {
        if (outcome.type === 'answered') expected.set(call.id, outcome.account)
      }
      const actual = read.result.accounts
      const actualKeys = [...actual.keys()].sort().join(',')
      const expectedKeys = [...expected.keys()].sort().join(',')
      if (actualKeys !== expectedKeys) {
        violations.push(`L3 ${tag}: keys ${actualKeys}, expected ${expectedKeys}`)
      }
      for (const [id, account] of expected) {
        if (JSON.stringify(actual.get(id)) !== JSON.stringify(account)) {
          violations.push(`S-b ${tag}: ${id} is ${JSON.stringify(actual.get(id))}`)
        }
      }
    }

    // S-g: one warn line with the counts and codes, only with an unanswered lookup.
    if (unanswered.length === 0) {
      if (read.warnLines.length !== 0) violations.push(`S-g ${tag}: warn line without unanswered`)
    } else if (read.warnLines.length !== 1) {
      violations.push(`S-g ${tag}: ${read.warnLines.length} warn lines`)
    } else {
      const line = read.warnLines[0]!
      const parsed = JSON.parse(line) as Record<string, unknown>
      const codes = [
        ...new Set(unanswered.map(({ outcome }) => (outcome as { code: string }).code)),
      ]
        .sort()
        .join(',')
      const want = {
        asked: read.calls.length,
        unanswered: unanswered.length,
        notAsked: uncached.length - read.calls.length,
        errorCodes: codes,
      }
      for (const [field, value] of Object.entries(want)) {
        if (parsed[field] !== value) {
          violations.push(`S-g ${tag}: ${field} ${String(parsed[field])}, expected ${value}`)
        }
      }
      if (POOL.some(id => line.includes(id)) || line.includes(TOKEN)) {
        violations.push(`S-g ${tag}: the warn line names a user id or the token`)
      }
    }
  }
  return violations
}

// ------------------------------------------------------------- the commands

type Model = { connected: boolean }

class ReadCommand implements fc.AsyncCommand<Model, Real> {
  constructor(readonly ids: string[]) {}
  check(): boolean {
    return true
  }
  async run(_model: Model, real: Real): Promise<void> {
    real.startRead(this.ids)
    await flush()
  }
  toString(): string {
    return `Read(${this.ids.length})`
  }
}

class ConnectCommand implements fc.AsyncCommand<Model, Real> {
  check(): boolean {
    return true
  }
  async run(model: Model, real: Real): Promise<void> {
    await real.adapter.connect({ slackBotToken: TOKEN })
    model.connected = true
    await flush()
  }
  toString(): string {
    return 'Connect'
  }
}

class DisconnectCommand implements fc.AsyncCommand<Model, Real> {
  check(): boolean {
    return true
  }
  async run(model: Model, real: Real): Promise<void> {
    await real.adapter.disconnect()
    model.connected = false
    await flush()
  }
  toString(): string {
    return 'Disconnect'
  }
}

class SetAnswerCommand implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly id: string,
    readonly kind: Kind
  ) {}
  check(): boolean {
    return true
  }
  async run(_model: Model, real: Real): Promise<void> {
    real.answers.set(this.id, this.kind)
  }
  toString(): string {
    return `SetAnswer(${this.id}, ${this.kind})`
  }
}

class StepCommand implements fc.AsyncCommand<Model, Real> {
  check(): boolean {
    return true
  }
  async run(_model: Model, real: Real): Promise<void> {
    if (real.s.count() > 0) await real.s.waitOne()
    await flush()
  }
  toString(): string {
    return 'Step'
  }
}

/**
 * A fixed prelude, released by name, that reaches each coverage case once: a
 * cache hit, a read with only an unanswered lookup, a read-failing lookup
 * settled after and before an unanswered one, a connection replaced while a
 * list-U call is in flight, the same with a read-failing call (R28), and the cap reached in a read with a failure.
 */
async function prelude(real: Real): Promise<void> {
  real.useManual = true
  const [p0, p1, p2, p3, p4, p5, p6, p7] = POOL
  const crowd = POOL.slice(10, 65)
  await real.adapter.connect({ slackBotToken: TOKEN })
  // Cache hit: an answer, then a read of the same id asks nothing.
  real.startRead([p0!])
  await flush()
  await real.release(`r0:${p0}`)
  real.startRead([p0!])
  await flush()
  // Only an unanswered lookup: the read resolves without the key.
  real.answers.set(p1!, 'u_rate')
  real.startRead([p1!])
  await flush()
  await real.release(`r2:${p1}`)
  // A read-failing lookup settles after an unanswered one.
  real.answers.set(p2!, 'u_request')
  real.answers.set(p3!, 'rf_scope')
  real.startRead([p2!, p3!])
  await flush()
  await real.release(`r3:${p2}`)
  await real.release(`r3:${p3}`)
  // A read-failing lookup settles before an unanswered one.
  real.answers.set(p4!, 'rf_plain')
  real.answers.set(p5!, 'u_http503')
  real.startRead([p4!, p5!])
  await flush()
  await real.release(`r4:${p4}`)
  await real.release(`r4:${p5}`)
  // The connection is replaced while a list-U call is in flight.
  real.answers.set(p6!, 'u_body_ratelimited')
  real.startRead([p6!])
  await flush()
  await real.adapter.connect({ slackBotToken: TOKEN })
  await real.release(`r5:${p6}`)
  // The connection is replaced while a read-failing call is in flight (C3 R28).
  real.answers.set(p7!, 'rf_http404')
  real.startRead([p7!])
  await flush()
  await real.adapter.connect({ slackBotToken: TOKEN })
  await real.release(`r6:${p7}`)
  // The cap reached in a read with a failure: 55 uncached ids, the first unanswered.
  real.answers.set(crowd[0]!, 'u_rate')
  real.startRead(crowd)
  await flush()
  await real.release(`r7:${crowd[0]}`)
  for (const id of crowd.slice(1, CONCURRENCY)) await real.release(`r7:${id}`)
  if (real.manual.size !== 0) throw new Error(`S18 prelude: ${real.manual.size} calls left`)
  real.answers.clear()
  real.useManual = false
}

const commandArbs = [
  fc
    .shuffledSubarray(POOL, { minLength: 1, maxLength: POOL.length })
    .map(ids => new ReadCommand(ids)),
  fc.constant(new ConnectCommand()),
  fc.constant(new DisconnectCommand()),
  fc
    .tuple(fc.constantFrom(...POOL), fc.constantFrom(...KINDS))
    .map(([id, kind]) => new SetAnswerCommand(id, kind)),
  fc.constant(new StepCommand()),
  fc.constant(new StepCommand()),
  fc.constant(new StepCommand()),
]

describe('S18 the users.info lookups of a context read, model-based (D-R2-1)', () => {
  let current: Real | null = null
  const warn = vi.spyOn(console, 'warn')

  beforeAll(() => {
    warn.mockImplementation((line: unknown) => current?.warn(line))
    slack.usersInfo = (instanceId, args) => {
      if (!current) throw new Error('S18: no run')
      return current.usersInfo(instanceId, args)
    }
  })

  afterAll(() => {
    warn.mockRestore()
    slack.usersInfo = null
  })

  it('C4 holds at rest for every sequence of reads, connection changes and answer orders', async () => {
    const coverage: Coverage = {
      runs: 0,
      reads: 0,
      onlyUnansweredResolved: 0,
      failingAfterUnanswered: 0,
      failingBeforeUnanswered: 0,
      replacedWithListUInFlight: 0,
      replacedWithReadFailingInFlight: 0,
      capWithFailure: 0,
      cacheHit: 0,
    }
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.commands(commandArbs, { maxCommands: 40, size: 'large' }),
        async (s, commands) => {
          const real = new Real(s)
          current = real
          // The lines are attributed by Real.warn; the spy's own record is not needed.
          warn.mockClear()
          await prelude(real)
          await fc.asyncModelRun(() => ({ model: { connected: true }, real }), commands)
          await rest(real)
          const violations = check(real, coverage)
          expect(violations).toEqual([])
          coverage.runs += 1
        }
      ),
      { numRuns: RUNS, ...(SEED === undefined ? {} : { seed: SEED }) }
    )

    // Liveness of the conditional checks across the runs.
    expect(coverage.runs).toBe(RUNS)
    expect(coverage.reads).toBeGreaterThan(RUNS)
    expect(coverage.onlyUnansweredResolved).toBeGreaterThan(0)
    expect(coverage.failingAfterUnanswered).toBeGreaterThan(0)
    expect(coverage.failingBeforeUnanswered).toBeGreaterThan(0)
    expect(coverage.replacedWithListUInFlight).toBeGreaterThan(0)
    expect(coverage.replacedWithReadFailingInFlight).toBeGreaterThan(0)
    expect(coverage.capWithFailure).toBeGreaterThan(0)
    expect(coverage.cacheHit).toBeGreaterThan(0)
    process.stdout.write(`S18 coverage ${JSON.stringify(coverage)}\n`)
  }, 300_000)
})
