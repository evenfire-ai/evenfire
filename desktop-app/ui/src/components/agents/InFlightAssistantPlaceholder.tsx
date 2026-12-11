import { useEffect, useMemo, useState } from 'react'
import { type TaskState, makeTaskKey, useAgentTaskTracker } from '@contexts/AgentTaskTrackerContext'
import type {
  ApprovalDecisionSettlement,
  ApprovalDecisionTarget,
} from '@hooks/domain/approvalDecision'
import { trackerStateToTaskProgress } from '@hooks/domain/trackerToProgress'
import type { ApprovalInputPreview } from '@/uiTypes'
import type { ShellCardDescriptor } from '../../../../src/types'
import type { AccessCatalog } from '../../../../src/types'
import { ProgressStepper } from '../ProgressStepper'

interface Props {
  agentRef: string
  chatId: string
  /** Message ids already rendered in the thread — if the task's originating
   *  message is among them, its own ProgressStepper shows it, so we render nothing. */
  localMessageIds: Set<string>
  onCancelTask?: (taskId: string) => void
  /** §4.7.4: central approval decider (in-flight placeholder = surface d). */
  decideApproval: (target: ApprovalDecisionTarget) => Promise<ApprovalDecisionSettlement>
  /**
   * §8-R2 optimistic paint: the FSM projection's pending approval for this chat.
   * `seedSuspended` is gone, so on a rejoin the approve/deny gate is driven by the
   * reconcile's `SERVER_SNAPSHOT` (this prop) until the rejoined SSE replays the
   * sticky `suspended` (V2) into the tracker. The tracker's own `pendingApproval`
   * (live/replayed suspended) still wins when present.
   */
  pendingApproval?: {
    requestId: string
    displayName: string
    // U5: carried through the FSM projection so the optimistic-paint fallback can
    // also drive the "Connect <server>" prompt before the tracker's live
    // suspended replays.
    reason?: string
    mcpServerName?: string
    alwaysApproveAllowed?: false
    inputPreview?: ApprovalInputPreview
    shellCard?: ShellCardDescriptor
  }
  /**
   * Request a local approve/deny already closed. A tracker that still says
   * suspended for this id is stale; the placeholder must not offer the buttons.
   */
  settledApprovalRequestId?: string
  agentContextByName?: AccessCatalog['agentContextByName']
}

/**
 * D.5 in-flight placeholder: a synthetic assistant bubble that renders the live
 * ProgressStepper for a running/rejoined task that has NO local message bubble
 * (e.g. a task rejoined via D.4 Phase 3 after reload / from another device).
 * Locally-started tasks already render progress on their own user message, so
 * this stays hidden for them. Subscribes to the tracker so SSE updates re-render.
 */
export function InFlightAssistantPlaceholder({
  agentRef,
  chatId,
  localMessageIds,
  onCancelTask,
  decideApproval,
  pendingApproval,
  settledApprovalRequestId,
  agentContextByName,
}: Props) {
  const tracker = useAgentTaskTracker()
  const key = makeTaskKey(agentRef, chatId)
  const [state, setState] = useState<TaskState | undefined>(() => tracker.get(key))

  // Reset to the new key's state (or `undefined`) BEFORE subscribing: when the
  // key changes (chat switch), `subscribe`'s sync-up only emits if the new key
  // has a task, so without this seed the local state would retain the previous
  // chat's task — leaking another chat's in-flight stepper into this one.
  useEffect(() => {
    setState(tracker.get(key))
    return tracker.subscribe(key, setState)
  }, [tracker, key])

  const progress = useMemo(() => (state ? trackerStateToTaskProgress(state) : undefined), [state])

  // Hide once terminal/acked, or when a real message bubble already represents
  // this task (avoids a duplicate stepper for locally-started sends).
  if (!state || !progress) return null
  if (state.status === 'completed' || state.status === 'cancelled' || state.status === 'failed')
    return null
  if (localMessageIds.has(state.userMessageId)) return null

  // Tracker-held approval wins; else the FSM optimistic paint (§8-R2).
  // A settled request id means this gate was already approved or denied. The
  // tracker can still be suspended when its terminal event was dropped, and
  // every view of the conversation must stop offering the buttons.
  const candidate = progress.suspendedInfo ?? pendingApproval
  const settled =
    Boolean(settledApprovalRequestId) && candidate?.requestId === settledApprovalRequestId
  const si = settled ? undefined : candidate
  const taskId = state.taskId
  const displayedProgress =
    settled && progress.status === 'suspended'
      ? { ...progress, status: 'active' as const, suspendedInfo: undefined }
      : si && !progress.suspendedInfo
        ? { ...progress, status: 'suspended' as const, suspendedInfo: si }
        : progress

  return (
    <section className="chat-group assistant" data-task-id={taskId}>
      <div className="chat-bubble assistant chat-message--in-flight">
        <ProgressStepper
          progress={displayedProgress}
          hostRef={agentRef}
          onApprove={
            si
              ? () => {
                  // Surface (d), §4.7.4: funnel through the central decider.
                  return decideApproval({
                    agentRef,
                    chatId,
                    taskId,
                    requestId: si.requestId,
                    decision: 'approve',
                    source: 'placeholder',
                  })
                }
              : undefined
          }
          onAlwaysApprove={
            // The host may refuse to allowlist this call (`alwaysApproveAllowed: false`).
            // A shell card replaces Always with the shell actions below.
            si && !si.shellCard && si.alwaysApproveAllowed !== false
              ? () => {
                  return decideApproval({
                    agentRef,
                    chatId,
                    taskId,
                    requestId: si.requestId,
                    decision: 'approve',
                    alwaysApprove: true,
                    source: 'placeholder',
                  })
                }
              : undefined
          }
          onShellAction={
            si?.shellCard
              ? action => {
                  return decideApproval({
                    agentRef,
                    chatId,
                    taskId,
                    requestId: si.requestId,
                    decision: 'approve',
                    shellAction: action,
                    source: 'placeholder',
                  })
                }
              : undefined
          }
          onDeny={
            si
              ? () => {
                  return decideApproval({
                    agentRef,
                    chatId,
                    taskId,
                    requestId: si.requestId,
                    decision: 'deny',
                    source: 'placeholder',
                  })
                }
              : undefined
          }
          onCancel={onCancelTask ? () => onCancelTask(taskId) : undefined}
          onConnect={
            // U5: connect_required suspension → open the provider OAuth flow,
            // host-bound to this conversation's agent (hostRef ≡ agentRef).
            si?.reason === 'connect_required' && si.mcpServerName
              ? () => {
                  // R4-L1: a failed mint (403 membership, rpc-proxy down) must not
                  // escape as an unhandled rejection. The ProgressStepper's 5s timer
                  // re-enables the Connect button so the user can retry; log the
                  // failure so it is observable. (Follow-up: a user-facing error
                  // indicator on the button.)
                  // The McpServer names no Context, so a context-scoped grant is
                  // authorized against the Context of the Host being chatted with.
                  window.clerum.rpc
                    .connectMcpServer(
                      si.mcpServerName!,
                      agentRef,
                      agentContextByName?.[agentRef] ?? undefined
                    )
                    .catch(err => {
                      console.error('[connect] connectMcpServer failed', {
                        mcpServerName: si.mcpServerName,
                        error: err instanceof Error ? err.message : String(err),
                      })
                    })
                }
              : undefined
          }
        />
      </div>
    </section>
  )
}
