import React from 'react'
import { flushSync } from 'react-dom'
import { HostWakeProvider } from '@contexts/HostWakeContext'
import { ShellOverlayProvider } from '@contexts/ShellOverlayContext'
import { TabReferenceSuggestionContext } from '@contexts/TabReferenceSuggestionContext'
import type { TabReferenceSuggestionValue } from '@contexts/TabReferenceSuggestionContext.types'
import {
  AgentActivityProvider,
  AgentChatProviders,
  AuthContext,
  ChatLinkActivationContext,
  DesktopStateProvider,
  McpRuntimeProvider,
  NavigationContext,
  NotificationsContext,
  WorkspaceActionsProvider,
} from '@contexts/index'
import { hashKey } from '@tanstack/react-query'
import { AppHeader } from '@components/AppHeader'
import { BootSplash } from '@components/BootSplash'
import { ChatDrawer } from '@components/ChatDrawer'
import { ChatLocalSearch } from '@components/ChatLocalSearch'
import { ChatSwitcher } from '@components/ChatSwitcher'
import { ChatViewWorkspace } from '@components/ChatViewWorkspace'
import { CommandPalette } from '@components/CommandPalette'
import { Button, StatusBanner, ToastStack } from '@components/Common'
import { CompactNavigationToggle } from '@components/CompactNavigationToggle'
import { ConfirmDialog } from '@components/ConfirmDialog'
import { EditorLoadingSkeleton } from '@components/EditorLoadingSkeleton'
import { GfsActionHost } from '@components/GfsActionHost'
import { useGfsActionOverlay } from '@components/GfsActionHost/overlay'
import { GfsImagePreview } from '@components/GfsImagePreview'
import { PluginConsentModal } from '@components/PluginConsentModal'
import type { PluginConsentRequest } from '@components/PluginConsentModal/types'
import { RightRailShell } from '@components/RightRailShell'
import { SidebarNav } from '@components/SidebarNav'
import type { CompactMenuCloseFocus } from '@components/SidebarNav/types'
import { TitlebarActionsPortal, WindowTitleBar } from '@components/WindowTitleBar'
import { WorkspaceTabStrip } from '@components/WorkspaceTabStrip'
import { DESKTOP_ROUTES, SIDEBAR_COLLAPSED_KEY } from '@constants/navigation'
import {
  LOCATION_REFERENCE_LIMIT_REASON,
  TAB_REFERENCE_FILE_LIMIT_TOAST,
} from '@constants/tabReferenceSuggestion'
import { THEME_STORAGE_KEY } from '@constants/theme'
import {
  desktopQueryKeys,
  hasGfsSessionGeneration,
  isGfsSessionAuthorityCurrent,
  isGfsSessionGeneration,
} from '@hooks/domain/queryKeys'
import { isGfsSessionAuthorityFailure } from '@hooks/domain/useGfsBrowserController'
import { useGfsWatchSubscription } from '@hooks/domain/useGfsWatchSubscription'
import type { WorkspaceNavigationSnapshot } from '@hooks/domain/useNavigationController'
import { useAgentChatActionsValue } from '@hooks/useAgentChatActionsValue'
import { useAppController } from '@hooks/useAppController'
import {
  CHAT_DRAWER_DOM_FLOOR,
  CHAT_DRAWER_EMBED_FLOOR,
  useChatDrawerResize,
} from '@hooks/useChatDrawerResize'
import { useEmbedOwnership } from '@hooks/useEmbedOwnership'
import { useGfsDeepLinkActivation } from '@hooks/useGfsDeepLinkActivation'
import { useGfsDeepLinkInbox } from '@hooks/useGfsDeepLinkInbox'
import { useGfsWatchKeyReactions } from '@hooks/useGfsWatchKeyReactions'
import { useSessionInvalidationReplay } from '@hooks/useSessionInvalidationReplay'
import { useSessionInvalidationSubscription } from '@hooks/useSessionInvalidationSubscription'
import { useSidebarResize } from '@hooks/useSidebarResize'
import { useTabReferenceSuggestion } from '@hooks/useTabReferenceSuggestion'
import { useWindowFocusBridge } from '@hooks/useWindowFocusBridge'
import { createChatLinkActivation } from '@lib/chatLinkActivation'
import type { ChatLocalMatch } from '@lib/chatLocalSearch'
import { ChatSemanticFailureOwner } from '@lib/chatSemanticFailures'
import {
  hasComposerAttachmentOwnerContent,
  hasComposerDraftForWorkspaceOwner,
  isComposerDraftOwnerAttachmentLive,
  releaseComposerDraftForWorkspaceTab,
} from '@lib/composerDraftStore'
import { findConversationEntry, openConversationTitle } from '@lib/conversationEntry'
import { EditorCandidateController } from '@lib/editor/controller'
import { isCurrentEditorTab as checkCurrentEditorTab } from '@lib/editor/currentEditorTab'
import { editorDocumentOwner } from '@lib/editor/documentOwner'
import type { DocumentEditorEntry } from '@lib/editor/documentOwner'
import { attachEditorTab } from '@lib/editor/navigationAttachment'
import { EditorPresentationMount } from '@lib/editor/presentationMount'
import type { EditorEntry } from '@lib/editor/registry.types'
import type { Launch, LaunchId, LaunchOutcome } from '@lib/embedOwnership.types'
import { createEmbedOwnershipMachine } from '@lib/embedOwnershipMachine'
import type { EmbedRefreshErrorEvent } from '@lib/embedOwnershipMachine.types'
import { embedFailureMessage, embedViewState } from '@lib/embedOwnershipView'
import { prefillNewConversationWithGfsResource } from '@lib/gfsConversationPrefill'
import { derivePendingGfsDeepLinkConfirmation } from '@lib/gfsDeepLinkState'
import {
  authoritativeGfsStatus,
  expireGfsPreviewTabs,
  markPluginGfsPreviewUnavailable,
} from '@lib/gfsEntityChangeState'
import { gfsResourceOpenTarget, resolveGfsPreview } from '@lib/gfsPreview'
import type { GfsPreviewResource } from '@lib/gfsPreview'
import { retireClosedGfsPreviewOwners } from '@lib/gfsPreviewRetryOwnership'
import type { GfsResourceNavigationRequest } from '@lib/gfsResourceNavigationIntent'
import { gfsSessionScope } from '@lib/gfsSessionAuthority'
import { readGfsAccessState } from '@lib/gfsSessionAuthority'
import { buildGfsWatchKeys, gfsWatchKey } from '@lib/gfsWatchKeys'
import { purgeGfsSessionCache, refetchGfsAccess, refetchGfsRoots } from '@lib/gfsWatchReaction'
import { presentationLifetimeFor } from '@lib/presentationLifetime'
import { desktopQueryClient } from '@lib/queryClient'
import {
  canProcessSandboxUiDeepLinks,
  resolveSandboxUiDeepLinkApp,
  toActiveSandboxUiApps,
} from '@lib/sandboxUiAppSelection'
import {
  getConversationOriginForAppLaunch,
  getConversationOriginForNavigation,
} from '@lib/sandboxUiConversationOrigin'
import {
  MAX_SANDBOX_UI_DEEP_LINK_RETRY_ATTEMPTS,
  clearSandboxUiDeepLinkProcessingOwner,
  confirmPendingSandboxUiDeepLink,
  deferPendingSandboxUiDeepLink,
  dismissPendingSandboxUiDeepLinkFailure,
  enqueuePendingSandboxUiDeepLink,
  failPendingSandboxUiDeepLink,
  findPendingSandboxUiDeepLinkAwaitingConfirmation,
  getSandboxUiDeepLinkMetadataIdsToPrune,
  isPendingSandboxUiDeepLinkAwaitingConfirmation,
  isPendingSandboxUiDeepLinkStale,
  isSandboxUiDeepLinkProcessingOwner,
  removePendingSandboxUiDeepLink,
  resetPendingSandboxUiDeepLinkFailure,
  shouldPurgeSandboxUiDeepLinks,
} from '@lib/sandboxUiDeepLinkState'
import { errorMessage, isTransientSandboxUiTeamContextError } from '@lib/sandboxUiTransientErrors'
import { fileUrisOfWatchEvent, shownTabLocation } from '@lib/tabReferenceSuggestion'
import type { FilesResolvedLocation } from '@lib/tabReferenceSuggestion.types'
import {
  activeWorkspaceTab,
  closeWorkspaceTab,
  createWorkspaceTabsState,
  cycleWorkspaceTab,
  newChatTab,
  openAppTab,
  prepareNewChatWorkspaceTab,
  reconcileWorkspaceChatTab,
  refreshPreviewTab,
  reorderWorkspaceTab,
  selectLastWorkspaceTab,
  selectWorkspaceTab,
  selectWorkspaceTabAt,
  setFilesTabPath,
} from '@lib/workspaceTabs'
import type { WorkspaceTab, WorkspaceTabsState } from '@lib/workspaceTabs.types'
import { AgentsPage } from '@pages/AgentsPage'
import { AllSessionsPage } from '@pages/AllSessionsPage'
import { AuthPage } from '@pages/AuthPage'
import { ChatPage } from '@pages/ChatPage'
import { EditorWorkspacePage } from '@pages/EditorWorkspacePage'
import { FilePreviewPage } from '@pages/FilePreviewPage'
import { FilesPage } from '@pages/FilesPage'
import { McpServersPage } from '@pages/McpServersPage'
import { OnboardingPage } from '@pages/OnboardingPage'
import { SandboxUiPage } from '@pages/SandboxUiPage'
import type { SandboxUiConversationOrigin } from '@pages/SandboxUiPage.types'
import { SettingsPage } from '@pages/SettingsPage'
import { UnavailablePage } from '@pages/UnavailablePage'
import { WorkflowsPage } from '@pages/WorkflowsPage'
import type {
  EmbedLaunchPlan,
  PendingGfsDeepLink,
  PendingSandboxUiDeepLink,
  SandboxUiDeepLinkEnvelope,
  SandboxUiSessionInvalidation,
} from '@/App.types'
import { GfsDragSessionProvider } from '@/gfs/dragSession'
import type { ActiveSandboxUiApp, NavItem, ThemeMode } from '@/uiTypes'
import {
  type DesktopCommandId,
  getDesktopCommand,
  isDesktopCommandEligible,
  platformFromNavigator,
} from '../../src/desktopCommands'
import { type EditorSaveInput, editorServiceBinding } from '../../src/gfs/editorAuthority'

type PendingSandboxUiDeepLinkLaunch = {
  linkId: number
  generation: number
  originalTeamId: string
  linkTeamId?: string
  switchedTeam: boolean
  conversationOrigin: SandboxUiConversationOrigin | null
  originNavigation?: WorkspaceNavigationSnapshot
  originApp?: ActiveSandboxUiApp | null
  navigationIntentSequence?: number
  restoreWorkspace?: boolean
  originEmbedClosed?: boolean
}

type EmbedHandoffWaiter = {
  resolve: (outcome: 'ready' | 'failed') => void
  ownerLaunchId: LaunchId | null
  originReleased: boolean
  originClosed: boolean
}

function formatLinkProvidedEnvironmentName(name: string): string {
  const characters = Array.from(name.trim())
  if (characters.length <= 64) return characters.join('')
  return `${characters.slice(0, 63).join('')}…`
}

const SANDBOX_UI_DEEP_LINK_MANUAL_TEAM_CHANGE_MESSAGE =
  'App link paused because you switched teams. Retry to open it from the current team, or dismiss it.'
const SANDBOX_UI_DEEP_LINK_ROLLBACK_RETRY_MESSAGE =
  'Could not finish refreshing the previous team. Retry this app link.'
const SANDBOX_UI_DEEP_LINK_CLOSE_RETRY_MESSAGE =
  'The current app could not be safely closed. Retry this app link.'

// Every reveal gesture launches whatever app tab its commit leaves active.
const ACTIVE_TAB_LAUNCH: EmbedLaunchPlan = { kind: 'activeTab' }
// Closing a tab launches the app tab its commit activated, never one that was
// already active (a failed one must wait for an explicit gesture).
const ACTIVATED_TAB_LAUNCH: EmbedLaunchPlan = {
  kind: 'activeTab',
  onlyIfActivated: true,
}

function hasBlockingDesktopDialog(): boolean {
  return Boolean(
    document.querySelector('[role="dialog"][aria-modal="true"], .da-plugin-consent[role="dialog"]')
  )
}

function getInitialThemeMode(): ThemeMode {
  if (typeof window === 'undefined') return 'dark'
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY)
    if (saved === 'dark' || saved === 'light') return saved
  } catch {
    // Ignore storage failures in restricted environments.
  }
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
}

function getInitialSidebarCollapsed(): boolean {
  if (typeof window === 'undefined') return false
  try {
    return window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1'
  } catch {
    return false
  }
}

function DesktopUpdateRequiredDialog({
  currentVersion,
  latestVersion,
  onDownload,
}: {
  currentVersion: string
  latestVersion: string
  onDownload: () => void
}) {
  const titleId = React.useId()
  const descriptionId = React.useId()
  const detailsId = React.useId()
  const [detailsOpen, setDetailsOpen] = React.useState(false)

  return (
    <div className="desktop-update-dialog-backdrop" role="presentation">
      <section
        aria-describedby={descriptionId}
        aria-labelledby={titleId}
        aria-modal="true"
        className="desktop-update-dialog"
        role="dialog"
      >
        <h3 id={titleId}>Desktop update required</h3>
        <div className="desktop-update-dialog__body" id={descriptionId}>
          <p>
            This workspace requires the latest version of Evenfire Desktop before you can continue.
          </p>
        </div>
        <div className="desktop-update-dialog__actions">
          <Button block onClick={onDownload}>
            Download update
          </Button>
        </div>
        <button
          type="button"
          className="desktop-update-dialog__more-info"
          aria-controls={detailsId}
          aria-expanded={detailsOpen}
          onClick={() => setDetailsOpen(open => !open)}
        >
          {detailsOpen ? 'Hide info' : 'More info'}
        </button>
        {detailsOpen ? (
          <dl className="desktop-update-dialog__versions" id={detailsId}>
            <div>
              <dt>Installed</dt>
              <dd>{currentVersion}</dd>
            </div>
            <div>
              <dt>Latest</dt>
              <dd>{latestVersion}</dd>
            </div>
          </dl>
        ) : null}
      </section>
    </div>
  )
}

function isSameWorkspaceTabForGesture(visible: WorkspaceTab, live: WorkspaceTab): boolean {
  if (visible.id !== live.id || visible.kind !== live.kind) return false
  if (visible.kind !== 'chat') return true
  return (
    visible.draftOwnerId === live.draftOwnerId &&
    visible.chat?.chatId === live.chat?.chatId &&
    (visible.chat?.chatId == null || visible.chat.agentRef === live.chat?.agentRef)
  )
}

export function App() {
  const vm = useAppController()
  const queryClient = desktopQueryClient
  const editorOwner = editorDocumentOwner(document)
  const editorOwnerRevision = React.useSyncExternalStore(
    editorOwner.subscribe,
    editorOwner.getSnapshot,
    editorOwner.getSnapshot
  )
  const editorAccessScope = gfsSessionScope({
    isAuthenticated: vm.isAuthenticated,
    me: vm.me,
    runtimeConfigState: vm.runtimeConfigState,
  })
  const editorAccessGeneration = vm.sessionGeneration
  const editorAccessKey = React.useMemo(
    () =>
      editorAccessScope && isGfsSessionGeneration(editorAccessGeneration)
        ? desktopQueryKeys.gfsAccessState(editorAccessScope, editorAccessGeneration)
        : null,
    [editorAccessGeneration, editorAccessScope]
  )
  const subscribeEditorAccess = React.useCallback(
    (listener: () => void) => {
      if (!editorAccessKey) return () => {}
      const keyHash = hashKey(editorAccessKey)
      return queryClient.getQueryCache().subscribe(event => {
        if (event.query.queryHash === keyHash) listener()
      })
    },
    [editorAccessKey, queryClient]
  )
  const editorAccessSnapshot = React.useCallback(
    () => readGfsAccessState(queryClient, editorAccessScope, editorAccessGeneration),
    [editorAccessGeneration, editorAccessScope, queryClient]
  )
  const editorAccessState = React.useSyncExternalStore(
    subscribeEditorAccess,
    editorAccessSnapshot,
    editorAccessSnapshot
  )
  const editorCandidateController = React.useMemo(
    () => new EditorCandidateController(editorOwner),
    [editorOwner]
  )
  const editorPresentationMountRef = React.useRef<EditorPresentationMount | null>(null)
  if (!editorPresentationMountRef.current)
    editorPresentationMountRef.current = new EditorPresentationMount()
  const editorPresentationMount = editorPresentationMountRef.current
  const editorSignalsRevisionRef = React.useRef(0)
  const editorWatchSignalListeners = React.useRef(new Set<() => void>())
  const editorCloseDecisionRevision = React.useRef(0)
  const holdEditorCloseDecision = React.useCallback(
    (workspaceId: string, entryId: string) => {
      editorCloseDecisionRevision.current += 1
      return editorOwner.holdCloseDecision(workspaceId, entryId)
    },
    [editorOwner]
  )
  const editorAuthorityRevisionRef = React.useRef({ key: '', revision: 0 })
  const editorAttributionRevisionRef = React.useRef({ key: '', revision: 0 })
  const editorLiveStateRef = React.useRef({
    vm,
    workspaceTabs: vm.workspaceTabs,
  })
  editorLiveStateRef.current = { vm, workspaceTabs: vm.workspaceTabs }
  // Electron never fires `visibilitychange` on OS-window switching; bridge
  // DOM focus/blur so focus-aware query revalidation actually runs.
  useWindowFocusBridge()
  const [themeMode, setThemeMode] = React.useState<ThemeMode>(getInitialThemeMode)
  const [sidebarCollapsed, setSidebarCollapsed] = React.useState<boolean>(
    getInitialSidebarCollapsed
  )
  const [compactNavigation, setCompactNavigation] = React.useState(() =>
    window.matchMedia ? window.matchMedia('(max-width: 759px)').matches : window.innerWidth <= 759
  )
  const sidebarResize = useSidebarResize(compactNavigation)
  const [compactSidebarOpen, setCompactSidebarOpen] = React.useState(false)
  const compactSidebarTriggerRef = React.useRef<HTMLButtonElement | null>(null)
  const compactSidebarWasOpenRef = React.useRef(false)
  const compactSidebarCloseFocusRef = React.useRef<CompactMenuCloseFocus | null>(null)
  const compactNavigationControlOwnedFocusRef = React.useRef(false)
  const settledCompactDismissalOwnsFocusRef = React.useRef(false)
  const compactNavigationWasCompactRef = React.useRef(compactNavigation)
  const compactNavigationRef = React.useRef(compactNavigation)
  const compactSidebarOpenRef = React.useRef(compactSidebarOpen)
  compactNavigationRef.current = compactNavigation
  compactSidebarOpenRef.current = compactSidebarOpen
  const [sandboxUiConversationOrigin, setSandboxUiConversationOrigin] =
    React.useState<SandboxUiConversationOrigin | null>(null)
  const [sidebarSettingsMenuOpen, setSidebarSettingsMenuOpen] = React.useState(false)
  // Overlays opened from inside the chat surfaces (the delete confirmations).
  // The embedded app is a native view that paints above all renderer DOM, so
  // such an overlay is invisible in the chat drawer until the shell hides it.
  const [shellOverlaySources, setShellOverlaySources] = React.useState<ReadonlySet<string>>(
    () => new Set()
  )
  const setShellOverlay = React.useCallback((source: string, open: boolean) => {
    setShellOverlaySources(current => {
      if (current.has(source) === open) return current
      const next = new Set(current)
      if (open) next.add(source)
      else next.delete(source)
      return next
    })
  }, [])
  const shellOverlayValue = React.useMemo(() => ({ setShellOverlay }), [setShellOverlay])
  const chatShellOverlayOpen = shellOverlaySources.size > 0
  const gfsActionOverlay = useGfsActionOverlay(vm.isAuthenticated)
  const [headerShellOverlayOpen, setHeaderShellOverlayOpen] = React.useState(false)
  const [headerNotificationTrayOpen, setHeaderNotificationTrayOpen] = React.useState(false)
  const [notificationDrawerReady, setNotificationDrawerReady] = React.useState(false)
  const [notificationTrayLeft, setNotificationTrayLeft] = React.useState<number | null>(null)
  const [chatDrawerOpen, setChatDrawerOpen] = React.useState(false)
  const [chatDrawerReady, setChatDrawerReady] = React.useState(false)
  // Measured top of the embed slot, published as `--chat-drawer-top` so the fixed
  // drawer follows the app content down when the sandbox-ui header wraps (narrow
  // window). 0 means "not measured yet" -> the CSS fallback (64px) applies.
  const [chatDrawerEmbedTop, setChatDrawerEmbedTop] = React.useState<number | null>(null)
  // Measured bottom of the global tab strip, published as the rail top on DOM
  // tabs so the fixed chat drawer starts BELOW the strip (app tabs use the
  // embed-slot top instead). 0/null means "not measured yet" -> the CSS fallback.
  const [chatDrawerContentTop, setChatDrawerContentTop] = React.useState<number | null>(null)
  const [chatSwitcherFocusRequestId, setChatSwitcherFocusRequestId] = React.useState(0)
  const [availableSandboxUiApps, setAvailableSandboxUiApps] = React.useState<ActiveSandboxUiApp[]>(
    []
  )
  const [pendingSandboxUiDeepLinks, setPendingSandboxUiDeepLinks] = React.useState<
    PendingSandboxUiDeepLink[]
  >([])
  const [pendingGfsDeepLinks, setPendingGfsDeepLinks] = React.useState<PendingGfsDeepLink[]>([])
  const [sessionInvalidation, setSessionInvalidation] =
    React.useState<SandboxUiSessionInvalidation | null>(null)
  const [sessionInvalidationReadFailed, setSessionInvalidationReadFailed] = React.useState(false)
  const [sessionInvalidationRetryTick, setSessionInvalidationRetryTick] = React.useState(0)
  const [activeGfsDeepLink, setActiveGfsDeepLink] =
    React.useState<GfsResourceNavigationRequest | null>(null)
  const [gfsRouteDialogRequestId, setGfsRouteDialogRequestId] = React.useState(0)
  const [editorCloseTarget, setEditorCloseTarget] = React.useState<{
    tabId: string | null
    workspaceId: string
    entryId: string
    source: 'tab' | 'document'
    presentationIntent?: number
    closeHold: ReturnType<typeof editorOwner.holdCloseDecision>
  } | null>(null)
  const [editorCloseRiskAcknowledged, setEditorCloseRiskAcknowledged] = React.useState<{
    workspaceId: string
    entryId: string
    revision: number
  } | null>(null)
  const editorClosePromptRef = React.useRef<{
    promptId: string
    workspaceId: string
    entryId: string
    entry: NonNullable<ReturnType<typeof editorOwner.getLiveEntryForLifecycle>>
    closeHold: ReturnType<typeof editorOwner.holdCloseDecision>
    navigationIntent: number
  } | null>(null)
  React.useEffect(() => {
    if (
      !editorCloseTarget ||
      editorOwner.classifyEntry(editorCloseTarget.workspaceId, editorCloseTarget.entryId) === 'live'
    )
      return
    editorCloseTarget.closeHold?.release()
    setEditorCloseTarget(current => (current === editorCloseTarget ? null : current))
    setEditorCloseRiskAcknowledged(current =>
      current?.workspaceId === editorCloseTarget.workspaceId &&
      current.entryId === editorCloseTarget.entryId
        ? null
        : current
    )
  }, [editorCloseTarget, editorOwner, editorOwnerRevision])
  React.useLayoutEffect(
    () => (editorCloseTarget ? editorCloseTarget.closeHold.release : undefined),
    [editorCloseTarget, editorOwner]
  )
  React.useEffect(() => {
    const request = (event: Event) => {
      if (
        editorCloseTarget ||
        editorClosePromptRef.current ||
        editorOwner.hasEditorCloseInteraction() ||
        hasBlockingDesktopDialog()
      )
        return
      const live = editorLiveStateRef.current
      const currentTabs = live.vm.getWorkspaceTabsSnapshot?.() ?? live.workspaceTabs
      const activeWorkspaceTab =
        currentTabs.tabs.find(tab => tab.id === currentTabs.activeTabId) ?? null
      const selectedEditorEntry =
        activeWorkspaceTab?.kind === 'editor' ? activeWorkspaceTab.editor?.entryIncarnation : null
      const requested = (event as CustomEvent<unknown>).detail
      const detailTarget =
        requested && typeof requested === 'object' && 'target' in requested
          ? (requested as { target?: unknown }).target
          : requested
      const requestedTarget =
        detailTarget &&
        typeof detailTarget === 'object' &&
        typeof (detailTarget as { workspaceId?: unknown }).workspaceId === 'string' &&
        typeof (detailTarget as { entryId?: unknown }).entryId === 'string'
          ? (detailTarget as { workspaceId: string; entryId: string })
          : null
      const requestedIntent =
        requested &&
        typeof requested === 'object' &&
        typeof (requested as { navigationIntent?: unknown }).navigationIntent === 'number'
          ? (requested as { navigationIntent: number }).navigationIntent
          : null
      if (requestedIntent !== null && !live.vm.isNavigationIntentCurrent(requestedIntent)) return
      const target = requestedTarget ?? editorOwner.captureCloseTarget(selectedEditorEntry)
      if (target && editorOwner.classifyEntry(target.workspaceId, target.entryId) === 'absent')
        return
      if (!target) return
      const entry = editorOwner.getLiveEntryForLifecycle(target.workspaceId, target.entryId)
      if (!entry) return
      const promptId = crypto.randomUUID()
      const closeHold = holdEditorCloseDecision(target.workspaceId, target.entryId)
      const navigationIntent = requestedIntent ?? live.vm.navigationIntentSequence
      editorClosePromptRef.current = { promptId, ...target, entry, closeHold, navigationIntent }
      void window.clerum.window.showEditorClosePrompt(promptId).then(
        result => {
          const pending = editorClosePromptRef.current
          if (!pending || pending.promptId !== promptId) return
          editorClosePromptRef.current = null
          const lifecycleEntry = editorOwner.getLiveEntryForLifecycle(
            pending.workspaceId,
            pending.entryId
          )
          if (
            result.kind !== 'resolve' ||
            !live.vm.isNavigationIntentCurrent(pending.navigationIntent) ||
            editorOwner.classifyEntry(pending.workspaceId, pending.entryId) === 'absent' ||
            (lifecycleEntry !== null && lifecycleEntry !== pending.entry)
          ) {
            pending.closeHold.release()
            return
          }
          setEditorCloseRiskAcknowledged(null)
          setEditorCloseTarget({
            workspaceId: pending.workspaceId,
            entryId: pending.entryId,
            tabId: null,
            source: 'document',
            closeHold: pending.closeHold,
            presentationIntent: pending.navigationIntent,
          })
        },
        error => {
          if (editorClosePromptRef.current?.promptId === promptId) {
            editorClosePromptRef.current.closeHold.release()
            editorClosePromptRef.current = null
          }
          globalThis.reportError(
            new Error('The editor close prompt could not be presented', {
              cause: error,
            })
          )
        }
      )
    }
    window.addEventListener('editor:close-resolution-requested', request)
    return () => window.removeEventListener('editor:close-resolution-requested', request)
  }, [editorCloseTarget, editorOwner, holdEditorCloseDecision])
  React.useEffect(() => {
    const unsubscribe = editorOwner.subscribe(() => {
      const pending = editorClosePromptRef.current
      if (!pending || editorOwner.classifyEntry(pending.workspaceId, pending.entryId) === 'live')
        return
      editorClosePromptRef.current = null
      pending.closeHold.release()
      void window.clerum.window.cancelEditorClosePrompt(pending.promptId).catch(error => {
        globalThis.reportError(
          new Error('The editor close prompt could not be canceled', {
            cause: error,
          })
        )
      })
    })
    return () => {
      unsubscribe()
    }
  }, [editorOwner])
  React.useEffect(
    () => () => {
      const pending = editorClosePromptRef.current
      editorClosePromptRef.current = null
      if (pending) {
        pending.closeHold.release()
        void window.clerum.window.cancelEditorClosePrompt(pending.promptId).catch(error => {
          globalThis.reportError(
            new Error('The editor close prompt could not be canceled', {
              cause: error,
            })
          )
        })
      }
    },
    []
  )
  const [sandboxUiDeepLinkRetryTick, setSandboxUiDeepLinkRetryTick] = React.useState(0)
  // The universal tab store lives in the controller (single writer; `vm.navItem`
  // is its projection). App composes the strip/reveal/reconcile over it.
  const workspaceTabs = vm.workspaceTabs
  const visibleWorkspaceTabs = React.useMemo(
    () =>
      workspaceTabs.tabs.map(tab =>
        tab.kind === 'editor'
          ? { ...tab, title: 'Editor' }
          : tab.kind === 'chat' && tab.chat?.agentRef && vm.isHostAccessBlocked(tab.chat.agentRef)
            ? { ...tab, title: 'Conversation unavailable' }
            : tab
      ),
    [workspaceTabs.tabs, vm.hostAuthorityRevision, vm.isHostAccessBlocked]
  )
  const setWorkspaceTabs = vm.setWorkspaceTabs
  const navigationIntentSequenceRef = React.useRef(vm.navigationIntentSequence)
  navigationIntentSequenceRef.current = vm.navigationIntentSequence
  const nextChatTabId = vm.nextWorkspaceTabId
  const workspaceTabsRef = React.useRef(workspaceTabs)
  const chatDrawerRef = React.useRef<HTMLElement | null>(null)
  // Mirrors `chatDrawerVisible` so the chat-tab handlers (which run from stable
  // callbacks) can tell whether a reveal should target the in-app drawer or the
  // full-screen chat route without re-binding on every render.
  const chatDrawerVisibleRef = React.useRef(false)
  // Mirrors `chatDrawerDivertable`: the drawer is a VALID surface to divert a
  // gesture into only when the app is live AND the panel is wide enough to render
  // it. Below the minimum width the drawer is suppressed, so "new chat" /
  // notification gestures must fall back to the full-screen chat route instead of
  // landing in a hidden drawer (an unreachable chat). Read from stable callbacks,
  // hence a ref.
  const chatDrawerDivertableRef = React.useRef(false)
  // Set when `chat.switcher` fires with the drawer still closed: the switcher is
  // not mounted yet, so we open the drawer and defer the focus bump until its
  // column commits.
  const pendingChatSwitcherFocusRef = React.useRef(false)
  // Mirror of the app's originating conversation so the drawer can be seeded
  // from it inside stable callbacks.
  const sandboxUiConversationOriginRef = React.useRef<SandboxUiConversationOrigin | null>(null)
  sandboxUiConversationOriginRef.current = sandboxUiConversationOrigin
  const [composerFocusRequestId, setComposerFocusRequestId] = React.useState(0)
  const [globalSearchFocusRequestId, setGlobalSearchFocusRequestId] = React.useState(0)
  const [notificationOpenRequestId, setNotificationOpenRequestId] = React.useState(0)
  const [sidebarToggleRequestId, setSidebarToggleRequestId] = React.useState(0)
  const [titlebarActionsRoot, setTitlebarActionsRoot] = React.useState<HTMLDivElement | null>(null)
  const [titlebarLeadingRoot, setTitlebarLeadingRoot] = React.useState<HTMLDivElement | null>(null)
  const [chatLocalSearchOpen, setChatLocalSearchOpen] = React.useState(false)
  const [chatLocalSearchState, setChatLocalSearchState] = React.useState<{
    query: string
    currentMatch: ChatLocalMatch | null
  }>({ query: '', currentMatch: null })
  const [sandboxLocalSearchRequestId, setSandboxLocalSearchRequestId] = React.useState(0)
  const [commandPaletteOpen, setCommandPaletteOpen] = React.useState(false)
  const [commandPaletteReturnToSandbox, setCommandPaletteReturnToSandbox] = React.useState(false)
  const [settingsShortcutsRequestId, setSettingsShortcutsRequestId] = React.useState(0)
  const chatLocalSearchPreviousFocusRef = React.useRef<HTMLElement | null>(null)
  const contentPanelRef = React.useRef<HTMLElement | null>(null)
  const activeConversationOriginRef = React.useRef<SandboxUiConversationOrigin | null>(null)
  const processingSandboxUiDeepLinkIdRef = React.useRef<number | null>(null)
  const pendingSandboxUiDeepLinksRef = React.useRef<PendingSandboxUiDeepLink[]>([])
  const sandboxUiDeepLinkMinimumIdRef = React.useRef(1)
  const pendingGfsDeepLinksRef = React.useRef<PendingGfsDeepLink[]>([])
  const processingGfsDeepLinkIdRef = React.useRef<number | null>(null)
  const activeGfsDeepLinkRef = React.useRef<GfsResourceNavigationRequest | null>(null)
  const sessionInvalidationRef = React.useRef<SandboxUiSessionInvalidation | null>(null)
  const sessionInvalidationQueueRevisionRef = React.useRef(0)
  activeGfsDeepLinkRef.current = activeGfsDeepLink
  const acknowledgedGfsDeepLinkIdsRef = React.useRef(new Set<number>())
  const gfsDeepLinkIdentityRef = React.useRef<string | null | undefined>(undefined)
  const gfsDeepLinkGenerationRef = React.useRef(0)
  const gfsDeepLinkMinimumIdRef = React.useRef(0)
  const gfsDeepLinkAcceptingRef = React.useRef(true)
  const gfsRouteDialogRequestSequenceRef = React.useRef(0)
  const sandboxUiDeepLinkRestoreTeamByIdRef = React.useRef(new Map<number, string>())
  const sandboxUiDeepLinkOriginNavigationByIdRef = React.useRef(
    new Map<number, WorkspaceNavigationSnapshot>()
  )
  const sandboxUiDeepLinkOriginAppByIdRef = React.useRef(
    new Map<number, ActiveSandboxUiApp | null>()
  )
  const sandboxUiDeepLinkIntentByIdRef = React.useRef(new Map<number, number>())
  const sandboxUiDeepLinkClosedOriginEmbedsRef = React.useRef(new Set<number>())
  const sandboxUiDeepLinkIdentityRef = React.useRef<string | null | undefined>(undefined)
  const sandboxUiDeepLinkGenerationRef = React.useRef(0)
  const sessionInvalidationRefs = React.useRef({
    sessionInvalidationRef,
    sessionInvalidationQueueRevisionRef,
    sandboxUiDeepLinkMinimumIdRef,
    gfsDeepLinkMinimumIdRef,
    gfsDeepLinkGenerationRef,
    gfsDeepLinkAcceptingRef,
    pendingGfsDeepLinksRef,
    processingGfsDeepLinkIdRef,
    activeGfsDeepLinkRef,
    pendingSandboxUiDeepLinksRef,
    activeConversationOriginRef,
  }).current
  const gfsDeepLinkRefs = React.useRef({
    acknowledgedGfsDeepLinkIdsRef,
    pendingGfsDeepLinksRef,
    activeGfsDeepLinkRef,
    processingGfsDeepLinkIdRef,
    sessionInvalidationRef,
    sessionInvalidationQueueRevisionRef,
    gfsDeepLinkAcceptingRef,
    gfsDeepLinkMinimumIdRef,
    gfsDeepLinkIdentityRef,
    gfsDeepLinkGenerationRef,
  }).current
  workspaceTabsRef.current = workspaceTabs
  const availableSandboxUiAppsRef = React.useRef(availableSandboxUiApps)
  availableSandboxUiAppsRef.current = availableSandboxUiApps
  const setWorkspaceTabsRef = React.useRef(setWorkspaceTabs)
  setWorkspaceTabsRef.current = setWorkspaceTabs
  const editorExternalAuthorityKey = React.useCallback(() => {
    const live = editorLiveStateRef.current
    const workspace = editorOwner.getWorkspace()
    const receipt = editorOwner.capture()
    const scope = gfsSessionScope({
      isAuthenticated: live.vm.isAuthenticated,
      me: live.vm.me,
      runtimeConfigState: live.vm.runtimeConfigState,
    })
    const generation = live.vm.sessionGeneration
    return JSON.stringify([
      receipt.resetFence,
      receipt.bindingFence,
      receipt.readFence,
      receipt.publicationSequence,
      workspace?.workspace.identity.workspaceIncarnation ?? null,
      scope,
      generation,
      readGfsAccessState(queryClient, scope, generation),
    ])
  }, [editorOwner, queryClient])
  const editorAuthorityRevision = React.useCallback(() => {
    const key = editorExternalAuthorityKey()
    const revision = editorAuthorityRevisionRef.current
    if (revision.key !== key) {
      revision.key = key
      revision.revision += 1
    }
    return revision.revision
  }, [editorExternalAuthorityKey])
  const editorAttributionRevision = React.useCallback(() => {
    const live = editorLiveStateRef.current
    const workspace = editorOwner.getWorkspace()
    const receipt = editorOwner.capture()
    const scope = gfsSessionScope({
      isAuthenticated: live.vm.isAuthenticated,
      me: live.vm.me,
      runtimeConfigState: live.vm.runtimeConfigState,
    })
    const key = JSON.stringify([
      receipt.resetFence,
      receipt.bindingFence,
      receipt.publicationSequence,
      workspace?.workspace.identity.workspaceIncarnation ?? null,
      scope,
      live.vm.sessionGeneration,
    ])
    const revision = editorAttributionRevisionRef.current
    if (revision.key !== key) {
      revision.key = key
      revision.revision += 1
    }
    return revision.revision
  }, [editorOwner])
  const subscribeEditorSignals = React.useCallback(
    (listener: () => void) => {
      const notify = () => {
        editorSignalsRevisionRef.current += 1
        editorAuthorityRevision()
        editorAttributionRevision()
        listener()
      }
      const unsubscribeOwner = editorOwner.subscribe(notify)
      const unsubscribeQueries = queryClient.getQueryCache().subscribe(notify)
      const watchListeners = editorWatchSignalListeners.current
      watchListeners.add(notify)
      return () => {
        watchListeners.delete(notify)
        unsubscribeQueries()
        unsubscribeOwner()
      }
    },
    [editorAttributionRevision, editorAuthorityRevision, editorOwner, queryClient]
  )
  const editorSignalsSnapshot = React.useCallback(() => editorSignalsRevisionRef.current, [])

  // The app chrome tied to a live embed: what it was opened from and the shell
  // overlays raised over it.
  const resetEmbedChrome = React.useCallback(() => {
    setSandboxUiConversationOrigin(null)
    setHeaderShellOverlayOpen(false)
    setSidebarSettingsMenuOpen(false)
  }, [])
  const leaveSandboxForChat = resetEmbedChrome

  // Which launch owns the native embed (one machine per App). The machine is
  // not recreated when the tab store is reset for a new principal: views the
  // previous store owned must still be closed by it, and the routes it
  // remembers are keyed by tab ids that are never reused.
  const [embedRefreshError, setEmbedRefreshError] = React.useState<EmbedRefreshErrorEvent | null>(
    null
  )
  const handoffWaitersRef = React.useRef(new Map<number, EmbedHandoffWaiter>())
  const [embed] = React.useState(() =>
    createEmbedOwnershipMachine({
      bridge: {
        open: request => window.clerum.sandboxUi.open(request),
        close: request => window.clerum.sandboxUi.close(request),
      },
      updateTabs: updater => setWorkspaceTabsRef.current(updater),
      onHandoffReady: requestId => {
        const waiter = handoffWaitersRef.current.get(requestId)
        handoffWaitersRef.current.delete(requestId)
        waiter?.resolve('ready')
      },
      onHandoffFailed: requestId => {
        const waiter = handoffWaitersRef.current.get(requestId)
        handoffWaitersRef.current.delete(requestId)
        waiter?.resolve('failed')
      },
      onOwnerRefreshError: event =>
        setEmbedRefreshError({
          launchId: event.launchId,
          message: event.message,
        }),
      // The machine already drops recoveries of a launch that lost the embed;
      // matching the launch here keeps one from ever clearing another's error.
      onOwnerRefreshRecovered: event =>
        setEmbedRefreshError(prev => (prev?.launchId === event.launchId ? null : prev)),
      onTransition: ({ event, previous, next }) => {
        if (event.type === 'closeFailed') {
          vm.pushToast(
            'The current app could not be closed safely. Try launching it again.',
            'error'
          )
        }
        // The tab stays but its embed is gone (back to apps, team handoff, a
        // failed open, a crash, a session end): drop the chrome that belonged
        // to it, as the picker it falls back to has none. Leaving the tab is
        // handled by whatever gesture left it.
        if (
          previous.owner !== null &&
          next.owner === null &&
          previous.activeAppTabId === next.activeAppTabId
        ) {
          resetEmbedChrome()
        }
      },
    })
  )
  const embedState = useEmbedOwnership(embed)
  const embedView = embedViewState(embedState)
  const embedOwner =
    embedView.kind === 'minting' || embedView.kind === 'mounted' ? embedView.launch : null
  const sandboxUiMounted = embedView.kind === 'mounted'
  // The app the embed is showing, named from the trusted catalog when it has it.
  const activeSandboxUiApp = React.useMemo<ActiveSandboxUiApp | null>(() => {
    if (!embedOwner) return null
    return (
      availableSandboxUiApps.find(app => app.appRef === embedOwner.appRef) ?? {
        appRef: embedOwner.appRef,
        label: embedOwner.app.label ?? embedOwner.appRef,
        defaultPath: embedOwner.app.defaultPath ?? '/',
      }
    )
  }, [availableSandboxUiApps, embedOwner])

  const activeTabAppRef =
    vm.activeWorkspaceTab?.kind === 'app' ? (vm.activeWorkspaceTab.app?.appRef ?? null) : null

  // StrictMode replays effects (cleanup, then setup) on the same instance, so
  // only a cleanup that no setup follows is the real unmount that disposes the
  // machine. Continuations awaiting a launch or a handoff race this, so none is
  // left hanging, and none acts after it.
  const embedLifetimeRef = React.useRef<{
    mounts: number
    disposed: boolean
    unmounted: Promise<void>
    resolveUnmounted: () => void
  } | null>(null)
  if (embedLifetimeRef.current === null) {
    let resolveUnmounted: () => void = () => {}
    const unmounted = new Promise<void>(resolve => (resolveUnmounted = resolve))
    embedLifetimeRef.current = {
      mounts: 0,
      disposed: false,
      unmounted,
      resolveUnmounted,
    }
  }
  React.useEffect(() => {
    const lifetime = embedLifetimeRef.current!
    lifetime.mounts += 1
    const sandboxUi = window.clerum.sandboxUi
    const offReleased = sandboxUi.onReleased?.(event => {
      for (const waiter of handoffWaitersRef.current.values()) {
        if (waiter.ownerLaunchId !== null && waiter.ownerLaunchId === event.launchId) {
          waiter.originReleased = true
          waiter.originClosed = event.reason === 'closed'
        }
      }
      embed.onReleased(event)
    })
    const offTitle = sandboxUi.onTitleChanged?.(event => embed.onTitleChanged(event))
    const offRefreshError = sandboxUi.onRefreshError?.(event => embed.onRefreshError(event))
    const offRefreshRecovered = sandboxUi.onRefreshRecovered?.(event =>
      embed.onRefreshRecovered(event)
    )
    return () => {
      offReleased?.()
      offTitle?.()
      offRefreshError?.()
      offRefreshRecovered?.()
      lifetime.mounts -= 1
      queueMicrotask(() => {
        if (lifetime.mounts > 0 || lifetime.disposed) return
        lifetime.disposed = true
        embed.dispose()
        lifetime.resolveUnmounted()
      })
    }
  }, [embed])

  // Resolves with the launch's single outcome, or `null` once App is gone.
  const awaitLaunchOutcome = React.useCallback(
    async (launchId: LaunchId): Promise<LaunchOutcome | null> => {
      const lifetime = embedLifetimeRef.current!
      const settled = embed.whenSettled(launchId)
      if (!settled || lifetime.disposed) return null
      const outcome = await Promise.race([settled, lifetime.unmounted.then(() => null)])
      return lifetime.disposed ? null : outcome
    },
    [embed]
  )

  // Main is the only one that knows when a view is gone; the tab store is the
  // only one that knows which tab is active. The machine learns the latter
  // here, in the commit that changes it, before any gesture launches into it.
  const activeSandboxUiTabId =
    !vm.appsPickerActive && vm.activeWorkspaceTab?.kind === 'app' ? vm.activeWorkspaceTab.id : null
  React.useLayoutEffect(() => {
    embed.dispatch({ type: 'projected', activeAppTabId: activeSandboxUiTabId })
  }, [activeSandboxUiTabId, embed])

  // The launch of the app tab the last commit left active, or none when that
  // tab is not an app or its app cannot be resolved right now (registry
  // reconciling, list refreshing): the tab is left intact. The list coming back
  // does not relaunch it; the next gesture that launches into the tab does.
  const launchForActiveAppTab = React.useCallback((): Launch | null => {
    const state = embed.getSnapshot()
    const tabId = state.activeAppTabId
    if (tabId === null) return null
    const tab = workspaceTabsRef.current.tabs.find(candidate => candidate.id === tabId)
    const appRef = tab?.kind === 'app' ? tab.app?.appRef : undefined
    if (!tab || !appRef) return null
    // The label names the app in consent prompts: always the catalog's, never
    // the tab title, which the embedded app itself controls. A view still live
    // on the tab already carries the catalog's, so relaunching it does not
    // depend on the list being loaded right now.
    const catalogApp = availableSandboxUiAppsRef.current.find(
      candidate => candidate.appRef === appRef
    )
    const liveOwner = state.owner === null ? undefined : state.views.get(state.owner)
    const app = catalogApp
      ? { label: catalogApp.label, defaultPath: catalogApp.defaultPath }
      : liveOwner?.tabId === tabId
        ? liveOwner.app
        : null
    if (!app) return null
    const savedRoutePath = tab.app?.savedRoutePath
    return {
      launchId: crypto.randomUUID(),
      tabId,
      appRef,
      route: {
        kind: 'tab',
        ...(savedRoutePath !== undefined ? { routePath: savedRoutePath } : {}),
      },
      app,
    }
  }, [embed])

  // The single seam through which a gesture activates a tab and launches an app
  // into it. The store commits under `flushSync`, which also delivers the
  // commit's projection to the machine, and only then is the launch built and
  // dispatched: the machine judges it against the tab that is really active
  // (a launch whose tab the commit did not leave active is dropped). `update`
  // must be an updater, never a value derived from `workspaceTabsRef`:
  // `flushSync` also commits any pending store update, and a stale value applied
  // after it would silently undo it. `reveal` loads the content of the tab the
  // gesture targets (a chat, the drawer of an app launch) in the same commit.
  // Must only run from an event or async continuation — inside a render or
  // effect `flushSync` does not flush.
  const activateAndLaunch = React.useCallback(
    (
      update: (state: WorkspaceTabsState) => WorkspaceTabsState,
      reveal?: () => void,
      plan?: EmbedLaunchPlan
    ): LaunchId | null => {
      const activeAppTabBefore = embed.getSnapshot().activeAppTabId
      flushSync(() => {
        vm.clearAppsPicker()
        setWorkspaceTabs(update)
        reveal?.()
      })
      if (!plan) return null
      if (
        plan.kind === 'activeTab' &&
        plan.onlyIfActivated &&
        embed.getSnapshot().activeAppTabId === activeAppTabBefore
      ) {
        return null
      }
      const launch: Launch | null =
        plan.kind === 'activeTab'
          ? launchForActiveAppTab()
          : {
              launchId: crypto.randomUUID(),
              tabId: plan.tabId,
              appRef: plan.app.appRef,
              route:
                plan.app.routePath !== undefined
                  ? { kind: 'explicit', routePath: plan.app.routePath }
                  : { kind: 'tab' },
              app: { label: plan.app.label, defaultPath: plan.app.defaultPath },
            }
      if (!launch) return null
      embed.registerWhenSettled(launch.launchId)
      embed.dispatch(
        plan.kind === 'activeTab' && plan.replace
          ? { type: 'relaunch', launch }
          : { type: 'intent', launch }
      )
      return launch.launchId
    },
    [embed, launchForActiveAppTab, setWorkspaceTabs, vm.clearAppsPicker]
  )

  // Reopen after a crash and Retry after a session failure: tear the active
  // tab's view down, healthy or not, and open a fresh one (new view, new
  // session) where the old one stood. It never comes from a re-click, which
  // leaves a live view alone.
  const relaunchActiveApp = React.useCallback(() => {
    activateAndLaunch(state => state, undefined, {
      kind: 'activeTab',
      replace: true,
    })
  }, [activateAndLaunch])

  // Refresh reloads a mounted view in place, so the app keeps its session
  // storage, history and full URL and nothing is minted. Read from the machine,
  // not the last render: the view may have ended, or a relaunch may have taken
  // the tab, since Refresh was offered. Without a mounted view there is nothing
  // to reload, so the tab is relaunched instead.
  const refreshActiveApp = React.useCallback(() => {
    const state = embed.getSnapshot()
    const owner = state.owner === null ? undefined : state.views.get(state.owner)
    if (owner?.phase !== 'mounted') {
      relaunchActiveApp()
      return
    }
    void window.clerum.sandboxUi.reload({ launchId: owner.launchId }).catch(error => {
      console.warn('[SandboxUI] Could not reload the app:', error)
    })
  }, [embed, relaunchActiveApp])

  // Load the CONTENT of a workspace tab once it is (about to be) active — the
  // universal reveal seam. It never selects the tab itself (the store already
  // owns identity/active). Chat tabs delegate to `handleSelectChatAgent` (the
  // pending-selection machine, §4 — never reimplemented); app tabs are launched
  // by the seam from the committed store, not here; DOM tabs (files/settings)
  // render from the derived `navItem`, so this only drops the app chrome.
  // `clicked`: the user picked this very tab. Only then is a blank chat tab's
  // agent a choice to wake its host; a reveal that follows a close, a keyboard
  // tab command or a composer shortcut shows a tab the implicit default may
  // have seeded, so it does not wake.
  const revealWorkspaceTab = React.useCallback(
    (
      tab: WorkspaceTab | undefined,
      inDrawer = chatDrawerVisibleRef.current,
      navigationIntentAlreadyStarted = false,
      clicked = false
    ) => {
      if (
        !tab ||
        tab.kind === 'files' ||
        tab.kind === 'settings' ||
        tab.kind === 'preview' ||
        tab.kind === 'editor'
      ) {
        if (!inDrawer) leaveSandboxForChat()
        return
      }
      if (tab.kind === 'sessions') {
        // All sessions has no chat drawer, so revealing it from the strip, a
        // neighbor close or a tab shortcut closes the drawer intent the same way
        // a full-screen chat reveal does below. A surviving intent would make the
        // next row opened from the list land in a drawer that is not there, and
        // leave an empty drawer with a blank chat when the user returns to Files.
        setChatDrawerOpen(false)
        if (!inDrawer) leaveSandboxForChat()
        return
      }
      if (tab.kind === 'app') return
      const agentRef = tab.chat?.agentRef ?? null
      const chatId = tab.chat?.chatId ?? null
      const navigationIntentOption = navigationIntentAlreadyStarted
        ? { navigationIntentAlreadyStarted: true }
        : {}
      const blankWakeOption = clicked ? {} : { wake: false }
      if (inDrawer) {
        // Swap the shared <ChatPage>'s conversation in place, keeping the live
        // app mounted and the `apps` route active. A blank tab with no agent
        // simply shows the empty composer — there is nothing to navigate to.
        if (agentRef) {
          vm.handleSelectChatAgent(
            agentRef,
            chatId
              ? {
                  chatId,
                  title: tab.title,
                  selectLatest: false,
                  keepNavItem: true,
                  ...navigationIntentOption,
                }
              : {
                  selectLatest: false,
                  keepNavItem: true,
                  workspaceTabId: tab.id,
                  ...navigationIntentOption,
                  ...blankWakeOption,
                }
          )
        }
        return
      }
      // R4 (mini-spec 04a §D): revealing a chat tab full-screen collapses the
      // drawer BEFORE the chat shows. Effective visibility already drops this
      // commit because `drawerAvailable` goes false once a chat tab is active;
      // clearing the open INTENT here keeps the drawer from silently re-opening
      // when the user later returns to a non-chat tab (going to a chat is an
      // explicit focus change; R5's "intact" only spans non-chat ↔ non-chat).
      setChatDrawerOpen(false)
      leaveSandboxForChat()
      if (agentRef) {
        vm.handleSelectChatAgent(
          agentRef,
          chatId
            ? {
                chatId,
                title: tab.title,
                selectLatest: false,
                ...navigationIntentOption,
              }
            : { selectLatest: false, ...navigationIntentOption, ...blankWakeOption }
        )
      } else {
        vm.handleNavSelect(DESKTOP_ROUTES.chat)
      }
    },
    [leaveSandboxForChat, vm.handleNavSelect, vm.handleSelectChatAgent]
  )

  // Global strip selection: activate the tab (so `navItem` derives this commit),
  // then reveal its content.
  const handleSelectWorkspaceTab = React.useCallback(
    (id: string) => {
      const visible = workspaceTabsRef.current.tabs.find(candidate => candidate.id === id)
      const tab = vm.getWorkspaceTabs().tabs.find(candidate => candidate.id === id)
      if (!visible || !tab || !isSameWorkspaceTabForGesture(visible, tab)) return
      vm.beginUserNavigationIntent()
      // Re-clicking the active app tab relaunches it only when its view is gone;
      // a live view is left as it is (Refresh is the explicit reload).
      activateAndLaunch(
        state => selectWorkspaceTab(state, id),
        () => revealWorkspaceTab(tab, false, true, true),
        ACTIVE_TAB_LAUNCH
      )
    },
    [activateAndLaunch, revealWorkspaceTab, vm.beginUserNavigationIntent, vm.getWorkspaceTabs]
  )

  // Drawer switcher selection: reveal the chat IN the drawer (keepNavItem), never
  // stealing focus from the active app tab.
  const handleSelectDrawerChatTab = React.useCallback(
    (id: string) => {
      const visible = workspaceTabsRef.current.tabs.find(
        candidate => candidate.id === id && candidate.kind === 'chat'
      )
      const tab = vm.getWorkspaceTabs().tabs.find(candidate => candidate.id === id)
      if (visible && tab && isSameWorkspaceTabForGesture(visible, tab)) {
        vm.beginUserNavigationIntent()
        revealWorkspaceTab(tab, true, true, true)
      }
    },
    [revealWorkspaceTab, vm.beginUserNavigationIntent, vm.getWorkspaceTabs]
  )

  const canCloseWorkspaceTab = React.useCallback((_tab: WorkspaceTab) => true, [])
  const canCommitWorkspaceTabClose = React.useCallback(
    (tab: WorkspaceTab, closeDecisionToken?: symbol) => {
      if (
        tab.kind === 'editor' &&
        editorOwner.hasEditorCloseInteraction() &&
        (!closeDecisionToken || !editorOwner.canCompleteCloseDecision(closeDecisionToken))
      )
        return false
      if (
        tab.kind !== 'editor' ||
        !tab.editor ||
        vm.classifyEditorEntry(tab.editor.workspaceIncarnation, tab.editor.entryIncarnation) ===
          'absent'
      )
        return true
      const entry = editorOwner.getLiveEntryForLifecycle(
        tab.editor.workspaceIncarnation,
        tab.editor.entryIncarnation
      )
      return !entry || !entry.value.reader.hasUnresolvedText()
    },
    [editorOwner, vm.classifyEditorEntry]
  )

  const handleCloseWorkspaceTab = React.useCallback(
    (id: string, closeDecisionToken?: symbol) => {
      const visibleTab = workspaceTabsRef.current.tabs.find(tab => tab.id === id)
      const current = vm.getWorkspaceTabs()
      const target = current.tabs.find(tab => tab.id === id)
      if (!visibleTab || !target || !isSameWorkspaceTabForGesture(visibleTab, target)) return
      if (!canCloseWorkspaceTab(target)) return
      if (
        target.kind === 'editor' &&
        editorOwner.hasEditorCloseInteraction() &&
        (!closeDecisionToken || !editorOwner.canCompleteCloseDecision(closeDecisionToken))
      )
        return
      if (target.kind === 'editor' && target.editor) {
        const entry = editorOwner.getLiveEntryForLifecycle(
          target.editor.workspaceIncarnation,
          target.editor.entryIncarnation
        )
        if (entry?.value.reader.hasUnresolvedText()) {
          setEditorCloseRiskAcknowledged(null)
          setEditorCloseTarget({
            tabId: id,
            workspaceId: target.editor.workspaceIncarnation,
            entryId: target.editor.entryIncarnation,
            source: 'tab',
            closeHold: holdEditorCloseDecision(
              target.editor.workspaceIncarnation,
              target.editor.entryIncarnation
            ),
          })
          if (current.activeTabId !== id) {
            vm.beginUserNavigationIntent()
            activateAndLaunch(state => selectWorkspaceTab(state, id))
          }
          return
        }
      }
      const wasActive = current.activeTabId === id
      const projected = closeWorkspaceTab(current, id)
      if (projected === current) return
      releaseComposerDraftForWorkspaceTab(target.draftOwnerId ?? id)
      if (wasActive || activeGfsDeepLinkRef.current?.ownerTabId === id) {
        vm.beginUserNavigationIntent()
      }
      // Closing the active tab activates a neighbor (or empties the workspace,
      // §5). Reveal it so its content follows the strip. Whether an app is
      // launched is decided on the commit, not on App's last render: a pending
      // update may have made the closed tab the active one.
      activateAndLaunch(
        state => {
          const target = state.tabs.find(tab => tab.id === id)
          return target && canCommitWorkspaceTabClose(target, closeDecisionToken)
            ? closeWorkspaceTab(state, id)
            : state
        },
        wasActive ? () => revealWorkspaceTab(activeWorkspaceTab(projected), false) : undefined,
        ACTIVATED_TAB_LAUNCH
      )
      const committed = vm.getWorkspaceTabsSnapshot?.() ?? workspaceTabsRef.current
      if (target.kind === 'editor' && target.editor && !committed.tabs.some(tab => tab.id === id)) {
        const entry = editorOwner.getLiveEntryForLifecycle(
          target.editor.workspaceIncarnation,
          target.editor.entryIncarnation
        )
        if (entry) editorOwner.retireReadEntry(target.editor.workspaceIncarnation, entry)
      }
    },
    [
      activateAndLaunch,
      revealWorkspaceTab,
      vm.beginUserNavigationIntent,
      vm.getWorkspaceTabs,
      vm.getWorkspaceTabsSnapshot,
      canCloseWorkspaceTab,
      canCommitWorkspaceTabClose,
      editorOwner,
      holdEditorCloseDecision,
    ]
  )

  // Session-only strip reorder (drag & drop / keyboard). It never changes the
  // active tab, so no reveal is needed — the route seam stays put.
  const handleReorderWorkspaceTab = React.useCallback(
    (fromId: string, toIndex: number) => {
      setWorkspaceTabs(state => reorderWorkspaceTab(state, fromId, toIndex))
    },
    [setWorkspaceTabs]
  )

  const handleNewWorkspaceChatTab = React.useCallback(() => {
    const liveWorkspaceTabs = vm.getWorkspaceTabs()
    const sourceTab = activeWorkspaceTab(liveWorkspaceTabs)
    const agentRef = vm.selectedAgent
    vm.beginUserNavigationIntent()
    const sourceHasResource = Boolean(
      (sourceTab?.kind === 'files' && sourceTab.files?.path) ||
      (sourceTab?.kind === 'preview' && sourceTab.preview?.gfsUri)
    )
    if (sourceHasResource) {
      const destination = prepareNewChatWorkspaceTab(
        liveWorkspaceTabs,
        nextChatTabId(),
        agentRef,
        chatDrawerDivertableRef.current,
        undefined,
        ownerId =>
          hasComposerDraftForWorkspaceOwner(ownerId) || hasComposerAttachmentOwnerContent(ownerId)
      )
      if (prefillNewConversationWithGfsResource(sourceTab, agentRef, destination.draftOwnerId)) {
        workspaceTabsRef.current = destination.state
        setWorkspaceTabs(destination.state)
      }
    }
    vm.clearAppsPicker()
    if (chatDrawerDivertableRef.current) {
      // Drawer is a valid surface (app live, panel wide enough): open the blank
      // chat in the drawer without tearing the live embed down.
      setChatDrawerOpen(true)
      if (agentRef) {
        vm.handleSelectChatAgent(agentRef, {
          selectLatest: false,
          keepNavItem: true,
          navigationIntentAlreadyStarted: true,
        })
      }
      // With no agent yet there is nothing to seed, so this INTENTIONALLY writes
      // nothing to the store — opening/focusing the drawer is the whole action
      // (equivalent to the old blank-seed). Do not "fix" this to always append.
    } else {
      // No divertable drawer: full-screen chat route so the new chat is reachable.
      leaveSandboxForChat()
      if (agentRef) {
        vm.handleSelectChatAgent(agentRef, {
          selectLatest: false,
          navigationIntentAlreadyStarted: true,
        })
      } else {
        const id = nextChatTabId()
        setWorkspaceTabs(state => newChatTab(state, id, null))
      }
    }
    setComposerFocusRequestId(value => value + 1)
  }, [
    leaveSandboxForChat,
    nextChatTabId,
    setWorkspaceTabs,
    vm.clearAppsPicker,
    vm.getWorkspaceTabs,
    vm.beginUserNavigationIntent,
    vm.activeWorkspaceTab,
    vm.handleSelectChatAgent,
    vm.selectedAgent,
  ])

  const handleOpenGfsRoute = React.useCallback(() => {
    const requestId = ++gfsRouteDialogRequestSequenceRef.current
    setGfsRouteDialogRequestId(requestId)
    vm.openFilesSection(null)
  }, [vm.openFilesSection])

  const isCurrentEditorEntry = React.useCallback(
    (entry: EditorEntry<DocumentEditorEntry>) => {
      const live = editorLiveStateRef.current.vm
      const workspace = editorOwner.getWorkspace()
      const identity = workspace?.workspace.identity
      const scope = gfsSessionScope({
        isAuthenticated: live.isAuthenticated,
        me: live.me,
        runtimeConfigState: live.runtimeConfigState,
      })
      const service = identity?.editorService
      const currentConfig = live.runtimeConfigState?.currentConfig
      const currentService =
        currentConfig && live.runtimeConfigState
          ? editorServiceBinding(
              live.runtimeConfigState.envKey,
              currentConfig.externalRestApiBaseUrl,
              currentConfig.rpcProxyBaseUrl ?? ''
            )
          : null
      return Boolean(
        identity &&
        workspace &&
        scope &&
        live.isAuthenticated === true &&
        Number.isSafeInteger(live.sessionGeneration) &&
        live.sessionGeneration! >= workspace.workspace.generationFloor &&
        live.me?.id === identity.accountId &&
        currentService?.environmentKey === service?.environmentKey &&
        currentService?.restRouteBase === service?.restRouteBase &&
        currentService?.configuredRpcOrigin === service?.configuredRpcOrigin &&
        entry.workspaceId === identity.workspaceIncarnation &&
        editorOwner.getLiveEntryForLifecycle(entry.workspaceId, entry.id) === entry
      )
    },
    [editorOwner]
  )

  const handleEditGfsResource = React.useCallback(
    async (resource: { gfsUri: string; name: string }) => {
      const intent = vm.beginUserNavigationIntent()
      const admittedWorkspace = editorOwner.getWorkspace()?.workspace
      const workspaceIncarnation = admittedWorkspace?.identity.workspaceIncarnation ?? null
      const currentAuthority = (entry?: EditorEntry<DocumentEditorEntry>) => {
        if (entry) return isCurrentEditorEntry(entry)
        const live = editorLiveStateRef.current.vm
        const workspace = editorOwner.getWorkspace()
        const identity = workspace?.workspace.identity
        const scope = gfsSessionScope({
          isAuthenticated: live.isAuthenticated,
          me: live.me,
          runtimeConfigState: live.runtimeConfigState,
        })
        const service = identity?.editorService
        const currentConfig = live.runtimeConfigState?.currentConfig
        const currentService =
          currentConfig && live.runtimeConfigState
            ? editorServiceBinding(
                live.runtimeConfigState.envKey,
                currentConfig.externalRestApiBaseUrl,
                currentConfig.rpcProxyBaseUrl ?? ''
              )
            : null
        if (
          !identity ||
          !workspace ||
          !scope ||
          !workspaceIncarnation ||
          identity.workspaceIncarnation !== workspaceIncarnation ||
          live.isAuthenticated !== true ||
          !Number.isSafeInteger(live.sessionGeneration) ||
          live.sessionGeneration! < workspace.workspace.generationFloor ||
          live.me?.id !== identity.accountId ||
          currentService?.environmentKey !== service?.environmentKey ||
          currentService?.restRouteBase !== service?.restRouteBase ||
          currentService?.configuredRpcOrigin !== service?.configuredRpcOrigin
        )
          return false
        return identity.workspaceIncarnation === workspaceIncarnation
      }
      if (!workspaceIncarnation || !currentAuthority()) {
        vm.pushToast('The file is not available in the current signed-in workspace.', 'error')
        return
      }
      let admittedEntry: EditorEntry<DocumentEditorEntry> | null = null
      const result = await editorCandidateController.edit({
        uri: resource.gfsUri,
        isIntentCurrent: () => editorLiveStateRef.current.vm.isNavigationIntentCurrent(intent),
        canRead: () => currentAuthority(admittedEntry ?? undefined),
        canExpose: () => currentAuthority(admittedEntry ?? undefined),
        sourceReplacementCloseFence: () =>
          editorOwner.hasCloseDecisionHold() ? null : editorCloseDecisionRevision.current,
        captureDisplayFence: () => {
          const receipt = editorOwner.capture()
          const entry = admittedEntry
          const live = editorLiveStateRef.current.vm
          const scope = gfsSessionScope({
            isAuthenticated: live.isAuthenticated,
            me: live.me,
            runtimeConfigState: live.runtimeConfigState,
          })
          const generation = live.sessionGeneration
          const key =
            entry && scope && generation !== null
              ? desktopQueryKeys.gfsAffordances(
                  scope,
                  entry.key.resourceId,
                  entry.key.drive,
                  generation
                )
              : null
          const queryState = key ? queryClient.getQueryState(key) : undefined
          const data = queryState?.data
          const updateCount = queryState?.dataUpdateCount
          const current = () => {
            const now = editorOwner.capture()
            const sameOwner =
              now.slot === receipt.slot &&
              now.resetFence === receipt.resetFence &&
              now.bindingFence === receipt.bindingFence &&
              now.readFence === receipt.readFence &&
              now.publicationSequence === receipt.publicationSequence
            const nowState = key ? queryClient.getQueryState(key) : undefined
            const currentLive = editorLiveStateRef.current.vm
            const nowScope = gfsSessionScope({
              isAuthenticated: currentLive.isAuthenticated,
              me: currentLive.me,
              runtimeConfigState: currentLive.runtimeConfigState,
            })
            return Boolean(
              scope &&
              generation !== null &&
              currentAuthority(entry ?? undefined) &&
              currentLive.sessionGeneration === generation &&
              nowScope === scope &&
              sameOwner &&
              nowState?.data === data &&
              nowState?.dataUpdateCount === updateCount
            )
          }
          return { current, release: current }
        },
      })
      if (result.kind !== 'admitted') {
        if (result.kind === 'failure')
          vm.pushToast('The file could not be opened in the editor.', 'error')
        return
      }
      admittedEntry = result.entry
      vm.clearAppsPicker()
      const attached = attachEditorTab(vm, editorOwner, result, intent)
      if (attached.kind !== 'attached') vm.pushToast('The editor tab could not be opened.', 'error')
    },
    [editorCandidateController, editorOwner, isCurrentEditorEntry, queryClient, vm]
  )

  const handleGfsRouteDialogRequestHandled = React.useCallback((requestId: number) => {
    setGfsRouteDialogRequestId(current => (current === requestId ? 0 : current))
  }, [])

  const openChatDrawer = React.useCallback(() => {
    setChatDrawerOpen(true)
    // Seed the drawer from the conversation the app was opened from ONLY when
    // there is no real chat to return to yet. Once a real conversation is active
    // in the drawer — the user launched from a chat, or switched to one via the
    // switcher — reopening must preserve that last-viewed chat, not jump back to
    // the origin. The drawer's current chat is the controller's
    // (selectedAgent, activeChatId), not the store's active tab (which is the app
    // tab). The reconcile effect adds the chat tab to the switcher.
    const origin = sandboxUiConversationOriginRef.current
    const hasActiveChat = Boolean(vm.selectedAgent && vm.activeChatId)
    // §1: with no active chat and no launch origin (the drawer opened over a
    // files/settings tab), restore the LAST active chat tab instead of seeding a
    // blank — pointing the controller at its persisted (agentRef, chatId). Only a
    // persisted chat is restored; a blank last-tab falls through to the blank
    // seed below (which the reconcile then reuses, never duplicates).
    const lastChatTab =
      !hasActiveChat && !origin && vm.lastActiveChatTabId
        ? workspaceTabsRef.current.tabs.find(
            tab => tab.id === vm.lastActiveChatTabId && tab.kind === 'chat'
          )
        : undefined
    if (origin && !hasActiveChat) {
      vm.handleSelectChatAgent(origin.agentName, {
        chatId: origin.chatId,
        title: origin.title,
        selectLatest: false,
        keepNavItem: true,
      })
    } else if (lastChatTab?.chat?.agentRef && lastChatTab.chat.chatId) {
      vm.handleSelectChatAgent(lastChatTab.chat.agentRef, {
        chatId: lastChatTab.chat.chatId,
        title: lastChatTab.title,
        selectLatest: false,
        keepNavItem: true,
      })
    } else if (lastChatTab?.chat?.agentRef && !lastChatTab.chat.chatId) {
      vm.handleSelectChatAgent(lastChatTab.chat.agentRef, {
        selectLatest: false,
        keepNavItem: true,
        workspaceTabId: lastChatTab.id,
      })
    } else if (vm.selectedAgent) {
      // Re-reveal the current drawer chat in place.
      vm.handleSelectChatAgent(vm.selectedAgent, {
        ...(vm.activeChatId ? { chatId: vm.activeChatId } : {}),
        selectLatest: false,
        keepNavItem: true,
      })
    }
    setComposerFocusRequestId(value => value + 1)
  }, [vm.activeChatId, vm.handleSelectChatAgent, vm.lastActiveChatTabId, vm.selectedAgent])

  const closeChatDrawer = React.useCallback(() => {
    vm.invalidateComposerViewIntent?.()
    setChatDrawerOpen(false)
  }, [vm.invalidateComposerViewIntent])

  const toggleChatDrawer = React.useCallback(() => {
    if (chatDrawerVisibleRef.current) {
      closeChatDrawer()
    } else {
      openChatDrawer()
    }
  }, [closeChatDrawer, openChatDrawer])

  const expandChatDrawerToFullScreen = React.useCallback(() => {
    // Ejects the drawer's active conversation into the full-screen chat route:
    // tear the live embed down and navigate to chat. The drawer's chat is the
    // controller's (selectedAgent, activeChatId). Reset the open intent so a
    // stale `chatDrawerOpen` doesn't linger now that the drawer is gone (a later
    // app launch from a chat re-sets it explicitly).
    leaveSandboxForChat()
    if (vm.selectedAgent) {
      vm.handleSelectChatAgent(vm.selectedAgent, {
        ...(vm.activeChatId ? { chatId: vm.activeChatId } : {}),
        selectLatest: false,
      })
    } else {
      vm.handleNavSelect(DESKTOP_ROUTES.chat)
    }
    setChatDrawerOpen(false)
    setComposerFocusRequestId(value => value + 1)
  }, [
    leaveSandboxForChat,
    vm.activeChatId,
    vm.handleNavSelect,
    vm.handleSelectChatAgent,
    vm.selectedAgent,
  ])

  // minispec 04 approach C: while the app embed is live, an "open conversation"
  // gesture (notification / approval) must surface the chat IN the drawer — open
  // the drawer and pass `keepNavItem` so the vm swaps the shared <ChatPage>
  // without ejecting to the full-screen chat route. App owns both the embed-live
  // signal and the drawer-open state, so the wrap lives here. Only open the drawer
  // for notifications that ACTUALLY surface in it: `handleOpenNotification` routes
  // `workflow_completed`/`sdk_notification` elsewhere, and a cross-team
  // agent-conversation ejects to full-screen (a team switch tears the embed down).
  // Opening the drawer for those would flash it and leave `chatDrawerOpen` stuck.
  const handleOpenNotificationInDrawer = React.useCallback(
    (...args: Parameters<typeof vm.handleOpenNotification>) => {
      const [notification, options] = args
      const surfacesInDrawer =
        chatDrawerDivertableRef.current &&
        notification.kind !== 'workflow_completed' &&
        notification.kind !== 'sdk_notification' &&
        // Mirror the controller's `if (!targetAgent) return`: an agent-less
        // conversation notification has nothing to load, so it never surfaces —
        // opening the drawer for it would leave it up with a blank composer.
        String(notification.agentName || '').trim() !== '' &&
        (!notification.teamId || notification.teamId === vm.getCurrentTeamId())
      if (surfacesInDrawer) {
        setChatDrawerOpen(true)
        return vm.handleOpenNotification(notification, { keepNavItem: true })
      }
      return vm.handleOpenNotification(notification, options)
    },
    [vm.getCurrentTeamId, vm.handleOpenNotification]
  )

  const closeChatLocalSearch = React.useCallback((restoreFocus = true) => {
    setChatLocalSearchOpen(false)
    setChatLocalSearchState({ query: '', currentMatch: null })
    if (!restoreFocus) return
    const previous = chatLocalSearchPreviousFocusRef.current
    requestAnimationFrame(() => {
      if (previous?.isConnected) previous.focus()
    })
  }, [])

  const handleChatLocalSearchStateChange = React.useCallback(
    (query: string, currentMatch: ChatLocalMatch | null) => {
      setChatLocalSearchState(previous =>
        previous.query === query &&
        previous.currentMatch?.messageId === currentMatch?.messageId &&
        previous.currentMatch?.occurrence === currentMatch?.occurrence
          ? previous
          : { query, currentMatch }
      )
    },
    []
  )

  const handleSelectChatAgentWithTabs = React.useCallback(
    (
      agentName: string,
      options: {
        selectLatest?: boolean
        chatId?: string
        isRemote?: boolean
        title?: string
        wake?: boolean
        workspaceTabId?: string
      } = {}
    ) => {
      // The controller's handleSelectChatAgent owns the tab store now (it
      // activates the matching chat tab so `navItem` derives to `chat` in the
      // same commit). This wrapper only adds drawer-awareness: while the drawer
      // is visible, selection swaps the drawer's chat in place (`keepNavItem`)
      // instead of navigating to full-screen and tearing the live app down.
      vm.clearAppsPicker()
      const drawerBlank = chatDrawerVisibleRef.current
        ? vm
            .getWorkspaceTabs()
            .tabs.find(
              tab =>
                tab.id === vm.lastActiveChatTabId &&
                tab.kind === 'chat' &&
                tab.chat?.chatId === null
            )
        : undefined
      vm.handleSelectChatAgent(
        agentName,
        chatDrawerVisibleRef.current
          ? {
              ...options,
              ...(options.workspaceTabId || !drawerBlank ? {} : { workspaceTabId: drawerBlank.id }),
              keepNavItem: true,
            }
          : options
      )
    },
    [vm.clearAppsPicker, vm.getWorkspaceTabs, vm.handleSelectChatAgent, vm.lastActiveChatTabId]
  )
  const bootSplashLoading = vm.booting || vm.initialExperienceLoading
  const isAgentChatView =
    (vm.navItem === DESKTOP_ROUTES.agents && Boolean(vm.selectedAgent)) ||
    (vm.navItem === DESKTOP_ROUTES.chat && Boolean(vm.selectedAgent))
  // Universal drawer availability (R2, mini-spec 04a §D): the chat drawer is
  // available over ANY non-chat tab (app, files, settings), never on a chat tab
  // (the chat is already the tab's content). An empty workspace (no active tab)
  // maps to the chat home, so it is not available there either. It is an
  // orthogonal boolean axis over the universal store's chat sub-slice /
  // <ChatPage> — never a second tab store, never a foreground/background module.
  // All sessions is excluded like a chat tab: a row opens its chat full screen,
  // and a drawer over the list would show a chat that the list does not own.
  const drawerAvailable =
    vm.activeWorkspaceTab !== undefined &&
    vm.activeWorkspaceTab.kind !== 'chat' &&
    vm.activeWorkspaceTab.kind !== 'sessions'
  // The drawer coexists with a NATIVE app embed only on the live `apps` route.
  // This narrower predicate keeps the embed-specific machinery (anti-flash
  // bounds gate, embed-measured top, wider content floor) scoped to app tabs; on
  // DOM tabs (files/settings/apps-picker) there is no embed to ack or measure.
  const drawerHasEmbed = vm.navItem === DESKTOP_ROUTES.apps && Boolean(activeSandboxUiApp)
  // Intention (what the user asked for) is kept separate from effective
  // visibility. `chatDrawerDesired` is the user's open intent on a drawer-capable
  // tab; below the minimum panel width the drawer can't coexist with the content
  // so it is SUPPRESSED — hidden without clearing the intent — and reappears on
  // re-widen. A manual close flips `chatDrawerOpen`, so it stays closed. The
  // resize hook measures the panel while the drawer is DESIRED (not only while
  // visible) so it can observe the re-widen; `panelTooNarrow` comes from that
  // measurement, and visibility derives from it — no dependency cycle with the
  // hook's `active` input, which is the desire alone.
  const chatDrawerDesired = drawerAvailable && chatDrawerOpen
  // Per-kind content floor (§A3): app tabs reserve the embed's legible floor; DOM
  // tabs reserve a smaller floor, so a chat+DOM split survives narrower windows.
  const drawerContentFloor = drawerHasEmbed ? CHAT_DRAWER_EMBED_FLOOR : CHAT_DRAWER_DOM_FLOOR
  // Session-only drawer sizing (always docked beside the tab content). Width is
  // not persisted by design; it resets to the default each launch.
  const chatDrawerResize = useChatDrawerResize(
    contentPanelRef,
    chatDrawerDesired,
    drawerContentFloor
  )
  const chatDrawerVisible = chatDrawerDesired && !chatDrawerResize.panelTooNarrow
  // Can a gesture be diverted INTO the drawer right now? Only if it is a valid
  // surface: drawer available AND wide enough to render. Kept SEPARATE from the
  // hook's `active` input on purpose — folding `!panelTooNarrow` into
  // `drawerAvailable` or `chatDrawerDesired` would stop the ResizeObserver from
  // observing the re-widen, turning "suppressed" into "never returns".
  const chatDrawerDivertable = drawerAvailable && !chatDrawerResize.panelTooNarrow
  chatDrawerVisibleRef.current = chatDrawerVisible
  const previousChatDrawerVisibleRef = React.useRef(chatDrawerVisible)
  React.useLayoutEffect(() => {
    if (previousChatDrawerVisibleRef.current && !chatDrawerVisible) {
      vm.invalidateComposerViewIntent?.()
    }
    previousChatDrawerVisibleRef.current = chatDrawerVisible
  }, [chatDrawerVisible, vm.invalidateComposerViewIntent])
  chatDrawerDivertableRef.current = chatDrawerDivertable
  // Effective ready gate (§A2): app tabs wait for the embed's bounds ack
  // (`chatDrawerReady`, flipped by handleSandboxUiBoundsApplied); DOM tabs are
  // ready the moment they are visible — no native view paints over them and the
  // drawer + content layout in the same frame. Derived (NOT an effect) so a DOM
  // tab is ready in the SAME commit as visibility: no post-paint flip, no
  // flicker, and never the "inert forever" trap where a DOM tab waits for a
  // bounds ack that never arrives.
  const drawerReady = drawerHasEmbed ? chatDrawerReady : chatDrawerVisible
  // The rail starts below the header on both tab kinds: app tabs follow the
  // embed's measured header top; DOM tabs follow the measured bottom of the
  // global tab strip (both sit below the strip). The static 64px CSS fallback
  // predates the global strip and now lands mid-strip, so a DOM tab that fell
  // back to it would hide the strip's right tabs behind the drawer.
  const drawerRailTop = drawerHasEmbed ? chatDrawerEmbedTop : chatDrawerContentTop
  // The notification tray's drawer form occupies the same fixed right-rail rect
  // as the chat drawer, so it only takes drawer form when the chat drawer is NOT
  // visible; while the chat drawer is up it reverts to its popover/overlay form
  // (the existing shell-overlay freeze covers that case) to avoid two stacked
  // drawers fighting for the same rect. AppHeader's tray open-state is its own
  // internal `notificationsOpen`, so flipping the mode never closes an open tray.
  const notificationTrayUsesDrawer = Boolean(activeSandboxUiApp) && !chatDrawerVisible
  const appNotificationDrawerOpen = notificationTrayUsesDrawer && headerNotificationTrayOpen
  const activeConversationOrigin = React.useMemo<SandboxUiConversationOrigin | null>(() => {
    if (vm.navItem !== DESKTOP_ROUTES.chat || !vm.selectedAgent || !vm.activeChatId) {
      return null
    }
    return {
      agentName: vm.selectedAgent,
      chatId: vm.activeChatId,
      title: openConversationTitle(
        vm.chatList,
        vm.latestChatSessions,
        vm.selectedAgent,
        vm.activeChatId
      ),
      teamId: vm.currentTeamId || undefined,
    }
  }, [
    vm.activeChatId,
    vm.chatList,
    vm.currentTeamId,
    vm.latestChatSessions,
    vm.navItem,
    vm.selectedAgent,
  ])
  activeConversationOriginRef.current = activeConversationOrigin

  /**
   * Plugin permission prompts. Main hides the plugin's
   * `WebContentsView` before pushing the request. SandboxUiPage restores it only
   * after this and every other blocking owner has cleared, so the plugin can
   * neither fake the prompt nor paint over it. The
   * prompt is centered over — and its backdrop scoped to — the plugin's embed
   * rect, not the whole window; the rest of the trusted app chrome stays visible.
   */
  const [pluginConsentPrompt, setPluginConsentPrompt] = React.useState<PluginConsentRequest | null>(
    null
  )
  React.useEffect(() => {
    const offRequested = window.clerum.pluginSdk?.onConsentRequested?.(request => {
      setPluginConsentPrompt(request)
    })
    const offCancelled = window.clerum.pluginSdk?.onConsentCancelled?.(({ promptId }) => {
      // Main withdrew the prompt (timeout, or the plugin was closed under it).
      setPluginConsentPrompt(current => (current?.promptId === promptId ? null : current))
    })
    return () => {
      offRequested?.()
      offCancelled?.()
    }
  }, [])

  /**
   * A plugin asked to show a shared file — either through `clerum.gfs.open()` or
   * by the user activating a `gfs://` link it rendered. Main has already
   * resolved it with the user's session, so this only decides where it goes:
   * an image gets an overlay OVER the plugin (kept in the plugin's context on
   * purpose); other previewable kinds and folders route to workspace tabs.
   */
  const [pluginGfsPreview, setPluginGfsPreview] = React.useState<{
    gfsUri: string
    name: string
    bytes: number
    mimeType: string
    version?: number
    reloadVersion: number
    unavailable?: boolean
  } | null>(null)
  const pluginGfsPreviewRef = React.useRef(pluginGfsPreview)
  pluginGfsPreviewRef.current = pluginGfsPreview
  const previewRefreshGenerationRef = React.useRef(new Map<string, number>())
  const previewRetryTimersRef = React.useRef(new Map<string, number>())
  const previewRetryAttemptRef = React.useRef(new Map<string, number>())
  const previewOwnersRef = React.useRef(new Set<string>())

  React.useEffect(() => {
    const currentOwners = new Set(
      workspaceTabs.tabs
        .filter(tab => tab.kind === 'preview' && tab.preview)
        .map(tab => tab.preview!.gfsUri)
    )
    if (pluginGfsPreview) currentOwners.add(pluginGfsPreview.gfsUri)
    retireClosedGfsPreviewOwners(
      previewOwnersRef.current,
      currentOwners,
      previewRetryTimersRef.current,
      previewRetryAttemptRef.current,
      previewRefreshGenerationRef.current,
      timer => window.clearTimeout(timer)
    )
  }, [pluginGfsPreview?.gfsUri, workspaceTabs.tabs])

  React.useEffect(() => {
    const off = window.clerum.pluginSdk?.onOpenGfsResource?.(resource => {
      const target = gfsResourceOpenTarget(resource)
      if (target.kind === 'preview' && target.preview.kind === 'image') {
        const preview = target.preview
        // An image opens as an overlay OVER the plugin, keeping the user in the
        // plugin's context (the intended modal). The embed's WebContentsView
        // paints above renderer DOM, so it has to be hidden for the overlay to
        // be visible at all.
        void window.clerum.sandboxUi.setVisible(false).catch(() => undefined)
        setPluginGfsPreview({
          gfsUri: preview.gfsUri,
          name: preview.name,
          bytes: preview.bytes,
          mimeType: preview.mimeType,
          ...(preview.version !== undefined ? { version: preview.version } : {}),
          reloadVersion: 0,
        })
        return
      }
      if (target.kind === 'preview') {
        // Other previewable kinds (markdown, video, …) open directly as a
        // workspace preview tab. Routing them through openFilesSection would seed
        // a files tab that immediately re-previews and unmounts, leaving a tab
        // that jumps back to the preview whenever it is selected (R1-H3).
        vm.openPreviewSection(target.preview)
        return
      }
      // Folders and non-previewable files belong in the full browser, where the
      // user gets breadcrumbs, download, and sharing. Open (or focus) a files tab
      // AT this gfsUri — dedupe by path focuses the tab already showing it, or
      // spawns a new instance (mini-spec 06 §3).
      vm.openFilesSection(target.gfsUri)
    })
    return () => off?.()
  }, [vm.openFilesSection, vm.openPreviewSection])

  // Files tab render seam (mini-spec 06 §3). Only the ACTIVE files tab mounts a
  // FilesPage; it is keyed by that tab's id so switching files tabs remounts and
  // re-seeds from the incoming tab's persisted path. `filesSeedPath` is captured
  // at activation (keyed by tab id via a ref) so the live location updates the
  // page reports back don't re-arm FilesPage's open-once seed effect.
  const activeFilesTab = vm.activeWorkspaceTab?.kind === 'files' ? vm.activeWorkspaceTab : undefined
  const activeSessionsTab =
    vm.activeWorkspaceTab?.kind === 'sessions' ? vm.activeWorkspaceTab : undefined
  const activeFilesTabId = activeFilesTab?.id ?? null
  const activeGfsDeepLinkForFiles =
    activeGfsDeepLink?.ownerTabId === activeFilesTabId &&
    vm.isGfsResourceNavigationCurrent(activeGfsDeepLink, gfsDeepLinkGenerationRef.current)
      ? activeGfsDeepLink
      : null
  const activeFilesTabIdRef = React.useRef<string | null>(null)
  activeFilesTabIdRef.current = activeFilesTabId
  const filesSeedRef = React.useRef<{ id: string | null; path: string | null }>({
    id: null,
    path: null,
  })
  if (filesSeedRef.current.id !== activeFilesTabId) {
    filesSeedRef.current = {
      id: activeFilesTabId,
      path: activeFilesTab?.files?.path ?? null,
    }
  }
  const filesSeedPath = filesSeedRef.current.path
  // Keep browser updates tied to the files tab and navigation intent that own
  // them; a delayed resolver from a canceled link cannot retarget another tab.
  const handleFilesLocationChange = React.useCallback(
    (ownerTabId: string, intentSequence: number, gfsUri: string | null, name: string | null) => {
      if (!vm.isNavigationIntentCurrent(intentSequence)) return
      if (workspaceTabsRef.current.activeTabId !== ownerTabId) return
      setWorkspaceTabs(state => {
        if (!vm.isNavigationIntentCurrent(intentSequence) || state.activeTabId !== ownerTabId) {
          return state
        }
        return setFilesTabPath(state, ownerTabId, gfsUri, name ?? undefined)
      })
    },
    [setWorkspaceTabs, vm.isNavigationIntentCurrent]
  )
  const handleActiveFilesLocationChange = React.useCallback(
    (gfsUri: string | null, name: string | null) => {
      const ownerTabId = activeFilesTabIdRef.current
      if (!ownerTabId) return
      handleFilesLocationChange(
        ownerTabId,
        activeGfsDeepLinkForFiles?.intentSequence ?? vm.navigationIntentSequence,
        gfsUri,
        name
      )
    },
    [
      activeGfsDeepLinkForFiles?.intentSequence,
      handleFilesLocationChange,
      vm.navigationIntentSequence,
    ]
  )
  const isActiveGfsDeepLinkCurrent = React.useCallback(() => {
    const request = activeGfsDeepLinkRef.current
    return Boolean(
      activeFilesTabId &&
      request?.ownerTabId === activeFilesTabId &&
      vm.isGfsResourceNavigationCurrent(request, gfsDeepLinkGenerationRef.current)
    )
  }, [activeFilesTabId, vm.isGfsResourceNavigationCurrent])
  const openActiveGfsDeepLinkPreview = React.useCallback(
    (
      id: number,
      preview: GfsPreviewResource,
      returnLocation: { gfsUri: string | null; name: string | null }
    ) => {
      const request = activeGfsDeepLinkRef.current
      if (!request || request.id !== id) return false
      return vm.completeGfsResourceNavigationPreview(
        request,
        preview,
        gfsDeepLinkGenerationRef.current,
        returnLocation
      )
    },
    [vm.completeGfsResourceNavigationPreview]
  )

  const previewSessionScope = gfsSessionScope({
    isAuthenticated: vm.isAuthenticated,
    me: vm.me,
    runtimeConfigState: vm.runtimeConfigState,
  })
  const previewSessionGeneration = isGfsSessionGeneration(vm.sessionGeneration)
    ? vm.sessionGeneration
    : null
  const livePreviewAuthorityRef = React.useRef({
    scope: previewSessionScope,
    generation: previewSessionGeneration,
  })
  livePreviewAuthorityRef.current = {
    scope: previewSessionScope,
    generation: previewSessionGeneration,
  }
  const refreshOpenPreview = React.useCallback(
    async (gfsUri: string, fromRetry = false) => {
      const ownsAuthority = () =>
        isGfsSessionAuthorityCurrent(
          previewSessionScope,
          previewSessionGeneration,
          livePreviewAuthorityRef.current.scope,
          livePreviewAuthorityRef.current.generation
        )
      if (!ownsAuthority()) return
      const queryFilter = {
        queryKey: desktopQueryKeys.gfsRoot,
        predicate: (query: { queryKey: readonly unknown[] }) =>
          query.queryKey[2] === previewSessionScope &&
          hasGfsSessionGeneration(query.queryKey, previewSessionGeneration),
      }
      if (!fromRetry) {
        const existingTimer = previewRetryTimersRef.current.get(gfsUri)
        if (existingTimer !== undefined) window.clearTimeout(existingTimer)
        previewRetryTimersRef.current.delete(gfsUri)
        previewRetryAttemptRef.current.delete(gfsUri)
      }
      const generation = (previewRefreshGenerationRef.current.get(gfsUri) ?? 0) + 1
      previewRefreshGenerationRef.current.set(gfsUri, generation)
      const isCurrentGeneration = () =>
        previewRefreshGenerationRef.current.get(gfsUri) === generation && ownsAuthority()
      try {
        const editorWorkspace = editorOwner.getWorkspace()?.workspace
        let resource: Awaited<ReturnType<typeof window.clerum.gfs.resolve>>
        if (editorWorkspace) {
          const resolved = await window.clerum.gfs.resolveWithEditorEvidence(
            gfsUri,
            editorWorkspace.identity
          )
          if (!isCurrentGeneration()) return
          if (resolved.editorEvidence === 'session_expired')
            editorOwner.purgeReadEntries(editorWorkspace.identity.workspaceIncarnation)
          if (resolved.legacy.kind === 'error') throw new Error(resolved.legacy.message)
          resource = {
            ...resolved.legacy.resource,
            pathCache: resolved.legacy.resource.pathCache ?? null,
          }
        } else {
          resource = await window.clerum.gfs.resolve(gfsUri)
        }
        if (!isCurrentGeneration()) return
        const preview =
          resource.kind === 'file'
            ? resolveGfsPreview({
                gfsUri: resource.gfsUri,
                name: resource.name,
                bytes: resource.bytes ?? 0,
                version: resource.version,
              })
            : null
        if (!preview) {
          setWorkspaceTabs(state =>
            refreshPreviewTab(state, gfsUri, {
              status: 'unavailable',
              shellTitle: 'Preview unavailable',
              isCurrentGeneration,
            })
          )
          setPluginGfsPreview(current =>
            isCurrentGeneration() ? markPluginGfsPreviewUnavailable(current, gfsUri) : current
          )
          return
        }
        const refreshed = {
          status: 'available' as const,
          title: preview.name,
          fileKind: preview.kind,
          byteLength: preview.bytes,
          resourceVersion: resource.version,
          isCurrentGeneration,
          ...('mimeType' in preview ? { mimeType: preview.mimeType } : {}),
        }
        setWorkspaceTabs(state => refreshPreviewTab(state, gfsUri, refreshed))
        setPluginGfsPreview(current => {
          if (!isCurrentGeneration()) return current
          if (current?.gfsUri !== gfsUri) return current
          if (
            preview.version !== undefined &&
            current.version !== undefined &&
            preview.version < current.version
          )
            return current
          if (preview.kind !== 'image') {
            return markPluginGfsPreviewUnavailable(current, gfsUri)
          }
          if (
            !current.unavailable &&
            current.name === preview.name &&
            current.bytes === preview.bytes &&
            current.mimeType === preview.mimeType &&
            current.version === preview.version
          )
            return current
          return {
            gfsUri,
            name: preview.name,
            bytes: preview.bytes,
            mimeType: preview.mimeType,
            ...(preview.version !== undefined ? { version: preview.version } : {}),
            reloadVersion: current.reloadVersion + 1,
          }
        })
        const retryTimer = previewRetryTimersRef.current.get(gfsUri)
        if (retryTimer !== undefined) window.clearTimeout(retryTimer)
        previewRetryTimersRef.current.delete(gfsUri)
        previewRetryAttemptRef.current.delete(gfsUri)
      } catch (error) {
        if (!isCurrentGeneration()) return
        const status = authoritativeGfsStatus(error)
        const message = error instanceof Error ? error.message : String(error ?? '')
        if (status === 401 || isGfsSessionAuthorityFailure(message, 'operation')) {
          // A 401 is session-wide, unlike a resource-scoped 403/404. Purge
          // and typed session-authority failures are session-wide. Purge every
          // open GFS preview immediately; never keep displaying bytes fetched
          // under a rejected session.
          for (const [uri, timer] of previewRetryTimersRef.current) {
            window.clearTimeout(timer)
            previewRefreshGenerationRef.current.set(
              uri,
              (previewRefreshGenerationRef.current.get(uri) ?? 0) + 1
            )
          }
          previewRetryTimersRef.current.clear()
          previewRetryAttemptRef.current.clear()
          setWorkspaceTabs(expireGfsPreviewTabs)
          setPluginGfsPreview(current =>
            markPluginGfsPreviewUnavailable(current, current?.gfsUri ?? '')
          )
          void queryClient.removeQueries(queryFilter)
          return
        }
        if (status === 403 || status === 404) {
          setWorkspaceTabs(state =>
            refreshPreviewTab(state, gfsUri, {
              status: 'unavailable',
              shellTitle: 'File unavailable',
              isCurrentGeneration,
            })
          )
          setPluginGfsPreview(current =>
            isCurrentGeneration() ? markPluginGfsPreviewUnavailable(current, gfsUri) : current
          )
          void queryClient.invalidateQueries({
            ...queryFilter,
            refetchType: 'active',
          })
        }
        if (status === undefined || status === 429 || status >= 500) {
          const attempt = (previewRetryAttemptRef.current.get(gfsUri) ?? 0) + 1
          previewRetryAttemptRef.current.set(gfsUri, attempt)
          const delayMs = Math.min(5000 * 2 ** Math.min(attempt - 1, 4), 60_000)
          const retryTimer = window.setTimeout(() => {
            previewRetryTimersRef.current.delete(gfsUri)
            if (isCurrentGeneration()) void refreshOpenPreview(gfsUri, true)
          }, delayMs)
          previewRetryTimersRef.current.set(gfsUri, retryTimer)
        }
      }
    },
    [queryClient, setWorkspaceTabs, previewSessionScope, previewSessionGeneration]
  )

  // Main empties every window's watch list and the preview retries belong to
  // the previous authority on any of these transitions.
  const gfsWatchSessionKey = JSON.stringify([
    vm.isAuthenticated,
    vm.authenticatedPrincipalIdentity,
    vm.currentTeamId,
    vm.runtimeConfigState?.envKey ?? null,
    previewSessionScope,
    previewSessionGeneration,
  ])
  const editorWatchSessionKeyRef = React.useRef(gfsWatchSessionKey)
  editorWatchSessionKeyRef.current = gfsWatchSessionKey
  React.useLayoutEffect(() => {
    for (const notify of editorWatchSignalListeners.current) notify()
  }, [gfsWatchSessionKey])
  React.useEffect(
    () => () => {
      for (const timer of previewRetryTimersRef.current.values()) {
        window.clearTimeout(timer)
      }
      for (const uri of previewRefreshGenerationRef.current.keys()) {
        previewRefreshGenerationRef.current.set(
          uri,
          (previewRefreshGenerationRef.current.get(uri) ?? 0) + 1
        )
      }
      previewRetryTimersRef.current.clear()
      previewRetryAttemptRef.current.clear()
    },
    [gfsWatchSessionKey]
  )

  const [sidebarWatchedFolderUris, setSidebarWatchedFolderUris] = React.useState<string[]>([])
  const [filesResolvedLocation, setFilesResolvedLocation] =
    React.useState<FilesResolvedLocation>(null)
  const shownLocation = shownTabLocation(vm.activeWorkspaceTab, vm.navItem, filesResolvedLocation)
  const activeWatchedPreviewUri =
    shownLocation?.kind === 'preview' ? shownLocation.preview.gfsUri : null
  // The Files location is watched under the kind it resolved to: a file
  // subscribed as a folder is refused by the server and wastes a slot.
  const activeFilesLocation = shownLocation?.kind === 'files' ? shownLocation.location : null
  const activeFilesLocationKind = activeFilesLocation?.kind === 'file' ? 'file' : 'dir'
  const activeFilesLocationUri = activeFilesLocation?.gfsUri ?? null
  const watchEditorTab =
    vm.navItem === DESKTOP_ROUTES.editor && vm.activeWorkspaceTab?.kind === 'editor'
      ? vm.activeWorkspaceTab
      : null
  const watchEditorEntry = watchEditorTab?.editor
    ? editorOwner.getLiveEntryForLifecycle(
        watchEditorTab.editor.workspaceIncarnation,
        watchEditorTab.editor.entryIncarnation
      )
    : null
  const attachedEditorEntries = React.useMemo(
    () =>
      vm.workspaceTabs.tabs.flatMap(tab => {
        if (tab.kind !== 'editor' || !tab.editor) return []
        const entry = editorOwner.getLiveEntryForLifecycle(
          tab.editor.workspaceIncarnation,
          tab.editor.entryIncarnation
        )
        return entry ? [entry] : []
      }),
    [editorOwner, vm.workspaceTabs.tabs]
  )
  const editorEntriesByWatchKey = React.useMemo(() => {
    const entries = new Map<string, typeof attachedEditorEntries>()
    for (const entry of attachedEditorEntries) {
      const uri = `gfs://${entry.key.drive}/${entry.key.resourceId.replace(/-/g, '').toLowerCase()}`
      const key = gfsWatchKey('file', uri)
      if (!key) continue
      const matches = entries.get(key) ?? []
      matches.push(entry)
      entries.set(key, matches)
    }
    return entries
  }, [attachedEditorEntries])
  const watchEditorUri = watchEditorEntry
    ? `gfs://${watchEditorEntry.key.drive}/${watchEditorEntry.key.resourceId.replace(/-/g, '').toLowerCase()}`
    : null
  const editorWatchState = React.useRef(
    new WeakMap<
      EditorEntry<DocumentEditorEntry>,
      { sequence: number; rejectedSession: string | null }
    >()
  )
  const deliverEditorWatch = React.useCallback(
    (key: string, rejected: boolean) => {
      if (editorWatchSessionKeyRef.current !== gfsWatchSessionKey) return
      for (const entry of editorEntriesByWatchKey.get(key) ?? []) {
        const previous = editorWatchState.current.get(entry)
        const sequence = previous?.sequence ?? 0
        if (sequence >= Number.MAX_SAFE_INTEGER) continue
        const next = sequence + 1
        const wasRejected = previous?.rejectedSession === gfsWatchSessionKey
        editorWatchState.current.set(entry, {
          sequence: next,
          rejectedSession: rejected ? gfsWatchSessionKey : null,
        })
        const signal = editorSignalsRevisionRef.current
        editorOwner.deliverWatch(entry.workspaceId, entry.id, entry.key, next)
        if (wasRejected !== rejected && editorSignalsRevisionRef.current === signal) {
          for (const notify of editorWatchSignalListeners.current) notify()
        }
      }
    },
    [editorEntriesByWatchKey, editorOwner, gfsWatchSessionKey]
  )
  const gfsWatchKeys = React.useMemo(
    () =>
      buildGfsWatchKeys([
        { kind: 'file', uri: watchEditorUri },
        { kind: 'file', uri: activeWatchedPreviewUri },
        { kind: 'file', uri: pluginGfsPreview?.gfsUri },
        { kind: activeFilesLocationKind, uri: activeFilesLocationUri },
        ...sidebarWatchedFolderUris.map(uri => ({
          kind: 'dir' as const,
          uri,
        })),
      ]),
    [
      activeFilesLocationKind,
      activeFilesLocationUri,
      activeWatchedPreviewUri,
      watchEditorUri,
      pluginGfsPreview?.gfsUri,
      sidebarWatchedFolderUris,
    ]
  )
  const activeFilesLocationKeyRef = React.useRef<string | null>(null)
  activeFilesLocationKeyRef.current = gfsWatchKey(activeFilesLocationKind, activeFilesLocationUri)

  const refreshOpenPreviewRef = React.useRef(refreshOpenPreview)
  refreshOpenPreviewRef.current = refreshOpenPreview
  const refreshWatchedFilePreviews = React.useCallback((key: string) => {
    const uris = new Set(
      workspaceTabsRef.current.tabs.flatMap(tab =>
        tab.kind === 'preview' && tab.preview && gfsWatchKey('file', tab.preview.gfsUri) === key
          ? [tab.preview.gfsUri]
          : []
      )
    )
    const overlay = pluginGfsPreviewRef.current
    if (overlay && gfsWatchKey('file', overlay.gfsUri) === key) uris.add(overlay.gfsUri)
    return Promise.all(Array.from(uris, uri => refreshOpenPreviewRef.current(uri)))
  }, [])
  // A watched key changed, was re-covered after a reopen, or was refused:
  // re-read it through the same authoritative paths a user refresh takes.
  const { registerFilesLocationRefresh, reactToGfsWatchKey, refreshFilesLocation } =
    useGfsWatchKeyReactions({
      queryClient,
      authorityRef: livePreviewAuthorityRef,
      activeFilesLocationKeyRef,
      refreshFilePreviews: refreshWatchedFilePreviews,
    })

  const purgeGfsSession = React.useCallback(() => {
    for (const timer of previewRetryTimersRef.current.values()) window.clearTimeout(timer)
    for (const uri of previewRefreshGenerationRef.current.keys()) {
      previewRefreshGenerationRef.current.set(
        uri,
        (previewRefreshGenerationRef.current.get(uri) ?? 0) + 1
      )
    }
    previewRetryTimersRef.current.clear()
    previewRetryAttemptRef.current.clear()
    setWorkspaceTabs(expireGfsPreviewTabs)
    setPluginGfsPreview(current => markPluginGfsPreviewUnavailable(current, current?.gfsUri ?? ''))
    purgeGfsSessionCache(queryClient, livePreviewAuthorityRef.current)
  }, [queryClient, setWorkspaceTabs])

  const tabReferenceSuggestion = useTabReferenceSuggestion({
    activeTab: vm.activeWorkspaceTab,
    navItem: vm.navItem,
    filesResolvedLocation,
    authorityScope: vm.authorityScope,
    drawerVisible: chatDrawerVisible,
  })
  const invalidateTabReference = tabReferenceSuggestion.invalidate
  const acceptTabReference = React.useCallback<TabReferenceSuggestionValue['accept']>(
    candidate => {
      if (candidate.type === 'global_folder') {
        const outcome = vm.addSuggestedLocationReference(candidate)
        if (outcome === 'full') vm.pushToast(LOCATION_REFERENCE_LIMIT_REASON, 'warn')
        return outcome
      }
      const outcome = vm.addSuggestedFileReference(candidate)
      if (outcome === 'full') vm.pushToast(TAB_REFERENCE_FILE_LIMIT_TOAST, 'warn')
      return outcome
    },
    [vm.addSuggestedFileReference, vm.addSuggestedLocationReference, vm.pushToast]
  )
  const tabReferenceSuggestionValue = React.useMemo<TabReferenceSuggestionValue>(
    () => ({
      candidate: tabReferenceSuggestion.candidate,
      accept: acceptTabReference,
    }),
    [acceptTabReference, tabReferenceSuggestion.candidate]
  )

  useGfsWatchSubscription({
    keys: gfsWatchKeys,
    userId: vm.isAuthenticated ? (vm.me?.id ?? null) : null,
    sessionKey: gfsWatchSessionKey,
    onApplicableSessionExpired: () => {
      const owner = editorDocumentOwner(document)
      const workspace = owner.getWorkspace()
      if (workspace) owner.purgeReadEntries(workspace.workspace.identity.workspaceIncarnation)
    },
    onEvent: event => {
      switch (event.type) {
        case 'changed':
        case 'resync':
          for (const uri of fileUrisOfWatchEvent(event)) invalidateTabReference(uri)
          for (const key of event.keys) {
            deliverEditorWatch(key, false)
            reactToGfsWatchKey(key)
          }
          return
        case 'rejected':
          for (const key of event.keys) {
            deliverEditorWatch(key, true)
            reactToGfsWatchKey(key)
          }
          return
        case 'accessChanged':
          // Roots and open sharing dialogs re-read. Watched keys are not
          // re-resolved here: main follows every ready with a `resync` of all
          // of them, and resolving twice would double the reads.
          void refetchGfsAccess(queryClient, livePreviewAuthorityRef.current)
          return
        case 'accessChangedRoots':
          void refetchGfsRoots(queryClient, livePreviewAuthorityRef.current)
          return
        case 'sessionExpired':
          purgeGfsSession()
          return
      }
    },
  })

  // Preview tab render seam (spec 18 §3.B.1). Only the ACTIVE preview tab mounts
  // a FilePreviewPage, keyed by that tab's id so switching preview tabs remounts
  // with the incoming file's payload. Unlike an app tab, a preview tab is a plain
  // DOM page — revealing it does not relaunch a native embed.
  const activePreviewTab =
    vm.activeWorkspaceTab?.kind === 'preview' ? vm.activeWorkspaceTab : undefined
  const activePreviewTabId = activePreviewTab?.id ?? null
  const activePreviewPayload = activePreviewTab?.preview ?? null
  const activeEditorTab =
    vm.activeWorkspaceTab?.kind === 'editor' ? vm.activeWorkspaceTab : undefined
  const activeEditorWorkspace = editorOwner.getWorkspace()
  const activeEditorEntry =
    activeEditorTab?.editor && activeEditorWorkspace
      ? editorOwner.getLiveEntryForLifecycle(
          activeEditorTab.editor.workspaceIncarnation,
          activeEditorTab.editor.entryIncarnation
        )
      : null
  const activeEditorBinding = React.useMemo(
    () =>
      activeEditorEntry
        ? {
            entry: activeEditorEntry,
            name: activeEditorEntry.value.name ?? 'Editor',
            isCurrent: () => isCurrentEditorEntry(activeEditorEntry),
          }
        : null,
    [activeEditorEntry, isCurrentEditorEntry]
  )
  const activeEditorVisible = Boolean(
    activeEditorEntry &&
    activeEditorBinding?.isCurrent() &&
    activeEditorEntry.value.reader.presentation().kind === 'visible'
  )
  const editorPresentationOwner = React.useRef<{
    token: symbol
    entry: EditorEntry<DocumentEditorEntry>
    binding: NonNullable<typeof activeEditorBinding>
  } | null>(null)
  const [editorPresentationRecovery, setEditorPresentationRecovery] = React.useState(0)
  const editorPresentationHostRef = React.useRef<HTMLDivElement | null>(null)
  const [editorPresentationHost, setEditorPresentationHost] = React.useState<HTMLDivElement | null>(
    null
  )
  const setEditorPresentationHostRef = React.useCallback((host: HTMLDivElement | null) => {
    editorPresentationHostRef.current = host
    setEditorPresentationHost(host)
  }, [])
  const isEditorTabCurrent = React.useCallback(
    (entry: EditorEntry<DocumentEditorEntry>, binding: { isCurrent(): boolean }) => {
      const live = editorLiveStateRef.current.vm
      const workspace = editorOwner.getWorkspace()
      return checkCurrentEditorTab({
        readSnapshot: live.getWorkspaceTabsSnapshot,
        isTargetActive: state => {
          const active = state.tabs.find(tab => tab.id === state.activeTabId)
          return (
            active?.kind === 'editor' &&
            active.editor?.workspaceIncarnation === entry.workspaceId &&
            active.editor.entryIncarnation === entry.id
          )
        },
        navigationIntent: live.navigationIntentSequence,
        isNavigationIntentCurrent: live.isNavigationIntentCurrent,
        isRouteCurrent: () => live.navItem === DESKTOP_ROUTES.editor,
        isBindingCurrent: () => {
          const currentWorkspace = editorOwner.getWorkspace()
          return Boolean(
            binding.isCurrent() &&
            currentWorkspace?.workspace === workspace?.workspace &&
            currentWorkspace?.registry === workspace?.registry &&
            workspace?.registry.getById(entry.workspaceId, entry.id) === entry
          )
        },
        isVisible: () => entry.value.reader.view().kind === 'visible',
      })
    },
    [editorOwner]
  )
  const startEditorSave = React.useCallback(
    (
      entry: EditorEntry<DocumentEditorEntry>,
      binding: { isCurrent(): boolean },
      intent: 'ordinary' | 'recovery' = 'ordinary'
    ) => {
      const workspace = editorOwner.getWorkspace()?.workspace.identity
      if (!workspace) return
      entry.value.reader.startSave({
        intent,
        budgetMs: 300_000,
        canSave: () => isEditorTabCurrent(entry, binding),
        eligibilityRevision: editorAuthorityRevision,
        canAttribute: () => binding.isCurrent(),
        attributionRevision: editorAttributionRevision,
        send: (snapshot, budget) => {
          const request: EditorSaveInput = {
            workspace,
            entryIncarnation: entry.id,
            requestId: crypto.randomUUID(),
            drive: entry.key.drive,
            resourceId: entry.key.resourceId,
            ...budget,
            text: snapshot.text,
            codec: snapshot.codec,
            ifMatch: snapshot.ifMatch,
          }
          return window.clerum.gfs.editorSave(request)
        },
      })
    },
    [editorAttributionRevision, editorAuthorityRevision, editorOwner, isEditorTabCurrent]
  )
  React.useLayoutEffect(() => {
    if (
      !activeEditorEntry ||
      !activeEditorBinding?.isCurrent() ||
      activeEditorEntry.value.reader.status() !== 'idle'
    )
      return
    activeEditorEntry.value.reader.start()
  }, [activeEditorBinding, activeEditorEntry, vm.editorWorkspaceRevision])
  React.useLayoutEffect(() => {
    if (
      !activeEditorEntry ||
      !activeEditorBinding ||
      !activeEditorTab ||
      !activeEditorVisible ||
      !editorPresentationHostRef.current
    )
      return
    const entry = activeEditorEntry
    const binding = activeEditorBinding
    const current = () => isEditorTabCurrent(entry, binding)
    const save = (intent?: 'ordinary' | 'recovery') =>
      startEditorSave(entry, binding, intent ?? 'ordinary')
    const resolveConflict = (receipt: object) => {
      if (!entry.value.reader.continueObserved(receipt, current)) return
    }
    const presented = editorPresentationMount.present(
      editorPresentationHostRef.current,
      <EditorWorkspacePage
        entry={entry}
        name={binding.name}
        isCurrent={current}
        subscribe={subscribeEditorSignals}
        snapshot={editorSignalsSnapshot}
        hasCloseDecisionHold={editorOwner.hasCloseDecisionHold}
        isFileWatchRejected={() =>
          editorWatchState.current.get(entry)?.rejectedSession === editorWatchSessionKeyRef.current
        }
        eligibilityRevision={editorAuthorityRevision}
        save={save}
        retry={() => {
          if (current()) entry.value.reader.startReload()
        }}
        resolveConflict={resolveConflict}
      />,
      current,
      subscribeEditorSignals
    )
    const token = presented ? editorPresentationMount.currentToken() : null
    if (token) editorPresentationOwner.current = { token, entry, binding }
    return () => {
      if (token) {
        editorPresentationMount.conceal(token)
        if (editorPresentationOwner.current?.token === token) editorPresentationOwner.current = null
      }
    }
  }, [
    activeEditorBinding,
    activeEditorEntry,
    activeEditorTab?.id,
    activeEditorVisible,
    editorAuthorityRevision,
    editorAccessState,
    editorPresentationHostRef,
    editorPresentationMount,
    editorPresentationRecovery,
    editorSignalsSnapshot,
    isEditorTabCurrent,
    startEditorSave,
    subscribeEditorSignals,
  ])
  React.useLayoutEffect(() => {
    if (!editorPresentationHost || !activeEditorEntry || !activeEditorBinding) return
    const current = () => isEditorTabCurrent(activeEditorEntry, activeEditorBinding)
    const owner = editorPresentationOwner.current
    const token = editorPresentationMount.currentToken()
    if (token) {
      if (
        owner?.token === token &&
        owner.entry === activeEditorEntry &&
        owner.binding === activeEditorBinding
      )
        editorPresentationMount.rehost(editorPresentationHost, token, current)
      return
    }
    if (editorPresentationHost.isConnected && activeEditorVisible && current())
      setEditorPresentationRecovery(revision => revision + 1)
  }, [
    activeEditorBinding,
    activeEditorEntry,
    activeEditorVisible,
    editorPresentationHost,
    editorPresentationMount,
    isEditorTabCurrent,
  ])

  const editorCloseDialog = (() => {
    if (!editorCloseTarget) return null
    const tabs = vm.getWorkspaceTabsSnapshot?.() ?? workspaceTabs
    const tab = editorCloseTarget.tabId
      ? tabs.tabs.find(
          candidate =>
            candidate.id === editorCloseTarget.tabId &&
            candidate.kind === 'editor' &&
            candidate.editor?.workspaceIncarnation === editorCloseTarget.workspaceId &&
            candidate.editor.entryIncarnation === editorCloseTarget.entryId
        )
      : null
    const entry = editorOwner.getLiveEntryForLifecycle(
      editorCloseTarget.workspaceId,
      editorCloseTarget.entryId
    )
    if ((editorCloseTarget.source === 'tab' && !tab) || !entry) return null
    const reader = entry.value.reader
    const projection = reader.presentation()
    const visible = projection.kind === 'visible'
    const compositionPending = reader.captureComposition() !== null
    const unresolved = reader.hasUnresolvedText()
    const writeRestricted = reader.writeRestrictionState().active
    const saveRisk = reader.captureSaveRisk()
    const remoteRisk = saveRisk.requiresWarning
    const riskAcknowledged =
      editorCloseRiskAcknowledged?.workspaceId === editorCloseTarget.workspaceId &&
      editorCloseRiskAcknowledged.entryId === editorCloseTarget.entryId &&
      editorCloseRiskAcknowledged.revision === saveRisk.revision
    const closeCurrent = () => {
      const current = vm.getWorkspaceTabsSnapshot?.() ?? workspaceTabsRef.current
      const currentTab = editorCloseTarget.tabId
        ? current.tabs.find(candidate => candidate.id === editorCloseTarget.tabId)
        : null
      return (
        editorOwner.getLiveEntryForLifecycle(
          editorCloseTarget.workspaceId,
          editorCloseTarget.entryId
        ) === entry &&
        (editorCloseTarget.source === 'document' ||
          Boolean(
            currentTab?.kind === 'editor' &&
            currentTab.editor?.workspaceIncarnation === editorCloseTarget.workspaceId &&
            currentTab.editor.entryIncarnation === editorCloseTarget.entryId
          ))
      )
    }
    const revealTab =
      editorCloseTarget.source === 'document' && visible
        ? workspaceTabsRef.current.tabs.find(
            candidate =>
              candidate.kind === 'editor' &&
              candidate.editor?.workspaceIncarnation === editorCloseTarget.workspaceId &&
              candidate.editor.entryIncarnation === editorCloseTarget.entryId
          )
        : undefined
    const closeResolvedTab = () => {
      if (!closeCurrent() || reader.hasUnresolvedText()) return
      setEditorCloseTarget(null)
      setEditorCloseRiskAcknowledged(null)
      if (editorCloseTarget.tabId)
        handleCloseWorkspaceTab(editorCloseTarget.tabId, editorCloseTarget.closeHold.token)
    }
    if (!visible) {
      return (
        <ConfirmDialog
          title="Editor unavailable"
          body={
            <>
              <p>
                The editor contents are concealed, so no file name or text is shown. Retry current
                access or cancel to keep the draft.
              </p>
              <Button
                onClick={() => {
                  if (closeCurrent())
                    editorOwner.requestConcealedProof(
                      editorCloseTarget.workspaceId,
                      editorCloseTarget.entryId
                    )
                }}
              >
                Retry current access
              </Button>
              {remoteRisk && <p>An earlier Save may still finish on the server.</p>}
              {remoteRisk && (
                <label>
                  <input
                    type="checkbox"
                    checked={riskAcknowledged}
                    onChange={event =>
                      setEditorCloseRiskAcknowledged(
                        event.currentTarget.checked
                          ? {
                              workspaceId: editorCloseTarget.workspaceId,
                              entryId: editorCloseTarget.entryId,
                              revision: reader.captureSaveRisk().revision,
                            }
                          : null
                      )
                    }
                  />
                  I understand the earlier Save may still change the file.
                </label>
              )}
            </>
          }
          cancelLabel="Keep editor work"
          confirmLabel={
            compositionPending ? 'Abandon unfinished composition' : 'Abandon hidden editor work'
          }
          onCancel={() => {
            setEditorCloseTarget(null)
            setEditorCloseRiskAcknowledged(null)
          }}
          onConfirm={() => {
            if (compositionPending) {
              const receipt = editorOwner.captureEntryComposition(
                editorCloseTarget.workspaceId,
                editorCloseTarget.entryId
              )
              if (receipt)
                editorOwner.abandonEntryComposition(
                  editorCloseTarget.workspaceId,
                  editorCloseTarget.entryId,
                  receipt
                )
              return
            }
            if (!closeCurrent() || (remoteRisk && !riskAcknowledged)) return
            const receipt = editorOwner.captureHiddenAbandonment(
              editorCloseTarget.workspaceId,
              editorCloseTarget.entryId,
              editorAuthorityRevision
            )
            if (!receipt) return
            const applied = editorOwner.applyHiddenAbandonment(
              editorCloseTarget.workspaceId,
              editorCloseTarget.entryId,
              receipt,
              riskAcknowledged,
              closeCurrent
            )
            if (applied) {
              setEditorCloseTarget(null)
              setEditorCloseRiskAcknowledged(null)
              if (editorCloseTarget.tabId)
                handleCloseWorkspaceTab(editorCloseTarget.tabId, editorCloseTarget.closeHold.token)
            }
          }}
          tone="danger"
        />
      )
    }
    const activeBinding = activeEditorEntry === entry ? activeEditorBinding : null
    return (
      <ConfirmDialog
        title={
          editorCloseTarget.source === 'document'
            ? 'Resolve editor work before closing'
            : unresolved
              ? 'Resolve editor work before closing'
              : 'Close editor tab?'
        }
        body={
          <>
            <p>
              {unresolved
                ? writeRestricted
                  ? `Unsaved work in ${projection.name}. Write access could not be confirmed. Attempt Save may modify the file; Discard restores the saved local base.`
                  : `Unsaved work in ${projection.name}. Save is a real conditional file write. Discard restores the saved local base.`
                : editorCloseTarget.source === 'document'
                  ? 'The selected editor work is saved.'
                  : `The work in ${projection.name} is saved. You can close this editor tab.`}
            </p>
            {compositionPending && (
              <p>
                The editor has unfinished text composition. Abandoning it keeps previously accepted
                text.
              </p>
            )}
            {remoteRisk && (
              <>
                <p>
                  An earlier Save may still finish on the server after its local result became
                  uncertain.
                </p>
                <label>
                  <input
                    type="checkbox"
                    checked={riskAcknowledged}
                    onChange={event =>
                      setEditorCloseRiskAcknowledged(
                        event.currentTarget.checked
                          ? {
                              workspaceId: editorCloseTarget.workspaceId,
                              entryId: editorCloseTarget.entryId,
                              revision: reader.captureSaveRisk().revision,
                            }
                          : null
                      )
                    }
                  />
                  I understand the earlier Save may still change the file.
                </label>
              </>
            )}
            {revealTab && (
              <Button
                onClick={() => {
                  const intent = editorCloseTarget.presentationIntent
                  if (
                    intent === undefined ||
                    !vm.isNavigationIntentCurrent(intent) ||
                    !closeCurrent() ||
                    editorOwner.getLiveEntryForLifecycle(
                      editorCloseTarget.workspaceId,
                      editorCloseTarget.entryId
                    ) !== entry
                  )
                    return
                  vm.beginUserNavigationIntent()
                  setEditorCloseTarget(null)
                  setEditorCloseRiskAcknowledged(null)
                  activateAndLaunch(state => selectWorkspaceTab(state, revealTab.id))
                }}
              >
                Reveal
              </Button>
            )}
            {unresolved && !compositionPending && (
              <Button
                disabled={
                  !activeBinding?.isCurrent() ||
                  reader.hasActiveSave() ||
                  reader.sourceRestrictionState() !== null
                }
                onClick={() => {
                  if (closeCurrent() && activeBinding?.isCurrent())
                    startEditorSave(entry, activeBinding, writeRestricted ? 'recovery' : 'ordinary')
                }}
              >
                {writeRestricted ? 'Attempt Save (may modify file)' : 'Save draft'}
              </Button>
            )}
          </>
        }
        cancelLabel="Keep editing"
        confirmLabel={
          compositionPending
            ? 'Abandon unfinished composition'
            : unresolved
              ? editorCloseTarget.source === 'document'
                ? 'Discard draft'
                : 'Discard and close tab'
              : editorCloseTarget.source === 'document'
                ? 'Continue'
                : 'Close tab'
        }
        onCancel={() => {
          setEditorCloseTarget(null)
          setEditorCloseRiskAcknowledged(null)
        }}
        onConfirm={() => {
          if (!closeCurrent()) return
          if (compositionPending) {
            reader.abandonVisibleComposition()
            return
          }
          if (remoteRisk && !riskAcknowledged) return
          if (unresolved) {
            if (
              !reader.discardVisibleDraft({
                riskRevision: saveRisk.revision,
                warningAcknowledged: riskAcknowledged,
              })
            )
              return
          }
          if (editorCloseTarget.source === 'document') {
            setEditorCloseTarget(null)
            setEditorCloseRiskAcknowledged(null)
          } else closeResolvedTab()
        }}
        tone={unresolved && !compositionPending ? 'danger' : 'primary'}
      />
    )
  })()

  const closePluginGfsPreview = React.useCallback(() => {
    setPluginGfsPreview(null)
  }, [])

  const resolvePluginConsent = React.useCallback((promptId: string, allowed: string[]) => {
    setPluginConsentPrompt(current => (current?.promptId === promptId ? null : current))
    void window.clerum.pluginSdk?.resolveConsent?.(promptId, allowed)?.catch?.(() => undefined)
  }, [])

  React.useEffect(() => {
    document.documentElement.setAttribute('data-theme', themeMode)
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, themeMode)
    } catch {
      // Ignore storage failures in restricted environments.
    }
    // Mirror into the main process so `theme.read` and the `theme.changed`
    // event can answer for plugin embeds, which have no access to this
    // renderer's localStorage. The renderer stays the writer; main only keeps
    // the last value it was told.
    void window.clerum.pluginSdk?.setTheme?.(themeMode)?.catch?.(() => undefined)
  }, [themeMode])

  // Persist the user's sidebar change so the collapsed/expanded choice survives
  // across sessions.
  const handleSidebarCollapsedChange = React.useCallback((next: boolean) => {
    setSidebarCollapsed(next)
    try {
      window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, next ? '1' : '0')
    } catch {
      // Ignore storage failures in restricted environments.
    }
  }, [])

  const handleCompactSidebarOpenChange = React.useCallback(
    (open: boolean, closeFocus?: CompactMenuCloseFocus) => {
      compactSidebarCloseFocusRef.current = open ? null : (closeFocus ?? null)
      if (!open) setSidebarSettingsMenuOpen(false)
      setCompactSidebarOpen(open)
    },
    []
  )

  React.useEffect(() => {
    const updateCompactMode = (nextCompact: boolean) => {
      if (nextCompact && !compactNavigationRef.current) {
        sidebarResize.cancelActiveDrag()
        if (!compactSidebarOpenRef.current) setSidebarSettingsMenuOpen(false)
      }
      if (!nextCompact && compactSidebarOpenRef.current) {
        handleCompactSidebarOpenChange(false)
      }
      compactNavigationRef.current = nextCompact
      setCompactNavigation(nextCompact)
    }

    const media = window.matchMedia?.('(max-width: 759px)')
    if (!media) {
      const update = () => updateCompactMode(window.innerWidth <= 759)
      window.addEventListener('resize', update)
      return () => window.removeEventListener('resize', update)
    }
    updateCompactMode(media.matches)
    if (media.addEventListener) {
      const update = (event: MediaQueryListEvent) => updateCompactMode(event.matches)
      media.addEventListener('change', update)
      return () => media.removeEventListener('change', update)
    }
    const update = (event: MediaQueryListEvent) => updateCompactMode(event.matches)
    media.addListener(update)
    return () => media.removeListener(update)
  }, [handleCompactSidebarOpenChange, sidebarResize.cancelActiveDrag])

  React.useEffect(() => {
    if (!compactNavigation && compactSidebarOpen) {
      handleCompactSidebarOpenChange(false)
    }
  }, [compactNavigation, compactSidebarOpen, handleCompactSidebarOpenChange])

  React.useEffect(() => {
    const handleFocusIn = (event: FocusEvent) => {
      const target = event.target
      if (!(target instanceof HTMLElement)) return
      for (const owner of document.querySelectorAll<HTMLElement>(
        '[data-compact-navigation-focus-owner="true"]'
      )) {
        if (owner !== target) owner.removeAttribute('data-compact-navigation-focus-owner')
      }
      const compactSettingsItem =
        compactNavigationRef.current &&
        target.closest('#desktop-sidebar-navigation .sidebar-settings-menu') !== null
      if (
        target.matches('.sidebar-compact-close, .compact-navigation-toggle') ||
        compactSettingsItem
      ) {
        compactNavigationControlOwnedFocusRef.current = true
      } else if (target !== document.body) {
        compactNavigationControlOwnedFocusRef.current = false
        settledCompactDismissalOwnsFocusRef.current = false
      }
    }
    document.addEventListener('focusin', handleFocusIn)
    return () => document.removeEventListener('focusin', handleFocusIn)
  }, [])

  React.useEffect(() => {
    const enteredDesktopMode = compactNavigationWasCompactRef.current && !compactNavigation
    const focusDesktopNavigationOwner = () => {
      const sidebar = document.getElementById('desktop-sidebar-navigation')
      const currentRouteItem = sidebar?.querySelector<HTMLElement>(
        '.nav-link.active .nav-link-main, .nav-available-app.active'
      )
      const navigationLandmark = sidebar?.querySelector<HTMLElement>('.nav-links')
      const isVisibleOwner = (element: HTMLElement | null | undefined): element is HTMLElement =>
        Boolean(
          element &&
          element.isConnected &&
          element.getClientRects().length > 0 &&
          getComputedStyle(element).visibility !== 'hidden' &&
          !element.closest('[inert], [aria-hidden="true"]')
        )
      if (isVisibleOwner(currentRouteItem)) {
        currentRouteItem.setAttribute('data-compact-navigation-focus-owner', 'true')
        currentRouteItem.focus()
      } else if (isVisibleOwner(navigationLandmark)) {
        if (!navigationLandmark.hasAttribute('tabindex')) {
          navigationLandmark.setAttribute('tabindex', '-1')
        }
        navigationLandmark.setAttribute('data-compact-navigation-focus-owner', 'true')
        navigationLandmark.focus()
      }
    }
    if (compactSidebarWasOpenRef.current && !compactSidebarOpen) {
      if (compactNavigation) {
        const activeElement = document.activeElement
        const sidebar = document.getElementById('desktop-sidebar-navigation')
        const destinationOwnsFocus =
          compactSidebarCloseFocusRef.current === 'preserve-destination-focus' &&
          activeElement !== null &&
          activeElement.isConnected &&
          activeElement !== document.body &&
          !sidebar?.contains(activeElement)
        if (!destinationOwnsFocus) {
          compactSidebarTriggerRef.current?.focus()
          settledCompactDismissalOwnsFocusRef.current = true
        }
      } else if (compactNavigationControlOwnedFocusRef.current) {
        focusDesktopNavigationOwner()
      }
    }
    if (enteredDesktopMode && settledCompactDismissalOwnsFocusRef.current) {
      focusDesktopNavigationOwner()
      settledCompactDismissalOwnsFocusRef.current = false
    }
    if (!compactSidebarOpen) {
      compactSidebarCloseFocusRef.current = null
      compactNavigationControlOwnedFocusRef.current = false
    }
    compactSidebarWasOpenRef.current = compactSidebarOpen
    compactNavigationWasCompactRef.current = compactNavigation
  }, [compactNavigation, compactSidebarOpen])

  React.useEffect(() => {
    void window.clerum.app.rendererReady().catch(error => {
      console.warn('[Desktop] Could not signal renderer readiness:', error)
    })
  }, [])

  React.useEffect(() => {
    if (!vm.isAuthenticated) {
      setAvailableSandboxUiApps([])
      setSandboxUiConversationOrigin(null)
      return
    }

    let cancelled = false
    const load = async (clearOnError: boolean) => {
      try {
        const result = await window.clerum.sandboxUi.listApps()
        if (!cancelled) setAvailableSandboxUiApps(toActiveSandboxUiApps(result.apps))
      } catch {
        if (!cancelled && clearOnError) setAvailableSandboxUiApps([])
      }
    }
    const refreshKeepingCurrentList = () => {
      void load(false)
    }

    void load(true)
    window.addEventListener('focus', refreshKeepingCurrentList)
    const intervalId = window.setInterval(refreshKeepingCurrentList, 30_000)
    return () => {
      cancelled = true
      window.removeEventListener('focus', refreshKeepingCurrentList)
      window.clearInterval(intervalId)
    }
  }, [vm.currentTeamId, vm.isAuthenticated])

  React.useEffect(() => {
    setNotificationDrawerReady(false)
  }, [activeSandboxUiApp?.appRef, headerNotificationTrayOpen])

  // Re-arm the chat drawer's anti-flash gate whenever it (re)opens or the app
  // changes, so its DOM is revealed only after the embed finishes shrinking.
  React.useEffect(() => {
    setChatDrawerReady(false)
  }, [activeSandboxUiApp?.appRef, chatDrawerVisible])

  // On a DOM tab the drawer has no embed slot to anchor to; measure the global
  // tab strip's bottom edge (via layout effect so the rail is placed before the
  // first paint, no flash) and publish it as the rail top so the drawer docks
  // BELOW the strip — matching app tabs, where the embed-slot top already does.
  // Cleared for app tabs / a hidden drawer, which fall back to the embed top.
  React.useLayoutEffect(() => {
    if (!chatDrawerVisible || drawerHasEmbed) {
      setChatDrawerContentTop(null)
      return
    }
    const strip = contentPanelRef.current?.querySelector('.chat-view-tabs')
    if (!strip) {
      setChatDrawerContentTop(null)
      return
    }
    const measure = () => {
      setChatDrawerContentTop(Math.round(strip.getBoundingClientRect().bottom))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(strip)
    return () => observer.disconnect()
  }, [chatDrawerVisible, drawerHasEmbed])

  // Once the drawer becomes visible AND ready after a `chat.switcher` on a closed
  // drawer, the switcher is mounted and no longer `inert` — bump its focus request
  // so it opens the dropdown and moves focus onto it. Gating on `chatDrawerReady`
  // (not just visibility) is required: the drawer subtree is `inert` from mount
  // until the embed acks its shrunk bounds, and a `focus()` fired while inert is a
  // silent no-op, so bumping on visibility alone would open the switcher unfocused.
  React.useEffect(() => {
    if (chatDrawerVisible && drawerReady && pendingChatSwitcherFocusRef.current) {
      pendingChatSwitcherFocusRef.current = false
      setChatSwitcherFocusRequestId(value => value + 1)
    }
  }, [chatDrawerVisible, drawerReady])

  const handleSandboxUiBoundsApplied = React.useCallback(() => {
    if (appNotificationDrawerOpen) setNotificationDrawerReady(true)
    if (chatDrawerVisible) setChatDrawerReady(true)
  }, [appNotificationDrawerOpen, chatDrawerVisible])

  // The conversation an app launch was opened from comes along into the drawer,
  // committed with the launch's own tab so the drawer opens over it.
  const seedLaunchConversation = React.useCallback(
    (conversationOrigin: SandboxUiConversationOrigin | null) => {
      setSandboxUiConversationOrigin(conversationOrigin)
      if (!conversationOrigin) return
      // Opened from a chat: bring that conversation straight into the drawer
      // instead of the destroy-and-reconstitute round-trip. `keepNavItem`
      // records a pending selection that survives the `apps` route change and
      // loads the chat. The reconcile effect adds the chat tab to the switcher.
      setChatDrawerOpen(true)
      vm.handleSelectChatAgent(conversationOrigin.agentName, {
        chatId: conversationOrigin.chatId,
        title: conversationOrigin.title,
        selectLatest: false,
        keepNavItem: true,
      })
    },
    [vm.handleSelectChatAgent]
  )
  // Grid and deep-link launches: always a new app tab (apps never dedupe by
  // appRef). Its `kind:'app'` derives `navItem` to the Apps route this commit.
  const launchSandboxUiApp = React.useCallback(
    (
      app: ActiveSandboxUiApp,
      conversationOrigin: SandboxUiConversationOrigin | null
    ): LaunchId | null => {
      const tabId = nextChatTabId()
      return activateAndLaunch(
        state =>
          openAppTab(state, {
            id: tabId,
            appRef: app.appRef,
            title: app.label,
          }),
        () => seedLaunchConversation(conversationOrigin),
        { kind: 'newTab', tabId, app }
      )
    },
    [activateAndLaunch, nextChatTabId, seedLaunchConversation]
  )

  const handleBackToApps = React.useCallback(() => {
    embed.dispatch({ type: 'backToApps' })
  }, [embed])

  const handleSidebarNavSelect = React.useCallback(
    (item: NavItem) => {
      setSandboxUiConversationOrigin(
        getConversationOriginForNavigation(
          item,
          activeConversationOrigin,
          sandboxUiConversationOrigin
        )
      )
      vm.handleNavSelect(item)
    },
    [activeConversationOrigin, sandboxUiConversationOrigin, vm.handleNavSelect]
  )

  // Entering All sessions behaves like revealing a chat full screen: the list has
  // no drawer, so the drawer intent and the app conversation origin are dropped
  // here. If the intent survived, a chat opened from the list would leave an
  // empty drawer and a blank chat on the next Files tab. The origin is cleared
  // the same way every non-apps route clears it in
  // getConversationOriginForNavigation; it is only read when no chat is active.
  // The cost: Files (drawer open) → All sessions → Files no longer reopens it.
  const handleOpenSessionsSection = React.useCallback(
    (agentFilter: string | null) => {
      setSandboxUiConversationOrigin(null)
      setChatDrawerOpen(false)
      vm.openSessionsSection(agentFilter)
    },
    [vm.openSessionsSection]
  )

  const handleShowAllSessions = React.useCallback(() => {
    handleOpenSessionsSection(null)
  }, [handleOpenSessionsSection])

  const handleOpenSandboxUiApp = React.useCallback(
    (app: ActiveSandboxUiApp) => {
      const conversationOrigin = getConversationOriginForAppLaunch(
        vm.navItem,
        activeConversationOrigin,
        sandboxUiConversationOrigin
      )
      launchSandboxUiApp(app, conversationOrigin)
    },
    [activeConversationOrigin, launchSandboxUiApp, sandboxUiConversationOrigin, vm.navItem]
  )

  const setPendingSandboxUiDeepLinkState = React.useCallback((next: PendingSandboxUiDeepLink[]) => {
    const metadataIds = new Set<number>([
      ...sandboxUiDeepLinkRestoreTeamByIdRef.current.keys(),
      ...sandboxUiDeepLinkOriginNavigationByIdRef.current.keys(),
      ...sandboxUiDeepLinkOriginAppByIdRef.current.keys(),
      ...sandboxUiDeepLinkIntentByIdRef.current.keys(),
      ...sandboxUiDeepLinkClosedOriginEmbedsRef.current,
    ])
    const pendingIds = new Set(next.map(item => item.link.id))
    for (const linkId of getSandboxUiDeepLinkMetadataIdsToPrune(
      metadataIds,
      pendingIds,
      processingSandboxUiDeepLinkIdRef.current
    )) {
      sandboxUiDeepLinkRestoreTeamByIdRef.current.delete(linkId)
      sandboxUiDeepLinkOriginNavigationByIdRef.current.delete(linkId)
      sandboxUiDeepLinkOriginAppByIdRef.current.delete(linkId)
      sandboxUiDeepLinkIntentByIdRef.current.delete(linkId)
      sandboxUiDeepLinkClosedOriginEmbedsRef.current.delete(linkId)
    }
    pendingSandboxUiDeepLinksRef.current = next
    setPendingSandboxUiDeepLinks(next)
  }, [])

  const resetSandboxUiDeepLinkSession = React.useCallback(() => {
    pendingSandboxUiDeepLinksRef.current = []
    processingSandboxUiDeepLinkIdRef.current = null
    sandboxUiDeepLinkRestoreTeamByIdRef.current.clear()
    sandboxUiDeepLinkOriginNavigationByIdRef.current.clear()
    sandboxUiDeepLinkOriginAppByIdRef.current.clear()
    sandboxUiDeepLinkIntentByIdRef.current.clear()
    sandboxUiDeepLinkClosedOriginEmbedsRef.current.clear()
    sandboxUiDeepLinkGenerationRef.current += 1
    setPendingSandboxUiDeepLinkState([])
  }, [setPendingSandboxUiDeepLinkState])

  React.useEffect(() => {
    const identity = vm.authenticatedPrincipalIdentity
    const previousIdentity = sandboxUiDeepLinkIdentityRef.current
    sandboxUiDeepLinkIdentityRef.current = identity
    if (
      sessionInvalidationRef.current ||
      !shouldPurgeSandboxUiDeepLinks(previousIdentity, identity)
    ) {
      return
    }

    resetSandboxUiDeepLinkSession()
    void window.clerum.sandboxUi.clearPendingDeepLinks().catch(error => {
      console.warn('[Desktop] Could not clear stale app deep links:', error)
    })
  }, [resetSandboxUiDeepLinkSession, vm.authenticatedPrincipalIdentity])

  const setPendingGfsDeepLinkState = React.useCallback((next: PendingGfsDeepLink[]) => {
    const ordered = [...next].sort((left, right) => left.envelope.id - right.envelope.id)
    pendingGfsDeepLinksRef.current = ordered
    setPendingGfsDeepLinks(ordered)
  }, [])

  useSessionInvalidationSubscription({
    vm,
    refs: sessionInvalidationRefs,
    setSessionInvalidation,
    setSessionInvalidationReadFailed,
    setActiveGfsDeepLink,
    resetSandboxUiDeepLinkSession,
    setPendingGfsDeepLinkState,
  })

  const clearSandboxUiDeepLinkProcessing = React.useCallback(
    (linkId: number) => {
      const processingLinkId = processingSandboxUiDeepLinkIdRef.current
      processingSandboxUiDeepLinkIdRef.current = clearSandboxUiDeepLinkProcessingOwner(
        processingLinkId,
        linkId
      )
      if (processingLinkId === linkId) {
        // The scheduler reads pending links from React state but reads its owner
        // from a ref. Publish the same entries so an already-confirmed link gets
        // another scheduler pass without changing its identity or retry state.
        setPendingSandboxUiDeepLinkState([...pendingSandboxUiDeepLinksRef.current])
      }
    },
    [setPendingSandboxUiDeepLinkState]
  )

  const clearSandboxUiDeepLinkLocalOwnership = React.useCallback(
    (linkId: number) => {
      clearSandboxUiDeepLinkProcessing(linkId)
      sandboxUiDeepLinkRestoreTeamByIdRef.current.delete(linkId)
      sandboxUiDeepLinkOriginNavigationByIdRef.current.delete(linkId)
      sandboxUiDeepLinkOriginAppByIdRef.current.delete(linkId)
      sandboxUiDeepLinkIntentByIdRef.current.delete(linkId)
      sandboxUiDeepLinkClosedOriginEmbedsRef.current.delete(linkId)
    },
    [clearSandboxUiDeepLinkProcessing]
  )

  const acknowledgeSandboxUiDeepLink = React.useCallback(
    async (linkId: number) => {
      const isPending = pendingSandboxUiDeepLinksRef.current.some(item => item.link.id === linkId)
      clearSandboxUiDeepLinkLocalOwnership(linkId)
      if (!isPending) return
      const next = removePendingSandboxUiDeepLink(pendingSandboxUiDeepLinksRef.current, linkId)
      setPendingSandboxUiDeepLinkState(next)
      try {
        await window.clerum.sandboxUi.acknowledgeDeepLink(linkId)
      } catch (error) {
        console.warn('[Desktop] Could not acknowledge app deep link:', error)
      }
    },
    [clearSandboxUiDeepLinkLocalOwnership, setPendingSandboxUiDeepLinkState]
  )

  const cancelSupersededSandboxUiDeepLink = React.useCallback(
    async (linkId: number) => {
      if (!pendingSandboxUiDeepLinksRef.current.some(item => item.link.id === linkId)) {
        clearSandboxUiDeepLinkLocalOwnership(linkId)
        return
      }
      vm.pushToast('App link canceled because you navigated elsewhere.', 'info')
      await acknowledgeSandboxUiDeepLink(linkId)
    },
    [acknowledgeSandboxUiDeepLink, clearSandboxUiDeepLinkLocalOwnership, vm.pushToast]
  )

  const deferSandboxUiDeepLink = React.useCallback(
    (
      pending: PendingSandboxUiDeepLink,
      message: string,
      tone: 'info' | 'error' = 'error'
    ): boolean => {
      if ((pending.retryCount ?? 0) >= MAX_SANDBOX_UI_DEEP_LINK_RETRY_ATTEMPTS) {
        const next = failPendingSandboxUiDeepLink(
          pendingSandboxUiDeepLinksRef.current,
          pending.link.id,
          message
        )
        setPendingSandboxUiDeepLinkState(next)
        vm.pushToast(`Could not open app link: ${message}`, 'error')
        return true
      }
      const next = deferPendingSandboxUiDeepLink(
        pendingSandboxUiDeepLinksRef.current,
        pending.link.id,
        Date.now()
      )
      setPendingSandboxUiDeepLinkState(next)
      vm.pushToast(message, tone)
      return false
    },
    [setPendingSandboxUiDeepLinkState, vm.pushToast]
  )

  const markSandboxUiDeepLinkRetryableFailure = React.useCallback(
    (linkId: number, message = SANDBOX_UI_DEEP_LINK_ROLLBACK_RETRY_MESSAGE) => {
      if (!pendingSandboxUiDeepLinksRef.current.some(item => item.link.id === linkId)) return
      clearSandboxUiDeepLinkProcessing(linkId)
      setPendingSandboxUiDeepLinkState(
        failPendingSandboxUiDeepLink(pendingSandboxUiDeepLinksRef.current, linkId, message)
      )
    },
    [clearSandboxUiDeepLinkProcessing, setPendingSandboxUiDeepLinkState]
  )

  const restoreSandboxUiDeepLinkTeam = React.useCallback(
    async (context: PendingSandboxUiDeepLinkLaunch) => {
      const stillOwnsSessionAndLink = () =>
        context.generation === sandboxUiDeepLinkGenerationRef.current &&
        pendingSandboxUiDeepLinksRef.current.some(item => item.link.id === context.linkId)
      const stillOwnsLinkAndNavigation = () =>
        stillOwnsSessionAndLink() &&
        (context.navigationIntentSequence === undefined ||
          vm.isNavigationIntentCurrent(context.navigationIntentSequence))
      if (
        !stillOwnsLinkAndNavigation() ||
        (context.switchedTeam &&
          (!context.originalTeamId ||
            !context.linkTeamId ||
            vm.getCurrentTeamId() !== context.linkTeamId))
      )
        return 'superseded' as const
      // A failed target-team RPC that left the origin embed open is a no-op for
      // navigation. There is nothing to roll back unless this transaction
      // switched teams or actually closed the origin view.
      if (
        !context.switchedTeam &&
        !context.originEmbedClosed &&
        context.linkTeamId &&
        context.originalTeamId !== context.linkTeamId
      ) {
        return 'restored' as const
      }
      if (vm.getCurrentTeamId() !== context.linkTeamId && context.switchedTeam) {
        return 'superseded' as const
      }
      let originTeamRestored = !context.switchedTeam
      let retryable = false
      if (context.switchedTeam) {
        try {
          await vm.handleEnsureTeamContext({
            teamId: context.originalTeamId,
            announce: true,
            navigationIntentSequence: context.navigationIntentSequence,
          })
          if (!stillOwnsLinkAndNavigation()) return 'superseded' as const
          originTeamRestored = vm.getCurrentTeamId() === context.originalTeamId
          if (!originTeamRestored) {
            vm.pushToast(
              'Could not restore the previous team because the active team changed.',
              'error'
            )
          }
        } catch (rollbackError) {
          if (!stillOwnsLinkAndNavigation()) return 'superseded' as const
          const message =
            rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
          originTeamRestored = vm.getCurrentTeamId() === context.originalTeamId
          retryable = originTeamRestored
          vm.pushToast(
            originTeamRestored
              ? `The previous team is active, but its data refresh failed: ${message}. Retry the app link.`
              : `Could not restore the previous team: ${message}`,
            'error'
          )
        }
      }
      // A workspace/app owned by the origin must never be restored under the
      // target team's session when rollback failed or another team won.
      if (!originTeamRestored || vm.getCurrentTeamId() !== context.originalTeamId) {
        return retryable ? ('retryable' as const) : ('superseded' as const)
      }
      if (!stillOwnsLinkAndNavigation()) return 'superseded' as const
      if (
        context.restoreWorkspace &&
        context.originNavigation &&
        context.navigationIntentSequence !== undefined &&
        vm.isNavigationIntentCurrent(context.navigationIntentSequence)
      ) {
        const restoredIntent = vm.restoreWorkspaceNavigation(
          context.originNavigation,
          context.navigationIntentSequence
        )
        if (!stillOwnsSessionAndLink() || vm.getCurrentTeamId() !== context.originalTeamId) {
          return 'superseded' as const
        }
        if (restoredIntent !== null) {
          sandboxUiDeepLinkIntentByIdRef.current.set(context.linkId, restoredIntent)
          if (context.originEmbedClosed && context.originApp) {
            // The target-team app listing can still be pending in React state
            // when rollback continues. Replace this ref synchronously so the
            // relaunch below can resolve the exact origin app immediately.
            const restoredApps = [
              context.originApp,
              ...availableSandboxUiAppsRef.current.filter(
                app => app.appRef !== context.originApp?.appRef
              ),
            ]
            availableSandboxUiAppsRef.current = restoredApps
            setAvailableSandboxUiApps(restoredApps)
          }
          const originTab = activeWorkspaceTab(context.originNavigation.workspaceTabs)
          if (
            context.originEmbedClosed &&
            context.originApp &&
            originTab?.kind === 'app' &&
            originTab.app?.appRef === context.originApp.appRef &&
            vm.getCurrentTeamId() === context.originalTeamId &&
            stillOwnsSessionAndLink() &&
            vm.isNavigationIntentCurrent(restoredIntent)
          ) {
            activateAndLaunch(state => selectWorkspaceTab(state, originTab.id), undefined, {
              kind: 'activeTab',
              replace: true,
            })
          }
        }
      } else if (context.conversationOrigin) {
        const origin = context.conversationOrigin
        if (
          stillOwnsLinkAndNavigation() &&
          vm.getCurrentTeamId() === context.originalTeamId &&
          (!origin.teamId || origin.teamId === context.originalTeamId)
        ) {
          vm.handleSelectChatAgent(origin.agentName, {
            selectLatest: false,
            chatId: origin.chatId,
            title: origin.title,
            navigationIntentAlreadyStarted: true,
          })
        }
      }
      return retryable ? ('retryable' as const) : ('restored' as const)
    },
    [
      activateAndLaunch,
      setAvailableSandboxUiApps,
      vm.getCurrentTeamId,
      vm.handleEnsureTeamContext,
      vm.handleSelectChatAgent,
      vm.isNavigationIntentCurrent,
      vm.pushToast,
      vm.restoreWorkspaceNavigation,
    ]
  )

  const deferSandboxUiDeepLinkAndRestoreOrigin = React.useCallback(
    async (
      pending: PendingSandboxUiDeepLink,
      message: string,
      launchContext: PendingSandboxUiDeepLinkLaunch,
      tone: 'info' | 'error' = 'error',
      restoreWhileRetryable = true
    ) => {
      const terminal = deferSandboxUiDeepLink(pending, message, tone)
      if (!terminal && !restoreWhileRetryable) {
        // The target team is intentionally retained for this retry. No async
        // rollback remains in flight, so the exact processing turn can settle.
        clearSandboxUiDeepLinkProcessing(pending.link.id)
        return
      }
      let outcome: Awaited<ReturnType<typeof restoreSandboxUiDeepLinkTeam>>
      try {
        outcome = await restoreSandboxUiDeepLinkTeam(launchContext)
      } catch {
        const dismissed = pendingSandboxUiDeepLinksRef.current.some(
          item => item.link.id === pending.link.id && item.failedMessageDismissed
        )
        if (dismissed) {
          await acknowledgeSandboxUiDeepLink(pending.link.id)
          return
        }
        // A rejected restore operation is settled but not safe to retry in the
        // background. Surface it as retryable and release this exact owner so
        // the queue cannot remain blocked indefinitely.
        markSandboxUiDeepLinkRetryableFailure(
          pending.link.id,
          'Could not safely restore the previous workspace. Verify the active team, then retry.'
        )
        return
      }
      const dismissed = pendingSandboxUiDeepLinksRef.current.some(
        item => item.link.id === pending.link.id && item.failedMessageDismissed
      )
      if (dismissed) {
        await acknowledgeSandboxUiDeepLink(pending.link.id)
        return
      }
      if (outcome === 'retryable') markSandboxUiDeepLinkRetryableFailure(pending.link.id)
      else if (
        outcome === 'superseded' &&
        launchContext.navigationIntentSequence !== undefined &&
        !vm.isNavigationIntentCurrent(launchContext.navigationIntentSequence)
      ) {
        await cancelSupersededSandboxUiDeepLink(pending.link.id)
      }
      // Keep the queue turn through rollback and any supersession cleanup. A
      // later confirmed link must not start under the team being rolled back.
      clearSandboxUiDeepLinkProcessing(pending.link.id)
    },
    [
      cancelSupersededSandboxUiDeepLink,
      clearSandboxUiDeepLinkProcessing,
      deferSandboxUiDeepLink,
      acknowledgeSandboxUiDeepLink,
      markSandboxUiDeepLinkRetryableFailure,
      restoreSandboxUiDeepLinkTeam,
      vm.isNavigationIntentCurrent,
    ]
  )

  // A cross-team link switches teams, which does not end the embed session, so
  // the live view is handed off first: ownership drops and the switch waits
  // until main has released every view this renderer still had, each leaving
  // its route on its tab. No owner is a successful no-op; `closed` means this
  // transaction released the live owner, while `failed` keeps the switch closed.
  const handoffSeqRef = React.useRef(0)
  const handOffEmbedBeforeTeamSwitch = React.useCallback(async (): Promise<
    'closed' | 'released' | 'no-owner' | 'failed'
  > => {
    const lifetime = embedLifetimeRef.current!
    if (lifetime.disposed) return 'failed'
    const snapshot = embed.getSnapshot()
    const ownerLaunchId = snapshot.owner
    if (ownerLaunchId === null && snapshot.views.size === 0) return 'no-owner'
    const requestId = ++handoffSeqRef.current
    let resolveReady!: (outcome: 'ready' | 'failed') => void
    const ready = new Promise<'ready' | 'failed'>(resolve => (resolveReady = resolve))
    const waiter: EmbedHandoffWaiter = {
      resolve: resolveReady,
      ownerLaunchId,
      originReleased: false,
      originClosed: false,
    }
    handoffWaitersRef.current.set(requestId, waiter)
    embed.dispatch({ type: 'handoff', requestId })
    const outcome = await Promise.race([ready, lifetime.unmounted.then(() => 'failed' as const)])
    handoffWaitersRef.current.delete(requestId)
    if (outcome !== 'ready' || lifetime.disposed) return 'failed'
    if (ownerLaunchId === null) return 'no-owner'
    if (waiter.originReleased) return waiter.originClosed ? 'closed' : 'released'
    return embed.getSnapshot().views.has(ownerLaunchId) ? 'failed' : 'no-owner'
  }, [embed])

  // What a deep link does once its launch settled. Mounted: done. Failed: retried
  // with the failure's message until the retry budget runs out. Abandoned (the
  // user moved off its tab before it mounted, or the session or window holding
  // it went away): dropped as is. A retry would reopen an app the user walked
  // away from, and giving back the team or the originating chat would pull the
  // user out of wherever they just went; their navigation wins.
  const finishSandboxUiDeepLinkLaunch = React.useCallback(
    async (context: PendingSandboxUiDeepLinkLaunch, launchId: LaunchId, outcome: LaunchOutcome) => {
      if (context.generation !== sandboxUiDeepLinkGenerationRef.current) {
        clearSandboxUiDeepLinkProcessing(context.linkId)
        return
      }
      const pending = pendingSandboxUiDeepLinksRef.current.find(
        item => item.link.id === context.linkId
      )
      if (!pending) {
        clearSandboxUiDeepLinkLocalOwnership(context.linkId)
        return
      }
      if (outcome === 'mounted') {
        await acknowledgeSandboxUiDeepLink(context.linkId)
        return
      }
      if (outcome === 'abandoned') {
        if (
          context.navigationIntentSequence !== undefined &&
          !vm.isNavigationIntentCurrent(context.navigationIntentSequence)
        ) {
          await cancelSupersededSandboxUiDeepLink(context.linkId)
        } else {
          await acknowledgeSandboxUiDeepLink(context.linkId)
        }
        return
      }
      const failure = embed.getSnapshot().failure
      await deferSandboxUiDeepLinkAndRestoreOrigin(
        pending,
        failure?.launchId === launchId
          ? embedFailureMessage(failure)
          : 'The native app view did not mount',
        context
      )
    },
    [
      acknowledgeSandboxUiDeepLink,
      clearSandboxUiDeepLinkProcessing,
      clearSandboxUiDeepLinkLocalOwnership,
      cancelSupersededSandboxUiDeepLink,
      deferSandboxUiDeepLinkAndRestoreOrigin,
      embed,
      vm.isNavigationIntentCurrent,
    ]
  )

  React.useEffect(() => {
    const enqueue = (link: SandboxUiDeepLinkEnvelope) => {
      if (!Number.isSafeInteger(link?.id) || link.id <= 0) return
      if (sessionInvalidationRef.current) {
        sessionInvalidationQueueRevisionRef.current += 1
        return
      }
      if (link.id < sandboxUiDeepLinkMinimumIdRef.current) return
      const next = enqueuePendingSandboxUiDeepLink(
        pendingSandboxUiDeepLinksRef.current,
        link,
        activeConversationOriginRef.current,
        sandboxUiDeepLinkIdentityRef.current ?? null
      )
      setPendingSandboxUiDeepLinkState(next)
    }
    const unsubscribe = window.clerum.sandboxUi.onDeepLink(enqueue)
    const listGeneration = sandboxUiDeepLinkGenerationRef.current
    void window.clerum.sandboxUi
      .listPendingDeepLinks()
      .then(result => {
        if (listGeneration !== sandboxUiDeepLinkGenerationRef.current) return
        result.links.forEach(enqueue)
      })
      .catch(() => undefined)
    return unsubscribe
  }, [setPendingSandboxUiDeepLinkState])

  const { acknowledgeGfsDeepLink, enqueueGfsDeepLink } = useGfsDeepLinkInbox({
    vm,
    refs: gfsDeepLinkRefs,
    setPendingGfsDeepLinkState,
    setActiveGfsDeepLink,
  })

  const handleConfirmGfsDeepLink = React.useCallback(
    (linkId: number) => {
      const identity = vm.authenticatedPrincipalIdentity
      const pending = pendingGfsDeepLinksRef.current.find(
        item => item.envelope.id === linkId && item.request === null
      )
      if (
        !pending ||
        !identity ||
        !vm.isAuthenticated ||
        bootSplashLoading ||
        sessionInvalidationRef.current ||
        !gfsDeepLinkAcceptingRef.current ||
        (pending.receivedIdentity !== null && pending.receivedIdentity !== identity) ||
        processingGfsDeepLinkIdRef.current !== null ||
        activeGfsDeepLinkRef.current !== null
      ) {
        return
      }

      const request = vm.beginConfirmedGfsResourceNavigation(
        pending.envelope.id,
        pending.uri,
        gfsDeepLinkGenerationRef.current
      )
      if (!request) {
        vm.pushToast('Could not safely open the EvenDrive link. Try Open again.', 'error')
        return
      }

      setPendingGfsDeepLinkState(
        pendingGfsDeepLinksRef.current.map(item =>
          item.envelope.id === linkId ? { ...item, request } : item
        )
      )
    },
    [
      bootSplashLoading,
      setPendingGfsDeepLinkState,
      vm.authenticatedPrincipalIdentity,
      vm.beginConfirmedGfsResourceNavigation,
      vm.isAuthenticated,
      vm.pushToast,
    ]
  )

  const handleDismissGfsDeepLink = React.useCallback(
    (linkId: number) => {
      const identity = vm.authenticatedPrincipalIdentity
      const pending = pendingGfsDeepLinksRef.current.find(
        item => item.envelope.id === linkId && item.request === null
      )
      if (
        !pending ||
        !identity ||
        !vm.isAuthenticated ||
        bootSplashLoading ||
        sessionInvalidationRef.current ||
        (pending.receivedIdentity !== null && pending.receivedIdentity !== identity)
      ) {
        return
      }
      void acknowledgeGfsDeepLink(linkId)
    },
    [
      acknowledgeGfsDeepLink,
      bootSplashLoading,
      vm.authenticatedPrincipalIdentity,
      vm.isAuthenticated,
    ]
  )

  const handleGfsDeepLinkOutcome = React.useCallback(
    (id: number, outcome: 'opened' | 'terminal' | 'retryable' | 'superseded') => {
      if (processingGfsDeepLinkIdRef.current !== id) return
      const request = activeGfsDeepLinkRef.current
      if (!request || request.id !== id) return
      if (
        request.principalGeneration !== gfsDeepLinkGenerationRef.current ||
        !vm.isNavigationIntentCurrent(request.intentSequence)
      ) {
        void acknowledgeGfsDeepLink(id)
        return
      }
      if (outcome === 'retryable') return
      void acknowledgeGfsDeepLink(id)
    },
    [acknowledgeGfsDeepLink, vm.isNavigationIntentCurrent]
  )

  useSessionInvalidationReplay({
    vm,
    refs: sessionInvalidationRefs,
    sessionInvalidation,
    sessionInvalidationRetryTick,
    setSessionInvalidation,
    setSessionInvalidationReadFailed,
    setSessionInvalidationRetryTick,
    setPendingSandboxUiDeepLinkState,
    enqueueGfsDeepLink,
  })

  useGfsDeepLinkActivation({
    vm,
    refs: gfsDeepLinkRefs,
    acknowledgeGfsDeepLink,
    bootSplashLoading,
    pendingGfsDeepLinks,
    setActiveGfsDeepLink,
  })

  React.useEffect(() => {
    if (
      !canProcessSandboxUiDeepLinks(
        bootSplashLoading,
        vm.isAuthenticated,
        pendingSandboxUiDeepLinks.length
      )
    ) {
      return
    }
    const currentIdentity = vm.authenticatedPrincipalIdentity
    if (!currentIdentity) return
    let stalePending: PendingSandboxUiDeepLink | null = null
    let supersededPending: PendingSandboxUiDeepLink | null = null
    const now = Date.now()
    // Written as a loop rather than `.find()` because TypeScript's control-flow
    // analysis does not track assignments made inside a callback: `stalePending`
    // would narrow to `never` at the read below. The scan keeps `find`'s exact
    // semantics — it stops at the first eligible entry, so only stale entries
    // ahead of that entry are captured.
    let pending: PendingSandboxUiDeepLink | undefined
    for (const item of pendingSandboxUiDeepLinksRef.current) {
      if (isPendingSandboxUiDeepLinkStale(item, currentIdentity)) {
        stalePending = item
        continue
      }
      if (isPendingSandboxUiDeepLinkAwaitingConfirmation(item, currentIdentity)) continue
      const expectedIntent = sandboxUiDeepLinkIntentByIdRef.current.get(item.link.id)
      if (expectedIntent === undefined || !vm.isNavigationIntentCurrent(expectedIntent)) {
        supersededPending = item
        break
      }
      if (item.failedMessage) continue
      if (item.nextRetryAt && item.nextRetryAt > now) continue
      pending = item
      break
    }
    if (stalePending) {
      void acknowledgeSandboxUiDeepLink(stalePending.link.id)
      return
    }
    if (supersededPending) {
      if (
        isSandboxUiDeepLinkProcessingOwner(
          processingSandboxUiDeepLinkIdRef.current,
          supersededPending.link.id
        )
      ) {
        // The active transaction will observe the stale intent when its
        // awaited operation settles. Keep its exact processing turn until
        // then; acknowledging here would admit a second link into an
        // unresolved team/embed transaction.
        return
      }
      void cancelSupersededSandboxUiDeepLink(supersededPending.link.id)
      return
    }
    if (!pending || processingSandboxUiDeepLinkIdRef.current !== null) return
    const navigationIntentSequence = sandboxUiDeepLinkIntentByIdRef.current.get(pending.link.id)
    if (
      navigationIntentSequence === undefined ||
      !vm.isNavigationIntentCurrent(navigationIntentSequence)
    ) {
      void cancelSupersededSandboxUiDeepLink(pending.link.id)
      return
    }
    processingSandboxUiDeepLinkIdRef.current = pending.link.id
    const processingGeneration = sandboxUiDeepLinkGenerationRef.current

    void (async () => {
      const restoreTeamId = sandboxUiDeepLinkRestoreTeamByIdRef.current.get(pending.link.id)
      const originalTeamId = restoreTeamId ?? vm.getCurrentTeamId()
      let originNavigation =
        sandboxUiDeepLinkOriginNavigationByIdRef.current.get(pending.link.id) ??
        vm.captureWorkspaceNavigation()
      sandboxUiDeepLinkOriginNavigationByIdRef.current.set(pending.link.id, originNavigation)
      let originApp: ActiveSandboxUiApp | null
      if (sandboxUiDeepLinkOriginAppByIdRef.current.has(pending.link.id)) {
        originApp = sandboxUiDeepLinkOriginAppByIdRef.current.get(pending.link.id) ?? null
      } else {
        const originTab = activeWorkspaceTab(originNavigation.workspaceTabs)
        const candidate =
          (activeSandboxUiApp?.appRef === originTab?.app?.appRef ? activeSandboxUiApp : null) ??
          availableSandboxUiAppsRef.current.find(app => app.appRef === originTab?.app?.appRef) ??
          null
        originApp =
          originTab?.kind === 'app' && originTab.app?.appRef === candidate?.appRef
            ? candidate
            : null
        sandboxUiDeepLinkOriginAppByIdRef.current.set(pending.link.id, originApp)
      }
      let switchedTeam = Boolean(
        restoreTeamId && pending.link.teamId && restoreTeamId !== pending.link.teamId
      )
      const makeLaunchContext = (): PendingSandboxUiDeepLinkLaunch => ({
        linkId: pending.link.id,
        generation: processingGeneration,
        originalTeamId,
        linkTeamId: pending.link.teamId,
        switchedTeam,
        conversationOrigin: pending.conversationOrigin,
        originNavigation,
        originApp,
        navigationIntentSequence,
        restoreWorkspace:
          switchedTeam || sandboxUiDeepLinkClosedOriginEmbedsRef.current.has(pending.link.id),
        originEmbedClosed: sandboxUiDeepLinkClosedOriginEmbedsRef.current.has(pending.link.id),
      })
      const currentTeamId = vm.getCurrentTeamId()
      try {
        if (processingGeneration !== sandboxUiDeepLinkGenerationRef.current) return
        // A retry may resume at the origin after a rollback or remain in the
        // target team while that app is still starting. Any third team is a
        // user-owned switch and must cancel this link.
        if (
          restoreTeamId &&
          pending.retryCount &&
          currentTeamId !== restoreTeamId &&
          currentTeamId !== pending.link.teamId
        ) {
          sandboxUiDeepLinkRestoreTeamByIdRef.current.delete(pending.link.id)
          sandboxUiDeepLinkOriginNavigationByIdRef.current.delete(pending.link.id)
          sandboxUiDeepLinkOriginAppByIdRef.current.delete(pending.link.id)
          sandboxUiDeepLinkClosedOriginEmbedsRef.current.delete(pending.link.id)
          clearSandboxUiDeepLinkProcessing(pending.link.id)
          const next = failPendingSandboxUiDeepLink(
            pendingSandboxUiDeepLinksRef.current,
            pending.link.id,
            SANDBOX_UI_DEEP_LINK_MANUAL_TEAM_CHANGE_MESSAGE
          )
          setPendingSandboxUiDeepLinkState(next)
          vm.pushToast(
            `Could not open app link: ${SANDBOX_UI_DEEP_LINK_MANUAL_TEAM_CHANGE_MESSAGE}`,
            'error'
          )
          return
        }
        if (pending.link.teamId && pending.link.teamId !== currentTeamId) {
          const embedSnapshot = embed.getSnapshot()
          if (originApp || embedSnapshot.owner !== null || embedSnapshot.views.size > 0) {
            const handoff = await handOffEmbedBeforeTeamSwitch()
            if (processingGeneration !== sandboxUiDeepLinkGenerationRef.current) return
            if (!vm.isNavigationIntentCurrent(navigationIntentSequence)) {
              await cancelSupersededSandboxUiDeepLink(pending.link.id)
              return
            }
            if (handoff === 'failed') {
              vm.pushToast(
                'Could not open app link: the current app could not be safely closed.',
                'error'
              )
              markSandboxUiDeepLinkRetryableFailure(
                pending.link.id,
                SANDBOX_UI_DEEP_LINK_CLOSE_RETRY_MESSAGE
              )
              return
            }
            if (handoff === 'closed' || handoff === 'released' || handoff === 'no-owner') {
              if (handoff === 'closed') {
                sandboxUiDeepLinkClosedOriginEmbedsRef.current.add(pending.link.id)
              }
              originNavigation = vm.captureWorkspaceNavigation()
              sandboxUiDeepLinkOriginNavigationByIdRef.current.set(
                pending.link.id,
                originNavigation
              )
            }
          }
          try {
            const didSwitchTeam = await vm.handleEnsureTeamContext({
              teamId: pending.link.teamId,
              announce: true,
              navigationIntentSequence,
            })
            switchedTeam = switchedTeam || didSwitchTeam
            if (switchedTeam && originalTeamId !== pending.link.teamId) {
              sandboxUiDeepLinkRestoreTeamByIdRef.current.set(pending.link.id, originalTeamId)
            }
          } catch (error) {
            switchedTeam =
              switchedTeam ||
              (originalTeamId !== pending.link.teamId &&
                vm.getCurrentTeamId() === pending.link.teamId)
            if (switchedTeam && originalTeamId !== pending.link.teamId) {
              sandboxUiDeepLinkRestoreTeamByIdRef.current.set(pending.link.id, originalTeamId)
            }
            if (isTransientSandboxUiTeamContextError(error)) {
              const launchContext = makeLaunchContext()
              await deferSandboxUiDeepLinkAndRestoreOrigin(
                pending,
                `Could not switch to the linked team yet: ${errorMessage(
                  error
                )}. This link will retry shortly.`,
                launchContext,
                'info'
              )
              return
            }
            throw error
          }
        }
        if (processingGeneration !== sandboxUiDeepLinkGenerationRef.current) return
        if (!vm.isNavigationIntentCurrent(navigationIntentSequence)) {
          await cancelSupersededSandboxUiDeepLink(pending.link.id)
          return
        }
        const result = await window.clerum.sandboxUi.listApps()
        if (processingGeneration !== sandboxUiDeepLinkGenerationRef.current) return
        if (!vm.isNavigationIntentCurrent(navigationIntentSequence)) {
          await cancelSupersededSandboxUiDeepLink(pending.link.id)
          return
        }
        const availableApps = toActiveSandboxUiApps(result.apps)
        setAvailableSandboxUiApps(availableApps)
        const resolution = resolveSandboxUiDeepLinkApp(result.apps, pending.link.appRef)
        if (resolution.status === 'unavailable') {
          throw new Error("You don't have access to this app in the linked team")
        }
        if (resolution.status === 'starting') {
          const launchContext = makeLaunchContext()
          // Keep the target context through retries; the helper restores only
          // when defer marks the startup attempt terminal or exhausted.
          await deferSandboxUiDeepLinkAndRestoreOrigin(
            pending,
            `${resolution.label} is still starting up. This link will retry shortly.`,
            launchContext,
            'info',
            false
          )
          return
        }
        const launchId = launchSandboxUiApp(
          {
            ...resolution.app,
            ...(pending.link.path ? { routePath: pending.link.path } : {}),
          },
          pending.conversationOrigin ?? sandboxUiConversationOrigin
        )
        if (launchId === null) {
          clearSandboxUiDeepLinkProcessing(pending.link.id)
          return
        }
        // The link stays the one being processed until its launch settles, so
        // the queue moves on only after it mounted, failed or was left.
        const outcome = await awaitLaunchOutcome(launchId)
        if (outcome === null) return
        await finishSandboxUiDeepLinkLaunch(makeLaunchContext(), launchId, outcome)
      } catch (err) {
        if (
          processingGeneration !== sandboxUiDeepLinkGenerationRef.current ||
          processingSandboxUiDeepLinkIdRef.current !== pending.link.id
        ) {
          return
        }
        if (
          processingGeneration === sandboxUiDeepLinkGenerationRef.current &&
          processingSandboxUiDeepLinkIdRef.current === pending.link.id &&
          !vm.isNavigationIntentCurrent(navigationIntentSequence)
        ) {
          await cancelSupersededSandboxUiDeepLink(pending.link.id)
          return
        }
        const message = err instanceof Error ? err.message : String(err)
        vm.pushToast(`Could not open app link: ${message}`, 'error')
        if (
          processingGeneration !== sandboxUiDeepLinkGenerationRef.current ||
          processingSandboxUiDeepLinkIdRef.current !== pending.link.id
        ) {
          return
        }
        const restoreOutcome = await restoreSandboxUiDeepLinkTeam(makeLaunchContext())
        if (restoreOutcome === 'retryable') {
          markSandboxUiDeepLinkRetryableFailure(pending.link.id)
          return
        }
        await acknowledgeSandboxUiDeepLink(pending.link.id)
      }
    })().catch(error => {
      // Capture and restoration can throw outside the scheduler's inner
      // operation handler. The promise is settled here, so release only this
      // exact processing owner and leave an actionable retry state.
      if (
        processingGeneration !== sandboxUiDeepLinkGenerationRef.current ||
        processingSandboxUiDeepLinkIdRef.current !== pending.link.id
      ) {
        clearSandboxUiDeepLinkProcessing(pending.link.id)
        return
      }
      const currentPending = pendingSandboxUiDeepLinksRef.current.find(
        item => item.link.id === pending.link.id
      )
      if (!currentPending) {
        clearSandboxUiDeepLinkLocalOwnership(pending.link.id)
        return
      }
      if (currentPending.failedMessageDismissed) {
        void acknowledgeSandboxUiDeepLink(pending.link.id)
        return
      }
      if (!vm.isNavigationIntentCurrent(navigationIntentSequence)) {
        void cancelSupersededSandboxUiDeepLink(pending.link.id)
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      markSandboxUiDeepLinkRetryableFailure(
        pending.link.id,
        `App link processing stopped safely: ${message}. Confirm the active team, then retry.`
      )
    })
  }, [
    acknowledgeSandboxUiDeepLink,
    awaitLaunchOutcome,
    bootSplashLoading,
    clearSandboxUiDeepLinkProcessing,
    clearSandboxUiDeepLinkLocalOwnership,
    cancelSupersededSandboxUiDeepLink,
    deferSandboxUiDeepLinkAndRestoreOrigin,
    finishSandboxUiDeepLinkLaunch,
    handOffEmbedBeforeTeamSwitch,
    launchSandboxUiApp,
    markSandboxUiDeepLinkRetryableFailure,
    pendingSandboxUiDeepLinks,
    restoreSandboxUiDeepLinkTeam,
    sandboxUiConversationOrigin,
    sandboxUiDeepLinkRetryTick,
    vm.authenticatedPrincipalIdentity,
    vm.captureWorkspaceNavigation,
    vm.getCurrentTeamId,
    vm.handleEnsureTeamContext,
    vm.isAuthenticated,
    vm.isNavigationIntentCurrent,
    vm.navigationIntentSequence,
    vm.pushToast,
    setPendingSandboxUiDeepLinkState,
  ])

  React.useEffect(() => {
    const now = Date.now()
    const retryAt = pendingSandboxUiDeepLinks
      .map(item => (item.failedMessage ? undefined : item.nextRetryAt))
      .filter((value): value is number => typeof value === 'number' && value > now)
      .sort((left, right) => left - right)[0]
    if (!retryAt) return
    const timeoutId = window.setTimeout(() => {
      setSandboxUiDeepLinkRetryTick(value => value + 1)
    }, retryAt - now)
    return () => window.clearTimeout(timeoutId)
  }, [pendingSandboxUiDeepLinks, sandboxUiDeepLinkRetryTick])

  // Reconcile the chat sub-slice of the universal store from the vm's displayed
  // chat. Runs for the full-screen chat route AND whenever the drawer is visible,
  // so any path that moves `vm.activeChatId` — the ChatThread session list, an
  // opened notification, auto-select, resume — keeps the strip / drawer switcher
  // in sync. `reconcileWorkspaceChatTab` is idempotent (returns the same
  // reference when already aligned), so this never ping-pongs with the reveal
  // paths and never drives a chat switch itself.
  const lastChatReconciliationRef = React.useRef<{
    workspace: typeof workspaceTabs
    agentRef: string
    chatId: string | null
    title: string | undefined
    navItem: typeof vm.navItem
    drawerVisible: boolean
  } | null>(null)
  React.useEffect(() => {
    if ((vm.navItem !== DESKTOP_ROUTES.chat && !chatDrawerVisible) || !vm.selectedAgent) return
    const active = {
      agentRef: vm.selectedAgent as string,
      chatId: vm.activeChatId ?? null,
      title: findConversationEntry(
        vm.chatList,
        vm.latestChatSessions,
        vm.selectedAgent,
        vm.activeChatId
      )?.title,
    }
    const previous = lastChatReconciliationRef.current
    if (
      previous?.workspace === workspaceTabs &&
      previous.agentRef === active.agentRef &&
      previous.chatId === active.chatId &&
      previous.title === active.title &&
      previous.navItem === vm.navItem &&
      previous.drawerVisible === chatDrawerVisible
    )
      return
    const id = nextChatTabId()
    setWorkspaceTabs(state => {
      if (
        state !== workspaceTabs ||
        !vm.isNavigationIntentCurrent(vm.navigationIntentSequence) ||
        !vm.isChatProjectionCurrent(active.agentRef, active.chatId)
      ) {
        return state
      }
      const currentActive = activeWorkspaceTab(state)
      const addressedBlank =
        currentActive?.kind === 'chat' && currentActive.chat?.chatId === null
          ? currentActive
          : chatDrawerVisible
            ? state.tabs.find(
                tab =>
                  tab.id === vm.lastActiveChatTabId &&
                  tab.kind === 'chat' &&
                  tab.chat?.chatId === null
              )
            : undefined
      if (
        active.chatId === null &&
        addressedBlank?.draftOwnerId &&
        addressedBlank.chat?.agentRef != null &&
        addressedBlank.chat.agentRef !== active.agentRef
      )
        return state
      const reconciled = reconcileWorkspaceChatTab(
        state,
        active,
        id,
        ownerId =>
          hasComposerDraftForWorkspaceOwner(ownerId) || hasComposerAttachmentOwnerContent(ownerId),
        addressedBlank?.id
      )
      // Drawer mode: the active tab is the app tab. Keep the chat tab reconcile
      // created/aligned (so the switcher lists it) but DON'T let it steal the
      // active slot — activating a chat tab would flip navItem to chat and tear
      // the embed down.
      if (currentActive && currentActive.kind !== 'chat') {
        // Drawer mode: keep the app tab active. When reconcile only moved
        // `activeTabId` (so the tab list is unchanged), preserve the exact state
        // reference so this effect remains idempotent.
        const result =
          reconciled.tabs === state.tabs
            ? state
            : { tabs: reconciled.tabs, activeTabId: state.activeTabId }
        lastChatReconciliationRef.current = {
          workspace: result,
          ...active,
          navItem: vm.navItem,
          drawerVisible: chatDrawerVisible,
        }
        return result
      }
      lastChatReconciliationRef.current = {
        workspace: reconciled,
        ...active,
        navItem: vm.navItem,
        drawerVisible: chatDrawerVisible,
      }
      return reconciled
    })
  }, [
    chatDrawerVisible,
    nextChatTabId,
    setWorkspaceTabs,
    workspaceTabs,
    vm.activeChatId,
    vm.chatList,
    vm.latestChatSessions,
    vm.navItem,
    vm.navigationIntentSequence,
    vm.isNavigationIntentCurrent,
    vm.isChatProjectionCurrent,
    vm.lastActiveChatTabId,
    vm.selectedAgent,
  ])

  // Reset ephemeral UI + the workspace store when the authenticated principal
  // CHANGES (team switch / re-login), not on the initial mount — the controller
  // already seeds a fresh store there, and resetting on mount would clobber the
  // derived route before the first paint.
  const previousPrincipalIdentityRef = React.useRef<string | null | undefined>(undefined)
  React.useEffect(() => {
    const previousIdentity = previousPrincipalIdentityRef.current
    previousPrincipalIdentityRef.current = vm.authenticatedPrincipalIdentity
    if (previousIdentity === undefined) return
    setWorkspaceTabs(createWorkspaceTabsState('chat-tab-1'))
    setPluginGfsPreview(null)
    vm.clearAppsPicker()
    setComposerFocusRequestId(0)
    setGlobalSearchFocusRequestId(0)
    setNotificationOpenRequestId(0)
    setSidebarToggleRequestId(0)
    setChatLocalSearchOpen(false)
    setSandboxLocalSearchRequestId(0)
    setCommandPaletteOpen(false)
    setCommandPaletteReturnToSandbox(false)
    setSettingsShortcutsRequestId(0)
    setChatDrawerOpen(false)
    setChatSwitcherFocusRequestId(0)
  }, [vm.authenticatedPrincipalIdentity])

  const commandActiveTab = workspaceTabs.tabs.find(tab => tab.id === workspaceTabs.activeTabId)
  const desktopCommandContext = React.useMemo(
    () => ({
      tabCount: workspaceTabs.tabs.length,
      searchableContent:
        (vm.navItem === DESKTOP_ROUTES.apps && Boolean(activeSandboxUiApp)) ||
        (vm.navItem === DESKTOP_ROUTES.chat && Boolean(vm.activeChatId)),
      composerAvailable:
        // The drawer surfaces the same live composer as the full-screen chat
        // route, so `composer.focus` must be eligible there too — not only when
        // `navItem === chat`. On the chat route the active chat tab's agent gates
        // it; in the drawer it is the controller's selected agent (the app tab is
        // active, so the store's active tab is not a chat).
        (vm.navItem === DESKTOP_ROUTES.chat || chatDrawerVisible) &&
        Boolean(
          chatDrawerVisible
            ? vm.selectedAgent
            : (activeWorkspaceTab(workspaceTabs)?.chat?.agentRef ?? null)
        ) &&
        vm.hostRuntimeStatus?.degraded?.reason !== 'llm_key_missing',
      appMounted:
        vm.navItem === DESKTOP_ROUTES.apps && Boolean(activeSandboxUiApp) && sandboxUiMounted,
      applicationBusy: vm.busy,
      editorWorkAvailable: editorOwner.hasOffscreenUnresolvedWork(
        commandActiveTab?.kind === 'editor'
          ? (commandActiveTab.editor?.workspaceIncarnation ?? null)
          : null,
        commandActiveTab?.kind === 'editor'
          ? (commandActiveTab.editor?.entryIncarnation ?? null)
          : null
      ),
    }),
    [
      activeSandboxUiApp,
      chatDrawerVisible,
      commandActiveTab,
      editorOwner,
      editorOwnerRevision,
      sandboxUiMounted,
      vm.activeChatId,
      vm.busy,
      vm.hostRuntimeStatus,
      vm.navItem,
      vm.selectedAgent,
      workspaceTabs,
    ]
  )

  const isCommandEligible = React.useCallback(
    (commandId: DesktopCommandId) =>
      isDesktopCommandEligible(getDesktopCommand(commandId), desktopCommandContext),
    [desktopCommandContext]
  )

  const closeCommandPalette = React.useCallback(() => {
    const returnToSandbox = commandPaletteReturnToSandbox
    setCommandPaletteOpen(false)
    setCommandPaletteReturnToSandbox(false)
    if (returnToSandbox) {
      requestAnimationFrame(() => {
        void window.clerum.sandboxUi.focusActive().catch(() => undefined)
      })
    }
  }, [commandPaletteReturnToSandbox])

  const executeDesktopCommand = React.useCallback(
    (
      commandId: DesktopCommandId,
      origin: 'shortcut-host' | 'shortcut-sandbox' | 'palette' = 'shortcut-host'
    ) => {
      if (!vm.isAuthenticated) return
      if (origin !== 'palette' && commandPaletteOpen) {
        if (commandId === 'commands.open') closeCommandPalette()
        return
      }
      const command = getDesktopCommand(commandId)
      if (origin !== 'palette' && hasBlockingDesktopDialog()) return
      const state = vm.getWorkspaceTabs()
      if (
        !isDesktopCommandEligible(command, {
          ...desktopCommandContext,
          tabCount: state.tabs.length,
        })
      )
        return
      // Universal tab commands: activate a tab then reveal its content (chat load
      // / app relaunch / DOM route). `tabs.*` cycle over ALL tabs; `chat.*` are
      // chat-specific.
      const selectAndReveal = (update: (current: WorkspaceTabsState) => WorkspaceTabsState) => {
        const projected = update(state)
        if (projected === state) {
          vm.beginUserNavigationIntent()
          return
        }
        const projectedTab = activeWorkspaceTab(projected)
        vm.beginUserNavigationIntent()
        activateAndLaunch(
          update,
          () => revealWorkspaceTab(projectedTab, false, true),
          ACTIVE_TAB_LAUNCH
        )
      }
      if (commandId === 'commands.open') {
        closeChatLocalSearch(false)
        if (origin === 'palette') {
          setCommandPaletteOpen(false)
          setCommandPaletteReturnToSandbox(false)
        } else {
          setCommandPaletteReturnToSandbox(origin === 'shortcut-sandbox')
          setCommandPaletteOpen(true)
        }
        return
      }
      if (commandId === 'editor.unsavedEdits') {
        const current = workspaceTabsRef.current
        const active = current.tabs.find(tab => tab.id === current.activeTabId)
        const target = editorOwner.captureNextOffscreenCloseTarget(
          active?.kind === 'editor' ? (active.editor?.workspaceIncarnation ?? null) : null,
          active?.kind === 'editor' ? (active.editor?.entryIncarnation ?? null) : null
        )
        if (!target) return
        const navigationIntent = vm.navigationIntentSequence
        setCommandPaletteOpen(false)
        setCommandPaletteReturnToSandbox(false)
        requestAnimationFrame(() => {
          window.dispatchEvent(
            new CustomEvent('editor:close-resolution-requested', {
              detail: { target, navigationIntent },
            })
          )
        })
        return
      }
      if (origin === 'palette') {
        setCommandPaletteOpen(false)
        setCommandPaletteReturnToSandbox(false)
      }
      if (commandId === 'settings.shortcuts') {
        closeChatLocalSearch(false)
        setCommandPaletteOpen(false)
        vm.handleNavSelect(DESKTOP_ROUTES.settings)
        setSettingsShortcutsRequestId(value => value + 1)
        return
      }
      if (commandId === 'settings.open') {
        closeChatLocalSearch(false)
        handleSidebarNavSelect(DESKTOP_ROUTES.settings)
        return
      }
      if (commandId === 'auth.logout') {
        void vm.handleLogout()
        return
      }
      if (
        commandId === 'navigate.chat' ||
        commandId === 'navigate.apps' ||
        commandId === 'navigate.agents'
      ) {
        const route =
          commandId === 'navigate.chat'
            ? DESKTOP_ROUTES.chat
            : commandId === 'navigate.apps'
              ? DESKTOP_ROUTES.apps
              : DESKTOP_ROUTES.agents
        handleSidebarNavSelect(route)
        return
      }
      if (commandId === 'notifications.open') {
        setNotificationOpenRequestId(value => value + 1)
        return
      }
      if (
        commandId === 'navigate.plugins' ||
        commandId === 'navigate.connectors' ||
        commandId === 'navigate.files'
      ) {
        const routes = {
          'navigate.plugins': DESKTOP_ROUTES.plugins,
          'navigate.connectors': DESKTOP_ROUTES.connectors,
          'navigate.files': DESKTOP_ROUTES.files,
        } as const
        handleSidebarNavSelect(routes[commandId])
        return
      }
      if (commandId === 'sidebar.toggle') {
        setSidebarToggleRequestId(value => value + 1)
        return
      }
      if (commandId === 'app.refresh') {
        refreshActiveApp()
        return
      }
      if (commandId === 'app.backToApps') {
        handleBackToApps()
        return
      }
      if (commandId === 'chat.newTab') {
        closeChatLocalSearch(false)
        handleNewWorkspaceChatTab()
        return
      }
      if (commandId === 'chat.switcher') {
        closeChatLocalSearch(false)
        if (chatDrawerVisibleRef.current) {
          setChatSwitcherFocusRequestId(value => value + 1)
        } else {
          // Open the drawer first; the deferred-focus effect opens the switcher
          // once the switcher's column has mounted.
          pendingChatSwitcherFocusRef.current = true
          openChatDrawer()
        }
        return
      }
      if (commandId === 'chat.closeTab') {
        closeChatLocalSearch(false)
        if (state.activeTabId) handleCloseWorkspaceTab(state.activeTabId)
        return
      }
      if (command.eligibility === 'tab-index' && command.tabIndex !== undefined) {
        const tabIndex = command.tabIndex
        selectAndReveal(current => selectWorkspaceTabAt(current, tabIndex))
        return
      }
      if (commandId === 'tabs.selectLast') {
        selectAndReveal(selectLastWorkspaceTab)
        return
      }
      if (commandId === 'tabs.next' || commandId === 'tabs.previous') {
        if (state.tabs.length < 2) return
        const direction = commandId === 'tabs.next' ? 'next' : 'previous'
        selectAndReveal(current => cycleWorkspaceTab(current, direction))
        return
      }
      if (commandId === 'composer.focus') {
        closeChatLocalSearch(false)
        if (chatDrawerVisibleRef.current) {
          // In the drawer the active workspace tab is the app tab; the composer
          // belongs to the drawer's chat (selectedAgent, activeChatId). Reveal it
          // in place so focus lands on the drawer's live composer.
          if (vm.selectedAgent) {
            // A keyboard shortcut on the agent already selected is not a choice
            // to wake its host: without a chat it does not wake (sending handles
            // a cold host), and with one it reuses the open chat's switch.
            vm.handleSelectChatAgent(vm.selectedAgent, {
              ...(vm.activeChatId ? { chatId: vm.activeChatId } : {}),
              selectLatest: false,
              keepNavItem: true,
              wake: false,
            })
          }
        } else {
          activateAndLaunch(
            current => current,
            () => revealWorkspaceTab(activeWorkspaceTab(state), false),
            ACTIVE_TAB_LAUNCH
          )
        }
        setComposerFocusRequestId(value => value + 1)
        return
      }
      if (commandId === 'search.open') {
        closeChatLocalSearch(false)
        setGlobalSearchFocusRequestId(value => value + 1)
        return
      }
      if (commandId === 'search.current') {
        if (activeSandboxUiApp && sandboxUiMounted && vm.navItem === DESKTOP_ROUTES.apps) {
          closeChatLocalSearch(false)
          setSandboxLocalSearchRequestId(value => value + 1)
        } else if (vm.navItem === DESKTOP_ROUTES.chat && vm.activeChatId) {
          chatLocalSearchPreviousFocusRef.current = document.activeElement as HTMLElement | null
          setChatLocalSearchOpen(true)
        }
      }
    },
    [
      activateAndLaunch,
      activeSandboxUiApp,
      closeChatLocalSearch,
      closeCommandPalette,
      commandPaletteOpen,
      desktopCommandContext,
      handleBackToApps,
      handleCloseWorkspaceTab,
      handleNewWorkspaceChatTab,
      handleSidebarNavSelect,
      openChatDrawer,
      refreshActiveApp,
      revealWorkspaceTab,
      sandboxUiMounted,
      vm.activeChatId,
      vm.handleNavSelect,
      vm.handleLogout,
      vm.handleSelectChatAgent,
      vm.beginUserNavigationIntent,
      vm.getWorkspaceTabs,
      vm.isAuthenticated,
      vm.navItem,
      vm.selectedAgent,
    ]
  )

  React.useEffect(() => {
    if (!window.clerum.shortcuts) return undefined
    return window.clerum.shortcuts.onCommand((commandId, source) =>
      executeDesktopCommand(commandId, source === 'sandbox' ? 'shortcut-sandbox' : 'shortcut-host')
    )
  }, [executeDesktopCommand])

  const sandboxUiBoundsRefreshKey = `${sidebarCollapsed ? 'collapsed' : 'expanded'}:${
    sidebarResize.width
  }:${compactNavigation ? 'compact' : 'desktop'}:${
    appNotificationDrawerOpen ? 'notification-drawer-open' : 'notification-drawer-closed'
  }:${chatDrawerVisible ? 'chat-drawer-open' : 'chat-drawer-closed'}`

  const pendingSandboxUiConfirmation =
    findPendingSandboxUiDeepLinkAwaitingConfirmation(
      pendingSandboxUiDeepLinks,
      vm.authenticatedPrincipalIdentity
    ) ?? null
  const failedSandboxUiDeepLink = vm.authenticatedPrincipalIdentity
    ? pendingSandboxUiDeepLinks.find(item => item.failedMessage && !item.failedMessageDismissed)
    : null
  const hasConfirmedSandboxUiDeepLink = pendingSandboxUiDeepLinks.some(
    item => item.confirmedIdentity === vm.authenticatedPrincipalIdentity
  )
  const firstPendingGfsDeepLink = pendingGfsDeepLinks[0]
  const pendingGfsDeepLinkConfirmation = derivePendingGfsDeepLinkConfirmation({
    pendingSandboxUiConfirmation,
    failedSandboxUiDeepLink,
    hasConfirmedSandboxUiDeepLink,
    processingSandboxUiDeepLinkId: processingSandboxUiDeepLinkIdRef.current,
    bootSplashLoading,
    isAuthenticated: vm.isAuthenticated,
    authenticatedPrincipalIdentity: vm.authenticatedPrincipalIdentity,
    sessionInvalidation,
    gfsDeepLinkAccepting: gfsDeepLinkAcceptingRef.current,
    processingGfsDeepLinkId: processingGfsDeepLinkIdRef.current,
    activeGfsDeepLink,
    firstPendingGfsDeepLink,
  })
  const pendingSandboxUiDeepLinkRollback = vm.authenticatedPrincipalIdentity
    ? pendingSandboxUiDeepLinks.find(
        item =>
          item.link.id === processingSandboxUiDeepLinkIdRef.current &&
          item.failedMessageDismissed &&
          !isPendingSandboxUiDeepLinkStale(item, vm.authenticatedPrincipalIdentity)
      )
    : null

  const handleConfirmSandboxUiDeepLink = React.useCallback(
    (linkId: number) => {
      const identity = vm.authenticatedPrincipalIdentity
      const pending = findPendingSandboxUiDeepLinkAwaitingConfirmation(
        pendingSandboxUiDeepLinksRef.current,
        identity
      )
      if (!identity || !pending || pending.link.id !== linkId) return
      const navigationIntentSequence = vm.beginUserNavigationIntent()
      sandboxUiDeepLinkIntentByIdRef.current.set(linkId, navigationIntentSequence)
      const next = confirmPendingSandboxUiDeepLink(
        pendingSandboxUiDeepLinksRef.current,
        linkId,
        identity
      )
      setPendingSandboxUiDeepLinkState(next)
    },
    [
      setPendingSandboxUiDeepLinkState,
      vm.authenticatedPrincipalIdentity,
      vm.beginUserNavigationIntent,
    ]
  )

  const handleDismissSandboxUiDeepLink = React.useCallback(
    (linkId: number) => {
      const identity = vm.authenticatedPrincipalIdentity
      const pending = findPendingSandboxUiDeepLinkAwaitingConfirmation(
        pendingSandboxUiDeepLinksRef.current,
        identity
      )
      if (!pending || pending.link.id !== linkId) return
      void acknowledgeSandboxUiDeepLink(linkId)
    },
    [acknowledgeSandboxUiDeepLink, vm.authenticatedPrincipalIdentity]
  )

  const handleRetryFailedSandboxUiDeepLink = React.useCallback(
    (linkId: number) => {
      const pending = pendingSandboxUiDeepLinksRef.current.find(
        item => item.link.id === linkId && item.failedMessage && !item.failedMessageDismissed
      )
      if (!pending) return
      const navigationIntentSequence = sandboxUiDeepLinkIntentByIdRef.current.get(linkId)
      if (
        navigationIntentSequence === undefined ||
        !vm.isNavigationIntentCurrent(navigationIntentSequence)
      ) {
        void cancelSupersededSandboxUiDeepLink(linkId)
        return
      }
      const next = resetPendingSandboxUiDeepLinkFailure(
        pendingSandboxUiDeepLinksRef.current,
        linkId
      )
      setPendingSandboxUiDeepLinkState(next)
      setSandboxUiDeepLinkRetryTick(value => value + 1)
    },
    [
      cancelSupersededSandboxUiDeepLink,
      setPendingSandboxUiDeepLinkState,
      vm.isNavigationIntentCurrent,
    ]
  )

  const handleDismissFailedSandboxUiDeepLink = React.useCallback(
    (linkId: number) => {
      const pending = pendingSandboxUiDeepLinksRef.current.find(
        item => item.link.id === linkId && item.failedMessage && !item.failedMessageDismissed
      )
      if (!pending) return
      if (processingSandboxUiDeepLinkIdRef.current === linkId) {
        setPendingSandboxUiDeepLinkState(
          dismissPendingSandboxUiDeepLinkFailure(pendingSandboxUiDeepLinksRef.current, linkId)
        )
        return
      }
      void acknowledgeSandboxUiDeepLink(linkId)
    },
    [acknowledgeSandboxUiDeepLink, setPendingSandboxUiDeepLinkState]
  )

  const sandboxUiDeepLinkDialog = pendingSandboxUiConfirmation ? (
    <ConfirmDialog
      title="Open app link?"
      body={<p>Open {pendingSandboxUiConfirmation.link.appRef} in this desktop session.</p>}
      cancelLabel="Dismiss"
      confirmLabel="Open"
      onCancel={() => handleDismissSandboxUiDeepLink(pendingSandboxUiConfirmation.link.id)}
      onConfirm={() => handleConfirmSandboxUiDeepLink(pendingSandboxUiConfirmation.link.id)}
      tone="primary"
    />
  ) : failedSandboxUiDeepLink ? (
    <ConfirmDialog
      title="App link could not be opened"
      body={
        <p>
          {failedSandboxUiDeepLink.failedMessage ||
            'The app link could not be opened in the native view.'}
        </p>
      }
      cancelLabel="Dismiss"
      confirmLabel="Retry"
      onCancel={() => handleDismissFailedSandboxUiDeepLink(failedSandboxUiDeepLink.link.id)}
      onConfirm={() => handleRetryFailedSandboxUiDeepLink(failedSandboxUiDeepLink.link.id)}
      tone="primary"
    />
  ) : null
  const gfsDeepLinkDialog = pendingGfsDeepLinkConfirmation ? (
    <ConfirmDialog
      title="Open EvenDrive link?"
      body={<p>Open this EvenDrive file or folder in the current desktop session.</p>}
      cancelLabel="Dismiss"
      confirmLabel="Open"
      onCancel={() => handleDismissGfsDeepLink(pendingGfsDeepLinkConfirmation.envelope.id)}
      onConfirm={() => handleConfirmGfsDeepLink(pendingGfsDeepLinkConfirmation.envelope.id)}
      tone="primary"
    />
  ) : null

  const authValue = React.useMemo(
    () => ({
      booting: vm.booting,
      busy: vm.busy,
      statusText: vm.statusText,
      statusTone: vm.statusTone,
      isAuthenticated: vm.isAuthenticated,
      sessionGeneration: vm.sessionGeneration,
      presentationLifetimeId: vm.presentationLifetimeId,
      me: vm.me,
      email: vm.email,
      password: vm.password,
      desktopSetupAuthorizationToken: vm.desktopSetupAuthorizationToken,
      desktopSetupStarted: vm.desktopSetupStarted,
      desktopEnvironmentSetupComplete: vm.desktopEnvironmentSetupComplete,
      runtimeConfigSetupName: vm.runtimeConfigSetupName,
      runtimeConfigSetupExternalRestApiBaseUrl: vm.runtimeConfigSetupExternalRestApiBaseUrl,
      runtimeConfigSetupRpcProxyBaseUrl: vm.runtimeConfigSetupRpcProxyBaseUrl,
      authTransitioning: vm.authTransitioning,
      runtimeConfigState: vm.runtimeConfigState,
      desktopReleaseStatus: vm.desktopReleaseStatus,
      pendingDesktopEnvironmentSetup: vm.pendingDesktopEnvironmentSetup,
      backendSwitchHint: vm.backendSwitchHint,
      runtimeConfigMissing: vm.runtimeConfigMissing,
      showRuntimeConfigSelector: vm.showRuntimeConfigSelector,
      dependencyHealth: vm.dependencyHealth,
      hasDependencyOutage: vm.hasDependencyOutage,
      loginScreen: vm.loginScreen,
      browserSignIn: vm.browserSignIn,
      refreshLoginMethods: vm.refreshLoginMethods,
      setBooting: vm.setBooting,
      setEmail: vm.setEmail,
      setPassword: vm.setPassword,
      setDesktopSetupAuthorizationToken: vm.setDesktopSetupAuthorizationToken,
      setDesktopEnvironmentSetupComplete: vm.setDesktopEnvironmentSetupComplete,
      setPendingDesktopEnvironmentSetup: vm.setPendingDesktopEnvironmentSetup,
      setRuntimeConfigSetupName: vm.setRuntimeConfigSetupName,
      setRuntimeConfigSetupExternalRestApiBaseUrl: vm.setRuntimeConfigSetupExternalRestApiBaseUrl,
      setRuntimeConfigSetupRpcProxyBaseUrl: vm.setRuntimeConfigSetupRpcProxyBaseUrl,
      setStatus: vm.setStatus,
      loadSession: vm.loadSession,
      handlePasswordLogin: vm.handlePasswordLogin,
      handleSwitchLoginBackend: vm.handleSwitchLoginBackend,
      handleStartDesktopSetup: vm.handleStartDesktopSetup,
      handleCompleteDesktopSetup: vm.handleCompleteDesktopSetup,
      handleSaveRuntimeConfig: vm.handleSaveRuntimeConfig,
      handleDeleteRuntimeConfig: vm.handleDeleteRuntimeConfig,
      handleSelectRuntimeConfig: vm.handleSelectRuntimeConfig,
      handleClearRuntimeConfigSelection: vm.handleClearRuntimeConfigSelection,
      handleCancelDesktopEnvironmentSetup: vm.handleCancelDesktopEnvironmentSetup,
      handleConfirmDesktopEnvironmentSetup: vm.handleConfirmDesktopEnvironmentSetup,
      handleOpenDesktopRelease: vm.handleOpenDesktopRelease,
      handleLogout: vm.handleLogout,
      handleStartBrowserSignIn: vm.handleStartBrowserSignIn,
      handleCancelBrowserSignIn: vm.handleCancelBrowserSignIn,
    }),
    [
      vm.authTransitioning,
      vm.backendSwitchHint,
      vm.booting,
      vm.browserSignIn,
      vm.busy,
      vm.dependencyHealth,
      vm.desktopEnvironmentSetupComplete,
      vm.desktopReleaseStatus,
      vm.desktopSetupAuthorizationToken,
      vm.desktopSetupStarted,
      vm.email,
      vm.handleCancelDesktopEnvironmentSetup,
      vm.handleCompleteDesktopSetup,
      vm.handleConfirmDesktopEnvironmentSetup,
      vm.handleDeleteRuntimeConfig,
      vm.handleClearRuntimeConfigSelection,
      vm.handleCancelBrowserSignIn,
      vm.handleLogout,
      vm.handleOpenDesktopRelease,
      vm.handlePasswordLogin,
      vm.handleSwitchLoginBackend,
      vm.handleSaveRuntimeConfig,
      vm.handleSelectRuntimeConfig,
      vm.handleStartBrowserSignIn,
      vm.handleStartDesktopSetup,
      vm.hasDependencyOutage,
      vm.isAuthenticated,
      vm.sessionGeneration,
      vm.presentationLifetimeId,
      vm.loadSession,
      vm.loginScreen,
      vm.me,
      vm.password,
      vm.pendingDesktopEnvironmentSetup,
      vm.refreshLoginMethods,
      vm.runtimeConfigMissing,
      vm.runtimeConfigSetupExternalRestApiBaseUrl,
      vm.runtimeConfigSetupName,
      vm.runtimeConfigSetupRpcProxyBaseUrl,
      vm.runtimeConfigState,
      vm.setBooting,
      vm.setDesktopSetupAuthorizationToken,
      vm.setDesktopEnvironmentSetupComplete,
      vm.setEmail,
      vm.setPassword,
      vm.setPendingDesktopEnvironmentSetup,
      vm.setRuntimeConfigSetupExternalRestApiBaseUrl,
      vm.setRuntimeConfigSetupName,
      vm.setRuntimeConfigSetupRpcProxyBaseUrl,
      vm.setStatus,
      vm.showRuntimeConfigSelector,
      vm.statusText,
      vm.statusTone,
    ]
  )

  const chatLinkActivation = React.useMemo(
    () =>
      createChatLinkActivation({
        beginUserNavigationIntent: vm.beginUserNavigationIntent,
        isNavigationIntentCurrent: vm.isNavigationIntentCurrent,
        openPreviewSection: vm.openPreviewSection,
        openFilesSection: vm.openFilesSection,
        pushToast: vm.pushToast,
        // Read the bridge per click: it is installed by preload and may be absent in tests.
        resolveForNavigation: uri => window.clerum.gfs.resolveForNavigation(uri),
        openUrl: url => window.clerum.app.openUrl(url),
      }),
    [
      vm.beginUserNavigationIntent,
      vm.isNavigationIntentCurrent,
      vm.openFilesSection,
      vm.openPreviewSection,
      vm.pushToast,
    ]
  )

  const navValue = React.useMemo(
    () => ({
      navItem: vm.navItem,
      selectedAgent: vm.selectedAgent,
      selectedAgentRoute: vm.selectedAgentRoute,
      handleNavSelect: vm.handleNavSelect,
      handleOpenAgentWorkspace: vm.handleOpenAgentWorkspace,
      handleSelectChatAgent: handleSelectChatAgentWithTabs,
      handleBackToAgents: vm.handleBackToAgents,
      // The wrapper, not vm.openSessionsSection: entering the list must also drop
      // the drawer intent and the app conversation origin.
      openSessionsSection: handleOpenSessionsSection,
    }),
    [
      vm.handleBackToAgents,
      vm.handleNavSelect,
      vm.handleOpenAgentWorkspace,
      handleOpenSessionsSection,
      handleSelectChatAgentWithTabs,
      vm.navItem,
      vm.selectedAgent,
      vm.selectedAgentRoute,
    ]
  )

  const notifValue = React.useMemo(
    () => ({
      notifications: vm.notifications.filter(
        notification => !vm.isHostAccessBlocked(notification.agentName)
      ),
      unreadNotificationCount: vm.notifications.filter(
        notification => !vm.isHostAccessBlocked(notification.agentName) && !notification.read
      ).length,
      notificationActionById: vm.notificationActionById,
      pendingApprovals: vm.pendingApprovals,
      pendingApprovalsLoading: vm.pendingApprovalsLoading,
      pendingApprovalActionId: vm.pendingApprovalActionId,
      toasts: vm.toasts,
      markNotificationsRead: vm.markNotificationsRead,
      clearNotifications: vm.clearNotifications,
      removeNotification: vm.removeNotification,
      resolveApprovalNotification: vm.resolveApprovalNotification,
      decideApproval: vm.decideApproval,
      handleOpenNotification: handleOpenNotificationInDrawer,
      handleApproveNotification: vm.handleApproveNotification,
      handleDenyNotification: vm.handleDenyNotification,
      handleRefreshPendingApprovals: vm.handleRefreshPendingApprovals,
      handleDecidePendingApproval: vm.handleDecidePendingApproval,
      pushToast: vm.pushToast,
    }),
    [
      vm.clearNotifications,
      vm.decideApproval,
      vm.handleApproveNotification,
      vm.handleDecidePendingApproval,
      vm.handleDenyNotification,
      handleOpenNotificationInDrawer,
      vm.handleRefreshPendingApprovals,
      vm.markNotificationsRead,
      vm.notificationActionById,
      vm.notifications,
      vm.isHostAccessBlocked,
      vm.hostAuthorityRevision,
      vm.pendingApprovalActionId,
      vm.pendingApprovals,
      vm.pendingApprovalsLoading,
      vm.pushToast,
      vm.removeNotification,
      vm.resolveApprovalNotification,
      vm.toasts,
    ]
  )

  const agentActivityValue = React.useMemo(
    () => ({
      agentLastActiveByAgent: vm.agentLastActiveByAgent,
      selectedAgentActivitySummary: vm.selectedAgentActivitySummary,
    }),
    [vm.agentLastActiveByAgent, vm.selectedAgentActivitySummary]
  )

  // AgentChatContext was split into four cohesive contexts so a change to one
  // slice only re-renders its consumers. Each value memo lists only its own
  // fields, so e.g. a streaming progress tick (thread state) never re-renders the
  // composer/sidebar/workspace/fleet board. The actions value wraps every handler
  // in a stable callback, so it never changes identity — action-only consumers
  // (FleetBoard) stay inert even when a handler's closure deps change.
  const agentChatActionsValue = useAgentChatActionsValue(vm)

  const chatListValue = React.useMemo(
    () => ({
      activeChatId: vm.activeChatId,
      chatList: vm.chatList,
      chatListLoading: vm.chatListLoading,
      chatListMoreLoading: vm.chatListMoreLoading,
      chatListHasMoreRemoteSessions: vm.chatListHasMoreRemoteSessions,
      latestChatSessions: vm.latestChatSessions,
      latestChatSessionsLoading: vm.latestChatSessionsLoading,
      loadMoreChatSessions: vm.loadMoreChatSessions,
      sessionStateByChatId: vm.sessionStateByChatId,
      sessionStateByChatKey: vm.sessionStateByChatKey,
    }),
    [
      vm.activeChatId,
      vm.chatList,
      vm.chatListLoading,
      vm.chatListMoreLoading,
      vm.chatListHasMoreRemoteSessions,
      vm.latestChatSessions,
      vm.latestChatSessionsLoading,
      vm.loadMoreChatSessions,
      vm.sessionStateByChatId,
      vm.sessionStateByChatKey,
    ]
  )

  // Stable focus-request bumper shared through ChatComposerStateContext: the
  // composer focuses (and scrolls) itself when the id increments (TASK-42).
  const requestComposerFocus = React.useCallback(() => {
    setComposerFocusRequestId(value => value + 1)
  }, [])

  const activeWorkspaceTabForComposer = activeWorkspaceTab(workspaceTabs)
  const drawerComposerTab = chatDrawerVisible
    ? (workspaceTabs.tabs.find(
        tab =>
          tab.id === vm.lastActiveChatTabId &&
          tab.kind === 'chat' &&
          (tab.chat?.agentRef ?? null) === vm.selectedAgent &&
          (tab.chat?.chatId ?? null) === (vm.activeChatId ?? null)
      ) ??
      workspaceTabs.tabs.find(
        tab =>
          tab.kind === 'chat' &&
          (tab.chat?.agentRef ?? null) === vm.selectedAgent &&
          (tab.chat?.chatId ?? null) === (vm.activeChatId ?? null)
      ))
    : undefined
  const composerWorkspaceChatTabId = chatDrawerVisible
    ? (drawerComposerTab?.id ?? null)
    : activeWorkspaceTabForComposer?.kind === 'chat'
      ? activeWorkspaceTabForComposer.id
      : null
  const composerDraftOwnerId = chatDrawerVisible
    ? drawerComposerTab?.draftOwnerId &&
      (drawerComposerTab.chat?.chatId == null ||
        isComposerDraftOwnerAttachmentLive(drawerComposerTab.draftOwnerId))
      ? drawerComposerTab.draftOwnerId
      : null
    : activeWorkspaceTabForComposer?.kind === 'chat' &&
        activeWorkspaceTabForComposer.draftOwnerId &&
        (activeWorkspaceTabForComposer.chat?.chatId == null ||
          isComposerDraftOwnerAttachmentLive(activeWorkspaceTabForComposer.draftOwnerId))
      ? activeWorkspaceTabForComposer.draftOwnerId
      : null
  const chatComposerStateValue = React.useMemo(
    () => ({
      activeChatId: vm.activeChatId,
      workspaceChatTabId: composerWorkspaceChatTabId,
      composerDraftOwnerId,
      composerAttachmentOwnerKey: vm.composerAttachmentOwnerKey,
      requiresWorkspaceDraftOwner:
        !vm.activeChatId && (vm.navItem === DESKTOP_ROUTES.chat || chatDrawerVisible),
      composerImageAttachments: vm.composerImageAttachments,
      composerFileAttachments: vm.composerFileAttachments,
      composerFileRefusals: vm.composerFileRefusals,
      composerReferenceAttachments: vm.composerReferenceAttachments,
      agentSending: vm.agentSending,
      agentError: vm.agentError,
      failedAgentSend: vm.failedAgentSend,
      activeMessageCount: vm.activeMessages.length,
      composerFocusRequestId,
      requestComposerFocus,
    }),
    [
      vm.activeChatId,
      composerWorkspaceChatTabId,
      composerDraftOwnerId,
      vm.composerAttachmentOwnerKey,
      vm.navItem,
      chatDrawerVisible,
      vm.composerImageAttachments,
      vm.composerFileAttachments,
      vm.composerFileRefusals,
      vm.composerReferenceAttachments,
      vm.agentSending,
      vm.agentError,
      vm.failedAgentSend,
      vm.activeMessages.length,
      composerFocusRequestId,
      requestComposerFocus,
    ]
  )

  const chatPresentationLifetime = presentationLifetimeFor(document)
  const chatPresentationIdentity = React.useSyncExternalStore(
    chatPresentationLifetime.subscribe,
    chatPresentationLifetime.current,
    chatPresentationLifetime.current
  )
  const chatPresentationRevision = vm.chatPresentationRevision
  const isChatPresentationCurrent = vm.isChatPresentationCurrent
  const semanticChatId = vm.activeChatId
  const semanticAgent = vm.selectedAgent
  const semanticScope = vm.artifactPresentationScope
  const semanticScopeRevision = vm.artifactPresentationRevision
  const checkSemanticScope = vm.isArtifactPresentationScopeCurrent
  const chatHostEpoch =
    vm.selectedAgent && vm.getHostAuthorityEpoch ? vm.getHostAuthorityEpoch(vm.selectedAgent) : null
  const chatSemanticOwner = React.useMemo(
    () =>
      new ChatSemanticFailureOwner(() =>
        Boolean(
          chatPresentationIdentity &&
          chatPresentationLifetime.current() === chatPresentationIdentity &&
          semanticAgent &&
          semanticScope !== undefined &&
          semanticScopeRevision !== undefined &&
          chatHostEpoch !== null &&
          isChatPresentationCurrent?.(semanticChatId, semanticAgent, chatPresentationRevision) &&
          checkSemanticScope?.(semanticScope, semanticScopeRevision, semanticAgent, chatHostEpoch)
        )
      ),
    [
      chatPresentationIdentity,
      chatPresentationLifetime,
      semanticAgent,
      semanticChatId,
      semanticScope,
      semanticScopeRevision,
      checkSemanticScope,
      chatHostEpoch,
      chatPresentationRevision,
      isChatPresentationCurrent,
    ]
  )
  const chatSemanticStage = React.useMemo(
    () => chatSemanticOwner.stage(vm.activeMessages, vm.chatMessagesLoading),
    [chatSemanticOwner, vm.activeMessages, vm.chatMessagesLoading]
  )
  React.useLayoutEffect(() => {
    chatSemanticOwner.commit(chatSemanticStage)
  }, [chatSemanticOwner, chatSemanticStage])
  const chatSemanticModels = chatSemanticStage.models

  const chatThreadStateValue = React.useMemo(
    () => ({
      activeChatId: vm.activeChatId,
      activeMessages: vm.activeMessages,
      groupedMessages: vm.groupedMessages,
      chatMessagesLoading: vm.chatMessagesLoading,
      hasOlderMessages: vm.hasOlderMessages,
      olderMessagesLoading: vm.olderMessagesLoading,
      handleLoadOlderMessages: vm.handleLoadOlderMessages,
      activityByMessageId: vm.activityByMessageId,
      progressByMessageId: vm.progressByMessageId,
      localSearchQuery: chatLocalSearchOpen ? chatLocalSearchState.query : '',
      localSearchCurrentMatch: chatLocalSearchOpen ? chatLocalSearchState.currentMatch : null,
      artifactPresentationScope: vm.artifactPresentationScope,
      artifactPresentationRevision: vm.artifactPresentationRevision,
      hostAuthorityRevision: vm.hostAuthorityRevision,
      getHostAuthorityEpoch: vm.getHostAuthorityEpoch,
      isArtifactPresentationScopeCurrent: vm.isArtifactPresentationScopeCurrent,
      chatPresentationRevision,
      isChatPresentationCurrent,
      semanticFailuresByMessageId: chatSemanticStage.failures,
      canShowSemanticFailure: (messageId: string, source: string) =>
        chatSemanticOwner.mayPresent(chatSemanticStage, messageId, source),
      semanticModelsByMessageId: new Map(
        chatSemanticModels.map(model => [model.messageId, model] as const)
      ),
    }),
    [
      vm.activeChatId,
      vm.activeMessages,
      vm.groupedMessages,
      vm.chatMessagesLoading,
      vm.hasOlderMessages,
      vm.olderMessagesLoading,
      vm.handleLoadOlderMessages,
      vm.activityByMessageId,
      vm.progressByMessageId,
      vm.artifactPresentationScope,
      vm.artifactPresentationRevision,
      vm.hostAuthorityRevision,
      vm.getHostAuthorityEpoch,
      vm.isArtifactPresentationScopeCurrent,
      chatPresentationRevision,
      isChatPresentationCurrent,
      chatSemanticOwner,
      chatSemanticStage,
      chatLocalSearchOpen,
      chatLocalSearchState,
      chatSemanticModels,
    ]
  )

  const mcpRuntimeValue = React.useMemo(
    () => ({
      hostRuntimeStatus: vm.hostRuntimeStatus,
      hostRuntimeLoading: vm.hostRuntimeLoading,
      hostRuntimeError: vm.hostRuntimeError,
      hostRuntimeLastUpdatedAt: vm.hostRuntimeLastUpdatedAt,
      hostRuntimeIsStale: vm.hostRuntimeIsStale,
      activeLlmModel: vm.activeLlmModel,
      activeLlmProvider: vm.activeLlmProvider,
      mcpHealthRefreshing: vm.mcpHealthRefreshing,
      handleRefreshMcpHealth: vm.handleRefreshMcpHealth,
      cancelTask: vm.cancelTask,
    }),
    [
      vm.activeLlmModel,
      vm.activeLlmProvider,
      vm.cancelTask,
      vm.handleRefreshMcpHealth,
      vm.hostRuntimeError,
      vm.hostRuntimeIsStale,
      vm.hostRuntimeLastUpdatedAt,
      vm.hostRuntimeLoading,
      vm.hostRuntimeStatus,
      vm.mcpHealthRefreshing,
    ]
  )

  const desktopStateValue = React.useMemo(
    () => ({
      desktopStatus: vm.desktopStatus,
      desktopError: vm.desktopError,
      desktopAvailable: vm.desktopAvailable,
      handleOpenDesktop: vm.handleOpenDesktop,
    }),
    [vm.desktopAvailable, vm.desktopError, vm.desktopStatus, vm.handleOpenDesktop]
  )

  const workspaceActionsValue = React.useMemo(
    () => ({
      handleRefreshWorkspaceData: vm.handleRefreshWorkspaceData,
    }),
    [vm.handleRefreshWorkspaceData]
  )
  const environmentSetupSuccessDialog = vm.desktopEnvironmentSetupComplete ? (
    <ConfirmDialog
      title="Environment saved"
      body={<p>The desktop environment is ready to use from the login selector.</p>}
      cancelLabel="Close"
      confirmLabel="OK"
      onCancel={() => vm.setDesktopEnvironmentSetupComplete(false)}
      onConfirm={() => vm.setDesktopEnvironmentSetupComplete(false)}
      tone="primary"
    />
  ) : null
  const pendingEnvironmentHost = vm.pendingDesktopEnvironmentSetup
    ? (() => {
        try {
          return new URL(vm.pendingDesktopEnvironmentSetup.externalRestApiBaseUrl).host
        } catch {
          return vm.pendingDesktopEnvironmentSetup.externalRestApiBaseUrl
        }
      })()
    : ''
  const pendingSwitchTargetHost = vm.pendingDesktopEnvironmentSwitchConfirmation
    ? (() => {
        try {
          return new URL(
            vm.pendingDesktopEnvironmentSwitchConfirmation.targetExternalRestApiBaseUrl
          ).host
        } catch {
          return vm.pendingDesktopEnvironmentSwitchConfirmation.targetExternalRestApiBaseUrl
        }
      })()
    : ''
  const pendingSwitchCurrentHost = vm.pendingDesktopEnvironmentSwitchConfirmation
    ? (() => {
        try {
          return new URL(
            vm.pendingDesktopEnvironmentSwitchConfirmation.activeExternalRestApiBaseUrl
          ).host
        } catch {
          return vm.pendingDesktopEnvironmentSwitchConfirmation.activeExternalRestApiBaseUrl
        }
      })()
    : ''
  const environmentSwitchConfirmationDialog = vm.pendingDesktopEnvironmentSwitchConfirmation ? (
    <ConfirmDialog
      title="Switch desktop environment?"
      body={
        <>
          <p>
            You are signed in to the REST API host{' '}
            <strong>{pendingSwitchCurrentHost || 'unknown'}</strong>. The Profile UI link requests
            the REST API host <strong>{pendingSwitchTargetHost || 'unknown'}</strong>. Switching
            will sign you out and interrupt activity in the current environment.
          </p>
          <p className="muted">
            Profile link label (unverified):{' '}
            {formatLinkProvidedEnvironmentName(
              vm.pendingDesktopEnvironmentSwitchConfirmation.targetEnvironmentName
            )}
          </p>
          {vm.pendingDesktopEnvironmentSwitchConfirmation.activeExternalRestApiBaseUrl ? (
            <p className="auth-environment-confirm-url">
              Current REST API:{' '}
              {vm.pendingDesktopEnvironmentSwitchConfirmation.activeExternalRestApiBaseUrl}
            </p>
          ) : null}
          <p>Continue only if you trust this External REST API host:</p>
          <p className="auth-environment-confirm-url">
            {vm.pendingDesktopEnvironmentSwitchConfirmation.targetExternalRestApiBaseUrl}
          </p>
          {pendingSwitchTargetHost ? (
            <p className="muted">Host: {pendingSwitchTargetHost}</p>
          ) : null}
        </>
      }
      cancelLabel="Stay signed in"
      confirmLabel="Sign out and switch"
      onCancel={vm.handleCancelDesktopEnvironmentSwitchConfirmation}
      onConfirm={vm.handleConfirmDesktopEnvironmentSwitchConfirmation}
      tone="danger"
    />
  ) : null
  const environmentSetupConfirmationDialog = vm.pendingDesktopEnvironmentSetup ? (
    <ConfirmDialog
      title="Add desktop environment?"
      body={
        <>
          <p>Review this External REST API host. Continue only if you trust it.</p>
          {pendingEnvironmentHost ? (
            <p>
              Host: <strong>{pendingEnvironmentHost}</strong>
            </p>
          ) : null}
          <p className="muted">
            Profile link label (unverified):{' '}
            {formatLinkProvidedEnvironmentName(
              vm.pendingDesktopEnvironmentSetup.appName || 'Evenfire'
            )}
          </p>
          <p className="auth-environment-confirm-url">
            {vm.pendingDesktopEnvironmentSetup.externalRestApiBaseUrl}
          </p>
        </>
      }
      cancelLabel="Cancel"
      confirmLabel="Add environment"
      onCancel={vm.handleCancelDesktopEnvironmentSetup}
      onConfirm={() => void vm.handleConfirmDesktopEnvironmentSetup()}
      tone="primary"
    />
  ) : null
  // The drawer switcher is chat-only: the chat sub-slice of the universal store.
  // Its "current" chat is the controller's (selectedAgent, activeChatId) — NOT
  // the store's active tab, which is the app tab while the drawer is open.
  const chatWorkspaceTabs = React.useMemo(
    () => visibleWorkspaceTabs.filter((tab): tab is WorkspaceTab => tab.kind === 'chat'),
    [visibleWorkspaceTabs]
  )
  const drawerActiveChatTabId =
    chatWorkspaceTabs.find(
      tab =>
        tab.id === vm.lastActiveChatTabId &&
        (tab.chat?.agentRef ?? null) === vm.selectedAgent &&
        (tab.chat?.chatId ?? null) === (vm.activeChatId ?? null)
    )?.id ??
    chatWorkspaceTabs.find(
      tab =>
        (tab.chat?.agentRef ?? null) === vm.selectedAgent &&
        (tab.chat?.chatId ?? null) === (vm.activeChatId ?? null)
    )?.id ??
    null

  const desktopUpdateRequiredDialog =
    vm.isAuthenticated && vm.desktopReleaseStatus?.updateRequired ? (
      <DesktopUpdateRequiredDialog
        currentVersion={vm.desktopReleaseStatus.currentVersion}
        latestVersion={vm.desktopReleaseStatus.latestVersion}
        onDownload={vm.handleOpenDesktopRelease}
      />
    ) : null
  const appRootOverlayOpen = Boolean(
    desktopUpdateRequiredDialog ||
    environmentSetupConfirmationDialog ||
    environmentSwitchConfirmationDialog ||
    environmentSetupSuccessDialog ||
    pluginConsentPrompt ||
    pluginGfsPreview
  )

  return (
    <AuthContext.Provider value={authValue}>
      <div
        className="app-frame"
        data-sidebar-collapsed={sidebarCollapsed || undefined}
        style={
          {
            '--sidebar-width': compactNavigation
              ? '0px'
              : `${sidebarCollapsed ? 74 : sidebarResize.width}px`,
          } as React.CSSProperties
        }
      >
        <WindowTitleBar actionsRef={setTitlebarActionsRoot} leadingRef={setTitlebarLeadingRoot} />
        <div className="app-root" inert={bootSplashLoading || undefined}>
          {vm.isAuthenticated ? (
            <NavigationContext.Provider value={navValue}>
              <ShellOverlayProvider value={shellOverlayValue}>
                <ChatLinkActivationContext.Provider value={chatLinkActivation}>
                  <NotificationsContext.Provider value={notifValue}>
                    <WorkspaceActionsProvider value={workspaceActionsValue}>
                      <AgentActivityProvider value={agentActivityValue}>
                        <AgentChatProviders
                          actions={agentChatActionsValue}
                          chatList={chatListValue}
                          composerState={chatComposerStateValue}
                          threadState={chatThreadStateValue}
                        >
                          <HostWakeProvider store={vm.hostWakeStore}>
                            <McpRuntimeProvider value={mcpRuntimeValue}>
                              <DesktopStateProvider value={desktopStateValue}>
                                <GfsDragSessionProvider>
                                  <GfsActionHost
                                    pushToast={vm.pushToast}
                                    refreshFilesLocation={refreshFilesLocation}
                                    onActionOpenChange={gfsActionOverlay.onActionOpenChange}
                                  >
                                    <main className="app-shell">
                                      <SidebarNav
                                        navItem={vm.navItem}
                                        activeSandboxUiApp={activeSandboxUiApp}
                                        availableSandboxUiApps={availableSandboxUiApps}
                                        collapsed={sidebarCollapsed}
                                        compactMode={compactNavigation}
                                        compactMenuOpen={compactSidebarOpen}
                                        onCompactMenuOpenChange={handleCompactSidebarOpenChange}
                                        resize={sidebarResize}
                                        onCollapsedChange={handleSidebarCollapsedChange}
                                        onGfsMenuOpenChange={gfsActionOverlay.onGfsMenuOpenChange}
                                        onNewChat={handleNewWorkspaceChatTab}
                                        onOpenSandboxUiApp={handleOpenSandboxUiApp}
                                        onSettingsMenuOpenChange={setSidebarSettingsMenuOpen}
                                        onSelect={handleSidebarNavSelect}
                                        onShowAllSessions={handleShowAllSessions}
                                        onOpenFilesSection={vm.openFilesSection}
                                        onOpenPreviewSection={vm.openPreviewSection}
                                        onEditFile={handleEditGfsResource}
                                        onVisibleExpandedFoldersChange={setSidebarWatchedFolderUris}
                                        pushToast={vm.pushToast}
                                        toggleRequestId={sidebarToggleRequestId}
                                      />
                                      <section
                                        className="workspace-layout"
                                        inert={compactSidebarOpen || undefined}
                                      >
                                        <section
                                          ref={contentPanelRef}
                                          className={`content-panel glass-card${
                                            isAgentChatView ? ' content-panel--agent-chat' : ''
                                          }${vm.navItem === DESKTOP_ROUTES.settings ? ' content-panel--settings' : ''} content-panel--titlebar-actions${
                                            appNotificationDrawerOpen
                                              ? ' content-panel--app-notification-drawer-open'
                                              : ''
                                          }${chatDrawerVisible ? ' content-panel--chat-drawer-open' : ''}`}
                                          style={
                                            chatDrawerVisible
                                              ? // Only `--chat-drawer-width` lives here now: it feeds the
                                                // universal tab-area gutter (`--app-header-utilities-width`).
                                                // The rail's top/width are published by the RightRailShell
                                                // itself (`--rail-*`), not inherited from the panel.
                                                {
                                                  '--chat-drawer-width': `${chatDrawerResize.width}px`,
                                                }
                                              : undefined
                                          }
                                        >
                                          {/* Every route mounts the command-center header in the
                                    window title bar via the same portal — the search
                                    pill and notification bell live in the title bar on
                                    all routes, never floating inline over the panel. */}
                                          <TitlebarActionsPortal container={titlebarLeadingRoot}>
                                            <CompactNavigationToggle
                                              ref={compactSidebarTriggerRef}
                                              expanded={compactSidebarOpen}
                                              onClick={() =>
                                                handleCompactSidebarOpenChange(!compactSidebarOpen)
                                              }
                                            />
                                          </TitlebarActionsPortal>
                                          <TitlebarActionsPortal container={titlebarActionsRoot}>
                                            <AppHeader
                                              placement="titlebar"
                                              searchFocusRequestId={globalSearchFocusRequestId}
                                              notificationOpenRequestId={notificationOpenRequestId}
                                              notificationTrayMode={
                                                notificationTrayUsesDrawer ? 'drawer' : 'overlay'
                                              }
                                              notificationTrayReady={notificationDrawerReady}
                                              notificationTrayLeft={
                                                notificationTrayUsesDrawer
                                                  ? notificationTrayLeft
                                                  : null
                                              }
                                              onNotificationTrayOpenChange={
                                                setHeaderNotificationTrayOpen
                                              }
                                              onShellOverlayOpenChange={setHeaderShellOverlayOpen}
                                              drawerAvailable={drawerAvailable}
                                              chatDrawerOpen={chatDrawerVisible}
                                              onToggleChatDrawer={toggleChatDrawer}
                                            />
                                          </TitlebarActionsPortal>
                                          <ToastStack
                                            items={vm.toasts}
                                            onDismiss={vm.dismissToast}
                                          />
                                          {sessionInvalidation && sessionInvalidationReadFailed ? (
                                            <div
                                              data-testid="sandbox-ui-session-revalidation-pending"
                                              role="status"
                                              aria-live="polite"
                                            >
                                              <StatusBanner tone="warn">
                                                <span>
                                                  Could not verify pending links. Retry to check
                                                  this session.
                                                </span>
                                                <Button
                                                  color="neutral"
                                                  onClick={() => {
                                                    setSessionInvalidationReadFailed(false)
                                                    setSessionInvalidationRetryTick(
                                                      value => value + 1
                                                    )
                                                  }}
                                                  size="xs"
                                                  variant="outline"
                                                >
                                                  Retry verification
                                                </Button>
                                              </StatusBanner>
                                            </div>
                                          ) : null}
                                          {pendingSandboxUiDeepLinkRollback ? (
                                            <div
                                              className="app-link-rollback-pending"
                                              data-testid="sandbox-ui-deep-link-rollback-pending"
                                              role="status"
                                              aria-live="polite"
                                            >
                                              <StatusBanner
                                                tone="info"
                                                text="This app link is waiting for the previous team restore to finish. It remains queued and cannot be retried yet."
                                              />
                                            </div>
                                          ) : null}
                                          {/* Single global strip: driven by the universal
                                    store, visible on every route above the
                                    per-kind seam so any tab is reachable from any
                                    tab. Hidden only when the workspace is empty. */}
                                          {workspaceTabs.tabs.length > 0 && (
                                            <WorkspaceTabStrip
                                              tabs={visibleWorkspaceTabs}
                                              activeTabId={
                                                vm.appsPickerActive
                                                  ? null
                                                  : workspaceTabs.activeTabId
                                              }
                                              onClose={handleCloseWorkspaceTab}
                                              canClose={canCloseWorkspaceTab}
                                              onReorder={handleReorderWorkspaceTab}
                                              onSelect={handleSelectWorkspaceTab}
                                              panelId={
                                                vm.navItem === DESKTOP_ROUTES.chat
                                                  ? 'chat-view-panel'
                                                  : undefined
                                              }
                                            />
                                          )}
                                          {vm.navItem === DESKTOP_ROUTES.chat &&
                                            (workspaceTabs.tabs.length === 0 ? (
                                              <section
                                                className="chat-view-workspace"
                                                aria-label="Home"
                                              >
                                                <div className="chat-view-surface">
                                                  <div className="workspace-home-empty">
                                                    <h2>Nothing open</h2>
                                                    <Button onClick={handleNewWorkspaceChatTab}>
                                                      New chat
                                                    </Button>
                                                    <p className="muted">
                                                      or open something from the sidebar
                                                    </p>
                                                  </div>
                                                </div>
                                              </section>
                                            ) : (
                                              <ChatViewWorkspace
                                                localSearch={
                                                  chatLocalSearchOpen ? (
                                                    <ChatLocalSearch
                                                      models={chatSemanticModels}
                                                      onClose={closeChatLocalSearch}
                                                      onSearchStateChange={
                                                        handleChatLocalSearchStateChange
                                                      }
                                                    />
                                                  ) : null
                                                }
                                                surfaceId="chat-view-panel"
                                              >
                                                <ChatPage scrollContainerRef={contentPanelRef} />
                                              </ChatViewWorkspace>
                                            ))}
                                          {vm.navItem === DESKTOP_ROUTES.agents && (
                                            <AgentsPage scrollContainerRef={contentPanelRef} />
                                          )}
                                          {vm.navItem === DESKTOP_ROUTES.files && (
                                            <FilesPage
                                              key={activeFilesTabId ?? 'files'}
                                              pushToast={vm.pushToast}
                                              onEdit={handleEditGfsResource}
                                              titlebarLeadingTarget={titlebarLeadingRoot}
                                              workspaceTabId={activeFilesTabId ?? undefined}
                                              pendingGfsUri={filesSeedPath}
                                              pendingGfsDeepLink={
                                                activeGfsDeepLinkForFiles
                                                  ? {
                                                      id: activeGfsDeepLinkForFiles.id,
                                                      uri: activeGfsDeepLinkForFiles.uri,
                                                    }
                                                  : null
                                              }
                                              pendingGfsDeepLinkOwnerTabId={
                                                activeGfsDeepLinkForFiles?.ownerTabId
                                              }
                                              isPendingGfsDeepLinkCurrent={
                                                isActiveGfsDeepLinkCurrent
                                              }
                                              onExplicitNavigationIntent={
                                                vm.beginUserNavigationIntent
                                              }
                                              onPendingGfsDeepLinkOutcome={handleGfsDeepLinkOutcome}
                                              registerLocationRefresh={registerFilesLocationRefresh}
                                              onResolvedLocationChange={setFilesResolvedLocation}
                                              onLocationChange={handleActiveFilesLocationChange}
                                              onOpenPreview={vm.openPreviewSection}
                                              onOpenPendingGfsPreview={openActiveGfsDeepLinkPreview}
                                              routeDialogRequestId={gfsRouteDialogRequestId}
                                              onRouteDialogRequestHandled={
                                                handleGfsRouteDialogRequestHandled
                                              }
                                            />
                                          )}
                                          {vm.navItem === DESKTOP_ROUTES.preview &&
                                            activePreviewPayload && (
                                              <FilePreviewPage
                                                key={activePreviewTabId ?? 'preview'}
                                                appearance={themeMode}
                                                gfsUri={activePreviewPayload.gfsUri}
                                                fileName={activePreviewTab?.title ?? 'Preview'}
                                                fileKind={activePreviewPayload.fileKind}
                                                mimeType={activePreviewPayload.mimeType}
                                                byteLength={activePreviewPayload.byteLength}
                                                reloadVersion={activePreviewPayload.reloadVersion}
                                                unavailable={activePreviewPayload.unavailable}
                                                pushToast={vm.pushToast}
                                                onEdit={handleEditGfsResource}
                                                onOpenRoute={handleOpenGfsRoute}
                                                onRenameCommitted={renamedUri => {
                                                  void refreshOpenPreview(renamedUri)
                                                }}
                                                titlebarLeadingTarget={titlebarLeadingRoot}
                                              />
                                            )}
                                          {vm.navItem === DESKTOP_ROUTES.editor &&
                                            activeEditorTab &&
                                            activeEditorEntry &&
                                            activeEditorBinding &&
                                            activeEditorVisible && (
                                              <div
                                                ref={setEditorPresentationHostRef}
                                                className="editor-presentation-host"
                                              />
                                            )}
                                          {vm.navItem === DESKTOP_ROUTES.editor &&
                                            activeEditorTab &&
                                            (!activeEditorTab.editor ||
                                              !activeEditorEntry ||
                                              !activeEditorBinding ||
                                              !activeEditorVisible) &&
                                            (activeEditorEntry &&
                                            activeEditorBinding?.isCurrent() &&
                                            activeEditorEntry.value.reader.status() ===
                                              'loading' ? (
                                              <EditorLoadingSkeleton
                                                name={activeEditorBinding.name}
                                              />
                                            ) : (
                                              <section
                                                className="page"
                                                aria-label="Editor unavailable"
                                              >
                                                <h2>Editor unavailable</h2>
                                                {activeEditorEntry && activeEditorBinding ? (
                                                  <>
                                                    <p role="status">
                                                      The file is unavailable until current access
                                                      can be confirmed.
                                                    </p>
                                                    <Button
                                                      onClick={() =>
                                                        activeEditorEntry.value.reader.start()
                                                      }
                                                      disabled={!activeEditorBinding.isCurrent()}
                                                    >
                                                      Retry
                                                    </Button>
                                                  </>
                                                ) : !activeEditorTab.editor ||
                                                  editorOwner.classifyEntry(
                                                    activeEditorTab.editor.workspaceIncarnation,
                                                    activeEditorTab.editor.entryIncarnation
                                                  ) === 'absent' ? (
                                                  <Button
                                                    onClick={() =>
                                                      handleCloseWorkspaceTab(activeEditorTab.id)
                                                    }
                                                  >
                                                    Close
                                                  </Button>
                                                ) : null}
                                              </section>
                                            ))}
                                          {vm.navItem === DESKTOP_ROUTES.sessions && (
                                            <AllSessionsPage
                                              agentFilter={
                                                activeSessionsTab?.sessions?.agentFilter ?? null
                                              }
                                              onAgentFilterChange={vm.setSessionsFilter}
                                            />
                                          )}
                                          {vm.navItem === DESKTOP_ROUTES.connectors && (
                                            <McpServersPage />
                                          )}
                                          {vm.navItem === DESKTOP_ROUTES.plugins && (
                                            <WorkflowsPage />
                                          )}
                                          {vm.navItem === DESKTOP_ROUTES.apps && (
                                            <SandboxUiPage
                                              embed={embed}
                                              activeAppRef={activeTabAppRef}
                                              refreshError={embedRefreshError}
                                              boundsRefreshKey={sandboxUiBoundsRefreshKey}
                                              currentTeamId={vm.currentTeamId}
                                              headerShellOverlayOpen={
                                                headerShellOverlayOpen || commandPaletteOpen
                                              }
                                              sidebarShellOverlayOpen={
                                                sidebarSettingsMenuOpen ||
                                                compactSidebarOpen ||
                                                gfsActionOverlay.overlayOpen
                                              }
                                              toastShellOverlayOpen={vm.toasts.length > 0}
                                              deepLinkShellOverlayOpen={
                                                sandboxUiDeepLinkDialog !== null ||
                                                gfsDeepLinkDialog !== null
                                              }
                                              appRootOverlayOpen={appRootOverlayOpen}
                                              chatShellOverlayOpen={chatShellOverlayOpen}
                                              localSearchRequestId={sandboxLocalSearchRequestId}
                                              titlebarLeadingContainer={titlebarLeadingRoot}
                                              onLaunchApp={handleOpenSandboxUiApp}
                                              onRefresh={refreshActiveApp}
                                              onRelaunch={relaunchActiveApp}
                                              onEmbedBoundsApplied={handleSandboxUiBoundsApplied}
                                              onEmbedSlotTopChange={setChatDrawerEmbedTop}
                                              onEmbedSlotRightChange={setNotificationTrayLeft}
                                              onNotify={vm.pushToast}
                                            />
                                          )}
                                          {vm.navItem === DESKTOP_ROUTES.settings && (
                                            <SettingsPage
                                              shortcutsFocusRequestId={settingsShortcutsRequestId}
                                              notificationSettings={vm.notificationSettings}
                                              desktopNotificationPermission={
                                                vm.desktopNotificationPermission
                                              }
                                              themeMode={themeMode}
                                              onNotify={vm.pushToast}
                                              onThemeModeChange={setThemeMode}
                                              onNotificationSoundVolumeChange={
                                                vm.setNotificationSoundVolume
                                              }
                                              onPlayNotificationSoundPreview={
                                                vm.playNotificationSoundPreview
                                              }
                                              onSaveNotificationSettings={
                                                vm.saveNotificationSettings
                                              }
                                              channelNotificationPreferences={
                                                vm.channelNotificationPreferences
                                              }
                                              channelNotificationPreferencesLoading={
                                                vm.channelNotificationPreferencesLoading
                                              }
                                              channelNotificationPreferencesSaving={
                                                vm.channelNotificationPreferencesSaving
                                              }
                                              onSaveChannelNotificationPreferences={
                                                vm.saveChannelNotificationPreferences
                                              }
                                            />
                                          )}
                                        </section>
                                        {/* Universal chat drawer (mini-spec 04a §B/§D):
                                  mounted at the workspace-layout level (a sibling
                                  of the content panel), not inside the apps block,
                                  so it persists across ANY non-chat tab (R5). It
                                  fills the shared right-rail shell; the tab area
                                  between the sidebar and this rail shrinks via the
                                  universal gutter. Single global <ChatPage>/
                                  ChatSwitcher — no duplicated tab state or
                                  streams. */}
                                        {chatDrawerVisible && (
                                          <RightRailShell
                                            occupant="chat-drawer"
                                            width={chatDrawerResize.width}
                                            top={drawerRailTop}
                                          >
                                            <ChatDrawer
                                              header={
                                                <ChatSwitcher
                                                  tabs={chatWorkspaceTabs}
                                                  activeTabId={drawerActiveChatTabId}
                                                  onSelect={handleSelectDrawerChatTab}
                                                  onNewChat={handleNewWorkspaceChatTab}
                                                  focusRequestId={chatSwitcherFocusRequestId}
                                                />
                                              }
                                              onNewChat={handleNewWorkspaceChatTab}
                                              onExpandFullScreen={expandChatDrawerToFullScreen}
                                              onToggle={toggleChatDrawer}
                                              containerRef={chatDrawerRef}
                                              ready={drawerReady}
                                              onResizeHandleMouseDown={
                                                chatDrawerResize.onResizeHandleMouseDown
                                              }
                                              onResizeHandleKeyDown={
                                                chatDrawerResize.onResizeHandleKeyDown
                                              }
                                              width={chatDrawerResize.width}
                                              resizing={chatDrawerResize.isResizing}
                                            >
                                              <TabReferenceSuggestionContext.Provider
                                                value={tabReferenceSuggestionValue}
                                              >
                                                <ChatPage scrollContainerRef={chatDrawerRef} />
                                              </TabReferenceSuggestionContext.Provider>
                                            </ChatDrawer>
                                          </RightRailShell>
                                        )}
                                      </section>
                                    </main>
                                    {commandPaletteOpen ? (
                                      <CommandPalette
                                        platform={platformFromNavigator(navigator.platform)}
                                        isEligible={isCommandEligible}
                                        onClose={closeCommandPalette}
                                        onExecute={commandId =>
                                          executeDesktopCommand(commandId, 'palette')
                                        }
                                        restorePreviousFocus={!commandPaletteReturnToSandbox}
                                      />
                                    ) : null}
                                    {desktopUpdateRequiredDialog}
                                    {environmentSetupConfirmationDialog}
                                    {environmentSwitchConfirmationDialog}
                                    {environmentSetupSuccessDialog}
                                    {sandboxUiDeepLinkDialog}
                                    {gfsDeepLinkDialog}
                                    {editorCloseDialog}
                                    {pluginConsentPrompt ? (
                                      <PluginConsentModal
                                        request={pluginConsentPrompt}
                                        onResolve={resolvePluginConsent}
                                      />
                                    ) : null}
                                    {pluginGfsPreview ? (
                                      <GfsImagePreview
                                        key={pluginGfsPreview.gfsUri}
                                        byteLength={pluginGfsPreview.bytes}
                                        fileName={pluginGfsPreview.name}
                                        gfsUri={pluginGfsPreview.gfsUri}
                                        mimeType={pluginGfsPreview.mimeType}
                                        reloadVersion={pluginGfsPreview.reloadVersion}
                                        unavailable={pluginGfsPreview.unavailable}
                                        onClose={closePluginGfsPreview}
                                      />
                                    ) : null}
                                  </GfsActionHost>
                                </GfsDragSessionProvider>
                              </DesktopStateProvider>
                            </McpRuntimeProvider>
                          </HostWakeProvider>
                        </AgentChatProviders>
                      </AgentActivityProvider>
                    </WorkspaceActionsProvider>
                  </NotificationsContext.Provider>
                </ChatLinkActivationContext.Provider>
              </ShellOverlayProvider>
            </NavigationContext.Provider>
          ) : (
            <>
              {vm.unauthenticatedView === 'outage' ? (
                <UnavailablePage />
              ) : vm.unauthenticatedView === 'onboarding' ? (
                <OnboardingPage onboarding={vm.onboarding} />
              ) : (
                <AuthPage />
              )}
              {environmentSetupConfirmationDialog}
              {environmentSwitchConfirmationDialog}
              {environmentSetupSuccessDialog}
              <ToastStack items={vm.toasts} onDismiss={vm.dismissToast} />
            </>
          )}
        </div>
      </div>
      <BootSplash loading={bootSplashLoading} />
    </AuthContext.Provider>
  )
}
