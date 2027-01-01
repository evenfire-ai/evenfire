// @vitest-environment jsdom
import {
  type ButtonHTMLAttributes,
  type ChangeEventHandler,
  type ReactElement,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentTaskTrackerProvider } from '@contexts/AgentTaskTrackerContext'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  act,
  cleanup,
  fireEvent,
  renderHook,
  render as renderWithoutQueryClient,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import fc from 'fast-check'
import { renderToStaticMarkup } from 'react-dom/server'
import { buildSandboxUiDeepLink, parseSandboxUiDeepLink } from '@clerum/desktop-app-links'
import { buildGfsResourceDeepLink, parseGfsResourceDeepLink } from '@clerum/desktop-app-links'
import { DESKTOP_ROUTES } from '@constants/navigation'
import type { PushNotificationInput } from '@hooks/domain/types'
import { type ActiveChatVisibility, useChatNotifications } from '@hooks/domain/useChatNotifications'
import { useAppController } from '@hooks/useAppController'
import { useComposerDraft } from '@hooks/useComposerDraft'
import {
  getComposerDraft,
  getComposerDraftRevision,
  hasComposerAttachmentOwnerContent,
  isComposerDraftOwnerRetired,
  resetComposerDraftStore,
  setComposerAttachmentOwnerOccupied,
  setComposerDraft,
} from '@lib/composerDraftStore'
import type { EmbedOwnershipMachine } from '@lib/embedOwnershipMachine.types'
import { httpErrorStatus, isAuthorizationError, isNetworkError } from '@lib/format'
import { prefillNewConversationWithGfsResource } from '@lib/gfsConversationPrefill'
import { resolveGfsPreview } from '@lib/gfsPreview'
import {
  type GfsResourceNavigationRequest,
  assignGfsResourceNavigationOwner,
  canCompleteGfsResourceNavigation,
  isGfsResourceNavigationOwnerPresent,
} from '@lib/gfsResourceNavigationIntent'
import { desktopQueryDefaults } from '@lib/queryClient'
import {
  activeWorkspaceTab,
  createFilesTab,
  createWorkspaceTabsState,
  newChatTab,
  openChatTab,
  openFilesTab,
  openPreviewTab,
  openSettingsTab,
  refreshPreviewTab,
  selectWorkspaceTab,
  setAppTabSavedRoutePath,
} from '@lib/workspaceTabs'
import { mapKindToRoute, settingsSectionForRoute } from '@lib/workspaceTabsRoute'
import { App } from '@/App'
import type { GfsResourceDeepLinkEnvelope, SandboxUiDeepLinkEnvelope } from '@/App.types'
import {
  resolveDeniedMessage,
  resolveResource,
  resolvedDirectory,
  resolvedFile,
} from '@/gfs/__fixtures__/gfsProducerFixtures'
import { unavailableNavigation } from '@/gfs/__fixtures__/navigationResolutionFixtures'
import type { DesktopCommandId } from '../../../src/desktopCommands'
import { delegationAffordances } from '../../../src/gfs/delegation.js'
import { GfsResourceDeepLinkQueue } from '../../../src/gfsResourceDeepLinkQueue'
import { SandboxUiDeepLinkQueue } from '../../../src/sandboxUiDeepLinkQueue'
import type { HostMessageRequest } from '../../../src/types'
import type { AccessCatalog, WorkflowNotificationStreamEvent } from '../../../src/types'
import {
  HARNESS_ME,
  installAppControllerClerum,
} from '../hooks/domain/__tests__/__fixtures__/appControllerHarness'
import {
  ipcGenericForbidden,
  ipcHostAccessDenied,
  ipcHttpError,
  wrapLikeElectronIpc,
} from '../hooks/domain/__tests__/__fixtures__/ipcErrors'
import { desktopQueryKeys } from '../hooks/domain/queryKeys'
import type { AppNotification, NavItem } from '../uiTypes'
import { type SandboxUiMainFake, createSandboxUiMainFake } from './__fixtures__/sandboxUiMainFake'

// The sandbox main fake installs a fetch stub for its token mint. The real
// ApiError producer below needs Node's native fetch for its loopback fixture.
const nativeFetch = globalThis.fetch

// App mounts GfsDragSessionProvider, which reads Query state. Keep the real
// provider in every render with production cache defaults; manually wrapped
// journeys below retain their more specific QueryClients as the inner owner.
function render(ui: ReactElement) {
  const queryClient = new QueryClient({ defaultOptions: desktopQueryDefaults })
  return renderWithoutQueryClient(ui, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  })
}

// The sandbox-ui main fake runs the real main process; these are the
// layers under it that the suite does not stand up.
vi.mock(
  'electron',
  async () =>
    (await import('../../../src/__tests__/__fixtures__/sandboxUiElectronFakes')).electronModule
)
vi.mock(
  '../../../src/config',
  async () =>
    (await import('../../../src/__tests__/__fixtures__/sandboxUiMainModuleMocks')).configModule
)
vi.mock(
  '../../../src/sandboxUiPartitionGc',
  async () =>
    (await import('../../../src/__tests__/__fixtures__/sandboxUiMainModuleMocks')).partitionGcModule
)
vi.mock(
  '../../../src/rpcTokenManager',
  async () =>
    (await import('../../../src/__tests__/__fixtures__/sandboxUiMainModuleMocks'))
      .rpcTokenManagerModule
)
vi.mock(
  '../../../src/authClient',
  async () =>
    (await import('../../../src/__tests__/__fixtures__/sandboxUiMainModuleMocks')).authClientModule
)
vi.mock(
  '../../../src/tokenStore',
  async () =>
    (await import('../../../src/__tests__/__fixtures__/sandboxUiMainModuleMocks')).tokenStoreModule
)

// The universal tab store lives inside the controller; the mock reproduces that
// contract — `navItem` is DERIVED from the store, the store is reactive, and nav
// drives it through the real producers (T1). See App.chatDrawer.test for the
// rationale.
let forceControllerRender: () => void = () => {}
let testNavigationIntentSequence = 0
let testUserNavigationGeneration = 0
type WorkspaceState = ReturnType<typeof useAppController>['workspaceTabs']

function produceGfsResourceDeepLink(
  uri: string,
  queue = new GfsResourceDeepLinkQueue(),
  userNavigationGenerationAtActivation = testUserNavigationGeneration
): GfsResourceDeepLinkEnvelope {
  const target = parseGfsResourceDeepLink(buildGfsResourceDeepLink(uri))
  if (!target) throw new Error('The shared producer rejected the GFS resource URI fixture')
  return queue.enqueue(target, userNavigationGenerationAtActivation)
}

async function produceDeniedGfsMessage(
  ...args: Parameters<typeof resolveDeniedMessage>
): Promise<string> {
  const sandboxFetch = globalThis.fetch
  vi.stubGlobal('fetch', nativeFetch)
  try {
    return await resolveDeniedMessage(...args)
  } finally {
    vi.stubGlobal('fetch', sandboxFetch)
  }
}

async function produceSerializedAccessCatalogFetchFailure(): Promise<Error> {
  const nativeFetch = globalThis.fetch
  const actual =
    await vi.importActual<typeof import('../../../src/authClient')>('../../../src/authClient')
  let producerError: unknown
  globalThis.fetch = vi.fn(async () => {
    throw new TypeError('fetch failed')
  }) as typeof fetch
  try {
    await new actual.AuthClient().getTeamAgents('catalog-proof-session')
  } catch (error) {
    producerError = error
  } finally {
    globalThis.fetch = nativeFetch
  }
  if (!(producerError instanceof TypeError) || !producerError.message.includes('fetch failed')) {
    throw new Error(
      `The real AuthClient catalog producer emitted an unexpected error: ${String(producerError)}`
    )
  }
  return wrapLikeElectronIpc('access:refreshCatalog', producerError)
}

async function produceSerializedAccessCatalogHttpFailure(status: number): Promise<Error> {
  const nativeFetch = globalThis.fetch
  const actual =
    await vi.importActual<typeof import('../../../src/authClient')>('../../../src/authClient')
  let producerError: unknown
  const statusText =
    status === 500 ? 'Internal Server Error' : status === 401 ? 'Unauthorized' : 'Forbidden'
  globalThis.fetch = vi.fn(
    async () =>
      new Response(JSON.stringify({ error: 'catalog request failed' }), {
        status,
        statusText,
        headers: { 'content-type': 'application/json' },
      })
  ) as typeof fetch
  try {
    await new actual.AuthClient().getTeamAgents('catalog-proof-session')
  } catch (error) {
    producerError = error
  } finally {
    globalThis.fetch = nativeFetch
  }
  if (!(producerError instanceof Error)) {
    throw new Error(`The real AuthClient catalog producer did not reject for HTTP ${status}`)
  }
  if (httpErrorStatus(producerError) !== status) {
    throw new Error(
      `The real AuthClient catalog producer lost HTTP ${status}: ${producerError.message}`
    )
  }
  return wrapLikeElectronIpc('access:refreshCatalog', producerError)
}

function useReactiveController(controller: AppController): AppController {
  const [, force] = useReducer((count: number) => count + 1, 0)
  forceControllerRender = force
  const activeTab = activeWorkspaceTab(controller.workspaceTabs)
  filesPageHarness.activeTabId = activeTab?.id ?? null
  filesPageHarness.activeFilesRoute =
    activeTab?.kind === 'files' ? (activeTab.files?.path ?? null) : null
  controller.navigationIntentSequence = testNavigationIntentSequence
  ;(controller as { activeWorkspaceTab: unknown }).activeWorkspaceTab = activeTab
  ;(controller as { navItem: unknown }).navItem = controller.appsPickerActive
    ? DESKTOP_ROUTES.apps
    : mapKindToRoute(activeTab)
  return controller
}

const reorderHarness = vi.hoisted(() => ({
  onReorder: null as null | ((id: string, index: number) => void),
}))

vi.mock('@components/WorkspaceTabStrip', async () => {
  const actual = await vi.importActual<typeof import('@components/WorkspaceTabStrip')>(
    '@components/WorkspaceTabStrip'
  )
  return {
    ...actual,
    WorkspaceTabStrip: (props: Parameters<typeof actual.WorkspaceTabStrip>[0]) => {
      reorderHarness.onReorder = props.onReorder
      return <actual.WorkspaceTabStrip {...props} />
    },
  }
})

const confirmDialogHarness = vi.hoisted(() => ({
  rendered: vi.fn(),
  // Counts how many ConfirmDialogs are actually on screen right now,
  // independently of the overlay signal, so the signal<->dialog invariant can
  // be asserted without reading a stale `props` snapshot after unmount. A count
  // (not a boolean) so a second concurrent dialog's cleanup cannot falsely mark
  // the surface empty while the first is still mounted.
  mountedCount: 0,
  props: null as null | {
    title: string
    body?: ReactNode
    cancelLabel?: string
    confirmLabel?: string
    onCancel: () => void
    onConfirm: () => void
  },
}))

const appHeaderHarness = vi.hoisted(() => ({
  props: null as null | {
    placement?: 'default' | 'titlebar'
    chatDrawerOpen?: boolean
    searchFocusRequestId?: number
    notificationOpenRequestId?: number
    onShellOverlayOpenChange?: (open: boolean) => void
    onToggleChatDrawer?: () => void
  },
}))

const chatLocalSearchHarness = vi.hoisted(() => ({ rendered: vi.fn() }))
const composerPanelHarness = vi.hoisted(() => ({
  useActualChatPage: false,
  useRealComposerPanel: false,
  renderSendButton: false,
  controller: null as Record<string, unknown> | null,
  composerDraftOwnerId: null as string | null,
  workspaceChatTabId: null as string | null,
}))
const ownerlessComposerGapHarness = vi.hoisted(() => ({
  onLayout: null as (() => void) | null,
}))
const filesPageHarness = vi.hoisted(() => ({
  pendingGfsUri: null as string | null,
  activeTabId: null as string | null,
  activeFilesRoute: null as string | null,
  mountCount: 0,
  handledRouteRequestIds: [] as number[],
  resolveOnDeepLink: false,
  resolveRequests: [] as Array<{ id: number; tabId: string; uri: string }>,
  props: null as null | {
    pendingGfsDeepLink?: { id: number; uri: string } | null
    onLocationChange?: (uri: string | null, name: string | null) => void
    onExplicitNavigationIntent?: () => void
    workspaceTabId?: string
    routeDialogRequestId?: number
    onRouteDialogRequestHandled?: (requestId: number) => void
    onPendingGfsDeepLinkOutcome?: (
      id: number,
      outcome: 'opened' | 'terminal' | 'retryable' | 'superseded'
    ) => void
  },
}))
const previewPageHarness = vi.hoisted(() => ({
  renderActualPage: false,
  actualPage: null as unknown,
  props: null as null | {
    gfsUri?: string
    onOpenRoute?: () => void
    onRenameCommitted?: (gfsUri: string) => void
  },
}))

const commandPaletteHarness = vi.hoisted(() => ({
  props: null as null | {
    isEligible: (commandId: DesktopCommandId) => boolean
    onClose: () => void
    onExecute: (commandId: DesktopCommandId) => void
  },
}))

type SidebarLaunchApp = { appRef: string; label: string; defaultPath: string; routePath?: string }
const sidebarHarness = vi.hoisted(() => ({
  props: null as null | {
    toggleRequestId?: number
    collapsed?: boolean
    onCollapsedChange?: (next: boolean) => void
    availableSandboxUiApps?: SidebarLaunchApp[]
    onOpenSandboxUiApp?: (app: SidebarLaunchApp) => void
    onNewChat?: () => void
    onSelect?: (item: NavItem) => void
  },
}))

const sandboxUiPageHarness = vi.hoisted(() => ({
  props: null as null | {
    embed: EmbedOwnershipMachine
    headerShellOverlayOpen?: boolean
    deepLinkShellOverlayOpen?: boolean
    localSearchRequestId?: number
  },
}))
const SLOT_BOUNDS = { x: 16, y: 12, width: 400, height: 300, dpr: 1 }

vi.mock('@hooks/useAppController', () => ({
  useAppController: vi.fn(),
}))

vi.mock('@hooks/useAgentChatActionsValue', async () => {
  const actual = await vi.importActual<typeof import('@hooks/useAgentChatActionsValue')>(
    '@hooks/useAgentChatActionsValue'
  )
  return {
    useAgentChatActionsValue: (...args: Parameters<typeof actual.useAgentChatActionsValue>) =>
      composerPanelHarness.useActualChatPage ? actual.useAgentChatActionsValue(...args) : {},
  }
})

const composerHookHarness = vi.hoisted(() => ({
  refreshConnectors: vi.fn().mockResolvedValue(undefined),
  refreshSharedFiles: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@hooks/domain/useMcpServersDataController', () => ({
  useMcpServersDataController: () => ({
    selectedAgentMcpServers: [],
    agentContextByName: {},
    agentDisplayByName: {},
    refresh: composerHookHarness.refreshConnectors,
    refreshWithCatalog: vi.fn().mockResolvedValue(undefined),
    reset: vi.fn(),
  }),
}))
vi.mock('@hooks/domain/useContextsDataController', () => ({
  useContextsDataController: () => ({
    sharedFilesByContext: {},
    refreshSharedFiles: composerHookHarness.refreshSharedFiles,
    refreshWithCatalog: vi.fn().mockResolvedValue(undefined),
    reset: vi.fn(),
  }),
}))
vi.mock('@hooks/useHostModels', () => ({
  useHostModels: () => ({
    data: null,
    imageBlockMessage: null,
    visualSendBlocked: false,
  }),
}))
vi.mock('../components/agents/ModelSelector', () => ({ ModelSelector: () => null }))

vi.mock('@components/AppHeader', () => ({
  AppHeader: (props: NonNullable<typeof appHeaderHarness.props>) => {
    appHeaderHarness.props = props
    return null
  },
}))
vi.mock('@components/ChatLocalSearch', () => ({
  ChatLocalSearch: () => {
    chatLocalSearchHarness.rendered()
    return null
  },
}))
vi.mock('@components/CommandPalette', () => ({
  CommandPalette: (props: NonNullable<typeof commandPaletteHarness.props>) => {
    commandPaletteHarness.props = props
    return <div role="dialog" aria-modal="true" aria-label="Command palette" />
  },
}))
vi.mock('@components/BootSplash', () => ({ BootSplash: () => null }))
vi.mock('@components/ChatDrawer', () => ({
  ChatDrawer: ({ children }: { children: ReactNode }) => <>{children}</>,
}))
vi.mock('@components/Common', async () => {
  const React = await import('react')
  const IconButton = React.forwardRef<HTMLButtonElement, Record<string, unknown>>((props, ref) => {
    if (
      !previewPageHarness.renderActualPage &&
      !composerPanelHarness.useActualChatPage &&
      (!composerPanelHarness.renderSendButton || props['data-testid'] !== 'send-button')
    )
      return null
    return (
      <button
        ref={ref}
        aria-describedby={props['aria-describedby'] as string | undefined}
        aria-label={(props['aria-label'] ?? props.label) as string | undefined}
        aria-expanded={props['aria-expanded'] as boolean | undefined}
        aria-haspopup={
          props['aria-haspopup'] as ButtonHTMLAttributes<HTMLButtonElement>['aria-haspopup']
        }
        className={props.className as string | undefined}
        disabled={props.disabled as boolean | undefined}
        onClick={props.onClick as ((event: ReactMouseEvent<HTMLButtonElement>) => void) | undefined}
        data-testid={props['data-testid'] as string | undefined}
        type="button"
      >
        {props.children as ReactNode}
      </button>
    )
  })
  return {
    ...(await import('@components/Common/PermissionStatusIndicator')),
    Badge: (await import('@components/Common/Badge')).Badge,
    // The composer's model and approval-mode chips render the real Pill span.
    Pill: (await import('@components/Common/Pill')).Pill,
    StatusBanner: (props: { tone: string; text?: string; children?: ReactNode }) => (
      <div role="status" data-tone={props.tone}>
        {props.text ?? props.children}
      </div>
    ),
    Button: (props: Record<string, unknown>) => (
      <button
        aria-controls={props['aria-controls'] as string | undefined}
        aria-label={props['aria-label'] as string | undefined}
        aria-busy={props['aria-busy'] as boolean | undefined}
        aria-pressed={props['aria-pressed'] as boolean | undefined}
        className={props.className as string | undefined}
        disabled={props.disabled as boolean | undefined}
        onClick={props.onClick as (() => void) | undefined}
        title={props.title as string | undefined}
        type={(props.type as 'button' | 'submit' | 'reset' | undefined) ?? 'button'}
      >
        {props.children as ReactNode}
      </button>
    ),
    IconButton,
    MenuItem: (props: Record<string, unknown>) => (
      <button
        aria-label={props['aria-label'] as string | undefined}
        aria-expanded={props['aria-expanded'] as boolean | undefined}
        aria-haspopup={
          props['aria-haspopup'] as ButtonHTMLAttributes<HTMLButtonElement>['aria-haspopup']
        }
        disabled={props.disabled as boolean | undefined}
        data-gfs-action={props['data-gfs-action'] as string | undefined}
        onClick={props.onClick as (() => void) | undefined}
        role={props.role as string | undefined}
        type="button"
      >
        {props.children as ReactNode}
      </button>
    ),
    TextInput: (props: Record<string, unknown>) => (
      <input
        aria-label={props['aria-label'] as string | undefined}
        autoFocus={props.autoFocus as boolean | undefined}
        disabled={props.disabled as boolean | undefined}
        onChange={props.onChange as ChangeEventHandler<HTMLInputElement> | undefined}
        value={props.value as string | number | readonly string[] | undefined}
      />
    ),
    ToastStack: () => null,
  }
})
vi.mock('@components/ConfirmDialog', () => ({
  ConfirmDialog: (props: {
    title: string
    body?: ReactNode
    onCancel: () => void
    onConfirm: () => void
  }) => {
    confirmDialogHarness.rendered(props)
    confirmDialogHarness.props = props
    useEffect(() => {
      confirmDialogHarness.mountedCount += 1
      return () => {
        confirmDialogHarness.mountedCount -= 1
      }
    }, [])
    return null
  },
}))
vi.mock('@components/SidebarNav', () => ({
  SidebarNav: (props: NonNullable<typeof sidebarHarness.props>) => {
    sidebarHarness.props = props
    return null
  },
}))
vi.mock('@pages/AgentsPage', () => ({ AgentsPage: () => null }))
vi.mock('@pages/AuthPage', () => ({ AuthPage: () => null }))
vi.mock('@pages/FilePreviewPage', async () => {
  const React = await import('react')
  return {
    FilePreviewPage: (props: NonNullable<typeof previewPageHarness.props>) => {
      previewPageHarness.props = props
      if (previewPageHarness.renderActualPage && previewPageHarness.actualPage) {
        return React.createElement(
          previewPageHarness.actualPage as React.ComponentType<Record<string, unknown>>,
          props
        )
      }
      return null
    },
  }
})
vi.mock('@pages/ChatPage', async () => {
  const { useEffect, useRef } = await import('react')
  const { useChatComposerStateContext } = await import('@contexts/ChatComposerStateContext')
  const { useNavigationContext } = await import('@contexts/NavigationContext')
  const { useComposerDraft } = await import('@hooks/useComposerDraft')
  const { ComposerPanel } = await import('@components/agents/ComposerPanel')
  const { AgentChatActionsProvider } = await import('@contexts/AgentChatActionsContext')
  const { useAgentChatActionsValue } = await vi.importActual<
    typeof import('@hooks/useAgentChatActionsValue')
  >('@hooks/useAgentChatActionsValue')
  const actualChatPage = await vi.importActual<typeof import('@pages/ChatPage')>('@pages/ChatPage')

  function StubChatPage() {
    const { composerFocusRequestId, workspaceChatTabId, composerDraftOwnerId } =
      useChatComposerStateContext()
    const { selectedAgent } = useNavigationContext()
    const [draft, setDraft] = useComposerDraft(
      null,
      selectedAgent ?? undefined,
      composerDraftOwnerId ?? workspaceChatTabId
    )
    const composerRef = useRef<HTMLTextAreaElement | null>(null)
    useEffect(() => {
      if (composerFocusRequestId > 0) composerRef.current?.focus()
    }, [composerFocusRequestId])
    return (
      <textarea
        data-testid="chat-page-surface"
        data-workspace-chat-tab-id={workspaceChatTabId ?? ''}
        data-composer-focus-request-id={composerFocusRequestId}
        data-composer-draft={draft}
        ref={composerRef}
        onChange={event => setDraft(event.currentTarget.value)}
        value={draft}
      />
    )
  }

  function ActualComposerPage() {
    const { workspaceChatTabId, composerDraftOwnerId } = useChatComposerStateContext()
    composerPanelHarness.composerDraftOwnerId = composerDraftOwnerId ?? null
    composerPanelHarness.workspaceChatTabId = workspaceChatTabId ?? null
    const controller = composerPanelHarness.controller
    const actions = useAgentChatActionsValue(controller as never)
    if (!controller) {
      throw new Error('The actual App controller is required for ComposerPanel integration tests')
    }
    return (
      <div data-testid="chat-page-surface" data-workspace-chat-tab-id={workspaceChatTabId ?? ''}>
        <AgentChatActionsProvider value={actions}>
          <ComposerPanel inline />
        </AgentChatActionsProvider>
      </div>
    )
  }

  return {
    ChatPage: (props: Parameters<typeof actualChatPage.ChatPage>[0]) =>
      composerPanelHarness.useActualChatPage ? (
        <actualChatPage.ChatPage {...props} />
      ) : composerPanelHarness.useRealComposerPanel ? (
        <ActualComposerPage />
      ) : (
        <StubChatPage />
      ),
  }
})
vi.mock('@pages/FilesPage', () => ({
  FilesPage: (props: {
    pendingGfsUri?: string | null
    pendingGfsDeepLink?: { id: number; uri: string } | null
    onLocationChange?: (uri: string | null, name: string | null) => void
    onExplicitNavigationIntent?: () => void
    workspaceTabId?: string
    routeDialogRequestId?: number
    onRouteDialogRequestHandled?: (requestId: number) => void
    onPendingGfsDeepLinkOutcome?: (
      id: number,
      outcome: 'opened' | 'terminal' | 'retryable' | 'superseded'
    ) => void
  }) => {
    const handledRequestIdRef = useRef(0)
    const [resolvedUri, setResolvedUri] = useState<string | null>(null)
    const pendingLink = props.pendingGfsDeepLink
    const visibleTabId = props.workspaceTabId ?? filesPageHarness.activeTabId
    filesPageHarness.pendingGfsUri = props.pendingGfsUri ?? null
    filesPageHarness.props = props
    useEffect(() => {
      filesPageHarness.mountCount += 1
      return () => {
        filesPageHarness.mountCount -= 1
      }
    }, [])
    useEffect(() => {
      const requestId = props.routeDialogRequestId ?? 0
      if (!requestId || handledRequestIdRef.current === requestId) return
      handledRequestIdRef.current = requestId
      filesPageHarness.handledRouteRequestIds.push(requestId)
      props.onRouteDialogRequestHandled?.(requestId)
    }, [props.onRouteDialogRequestHandled, props.routeDialogRequestId])
    useEffect(() => {
      if (!filesPageHarness.resolveOnDeepLink || !pendingLink) return
      let current = true
      const tabId = visibleTabId ?? 'unknown'
      filesPageHarness.resolveRequests.push({
        id: pendingLink.id,
        tabId,
        uri: pendingLink.uri,
      })
      const resolve = window.clerum.gfs?.resolve
      if (!resolve) throw new Error('The producer-backed GFS resolver is unavailable')
      void resolve(pendingLink.uri).then(
        resource => {
          if (!current) return
          const resolved = resource as { gfsUri?: string; name?: string }
          setResolvedUri(resolved.gfsUri ?? pendingLink.uri)
          props.onLocationChange?.(resolved.gfsUri ?? pendingLink.uri, resolved.name ?? null)
          props.onPendingGfsDeepLinkOutcome?.(pendingLink.id, 'opened')
        },
        () => {
          if (current) props.onPendingGfsDeepLinkOutcome?.(pendingLink.id, 'terminal')
        }
      )
      return () => {
        current = false
      }
    }, [
      pendingLink?.id,
      pendingLink?.uri,
      props.onLocationChange,
      props.onPendingGfsDeepLinkOutcome,
      props.workspaceTabId,
      visibleTabId,
    ])
    return (
      <section
        data-testid="files-page-surface"
        data-tab-id={visibleTabId ?? ''}
        data-saved-route={filesPageHarness.activeFilesRoute ?? ''}
        data-pending-resource-uri={props.pendingGfsDeepLink?.uri ?? ''}
        data-resolved-resource-uri={resolvedUri ?? ''}
      />
    )
  },
}))
vi.mock('@pages/McpServersPage', () => ({ McpServersPage: () => null }))
// The page is stubbed, but like the real one it measures the slot for every
// launch while it is mounted, so launches reach main.
vi.mock('@pages/SandboxUiPage', () => ({
  SandboxUiPage: (props: NonNullable<typeof sandboxUiPageHarness.props>) => {
    sandboxUiPageHarness.props = props
    const { embed } = props
    useLayoutEffect(() => embed.registerMeasurer(async () => SLOT_BOUNDS), [embed])
    return null
  },
}))
const settingsPageHarness = vi.hoisted(() => ({
  props: null as null | { shortcutsFocusRequestId?: number },
}))
vi.mock('@pages/SettingsPage', () => ({
  SettingsPage: (props: NonNullable<typeof settingsPageHarness.props>) => {
    settingsPageHarness.props = props
    return null
  },
}))
vi.mock('@pages/UnavailablePage', () => ({ UnavailablePage: () => null }))
vi.mock('@pages/WorkflowsPage', () => ({ WorkflowsPage: () => null }))

type AppController = ReturnType<typeof useAppController>
type WorkspaceNavigationSnapshot = Pick<
  AppController,
  | 'workspaceTabs'
  | 'selectedAgent'
  | 'selectedAgentRoute'
  | 'appsPickerActive'
  | 'lastActiveChatTabId'
>

function makeController(overrides: Partial<AppController> = {}): AppController {
  const noop = vi.fn()
  let liveTeamId = String(overrides.currentTeamId || 'team-a')
  let controller: AppController
  let tabSequence = 2
  const nextWorkspaceTabId = vi.fn(() => `ws-tab-${tabSequence++}`)
  const setWorkspaceTabs = vi.fn((updater: unknown) => {
    const next =
      typeof updater === 'function'
        ? (updater as (state: WorkspaceState) => WorkspaceState)(controller.workspaceTabs)
        : (updater as WorkspaceState)
    if (next === controller.workspaceTabs) return
    controller.workspaceTabs = next
    forceControllerRender()
  })
  const clearAppsPicker = vi.fn(() => {
    if (!controller.appsPickerActive) return
    controller.appsPickerActive = false
    forceControllerRender()
  })
  const beginUserNavigationIntent = vi.fn(() => {
    testNavigationIntentSequence += 1
    testUserNavigationGeneration += 1
    controller.navigationIntentSequence = testNavigationIntentSequence
    forceControllerRender()
    return testNavigationIntentSequence
  })
  const isNavigationIntentCurrent = vi.fn(
    (sequence: number) => sequence === testNavigationIntentSequence
  )
  const captureWorkspaceNavigation = vi.fn(
    (): WorkspaceNavigationSnapshot => ({
      workspaceTabs: controller.workspaceTabs,
      selectedAgent: controller.selectedAgent,
      selectedAgentRoute: controller.selectedAgentRoute,
      appsPickerActive: controller.appsPickerActive,
      lastActiveChatTabId: controller.lastActiveChatTabId,
    })
  )
  const restoreWorkspaceNavigation = vi.fn(
    (snapshot: WorkspaceNavigationSnapshot, expectedIntentSequence: number) => {
      if (!isNavigationIntentCurrent(expectedIntentSequence)) return null
      testNavigationIntentSequence += 1
      controller.navigationIntentSequence = testNavigationIntentSequence
      controller.workspaceTabs = snapshot.workspaceTabs
      controller.selectedAgent = snapshot.selectedAgent
      controller.selectedAgentRoute = snapshot.selectedAgentRoute
      controller.appsPickerActive = snapshot.appsPickerActive
      controller.lastActiveChatTabId = snapshot.lastActiveChatTabId
      forceControllerRender()
      return testNavigationIntentSequence
    }
  )
  const showAppsPicker = vi.fn(() => {
    if (controller.appsPickerActive) return
    if (activeWorkspaceTab(controller.workspaceTabs)?.kind === 'app') return
    controller.appsPickerActive = true
    forceControllerRender()
  })
  const ensureTeamContext = vi.fn(async (target: { teamId?: string }): Promise<boolean> => {
    const targetTeamId = String(target.teamId || '').trim()
    if (!targetTeamId || targetTeamId === liveTeamId) return false
    liveTeamId = targetTeamId
    return true
  })
  const beginConfirmedGfsResourceNavigation = vi.fn(
    (id: number, uri: string, principalGeneration: number): GfsResourceNavigationRequest => {
      const intentSequence = beginUserNavigationIntent()
      const userNavigationGenerationAtActivation = testUserNavigationGeneration
      const owner = assignGfsResourceNavigationOwner(controller.workspaceTabs, uri)
      return {
        id,
        uri,
        ownerTabId: owner.createDestination ? nextWorkspaceTabId() : owner.ownerTabId,
        createDestination: owner.createDestination,
        intentSequence,
        principalGeneration,
        userNavigationGenerationAtActivation,
      }
    }
  )
  const isGfsResourceNavigationCurrent = vi.fn(
    (request: GfsResourceNavigationRequest, principalGeneration: number) =>
      canCompleteGfsResourceNavigation(request, {
        intentSequence: testNavigationIntentSequence,
        principalGeneration,
        userNavigationGeneration: testUserNavigationGeneration,
        activeTabId: controller.workspaceTabs.activeTabId,
        tabs: controller.workspaceTabs.tabs,
      })
  )
  const activateGfsResourceNavigation = vi.fn(
    (request: GfsResourceNavigationRequest, principalGeneration: number) => {
      if (
        !isNavigationIntentCurrent(request.intentSequence) ||
        request.principalGeneration !== principalGeneration ||
        request.userNavigationGenerationAtActivation !== testUserNavigationGeneration
      ) {
        return false
      }
      const state = controller.workspaceTabs
      if (request.createDestination) {
        if (state.tabs.some(tab => tab.id === request.ownerTabId)) return false
        setWorkspaceTabs(createFilesTab(state, { id: request.ownerTabId, path: null }))
      } else {
        if (!isGfsResourceNavigationOwnerPresent(request, state.tabs)) return false
        setWorkspaceTabs(selectWorkspaceTab(state, request.ownerTabId))
      }
      return controller.workspaceTabs.activeTabId === request.ownerTabId
    }
  )
  const completeGfsResourceNavigationPreview = vi.fn(
    (
      request: GfsResourceNavigationRequest,
      preview: Parameters<AppController['completeGfsResourceNavigationPreview']>[1],
      principalGeneration: number
    ) => {
      if (!isGfsResourceNavigationCurrent(request, principalGeneration)) return false
      setWorkspaceTabs(
        openPreviewTab(controller.workspaceTabs, {
          id: nextWorkspaceTabId(),
          title: preview.name,
          gfsUri: preview.gfsUri,
          fileKind: preview.kind,
          byteLength: preview.bytes,
          ...(preview.version !== undefined ? { resourceVersion: preview.version } : {}),
          ...('mimeType' in preview ? { mimeType: preview.mimeType } : {}),
        })
      )
      return controller.workspaceTabs.activeTabId !== request.ownerTabId
    }
  )
  const selectWorkspaceTabById = vi.fn((id: string) => {
    if (!controller.workspaceTabs.tabs.some(tab => tab.id === id)) return false
    beginUserNavigationIntent()
    clearAppsPicker()
    setWorkspaceTabs((state: WorkspaceState) => selectWorkspaceTab(state, id))
    return true
  })
  // Faithful nav: a store action; `navItem` is derived (useReactiveController).
  const handleNavSelect = vi.fn((item: AppController['navItem']) => {
    beginUserNavigationIntent()
    if (item === DESKTOP_ROUTES.chat) {
      controller.selectedAgent = null
      clearAppsPicker()
      setWorkspaceTabs((state: WorkspaceState) => {
        const active = activeWorkspaceTab(state)
        if (active?.kind === 'chat') return state
        const lastChat = [...state.tabs].reverse().find(tab => tab.kind === 'chat')
        return lastChat
          ? { ...state, activeTabId: lastChat.id }
          : newChatTab(state, nextWorkspaceTabId(), null)
      })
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
  const handleSelectChatAgent = vi.fn(
    (agentName: string, options: { chatId?: string; keepNavItem?: boolean } = {}) => {
      controller.selectedAgent = agentName
      controller.activeChatId = options.chatId ?? null
      if (!options.keepNavItem) {
        clearAppsPicker()
        setWorkspaceTabs((state: WorkspaceState) => {
          const chatId = options.chatId ?? null
          return chatId
            ? openChatTab(state, { id: nextWorkspaceTabId(), agentRef: agentName, chatId })
            : newChatTab(state, nextWorkspaceTabId(), agentName)
        })
      }
      forceControllerRender()
    }
  )
  controller = {
    booting: false,
    initialExperienceLoading: true,
    busy: false,
    statusText: '',
    statusTone: 'info',
    isAuthenticated: true,
    authenticatedPrincipalIdentity: 'user-a:user-a@example.com',
    availableTeamIds: ['team-a', 'team-b'],
    teamDirectoryHydrated: true,
    me: {
      id: 'user-a',
      email: 'user-a@example.com',
      name: 'User A',
      picture: null,
      teamId: 'team-a',
      teamName: 'Team A',
      role: 'member',
    },
    currentTeamId: 'team-a',
    navItem: DESKTOP_ROUTES.chat,
    selectedAgent: null,
    selectedAgentRoute: null,
    workspaceTabs: createWorkspaceTabsState('chat-tab-1'),
    setWorkspaceTabs,
    getWorkspaceTabs: vi.fn(() => controller.workspaceTabs),
    activeWorkspaceTab: undefined,
    lastActiveChatTabId: null,
    rememberDrawerChatTab: vi.fn((id: string) => {
      if (!controller.workspaceTabs.tabs.some(tab => tab.id === id && tab.kind === 'chat')) {
        return false
      }
      controller.lastActiveChatTabId = id
      return true
    }),
    nextWorkspaceTabId,
    appsPickerActive: false,
    showAppsPicker,
    clearAppsPicker,
    activateWorkspaceChatTab: noop,
    activeChatId: null,
    chatList: [],
    latestChatSessions: [],
    sessionUnion: [],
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
    handleEnsureTeamContext: ensureTeamContext,
    getCurrentTeamId: vi.fn(() => liveTeamId),
    isHostAccessBlocked: vi.fn(() => false),
    handleSelectChatAgent,
    handleNavSelect,
    openFilesSection: vi.fn((path: string | null = null) => {
      beginUserNavigationIntent()
      setWorkspaceTabs((state: WorkspaceState) =>
        openFilesTab(state, { id: nextWorkspaceTabId(), path })
      )
    }),
    openPreviewSection: vi.fn((preview: Parameters<AppController['openPreviewSection']>[0]) => {
      beginUserNavigationIntent()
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
    }),
    navigationIntentSequence: testNavigationIntentSequence,
    beginUserNavigationIntent,
    isNavigationIntentCurrent,
    isChatProjectionCurrent: vi.fn(
      (agent, chatId) => agent === controller.selectedAgent && chatId === controller.activeChatId
    ),
    captureWorkspaceNavigation,
    restoreWorkspaceNavigation,
    beginConfirmedGfsResourceNavigation,
    isGfsResourceNavigationCurrent,
    activateGfsResourceNavigation,
    completeGfsResourceNavigationPreview,
    selectWorkspaceTabById,
    handleLogout: vi.fn(),
    pushToast: vi.fn(),
    setStatus: noop,
    setBooting: noop,
    setEmail: noop,
    setPassword: noop,
    setDesktopSetupAuthorizationToken: noop,
    setRuntimeConfigSetupName: noop,
    setRuntimeConfigSetupExternalRestApiBaseUrl: noop,
    setRuntimeConfigSetupRpcProxyBaseUrl: noop,
    setPendingDesktopEnvironmentSetup: noop,
    setDesktopEnvironmentSetupComplete: noop,
    ...overrides,
  } as unknown as AppController
  // `navItem` is derived from the store; translate a starting-route override into
  // the store state that derives to it.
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
  return controller
}

describe('App deep-link orchestration', () => {
  let restoreScrollIntoView: (() => void) | null = null
  afterEach(() => {
    if (restoreScrollIntoView) {
      cleanup()
      restoreScrollIntoView()
      restoreScrollIntoView = null
    }
  })
  let currentController: AppController
  let emitDeepLink: ((link: SandboxUiDeepLinkEnvelope) => void) | null
  let emitGfsDeepLink: ((link: GfsResourceDeepLinkEnvelope) => void) | null
  let emitCommand: ((commandId: DesktopCommandId, source?: 'host' | 'sandbox') => void) | null
  const clearPendingDeepLinks = vi.fn().mockResolvedValue(undefined)
  const acknowledgeDeepLink = vi.fn().mockResolvedValue(undefined)
  const listApps = vi.fn().mockResolvedValue({ apps: [] })
  const listPendingDeepLinks = vi.fn().mockResolvedValue({ links: [] })
  const acknowledgeGfsDeepLink = vi.fn().mockResolvedValue(undefined)
  const listPendingGfsDeepLinks = vi.fn().mockResolvedValue({ links: [] })
  const resolveGfsResource = vi.fn()
  const clearPendingGfsDeepLinks = vi.fn().mockResolvedValue(1)
  let main: SandboxUiMainFake
  const closeSandboxUi = vi.fn((...args: Parameters<SandboxUiMainFake['bridge']['close']>) =>
    main.bridge.close(...args)
  )
  const openSandboxUi = vi.fn((...args: Parameters<SandboxUiMainFake['bridge']['open']>) =>
    main.bridge.open(...args)
  )
  const getSandboxUiLocation = vi.fn().mockResolvedValue(null)

  // An empty session team is not a user-facing condition: V2 sessions never carry a team.
  it('keeps a principal without a session team signed in, with no team banner', () => {
    currentController = makeController({
      initialExperienceLoading: false,
      isAuthenticated: true,
      me: {
        id: 'user-a',
        email: 'user-a@example.com',
        name: 'User A',
        picture: null,
        teamId: null,
        teamName: null,
        role: null,
      },
      currentTeamId: '',
    } as Partial<AppController>)

    render(<App />)

    // Witness: the authenticated shell rendered, so the absence below means something.
    expect(document.querySelector('.login-shell, #email-input')).toBeNull()
    expect(document.body.textContent?.length).toBeGreaterThan(0)
    // The session renewal notice keeps its region mounted, and empty while it has nothing to say.
    for (const region of screen.queryAllByRole('status')) expect(region.textContent).toBe('')
    expect(screen.queryByText(/no active team/i)).toBeNull()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal(
      'Audio',
      class {
        currentTime = 0
        volume = 1
        play = vi.fn(async () => undefined)
      }
    )
    testNavigationIntentSequence = 0
    testUserNavigationGeneration = 0
    composerPanelHarness.useRealComposerPanel = false
    composerPanelHarness.useActualChatPage = false
    composerPanelHarness.renderSendButton = false
    composerPanelHarness.controller = null
    composerPanelHarness.composerDraftOwnerId = null
    composerPanelHarness.workspaceChatTabId = null
    ownerlessComposerGapHarness.onLayout = null
    composerHookHarness.refreshConnectors.mockClear()
    composerHookHarness.refreshSharedFiles.mockClear()
    resetComposerDraftStore()
    confirmDialogHarness.props = null
    confirmDialogHarness.mountedCount = 0
    appHeaderHarness.props = null
    chatLocalSearchHarness.rendered.mockReset()
    commandPaletteHarness.props = null
    filesPageHarness.pendingGfsUri = null
    filesPageHarness.activeTabId = null
    filesPageHarness.activeFilesRoute = null
    filesPageHarness.mountCount = 0
    filesPageHarness.handledRouteRequestIds = []
    filesPageHarness.resolveOnDeepLink = false
    filesPageHarness.resolveRequests = []
    filesPageHarness.props = null
    previewPageHarness.props = null
    previewPageHarness.renderActualPage = false
    previewPageHarness.actualPage = null
    settingsPageHarness.props = null
    sandboxUiPageHarness.props = null
    sidebarHarness.props = null
    acknowledgeDeepLink.mockResolvedValue(undefined)
    acknowledgeGfsDeepLink.mockResolvedValue(undefined)
    resolveGfsResource.mockReset()
    clearPendingGfsDeepLinks.mockResolvedValue(1)
    listApps.mockResolvedValue({ apps: [] })
    listPendingDeepLinks.mockResolvedValue({ links: [] })
    listPendingGfsDeepLinks.mockResolvedValue({ links: [] })
    closeSandboxUi.mockImplementation((...args: Parameters<SandboxUiMainFake['bridge']['close']>) =>
      main.bridge.close(...args)
    )
    openSandboxUi.mockImplementation((...args: Parameters<SandboxUiMainFake['bridge']['open']>) =>
      main.bridge.open(...args)
    )
    getSandboxUiLocation.mockResolvedValue(null)
    main = createSandboxUiMainFake()
    emitDeepLink = null
    emitGfsDeepLink = null
    emitCommand = null
    currentController = makeController()
    vi.mocked(useAppController).mockImplementation(() => useReactiveController(currentController))

    Object.defineProperty(window, 'clerum', {
      configurable: true,
      value: {
        shortcuts: {
          onCommand: vi.fn(
            (callback: (commandId: DesktopCommandId, source: 'host' | 'sandbox') => void) => {
              emitCommand = (commandId, source = 'host') => callback(commandId, source)
              return vi.fn()
            }
          ),
        },
        app: {
          rendererReady: vi.fn().mockResolvedValue(undefined),
        },
        sandboxUi: {
          ...main.bridge,
          close: closeSandboxUi,
          open: openSandboxUi,
          getLocation: getSandboxUiLocation,
          listApps,
          listPendingDeepLinks,
          clearPendingDeepLinks,
          acknowledgeDeepLink,
          focusActive: vi.fn().mockResolvedValue(true),
          onDeepLink: vi.fn((callback: (link: SandboxUiDeepLinkEnvelope) => void) => {
            emitDeepLink = callback
            return vi.fn()
          }),
        },
        gfs: {
          acknowledgeDeepLink: acknowledgeGfsDeepLink,
          clearPendingDeepLinks: clearPendingGfsDeepLinks,
          listPendingDeepLinks: listPendingGfsDeepLinks,
          resolve: resolveGfsResource,
          // The drawer prefetches the active tab's file as a suggested reference;
          // these tests are not about it, so the prefetch finds nothing.
          resolveForNavigation: vi.fn((uri: string) => unavailableNavigation(uri)),
          onDeepLink: vi.fn((callback: (link: GfsResourceDeepLinkEnvelope) => void) => {
            emitGfsDeepLink = callback
            return vi.fn()
          }),
        },
      } as unknown as Window['clerum'],
    })
  })

  // An app launched the way the sidebar does, into a new app tab. The stubbed
  // page measures for it, and main mounts it unless told otherwise.
  const LIVE_APP = { appRef: 'ns/app', label: 'App', defaultPath: '/' }

  function embedState() {
    const embed = sandboxUiPageHarness.props?.embed
    if (!embed) throw new Error('the Apps page is not mounted')
    return embed.getSnapshot()
  }

  function embedPhase(): string | undefined {
    const state = embedState()
    return state.owner === null ? undefined : state.views.get(state.owner)?.phase
  }

  async function launchLiveApp(
    app: { appRef: string; label: string; defaultPath: string } = LIVE_APP
  ) {
    await act(async () => {
      sidebarHarness.props?.onOpenSandboxUiApp?.(app)
      await Promise.resolve()
    })
  }

  async function waitForMounted() {
    await waitFor(() => expect(embedPhase()).toBe('mounted'))
  }

  async function confirmPendingGfsLink(): Promise<void> {
    await waitFor(() => expect(confirmDialogHarness.props?.title).toBe('Open EvenDrive link?'))
    await act(async () => {
      confirmDialogHarness.props?.onConfirm()
      await Promise.resolve()
    })
  }

  it('retains a cold resource link through authentication and bootstrap readiness', async () => {
    const uri = 'gfs://main/0123456789abcdef0123456789abcdef'
    const link = produceGfsResourceDeepLink(uri)
    listPendingGfsDeepLinks.mockResolvedValueOnce({ links: [link] })
    currentController = makeController({
      booting: false,
      initialExperienceLoading: false,
      isAuthenticated: false,
      authenticatedPrincipalIdentity: null,
    } as Partial<AppController>)
    const { rerender } = render(<App />)

    await waitFor(() => expect(listPendingGfsDeepLinks).toHaveBeenCalledOnce())
    expect(currentController.openFilesSection).not.toHaveBeenCalled()
    expect(acknowledgeGfsDeepLink).not.toHaveBeenCalled()

    currentController = makeController({
      booting: false,
      initialExperienceLoading: true,
      isAuthenticated: true,
      authenticatedPrincipalIdentity: 'user-a:user-a@example.com',
    } as Partial<AppController>)
    rerender(<App />)
    expect(currentController.openFilesSection).not.toHaveBeenCalled()
    expect(acknowledgeGfsDeepLink).not.toHaveBeenCalled()

    currentController = makeController({
      booting: false,
      initialExperienceLoading: false,
      isAuthenticated: true,
      authenticatedPrincipalIdentity: 'user-a:user-a@example.com',
    } as Partial<AppController>)
    rerender(<App />)

    await confirmPendingGfsLink()
    await waitFor(() =>
      expect(currentController.activateGfsResourceNavigation).toHaveBeenCalledOnce()
    )
    await waitFor(() => expect(filesPageHarness.pendingGfsUri).toBeNull())
    expect(acknowledgeGfsDeepLink).not.toHaveBeenCalled()
    expect(filesPageHarness.props?.pendingGfsDeepLink).toEqual({ id: link.id, uri: link.uri })
    act(() => filesPageHarness.props?.onPendingGfsDeepLinkOutcome?.(link.id, 'opened'))
    await waitFor(() => expect(acknowledgeGfsDeepLink).toHaveBeenCalledWith(link.id))
  })

  it('routes a warm resource link to the active Files destination and acknowledges it', async () => {
    currentController = makeController({
      booting: false,
      initialExperienceLoading: false,
      isAuthenticated: true,
      authenticatedPrincipalIdentity: 'user-a:user-a@example.com',
    } as Partial<AppController>)
    render(<App />)
    const link = produceGfsResourceDeepLink('gfs://main/abcdefabcdefabcdefabcdefabcdefab')
    await waitFor(() => expect(emitGfsDeepLink).not.toBeNull())

    act(() => {
      emitGfsDeepLink?.(link)
    })

    await confirmPendingGfsLink()
    await waitFor(() =>
      expect(currentController.activateGfsResourceNavigation).toHaveBeenCalledOnce()
    )
    await waitFor(() => expect(filesPageHarness.pendingGfsUri).toBeNull())
    expect(acknowledgeGfsDeepLink).not.toHaveBeenCalled()
    expect(filesPageHarness.props?.pendingGfsDeepLink).toEqual({ id: link.id, uri: link.uri })
    act(() => filesPageHarness.props?.onPendingGfsDeepLinkOutcome?.(link.id, 'opened'))
    await waitFor(() => expect(acknowledgeGfsDeepLink).toHaveBeenCalledWith(link.id))
  })

  it('requires fresh Open after a delayed event follows a Chat selection', async () => {
    const uri = 'gfs://main/abababababababababababababababab'
    const queue = new GfsResourceDeepLinkQueue()
    const link = produceGfsResourceDeepLink(uri, queue)
    acknowledgeGfsDeepLink.mockImplementation(async id => {
      queue.acknowledge(id)
    })
    let workspaceTabs = openFilesTab(createWorkspaceTabsState('chat-tab-1'), {
      id: 'files-root',
      path: null,
      title: 'Files root',
    })
    workspaceTabs = selectWorkspaceTab(workspaceTabs, 'chat-tab-1')
    currentController = makeController({
      initialExperienceLoading: false,
      workspaceTabs,
    })
    render(<App />)
    await waitFor(() => expect(emitGfsDeepLink).not.toBeNull())

    const chatButton = screen.getByRole('button', { name: 'New chat' })
    chatButton.focus()
    expect(link.userNavigationGenerationAtActivation).toBe(0)
    fireEvent.click(chatButton)
    expect(chatButton.getAttribute('aria-pressed')).toBe('true')

    // The queue captured generation 0 at activation. The explicit Chat click
    // happens before the renderer receives this delayed event.
    act(() => emitGfsDeepLink?.(link))

    await waitFor(() => expect(confirmDialogHarness.props?.title).toBe('Open EvenDrive link?'))
    expect(filesPageHarness.resolveRequests).toEqual([])
    expect(acknowledgeGfsDeepLink).not.toHaveBeenCalled()
    expect(currentController.beginConfirmedGfsResourceNavigation).not.toHaveBeenCalled()
    await confirmPendingGfsLink()
    await waitFor(() =>
      expect(currentController.beginConfirmedGfsResourceNavigation).toHaveBeenCalledOnce()
    )

    const activeTabButton = screen
      .getByRole('toolbar', { name: 'Workspace tabs' })
      .querySelector('button[aria-pressed="true"]')
    expect(activeTabButton?.getAttribute('aria-label')).toBe('Files')
    expect(currentController.workspaceTabs.activeTabId).not.toBe('chat-tab-1')
    expect(
      currentController.workspaceTabs.tabs.find(tab => tab.id === 'files-root')?.files?.path
    ).toBeNull()
    expect(screen.getByTestId('files-page-surface')).toBeTruthy()
    expect(filesPageHarness.resolveRequests).toEqual([])
    expect(filesPageHarness.props?.pendingGfsDeepLink).toEqual({ id: link.id, uri })
    expect(acknowledgeGfsDeepLink).not.toHaveBeenCalled()
    expect(queue.list()).toEqual([link])
    expect(currentController.pushToast).not.toHaveBeenCalled()

    act(() => emitGfsDeepLink?.(link))
    expect(filesPageHarness.resolveRequests).toEqual([])
    expect(acknowledgeGfsDeepLink).not.toHaveBeenCalled()
    expect(currentController.workspaceTabs.activeTabId).not.toBe('chat-tab-1')
  })

  it('keeps newer explicit link navigation and reserves a separate Files destination', async () => {
    const uri = 'gfs://main/acacacacacacacacacacacacacacacac'
    let workspaceTabs = openFilesTab(createWorkspaceTabsState('chat-tab-1'), {
      id: 'files-root',
      path: null,
      title: 'Files root',
    })
    workspaceTabs = selectWorkspaceTab(workspaceTabs, 'chat-tab-1')
    currentController = makeController({
      initialExperienceLoading: false,
      workspaceTabs,
    })
    render(<App />)
    await waitFor(() => expect(emitGfsDeepLink).not.toBeNull())

    const chatButton = screen.getByRole('button', { name: 'New chat' })
    chatButton.focus()
    fireEvent.click(chatButton)
    expect(currentController.workspaceTabs.activeTabId).toBe('chat-tab-1')
    expect(testUserNavigationGeneration).toBeGreaterThan(0)
    const link = produceGfsResourceDeepLink(uri)
    expect(link.userNavigationGenerationAtActivation).toBe(testUserNavigationGeneration)
    act(() => emitGfsDeepLink?.(link))

    await confirmPendingGfsLink()
    await waitFor(() =>
      expect(currentController.activateGfsResourceNavigation).toHaveBeenCalledOnce()
    )
    const destinationTab = currentController.workspaceTabs.tabs.find(
      tab => tab.kind === 'files' && tab.id !== 'files-root'
    )
    expect(destinationTab?.id).toBeTruthy()
    const activeTabButton = screen
      .getByRole('toolbar', { name: 'Workspace tabs' })
      .querySelector('button[aria-pressed="true"]')
    expect(activeTabButton?.getAttribute('aria-label')).toBe('Files')
    expect(currentController.workspaceTabs.tabs).toHaveLength(3)
    expect(currentController.workspaceTabs.activeTabId).not.toBe('files-root')
    expect(
      currentController.workspaceTabs.tabs.find(tab => tab.id === 'files-root')?.files?.path
    ).toBeNull()
    expect(screen.getByTestId('files-page-surface').getAttribute('data-tab-id')).toBe(
      currentController.workspaceTabs.activeTabId
    )
    expect(filesPageHarness.props?.pendingGfsDeepLink).toEqual({ id: link.id, uri })
    expect(filesPageHarness.resolveRequests).toEqual([])
    expect(acknowledgeGfsDeepLink).not.toHaveBeenCalled()
  })

  it('creates a destination for an accepted link when no Files tab exists', async () => {
    const uri = 'gfs://main/adadadadadadadadadadadadadadadad'
    const queue = new GfsResourceDeepLinkQueue()
    const link = produceGfsResourceDeepLink(uri, queue)
    const producerResource = await resolveResource(
      resolvedFile('adadadadadadadadadadadadadadadad', 'linked-note.md')
    )
    resolveGfsResource.mockResolvedValue(producerResource)
    acknowledgeGfsDeepLink.mockImplementation(async id => {
      queue.acknowledge(id)
    })
    filesPageHarness.resolveOnDeepLink = true
    currentController = makeController({ initialExperienceLoading: false })
    render(<App />)
    await waitFor(() => expect(emitGfsDeepLink).not.toBeNull())

    act(() => emitGfsDeepLink?.(link))
    await confirmPendingGfsLink()
    await waitFor(() =>
      expect(currentController.activateGfsResourceNavigation).toHaveBeenCalledOnce()
    )

    const ownerId = currentController.workspaceTabs.activeTabId
    expect(ownerId).toBeTruthy()
    expect(currentController.workspaceTabs.tabs.filter(tab => tab.kind === 'files')).toHaveLength(1)
    expect(currentController.workspaceTabs.activeTabId).toBe(ownerId)
    expect(screen.getByTestId('files-page-surface').getAttribute('data-tab-id')).toBe(ownerId)
    await waitFor(() => expect(filesPageHarness.resolveRequests).toHaveLength(1))
    await waitFor(() =>
      expect(
        screen.getByTestId('files-page-surface').getAttribute('data-resolved-resource-uri')
      ).toBe(uri)
    )
    expect(filesPageHarness.props?.pendingGfsDeepLink).toBeNull()
    await waitFor(() => expect(acknowledgeGfsDeepLink).toHaveBeenCalledWith(link.id))
    expect(currentController.workspaceTabs.tabs.find(tab => tab.id === ownerId)?.files?.path).toBe(
      uri
    )
    expect(queue.list()).toEqual([])
    expect(acknowledgeGfsDeepLink).toHaveBeenCalledTimes(1)
  })

  it('does not replay a canceled destination when the user selects its tab later', async () => {
    const uri = 'gfs://main/aeaeaeaeaeaeaeaeaeaeaeaeaeaeaeae'
    const link = produceGfsResourceDeepLink(uri)
    const producerResource = await resolveResource(
      resolvedFile('aeaeaeaeaeaeaeaeaeaeaeaeaeaeaeae', 'stale.md')
    )
    let resolveLink!: (resource: unknown) => void
    resolveGfsResource.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveLink = resolve
        })
    )
    filesPageHarness.resolveOnDeepLink = true
    currentController = makeController({ initialExperienceLoading: false })
    render(<App />)
    await waitFor(() => expect(emitGfsDeepLink).not.toBeNull())

    act(() => emitGfsDeepLink?.(link))
    await confirmPendingGfsLink()
    await waitFor(() => expect(filesPageHarness.resolveRequests).toHaveLength(1))
    const ownerId = currentController.workspaceTabs.activeTabId
    expect(currentController.workspaceTabs.activeTabId).toBe(ownerId)

    fireEvent.click(screen.getByRole('button', { name: 'New chat' }))
    await waitFor(() => expect(acknowledgeGfsDeepLink).toHaveBeenCalledWith(link.id))
    await act(async () => {
      resolveLink(producerResource)
      await Promise.resolve()
    })
    expect(currentController.workspaceTabs.activeTabId).toBe('chat-tab-1')
    expect(currentController.workspaceTabs.tabs.find(tab => tab.id === ownerId)?.files?.path).toBe(
      null
    )
    expect(acknowledgeGfsDeepLink).toHaveBeenCalledTimes(1)
    expect(currentController.pushToast).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Files' }))
    expect(currentController.workspaceTabs.activeTabId).toBe(ownerId)
    expect(filesPageHarness.props?.pendingGfsDeepLink).toBeNull()
    expect(filesPageHarness.resolveRequests).toHaveLength(1)
    expect(acknowledgeGfsDeepLink).toHaveBeenCalledTimes(1)
  })

  it('keeps a later activation raw until the confirmed GFS read settles', async () => {
    const uriA = 'gfs://main/afafafafafafafafafafafafafafafaf'
    const uriB = 'gfs://main/bfbfbfbfbfbfbfbfbfbfbfbfbfbfbfbf'
    const queue = new GfsResourceDeepLinkQueue()
    const linkA = produceGfsResourceDeepLink(uriA, queue)
    const resourceA = await resolveResource(
      resolvedFile('afafafafafafafafafafafafafafafaf', 'older.md')
    )
    const resourceB = await resolveResource(
      resolvedFile('bfbfbfbfbfbfbfbfbfbfbfbfbfbfbfbf', 'newer.md')
    )
    const workspaceTabs = openFilesTab(createWorkspaceTabsState('chat-tab-1'), {
      id: 'files-owner',
      path: uriA,
      title: 'Files owner',
    })
    const deferred = new Map<string, (resource: unknown) => void>()
    resolveGfsResource.mockImplementation(
      (uri: string) =>
        new Promise(resolve => {
          deferred.set(uri, resolve)
        })
    )
    filesPageHarness.resolveOnDeepLink = true
    currentController = makeController({ initialExperienceLoading: false, workspaceTabs })
    render(<App />)
    await waitFor(() => expect(emitGfsDeepLink).not.toBeNull())

    act(() => emitGfsDeepLink?.(linkA))
    await confirmPendingGfsLink()
    await waitFor(() => expect(filesPageHarness.resolveRequests).toHaveLength(1))
    const linkB = produceGfsResourceDeepLink(uriB, queue)
    act(() => emitGfsDeepLink?.(linkB))
    expect(filesPageHarness.resolveRequests).toHaveLength(1)
    expect(filesPageHarness.props?.pendingGfsDeepLink).toEqual({ id: linkA.id, uri: uriA })
    expect(acknowledgeGfsDeepLink).not.toHaveBeenCalled()
    expect(queue.list()).toEqual([linkA, linkB])

    await act(async () => {
      deferred.get(uriA)?.(resourceA)
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => expect(acknowledgeGfsDeepLink).toHaveBeenCalledWith(linkA.id))
    await confirmPendingGfsLink()
    await waitFor(() => expect(filesPageHarness.resolveRequests).toHaveLength(2))
    expect(filesPageHarness.resolveRequests[1]).toEqual({
      id: linkB.id,
      tabId: 'files-owner',
      uri: uriB,
    })
    expect(filesPageHarness.props?.pendingGfsDeepLink).toEqual({ id: linkB.id, uri: uriB })
    expect(acknowledgeGfsDeepLink).toHaveBeenCalledTimes(1)

    await act(async () => {
      deferred.get(uriB)?.(resourceB)
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => expect(acknowledgeGfsDeepLink).toHaveBeenCalledWith(linkB.id))
    expect(acknowledgeGfsDeepLink).toHaveBeenCalledTimes(2)
    expect(
      currentController.workspaceTabs.tabs.find(tab => tab.id === 'files-owner')?.files?.path
    ).toBe(uriB)
    expect(currentController.pushToast).not.toHaveBeenCalled()
  })

  it('keeps Files B selected and unchanged when a link owned by Files A resolves late', async () => {
    const uriA = 'gfs://main/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const uriB = 'gfs://main/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    const linkA = produceGfsResourceDeepLink(uriA)
    const producerResource = await resolveResource(
      resolvedFile('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'linked-note.md')
    )
    let resolveA!: (resource: unknown) => void
    const deferredA = new Promise<unknown>(resolve => {
      resolveA = resolve
    })
    resolveGfsResource.mockImplementation(() => deferredA)
    filesPageHarness.resolveOnDeepLink = true

    let workspaceTabs = openFilesTab(createWorkspaceTabsState('chat-tab-1'), {
      id: 'files-a',
      path: uriA,
      title: 'Files A',
    })
    workspaceTabs = openFilesTab(workspaceTabs, {
      id: 'files-b',
      path: uriB,
      title: 'Files B',
    })
    workspaceTabs = { ...workspaceTabs, activeTabId: 'files-a' }
    currentController = makeController({
      initialExperienceLoading: false,
      workspaceTabs,
    })
    render(<App />)
    await waitFor(() => expect(emitGfsDeepLink).not.toBeNull())

    act(() => emitGfsDeepLink?.(linkA))
    await confirmPendingGfsLink()
    await waitFor(() => expect(filesPageHarness.resolveRequests).toHaveLength(1))
    expect(filesPageHarness.resolveRequests[0]).toEqual({
      id: linkA.id,
      tabId: 'files-a',
      uri: uriA,
    })
    expect(screen.getByRole('button', { name: 'Files A' }).getAttribute('aria-pressed')).toBe(
      'true'
    )

    const filesBTabButton = screen.getByRole('button', { name: 'Files B' })
    filesBTabButton.focus()
    fireEvent.click(filesBTabButton)
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Files B' }).getAttribute('aria-pressed')).toBe(
        'true'
      )
    )
    expect(screen.getByTestId('files-page-surface').getAttribute('data-saved-route')).toBe(uriB)

    await act(async () => {
      resolveA(producerResource)
      await Promise.resolve()
      await Promise.resolve()
    })

    const activeTabButton = screen
      .getByRole('toolbar', { name: 'Workspace tabs' })
      .querySelector('button[aria-pressed="true"]')
    expect(activeTabButton?.getAttribute('aria-label')).toBe('Files B')
    expect(
      currentController.workspaceTabs.tabs.find(tab => tab.id === 'files-b')?.files?.path
    ).toBe(uriB)
    expect(screen.queryByTestId('files-page-surface')?.getAttribute('data-tab-id')).toBe('files-b')
    expect(screen.queryByTestId('files-page-surface')?.getAttribute('data-saved-route')).toBe(uriB)
    expect(
      screen.queryByTestId('files-page-surface')?.getAttribute('data-pending-resource-uri')
    ).toBe('')
    expect(document.activeElement).toBe(filesBTabButton)
    expect(filesPageHarness.resolveRequests).toEqual([
      { id: linkA.id, tabId: 'files-a', uri: uriA },
    ])
    expect(acknowledgeGfsDeepLink).toHaveBeenCalledTimes(1)
    expect(acknowledgeGfsDeepLink).toHaveBeenCalledWith(linkA.id)
    expect(currentController.pushToast).not.toHaveBeenCalled()
    expect(currentController.activateGfsResourceNavigation).toHaveBeenCalledTimes(1)
  })

  it('settles a pending link when its owner explicitly navigates within Files', async () => {
    const ownerUri = 'gfs://main/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const link = produceGfsResourceDeepLink('gfs://main/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')
    const producerResource = await resolveResource(
      resolvedFile('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'linked-note.md')
    )
    let resolveLink!: (resource: unknown) => void
    resolveGfsResource.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveLink = resolve
        })
    )
    filesPageHarness.resolveOnDeepLink = true
    const workspaceTabs = openFilesTab(createWorkspaceTabsState('chat-tab-1'), {
      id: 'files-owner',
      path: ownerUri,
      title: 'Files owner',
    })
    currentController = makeController({ initialExperienceLoading: false, workspaceTabs })
    render(<App />)
    await waitFor(() => expect(emitGfsDeepLink).not.toBeNull())

    act(() => emitGfsDeepLink?.(link))
    await confirmPendingGfsLink()
    await waitFor(() => expect(filesPageHarness.resolveRequests).toHaveLength(1))
    expect(filesPageHarness.props?.pendingGfsDeepLink).toEqual({ id: link.id, uri: link.uri })
    expect(filesPageHarness.pendingGfsUri).toBe(ownerUri)

    act(() => filesPageHarness.props?.onExplicitNavigationIntent?.())
    await waitFor(() => expect(acknowledgeGfsDeepLink).toHaveBeenCalledOnce())
    await waitFor(() => expect(filesPageHarness.props?.pendingGfsDeepLink).toBeNull())
    expect(filesPageHarness.pendingGfsUri).toBe(ownerUri)
    expect(currentController.navigationIntentSequence).toBeGreaterThan(1)
    act(() => filesPageHarness.props?.onLocationChange?.(null, 'Files'))

    await act(async () => {
      resolveLink(producerResource)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(currentController.workspaceTabs.activeTabId).toBe('files-owner')
    expect(
      currentController.workspaceTabs.tabs.find(tab => tab.id === 'files-owner')?.files?.path
    ).toBeNull()
    expect(filesPageHarness.resolveRequests).toHaveLength(1)
    expect(acknowledgeGfsDeepLink).toHaveBeenCalledOnce()
    expect(acknowledgeGfsDeepLink).toHaveBeenCalledWith(link.id)
    expect(currentController.pushToast).not.toHaveBeenCalled()
  })

  it.each([403, 404, 410, 503])(
    'does not surface a late HTTP %i result on Files B after the user selects it',
    async status => {
      const uriA = 'gfs://main/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
      const uriB = 'gfs://main/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
      const linkA = produceGfsResourceDeepLink(uriA)
      const errorMessage = await produceDeniedGfsMessage(
        uriA,
        { code: 'resource_unavailable', message: 'resource is unavailable' },
        status
      )
      expect(errorMessage).toContain(`httpStatus=${status}`)
      let rejectA!: (error: Error) => void
      resolveGfsResource.mockImplementation(
        () =>
          new Promise((_, reject) => {
            rejectA = reject
          })
      )
      filesPageHarness.resolveOnDeepLink = true

      let workspaceTabs = openFilesTab(createWorkspaceTabsState('chat-tab-1'), {
        id: 'files-a',
        path: uriA,
        title: 'Files A',
      })
      workspaceTabs = openFilesTab(workspaceTabs, {
        id: 'files-b',
        path: uriB,
        title: 'Files B',
      })
      workspaceTabs = { ...workspaceTabs, activeTabId: 'files-a' }
      currentController = makeController({ initialExperienceLoading: false, workspaceTabs })
      render(<App />)
      await waitFor(() => expect(emitGfsDeepLink).not.toBeNull())

      act(() => emitGfsDeepLink?.(linkA))
      await confirmPendingGfsLink()
      await waitFor(() => expect(filesPageHarness.resolveRequests).toHaveLength(1))
      fireEvent.click(screen.getByRole('button', { name: 'Files B' }))
      await waitFor(() => expect(acknowledgeGfsDeepLink).toHaveBeenCalledTimes(1))

      await act(async () => {
        rejectA(new Error(errorMessage))
        await Promise.resolve()
      })

      expect(
        screen
          .getByRole('toolbar', { name: 'Workspace tabs' })
          .querySelector('button[aria-pressed="true"]')
          ?.getAttribute('aria-label')
      ).toBe('Files B')
      expect(
        currentController.workspaceTabs.tabs.find(tab => tab.id === 'files-b')?.files?.path
      ).toBe(uriB)
      expect(
        screen.queryByTestId('files-page-surface')?.getAttribute('data-pending-resource-uri')
      ).toBe('')
      expect(acknowledgeGfsDeepLink).toHaveBeenCalledTimes(1)
      expect(acknowledgeGfsDeepLink).toHaveBeenCalledWith(linkA.id)
      expect(currentController.pushToast).not.toHaveBeenCalled()
    }
  )

  it.each([
    {
      sequence: ['Files B', 'Files C'],
      expectedLabel: 'Files C',
      expectedTabId: 'files-c',
    },
    { sequence: ['New chat'], expectedLabel: 'New chat', expectedTabId: 'chat-tab-1' },
    {
      sequence: ['Files B', 'Files A'],
      expectedLabel: 'Files A',
      expectedTabId: 'files-a',
    },
  ])(
    'preserves the final explicit selection for $sequence after the canceled link resolves',
    async ({ sequence, expectedLabel, expectedTabId }) => {
      const uriA = 'gfs://main/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
      const uriB = 'gfs://main/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
      const uriC = 'gfs://main/cccccccccccccccccccccccccccccccc'
      const linkA = produceGfsResourceDeepLink(uriA)
      const producerResource = await resolveResource(
        resolvedFile('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'linked-note.md')
      )
      let resolveA!: (resource: unknown) => void
      resolveGfsResource.mockImplementation(
        () =>
          new Promise(resolve => {
            resolveA = resolve
          })
      )
      filesPageHarness.resolveOnDeepLink = true

      let workspaceTabs = createWorkspaceTabsState('chat-tab-1')
      workspaceTabs = openFilesTab(workspaceTabs, { id: 'files-a', path: uriA, title: 'Files A' })
      workspaceTabs = openFilesTab(workspaceTabs, { id: 'files-b', path: uriB, title: 'Files B' })
      workspaceTabs = openFilesTab(workspaceTabs, { id: 'files-c', path: uriC, title: 'Files C' })
      workspaceTabs = { ...workspaceTabs, activeTabId: 'files-a' }
      currentController = makeController({ initialExperienceLoading: false, workspaceTabs })
      render(<App />)
      await waitFor(() => expect(emitGfsDeepLink).not.toBeNull())
      act(() => emitGfsDeepLink?.(linkA))
      await confirmPendingGfsLink()
      await waitFor(() => expect(filesPageHarness.resolveRequests).toHaveLength(1))

      let finalButton: HTMLElement | null = null
      for (const label of sequence) {
        const button = screen.getByRole('button', { name: label })
        button.focus()
        fireEvent.click(button)
        finalButton = button
      }
      await waitFor(() => expect(acknowledgeGfsDeepLink).toHaveBeenCalledTimes(1))
      expect(
        screen
          .getByRole('toolbar', { name: 'Workspace tabs' })
          .querySelector('button[aria-pressed="true"]')
          ?.getAttribute('aria-label')
      ).toBe(expectedLabel)

      await act(async () => {
        resolveA(producerResource)
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(
        screen
          .getByRole('toolbar', { name: 'Workspace tabs' })
          .querySelector('button[aria-pressed="true"]')
          ?.getAttribute('aria-label')
      ).toBe(expectedLabel)
      expect(currentController.workspaceTabs.activeTabId).toBe(expectedTabId)
      expect(document.activeElement).toBe(finalButton)
      expect(filesPageHarness.resolveRequests).toHaveLength(1)
      expect(acknowledgeGfsDeepLink).toHaveBeenCalledTimes(1)
      expect(acknowledgeGfsDeepLink).toHaveBeenCalledWith(linkA.id)
      expect(currentController.pushToast).not.toHaveBeenCalled()
      expect(
        currentController.workspaceTabs.tabs.find(tab => tab.id === 'files-b')?.files?.path
      ).toBe(uriB)
    }
  )

  it('cancels the owner request when Files A closes before its resolver settles', async () => {
    const uriA = 'gfs://main/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const uriB = 'gfs://main/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    const linkA = produceGfsResourceDeepLink(uriA)
    const producerResource = await resolveResource(
      resolvedFile('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'linked-note.md')
    )
    let resolveA!: (resource: unknown) => void
    resolveGfsResource.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveA = resolve
        })
    )
    filesPageHarness.resolveOnDeepLink = true
    let workspaceTabs = createWorkspaceTabsState('chat-tab-1')
    workspaceTabs = openFilesTab(workspaceTabs, { id: 'files-a', path: uriA, title: 'Files A' })
    workspaceTabs = openFilesTab(workspaceTabs, { id: 'files-b', path: uriB, title: 'Files B' })
    workspaceTabs = { ...workspaceTabs, activeTabId: 'files-a' }
    currentController = makeController({ initialExperienceLoading: false, workspaceTabs })
    render(<App />)
    await waitFor(() => expect(emitGfsDeepLink).not.toBeNull())
    act(() => emitGfsDeepLink?.(linkA))
    await confirmPendingGfsLink()
    await waitFor(() => expect(filesPageHarness.resolveRequests).toHaveLength(1))

    fireEvent.click(screen.getByRole('button', { name: 'Close Files A' }))
    const activeAfterClose = screen
      .getByRole('toolbar', { name: 'Workspace tabs' })
      .querySelector('button[aria-pressed="true"]')
    const activeLabelAfterClose = activeAfterClose?.getAttribute('aria-label')
    await waitFor(() => expect(acknowledgeGfsDeepLink).toHaveBeenCalledTimes(1))
    await act(async () => {
      resolveA(producerResource)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(screen.queryByRole('button', { name: 'Files A' })).toBeNull()
    expect(
      screen
        .getByRole('toolbar', { name: 'Workspace tabs' })
        .querySelector('button[aria-pressed="true"]')
        ?.getAttribute('aria-label')
    ).toBe(activeLabelAfterClose)
    expect(filesPageHarness.resolveRequests).toHaveLength(1)
    expect(currentController.workspaceTabs.tabs.some(tab => tab.id === 'files-a')).toBe(false)
    expect(acknowledgeGfsDeepLink).toHaveBeenCalledWith(linkA.id)
    expect(currentController.pushToast).not.toHaveBeenCalled()
  })

  it('admits a queued newer activation only after the current destination settles', async () => {
    const uriA = 'gfs://main/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const uriB = 'gfs://main/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    const queue = new GfsResourceDeepLinkQueue()
    const linkA = produceGfsResourceDeepLink(uriA, queue)
    const linkB = produceGfsResourceDeepLink(uriB, queue)
    const resourceA = await resolveResource(
      resolvedFile('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'older.md')
    )
    const resourceB = await resolveResource(
      resolvedFile('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'newer.md')
    )
    const deferred = new Map<string, (resource: unknown) => void>()
    resolveGfsResource.mockImplementation(
      (uri: string) =>
        new Promise(resolve => {
          deferred.set(uri, resolve)
        })
    )
    filesPageHarness.resolveOnDeepLink = true
    let workspaceTabs = createWorkspaceTabsState('chat-tab-1')
    workspaceTabs = openFilesTab(workspaceTabs, { id: 'files-a', path: uriA, title: 'Files A' })
    workspaceTabs = openFilesTab(workspaceTabs, { id: 'files-b', path: uriB, title: 'Files B' })
    workspaceTabs = { ...workspaceTabs, activeTabId: 'files-a' }
    currentController = makeController({ initialExperienceLoading: false, workspaceTabs })
    render(<App />)
    await waitFor(() => expect(emitGfsDeepLink).not.toBeNull())

    act(() => emitGfsDeepLink?.(linkA))
    await confirmPendingGfsLink()
    await waitFor(() => expect(filesPageHarness.resolveRequests).toHaveLength(1))
    act(() => emitGfsDeepLink?.(linkB))
    expect(filesPageHarness.resolveRequests).toHaveLength(1)
    expect(acknowledgeGfsDeepLink).not.toHaveBeenCalled()
    expect(queue.list()).toEqual([linkA, linkB])

    await act(async () => {
      deferred.get(uriA)?.(resourceA)
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => expect(acknowledgeGfsDeepLink).toHaveBeenCalledWith(linkA.id))
    await confirmPendingGfsLink()
    await waitFor(() => expect(filesPageHarness.resolveRequests).toHaveLength(2))

    await act(async () => {
      deferred.get(uriB)?.(resourceB)
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => expect(acknowledgeGfsDeepLink).toHaveBeenCalledWith(linkB.id))

    expect(currentController.workspaceTabs.activeTabId).toBe('files-a')
    expect(
      currentController.workspaceTabs.tabs.find(tab => tab.id === 'files-a')?.files?.path
    ).toBe(uriB)
    expect(filesPageHarness.resolveRequests).toHaveLength(2)
    expect(acknowledgeGfsDeepLink).toHaveBeenCalledTimes(2)
    expect(acknowledgeGfsDeepLink).toHaveBeenCalledWith(linkA.id)
    expect(acknowledgeGfsDeepLink).toHaveBeenCalledWith(linkB.id)
    expect(currentController.pushToast).not.toHaveBeenCalled()
  })

  it('keeps Files C selected after both canceled Files A and Files B links resolve', async () => {
    const uriA = 'gfs://main/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const uriB = 'gfs://main/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    const uriC = 'gfs://main/cccccccccccccccccccccccccccccccc'
    const queue = new GfsResourceDeepLinkQueue()
    const linkA = produceGfsResourceDeepLink(uriA, queue)
    let linkB: GfsResourceDeepLinkEnvelope
    const resourceA = await resolveResource(
      resolvedFile('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'older-a.md')
    )
    const resourceB = await resolveResource(
      resolvedFile('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'older-b.md')
    )
    const deferred = new Map<string, (resource: unknown) => void>()
    resolveGfsResource.mockImplementation(
      (uri: string) =>
        new Promise(resolve => {
          deferred.set(uri, resolve)
        })
    )
    filesPageHarness.resolveOnDeepLink = true

    let workspaceTabs = createWorkspaceTabsState('chat-tab-1')
    workspaceTabs = openFilesTab(workspaceTabs, { id: 'files-a', path: uriA, title: 'Files A' })
    workspaceTabs = openFilesTab(workspaceTabs, { id: 'files-b', path: uriB, title: 'Files B' })
    workspaceTabs = openFilesTab(workspaceTabs, { id: 'files-c', path: uriC, title: 'Files C' })
    workspaceTabs = { ...workspaceTabs, activeTabId: 'files-a' }
    currentController = makeController({ initialExperienceLoading: false, workspaceTabs })
    render(<App />)
    await waitFor(() => expect(emitGfsDeepLink).not.toBeNull())

    act(() => emitGfsDeepLink?.(linkA))
    await confirmPendingGfsLink()
    await waitFor(() => expect(filesPageHarness.resolveRequests).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: 'Files B' }))
    await waitFor(() => expect(acknowledgeGfsDeepLink).toHaveBeenCalledWith(linkA.id))

    linkB = produceGfsResourceDeepLink(uriB, queue)
    act(() => emitGfsDeepLink?.(linkB))
    await confirmPendingGfsLink()
    await waitFor(() => expect(filesPageHarness.resolveRequests).toHaveLength(2))
    expect(filesPageHarness.resolveRequests[1]).toEqual({
      id: linkB.id,
      tabId: 'files-b',
      uri: uriB,
    })
    fireEvent.click(screen.getByRole('button', { name: 'Files C' }))
    await waitFor(() => expect(acknowledgeGfsDeepLink).toHaveBeenCalledWith(linkB.id))

    await act(async () => {
      deferred.get(uriB)?.(resourceB)
      await Promise.resolve()
      deferred.get(uriA)?.(resourceA)
      await Promise.resolve()
    })

    const activeTabButton = screen
      .getByRole('toolbar', { name: 'Workspace tabs' })
      .querySelector('button[aria-pressed="true"]')
    expect(activeTabButton?.getAttribute('aria-label')).toBe('Files C')
    expect(currentController.workspaceTabs.activeTabId).toBe('files-c')
    expect(
      currentController.workspaceTabs.tabs.find(tab => tab.id === 'files-a')?.files?.path
    ).toBe(uriA)
    expect(
      currentController.workspaceTabs.tabs.find(tab => tab.id === 'files-b')?.files?.path
    ).toBe(uriB)
    expect(
      currentController.workspaceTabs.tabs.find(tab => tab.id === 'files-c')?.files?.path
    ).toBe(uriC)
    expect(acknowledgeGfsDeepLink).toHaveBeenCalledTimes(2)
    expect(acknowledgeGfsDeepLink).toHaveBeenCalledWith(linkA.id)
    expect(acknowledgeGfsDeepLink).toHaveBeenCalledWith(linkB.id)
    expect(currentController.pushToast).not.toHaveBeenCalled()
  })

  it('clears a pending resource link at logout and accepts a new link for the next principal', async () => {
    const queue = new GfsResourceDeepLinkQueue()
    const linkA = produceGfsResourceDeepLink('gfs://main/11111111111111111111111111111111', queue)
    clearPendingGfsDeepLinks.mockImplementation(() => Promise.resolve(queue.clear()))
    const pushToast = currentController.pushToast
    currentController = makeController({
      booting: true,
      initialExperienceLoading: false,
      authenticatedPrincipalIdentity: 'user-a:user-a@example.com',
      pushToast,
    })
    const { rerender } = render(<App />)
    await waitFor(() => expect(emitGfsDeepLink).not.toBeNull())
    act(() => emitGfsDeepLink?.(linkA))

    currentController = makeController({
      booting: false,
      initialExperienceLoading: false,
      isAuthenticated: false,
      authenticatedPrincipalIdentity: null,
      pushToast,
    })
    rerender(<App />)

    currentController = makeController({
      booting: false,
      initialExperienceLoading: false,
      authenticatedPrincipalIdentity: 'user-b:user-b@example.com',
      pushToast,
    })
    rerender(<App />)
    await waitFor(() => expect(clearPendingGfsDeepLinks).toHaveBeenCalledOnce())

    const linkB = produceGfsResourceDeepLink('gfs://main/22222222222222222222222222222222', queue)
    act(() => emitGfsDeepLink?.(linkB))
    await confirmPendingGfsLink()
    await waitFor(() =>
      expect(currentController.activateGfsResourceNavigation).toHaveBeenCalledOnce()
    )
    expect(filesPageHarness.props?.pendingGfsDeepLink).toEqual({ id: linkB.id, uri: linkB.uri })
  })

  it('clears pending resource links on a direct principal change', async () => {
    const queue = new GfsResourceDeepLinkQueue()
    const linkA = produceGfsResourceDeepLink('gfs://main/33333333333333333333333333333333', queue)
    clearPendingGfsDeepLinks.mockImplementation(() => Promise.resolve(queue.clear()))
    const pushToast = currentController.pushToast
    currentController = makeController({
      booting: true,
      initialExperienceLoading: false,
      authenticatedPrincipalIdentity: 'user-a:user-a@example.com',
      pushToast,
    })
    const { rerender } = render(<App />)
    await waitFor(() => expect(emitGfsDeepLink).not.toBeNull())
    act(() => emitGfsDeepLink?.(linkA))

    const openForB = vi.fn()
    currentController = makeController({
      booting: false,
      initialExperienceLoading: false,
      authenticatedPrincipalIdentity: 'user-b:user-b@example.com',
      openFilesSection: openForB,
      pushToast,
    })
    rerender(<App />)

    expect(openForB).not.toHaveBeenCalled()
    await waitFor(() => expect(clearPendingGfsDeepLinks).toHaveBeenCalledOnce())
  })

  it('ignores a cold pending-list response from the previous principal', async () => {
    const queue = new GfsResourceDeepLinkQueue()
    const staleLink = produceGfsResourceDeepLink(
      'gfs://main/44444444444444444444444444444444',
      queue
    )
    let resolveColdList!: (value: { links: GfsResourceDeepLinkEnvelope[] }) => void
    listPendingGfsDeepLinks.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveColdList = resolve
        })
    )
    clearPendingGfsDeepLinks.mockImplementation(() => Promise.resolve(queue.clear()))
    const pushToast = currentController.pushToast
    currentController = makeController({
      booting: true,
      initialExperienceLoading: false,
      authenticatedPrincipalIdentity: 'user-a:user-a@example.com',
      pushToast,
    })
    const { rerender } = render(<App />)
    await waitFor(() => expect(listPendingGfsDeepLinks).toHaveBeenCalledOnce())

    const openForB = vi.fn()
    currentController = makeController({
      booting: false,
      initialExperienceLoading: false,
      authenticatedPrincipalIdentity: 'user-b:user-b@example.com',
      openFilesSection: openForB,
      pushToast,
    })
    rerender(<App />)

    await act(async () => {
      resolveColdList({ links: [staleLink] })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(openForB).not.toHaveBeenCalled()
    await waitFor(() => expect(clearPendingGfsDeepLinks).toHaveBeenCalledOnce())
    expect(acknowledgeGfsDeepLink).not.toHaveBeenCalled()
  })

  it('deduplicates current-principal events and ignores stale acknowledgments', async () => {
    const queue = new GfsResourceDeepLinkQueue()
    const linkA = produceGfsResourceDeepLink('gfs://main/55555555555555555555555555555555', queue)
    clearPendingGfsDeepLinks.mockImplementation(() => Promise.resolve(queue.clear()))
    const pushToast = currentController.pushToast
    currentController = makeController({
      booting: false,
      initialExperienceLoading: false,
      authenticatedPrincipalIdentity: 'user-a:user-a@example.com',
      pushToast,
    })
    const { rerender } = render(<App />)
    await waitFor(() => expect(emitGfsDeepLink).not.toBeNull())
    act(() => emitGfsDeepLink?.(linkA))
    await waitFor(() => expect(confirmDialogHarness.props?.title).toBe('Open EvenDrive link?'))
    expect(currentController.activateGfsResourceNavigation).not.toHaveBeenCalled()
    await confirmPendingGfsLink()
    await waitFor(() =>
      expect(currentController.beginConfirmedGfsResourceNavigation).toHaveBeenCalledOnce()
    )
    const staleOutcome = filesPageHarness.props?.onPendingGfsDeepLinkOutcome
    expect(staleOutcome).toBeTypeOf('function')

    currentController = makeController({
      booting: false,
      initialExperienceLoading: false,
      authenticatedPrincipalIdentity: 'user-b:user-b@example.com',
      pushToast,
    })
    rerender(<App />)
    await waitFor(() => expect(clearPendingGfsDeepLinks).toHaveBeenCalledOnce())

    const linkB = produceGfsResourceDeepLink('gfs://main/66666666666666666666666666666666', queue)
    act(() => {
      emitGfsDeepLink?.(linkB)
      emitGfsDeepLink?.(linkB)
    })
    await confirmPendingGfsLink()
    await waitFor(() =>
      expect(currentController.activateGfsResourceNavigation).toHaveBeenCalledOnce()
    )

    act(() => staleOutcome?.(linkA.id, 'opened'))
    expect(acknowledgeGfsDeepLink).not.toHaveBeenCalled()
    expect(filesPageHarness.props?.pendingGfsDeepLink).toEqual({ id: linkB.id, uri: linkB.uri })
  })

  it('handles repeated Open route requests while FilesPage remains mounted', async () => {
    const workspaceTabs = openPreviewTab(createWorkspaceTabsState('chat-tab-1'), {
      id: 'preview-route-request',
      title: 'Quarterly report.md',
      gfsUri: 'gfs://main/77777777777777777777777777777777',
      fileKind: 'markdown',
      byteLength: 4,
    })
    const openFilesSection = vi.fn((path: string | null = null) => {
      currentController.setWorkspaceTabs(state => openFilesTab(state, { id: 'files-root', path }))
    })
    currentController = makeController({
      initialExperienceLoading: false,
      workspaceTabs,
      openFilesSection,
    })
    render(<App />)

    await waitFor(() => expect(previewPageHarness.props?.onOpenRoute).toBeTypeOf('function'))
    const openRoute = previewPageHarness.props?.onOpenRoute
    act(() => openRoute?.())
    await waitFor(() => expect(filesPageHarness.handledRouteRequestIds).toEqual([1]))
    expect(filesPageHarness.mountCount).toBe(1)

    act(() => openRoute?.())
    await waitFor(() => expect(filesPageHarness.handledRouteRequestIds).toEqual([1, 2]))
    expect(filesPageHarness.mountCount).toBe(1)
    expect(openFilesSection).toHaveBeenCalledTimes(2)
  })

  it('wires Preview rename through App and the real workspace controller', async () => {
    const resourceId = '77777777777777777777777777777777'
    const resourceUri = `gfs://main/${resourceId}`
    let serverName = 'report.png'
    let serverVersion = 1
    resolveGfsResource.mockImplementation(async (requestedUri: string) =>
      resolveResource(
        resolvedFile(resourceId, serverName, {
          gfsUri: requestedUri,
          parentResourceId: 'source-parent',
          version: serverVersion,
        })
      )
    )
    const existingBridge = window.clerum
    const { clerum } = installAppControllerClerum({
      me: { teamId: 'team-a', teamName: 'Team A' },
      teamDirectory: { items: [], currentTeamId: 'team-a' },
    })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      sandboxUi: existingBridge.sandboxUi,
      gfs: Object.assign(existingBridge.gfs, {
        affordances: vi.fn(async () =>
          delegationAffordances(new Set(['read', 'write', 'delete', 'manage_acl', 'share']), false)
        ),
        renameResource: vi.fn(async (_id: string, name: string) => {
          serverName = name
          serverVersion += 1
        }),
        downloadPreview: vi.fn(async () => ({
          bytes: new Uint8Array([137, 80, 78, 71]).buffer,
        })),
      }),
    })

    const actualControllerModule =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const actualPreviewModule =
      await vi.importActual<typeof import('@pages/FilePreviewPage')>('@pages/FilePreviewPage')
    previewPageHarness.actualPage = actualPreviewModule.FilePreviewPage
    previewPageHarness.renderActualPage = true
    const realController: { current: AppController | null } = { current: null }
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actualControllerModule.useAppController()
      return realController.current
    })

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    const workspaceTabs = openPreviewTab(realController.current!.workspaceTabs, {
      id: 'preview-rename-owner',
      title: 'report.png',
      gfsUri: resourceUri,
      fileKind: 'image',
      byteLength: 4,
      resourceVersion: 1,
    })
    act(() => realController.current?.setWorkspaceTabs(workspaceTabs))

    await screen.findByAltText('Preview of report.png')
    await waitFor(() => expect(window.clerum.gfs.affordances).toHaveBeenCalled())
    const titleRow = screen
      .getByRole('heading', { name: 'report.png', level: 2 })
      .closest('.da-gfs-preview-title-row')
    if (!titleRow) throw new Error('Preview title actions were not rendered')
    fireEvent.click(
      within(titleRow as HTMLElement).getByRole('button', { name: 'Options for report.png' })
    )
    fireEvent.click(
      within(screen.getByRole('menu', { name: 'Actions for report.png' })).getByRole('menuitem', {
        name: 'Rename',
      })
    )
    const dialog = await screen.findByRole('dialog', { name: 'Rename file' })
    fireEvent.change(within(dialog).getByLabelText('New name'), {
      target: { value: 'renamed-report.png' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(window.clerum.gfs.renameResource).toHaveBeenCalledTimes(1))

    await waitFor(() =>
      expect(
        realController.current?.workspaceTabs.tabs.find(tab => tab.id === 'preview-rename-owner')
          ?.title
      ).toBe('renamed-report.png')
    )
    expect(window.clerum.gfs.renameResource).toHaveBeenCalledWith(
      resourceId,
      'renamed-report.png',
      'main',
      1
    )
    expect(resolveGfsResource).toHaveBeenCalledWith(resourceUri)
    expect(realController.current?.workspaceTabs.activeTabId).toBe('preview-rename-owner')
    expect(
      realController.current?.workspaceTabs.tabs.find(tab => tab.id === 'preview-rename-owner')
        ?.preview?.gfsUri
    ).toBe(resourceUri)
    queryClient.clear()
  })

  // With universal-tabs an open app is a `kind:'app'` tab in the global strip, so
  // opening/closing an app no longer auto-collapses or restores the sidebar. The

  it('runs registered new-tab and composer-focus commands through existing chat selection', () => {
    currentController = makeController({
      initialExperienceLoading: false,
      selectedAgent: 'alpha',
    } as Partial<AppController>)
    render(<App />)

    act(() => emitCommand?.('chat.newTab'))
    expect(currentController.handleSelectChatAgent).toHaveBeenCalledWith('alpha', {
      selectLatest: false,
      navigationIntentAlreadyStarted: true,
    })

    // A shortcut on the agent already selected reveals its blank chat without
    // waking the host: only a click on the tab is a choice to wake it.
    act(() => emitCommand?.('composer.focus'))
    expect(currentController.handleSelectChatAgent).toHaveBeenLastCalledWith('alpha', {
      selectLatest: false,
      wake: false,
    })
  })

  it.each(['folder route', 'file preview'])(
    'seeds the new chat composer from an active %s',
    async source => {
      const resource =
        source === 'folder route'
          ? await resolveResource(
              resolvedDirectory('0123456789abcdef0123456789abcdef', 'Shared folder')
            )
          : await resolveResource(
              resolvedFile('abcdefabcdefabcdefabcdefabcdefab', 'Quarterly report.md')
            )
      const workspaceTabs =
        source === 'folder route'
          ? openFilesTab(createWorkspaceTabsState('chat-tab-1'), {
              id: 'files-tab',
              path: resource.gfsUri,
            })
          : openPreviewTab(createWorkspaceTabsState('chat-tab-1'), {
              id: 'preview-tab',
              title: resource.name,
              gfsUri: resource.gfsUri,
              fileKind: 'markdown',
              byteLength: 4,
            })

      const sendMessage = vi.fn().mockResolvedValue(undefined)
      currentController = makeController({
        initialExperienceLoading: false,
        selectedAgent: 'alpha',
        workspaceTabs,
        handleSendAgentMessage: sendMessage,
      } as Partial<AppController>)
      const view = render(<App />)

      act(() => emitCommand?.('chat.newTab'))

      const composerSurface = screen
        .getAllByTestId('chat-page-surface')
        .find(element => element.getAttribute('data-composer-draft') === resource.gfsUri) as
        | HTMLTextAreaElement
        | undefined
      if (!composerSurface)
        throw new Error('The rendered composer did not receive the resource draft')
      expect(composerSurface.getAttribute('data-composer-draft')).toBe(resource.gfsUri)
      expect(
        Number(composerSurface.getAttribute('data-composer-focus-request-id'))
      ).toBeGreaterThan(0)
      view.rerender(<App />)
      await waitFor(() => expect(composerSurface.value).toBe(resource.gfsUri))
      expect(sendMessage).not.toHaveBeenCalled()
    }
  )

  it('keeps the resource draft and focuses the composer when ChatPage selects an agent', async () => {
    const resource = await resolveResource(
      resolvedDirectory('0123456789abcdef0123456789abcdef', 'Shared folder')
    )
    const workspaceTabs = openFilesTab(createWorkspaceTabsState('chat-tab-1'), {
      id: 'files-tab',
      path: resource.gfsUri,
    })
    const sendMessage = vi.fn().mockResolvedValue(undefined)
    currentController = makeController({
      initialExperienceLoading: false,
      workspaceTabs,
      handleSendAgentMessage: sendMessage,
    } as Partial<AppController>)
    render(<App />)

    act(() => emitCommand?.('chat.newTab'))
    const composerSurface = screen.getByTestId('chat-page-surface') as HTMLTextAreaElement
    expect(composerSurface.value).toBe(resource.gfsUri)

    // ChatPage selects the latest agent after the route opens; model that same
    // state transition through the controller's existing selection action.
    act(() => currentController.handleSelectChatAgent('alpha', { selectLatest: false }))

    await waitFor(() => expect(composerSurface.value).toBe(resource.gfsUri))
    await waitFor(() =>
      expect((document.activeElement as HTMLElement).dataset.testid).toBe('chat-page-surface')
    )
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('routes contextual search to the current sandbox app without opening global search', async () => {
    currentController = makeController({
      initialExperienceLoading: false,
      navItem: DESKTOP_ROUTES.apps,
      selectedAgent: 'alpha',
    } as Partial<AppController>)
    render(<App />)
    const held = main.holdNextOpen()
    await launchLiveApp()
    await waitFor(() => expect(openSandboxUi).toHaveBeenCalledTimes(1))

    // Still opening: nothing to search yet.
    act(() => emitCommand?.('search.current'))
    expect(sandboxUiPageHarness.props?.localSearchRequestId).toBe(0)
    await act(async () => held().resolve())
    await waitForMounted()
    act(() => emitCommand?.('search.current'))
    expect(sandboxUiPageHarness.props?.localSearchRequestId).toBe(1)
    expect(appHeaderHarness.props?.searchFocusRequestId).toBe(0)

    await launchLiveApp({ appRef: 'ns/replacement', label: 'Replacement app', defaultPath: '/' })
    await waitFor(() => expect(openSandboxUi).toHaveBeenCalledTimes(2))
    await waitForMounted()
    act(() => emitCommand?.('search.current'))
    expect(sandboxUiPageHarness.props?.localSearchRequestId).toBe(2)
  })

  it('routes approved contextual palette actions through shell and app owners', async () => {
    currentController = makeController({ initialExperienceLoading: false })
    render(<App />)
    act(() => emitCommand?.('commands.open'))

    for (const [commandId, route] of [
      ['navigate.plugins', DESKTOP_ROUTES.plugins],
      ['navigate.connectors', DESKTOP_ROUTES.connectors],
      ['navigate.files', DESKTOP_ROUTES.files],
    ] as const) {
      act(() => commandPaletteHarness.props?.onExecute(commandId))
      expect(currentController.handleNavSelect).toHaveBeenLastCalledWith(route)
    }

    act(() => commandPaletteHarness.props?.onExecute('sidebar.toggle'))
    expect(sidebarHarness.props?.toggleRequestId).toBe(1)

    const held = main.holdNextOpen()
    await launchLiveApp()
    await waitFor(() => expect(openSandboxUi).toHaveBeenCalledTimes(1))
    act(() => emitCommand?.('commands.open'))
    expect(commandPaletteHarness.props?.isEligible('app.refresh')).toBe(false)
    await act(async () => held().resolve())
    await waitForMounted()
    expect(commandPaletteHarness.props?.isEligible('app.refresh')).toBe(true)

    // Refresh reloads the live view in place: no close, no new view.
    const first = main.openCall(0).launchId
    await act(async () => commandPaletteHarness.props?.onExecute('app.refresh'))
    await act(() => main.settle())
    expect(main.liveReloads()).toBe(1)
    expect(main.live()?.launchId).toBe(first)
    expect(openSandboxUi).toHaveBeenCalledTimes(1)
    expect(closeSandboxUi).not.toHaveBeenCalled()

    act(() => emitCommand?.('commands.open'))
    await act(async () => commandPaletteHarness.props?.onExecute('app.backToApps'))
    await waitFor(() => expect(embedState().owner).toBeNull())
    expect(closeSandboxUi).toHaveBeenLastCalledWith({ launchId: first })
  })

  afterEach(async () => {
    cleanup()
    resetComposerDraftStore()
    vi.useRealTimers()
    await main.dispose()
    vi.unstubAllGlobals()
  })

  // The deep link's launch reached main (`times` opens so far). Main mounts it
  // unless the test told the fake to hold or fail that open.
  async function waitForAppOpen(times = 1): Promise<void> {
    await waitFor(() => expect(openSandboxUi).toHaveBeenCalledTimes(times))
  }

  async function confirmPendingAppLink(): Promise<void> {
    await waitFor(() => expect(confirmDialogHarness.props?.title).toBe('Open app link?'))
    await act(async () => {
      confirmDialogHarness.props?.onConfirm()
      await Promise.resolve()
    })
  }

  it('acknowledges an authenticated app link when confirmation is cancelled', async () => {
    currentController = makeController({ initialExperienceLoading: false })
    render(<App />)
    await waitFor(() => expect(emitDeepLink).not.toBeNull())

    act(() => {
      emitDeepLink?.({ id: 1, appRef: 'ns/app' })
    })

    await waitFor(() => expect(confirmDialogHarness.props?.title).toBe('Open app link?'))
    await act(async () => {
      confirmDialogHarness.props?.onCancel()
      await Promise.resolve()
    })

    await waitFor(() => expect(acknowledgeDeepLink).toHaveBeenCalledWith(1))
    expect(currentController.handleNavSelect).not.toHaveBeenCalledWith(DESKTOP_ROUTES.apps)
    expect(openSandboxUi).not.toHaveBeenCalled()
  })

  it('drops the overlay signal in lockstep with the dialog when Retry is chosen', async () => {
    // T5: the deep-link overlay signal and the dialog derive from one App-level
    // expression, so this pins that Retry (the failure dialog's onConfirm ->
    // handleRetryFailedSandboxUiDeepLink) never leaves the embed hidden with a
    // dialog still owning the screen, nor a dialog on screen with the embed
    // shown. The invariant asserted: a mounted deep-link dialog implies the
    // signal is raised, and once the signal drops no deep-link dialog is
    // mounted. Retry is distinct from Dismiss here — it must not acknowledge
    // the link, it re-drives the open.
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const ensureTeamContext = vi.fn(async () => {
      throw Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' })
    })
    currentController = makeController({
      initialExperienceLoading: false,
      navItem: DESKTOP_ROUTES.apps,
      handleEnsureTeamContext: ensureTeamContext,
    })
    render(<App />)
    await waitFor(() => expect(emitDeepLink).not.toBeNull())

    act(() => {
      emitDeepLink?.({ id: 1, appRef: 'ns/app', teamId: 'team-b' })
    })
    await confirmPendingAppLink()

    for (const delay of [1_000, 2_000, 4_000, 8_000, 15_000]) {
      await act(async () => {
        vi.advanceTimersByTime(delay)
        await Promise.resolve()
      })
    }

    // Failure dialog is up: a mounted deep-link dialog must keep the signal
    // raised so the native WebContentsView does not paint over it.
    await waitFor(() =>
      expect(confirmDialogHarness.props?.title).toBe('App link could not be opened')
    )
    expect(confirmDialogHarness.mountedCount).toBeGreaterThan(0)
    expect(sandboxUiPageHarness.props?.deepLinkShellOverlayOpen).toBe(true)

    const ensureCallsBeforeRetry = ensureTeamContext.mock.calls.length

    // Retry — the failure dialog's onConfirm, not onCancel.
    await act(async () => {
      confirmDialogHarness.props?.onConfirm()
      await Promise.resolve()
    })

    // Retry clears the failure and re-drives the open in the same commit the
    // predicates go null, so the dialog unmounts as the signal drops. The
    // dialog value and the overlay signal are a single derived expression, so
    // they move in lockstep by construction. The assertions below check the
    // settled final state (dialog unmounted, signal false), not each render
    // frame. Retry never acknowledges (that is Dismiss).
    await waitFor(() => expect(sandboxUiPageHarness.props?.deepLinkShellOverlayOpen).toBe(false))
    expect(confirmDialogHarness.mountedCount).toBe(0)
    expect(acknowledgeDeepLink).not.toHaveBeenCalled()
    // The retry actually re-attempted the open (handleRetryFailedSandboxUiDeepLink
    // ran), rather than just tearing the dialog down.
    expect(ensureTeamContext.mock.calls.length).toBeGreaterThan(ensureCallsBeforeRetry)
  })

  it('preserves the originating chat workspace when an unavailable cross-team link rolls back', async () => {
    currentController = makeController({
      initialExperienceLoading: false,
      navItem: DESKTOP_ROUTES.chat,
      selectedAgent: 'alpha',
      activeChatId: 'chat-1',
    } as Partial<AppController>)
    render(<App />)
    await waitFor(() => expect(emitDeepLink).not.toBeNull())
    const originWorkspace = currentController.workspaceTabs

    act(() => {
      emitDeepLink?.({ id: 1, appRef: 'ns/missing', teamId: 'team-b' })
    })
    await confirmPendingAppLink()

    await waitFor(() => expect(acknowledgeDeepLink).toHaveBeenCalledWith(1))
    // Team rolled back to the original, then the origin chat re-selected.
    expect(currentController.handleEnsureTeamContext).toHaveBeenNthCalledWith(2, {
      teamId: 'team-a',
      announce: true,
      navigationIntentSequence: 1,
    })
    expect(currentController.workspaceTabs).toEqual(originWorkspace)
    expect(currentController.selectedAgent).toBe('alpha')
  })

  it('restores a team-A-only selection after a produced unavailable app link rolls back', async () => {
    const existingBridge = window.clerum
    let activeTeamId = 'team-a'
    const { clerum, handle } = installAppControllerClerum({
      me: { teamId: 'team-a', teamName: 'Team A' },
      teamDirectory: { items: [], currentTeamId: 'team-a' },
    })
    handle.teamDirectory.mockImplementation(async () => ({
      items: [],
      currentTeamId: activeTeamId,
    }))
    const catalogFor = (teamId: string, agentName: string): AccessCatalog => ({
      userId: HARNESS_ME.id,
      teamId,
      userContextIds: [],
      userAgentNames: [],
      teamContextIds: [],
      teamAgentNames: [agentName],
      contextIds: [],
      agentNames: [agentName],
      mcpServersByAgent: {},
      agentContextByName: { [agentName]: null },
      agentProviderByName: { [agentName]: null },
      agentDisplayByName: { [agentName]: agentName },
    })
    const switchTeamProducer = handle.switchTeam.getMockImplementation() as unknown as
      | ((teamId: string) => Promise<{ authenticated: boolean; me: unknown | null }>)
      | undefined
    if (!switchTeamProducer) throw new Error('The team-switch producer was not installed')
    handle.switchTeam.mockImplementation(async (teamId: string) => {
      activeTeamId = teamId
      return switchTeamProducer(teamId)
    })
    const switchTeam = handle.switchTeam
    const refreshCatalog = vi.fn(async () =>
      activeTeamId === 'team-a'
        ? catalogFor('team-a', 'team-a-only-agent')
        : catalogFor('team-b', 'team-b-only-agent')
    )
    Object.assign(window.clerum.access, { refreshCatalog })

    let resolveApps!: (value: { apps: [] }) => void
    let targetAppsLoading = false
    const pendingAppsResult = () =>
      new Promise<{ apps: [] }>(resolve => {
        resolveApps = resolve
      })
    let targetAppsResult = pendingAppsResult()
    listApps.mockResolvedValue({ apps: [] })
    const queue = new SandboxUiDeepLinkQueue()
    acknowledgeDeepLink.mockImplementation(async (id: number) => queue.acknowledge(id))
    const appBridge = existingBridge
    Object.assign(clerum, {
      shortcuts: appBridge.shortcuts,
      app: appBridge.app,
      gfs: appBridge.gfs,
      sandboxUi: {
        ...appBridge.sandboxUi,
        listPendingDeepLinks: vi.fn(async () => ({ links: [] })),
        onDeepLink: vi.fn((callback: (link: SandboxUiDeepLinkEnvelope) => void) => {
          emitDeepLink = callback
          return vi.fn()
        }),
        acknowledgeDeepLink,
      },
    })

    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    const restoredWorkspaceTabs: WorkspaceState[] = []
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      const restoreWorkspaceNavigation = realController.current.restoreWorkspaceNavigation
      realController.current.restoreWorkspaceNavigation = (snapshot, expectedIntentSequence) => {
        restoredWorkspaceTabs.push(snapshot.workspaceTabs)
        return restoreWorkspaceNavigation(snapshot, expectedIntentSequence)
      }
      return realController.current
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    await waitFor(() =>
      expect(
        queryClient.getQueryData<AccessCatalog>(desktopQueryKeys.accessCatalog)?.teamAgentNames
      ).toEqual(['team-a-only-agent'])
    )
    act(() => {
      realController.current?.handleSelectChatAgent('team-a-only-agent', {
        selectLatest: false,
      })
    })
    expect(realController.current?.selectedAgent).toBe('team-a-only-agent')
    await waitFor(() => expect(emitDeepLink).not.toBeNull())

    listApps.mockClear()
    targetAppsLoading = false
    listApps.mockImplementation(async () => {
      targetAppsLoading = true
      return targetAppsResult
    })

    const target = parseSandboxUiDeepLink(
      buildSandboxUiDeepLink({ recipeNs: 'ns', recipeName: 'missing', teamId: 'team-b' })
    )
    if (!target) throw new Error('The production app-link parser rejected the fixture URL')
    const producedLink = queue.enqueue(target)
    act(() => emitDeepLink?.(producedLink))
    await confirmPendingAppLink()
    const originWorkspace = realController.current?.workspaceTabs
    await waitFor(() => expect(switchTeam).toHaveBeenCalledWith('team-b'))
    await waitFor(() => expect(targetAppsLoading).toBe(true))
    await waitFor(() => expect(realController.current?.currentTeamId).toBe('team-b'))
    await waitFor(() =>
      expect(
        queryClient.getQueryData<AccessCatalog>(desktopQueryKeys.accessCatalog)?.teamAgentNames
      ).toEqual(['team-b-only-agent'])
    )
    expect(switchTeam).toHaveBeenCalledWith('team-b')
    await act(async () => {
      resolveApps({ apps: [] })
    })

    await waitFor(() => expect(realController.current?.currentTeamId).toBe('team-a'))
    await waitFor(() => expect(acknowledgeDeepLink).toHaveBeenCalledWith(producedLink.id))
    expect(realController.current?.workspaceTabs).toEqual(originWorkspace)
    expect(realController.current?.selectedAgent).toBe('team-a-only-agent')
    expect(restoredWorkspaceTabs).toEqual([originWorkspace])
    expect(switchTeam).toHaveBeenNthCalledWith(1, 'team-b')
    expect(switchTeam).toHaveBeenNthCalledWith(2, 'team-a')
    // Reaching this assertion proves the real controller completed a successful
    // rollback before checking the next handoff count.
    expect(switchTeam).toHaveBeenCalledTimes(2)

    targetAppsLoading = false
    targetAppsResult = pendingAppsResult()
    const explicitTarget = parseSandboxUiDeepLink(
      buildSandboxUiDeepLink({
        recipeNs: 'ns',
        recipeName: 'missing-after-selection',
        teamId: 'team-b',
      })
    )
    if (!explicitTarget) throw new Error('The production app-link parser rejected the fixture URL')
    const explicitLink = queue.enqueue(explicitTarget)
    act(() => emitDeepLink?.(explicitLink))
    await confirmPendingAppLink()
    await waitFor(() => expect(targetAppsLoading).toBe(true))
    await waitFor(() => expect(realController.current?.currentTeamId).toBe('team-b'))
    await waitFor(() =>
      expect(
        queryClient.getQueryData<AccessCatalog>(desktopQueryKeys.accessCatalog)?.teamAgentNames
      ).toEqual(['team-b-only-agent'])
    )
    expect(switchTeam).toHaveBeenCalledTimes(3)
    expect(switchTeam).toHaveBeenNthCalledWith(3, 'team-b')
    act(() => {
      realController.current?.handleSelectChatAgent('team-b-only-agent', {
        selectLatest: false,
      })
    })
    expect(realController.current?.selectedAgent).toBe('team-b-only-agent')
    await act(async () => {
      resolveApps({ apps: [] })
    })
    await waitFor(() => expect(acknowledgeDeepLink).toHaveBeenCalledWith(explicitLink.id))
    expect(realController.current?.currentTeamId).toBe('team-b')
    expect(realController.current?.selectedAgent).toBe('team-b-only-agent')
    expect(restoredWorkspaceTabs).toEqual([originWorkspace])
  })

  it('keeps a same-team starting app link alive from an active Chat conversation', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const existingBridge = window.clerum
    const { clerum } = installAppControllerClerum({
      me: { teamId: 'team-a', teamName: 'Team A' },
      teamDirectory: { items: [], currentTeamId: 'team-a' },
    })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: {
        ...existingBridge.sandboxUi,
        listPendingDeepLinks: vi.fn(async () => ({ links: [] })),
        onDeepLink: vi.fn((callback: (link: SandboxUiDeepLinkEnvelope) => void) => {
          emitDeepLink = callback
          return vi.fn()
        }),
        acknowledgeDeepLink,
      },
    })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    let restoredOriginChatCalls = 0
    vi.mocked(useAppController).mockImplementation(() => {
      const controller = actual.useAppController()
      realController.current = {
        ...controller,
        handleSelectChatAgent: (...args) => {
          const options = args[1]
          if (options?.chatId === 'origin-chat' && options.navigationIntentAlreadyStarted) {
            restoredOriginChatCalls += 1
          }
          return controller.handleSelectChatAgent(...args)
        },
      }
      return realController.current
    })
    const queue = new SandboxUiDeepLinkQueue()
    acknowledgeDeepLink.mockImplementation(async id => queue.acknowledge(id))
    let ready = false
    listApps.mockImplementation(async () => ({
      apps: [
        {
          appRef: 'ns/app',
          title: 'Linked App',
          defaultPath: '/',
          ready,
          phase: ready ? 'active' : 'deploying',
        },
      ],
    }))
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    act(() => {
      realController.current?.handleSelectChatAgent('agent-x', {
        chatId: 'origin-chat',
        title: 'Origin conversation',
        selectLatest: false,
      })
    })
    await waitFor(() => expect(realController.current?.activeChatId).toBe('origin-chat'))
    await waitFor(() => expect(emitDeepLink).not.toBeNull())

    listApps.mockClear()
    const originIntent = realController.current?.navigationIntentSequence
    const target = parseSandboxUiDeepLink(
      buildSandboxUiDeepLink({ recipeNs: 'ns', recipeName: 'app', teamId: 'team-a' })
    )
    if (!target) throw new Error('The production app-link parser rejected the fixture URL')
    const link = queue.enqueue(target)
    act(() => emitDeepLink?.(link))
    await confirmPendingAppLink()
    await waitFor(() => expect(listApps).toHaveBeenCalledTimes(1))
    await act(async () => Promise.resolve())

    expect(acknowledgeDeepLink).not.toHaveBeenCalled()
    expect(openSandboxUi).not.toHaveBeenCalled()
    expect(realController.current?.navigationIntentSequence).toBe((originIntent ?? 0) + 1)
    expect(restoredOriginChatCalls).toBe(0)

    ready = true
    await act(async () => {
      vi.advanceTimersByTime(1_000)
      await Promise.resolve()
    })
    await waitFor(() => expect(listApps).toHaveBeenCalledTimes(2))
    await waitForAppOpen()
    await waitForMounted()
    await waitFor(() => expect(acknowledgeDeepLink).toHaveBeenCalledWith(link.id))

    expect(acknowledgeDeepLink).toHaveBeenCalledOnce()
    expect(openSandboxUi).toHaveBeenCalledOnce()
    expect(activeWorkspaceTab(realController.current!.workspaceTabs)?.kind).toBe('app')
    expect(restoredOriginChatCalls).toBe(0)

    act(() => realController.current?.handleNavSelect(DESKTOP_ROUTES.chat))
    await waitFor(() =>
      expect(activeWorkspaceTab(realController.current!.workspaceTabs)?.kind).toBe('chat')
    )
    ready = false
    acknowledgeDeepLink.mockClear()
    listApps.mockClear()
    const explicitLink = queue.enqueue(target)
    act(() => emitDeepLink?.(explicitLink))
    await confirmPendingAppLink()
    await waitFor(() => expect(listApps).toHaveBeenCalledTimes(1))
    act(() => realController.current?.handleNavSelect(DESKTOP_ROUTES.files))
    await waitFor(() =>
      expect(activeWorkspaceTab(realController.current!.workspaceTabs)?.kind).toBe('files')
    )

    ready = true
    await act(async () => {
      vi.advanceTimersByTime(1_000)
      await Promise.resolve()
    })
    await waitFor(() => expect(acknowledgeDeepLink).toHaveBeenCalledWith(explicitLink.id))
    expect(acknowledgeDeepLink).toHaveBeenCalledOnce()
    expect(openSandboxUi).toHaveBeenCalledOnce()
    expect(activeWorkspaceTab(realController.current!.workspaceTabs)?.kind).toBe('files')
  })

  it('keeps a cross-team target selected through repeated app startup retries', async () => {
    const existingBridge = window.clerum
    let activeTeamId = 'team-a'
    const { clerum, handle } = installAppControllerClerum({
      me: { teamId: 'team-a', teamName: 'Team A' },
      teamDirectory: { items: [], currentTeamId: 'team-a' },
    })
    handle.teamDirectory.mockImplementation(async () => ({
      items: [],
      currentTeamId: activeTeamId,
    }))
    const switchTeamProducer = handle.switchTeam.getMockImplementation() as unknown as
      | ((teamId: string) => Promise<{ authenticated: boolean; me: unknown | null }>)
      | undefined
    if (!switchTeamProducer) throw new Error('The team-switch producer was not installed')
    handle.switchTeam.mockImplementation(async (teamId: string) => {
      activeTeamId = teamId
      return switchTeamProducer(teamId)
    })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: {
        ...existingBridge.sandboxUi,
        listPendingDeepLinks: vi.fn(async () => ({ links: [] })),
        onDeepLink: vi.fn((callback: (link: SandboxUiDeepLinkEnvelope) => void) => {
          emitDeepLink = callback
          return vi.fn()
        }),
        acknowledgeDeepLink,
      },
    })

    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    const originRestorations: WorkspaceState[] = []
    const observedToasts: Array<[string, unknown]> = []
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      const restoreWorkspaceNavigation = realController.current.restoreWorkspaceNavigation
      realController.current.restoreWorkspaceNavigation = (snapshot, expectedIntentSequence) => {
        originRestorations.push(snapshot.workspaceTabs)
        return restoreWorkspaceNavigation(snapshot, expectedIntentSequence)
      }
      const pushToast = realController.current.pushToast
      realController.current.pushToast = (message, type) => {
        observedToasts.push([message, type])
        return pushToast(message, type)
      }
      return realController.current
    })
    const queue = new SandboxUiDeepLinkQueue()
    acknowledgeDeepLink.mockImplementation(async id => queue.acknowledge(id))
    let ready = false
    const targetAppRef = 'ns/linked'
    listApps.mockImplementation(async () => ({
      apps: [
        {
          appRef: targetAppRef,
          title: 'Linked App',
          defaultPath: '/',
          ready,
          phase: ready ? 'active' : 'deploying',
        },
      ],
    }))
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    await launchLiveApp({ appRef: 'ns/origin', label: 'Origin App', defaultPath: '/' })
    await waitForMounted()
    main.navigate('/tickets/origin')
    await waitFor(() => expect(main.live()?.routePath).toBe('/tickets/origin'))
    const originLaunchId = main.live()?.launchId
    expect(originLaunchId).toBeTruthy()
    const originTabId = activeWorkspaceTab(realController.current!.workspaceTabs)?.id
    const navigationIntent = realController.current?.navigationIntentSequence
    handle.switchTeam.mockClear()
    listApps.mockClear()
    closeSandboxUi.mockClear()

    const target = parseSandboxUiDeepLink(
      buildSandboxUiDeepLink({ recipeNs: 'ns', recipeName: 'linked', teamId: 'team-b' })
    )
    if (!target) throw new Error('The production app-link parser rejected the fixture URL')
    const link = queue.enqueue(target)
    act(() => emitDeepLink?.(link))
    await confirmPendingAppLink()
    await waitFor(() => expect(handle.switchTeam).toHaveBeenCalledWith('team-b'))
    await waitFor(() => expect(realController.current?.currentTeamId).toBe('team-b'))
    await waitFor(() => expect(closeSandboxUi).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(embedState().owner).toBeNull())
    await waitFor(() =>
      expect(observedToasts).toContainEqual([
        'Linked App is still starting up. This link will retry shortly.',
        'info',
      ])
    )

    expect(realController.current?.currentTeamId).toBe('team-b')
    expect(acknowledgeDeepLink).not.toHaveBeenCalled()
    expect(openSandboxUi).toHaveBeenCalledOnce()
    expect(handle.switchTeam).toHaveBeenCalledOnce()
    expect(originRestorations).toHaveLength(0)
    expect(realController.current?.navigationIntentSequence).toBe((navigationIntent ?? 0) + 1)
    expect(activeWorkspaceTab(realController.current!.workspaceTabs)?.id).toBe(originTabId)
    expect(activeWorkspaceTab(realController.current!.workspaceTabs)?.app?.savedRoutePath).toBe(
      '/tickets/origin'
    )

    // Team switching also refreshes the shared app catalog. Measure retries
    // relative to the first startup result and its team-scoped catalog refresh.
    const firstStartupCalls = listApps.mock.calls.length
    for (const [attempt, timeout] of [2_000, 3_000].entries()) {
      await waitFor(() => expect(listApps).toHaveBeenCalledTimes(firstStartupCalls + attempt + 1), {
        timeout,
        interval: 20,
      })
      expect(realController.current?.currentTeamId).toBe('team-b')
      expect(handle.switchTeam).toHaveBeenCalledOnce()
      expect(closeSandboxUi).toHaveBeenCalledOnce()
      expect(openSandboxUi).toHaveBeenCalledOnce()
      expect(originRestorations).toHaveLength(0)
      expect(realController.current?.navigationIntentSequence).toBe((navigationIntent ?? 0) + 1)
    }

    ready = true
    await waitFor(() => expect(listApps).toHaveBeenCalledTimes(firstStartupCalls + 3), {
      timeout: 5_000,
      interval: 20,
    })
    await waitForAppOpen(2)
    await waitForMounted()
    await waitFor(() => expect(acknowledgeDeepLink).toHaveBeenCalledWith(link.id))

    expect(acknowledgeDeepLink).toHaveBeenCalledOnce()
    expect(handle.switchTeam).toHaveBeenCalledOnce()
    expect(handle.switchTeam).toHaveBeenCalledWith('team-b')
    expect(closeSandboxUi).toHaveBeenCalledOnce()
    expect(closeSandboxUi).toHaveBeenCalledWith({ launchId: originLaunchId })
    expect(openSandboxUi).toHaveBeenCalledTimes(2)
    expect(main.openCall(1).recipeNs).toBe('ns')
    expect(main.openCall(1).recipeName).toBe('linked')
    expect(main.live()?.appRef).toBe(targetAppRef)
    expect(realController.current?.currentTeamId).toBe('team-b')
    expect(originRestorations).toHaveLength(0)
  })

  it('restores a same-team chat origin without creating user intent after terminal link failure', async () => {
    const existingBridge = window.clerum
    const { clerum } = installAppControllerClerum({
      me: { teamId: 'team-a', teamName: 'Team A' },
      teamDirectory: { items: [], currentTeamId: 'team-a' },
    })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: {
        ...existingBridge.sandboxUi,
        listPendingDeepLinks: vi.fn(async () => ({ links: [] })),
        onDeepLink: vi.fn((callback: (link: SandboxUiDeepLinkEnvelope) => void) => {
          emitDeepLink = callback
          return vi.fn()
        }),
        acknowledgeDeepLink,
      },
    })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      useLayoutEffect(() => {
        const observe = ownerlessComposerGapHarness.onLayout
        if (observe) {
          ownerlessComposerGapHarness.onLayout = null
          observe()
        }
      })
      return realController.current
    })
    const queue = new SandboxUiDeepLinkQueue()
    acknowledgeDeepLink.mockImplementation(async id => queue.acknowledge(id))
    listApps.mockResolvedValue({ apps: [] })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    act(() => {
      realController.current?.handleSelectChatAgent('agent-x', {
        chatId: 'origin-chat',
        title: 'Origin conversation',
        selectLatest: false,
      })
    })
    await waitFor(() => expect(realController.current?.activeChatId).toBe('origin-chat'))
    const originIntent = realController.current?.navigationIntentSequence
    const target = parseSandboxUiDeepLink(
      buildSandboxUiDeepLink({ recipeNs: 'ns', recipeName: 'missing', teamId: 'team-a' })
    )
    if (!target) throw new Error('The production app-link parser rejected the fixture URL')
    const link = queue.enqueue(target)
    act(() => emitDeepLink?.(link))
    await confirmPendingAppLink()
    await waitFor(() => expect(acknowledgeDeepLink).toHaveBeenCalledWith(link.id))

    expect(realController.current?.currentTeamId).toBe('team-a')
    expect(realController.current?.navItem).toBe(DESKTOP_ROUTES.chat)
    expect(realController.current?.selectedAgent).toBe('agent-x')
    expect(realController.current?.activeChatId).toBe('origin-chat')
    expect(realController.current?.navigationIntentSequence).toBe((originIntent ?? 0) + 1)
    expect(acknowledgeDeepLink).toHaveBeenCalledOnce()
    expect(openSandboxUi).not.toHaveBeenCalled()
  })

  it('cancels a target-team startup retry after a user returns to the origin team', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.stubGlobal(
      'Audio',
      class {
        currentTime = 0
        volume = 1
        play = vi.fn(async () => undefined)
      }
    )
    const existingBridge = window.clerum
    let activeTeamId = 'team-a'
    let holdOriginRefresh = false
    let releaseOriginRefresh!: () => void
    let originRefreshStarted!: () => void
    const originRefreshGate = new Promise<void>(resolve => (releaseOriginRefresh = resolve))
    const originRefreshStartedPromise = new Promise<void>(
      resolve => (originRefreshStarted = resolve)
    )
    const { clerum, handle } = installAppControllerClerum({
      me: { teamId: 'team-a', teamName: 'Team A' },
      teamDirectory: { items: [], currentTeamId: 'team-a' },
    })
    handle.teamDirectory.mockImplementation(async () => {
      if (holdOriginRefresh && activeTeamId === 'team-a') {
        originRefreshStarted()
        await originRefreshGate
      }
      return { items: [], currentTeamId: activeTeamId }
    })
    const switchTeamProducer = handle.switchTeam.getMockImplementation() as unknown as
      | ((teamId: string) => Promise<{ authenticated: boolean; me: unknown | null }>)
      | undefined
    if (!switchTeamProducer) throw new Error('The team-switch producer was not installed')
    handle.switchTeam.mockImplementation(async (teamId: string) => {
      activeTeamId = teamId
      return switchTeamProducer(teamId)
    })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: {
        ...existingBridge.sandboxUi,
        listPendingDeepLinks: vi.fn(async () => ({ links: [] })),
        onDeepLink: vi.fn((callback: (link: SandboxUiDeepLinkEnvelope) => void) => {
          emitDeepLink = callback
          return vi.fn()
        }),
        acknowledgeDeepLink,
      },
    })

    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    const observedToasts: Array<[string, unknown]> = []
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      const pushToast = realController.current.pushToast
      realController.current.pushToast = (message, type) => {
        observedToasts.push([message, type])
        return pushToast(message, type)
      }
      return realController.current
    })
    const assistantReplyProducer: {
      current: ReturnType<typeof useChatNotifications> | null
    } = { current: null }
    const producedAssistantReply: { current: PushNotificationInput | null } = { current: null }
    const activeChatVisibilityRef: { current: ActiveChatVisibility } = {
      current: {
        activeChatId: null,
        currentTeamId: 'team-a',
        navItem: DESKTOP_ROUTES.chat,
        selectedAgent: null,
      },
    }
    function AssistantReplyNotificationProducer() {
      assistantReplyProducer.current = useChatNotifications({
        activeChatVisibilityRef,
        currentTeamId: 'team-a',
        currentTeamName: 'Team A',
        agentDisplayName: agentName => agentName,
        pushNotification: input => {
          producedAssistantReply.current = input
        },
        canDeliverChatResponseNotification: () => true,
        showDesktopNotification: async () => 'unsupported',
        openAgentConversationFromNotification: async () => undefined,
        decideApprovalFromNotification: async () => undefined,
      })
      return null
    }
    const queue = new SandboxUiDeepLinkQueue()
    acknowledgeDeepLink.mockImplementation(async id => queue.acknowledge(id))
    listApps.mockResolvedValue({
      apps: [
        {
          appRef: 'ns/linked',
          title: 'Linked App',
          defaultPath: '/',
          ready: false,
          phase: 'deploying',
        },
      ],
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <>
            <App />
            <AssistantReplyNotificationProducer />
          </>
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    const target = parseSandboxUiDeepLink(
      buildSandboxUiDeepLink({ recipeNs: 'ns', recipeName: 'linked', teamId: 'team-b' })
    )
    if (!target) throw new Error('The production app-link parser rejected the fixture URL')
    const link = queue.enqueue(target)
    act(() => emitDeepLink?.(link))
    await confirmPendingAppLink()
    await waitFor(() => expect(realController.current?.currentTeamId).toBe('team-b'))
    await waitFor(() =>
      expect(observedToasts).toContainEqual([
        'Linked App is still starting up. This link will retry shortly.',
        'info',
      ])
    )
    const startingIntent = realController.current?.navigationIntentSequence
    expect(acknowledgeDeepLink).not.toHaveBeenCalled()
    expect(openSandboxUi).not.toHaveBeenCalled()

    const notificationChatId = 'origin-notification-chat'
    holdOriginRefresh = true
    act(() => {
      assistantReplyProducer.current!.pushAssistantReplyNotification(
        'agent-x',
        {
          id: 'origin-notification-reply',
          role: 'assistant',
          content: 'Open the origin-team conversation',
          timestamp: Date.now(),
          task_id: 'origin-notification-task',
        },
        notificationChatId
      )
    })
    const assistantReplyInput = producedAssistantReply.current
    if (!assistantReplyInput)
      throw new Error('The assistant-reply producer emitted no notification')
    const notification: AppNotification = {
      ...assistantReplyInput,
      id: 'assistant-reply-producer-output',
      timestamp: assistantReplyInput.timestamp ?? Date.now(),
      read: false,
    }
    let notificationPromise!: Promise<void>
    act(() => {
      notificationPromise = realController.current!.handleOpenNotification(notification)
    })
    expect(realController.current?.navigationIntentSequence).toBe((startingIntent ?? 0) + 1)
    await waitFor(() => expect(handle.switchTeam).toHaveBeenNthCalledWith(2, 'team-a'))
    await originRefreshStartedPromise
    await act(async () => {
      vi.advanceTimersByTime(1_000)
      await Promise.resolve()
    })
    expect(handle.switchTeam).toHaveBeenCalledTimes(2)
    expect(realController.current?.currentTeamId).toBe('team-a')
    releaseOriginRefresh()
    await act(async () => notificationPromise)

    expect(realController.current?.currentTeamId).toBe('team-a')
    expect(realController.current?.navigationIntentSequence).toBeGreaterThan(startingIntent ?? 0)
    expect(realController.current?.activeWorkspaceTab?.kind).toBe('chat')
    expect(realController.current?.activeWorkspaceTab?.chat?.chatId).toBe(notificationChatId)
    expect(handle.switchTeam).toHaveBeenCalledTimes(2)
    expect(handle.switchTeam).toHaveBeenNthCalledWith(1, 'team-b')
    expect(handle.switchTeam).toHaveBeenNthCalledWith(2, 'team-a')

    await waitFor(() => expect(acknowledgeDeepLink).toHaveBeenCalledWith(link.id))
    expect(acknowledgeDeepLink).toHaveBeenCalledOnce()
    expect(realController.current?.currentTeamId).toBe('team-a')
    expect(realController.current?.activeWorkspaceTab?.kind).toBe('chat')
    expect(handle.switchTeam).toHaveBeenCalledTimes(2)
    expect(openSandboxUi).not.toHaveBeenCalled()
    expect(observedToasts).toContainEqual([
      'App link canceled because you navigated elsewhere.',
      'info',
    ])
  })

  it('lets a workflow-completion notification supersede a target-team startup retry', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.stubGlobal(
      'Audio',
      class {
        currentTime = 0
        volume = 1
        play = vi.fn(async () => undefined)
      }
    )
    const existingBridge = window.clerum
    let activeTeamId = 'team-a'
    let holdOriginRefresh = false
    let releaseOriginRefresh!: () => void
    let originRefreshStarted!: () => void
    const originRefreshGate = new Promise<void>(resolve => (releaseOriginRefresh = resolve))
    const originRefreshStartedPromise = new Promise<void>(
      resolve => (originRefreshStarted = resolve)
    )
    const { clerum, handle } = installAppControllerClerum({
      me: { teamId: 'team-a', teamName: 'Team A' },
      teamDirectory: { items: [], currentTeamId: 'team-a' },
    })
    handle.teamDirectory.mockImplementation(async () => {
      if (holdOriginRefresh && activeTeamId === 'team-a') {
        originRefreshStarted()
        await originRefreshGate
      }
      return { items: [], currentTeamId: activeTeamId }
    })
    const switchTeamProducer = handle.switchTeam.getMockImplementation() as unknown as
      | ((teamId: string) => Promise<{ authenticated: boolean; me: unknown | null }>)
      | undefined
    if (!switchTeamProducer) throw new Error('The team-switch producer was not installed')
    handle.switchTeam.mockImplementation(async (teamId: string) => {
      activeTeamId = teamId
      return switchTeamProducer(teamId)
    })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: {
        ...existingBridge.sandboxUi,
        listPendingDeepLinks: vi.fn(async () => ({ links: [] })),
        onDeepLink: vi.fn((callback: (link: SandboxUiDeepLinkEnvelope) => void) => {
          emitDeepLink = callback
          return vi.fn()
        }),
        acknowledgeDeepLink,
      },
    })
    let workflowNotificationListener: ((event: WorkflowNotificationStreamEvent) => void) | null =
      null
    const notificationBridge = (
      clerum as unknown as {
        notifications: {
          subscribe: (
            listener: (event: WorkflowNotificationStreamEvent) => void
          ) => Promise<() => Promise<void>>
        }
      }
    ).notifications
    notificationBridge.subscribe = vi.fn(async listener => {
      workflowNotificationListener = listener
      listener({
        type: 'notification.snapshot',
        items: [],
        cursor: null,
        observedAt: new Date().toISOString(),
      })
      return async () => undefined
    })

    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    const observedToasts: Array<[string, unknown]> = []
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      const pushToast = realController.current.pushToast
      realController.current.pushToast = (message, type) => {
        observedToasts.push([message, type])
        return pushToast(message, type)
      }
      return realController.current
    })
    const queue = new SandboxUiDeepLinkQueue()
    acknowledgeDeepLink.mockImplementation(async id => queue.acknowledge(id))
    listApps.mockResolvedValue({
      apps: [
        {
          appRef: 'ns/linked',
          title: 'Linked App',
          defaultPath: '/',
          ready: false,
          phase: 'deploying',
        },
      ],
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    const target = parseSandboxUiDeepLink(
      buildSandboxUiDeepLink({ recipeNs: 'ns', recipeName: 'linked', teamId: 'team-b' })
    )
    if (!target) throw new Error('The production app-link parser rejected the fixture URL')
    const link = queue.enqueue(target)
    act(() => emitDeepLink?.(link))
    await confirmPendingAppLink()
    await waitFor(() => expect(realController.current?.currentTeamId).toBe('team-b'))
    await waitFor(() => expect(listApps).toHaveBeenCalled())
    await waitFor(() =>
      expect(observedToasts).toContainEqual([
        'Linked App is still starting up. This link will retry shortly.',
        'info',
      ])
    )
    const startingIntent = realController.current?.navigationIntentSequence
    expect(acknowledgeDeepLink).not.toHaveBeenCalled()

    expect(workflowNotificationListener).not.toBeNull()
    act(() => {
      workflowNotificationListener?.({
        type: 'workflow.run.completed',
        id: 'workflow-delivery-1',
        cursor: 'workflow-cursor-1',
        observedAt: '2026-10-26T12:00:00.000Z',
        workflowRun: {
          workflowRunId: 'run-1',
          approvalRequestId: 'approval-1',
          recipeNamespace: 'ns',
          recipeName: 'completed-workflow',
          phase: 'Succeeded',
          completedAt: '2026-10-26T12:00:00.000Z',
          target: { userId: 'user-1', teamId: 'team-a', teamName: 'Team A' },
        },
      })
    })
    await waitFor(() =>
      expect(realController.current?.notifications[0]?.kind).toBe('workflow_completed')
    )
    const notification = realController.current!.notifications[0]!

    holdOriginRefresh = true
    let notificationPromise!: Promise<void>
    act(() => {
      notificationPromise = realController.current!.handleOpenNotification(notification)
    })
    expect(realController.current?.navigationIntentSequence).toBe((startingIntent ?? 0) + 1)
    await waitFor(() => expect(handle.switchTeam).toHaveBeenNthCalledWith(2, 'team-a'))
    await originRefreshStartedPromise
    await act(async () => {
      vi.advanceTimersByTime(1_000)
      await Promise.resolve()
    })
    expect(handle.switchTeam).toHaveBeenCalledTimes(2)

    releaseOriginRefresh()
    await act(async () => notificationPromise)

    expect(realController.current?.currentTeamId).toBe('team-a')
    expect(realController.current?.navItem).toBe(DESKTOP_ROUTES.plugins)
    expect(realController.current?.navigationIntentSequence).toBe((startingIntent ?? 0) + 1)
    expect(handle.switchTeam).toHaveBeenCalledTimes(2)
    expect(handle.switchTeam).toHaveBeenNthCalledWith(1, 'team-b')
    expect(handle.switchTeam).toHaveBeenNthCalledWith(2, 'team-a')

    await waitFor(() => expect(acknowledgeDeepLink).toHaveBeenCalledWith(link.id))
    expect(acknowledgeDeepLink).toHaveBeenCalledOnce()
    expect(window.clerum.workflows.read).toHaveBeenCalledWith('ns', 'completed-workflow')
  })

  it('retires blank text on an email-only principal reset without the passive global clear', async () => {
    composerPanelHarness.useRealComposerPanel = true
    const existingBridge = window.clerum
    const { clerum, handle } = installAppControllerClerum({ agentNames: ['agent-x'] })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: existingBridge.sandboxUi,
    })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      composerPanelHarness.controller = realController.current as unknown as Record<string, unknown>
      return realController.current
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    await act(async () => {
      realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
    })
    const composer = await screen.findByRole('textbox', { name: 'Agent message composer' })
    const originalBlank = activeWorkspaceTab(realController.current!.workspaceTabs)
    if (originalBlank?.kind !== 'chat') {
      throw new Error('The initial principal has no owned blank chat')
    }
    const originalOwnerId = originalBlank.draftOwnerId ?? originalBlank.id
    fireEvent.change(composer, { target: { value: 'private text from the prior principal' } })
    expect(getComposerDraft(null, 'agent-x', originalOwnerId)).toBe(
      'private text from the prior principal'
    )

    handle.getSessionState.mockResolvedValueOnce({
      authenticated: true,
      me: { ...HARNESS_ME, email: 'updated-user-a@example.test' },
    })
    await act(async () => realController.current?.loadSession())
    await waitFor(() =>
      expect(realController.current?.authenticatedPrincipalIdentity).toBe(
        `${HARNESS_ME.id}:updated-user-a@example.test`
      )
    )
    await waitFor(() => {
      const nextBlank = activeWorkspaceTab(realController.current!.workspaceTabs)
      expect(nextBlank?.kind).toBe('chat')
    })
    const nextBlank = activeWorkspaceTab(realController.current!.workspaceTabs)
    if (nextBlank?.kind !== 'chat') {
      throw new Error('The replacement principal has no owned blank chat')
    }
    const nextOwnerId = nextBlank.draftOwnerId ?? nextBlank.id
    expect(realController.current?.me?.id).toBe(HARNESS_ME.id)
    expect(getComposerDraft(null, 'agent-x', originalOwnerId)).toBe('')
    expect(setComposerDraft(null, 'late prior-principal input', 'agent-x', originalOwnerId)).toBe(
      false
    )
    expect(getComposerDraft(null, 'agent-x', nextOwnerId)).toBe('')
    await act(async () => {
      realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
    })
    expect(setComposerDraft(null, 'fresh principal input', 'agent-x', nextOwnerId)).toBe(true)
    expect(getComposerDraft(null, 'agent-x', nextOwnerId)).toBe('fresh principal input')
    queryClient.clear()
  })

  it('clears the prior principal selection across an authenticated → null → B transition', async () => {
    const existingBridge = window.clerum
    const { clerum, handle } = installAppControllerClerum({
      me: { teamId: 'team-a', teamName: 'Team A' },
      teamDirectory: { items: [], currentTeamId: 'team-a' },
    })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: existingBridge.sandboxUi,
    })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      return realController.current
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    act(() => {
      realController.current?.handleSelectChatAgent('agent-x', {
        chatId: 'principal-a-chat',
        title: 'Principal A conversation',
        selectLatest: false,
      })
      realController.current?.openFilesSection('gfs://main/0123456789abcdef0123456789abcdef')
    })
    expect(realController.current?.selectedAgent).toBe('agent-x')
    expect(realController.current?.workspaceTabs.tabs.some(tab => tab.kind === 'files')).toBe(true)

    handle.getSessionState
      .mockResolvedValueOnce({ authenticated: false, me: null })
      .mockResolvedValueOnce({
        authenticated: true,
        me: {
          ...HARNESS_ME,
          id: 'user-b',
          email: 'user-b@example.test',
          teamId: 'team-b',
          teamName: 'Team B',
        },
      })
    await act(async () => realController.current?.loadSession())
    await waitFor(() => expect(realController.current?.isAuthenticated).toBe(false))
    await waitFor(() => {
      const state = realController.current?.workspaceTabs
      expect(state?.tabs).toHaveLength(1)
      expect(state?.tabs[0]).toMatchObject({ kind: 'chat', chat: { chatId: null } })
    })
    expect.soft(activeWorkspaceTab(realController.current!.workspaceTabs)?.kind).toBe('chat')
    expect
      .soft(
        activeWorkspaceTab(realController.current!.workspaceTabs)?.kind === 'chat'
          ? activeWorkspaceTab(realController.current!.workspaceTabs)?.chat?.agentRef
          : undefined
      )
      .toBeNull()

    await act(async () => realController.current?.loadSession())
    await waitFor(() => expect(realController.current?.currentTeamId).toBe('team-b'))
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))

    expect(realController.current?.workspaceTabs.tabs).toHaveLength(1)
    expect(realController.current?.workspaceTabs.tabs[0]).toMatchObject({
      kind: 'chat',
      chat: { chatId: null },
    })
    const activeBTab = activeWorkspaceTab(realController.current!.workspaceTabs)
    expect.soft(activeBTab?.kind === 'chat' ? activeBTab.chat?.agentRef : undefined).toBeNull()
    expect.soft(realController.current?.selectedAgent).toBeNull()
  })

  it('routes same-agent New Chat drafts through the active workspace tab', async () => {
    const existingBridge = window.clerum
    const { clerum } = installAppControllerClerum({ agentNames: ['agent-x', 'agent-y'] })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: existingBridge.sandboxUi,
    })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      return realController.current
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    await act(async () => {
      realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
    })
    await waitFor(() =>
      expect(activeWorkspaceTab(realController.current!.workspaceTabs)?.kind).toBe('chat')
    )
    const tabA = activeWorkspaceTab(realController.current!.workspaceTabs)
    if (!tabA || tabA.kind !== 'chat') throw new Error('the controller did not create New Chat A')

    const composer = screen.getByTestId('chat-page-surface') as HTMLTextAreaElement
    expect(composer.dataset.workspaceChatTabId).toBe(tabA.id)
    const exactDraft = '  draft owned by A\nwith an @mention  '
    fireEvent.change(composer, { target: { value: exactDraft } })
    expect(composer.value).toBe(exactDraft)

    await act(async () => {
      realController.current?.handleSelectChatAgent('agent-y', { selectLatest: false })
    })
    await waitFor(() =>
      expect(activeWorkspaceTab(realController.current!.workspaceTabs)).toMatchObject({
        id: tabA.id,
        kind: 'chat',
        chat: { agentRef: 'agent-y', chatId: null },
      })
    )
    expect((screen.getByTestId('chat-page-surface') as HTMLTextAreaElement).value).toBe(exactDraft)

    await act(async () => {
      realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
    })
    await waitFor(() =>
      expect(activeWorkspaceTab(realController.current!.workspaceTabs)).toMatchObject({
        id: tabA.id,
        kind: 'chat',
        chat: { agentRef: 'agent-x', chatId: null },
      })
    )
    expect((screen.getByTestId('chat-page-surface') as HTMLTextAreaElement).value).toBe(exactDraft)

    act(() => realController.current?.openFilesSection(null))
    await act(async () => {
      realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
    })
    const tabB = activeWorkspaceTab(realController.current!.workspaceTabs)
    if (!tabB || tabB.kind !== 'chat' || tabB.id === tabA.id) {
      throw new Error('the controller did not create a second same-agent New Chat tab')
    }
    await waitFor(() =>
      expect(
        (screen.getByTestId('chat-page-surface') as HTMLTextAreaElement).dataset.workspaceChatTabId
      ).toBe(tabB.id)
    )

    const composerB = screen.getByTestId('chat-page-surface') as HTMLTextAreaElement
    expect.soft(composerB.value).toBe('')
    fireEvent.change(composerB, { target: { value: 'draft owned by B' } })
    expect(composerB.value).toBe('draft owned by B')

    act(() => realController.current?.selectWorkspaceTabById(tabA.id))
    expect((screen.getByTestId('chat-page-surface') as HTMLTextAreaElement).value).toBe(exactDraft)
    act(() => realController.current?.selectWorkspaceTabById(tabB.id))
    expect
      .soft((screen.getByTestId('chat-page-surface') as HTMLTextAreaElement).value)
      .toBe('draft owned by B')
  })

  it.each(
    (
      [
        'selection',
        'workspace',
        'intent',
        'projection',
        'latest',
        'notification',
        'files',
        'preview',
        'preview-refresh',
        'gfs-activation',
        'reorder',
      ] as const
    ).flatMap(newer =>
      (['before-effect', 'after-reconcile'] as const).map(timing => ({ newer, timing }))
    )
  )('preserves $newer across the $timing reconciliation ordering', async ({ newer, timing }) => {
    const existingBridge = window.clerum
    const { clerum } = installAppControllerClerum({ agentNames: ['agent-x', 'agent-y'] })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: Object.assign(existingBridge.gfs, {
        advanceUserNavigationGeneration: vi.fn(() => 1),
        getUserNavigationGeneration: vi.fn(() => 1),
      }),
      sandboxUi: existingBridge.sandboxUi,
    })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    const reconciledAgents: Array<string | null | undefined> = []
    const reconciledChats: Array<string | null | undefined> = []
    const reconciledKinds: Array<string | undefined> = []
    const reconciliationTransitions: Array<{ before: WorkspaceState; after: WorkspaceState }> = []
    let observeWrites = false
    const setWorkspaceTabs: AppController['setWorkspaceTabs'] = update => {
      const observedUpdate =
        observeWrites && typeof update === 'function'
          ? (state: WorkspaceState) => {
              const next = update(state)
              reconciliationTransitions.push({ before: state, after: next })
              return next
            }
          : update
      realController.current!.setWorkspaceTabs(observedUpdate)
      if (observeWrites) {
        reconciledAgents.push(
          activeWorkspaceTab(realController.current!.getWorkspaceTabs())?.chat?.agentRef
        )
        reconciledChats.push(
          activeWorkspaceTab(realController.current!.getWorkspaceTabs())?.chat?.chatId
        )
        reconciledKinds.push(activeWorkspaceTab(realController.current!.getWorkspaceTabs())?.kind)
      }
    }
    vi.mocked(useAppController).mockImplementation(() => {
      const controller = actual.useAppController()
      realController.current = controller
      useLayoutEffect(() => {
        const observe = ownerlessComposerGapHarness.onLayout
        if (observe) {
          ownerlessComposerGapHarness.onLayout = null
          observe()
        }
      })
      return { ...controller, setWorkspaceTabs }
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    await act(async () => {
      realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
    })
    await waitFor(() => expect(realController.current?.selectedAgent).toBe('agent-x'))
    const original = activeWorkspaceTab(realController.current!.workspaceTabs)
    if (!original?.draftOwnerId) throw new Error('Missing original blank owner')
    expect(setComposerDraft(null, 'keep this draft', 'agent-x', original.draftOwnerId)).toBe(true)
    if (newer === 'reorder') {
      act(() => realController.current!.openFilesSection(null))
      act(() => expect(realController.current!.selectWorkspaceTabById(original.id)).toBe(true))
      await waitFor(() =>
        expect(realController.current!.workspaceTabs.tabs.length).toBeGreaterThan(1)
      )
    }
    if (newer === 'projection') await clerum.chat.create('agent-x', 'saved-b')
    const latestChatId = 'reconciliation-latest-chat'
    if (newer === 'latest') await clerum.chat.create('agent-y', latestChatId)
    const notificationChatId = 'reconciliation-notification-chat'
    if (newer === 'notification') await clerum.chat.create('agent-y', notificationChatId)
    const notification: AppNotification = {
      id: 'reconciliation-notification',
      kind: 'assistant_reply',
      agentName: 'agent-y',
      chatId: notificationChatId,
      text: 'Open the selected agent conversation',
      timestamp: Date.now(),
      read: false,
    }
    let notificationPromise: Promise<void> | null = null
    const refreshUri = 'gfs://main/abcdefabcdefabcdefabcdefabcdefab'
    if (newer === 'preview-refresh') {
      act(() =>
        realController.current!.setWorkspaceTabs(state => {
          const withPreview = openPreviewTab(state, {
            id: 'reconciliation-refresh-preview',
            title: 'old report.md',
            gfsUri: refreshUri,
            fileKind: 'markdown',
            byteLength: 4,
            resourceVersion: 1,
          })
          return { ...withPreview, activeTabId: original.id }
        })
      )
      expect(activeWorkspaceTab(realController.current!.getWorkspaceTabs())?.id).toBe(original.id)
    }
    let reorderedIds: string[] = []
    let priorIds: string[] = []
    const chatCreateCountBeforeReconciliation = clerum.chat.create.mock.calls.length
    const hostPostCountBeforeReconciliation = clerum.rpc.invokeHostMessage.mock.calls.length
    const applyNewerProducer = () => {
      if (newer === 'selection') {
        realController.current!.handleSelectChatAgent('agent-y', { selectLatest: false })
      } else if (newer === 'workspace') {
        realController.current!.setWorkspaceTabs(state => ({
          ...state,
          tabs: state.tabs.map(tab =>
            tab.id === original.id ? { ...tab, chat: { agentRef: 'agent-y', chatId: null } } : tab
          ),
        }))
      } else if (newer === 'intent') {
        realController.current!.beginUserNavigationIntent()
      } else if (newer === 'projection') {
        void realController.current!.handleSelectChat('saved-b')
      } else if (newer === 'latest') {
        realController.current!.handleSelectChatAgent('agent-y', { selectLatest: true })
      } else if (newer === 'notification') {
        notificationPromise = realController.current!.handleOpenNotification(notification)
      } else if (newer === 'files') {
        realController.current!.openFilesSection(null)
      } else if (newer === 'preview') {
        const preview = resolveGfsPreview({
          gfsUri: 'gfs://main/0123456789abcdef0123456789abcdef',
          name: 'report.md',
          bytes: 4,
        })
        if (!preview) throw new Error('Expected a markdown preview')
        realController.current!.openPreviewSection(preview)
      } else if (newer === 'preview-refresh') {
        realController.current!.setWorkspaceTabs(state =>
          refreshPreviewTab(state, refreshUri, {
            status: 'available',
            title: 'fresh report.md',
            fileKind: 'markdown',
            byteLength: 5,
            resourceVersion: 2,
            isCurrentGeneration: () => true,
          })
        )
        expect(activeWorkspaceTab(realController.current!.getWorkspaceTabs())?.id).toBe(original.id)
      } else if (newer === 'reorder') {
        const before = realController.current!.getWorkspaceTabs().tabs.map(tab => tab.id)
        priorIds = before
        const index = before.indexOf(original.id)
        if (!reorderHarness.onReorder) throw new Error('Expected the App reorder callback')
        reorderHarness.onReorder(original.id, index === 0 ? 1 : index - 1)
        reorderedIds = realController.current!.getWorkspaceTabs().tabs.map(tab => tab.id)
        expect(reorderedIds).not.toEqual(before)
      } else if (newer === 'gfs-activation') {
        const uri = 'gfs://main/0123456789abcdef0123456789abcdef'
        const request = realController.current!.beginConfirmedGfsResourceNavigation(17, uri, 0)
        if (!request) throw new Error('Expected the real GFS navigation producer')
        expect(realController.current!.activateGfsResourceNavigation(request, 0)).toBe(true)
        const preview = resolveGfsPreview({
          gfsUri: uri,
          name: 'report.md',
          bytes: 4,
        })
        if (!preview) throw new Error('Expected a markdown preview')
        expect(
          realController.current!.completeGfsResourceNavigationPreview(request, preview, 0, {
            gfsUri: null,
            name: null,
          })
        ).toBe(true)
      }
      if (timing === 'before-effect') {
        if (newer === 'files' || newer === 'preview') {
          expect(activeWorkspaceTab(realController.current!.getWorkspaceTabs())?.kind).toBe(newer)
        } else if (newer === 'projection') {
          expect(activeWorkspaceTab(realController.current!.getWorkspaceTabs())?.chat?.chatId).toBe(
            'saved-a'
          )
        } else if (newer === 'notification') {
          expect(activeWorkspaceTab(realController.current!.getWorkspaceTabs())?.chat?.chatId).toBe(
            notificationChatId
          )
        } else if (newer === 'latest') {
          expect(
            activeWorkspaceTab(realController.current!.getWorkspaceTabs())?.chat?.agentRef
          ).toBe('agent-y')
        } else if (newer === 'gfs-activation') {
          expect(activeWorkspaceTab(realController.current!.getWorkspaceTabs())?.kind).toBe(
            'preview'
          )
        } else if (newer === 'preview-refresh') {
          expect(activeWorkspaceTab(realController.current!.getWorkspaceTabs())?.id).toBe(
            original.id
          )
        } else if (newer !== 'reorder') {
          expect(
            activeWorkspaceTab(realController.current!.getWorkspaceTabs())?.chat?.agentRef
          ).toBe('agent-y')
        }
      }
      observeWrites = true
    }
    if (timing === 'before-effect') ownerlessComposerGapHarness.onLayout = applyNewerProducer
    await act(async () => {
      realController.current!.setWorkspaceTabs(state =>
        newer === 'projection'
          ? openChatTab(openFilesTab(state, { id: 'projection-files', path: null }), {
              id: 'saved-a-tab',
              agentRef: 'agent-x',
              chatId: 'saved-a',
            })
          : {
              ...state,
              tabs: state.tabs.map(tab =>
                newer === 'intent' && tab.id === original.id
                  ? { ...tab, chat: { agentRef: 'agent-y', chatId: null } }
                  : tab
              ),
            }
      )
    })
    if (timing === 'after-reconcile') {
      reconciledAgents.length = 0
      reconciledChats.length = 0
      reconciledKinds.length = 0
      reconciliationTransitions.length = 0
      observeWrites = false
      await act(async () => applyNewerProducer())
    }
    if (timing === 'before-effect') {
      expect(reconciledAgents.length).toBeGreaterThan(0)
      expect(reconciliationTransitions.some(({ before, after }) => before === after)).toBe(true)
    }
    if (newer === 'files' || newer === 'preview') {
      if (timing === 'before-effect') expect(reconciledKinds[0]).toBe(newer)
      expect(activeWorkspaceTab(realController.current!.workspaceTabs)?.kind).toBe(newer)
      expect(getComposerDraft(null, 'agent-x', original.draftOwnerId)).toBe('keep this draft')
    } else if (newer === 'gfs-activation') {
      if (timing === 'before-effect') expect(reconciledKinds[0]).toBe('preview')
      expect(activeWorkspaceTab(realController.current!.workspaceTabs)).toMatchObject({
        kind: 'preview',
        preview: { gfsUri: 'gfs://main/0123456789abcdef0123456789abcdef' },
      })
      expect(getComposerDraft(null, 'agent-x', original.draftOwnerId)).toBe('keep this draft')
    } else if (newer === 'preview-refresh') {
      if (timing === 'before-effect') expect(reconciledKinds[0]).toBe('chat')
      expect(activeWorkspaceTab(realController.current!.workspaceTabs)?.id).toBe(original.id)
      expect(
        realController.current!.workspaceTabs.tabs.find(
          tab => tab.id === 'reconciliation-refresh-preview'
        )?.title
      ).toBe('fresh report.md')
      expect(getComposerDraft(null, 'agent-x', original.draftOwnerId)).toBe('keep this draft')
    } else if (newer === 'reorder') {
      expect(realController.current!.workspaceTabs.tabs.map(tab => tab.id)).toEqual(reorderedIds)
      expect(activeWorkspaceTab(realController.current!.workspaceTabs)?.id).toBe(original.id)
      expect(getComposerDraft(null, 'agent-x', original.draftOwnerId)).toBe('keep this draft')
      act(() => reorderHarness.onReorder!(original.id, priorIds.indexOf(original.id)))
      await waitFor(() =>
        expect(realController.current!.workspaceTabs.tabs.map(tab => tab.id)).toEqual(priorIds)
      )
      expect(activeWorkspaceTab(realController.current!.workspaceTabs)?.id).toBe(original.id)
      expect(getComposerDraft(null, 'agent-x', original.draftOwnerId)).toBe('keep this draft')
    } else if (newer === 'projection') {
      if (timing === 'before-effect') expect(reconciledChats[0]).toBe('saved-a')
      await waitFor(() => expect(realController.current?.activeChatId).toBe('saved-b'))
      expect(getComposerDraft(null, 'agent-x', original.draftOwnerId)).toBe('keep this draft')
    } else if (newer === 'notification') {
      if (timing === 'before-effect') expect(reconciledChats[0]).toBe(notificationChatId)
      await waitFor(() => expect(realController.current?.activeChatId).toBe(notificationChatId))
      expect(isComposerDraftOwnerRetired(original.draftOwnerId)).toBe(true)
      expect(getComposerDraft(null, 'agent-x', original.draftOwnerId)).toBe('')
      expect(
        realController.current!.workspaceTabs.tabs.some(
          tab => tab.draftOwnerId === original.draftOwnerId
        )
      ).toBe(false)
      if (!notificationPromise) throw new Error('The real notification callback did not run')
      await act(async () => notificationPromise)
    } else if (newer === 'latest') {
      if (timing === 'before-effect') expect(reconciledAgents[0]).toBe('agent-y')
      await waitFor(() => expect(realController.current?.activeChatId).toBe(latestChatId))
      await waitFor(() =>
        expect(activeWorkspaceTab(realController.current!.workspaceTabs)?.chat?.chatId).toBe(
          latestChatId
        )
      )
      if (timing === 'before-effect')
        expect(reconciledAgents.every(agent => agent === 'agent-y')).toBe(true)
    } else if (newer === 'selection') {
      if (timing === 'before-effect') expect(reconciledAgents[0]).toBe('agent-y')
      await waitFor(() => expect(realController.current?.selectedAgent).toBe('agent-y'))
      if (timing === 'before-effect')
        expect(reconciledAgents.every(agent => agent === 'agent-y')).toBe(true)
      expect(getComposerDraft(null, 'agent-y', original.draftOwnerId)).toBe('keep this draft')
    } else {
      if (timing === 'before-effect') expect(reconciledAgents[0]).toBe('agent-y')
      await waitFor(() =>
        expect(activeWorkspaceTab(realController.current!.workspaceTabs)?.chat?.agentRef).toBe(
          'agent-y'
        )
      )
      expect(getComposerDraft(null, 'agent-y', original.draftOwnerId)).toBe('keep this draft')
    }
    expect(clerum.chat.create).toHaveBeenCalledTimes(chatCreateCountBeforeReconciliation)
    expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(hostPostCountBeforeReconciliation)
    queryClient.clear()
  })

  it.each(['before-effect', 'after-reconcile'] as const)(
    'refreshes the saved workspace title when it changes %s',
    async timing => {
      const existingBridge = window.clerum
      const { clerum } = installAppControllerClerum({ agentNames: ['agent-x'] })
      Object.assign(clerum, {
        shortcuts: existingBridge.shortcuts,
        app: existingBridge.app,
        gfs: existingBridge.gfs,
        sandboxUi: existingBridge.sandboxUi,
      })
      const actual =
        await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
      const realController: { current: AppController | null } = { current: null }
      vi.mocked(useAppController).mockImplementation(() => {
        realController.current = actual.useAppController()
        useLayoutEffect(() => {
          const observe = ownerlessComposerGapHarness.onLayout
          if (observe) {
            ownerlessComposerGapHarness.onLayout = null
            observe()
          }
        })
        return realController.current
      })
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      render(
        <QueryClientProvider client={queryClient}>
          <AgentTaskTrackerProvider>
            <App />
          </AgentTaskTrackerProvider>
        </QueryClientProvider>
      )

      await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
      const savedChatId = 'reconciliation-title-gap-chat'
      await clerum.chat.create('agent-x', savedChatId)
      await act(async () => {
        realController.current?.handleSelectChatAgent('agent-x', {
          chatId: savedChatId,
          selectLatest: false,
        })
      })
      await waitFor(() => expect(realController.current?.activeChatId).toBe(savedChatId))
      await waitFor(() =>
        expect(
          realController.current?.workspaceTabs.tabs.find(tab => tab.chat?.chatId === savedChatId)
            ?.title
        ).toBe('New Chat')
      )

      let renamePromise: Promise<void> | null = null
      const renameTitle = () => {
        renamePromise = realController.current!.handleRenameChatForAgent(
          'agent-x',
          savedChatId,
          `Updated ${timing}`
        )
      }
      if (timing === 'before-effect') ownerlessComposerGapHarness.onLayout = renameTitle
      act(() =>
        realController.current!.setWorkspaceTabs(state => ({
          ...state,
          tabs: state.tabs.slice(),
        }))
      )
      if (timing === 'after-reconcile') await act(async () => renameTitle())
      if (!renamePromise) throw new Error('The layout commit did not start the title update')
      await act(async () => renamePromise)
      await waitFor(() =>
        expect(
          realController.current?.workspaceTabs.tabs.find(tab => tab.chat?.chatId === savedChatId)
            ?.title
        ).toBe(`Updated ${timing}`)
      )
      queryClient.clear()
    }
  )

  it('keeps the selected agent sendable through catalog refresh failures and returns the text and the document to the composer after a send 403', async () => {
    composerPanelHarness.useRealComposerPanel = true
    composerPanelHarness.renderSendButton = true
    const existingBridge = window.clerum
    const { clerum, handle } = installAppControllerClerum({ agentNames: ['agent-x', 'agent-y'] })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: existingBridge.sandboxUi,
    })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      composerPanelHarness.controller = realController.current as unknown as Record<string, unknown>
      return realController.current
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    await waitFor(() =>
      expect(queryClient.getQueryData<AccessCatalog>(desktopQueryKeys.accessCatalog)).toMatchObject(
        {
          userId: HARNESS_ME.id,
          agentNames: ['agent-x', 'agent-y'],
        }
      )
    )
    await act(async () => {
      realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
    })

    const draft = 'message retained during agent catalog refresh'
    const composer = screen.getByRole('textbox', { name: 'Agent message composer' })
    fireEvent.change(composer, { target: { value: draft } })
    const note = new File(['catalog refresh attachment'], 'notes.txt', { type: 'text/plain' })
    const filePicker = document.querySelector<HTMLInputElement>('.composer-file-input')
    if (!filePicker) throw new Error('The real ComposerPanel file picker is unavailable')
    fireEvent.change(filePicker, { target: { files: [note] } })
    await waitFor(() =>
      expect(screen.getByTestId('composer-file-chip').getAttribute('data-file-status')).toBe(
        'ready'
      )
    )

    const catalogProducer = handle.refreshCatalog.getMockImplementation() as
      | (() => Promise<AccessCatalog>)
      | undefined
    if (!catalogProducer) throw new Error('The shared catalog producer is unavailable')
    let rejectRefresh!: (error: Error) => void
    let pendingCatalogRefresh: Promise<AccessCatalog> | null = null
    handle.refreshCatalog.mockImplementation(() => pendingCatalogRefresh ?? catalogProducer())
    const callsBeforeRefresh = handle.refreshCatalog.mock.calls.length
    pendingCatalogRefresh = new Promise<AccessCatalog>((_resolve, reject) => {
      rejectRefresh = reject
    })

    let refreshTask: Promise<unknown> | undefined
    act(() => {
      refreshTask = realController.current?.handleRefreshWorkspaceData(DESKTOP_ROUTES.agents)
    })
    await waitFor(() =>
      expect(handle.refreshCatalog.mock.calls.length).toBeGreaterThan(callsBeforeRefresh)
    )
    await waitFor(() =>
      expect(queryClient.getQueryState(desktopQueryKeys.accessCatalog)?.fetchStatus).toBe(
        'fetching'
      )
    )
    expect(queryClient.getQueryData<AccessCatalog>(desktopQueryKeys.accessCatalog)).toMatchObject({
      userId: HARNESS_ME.id,
      agentNames: ['agent-x', 'agent-y'],
    })
    expect(realController.current?.selectedAgent).toBe('agent-x')
    expect(clerum.rpc.invokeHostMessage).not.toHaveBeenCalled()
    expect.soft((screen.getByTestId('send-button') as HTMLButtonElement).disabled).toBe(false)
    expect((composer as HTMLTextAreaElement).value).toBe(draft)
    expect(screen.getByTestId('composer-file-chip').textContent).toContain('notes.txt')

    const networkError = await produceSerializedAccessCatalogFetchFailure()
    expect(isNetworkError(networkError)).toBe(true)
    await act(async () => {
      rejectRefresh(networkError)
      await refreshTask
    })
    await waitFor(() =>
      expect(queryClient.getQueryState(desktopQueryKeys.accessCatalog)?.status).toBe('error')
    )
    expect(queryClient.getQueryData<AccessCatalog>(desktopQueryKeys.accessCatalog)).toMatchObject({
      userId: HARNESS_ME.id,
      agentNames: ['agent-x', 'agent-y'],
    })
    expect.soft((screen.getByTestId('send-button') as HTMLButtonElement).disabled).toBe(false)
    expect((composer as HTMLTextAreaElement).value).toBe(draft)
    expect(screen.getByTestId('composer-file-chip').textContent).toContain('notes.txt')
    expect(clerum.rpc.invokeHostMessage).not.toHaveBeenCalled()

    let rejectServerError!: (error: Error) => void
    pendingCatalogRefresh = new Promise<AccessCatalog>((_resolve, reject) => {
      rejectServerError = reject
    })
    const callsBeforeServerError = handle.refreshCatalog.mock.calls.length
    let serverErrorRefreshTask: Promise<unknown> | undefined
    act(() => {
      serverErrorRefreshTask = realController.current?.handleRefreshWorkspaceData(
        DESKTOP_ROUTES.agents
      )
    })
    await waitFor(() =>
      expect(handle.refreshCatalog.mock.calls.length).toBeGreaterThan(callsBeforeServerError)
    )
    await waitFor(() =>
      expect(queryClient.getQueryState(desktopQueryKeys.accessCatalog)?.fetchStatus).toBe(
        'fetching'
      )
    )
    const serverError = await produceSerializedAccessCatalogHttpFailure(500)
    expect(httpErrorStatus(serverError)).toBe(500)
    expect(isNetworkError(serverError)).toBe(false)
    expect(realController.current?.selectedAgent).toBe('agent-x')
    expect(queryClient.getQueryData<AccessCatalog>(desktopQueryKeys.accessCatalog)).toMatchObject({
      userId: HARNESS_ME.id,
      agentNames: ['agent-x', 'agent-y'],
    })
    expect.soft((screen.getByTestId('send-button') as HTMLButtonElement).disabled).toBe(false)
    await act(async () => {
      rejectServerError(serverError)
      await serverErrorRefreshTask
    })
    await waitFor(() =>
      expect(queryClient.getQueryState(desktopQueryKeys.accessCatalog)?.status).toBe('error')
    )
    expect(queryClient.getQueryData<AccessCatalog>(desktopQueryKeys.accessCatalog)).toMatchObject({
      userId: HARNESS_ME.id,
      agentNames: ['agent-x', 'agent-y'],
    })
    expect.soft((screen.getByTestId('send-button') as HTMLButtonElement).disabled).toBe(false)
    expect((composer as HTMLTextAreaElement).value).toBe(draft)
    expect(screen.getByTestId('composer-file-chip').textContent).toContain('notes.txt')

    const sendDenial = await ipcGenericForbidden('rpc:invokeHostMessage')
    expect(httpErrorStatus(sendDenial)).toBe(403)
    expect(isAuthorizationError(sendDenial)).toBe(true)
    clerum.rpc.invokeHostMessage.mockRejectedValueOnce(sendDenial)
    fireEvent.keyDown(composer, { key: 'Enter', code: 'Enter' })
    await vi.waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledOnce(), {
      timeout: 2_000,
    })
    expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledOnce()
    expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[1]).toMatchObject({
      content: draft,
      attachments: [expect.objectContaining({ filename: 'notes.txt' })],
    })
    // The rejected send returns its text and document to the composer.
    await waitFor(() => expect((composer as HTMLTextAreaElement).value).toBe(draft))
    await waitFor(() =>
      expect(screen.getByTestId('composer-file-chip').textContent).toContain('notes.txt')
    )
    expect(screen.queryByRole('button', { name: 'Recover input' })).toBeNull()
  })

  it('preserves text and local attachments across accepted agent switches in the full-page composer', async () => {
    composerPanelHarness.useRealComposerPanel = true
    const hostBridge = window.clerum
    const { clerum } = installAppControllerClerum({ agentNames: ['agent-x', 'agent-y'] })
    Object.assign(clerum, {
      shortcuts: hostBridge.shortcuts,
      app: hostBridge.app,
      gfs: hostBridge.gfs,
      sandboxUi: hostBridge.sandboxUi,
    })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const controller: { current: AppController | null } = { current: null }
    vi.mocked(useAppController).mockImplementation(() => {
      controller.current = actual.useAppController()
      composerPanelHarness.controller = controller.current as unknown as Record<string, unknown>
      return controller.current
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )
    await waitFor(() => expect(controller.current?.isAuthenticated).toBe(true))
    await waitFor(() => expect(controller.current?.initialExperienceLoading).toBe(false))
    const select = async (agent: string) => {
      await act(async () =>
        controller.current!.handleSelectChatAgent(agent, { selectLatest: false })
      )
      await waitFor(() => expect(controller.current?.selectedAgent).toBe(agent))
    }
    await select('agent-x')
    const owner = activeWorkspaceTab(controller.current!.workspaceTabs)?.draftOwnerId
    expect(owner).toBeTruthy()
    const composer = () =>
      screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Agent message composer' })
    const draft = 'same unsent composer'
    fireEvent.change(composer(), { target: { value: draft } })
    const picker = document.querySelector<HTMLInputElement>('.composer-file-input')
    if (!picker) throw new Error('The real ComposerPanel picker is unavailable')
    const imageBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3])
    fireEvent.change(picker, {
      target: {
        files: [
          new File(['sample note'], 'spec-note.txt', { type: 'text/plain' }),
          new File([imageBytes], 'spec-image.png', { type: 'image/png' }),
        ],
      },
    })
    await waitFor(() =>
      expect(controller.current?.composerFileAttachments[0]?.status).toBe('ready')
    )
    await waitFor(() => expect(controller.current?.composerImageAttachments).toHaveLength(1))
    const capturedFile = controller.current!.composerFileAttachments[0]
    const capturedImage = controller.current!.composerImageAttachments[0]
    expect(capturedFile?.filename).toBe('spec-note.txt')
    expect(capturedImage?.dataBase64).toBe(btoa(String.fromCharCode(...imageBytes)))
    const imagePreview = capturedImage?.previewDataUrl

    for (const agent of ['agent-y', 'agent-x']) {
      await select(agent)
      expect(activeWorkspaceTab(controller.current!.workspaceTabs)?.draftOwnerId).toBe(owner)
      expect(composer().value).toBe(draft)
      expect(controller.current?.composerFileAttachments[0]).toEqual(capturedFile)
      expect(controller.current?.composerImageAttachments[0]).toEqual(capturedImage)
    }
    expect(controller.current?.composerImageAttachments[0]?.previewDataUrl).toBe(imagePreview)
    expect(clerum.rpc.invokeHostMessage).not.toHaveBeenCalled()
  })

  it.each(['files', 'preview'] as const)(
    'keeps actual ComposerPanel drafts on their App-created workspace tabs from %s',
    async source => {
      composerPanelHarness.useRealComposerPanel = true
      const existingBridge = window.clerum
      const { clerum, handle } = installAppControllerClerum({ agentNames: ['agent-x', 'agent-y'] })
      Object.assign(clerum, {
        shortcuts: existingBridge.shortcuts,
        app: existingBridge.app,
        gfs: existingBridge.gfs,
        sandboxUi: existingBridge.sandboxUi,
      })
      const actual =
        await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
      const realController: { current: AppController | null } = { current: null }
      vi.mocked(useAppController).mockImplementation(() => {
        realController.current = actual.useAppController()
        composerPanelHarness.controller = realController.current as unknown as Record<
          string,
          unknown
        >
        return realController.current
      })
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      render(
        <QueryClientProvider client={queryClient}>
          <AgentTaskTrackerProvider>
            <App />
          </AgentTaskTrackerProvider>
        </QueryClientProvider>
      )

      await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
      await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
      await act(async () => {
        realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
      })
      const tabA = activeWorkspaceTab(realController.current!.workspaceTabs)
      if (!tabA || tabA.kind !== 'chat') throw new Error('App did not create New Chat A')
      expect(tabA.chat).toEqual({ agentRef: 'agent-x', chatId: null })
      const originalDraftOwnerId = tabA.draftOwnerId
      const inputA = screen.getByRole('textbox', { name: 'Agent message composer' })
      const preservedText = 'draft owned by New Chat A with an @mention'
      fireEvent.change(inputA, { target: { value: preservedText } })
      expect(
        (screen.getByRole('textbox', { name: 'Agent message composer' }) as HTMLTextAreaElement)
          .value
      ).toBe(preservedText)

      await act(async () => {
        realController.current?.handleSelectChatAgent('agent-y', { selectLatest: false })
      })
      await waitFor(() => expect(realController.current?.selectedAgent).toBe('agent-y'))
      const tabAfterAgentB = activeWorkspaceTab(realController.current!.workspaceTabs)
      if (tabAfterAgentB?.kind !== 'chat' || tabAfterAgentB.id !== tabA.id) {
        throw new Error('agent retarget changed the addressed New Chat tab')
      }
      expect(tabAfterAgentB.draftOwnerId).toBe(originalDraftOwnerId)
      expect(
        (screen.getByRole('textbox', { name: 'Agent message composer' }) as HTMLTextAreaElement)
          .value
      ).toBe(preservedText)

      await act(async () => {
        realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
      })
      await waitFor(() => expect(realController.current?.selectedAgent).toBe('agent-x'))
      const tabAfterAgentA = activeWorkspaceTab(realController.current!.workspaceTabs)
      if (tabAfterAgentA?.kind !== 'chat' || tabAfterAgentA.id !== tabA.id) {
        throw new Error('returning to the original agent changed the addressed New Chat tab')
      }
      expect(tabAfterAgentA.draftOwnerId).toBe(originalDraftOwnerId)
      expect(
        (screen.getByRole('textbox', { name: 'Agent message composer' }) as HTMLTextAreaElement)
          .value
      ).toBe(preservedText)

      const staleResourceUri = 'gfs://main/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
      const resourceUri = 'gfs://main/0123456789abcdef0123456789abcdef'
      const openSource = (uri: string) => {
        if (source === 'files') {
          realController.current?.openFilesSection(uri)
        } else {
          const preview = resolveGfsPreview({ gfsUri: uri, name: 'report.md', bytes: 4 })
          if (!preview) throw new Error('Expected the markdown preview producer')
          realController.current?.openPreviewSection(preview)
        }
      }
      act(() => openSource(staleResourceUri))
      await waitFor(() =>
        expect(activeWorkspaceTab(realController.current!.workspaceTabs)?.kind).toBe(source)
      )
      const contentPanel = document.querySelector('.content-panel') as HTMLElement | null
      if (!contentPanel) throw new Error('The App content panel is unavailable')
      Object.defineProperty(contentPanel, 'clientWidth', { configurable: true, get: () => 300 })
      act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
      await act(async () => {
        await Promise.resolve()
      })
      await act(async () => {
        // Advance Navigation and invoke New Chat before React commits the resource
        // snapshot. The resource comes from the accepted live workspace write.
        openSource(resourceUri)
        sidebarHarness.props?.onNewChat?.()
        await Promise.resolve()
      })
      await waitFor(() =>
        expect(activeWorkspaceTab(realController.current!.workspaceTabs)?.kind).toBe('chat')
      )
      const tabB = activeWorkspaceTab(realController.current!.workspaceTabs)
      if (!tabB || tabB.kind !== 'chat' || tabB.id === tabA.id) {
        throw new Error('App New Chat did not create a distinct tab from the resource route')
      }
      expect(tabB.chat).toEqual({ agentRef: 'agent-x', chatId: null })
      await waitFor(() =>
        expect(
          screen.getByTestId('chat-page-surface').getAttribute('data-workspace-chat-tab-id')
        ).toBe(tabB.id)
      )
      const inputB = screen.getByRole('textbox', { name: 'Agent message composer' })
      expect((inputB as HTMLTextAreaElement).value).toBe(resourceUri)
      fireEvent.change(inputB, { target: { value: 'draft owned by New Chat B' } })
      expect(
        (screen.getByRole('textbox', { name: 'Agent message composer' }) as HTMLTextAreaElement)
          .value
      ).toBe('draft owned by New Chat B')

      act(() => realController.current?.openFilesSection(resourceUri))
      await waitFor(() =>
        expect(activeWorkspaceTab(realController.current!.workspaceTabs)?.kind).toBe('files')
      )
      await act(async () => {
        sidebarHarness.props?.onNewChat?.()
        await Promise.resolve()
      })
      await waitFor(() =>
        expect(activeWorkspaceTab(realController.current!.workspaceTabs)?.kind).toBe('chat')
      )
      const tabC = activeWorkspaceTab(realController.current!.workspaceTabs)
      if (!tabC || tabC.kind !== 'chat' || [tabA.id, tabB.id].includes(tabC.id)) {
        throw new Error('App did not create a separate resource-prefilled Chat tab')
      }
      expect(tabC.chat).toEqual({ agentRef: 'agent-x', chatId: null })
      await waitFor(() =>
        expect(
          (screen.getByRole('textbox', { name: 'Agent message composer' }) as HTMLTextAreaElement)
            .value
        ).toBe(resourceUri)
      )

      const tabBReturnIndex = realController.current!.workspaceTabs.tabs.findIndex(
        tab => tab.id === tabB.id
      )
      const selectorsBeforeSwitch = Array.from(
        document.querySelectorAll<HTMLButtonElement>('.chat-view-tab__select')
      )
      const tabBReturnButton = selectorsBeforeSwitch[tabBReturnIndex]
      if (!tabBReturnButton) throw new Error('New Chat B tab selector was not rendered')
      fireEvent.click(tabBReturnButton)
      await waitFor(() =>
        expect(
          screen.getByTestId('chat-page-surface').getAttribute('data-workspace-chat-tab-id')
        ).toBe(tabB.id)
      )
      expect(
        (screen.getByRole('textbox', { name: 'Agent message composer' }) as HTMLTextAreaElement)
          .value
      ).toBe('draft owned by New Chat B')

      const tabAIndex = realController.current!.workspaceTabs.tabs.findIndex(
        tab => tab.id === tabA.id
      )
      const selectors = Array.from(
        document.querySelectorAll<HTMLButtonElement>('.chat-view-tab__select')
      )
      const tabAButton = selectors[tabAIndex]
      if (!tabAButton) throw new Error('New Chat A tab selector was not rendered')
      fireEvent.click(tabAButton)
      await waitFor(() =>
        expect(
          screen.getByTestId('chat-page-surface').getAttribute('data-workspace-chat-tab-id')
        ).toBe(tabA.id)
      )
      expect(
        (screen.getByRole('textbox', { name: 'Agent message composer' }) as HTMLTextAreaElement)
          .value
      ).toBe(preservedText)

      const tabBIndex = realController.current!.workspaceTabs.tabs.findIndex(
        tab => tab.id === tabB.id
      )
      const refreshedSelectors = Array.from(
        document.querySelectorAll<HTMLButtonElement>('.chat-view-tab__select')
      )
      const tabBButton = refreshedSelectors[tabBIndex]
      if (!tabBButton) throw new Error('New Chat B tab selector was not rendered')
      fireEvent.click(tabBButton)
      await waitFor(() =>
        expect(
          screen.getByTestId('chat-page-surface').getAttribute('data-workspace-chat-tab-id')
        ).toBe(tabB.id)
      )
      expect
        .soft(
          (screen.getByRole('textbox', { name: 'Agent message composer' }) as HTMLTextAreaElement)
            .value
        )
        .toBe('draft owned by New Chat B')

      const closeButtons = Array.from(
        document.querySelectorAll<HTMLButtonElement>('.chat-view-tab__close')
      )
      const tabACloseButton = closeButtons[tabAIndex]
      if (!tabACloseButton) throw new Error('New Chat A close button was not rendered')
      fireEvent.click(tabACloseButton)
      await waitFor(() =>
        expect(realController.current?.workspaceTabs.tabs.some(tab => tab.id === tabA.id)).toBe(
          false
        )
      )
      expect(realController.current?.workspaceTabs.activeTabId).toBe(tabB.id)
      expect(
        (screen.getByRole('textbox', { name: 'Agent message composer' }) as HTMLTextAreaElement)
          .value
      ).toBe('draft owned by New Chat B')

      const notes = new File(['tab-owned attachment'], 'tab-notes.txt', { type: 'text/plain' })
      clerum.rpc.invokeHostMessage.mockRejectedValueOnce(new Error('network down'))
      const filePicker = document.querySelector<HTMLInputElement>('.composer-file-input')
      if (!filePicker) throw new Error('The real ComposerPanel file picker is unavailable')
      fireEvent.change(filePicker, { target: { files: [notes] } })
      await waitFor(() =>
        expect(screen.getByTestId('composer-file-chip').getAttribute('data-file-status')).toBe(
          'ready'
        )
      )
      const inputForFailedSend = screen.getByRole('textbox', { name: 'Agent message composer' })
      fireEvent.keyDown(inputForFailedSend, { key: 'Enter', code: 'Enter' })
      const recoverInput = await screen.findByRole('button', { name: 'Recover input' })
      expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(1)
      expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[1]).toMatchObject({
        content: 'draft owned by New Chat B',
        attachments: [expect.objectContaining({ filename: 'tab-notes.txt' })],
      })

      await waitFor(() => expect((recoverInput as HTMLButtonElement).disabled).toBe(false))
      fireEvent.click(recoverInput)
      await act(async () => Promise.resolve())
      expect(screen.queryByRole('button', { name: 'Recover input' })).toBeNull()
      expect(
        (screen.getByRole('textbox', { name: 'Agent message composer' }) as HTMLTextAreaElement)
          .value
      ).toBe('draft owned by New Chat B')
      expect(screen.getByTestId('composer-file-chip').textContent).toContain('tab-notes.txt')
      expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(1)

      handle.getSessionState
        .mockResolvedValueOnce({ authenticated: false, me: null })
        .mockResolvedValueOnce({
          authenticated: true,
          me: {
            ...HARNESS_ME,
            id: 'user-b',
            email: 'user-b@example.test',
            teamId: 'team-b',
            teamName: 'Team B',
          },
        })
      await act(async () => realController.current?.loadSession())
      await waitFor(() => expect(realController.current?.isAuthenticated).toBe(false))
      await waitFor(() => expect(realController.current?.workspaceTabs.tabs).toHaveLength(1))
      await act(async () => realController.current?.loadSession())
      await waitFor(() => expect(realController.current?.currentTeamId).toBe('team-b'))
      await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
      expect(screen.queryByText('draft owned by New Chat B')).toBeNull()
      await act(async () => {
        realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
      })
      await waitFor(() =>
        expect(
          (screen.getByRole('textbox', { name: 'Agent message composer' }) as HTMLTextAreaElement)
            .value
        ).toBe('')
      )
      handle.logout.mockResolvedValue({ ok: true, sessionGeneration: 2 })
      handle.getSessionState.mockResolvedValueOnce({ authenticated: false, me: null })
      await act(async () => realController.current?.handleLogout())
      await act(async () => realController.current?.loadSession())
      await waitFor(() => expect(realController.current?.isAuthenticated).toBe(false))
      expect(realController.current?.workspaceTabs.tabs).toHaveLength(1)
      expect(screen.queryByRole('textbox', { name: 'Agent message composer' })).toBeNull()
      expect(screen.queryByText('draft owned by New Chat B')).toBeNull()
      queryClient.clear()
    }
  )

  it.each(['agent-y', 'agent-x'] as const)(
    'handles an occupied %s blank when the real saved-drawer breadcrumb starts New Chat',
    async occupiedAgent => {
      const previousScroll = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
      Object.defineProperty(Element.prototype, 'scrollIntoView', {
        configurable: true,
        value: vi.fn(),
      })
      restoreScrollIntoView = () => {
        if (previousScroll)
          Object.defineProperty(Element.prototype, 'scrollIntoView', previousScroll)
        else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
      }
      composerPanelHarness.useActualChatPage = true
      const existingBridge = window.clerum
      const { clerum } = installAppControllerClerum({ agentNames: ['agent-x', 'agent-y'] })
      Object.assign(clerum, {
        shortcuts: existingBridge.shortcuts,
        app: existingBridge.app,
        gfs: existingBridge.gfs,
        sandboxUi: existingBridge.sandboxUi,
      })
      const actual =
        await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
      const realController: { current: AppController | null } = { current: null }
      vi.mocked(useAppController).mockImplementation(() => {
        realController.current = actual.useAppController()
        return realController.current
      })
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      render(
        <QueryClientProvider client={queryClient}>
          <AgentTaskTrackerProvider>
            <App />
          </AgentTaskTrackerProvider>
        </QueryClientProvider>
      )
      await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
      await clerum.chat.create('agent-x', 'saved-breadcrumb')
      let tabs = createWorkspaceTabsState('foreign-blank', occupiedAgent)
      tabs = openFilesTab(tabs, { id: 'files', path: null })
      tabs = openChatTab(tabs, { id: 'saved-tab', agentRef: 'agent-x', chatId: 'saved-breadcrumb' })
      tabs = selectWorkspaceTab(tabs, 'files')
      await act(async () => realController.current?.setWorkspaceTabs(tabs))
      const foreignOwner = tabs.tabs.find(tab => tab.id === 'foreign-blank')?.draftOwnerId
      if (!foreignOwner) throw new Error('Missing foreign blank owner')
      expect(setComposerDraft(null, 'existing draft', occupiedAgent, foreignOwner)).toBe(true)
      await act(async () => {
        realController.current?.handleSelectChatAgent('agent-x', {
          chatId: 'saved-breadcrumb',
          selectLatest: false,
          keepNavItem: true,
        })
      })
      await waitFor(() => expect(realController.current?.activeChatId).toBe('saved-breadcrumb'))
      const contentPanel = document.querySelector('.content-panel') as HTMLElement | null
      if (!contentPanel) throw new Error('The App content panel is unavailable')
      Object.defineProperty(contentPanel, 'clientWidth', { configurable: true, get: () => 1000 })
      act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
      await waitFor(() => expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true))
      const breadcrumb = await screen.findByRole('navigation', { name: 'Chat breadcrumb' })
      fireEvent.click(within(breadcrumb).getByRole('button', { name: 'agent-x' }))
      await waitFor(() => expect(realController.current?.activeChatId).toBeNull())
      expect(realController.current?.workspaceTabs.activeTabId).toBe('files')
      const composer = screen.getByRole('textbox', { name: 'Agent message composer' })
      expect((composer as HTMLTextAreaElement).value).toBe(
        occupiedAgent === 'agent-x' ? 'existing draft' : ''
      )
      expect(getComposerDraft(null, occupiedAgent, foreignOwner)).toBe('existing draft')
      if (occupiedAgent === 'agent-x')
        expect(realController.current?.lastActiveChatTabId).toBe('foreign-blank')
      clerum.rpc.invokeHostMessage.mockResolvedValue({ response: 'accepted' })
      fireEvent.change(composer, { target: { value: 'breadcrumb new chat' } })
      act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
      await waitFor(() => expect(appHeaderHarness.props?.chatDrawerOpen).toBe(false))
      act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
      await waitFor(() => expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true))
      const reopenedComposer = screen.getByRole('textbox', { name: 'Agent message composer' })
      expect((reopenedComposer as HTMLTextAreaElement).value).toBe('breadcrumb new chat')
      expect(realController.current?.workspaceTabs.activeTabId).toBe('files')
      fireEvent.keyDown(reopenedComposer, { key: 'Enter', code: 'Enter' })
      await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledOnce())
      expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[1]).toMatchObject({
        content: 'breadcrumb new chat',
      })
      expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[1].threadId).not.toBe('saved-breadcrumb')
      if (occupiedAgent !== 'agent-x')
        expect(getComposerDraft(null, occupiedAgent, foreignOwner)).toBe('existing draft')
      queryClient.clear()
    }
  )

  it('places and sends the default agent through the real unbound Chat page', async () => {
    const previousScroll = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    })
    restoreScrollIntoView = () => {
      if (previousScroll) Object.defineProperty(Element.prototype, 'scrollIntoView', previousScroll)
      else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
    }
    composerPanelHarness.useActualChatPage = true
    const existingBridge = window.clerum
    const { clerum } = installAppControllerClerum({ agentNames: ['agent-x'] })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: existingBridge.sandboxUi,
    })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      return realController.current
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )
    await waitFor(() => expect(realController.current?.selectedAgent).toBe('agent-x'))
    const blank = activeWorkspaceTab(realController.current!.workspaceTabs)
    expect(blank).toMatchObject({ kind: 'chat', chat: { agentRef: 'agent-x', chatId: null } })
    if (!blank?.draftOwnerId) throw new Error('Default chat has no exact owner')
    const composer = await screen.findByRole('textbox', { name: 'Agent message composer' })
    fireEvent.change(composer, { target: { value: 'default agent input' } })
    expect(getComposerDraft(null, 'agent-x', blank.draftOwnerId)).toBe('default agent input')
    clerum.rpc.invokeHostMessage.mockResolvedValue({ response: 'accepted' })
    fireEvent.keyDown(composer, { key: 'Enter', code: 'Enter' })
    await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledOnce())
    expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[0]).toBe('agent-x')
    expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[1].content).toBe('default agent input')
    queryClient.clear()
  })

  it.each([
    { source: 'files', inputTiming: 'legal' },
    { source: 'files', inputTiming: 'legal-detach' },
    { source: 'files', inputTiming: 'superseded' },
    { source: 'files', inputTiming: 'drawer-close' },
    { source: 'preview', inputTiming: 'legal' },
    { source: 'preview', inputTiming: 'superseded' },
  ] as const)(
    'guards a just-published first-send chat across $source interactions ($inputTiming input)',
    async ({ source, inputTiming }) => {
      composerPanelHarness.useRealComposerPanel = true
      const existingBridge = window.clerum
      const { clerum, handle } = installAppControllerClerum({ agentNames: ['agent-x'] })
      Object.assign(clerum, {
        shortcuts: existingBridge.shortcuts,
        app: existingBridge.app,
        gfs: existingBridge.gfs,
        sandboxUi: existingBridge.sandboxUi,
      })
      const actual =
        await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
      const realController: { current: AppController | null } = { current: null }
      vi.mocked(useAppController).mockImplementation(() => {
        const controller = actual.useAppController()
        realController.current = controller
        composerPanelHarness.controller = controller as unknown as Record<string, unknown>
        return controller
      })
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      render(
        <QueryClientProvider client={queryClient}>
          <AgentTaskTrackerProvider>
            <App />
          </AgentTaskTrackerProvider>
        </QueryClientProvider>
      )
      await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
      await act(async () => {
        realController.current!.handleSelectChatAgent('agent-x', { selectLatest: false })
      })
      const original = activeWorkspaceTab(realController.current!.workspaceTabs)
      if (!original?.draftOwnerId) throw new Error('Missing original blank owner')
      const resource = 'gfs://main/0123456789abcdef0123456789abcdef'
      act(() => {
        if (source === 'files') realController.current!.openFilesSection(resource)
        else {
          const preview = resolveGfsPreview({ gfsUri: resource, name: 'report.md', bytes: 4 })
          if (!preview) throw new Error('Missing resource preview')
          realController.current!.openPreviewSection(preview)
        }
      })
      const sourceId = realController.current!.getWorkspaceTabs().activeTabId
      const contentPanel = document.querySelector('.content-panel') as HTMLElement | null
      if (!contentPanel) throw new Error('Missing content panel')
      Object.defineProperty(contentPanel, 'clientWidth', { configurable: true, get: () => 1000 })
      act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
      await waitFor(() => expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true))
      const composer = await screen.findByRole('textbox', { name: 'Agent message composer' })
      expect(
        screen.getByTestId('chat-page-surface').getAttribute('data-workspace-chat-tab-id')
      ).toBe(original.id)
      const accepted = 'first send before resource New Chat'
      fireEvent.change(composer, { target: { value: accepted } })
      expect((composer as HTMLTextAreaElement).value).toBe(accepted)
      expect(getComposerDraft(null, 'agent-x', original.draftOwnerId)).toBe(accepted)
      clerum.rpc.invokeHostMessage.mockResolvedValue({ response: 'accepted' })
      let savedId: string | null = null
      let publishedAtLastActive: WorkspaceState | null = null
      let renderedAtLastActive: WorkspaceState | null = null
      let draftBeforeSupersession = ''
      let draftAfterSupersession = ''
      let originalConnected = false
      let connectedAfterSupersession = false
      let releaseLastActive!: () => void
      const heldLastActive = new Promise<void>(resolve => {
        releaseLastActive = resolve
      })
      const dispatchInput = (value: string) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
        if (!setter) throw new Error('Missing textarea value setter')
        setter.call(composer, value)
        composer.dispatchEvent(new Event('input', { bubbles: true }))
      }
      const setLastActive = clerum.chat.setLastActive.getMockImplementation()
      if (!setLastActive) throw new Error('Missing last-active producer')
      clerum.chat.setLastActive.mockImplementationOnce(async (agentRef, chatId) => {
        savedId = chatId
        publishedAtLastActive = realController.current!.getWorkspaceTabs()
        renderedAtLastActive = realController.current!.workspaceTabs
        originalConnected = composer.isConnected
        if (inputTiming === 'legal' || inputTiming === 'legal-detach')
          dispatchInput('legal handoff input')
        draftBeforeSupersession = getComposerDraft(chatId, agentRef)
        if (inputTiming === 'drawer-close') appHeaderHarness.props?.onToggleChatDrawer?.()
        else if (inputTiming !== 'legal-detach') sidebarHarness.props?.onNewChat?.()
        connectedAfterSupersession = composer.isConnected
        if (inputTiming === 'superseded' || inputTiming === 'drawer-close')
          dispatchInput('obsolete handoff input')
        draftAfterSupersession = getComposerDraft(chatId, agentRef)
        await setLastActive(agentRef, chatId)
        if (inputTiming === 'legal-detach') await heldLastActive
      })
      fireEvent.keyDown(composer, { key: 'Enter', code: 'Enter' })
      try {
        await waitFor(() => expect(savedId).toBeTruthy())
        if (inputTiming === 'legal-detach') {
          await waitFor(() => expect(composer.isConnected).toBe(false))
          expect(clerum.rpc.invokeHostMessage).not.toHaveBeenCalled()
          const lateAccepted = setComposerDraft(
            null,
            'late detached write',
            'agent-x',
            original.draftOwnerId
          )
          expect(getComposerDraft(savedId, 'agent-x')).toBe('legal handoff input')
          expect(lateAccepted).toBe(false)
          releaseLastActive()
        }
        await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledOnce())
        expect(publishedAtLastActive!.tabs.some(tab => tab.chat?.chatId === savedId)).toBe(true)
        expect(publishedAtLastActive!.activeTabId).toBe(sourceId)
        expect(renderedAtLastActive!.tabs.some(tab => tab.chat?.chatId === savedId)).toBe(false)
        expect(originalConnected).toBe(true)
        if (inputTiming === 'superseded' || inputTiming === 'drawer-close')
          expect(connectedAfterSupersession).toBe(true)
        expect(draftBeforeSupersession).toBe(
          inputTiming === 'legal' || inputTiming === 'legal-detach'
            ? 'legal handoff input'
            : accepted
        )
        expect(draftAfterSupersession).toBe(draftBeforeSupersession)
        expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[1]).toMatchObject({
          threadId: savedId,
          content: accepted,
        })
        const current = realController.current!.getWorkspaceTabs()
        expect(current.tabs.some(tab => tab.kind === 'chat' && tab.chat?.chatId === savedId)).toBe(
          true
        )
        const blank = current.tabs.find(tab => tab.kind === 'chat' && tab.chat?.chatId === null)
        if (!blank?.draftOwnerId) throw new Error('Missing new resource blank')
        expect(getComposerDraft(null, 'agent-x', blank.draftOwnerId)).toBe(
          inputTiming === 'drawer-close' || inputTiming === 'legal-detach' ? '' : resource
        )
        expect(blank.draftOwnerId, JSON.stringify(current.tabs)).not.toBe(original.draftOwnerId)
        expect(current.activeTabId).toBe(sourceId)
        if (inputTiming === 'legal-detach') {
          await waitFor(() => expect(realController.current?.activeChatId).toBe(savedId))
        } else if (inputTiming !== 'drawer-close') {
          await waitFor(() => expect(realController.current?.activeChatId).toBeNull())
        } else {
          await waitFor(() => expect(appHeaderHarness.props?.chatDrawerOpen).toBe(false))
        }
        if (source === 'files' && inputTiming === 'superseded') {
          const snapshot = realController.current!.captureWorkspaceNavigation()
          let restoreIntent = 0
          act(() => {
            restoreIntent = realController.current!.beginUserNavigationIntent()
          })
          const blankIndex = realController.current!.workspaceTabs.tabs.findIndex(
            tab => tab.id === blank.id
          )
          const close =
            document.querySelectorAll<HTMLButtonElement>('.chat-view-tab__close')[blankIndex]
          if (!close) throw new Error('Missing resource blank close button')
          fireEvent.click(close)
          await waitFor(() =>
            expect(
              realController.current!.getWorkspaceTabs().tabs.some(tab => tab.id === blank.id)
            ).toBe(false)
          )
          expect(getComposerDraft(null, 'agent-x', blank.draftOwnerId)).toBe('')
          act(() =>
            expect(
              realController.current!.restoreWorkspaceNavigation(snapshot, restoreIntent)
            ).not.toBeNull()
          )
          const restored = realController
            .current!.getWorkspaceTabs()
            .tabs.find(tab => tab.id === blank.id)
          if (!restored?.draftOwnerId) throw new Error('Missing restored resource blank')
          expect(restored.draftOwnerId).not.toBe(blank.draftOwnerId)
          expect(getComposerDraft(null, 'agent-x', restored.draftOwnerId)).toBe('')
          expect(
            realController
              .current!.getWorkspaceTabs()
              .tabs.some(tab => tab.chat?.chatId === savedId)
          ).toBe(true)
          handle.logout.mockResolvedValueOnce({ ok: true, sessionGeneration: 2 })
          handle.getSessionState.mockResolvedValueOnce({ authenticated: false, me: null })
          await act(async () => realController.current!.handleLogout())
          await act(async () => realController.current!.loadSession())
          await waitFor(() => expect(realController.current?.isAuthenticated).toBe(false))
          expect(getComposerDraft(null, 'agent-x', restored.draftOwnerId)).toBe('')
          expect(getComposerDraft(savedId, 'agent-x')).toBe('')
        }
      } finally {
        releaseLastActive()
        queryClient.clear()
      }
    }
  )

  it('matches a generated text journal through the mounted App and composer', async () => {
    composerPanelHarness.useRealComposerPanel = true
    const bridge = window.clerum
    type Agent = 'agent-x' | 'agent-y'
    type Model = {
      agent: Agent
      text: string
      revision: number
      clock: number
      logicalOwner: 'blank-0' | 'saved-0'
      focusedSurface: 'chat' | 'files'
      phase: 'blank' | 'saved' | 'deleted' | 'reset'
      posts: number
      hasVerified: boolean
      hasOpened: boolean
      attempts: Array<{
        owner: 'blank-0' | 'saved-0'
        agent: Agent
        capturedText: string
        capturedRevision: number
        normalizedPayload: string
        destinationChatId: string | null
        staged: boolean
        postStarted: boolean
      }>
      sibling: {
        label: 'blank-1'
        owner: string
        agent: Agent
        text: string
        revision: number
      } | null
    }
    type Real = {
      controller: { current: AppController | null }
      clerum: ReturnType<typeof installAppControllerClerum>['clerum']
      handle: ReturnType<typeof installAppControllerClerum>['handle']
      scheduler: fc.Scheduler
      owner: string
      tabId: string
      chatId: string | null
    }
    type Cmd = fc.AsyncCommand<Model, Real>
    const seen = new Set<string>()
    const scheduledKinds = new Set<string>()
    const rejectionDeleteOrders = new Set<string>()
    const settleScheduled = async (real: Real, done: () => boolean) => {
      for (let round = 0; round < 40; round += 1) {
        if (done() && real.scheduler.count() === 0) return
        if (real.scheduler.count() === 0)
          await waitFor(() => expect(done() || real.scheduler.count() > 0).toBe(true))
        await act(async () => {
          if (real.scheduler.count() > 0) await real.scheduler.waitOne()
        })
      }
      throw new Error('The generated operation did not settle')
    }
    const editor = () => screen.getByRole('textbox', { name: 'Agent message composer' })
    const compareBlank = (model: Model, real: Real) => {
      expect(model.logicalOwner).toBe('blank-0')
      expect(activeWorkspaceTab(real.controller.current!.getWorkspaceTabs())?.kind).toBe(
        model.focusedSurface
      )
      expect((editor() as HTMLTextAreaElement).value).toBe(model.text)
      expect(getComposerDraft(null, model.agent, real.owner)).toBe(model.text)
      expect(getComposerDraftRevision(null, model.agent, real.owner)).toBe(model.revision)
      expect(activeWorkspaceTab(real.controller.current!.getWorkspaceTabs())?.draftOwnerId).toBe(
        real.owner
      )
      if (model.sibling) {
        expect(getComposerDraft(null, model.sibling.agent, model.sibling.owner)).toBe(
          model.sibling.text
        )
        expect(getComposerDraftRevision(null, model.sibling.agent, model.sibling.owner)).toBe(
          model.sibling.revision
        )
      }
    }
    const edit = (value: string): Cmd => ({
      check: model => model.phase === 'blank',
      async run(model, real) {
        seen.add('edit')
        fireEvent.change(editor(), { target: { value } })
        if (model.text !== value) model.revision = ++model.clock
        model.text = value
        compareBlank(model, real)
      },
      toString: () => `edit(${JSON.stringify(value)})`,
    })
    const select = (agent: Agent): Cmd => ({
      check: model => model.phase === 'blank',
      async run(model, real) {
        seen.add('selection')
        await act(async () =>
          real.controller.current!.handleSelectChatAgent(agent, { selectLatest: false })
        )
        await waitFor(() => expect(real.controller.current?.selectedAgent).toBe(agent))
        model.agent = agent
        compareBlank(model, real)
      },
      toString: () => `select(${agent})`,
    })
    const files: Cmd = {
      check: model => model.phase === 'blank',
      async run(model, real) {
        seen.add('files')
        act(() => real.controller.current!.openFilesSection(null))
        model.focusedSurface = 'files'
        await waitFor(() =>
          expect(activeWorkspaceTab(real.controller.current!.workspaceTabs)?.kind).toBe('files')
        )
        const index = real.controller.current!.workspaceTabs.tabs.findIndex(
          tab => tab.id === real.tabId
        )
        const button = document.querySelectorAll<HTMLButtonElement>('.chat-view-tab__select')[index]
        if (!button) throw new Error('Missing original workspace tab')
        fireEvent.click(button)
        model.focusedSurface = 'chat'
        await waitFor(() =>
          expect(activeWorkspaceTab(real.controller.current!.workspaceTabs)?.id).toBe(real.tabId)
        )
        compareBlank(model, real)
      },
      toString: () => 'files-and-return',
    }
    const sibling: Cmd = {
      check: model => model.phase === 'blank' && model.sibling === null,
      async run(model, real) {
        seen.add('sibling')
        act(() => real.controller.current!.openFilesSection(null))
        model.focusedSurface = 'files'
        await act(async () =>
          real.controller.current!.handleSelectChatAgent(model.agent, { selectLatest: false })
        )
        const second = activeWorkspaceTab(real.controller.current!.getWorkspaceTabs())
        if (!second?.draftOwnerId || second.id === real.tabId)
          throw new Error('Missing independently owned sibling')
        await waitFor(() =>
          expect(
            screen.getByTestId('chat-page-surface').getAttribute('data-workspace-chat-tab-id')
          ).toBe(second.id)
        )
        const text = 'independent sibling draft'
        fireEvent.change(editor(), { target: { value: text } })
        model.sibling = {
          label: 'blank-1',
          owner: second.draftOwnerId,
          agent: model.agent,
          text,
          revision: ++model.clock,
        }
        const index = real.controller.current!.workspaceTabs.tabs.findIndex(
          tab => tab.id === real.tabId
        )
        const button = document.querySelectorAll<HTMLButtonElement>('.chat-view-tab__select')[index]
        if (!button) throw new Error('Missing original workspace tab')
        fireEvent.click(button)
        model.focusedSurface = 'chat'
        await waitFor(() =>
          expect(activeWorkspaceTab(real.controller.current!.workspaceTabs)?.id).toBe(real.tabId)
        )
        compareBlank(model, real)
      },
      toString: () => 'independent-sibling',
    }
    const latest: Cmd = {
      check: model => model.phase === 'blank' && model.posts === 0 && !model.hasOpened,
      async run(model, real) {
        seen.add('latest-with-edit')
        const newerAgent: Agent = model.agent === 'agent-x' ? 'agent-y' : 'agent-x'
        real.clerum.chat.getIndex.mockImplementationOnce((agent: string) =>
          real.scheduler.schedule(real.clerum.readIndex(agent), 'latest-index')
        )
        act(() =>
          real.controller.current!.handleSelectChatAgent(newerAgent, { selectLatest: true })
        )
        await waitFor(() => expect(real.scheduler.count()).toBeGreaterThan(0))
        await waitFor(() => expect(real.controller.current?.selectedAgent).toBe(newerAgent))
        model.agent = newerAgent
        compareBlank(model, real)
        const newerText = `${model.text} latest`
        fireEvent.change(editor(), { target: { value: newerText } })
        model.revision = ++model.clock
        model.text = newerText
        compareBlank(model, real)
        await act(async () => real.scheduler.waitOne())
        expect(real.controller.current?.activeChatId).toBeNull()
        compareBlank(model, real)
      },
      toString: () => 'latest-with-edit',
    }
    const specificOpen: Cmd = {
      check: model => model.phase === 'blank' && model.posts === 0 && !model.hasOpened,
      async run(model, real) {
        seen.add('specific-open')
        model.hasOpened = true
        const savedId = 'generated-specific-chat'
        await real.clerum.chat.create(model.agent, savedId)
        act(() => real.controller.current!.openFilesSection(null))
        const load = real.clerum.rpc.loadSessionMessages.getMockImplementation()
        if (!load) throw new Error('Missing transcript producer')
        let openStarted = false
        real.clerum.rpc.loadSessionMessages.mockImplementationOnce((...args) => {
          openStarted = true
          return real.scheduler.schedule(load(...args), 'specific-open')
        })
        act(() =>
          real.controller.current!.handleSelectChatAgent(model.agent, {
            chatId: savedId,
            selectLatest: false,
          })
        )
        for (let step = 0; step < 10 && !openStarted; step += 1) {
          await waitFor(() => expect(openStarted || real.scheduler.count() > 0).toBe(true))
          if (!openStarted) await act(async () => real.scheduler.waitOne())
        }
        expect(openStarted).toBe(true)
        expect(real.scheduler.count()).toBeGreaterThan(0)
        expect(getComposerDraft(null, model.agent, real.owner)).toBe(model.text)
        expect(getComposerDraftRevision(null, model.agent, real.owner)).toBe(model.revision)
        const index = real.controller.current!.workspaceTabs.tabs.findIndex(
          tab => tab.id === real.tabId
        )
        const button = document.querySelectorAll<HTMLButtonElement>('.chat-view-tab__select')[index]
        if (!button) throw new Error('Missing original workspace tab')
        fireEvent.click(button)
        await waitFor(() =>
          expect(activeWorkspaceTab(real.controller.current!.workspaceTabs)?.id).toBe(real.tabId)
        )
        await act(async () => real.scheduler.waitOne())
        await waitFor(() => expect(real.controller.current?.activeChatId).toBeNull())
        compareBlank(model, real)
        expect(real.clerum.rpc.invokeHostMessage).not.toHaveBeenCalled()
      },
      toString: () => 'supersede-specific-open',
    }
    const verifyHost: Cmd = {
      check: model =>
        model.phase === 'blank' &&
        model.agent === 'agent-x' &&
        model.posts === 0 &&
        !model.hasVerified,
      async run(model, real) {
        seen.add('host-verification')
        if (model.hasOpened) seen.add('specific-open-host-verification')
        model.hasVerified = true
        // A rename the host refuses, with the status probe denied too, holds
        // agent-y without navigating (the list reads no host since the catalog).
        const originalProbe = real.clerum.rpc.getHostStatus
        const originalWake = real.clerum.rpc.wakeHost
        const refusal = await ipcGenericForbidden('rpc:renameSession')
        const probeDenial = await ipcHostAccessDenied('rpc:getHostStatus')
        try {
          act(() =>
            real.controller.current!.handleSelectChatAgent('agent-y', { selectLatest: false })
          )
          await waitFor(() => expect(real.controller.current?.selectedAgent).toBe('agent-y'))
          real.clerum.rpc.renameSession.mockRejectedValueOnce(refusal)
          real.clerum.rpc.getHostStatus = vi.fn(async (host: string, ...rest: unknown[]) => {
            if (host === 'agent-y') throw probeDenial
            return originalProbe(host, ...rest)
          })
          await act(async () => {
            await real.controller.current!.handleRenameChatForAgent('agent-y', 'y-chat', 'held')
          })
          await waitFor(() =>
            expect(real.controller.current?.isHostAccessBlocked('agent-y')).toBe(true)
          )
          real.clerum.rpc.getHostStatus = originalProbe
          act(() =>
            real.controller.current!.handleSelectChatAgent('agent-x', { selectLatest: false })
          )
          await waitFor(() => expect(real.controller.current?.selectedAgent).toBe('agent-x'))
          // Re-selecting a held host verifies it with a fresh wake.
          real.clerum.rpc.wakeHost = vi.fn(async (host: string, options?: { fresh?: boolean }) => {
            if (host === 'agent-y' && options?.fresh)
              await real.scheduler.schedule(Promise.resolve(), 'host-verification')
            return originalWake(host, options)
          })
          act(() =>
            real.controller.current!.handleSelectChatAgent('agent-y', { selectLatest: false })
          )
          await waitFor(() => expect(real.scheduler.count()).toBeGreaterThan(0))
          act(() =>
            real.controller.current!.handleSelectChatAgent('agent-x', { selectLatest: false })
          )
          await act(async () => real.scheduler.waitOne())
          await waitFor(() => expect(real.controller.current?.selectedAgent).toBe('agent-x'))
          compareBlank(model, real)
        } finally {
          real.clerum.rpc.getHostStatus = originalProbe
          real.clerum.rpc.wakeHost = originalWake
        }
      },
      toString: () => 'supersede-host-verification',
    }
    const send = (whileHeld: 'none' | 'edit' | 'select' | 'saved-edit'): Cmd => ({
      check: model => model.phase === 'blank' && model.text.trim().length > 0,
      async run(model, real) {
        seen.add(whileHeld === 'none' ? 'send-unchanged' : `send-with-${whileHeld}`)
        if (model.sibling) seen.add('send-with-sibling')
        const accepted = model.text.trim()
        const capturedText = model.text
        const capturedRevision = model.revision
        const agent = model.agent
        const stagedCountBefore = real.clerum.chat.upsertMessages.mock.calls.length
        const attempt = {
          owner: model.logicalOwner,
          agent,
          capturedText,
          capturedRevision,
          normalizedPayload: accepted,
          destinationChatId: null as string | null,
          staged: false,
          postStarted: false,
        }
        model.attempts.push(attempt)
        const create = real.clerum.chat.create.getMockImplementation()
        if (!create) throw new Error('Missing chat create producer')
        real.clerum.chat.create.mockImplementationOnce((...args) =>
          real.scheduler.schedule(create(...args), 'create')
        )
        fireEvent.keyDown(editor(), { key: 'Enter', code: 'Enter' })
        await waitFor(() => expect(real.scheduler.count()).toBeGreaterThan(0))
        if (whileHeld === 'edit') {
          const newerText = `${model.text}!`
          fireEvent.change(editor(), { target: { value: newerText } })
          model.revision = ++model.clock
          model.text = newerText
          compareBlank(model, real)
        } else if (whileHeld === 'select') {
          const newerAgent: Agent = model.agent === 'agent-x' ? 'agent-y' : 'agent-x'
          await act(async () =>
            real.controller.current!.handleSelectChatAgent(newerAgent, { selectLatest: false })
          )
          await waitFor(() => expect(real.controller.current?.selectedAgent).toBe(newerAgent))
          model.agent = newerAgent
          compareBlank(model, real)
        }
        await act(async () => real.scheduler.waitOne())
        if (whileHeld === 'saved-edit') {
          await waitFor(() => expect(real.scheduler.count()).toBeGreaterThan(0))
          await waitFor(() => expect(real.controller.current?.activeChatId).toBeTruthy())
          const newerText = `${model.text} after saved publication`
          fireEvent.change(editor(), { target: { value: newerText } })
          model.revision = ++model.clock
          model.text = newerText
          expect(getComposerDraft(real.controller.current!.activeChatId, agent)).toBe(newerText)
        }
        await settleScheduled(
          real,
          () =>
            real.clerum.rpc.invokeHostMessage.mock.calls.length === model.posts + 1 &&
            real.controller.current?.agentSending === false
        )
        const [target, request] = real.clerum.rpc.invokeHostMessage.mock.calls.at(-1)!
        expect(target).toBe(agent)
        expect(request.content).toBe(accepted)
        expect(request.threadId).toBeTruthy()
        attempt.destinationChatId = String(request.threadId)
        attempt.staged = real.clerum.chat.upsertMessages.mock.calls.length > stagedCountBefore
        attempt.postStarted = true
        expect(attempt).toMatchObject({
          owner: 'blank-0',
          agent,
          capturedText,
          capturedRevision,
          normalizedPayload: request.content,
          destinationChatId: request.threadId,
          staged: true,
          postStarted: true,
        })
        model.posts += 1
        if (whileHeld === 'select') {
          model.text = ''
          model.revision = ++model.clock
          compareBlank(model, real)
        } else if (whileHeld === 'edit') {
          compareBlank(model, real)
        } else if (whileHeld === 'saved-edit') {
          real.chatId = String(request.threadId)
          model.phase = 'saved'
          model.logicalOwner = 'saved-0'
          await waitFor(() => expect((editor() as HTMLTextAreaElement).value).toBe(model.text))
          expect(getComposerDraft(real.chatId, model.agent)).toBe(model.text)
          expect(getComposerDraftRevision(real.chatId, model.agent)).toBe(model.revision)
        } else {
          real.chatId = String(request.threadId)
          model.text = ''
          model.revision = ++model.clock
          model.phase = 'saved'
          model.logicalOwner = 'saved-0'
          await waitFor(() => expect(real.controller.current?.activeChatId).toBe(real.chatId))
          await waitFor(() => expect((editor() as HTMLTextAreaElement).value).toBe(''))
          expect(getComposerDraftRevision(real.chatId, model.agent)).toBe(model.revision)
        }
      },
      toString: () => `send(whileHeld=${whileHeld})`,
    })
    const remove: Cmd = {
      check: model => model.phase === 'saved',
      async run(model, real) {
        seen.add('delete')
        if (model.sibling) seen.add('delete-with-sibling')
        const chatId = real.chatId!
        const fence = await real.controller.current!.captureChatDeleteFence(model.agent)
        let finished = false
        const deleting = real.controller.current!.handleDeleteChatForAgent(
          model.agent,
          chatId,
          fence
        )
        void deleting.then(
          () => {
            finished = true
          },
          () => {
            finished = true
          }
        )
        await settleScheduled(real, () => finished)
        await act(async () => await deleting)
        expect(real.clerum.chat.delete).toHaveBeenCalled()
        expect(getComposerDraft(chatId, model.agent)).toBe('')
        if (model.sibling)
          expect(
            getComposerDraft(null, model.sibling.agent, model.sibling.owner),
            JSON.stringify(real.controller.current!.getWorkspaceTabs())
          ).toBe(model.sibling.text)
        expect(real.clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(model.posts)
        model.phase = 'deleted'
      },
      toString: () => 'delete',
    }
    const logout: Cmd = {
      check: model => model.phase !== 'reset',
      async run(model, real) {
        seen.add('logout')
        real.handle.logout.mockResolvedValueOnce({ ok: true, sessionGeneration: 2 })
        real.handle.getSessionState.mockResolvedValueOnce({ authenticated: false, me: null })
        await act(async () => real.controller.current!.handleLogout())
        await act(async () => real.controller.current!.loadSession())
        await waitFor(() => expect(real.controller.current?.isAuthenticated).toBe(false))
        expect(getComposerDraft(null, model.agent, real.owner)).toBe('')
        if (real.chatId) expect(getComposerDraft(real.chatId, model.agent)).toBe('')
        if (model.sibling)
          expect(getComposerDraft(null, model.sibling.agent, model.sibling.owner)).toBe('')
        model.phase = 'reset'
      },
      toString: () => 'logout',
    }
    const sendAndDelete: Cmd = {
      check: model => model.phase === 'blank',
      async run(model, real) {
        await edit('generated delete input').run(model, real)
        await send('none').run(model, real)
        await remove.run(model, real)
      },
      toString: () => 'send-and-delete',
    }
    const siblingSendAndDelete: Cmd = {
      check: model => model.phase === 'blank' && model.sibling === null,
      async run(model, real) {
        await sibling.run(model, real)
        await sendAndDelete.run(model, real)
      },
      toString: () => 'sibling-send-and-delete',
    }
    const rejectAndDelete: Cmd = {
      check: model => model.phase === 'blank' && model.posts === 0,
      async run(model, real) {
        seen.add('reject-and-delete')
        if (!model.sibling) await sibling.run(model, real)
        await edit('generated rejected send').run(model, real)
        const capturedText = model.text
        const capturedRevision = model.revision
        const agent = model.agent
        const stagedCountBefore = real.clerum.chat.upsertMessages.mock.calls.length
        const create = real.clerum.chat.create.getMockImplementation()
        if (!create) throw new Error('Missing chat create producer')
        real.clerum.chat.create.mockImplementationOnce((...args) =>
          real.scheduler.schedule(create(...args), 'create')
        )
        let rejectPost!: (reason: Error) => void
        const post = new Promise<never>((_resolve, reject) => {
          rejectPost = reject
        })
        real.clerum.rpc.invokeHostMessage.mockImplementationOnce(() => post)
        fireEvent.keyDown(editor(), { key: 'Enter', code: 'Enter' })
        await waitFor(() => expect(real.scheduler.count()).toBeGreaterThan(0))
        await act(async () => real.scheduler.waitOne())
        await settleScheduled(real, () => real.clerum.rpc.invokeHostMessage.mock.calls.length === 1)
        expect(real.controller.current?.agentSending).toBe(true)
        const [target, request] = real.clerum.rpc.invokeHostMessage.mock.calls[0]!
        expect(target).toBe(agent)
        expect(request.content).toBe(capturedText.trim())
        real.chatId = String(request.threadId)
        expect(real.chatId).toBeTruthy()
        model.attempts.push({
          owner: model.logicalOwner,
          agent,
          capturedText,
          capturedRevision,
          normalizedPayload: capturedText.trim(),
          destinationChatId: real.chatId,
          staged: real.clerum.chat.upsertMessages.mock.calls.length > stagedCountBefore,
          postStarted: true,
        })
        const oldSavedEditor = renderHook(() => useComposerDraft(real.chatId, model.agent))
        const staleWriter = oldSavedEditor.result.current[1]
        model.posts = 1
        model.phase = 'saved'
        model.logicalOwner = 'saved-0'
        model.text = ''
        model.revision = ++model.clock
        expect(getComposerDraft(real.chatId, model.agent)).toBe('')
        expect(getComposerDraftRevision(real.chatId, model.agent)).toBe(model.revision)
        void real.scheduler.schedule(Promise.resolve(), 'race-delete')
        void real.scheduler.schedule(Promise.resolve(), 'race-reject')
        await act(async () => real.scheduler.waitOne())
        const first = real.scheduler
          .report()
          .find(
            entry =>
              entry.status === 'resolved' &&
              (entry.label === 'race-delete' || entry.label === 'race-reject')
          )?.label
        if (!first) throw new Error('The deletion/rejection ordering was not scheduled')
        rejectionDeleteOrders.add(first)
        const reject = async () => {
          const error = await ipcHttpError('rpc:invokeHostMessage', 401, 'Unauthorized', {
            error: 'expired',
          })
          await act(async () => rejectPost(error))
          await settleScheduled(real, () => real.controller.current?.agentSending === false)
        }
        try {
          if (first === 'race-delete') {
            await remove.run(model, real)
            await reject()
          } else {
            await reject()
            expect(getComposerDraft(real.chatId, model.agent)).toBe('generated rejected send')
            await remove.run(model, real)
          }
          expect(getComposerDraft(real.chatId, model.agent)).toBe('')
          let lateAccepted = true
          act(() => {
            lateAccepted = staleWriter('late deleted input').accepted
          })
          expect(getComposerDraft(real.chatId, model.agent)).toBe('')
          expect(lateAccepted).toBe(false)
          if (model.sibling)
            expect(getComposerDraft(null, model.sibling.agent, model.sibling.owner)).toBe(
              model.sibling.text
            )
          expect(real.clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(1)
        } finally {
          rejectPost(new Error('fixture cleanup'))
          oldSavedEditor.unmount()
        }
      },
      toString: () => 'reject-and-delete',
    }
    const prepareAndSend = (whileHeld: 'edit' | 'select' | 'saved-edit'): Cmd => ({
      check: model => model.phase === 'blank',
      async run(model, real) {
        await edit('generated held input').run(model, real)
        await send(whileHeld).run(model, real)
      },
      toString: () => `prepare-and-send(${whileHeld})`,
    })
    const command = fc.oneof(
      fc.constantFrom('first', '  exact @mention\nsecond line  ', '').map(edit),
      fc.constantFrom<Agent>('agent-x', 'agent-y').map(select),
      fc.constant(files),
      fc.constant(sibling),
      fc.constant(latest),
      fc.constant(specificOpen),
      fc.constant(specificOpen),
      fc.constant(verifyHost),
      fc.constant(send('none')),
      fc.constant(send('edit')),
      fc.constant(send('select')),
      fc.constant(send('saved-edit')),
      fc.constant(remove),
      fc.constant(sendAndDelete),
      fc.constant(siblingSendAndDelete),
      fc.constant(rejectAndDelete),
      fc.constant(rejectAndDelete),
      fc.constant(prepareAndSend('edit')),
      fc.constant(prepareAndSend('select')),
      fc.constant(prepareAndSend('saved-edit')),
      fc.constant(logout)
    )
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.commands([command], { maxCommands: 8 }),
        async (scheduler, commands) => {
          const { clerum, handle } = installAppControllerClerum({
            agentNames: ['agent-x', 'agent-y'],
          })
          Object.assign(clerum, {
            shortcuts: bridge.shortcuts,
            app: bridge.app,
            gfs: bridge.gfs,
            sandboxUi: bridge.sandboxUi,
          })
          clerum.chat.getIndex.mockImplementation((agent: string) => clerum.readIndex(agent))
          const actual =
            await vi.importActual<typeof import('@hooks/useAppController')>(
              '@hooks/useAppController'
            )
          const controller: Real['controller'] = { current: null }
          vi.mocked(useAppController).mockImplementation(() => {
            controller.current = actual.useAppController()
            composerPanelHarness.controller = controller.current as unknown as Record<
              string,
              unknown
            >
            return controller.current
          })
          const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
          const view = render(
            <QueryClientProvider client={queryClient}>
              <AgentTaskTrackerProvider>
                <App />
              </AgentTaskTrackerProvider>
            </QueryClientProvider>
          )
          try {
            await waitFor(() => expect(controller.current?.initialExperienceLoading).toBe(false))
            await act(async () =>
              controller.current!.handleSelectChatAgent('agent-x', { selectLatest: false })
            )
            const blank = activeWorkspaceTab(controller.current!.getWorkspaceTabs())
            if (!blank?.draftOwnerId) throw new Error('Missing generated blank owner')
            const lastActive = clerum.chat.setLastActive.getMockImplementation()!
            const stage = clerum.chat.upsertMessages.getMockImplementation()!
            const removeChat = clerum.chat.delete.getMockImplementation()!
            const subscribe = clerum.rpc.subscribeHostActivity.getMockImplementation()!
            clerum.chat.setLastActive.mockImplementation((...args) =>
              scheduler.schedule(lastActive(...args), 'last-active')
            )
            clerum.chat.upsertMessages.mockImplementation((...args) =>
              scheduler.schedule(stage(...args), 'message-write')
            )
            clerum.chat.delete.mockImplementation((...args) =>
              scheduler.schedule(removeChat(...args), 'delete')
            )
            clerum.rpc.subscribeHostActivity.mockImplementation((...args) =>
              scheduler.schedule(subscribe(...args), 'activity')
            )
            clerum.rpc.invokeHostMessage.mockImplementation(() =>
              scheduler.schedule(Promise.resolve({ response: 'accepted' }), 'post')
            )
            const model: Model = {
              agent: 'agent-x',
              text: '',
              revision: 0,
              clock: 0,
              logicalOwner: 'blank-0',
              focusedSurface: 'chat',
              phase: 'blank',
              posts: 0,
              hasVerified: false,
              hasOpened: false,
              attempts: [],
              sibling: null,
            }
            const real: Real = {
              controller,
              clerum,
              handle,
              scheduler,
              owner: blank.draftOwnerId,
              tabId: blank.id,
              chatId: null,
            }
            compareBlank(model, real)
            await fc.asyncModelRun(() => ({ model, real }), commands)
            expect(model.attempts).toHaveLength(model.posts)
            if (model.phase === 'blank') compareBlank(model, real)
            expect(scheduler.count()).toBe(0)
            expect(scheduler.report().every(entry => entry.status === 'resolved')).toBe(true)
            for (const entry of scheduler.report()) scheduledKinds.add(entry.label)
          } finally {
            view.unmount()
            queryClient.clear()
            cleanup()
            resetComposerDraftStore()
          }
        }
      ),
      { numRuns: 80, seed: 13304 }
    )
    for (const event of [
      'edit',
      'selection',
      'files',
      'sibling',
      'send-with-sibling',
      'delete-with-sibling',
      'reject-and-delete',
      'latest-with-edit',
      'specific-open',
      'specific-open-host-verification',
      'host-verification',
      'send-unchanged',
      'send-with-edit',
      'send-with-select',
      'send-with-saved-edit',
      'delete',
      'logout',
    ])
      expect(seen.has(event), `generated event ${event}`).toBe(true)
    for (const kind of [
      'create',
      'latest-index',
      'specific-open',
      'host-verification',
      'last-active',
      'message-write',
      'activity',
      'post',
      'delete',
      'race-delete',
      'race-reject',
    ])
      expect(scheduledKinds.has(kind), `scheduled boundary ${kind}`).toBe(true)
    expect(rejectionDeleteOrders).toEqual(new Set(['race-delete', 'race-reject']))
  }, 120_000)

  it('prefills the eligible drawer blank without touching another agent’s occupied blank', async () => {
    composerPanelHarness.useRealComposerPanel = true
    const existingBridge = window.clerum
    const { clerum } = installAppControllerClerum({ agentNames: ['agent-x', 'agent-y'] })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: existingBridge.sandboxUi,
    })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      composerPanelHarness.controller = realController.current as unknown as Record<string, unknown>
      return realController.current
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    const resource = 'gfs://main/0123456789abcdef0123456789abcdef'
    let tabs = createWorkspaceTabsState('blank-x', 'agent-x')
    tabs = openFilesTab(tabs, { id: 'files', path: resource })
    tabs = openChatTab(tabs, { id: 'blank-y', agentRef: 'agent-y', chatId: null })
    tabs = selectWorkspaceTab(tabs, 'files')
    await act(async () => realController.current?.setWorkspaceTabs(tabs))
    const ownerX = tabs.tabs.find(tab => tab.id === 'blank-x')?.draftOwnerId
    const ownerY = tabs.tabs.find(tab => tab.id === 'blank-y')?.draftOwnerId
    if (!ownerX || !ownerY) throw new Error('Missing blank owners')
    expect(setComposerDraft(null, 'private X draft', 'agent-x', ownerX)).toBe(true)
    setComposerAttachmentOwnerOccupied(ownerX, true)
    expect(hasComposerAttachmentOwnerContent(ownerX)).toBe(true)
    await act(async () => {
      realController.current?.handleSelectChatAgent('agent-y', {
        selectLatest: false,
        keepNavItem: true,
        workspaceTabId: 'blank-y',
      })
    })
    const contentPanel = document.querySelector('.content-panel') as HTMLElement | null
    if (!contentPanel) throw new Error('The App content panel is unavailable')
    Object.defineProperty(contentPanel, 'clientWidth', { configurable: true, get: () => 1000 })
    act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
    await waitFor(() => expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true))
    await act(async () => sidebarHarness.props?.onNewChat?.())
    await waitFor(() => expect(getComposerDraft(null, 'agent-y', ownerY)).toBe(resource))
    expect(getComposerDraft(null, 'agent-x', ownerX)).toBe('private X draft')
    expect(hasComposerAttachmentOwnerContent(ownerX)).toBe(true)
    expect(realController.current?.workspaceTabs.activeTabId).toBe('files')
    expect(
      realController.current?.workspaceTabs.tabs.find(tab => tab.id === 'blank-x')
    ).toMatchObject({
      chat: { agentRef: 'agent-x', chatId: null },
    })
    expect(
      (screen.getByRole('textbox', { name: 'Agent message composer' }) as HTMLTextAreaElement).value
    ).toBe(resource)
    queryClient.clear()
  })

  it('does not reuse a blank that only holds an attached file for another agent’s New Chat', async () => {
    composerPanelHarness.useRealComposerPanel = true
    composerPanelHarness.renderSendButton = true
    composerPanelHarness.useActualChatPage = true
    const previousScroll = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    })
    restoreScrollIntoView = () => {
      if (previousScroll) Object.defineProperty(Element.prototype, 'scrollIntoView', previousScroll)
      else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
    }
    const existingBridge = window.clerum
    const { clerum } = installAppControllerClerum({ agentNames: ['agent-x', 'agent-y'] })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: existingBridge.sandboxUi,
    })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      composerPanelHarness.controller = realController.current as unknown as Record<string, unknown>
      return realController.current
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )
    await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    const resource = 'gfs://main/0123456789abcdef0123456789abcdef'
    let tabs = createWorkspaceTabsState('blank-x', 'agent-x')
    tabs = openFilesTab(tabs, { id: 'files', path: resource })
    tabs = openChatTab(tabs, { id: 'blank-y', agentRef: 'agent-y', chatId: null })
    tabs = selectWorkspaceTab(tabs, 'files')
    await act(async () => realController.current?.setWorkspaceTabs(tabs))
    const ownerX = tabs.tabs.find(tab => tab.id === 'blank-x')?.draftOwnerId
    const ownerY = tabs.tabs.find(tab => tab.id === 'blank-y')?.draftOwnerId
    if (!ownerX || !ownerY) throw new Error('Missing blank owners')

    // Make blank-x the drawer's composer, then attach a file through the real input.
    const blankXSelector = document.querySelector<HTMLButtonElement>(
      '[data-workspace-tab-id="blank-x"] .chat-view-tab__select'
    )
    if (!blankXSelector) throw new Error('The blank-x workspace tab selector was not rendered')
    fireEvent.click(blankXSelector)
    await waitFor(() => expect(realController.current?.workspaceTabs.activeTabId).toBe('blank-x'))
    const filesSelector = document.querySelector<HTMLButtonElement>(
      '[data-workspace-tab-id="files"] .chat-view-tab__select'
    )
    if (!filesSelector) throw new Error('The Files workspace tab selector was not rendered')
    fireEvent.click(filesSelector)
    await waitFor(() => expect(realController.current?.workspaceTabs.activeTabId).toBe('files'))
    expect(realController.current?.lastActiveChatTabId).toBe('blank-x')
    const contentPanel = document.querySelector('.content-panel') as HTMLElement | null
    if (!contentPanel) throw new Error('The App content panel is unavailable')
    Object.defineProperty(contentPanel, 'clientWidth', { configurable: true, get: () => 1000 })
    act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
    await waitFor(() => expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true))
    await waitFor(() =>
      expect(document.querySelector('.agent-workspace-greeting-row')).not.toBeNull()
    )
    const drawerPicker = document.querySelector<HTMLInputElement>('.composer-file-input')
    if (!drawerPicker) throw new Error('The drawer ComposerPanel picker is unavailable')
    fireEvent.change(drawerPicker, {
      target: { files: [new File(['only a file'], 'only-a-file.txt', { type: 'text/plain' })] },
    })
    await waitFor(() =>
      expect(realController.current?.composerFileAttachments[0]?.status).toBe('ready')
    )
    // The attachment alone occupies blank-x: it has no text.
    expect(getComposerDraft(null, 'agent-x', ownerX)).toBe('')
    expect(hasComposerAttachmentOwnerContent(ownerX)).toBe(true)

    // An unrelated selection addresses blank-y; New Chat must not take blank-x.
    await act(async () => {
      realController.current?.handleSelectChatAgent('agent-y', {
        selectLatest: false,
        keepNavItem: true,
        workspaceTabId: 'blank-y',
      })
    })
    await act(async () => sidebarHarness.props?.onNewChat?.())
    await waitFor(() => expect(getComposerDraft(null, 'agent-y', ownerY)).toBe(resource))
    expect(
      realController.current?.workspaceTabs.tabs.find(tab => tab.id === 'blank-x')
    ).toMatchObject({ draftOwnerId: ownerX, chat: { agentRef: 'agent-x', chatId: null } })
    expect(getComposerDraft(null, 'agent-x', ownerX)).toBe('')
    expect(hasComposerAttachmentOwnerContent(ownerX)).toBe(true)
    expect(realController.current?.workspaceTabs.activeTabId).toBe('files')
    expect(
      realController.current?.workspaceTabs.tabs.filter(
        tab => tab.kind === 'chat' && tab.chat?.chatId === null
      )
    ).toHaveLength(2)
    queryClient.clear()
  })

  it('binds the drawer composer to the selected same-agent blank birth', async () => {
    composerPanelHarness.useRealComposerPanel = true
    composerPanelHarness.renderSendButton = true
    composerPanelHarness.useActualChatPage = true
    const previousScroll = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    })
    restoreScrollIntoView = () => {
      if (previousScroll) Object.defineProperty(Element.prototype, 'scrollIntoView', previousScroll)
      else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
    }
    const existingBridge = window.clerum
    const { clerum } = installAppControllerClerum({ agentNames: ['agent-x', 'agent-y'] })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: existingBridge.sandboxUi,
    })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      composerPanelHarness.controller = realController.current as unknown as Record<string, unknown>
      return realController.current
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    let tabs = createWorkspaceTabsState('blank-a', 'agent-x')
    tabs = openFilesTab(tabs, { id: 'files', path: null })
    tabs = openChatTab(tabs, { id: 'blank-b', agentRef: 'agent-x', chatId: null })
    tabs = selectWorkspaceTab(tabs, 'files')
    await act(async () => realController.current?.setWorkspaceTabs(tabs))
    const blankA = tabs.tabs.find(tab => tab.id === 'blank-a')
    const blankB = tabs.tabs.find(tab => tab.id === 'blank-b')
    if (!blankA || !blankB) {
      throw new Error('The fixture did not create two blank-chat births')
    }
    const blankAOwnerId = blankA.draftOwnerId ?? blankA.id
    const blankBOwnerId = blankB.draftOwnerId ?? blankB.id
    const drawerDraft = '  text for blank B\nwith an @mention  '
    act(() => {
      expect(setComposerDraft(null, 'text for blank A', 'agent-x', blankAOwnerId)).toBe(true)
      expect(setComposerDraft(null, drawerDraft, 'agent-x', blankBOwnerId)).toBe(true)
    })
    const drawerRevision = getComposerDraftRevision(null, 'agent-x', blankBOwnerId)
    const blankBSelector = document.querySelector<HTMLButtonElement>(
      `[data-workspace-tab-id="${blankB.id}"] .chat-view-tab__select`
    )
    if (!blankBSelector) throw new Error('The blank B workspace tab selector was not rendered')
    fireEvent.click(blankBSelector)
    await waitFor(() => expect(realController.current?.workspaceTabs.activeTabId).toBe(blankB.id))
    const filesSelector = document.querySelector<HTMLButtonElement>(
      '[data-workspace-tab-id="files"] .chat-view-tab__select'
    )
    if (!filesSelector) throw new Error('The Files workspace tab selector was not rendered')
    fireEvent.click(filesSelector)
    await waitFor(() => expect(realController.current?.workspaceTabs.activeTabId).toBe('files'))
    expect(realController.current?.lastActiveChatTabId).toBe(blankB.id)
    await waitFor(() => expect(realController.current?.activeChatId).toBeNull())
    const contentPanel = document.querySelector('.content-panel') as HTMLElement | null
    if (!contentPanel) throw new Error('The App content panel is unavailable')
    Object.defineProperty(contentPanel, 'clientWidth', { configurable: true, get: () => 1000 })
    act(() => appHeaderHarness.props?.onToggleChatDrawer?.())

    expect(realController.current?.workspaceTabs.activeTabId).toBe('files')
    await waitFor(() => expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true))
    await waitFor(() =>
      expect(document.querySelector('.agent-workspace-greeting-row')).not.toBeNull()
    )
    expect(realController.current?.workspaceTabs.activeTabId).toBe('files')
    const drawerPicker = document.querySelector<HTMLInputElement>('.composer-file-input')
    if (!drawerPicker) throw new Error('The drawer ComposerPanel picker is unavailable')
    const drawerImageBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])
    fireEvent.change(drawerPicker, {
      target: {
        files: [
          new File(['drawer attachment'], 'drawer-note.txt', { type: 'text/plain' }),
          new File([drawerImageBytes], 'drawer-image.png', { type: 'image/png' }),
        ],
      },
    })
    await waitFor(() =>
      expect(realController.current?.composerFileAttachments[0]?.status).toBe('ready')
    )
    await waitFor(() => expect(realController.current?.composerImageAttachments).toHaveLength(1))
    const drawerFile = realController.current!.composerFileAttachments[0]
    const drawerImage = realController.current!.composerImageAttachments[0]
    const blankCount = realController.current!.workspaceTabs.tabs.filter(
      tab => tab.kind === 'chat' && tab.chat?.chatId === null
    ).length
    expect(
      (screen.getByRole('textbox', { name: 'Agent message composer' }) as HTMLTextAreaElement).value
    ).toBe(drawerDraft)
    expect(realController.current?.workspaceTabs.activeTabId).toBe('files')
    for (const agent of ['agent-y', 'agent-x']) {
      fireEvent.click(screen.getByRole('button', { name: 'Switch chat agent' }))
      const agentOption = Array.from(
        document.querySelectorAll<HTMLButtonElement>('.agent-title-selector-row-name')
      ).find(option => option.textContent?.trim() === agent)
      if (!agentOption) throw new Error(`The drawer agent selector did not offer ${agent}`)
      fireEvent.click(agentOption)
      await waitFor(() => expect(realController.current?.selectedAgent).toBe(agent))
      expect(realController.current?.workspaceTabs.activeTabId).toBe('files')
      expect(realController.current?.lastActiveChatTabId).toBe(blankB.id)
      expect(
        realController.current?.workspaceTabs.tabs.filter(
          tab => tab.kind === 'chat' && tab.chat?.chatId === null
        )
      ).toHaveLength(blankCount)
      expect(
        realController.current?.workspaceTabs.tabs.find(tab => tab.id === blankB.id)
      ).toMatchObject({
        draftOwnerId: blankBOwnerId,
        chat: { agentRef: agent, chatId: null },
      })
      expect(
        (screen.getByRole('textbox', { name: 'Agent message composer' }) as HTMLTextAreaElement)
          .value
      ).toBe(drawerDraft)
      expect(getComposerDraftRevision(null, agent, blankBOwnerId)).toBe(drawerRevision)
      expect(realController.current?.composerFileAttachments[0]).toEqual(drawerFile)
      expect(realController.current?.composerImageAttachments[0]).toEqual(drawerImage)
      expect(
        realController.current?.workspaceTabs.tabs.find(tab => tab.id === blankA.id)
      ).toMatchObject({
        draftOwnerId: blankAOwnerId,
        chat: { agentRef: 'agent-x', chatId: null },
      })
      expect(getComposerDraft(null, 'agent-x', blankAOwnerId)).toBe('text for blank A')
    }
    expect(setComposerDraft(null, 'late A edit', 'agent-x', blankAOwnerId)).toBe(true)
    expect(setComposerDraft(null, drawerDraft, 'agent-x', blankBOwnerId)).toBe(true)
    expect(
      (screen.getByRole('textbox', { name: 'Agent message composer' }) as HTMLTextAreaElement).value
    ).toBe(drawerDraft)
    const acceptedText = 'text for blank B\nwith an @mention'
    act(() => realController.current?.handleRemoveComposerImageAttachment(drawerImage?.id ?? ''))
    await waitFor(() => expect(realController.current?.composerImageAttachments).toEqual([]))
    clerum.rpc.invokeHostMessage.mockResolvedValue({ response: 'sent reply' })
    const composer = screen.getByRole('textbox', { name: 'Agent message composer' })
    fireEvent.change(composer, { target: { value: acceptedText } })
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledOnce())
    const createdChatId = String(clerum.rpc.invokeHostMessage.mock.calls[0]?.[1]?.threadId ?? '')
    expect(createdChatId).not.toBe('')
    expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[1]).toMatchObject({
      threadId: createdChatId,
      content: acceptedText,
      attachments: [expect.objectContaining({ filename: 'drawer-note.txt' })],
    })
    expect(getComposerDraft(null, 'agent-x', blankAOwnerId)).toBe('late A edit')
    await waitFor(() => expect(realController.current?.agentSending).toBe(false))

    await act(async () => {
      realController.current?.handleSelectChatAgent('agent-x', {
        selectLatest: false,
        keepNavItem: true,
        workspaceTabId: blankA.id,
      })
    })
    const blankAComposer = screen.getByRole('textbox', { name: 'Agent message composer' })
    expect((blankAComposer as HTMLTextAreaElement).value).toBe('late A edit')
    fireEvent.keyDown(blankAComposer, { key: 'Enter', code: 'Enter' })
    await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(2))
    const blankAChatId = String(clerum.rpc.invokeHostMessage.mock.calls[1]?.[1]?.threadId ?? '')
    expect(blankAChatId).not.toBe('')
    expect(blankAChatId).not.toBe(createdChatId)
    expect(clerum.rpc.invokeHostMessage.mock.calls[1]?.[1]).toMatchObject({
      threadId: blankAChatId,
      content: 'late A edit',
    })
    queryClient.clear()
  })

  it('retargets only the drawer-addressed blank when an unrelated empty blank precedes it', async () => {
    composerPanelHarness.useRealComposerPanel = true
    composerPanelHarness.renderSendButton = true
    composerPanelHarness.useActualChatPage = true
    const previousScroll = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    })
    restoreScrollIntoView = () => {
      if (previousScroll) Object.defineProperty(Element.prototype, 'scrollIntoView', previousScroll)
      else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
    }
    const existingBridge = window.clerum
    const { clerum } = installAppControllerClerum({ agentNames: ['agent-x', 'agent-y'] })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: existingBridge.sandboxUi,
    })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      composerPanelHarness.controller = realController.current as unknown as Record<string, unknown>
      return realController.current
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    // Tab order puts the EMPTY blank first; the drawer addresses the later blank.
    let tabs = createWorkspaceTabsState('blank-a', 'agent-x')
    tabs = openFilesTab(tabs, { id: 'files', path: null })
    tabs = openChatTab(tabs, { id: 'blank-b', agentRef: 'agent-x', chatId: null })
    tabs = selectWorkspaceTab(tabs, 'files')
    await act(async () => realController.current?.setWorkspaceTabs(tabs))
    const blankA = tabs.tabs.find(tab => tab.id === 'blank-a')
    const blankB = tabs.tabs.find(tab => tab.id === 'blank-b')
    if (!blankA?.draftOwnerId || !blankB?.draftOwnerId) {
      throw new Error('The fixture did not create two blank-chat births')
    }
    const blankAOwnerId = blankA.draftOwnerId
    const blankBOwnerId = blankB.draftOwnerId
    const drawerDraft = 'text for blank B'
    act(() => {
      expect(setComposerDraft(null, drawerDraft, 'agent-x', blankBOwnerId)).toBe(true)
    })
    const drawerRevision = getComposerDraftRevision(null, 'agent-x', blankBOwnerId)
    const blankBSelector = document.querySelector<HTMLButtonElement>(
      `[data-workspace-tab-id="${blankB.id}"] .chat-view-tab__select`
    )
    if (!blankBSelector) throw new Error('The blank B workspace tab selector was not rendered')
    fireEvent.click(blankBSelector)
    await waitFor(() => expect(realController.current?.workspaceTabs.activeTabId).toBe(blankB.id))
    const filesSelector = document.querySelector<HTMLButtonElement>(
      '[data-workspace-tab-id="files"] .chat-view-tab__select'
    )
    if (!filesSelector) throw new Error('The Files workspace tab selector was not rendered')
    fireEvent.click(filesSelector)
    await waitFor(() => expect(realController.current?.workspaceTabs.activeTabId).toBe('files'))
    expect(realController.current?.lastActiveChatTabId).toBe(blankB.id)
    await waitFor(() => expect(realController.current?.activeChatId).toBeNull())
    const contentPanel = document.querySelector('.content-panel') as HTMLElement | null
    if (!contentPanel) throw new Error('The App content panel is unavailable')
    Object.defineProperty(contentPanel, 'clientWidth', { configurable: true, get: () => 1000 })
    act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
    await waitFor(() => expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true))
    await waitFor(() =>
      expect(document.querySelector('.agent-workspace-greeting-row')).not.toBeNull()
    )
    const drawerPicker = document.querySelector<HTMLInputElement>('.composer-file-input')
    if (!drawerPicker) throw new Error('The drawer ComposerPanel picker is unavailable')
    fireEvent.change(drawerPicker, {
      target: {
        files: [new File(['drawer attachment'], 'drawer-note.txt', { type: 'text/plain' })],
      },
    })
    await waitFor(() =>
      expect(realController.current?.composerFileAttachments[0]?.status).toBe('ready')
    )
    const drawerFile = realController.current!.composerFileAttachments[0]
    const blankCount = realController.current!.workspaceTabs.tabs.filter(
      tab => tab.kind === 'chat' && tab.chat?.chatId === null
    ).length
    expect(blankCount).toBe(2)
    expect(hasComposerAttachmentOwnerContent(blankAOwnerId)).toBe(false)

    for (const agent of ['agent-y', 'agent-x']) {
      fireEvent.click(screen.getByRole('button', { name: 'Switch chat agent' }))
      const agentOption = Array.from(
        document.querySelectorAll<HTMLButtonElement>('.agent-title-selector-row-name')
      ).find(option => option.textContent?.trim() === agent)
      if (!agentOption) throw new Error(`The drawer agent selector did not offer ${agent}`)
      fireEvent.click(agentOption)
      await waitFor(() => expect(realController.current?.selectedAgent).toBe(agent))
      await waitFor(() =>
        expect(
          realController.current?.workspaceTabs.tabs.find(tab => tab.id === blankB.id)
        ).toMatchObject({ draftOwnerId: blankBOwnerId, chat: { agentRef: agent, chatId: null } })
      )
      // The unrelated empty blank keeps its agent, owner and position.
      expect(
        realController.current?.workspaceTabs.tabs.find(tab => tab.id === blankA.id)
      ).toMatchObject({ draftOwnerId: blankAOwnerId, chat: { agentRef: 'agent-x', chatId: null } })
      expect(realController.current?.workspaceTabs.tabs.map(tab => tab.id)).toEqual([
        'blank-a',
        'files',
        'blank-b',
      ])
      expect(realController.current?.workspaceTabs.activeTabId).toBe('files')
      expect(realController.current?.lastActiveChatTabId).toBe(blankB.id)
      expect(
        realController.current?.workspaceTabs.tabs.filter(
          tab => tab.kind === 'chat' && tab.chat?.chatId === null
        )
      ).toHaveLength(blankCount)
      expect(
        (screen.getByRole('textbox', { name: 'Agent message composer' }) as HTMLTextAreaElement)
          .value
      ).toBe(drawerDraft)
      expect(getComposerDraftRevision(null, agent, blankBOwnerId)).toBe(drawerRevision)
      expect(realController.current?.composerFileAttachments[0]).toEqual(drawerFile)
      expect(getComposerDraft(null, 'agent-x', blankAOwnerId)).toBe('')
    }
    queryClient.clear()
  })

  it('keeps the accepted draft recoverable when App message staging fails', async () => {
    composerPanelHarness.useRealComposerPanel = true
    composerPanelHarness.renderSendButton = true
    const existingBridge = window.clerum
    const { clerum } = installAppControllerClerum({ agentNames: ['agent-x'] })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: existingBridge.sandboxUi,
    })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      composerPanelHarness.controller = realController.current as unknown as Record<string, unknown>
      return realController.current
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    await act(async () => {
      realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
    })
    const owner = activeWorkspaceTab(realController.current!.workspaceTabs)
    if (owner?.kind !== 'chat' || owner.chat?.chatId !== null || !owner.draftOwnerId) {
      throw new Error('The App did not create an owned blank chat')
    }
    const acceptedText = 'retain this text when staging is unavailable'
    fireEvent.change(screen.getByRole('textbox', { name: 'Agent message composer' }), {
      target: { value: acceptedText },
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    clerum.chat.upsertMessages.mockRejectedValueOnce(new Error('message staging unavailable'))

    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))

    await waitFor(() => expect(warn).toHaveBeenCalledOnce())
    expect(clerum.chat.upsertMessages).toHaveBeenCalledOnce()
    expect(clerum.chat.upsertMessages.mock.calls[0]?.[2]).toEqual(
      expect.arrayContaining([expect.objectContaining({ role: 'user', content: acceptedText })])
    )
    expect(clerum.rpc.invokeHostMessage).not.toHaveBeenCalled()
    expect(
      (screen.getByRole('textbox', { name: 'Agent message composer' }) as HTMLTextAreaElement).value
    ).toBe(acceptedText)
    expect(getComposerDraft(null, 'agent-x', owner.draftOwnerId)).toBe(acceptedText)
    expect(clerum.chat.create).toHaveBeenCalledOnce()
    const createdChatId = clerum.chat.create.mock.calls[0]?.[1]
    expect(createdChatId).toBeTruthy()
    expect(getComposerDraft(createdChatId!, 'agent-x')).toBe(acceptedText)
    warn.mockRestore()
    queryClient.clear()
  })

  it('sends subsequent messages through the ordinary lane after a blank is promoted', async () => {
    composerPanelHarness.useRealComposerPanel = true
    composerPanelHarness.renderSendButton = true
    const existingBridge = window.clerum
    const { clerum } = installAppControllerClerum({ agentNames: ['agent-x', 'agent-y'] })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: existingBridge.sandboxUi,
    })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      composerPanelHarness.controller = realController.current as unknown as Record<string, unknown>
      return realController.current
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    await act(async () => {
      realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
    })
    const blank = activeWorkspaceTab(realController.current!.workspaceTabs)
    if (blank?.kind !== 'chat' || blank.chat?.chatId !== null || !blank.draftOwnerId) {
      throw new Error('The App did not create an owned blank chat')
    }
    clerum.rpc.invokeHostMessage
      .mockResolvedValueOnce({ taskId: 'promoted-first-task' })
      .mockResolvedValueOnce({ taskId: 'promoted-second-task' })
      .mockResolvedValueOnce({ taskId: 'promoted-third-task' })
    clerum.rpc.getTaskResult.mockResolvedValue({ status: 'completed', response: 'ok' })

    const composer = screen.getByRole('textbox', { name: 'Agent message composer' })
    fireEvent.change(composer, { target: { value: 'first message' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(1))
    const chatId = clerum.chat.create.mock.calls[0]?.[1]
    expect(chatId).toBeTruthy()
    await waitFor(() => expect(realController.current?.activeChatId).toBe(chatId))
    await waitFor(() => expect(clerum.hasProgressHandler('promoted-first-task')).toBe(true))
    await act(async () => {
      clerum.emitTaskProgress('promoted-first-task', {
        type: 'terminal',
        data: { taskId: 'promoted-first-task', status: 'completed' },
      })
    })
    await waitFor(() => expect(clerum.rpc.getTaskResult).toHaveBeenCalled())
    await waitFor(() =>
      expect(realController.current?.chatMessages.some(message => message.content === 'ok')).toBe(
        true
      )
    )
    await waitFor(() => expect(clerum.hasProgressHandler('promoted-first-task')).toBe(false))
    await waitFor(() => expect(realController.current?.agentSending).toBe(false))
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0))
    })

    expect(realController.current?.composerAttachmentOwnerKey).toBe(
      JSON.stringify(['ordinary-saved-composer'])
    )
    expect(composerPanelHarness.composerDraftOwnerId).toBeNull()

    const secondComposer = screen.getByRole('textbox', { name: 'Agent message composer' })
    fireEvent.change(secondComposer, { target: { value: 'second message' } })
    expect((secondComposer as HTMLTextAreaElement).value).toBe('second message')
    expect(getComposerDraft(chatId, 'agent-x')).toBe('second message')
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    expect(realController.current?.agentError).toBeNull()
    await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(2))
    expect(clerum.rpc.invokeHostMessage.mock.calls[1]?.[1]).toMatchObject({
      threadId: chatId,
      content: 'second message',
    })
    await waitFor(() => expect(clerum.hasProgressHandler('promoted-second-task')).toBe(true))
    await act(async () => {
      clerum.emitTaskProgress('promoted-second-task', {
        type: 'terminal',
        data: { taskId: 'promoted-second-task', status: 'completed' },
      })
    })
    await waitFor(() => expect(clerum.hasProgressHandler('promoted-second-task')).toBe(false))
    await waitFor(() => expect(realController.current?.agentSending).toBe(false))

    const savedChatPicker = document.querySelector<HTMLInputElement>('.composer-file-input')
    if (!savedChatPicker) throw new Error('The saved-chat composer file picker is unavailable')
    fireEvent.change(savedChatPicker, {
      target: {
        files: [new File(['kept across blank'], 'saved-before-blank.txt', { type: 'text/plain' })],
      },
    })
    await waitFor(() =>
      expect(realController.current?.composerFileAttachments).toContainEqual(
        expect.objectContaining({ filename: 'saved-before-blank.txt', status: 'ready' })
      )
    )

    await act(async () => {
      realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
    })
    await waitFor(() => expect(realController.current?.selectedAgent).toBe('agent-x'))
    await waitFor(() => expect(realController.current?.activeChatId).toBeNull())
    expect(realController.current?.composerFileAttachments).toEqual([])
    const sameAgentBlank = activeWorkspaceTab(realController.current!.workspaceTabs)
    if (sameAgentBlank?.kind !== 'chat' || sameAgentBlank.chat?.chatId !== null) {
      throw new Error('The same-agent blank was not activated')
    }
    await act(async () => {
      realController.current?.handleSelectChatAgent('agent-x', {
        chatId,
        selectLatest: false,
      })
    })
    await waitFor(() => expect(realController.current?.activeChatId).toBe(chatId))
    await waitFor(() => expect(realController.current?.chatMessagesLoading).toBe(false))
    await waitFor(() => expect(realController.current?.agentSending).toBe(false))
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    expect(realController.current?.selectedAgent).toBe('agent-x')
    expect(realController.current?.composerAttachmentOwnerKey).toBe(
      JSON.stringify(['ordinary-saved-composer'])
    )
    expect(composerPanelHarness.composerDraftOwnerId).toBeNull()
    expect(realController.current?.composerFileAttachments).toContainEqual(
      expect.objectContaining({ filename: 'saved-before-blank.txt', status: 'ready' })
    )
    expect(realController.current?.composerAttachmentOwnerKey).toBe(
      JSON.stringify(['ordinary-saved-composer'])
    )
    expect(composerPanelHarness.composerDraftOwnerId).toBeNull()
    const thirdComposer = screen.getByRole('textbox', { name: 'Agent message composer' })
    expect((thirdComposer as HTMLTextAreaElement).disabled).toBe(false)
    const savedChatFilePicker = document.querySelector<HTMLInputElement>('.composer-file-input')
    if (!savedChatFilePicker) throw new Error('The saved-chat composer file picker is unavailable')
    fireEvent.change(savedChatFilePicker, {
      target: {
        files: [new File(['ordinary saved chat file'], 'saved-note.txt', { type: 'text/plain' })],
      },
    })
    await waitFor(() =>
      expect(realController.current?.composerFileAttachments).toContainEqual(
        expect.objectContaining({ filename: 'saved-note.txt', status: 'ready' })
      )
    )
    fireEvent.change(thirdComposer, { target: { value: 'third message after returning' } })
    expect(getComposerDraft(chatId, 'agent-x')).toBe('third message after returning')
    const thirdSend = screen.getByRole('button', { name: 'Send message' })
    expect(realController.current?.agentSending).toBe(false)
    expect((thirdSend as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(thirdSend)
    await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(3))
    expect(clerum.rpc.invokeHostMessage.mock.calls[2]?.[1]).toMatchObject({
      threadId: chatId,
      content: 'third message after returning',
      attachments: [
        expect.objectContaining({ filename: 'saved-before-blank.txt' }),
        expect.objectContaining({ filename: 'saved-note.txt' }),
      ],
    })
    queryClient.clear()
  })

  it.each(['create', 'last-active'] as const)(
    'keeps the accepted draft recoverable when App %s setup fails',
    async failurePoint => {
      composerPanelHarness.useRealComposerPanel = true
      composerPanelHarness.renderSendButton = true
      const existingBridge = window.clerum
      const { clerum } = installAppControllerClerum({ agentNames: ['agent-x'] })
      Object.assign(clerum, {
        shortcuts: existingBridge.shortcuts,
        app: existingBridge.app,
        gfs: existingBridge.gfs,
        sandboxUi: existingBridge.sandboxUi,
      })
      const actual =
        await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
      const realController: { current: AppController | null } = { current: null }
      vi.mocked(useAppController).mockImplementation(() => {
        realController.current = actual.useAppController()
        composerPanelHarness.controller = realController.current as unknown as Record<
          string,
          unknown
        >
        return realController.current
      })
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      render(
        <QueryClientProvider client={queryClient}>
          <AgentTaskTrackerProvider>
            <App />
          </AgentTaskTrackerProvider>
        </QueryClientProvider>
      )

      await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
      await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
      await act(async () => {
        realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
      })
      const owner = activeWorkspaceTab(realController.current!.workspaceTabs)
      if (owner?.kind !== 'chat' || owner.chat?.chatId !== null || !owner.draftOwnerId) {
        throw new Error('The App did not create an owned blank chat')
      }
      const acceptedText = `retain after ${failurePoint} failure`
      fireEvent.change(screen.getByRole('textbox', { name: 'Agent message composer' }), {
        target: { value: acceptedText },
      })
      if (failurePoint === 'create') {
        clerum.chat.create.mockRejectedValueOnce(new Error('create unavailable'))
      } else {
        clerum.chat.setLastActive.mockRejectedValueOnce(new Error('last-active unavailable'))
      }

      fireEvent.click(screen.getByRole('button', { name: 'Send message' }))

      if (failurePoint === 'create') {
        await waitFor(() => expect(clerum.chat.create).toHaveBeenCalledOnce())
      } else {
        await waitFor(() => expect(clerum.chat.setLastActive).toHaveBeenCalledOnce())
      }
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      expect(clerum.chat.upsertMessages).not.toHaveBeenCalled()
      expect(clerum.rpc.invokeHostMessage).not.toHaveBeenCalled()
      expect(
        (screen.getByRole('textbox', { name: 'Agent message composer' }) as HTMLTextAreaElement)
          .value
      ).toBe(acceptedText)
      expect(getComposerDraft(null, 'agent-x', owner.draftOwnerId)).toBe(acceptedText)
      if (failurePoint === 'last-active') {
        const createdChatId = clerum.chat.create.mock.calls.at(-1)?.[1]
        expect(createdChatId).toBeTruthy()
        expect(realController.current?.activeChatId).toBe(createdChatId)
        expect(getComposerDraft(createdChatId!, 'agent-x')).toBe(acceptedText)
      } else {
        expect(realController.current?.activeChatId).toBeNull()
      }
      queryClient.clear()
    }
  )

  it('retains the originating draft when create fails after the destination changes', async () => {
    composerPanelHarness.useRealComposerPanel = true
    composerPanelHarness.renderSendButton = true
    const existingBridge = window.clerum
    const { clerum } = installAppControllerClerum({ agentNames: ['agent-x', 'agent-y'] })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: existingBridge.sandboxUi,
    })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      composerPanelHarness.controller = realController.current as unknown as Record<string, unknown>
      return realController.current
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    await act(async () => {
      realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
    })
    const origin = activeWorkspaceTab(realController.current!.workspaceTabs)
    if (origin?.kind !== 'chat' || origin.chat?.chatId !== null || !origin.draftOwnerId) {
      throw new Error('The App did not create an owned blank chat')
    }
    let releaseCreate!: () => void
    const heldCreate = new Promise<void>(resolve => {
      releaseCreate = resolve
    })
    let signalCreate!: () => void
    const createStarted = new Promise<void>(resolve => {
      signalCreate = resolve
    })
    clerum.chat.create.mockImplementationOnce(async () => {
      signalCreate()
      await heldCreate
      throw new Error('create unavailable after destination change')
    })
    const acceptedText = 'keep this with agent x after create fails'
    fireEvent.change(screen.getByRole('textbox', { name: 'Agent message composer' }), {
      target: { value: acceptedText },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    await createStarted

    try {
      await act(async () => {
        realController.current?.handleSelectChatAgent('agent-y', { selectLatest: false })
      })
      await waitFor(() => expect(realController.current?.selectedAgent).toBe('agent-y'))
      await act(async () => releaseCreate())
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0))
      })
      await act(async () => {
        realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
      })
      await waitFor(() => expect(realController.current?.selectedAgent).toBe('agent-x'))

      expect(clerum.rpc.invokeHostMessage).not.toHaveBeenCalled()
      expect(clerum.chat.upsertMessages).not.toHaveBeenCalled()
      expect(realController.current?.activeChatId).toBeNull()
      expect(
        (screen.getByRole('textbox', { name: 'Agent message composer' }) as HTMLTextAreaElement)
          .value
      ).toBe(acceptedText)
      expect(getComposerDraft(null, 'agent-x', origin.draftOwnerId)).toBe(acceptedText)
      expect(getComposerDraft(null, 'agent-y')).toBe('')
    } finally {
      await act(async () => releaseCreate())
      queryClient.clear()
    }
  })

  it.each(['last-active', 'message staging'] as const)(
    'retains the moved draft when %s fails after the destination changes',
    async failurePoint => {
      composerPanelHarness.useRealComposerPanel = true
      composerPanelHarness.renderSendButton = true
      const existingBridge = window.clerum
      const { clerum } = installAppControllerClerum({ agentNames: ['agent-x', 'agent-y'] })
      Object.assign(clerum, {
        shortcuts: existingBridge.shortcuts,
        app: existingBridge.app,
        gfs: existingBridge.gfs,
        sandboxUi: existingBridge.sandboxUi,
      })
      const actual =
        await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
      const realController: { current: AppController | null } = { current: null }
      vi.mocked(useAppController).mockImplementation(() => {
        realController.current = actual.useAppController()
        composerPanelHarness.controller = realController.current as unknown as Record<
          string,
          unknown
        >
        return realController.current
      })
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      render(
        <QueryClientProvider client={queryClient}>
          <AgentTaskTrackerProvider>
            <App />
          </AgentTaskTrackerProvider>
        </QueryClientProvider>
      )
      await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
      await act(async () => {
        realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
      })
      const origin = activeWorkspaceTab(realController.current!.workspaceTabs)
      if (origin?.kind !== 'chat' || origin.chat?.chatId !== null || !origin.draftOwnerId) {
        throw new Error('The App did not create an owned blank chat')
      }
      let releaseFailure!: () => void
      const heldFailure = new Promise<void>(resolve => {
        releaseFailure = resolve
      })
      let signalFailure!: () => void
      const failureStarted = new Promise<void>(resolve => {
        signalFailure = resolve
      })
      const rejectHeld = async () => {
        signalFailure()
        await heldFailure
        throw new Error(`${failurePoint} unavailable after destination change`)
      }
      if (failurePoint === 'last-active') {
        clerum.chat.setLastActive.mockImplementationOnce(rejectHeld)
      } else {
        clerum.chat.upsertMessages.mockImplementationOnce(rejectHeld)
      }
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const acceptedText = `  preserve after ${failurePoint}  `
      fireEvent.change(screen.getByRole('textbox', { name: 'Agent message composer' }), {
        target: { value: acceptedText },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
      await failureStarted
      const createdChatId = clerum.chat.create.mock.calls[0]?.[1]
      if (!createdChatId) throw new Error('The first send did not create a saved chat')
      try {
        await act(async () => {
          realController.current?.handleSelectChatAgent('agent-y', { selectLatest: false })
        })
        await waitFor(() => expect(realController.current?.selectedAgent).toBe('agent-y'))
        await act(async () => releaseFailure())
        if (failurePoint === 'message staging') await waitFor(() => expect(warn).toHaveBeenCalled())
        else await waitFor(() => expect(realController.current?.toasts.length).toBeGreaterThan(0))
        await act(async () => {
          await new Promise(resolve => setTimeout(resolve, 0))
        })
        expect(clerum.chat.create).toHaveBeenCalledOnce()
        expect(clerum.chat.upsertMessages).toHaveBeenCalledTimes(
          failurePoint === 'message staging' ? 1 : 0
        )
        expect(clerum.rpc.invokeHostMessage).not.toHaveBeenCalled()
        expect(getComposerDraft(createdChatId, 'agent-x')).toBe(acceptedText)
        expect(realController.current?.selectedAgent).toBe('agent-y')
        expect(realController.current?.activeChatId).toBeNull()
        await act(async () => {
          realController.current?.handleSelectChatAgent('agent-x', {
            chatId: createdChatId,
            selectLatest: false,
          })
        })
        await waitFor(() => expect(realController.current?.activeChatId).toBe(createdChatId))
        await waitFor(() =>
          expect(
            (screen.getByRole('textbox', { name: 'Agent message composer' }) as HTMLTextAreaElement)
              .value
          ).toBe(acceptedText)
        )
      } finally {
        await act(async () => releaseFailure())
        warn.mockRestore()
        queryClient.clear()
      }
    }
  )

  it('finishes the captured Send without promoting a removed blank owner', async () => {
    composerPanelHarness.useRealComposerPanel = true
    composerPanelHarness.renderSendButton = true
    const existingBridge = window.clerum
    const { clerum } = installAppControllerClerum({ agentNames: ['agent-x'] })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: existingBridge.sandboxUi,
    })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      composerPanelHarness.controller = realController.current as unknown as Record<string, unknown>
      return realController.current
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    await act(async () => {
      realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
    })
    const origin = activeWorkspaceTab(realController.current!.workspaceTabs)
    if (origin?.kind !== 'chat' || origin.chat?.chatId !== null || !origin.draftOwnerId) {
      throw new Error('The App did not create an owned blank chat')
    }
    const createChat = clerum.chat.create.getMockImplementation()
    if (!createChat) throw new Error('Expected the App ChatStore create producer')
    let releaseCreate!: () => void
    const heldCreate = new Promise<void>(resolve => {
      releaseCreate = resolve
    })
    let releaseRpc!: () => void
    const heldRpc = new Promise<void>(resolve => {
      releaseRpc = resolve
    })
    let signalCreated!: () => void
    const createCompleted = new Promise<void>(resolve => {
      signalCreated = resolve
    })
    let signalRpc!: () => void
    const rpcStarted = new Promise<void>(resolve => {
      signalRpc = resolve
    })
    let createdChat!: Awaited<ReturnType<typeof clerum.chat.create>>
    clerum.chat.create.mockImplementation(async (agentRef, chatId) => {
      const meta = await createChat(agentRef, chatId)
      createdChat = meta
      signalCreated()
      await heldCreate
      return meta
    })
    clerum.rpc.invokeHostMessage.mockImplementationOnce(async () => {
      signalRpc()
      await heldRpc
      return { response: 'sent reply' }
    })
    const acceptedText = 'accepted before its blank owner closes'
    fireEvent.change(screen.getByRole('textbox', { name: 'Agent message composer' }), {
      target: { value: acceptedText },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    await createCompleted

    try {
      fireEvent.click(screen.getByRole('button', { name: 'Close New chat' }))
      await waitFor(() =>
        expect(realController.current?.workspaceTabs.tabs.some(tab => tab.id === origin.id)).toBe(
          false
        )
      )
      const replacement = activeWorkspaceTab(realController.current!.workspaceTabs)
      expect(replacement?.kind).toBe('chat')
      expect(replacement?.id).not.toBe(origin.id)
      expect(
        setComposerDraft(null, 'late write to the removed owner', 'agent-x', origin.draftOwnerId)
      ).toBe(false)

      await act(async () => releaseCreate())
      await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledOnce())
      await rpcStarted
      await waitFor(() => expect(realController.current?.agentSending).toBe(true))
      expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[0]).toBe('agent-x')
      expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[1]).toMatchObject({
        threadId: createdChat.id,
        content: acceptedText,
      })
      expect(realController.current?.activeChatId).toBeNull()
      expect(getComposerDraft(null, 'agent-x', origin.draftOwnerId)).toBe('')
      expect(
        (screen.getByRole('textbox', { name: 'Agent message composer' }) as HTMLTextAreaElement)
          .value
      ).toBe('')
      await act(async () => releaseRpc())
      await waitFor(() => expect(realController.current?.agentSending).toBe(false))
    } finally {
      await act(async () => {
        releaseCreate()
        releaseRpc()
        await Promise.resolve()
      })
      queryClient.clear()
    }
  })

  it('rejects late input and both submissions from a retired mounted blank', async () => {
    composerPanelHarness.useRealComposerPanel = true
    composerPanelHarness.renderSendButton = true
    const existingBridge = window.clerum
    const { clerum } = installAppControllerClerum({ agentNames: ['agent-x'] })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: existingBridge.sandboxUi,
    })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      composerPanelHarness.controller = realController.current as unknown as Record<string, unknown>
      return realController.current
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    await act(async () => {
      realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
    })
    const original = activeWorkspaceTab(realController.current!.workspaceTabs)
    if (original?.kind !== 'chat' || !original.draftOwnerId) throw new Error('Missing blank owner')
    const composer = screen.getByRole('textbox', { name: 'Agent message composer' })
    fireEvent.change(composer, { target: { value: 'original input' } })
    expect(getComposerDraft(null, 'agent-x', original.draftOwnerId)).toBe('original input')
    const successor = createWorkspaceTabsState(original.id, 'agent-x')
    const successorOwner = successor.tabs[0]?.draftOwnerId
    if (!successorOwner || successorOwner === original.draftOwnerId)
      throw new Error('Missing fresh successor birth')
    clerum.rpc.invokeHostMessage.mockResolvedValue({ response: 'accepted' })
    act(() => {
      realController.current!.setWorkspaceTabs(successor)
      fireEvent.change(composer, { target: { value: 'late obsolete input' } })
      fireEvent.keyDown(composer, { key: 'Enter', code: 'Enter' })
      fireEvent.click(screen.getByTestId('send-button'))
    })
    expect(clerum.chat.create).not.toHaveBeenCalled()
    expect(clerum.rpc.invokeHostMessage).not.toHaveBeenCalled()
    expect(getComposerDraft(null, 'agent-x', original.draftOwnerId)).toBe('')
    expect(getComposerDraft(null, 'agent-x', successorOwner)).toBe('')
    const current = screen.getByRole('textbox', { name: 'Agent message composer' })
    expect((current as HTMLTextAreaElement).value).toBe('')
    fireEvent.change(current, { target: { value: 'current input' } })
    fireEvent.keyDown(current, { key: 'Enter', code: 'Enter' })
    await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledOnce())
    expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[1].content).toBe('current input')
    queryClient.clear()
  })

  it('places a fresh editable blank in the visible drawer after its backing blank closes', async () => {
    composerPanelHarness.useRealComposerPanel = true
    composerPanelHarness.renderSendButton = true
    const existingBridge = window.clerum
    const { clerum } = installAppControllerClerum({ agentNames: ['agent-x'] })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: existingBridge.sandboxUi,
    })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    const localWrites: Array<{
      before: AppController['workspaceTabs']
      after: AppController['workspaceTabs']
    }> = []
    let observeLocalWrites = false
    const observedSetWorkspaceTabs: AppController['setWorkspaceTabs'] = update => {
      const before = realController.current!.getWorkspaceTabs()
      realController.current!.setWorkspaceTabs(update)
      const after = realController.current!.getWorkspaceTabs()
      if (observeLocalWrites) localWrites.push({ before, after })
    }
    const frozenReconciliationInputs: {
      current: Pick<AppController, 'chatList' | 'latestChatSessions'> | null
    } = { current: null }
    vi.mocked(useAppController).mockImplementation(() => {
      const controller = actual.useAppController()
      useLayoutEffect(() => {
        const observe = ownerlessComposerGapHarness.onLayout
        if (observe) {
          ownerlessComposerGapHarness.onLayout = null
          observe()
        }
      })
      composerPanelHarness.controller = controller as unknown as Record<string, unknown>
      realController.current = frozenReconciliationInputs.current
        ? { ...controller, ...frozenReconciliationInputs.current }
        : controller
      return { ...realController.current, setWorkspaceTabs: observedSetWorkspaceTabs }
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    await act(async () => {
      realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
    })
    const originalBlank = activeWorkspaceTab(realController.current!.workspaceTabs)
    if (!originalBlank || originalBlank.kind !== 'chat') {
      throw new Error('The controller did not create the original blank chat')
    }

    await launchLiveApp()
    await waitForMounted()
    act(() =>
      realController.current?.openFilesSection('gfs://main/0123456789abcdef0123456789abcdef')
    )
    await waitFor(() =>
      expect(activeWorkspaceTab(realController.current!.workspaceTabs)?.kind).toBe('files')
    )
    await waitFor(() => expect(realController.current?.chatListLoading).toBe(false))
    await waitFor(() => expect(realController.current?.latestChatSessionsLoading).toBe(false))
    // Keep server-list inputs fixed so closing the backing row is the trigger under test.
    frozenReconciliationInputs.current = {
      chatList: realController.current!.chatList,
      latestChatSessions: realController.current!.latestChatSessions,
    }
    const contentPanel = document.querySelector('.content-panel') as HTMLElement | null
    if (!contentPanel) throw new Error('The App content panel is unavailable')
    Object.defineProperty(contentPanel, 'clientWidth', { configurable: true, get: () => 1000 })
    act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
    await waitFor(() => expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true))
    await waitFor(() =>
      expect(
        screen.getByTestId('chat-page-surface').getAttribute('data-workspace-chat-tab-id')
      ).toBe(originalBlank.id)
    )
    const originalIndex = realController.current!.workspaceTabs.tabs.findIndex(
      tab => tab.id === originalBlank.id
    )
    const closeButton =
      document.querySelectorAll<HTMLButtonElement>('.chat-view-tab__close')[originalIndex]
    if (!closeButton) throw new Error('The original blank chat close button was not rendered')
    const controllerAtClose = realController.current!
    const reconciliationInputs = {
      activeChatId: controllerAtClose.activeChatId,
      chatList: controllerAtClose.chatList,
      latestChatSessions: controllerAtClose.latestChatSessions,
      navItem: controllerAtClose.navItem,
      selectedAgent: controllerAtClose.selectedAgent,
      setWorkspaceTabs: controllerAtClose.setWorkspaceTabs,
    }
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true)
    setComposerDraft(null, 'legacy tabless sentinel', 'agent-x')
    const ownerlessObservation: {
      disabled: boolean
      sendDisabled: boolean
      editorValue: string
      legacyValue: string
      retiredValue: string
    }[] = []
    ownerlessComposerGapHarness.onLayout = () => {
      const composer = screen.getByRole('textbox', {
        name: 'Agent message composer',
      }) as HTMLTextAreaElement
      fireEvent.change(composer, { target: { value: 'stale ownerless input' } })
      fireEvent.keyDown(composer, { key: 'Enter', code: 'Enter' })
      fireEvent.click(screen.getByTestId('send-button'))
      ownerlessObservation.push({
        disabled: composer.disabled,
        sendDisabled: (screen.getByTestId('send-button') as HTMLButtonElement).disabled,
        editorValue: composer.value,
        legacyValue: getComposerDraft(null, 'agent-x'),
        retiredValue: getComposerDraft(null, 'agent-x', originalBlank.draftOwnerId),
      })
    }
    observeLocalWrites = true
    fireEvent.click(closeButton)
    expect(ownerlessObservation).toEqual([
      {
        disabled: true,
        sendDisabled: true,
        editorValue: '',
        legacyValue: 'legacy tabless sentinel',
        retiredValue: '',
      },
    ])
    expect(clerum.chat.create).not.toHaveBeenCalled()
    expect(clerum.rpc.invokeHostMessage).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(
        realController.current?.workspaceTabs.tabs.some(tab => tab.id === originalBlank.id)
      ).toBe(false)
    )
    await waitFor(() => {
      const drawerTabId = screen
        .getByTestId('chat-page-surface')
        .getAttribute('data-workspace-chat-tab-id')
      expect(drawerTabId).toBeTruthy()
      expect(drawerTabId).not.toBe(originalBlank.id)
      expect(
        realController.current?.workspaceTabs.tabs.some(
          tab => tab.id === drawerTabId && tab.kind === 'chat' && tab.chat?.chatId === null
        )
      ).toBe(true)
    })
    expect(realController.current?.activeChatId).toBe(reconciliationInputs.activeChatId)
    expect(realController.current?.chatList).toBe(reconciliationInputs.chatList)
    expect(realController.current?.latestChatSessions).toBe(reconciliationInputs.latestChatSessions)
    expect(realController.current?.navItem).toBe(reconciliationInputs.navItem)
    expect(realController.current?.selectedAgent).toBe(reconciliationInputs.selectedAgent)
    expect(realController.current?.setWorkspaceTabs).toBe(reconciliationInputs.setWorkspaceTabs)
    expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true)
    const changedWrites = localWrites.filter(write => write.before !== write.after)
    expect(changedWrites).toHaveLength(2)
    expect(changedWrites[0]!.after.tabs.some(tab => tab.id === originalBlank.id)).toBe(false)
    expect(changedWrites[1]!.after.tabs.length).toBe(changedWrites[0]!.after.tabs.length + 1)
    const writesAfterPlacement = localWrites.length
    act(() => realController.current!.beginUserNavigationIntent())
    expect(localWrites).toHaveLength(writesAfterPlacement)
    const composer = screen.getByRole('textbox', { name: 'Agent message composer' })
    expect((composer as HTMLTextAreaElement).value).toBe('')
    fireEvent.change(composer, { target: { value: 'text in the replacement drawer blank' } })
    fireEvent.keyDown(composer, { key: 'Enter', code: 'Enter' })
    await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledOnce())
    expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[0]).toBe('agent-x')
    expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[1]).toMatchObject({
      content: 'text in the replacement drawer blank',
    })
    queryClient.clear()
  })

  it('claims an unbound resource prefill on the same drawer birth', async () => {
    composerPanelHarness.useRealComposerPanel = true
    composerPanelHarness.renderSendButton = true
    const existingBridge = window.clerum
    const { clerum } = installAppControllerClerum({ agentNames: ['agent-x'] })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: existingBridge.sandboxUi,
    })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      composerPanelHarness.controller = realController.current as unknown as Record<string, unknown>
      return realController.current
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    await act(async () =>
      realController.current!.handleSelectChatAgent('agent-x', { selectLatest: false })
    )
    act(() => realController.current!.openFilesSection(null))
    const contentPanel = document.querySelector('.content-panel') as HTMLElement | null
    if (!contentPanel) throw new Error('Missing content panel')
    Object.defineProperty(contentPanel, 'clientWidth', { configurable: true, get: () => 1000 })
    act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
    await waitFor(() => expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true))
    const resource = await resolveResource(
      resolvedDirectory('0123456789abcdef0123456789abcdef', 'Shared folder')
    )
    const workspace = openFilesTab(createWorkspaceTabsState('unbound', null), {
      id: 'files',
      path: resource.gfsUri,
    })
    const owner = workspace.tabs.find(tab => tab.id === 'unbound')!.draftOwnerId!
    const source = workspace.tabs.find(tab => tab.id === 'files')!
    act(() => {
      realController.current!.setWorkspaceTabs(workspace)
      expect(realController.current!.rememberDrawerChatTab('unbound')).toBe(true)
      expect(prefillNewConversationWithGfsResource(source, null, owner)).toBe(true)
    })
    const composer = (await screen.findByRole('textbox', {
      name: 'Agent message composer',
    })) as HTMLTextAreaElement
    await waitFor(() => expect(composer.value).toBe(resource.gfsUri))
    expect(composer.disabled).toBe(false)
    expect(realController.current!.workspaceTabs.activeTabId).toBe('files')
    const chats = realController.current!.workspaceTabs.tabs.filter(tab => tab.kind === 'chat')
    expect(chats).toHaveLength(1)
    expect(chats[0]).toMatchObject({
      id: 'unbound',
      draftOwnerId: owner,
      chat: { agentRef: 'agent-x', chatId: null },
    })
    clerum.rpc.invokeHostMessage.mockResolvedValue({ response: 'accepted' })
    fireEvent.keyDown(composer, { key: 'Enter', code: 'Enter' })
    await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledOnce())
    expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[1].content).toBe(resource.gfsUri)
    queryClient.clear()
  })

  it('keeps an addressed drawer blank during a temporary controller mismatch', async () => {
    composerPanelHarness.useRealComposerPanel = true
    composerPanelHarness.renderSendButton = true
    const existingBridge = window.clerum
    const { clerum } = installAppControllerClerum({ agentNames: ['agent-x', 'agent-y'] })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: existingBridge.sandboxUi,
    })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      composerPanelHarness.controller = realController.current as unknown as Record<string, unknown>
      return realController.current
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    await act(async () =>
      realController.current!.handleSelectChatAgent('agent-x', { selectLatest: false })
    )
    act(() => realController.current!.openFilesSection(null))
    const contentPanel = document.querySelector('.content-panel') as HTMLElement | null
    if (!contentPanel) throw new Error('Missing content panel')
    Object.defineProperty(contentPanel, 'clientWidth', { configurable: true, get: () => 1000 })
    act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
    await waitFor(() => expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true))
    const workspace = openFilesTab(createWorkspaceTabsState('addressed-y', 'agent-y'), {
      id: 'files',
      path: null,
    })
    const owner = workspace.tabs.find(tab => tab.id === 'addressed-y')!.draftOwnerId!
    act(() => {
      realController.current!.setWorkspaceTabs(workspace)
      expect(realController.current!.rememberDrawerChatTab('addressed-y')).toBe(true)
      expect(setComposerDraft(null, 'addressed y text', 'agent-y', owner)).toBe(true)
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(realController.current!.selectedAgent).toBe('agent-x')
    expect(realController.current!.activeChatId).toBeNull()
    expect(realController.current!.workspaceTabs.activeTabId).toBe('files')
    expect(
      realController.current!.workspaceTabs.tabs.filter(tab => tab.kind === 'chat')
    ).toHaveLength(1)
    expect(composerPanelHarness.workspaceChatTabId).toBeNull()
    expect(
      realController.current!.workspaceTabs.tabs.find(tab => tab.id === 'addressed-y')
    ).toMatchObject({
      draftOwnerId: owner,
      chat: { agentRef: 'agent-y', chatId: null },
    })
    expect(getComposerDraft(null, 'agent-y', owner)).toBe('addressed y text')
    const composer = screen.getByRole('textbox', {
      name: 'Agent message composer',
    }) as HTMLTextAreaElement
    expect(composer.disabled).toBe(true)
    fireEvent.change(composer, { target: { value: 'incoherent input' } })
    fireEvent.keyDown(composer, { key: 'Enter', code: 'Enter' })
    expect(clerum.chat.create).not.toHaveBeenCalled()
    expect(clerum.rpc.invokeHostMessage).not.toHaveBeenCalled()
    expect(getComposerDraft(null, 'agent-y', owner)).toBe('addressed y text')
    queryClient.clear()
  })

  it.each(['agent-x', 'agent-y'] as const)(
    'chooses the right continuation after closing a drawer blank beside an occupied %s sibling',
    async siblingAgent => {
      composerPanelHarness.useRealComposerPanel = true
      composerPanelHarness.renderSendButton = true
      const existingBridge = window.clerum
      const { clerum } = installAppControllerClerum({ agentNames: ['agent-x', 'agent-y'] })
      Object.assign(clerum, {
        shortcuts: existingBridge.shortcuts,
        app: existingBridge.app,
        gfs: existingBridge.gfs,
        sandboxUi: existingBridge.sandboxUi,
      })
      const actual =
        await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
      const realController: { current: AppController | null } = { current: null }
      vi.mocked(useAppController).mockImplementation(() => {
        realController.current = actual.useAppController()
        composerPanelHarness.controller = realController.current as unknown as Record<
          string,
          unknown
        >
        return realController.current
      })
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      render(
        <QueryClientProvider client={queryClient}>
          <AgentTaskTrackerProvider>
            <App />
          </AgentTaskTrackerProvider>
        </QueryClientProvider>
      )
      await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
      await act(async () => {
        realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
      })
      const original = activeWorkspaceTab(realController.current!.workspaceTabs)
      if (original?.kind !== 'chat' || !original.draftOwnerId)
        throw new Error('Missing original blank')
      act(() => realController.current!.openFilesSection(null))
      const filesId = realController.current!.getWorkspaceTabs().activeTabId!
      act(() => {
        realController.current!.setWorkspaceTabs(state =>
          selectWorkspaceTab(
            openChatTab(state, {
              id: 'continuation-sibling',
              agentRef: siblingAgent,
              chatId: null,
            }),
            filesId
          )
        )
        expect(realController.current!.rememberDrawerChatTab(original.id)).toBe(true)
      })
      const sibling = realController
        .current!.getWorkspaceTabs()
        .tabs.find(tab => tab.id === 'continuation-sibling')
      if (!sibling?.draftOwnerId) throw new Error('Missing continuation sibling')
      expect(setComposerDraft(null, 'sibling text', siblingAgent, sibling.draftOwnerId)).toBe(true)
      const contentPanel = document.querySelector('.content-panel') as HTMLElement | null
      if (!contentPanel) throw new Error('Missing content panel')
      Object.defineProperty(contentPanel, 'clientWidth', { configurable: true, get: () => 1000 })
      act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
      await waitFor(() => expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true))
      await waitFor(() =>
        expect(
          screen.getByTestId('chat-page-surface').getAttribute('data-workspace-chat-tab-id')
        ).toBe(original.id)
      )
      const originalIndex = realController.current!.workspaceTabs.tabs.findIndex(
        tab => tab.id === original.id
      )
      const close =
        document.querySelectorAll<HTMLButtonElement>('.chat-view-tab__close')[originalIndex]
      if (!close) throw new Error('Missing original close button')
      fireEvent.click(close)
      const composer = await screen.findByRole('textbox', { name: 'Agent message composer' })
      await waitFor(() => {
        expect(
          screen.getByTestId('chat-page-surface').getAttribute('data-workspace-chat-tab-id')
        ).not.toBe(original.id)
        expect((composer as HTMLTextAreaElement).value).toBe(
          siblingAgent === 'agent-x' ? 'sibling text' : ''
        )
      })
      expect(realController.current!.workspaceTabs.activeTabId).toBe(filesId)
      expect(getComposerDraft(null, siblingAgent, sibling.draftOwnerId)).toBe('sibling text')
      if (siblingAgent === 'agent-x')
        expect(
          screen.getByTestId('chat-page-surface').getAttribute('data-workspace-chat-tab-id')
        ).toBe(sibling.id)
      clerum.rpc.invokeHostMessage.mockResolvedValue({ response: 'accepted' })
      fireEvent.change(composer, { target: { value: 'continuation send' } })
      fireEvent.keyDown(composer, { key: 'Enter', code: 'Enter' })
      await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledOnce())
      expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[1].content).toBe('continuation send')
      if (siblingAgent !== 'agent-x')
        expect(getComposerDraft(null, siblingAgent, sibling.draftOwnerId)).toBe('sibling text')
      queryClient.clear()
    }
  )

  it.each([
    { surface: 'full-page', outcome: 'failure', intervention: 'none' },
    { surface: 'full-page', outcome: 'success', intervention: 'none' },
    { surface: 'drawer', outcome: 'failure', intervention: 'none' },
    { surface: 'drawer', outcome: 'success', intervention: 'none' },
    { surface: 'full-page', outcome: 'success', intervention: 'hide' },
    { surface: 'drawer', outcome: 'success', intervention: 'hide' },
    { surface: 'full-page', outcome: 'success', intervention: 'select' },
    { surface: 'drawer', outcome: 'success', intervention: 'select' },
    { surface: 'full-page', outcome: 'success', intervention: 'select-same' },
    { surface: 'drawer', outcome: 'success', intervention: 'select-same' },
  ] as const)(
    'continues on $surface after confirmed last-chat replacement $outcome (intervention: $intervention)',
    async ({ surface, outcome, intervention }) => {
      const previousScroll = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
      Object.defineProperty(Element.prototype, 'scrollIntoView', {
        configurable: true,
        value: vi.fn(),
      })
      restoreScrollIntoView = () => {
        if (previousScroll)
          Object.defineProperty(Element.prototype, 'scrollIntoView', previousScroll)
        else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
      }
      composerPanelHarness.useActualChatPage = true
      const existingBridge = window.clerum
      const { clerum } = installAppControllerClerum({ agentNames: ['agent-x', 'agent-y'] })
      Object.assign(clerum, {
        shortcuts: existingBridge.shortcuts,
        app: existingBridge.app,
        gfs: existingBridge.gfs,
        sandboxUi: existingBridge.sandboxUi,
      })
      await clerum.chat.create('agent-x', 'only-chat')
      clerum.chat.getIndex.mockImplementation(agent => clerum.readIndex(agent))
      clerum.chat.create.mockClear()
      const actual =
        await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
      const realController: { current: AppController | null } = { current: null }
      vi.mocked(useAppController).mockImplementation(() => {
        realController.current = actual.useAppController()
        return realController.current
      })
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      render(
        <QueryClientProvider client={queryClient}>
          <AgentTaskTrackerProvider>
            <App />
          </AgentTaskTrackerProvider>
        </QueryClientProvider>
      )
      await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
      await waitFor(() => expect(realController.current?.chatList).toHaveLength(1))
      await act(async () =>
        realController.current!.handleSelectChatAgent('agent-x', { selectLatest: false })
      )
      await waitFor(() => expect(realController.current?.activeChatId).toBeNull())
      let filesId: string | null = null
      if (surface === 'drawer') {
        act(() => realController.current!.openFilesSection(null))
        filesId = realController.current!.getWorkspaceTabs().activeTabId
        const contentPanel = document.querySelector('.content-panel') as HTMLElement | null
        if (!contentPanel) throw new Error('Missing content panel')
        Object.defineProperty(contentPanel, 'clientWidth', { configurable: true, get: () => 1000 })
        act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
        await waitFor(() => expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true))
      }
      fireEvent.click(
        await screen.findByRole('button', {
          name: `Session actions for ${realController.current!.chatList[0]!.title}`,
        })
      )
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
      await waitFor(() => expect(confirmDialogHarness.props?.title).toBe('Delete session?'))
      await act(async () =>
        realController.current!.handleSelectChatAgent('agent-x', {
          chatId: 'only-chat',
          selectLatest: false,
          ...(surface === 'drawer' ? { keepNavItem: true } : {}),
        })
      )
      await waitFor(() => expect(realController.current?.activeChatId).toBe('only-chat'))
      expect(setComposerDraft('only-chat', 'deleted private text', 'agent-x')).toBe(true)
      expect(setComposerDraft('unrelated-chat', 'unrelated text', 'agent-y')).toBe(true)
      let release!: () => void
      let signal!: () => void
      const entered = new Promise<void>(resolve => {
        signal = resolve
      })
      const gate = new Promise<void>(resolve => {
        release = resolve
      })
      const create = clerum.chat.create.getMockImplementation()!
      clerum.chat.create.mockImplementationOnce(async (agentRef, chatId) => {
        signal()
        await gate
        if (outcome === 'failure') throw new Error('fixture replacement unavailable')
        return create(agentRef, chatId)
      })
      let confirmation!: Promise<void>
      try {
        act(() => {
          confirmation = confirmDialogHarness.props!.onConfirm() as unknown as Promise<void>
        })
        await entered
        expect(clerum.chat.delete).toHaveBeenCalledOnce()
        expect(clerum.chat.create).toHaveBeenCalledOnce()
        let supersedingTab: string | null = null
        let blankOwnersBefore: Array<string | undefined> = []
        if (intervention === 'hide') {
          if (surface === 'drawer') act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
          act(() =>
            realController.current!.openFilesSection('gfs://main/0123456789abcdef0123456789abcdef')
          )
          supersedingTab = realController.current!.getWorkspaceTabs().activeTabId
          blankOwnersBefore = realController
            .current!.getWorkspaceTabs()
            .tabs.filter(tab => tab.kind === 'chat' && tab.chat?.chatId === null)
            .map(tab => tab.draftOwnerId)
        } else if (intervention === 'select' || intervention === 'select-same') {
          const nextAgent = intervention === 'select' ? 'agent-y' : 'agent-x'
          await act(async () =>
            realController.current!.handleSelectChatAgent(nextAgent, {
              selectLatest: false,
              ...(surface === 'drawer' ? { keepNavItem: true } : {}),
            })
          )
          await waitFor(() => expect(realController.current?.selectedAgent).toBe(nextAgent))
        }
        await act(async () => {
          release()
          await confirmation
        })
        expect(getComposerDraft('unrelated-chat', 'agent-y')).toBe('unrelated text')
        if (intervention !== 'none') {
          if (intervention === 'hide') {
            expect(realController.current?.workspaceTabs.activeTabId).toBe(supersedingTab)
            expect(
              realController
                .current!.getWorkspaceTabs()
                .tabs.filter(tab => tab.kind === 'chat' && tab.chat?.chatId === null)
                .map(tab => tab.draftOwnerId)
            ).toEqual(blankOwnersBefore)
          } else {
            expect(realController.current?.selectedAgent).toBe(
              intervention === 'select' ? 'agent-y' : 'agent-x'
            )
            expect(realController.current?.activeChatId).toBeNull()
          }
          expect(clerum.rpc.invokeHostMessage).not.toHaveBeenCalled()
          expect(getComposerDraft('only-chat', 'agent-x')).toBe('')
          return
        }
        if (outcome === 'failure') {
          await waitFor(() => expect(realController.current?.activeChatId).toBeNull())
          await waitFor(() =>
            expect(
              realController.current?.toasts.some(toast =>
                toast.text.includes('fixture replacement unavailable')
              )
            ).toBe(true)
          )
        } else {
          await waitFor(() => expect(realController.current?.activeChatId).toBeTruthy())
          expect(realController.current?.activeChatId).not.toBe('only-chat')
        }
        if (surface === 'drawer')
          expect(realController.current?.workspaceTabs.activeTabId).toBe(filesId)
        const composer = await screen.findByRole('textbox', { name: 'Agent message composer' })
        await waitFor(() => expect((composer as HTMLTextAreaElement).disabled).toBe(false))
        expect((composer as HTMLTextAreaElement).value).toBe('')
        expect(getComposerDraft('only-chat', 'agent-x')).toBe('')
        clerum.rpc.invokeHostMessage.mockResolvedValue({ response: 'accepted' })
        fireEvent.change(composer, { target: { value: 'continuation after replacement' } })
        fireEvent.keyDown(composer, { key: 'Enter', code: 'Enter' })
        await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledOnce())
        expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[1].content).toBe(
          'continuation after replacement'
        )
      } finally {
        release()
        if (confirmation) await confirmation
        queryClient.clear()
      }
    }
  )

  it('does not promote a created chat when the drawer closes during creation', async () => {
    composerPanelHarness.useRealComposerPanel = true
    composerPanelHarness.renderSendButton = true
    const existingBridge = window.clerum
    const { clerum } = installAppControllerClerum({ agentNames: ['agent-x'] })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: existingBridge.sandboxUi,
    })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      composerPanelHarness.controller = realController.current as unknown as Record<string, unknown>
      return realController.current
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    await act(async () => {
      realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
    })
    const originalBlank = activeWorkspaceTab(realController.current!.workspaceTabs)
    if (!originalBlank || originalBlank.kind !== 'chat') {
      throw new Error('The controller did not create the original blank chat')
    }

    await launchLiveApp()
    await waitForMounted()
    act(() =>
      realController.current?.openFilesSection('gfs://main/0123456789abcdef0123456789abcdef')
    )
    await waitFor(() =>
      expect(activeWorkspaceTab(realController.current!.workspaceTabs)?.kind).toBe('files')
    )
    const contentPanel = document.querySelector('.content-panel') as HTMLElement | null
    if (!contentPanel) throw new Error('The App content panel is unavailable')
    Object.defineProperty(contentPanel, 'clientWidth', { configurable: true, get: () => 1000 })
    act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
    await waitFor(() => expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true))
    await waitFor(() =>
      expect(
        screen.getByTestId('chat-page-surface').getAttribute('data-workspace-chat-tab-id')
      ).toBe(originalBlank.id)
    )

    const createChat = clerum.chat.create.getMockImplementation()
    if (!createChat) throw new Error('Expected the real ChatStore create producer')
    let releaseCreate!: () => void
    const heldCreate = new Promise<void>(resolve => {
      releaseCreate = resolve
    })
    let createdChat!: Awaited<ReturnType<typeof clerum.chat.create>>
    let signalCreated!: () => void
    const createCompleted = new Promise<void>(resolve => {
      signalCreated = resolve
    })
    clerum.chat.create.mockImplementation(async (agentRef, chatId) => {
      const meta = await createChat(agentRef, chatId)
      createdChat = meta
      signalCreated()
      await heldCreate
      return meta
    })
    clerum.rpc.invokeHostMessage.mockResolvedValue({ response: 'sent reply' })
    const composer = screen.getByRole('textbox', { name: 'Agent message composer' })
    fireEvent.change(composer, { target: { value: 'accepted before closing the drawer' } })
    fireEvent.keyDown(composer, { key: 'Enter', code: 'Enter' })
    await createCompleted

    try {
      act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
      await waitFor(() => expect(appHeaderHarness.props?.chatDrawerOpen).toBe(false))
      await waitFor(() =>
        expect(screen.queryByRole('textbox', { name: 'Agent message composer' })).toBeNull()
      )

      await act(async () => releaseCreate())
      await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledOnce())
      await waitFor(() => expect(realController.current?.agentSending).toBe(false))
      expect(realController.current?.activeChatId).toBeNull()
      expect(createdChat?.id).toBeTruthy()
      expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[0]).toBe('agent-x')
      expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[1]).toMatchObject({
        threadId: createdChat.id,
        content: 'accepted before closing the drawer',
      })

      act(() => appHeaderHarness.props?.onToggleChatDrawer?.())
      await waitFor(() => expect(appHeaderHarness.props?.chatDrawerOpen).toBe(true))
      await waitFor(() =>
        expect(
          screen.getByTestId('chat-page-surface').getAttribute('data-workspace-chat-tab-id')
        ).toBe(originalBlank.id)
      )
      expect(
        (screen.getByRole('textbox', { name: 'Agent message composer' }) as HTMLTextAreaElement)
          .value
      ).toBe('')
    } finally {
      releaseCreate()
      queryClient.clear()
    }
  })

  it('keeps accepted routing but does not promote after the originating blank owner is removed', async () => {
    composerPanelHarness.useRealComposerPanel = true
    composerPanelHarness.renderSendButton = true
    const existingBridge = window.clerum
    const { clerum } = installAppControllerClerum({ agentNames: ['agent-x'] })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: existingBridge.sandboxUi,
    })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      composerPanelHarness.controller = realController.current as unknown as Record<string, unknown>
      return realController.current
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    await act(async () => {
      realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
    })
    const origin = activeWorkspaceTab(realController.current!.workspaceTabs)
    if (origin?.kind !== 'chat' || origin.chat?.chatId !== null || !origin.draftOwnerId) {
      throw new Error('The App did not create an owned blank chat')
    }

    const createChat = clerum.chat.create.getMockImplementation()
    if (!createChat) throw new Error('Expected the real ChatStore create producer')
    let releaseCreate!: () => void
    const heldCreate = new Promise<void>(resolve => {
      releaseCreate = resolve
    })
    let createdChat!: Awaited<ReturnType<typeof clerum.chat.create>>
    let signalCreated!: () => void
    const createCompleted = new Promise<void>(resolve => {
      signalCreated = resolve
    })
    clerum.chat.create.mockImplementation(async (agentRef, chatId) => {
      const meta = await createChat(agentRef, chatId)
      createdChat = meta
      signalCreated()
      await heldCreate
      return meta
    })
    clerum.rpc.invokeHostMessage.mockResolvedValue({ response: 'sent reply' })
    const acceptedText = 'accepted before blank owner removal'
    const composer = screen.getByRole('textbox', { name: 'Agent message composer' })
    fireEvent.change(composer, { target: { value: acceptedText } })
    fireEvent.keyDown(composer, { key: 'Enter', code: 'Enter' })
    await createCompleted

    try {
      const originIndex = realController.current!.workspaceTabs.tabs.findIndex(
        tab => tab.id === origin.id
      )
      const closeButton =
        document.querySelectorAll<HTMLButtonElement>('.chat-view-tab__close')[originIndex]
      if (!closeButton) throw new Error('The originating blank close button was not rendered')
      fireEvent.click(closeButton)
      await waitFor(() =>
        expect(realController.current?.workspaceTabs.tabs.some(tab => tab.id === origin.id)).toBe(
          false
        )
      )

      await act(async () => releaseCreate())
      await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledOnce())
      expect(createdChat?.id).toBeTruthy()
      expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[0]).toBe('agent-x')
      expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[1]).toMatchObject({
        threadId: createdChat.id,
        content: acceptedText,
      })
      expect(realController.current?.activeChatId).toBeNull()
      expect(getComposerDraft(null, 'agent-x', origin.draftOwnerId)).toBe('')
    } finally {
      releaseCreate()
      queryClient.clear()
    }
  })

  it('consumes a successfully sent blank draft after its saved chat handoff commits', async () => {
    composerPanelHarness.useRealComposerPanel = true
    const existingBridge = window.clerum
    const { clerum } = installAppControllerClerum({ agentNames: ['agent-x'] })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: existingBridge.sandboxUi,
    })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      composerPanelHarness.controller = realController.current as unknown as Record<string, unknown>
      return realController.current
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    await act(async () => {
      realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
    })
    const origin = activeWorkspaceTab(realController.current!.workspaceTabs)
    if (origin?.kind !== 'chat' || origin.chat?.chatId !== null || !origin.draftOwnerId) {
      throw new Error('The App did not create an owned blank chat')
    }

    const acceptedText = 'sent once from the new chat composer'
    clerum.rpc.invokeHostMessage.mockResolvedValue({ response: 'sent reply' })
    const composer = screen.getByRole('textbox', { name: 'Agent message composer' })
    fireEvent.change(composer, { target: { value: acceptedText } })
    fireEvent.keyDown(composer, { key: 'Enter', code: 'Enter' })

    try {
      await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledOnce())
      const createdChatId = String(clerum.rpc.invokeHostMessage.mock.calls[0]?.[1]?.threadId ?? '')
      expect(createdChatId).not.toBe('')
      expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[1]).toMatchObject({
        threadId: createdChatId,
        content: acceptedText,
      })
      await waitFor(() => expect(realController.current?.activeChatId).toBe(createdChatId))
      await waitFor(() => expect(getComposerDraft(createdChatId, 'agent-x')).toBe(''))
      expect(
        (screen.getByRole('textbox', { name: 'Agent message composer' }) as HTMLTextAreaElement)
          .value
      ).toBe('')
    } finally {
      queryClient.clear()
    }
  })

  it.each([
    ['edit', 'edit', 'typed after the saved workspace handoff', false, false, false, false],
    [
      'edit after Host drops sent files',
      'edit',
      'typed after the saved workspace handoff',
      false,
      true,
      false,
      false,
    ],
    [
      'edit after visiting a sibling saved chat',
      'edit',
      'typed after the saved workspace handoff',
      false,
      false,
      true,
      false,
    ],
    [
      'edit after rejected send while visiting a sibling saved chat',
      'edit',
      null,
      true,
      false,
      true,
      false,
    ],
    [
      'edit after rejected follow-up while visiting a sibling saved chat',
      'edit',
      null,
      false,
      false,
      true,
      true,
    ],
    ['clear', 'clear', '', false, false, false, false],
    ['clear after a rejected send', 'clear', '', true, false, false, false],
    ['unchanged draft after a rejected send', 'clear', null, true, false, false, false],
  ])(
    'routes follow-up input during handoff and preserves a later saved %s',
    async (
      _caseLabel: string,
      _action: string,
      savedFollowUpText: string | null,
      rejectSend: boolean,
      dropSubmittedFiles: boolean,
      navigateAway: boolean,
      rejectSecondSend: boolean
    ) => {
      composerPanelHarness.useRealComposerPanel = true
      composerPanelHarness.renderSendButton = true
      const existingBridge = window.clerum
      const { clerum } = installAppControllerClerum({ agentNames: ['agent-x'] })
      Object.assign(clerum, {
        shortcuts: existingBridge.shortcuts,
        app: existingBridge.app,
        gfs: existingBridge.gfs,
        sandboxUi: existingBridge.sandboxUi,
      })
      const actual =
        await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
      const realController: { current: AppController | null } = { current: null }
      // Returning to a saved chat selects it provisionally; Send is refused until the
      // selection settles, so wait for the confirmed transcript before sending.
      const settleSavedChatSelection = async (chatId: string, selectionRead: number) => {
        await waitFor(() => {
          expect(
            clerum.chat.loadMessages.mock.calls
              .slice(selectionRead)
              .some(([, requestedChatId]) => requestedChatId === chatId)
          ).toBe(true)
        })
        const completedRead = clerum.chat.loadMessages.mock.results
          .slice(selectionRead)
          .find((result, index) => {
            const call = clerum.chat.loadMessages.mock.calls[selectionRead + index]
            return call?.[1] === chatId && result.type === 'return'
          })
        if (!completedRead || completedRead.type !== 'return') {
          throw new Error(`Saved chat ${chatId} did not start its local transcript read`)
        }
        await act(async () => {
          await completedRead.value
        })
        await waitFor(() => {
          expect(realController.current?.activeChatId).toBe(chatId)
          expect(realController.current?.selectedAgent).toBe('agent-x')
          expect(realController.current?.chatMessagesLoading).toBe(false)
        })
      }
      vi.mocked(useAppController).mockImplementation(() => {
        realController.current = actual.useAppController()
        composerPanelHarness.controller = realController.current as unknown as Record<
          string,
          unknown
        >
        return realController.current
      })
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      render(
        <QueryClientProvider client={queryClient}>
          <AgentTaskTrackerProvider>
            <App />
          </AgentTaskTrackerProvider>
        </QueryClientProvider>
      )

      await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
      await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
      await act(async () => {
        realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
      })
      const origin = activeWorkspaceTab(realController.current!.workspaceTabs)
      if (origin?.kind !== 'chat' || origin.chat?.chatId !== null || !origin.draftOwnerId) {
        throw new Error('The App did not create an owned blank chat')
      }

      let releaseLastActive!: () => void
      const heldLastActive = new Promise<void>(resolve => {
        releaseLastActive = resolve
      })
      let signalLastActive!: () => void
      const lastActiveStarted = new Promise<void>(resolve => {
        signalLastActive = resolve
      })
      clerum.chat.setLastActive.mockImplementation(async () => {
        signalLastActive()
        await heldLastActive
      })
      const persistMessages = clerum.chat.upsertMessages.getMockImplementation()
      if (!persistMessages) throw new Error('Expected the real message staging producer')
      let releaseStage!: () => void
      let releaseSecondSendWork: () => void = () => {}
      const heldStage = new Promise<void>(resolve => {
        releaseStage = resolve
      })
      let signalStage!: () => void
      const stageStarted = new Promise<void>(resolve => {
        signalStage = resolve
      })
      clerum.chat.upsertMessages.mockImplementationOnce(async (...args) => {
        signalStage()
        await heldStage
        return persistMessages(...args)
      })
      if (rejectSend) {
        clerum.rpc.invokeHostMessage.mockRejectedValueOnce(
          await ipcGenericForbidden('rpc:invokeHostMessage')
        )
      } else {
        clerum.rpc.invokeHostMessage.mockResolvedValue({ response: 'sent reply' })
      }
      if (_action === 'edit' && !rejectSend) {
        clerum.rpc.invokeHostMessage.mockImplementation(
          async (_agent, request: HostMessageRequest) => ({
            response: 'sent reply',
            acceptedAttachmentIds: dropSubmittedFiles
              ? []
              : (request.attachments?.map(attachment => attachment.id) ?? []),
          })
        )
      }
      let firstStagedFile: string | undefined
      if (_action === 'edit') {
        act(() =>
          realController.current?.handleAddComposerFiles(
            [new File(['first staged bytes'], 'first-staged.txt', { type: 'text/plain' })],
            ''
          )
        )
        await waitFor(() =>
          expect(realController.current?.composerFileAttachments[0]?.status).toBe('ready')
        )
        firstStagedFile = realController.current?.composerFileAttachments[0]?.filename
      }
      const acceptedText = 'accepted before workspace handoff'
      const followUpText = 'typed through the originating textarea during handoff'
      const composer = screen.getByRole('textbox', { name: 'Agent message composer' })
      fireEvent.change(composer, { target: { value: acceptedText } })
      const acceptedRevision = getComposerDraftRevision(null, 'agent-x', origin.draftOwnerId)
      fireEvent.keyDown(composer, { key: 'Enter', code: 'Enter' })

      try {
        await lastActiveStarted
        const createdChatId = String(clerum.chat.setLastActive.mock.calls.at(-1)?.[1] ?? '')
        expect(createdChatId).not.toBe('')
        expect(composerPanelHarness.composerDraftOwnerId).toBe(origin.draftOwnerId)
        expect(composerPanelHarness.workspaceChatTabId).toBe(origin.id)
        expect(
          realController.current?.workspaceTabs.tabs.some(
            tab => tab.kind === 'chat' && tab.draftOwnerId === origin.draftOwnerId
          )
        ).toBe(true)
        expect(
          realController.current?.workspaceTabs.tabs.some(
            tab => tab.kind === 'chat' && tab.chat?.chatId === createdChatId
          )
        ).toBe(false)
        expect(getComposerDraft(createdChatId, 'agent-x')).toBe(acceptedText)
        expect(getComposerDraftRevision(createdChatId, 'agent-x')).toBe(acceptedRevision)

        const handoffComposer = screen.getByRole('textbox', { name: 'Agent message composer' })
        expect(composerPanelHarness.composerDraftOwnerId).toBe(origin.draftOwnerId)
        expect(composerPanelHarness.workspaceChatTabId).toBe(origin.id)
        expect(handoffComposer).toBe(composer)
        if (savedFollowUpText !== null && !rejectSend) {
          fireEvent.change(handoffComposer, { target: { value: followUpText } })
          await waitFor(() => expect(getComposerDraft(createdChatId, 'agent-x')).toBe(followUpText))
          expect(getComposerDraftRevision(createdChatId, 'agent-x')).toBeGreaterThan(
            acceptedRevision
          )
          expect(getComposerDraft(null, 'agent-x', origin.draftOwnerId)).toBe(followUpText)
        }

        await act(async () => releaseLastActive())
        await stageStarted
        await waitFor(() => expect(realController.current?.activeChatId).toBe(createdChatId))
        if (_action === 'edit') {
          act(() =>
            realController.current?.handleAddComposerFiles(
              [new File(['later edit bytes'], 'later-edit.txt', { type: 'text/plain' })],
              acceptedText
            )
          )
          act(() =>
            realController.current?.handleAddComposerImageAttachments([
              {
                id: 'later-handoff-image',
                name: 'later-handoff.png',
                mimeType: 'image/png',
                dataBase64: 'AQID',
                sizeBytes: 3,
                previewDataUrl: 'data:image/png;base64,AQID',
              },
            ])
          )
          await waitFor(() =>
            expect(realController.current?.composerFileAttachments).toContainEqual(
              expect.objectContaining({ filename: 'later-edit.txt', status: 'ready' })
            )
          )
          await waitFor(() =>
            expect(realController.current?.composerImageAttachments).toContainEqual(
              expect.objectContaining({ id: 'later-handoff-image' })
            )
          )
          act(() =>
            realController.current?.handleAddComposerReferenceAttachments([
              {
                id: 'plugin:finance:revenue',
                type: 'plugin',
                namespace: 'finance',
                name: 'revenue',
                label: 'Revenue',
              },
            ])
          )
          expect(realController.current?.composerFileAttachments).toContainEqual(
            expect.objectContaining({ filename: firstStagedFile })
          )
        }
        if (savedFollowUpText !== null) {
          const savedComposer = screen.getByRole('textbox', { name: 'Agent message composer' })
          const beforeSavedEdit = getComposerDraftRevision(createdChatId, 'agent-x')
          fireEvent.change(savedComposer, { target: { value: savedFollowUpText } })
          await waitFor(() =>
            expect(getComposerDraft(createdChatId, 'agent-x')).toBe(savedFollowUpText)
          )
          expect(getComposerDraftRevision(createdChatId, 'agent-x')).toBeGreaterThan(
            beforeSavedEdit
          )
        }
        if (navigateAway) {
          const siblingChatId = 'sibling-saved-chat'
          await act(async () => {
            realController.current?.handleSelectChatAgent('agent-x', {
              chatId: siblingChatId,
              selectLatest: false,
            })
          })
          await waitFor(() => expect(realController.current?.activeChatId).toBe(siblingChatId))
          expect(realController.current?.composerFileAttachments).toEqual([])
          expect(realController.current?.composerImageAttachments).toEqual([])
          expect(realController.current?.composerReferenceAttachments).toEqual([])
        }
        expect(clerum.rpc.invokeHostMessage).not.toHaveBeenCalled()
        await act(async () => releaseStage())
        await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledOnce())
        expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[1]).toMatchObject({
          threadId: createdChatId,
          content: acceptedText,
        })
        if (navigateAway) {
          await waitFor(() => expect(realController.current?.agentSending).toBe(false))
          const selectionRead = clerum.chat.loadMessages.mock.calls.length
          await act(async () => {
            realController.current?.handleSelectChatAgent('agent-x', {
              chatId: createdChatId,
              selectLatest: false,
            })
          })
          await waitFor(() => expect(realController.current?.activeChatId).toBe(createdChatId))
          await settleSavedChatSelection(createdChatId, selectionRead)
        }
        if (_action === 'edit') {
          expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[1]?.attachments).toEqual([
            expect.objectContaining({ filename: firstStagedFile }),
          ])
          await waitFor(() => expect(realController.current?.agentSending).toBe(false))
          expect(realController.current?.composerAttachmentOwnerKey).toBe(
            JSON.stringify(['workspace-composer', origin.draftOwnerId])
          )
          expect(composerPanelHarness.composerDraftOwnerId).toBe(origin.draftOwnerId)
          expect(realController.current?.composerFileAttachments).toEqual([
            expect.objectContaining({ filename: 'later-edit.txt' }),
          ])
          expect(realController.current?.composerImageAttachments).toEqual([
            expect.objectContaining({ id: 'later-handoff-image' }),
          ])
          expect(realController.current?.composerReferenceAttachments).toEqual([
            expect.objectContaining({ id: 'plugin:finance:revenue' }),
          ])
          if (navigateAway && !rejectSend) {
            await act(async () => {
              realController.current?.handleSelectChatAgent('agent-x', {
                chatId: 'sibling-saved-chat',
                selectLatest: false,
              })
            })
            await waitFor(() =>
              expect(realController.current?.activeChatId).toBe('sibling-saved-chat')
            )
            expect(realController.current?.composerFileAttachments).toEqual([])
            expect(realController.current?.composerImageAttachments).toEqual([])
            expect(realController.current?.composerReferenceAttachments).toEqual([])
            const selectionRead = clerum.chat.loadMessages.mock.calls.length
            await act(async () => {
              realController.current?.handleSelectChatAgent('agent-x', {
                chatId: createdChatId,
                selectLatest: false,
              })
            })
            await waitFor(() => expect(realController.current?.activeChatId).toBe(createdChatId))
            await settleSavedChatSelection(createdChatId, selectionRead)
            expect(realController.current?.composerFileAttachments).toContainEqual(
              expect.objectContaining({ filename: 'later-edit.txt', status: 'ready' })
            )
          }
          if (!rejectSend) {
            act(() =>
              realController.current?.handleRemoveComposerImageAttachment('later-handoff-image')
            )
            const savedComposer = screen.getByRole('textbox', { name: 'Agent message composer' })
            fireEvent.change(savedComposer, { target: { value: 'send the newer file' } })
            if (navigateAway) {
              let releaseSecondStage!: () => void
              const heldSecondStage = new Promise<void>(resolve => {
                releaseSecondStage = resolve
              })
              let signalSecondStage!: () => void
              const secondStageStarted = new Promise<void>(resolve => {
                signalSecondStage = resolve
              })
              clerum.chat.upsertMessages.mockImplementationOnce(async (...args) => {
                signalSecondStage()
                await heldSecondStage
                return persistMessages(...args)
              })
              let releaseSecondResponse!: () => void
              const heldSecondResponse = new Promise<void>(resolve => {
                releaseSecondResponse = resolve
              })
              releaseSecondSendWork = releaseSecondResponse
              let signalSecondResponse!: () => void
              const secondResponseStarted = new Promise<void>(resolve => {
                signalSecondResponse = resolve
              })
              const secondSendFailure = rejectSecondSend
                ? await ipcHttpError('rpc:invokeHostMessage', 401, 'Unauthorized', {
                    error: 'expired',
                  })
                : null
              clerum.rpc.invokeHostMessage.mockImplementationOnce(
                async (_agent, request: HostMessageRequest) => {
                  signalSecondResponse()
                  await heldSecondResponse
                  if (secondSendFailure) throw secondSendFailure
                  return {
                    response: 'sent reply',
                    acceptedAttachmentIds:
                      request.attachments?.map(attachment => attachment.id) ?? [],
                  }
                }
              )
              expect(realController.current?.agentSending).toBe(false)
              expect(
                (screen.getByRole('button', { name: 'Send message' }) as HTMLButtonElement).disabled
              ).toBe(false)
              releaseSecondSendWork = releaseSecondStage
              fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
              await secondStageStarted
              act(() =>
                realController.current?.handleAddComposerFiles(
                  [
                    new File(['added during second send'], 'after-return.txt', {
                      type: 'text/plain',
                    }),
                  ],
                  'send the newer file'
                )
              )
              await waitFor(() =>
                expect(realController.current?.composerFileAttachments).toContainEqual(
                  expect.objectContaining({ filename: 'after-return.txt', status: 'ready' })
                )
              )
              await act(async () => releaseSecondStage())
              await secondResponseStarted
              expect(realController.current?.composerFileAttachments).toContainEqual(
                expect.objectContaining({ filename: 'after-return.txt', status: 'ready' })
              )
              await act(async () => releaseSecondResponse())
              await waitFor(() => expect(realController.current?.agentSending).toBe(false))
              await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(2))
              await waitFor(() => expect(realController.current?.agentSending).toBe(false))
              expect(clerum.chat.create).toHaveBeenCalledOnce()
              expect(clerum.rpc.invokeHostMessage.mock.calls[1]?.[1]?.threadId).toBe(createdChatId)
              expect(realController.current?.composerAttachmentOwnerKey).toBe(
                JSON.stringify(['workspace-composer', origin.draftOwnerId])
              )
              expect(realController.current?.composerFileAttachments).toContainEqual(
                expect.objectContaining({ filename: 'after-return.txt', status: 'ready' })
              )
              if (rejectSecondSend) {
                const retryButton = await screen.findByRole('button', { name: 'Retry last send' })
                fireEvent.click(retryButton)
                await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(3))
                await waitFor(() => expect(realController.current?.agentSending).toBe(false))
                expect(clerum.chat.create).toHaveBeenCalledOnce()
                expect(clerum.rpc.invokeHostMessage.mock.calls[2]?.[1]?.threadId).toBe(
                  createdChatId
                )
                expect(clerum.rpc.invokeHostMessage.mock.calls[2]?.[1]?.attachments).toEqual(
                  expect.arrayContaining([
                    expect.objectContaining({ kind: 'file', filename: 'later-edit.txt' }),
                  ])
                )
                expect(realController.current?.composerAttachmentOwnerKey).toBe(
                  JSON.stringify(['workspace-composer', origin.draftOwnerId])
                )
                expect(realController.current?.composerFileAttachments).toContainEqual(
                  expect.objectContaining({ filename: 'after-return.txt', status: 'ready' })
                )
              } else {
                fireEvent.change(screen.getByRole('textbox', { name: 'Agent message composer' }), {
                  target: { value: 'send the after-return file' },
                })
                fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
                await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(3))
                await waitFor(() => expect(realController.current?.agentSending).toBe(false))
                expect(clerum.chat.create).toHaveBeenCalledOnce()
                expect(clerum.rpc.invokeHostMessage.mock.calls[2]?.[1]?.threadId).toBe(
                  createdChatId
                )
                expect(clerum.rpc.invokeHostMessage.mock.calls[2]?.[1]?.attachments).toEqual(
                  expect.arrayContaining([
                    expect.objectContaining({ kind: 'file', filename: 'after-return.txt' }),
                  ])
                )
                expect(getComposerDraft(createdChatId, 'agent-x')).toBe('')
              }
            } else {
              await act(async () =>
                realController.current?.handleSendAgentMessage('send the newer file')
              )
              await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(2))
            }
            expect(clerum.rpc.invokeHostMessage.mock.calls[1]?.[1]?.attachments).toEqual(
              expect.arrayContaining([
                expect.objectContaining({ kind: 'file', filename: 'later-edit.txt' }),
              ])
            )
          }
        }
        if (rejectSend) {
          await waitFor(() => expect(clerum.chat.removeMessages).toHaveBeenCalledOnce())
          if (savedFollowUpText !== null) {
            await waitFor(() =>
              expect(realController.current?.failedAgentSend?.content).toBe(acceptedText)
            )
          }
        }
        await waitFor(() =>
          expect(
            (screen.getByRole('textbox', { name: 'Agent message composer' }) as HTMLTextAreaElement)
              .value
          ).toBe(
            _action === 'edit' && (!rejectSend || navigateAway)
              ? ''
              : (savedFollowUpText ?? acceptedText)
          )
        )
      } finally {
        releaseSecondSendWork()
        await act(async () => releaseLastActive())
        await act(async () => releaseStage())
        queryClient.clear()
      }
    }
  )

  it.each([
    ['A to B', ['agent-y']],
    ['A to B to A', ['agent-y', 'agent-x']],
  ] as const)(
    'sends to the captured agent and consumes the unchanged draft after destination changes %s',
    async (_label, destinations) => {
      composerPanelHarness.useRealComposerPanel = true
      const existingBridge = window.clerum
      const { clerum } = installAppControllerClerum({ agentNames: ['agent-x', 'agent-y'] })
      Object.assign(clerum, {
        shortcuts: existingBridge.shortcuts,
        app: existingBridge.app,
        gfs: existingBridge.gfs,
        sandboxUi: existingBridge.sandboxUi,
      })
      const actual =
        await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
      const realController: { current: AppController | null } = { current: null }
      vi.mocked(useAppController).mockImplementation(() => {
        realController.current = actual.useAppController()
        composerPanelHarness.controller = realController.current as unknown as Record<
          string,
          unknown
        >
        return realController.current
      })
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      render(
        <QueryClientProvider client={queryClient}>
          <AgentTaskTrackerProvider>
            <App />
          </AgentTaskTrackerProvider>
        </QueryClientProvider>
      )

      await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
      await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
      await act(async () => {
        realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
      })
      const origin = activeWorkspaceTab(realController.current!.workspaceTabs)
      if (origin?.kind !== 'chat' || origin.chat?.chatId !== null || !origin.draftOwnerId) {
        throw new Error('The App did not create an owned blank chat')
      }

      const createChat = clerum.chat.create.getMockImplementation()
      if (!createChat) throw new Error('Expected the real ChatStore create producer')
      let releaseCreate!: () => void
      const heldCreate = new Promise<void>(resolve => {
        releaseCreate = resolve
      })
      let createdChat!: Awaited<ReturnType<typeof clerum.chat.create>>
      let signalCreated!: () => void
      const createCompleted = new Promise<void>(resolve => {
        signalCreated = resolve
      })
      clerum.chat.create.mockImplementation(async (agentRef, chatId) => {
        const meta = await createChat(agentRef, chatId)
        createdChat = meta
        signalCreated()
        await heldCreate
        return meta
      })
      clerum.rpc.invokeHostMessage.mockResolvedValue({ response: 'sent reply' })
      const acceptedText = 'accepted before destination changes'
      const composer = screen.getByRole('textbox', { name: 'Agent message composer' })
      fireEvent.change(composer, { target: { value: acceptedText } })
      fireEvent.keyDown(composer, { key: 'Enter', code: 'Enter' })
      await createCompleted

      try {
        for (const destination of destinations) {
          act(() =>
            realController.current?.handleSelectChatAgent(destination, { selectLatest: false })
          )
          await waitFor(() => expect(realController.current?.selectedAgent).toBe(destination))
          expect(activeWorkspaceTab(realController.current!.workspaceTabs)?.draftOwnerId).toBe(
            origin.draftOwnerId
          )
        }

        const finalDestination = destinations.at(-1)!
        await act(async () => releaseCreate())
        await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledOnce())
        expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[0]).toBe('agent-x')
        expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[1]).toMatchObject({
          threadId: createdChat.id,
          content: acceptedText,
        })
        expect(realController.current?.activeChatId).toBeNull()
        expect(getComposerDraft(null, finalDestination, origin.draftOwnerId)).toBe('')
      } finally {
        releaseCreate()
        queryClient.clear()
      }
    }
  )

  it('keeps the accepted send bound after the same blank is reselected during creation', async () => {
    composerPanelHarness.useRealComposerPanel = true
    const existingBridge = window.clerum
    const { clerum } = installAppControllerClerum({ agentNames: ['agent-x'] })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: existingBridge.sandboxUi,
    })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      composerPanelHarness.controller = realController.current as unknown as Record<string, unknown>
      return realController.current
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    await act(async () => {
      realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
    })
    const origin = activeWorkspaceTab(realController.current!.workspaceTabs)
    if (origin?.kind !== 'chat' || origin.chat?.chatId !== null || !origin.draftOwnerId) {
      throw new Error('The App did not create an owned blank chat')
    }

    const createChat = clerum.chat.create.getMockImplementation()
    if (!createChat) throw new Error('Expected the real ChatStore create producer')
    let releaseCreate!: () => void
    const heldCreate = new Promise<void>(resolve => {
      releaseCreate = resolve
    })
    let createdChat!: Awaited<ReturnType<typeof clerum.chat.create>>
    let signalCreated!: () => void
    const createCompleted = new Promise<void>(resolve => {
      signalCreated = resolve
    })
    clerum.chat.create.mockImplementation(async (agentRef, chatId) => {
      const meta = await createChat(agentRef, chatId)
      createdChat = meta
      signalCreated()
      await heldCreate
      return meta
    })
    clerum.rpc.invokeHostMessage.mockResolvedValue({ response: 'sent reply' })
    const acceptedText = 'accepted before same-agent reselect'
    const composer = screen.getByRole('textbox', { name: 'Agent message composer' })
    fireEvent.change(composer, { target: { value: acceptedText } })
    fireEvent.keyDown(composer, { key: 'Enter', code: 'Enter' })
    await createCompleted

    try {
      act(() => realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false }))
      await waitFor(() => expect(realController.current?.activeChatId).toBeNull())

      await act(async () => releaseCreate())
      await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledOnce())
      expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[0]).toBe('agent-x')
      expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[1]).toMatchObject({
        threadId: createdChat.id,
        content: acceptedText,
      })
      expect(realController.current?.activeChatId).toBeNull()
      expect(getComposerDraft(null, 'agent-x', origin.draftOwnerId)).toBe('')
    } finally {
      releaseCreate()
      queryClient.clear()
    }
  })

  it('does not promote a held send after production navigation leaves and returns to Chat', async () => {
    composerPanelHarness.useRealComposerPanel = true
    const existingBridge = window.clerum
    const { clerum } = installAppControllerClerum({ agentNames: ['agent-x'] })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: existingBridge.sandboxUi,
    })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      composerPanelHarness.controller = realController.current as unknown as Record<string, unknown>
      return realController.current
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    await act(async () => {
      realController.current?.handleSelectChatAgent('agent-x', { selectLatest: false })
    })
    const originBlank = activeWorkspaceTab(realController.current!.workspaceTabs)
    if (originBlank?.kind !== 'chat' || originBlank.chat?.chatId !== null) {
      throw new Error('The production App did not create the originating blank chat')
    }
    const originOwnerId = originBlank.draftOwnerId
    if (!originOwnerId) throw new Error('The originating blank chat has no birth owner')

    const createChat = clerum.chat.create.getMockImplementation()
    if (!createChat) throw new Error('Expected the real ChatStore create producer')
    let releaseCreate!: () => void
    const heldCreate = new Promise<void>(resolve => {
      releaseCreate = resolve
    })
    let createdChat!: Awaited<ReturnType<typeof clerum.chat.create>>
    let signalCreated!: () => void
    const createCompleted = new Promise<void>(resolve => {
      signalCreated = resolve
    })
    clerum.chat.create.mockImplementation(async (agentRef, chatId) => {
      const meta = await createChat(agentRef, chatId)
      createdChat = meta
      signalCreated()
      await heldCreate
      return meta
    })
    clerum.rpc.invokeHostMessage.mockResolvedValue({ response: 'sent reply' })
    const composer = screen.getByRole('textbox', { name: 'Agent message composer' })
    const acceptedText = 'accepted before route focus changes'
    fireEvent.change(composer, { target: { value: acceptedText } })
    fireEvent.keyDown(composer, { key: 'Enter', code: 'Enter' })
    await createCompleted

    try {
      act(() => realController.current?.handleNavSelect(DESKTOP_ROUTES.agents))
      await waitFor(() => expect(realController.current?.navItem).toBe(DESKTOP_ROUTES.agents))
      act(() => realController.current?.handleNavSelect(DESKTOP_ROUTES.chat))
      await waitFor(() => expect(realController.current?.navItem).toBe(DESKTOP_ROUTES.chat))

      await act(async () => releaseCreate())
      await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledOnce())
      expect(realController.current?.activeChatId).toBeNull()
      expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[0]).toBe('agent-x')
      expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[1]).toMatchObject({
        threadId: createdChat.id,
        content: acceptedText,
      })
      expect(getComposerDraft(null, 'agent-x', originOwnerId)).toBe('')
      expect(getComposerDraftRevision(createdChat.id, 'agent-x')).toBe(0)
    } finally {
      releaseCreate()
      queryClient.clear()
    }
  })

  it('closes the active embed before switching teams for a failed cross-team handoff', async () => {
    let viewLiveAtSwitch: unknown = 'not switched'
    const ensureTeamContext = vi.fn(async (): Promise<boolean> => {
      if (viewLiveAtSwitch === 'not switched') viewLiveAtSwitch = main.live()
      return true
    })
    currentController = makeController({
      initialExperienceLoading: false,
      navItem: DESKTOP_ROUTES.apps,
      handleEnsureTeamContext: ensureTeamContext,
    })
    render(<App />)
    await waitFor(() => expect(sandboxUiPageHarness.props).not.toBeNull())

    await launchLiveApp({ appRef: 'ns/current', label: 'Current App', defaultPath: '/' })
    await waitForMounted()
    await waitFor(() => expect(emitDeepLink).not.toBeNull())

    act(() => {
      emitDeepLink?.({ id: 1, appRef: 'ns/missing', teamId: 'team-b' })
    })
    await confirmPendingAppLink()

    await waitFor(() => expect(acknowledgeDeepLink).toHaveBeenCalledWith(1))
    expect(closeSandboxUi).toHaveBeenCalledOnce()
    expect(closeSandboxUi).toHaveBeenCalledWith({ launchId: main.openCall(0).launchId })
    // The team switch waited for main to release the view, not just for the close.
    expect(viewLiveAtSwitch).toBeNull()
    expect(closeSandboxUi.mock.invocationCallOrder[0]).toBeLessThan(
      ensureTeamContext.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
    )
  })

  it('releases a starting origin embed before continuing a cross-team app link', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let liveTeamId = 'team-a'
    const ensureTeamContext = vi.fn(async ({ teamId }: { teamId?: string }) => {
      if (!teamId || teamId === liveTeamId) return false
      liveTeamId = teamId
      return true
    })
    currentController = makeController({
      initialExperienceLoading: false,
      handleEnsureTeamContext: ensureTeamContext,
      getCurrentTeamId: () => liveTeamId,
    })
    listApps.mockImplementation(async () => ({
      apps: liveTeamId === 'team-a' ? [READY_APP] : [READY_APP_B],
    }))
    render(<App />)
    await waitFor(() => expect(emitDeepLink).not.toBeNull())

    const heldOriginOpen = main.holdNextOpen()
    await launchLiveApp()
    await waitForAppOpen()
    await waitFor(() => expect(embedPhase()).toBe('opening'))
    const originLaunchId = main.openCall(0).launchId

    act(() => {
      emitDeepLink?.({ id: 1, appRef: READY_APP_B.appRef, teamId: 'team-b' })
    })
    await confirmPendingAppLink()
    await waitFor(() => expect(closeSandboxUi).toHaveBeenCalledWith({ launchId: originLaunchId }))

    // Main owns the pending open. Releasing it through its real event path must
    // settle the old embed owner before the cross-team target can mount.
    await act(async () => heldOriginOpen().resolve())
    await waitFor(() => expect(acknowledgeDeepLink).toHaveBeenCalledWith(1))
    await waitFor(() => expect(embedPhase()).toBe('mounted'))
    expect(ensureTeamContext).toHaveBeenCalledWith({
      teamId: 'team-b',
      announce: true,
      navigationIntentSequence: 1,
    })
    expect(main.live()?.appRef).toBe(READY_APP_B.appRef)
    expect(main.openCall(1).launchId).not.toBe(originLaunchId)
    expect(main.reported('sandboxUi:released')).toContainEqual(
      expect.objectContaining({ launchId: originLaunchId })
    )
  })

  it('keeps the target team during cross-team starting app retries', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let liveTeamId = 'team-a'
    const ensureTeamContext = vi.fn(async ({ teamId }: { teamId?: string }) => {
      if (!teamId || teamId === liveTeamId) return false
      liveTeamId = teamId
      return true
    })
    currentController = makeController({
      initialExperienceLoading: false,
      handleEnsureTeamContext: ensureTeamContext,
      getCurrentTeamId: () => liveTeamId,
    })
    let ready = false
    listApps.mockImplementation(async () => ({
      apps: [
        {
          appRef: 'ns/app',
          title: 'Linked App',
          defaultPath: '/',
          ready,
          phase: ready ? 'active' : 'deploying',
        },
      ],
    }))
    render(<App />)
    await waitFor(() => expect(emitDeepLink).not.toBeNull())
    listApps.mockClear()

    act(() => {
      emitDeepLink?.({ id: 1, appRef: 'ns/app', teamId: 'team-b' })
    })
    await confirmPendingAppLink()

    await waitFor(() => {
      expect(currentController.pushToast).toHaveBeenCalledWith(
        'Linked App is still starting up. This link will retry shortly.',
        'info'
      )
    })
    expect(liveTeamId).toBe('team-b')
    expect(listApps).toHaveBeenCalledTimes(1)
    expect(ensureTeamContext).toHaveBeenCalledOnce()
    expect(ensureTeamContext).toHaveBeenCalledWith({
      teamId: 'team-b',
      announce: true,
      navigationIntentSequence: 1,
    })

    await act(async () => {
      vi.advanceTimersByTime(1_000)
      await Promise.resolve()
    })
    await waitFor(() => expect(currentController.pushToast).toHaveBeenCalledTimes(2))
    expect(liveTeamId).toBe('team-b')
    expect(listApps).toHaveBeenCalledTimes(2)
    expect(ensureTeamContext).toHaveBeenCalledOnce()

    ready = true
    await act(async () => {
      vi.advanceTimersByTime(2_000)
      await Promise.resolve()
    })
    await waitForAppOpen()

    await waitFor(() => expect(acknowledgeDeepLink).toHaveBeenCalledWith(1))
    expect(liveTeamId).toBe('team-b')
    expect(ensureTeamContext).toHaveBeenCalledOnce()
    expect(listApps).toHaveBeenCalledTimes(3)
  })

  it('retries a failed cross-team native mount without treating its own restore as a user switch', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let liveTeamId = 'team-a'
    const ensureTeamContext = vi.fn(async ({ teamId }: { teamId?: string }) => {
      if (!teamId || teamId === liveTeamId) return false
      liveTeamId = teamId
      return true
    })
    currentController = makeController({
      initialExperienceLoading: false,
      handleEnsureTeamContext: ensureTeamContext,
      getCurrentTeamId: () => liveTeamId,
    })
    currentController.handleSelectChatAgent('alpha', {
      chatId: 'origin-chat',
      title: 'Origin conversation',
    })
    currentController.openFilesSection('gfs://main/0123456789abcdef0123456789abcdef')
    listApps.mockResolvedValue({
      apps: [
        {
          appRef: 'ns/app',
          title: 'Linked App',
          defaultPath: '/',
          ready: true,
          phase: 'active',
        },
      ],
    })
    render(<App />)
    await waitFor(() => expect(emitDeepLink).not.toBeNull())
    const originWorkspace = currentController.workspaceTabs
    const originAgent = currentController.selectedAgent
    const intentBeforeConfirmation = currentController.navigationIntentSequence

    act(() => {
      emitDeepLink?.({ id: 1, appRef: 'ns/app', teamId: 'team-b' })
    })
    main.failNextOpen(new Error('native mount failed'))
    await confirmPendingAppLink()
    await waitForAppOpen()

    await waitFor(() => {
      expect(currentController.pushToast).toHaveBeenCalledWith('native mount failed', 'error')
    })
    expect(liveTeamId).toBe('team-a')
    expect(currentController.workspaceTabs).toEqual(originWorkspace)
    expect(currentController.selectedAgent).toBe(originAgent)
    expect(ensureTeamContext).toHaveBeenNthCalledWith(1, {
      teamId: 'team-b',
      announce: true,
      navigationIntentSequence: intentBeforeConfirmation + 1,
    })
    expect(ensureTeamContext).toHaveBeenNthCalledWith(2, {
      teamId: 'team-a',
      announce: true,
      navigationIntentSequence: intentBeforeConfirmation + 1,
    })
    expect(acknowledgeDeepLink).not.toHaveBeenCalled()

    await act(async () => {
      vi.advanceTimersByTime(1_000)
      await Promise.resolve()
    })
    await waitForAppOpen(2)

    await waitFor(() => expect(acknowledgeDeepLink).toHaveBeenCalledWith(1))
    expect(acknowledgeDeepLink).toHaveBeenCalledTimes(1)
    expect(liveTeamId).toBe('team-b')
    expect(currentController.workspaceTabs).not.toEqual(originWorkspace)
    expect(ensureTeamContext).toHaveBeenCalledTimes(3)
    expect(ensureTeamContext).toHaveBeenNthCalledWith(3, {
      teamId: 'team-b',
      announce: true,
      navigationIntentSequence: intentBeforeConfirmation + 2,
    })
    expect(currentController.pushToast).not.toHaveBeenCalledWith(
      expect.stringContaining('you switched teams'),
      'error'
    )
  })

  it('does not override a manual team switch during a failed cross-team native-mount retry', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let liveTeamId = 'team-a'
    const ensureTeamContext = vi.fn(async ({ teamId }: { teamId?: string }) => {
      if (!teamId || teamId === liveTeamId) return false
      liveTeamId = teamId
      return true
    })
    currentController = makeController({
      initialExperienceLoading: false,
      handleEnsureTeamContext: ensureTeamContext,
      getCurrentTeamId: () => liveTeamId,
    })
    listApps.mockResolvedValue({
      apps: [
        {
          appRef: 'ns/app',
          title: 'Linked App',
          defaultPath: '/',
          ready: true,
          phase: 'active',
        },
      ],
    })
    render(<App />)
    await waitFor(() => expect(emitDeepLink).not.toBeNull())

    act(() => {
      emitDeepLink?.({ id: 1, appRef: 'ns/app', teamId: 'team-b' })
    })
    main.failNextOpen(new Error('native mount failed'))
    await confirmPendingAppLink()
    await waitForAppOpen()

    await waitFor(() => {
      expect(currentController.pushToast).toHaveBeenCalledWith('native mount failed', 'error')
    })
    expect(liveTeamId).toBe('team-a')
    expect(ensureTeamContext).toHaveBeenCalledTimes(2)

    const workspaceBeforeManualSwitch = currentController.workspaceTabs
    liveTeamId = 'team-c'
    await act(async () => {
      vi.advanceTimersByTime(1_000)
      await Promise.resolve()
    })

    await waitFor(() => expect(currentController.pushToast).toHaveBeenCalledTimes(2))
    const nativeMountFailures = vi
      .mocked(currentController.pushToast)
      .mock.calls.filter(([message, tone]) => message === 'native mount failed' && tone === 'error')
    expect(nativeMountFailures).toHaveLength(1)
    expect(currentController.pushToast).toHaveBeenCalledWith(
      expect.stringContaining('you switched teams'),
      'error'
    )
    expect(confirmDialogHarness.props?.title).toBe('App link could not be opened')
    expect(liveTeamId).toBe('team-c')
    expect(ensureTeamContext).toHaveBeenCalledTimes(2)
    // The link restored its captured origin before the user's newer team
    // selection. The retry must leave that newer selection in control.
    expect(currentController.workspaceTabs).toEqual(workspaceBeforeManualSwitch)
    expect(currentController.navItem).toBe(DESKTOP_ROUTES.chat)
    expect(acknowledgeDeepLink).not.toHaveBeenCalled()

    await act(async () => {
      vi.advanceTimersByTime(60_000)
      await Promise.resolve()
    })
    expect(liveTeamId).toBe('team-c')
    expect(ensureTeamContext).toHaveBeenCalledTimes(2)
    expect(acknowledgeDeepLink).not.toHaveBeenCalled()
  })

  it('preserves newer explicit navigation when a cross-team app mount fails', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let liveTeamId = 'team-a'
    const ensureTeamContext = vi.fn(async ({ teamId }: { teamId?: string }) => {
      if (!teamId || teamId === liveTeamId) return false
      liveTeamId = teamId
      return true
    })
    currentController = makeController({
      initialExperienceLoading: false,
      handleEnsureTeamContext: ensureTeamContext,
      getCurrentTeamId: () => liveTeamId,
    })
    listApps.mockResolvedValue({ apps: [READY_APP, READY_APP_B] })
    render(<App />)
    await launchAppFromSidebar('ns/app-b')
    getSandboxUiLocation.mockResolvedValue({ appRef: 'ns/app-b', routePath: '/origin/live' })
    await waitFor(() => expect(emitDeepLink).not.toBeNull())

    const heldTargetOpen = main.holdNextOpen()
    act(() => {
      emitDeepLink?.({ id: 1, appRef: 'ns/app', teamId: 'team-b' })
    })
    await confirmPendingAppLink()
    await waitForAppOpen(2)
    act(() => {
      sidebarHarness.props?.onSelect?.(DESKTOP_ROUTES.settings)
    })
    await act(async () => heldTargetOpen().reject(new Error('native mount failed')))

    await waitFor(() => expect(acknowledgeDeepLink).toHaveBeenCalledWith(1))
    expect(liveTeamId).toBe('team-b')
    expect(currentController.navItem).toBe(DESKTOP_ROUTES.settings)
    expect(currentController.workspaceTabs.tabs.some(tab => tab.kind === 'settings')).toBe(true)
    expect(main.live()).toBeNull()
    expect(ensureTeamContext).toHaveBeenCalledTimes(1)

    await act(async () => {
      vi.advanceTimersByTime(1_000)
      await Promise.resolve()
    })
    await waitFor(() => expect(acknowledgeDeepLink).toHaveBeenCalledWith(1))
    expect(acknowledgeDeepLink).toHaveBeenCalledOnce()
    expect(liveTeamId).toBe('team-b')
    expect(currentController.navItem).toBe(DESKTOP_ROUTES.settings)
    expect(ensureTeamContext).toHaveBeenCalledTimes(1)
  })

  it('keeps a real newer workspace tab selected when an older app-link catalog request fails', async () => {
    const existingBridge = window.clerum
    let activeTeamId = 'team-a'
    const { clerum } = installAppControllerClerum({
      me: { teamId: 'team-a', teamName: 'Team A' },
      teamDirectory: { items: [], currentTeamId: 'team-a' },
    })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: existingBridge.sandboxUi,
    })
    Object.assign(window.clerum.team, {
      switch: vi.fn(async (teamId: string) => {
        activeTeamId = teamId
        return {
          authenticated: true,
          me: {
            ...HARNESS_ME,
            teamId,
            teamName: teamId === 'team-a' ? 'Team A' : 'Team B',
          },
        }
      }),
    })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    const restoreRequests: number[] = []
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      const restoreWorkspaceNavigation = realController.current.restoreWorkspaceNavigation
      realController.current.restoreWorkspaceNavigation = (snapshot, expectedIntentSequence) => {
        restoreRequests.push(expectedIntentSequence)
        return restoreWorkspaceNavigation(snapshot, expectedIntentSequence)
      }
      return realController.current
    })
    const queue = new SandboxUiDeepLinkQueue()
    acknowledgeDeepLink.mockImplementation(async id => queue.acknowledge(id))
    let rejectTargetApps!: (error: Error) => void
    const pendingTargetApps = new Promise<{ apps: (typeof READY_APP)[] }>((_, reject) => {
      rejectTargetApps = reject
    })
    let targetTeamAppListCalls = 0
    listApps.mockImplementation(async () => {
      if (activeTeamId === 'team-b') {
        targetTeamAppListCalls += 1
        return pendingTargetApps
      }
      return { apps: [READY_APP] }
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    await waitFor(() => expect(emitDeepLink).not.toBeNull())

    const target = parseSandboxUiDeepLink(
      buildSandboxUiDeepLink({ recipeNs: 'ns', recipeName: 'app', teamId: 'team-b' })
    )
    if (!target) throw new Error('The production app-link parser rejected the fixture URL')
    const link = queue.enqueue(target)
    act(() => emitDeepLink?.(link))
    await confirmPendingAppLink()
    await waitFor(() => expect(realController.current?.currentTeamId).toBe('team-b'))
    await waitFor(() => expect(targetTeamAppListCalls).toBeGreaterThan(0))

    act(() => realController.current?.handleNavSelect(DESKTOP_ROUTES.settings))
    expect(realController.current?.navItem).toBe(DESKTOP_ROUTES.settings)
    await act(async () => rejectTargetApps(new Error('target catalog request failed')))

    await waitFor(() => expect(acknowledgeDeepLink).toHaveBeenCalledWith(link.id))
    expect(realController.current?.currentTeamId).toBe('team-b')
    expect(realController.current?.navItem).toBe(DESKTOP_ROUTES.settings)
    expect(activeWorkspaceTab(realController.current!.workspaceTabs)?.kind).toBe('settings')
    expect(restoreRequests).toEqual([])
    expect(openSandboxUi).not.toHaveBeenCalled()
    expect(main.live()).toBeNull()
  })

  // ── the route an app tab is left on, and deep links left before mounting ──

  const READY_APP = {
    appRef: 'ns/app',
    title: 'Linked App',
    defaultPath: '/',
    ready: true,
    phase: 'active',
  }

  const READY_APP_B = {
    ...READY_APP,
    appRef: 'ns/app-b',
    title: 'Second linked app',
  }

  const appTabs = () => currentController.workspaceTabs.tabs.filter(tab => tab.kind === 'app')

  // Launch an app straight through the sidebar (`onOpenSandboxUiApp`), the same
  // path the real app-picker uses — no deep-link confirm ceremony.
  async function launchAppFromSidebar(appRef = 'ns/app'): Promise<void> {
    const app = await waitFor(() => {
      const available = sidebarHarness.props?.availableSandboxUiApps?.find(a => a.appRef === appRef)
      if (!available) throw new Error(`${appRef} was not available to the sidebar`)
      return available
    })
    const opens = openSandboxUi.mock.calls.length
    await act(async () => {
      sidebarHarness.props?.onOpenSandboxUiApp?.(app)
      await Promise.resolve()
    })
    await waitFor(() => expect(openSandboxUi).toHaveBeenCalledTimes(opens + 1), {
      timeout: 5_000,
    })
    await waitFor(() => expect(embedPhase()).toBe('mounted'), { timeout: 5_000 })
  }

  async function selectTab(index: 0 | 1 | 2): Promise<void> {
    await waitFor(() => expect(emitCommand).not.toBeNull())
    await act(async () => {
      emitCommand?.(`tabs.select${index + 1}` as DesktopCommandId)
      await new Promise(resolve => window.setTimeout(resolve, 0))
    })
  }

  it('restores the route an app tab was left on when it is reactivated', async () => {
    currentController = makeController({ initialExperienceLoading: false })
    listApps.mockResolvedValue({ apps: [READY_APP] })
    render(<App />)
    await launchAppFromSidebar()
    // Launched at the default route.
    expect(main.openCall(0).routePath).toBeUndefined()

    main.navigate('/tickets/42')
    await selectTab(0)
    await waitFor(() => expect(appTabs()[0]?.app?.savedRoutePath).toBe('/tickets/42'))
    expect(closeSandboxUi).toHaveBeenCalledTimes(1)

    await selectTab(1)
    await waitFor(() => expect(openSandboxUi).toHaveBeenCalledTimes(2))
    expect(main.openCall(1).routePath).toBe('/tickets/42')
  })

  it('preserves the live app route when an unavailable cross-team link restores the origin workspace', async () => {
    currentController = makeController({
      initialExperienceLoading: false,
      selectedAgent: 'alpha',
      selectedAgentRoute: 'mcp-servers',
    } as Partial<AppController>)
    listApps.mockImplementation(async () =>
      currentController.getCurrentTeamId() === 'team-a' ? { apps: [READY_APP] } : { apps: [] }
    )
    render(<App />)
    await launchAppFromSidebar()

    const originWorkspace = currentController.workspaceTabs
    const appTab = activeWorkspaceTab(originWorkspace)
    expect(appTab?.kind).toBe('app')
    if (appTab?.kind !== 'app') throw new Error('The app picker did not create an app tab')

    // The embed reports this current route as it is closed for the cross-team
    // handoff. App persists it through the real workspace tab producer.
    getSandboxUiLocation.mockResolvedValue({ appRef: 'ns/app', routePath: '/tickets/live' })
    main.navigate('/tickets/live')
    closeSandboxUi.mockClear()
    act(() => emitDeepLink?.({ id: 1, appRef: 'ns/missing', teamId: 'team-b' }))
    await confirmPendingAppLink()

    await waitFor(() => expect(acknowledgeDeepLink).toHaveBeenCalledWith(1))
    expect(closeSandboxUi).toHaveBeenCalledOnce()
    const expectedWorkspace = setAppTabSavedRoutePath(originWorkspace, appTab.id, '/tickets/live')
    expect(currentController.workspaceTabs).toEqual(expectedWorkspace)
    expect(currentController.workspaceTabs.activeTabId).toBe(appTab.id)
    await waitFor(() => expect(openSandboxUi).toHaveBeenCalledTimes(2))
    await waitForMounted()
    expect(main.live()?.appRef).toBe(appTab.app?.appRef)
    expect(main.live()?.routePath).toBe('/tickets/live')
    expect(currentController.selectedAgent).toBe('alpha')
    expect(currentController.selectedAgentRoute).toBe('mcp-servers')
    expect(currentController.handleEnsureTeamContext).toHaveBeenNthCalledWith(2, {
      teamId: 'team-a',
      announce: true,
      navigationIntentSequence: 1,
    })
  })

  it('does not restore or relaunch an origin app when team rollback fails', async () => {
    let liveTeamId = 'team-a'
    const existingBridge = window.clerum
    const { clerum } = installAppControllerClerum({
      me: { teamId: 'team-a', teamName: 'Team A' },
      teamDirectory: { items: [], currentTeamId: 'team-a' },
    })
    Object.assign(clerum, {
      shortcuts: existingBridge.shortcuts,
      app: existingBridge.app,
      gfs: existingBridge.gfs,
      sandboxUi: existingBridge.sandboxUi,
    })
    const switchTeam = vi.fn(async (teamId: string) => {
      if (teamId === 'team-a' && liveTeamId === 'team-b') {
        throw new Error('origin team is unavailable')
      }
      liveTeamId = teamId
      return {
        authenticated: true,
        me: {
          ...HARNESS_ME,
          teamId,
          teamName: teamId === 'team-a' ? 'Team A' : 'Team B',
        },
      }
    })
    Object.assign(window.clerum.team, { switch: switchTeam })
    const actual =
      await vi.importActual<typeof import('@hooks/useAppController')>('@hooks/useAppController')
    const realController: { current: AppController | null } = { current: null }
    vi.mocked(useAppController).mockImplementation(() => {
      realController.current = actual.useAppController()
      return realController.current
    })
    listApps.mockImplementation(async () =>
      liveTeamId === 'team-a' ? { apps: [READY_APP] } : { apps: [] }
    )
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTaskTrackerProvider>
          <App />
        </AgentTaskTrackerProvider>
      </QueryClientProvider>
    )
    await waitFor(() => expect(realController.current?.isAuthenticated).toBe(true))
    await waitFor(() => expect(realController.current?.initialExperienceLoading).toBe(false))
    await launchAppFromSidebar()
    const originWorkspace = realController.current!.workspaceTabs
    expect(activeWorkspaceTab(originWorkspace)?.kind).toBe('app')
    expect(main.live()?.appRef).toBe('ns/app')

    act(() => emitDeepLink?.({ id: 1, appRef: 'ns/missing', teamId: 'team-b' }))
    await confirmPendingAppLink()
    await waitFor(() => expect(acknowledgeDeepLink).toHaveBeenCalledWith(1))

    expect.soft(liveTeamId).toBe('team-b')
    expect.soft(realController.current?.currentTeamId).toBe('team-b')
    expect
      .soft(sidebarHarness.props?.availableSandboxUiApps)
      .not.toContainEqual(expect.objectContaining({ appRef: 'ns/app' }))
    expect.soft(openSandboxUi).toHaveBeenCalledTimes(1)
    expect.soft(main.live()).toBeNull()
  })

  it('preserves the live app after an unavailable same-team link', async () => {
    listApps.mockResolvedValue({ apps: [READY_APP] })
    currentController = makeController({ initialExperienceLoading: false })
    render(<App />)
    await launchAppFromSidebar()

    // Drive a non-default route through the same native-location producer App
    // reads when the real embed is deactivated, then remount that owning tab.
    getSandboxUiLocation.mockResolvedValue({ appRef: 'ns/app', routePath: '/tickets/live' })
    main.navigate('/tickets/live')
    await selectTab(0)
    await waitFor(() => expect(appTabs()[0]?.app?.savedRoutePath).toBe('/tickets/live'))
    await selectTab(1)
    await waitFor(() => expect(openSandboxUi).toHaveBeenCalledTimes(2))
    await waitForMounted()
    await waitFor(() => expect(main.live()?.routePath).toBe('/tickets/live'))

    const originWorkspace = currentController.workspaceTabs
    const originTab = activeWorkspaceTab(originWorkspace)
    expect(originTab?.kind).toBe('app')
    if (originTab?.kind !== 'app') throw new Error('The app picker did not create an app tab')
    const originLiveView = main.live()
    expect(originLiveView?.appRef).toBe('ns/app')
    expect(originLiveView?.routePath).toBe('/tickets/live')

    closeSandboxUi.mockClear()
    getSandboxUiLocation.mockClear()
    act(() => emitDeepLink?.({ id: 1, appRef: 'ns/missing', teamId: 'team-a' }))
    await confirmPendingAppLink()

    await waitFor(() => expect(acknowledgeDeepLink).toHaveBeenCalledWith(1))
    expect(currentController.pushToast).toHaveBeenCalledWith(
      "Could not open app link: You don't have access to this app in the linked team",
      'error'
    )
    expect(main.live()).toEqual(originLiveView)
    expect(currentController.workspaceTabs).toEqual(originWorkspace)
    expect(closeSandboxUi).not.toHaveBeenCalled()
    expect(getSandboxUiLocation).not.toHaveBeenCalled()
  })

  it('does not relaunch an app tab after a cross-team link finds no active embed to close', async () => {
    let liveTeamId = 'team-a'
    const ensureTeamContext = vi.fn(async ({ teamId }: { teamId?: string }) => {
      if (!teamId || teamId === liveTeamId) return false
      liveTeamId = teamId
      return true
    })
    listApps.mockImplementation(async () =>
      liveTeamId === 'team-a' ? { apps: [READY_APP] } : { apps: [] }
    )
    currentController = makeController({
      initialExperienceLoading: false,
      handleEnsureTeamContext: ensureTeamContext,
      getCurrentTeamId: () => liveTeamId,
    })
    render(<App />)
    await launchAppFromSidebar()

    // Persist a non-default route through App's normal tab-deactivation reader
    // before the native unsolicited-close callback removes the live embed.
    getSandboxUiLocation.mockResolvedValue({ appRef: 'ns/app', routePath: '/tickets/live' })
    main.navigate('/tickets/live')
    await selectTab(0)
    await waitFor(() => expect(appTabs()[0]?.app?.savedRoutePath).toBe('/tickets/live'))
    await selectTab(1)
    await waitFor(() => expect(openSandboxUi).toHaveBeenCalledTimes(2))
    await waitForMounted()
    await waitFor(() => expect(main.live()?.routePath).toBe('/tickets/live'))

    const originWorkspace = currentController.workspaceTabs
    const originTab = activeWorkspaceTab(originWorkspace)
    expect(originTab?.kind).toBe('app')
    if (originTab?.kind !== 'app') throw new Error('The app picker did not create an app tab')
    expect(originTab.app?.savedRoutePath).toBe('/tickets/live')
    const originRequestId = main.live()?.launchId

    // The native unsolicited-close producer leaves the app tab selected but unmounted.
    await act(async () => main.crash())
    await waitFor(() => expect(embedState().owner).toBeNull())
    expect(main.live()).toBeNull()

    closeSandboxUi.mockClear()
    getSandboxUiLocation.mockClear()
    act(() => emitDeepLink?.({ id: 1, appRef: 'ns/missing', teamId: 'team-b' }))
    await confirmPendingAppLink()

    await waitFor(() => expect(acknowledgeDeepLink).toHaveBeenCalledWith(1))
    expect(currentController.pushToast).toHaveBeenCalledWith(
      "Could not open app link: You don't have access to this app in the linked team",
      'error'
    )
    expect(liveTeamId).toBe('team-a')
    expect(currentController.workspaceTabs.activeTabId).toBe(originTab.id)
    expect(currentController.workspaceTabs.tabs).toContainEqual(originTab)
    expect(currentController.workspaceTabs).toEqual(originWorkspace)
    expect(main.live()).toBeNull()
    expect(originRequestId).toBeDefined()
    expect(closeSandboxUi).not.toHaveBeenCalled()
    expect(getSandboxUiLocation).not.toHaveBeenCalled()
    expect(ensureTeamContext).toHaveBeenCalledTimes(2)
  })

  it('retries a producer-backed app link after Chat handoff close rejects', async () => {
    let liveTeamId = 'team-a'
    const ensureTeamContext = vi.fn(async ({ teamId }: { teamId?: string }) => {
      if (!teamId || teamId === liveTeamId) return false
      liveTeamId = teamId
      return true
    })
    listApps.mockResolvedValue({ apps: [READY_APP] })
    const queue = new SandboxUiDeepLinkQueue()
    acknowledgeDeepLink.mockImplementation(async (id: number) => queue.acknowledge(id))
    currentController = makeController({
      initialExperienceLoading: false,
      handleEnsureTeamContext: ensureTeamContext,
      getCurrentTeamId: () => liveTeamId,
    })
    render(<App />)
    await launchAppFromSidebar()

    // Drive a live route through App's tab-deactivation reader and restore the
    // same embed before the native close bridge rejects its handoff request.
    getSandboxUiLocation.mockResolvedValue({ appRef: 'ns/app', routePath: '/tickets/live' })
    main.navigate('/tickets/live')
    await selectTab(0)
    await waitFor(() => expect(appTabs()[0]?.app?.savedRoutePath).toBe('/tickets/live'))
    await selectTab(1)
    await waitFor(() => expect(openSandboxUi).toHaveBeenCalledTimes(2))
    await waitForMounted()
    await waitFor(() => expect(main.live()?.routePath).toBe('/tickets/live'))

    const originLiveView = main.live()
    if (!originLiveView) throw new Error('The producer did not mount the origin app')
    const originLaunchId = originLiveView.launchId
    closeSandboxUi.mockClear()
    closeSandboxUi.mockRejectedValueOnce(new Error('native close rejected while selecting Chat'))
    await selectTab(0)
    await waitFor(() =>
      expect(activeWorkspaceTab(currentController.workspaceTabs)?.kind).toBe('chat')
    )
    expect(closeSandboxUi).toHaveBeenCalledOnce()
    expect(main.live()).toEqual(originLiveView)
    expect(embedState().owner).toBeNull()
    expect(embedState().views.get(originLaunchId)?.phase).toBe('closeFailed')

    const chatWorkspace = currentController.workspaceTabs
    const intentBeforeConfirmation = currentController.navigationIntentSequence
    closeSandboxUi.mockClear()
    closeSandboxUi.mockRejectedValueOnce(new Error('native close rejected during handoff'))
    ensureTeamContext.mockClear()
    listApps.mockClear()
    getSandboxUiLocation.mockClear()
    const target = parseSandboxUiDeepLink(
      buildSandboxUiDeepLink({ recipeNs: 'ns', recipeName: 'app', teamId: 'team-b' })
    )
    if (!target) throw new Error('The production app-link parser rejected the fixture URL')
    const link = queue.enqueue(target)
    act(() => emitDeepLink?.(link))
    await confirmPendingAppLink()
    await waitFor(() => expect(closeSandboxUi).toHaveBeenCalledOnce())
    expect(closeSandboxUi).toHaveBeenCalledWith({ launchId: originLaunchId })
    expect(acknowledgeDeepLink).not.toHaveBeenCalled()

    await waitFor(() =>
      expect(confirmDialogHarness.props?.title).toBe('App link could not be opened')
    )
    expect(confirmDialogHarness.mountedCount).toBeGreaterThan(0)
    expect(confirmDialogHarness.props?.confirmLabel).toBe('Retry')
    expect(renderToStaticMarkup(<>{confirmDialogHarness.props?.body}</>)).toContain(
      'The current app could not be safely closed. Retry this app link.'
    )
    expect(queue.list()).toEqual([link])
    expect(acknowledgeDeepLink).not.toHaveBeenCalled()
    expect(closeSandboxUi).toHaveBeenCalledOnce()
    expect(ensureTeamContext).not.toHaveBeenCalled()
    expect(listApps).not.toHaveBeenCalled()
    expect(currentController.pushToast).toHaveBeenCalledWith(
      'Could not open app link: the current app could not be safely closed.',
      'error'
    )
    expect(getSandboxUiLocation).not.toHaveBeenCalled()
    expect(currentController.workspaceTabs).toEqual(chatWorkspace)
    expect(activeWorkspaceTab(currentController.workspaceTabs)?.kind).toBe('chat')
    expect(embedState().owner).toBeNull()
    expect(embedState().views.get(originLaunchId)?.phase).toBe('closeFailed')
    expect(main.live()).toEqual(originLiveView)

    const opensBeforeRetry = openSandboxUi.mock.calls.length
    await act(async () => {
      confirmDialogHarness.props?.onConfirm()
      await Promise.resolve()
    })

    await waitFor(() => expect(liveTeamId).toBe('team-b'))
    await waitFor(() => expect(openSandboxUi).toHaveBeenCalledTimes(opensBeforeRetry + 1))
    await waitForMounted()
    await waitFor(() => expect(queue.list()).toEqual([]))
    expect(acknowledgeDeepLink).toHaveBeenCalledExactlyOnceWith(link.id)
    expect(main.reported('sandboxUi:released')).toEqual(
      expect.arrayContaining([expect.objectContaining({ launchId: originLaunchId })])
    )
    expect(ensureTeamContext).toHaveBeenCalledExactlyOnceWith({
      teamId: 'team-b',
      announce: true,
      navigationIntentSequence: intentBeforeConfirmation + 1,
    })
    expect(main.live()?.appRef).toBe('ns/app')
    expect(main.live()?.launchId).not.toBe(originLaunchId)
    expect(openSandboxUi).toHaveBeenCalledTimes(opensBeforeRetry + 1)
  })

  it('keeps two tabs of the same app on their own routes when alternating (§5)', async () => {
    currentController = makeController({ initialExperienceLoading: false })
    listApps.mockResolvedValue({ apps: [READY_APP] })
    render(<App />)

    // Two tabs of the same app: [chat, A, B].
    await launchAppFromSidebar()
    main.navigate('/tickets/A')
    await launchAppFromSidebar() // leaves A (its view reports /tickets/A), opens B
    await waitFor(() => expect(appTabs()).toHaveLength(2))
    await waitFor(() => expect(appTabs()[0]?.app?.savedRoutePath).toBe('/tickets/A'))

    main.navigate('/tickets/B')
    await selectTab(1) // index 1 = A
    await waitFor(() => expect(openSandboxUi).toHaveBeenCalledTimes(3))
    expect(appTabs()[1]?.app?.savedRoutePath).toBe('/tickets/B')
    expect(main.openCall(2).routePath).toBe('/tickets/A')

    await waitForMounted()
    await selectTab(2) // index 2 = B
    await waitFor(() => expect(openSandboxUi).toHaveBeenCalledTimes(4))
    expect(main.openCall(3).routePath).toBe('/tickets/B')
  })

  it('does not close a view main already tore down when its tab is left', async () => {
    currentController = makeController({ initialExperienceLoading: false })
    listApps.mockResolvedValue({ apps: [READY_APP] })
    render(<App />)
    await launchAppFromSidebar()

    await act(() => main.crash())
    await waitFor(() => expect(embedState().failure?.kind).toBe('crashed'))

    await selectTab(0)
    expect(closeSandboxUi).not.toHaveBeenCalled()
    // A crash leaves no route behind: reopening must not land on a crashing page.
    expect(appTabs()[0]?.app?.savedRoutePath).toBeUndefined()
  })

  it('persists the outgoing app route on a deep-link team handoff', async () => {
    const ensureTeamContext = vi.fn(async (): Promise<boolean> => true)
    currentController = makeController({
      initialExperienceLoading: false,
      handleEnsureTeamContext: ensureTeamContext,
    })
    listApps.mockResolvedValue({ apps: [READY_APP] })
    render(<App />)
    await launchAppFromSidebar()
    const outgoingId = appTabs()[0]?.id
    main.navigate('/handoff/route')

    await waitFor(() => expect(emitDeepLink).not.toBeNull())
    act(() => {
      emitDeepLink?.({ id: 1, appRef: 'ns/app', teamId: 'team-b' })
    })
    await confirmPendingAppLink()

    await waitFor(() =>
      expect(
        currentController.workspaceTabs.tabs.find(tab => tab.id === outgoingId)?.app?.savedRoutePath
      ).toBe('/handoff/route')
    )
    expect(closeSandboxUi).toHaveBeenCalledWith({ launchId: main.openCall(0).launchId })
  })

  it('acks a cross-team link left before it mounted without retrying it or switching teams back', async () => {
    let liveTeamId = 'team-a'
    const ensureTeamContext = vi.fn(async ({ teamId }: { teamId?: string }) => {
      if (!teamId || teamId === liveTeamId) return false
      liveTeamId = teamId
      return true
    })
    currentController = makeController({
      initialExperienceLoading: false,
      handleEnsureTeamContext: ensureTeamContext,
      getCurrentTeamId: () => liveTeamId,
    })
    listApps.mockResolvedValue({ apps: [READY_APP] })
    render(<App />)
    await waitFor(() => expect(emitDeepLink).not.toBeNull())

    main.holdNextOpen()
    act(() => {
      emitDeepLink?.({ id: 1, appRef: 'ns/app', teamId: 'team-b' })
    })
    await confirmPendingAppLink()
    await waitForAppOpen()
    expect(liveTeamId).toBe('team-b')

    // The user leaves the link's tab while its view is still opening.
    await selectTab(0)

    await waitFor(() => expect(acknowledgeDeepLink).toHaveBeenCalledWith(1))
    expect(ensureTeamContext).toHaveBeenCalledTimes(1)
    expect(liveTeamId).toBe('team-b')
    expect(confirmDialogHarness.props?.title).not.toBe('App link could not be opened')
    expect(currentController.pushToast).not.toHaveBeenCalledWith(
      expect.stringContaining('Could not open app link'),
      'error'
    )
    // No retry: the link is gone and nothing reopens the app later.
    await act(async () => {
      await new Promise(resolve => window.setTimeout(resolve, 50))
    })
    expect(openSandboxUi).toHaveBeenCalledTimes(1)
  })

  it('keeps the user where they navigated when a cross-team link is abandoned', async () => {
    let liveTeamId = 'team-a'
    const ensureTeamContext = vi.fn(async ({ teamId }: { teamId?: string }) => {
      if (!teamId || teamId === liveTeamId) return false
      liveTeamId = teamId
      return true
    })
    currentController = makeController({
      initialExperienceLoading: false,
      navItem: DESKTOP_ROUTES.chat,
      selectedAgent: 'alpha',
      activeChatId: 'chat-1',
      handleEnsureTeamContext: ensureTeamContext,
      getCurrentTeamId: () => liveTeamId,
    } as Partial<AppController>)
    listApps.mockResolvedValue({ apps: [READY_APP] })
    render(<App />)
    await waitFor(() => expect(emitDeepLink).not.toBeNull())

    main.holdNextOpen()
    act(() => {
      emitDeepLink?.({ id: 1, appRef: 'ns/app', teamId: 'team-b' })
    })
    await confirmPendingAppLink()
    await waitForAppOpen()
    expect(liveTeamId).toBe('team-b')

    // The user goes to Files while the linked app is still opening.
    act(() => {
      currentController.handleNavSelect(DESKTOP_ROUTES.files)
    })

    await waitFor(() => expect(acknowledgeDeepLink).toHaveBeenCalledWith(1))
    await act(async () => {
      await new Promise(resolve => window.setTimeout(resolve, 50))
    })
    expect(liveTeamId).toBe('team-b')
    expect(activeWorkspaceTab(currentController.workspaceTabs)?.kind).toBe('files')
    expect(openSandboxUi).toHaveBeenCalledTimes(1)
  })

  async function rejectCrossTeamAppHandoffClose() {
    const queue = new SandboxUiDeepLinkQueue()
    acknowledgeDeepLink.mockImplementation(async (id: number) => queue.acknowledge(id))
    await launchAppFromSidebar()
    main.navigate('/tickets/live')
    const originLiveView = main.live()
    if (!originLiveView) throw new Error('The App producer did not mount the origin view')
    closeSandboxUi.mockClear()
    closeSandboxUi.mockRejectedValueOnce(new Error('native close rejected during handoff'))
    const target = parseSandboxUiDeepLink(
      buildSandboxUiDeepLink({ recipeNs: 'ns', recipeName: 'app', teamId: 'team-b' })
    )
    if (!target) throw new Error('The production app-link parser rejected the fixture URL')
    const link = queue.enqueue(target)
    act(() => emitDeepLink?.(link))
    await confirmPendingAppLink()
    await waitFor(() =>
      expect(confirmDialogHarness.props?.title).toBe('App link could not be opened')
    )
    expect(closeSandboxUi).toHaveBeenCalledOnce()
    expect(main.live()).toEqual(originLiveView)
    expect(queue.list()).toEqual([link])
    return { link, originLiveView, queue }
  }

  it('preserves a live close-failed app on active-tab reselect', async () => {
    currentController = makeController({ initialExperienceLoading: false })
    listApps.mockResolvedValue({ apps: [READY_APP] })
    render(<App />)
    const { originLiveView } = await rejectCrossTeamAppHandoffClose()
    const tabId = appTabs()[0]?.id
    if (!tabId) throw new Error('The sidebar launch did not create an app tab')
    const intentBefore = currentController.navigationIntentSequence
    const activeTabButton = screen
      .getByRole('toolbar', { name: 'Workspace tabs' })
      .querySelector('button[aria-pressed="true"]')
    if (!activeTabButton) throw new Error('The active app tab is not rendered')

    fireEvent.click(activeTabButton)
    await waitFor(() => expect(currentController.navigationIntentSequence).toBe(intentBefore + 1))
    await act(() => main.settle())

    expect(currentController.workspaceTabs.activeTabId).toBe(tabId)
    expect.soft(embedState().owner).toBe(originLiveView.launchId)
    expect.soft(embedState().views.get(originLiveView.launchId)?.phase).toBe('closeFailed')
    expect.soft(closeSandboxUi).toHaveBeenCalledOnce()
    expect.soft(openSandboxUi).toHaveBeenCalledOnce()
    expect.soft(main.live()).toEqual(originLiveView)
  })

  it('keeps navigation intent and app-link cancellation when the live tab is reselected', async () => {
    currentController = makeController({ initialExperienceLoading: false })
    listApps.mockResolvedValue({ apps: [READY_APP] })
    render(<App />)
    const { link, queue } = await rejectCrossTeamAppHandoffClose()
    const intentBefore = currentController.navigationIntentSequence
    const activeTabButton = screen
      .getByRole('toolbar', { name: 'Workspace tabs' })
      .querySelector('button[aria-pressed="true"]')
    if (!activeTabButton) throw new Error('The active app tab is not rendered')

    fireEvent.click(activeTabButton)
    await waitFor(() => expect(currentController.navigationIntentSequence).toBe(intentBefore + 1))

    // Retry is a new user request; the old transaction must report that this
    // real tab selection superseded it and settle the queued link once.
    await act(async () => {
      confirmDialogHarness.props?.onConfirm()
      await Promise.resolve()
    })
    await waitFor(() => expect(queue.list()).toEqual([]))
    await waitFor(() =>
      expect(currentController.pushToast).toHaveBeenCalledWith(
        'App link canceled because you navigated elsewhere.',
        'info'
      )
    )
    expect(acknowledgeDeepLink).toHaveBeenCalledExactlyOnceWith(link.id)
    expect(currentController.navigationIntentSequence).toBe(intentBefore + 1)
  })

  it('reuses the live owner when leaving and returning to its app tab', async () => {
    currentController = makeController({ initialExperienceLoading: false })
    listApps.mockResolvedValue({ apps: [READY_APP] })
    render(<App />)
    const { originLiveView } = await rejectCrossTeamAppHandoffClose()
    const tabId = appTabs()[0]?.id
    if (!tabId) throw new Error('The sidebar launch did not create an app tab')
    const intentBefore = currentController.navigationIntentSequence

    fireEvent.click(screen.getByRole('button', { name: 'New chat' }))
    await waitFor(() =>
      expect(activeWorkspaceTab(currentController.workspaceTabs)?.kind).toBe('chat')
    )
    const chatIntent = currentController.navigationIntentSequence
    expect(chatIntent).toBeGreaterThan(intentBefore)
    expect(main.live()).toEqual(originLiveView)

    fireEvent.click(screen.getByRole('button', { name: 'Linked App', pressed: false }))
    await waitFor(() => expect(currentController.workspaceTabs.activeTabId).toBe(tabId))
    await waitFor(() => expect(currentController.navigationIntentSequence).toBe(chatIntent + 1))
    await act(() => main.settle())

    expect.soft(embedState().owner).toBe(originLiveView.launchId)
    expect.soft(embedState().views.get(originLiveView.launchId)?.phase).toBe('closeFailed')
    expect.soft(closeSandboxUi).toHaveBeenCalledOnce()
    expect.soft(openSandboxUi).toHaveBeenCalledOnce()
    expect.soft(main.live()).toEqual(originLiveView)
  })

  it('keeps explicit Refresh as a close retry for a retained live owner', async () => {
    currentController = makeController({ initialExperienceLoading: false })
    listApps.mockResolvedValue({ apps: [READY_APP] })
    render(<App />)
    const { originLiveView } = await rejectCrossTeamAppHandoffClose()

    await act(async () => {
      emitCommand?.('app.refresh')
      await Promise.resolve()
    })
    await waitFor(() => expect(openSandboxUi).toHaveBeenCalledTimes(2), { timeout: 5_000 })
    await waitFor(() => expect(embedPhase()).toBe('mounted'))

    expect(closeSandboxUi).toHaveBeenCalledTimes(2)
    expect(closeSandboxUi).toHaveBeenLastCalledWith({ launchId: originLiveView.launchId })
    expect(main.reported('sandboxUi:released')).toContainEqual(
      expect.objectContaining({ launchId: originLiveView.launchId, reason: 'closed' })
    )
    expect(main.live()?.launchId).toBe(openSandboxUi.mock.calls[1]?.[0].launchId)
    expect(main.live()?.launchId).not.toBe(originLiveView.launchId)
  })
})
