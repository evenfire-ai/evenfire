import { useState } from 'react'
import { AuthContext } from '@contexts/AuthContext'
import type { AuthContextValue } from '@contexts/AuthContext'
import { ChatListProvider } from '@contexts/ChatListContext'
import { NavigationContext } from '@contexts/NavigationContext'
import type { NavigationContextValue } from '@contexts/NavigationContext'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  Badge,
  Button,
  Card,
  ConfigProvider,
  Empty,
  Menu,
  Popover,
  Table,
  theme as antdTheme,
} from 'antd'
import { createRoot } from 'react-dom/client'
import { ChatDrawer } from '@components/ChatDrawer'
import { ChatSwitcher } from '@components/ChatSwitcher'
import { CompactNavigationToggle } from '@components/CompactNavigationToggle'
import { GfsResourceMenu } from '@components/GfsResourceMenu'
import { RightRailShell } from '@components/RightRailShell'
import { RuntimeConfigDock } from '@components/RuntimeConfigDock'
import { IconChevronRight, IconConnectors, IconWorkflows } from '@components/SidebarNav/icons'
import { AgentTitleSelector } from '@components/agents/AgentTitleSelector'
import { ApprovalModePicker } from '@components/agents/ApprovalModePicker'
import { ChatStateBadge } from '@components/agents/ChatStateBadge'
import { ModelSelector } from '@components/agents/ModelSelector'
import { desktopQueryKeys } from '@hooks/domain/queryKeys'
import { createWorkspaceTabsState, newChatTab, openChatTab } from '@lib/workspaceTabs'
import { McpServersPage } from '@pages/McpServersPage'
import { WorkflowActionsGroup } from '@pages/WorkflowsPage'
import '@styles/tokens.css'
import type { RpcConnectorsResult } from '../../../src/types'
import '../styles.css'
import type { WorkflowSummary } from '../workflows.types'

const qaUnavailableConnectors: RpcConnectorsResult = {
  userId: 'qa-user',
  agents: [
    {
      name: 'qa-agent',
      contextRef: null,
      connectors: [
        { name: 'filesystem', authKind: 'static', status: 'no_oauth' },
        { name: 'catalog', status: 'no_oauth' },
      ],
    },
  ],
}

const qaMixedConnectors: RpcConnectorsResult = {
  userId: 'qa-user',
  agents: [
    {
      name: 'qa-agent',
      contextRef: 'qa-context',
      connectors: [
        {
          name: 'requires-setup',
          authKind: 'oauth-user',
          grantScope: 'user',
          status: 'requires_setup',
        },
        { name: 'filesystem', authKind: 'static', status: 'no_oauth' },
      ],
    },
  ],
}

const qaNavigationValue = {
  navItem: 'connectors',
  selectedAgent: null,
  selectedAgentRoute: 'mcp-servers',
  handleNavSelect: () => undefined,
  handleOpenAgentWorkspace: () => undefined,
  handleSelectChatAgent: () => undefined,
  handleBackToAgents: () => undefined,
} as unknown as NavigationContextValue

function ConnectorPageProbe({ result, testId }: { result: RpcConnectorsResult; testId: string }) {
  const [queryClient] = useState(() => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(desktopQueryKeys.connectors, result)
    return client
  })
  return (
    <NavigationContext.Provider value={qaNavigationValue}>
      <QueryClientProvider client={queryClient}>
        <div data-testid={testId}>
          <McpServersPage />
        </div>
      </QueryClientProvider>
    </NavigationContext.Provider>
  )
}

const chats = newChatTab(
  openChatTab(
    openChatTab(createWorkspaceTabsState('one', 'alpha'), {
      id: 'chat-one',
      agentRef: 'alpha',
      chatId: 'chat-1',
      title: 'First conversation',
    }),
    { id: 'two', agentRef: 'alpha', chatId: 'chat-2', title: 'Second conversation' }
  ),
  'blank',
  'alpha'
).tabs

const sessionStateByChatKey = {
  'alpha::chat-1': { state: 'processing' as const, syncing: false },
}

const qaModelState = {
  sessionModel: 'claude-haiku-4-5',
}

const qaWorkflow: WorkflowSummary = {
  namespace: 'sandbox-recipes',
  name: 'qa-visual-alignment',
  status: 'Active',
  createdAt: '2026-11-30T12:00:00Z',
  triggerableByUser: true,
}

Object.assign(window, {
  clerum: {
    rpc: {
      getHostModels: async () => {
        return {
          provider: 'claude',
          hostDefault: 'claude-opus-4-8',
          sessionModel: qaModelState.sessionModel,
          degraded: false,
          models: [
            { name: 'claude-opus-4-8', displayName: 'Opus 4.8' },
            { name: 'claude-haiku-4-5', displayName: 'Haiku 4.5' },
          ],
        }
      },
      setHostModel: async (_agentRef: string, _chatId: string, model: string) => {
        qaModelState.sessionModel = model
        return { effective: 'next-task', provider: 'claude', model }
      },
    },
    auth: { probeLocalhostReachable: async () => false },
  },
})

const qaRuntimeConfig = {
  options: [
    {
      id: 'qa-env-long',
      label: 'Long QA environment name with an address https://qa.example.invalid',
      source: 'file',
      configPath: '/tmp/qa-config',
      externalRestApiBaseUrl: 'https://qa.example.invalid',
      rpcProxyBaseUrl: 'https://qa-rpc.example.invalid',
      appName: 'QA environment',
    },
  ],
  activeOptionId: 'qa-env-long',
  configured: true,
  isLocalhost: false,
  selectorVisible: true,
  envKey: 'qa',
}

const qaAuthValue = {
  busy: false,
  authTransitioning: false,
  runtimeConfigState: qaRuntimeConfig,
  handleDeleteRuntimeConfig: () => undefined,
  handleSelectRuntimeConfig: () => Promise.resolve(null),
  handleClearRuntimeConfigSelection: () => Promise.resolve(null),
} as unknown as AuthContextValue

export function DesktopVisualQAHarness() {
  const dark = new URLSearchParams(location.search).get('theme') === 'dark'
  const [activeTabId, setActiveTabId] = useState<string | null>(() => {
    qaModelState.sessionModel = 'claude-haiku-4-5'
    return 'one'
  })
  const [notificationOpen, setNotificationOpen] = useState(false)

  document.documentElement.dataset.theme = dark ? 'dark' : 'light'

  return (
    <ConfigProvider
      theme={{ algorithm: dark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm }}
    >
      <style>{`
        .desktop-qa-viewport { position: relative; width: 100%; min-height: 100vh; }
        .desktop-qa-chrome { position: relative; height: 72px; display: flex; align-items: center; justify-content: space-between; padding-inline: 16px; }
        .desktop-qa-chrome .agent-workspace-greeting-row { margin: 0; padding: 0; width: auto; }
        .desktop-qa-sidebar { position: absolute; left: 0; top: 180px; bottom: 0; width: 220px; }
        .desktop-qa-popover-probe { position: fixed; left: 12px; top: 4px; z-index: 1400; }
        .desktop-qa-menu-probe { position: absolute; left: 20px; top: 260px; z-index: 10; }
        .desktop-qa-submenu-probe { position: fixed; left: 200px; top: 110px; z-index: 1300; }
        .desktop-qa-workflows-probe { position: absolute; left: 12px; top: 80px; width: min(720px, calc(100vw - 24px)); }
        .desktop-qa-gfs-reference { position: absolute; left: 270px; top: 260px; z-index: 20; }
        .desktop-qa-connectors-probes { position: absolute; left: 12px; top: 900px; width: min(320px, calc(100vw - 24px)); overflow: hidden; display: grid; gap: 16px; }
      `}</style>
      <AuthContext.Provider value={qaAuthValue}>
        <ChatListProvider
          value={{
            activeChatId: 'chat-1',
            chatList: [],
            chatListLoading: false,
            latestChatSessions: [],
            latestChatSessionsLoading: false,
            sessionStateByChatId: {},
            sessionStateByChatKey,
          }}
        >
          <div className="desktop-qa-viewport">
            <header className="desktop-qa-chrome">
              <div className="window-titlebar__leading">
                <CompactNavigationToggle expanded={false} />
              </div>
              <div className="agent-workspace-greeting-row">
                <h2 className="agent-workspace-greeting">Start a new conversation with:</h2>
                <AgentTitleSelector
                  ariaLabel="Switch chat agent"
                  emptyLabel="No agents"
                  options={[
                    { id: 'alpha', label: 'Alpha' },
                    { id: 'beta', label: 'A significantly longer agent name' },
                  ]}
                  selectedId="alpha"
                  selectedLabel="Alpha"
                  headingStyle
                  onSelectAgent={() => undefined}
                  onOpenRoute={() => undefined}
                />
              </div>
              <Badge dot className="notification-bell-badge">
                <Button
                  className="notification-bell notification-bell--titlebar"
                  aria-label="Notifications and approvals"
                  data-testid="notification-bell"
                  type="text"
                >
                  <span aria-hidden="true">●</span>
                </Button>
              </Badge>
            </header>
            <RuntimeConfigDock onAddEnvironment={() => undefined} />
            <div className="desktop-qa-workflows-probe" data-testid="workflow-alignment-probe">
              <Table
                columns={[
                  { title: 'Plugin', dataIndex: 'name', key: 'name', width: '34%' },
                  { title: 'Status', dataIndex: 'status', key: 'status', width: '17%' },
                  { title: 'Recent Runs', dataIndex: 'runs', key: 'runs', width: '20%' },
                  {
                    title: 'Actions',
                    key: 'actions',
                    align: 'right',
                    width: '29%',
                    render: () => (
                      <WorkflowActionsGroup
                        wf={qaWorkflow}
                        pendingTriggerKey={null}
                        triggerModalOpen={false}
                        onTrigger={() => undefined}
                        refreshing={false}
                        onRefresh={() => undefined}
                      />
                    ),
                  },
                ]}
                dataSource={[
                  {
                    key: qaWorkflow.name,
                    name: 'QA recipe',
                    status: 'Active',
                    runs: 'No runs yet',
                  },
                ]}
                pagination={false}
                rowKey="key"
                size="small"
              />
            </div>
            <Popover
              open={notificationOpen}
              zIndex={1400}
              onOpenChange={setNotificationOpen}
              trigger={['click']}
              content={
                <Card
                  className="notification-tray-content"
                  bordered={false}
                  styles={{
                    root: { background: 'transparent', boxShadow: 'none' },
                    body: { background: 'transparent' },
                  }}
                >
                  <Empty description="No notifications or pending approvals right now." />
                </Card>
              }
            >
              <Button className="desktop-qa-popover-probe">Empty notifications probe</Button>
            </Popover>
            <div className="composer-reference-toolbar desktop-qa-menu-probe">
              <Button
                className="composer-reference-trigger"
                icon={<span aria-hidden="true">＋</span>}
                aria-label="Add context"
                type="default"
              />
              <Menu className="composer-reference-menu-panel" selectable={false} mode="vertical">
                <Menu.Item key="plugins" icon={<IconWorkflows />}>
                  <span className="da-gfs-resource-menu__action-label composer-reference-menu-label">
                    Plugins
                  </span>
                  <span className="da-gfs-resource-menu__action-trailing composer-reference-menu-chevron">
                    <IconChevronRight />
                  </span>
                </Menu.Item>
                <Menu.Item key="connectors" icon={<IconConnectors />}>
                  <span className="da-gfs-resource-menu__action-label composer-reference-menu-label">
                    Connectors
                  </span>
                  <span className="da-gfs-resource-menu__action-trailing composer-reference-menu-chevron">
                    <IconChevronRight />
                  </span>
                </Menu.Item>
                <Menu.Item key="upload" icon={<span aria-hidden="true">↑</span>}>
                  Upload Files
                </Menu.Item>
              </Menu>
            </div>
            <div className="composer-reference-submenu desktop-qa-submenu-probe">
              <Menu selectable={false} mode="vertical">
                <Menu.Item key="long-plugin">Long integration plugin option</Menu.Item>
                <Menu.Item key="second-plugin">Another plugin option</Menu.Item>
              </Menu>
            </div>
            <div className="desktop-qa-gfs-reference">
              <GfsResourceMenu
                resourceName="QA reference file"
                onManage={() => undefined}
                onCopyLink={() => undefined}
              />
            </div>
            <div className="desktop-qa-sidebar">
              <div className="nav-file-explorer">
                <div className="da-file-explorer">
                  <div className="da-file-explorer__tree" data-testid="file-tree">
                    <div className="da-file-explorer__row" data-testid="file-tree-root">
                      <Button
                        className="da-file-explorer__toggle"
                        type="text"
                        aria-label="Expand Root folder"
                      >
                        ▸
                      </Button>
                      <Button block className="da-file-explorer__label" type="text">
                        <span className="da-file-explorer__icon" aria-hidden="true">
                          📁
                        </span>
                        <span className="da-file-explorer__name">Root folder</span>
                        <span className="da-file-explorer__selected-icon" />
                      </Button>
                    </div>
                    <div className="da-file-explorer__row" data-testid="file-tree-root-long">
                      <span className="da-file-explorer__toggle-placeholder" aria-hidden="true" />
                      <Button block className="da-file-explorer__label" type="text">
                        <span className="da-file-explorer__icon" aria-hidden="true">
                          📁
                        </span>
                        <span className="da-file-explorer__name">
                          A much longer root folder name
                        </span>
                        <span className="da-file-explorer__selected-icon" />
                      </Button>
                    </div>
                    <div className="da-file-explorer__group">
                      <div className="da-file-explorer__row" data-testid="file-tree-child">
                        <span className="da-file-explorer__toggle-placeholder" aria-hidden="true" />
                        <Button block className="da-file-explorer__label" type="text">
                          <span className="da-file-explorer__icon" aria-hidden="true">
                            📁
                          </span>
                          <span className="da-file-explorer__name">Nested folder</span>
                          <span className="da-file-explorer__selected-icon" />
                        </Button>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
            <RightRailShell occupant="chat-drawer" width={360} top={20}>
              <ChatDrawer
                header={
                  <div className="chat-drawer__header-main">
                    <ChatSwitcher
                      tabs={chats}
                      activeTabId={activeTabId}
                      onSelect={id => setActiveTabId(id)}
                      onNewChat={() => setActiveTabId(null)}
                    />
                  </div>
                }
                onNewChat={() => setActiveTabId(null)}
                onExpandFullScreen={() => undefined}
                onToggle={() => undefined}
                containerRef={{ current: null }}
                ready
                onResizeHandleMouseDown={() => undefined}
                onResizeHandleKeyDown={() => undefined}
                width={360}
                resizing={false}
              >
                {activeTabId === null ? (
                  <main className="agent-page">
                    <div className="agent-workspace-shell page-card">
                      <div className="agent-workspace-greeting-row">
                        <h2 className="agent-workspace-greeting">Start a new conversation with:</h2>
                        <AgentTitleSelector
                          ariaLabel="Switch drawer agent"
                          emptyLabel="No agents"
                          options={[
                            { id: 'alpha', label: 'Alpha' },
                            { id: 'beta', label: 'A significantly longer agent name' },
                          ]}
                          selectedId="alpha"
                          selectedLabel="Alpha"
                          headingStyle
                          onSelectAgent={() => undefined}
                          onOpenRoute={() => undefined}
                        />
                      </div>
                    </div>
                  </main>
                ) : (
                  <main className="agent-page">
                    <div className="agent-workspace-shell page-card">
                      <div className="agent-chat-nav-stack" />
                      <div className="agent-workspace-body-slot agent-workspace-body-slot--session">
                        <div className="chat-thread-container">
                          <div className="chat-thread" data-testid="message-history">
                            {Array.from({ length: 80 }, (_, index) => (
                              <div className="chat-group" key={index}>
                                <p>Conversation message {index + 1}</p>
                              </div>
                            ))}
                          </div>
                        </div>
                        <div className="agent-chat-composer-dock" data-testid="composer-dock">
                          <div className="composer">
                            <div className="composer-input-shell">
                              <div className="composer-textarea-viewport">
                                <textarea aria-label="Agent message composer" rows={3} />
                              </div>
                              <div className="composer-input-actions">
                                <div className="composer-reference-toolbar">
                                  <Button
                                    className="composer-reference-trigger"
                                    aria-label="Add context"
                                  >
                                    +
                                  </Button>
                                </div>
                                <div className="composer-actions-right">
                                  <ModelSelector agentRef="alpha" chatId="chat-1" placement="up" />
                                  <ApprovalModePicker agentRef="alpha" chatId="chat-1" />
                                  <Button
                                    className="composer-send-button"
                                    type="primary"
                                    aria-label="Send message"
                                  >
                                    Send
                                  </Button>
                                </div>
                              </div>
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>
                  </main>
                )}
              </ChatDrawer>
            </RightRailShell>
            <div className="desktop-qa-status">
              <ChatStateBadge
                sessionState={{ state: 'processing', syncing: false }}
                unreadTerminal={false}
              />
            </div>
            <output data-testid="selected-conversation">{activeTabId ?? 'new chat'}</output>
            <div className="desktop-qa-connectors-probes">
              <ConnectorPageProbe
                result={qaUnavailableConnectors}
                testId="connectors-all-unavailable"
              />
              <ConnectorPageProbe result={qaMixedConnectors} testId="connectors-mixed" />
            </div>
          </div>
        </ChatListProvider>
      </AuthContext.Provider>
    </ConfigProvider>
  )
}

const rootElement = document.getElementById('root')
if (!rootElement) throw new Error('Visual QA root element is missing')
createRoot(rootElement).render(<DesktopVisualQAHarness />)
