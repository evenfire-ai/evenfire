import { vi } from 'vitest'
import type { Scheduler } from 'fast-check'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { URL as NodeUrl, fileURLToPath } from 'node:url'
import { format } from 'node:util'
import type { AppService } from '../src/appService.js'
import { BrowserSignInAttempts } from '../src/browserSignIn.js'
import type { TokenStore } from '../src/tokenStore.js'
import type { BrowserSignInSnapshot, SessionMe } from '../src/types.js'
import { testSessionMe, testTeamSwitchResult } from './authTestFixtures.js'
import { FakeBrowserSignInClock } from './browserSignInClock.js'
import {
  type EdgeContractRecord,
  type EdgeRecordKey,
  deriveEdgeRecord,
  edgeResponse,
  readEdgeRecord,
} from './edgeContractRecords.js'
import { testSessionToken } from './sessionTokens.js'

/**
 * The real `AppService` for the browser sign-in model (state model §7.3): a temp `userData`
 * with stored profiles A and B and a REST-only profile C, `electron` mocked, the token store
 * passed through `AppServiceOptions.tokenStore`, `bindChatStoreForUser` mocked, and HTTP
 * mocked at `fetch` only, so the real `AuthClient` and `requestJson` run. The token store is a
 * fake, or with `realTokenStore` the real `TokenStore` on `darwin` with `keytar` mocked, so its
 * quit-drain admission (V33) runs (revision 2.2). The service gets the
 * test-only generation observer (feeding `bumpLog`) and a `FakeBrowserSignInClock` through its
 * constructor, which `main.ts` never passes, and the links option, which `main.ts` takes from the
 * dev-isolation policy. Each snapshot the service pushes through `onBrowserSignInChanged` lands
 * in `pushes`, unless the harness is built without a push target.
 */

/** One counter is shared by every recorder, so records of different kinds can be ordered. */
export type SeqRecord<T> = Readonly<{ seq: number; value: T }>

export { FakeBrowserSignInClock } from './browserSignInClock.js'

/**
 * Snapshots as the real `BrowserSignInAttempts` pushes them (T1), for tests that only carry a
 * snapshot across a boundary (IPC, `main.ts`). Attempt 1 waits, redeems, ends `failed` with a
 * reason and is acknowledged; attempt 2 is cancelled; attempt 3 is refused with a reason. In push
 * order: waiting, redeeming, ended, idle, waiting, ended, waiting, ended.
 */
export async function pushedBrowserSignInSnapshots(): Promise<BrowserSignInSnapshot[]> {
  const pushes: BrowserSignInSnapshot[] = []
  const store = new BrowserSignInAttempts({
    push: snapshot => pushes.push(snapshot),
    warn: (message, error) => {
      throw new Error(`pushedBrowserSignInSnapshots: unexpected warning ${message}`, {
        cause: error,
      })
    },
    clock: new FakeBrowserSignInClock(),
  })
  const binding = {
    environmentKey: 'env-a',
    profileId: null,
    restBaseUrl: 'https://edge-fixture.example.test',
  }
  const record = (n: number) =>
    store.record({
      state: `fake-state-${n}`,
      verifier: `fake-verifier-${n}`,
      binding,
      generation: n,
    })
  const first = record(1)
  store.beginRedeem(first)
  store.end(first, { outcome: 'failed', reason: 'different_environment' })
  store.acknowledge(first)
  record(2)
  store.cancel()
  const third = record(3)
  store.end(third, { outcome: 'refused', reason: 'account_disabled' })
  // Each push is deferred to a microtask (D6).
  await new Promise<void>(resolve => setImmediate(resolve))
  return pushes
}

/**
 * Named by call site (N-5). Each hold applies to the next call that reaches its point.
 * - `methods`: the methods fetch, start's own read or `getLoginMethods`'s.
 * - `open`: `shell.openExternal`.
 * - `redeem`: the redeem fetch.
 * - `restoreTokenRead`: restore's `tokenStore.getSessionToken` (`restoreSavedSessionOnce`).
 * - `restoreChatBind`: restore's `bindChatStoreForUser` (`restoreSavedSessionOnce`).
 * - `installChatBind`: install's `bindChatStoreForUser`, via `bindCurrentChatStore`
 *   (`installAuthenticatedLogin`).
 * - `installTokenWrite`: install's `tokenStore.setSessionToken` (`installAuthenticatedLogin`).
 *
 * With `realTokenStore`, the two token-store holds sit on the mocked `keytar` call inside the
 * real `TokenStore`, so its admission runs around them: `restoreTokenRead` on the next
 * `keytar.getPassword` of the active environment's own account (`session-token::<active env
 * key>`, the first read of the restore's `getSessionToken`) that no `holdKeychainRead` claims,
 * `installTokenWrite` on the next `keytar.setPassword` of a token that is not a team switch's.
 * The store's other reads never take `restoreTokenRead`: a read of another environment's
 * account, and the fallbacks a read that finds no token goes on to, the legacy env keys' accounts
 * and the global `session-token` slot (`TokenStore.getSessionTokenInternal`).
 *
 * The two chat-store holds match by user id, not by call site. `restoreChatBind` takes the next
 * bind of the restore driver's user, and `installChatBind` the next bind of the redeem answer's
 * user, wherever it comes from. So any later bind of that user consumes a pending hold: the
 * team-switch `/me` refresh in `commitSessionToken`, the team-scope commit after discovery and
 * the rebind after a failed hop restore, both in `runWithTeamContextInTeamQueue`, and
 * `refreshAccessCatalog`. Set a chat-store hold only when the bind it names is the next bind of
 * that user.
 */
export type HoldPoint =
  | 'methods'
  | 'open'
  | 'redeem'
  | 'restoreTokenRead'
  | 'restoreChatBind'
  | 'installChatBind'
  | 'installTokenWrite'

export type HarnessRequest = Readonly<{
  url: string
  method: string
  path: string
  body: unknown
  headers: Readonly<Record<string, string>>
}>

/** Answers one request. The key is `<METHOD> <pathname>`, whatever the host. */
export type HarnessRouteAnswer = (request: HarnessRequest) => Response | Promise<Response>
export type HarnessRoutes = Record<string, HarnessRouteAnswer>

/**
 * A hold delays the held call's effect, not only its answer: a held token write has not saved
 * the token, and a held bind has not bound, until `release`. The scheduler, by contrast, runs a
 * call's effect at once and delays only when its caller sees the answer (`deliver`).
 */
export type HarnessHold = {
  /**
   * Lets the held call go on. A `Response` answers a held fetch; an `Error` rejects the held
   * call; nothing runs the call as it would have run. A released call does not pass through the
   * scheduler: the test chose the moment. With `realTokenStore`, the held call is the `keytar`
   * one, and the real `TokenStore` catches its rejection and falls back to a file
   * (`tokenStore.ts:280-286`, `:460-465`).
   */
  release(answer?: Response | Error): void
  readonly reached: boolean
}

export type HarnessDrainOptions = Readonly<{
  /**
   * Also wait for the auth owner queue to settle (`whenAuthCommitsSettled`). Defaults to true.
   * Pass false while a hold sits under an owner op (`restoreTokenRead`, `restoreChatBind`,
   * `installChatBind`, `installTokenWrite`): that queue cannot settle until the release.
   */
  owner?: boolean
}>

export type HarnessEnvironment = Readonly<{ optionId: string; restBaseUrl: string }>

export type BrowserSignInHarness = {
  service: AppService
  /** A and B have an RPC URL; C is REST-only, so discovery runs on it. */
  envs: Readonly<Record<'A' | 'B' | 'C', HarnessEnvironment>>
  fetches: SeqRecord<{
    url: string
    method: string
    body: unknown
    headers: Record<string, string>
    redirect: RequestRedirect | undefined
  }>[]
  /**
   * The token of each `tokenStore.setSessionToken` call, recorded when it is made. With
   * `realTokenStore` that is before admission, so a call queued behind closed admission is here
   * and has no `keytar.setPassword` in `realTokenStore.keychainCalls`.
   */
  tokenWrites: SeqRecord<string>[]
  /**
   * The environment key of each `tokenStore.getSessionToken` call, recorded when it is made
   * (with `realTokenStore`, before admission, as `tokenWrites`).
   */
  tokenReads: SeqRecord<string>[]
  /** `<METHOD> <pathname>` of the route that answered this session token, if any did. */
  issuedBy(token: string): string | undefined
  /** URLs passed to `shell.openExternal`. */
  opens: SeqRecord<string>[]
  /** Each value the generation observer was given, in order (state model §7.3, seam 1). */
  bumpLog: SeqRecord<number>[]
  /** The service's browser sign-in clock. */
  clock: FakeBrowserSignInClock
  /** Each snapshot the service pushed (`onBrowserSignInChanged`), in order. */
  pushes: SeqRecord<BrowserSignInSnapshot>[]
  /**
   * Everything the harness can see leave the service: replies of the service's methods,
   * `console.*` lines, token-store writes and the pushes. The router queue is private to the
   * router, and the harness builds only `AppService`, so it is not here.
   */
  secretsSeen: string[]
  /** `<METHOD> <pathname>` of each request that had no route. Cleanup fails while it is non-empty. */
  unrouted: string[]
  routes: HarnessRoutes
  hold(point: HoldPoint): HarnessHold
  /**
   * Waits until 3 `setImmediate` turns in a row find the scheduler idle, no file or DNS request
   * in flight and, unless `{ owner: false }`, the auth owner queue settled. It throws when 1000
   * turns with no request in flight pass without that, or once the turns with a request in
   * flight add up to 5 s.
   */
  drain(options?: HarnessDrainOptions): Promise<void>
  /**
   * A copy of what the fake token store holds: environment key → session token. It is the
   * store's content, as a restore would read it, so a model can learn which session a restore
   * would bring back after commands whose order the scheduler chose. Empty with
   * `realTokenStore`, whose content is `realTokenStore.keychain`.
   */
  storedSessionTokens(): ReadonlyMap<string, string>
  /** Set only when the harness was built with `realTokenStore`. */
  realTokenStore?: RealTokenStoreHandle
}

export type KeychainCall = Readonly<{
  method: 'getPassword' | 'setPassword' | 'deletePassword'
  /** `session-token::<envKey>`, or `session-token` for the legacy global slot. */
  account: string
}>

/**
 * The real `TokenStore` the service was built with, and what the test needs around it. The
 * admission functions come from the `tokenStore.ts` instance the service loaded: V33 is module
 * state, and the harness resets modules, so a test's own static import would be another
 * instance.
 */
export type RealTokenStoreHandle = Readonly<{
  store: TokenStore
  /** The active environment's key when the harness was built (A's). */
  activeEnvKey: string
  /** Each call the store made to the mocked `keytar`, recorded when it is made. */
  keychainCalls: SeqRecord<KeychainCall>[]
  /** What the mocked keychain holds: account → password. */
  keychain: ReadonlyMap<string, string>
  /** Holds the next `keytar.getPassword` of `envKey`'s account, before the named holds. */
  holdKeychainRead(envKey: string): HarnessHold
  /** Calls to the store (read, write or clear) that have not settled: queued or in flight. */
  unsettledCalls(): number
  closeTokenStoreAdmission(): boolean
  waitForTokenStoreOperations(): Promise<void>
  openTokenStoreAdmission(): void
}>

export type BrowserSignInHarnessOptions = Readonly<{
  scheduler?: Scheduler
  /** Loads the profiles the pre-`55331a9eb` saver wrote (G2-7) and makes its active one active. */
  legacyDuplicateProfiles?: boolean
  /** Keeps a saved session token for the active environment, so a restore has one to read. */
  keptToken?: boolean
  /** Passed as `browserSignInLinksAvailable`. Defaults to false, as the service's does. */
  linksAvailable?: boolean
  /**
   * Called with each generation value after `bumpLog` records it. A throw from it reaches the
   * service's guard around its observer.
   */
  onSessionGenerationAdvanced?: (value: number) => void
  /**
   * Called with each snapshot the service pushes, after `pushes` records it. A throw from it
   * reaches the attempt store's guard around its push (D6).
   */
  onBrowserSignInChanged?: (snapshot: BrowserSignInSnapshot) => void
  /**
   * Builds the service with no `onBrowserSignInChanged`, as when no window takes the pushes
   * (D13): nothing is pushed, so `pushes` stays empty.
   */
  withoutPushTarget?: boolean
  /**
   * Builds the service with the real `TokenStore` (state model §7.3, revision 2.2):
   * `process.platform` is `darwin` until cleanup, as `tokenStore.quitLifecycle.test.ts:31-57`
   * sets it, so the store's quit-drain admission (V33) runs; `keytar` is mocked, and
   * `safeStorage` reports no encryption. The kept token, if any, is in the mocked keychain.
   * Cleanup releases this harness's holds, reopens admission and waits until no store call is
   * left, then closes admission for good before it unmocks `keytar`. On a darwin host a later
   * call from this module instance then queues and never reaches the real keychain; elsewhere
   * admission is ungated once the platform is back, and only the settle leaves no call behind.
   */
  realTokenStore?: boolean
}>

/**
 * Answers outside the feature contract (G-5). Their bodies reuse the existing suites':
 * `authTestFixtures.ts` (`testSessionMe`, `testTeamSwitchResult`), the users of
 * `appService.setupRestoreRace.test.ts`, and the bare 401 of
 * `appService.devEdgeCompatibility.test.ts`. The password login answer is a
 * `LoginResult`, `{ token, me }` (`src/types.ts:82-85`), which `AuthClient.passwordLogin` returns
 * as it is. The `/health` answer is `{ status: 'ok' }`, as
 * `appService.discoveryLifecycle.test.ts` serves it. Each driver has its own user, so the
 * chat-store binder can tell the call sites apart by the user id it binds (N-5).
 */
export const harnessDriverUsers = Object.freeze({
  /** The user of the kept token's `/me`; the restore binds it. */
  restore: testSessionMe(),
  password: testSessionMe({
    id: 'user-b',
    email: 'user-b@example.test',
    name: 'User B',
    teamId: 'team-b',
    teamName: 'Team B',
  }),
})

/**
 * The edge's recorded `signed-in` answer, with a session of the kind that Desktop asks for. The
 * recording masks the token, so its own value is not one the edge could answer.
 */
export function signedInRedeemRecord(): EdgeContractRecord {
  return deriveEdgeRecord(
    'POST /api/v1/oidc/desktop-sign-in/redeem signed-in',
    'signed-in:session-token',
    recorded => {
      const body = recorded as { me: { id: string; email: string } }
      const { id: userId, email } = body.me
      return {
        ...body,
        token: testSessionToken('browser', { userId, email }),
        // Such a session names no team, whichever kind the recording was made with.
        me: { ...body.me, teamId: null, teamName: null, role: null },
      }
    }
  )
}

/** The session token `signedInRedeemRecord` answers. */
export function redeemedSessionToken(): string {
  return (signedInRedeemRecord().body as { token: string }).token
}

const REST_B = 'https://api-b.example.test'
const REST_C = 'https://api-c.example.test'
const HUB_BASE_URL = 'https://hub.example.test'
// What the edge's `GET /api/v1/desktop/environment` serves (`external-rest-api/src/routes/
// desktop.ts:11-17`): its public URL, which is the profile's canonical endpoint when it is
// configured right, its RPC URL, and `desktopAppName`, whose default is 'Evenfire'.
const DISCOVERED_RPC_BASE_URL = 'https://rpc-discovered.example.test'
const DISCOVERED_APP_NAME = 'Evenfire'
const SETUP_REST_BASE_URL = 'https://api-setup.example.test'

// Node's own URL, as `edgeContractRecords.ts` reads its file: under a renderer test's jsdom
// environment, the global `URL` resolves this relative path to a URL that is not `file:`.
const LEGACY_PROFILES_PATH = fileURLToPath(
  new NodeUrl('./fixtures/legacy-duplicate-profiles/runtime-configs', import.meta.url)
)
const FETCH_HOLD_POINTS: Readonly<Record<string, HoldPoint>> = {
  'GET /api/v1/auth/methods': 'methods',
  'POST /api/v1/oidc/desktop-sign-in/redeem': 'redeem',
}
export const SWITCH_TEAM_ROUTE = 'POST /api/v1/me/switch-team'
const DRAIN_QUIET_TURNS = 3
const DRAIN_TURN_LIMIT = 1000
/** Real time a drain may spend on turns with real I/O in flight (see `drain`). */
const DRAIN_IO_WAIT_LIMIT_MS = 5_000
/**
 * libuv requests, as `process.getActiveResourcesInfo()` names them (`FSReqPromise`,
 * `FSReqCallback`, `CloseReq`, `GetAddrInfoReqWrap`): one-off file or DNS work that ends on its
 * own. Handles (`Timeout`, `PipeWrap`, `TTYWrap`) stay open and are not requests.
 */
const LIBUV_REQUEST = /Req/
const CONSOLE_LEVELS = ['log', 'info', 'warn', 'error', 'debug'] as const
const SAVED_ENVIRONMENT = [
  'CLERUM_DESKTOP_CONFIG_PATH',
  'EXTERNAL_REST_API_BASE_URL',
  'RPC_PROXY_BASE_URL',
  'PROFILE_UI_BASE_URL',
  'EVENFIRE_ONBOARDING_PREVIEW',
  'MEMBER_REGISTRATION_SERVICE_BASE_URL',
] as const

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void }

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => {
    resolve = done
  })
  return { promise, resolve }
}

type PendingHold = {
  reached: boolean
  released: boolean
  answer: Deferred<Response | Error | undefined>
}

type ActiveHarness = {
  userDataDir: string
  savedEnvironment: Partial<Record<(typeof SAVED_ENVIRONMENT)[number], string>>
  restoreConsole: () => void
  /** Puts back the `fetch` the harness found, so a stub the calling test made survives. */
  restoreFetch: () => void
  unrouted: string[]
  /** `realTokenStore`: settles the store's calls, then closes its admission for good. */
  settleTokenStore?: () => Promise<void>
  /** `realTokenStore`: puts back the `process.platform` descriptor the harness found. */
  restorePlatform?: () => void
  /**
   * `realTokenStore`: set when `keytar` is mocked, before anything else can throw, so cleanup
   * unmocks it even when the harness was never finished.
   */
  keytarMocked?: boolean
}

/**
 * The keychain account of `envKey`, as `accountFor` in `tokenStore.ts:90-93` (private) builds
 * it.
 */
function keychainAccount(envKey: string): string {
  return `session-token::${envKey}`
}

const activeHarnesses: ActiveHarness[] = []

/**
 * A recorded body, read through `edgeContractRecords.ts`, which owns every read of PR 1's edge
 * records. The harness reads the two values it needs from it, so it never types a recorded
 * value by hand.
 */
function edgeRecordBody(key: EdgeRecordKey): Record<string, unknown> {
  const { body } = readEdgeRecord(key)
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error(`edge.json has no body for the record "${key}"`)
  }
  return body as Record<string, unknown>
}

function requireString(value: unknown, what: string): string {
  if (typeof value !== 'string' || !value) throw new Error(`edge.json: ${what} is not a string`)
  return value
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText: status === 200 ? 'OK' : 'Server Answer',
    headers: { 'content-type': 'application/json' },
  })
}

function bearerToken(request: HarnessRequest): string {
  return (request.headers.authorization ?? '').replace(/^Bearer /, '')
}

function requestHeaders(init: RequestInit | undefined): Record<string, string> {
  const headers: Record<string, string> = {}
  new Headers(init?.headers).forEach((value, name) => {
    headers[name] = value
  })
  return headers
}

function requestBody(init: RequestInit | undefined): unknown {
  if (typeof init?.body !== 'string') return init?.body ?? undefined
  try {
    return JSON.parse(init.body)
  } catch {
    // A body that is not JSON is recorded as the text it is.
    return init.body
  }
}

function replyText(reply: unknown): string | null {
  if (reply === undefined) return null
  if (typeof reply === 'string') return reply
  try {
    return JSON.stringify(reply) ?? String(reply)
  } catch {
    // A reply JSON cannot serialize is scanned as String() gives it: the scan reads text.
    return String(reply)
  }
}

/** The libuv requests in flight in this process, by resource name (`LIBUV_REQUEST`). */
function requestsInFlight(): string[] {
  return process.getActiveResourcesInfo().filter(name => LIBUV_REQUEST.test(name))
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

export async function createBrowserSignInHarness(
  options: BrowserSignInHarnessOptions = {}
): Promise<BrowserSignInHarness> {
  const scheduler = options.scheduler
  const codeIssued = edgeRecordBody('POST /api/v1/oidc/profile-flow/complete desktop-code-issued')
  const signedIn = edgeRecordBody('POST /api/v1/oidc/desktop-sign-in/redeem signed-in')
  const restA = requireString(codeIssued.environment, 'desktop-code-issued body.environment')
  const redeemUserId = requireString(
    (signedIn.me as { id?: unknown } | undefined)?.id,
    'redeem signed-in body.me.id'
  )

  // P4: the binder tells its call sites apart by user id, so every id it binds differs.
  const binderUserIds = [
    harnessDriverUsers.restore.id,
    redeemUserId,
    harnessDriverUsers.password.id,
  ]
  if (new Set(binderUserIds).size !== binderUserIds.length) {
    throw new Error(`the binder's user ids are not distinct: ${binderUserIds.join(', ')}`)
  }

  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'evenfire-browser-sign-in-'))
  const savedEnvironment: ActiveHarness['savedEnvironment'] = {}
  for (const name of SAVED_ENVIRONMENT) {
    savedEnvironment[name] = process.env[name]
    delete process.env[name]
  }
  process.env.MEMBER_REGISTRATION_SERVICE_BASE_URL = HUB_BASE_URL

  let seq = 0
  const nextSeq = () => ++seq
  const fetches: BrowserSignInHarness['fetches'] = []
  const tokenWrites: SeqRecord<string>[] = []
  const tokenReads: SeqRecord<string>[] = []
  const opens: SeqRecord<string>[] = []
  const bumpLog: SeqRecord<number>[] = []
  const pushes: SeqRecord<BrowserSignInSnapshot>[] = []
  const clock = new FakeBrowserSignInClock()
  const secretsSeen: string[] = []
  const unrouted: string[] = []
  const holds = new Map<HoldPoint, PendingHold[]>()
  /** `realTokenStore.holdKeychainRead`'s holds, by keychain account. */
  const keychainReadHolds = new Map<string, PendingHold[]>()
  /** Every hold this harness made, so cleanup can release those left (`realTokenStore`). */
  const madeHolds: PendingHold[] = []
  const savedTokens = new Map<string, string>()
  /** `realTokenStore`'s mocked keychain: account → password. */
  const keychain = new Map<string, string>()
  const keychainCalls: SeqRecord<KeychainCall>[] = []
  const sessionsByToken = new Map<string, SessionMe>()
  const issued = { password: 0, switch: 0 }
  const issuedRoutes = new Map<string, string>()
  const keptSessionToken = testSessionToken('kept', { userId: harnessDriverUsers.restore.id })

  const consoleSpies = CONSOLE_LEVELS.map(level => {
    const original = console[level].bind(console)
    return vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      secretsSeen.push(format(...args))
      original(...args)
    })
  })
  const foundFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch')
  const active: ActiveHarness = {
    userDataDir,
    savedEnvironment,
    restoreConsole: () => consoleSpies.forEach(spy => spy.mockRestore()),
    restoreFetch: () => {
      if (foundFetch) Object.defineProperty(globalThis, 'fetch', foundFetch)
      else Reflect.deleteProperty(globalThis, 'fetch')
    },
    unrouted,
  }
  activeHarnesses.push(active)
  if (options.realTokenStore) {
    // Before any import: the store's admission is gated on macOS only (`tokenStore.ts:39`).
    const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
    if (!hostPlatform) throw new Error('Node process.platform descriptor is unavailable')
    Object.defineProperty(process, 'platform', { ...hostPlatform, value: 'darwin' })
    active.restorePlatform = () => Object.defineProperty(process, 'platform', hostPlatform)
  }

  /**
   * Resolves through the scheduler when there is one. A pending answer is scheduled once it
   * exists. `produce` runs at once, so the call's effect (a token saved, a route answered) has
   * already happened when the scheduler runs: it delays only the delivery of the answer. A hold
   * (`passThrough`) delays the effect itself.
   */
  const deliver = <T>(label: string, produce: () => T | Promise<T>): Promise<T> => {
    const value = Promise.resolve().then(produce)
    if (!scheduler) return value
    const settled = value.then(
      result => ({ ok: true as const, result }),
      (error: unknown) => ({ ok: false as const, error })
    )
    return settled
      .then(outcome => scheduler.schedule(Promise.resolve(outcome), label))
      .then(outcome => {
        if (outcome.ok) return outcome.result
        throw outcome.error
      })
  }

  const passThroughHold = async <T>(
    pending: PendingHold | undefined,
    label: string,
    perform: (held: Response | undefined) => T | Promise<T>
  ): Promise<T> => {
    if (!pending) return deliver(label, () => perform(undefined))
    pending.reached = true
    const answer = await pending.answer.promise
    if (answer instanceof Error) throw answer
    return perform(answer)
  }

  const passThrough = <T>(
    point: HoldPoint | null,
    label: string,
    perform: (held: Response | undefined) => T | Promise<T>
  ): Promise<T> => passThroughHold(point ? holds.get(point)?.shift() : undefined, label, perform)

  const makeHold = (queue: PendingHold[], name: string): HarnessHold => {
    const pending: PendingHold = { reached: false, released: false, answer: deferred() }
    queue.push(pending)
    madeHolds.push(pending)
    return {
      release(answer) {
        if (pending.released) throw new Error(`the ${name} hold was already released`)
        pending.released = true
        pending.answer.resolve(answer)
      },
      get reached() {
        return pending.reached
      },
    }
  }

  const refuseResponse = (point: string) => (held: Response | undefined) => {
    if (held) throw new Error(`a Response answers only a fetch hold, not ${point}`)
  }

  const issueToken = (kind: keyof typeof issued, userId: string) => {
    issued[kind] += 1
    return testSessionToken(`${kind}-${issued[kind]}`, { userId })
  }

  const routes: HarnessRoutes = {
    // The edge's recorded answer with both methods. A test that needs another answer replaces
    // this route.
    'GET /api/v1/auth/methods': () =>
      edgeResponse(readEdgeRecord('GET /api/v1/auth/methods password-and-oidc')),
    // A test that needs another answer replaces this route.
    'POST /api/v1/oidc/desktop-sign-in/redeem': () => edgeResponse(signedInRedeemRecord()),
    'POST /api/v1/auth/password-login': () =>
      json(200, {
        token: issueToken('password', harnessDriverUsers.password.id),
        me: harnessDriverUsers.password,
      }),
    'GET /api/v1/me': request => {
      const me = sessionsByToken.get(bearerToken(request))
      return me ? json(200, me) : json(401, { error: 'Unauthorized' })
    },
    [SWITCH_TEAM_ROUTE]: request => {
      const me = sessionsByToken.get(bearerToken(request))
      if (!me) return json(401, { error: 'Unauthorized' })
      const teamId = String((request.body as { teamId?: unknown } | undefined)?.teamId ?? '')
      const token = issueToken('switch', me.id)
      sessionsByToken.set(token, { ...me, teamId, teamName: teamId })
      return json(200, testTeamSwitchResult(teamId, token))
    },
    'GET /api/v1/desktop/environment': request =>
      json(200, {
        appName: DISCOVERED_APP_NAME,
        externalRestApiBaseUrl: new URL(request.url).origin,
        rpcProxyBaseUrl: DISCOVERED_RPC_BASE_URL,
      }),
    'POST /api/v1/auth/logout': () => json(200, { ok: true, sessionPresented: true }),
    'GET /health': () => json(200, { status: 'ok' }),
    // The hub's answer, as `appService.setupRestoreRace.test.ts` builds it.
    'POST /api/v1/invitations-flow/desktop-setup/complete': request =>
      json(200, {
        valid: true,
        email: String((request.body as { email?: unknown } | undefined)?.email ?? ''),
        externalRestApiBaseUrl: SETUP_REST_BASE_URL,
        rpcProxyBaseUrl: '',
        appName: 'Environment Setup',
      }),
  }

  /** Learns the sessions an answer issues, so `/me` and the token store can follow them. */
  const observeAnswer = async (key: string, answer: Response): Promise<Response> => {
    if (!answer.ok) return answer
    let body: unknown
    try {
      body = JSON.parse(await answer.clone().text())
    } catch {
      // Only JSON answers issue sessions; any other answer is returned untouched.
      return answer
    }
    const record = body as { token?: unknown; me?: { id?: unknown } } | null
    if (typeof record?.token !== 'string') return answer
    issuedRoutes.set(record.token, key)
    if (record.me && typeof record.me.id === 'string') {
      sessionsByToken.set(record.token, record.me as SessionMe)
    }
    return answer
  }

  const harnessFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = requestUrl(input)
    const method = (init?.method ?? 'GET').toUpperCase()
    const headers = requestHeaders(init)
    const body = requestBody(init)
    const request: HarnessRequest = { url, method, path: new URL(url).pathname, body, headers }
    fetches.push({
      seq: nextSeq(),
      value: { url, method, body, headers, redirect: init?.redirect },
    })
    const key = `${method} ${request.path}`
    return passThrough(FETCH_HOLD_POINTS[key] ?? null, `fetch ${key}`, async held => {
      if (held) return observeAnswer(key, held)
      const route = routes[key]
      if (!route) {
        unrouted.push(key)
        throw new Error(`browserSignInHarness: no route for ${key}`)
      }
      return observeAnswer(key, await route(request))
    })
  }
  // Not `vi.stubGlobal`: cleanup puts back only this stub (`restoreFetch`), where
  // `vi.unstubAllGlobals()` would also undo the calling test's own stubs.
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    enumerable: true,
    writable: true,
    value: harnessFetch,
  })

  vi.resetModules()
  vi.doMock('electron', () => ({
    app: {
      getPath: (name: string) => (name === 'appData' ? path.dirname(userDataDir) : userDataDir),
      isPackaged: false,
      isReady: () => true,
      setName: () => undefined,
      setPath: () => undefined,
    },
    shell: {
      openExternal: (url: string) => {
        opens.push({ seq: nextSeq(), value: url })
        return passThrough('open', 'shell.openExternal', refuseResponse('open'))
      },
    },
    // The real token store reads it once `keytar` has no token (`tokenStore.ts:289`).
    ...(options.realTokenStore ? { safeStorage: { isEncryptionAvailable: () => false } } : {}),
  }))
  /** The active environment's keychain account, once `config.ts` is loaded (`realTokenStore`). */
  let activeKeychainAccount: () => string | null = () => null
  if (options.realTokenStore) {
    const recordKeychainCall = (method: KeychainCall['method'], account: string) => {
      keychainCalls.push({ seq: nextSeq(), value: { method, account } })
    }
    active.keytarMocked = true
    vi.doMock('keytar', () => ({
      getPassword: (_service: string, account: string) => {
        recordKeychainCall('getPassword', account)
        const pending =
          keychainReadHolds.get(account)?.shift() ??
          (account === activeKeychainAccount() ? holds.get('restoreTokenRead')?.shift() : undefined)
        return passThroughHold(pending, 'keytar.getPassword', held => {
          refuseResponse('restoreTokenRead')(held)
          return keychain.get(account) ?? null
        })
      },
      setPassword: (_service: string, account: string, password: string) => {
        recordKeychainCall('setPassword', account)
        // A team switch writes its token through the same store call (`commitSessionToken`).
        const pending =
          issuedRoutes.get(password) === SWITCH_TEAM_ROUTE
            ? undefined
            : holds.get('installTokenWrite')?.shift()
        return passThroughHold(pending, 'keytar.setPassword', held => {
          refuseResponse('installTokenWrite')(held)
          keychain.set(account, password)
        })
      },
      deletePassword: (_service: string, account: string) => {
        recordKeychainCall('deletePassword', account)
        return deliver('keytar.deletePassword', () => keychain.delete(account))
      },
    }))
  }
  vi.doMock('../src/chatStoreBinding.js', () => ({
    bindChatStoreForUser: (userId: string) => {
      const point: HoldPoint | null =
        userId === harnessDriverUsers.restore.id
          ? 'restoreChatBind'
          : userId === redeemUserId
            ? 'installChatBind'
            : null
      return passThrough(point, 'bindChatStoreForUser', refuseResponse('bindChatStoreForUser'))
    },
    unbindChatStore: () => undefined,
    __setChatStoreBaseDirForTests: () => undefined,
  }))

  if (options.legacyDuplicateProfiles) {
    await fs.cp(LEGACY_PROFILES_PATH, path.join(userDataDir, 'runtime-configs'), {
      recursive: true,
    })
  }

  // `appService.ts` imports `tokenStore.ts` too, so both share this instance's admission (V33).
  const [{ AppService: AppServiceClass }, runtimeConfig, tokenStoreModule] = await Promise.all([
    import('../src/appService.js'),
    import('../src/config.js'),
    import('../src/tokenStore.js'),
  ])
  activeKeychainAccount = () => keychainAccount(runtimeConfig.getActiveEnvKey())
  const optionIdFor = (restBaseUrl: string) => {
    const option = runtimeConfig
      .getDesktopRuntimeConfigState()
      .options.find(candidate => candidate.externalRestApiBaseUrl === restBaseUrl)
    if (!option) throw new Error(`the harness profile for ${restBaseUrl} was not created`)
    return option.id
  }
  const profiles: Array<[name: 'A' | 'B' | 'C', rest: string, rpc: string]> = [
    ['A', restA, 'https://rpc-a.example.test'],
    ['B', REST_B, 'https://rpc-b.example.test'],
    ['C', REST_C, ''],
  ]
  const envs = {} as Record<'A' | 'B' | 'C', HarnessEnvironment>
  for (const [name, restBaseUrl, rpcProxyBaseUrl] of profiles) {
    await runtimeConfig.saveDesktopRuntimeConfig({
      externalRestApiBaseUrl: restBaseUrl,
      rpcProxyBaseUrl,
      appName: `Environment ${name}`,
    })
    envs[name] = Object.freeze({ optionId: optionIdFor(restBaseUrl), restBaseUrl })
  }
  let activeOptionId = envs.A.optionId
  if (options.legacyDuplicateProfiles) {
    const index = JSON.parse(
      await fs.readFile(path.join(LEGACY_PROFILES_PATH, 'index.json'), 'utf8')
    ) as { activeProfileId?: unknown }
    activeOptionId = requireString(index.activeProfileId, 'legacy index activeProfileId')
  }
  await runtimeConfig.selectDesktopRuntimeConfigOption(activeOptionId)
  if (options.keptToken) {
    const activeEnvKey = runtimeConfig.getActiveEnvKey()
    if (options.realTokenStore) keychain.set(keychainAccount(activeEnvKey), keptSessionToken)
    else savedTokens.set(activeEnvKey, keptSessionToken)
    sessionsByToken.set(keptSessionToken, harnessDriverUsers.restore)
  }

  const fakeTokenStore = {
    getSessionToken: (envKey: string, readOptions: { legacyEnvKeys?: readonly string[] } = {}) => {
      tokenReads.push({ seq: nextSeq(), value: envKey })
      return passThrough('restoreTokenRead', 'tokenStore.getSessionToken', held => {
        refuseResponse('restoreTokenRead')(held)
        for (const key of [envKey, ...(readOptions.legacyEnvKeys ?? [])]) {
          const token = savedTokens.get(key)
          if (token) return token
        }
        return null
      })
    },
    setSessionToken: (token: string, envKey: string) => {
      tokenWrites.push({ seq: nextSeq(), value: token })
      secretsSeen.push(token)
      // A team switch writes its token through the same method (`commitSessionToken`).
      const point: HoldPoint | null =
        issuedRoutes.get(token) === SWITCH_TEAM_ROUTE ? null : 'installTokenWrite'
      return passThrough(point, 'tokenStore.setSessionToken', held => {
        refuseResponse('installTokenWrite')(held)
        savedTokens.set(envKey, token)
      })
    },
    clearSessionToken: (envKey: string, clearOptions: { legacyEnvKeys?: readonly string[] } = {}) =>
      deliver('tokenStore.clearSessionToken', () => {
        for (const key of [envKey, ...(clearOptions.legacyEnvKeys ?? [])]) savedTokens.delete(key)
        return { tokenLeft: false }
      }),
  }

  let tokenStore = fakeTokenStore as unknown as TokenStore
  let realTokenStore: RealTokenStoreHandle | undefined
  let unsettledStoreCalls = 0
  if (options.realTokenStore) {
    const store = new tokenStoreModule.TokenStore()
    const track = <T>(call: Promise<T>): Promise<T> => {
      unsettledStoreCalls += 1
      const settled = () => {
        unsettledStoreCalls -= 1
      }
      // Only counts the settlement: `call` itself goes back to the caller, rejection included.
      call.then(settled, settled)
      return call
    }
    // The real methods run; each call is recorded when it is made, before admission.
    const read = store.getSessionToken.bind(store)
    const write = store.setSessionToken.bind(store)
    const clear = store.clearSessionToken.bind(store)
    store.getSessionToken = (...args: Parameters<TokenStore['getSessionToken']>) => {
      tokenReads.push({ seq: nextSeq(), value: args[0] })
      return track(read(...args))
    }
    store.setSessionToken = (...args: Parameters<TokenStore['setSessionToken']>) => {
      tokenWrites.push({ seq: nextSeq(), value: args[0] })
      secretsSeen.push(args[0])
      return track(write(...args))
    }
    store.clearSessionToken = (...args: Parameters<TokenStore['clearSessionToken']>) =>
      track(clear(...args))
    tokenStore = store
    realTokenStore = Object.freeze({
      store,
      activeEnvKey: runtimeConfig.getActiveEnvKey(),
      keychainCalls,
      keychain,
      holdKeychainRead(envKey: string) {
        const account = keychainAccount(envKey)
        const queue = keychainReadHolds.get(account) ?? []
        keychainReadHolds.set(account, queue)
        return makeHold(queue, `keychain read of ${envKey}`)
      },
      unsettledCalls: () => unsettledStoreCalls,
      closeTokenStoreAdmission: tokenStoreModule.closeTokenStoreAdmission,
      waitForTokenStoreOperations: tokenStoreModule.waitForTokenStoreOperations,
      openTokenStoreAdmission: tokenStoreModule.openTokenStoreAdmission,
    })
  }

  const rawService = new AppServiceClass({
    tokenStore,
    browserSignInLinksAvailable: options.linksAvailable ?? false,
    browserSignInClock: clock,
    onBrowserSignInChanged: options.withoutPushTarget
      ? undefined
      : snapshot => {
          pushes.push({ seq: nextSeq(), value: snapshot })
          secretsSeen.push(JSON.stringify(snapshot))
          options.onBrowserSignInChanged?.(snapshot)
        },
    onSessionGenerationAdvanced: value => {
      bumpLog.push({ seq: nextSeq(), value })
      options.onSessionGenerationAdvanced?.(value)
    },
  })
  const recordReply = (reply: unknown) => {
    const text = replyText(reply)
    if (text !== null) secretsSeen.push(text)
  }
  // Every reply of a public method is visible to the harness, as an IPC reply would be.
  const service = new Proxy(rawService, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target)
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => {
        const result: unknown = value.apply(target, args)
        if (!(result instanceof Promise)) {
          recordReply(result)
          return result
        }
        return result.then(
          reply => {
            recordReply(reply)
            return reply
          },
          (error: unknown) => {
            recordReply(error instanceof Error ? error.message : error)
            throw error
          }
        )
      }
    },
  })

  const harness: BrowserSignInHarness = {
    service,
    envs: Object.freeze(envs),
    fetches,
    tokenWrites,
    tokenReads,
    issuedBy: token => issuedRoutes.get(token),
    opens,
    bumpLog,
    clock,
    pushes,
    secretsSeen,
    unrouted,
    routes,
    hold(point) {
      const queue = holds.get(point) ?? []
      holds.set(point, queue)
      return makeHold(queue, point)
    },
    async drain(drainOptions = {}) {
      const owner = drainOptions.owner !== false
      // The owner queue is awaited inside the loop, not after it: an owner op may wait on an
      // answer that only the scheduler delivers. Each turn that found it settled asks again, so
      // a quiet turn means an op queued since was settled too.
      let ownerSettled = !owner
      let ownerAsked = false
      let quietTurns = 0
      // Real file I/O, such as the GFS upload state an install op reads inside the owner, ends
      // in real time on a libuv pool thread, however many turns pass meanwhile: a turn can take
      // 1.5 µs on Linux, so 1000 of them can be over before one slow read. A turn with a
      // request in flight is therefore neither quiet nor counted; those turns have a time limit
      // of their own instead.
      let countedTurns = 0
      let ioWaitMs = 0
      while (quietTurns < DRAIN_QUIET_TURNS) {
        if (countedTurns >= DRAIN_TURN_LIMIT) {
          throw new Error(
            ownerSettled
              ? `drain: the scheduler was still busy after ${DRAIN_TURN_LIMIT} turns`
              : `drain: the auth owner queue had not settled after ${DRAIN_TURN_LIMIT} turns` +
                  ' (a hold under an owner op needs drain({ owner: false }))'
          )
        }
        if (owner && !ownerAsked) {
          ownerAsked = true
          ownerSettled = false
          void rawService.whenAuthCommitsSettled().then(() => {
            ownerSettled = true
            ownerAsked = false
          })
        }
        const turnStartedAt = performance.now()
        if (scheduler && scheduler.count() > 0) await scheduler.waitIdle()
        await new Promise<void>(resolve => setImmediate(resolve))
        const schedulerBusy = scheduler !== undefined && scheduler.count() > 0
        const requests = requestsInFlight()
        if (requests.length === 0) {
          countedTurns += 1
        } else {
          ioWaitMs += performance.now() - turnStartedAt
          if (ioWaitMs > DRAIN_IO_WAIT_LIMIT_MS) {
            throw new Error(
              `drain: real I/O was still in flight after ${DRAIN_IO_WAIT_LIMIT_MS} ms` +
                ` (${[...new Set(requests)].join(', ')})`
            )
          }
        }
        quietTurns = schedulerBusy || !ownerSettled || requests.length > 0 ? 0 : quietTurns + 1
      }
    },
    storedSessionTokens: () => new Map(savedTokens),
    realTokenStore,
  }

  if (options.realTokenStore) {
    active.settleTokenStore = async () => {
      try {
        // Every call left queued or held runs to its end against the mocked keychain.
        for (const pending of madeHolds) {
          if (pending.released) continue
          pending.released = true
          pending.answer.resolve(undefined)
        }
        tokenStoreModule.openTokenStoreAdmission()
        await harness.drain()
        // A call that found no token goes on to the store's file fallbacks. The drain waits for
        // their file I/O while it is in flight; this waits until no store call is left at all.
        for (let turn = 0; unsettledStoreCalls > 0; turn += 1) {
          if (turn >= DRAIN_TURN_LIMIT) {
            throw new Error(
              `browserSignInHarness: ${unsettledStoreCalls} token-store calls unsettled`
            )
          }
          await new Promise<void>(resolve => setTimeout(resolve, 1))
        }
        await harness.drain()
      } finally {
        // Closed for good, while the platform is still `darwin`. On a darwin host a later call
        // from this module instance queues and never loads `keytar`, which cleanup unmocks next.
        tokenStoreModule.closeTokenStoreAdmission()
      }
    }
  }

  return harness
}

/**
 * Undoes every live harness, newest first: each one saved the environment and `fetch` as the
 * harness before it had left them, so only that order ends on what the test had. It undoes only
 * what a harness set; the calling test's own stubs stay. A `realTokenStore` harness first
 * settles its store (`settleTokenStore`), then gets its host platform back, whether or not the
 * settle failed; a settle failure is thrown once everything is undone.
 */
export async function cleanupBrowserSignInHarness(): Promise<void> {
  const unrouted: string[] = []
  const settleFailures: unknown[] = []
  let keytarMocked = false
  for (const active of activeHarnesses.splice(0).reverse()) {
    if (active.keytarMocked) keytarMocked = true
    if (active.settleTokenStore) {
      await active.settleTokenStore().catch((error: unknown) => {
        // Rethrown below, once the rest of the cleanup has run.
        settleFailures.push(error)
      })
    }
    // Nothing after the settle needs `darwin`.
    active.restorePlatform?.()
    active.restoreConsole()
    active.restoreFetch()
    for (const [name, value] of Object.entries(active.savedEnvironment)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await fs.rm(active.userDataDir, { recursive: true, force: true })
    unrouted.push(...active.unrouted)
  }
  vi.doUnmock('electron')
  vi.doUnmock('../src/chatStoreBinding.js')
  if (keytarMocked) vi.doUnmock('keytar')
  vi.resetModules()
  if (settleFailures.length) {
    throw new Error('browserSignInHarness: the real token store did not settle', {
      cause: settleFailures.length === 1 ? settleFailures[0] : settleFailures,
    })
  }
  if (unrouted.length) {
    throw new Error(`browserSignInHarness: requests without a route: ${unrouted.join(', ')}`)
  }
}
