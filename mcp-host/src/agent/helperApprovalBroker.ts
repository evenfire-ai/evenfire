/**
 * Helper approval cards on a Desktop turn.
 *
 * A helper call that needs the person's approval waits in a per-parent-turn
 * queue. One card is visible per turn, because the Desktop has one card slot;
 * the others wait first in, first out. A card moves through:
 *
 * - **queued:** it waits behind another card. It has no approval-map entry and
 *   no timer, so a decision that carries its request id is not pending.
 * - **front:** the front stays reserved for it while `recheck()` runs, so a
 *   card that arrives meanwhile queues behind it. `run` or `deny` settles the
 *   card without showing it; `card` shows it. A card that reaches an empty
 *   front is re-checked the same way.
 * - **visible:** only now does it get its approval-map entry (kind `helper`)
 *   and its own expiry timer, `HELPER_CARD_EXPIRY_MS` after this moment.
 *   The state machine's approve and deny handlers decide it through the
 *   ordinary binding checks, and its timer expires it.
 *
 * A visible card reaches the person as the parent's own card would: a
 * `suspended` event on the parent's progress stream, the `approval.requested`
 * activity, the governed requested trace and the prompt-history capture. Then
 * the parent's session leaves the running set. The `suspended` payload differs
 * from the parent's card only in its display name, `alwaysApproveAllowed:
 * false` and the absence of `shellCard`; the broker keeps the payload it last
 * emitted so the session views can show the card on reload, and a task-result
 * poll (or a synchronous message, for the turn's first card) can show it to a
 * client that reads no stream. When the number of cards waiting behind it
 * changes, the card is emitted again with the new count, until its settle
 * starts.
 *
 * Every outcome settles through one function, in this order: the entry is
 * removed and the timer cleared, `onSettled` runs (its synchronous part applies
 * the deny and expiry effects), the request's promise resolves, a person's
 * decision is traced and announced, the parent's stream leaves the card, and
 * the queue advances. The next card's re-check therefore sees what
 * `onSettled` recorded.
 *
 * A withdrawal (a cancel, `stop()`, a parent abort, the spawn deadline, or a
 * turn with no Desktop binding) settles a card with no next card for the turn,
 * and writes no trace and emits no decision event.
 */
import { pendingApprovalDisplayNameOverride } from '../core/conversation/pendingApprovalView'
import { ToolError, ToolErrorCode } from '../core/errors'
import type { AgentEvent, PendingApproval } from '../core/types'
import { logger } from '../logger'
import { getDisplayName } from '../progress/intentExtraction'
import type { SseProgressReporter } from '../progress/sseProgressReporter'
import type { SuspendedEvent } from '../progress/types'
import { errorLogFields } from '../subAgents/helperOutcome'
import { HELPER_CARD_EXPIRY_MS } from '../subAgents/limits'

export type HelperCardOutcome =
  | { kind: 'allow'; userId: string }
  | { kind: 'deny'; userId: string }
  | { kind: 'expired' }
  | { kind: 'withdrawn'; cause: 'cancel' | 'deadline' | 'binding' }
  | { kind: 'recheck'; result: 'run' | 'deny'; text?: string }

export type HelperRecheck = { kind: 'run' } | { kind: 'deny'; text: string } | { kind: 'card' }

export interface HelperCardRequest {
  parentTaskId: string
  helperKey: string
  /**
   * The helper's label as the card's display name shows it. The broker and
   * the progress reporter do not redact it, so the caller passes it redacted
   * (the executor's helper card port does).
   */
  label: string
  approval: PendingApproval
  /** Runs when the card reaches the front of its turn's queue. The caller checks spawn denials first. */
  recheck(): HelperRecheck
  /** The card waits behind another card. */
  onQueued(): void
  /** The card just became visible. */
  onVisible(): void
  /**
   * Runs for every outcome. Its synchronous part runs before the queue
   * advances; the promise it returns is the durable save, which a decision
   * awaits.
   */
  onSettled(outcome: HelperCardOutcome): void | Promise<void>
  signal: AbortSignal
}

/** The parent turn's decision binding, as the state machine builds it from the parent's source message. */
export interface HelperCardBinding {
  userId?: string
  channelType?: string
  channelId?: string
}

/**
 * The card as the parent's progress stream last carried it: what the session
 * views show on reload, and a task-result poll or a synchronous message's
 * response shows while the card is open.
 * It never carries `shellCard`.
 */
export type SuspendedCardPayload = Pick<
  SuspendedEvent,
  'requestId' | 'displayName' | 'reason' | 'alwaysApproveAllowed' | 'inputPreview'
>

/**
 * The card with its display name and input preview redacted again, so a
 * secret rotated in after the card was published still does not reach the
 * wire. The display name carries the helper's label, which the model chose.
 * Every read that returns a stored card (the session views and the task-result
 * poll) passes it through here.
 */
export function redactHelperCardPayload(
  card: SuspendedCardPayload,
  redact: (text: string) => string
): SuspendedCardPayload & { shellCard?: undefined } {
  const { inputPreview, displayName, ...rest } = card
  const named = { ...rest, displayName: redact(displayName) }
  if (!inputPreview) return named
  const text = redact(inputPreview.text)
  return {
    ...named,
    inputPreview: { text, truncated: inputPreview.truncated || text !== inputPreview.text },
  }
}

/** The part of the parent's progress reporter the broker uses. */
export type HelperCardReporter = Pick<SseProgressReporter, 'emitSuspended' | 'reportLlmInProgress'>

/** What the broker needs from the state machine that owns the approval map. */
export interface HelperApprovalHost {
  /** The parent turn's binding, or undefined when the parent task is not active. */
  parentBinding(parentTaskId: string): HelperCardBinding | undefined
  /** Adds the card's approval-map entry, kind `helper`, and arms its expiry timer for `expiresAt`. */
  openEntry(card: {
    parentTaskId: string
    requestId: string
    binding: HelperCardBinding
    now: number
    expiresAt: number
  }): void
  /** Clears the card's expiry timer and removes its approval-map entry. */
  closeEntry(requestId: string): void
  /** The parent task's progress reporter, or undefined when it has none. */
  progressReporter(parentTaskId: string): HelperCardReporter | undefined
  /** Publishes on the Host core events only, never on the agent emitter. */
  emitCoreEvent(event: AgentEvent): void
  /** Writes a governed approval trace on the parent task's run. */
  traceApproval(
    parentTaskId: string,
    approval: PendingApproval,
    status: 'requested' | 'approved' | 'denied'
  ): void
  /** Captures the approval prompt into prompt history under its request id. */
  captureApprovalPrompt(parentTaskId: string, approval: PendingApproval): void
  /** Announces a person's decision on the agent events, for the activity log. */
  emitDecision(
    type: 'tool:approval_granted' | 'tool:approval_denied',
    data: { taskId: string; requestId: string }
  ): void
  /**
   * Moves the parent's session from the running set to the suspended set.
   * False when it was not running for this task: a turn resumed after an
   * approval is already suspended.
   */
  moveSessionToSuspended(parentTaskId: string): boolean
}

export type HelperDecisionResult =
  | { ok: true }
  | { ok: false; code: 'denial_not_saved' | 'approval_not_pending' }

/**
 * Why a card's signal aborted. The spawn's execution deadline aborts with the
 * `ToolError` timeout that `executeWithTimeout` builds; every other reason (a
 * cancel, a parent abort, the parent's own limits) is a cancel.
 */
export function withdrawalCause(reason: unknown): 'cancel' | 'deadline' {
  return reason instanceof ToolError && reason.code === ToolErrorCode.Timeout
    ? 'deadline'
    : 'cancel'
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

/**
 * The tool name the parent's own card shows on a Desktop turn: the approval's
 * display override (`Evenfire` for a verified internal tool), else
 * `getDisplayName`. The override is a non-enumerable property of the approval
 * object, so pass the approval itself, not a copy.
 */
export function helperCardToolName(approval: PendingApproval): string {
  return pendingApprovalDisplayNameOverride(approval) ?? getDisplayName(approval.tool_name)
}

/**
 * `Helper <label>: <tool name>`, plus ` (N more waiting)` while cards wait
 * behind it. The tool name is `helperCardToolName`.
 */
export function helperCardDisplayName(
  label: string,
  approval: PendingApproval,
  waiting = 0
): string {
  const name = `Helper ${label}: ${helperCardToolName(approval)}`
  return waiting > 0 ? `${name} (${waiting} more waiting)` : name
}

/** The stored copy of a published card: exactly these fields, never `shellCard`. */
function cardPayload(event: SuspendedEvent): SuspendedCardPayload {
  return {
    requestId: event.requestId,
    displayName: event.displayName,
    reason: event.reason,
    ...(event.alwaysApproveAllowed === false ? { alwaysApproveAllowed: false as const } : {}),
    ...(event.inputPreview ? { inputPreview: { ...event.inputPreview } } : {}),
  }
}

interface Turn {
  readonly parentTaskId: string
  /** The card at the front: being re-checked, or visible. */
  front: Card | undefined
  readonly waiting: Card[]
  /** True while `advance` runs, so a settle inside it does not advance again. */
  advancing: boolean
  /** Set when the turn is withdrawn: nothing advances any more. */
  closed: boolean
}

interface Card {
  readonly req: HelperCardRequest
  readonly requestId: string
  readonly binding: HelperCardBinding
  /** Undefined for a card settled before it joined a queue. */
  turn: Turn | undefined
  state: 'new' | 'queued' | 'front' | 'visible' | 'settled'
  /** The `suspended` payload last published for this card while it was visible. */
  payload: SuspendedCardPayload | undefined
  resolve(outcome: HelperCardOutcome): void
  onAbort(): void
}

/** One per `AgentStateMachine`: the helper cards of every parent turn. */
export class HelperApprovalBroker {
  private readonly turns = new Map<string, Turn>()
  /** Every card not yet settled, by request id. */
  private readonly cards = new Map<string, Card>()

  constructor(private readonly host: HelperApprovalHost) {}

  /**
   * Queues a card for the parent turn. Before this returns, the card has been
   * queued (`onQueued`), shown (`onVisible`), or settled.
   */
  request(req: HelperCardRequest): Promise<HelperCardOutcome> {
    const requestId = req.approval.request_id
    if (this.cards.has(requestId)) {
      return Promise.reject(new Error('A helper card with this request id is already open'))
    }
    let resolve!: (outcome: HelperCardOutcome) => void
    const outcome = new Promise<HelperCardOutcome>(r => {
      resolve = r
    })
    const binding = this.host.parentBinding(req.parentTaskId) ?? {}
    const card: Card = {
      req,
      requestId,
      binding,
      turn: undefined,
      state: 'new',
      payload: undefined,
      resolve,
      onAbort: () => {
        this.settleLogged(card, { kind: 'withdrawn', cause: withdrawalCause(req.signal.reason) })
      },
    }

    if (req.signal.aborted) {
      this.settleLogged(card, { kind: 'withdrawn', cause: withdrawalCause(req.signal.reason) })
      return outcome
    }
    if (
      !nonEmpty(binding.userId) ||
      binding.channelType !== 'rpc' ||
      !nonEmpty(binding.channelId)
    ) {
      logger.warn(
        {
          event: 'helper_card_binding_missing',
          task_id: req.parentTaskId,
          helper_key: req.helperKey,
          user_id_present: nonEmpty(binding.userId),
          channel_type_rpc: binding.channelType === 'rpc',
          channel_id_present: nonEmpty(binding.channelId),
        },
        'Helper card needs a Desktop binding; the call is handed back'
      )
      this.settleLogged(card, { kind: 'withdrawn', cause: 'binding' })
      return outcome
    }

    req.signal.addEventListener('abort', card.onAbort, { once: true })
    this.cards.set(requestId, card)
    let turn = this.turns.get(req.parentTaskId)
    if (!turn) {
      turn = {
        parentTaskId: req.parentTaskId,
        front: undefined,
        waiting: [],
        advancing: false,
        closed: false,
      }
      this.turns.set(req.parentTaskId, turn)
    }
    card.turn = turn
    card.state = 'queued'
    turn.waiting.push(card)
    // Outside `advance`, an empty front means an empty queue.
    if (turn.front === undefined && !turn.advancing) this.advance(turn)
    else {
      this.notify(card, 'onQueued')
      this.reemit(turn)
    }
    return outcome
  }

  /**
   * A person's decision on a visible card, after the state machine's expiry
   * and binding checks. The card settles at once; this then awaits the save
   * `onSettled` returned. A failed save of a deny is `denial_not_saved`.
   */
  async decide(
    requestId: string,
    decision: 'allow' | 'deny',
    userId: string
  ): Promise<HelperDecisionResult> {
    const card = this.cards.get(requestId)
    if (!card || card.state !== 'visible') return { ok: false, code: 'approval_not_pending' }
    const saved = this.settle(card, { kind: decision, userId })
    try {
      await saved
    } catch (err) {
      logger.error(
        {
          event: 'helper_card_save_failed',
          task_id: card.req.parentTaskId,
          helper_key: card.req.helperKey,
          request_id: requestId,
          decision,
          ...errorLogFields(err),
        },
        'Helper card decision could not be saved'
      )
      // The card has settled either way: an allow runs the call and a deny
      // keeps it from running. Only a deny saves a durable record (the
      // parent's denial list), so only a deny reports the failed save.
      if (decision === 'deny') return { ok: false, code: 'denial_not_saved' }
    }
    return { ok: true }
  }

  /** The visible card's timer fired, or a decision found it past its expiry. */
  expire(requestId: string): void {
    const card = this.cards.get(requestId)
    if (!card || card.state !== 'visible') return
    this.settleLogged(card, { kind: 'expired' })
  }

  /** Withdraws every open and queued card of the turn, with no next card. */
  withdrawTurn(parentTaskId: string, cause: 'cancel' | 'deadline'): void {
    const turn = this.turns.get(parentTaskId)
    if (!turn) return
    this.turns.delete(parentTaskId)
    turn.closed = true
    const cards = turn.front ? [turn.front, ...turn.waiting] : [...turn.waiting]
    turn.front = undefined
    turn.waiting.length = 0
    for (const card of cards) this.settleLogged(card, { kind: 'withdrawn', cause })
  }

  /** How many cards wait behind the turn's visible or re-checked card. */
  waitingCount(parentTaskId: string): number {
    return this.turns.get(parentTaskId)?.waiting.length ?? 0
  }

  /**
   * The turn's visible card as its `suspended` event last carried it, or
   * undefined when no card is visible. A card whose settle has started is
   * not visible.
   */
  openCard(parentTaskId: string): SuspendedCardPayload | undefined {
    const front = this.turns.get(parentTaskId)?.front
    if (front?.state !== 'visible' || !front.payload) return undefined
    const { inputPreview, ...rest } = front.payload
    return inputPreview ? { ...rest, inputPreview: { ...inputPreview } } : rest
  }

  /** Every visible card, with its parent task. */
  visibleCards(): Array<{ parentTaskId: string; approval: PendingApproval }> {
    const visible: Array<{ parentTaskId: string; approval: PendingApproval }> = []
    for (const [parentTaskId, turn] of this.turns) {
      if (turn.front?.state === 'visible') {
        visible.push({ parentTaskId, approval: turn.front.req.approval })
      }
    }
    return visible
  }

  /** The parent tasks that hold an open or queued card. */
  parentTaskIds(): string[] {
    return Array.from(this.turns.keys())
  }

  /** Fills an empty front from the queue, until a card is visible or the queue is empty. */
  private advance(turn: Turn): void {
    if (turn.advancing) return
    turn.advancing = true
    try {
      while (!turn.closed && turn.front === undefined) {
        const card = turn.waiting.shift()
        if (!card) break
        this.present(turn, card)
      }
    } finally {
      turn.advancing = false
    }
    if (
      turn.front === undefined &&
      turn.waiting.length === 0 &&
      this.turns.get(turn.parentTaskId) === turn
    ) {
      this.turns.delete(turn.parentTaskId)
    }
  }

  private present(turn: Turn, card: Card): void {
    turn.front = card
    card.state = 'front'
    // Abort events reach every dependent signal only after all of them are
    // aborted, so a card behind a withdrawn one may already be aborted here.
    if (card.req.signal.aborted) {
      this.settleLogged(card, {
        kind: 'withdrawn',
        cause: withdrawalCause(card.req.signal.reason),
      })
      return
    }
    let check: HelperRecheck
    try {
      check = card.req.recheck()
    } catch (err) {
      // The re-check only spares the person a card; when it fails, the
      // person decides.
      logger.warn(
        {
          event: 'helper_card_recheck_failed',
          task_id: turn.parentTaskId,
          helper_key: card.req.helperKey,
          request_id: card.requestId,
          ...errorLogFields(err),
        },
        'Helper card re-check failed; showing the card'
      )
      check = { kind: 'card' }
    }
    // Withdrawn while the re-check ran.
    if (card.state !== 'front') return
    if (check.kind === 'run') {
      this.settleLogged(card, { kind: 'recheck', result: 'run' })
      return
    }
    if (check.kind === 'deny') {
      this.settleLogged(card, { kind: 'recheck', result: 'deny', text: check.text })
      return
    }
    this.show(card)
  }

  /**
   * The card becomes visible: its entry and timer, then the same signals an
   * ordinary card sends, then `onVisible`. The session move comes last, because
   * it can start another chat's run before it returns.
   */
  private show(card: Card): void {
    const now = Date.now()
    const { parentTaskId, approval } = card.req
    card.state = 'visible'
    this.host.openEntry({
      parentTaskId,
      requestId: card.requestId,
      binding: card.binding,
      now,
      expiresAt: now + HELPER_CARD_EXPIRY_MS,
    })
    this.emitCard(card)
    this.attempt(card, 'approval_requested', () =>
      this.host.emitCoreEvent({
        type: 'tool:approval_needed',
        data: { taskId: parentTaskId, requestId: card.requestId, toolName: approval.tool_name },
        timestamp: new Date(),
      })
    )
    this.attempt(card, 'requested_trace', () =>
      this.host.traceApproval(parentTaskId, approval, 'requested')
    )
    this.attempt(card, 'prompt_history', () =>
      this.host.captureApprovalPrompt(parentTaskId, approval)
    )
    this.notify(card, 'onVisible')
    if (card.state !== 'visible') return
    this.attempt(card, 'session_move', () => this.host.moveSessionToSuspended(parentTaskId))
  }

  /**
   * Publishes the card on the parent's progress stream with the current
   * waiting count, and keeps what the reporter published. The reporter builds
   * the redacted `inputPreview`; the card carries no `shellCard`, so the
   * Desktop shows no shell grant buttons for it.
   */
  private emitCard(card: Card): void {
    const { parentTaskId, approval, label } = card.req
    this.attempt(card, 'suspended', () => {
      const reporter = this.host.progressReporter(parentTaskId)
      if (!reporter) {
        logger.warn(
          {
            event: 'helper_card_reporter_missing',
            task_id: parentTaskId,
            helper_key: card.req.helperKey,
            request_id: card.requestId,
          },
          'Helper card has no progress stream to show it on'
        )
        return
      }
      const published = reporter.emitSuspended(
        helperCardDisplayName(label, approval, card.turn?.waiting.length ?? 0),
        card.requestId,
        {
          reason: approval.reason ?? 'approval_required',
          alwaysApproveAllowed: false,
          toolName: approval.tool_name,
          parameters: approval.parameters,
        }
      )
      // Undefined once the parent's stream has ended; the stored payload stays.
      if (published) card.payload = cardPayload(published)
    })
  }

  /**
   * The count of cards behind the visible card changed: emit it again with the
   * same request id. A card whose settle has started is no longer visible and
   * is never emitted again.
   */
  private reemit(turn: Turn): void {
    const front = turn.front
    if (turn.closed || front?.state !== 'visible') return
    this.emitCard(front)
  }

  /**
   * What a visible card leaves behind once it settles. A person's decision
   * is announced and traced. A decision, an expiry or the spawn deadline
   * clears the card from the parent's stream, because the parent continues;
   * a cancel ends the turn, and its terminal event clears it.
   */
  private afterVisible(card: Card, outcome: HelperCardOutcome): void {
    const { parentTaskId, approval } = card.req
    if (outcome.kind === 'allow' || outcome.kind === 'deny') {
      const allowed = outcome.kind === 'allow'
      this.attempt(card, 'decision_event', () =>
        this.host.emitDecision(allowed ? 'tool:approval_granted' : 'tool:approval_denied', {
          taskId: parentTaskId,
          requestId: card.requestId,
        })
      )
      this.attempt(card, 'decision_trace', () =>
        this.host.traceApproval(parentTaskId, approval, allowed ? 'approved' : 'denied')
      )
    }
    const parentContinues =
      outcome.kind === 'allow' ||
      outcome.kind === 'deny' ||
      outcome.kind === 'expired' ||
      (outcome.kind === 'withdrawn' && outcome.cause === 'deadline')
    if (!parentContinues) return
    this.attempt(card, 'llm_in_progress', () =>
      this.host
        .progressReporter(parentTaskId)
        ?.reportLlmInProgress({ taskId: parentTaskId, iteration: 0, elapsedMs: 0 })
    )
  }

  /**
   * The one settle path for every outcome. Returns the save `onSettled`
   * returned; a synchronous throw from it becomes a rejected save.
   */
  private settle(card: Card, outcome: HelperCardOutcome): Promise<void> {
    if (card.state === 'settled') return Promise.resolve()
    const wasVisible = card.state === 'visible'
    const turn = card.turn
    const wasFront = turn?.front === card
    card.state = 'settled'

    // 1. The entry and the timer, and a queued card's place in the queue. A
    // card at the front keeps the front until step 5, so a card requested
    // from `onSettled` queues behind the cards already waiting.
    if (wasVisible) this.host.closeEntry(card.requestId)
    card.req.signal.removeEventListener('abort', card.onAbort)
    if (this.cards.get(card.requestId) === card) this.cards.delete(card.requestId)
    let leftQueue = false
    if (turn && !wasFront) {
      const index = turn.waiting.indexOf(card)
      if (index >= 0) {
        turn.waiting.splice(index, 1)
        leftQueue = true
      }
    }

    // 2. The effects, before any other card of the turn moves.
    let saved: Promise<void>
    try {
      saved = Promise.resolve(card.req.onSettled(outcome))
    } catch (err) {
      saved = Promise.reject(err)
    }

    // 3. The helper's answer.
    card.resolve(outcome)

    // 4. The parent's stream and run trace. A queued card that leaves changes
    // the visible card's waiting count.
    if (wasVisible) this.afterVisible(card, outcome)
    if (turn && leftQueue) this.reemit(turn)

    // 5. The next card. A withdrawal during `onSettled` has already cleared
    // the front and closed the turn.
    if (turn && wasFront) {
      if (turn.front === card) turn.front = undefined
      this.advance(turn)
    }
    return saved
  }

  /** Settles a card whose save nobody awaits; a failed save is logged. */
  private settleLogged(card: Card, outcome: HelperCardOutcome): void {
    this.settle(card, outcome).catch(err => {
      logger.error(
        {
          event: 'helper_card_save_failed',
          task_id: card.req.parentTaskId,
          helper_key: card.req.helperKey,
          request_id: card.requestId,
          outcome: outcome.kind,
          ...errorLogFields(err),
        },
        'Helper card outcome could not be saved'
      )
    })
  }

  /**
   * Runs one of the signals a card sends to the parent's stream, the activity
   * log, the run trace, prompt history or the session processor. They run
   * inside a decision, a timer or another card's settle, so a throw is logged
   * and the card and its queue go on: the card stays decidable either way.
   */
  private attempt(card: Card, step: string, run: () => unknown): void {
    try {
      run()
    } catch (err) {
      logger.error(
        {
          event: 'helper_card_signal_failed',
          task_id: card.req.parentTaskId,
          helper_key: card.req.helperKey,
          request_id: card.requestId,
          step,
          ...errorLogFields(err),
        },
        'Helper card signal failed'
      )
    }
  }

  /**
   * Runs a notification callback. It may run inside another card's decision or
   * timer, so a throw is logged and the queue keeps going.
   */
  private notify(card: Card, callback: 'onQueued' | 'onVisible'): void {
    try {
      card.req[callback]()
    } catch (err) {
      logger.warn(
        {
          event: 'helper_card_callback_failed',
          task_id: card.req.parentTaskId,
          helper_key: card.req.helperKey,
          request_id: card.requestId,
          callback,
          ...errorLogFields(err),
        },
        'Helper card callback failed'
      )
    }
  }
}
