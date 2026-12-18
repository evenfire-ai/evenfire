import { type SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AGENT_WORKSPACE_ROUTES, DESKTOP_ROUTES } from '../../constants/navigation'
import {
  endAllComposerDraftHandoffs,
  hasComposerAttachmentOwnerContent,
  hasComposerDraftForWorkspaceOwner,
  isComposerDraftOwnerAttachmentLive,
  isComposerDraftOwnerRetired,
  syncComposerDraftOwners,
} from '../../lib/composerDraftStore'
import type { GfsPreviewResource } from '../../lib/gfsPreview'
import {
  type GfsResourceNavigationContext,
  type GfsResourceNavigationRequest,
  assignGfsResourceNavigationOwner,
  canCompleteGfsResourceNavigation,
  isGfsResourceNavigationOwnerPresent,
} from '../../lib/gfsResourceNavigationIntent'
import {
  activeWorkspaceTab,
  createFilesTab,
  createWorkspaceTabsState,
  newChatTab,
  openChatTab,
  openFilesTab,
  openPreviewTab,
  openSessionsTab,
  openSettingsTab,
  prepareNewChatWorkspaceTab,
  publishFirstSendWorkspaceChat,
  refreshRetiredBlankDraftOwners,
  selectWorkspaceTab,
  setFilesTabPath,
} from '../../lib/workspaceTabs'
import type { WorkspaceTabsState } from '../../lib/workspaceTabs.types'
import { mapKindToRoute, settingsSectionForRoute } from '../../lib/workspaceTabsRoute'
import type { AgentWorkspaceRoute, NavItem } from '../../uiTypes'

export interface WorkspaceNavigationSnapshot {
  workspaceTabs: WorkspaceTabsState
  selectedAgent: string | null
  /** Agent opened in Settings > Agents. Independent of the chat selection. */
  agentWorkspaceAgent: string | null
  selectedAgentRoute: AgentWorkspaceRoute
  appsPickerActive: boolean
  lastActiveChatTabId: string | null
}

/**
 * Owner of the universal tab store (mini-spec 03 §3/§4/§6). The store lives here
 * — upstream of `useAgentChatController`, which reads `navItem` in its effect
 * deps — so `navItem` is a SAME-COMMIT derived projection of the active tab
 * (`mapKindToRoute`), never a second writer. Activating a tab flips `navItem` in
 * the same render as the `activeTabId` change, which preserves the
 * `handleSelectChatAgent` fast-path (`nav.navItem === chat`) with no
 * session-blank frame (§4/§9).
 *
 * The instance-less Apps picker (Apps route, no app launched) is the one
 * residual (§ decision B, directive 3): a bounded `navItem === 'sandbox-ui'`
 * flag with NO store tab and NO fabricated placeholder `appRef`. It is
 * single-sourced and cleared the instant any tab is (re)activated, so a derived
 * `navItem` and the residual can never both be live in one commit.
 */
export function useNavigationController() {
  const [workspaceTabs, setWorkspaceTabsState] = useState<WorkspaceTabsState>(() => {
    const initial = createWorkspaceTabsState('chat-tab-1')
    syncComposerDraftOwners(
      initial.tabs.flatMap(tab =>
        tab.kind === 'chat' && tab.chat?.chatId === null && tab.draftOwnerId
          ? [tab.draftOwnerId]
          : []
      ),
      [],
      new Map(
        initial.tabs.flatMap(tab =>
          tab.kind === 'chat' && (tab.chat?.chatId ?? null) === null && tab.draftOwnerId
            ? [[tab.draftOwnerId, tab.chat?.agentRef ?? null] as const]
            : []
        )
      )
    )
    return initial
  })
  const workspaceTabsRef = useRef(workspaceTabs)
  const workspaceTabsCommitRef = useRef(0)
  const getWorkspaceTabsSnapshot = useCallback(() => workspaceTabsRef.current, [])
  /**
   * The single tab-store commit: every writer refreshes retired blank owners and
   * keeps the composer owner registry in step with the committed tabs.
   */
  const commitWorkspaceTabs = useCallback(
    (current: WorkspaceTabsState, proposed: WorkspaceTabsState): WorkspaceTabsState => {
      const next = refreshRetiredBlankDraftOwners(proposed, isComposerDraftOwnerRetired)
      if (next === current) return current
      workspaceTabsCommitRef.current += 1
      if (next.activeTabId !== current.activeTabId) {
        const previousBlankOwners = new Set(
          current.tabs.flatMap(tab =>
            tab.kind === 'chat' && tab.chat?.chatId == null && tab.draftOwnerId
              ? [tab.draftOwnerId]
              : []
          )
        )
        const promotedOwners = next.tabs.flatMap(tab =>
          tab.kind === 'chat' &&
          tab.chat?.chatId &&
          tab.draftOwnerId &&
          previousBlankOwners.has(tab.draftOwnerId)
            ? [tab.draftOwnerId]
            : []
        )
        endAllComposerDraftHandoffs(promotedOwners)
      }
      const blankOwners = next.tabs.flatMap(tab =>
        tab.kind === 'chat' && (tab.chat?.chatId ?? null) === null && tab.draftOwnerId
          ? [tab.draftOwnerId]
          : []
      )
      const savedBindings = next.tabs.flatMap(tab =>
        tab.kind === 'chat' && tab.chat?.chatId && tab.draftOwnerId
          ? [{ ownerId: tab.draftOwnerId, chatId: tab.chat.chatId }]
          : []
      )
      syncComposerDraftOwners(
        blankOwners,
        savedBindings,
        new Map(
          next.tabs.flatMap(tab =>
            tab.kind === 'chat' && (tab.chat?.chatId ?? null) === null && tab.draftOwnerId
              ? [[tab.draftOwnerId, tab.chat?.agentRef ?? null] as const]
              : []
          )
        )
      )
      workspaceTabsRef.current = next
      setWorkspaceTabsState(next)
      return next
    },
    []
  )
  const setWorkspaceTabs = useCallback(
    (action: SetStateAction<WorkspaceTabsState>) => {
      const current = workspaceTabsRef.current
      commitWorkspaceTabs(current, typeof action === 'function' ? action(current) : action)
    },
    [commitWorkspaceTabs]
  )
  /** Commit only if no nested writer committed while the updater was running. */
  const transitionWorkspaceTabs = useCallback(
    (action: SetStateAction<WorkspaceTabsState>) => {
      const before = workspaceTabsRef.current
      const revision = workspaceTabsCommitRef.current
      const proposed = typeof action === 'function' ? action(before) : action
      if (revision !== workspaceTabsCommitRef.current) {
        return { kind: 'superseded' as const, before, after: workspaceTabsRef.current }
      }
      const after = proposed === before ? before : commitWorkspaceTabs(before, proposed)
      return { kind: 'committed' as const, before, after }
    },
    [commitWorkspaceTabs]
  )
  const [navigationIntentSequence, setNavigationIntentSequence] = useState(0)
  const navigationIntentSequenceRef = useRef(0)
  const userNavigationGenerationRef = useRef<number | null>(null)
  const userNavigationGenerationUnavailableRef = useRef(false)
  const currentUserNavigationGeneration = useCallback((): number | null => {
    if (userNavigationGenerationUnavailableRef.current) return null
    if (userNavigationGenerationRef.current !== null) return userNavigationGenerationRef.current
    try {
      const generation =
        typeof window === 'undefined'
          ? undefined
          : window.clerum?.gfs?.getUserNavigationGeneration?.()
      if (typeof generation === 'number' && Number.isSafeInteger(generation) && generation >= 0) {
        userNavigationGenerationRef.current = generation
      }
    } catch {
      return null
    }
    return userNavigationGenerationRef.current
  }, [])
  const beginNavigationIntent = useCallback(() => {
    const next = navigationIntentSequenceRef.current + 1
    navigationIntentSequenceRef.current = next
    setNavigationIntentSequence(next)
    return next
  }, [])
  const beginUserNavigationIntent = useCallback(() => {
    const advance =
      typeof window === 'undefined'
        ? undefined
        : window.clerum?.gfs?.advanceUserNavigationGeneration
    try {
      if (!advance) throw new Error('The main process GFS navigation generation is unavailable')
      const nextGeneration = advance()
      if (
        typeof nextGeneration !== 'number' ||
        !Number.isSafeInteger(nextGeneration) ||
        nextGeneration < 0
      ) {
        throw new Error('The main process returned an invalid GFS navigation generation')
      }
      userNavigationGenerationRef.current = nextGeneration
      userNavigationGenerationUnavailableRef.current = false
    } catch {
      // Keep local navigation responsive, but do not let an old main value
      // make links eligible after an explicit action we could not order.
      userNavigationGenerationRef.current = null
      userNavigationGenerationUnavailableRef.current = true
    }
    return beginNavigationIntent()
  }, [beginNavigationIntent])
  const isNavigationIntentCurrent = useCallback(
    (sequence: number) => navigationIntentSequenceRef.current === sequence,
    []
  )
  // Residual: the Apps route shown with no launched app (the picker). Launching
  // an app creates a store app tab and clears this.
  const [appsPickerActive, setAppsPickerActive] = useState(false)
  const [selectedAgent, setSelectedAgent] = useState<string | null>(null)
  // The agent the Settings > Agents section is showing. The chat drawer writes
  // `selectedAgent` without leaving the current route, so this has to be a
  // separate selection or opening the drawer navigates the agents page.
  const [agentWorkspaceAgent, setAgentWorkspaceAgent] = useState<string | null>(null)
  const [selectedAgentRoute, setSelectedAgentRoute] = useState<AgentWorkspaceRoute>(
    AGENT_WORKSPACE_ROUTES.connectors
  )

  const tabSequenceRef = useRef(2)
  const nextWorkspaceTabId = useCallback(() => `ws-tab-${tabSequenceRef.current++}`, [])

  const activeTab = useMemo(() => activeWorkspaceTab(workspaceTabs), [workspaceTabs])
  const navItem: NavItem = appsPickerActive ? DESKTOP_ROUTES.apps : mapKindToRoute(activeTab)

  // The last chat tab that was active — the "chat to return to" when the drawer
  // is reopened over a non-chat tab (mini-spec 06 §1). It is NOT cleared by
  // navigating to files/app/settings (that is the whole point: the drawer
  // restores it); it is forgotten only when that tab is closed. Derived from the
  // single store, so every writer (nav, reveal, reconcile) updates it uniformly.
  const [lastActiveChatTabId, setLastActiveChatTabId] = useState<string | null>(null)
  useEffect(() => {
    setLastActiveChatTabId(prev => {
      if (activeTab?.kind === 'chat') return activeTab.id
      if (prev !== null && !workspaceTabs.tabs.some(tab => tab.id === prev)) return null
      return prev
    })
  }, [activeTab, workspaceTabs])
  // Mirror of `lastActiveChatTabId` for the synchronous read in `focusChatSection`
  // (it runs against `workspaceTabsRef.current`, not the render's snapshot).
  const lastActiveChatTabIdRef = useRef(lastActiveChatTabId)
  lastActiveChatTabIdRef.current = lastActiveChatTabId

  const rememberDrawerChatTab = useCallback((id: string): boolean => {
    const tab = workspaceTabsRef.current.tabs.find(
      candidate => candidate.id === id && candidate.kind === 'chat'
    )
    if (!tab) return false
    lastActiveChatTabIdRef.current = id
    setLastActiveChatTabId(id)
    return true
  }, [])
  const rememberDrawerChatBinding = useCallback(
    (agentRef: string, chatId: string): boolean => {
      const tab = workspaceTabsRef.current.tabs.find(
        candidate =>
          candidate.kind === 'chat' &&
          candidate.chat?.agentRef === agentRef &&
          candidate.chat?.chatId === chatId
      )
      return tab ? rememberDrawerChatTab(tab.id) : false
    },
    [rememberDrawerChatTab]
  )

  const clearAppsPicker = useCallback(() => setAppsPickerActive(false), [])

  // Session identity owns the workspace contents. Tear navigation down before a
  // different principal is published, and give the new session one fresh blank
  // Chat tab. Advancing the local intent sequence fences pending continuations;
  // this is not a user selection and does not advance the main-process link
  // generation.
  const resetSessionNavigation = useCallback(() => {
    beginNavigationIntent()
    setSelectedAgent(null)
    setAgentWorkspaceAgent(null)
    setSelectedAgentRoute(AGENT_WORKSPACE_ROUTES.connectors)
    setAppsPickerActive(false)
    const chatTabId = nextWorkspaceTabId()
    setWorkspaceTabs(createWorkspaceTabsState(chatTabId))
    lastActiveChatTabIdRef.current = chatTabId
    setLastActiveChatTabId(chatTabId)
  }, [beginNavigationIntent, nextWorkspaceTabId, setWorkspaceTabs])

  const captureWorkspaceNavigation = useCallback(
    (): WorkspaceNavigationSnapshot => ({
      workspaceTabs: workspaceTabsRef.current,
      selectedAgent,
      agentWorkspaceAgent,
      selectedAgentRoute,
      appsPickerActive,
      lastActiveChatTabId: lastActiveChatTabIdRef.current,
    }),
    [agentWorkspaceAgent, appsPickerActive, selectedAgent, selectedAgentRoute]
  )
  const isComposerOwnerLive = useCallback((ownerId: string) => {
    return workspaceTabsRef.current.tabs.some(
      tab =>
        tab.kind === 'chat' &&
        tab.draftOwnerId === ownerId &&
        (tab.chat?.chatId == null || isComposerDraftOwnerAttachmentLive(ownerId))
    )
  }, [])
  const liveComposerOwnerIds = useMemo(
    () =>
      workspaceTabs.tabs.flatMap(tab =>
        tab.kind === 'chat' &&
        tab.draftOwnerId &&
        (tab.chat?.chatId == null || isComposerDraftOwnerAttachmentLive(tab.draftOwnerId))
          ? [tab.draftOwnerId]
          : []
      ),
    [workspaceTabs.tabs]
  )

  const restoreWorkspaceNavigation = useCallback(
    (snapshot: WorkspaceNavigationSnapshot, expectedIntentSequence: number): number | null => {
      if (!isNavigationIntentCurrent(expectedIntentSequence)) return null
      const restoredIntentSequence = beginNavigationIntent()
      const snapshotTarget = snapshot.workspaceTabs.tabs.find(
        tab => tab.id === snapshot.lastActiveChatTabId && tab.kind === 'chat'
      )
      const liveTarget = workspaceTabsRef.current.tabs.find(
        tab => tab.id === snapshot.lastActiveChatTabId && tab.kind === 'chat'
      )
      const pointerSurvives = Boolean(
        snapshotTarget &&
        liveTarget &&
        snapshotTarget.draftOwnerId === liveTarget.draftOwnerId &&
        snapshotTarget.chat?.chatId === liveTarget.chat?.chatId &&
        (snapshotTarget.chat?.chatId == null ||
          snapshotTarget.chat.agentRef === liveTarget.chat?.agentRef)
      )
      setWorkspaceTabs(snapshot.workspaceTabs)
      setSelectedAgent(snapshot.selectedAgent)
      // A snapshot taken before this field existed has no opened workspace.
      setAgentWorkspaceAgent(snapshot.agentWorkspaceAgent ?? null)
      setSelectedAgentRoute(snapshot.selectedAgentRoute)
      setAppsPickerActive(snapshot.appsPickerActive)
      const restoredPointer = pointerSurvives ? snapshot.lastActiveChatTabId : null
      lastActiveChatTabIdRef.current = restoredPointer
      setLastActiveChatTabId(restoredPointer)
      return restoredIntentSequence
    },
    [beginNavigationIntent, isNavigationIntentCurrent, setWorkspaceTabs]
  )

  // Apps route with no launched app → the picker residual. Redundant (and thus
  // skipped) when an app tab is already active, since that already derives to
  // the Apps route.
  const showAppsPicker = useCallback(() => {
    beginUserNavigationIntent()
    setAppsPickerActive(activeWorkspaceTab(workspaceTabsRef.current)?.kind !== 'app')
  }, [beginUserNavigationIntent])

  // Ensure a chat tab is active (navItem → chat this commit) without agent
  // logic: keep the active chat tab, else focus the last chat tab, else seed a
  // blank one. Agent selection is layered on by `handleSelectChatAgent`.
  //
  // This precedence is the SINGLE source of "which chat did the nav focus":
  // it RETURNS the focused conversation's identity (`agentRef`/`chatId`) when a
  // real chat is focused, or `null` when it keeps/seeds a blank chat. The caller
  // (`useAppController.handleNavSelect`) loads exactly that value instead of
  // re-deriving the same rule in its own layer, so the loaded chat can never
  // drift from the focused one (D4).
  const focusChatSection = useCallback(
    (
      source: 'explicit' | 'programmatic' = 'explicit'
    ): { agentRef: string; chatId: string } | null => {
      if (source === 'explicit') {
        beginUserNavigationIntent()
      } else if (navigationIntentSequenceRef.current > 0) {
        // A session/bootstrap continuation may select the default Chat route
        // only while no explicit navigation has happened in this renderer.
        // In particular, it must not replace a tab selected while auth loads.
        return null
      }
      setAppsPickerActive(false)
      const current = workspaceTabsRef.current
      const active = activeWorkspaceTab(current)
      // Precedence (mini-spec 08 §1): the active chat wins (no re-homing); else
      // RESUME the last active chat tab the user left — validated live against the
      // store so a not-yet-reflected close cannot resurrect a stale id — rather than
      // the last chat by array order; else the last chat by order (first boot, no
      // last-active); else seed a blank.
      const lastActiveId = lastActiveChatTabIdRef.current
      const resumeTarget =
        lastActiveId !== null
          ? current.tabs.find(tab => tab.id === lastActiveId && tab.kind === 'chat')
          : undefined
      const target =
        active?.kind === 'chat'
          ? active
          : (resumeTarget ?? [...current.tabs].reverse().find(tab => tab.kind === 'chat'))
      if (target) {
        setWorkspaceTabs(state =>
          state.activeTabId === target.id ? state : { ...state, activeTabId: target.id }
        )
        return target.chat?.agentRef && target.chat.chatId
          ? { agentRef: target.chat.agentRef, chatId: target.chat.chatId }
          : null
      }
      const id = nextWorkspaceTabId()
      setWorkspaceTabs(state => newChatTab(state, id, null))
      return null
    },
    [beginUserNavigationIntent, nextWorkspaceTabId]
  )

  /**
   * Activate a chat tab so `navItem` derives to `chat` in the same commit as the
   * selection (the replacement for the old `nav.setNavItem(chat)`). Persisted
   * chats dedupe/focus by `chatId`; a blank selection reuses the active blank
   * chat or appends one. Used by `handleSelectChatAgent` on its non-`keepNavItem`
   * paths; the `keepNavItem` (drawer) paths never call it, so the app tab stays
   * active and the route stays on `apps`.
   */
  const activateChatTab = useCallback(
    (
      agentRef: string | null,
      chatId: string | null,
      title?: string,
      navigationIntentAlreadyStarted = false
    ) => {
      if (!navigationIntentAlreadyStarted) beginUserNavigationIntent()
      setAppsPickerActive(false)
      const id = nextWorkspaceTabId()
      setWorkspaceTabs(current =>
        chatId
          ? openChatTab(current, {
              id,
              agentRef,
              chatId,
              ...(title ? { title } : {}),
            })
          : newChatTab(current, id, agentRef)
      )
    },
    [beginUserNavigationIntent, nextWorkspaceTabId, setWorkspaceTabs]
  )

  const getComposerOwnerAgent = useCallback((ownerId: string): string | null => {
    const tab = workspaceTabsRef.current.tabs.find(
      candidate => candidate.kind === 'chat' && candidate.draftOwnerId === ownerId
    )
    return tab?.kind === 'chat' ? (tab.chat?.agentRef ?? null) : null
  }, [])

  // Reserve the exact blank-chat tab that the drawer will own without
  // changing the active workspace tab. This keeps chat draft ownership in the
  // shared navigation store when the drawer switches agents in place.
  const prepareDrawerBlankChatTab = useCallback(
    (agentRef: string, addressedTabId?: string) => {
      if (
        addressedTabId &&
        !workspaceTabsRef.current.tabs.some(
          tab => tab.id === addressedTabId && tab.kind === 'chat' && tab.chat?.chatId === null
        )
      )
        return null
      const prepared = prepareNewChatWorkspaceTab(
        workspaceTabsRef.current,
        nextWorkspaceTabId(),
        agentRef,
        true,
        addressedTabId,
        ownerId =>
          hasComposerDraftForWorkspaceOwner(ownerId) || hasComposerAttachmentOwnerContent(ownerId)
      )
      setWorkspaceTabs(prepared.state)
      rememberDrawerChatTab(prepared.tabId)
      return prepared
    },
    [nextWorkspaceTabId, rememberDrawerChatTab, setWorkspaceTabs]
  )
  const getWorkspaceTabs = useCallback(() => workspaceTabsRef.current, [])
  const isCurrentBlankDraftOwner = useCallback((ownerId: string, agentRef: string | null) => {
    const state = workspaceTabsRef.current
    const active = activeWorkspaceTab(state)
    const matchesBlank = (tab: WorkspaceTabsState['tabs'][number]) =>
      tab.kind === 'chat' && tab.chat?.chatId === null && tab.chat.agentRef === agentRef
    const target =
      active?.kind === 'chat'
        ? active
        : (state.tabs.find(tab => tab.id === lastActiveChatTabIdRef.current && matchesBlank(tab)) ??
          state.tabs.find(matchesBlank))
    return Boolean(
      target?.kind === 'chat' &&
      target.chat?.chatId === null &&
      target.chat.agentRef === agentRef &&
      (target.draftOwnerId ?? target.id) === ownerId
    )
  }, [])

  const publishFirstSendChat = useCallback(
    (ownerId: string, agentRef: string, chatId: string, title?: string): boolean => {
      if (!isCurrentBlankDraftOwner(ownerId, agentRef)) return false
      const published = publishFirstSendWorkspaceChat(
        workspaceTabsRef.current,
        ownerId,
        agentRef,
        chatId,
        nextWorkspaceTabId(),
        title
      )
      if (!published) return false
      setWorkspaceTabs(published.state)
      rememberDrawerChatTab(published.savedTabId)
      return true
    },
    [isCurrentBlankDraftOwner, nextWorkspaceTabId, rememberDrawerChatTab, setWorkspaceTabs]
  )

  const openSettingsSection = useCallback(
    (
      section: Parameters<typeof openSettingsTab>[1]['section'],
      navigationIntentAlreadyStarted = false
    ) => {
      if (!navigationIntentAlreadyStarted) beginUserNavigationIntent()
      setAppsPickerActive(false)
      const id = nextWorkspaceTabId()
      setWorkspaceTabs(current => openSettingsTab(current, { id, section }))
    },
    [beginUserNavigationIntent, nextWorkspaceTabId]
  )

  // Open/focus a files tab at `path` (a gfsUri, or `null` for the virtual root).
  // Dedupes by path in the store: the sidebar "Files" entry (root) and a plugin
  // deep-link to a specific gfsUri both route here (mini-spec 06 §3).
  const openFilesSection = useCallback(
    (path: string | null = null) => {
      beginUserNavigationIntent()
      setAppsPickerActive(false)
      const id = nextWorkspaceTabId()
      setWorkspaceTabs(current => openFilesTab(current, { id, path }))
    },
    [beginUserNavigationIntent, nextWorkspaceTabId]
  )

  // Open/focus the single All sessions tab, narrowed to `agentFilter` (`null` =
  // every agent). It leaves `selectedAgent` alone: the list is not a chat, so
  // the selection effect stays on the agent the user last worked with.
  const openSessionsSection = useCallback(
    (agentFilter: string | null = null) => {
      beginUserNavigationIntent()
      setAppsPickerActive(false)
      const id = nextWorkspaceTabId()
      setWorkspaceTabs(current => openSessionsTab(current, { id, agentFilter }))
    },
    [beginUserNavigationIntent, nextWorkspaceTabId]
  )

  // The All sessions agent selector. Changing the filter is not a navigation:
  // starting an intent would advance the navigation generation over IPC and
  // cancel in-flight work for a list the user is still looking at.
  const setSessionsFilter = useCallback(
    (agentFilter: string | null) => {
      const id = nextWorkspaceTabId()
      setWorkspaceTabs(current => openSessionsTab(current, { id, agentFilter }))
    },
    [nextWorkspaceTabId]
  )

  // Open/focus a preview tab for a previewable file (spec 18 §3.B.1). Dedupes by
  // gfsUri in the store: opening the same file twice focuses its existing tab
  // instead of stacking duplicates. A direct clone of `openFilesSection`.
  const openPreviewSection = useCallback(
    (preview: GfsPreviewResource) => {
      beginUserNavigationIntent()
      setAppsPickerActive(false)
      const id = nextWorkspaceTabId()
      setWorkspaceTabs(current =>
        openPreviewTab(current, {
          id,
          title: preview.name,
          gfsUri: preview.gfsUri,
          fileKind: preview.kind,
          byteLength: preview.bytes,
          ...(preview.version !== undefined ? { resourceVersion: preview.version } : {}),
          ...('mimeType' in preview ? { mimeType: preview.mimeType } : {}),
        })
      )
    },
    [beginUserNavigationIntent, nextWorkspaceTabId]
  )

  const beginConfirmedGfsResourceNavigation = useCallback(
    (id: number, uri: string, principalGeneration: number): GfsResourceNavigationRequest | null => {
      const intentSequence = beginUserNavigationIntent()
      const userNavigationGenerationAtActivation = currentUserNavigationGeneration()
      if (userNavigationGenerationAtActivation === null) return null
      const state = workspaceTabsRef.current
      const owner = assignGfsResourceNavigationOwner(state, uri)
      return {
        id,
        uri,
        ownerTabId: owner.createDestination ? nextWorkspaceTabId() : owner.ownerTabId,
        createDestination: owner.createDestination,
        intentSequence,
        principalGeneration,
        userNavigationGenerationAtActivation,
      }
    },
    [beginUserNavigationIntent, currentUserNavigationGeneration, nextWorkspaceTabId]
  )

  const isGfsResourceNavigationCurrent = useCallback(
    (request: GfsResourceNavigationRequest, principalGeneration: number): boolean => {
      const userNavigationGeneration = currentUserNavigationGeneration()
      if (userNavigationGeneration === null) return false
      const state = workspaceTabsRef.current
      const context: GfsResourceNavigationContext = {
        intentSequence: navigationIntentSequenceRef.current,
        principalGeneration,
        userNavigationGeneration,
        activeTabId: state.activeTabId,
        tabs: state.tabs,
      }
      return canCompleteGfsResourceNavigation(request, context)
    },
    [currentUserNavigationGeneration]
  )

  const activateGfsResourceNavigation = useCallback(
    (request: GfsResourceNavigationRequest, principalGeneration: number): boolean => {
      if (
        !isNavigationIntentCurrent(request.intentSequence) ||
        request.principalGeneration !== principalGeneration ||
        currentUserNavigationGeneration() !== request.userNavigationGenerationAtActivation
      ) {
        return false
      }
      const state = workspaceTabsRef.current
      let next: WorkspaceTabsState
      if (request.createDestination) {
        if (state.tabs.some(tab => tab.id === request.ownerTabId)) return false
        next = createFilesTab(state, { id: request.ownerTabId, path: null })
      } else {
        if (!isGfsResourceNavigationOwnerPresent(request, state.tabs)) return false
        next = selectWorkspaceTab(state, request.ownerTabId)
      }
      if (next.activeTabId !== request.ownerTabId) return false
      setAppsPickerActive(false)
      setWorkspaceTabs(next)
      return true
    },
    [currentUserNavigationGeneration, isNavigationIntentCurrent, setWorkspaceTabs]
  )

  const completeGfsResourceNavigationPreview = useCallback(
    (
      request: GfsResourceNavigationRequest,
      preview: GfsPreviewResource,
      principalGeneration: number,
      returnLocation: { gfsUri: string | null; name: string | null }
    ): boolean => {
      if (!isGfsResourceNavigationCurrent(request, principalGeneration)) return false
      const id = nextWorkspaceTabId()
      const ownerWithRestoredLocation = setFilesTabPath(
        workspaceTabsRef.current,
        request.ownerTabId,
        returnLocation.gfsUri,
        returnLocation.name ?? undefined
      )
      const next = openPreviewTab(ownerWithRestoredLocation, {
        id,
        title: preview.name,
        gfsUri: preview.gfsUri,
        fileKind: preview.kind,
        byteLength: preview.bytes,
        ...(preview.version !== undefined ? { resourceVersion: preview.version } : {}),
        ...('mimeType' in preview ? { mimeType: preview.mimeType } : {}),
      })
      setAppsPickerActive(false)
      setWorkspaceTabs(next)
      return next.activeTabId !== request.ownerTabId
    },
    [isGfsResourceNavigationCurrent, nextWorkspaceTabId, setWorkspaceTabs]
  )

  const selectWorkspaceTabById = useCallback(
    (id: string): boolean => {
      const tab = workspaceTabsRef.current.tabs.find(candidate => candidate.id === id)
      if (!tab) return false
      beginUserNavigationIntent()
      setAppsPickerActive(false)
      setWorkspaceTabs(state => selectWorkspaceTab(state, id))
      return true
    },
    [beginUserNavigationIntent, setWorkspaceTabs]
  )

  // Base section navigation: every legacy `handleNavSelect(route)` call-site
  // routes here and becomes an open/focus tab action (the single writer).
  // `agents` clears `selectedAgent`; `chat` keeps it only when the focused real
  // chat belongs to the agent already selected, and clears it otherwise.
  // Returns the chat `focusChatSection` focused (for the chat route) so the
  // coordinator can load exactly that conversation; `null` for every other route
  // and for a blank/seeded chat.
  const handleNavSelect = useCallback(
    (
      item: NavItem,
      options: {
        source?: 'explicit' | 'programmatic'
        navigationIntentAlreadyStarted?: boolean
      } = {}
    ): { agentRef: string; chatId: string } | null => {
      const source = options.source ?? 'explicit'
      if (source === 'programmatic' && navigationIntentSequenceRef.current > 0) return null
      if (item === DESKTOP_ROUTES.chat) {
        setSelectedAgentRoute(AGENT_WORKSPACE_ROUTES.connectors)
        const focused = focusChatSection(source)
        if (focused === null) {
          setSelectedAgent(null)
          return null
        }
        // Keep the agent only when it already owns the focused chat. With the same
        // agent, nothing else rewrites the selection, so a `null` here would commit
        // and the ChatPage autoselect would turn it into a blank tab. With another
        // agent it must still clear: if the focused chat's host is on an access
        // hold, retaining the previous agent lets its selection effect load that
        // agent's chat while the check runs. The comparison reads the queued value
        // (updater), not the render's: a pending agent switch not yet rendered
        // would otherwise look like the focused agent and win with this chat active.
        setSelectedAgent(prev => (prev === focused.agentRef ? prev : null))
        return focused
      }
      if (item === DESKTOP_ROUTES.apps) {
        showAppsPicker()
        return null
      }
      if (item === DESKTOP_ROUTES.files) {
        openFilesSection()
        return null
      }
      const section = settingsSectionForRoute(item)
      if (!section) return null
      if (section === 'agents') {
        setSelectedAgent(null)
        setAgentWorkspaceAgent(null)
        setSelectedAgentRoute(AGENT_WORKSPACE_ROUTES.connectors)
      }
      openSettingsSection(section, options.navigationIntentAlreadyStarted)
      return null
    },
    [focusChatSection, openFilesSection, openSettingsSection, showAppsPicker]
  )

  const handleBackToAgents = useCallback(() => {
    // Leave the opened agent. Keep `selectedAgent`: it is the chat the drawer
    // is showing, and clearing it makes the drawer's chat page select an agent
    // again, which used to put this page straight back into that workspace.
    setAgentWorkspaceAgent(null)
    setSelectedAgentRoute(AGENT_WORKSPACE_ROUTES.connectors)
  }, [])

  return {
    // Derived route (single-writer projection of the active tab).
    navItem,
    // Universal tab store.
    workspaceTabs,
    setWorkspaceTabs,
    getWorkspaceTabsSnapshot,
    transitionWorkspaceTabs,
    navigationIntentSequence,
    beginUserNavigationIntent,
    isNavigationIntentCurrent,
    beginConfirmedGfsResourceNavigation,
    isGfsResourceNavigationCurrent,
    activateGfsResourceNavigation,
    completeGfsResourceNavigationPreview,
    selectWorkspaceTabById,
    activeTab,
    nextWorkspaceTabId,
    appsPickerActive,
    showAppsPicker,
    clearAppsPicker,
    resetSessionNavigation,
    captureWorkspaceNavigation,
    restoreWorkspaceNavigation,
    isComposerOwnerLive,
    liveComposerOwnerIds,
    activateChatTab,
    getComposerOwnerAgent,
    prepareDrawerBlankChatTab,
    getWorkspaceTabs,
    isCurrentBlankDraftOwner,
    publishFirstSendChat,
    rememberDrawerChatTab,
    rememberDrawerChatBinding,
    lastActiveChatTabId,
    openFilesSection,
    openPreviewSection,
    openSessionsSection,
    setSessionsFilter,
    // Agent/chat selection state (stays here through this slice; §4).
    selectedAgent,
    agentWorkspaceAgent,
    selectedAgentRoute,
    setSelectedAgent,
    setAgentWorkspaceAgent,
    setSelectedAgentRoute,
    handleNavSelect,
    handleBackToAgents,
  }
}
