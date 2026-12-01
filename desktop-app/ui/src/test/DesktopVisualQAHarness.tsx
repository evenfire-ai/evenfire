import { useState } from 'react'
import { ChatListProvider } from '@contexts/ChatListContext'
import { Badge, Button, ConfigProvider, theme as antdTheme } from 'antd'
import { createRoot } from 'react-dom/client'
import { ChatDrawer } from '@components/ChatDrawer'
import { ChatSwitcher } from '@components/ChatSwitcher'
import { RightRailShell } from '@components/RightRailShell'
import { AgentTitleSelector } from '@components/agents/AgentTitleSelector'
import { ChatStateBadge } from '@components/agents/ChatStateBadge'
import { createWorkspaceTabsState, newChatTab, openChatTab } from '@lib/workspaceTabs'
import '@styles/tokens.css'
import '../styles.css'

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

export function DesktopVisualQAHarness() {
  const dark = new URLSearchParams(location.search).get('theme') === 'dark'
  const [activeTabId, setActiveTabId] = useState<string | null>('one')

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
      `}</style>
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
            <div className="agent-workspace-greeting-row">
              <h2 className="agent-workspace-greeting">Start a new conversation with:</h2>
              <AgentTitleSelector
                ariaLabel="Switch chat agent"
                emptyLabel="No agents"
                options={[{ id: 'alpha', label: 'Alpha' }]}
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
          <div className="desktop-qa-sidebar">
            <div className="nav-file-explorer">
              <div className="da-file-explorer">
                <div className="da-file-explorer__tree" data-testid="file-tree">
                  <div className="da-file-explorer__row" data-testid="file-tree-root">
                    <span aria-hidden="true">▸</span>
                    <span>Root folder</span>
                  </div>
                  <div className="da-file-explorer__group">
                    <div className="da-file-explorer__row" data-testid="file-tree-child">
                      <span aria-hidden="true">▸</span>
                      <span>Nested folder</span>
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
                        options={[{ id: 'alpha', label: 'Alpha' }]}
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
                              <Button type="primary" aria-label="Send message">
                                Send
                              </Button>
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
            <ChatStateBadge sessionState={{ state: 'processing' }} unreadTerminal={false} />
          </div>
          <output data-testid="selected-conversation">{activeTabId ?? 'new chat'}</output>
        </div>
      </ChatListProvider>
    </ConfigProvider>
  )
}

const rootElement = document.getElementById('root')
if (!rootElement) throw new Error('Visual QA root element is missing')
createRoot(rootElement).render(<DesktopVisualQAHarness />)
