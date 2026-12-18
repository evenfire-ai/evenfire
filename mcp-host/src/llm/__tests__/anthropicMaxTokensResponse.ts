/**
 * A tool completion cut by max_tokens, as the claude driver returns it from a
 * real Anthropic response. The captured response is the template; only its
 * tool_use blocks change. Anthropic keeps in a cut block only the input keys it
 * finished, never a half-written value, so callers pass the complete keys.
 */
import { vi } from 'vitest'
import type { ToolCompletionResponse } from '../../core/types'
import { ClaudeProvider } from '../claude'
import captured from './fixtures/anthropicMessagesMaxTokensToolUse.forcedToolChoice.json'

export interface CutToolUseBlock {
  id: string
  name: string
  /** Only the keys the model finished before the cut. */
  input: Record<string, unknown>
}

export async function anthropicMaxTokensResponse(
  blocks: CutToolUseBlock[],
  opts: { outputTokens?: number } = {}
): Promise<ToolCompletionResponse> {
  const template = captured.content[0]
  const response = structuredClone(captured) as Record<string, unknown> & {
    usage: Record<string, unknown>
  }
  response.content = blocks.map(block => ({ ...structuredClone(template), ...block }))
  if (opts.outputTokens !== undefined) response.usage.output_tokens = opts.outputTokens
  const create = vi.fn().mockResolvedValue(response)
  const provider = new ClaudeProvider(
    { baseURL: 'https://api.anthropic.com', messages: { create } } as never,
    captured.model
  )
  return provider.completeSingleTurnWithTools([{ role: 'user', content: 'cut fixture' }], [])
}
