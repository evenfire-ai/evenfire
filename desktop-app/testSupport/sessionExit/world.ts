/**
 * The real main process (main.ts, IPC, AppService, session core, router, queues, exits) over fakes of
 * its edges: Electron, the servers, the saved token and the chat directory. A scheduler orders every
 * step of a load, both legs of each IPC, every server answer, every use of the saved token and every
 * wait of an export.
 *
 * What is expected comes from what was done to the app and from whether main holds a session
 * (`observe`), never from the hook, the queue or the list that a change under test touches.
 */
import { vi } from 'vitest'
import { AsyncLocalStorage } from 'node:async_hooks'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  buildDesktopEnvironmentDeepLink,
  buildDesktopLoginCodeLink,
} from '@clerum/desktop-app-links'
import { newerBrowserSignInSnapshot } from '../../src/browserSignInModel.js'
import { sessionExitStatuses } from '../../ui/src/lib/sessionExitStatuses.js'
import { FakeSessionServer, claimsOf } from '../session/fakeSessionServer.js'
import { sessionUuid } from '../sessionTokens.js'
import { LinkBarrier, fakeReact, rendererWindow } from './linkBarrier.js'
import './localOnly.js'

type Listener = (...args: any[]) => unknown
type Ended = {
  env: string
  place: string
  /** Main finished the exit. */
  finished: boolean
}
export type Scheduler = {
  schedule<T>(task: Promise<T>, label?: string): Promise<T>
  count(): number
  waitOne(): Promise<void>
}
/** Steps run in the order they were asked for until a run brings its own scheduler. */
export const inOrder: Scheduler = {
  schedule: task => task,
  count: () => 0,
  waitOne: async () => undefined,
}
export const world = {
  s: inOrder,
  look: () => undefined as void,
  windows: [] as FakeWindow[],
  docs: [] as Doc[],
  notifications: [] as FakeNotification[],
  clicked: null as FakeNotification | null,
  service: null as any,
  /** What broke, as it breaks. */
  broken: [] as string[],
  exits: [] as string[],
  reloads: 0,
  /** Reloads that exits justify: those before the pending one arrives share it. */
  justified: 0,
  owed: false,
  /** A session ended, and its document is still there. */
  toGo: false,
  crashes: 0,
  /** Good logins whose document was gone when main finished them. */
  orphanLogins: 0,
  loadsFail: 0,
  failedLoads: 0,
  removalFails: false,
  /** The one server of both environments: it issues, renews, checks and ends the sessions. */
  server: new FakeSessionServer(() => Date.now()),
  /** How long the machine has slept in this run. */
  slept: 0,
  renewals: 0,
  noVerdict: false,
  /** The server does not say who a saved token is of. */
  meDown: false,
  /** The saved token of each environment. */
  saved: new Map<string, string>(),
  /** The sessions that ended, by name, with their environment. */
  ended: new Map<string, Ended>(),
  /** The session that main held when it was last looked at. */
  current: null as { session: string; env: string; place: string } | null,
  lastEmail: null as string | null,
  /** The server of the environment that the last exit left. */
  leftPlace: null as string | null,
  /**
   * Where a token was still saved after an exit, since somebody was last inside. An exit that finds it
   * gone takes it off; if something else removed it, it stays.
   */
  tokensLeft: [] as Array<{ env: string; place: string }>,
  closedByUser: false,
  logins: 0,
  /** What the user or a server asked for, as main took it. */
  asked: { logout: 0, password_updated: 0, handoff: 0, environment: 0, expired: 0 },
  /** App and EvenDrive links that nobody's end has taken away. */
  links: [] as string[],
  /** The links that waited when each setup link came: the rest are for the environment that it sets up. */
  beforeSetup: new Map<string, string[]>(),
  /** The setup that has just written its environment. */
  setUp: null as string | null,
  /** Every app that a link has named. */
  everyApp: [] as Array<{ appRef: string }>,
  /** Links that ended with a session, and the last document that could still show them. */
  goneLinks: new Map<string, number>(),
  completions: [] as Array<{ name: string; gone: boolean; received: number }>,
  setups: new Map<string, number>(),
  /** Links to another environment, accepted or not, with how often a document got each. */
  handoffs: new Map<string, number>(),
  /** The ones that came after the user had accepted another: that one goes first. */
  behindAccepted: new Map<string, string[]>(),
  accepted: [] as string[],
  /** Pages of a browser sign-in that the system browser opened, by their state. */
  browserPages: [] as Array<{ state: string; environment: string }>,
  savedArchives: [] as Array<{ path: string; wanted: boolean }>,
  exports: 0,
  restores: 0,
  /** The last transfer of an export: whether main still wants it. */
  transfer: null as AbortSignal | null,
  storeOperations: 0,
  storeClosed: false,
  storeWaiters: [] as Array<() => void>,
  quits: 0,
  quitting: false,
  /** The process is gone. What still runs in this one belongs to nobody. */
  dead: false,
  /** Main is ending a session, or a change of environment may: from the first thing it does to the last. */
  leaving: false,
  /** Logouts that main was asked for and has not finished. */
  logouts: 0,
  installing: 0,
  uploadsFail: false,
  /** The environment that the user chooses cannot be saved, once it is active. */
  choiceUnsaved: false,
  serverSlow: false,
  /** The server of the environment that is active, as the links see it. */
  place: null as string | null,
  /**
   * Requests whose window was gone when main ended the change of environment: its turn, or for a setup, the write.
   * An exit in the same change is no such case: the window that asked goes after it.
   */
  orphanChanges: new Set<object>(),
  /** The same, when the environment stayed as it was. */
  vainChanges: new Set<object>(),
  /** Changes that did not happen, with somebody inside: main counts another generation and tells nobody. */
  calledOff: 0,
  /** The same, by a password login that crossed one through the browser and was refused. */
  crossedInVain: 0,
  /** A window fell in its first load, and Electron gives that load up with it. */
  fellLoading: 0,
  /** Restores that have read a token and not finished. */
  restoring: 0,
  /** Password logins that main is running, with the window that asked. */
  loggingIn: new Set<Doc>(),
  /** Sessions that a password login of their own window took the place of, with no exit between them. */
  replaced: new Set<string>(),
  loginOver: null as { why: 'browser' | 'fallen' | 'freed'; by: object } | null,
  /** Ended sessions whose token the store said it could not remove. */
  kept: new Set<string>(),
  /** Environments that someone left, or a logout with nobody inside, and where nobody has signed in since. */
  leftIn: new Set<string>(),
  /** Environments whose saved token main read and whose server did not say who it is of. */
  unanswered: new Set<string>(),
  /** Environments whose saved token main read. */
  readIn: new Set<string>(),
  /** Event streams that a server holds open, with the document that asked for each. */
  streams: [] as Array<{ asker: Doc | undefined; signal: AbortSignal }>,
  excused: {
    'login over a live session': 0,
    'login over the one of a window that fell': 0,
    'login again in a form that a setup freed': 0,
    'saved session skipped during a login': 0,
    'saved session within five seconds': 0,
    'barrier up until somebody signs in': 0,
    'saved session after a crossed restore': 0,
    'barrier up after a change that did not happen': 0,
    'barrier up after a login crossed in vain': 0,
    'reload after a change that did not happen': 0,
    'window lost in its first load': 0,
    'warning of a token that a change of environment removed': 0,
  },
  serial: 0,
}
export const ipcHandlers = new Map<string, Listener>()
export const appListeners = new Map<string, Listener>()
const powerListeners = new Map<string, Listener[]>()
const asker = new AsyncLocalStorage<Doc>()
const restoreRun = new AsyncLocalStorage<{ read: boolean }>()
const clicked = new AsyncLocalStorage<{ token: string | null; what: string; setup?: string }>()
/** Before a step goes on, everything the previous one set off has settled: that is when to look. */
const step = <T>(label: string, value: T | Promise<T>): Promise<T> =>
  world.s.schedule(Promise.resolve(value), label).then(result => {
    world.look()
    return result
  })
export const currentToken = (): string | null => world.service?.sessionToken ?? null
export const broke = (what: string) => {
  if (!world.dead) world.broken.push(what)
}
let config: any
let zipStream: any
let plugins: any
let root = ''
export const temporaryFiles = () =>
  fs.readdirSync(path.join(root, 'tmp')).filter(name => name.endsWith('.part'))
export const openExports = () => zipStream.activeZipJobCount() as number

function dropLinks(gone = world.links) {
  for (const link of gone) world.goneLinks.set(link, world.serial)
  world.links = world.links.filter(link => !gone.includes(link))
}
/** Whether main holds a session, looked at after every step and before every link. */
export function observe() {
  if (world.dead || !world.service) return
  const session = currentSession()
  const before = world.current
  const place = config.config.externalRestApiBaseUrl
  if (!before && session === null && world.place !== null && place !== world.place) {
    // Nobody is inside and the environment changed: what waited for it stays behind.
    dropLinks(world.setUp === null ? world.links : world.beforeSetup.get(world.setUp))
    for (const completion of world.completions) completion.gone = true
  }
  world.setUp = null
  world.place = place
  // A renewal gives the same session another token.
  if ((before?.session ?? null) === session) return
  if (before) {
    world.ended.set(before.session, { env: before.env, place: before.place, finished: false })
    world.lastEmail = meOf(before.session).email
    dropLinks()
    for (const completion of world.completions) completion.gone = true
  }
  if (before && session !== null) {
    if (!world.loginOver) broke('a session took the place of another')
    world.replaced.add(before.session)
    const why = world.loginOver?.why
    if (why === 'fallen') world.excused['login over the one of a window that fell'] += 1
    else if (why === 'freed') world.excused['login again in a form that a setup freed'] += 1
    else world.excused['login over a live session'] += 1
  }
  world.current = session === null ? null : { session, env: config.getActiveEnvKey(), place }
  if (world.current) world.leftIn.delete(place)
  if (session !== null && world.ended.has(session)) broke(`${session} came back after it ended`)
}
class Emitter {
  private listeners = new Map<string, Listener[]>()
  on(event: string, listener: Listener) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener])
    return this
  }
  once(event: string, listener: Listener) {
    const wrapped = (...args: any[]) => {
      this.off(event, wrapped)
      return listener(...args)
    }
    return this.on(event, wrapped)
  }
  off(event: string, listener: Listener) {
    this.listeners.set(
      event,
      (this.listeners.get(event) ?? []).filter(l => l !== listener)
    )
    return this
  }
  removeListener = this.off
  emit(event: string, ...args: any[]) {
    for (const listener of this.listeners.get(event) ?? []) listener(...args)
  }
}

/** Who is saved in the second environment from an earlier start: only a restore brings them in. */
export const savedBefore = 'dan'
/** Who signs in through the browser. */
const fromBrowser = 'eva'

const linkHooks = {} as Record<'subscribe' | 'replay', (options: any) => void>

/** A document of the window. It does what the renderer does, and no more. */
export class Doc {
  readonly token = `frame-${++world.serial}`
  alive = true
  listening = false
  screen: 'boot' | 'login' | 'shell' = 'boot'
  /** Every session whose data it got. */
  saw = new Set<string>()
  notice: any = undefined
  /** The names of the environments where a token was left, when it asked why the last session ended. */
  tokensLeft = { then: [] as string[], still: [] as string[] }
  error: string | null = null
  busy = false
  /** What main says: the window waits for an exit, and covers everything else. */
  signingOut = false
  toldOfExits = false
  unsavedText = false
  /** A reload wanted to take it, and its unsaved text did not let it: it goes on with what it knew. */
  kept = false
  said: string[] = []
  view: any = { attemptId: null, phase: 'idle' }
  private handledAttempt = 0
  private loadedAt = 0
  exporting = 0
  streaming = 0
  readonly born = world.serial
  /** The environment that was active when it asked for the session. */
  bootedIn: string | null = null
  /** A login was under way when it asked, and main restores nobody then, as before this change. */
  askedDuringLogin = false
  /** The server of the environment that it shows, and when main said so. */
  shows: string | null = null
  private showsAt = 0
  signingIn = false
  freed = false
  readyAnswered = false
  bootedSignedIn = false
  /** What useAppController publishes of the session, and the environment that it shows. */
  private session: { me: any; generation: number | null } = { me: null, generation: null }
  private runtimeConfigState: any = null
  /** Its queues of links, and the barrier that main raises over them. */
  readonly links: LinkBarrier
  constructor(readonly window: FakeWindow) {
    world.docs.push(this)
    this.links = new LinkBarrier(
      {
        ask: (channel, payload) => this.invoke(channel, payload),
        apps: async () => ({ apps: await step('the apps of whoever is inside', world.everyApp) }),
        vm: () => ({
          isAuthenticated: this.session.me !== null,
          me: this.session.me,
          sessionGeneration: this.session.generation,
          currentTeamId: '',
          authenticatedPrincipalIdentity: this.session.me
            ? `${this.session.me.id}:${this.session.me.email}`
            : null,
          runtimeConfigState: this.runtimeConfigState,
        }),
        took: link => {
          const gone = world.goneLinks.get(link)
          if (gone !== undefined && gone < this.born)
            broke(`${link} of a session that ended was offered`)
        },
      },
      linkHooks
    )
  }
  get offered() {
    return this.links.offered
  }
  async invoke(channel: string, payload?: any): Promise<any> {
    const store = {
      token: [...this.saw].at(-1) ?? null,
      what: channel,
      setup: payload?.authorizationToken,
    }
    await step(`${this.token} asks ${channel}`, null)
    if (this.alive && !world.dead) {
      if (channel === 'auth:logout')
        world.asked[payload?.nextEnvironment ? 'handoff' : 'logout'] += 1
      if (channel === 'auth:logout' && payload?.nextEnvironment) {
        const { externalRestApiBaseUrl } = payload.nextEnvironment
        world.handoffs.set(externalRestApiBaseUrl, 0)
        world.accepted.push(externalRestApiBaseUrl)
      }
      if (channel === 'auth:getLastSessionExit') {
        const names = (left: typeof world.tokensLeft) => left.map(({ place }) => nameOf(place))
        this.tokensLeft = {
          then: names(world.tokensLeft),
          still: names(world.tokensLeft.filter(({ env }) => world.saved.has(env))),
        }
      }
      // The form still answers while a browser sign-in finishes, until the session that it brought is loaded.
      if (channel === 'auth:passwordLogin') {
        const { phase } = world.service.getBrowserSignInState()
        // Also the login of a window that fell, while main still runs it.
        const ofFallen = [...world.loggingIn].some(d => !d.alive) || world.orphanLogins > 0
        if (ofFallen) world.loginOver = { why: 'fallen', by: store }
        else if (phase === 'redeeming' || currentSession()?.startsWith(fromBrowser))
          world.loginOver = { why: 'browser', by: store }
        else if (this.freed) world.loginOver = { why: 'freed', by: store }
        world.loggingIn.add(this)
      }
      if (channel === 'auth:getSessionState') {
        this.bootedIn ??= activeEnvironment()
        this.askedDuringLogin ||= world.service.interactiveLoginAttempts > 0
      }
      if (channel === 'auth:selectRuntimeConfig') world.asked.environment += 1
    }
    const answer: any = await asker
      .run(this, () =>
        clicked.run(store, async () =>
          ipcHandlers.get(channel)!(
            {
              sender: this.window.webContents,
              // Electron gives no frame to a message whose document is gone, and main refuses it.
              senderFrame: this.alive
                ? { url: 'file:///app/index.html', frameToken: this.token }
                : null,
            },
            payload
          )
        )
      )
      .then(
        value => ({ value, at: ++world.serial }),
        error => ({ error: String(error?.message ?? error) })
      )
    if (channel === 'auth:passwordLogin') {
      observe()
      if (world.loginOver?.by === store) {
        if ('error' in answer && currentToken()) world.crossedInVain += 1
        world.loginOver = null
      }
      world.loggingIn.delete(this)
    }
    if (channel === 'auth:passwordLogin' && 'value' in answer && !this.alive)
      world.orphanLogins += 1
    await step(`${channel} answers ${this.token}`, null)
    // The answer has nobody to go to: the rest of the caller dies with the document.
    if (!this.alive) return new Promise(() => undefined)
    if ('error' in answer) throw new Error(answer.error)
    if (/getSessionState|RuntimeConfig|completeDesktopSetup/.test(channel))
      return { ...answer.value, at: answer.at }
    return structuredClone(answer.value)
  }
  async boot() {
    this.listening = true
    const pending = [
      this.invoke('auth:isSigningOut').then(answer => {
        // Electron delivers it in order with what main says later. The scheduler may not.
        if (!this.toldOfExits) this.signingOut = answer
        this.toldOfExits = true
      }),
      this.links.listed(),
      this.invoke('auth:getRuntimeConfigState').then(state => this.show(state)),
      this.invoke('auth:getBrowserSignInState').then(snapshot => this.browser(snapshot)),
    ]
    await this.loadSession()
    this.bootedSignedIn = this.screen === 'shell'
    // The renderer asks only at the sign-in screen. This one always does, to see what main tells.
    this.notice = await this.invoke('auth:getLastSessionExit')
    if (this.screen === 'login' && this.notice)
      this.said.push(...sessionExitStatuses(this.notice).map(status => status.message))
    // Only now: main delivers what waited for this document.
    await this.invoke('app:rendererReady')
    this.readyAnswered = true
    await Promise.all(pending)
  }
  show(state: any) {
    if (state.at < this.showsAt) return
    this.showsAt = state.at
    this.shows = state.currentConfig.externalRestApiBaseUrl
    this.runtimeConfigState = state
    this.links.published()
  }
  /** Its answer, or what is active if it failed: runBindingChange. */
  async changeEnvironment(channel: string, payload: unknown) {
    this.busy = true
    try {
      this.show(await this.invoke(channel, payload))
    } catch {
      this.show(await this.invoke('auth:getRuntimeConfigState'))
    } finally {
      // One flag for everything, as in the renderer: a setup that ends frees the form of a login that has not.
      this.busy = false
      this.freed ||= this.signingIn
    }
  }
  async loadSession() {
    const state = await this.invoke('auth:getSessionState')
    // Electron delivers answers in the order main gave them. The scheduler may not.
    if (state.at < this.loadedAt) return
    this.loadedAt = state.at
    this.screen = state.authenticated ? 'shell' : 'login'
    if (state.authenticated) this.saw.add(state.me.email.split('@')[0])
    this.session = state.authenticated
      ? { me: state.me, generation: state.sessionGeneration }
      : { me: null, generation: null }
    this.links.published()
    void this.invoke('auth:getRuntimeConfigState').then(config => this.show(config))
  }
  /** useBrowserSignIn: an outcome is said once, the session of a good one is loaded, and then it is acknowledged. */
  async browser(snapshot: any) {
    this.view = newerBrowserSignInSnapshot(this.view, snapshot)
    const { phase, attemptId, outcome } = this.view
    if (phase !== 'ended' || attemptId <= this.handledAttempt) return
    this.handledAttempt = attemptId
    if (outcome !== 'replaced')
      this.said.push(outcome === 'signed_in' ? 'Signed in.' : `browser ${outcome}`)
    if (outcome === 'signed_in') await this.loadSession()
    this.view = newerBrowserSignInSnapshot(
      this.view,
      await this.invoke('auth:acknowledgeBrowserSignInResult', { attemptId })
    )
  }
  async stream(kind: number) {
    this.streaming += 1
    const channels = [
      'rpc:hostStatusStreamStart',
      'rpc:hostActivityStreamStart',
      'rpc:taskProgressStreamStart',
      'notifications:streamStart',
    ]
    const what = { hostRef: 'agent', taskId: 'task' }
    await this.invoke(channels[kind % 4]!, what).catch(() => (this.streaming -= 1))
  }
  /** createGfsFolderZip: one entry from its address, one small one, and the dialog. A failure aborts it. */
  async export() {
    this.exporting += 1
    let jobId: string | null = null
    try {
      jobId = (await this.invoke('gfs:zipStream:start')).jobId
      const uri = `gfs://main/${'b'.repeat(32)}`
      await this.invoke('gfs:zipStream:appendFromUri', { jobId, name: 'a.txt', uri, maxBytes: 99 })
      const bytes = new TextEncoder().encode('more').buffer
      await this.invoke('gfs:zipStream:append', { jobId, name: 'b.txt', bytes })
      await this.invoke('gfs:zipStream:finish', { jobId, suggestedName: 'folder.zip' })
      world.exports += 1
    } catch (error: any) {
      if (/too many ZIP jobs/i.test(error.message)) broke(`no room to export: ${error.message}`)
      if (jobId) await this.invoke('gfs:zipStream:abort', { jobId })
    } finally {
      this.exporting -= 1
    }
  }
  receive(channel: string, payload: any) {
    if (channel === 'sandboxUi:deepLink' && this.listening) this.links.appLink(payload)
    if (channel === 'gfs:deepLink' && this.listening) this.links.gfsLink(payload)
    if (/:deepLink$/.test(channel) && (world.leaving || world.logouts > 0))
      broke(`${channel} went to a document while a session was ending`)
    if (channel === 'sandboxUi:sessionInvalidated' && this.listening)
      this.links.invalidated(payload)
    if (channel === 'auth:browserSignInResult' && this.listening) void this.browser(payload)
    if (channel === 'auth:signingOut' && this.listening) {
      this.signingOut = payload
      this.toldOfExits = true
    }
    const once: Record<string, () => void> = {
      'auth:desktopSetupToken': () => {
        count(world.setups, payload.authorizationToken)
        void this.changeEnvironment('auth:completeDesktopSetup', payload)
      },
      'auth:desktopEnvironmentSetup': () => {
        const url = payload.externalRestApiBaseUrl
        // The renderer takes the first one and refuses the rest until it is done.
        for (const accepted of world.behindAccepted.get(url) ?? [])
          if (!world.handoffs.get(accepted)) broke(`${url} went ahead of the accepted ${accepted}`)
        count(world.handoffs, url)
      },
      'rpc:mcpOauthCompleted': () => {
        const completion = world.completions.find(c => c.name === payload.mcpServerName)
        if (!completion) return
        completion.received += 1
        if (completion.gone) broke(`${completion.name} of a session that ended was delivered`)
      },
    }
    if (once[channel]) {
      if (!this.listening || this.window.webContents.replacing())
        broke(`${channel} went to a document that is going away`)
      else if (world.leaving || world.logouts > 0)
        broke(`${channel} went to a document while a session was ending`)
      once[channel]()
    }
    if (/^notifications:(click|action)$|^pluginSdk:notificationClicked$/.test(channel)) {
      const { owner } = world.clicked!
      if (currentSession() && owner !== currentSession() && !world.replaced.has(owner ?? ''))
        broke(`a click on a notification of ${owner} went to ${currentSession()}`)
    }
    if (channel === 'notifications:action' && this.handlers.has(payload.id))
      void this.invoke('approvals:decide', {
        approvalId: `ap-${payload.id}`,
        decision: 'approve',
      }).catch(() => undefined)
  }
  handlers = new Set<string>()
}

const count = (received: Map<string, number>, link: string) =>
  received.set(link, (received.get(link) ?? 0) + 1)

export class FakeWebContents extends Emitter {
  readonly id = ++world.serial
  doc: Doc | null = null
  loading = false
  crashed = false
  private destroyed = false
  private navigation = 0
  private firstLoad: { resolve: () => void; reject: (error: Error) => void } | null = null
  constructor(private readonly window: FakeWindow) {
    super()
  }
  isDestroyed = () => this.destroyed
  isCrashed = () => this.crashed
  isLoadingMainFrame = () => this.loading
  getURL = () => 'file:///app/ui-dist/index.html'
  setWindowOpenHandler = () => undefined
  /** A reload is on its way: asked for, or waiting for the load to stop. */
  replacing = () => this.pendingReload
  private pendingReload = false
  get mainFrame() {
    if (this.destroyed) throw new Error('Object has been destroyed')
    return { url: this.getURL(), frameToken: this.doc?.token ?? `empty-${this.id}` }
  }
  send(channel: string, payload?: any) {
    if (this.destroyed) throw new Error('Object has been destroyed')
    if (this.doc?.alive) this.doc.receive(channel, payload)
    else if (/^auth:desktop|mcpOauth/.test(channel)) broke(`${channel} went to nobody`)
  }
  load(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.firstLoad = { resolve, reject }
      this.navigate(false)
    })
  }
  reload() {
    if (this.destroyed) throw new Error('Object has been destroyed')
    world.reloads += 1
    world.owed = false
    if (this.pendingReload) broke('a reload over one that is pending')
    const first = this.firstLoad
    this.firstLoad = null
    this.navigate(true)
    first?.reject(new Error('ERR_ABORTED (-3)'))
  }
  private navigate(reload: boolean) {
    const navigation = ++this.navigation
    const current = () => !this.destroyed && navigation === this.navigation
    this.loading = true
    this.pendingReload = reload
    this.emit('did-start-loading')
    const stop = () => {
      this.loading = false
      this.emit('did-stop-loading')
    }
    void (async () => {
      await step(`load ${navigation} commits`, null)
      if (!current()) return
      if (this.doc?.alive && this.doc.unsavedText) {
        let allowed = false
        // It stays unless main says otherwise, and main may send to it from there.
        this.pendingReload = false
        this.emit('will-prevent-unload', { preventDefault: () => (allowed = true) })
        if (!allowed) {
          this.doc.kept = true
          if (world.toGo) broke('unsaved text kept the window of a session that ended')
          return stop()
        }
        this.pendingReload = reload
      }
      if (this.doc) this.doc.alive = false
      this.crashed = false
      this.pendingReload = false
      if (reload && world.loadsFail > 0) {
        world.loadsFail -= 1
        world.failedLoads += 1
        this.doc = null
        return stop()
      }
      const doc = (this.doc = new Doc(this.window))
      world.toGo = false
      this.emit('did-navigate')
      void doc.boot().catch(error => broke(`boot ${error.message}`))
      await step(`load ${navigation} stops`, null)
      if (!current()) return
      this.loading = false
      this.firstLoad?.resolve()
      this.firstLoad = null
      this.emit('did-stop-loading')
    })()
  }
  crash() {
    if (!this.doc?.alive) return
    world.crashes += 1
    this.doc.alive = false
    this.crashed = true
    const first = this.firstLoad
    if (first) world.fellLoading += 1
    // A load dies with the process; the loader says it stopped before the process is gone.
    if (this.loading) {
      this.navigation += 1
      this.loading = false
      this.pendingReload = false
      this.emit('did-stop-loading')
    }
    this.emit('render-process-gone', {}, { reason: 'crashed' })
    // And the promise of the first one is rejected, so that main gives the window up.
    first?.reject(new Error('ERR_FAILED (-2)'))
    this.firstLoad = null
  }
  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this.loading = false
    if (this.doc) {
      this.doc.alive = false
    }
    this.firstLoad?.reject(new Error('ERR_FAILED (-2)'))
    this.firstLoad = null
    this.emit('destroyed')
  }
}

export class FakeWindow extends Emitter {
  static getAllWindows = () => world.windows
  static getFocusedWindow = () => null
  static fromWebContents = (contents: unknown) =>
    world.windows.find(window => window.webContents === contents) ?? null
  readonly webContents = new FakeWebContents(this)
  private destroyed = false
  constructor() {
    super()
    world.windows.push(this)
    world.closedByUser = false
    world.fellLoading = 0
    world.owed = false
    appListeners.get('browser-window-created')?.({}, this)
  }
  isDestroyed = () => this.destroyed
  isVisible = () => true
  isMinimized = () => false
  isMaximized = () => false
  isFullScreen = () => false
  isFocused = () => true
  show = () => undefined
  focus = () => undefined
  maximize = () => undefined
  restore = () => undefined
  setTitle = () => undefined
  getTitle = () => 'Evenfire'
  loadFile = () => this.webContents.load()
  loadURL = () => this.webContents.load()
  contentView = { children: [], addChildView: () => undefined, removeChildView: () => undefined }
  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this.webContents.destroy()
    world.windows = world.windows.filter(window => window !== this)
    this.emit('closed')
  }
  /** The user closes it. Unsaved text keeps it open, except in a document that an exit is replacing. */
  close() {
    if (this.webContents.doc?.alive && this.webContents.doc.unsavedText) {
      let allowed = false
      this.webContents.emit('will-prevent-unload', { preventDefault: () => (allowed = true) })
      if (!allowed) return
    }
    world.closedByUser = true
    this.destroy()
  }
}

export class FakeNotification extends Emitter {
  static isSupported = () => true
  shown = false
  owner: string | null
  constructor(readonly options: any) {
    super()
    this.owner = clicked.getStore()?.token ?? null
    world.notifications.push(this)
  }
  show() {
    this.shown = true
    this.emit('show')
  }
  /** On itself or on its first button. */
  click(event: 'click' | 'action') {
    world.clicked = this
    this.emit(event, { actionIndex: 0 }, 0)
  }
  close() {
    if (!this.shown) return
    this.shown = false
    this.emit('close', {})
  }
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
/** Each sign-in is a session of its own, `ana-3`, and a user of its own: nothing hides behind a repeated one. */
const sessionOf = (token: string) => {
  try {
    return claimsOf(token).email.split('@')[0]!
  } catch {
    return ''
  }
}
export const currentSession = () => (currentToken() ? sessionOf(currentToken()!) : null)
export const savedSession = (env: string) => {
  const token = world.saved.get(env)
  return token ? sessionOf(token) : null
}
const meOf = (session: string) => ({
  id: sessionUuid(session),
  email: `${session}@example.test`,
  name: session,
  picture: null,
  teamId: null,
  teamName: null,
  role: null,
})
async function serve(input: unknown, init: RequestInit = {}) {
  const url = new URL(String(input))
  if (!url.hostname.endsWith('.example.test')) {
    broke(`the app asked for ${url.hostname}`)
    throw new Error(`NO INTERNET: ${url.hostname}`)
  }
  const token = String(new Headers(init.headers).get('authorization')).slice(7)
  const session = sessionOf(token)
  const from = clicked.getStore()
  if (session && from?.token && from.token !== session && !world.replaced.has(from.token))
    broke(`${from.what} asked by ${from.token} went out as ${session}`)
  if (url.pathname === '/api/v1/auth/password-login') {
    const { email, password } = JSON.parse(String(init.body))
    const id = `${email.split('@')[0]}-${++world.logins}`
    await step(`login of ${id}`, null)
    if (password === 'bad') return json(401, { error: 'invalid_credentials' })
    return json(200, { token: world.server.issue(id), me: meOf(id) })
  }
  if (url.pathname === '/api/v1/auth/logout') {
    await step(`logout of ${session}`, null)
    if (world.serverSlow) throw new DOMException('The operation timed out', 'TimeoutError')
    const answer = world.server.logout(token)
    return json(answer.status, answer.body)
  }
  if (url.pathname === '/api/v1/auth/session/renew') {
    await step(`renewal of ${session}`, null)
    const answer = world.server.renew(token)
    world.renewals += 1
    return json(answer.status, answer.body)
  }
  if (url.pathname === '/api/v1/invitations-flow/desktop-setup/complete') {
    const { email, authorizationToken } = JSON.parse(String(init.body))
    await step(`setup ${authorizationToken}`, null)
    // Every other one is for the second environment.
    const name = Number(authorizationToken.length + authorizationToken.at(-1)) % 2 ? 'two' : 'one'
    return json(200, { email, externalRestApiBaseUrl: environments[name], appName: name })
  }
  if (url.pathname === '/api/v1/desktop/environment') {
    await step(`what ${url.hostname} says of itself`, null)
    const name = url.origin === environments.two ? 'two' : 'one'
    const rpcProxyBaseUrl = `https://rpc-${name}.example.test`
    return json(200, { externalRestApiBaseUrl: url.origin, rpcProxyBaseUrl, appName: name })
  }
  if (url.pathname === '/api/v1/rpc/token') {
    await step(`RPC token of ${session}`, null)
    const { scopes, hostRefs } = JSON.parse(String(init.body))
    const access = { accessScope: 'user', teamId: null, scopes, hostRefs, expiresInSeconds: 300 }
    return json(200, { token: `rpc of ${session}`, ...access })
  }
  if (url.pathname.endsWith('/stream')) {
    const signal = init.signal!
    await step(`a stream of ${session} opens`, null)
    signal.throwIfAborted()
    world.streams.push({ asker: asker.getStore(), signal })
    return new Response(
      new ReadableStream({
        start: stream => signal.addEventListener('abort', () => stream.error(signal.reason)),
      })
    )
  }
  if (url.pathname === '/api/v1/auth/methods') {
    await step('sign-in methods', null)
    const signInUrl = `${url.origin}/desktop-login`
    return json(200, { methods: ['password', 'oidc'], oidc: { label: 'Work', signInUrl } })
  }
  if (url.pathname === '/api/v1/oidc/desktop-sign-in/redeem') {
    const { code } = JSON.parse(String(init.body))
    const id = `${fromBrowser}-${++world.logins}`
    await step(`redeem of ${id}`, null)
    if (code.startsWith('bad')) return json(403, { reason: 'access_denied' })
    return json(200, { token: world.server.issue(id), me: meOf(id) })
  }
  if (url.pathname === '/api/v1/me/gfs/resolve') {
    await step(`resolve of ${session}`, null)
    const rid = 'b'.repeat(32)
    const resource = { resourceId: rid, rid, gfsUri: `gfs://main/${rid}`, drive: 'main' }
    return json(200, { ok: true, data: { ...resource, name: 'a.txt', kind: 'file', bytes: 9 } })
  }
  if (url.pathname.startsWith('/api/v1/me/gfs/proxy/')) {
    world.transfer = init.signal ?? null
    await step(`bytes of ${session}`, null)
    init.signal?.throwIfAborted()
    return new Response(`of ${session}`)
  }
  if (url.pathname === '/api/v1/me') {
    await step(`/me of ${session}`, null)
    if (from?.what === 'auth:getSessionState' && world.meDown) {
      world.unanswered.add(activeEnvironment())
      return json(503, { error: 'unavailable' })
    }
    if (world.noVerdict) return json(503, { error: 'unavailable' })
    const answer = world.server.me(token)
    return json(answer.status, answer.status === 200 ? meOf(session) : answer.body)
  }
  if (/\/shared-filesystems\/.*\/download$|\/artifacts\/.*\/download$/.test(url.pathname)) {
    await step(`file of ${session}`, null)
    return new Response(`of ${session}`)
  }
  if (url.pathname.endsWith('/decide')) {
    await step(`decide of ${session}`, null)
    return json(200, { ok: true, run: { id: 'run-1' } })
  }
  return json(404, { error: 'not here' })
}

/** As the real store: a removal never rejects, and says whether a token is still there. */
class FakeTokenStore {
  private async operation<T>(label: string, run: () => T): Promise<T> {
    if (world.storeClosed) await new Promise<void>(resolve => world.storeWaiters.push(resolve))
    world.storeOperations += 1
    await step(label, null)
    world.storeOperations -= 1
    return run()
  }
  setSessionToken = (token: string, env: string) =>
    this.operation('save the token', () => void world.saved.set(env, token))
  getSessionToken = (env: string) => {
    const run = restoreRun.getStore()
    if (run && !run.read) {
      run.read = true
      if (++world.restoring > 1) broke('two restores at once')
    }
    if (currentToken()) broke('a restore over a session')
    return this.operation('read the token', () => {
      world.readIn.add(activeEnvironment())
      return world.saved.get(env) ?? null
    })
  }
  clearSessionToken = (env: string, { legacyEnvKeys = [] }: { legacyEnvKeys?: string[] } = {}) =>
    this.operation('remove the token', () => {
      const names = [env, ...legacyEnvKeys]
      if (!world.removalFails) names.forEach(name => world.saved.delete(name))
      return { tokenLeft: names.some(name => world.saved.has(name)) }
    })
}

/** The files of an export on the real disk, in the order of the scheduler. The rest of the disk, at once. */
function orderedDisk(real: typeof import('node:fs/promises')) {
  const ours = (file: unknown) => String(file).includes('evenfire-zip-')
  const disk = {
    mkdir: async (dir: string, options: any) => fs.mkdirSync(dir, options),
    writeFile: async (file: string, data: any, options: any) => {
      const request = clicked.getStore()
      if (
        world.choiceUnsaved &&
        request?.what === 'auth:selectRuntimeConfig' &&
        path.basename(file) === 'index.json'
      )
        throw new Error('the disk is full')
      if (request?.setup) world.setUp = request.setup
      if (request?.what === 'auth:completeDesktopSetup' && !asker.getStore()?.alive)
        world.orphanChanges.add(request!)
      fs.writeFileSync(file, data, options)
    },
    async open(file: string, ...rest: any[]) {
      if (!ours(file)) return (real.open as any)(file, ...rest)
      await step('create the temporary of an export', null)
      const fd = fs.openSync(file, 'w')
      let open = true
      const use = (run: () => unknown) => {
        if (!open) throw Object.assign(new Error('EBADF'), { code: 'EBADF' })
        return run()
      }
      return {
        write: async (bytes: Uint8Array, from: number, length: number, at: number) =>
          use(() => fs.writeSync(fd, bytes, from, length, at)),
        truncate: async (length: number) => use(() => fs.ftruncateSync(fd, length)),
        close: async () => {
          if (open) fs.closeSync(fd)
          open = false
        },
      }
    },
    rename: async (from: string, to: string) =>
      ours(from) ? fs.renameSync(from, to) : real.rename(from, to),
    copyFile: async (from: string, to: string) =>
      ours(from) ? fs.copyFileSync(from, to) : real.copyFile(from, to),
    unlink: async (file: string) => (ours(file) ? fs.unlinkSync(file) : real.unlink(file)),
  }
  return { ...real, ...disk, default: { ...(real as any).default, ...disk } }
}
async function showSaveDialog() {
  const asking = asker.getStore()
  await step('the save dialog', null)
  const filePath = path.join(root, `saved-${++world.serial}.zip`)
  // Whoever asked is still inside, and so is the document where they did.
  const wanted =
    Boolean(asking?.alive) && !world.dead && currentSession() === clicked.getStore()?.token
  world.savedArchives.push({ path: filePath, wanted })
  return { canceled: false, filePath }
}

/** What the system does when the user quits: the windows close, unless text holds one, and then main has a say. */
export function quit() {
  if (world.dead) return
  world.quits += 1
  for (const window of [...world.windows]) {
    window.close()
    if (!window.isDestroyed()) return
  }
  let held = false
  const event = {
    get defaultPrevented() {
      return held
    },
    preventDefault: () => (held = true),
  }
  appListeners.get('will-quit')?.(event)
  if (held) return
  observe()
  for (const name of temporaryFiles()) broke(`a quit left ${name}`)
  for (const [session, ended] of world.ended)
    if (ended.finished && savedSession(ended.env) === session && !world.kept.has(session))
      broke(`the next start finds ${session}`)
  world.dead = true
}

const environments = { one: 'https://api.example.test', two: 'https://api-two.example.test' }
const saveEnvironment = (name: 'one' | 'two') =>
  config.saveDesktopRuntimeConfig({
    externalRestApiBaseUrl: environments[name],
    rpcProxyBaseUrl: `https://rpc-${name}.example.test`,
    appName: name,
  })
export const nameOf = (place: string) => (place === environments.two ? 'two' : 'one')
export const activeEnvironment = () => config.config.externalRestApiBaseUrl as string
const optionOf = (name: 'one' | 'two') =>
  config
    .getDesktopRuntimeConfigState()
    .options.find((option: any) => option.externalRestApiBaseUrl === environments[name]).id
export const otherEnvironment = () =>
  optionOf(config.config.externalRestApiBaseUrl === environments.one ? 'two' : 'one')

/** Starts main once, and answers how to clean up. Its state between runs is cleared by `restart`. */
export async function startMain() {
  const { TMPDIR } = process.env
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'evenfire-session-exit-')))
  fs.mkdirSync(path.join(root, 'tmp'))
  process.env.TMPDIR = path.join(root, 'tmp')
  for (const name of ['APPDATA', 'CLERUM_DESKTOP_CONFIG_PATH', 'EXTERNAL_REST_API_BASE_URL'])
    delete process.env[name]
  delete process.env.RPC_PROXY_BASE_URL
  process.env.MEMBER_REGISTRATION_SERVICE_BASE_URL = 'https://registration.example.test'
  vi.doMock('node:fs/promises', async original => orderedDisk((await original()) as never))
  vi.stubGlobal('fetch', vi.fn(serve))
  const { now } = Date
  const monotonic = performance.now.bind(performance)
  vi.spyOn(Date, 'now').mockImplementation(() => now() + world.slept)
  vi.spyOn(performance, 'now').mockImplementation(() => monotonic() + world.slept)
  vi.stubGlobal('window', rendererWindow)
  vi.doMock('react', () => ({ ...fakeReact, default: fakeReact }))
  linkHooks.subscribe = (
    await import('../../ui/src/hooks/useSessionInvalidationSubscription.js')
  ).useSessionInvalidationSubscription
  linkHooks.replay = (
    await import('../../ui/src/hooks/useSessionInvalidationReplay.js')
  ).useSessionInvalidationReplay
  vi.doMock('electron', () => {
    const electron = {
      BrowserWindow: FakeWindow,
      Notification: FakeNotification,
      app: {
        getAppPath: () => root,
        getPath: () => root,
        getVersion: () => '0.0.0',
        dock: undefined,
        isPackaged: false,
        isReady: () => true,
        setName: () => undefined,
        setPath: () => undefined,
        setAppUserModelId: () => undefined,
        setAsDefaultProtocolClient: () => true,
        requestSingleInstanceLock: () => true,
        whenReady: async () => undefined,
        on: (event: string, listener: Listener) => appListeners.set(event, listener),
        quit,
        exit: () => undefined,
      },
      ipcMain: {
        on: () => undefined,
        handle: (channel: string, handler: Listener) => ipcHandlers.set(channel, handler),
        removeHandler: () => undefined,
      },
      nativeTheme: { shouldUseDarkColors: false, on: () => undefined },
      powerMonitor: {
        on: (event: string, listener: Listener) =>
          powerListeners.set(event, [...(powerListeners.get(event) ?? []), listener]),
      },
      session: {
        defaultSession: { webRequest: { onBeforeRequest: () => undefined } },
        fromPartition: () => ({ clearStorageData: async () => undefined }),
      },
      safeStorage: { isEncryptionAvailable: () => false },
      shell: {
        openExternal: async (page: string) => {
          const url = new URL(page)
          const state = new URLSearchParams(url.hash.slice(1)).get('state')
          if (state) world.browserPages.push({ state, environment: url.origin })
        },
      },
      clipboard: { writeText: () => undefined },
      dialog: { showMessageBox: async () => ({ response: 1 }), showSaveDialog },
      webContents: { fromId: () => null },
      Menu: { buildFromTemplate: () => ({ popup: () => undefined }) },
      nativeImage: { createFromPath: () => ({}) },
    }
    return { ...electron, default: electron }
  })
  vi.doMock('../../src/tokenStore.js', () => ({
    TokenStore: FakeTokenStore,
    closeTokenStoreAdmission: () => {
      world.storeClosed = true
      return world.storeOperations > 0
    },
    openTokenStoreAdmission: () => {
      world.storeClosed = false
      world.storeWaiters.splice(0).forEach(go => go())
    },
    waitForTokenStoreOperations: async () => {
      while (world.storeOperations > 0) await new Promise(resolve => setImmediate(resolve))
    },
  }))
  let bound: string | null = null
  vi.doMock('../../src/chatStoreBinding.js', async original => ({
    ...(await original<object>()),
    bindChatStoreForUser: async (user: string) => void (bound = user),
    unbindChatStore: () => void (bound = null),
    getBoundChatStoreUserId: () => bound,
  }))
  vi.doMock('../../src/systemIcon.js', () => ({
    installAdaptiveSystemIcon: () => undefined,
    resolveSystemIconPath: () => 'icon.png',
  }))
  vi.doMock('../../src/shortcutRouter.js', () => ({
    wireHostDesktopShortcutRouting: () => undefined,
  }))
  vi.doMock('../../src/desktopTextContextMenu.js', () => ({
    installDesktopTextContextMenus: () => undefined,
  }))
  config = await import('../../src/config.js')
  for (const name of ['two', 'one'] as const) await saveEnvironment(name)
  await config.selectDesktopRuntimeConfigOption(optionOf('one'))
  zipStream = await import('../../src/gfs/zipStream.js')
  plugins = await import('../../src/pluginSdkRuntime.js')
  const { AppService } = await import('../../src/appService.js')
  const proto = AppService.prototype as any
  // Files of interrupted uploads: no part in an exit, and a disk the scheduler cannot order.
  proto.updateDesktopGfsUploadState = async () => {
    await step('the uploads stop', null)
    if (world.uploadsFail) throw new Error('the disk is full')
  }
  proto.migrateLegacyDesktopGfsUploadScopes = async () => undefined
  const initialize = proto.initialize
  proto.initialize = function (this: any) {
    world.service = this
    return initialize.call(this)
  }
  // Every exit stops the uploads before anything it waits for. So does a login over a session, which is none.
  const suspend = proto.suspendDesktopGfsUploadsForAuthBoundary
  proto.suspendDesktopGfsUploadsForAuthBoundary = function (this: any, ...args: unknown[]) {
    if (!world.installing) world.leaving = true
    return suspend.apply(this, args)
  }
  const install = proto.installAuthenticatedLogin
  proto.installAuthenticatedLogin = async function (this: any, ...args: unknown[]) {
    world.installing += 1
    try {
      return await install.apply(this, args)
    } finally {
      world.installing -= 1
    }
  }
  const restore = proto.restoreSavedSessionOnce
  proto.restoreSavedSessionOnce = function (this: any, ...args: unknown[]) {
    const run = { read: false }
    const answer = restoreRun.run(run, () => restore.apply(this, args))
    const ended = () => void (run.read && (world.restoring -= 1))
    answer.then(ended, ended)
    return answer
  }
  const change = proto.applyRuntimeEnvironmentChange
  proto.applyRuntimeEnvironmentChange = async function (this: any, ...args: unknown[]) {
    observe()
    const from = activeEnvironment()
    try {
      return await change.apply(this, args)
    } finally {
      observe()
      if (activeEnvironment() === from && currentToken()) world.calledOff += 1
      if (asker.getStore()?.alive === false)
        (activeEnvironment() === from ? world.vainChanges : world.orphanChanges).add(
          clicked.getStore()!
        )
      world.leaving = false
    }
  }
  const ofLogout = new AsyncLocalStorage<true>()
  const logout = proto.logout
  proto.logout = function (this: any, ...args: unknown[]) {
    world.logouts += 1
    return ofLogout.run(true, () => logout.apply(this, args))
  }
  const finish = proto.finishSessionExit
  proto.finishSessionExit = function (this: any, exit: any, left: any, how: any) {
    observe()
    if (ofLogout.getStore()) world.logouts -= 1
    world.leaving = false
    if (!world.dead) {
      world.exits.push(how.reason)
      world.toGo = true
      const [session, last] = [...world.ended].at(-1) ?? []
      // An exit is of the session that has just ended, or of nobody.
      const ofThis = last && !last.finished ? last : null
      const env = ofThis?.env ?? config.getActiveEnvKey()
      const place = ofThis?.place ?? config.config.externalRestApiBaseUrl
      world.tokensLeft = ofThis
        ? []
        : world.tokensLeft.filter(
            left => left.place !== place || (left.env !== env && world.saved.has(left.env))
          )
      if (world.saved.has(env)) world.tokensLeft.push({ env, place })
      world.leftIn.add(place)
      world.leftPlace = place
      if (session && ofThis) {
        ofThis.finished = true
        if (savedSession(env) === session) world.kept.add(session)
      }
      const contents = world.windows[0]?.webContents
      if (contents && !contents.replacing() && !world.owed) {
        world.justified += 1
        world.owed = true
      }
    }
    return finish.call(this, exit, left, how)
  }
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const)
    vi.spyOn(console, level).mockImplementation(() => undefined)
  await import('../../src/main.js')
  await vi.waitFor(() => {
    if (!world.windows[0]?.webContents.doc?.readyAnswered) throw new Error('main did not start')
  })
  const begin = world.service.beginSessionExit
  world.service.beginSessionExit = () => {
    const exit = begin()
    let over = false
    return {
      ended: (...told: unknown[]) => {
        over = true
        exit.ended(...told)
      },
      calledOff: () => {
        if (!over) world.leaving = false
        over = true
        exit.calledOff()
      },
    }
  }
  return () => {
    if (TMPDIR === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = TMPDIR
    fs.rmSync(root, { recursive: true, force: true })
  }
}

const turns = async (n = 2) => {
  for (let i = 0; i < n; i += 1) await new Promise(resolve => setImmediate(resolve))
}
/** Runs everything that is pending, one step at a time, and `look`s after each. */
export async function drain(look: () => void = () => undefined) {
  for (let idle = 0; idle < 2; ) {
    if (world.s.count() > 0) {
      idle = 0
      await world.s.waitOne()
      look()
    } else {
      await turns()
      idle = world.s.count() > 0 ? 0 : idle + 1
    }
  }
}
/** What main keeps running for documents, whoever they are. */
export const keptStreams = () =>
  ['hostStatusStreams', 'hostActivityStreams', 'progressStreams', 'notificationStreams']
    .map(name => world.service[name].size as number)
    .reduce((sum, size) => sum + size, 0)
/** The window that is there booted where somebody is saved who never left, and main has not even tried. */
export function savedSessionForgotten() {
  const env = config.getActiveEnvKey()
  const session = savedSession(env)
  if (
    currentToken() ||
    !session ||
    world.ended.has(session) ||
    world.leftIn.has(config.config.externalRestApiBaseUrl)
  )
    return false
  const here = activeEnvironment()
  if (doc()?.bootedIn !== here) return false
  if (doc()!.askedDuringLogin) world.excused['saved session skipped during a login'] += 1
  // Main does not ask again within five seconds.
  else if (world.unanswered.has(here)) world.excused['saved session within five seconds'] += 1
  // The same five seconds, after a restore that a change of environment or a login crossed.
  else if (world.readIn.has(here)) world.excused['saved session after a crossed restore'] += 1
  else return true
  return false
}
/** Somebody is saved in this environment and never left it: a new window has to bring them back. */
export async function savedSessionReturns(settle: () => Promise<void>) {
  const env = config.getActiveEnvKey()
  const session = savedSession(env)
  if (
    currentToken() ||
    !session ||
    world.ended.has(session) ||
    world.leftIn.has(config.config.externalRestApiBaseUrl)
  )
    return true
  world.restores += 1
  // Main does not ask again within five seconds. They pass.
  world.service.savedSessionRestoreAttemptedAtMs = -Infinity
  world.meDown = false
  world.windows[0]?.destroy()
  await settle()
  activate()
  await settle()
  return currentSession() === session
}
/** A plugin of the session that is inside. Its view, and so its request, does not outlive the next one. */
export async function pluginNotifies() {
  const session = currentSession()
  if (!session) return
  await step(`a plugin of ${session} notifies`, null)
  if (currentSession() && currentSession() !== session) return
  await clicked.run({ token: session, what: 'plugin' }, () =>
    plugins.tryGetPluginSdkRuntime().showNotification({
      pluginId: 'ns/plugin',
      pluginTitle: 'Plugin',
      title: `for ${session}`,
    })
  )
}
/** A link that the system hands to the app. */
export function openUrl(url: string) {
  observe()
  const setup = new URL(url).searchParams.get('authorizationToken')
  if (setup) world.beforeSetup.set(setup, [...world.links])
  const [, appRef] = /^evenfire:\/\/app\/(.*)$/.exec(url) ?? []
  if (appRef) world.everyApp.push({ appRef })
  appListeners.get('open-url')!({ preventDefault() {} }, url)
}
/** A link to another environment that nobody has accepted yet. */
export function openEnvironmentLink(externalRestApiBaseUrl: string) {
  world.handoffs.set(externalRestApiBaseUrl, 0)
  world.behindAccepted.set(
    externalRestApiBaseUrl,
    world.accepted.filter(url => !world.handoffs.get(url))
  )
  openUrl(buildDesktopEnvironmentDeepLink({ externalRestApiBaseUrl, tenantName: 'Another' }))
}
export function browserReturns(good: boolean) {
  const page = world.browserPages.at(-1)
  if (!page) return
  const code = (good ? 'good' : 'bad').padEnd(43, 'x')
  openUrl(buildDesktopLoginCodeLink({ ...page, code }))
}
/** The machine sleeps for so long that the token of any session expires, and wakes up. */
export function sleep() {
  world.slept += 90 * 60_000
  for (const listener of powerListeners.get('resume') ?? []) listener()
}
export const activate = () => appListeners.get('activate')!()
export const doc = () => world.windows[0]?.webContents.doc ?? null

/** A fresh window at the sign-in screen of the first environment, with nothing left from the previous run. */
export async function restart() {
  world.s = inOrder
  world.dead = false
  world.look = () => undefined
  world.current = null
  world.saved.clear()
  world.storeClosed = false
  world.storeWaiters.splice(0).forEach(go => go())
  world.removalFails = world.noVerdict = world.meDown = world.uploadsFail = world.serverSlow = false
  world.choiceUnsaved = false
  world.loadsFail = world.failedLoads = 0
  for (const window of [...world.windows]) window.destroy()
  await turns(4)
  await world.service.logout()
  // A setup writes an environment again without its RPC address.
  for (const name of ['two', 'one'] as const) await saveEnvironment(name)
  await world.service.selectRuntimeConfig(optionOf('two'))
  const secondEnvironment = config.getActiveEnvKey()
  await world.service.selectRuntimeConfig(optionOf('one'))
  await world.service.logout()
  // As a new process: nobody has left anything yet, and somebody was saved in the second environment.
  world.service.exitedEnvKeys.clear()
  // Main would not ask again within five seconds of the last run.
  world.service.savedSessionRestoreAttemptedEnvKey = null
  const { attemptId } = world.service.getBrowserSignInState()
  if (attemptId) world.service.acknowledgeBrowserSignInResult(attemptId)
  await turns(4)
  activate()
  for (let i = 0; i < 200 && !doc()?.readyAnswered; i += 1) await turns()
  if (!doc()?.readyAnswered) throw new Error('no window at the start of the run')
  await doc()!.invoke('sandboxUi:clearPendingDeepLinks')
  await doc()!.invoke('gfs:clearPendingDeepLinks')
  Object.assign(doc()!, { said: [], notice: undefined })
  doc()!.links.forget()
  for (const name of temporaryFiles()) fs.unlinkSync(path.join(root, 'tmp', name))
  world.saved.set(secondEnvironment, world.server.issue(`${savedBefore}-${++world.logins}`))
  world.docs = world.docs.filter(d => d.alive)
  Object.assign(world, {
    notifications: [],
    clicked: null,
    broken: [],
    exits: [],
    reloads: 0,
    justified: 0,
    owed: false,
    toGo: false,
    crashes: 0,
    orphanLogins: 0,
    slept: 0,
    renewals: 0,
    logouts: 0,
    leftPlace: null,
    ended: new Map(),
    kept: new Set(),
    leftIn: new Set(),
    unanswered: new Set(),
    readIn: new Set(),
    streams: [],
    replaced: new Set(),
    loginOver: null,
    leaving: false,
    installing: 0,
    place: null,
    orphanChanges: new Set(),
    vainChanges: new Set(),
    calledOff: 0,
    crossedInVain: 0,
    fellLoading: 0,
    loggingIn: new Set(),
    current: null,
    tokensLeft: [],
    closedByUser: false,
    asked: { logout: 0, password_updated: 0, handoff: 0, environment: 0, expired: 0 },
    links: [],
    beforeSetup: new Map(),
    setUp: null,
    goneLinks: new Map(),
    everyApp: [],
    completions: [],
    setups: new Map(),
    handoffs: new Map(),
    behindAccepted: new Map(),
    accepted: [],
    browserPages: [],
    savedArchives: [],
    exports: 0,
    restores: 0,
    quits: 0,
    excused: {
      'login over a live session': 0,
      'login over the one of a window that fell': 0,
      'login again in a form that a setup freed': 0,
      'saved session skipped during a login': 0,
      'saved session within five seconds': 0,
      'barrier up until somebody signs in': 0,
      'saved session after a crossed restore': 0,
      'barrier up after a change that did not happen': 0,
      'barrier up after a login crossed in vain': 0,
      'reload after a change that did not happen': 0,
      'window lost in its first load': 0,
      'warning of a token that a change of environment removed': 0,
    },
  })
}
