import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import {
  SLACK_BOT_USER_ID_MAX_ENTRIES,
  SLACK_BOT_USER_ID_TTL_MS,
  type SlackUserIsBotResult,
  createSlackUserIsBotCache,
} from '../src/services/slackAuthTest.js'

// Model-based test of the single-flight is-bot cache (X11, M1). The real
// `createSlackUserIsBotCache` runs with a controlled clock; the only mock is
// `userIsBot`, the network boundary, scheduled by fast-check's scheduler so the
// test decides when each call settles. Commands: Resolve(key, outcome),
// ReleaseOne and Advance(ms). The reference model keeps, per key, the cached
// answer with its expiry and the call pending, if any.
//
// Checked after every command:
// - the mock's concurrent calls per key never exceed one (K4);
// - the number of calls started equals the model's.
// Checked at rest:
// - every resolve settles with the outcome of the call the model assigned to
//   it, or the cached answer for a hit (L3);
// - one extra resolve of every key makes a call exactly when the model has no
//   valid cached answer, so `inFlight` is empty and no failure was kept (S6);
// - the unhandledRejection counter is 0.

const TTL_MS = SLACK_BOT_USER_ID_TTL_MS
const START = new Date('2026-12-17T10:00:00.000Z')
const TOKENS = ['xoxb-fixture-model-a', 'xoxb-fixture-model-b'] as const
const USERS = ['U0MODEL001', 'U0MODEL002', 'U0MODEL003'] as const

type Key = { token: string; userId: string; id: string }

const KEYS: Key[] = TOKENS.flatMap(token =>
  USERS.map(userId => ({ token, userId, id: `${token}:${userId}` }))
)

type PlannedOutcome = 'bot' | 'not-bot' | 'ratelimited' | 'timeout' | 'throws'

function outcomeToResult(outcome: Exclude<PlannedOutcome, 'throws'>): SlackUserIsBotResult {
  switch (outcome) {
    case 'bot':
      return { ok: true, isBot: true }
    case 'not-bot':
      return { ok: true, isBot: false }
    case 'ratelimited':
      return { ok: false, providerError: 'ratelimited' }
    case 'timeout':
      return { ok: false, providerError: 'timeout' }
  }
}

type ModelCall = {
  keyId: string
  planned: PlannedOutcome
  started: boolean
  settled: boolean
  settledAt: number | null
  result: SlackUserIsBotResult | null
  rejected: boolean
}

type ModelKey = {
  cached: { isBot: boolean; expiresAt: number } | null
  pending: ModelCall | null
  callsStarted: number
}

type Model = { keys: Map<string, ModelKey> }

type Expected = { kind: 'hit'; isBot: boolean } | { kind: 'call'; call: ModelCall }

type Caller = {
  keyId: string
  expected: Expected
  promise: Promise<SlackUserIsBotResult>
  done: Promise<void>
  settled: boolean
  result: SlackUserIsBotResult | null
  rejected: boolean
}

type World = {
  scheduler: fc.Scheduler
  model: Model
  cache: ReturnType<typeof createSlackUserIsBotCache>
  plannedForCall: PlannedOutcome | null
  probing: boolean
  probeCalls: Map<string, number>
  realCallsStarted: number
  inFlightPerKey: Map<string, number>
  maxConcurrentPerKey: Map<string, number>
  callers: Caller[]
  violations: string[]
  releasedThrows: number
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve))

function violate(world: World, message: string): void {
  if (!world.violations.includes(message)) world.violations.push(message)
}

function checkInvariants(world: World): void {
  let modelCalls = 0
  for (const key of world.model.keys.values()) modelCalls += key.callsStarted
  if (world.realCallsStarted !== modelCalls) {
    violate(world, `calls started: real ${world.realCallsStarted} vs model ${modelCalls}`)
  }
  for (const [keyId, concurrent] of world.inFlightPerKey) {
    if (concurrent > 1) violate(world, `concurrent calls for ${keyId}: ${concurrent}`)
  }
  for (const [keyId, max] of world.maxConcurrentPerKey) {
    if (max > 1) violate(world, `max concurrent calls for ${keyId}: ${max}`)
  }
}

function reconcileModel(world: World): void {
  for (const key of world.model.keys.values()) {
    const call = key.pending
    if (!call || !call.settled) continue
    if (call.result && call.result.ok) {
      key.cached = { isBot: call.result.isBot, expiresAt: call.settledAt! + TTL_MS }
    }
    key.pending = null
  }
}

function newWorld(scheduler: fc.Scheduler): World {
  const model: Model = { keys: new Map() }
  for (const key of KEYS) {
    model.keys.set(key.id, { cached: null, pending: null, callsStarted: 0 })
  }
  const world: World = {
    scheduler,
    model,
    cache: undefined as never,
    plannedForCall: null,
    probing: false,
    probeCalls: new Map(),
    realCallsStarted: 0,
    inFlightPerKey: new Map(),
    maxConcurrentPerKey: new Map(),
    callers: [],
    violations: [],
    releasedThrows: 0,
  }
  world.cache = createSlackUserIsBotCache({
    ttlMs: TTL_MS,
    maxEntries: SLACK_BOT_USER_ID_MAX_ENTRIES,
    userIsBot: async (botToken, userId) => {
      const keyId = `${botToken}:${userId}`
      if (world.probing) {
        world.probeCalls.set(keyId, (world.probeCalls.get(keyId) ?? 0) + 1)
        return { ok: true, isBot: true }
      }
      const planned = world.plannedForCall
      if (!planned) violate(world, `userIsBot called for ${keyId} outside a Resolve command`)
      const outcome: PlannedOutcome = planned ?? 'throws'
      const modelKey = world.model.keys.get(keyId)
      let call = modelKey?.pending ?? null
      if (!call || call.started) {
        violate(world, `unexpected extra call for ${keyId}`)
        call = {
          keyId,
          planned: outcome,
          started: false,
          settled: false,
          settledAt: null,
          result: null,
          rejected: false,
        }
      }
      call.started = true
      world.realCallsStarted += 1
      const concurrent = (world.inFlightPerKey.get(keyId) ?? 0) + 1
      world.inFlightPerKey.set(keyId, concurrent)
      world.maxConcurrentPerKey.set(
        keyId,
        Math.max(world.maxConcurrentPerKey.get(keyId) ?? 0, concurrent)
      )
      try {
        const scheduled = world.scheduler.scheduleFunction(
          async (plannedOutcome: PlannedOutcome): Promise<PlannedOutcome> => plannedOutcome
        )(call.planned)
        const released = await scheduled
        call.settled = true
        call.settledAt = Date.now()
        if (released === 'throws') {
          call.rejected = true
          world.releasedThrows += 1
          throw new Error('fixture planned throw')
        }
        const result = outcomeToResult(released)
        call.result = result
        return result
      } finally {
        world.inFlightPerKey.set(keyId, (world.inFlightPerKey.get(keyId) ?? 1) - 1)
      }
    },
  })
  return world
}

class ResolveCommand implements fc.AsyncCommand<Model, World> {
  constructor(
    readonly key: Key,
    readonly outcome: PlannedOutcome
  ) {}
  check(): boolean {
    return true
  }
  async run(model: Model, world: World): Promise<void> {
    const modelKey = model.keys.get(this.key.id)!
    const now = Date.now()
    let expected: Expected
    if (modelKey.cached && modelKey.cached.expiresAt > now) {
      expected = { kind: 'hit', isBot: modelKey.cached.isBot }
    } else if (modelKey.pending) {
      expected = { kind: 'call', call: modelKey.pending }
    } else {
      const call: ModelCall = {
        keyId: this.key.id,
        planned: this.outcome,
        started: false,
        settled: false,
        settledAt: null,
        result: null,
        rejected: false,
      }
      modelKey.pending = call
      modelKey.callsStarted += 1
      expected = { kind: 'call', call }
    }
    world.plannedForCall = this.outcome
    let promise: Promise<SlackUserIsBotResult>
    try {
      promise = world.cache.resolve(this.key.token, this.key.userId)
    } finally {
      world.plannedForCall = null
    }
    const caller: Caller = {
      keyId: this.key.id,
      expected,
      promise,
      done: Promise.resolve(),
      settled: false,
      result: null,
      rejected: false,
    }
    caller.done = promise.then(
      result => {
        caller.settled = true
        caller.result = result
      },
      () => {
        caller.settled = true
        caller.rejected = true
      }
    )
    world.callers.push(caller)
    checkInvariants(world)
  }
  toString(): string {
    return `Resolve(${this.key.id}, ${this.outcome})`
  }
}

class ReleaseOneCommand implements fc.AsyncCommand<Model, World> {
  check(): boolean {
    return true
  }
  async run(_model: Model, world: World): Promise<void> {
    if (world.scheduler.count() > 0) await world.scheduler.waitOne()
    await flush()
    reconcileModel(world)
    checkInvariants(world)
  }
  toString(): string {
    return 'ReleaseOne'
  }
}

class AdvanceCommand implements fc.AsyncCommand<Model, World> {
  constructor(readonly ms: number) {}
  check(): boolean {
    return true
  }
  async run(_model: Model, world: World): Promise<void> {
    vi.setSystemTime(Date.now() + this.ms)
    checkInvariants(world)
  }
  toString(): string {
    return `Advance(${this.ms})`
  }
}

const keyArb = fc.constantFrom(...KEYS)
const outcomeArb = fc.oneof(
  { arbitrary: fc.constant<PlannedOutcome>('bot'), weight: 2 },
  { arbitrary: fc.constant<PlannedOutcome>('not-bot'), weight: 2 },
  { arbitrary: fc.constant<PlannedOutcome>('ratelimited'), weight: 1 },
  { arbitrary: fc.constant<PlannedOutcome>('timeout'), weight: 1 },
  { arbitrary: fc.constant<PlannedOutcome>('throws'), weight: 2 }
)
const resolveArb = fc
  .tuple(keyArb, outcomeArb)
  .map(([key, outcome]) => new ResolveCommand(key, outcome))
const releaseArb = fc.constant(new ReleaseOneCommand())
const advanceArb = fc
  .oneof(
    fc.constantFrom(1, TTL_MS / 2, TTL_MS - 1, TTL_MS, TTL_MS + 1),
    fc.integer({ min: 1, max: TTL_MS * 2 })
  )
  .map(ms => new AdvanceCommand(ms))
const commandsArb = fc.commands(
  [
    fc.oneof(
      { arbitrary: resolveArb, weight: 8 },
      { arbitrary: releaseArb, weight: 5 },
      { arbitrary: advanceArb, weight: 2 }
    ),
  ],
  { maxCommands: 40, size: 'max' }
)

async function checkAtRest(world: World): Promise<void> {
  await world.scheduler.waitAll()
  await flush()
  reconcileModel(world)
  await Promise.all(world.callers.map(caller => caller.done))
  checkInvariants(world)
  for (const caller of world.callers) {
    expect(caller.settled, `caller ${caller.keyId} settled`).toBe(true)
    if (caller.expected.kind === 'hit') {
      expect(caller.rejected, `hit ${caller.keyId} rejected`).toBe(false)
      expect(caller.result, `hit ${caller.keyId}`).toEqual({
        ok: true,
        isBot: caller.expected.isBot,
      })
    } else {
      const call = caller.expected.call
      if (call.planned === 'throws') {
        expect(caller.rejected, `call ${call.keyId} rejected`).toBe(true)
      } else {
        expect(caller.rejected, `call ${call.keyId} rejected`).toBe(false)
        expect(caller.result, `call ${call.keyId}`).toEqual(outcomeToResult(call.planned))
      }
    }
  }
  // S6: one extra resolve of every key makes a call exactly when the model has
  // no valid cached answer, which shows `inFlight` is empty and no failure was kept.
  world.probing = true
  try {
    const now = Date.now()
    for (const key of KEYS) {
      const modelKey = world.model.keys.get(key.id)!
      const valid = modelKey.cached !== null && modelKey.cached.expiresAt > now
      const before = world.probeCalls.get(key.id) ?? 0
      const result = await world.cache.resolve(key.token, key.userId)
      const after = world.probeCalls.get(key.id) ?? 0
      if (valid) {
        expect(after, `probe ${key.id} cached makes no call`).toBe(before)
        expect(result, `probe ${key.id} cached answer`).toEqual({
          ok: true,
          isBot: modelKey.cached!.isBot,
        })
      } else {
        expect(after, `probe ${key.id} uncached makes a call`).toBe(before + 1)
        expect(result, `probe ${key.id} fresh answer`).toEqual({ ok: true, isBot: true })
      }
    }
  } finally {
    world.probing = false
  }
  expect(world.violations).toEqual([])
}

describe('slackUserIsBotCache single-flight model', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(START)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('single-flight: overlapping resolves share one call, answers are cached for the TTL, and failures are not kept', async () => {
    let unhandled = 0
    const onUnhandled = () => {
      unhandled += 1
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      await fc.assert(
        fc.asyncProperty(fc.scheduler(), commandsArb, async (scheduler, commands) => {
          vi.setSystemTime(START)
          const world = newWorld(scheduler)
          await fc.asyncModelRun(() => ({ model: world.model, real: world }), commands)
          await checkAtRest(world)
        }),
        { numRuns: 200 }
      )
      await flush()
      expect(unhandled).toBe(0)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('Resolve, Resolve, ReleaseOne(throws) releases the throws outcome and leaves no unhandled rejection', async () => {
    let unhandled = 0
    const onUnhandled = () => {
      unhandled += 1
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      vi.setSystemTime(START)
      const world = newWorld(fc.schedulerFor([1]))
      const key = KEYS[0]!
      const commands = [
        new ResolveCommand(key, 'throws'),
        new ResolveCommand(key, 'throws'),
        new ReleaseOneCommand(),
      ]
      await fc.asyncModelRun(() => ({ model: world.model, real: world }), commands)
      expect(world.releasedThrows).toBeGreaterThan(0)
      expect(world.callers).toHaveLength(2)
      await checkAtRest(world)
      expect(world.callers.every(caller => caller.rejected)).toBe(true)
      await flush()
      expect(unhandled).toBe(0)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('reports generated Resolve(throws) sequences in a statistics companion run', () => {
    const lines: string[] = []
    fc.statistics(
      commandsArb,
      commands => {
        let hasThrows = false
        let hasRelease = false
        for (const command of commands) {
          if (command instanceof ResolveCommand && command.outcome === 'throws') hasThrows = true
          if (command instanceof ReleaseOneCommand) hasRelease = true
        }
        if (!hasThrows) return 'no Resolve(throws)'
        return hasRelease ? 'Resolve(throws) with ReleaseOne' : 'Resolve(throws), released at rest'
      },
      { numRuns: 100, logger: line => lines.push(line) }
    )
    expect(lines.some(line => line.includes('Resolve(throws)'))).toBe(true)
  })
})
