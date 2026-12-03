import { useState } from 'react'
import { AgentChatActionsProvider } from '@contexts/AgentChatActionsContext'
import { ChatComposerStateProvider } from '@contexts/ChatComposerStateContext'
import { McpRuntimeProvider } from '@contexts/McpRuntimeContext'
import { NavigationContext } from '@contexts/NavigationContext'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Button } from 'antd'
import { createRoot } from 'react-dom/client'
import { AntDesignProvider } from '@components/AntDesignProvider'
import { ChatDrawer } from '@components/ChatDrawer'
import { GfsResourceMenu } from '@components/GfsResourceMenu'
import { ComposerPanel } from '@components/agents/ComposerPanel'
import '@styles/tokens.css'
import type {
  AccessCatalog,
  RpcAllowedServersResult,
  WorkflowRecipeListResult,
} from '../../../src/types'
import '../styles.css'

type ProducerData = {
  catalog: AccessCatalog
  servers: RpcAllowedServersResult
  workflows: WorkflowRecipeListResult
}
let producerData: ProducerData

const state = {
  activeChatId: 'qa-chat',
  workspaceChatTabId: 'qa-chat',
  composerImageAttachments: [],
  composerFileAttachments: [],
  composerFileRefusals: [],
  composerReferenceAttachments: [],
  agentSending: false,
  agentError: null,
  failedAgentSend: null,
  activeMessageCount: 1,
  composerFocusRequestId: 0,
  requestComposerFocus: () => undefined,
}
const actions = new Proxy({}, { get: () => () => undefined })
const navigation = {
  navItem: 'agents',
  selectedAgent: 'qa-agent',
  selectedAgentRoute: null,
  handleNavSelect: () => undefined,
  handleOpenAgentWorkspace: () => undefined,
  handleSelectChatAgent: () => undefined,
  handleBackToAgents: () => undefined,
}

function Harness() {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
  )
  const [drawerOpen, setDrawerOpen] = useState(true)
  const context = new URLSearchParams(location.search).get('context') ?? 'standalone'
  document.documentElement.dataset.theme =
    new URLSearchParams(location.search).get('theme') ?? 'light'
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: {
      workflows: { list: async () => producerData.workflows },
      access: { refreshCatalog: async () => producerData.catalog },
      rpc: { listServers: async (): Promise<RpcAllowedServersResult> => producerData.servers },
    },
  })
  return (
    <QueryClientProvider client={queryClient}>
      <NavigationContext.Provider value={navigation as never}>
        <McpRuntimeProvider value={{ hostRuntimeStatus: null, activeLlmProvider: null } as never}>
          <ChatComposerStateProvider value={state as never}>
            <AgentChatActionsProvider value={actions as never}>
              <AntDesignProvider>
                <div className="app-frame">
                  <div className="app-root">
                    <main className="app-shell">
                      <section className="workspace-layout">
                        {context === 'standalone' ? (
                          <div className="agent-workspace-shell page-card">
                            <div className="agent-workspace-body-slot">
                              <section
                                data-testid="standalone-composer"
                                className="agent-workspace-new-chat"
                              >
                                <div className="agent-workspace-greeting-row">
                                  <h2 className="agent-workspace-greeting">
                                    Start a new conversation with:
                                  </h2>
                                </div>
                                <ComposerPanel inline />
                              </section>
                            </div>
                          </div>
                        ) : null}
                        <section
                          data-testid="evendrive-reference"
                          style={{
                            position: 'fixed',
                            top: 8,
                            left: 8,
                            width: 34,
                            height: 34,
                            zIndex: 10000,
                          }}
                        >
                          <GfsResourceMenu
                            resourceName="QA reference file"
                            onManage={() => undefined}
                            onCopyLink={() => undefined}
                            onPreview={() => undefined}
                          />
                        </section>
                        {context === 'drawer' ? (
                          <aside
                            data-testid="drawer-composer"
                            className="right-rail-shell"
                            style={{ width: 'min(360px, calc(100vw - 16px))', top: 80 }}
                          >
                            <ChatDrawer
                              header={<span>Conversation</span>}
                              onNewChat={() => undefined}
                              onExpandFullScreen={() => undefined}
                              onToggle={() => setDrawerOpen(value => !value)}
                              containerRef={{ current: null }}
                              ready
                              onResizeHandleMouseDown={() => undefined}
                              onResizeHandleKeyDown={() => undefined}
                              width={360}
                              resizing={false}
                            >
                              <div className="chat-thread">
                                <div style={{ height: 80 }}>History</div>
                                <div className="agent-chat-composer-dock">
                                  <ComposerPanel />
                                </div>
                              </div>
                            </ChatDrawer>
                          </aside>
                        ) : null}
                      </section>
                    </main>
                  </div>
                </div>
                <output data-testid="drawer-open">{String(drawerOpen)}</output>
              </AntDesignProvider>
            </AgentChatActionsProvider>
          </ChatComposerStateProvider>
        </McpRuntimeProvider>
      </NavigationContext.Provider>
    </QueryClientProvider>
  )
}

const root = document.getElementById('root')
if (!root) throw new Error('missing root')
fetch('/production-composer-menu-data').then(async response => {
  if (!response.ok) throw new Error('producer fixture unavailable')
  producerData = (await response.json()) as ProducerData
  createRoot(root).render(<Harness />)
})
