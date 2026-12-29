import { EventEmitter } from 'events'
import type { BudgetVerdict } from '../budget/types'
import type { TaskLifecycle } from '../lifecycle/taskLifecycle'
import type { TransitionEvent } from '../lifecycle/types'
import { logger } from '../logger'
import type { Task } from '../queue/types'

/** Warn when a cancelled or failed run has not settled after this long. The warning releases nothing. */
const SESSION_RELEASE_GRACE_MS = 10_000

export interface SessionProcessorConfig {
  maxConcurrent: number
  /** Minimum interval between task dispatches, not between tool iterations. */
  taskDelayMs?: number
  /**
   * Execute a task. Returns true if the session should stay locked
   * (e.g., task is awaiting approval), false if the session is free.
   */
  executor: (task: Task) => Promise<boolean>
  /** Required for check-before-dispatch tombstone pattern (spec §4.3, §5.1). */
  lifecycle: TaskLifecycle
  /**
   * P1 token budgets (§5.1) — optional pre-task budget check, injected ONLY
   * when `CLERUM_BUDGETS_ENABLED` is on. Runs after the lifecycle transition to
   * 'processing' and before `executor`. The callback is itself fail-open and
   * never throws under normal operation; when undefined the dispatch path is
   * bit-identical to pre-budget behavior (no extra microtask).
   */
  checkTaskBudget?: (task: Task) => Promise<BudgetVerdict>
  /**
   * P1 token budgets (§5.3) — deliver a budget denial to the user. Wired to
   * `AgentStateMachine.handleBudgetDenied`, which routes through the canonical
   * task-failure path (responseCallback + queue.failTask → lifecycle 'failed' +
   * SSE terminal + queue 'task:failed' listener cleanup). Injected together with
   * `checkTaskBudget`.
   */
  onBudgetDenied?: (task: Task, reason?: string) => void
}

/**
 * Per-session task queues with concurrency-limited processing.
 *
 * - Tasks within the same session are serialized (FIFO)
 * - Tasks across different sessions run concurrently (up to maxConcurrent)
 * - FIFO scheduling across ready sessions by insertion order
 * - A session's lock belongs to the task it was dispatched for: a settle or a
 *   release from any other task leaves it alone
 */
export class SessionProcessor extends EventEmitter {
  private sessionQueues = new Map<string, Task[]>()
  /** Locked keys that count toward `maxConcurrent`. */
  private activeSessions = new Set<string>()
  /** Locked keys that do not count toward `maxConcurrent` (a card wait). */
  private suspendedSessions = new Set<string>()
  /**
   * The task that holds each locked key. Set at dispatch; cleared only when
   * the key leaves both sets.
   */
  private sessionOwners = new Map<string, string>()
  /**
   * Keys a helper card moved to the suspended set while the turn's first run
   * still runs. While marked, a release does nothing; the run's settle clears
   * the mark.
   */
  private helperMovedSessions = new Set<string>()
  private config: SessionProcessorConfig
  private nextDispatchAt = 0
  private dispatchTimer: ReturnType<typeof setTimeout> | undefined

  constructor(config: SessionProcessorConfig) {
    super()
    this.config = config
    const delay = config.taskDelayMs ?? 0
    if (!Number.isSafeInteger(delay) || delay < 0 || delay > 2_147_483_647) {
      throw new Error('Invalid task dispatch delay')
    }
  }

  get activeCount(): number {
    return this.activeSessions.size
  }

  get pendingSessionCount(): number {
    let count = 0
    for (const [key, queue] of this.sessionQueues) {
      if (queue.length > 0 && !this.activeSessions.has(key) && !this.suspendedSessions.has(key)) {
        count++
      }
    }
    return count
  }

  /**
   * Enqueue a task for a session. Processing starts automatically
   * if capacity is available.
   */
  enqueue(sessionKey: string, task: Task): void {
    let queue = this.sessionQueues.get(sessionKey)
    if (!queue) {
      queue = []
      this.sessionQueues.set(sessionKey, queue)
    }
    queue.push(task)
    this.emit('task:enqueued', { sessionKey, task })
    this.tryProcessNext()
  }

  /**
   * Try to start processing the next available session.
   * Called after enqueue and after a task completes.
   */
  private tryProcessNext(): void {
    if (this.activeSessions.size >= this.config.maxConcurrent) {
      return
    }

    const readySession = this.pickNextReadySession()
    if (!readySession) {
      return
    }

    const remainingDelay = this.nextDispatchAt - Date.now()
    if (remainingDelay > 0) {
      if (!this.dispatchTimer)
        this.dispatchTimer = setTimeout(() => {
          this.dispatchTimer = undefined
          this.tryProcessNext()
        }, remainingDelay)
      return
    }
    const queue = this.sessionQueues.get(readySession)!
    const task = queue.shift()!

    if (queue.length === 0) {
      this.sessionQueues.delete(readySession)
    }

    // Check-before-dispatch (spec §4.3, §5.1 tombstone pattern).
    // Lifecycle may already say 'cancelled' if user cancelled between enqueue
    // and dispatch. `transition(pending → processing)` returns already_terminal
    // in that case; we skip dispatch and try the next ready session.
    const transitionOutcome = this.config.lifecycle.transition(task.id, 'processing', 'dispatched')
    if (transitionOutcome.kind !== 'applied') {
      this.emit('task:skipped', { sessionKey: readySession, task, outcome: transitionOutcome })
      // Try next ready session (another session may have work waiting)
      this.tryProcessNext()
      return
    }

    this.nextDispatchAt = Date.now() + (this.config.taskDelayMs ?? 0)
    this.activeSessions.add(readySession)
    this.sessionOwners.set(readySession, task.id)
    this.emit('task:started', { sessionKey: readySession, task })

    // When no budget check is wired (flag off), this runs the executor
    // synchronously — no await happens before dispatch, so behavior matches the
    // pre-budget path exactly.
    void this.dispatchWithBudgetCheck(readySession, task)
    this.tryProcessNext()
  }

  /**
   * P1 token budgets (§5.1) — gate the executor behind a one-shot budget check.
   * The check is fail-open (`checkTaskBudget` resolves `{allowed:true}` on any
   * failure), so a denial here means a real budget verdict, never a transport
   * error.
   */
  private async dispatchWithBudgetCheck(sessionKey: string, task: Task): Promise<void> {
    if (this.config.checkTaskBudget) {
      let verdict: BudgetVerdict
      try {
        verdict = await this.config.checkTaskBudget(task)
      } catch (err) {
        // Defense in depth — the callback is already fail-open, but a budget
        // check must never block a task on an unexpected throw (§0.2).
        logger.warn({ taskId: task.id, err }, 'Task budget check failed open')
        verdict = { allowed: true }
      }
      // Informational ops signal (does NOT affect allow/deny). control-api
      // reports any `(provider, model)` used this period without an active price
      // — cost budgets sub-count those as $0, so a missing price row silently
      // understates spend. Log it regardless of the verdict so ops can add the
      // price before the drift grows.
      this.logUnpricedUsage(task, verdict)
      if (!verdict.allowed) {
        this.denyForBudget(sessionKey, task, verdict.reason)
        return
      }
      // Persist the verdict for the P2 per-task brake (max_task_amount). The
      // brake itself lands in P2; P1 only makes the fields reachable.
      task.budgetVerdict = verdict
    }
    this.runExecutor(sessionKey, task)
  }

  /**
   * P1 token budgets — surface `(provider, model)` pairs that had usage this
   * period but no active price (control-api sub-counts them as $0). Purely
   * informational: it never gates the task, only warns for ops visibility.
   */
  private logUnpricedUsage(task: Task, verdict: BudgetVerdict): void {
    if (!verdict.unpriced?.length) return
    logger.warn(
      { taskId: task.id, source: task.source, pairs: verdict.unpriced },
      'Unpriced task usage'
    )
  }

  /**
   * Fail a task that a budget denied. The user-facing delivery is delegated to
   * `onBudgetDenied` (→ `AgentStateMachine.handleBudgetDenied`) so it flows
   * through the exact same path as any other task failure. If that callback is
   * not wired (defense in depth — it is injected together with
   * `checkTaskBudget`), drive the lifecycle terminal directly so the task is
   * never stranded in 'processing'.
   */
  private denyForBudget(sessionKey: string, task: Task, reason?: string): void {
    // The executor never ran, so nothing could have moved or released the key.
    this.unlockSession(sessionKey)
    this.emit('task:budget_denied', { taskId: task.id, reason })
    if (this.config.onBudgetDenied) {
      this.config.onBudgetDenied(task, reason)
    } else {
      this.config.lifecycle.transition(task.id, 'failed', 'error:BUDGET_EXCEEDED')
    }
    this.tryProcessNext()
  }

  /** Dispatch the executor and wire its completion/suspension/failure handling. */
  private runExecutor(sessionKey: string, task: Task): void {
    // The grace only measures how often a cancelled or failed run keeps its
    // conversation queue closed. A running key opens only when executor(task)
    // settles, including a key a helper card moved to the suspended set; only
    // a key suspended by the settle itself opens at a later release.
    let grace: ReturnType<typeof setTimeout> | undefined
    const onTransition = (ev: TransitionEvent): void => {
      if (ev.taskId !== task.id || (ev.to !== 'cancelled' && ev.to !== 'failed')) return
      if (grace) return
      grace = setTimeout(
        () =>
          logger.warn(
            { taskId: task.id },
            'Run did not settle after it ended; conversation queue stays closed'
          ),
        SESSION_RELEASE_GRACE_MS
      )
      grace.unref?.()
    }
    const stopWatching = (): void => {
      if (grace) clearTimeout(grace)
      this.config.lifecycle.off('transition', onTransition)
    }
    this.config.lifecycle.on('transition', onTransition)

    // The run settles the key once. The `.catch` below also receives a throw
    // from a `.then` listener after that settle; it must not settle again.
    let settled = false
    const settleSession = (suspended: boolean): void => {
      if (settled) return
      settled = true
      if (this.sessionOwners.get(sessionKey) !== task.id) {
        // Only the owner's settle may change the lock.
        logger.warn(
          { taskId: task.id },
          'Run settled for a session lock another task holds; lock left unchanged'
        )
        return
      }
      this.helperMovedSessions.delete(sessionKey)
      if (suspended) {
        // Task is awaiting approval — keep session locked so no new tasks
        // can corrupt the conversation. The owner keeps the key until the
        // approval's release.
        this.activeSessions.delete(sessionKey)
        this.suspendedSessions.add(sessionKey)
      } else {
        this.unlockSession(sessionKey)
      }
    }

    this.config
      .executor(task)
      .then(suspended => {
        stopWatching()
        // TaskLifecycle is now authoritative — removed task.status === 'cancelled' band-aid (spec §4.3)
        settleSession(suspended)
        if (suspended) {
          this.emit('task:suspended', { sessionKey, task })
        } else {
          this.emit('task:completed', { sessionKey, task })
        }
        this.tryProcessNext()
      })
      .catch(error => {
        stopWatching()
        settleSession(false)
        // TaskLifecycle is now authoritative — removed task.status === 'cancelled' band-aid (spec §4.3)
        logger.error({ taskId: task.id, err: error }, 'Session task failed')
        this.emit('task:failed', { sessionKey, task, error })
        this.tryProcessNext()
      })
  }

  /** The key leaves both sets, and its lock and owner end. */
  private unlockSession(sessionKey: string): void {
    this.activeSessions.delete(sessionKey)
    this.suspendedSessions.delete(sessionKey)
    this.sessionOwners.delete(sessionKey)
  }

  /**
   * Move a running session to the suspended set while its turn keeps running,
   * because a helper card became visible. The key stays locked but no longer
   * counts toward `maxConcurrent`, and it is marked until the run settles.
   *
   * Returns false, and changes nothing, unless the key is running and owned by
   * `taskId`: on a turn resumed after an approval the key is already
   * suspended, and the ordinary release applies.
   */
  moveRunningToSuspended(sessionKey: string, taskId: string): boolean {
    if (!this.activeSessions.has(sessionKey) || this.sessionOwners.get(sessionKey) !== taskId) {
      return false
    }
    this.activeSessions.delete(sessionKey)
    this.suspendedSessions.add(sessionKey)
    this.helperMovedSessions.add(sessionKey)
    this.tryProcessNext()
    return true
  }

  /**
   * Release a suspended session (called when approval resolves, and by the
   * completion and failure callbacks before the run settles). Allows queued
   * tasks for that session to proceed.
   *
   * Does nothing when `taskId` does not own the key, so the end of one turn
   * cannot clear the next turn's lock, or when a helper card moved the key and
   * the run has not settled. A key that is still running is freed by the
   * run's settle instead. Without `taskId` the owner is not checked.
   */
  releaseSuspendedSession(sessionKey: string, taskId?: string): void {
    if (taskId !== undefined && this.sessionOwners.get(sessionKey) !== taskId) return
    if (this.helperMovedSessions.has(sessionKey)) return
    if (!this.suspendedSessions.has(sessionKey)) return
    this.unlockSession(sessionKey)
    this.tryProcessNext()
  }

  /**
   * Synchronously remove queued tasks matching `predicate` across all session
   * queues WITHOUT triggering dispatch (`tryProcessNext()`). Used by
   * `AgentStateMachine.reconcileChannelIdentity` so obsolete queued User A
   * tasks are purged BEFORE releasing `suspendedSessions` (`X11`, `R85`, `R88`).
   */
  purgeMatchingTasks(predicate: (task: Task, sessionKey: string) => boolean): Task[] {
    const purged: Task[] = []
    for (const [sessionKey, queue] of this.sessionQueues) {
      const remaining: Task[] = []
      for (const task of queue) {
        if (predicate(task, sessionKey)) {
          purged.push(task)
        } else {
          remaining.push(task)
        }
      }
      if (remaining.length === 0) {
        this.sessionQueues.delete(sessionKey)
      } else if (remaining.length !== queue.length) {
        this.sessionQueues.set(sessionKey, remaining)
      }
    }
    return purged
  }

  /**
   * Pick the next session that has pending work and isn't active or suspended.
   */
  private pickNextReadySession(): string | undefined {
    for (const [key, queue] of this.sessionQueues) {
      if (queue.length > 0 && !this.activeSessions.has(key) && !this.suspendedSessions.has(key)) {
        return key
      }
    }
    return undefined
  }
}
