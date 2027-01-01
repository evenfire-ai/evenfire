import { vi } from 'vitest'
import { AsyncLocalStorage } from 'node:async_hooks'
import { readFileSync, rmSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { AppService, AppServiceOptions } from '../../src/appService.js'
import type {
  SessionCore,
  SessionCoreDeps,
  SessionCoreEvent,
} from '../../src/session/sessionCore.js'
import {
  type SessionCredential,
  readSessionCredential,
} from '../../src/session/sessionCredential.js'
import type { TokenStore } from '../../src/tokenStore.js'
import { createNativeCommitTestHarness } from '../appService.nativeCommitTestHarness.js'
import { testSessionMe } from '../authTestFixtures.js'
import { exitsTo } from '../sessionExits.js'
import { claimsOf } from './fakeSessionServer.js'
import type { WorldApp } from './sessionWorld.js'
import type { SimClock, TimerId } from './simClock.js'
import {
  CORE_TIMER,
  type Installed,
  type Logout,
  type ModelDesktop,
  type RenewalEpisode,
  type SignIn,
} from './simDesktop.js'
import {
  ConnectionLost,
  type Route,
  type SimNetwork,
  type SimProcess,
  type SimReply,
  restBaseUrlOf,
} from './simNetwork.js'
import type { ModelStore, StoreOperation } from './simTokenStore.js'

/**
 * The real AppService, clients and TokenStore in the world of the session model: its network, its
 * keychain and its clocks stand under them. This adapter decides nothing about the session. It
 * notes for the oracle what happened, and gives each request the answer of the server.
 */

const RESOURCE = 'b'.repeat(32)
const UPLOAD_ID = 'cccccccc-0000-4000-8000-000000000001'
const APPROVAL_ID = 'aaaaaaaa-0000-4000-8000-000000000001'
const UPLOADS = '/api/v1/me/gfs/uploads'
const RPC_SCOPES = ['host:activity:read']
const TEAM = { id: '11111111-1111-4111-8111-111111111111', name: 'Team A' }
const PART_BYTES = 512 * 1024
const UPLOAD_PARTS = 2
/** What each heartbeat of the real services waits. */
const NOTIFICATIONS_HEARTBEAT_MS = 25_000
const WATCH_HEARTBEAT_MS = 20_000
/** What `TokenStore` writes over an entry that it could not delete. */
const TOMBSTONE = '__evenfire_session_cleared__'
const KEYCHAIN_ACCOUNT = 'session-token'

const forever = <T>() => new Promise<T>(() => {})

type Internals = {
  tokenStore: TokenStore
  sessionCore: SessionCore
  sessionToken: string | null
  gfsOwnedTeamTransitionDepth: number
  sessionGeneration: number
  gfsAuthEpoch: number
  sandboxUiSessionEpoch: number
  accessCatalog: unknown
  teamDirectoryCache: unknown
  rpcTokenManager: { cache: unknown }
  issueRpcTokenForHostRefs(scopes: string[], hostRefs: string[]): Promise<unknown>
  workflowTeamByKey: Map<string, string>
  applyRuntimeEnvironmentChange(...args: unknown[]): Promise<number>
  withNativeAuthEnvironmentCommit<T>(operation: () => Promise<T>): Promise<T>
  updateDesktopGfsUploadState(update: unknown): Promise<void>
  sendWithSession<T>(
    request: (token: string) => Promise<T>,
    owner?: unknown,
    options?: { bodyBytes?: number }
  ): Promise<T>
}

type ModelRequest = { kind?: string; bodyBytes?: number; bytesPerSecond?: number }

/** Which desktop the running code belongs to, and whether its session core asked for it. */
type Context = {
  desktop: AppDesktop
  byCore?: boolean
  restoring?: { onRequest(): void }
  signIn?: SignIn
  logout?: Logout
}
const running = new AsyncLocalStorage<Context>()

/** Everything of one test file that the model shares: the modules, the profiles and the files. */
export type AppModel = Awaited<ReturnType<typeof loadAppModel>>

/** Set for the length of a run. The modules under test read it through what is stubbed below. */
let world: AppWorld | null = null

const activeWorld = (): AppWorld => {
  if (!world) throw new Error('something of the app ran outside a model run')
  return world
}

function stubKeychain(): void {
  const entry = (account: string, change: () => string | null | void, call: KeychainCall) =>
    activeWorld().keychain(call, account, change)
  vi.doMock('keytar', () => ({
    getPassword: (_service: string, account: string) =>
      entry(account, () => activeWorld().entries.get(account) ?? null, 'read'),
    setPassword: (_service: string, account: string, password: string) =>
      entry(account, () => void activeWorld().entries.set(account, password), 'save'),
    deletePassword: (_service: string, account: string) =>
      entry(account, () => void activeWorld().entries.delete(account), 'remove'),
  }))
}

type KeychainCall = 'read' | 'save' | 'remove'

/** The timers, the clocks and the network of everything that runs inside a model run. */
function stubGlobals(): void {
  const real = { setTimeout, clearTimeout, now: Date.now, monotonic: performance.now, fetch }
  vi.spyOn(Date, 'now').mockImplementation(() => world?.clock.clientNow() ?? real.now())
  vi.spyOn(performance, 'now').mockImplementation(
    () => world?.clock.monoNow() ?? real.monotonic.call(performance)
  )
  vi.stubGlobal('setTimeout', (fn: () => void, ms = 0) => {
    if (!world || !running.getStore()) return real.setTimeout(fn, ms)
    const id = world.timer(fn, ms, ms <= 250 ? 'retry' : 'app')
    const handle = { id, unref: () => handle, ref: () => handle, hasRef: () => true }
    return handle
  })
  vi.stubGlobal('clearTimeout', (handle: unknown) => {
    const { id } = (handle ?? {}) as { id?: TimerId }
    if (typeof id === 'number' && world) world.clock.clearTimeout(id)
    else real.clearTimeout(handle as NodeJS.Timeout)
  })
  const realTimeoutSignal = AbortSignal.timeout.bind(AbortSignal)
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    if (!world || !running.getStore()) return realTimeoutSignal(ms)
    const abort = new AbortController()
    world.timer(() => abort.abort(new DOMException('timed out', 'TimeoutError')), ms, 'meTimeout')
    return abort.signal
  })
  vi.stubGlobal('fetch', (input: string | URL, init: RequestInit = {}) => {
    const context = running.getStore()
    if (!context) throw new Error(`a request of nobody: ${String(input)}`)
    return context.desktop.answer(new URL(String(input)), init, context)
  })
}

export async function loadAppModel() {
  stubKeychain()
  const harness = await createNativeCommitTestHarness()
  const [{ AppService: Service }, { TokenStore: Store }, { ApiError }] = await Promise.all([
    import('../../src/appService.js'),
    import('../../src/tokenStore.js'),
    import('../../src/httpClient.js'),
  ])
  const { runtimeConfig, optionA, optionB, userDataDir } = harness
  const options = [optionA, optionB] as const
  const envKeys = options.map(option =>
    runtimeConfig.resolveEnvKey(option.externalRestApiBaseUrl, option.rpcProxyBaseUrl)
  ) as [string, string]
  const uploadPath = path.join(userDataDir, 'model-upload.bin')
  await fs.writeFile(uploadPath, Buffer.alloc(PART_BYTES * UPLOAD_PARTS, 1))
  stubGlobals()
  return {
    Service,
    Store,
    ApiError,
    options,
    envKeys,
    userDataDir,
    uploadPath,
    activeEnvKey: () => runtimeConfig.getActiveEnvKey(),
    restBaseUrl: () => runtimeConfig.config.externalRestApiBaseUrl,
    /** A run starts signed out, in the first environment and with an empty disk. */
    async reset() {
      world = null
      await runtimeConfig.selectDesktopRuntimeConfigOption(optionA.id)
      for (const name of await fs.readdir(userDataDir))
        if (/^(session-token|gfs-upload)/.test(name)) rmSync(path.join(userDataDir, name))
    },
  }
}

/** `createApp` of a `SessionWorld` whose desktop is the real app. */
export function appWorld(model: AppModel) {
  return (clock: SimClock, network: SimNetwork): WorldApp<AppDesktop> => {
    const created = new AppWorld(model, clock, network)
    world = created
    return created
  }
}

export const leaveAppWorld = (): void => {
  world = null
}

class AppWorld implements WorldApp<AppDesktop> {
  /** The keychain, by account. */
  readonly entries = new Map<string, string>()
  readonly endedByUser = new Set<string>()
  readonly store: AppStore
  readonly environment: { active: 0 | 1; saved: 0 | 1 }
  readonly pacesRestores = true

  constructor(
    readonly model: AppModel,
    readonly clock: SimClock,
    readonly network: SimNetwork
  ) {
    this.store = new AppStore(this)
    // Both belong to the configuration of the app, which survives a restart.
    const active = () => (model.activeEnvKey() === model.envKeys[0] ? 0 : 1)
    this.environment = Object.defineProperties({} as { active: 0 | 1; saved: 0 | 1 }, {
      active: { get: active, set: () => undefined },
      saved: { get: active },
    })
  }

  start(processId: number): AppDesktop {
    return new AppDesktop(processId, this)
  }

  /** The files of the app are real ones, and no step of the model stands for their reads. */
  async flush(): Promise<void> {
    for (let quiet = 0; quiet < 3; ) {
      await new Promise<void>(resolve => setImmediate(resolve))
      const busy = process
        .getActiveResourcesInfo()
        .some(name => name.endsWith('Req') || name.startsWith('FSReq'))
      quiet = busy ? 0 : quiet + 1
    }
  }

  /** A timer of the running desktop, which dies with it. */
  timer(fn: () => void, ms: number, label: string): TimerId {
    const context = running.getStore()!
    return context.desktop.timer(() => running.run(context, fn), ms, label)
  }

  keychain(
    call: KeychainCall,
    account: string,
    change: () => string | null | void
  ): Promise<unknown> {
    return this.store.call(running.getStore()!.desktop.process, () => {
      if (this.store.failing[call]) {
        if (call === 'remove') this.store.removalsRefused += 1
        if (call === 'read') this.store.readsRefused += 1
        throw new Error(`the keychain refused to ${call} ${account}`)
      }
      return change()
    })
  }

  /** What a start would read of an environment. Files stand in for a keychain that refuses. */
  savedToken(env: 0 | 1, keychainReads = !this.store.failing.read): string | null {
    const envKey = this.model.envKeys[env]
    const entry = this.entries.get(`${KEYCHAIN_ACCOUNT}::${envKey}`)
    if (keychainReads && entry && entry !== TOMBSTONE) return entry
    const file = (extension: string) => {
      try {
        return readFileSync(
          path.join(this.model.userDataDir, `session-token-${envKey}.${extension}`),
          'utf8'
        )
      } catch {
        return ''
      }
    }
    const encrypted = file('enc')
    if (encrypted) return encrypted.replace(/^encrypted:/, '')
    const plain = file('json')
    return plain ? ((JSON.parse(plain) as { token?: string }).token ?? null) : null
  }
}

/** The real `TokenStore` of each process, and what the oracle has to know of its operations. */
export class AppStore implements ModelStore {
  readonly operations: StoreOperation[] = []
  readonly failing = { save: false, read: false, remove: false }
  slowMs = 0
  removalsRefused = 0
  readsRefused = 0
  readonly violations: string[] = []
  readonly pending = new Map<Promise<unknown>, SimProcess>()
  private readonly owners = new Map<StoreOperation, SimProcess>()
  private readonly waiting = new Set<() => void>()

  constructor(private readonly app: AppWorld) {}

  get slots(): [string | null, string | null] {
    return [this.app.savedToken(0), this.app.savedToken(1)]
  }

  get waitsForKeychain(): boolean {
    return this.waiting.size > 0
  }

  answerNow(): void {
    this.slowMs = 0
    for (const answer of [...this.waiting]) answer()
  }

  async call<T>(process: SimProcess, operation: () => T): Promise<T> {
    await this.app.network.step('keychain', 200)
    if (this.slowMs > 0) await this.unlocked()
    return process.alive ? operation() : forever<T>()
  }

  private unlocked(): Promise<void> {
    return new Promise(resolve => {
      const answer = () => {
        this.app.clock.clearTimeout(timer)
        this.waiting.delete(answer)
        resolve()
      }
      const timer = this.app.clock.setTimeout(answer, this.slowMs, 'keychain')
      this.waiting.add(answer)
    })
  }

  /** A crash in the middle of an operation leaves on disk whatever it had already done. */
  processEnded(process: SimProcess): void {
    for (const [operation, owner] of this.owners)
      if (owner === process && !operation.done)
        operation.done = this.app.savedToken(operation.env as 0 | 1, true) === operation.token
  }

  /** Quitting waits for the whole operation, as `closeTokenStoreAdmission` does. */
  observe(process: SimProcess, onRead: () => void): TokenStore {
    const real = new this.app.model.Store()
    const track = async <T>(call: Promise<T>): Promise<T> => {
      this.pending.set(call, process)
      const settled = () => void this.pending.delete(call)
      call.then(settled, settled)
      return call
    }
    const change = async <T>(
      kind: 'save' | 'clear',
      envKey: string,
      token: string | null,
      run: () => Promise<T>
    ): Promise<T> => {
      const env = this.app.model.envKeys.indexOf(envKey) as 0 | 1
      const operation: StoreOperation = { kind, env, token, done: false, kept: null }
      this.operations.push(operation)
      this.owners.set(operation, process)
      const { removalsRefused } = this
      const logout = kind === 'clear' ? running.getStore()?.logout : undefined
      if (logout) logout.clear = operation
      try {
        return await track(run())
      } finally {
        operation.done = true
        if (logout) logout.clearedAt = this.app.clock.serverNow()
        const saved = this.app.savedToken(env, true)
        if (saved !== null && saved !== token) {
          operation.kept = saved
          if (this.removalsRefused === removalsRefused)
            this.violations.push(`a ${kind} left another token, and nothing refused to remove it`)
        }
      }
    }
    return {
      getSessionToken: (envKey: string, options?: object) => {
        onRead()
        return track(real.getSessionToken(envKey, options))
      },
      setSessionToken: (token: string, envKey: string) =>
        change('save', envKey, token, () => real.setSessionToken(token, envKey)),
      clearSessionToken: async (envKey: string, options?: object) => {
        const { readsRefused } = this
        const cleared = await change('clear', envKey, null, () =>
          real.clearSessionToken(envKey, options)
        )
        const env = this.app.model.envKeys.indexOf(envKey) as 0 | 1
        const left = this.app.savedToken(env, true) !== null
        // A keychain that refuses to be read does not tell what it holds.
        if (cleared.tokenLeft !== left && this.readsRefused === readsRefused)
          this.violations.push(`a clear said that a token was ${left ? 'not ' : ''}left`)
        return cleared
      },
    } as unknown as TokenStore
  }
}

/** What a renewal must leave as it was. */
type Untouched = Readonly<Record<string, unknown>>

export class AppDesktop implements ModelDesktop {
  readonly process: SimProcess
  readonly app: AppService
  readonly core: SessionCore
  readonly states: ModelDesktop['states'] = []
  readonly episodes: RenewalEpisode[] = []
  readonly installed: Installed[] = []
  readonly ended: ModelDesktop['ended'] = []
  readonly restoreRenewals: number[] = []
  readonly coreSections: ModelDesktop['coreSections'] = []
  readonly queueIdle: ModelDesktop['queueIdle'] = []
  /** What no server is to blame for: a team hop that failed half way ends the session by itself. */
  readonly endedByHop: string[] = []
  readonly logouts: Logout[] = []
  readonly signIns: SignIn[] = []
  readonly violations: string[] = []
  queueDepth = 0
  queueHeldSince: number | null = null
  loginFaults = { uploadsDoNotStop: false }
  /** What the uploads take to stop at a sign-in or a logout. */
  uploadsStopInMs = 0
  uploading: Promise<unknown> | null = null
  /** How often the window was told that its session ended. */
  timesTold = 0

  private readonly internals: Internals
  private readonly streams = new Map<Route, { token: string; end(error?: Error): void }>()
  private readonly timers = new Set<TimerId>()
  private openEpisode: RenewalEpisode | null = null
  private endingByServer = false
  /** Sign-ins, logouts and environment changes that took effect, now and when a start read the disk. */
  private userActs = { done: 0, whenRead: 0 }

  constructor(
    id: number,
    private readonly world: AppWorld
  ) {
    const { clock, network, model } = world
    this.process = { id, alive: true }
    this.queueIdle.push({ order: network.nextOrder(), from: clock.monoNow() })
    const sessionClock = this.clockWith(CORE_TIMER)
    const options: AppServiceOptions = {
      tokenStore: world.store.observe(this.process, () => {
        this.userActs.whenRead = this.userActs.done
      }),
      sessionClock,
      ...exitsTo(() => (this.timesTold += 1)),
      onSessionRenewalChanged: state => this.states.push({ state, at: clock.serverNow() }),
      gfsWatch: {
        fetch: (input, init) => fetch(input, init),
        clock: this.clockWith('watch'),
        random: () => 0,
      },
    }
    this.app = this.run(() => new model.Service(options))
    this.internals = this.app as unknown as Internals
    this.core = this.internals.sessionCore
    this.observeQueue()
    this.observeEnvironment()
    this.observeCore()
    this.observeUploads()
  }

  private clockWith(label: string) {
    const { clock } = this.world
    return {
      now: () => clock.clientNow(),
      monotonic: () => clock.monoNow(),
      setTimeout: (fn: () => void, ms: number) => this.timer(() => this.run(fn), ms, label),
      clearTimeout: (id: unknown) => clock.clearTimeout(id as TimerId),
    }
  }

  timer(fn: () => void, ms: number, label: string): TimerId {
    // What a dead process still had to do goes on in this one. It leaves no timer behind.
    if (!this.process.alive) return 0
    const id = this.world.clock.setTimeout(
      () => {
        this.timers.delete(id)
        fn()
      },
      ms,
      label
    )
    this.timers.add(id)
    return id
  }

  private run<T>(operation: () => T): T {
    return running.run({ desktop: this }, operation)
  }

  // ─── What the oracle is told ───────────────────────────────────────────────

  private observeQueue(): void {
    const { clock, network } = this.world
    const commit = this.internals.withNativeAuthEnvironmentCommit.bind(this.app)
    this.internals.withNativeAuthEnvironmentCommit = operation => {
      const logout = running.getStore()?.logout
      if (this.queueDepth === 0) this.queueIdle.at(-1)!.to = clock.monoNow()
      this.queueDepth += 1
      const section = commit(() => {
        this.queueHeldSince = clock.monoNow()
        if (!logout) return operation()
        logout.order = network.nextOrder()
        logout.sid = this.core.credential?.sid
        logout.readsRefused = this.world.store.readsRefused
        const turn = operation()
        // Before the next turn, which may be of a start that reads the disk.
        const ended = () => {
          logout.endedOrder = network.nextOrder()
          this.userActs.done += 1
        }
        turn.then(ended, ended)
        return turn
      })
      const done = () => {
        this.queueDepth -= 1
        this.queueHeldSince = null
        if (this.queueDepth === 0)
          this.queueIdle.push({ order: network.nextOrder(), from: clock.monoNow() })
      }
      section.then(done, done)
      return section
    }
  }

  /** The note of the uploads that a sign-in or a logout suspends may not get to the disk. */
  private observeUploads(): void {
    const update = this.internals.updateDesktopGfsUploadState.bind(this.app)
    this.internals.updateDesktopGfsUploadState = async change => {
      const context = running.getStore()
      if (context?.signIn || context?.logout) {
        const ms = this.uploadsStopInMs
        if (ms > 0) await new Promise<void>(resolve => this.timer(resolve, ms, 'uploadLag'))
        if (this.loginFaults.uploadsDoNotStop)
          throw new Error('the state of the uploads could not be written')
      }
      return update(change)
    }
  }

  /** Choosing the environment that is active changes nothing. */
  private observeEnvironment(): void {
    const { model } = this.world
    const change = this.internals.applyRuntimeEnvironmentChange.bind(this.app)
    this.internals.applyRuntimeEnvironmentChange = async (...args) => {
      const before = model.activeEnvKey()
      try {
        return await change(...args)
      } finally {
        if (model.activeEnvKey() !== before) this.userActs.done += 1
      }
    }
  }

  private observeCore(): void {
    const { clock } = this.world
    const { core } = this
    const { deps } = core as unknown as { deps: SessionCoreDeps }
    const original = { ...deps }
    deps.runInCommit = operation => {
      const from = clock.serverNow()
      const section = original.runInCommit(operation)
      const ended = () => void this.coreSections.push({ from, to: clock.serverNow() })
      section.then(ended, ended)
      return section
    }
    deps.requestMe = (...args) =>
      running.run({ desktop: this, byCore: true }, () => original.requestMe(...args))
    deps.onEvent = event => this.onEvent(event)
    deps.onRenewed = credential => {
      const before = this.untouched()
      const watch = this.streams.get('watchOpen')
      original.onRenewed(credential)
      this.noteInstalled(credential, 'renewal')
      const after = this.untouched()
      if (watch && this.streams.get('watchOpen') !== watch)
        this.violations.push('a renewal closed the watch')
      for (const [name, value] of Object.entries(before))
        if (after[name] !== value) this.violations.push(`a renewal changed ${name}`)
    }
    deps.endSession = async credential => {
      const { sid } = credential
      const told = this.timesTold
      this.endingByServer = true
      try {
        await original.endSession(credential)
      } finally {
        this.endingByServer = false
      }
      this.noteEnded(sid, 'server')
      if (this.timesTold !== told + 1)
        this.violations.push(`the window was told ${this.timesTold - told} times of an end`)
    }
    const install = core.install.bind(core)
    core.install = (token, environment) => {
      const credential = install(token, environment)
      const via = running.getStore()?.restoring ? 'restore' : 'login'
      if (via === 'login') this.userActs.done += 1
      else this.expectNobodyActed('installed')
      if (credential) this.noteInstalled(credential, via)
      else this.violations.push('a token that is no session of this kind was to be installed')
      return credential
    }
    const clear = core.clear.bind(core)
    core.clear = () => {
      const sid = core.credential?.sid
      if (sid && !this.endingByServer) this.noteEnded(sid, 'user')
      if (sid && this.internals.gfsOwnedTeamTransitionDepth > 0) this.endedByHop.push(sid)
      clear()
    }
    const recover = core.recoverInCommit.bind(core)
    core.recoverInCommit = async (credential, environment, refusedByMe) => {
      this.expectNobodyActed('renewed')
      const before = this.episodes.length
      const recovery = await recover(credential, environment, refusedByMe)
      this.restoreRenewals.push(this.episodes.length - before)
      // The user may have left that session, and the app quit before the disk forgot it.
      const left = this.world.endedByUser.has(credential.sid)
      if (recovery.kind === 'ended' && !left) this.noteEnded(credential.sid, 'server')
      return recovery
    }
  }

  /** The user has chosen since the start read the disk: what it read is no longer the session. */
  private expectNobodyActed(what: string): void {
    if (this.userActs.done !== this.userActs.whenRead)
      this.violations.push(`a start ${what} a session after the user chose another`)
  }

  /** The user left the session of `env`: no start may bring it back. */
  private expectForgotten(env: 0 | 1): void {
    const { store } = this.world
    // The next logout may have begun by now.
    const last = store.operations.filter(({ env: of, done }) => of === env && done).at(-1)
    if (this.world.savedToken(env, true) !== null && !last?.kept)
      this.violations.push('the disk kept a session that the user left')
  }

  private untouched(): Untouched {
    const { sessionGeneration, gfsAuthEpoch, sandboxUiSessionEpoch } = this.internals
    const { accessCatalog, teamDirectoryCache, rpcTokenManager } = this.internals
    return {
      sessionGeneration,
      gfsAuthEpoch,
      sandboxUiSessionEpoch,
      'the catalog': accessCatalog,
      'the teams': teamDirectoryCache,
      'the RPC token': rpcTokenManager.cache,
      user: this.app.getCachedUserId(),
      'the notification streams': this.app.getWorkflowNotificationStreamStatus().active,
      'what the window was told': this.timesTold,
    }
  }

  private onEvent(event: SessionCoreEvent): void {
    if (event.type !== 'renewal') return
    const episode = this.openEpisode!
    this.openEpisode = null
    episode.trigger = event.trigger
    episode.overLargeBody = event.overLargeBody
    episode.endedAt = this.world.clock.serverNow()
    episode.endedAtClientClock = this.world.clock.clientNow()
    episode.endedOrder = this.world.network.nextOrder()
  }

  private noteInstalled(credential: SessionCredential, via: Installed['via']): void {
    const { token, sid, jti, expiresAtMs } = credential
    const { clock, network } = this.world
    this.installed.push({
      token,
      sid,
      jti,
      expiresAtMs,
      via,
      at: clock.serverNow(),
      order: network.nextOrder(),
      skewMs: clock.clientSkewMs,
    })
  }

  private noteEnded(sid: string, by: 'server' | 'user'): void {
    if (by === 'user') this.world.endedByUser.add(sid)
    const { clock, network } = this.world
    this.ended.push({ sid, at: clock.serverNow(), order: network.nextOrder(), by })
  }

  get shownUser(): string | null {
    return this.app.getCachedUserId()
  }

  get renewing(): boolean {
    return this.openEpisode !== null
  }

  get notifications(): ModelDesktop['notifications'] {
    return {
      wanted: this.app.getWorkflowNotificationStreamStatus().active > 0,
      open: this.streams.get('notifications') ?? null,
    }
  }

  /** The app keeps the watch open for as long as there is a session. */
  get watch(): ModelDesktop['watch'] {
    return {
      wanted: this.core.credential !== null,
      open: this.streams.get('watchOpen') ?? null,
    }
  }

  // ─── The network ───────────────────────────────────────────────────────────

  async answer(
    url: URL,
    init: RequestInit,
    { byCore, restoring, signIn }: Context
  ): Promise<Response> {
    const { model, network } = this.world
    const method = init.method ?? 'GET'
    const name = `${method} ${url.pathname}`
    if (name === 'GET /api/v1/desktop/environment') return new Response(null, { status: 503 })
    restoring?.onRequest()
    const headers = new Headers(init.headers)
    const token = (headers.get('authorization') ?? '').replace(/^Bearer /, '')
    const env = model.options.findIndex(
      option => new URL(option.externalRestApiBaseUrl).origin === url.origin
    )
    const { route, userName } = routeOf(name, init)
    if (route === 'login' && headers.get('x-evenfire-session-contract') !== 'v2')
      this.violations.push('a sign-in did not ask for a session that can be renewed')
    const asked = headers.get('x-model')
    const isPart = name === `PUT ${UPLOADS}/${UPLOAD_ID}/parts/${url.pathname.split('/').at(-1)}`
    const shape: ModelRequest = asked
      ? (JSON.parse(asked) as ModelRequest)
      : isPart
        ? { kind: 'part', bodyBytes: PART_BYTES, bytesPerSecond: 105_000 }
        : route === 'me' && !byCore
          ? // A restore asks about a token that is not installed, and a team hop, for the team.
            { kind: token === this.core.credential?.token ? 'hop-me' : 'me-restore' }
          : {}
    const sent = network.log.length
    if (route === 'renew') this.episodeOf(token)
    const reply = network.request(this.process, {
      route,
      ...shape,
      token: token || undefined,
      userName,
      restBaseUrl: restBaseUrlOf(env),
      signal: init.signal ?? undefined,
    })
    if (route === 'renew') this.openEpisode!.attempts.push(network.log[sent]!.tag)
    if (route === 'login' && signIn) signIn.tag = network.log[sent]!.tag
    // The body is a file that nobody else would close.
    if (init.body && typeof init.body !== 'string')
      void new Response(init.body).arrayBuffer().catch(() => undefined)
    let answer: SimReply
    try {
      answer = await reply
    } catch (error) {
      if (init.signal?.aborted) throw init.signal.reason
      throw error instanceof ConnectionLost ? new TypeError('fetch failed') : error
    }
    if (route === 'renew') {
      this.openEpisode!.status = answer.status
      this.openEpisode!.retryAfterMs = answer.retryAfterMs
    }
    if (answer.status !== 200) return refusal(answer, url)
    if (route === 'notifications' || route === 'watchOpen')
      return this.openStream(route, token, init.signal ?? undefined)
    return json(this.bodyOf(name, token, answer), url)
  }

  private episodeOf(token: string): void {
    const { sid, jti } = readSessionCredential(token)!
    if (!this.openEpisode) {
      const { clock } = this.world
      this.openEpisode = {
        sid,
        jti,
        attempts: [],
        startedAt: clock.serverNow(),
        startedAtClientClock: clock.clientNow(),
      }
      this.episodes.push(this.openEpisode)
    }
    delete this.openEpisode.status
    delete this.openEpisode.retryAfterMs
  }

  private bodyOf(name: string, token: string, answer: SimReply): unknown {
    const meOf = (ownToken: string) =>
      testSessionMe({ id: claimsOf(ownToken).sub, teamId: null, teamName: null, role: null })
    if (name.endsWith('/password-login')) return { token: answer.token, me: meOf(answer.token!) }
    if (name.endsWith('/session/renew')) return { token: answer.token }
    if (name === 'GET /api/v1/me') return meOf(token)
    if (name.endsWith('/me/switch-team')) return { token, team: { ...TEAM, role: 'member' } }
    if (name.endsWith('/me/contexts')) return { contextIds: [] }
    if (name.endsWith('/me/agents')) return { agentNames: ['agent-a'] }
    if (name.endsWith('/me/teams/directory')) return { currentTeamId: '', items: [] }
    if (name.endsWith('/rpc/token'))
      return {
        token: 'rpc',
        accessScope: 'user',
        teamId: null,
        scopes: RPC_SCOPES,
        hostRefs: ['agent-a'],
        expiresInSeconds: 300,
      }
    if (name.endsWith('/gfs/resolve'))
      return {
        ok: true,
        data: {
          resourceId: RESOURCE,
          rid: RESOURCE,
          gfsUri: `gfs://main/${RESOURCE}`,
          drive: 'main',
          parentResourceId: null,
          name: 'a.txt',
          kind: 'file',
          path: '/a.txt',
          version: 1,
          bytes: 4,
        },
      }
    if (name.endsWith('/gfs/capabilities'))
      return { upload: { resumableV2: { enabled: true, maxConcurrentPartsPerSession: 1 } } }
    if (name.endsWith('/status'))
      return { ok: true, data: { session: uploadIn('uploading'), parts: [], nextCursor: null } }
    if (name.includes('/gfs/uploads'))
      return { ok: true, data: uploadIn(name.endsWith('/complete') ? 'completed' : 'uploading') }
    return {}
  }

  /** It stays open until the server closes it, the caller leaves or the machine sleeps. */
  private openStream(
    route: 'notifications' | 'watchOpen',
    token: string,
    signal: AbortSignal | undefined
  ): Response {
    const { clock, network } = this.world
    const openedAt = clock.serverNow()
    const encoder = new TextEncoder()
    let timer: TimerId
    let stream!: { token: string; end(error?: Error): void }
    const body = new ReadableStream<Uint8Array>({
      start: controller => {
        const line = (frame: object) =>
          controller.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`))
        stream = {
          token,
          end: error => {
            if (this.streams.get(route) !== stream) return
            this.streams.delete(route)
            clock.clearTimeout(timer)
            if (error) controller.error(error)
            else controller.close()
          },
        }
        const everyBeat = (ms: number, beat: () => boolean) => {
          timer = clock.setTimeout(
            () => {
              if (this.streams.get(route) !== stream || !this.process.alive) return
              if (beat()) everyBeat(ms, beat)
              else stream.end()
            },
            ms,
            'heartbeat'
          )
        }
        if (route === 'notifications') {
          const server = network.issuerOf(claimsOf(token).sid)
          everyBeat(NOTIFICATIONS_HEARTBEAT_MS, () => server.keepsNotifications(token, openedAt))
          return
        }
        line({ schemaVersion: 1, type: 'ready', ...READY })
        const expiresAt = claimsOf(token).exp * 1000
        everyBeat(WATCH_HEARTBEAT_MS, () => {
          const open = clock.serverNow() < expiresAt
          line({ schemaVersion: 1, ...(open ? HEARTBEAT : SESSION_EXPIRED) })
          return open
        })
      },
    })
    this.streams.get(route)?.end()
    this.streams.set(route, stream)
    signal?.addEventListener('abort', () => stream.end(signal.reason as Error), { once: true })
    return new Response(body, { status: 200 })
  }

  /** The disk of an environment as another version of the app left it. */
  writeKeychain(env: 0 | 1, token: string): void {
    const { envKeys, userDataDir } = this.world.model
    for (const extension of ['enc', 'json'])
      rmSync(path.join(userDataDir, `session-token-${envKeys[env]}.${extension}`), { force: true })
    this.world.entries.set(`${KEYCHAIN_ACCOUNT}::${this.world.model.envKeys[env]}`, token)
  }

  // ─── What the user and the system do ───────────────────────────────────────

  kill(): void {
    this.world.network.dropProcess(this.process)
    this.process.alive = false
    for (const id of this.timers) this.world.clock.clearTimeout(id)
    this.world.store.processEnded(this.process)
    for (const { end } of [...this.streams.values()]) end()
  }

  async login(userName: string): Promise<'installed' | 'aborted' | 'failed'> {
    const signIn: SignIn = { settled: false }
    this.signIns.push(signIn)
    try {
      const { sessionGeneration } = await running.run({ desktop: this, signIn }, () =>
        this.app.passwordLogin(`${userName}@example.test`, 'synthetic')
      )
      return sessionGeneration === this.app.getSessionGeneration() ? 'installed' : 'aborted'
    } catch {
      return 'failed'
    } finally {
      signIn.settled = true
    }
  }

  async logout(): Promise<void> {
    const { active } = this.world.environment
    const logout: Logout = {}
    this.logouts.push(logout)
    try {
      const { savedTokenLeft } = await running.run({ desktop: this, logout }, () =>
        this.app.logout()
      )
      const couldRead = this.world.store.readsRefused === logout.readsRefused
      if (!logout.clear) this.violations.push('a logout did not look at the disk')
      else if (logout.clear.kept !== null && !savedTokenLeft && couldRead)
        this.violations.push('a logout left the saved token and did not say so')
    } catch (error) {
      this.violations.push(`a logout failed: ${String(error)}`)
    }
    if (logout.sid && !this.ended.some(({ sid }) => sid === logout.sid))
      this.violations.push('a logout did not end the session of the app')
    if (this.world.environment.active === active) this.expectForgotten(active)
  }

  async switchEnvironment(): Promise<'switched' | 'unchanged'> {
    const { active } = this.world.environment
    const { id } = this.world.model.options[active === 0 ? 1 : 0]
    await this.run(() => this.app.selectRuntimeConfig(id))
    if (this.world.environment.active !== active) this.expectForgotten(active)
    return 'switched'
  }

  async restore(onRequest: () => void): ReturnType<ModelDesktop['restore']> {
    const had = this.core.credential?.sid
    const { authenticated } = await running.run({ desktop: this, restoring: { onRequest } }, () =>
      this.app.getSessionState()
    )
    return authenticated && this.core.credential?.sid !== had ? 'restored' : 'none'
  }

  wake(): void {
    this.run(() => this.app.onWake())
  }

  loseStreams(): void {
    for (const { end } of [...this.streams.values()]) end(new TypeError('terminated'))
  }

  private async outcomeOf(operation: () => Promise<unknown>): ReturnType<ModelDesktop['send']> {
    try {
      await this.run(operation)
      return 'ok'
    } catch {
      return 'failed'
    }
  }

  /** A request of any screen, by the only door that they have. */
  send({ kind, bodyBytes, bytesPerSecond }: ModelRequest = {}): ReturnType<ModelDesktop['send']> {
    const shape = JSON.stringify({ kind, bodyBytes, bytesPerSecond })
    return this.outcomeOf(() =>
      this.internals.sendWithSession(
        async token => {
          const response = await fetch(`${this.world.model.restBaseUrl()}/api/v1/model`, {
            headers: { authorization: `Bearer ${token}`, 'x-model': shape },
          })
          if (response.status !== 200)
            throw new this.world.model.ApiError('refused', response.status, '')
        },
        undefined,
        { bodyBytes }
      )
    )
  }

  /** What the first screens ask for, which the app then keeps for the session. */
  openScreens(): Promise<unknown> {
    return this.outcomeOf(async () => {
      await this.app.getInitialTeamsDirectory()
      await this.app.getAccessCatalog()
      await this.internals.issueRpcTokenForHostRefs(RPC_SCOPES, ['agent-a'])
    })
  }

  /** Opens a workflow of a team: the token crosses the commit queue four times. */
  hop(): Promise<unknown> {
    this.internals.workflowTeamByKey.set('recipes/daily', TEAM.id)
    return this.outcomeOf(() => this.app.readWorkflow('recipes', 'daily'))
  }

  /** Sent and awaited with the commit queue held. */
  approve(): Promise<unknown> {
    return this.outcomeOf(() => this.app.decideWorkflowApproval(APPROVAL_ID, 'approve'))
  }

  download(): Promise<unknown> {
    return this.outcomeOf(() => this.app.downloadGfsUri(`gfs://main/${RESOURCE}`, 1024))
  }

  /** One at a time: the server of the model knows a single upload. */
  upload(): void {
    if (this.uploading || !this.core.credential) return
    const { uploadPath } = this.world.model
    this.uploading = this.outcomeOf(() =>
      this.app.createGfsFileFromPath(RESOURCE, 'a.bin', uploadPath)
    ).finally(() => (this.uploading = null))
  }

  startNotifications(): void {
    if (!this.core.credential || this.notifications.wanted) return
    this.run(() => this.app.startWorkflowNotificationStream('stream', 1, () => undefined))
  }
}

const READY = {
  connId: 'a'.repeat(32),
  heartbeatMs: WATCH_HEARTBEAT_MS,
  accepted: [],
  rejected: [],
  deferred: [],
}
const HEARTBEAT = { type: 'heartbeat' }
const SESSION_EXPIRED = { type: 'stream.closing', reason: 'session_expired' }

function uploadIn(state: 'uploading' | 'completed') {
  const bytes = PART_BYTES * UPLOAD_PARTS
  return {
    uploadId: UPLOAD_ID,
    drive: 'main',
    operation: 'create',
    expectedBytes: bytes,
    partBytes: PART_BYTES,
    partCount: UPLOAD_PARTS,
    state,
    contiguousBytes: 0,
    committedBytes: state === 'completed' ? bytes : 0,
    committedPartCount: 0,
    activePartCount: 0,
    expiresAt: '2030-01-01T00:00:00.000Z',
  }
}

function routeOf(name: string, init: RequestInit): { route: Route; userName?: string } {
  if (name === 'POST /api/v1/auth/password-login') {
    const { email } = JSON.parse(String(init.body)) as { email: string }
    return { route: 'login', userName: email.split('@')[0] }
  }
  if (name === 'POST /api/v1/auth/session/renew') return { route: 'renew' }
  if (name === 'POST /api/v1/auth/logout') return { route: 'logout' }
  if (name === 'GET /api/v1/me') return { route: 'me' }
  if (name === 'GET /api/v1/notifications/stream') return { route: 'notifications' }
  if (name.endsWith('/gfs/watch'))
    return { route: name.startsWith('GET') ? 'watchOpen' : 'watchPut' }
  return { route: 'protected' }
}

function json(body: unknown, url: URL): Response {
  const response = new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
  Object.defineProperty(response, 'url', { value: url.href })
  return response
}

function refusal({ status, retryAfterMs }: SimReply, url: URL): Response {
  const headers = new Headers({ 'content-type': 'application/json' })
  if (retryAfterMs !== undefined) headers.set('retry-after', String(retryAfterMs / 1000))
  const response = new Response(JSON.stringify({ error: 'refused' }), { status, headers })
  Object.defineProperty(response, 'url', { value: url.href })
  return response
}
