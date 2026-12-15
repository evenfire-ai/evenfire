import { type ApprovalMode, FIXED_MODE_CHANNEL_TYPES } from './approvalMode'
import type { GateCause } from './gateCause'
import { grantNames } from './nativeApprovalCause'
import type { ShellVerdict } from './shellClassifier'

export type CellId =
  | 'N1'
  | 'C1'
  | 'M1'
  | 'M2'
  | 'A1'
  | 'A2'
  | 'A3'
  | 'A4'
  | 'A5'
  | 'A6'
  | 'A9'
  | 'X1'
  | 'X2'
  | 'X3'
  | 'X4'
  | 'U1'

export type ModeDecision =
  | { kind: 'run'; cell: CellId }
  | { kind: 'card'; cell: CellId; scope: 'exact_invocation' | 'as_produced'; shellCard?: true }
  | { kind: 'classify'; cell: 'A3' }
  | { kind: 'stop'; cell: 'A4' }
  | { kind: 'deny'; cell: 'X3' | 'X4' }

const MANUAL_GRANT_CAUSES = new Set<GateCause>(['ordinary', 'admin_forced'])
const EXACT_CARD_CAUSES = new Set<GateCause>([
  'cron_forced',
  'live',
  'denied',
  'denials_active',
  'guardrail_ask',
])
const AUTO_EXACT_CAUSES = new Set<GateCause>([
  'admin_forced',
  'live',
  'denied',
  'denials_active',
  'guardrail_ask',
])

function toolClass(toolName: string): 'shell' | 'http' | 'cron' | 'git' | 'other' {
  if (toolName === 'shell_exec') return 'shell'
  if (toolName === 'http_request') return 'http'
  if (toolName === 'cron_manage') return 'cron'
  if (toolName === 'git_read') return 'git'
  return 'other'
}

function nameGranted(input: {
  toolName: string
  grants: { task: ReadonlySet<string>; always: ReadonlySet<string> }
}): boolean {
  return grantNames(input.toolName).some(
    name => input.grants.task.has(name) || input.grants.always.has(name)
  )
}

/**
 * Manual column. `decideApproval` also sends `cron_manage` here in every
 * mode, except in Telegram, Slack and Teams at allow_all. Cron always reports
 * `C1` here; other tools report `M1` or `M2`.
 */
function manualColumn(
  input: {
    toolName: string
    cause: GateCause | undefined
    grants: { task: ReadonlySet<string>; always: ReadonlySet<string> }
  },
  cron: boolean
): ModeDecision {
  if (input.cause !== undefined && EXACT_CARD_CAUSES.has(input.cause)) {
    return { kind: 'card', cell: cron ? 'C1' : 'M2', scope: 'exact_invocation' }
  }
  if (input.cause !== undefined && MANUAL_GRANT_CAUSES.has(input.cause) && nameGranted(input)) {
    return { kind: 'run', cell: cron ? 'C1' : 'M1' }
  }
  if (input.cause !== undefined && MANUAL_GRANT_CAUSES.has(input.cause)) {
    return { kind: 'card', cell: cron ? 'C1' : 'M1', scope: 'as_produced' }
  }
  return { kind: 'card', cell: 'U1', scope: 'exact_invocation' }
}

const shellCard: ModeDecision = {
  kind: 'card',
  cell: 'A3',
  scope: 'exact_invocation',
  shellCard: true,
}

/**
 * Pure decision table. `CANCELLED` is `A4` before any other cell, including a
 * second read that would be manual or `admin_forced`. Any other verdict is
 * used only when this call is still `A3`. In Telegram, Slack and Teams at
 * allow_all no cell is a card except `U1`: a guardrail ask is `X3` (deny), a
 * stateless schedule call is `X4` (deny), and any other `cron_manage` call is
 * `X1` (run).
 */
export function decideApproval(input: {
  mode: ApprovalMode
  /** The session's `channel_type`. */
  channelType: string | undefined
  toolName: string
  cause: GateCause | undefined
  /** A `cron_manage` `create` or `enable` call on a Host with `statelessLifecycle`. */
  statelessCronSchedule: boolean
  grants: {
    task: ReadonlySet<string>
    always: ReadonlySet<string>
    autoShell: { wholeTool: boolean; commands: ReadonlySet<string> }
  }
  command?: string
  /**
   * For git_read: false when the call returns only names, ids and metadata
   * (commit messages, authors, dates, sizes). Absent or true means it can
   * return file content, which cards in auto (A6).
   */
  contentRead?: boolean
  classifierAvailable: boolean
  verdict?: ShellVerdict
}): ModeDecision {
  if (input.verdict === 'CANCELLED') return { kind: 'stop', cell: 'A4' }
  if (input.cause === undefined) {
    return { kind: 'card', cell: 'U1', scope: 'exact_invocation' }
  }
  if (input.cause === 'none') return { kind: 'run', cell: 'N1' }

  const tool = toolClass(input.toolName)
  if (
    input.mode === 'allow_all' &&
    input.channelType !== undefined &&
    FIXED_MODE_CHANNEL_TYPES.has(input.channelType)
  ) {
    // Telegram, Slack and Teams in allow_all have no approval step. A guardrail
    // ask is refused first, then a schedule a stateless Host would keep alive;
    // every other cron_manage call runs.
    if (input.cause === 'guardrail_ask') return { kind: 'deny', cell: 'X3' }
    if (input.statelessCronSchedule) return { kind: 'deny', cell: 'X4' }
    if (tool === 'cron') return { kind: 'run', cell: 'X1' }
  }
  if (tool === 'cron') return manualColumn(input, true)
  // An unknown mode is manual. Falling through would use the auto column.
  if (input.mode !== 'auto' && input.mode !== 'allow_all') return manualColumn(input, false)
  if (input.mode === 'allow_all') {
    // Outside Telegram, Slack and Teams a guardrail ask is the operator's rule:
    // allow-all shows its exact card. Every other cause runs.
    if (input.cause === 'guardrail_ask') {
      return { kind: 'card', cell: 'X2', scope: 'exact_invocation' }
    }
    return { kind: 'run', cell: 'X1' }
  }

  if (AUTO_EXACT_CAUSES.has(input.cause) || input.cause !== 'ordinary') {
    return { kind: 'card', cell: 'A5', scope: 'exact_invocation' }
  }
  if (tool === 'http') return { kind: 'run', cell: 'A2' }
  // git_read runs without a card in auto only when it returns names, ids and
  // metadata, never file content: content rules keyed on path names cannot
  // hold against repository state written without approval, so content reads
  // show their card.
  if (tool === 'git') {
    return input.contentRead === false
      ? { kind: 'run', cell: 'A9' }
      : { kind: 'card', cell: 'A6', scope: 'exact_invocation' }
  }
  if (tool === 'other') return { kind: 'card', cell: 'A6', scope: 'exact_invocation' }

  const shell = input.grants.autoShell
  if (shell.wholeTool || (input.command !== undefined && shell.commands.has(input.command))) {
    return { kind: 'run', cell: 'A1' }
  }
  if (input.verdict === 'APPROVE') return { kind: 'run', cell: 'A3' }
  if (input.verdict === 'ESCALATE' || !input.classifierAvailable) return shellCard
  return { kind: 'classify', cell: 'A3' }
}
