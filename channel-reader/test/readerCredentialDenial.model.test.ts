import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { config } from '../src/config'
import {
  CHANNEL_RESYNC_INTERVAL_MS,
  ChannelReader,
  NoReadableChannelCredentialsError,
} from '../src/main'
import type { CommunicationChannelCRD } from '../src/types'
import {
  type FakeAdapter,
  type SecretAnswer,
  connectCalls,
  disconnectCalls,
  fireWatch,
  loopDriver,
  makeResolver,
  makeRpc,
  ownSecret,
  resetState,
  state,
  telegramChannel,
  telegramMessage,
  tokenOf,
  useProductionConfig,
} from './readerHarness'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

vi.mock('../src/k8sClient', async () => (await import('./readerHarness')).fakeWatcherModule())
vi.mock('../src/channels', async () => (await import('./readerHarness')).fakeChannelsModule())

/*
 * Model-based test of the reader's credential handling. fast-check drives
 * CommunicationChannel events, Secret answers and adapter connect failures
 * against the real ChannelReader and its real CredentialsResolver; a
 * fast-check scheduler resolves every Secret read and adapter connect, so the
 * events land inside the awaits of `start` and `restart`. Each pass is
 * replayed on a reference model from the view and the Secret answers that
 * pass read; the reader must agree with the model after every pass and at
 * rest. The model also says at which loop iterations a pass runs: on the first
 * one after a CC event or a failure, and after a doubling delay while a CC is
 * denied.
 */

let restoreConfig: () => void

beforeEach(() => {
  resetState()
  restoreConfig = useProductionConfig()
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.useRealTimers()
  state.schedule = undefined
  restoreConfig()
  vi.restoreAllMocks()
})

type Outcome = 'swap' | 'equal-plan' | 'skip' | 'error' | 'none-readable' | 'connect-failed'

type ReaderPrivate = {
  channels: CommunicationChannelCRD[]
  needsRestart: boolean
  adapterSwapComplete: boolean
  appliedAdapterPlan: unknown
  adapterRebuild: Promise<void> | null
  adapters: Map<string, FakeAdapter>
  adapterKeysByCommunicationChannel: Map<string, string>
  adapterKeysByRuntimeChannel: Map<string, string>
  startHandoffServer: () => Promise<void>
  scheduleDeniedRetry: () => void
  drainConversationQueuesWithTimeout: (timeoutMs: number) => Promise<unknown>
}

type PassStart = {
  kind: 'start' | 'restart'
  readIndex: number
  connectIndex: number
  viewIndex: number
  eventIndex: number
  fires: number
  channels: string
  adapters: Array<[string, FakeAdapter]>
  routes: string
  connects: number
  disconnects: number
  busyJobs: number
  /** Every adapter could send when the pass began; no client is lost during a pass. */
  usable: boolean
}

/** What the adapters were connected with, by CC name; null after a swap that failed. */
type AppliedConnections = string | null

type ExpectedPass = {
  outcome: Outcome
  running: CommunicationChannelCRD[]
  swapComplete: boolean
  connections: AppliedConnections
  /** Telegram token of each CC of the set whose Secret was granted, by CC name. */
  tokens: Map<string, string>
  denied: CommunicationChannelCRD[]
  answers: Map<string, SecretAnswer | undefined>
  failedSecret?: string
}

type Witness = {
  commands: number
  secretReads: number
  swaps: number
  denials: number
  foreignDenials: number
  foreignOnlyPasses: number
  restChecks: number
  startRejections: number
  eventsInPass: number
  connectFailures: number
  delayedCycles: number
  deniedRetries: number
  busyWithSwap: number
  busyWithSkipOrThrow: number
  equalPlans: number
  droppedChats: number
  lostClientSwaps: number
  newTokenSwaps: number
}

function newWitness(): Witness {
  return {
    commands: 0,
    secretReads: 0,
    swaps: 0,
    denials: 0,
    foreignDenials: 0,
    foreignOnlyPasses: 0,
    restChecks: 0,
    startRejections: 0,
    eventsInPass: 0,
    connectFailures: 0,
    delayedCycles: 0,
    deniedRetries: 0,
    busyWithSwap: 0,
    busyWithSkipOrThrow: 0,
    equalPlans: 0,
    droppedChats: 0,
    lostClientSwaps: 0,
    newTokenSwaps: 0,
  }
}

const key = (channel: CommunicationChannelCRD) => `${channel.namespace}/${channel.name}`
const secretOf = (channel: CommunicationChannelCRD) => channel.spec.credentialsSecretRef?.name
const namesForeignSecret = (channel: CommunicationChannelCRD) =>
  Boolean(secretOf(channel)) && secretOf(channel) !== ownSecret(channel.name)
const retryable = (channel: CommunicationChannelCRD) => !namesForeignSecret(channel)
const byName = (a: CommunicationChannelCRD, b: CommunicationChannelCRD) =>
  a.name.localeCompare(b.name, 'en')
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const chatsOf = (channel: CommunicationChannelCRD) =>
  (channel.spec.telegram ?? []).map(group => group.channelId)

/** The channel set as the reader compares it: keys and whole objects, sorted by key. */
function fingerprint(channels: CommunicationChannelCRD[]): string {
  return JSON.stringify(
    channels.map(channel => [key(channel), channel] as const).sort(([a], [b]) => a.localeCompare(b))
  )
}

function leftOrChanged(
  running: CommunicationChannelCRD[],
  view: CommunicationChannelCRD[]
): boolean {
  const viewByKey = new Map(view.map(channel => [key(channel), channel]))
  return running.some(channel => {
    const current = viewByKey.get(key(channel))
    return !current || JSON.stringify(current) !== JSON.stringify(channel)
  })
}

/**
 * Reference model of one pass. The pass reads the Secret of each CC of its view
 * that names its own, in order, and stops at the first answer that is neither a
 * grant, a 403 nor a 404. A 403 denies the CC, a 404 resolves to no
 * credentials. A CC that names another Secret is denied without a read. The
 * denied CCs are excluded. When every credentialed CC is denied, `start` fails and
 * `restart` keeps the running set unless a running CC left the view or
 * changed its spec. A `restart` whose effective set equals the running set
 * after a completed swap keeps the adapters. So does one whose effective set
 * needs the connections the adapters have, while every adapter can send; it
 * applies the new set to them. Otherwise the set is swapped and one Telegram
 * adapter is connected per granted CC, by name, until a connect fails.
 */
function expectedPass(
  kind: PassStart['kind'],
  view: CommunicationChannelCRD[],
  reads: Array<{ secret: string; answer: SecretAnswer | undefined; token: string }>,
  connects: Array<{ token: string; ok: boolean }>,
  previous: {
    running: CommunicationChannelCRD[]
    swapComplete: boolean
    connections: AppliedConnections
  },
  usable: boolean
): ExpectedPass {
  const credentialed = view.filter(channel => Boolean(secretOf(channel)))
  const reading = credentialed.filter(channel => !namesForeignSecret(channel))
  expect(reads.length).toBeLessThanOrEqual(reading.length)
  const answers = new Map<string, SecretAnswer | undefined>()
  reads.forEach((read, index) => {
    expect(read.secret).toBe(secretOf(reading[index]!))
    answers.set(reading[index]!.name, read.answer)
  })
  const kept = { ...previous, tokens: new Map<string, string>() }

  const failedRead = reads.findIndex(read => read.answer === 500 || read.answer === 401)
  if (failedRead >= 0) {
    expect(reads).toHaveLength(failedRead + 1)
    expect(connects).toHaveLength(0)
    return {
      outcome: 'error',
      ...kept,
      denied: [],
      answers,
      failedSecret: reads[failedRead]!.secret,
    }
  }
  expect(reads).toHaveLength(reading.length)
  const denied = credentialed.filter(
    channel => namesForeignSecret(channel) || answers.get(channel.name) === 403
  )
  const nothingResolvable = denied.length > 0 && denied.length === credentialed.length
  if (nothingResolvable && (kind === 'start' || !leftOrChanged(previous.running, view))) {
    expect(connects).toHaveLength(0)
    return { outcome: 'none-readable', ...kept, denied, answers }
  }

  const effective = view.filter(channel => !denied.includes(channel))
  if (
    kind === 'restart' &&
    previous.swapComplete &&
    fingerprint(effective) === fingerprint(previous.running)
  ) {
    expect(connects).toHaveLength(0)
    return { outcome: 'skip', ...kept, denied, answers }
  }

  const tokenBySecret = new Map(reads.map(read => [read.secret, read.token]))
  const tokensByName = new Map(
    effective
      .filter(channel => answers.get(channel.name) === 'granted')
      .sort(byName)
      .map(channel => [channel.name, tokenBySecret.get(secretOf(channel)!)!] as const)
  )
  const tokens = [...tokensByName.values()]
  const connections = JSON.stringify([...tokensByName])
  if (
    kind === 'restart' &&
    previous.swapComplete &&
    previous.connections === connections &&
    usable
  ) {
    expect(connects).toHaveLength(0)
    return {
      outcome: 'equal-plan',
      running: effective,
      swapComplete: true,
      connections,
      tokens: tokensByName,
      denied,
      answers,
    }
  }
  expect(connects.map(connect => connect.token)).toEqual(tokens.slice(0, connects.length))
  const failedConnect = connects.findIndex(connect => !connect.ok)
  // `start` never clears the swap flag; `restart` clears it before the teardown.
  if (failedConnect >= 0) {
    expect(connects).toHaveLength(failedConnect + 1)
    return {
      outcome: 'connect-failed',
      running: effective,
      swapComplete: kind === 'start' ? previous.swapComplete : false,
      connections: null,
      tokens: tokensByName,
      denied,
      answers,
    }
  }
  expect(connects).toHaveLength(tokens.length)
  return {
    outcome: 'swap',
    running: effective,
    swapComplete: kind === 'start' ? previous.swapComplete : true,
    connections,
    tokens: tokensByName,
    denied,
    answers,
  }
}

/** The route maps of a set: each CC with a token, and each of its chats, to the CC's own adapter. */
function expectedRoutes(
  running: CommunicationChannelCRD[],
  tokens: ReadonlyMap<string, string>
): string {
  const bound = running.filter(channel => tokens.has(channel.name))
  return JSON.stringify([
    ...bound.map(channel => [`telegram:${key(channel)}`, `telegram:${key(channel)}`]).sort(),
    ...bound
      .flatMap(channel =>
        chatsOf(channel).map(chat => [`telegram:${chat}`, `telegram:${key(channel)}`])
      )
      .sort(),
  ])
}

class World {
  readonly reader: ChannelReader
  readonly loop: ReturnType<typeof loopDriver>
  pending: Promise<void> | undefined
  ended = false
  open: PassStart | undefined
  ref = {
    running: [] as CommunicationChannelCRD[],
    swapComplete: true,
    connections: null as AppliedConnections,
  }
  /** The route maps after the last pass that applied a set; undefined after one that failed. */
  routesAtRest: string | undefined
  last: { outcome: Outcome; denied: string[]; fires: number; retryDenied: boolean } | undefined
  /** When the loop may run the next pass, `firesAtEnd` being the CC events the last pass ended with. */
  retry = { needed: false, delayMs: 0, notBefore: 0, firesAtEnd: 0 }
  /** CC events so far when the open pass scheduled its denied retry. */
  firesAtSchedule: number | undefined
  /** Passes begun so far. */
  passes = 0
  /** The loop iteration in flight: what the model expects of it. */
  iteration: { due: boolean; passes: number; fires: number } | undefined
  failures: unknown[] = []
  busyJobs = 0
  private nextId = 0
  private nextEdit = 0
  private nextMessage = 0

  constructor(
    readonly scheduler: fc.Scheduler,
    readonly witness: Witness,
    readonly drainModel: boolean
  ) {
    const rpc = makeRpc({
      authorizeProviderMessage: vi.fn(() => {
        this.busyJobs += 1
        return scheduler
          .schedule(Promise.resolve({ authorized: true }), 'authorize')
          .finally(() => {
            this.busyJobs -= 1
          })
      }),
    })
    this.reader = new ChannelReader({
      rpcClient: rpc as never,
      credentialsResolver: makeResolver(),
    })
    const reader = this.reader
    const internal = this.priv()

    const realStart = reader.start.bind(reader)
    reader.start = async () => {
      this.beginPass('start')
      try {
        await realStart()
      } catch (error) {
        if (this.open?.kind === 'start') this.endPass({ ok: false, error })
        throw error
      }
    }
    internal.startHandoffServer = async () => {
      this.endPass({ ok: true })
    }
    const realDrain = internal.drainConversationQueuesWithTimeout.bind(reader)
    internal.drainConversationQueuesWithTimeout = async timeoutMs => {
      state.events.push('drain:start')
      try {
        return await realDrain(timeoutMs)
      } finally {
        state.events.push('drain:end')
      }
    }
    let rebuild: Promise<void> | null = null
    Object.defineProperty(internal, 'adapterRebuild', {
      get: () => rebuild,
      set: (value: Promise<void> | null) => {
        rebuild = value
        if (value) state.events.push('rebuild')
      },
    })
    const realSchedule = internal.scheduleDeniedRetry.bind(reader)
    internal.scheduleDeniedRetry = () => {
      realSchedule()
      this.firesAtSchedule = state.fires
    }
    const realShutdown = reader.shutdownAdapters.bind(reader)
    reader.shutdownAdapters = async () => {
      state.events.push('shutdown')
      await realShutdown()
    }

    this.loop = loopDriver(reader)
    const loopRestart = reader.restart.bind(reader)
    reader.restart = async () => {
      this.beginPass('restart')
      try {
        await loopRestart()
      } catch (error) {
        this.endPass({ ok: false, error })
        throw error
      }
      this.endPass({ ok: true })
    }
  }

  priv(): ReaderPrivate {
    return this.reader as unknown as ReaderPrivate
  }

  private routes(): string {
    const internal = this.priv()
    return JSON.stringify([
      ...[...internal.adapterKeysByCommunicationChannel.entries()].sort(),
      ...[...internal.adapterKeysByRuntimeChannel.entries()].sort(),
    ])
  }

  /** Whether a loop iteration that starts at `now` runs a pass. */
  private passDue(now: number): boolean {
    if (state.fires > this.retry.firesAtEnd) return true
    return this.retry.needed && now >= this.retry.notBefore
  }

  /**
   * The retry the reader must schedule after a pass that began with
   * `firesAtBegin` CC events. The wrapper of `restart` resumes some microtasks
   * after the reader scheduled its retry; an event that lands between the two
   * comes after the pass, so it starts the delay over.
   */
  private scheduleRetry(expected: ExpectedPass, threw: boolean, firesAtBegin: number): void {
    const firesAtEnd = this.firesAtSchedule ?? state.fires
    const eventInPass = firesAtEnd > firesAtBegin
    const eventSinceLastPass = firesAtBegin > this.retry.firesAtEnd
    let delayMs = eventInPass || eventSinceLastPass ? 0 : this.retry.delayMs
    let notBefore = 0
    const denialOnly =
      (threw ? expected.outcome === 'none-readable' : true) && expected.denied.some(retryable)
    if (denialOnly) {
      delayMs = Math.min(
        delayMs === 0 ? config.pollIntervalSeconds * 1000 : 2 * delayMs,
        CHANNEL_RESYNC_INTERVAL_MS
      )
      notBefore = Date.now() + delayMs
    }
    this.retry = {
      needed: (threw && expected.outcome !== 'none-readable') || denialOnly || eventInPass,
      delayMs,
      notBefore,
      firesAtEnd,
    }
  }

  private beginPass(kind: PassStart['kind']): void {
    const internal = this.priv()
    this.passes += 1
    this.firesAtSchedule = undefined
    if (kind === 'restart') {
      if (!this.passDue(Date.now())) this.failures.push(new Error('a pass ran before it was due'))
      if (state.fires === this.retry.firesAtEnd && this.retry.notBefore > 0) {
        this.witness.deniedRetries += 1
      }
    }
    this.open = {
      kind,
      readIndex: state.readLog.length,
      connectIndex: state.connectLog.length,
      viewIndex: state.viewReads.length,
      eventIndex: state.events.length,
      fires: state.fires,
      channels: JSON.stringify(internal.channels),
      adapters: [...internal.adapters.entries()],
      routes: this.routes(),
      connects: connectCalls(),
      disconnects: disconnectCalls(),
      busyJobs: this.busyJobs,
      usable: [...internal.adapters.values()].every(adapter => adapter.canDeliver()),
    }
  }

  /** Records a failed check instead of throwing it into the reader's loop. */
  private endPass(result: { ok: true } | { ok: false; error: unknown }): void {
    const pass = this.open
    this.open = undefined
    try {
      if (!pass) throw new Error('a pass ended that never began')
      this.checkPass(pass, result)
    } catch (failure) {
      this.failures.push(failure)
    }
  }

  private checkPass(pass: PassStart, result: { ok: true } | { ok: false; error: unknown }): void {
    const internal = this.priv()
    const view = state.viewReads[pass.viewIndex]
    expect(view, 'the pass read a view').toBeDefined()
    const reads = state.readLog.slice(pass.readIndex)
    const connects = state.connectLog.slice(pass.connectIndex)
    const expected = expectedPass(pass.kind, view!, reads, connects, this.ref, pass.usable)
    this.witness.secretReads += reads.length
    if (expected.denied.length > 0) this.witness.denials += 1
    if (expected.denied.some(namesForeignSecret)) this.witness.foreignDenials += 1
    if (
      expected.denied.length > 0 &&
      !expected.denied.some(retryable) &&
      (result.ok || expected.outcome === 'none-readable')
    ) {
      this.witness.foreignOnlyPasses += 1
    }
    if (state.fires > pass.fires) this.witness.eventsInPass += 1
    if (expected.outcome === 'connect-failed') this.witness.connectFailures += 1

    // The pass resolves or rejects as the model says, with the model's error.
    if (['swap', 'equal-plan', 'skip'].includes(expected.outcome)) {
      expect(result).toEqual({ ok: true })
    } else {
      expect(result.ok).toBe(false)
      const error = (result as { error: unknown }).error
      if (expected.outcome === 'error') {
        expect(error).toBe(state.errorsBySecret.get(expected.failedSecret!))
      } else if (expected.outcome === 'none-readable') {
        expect(error).toBeInstanceOf(NoReadableChannelCredentialsError)
        for (const channel of expected.denied) {
          expect((error as Error).message).toContain(key(channel))
          expect((error as Error).message).toContain(secretOf(channel)!)
        }
      } else {
        expect((error as Error).message).toBe('fixture connect failure')
      }
    }

    if (pass.kind === 'start' && !result.ok) {
      // A failed start ends the run; a start that read no answer it could not
      // use made no connect call.
      this.ended = true
      this.witness.startRejections += 1
      if (expected.outcome !== 'connect-failed') expect(connectCalls()).toBe(0)
      return
    }

    const segment = state.events.slice(pass.eventIndex)
    const tearsDown =
      pass.kind === 'restart' &&
      (expected.outcome === 'swap' || expected.outcome === 'connect-failed')
    if (pass.kind === 'restart') {
      if (pass.busyJobs > 0 && tearsDown) this.witness.busyWithSwap += 1
      if (pass.busyJobs > 0 && !tearsDown) this.witness.busyWithSkipOrThrow += 1
      if (expected.outcome === 'swap') {
        this.witness.swaps += 1
        const names = (connections: AppliedConnections) =>
          connections && (JSON.parse(connections) as string[][]).map(([name]) => name).join()
        const sameNames = names(this.ref.connections) === names(expected.connections)
        if (this.ref.connections === expected.connections) this.witness.lostClientSwaps += 1
        else if (sameNames) this.witness.newTokenSwaps += 1
      }
      if (expected.outcome === 'equal-plan') this.witness.equalPlans += 1
    }

    // A drain happens only in a pass that tears down, before the teardown, and
    // no adapter disconnects before the drain ends.
    if (tearsDown) {
      expect(segment.filter(event => event === 'drain:start')).toHaveLength(1)
      const drainStart = segment.indexOf('drain:start')
      const drainEnd = segment.indexOf('drain:end')
      const shutdown = segment.indexOf('shutdown')
      expect(drainStart).toBeLessThan(drainEnd)
      expect(drainEnd).toBeLessThan(shutdown)
      expect(segment.filter(event => event === 'rebuild')).toHaveLength(1)
      segment.forEach((event, index) => {
        if (event.startsWith('disconnect:')) expect(index).toBeGreaterThan(shutdown)
      })
    } else {
      expect(
        segment.filter(
          event =>
            event.startsWith('drain:') ||
            event === 'rebuild' ||
            event === 'shutdown' ||
            event.startsWith('disconnect:')
        )
      ).toEqual([])
    }

    this.ref = {
      running: expected.running,
      swapComplete: expected.swapComplete,
      connections: expected.connections,
    }
    expect(internal.appliedAdapterPlan === null).toBe(this.ref.connections === null)
    expect(JSON.stringify(internal.channels)).toBe(JSON.stringify(this.ref.running))
    expect(internal.adapterSwapComplete).toBe(this.ref.swapComplete)

    const threw = !result.ok
    if (threw) {
      expect(internal.needsRestart).toBe(
        expected.outcome !== 'none-readable' ||
          expected.denied.some(retryable) ||
          state.fires > pass.fires
      )
    } else {
      expect(internal.needsRestart).toBe(
        expected.denied.some(retryable) || state.fires > pass.fires
      )
    }

    if (
      expected.outcome === 'error' ||
      expected.outcome === 'none-readable' ||
      expected.outcome === 'skip'
    ) {
      // The set, its adapters and its route maps are unchanged; no connect, no disconnect.
      expect(JSON.stringify(internal.channels)).toBe(pass.channels)
      const adapters = [...internal.adapters.entries()]
      expect(adapters.map(([adapterKey]) => adapterKey)).toEqual(
        pass.adapters.map(([adapterKey]) => adapterKey)
      )
      adapters.forEach(([, adapter], index) => expect(adapter).toBe(pass.adapters[index]![1]))
      expect(this.routes()).toBe(pass.routes)
      expect(connectCalls()).toBe(pass.connects)
      expect(disconnectCalls()).toBe(pass.disconnects)
    } else {
      // The set is the view the pass read minus the CCs it found denied; it
      // holds no denied CC; adapters and routes exist only for its CCs.
      const deniedNames = new Set(expected.denied.map(channel => channel.name))
      expect(internal.channels.some(channel => deniedNames.has(channel.name))).toBe(false)
      expect(fingerprint(internal.channels)).toBe(
        fingerprint(view!.filter(channel => !deniedNames.has(channel.name)))
      )
      const setNames = new Set(internal.channels.map(channel => channel.name))
      for (const adapterKey of [
        ...internal.adapters.keys(),
        ...internal.adapterKeysByCommunicationChannel.keys(),
      ]) {
        expect(setNames.has(adapterKey.replace('telegram:channels/', ''))).toBe(true)
      }
      const setChats = new Set(internal.channels.flatMap(chatsOf))
      for (const runtimeKey of internal.adapterKeysByRuntimeChannel.keys()) {
        expect(setChats.has(runtimeKey.replace('telegram:', ''))).toBe(true)
      }
      if (expected.outcome !== 'connect-failed') {
        expect([...internal.adapters.keys()].sort()).toEqual(
          [...expected.tokens.keys()].map(name => `telegram:channels/${name}`).sort()
        )
        for (const [name, token] of expected.tokens) {
          const adapter = internal.adapters.get(`telegram:channels/${name}`)
          expect(adapter?.credentials?.telegramBotToken).toBe(token)
        }
        this.routesAtRest = expectedRoutes(internal.channels, expected.tokens)
        expect(this.routes()).toBe(this.routesAtRest)
      } else {
        this.routesAtRest = undefined
      }
      if (expected.outcome === 'equal-plan') {
        // The same adapters serve the new set: no connect, no disconnect.
        const before = new Map(pass.adapters)
        expect(internal.adapters.size).toBe(before.size)
        for (const [adapterKey, adapter] of internal.adapters) {
          expect(adapter).toBe(before.get(adapterKey))
          this.witness.droppedChats += adapter.dropChats.mock.calls.length
          adapter.dropChats.mockClear()
        }
        expect(connectCalls()).toBe(pass.connects)
        expect(disconnectCalls()).toBe(pass.disconnects)
      }
      // No adapter holds a chat that no CC of the set lists.
      for (const adapter of internal.adapters.values()) {
        expect([...adapter.chats].filter(chat => !setChats.has(chat))).toEqual([])
      }
    }

    this.scheduleRetry(expected, threw, pass.fires)
    this.last = {
      outcome: expected.outcome,
      denied: expected.denied.map(channel => channel.name),
      fires: pass.fires,
      retryDenied: expected.denied.some(retryable),
    }
  }

  throwFailures(): void {
    if (this.failures.length > 0) throw this.failures[0]
  }

  /**
   * At rest, with no pass in flight and no CC event since the last pass read
   * the view: the running set is the live view minus the CCs that pass found
   * denied, and `needsRestart` is true exactly when a CC is denied. A pass
   * that threw keeps `needsRestart` set.
   */
  private checkAtRest(): void {
    if (this.ended || this.pending || this.open || !this.last) return
    if (state.fires !== this.last.fires) return
    const internal = this.priv()
    if (['swap', 'equal-plan', 'skip'].includes(this.last.outcome)) {
      expect(this.routes()).toBe(this.routesAtRest)
      const denied = new Set(this.last.denied)
      expect(JSON.stringify(internal.channels)).toBe(
        JSON.stringify(state.view.filter(channel => !denied.has(channel.name)))
      )
      expect(internal.needsRestart).toBe(this.last.retryDenied)
      this.witness.restChecks += 1
    } else {
      expect(internal.needsRestart).toBe(
        this.last.outcome !== 'none-readable' || this.last.retryDenied
      )
    }
    if (!this.drainModel) expect(this.scheduler.count()).toBe(0)
  }

  /** The last loop iteration ran a pass exactly when the model said one was due. */
  private checkIteration(): void {
    const iteration = this.iteration
    this.iteration = undefined
    if (!iteration) return
    const ran = this.passes - iteration.passes
    if (iteration.due) expect(ran, 'a due pass ran').toBe(1)
    // A CC event that lands before the iteration reads the flag makes a pass due.
    else if (state.fires === iteration.fires) expect(ran, 'no pass ran early').toBe(0)
  }

  begin(): void {
    this.pending = this.loop.start().catch(error => {
      if (!this.ended) this.failures.push(error)
    })
  }

  async settle(): Promise<void> {
    const pending = this.pending
    if (pending) {
      await this.scheduler.waitFor(pending)
      this.pending = undefined
    }
    this.throwFailures()
    this.checkIteration()
    this.checkAtRest()
  }

  async cycle(): Promise<void> {
    await this.settle()
    if (this.ended) return
    const target = this.loop.sleeps + 1
    const due = this.passDue(Date.now() + config.pollIntervalSeconds * 1000)
    if (!due && this.retry.needed) this.witness.delayedCycles += 1
    this.iteration = { due, passes: this.passes, fires: state.fires }
    this.loop.release()
    this.pending = this.loop.untilSleep(target).catch(error => {
      this.failures.push(error)
    })
  }

  async step(): Promise<void> {
    if (this.scheduler.count() > 0) await this.scheduler.waitNext(1)
    else await new Promise<void>(resolve => setImmediate(resolve))
    this.throwFailures()
  }

  /** Brings the reader to rest: settles, then runs passes until no CC event is pending. */
  async finish(): Promise<void> {
    await this.settle()
    for (let round = 0; !this.ended && this.last && state.fires !== this.last.fires; round += 1) {
      expect(round, 'the reader reached rest within 3 quiet passes').toBeLessThan(3)
      await this.cycle()
      await this.settle()
    }
    await this.scheduler.waitIdle()
    this.throwFailures()
    if (!this.ended) await this.loop.end()
  }

  /** Publishes `view` as the watcher would: through the watch callback once it is registered. */
  emit(view: CommunicationChannelCRD[]): void {
    this.witness.commands += 1
    if (state.onChange) fireWatch(view)
    else state.view = view
  }

  newChannel(credentialed: boolean, answer: SecretAnswer): CommunicationChannelCRD {
    this.nextId += 1
    const name = `cc${this.nextId}`
    const secret = credentialed ? ownSecret(name) : undefined
    if (secret) state.secrets.set(secret, answer)
    const channel = telegramChannel(name, secret)
    // Every other CC starts with two chats, so a removed chat is a common event.
    return this.nextId % 2 === 0 ? channel : this.addChat(channel)
  }

  pickChannel(pick: number): CommunicationChannelCRD | undefined {
    return state.view.length === 0 ? undefined : state.view[pick % state.view.length]
  }

  pickSecret(pick: number): string | undefined {
    const credentialed = state.view.filter(channel => Boolean(secretOf(channel)))
    return credentialed.length === 0
      ? undefined
      : secretOf(credentialed[pick % credentialed.length]!)
  }

  replace(target: CommunicationChannelCRD, next: CommunicationChannelCRD | undefined): void {
    this.emit(
      state.view.flatMap(channel => (channel === target ? (next ? [next] : []) : [channel]))
    )
  }

  edit(target: CommunicationChannelCRD): CommunicationChannelCRD {
    this.nextEdit += 1
    const next = clone(target)
    next.spec.telegram = next.spec.telegram!.map(group => ({
      ...group,
      userIds: [`2${this.nextEdit}`],
    }))
    return next
  }

  addChat(target: CommunicationChannelCRD): CommunicationChannelCRD {
    this.nextEdit += 1
    const next = clone(target)
    const first = next.spec.telegram![0]!
    next.spec.telegram!.push({ ...first, channelId: `${first.channelId}-x${this.nextEdit}` })
    return next
  }

  /** Removes the last chat of a CC that has more than one; a CC keeps at least one. */
  removeChat(index: number): void {
    const targets = state.view.filter(channel => channel.spec.telegram!.length > 1)
    if (targets.length === 0) return
    const target = targets[index % targets.length]!
    const next = clone(target)
    next.spec.telegram!.pop()
    this.replace(target, next)
  }

  /** The client of one connected adapter fails, outside a pass, and a CC changes after it. */
  loseClient(index: number): void {
    const adapters = [...this.priv().adapters.values()]
    const target = this.pickChannel(index)
    if (this.open || adapters.length === 0 || !target) return
    adapters[index % adapters.length]!.loseClient()
    this.replace(target, this.edit(target))
  }

  /** Points a CC at a foreign Secret, or back at its own when it already names a foreign one. */
  rename(target: CommunicationChannelCRD, answer: SecretAnswer): CommunicationChannelCRD {
    this.nextEdit += 1
    const secret = namesForeignSecret(target) ? ownSecret(target.name) : `foreign-r${this.nextEdit}`
    state.secrets.set(secret, answer)
    const next = clone(target)
    next.spec.credentialsSecretRef = { name: secret }
    return next
  }

  /** Queues one message for a CC with a bound adapter; the next poll starts its job. */
  busyJob(pick: number): void {
    const internal = this.priv()
    const bound = internal.channels.filter(channel =>
      internal.adapters.has(`telegram:${key(channel)}`)
    )
    if (bound.length === 0) return
    const channel = bound[pick % bound.length]!
    this.nextMessage += 1
    const chat = `chat-${channel.name}`
    state.pendingMessages.set(chat, [
      ...(state.pendingMessages.get(chat) ?? []),
      telegramMessage(channel, `m${this.nextMessage}`),
    ])
    this.witness.commands += 1
  }
}

type Model = { ended: boolean }
type Command = fc.AsyncCommand<Model, World>

function command(label: string, run: (world: World) => Promise<void> | void): Command {
  return {
    check: model => !model.ended,
    run: async (model, world) => {
      await run(world)
      world.throwFailures()
      model.ended = world.ended
    },
    toString: () => label,
  }
}

const initialAnswer = fc.oneof(
  { arbitrary: fc.constant<SecretAnswer>('granted'), weight: 8 },
  { arbitrary: fc.constant<SecretAnswer>(403), weight: 4 },
  { arbitrary: fc.constant<SecretAnswer>(404), weight: 1 },
  { arbitrary: fc.constant<SecretAnswer>(500), weight: 1 },
  { arbitrary: fc.constant<SecretAnswer>(401), weight: 1 }
)
const answer = fc.oneof(
  { arbitrary: fc.constant<SecretAnswer>('granted'), weight: 5 },
  { arbitrary: fc.constant<SecretAnswer>(403), weight: 3 },
  { arbitrary: fc.constant<SecretAnswer>(404), weight: 1 },
  { arbitrary: fc.constant<SecretAnswer>(500), weight: 1 },
  { arbitrary: fc.constant<SecretAnswer>(401), weight: 1 }
)
const pick = fc.nat({ max: 7 })

function commandArbitrary(drainModel: boolean): fc.Arbitrary<Command> {
  const options: Array<fc.WeightedArbitrary<Command>> = [
    {
      weight: 3,
      arbitrary: fc
        .record({ credentialed: fc.boolean(), answer })
        .map(({ credentialed, answer: value }) =>
          command(`AddCC(${credentialed ? value : 'no Secret'})`, world =>
            world.emit([...state.view, world.newChannel(credentialed, value)])
          )
        ),
    },
    {
      weight: 1,
      arbitrary: pick.map(index =>
        command(`RemoveCC(${index})`, world => {
          const target = world.pickChannel(index)
          if (target) world.replace(target, undefined)
        })
      ),
    },
    {
      weight: 1,
      arbitrary: pick.map(index =>
        command(`MoveCCAway(${index})`, world => {
          // The CC moved to another Host: this reader's watcher drops it.
          const target = world.pickChannel(index)
          if (target) world.replace(target, undefined)
        })
      ),
    },
    {
      weight: 2,
      arbitrary: pick.map(index =>
        command(`EditCCSpec(${index})`, world => {
          const target = world.pickChannel(index)
          if (target) world.replace(target, world.edit(target))
        })
      ),
    },
    {
      weight: 2,
      arbitrary: pick.map(index =>
        command(`AddChat(${index})`, world => {
          const target = world.pickChannel(index)
          if (target) world.replace(target, world.addChat(target))
        })
      ),
    },
    {
      weight: 3,
      arbitrary: pick.map(index =>
        command(`RemoveChat(${index})`, world => world.removeChat(index))
      ),
    },
    {
      weight: 2,
      arbitrary: pick.map(index =>
        command(`NewToken(${index})`, world => {
          // The operator saves new credentials together with a change of the CC.
          const target = world.pickChannel(index)
          const secret = target && secretOf(target)
          if (!secret) return
          state.credentialVersions.set(secret, (state.credentialVersions.get(secret) ?? 0) + 1)
          world.replace(target, world.edit(target))
        })
      ),
    },
    {
      weight: 3,
      arbitrary: pick.map(index =>
        command(`LoseClient(${index})`, world => world.loseClient(index))
      ),
    },
    {
      weight: 1,
      arbitrary: fc.tuple(pick, answer).map(([index, value]) =>
        command(`RenameSecretRef(${index}, ${value})`, world => {
          const target = world.pickChannel(index)
          if (target) world.replace(target, world.rename(target, value))
        })
      ),
    },
    ...(['granted', 403, 404] as const).map(value => ({
      weight: 2,
      arbitrary: pick.map(index =>
        command(
          `${value === 'granted' ? 'Grant' : value === 403 ? 'Deny' : 'Missing'}(${index})`,
          world => {
            const secret = world.pickSecret(index)
            if (!secret) return
            state.secrets.set(secret, value)
            world.witness.commands += 1
          }
        )
      ),
    })),
    {
      weight: 1,
      arbitrary: fc.tuple(pick, fc.constantFrom(500 as const, 401 as const)).map(([index, code]) =>
        command(`Fail(${index}, ${code})`, world => {
          const secret = world.pickSecret(index)
          if (!secret) return
          state.secrets.set(secret, code)
          world.witness.commands += 1
        })
      ),
    },
    {
      weight: 1,
      arbitrary: pick.map(index =>
        command(`ConnectFailsOnce(${index})`, world => {
          const secret = world.pickSecret(index)
          if (!secret) return
          state.connectFailures.set(tokenOf(secret), 1)
          world.witness.commands += 1
        })
      ),
    },
    { weight: 5, arbitrary: fc.constant(command('Cycle', world => world.cycle())) },
    { weight: 3, arbitrary: fc.constant(command('Step', world => world.step())) },
    { weight: 1, arbitrary: fc.constant(command('Settle', world => world.settle())) },
  ]
  if (drainModel) {
    options.push({
      weight: 4,
      arbitrary: pick.map(index => command(`BusyJob(${index})`, world => world.busyJob(index))),
    })
  }
  return fc.oneof(...options)
}

const initialView = fc.array(fc.record({ credentialed: fc.boolean(), answer: initialAnswer }), {
  maxLength: 4,
})

async function runModel(drainModel: boolean, numRuns: number): Promise<Witness> {
  const witness = newWitness()
  await fc.assert(
    fc.asyncProperty(
      fc.scheduler(),
      initialView,
      fc.commands([commandArbitrary(drainModel)], { maxCommands: 40, size: 'max' }),
      async (scheduler, initial, commands) => {
        resetState()
        state.schedule = (task, label) => scheduler.schedule(task, label)
        const world = new World(scheduler, witness, drainModel)
        state.view = initial.map(({ credentialed, answer: value }) =>
          world.newChannel(credentialed, value)
        )
        world.begin()
        await fc.asyncModelRun(() => ({ model: { ended: false }, real: world }), commands)
        await world.finish()
      }
    ),
    { numRuns }
  )
  return witness
}

describe('reader credential denial model', () => {
  it('the reader set converges at rest', async () => {
    const witness = await runModel(false, 800)
    expect(witness.commands).toBeGreaterThan(0)
    expect(witness.secretReads).toBeGreaterThan(0)
    expect(witness.swaps).toBeGreaterThan(0)
    expect(witness.denials).toBeGreaterThan(0)
    expect(witness.foreignDenials).toBeGreaterThan(0)
    expect(witness.foreignOnlyPasses).toBeGreaterThan(0)
    expect(witness.restChecks).toBeGreaterThan(0)
    expect(witness.startRejections).toBeGreaterThan(0)
    expect(witness.eventsInPass).toBeGreaterThan(0)
    expect(witness.connectFailures).toBeGreaterThan(0)
    expect(witness.delayedCycles).toBeGreaterThan(0)
    expect(witness.deniedRetries).toBeGreaterThan(0)
    expect(witness.equalPlans).toBeGreaterThan(0)
    expect(witness.droppedChats).toBeGreaterThan(0)
    expect(witness.lostClientSwaps).toBeGreaterThan(0)
    expect(witness.newTokenSwaps).toBeGreaterThan(0)
  }, 120_000)

  it('the drain guards only a teardown', async () => {
    const witness = await runModel(true, 300)
    expect(witness.commands).toBeGreaterThan(0)
    expect(witness.secretReads).toBeGreaterThan(0)
    expect(witness.busyWithSwap).toBeGreaterThan(0)
    expect(witness.busyWithSkipOrThrow).toBeGreaterThan(0)
  }, 120_000)
})
