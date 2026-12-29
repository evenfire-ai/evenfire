import {
  PressureContextManager,
  type PressureContextManagerOptions,
} from '../core/extensions/contextManager'
import type { AgentEventEmitter, ContextManager, LlmPort } from '../core/interfaces'
import type { TokenCounter } from '../core/tokenizer/tokenCounter'

/**
 * A helper's context manager: the parent's compaction options, no workspace
 * (so no daily-log write), no parent cache invalidation, and the helper's own
 * events and task id.
 */
export function createHelperContextManager(opts: {
  parentOptions: PressureContextManagerOptions
  maxTokens: number
  llmPort: LlmPort
  tokenCounter: TokenCounter
  events: AgentEventEmitter
  taskId: string
}): ContextManager {
  const { onCompactionEffective: _dropped, ...kept } = opts.parentOptions
  return new PressureContextManager(opts.maxTokens, undefined, opts.llmPort, opts.tokenCounter, {
    ...kept,
    events: opts.events,
    taskId: opts.taskId,
  })
}
