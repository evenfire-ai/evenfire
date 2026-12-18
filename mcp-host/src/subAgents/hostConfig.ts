import type { AgentStateMachine } from '../agent/stateMachine'
import { validateApprovalConfig } from '../core/extensions'
import type { ApprovalConfig } from '../core/extensions/approvalTypes'
import { logger } from '../logger'
import type { HostCRD } from '../types'
import { readSubAgentsConfig } from './config'

/**
 * Apply the Host's `spec.subAgents` to the agent. An invalid block turns the
 * feature off and logs the offending field; it never throws, so a bad edit
 * cannot stop the rest of the Host reconcile.
 */
export function applySubAgentsFromHost(
  agent: Pick<AgentStateMachine, 'setSubAgentsConfig'>,
  spec: { subAgents?: unknown } | undefined
): void {
  const { config, error } = readSubAgentsConfig(spec?.subAgents)
  agent.setSubAgentsConfig(config)
  if (error) {
    logger.error({ event: 'sub_agents_config_invalid', field: error.field }, error.message)
  }
}

/** Inputs of the approval publish that come from the process, not the Host. */
export interface HostPolicyInputs {
  /** Dev-mode / env approval config, used when the Host carries none. */
  approvalConfig: ApprovalConfig | undefined
  devMode?: boolean
  knownNativeToolNames: Set<string>
  httpAllowlist: string[]
}

/**
 * Publish the Host-owned policies to the agent: the approval config and the
 * sub-agents switch. Effective tools stay `spec.approval || approvalConfig`.
 * The ceiling and the channel switch read `spec.approval` alone, except dev
 * mode, which passes the env config.
 */
export function publishHostPolicies(
  agent: Pick<AgentStateMachine, 'setApprovalConfig' | 'setSubAgentsConfig'>,
  host: HostCRD,
  cfg: HostPolicyInputs
): void {
  const effective = host.spec.approval || cfg.approvalConfig
  const hostSpec = cfg.devMode ? cfg.approvalConfig : host.spec.approval
  agent.setApprovalConfig(effective, hostSpec, true)
  validateApprovalConfig(effective, cfg.knownNativeToolNames, cfg.httpAllowlist)
  applySubAgentsFromHost(agent, host.spec)
}
