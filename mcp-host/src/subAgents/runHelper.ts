import type { HelperLoop } from '../agent/helperLoopBuilder'
import type { ApprovalMode } from '../core/approval/approvalMode'
import type { Safety } from '../core/interfaces'
import { runToolUseLoop, validateToolLinkages } from '../core/orchestration/toolUseLoop'
import {
  appendToolResults,
  unansweredBatchResults,
} from '../core/orchestration/toolUseLoopMessages'
import { isInternalGeneratedArtifactAttachment } from '../core/tools/generatedArtifactAttachments'
import type { ChatMessage, LoopResult, PendingApproval, ToolResult } from '../core/types'
import { logger } from '../logger'
import {
  type HelperFailReason,
  type HelperResult,
  type HelperStatus,
  type NeedsApprovalEntry,
  errorLogFields,
  isContextOverflowError,
  truncateAnswer,
} from './helperOutcome'
import {
  HANDBACK_ARGUMENTS_MAX_CHARS,
  HANDBACK_MAX_ENTRIES,
  HELPER_MAX_ITERATIONS,
  WITHHELD_RESULT_TEXT,
  connectRequiredResultText,
  unavailableToolResultText,
} from './limits'
import { helperNeedsApprovalTotal, helperRunningSeconds, helpersTotal } from './metrics'

/** Fixed set, so the metric label stays bounded. */
export type HelperSurface = 'desktop' | 'slack' | 'teams' | 'telegram' | 'email' | 'cli' | 'other'

const SURFACES: ReadonlySet<string> = new Set(['slack', 'teams', 'telegram', 'email', 'cli'])

/** The metric surface of a channel type: `rpc` is the desktop, an unknown type is `other`. */
export function helperSurface(channelType: string | undefined): HelperSurface {
  if (channelType === 'rpc') return 'desktop'
  return channelType !== undefined && SURFACES.has(channelType)
    ? (channelType as HelperSurface)
    : 'other'
}

export interface HelperRunInput {
  /** The parent task's id, so helper log lines can be tied to it. */
  taskId: string
  label: string
  /** The parent's abort signal. */
  signal: AbortSignal
  /** Aborts when the helper's own running time is over. */
  timeoutSignal: AbortSignal
  safety: Safety
  /**
   * Metric labels. `mode` is read at each withheld call, so the label is the
   * approval mode in force then, not the mode when the helper started.
   */
  metrics: { mode: () => ApprovalMode; surface: HelperSurface }
  /** Id used in logs. Defaults to the label. */
  helperKey?: string
}

interface Outcome {
  status: HelperStatus
  reason?: HelperFailReason
  answer: string
}

function signalOutcome(input: HelperRunInput): Outcome | undefined {
  if (input.timeoutSignal.aborted) return { status: 'timed_out', answer: '' }
  if (input.signal.aborted) return { status: 'cancelled', answer: '' }
  return undefined
}

function helperKeyOf(input: HelperRunInput): string {
  return input.helperKey ?? input.label
}

function errorOutcome(input: HelperRunInput, err: unknown, labelLength: number): Outcome {
  const fromSignal = signalOutcome(input)
  if (fromSignal) return fromSignal
  const code =
    typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined
  if (code === 'TASK_ITERATION_LIMIT' || code === 'TASK_DURATION_LIMIT') {
    return { status: 'failed', reason: 'parent_budget', answer: '' }
  }
  if (isContextOverflowError(err)) {
    return { status: 'failed', reason: 'context_overflow', answer: '' }
  }
  logger.warn(
    {
      event: 'helper_failed',
      task_id: input.taskId,
      helper_key: helperKeyOf(input),
      label_length: labelLength,
      ...errorLogFields(err),
    },
    'Helper failed'
  )
  return { status: 'failed', reason: 'error', answer: '' }
}

/** The entry's arguments, bounded and redacted as the hand-back rules say. */
function entryFor(
  safety: Safety,
  approval: PendingApproval,
  reason: NeedsApprovalEntry['reason']
): NeedsApprovalEntry {
  const serialized = JSON.stringify(approval.parameters ?? {})
  if ([...serialized].length > HANDBACK_ARGUMENTS_MAX_CHARS) {
    return { tool: approval.tool_name, arguments: {}, reason, arguments_truncated: true }
  }
  const sanitized = safety.sanitizeOutput(approval.tool_name, serialized)
  if (!sanitized.was_modified) {
    return { tool: approval.tool_name, arguments: approval.parameters ?? {}, reason }
  }
  let redacted: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(sanitized.content)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      redacted = parsed as Record<string, unknown>
    }
  } catch {
    // The redactor cut the JSON itself; the marked entry carries no arguments.
  }
  return { tool: approval.tool_name, arguments: redacted, reason, arguments_redacted: true }
}

/**
 * Drives one helper's loop to an outcome. A call that needs the person's
 * approval is withheld: it is handed back as a needs_approval entry, the helper
 * gets an error result, and the loop runs again. Iterations count across
 * re-entries up to HELPER_MAX_ITERATIONS.
 *
 * The context manager stays active on re-entry (skipContextManager is never
 * set). The parent skips it on a resume because it replays a frozen request;
 * the helper withholds and continues, so its next request is a normal one.
 */
export async function runHelper(input: HelperRunInput, loop: HelperLoop): Promise<HelperResult> {
  const startedAt = Date.now()
  const helperKey = helperKeyOf(input)
  const labelLength = [...input.label].length
  const needsApproval: NeedsApprovalEntry[] = []
  const seen = new Set<string>()
  let omitted = 0
  let outcome: Outcome

  logger.info(
    {
      event: 'helper_started',
      task_id: input.taskId,
      helper_key: helperKey,
      label_length: labelLength,
    },
    'Helper started'
  )

  try {
    let messages: ChatMessage[] = [...loop.initialMessages]
    for (;;) {
      const remaining = HELPER_MAX_ITERATIONS - loop.iterationsUsed()
      if (remaining <= 0) {
        outcome = { status: 'failed', reason: 'iteration_limit', answer: '' }
        break
      }
      loop.config.maxIterations = remaining
      const result: LoopResult = await runToolUseLoop(loop.config, messages)
      if (result.type !== 'need_approval') {
        outcome = mapResult(input, result, labelLength)
        break
      }
      const approval = result.approval
      const text = withhold(input, loop, approval, needsApproval, seen, () => {
        omitted += 1
      })
      const stopped = signalOutcome(input)
      if (stopped) {
        outcome = stopped
        break
      }
      const toolResult: ToolResult = {
        tool_call_id: approval.tool_call_id,
        name: approval.tool_name,
        content: text,
        is_error: true,
      }
      const snapshot = [...approval.context_snapshot]
      messages = [...snapshot]
      appendToolResults(
        messages,
        [...unansweredBatchResults(snapshot, approval.completed_results ?? []), toolResult],
        [...(approval.attachments ?? [])],
        loop.config.imageSourceIdentity === true
      )
      validateToolLinkages(messages)
    }
  } catch (err) {
    outcome = errorOutcome(input, err, labelLength)
  }

  const durationMs = Date.now() - startedAt
  helpersTotal.inc({ status: outcome.status })
  helperRunningSeconds.observe(durationMs / 1000)
  logger.info(
    {
      event: 'helper_finished',
      task_id: input.taskId,
      helper_key: helperKey,
      status: outcome.status,
      reason: outcome.reason,
      duration_ms: durationMs,
      needs_approval_count: needsApproval.length,
    },
    'Helper finished'
  )

  // Only generator files can reach the parent's reply: the spawn and the
  // parent's attachment collection keep exactly this set, and the reply then
  // applies the Host's attachment cap. MCP images and workflow results a
  // helper collected are never delivered, so `files` must not list them, and
  // both fields come from the one filtered array.
  const generated = loop.files.filter(isInternalGeneratedArtifactAttachment)

  return {
    label: input.label,
    status: outcome.status,
    ...(outcome.reason ? { reason: outcome.reason } : {}),
    answer: outcome.answer,
    partial: needsApproval.length > 0 || omitted > 0,
    needs_approval: needsApproval,
    ...(omitted > 0 ? { needs_approval_omitted: omitted } : {}),
    denied: [],
    files: generated.map(f => f.filename ?? f.artifactName ?? f.id),
    attachments: generated,
  }
}

function mapResult(input: HelperRunInput, result: LoopResult, labelLength: number): Outcome {
  switch (result.type) {
    case 'response':
      return { status: 'completed', answer: truncateAnswer(result.content) }
    case 'exhaustion':
      if (result.reason === 'task_budget') {
        return { status: 'failed', reason: 'token_budget', answer: '' }
      }
      if (result.reason === 'turn_stop') {
        return { status: 'completed', answer: truncateAnswer(result.message) }
      }
      return { status: 'failed', reason: 'iteration_limit', answer: '' }
    case 'cancelled':
      return signalOutcome(input) ?? { status: 'cancelled', answer: '' }
    case 'error':
      return errorOutcome(input, result.error, labelLength)
    case 'need_approval':
      // Handled by the caller before the mapping.
      throw new Error('need_approval is not a final helper result')
  }
}

/** Records the withheld call and returns the text the helper sees as its result. */
function withhold(
  input: HelperRunInput,
  loop: HelperLoop,
  approval: PendingApproval,
  entries: NeedsApprovalEntry[],
  seen: Set<string>,
  countOmitted: () => void
): string {
  if (loop.registry.get(approval.tool_name) === null) {
    return unavailableToolResultText(approval.tool_name)
  }
  const reason = approval.reason === 'connect_required' ? 'connect_required' : 'approval_required'
  const text =
    reason === 'connect_required'
      ? connectRequiredResultText(approval.mcpServerName ?? approval.tool_name)
      : WITHHELD_RESULT_TEXT
  const key = `${approval.tool_name}\u0000${JSON.stringify(approval.parameters ?? {})}`
  if (seen.has(key)) return text
  seen.add(key)
  helperNeedsApprovalTotal.inc({
    mode: input.metrics.mode(),
    surface: input.metrics.surface,
    reason,
  })
  if (entries.length >= HANDBACK_MAX_ENTRIES) {
    countOmitted()
    return text
  }
  entries.push(entryFor(input.safety, approval, reason))
  return text
}
