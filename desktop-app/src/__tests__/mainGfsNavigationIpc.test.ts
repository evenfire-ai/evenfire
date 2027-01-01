import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  buildDesktopSetupDeepLink,
  buildGfsResourceDeepLink,
  buildSandboxUiDeepLink,
  parseSandboxUiDeepLink,
} from '@clerum/desktop-app-links'
import type { SessionExitInProgress } from '../sessionExit.js'

type MainEvent = {
  senderFrame: { url: string }
  sender: unknown
  returnValue?: unknown
}
type SyncHandler = (event: MainEvent) => void

const harness = vi.hoisted(() => {
  const state = {
    onHandlers: new Map<string, SyncHandler>(),
    handleHandlers: new Map<string, (event: MainEvent) => unknown>(),
    appListeners: new Map<string, (...args: unknown[]) => void>(),
    windows: [] as Array<Record<string, any>>,
    readyResolver: null as null | (() => void),
    initialize: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn(async (_reason?: string) => ({ sessionGeneration: 7, savedTokenLeft: false })),
    userId: null as string | null,
    sessionGeneration: 0,
    invalidateSandboxUiSession: null as null | ((cause?: { setupToken: string }) => void),
    beginSessionExit: null as null | (() => SessionExitInProgress),
    sessionRenewalChanged: null as null | ((state: string) => void),
    parseSandboxUiDeepLink: vi.fn(() => null),
    parseGfsResourceDeepLink: vi.fn(),
    registeredLogout: null as null | (() => Promise<unknown>),
    createWindow: null as null | ((options?: Record<string, unknown>) => Record<string, any>),
  }
  state.createWindow = (options: Record<string, unknown> = {}) => {
    const window = {
      options,
      webContents: {
        id: 41,
        mainFrame: { frameToken: 'document-1' },
        on: vi.fn(),
        isDestroyed: vi.fn(() => false),
        isLoadingMainFrame: vi.fn(() => false),
        reload: vi.fn(),
        getURL: vi.fn(() => 'file:///app/ui-dist/index.html'),
        send: vi.fn(),
        setWindowOpenHandler: vi.fn(),
        loadFile: vi.fn().mockResolvedValue(undefined),
        loadURL: vi.fn().mockResolvedValue(undefined),
      },
      loadFile: vi.fn().mockResolvedValue(undefined),
      loadURL: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(),
      once: vi.fn(),
      isDestroyed: vi.fn(() => false),
      isVisible: vi.fn(() => true),
      isMinimized: vi.fn(() => false),
      isMaximized: vi.fn(() => false),
      isFullScreen: vi.fn(() => false),
      isFocused: vi.fn(() => true),
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      maximize: vi.fn(),
      setTitle: vi.fn(),
      getTitle: vi.fn(() => 'Evenfire'),
      destroy: vi.fn(),
    }
    state.windows.push(window)
    return window
  }
  return state
})

vi.mock('electron', () => ({
  BrowserWindow: class {
    constructor(options?: Record<string, unknown>) {
      return harness.createWindow?.(options)
    }
    static getAllWindows() {
      return harness.windows
    }
    static fromWebContents(sender: unknown) {
      return harness.windows.find(window => window.webContents === sender) ?? null
    }
  },
  app: {
    getAppPath: () => '/Applications/Evenfire.app/Contents/Resources/app.asar',
    dock: undefined,
    isPackaged: false,
    isReady: () => true,
    setName: vi.fn(),
    setAppUserModelId: vi.fn(),
    setAsDefaultProtocolClient: vi.fn(),
    requestSingleInstanceLock: () => true,
    whenReady: () =>
      new Promise<void>(resolve => {
        harness.readyResolver = resolve
      }),
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      harness.appListeners.set(event, listener)
    }),
    quit: vi.fn(),
    exit: vi.fn(),
  },
  ipcMain: {
    on: vi.fn((channel: string, handler: SyncHandler) => {
      harness.onHandlers.set(channel, handler)
    }),
    handle: vi.fn((channel: string, handler: (event: MainEvent) => unknown) => {
      harness.handleHandlers.set(channel, handler)
    }),
    removeHandler: vi.fn(),
  },
  nativeTheme: { shouldUseDarkColors: false, on: vi.fn() },
  // main.ts installs the file-host request guard on the default session.
  session: { defaultSession: { webRequest: { onBeforeRequest: vi.fn() } } },
  powerMonitor: { on: vi.fn() },
  Notification: vi.fn(),
  clipboard: { writeText: vi.fn() },
  dialog: { showSaveDialog: vi.fn() },
}))

vi.mock('../appService.js', () => ({
  AppService: class {
    constructor(options?: {
      onSandboxUiSessionInvalidated?: (cause?: { setupToken: string }) => void
      beginSessionExit?: () => SessionExitInProgress
      onSessionRenewalChanged?: (state: string) => void
    }) {
      harness.invalidateSandboxUiSession = options?.onSandboxUiSessionInvalidated ?? null
      harness.beginSessionExit = options?.beginSessionExit ?? null
      harness.sessionRenewalChanged = options?.onSessionRenewalChanged ?? null
    }
    initialize = harness.initialize
    logout = harness.logout
    getSessionGeneration = () => harness.sessionGeneration
    getCachedUserId = () => harness.userId
  },
}))
vi.mock('../config.js', () => ({
  config: { appName: 'Evenfire', externalRestApiBaseUrl: '', rpcProxyBaseUrl: '' },
  getActiveEnvKey: vi.fn(() => 'test'),
  getDesktopRuntimeConfigState: vi.fn(() => ({ storagePath: '' })),
  hydrateDesktopRuntimeConfig: vi.fn(),
}))
vi.mock('../desktopTextContextMenu.js', () => ({ installDesktopTextContextMenus: vi.fn() }))
vi.mock('../devIsolation.js', () => ({
  resolveDevIsolation: vi.fn(() => ({ mode: 'shared' })),
  devIsolationRuntimePolicy: vi.fn(() => ({
    appName: null,
    pinWindowTitle: false,
    acceptDeepLinks: true,
    registerOsProtocols: false,
  })),
  formatDevIsolationLogLine: vi.fn(),
  publicDevIsolationRecord: vi.fn(),
  verifyDevIsolationRuntime: vi.fn(() => ({ ok: true })),
}))
vi.mock('../ipc.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../ipc.js')>()
  return {
    ...actual,
    registerIpcHandlers: vi.fn((_service, logout: () => Promise<unknown>) => {
      harness.registeredLogout = logout
    }),
  }
})
vi.mock('../mainWindowReadiness.js', () => ({ wireMainWindowRendererReadiness: vi.fn() }))
vi.mock('../pluginSdkRuntime.js', () => ({ initPluginSdkRuntime: vi.fn() }))
vi.mock('../protocolLaunchArgs.js', async importOriginal => {
  const original = await importOriginal<typeof import('../protocolLaunchArgs.js')>()
  return { ...original, shouldRegisterOsProtocols: vi.fn(() => false) }
})
// Passthrough spy: every test keeps the real resource parser; the spy only witnesses which raw
// URLs main routed to the resource handler.
vi.mock('@clerum/desktop-app-links', async importOriginal => {
  const actual = await importOriginal<typeof import('@clerum/desktop-app-links')>()
  harness.parseGfsResourceDeepLink.mockImplementation(actual.parseGfsResourceDeepLink)
  return { ...actual, parseGfsResourceDeepLink: harness.parseGfsResourceDeepLink }
})
vi.mock('../sandboxUiDeepLinks.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../sandboxUiDeepLinks.js')>()
  return { ...actual, parseSandboxUiDeepLink: harness.parseSandboxUiDeepLink }
})
vi.mock('../sandboxUiSessionRefresh.js', () => ({ notifySandboxUiHostResumed: vi.fn() }))
vi.mock('../shortcutRouter.js', () => ({ wireHostDesktopShortcutRouting: vi.fn() }))
vi.mock('../systemIcon.js', () => ({
  installAdaptiveSystemIcon: vi.fn(),
  resolveSystemIconPath: vi.fn(() => 'icon.png'),
}))
vi.mock('../clerumDeepLink.js', () => ({
  routeClerumOauthCompleted: vi.fn(() => ({ kind: 'ignore' })),
}))

function ipcEvent(sender: unknown, url = 'file:///app/index.html'): MainEvent {
  return { senderFrame: { url, frameToken: 'document-1' }, sender }
}

type WillNavigate = (event: { preventDefault: () => void }, url: string) => void

function willNavigateListener(window: Record<string, any> | undefined): WillNavigate {
  const calls = (window?.webContents.on.mock.calls ?? []) as Array<[string, WillNavigate]>
  const registered = calls.filter(([event]) => event === 'will-navigate')
  if (registered.length !== 1) {
    throw new Error(`main.ts registered ${registered.length} will-navigate listeners`)
  }
  return registered[0]![1]
}

function navigationIsBlocked(listener: WillNavigate, url: string): boolean {
  const preventDefault = vi.fn()
  listener({ preventDefault }, url)
  return preventDefault.mock.calls.length > 0
}

async function importMainWithFreshHarness(): Promise<void> {
  vi.resetModules()
  harness.windows.length = 0
  harness.appListeners.clear()
  harness.onHandlers.clear()
  harness.handleHandlers.clear()
  harness.readyResolver = null
  harness.registeredLogout = null
  harness.sessionGeneration = 0
  await import('../main.js')
  harness.readyResolver?.()
  await vi.waitFor(() => {
    expect(harness.registeredLogout).toBeTypeOf('function')
    expect(harness.windows).toHaveLength(1)
  })
}

function registeredHandler<T extends (...args: never[]) => unknown>(
  handlers: Map<string, T>,
  channel: string
): T {
  const handler = handlers.get(channel)
  if (!handler) throw new Error(`Missing composed IPC handler: ${channel}`)
  return handler
}

const originalRendererUrl = process.env.EVENFIRE_RENDERER_URL

describe('main.ts GFS navigation-generation composition', () => {
  afterAll(() => {
    if (originalRendererUrl === undefined) delete process.env.EVENFIRE_RENDERER_URL
    else process.env.EVENFIRE_RENDERER_URL = originalRendererUrl
  })

  beforeAll(async () => {
    delete process.env.EVENFIRE_RENDERER_URL
    await import('../main.js')
    harness.readyResolver?.()
    await vi.waitFor(() => {
      expect(harness.registeredLogout).toBeTypeOf('function')
      expect(harness.windows).toHaveLength(1)
    })
  })

  it('installs the file-host request guard on the default session before the main window loads', async () => {
    const { session } = await import('electron')
    const onBeforeRequest = vi.mocked(session.defaultSession.webRequest.onBeforeRequest)
    const mainWindow = harness.windows[0]
    await vi.waitFor(() => expect(mainWindow?.loadFile).toHaveBeenCalled())

    expect(onBeforeRequest).toHaveBeenCalledTimes(1)
    const [filter, listener] = onBeforeRequest.mock.calls[0] as unknown as [
      { urls: string[] },
      (details: { url: string }, callback: (response: { cancel: boolean }) => void) => void,
    ]
    expect(filter).toEqual({ urls: ['file://*/*'] })
    expect(onBeforeRequest.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(mainWindow!.loadFile).mock.invocationCallOrder[0]!
    )
    const decide = (url: string) => {
      const callback = vi.fn()
      listener({ url }, callback)
      return callback.mock.calls[0]?.[0]
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    expect(decide('file://unc-probe-host.invalid/share/x.png')).toEqual({ cancel: true })
    expect(decide('file:///app/ui-dist/assets/index.js')).toEqual({ cancel: false })
    expect(warn).toHaveBeenCalledWith(
      '[Desktop] Blocked a renderer request to a file: URL with a host'
    )
    warn.mockRestore()
  })

  it('keeps the frameless custom chrome square on Linux only', () => {
    expect(harness.windows[0]?.options).toEqual(
      expect.objectContaining({
        frame: false,
        roundedCorners: process.platform !== 'linux',
      })
    )
  })

  it('blocks every renderer navigation of the packaged main window, even to its own URL', async () => {
    const mainWindow = harness.windows[0]
    const listener = willNavigateListener(mainWindow)
    const currentUrl = mainWindow?.webContents.getURL() as string
    // Witness that this is the packaged window: it loaded the bundled renderer
    // from disk, not a dev server.
    await vi.waitFor(() =>
      expect(mainWindow?.loadFile).toHaveBeenCalledWith(
        expect.stringMatching(/[\\/]ui-dist[\\/]index\.html$/)
      )
    )
    expect(mainWindow?.loadURL).not.toHaveBeenCalled()

    // An `<a href="">` in chat navigates to exactly the current document URL.
    expect(navigationIsBlocked(listener, currentUrl)).toBe(true)
    expect(navigationIsBlocked(listener, 'file:///app/ui-dist/other.html')).toBe(true)
    expect(navigationIsBlocked(listener, 'https://example.com/')).toBe(true)
  })

  it('returns null for denied sync IPC without changing the generation', () => {
    const mainWindow = harness.windows[0]
    const ownContents = mainWindow?.webContents
    if (!ownContents) throw new Error('main.ts did not create the owning BrowserWindow')
    const getGeneration = registeredHandler(harness.onHandlers, 'gfs:getUserNavigationGeneration')
    const advanceGeneration = registeredHandler(
      harness.onHandlers,
      'gfs:advanceUserNavigationGeneration'
    )

    for (const denied of [
      ipcEvent({ id: 42 }, 'https://untrusted.example/'),
      ipcEvent({ id: 42 }),
    ]) {
      expect(() => getGeneration(denied)).not.toThrow()
      expect(denied.returnValue).toBeNull()
    }
    for (const denied of [
      ipcEvent({ id: 42 }, 'https://untrusted.example/'),
      ipcEvent({ id: 42 }),
    ]) {
      expect(() => advanceGeneration(denied)).not.toThrow()
      expect(denied.returnValue).toBeNull()
    }

    const ownerEvent = ipcEvent(ownContents)
    getGeneration(ownerEvent)
    expect(ownerEvent.returnValue).toBe(0)
  })

  it('composes generation stamping, the logout routes and the purge of a session through the real main router', async () => {
    const mainWindow = harness.windows[0]
    const ownContents = mainWindow?.webContents
    if (!ownContents) throw new Error('main.ts did not create the owning BrowserWindow')
    const getGeneration = registeredHandler(harness.onHandlers, 'gfs:getUserNavigationGeneration')
    const advanceGeneration = registeredHandler(
      harness.onHandlers,
      'gfs:advanceUserNavigationGeneration'
    )
    const listPending = registeredHandler(harness.handleHandlers, 'gfs:listPendingDeepLinks') as (
      event: MainEvent
    ) => { links: unknown[] }

    const ownerEvent = ipcEvent(ownContents)
    getGeneration(ownerEvent)
    expect(ownerEvent.returnValue).toBe(0)
    const advanceEvent = ipcEvent(ownContents)
    advanceGeneration(advanceEvent)
    expect(advanceEvent.returnValue).toBe(1)

    const openUrl = harness.appListeners.get('open-url')
    if (!openUrl) throw new Error('main.ts did not register the OS deep-link route')
    const uri = 'gfs://main/0123456789abcdef0123456789abcdef'
    openUrl({ preventDefault: vi.fn() }, buildGfsResourceDeepLink(uri))
    expect(listPending(ipcEvent(ownContents)).links).toEqual([
      { id: 1, uri, userNavigationGenerationAtActivation: 1 },
    ])

    openUrl({ preventDefault: vi.fn() }, 'evenfire://logout')
    expect(harness.logout.mock.calls).toEqual([['password_updated']])
    await harness.registeredLogout?.()
    expect(harness.logout.mock.calls).toEqual([['password_updated'], ['logout']])
    // A logout with nobody signed in takes no links: only the service knows, and it says so apart.
    expect(listPending(ipcEvent(ownContents)).links).toHaveLength(1)
    harness.invalidateSandboxUiSession?.()
    expect(listPending(ipcEvent(ownContents)).links).toEqual([])
  })

  it('announces an exit to the window, holds its links and replaces it once the exit ends', () => {
    const ownContents = harness.windows[0]?.webContents
    if (!ownContents) throw new Error('main.ts did not create the owning BrowserWindow')
    if (!harness.beginSessionExit) throw new Error('main.ts did not pass beginSessionExit')
    const openUrl = harness.appListeners.get('open-url')!
    const link = buildGfsResourceDeepLink('gfs://main/0123456789abcdef0123456789abcdef')
    const sent = () => ownContents.send.mock.calls.map(([channel, payload]) => [channel, payload])
    const lastExit = () =>
      registeredHandler(harness.handleHandlers, 'auth:getLastSessionExit')(ipcEvent(ownContents))
    ownContents.send.mockClear()

    const calledOff = harness.beginSessionExit()
    openUrl({ preventDefault: vi.fn() }, link)
    expect(sent()).toEqual([['auth:signingOut', true]])
    calledOff.calledOff()
    expect(sent().slice(1)).toEqual([
      ['auth:signingOut', false],
      ['gfs:deepLink', expect.objectContaining({ uri: expect.any(String) })],
    ])
    expect(ownContents.reload).not.toHaveBeenCalled()
    expect(lastExit()).toBeNull()

    const exit = {
      reason: 'expired',
      email: 'ana@example.test',
      environment: 'Acme',
      savedTokenLeft: false,
    } as const
    harness.beginSessionExit().ended(exit, [])
    expect(ownContents.reload).toHaveBeenCalledOnce()
    expect(lastExit()).toEqual(exit)
    harness.userId = 'bea'
    expect(lastExit()).toBeNull()
    harness.userId = null
    harness.invalidateSandboxUiSession?.()
  })

  it('tells the main window each change of the session renewal, and nothing about the token', () => {
    const ownContents = harness.windows[0]?.webContents
    if (!ownContents) throw new Error('main.ts did not create the owning BrowserWindow')
    ownContents.send.mockClear()

    harness.sessionRenewalChanged?.('unrenewed')

    expect(ownContents.send.mock.calls).toEqual([['auth:sessionRenewal', 'unrenewed']])
  })

  it('lets invalid App and resource protocol links reach main without any window or renderer effect', () => {
    const mainWindow = harness.windows[0]
    const ownContents = mainWindow?.webContents
    if (!mainWindow || !ownContents)
      throw new Error('main.ts did not create the owning BrowserWindow')
    const openUrl = harness.appListeners.get('open-url')
    if (!openUrl) throw new Error('main.ts did not register the OS deep-link route')
    const listAppLinks = registeredHandler(
      harness.handleHandlers,
      'sandboxUi:listPendingDeepLinks'
    ) as (event: MainEvent) => { links: unknown[] }
    const listGfsLinks = registeredHandler(harness.handleHandlers, 'gfs:listPendingDeepLinks') as (
      event: MainEvent
    ) => { links: unknown[] }
    const invalidAppLinks = [
      'evenfire://app/sandbox-recipes/task-board/',
      'evenfire://app/sandbox-recipes/task-board?path=%2Fsafe%2F..%2Fadmin',
      'evenfire://app/sandbox-recipes/task-board?team=other%2Fteam',
      'evenfire://app:444/sandbox-recipes/task-board',
    ]
    const invalidResourceLinks = [
      'evenfire://files',
      'evenfire://files?uri=gfs%3A%2F%2Fmain%2Fshort',
    ]
    const appBefore = listAppLinks(ipcEvent(ownContents)).links
    const gfsBefore = listGfsLinks(ipcEvent(ownContents)).links
    ownContents.send.mockClear()
    mainWindow.focus.mockClear()
    mainWindow.show.mockClear()
    harness.parseSandboxUiDeepLink.mockClear()
    harness.parseSandboxUiDeepLink.mockImplementation(parseSandboxUiDeepLink)
    harness.parseGfsResourceDeepLink.mockClear()

    try {
      for (const rawUrl of [...invalidAppLinks, ...invalidResourceLinks]) {
        openUrl({ preventDefault: vi.fn() }, rawUrl)
      }

      expect(harness.parseSandboxUiDeepLink.mock.calls.map(([rawUrl]) => rawUrl)).toEqual(
        invalidAppLinks
      )
      expect(harness.parseGfsResourceDeepLink.mock.calls.map(([rawUrl]) => rawUrl)).toEqual(
        invalidResourceLinks
      )
      const deepLinkSends = ownContents.send.mock.calls.filter(
        ([channel]) => channel === 'sandboxUi:deepLink' || channel === 'gfs:deepLink'
      )
      expect(deepLinkSends).toEqual([])
      expect(harness.windows).toHaveLength(1)
      expect(mainWindow.focus).not.toHaveBeenCalled()
      expect(mainWindow.show).not.toHaveBeenCalled()
      expect(listAppLinks(ipcEvent(ownContents)).links).toEqual(appBefore)
      expect(listGfsLinks(ipcEvent(ownContents)).links).toEqual(gfsBefore)
    } finally {
      harness.parseSandboxUiDeepLink.mockReturnValue(null)
    }
  })

  it('keeps post-invalidation App and resource links above the main queue reset floors', () => {
    const mainWindow = harness.windows[0]
    const ownContents = mainWindow?.webContents
    if (!ownContents) throw new Error('main.ts did not create the owning BrowserWindow')
    const listAppLinks = registeredHandler(
      harness.handleHandlers,
      'sandboxUi:listPendingDeepLinks'
    ) as (event: MainEvent) => { links: Array<Record<string, unknown>> }
    const listGfsLinks = registeredHandler(harness.handleHandlers, 'gfs:listPendingDeepLinks') as (
      event: MainEvent
    ) => { links: Array<Record<string, unknown>> }
    const appLink = buildSandboxUiDeepLink({ recipeNs: 'ns', recipeName: 'app', path: '/inbox' })
    const resourceUri = 'gfs://main/0123456789abcdef0123456789abcdef'
    expect(parseSandboxUiDeepLink(appLink)).toBeTruthy()
    ownContents.send.mockClear()
    const openUrl = harness.appListeners.get('open-url')
    if (!openUrl) throw new Error('main.ts did not register the OS deep-link route')

    harness.parseSandboxUiDeepLink.mockReturnValue(parseSandboxUiDeepLink(appLink))
    openUrl({ preventDefault: vi.fn() }, appLink)
    harness.parseSandboxUiDeepLink.mockReturnValue(null)
    openUrl({ preventDefault: vi.fn() }, buildGfsResourceDeepLink(resourceUri))
    const priorApp = listAppLinks(ipcEvent(ownContents)).links[0]
    const priorGfs = listGfsLinks(ipcEvent(ownContents)).links[0]
    expect({ priorApp, priorGfs }).toEqual(
      expect.objectContaining({ priorApp: expect.anything(), priorGfs: expect.anything() })
    )

    harness.sessionGeneration = 23
    harness.invalidateSandboxUiSession?.()

    expect(listAppLinks(ipcEvent(ownContents)).links).toEqual([])
    expect(listGfsLinks(ipcEvent(ownContents)).links).toEqual([])
    const invalidation = ownContents.send.mock.calls
      .filter(([channel]) => channel === 'sandboxUi:sessionInvalidated')
      .at(-1)
    const reset = invalidation?.[1] as
      | {
          sessionGeneration: number
          appDeepLinkMinimumId: number
          gfsDeepLinkMinimumId: number
        }
      | undefined
    expect(reset).toEqual({
      sessionGeneration: 23,
      appDeepLinkMinimumId: Number(priorApp.id) + 1,
      gfsDeepLinkMinimumId: Number(priorGfs.id) + 1,
    })

    const postInvalidationAppUrl = buildSandboxUiDeepLink({
      recipeNs: 'ns',
      recipeName: 'after',
      path: '/after',
    })
    harness.parseSandboxUiDeepLink.mockReturnValue(parseSandboxUiDeepLink(postInvalidationAppUrl))
    openUrl({ preventDefault: vi.fn() }, postInvalidationAppUrl)
    harness.parseSandboxUiDeepLink.mockReturnValue(null)
    openUrl({ preventDefault: vi.fn() }, buildGfsResourceDeepLink(resourceUri))
    const postApp = listAppLinks(ipcEvent(ownContents)).links
    const postGfs = listGfsLinks(ipcEvent(ownContents)).links
    expect(postApp).toHaveLength(1)
    expect(postGfs).toHaveLength(1)
    expect(postApp[0]?.id).toBe(reset?.appDeepLinkMinimumId)
    expect(postApp[0]).toMatchObject({ userNavigationGenerationAtActivation: 1 })
    expect(postGfs[0]?.id).toBe(reset?.gfsDeepLinkMinimumId)
  })
  it.each(['sandboxUi', 'gfs'] as const)(
    'atomically guards %s exact-ID retirement with current session and navigation authority',
    family => {
      const ownContents = harness.windows[0]?.webContents
      if (!ownContents) throw new Error('main.ts did not create the owning BrowserWindow')
      const owner = ipcEvent(ownContents)
      const list = registeredHandler(harness.handleHandlers, family + ':listPendingDeepLinks') as (
        event: MainEvent
      ) => { links: Array<{ id: number }> }
      const clear = registeredHandler(harness.handleHandlers, family + ':clearPendingDeepLinks')
      const acknowledge = registeredHandler(
        harness.handleHandlers,
        family + ':acknowledgeDeepLink'
      ) as (event: MainEvent, payload: unknown) => unknown
      const navigation = registeredHandler(harness.onHandlers, 'gfs:getUserNavigationGeneration')
      const advance = registeredHandler(harness.onHandlers, 'gfs:advanceUserNavigationGeneration')
      const openUrl = harness.appListeners.get('open-url')
      if (!openUrl) throw new Error('main.ts did not register protocol routing')
      const enqueue = (suffix: string) => {
        harness.parseSandboxUiDeepLink.mockImplementation(parseSandboxUiDeepLink)
        const url =
          family === 'sandboxUi'
            ? buildSandboxUiDeepLink({ recipeNs: 'ns', recipeName: 'guarded', path: '/' + suffix })
            : buildGfsResourceDeepLink('gfs://main/' + (suffix === 'first' ? 'a' : 'b').repeat(32))
        openUrl({ preventDefault: vi.fn() }, url)
      }

      clear(owner)
      enqueue('first')
      enqueue('second')
      const links = list(owner).links
      expect(links).toHaveLength(2)
      const id = links[0]!.id
      const otherId = links[1]!.id
      const event = ipcEvent(ownContents)
      navigation(event)
      const userNavigationGeneration = event.returnValue as number
      harness.sessionGeneration = 40
      const authority = { sessionGeneration: 40, userNavigationGeneration }

      for (const invalid of [
        undefined,
        null,
        {},
        [],
        { ...authority, sessionGeneration: -1 },
        { ...authority, userNavigationGeneration: 0.5 },
        { ...authority, sessionGeneration: Number.MAX_SAFE_INTEGER + 1 },
      ]) {
        expect(() => acknowledge(owner, { id, authority: invalid })).toThrow()
        expect(list(owner).links).toEqual(links)
      }
      for (const denied of [
        ipcEvent(ownContents, 'https://untrusted.example/'),
        ipcEvent({ id: 99 }),
      ]) {
        expect(() => acknowledge(denied, { id, authority })).toThrow()
        expect(list(owner).links).toEqual(links)
      }
      expect(acknowledge(owner, { id: Number.MAX_SAFE_INTEGER, authority })).toBe(false)
      harness.sessionGeneration = 41
      expect(acknowledge(owner, { id, authority })).toBe(false)
      expect(list(owner).links).toEqual(links)
      harness.sessionGeneration = 40
      advance(ipcEvent(ownContents))
      expect(acknowledge(owner, { id, authority })).toBe(false)
      expect(list(owner).links).toEqual(links)

      navigation(event)
      const currentAuthority = {
        ...authority,
        userNavigationGeneration: event.returnValue as number,
      }
      expect(acknowledge(owner, { id, authority: currentAuthority })).toBe(true)
      expect(list(owner).links.map(link => link.id)).toEqual([otherId])
      expect(acknowledge(owner, { id, authority: currentAuthority })).toBe(false)
      harness.sessionGeneration = 41
      expect(acknowledge(owner, { id: otherId, authority: currentAuthority })).toBe(false)
      expect(list(owner).links.map(link => link.id)).toEqual([otherId])
      expect(acknowledge(owner, { id: otherId })).toBeUndefined()
      expect(list(owner).links).toEqual([])
      harness.sessionGeneration = 0
    }
  )

  it('retains a cold-start OS resource link until renderer readiness', async () => {
    vi.resetModules()
    harness.windows.length = 0
    harness.appListeners.clear()
    harness.onHandlers.clear()
    harness.handleHandlers.clear()
    harness.readyResolver = null
    harness.sessionGeneration = 0
    const uri = 'gfs://main/abcdef0123456789abcdef0123456789'
    const protocolUrl = buildGfsResourceDeepLink(uri)
    const originalArgv = process.argv
    process.argv = [...originalArgv, protocolUrl]

    try {
      await import('../main.js')
      harness.readyResolver?.()
      await vi.waitFor(() => {
        expect(harness.registeredLogout).toBeTypeOf('function')
        expect(harness.windows).toHaveLength(1)
      })
      const ownContents = harness.windows[0]?.webContents
      if (!ownContents) throw new Error('cold startup did not create its main BrowserWindow')
      const rendererReady = registeredHandler(harness.handleHandlers, 'app:rendererReady')
      await rendererReady(ipcEvent(ownContents))

      const list = registeredHandler(harness.handleHandlers, 'gfs:listPendingDeepLinks') as (
        event: MainEvent
      ) => { links: Array<{ id: number; uri: string }> }
      expect(list(ipcEvent(ownContents)).links).toEqual([
        { id: 1, uri, userNavigationGenerationAtActivation: 0 },
      ])
      expect(
        ownContents.send.mock.calls.filter(([channel]) => channel === 'gfs:deepLink')
      ).toHaveLength(1)
    } finally {
      process.argv = originalArgv
    }
  })

  it('retains a cold-start App link until renderer readiness', async () => {
    vi.resetModules()
    harness.windows.length = 0
    harness.appListeners.clear()
    harness.onHandlers.clear()
    harness.handleHandlers.clear()
    harness.readyResolver = null
    harness.sessionGeneration = 0
    harness.parseSandboxUiDeepLink.mockImplementation(parseSandboxUiDeepLink)
    const protocolUrl = buildSandboxUiDeepLink({
      recipeNs: 'sandbox-recipes',
      recipeName: 'task-board',
      path: '/tasks/42',
    })
    const originalArgv = process.argv
    process.argv = [...originalArgv, protocolUrl]

    try {
      await import('../main.js')
      harness.readyResolver?.()
      await vi.waitFor(() => {
        expect(harness.registeredLogout).toBeTypeOf('function')
        expect(harness.windows).toHaveLength(1)
      })
      const ownContents = harness.windows[0]?.webContents
      if (!ownContents) throw new Error('cold startup did not create its main BrowserWindow')
      const rendererReady = registeredHandler(harness.handleHandlers, 'app:rendererReady')
      await rendererReady(ipcEvent(ownContents))

      const list = registeredHandler(harness.handleHandlers, 'sandboxUi:listPendingDeepLinks') as (
        event: MainEvent
      ) => {
        links: Array<{
          id: number
          appRef: string
          path: string
          userNavigationGenerationAtActivation: number
        }>
      }
      expect(list(ipcEvent(ownContents)).links).toEqual([
        {
          id: 1,
          appRef: 'sandbox-recipes/task-board',
          path: '/tasks/42',
          userNavigationGenerationAtActivation: 0,
        },
      ])
      expect(
        ownContents.send.mock.calls.filter(([channel]) => channel === 'sandboxUi:deepLink')
      ).toHaveLength(1)
    } finally {
      process.argv = originalArgv
      harness.parseSandboxUiDeepLink.mockReturnValue(null)
    }
  })

  it('warns with only the host when a pre-ready deep link overflows the pending queue', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await importMainWithFreshHarness()
      const openUrl = harness.appListeners.get('open-url')
      if (!openUrl) throw new Error('main.ts did not register the OS deep-link route')
      // main.ts relies on the router's default capacity of 20 pending links; one more evicts one.
      const links = Array.from({ length: 21 }, (_, index) =>
        buildDesktopSetupDeepLink({
          email: `user${index}@example.com`,
          authorizationToken: `SECRET123-${index}`,
        })
      )
      warn.mockClear()

      for (const link of links) openUrl({ preventDefault: vi.fn() }, link)

      const dropWarnings = warn.mock.calls.filter(
        ([message]) =>
          typeof message === 'string' && message.startsWith('[Desktop] Dropped a pending deep link')
      )
      expect(dropWarnings).toEqual([
        ['[Desktop] Dropped a pending deep link (queue full):', 'desktop-setup'],
      ])
      const loggedText = warn.mock.calls.flat().map(String).join('\n')
      expect(loggedText).not.toContain('SECRET123')
      for (const link of links) expect(loggedText).not.toContain(link)
    } finally {
      warn.mockRestore()
    }
  })

  it.each([
    ['the window is ready', true],
    ['the window is still starting', false],
  ])(
    'keeps the links that came after the setup link that moved the environment, when %s',
    async (_when, ready) => {
      await importMainWithFreshHarness()
      await vi.waitFor(() => expect(harness.windows).toHaveLength(1))
      harness.parseSandboxUiDeepLink.mockImplementation(parseSandboxUiDeepLink)
      const { webContents } = harness.windows[0]!
      const event = ipcEvent(webContents)
      const rendererReady = registeredHandler(harness.handleHandlers, 'app:rendererReady')
      if (ready) await rendererReady(event)
      const openUrl = harness.appListeners.get('open-url')!
      const open = (url: string) => openUrl({ preventDefault: vi.fn() }, url)
      const setup = (authorizationToken: string) =>
        buildDesktopSetupDeepLink({ email: 'user@example.test', authorizationToken })
      const app = buildSandboxUiDeepLink({ recipeNs: 'ns', recipeName: 'app', path: '/inbox' })
      const file = (digit: string) => buildGfsResourceDeepLink(`gfs://main/${digit.repeat(32)}`)
      const waiting = () => {
        const list = (channel: string) =>
          registeredHandler(harness.handleHandlers, channel)(event) as { links: { id: number }[] }
        return {
          apps: list('sandboxUi:listPendingDeepLinks').links.map(({ id }) => id),
          files: list('gfs:listPendingDeepLinks').links.map(({ id }) => id),
        }
      }

      open(app)
      open(file('1'))
      open(setup('synthetic-token-1'))
      open(app)
      open(file('2'))
      open(setup('synthetic-token-2'))
      open(file('3'))
      if (!ready) await rendererReady(event)
      expect(waiting()).toEqual({ apps: [1, 2], files: [1, 2, 3] })

      harness.invalidateSandboxUiSession?.({ setupToken: 'synthetic-token-1' })
      expect(waiting()).toEqual({ apps: [2], files: [2, 3] })
      expect(
        webContents.send.mock.calls.filter(
          ([channel]: [string]) => channel === 'sandboxUi:sessionInvalidated'
        )
      ).toEqual([
        [
          'sandboxUi:sessionInvalidated',
          { sessionGeneration: 0, appDeepLinkMinimumId: 2, gfsDeepLinkMinimumId: 2 },
        ],
      ])
      harness.invalidateSandboxUiSession?.({ setupToken: 'synthetic-token-2' })
      expect(waiting()).toEqual({ apps: [], files: [3] })
      // A setup whose link nobody saw arrive, and any other reason, leave none.
      harness.invalidateSandboxUiSession?.({ setupToken: 'typed-by-hand' })
      expect(waiting()).toEqual({ apps: [], files: [] })
    }
  )

  it('lets the dev renderer reload only its exact current URL', async () => {
    process.env.EVENFIRE_RENDERER_URL = '  http://127.0.0.1:5173  '
    try {
      await importMainWithFreshHarness()
      const mainWindow = harness.windows[0]
      await vi.waitFor(() =>
        expect(mainWindow?.loadURL).toHaveBeenCalledWith('http://127.0.0.1:5173')
      )
      const currentUrl = 'http://127.0.0.1:5173/'
      mainWindow?.webContents.getURL.mockReturnValue(currentUrl)
      const listener = willNavigateListener(mainWindow)

      expect(navigationIsBlocked(listener, currentUrl)).toBe(false)
      expect(navigationIsBlocked(listener, 'http://127.0.0.1:5173/settings')).toBe(true)
      expect(navigationIsBlocked(listener, 'http://127.0.0.1:5173/?tab=1')).toBe(true)
      expect(navigationIsBlocked(listener, 'file:///app/ui-dist/index.html')).toBe(true)
    } finally {
      delete process.env.EVENFIRE_RENDERER_URL
    }
  })
})
