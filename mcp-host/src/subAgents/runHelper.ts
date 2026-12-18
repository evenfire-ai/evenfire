import {
  type HelperCardOutcome,
  type HelperCardRequest,
  type HelperRecheck,
  helperCardToolName,
} from '../agent/helperApprovalBroker'
import type { HelperLoop } from '../agent/helperLoopBuilder'
import type { ApprovalMode } from '../core/approval/approvalMode'
import {
  buildConnectRequiredApproval,
  extractConnectRequiredMarker,
} from '../core/extensions/mcpApprovalGateController'
import type { Safety } from '../core/interfaces'
import {
  approvedCallMessages,
  executeApprovedTool,
  resolveApprovedBatch,
} from '../core/orchestration/approvedCall'
import { recheckQueuedApproval } from '../core/orchestration/toolCallPolicy'
import { runToolUseLoop, validateToolLinkages } from '../core/orchestration/toolUseLoop'
import {
  appendToolResults,
  collectToolAttachments,
  unansweredBatchResults,
} from '../core/orchestration/toolUseLoopMessages'
import { isInternalGeneratedArtifactAttachment } from '../core/tools/generatedArtifactAttachments'
import type { ChatMessage, LoopResult, PendingApproval, ToolResult } from '../core/types'
import { logger } from '../logger'
import type { HelperSlot } from './capacity'
import type { HelperClock } from './helperClock'
import {
  type DeniedEntry,
  type HelperFailReason,
  type HelperResult,
  type HelperStatus,
  type NeedsApprovalEntry,
  deniedEntry,
  errorLogFields,
  isContextOverflowError,
  truncateAnswer,
} from './helperOutcome'
import {
  HANDBACK_ARGUMENTS_MAX_CHARS,
  HANDBACK_MAX_ENTRIES,
  HELPER_CARD_DENIED_TEXT,
  HELPER_CARD_EXPIRED_TEXT,
  HELPER_MAX_ITERATIONS,
  HELPER_RECHECK_DENIED_TEXT,
  HELPER_SPAWN_DENIED_TEXT,
  WITHHELD_RESULT_TEXT,
  connectRequiredResultText,
  unavailableToolResultText,
} from './limits'
import {
  helperCardsTotal,
  helperNeedsApprovalTotal,
  helperRunningSeconds,
  helpersTotal,
} from './metrics'
import type { SpawnDenials } from './spawnDenials'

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

/**
 * What a helper uses to ask the person for its calls: one per helper, and
 * only when cards apply. The spawn tool builds the spawn's part
 * (`HelperSpawnCards`); the executor adds the parent's side.
 */
export interface HelperCardPort {
  /** The spawn's one set of calls the person refused, or whose card expired. */
  spawnDenials: SpawnDenials
  /** This helper's `denied` list: runHelper appends to it and returns it as `HelperResult.denied`. */
  denied: DeniedEntry[]
  /**
   * Queues a card on the parent turn: the broker's `request`, with the parent
   * task id and the label redacted. The broker puts the label in the card's
   * display name as it gets it.
   */
  request(req: Omit<HelperCardRequest, 'parentTaskId'>): Promise<HelperCardOutcome>
  /** Records a person's deny on the parent conversation, in memory. */
  recordDenial(toolName: string, userId: string): void
  /** Saves the parent chat's denial list. */
  persistDenials(): Promise<void>
  /** Resolves a spillover ref of the approval's batch results, as the parent's resume does. */
  resolveSpillover(m: { content: string; spillover_ref?: string }): Promise<string>
  /** The helper's running slot: given back while the helper waits on a card. */
  slot: HelperSlot
  /**
   * The helper's running-time clock: paused while it waits on a card or for a
   * slot. Its running time is the helper's `helper_running_seconds` sample.
   */
  clock: HelperClock
  /** What the helper is doing, for the progress lines and the parent's clock. */
  waiting(state: 'card' | 'queued' | 'slot' | 'running', displayName?: string): void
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
   * Metric labels. `mode` is read at each withheld call and at each card
   * decision or expiry, so the label is the approval mode in force then, not
   * the mode when the helper started.
   */
  metrics: { mode: () => ApprovalMode; surface: HelperSurface }
  /** Id used in logs. Defaults to the label. */
  helperKey?: string
  /**
   * Present only when approval cards apply: a Desktop turn with
   * `helperApprovalCards` on, read once when the spawn starts.
   */
  cards?: HelperCardPort
}

interface Outcome {
  status: HelperStatus
  reason?: HelperFailReason
  answer: string
}

/**
 * What follows a call the loop suspended: an error result for it, the
 * request rebuilt after it ran, or the helper's end.
 */
type ApprovalStep =
  | { kind: 'refused'; text: string }
  | { kind: 'ran'; messages: ChatMessage[] }
  | { kind: 'end'; outcome: Outcome }

function signalOutcome(input: HelperRunInput): Outcome | undefined {
  if (input.timeoutSignal.aborted) return { status: 'timed_out', answer: '' }
  if (input.signal.aborted) return { status: 'cancelled', answer: '' }
  return undefined
}

function helperKeyOf(input: HelperRunInput): string {
  return input.helperKey ?? input.label
}

/**
 * A card request that rejected or threw for its own reason, a broker fault,
 * already logged as `helper_card_request_failed`. It ends the helper
 * `failed`/`error` even when the helper's signal has also aborted, so the
 * fault is not reported as a cancel or a timeout.
 */
class HelperCardRequestFailed extends Error {
  constructor(cause: unknown) {
    super('Helper card request failed', { cause })
    this.name = 'HelperCardRequestFailed'
  }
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
 * Drives one helper's loop to an outcome. Iterations count across re-entries
 * up to HELPER_MAX_ITERATIONS.
 *
 * A call that needs the person's approval:
 * - Without `input.cards` (stage 1), it is withheld: it is handed back as a
 *   needs_approval entry, the helper gets an error result, and the loop runs
 *   again.
 * - With `input.cards`, a tool the helper registry lacks and a connector
 *   sign-in keep the stage 1 result, and a call the person already refused
 *   in this spawn is refused again with no card. Any other call waits on the
 *   person's card, with the helper's slot given back and its clock paused.
 *   An allow runs the call through the approved-call sequence of the
 *   parent's resume, and the loop runs again. A deny or an expiry gives the
 *   helper an error result and adds a `denied` entry. A queue-front re-check
 *   runs or refuses the call with no card. A turn with no Desktop binding
 *   hands the call back as in stage 1.
 *
 * The context manager stays active on re-entry (skipContextManager is never
 * set). The parent skips it on a resume because it replays a frozen request;
 * the helper continues in memory, so its next request is a normal one.
 */
export async function runHelper(input: HelperRunInput, loop: HelperLoop): Promise<HelperResult> {
  const startedAt = Date.now()
  const helperKey = helperKeyOf(input)
  const labelLength = [...input.label].length
  const needsApproval: NeedsApprovalEntry[] = []
  const seen = new Set<string>()
  let omitted = 0
  const handBack = (approval: PendingApproval): string =>
    withhold(input, loop, approval, needsApproval, seen, () => {
      omitted += 1
    })
  const denied = input.cards?.denied ?? []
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
      const step: ApprovalStep = input.cards
        ? await cardStep(input, input.cards, loop, approval, handBack)
        : { kind: 'refused', text: handBack(approval) }
      if (step.kind === 'end') {
        outcome = step.outcome
        break
      }
      const stopped = signalOutcome(input)
      if (stopped) {
        outcome = stopped
        break
      }
      messages =
        step.kind === 'ran' ? step.messages : refusedCallMessages(loop, approval, step.text)
    }
  } catch (err) {
    outcome =
      err instanceof HelperCardRequestFailed
        ? { status: 'failed', reason: 'error', answer: '' }
        : errorOutcome(input, err, labelLength)
  }

  // `duration_ms` is wall time. The histogram is running time: a card and the
  // slot wait after it are paused on the helper's clock, so they are not in
  // it. Without cards the clock never pauses, and wall time is running time.
  const durationMs = Date.now() - startedAt
  const runningMs = input.cards ? input.cards.clock.runningMs() : durationMs
  helpersTotal.inc({ status: outcome.status })
  helperRunningSeconds.observe(runningMs / 1000)
  logger.info(
    {
      event: 'helper_finished',
      task_id: input.taskId,
      helper_key: helperKey,
      status: outcome.status,
      reason: outcome.reason,
      duration_ms: durationMs,
      needs_approval_count: needsApproval.length,
      denied_count: denied.length,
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
    partial: needsApproval.length > 0 || omitted > 0 || denied.length > 0,
    needs_approval: needsApproval,
    ...(omitted > 0 ? { needs_approval_omitted: omitted } : {}),
    denied,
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

/**
 * The next request after a call that did not run: the frozen request, its
 * batch results it does not answer yet, then an error result for the call.
 */
function refusedCallMessages(
  loop: HelperLoop,
  approval: PendingApproval,
  text: string
): ChatMessage[] {
  const toolResult: ToolResult = {
    tool_call_id: approval.tool_call_id,
    name: approval.tool_name,
    content: text,
    is_error: true,
  }
  const snapshot = [...approval.context_snapshot]
  const messages = [...snapshot]
  appendToolResults(
    messages,
    [...unansweredBatchResults(snapshot, approval.completed_results ?? []), toolResult],
    [...(approval.attachments ?? [])],
    loop.config.imageSourceIdentity === true
  )
  validateToolLinkages(messages)
  return messages
}

/**
 * A suspended call when approval cards apply, in this order: a tool the
 * helper registry lacks and a connector sign-in keep the stage 1 result; a
 * call in the spawn-local denial set is refused again with no card; any
 * other call waits on the person.
 */
async function cardStep(
  input: HelperRunInput,
  cards: HelperCardPort,
  loop: HelperLoop,
  approval: PendingApproval,
  handBack: (approval: PendingApproval) => string
): Promise<ApprovalStep> {
  if (loop.registry.get(approval.tool_name) === null || approval.reason === 'connect_required') {
    return { kind: 'refused', text: handBack(approval) }
  }
  // The arrival wrapper refuses most such calls before the gate. A guardrail
  // ask never reaches the wrapper, so it is refused here.
  if (addSpawnDenial(cards, approval)) return { kind: 'refused', text: HELPER_SPAWN_DENIED_TEXT }
  const outcome = await askPerson(input, cards, loop, approval)
  switch (outcome.kind) {
    case 'allow':
      return runApprovedCall(input, cards, loop, approval, handBack, true)
    case 'recheck':
      return outcome.result === 'run'
        ? runApprovedCall(input, cards, loop, approval, handBack, false)
        : { kind: 'refused', text: outcome.text ?? HELPER_RECHECK_DENIED_TEXT }
    case 'deny':
      return { kind: 'refused', text: HELPER_CARD_DENIED_TEXT }
    case 'expired':
      return { kind: 'refused', text: HELPER_CARD_EXPIRED_TEXT }
    case 'withdrawn':
      // No Desktop binding: the call is handed back as in stage 1.
      if (outcome.cause === 'binding') return { kind: 'refused', text: handBack(approval) }
      return { kind: 'end', outcome: signalOutcome(input) ?? { status: 'cancelled', answer: '' } }
  }
}

/**
 * Adds the `denied` entry of a call in the spawn-local denial set, with the
 * reason the set holds for it. False when the call is not in the set.
 */
function addSpawnDenial(cards: HelperCardPort, approval: PendingApproval): boolean {
  const reason = cards.spawnDenials.reasonFor(approval.tool_name, approval.parameters)
  if (reason === undefined) return false
  cards.denied.push(deniedEntry(approval.tool_name, approval.parameters, reason))
  return true
}

/**
 * Waits on the person for one call. The helper gives its slot back and
 * pauses its clock; once the card settles it waits for a slot, outside its
 * running time, then its clock runs again. A helper has one card at a time,
 * so its slot is never retaken twice at once.
 *
 * A request that rejects or throws is logged, and after the slot wait it
 * ends the helper as `HelperCardRequestFailed`, also when the helper's signal
 * aborted meanwhile.
 *
 * The broker gets the approval object the loop produced: its display
 * override is not an enumerable property, so a copy would lose it.
 */
async function askPerson(
  input: HelperRunInput,
  cards: HelperCardPort,
  loop: HelperLoop,
  approval: PendingApproval
): Promise<HelperCardOutcome> {
  const toolName = helperCardToolName(approval)
  cards.slot.giveBack()
  cards.clock.pause()
  let answer: { outcome: HelperCardOutcome } | { failure: HelperCardRequestFailed }
  try {
    const outcome = await cards.request({
      helperKey: helperKeyOf(input),
      label: input.label,
      approval,
      recheck: () => recheckCard(cards, loop, approval),
      onQueued: () => cards.waiting('queued', toolName),
      onVisible: () => cards.waiting('card', toolName),
      onSettled: settled => settleCard(input, cards, approval, settled),
      signal: input.signal,
    })
    answer = { outcome }
  } catch (err) {
    logger.error(
      {
        event: 'helper_card_request_failed',
        task_id: input.taskId,
        helper_key: helperKeyOf(input),
        request_id: approval.request_id,
        ...errorLogFields(err),
      },
      'Helper card request failed'
    )
    answer = { failure: new HelperCardRequestFailed(err) }
  }
  cards.waiting('slot')
  try {
    await cards.slot.retake(input.signal)
  } catch (err) {
    // The retake rejects only with the signal's reason. A request failure,
    // already logged, is the helper's outcome and wins over it.
    throw 'failure' in answer ? answer.failure : err
  } finally {
    // Paired with the pause, also when the helper's signal ends the wait.
    cards.clock.resume()
  }
  if ('failure' in answer) throw answer.failure
  cards.waiting('running')
  return answer.outcome
}

/**
 * The queue-front re-check. A call in the spawn-local denial set is refused
 * before the decision is read again: through the approval chain, the
 * arrival wrapper would refuse it with its own entry and text.
 */
function recheckCard(
  cards: HelperCardPort,
  loop: HelperLoop,
  approval: PendingApproval
): HelperRecheck {
  if (addSpawnDenial(cards, approval)) return { kind: 'deny', text: HELPER_SPAWN_DENIED_TEXT }
  switch (recheckQueuedApproval(loop.config, approval)) {
    case 'run':
      return { kind: 'run' }
    case 'deny':
      return { kind: 'deny', text: HELPER_RECHECK_DENIED_TEXT }
    case 'card':
      return { kind: 'card' }
  }
}

/**
 * The broker's `onSettled`. It runs before the turn's next card is
 * re-checked, so a deny or an expiry is in the spawn-local set by then. A
 * deny returns the save of the parent's denial list, which the person's
 * decision awaits; the helper does not wait for it. Each decision or expiry
 * adds one card sample, with the mode in force now.
 */
function settleCard(
  input: HelperRunInput,
  cards: HelperCardPort,
  approval: PendingApproval,
  outcome: HelperCardOutcome
): Promise<void> | undefined {
  const { tool_name: toolName, parameters } = approval
  if (outcome.kind === 'deny') {
    cards.spawnDenials.add(toolName, parameters, 'denied')
    cards.denied.push(deniedEntry(toolName, parameters, 'denied'))
    cards.recordDenial(toolName, outcome.userId)
    helperCardsTotal.inc({ outcome: 'deny', mode: input.metrics.mode() })
    return cards.persistDenials()
  }
  if (outcome.kind === 'expired') {
    cards.spawnDenials.add(toolName, parameters, 'approval_timeout')
    cards.denied.push(deniedEntry(toolName, parameters, 'approval_timeout'))
    helperCardsTotal.inc({ outcome: 'expired', mode: input.metrics.mode() })
    return undefined
  }
  if (outcome.kind === 'allow') {
    helperCardsTotal.inc({ outcome: 'allow', mode: input.metrics.mode() })
  }
  return undefined
}

/**
 * Runs a call the person allowed, or one the queue-front re-check now runs,
 * through the approved-call sequence of the parent's resume, with the
 * helper's loop config. Only a person's allow ties the call's governed event
 * to the request id: a call the re-check runs had no card.
 *
 * A dead spillover ref throws `ApprovalExpiredError`, which ends the helper
 * `failed`/`error`; the parent turn goes on. A tool that throws gives an
 * error result, as in the loop, and the helper continues.
 */
async function runApprovedCall(
  input: HelperRunInput,
  cards: HelperCardPort,
  loop: HelperLoop,
  approval: PendingApproval,
  handBack: (approval: PendingApproval) => string,
  personAllowed: boolean
): Promise<ApprovalStep> {
  if (!approval.context_snapshot?.length) {
    // The loop saves the request with every suspension, so this should never
    // happen. Without it the call cannot be run, as on the parent's resume.
    logger.error(
      {
        event: 'helper_approved_call_without_context',
        task_id: input.taskId,
        helper_key: helperKeyOf(input),
        request_id: approval.request_id,
      },
      'Approved helper call has no saved context'
    )
    return { kind: 'end', outcome: { status: 'failed', reason: 'error', answer: '' } }
  }
  if (personAllowed) loop.correlateApproval(approval.tool_call_id, approval.request_id)
  const { batch } = await resolveApprovedBatch(approval, cards.resolveSpillover)
  const result = await executeApprovedTool(approval, loop.config, batch)
  if (loop.config.onAttachments) {
    const attachments = collectToolAttachments([result], [])
    if (attachments.length > 0) loop.config.onAttachments(attachments)
  }
  // The helper never keeps the call as its pending approval. Clear it anyway,
  // so no later call can use it as a one-shot.
  loop.config.conversation.pending_approval = undefined
  const imageSourceIdentity = loop.config.imageSourceIdentity === true
  const connect = extractConnectRequiredMarker(result.metadata)
  if (connect) {
    // The connect rule: the result is dropped and the call is listed.
    const text = handBack(
      buildConnectRequiredApproval(
        { id: approval.tool_call_id, name: approval.tool_name, arguments: approval.parameters },
        connect
      )
    )
    const refused: ToolResult = {
      tool_call_id: approval.tool_call_id,
      name: approval.tool_name,
      content: text,
      is_error: true,
    }
    return {
      kind: 'ran',
      messages: approvedCallMessages(approval, batch, refused, imageSourceIdentity),
    }
  }
  if (result.stopTurn) {
    return {
      kind: 'end',
      outcome: { status: 'completed', answer: truncateAnswer(result.stopTurn.message) },
    }
  }
  return {
    kind: 'ran',
    messages: approvedCallMessages(approval, batch, result, imageSourceIdentity),
  }
}
