/**
 * The link barrier of the renderer, with its real hooks: `useSessionInvalidationSubscription` and
 * `useSessionInvalidationReplay`, mounted as App.tsx does and with what App.tsx does around them (its
 * queue of app links, and the one of `useGfsDeepLinkInbox`). They only use `useEffect` and
 * `useCallback`, so a few lines stand for React, and the scheduler of the model keeps the order.
 * `fakeReact` has to be mocked in before the hooks are imported.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { isGfsDeepLinkAcceptable } from '../../ui/src/lib/gfsDeepLinkState.js'
import { enqueuePendingSandboxUiDeepLink } from '../../ui/src/lib/sandboxUiDeepLinkState.js'

type Slot = { deps?: unknown[]; value?: unknown; cleanup?: void | (() => void) }
let rendering: { slots: Slot[]; at: number; effects: Array<() => void> } | null = null
const changed = (before: unknown[] | undefined, now: unknown[]) =>
  !before || before.length !== now.length || now.some((dep, i) => !Object.is(dep, before[i]))
const slot = () => (rendering!.slots[rendering!.at++] ??= {})
export const fakeReact = {
  useCallback<T>(callback: T, deps: unknown[]): T {
    const mine = slot()
    if (changed(mine.deps, deps)) Object.assign(mine, { deps, value: callback })
    return mine.value as T
  },
  useEffect(effect: () => void | (() => void), deps: unknown[]) {
    const mine = slot()
    if (!changed(mine.deps, deps)) return
    mine.deps = deps
    rendering!.effects.push(() => {
      mine.cleanup?.()
      mine.cleanup = effect()
    })
  },
}

/** What the barrier needs of the document that it lives in. */
export type Host = {
  ask(channel: string, payload?: unknown): Promise<any>
  apps(): Promise<{ apps: Array<{ appRef: string }> }>
  /** What useAppController publishes. */
  vm(): Record<string, unknown>
  took(link: string): void
}
const hosts = new AsyncLocalStorage<LinkBarrier>()
/** `window.clerum`, for whichever document the code that asks belongs to. */
export const rendererWindow = {
  get clerum() {
    return hosts.getStore()!.clerum
  },
}
const ref = <T>(current: T) => ({ current })

export class LinkBarrier {
  private readonly refs = {
    sessionInvalidationRef: ref<any>(null),
    sessionInvalidationQueueRevisionRef: ref(0),
    sandboxUiDeepLinkMinimumIdRef: ref(0),
    gfsDeepLinkMinimumIdRef: ref(0),
    gfsDeepLinkGenerationRef: ref(0),
    gfsDeepLinkAcceptingRef: ref(true),
    pendingGfsDeepLinksRef: ref<any[]>([]),
    processingGfsDeepLinkIdRef: ref<number | null>(null),
    activeGfsDeepLinkRef: ref<any>(null),
    pendingSandboxUiDeepLinksRef: ref<any[]>([]),
    activeConversationOriginRef: ref<any>(null),
  }
  private appGeneration = 0
  private barrier: any = null
  private tick = 0
  private principal: unknown = null
  private readonly slots: Slot[] = []
  private waiting = false
  private listener: ((event: any) => void) | null = null
  constructor(
    private readonly host: Host,
    private readonly hooks: Record<'subscribe' | 'replay', (options: any) => void>
  ) {
    this.render()
  }
  readonly clerum = {
    auth: {
      getSessionState: (options?: unknown) => this.host.ask('auth:getSessionState', options),
      getSessionGeneration: () => this.host.ask('auth:getSessionGeneration'),
      getRuntimeConfigState: () => this.host.ask('auth:getRuntimeConfigState'),
    },
    team: { directory: async () => ({ items: [] }) },
    sandboxUi: {
      onSessionInvalidated: (listener: (event: any) => void) => {
        this.listener = listener
        return () => void (this.listener = null)
      },
      listPendingDeepLinks: () => this.host.ask('sandboxUi:listPendingDeepLinks'),
      acknowledgeDeepLink: (id: number, authority: unknown) =>
        this.host.ask('sandboxUi:acknowledgeDeepLink', { id, authority }),
      listApps: () => this.host.apps(),
    },
    gfs: {
      listPendingDeepLinks: () => this.host.ask('gfs:listPendingDeepLinks'),
      acknowledgeDeepLink: (id: number, authority: unknown) =>
        this.host.ask('gfs:acknowledgeDeepLink', { id, authority }),
      // The user goes nowhere in this world.
      getUserNavigationGeneration: () => 0,
    },
  }
  get offered(): string[] {
    return [
      ...this.refs.pendingSandboxUiDeepLinksRef.current.map(item => item.link.appRef),
      ...this.refs.pendingGfsDeepLinksRef.current.map(item => item.uri),
    ]
  }
  get isUp() {
    return this.refs.sessionInvalidationRef.current !== null
  }
  forget() {
    this.setApps([])
    this.setGfs([])
  }
  invalidated(event: unknown) {
    hosts.run(this, () => this.listener?.(event))
  }
  /** Both lists, as App.tsx and useGfsDeepLinkInbox read them when they mount. */
  async listed() {
    const { appGeneration } = this
    await Promise.all([
      this.host.ask('sandboxUi:listPendingDeepLinks').then(({ links }) => {
        if (appGeneration === this.appGeneration) links.forEach(this.appLink)
      }),
      this.listedGfs(),
    ])
  }
  private async listedGfs() {
    const { gfsDeepLinkGenerationRef, gfsDeepLinkAcceptingRef } = this.refs
    const generation = gfsDeepLinkGenerationRef.current
    const { links } = await this.host.ask('gfs:listPendingDeepLinks')
    if (generation !== gfsDeepLinkGenerationRef.current || !gfsDeepLinkAcceptingRef.current) return
    links.forEach(this.gfsLink)
  }
  /** `enqueue` of App.tsx. */
  readonly appLink = (link: any) => {
    if (this.isUp) return void (this.refs.sessionInvalidationQueueRevisionRef.current += 1)
    if (link.id < this.refs.sandboxUiDeepLinkMinimumIdRef.current) return
    this.setApps(
      enqueuePendingSandboxUiDeepLink(
        this.refs.pendingSandboxUiDeepLinksRef.current,
        link,
        null,
        (this.host.vm().authenticatedPrincipalIdentity as string | null) ?? null
      )
    )
  }
  /** `enqueueGfsDeepLink` of useGfsDeepLinkInbox. */
  readonly gfsLink = (envelope: any) => {
    if (this.isUp) return void (this.refs.sessionInvalidationQueueRevisionRef.current += 1)
    const { gfsDeepLinkAcceptingRef, gfsDeepLinkMinimumIdRef, pendingGfsDeepLinksRef } = this.refs
    const acceptable = isGfsDeepLinkAcceptable(envelope.id, {
      accepting: gfsDeepLinkAcceptingRef.current,
      minimumId: gfsDeepLinkMinimumIdRef.current,
      acknowledgedIds: new Set(),
      pending: pendingGfsDeepLinksRef.current,
    })
    if (acceptable)
      this.setGfs([
        ...pendingGfsDeepLinksRef.current,
        { envelope, uri: envelope.uri, request: null },
      ])
  }
  private readonly setApps = (next: any[]) => {
    const before = new Set(this.refs.pendingSandboxUiDeepLinksRef.current)
    this.refs.pendingSandboxUiDeepLinksRef.current = next
    for (const item of next) if (!before.has(item)) this.host.took(item.link.appRef)
  }
  private readonly setGfs = (next: any[]) => {
    const before = new Set(this.refs.pendingGfsDeepLinksRef.current)
    this.refs.pendingGfsDeepLinksRef.current = next
    for (const item of next) if (!before.has(item)) this.host.took(item.uri)
  }
  private readonly resetApps = () => {
    this.appGeneration += 1
    this.setApps([])
  }
  private readonly setBarrier = (next: any) => {
    this.barrier = next
    this.published()
  }
  private readonly again = (next: (tick: number) => number) => {
    this.tick = next(this.tick)
    this.published()
  }
  private readonly nothing = () => undefined
  /** Something of what the hooks read has changed: they run again once what goes on now is over. */
  published() {
    // `useGfsDeepLinkInbox` lists its links again for whoever signs in.
    const { authenticatedPrincipalIdentity: principal } = this.host.vm()
    if (principal && principal !== this.principal) void this.listedGfs()
    this.principal = principal
    if (this.waiting) return
    this.waiting = true
    queueMicrotask(() => {
      this.waiting = false
      this.render()
    })
  }
  private render() {
    const effects: Array<() => void> = []
    const vm = {
      ...this.host.vm(),
      isNavigationIntentCurrent: this.stays,
      navigationIntentSequence: 0,
    }
    hosts.run(this, () => {
      rendering = { slots: this.slots, at: 0, effects }
      this.hooks.subscribe({
        vm,
        refs: this.refs,
        setSessionInvalidation: this.setBarrier,
        setSessionInvalidationReadFailed: this.nothing,
        setActiveGfsDeepLink: this.nothing,
        resetSandboxUiDeepLinkSession: this.resetApps,
        setPendingGfsDeepLinkState: this.setGfs,
      })
      this.hooks.replay({
        vm,
        refs: this.refs,
        sessionInvalidation: this.barrier,
        sessionInvalidationRetryTick: this.tick,
        setSessionInvalidation: this.setBarrier,
        setSessionInvalidationReadFailed: this.nothing,
        setSessionInvalidationRetryTick: this.again,
        setPendingSandboxUiDeepLinkState: this.setApps,
        enqueueGfsDeepLink: this.gfsLink,
      })
      rendering = null
      effects.forEach(run => run())
    })
  }
  private readonly stays = () => true
}
