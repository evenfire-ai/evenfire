import {
  DESKTOP_ENVIRONMENT_DEEP_LINK_HOST,
  DESKTOP_LOGIN_DEEP_LINK_HOST,
  DESKTOP_SETUP_DEEP_LINK_HOST,
  parseDesktopEnvironmentDeepLink,
  parseDesktopSetupDeepLink,
} from '@clerum/desktop-app-links'

type RendererTarget = {
  isDestroyed: () => boolean
  webContents: {
    send: (channel: string, payload?: unknown) => void
  }
}

/** Return values are ignored: each handler decides on its own whether the link has any effect. */
export type EvenfireDeepLinkHandler = (rawUrl: string) => void

type EvenfireDeepLinkRouterOptions<TWindow extends RendererTarget> = {
  appProtocol: string
  focusMainWindow: () => void
  getWindow: () => TWindow | null
  /**
   * Main's `desktop-login` handler (D8), a built-in route. The router calls it synchronously and
   * does nothing else with the link: no send, no focus, no queue, no log.
   */
  handleDesktopLoginLink: EvenfireDeepLinkHandler
  isRendererReady: () => boolean
  logout: () => Promise<unknown>
  maxPendingUrls?: number
  /** A desktop-setup link was received, with its token. Again when it leaves the queue of pending links. */
  onDesktopSetupLink?: (authorizationToken: string) => void
  /** Receives only the lowercased host of the evicted link, never the link itself. */
  onPendingUrlDropped?: (host: string) => void
  requestMainWindow: () => void
  /** Hosts resolved by the caller (e.g. `app`, `files`); keys are matched case-insensitively. */
  routes: Readonly<Record<string, EvenfireDeepLinkHandler>>
}

export type EvenfireDeepLinkRouter = {
  drainPending: () => void
  enqueuePending: (rawUrl: string) => void
  handle: (rawUrl: string) => void
}

const DEFAULT_MAX_PENDING_EVENFIRE_URLS = 20

export function createEvenfireDeepLinkRouter<TWindow extends RendererTarget>(
  options: EvenfireDeepLinkRouterOptions<TWindow>
): EvenfireDeepLinkRouter {
  const pendingEvenfireUrls: string[] = []
  const appProtocol = options.appProtocol.replace(/:$/, '').toLowerCase()
  const maxPendingUrls = options.maxPendingUrls ?? DEFAULT_MAX_PENDING_EVENFIRE_URLS

  const getReadyWindow = () => {
    const window = options.getWindow()
    if (!window || window.isDestroyed() || !options.isRendererReady()) return null
    return window
  }

  /**
   * The lower-cased host when `rawUrl` is an app-protocol URL; otherwise null. `handle` and
   * `enqueuePending` both classify through it, so they agree on every host in any letter case.
   */
  const appLinkHost = (rawUrl: string): string | null => {
    let parsed: URL
    try {
      parsed = new URL(rawUrl)
    } catch {
      // Not a URL, so no link this router serves: it is dropped, as before. It is not logged,
      // because the string may carry a code or a token (D18).
      return null
    }
    if (parsed.protocol !== `${appProtocol}:`) return null
    return parsed.hostname.toLowerCase()
  }

  const reportDroppedPendingUrl = (dropped: string | undefined): void => {
    if (!options.onPendingUrlDropped) return
    let host = 'unknown'
    try {
      host = new URL(dropped ?? '').hostname.toLowerCase()
    } catch {
      // Startup argv is enqueued unvalidated, so the evicted entry may not be a URL at all.
    }
    try {
      options.onPendingUrlDropped(host)
    } catch {
      // Reporting is best effort: a throwing reporter must not abort the startup enqueue loop
      // or the second-instance handoff that called enqueuePending.
    }
  }

  const enqueuePending = (rawUrl: string): void => {
    // A desktop-login link is never queued (D8, A3-31): it carries a code, and it would take the
    // slot of a queued setup link. The links main.ts queues are the ones the app was launched
    // with, and no attempt (kept in memory only) can be waiting for those.
    // So it is never evicted either, and `onPendingUrlDropped` never sees one.
    if (appLinkHost(rawUrl) === DESKTOP_LOGIN_DEEP_LINK_HOST) return
    if (pendingEvenfireUrls.includes(rawUrl)) return
    pendingEvenfireUrls.push(rawUrl)
    if (pendingEvenfireUrls.length > maxPendingUrls) {
      const dropped = pendingEvenfireUrls.shift()
      reportDroppedPendingUrl(dropped)
    }
  }

  const sendDesktopEnvironmentSetup = (rawUrl: string): void => {
    const target = parseDesktopEnvironmentDeepLink(rawUrl)
    if (!target) return
    const { externalRestApiBaseUrl, appName } = target

    const window = getReadyWindow()
    if (window) {
      options.focusMainWindow()
      window.webContents.send('auth:desktopEnvironmentSetup', {
        externalRestApiBaseUrl,
        appName,
      })
      return
    }

    enqueuePending(rawUrl)
    options.requestMainWindow()
  }

  const sendDesktopSetupToken = (rawUrl: string): void => {
    const target = parseDesktopSetupDeepLink(rawUrl)
    if (!target) return
    const { email, authorizationToken } = target
    options.onDesktopSetupLink?.(authorizationToken)

    const window = getReadyWindow()
    if (window) {
      options.focusMainWindow()
      window.webContents.send('auth:desktopSetupToken', { email, authorizationToken })
      return
    }

    enqueuePending(rawUrl)
    options.requestMainWindow()
  }

  const logout = (): void => {
    void options.logout().finally(() => {
      const window = options.getWindow()
      if (!window || window.isDestroyed()) return
      options.focusMainWindow()
      window.webContents.send('auth:externalLogout')
    })
  }

  // A Map, not an object lookup: a host such as `__proto__` must resolve to "no route" instead of
  // an inherited Object.prototype member, which would throw and abort the caller's forEach.
  const routes = new Map<string, EvenfireDeepLinkHandler>()
  const addRoute = (host: string, handler: EvenfireDeepLinkHandler): void => {
    const key = host.toLowerCase()
    if (routes.has(key)) {
      throw new Error(`Duplicate evenfire deep-link route for host "${key}"`)
    }
    routes.set(key, handler)
  }
  addRoute('logout', logout)
  addRoute(DESKTOP_ENVIRONMENT_DEEP_LINK_HOST, sendDesktopEnvironmentSetup)
  addRoute(DESKTOP_SETUP_DEEP_LINK_HOST, sendDesktopSetupToken)
  addRoute(DESKTOP_LOGIN_DEEP_LINK_HOST, options.handleDesktopLoginLink)
  for (const [host, handler] of Object.entries(options.routes)) {
    addRoute(host, handler)
  }

  const handle = (rawUrl: string): void => {
    const host = appLinkHost(rawUrl)
    if (host === null) return
    routes.get(host)?.(rawUrl)
  }

  const drainPending = (): void => {
    if (!options.isRendererReady()) return
    const pendingBatch = pendingEvenfireUrls.splice(0)
    pendingBatch.forEach(handle)
  }

  return {
    drainPending,
    enqueuePending,
    handle,
  }
}
