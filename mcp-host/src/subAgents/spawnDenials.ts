import type { LoopController } from '../core/interfaces'
import { HELPER_SPAWN_DENIED_TEXT } from './limits'

/** Why a helper's call is in the spawn-local denial set. */
export type DeniedReason = 'denied' | 'approval_timeout'

/**
 * The spawn-local key of a call: `shell_exec` keeps each command apart, any
 * other tool is its name. Validation refuses a non-string command before the
 * gate, so the JSON form only keeps such a call apart from a real command.
 */
function spawnDenialKey(toolName: string, params: Record<string, unknown>): string {
  if (toolName !== 'shell_exec') return toolName
  const command = params.command
  return `shell_exec\u0000${typeof command === 'string' ? command : JSON.stringify(command ?? null)}`
}

/**
 * The calls the person refused, or whose card expired, in one spawn. Within
 * the spawn such a call is refused again without a new card. A key keeps the
 * reason it was first added with.
 */
export class SpawnDenials {
  private readonly reasons = new Map<string, DeniedReason>()

  has(toolName: string, params: Record<string, unknown>): boolean {
    return this.reasons.has(spawnDenialKey(toolName, params))
  }

  reasonFor(toolName: string, params: Record<string, unknown>): DeniedReason | undefined {
    return this.reasons.get(spawnDenialKey(toolName, params))
  }

  add(toolName: string, params: Record<string, unknown>, reason: DeniedReason): void {
    const key = spawnDenialKey(toolName, params)
    if (!this.reasons.has(key)) this.reasons.set(key, reason)
  }
}

/**
 * A helper's loop controller that refuses a call in the spawn-local denial
 * set before the approval chain sees it: the call gets
 * `HELPER_SPAWN_DENIED_TEXT` as an error result, and `onDenied` fires with
 * the reason the key was first added with. Every other call, and every other
 * method, is delegated.
 */
export function withSpawnDenials(
  controller: LoopController,
  denials: SpawnDenials,
  onDenied: (toolName: string, params: Record<string, unknown>, reason: DeniedReason) => void
): LoopController {
  return {
    shouldAccept: (content, iteration) => controller.shouldAccept(content, iteration),
    onTextRejected: (content, iteration) => controller.onTextRejected(content, iteration),
    beforeTool: (toolName, params, toolCallId) => {
      const reason = denials.reasonFor(toolName, params)
      if (reason === undefined) return controller.beforeTool(toolName, params, toolCallId)
      onDenied(toolName, params, reason)
      return { type: 'refuse', content: HELPER_SPAWN_DENIED_TEXT }
    },
    onExhaustion: iteration => controller.onExhaustion(iteration),
    refreshTools: currentTools => controller.refreshTools(currentTools),
  }
}
