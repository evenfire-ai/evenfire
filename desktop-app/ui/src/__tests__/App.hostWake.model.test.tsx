// @vitest-environment jsdom
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import fc from 'fast-check'
import type { AsyncCommand, Scheduler } from 'fast-check'
import { CATALOG_HEAD_COOLDOWN_MS, CATALOG_LAG_GRACE_MS } from '@constants/sessionCatalog'
import { serverSessionMessages } from '@hooks/domain/__tests__/__fixtures__/catalogFixtures'
import {
  ipcHostWaking,
  ipcHttpError,
  ipcWakeAnswer,
} from '@hooks/domain/__tests__/__fixtures__/ipcErrors'
import type { SessionMessagesResult, WakeHostResult } from '../../../src/types'
import {
  A,
  B,
  X,
  Y,
  Z,
  bootApp,
  formatTimeline,
  installShellBridge,
  scheduleShellReads,
  seedTranscripts,
  setUpShellEnvironment,
  settle,
  tearDownShellEnvironment,
  useFakeClockSettle,
} from './__fixtures__/appShellHarness'
import type { AppRecorder } from './__fixtures__/appViewModelRecorder'

/**
 * Model-based oracle of the host wake on the open chat.
 *
 * The real `App` and coordinator run over the shell harness bridge. Each agent
 * is its own host, played by a fake host with state: up or asleep, and a mode
 * for how it answers a wake while asleep. `normal` answers 202 and may come up
 * later; `cr-active` says `active` (its resource is active) while every read
 * still fails with `host_waking`, because the pod does not answer; with
 * `unavailable`, main gives up on the wake. A chat can also be unreachable
 * with its host up (rpc-proxy's 504 when forwarding to the pod).
 *
 * `fc.scheduler()` owns `wakeHost`, `loadSessionMessages` and
 * `getHostStatus`, and each answer is computed from the host state when the
 * scheduler releases it, so a host that comes up between a request and its
 * answer is seen. After boot it also owns the reads the shell harness serves
 * (`getIndex`, the local `loadMessages`, `setLastActive` and
 * `catalog.listSessions`, through `scheduleShellReads`), so a wake answer can
 * land before the opening's local page, and a gesture while another agent's
 * index or a local page is still on its way. `getIndex` is the harness's fixed
 * answer and `catalog.listSessions` is served by the harness's catalog server
 * from the harness's chat rows; `loadMessages` and `setLastActive` hit the
 * bridge's real chat store when issued, and only their delivery waits for the scheduler, so a
 * rest also waits for every chat store call in flight (on a slow disk the
 * scheduler would otherwise hold an answer that is not there yet). The renderer's timers (retries while a host wakes, the re-emission,
 * the deadline and its probe) run on fake timers that only the commands move.
 * One source of nondeterminism remains, so a seed does not always replay the
 * same run: the wake store orders instants with the real `performance.now()`.
 *
 * Gestures: open a session from the sidebar (also the one already open), pick
 * an agent explicitly, press Retry when one is visible. Server events: a host
 * comes up (only after something asked it to wake) or falls asleep, its wake
 * mode changes, a chat becomes unreachable or reachable. Time: clock advances
 * and answers released between gestures. A gesture ends at rest, after one or
 * two released answers, or right away, so the next one lands inside the awaits
 * of the previous.
 *
 * At every rest, against the model's own record of the gestures:
 * - the active chat is the last one the user opened (only the user moves it);
 * - the intent wakes (non-fresh) since the previous rest are exactly the
 *   gestures that opened another chat or picked an agent; reopening the open
 *   chat sends none. A click on a chat while an earlier gesture is unfinished
 *   may or may not reuse the open switch, so that window is only bounded
 *   above. An agent pick sends its own wake at once but cancels an earlier
 *   opening that has not sent its wake yet (opening another agent's chat wakes
 *   its host only after reading that agent's index): the wakes still missing
 *   when the pick lands may be lost, and no more.
 * At the final rest, once every answer and timer has run, additionally:
 * - no host is still shown as waking, since its wait is bounded;
 * - an offline indicator or a "could not wake" banner always carries an
 *   enabled Retry;
 * - with neither shown, the chat shows text the host returned to a read the
 *   app issued after the user opened it: text the cache painted proves
 *   nothing about the host;
 * - a wake banner never stands over a host that answered after the last wake
 *   answer it gave while asleep.
 *
 * Left to scenario tests: access holds and their release, auth or team
 * changes, sends and activity events as proofs of life, the one availability
 * wake per opening, and main's HTTP cache. The session catalog is exercised
 * deliberately only through two fixed paths below (a late page within the lag
 * grace, a focus head past it); in the random runs `catalog.listSessions`
 * answers in the scheduler's order and is neither a wake nor a proof of life.
 *
 * Runs: WAKE_MODEL_RUNS (default 60) × up to 16 commands, plus fixed paths.
 */

const RUNS = Number(process.env.WAKE_MODEL_RUNS ?? 60)

/** The real `setTimeout`, taken before the runs fake timers: it plays a slow disk. */
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout
/** Latency of a slow CI disk, enough for an unawaited store call to outlast a settle. */
const SLOW_DISK_MS = 15
/** Rounds of chat store calls a rest waits through; more means the app keeps calling it. */
const STORE_SETTLE_ROUNDS = 60
/** Real time one round may wait; a chat store call that outlasts it is stuck. */
const STORE_ROUND_BOUND_MS = 5_000

const recorder = vi.hoisted((): AppRecorder => ({ timeline: [], step: 'boot' }))

vi.mock('@hooks/useAppController', async importOriginal => {
  const mod = await importOriginal<typeof import('@hooks/useAppController')>()
  const { recordingUseAppController } = await import('./__fixtures__/appViewModelRecorder')
  return { ...mod, useAppController: recordingUseAppController(mod.useAppController, recorder) }
})

// ─── Fake hosts ──────────────────────────────────────────────────────────────

type Agent = typeof A | typeof B
type Mode = 'normal' | 'cr-active' | 'unavailable'
type ChatRef = { agentRef: Agent; chatId: string }
const CHATS: ChatRef[] = [
  { agentRef: A, chatId: X },
  { agentRef: A, chatId: Y },
  { agentRef: B, chatId: Z },
]

/** Longer than the wake request timeout + the deadline + the probe timeout. */
const WAKING_BOUND_MS = 110_000

/** Text the host returns for one read; `issued` numbers the read in call order. */
const hostText = (agentRef: string, chatId: string, issued: number) =>
  `[host transcript of ${agentRef}/${chatId} #${issued}]`
const HOST_TEXT = /\[host transcript of ([^/\]]+)\/([^ \]]+) #(\d+)\]/g
const TEXT_SLOT = '[host text slot]'

type Host = {
  up: boolean
  mode: Mode
  /** Something asked this host to wake since it fell asleep (a 202, or a held read). */
  wakeAsked: boolean
  /**
   * Release order of the latest proof of life, and of the latest wake answer
   * given while the host slept. Only such an answer can open a wait that no
   * later answer of the host closes; an `active` from a host that is up cannot.
   */
  lastAliveSeq: number
  lastSleepingWakeAnswerSeq: number
}

/** Answers built once per property run from the real producers. */
type Answers = {
  active: WakeHostResult
  wakeRequested: WakeHostResult
  asleep: Error
  unreachable: Error
  transcripts: Map<string, SessionMessagesResult>
}

type Stats = {
  freshTranscript: number
  failedBanner: number
  offlineIndicator: number
  reemission: number
  hostUp: number
  /** Local pages delivered after a wake answer of their host released while they were held. */
  localPageAfterWake: number
  /** Gestures made while a local read (index or page) was held by the scheduler. */
  gestureDuringLocalRead: number
  /**
   * Rests where an agent pick had cancelled an opening before it sent its
   * wake. Reported only: random runs reach it a few times in 60, so the fixed
   * path below is what guarantees that window is walked.
   */
  openingCancelledByPick: number
}
const stats: Stats = {
  freshTranscript: 0,
  failedBanner: 0,
  offlineIndicator: 0,
  reemission: 0,
  hostUp: 0,
  localPageAfterWake: 0,
  gestureDuringLocalRead: 0,
  openingCancelledByPick: 0,
}
/** Every rest, fixed paths included, where a pick cancelled an opening's wake. */
let cancelledOpeningsAtRest = 0
type ScheduledOrderStat = 'localPageAfterWake' | 'gestureDuringLocalRead' | 'openingCancelledByPick'

type Real = {
  bridge: ReturnType<typeof installShellBridge>
  scheduler: Scheduler
  answers: Answers
  hosts: Record<Agent, Host>
  /** Chats whose reads rpc-proxy cannot forward (504) although their host is up. */
  unreachable: Set<string>
  seq: { value: number }
  /** Reads of `loadSessionMessages` issued so far, in call order. */
  readsIssued: { value: number }
  /** Fake-clock time of the latest wake answer released. */
  lastWakeAnswerAt: { value: number }
  clock: { value: number }
  atRest: boolean
  /** Chat store calls (real files) still running, by method; no rest while one is. */
  storeIo: Map<Promise<unknown>, string>
  /** Real delay added before every chat store call. */
  storeLatencyMs: number
  /** Coverage only: wake answers released per host, and local reads the scheduler holds. */
  wakeAnswers: Map<string, number>
  localReadsHeld: { value: number }
  /** Only the random property counts the orders the scheduled local reads reach. */
  countsScheduledOrders: boolean
  /** Catalog pages a fixed path holds back until it releases them (`listSessions`). */
  catalog: { held: boolean; waiting: Array<() => void> }
}

type Model = {
  /** The chat the user opened last, or null after an agent pick. */
  active: ChatRef | null
  /** `readsIssued` when the user opened the active chat. */
  openedAtRead: number
  /** Intent-wake count at the previous rest, and what the gestures since add. */
  /**
   * `mayLose`: intent wakes of earlier openings that had not gone out when an
   * agent pick landed, so the pick may have cancelled them.
   */
  window: { base: number; expected: number; exact: boolean; mayLose: number }
}

const transcriptKey = (agentRef: string, chatId: string) => `${agentRef}/${chatId}`

async function buildAnswers(): Promise<Answers> {
  const transcripts = new Map<string, SessionMessagesResult>()
  for (const { agentRef, chatId } of CHATS) {
    transcripts.set(
      transcriptKey(agentRef, chatId),
      await serverSessionMessages(agentRef, chatId, {
        state: 'idle',
        turns: [
          {
            number: 1,
            user_input: 'hello',
            response: TEXT_SLOT,
            started_at: '2026-11-20T10:00:00Z',
            completed_at: '2026-11-20T10:00:05Z',
          },
        ],
      })
    )
  }
  return {
    active: await ipcWakeAnswer('active'),
    wakeRequested: await ipcWakeAnswer('wake-requested'),
    asleep: await ipcHttpError('rpc:getHostStatus', 500, 'Internal Server Error', {
      error: 'Internal Server Error',
    }),
    unreachable: await ipcHttpError('rpc:loadSessionMessages', 504, 'Gateway Timeout', {
      error: 'Host request timed out',
    }),
    transcripts,
  }
}

/** The real producer's transcript with this read's text in its one turn. */
function transcriptFor(
  answers: Answers,
  agentRef: string,
  chatId: string,
  issued: number
): SessionMessagesResult {
  const template = structuredClone(answers.transcripts.get(transcriptKey(agentRef, chatId))!)
  for (const turn of template.turns) {
    if (turn.response === TEXT_SLOT) turn.response = hostText(agentRef, chatId, issued)
  }
  return template
}

/**
 * Tracks every chat store call so a rest waits for it. With `storeLatencyMs`,
 * each call first waits that long on the real clock, as on a slow disk.
 */
function trackChatStore(real: Real) {
  const { bridge } = real
  for (const method of Object.keys(bridge.chat)) {
    const served = bridge.chat[method]?.getMockImplementation?.() as
      | ((...args: unknown[]) => unknown)
      | undefined
    if (!served) continue
    bridge.chat[method].mockImplementation((...args: unknown[]) => {
      const call =
        real.storeLatencyMs > 0
          ? new Promise(resolve => realSetTimeout(resolve, real.storeLatencyMs)).then(() =>
              served(...args)
            )
          : Promise.resolve(served(...args))
      const tracked: Promise<unknown> = call.then(
        () => undefined,
        () => undefined
      )
      real.storeIo.set(tracked, method)
      void tracked.then(() => real.storeIo.delete(tracked))
      return call
    })
  }
}

function installFakeHosts(real: Real) {
  const { bridge, scheduler, hosts, seq, answers } = real
  const released = <T,>(label: string, answer: () => T | Promise<T>): Promise<T> =>
    scheduler.schedule(Promise.resolve(), label).then(answer)

  bridge.rpc.wakeHost.mockImplementation((agentRef: Agent, options?: { fresh?: boolean }) => {
    if (options?.fresh === true && real.hosts[agentRef] && isReemission(agentRef)) {
      stats.reemission += 1
    }
    return released(`wakeHost(${agentRef}${options?.fresh ? ', fresh' : ''})`, () => {
      const host = hosts[agentRef]
      real.lastWakeAnswerAt.value = real.clock.value
      real.wakeAnswers.set(agentRef, (real.wakeAnswers.get(agentRef) ?? 0) + 1)
      if (host.up) return answers.active
      host.lastSleepingWakeAnswerSeq = ++seq.value
      if (host.mode === 'cr-active') return answers.active
      if (host.mode === 'unavailable') {
        // Main's own projection of a wake it gave up on; `AppService` cannot
        // load outside Electron main, and its tests pin this shape.
        return { status: 'unavailable', reason: 'http-error', ageMs: 0 } as WakeHostResult
      }
      host.wakeAsked = true
      return answers.wakeRequested
    })
  })
  bridge.rpc.loadSessionMessages.mockImplementation(
    (_hostRef: string, agentRef: Agent, chatId: string) => {
      const issued = ++real.readsIssued.value
      return released(`loadSessionMessages(${agentRef}/${chatId} #${issued})`, () => {
        const host = hosts[agentRef]
        if (!host.up) {
          // rpc-proxy held the read and asked the host to wake, then gave up.
          if (host.mode === 'normal') host.wakeAsked = true
          throw ipcHostWaking('rpc:loadSessionMessages', agentRef)
        }
        if (real.unreachable.has(chatId)) throw answers.unreachable
        host.lastAliveSeq = ++seq.value
        return transcriptFor(answers, agentRef, chatId, issued)
      })
    }
  )
  bridge.rpc.getHostStatus.mockImplementation((agentRef: Agent) =>
    released(`getHostStatus(${agentRef})`, () => {
      const host = hosts[agentRef]
      if (!host.up) throw answers.asleep
      host.lastAliveSeq = ++seq.value
      return { hostRef: agentRef, state: 'ready' }
    })
  )
}

/**
 * Puts the harness's local reads under the scheduler (after boot, like the
 * All sessions oracle). The opening reads its local page before it asks the
 * host for anything but after it sends the intent wake, and opening another
 * agent's chat reads that agent's index before the switch even starts, so the
 * orders this reaches are a wake answer before the local page and a gesture
 * while a local read is still held; both are counted. Call it before
 * `installFakeHosts`, which owns `loadSessionMessages`.
 */
function scheduleLocalReads(real: Real) {
  const { bridge } = real
  scheduleShellReads(bridge, fn => real.scheduler.scheduleFunction(fn))
  for (const method of ['getIndex', 'loadMessages'] as const) {
    const scheduled = bridge.chat[method].getMockImplementation() as (
      ...args: unknown[]
    ) => Promise<unknown>
    bridge.chat[method].mockImplementation((...args: unknown[]) => {
      const agentRef = String(args[0])
      const wakesBefore = real.wakeAnswers.get(agentRef) ?? 0
      real.localReadsHeld.value += 1
      return scheduled(...args).finally(() => {
        real.localReadsHeld.value -= 1
        if (method === 'loadMessages' && (real.wakeAnswers.get(agentRef) ?? 0) > wakesBefore) {
          noteCoverage(real, 'localPageAfterWake')
        }
      })
    })
  }
}

function noteCoverage(real: Real, stat: ScheduledOrderStat) {
  if (real.countsScheduledOrders) stats[stat] += 1
}

/** Counts a gesture that lands while the scheduler still holds a local read. */
function noteGesture(real: Real) {
  if (real.localReadsHeld.value > 0) noteCoverage(real, 'gestureDuringLocalRead')
}

/**
 * Lets a fixed path hold session catalog pages (`catalog.listSessions`, the
 * read behind the chat list) back, so one lands after the opening it raced has
 * settled, as a slow catalog would.
 */
function holdableCatalog(real: Real) {
  const { catalog } = real.bridge
  const served = catalog.listSessions.getMockImplementation() as (
    ...args: unknown[]
  ) => Promise<unknown>
  catalog.listSessions.mockImplementation((...args: unknown[]) =>
    real.catalog.held
      ? new Promise<void>(resolve => real.catalog.waiting.push(resolve)).then(() => served(...args))
      : served(...args)
  )
}

/**
 * A fresh wake that a timer sends while the host is waking is the store's
 * re-emission: the availability wake of a retry is only asked on an idle host,
 * and a retry that finds the host waking asks none.
 */
let advancing = false
function isReemission(agentRef: Agent): boolean {
  return advancing && recorder.vm?.hostWakeStore.hostWakePhase(agentRef) === 'waking'
}

const rpcCalls = (real: Real) =>
  real.bridge.rpc.wakeHost.mock.calls.length +
  real.bridge.rpc.loadSessionMessages.mock.calls.length +
  real.bridge.rpc.getHostStatus.mock.calls.length

const intentWakes = (real: Real) =>
  (real.bridge.rpc.wakeHost.mock.calls as Array<[string, { fresh?: boolean } | undefined]>).filter(
    ([, options]) => options?.fresh !== true
  ).length

// ─── Settling ────────────────────────────────────────────────────────────────

function chatStoreNotSettled(real: Real, why: string): Error {
  return new Error(
    `the chat store did not settle: ${why}\npending: ${[...real.storeIo.values()].join(', ')}`
  )
}

/** Waits for every chat store call in flight, and for the ones those calls lead to. */
async function settleChatStore(real: Real) {
  for (let round = 0; round < STORE_SETTLE_ROUNDS; round += 1) {
    if (real.storeIo.size === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const stuck = new Promise<true>(resolve => {
      timer = realSetTimeout(() => resolve(true), STORE_ROUND_BOUND_MS)
    })
    let timedOut = false
    await act(async () => {
      timedOut =
        (await Promise.race([Promise.all([...real.storeIo.keys()]).then(() => false), stuck])) ===
        true
    })
    realClearTimeout(timer)
    if (timedOut) throw chatStoreNotSettled(real, `a call ran past ${STORE_ROUND_BOUND_MS}ms`)
    await settle(2)
  }
  if (real.storeIo.size > 0) {
    throw chatStoreNotSettled(real, `still called after ${STORE_SETTLE_ROUNDS} rounds`)
  }
}

async function releaseAll(real: Real) {
  for (let round = 0; round < 60; round += 1) {
    await settle(2)
    await settleChatStore(real)
    if (real.scheduler.count() === 0) {
      await settle(4)
      if (real.scheduler.count() === 0 && real.storeIo.size === 0) return
    }
    await act(async () => {
      await real.scheduler.waitAll()
    })
  }
  throw new Error(`the scheduler did not drain\n${real.scheduler.report().join('\n')}`)
}

async function releaseSome(real: Real, count: number) {
  for (let step = 0; step < count && real.scheduler.count() > 0; step += 1) {
    await act(async () => {
      await real.scheduler.waitOne()
    })
    await settle(1)
  }
}

async function advance(real: Real, ms: number) {
  real.clock.value += ms
  advancing = true
  try {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
    })
  } finally {
    advancing = false
  }
  await settle(2)
}

type Settle = 'rest' | 'raw' | 1 | 2
const settleArb = fc.constantFrom<Settle>('rest', 'rest', 'raw', 1, 2)

async function finish(m: Model, real: Real, mode: Settle, label: string) {
  if (mode === 'rest') {
    await releaseAll(real)
    real.atRest = true
    assertAtEveryRest(m, real, label)
    return
  }
  if (mode === 'raw') await settle(1)
  else await releaseSome(real, mode)
  real.atRest = false
}

/**
 * The final rest: every answer released and every timer run, until nothing
 * new is asked, no timer is added and the latest wake answer is older than the
 * bound on waking.
 */
async function drainToRest(real: Real) {
  const signature = () =>
    `${rpcCalls(real)}:${real.seq.value}:${real.scheduler.count()}:${vi.getTimerCount()}`
  let quiet = 0
  for (let round = 0; round < 40; round += 1) {
    const before = signature()
    await releaseAll(real)
    await advance(real, 16_000)
    await releaseAll(real)
    const waitedLongEnough = real.clock.value - real.lastWakeAnswerAt.value > WAKING_BOUND_MS
    quiet = signature() === before ? quiet + 1 : 0
    if (quiet >= 2 && waitedLongEnough) {
      real.atRest = true
      return
    }
  }
  throw new Error(`the app did not come to rest\n${real.scheduler.report().join('\n')}`)
}

// ─── Assertions at rest ──────────────────────────────────────────────────────

function composerDock(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.agent-chat-composer-dock')
}

/** At every rest: only the user moves the active chat; intent wakes are the gestures'. */
function assertAtEveryRest(m: Model, real: Real, label: string) {
  expect(recorder.vm?.activeChatId ?? null, formatTimeline(recorder, label)).toBe(
    m.active?.chatId ?? null
  )
  const sent = intentWakes(real) - m.window.base
  const { expected, exact, mayLose } = m.window
  if (!exact) expect(sent, `intent wakes · ${label}`).toBeLessThanOrEqual(expected)
  else if (mayLose === 0) expect(sent, `intent wakes · ${label}`).toBe(expected)
  else {
    expect(sent, `intent wakes · ${label}`).toBeGreaterThanOrEqual(expected - mayLose)
    expect(sent, `intent wakes · ${label}`).toBeLessThanOrEqual(expected)
    if (sent < expected) {
      cancelledOpeningsAtRest += 1
      noteCoverage(real, 'openingCancelledByPick')
    }
  }
  m.window = { base: intentWakes(real), expected: 0, exact: true, mayLose: 0 }
}

function assertFinalRest(m: Model, real: Real, label: string) {
  assertAtEveryRest(m, real, label)
  if (!m.active) return
  const { agentRef, chatId } = m.active
  const host = real.hosts[agentRef]
  const dock = composerDock()
  const banner = dock?.querySelector<HTMLElement>('.agent-chat-wake-banner') ?? null
  const indicator = dock?.querySelector<HTMLElement>('.agent-chat-sync-indicator--offline') ?? null
  const waking = banner?.textContent?.includes('Waking up the agent') ?? false
  const failed = banner?.textContent?.includes('Could not wake the agent') ?? false
  const enabledRetry = (container: HTMLElement | null) =>
    container !== null &&
    within(container)
      .queryAllByRole('button', { name: 'Retry' })
      .some(button => !(button as HTMLButtonElement).disabled)
  const shown = [...(screen.getByTestId('message-list').textContent ?? '').matchAll(HOST_TEXT)]
    .filter(([, agent, chat]) => agent === agentRef && chat === chatId)
    .map(([, , , issued]) => Number(issued))
  const freshText = shown.some(issued => issued > m.openedAtRead)
  const report = `${label}: host=${JSON.stringify(host)} banner=${banner?.textContent ?? '-'} indicator=${indicator?.textContent ?? '-'} shown=${shown.join(',')} openedAtRead=${m.openedAtRead}${formatTimeline(recorder, label)}`

  expect(waking, `still waking at rest · ${report}`).toBe(false)
  if (failed) expect(enabledRetry(banner), `failed banner without Retry · ${report}`).toBe(true)
  if (indicator) {
    expect(enabledRetry(indicator), `offline indicator without Retry · ${report}`).toBe(true)
  }
  if (!failed && !indicator) {
    expect(freshText, `neither Retry nor a transcript read since opening · ${report}`).toBe(true)
  }
  if (banner) {
    expect(
      host.lastAliveSeq < host.lastSleepingWakeAnswerSeq,
      `wake banner over a host that answered · ${report}`
    ).toBe(true)
  }
  if (failed) stats.failedBanner += 1
  if (indicator) stats.offlineIndicator += 1
  if (!failed && !indicator && freshText) stats.freshTranscript += 1
}

// ─── Commands ────────────────────────────────────────────────────────────────

type Cmd = AsyncCommand<Model, Real>

const command = (
  name: string,
  check: (m: Readonly<Model>) => boolean,
  run: (m: Model, real: Real) => Promise<void>
): Cmd => ({ check, run, toString: () => name })

const openChat = (pick: number, mode: Settle) => {
  const target = CHATS[pick % CHATS.length]!
  return command(
    `OpenChat(${target.agentRef}/${target.chatId}, ${mode})`,
    () => true,
    async (m, real) => {
      const reopensOpenChat =
        m.active?.agentRef === target.agentRef && m.active.chatId === target.chatId
      if (!reopensOpenChat) {
        m.window.expected += 1
        m.openedAtRead = real.readsIssued.value
      }
      // With an earlier gesture unfinished, the app may still show another
      // chat (and open a new switch) or already show this one (and reuse it).
      if (!real.atRest) m.window.exact = false
      const row = document.querySelector<HTMLElement>(
        `[data-testid="latest-session-row"][data-agent-ref="${target.agentRef}"][data-chat-id="${target.chatId}"]`
      )
      expect(row, formatTimeline(recorder, `row ${target.chatId}`)).toBeTruthy()
      noteGesture(real)
      fireEvent.click(within(row!).getByRole('button', { name: /^Open / }))
      m.active = { ...target }
      await finish(m, real, mode, `OpenChat(${target.chatId})`)
    }
  )
}

const pickAgent = (agentRef: Agent, mode: Settle) =>
  command(
    `PickAgent(${agentRef}, ${mode})`,
    () => true,
    async (m, real) => {
      // The pick's own wake goes out at once; what it can cancel is an earlier
      // opening still reading its agent's index, whose wake has not gone out.
      if (!real.atRest) {
        const sentSoFar = intentWakes(real) - m.window.base
        // A max, not a sum: a later pick sees the same pending opening again.
        // An exact window has at most one (a click without a rest makes it
        // inexact), and every pick's own wake goes out at once.
        m.window.mayLose = Math.max(m.window.mayLose, m.window.expected - sentSoFar)
      }
      m.window.expected += 1
      noteGesture(real)
      act(() => {
        recorder.vm!.handleSelectChatAgent(agentRef, { selectLatest: false })
      })
      m.active = null
      await finish(m, real, mode, `PickAgent(${agentRef})`)
    }
  )

const pressRetry = (mode: Settle) =>
  command(
    `Retry(${mode})`,
    m => m.active !== null,
    async (m, real) => {
      const dock = composerDock()
      const retry = dock
        ? within(dock)
            .queryAllByRole('button', { name: 'Retry' })
            .find(button => !(button as HTMLButtonElement).disabled)
        : undefined
      if (!retry) return
      noteGesture(real)
      fireEvent.click(retry)
      await finish(m, real, mode, 'Retry')
    }
  )

const hostUp = (agentRef: Agent) =>
  command(
    `HostUp(${agentRef})`,
    () => true,
    async (_m, real) => {
      const host = real.hosts[agentRef]
      // A sleeping host comes up only when something asked it to wake.
      if (host.up || host.mode !== 'normal' || !host.wakeAsked) return
      host.up = true
      stats.hostUp += 1
    }
  )

const hostSleeps = (agentRef: Agent) =>
  command(
    `HostSleeps(${agentRef})`,
    () => true,
    async (_m, real) => {
      const host = real.hosts[agentRef]
      host.up = false
      host.wakeAsked = false
    }
  )

const setMode = (agentRef: Agent, mode: Mode) =>
  command(
    `SetMode(${agentRef}, ${mode})`,
    () => true,
    async (_m, real) => {
      real.hosts[agentRef].mode = mode
    }
  )

const toggleUnreachable = (pick: number) => {
  const target = CHATS[pick % CHATS.length]!
  return command(
    `ToggleUnreachable(${target.chatId})`,
    () => true,
    async (_m, real) => {
      if (real.unreachable.has(target.chatId)) real.unreachable.delete(target.chatId)
      else real.unreachable.add(target.chatId)
    }
  )
}

const advanceClock = (ms: number) =>
  command(
    `Advance(${ms / 1000}s)`,
    () => true,
    async (_m, real) => {
      await advance(real, ms)
    }
  )

const holdCatalog = command(
  'HoldCatalog',
  () => true,
  async (_m, real) => {
    real.catalog.held = true
  }
)

const releaseCatalog = command(
  'ReleaseCatalog',
  () => true,
  async (_m, real) => {
    // A path that holds nothing would no longer test a late page.
    expect(real.catalog.waiting.length, 'no catalog page was held').toBeGreaterThan(0)
    real.catalog.held = false
    for (const release of real.catalog.waiting.splice(0)) release()
    await settle(2)
  }
)

/** Slack past the lag grace, so a local event a few seconds late still falls outside it. */
const PAST_LAG_GRACE_MS = CATALOG_LAG_GRACE_MS + 10_000

/**
 * The window regains focus once the opening has been quiet for longer than the
 * catalog's lag grace, so the head that `focus` asks for is issued past it.
 * Checks that the head's idle row replaced the open chat's `offline` session
 * state, which the wake banner hides from the composer.
 */
const focusPastLagGrace = command(
  'FocusPastLagGrace',
  m => m.active !== null,
  async (m, real) => {
    const offlineMode = () =>
      recorder.vm?.sessionStateByChatId[m.active!.chatId]?.offlineMode === true
    await releaseAll(real)
    await advance(real, PAST_LAG_GRACE_MS)
    await releaseAll(real)
    // Path guard: an opening that did not leave the chat offline gives the
    // head nothing to replace.
    expect(
      offlineMode(),
      formatTimeline(recorder, 'path guard: the chat is not offline before the head')
    ).toBe(true)
    const heads = real.bridge.catalog.listSessions.mock.calls.length
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await settle(2)
    // A focus inside the head cooldown would ask nothing and test nothing.
    expect(
      real.bridge.catalog.listSessions.mock.calls.length,
      'focus asked the catalog for no head'
    ).toBeGreaterThan(heads)
    await releaseAll(real)
    // Path guard: a head dropped by the lag grace (or by anything else) would
    // leave the chat offline and the final rest would not test the page.
    expect(
      offlineMode(),
      formatTimeline(
        recorder,
        'path guard: the past-grace head was not applied; the chat is still offline'
      )
    ).toBe(false)
  }
)

/** Answers arrive on their own, between gestures, in the scheduler's order. */
const releaseAnswers = (count: number) =>
  command(
    `Release(${count})`,
    () => true,
    async (_m, real) => {
      await releaseSome(real, count)
    }
  )

const agentArb = fc.constantFrom<Agent>(A, B)
const commandArbs = [
  fc.tuple(fc.nat(CHATS.length - 1), settleArb).map(([p, s]) => openChat(p, s)),
  fc.tuple(fc.nat(CHATS.length - 1), settleArb).map(([p, s]) => openChat(p, s)),
  fc.tuple(agentArb, settleArb).map(([agent, s]) => pickAgent(agent, s)),
  settleArb.map(pressRetry),
  agentArb.map(hostUp),
  agentArb.map(hostUp),
  agentArb.map(hostSleeps),
  fc
    .tuple(agentArb, fc.constantFrom<Mode>('normal', 'cr-active', 'unavailable'))
    .map(([agent, mode]) => setMode(agent, mode)),
  fc.constantFrom(3_000, 15_000, 45_000, 100_000).map(advanceClock),
  fc.constantFrom(1, 2).map(releaseAnswers),
  fc.nat(CHATS.length - 1).map(toggleUnreachable),
]

// ─── Runs ────────────────────────────────────────────────────────────────────

async function setup(
  scheduler: Scheduler,
  asleep: Record<Agent, boolean>,
  storeLatencyMs: number,
  countsScheduledOrders: boolean
) {
  setUpShellEnvironment(recorder)
  const bridge = installShellBridge()
  await seedTranscripts(CHATS.map(chat => ({ agentRef: chat.agentRef, id: chat.chatId })))
  const answers = await buildAnswers()
  await bootApp()
  await waitFor(() => {
    expect(recorder.vm?.navItem).toBe('chat')
    expect(recorder.vm?.selectedAgent).toBe(A)
  })
  // Booting on the chat route (the implicit default) sends no wake.
  expect(bridge.rpc.wakeHost).not.toHaveBeenCalled()
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  })
  useFakeClockSettle(true)
  const host = (sleeping: boolean): Host => ({
    up: !sleeping,
    mode: 'normal',
    wakeAsked: false,
    lastAliveSeq: 0,
    lastSleepingWakeAnswerSeq: 0,
  })
  const real: Real = {
    bridge,
    scheduler,
    answers,
    hosts: { [A]: host(asleep[A]), [B]: host(asleep[B]) } as Record<Agent, Host>,
    unreachable: new Set(),
    seq: { value: 0 },
    readsIssued: { value: 0 },
    lastWakeAnswerAt: { value: 0 },
    clock: { value: 0 },
    atRest: true,
    storeIo: new Map(),
    storeLatencyMs,
    wakeAnswers: new Map(),
    localReadsHeld: { value: 0 },
    countsScheduledOrders,
    catalog: { held: false, waiting: [] },
  }
  // Order matters. The store tracking wraps the real store first, so it only
  // counts the file I/O; a read the scheduler holds after that I/O finished
  // is not I/O in flight and does not keep a rest waiting on the real clock.
  trackChatStore(real)
  scheduleLocalReads(real)
  holdableCatalog(real)
  installFakeHosts(real)
  const model: Model = {
    active: null,
    openedAtRead: 0,
    window: { base: 0, expected: 0, exact: true, mayLose: 0 },
  }
  return { model, real }
}

async function runCommands(
  scheduler: Scheduler,
  asleep: Record<Agent, boolean>,
  commands: Iterable<Cmd>,
  { storeLatencyMs = 0, countsScheduledOrders = false } = {}
) {
  const { model, real } = await setup(scheduler, asleep, storeLatencyMs, countsScheduledOrders)
  try {
    await fc.asyncModelRun(() => ({ model, real }), commands)
    await drainToRest(real)
    assertFinalRest(model, real, 'final')
  } finally {
    vi.useRealTimers()
    await tearDownShellEnvironment()
  }
}

describe('host wake — reference model', () => {
  afterEach(async () => {
    vi.useRealTimers()
    cleanup()
    await tearDownShellEnvironment()
  })

  it('agrees with the fake hosts at rest for scheduled wake sequences', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.record({ [A]: fc.boolean(), [B]: fc.boolean() }) as fc.Arbitrary<Record<Agent, boolean>>,
        fc.commands(commandArbs, { maxCommands: 16, size: 'max' }),
        (scheduler, asleep, commands) =>
          runCommands(scheduler, asleep, commands, { countsScheduledOrders: true })
      ),
      {
        numRuns: RUNS,
        endOnFailure: true,
        ...(process.env.FC_SEED
          ? { seed: Number(process.env.FC_SEED), path: process.env.FC_PATH }
          : {}),
      }
    )
  }, 900_000)

  // A chat whose host transcript is already cached and that the host can no
  // longer serve: on reopening it, the cached text is on screen, so only the
  // offline indicator (or the wake banner) and its Retry show a way out.
  it.each([
    ['its host sleeps', [hostSleeps(A)], 0],
    ['its reads fail with the host up', [toggleUnreachable(0)], 0],
    ['its host sleeps, on a slow disk', [hostSleeps(A)], SLOW_DISK_MS],
    ['its reads fail with the host up, on a slow disk', [toggleUnreachable(0)], SLOW_DISK_MS],
  ])(
    'a cached host transcript does not stand in for Retry when %s',
    async (_label, events, latencyMs) => {
      await fc.assert(
        fc.asyncProperty(fc.scheduler(), async scheduler => {
          await runCommands(
            scheduler,
            { [A]: false, [B]: false } as Record<Agent, boolean>,
            [openChat(0, 'rest'), ...events, openChat(1, 'rest'), openChat(0, 'rest')],
            { storeLatencyMs: latencyMs }
          )
        }),
        { numRuns: 3 }
      )
    },
    300_000
  )

  // A chat whose host stays asleep while its resource says `active`: the read
  // fails while the wake answers `active`, so only the availability wake that
  // the failed read asks for can put the host in `waking` and lead to the
  // "could not wake" banner with Retry. The opening first writes `offline`,
  // and the catalog page of the agent switch is held back here until the
  // opening settled. Its idle row cannot clear that `offline`: the session
  // state machine drops a catalog page issued within the lag grace of a local
  // event, and the opening's `offline` is one. So this path no longer tells
  // whether the availability wake ran; it still checks that a late page
  // leaves Retry on screen.
  it('a late catalog page does not leave an asleep host without Retry', async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), async scheduler => {
        await runCommands(scheduler, { [A]: true, [B]: false } as Record<Agent, boolean>, [
          setMode(A, 'cr-active'),
          openChat(2, 'rest'),
          // Past the catalog head's cooldown, so the switch asks again.
          advanceClock(CATALOG_HEAD_COOLDOWN_MS + 15_000),
          holdCatalog,
          openChat(0, 'rest'),
          releaseCatalog,
        ])
      }),
      { numRuns: 3 }
    )
  }, 300_000)

  // The same asleep host as above, with the catalog head landing past the lag
  // grace: there its idle row does replace the opening's `offline`, so Retry
  // stays on screen only if the opening spent its availability wake and the
  // wake banner, not the session state machine, carries it.
  it('a catalog head past the lag grace does not leave an asleep host without Retry', async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), async scheduler => {
        await runCommands(scheduler, { [A]: true, [B]: false } as Record<Agent, boolean>, [
          setMode(A, 'cr-active'),
          openChat(0, 'rest'),
          focusPastLagGrace,
        ])
      }),
      { numRuns: 3 }
    )
  }, 300_000)

  // Opening another agent's chat sends its wake only once that agent's index
  // is read; a pick made before then sends its own wake and cancels the
  // opening. The window allows that one lost wake and no other.
  it('an agent pick may cancel an opening that has not sent its wake yet', async () => {
    const before = cancelledOpeningsAtRest
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), async scheduler => {
        await runCommands(scheduler, { [A]: false, [B]: false } as Record<Agent, boolean>, [
          openChat(2, 'raw'),
          pickAgent(A, 'rest'),
        ])
      }),
      { numRuns: 3 }
    )
    expect(cancelledOpeningsAtRest - before).toBeGreaterThan(0)
  }, 300_000)

  // A second pick sees the same pending opening: still at most one lost wake,
  // so both picks' own wakes must go out.
  it("two picks after a pending opening may lose only that opening's wake", async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), async scheduler => {
        await runCommands(scheduler, { [A]: false, [B]: false } as Record<Agent, boolean>, [
          openChat(2, 'raw'),
          pickAgent(A, 'raw'),
          pickAgent(A, 'rest'),
        ])
      }),
      { numRuns: 3 }
    )
  }, 300_000)

  // Every path the invariants above talk about must have been walked.
  afterAll(() => {
    process.stdout.write(`[host-wake-model] reached ${JSON.stringify(stats)}\n`)
    // A replayed seed walks one path only.
    if (process.env.FC_SEED) return
    expect(stats.freshTranscript).toBeGreaterThan(0)
    expect(stats.failedBanner).toBeGreaterThan(0)
    expect(stats.offlineIndicator).toBeGreaterThan(0)
    expect(stats.reemission).toBeGreaterThan(0)
    expect(stats.hostUp).toBeGreaterThan(0)
    expect(stats.localPageAfterWake).toBeGreaterThan(0)
    expect(stats.gestureDuringLocalRead).toBeGreaterThan(0)
  })
})

// The wait for the chat store must end with a diagnosis, not hang until the
// test timeout, when the app keeps calling the store or a call never returns.
describe('host wake oracle — chat store wait', () => {
  const stalledStore = (loadMessages: (...args: unknown[]) => Promise<unknown>) => {
    const real = {
      bridge: { chat: { loadMessages: vi.fn(loadMessages) } },
      storeIo: new Map(),
      storeLatencyMs: 0,
      scheduler: { count: () => 0, waitAll: async () => undefined, report: () => [] },
    } as unknown as Real
    trackChatStore(real)
    return real
  }

  /** Calls issued in 20 ms of real time once the test is done; any is a chain left running. */
  const callsAfterTheTest = async (real: Real) => {
    const before = real.bridge.chat.loadMessages.mock.calls.length
    await new Promise(resolve => realSetTimeout(resolve, 20))
    return real.bridge.chat.loadMessages.mock.calls.length - before
  }

  it('gives up when the app keeps calling the chat store', async () => {
    // Each answer, one real macrotask later, issues the next call, the way an
    // effect that re-reads on every answer would; the chain stops with the test.
    let stop = false
    const real: Real = stalledStore(
      () =>
        new Promise(resolve => realSetTimeout(resolve, 1)).then(() => {
          if (!stop) void real.bridge.chat.loadMessages(A, X)
        }) as Promise<unknown>
    )
    void real.bridge.chat.loadMessages(A, X)
    try {
      await expect(releaseAll(real)).rejects.toThrow(
        /the chat store did not settle: still called after \d+ rounds\npending: loadMessages/
      )
    } finally {
      stop = true
    }
    expect(await callsAfterTheTest(real)).toBe(0)
  }, 20_000)

  it('gives up when a chat store call never returns', async () => {
    const real = stalledStore(() => new Promise(() => undefined))
    void real.bridge.chat.loadMessages(A, X)
    await expect(releaseAll(real)).rejects.toThrow(
      /the chat store did not settle: a call ran past \d+ms\npending: loadMessages/
    )
    expect(await callsAfterTheTest(real)).toBe(0)
  }, 20_000)
})
