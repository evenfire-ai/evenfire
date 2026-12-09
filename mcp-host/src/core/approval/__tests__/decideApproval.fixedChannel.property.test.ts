/**
 * TDP: the fixed-channel decision cells against a reference model.
 *
 * `baseDecideApproval` below is a verbatim copy of `decideApproval` at
 * a314ce4759 (before Telegram, Slack and Teams were fixed at allow_all). Outside
 * F (a Telegram, Slack or Teams session that runs at allow_all) the new table
 * must equal it for every input; under F it must take the fixed-channel cells.
 */
import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import type { ApprovalMode } from '../approvalMode'
import { type ModeDecision, decideApproval } from '../decideApproval'
import type { GateCause } from '../gateCause'
import type { ShellVerdict } from '../shellClassifier'

// ---- Reference model: decideApproval at a314ce4759, copied verbatim. ----

type BaseCellId =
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
  | 'X1'
  | 'X2'
  | 'U1'

type BaseModeDecision =
  | { kind: 'run'; cell: BaseCellId }
  | { kind: 'card'; cell: BaseCellId; scope: 'exact_invocation' | 'as_produced'; shellCard?: true }
  | { kind: 'classify'; cell: 'A3' }
  | { kind: 'stop'; cell: 'A4' }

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

function toolClass(toolName: string): 'shell' | 'http' | 'cron' | 'other' {
  if (toolName === 'shell_exec') return 'shell'
  if (toolName === 'http_request') return 'http'
  if (toolName === 'cron_manage') return 'cron'
  return 'other'
}

function nameGranted(input: {
  toolName: string
  grants: { task: ReadonlySet<string>; always: ReadonlySet<string> }
}): boolean {
  return input.grants.task.has(input.toolName) || input.grants.always.has(input.toolName)
}

/** Manual column. Cron always reports `C1`; other tools report `M1` or `M2`. */
function manualColumn(
  input: {
    toolName: string
    cause: GateCause | undefined
    grants: { task: ReadonlySet<string>; always: ReadonlySet<string> }
  },
  cron: boolean
): BaseModeDecision {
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

const shellCard: BaseModeDecision = {
  kind: 'card',
  cell: 'A3',
  scope: 'exact_invocation',
  shellCard: true,
}

function baseDecideApproval(input: {
  mode: ApprovalMode
  toolName: string
  cause: GateCause | undefined
  grants: {
    task: ReadonlySet<string>
    always: ReadonlySet<string>
    autoShell: { wholeTool: boolean; commands: ReadonlySet<string> }
  }
  command?: string
  classifierAvailable: boolean
  verdict?: ShellVerdict
}): BaseModeDecision {
  if (input.verdict === 'CANCELLED') return { kind: 'stop', cell: 'A4' }
  if (input.cause === undefined) {
    return { kind: 'card', cell: 'U1', scope: 'exact_invocation' }
  }
  if (input.cause === 'none') return { kind: 'run', cell: 'N1' }

  const tool = toolClass(input.toolName)
  if (tool === 'cron') return manualColumn(input, true)
  // An unknown mode is manual. Falling through would use the auto column.
  if (input.mode !== 'auto' && input.mode !== 'allow_all') return manualColumn(input, false)
  if (input.mode === 'allow_all') {
    // A guardrail ask is the operator's rule: allow-all still shows its exact
    // card. Every other cause runs.
    if (input.cause === 'guardrail_ask') {
      return { kind: 'card', cell: 'X2', scope: 'exact_invocation' }
    }
    return { kind: 'run', cell: 'X1' }
  }

  if (AUTO_EXACT_CAUSES.has(input.cause) || input.cause !== 'ordinary') {
    return { kind: 'card', cell: 'A5', scope: 'exact_invocation' }
  }
  if (tool === 'http') return { kind: 'run', cell: 'A2' }
  if (tool === 'other') return { kind: 'card', cell: 'A6', scope: 'exact_invocation' }

  const shell = input.grants.autoShell
  if (shell.wholeTool || (input.command !== undefined && shell.commands.has(input.command))) {
    return { kind: 'run', cell: 'A1' }
  }
  if (input.verdict === 'APPROVE') return { kind: 'run', cell: 'A3' }
  if (input.verdict === 'ESCALATE' || !input.classifierAvailable) return shellCard
  return { kind: 'classify', cell: 'A3' }
}

// ---- Generators ----

const CHANNELS = ['rpc', 'telegram', 'email', 'slack', 'teams', 'other', undefined] as const
const FIXED = new Set<string | undefined>(['telegram', 'slack', 'teams'])
const MODES = ['manual', 'auto', 'allow_all', 'bogus'] as const
const CAUSES: readonly (GateCause | undefined)[] = [
  'none',
  'ordinary',
  'admin_forced',
  'cron_forced',
  'live',
  'denied',
  'denials_active',
  'guardrail_ask',
  undefined,
]
const TOOLS = ['cron_manage', 'shell_exec', 'http_request', 'x__y'] as const
const VERDICTS: readonly (ShellVerdict | undefined)[] = [
  'APPROVE',
  'ESCALATE',
  'CANCELLED',
  undefined,
]

const inputArb = fc
  .record({
    channelType: fc.constantFrom(...CHANNELS),
    mode: fc.constantFrom(...MODES),
    cause: fc.constantFrom(...CAUSES),
    toolName: fc.constantFrom(...TOOLS),
    stateless: fc.boolean(),
    task: fc.subarray([...TOOLS]),
    always: fc.subarray([...TOOLS]),
    wholeTool: fc.boolean(),
    commands: fc.subarray(['ls', 'pwd']),
    command: fc.option(fc.constantFrom('ls', 'pwd', 'rm'), { nil: undefined }),
    classifierAvailable: fc.boolean(),
    verdict: fc.constantFrom(...VERDICTS),
  })
  .map(r => ({
    ...r,
    // A stateless schedule call is a cron_manage call, as readDecision builds it.
    statelessCronSchedule: r.stateless && r.toolName === 'cron_manage',
  }))

type Generated = typeof inputArb extends fc.Arbitrary<infer T> ? T : never

function tableInput(r: Generated) {
  return {
    mode: r.mode as ApprovalMode,
    toolName: r.toolName,
    cause: r.cause,
    grants: {
      task: new Set<string>(r.task),
      always: new Set<string>(r.always),
      autoShell: { wholeTool: r.wholeTool, commands: new Set<string>(r.commands) },
    },
    ...(r.command !== undefined ? { command: r.command } : {}),
    classifierAvailable: r.classifierAvailable,
    ...(r.verdict !== undefined ? { verdict: r.verdict } : {}),
  }
}

describe('decideApproval fixed-channel property (TDP)', () => {
  it('equals the base table outside F and takes the fixed-channel cells under F', () => {
    const seen = {
      notF: 0,
      cancelled: 0,
      undefinedCause: 0,
      none: 0,
      guardrailDeny: 0,
      statelessDeny: 0,
      run: 0,
      telegramUnderF: 0,
    }
    fc.assert(
      fc.property(inputArb, r => {
        const base = tableInput(r)
        const decision: ModeDecision = decideApproval({
          ...base,
          channelType: r.channelType,
          statelessCronSchedule: r.statelessCronSchedule,
        })
        const underF = FIXED.has(r.channelType) && r.mode === 'allow_all'
        if (!underF) {
          seen.notF += 1
          expect(decision).toEqual(baseDecideApproval(base))
          return
        }
        if (r.channelType === 'telegram') seen.telegramUnderF += 1
        if (r.verdict === 'CANCELLED') {
          seen.cancelled += 1
          expect(decision).toEqual({ kind: 'stop', cell: 'A4' })
        } else if (r.cause === undefined) {
          seen.undefinedCause += 1
          expect(decision).toEqual({ kind: 'card', cell: 'U1', scope: 'exact_invocation' })
        } else if (r.cause === 'none') {
          seen.none += 1
          expect(decision).toEqual({ kind: 'run', cell: 'N1' })
        } else if (r.cause === 'guardrail_ask') {
          seen.guardrailDeny += 1
          expect(decision).toEqual({ kind: 'deny', cell: 'X3' })
        } else if (r.statelessCronSchedule) {
          seen.statelessDeny += 1
          expect(decision).toEqual({ kind: 'deny', cell: 'X4' })
        } else {
          seen.run += 1
          expect(decision).toEqual({ kind: 'run', cell: 'X1' })
        }
      }),
      { numRuns: 5000 }
    )
    // Witness: every class was generated, so no assertion above was vacuous.
    expect(seen.notF).toBeGreaterThan(0)
    expect(seen.cancelled).toBeGreaterThan(0)
    expect(seen.undefinedCause).toBeGreaterThan(0)
    expect(seen.none).toBeGreaterThan(0)
    expect(seen.guardrailDeny).toBeGreaterThan(0)
    expect(seen.statelessDeny).toBeGreaterThan(0)
    expect(seen.run).toBeGreaterThan(0)
    expect(seen.telegramUnderF).toBeGreaterThan(0)
  })
})
