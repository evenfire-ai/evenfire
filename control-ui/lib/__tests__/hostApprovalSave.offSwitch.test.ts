/**
 * "Set to Manual now" (spec §6.3 steps 1–6), named after the spec §7 A3 rows it
 * settles: R4, R5, R12, R13s, R19, R21 and R22.
 *
 * Only `fetch` is replaced, by the fake control-api with the version rule on
 * (control-api since spec §6.8), so the real `getHost`, `apiSend`, in-flight
 * GET map and `formatApiError` run (spec A6). The protocol runs on a virtual
 * clock with a seeded random source: no test waits for a real timeout or a
 * real backoff. An answer that stands for another component's is that
 * component's: control-api's 403, 409, 422 and 500 bodies
 * (control-api/test/fixtures/wire), the proxy's 502 and 504
 * (test/fixtures/wire), or the fake's own answer, which
 * control-api/test/routes.hostPut.fakeContract.test.ts pins to the real routes.
 * No producer answers 429 on these routes (they mount no rate limiter, spec
 * A6), so the 429 tests send one with no body; three of them add a
 * `Retry-After` header whose value is the test's own.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { STATUS_CODES } from 'node:http'
import { resolve } from 'node:path'
import {
  MERGE_PATCH_CAVEAT,
  OLDER_CRD_HINT_TEXT,
  offSwitchContinuationToast,
  offSwitchFailedText,
} from '../../components/HostApprovalsTab/constants'
import type { FailedOffSwitch } from '../../components/HostApprovalsTab/types'
import {
  type VirtualClock,
  createVirtualClock,
  seededRandom,
} from '../../test/fixtures/approvalClock'
import { materializeHostResource } from '../../test/fixtures/contextResource'
import {
  type FakeControlApi,
  type FakeControlApiOptions,
  type FakeHold,
  type FakeLogEntry,
  type HostObject,
  createFakeControlApi,
} from '../../test/fixtures/fakeControlApi'
import {
  AuthExpiredError,
  REQUEST_TIMED_OUT_MESSAGE,
  formatApiError,
  getHost,
  setGlobalAuthErrorHandler,
} from '../api'
import { approvalBlockOf, cardSettingsOf } from '../approvalEffective'
import { cardLooseningLines } from '../approvalLoosening'
import {
  EMPTY_SETTINGS_STORED_MESSAGE,
  type OffSwitchOutcome,
  type SettingsDraft,
  type SettingsSaveInput,
  __resetHostApprovalSaveForTests,
  __setApprovalClockForTests,
  buildSettingsBlock,
  fieldsUnsupportedMessage,
  isSettingManual,
  notStoredMessage,
  saveSettings,
  saveTools,
  setManualNow,
  subscribeSettingManual,
  switchRunsStarted,
} from '../hostApprovalSave'
import { __resetReadRequestCacheForTests } from '../readRequestCache'

const FOO = '/api/v1/admin/hosts/foo'
/** Spec §6.3 step 2 and A4 C1: each request of the switch. */
const REQUEST_MS = 8_000
/** Spec §6.3 step 4: no attempt starts later than this after the call. */
const BUDGET_MS = 20_000

// Spec §6.3 step 6, verbatim.
const FALLBACK = `kubectl -n <namespace> patch host <name> --type=json -p '[{"op":"add","path":"/spec/approval/modeCeiling","value":"manual"}]'`
// Spec §6.4 step 13, verbatim: the per-tool save's outcome in T22.
const MAYBE = 'The save may not have applied. Reload to check.'

function fallback(namespace: string, name: string): string {
  return FALLBACK.replace('<namespace>', namespace).replace('<name>', name)
}

// The fallback for a failed run whose last read had no spec.approval (spec
// §6.3 B1): step 3's merge patch, which adds the block.
const NO_BLOCK_FALLBACK = `kubectl -n mcp-host patch host foo --type=merge -p '{"spec":{"approval":{"modeCeiling":"manual"}}}'`

type SavedManual = Extract<OffSwitchOutcome, { kind: 'saved' }>

/**
 * A `saved` outcome of the switch over `stored`: by default its answer carried
 * no approval warning (D11) and its write was built on a read that had a
 * block (D6, `created: false`). Its PUT is the one change of `spec` after that
 * read, so the read's generation is one below the stored one. A run that a
 * later read decided passes `readGeneration: undefined`.
 */
function savedManual(stored: unknown, extra: Partial<SavedManual> = {}): SavedManual {
  const host = stored as SavedManual['stored']
  const generation = host.metadata?.generation
  if (generation === undefined) throw new Error('the stored Host has no generation')
  return {
    kind: 'saved',
    stored: host,
    warnings: [],
    created: false,
    readGeneration: generation - 1,
    ...extra,
  }
}

/**
 * A `saved` outcome of a run that read Manual and wrote it again: the PUT
 * changed no `spec`, so the read under it has the stored generation.
 */
function savedOverManual(stored: unknown): SavedManual {
  const host = stored as SavedManual['stored']
  return savedManual(stored, { readGeneration: host.metadata?.generation })
}

type WireAnswer = { status: number; body: unknown }

function readWire(path: string): WireAnswer {
  return JSON.parse(readFileSync(resolve(__dirname, path), 'utf8')) as WireAnswer
}

// The proxy's own answers (app/control-api/[...path]/route.ts), recorded by its route.wireBodies test.
const PROXY_502 = readWire('../../test/fixtures/wire/proxy-502.wire.json')
const PROXY_504 = readWire('../../test/fixtures/wire/proxy-504.wire.json')
// control-api's answers, recorded by control-api/test/routes.hostPut.fakeContract.test.ts.
const CONTROL_API_WIRE = '../../../control-api/test/fixtures/wire'
const HOST_PUT_403 = readWire(`${CONTROL_API_WIRE}/host-put-403.wire.json`)
const HOST_PUT_409 = readWire(`${CONTROL_API_WIRE}/host-put-409.wire.json`)
const HOST_PUT_422 = readWire(`${CONTROL_API_WIRE}/host-put-422.wire.json`)
// A Host PUT answer with control-api's stale-model warning, not an approval one.
const HOST_PUT_WARNINGS = readWire(`${CONTROL_API_WIRE}/host-put-warnings.wire.json`)
// clerumErrorHandler's production 500, which it answers for any unexpected
// error; recorded on a /detail read.
const CONTROL_API_500 = readWire(`${CONTROL_API_WIRE}/host-detail-500.wire.json`)
// The `warnings` of control-api's capping check (hostSpecValidation.ts
// `hostApprovalCappingWarnings`), one per capping change: `failedList` while
// its CommunicationChannel list fails.
type ApprovalWarningEntry = { code: string; field: string; message: string }
const HOST_PUT_APPROVAL_WARNINGS = JSON.parse(
  readFileSync(
    resolve(__dirname, `${CONTROL_API_WIRE}/host-put-approval-warnings.wire.json`),
    'utf8'
  )
) as { failedList: ApprovalWarningEntry[] }

/** The message the real client gives a PUT answered with `answer` (apiSend's formatApiError). */
function putMessage(answer: WireAnswer, headers: Record<string, string> = {}): string {
  const text = answer.body === undefined ? '' : JSON.stringify(answer.body)
  const response = new Response(text, {
    status: answer.status,
    statusText: STATUS_CODES[answer.status],
    headers,
  })
  return formatApiError(response, text).message
}

// The per-tool save of T14 and T22: system_info, whose default is Skip, moves
// to Required, which never loosens (spec §6.6), so no dialog was confirmed.
const BASE_TOOLS = { json_transform: true }
const DRAFT_TOOLS = { json_transform: true, system_info: true }

function toolsSave() {
  return {
    host: 'foo',
    base: { ...BASE_TOOLS },
    baseInherited: false,
    draftTools: { ...DRAFT_TOOLS },
    confirmedItems: [],
  }
}

function seedHost(name: string, spec: Record<string, unknown> = {}): HostObject {
  return materializeHostResource(
    {
      metadata: { name },
      spec: {
        host: name,
        contextRef: 'ctx-a',
        secretRef: `${name}-llm`,
        channels: [],
        model: { provider: 'claude', name: 'claude-sonnet-4-6' },
      },
    },
    { spec }
  )
}

/** The fake control-api as control-api runs since spec §6.8, in place of `fetch`. Host foo lives in mcp-host. */
function createFake(
  approval: Record<string, unknown> | null | undefined,
  options: {
    crd?: 'current' | 'v0.12.1'
    spec?: Record<string, unknown>
    schedule?: FakeControlApiOptions['schedule']
    activeFixedModeChannels?: string[]
    failedChannelLists?: string[]
    ignoresStrictFieldValidation?: boolean
  } = {}
): FakeControlApi {
  const spec = { ...options.spec, ...(approval === undefined ? {} : { approval }) }
  const fake = createFakeControlApi({
    hosts: { foo: seedHost('foo', spec) },
    crd: options.crd ?? 'current',
    versionRule: true,
    schedule: options.schedule,
    activeFixedModeChannels: options.activeFixedModeChannels,
    failedChannelLists: options.failedChannelLists,
    ignoresStrictFieldValidation: options.ignoresStrictFieldValidation,
  })
  vi.stubGlobal('fetch', fake.fetch)
  return fake
}

/**
 * A fake whose version moves just before each of the first `conflicts` PUTs
 * applies, as an HCC status write does (spec E6), so each of them meets a 409.
 * `starts` records the virtual time at which each read arrives: when each
 * attempt starts.
 */
function conflictingFake(
  approval: Record<string, unknown>,
  conflicts: number
): { fake: FakeControlApi; starts: number[] } {
  const starts: number[] = []
  let left = conflicts
  const fake: FakeControlApi = createFake(approval, {
    schedule: async (point, entry) => {
      if (point === 'arrival' && entry.kind === 'read') starts.push(clock.now())
      if (point === 'apply' && entry.kind === 'write' && left > 0) {
        left -= 1
        fake.bumpVersion('foo', 'status')
      }
    },
  })
  return { fake, starts }
}

/** A fake whose reads of the Host arrive and are never answered. */
function silentReadsFake(approval: Record<string, unknown>): FakeControlApi {
  return createFake(approval, {
    schedule: (point, entry) =>
      point === 'delivery' && entry.kind === 'read'
        ? new Promise<void>(() => {})
        : Promise.resolve(),
  })
}

/**
 * `fetch` with the fake behind it, where a 429 the fake answers also carries
 * `Retry-After: <seconds>`. The header value is the test's own: no producer
 * answers 429 on these routes.
 */
function withRetryAfter(fake: FakeControlApi, seconds: string): void {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await fake.fetch(input, init)
    if (response.status !== 429) return response
    const headers = new Headers(response.headers)
    headers.set('retry-after', seconds)
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  })
}

function writes(fake: FakeControlApi): FakeLogEntry[] {
  return fake.log.filter(entry => entry.kind === 'write' && entry.path === FOO)
}

function reads(fake: FakeControlApi): FakeLogEntry[] {
  return fake.log.filter(entry => entry.kind === 'read' && entry.path === FOO)
}

function storedApproval(fake: FakeControlApi): unknown {
  return fake.stored('foo').spec.approval
}

/** The `spec.approval` a logged PUT sent. */
function sentApproval(entry: FakeLogEntry): unknown {
  return (entry.body as { spec: Record<string, unknown> }).spec.approval
}

/** The `spec.approval` of the Host a logged read answered. */
function approvalRead(entry: FakeLogEntry): unknown {
  return (entry.response?.body as HostObject).spec.approval
}

/**
 * The Modes and channels card's save (spec §6.9) that raises foo's highest
 * mode to Auto: its base is foo as the fake stores it now (Edit), its dialog's
 * lines are confirmed, and no switch run of this page was going at Save or
 * has started since.
 */
function raiseToAuto(fake: FakeControlApi): SettingsSaveInput {
  const stored = fake.stored('foo')
  const block = approvalBlockOf(stored)
  const base = { block, blockExists: block !== undefined, generation: stored.metadata.generation }
  const shown = cardSettingsOf(block)
  const policy = shown.policy === 'open' ? 'channel_users' : shown.policy
  if (typeof policy !== 'string') throw new Error('test bases hold a known policy')
  const draft: SettingsDraft = {
    highestMode: 'auto',
    policy,
    channels: structuredClone(shown.channels),
  }
  return {
    host: 'foo',
    base,
    draft,
    confirmedLines: cardLooseningLines({
      before: block,
      after: buildSettingsBlock(block, base, draft),
    }),
    switchMark: { runningAtSave: false, startedAtSave: switchRunsStarted('foo') },
  }
}

/** The version of the Host a logged read answered. */
function versionRead(entry: FakeLogEntry): string | undefined {
  return (entry.response?.body as HostObject).metadata.resourceVersion
}

function raiseCeiling(fake: FakeControlApi, ceiling: 'auto' | 'allow_all'): void {
  fake.writeExternal('foo', spec => {
    ;(spec.approval as Record<string, unknown>).modeCeiling = ceiling
  })
}

function track<T>(promise: Promise<T>): { promise: Promise<T>; settled: boolean } {
  const state = { promise, settled: false }
  promise.then(
    () => (state.settled = true),
    () => (state.settled = true)
  )
  return state
}

/** Lets every request the last step started reach its next hold. */
async function flush(): Promise<void> {
  await new Promise(done => setTimeout(done, 0))
}

/**
 * Runs the switch's next timer once it is the only one pending and is of the
 * kind named: the 8 s timer of a request left unanswered, or a backoff.
 */
async function runOnlyTimer(kind: 'request' | 'backoff'): Promise<void> {
  await vi.waitFor(
    () => {
      const timers = clock.timers()
      expect(timers).toHaveLength(1)
      expect(timers[0].delay === REQUEST_MS ? 'request' : 'backoff').toBe(kind)
    },
    { interval: 1, timeout: 2_000 }
  )
  clock.advance(clock.timers()[0].remaining)
}

/**
 * The message the real client gives a read of foo answered with `answer`,
 * from a read of its own once the switch has sent its last request.
 */
async function readMessage(fake: FakeControlApi, answer: WireAnswer): Promise<string> {
  const oracle = fake.hold({ method: 'GET', path: FOO })
  const message = getHost('foo', { signal: new AbortController().signal }).then(
    () => 'no error',
    (error: unknown) => (error as Error).message
  )
  await oracle.arrived
  oracle.respondWith(answer.status, answer.body)
  return message
}

/** Every timer the switch set that was not a request timeout: its backoffs. */
function backoffs(): number[] {
  return clock.delays.filter(ms => ms !== REQUEST_MS)
}

/**
 * Runs the switch's backoffs until `promise` settles. Whenever the only timer
 * pending is not a request timeout, the clock moves to it. Requests must be
 * answered by the fake: a request left hanging stalls the run.
 */
async function drive<T>(promise: Promise<T>): Promise<T> {
  const run = track(promise)
  while (!run.settled) {
    const next = { ms: undefined as number | undefined }
    await vi.waitFor(
      () => {
        const timers = clock.timers()
        next.ms =
          timers.length === 1 && timers[0].delay !== REQUEST_MS ? timers[0].remaining : undefined
        if (!run.settled && next.ms === undefined) {
          throw new Error('the switch is neither done nor backing off')
        }
      },
      { interval: 1, timeout: 2_000 }
    )
    if (!run.settled && next.ms !== undefined) clock.advance(next.ms)
  }
  return run.promise
}

/**
 * Runs every timer the switch waits on, request timeouts included, once each
 * request sent has arrived: for runs whose every request is left unanswered.
 */
async function driveSilent<T>(fake: FakeControlApi, promise: Promise<T>): Promise<T> {
  const run = track(promise)
  while (!run.settled) {
    const next = { ms: undefined as number | undefined }
    await vi.waitFor(
      () => {
        const timers = clock.timers()
        const quiet = timers.length === 1 && fake.log.every(entry => entry.arrived)
        next.ms = quiet ? timers[0].remaining : undefined
        if (!run.settled && next.ms === undefined) {
          throw new Error('the switch is neither done nor waiting')
        }
      },
      { interval: 1, timeout: 2_000 }
    )
    if (!run.settled && next.ms !== undefined) clock.advance(next.ms)
  }
  return run.promise
}

let clock: VirtualClock

beforeEach(() => {
  __resetReadRequestCacheForTests()
  clock = createVirtualClock()
  __setApprovalClockForTests(clock, seededRandom(17))
})

afterEach(() => {
  __resetHostApprovalSaveForTests()
  __resetReadRequestCacheForTests()
  setGlobalAuthErrorHandler(() => {})
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Set to Manual now (spec §6.3)', () => {
  describe('retries (R4, R13s)', () => {
    it('T4 succeeds after six consecutive 409s inside 20 s', async () => {
      const { fake, starts } = conflictingFake({ modeCeiling: 'auto' }, 6)
      const outcome = await drive(setManualNow('foo'))

      expect(outcome).toEqual(savedManual(fake.stored('foo')))
      expect(writes(fake).map(entry => entry.response?.status)).toEqual([
        409, 409, 409, 409, 409, 409, 200,
      ])
      // Every PUT carries the version of its own fresh read, never an older one.
      expect(writes(fake).map(entry => entry.versionSent)).toEqual(reads(fake).map(versionRead))
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual' })
      // Seven attempts, all started within 20 s on the virtual clock.
      expect(starts).toHaveLength(7)
      expect(Math.max(...starts)).toBeLessThanOrEqual(BUDGET_MS)
      // Six backoffs on the protocol clock, drawn from the seeded source: retry
      // n waits half of min(2 s, 250 ms · 2^(n−1)) plus a random share of the
      // other half. And 8 s for each read and PUT.
      expect(backoffs()).toEqual([155, 455, 729, 1297, 1714, 1332])
      expect(clock.now()).toBe(backoffs().reduce((sum, ms) => sum + ms, 0))
      expect(clock.delays.filter(ms => ms === REQUEST_MS)).toHaveLength(14)
      expect(clock.pending(), 'timers left').toBe(0)
    })

    it('T4 six conflicts fit inside 20 s at the largest backoff draws too', async () => {
      __setApprovalClockForTests(clock, () => 0.999_999)
      const { fake, starts } = conflictingFake({ modeCeiling: 'auto' }, 6)
      const outcome = await drive(setManualNow('foo'))

      expect(outcome).toEqual(savedManual(fake.stored('foo')))
      expect(starts).toHaveLength(7)
      expect(Math.max(...starts)).toBeLessThanOrEqual(BUDGET_MS)
      // The largest backoffs there are: just under 250 ms doubling to the 2 s cap.
      expect(backoffs()).toEqual([249, 499, 999, 1999, 1999, 1999])
    })

    it('T4 page data says Manual, the Host says Auto: it writes', async () => {
      const fake = createFake({ modeCeiling: 'manual' })
      // The tab's load, which took the Host while it was Manual.
      const page = await getHost('foo', { signal: new AbortController().signal })
      raiseCeiling(fake, 'auto')
      const outcome = await setManualNow('foo', { namespace: page.metadata?.namespace })

      expect(page.spec?.approval, 'what the page shows').toEqual({ modeCeiling: 'manual' })
      expect(outcome).toEqual(savedManual(fake.stored('foo')))
      expect(writes(fake).map(entry => [entry.applied, entry.response?.status])).toEqual([
        [true, 200],
      ])
      expect(sentApproval(writes(fake)[0])).toEqual({ modeCeiling: 'manual' })
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual' })
    })

    it('T4u an unanswered PUT is retried and reported as saved, not already', async () => {
      const fake = createFake({ modeCeiling: 'auto' })
      const put = fake.hold({ method: 'PUT', path: FOO })
      const switching = setManualNow('foo')
      await put.arrived
      // control-api applies the write; its answer is lost.
      put.dropResponse()
      const outcome = await drive(switching)

      // The read after the lost answer shows Manual: this run's own write.
      expect(outcome).toEqual(savedManual(fake.stored('foo'), { readGeneration: undefined }))
      expect(writes(fake).map(entry => [entry.applied, entry.delivered])).toEqual([[true, false]])
      expect(reads(fake), 'the fresh read and the read after the lost answer').toHaveLength(2)
      expect(reads(fake)[1].seq).toBeGreaterThan(writes(fake)[0].seq)
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual' })
    })

    it('a PUT refused with 409 wrote nothing: a later read showing Manual is already', async () => {
      const fake = createFake({ modeCeiling: 'auto' })
      const put = fake.hold({ method: 'PUT', path: FOO })
      const switching = setManualNow('foo')
      await put.arrived
      // Another admin lowers the ceiling before the switch's PUT is applied.
      fake.writeExternal('foo', spec => {
        ;(spec.approval as Record<string, unknown>).modeCeiling = 'manual'
      })
      put.deliverNow()
      const outcome = await drive(switching)

      expect(outcome).toEqual({ kind: 'already', stored: fake.stored('foo') })
      expect(writes(fake).map(entry => [entry.applied, entry.response?.status])).toEqual([
        [false, 409],
      ])
      expect(reads(fake), 'the fresh read and the read after the 409').toHaveLength(2)
    })

    it('a 2xx PUT answer that is no Host may have written: the next Manual read is saved, not already', async () => {
      const fake = createFake({ modeCeiling: 'auto' })
      const put = fake.hold({ method: 'PUT', path: FOO })
      const switching = setManualNow('foo')
      await put.arrived
      // control-api applies the write; the answer the client gets is a 200 with no body.
      put.applyNow()
      await vi.waitFor(() => expect(writes(fake)[0].applied).toBe(true))
      put.respondWith(200, undefined)
      const outcome = await drive(switching)

      expect(outcome).toEqual(savedManual(fake.stored('foo'), { readGeneration: undefined }))
      expect(
        writes(fake).map(entry => [entry.applied, entry.delivered, entry.response?.status])
      ).toEqual([[true, true, 200]])
      expect(reads(fake), 'the fresh read and the read after the answer').toHaveLength(2)
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual' })
    })

    it("R13s a PUT stored but answered by control-api's 500 is saved, not already", async () => {
      const fake = createFake({ modeCeiling: 'auto' })
      const put = fake.hold({ method: 'PUT', path: FOO })
      const switching = setManualNow('foo')
      await put.arrived
      // control-api stores the write, then answers 500: a failed commit after
      // the replace (spec §3).
      put.applyNow()
      await vi.waitFor(() => expect(writes(fake)[0].applied).toBe(true))
      put.respondWith(CONTROL_API_500.status, CONTROL_API_500.body)
      const outcome = await drive(switching)

      expect(outcome).toEqual(savedManual(fake.stored('foo'), { readGeneration: undefined }))
      expect(writes(fake).map(entry => [entry.applied, entry.response?.status])).toEqual([
        [true, 500],
      ])
      expect(reads(fake), 'the fresh read and the read after the 500').toHaveLength(2)
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual' })
    })

    it.each([
      ["the proxy's 502", PROXY_502],
      ["the proxy's 504", PROXY_504],
      ["control-api's 500", CONTROL_API_500],
    ])('R13s a PUT answered by %s is retried from a fresh read', async (_name, answer) => {
      const fake = createFake({ modeCeiling: 'auto' })
      const put = fake.hold({ method: 'PUT', path: FOO })
      const switching = setManualNow('foo')
      await put.arrived
      put.respondWith(answer.status, answer.body)
      const outcome = await drive(switching)

      expect(outcome).toEqual(savedManual(fake.stored('foo')))
      expect(writes(fake).map(entry => [entry.applied, entry.response?.status])).toEqual([
        [false, answer.status],
        [true, 200],
      ])
      expect(writes(fake).map(entry => entry.versionSent)).toEqual(reads(fake).map(versionRead))
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual' })
    })

    it('ends a hung switch PUT at 8 s on the virtual clock and reads again', async () => {
      const fake = createFake({ modeCeiling: 'auto' })
      const put = fake.hold({ method: 'PUT', path: FOO })
      const switching = track(setManualNow('foo'))
      await put.arrived
      // control-api applies the write; its answer never comes.
      put.hang()
      put.applyNow()
      await vi.waitFor(() => expect(writes(fake)[0].applied).toBe(true))
      clock.advance(REQUEST_MS - 1)
      await flush()
      expect(switching.settled, 'settled before 8 s').toBe(false)
      expect(reads(fake), 'reads before 8 s').toHaveLength(1)
      clock.advance(1)
      const outcome = await drive(switching.promise)

      expect(outcome).toEqual(savedManual(fake.stored('foo'), { readGeneration: undefined }))
      expect(writes(fake).map(entry => entry.delivered)).toEqual([false])
      expect(reads(fake)).toHaveLength(2)
      // The read, the PUT and the second read each ran on an 8 s virtual timer.
      expect(clock.delays.filter(ms => ms === REQUEST_MS)).toHaveLength(3)
      expect(clock.pending(), 'timers left').toBe(0)
    })

    it.each([
      ["control-api's 500", CONTROL_API_500],
      ["the proxy's 502", PROXY_502],
      ["the proxy's 504", PROXY_504],
      // control-api's 409 envelope, recorded on a PUT: no read answers one today.
      ["control-api's 409", HOST_PUT_409],
    ])('a read answered by %s is retried and saves', async (_name, answer) => {
      const fake = createFake({ modeCeiling: 'auto' })
      const read = fake.hold({ method: 'GET', path: FOO })
      const switching = setManualNow('foo')
      await read.arrived
      read.respondWith(answer.status, answer.body)
      const outcome = await drive(switching)

      expect(outcome).toEqual(savedManual(fake.stored('foo')))
      expect(reads(fake).map(entry => entry.response?.status)).toEqual([answer.status, 200])
      expect(writes(fake)).toHaveLength(1)
      expect(backoffs(), 'one backoff between the reads').toHaveLength(1)
    })

    it('a read answered with no Host is retried, never taken as a Host without a block', async () => {
      const fake = createFake({ modeCeiling: 'auto' })
      const read = fake.hold({ method: 'GET', path: FOO })
      const switching = setManualNow('foo')
      await read.arrived
      // A 200 with no body: nothing in it says the ceiling is Manual.
      read.respondWith(200, undefined)
      const outcome = await drive(switching)

      expect(outcome).toEqual(savedManual(fake.stored('foo')))
      expect(reads(fake).map(entry => [entry.delivered, entry.response?.status])).toEqual([
        [true, 200],
        [true, 200],
      ])
      expect(writes(fake)).toHaveLength(1)
    })

    it('a read answered with a Host object that has no spec is not taken as inheriting', async () => {
      const fake = createFake({ modeCeiling: 'auto' })
      const read = fake.hold({ method: 'GET', path: FOO })
      const switching = setManualNow('foo')
      await read.arrived
      // The fake's own Host object, without its spec: read as a Host, it would
      // have no approval block, and the switch would end without a write.
      read.respondWith(200, { metadata: fake.stored('foo').metadata })
      const outcome = await drive(switching)

      expect(outcome).toEqual(savedManual(fake.stored('foo')))
      expect(reads(fake).map(entry => [entry.delivered, entry.response?.status])).toEqual([
        [true, 200],
        [true, 200],
      ])
      expect(writes(fake)).toHaveLength(1)
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual' })
    })
  })

  describe('429 (no recorded body: these routes mount no rate limiter)', () => {
    it('a 429 with no body and no Retry-After is retried after a backoff', async () => {
      const fake = createFake({ modeCeiling: 'auto' })
      const put = fake.hold({ method: 'PUT', path: FOO })
      const switching = setManualNow('foo')
      await put.arrived
      put.respondWith(429, undefined)
      const outcome = await drive(switching)

      expect(outcome).toEqual(savedManual(fake.stored('foo')))
      expect(writes(fake).map(entry => [entry.applied, entry.response?.status])).toEqual([
        [false, 429],
        [true, 200],
      ])
      // The first backoff, with nothing added for a Retry-After.
      expect(backoffs()).toHaveLength(1)
      expect(backoffs()[0]).toBeLessThan(250)
    })

    it('a 429 with Retry-After waits that long on the virtual clock before the next attempt', async () => {
      const starts: number[] = []
      const fake = createFake(
        { modeCeiling: 'auto' },
        {
          schedule: async (point, entry) => {
            if (point === 'arrival' && entry.kind === 'read') starts.push(clock.now())
          },
        }
      )
      withRetryAfter(fake, '3')
      const put = fake.hold({ method: 'PUT', path: FOO })
      const switching = setManualNow('foo')
      await put.arrived
      put.respondWith(429, undefined)
      const outcome = await drive(switching)

      expect(outcome).toEqual(savedManual(fake.stored('foo')))
      expect(writes(fake).map(entry => entry.response?.status)).toEqual([429, 200])
      expect(starts).toHaveLength(2)
      expect(starts[1]).toBeGreaterThanOrEqual(3_000)
      expect(starts[1]).toBeLessThan(3_250)
    })

    it('a 429 on the read waits its Retry-After too', async () => {
      const starts: number[] = []
      const fake = createFake(
        { modeCeiling: 'auto' },
        {
          schedule: async (point, entry) => {
            if (point === 'arrival' && entry.kind === 'read') starts.push(clock.now())
          },
        }
      )
      withRetryAfter(fake, '3')
      const read = fake.hold({ method: 'GET', path: FOO })
      const switching = setManualNow('foo')
      await read.arrived
      read.respondWith(429, undefined)
      const outcome = await drive(switching)

      expect(outcome).toEqual(savedManual(fake.stored('foo')))
      expect(reads(fake).map(entry => entry.response?.status)).toEqual([429, 200])
      expect(writes(fake), 'PUTs').toHaveLength(1)
      expect(starts).toHaveLength(2)
      expect(starts[1]).toBeGreaterThanOrEqual(3_000)
      expect(starts[1]).toBeLessThan(3_250)
    })

    it('a Retry-After past the 20 s budget fails at once with the fallback', async () => {
      const fake = createFake({ modeCeiling: 'auto' })
      withRetryAfter(fake, '30')
      const put = fake.hold({ method: 'PUT', path: FOO })
      const switching = setManualNow('foo')
      await put.arrived
      put.respondWith(429, undefined)
      const outcome = await switching

      const message = putMessage({ status: 429, body: undefined }, { 'retry-after': '30' })
      expect(message, "the client's 429 message").toBe(
        'Too many requests. Try again in 30 seconds.'
      )
      expect(outcome).toEqual({
        kind: 'failed',
        message,
        fallback: fallback('mcp-host', 'foo'),
        mayHaveSaved: false,
      })
      expect(clock.now(), 'no wait').toBe(0)
      expect(backoffs()).toEqual([])
      expect(writes(fake), 'PUTs').toHaveLength(1)
      expect(reads(fake), 'reads').toHaveLength(1)
    })
  })

  describe('prune check (R5)', () => {
    it('T5 on an apiserver that ignores strict validation: a pruned modeCeiling is not stored', async () => {
      // The block was written under a newer CRD; the fake serves seeds as
      // given, and the v0.12.1 CRD prunes modeCeiling on write. The apiserver
      // prunes on read too (Task 25c checked it on a cluster), so under a
      // v0.12.1 CRD the switch's read never shows modeCeiling: the scenario
      // needs the CRD to change between the read and the write. control-api
      // sends the write with strict field validation, which an apiserver that
      // honours it refuses (422 approval_field_unsupported); this one ignores
      // the option and prunes.
      const fake = createFake(
        { modeCeiling: 'auto', tools: { system_info: true } },
        { crd: 'v0.12.1', ignoresStrictFieldValidation: true }
      )
      const outcome = await setManualNow('foo')

      // An absent ceiling runs Telegram, Slack and Teams at allow_all: not Manual.
      expect(outcome).toEqual({
        kind: 'failed',
        message: notStoredMessage(['modeCeiling']),
        fallback: fallback('mcp-host', 'foo'),
        mayHaveSaved: false,
      })
      expect(sentApproval(writes(fake)[0]), 'what the PUT sent').toEqual({
        modeCeiling: 'manual',
        tools: { system_info: true },
      })
      expect(storedApproval(fake), 'what the cluster stored').toEqual({
        tools: { system_info: true },
      })
      expect(writes(fake).map(entry => entry.applied)).toEqual([true])
    })

    it('a PUT answer whose ceiling is not Manual is not reported as saved', async () => {
      const fake = createFake({ modeCeiling: 'auto' })
      const put = fake.hold({ method: 'PUT', path: FOO })
      const switching = setManualNow('foo')
      await put.arrived
      // A 2xx carrying the Host as stored now, still auto: the fake's own
      // object; only its pairing with this PUT is modelled.
      put.respondWith(200, fake.stored('foo'))
      const outcome = await switching

      expect(outcome).toEqual({
        kind: 'failed',
        message: notStoredMessage(['modeCeiling']),
        fallback: fallback('mcp-host', 'foo'),
        mayHaveSaved: false,
      })
      expect(writes(fake).map(entry => [entry.delivered, entry.response?.status])).toEqual([
        [true, 200],
      ])
    })
  })

  describe('already Manual, or no approval block (spec §6.3 step 3, D6)', () => {
    it.each([
      ['no approval block', undefined],
      ['a null approval block, as mcp-host reads it', null],
    ])(
      'U19 lib step (B16): %s: one PUT creates { modeCeiling: manual }, saved and created',
      async (_name, approval) => {
        const fake = createFake(approval)
        const outcome = await setManualNow('foo', { namespace: 'from-the-page' })

        // Email runs at Manual, Telegram, Slack and Teams at allow_all, and
        // Desktop chats can go up to allow_all: not Manual, so the switch
        // writes, and its write creates the block.
        expect(writes(fake).map(entry => [entry.applied, sentApproval(entry)])).toEqual([
          [true, { modeCeiling: 'manual' }],
        ])
        expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual' })
        expect(outcome).toEqual(savedManual(fake.stored('foo'), { created: true }))
        expect(reads(fake), "the switch's own read").toHaveLength(1)
      }
    )

    it('created is false when another writer created the block first: the retry writes Manual into it', async () => {
      const fake = createFake(undefined)
      const put = fake.hold({ method: 'PUT', path: FOO })
      const switching = setManualNow('foo')
      await put.arrived
      // Another writer creates a block between the switch's read and its PUT,
      // so that PUT meets a 409 and the retry reads the new block.
      fake.writeExternal('foo', spec => {
        spec.approval = { modeCeiling: 'auto', tools: { http_request: false } }
      })
      put.deliverNow()
      const outcome = await drive(switching)

      expect(writes(fake).map(entry => [entry.response?.status, sentApproval(entry)])).toEqual([
        [409, { modeCeiling: 'manual' }],
        [200, { modeCeiling: 'manual', tools: { http_request: false } }],
      ])
      expect(outcome).toEqual(savedManual(fake.stored('foo'), { created: false }))
      expect(storedApproval(fake)).toEqual({
        modeCeiling: 'manual',
        tools: { http_request: false },
      })
    })

    it('a PUT built on a read with no block whose answer was lost, then a read of exactly { modeCeiling: manual }: saved and created', async () => {
      const fake = createFake(undefined)
      const put = fake.hold({ method: 'PUT', path: FOO })
      const switching = setManualNow('foo')
      await put.arrived
      put.dropResponse()
      const outcome = await drive(switching)

      expect(writes(fake).map(entry => [entry.applied, entry.delivered])).toEqual([[true, false]])
      expect(reads(fake), 'the fresh read and the read after the lost answer').toHaveLength(2)
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual' })
      // A lost answer carries no warning to show.
      expect(outcome).toEqual(
        savedManual(fake.stored('foo'), { created: true, readGeneration: undefined })
      )
    })

    // After a lost answer the run cannot tell its own write from another
    // writer's. A block that holds more than the switch writes is not the
    // run's alone, so `created` is false: a wrong true would move the card's
    // base past the other writer's change, while false only makes the card's
    // next Save stop at "created elsewhere" (spec §6.3 B1, §6.9 step 3).
    it.each([
      [
        'the PUT got a 500 and stored nothing; another writer created a Manual block with tools',
        (put: ReturnType<FakeControlApi['hold']>, fake: FakeControlApi) => {
          put.respondWith(CONTROL_API_500.status, CONTROL_API_500.body)
          fake.writeExternal('foo', spec => {
            spec.approval = { modeCeiling: 'manual', tools: { http_request: false } }
          })
        },
        [[false, true, 500]],
        { modeCeiling: 'manual', tools: { http_request: false } },
      ],
      [
        'the PUT stored the block, its answer was lost, and another writer then added a policy',
        async (put: ReturnType<FakeControlApi['hold']>, fake: FakeControlApi) => {
          put.dropResponse()
          await vi.waitFor(() => expect(writes(fake)[0].applied).toBe(true))
          fake.writeExternal('foo', spec => {
            spec.approval = { ...(spec.approval as object), defaultPolicy: 'cli_only' }
          })
        },
        [[true, false, 200]],
        { modeCeiling: 'manual', defaultPolicy: 'cli_only' },
      ],
    ])(
      'carry 4: after a lost answer, a Manual read holding more than { modeCeiling: manual } is saved, not created: %s',
      async (_name, between, putLog, stored) => {
        const fake = createFake(undefined)
        const put = fake.hold({ method: 'PUT', path: FOO })
        const switching = setManualNow('foo')
        await put.arrived
        await between(put, fake)
        const outcome = await drive(switching)

        expect(
          writes(fake).map(entry => [entry.applied, entry.delivered, entry.response?.status])
        ).toEqual(putLog)
        expect(sentApproval(writes(fake)[0]), 'the PUT was built on a read with no block').toEqual({
          modeCeiling: 'manual',
        })
        expect(reads(fake), 'the fresh read and the read after the lost answer').toHaveLength(2)
        expect(storedApproval(fake)).toEqual(stored)
        expect(outcome).toEqual(
          savedManual(fake.stored('foo'), { created: false, readGeneration: undefined })
        )
      }
    )

    it('a block that went away after a PUT that may have landed: the next PUT creates it, saved and created', async () => {
      const fake = createFake({ modeCeiling: 'auto' })
      const put = fake.hold({ method: 'PUT', path: FOO })
      const switching = setManualNow('foo')
      await put.arrived
      // The PUT's answer is lost after it lands, then another writer removes
      // the block: the next read shows none.
      put.dropResponse()
      await vi.waitFor(() => expect(writes(fake)[0].applied).toBe(true))
      fake.writeExternal('foo', spec => {
        delete spec.approval
      })
      const outcome = await drive(switching)

      expect(writes(fake).map(entry => [entry.applied, sentApproval(entry)])).toEqual([
        [true, { modeCeiling: 'manual' }],
        [true, { modeCeiling: 'manual' }],
      ])
      expect(reads(fake), 'the fresh read and the read after the lost answer').toHaveLength(2)
      expect(outcome).toEqual(savedManual(fake.stored('foo'), { created: true }))
    })

    it('U29 lib step (B16p, S13): on the v0.12.1 CRD an agent with no block is refused, creates nothing and gets no command', async () => {
      const fake = createFake(undefined, { crd: 'v0.12.1' })
      const outcome = await setManualNow('foo')

      // Fallback rule 1 (no command after the older-CRD 422) wins over rule 2
      // (the merge patch for a run whose last read had no block).
      expect(outcome).toEqual({
        kind: 'failed',
        message: fieldsUnsupportedMessage(['spec.approval.modeCeiling']),
        fallback: null,
        mayHaveSaved: false,
      })
      const [put] = writes(fake)
      expect(writes(fake).map(entry => [entry.applied, entry.response?.status])).toEqual([
        [false, 422],
      ])
      expect((put.response?.body as { error?: unknown }).error).toBe('approval_field_unsupported')
      expect(sentApproval(put), 'what the PUT sent').toEqual({ modeCeiling: 'manual' })
      expect(storedApproval(fake), 'no block created (S13)').toBeUndefined()
    })

    it('no block, and every PUT refused with 409 until the budget runs out: the fallback is the merge patch that adds the block', async () => {
      // Fallback rule 2. Its partner, a budget-out on an agent with a block
      // that gets the JSON patch (rule 3), is in "failure" below.
      const fake: FakeControlApi = createFake(undefined, {
        schedule: async (point, entry) => {
          if (point === 'apply' && entry.kind === 'write') fake.bumpVersion('foo', 'status')
        },
      })
      const outcome = await drive(setManualNow('foo'))

      const puts = writes(fake)
      expect(puts.length, 'the run retried').toBeGreaterThan(1)
      expect(new Set(puts.map(entry => entry.response?.status))).toEqual(new Set([409]))
      const last = puts.at(-1)?.response as WireAnswer
      expect(outcome).toEqual({
        kind: 'failed',
        message: putMessage(last),
        fallback: NO_BLOCK_FALLBACK,
        mayHaveSaved: false,
      })
      expect(storedApproval(fake), 'nothing stored').toBeUndefined()
    })

    it.each([
      ['a Manual ceiling', { modeCeiling: 'manual' }],
      [
        'an invalid ceiling, which mcp-host reads as manual on every channel',
        { modeCeiling: 'MANUAL' },
      ],
    ])('%s of its own: already, no write', async (_name, approval) => {
      const fake = createFake(approval)
      const outcome = await setManualNow('foo')

      expect(outcome).toEqual({ kind: 'already', stored: fake.stored('foo') })
      expect(reads(fake), "the switch's own read").toHaveLength(1)
      expect(writes(fake), 'PUTs').toEqual([])
      expect(storedApproval(fake)).toEqual(approval)
    })

    it.each([
      ['an empty block', {}],
      ['a block with no ceiling', { tools: { http_request: false } }],
    ])(
      '%s of its own is not Manual for Telegram, Slack and Teams: the switch writes it (#1828 M1)',
      async (_name, approval) => {
        const fake = createFake(approval)
        const outcome = await setManualNow('foo')

        expect(outcome).toEqual(savedManual(fake.stored('foo')))
        expect(writes(fake).map(entry => entry.applied)).toEqual([true])
        expect(storedApproval(fake)).toEqual({ ...approval, modeCeiling: 'manual' })
      }
    )
  })

  describe('a Host CRD that drops the ceiling (spec §6.3 B1)', () => {
    // Strict field validation is control-api's (B0). Without it, the v0.12.1
    // CRD, which lacks modeCeiling, prunes the switch's ceiling, and a PUT on
    // an agent with no block stores `spec.approval: {}`, which replaces the
    // cluster default. The fake's `ignoresStrictFieldValidation` models that
    // write path.
    function strictlessFake(
      approval: Record<string, unknown> | undefined,
      options: { schedule?: FakeControlApiOptions['schedule'] } = {}
    ): FakeControlApi {
      return createFake(approval, {
        ...options,
        crd: 'v0.12.1',
        ignoresStrictFieldValidation: true,
      })
    }

    /** The PUT's answer held an empty block: one failure, with no command. */
    const EMPTY_SETTINGS_FAILED: OffSwitchOutcome = {
      kind: 'failed',
      message: EMPTY_SETTINGS_STORED_MESSAGE,
      fallback: null,
      mayHaveSaved: false,
    }

    /** Each request of the run for foo, in order: method and answer status. */
    function hostLog(fake: FakeControlApi): Array<[string, number | undefined]> {
      return fake.log
        .filter(entry => entry.path === FOO)
        .map(entry => [entry.method, entry.response?.status])
    }

    it('an older CRD behind a control-api that does not validate strictly, agent with no block: one failure, no command, no further request', async () => {
      const fake = strictlessFake(undefined)
      const outcome = await drive(setManualNow('foo'))

      expect(outcome).toEqual(EMPTY_SETTINGS_FAILED)
      expect(hostLog(fake), 'nothing after the switch PUT').toEqual([
        ['GET', 200],
        ['PUT', 200],
      ])
      const [put] = writes(fake)
      expect(sentApproval(put)).toEqual({ modeCeiling: 'manual' })
      expect(approvalRead(put), "the PUT's own answer").toEqual({})
      expect(storedApproval(fake), 'the page leaves the empty block').toEqual({})
      expect(clock.pending(), 'timers left').toBe(0)
      expect(offSwitchFailedText(outcome as FailedOffSwitch)).toBe(
        `Manual was not saved. ${EMPTY_SETTINGS_STORED_MESSAGE} ${OLDER_CRD_HINT_TEXT}`
      )
    })

    it("the first PUT got no answer and left {}: the second PUT's answer decides the same failure", async () => {
      const fake = strictlessFake(undefined)
      const put = fake.hold({ method: 'PUT', path: FOO })
      const switching = setManualNow('foo')
      await put.arrived
      put.dropResponse()
      const outcome = await drive(switching)

      expect(hostLog(fake), 'nothing after the second PUT').toEqual([
        ['GET', 200],
        ['PUT', 200],
        ['GET', 200],
        ['PUT', 200],
      ])
      expect(writes(fake).map(entry => [entry.applied, entry.delivered])).toEqual([
        [true, false],
        [true, true],
      ])
      expect(approvalRead(reads(fake)[1]), "the run's next read").toEqual({})
      expect(outcome).toEqual(EMPTY_SETTINGS_FAILED)
      expect(storedApproval(fake)).toEqual({})
    })

    it.each([
      ['a block written under a newer CRD', { modeCeiling: 'auto' }],
      ['an empty block', {}],
    ])(
      'on an agent whose block already exists (%s), an answer with an empty block is the same failure, after one PUT',
      async (_name, approval) => {
        const fake = strictlessFake(approval)
        const outcome = await drive(setManualNow('foo'))

        expect(writes(fake).map(entry => [entry.applied, sentApproval(entry)])).toEqual([
          [true, { ...approval, modeCeiling: 'manual' }],
        ])
        expect(reads(fake), "the switch's own read").toHaveLength(1)
        expect(storedApproval(fake)).toEqual({})
        expect(outcome).toEqual(EMPTY_SETTINGS_FAILED)
      }
    )

    it.each([
      ['no block', undefined, NO_BLOCK_FALLBACK],
      ['a block', { modeCeiling: 'auto' }, fallback('mcp-host', 'foo')],
    ])(
      'a 2xx answer with no approval block is "did not store", not the empty-settings failure (the read had %s)',
      async (_name, approval, command) => {
        const fake = createFake(approval)
        const put = fake.hold({ method: 'PUT', path: FOO })
        const switching = setManualNow('foo')
        await put.arrived
        const answer = fake.stored('foo')
        delete answer.spec.approval
        put.respondWith(200, answer)
        const outcome = await switching

        expect(hostLog(fake)).toEqual([
          ['GET', 200],
          ['PUT', 200],
        ])
        expect(approvalRead(writes(fake)[0]), 'the answer holds no block').toBeUndefined()
        expect(outcome).toEqual({
          kind: 'failed',
          message: notStoredMessage(['modeCeiling']),
          fallback: command,
          mayHaveSaved: false,
        })
      }
    )

    it('every no-block PUT answered 409 until the budget ends: the budget-out failure with the merge patch and its caveat', async () => {
      const fake: FakeControlApi = strictlessFake(undefined, {
        schedule: async (point, entry) => {
          if (point === 'apply' && entry.kind === 'write') fake.bumpVersion('foo', 'status')
        },
      })
      const outcome = await drive(setManualNow('foo'))

      const puts = writes(fake)
      expect(puts.length, 'the run retried').toBeGreaterThan(1)
      expect(new Set(puts.map(entry => entry.response?.status))).toEqual(new Set([409]))
      expect(reads(fake), 'one read per attempt').toHaveLength(puts.length)
      expect(storedApproval(fake), 'nothing stored').toBeUndefined()
      const last = puts.at(-1)?.response as WireAnswer
      expect(outcome).toEqual({
        kind: 'failed',
        message: putMessage(last),
        fallback: NO_BLOCK_FALLBACK,
        mayHaveSaved: false,
      })
      const toast = offSwitchContinuationToast('foo', outcome, null).message
      expect(toast.endsWith(`${NO_BLOCK_FALLBACK} ${MERGE_PATCH_CAVEAT}`), toast).toBe(true)
    })

    it('a PUT with no answer, then a read that fails: Manual may have been saved, not the empty-settings failure', async () => {
      const fake = strictlessFake(undefined)
      const put = fake.hold({ method: 'PUT', path: FOO })
      const reread = fake.hold({ method: 'GET', path: FOO, nth: 2 })
      const switching = setManualNow('foo')
      await put.arrived
      put.dropResponse()
      // control-api's 403 envelope, recorded on a PUT: a 4xx on the read
      // ends the run (ruling 35).
      void reread.arrived.then(() => reread.respondWith(HOST_PUT_403.status, HOST_PUT_403.body))
      const outcome = await drive(switching)

      expect(hostLog(fake), 'nothing after the failed read').toEqual([
        ['GET', 200],
        ['PUT', 200],
        ['GET', 403],
      ])
      // The lost PUT did store {} on this profile; nothing the run saw said so.
      expect(storedApproval(fake)).toEqual({})
      const message = await readMessage(fake, HOST_PUT_403)
      expect(outcome).toEqual({
        kind: 'failed',
        message,
        fallback: NO_BLOCK_FALLBACK,
        mayHaveSaved: true,
      })
      expect(offSwitchFailedText(outcome as FailedOffSwitch)).toMatch(
        /^Manual may have been saved\. Reload to check\. /
      )
    })

    it("the run's last read picks the command: a block another writer removed mid-run, then a PUT with no answer and a read that fails", async () => {
      // The current CRD: the run starts on an empty block of its own, which
      // another writer then removes; the PUT built on the no-block read gets
      // no answer (here it stored Manual), and the next read gets
      // control-api's 403.
      const fake = createFake({})
      const first = fake.hold({ method: 'PUT', path: FOO })
      const second = fake.hold({ method: 'PUT', path: FOO, nth: 2 })
      const reread = fake.hold({ method: 'GET', path: FOO, nth: 3 })
      void reread.arrived.then(() => reread.respondWith(HOST_PUT_403.status, HOST_PUT_403.body))
      void second.arrived.then(() => second.dropResponse())
      const switching = setManualNow('foo')
      await first.arrived
      fake.writeExternal('foo', spec => {
        delete spec.approval
      })
      first.deliverNow()
      const outcome = await drive(switching)

      expect(hostLog(fake)).toEqual([
        ['GET', 200],
        ['PUT', 409],
        ['GET', 200],
        ['PUT', 200],
        ['GET', 403],
      ])
      expect(approvalRead(reads(fake)[0]), 'the first read').toEqual({})
      expect(approvalRead(reads(fake)[1]), 'the last read answered').toBeUndefined()
      const message = await readMessage(fake, HOST_PUT_403)
      expect(outcome).toEqual({
        kind: 'failed',
        message,
        fallback: NO_BLOCK_FALLBACK,
        mayHaveSaved: true,
      })
      expect(offSwitchFailedText(outcome as FailedOffSwitch)).toMatch(
        /^Manual may have been saved\. Reload to check\. /
      )
    })

    it('known gap: a strict replica\'s 422 after a PUT another replica may have stored reports "Nothing was saved" and leaves {}', async () => {
      // A rollout with mixed replicas: the first PUT reaches one without strict
      // validation, which stores {}, and its answer is lost; the retry reaches
      // one with it. The 422 is a strict fake's own answer to the same write.
      const strict = createFakeControlApi({
        hosts: { foo: seedHost('foo', {}) },
        crd: 'v0.12.1',
        versionRule: true,
      })
      const seeded = strict.stored('foo')
      const refused = await strict.fetch(FOO, {
        method: 'PUT',
        body: JSON.stringify({
          metadata: { resourceVersion: seeded.metadata.resourceVersion },
          spec: { ...seeded.spec, approval: { modeCeiling: 'manual' } },
        }),
      })
      const refusal: WireAnswer = { status: refused.status, body: await refused.json() }
      expect(refusal.status).toBe(422)

      const fake = strictlessFake(undefined)
      const put = fake.hold({ method: 'PUT', path: FOO })
      const retry = fake.hold({ method: 'PUT', path: FOO, nth: 2 })
      const switching = setManualNow('foo')
      void retry.arrived.then(() => retry.respondWith(refusal.status, refusal.body))
      await put.arrived
      put.dropResponse()
      const outcome = await drive(switching)

      expect(hostLog(fake), 'nothing after the 422').toEqual([
        ['GET', 200],
        ['PUT', 200],
        ['GET', 200],
        ['PUT', 422],
      ])
      expect(writes(fake)[0].applied, 'the first PUT landed').toBe(true)
      const message = fieldsUnsupportedMessage(['spec.approval.modeCeiling'])
      expect(message).toContain('Nothing was saved.')
      expect(outcome).toEqual({ kind: 'failed', message, fallback: null, mayHaveSaved: false })
      expect(storedApproval(fake), 'the first PUT left the empty block').toEqual({})
    })

    it('known gap: a run that read {} and got no 2xx says Manual may have been saved', async () => {
      const fake = strictlessFake(undefined)
      const put = fake.hold({ method: 'PUT', path: FOO })
      const retry = fake.hold({ method: 'PUT', path: FOO, nth: 2 })
      const switching = setManualNow('foo')
      void retry.arrived.then(() => retry.respondWith(HOST_PUT_403.status, HOST_PUT_403.body))
      await put.arrived
      put.dropResponse()
      const outcome = await drive(switching)

      expect(hostLog(fake)).toEqual([
        ['GET', 200],
        ['PUT', 200],
        ['GET', 200],
        ['PUT', 403],
      ])
      expect(writes(fake)[0].applied, 'the first PUT landed').toBe(true)
      expect(approvalRead(reads(fake)[1]), 'the run read the empty block').toEqual({})
      expect(outcome).toEqual({
        kind: 'failed',
        message: putMessage(HOST_PUT_403),
        fallback: fallback('mcp-host', 'foo'),
        mayHaveSaved: true,
      })
      expect(storedApproval(fake)).toEqual({})
    })
  })

  describe("control-api's approval warnings, read by code (#1828 M2, D11)", () => {
    it('Lib D11: a Host with an active Telegram, Slack or Teams channel: saved, with approval_ceiling_lowered by code', async () => {
      const fake = createFake(
        { tools: { http_request: false } },
        { activeFixedModeChannels: ['foo'] }
      )
      const outcome = await setManualNow('foo')

      // The PUT's own answer carried the warning; the stored Host is without it.
      const [put] = writes(fake)
      expect(put.response?.status).toBe(200)
      const answered = put.response?.body as { warnings: Array<{ code: string }> }
      expect(answered.warnings.map(entry => entry.code)).toEqual(['approval_ceiling_lowered'])
      expect(outcome).toEqual(
        savedManual(fake.stored('foo'), { warnings: ['approval_ceiling_lowered'] })
      )
      expect(storedApproval(fake)).toEqual({
        tools: { http_request: false },
        modeCeiling: 'manual',
      })
    })

    it('Lib D11: a failed channel list: saved, with approval_channels_unchecked by code (#1666 pre-merge F1)', async () => {
      const fake = createFake({ tools: { http_request: false } }, { failedChannelLists: ['foo'] })
      const outcome = await setManualNow('foo')

      const [put] = writes(fake)
      expect(put.response?.status).toBe(200)
      const answered = put.response?.body as { warnings: Array<{ code: string }> }
      expect(answered.warnings.map(entry => entry.code)).toEqual(['approval_channels_unchecked'])
      expect(outcome).toEqual(
        savedManual(fake.stored('foo'), { warnings: ['approval_channels_unchecked'] })
      )
    })

    it('takes every approval code of the answer, in answer order, and skips other codes (D11)', async () => {
      const fake = createFake({ tools: { http_request: false } })
      const put = fake.hold({ method: 'PUT', path: FOO })
      const switching = setManualNow('foo')
      await put.arrived
      put.applyNow()
      await vi.waitFor(() => expect(writes(fake)[0].applied).toBe(true))
      // Since B0 an answer carries one approval warning per capping change.
      // control-api's recorded entries: the policy's and the ceiling's
      // unchecked-channels warnings, and a stale-model warning between them.
      const { failedList } = HOST_PUT_APPROVAL_WARNINGS
      const policy = failedList.find(entry => entry.field === 'spec.approval.defaultPolicy')
      const ceiling = failedList.find(entry => entry.field === 'spec.approval.modeCeiling')
      const [staleModel] = (HOST_PUT_WARNINGS.body as { warnings: unknown[] }).warnings
      put.respondWith(200, {
        ...(writes(fake)[0].response?.body as object),
        warnings: [policy, staleModel, ceiling],
      })
      const outcome = await drive(switching)

      expect([policy?.code, ceiling?.code], 'the recorded codes').toEqual([
        'approval_channels_unchecked',
        'approval_channels_unchecked',
      ])
      expect(staleModel).toMatchObject({ code: 'stale_model_assigned' })
      expect(outcome).toEqual(
        savedManual(fake.stored('foo'), {
          warnings: ['approval_channels_unchecked', 'approval_channels_unchecked'],
        })
      )
    })

    it('without an active channel: saved, with no warning', async () => {
      const fake = createFake({ tools: { http_request: false } })
      const outcome = await setManualNow('foo')

      expect(outcome).toEqual(savedManual(fake.stored('foo')))
      expect(writes(fake)[0].response?.body).not.toHaveProperty('warnings')
    })
  })

  describe('single-flight per Host (R19)', () => {
    it('T19 a second call while running returns the running promise', async () => {
      const fake = createFake({ modeCeiling: 'auto' })
      const put = fake.hold({ method: 'PUT', path: FOO })
      const seen: boolean[] = []
      const unsubscribe = subscribeSettingManual(() => seen.push(isSettingManual('foo')))
      const first = setManualNow('foo')
      expect(isSettingManual('foo')).toBe(true)
      expect(isSettingManual('bar'), 'another Host').toBe(false)
      const second = setManualNow('foo')
      expect(second).toBe(first)
      await put.arrived
      put.deliverNow()
      const outcome = await first

      expect(outcome).toEqual(savedManual(fake.stored('foo')))
      expect(writes(fake), 'one PUT').toHaveLength(1)
      expect(reads(fake), 'one read').toHaveLength(1)
      expect(isSettingManual('foo')).toBe(false)
      // Told when the run started and when it ended.
      expect(seen).toEqual([true, false])
      unsubscribe()

      // A call after the run ended starts a new run.
      const third = setManualNow('foo')
      expect(third).not.toBe(first)
      expect(await third).toEqual({ kind: 'already', stored: fake.stored('foo') })
      expect(reads(fake), 'the new run read again').toHaveLength(2)
      expect(seen, 'no news after unsubscribing').toEqual([true, false])
    })

    it('a run that throws still ends: the flag clears and listeners hear it', async () => {
      createFake({ modeCeiling: 'auto' })
      const failure = new Error('the clock failed')
      __setApprovalClockForTests(
        {
          ...clock,
          setTimeout: () => {
            throw failure
          },
        },
        seededRandom(17)
      )
      const seen: boolean[] = []
      const unsubscribe = subscribeSettingManual(() => seen.push(isSettingManual('foo')))
      const run = setManualNow('foo')
      expect(isSettingManual('foo')).toBe(true)

      await expect(run).rejects.toBe(failure)
      expect(isSettingManual('foo')).toBe(false)
      expect(seen).toEqual([true, false])
      unsubscribe()
    })

    it('a listener that throws changes no outcome, the others still hear, and its error is reported', async () => {
      const fake = createFake({ modeCeiling: 'auto' })
      const reported = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const failure = new Error('a listener failed')
      const throwing = vi.fn(() => {
        throw failure
      })
      const seen: boolean[] = []
      subscribeSettingManual(throwing)
      subscribeSettingManual(() => seen.push(isSettingManual('foo')))
      const outcome = await setManualNow('foo')

      expect(outcome).toEqual(savedManual(fake.stored('foo')))
      expect(throwing, 'told at the start and at the end').toHaveBeenCalledTimes(2)
      expect(seen, 'the listener after it, told both times').toEqual([true, false])
      expect(reported.mock.calls).toEqual([
        [expect.stringContaining('listener'), failure],
        [expect.stringContaining('listener'), failure],
      ])
    })

    it('the test reset forgets a running switch and its listeners', async () => {
      const fake = createFake({ modeCeiling: 'auto' })
      const oldPut = fake.hold({ method: 'PUT', path: FOO })
      const listener = vi.fn()
      subscribeSettingManual(listener)
      const old = setManualNow('foo')
      expect(listener, 'told of the start').toHaveBeenCalledTimes(1)
      await oldPut.arrived
      __resetHostApprovalSaveForTests()
      expect(isSettingManual('foo')).toBe(false)

      // A run started after the reset is a new one, and the old run's end
      // does not clear it.
      __setApprovalClockForTests(clock, seededRandom(17))
      const newPut = fake.hold({ method: 'PUT', path: FOO })
      const fresh = setManualNow('foo')
      expect(fresh).not.toBe(old)
      await newPut.arrived
      oldPut.deliverNow()
      expect(await old).toEqual(savedManual(fake.stored('foo')))
      expect(isSettingManual('foo'), 'the new run still runs').toBe(true)
      expect(listener, 'the reset dropped the listener').toHaveBeenCalledTimes(1)
      newPut.deliverNow()
      // The old run's write moved the version, so the new run's PUT met a 409
      // and its next read found Manual, which it did not write.
      expect(await drive(fresh)).toEqual({ kind: 'already', stored: fake.stored('foo') })
      expect(isSettingManual('foo')).toBe(false)
    })
  })

  describe('Manual read at the version of a raise this page sent (spec §6.3 B1)', () => {
    /**
     * A raise of this page whose PUT control-api holds before it applies: sent
     * at foo's version now, never answered, and its save over ("may not have
     * applied"). `release` lets control-api take the PUT at last.
     */
    async function unansweredRaise(
      fake: FakeControlApi
    ): Promise<{ version: string | undefined; release: () => Promise<FakeLogEntry> }> {
      const cardPut = fake.hold({ method: 'PUT', path: FOO })
      const saving = saveSettings(raiseToAuto(fake))
      await cardPut.arrived
      const raise = writes(fake)[0]
      cardPut.hang()
      // The save's own 10 s timer ends the PUT, then its re-read answers.
      clock.advance(10_000)
      expect(await saving, 'the card save').toMatchObject({ kind: 'maybe' })
      expect(raise.response, 'control-api has not taken the raise').toBeUndefined()
      return {
        version: raise.versionSent,
        release: async () => {
          cardPut.applyNow()
          await vi.waitFor(() => expect(raise.response).toBeDefined())
          return raise
        },
      }
    }

    /** The switch's PUTs: every write that sent a Manual ceiling. */
    function switchPuts(fake: FakeControlApi): FakeLogEntry[] {
      return writes(fake).filter(
        entry => (sentApproval(entry) as { modeCeiling?: unknown }).modeCeiling === 'manual'
      )
    }

    it('a raise that got no answer: the switch writes Manual at the version it read, and the raise then stores nothing', async () => {
      const fake = createFake({ modeCeiling: 'manual' })
      const raise = await unansweredRaise(fake)
      const outcome = await setManualNow('foo')

      const puts = switchPuts(fake)
      expect(puts.map(entry => [entry.versionSent, entry.response?.status])).toEqual([
        [raise.version, 200],
      ])
      expect(outcome).toEqual(savedOverManual(puts[0].response?.body))
      expect((await raise.release()).response?.status, 'the raise, taken at last').toBe(409)
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual' })
    })

    it("the raise lands between the switch's read and its PUT: the switch reads again and writes Manual", async () => {
      const fake = createFake({ modeCeiling: 'manual' })
      const cardPut = fake.hold({ method: 'PUT', path: FOO })
      const switchPut = fake.hold({ method: 'PUT', path: FOO, nth: 2 })
      const saving = saveSettings(raiseToAuto(fake))
      await cardPut.arrived
      const switching = setManualNow('foo')
      await switchPut.arrived
      cardPut.deliverNow()
      expect(await saving, 'the raise landed').toMatchObject({ kind: 'saved', via: 'response' })
      switchPut.deliverNow()
      const outcome = await drive(switching)

      expect(outcome).toEqual(savedManual(fake.stored('foo')))
      expect(reads(fake).map(approvalRead), 'the card, the switch, its re-read').toEqual([
        { modeCeiling: 'manual' },
        { modeCeiling: 'manual' },
        { modeCeiling: 'auto' },
      ])
      expect(switchPuts(fake).map(entry => entry.response?.status)).toEqual([409, 200])
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual' })
    })

    it('B1 Ruling 11: the read is served before the raise applies and answered after it: the switch still writes Manual', async () => {
      const fake = createFake({ modeCeiling: 'manual' })
      const cardPut = fake.hold({ method: 'PUT', path: FOO })
      const saving = saveSettings(raiseToAuto(fake))
      await cardPut.arrived
      const switchRead = fake.hold({ method: 'GET', path: FOO })
      const switching = setManualNow('foo')
      // control-api serves the switch's read before it applies the raise,
      // whose answer reaches the browser before the read's.
      await switchRead.arrived
      cardPut.deliverNow()
      expect(await saving, 'the raise landed').toMatchObject({ kind: 'saved', via: 'response' })
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'auto' })
      switchRead.deliverNow()
      const outcome = await drive(switching)

      expect(outcome, 'not Already Manual').toEqual(savedManual(fake.stored('foo')))
      expect(reads(fake).map(approvalRead), 'the card, the switch, its re-read').toEqual([
        { modeCeiling: 'manual' },
        { modeCeiling: 'manual' },
        { modeCeiling: 'auto' },
      ])
      expect(switchPuts(fake).map(entry => entry.response?.status)).toEqual([409, 200])
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual' })
    })

    it('a refused raise that nothing followed: one PUT, "saved"', async () => {
      const fake = createFake({ modeCeiling: 'manual' })
      const cardPut = fake.hold({ method: 'PUT', path: FOO })
      const saving = saveSettings(raiseToAuto(fake))
      await cardPut.arrived
      cardPut.respondWith(HOST_PUT_422.status, HOST_PUT_422.body)
      expect((await saving).kind, 'the raise was refused').not.toBe('saved')
      const outcome = await setManualNow('foo')

      const puts = switchPuts(fake)
      expect(puts.map(entry => entry.response?.status)).toEqual([200])
      expect(outcome).toEqual(savedOverManual(puts[0].response?.body))
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual' })
    })

    it.each([
      ['this page sent no raise', false],
      ['a raise met a 409 after another writer', true],
    ])(
      "already Manual and the Host left the raise's version: no PUT (%s)",
      async (_name, raised) => {
        const fake = createFake({ modeCeiling: 'manual' })
        if (raised) {
          const cardPut = fake.hold({ method: 'PUT', path: FOO })
          const saving = saveSettings(raiseToAuto(fake))
          await cardPut.arrived
          fake.writeExternal('foo', spec => {
            ;(spec.approval as Record<string, unknown>).channels = {
              slack: { allowModeChange: false },
            }
          })
          cardPut.deliverNow()
          expect(await saving, 'the raise was sent, and refused').toEqual({ kind: 'conflict' })
          expect(writes(fake).map(entry => entry.response?.status)).toEqual([409])
        }
        const outcome = await setManualNow('foo')

        expect(outcome).toEqual({ kind: 'already', stored: fake.stored('foo') })
        const read = reads(fake).at(-1)
        expect(read?.response?.status, "the switch's read").toBe(200)
        expect(read && approvalRead(read)).toMatchObject({ modeCeiling: 'manual' })
        expect(switchPuts(fake), "the switch's PUTs").toEqual([])
      }
    )

    it.each<[string, (put: FakeHold) => void, string, boolean]>([
      ['no answer to the budget', put => put.hang(), REQUEST_TIMED_OUT_MESSAGE, true],
      [
        '5xx to the budget',
        put => put.respondWith(CONTROL_API_500.status, CONTROL_API_500.body),
        putMessage(CONTROL_API_500),
        true,
      ],
      [
        '403',
        put => put.respondWith(HOST_PUT_403.status, HOST_PUT_403.body),
        putMessage(HOST_PUT_403),
        false,
      ],
    ])(
      'a fence that fails is a failure, never "already" (%s)',
      async (_name, end, message, mayHaveSaved) => {
        const fake = createFake({ modeCeiling: 'manual' })
        const raise = await unansweredRaise(fake)
        const started = clock.now()
        // Every PUT of the switch ends the same way: more holds than a budget fits.
        for (let nth = 1; nth <= 30; nth += 1) {
          const put = fake.hold({ method: 'PUT', path: FOO, nth })
          void put.arrived.then(() => end(put))
        }
        const outcome = await driveSilent(fake, setManualNow('foo'))

        expect(outcome).toEqual({
          kind: 'failed',
          message,
          fallback: fallback('mcp-host', 'foo'),
          mayHaveSaved,
        })
        const puts = switchPuts(fake)
        expect(new Set(puts.map(entry => entry.versionSent))).toEqual(new Set([raise.version]))
        if (mayHaveSaved) {
          expect(puts.length, 'the run retried').toBeGreaterThan(1)
          expect(clock.now() - started, 'to the budget').toBeGreaterThan(BUDGET_MS - 2_000)
        } else {
          expect(puts, 'a 403 ends the run').toHaveLength(1)
        }
        expect(offSwitchFailedText(outcome as FailedOffSwitch)).toMatch(
          mayHaveSaved
            ? /^Manual may have been saved\. Reload to check\. /
            : /^Manual was not saved\. /
        )
      }
    )

    it('an unanswered fence does not settle a Manual read at the same version', async () => {
      const fake = createFake({ modeCeiling: 'manual' })
      const raise = await unansweredRaise(fake)
      const first = fake.hold({ method: 'PUT', path: FOO })
      const switching = setManualNow('foo')
      await first.arrived
      // control-api has not taken it, and its answer never comes.
      first.hang()
      await runOnlyTimer('request')
      await runOnlyTimer('backoff')
      const outcome = await switching

      const puts = switchPuts(fake)
      expect(puts.map(entry => [entry.versionSent, entry.response?.status])).toEqual([
        [raise.version, undefined],
        [raise.version, 200],
      ])
      expect(outcome).toEqual(savedOverManual(puts[1].response?.body))
      expect((await raise.release()).response?.status, 'the raise, taken at last').toBe(409)
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual' })
    })

    it('two raises unanswered at two versions, the older sent last: the switch writes Manual at the version it reads', async () => {
      const fake = createFake({ modeCeiling: 'manual' })
      const readA = fake.hold({ method: 'GET', path: FOO })
      const putB = fake.hold({ method: 'PUT', path: FOO })
      const putA = fake.hold({ method: 'PUT', path: FOO, nth: 2 })
      const savingA = saveSettings(raiseToAuto(fake))
      await readA.arrived
      fake.bumpVersion('foo', 'status')
      const newer = fake.stored('foo').metadata.resourceVersion
      const savingB = saveSettings(raiseToAuto(fake))
      await putB.arrived
      readA.deliverNow()
      await putA.arrived
      const [raiseB, raiseA] = writes(fake)
      expect(raiseB.versionSent).toBe(newer)
      expect(raiseA.versionSent, 'the older version, sent last').toBe(versionRead(reads(fake)[0]))
      expect(raiseA.versionSent).not.toBe(newer)
      const outcome = await setManualNow('foo')

      const puts = switchPuts(fake)
      expect(puts.map(entry => [entry.versionSent, entry.response?.status])).toEqual([[newer, 200]])
      expect(outcome).toEqual(savedOverManual(puts[0].response?.body))
      putA.deliverNow()
      putB.deliverNow()
      expect(await Promise.all([savingA, savingB])).toEqual([
        { kind: 'switch_ran' },
        { kind: 'switch_ran' },
      ])
      expect([raiseA, raiseB].map(entry => entry.response?.status)).toEqual([409, 409])
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual' })
    })

    it.each([
      ['this page sent no raise', false],
      ['after a raise of this page', true],
    ])('a Manual read with no version sends no PUT (%s)', async (_name, raised) => {
      const fake = createFake({ modeCeiling: 'manual' })
      if (raised) await unansweredRaise(fake)
      const read = fake.hold({ method: 'GET', path: FOO })
      const switching = setManualNow('foo')
      await read.arrived
      const unversioned = fake.stored('foo')
      delete unversioned.metadata.resourceVersion
      read.respondWith(200, unversioned)
      const outcome = await switching

      expect(outcome).toEqual({ kind: 'already', stored: unversioned })
      const answered = reads(fake).at(-1)
      expect(answered).toMatchObject({ delivered: true, response: { status: 200 } })
      expect(answered && versionRead(answered)).toBeUndefined()
      expect(switchPuts(fake), "the switch's PUTs").toEqual([])
    })
  })

  describe('the budget and a slow read (spec §6.3 step 4)', () => {
    it('an attempt that started in time sends its PUT after the deadline; none starts later', async () => {
      const starts: number[] = []
      const fake = createFake(
        { modeCeiling: 'auto' },
        {
          schedule: async (point, entry) => {
            if (point === 'arrival' && entry.kind === 'read') starts.push(clock.now())
          },
        }
      )
      // A 429 whose Retry-After (the test's own) puts the second attempt at 19 s.
      withRetryAfter(fake, '19')
      const first = fake.hold({ method: 'GET', path: FOO })
      const second = fake.hold({ method: 'GET', path: FOO, nth: 2 })
      const put = fake.hold({ method: 'PUT', path: FOO })
      const switching = setManualNow('foo')
      await first.arrived
      first.respondWith(429, undefined)
      await runOnlyTimer('backoff')
      await second.arrived
      clock.advance(7_000)
      second.deliverNow()
      await put.arrived
      const sentAt = clock.now()
      expect(sentAt, 'the PUT is sent past the deadline').toBeGreaterThanOrEqual(26_000)
      put.hang()
      await runOnlyTimer('request')
      const outcome = await switching

      expect(outcome).toEqual({
        kind: 'failed',
        message: REQUEST_TIMED_OUT_MESSAGE,
        fallback: fallback('mcp-host', 'foo'),
        mayHaveSaved: true,
      })
      expect(writes(fake)).toHaveLength(1)
      expect(starts).toHaveLength(2)
      expect(starts[1]).toBeGreaterThanOrEqual(19_000)
      expect(Math.max(...starts), 'no attempt starts later').toBeLessThanOrEqual(BUDGET_MS)
      expect(clock.now(), 'the run ends').toBeLessThanOrEqual(BUDGET_MS + 2 * REQUEST_MS)
    })
  })

  describe('with a per-tool save (R12, R21, R22)', () => {
    it('T14 a per-tool save in flight and the switch both land', async () => {
      const fake = createFake({ modeCeiling: 'auto', tools: { ...BASE_TOOLS } })
      const toolsPut = fake.hold({ method: 'PUT', path: FOO })
      const saving = saveTools(toolsSave())
      await toolsPut.arrived
      const switched = await setManualNow('foo')
      toolsPut.deliverNow()
      const saved = await saving

      const [firstToolsPut, switchPut, toolsRetry] = writes(fake)
      expect(switched).toEqual(savedManual(switchPut.response?.body))
      expect(saved).toEqual({
        kind: 'saved',
        stored: fake.stored('foo'),
        via: 'response',
        readGeneration: 2,
      })
      // The per-tool PUT carried the version of a read before the switch's
      // write, so it met a 409; its retry read again and copied Manual.
      expect(writes(fake).map(entry => entry.response?.status)).toEqual([409, 200, 200])
      expect(writes(fake).map(entry => entry.versionSent)).toEqual(reads(fake).map(versionRead))
      expect(sentApproval(firstToolsPut)).toEqual({ modeCeiling: 'auto', tools: DRAFT_TOOLS })
      expect(sentApproval(toolsRetry)).toEqual({ modeCeiling: 'manual', tools: DRAFT_TOOLS })
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual', tools: DRAFT_TOOLS })
    })

    it('T22 a per-tool PUT read before the switch and applied after it is refused', async () => {
      const fake = createFake({ modeCeiling: 'auto', tools: { ...BASE_TOOLS } })
      const toolsPut = fake.hold({ method: 'PUT', path: FOO })
      const saving = saveTools(toolsSave())
      await toolsPut.arrived
      // The browser gives up on the per-tool PUT at 10 s; control-api still has it.
      toolsPut.hang()
      clock.advance(10_000)
      expect(await saving).toEqual({ kind: 'maybe', message: MAYBE })
      const switched = await setManualNow('foo')
      // control-api finishes the abandoned PUT after the switch's write.
      toolsPut.applyNow()
      await vi.waitFor(() => expect(writes(fake)[0].response?.status).toBe(409))

      const [abandoned, switchPut] = writes(fake)
      expect(switched).toEqual(savedManual(fake.stored('foo')))
      expect(switchPut.applied, "the switch's write").toBe(true)
      expect(abandoned).toMatchObject({ applied: false, delivered: false })
      expect(sentApproval(abandoned)).toEqual({ modeCeiling: 'auto', tools: DRAFT_TOOLS })
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual', tools: BASE_TOOLS })
    })

    it('C9 partner: a read in flight that saw Manual before a raise does not make the switch already', async () => {
      const fake = createFake({ modeCeiling: 'manual' })
      const otherHold = fake.hold({ method: 'GET', path: FOO })
      // Another reader of the Host, with no signal: a read without one would join it.
      const other = getHost('foo')
      await otherHold.arrived
      raiseCeiling(fake, 'auto')
      const switching = setManualNow('foo')
      otherHold.deliverNow()
      const outcome = await switching

      expect((await other).spec?.approval, 'what the other read saw').toEqual({
        modeCeiling: 'manual',
      })
      expect(outcome).toEqual(savedManual(fake.stored('foo')))
      expect(
        reads(fake).filter(entry => entry.arrived),
        'GET /hosts/foo arrivals'
      ).toHaveLength(2)
      expect(writes(fake).map(entry => entry.applied)).toEqual([true])
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual' })
    })
  })

  describe('failure (spec §6.3 step 6)', () => {
    it('budget out returns the kubectl fallback', async () => {
      const { fake, starts } = conflictingFake({ modeCeiling: 'auto' }, Infinity)
      // The run's own read names the namespace; the caller's is older.
      const outcome = await drive(setManualNow('foo', { namespace: 'from-the-page' }))

      expect(outcome).toEqual({
        kind: 'failed',
        message: putMessage(HOST_PUT_409),
        fallback: fallback('mcp-host', 'foo'),
        mayHaveSaved: false,
      })
      expect(writes(fake).every(entry => entry.response?.status === 409)).toBe(true)
      expect(writes(fake).map(entry => entry.versionSent)).toEqual(reads(fake).map(versionRead))
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'auto' })
      // It kept trying until the 20 s mark, and started nothing after it.
      expect(starts.length).toBeGreaterThan(7)
      expect(Math.max(...starts)).toBe(BUDGET_MS)
      expect(clock.now()).toBe(BUDGET_MS)
      expect(clock.pending(), 'timers left').toBe(0)
    })

    it('a backoff timer that fires late never starts an attempt after 20 s', async () => {
      // A throttled background tab: each backoff fires 3 s late, while the
      // request timeouts keep time.
      __setApprovalClockForTests(
        {
          ...clock,
          setTimeout: (fn, ms) => clock.setTimeout(fn, ms === REQUEST_MS ? ms : ms + 3_000),
        },
        seededRandom(17)
      )
      const { fake, starts } = conflictingFake({ modeCeiling: 'auto' }, Infinity)
      const outcome = await drive(setManualNow('foo'))

      expect(outcome).toEqual({
        kind: 'failed',
        message: putMessage(HOST_PUT_409),
        fallback: fallback('mcp-host', 'foo'),
        mayHaveSaved: false,
      })
      expect(Math.max(...starts), 'the last attempt start').toBeLessThanOrEqual(BUDGET_MS)
      // The last backoff fired after the 20 s mark, and the run ended there.
      expect(clock.now()).toBeGreaterThan(BUDGET_MS)
      expect(clock.pending(), 'timers left').toBe(0)
      expect(writes(fake).every(entry => entry.response?.status === 409)).toBe(true)
    })

    it('a 422 returns its field message and the fallback', async () => {
      // A model name with no provider: control-api validates the whole spec,
      // so a field the switch did not touch refuses it.
      const fake = createFake(
        { modeCeiling: 'auto' },
        { spec: { model: { name: 'claude-sonnet-4-6' } } }
      )
      const outcome = await setManualNow('foo')

      const [refusal] = (HOST_PUT_422.body as { errors: Array<{ field: string; message: string }> })
        .errors
      expect(outcome).toEqual({
        kind: 'failed',
        message: `${refusal.field}: ${refusal.message}`,
        fallback: fallback('mcp-host', 'foo'),
        mayHaveSaved: false,
      })
      expect(writes(fake).map(entry => [entry.applied, entry.response?.status])).toEqual([
        [false, 422],
      ])
      expect(reads(fake), 'no retry').toHaveLength(1)
    })

    it('an older Host CRD refuses Manual: failed with the older-CRD message and no command', async () => {
      // The v0.12.1 CRD lacks modeCeiling. control-api sends the switch's
      // write with strict field validation, and the apiserver refuses it:
      // control-api answers 422 approval_field_unsupported (spec B0 §6.3).
      // The how-to's command would store nothing there either.
      const fake = createFake({ modeCeiling: 'auto' }, { crd: 'v0.12.1' })
      const outcome = await setManualNow('foo')

      expect(outcome).toEqual({
        kind: 'failed',
        message: fieldsUnsupportedMessage(['spec.approval.modeCeiling']),
        fallback: null,
        mayHaveSaved: false,
      })
      expect(writes(fake).map(entry => [entry.applied, entry.response?.status])).toEqual([
        [false, 422],
      ])
      expect(reads(fake), 'no retry').toHaveLength(1)
      expect(clock.now(), 'no wait').toBe(0)
      expect(storedApproval(fake), 'nothing stored').toEqual({ modeCeiling: 'auto' })
    })

    it('a 403 on the PUT returns its formatted error and the fallback, with no retry', async () => {
      const fake = createFake({ modeCeiling: 'auto' })
      const put = fake.hold({ method: 'PUT', path: FOO })
      const switching = setManualNow('foo')
      await put.arrived
      put.respondWith(HOST_PUT_403.status, HOST_PUT_403.body)
      const outcome = await switching

      const message = putMessage(HOST_PUT_403)
      expect(message).toContain((HOST_PUT_403.body as { error: string }).error)
      expect(outcome).toEqual({
        kind: 'failed',
        message,
        fallback: fallback('mcp-host', 'foo'),
        mayHaveSaved: false,
      })
      expect(writes(fake), 'PUTs').toHaveLength(1)
      expect(reads(fake), 'reads').toHaveLength(1)
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'auto' })
    })

    describe('a 4xx on the read ends the run, as on the PUT (ruling 35)', () => {
      it('a 403 on the read ends the run at once with the fallback, with no PUT', async () => {
        const fake = createFake({ modeCeiling: 'auto' })
        const read = fake.hold({ method: 'GET', path: FOO })
        const switching = setManualNow('foo', { namespace: 'from-the-page' })
        await read.arrived
        // control-api's 403 envelope, recorded on a PUT.
        read.respondWith(HOST_PUT_403.status, HOST_PUT_403.body)
        const outcome = await drive(switching)
        const logged = fake.log.map(entry => [entry.kind, entry.response?.status])
        const waited = clock.now()

        // The message the real client gives the same read.
        const oracle = fake.hold({ method: 'GET', path: FOO })
        const message = getHost('foo', { signal: new AbortController().signal }).then(
          () => 'no error',
          (error: unknown) => (error as Error).message
        )
        await oracle.arrived
        oracle.respondWith(HOST_PUT_403.status, HOST_PUT_403.body)
        expect(logged, 'one read, no PUT').toEqual([['read', 403]])
        expect(waited, 'no wait').toBe(0)
        expect(backoffs()).toEqual([])
        expect(await message).not.toBe('no error')
        // No read succeeded, so the fallback names the caller's namespace.
        expect(outcome).toEqual({
          kind: 'failed',
          message: await message,
          fallback: fallback('from-the-page', 'foo'),
          mayHaveSaved: false,
        })
      })

      it('a 404 on the read ends the run at once with the fallback, with no PUT', async () => {
        // The fake's own 404 for a missing Host, pinned to the real route by
        // the contract test's missing-Host step.
        const fake = createFake({ modeCeiling: 'auto' })
        const outcome = await drive(setManualNow('gone'))
        const logged = fake.log.map(entry => [entry.kind, entry.response?.status])
        const waited = clock.now()

        // The message the real client gives the same read.
        const message = await getHost('gone', { signal: new AbortController().signal }).then(
          () => 'no error',
          (error: unknown) => (error as Error).message
        )
        expect(logged, 'one read, no PUT').toEqual([['read', 404]])
        expect(waited, 'no wait').toBe(0)
        expect(backoffs()).toEqual([])
        expect(message).not.toBe('no error')
        expect(outcome).toEqual({
          kind: 'failed',
          message,
          fallback: FALLBACK.replace('<name>', 'gone'),
          mayHaveSaved: false,
        })
      })

      it('a 401 on the read goes through the session path once and ends the run, with no PUT', async () => {
        const onSessionExpired = vi.fn()
        setGlobalAuthErrorHandler(onSessionExpired)
        const fake = createFake({ modeCeiling: 'auto' })
        const read = fake.hold({ method: 'GET', path: FOO })
        const switching = setManualNow('foo')
        await read.arrived
        // The session path reads the status only, so the answer carries no body.
        read.respondWith(401, undefined)
        const outcome = await drive(switching)

        expect(
          fake.log.map(entry => [entry.kind, entry.response?.status]),
          'one read, no PUT'
        ).toEqual([['read', 401]])
        expect(clock.now(), 'no wait').toBe(0)
        expect(backoffs()).toEqual([])
        expect(onSessionExpired).toHaveBeenCalledTimes(1)
        expect(outcome).toEqual({
          kind: 'failed',
          message: new AuthExpiredError().message,
          fallback: FALLBACK.replace('<name>', 'foo'),
          mayHaveSaved: false,
        })
      })
    })

    it('a read without a resourceVersion is never followed by a PUT', async () => {
      const fake = createFake({ modeCeiling: 'auto' })
      const read = fake.hold({ method: 'GET', path: FOO })
      const switching = setManualNow('foo')
      await read.arrived
      const unversioned = fake.stored('foo')
      delete unversioned.metadata.resourceVersion
      read.respondWith(200, unversioned)
      const outcome = await switching

      // Spec §6.5's refusal for a write that has no version to send.
      expect(outcome).toEqual({
        kind: 'failed',
        message: 'Reload the page to save',
        fallback: fallback('mcp-host', 'foo'),
        mayHaveSaved: false,
      })
      expect(reads(fake).map(entry => entry.delivered)).toEqual([true])
      expect(writes(fake), 'PUTs').toEqual([])
    })

    it.each([
      ['the namespace the caller passed', { namespace: 'tenant-a' }, fallback('tenant-a', 'foo')],
      ['the placeholder with no namespace given', {}, FALLBACK.replace('<name>', 'foo')],
    ])(
      'when no read answers, the fallback names %s',
      async (_name, options: { namespace?: string }, expected) => {
        const fake = silentReadsFake({ modeCeiling: 'auto' })
        const outcome: OffSwitchOutcome = await driveSilent(fake, setManualNow('foo', options))

        expect(outcome).toEqual({
          kind: 'failed',
          message: REQUEST_TIMED_OUT_MESSAGE,
          fallback: expected,
          mayHaveSaved: false,
        })
        expect(reads(fake).length).toBeGreaterThan(1)
        expect(reads(fake).every(entry => entry.arrived && !entry.delivered)).toBe(true)
        expect(writes(fake), 'PUTs').toEqual([])
        expect(backoffs().length, 'backoffs between the reads').toBe(reads(fake).length - 1)
        expect(clock.pending(), 'timers left').toBe(0)
      }
    )

    it('the fallback never puts a value that is not a Kubernetes name into the command', async () => {
      const fake = createFake({ modeCeiling: 'auto' })
      const outcome = await drive(setManualNow('a b', { namespace: 'ns;id' }))
      const logged = fake.log.map(entry => [entry.kind, entry.response?.status])

      // The message the real client gives the same read.
      const oracle = await getHost('a b', { signal: new AbortController().signal }).then(
        () => 'no error',
        (error: unknown) => (error as Error).message
      )
      expect(logged, "the switch's one read, and no PUT").toEqual([['read', 404]])
      expect(oracle).not.toBe('no error')
      expect(outcome).toEqual({
        kind: 'failed',
        message: oracle,
        fallback: FALLBACK,
        mayHaveSaved: false,
      })
    })
  })

  describe('failure after a PUT that may have stored Manual', () => {
    it('a PUT applied with no answer, then reads unanswered until the budget runs out: may have saved', async () => {
      // Every read after the first arrives and is never answered.
      let answered = 0
      const fake = createFake(
        { modeCeiling: 'auto' },
        {
          schedule: (point, entry) => {
            if (point !== 'delivery' || entry.kind !== 'read') return Promise.resolve()
            answered += 1
            return answered > 1 ? new Promise<void>(() => {}) : Promise.resolve()
          },
        }
      )
      const put = fake.hold({ method: 'PUT', path: FOO })
      const switching = setManualNow('foo')
      await put.arrived
      // control-api applies the write; its answer never comes.
      put.hang()
      put.applyNow()
      await vi.waitFor(() => expect(writes(fake)[0].applied).toBe(true))
      const outcome = await driveSilent(fake, switching)

      expect(outcome).toEqual({
        kind: 'failed',
        message: REQUEST_TIMED_OUT_MESSAGE,
        fallback: fallback('mcp-host', 'foo'),
        mayHaveSaved: true,
      })
      expect(storedApproval(fake), 'what the PUT stored').toEqual({ modeCeiling: 'manual' })
      expect(clock.now(), 'past the 20 s budget').toBeGreaterThanOrEqual(BUDGET_MS)
      expect(reads(fake).slice(1).length, 'reads after the PUT').toBeGreaterThan(0)
      expect(reads(fake).every((entry, index) => entry.delivered === (index === 0))).toBe(true)
      expect(clock.pending(), 'timers left').toBe(0)
    })

    it.each([
      ['a 403 on the next PUT', 'put-403'],
      ['a 422 on the next PUT', 'put-422'],
      ['a next read with no version', 'read-no-version'],
      ['a 403 on the next read', 'read-403'],
    ] as const)(
      'a PUT that got no answer, then %s: may have saved, and that PUT can still apply',
      async (_case, ending) => {
        const fake = createFake({ modeCeiling: 'auto' })
        const firstPut = fake.hold({ method: 'PUT', path: FOO })
        const secondPut = fake.hold({ method: 'PUT', path: FOO, nth: 2 })
        const secondRead = fake.hold({ method: 'GET', path: FOO, nth: 2 })
        const switching = setManualNow('foo')
        await firstPut.arrived
        // Not applied yet, and never answered: its 8 s timer ends it.
        firstPut.hang()
        await runOnlyTimer('request')
        // The backoff, then the next read.
        await runOnlyTimer('backoff')
        await secondRead.arrived
        let message: string
        if (ending === 'read-no-version') {
          const unversioned = fake.stored('foo')
          delete unversioned.metadata.resourceVersion
          secondRead.respondWith(200, unversioned)
          message = 'Reload the page to save'
        } else if (ending === 'read-403') {
          // control-api's 403 envelope, recorded on a PUT: a 4xx on the read
          // ends the run.
          secondRead.respondWith(HOST_PUT_403.status, HOST_PUT_403.body)
          message = await readMessage(fake, HOST_PUT_403)
          expect(message, "the client's message for the read").not.toBe('no error')
        } else {
          secondRead.deliverNow()
          await secondPut.arrived
          const answer = ending === 'put-403' ? HOST_PUT_403 : HOST_PUT_422
          secondPut.respondWith(answer.status, answer.body)
          const [refusal] = (
            HOST_PUT_422.body as { errors: Array<{ field: string; message: string }> }
          ).errors
          message =
            ending === 'put-403' ? putMessage(HOST_PUT_403) : `${refusal.field}: ${refusal.message}`
        }
        const outcome = await switching

        expect(outcome).toEqual({
          kind: 'failed',
          message,
          fallback: fallback('mcp-host', 'foo'),
          mayHaveSaved: true,
        })
        expect(storedApproval(fake), 'nothing stored when the run ended').toEqual({
          modeCeiling: 'auto',
        })
        // control-api still holds the first PUT; its version is still the
        // stored one, so it applies after the run has ended.
        firstPut.applyNow()
        await vi.waitFor(() => expect(writes(fake)[0].applied).toBe(true))
        expect(storedApproval(fake), 'what the first PUT stored').toEqual({
          modeCeiling: 'manual',
        })
      }
    )

    it("a PUT answered by the proxy's 504, then a PUT answer that is not Manual: not saved", async () => {
      // A 2xx answer that is not Manual is final for the run: a write that
      // changed the object moved the version, so every earlier PUT meets a 409,
      // and something that rewrote the ceiling would rewrite an earlier PUT the
      // same way. Here both answers are injected and nothing applies, so the
      // fake models neither case: the test pins the outcome the run reports.
      const fake = createFake({ modeCeiling: 'auto' })
      const firstPut = fake.hold({ method: 'PUT', path: FOO })
      const secondPut = fake.hold({ method: 'PUT', path: FOO, nth: 2 })
      const switching = setManualNow('foo')
      await firstPut.arrived
      firstPut.respondWith(PROXY_504.status, PROXY_504.body)
      await runOnlyTimer('backoff')
      await secondPut.arrived
      secondPut.respondWith(200, fake.stored('foo'))
      const outcome = await switching

      expect(outcome).toEqual({
        kind: 'failed',
        message: notStoredMessage(['modeCeiling']),
        fallback: fallback('mcp-host', 'foo'),
        mayHaveSaved: false,
      })
      expect(writes(fake).map(entry => entry.response?.status)).toEqual([504, 200])
    })

    it.each<[string, (put: FakeHold) => Promise<void>]>([
      [
        "answered by control-api's 500",
        async put => put.respondWith(CONTROL_API_500.status, CONTROL_API_500.body),
      ],
      [
        "answered by the proxy's 504",
        async put => put.respondWith(PROXY_504.status, PROXY_504.body),
      ],
      ['whose answer was lost', async put => put.dropResponse()],
      [
        'with no answer in 8 s',
        async put => {
          put.hang()
          await runOnlyTimer('request')
        },
      ],
    ])(
      'a PUT %s, then the older-CRD 422: Manual was not saved, with no command (B0 review)',
      async (_name, end) => {
        // The v0.12.1 CRD lacks modeCeiling, and every PUT of the run sends it
        // under strict field validation. Whatever became of the first PUT's
        // answer, it stored nothing either: the 422 settles the ceiling.
        const fake = createFake({ modeCeiling: 'auto' }, { crd: 'v0.12.1' })
        const put = fake.hold({ method: 'PUT', path: FOO })
        const switching = setManualNow('foo')
        await put.arrived
        await end(put)
        const outcome = await drive(switching)

        const message = fieldsUnsupportedMessage(['spec.approval.modeCeiling'])
        expect(outcome).toEqual({ kind: 'failed', message, fallback: null, mayHaveSaved: false })
        // The lead the tab and the root toast show for it, then the older-CRD
        // hint (spec §6.3 B1).
        expect(offSwitchFailedText(outcome as FailedOffSwitch)).toBe(
          `Manual was not saved. ${message} ${OLDER_CRD_HINT_TEXT}`
        )
        expect(writes(fake), 'a PUT per attempt').toHaveLength(2)
        expect(writes(fake)[1]).toMatchObject({
          applied: false,
          delivered: true,
          response: { status: 422 },
        })
        expect(reads(fake), 'a fresh read per attempt').toHaveLength(2)
        expect(storedApproval(fake), 'nothing stored').toEqual({ modeCeiling: 'auto' })
      }
    )
  })
})
