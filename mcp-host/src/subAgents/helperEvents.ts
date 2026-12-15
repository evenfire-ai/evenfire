import type { AgentEventEmitter } from '../core/interfaces'
import { SimpleEventEmitter } from '../core/orchestration/eventEmitter'
import type { AgentEvent } from '../core/types'

export interface HelperGovernedSink {
  record(
    kind: 'llm_call' | 'tool_call',
    key: string,
    payload: Record<string, unknown>,
    at: Date
  ): void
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
}): AgentEventEmitter & { iterations(): number } {
  const { taskId, helperKey, coreEvents, consumeParentIteration, governed } = opts
  const own = new SimpleEventEmitter()
  let n = 0
  const prefix = `task:${taskId}:helper:${helperKey}`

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
          `${prefix}:llm:${event.timestamp.getTime()}-${n}`,
          { status: 'succeeded', attempt: n, helper: helperKey },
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
        governed.record(
          'tool_call',
          `${prefix}:tool:${callId}`,
          {
            status: event.data.is_error ? 'failed' : 'succeeded',
            tool_name: typeof event.data.toolName === 'string' ? event.data.toolName : 'tool',
            tool_kind:
              event.data.toolKind === 'mcp_server_tool' || event.data.toolKind === 'workflow'
                ? event.data.toolKind
                : 'internal_tool',
            ...(sourceRef ? { tool_source_ref: sourceRef } : {}),
            helper: helperKey,
          },
          event.timestamp
        )
      }
      const marked: AgentEvent = { ...event, data: { ...event.data, helper: helperKey } }
      own.emit(marked)
      coreEvents.emit(marked)
    },
    on: (type, handler) => own.on(type, handler),
    off: (type, handler) => own.off(type, handler),
    iterations: () => n,
  }
}
