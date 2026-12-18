import { logger } from '../../logger'
import type { TokenUsage, ToolCall } from '../types'

/**
 * Recovery budget for responses cut at the output limit while emitting tool
 * calls. A turn with several large writes can legitimately be cut more than
 * once, so the turn-wide cap is above the consecutive one; without either, the
 * only bound is the task budget (hours of identical retries).
 */
export const MAX_CONSECUTIVE_TRUNCATIONS = 2
export const MAX_TRUNCATIONS_PER_TURN = 5

export const TRUNCATED_CALL_NOT_EXECUTED_MESSAGE =
  'Error: not_executed — the response was truncated after this call; nothing was run. Re-issue it in a later response.'

const OUTPUT_TRUNCATED_PREFIX =
  "Error: output_truncated — this tool call was cut off at the model's output limit and was NOT executed; nothing was written."
const ONE_CALL_PER_RESPONSE = 'Issue exactly one tool call per response.'

const GFS_WRITE = 'clerum__gfs_write'
const GFS_CREATE_FILE = 'clerum__gfs_create_file'
const FILE_WRITE = 'file_write'
const GENERATOR_PREFIX = 'clerum__generate_'
const DEFERRED_CALL = 'clerum__tool_call'

/** Upload tool that publishes a workspace file in place of each inline GFS write. */
const UPLOAD_FOR: Readonly<Record<string, string>> = {
  [GFS_WRITE]: 'clerum__gfs_write_from_workspace',
  [GFS_CREATE_FILE]: 'clerum__gfs_create_file_from_workspace',
}

export interface TruncatedCallContext {
  /** Whether a tool is available to the caller, deferred tools included. */
  isAvailable(name: string): boolean
  /** Output tokens of the truncated response; omitted when not authoritative. */
  outputTokens?: number
}

/**
 * Output tokens worth quoting back to the model as a size hint. Counters the
 * provider did not report, or reported as zero, would produce a meaningless
 * bound, so they yield none.
 */
export function truncationOutputTokens(
  usage: TokenUsage | undefined,
  usageReported: boolean | undefined
): number | undefined {
  if (usageReported === false) return undefined
  const output = usage?.output_tokens
  return typeof output === 'number' && Number.isFinite(output) && output > 0 ? output : undefined
}

/**
 * Name the instruction is chosen for. A deferred call names its target in its
 * arguments; when those are not parseable (a raw string from a cut response)
 * the target is unknown and the generic instruction applies.
 */
export function truncatedCallToolName(call: Pick<ToolCall, 'name' | 'arguments'>): string | null {
  if (call.name !== DEFERRED_CALL) return call.name
  const target = (call.arguments as Record<string, unknown> | undefined)?.name
  return typeof target === 'string' && target.length > 0 ? target : null
}

function sizeGuidance(outputTokens: number | undefined): string {
  if (outputTokens === undefined) return ONE_CALL_PER_RESPONSE
  // A third leaves room for the call's JSON framing and any text around it;
  // ~4 bytes per token turns the bound into a size the model can aim for.
  const partTokens = Math.floor(outputTokens / 3)
  const partKb = Math.max(1, Math.floor((partTokens * 4) / 1024))
  return `${ONE_CALL_PER_RESPONSE} Your response was cut at ~${outputTokens} output tokens; keep each part under ~${partTokens} tokens (≈${partKb} KB).`
}

function instructionFor(name: string | null, context: TruncatedCallContext): string {
  // Every call of one response shares the output limit, so any smaller retry
  // only fits when each part goes out in its own response.
  const guidance = sizeGuidance(context.outputTokens)
  if (name !== null && name.startsWith(GENERATOR_PREFIX)) {
    return `Split it into several smaller documents; do not drop content silently. ${guidance}`
  }
  if (name === FILE_WRITE && context.isAvailable(FILE_WRITE)) {
    return `Split the content across several file_write calls using append: true. ${guidance}`
  }
  if (name === GFS_WRITE || name === GFS_CREATE_FILE) {
    const upload = UPLOAD_FOR[name]
    if (context.isAvailable(FILE_WRITE) && context.isAvailable(upload)) {
      return `Do not retry inline. Write the content to the workspace in parts with file_write (first call without append, then append: true) and publish it with ${upload}. ${guidance}`
    }
    // Without a chunked path the model's easiest way out is a shortened file
    // that looks like a success.
    return `Do not shorten the content to make it fit; split it into several files (part 1, part 2…) or tell the user the content is too large to write in one call. ${guidance}`
  }
  return `Retry with smaller arguments. ${guidance}`
}

/**
 * One tool-result text per call of a truncated response, in call order.
 * Providers emit calls in order, so only the last one can be partial: the
 * earlier ones are reported as not run instead of cut, or the model would
 * retry the whole batch as if every call were too large.
 */
export function truncatedToolCallMessages(
  calls: ReadonlyArray<Pick<ToolCall, 'name' | 'arguments'>>,
  context: TruncatedCallContext
): string[] {
  return calls.map((call, index) =>
    index === calls.length - 1
      ? `${OUTPUT_TRUNCATED_PREFIX} ${instructionFor(truncatedCallToolName(call), context)}`
      : TRUNCATED_CALL_NOT_EXECUTED_MESSAGE
  )
}

export interface TruncationCounters {
  consecutive: number
  thisTurn: number
}

export function truncationBudgetSpent(counters: TruncationCounters): boolean {
  return (
    counters.consecutive >= MAX_CONSECUTIVE_TRUNCATIONS ||
    counters.thisTurn >= MAX_TRUNCATIONS_PER_TURN
  )
}

/** Operational signal used to tune the output limit and the recovery budget. */
export function logToolCallsTruncated(fields: {
  component?: string
  provider?: string
  model?: string
  toolNames: string[]
  /**
   * Follows the other logs of each path, so it joins with them: 0-based in
   * chat (the loop's iteration), 1-based in workflows (per step).
   */
  iteration: number
  consecutive: number
  thisTurn: number
  outcome: 'recovered' | 'terminal'
  stepId?: string
}): void {
  logger.warn({ component: 'Loop', ...fields }, 'tool_calls_truncated')
}
