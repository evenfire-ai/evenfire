import { createHash } from 'node:crypto'
import type { AgentEventEmitter } from '../core/interfaces'
import { SimpleEventEmitter } from '../core/orchestration/eventEmitter'
import type { AgentEvent } from '../core/types'

/**
 * The governed payload of each helper event kind. These are the keys the
 * parent's own event of that kind carries, all inside control-api's payload
 * allowlist (`SAFE_METADATA_KEYS`). The helper marker is in the source event
 * id, never in the payload: control-api refuses any other payload key.
 */
export interface HelperGovernedPayloads {
  llm_call: { status: 'succeeded'; attempt: number }
  tool_call: {
    status: 'succeeded' | 'failed'
    tool_name: string
    tool_kind: 'internal_tool' | 'mcp_server_tool' | 'workflow'
    tool_source_ref?: string
  }
}

export interface HelperGovernedSink {
  record<K extends keyof HelperGovernedPayloads>(
    kind: K,
    key: string,
    payload: HelperGovernedPayloads[K],
    at: Date,
    approvalRequestId?: string
  ): void
}

/** control-api's `agent_run_events.source_event_id` holds at most 256 characters. */
export const GOVERNED_SOURCE_EVENT_ID_MAX_CHARS = 256

const DIGEST_CHARS = 16

/**
 * Escapes the characters this key scheme reserves: `:` ends a segment of
 * control-api's grammar, `%` starts an escape and `~` starts a digest. The
 * escape is one to one, so two distinct inputs never give the same text.
 */
function escapeSegment(value: string): string {
  return value.replace(/[%:~]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
}

/**
 * The last segment of a source event id, colon free and short enough that the
 * whole id fits control-api's cap. An over-long value keeps its escaped head
 * and ends in `~` and a digest of the full value; escaped text holds no `~`,
 * so a digested segment never equals an escaped one.
 */
function occurrenceSegment(prefix: string, value: string): string {
  const escaped = escapeSegment(value)
  const room = GOVERNED_SOURCE_EVENT_ID_MAX_CHARS - prefix.length
  if (escaped.length <= room) return escaped
  const digest = createHash('sha256').update(value).digest('hex').slice(0, DIGEST_CHARS)
  return `${escaped.slice(0, Math.max(0, room - DIGEST_CHARS - 1))}~${digest}`
}

/**
 * Source event ids of a helper's governed events. control-api binds an
 * mcp-host event to its run only when the id matches `TASK_EVENT_SOURCE`
 * (`control-api/src/services/tracing/workflowRunBindingResolver.ts`), which
 * accepts `task:<id>:llm:<x>` and `task:<id>:tool:<x>` with no colon in `<x>`.
 * Any other shape is refused and dropped, so the helper marker goes inside
 * `<x>`:
 *
 * - `task:<id>:llm:h<helperKey>-<ms>-<n>`
 * - `task:<id>:tool:h<helperKey>-<callId>`
 *
 * `helperKey` is `<spawnSeq>-<index>`, two decimal numbers, so siblings never
 * share a prefix. The parent's own ids are `task:<id>:llm:<ms>-<i>`, which
 * starts with a digit, and `task:<id>:tool:<callId>` with the provider's call
 * id (`call_…`, `toolu_…`, `fc_…`, `tooluse_…`, a UUID; the Vertex driver
 * mints `call_<24 hex>`), none of which starts with `h<digits>-<digits>-`.
 * No stronger separator exists: the grammar allows every character but `:`
 * in `<x>`, and a provider call id can hold any of them.
 */
export function helperLlmSourceEventId(
  taskId: string,
  helperKey: string,
  timestampMs: number,
  attempt: number
): string {
  const prefix = `task:${taskId}:llm:`
  return prefix + occurrenceSegment(prefix, `h${helperKey}-${timestampMs}-${attempt}`)
}

export function helperToolSourceEventId(taskId: string, helperKey: string, callId: string): string {
  const prefix = `task:${taskId}:tool:`
  return prefix + occurrenceSegment(prefix, `h${helperKey}-${callId}`)
}

/**
 * Event emitter for one helper's loop. It consumes the parent's iteration
 * budget, drops approval-needed events, and records governed events under
 * helper keys. It never touches the parent's turn tool list or approval
 * correlation. `on`/`off` act on a private emitter that every emitted event
 * is also forwarded to.
 */
export function createHelperEventEmitter(opts: {
  taskId: string
  helperKey: string
  coreEvents: SimpleEventEmitter
  consumeParentIteration: () => void
  governed: HelperGovernedSink
}): AgentEventEmitter & {
  iterations(): number
  /**
   * Marks the next `tool_call` event of `toolCallId` as the run of the call a
   * person allowed under approval request `requestId`. One shot: that event
   * consumes it, so a later call with the same id carries none. Held per
   * emitter; the parent's own approval correlation is never read or set.
   */
  correlateApproval(toolCallId: string, requestId: string): void
} {
  const { taskId, helperKey, coreEvents, consumeParentIteration, governed } = opts
  const own = new SimpleEventEmitter()
  let n = 0
  const approvedCalls = new Map<string, string>()

  return {
    emit(event: AgentEvent): void {
      if (event.type === 'tool:approval_needed') return
      if (event.type === 'loop:iteration') {
        // May throw: the throw propagates out of the helper's loop on purpose.
        consumeParentIteration()
        n += 1
      }
      if (event.type === 'llm:completed') {
        governed.record(
          'llm_call',
          helperLlmSourceEventId(taskId, helperKey, event.timestamp.getTime(), n),
          { status: 'succeeded', attempt: n },
          event.timestamp
        )
      }
      if (event.type === 'tool:completed') {
        const callId =
          typeof event.data.toolCallId === 'string'
            ? event.data.toolCallId
            : `${event.data.toolName ?? 'tool'}:${event.timestamp.getTime()}`
        const sourceRef =
          typeof event.data.toolSourceRef === 'string' ? event.data.toolSourceRef.trim() : ''
        const approvalRequestId = approvedCalls.get(callId)
        approvedCalls.delete(callId)
        governed.record(
          'tool_call',
          helperToolSourceEventId(taskId, helperKey, callId),
          {
            status: event.data.is_error ? 'failed' : 'succeeded',
            tool_name: typeof event.data.toolName === 'string' ? event.data.toolName : 'tool',
            tool_kind:
              event.data.toolKind === 'mcp_server_tool' || event.data.toolKind === 'workflow'
                ? event.data.toolKind
                : 'internal_tool',
            ...(sourceRef ? { tool_source_ref: sourceRef } : {}),
          },
          event.timestamp,
          ...(approvalRequestId ? [approvalRequestId] : [])
        )
      }
      const marked: AgentEvent = { ...event, data: { ...event.data, helper: helperKey } }
      own.emit(marked)
      coreEvents.emit(marked)
    },
    on: (type, handler) => own.on(type, handler),
    off: (type, handler) => own.off(type, handler),
    iterations: () => n,
    correlateApproval: (toolCallId, requestId) => {
      approvedCalls.set(toolCallId, requestId)
    },
  }
}
