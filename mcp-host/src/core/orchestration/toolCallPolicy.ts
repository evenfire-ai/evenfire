import { randomUUID } from 'node:crypto'
import { logger } from '../../logger'
import { APPROVAL_INPUT_PREVIEW_BYTES } from '../../progress/approvalInputPreview'
import { effectiveApprovalMode } from '../approval/approvalMode'
import type { ApprovalMode } from '../approval/approvalMode'
import { type ModeDecision, decideApproval } from '../approval/decideApproval'
import type { GateCause } from '../approval/gateCause'
import { GIT_REDIRECT_TEXT, matchTypedGitRead } from '../approval/gitRedirect'
import { approvalLogId, syncEffectiveMode } from '../approval/grantMemory'
import { nativeApprovalCause } from '../approval/nativeApprovalCause'
import { shellCardDescriptor } from '../approval/shellCard'
import type { ShellVerdict } from '../approval/shellClassifier'
import { isDenied } from '../conversation/denialPolicy'
import { oneShotMatches } from '../extensions/approvalMatch'
import { STATELESS_CRON_GATED_ACTIONS } from '../extensions/mcpApprovalGateController'
import {
  type ToolGuardrailDecision,
  type ToolIdentity,
  atLeastAsStrict,
  recordAndCheck,
  recordDecision,
  resolveToolIdentityFromRegistry,
} from '../guardrails'
import type { RequestImageUsage } from '../interfaces'
import { gitReadReturnsContent } from '../tools/gitRead/definition'
import type { PendingApproval, ToolCall, ToolResult, ValidationResult } from '../types'
import type { LoopConfig } from './loopConfig'
import { nonObjectArgumentsRefusal } from './toolArguments'
import { executeSingleTool } from './toolUseLoopSingleTool'

const CANCELLED_TEXT = 'Not executed: the task was cancelled.'
const GIT_READ = 'git_read'
const STATELESS_SCHEDULE_DENIED_TEXT =
  'Blocked: "cron_manage" cannot create or enable a scheduled task on a stateless agent from this channel.'

/** The guardrail `ask` a gate came from. Its metric is recorded once the outcome is known. */
type GuardrailAsk = { source: string; reasonCode: string }

type AdmissionGate =
  | 'proceed'
  | 'skip'
  | { type: 'suspend'; approval: PendingApproval; cause?: GateCause; guardrail?: GuardrailAsk }

/** A loop controller's refusal: an error result with its text, no card. */
type GateRefusal = { type: 'refuse'; content: string }

export type ToolCallAdmission =
  /** `report`: emit tool start and complete progress for this result (the git redirect). */
  | { kind: 'result'; toolResult: ToolResult; stopBatch?: boolean; report?: true }
  | { kind: 'suspend'; approval: PendingApproval; cause?: GateCause }
  | { kind: 'execute'; call: ToolCall; toolIdentity?: ToolIdentity; cause?: GateCause }

/** A tool-lane decision, marked when the `file_read` rules for the call's declared reads gave it. */
type AdmissionGuardrailDecision = ToolGuardrailDecision & { fromFileReads?: true }

/**
 * A guardrail `ask` card authorizes only the call it shows. For a tool the
 * user denied it is also a denial re-ask, so it never offers Always approve.
 * When the ask came from the `file_read` rules for the files the call reads,
 * the description says so: the reason alone names a rule on another tool.
 */
function guardrailSuspension(
  call: ToolCall,
  config: LoopConfig,
  decision: AdmissionGuardrailDecision,
  denied: boolean
): { type: 'suspend'; approval: PendingApproval } {
  const descriptor = config.toolRegistry.get(call.name)?.traceDescriptor?.(call.arguments) ?? {
    kind: 'internal_tool' as const,
    sourceRef: 'mcp-host' as const,
  }
  return {
    type: 'suspend',
    approval: {
      request_id: randomUUID(),
      authorization_scope: 'exact_invocation',
      tool_name: call.name,
      tool_kind: descriptor.kind,
      tool_source_ref: descriptor.sourceRef,
      parameters: call.arguments,
      description:
        `Guardrail requires approval (${decision.reasonCode})` +
        (decision.fromFileReads ? ': file_read rules apply to the files this call reads' : ''),
      tool_call_id: call.id,
      context_snapshot: [],
      ...(denied ? { reask: 'denied' as const } : {}),
      gate_cause: 'guardrail_ask',
    },
  }
}

/**
 * Shared per-call admission: validation, doom-loop, tool-lane guardrails and
 * the live approval gate. Both model-generated calls and Host preparation use
 * this exact boundary; no caller may execute a tool directly after policy.
 */
export async function admitToolCall(
  inputCall: ToolCall,
  config: LoopConfig,
  iteration: number
): Promise<ToolCallAdmission> {
  let call = inputCall
  // Non-object arguments are refused before any validator reads a field of them.
  let validation: ValidationResult =
    nonObjectArgumentsRefusal(call.arguments) ??
    config.toolOutputProcessor.beforeExecution(call.name, call.arguments)
  if (validation.is_valid) {
    validation =
      (await config.toolRegistry.get(call.name)?.validateParams?.(call.arguments)) ?? validation
  }
  if (!validation.is_valid) {
    config.events.emit({
      type: 'safety:input_blocked',
      data: { toolName: call.name, errors: validation.errors, iteration },
      timestamp: new Date(),
    })
    noteEffectiveMode(config)
    return {
      kind: 'result',
      toolResult: {
        tool_call_id: call.id,
        name: call.name,
        content: `Parameter validation failed: ${validation.errors.join(', ')}`,
        is_error: true,
      },
    }
  }

  let toolIdentity: ToolIdentity | undefined
  let gate: AdmissionGate | GateRefusal
  if (config.guardrails) {
    toolIdentity = resolveToolIdentityFromRegistry(call.name, config.toolRegistry, call.arguments)
    const key = `${toolIdentity.provenance}:${toolIdentity.server ?? ''}:${toolIdentity.name}:${JSON.stringify(call.arguments)}`
    const doomLoop = recordAndCheck(config.conversation.guardrail_doom_loop ?? { count: 0 }, key)
    config.conversation.guardrail_doom_loop = doomLoop.state
    if (doomLoop.tripped) {
      recordDecision('tool', 'deny', 'current', 'denied', 'repeated_identical_call')
      config.events.emit({
        type: 'guardrail:decision',
        data: {
          toolName: call.name,
          decision: 'deny',
          reasonCode: 'repeated_identical_call',
          source: 'current',
          iteration,
        },
        timestamp: new Date(),
      })
      noteEffectiveMode(config)
      return {
        kind: 'result',
        toolResult: {
          tool_call_id: call.id,
          name: call.name,
          content: 'Blocked: repeated identical tool call (doom-loop guard).',
          is_error: true,
        },
      }
    }

    const decision = withDerivedFileReads(
      config,
      call.name,
      toolIdentity,
      await config.guardrails.decide(toolIdentity, call.arguments)
    )
    config.events.emit({
      type: 'guardrail:decision',
      data: {
        toolName: call.name,
        decision: decision.decision,
        reasonCode: decision.reasonCode,
        source: decision.source,
        iteration,
      },
      timestamp: new Date(),
    })
    const mode = config.executionMode ?? 'interactive'
    if (decision.decision === 'deny') {
      recordDecision('tool', 'deny', decision.source, 'denied', decision.reasonCode, mode)
      noteEffectiveMode(config)
      return {
        kind: 'result',
        toolResult: {
          tool_call_id: call.id,
          name: call.name,
          content: `Blocked by guardrail policy (${decision.reasonCode}).`,
          is_error: true,
        },
      }
    }
    if (decision.effectiveInput !== call.arguments) {
      call = { ...call, arguments: decision.effectiveInput }
    }
    if (decision.decision === 'ask') {
      // Resume-safe one-shot: only an exact approve-once grant for this very
      // call (name, call id and arguments) satisfies the ask, and never for a
      // tool the user denied. Allowlists do not.
      const pending = config.conversation.pending_approval
      const denied = isDenied(config.conversation, call.name)
      if (!denied && pending && oneShotMatches(pending, call.name, call.arguments, call.id)) {
        config.conversation.pending_approval = undefined
        recordDecision('tool', 'ask', decision.source, 'executed', decision.reasonCode, mode)
        noteEffectiveMode(config)
        return { kind: 'execute', call, toolIdentity, cause: 'none' }
      } else if (mode === 'unattended') {
        recordDecision('tool', 'deny', decision.source, 'denied', 'approval_unavailable', mode)
        noteEffectiveMode(config)
        return {
          kind: 'result',
          toolResult: {
            tool_call_id: call.id,
            name: call.name,
            content:
              'Blocked: approval required but no approver is available in an autonomous run.',
            is_error: true,
          },
        }
      } else {
        gate = {
          ...guardrailSuspension(call, config, decision, denied),
          cause: 'guardrail_ask',
          guardrail: { source: decision.source, reasonCode: decision.reasonCode },
        }
      }
    } else {
      recordDecision(
        'tool',
        decision.decision,
        decision.source,
        'executed',
        decision.reasonCode,
        mode
      )
      gate = config.loopController.beforeTool(call.name, call.arguments, call.id)
    }
  } else {
    gate = config.loopController.beforeTool(call.name, call.arguments, call.id)
  }
  // With or without approval modes, a refusal is never a card and never runs.
  if (typeof gate === 'object' && gate.type === 'refuse') {
    return refusedAdmission(call, gate.content)
  }

  if (!config.approvalMode) {
    if (gate === 'skip') return skipped(call)
    if (typeof gate === 'object' && gate.type === 'suspend') {
      if (gate.guardrail) {
        const { source, reasonCode } = gate.guardrail
        recordDecision(
          'tool',
          'ask',
          source,
          'ask',
          reasonCode,
          config.executionMode ?? 'interactive'
        )
      }
      return {
        kind: 'suspend',
        approval: {
          ...gate.approval,
          ...(gate.cause !== undefined ? { gate_cause: gate.cause } : {}),
        },
        ...(gate.cause !== undefined ? { cause: gate.cause } : {}),
      }
    }
    return { kind: 'execute', call, toolIdentity }
  }
  return applyApprovalMode(call, config, gate, toolIdentity)
}

/**
 * Applies the Host's `file_read` rules (rules only; hooks are not called) to
 * the files a native tool call declares with `Tool.fileReads`. Today
 * `json_transform {file}`, `git_read` and the GFS upload tools (`path`)
 * declare reads; a tool that reads files without declaring them is not
 * covered. Only a strictly stricter result replaces the
 * call's own decision, marked `fromFileReads`; the deny and ask branches then
 * act on it as usual.
 */
function withDerivedFileReads(
  config: LoopConfig,
  name: string,
  identity: ToolIdentity,
  own: ToolGuardrailDecision
): AdmissionGuardrailDecision {
  if (identity.provenance !== 'native') return own
  const reads = config.toolRegistry.get(name)?.fileReads?.(own.effectiveInput)
  if (reads === undefined) return own
  const derived = config.guardrails?.derivedFileReadDecision(reads)
  if (derived === undefined) return own
  if (derived.decision === own.decision || !atLeastAsStrict(derived.decision, own.decision)) {
    return own
  }
  return {
    ...own,
    decision: derived.decision,
    reasonCode: derived.reasonCode,
    source: derived.source,
    fromFileReads: true,
  }
}

function skipped(call: ToolCall): ToolCallAdmission {
  return {
    kind: 'result',
    toolResult: {
      tool_call_id: call.id,
      name: call.name,
      content: 'Tool execution skipped',
      is_error: false,
    },
  }
}

/** A loop controller's refusal, as the call's error result. */
function refusedAdmission(call: ToolCall, content: string): ToolCallAdmission {
  return {
    kind: 'result',
    toolResult: { tool_call_id: call.id, name: call.name, content, is_error: true },
  }
}

function stopAdmission(call: ToolCall): ToolCallAdmission {
  return {
    kind: 'result',
    stopBatch: true,
    toolResult: {
      tool_call_id: call.id,
      name: call.name,
      content: CANCELLED_TEXT,
      is_error: true,
    },
  }
}

/** Sync the effective mode. Returns it. Logs L2 when a later value differs. */
function noteEffectiveMode(config: LoopConfig): ApprovalMode | undefined {
  const inputs = config.approvalMode
  if (!inputs) return undefined
  const stored = inputs.storedMode()
  const ceiling = inputs.ceiling()
  const cap = inputs.channelCap()
  const effective = effectiveApprovalMode(stored, ceiling, cap)
  const synced = syncEffectiveMode(config.conversation, effective)
  if (synced.changed) {
    logger.info(
      {
        event: 'L2',
        session: approvalLogId(config.conversation.id),
        requestedMode: stored,
        previousEffectiveMode: synced.previous,
        effectiveApprovalMode: effective,
      },
      'Effective approval mode changed'
    )
  }
  return effective
}

function shellPreviewFlags(
  config: LoopConfig,
  toolName: string,
  parameters: Record<string, unknown>
): { truncated: boolean; redacted: boolean } {
  const command = parameters.command
  if (typeof command !== 'string') return { truncated: true, redacted: true }
  const redacted = config.safety.sanitizeOutput(toolName, command).content
  return {
    truncated: Buffer.from(redacted, 'utf8').byteLength > APPROVAL_INPUT_PREVIEW_BYTES,
    redacted: redacted !== command,
  }
}

/**
 * Read every mode getter and decide. Nothing is awaited in here.
 * Callers must not await between this and the table.
 */
function readDecision(
  config: LoopConfig,
  call: ToolCall,
  cause: GateCause | undefined,
  verdict?: ShellVerdict
): ModeDecision {
  const mode = noteEffectiveMode(config) ?? 'manual'
  const inputs = config.approvalMode!
  const command = typeof call.arguments.command === 'string' ? call.arguments.command : undefined
  // The action as the stateless cron gate reads it.
  const action = typeof call.arguments.action === 'string' ? call.arguments.action : ''
  return decideApproval({
    mode,
    channelType: inputs.channelType(),
    toolName: call.name,
    cause,
    statelessCronSchedule:
      inputs.statelessLifecycle() &&
      call.name === 'cron_manage' &&
      STATELESS_CRON_GATED_ACTIONS.has(action),
    grants: {
      task: config.conversation.task_approved_tools ?? new Set<string>(),
      always: config.conversation.auto_approved_tools ?? new Set<string>(),
      autoShell: config.conversation.auto_shell_grants ?? {
        wholeTool: false,
        commands: new Set<string>(),
      },
    },
    ...(command !== undefined ? { command } : {}),
    ...(call.name === GIT_READ ? { contentRead: gitReadReturnsContent(call.arguments) } : {}),
    classifierAvailable: inputs.classifierAvailable(call.arguments),
    ...(verdict ? { verdict } : {}),
  })
}

/** L4: a call that runs only because the chat is in allow_all (cell X1). */
function logAllowAllRun(
  config: LoopConfig,
  call: ToolCall,
  cause: GateCause | undefined,
  decision: ModeDecision
): void {
  if (decision.kind !== 'run' || decision.cell !== 'X1') return
  logger.info(
    {
      event: 'L4',
      session: approvalLogId(config.conversation.id),
      tool: call.name,
      cause,
      mode: 'allow_all',
    },
    'Allow-all tool execution'
  )
}

function materialize(
  decision: ModeDecision,
  call: ToolCall,
  config: LoopConfig,
  cause: GateCause | undefined,
  approval: PendingApproval | undefined,
  toolIdentity: ToolIdentity | undefined,
  guardrail: GuardrailAsk | undefined
): ToolCallAdmission {
  if (decision.kind === 'stop' || decision.kind === 'classify') return stopAdmission(call)
  if (decision.kind === 'deny') return deniedAdmission(decision.cell, call, guardrail)
  if (decision.kind === 'run') {
    logAllowAllRun(config, call, cause, decision)
    return { kind: 'execute', call, toolIdentity, ...(cause !== undefined ? { cause } : {}) }
  }
  if (decision.cell === 'U1') {
    logger.warn(
      { event: 'U1', session: approvalLogId(config.conversation.id), tool: call.name },
      'Approval suspension had no cause'
    )
  }
  const card: PendingApproval = {
    ...(approval ?? {
      request_id: randomUUID(),
      tool_name: call.name,
      parameters: call.arguments,
      description: `Tool "${call.name}" requires approval before execution`,
      tool_call_id: call.id,
      context_snapshot: [],
      authorization_scope: 'turn_tools' as const,
    }),
  }
  if (decision.scope === 'exact_invocation') card.authorization_scope = 'exact_invocation'
  if (cause !== undefined) card.gate_cause = cause
  if (decision.shellCard) {
    card.shellCard = shellCardDescriptor(
      card.parameters,
      shellPreviewFlags(config, card.tool_name, card.parameters)
    )
  }
  return { kind: 'suspend', approval: card, ...(cause !== undefined ? { cause } : {}) }
}

/**
 * A call Telegram, Slack or Teams in allow_all cannot ask about: a tool result,
 * not a card, and the batch goes on. Neither text carries an argument value.
 */
function deniedAdmission(
  cell: 'X3' | 'X4',
  call: ToolCall,
  guardrail: GuardrailAsk | undefined
): ToolCallAdmission {
  let content = STATELESS_SCHEDULE_DENIED_TEXT
  if (cell === 'X3') {
    // decideApproval returns X3 only for cause guardrail_ask, which only the
    // guardrail ask arm of admitToolCall produces, with its decision attached.
    if (!guardrail) throw new Error('X3 deny without the guardrail decision it refuses')
    content =
      `Blocked by guardrail policy (${guardrail.reasonCode}): "${call.name}" needs an ` +
      'approval and this channel has no approval step.'
  }
  return {
    kind: 'result',
    toolResult: { tool_call_id: call.id, name: call.name, content, is_error: true },
  }
}

async function applyApprovalMode(
  call: ToolCall,
  config: LoopConfig,
  gate: AdmissionGate,
  toolIdentity: ToolIdentity | undefined
): Promise<ToolCallAdmission> {
  if (gate === 'skip') return skipped(call)
  let cause: GateCause | undefined = gate === 'proceed' ? 'none' : gate.cause
  let approval = gate === 'proceed' ? undefined : gate.approval
  const guardrail = gate === 'proceed' ? undefined : gate.guardrail
  let decision = readDecision(config, call, cause)
  if (guardrail) {
    // The guardrail ask is recorded once, with the outcome the mode decided.
    const executionMode = config.executionMode ?? 'interactive'
    if (decision.kind === 'deny') {
      recordDecision(
        'tool',
        'deny',
        guardrail.source,
        'denied',
        'approval_unavailable',
        executionMode
      )
    } else {
      recordDecision('tool', 'ask', guardrail.source, 'ask', guardrail.reasonCode, executionMode)
    }
  }
  const redirected = typedGitRedirect(config, call, decision)
  if (redirected) return redirected
  if (decision.kind === 'classify') {
    const verdict = await config.approvalMode!.classify(call, approval?.description ?? '')
    if (verdict === 'CANCELLED') return stopAdmission(call)
    const fresh = config.loopController.beforeTool(call.name, call.arguments, call.id)
    if (fresh === 'skip') return skipped(call)
    if (fresh === 'proceed') {
      cause = 'none'
      approval = undefined
    } else if (fresh.type === 'refuse') {
      return refusedAdmission(call, fresh.content)
    } else {
      cause = fresh.cause
      approval = fresh.approval
    }
    decision = readDecision(config, call, cause, verdict)
  }
  return materialize(decision, call, config, cause, approval, toolIdentity, guardrail)
}

/**
 * The decision for a queued helper card when it reaches the front of the
 * queue: the mode, grants and denials may have changed while it waited.
 *
 * A guardrail ask keeps its cause. Any other cause is derived again from the
 * loop controller, which reads new denials; the approval it would mint is
 * discarded. The decision then comes from the same table the gate reads.
 *
 * It calls no classifier and no guardrail hook, and it leaves the guardrail's
 * repeated-call counter alone: that is what makes it a re-check rather than a
 * new admission. A decision that needs the classifier shows the card: the
 * call was carded, so it never had an approving verdict. A run in allow_all
 * (X1) writes the same L4 line admission writes for it.
 */
export function recheckQueuedApproval(
  config: LoopConfig,
  approval: PendingApproval
): 'run' | 'deny' | 'card' {
  if (!config.approvalMode) return 'card'
  const call: ToolCall = {
    id: approval.tool_call_id,
    name: approval.tool_name,
    arguments: approval.parameters,
  }
  let cause: GateCause | undefined
  if (approval.gate_cause === 'guardrail_ask') {
    cause = 'guardrail_ask'
  } else {
    const gate = config.loopController.beforeTool(call.name, call.arguments, call.id)
    if (gate === 'skip' || (typeof gate === 'object' && gate.type === 'refuse')) return 'deny'
    cause = gate === 'proceed' ? 'none' : gate.cause
  }
  const decision = readDecision(config, call, cause)
  if (decision.kind === 'run') {
    logAllowAllRun(config, call, cause, decision)
    return 'run'
  }
  if (decision.kind === 'deny') return 'deny'
  // `card` or `classify`. `stop` needs a CANCELLED verdict, and none is passed.
  return 'card'
}

/**
 * True when `git_read` would run with no card in auto for any arguments:
 * registered for this task, no tool-lane guardrails (its verdict would depend
 * on arguments the redirect does not have), not denied, and its CRD cause
 * (`approvalAlso` included) gives a run cell.
 */
function gitReadCardFree(config: LoopConfig): boolean {
  const tool = config.toolRegistry.get(GIT_READ)
  if (!tool) return false
  if (config.guardrails !== undefined) return false
  if (isDenied(config.conversation, GIT_READ)) return false
  const approvalTools = config.approvalMode?.approvalTools
  if (!approvalTools) return false
  const decision = decideApproval({
    mode: 'auto',
    channelType: config.approvalMode?.channelType(),
    toolName: GIT_READ,
    cause: nativeApprovalCause(tool, GIT_READ, {}, approvalTools()),
    // git_read is not cron_manage.
    statelessCronSchedule: false,
    grants: {
      task: config.conversation.task_approved_tools ?? new Set<string>(),
      always: config.conversation.auto_approved_tools ?? new Set<string>(),
      autoShell: { wholeTool: false, commands: new Set<string>() },
    },
    // The redirect points only names-only commands to git_read.
    contentRead: false,
    classifierAvailable: false,
  })
  return decision.kind === 'run'
}

/**
 * In auto, a typed read-only git shell command that would be classified or
 * carded as A3 is answered with a fixed text that points to `git_read`, once
 * per command text per task. A shell the user denied (A5) is never
 * redirected: the redirect must not steer around a denial. Grants,
 * admin-forced, live and guardrail causes, and every manual or allow-all cell
 * keep today's path.
 */
function typedGitRedirect(
  config: LoopConfig,
  call: ToolCall,
  decision: ModeDecision
): ToolCallAdmission | undefined {
  if (call.name !== 'shell_exec') return undefined
  const command = call.arguments.command
  if (typeof command !== 'string') return undefined
  const eligible =
    decision.cell === 'A3' && (decision.kind === 'classify' || decision.kind === 'card')
  if (!eligible) return undefined
  // Only names-only commands git_read can run: it cards content reads in
  // auto too, and a pointer for a flag it lacks only costs a turn.
  const typed = matchTypedGitRead(command)
  if (typed === null || typed.content || !typed.expressible) return undefined
  // A directory git_read cannot take (outside the workspace, or rewritten by
  // the shell) would only cost a turn.
  if (typed.directory === null) return undefined
  const conversation = config.conversation
  // Whitespace variants are the same command: re-sending one is the escape.
  const key = command.trim().split(/\s+/).join(' ')
  if (conversation.task_git_redirected?.has(key) === true) return undefined
  if (!gitReadCardFree(config)) return undefined
  ;(conversation.task_git_redirected ??= new Set()).add(key)
  conversation.git_redirect_pending = true
  logger.info(
    { event: 'git_redirect', session: approvalLogId(conversation.id) },
    'Typed git command redirected to git_read'
  )
  return {
    kind: 'result',
    report: true,
    toolResult: {
      tool_call_id: call.id,
      name: call.name,
      content: GIT_REDIRECT_TEXT,
      is_error: false,
    },
  }
}

/**
 * The post_tool_use transform for one call, or undefined when no post hook is
 * installed. It runs inside executeSingleTool so a tool's finalizeResult fence
 * measures and publishes the transformed content, not the raw output.
 */
function guardrailResultTransform(
  config: LoopConfig,
  call: ToolCall,
  toolIdentity: ToolIdentity | undefined
): ((result: ToolResult) => Promise<ToolResult>) | undefined {
  const { guardrails } = config
  if (!guardrails?.transformResult || !toolIdentity) return undefined
  return async (result: ToolResult): Promise<ToolResult> => {
    const view = await guardrails.transformResult!(toolIdentity, call.arguments, {
      content: result.content,
      isError: result.is_error,
    })
    return view.content === result.content ? result : { ...result, content: view.content }
  }
}

export async function executeAdmittedTool(
  admission: Extract<ToolCallAdmission, { kind: 'execute' }>,
  config: LoopConfig,
  iteration: number,
  requestImages?: RequestImageUsage
): Promise<ToolResult> {
  const transformResult = guardrailResultTransform(config, admission.call, admission.toolIdentity)
  return executeSingleTool(admission.call, config, iteration, transformResult, requestImages)
}

/**
 * The same post_tool_use transform for a call a person approved, which the
 * resume path runs outside the loop, in every approval mode.
 */
export function approvedToolResultTransform(
  call: ToolCall,
  config: LoopConfig
): ((result: ToolResult) => Promise<ToolResult>) | undefined {
  const toolIdentity = config.guardrails
    ? resolveToolIdentityFromRegistry(call.name, config.toolRegistry, call.arguments)
    : undefined
  return guardrailResultTransform(config, call, toolIdentity)
}
