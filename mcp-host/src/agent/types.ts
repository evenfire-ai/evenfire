/**
 * Types for the agent system.
 */
import type { SingleTurnProvider } from '../llm'
import type { FailoverEngine } from '../llm/failover/engine'
import type { FallbackEntry, LlmPolicy } from '../llm/failover/types'
import { Task } from '../queue/types'

/**
 * R5 — per-task provider-fallback support injected into the agent (built in
 * `main.ts` over the live ConfigStore keys). When present with a non-empty
 * `policy.fallbacks`, each task's `LlmPort` is wrapped so an eligible provider
 * error switches to the next fallback below the loop. Absent = no failover =
 * byte-identical to today.
 */
export interface ExecutorFailoverSupport {
  /** Host-wide sticky failover state (cooldown + served pair). */
  engine: FailoverEngine
  /** Normalized policy for THIS task (fallbacks may be pre-sliced at boot). */
  policy: LlmPolicy
  /**
   * Build a fresh provider instance for a fallback entry from the LIVE
   * ConfigStore keys; `null` when the entry's provider/credentials are absent.
   *
   * #654 — the caller passes the EFFECTIVE entry: `model` is already resolved
   * to the model this attempt will serve (the session model for a same-provider
   * fallback, the entry's own model otherwise). Implementations must build the
   * provider with `entry.model` and must not substitute another model, so the
   * SDK request, the token counter, the usage event and the image-input guard
   * all name the same pair.
   */
  buildProvider: (entry: FallbackEntry) => SingleTurnProvider | null
  /** Same per-model catalog used by the primary resolver; no provider construction. */
  contextWindowForPair?: (provider: string, model: string) => number | undefined
}

/** Returns the current {@link ExecutorFailoverSupport}, or null when no policy. */
export type FailoverSupportProvider = () => ExecutorFailoverSupport | null

/**
 * R2 — per-task model resolution. `resolveTaskModel` (built in `main.ts`,
 * injected into the agent) turns a session's saved `{ provider → model }`
 * selection map into the concrete provider instance + effective model to run
 * the task with. Built PER TASK from the live ConfigStore keys so a key
 * rotation never reverts a session's selection (the next task rebuilds with the
 * new key). Returns `null` when no Host model is configured or the provider
 * cannot be built (dev/tests fall back to the agent's default provider).
 */
export interface ResolvedTaskModel {
  provider: SingleTurnProvider
  model: string
  /** Context-window override from the allowlist entry for `model` (R2.6). */
  contextWindowTokens?: number
}

export type TaskModelResolver = (
  selections: Record<string, string> | undefined
) => ResolvedTaskModel | null

/**
 * Agent state.
 */
export type AgentState =
  | 'idle' // No active task, ready to process
  | 'processing' // Processing a task
  | 'waiting_tool' // Waiting for tool execution
  | 'paused' // Manually paused
  | 'error' // In error state
  | 'waiting_approval' // Waiting for user to approve a tool call

/**
 * Agent configuration.
 */
export interface AgentConfig {
  // Maximum time to process a single task (ms)
  maxTaskDuration: number

  // Maximum LLM/tool iterations per task (each iteration may call multiple tools)
  maxToolCallsPerTask: number

  // Whether to auto-start processing
  autoStart: boolean

  // Processing delay between tasks (ms)
  taskDelay: number

  // Timeout for approval responses (ms). 0 = no timeout shorter than
  // `approvalLifetimeMs`; a positive value shorter than the lifetime sets the
  // approval's expiry instead.
  approvalTimeout: number

  // Lifetime of a pending approval (ms), from CLERUM_PENDING_APPROVAL_TTL_HOURS
  // (main.ts passes it). Each pause is stamped once with
  // `now + min(approvalLifetimeMs, approvalTimeout when > 0)`. The 168 h
  // default lives in config.ts only. This field deliberately has none, so an
  // agent built without it throws on its first pause instead of silently
  // ignoring the operator's CLERUM_PENDING_APPROVAL_TTL_HOURS.
  approvalLifetimeMs?: number
}

/**
 * Default agent configuration.
 */
export const DEFAULT_AGENT_CONFIG: AgentConfig = {
  maxTaskDuration: 24 * 60 * 60 * 1000, // 24 hours of active task execution
  maxToolCallsPerTask: 1000,
  autoStart: true,
  taskDelay: 3, // 3ms minimum between task dispatches
  approvalTimeout: 0, // 0 = the approval lives for approvalLifetimeMs. Override via CLERUM_APPROVAL_TIMEOUT
}

/**
 * How long a pause started now lives: `approvalLifetimeMs`, or `approvalTimeout`
 * when that is positive and shorter. The executor adds it to `Date.now()` once
 * per pause (X13). A missing or non-positive lifetime, or a negative timeout, is
 * a wiring defect and throws.
 */
export function approvalPauseLifetimeMs(
  config: Pick<AgentConfig, 'approvalLifetimeMs' | 'approvalTimeout'>
): number {
  const { approvalLifetimeMs, approvalTimeout } = config
  if (
    typeof approvalLifetimeMs !== 'number' ||
    !Number.isFinite(approvalLifetimeMs) ||
    approvalLifetimeMs <= 0
  ) {
    throw new Error(
      `approvalLifetimeMs must be a positive number of ms (CLERUM_PENDING_APPROVAL_TTL_HOURS), got ${String(approvalLifetimeMs)}`
    )
  }
  if (!Number.isFinite(approvalTimeout) || approvalTimeout < 0) {
    throw new Error(`approvalTimeout must be 0 or a positive number of ms, got ${approvalTimeout}`)
  }
  return approvalTimeout > 0 ? Math.min(approvalLifetimeMs, approvalTimeout) : approvalLifetimeMs
}

/**
 * Agent statistics.
 */
export interface AgentStats {
  state: AgentState
  currentTaskId: string | null
  tasksProcessed: number
  tasksSucceeded: number
  tasksFailed: number
  totalToolCalls: number
  uptime: number // ms since start
  lastTaskCompletedAt: Date | null
}

/**
 * Tool execution request.
 */
export interface ToolExecutionRequest {
  taskId: string
  toolName: string
  arguments: Record<string, unknown>
}

/**
 * Tool execution result.
 */
export interface ToolExecutionResult {
  taskId: string
  toolName: string
  result: unknown
  isError: boolean
  executionTime: number // ms
}

/**
 * Cron job definition.
 */
export interface CronJob {
  id: string
  name: string
  schedule: string // Cron expression
  task: string // Task content/prompt
  enabled: boolean
  lastRun?: Date
  nextRun?: Date
  createdAt: Date
  createdBy?: string // Task ID that created this cron
  origin?: {
    channelType: 'telegram' | 'email' | 'slack' | 'teams' | 'rpc'
    channelId: string
    sender: string
  }
}

/**
 * Agent event types.
 */
export type AgentEventType =
  | 'state:changed'
  | 'task:started'
  | 'task:completed'
  | 'task:failed'
  | 'tool:called'
  | 'tool:completed'
  | 'tool:approval_needed'
  | 'tool:approval_granted'
  | 'tool:approval_denied'
  | 'cron:created'
  | 'cron:triggered'
  | 'cron:deleted'

/**
 * Agent event payload.
 */
export interface AgentEvent {
  type: AgentEventType
  data: unknown
  timestamp: Date
}
