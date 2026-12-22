import type { AgentLifecycleType } from '@lib/agentLifecycle'
import type { ReactNode } from 'react'
import type { HostGuardrailsSectionProps } from '../HostGuardrailsSection/types'

export type AdvancedSubTab = 'hooks' | 'env' | 'lifecycle'

export type HostAdvancedTabProps = {
  alwaysOnReason?: string
  typeUnavailable?: boolean
  busy: boolean
  agentType: AgentLifecycleType
  onSaveAgentType: (value: AgentLifecycleType) => Promise<boolean>
  hostName: string
  initialLoading: boolean
  initialGuardrails: HostGuardrailsSectionProps['initialGuardrails']
  onSaveGuardrails: HostGuardrailsSectionProps['onSave']
  onActionsChange?: (actions: ReactNode | null) => void
}
