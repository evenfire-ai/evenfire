export const SIDEBAR_COLLAPSED_KEY = 'clerum.ui.sidebarCollapsed'
export const SIDEBAR_WIDTH_KEY = 'clerum.ui.sidebarWidth'
export const SIDEBAR_SESSION_PREVIEW_LIMIT = 15

export const DESKTOP_ROUTES = {
  chat: 'chat',
  apps: 'sandbox-ui',
  plugins: 'workflows',
  agents: 'agents',
  connectors: 'mcp-servers',
  files: 'files',
  preview: 'preview',
  editor: 'editor',
  sessions: 'sessions',
  settings: 'settings',
} as const

export type DesktopRoute = (typeof DESKTOP_ROUTES)[keyof typeof DESKTOP_ROUTES]

export const AGENT_WORKSPACE_ROUTES = {
  connectors: 'mcp-servers',
  members: 'members',
  sharedFiles: 'shared-files',
  activity: 'activity',
} as const

export type AgentWorkspaceRoute =
  (typeof AGENT_WORKSPACE_ROUTES)[keyof typeof AGENT_WORKSPACE_ROUTES]
