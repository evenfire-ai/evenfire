import type { ReactNode } from 'react'
import { vi } from 'vitest'
import { AgentTaskTrackerProvider } from '@contexts/AgentTaskTrackerContext'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook } from '@testing-library/react'
import { buildLoginMethodsModel } from '../../../../../../src/browserSignInModel'
import type {
  DesktopRuntimeConfigHandoffSelection,
  DesktopRuntimeConfigState,
  LoginMethodsModel,
} from '../../../../../../src/types'
import { LOGIN_SCREEN_ROWS } from '../../../../../../testSupport/edgeContractRecords'
import { useAppController } from '../../../useAppController'
import { wrapLikeElectronIpc } from './ipcErrors'
import { type MockClerum, installMockClerum } from './mockClerum'

/** Main's model for the edge's recorded `password` answer: the password form, no provider. */
function passwordFormModel(): LoginMethodsModel {
  const row = LOGIN_SCREEN_ROWS.find(([label]) => label === 'password')
  if (!row) throw new Error('LOGIN_SCREEN_ROWS has no "password" row')
  return buildLoginMethodsModel(row[1], { linksAvailable: true })
}

/**
 * The single `window.clerum` bridge for tests that boot the REAL coordinator
 * (`useAppController`), plus a `renderHook` mount for the ones that drive it
 * through its return value rather than through rendered UI.
 *
 * Two suites share it — `hooks/domain/__tests__/chatSelectionAcrossRouteChange`
 * and `hooks/__tests__/useWorkspaceController` (whose hook is a deprecated
 * re-export of `useAppController`, so both boot the same thing). It lives in this
 * folder because the repo keeps ONE `__fixtures__` directory for the hooks tests
 * and because it is built on top of `mockClerum` — splitting it away from its own
 * base would cost more than the cross-folder import it saves.
 *
 * `controllerHarness.renderController` stays the right tool when a test only
 * needs `useAgentChatController` — it drives `navItem` as a prop. The guards in
 * `useAppController` read `nav.navItem` from the navigation controller it owns,
 * which no prop can stand in for, hence this second harness.
 *
 * The bridge EXTENDS `installMockClerum()` (chat + rpc) with the namespaces the
 * coordinator touches on mount. Everything that differs between the two suites
 * is an option — never a duplicated bridge.
 */

export const HARNESS_ME = {
  id: 'user-1',
  email: 'test@clerum.io',
  name: 'Test User',
  teamId: 'team-1',
  teamName: 'Team 1',
}

type Fn = ReturnType<typeof vi.fn>

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => {
    resolve = res
  })
  return { promise, resolve }
}

function createSessionState(authenticated: boolean, me = HARNESS_ME) {
  return authenticated
    ? { authenticated: true, me, sessionGeneration: 1 }
    : { authenticated: false, me: null, sessionGeneration: 1 }
}

function createCatalog(agentNames: string[]) {
  return {
    userId: HARNESS_ME.id,
    teamId: HARNESS_ME.teamId,
    agentNames,
    userAgentNames: agentNames,
    teamAgentNames: [],
    mcpServersByAgent: {},
    agentContextByName: {},
    agentProviderByName: {},
    contextIds: [],
    userContextIds: [],
    teamContextIds: [],
  }
}

function createHealth() {
  return {
    externalRestApi: { ok: true },
    rpcProxy: { ok: true },
  }
}

const DEFAULT_DESKTOP_RELEASE_STATUS = {
  checked: true,
  currentVersion: '0.1.250',
  latestVersion: '0.1.250',
  minimumVersion: '0.1.250',
  updateRequired: false,
  releaseUrl: '',
}

export interface AppControllerClerumOptions {
  /** Access-catalog agents. Empty means "authenticated user with no agents". */
  agentNames?: string[]
  /** Boot already signed in (default). `false` boots at the login screen. */
  startAuthenticated?: boolean
  /**
   * Hold `team.directory`, `access.refreshCatalog` and `approvals.listPending`
   * open once authenticated, until `resolveAuthenticatedLoad()` runs — lets a
   * test observe the window between login and workspace hydration.
   */
  delayAuthenticatedLoad?: boolean
  /** Hold the dependency-health probe open until `resolveHealth()` runs. */
  delayHealth?: boolean
  /** Make the dependency-health probe reject with this value. */
  healthError?: unknown
  /** Make `auth.passwordLogin` reject with this instead of signing in. */
  passwordLoginError?: unknown
  /** Make `auth.getSessionState` reject after mount when requested by a test. */
  sessionStateError?: unknown
  /** Payload for `auth.getDesktopReleaseStatus`. */
  desktopReleaseStatus?: typeof DEFAULT_DESKTOP_RELEASE_STATUS
  /** Payload for `team.directory` / `team.initialDirectory` / `team.list`. */
  teamDirectory?: { items: unknown[]; currentTeamId: string }
  /** Overrides on the authenticated `me` the session state reports. */
  me?: Partial<typeof HARNESS_ME>
  /** Runtime profiles exposed to the desktop-environment handoff flow. */
  runtimeConfigState?: DesktopRuntimeConfigState
  /** Real main-process producer for auth and runtime-config IPC contract tests. */
  desktopEnvironmentHandoffProducer?: {
    getSessionState: () => Promise<{ authenticated: boolean; me: unknown | null }>
    getSessionGeneration: () => number
    getRuntimeConfigState: () => DesktopRuntimeConfigState
    selectRuntimeConfigForHandoff: (
      optionId: string,
      expectedGeneration: number
    ) => Promise<DesktopRuntimeConfigHandoffSelection>
    logout: () => Promise<number>
  }
}

export type AppControllerDesktopEnvironmentHandoffProducer = NonNullable<
  AppControllerClerumOptions['desktopEnvironmentHandoffProducer']
>

export interface AppControllerClerumHandle {
  getDependenciesHealth: Fn
  getSessionState: Fn
  passwordLogin: Fn
  logout: Fn
  getSessionGeneration: Fn
  getRuntimeConfigState: () => Promise<DesktopRuntimeConfigState>
  selectRuntimeConfigForHandoff: Fn
  onDesktopEnvironmentSetup: Fn
  emitDesktopEnvironmentSetup: (payload: {
    externalRestApiBaseUrl: string
    appName?: string
  }) => Promise<void>
  getDesktopReleaseStatus: Fn
  teamDirectory: Fn
  switchTeam: Fn
  refreshCatalog: Fn
  listPending: Fn
  /** The `rpc.onMcpOauthCompleted` mock (U5 deep-link push registration). */
  onMcpOauthCompleted: Fn
  /**
   * Fire an OAuth-completed deep link to whatever listener the coordinator
   * registered via `rpc.onMcpOauthCompleted`. No-op if none is registered yet.
   */
  emitMcpOauthCompleted: (args: { mcpServerName: string; provider?: string }) => void
  /** Settles a dependency-health probe held by `delayHealth`. */
  resolveHealth: () => void
  /** Settles whatever `delayAuthenticatedLoad` is holding open. */
  resolveAuthenticatedLoad: () => void
  setSessionStateError: (error: unknown) => void
}

/**
 * Adds the auth/team/access/notifications/... namespaces the coordinator needs
 * on top of an installed `MockClerum`. Call it AFTER `installMockClerum()` and
 * BEFORE mounting. Use `installAppControllerClerum` when the suite has no
 * `installMockClerum()` of its own.
 */
export function extendMockClerumForAppController(
  clerum: MockClerum,
  options: AppControllerClerumOptions = {}
): AppControllerClerumHandle {
  const agentNames = options.agentNames ?? ['agent-x']
  const bridge = clerum as unknown as Record<string, unknown>

  let authenticated = options.startAuthenticated ?? true
  let sessionStateError = options.sessionStateError
  let runtimeConfigState: DesktopRuntimeConfigState = options.runtimeConfigState ?? {
    configured: true,
    isLocalhost: false,
    selectorVisible: true,
    activeOptionId: null,
    currentConfig: undefined,
    envKey: 'harness-environment',
    storagePath: '/harness/runtime-configs',
    options: [],
  }
  let sessionMe = { ...HARNESS_ME, ...options.me }
  const handoffProducer = options.desktopEnvironmentHandoffProducer
  const teamDirectoryPayload = options.teamDirectory ?? {
    items: [],
    currentTeamId: HARNESS_ME.teamId,
  }
  const teamDirectoryDeferred = createDeferred<typeof teamDirectoryPayload>()
  const catalogDeferred = createDeferred<ReturnType<typeof createCatalog>>()
  const approvalsDeferred = createDeferred<unknown[]>()
  const healthDeferred = createDeferred<ReturnType<typeof createHealth>>()
  const held = () => Boolean(options.delayAuthenticatedLoad) && authenticated

  const getDependenciesHealth = vi.fn(async () => {
    if (options.healthError) throw options.healthError
    return options.delayHealth ? healthDeferred.promise : createHealth()
  })
  const getSessionState = vi.fn(async () => {
    if (sessionStateError) throw sessionStateError
    if (handoffProducer) return handoffProducer.getSessionState()
    return createSessionState(authenticated, sessionMe)
  })
  const passwordLogin = vi.fn(async () => {
    if (options.passwordLoginError) throw options.passwordLoginError
    authenticated = true
    return createSessionState(true, sessionMe)
  })
  const getSessionGeneration = vi.fn(async () => {
    if (!handoffProducer) {
      throw new Error('Desktop environment handoff tests require the native auth producer')
    }
    return handoffProducer.getSessionGeneration()
  })
  const getRuntimeConfigState = vi.fn(async () =>
    handoffProducer ? handoffProducer.getRuntimeConfigState() : runtimeConfigState
  )
  const selectRuntimeConfigForHandoff = vi.fn(
    async (optionId: string, expectedGeneration: number) => {
      if (!handoffProducer) {
        throw new Error('Desktop environment handoff tests require the native auth producer')
      }
      try {
        return await handoffProducer.selectRuntimeConfigForHandoff(optionId, expectedGeneration)
      } catch (error) {
        throw wrapLikeElectronIpc(
          'auth:selectRuntimeConfigForHandoff',
          error instanceof Error ? error : new Error(String(error))
        )
      }
    }
  )
  const logout = vi.fn(async () => {
    if (!handoffProducer) {
      throw new Error('Desktop environment handoff tests require the native auth producer')
    }
    try {
      const generation = await handoffProducer.logout()
      authenticated = false
      return { ok: true as const, sessionGeneration: generation }
    } catch (error) {
      throw wrapLikeElectronIpc(
        'auth:logout',
        error instanceof Error ? error : new Error(String(error))
      )
    }
  })
  const getDesktopReleaseStatus = vi.fn(
    async () => options.desktopReleaseStatus ?? DEFAULT_DESKTOP_RELEASE_STATUS
  )
  const teamDirectory = vi.fn(async () =>
    held() ? teamDirectoryDeferred.promise : teamDirectoryPayload
  )
  const switchTeam = vi.fn(async (teamId: string) => {
    sessionMe = {
      ...sessionMe,
      teamId,
      teamName: teamId === HARNESS_ME.teamId ? HARNESS_ME.teamName : teamId,
    }
    return createSessionState(true, sessionMe)
  })
  const refreshCatalog = vi.fn(async () =>
    held() ? catalogDeferred.promise : createCatalog(agentNames)
  )
  const listPending = vi.fn(async () => (held() ? approvalsDeferred.promise : []))

  // U5: the OAuth deep-link push. Capture the coordinator's listener so a test
  // can fire a completion through the real registration path.
  let mcpOauthListener: ((args: { mcpServerName: string; provider: string }) => void) | null = null
  const onMcpOauthCompleted = vi.fn(
    (callback: (args: { mcpServerName: string; provider: string }) => void) => {
      mcpOauthListener = callback
      return () => {
        if (mcpOauthListener === callback) mcpOauthListener = null
      }
    }
  )
  let desktopEnvironmentSetupListener:
    | ((payload: { externalRestApiBaseUrl: string; appName?: string }) => void | Promise<void>)
    | null = null
  const onDesktopEnvironmentSetup = vi.fn(
    (
      callback: (payload: {
        externalRestApiBaseUrl: string
        appName?: string
      }) => void | Promise<void>
    ) => {
      desktopEnvironmentSetupListener = callback
      return () => {
        if (desktopEnvironmentSetupListener === callback) desktopEnvironmentSetupListener = null
      }
    }
  )

  Object.assign(bridge.rpc as object, {
    listServers: vi.fn(async () => ({ servers: [] })),
    approveToolCall: vi.fn(async () => undefined),
    denyToolCall: vi.fn(async () => undefined),
    // The coordinator now owns the connectors panel's initial load (post-auth
    // bootstrap) — give the app-level `useConnectorsController` a producer.
    listConnectors: vi.fn(async () => ({ userId: HARNESS_ME.id, agents: [] })),
    connectMcpServer: vi.fn(async () => undefined),
    disconnectMcpServer: vi.fn(async () => ({ confirmed: true })),
    onMcpOauthCompleted,
  })

  Object.assign(bridge, {
    auth: {
      getDependenciesHealth,
      getSessionState,
      getRuntimeConfigState,
      getSessionGeneration,
      selectRuntimeConfigForHandoff,
      getDesktopReleaseStatus,
      openDesktopRelease: vi.fn(async () => undefined),
      passwordLogin,
      logout,
      onDesktopSetupToken: vi.fn(() => () => undefined),
      onDesktopEnvironmentSetup,
      onExternalLogout: vi.fn(() => () => undefined),
      onSessionCleared: vi.fn(() => () => undefined),
      // Browser sign-in (design §10.1): the password form, as main builds it from the edge's
      // recorded answer, and no attempt.
      getLoginMethods: vi.fn(async () => ({ model: passwordFormModel(), generation: 0 })),
      getBrowserSignInState: vi.fn(async () => ({ attemptId: null, phase: 'idle' })),
      onBrowserSignInChanged: vi.fn(() => () => undefined),
      startBrowserSignIn: vi.fn(),
      cancelBrowserSignIn: vi.fn(),
      acknowledgeBrowserSignInResult: vi.fn(),
    },
    team: {
      list: vi.fn(async () => teamDirectoryPayload),
      members: vi.fn(async () => []),
      directory: teamDirectory,
      initialDirectory: teamDirectory,
      switch: switchTeam,
    },
    access: {
      refreshCatalog,
    },
    approvals: {
      listPending,
      decide: vi.fn(async () => ({ ok: true })),
    },
    notifications: {
      ack: vi.fn(async () => undefined),
      subscribe: vi.fn(async (onEvent: (event: unknown) => void) => {
        onEvent({
          type: 'notification.snapshot',
          items: [],
          cursor: null,
          observedAt: new Date().toISOString(),
        })
        return async () => undefined
      }),
      status: vi.fn(async () => ({
        active: 1,
        open: 1,
        connecting: 0,
        error: 0,
        approvalRequested: 0,
        snapshot: 1,
        updated: 0,
      })),
      isSupported: vi.fn(async () => false),
      show: vi.fn(async (payload: { id: string }) => ({ supported: false, id: payload.id })),
      onClick: vi.fn(() => () => undefined),
      onAction: vi.fn(() => () => undefined),
      onFailed: vi.fn(() => () => undefined),
    },
    notificationPreferences: {
      get: vi.fn(async () => ({
        preferredMedium: null,
        channelFallbackEnabled: true,
        verifiedMedia: [],
      })),
      update: vi.fn(async (next: unknown) => ({
        ...(next && typeof next === 'object' ? next : {}),
        verifiedMedia: [],
      })),
    },
    desktop: {
      getStatus: vi.fn(async () => ({ status: 'inactive' })),
      openWindow: vi.fn(async () => undefined),
      onWindowClosed: vi.fn(() => () => undefined),
    },
    workflows: {
      list: vi.fn(async () => ({ items: [], count: 0 })),
      read: vi.fn(async () => ({})),
      runs: vi.fn(async () => ({ items: [], count: 0 })),
      listRunArtifacts: vi.fn(async () => ({ artifacts: [] })),
      trigger: vi.fn(async () => undefined),
    },
  })

  return {
    getDependenciesHealth,
    getSessionState,
    passwordLogin,
    logout,
    getSessionGeneration,
    getRuntimeConfigState,
    selectRuntimeConfigForHandoff,
    onDesktopEnvironmentSetup,
    async emitDesktopEnvironmentSetup(payload) {
      await desktopEnvironmentSetupListener?.(payload)
    },
    getDesktopReleaseStatus,
    teamDirectory,
    switchTeam,
    refreshCatalog,
    listPending,
    onMcpOauthCompleted,
    emitMcpOauthCompleted(args) {
      mcpOauthListener?.({ mcpServerName: args.mcpServerName, provider: args.provider ?? 'mcp' })
    },
    resolveHealth() {
      healthDeferred.resolve(createHealth())
    },
    resolveAuthenticatedLoad() {
      teamDirectoryDeferred.resolve(teamDirectoryPayload)
      catalogDeferred.resolve(createCatalog(agentNames))
      approvalsDeferred.resolve([])
    },
    setSessionStateError(error) {
      sessionStateError = error
    },
  }
}

/** `installMockClerum()` + `extendMockClerumForAppController()` in one call. */
export function installAppControllerClerum(options: AppControllerClerumOptions = {}): {
  clerum: MockClerum
  handle: AppControllerClerumHandle
} {
  const clerum = installMockClerum()
  return { clerum, handle: extendMockClerumForAppController(clerum, options) }
}

export interface RenderAppControllerResult {
  result: ReturnType<typeof renderHook<ReturnType<typeof useAppController>, unknown>>['result']
  unmount: () => void
  queryClient: QueryClient
}

/**
 * `alongside` runs in the same render as the controller, after it, with its
 * view model: a surface's own hooks (a table that mounts a feed and pages it)
 * without rendering the surface.
 */
export function renderAppController(
  alongside?: (vm: ReturnType<typeof useAppController>) => void
): RenderAppControllerResult {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const utils = renderHook(
    () => {
      const vm = useAppController()
      alongside?.(vm)
      return vm
    },
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          <AgentTaskTrackerProvider>{children}</AgentTaskTrackerProvider>
        </QueryClientProvider>
      ),
    }
  )
  return { result: utils.result, unmount: utils.unmount, queryClient }
}
