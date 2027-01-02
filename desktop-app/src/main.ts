import {
  BrowserWindow,
  IpcMainEvent,
  app,
  ipcMain,
  nativeTheme,
  powerMonitor,
  session,
} from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import {
  GFS_RESOURCE_DEEP_LINK_HOST,
  buildDesktopEnvironmentDeepLink,
  parseGfsResourceDeepLink,
} from '@clerum/desktop-app-links'
import { AppService } from './appService.js'
import { createDesktopLoginLinkHandler } from './browserSignIn.js'
import { routeClerumOauthCompleted } from './clerumDeepLink.js'
import {
  config,
  getActiveEnvKey,
  getDesktopRuntimeConfigState,
  hydrateDesktopRuntimeConfig,
} from './config.js'
import { installDesktopTextContextMenus } from './desktopTextContextMenu.js'
import {
  type DevIsolationPlan,
  devIsolationRuntimePolicy,
  formatDevIsolationLogLine,
  publicDevIsolationRecord,
  resolveDevIsolation,
  verifyDevIsolationRuntime,
} from './devIsolation.js'
import { createEvenfireDeepLinkRouter } from './evenfireDeepLinkRouter.js'
import { installFileHostRequestGuard } from './fileHostRequestGuard.js'
import {
  GfsResourceDeepLinkQueue,
  GfsUserNavigationGeneration,
} from './gfsResourceDeepLinkQueue.js'
import {
  type NextEnvironment,
  assertTrustedSender,
  frameTokenOf,
  registerDeepLinkAcknowledgmentHandlers,
  registerEditorIpcHandlers,
  registerGfsDeepLinkListHandler,
  registerIpcHandlers,
  senderFrameTokenOf,
} from './ipc.js'
import { mainWindowRoundedCorners } from './mainWindowChrome.js'
import { createMainWindowCoordinator, createRetryableInitializer } from './mainWindowCoordinator.js'
import { MainWindowDocument, type ReplaceableWindow } from './mainWindowDocument.js'
import { wireMainWindowNavigationGuard } from './mainWindowNavigationGuard.js'
import { wireMainWindowRendererReadiness } from './mainWindowReadiness.js'
import { McpOauthCompletionQueue } from './mcpOauthCompletionQueue.js'
import { initPluginSdkRuntime } from './pluginSdkRuntime.js'
import { collectInitialProtocolUrls, shouldRegisterOsProtocols } from './protocolLaunchArgs.js'
import { SandboxUiDeepLinkQueue } from './sandboxUiDeepLinkQueue.js'
import {
  CLERUM_OAUTH_PROTOCOL,
  SANDBOX_UI_DEEP_LINK_HOST,
  SANDBOX_UI_DEEP_LINK_PROTOCOL,
  parseSandboxUiDeepLink,
} from './sandboxUiDeepLinks.js'
import { notifySandboxUiHostResumed } from './sandboxUiSessionRefresh.js'
import { SessionExits } from './sessionExit.js'
import { wireHostDesktopShortcutRouting } from './shortcutRouter.js'
import { shownNotifications } from './shownNotifications.js'
import { installAdaptiveSystemIcon, resolveSystemIconPath } from './systemIcon.js'
import {
  TokenStore,
  closeTokenStoreAdmission,
  openTokenStoreAdmission,
  waitForTokenStoreOperations,
} from './tokenStore.js'

const EVENFIRE_APP_NAME = 'Evenfire'
const EVENFIRE_APP_ID = 'ai.evenfire.desktop'

/**
 * Dev isolation is opt-in and fail-closed. A launch that asked for an isolated
 * instance must never continue into the shared user profile or the machine-wide
 * OS protocol handler, so an unhonourable request aborts here — before
 * `registerCustomProtocols()` can touch the default handler.
 */
const devIsolation = resolveDevIsolation(process.env, process.argv, app.isPackaged)
if (devIsolation.mode === 'refused') {
  console.error(`[Desktop] Dev isolation refused: ${devIsolation.code}: ${devIsolation.message}`)
  process.exit(1)
}
const devIsolationPlan: DevIsolationPlan | null =
  devIsolation.mode === 'isolated' ? devIsolation.plan : null
const devIsolationPolicy = devIsolationRuntimePolicy(devIsolationPlan)

process.title = devIsolationPolicy.appName ?? EVENFIRE_APP_NAME
app.setName(devIsolationPolicy.appName ?? EVENFIRE_APP_NAME)
app.setAppUserModelId(EVENFIRE_APP_ID)

// Prevent crash on EPIPE when stdout/stderr pipe is broken (e.g., parent terminal closed)
process.stdout?.on?.('error', () => {})
process.stderr?.on?.('error', () => {})

let mainWindow: BrowserWindow | null = null
const mainWindowDocument = new MainWindowDocument()
const sandboxUiDeepLinkQueue = new SandboxUiDeepLinkQueue()
const sessionExits = new SessionExits({
  document: mainWindowDocument,
  onLeaving: () => {
    if (mainWindow && !mainWindow.isDestroyed()) tellWhetherItStays(mainWindow)
  },
  retire: () => shownNotifications.closeAll(),
})
/**
 * Where the links that came after each desktop-setup link begin, by the token of that link. A setup
 * may wait for the window to start and for its server, and a link that the user opens meanwhile is
 * for the environment that is being set up.
 */
const linksAfterSetup = new Map<string, { app: number; gfs: number }>()
const MAX_SETUPS_REMEMBERED = 20
const appService = new AppService({
  ...(devIsolationPlan
    ? { tokenStore: new TokenStore({ isolatedUserDataPath: devIsolationPlan.userDataDir }) }
    : {}),
  onSandboxUiSessionInvalidated: cause => {
    const later = cause && linksAfterSetup.get(cause.setupToken)
    const appDeepLinkMinimumId = sandboxUiDeepLinkQueue.clear(later?.app)
    const gfsDeepLinkMinimumId = gfsResourceDeepLinkQueue.clear(later?.gfs)
    mcpOauthCompletionQueue.clear()
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('sandboxUi:sessionInvalidated', {
        sessionGeneration: appService.getSessionGeneration(),
        appDeepLinkMinimumId,
        gfsDeepLinkMinimumId,
      })
    }
  },
  beginSessionExit: () => sessionExits.begin(),
  isWindowBeingReplaced: () => mainWindowDocument.isBeingReplaced(),
  onSessionRenewalChanged: state => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('auth:sessionRenewal', state)
    }
  },
  // C-1: the snapshot crosses as the service built it. With no window nothing is sent; the
  // snapshot stays in the service, where auth:getBrowserSignInState returns it (D13).
  onBrowserSignInChanged: snapshot => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('auth:browserSignInResult', snapshot)
    }
  },
  // An instance that routes no deep links never receives the `desktop-login` link (D16).
  browserSignInLinksAvailable: devIsolationPolicy.acceptDeepLinks,
})
const gfsResourceDeepLinkQueue = new GfsResourceDeepLinkQueue()
const gfsUserNavigationGeneration = new GfsUserNavigationGeneration()
/** Also a logout that a link to another environment asked for: the next window opens that link again. */
async function logoutFromWindow(next?: NextEnvironment): Promise<void> {
  if (!next) {
    await appService.logout('logout')
    return
  }
  const link = buildDesktopEnvironmentDeepLink({
    externalRestApiBaseUrl: next.externalRestApiBaseUrl,
    tenantName: next.appName || EVENFIRE_APP_NAME,
  })
  const leaving = appService.logout('environment_switch')
  // Before any link that comes during the logout: the next window takes the first and refuses the rest.
  evenfireDeepLinkRouter.enqueuePending(link)
  await leaving
}
registerDeepLinkAcknowledgmentHandlers(appService, () => mainWindow, {
  appQueue: sandboxUiDeepLinkQueue,
  gfsQueue: gfsResourceDeepLinkQueue,
  navigation: gfsUserNavigationGeneration,
})
// U5: deliver mcp-oauth completions to the renderer, or queue them when the
// renderer is not yet ready (cold start), draining after `app:rendererReady`.
const mcpOauthCompletionQueue = new McpOauthCompletionQueue(completion => {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindowDocument.isReady()) {
    mainWindow.webContents.send('rpc:mcpOauthCompleted', completion)
    return true
  }
  return false
})
let mainWindowLifecycleReady = false
let appWindowVisibilityWired = false
const appServiceInitializer = createRetryableInitializer(() => appService.initialize())
const DESKTOP_SETUP_PROTOCOL = SANDBOX_UI_DEEP_LINK_PROTOCOL.replace(/:$/, '')
const CLERUM_PROTOCOL = CLERUM_OAUTH_PROTOCOL.replace(/:$/, '')

function systemIconAssetsDirectory(): string {
  return app.isPackaged ? process.resourcesPath : path.join(__dirname, '../assets')
}

function wireAdaptiveSystemIcon(): void {
  installAdaptiveSystemIcon({
    assetsDirectory: systemIconAssetsDirectory(),
    getAllWindows: () => BrowserWindow.getAllWindows(),
    onThemeUpdated: listener => {
      nativeTheme.on('updated', listener)
    },
    onWindowCreated: listener => {
      app.on('browser-window-created', (_event, window) => listener(window))
    },
    platform: process.platform,
    setDockIcon: app.dock ? icon => app.dock?.setIcon(icon) : undefined,
    shouldUseDarkColors: () => nativeTheme.shouldUseDarkColors,
  })
}

/** True when the window is actually on-screen (not hidden/minimized). Drives the
 *  D.5b T4 nudge copy — `document.visibilityState` doesn't detect minimize on macOS. */
function isWindowVisible(win: BrowserWindow | null): boolean {
  return Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized())
}

/**
 * Chromium renderer focus is not the same thing as application focus: a
 * WebContentsView can own the active document while the Evenfire window still
 * owns the user's attention. Keep notification policy on the native Electron
 * window state instead of asking the parent renderer who currently owns DOM
 * focus.
 */
function isAppFocused(): boolean {
  return BrowserWindow.getAllWindows().some(win => !win.isDestroyed() && win.isFocused())
}

function windowState(win: BrowserWindow | null): { visible: boolean; focused: boolean } {
  return { visible: isWindowVisible(win), focused: isAppFocused() }
}

type WindowControlsState = { maximized: boolean; fullscreen: boolean }

function windowControlsState(win: BrowserWindow | null): WindowControlsState {
  return { maximized: Boolean(win?.isMaximized()), fullscreen: Boolean(win?.isFullScreen()) }
}

function emitWindowControlsState(win: BrowserWindow): void {
  if (win.isDestroyed()) return
  win.webContents.send('window:controlsState', windowControlsState(win))
}

/**
 * GAP-D1 (spec-v2 §4.5-4): after the OS sleeps/resumes (or the screen locks and
 * unlocks), open SSE sockets are typically dead but neither the tracker watchdog
 * nor the bridge reconnect has noticed yet. Broadcast a `system:resume` tick so
 * the renderer reconciles every chat with an in-flight task and re-attaches dead
 * streams — the 30s watchdog stays as a slower safety net. No payload: the
 * renderer decides which chats to reconcile from its own FSM. Registered once,
 * app-wide (not per-window); `send` is a no-op when the webContents is gone.
 * The sandbox UI session loop gets the same tick: a cookie that expired during
 * sleep is re-minted now instead of whenever its timer catches up.
 * The session is told first, and it only starts work: every other listener makes requests, and
 * they must find the renewal of an expired token already on its way.
 * The browser sign-in deadline is checked next (D12): a sleep may have kept its
 * timer from firing, and a throwing listener ahead of it would skip the check.
 */
function wirePowerMonitor(): void {
  const emit = () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('system:resume')
    }
  }
  const renewSession = () => appService.onWake()
  powerMonitor.on('resume', renewSession)
  powerMonitor.on('unlock-screen', renewSession)
  const checkBrowserSignInDeadline = () => appService.checkBrowserSignInDeadline()
  powerMonitor.on('resume', checkBrowserSignInDeadline)
  powerMonitor.on('unlock-screen', checkBrowserSignInDeadline)
  powerMonitor.on('resume', emit)
  powerMonitor.on('unlock-screen', emit)
  powerMonitor.on('resume', notifySandboxUiHostResumed)
  powerMonitor.on('unlock-screen', notifySandboxUiHostResumed)
}

/** Push native window state to the renderer on every visibility/focus change. */
function wireWindowVisibility(win: BrowserWindow): void {
  const emit = () => {
    if (win.isDestroyed()) return
    win.webContents.send('window:visibility', windowState(win))
  }
  win.on('show', emit)
  win.on('hide', emit)
  win.on('minimize', emit)
  win.on('restore', emit)
}

function wireWindowControls(win: BrowserWindow): void {
  const emit = () => emitWindowControlsState(win)
  win.on('maximize', emit)
  win.on('unmaximize', emit)
  win.on('enter-full-screen', emit)
  win.on('leave-full-screen', emit)
  win.on('restore', emit)
}

/**
 * App-level focus events are process-scoped. Register them once so closing and
 * recreating the main window cannot accumulate listeners that retain a
 * destroyed WebContents instance.
 */
function wireAppWindowVisibility(): void {
  if (appWindowVisibilityWired) return
  appWindowVisibilityWired = true
  const emit = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    mainWindow.webContents.send('window:visibility', windowState(mainWindow))
  }
  app.on('browser-window-focus', emit)
  app.on('browser-window-blur', emit)
}

ipcMain.handle('window:getVisibility', event => {
  // Same trusted-sender invariant as every handler in ipc.ts (defense in depth,
  // even for a read-only boolean getter).
  assertTrustedSender(event)
  return windowState(mainWindow)
})

ipcMain.handle('window:getControlsState', event => {
  assertTrustedSender(event)
  return windowControlsState(mainWindow)
})

ipcMain.handle('window:minimize', event => {
  assertTrustedSender(event)
  mainWindow?.minimize()
})

ipcMain.handle('window:toggleMaximize', event => {
  assertTrustedSender(event)
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (mainWindow.isFullScreen()) {
    mainWindow.setFullScreen(false)
  } else if (mainWindow.isMaximized()) {
    mainWindow.unmaximize()
  } else {
    mainWindow.maximize()
  }
  emitWindowControlsState(mainWindow)
})

ipcMain.handle('window:close', event => {
  assertTrustedSender(event)
  mainWindow?.close()
})

ipcMain.handle('app:rendererReady', event => {
  assertTrustedSender(event)
  if (!mainWindow || event.sender !== mainWindow.webContents) return
  if (!mainWindowDocument.onReady(senderFrameTokenOf(event))) return
  emitWindowControlsState(mainWindow)
  drainPendingMessages()
})

/** Does nothing until the window can receive them. */
function drainPendingMessages(): void {
  evenfireDeepLinkRouter.drainPending()
  // U5: flush mcp-oauth completions that arrived before the renderer installed
  // its listener (cold start). The onMcpOauthCompleted listener is registered by
  // useAppController's effect, which runs before App's rendererReady effect, so
  // it is guaranteed installed by the time this handshake fires.
  mcpOauthCompletionQueue.drain()
}

/**
 * Says whether an exit waits to take the document away, and gives the window what was held for the next
 * one if nothing does. Also after a refresh that the document refused: the exit that began before it may
 * have been called off while it was pending.
 */
function tellWhetherItStays(window: BrowserWindow): void {
  window.webContents.send('auth:signingOut', mainWindowDocument.isLeaving())
  if (!mainWindowDocument.isBeingReplaced()) deliverHeldLinks(window)
}

/** The renderer skips a link that it already has. */
function deliverHeldLinks(window: BrowserWindow): void {
  for (const link of sandboxUiDeepLinkQueue.list()) {
    window.webContents.send('sandboxUi:deepLink', link)
  }
  for (const link of gfsResourceDeepLinkQueue.list()) {
    window.webContents.send('gfs:deepLink', link)
  }
  drainPendingMessages()
}

ipcMain.handle('auth:isSigningOut', event => {
  assertTrustedSender(event)
  return mainWindowDocument.isLeaving()
})

ipcMain.handle('auth:getLastSessionExit', event => {
  assertTrustedSender(event)
  return sessionExits.lastFor(appService.getCachedUserId())
})

ipcMain.handle('sandboxUi:listPendingDeepLinks', event => {
  assertTrustedSender(event)
  return { links: sandboxUiDeepLinkQueue.list() }
})

ipcMain.handle('sandboxUi:clearPendingDeepLinks', event => {
  assertTrustedSender(event)
  sandboxUiDeepLinkQueue.clear()
})

registerGfsDeepLinkListHandler(gfsResourceDeepLinkQueue)

function isTrustedGfsNavigationSender(event: IpcMainEvent): boolean {
  try {
    assertTrustedSender(event)
  } catch {
    return false
  }
  return Boolean(mainWindow && event.sender === mainWindow.webContents)
}

ipcMain.on('gfs:getUserNavigationGeneration', event => {
  if (!isTrustedGfsNavigationSender(event)) {
    event.returnValue = null
    return
  }
  event.returnValue = gfsUserNavigationGeneration.current()
})

ipcMain.on('gfs:advanceUserNavigationGeneration', event => {
  if (!isTrustedGfsNavigationSender(event)) {
    event.returnValue = null
    return
  }
  event.returnValue = gfsUserNavigationGeneration.advance()
})

ipcMain.handle('gfs:clearPendingDeepLinks', event => {
  assertTrustedSender(event)
  return gfsResourceDeepLinkQueue.clear()
})

function replaceableWindow({ webContents }: BrowserWindow): ReplaceableWindow {
  return {
    isLoading: () => !webContents.isDestroyed() && webContents.isLoadingMainFrame(),
    reload: () => {
      if (!webContents.isDestroyed()) webContents.reload()
    },
    documentToken: () => frameTokenOf(webContents),
  }
}

function focusMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

const mainWindowCoordinator = createMainWindowCoordinator<BrowserWindow>({
  createWindow,
  focusWindow: focusMainWindow,
  getWindow: () => mainWindow,
})

let pendingQuitDrain: object | null = null

function cancelPendingQuitDrain(): void {
  if (!pendingQuitDrain) return
  pendingQuitDrain = null
  openTokenStoreAdmission()
}

app.on('browser-window-created', () => cancelPendingQuitDrain())
app.on('will-quit', event => {
  if (process.platform !== 'darwin') return
  const operationsPending = closeTokenStoreAdmission()
  if (!operationsPending) {
    queueMicrotask(() => {
      if (event.defaultPrevented) openTokenStoreAdmission()
    })
    return
  }

  event.preventDefault()
  if (pendingQuitDrain) return
  const attempt = {}
  pendingQuitDrain = attempt
  void waitForTokenStoreOperations().then(() => {
    if (pendingQuitDrain !== attempt) return
    pendingQuitDrain = null
    app.quit()
  })
})

function requestMainWindow(): void {
  if (!mainWindowLifecycleReady || !app.isReady()) return
  cancelPendingQuitDrain()
  void mainWindowCoordinator.ensureWindow().catch(error => {
    console.error('[Desktop] Could not create the main window for a deep link:', error)
  })
}

/** The queue keeps the link, and a document that boots reads it there. One on its way out would lose it. */
function sendLink(channel: 'sandboxUi:deepLink' | 'gfs:deepLink', envelope: object): void {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindowDocument.isBeingReplaced()) return
  mainWindow.webContents.send(channel, envelope)
}

function handleSandboxUiDeepLink(rawUrl: string): boolean {
  const target = parseSandboxUiDeepLink(rawUrl)
  if (!target) return false

  // Coalesce only while the same semantic target is awaiting renderer
  // acknowledgement. Query-parameter order cannot bypass this check, and once
  // acknowledged, an immediate user re-click creates a fresh envelope.
  const envelope = sandboxUiDeepLinkQueue.enqueue(target, gfsUserNavigationGeneration.current())
  sendLink('sandboxUi:deepLink', envelope)
  requestMainWindow()
  return true
}

function handleGfsResourceDeepLink(rawUrl: string): boolean {
  const target = parseGfsResourceDeepLink(rawUrl)
  if (!target) return false
  const envelope = gfsResourceDeepLinkQueue.enqueue(target, gfsUserNavigationGeneration.current())
  sendLink('gfs:deepLink', envelope)
  requestMainWindow()
  return true
}

// D8: only a link that matches the waiting attempt requests the window, and on macOS that request
// also cancels a deferred quit (A3-70).
const handOffDesktopLoginLink = createDesktopLoginLinkHandler({
  accept: rawUrl => appService.acceptDesktopLoginLink(rawUrl),
  requestMainWindow,
})

function handleDesktopLoginLink(rawUrl: string): void {
  try {
    handOffDesktopLoginLink(rawUrl)
  } catch (error) {
    // Acceptance never throws by contract. If the hand-off throws anyway, the link is dropped
    // here, so the throw cannot leave the `open-url` or `second-instance` handler and stop the
    // links after it. Only the error's class is logged: its message may carry the link (D18).
    console.warn(
      '[Desktop] A desktop-login link could not be handled:',
      error instanceof Error ? error.name : typeof error
    )
  }
}

const evenfireDeepLinkRouter = createEvenfireDeepLinkRouter<BrowserWindow>({
  appProtocol: DESKTOP_SETUP_PROTOCOL,
  focusMainWindow,
  getWindow: () => mainWindow,
  handleDesktopLoginLink,
  isRendererReady: () => mainWindowDocument.isReady(),
  logout: () => appService.logout('password_updated'),
  onDesktopSetupLink: setupToken => {
    // The same link is seen again when it leaves the queue of the window that was starting.
    if (linksAfterSetup.has(setupToken)) return
    linksAfterSetup.set(setupToken, {
      app: sandboxUiDeepLinkQueue.startBatch(),
      gfs: gfsResourceDeepLinkQueue.nextId(),
    })
    if (linksAfterSetup.size > MAX_SETUPS_REMEMBERED) {
      const [oldest] = linksAfterSetup.keys()
      linksAfterSetup.delete(oldest!)
    }
  },
  onPendingUrlDropped: host => {
    console.warn('[Desktop] Dropped a pending deep link (queue full):', host)
  },
  requestMainWindow,
  routes: {
    [SANDBOX_UI_DEEP_LINK_HOST]: handleSandboxUiDeepLink,
    [GFS_RESOURCE_DEEP_LINK_HOST]: handleGfsResourceDeepLink,
  },
})

function registerCustomProtocols(): void {
  // In dev mode (`electron .`), Electron needs the explicit execPath +
  // script-path argument vector to relaunch correctly when the OS hands a
  // deep link to the registered protocol.
  if (process.defaultApp && process.argv.length >= 2) {
    const argv = [path.resolve(process.argv[1] || '')]
    app.setAsDefaultProtocolClient(DESKTOP_SETUP_PROTOCOL, process.execPath, argv)
    app.setAsDefaultProtocolClient(CLERUM_PROTOCOL, process.execPath, argv)
    return
  }
  app.setAsDefaultProtocolClient(DESKTOP_SETUP_PROTOCOL)
  app.setAsDefaultProtocolClient(CLERUM_PROTOCOL)
}

/**
 * Spec §9.9 — `clerum://oauth-completed?clientId=…&provider=…` is the
 * deep link the control-api OAuth callback's success page bounces to.
 * Forward the envelope to the active sandbox-ui embed; recipe JS
 * subscribes via `clerum.onOauthCompleted(callback)` exposed from the
 * embed preload. Silently ignore other clerum: URLs — the
 * `clerum://oauth?…` form is handled inside the embed driver, never at
 * the OS-protocol-handler level.
 */
function handleClerumUrl(rawUrl: string): void {
  // U5 (mcp-oauth reactive consent): the routing decision — which producer this
  // deep link came from — lives in the pure, unit-tested `routeClerumOauthCompleted`.
  // The sandbox-ui path (source absent / !== 'mcp') is byte-identical to before.
  const route = routeClerumOauthCompleted(rawUrl, CLERUM_PROTOCOL)
  if (route.kind === 'ignore') return

  if (route.kind === 'mcp') {
    // An mcp-server OAuth completion resumes the suspended conversation: forward
    // `mcpServerName` (the correlation key, self-describing on the deep-link) to
    // the renderer, which matches it against its suspended entries and re-fires
    // the approval/resume RPC. It does NOT dispatch to the sandbox-ui embed.
    // Queued when the renderer is not yet ready (cold start) so it is never
    // swallowed before `onMcpOauthCompleted` is installed.
    mcpOauthCompletionQueue.submit({
      mcpServerName: route.mcpServerName,
      provider: route.provider,
    })
    focusMainWindow()
    return
  }

  void (async () => {
    const driver = await import('./sandboxUiDriver.js')
    driver.dispatchSandboxUiOauthCompleted({
      oauthClientId: route.oauthClientId,
      provider: route.provider,
    })
  })()

  focusMainWindow()
}

// An isolated run leaves the machine-wide default handler exactly as it is: the
// normal app keeps owning `evenfire:`/`clerum:` deep links.
let registerOsProtocols = false
try {
  registerOsProtocols =
    devIsolationPolicy.registerOsProtocols &&
    shouldRegisterOsProtocols(process.argv, app.isPackaged)
} catch (error) {
  console.error(
    `[Desktop] ${error instanceof Error ? error.message : 'Protocol registration refused'}`
  )
  process.exit(1)
}
if (registerOsProtocols) {
  registerCustomProtocols()
}

const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    // An isolated instance never routes deep links: a URL delivered here belongs
    // to the session that owns the OS handler, not to this one. A relaunch still
    // brings this instance's window forward.
    if (devIsolationPolicy.acceptDeepLinks) {
      const protocolUrls = collectInitialProtocolUrls(argv)
      protocolUrls.evenfireUrls.forEach(evenfireDeepLinkRouter.handle)
      protocolUrls.clerumUrls.forEach(handleClerumUrl)
    }
    requestMainWindow()
  })
}

if (devIsolationPolicy.acceptDeepLinks) {
  app.on('open-url', (event, rawUrl) => {
    event.preventDefault()
    const lowerUrl = rawUrl.toLowerCase()
    if (lowerUrl.startsWith(`${DESKTOP_SETUP_PROTOCOL}:`)) {
      evenfireDeepLinkRouter.handle(rawUrl)
    } else if (lowerUrl.startsWith(`${CLERUM_PROTOCOL}:`)) {
      handleClerumUrl(rawUrl)
    }
  })
}

/**
 * Verify the effective runtime against the launcher's declaration and log the
 * public metadata for this run. Returns false when the process must abort:
 * continuing would use a profile the operator did not ask for.
 *
 * Paths are compared after `realpath`, so a symlinked parent cannot fake a
 * match, and the config storage path is compared exactly — it is the proof that
 * the runtime-config layer pointed at the isolated file rather than the shared
 * `runtime-configs` directory.
 */
function verifyDevIsolationBeforeServices(plan: DevIsolationPlan): boolean {
  hydrateDesktopRuntimeConfig()
  const runtimeState = getDesktopRuntimeConfigState()
  const realPath = (value: string): string => {
    try {
      return fs.realpathSync.native(value)
    } catch {
      return path.resolve(value)
    }
  }
  const observed = {
    pid: process.pid,
    userDataDir: realPath(app.getPath('userData')),
    appPath: realPath(app.getAppPath()),
    restUrl: config.externalRestApiBaseUrl,
    rpcUrl: config.rpcProxyBaseUrl,
    configStoragePath: runtimeState.storagePath,
    envKey: getActiveEnvKey(),
  }
  const expected: DevIsolationPlan = {
    ...plan,
    userDataDir: realPath(plan.userDataDir),
    appPath: plan.appPath ? realPath(plan.appPath) : null,
  }
  const verdict = verifyDevIsolationRuntime(expected, observed)
  if (verdict.ok) {
    console.log(formatDevIsolationLogLine(publicDevIsolationRecord(expected, observed)))
    return true
  }
  const detail = verdict.mismatches.map(mismatch => mismatch.field).join(', ')
  console.error(
    `[Desktop] Dev isolation refused: the effective runtime diverges from the launcher: ${detail}`
  )
  app.exit(1)
  return false
}

async function createWindow(): Promise<void> {
  try {
    // Initialization is process-scoped. A failed attempt remains retryable when
    // the user recreates the window, while a successful attempt is never repeated.
    await appServiceInitializer.ensureInitialized()
  } catch (error) {
    console.error('[Desktop] Could not initialize the desktop session:', error)
  }

  const devUrl = String(process.env.EVENFIRE_RENDERER_URL || '').trim()

  const window = new BrowserWindow({
    width: 1240,
    height: 860,
    show: false,
    frame: false,
    roundedCorners: mainWindowRoundedCorners(),
    title:
      devIsolationPolicy.windowTitle ??
      (config.appName === EVENFIRE_APP_NAME
        ? EVENFIRE_APP_NAME
        : `${EVENFIRE_APP_NAME} — ${config.appName}`),
    icon: resolveSystemIconPath(systemIconAssetsDirectory(), nativeTheme.shouldUseDarkColors),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  })
  mainWindow = window
  if (devIsolationPolicy.pinWindowTitle) {
    // Keep the isolated identity in the window title after the renderer updates
    // document.title: window/app automation resolves this instance by it.
    window.webContents.on('page-title-updated', event => {
      event.preventDefault()
      window.setTitle(devIsolationPolicy.windowTitle ?? window.getTitle())
    })
  }
  wireHostDesktopShortcutRouting(window)
  const replaceable = replaceableWindow(window)
  mainWindowDocument.attach(replaceable)
  window.on('closed', () => {
    mainWindowDocument.detach(replaceable)
    if (mainWindow === window) mainWindow = null
  })
  wireMainWindowRendererReadiness({
    webContents: window.webContents,
    isCurrentWindow: () => mainWindow === window,
    document: mainWindowDocument,
    onUnloadVetoed: wanted => {
      if (wanted === 'refresh') return tellWhetherItStays(window)
      // Electron has accepted the renderer's synchronous close veto. Keep its
      // native prompt behavior intact, but restore the current main window so a
      // resolution left behind the native prompt remains reachable.
      focusMainWindow()
      window.webContents.send('editor:closeRefused')
    },
    sandboxUi: appService,
  })

  wireWindowVisibility(window)
  wireWindowControls(window)
  wireAppWindowVisibility()

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  wireMainWindowNavigationGuard(window.webContents, devUrl)

  try {
    if (devUrl) {
      await window.loadURL(devUrl)
    } else {
      const htmlPath = path.join(__dirname, '../ui-dist/index.html')
      await window.loadFile(htmlPath)
    }
  } catch (error) {
    mainWindowDocument.detach(replaceable)
    if (mainWindow === window) mainWindow = null
    if (!window.isDestroyed()) window.destroy()
    throw error
  }
  // Open maximized by default; users can manually resize afterward.
  window.maximize()
  // Show window after successful load to avoid hidden-startup deadlocks.
  window.show()
  window.once('ready-to-show', () => {
    if (window.isDestroyed()) return
    window.maximize()
    window.show()
  })
}

if (gotSingleInstanceLock) {
  app
    .whenReady()
    .then(async () => {
      // Before anything loads into the default session (every app window's
      // renderer): a `file:` request that names a host is UNC/SMB on Windows,
      // and CSP 'self' under file:// does not stop it (spec 140 R15). The app
      // root keeps the app's own bundle loadable when Windows runs it from a
      // network share (`file://server/share/…`, spec 140 r4 D6).
      installFileHostRequestGuard(session.defaultSession, app.getAppPath(), () => {
        console.warn('[Desktop] Blocked a renderer request to a file: URL with a host')
      })
      // Before any service initializes: an isolated run that cannot prove its
      // own userData, app path, endpoints and config storage is the declared
      // isolated ones aborts instead of reading a shared profile.
      if (devIsolationPlan && !verifyDevIsolationBeforeServices(devIsolationPlan)) return
      installDesktopTextContextMenus()
      wireAdaptiveSystemIcon()
      // Must precede registerIpcHandlers: the SDK IPC handlers resolve the
      // runtime eagerly on first call, and a plugin can be mounted the moment
      // the window paints.
      initPluginSdkRuntime({ service: appService, getMainWindow: () => mainWindow })
      registerIpcHandlers(appService, logoutFromWindow, () => mainWindow, mainWindowDocument)
      registerEditorIpcHandlers(appService, () => mainWindow)
      mainWindowLifecycleReady = true
      wirePowerMonitor()
      app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
          requestMainWindow()
        }
      })
      // Collect startup argv once. The renderer-ready handshake drains queued
      // Evenfire URLs after its listeners are installed; rescanning argv would
      // dispatch setup links twice on Windows/Linux.
      // An isolated run collects nothing: its argv cannot contain a deep link
      // that belongs to this session.
      const initialProtocolUrls = devIsolationPolicy.acceptDeepLinks
        ? collectInitialProtocolUrls(process.argv)
        : { evenfireUrls: [], clerumUrls: [] }
      initialProtocolUrls.evenfireUrls.forEach(evenfireDeepLinkRouter.enqueuePending)
      await mainWindowCoordinator.ensureWindow()
      if (devIsolationPolicy.acceptDeepLinks && process.platform !== 'darwin') {
        initialProtocolUrls.clerumUrls.forEach(handleClerumUrl)
      }
    })
    .catch(error => {
      mainWindowLifecycleReady = app.isReady()
      console.error('[Desktop] Startup failed before the main window was ready:', error)
      requestMainWindow()
    })
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
