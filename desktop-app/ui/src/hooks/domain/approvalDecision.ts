import { makeTaskKey, parseTaskKey } from '@contexts/AgentTaskTrackerContext'
import { userErrorMessage } from '@lib/userErrorMessage'
import type { ApprovalDecisionResult } from '../../../../src/types'
import type { ApprovalNotificationState } from '../../uiTypes'
import type { SessionFsmState, SessionFsmStore } from './sessionFsm'

/**
 * Central approval-decision logic (spec-v2 §4.7.4). All four decision surfaces
 * (desktop-notification action, in-app bell, in-chat gate, in-flight
 * placeholder) funnel through `decideApproval` so the badge converges the same
 * way from every entry point — closing V8/GAP-N1 (a decision made without a
 * live stream used to leave the sidebar badge stale).
 *
 * The function is dependency-injected (no direct `window.clerum`/React access)
 * so it is exhaustively unit-testable against a real `createSessionFsmStore()`.
 */

/**
 * mcp-host returns HTTP 200 with `{success:false, error}` for an already-decided
 * request. These are the two known messages (`stateMachine.ts:820-828`); matched
 * conservatively — any OTHER `success:false` is treated as a genuine failure
 * (default-conservative per §4.7.4; N6 would replace this with a structured code).
 */
export const APPROVAL_ALREADY_DECIDED_MARKERS = [
  'No pending approval for request',
  'Task is no longer awaiting approval',
] as const

/** mcp-host's structured code for a deny that took effect (call cancelled,
 *  approval consumed, task completed) but whose durable record failed. */
export const APPROVAL_DENIAL_NOT_SAVED_CODE = 'denial_not_saved'

export type ApprovalOutcome = 'ok' | 'already_decided' | 'decided_not_saved' | 'failed'

/** What `decideApproval` settled to. `'not_awaiting'` means the double-decision
 *  guard refused it locally (no RPC). `'decided_not_saved'` means the decision
 *  took effect but was not durably recorded — the request is closed, so it is
 *  NOT retryable. Only `'failed'` leaves the request open for a retry from the
 *  same surface. */
export type ApprovalDecisionSettlement = ApprovalOutcome | 'not_awaiting'

/** Classify a settled approve/deny result. A thrown error (network / non-ok
 *  HTTP) is mapped to `'failed'` by the caller's catch. A nullish result is
 *  treated as success (back-compat: a void RPC that resolved without a body). */
export function classifyApprovalResult(
  result: ApprovalDecisionResult | null | undefined
): ApprovalOutcome {
  if (!result || result.success) return 'ok'
  if (result.code === APPROVAL_DENIAL_NOT_SAVED_CODE) return 'decided_not_saved'
  const error = result.error ?? ''
  if (APPROVAL_ALREADY_DECIDED_MARKERS.some(marker => error.includes(marker))) {
    return 'already_decided'
  }
  return 'failed'
}

export interface ApprovalDecisionTarget {
  /** hostRef ≡ agent (V1/R4). */
  agentRef: string
  chatId: string
  /** Present on surfaces that decide cross-team (notification/bell); the main
   *  process mints the RPC token for this team with it. */
  teamId?: string | null
  taskId: string
  requestId: string
  decision: 'approve' | 'deny'
  /** When true, the host allowlists this exact tool name for later calls. */
  alwaysApprove?: boolean
  /** Auto shell card. Deny stays on the deny route and does not set this. */
  shellAction?: 'once' | 'command' | 'shell'
  // `connect_completed` (U5): the OAuth deep-link returned for an mcp-server;
  // the suspended task is resumed through the SAME approval RPC (mcp-host
  // re-executes the tool with the freshly-minted grant). Always an approve.
  source: 'desktop_notification' | 'inapp_bell' | 'in_chat' | 'placeholder' | 'connect_completed'
}

/**
 * U5 (mcp-oauth reactive consent) — deep-link correlation.
 *
 * Given the FSM snapshot and the `mcpServerName` carried on the OAuth
 * `oauth-completed?source=mcp` deep link, return the resume target for EVERY
 * conversation currently suspended on that server. Correlating by `mcpServerName`
 * (not client_id) is robust to 2+ concurrent suspensions:
 *   - suspensions on OTHER servers do not match and are left untouched;
 *   - a per-user grant is global to the user, so once the connect completes,
 *     every conversation waiting on that server can resume — this returns them all;
 *   - it reads only the FSM snapshot (the single source of truth already used by
 *     resume/reconcile), so no ephemeral client_id→conversation map is needed and
 *     it survives an app restart (the durable suspension re-seeds the snapshot).
 *
 * Pure and total: unit-testable without React. Always yields `decision:'approve'`
 * — a connect completion only ever resumes.
 */
export function resolveConnectResumeTargets(
  snapshot: Record<string, SessionFsmState>,
  mcpServerName: string
): ApprovalDecisionTarget[] {
  const server = String(mcpServerName || '').trim()
  if (!server) return []
  const targets: ApprovalDecisionTarget[] = []
  for (const [chatKey, entry] of Object.entries(snapshot)) {
    if (entry.phase !== 'awaiting_approval' || !entry.activeTaskId) continue
    const requestId = connectRequestFor(entry, server)
    if (requestId === undefined) continue
    const { agentRef, chatId } = parseTaskKey(chatKey)
    targets.push({
      agentRef,
      chatId,
      taskId: entry.activeTaskId,
      requestId,
      decision: 'approve',
      source: 'connect_completed',
    })
  }
  return targets
}

/**
 * The request a completion for `server` resumes on this entry. The local
 * descriptor wins; a chat never opened here only has the connect its catalog
 * page named, which exists for `connect_required` approvals alone.
 */
function connectRequestFor(entry: SessionFsmState, server: string): string | undefined {
  const approval = entry.pendingApproval
  if (approval) {
    return approval.reason === 'connect_required' && approval.mcpServerName === server
      ? approval.requestId
      : undefined
  }
  const connect = entry.catalogConnect
  return connect && connect.mcpServerName === server ? connect.requestId : undefined
}

/**
 * U3 (mcp-oauth proactive consent) — the OAuth deep-link return handler.
 *
 * A `clerum://oauth-completed?source=mcp&mcpServerName=<X>` arrives in TWO
 * independent situations, and BOTH must be handled from the single completion:
 *   - REACTIVE: a turn suspended with `connect_required` is waiting on <X> →
 *     `resolveConnectResumeTargets` yields its resume target(s) and each is
 *     driven through the SAME central decider (approve → the tool re-executes).
 *   - PROACTIVE: the user clicked "Authorize" in the connectors panel with no
 *     turn in flight → `resolveConnectResumeTargets` yields `[]`.
 *
 * In EITHER case the grant store just changed, so the panel's tri-state is now
 * stale — this ALWAYS refreshes it (the coexistence must-fix: when a suspended
 * turn AND the panel are both live, resume the turn *and* refresh the panel).
 * When there is no turn, the refresh is the only effect (the proactive branch).
 * Pure orchestration over injected deps — no decision logic, no React — so it is
 * unit-testable and re-reads truth solely from U1 (D4).
 *
 * `refreshConnectors` runs exactly once per completion, so the queue's existing
 * `(server,provider)` dedup keeps a cold-start-replayed completion from firing a
 * problematic double refresh (a redundant invalidate is idempotent regardless).
 */
export interface McpOauthCompletionDeps {
  getSnapshot: () => Record<string, SessionFsmState>
  decide: (target: ApprovalDecisionTarget) => void
  refreshConnectors: () => void
}

export function handleMcpOauthCompletion(
  deps: McpOauthCompletionDeps,
  mcpServerName: string
): { resumedCount: number; wasProactive: boolean } {
  const resumeTargets = resolveConnectResumeTargets(deps.getSnapshot(), mcpServerName)
  for (const target of resumeTargets) {
    deps.decide(target)
  }
  deps.refreshConnectors()
  return { resumedCount: resumeTargets.length, wasProactive: resumeTargets.length === 0 }
}

export interface DecideApprovalDeps {
  fsm: SessionFsmStore
  approve: (target: ApprovalDecisionTarget) => Promise<ApprovalDecisionResult>
  deny: (target: ApprovalDecisionTarget) => Promise<ApprovalDecisionResult>
  /** Unified `reconcileChat` gate (§4.3). Re-derives server truth for the chat;
   *  `taskId` lets the idle branch fall back to the durable `getTaskResult`
   *  (GAP-H1) when the decision produced no session turn (deny pre-executor). */
  reconcile: (chatKey: string, reason: string, taskId?: string) => void
  resolveApprovalNotification: (args: {
    agentName: string
    taskId: string
    requestId: string
    state: ApprovalNotificationState
  }) => void
  pushToast: (message: string, tone: 'success' | 'error' | 'info' | 'warn') => void
}

function errorMessage(error: unknown): string {
  return userErrorMessage(error)
}

/**
 * Step 1 over an existing entry. `decide` sends the RPC with the optimistic
 * dispatch; `rpc_only` sends it without touching the entry; `refuse` sends
 * nothing.
 *
 * An entry the catalog seeded after a scope reset awaits an approval this
 * device never saw, so it has no descriptor: the Host holds the request and
 * answers for it, and an optimistic `APPROVAL_DECIDED` there would raise a
 * Running badge no stream or snapshot backs. Only `awaiting_approval` gets
 * that benefit: any other phase without a descriptor already says the request
 * moved on.
 */
function guardDecision(
  entry: SessionFsmState,
  target: ApprovalDecisionTarget
): 'decide' | 'rpc_only' | 'refuse' {
  if (entry.decision !== undefined && !entry.decision.superseded) return 'refuse'
  if (entry.phase !== 'awaiting_approval') return 'refuse'
  const descriptor = entry.pendingApproval
  if (descriptor) return descriptor.requestId === target.requestId ? 'decide' : 'refuse'
  const connect = entry.catalogConnect
  if (target.source === 'connect_completed') {
    // Only a connect completion may decide the request a catalog page named.
    return connect?.requestId === target.requestId && connect.taskId === target.taskId
      ? 'decide'
      : 'refuse'
  }
  // No other surface carries the request a catalog connect names.
  return connect ? 'refuse' : 'rpc_only'
}

/**
 * The five ordered steps of §4.7.4. The order is part of the contract.
 */
export async function decideApproval(
  deps: DecideApprovalDeps,
  target: ApprovalDecisionTarget
): Promise<ApprovalDecisionSettlement> {
  const chatKey = makeTaskKey(target.agentRef, target.chatId)
  const entry = deps.fsm.getState(chatKey)
  const hasEntry = !!entry
  const resolvedState: 'approved' | 'denied' = target.decision === 'approve' ? 'approved' : 'denied'
  const verb = target.decision === 'approve' ? 'Approved' : 'Denied'

  // Step 1 — double-decision guard. Skipped when the chatKey has NO entry (bell
  // deciding a chat never loaded / another team after RESET): the server is
  // idempotent, so blocking would be a false negative.
  let dispatched = false
  if (hasEntry) {
    const step1 = guardDecision(entry!, target)
    if (step1 === 'refuse') {
      deps.pushToast('That request was already handled.', 'info')
      // The card the user clicked shows a request this device no longer holds
      // (a catalog page replaced it), so re-derive the chat to paint the real one.
      // A decide in flight leaves the entry in `processing` and converges on its
      // own; the bell and the OS notification are not looking at the chat.
      if (
        (target.source === 'in_chat' || target.source === 'placeholder') &&
        entry!.phase === 'awaiting_approval'
      ) {
        deps.reconcile(chatKey, 'stale_approval_card', entry!.activeTaskId)
      }
      return 'not_awaiting'
    }
    if (step1 === 'decide') {
      // Step 2 — optimistic dispatch: badge flips to Running immediately.
      deps.fsm.dispatch(chatKey, {
        type: 'APPROVAL_DECIDED',
        taskId: target.taskId,
        requestId: target.requestId,
        decision: target.decision,
      })
      dispatched = true
    }
  }

  // Step 3 — RPC (teamId carried by the surface; retry-after-refresh is Fase 4).
  let result: ApprovalDecisionResult
  try {
    result = target.decision === 'approve' ? await deps.approve(target) : await deps.deny(target)
  } catch (error) {
    // Network / non-ok HTTP → genuine failure (5b): revert with suppression +
    // ALWAYS reconcile (convergence can't depend on a live stream).
    if (dispatched) {
      deps.fsm.dispatch(chatKey, {
        type: 'APPROVAL_DECISION_FAILED',
        taskId: target.taskId,
        requestId: target.requestId,
      })
    }
    deps.reconcile(chatKey, 'approval_decision_failed', target.taskId)
    deps.pushToast(`Failed to ${target.decision} request: ${errorMessage(error)}`, 'error')
    return 'failed'
  }

  const outcome = classifyApprovalResult(result)

  // Step 4 — success. Convergence after an approve arrives via STREAM_RESUMED or
  // the reconcile R3 schedules (spec §4.7.4 step 4 / R3): honour that scheduled
  // reconcile through the same single-flight gate so the badge converges even
  // without a live stream (parity with the already_decided / failure paths).
  if (outcome === 'ok') {
    deps.resolveApprovalNotification({
      agentName: target.agentRef,
      taskId: target.taskId,
      requestId: target.requestId,
      state: resolvedState,
    })
    deps.reconcile(chatKey, 'approval_decided', target.taskId)
    deps.pushToast(`${verb} request for ${target.agentRef}.`, 'success')
    return 'ok'
  }

  // Step 5a — already decided by another channel: converge, no revert. The Host
  // does not say which way it went, so the notification is resolved without
  // claiming this click's decision.
  if (outcome === 'already_decided') {
    deps.resolveApprovalNotification({
      agentName: target.agentRef,
      taskId: target.taskId,
      requestId: target.requestId,
      state: 'already_decided',
    })
    deps.pushToast('That request was already decided.', 'info')
    deps.reconcile(chatKey, 'approval_conflict', target.taskId)
    return 'already_decided'
  }

  // Step 5c — the host applied the decision (cancelled the call, consumed the
  // approval) but could not record it: converge like a success (no revert, the
  // gate must not reappear) and warn that the tool may ask again.
  if (outcome === 'decided_not_saved') {
    deps.resolveApprovalNotification({
      agentName: target.agentRef,
      taskId: target.taskId,
      requestId: target.requestId,
      state: resolvedState,
    })
    deps.reconcile(chatKey, 'approval_decided', target.taskId)
    deps.pushToast(
      "The call was cancelled, but the denial wasn't saved; this tool may ask again.",
      'warn'
    )
    return 'decided_not_saved'
  }

  // Step 5b — genuine `success:false` failure: revert (suppression in reducer) +
  // ALWAYS reconcile.
  if (dispatched) {
    deps.fsm.dispatch(chatKey, {
      type: 'APPROVAL_DECISION_FAILED',
      taskId: target.taskId,
      requestId: target.requestId,
    })
  }
  deps.reconcile(chatKey, 'approval_decision_failed', target.taskId)
  deps.pushToast(
    `Failed to ${target.decision} request: ${result.error ?? 'unknown error'}`,
    'error'
  )
  return 'failed'
}
