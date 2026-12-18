import type { ToolCall } from '../types'
import type { ApprovalMode } from './approvalMode'
import type { ShellVerdict } from './shellClassifier'

/** Why a gate suspended, or `none` when no card is needed. */
export type GateCause =
  | 'none'
  | 'ordinary'
  | 'admin_forced'
  | 'cron_forced'
  | 'live'
  | 'denied'
  | 'denials_active'
  | 'guardrail_ask'

/**
 * Live inputs for the approval decision. The tool-call policy reads the
 * getters at admission time and applies the decision table to them
 * (`readDecision` in toolCallPolicy.ts calls `decideApproval`).
 * `storedMode` is the requested mode: allow_all in Telegram, Slack and Teams,
 * the stored mode elsewhere (`requestedApprovalMode`).
 */
export interface ApprovalModeInputs {
  storedMode(): ApprovalMode
  ceiling(): ApprovalMode
  channelCap(): ApprovalMode
  /** The session's `channel_type`. */
  channelType(): string | undefined
  /** The Host's `statelessLifecycle`, as the approval gate reads it. */
  statelessLifecycle(): boolean
  classifierAvailable(args: Record<string, unknown>): boolean
  /**
   * `signal` is a caller's own cancellation (a helper's deadline), honoured
   * alongside the task's abort. The loop's own admission passes none.
   */
  classify(call: ToolCall, description: string, signal?: AbortSignal): Promise<ShellVerdict>
  /**
   * The per-tool CRD overrides in force (`spec.approval.tools`), the same
   * source the native gate reads. Optional: when absent, the typed-git
   * redirect stays off.
   */
  approvalTools?(): Readonly<Record<string, boolean>> | undefined
}
