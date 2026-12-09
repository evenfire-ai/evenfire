import { useCallback, useEffect, useMemo, useState } from 'react'
import type { RefObject } from 'react'
import { useAgentChatActionsContext } from '@contexts/AgentChatActionsContext'
import { makeTaskKey } from '@contexts/AgentTaskTrackerContext'
import { useAuthContext } from '@contexts/AuthContext'
import { useChatListContext } from '@contexts/ChatListContext'
import { useMcpRuntimeContext } from '@contexts/McpRuntimeContext'
import { useNavigationContext } from '@contexts/NavigationContext'
import { DataTable, EmptyState, IconButton, StatusBanner } from '@components/Common'
import { PageBreadcrumb } from '@components/PageBreadcrumb'
import type { PageBreadcrumbItem } from '@components/PageBreadcrumb/types'
import { ResourceBreadcrumbSwitcher } from '@components/ResourceBreadcrumbSwitcher'
import { IconAgents } from '@components/SidebarNav/icons'
import { useAgentsDataController } from '@hooks/domain/useAgentsDataController'
import {
  type ConnectorActionInput,
  isActionableConnector,
  useConnectorsController,
} from '@hooks/domain/useConnectorsController'
import { useContextsDataController } from '@hooks/domain/useContextsDataController'
import { useMcpServersDataController } from '@hooks/domain/useMcpServersDataController'
import { useTeamsDataController } from '@hooks/domain/useTeamsDataController'
import { deriveConnectorRows } from '@lib/connectorRows'
import { openConversationTitle } from '@lib/conversationEntry'
import { deriveScopedMembers } from '@lib/scopedMembers'
import type { ScopedMemberContextDetails, ScopedMemberTeamRow } from '@lib/scopedMembers.types'
import type { AgentWorkspaceRoute } from '../../uiTypes'
import { McpServerHealthTable } from '../McpServerHealthTable'
import type { McpServerConnectorAction } from '../McpServerHealthTable.types'
import { SharedFilesTab } from '../SharedFilesTab'
import { ActivityDashboard } from './ActivityDashboard'
import { AgentTitleSelector } from './AgentTitleSelector'
import { ChatThread } from './ChatThread'
import { ComposerPanel } from './ComposerPanel'
import { ContextWindowIndicator } from './ContextWindowIndicator'
import { ConversationActions } from './ConversationActions'
import { FallbackBadge } from './FallbackBadge'
import { SessionTokensIndicator } from './SessionTokensIndicator'
import { AGENT_ROUTE_LABELS, AGENT_ROUTE_OPTIONS } from './agentRoutes'

const CHAT_SCROLL_TO_BOTTOM_SHOW_DELAY_MS = 250

type AgentWorkspaceMode = 'agents' | 'chat'

type AgentWorkspaceProps = {
  mode?: AgentWorkspaceMode
  scrollContainerRef: RefObject<HTMLElement | null>
}

function AgentHero({
  agentName,
  subtitle,
  subtitleTone = 'body',
}: {
  agentName: string | null
  subtitle: string
  subtitleTone?: 'body' | 'eyebrow'
}) {
  return (
    <div className="agent-details-hero agent-details-hero--flush">
      <span className="agent-details-avatar" aria-hidden="true">
        <IconAgents />
      </span>
      <div className="agent-details-identity">
        <strong className="agent-details-name">{agentName || 'Agent'}</strong>
        <span
          className={
            subtitleTone === 'eyebrow' ? 'agent-details-eyebrow' : 'agent-details-subtitle'
          }
        >
          {subtitle}
        </span>
      </div>
    </div>
  )
}

export function AgentWorkspace({ mode = 'agents', scrollContainerRef }: AgentWorkspaceProps) {
  const {
    selectedAgent,
    agentWorkspaceAgent,
    selectedAgentRoute,
    handleBackToAgents: onBackToAgents,
    handleOpenAgentWorkspace: onOpenAgentWorkspace,
    handleSelectChatAgent: onSelectChatAgent,
  } = useNavigationContext()
  const isChatMode = mode === 'chat'
  // Chat follows the conversation agent. The agents section follows the agent
  // opened from the fleet, which the side chat does not change.
  const viewedAgent = isChatMode ? selectedAgent : agentWorkspaceAgent
  const { agentNames } = useAgentsDataController()
  const { me } = useAuthContext()
  const {
    accessCatalog,
    loading: contextsLoading,
    error: contextsError,
  } = useContextsDataController()
  const {
    teams,
    teamMembers,
    teamDirectory,
    ensureHydrated: ensureTeamsHydrated,
    loading: teamsLoading,
    error: teamsError,
  } = useTeamsDataController()
  const currentTeamId = String(me?.teamId ?? '').trim()
  const { agentContextByName, agentDisplayByName, selectedAgentMcpServers } =
    useMcpServersDataController({
      selectedAgent: viewedAgent,
    })
  const { sessionStateByChatId, activeChatId, chatList, latestChatSessions } = useChatListContext()
  const activeSessionState = activeChatId ? sessionStateByChatId[activeChatId] : undefined
  const { hostRuntimeStatus } = useMcpRuntimeContext()
  const { scrollChatToBottom } = useAgentChatActionsContext()
  // Connectors action controller (spec §5.E). Its own observer over the shared,
  // app-coordinated `connectors` query cache — same pattern McpServersPage uses.
  // `pendingKey`/`authorize`/`disconnect` MUST come from this same instance so
  // the busy spinner and the action stay paired.
  const {
    agents: connectorAgents,
    pendingKey: connectorPendingKey,
    actionError: connectorActionError,
    authorize: authorizeConnector,
    disconnect: disconnectConnector,
  } = useConnectorsController()

  const [chatScrollNavVisible, setChatScrollNavVisible] = useState(true)
  const [scrollToBottomChatId, setScrollToBottomChatId] = useState<string | null>(null)
  const [delayedScrollToBottomChatId, setDelayedScrollToBottomChatId] = useState<string | null>(
    null
  )

  const mcpHealthNow = undefined

  const handleScrollPositionChange = useCallback(
    (isScrolledAwayFromBottom: boolean) => {
      setScrollToBottomChatId(isScrolledAwayFromBottom ? activeChatId : null)
    },
    [activeChatId]
  )

  const showScrollToBottom = Boolean(activeChatId) && scrollToBottomChatId === activeChatId
  const showDelayedScrollToBottom =
    Boolean(activeChatId) && delayedScrollToBottomChatId === activeChatId

  useEffect(() => {
    if (!showScrollToBottom) {
      setDelayedScrollToBottomChatId(null)
      return
    }

    const chatId = activeChatId
    const timeoutId = window.setTimeout(
      () => setDelayedScrollToBottomChatId(chatId),
      CHAT_SCROLL_TO_BOTTOM_SHOW_DELAY_MS
    )
    return () => window.clearTimeout(timeoutId)
  }, [activeChatId, showScrollToBottom])

  const selectedAgentMcpServerNames = viewedAgent
    ? selectedAgentMcpServers.map(server => server.name)
    : []

  // OAuth Authorize/Disconnect actions for THIS agent's connectors, keyed by
  // mcp-server name so the health table can join them onto its rows. Reuse the
  // shared `deriveConnectorRows` fold (one row per (connector, agent), canonical
  // status stamped) filtered to `selectedAgent`, keeping only actionable
  // (oauth-governed) connectors — a `no_oauth` row is Secret-managed and has no
  // button. Busy is anchored to the GRANT (`pendingKey === grantKey`) so a shared
  // grant shows every sibling busy, exactly like McpServersPage.
  //
  // Join invariant: the button surfaces on the health table's rows, which are the
  // agent's MAPPED mcp-servers (`selectedAgentMcpServers`). Mapping is independent
  // of authorization, so a mapped-but-unauthorized oauth server (`requires_setup`)
  // still has a health row and therefore an Authorize button — the case this fix
  // restores. A connector that `listConnectors` reports but the catalog does not
  // map to this agent is intentionally NOT this agent's connector and shows no row
  // here. Two cases lack this agent's mapped rows. While the catalog is
  // mid-hydration (`selectedAgentMcpServerMappingAvailable` false) there are no
  // rows and thus no buttons, until the post-auth bootstrap populates the
  // catalog. A selected agent the catalog does not list shows the global
  // preview rows when that preview is available, and no rows otherwise, for as
  // long as the catalog omits it.
  const connectorActionsByName = useMemo(() => {
    if (!viewedAgent) return undefined
    const map = new Map<string, McpServerConnectorAction>()
    for (const row of deriveConnectorRows(connectorAgents)) {
      if (row.agentName !== viewedAgent) continue
      if (!isActionableConnector(row.connector)) continue
      const actionInput: ConnectorActionInput = {
        agentName: row.agentName,
        contextRef: row.contextRef,
        connector: row.connector,
      }
      map.set(row.connector.name, {
        actionInput,
        authorized: row.connector.status === 'authorized',
        busy: connectorPendingKey === row.grantKey,
      })
    }
    return map
  }, [connectorAgents, viewedAgent, connectorPendingKey])
  const selectedAgentContext = viewedAgent
    ? String(agentContextByName[viewedAgent] || '').trim()
    : ''
  // Visible agent name (spec.host) for the workspace hero title. `viewedAgent`
  // may be absent from the catalog, so `agentDisplayByName` can miss it — the
  // single sanctioned fallback (Decision #6) then keeps the identifier.
  // Display-only: lookups/actions keep using `viewedAgent`.
  const selectedAgentDisplay = viewedAgent
    ? (agentDisplayByName[viewedAgent] ?? viewedAgent)
    : null

  // Members tab (spec §5.C). The context detail the projection needs is
  // reachable from the same app-coordinated caches AgentWorkspace already reads:
  //  - availableToUser/availableToTeam/userId derive from the access catalog
  //    (useContextsDataController) given the agent's contextRef;
  //  - the mapped teams and their members come from the team directory
  //    (useTeamsDataController).
  // No new fetch/IPC — this is a pure projection over cached data (deriveScopedMembers).
  const agentContextRef = selectedAgentContext || null
  const memberContextDetails = useMemo<ScopedMemberContextDetails>(() => {
    if (!agentContextRef || !accessCatalog) return null
    return {
      availableToUser: accessCatalog.userContextIds.includes(agentContextRef),
      availableToTeam: accessCatalog.teamContextIds.includes(agentContextRef),
      userId: accessCatalog.userId,
    }
  }, [accessCatalog, agentContextRef])
  const currentTeam = useMemo(
    () => teams.find(team => team.id === currentTeamId) ?? null,
    [teams, currentTeamId]
  )
  const memberTeamRows = useMemo<ScopedMemberTeamRow[]>(() => {
    if (!agentContextRef) return []
    const rowsByTeamId = new Map<string, ScopedMemberTeamRow>()
    // Iterate teams alphabetically by name so members list in a stable,
    // human-friendly order — parity with the previous ContextDetailsPage panel,
    // which sorted contextTeamRows by team.name. deriveScopedMembers preserves
    // insertion order, so the ordering guarantee lives here at the call site.
    const teamsByName = [...teams].sort((a, b) => a.name.localeCompare(b.name))
    for (const team of teamsByName) {
      const entry = teamDirectory[team.id]
      if (!entry?.contextIds.includes(agentContextRef)) continue
      rowsByTeamId.set(team.id, { members: entry.members || [] })
    }
    if (memberContextDetails?.availableToTeam && currentTeam && !rowsByTeamId.has(currentTeam.id)) {
      rowsByTeamId.set(currentTeam.id, { members: teamMembers })
    }
    return [...rowsByTeamId.values()]
  }, [
    agentContextRef,
    currentTeam,
    memberContextDetails?.availableToTeam,
    teamDirectory,
    teamMembers,
    teams,
  ])
  const scopedMembers = useMemo(
    () => deriveScopedMembers(memberContextDetails, memberTeamRows, me),
    [memberContextDetails, memberTeamRows, me]
  )

  const isChatScrollNavMode = isChatMode && Boolean(activeChatId)
  const rootBreadcrumbLabel = mode === 'chat' ? 'Chat' : 'Agents'
  // The leading crumb of the chat route always goes to a fresh conversation with
  // the selected agent: the plain "Chat" root on the new-chat landing, and the
  // agent itself inside an open conversation — the agent is what the user goes
  // back to.
  const backToNewConversation = () => {
    if (viewedAgent) onSelectChatAgent(viewedAgent, { selectLatest: false })
  }
  const rootBreadcrumbItem: PageBreadcrumbItem =
    mode === 'chat' && viewedAgent
      ? {
          label: isChatScrollNavMode ? selectedAgentDisplay || 'Agent' : rootBreadcrumbLabel,
          onClick: backToNewConversation,
        }
      : { label: rootBreadcrumbLabel }
  const routeSubtitle =
    selectedAgentRoute === 'mcp-servers'
      ? 'Connector health and mappings for this agent.'
      : selectedAgentRoute === 'members'
        ? 'People with access to this agent through its context.'
        : selectedAgentRoute === 'shared-files'
          ? 'Agent files available through this agent.'
          : 'Recent conversations, messages, tool calls, and errors.'

  const agentOptions = useMemo(
    // id stays the identifier (drives selection/matching); label shows the
    // display name (spec.host) with the single sanctioned fallback (Decision #6).
    () =>
      agentNames.map(agentName => ({
        id: agentName,
        label: agentDisplayByName[agentName] ?? agentName,
      })),
    [agentNames, agentDisplayByName]
  )
  const routeOptions = useMemo(
    () => AGENT_ROUTE_OPTIONS.map(route => ({ id: route, label: AGENT_ROUTE_LABELS[route] })),
    []
  )

  // Agent selector dropdown for the new-chat greeting title row. Each row has two
  // targets: the agent NAME (click → start/switch a chat with that agent) and
  // the 3-dots (click → open a sections sub-menu: Connectors / Members /
  // Agent Files / Activity, navigating into that agent's workspace without
  // switching the chat).
  const agentSwitcherLabel = (
    <AgentTitleSelector
      ariaLabel={isChatMode ? 'Switch chat agent' : 'Switch agent'}
      emptyLabel="No agents"
      options={agentOptions}
      selectedId={viewedAgent ?? ''}
      selectedLabel={selectedAgentDisplay ?? ''}
      onSelectAgent={agentName => {
        if (isChatMode) {
          onSelectChatAgent(agentName, { selectLatest: false })
          return
        }
        onOpenAgentWorkspace(agentName, selectedAgentRoute)
      }}
      onOpenRoute={(agentName, route) => {
        onOpenAgentWorkspace(agentName, route)
      }}
    />
  )

  const routeSwitcherLabel = (
    <ResourceBreadcrumbSwitcher
      ariaLabel="Switch agent section"
      emptyLabel="No sections"
      options={routeOptions}
      selectedId={selectedAgentRoute}
      selectedLabel={AGENT_ROUTE_LABELS[selectedAgentRoute]}
      onSelect={route => {
        if (viewedAgent) {
          onOpenAgentWorkspace(viewedAgent, route as AgentWorkspaceRoute)
        }
      }}
    />
  )

  // Agents-mode agent crumb: the display name (spec.host) with the identifier as
  // the single sanctioned fallback (Decision #6); clicking opens the agent's
  // latest conversation.
  const agentBreadcrumbLabel = selectedAgentDisplay || 'Agent'
  const agentBreadcrumbItem: PageBreadcrumbItem =
    mode === 'agents' && viewedAgent
      ? {
          label: agentBreadcrumbLabel,
          onClick: () => onSelectChatAgent(viewedAgent),
        }
      : {
          label: agentBreadcrumbLabel,
        }

  // Chat-mode current crumb inside an open conversation: its title, and the
  // actions that act on it (see ConversationActions). The new-chat landing has
  // no conversation, so it keeps only the root crumb and its own agent selector.
  const openConversation =
    isChatScrollNavMode && viewedAgent && activeChatId
      ? {
          agentRef: viewedAgent,
          chatId: activeChatId,
          title: openConversationTitle(chatList, latestChatSessions, viewedAgent, activeChatId),
        }
      : null

  useEffect(() => {
    setChatScrollNavVisible(true)
  }, [viewedAgent])

  // The Members tab reads the team directory (see memberTeamRows). It is an
  // app-coordinated query, so a deep-link straight into the Members tab may
  // arrive before the post-paint bootstrap hydrated it — ensure it once here.
  useEffect(() => {
    if (!isChatMode && selectedAgentRoute === 'members') {
      void ensureTeamsHydrated()
    }
  }, [ensureTeamsHydrated, isChatMode, selectedAgentRoute])

  useEffect(() => {
    if (!isChatScrollNavMode) {
      setChatScrollNavVisible(true)
      return
    }

    const contentPanel = scrollContainerRef.current
    if (!contentPanel) return

    let lastScrollTop = contentPanel.scrollTop
    const onScroll = () => {
      const nextScrollTop = contentPanel.scrollTop
      const scrollDelta = nextScrollTop - lastScrollTop
      const nearTop = nextScrollTop <= 24

      if (nearTop) {
        setChatScrollNavVisible(true)
      } else if (scrollDelta > 4) {
        setChatScrollNavVisible(false)
      } else if (scrollDelta < -2) {
        setChatScrollNavVisible(true)
      }

      lastScrollTop = nextScrollTop
    }

    contentPanel.addEventListener('scroll', onScroll, { passive: true })
    return () => contentPanel.removeEventListener('scroll', onScroll)
  }, [isChatScrollNavMode, scrollContainerRef])

  return (
    <section
      className={`agent-page${isChatScrollNavMode ? ' agent-page--chat-scroll-nav' : ''}${
        chatScrollNavVisible ? ' chat-scroll-nav-visible' : ''
      }`}
    >
      <div className="agent-workspace-shell page-card">
        <div className="agent-chat-nav-stack">
          <div className="agent-workspace-head">
            <div className="agent-workspace-head-row">
              <div className="agent-workspace-heading-stack">
                <PageBreadcrumb
                  ariaLabel={mode === 'chat' ? 'Chat breadcrumb' : 'Agent breadcrumb'}
                  items={[
                    ...(mode === 'agents'
                      ? [{ label: rootBreadcrumbLabel, onClick: onBackToAgents }]
                      : [rootBreadcrumbItem]),
                    // Chat-mode breadcrumb rules:
                    //  - New-chat landing (no active chat): the agent selector
                    //    lives in the title row, so the breadcrumb shows ONLY the
                    //    root "Chat" item.
                    //  - Open conversation: the agent crumb (back to a fresh
                    //    conversation with it) + the conversation title with its
                    //    actions (see ConversationActions).
                    ...(mode === 'agents'
                      ? [agentBreadcrumbItem, { label: routeSwitcherLabel }]
                      : openConversation
                        ? [
                            {
                              // Keyed by the conversation: its dialogs act on the
                              // conversation whose title they opened with.
                              label: (
                                <ConversationActions
                                  agentRef={openConversation.agentRef}
                                  chatId={openConversation.chatId}
                                  key={makeTaskKey(
                                    openConversation.agentRef,
                                    openConversation.chatId
                                  )}
                                  title={openConversation.title}
                                />
                              ),
                            },
                          ]
                        : []),
                  ]}
                />
                {isChatMode && activeChatId && (
                  <div className="agent-chat-indicators-row">
                    {activeSessionState?.tokens && (
                      <SessionTokensIndicator tokens={activeSessionState.tokens} />
                    )}
                    {viewedAgent && (
                      <ContextWindowIndicator
                        agentRef={viewedAgent}
                        chatId={activeChatId}
                        turnSignal={activeSessionState?.tokens?.input}
                      />
                    )}
                    <FallbackBadge servedBy={hostRuntimeStatus?.servedBy} />
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>

        <div
          className={`agent-workspace-body-slot${
            isChatMode && activeChatId ? ' agent-workspace-body-slot--session' : ''
          }`}
        >
          {!isChatMode && selectedAgentRoute === 'mcp-servers' && (
            <section className="agent-mcp-panel" aria-label="Agent connectors">
              <AgentHero agentName={selectedAgentDisplay} subtitle={routeSubtitle} />

              {/* Parity with McpServersPage: the controller never rejects and
                  records any write failure in `actionError`, so both mounts of
                  it must surface that error — otherwise a failed
                  authorize/disconnect from this panel is silent (R1-B1). */}
              {connectorActionError ? (
                <StatusBanner tone="error">{connectorActionError}</StatusBanner>
              ) : null}

              <McpServerHealthTable
                hostRef={viewedAgent ?? ''}
                mcpServerNames={selectedAgentMcpServerNames}
                status={hostRuntimeStatus}
                now={mcpHealthNow}
                alwaysExpanded
                connectorActions={connectorActionsByName}
                onAuthorize={input => {
                  // Failures surface via `connectorActionError`; the hook never
                  // rejects, so there is nothing to catch here.
                  void authorizeConnector(input)
                }}
                onDisconnect={input => {
                  void disconnectConnector(input)
                }}
              />
            </section>
          )}

          {!isChatMode && selectedAgentRoute === 'members' && (
            <section className="agent-workspace-panel" aria-label="Agent members">
              <AgentHero agentName={selectedAgentDisplay} subtitle={routeSubtitle} />

              {(contextsError || teamsError) && !scopedMembers.length ? (
                // Error before loading/content: a failed access-catalog or team
                // directory read otherwise rendered a permanent "No members".
                <StatusBanner tone="error">{contextsError ?? teamsError}</StatusBanner>
              ) : (contextsLoading || teamsLoading) && !scopedMembers.length ? (
                <EmptyState title="Loading" body="Fetching members…" />
              ) : scopedMembers.length ? (
                <DataTable className="agent-members-data-table">
                  <thead>
                    <tr>
                      <th className="da-table__col-header" scope="col">
                        Member
                      </th>
                      <th className="da-table__col-header" scope="col">
                        Email
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {scopedMembers.map(member => (
                      <tr key={member.id}>
                        <td className="da-table__cell">
                          <span className="context-members-name">{member.label}</span>
                        </td>
                        <td className="da-table__cell">
                          <span className="context-members-email">{member.secondary || '-'}</span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </DataTable>
              ) : (
                <EmptyState
                  title="No members"
                  body="No members are available for this agent in the current API scope."
                />
              )}
            </section>
          )}

          {!isChatMode && selectedAgentRoute === 'shared-files' && (
            <section className="agent-workspace-panel" aria-label="Agent files">
              <AgentHero agentName={selectedAgentDisplay} subtitle={routeSubtitle} />

              {selectedAgentContext ? (
                <SharedFilesTab contextId={selectedAgentContext} />
              ) : (
                <EmptyState
                  title="No agent files"
                  body="No context is currently mapped to this agent."
                />
              )}
            </section>
          )}

          {!isChatMode && selectedAgentRoute === 'activity' && (
            <section className="agent-workspace-panel" aria-label="Agent activity">
              <AgentHero agentName={selectedAgentDisplay} subtitle={routeSubtitle} />

              <ActivityDashboard />
            </section>
          )}

          {isChatMode && !activeChatId && (
            <div className="agent-workspace-new-chat">
              <div className="agent-workspace-greeting-row">
                <h2 className="agent-workspace-greeting">Start a new conversation with:</h2>
                {agentSwitcherLabel}
              </div>
              <ComposerPanel inline />
            </div>
          )}
          {isChatMode && (
            <div className="chat-thread-container">
              <ChatThread
                onScrollPositionChange={handleScrollPositionChange}
                agentContextByName={agentContextByName}
              />
              {showDelayedScrollToBottom && (
                <div className="chat-scroll-to-bottom">
                  <IconButton
                    className="chat-scroll-to-bottom-button"
                    color="neutral"
                    label="Scroll to latest messages"
                    onClick={scrollChatToBottom}
                    size="sm"
                    variant="solid"
                  >
                    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                      <path d="M12 4v14" />
                      <path d="m6 12 6 6 6-6" />
                    </svg>
                  </IconButton>
                </div>
              )}
            </div>
          )}
          {isChatMode && activeChatId && (
            <div className="agent-chat-composer-dock">
              {activeSessionState?.offlineMode || activeSessionState?.syncing ? (
                <div
                  className={`agent-chat-sync-indicator${
                    activeSessionState.offlineMode ? ' agent-chat-sync-indicator--offline' : ''
                  }`}
                  role="status"
                  aria-live="polite"
                >
                  <span className="agent-chat-sync-indicator-dot" aria-hidden="true" />
                  {activeSessionState.offlineMode ? 'Offline — showing cached chat' : 'Syncing…'}
                </div>
              ) : null}
              <ComposerPanel />
            </div>
          )}
        </div>

        {hostRuntimeStatus?.degraded?.reason === 'llm_key_missing' ? (
          <div className="degraded-banner" role="alert" data-testid="host-degraded-banner">
            <strong>This agent is degraded.</strong> {hostRuntimeStatus.degraded.message}{' '}
            <span>
              Open the Control UI &rarr; LLM Secrets tab and ensure <code>{viewedAgent}</code>
              &rsquo;s referenced Secret has the matching provider key. The agent will recover
              within a second.
            </span>
          </div>
        ) : null}
      </div>
    </section>
  )
}
