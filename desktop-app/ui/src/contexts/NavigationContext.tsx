import { createContext, useContext } from 'react'
import type { AgentWorkspaceRoute, NavItem } from '../uiTypes'

export interface NavigationContextValue {
  navItem: NavItem
  selectedAgent: string | null
  /** Agent opened from the Agents list. Null on the fleet. Not the chat agent. */
  agentWorkspaceAgent: string | null
  selectedAgentRoute: AgentWorkspaceRoute
  handleNavSelect: (item: NavItem) => void
  handleOpenAgentWorkspace: (agentName: string, route?: AgentWorkspaceRoute) => void
  handleSelectChatAgent: (
    agentName: string,
    options?: {
      selectLatest?: boolean
      chatId?: string
      title?: string
      /** `false` for an implicit pick that must not wake the agent's host. */
      wake?: boolean
    }
  ) => void
  handleBackToAgents: () => void
  openSessionsSection: (agentFilter: string | null) => void
}

const NavigationContext = createContext<NavigationContextValue | null>(null)

export function useNavigationContext(): NavigationContextValue {
  const ctx = useContext(NavigationContext)
  if (!ctx) throw new Error('useNavigationContext must be used within NavigationContext.Provider')
  return ctx
}

export { NavigationContext }
