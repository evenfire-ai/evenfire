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
 * Every outcome settles through one function, in this order: the entry is
 * removed and the timer cleared, `onSettled` runs (its synchronous part applies
 * the deny and expiry effects), the request's promise resolves, and the queue
 * advances. The next card's re-check therefore sees what `onSettled` recorded.
 *
 * A withdrawal (a cancel, `stop()`, a parent abort, the spawn deadline, or a
 * turn with no Desktop binding) settles a card with no next card for the turn,
 * and writes no trace and emits no event.
 */
import { ToolError, ToolErrorCode } from '../core/errors'
import type { PendingApproval } from '../core/types'
import { logger } from '../logger'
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
    else this.notify(card, 'onQueued')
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
      // The call is not run either way; only the durable record is missing.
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

  private show(card: Card): void {
    const now = Date.now()
    card.state = 'visible'
    this.host.openEntry({
      parentTaskId: card.req.parentTaskId,
      requestId: card.requestId,
      binding: card.binding,
      now,
      expiresAt: now + HELPER_CARD_EXPIRY_MS,
    })
    this.notify(card, 'onVisible')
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
    // card at the front keeps the front until step 4, so a card requested
    // from `onSettled` queues behind the cards already waiting.
    if (wasVisible) this.host.closeEntry(card.requestId)
    card.req.signal.removeEventListener('abort', card.onAbort)
    if (this.cards.get(card.requestId) === card) this.cards.delete(card.requestId)
    if (turn && !wasFront) {
      const index = turn.waiting.indexOf(card)
      if (index >= 0) turn.waiting.splice(index, 1)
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

    // 4. The next card. A withdrawal during `onSettled` has already cleared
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
