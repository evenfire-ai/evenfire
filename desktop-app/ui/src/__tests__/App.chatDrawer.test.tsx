// @vitest-environment jsdom
import { type ReactElement, type ReactNode, useLayoutEffect, useReducer } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentTaskTrackerProvider } from '@contexts/AgentTaskTrackerContext'
import { useNotificationsContext } from '@contexts/NotificationsContext'
import {
  QueryClient,
  QueryClientProvider,
  useInfiniteQuery,
  useQueries,
  useQuery,
} from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { DESKTOP_ROUTES } from '@constants/navigation'
import { desktopQueryKeys } from '@hooks/domain/queryKeys'
import { useNavigationController } from '@hooks/domain/useNavigationController'
import { useToastController } from '@hooks/domain/useToastController'
import { useAppController } from '@hooks/useAppController'
import { CHAT_GFS_LINK_UNAVAILABLE_MESSAGE } from '@lib/chatLinkActivation'
import { getComposerDraft, resetComposerDraftStore } from '@lib/composerDraftStore'
import type { EmbedOwnershipMachine } from '@lib/embedOwnershipMachine.types'
import type { GfsPreviewResource } from '@lib/gfsPreview'
import { presentationLifetimeFor } from '@lib/presentationLifetime'
import { desktopQueryClient, desktopQueryDefaults } from '@lib/queryClient'
import {
  activeWorkspaceTab,
  createEmptyWorkspaceTabsState,
  createWorkspaceTabsState,
  newChatTab,
  openChatTab,
  openFilesTab,
  openPreviewTab,
  openSettingsTab,
  selectWorkspaceTab,
} from '@lib/workspaceTabs'
import { mapKindToRoute, settingsSectionForRoute } from '@lib/workspaceTabsRoute'
import { App } from '@/App'
import {
  openGfsResourcePayload,
  resolveDeniedMessage,
  resolveResource,
  resolvedDirectory,
  resolvedFile,
} from '@/gfs/__fixtures__/gfsProducerFixtures'
import { GfsWatchEventSource, mainDriveKey } from '@/gfs/__fixtures__/gfsWatchEvents'
import type { AppNotification } from '@/uiTypes'
import { deriveSessionUnion } from './__fixtures__/vmSessionUnion'

// The universal tab store now lives inside the controller (single writer;
// `navItem` derives from the active tab). These tests mock the controller, so
// the mock reproduces that contract faithfully: `navItem` is DERIVED from the
// store in `useReactiveController` (never a hand-set field), `setWorkspaceTabs`
// bails out on an unchanged reference like React's setState, and the nav /
// selection handlers drive the store through the real producers so the real
// reconcile effect and real ChatSwitcher stay store-driven (T1).
let forceControllerRender: () => void = () => {}

function useReactiveController(controller: AppController): AppController {
  const [, force] = useReducer((count: number) => count + 1, 0)
  forceControllerRender = force
  const activeTab = activeWorkspaceTab(controller.workspaceTabs)
  ;(controller as { activeWorkspaceTab: unknown }).activeWorkspaceTab = activeTab
  ;(controller as { navItem: unknown }).navItem = controller.appsPickerActive
    ? DESKTOP_ROUTES.apps
    : mapKindToRoute(activeTab)
  return controller
}

type WorkspaceState = ReturnType<typeof useAppController>['workspaceTabs']

// Store-driving helpers that mirror the real controller (focus a chat tab /
// activate a specific chat), reused by the mock's nav + selection handlers.
function focusChatState(state: WorkspaceState, nextId: string): WorkspaceState {
  const active = activeWorkspaceTab(state)
  if (active?.kind === 'chat') return state
  const lastChat = [...state.tabs].reverse().find(tab => tab.kind === 'chat')
  return lastChat ? { ...state, activeTabId: lastChat.id } : newChatTab(state, nextId, null)
}
function activateChatState(
  state: WorkspaceState,
  agentRef: string | null,
  chatId: string | null,
  nextId: string
): WorkspaceState {
  return chatId
    ? openChatTab(state, { id: nextId, agentRef, chatId })
    : newChatTab(state, nextId, agentRef)
}

// Keep @components/Common, ChatDrawer and ChatSwitcher REAL so the drawer's
// open-chats switcher renders and can be driven. Everything else that App mounts
// is stubbed to null / prop-capture.
const sidebarHarness = vi.hoisted(() => ({
  props: null as null | {
    onNewChat?: () => void
    onOpenSandboxUiApp?: (app: { appRef: string; label: string; defaultPath: string }) => void
  },
}))
const sandboxUiPageHarness = vi.hoisted(() => ({
  props: null as null | {
    embed: EmbedOwnershipMachine
    onEmbedBoundsApplied?: () => void
    onEmbedSlotTopChange?: (topPx: number) => void
    onEmbedSlotRightChange?: (rightPx: number) => void
  },
}))
const chatLinkHarness = vi.hoisted(() => ({ href: '' }))
const semanticViewHarness = vi.hoisted(() => ({
  enabled: false,
  searchEnabled: false,
  canShow: null as null | ((id: string, source: string) => boolean),
}))
const semanticFailureAttempts = vi.hoisted(() => vi.fn())
vi.mock('unified', async importOriginal => {
  const actual = await importOriginal<typeof import('unified')>()
  return {
    ...actual,
    unified: () => {
      const processor = actual.unified()
      const parse = processor.parse.bind(processor)
      processor.parse = ((input: Parameters<typeof processor.parse>[0]) => {
        if (typeof input === 'string' && input.includes('fixture-semantic-failure')) {
          semanticFailureAttempts()
          throw new Error('fixture semantic failure')
        }
        return parse(input)
      }) as typeof processor.parse
      return processor
    },
  }
})
const appHeaderHarness = vi.hoisted(() => ({
  props: null as null | {
    notificationTrayMode?: 'drawer' | 'overlay'
    notificationTrayLeft?: number | null
    // Drawer toggle moved to the app header (mini-spec 04a §C): the drawer's
    // effective visibility and its toggle are now driven from here, on EVERY
    // route (the header is portaled into the title bar unconditionally), not from
    // the apps-only SandboxUiPage.
    drawerAvailable?: boolean
    chatDrawerOpen?: boolean
    onToggleChatDrawer?: () => void
  },
  // Captured from context so tests can drive the "open conversation" gesture the
  // notification tray fires.
  openNotification: null as null | ((notification: AppNotification) => Promise<void>),
  notifications: [] as AppNotification[],
  unreadNotificationCount: 0,
}))

vi.mock('@hooks/useAppController', () => ({ useAppController: vi.fn() }))
vi.mock('@hooks/useAgentChatActionsValue', () => ({ useAgentChatActionsValue: () => ({}) }))
vi.mock('@components/AppHeader', () => ({
  AppHeader: (props: NonNullable<typeof appHeaderHarness.props>) => {
    appHeaderHarness.props = props
    const notificationsContext = useNotificationsContext()
    appHeaderHarness.openNotification = notificationsContext.handleOpenNotification
    appHeaderHarness.notifications = notificationsContext.notifications
    appHeaderHarness.unreadNotificationCount = notificationsContext.unreadNotificationCount
    return null
  },
}))
vi.mock('@components/ChatLocalSearch', async importOriginal => {
  const actual = await importOriginal<typeof import('@components/ChatLocalSearch')>()
  return {
    ChatLocalSearch: (props: Parameters<typeof actual.ChatLocalSearch>[0]) =>
      semanticViewHarness.searchEnabled ? <actual.ChatLocalSearch {...props} /> : null,
  }
})
vi.mock('@components/CommandPalette', () => ({ CommandPalette: () => null }))
vi.mock('@components/BootSplash', () => ({ BootSplash: () => null }))
vi.mock('@components/ConfirmDialog', () => ({ ConfirmDialog: () => null }))
vi.mock('@components/GfsImagePreview', () => ({ GfsImagePreview: () => null }))
vi.mock('@components/PluginConsentModal', () => ({ PluginConsentModal: () => null }))
vi.mock('@components/SidebarNav', () => ({
  SidebarNav: (props: NonNullable<typeof sidebarHarness.props>) => {
    sidebarHarness.props = props
    return null
  },
}))
vi.mock('@pages/AgentsPage', () => ({ AgentsPage: () => null }))
vi.mock('@pages/AuthPage', () => ({ AuthPage: () => null }))
// The real ChatPage is heavy; stub it, but surface the two things the drawer/
// full-screen conversation is supposed to carry — the active chat identity and
// the composer-focus pulse — through the real composer-state context. That lets
// the eject test assert the RENDERED conversation (and its focus request) rather
// than hand-written controller state.
vi.mock('@pages/ChatPage', async () => {
  const { useChatComposerStateContext } = await import('@contexts/ChatComposerStateContext')
  const { useNavigationContext } = await import('@contexts/NavigationContext')
  const { useComposerDraft } = await import('@hooks/useComposerDraft')
  const { useChatLinkActivation } = await import('@contexts/ChatLinkActivationContext')
  const { useChatThreadStateContext } = await import('@contexts/ChatThreadStateContext')
  const { ChatThread } = await import('@components/agents/ChatThread')
  return {
    ChatPage: () => {
      const activateChatLink = useChatLinkActivation()
      const { activeChatId, composerFocusRequestId, workspaceChatTabId, composerDraftOwnerId } =
        useChatComposerStateContext()
      const { selectedAgent } = useNavigationContext()
      const semantic = useChatThreadStateContext()
      semanticViewHarness.canShow = semantic.canShowSemanticFailure ?? null
      const [draft, setDraft, ownerConflictTabId] = useComposerDraft(
        activeChatId,
        selectedAgent ?? undefined,
        composerDraftOwnerId ?? workspaceChatTabId
      )
      return (
        <div
          data-testid="chat-page-surface"
          data-active-chat-id={activeChatId ?? ''}
          data-composer-focus-request-id={composerFocusRequestId}
          data-workspace-chat-tab-id={workspaceChatTabId ?? ''}
          data-composer-draft={draft}
          data-semantic-successes={Array.from(semantic.semanticModelsByMessageId.keys()).join(',')}
          data-semantic-failures={Array.from(
            semantic.semanticFailuresByMessageId?.keys() ?? []
          ).join(',')}
        >
          {semanticViewHarness.enabled && <ChatThread />}
          <textarea
            aria-label="App drawer composer"
            disabled={Boolean(ownerConflictTabId)}
            onChange={event => setDraft(event.currentTarget.value)}
            value={draft}
          />
          {ownerConflictTabId ? (
            <div role="alert">Another workspace tab owns this draft.</div>
          ) : null}
          <button type="button" onClick={() => setDraft('failed-send recovery')}>
            Write tabless recovery draft
          </button>
          <button type="button" onClick={() => void activateChatLink(chatLinkHarness.href)}>
            Activate chat link
          </button>
        </div>
      )
    },
  }
})
vi.mock('@pages/ContextDetailsPage', () => ({ ContextDetailsPage: () => null }))
vi.mock('@pages/ContextsPage', () => ({ ContextsPage: () => null }))
vi.mock('@pages/FilesPage', () => ({ FilesPage: () => null }))
vi.mock('@pages/FilePreviewPage', () => ({ FilePreviewPage: () => null }))
vi.mock('@pages/McpServersPage', () => ({ McpServersPage: () => null }))
// Like the real page, the stub measures the slot for each launch while mounted.
vi.mock('@pages/SandboxUiPage', () => ({
  SandboxUiPage: (props: NonNullable<typeof sandboxUiPageHarness.props>) => {
    sandboxUiPageHarness.props = props
    const { embed } = props
    useLayoutEffect(
      () => embed.registerMeasurer(async () => ({ x: 0, y: 0, width: 400, height: 300 })),
      [embed]
    )
    return null
  },
}))
vi.mock('@pages/SettingsPage', () => ({ SettingsPage: () => null }))
vi.mock('@pages/TeamDetailsPage', () => ({ TeamDetailsPage: () => null }))
vi.mock('@pages/TeamsPage', () => ({ TeamsPage: () => null }))
vi.mock('@pages/UnavailablePage', () => ({ UnavailablePage: () => null }))
vi.mock('@pages/WorkflowsPage', () => ({ WorkflowsPage: () => null }))

type AppController = ReturnType<typeof useAppController>

function makeController(overrides: Partial<AppController> = {}): AppController {
  const noop = vi.fn()
  let controller: AppController
  let tabSequence = 2
  const nextWorkspaceTabId = vi.fn(() => `ws-tab-${tabSequence++}`)
  // React-setState-faithful: bail out on an unchanged reference (so the
  // idempotent reconcile effect can't spin), otherwise commit + re-render.
  const setWorkspaceTabs = vi.fn((updater: unknown) => {
    const next =
      typeof updater === 'function'
        ? (updater as (state: AppController['workspaceTabs']) => AppController['workspaceTabs'])(
            controller.workspaceTabs
          )
        : (updater as AppController['workspaceTabs'])
    if (next === controller.workspaceTabs) return
    controller.workspaceTabs = next
    forceControllerRender()
  })
  const clearAppsPicker = vi.fn(() => {
    if (!controller.appsPickerActive) return
    controller.appsPickerActive = false
    forceControllerRender()
  })
  // Faithful to the real controller's openFilesSection: open/focus a files tab at
  // `path` through the real store producer (dedupe by path lives in the store).
  const openFilesSection = vi.fn((path: string | null = null) => {
    clearAppsPicker()
    setWorkspaceTabs((state: WorkspaceState) =>
      openFilesTab(state, { id: nextWorkspaceTabId(), path })
    )
    forceControllerRender()
  })
  // Faithful to the real controller's openPreviewSection: open/focus a preview
  // tab for a previewable file through the real store producer (dedupe by gfsUri).
  const openPreviewSection = vi.fn((preview: GfsPreviewResource) => {
    clearAppsPicker()
    setWorkspaceTabs((state: WorkspaceState) =>
      openPreviewTab(state, {
        id: nextWorkspaceTabId(),
        title: preview.name,
        gfsUri: preview.gfsUri,
        fileKind: preview.kind,
        byteLength: preview.bytes,
        ...(preview.version !== undefined ? { resourceVersion: preview.version } : {}),
        ...('mimeType' in preview ? { mimeType: preview.mimeType } : {}),
      })
    )
    forceControllerRender()
  })
  const showAppsPicker = vi.fn(() => {
    // The picker residual is redundant when an app tab is already active.
    if (controller.appsPickerActive) return
    if (activeWorkspaceTab(controller.workspaceTabs)?.kind === 'app') return
    controller.appsPickerActive = true
    forceControllerRender()
  })
  // Faithful to the real controller: nav is a store action. `navItem` is derived
  // (useReactiveController), so these drive the store — never set navItem.
  const handleNavSelect = vi.fn((item: AppController['navItem']) => {
    if (item === DESKTOP_ROUTES.chat) {
      controller.selectedAgent = null
      clearAppsPicker()
      setWorkspaceTabs((state: WorkspaceState) => focusChatState(state, nextWorkspaceTabId()))
    } else if (item === DESKTOP_ROUTES.apps) {
      showAppsPicker()
    } else if (item === DESKTOP_ROUTES.files) {
      clearAppsPicker()
      setWorkspaceTabs((state: WorkspaceState) => openFilesTab(state, { id: nextWorkspaceTabId() }))
    } else {
      const section = settingsSectionForRoute(item)
      if (section) {
        if (section === 'agents') controller.selectedAgent = null
        clearAppsPicker()
        setWorkspaceTabs((state: WorkspaceState) =>
          openSettingsTab(state, { id: nextWorkspaceTabId(), section })
        )
      }
    }
    forceControllerRender()
  })
  // Faithful to the real vm: selecting an agent/chat moves the primary
  // `vm.activeChatId`/`selectedAgent`, and (non-keepNavItem) activates the chat
  // tab so `navItem` derives to `chat`. `keepNavItem` leaves the active tab (the
  // app tab) untouched so the route stays on `apps`.
  const handleSelectChatAgent = vi.fn(
    (agentName: string, options: { chatId?: string; keepNavItem?: boolean } = {}) => {
      controller.selectedAgent = agentName
      controller.activeChatId = options.chatId ?? null
      if (!options.keepNavItem) {
        clearAppsPicker()
        setWorkspaceTabs((state: WorkspaceState) =>
          activateChatState(state, agentName, options.chatId ?? null, nextWorkspaceTabId())
        )
      }
      forceControllerRender()
    }
  )
  // Faithful to the real openAgentConversationTarget: `keepNavItem` (passed by
  // App's drawer-aware wrapper) surfaces the chat WITHOUT flipping navItem;
  // otherwise it ejects to the full-screen chat route.
  const handleOpenNotification = vi.fn(
    (
      notification: { kind?: string; agentName?: string; chatId?: string },
      options: { keepNavItem?: boolean } = {}
    ) => {
      // Faithful routing: workflow notifications navigate to the plugins section;
      // sdk notifications navigate away without touching the agent chat state.
      if (notification.kind === 'workflow_completed') {
        clearAppsPicker()
        setWorkspaceTabs((state: WorkspaceState) =>
          openSettingsTab(state, { id: nextWorkspaceTabId(), section: 'plugins' })
        )
        forceControllerRender()
        return Promise.resolve()
      }
      if (notification.kind === 'sdk_notification') return Promise.resolve()
      controller.selectedAgent = notification.agentName ?? controller.selectedAgent
      controller.activeChatId = notification.chatId ?? null
      if (!options.keepNavItem) {
        clearAppsPicker()
        setWorkspaceTabs((state: WorkspaceState) =>
          activateChatState(
            state,
            controller.selectedAgent,
            notification.chatId ?? null,
            nextWorkspaceTabId()
          )
        )
      }
      forceControllerRender()
      return Promise.resolve()
    }
  )
  controller = {
    booting: false,
    initialExperienceLoading: false,
    busy: false,
    statusText: '',
    statusTone: 'info',
    isAuthenticated: true,
    sessionGeneration: 1,
    authenticatedPrincipalIdentity: 'user-a:user-a@example.com',
    me: { id: 'user-a', email: 'user-a@example.com', name: 'User A', teamId: 'team-a' },
    currentTeamId: 'team-a',
    navItem: DESKTOP_ROUTES.chat,
    selectedAgent: null,
    selectedAgentRoute: null,
    selectedContext: null,
    selectedTeam: null,
    workspaceTabs: createWorkspaceTabsState('chat-tab-1'),
    setWorkspaceTabs,
    getWorkspaceTabs: vi.fn(() => controller.workspaceTabs),
    activeWorkspaceTab: undefined,
    nextWorkspaceTabId,
    appsPickerActive: false,
    showAppsPicker,
    clearAppsPicker,
    activateWorkspaceChatTab: noop,
    navigationIntentSequence: 0,
    isNavigationIntentCurrent: vi.fn(sequence => sequence === controller.navigationIntentSequence),
    isChatProjectionCurrent: vi.fn(
      (agent, chatId) => agent === controller.selectedAgent && chatId === controller.activeChatId
    ),
    beginUserNavigationIntent: vi.fn(),
    openFilesSection,
    openPreviewSection,
    lastActiveChatTabId: null,
    rememberDrawerChatTab: vi.fn((id: string) => {
      if (!controller.workspaceTabs.tabs.some(tab => tab.id === id && tab.kind === 'chat')) {
        return false
      }
      controller.lastActiveChatTabId = id
      return true
    }),
    activeChatId: null,
    chatList: [],
    latestChatSessions: [],
    sessionsTableFeed: null,
    heldAgentRefs: [],
    mountSessionsTableFeed: () => () => undefined,
    notifications: [],
    toasts: [],
    pendingApprovals: [],
    composerImageAttachments: [],
    composerReferenceAttachments: [],
    groupedMessages: [],
    activeMessages: [],
    notificationActionById: {},
    sessionStateByChatId: {},
    sessionStateByChatKey: {},
    activityByMessageId: {},
    progressByMessageId: {},
    agentLastActiveByAgent: {},
    dependencyHealth: null,
    hasDependencyOutage: false,
    sessionRenewal: 'ok',
    desktopEnvironmentSetupComplete: false,
    pendingDesktopEnvironmentSetup: null,
    desktopReleaseStatus: null,
    showRuntimeConfigSelector: false,
    runtimeConfigMissing: false,
    authTransitioning: false,
    handleEnsureTeamContext: vi.fn(async () => false),
    getCurrentTeamId: vi.fn(() => 'team-a'),
    isHostAccessBlocked: vi.fn(() => false),
    artifactPresentationScope: 'fixture-scope',
    artifactPresentationRevision: 1,
    getHostAuthorityEpoch: vi.fn(() => 0),
    isArtifactPresentationScopeCurrent: vi.fn(() => true),
    chatPresentationRevision: 0,
    isChatPresentationCurrent: (chatId: string | null, agent: string | null, revision: number) =>
      controller.activeChatId === chatId &&
      controller.selectedAgent === agent &&
      controller.chatPresentationRevision === revision,
    handleSelectChatAgent,
    handleOpenNotification,
    handleNavSelect,
    handleLogout: vi.fn(),
    pushToast: vi.fn(),
    setStatus: noop,
    setBooting: noop,
    ...overrides,
  } as unknown as AppController
  // `navItem` is derived from the store (useReactiveController), so an override
  // that names a starting route is translated into the store state that derives
  // to it — never a hand-set `navItem` field.
  if (overrides.navItem) {
    const route = overrides.navItem
    if (route === DESKTOP_ROUTES.apps) {
      controller.appsPickerActive = true
    } else if (route === DESKTOP_ROUTES.files) {
      controller.workspaceTabs = openFilesTab(controller.workspaceTabs, { id: 'seed-files' })
    } else if (route !== DESKTOP_ROUTES.chat) {
      const section = settingsSectionForRoute(route)
      if (section) {
        controller.workspaceTabs = openSettingsTab(controller.workspaceTabs, {
          id: `seed-${section}`,
          section,
        })
      }
    }
  }
  deriveSessionUnion(controller as never)
  return controller
}

// dev extended ChatMetadata (SidebarChatEntry's base) with the now-required
// createdAt/updatedAt/messageCount fields; the fixture carries them so it
// matches vm.chatList's real shape. The values are inert for these tests,
// which assert on the displayed title.
const CHAT_LIST_TS = '2024-01-01T00:00:00.000Z'
const CHAT_LIST = [
  {
    id: 'chat-1',
    title: 'First chat',
    agentRef: 'alpha',
    createdAt: CHAT_LIST_TS,
    updatedAt: CHAT_LIST_TS,
    messageCount: 0,
  },
  {
    id: 'chat-2',
    title: 'Second chat',
    agentRef: 'alpha',
    createdAt: CHAT_LIST_TS,
    updatedAt: CHAT_LIST_TS,
    messageCount: 0,
  },
]

function renderApp(ui: ReactElement) {
  const queryClient = new QueryClient({ defaultOptions: desktopQueryDefaults })
  return render(ui, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>{children}</AgentTaskTrackerProvider>
      </QueryClientProvider>
    ),
  })
}

describe('App chat drawer — reopen preserves the last-viewed chat', () => {
  let currentController: AppController

  beforeEach(() => {
    vi.clearAllMocks()
    sidebarHarness.props = null
    sandboxUiPageHarness.props = null
    appHeaderHarness.props = null
    appHeaderHarness.openNotification = null
    appHeaderHarness.notifications = []
    appHeaderHarness.unreadNotificationCount = 0
    currentController = makeController()
    vi.mocked(useAppController).mockImplementation(() => useReactiveController(currentController))
    Object.defineProperty(window, 'clerum', {
      configurable: true,
      value: {
        shortcuts: { onCommand: vi.fn(() => vi.fn()) },
        app: { rendererReady: vi.fn().mockResolvedValue(undefined) },
        sandboxUi: {
          listApps: vi.fn().mockResolvedValue({ apps: [] }),
          listPendingDeepLinks: vi.fn().mockResolvedValue({ links: [] }),
          clearPendingDeepLinks: vi.fn().mockResolvedValue(undefined),
          onDeepLink: vi.fn(() => vi.fn()),
          onSessionInvalidated: vi.fn(() => vi.fn()),
          setVisible: vi.fn().mockResolvedValue(undefined),
          setBounds: vi.fn().mockResolvedValue(undefined),
          focusActive: vi.fn().mockResolvedValue(true),
          close: vi.fn().mockResolvedValue(undefined),
        },
      } as unknown as Window['clerum'],
    })
  })

  afterEach(() => {
    cleanup()
    delete (window as { clerum?: unknown }).clerum
    resetComposerDraftStore()
    semanticViewHarness.enabled = false
    semanticViewHarness.searchEnabled = false
    semanticViewHarness.canShow = null
  })

  it('contains a single failed semantic build at the real App model seam', () => {
    const lifetime = presentationLifetimeFor(document)
    lifetime.reset()
    lifetime.publish(
      { account: 'fixture-account', epoch: 9000, generation: 9000 },
      lifetime.capture()
    )
    currentController.selectedAgent = 'agent-x'
    currentController.activeChatId = 'chat-1'
    currentController.activeMessages = [
      { id: 'broken', role: 'assistant', content: 'fixture-semantic-failure', timestamp: 1 },
      { id: 'neighbor', role: 'assistant', content: 'neighbor remains', timestamp: 2 },
    ]
    currentController.groupedMessages = [
      { role: 'assistant', items: currentController.activeMessages },
    ]
    semanticViewHarness.enabled = true
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const view = renderApp(<App />)
    const page = screen.getByTestId('chat-page-surface')
    expect(page.getAttribute('data-semantic-successes')).toBe('neighbor')
    expect(page.getAttribute('data-semantic-failures')).toBe('broken')
    expect(screen.getByText('Could not display Markdown.')).toBeTruthy()
    expect(document.getElementById('chat-message-broken')).not.toBeNull()
    expect(screen.getByText('neighbor remains')).toBeTruthy()
    expect(screen.getAllByRole('button', { name: 'Copy text' })).toHaveLength(2)
    expect(screen.queryByText('fixture semantic failure')).toBeNull()
    expect(semanticFailureAttempts).toHaveBeenCalled()
    const before = semanticFailureAttempts.mock.calls.length
    const loaded = currentController.activeMessages
    currentController.chatMessagesLoading = true
    currentController.activeMessages = []
    view.rerender(<App />)
    currentController.chatMessagesLoading = false
    currentController.activeMessages = loaded
    view.rerender(<App />)
    expect(semanticFailureAttempts.mock.calls.length).toBe(before)
    currentController.activeMessages = [
      ...currentController.activeMessages,
      { id: 'other', role: 'assistant', content: 'another message', timestamp: 3 },
    ]
    currentController.groupedMessages = [
      { role: 'assistant', items: currentController.activeMessages },
    ]
    view.rerender(<App />)
    expect(semanticFailureAttempts.mock.calls.length).toBe(before)
    expect(screen.getByTestId('chat-page-surface').getAttribute('data-semantic-failures')).toBe(
      'broken'
    )
    currentController.activeMessages = currentController.activeMessages.map(message =>
      message.id === 'broken' ? { ...message, content: 'recovered message' } : message
    )
    currentController.groupedMessages = [
      { role: 'assistant', items: currentController.activeMessages },
    ]
    view.rerender(<App />)
    expect(screen.queryByText('Could not display Markdown.')).toBeNull()
    expect(screen.getByText('recovered message')).toBeTruthy()
    act(() => lifetime.reset())
  })

  it('keeps failed Markdown out of real local search while adjacent and recovered messages remain searchable', async () => {
    const lifetime = presentationLifetimeFor(document)
    lifetime.reset()
    lifetime.publish(
      { account: 'fixture-account', epoch: 9000, generation: 9000 },
      lifetime.capture()
    )
    currentController.selectedAgent = 'agent-x'
    currentController.activeChatId = 'chat-1'
    currentController.activeMessages = [
      {
        id: 'broken',
        role: 'assistant',
        content: 'fixture-semantic-failure uniqueneedle',
        timestamp: 1,
      },
      { id: 'neighbor', role: 'assistant', content: 'neighbor remains', timestamp: 2 },
    ]
    currentController.groupedMessages = [
      { role: 'assistant', items: currentController.activeMessages },
    ]
    semanticViewHarness.enabled = true
    semanticViewHarness.searchEnabled = true
    let openSearch: (() => void) | undefined
    window.clerum.shortcuts.onCommand = vi.fn(callback => {
      openSearch = () => callback('search.current', 'host')
      return () => {}
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const view = renderApp(<App />)
    expect(semanticFailureAttempts).toHaveBeenCalled()
    expect(screen.getByTestId('chat-page-surface').getAttribute('data-semantic-failures')).toBe(
      'broken'
    )
    expect(openSearch).toBeDefined()
    act(() => openSearch!())
    const search = await screen.findByRole('textbox', { name: 'Find in current chat' })
    const searchBox = screen.getByRole('search', { name: 'Search loaded chat messages' })
    fireEvent.change(search, { target: { value: 'neighbor' } })
    await waitFor(() => expect(searchBox.textContent).toContain('1/1'))
    fireEvent.change(search, { target: { value: 'uniqueneedle' } })
    await waitFor(() => expect(searchBox.textContent).toContain('0/0'))
    currentController.activeMessages = currentController.activeMessages.map(message =>
      message.id === 'broken' ? { ...message, content: 'recovered uniqueneedle' } : message
    )
    currentController.groupedMessages = [
      { role: 'assistant', items: currentController.activeMessages },
    ]
    view.rerender(<App />)
    await waitFor(() => expect(searchBox.textContent).toContain('1/1'))
    act(() => lifetime.reset())
  })

  it('rejects an old semantic status after a same-host chat switch and return', () => {
    const lifetime = presentationLifetimeFor(document)
    lifetime.reset()
    lifetime.publish(
      { account: 'fixture-account', epoch: 9000, generation: 9000 },
      lifetime.capture()
    )
    currentController.selectedAgent = 'agent-x'
    currentController.activeChatId = 'chat-1'
    currentController.activeMessages = [
      { id: 'broken', role: 'assistant', content: 'fixture-semantic-failure', timestamp: 1 },
    ]
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const view = renderApp(<App />)
    const old = semanticViewHarness.canShow!
    expect(old('broken', 'fixture-semantic-failure')).toBe(true)
    currentController.activeChatId = 'chat-2'
    currentController.chatPresentationRevision += 1
    view.rerender(<App />)
    expect(old('broken', 'fixture-semantic-failure')).toBe(false)
    currentController.activeChatId = 'chat-1'
    currentController.chatPresentationRevision += 1
    view.rerender(<App />)
    expect(old('broken', 'fixture-semantic-failure')).toBe(false)
    act(() => lifetime.reset())
  })

  it('reopening the drawer keeps the switched-to chat instead of re-seeding the origin', () => {
    currentController = makeController({
      selectedAgent: 'alpha',
      activeChatId: 'chat-1',
      navItem: DESKTOP_ROUTES.chat,
      chatList: CHAT_LIST,
    } as Partial<AppController>)
    const { rerender } = renderApp(<App />)

    // Open a second real tab (chat-2), then return to chat-1 — mirrors a user
    // who has both conversations open and is viewing chat-1 when they launch.
    act(() => {
      currentController.activeChatId = 'chat-2'
      rerender(<App />)
    })
    act(() => {
      currentController.activeChatId = 'chat-1'
      rerender(<App />)
    })

    // Launch the app from chat-1: seeds + opens the drawer with chat-1 active.
    act(() => {
      sidebarHarness.props?.onOpenSandboxUiApp?.({
        appRef: 'ns/app',
        label: 'App',
        defaultPath: '/',
      })
    })
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true)
    expect(screen.getByRole('button', { name: 'Open chats' }).textContent).toContain('First chat')

    // Switch to chat-2 in the drawer switcher.
    const beginUserNavigationIntent = currentController.beginUserNavigationIntent as ReturnType<
      typeof vi.fn
    >
    const intentAdvancesBeforeSwitch = beginUserNavigationIntent.mock.calls.length
    act(() => fireEvent.click(screen.getByRole('button', { name: 'Open chats' })))
    act(() => fireEvent.click(screen.getByRole('option', { name: 'Second chat' })))
    expect(beginUserNavigationIntent).toHaveBeenCalledTimes(intentAdvancesBeforeSwitch + 1)
    expect(screen.getByRole('button', { name: 'Open chats' }).textContent).toContain('Second chat')

    // Close the drawer, then reopen it.
    act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(false)
    act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true)

    // Reopen must preserve chat-2, not jump back to the chat-1 origin.
    expect(screen.getByRole('button', { name: 'Open chats' }).textContent).toContain('Second chat')
  })

  describe('chat link activation wiring', () => {
    const FOLDER_A = '0123456789abcdef0123456789abcdef'
    const FOLDER_B = 'fedcba9876543210fedcba9876543210'
    let userNavigationGeneration = 0

    // The fence and the toast come from their real producers: a fence stub that
    // is always current cannot show a stale resolve being dropped, and a toast
    // spy cannot show the message reaching the screen.
    function useControllerWithRealLinkProducers(controller: AppController): AppController {
      const navigation = useNavigationController()
      const toasts = useToastController()
      Object.assign(controller, {
        beginUserNavigationIntent: navigation.beginUserNavigationIntent,
        navigationIntentSequence: navigation.navigationIntentSequence,
        isNavigationIntentCurrent: navigation.isNavigationIntentCurrent,
        pushToast: toasts.pushToast,
        dismissToast: toasts.dismissToast,
        toasts: toasts.toasts,
      })
      return useReactiveController(controller)
    }

    function renderChatDrawer(
      resolveForNavigation: Window['clerum']['gfs']['resolveForNavigation']
    ) {
      userNavigationGeneration = 0
      const openUrl = vi.fn().mockResolvedValue(undefined)
      Object.assign(window.clerum, {
        gfs: {
          advanceUserNavigationGeneration: () => ++userNavigationGeneration,
          getUserNavigationGeneration: () => userNavigationGeneration,
          resolveForNavigation,
        },
      })
      Object.assign(window.clerum.app, { openUrl })
      currentController = makeController({
        selectedAgent: 'alpha',
        activeChatId: 'chat-1',
        navItem: DESKTOP_ROUTES.chat,
        chatList: CHAT_LIST,
      } as Partial<AppController>)
      vi.mocked(useAppController).mockImplementation(() =>
        useControllerWithRealLinkProducers(currentController)
      )
      renderApp(<App />)
      act(() => {
        sidebarHarness.props?.onOpenSandboxUiApp?.({
          appRef: 'ns/app',
          label: 'App',
          defaultPath: '/',
        })
      })
      expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true)
      return { openUrl }
    }

    async function clickChatLink(href: string) {
      chatLinkHarness.href = href
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Activate chat link' }))
      })
    }

    it('routes a chat link activated in the drawer through the fenced resolve to a Files tab', async () => {
      const folder = await resolveResource(resolvedDirectory(FOLDER_A, 'Shared folder'))
      const resolveForNavigation = vi
        .fn()
        .mockResolvedValue({ status: 'resolved', resource: folder })
      renderChatDrawer(resolveForNavigation)

      await clickChatLink(`gfs://main/${FOLDER_A}`)

      expect(resolveForNavigation.mock.calls).toEqual([[`gfs://main/${FOLDER_A}`]])
      const active = activeWorkspaceTab(currentController.workspaceTabs)
      expect(active?.kind).toBe('files')
      expect(active?.files?.path).toBe(folder.gfsUri)
    })

    it('drops a resolve that a newer chat link click superseded', async () => {
      const folders: Record<string, Awaited<ReturnType<typeof resolveResource>>> = {
        [`gfs://main/${FOLDER_A}`]: await resolveResource(resolvedDirectory(FOLDER_A, 'Older')),
        [`gfs://main/${FOLDER_B}`]: await resolveResource(resolvedDirectory(FOLDER_B, 'Newer')),
      }
      const pending = new Map<string, () => void>()
      const resolveForNavigation = vi.fn(
        (uri: string) =>
          new Promise(resolve => {
            pending.set(uri, () => resolve({ status: 'resolved', resource: folders[uri] }))
          })
      )
      renderChatDrawer(resolveForNavigation as Window['clerum']['gfs']['resolveForNavigation'])

      await clickChatLink(`gfs://main/${FOLDER_A}`)
      await clickChatLink(`gfs://main/${FOLDER_B}`)
      await act(async () => pending.get(`gfs://main/${FOLDER_B}`)?.())
      await act(async () => pending.get(`gfs://main/${FOLDER_A}`)?.())

      const fileTabs = currentController.workspaceTabs.tabs
        .filter(tab => tab.kind === 'files')
        .map(tab => tab.files?.path)
      expect(fileTabs).toEqual([folders[`gfs://main/${FOLDER_B}`]!.gfsUri])
      expect(activeWorkspaceTab(currentController.workspaceTabs)?.files?.path).toBe(
        folders[`gfs://main/${FOLDER_B}`]!.gfsUri
      )
    })

    it('shows the unavailable toast and leaves the tabs alone when the resolve fails', async () => {
      renderChatDrawer(vi.fn().mockResolvedValue({ status: 'unavailable' }))
      const tabsBefore = currentController.workspaceTabs

      await clickChatLink(`gfs://main/${FOLDER_A}`)

      expect(screen.getByRole('alert').textContent).toContain(CHAT_GFS_LINK_UNAVAILABLE_MESSAGE)
      expect(currentController.workspaceTabs).toBe(tabsBefore)
    })

    it('hands a web link to the system browser without resolving it', async () => {
      const resolveForNavigation = vi.fn()
      const { openUrl } = renderChatDrawer(resolveForNavigation)

      await clickChatLink('https://example.com/docs')

      expect(openUrl.mock.calls).toEqual([['https://example.com/docs']])
      expect(resolveForNavigation).not.toHaveBeenCalled()
    })
  })

  it('binds a Files New Chat prefill to the exact chat tab created by the App', async () => {
    const folder = await resolveResource(
      resolvedDirectory('0123456789abcdef0123456789abcdef', 'Shared folder')
    )
    let workspaceTabs = openFilesTab(createEmptyWorkspaceTabsState(), {
      id: 'files-resource-tab',
      path: folder.gfsUri,
    })
    workspaceTabs = openFilesTab(workspaceTabs, { id: 'files-empty-tab', path: null })
    workspaceTabs = selectWorkspaceTab(workspaceTabs, 'files-resource-tab')
    currentController = makeController({
      selectedAgent: 'agent-a',
      activeChatId: null,
      workspaceTabs,
      chatList: CHAT_LIST,
    } as Partial<AppController>)

    renderApp(<App />)
    expect(appHeaderHarness.props?.drawerAvailable).toBe(true)
    act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
    act(() => sidebarHarness.props?.onNewChat?.())

    const composer = await screen.findByTestId('chat-page-surface')
    const destinationTabId = composer.getAttribute('data-workspace-chat-tab-id')
    expect(destinationTabId).toBeTruthy()
    await waitFor(() => expect(composer.getAttribute('data-composer-draft')).toBe(folder.gfsUri))
    const destination = currentController.workspaceTabs.tabs.find(
      tab => tab.id === destinationTabId
    )
    expect(destination?.draftOwnerId).toBeTruthy()
    expect(getComposerDraft(null, 'agent-a', destination!.draftOwnerId)).toBe(folder.gfsUri)
    expect(getComposerDraft(null, 'agent-a')).toBe('')
  })

  it('hides already-delivered notifications after a Host is revoked', () => {
    const notification = {
      id: 'approval-1',
      kind: 'approval_required',
      agentName: 'alpha',
      text: 'Approval required',
      timestamp: 1,
      read: false,
    } as AppNotification
    let hostBlocked = false
    let hostAuthorityRevision = 0
    const isHostAccessBlocked = vi.fn(() => hostBlocked)
    currentController = makeController({
      notifications: [notification],
      isHostAccessBlocked,
      hostAuthorityRevision,
    } as Partial<AppController>)

    const { rerender } = renderApp(<App />)

    expect(appHeaderHarness.notifications).toEqual([notification])
    expect(appHeaderHarness.unreadNotificationCount).toBe(1)

    act(() => {
      hostBlocked = true
      hostAuthorityRevision += 1
      currentController.hostAuthorityRevision = hostAuthorityRevision
      rerender(<App />)
    })

    expect(appHeaderHarness.notifications).toEqual([])
    expect(appHeaderHarness.unreadNotificationCount).toBe(0)
  })

  // The header's "Open chat in full screen" CTA must EJECT the drawer's ACTIVE
  // conversation — the one the user switched to inside the drawer, not the launch
  // origin — to the full-screen chat route. That is the non-drawer branch of
  // revealChatViewTab (leaveSandboxForChat + a selection WITHOUT keepNavItem),
  // not the in-drawer swap. Launch from chat-1 but switch to chat-2 first, so the
  // origin and the active chat differ: only then does asserting the eject carries
  // chat-2 prove that the switched-to conversation survives the expansion (with
  // both equal, an eject that hard-coded the origin would pass just the same).
  it('ejects the switched-to drawer conversation (chat-2) to the full-screen chat route on "Open chat in full screen"', () => {
    currentController = makeController({
      selectedAgent: 'alpha',
      activeChatId: 'chat-1',
      navItem: DESKTOP_ROUTES.chat,
      chatList: CHAT_LIST,
    } as Partial<AppController>)
    const { rerender } = renderApp(<App />)

    // Open both conversations as real tabs (chat-2, then back to chat-1) so the
    // drawer switcher lists both — the user has chat-2 open and is viewing chat-1
    // when they launch.
    act(() => {
      currentController.activeChatId = 'chat-2'
      rerender(<App />)
    })
    act(() => {
      currentController.activeChatId = 'chat-1'
      rerender(<App />)
    })

    // Launch from chat-1: the drawer opens over the live embed on the apps route.
    act(() => {
      sidebarHarness.props?.onOpenSandboxUiApp?.({
        appRef: 'ns/app',
        label: 'App',
        defaultPath: '/',
      })
    })
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true)
    expect(currentController.navItem).toBe(DESKTOP_ROUTES.apps)
    expect(screen.getByRole('button', { name: 'Collapse chat drawer' })).toBeTruthy()

    // Switch to chat-2 in the drawer switcher — the conversation that must survive
    // the expansion. Prove it landed through the real switcher AND the rendered
    // ChatPage surface (its active-chat id), not the controller mock.
    act(() => fireEvent.click(screen.getByRole('button', { name: 'Open chats' })))
    act(() => fireEvent.click(screen.getByRole('option', { name: 'Second chat' })))
    expect(screen.getByRole('button', { name: 'Open chats' }).textContent).toContain('Second chat')
    const drawerSurface = screen.getByTestId('chat-page-surface')
    expect(drawerSurface.getAttribute('data-active-chat-id')).toBe('chat-2')
    const focusBeforeExpand = Number(drawerSurface.getAttribute('data-composer-focus-request-id'))

    // Ignore the selections the switch itself performed; assert only on the CTA.
    vi.mocked(currentController.handleSelectChatAgent).mockClear()

    act(() => fireEvent.click(screen.getByRole('button', { name: 'Open chat in full screen' })))

    // Ejected to the full-screen chat route, carrying chat-2 (the switched-to
    // conversation), NOT the chat-1 launch origin. Assert the RENDERED full-screen
    // conversation surface and the composer-focus pulse the CTA fires — the two
    // things the expansion is supposed to hand off.
    expect(currentController.navItem).toBe(DESKTOP_ROUTES.chat)
    const fullScreenSurface = screen.getByTestId('chat-page-surface')
    expect(fullScreenSurface.getAttribute('data-active-chat-id')).toBe('chat-2')
    expect(
      Number(fullScreenSurface.getAttribute('data-composer-focus-request-id'))
    ).toBeGreaterThan(focusBeforeExpand)
    // The eject uses the non-drawer branch: the mock only flips navItem when the
    // selection omits keepNavItem, so this pins the eject path (not the in-drawer
    // swap) and confirms the selection targets chat-2.
    expect(currentController.handleSelectChatAgent).toHaveBeenLastCalledWith(
      'alpha',
      expect.objectContaining({ chatId: 'chat-2' })
    )
    expect(
      vi.mocked(currentController.handleSelectChatAgent).mock.calls.at(-1)?.[1]?.keepNavItem
    ).not.toBe(true)
    // The drawer unmounts once the embed is torn down: its collapse CTA is gone.
    expect(screen.queryByRole('button', { name: 'Collapse chat drawer' })).toBeNull()
  })

  // The drawer's not-ready subtree is `inert`, and a `focus()` fired inside an
  // inert subtree is a silent no-op. So the `chat.switcher` shortcut (which opens
  // the drawer, then opens+focuses the switcher) must defer the open until the
  // embed acks its bounds and the drawer is READY — bumping on visibility alone
  // would open the option list while still inert, leaving it unfocused. This pins
  // that ordering at the observable level: options appear only after ready.
  it('defers the chat.switcher open until the drawer is ready, not merely visible', async () => {
    currentController = makeController({
      selectedAgent: 'alpha',
      activeChatId: 'chat-1',
      navItem: DESKTOP_ROUTES.chat,
      chatList: CHAT_LIST,
    } as Partial<AppController>)
    let commandCb: ((commandId: string, source: string) => void) | null = null
    Object.defineProperty(window, 'clerum', {
      configurable: true,
      value: {
        shortcuts: {
          onCommand: vi.fn((cb: (commandId: string, source: string) => void) => {
            commandCb = cb
            return vi.fn()
          }),
        },
        app: { rendererReady: vi.fn().mockResolvedValue(undefined) },
        sandboxUi: {
          listApps: vi.fn().mockResolvedValue({ apps: [] }),
          listPendingDeepLinks: vi.fn().mockResolvedValue({ links: [] }),
          clearPendingDeepLinks: vi.fn().mockResolvedValue(undefined),
          onDeepLink: vi.fn(() => vi.fn()),
          onSessionInvalidated: vi.fn(() => vi.fn()),
          setVisible: vi.fn().mockResolvedValue(undefined),
          setBounds: vi.fn().mockResolvedValue(undefined),
          focusActive: vi.fn().mockResolvedValue(true),
          open: vi.fn().mockResolvedValue(undefined),
          close: vi.fn().mockResolvedValue(undefined),
        },
      } as unknown as Window['clerum'],
    })

    renderApp(<App />)

    // Launch the app and mark the embed mounted so `chat.switcher` (eligibility
    // `app-mounted`) is dispatchable, then manually close the drawer so the
    // shortcut takes the "open the drawer first, defer focus" branch.
    act(() => {
      sidebarHarness.props?.onOpenSandboxUiApp?.({
        appRef: 'ns/app',
        label: 'App',
        defaultPath: '/',
      })
    })
    // main mounts the launch.
    await waitFor(() => {
      const state = sandboxUiPageHarness.props!.embed.getSnapshot()
      expect(state.owner && state.views.get(state.owner)?.phase).toBe('mounted')
    })
    act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(false)

    // Fire the shortcut: the drawer reopens but has NOT acked its bounds, so its
    // subtree is inert. The switcher must stay CLOSED — no options rendered yet.
    act(() => commandCb?.('chat.switcher', 'shortcut-host'))
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true)
    expect(screen.queryByRole('option')).toBeNull()

    // Embed acks its bounds → drawer becomes ready (inert lifted) → the deferred
    // request fires and the switcher opens, now focusable.
    act(() => sandboxUiPageHarness.props?.onEmbedBoundsApplied?.())
    expect(screen.queryAllByRole('option').length).toBeGreaterThan(0)
  })

  // `composer.focus` (Mod+Shift+L) must reach the loaded composer shown IN the
  // drawer, not only the full-screen chat route. The command's reveal is already
  // drawer-aware (revealChatViewTab with keepNavItem); the eligibility gate was
  // the only thing pinning it to `navItem === chat`. With the app live and the
  // drawer showing a loaded chat, the command must run through in-drawer chat
  // selection instead of being dropped as ineligible.
  it('runs composer.focus against the loaded chat shown in the drawer', () => {
    currentController = makeController({
      selectedAgent: 'alpha',
      activeChatId: 'chat-1',
      navItem: DESKTOP_ROUTES.chat,
      chatList: CHAT_LIST,
    } as Partial<AppController>)
    let commandCb: ((commandId: string, source: string) => void) | null = null
    Object.defineProperty(window, 'clerum', {
      configurable: true,
      value: {
        shortcuts: {
          onCommand: vi.fn((cb: (commandId: string, source: string) => void) => {
            commandCb = cb
            return vi.fn()
          }),
        },
        app: { rendererReady: vi.fn().mockResolvedValue(undefined) },
        sandboxUi: {
          listApps: vi.fn().mockResolvedValue({ apps: [] }),
          listPendingDeepLinks: vi.fn().mockResolvedValue({ links: [] }),
          clearPendingDeepLinks: vi.fn().mockResolvedValue(undefined),
          onDeepLink: vi.fn(() => vi.fn()),
          onSessionInvalidated: vi.fn(() => vi.fn()),
          setVisible: vi.fn().mockResolvedValue(undefined),
          setBounds: vi.fn().mockResolvedValue(undefined),
          focusActive: vi.fn().mockResolvedValue(true),
          close: vi.fn().mockResolvedValue(undefined),
        },
      } as unknown as Window['clerum'],
    })

    renderApp(<App />)

    // Launch from chat-1: drawer opens over the live embed with chat-1 active.
    act(() => {
      sidebarHarness.props?.onOpenSandboxUiApp?.({
        appRef: 'ns/app',
        label: 'App',
        defaultPath: '/',
      })
    })
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true)
    expect(currentController.navItem).toBe(DESKTOP_ROUTES.apps)

    // Ignore any selection the launch itself performed; assert only on the command.
    vi.mocked(currentController.handleSelectChatAgent).mockClear()

    act(() => commandCb?.('composer.focus', 'shortcut-host'))

    // Observable: the command was eligible in the drawer and reached in-drawer
    // chat selection (keepNavItem — it must not eject to the full-screen route).
    expect(currentController.handleSelectChatAgent).toHaveBeenLastCalledWith(
      'alpha',
      expect.objectContaining({ keepNavItem: true })
    )
    expect(currentController.navItem).toBe(DESKTOP_ROUTES.apps)
  })

  // A keyboard shortcut on the agent already selected is not a choice to wake
  // its host: with no chat in the drawer, the selection it makes must carry
  // `wake: false` (the controller then asks no wake; sending handles a cold
  // host). The positive witness is the same command with a chat, which opens
  // that chat through the chat switch instead.
  it('composer.focus in the drawer without a chat selects the agent without waking it', () => {
    currentController = makeController({
      selectedAgent: 'alpha',
      activeChatId: 'chat-1',
      navItem: DESKTOP_ROUTES.chat,
      chatList: CHAT_LIST,
    } as Partial<AppController>)
    let commandCb: ((commandId: string, source: string) => void) | null = null
    Object.defineProperty(window, 'clerum', {
      configurable: true,
      value: {
        shortcuts: {
          onCommand: vi.fn((cb: (commandId: string, source: string) => void) => {
            commandCb = cb
            return vi.fn()
          }),
        },
        app: { rendererReady: vi.fn().mockResolvedValue(undefined) },
        sandboxUi: {
          listApps: vi.fn().mockResolvedValue({ apps: [] }),
          listPendingDeepLinks: vi.fn().mockResolvedValue({ links: [] }),
          clearPendingDeepLinks: vi.fn().mockResolvedValue(undefined),
          onDeepLink: vi.fn(() => vi.fn()),
          onSessionInvalidated: vi.fn(() => vi.fn()),
          setVisible: vi.fn().mockResolvedValue(undefined),
          setBounds: vi.fn().mockResolvedValue(undefined),
          focusActive: vi.fn().mockResolvedValue(true),
          close: vi.fn().mockResolvedValue(undefined),
        },
      } as unknown as Window['clerum'],
    })

    renderApp(<App />)

    // Launch from chat-1: drawer opens over the live embed with chat-1 active.
    act(() => {
      sidebarHarness.props?.onOpenSandboxUiApp?.({
        appRef: 'ns/app',
        label: 'App',
        defaultPath: '/',
      })
    })
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true)
    expect(currentController.navItem).toBe(DESKTOP_ROUTES.apps)

    // The drawer's chat is closed (e.g. deleted): only the agent stays selected.
    act(() => {
      currentController.activeChatId = null
      forceControllerRender()
    })

    // Ignore any selection the launch itself performed; assert only on the command.
    vi.mocked(currentController.handleSelectChatAgent).mockClear()

    act(() => commandCb?.('composer.focus', 'shortcut-host'))

    // Observable: the command was eligible in the drawer and reached in-drawer
    // chat selection (keepNavItem — it must not eject to the full-screen route).
    const [agent, options] = vi.mocked(currentController.handleSelectChatAgent).mock.calls.at(-1)!
    expect(agent).toBe('alpha')
    expect(options).toMatchObject({ keepNavItem: true, wake: false })
    expect(options?.chatId).toBeUndefined()
  })

  it('reverts the notification tray to overlay form while the chat drawer is visible', () => {
    currentController = makeController({
      selectedAgent: 'alpha',
      activeChatId: 'chat-1',
      navItem: DESKTOP_ROUTES.chat,
      chatList: CHAT_LIST,
    } as Partial<AppController>)
    renderApp(<App />)

    // Launch from chat-1: the chat drawer becomes visible over the live embed.
    act(() => {
      sidebarHarness.props?.onOpenSandboxUiApp?.({
        appRef: 'ns/app',
        label: 'App',
        defaultPath: '/',
      })
    })
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true)
    // Both drawers share the same fixed right-rail rect, so the notification tray
    // must NOT use its drawer form while the chat drawer is up — it reverts to the
    // overlay/popover form (handled by the existing shell-overlay freeze).
    expect(appHeaderHarness.props?.notificationTrayMode).toBe('overlay')

    // Closing the chat drawer (app still mounted) restores the tray's drawer form.
    act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(false)
    expect(appHeaderHarness.props?.notificationTrayMode).toBe('drawer')
  })

  it('passes the measured embed edge to the notification drawer while chat is closed', () => {
    currentController = makeController({ navItem: DESKTOP_ROUTES.apps } as Partial<AppController>)
    renderApp(<App />)

    act(() => {
      sidebarHarness.props?.onOpenSandboxUiApp?.({
        appRef: 'ns/app',
        label: 'App',
        defaultPath: '/',
      })
      sandboxUiPageHarness.props?.onEmbedSlotRightChange?.(716)
    })

    expect(appHeaderHarness.props?.notificationTrayMode).toBe('drawer')
    expect(appHeaderHarness.props?.notificationTrayLeft).toBe(716)
  })

  it('keeps the notification rail boundary through a same-edge app reopen', () => {
    currentController = makeController({ navItem: DESKTOP_ROUTES.apps } as Partial<AppController>)
    renderApp(<App />)

    act(() => {
      sidebarHarness.props?.onOpenSandboxUiApp?.({
        appRef: 'ns/app-a',
        label: 'App A',
        defaultPath: '/',
      })
      sandboxUiPageHarness.props?.onEmbedSlotRightChange?.(716)
    })
    expect(appHeaderHarness.props?.notificationTrayLeft).toBe(716)

    // Back to apps: the embed is gone while the tab stays.
    act(() => sandboxUiPageHarness.props?.embed.dispatch({ type: 'backToApps' }))
    expect(appHeaderHarness.props?.notificationTrayMode).toBe('overlay')
    expect(appHeaderHarness.props?.notificationTrayLeft).toBeNull()

    act(() => {
      sidebarHarness.props?.onOpenSandboxUiApp?.({
        appRef: 'ns/app-b',
        label: 'App B',
        defaultPath: '/',
      })
    })

    // The real SandboxUiPage producer dedupes its unchanged 716px slot edge
    // until its next lifecycle. The titlebar must retain the existing boundary
    // while the refreshed embedded app reaches readiness.
    expect(appHeaderHarness.props?.notificationTrayMode).toBe('drawer')
    expect(appHeaderHarness.props?.notificationTrayLeft).toBe(716)

    act(() => sandboxUiPageHarness.props?.onEmbedSlotRightChange?.(744))
    expect(appHeaderHarness.props?.notificationTrayLeft).toBe(744)
  })

  // #2 — reconciler covers the drawer (minispec 04 approach A). The ChatThread
  // session list moves `vm.activeChatId` via switchToChat WITHOUT touching
  // chatViewTabs. Simulate that (mutate activeChatId as the vm would) and assert
  // the drawer switcher re-derives to the displayed chat.
  it('syncs the drawer switcher when the displayed chat changes outside the tab path', () => {
    currentController = makeController({
      selectedAgent: 'alpha',
      activeChatId: 'chat-1',
      navItem: DESKTOP_ROUTES.chat,
      chatList: CHAT_LIST,
    } as Partial<AppController>)
    const { rerender } = renderApp(<App />)

    // Launch from chat-1 → drawer opens on chat-1.
    act(() => {
      sidebarHarness.props?.onOpenSandboxUiApp?.({
        appRef: 'ns/app',
        label: 'App',
        defaultPath: '/',
      })
    })
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true)
    expect(screen.getByRole('button', { name: 'Open chats' }).textContent).toContain('First chat')

    // The ChatThread session list picks chat-2: switchToChat moves activeChatId
    // only — no tab-state call. The reconciler must re-derive the switcher.
    act(() => {
      currentController.activeChatId = 'chat-2'
      rerender(<App />)
    })

    expect(currentController.navItem).toBe(DESKTOP_ROUTES.apps)
    expect(screen.getByRole('button', { name: 'Open chats' }).textContent).toContain('Second chat')
  })

  // #3 — open-conversation gesture is drawer-aware (minispec 04 approach C). An
  // approval on a background chat, opened from the tray, must surface in the
  // drawer (navItem stays apps) instead of ejecting to the full-screen route.
  it('surfaces an open-conversation gesture in the drawer instead of ejecting', async () => {
    currentController = makeController({
      selectedAgent: 'alpha',
      activeChatId: 'chat-1',
      navItem: DESKTOP_ROUTES.chat,
      chatList: CHAT_LIST,
    } as Partial<AppController>)
    const { rerender } = renderApp(<App />)

    // Launch from chat-1 → drawer open, app live, navItem apps.
    act(() => {
      sidebarHarness.props?.onOpenSandboxUiApp?.({
        appRef: 'ns/app',
        label: 'App',
        defaultPath: '/',
      })
    })
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true)
    expect(currentController.navItem).toBe(DESKTOP_ROUTES.apps)

    // Open the conversation the approval is on (chat-2, a background chat) via the
    // notification tray's gesture.
    await act(async () => {
      await appHeaderHarness.openNotification?.({
        id: 'n1',
        kind: 'approval_required',
        agentName: 'alpha',
        chatId: 'chat-2',
      } as unknown as Parameters<NonNullable<typeof appHeaderHarness.openNotification>>[0])
    })
    act(() => rerender(<App />))

    // Observable: the drawer now shows the approval's chat AND we did not eject
    // to the full-screen chat route.
    expect(currentController.navItem).toBe(DESKTOP_ROUTES.apps)
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true)
    expect(currentController.activeChatId).toBe('chat-2')
    expect(currentController.handleOpenNotification).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 'chat-2' }),
      { keepNavItem: true }
    )
    expect(screen.getByRole('button', { name: 'Open chats' }).textContent).toContain('Second chat')
  })

  // #3b — cross-team gesture must EJECT to full-screen, not surface in the drawer.
  // `handleOpenNotificationInDrawer` only surfaces in-drawer when the notification's
  // team matches the current one; a cross-team conversation tears the embed down on
  // the team switch, so opening the drawer would flash it and leave chatDrawerOpen
  // stuck. With teamId 'team-b' (the harness getCurrentTeamId is 'team-a') the wrap
  // must fall back to the plain handleOpenNotification WITHOUT keepNavItem.
  it('ejects a cross-team open-conversation gesture instead of surfacing it in the drawer', async () => {
    currentController = makeController({
      selectedAgent: 'alpha',
      activeChatId: null,
      navItem: DESKTOP_ROUTES.chat,
      chatList: CHAT_LIST,
    } as Partial<AppController>)
    const { rerender } = renderApp(<App />)

    // Launch from the picker (no origin) → app live, apps route, drawer CLOSED.
    act(() => {
      sidebarHarness.props?.onOpenSandboxUiApp?.({
        appRef: 'ns/app',
        label: 'App',
        defaultPath: '/',
      })
    })
    expect(currentController.navItem).toBe(DESKTOP_ROUTES.apps)
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(false)

    // The approval is on a chat in a DIFFERENT team (team-b vs the harness team-a).
    await act(async () => {
      await appHeaderHarness.openNotification?.({
        id: 'n2',
        kind: 'approval_required',
        agentName: 'alpha',
        chatId: 'chat-2',
        teamId: 'team-b',
      } as unknown as Parameters<NonNullable<typeof appHeaderHarness.openNotification>>[0])
    })
    act(() => rerender(<App />))

    // The drawer never opened, and the gesture ran through the plain path WITHOUT
    // keepNavItem — the eject the full-screen route needs so a team switch survives.
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(false)
    expect(currentController.handleOpenNotification).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 'chat-2' }),
      undefined
    )
  })

  // Regression for the C wrap opening the drawer for EVERY notification kind: it
  // must only open for gestures that actually surface in the drawer, not for the
  // kinds handleOpenNotification navigates away for (workflow_completed → plugins,
  // sdk_notification → its target). Otherwise the drawer flashes and chatDrawerOpen
  // gets stuck true.
  it('does not open the drawer for notifications that navigate away (workflow / sdk)', async () => {
    currentController = makeController({
      selectedAgent: 'alpha',
      activeChatId: null,
      navItem: DESKTOP_ROUTES.chat,
      chatList: CHAT_LIST,
    } as Partial<AppController>)
    const { rerender } = renderApp(<App />)

    // Launch from the picker (no origin) → app live, apps route, drawer CLOSED.
    act(() => {
      sidebarHarness.props?.onOpenSandboxUiApp?.({
        appRef: 'ns/app',
        label: 'App',
        defaultPath: '/',
      })
    })
    expect(currentController.navItem).toBe(DESKTOP_ROUTES.apps)
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(false)

    // sdk_notification navigates to its own target — must NOT open the drawer.
    await act(async () => {
      await appHeaderHarness.openNotification?.({
        id: 's1',
        kind: 'sdk_notification',
      } as unknown as Parameters<NonNullable<typeof appHeaderHarness.openNotification>>[0])
    })
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(false)

    // workflow_completed navigates to plugins; returning to apps must NOT find a
    // drawer the user never asked for (the "stuck true" symptom).
    await act(async () => {
      await appHeaderHarness.openNotification?.({
        id: 'w1',
        kind: 'workflow_completed',
      } as unknown as Parameters<NonNullable<typeof appHeaderHarness.openNotification>>[0])
    })
    act(() => {
      currentController.navItem = DESKTOP_ROUTES.apps
      rerender(<App />)
    })
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(false)
  })

  // An agent-conversation notification with an empty agentName has nothing to
  // load — the controller bails on `if (!targetAgent) return`. The in-drawer wrap
  // re-encodes that routing, so it must mirror the same guard; otherwise it opens
  // the drawer and passes keepNavItem for a gesture that loads nothing, leaving the
  // drawer up with a blank composer.
  it('does not open the drawer for a conversation notification with an empty agentName', async () => {
    currentController = makeController({
      selectedAgent: 'alpha',
      activeChatId: null,
      navItem: DESKTOP_ROUTES.chat,
      chatList: CHAT_LIST,
    } as Partial<AppController>)
    const { rerender } = renderApp(<App />)

    // Launch from the picker (no origin) → app live, apps route, drawer CLOSED.
    act(() => {
      sidebarHarness.props?.onOpenSandboxUiApp?.({
        appRef: 'ns/app',
        label: 'App',
        defaultPath: '/',
      })
    })
    expect(currentController.navItem).toBe(DESKTOP_ROUTES.apps)
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(false)

    // Conversation notification whose agentName is blank → nothing to surface.
    await act(async () => {
      await appHeaderHarness.openNotification?.({
        id: 'n3',
        kind: 'approval_required',
        agentName: '   ',
        chatId: 'chat-2',
      } as unknown as Parameters<NonNullable<typeof appHeaderHarness.openNotification>>[0])
    })
    act(() => rerender(<App />))

    // The drawer never opened, and the gesture ran through the plain path WITHOUT
    // keepNavItem (the controller itself will then no-op on the empty agent).
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(false)
    expect(currentController.handleOpenNotification).toHaveBeenCalledWith(
      expect.objectContaining({ agentName: '   ' }),
      undefined
    )
  })
})

// Mini-spec 06 §3 — files is multi-instance, deduped by path. A plugin deep-link
// (`pluginSdk.onOpenGfsResource`, folder / non-previewable) opens or focuses a
// files tab AT that gfsUri; two distinct gfsUris yield two tabs, re-opening the
// same one focuses it. Driven through the real store producer (openFilesTab);
// asserted on the observable files-tab list (T4).
describe('App files multi-instance — deep-link opens by path (mini-spec 06 §3)', () => {
  let currentController: AppController
  let openGfsResourceCb:
    | ((resource: { kind: string; name: string; gfsUri: string; bytes: number }) => void)
    | null

  beforeEach(() => {
    vi.clearAllMocks()
    sidebarHarness.props = null
    sandboxUiPageHarness.props = null
    appHeaderHarness.props = null
    appHeaderHarness.openNotification = null
    openGfsResourceCb = null
    currentController = makeController()
    vi.mocked(useAppController).mockImplementation(() => useReactiveController(currentController))
    Object.defineProperty(window, 'clerum', {
      configurable: true,
      value: {
        shortcuts: { onCommand: vi.fn(() => vi.fn()) },
        app: { rendererReady: vi.fn().mockResolvedValue(undefined) },
        sandboxUi: {
          listApps: vi.fn().mockResolvedValue({ apps: [] }),
          listPendingDeepLinks: vi.fn().mockResolvedValue({ links: [] }),
          clearPendingDeepLinks: vi.fn().mockResolvedValue(undefined),
          onDeepLink: vi.fn(() => vi.fn()),
          onSessionInvalidated: vi.fn(() => vi.fn()),
          setVisible: vi.fn().mockResolvedValue(undefined),
          setBounds: vi.fn().mockResolvedValue(undefined),
          focusActive: vi.fn().mockResolvedValue(true),
          close: vi.fn().mockResolvedValue(undefined),
        },
        pluginSdk: {
          onOpenGfsResource: vi.fn(
            (
              cb: (resource: { kind: string; name: string; gfsUri: string; bytes: number }) => void
            ) => {
              openGfsResourceCb = cb
              return vi.fn()
            }
          ),
        },
      } as unknown as Window['clerum'],
    })
  })

  afterEach(() => {
    cleanup()
    delete (window as { clerum?: unknown }).clerum
  })

  it('opens two files tabs for two distinct gfsUris and focuses the existing one on re-open', () => {
    renderApp(<App />)
    const filesTabs = () => currentController.workspaceTabs.tabs.filter(t => t.kind === 'files')

    // Two distinct deep-links -> two separate files tabs, in open order.
    act(() =>
      openGfsResourceCb?.({ kind: 'directory', name: 'A', gfsUri: 'gfs://main/aaa', bytes: 0 })
    )
    act(() =>
      openGfsResourceCb?.({ kind: 'directory', name: 'B', gfsUri: 'gfs://main/bbb', bytes: 0 })
    )
    expect(filesTabs().map(t => t.files?.path)).toEqual(['gfs://main/aaa', 'gfs://main/bbb'])
    expect(currentController.navItem).toBe(DESKTOP_ROUTES.files)

    // Re-opening the FIRST gfsUri focuses the existing tab — no third tab.
    const firstId = filesTabs()[0]!.id
    act(() =>
      openGfsResourceCb?.({ kind: 'directory', name: 'A', gfsUri: 'gfs://main/aaa', bytes: 0 })
    )
    expect(filesTabs()).toHaveLength(2)
    expect(currentController.workspaceTabs.activeTabId).toBe(firstId)
  })
})

// R1-H3 — a plugin handing off a PREVIEWABLE non-image file (markdown, video, …)
// must open a PREVIEW tab directly, not a files tab seeded with that URI. The old
// image-mime-only branch sent everything else to openFilesSection, which seeded a
// files tab that immediately re-previewed and unmounted, leaving a tab that
// jumped back to preview whenever selected (a loop). The handoff now runs through
// the shared resolveGfsPreview, the same rule Files/sidebar use. Payloads are
// derived from the real producer (`openGfsResourcePayload`); tabs are asserted on
// the observable store (T4).
describe('App plugin previewable handoff — routes through resolveGfsPreview (R1-H3)', () => {
  let currentController: AppController
  let openGfsResourceCb:
    | ((resource: Awaited<ReturnType<typeof openGfsResourcePayload>>) => void)
    | null

  beforeEach(() => {
    vi.clearAllMocks()
    sidebarHarness.props = null
    sandboxUiPageHarness.props = null
    appHeaderHarness.props = null
    appHeaderHarness.openNotification = null
    openGfsResourceCb = null
    currentController = makeController()
    vi.mocked(useAppController).mockImplementation(() => useReactiveController(currentController))
    Object.defineProperty(window, 'clerum', {
      configurable: true,
      value: {
        shortcuts: { onCommand: vi.fn(() => vi.fn()) },
        app: { rendererReady: vi.fn().mockResolvedValue(undefined) },
        sandboxUi: {
          listApps: vi.fn().mockResolvedValue({ apps: [] }),
          listPendingDeepLinks: vi.fn().mockResolvedValue({ links: [] }),
          clearPendingDeepLinks: vi.fn().mockResolvedValue(undefined),
          onDeepLink: vi.fn(() => vi.fn()),
          onSessionInvalidated: vi.fn(() => vi.fn()),
          setVisible: vi.fn().mockResolvedValue(undefined),
          setBounds: vi.fn().mockResolvedValue(undefined),
          focusActive: vi.fn().mockResolvedValue(true),
          close: vi.fn().mockResolvedValue(undefined),
        },
        pluginSdk: {
          onOpenGfsResource: vi.fn(
            (cb: (resource: Awaited<ReturnType<typeof openGfsResourcePayload>>) => void) => {
              openGfsResourceCb = cb
              return vi.fn()
            }
          ),
        },
      } as unknown as Window['clerum'],
    })
  })

  afterEach(() => {
    cleanup()
    delete (window as { clerum?: unknown }).clerum
  })

  it('opens a preview tab (never a files tab) for a plugin markdown and a plugin video resource', async () => {
    const mdPayload = await openGfsResourcePayload(
      resolvedFile('md1', 'README.md', { gfsUri: 'gfs://main/md1' })
    )
    const videoPayload = await openGfsResourcePayload(
      resolvedFile('vid1', 'demo.mp4', { gfsUri: 'gfs://main/vid1' })
    )
    renderApp(<App />)
    const previewTabs = () => currentController.workspaceTabs.tabs.filter(t => t.kind === 'preview')
    const filesTabs = () => currentController.workspaceTabs.tabs.filter(t => t.kind === 'files')

    act(() => openGfsResourceCb?.(mdPayload))
    act(() => openGfsResourceCb?.(videoPayload))

    // Observable output: one preview tab per file, tagged with its detected kind.
    expect(previewTabs().map(t => ({ uri: t.preview?.gfsUri, kind: t.preview?.fileKind }))).toEqual(
      [
        { uri: 'gfs://main/md1', kind: 'markdown' },
        { uri: 'gfs://main/vid1', kind: 'video' },
      ]
    )
    expect(previewTabs().map(t => t.preview?.resourceVersion)).toEqual([
      mdPayload.version,
      videoPayload.version,
    ])
    // No leftover files tab seeded with a previewable URI — the R1-H3 loop.
    expect(filesTabs()).toHaveLength(0)
    expect(currentController.openFilesSection).not.toHaveBeenCalled()
    expect(currentController.navItem).toBe(DESKTOP_ROUTES.preview)
  })

  it('opens a files tab (never a preview tab) for a plugin folder and a non-previewable file', async () => {
    const folderPayload = await openGfsResourcePayload(
      resolvedFile('dir1', 'Docs', { gfsUri: 'gfs://main/dir1', kind: 'directory' })
    )
    const pdfPayload = await openGfsResourcePayload(
      resolvedFile('doc1', 'report.pdf', { gfsUri: 'gfs://main/doc1' })
    )
    renderApp(<App />)
    const previewTabs = () => currentController.workspaceTabs.tabs.filter(t => t.kind === 'preview')
    const filesTabs = () => currentController.workspaceTabs.tabs.filter(t => t.kind === 'files')

    act(() => openGfsResourceCb?.(folderPayload))
    act(() => openGfsResourceCb?.(pdfPayload))

    expect(filesTabs().map(t => t.files?.path)).toEqual(['gfs://main/dir1', 'gfs://main/doc1'])
    expect(previewTabs()).toHaveLength(0)
    expect(currentController.openPreviewSection).not.toHaveBeenCalled()
    expect(currentController.navItem).toBe(DESKTOP_ROUTES.files)
  })
})

describe('App live GFS reaction to the watch', () => {
  const README_RID = 'e0'.repeat(16)
  const README_URI = `gfs://main/${README_RID}`
  const DIAGRAM_URI = `gfs://main/${'d0'.repeat(16)}`
  const FOLDER_ID = '0a9b8c7d-6e5f-4a3b-9c2d-1e0f2a3b4c5d'
  const FOLDER_RID = FOLDER_ID.replace(/-/g, '')
  const README_KEY = mainDriveKey('file', README_RID)
  const FOLDER_KEY = mainDriveKey('dir', FOLDER_RID)
  const SCOPE = ':user-a:team-a'
  let currentController: AppController
  let source: GfsWatchEventSource
  let watch: ReturnType<GfsWatchEventSource['connectRenderer']>

  const readme = (version: number) =>
    resolvedFile(README_RID, 'README.md', { gfsUri: README_URI, bytes: 14, version })
  const readmeTab = () => currentController.workspaceTabs.tabs.find(tab => tab.id === 'preview-md')

  beforeEach(async () => {
    vi.clearAllMocks()
    source = await new GfsWatchEventSource().start([README_KEY, FOLDER_KEY])
    watch = source.connectRenderer()
    const workspaceTabs = openPreviewTab(createWorkspaceTabsState('chat-tab-1'), {
      id: 'preview-md',
      title: 'README.md',
      gfsUri: README_URI,
      fileKind: 'markdown',
      byteLength: 14,
      resourceVersion: 3,
    })
    currentController = makeController({ workspaceTabs } as Partial<AppController>)
    vi.mocked(useAppController).mockImplementation(() => useReactiveController(currentController))
    Object.defineProperty(window, 'clerum', {
      configurable: true,
      value: {
        shortcuts: { onCommand: vi.fn(() => vi.fn()) },
        app: { rendererReady: vi.fn().mockResolvedValue(undefined) },
        gfsWatch: watch.bridge,
        gfs: { resolve: vi.fn() },
        sandboxUi: {
          listApps: vi.fn().mockResolvedValue({ apps: [] }),
          listPendingDeepLinks: vi.fn().mockResolvedValue({ links: [] }),
          clearPendingDeepLinks: vi.fn().mockResolvedValue(undefined),
          onDeepLink: vi.fn(() => vi.fn()),
          onSessionInvalidated: vi.fn(() => vi.fn()),
          setVisible: vi.fn().mockResolvedValue(undefined),
          setBounds: vi.fn().mockResolvedValue(undefined),
          focusActive: vi.fn().mockResolvedValue(true),
          close: vi.fn().mockResolvedValue(undefined),
        },
      } as unknown as Window['clerum'],
    })
  })

  afterEach(async () => {
    cleanup()
    desktopQueryClient.removeQueries({ queryKey: desktopQueryKeys.gfsRoot })
    vi.useRealTimers()
    vi.restoreAllMocks()
    delete (window as { clerum?: unknown }).clerum
    await source.stop()
  })

  async function emit(produce: () => Promise<unknown>) {
    await waitFor(() => expect(watch.opens).toBe(1))
    await act(async () => {
      await produce()
    })
  }

  it('re-reads only the changed folder and the changed preview, well under the read budget', async () => {
    const rows = Array.from({ length: 30 }, (_, index) => ({
      resourceId: `resource-${index}`,
      rid: `rid-${index}`,
      gfsUri: `gfs://main/resource-${index}`,
      drive: 'main',
      parentResourceId: FOLDER_ID,
      name: `row-${index}.md`,
      kind: 'file' as const,
      path: null,
      version: 1,
      bytes: 1,
    }))
    const firstPage = { items: rows.slice(0, 15), nextCursor: 'page-2' }
    const secondPage = { items: rows.slice(15), nextCursor: null }
    const listChildren = vi.fn(async (_id: string, _drive?: string, cursor?: string) =>
      cursor === 'page-2' ? secondPage : firstPage
    )
    const listAccessible = vi.fn(async () => ({ items: [], nextCursor: null }))
    const affordances = vi.fn(async () => ({ held: [] }))
    const resolve = vi.mocked(window.clerum.gfs.resolve).mockResolvedValue(readme(3) as never)
    Object.assign(window.clerum.gfs, { listChildren, listAccessible, affordances })

    const childrenKey = desktopQueryKeys.gfsChildren(SCOPE, FOLDER_ID, 'main', 1)
    const accessibleKey = desktopQueryKeys.gfsAccessible(SCOPE, 'main', 1)
    desktopQueryClient.setQueryData(childrenKey, {
      pages: [firstPage, secondPage],
      pageParams: [undefined, 'page-2'],
    })
    desktopQueryClient.setQueryData(accessibleKey, { items: [], nextCursor: null })
    rows.forEach(row => {
      desktopQueryClient.setQueryData(
        desktopQueryKeys.gfsAffordances(SCOPE, row.resourceId, 'main', 1),
        { held: [] }
      )
    })

    function ReadBudgetObservers() {
      useQuery({ queryKey: accessibleKey, queryFn: () => window.clerum.gfs.listAccessible('main') })
      useInfiniteQuery({
        queryKey: childrenKey,
        queryFn: ({ pageParam }) => window.clerum.gfs.listChildren(FOLDER_ID, 'main', pageParam),
        initialPageParam: undefined as string | undefined,
        getNextPageParam: page => page.nextCursor ?? undefined,
      })
      useQueries({
        queries: rows.map(row => ({
          queryKey: desktopQueryKeys.gfsAffordances(SCOPE, row.resourceId, 'main', 1),
          queryFn: () => window.clerum.gfs.affordances(row.resourceId, 'main'),
        })),
      })
      return null
    }

    render(
      <QueryClientProvider client={desktopQueryClient}>
        <ReadBudgetObservers />
        <App />
      </QueryClientProvider>
    )
    await waitFor(() => expect(watch.opens).toBe(1))
    listChildren.mockClear()
    listAccessible.mockClear()
    affordances.mockClear()

    await emit(() => source.changed([FOLDER_KEY, README_KEY]))
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(listChildren).toHaveBeenCalledTimes(2))
    await new Promise(resolvePromise => setTimeout(resolvePromise, 20))

    expect(listAccessible).not.toHaveBeenCalled()
    expect(affordances).not.toHaveBeenCalled()
    expect(resolve).toHaveBeenCalledWith(README_URI)
    expect(resolve.mock.calls.length + listChildren.mock.calls.length).toBe(3)
  })

  it('queues a second change instead of canceling a multi-page refresh of the folder', async () => {
    let finishFirstPage!: (page: {
      items: Array<{ name: string }>
      nextCursor: string | null
    }) => void
    let readSequence = 0
    const listChildren = vi.fn((_id: string, _drive?: string, cursor?: string) => {
      readSequence += 1
      if (readSequence === 1) {
        return new Promise(resolve => {
          finishFirstPage = resolve
        })
      }
      return Promise.resolve({
        items: [{ name: `${cursor ? 'second' : 'first'}-latest` }],
        nextCursor: cursor ? null : 'page-2',
      })
    })
    Object.assign(window.clerum.gfs, { listChildren })
    const queryKey = desktopQueryKeys.gfsChildren(SCOPE, FOLDER_ID, 'main', 1)
    desktopQueryClient.setQueryData(queryKey, {
      pages: [
        { items: [{ name: 'first-old' }], nextCursor: 'page-2' },
        { items: [{ name: 'second-old' }], nextCursor: null },
      ],
      pageParams: [undefined, 'page-2'],
    })

    function FolderRows() {
      const query = useInfiniteQuery({
        queryKey,
        queryFn: ({ pageParam }) => window.clerum.gfs.listChildren(FOLDER_ID, 'main', pageParam),
        initialPageParam: undefined as string | undefined,
        getNextPageParam: page => page.nextCursor ?? undefined,
      })
      return (
        <output data-testid="folder-rows">
          {(query.data?.pages ?? [])
            .flatMap(page => page.items)
            .map(row => row.name)
            .join(',')}
        </output>
      )
    }

    render(
      <QueryClientProvider client={desktopQueryClient}>
        <FolderRows />
        <App />
      </QueryClientProvider>
    )
    await emit(() => source.changed([FOLDER_KEY]))
    await waitFor(() => expect(listChildren).toHaveBeenCalledTimes(1))
    await emit(() => source.changed([FOLDER_KEY]))

    // The change may mark this read stale, but it cannot cancel/restart the
    // active page-chain read while the authoritative response is still pending.
    expect(listChildren).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('folder-rows').textContent).toBe('first-old,second-old')

    await act(async () => {
      finishFirstPage({ items: [{ name: 'first-latest' }], nextCursor: 'page-2' })
      await Promise.resolve()
    })
    await waitFor(() =>
      expect(screen.getByTestId('folder-rows').textContent).toBe('first-latest,second-latest')
    )
    expect(listChildren).toHaveBeenCalledTimes(4)
  })

  it('re-reads permission affordances and re-resolves the watched preview after a reauthorization', async () => {
    const affordanceKey = desktopQueryKeys.gfsAffordances(SCOPE, FOLDER_ID, 'main', 1)
    const affordances = vi.fn(async () => ({ held: ['read'] }))
    Object.assign(window.clerum.gfs, { affordances })
    desktopQueryClient.setQueryData(affordanceKey, { held: [] })
    const resolve = vi.mocked(window.clerum.gfs.resolve).mockResolvedValue(readme(4) as never)

    function CurrentFolderAffordances() {
      useQuery({
        queryKey: affordanceKey,
        queryFn: () => window.clerum.gfs.affordances(FOLDER_ID, 'main'),
      })
      return null
    }

    render(
      <QueryClientProvider client={desktopQueryClient}>
        <CurrentFolderAffordances />
        <App />
      </QueryClientProvider>
    )
    await emit(() => source.reauthorize([README_KEY, FOLDER_KEY]))

    await waitFor(() => expect(affordances).toHaveBeenCalled())
    await waitFor(() => expect(resolve).toHaveBeenCalledWith(README_URI))
    await waitFor(() =>
      expect(desktopQueryClient.getQueryData(affordanceKey)).toEqual({ held: ['read'] })
    )
    await waitFor(() => expect(readmeTab()?.preview).toMatchObject({ resourceVersion: 4 }))
  })

  it('re-reads only the roots when the accessible roots change', async () => {
    const listAccessible = vi.fn(async () => ({ items: [], nextCursor: null }))
    const listChildren = vi.fn(async () => ({ items: [], nextCursor: null }))
    const resolve = vi.mocked(window.clerum.gfs.resolve).mockResolvedValue(readme(3) as never)
    Object.assign(window.clerum.gfs, { listAccessible, listChildren })
    const accessibleKey = desktopQueryKeys.gfsAccessible(SCOPE, 'main', 1)
    const childrenKey = desktopQueryKeys.gfsChildren(SCOPE, FOLDER_ID, 'main', 1)
    desktopQueryClient.setQueryData(accessibleKey, { items: [], nextCursor: null })
    desktopQueryClient.setQueryData(childrenKey, { pages: [], pageParams: [] })

    function Observers() {
      useQuery({ queryKey: accessibleKey, queryFn: () => window.clerum.gfs.listAccessible('main') })
      useInfiniteQuery({
        queryKey: childrenKey,
        queryFn: () => window.clerum.gfs.listChildren(FOLDER_ID, 'main'),
        initialPageParam: undefined as string | undefined,
        getNextPageParam: () => undefined,
      })
      return null
    }

    render(
      <QueryClientProvider client={desktopQueryClient}>
        <Observers />
        <App />
      </QueryClientProvider>
    )
    await waitFor(() => expect(watch.opens).toBe(1))
    resolve.mockClear()

    await emit(() => source.rootsChanged())
    await waitFor(() => expect(listAccessible).toHaveBeenCalledTimes(1))
    expect(listChildren).not.toHaveBeenCalled()
    expect(resolve).not.toHaveBeenCalled()
  })

  it('keeps an unchanged preview, survives a transient failure and goes unavailable on a denial', async () => {
    const resolve = vi.mocked(window.clerum.gfs.resolve)
    let finishResolve!: (value: ReturnType<typeof resolvedFile>) => void
    resolve.mockImplementationOnce(
      () =>
        new Promise(resolvePromise => {
          finishResolve = resolvePromise
        }) as never
    )
    renderApp(<App />)
    const before = readmeTab()
    expect(before?.kind).toBe('preview')
    await emit(() => source.changed([README_KEY]))
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1))
    expect(readmeTab()).toEqual(before)

    await act(async () => {
      finishResolve(readme(3))
    })
    expect(readmeTab()).toEqual(before)

    resolve.mockRejectedValueOnce(
      new Error(
        await resolveDeniedMessage(
          README_URI,
          { code: 'upstream', message: 'dependency reported 404 while fetching' },
          500
        )
      )
    )
    await emit(() => source.changed([README_KEY]))
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2))
    expect(readmeTab()).toEqual(before)

    resolve.mockRejectedValueOnce(new Error(await resolveDeniedMessage(README_URI)))
    await emit(() => source.changed([README_KEY]))
    await waitFor(() =>
      expect(readmeTab()?.kind === 'preview' && readmeTab()?.preview?.unavailable).toBe(true)
    )
  })

  it('purges every open GFS preview and the GFS cache when the session expires, without a resolve', async () => {
    currentController.workspaceTabs = openPreviewTab(currentController.workspaceTabs, {
      id: 'preview-image',
      title: 'diagram.png',
      gfsUri: DIAGRAM_URI,
      fileKind: 'image',
      byteLength: 128,
      mimeType: 'image/png',
      resourceVersion: 7,
    })
    const resolve = vi.mocked(window.clerum.gfs.resolve)
    resolve.mockImplementation(() => new Promise(() => {}) as never)
    desktopQueryClient.setQueryData(desktopQueryKeys.gfsAccessible(SCOPE, 'main', 1), {
      items: [],
      nextCursor: null,
    })
    renderApp(<App />)
    await waitFor(() => expect(watch.opens).toBe(1))
    resolve.mockClear()

    await emit(() => source.sessionExpired())

    await waitFor(() => {
      const previews = currentController.workspaceTabs.tabs.filter(tab => tab.kind === 'preview')
      expect(previews).toHaveLength(2)
      expect(previews.every(tab => tab.preview?.unavailable)).toBe(true)
    })
    expect(resolve).not.toHaveBeenCalled()
    expect(
      desktopQueryClient.getQueryCache().findAll({ queryKey: desktopQueryKeys.gfsRoot })
    ).toHaveLength(0)
    expect(desktopQueryClient.getQueryData(desktopQueryKeys.gfsAccessState(SCOPE, 1))).toBe(
      'revoked'
    )
  })

  it('purges the GFS cache on session expiry even with no preview open', async () => {
    currentController.workspaceTabs = createWorkspaceTabsState('chat-tab-1')
    desktopQueryClient.setQueryData(desktopQueryKeys.gfsChildren(SCOPE, FOLDER_ID, 'main', 1), {
      pages: [],
      pageParams: [],
    })
    renderApp(<App />)

    await emit(() => source.sessionExpired())

    expect(
      desktopQueryClient.getQueryCache().findAll({ queryKey: desktopQueryKeys.gfsRoot })
    ).toHaveLength(0)
    expect(desktopQueryClient.getQueryData(desktopQueryKeys.gfsAccessState(SCOPE, 1))).toBe(
      'revoked'
    )
  })

  it('purges every open GFS preview for a status-free session authority failure', async () => {
    currentController.workspaceTabs = openPreviewTab(currentController.workspaceTabs, {
      id: 'preview-image',
      title: 'diagram.png',
      gfsUri: DIAGRAM_URI,
      fileKind: 'image',
      byteLength: 128,
      mimeType: 'image/png',
      resourceVersion: 7,
    })
    const resolve = vi.mocked(window.clerum.gfs.resolve)
    resolve.mockImplementation(uri => {
      if (uri === README_URI) return Promise.reject(new Error('Not authenticated')) as never
      return new Promise(() => {}) as never
    })
    renderApp(<App />)

    await emit(() => source.changed([README_KEY]))

    await waitFor(() => {
      const previews = currentController.workspaceTabs.tabs.filter(tab => tab.kind === 'preview')
      expect(previews).toHaveLength(2)
      expect(previews.every(tab => tab.preview?.unavailable)).toBe(true)
    })
  })

  it('does not retry a preview after its last tab owner closes', async () => {
    const unavailableMessage = await resolveDeniedMessage(
      README_URI,
      { code: 'upstream', message: 'upstream unavailable' },
      503
    )
    const changed = await source.changed([README_KEY])
    vi.useFakeTimers()
    const resolve = vi.mocked(window.clerum.gfs.resolve)
    resolve.mockRejectedValue(new Error(unavailableMessage))
    renderApp(<App />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(watch.opens).toBe(1)

    await act(async () => {
      watch.deliver(changed)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(resolve).toHaveBeenCalledTimes(1)

    act(() => currentController.setWorkspaceTabs({ tabs: [], activeTabId: null }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000)
    })

    expect(resolve).toHaveBeenCalledTimes(1)
  })
})

// Mini-spec 05: below the minimum panel width the drawer is SUPPRESSED (hidden,
// app takes full width) without clearing the user's open intent, so it reappears
// when the window re-widens; a MANUAL close clears the intent, so it stays gone.
// `SandboxUiPage.chatDrawerOpen` mirrors effective visibility (App passes
// `chatDrawerVisible`), and the "Open chats" switcher only mounts while visible —
// both are the observable outputs asserted here. The panel width is driven
// through the real producer path: a stubbed ResizeObserver captures the hook's
// sync callback, and the content-panel's clientWidth is made mutable so firing
// the callback re-measures exactly as a window resize would.
describe('App chat drawer — narrow-width suppression (mini-spec 05)', () => {
  let currentController: AppController
  let panelClientWidth: number
  let fireResize: () => void

  beforeEach(() => {
    vi.clearAllMocks()
    sidebarHarness.props = null
    sandboxUiPageHarness.props = null
    appHeaderHarness.props = null
    appHeaderHarness.openNotification = null
    panelClientWidth = 2000
    fireResize = () => {}
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: () => void) {
          fireResize = () => cb()
        }
        observe() {}
        disconnect() {}
      }
    )
    currentController = makeController({
      selectedAgent: 'alpha',
      activeChatId: 'chat-1',
      navItem: DESKTOP_ROUTES.chat,
      chatList: CHAT_LIST,
    } as Partial<AppController>)
    vi.mocked(useAppController).mockImplementation(() => useReactiveController(currentController))
    Object.defineProperty(window, 'clerum', {
      configurable: true,
      value: {
        shortcuts: { onCommand: vi.fn(() => vi.fn()) },
        app: { rendererReady: vi.fn().mockResolvedValue(undefined) },
        sandboxUi: {
          listApps: vi.fn().mockResolvedValue({ apps: [] }),
          listPendingDeepLinks: vi.fn().mockResolvedValue({ links: [] }),
          clearPendingDeepLinks: vi.fn().mockResolvedValue(undefined),
          onDeepLink: vi.fn(() => vi.fn()),
          onSessionInvalidated: vi.fn(() => vi.fn()),
          setVisible: vi.fn().mockResolvedValue(undefined),
          setBounds: vi.fn().mockResolvedValue(undefined),
          focusActive: vi.fn().mockResolvedValue(true),
          close: vi.fn().mockResolvedValue(undefined),
        },
      } as unknown as Window['clerum'],
    })
  })

  afterEach(() => {
    cleanup()
    delete (window as { clerum?: unknown }).clerum
    vi.unstubAllGlobals()
  })

  // Make the live content-panel report a mutable clientWidth so the ResizeObserver
  // callback measures our test width instead of jsdom's un-laid-out 0.
  function bindPanelWidth() {
    const el = document.querySelector('.content-panel') as HTMLElement | null
    if (el && !Object.getOwnPropertyDescriptor(el, 'clientWidth')) {
      Object.defineProperty(el, 'clientWidth', {
        configurable: true,
        get: () => panelClientWidth,
      })
    }
  }

  function resizeTo(width: number) {
    panelClientWidth = width
    bindPanelWidth()
    act(() => fireResize())
  }

  it('suppresses the drawer below the threshold and restores it on re-widen, but a manual close stays closed', () => {
    renderApp(<App />)

    // Launch from chat-1: the drawer opens over the live embed. The first sync
    // reads a 0 panel (jsdom), which is not "too narrow", so it starts visible.
    act(() => {
      sidebarHarness.props?.onOpenSandboxUiApp?.({
        appRef: 'ns/app',
        label: 'App',
        defaultPath: '/',
      })
    })
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true)
    expect(screen.queryByRole('button', { name: 'Open chats' })).not.toBeNull()

    // Narrow the panel below CHAT_DRAWER_MIN_PANEL_WIDTH (846): the drawer is
    // suppressed and the app takes the full width (no gutter class).
    resizeTo(800)
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(false)
    expect(screen.queryByRole('button', { name: 'Open chats' })).toBeNull()

    // Re-widen above the threshold: the open intent was never cleared, so the
    // drawer reappears on its own.
    resizeTo(1200)
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true)
    expect(screen.queryByRole('button', { name: 'Open chats' })).not.toBeNull()

    // Manual close while visible clears the intent.
    act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(false)

    // Widening (or any resize) must NOT bring a manually-closed drawer back.
    resizeTo(2000)
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(false)
    expect(screen.queryByRole('button', { name: 'Open chats' })).toBeNull()
  })

  // Repro of round-4 #1: below the minimum panel width the drawer is suppressed
  // (correctly — there is no room to dock it beside the embed). A `Mod+T` new-chat
  // gesture must therefore fall back to the full-screen chat route, NOT be diverted
  // into the hidden drawer — which would create a chat no surface can reach. The
  // divert decision keys off `chatDrawerDivertable` (available && !panelTooNarrow),
  // not `chatDrawerAvailable`, so at a narrow width the gesture ejects to chat.
  it('routes a new-chat gesture to full-screen chat when the panel is too narrow to dock the drawer', () => {
    let commandCb: ((commandId: string, source: string) => void) | null = null
    Object.defineProperty(window, 'clerum', {
      configurable: true,
      value: {
        shortcuts: {
          onCommand: vi.fn((cb: (commandId: string, source: string) => void) => {
            commandCb = cb
            return vi.fn()
          }),
        },
        app: { rendererReady: vi.fn().mockResolvedValue(undefined) },
        sandboxUi: {
          listApps: vi.fn().mockResolvedValue({ apps: [] }),
          listPendingDeepLinks: vi.fn().mockResolvedValue({ links: [] }),
          clearPendingDeepLinks: vi.fn().mockResolvedValue(undefined),
          onDeepLink: vi.fn(() => vi.fn()),
          onSessionInvalidated: vi.fn(() => vi.fn()),
          setVisible: vi.fn().mockResolvedValue(undefined),
          setBounds: vi.fn().mockResolvedValue(undefined),
          focusActive: vi.fn().mockResolvedValue(true),
          close: vi.fn().mockResolvedValue(undefined),
        },
      } as unknown as Window['clerum'],
    })

    renderApp(<App />)

    // Launch the app (drawer available), then narrow the panel below 846 so the
    // drawer is suppressed: app is live, but the drawer is not a divertable surface.
    act(() => {
      sidebarHarness.props?.onOpenSandboxUiApp?.({
        appRef: 'ns/app',
        label: 'App',
        defaultPath: '/',
      })
    })
    resizeTo(800)
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(false)
    expect(currentController.navItem).toBe(DESKTOP_ROUTES.apps)

    // Mod+T: the new chat must land on the full-screen chat route (reachable),
    // not in the suppressed drawer (orphaned).
    act(() => commandCb?.('chat.newTab', 'shortcut-host'))

    expect(currentController.navItem).toBe(DESKTOP_ROUTES.chat)
  })

  it('publishes the rail top from the measured embed slot on app tabs, falling back until measured', () => {
    renderApp(<App />)

    act(() => {
      sidebarHarness.props?.onOpenSandboxUiApp?.({
        appRef: 'ns/app',
        label: 'App',
        defaultPath: '/',
      })
    })
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true)

    const panel = document.querySelector('.content-panel') as HTMLElement
    expect(panel.className).toContain('content-panel--chat-drawer-open')
    // The gutter width var is always present on the panel while docked (§A1).
    expect(panel.style.getPropertyValue('--chat-drawer-width')).not.toBe('')

    // The rail's top now lives on the RightRailShell (--rail-top), not the panel.
    // On an app tab it stays absent until the embed reports a measured top, so the
    // shell's static CSS fallback applies (§A2).
    const rail = document.querySelector('.right-rail-shell') as HTMLElement
    expect(rail).not.toBeNull()
    expect(rail.getAttribute('data-occupant')).toBe('chat-drawer')
    expect(rail.style.getPropertyValue('--rail-top')).toBe('')

    // The embed reports a wrapped-header top through the real callback path.
    act(() => sandboxUiPageHarness.props?.onEmbedSlotTopChange?.(140))
    expect(
      (document.querySelector('.right-rail-shell') as HTMLElement).style.getPropertyValue(
        '--rail-top'
      )
    ).toBe('140px')
  })
})

// Mini-spec 04a — the drawer is universal (available over any non-chat tab), its
// toggle lives in the app header, and it mounts once at the workspace level so it
// survives non-chat tab switches. These drive the real App + real ChatDrawer/
// ChatSwitcher through the mocked controller's store producers.
describe('App chat drawer — universal availability (mini-spec 04a)', () => {
  let currentController: AppController

  beforeEach(() => {
    vi.clearAllMocks()
    sidebarHarness.props = null
    sandboxUiPageHarness.props = null
    appHeaderHarness.props = null
    appHeaderHarness.openNotification = null
    currentController = makeController({
      selectedAgent: 'alpha',
      activeChatId: 'chat-1',
      navItem: DESKTOP_ROUTES.chat,
      chatList: CHAT_LIST,
    } as Partial<AppController>)
    vi.mocked(useAppController).mockImplementation(() => useReactiveController(currentController))
    Object.defineProperty(window, 'clerum', {
      configurable: true,
      value: {
        shortcuts: { onCommand: vi.fn(() => vi.fn()) },
        app: { rendererReady: vi.fn().mockResolvedValue(undefined) },
        sandboxUi: {
          listApps: vi.fn().mockResolvedValue({ apps: [] }),
          listPendingDeepLinks: vi.fn().mockResolvedValue({ links: [] }),
          clearPendingDeepLinks: vi.fn().mockResolvedValue(undefined),
          onDeepLink: vi.fn(() => vi.fn()),
          onSessionInvalidated: vi.fn(() => vi.fn()),
          setVisible: vi.fn().mockResolvedValue(undefined),
          setBounds: vi.fn().mockResolvedValue(undefined),
          focusActive: vi.fn().mockResolvedValue(true),
          close: vi.fn().mockResolvedValue(undefined),
        },
      } as unknown as Window['clerum'],
    })
  })

  afterEach(() => {
    cleanup()
    delete (window as { clerum?: unknown }).clerum
  })

  // R2: available on app/files/settings, never on chat.
  it('does not select a same-ID successor from a stale drawer option', () => {
    currentController.workspaceTabs = openFilesTab(
      createWorkspaceTabsState('chat-tab-1', 'alpha'),
      {
        id: 'files-root',
        path: null,
      }
    )
    currentController.activeChatId = null
    renderApp(<App />)
    act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
    fireEvent.click(screen.getByRole('button', { name: 'Open chats' }))
    const oldOption = screen.getByRole('option', { name: 'New chat' })
    const original = currentController.workspaceTabs.tabs.find(tab => tab.id === 'chat-tab-1')!
    const successor = createWorkspaceTabsState('chat-tab-1', 'beta').tabs[0]!
    expect(successor.draftOwnerId).not.toBe(original.draftOwnerId)
    vi.mocked(currentController.handleSelectChatAgent).mockClear()
    act(() => {
      currentController.setWorkspaceTabs(state => ({
        ...state,
        tabs: state.tabs.map(tab => (tab.id === original.id ? successor : tab)),
      }))
      fireEvent.click(oldOption)
    })
    expect(currentController.workspaceTabs.activeTabId).toBe('files-root')
    expect(currentController.handleSelectChatAgent).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Open chats' }))
    fireEvent.click(screen.getByRole('option', { name: 'New chat' }))
    expect(currentController.handleSelectChatAgent).toHaveBeenCalledOnce()
  })

  // Opening the drawer is an explicit gesture: restoring the last blank chat tab
  // selects its agent WITH a wake (the controller half lives in
  // useAppController.hostWake.test.tsx), unlike a blank tab revealed without a
  // click on it.
  it.each([null, 'beta'])(
    'restores the last blank chat tab with its agent waking when the drawer opens (selected agent %s)',
    selectedAgent => {
      currentController.workspaceTabs = openFilesTab(
        createWorkspaceTabsState('chat-tab-1', 'alpha'),
        { id: 'files-root', path: null }
      )
      currentController.selectedAgent = selectedAgent
      currentController.activeChatId = null
      currentController.lastActiveChatTabId = 'chat-tab-1'
      renderApp(<App />)
      vi.mocked(currentController.handleSelectChatAgent).mockClear()
      act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
      expect(currentController.handleSelectChatAgent).toHaveBeenCalledOnce()
      const [agent, options] = vi.mocked(currentController.handleSelectChatAgent).mock.calls[0]!
      expect(agent).toBe('alpha')
      expect(options).toMatchObject({
        selectLatest: false,
        keepNavItem: true,
        workspaceTabId: 'chat-tab-1',
      })
      expect(options?.chatId).toBeUndefined()
      expect(options?.wake).not.toBe(false)
    }
  )

  it('makes the drawer available on non-chat tabs and hides it on chat tabs (R2)', () => {
    renderApp(<App />)
    expect(appHeaderHarness.props?.drawerAvailable).toBe(false) // chat tab

    act(() => currentController.handleNavSelect(DESKTOP_ROUTES.files))
    expect(appHeaderHarness.props?.drawerAvailable).toBe(true)

    act(() => currentController.handleNavSelect(DESKTOP_ROUTES.settings))
    expect(appHeaderHarness.props?.drawerAvailable).toBe(true)

    act(() =>
      sidebarHarness.props?.onOpenSandboxUiApp?.({
        appRef: 'ns/app',
        label: 'App',
        defaultPath: '/',
      })
    )
    expect(appHeaderHarness.props?.drawerAvailable).toBe(true)

    act(() => currentController.handleNavSelect(DESKTOP_ROUTES.chat))
    expect(appHeaderHarness.props?.drawerAvailable).toBe(false)
  })

  // §A2 T3: on a DOM tab (no embed) the drawer is ready — interactive, not inert —
  // the moment it opens, in the same frame. Fails on the committed 2b, where the
  // drawer is not even available over a DOM tab.
  it('makes the drawer interactive immediately on a DOM tab, never inert (§A2)', () => {
    currentController = makeController({
      selectedAgent: 'alpha',
      activeChatId: 'chat-1',
      navItem: DESKTOP_ROUTES.files,
      chatList: CHAT_LIST,
    } as Partial<AppController>)
    const { container } = renderApp(<App />)
    expect(appHeaderHarness.props?.drawerAvailable).toBe(true)

    act(() => appHeaderHarness.props?.onToggleChatDrawer?.())

    const drawer = container.querySelector('.chat-drawer') as HTMLElement | null
    expect(drawer).not.toBeNull()
    // No native view to ack a shrunk-bounds gate → ready immediately, not inert.
    expect(drawer!.getAttribute('data-ready')).toBe('true')
    expect(drawer!.hasAttribute('inert')).toBe(false)
  })

  // T5 invariant — on a DOM/files tab (no embed to measure) the drawer must dock
  // BELOW the global tab strip, so its right tabs are never hidden behind the
  // drawer. App measures the strip's bottom edge and publishes it as the rail's
  // `--rail-top`; without the fix the rail fell back to the static 64px CSS
  // fallback (which lands mid-strip) and covered the strip's right tabs.
  it('docks the DOM-tab drawer below the measured tab strip, not the 64px fallback (T5)', () => {
    currentController = makeController({
      selectedAgent: 'alpha',
      activeChatId: 'chat-1',
      navItem: DESKTOP_ROUTES.files,
      chatList: CHAT_LIST,
    } as Partial<AppController>)
    const { container } = renderApp(<App />)
    expect(appHeaderHarness.props?.drawerAvailable).toBe(true)

    // jsdom lays nothing out (getBoundingClientRect is all-zero), so give the
    // global tab strip a measurable bottom edge. The rail must anchor to THIS,
    // below the strip, never the static 64px fallback.
    const strip = container.querySelector('.chat-view-tabs') as HTMLElement
    expect(strip).not.toBeNull()
    strip.getBoundingClientRect = () =>
      ({
        bottom: 128,
        top: 40,
        height: 88,
        width: 0,
        left: 0,
        right: 0,
        x: 0,
        y: 40,
        toJSON: () => ({}),
      }) as DOMRect

    act(() => appHeaderHarness.props?.onToggleChatDrawer?.())

    const rail = document.querySelector('.right-rail-shell') as HTMLElement
    expect(rail).not.toBeNull()
    expect(rail.getAttribute('data-occupant')).toBe('chat-drawer')
    // Anchored to the strip's measured bottom (128px), not the mid-strip 64px
    // fallback that would hide the strip's right tabs behind the drawer.
    expect(rail.style.getPropertyValue('--rail-top')).toBe('128px')
  })

  // §1 (mini-spec 06): toggling the drawer over a non-chat tab must not spawn a
  // fresh "New chat" tab each time. The reconcile runs with the app/files tab
  // kept active, so the blank chat is never the active tab — without the reuse
  // fix every toggle appends another blank. Assert the observable strip's blank
  // chat count (T4), not an intermediate effect.
  it('never stacks blank chat tabs when the drawer is toggled over a non-chat tab (§1)', () => {
    currentController = makeController({
      selectedAgent: 'alpha',
      activeChatId: null,
      navItem: DESKTOP_ROUTES.files,
      chatList: CHAT_LIST,
    } as Partial<AppController>)
    renderApp(<App />)

    const blankChatCount = () =>
      currentController.workspaceTabs.tabs.filter(
        t => t.kind === 'chat' && (t.chat?.chatId ?? null) === null
      ).length

    // Boot seeds exactly one blank chat tab; opening files adds none.
    expect(blankChatCount()).toBe(1)

    // Toggle open + closed three times over the files tab, then leave it open.
    for (let i = 0; i < 3; i += 1) {
      act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
      act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
    }
    act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true)

    // Still exactly one blank chat tab — the toggles never stacked new ones.
    expect(blankChatCount()).toBe(1)
  })

  // R5 + DEC-2: the drawer is global; switching between non-chat kinds keeps it
  // open and never lets the chat reconcile steal focus onto a chat tab.
  it('keeps the drawer intact across non-chat tab switches without stealing focus (R5/DEC-2)', () => {
    renderApp(<App />)
    act(() => currentController.handleNavSelect(DESKTOP_ROUTES.files))
    act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true)
    expect(document.querySelector('.chat-drawer')).not.toBeNull()

    // Switch to a settings tab: drawer stays open AND the reconcile (which runs
    // while the drawer is visible with a chat active) keeps the settings tab
    // active — it does not re-home focus to a chat tab.
    act(() => currentController.handleNavSelect(DESKTOP_ROUTES.settings))
    expect(currentController.navItem).toBe(DESKTOP_ROUTES.settings)
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true)
    expect(document.querySelector('.chat-drawer')).not.toBeNull()

    // Back to files: still open, still not stolen to chat.
    act(() => currentController.handleNavSelect(DESKTOP_ROUTES.files))
    expect(currentController.navItem).toBe(DESKTOP_ROUTES.files)
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true)
  })

  // R4: selecting a chat tab with the drawer open collapses the drawer before the
  // chat shows, and clears the open intent so returning to a non-chat tab does not
  // silently re-open it.
  it('collapses the drawer before the chat and clears the intent when a chat tab is selected (R4)', () => {
    renderApp(<App />)
    act(() =>
      sidebarHarness.props?.onOpenSandboxUiApp?.({
        appRef: 'ns/app',
        label: 'App',
        defaultPath: '/',
      })
    )
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true)
    expect(document.querySelector('.chat-drawer')).not.toBeNull()

    // Select the chat tab from the strip (full-screen chat).
    act(() => fireEvent.click(screen.getByRole('button', { name: 'First chat' })))
    expect(currentController.navItem).toBe(DESKTOP_ROUTES.chat)
    expect(document.querySelector('.chat-drawer')).toBeNull()
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(false)
    expect(appHeaderHarness.props?.drawerAvailable).toBe(false)

    // Return to the app tab: the drawer stays closed (intent cleared by R4). Were
    // the intent left set, `drawerAvailable && chatDrawerOpen` would re-open it.
    act(() => fireEvent.click(screen.getByRole('button', { name: 'App' })))
    expect(currentController.navItem).toBe(DESKTOP_ROUTES.apps)
    expect(appHeaderHarness.props?.drawerAvailable).toBe(true)
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(false)
    expect(document.querySelector('.chat-drawer')).toBeNull()
  })

  // Right-rail single-occupancy (E): while the chat drawer holds the rail the
  // notification tray is forced to its overlay/popover form (never the app-drawer
  // form), so opening the tray can't close the drawer. Collapsing the drawer frees
  // the rail and the tray reclaims its drawer form — the tray behavior is intact.
  it('keeps the notification tray out of the rail while the chat drawer occupies it', () => {
    renderApp(<App />)
    act(() =>
      sidebarHarness.props?.onOpenSandboxUiApp?.({
        appRef: 'ns/app',
        label: 'App',
        defaultPath: '/',
      })
    )
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true)
    expect(appHeaderHarness.props?.notificationTrayMode).toBe('overlay')
    expect(document.querySelector('.chat-drawer')).not.toBeNull()

    act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(false)
    expect(appHeaderHarness.props?.notificationTrayMode).toBe('drawer')
  })
})
