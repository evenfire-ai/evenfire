import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useAgentChatActionsContext } from '@contexts/AgentChatActionsContext'
import { makeTaskKey } from '@contexts/AgentTaskTrackerContext/types'
import { useAuthContext } from '@contexts/AuthContext'
import { useChatListContext } from '@contexts/ChatListContext'
import { useNavigationContext } from '@contexts/NavigationContext'
import { ChatDeleteConfirmation } from '@components/ChatDeleteConfirmation'
import { Button, IconButton, MenuItem, NavItem as NavItemControl } from '@components/Common'
import { useGfsActionHost } from '@components/GfsActionHost/context'
import { ChatStateBadge } from '@components/agents/ChatStateBadge'
import { DESKTOP_ROUTES, SIDEBAR_SESSION_PREVIEW_LIMIT } from '@constants/navigation'
import { useAgentsDataController } from '@hooks/domain/useAgentsDataController'
import { useClickOutside } from '@hooks/useClickOutside'
import { useConfirmedChatDelete } from '@hooks/useConfirmedChatDelete'
import { formatDesktopAppVersionTooltip, useDesktopAppInfo } from '@hooks/useDesktopAppInfo'
import { useInlineRename } from '@hooks/useInlineRename'
import {
  agentDisplayLabels,
  sessionDisplayLabels,
  sessionPresentationKey,
} from '@lib/agentDisplayLabels'
import type { NavItem } from '@/uiTypes'
import { FileExplorerTree } from './FileExplorerTree'
import {
  IconAgents,
  IconChat,
  IconChevronRight,
  IconConnectors,
  IconHardDrive,
  IconMoreHorizontal,
  IconNewChat,
  IconSandboxUi,
  IconSettings,
  IconWorkflows,
} from './icons'
import type { SidebarNavProps } from './types'

const COMPACT_SIDEBAR_OPEN_CLASS = 'compact-sidebar-open'
const SESSION_KEY_SEPARATOR = '\u001f'

export function SidebarNav({
  navItem,
  collapsed,
  compactMode,
  compactMenuOpen,
  onCompactMenuOpenChange,
  resize,
  activeSandboxUiApp,
  availableSandboxUiApps,
  onCollapsedChange,
  onNewChat,
  onOpenSandboxUiApp,
  onSettingsMenuOpenChange,
  onSelect,
  onOpenFilesSection,
  onVisibleExpandedFoldersChange,
  onGfsMenuOpenChange,
  onOpenPreviewSection,
  pushToast,
  toggleRequestId = 0,
}: SidebarNavProps) {
  const isCollapsed = collapsed && !compactMode
  const { busy, me, handleLogout: onLogout } = useAuthContext()
  const { activeChatId, latestChatSessions, latestChatSessionsLoading, sessionStateByChatKey } =
    useChatListContext()
  const { handleRenameChatForAgent: onRenameChatForAgent } = useAgentChatActionsContext()
  // A session row is labelled with the catalog display name; an agent the
  // catalog has no name for keeps its identifier, as on the other surfaces.
  const { agentDisplayByName } = useAgentsDataController()
  const { selectedAgent, handleSelectChatAgent: onSelectChatAgent } = useNavigationContext()
  const gfsDialogShown = useGfsActionHost()?.dialogShown ?? false
  const [settingsMenuOpen, setSettingsMenuOpen] = useState(false)
  const [chatSessionsOpen, setChatSessionsOpen] = useState(true)
  const [appsOpen, setAppsOpen] = useState(true)
  // Collapsed by default: opening it triggers the "Shared with me" discovery
  // fetch, so it stays inert until the user reaches for the file tree.
  const [filesExplorerOpen, setFilesExplorerOpen] = useState(false)
  const [sessionMenuId, setSessionMenuId] = useState<string | null>(null)
  const sessionOptionsTriggerRef = useRef<HTMLButtonElement | null>(null)
  const deleteConfirmation = useConfirmedChatDelete()
  const renameTriggerRef = useRef<HTMLButtonElement | null>(null)
  const renameSessionKeyRef = useRef<string | null>(null)
  const rename = useInlineRename({
    returnFocusToRef: renameTriggerRef,
    onRename: (key, nextTitle) => {
      const [agentRef, chatId, extra] = key.split(SESSION_KEY_SEPARATOR)
      if (!agentRef || !chatId || extra !== undefined) {
        return Promise.reject(new Error('Invalid session key'))
      }
      return onRenameChatForAgent(agentRef, chatId, nextTitle)
    },
    onRejected: () => pushToast('Could not rename the session.', 'error'),
  })
  const lastToggleRequestIdRef = useRef(0)
  const desktopAppInfo = useDesktopAppInfo()
  const desktopVersionTooltip = formatDesktopAppVersionTooltip(desktopAppInfo)
  const sidebarRef = useRef<HTMLElement | null>(null)
  const settingsMenuRef = useRef<HTMLDivElement | null>(null)
  const settingsTriggerRef = useRef<HTMLButtonElement | null>(null)
  const sessionsRef = useRef<HTMLDivElement | null>(null)
  const updateSettingsMenuOpen = React.useCallback(
    (open: boolean) => {
      setSettingsMenuOpen(open)
      onSettingsMenuOpenChange?.(open)
    },
    [onSettingsMenuOpenChange]
  )
  const closeCompactMenu = React.useCallback(
    (closeFocus?: 'preserve-destination-focus') => {
      updateSettingsMenuOpen(false)
      onCompactMenuOpenChange(false, closeFocus)
    },
    [onCompactMenuOpenChange, updateSettingsMenuOpen]
  )
  const previousCompactModeRef = useRef(compactMode)

  useEffect(() => {
    if (compactMode && !previousCompactModeRef.current && !compactMenuOpen) {
      updateSettingsMenuOpen(false)
    }
    if (!compactMode && previousCompactModeRef.current) {
      updateSettingsMenuOpen(false)
    }
    previousCompactModeRef.current = compactMode
  }, [compactMenuOpen, compactMode, updateSettingsMenuOpen])

  const requestDeleteSession = (session: { agentRef: string; id: string; title: string }) => {
    setSessionMenuId(null)
    void deleteConfirmation.request({
      agentRef: session.agentRef,
      chatId: session.id,
      title: session.title,
      returnFocusTo: sessionOptionsTriggerRef.current,
      fallbackFocusWithin: sidebarRef.current?.querySelector<HTMLElement>('.sidebar-menu-surface'),
    })
  }

  useClickOutside(settingsMenuRef, settingsMenuOpen, () => {
    updateSettingsMenuOpen(false)
  })
  useClickOutside(sessionsRef, Boolean(sessionMenuId), () => setSessionMenuId(null))

  useEffect(() => {
    if (toggleRequestId <= lastToggleRequestIdRef.current) return
    lastToggleRequestIdRef.current = toggleRequestId
    if (compactMode && compactMenuOpen) closeCompactMenu()
    else if (compactMode) onCompactMenuOpenChange(true)
    else onCollapsedChange(!collapsed)
  }, [
    collapsed,
    compactMenuOpen,
    compactMode,
    closeCompactMenu,
    onCollapsedChange,
    onCompactMenuOpenChange,
    toggleRequestId,
  ])

  const email = me?.email
  const displayName = me?.name || email?.split('@')[0] || 'Unknown'
  const initials = useMemo(() => {
    const fullName = me?.name?.trim() || ''
    if (fullName) {
      const parts = fullName.split(/\s+/).filter(Boolean)
      if (parts.length >= 2) {
        const first = parts[0] || ''
        const last = parts[parts.length - 1] || ''
        return `${first.charAt(0)}${last.charAt(0)}`.toUpperCase()
      }
      return fullName.slice(0, 2).toUpperCase()
    }
    const local = email?.split('@')[0]?.trim() || ''
    return (local.slice(0, 2) || '?').toUpperCase()
  }, [email, me?.name])

  useEffect(() => {
    return () => {
      onSettingsMenuOpenChange?.(false)
    }
  }, [onSettingsMenuOpenChange])

  useEffect(() => {
    if (typeof document === 'undefined') return
    const previousOverflow = document.body.style.overflow
    document.body.classList.toggle(COMPACT_SIDEBAR_OPEN_CLASS, compactMenuOpen)
    if (compactMenuOpen) document.body.style.overflow = 'hidden'
    return () => {
      document.body.classList.remove(COMPACT_SIDEBAR_OPEN_CLASS)
      document.body.style.overflow = previousOverflow
    }
  }, [compactMenuOpen])

  useEffect(() => {
    // The host's dialogs listen on window, after this document listener: while
    // one is shown, or its action runs, the drawer must not take Escape from it.
    if (!compactMenuOpen || gfsDialogShown) return undefined
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      closeCompactMenu()
    }
    document.addEventListener('keydown', handleEscape)
    return () => document.removeEventListener('keydown', handleEscape)
  }, [closeCompactMenu, compactMenuOpen, gfsDialogShown])

  const primaryItems: Array<{ id: NavItem; label: string; testId: string; icon: React.ReactNode }> =
    useMemo(
      () => [
        {
          id: DESKTOP_ROUTES.chat,
          label: 'Chat',
          testId: 'nav-chat',
          icon: <IconChat />,
        },
        {
          id: DESKTOP_ROUTES.apps,
          label: 'Apps',
          testId: 'nav-sandbox-ui',
          icon: <IconSandboxUi />,
        },
      ],
      []
    )

  const dataRouteItems: Array<{
    id: NavItem
    label: string
    testId: string
    icon: React.ReactNode
  }> = useMemo(
    () => [
      {
        id: DESKTOP_ROUTES.agents,
        label: 'Agents',
        testId: 'nav-agents',
        icon: <IconAgents />,
      },
      {
        id: DESKTOP_ROUTES.connectors,
        label: 'Connectors',
        testId: 'nav-mcp-servers',
        icon: <IconConnectors />,
      },
      {
        id: DESKTOP_ROUTES.plugins,
        label: 'Plugins',
        testId: 'nav-workflows',
        icon: <IconWorkflows />,
      },
    ],
    []
  )

  const dataMenuActive = dataRouteItems.some(item => item.id === navItem)
  const settingsMenuActive = navItem === DESKTOP_ROUTES.settings || dataMenuActive
  const sessionAgentLabels = useMemo(
    () =>
      agentDisplayLabels(
        [
          ...Object.keys(agentDisplayByName),
          ...latestChatSessions.map(session => session.agentRef),
        ],
        agentDisplayByName
      ),
    [agentDisplayByName, latestChatSessions]
  )

  const sessionLabels = useMemo(
    () => sessionDisplayLabels(latestChatSessions, sessionAgentLabels),
    [latestChatSessions, sessionAgentLabels]
  )

  const visibleLatestChatSessions = useMemo(
    () => latestChatSessions.slice(0, SIDEBAR_SESSION_PREVIEW_LIMIT),
    [latestChatSessions]
  )
  const latestSessionsToggleVisible = latestChatSessions.length > SIDEBAR_SESSION_PREVIEW_LIMIT

  const handleSelect = (item: NavItem) => {
    onSelect(item)
    closeCompactMenu()
    setSessionMenuId(null)
  }

  const handleFilesNavSelect = () => {
    handleSelect(DESKTOP_ROUTES.files)
    // The Files label doubles as the explorer's reveal: activating it both
    // focuses the files tab and exposes the tree. It only ever expands —
    // collapsing stays the chevron's job, so a second click never hides the
    // tree the user just opened. Skip the reveal while the sidebar is
    // collapsed: the tree cannot render there, so the flag would have no
    // visible effect and only defer its discovery fetch to a later expand.
    if (!isCollapsed) setFilesExplorerOpen(true)
  }

  const startSessionRename = (session: (typeof latestChatSessions)[number]) => {
    setSessionMenuId(null)
    renameSessionKeyRef.current = `${session.agentRef}${SESSION_KEY_SEPARATOR}${session.id}`
    rename.start(renameSessionKeyRef.current, session.title)
  }

  const handleLogoClick = () => {
    handleSelect(DESKTOP_ROUTES.chat)
  }

  const closeSettingsMenuWithFocus = () => {
    updateSettingsMenuOpen(false)
    settingsTriggerRef.current?.focus()
  }

  const handleSettingsMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || !settingsMenuOpen) return
    event.preventDefault()
    event.stopPropagation()
    closeSettingsMenuWithFocus()
  }

  return (
    <>
      <aside
        ref={sidebarRef}
        id="desktop-sidebar-navigation"
        aria-hidden={compactMode && !compactMenuOpen ? true : undefined}
        inert={compactMode && !compactMenuOpen ? true : undefined}
        className={`left-nav glass-card ${isCollapsed ? 'collapsed' : ''}${
          compactMenuOpen ? ' compact-open' : ''
        }`}
      >
        <button
          type="button"
          className="sidebar-mobile-backdrop"
          aria-label="Close navigation menu"
          onClick={() => {
            closeCompactMenu()
          }}
        />
        <div className="sidebar-logo">
          <button
            type="button"
            className="sidebar-logo-link"
            onClick={handleLogoClick}
            aria-label="Go to Chat"
            title={desktopVersionTooltip}
          >
            <img className="sidebar-logo-mark" src="./logo.svg" alt="" aria-hidden="true" />
            <img
              className="sidebar-logo-lockup sidebar-logo-lockup--light"
              src="./logotype-light.svg"
              alt=""
              aria-hidden="true"
            />
            <img
              className="sidebar-logo-lockup sidebar-logo-lockup--dark"
              src="./logotype-dark.svg"
              alt="Evenfire"
            />
          </button>
          <IconButton
            type="button"
            className="sidebar-compact-close"
            label="Close navigation menu"
            title="Close navigation menu"
            onClick={() => closeCompactMenu()}
            variant="ghost"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="m4 4 8 8M12 4l-8 8" />
            </svg>
          </IconButton>
          <IconButton
            type="button"
            className="sidebar-collapse-toggle"
            label={isCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            title={isCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            onClick={() => onCollapsedChange(!collapsed)}
            variant="ghost"
          >
            <svg
              className={`sidebar-collapse-icon${isCollapsed ? ' expanded' : ''}`}
              viewBox="0 0 16 16"
              aria-hidden="true"
            >
              <path d="m10 3-5 5 5 5" />
            </svg>
          </IconButton>
        </div>

        {!isCollapsed && !compactMode && resize ? (
          <div
            aria-label="Resize sidebar"
            aria-orientation="vertical"
            aria-valuemax={resize.maxWidth}
            aria-valuemin={192}
            aria-valuenow={resize.width}
            className="sidebar-resize-handle"
            onKeyDown={resize.onKeyDown}
            onLostPointerCapture={resize.onLostPointerCapture}
            onPointerCancel={resize.onPointerCancel}
            onPointerDown={resize.onPointerDown}
            onPointerMove={resize.onPointerMove}
            onPointerUp={resize.onPointerUp}
            role="separator"
            tabIndex={0}
          />
        ) : null}

        <div className="sidebar-menu-surface">
          <nav className="nav-links">
            {primaryItems.map(item => (
              <React.Fragment key={item.id}>
                <div
                  className={`nav-link nav-link--with-toggle${
                    item.id === DESKTOP_ROUTES.chat && !isCollapsed
                      ? ' nav-link--with-new-chat'
                      : ''
                  } ${navItem === item.id ? 'active' : ''}`}
                  title={isCollapsed ? item.label : undefined}
                  data-tooltip={item.label}
                >
                  <NavItemControl
                    data-testid={item.testId}
                    className="nav-link-main"
                    onClick={() => handleSelect(item.id)}
                    aria-label={item.label}
                    leadingIcon={item.icon}
                    trailingIcon={
                      <span className="nav-tooltip" role="tooltip">
                        {item.label}
                      </span>
                    }
                  >
                    {item.label}
                  </NavItemControl>
                  {item.id === DESKTOP_ROUTES.chat && !isCollapsed && (
                    <IconButton
                      className="nav-link-new-chat"
                      label="New chat"
                      title="New chat"
                      data-testid="nav-new-chat"
                      onClick={event => {
                        event.stopPropagation()
                        onNewChat()
                        closeCompactMenu('preserve-destination-focus')
                      }}
                      variant="ghost"
                    >
                      <IconNewChat />
                    </IconButton>
                  )}
                  <IconButton
                    className="nav-link-session-toggle"
                    label={
                      item.id === DESKTOP_ROUTES.chat
                        ? chatSessionsOpen
                          ? 'Collapse chat sessions'
                          : 'Expand chat sessions'
                        : appsOpen
                          ? 'Collapse apps'
                          : 'Expand apps'
                    }
                    aria-expanded={item.id === DESKTOP_ROUTES.chat ? chatSessionsOpen : appsOpen}
                    onClick={event => {
                      event.stopPropagation()
                      if (item.id === DESKTOP_ROUTES.chat) {
                        setChatSessionsOpen(open => !open)
                        setSessionMenuId(null)
                      } else {
                        setAppsOpen(open => !open)
                      }
                    }}
                    variant="ghost"
                  >
                    <IconChevronRight
                      className={
                        (item.id === DESKTOP_ROUTES.chat ? chatSessionsOpen : appsOpen)
                          ? 'expanded'
                          : ''
                      }
                    />
                  </IconButton>
                </div>

                {item.id === DESKTOP_ROUTES.chat && chatSessionsOpen && (
                  <div className="nav-latest-sessions" ref={sessionsRef}>
                    {latestChatSessionsLoading && !latestChatSessions.length ? (
                      <span className="nav-latest-sessions__empty">Loading sessions...</span>
                    ) : latestChatSessions.length ? (
                      <>
                        <div className="nav-latest-sessions__list">
                          {visibleLatestChatSessions.map(session => {
                            const presentation =
                              sessionLabels[sessionPresentationKey(session.agentRef, session.id)]!
                            const identityLabel = presentation.secondary
                            const sessionLabel = presentation.label
                            const sessionKey = `${session.agentRef}${SESSION_KEY_SEPARATOR}${session.id}`
                            const isActive =
                              navItem === DESKTOP_ROUTES.chat &&
                              selectedAgent === session.agentRef &&
                              activeChatId === session.id
                            const isMenuOpen = sessionMenuId === sessionKey
                            const isRenaming = rename.editingKey === sessionKey
                            return (
                              <div
                                key={sessionKey}
                                data-testid="latest-session-row"
                                data-agent-ref={session.agentRef}
                                data-chat-id={session.id}
                                aria-current={isActive ? 'true' : undefined}
                                className={`nav-latest-session${isActive ? ' active' : ''}`}
                                title={isCollapsed ? sessionLabel : undefined}
                              >
                                {isRenaming ? (
                                  <div className="nav-latest-session__main nav-latest-session__main--editing">
                                    <input
                                      ref={rename.inputRef}
                                      className="nav-latest-session__rename-input"
                                      aria-label="Rename session"
                                      value={rename.value}
                                      onChange={rename.onChange}
                                      onClick={event => event.stopPropagation()}
                                      onBlur={rename.onBlur}
                                      onKeyDown={rename.onKeyDown}
                                    />
                                  </div>
                                ) : (
                                  <button
                                    type="button"
                                    className="nav-latest-session__main"
                                    aria-label={`Open ${sessionLabel}`}
                                    onClick={() => {
                                      onSelectChatAgent(session.agentRef, {
                                        selectLatest: false,
                                        chatId: session.id,
                                        isRemote: session.remote === true,
                                        title: session.title,
                                      })
                                      closeCompactMenu()
                                      setSessionMenuId(null)
                                    }}
                                  >
                                    <span className="nav-latest-session__copy">
                                      <span className="nav-latest-session__title">
                                        {session.title}
                                      </span>
                                      <span
                                        className="nav-latest-session__agent"
                                        title={identityLabel}
                                      >
                                        {identityLabel}
                                      </span>
                                    </span>
                                  </button>
                                )}
                                {/* Badge cell always holds grid column 3. */}
                                <span className="nav-latest-session__badge">
                                  {!isRenaming && (
                                    <ChatStateBadge
                                      sessionState={
                                        sessionStateByChatKey[
                                          makeTaskKey(session.agentRef, session.id)
                                        ]
                                      }
                                      unreadTerminal={session.unreadTerminal === true}
                                    />
                                  )}
                                </span>
                                <IconButton
                                  ref={element => {
                                    if (renameSessionKeyRef.current === sessionKey)
                                      renameTriggerRef.current = element
                                  }}
                                  className="nav-latest-session__menu-button"
                                  label={`Session options for ${sessionLabel}`}
                                  aria-haspopup="menu"
                                  aria-expanded={isMenuOpen}
                                  onClick={event => {
                                    event.stopPropagation()
                                    sessionOptionsTriggerRef.current = event.currentTarget
                                    setSessionMenuId(isMenuOpen ? null : sessionKey)
                                  }}
                                  variant="ghost"
                                >
                                  <IconMoreHorizontal />
                                </IconButton>
                                {isMenuOpen && (
                                  <div className="nav-latest-session__menu" role="menu">
                                    <MenuItem
                                      role="menuitem"
                                      onClick={() => startSessionRename(session)}
                                    >
                                      Rename
                                    </MenuItem>
                                    <MenuItem
                                      role="menuitem"
                                      color="danger"
                                      className="danger"
                                      onClick={() => void requestDeleteSession(session)}
                                    >
                                      Delete
                                    </MenuItem>
                                  </div>
                                )}
                              </div>
                            )
                          })}
                        </div>
                        {latestSessionsToggleVisible && (
                          <Button
                            className="nav-latest-sessions__toggle"
                            onClick={() => handleSelect(DESKTOP_ROUTES.chat)}
                            color="neutral"
                            size="xs"
                            variant="text"
                          >
                            Show all
                          </Button>
                        )}
                      </>
                    ) : null}
                  </div>
                )}

                {item.id === DESKTOP_ROUTES.apps &&
                  !isCollapsed &&
                  appsOpen &&
                  availableSandboxUiApps.length > 0 && (
                    <div className="nav-available-apps">
                      {availableSandboxUiApps.map(app => {
                        const isActive = activeSandboxUiApp?.appRef === app.appRef
                        return (
                          <button
                            key={app.appRef}
                            type="button"
                            className={`nav-available-app${isActive ? ' active' : ''}`}
                            aria-label={`Open ${app.label}`}
                            onClick={() => {
                              onOpenSandboxUiApp(app)
                              closeCompactMenu()
                            }}
                          >
                            <span className="nav-available-app__label">{app.label}</span>
                          </button>
                        )
                      })}
                    </div>
                  )}
              </React.Fragment>
            ))}

            <div
              className={`nav-link nav-link--with-toggle${
                navItem === DESKTOP_ROUTES.files ? ' active' : ''
              }`}
              title={isCollapsed ? 'Files' : undefined}
              data-tooltip="Files"
            >
              <NavItemControl
                data-testid="nav-files"
                className="nav-link-main"
                onClick={handleFilesNavSelect}
                aria-label="Files"
                leadingIcon={<IconHardDrive />}
                trailingIcon={
                  <span className="nav-tooltip" role="tooltip">
                    EvenDrive
                  </span>
                }
              >
                EvenDrive
              </NavItemControl>
              <IconButton
                className="nav-link-session-toggle"
                label={filesExplorerOpen ? 'Collapse file explorer' : 'Expand file explorer'}
                aria-expanded={filesExplorerOpen}
                data-testid="nav-files-explorer-toggle"
                onClick={event => {
                  event.stopPropagation()
                  setFilesExplorerOpen(open => !open)
                }}
                variant="ghost"
              >
                <IconChevronRight className={filesExplorerOpen ? 'expanded' : ''} />
              </IconButton>
            </div>

            {!isCollapsed && filesExplorerOpen && (
              <div className="nav-file-explorer">
                <FileExplorerTree
                  onOpenFolder={uri => {
                    onOpenFilesSection(uri)
                    closeCompactMenu()
                  }}
                  onOpenPreview={preview => {
                    onOpenPreviewSection(preview)
                    closeCompactMenu()
                  }}
                  pushToast={pushToast}
                  onVisibleExpandedFoldersChange={onVisibleExpandedFoldersChange}
                  onGfsMenuOpenChange={onGfsMenuOpenChange}
                />
              </div>
            )}
          </nav>

          <div className="sidebar-footer">
            <div
              className="sidebar-settings-menu-wrapper"
              ref={settingsMenuRef}
              onKeyDown={handleSettingsMenuKeyDown}
            >
              <NavItemControl
                ref={settingsTriggerRef}
                data-testid="nav-settings-menu"
                active={settingsMenuActive}
                className={`nav-link sidebar-settings-trigger${settingsMenuOpen ? ' open' : ''}`}
                onClick={() => {
                  updateSettingsMenuOpen(!settingsMenuOpen)
                }}
                aria-haspopup="menu"
                aria-expanded={settingsMenuOpen}
                title={isCollapsed ? 'Settings' : undefined}
                data-tooltip="Settings"
                leadingIcon={<IconSettings />}
                trailingIcon={
                  <>
                    <span className="sidebar-settings-chevron" aria-hidden="true">
                      <svg viewBox="0 0 16 16">
                        <path d="m4.5 6 3.5 3.5L11.5 6" />
                      </svg>
                    </span>
                    <span className="nav-tooltip" role="tooltip">
                      Settings
                    </span>
                  </>
                }
              >
                Settings
              </NavItemControl>

              {settingsMenuOpen && (
                <div className="sidebar-settings-menu" role="menu">
                  <div className="sidebar-settings-profile" aria-label="Signed in account">
                    <div className="sidebar-settings-profile-avatar" aria-hidden="true">
                      <span>{initials}</span>
                    </div>
                    <div className="sidebar-settings-profile-copy">
                      <p className="sidebar-settings-profile-name" data-testid="user-display-name">
                        {displayName}
                      </p>
                      <p className="sidebar-settings-profile-email">{email || 'No email'}</p>
                    </div>
                  </div>

                  {dataRouteItems.map(item => (
                    <MenuItem
                      key={item.id}
                      data-testid={item.testId}
                      active={navItem === item.id}
                      className="sidebar-settings-menu-item sidebar-settings-route"
                      onClick={() => handleSelect(item.id)}
                      role="menuitem"
                      leadingIcon={item.icon}
                    >
                      {item.label}
                    </MenuItem>
                  ))}

                  <MenuItem
                    data-testid="nav-settings"
                    active={navItem === DESKTOP_ROUTES.settings}
                    className="sidebar-settings-menu-item sidebar-settings-route"
                    onClick={() => handleSelect(DESKTOP_ROUTES.settings)}
                    role="menuitem"
                    leadingIcon={<IconSettings />}
                  >
                    Settings
                  </MenuItem>

                  {(() => {
                    const webPoc = (
                      window as unknown as {
                        __EVENFIRE_WEB_POC__?: { openAdminConsole: () => Promise<string> }
                      }
                    ).__EVENFIRE_WEB_POC__
                    if (!webPoc) return null
                    return (
                      <MenuItem
                        data-testid="nav-admin-console"
                        className="sidebar-settings-menu-item sidebar-settings-route"
                        onClick={() => {
                          updateSettingsMenuOpen(false)
                          closeCompactMenu()
                          void webPoc.openAdminConsole()
                        }}
                        role="menuitem"
                        leadingIcon={
                          <svg
                            width="16"
                            height="16"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.8"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            aria-hidden="true"
                          >
                            <rect x="3" y="3" width="7" height="7" rx="1.5" />
                            <rect x="14" y="3" width="7" height="7" rx="1.5" />
                            <rect x="14" y="14" width="7" height="7" rx="1.5" />
                            <rect x="3" y="14" width="7" height="7" rx="1.5" />
                          </svg>
                        }
                      >
                        Admin Console ↗
                      </MenuItem>
                    )
                  })()}

                  <MenuItem
                    data-testid="logout-btn"
                    className="sidebar-settings-menu-item sidebar-settings-route logout-link"
                    color="danger"
                    onClick={() => {
                      closeCompactMenu()
                      onLogout()
                    }}
                    disabled={busy}
                    role="menuitem"
                    leadingIcon={
                      <svg
                        className="logout-icon"
                        width="16"
                        height="16"
                        viewBox="0 0 16 16"
                        fill="none"
                        xmlns="http://www.w3.org/2000/svg"
                        aria-hidden="true"
                      >
                        <path
                          d="M5.5 3H10.5C11.3284 3 12 3.67157 12 4.5V11.5C12 12.3284 11.3284 13 10.5 13H5.5"
                          stroke="currentColor"
                          strokeWidth="1.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                        <path
                          d="M8 8L12 8"
                          stroke="currentColor"
                          strokeWidth="1.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                        <path
                          d="M6.5 6L4 8L6.5 10"
                          stroke="currentColor"
                          strokeWidth="1.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    }
                  >
                    Logout
                  </MenuItem>
                </div>
              )}
            </div>
          </div>
        </div>
      </aside>
      <ChatDeleteConfirmation
        onCancel={deleteConfirmation.cancel}
        onConfirm={deleteConfirmation.confirm}
        pending={deleteConfirmation.pending}
        title="Delete session?"
      />
    </>
  )
}
