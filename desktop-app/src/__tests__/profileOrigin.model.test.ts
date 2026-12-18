/**
 * Model-based test for the discovered Profile UI origin: the real store, refresh and read, on a
 * real config module and a real file system in a temporary userData. Only `fetch` is replaced.
 *
 * `fc.commands` drives environment changes (save, select, clear, delete with retain), refreshes,
 * restarts and reads. `fc.scheduler()` decides when each pending discovery response arrives, so a
 * response can land after any later command. A trivial `Map<restKey, origin>` is the reference:
 * each accepted response sets its own key to a trusted value, deletes it on `null` or on a value the
 * trust policy refuses, and leaves it alone when the field is missing. Nothing else changes it, and
 * the file holds the last snapshot that was written successfully.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import fs from 'node:fs'
import path from 'node:path'
import {
  type ProfileOriginModules,
  cleanupProfileOriginModules,
  desktopEnvironmentBody,
  jsonResponse,
  loadProfileOriginModules,
  restOfDesktopEnvironmentRequest,
} from '../../testSupport/profileOriginTestEnv.js'

const RUNS = Number(process.env.PROFILE_ORIGIN_MODEL_RUNS || 1000)
const LOOPBACK_IP = '127.0.0.1'

// Profiles the app can hold; all canonical, so the model can key them by their text.
// The default Localhost REST, so the REST of a cleared app can hold an entry (I-30).
const LOOPBACK_REST = `http://${LOOPBACK_IP}:8091`
const PROFILE_RESTS = [
  'https://api.shared.example.test/a',
  'https://api.shared.example.test/b',
  'https://api.other.example.test',
  LOOPBACK_REST,
  'http://api.plain.example.test',
] as const
// Refresh also sees spellings that canonicalize to a profile, or not at all.
const NON_CANONICAL_RESTS = [
  'https://API.shared.example.test/a/',
  'https://api.other.example.test:443',
  `http://${LOOPBACK_IP}:8091/`,
  'https://synthetic-user:synthetic-pass@api.other.example.test',
  'https://bad.host../',
] as const

/**
 * Values a server may publish, each with the reference trust verdict written out by hand: the
 * stored origin for a remote REST and for a loopback REST, or null when it must be refused.
 */
const PUBLISHED_VALUES: ReadonlyArray<{
  raw: unknown
  remote: string | null
  loopback: string | null
}> = [
  { raw: 'https://portal1.example.test', remote: 'https://portal1.example.test', loopback: null },
  {
    raw: 'https://PORTAL2.example.test:443/',
    remote: 'https://portal2.example.test',
    loopback: null,
  },
  { raw: 'http://portal1.example.test', remote: null, loopback: null },
  { raw: 'http://localhost:4901', remote: null, loopback: 'http://localhost:4901' },
  { raw: `https://${LOOPBACK_IP}:4902`, remote: null, loopback: `https://${LOOPBACK_IP}:4902` },
  { raw: 'https://localhost', remote: null, loopback: 'https://localhost' },
  { raw: 'https://portal1.example.test/profile', remote: null, loopback: null },
  { raw: 'not a url', remote: null, loopback: null },
  { raw: '', remote: null, loopback: null },
  { raw: 123, remote: null, loopback: null },
  { raw: true, remote: null, loopback: null },
  { raw: {}, remote: null, loopback: null },
  { raw: [], remote: null, loopback: null },
]

type Outcome =
  | { kind: 'value'; index: number }
  | { kind: 'null' }
  | { kind: 'absent' }
  | { kind: 'status'; status: number }
  | { kind: 'network' }
  | { kind: 'redirect'; index: number }
  | { kind: 'otherRest'; index: number }
  | { kind: 'timeout' }

const outcomeArb: fc.Arbitrary<Outcome> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc
      .nat(PUBLISHED_VALUES.length - 1)
      .map(index => ({ kind: 'value' as const, index })),
  },
  { weight: 2, arbitrary: fc.constant({ kind: 'null' as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: 'absent' as const }) },
  {
    weight: 1,
    arbitrary: fc.constantFrom(404, 503).map(status => ({ kind: 'status' as const, status })),
  },
  { weight: 1, arbitrary: fc.constant({ kind: 'network' as const }) },
  {
    weight: 1,
    arbitrary: fc
      .nat(PUBLISHED_VALUES.length - 1)
      .map(index => ({ kind: 'redirect' as const, index })),
  },
  {
    weight: 1,
    arbitrary: fc
      .nat(PUBLISHED_VALUES.length - 1)
      .map(index => ({ kind: 'otherRest' as const, index })),
  },
  { weight: 1, arbitrary: fc.constant({ kind: 'timeout' as const }) }
)

type DiskModel = Map<string, string> | 'corrupt' | 'none'

type Model = {
  values: Map<string, string>
  inFlight: Map<string, { id: number; outcome: Outcome }>
  disk: DiskModel
  loadFailed: boolean
  failNextRename: boolean
  profiles: Set<string>
}

type Real = {
  m: ProfileOriginModules
  s: fc.Scheduler
  nextOutcome: Outcome | undefined
  fetchesThisCall: number
  concurrentByKey: Map<string, number>
  maxConcurrent: number
  refreshes: Map<number, Promise<void>>
  responded: number[]
  currentId: number
  nextId: number
  failRename: boolean
}

function modelKey(rest: string): string | null {
  // Independent of the code under test on purpose: a profile REST is its own key, and each
  // non-canonical spelling above maps to one of them or to nothing.
  const aliases: Record<string, string | null> = {
    'https://API.shared.example.test/a/': 'https://api.shared.example.test/a',
    'https://api.other.example.test:443': 'https://api.other.example.test',
    [`http://${LOOPBACK_IP}:8091/`]: LOOPBACK_REST,
    'https://synthetic-user:synthetic-pass@api.other.example.test': null,
    'https://bad.host../': null,
  }
  if (rest in aliases) return aliases[rest] ?? null
  return rest
}

const isLoopbackKey = (restKey: string) => restKey === LOOPBACK_REST
const isFetchableKey = (restKey: string) => restKey.startsWith('https:') || isLoopbackKey(restKey)

function trustedFor(restKey: string, index: number): string | null {
  const value = PUBLISHED_VALUES[index]!
  return isLoopbackKey(restKey) ? value.loopback : value.remote
}

function storeFile(m: ProfileOriginModules): string {
  return path.join(m.config.runtimeConfigDirectoryPath(), 'profile-origins.json')
}

function mutateModel(model: Model, apply: () => void): void {
  apply()
  if (model.loadFailed) return
  if (model.failNextRename) {
    model.failNextRename = false
    return
  }
  model.disk = new Map(model.values)
}

/** Applies a settled response to the reference, by the rules every accepted response follows. */
function applyOutcome(model: Model, restKey: string, outcome: Outcome): void {
  if (outcome.kind === 'value') {
    const trusted = trustedFor(restKey, outcome.index)
    mutateModel(model, () =>
      trusted ? model.values.set(restKey, trusted) : model.values.delete(restKey)
    )
  } else if (outcome.kind === 'null') {
    mutateModel(model, () => model.values.delete(restKey))
  }
}

function responseFor(rest: string, outcome: Outcome, init: RequestInit | undefined): Response {
  switch (outcome.kind) {
    case 'value':
      return jsonResponse(desktopEnvironmentBody(rest, PUBLISHED_VALUES[outcome.index]!.raw))
    case 'null':
      return jsonResponse(desktopEnvironmentBody(rest, null))
    case 'absent':
      return jsonResponse(desktopEnvironmentBody(rest, 'absent'))
    case 'status':
      return jsonResponse({ error: 'synthetic' }, outcome.status)
    case 'network':
      throw new TypeError('fetch failed')
    case 'redirect':
      // undici refuses any redirect under `redirect: 'error'`; otherwise it follows it to a body
      // that names the same REST.
      if (init?.redirect === 'error') throw new TypeError('fetch failed')
      return jsonResponse(desktopEnvironmentBody(rest, PUBLISHED_VALUES[outcome.index]!.raw))
    case 'otherRest':
      return jsonResponse(
        desktopEnvironmentBody(
          'https://api.elsewhere.example.test',
          PUBLISHED_VALUES[outcome.index]!.raw
        )
      )
    case 'timeout':
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
  }
}

function installFetch(real: Real): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const outcome = real.nextOutcome
      real.nextOutcome = undefined
      if (!outcome) throw new Error('fetch without a refresh command')
      real.fetchesThisCall += 1
      const id = real.currentId
      const rest = restOfDesktopEnvironmentRequest(String(input))
      if (rest === null) throw new Error(`unexpected request ${String(input)}`)
      const concurrent = (real.concurrentByKey.get(rest) ?? 0) + 1
      real.concurrentByKey.set(rest, concurrent)
      real.maxConcurrent = Math.max(real.maxConcurrent, concurrent)
      try {
        await real.s.schedule(Promise.resolve(), `response ${rest} ${outcome.kind}`)
      } finally {
        real.concurrentByKey.set(rest, (real.concurrentByKey.get(rest) ?? 1) - 1)
        real.responded.push(id)
      }
      return responseFor(rest, outcome, init)
    })
  )
}

async function settle(model: Model, real: Real, id: number): Promise<void> {
  await real.refreshes.get(id)
  real.refreshes.delete(id)
  for (const [restKey, flight] of model.inFlight) {
    if (flight.id !== id) continue
    model.inFlight.delete(restKey)
    applyOutcome(model, restKey, flight.outcome)
  }
}

async function resolveOne(model: Model, real: Real): Promise<boolean> {
  if (real.s.count() === 0) return false
  await real.s.waitOne()
  // The resolved response belongs to one refresh, which has nothing left to wait for.
  for (const id of real.responded.splice(0)) await settle(model, real, id)
  return true
}

async function drain(model: Model, real: Real): Promise<void> {
  while (await resolveOne(model, real)) {
    // keep going until no response is pending
  }
  for (const id of [...real.refreshes.keys()]) await settle(model, real, id)
}

function expectedRead(model: Model, real: Real): string | null {
  if (!real.m.config.isDesktopRuntimeConfigured()) return null
  const restKey = modelKey(real.m.config.config.externalRestApiBaseUrl)
  return restKey ? (model.values.get(restKey) ?? null) : null
}

function checkInvariants(model: Model, real: Real): void {
  const entries = real.m.store.__profileOriginEntriesForTests()
  // I-24 / I-27: the store holds exactly the reference map.
  expect(Object.fromEntries(entries)).toEqual(Object.fromEntries(model.values))
  for (const [restKey, origin] of entries) {
    // I-21: only from a REST that may be fetched.
    expect(isFetchableKey(restKey)).toBe(true)
    // I-22: the loopback character of the origin follows the REST.
    const url = new URL(origin)
    const loopbackOrigin = ['localhost', LOOPBACK_IP, '[::1]'].includes(url.hostname)
    if (isLoopbackKey(restKey)) expect(loopbackOrigin).toBe(true)
    else expect(url.protocol === 'https:' && !loopbackOrigin).toBe(true)
  }
  // I-20, I-25, I-26, I-30: the read is the reference value of the active REST, or null.
  expect(real.m.discovery.getDiscoveredProfileUiOrigin()).toBe(expectedRead(model, real))
  // I-28: never two requests in flight for one REST.
  expect(real.maxConcurrent).toBeLessThanOrEqual(1)
}

function checkDisk(model: Model, real: Real): void {
  if (!(model.disk instanceof Map)) return
  const parsed = JSON.parse(fs.readFileSync(storeFile(real.m), 'utf8')) as {
    version: number
    entries: Record<string, { origin: string }>
  }
  expect(parsed.version).toBe(1)
  expect(Object.fromEntries(Object.entries(parsed.entries).map(([k, v]) => [k, v.origin]))).toEqual(
    Object.fromEntries(model.disk)
  )
}

function profileOption(real: Real, rest: string) {
  return real.m.config
    .getDesktopRuntimeConfigState()
    .options.find(option => option.externalRestApiBaseUrl === rest)
}

class SaveCommand implements fc.AsyncCommand<Model, Real> {
  constructor(private readonly rest: string) {}
  check = () => true
  async run(model: Model, real: Real) {
    await real.m.config.saveDesktopRuntimeConfig({
      externalRestApiBaseUrl: this.rest,
      rpcProxyBaseUrl: 'https://rpc.synthetic.example.test',
      appName: 'Synthetic',
    })
    model.profiles.add(this.rest)
  }
  toString = () => `save(${this.rest})`
}

class SelectCommand implements fc.AsyncCommand<Model, Real> {
  constructor(private readonly rest: string) {}
  check = (model: Readonly<Model>) => model.profiles.has(this.rest)
  async run(_model: Model, real: Real) {
    await real.m.config.selectDesktopRuntimeConfigOption(profileOption(real, this.rest)!.id)
  }
  toString = () => `select(${this.rest})`
}

class ClearCommand implements fc.AsyncCommand<Model, Real> {
  check = () => true
  async run(_model: Model, real: Real) {
    await real.m.config.clearDesktopRuntimeConfigSelection()
  }
  toString = () => 'clear'
}

class DeleteCommand implements fc.AsyncCommand<Model, Real> {
  constructor(private readonly rest: string) {}
  check = (model: Readonly<Model>) => model.profiles.has(this.rest)
  async run(model: Model, real: Real) {
    await real.m.config.deleteDesktopRuntimeConfigOption(profileOption(real, this.rest)!.id)
    model.profiles.delete(this.rest)
    const kept = real.m.config
      .getDesktopRuntimeConfigState()
      .options.map(option => option.externalRestApiBaseUrl)
    real.m.discovery.retainProfileOriginsForRestUrls(kept)
    const keptKeys = new Set(kept.map(modelKey).filter((k): k is string => k !== null))
    mutateModel(model, () => {
      for (const restKey of [...model.values.keys()]) {
        if (!keptKeys.has(restKey)) model.values.delete(restKey)
      }
    })
  }
  toString = () => `delete(${this.rest})+retain`
}

class RefreshCommand implements fc.AsyncCommand<Model, Real> {
  constructor(
    private readonly rest: string,
    private readonly outcome: Outcome
  ) {}
  check = () => true
  async run(model: Model, real: Real) {
    const restKey = modelKey(this.rest)
    const expectFetch =
      real.m.config.isDesktopRuntimeConfigured() &&
      restKey !== null &&
      isFetchableKey(restKey) &&
      !model.inFlight.has(restKey)
    real.nextOutcome = this.outcome
    real.fetchesThisCall = 0
    const id = real.nextId++
    real.currentId = id
    let promise: Promise<void> | undefined
    expect(() => {
      promise = real.m.discovery.refreshProfileOrigin(this.rest, { client: real.m.client })
    }).not.toThrow()
    real.nextOutcome = undefined
    expect(real.fetchesThisCall).toBe(expectFetch ? 1 : 0)
    if (expectFetch && restKey) {
      model.inFlight.set(restKey, { id, outcome: this.outcome })
      real.refreshes.set(id, promise!)
    } else {
      await promise
    }
  }
  toString = () => `refresh(${this.rest}, ${JSON.stringify(this.outcome)})`
}

class ResolveNextCommand implements fc.AsyncCommand<Model, Real> {
  check = () => true
  async run(model: Model, real: Real) {
    await resolveOne(model, real)
  }
  toString = () => 'resolveNext'
}

class FailNextRenameCommand implements fc.AsyncCommand<Model, Real> {
  check = () => true
  async run(model: Model, real: Real) {
    model.failNextRename = true
    real.failRename = true
  }
  toString = () => 'failNextRename'
}

class CorruptFileCommand implements fc.AsyncCommand<Model, Real> {
  constructor(private readonly content: string) {}
  check = () => true
  async run(model: Model, real: Real) {
    fs.mkdirSync(path.dirname(storeFile(real.m)), { recursive: true })
    fs.writeFileSync(storeFile(real.m), this.content)
    model.disk = 'corrupt'
  }
  toString = () => `corruptFile(${this.content})`
}

class RestartCommand implements fc.AsyncCommand<Model, Real> {
  check = () => true
  async run(model: Model, real: Real) {
    await drain(model, real)
    real.m.store.__resetProfileOriginStoreForTests()
    real.m.discovery.__resetProfileOriginDiscoveryForTests()
    model.loadFailed = model.disk === 'corrupt'
    model.values = model.disk instanceof Map ? new Map(model.disk) : new Map()
    // Load now, so a later corruption only shows at the next restart.
    real.m.store.getProfileOrigin('https://api.shared.example.test/a')
  }
  toString = () => 'restart'
}

class ReadCommand implements fc.AsyncCommand<Model, Real> {
  check = () => true
  async run(model: Model, real: Real) {
    checkInvariants(model, real)
  }
  toString = () => 'read'
}

const profileRestArb = fc.constantFrom(...PROFILE_RESTS)
const anyRestArb = fc.oneof(
  { weight: 4, arbitrary: profileRestArb },
  { weight: 1, arbitrary: fc.constantFrom(...NON_CANONICAL_RESTS) }
)

const commands = [
  profileRestArb.map(rest => new SaveCommand(rest)),
  profileRestArb.map(rest => new SelectCommand(rest)),
  fc.constant(new ClearCommand()),
  profileRestArb.map(rest => new DeleteCommand(rest)),
  fc.tuple(anyRestArb, outcomeArb).map(([rest, outcome]) => new RefreshCommand(rest, outcome)),
  fc.tuple(anyRestArb, outcomeArb).map(([rest, outcome]) => new RefreshCommand(rest, outcome)),
  fc.tuple(anyRestArb, outcomeArb).map(([rest, outcome]) => new RefreshCommand(rest, outcome)),
  fc.constant(new ReadCommand()),
  fc.constant(new ResolveNextCommand()),
  fc.constant(new ResolveNextCommand()),
  fc.constant(new FailNextRenameCommand()),
  fc.constantFrom('{not json', '{"version":2,"entries":{}}').map(c => new CorruptFileCommand(c)),
  fc.constant(new RestartCommand()),
  fc.constant(new ReadCommand()),
]

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await cleanupProfileOriginModules()
})

describe('discovered Profile UI origin model', () => {
  it('keeps the store, the file and the read equal to the reference map under any order', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.commands(commands, { maxCommands: 40, size: 'max' }),
        async (s, cmds) => {
          vi.unstubAllGlobals()
          vi.restoreAllMocks()
          await cleanupProfileOriginModules()
          const m = await loadProfileOriginModules()
          const model: Model = {
            values: new Map(),
            inFlight: new Map(),
            disk: 'none',
            loadFailed: false,
            failNextRename: false,
            profiles: new Set(),
          }
          const real: Real = {
            m,
            s,
            nextOutcome: undefined,
            fetchesThisCall: 0,
            concurrentByKey: new Map(),
            maxConcurrent: 0,
            refreshes: new Map(),
            responded: [],
            currentId: -1,
            nextId: 0,
            failRename: false,
          }
          // Start from a configured app with two profiles, as most launches do.
          for (const rest of [PROFILE_RESTS[0], PROFILE_RESTS[3]]) {
            await m.config.saveDesktopRuntimeConfig({
              externalRestApiBaseUrl: rest,
              rpcProxyBaseUrl: 'https://rpc.synthetic.example.test',
              appName: 'Synthetic',
            })
            model.profiles.add(rest)
          }
          // Load first, as a launch does, so a later corruption only shows at the next restart.
          m.store.getProfileOrigin(PROFILE_RESTS[0])
          installFetch(real)
          const realRenameSync = fs.renameSync
          vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (real.failRename) {
              real.failRename = false
              throw Object.assign(new Error('synthetic EPERM'), { code: 'EPERM' })
            }
            realRenameSync(from, to)
          })
          vi.spyOn(console, 'warn').mockImplementation(() => undefined)
          vi.spyOn(console, 'debug').mockImplementation(() => undefined)

          await fc.asyncModelRun(() => ({ model, real }), cmds)
          await drain(model, real)
          checkInvariants(model, real)
          checkDisk(model, real)
        }
      ),
      { numRuns: RUNS }
    )
  }, 120_000)
})
