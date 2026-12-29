/**
 * A tool completion cut at the output limit, as the OpenAI-family Chat
 * Completions driver returns it. A recorded Chat Completions response is the
 * template: the API reports the cut as `finish_reason: "length"` and keeps the
 * calls it streamed, the last one with its arguments string cut mid-JSON.
 */
import { vi } from 'vitest'
import type { ToolCompletionResponse } from '../../core/types'
import { OpenAIProvider } from '../openai'
import {
  RECORDED_TOOLS_RESPONSE,
  officialChatProfile,
} from '../openaiFamily/__tests__/familyHarness'

export interface CutFunctionCall {
  id: string
  name: string
  /** The raw arguments string as the API sent it, possibly cut mid-JSON. */
  arguments: string
}

export async function openAiFamilyLengthResponse(
  calls: CutFunctionCall[],
  opts: {
    completionTokens?: number
    /** Text the model wrote before the calls; the recording has none. */
    content?: string
    /** Extra message field that reasoning endpoints such as Z.AI send. */
    reasoningContent?: string
  } = {}
): Promise<ToolCompletionResponse> {
  const response = structuredClone(RECORDED_TOOLS_RESPONSE)
  const choice = response.choices[0]
  const template = choice.message.tool_calls[0]
  choice.finish_reason = 'length'
  choice.message.tool_calls = calls.map(call => ({
    ...structuredClone(template),
    id: call.id,
    function: { name: call.name, arguments: call.arguments },
  }))
  if (opts.content !== undefined) choice.message.content = opts.content
  if (opts.reasoningContent !== undefined) {
    choice.message.reasoning_content = opts.reasoningContent
  }
  if (opts.completionTokens !== undefined) {
    response.usage.completion_tokens = opts.completionTokens
    response.usage.total_tokens = response.usage.prompt_tokens + opts.completionTokens
  }
  const create = vi.fn().mockResolvedValue(response)
  const provider = new OpenAIProvider(
    { chat: { completions: { create } } } as never,
    response.model,
    officialChatProfile()
  )
  return provider.completeSingleTurnWithTools(
    [{ role: 'user', content: 'cut fixture' }],
    calls.map(call => ({ name: call.name, description: '', parameters: { type: 'object' } }))
  )
}
