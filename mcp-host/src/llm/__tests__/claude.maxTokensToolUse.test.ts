/**
 * Real Anthropic Messages responses to a file_write call cut by max_tokens
 * (claude-sonnet-4-6, max_tokens 300, the real file_write schema; one with
 * tool_choice forced to the tool, one with auto). The API returns the
 * tool_use block with only the keys it finished (`content` is missing) and no
 * text block. The claude driver must report that as Length, the reasoning port
 * as truncated_tool_calls, and the loop must not run the call.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { LlmPortAdapter } from '../../core/adapters/llmPortAdapter'
import { makeFakeConversation } from '../../core/conversation/__testing__/makeFakeConversation'
import type { ToolRegistry } from '../../core/interfaces'
import { SimpleEventEmitter } from '../../core/orchestration/eventEmitter'
import { buildLoopConfig } from '../../core/orchestration/loopConfig'
import { runToolUseLoop } from '../../core/orchestration/toolUseLoop'
import { DefaultReasoningPort } from '../../core/reasoning/port'
import { DefaultPromptBuilder } from '../../core/reasoning/promptBuilder'
import { BasicSafety } from '../../core/safety/safety'
import { FileWriteTool } from '../../core/tools/fileWrite'
import { type ChatMessage, FinishReason, type ToolDefinition } from '../../core/types'
import { ClaudeProvider } from '../claude'
import autoToolChoice from './fixtures/anthropicMessagesMaxTokensToolUse.autoToolChoice.json'
import forcedToolChoice from './fixtures/anthropicMessagesMaxTokensToolUse.forcedToolChoice.json'

const MODEL = 'claude-sonnet-4-6'
const workspaces: string[] = []

afterEach(async () => {
  for (const dir of workspaces.splice(0)) await fs.rm(dir, { recursive: true, force: true })
})

function fileWriteDefinition(tool: FileWriteTool): ToolDefinition {
  return { name: tool.name(), description: tool.description(), parameters: tool.parametersSchema() }
}

function providerAnswering(...responses: unknown[]) {
  const create = vi.fn()
  for (const response of responses) create.mockResolvedValueOnce(structuredClone(response))
  const client = { baseURL: 'https://api.anthropic.com', messages: { create } }
  return { provider: new ClaudeProvider(client as never, MODEL), create }
}

const textResponse = {
  id: 'msg_text',
  type: 'message',
  role: 'assistant',
  model: MODEL,
  content: [{ type: 'text', text: 'I will write it in parts.' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 900, output_tokens: 9 },
}

describe.each([
  ['forced tool_choice', forcedToolChoice],
  ['auto tool_choice', autoToolChoice],
])('claude driver — tool_use cut by max_tokens (%s)', (_label, fixture) => {
  const messages: ChatMessage[] = [{ role: 'user', content: 'Write the report to report.md' }]

  it('reports Length with the partial tool call', async () => {
    const { provider } = providerAnswering(fixture)
    const tool = new FileWriteTool(os.tmpdir())

    const response = await provider.completeSingleTurnWithTools(messages, [
      fileWriteDefinition(tool),
    ])

    expect(response.finish_reason).toBe(FinishReason.Length)
    expect(response.content).toBeNull()
    expect(response.tool_calls).toEqual([
      { id: fixture.content[0].id, name: 'file_write', arguments: { path: 'report.md' } },
    ])
    expect(response.usage.output_tokens).toBe(300)
  })

  it('reaches the reasoning port as truncated_tool_calls', async () => {
    const { provider } = providerAnswering(fixture)
    const tool = new FileWriteTool(os.tmpdir())
    const port = new DefaultReasoningPort(
      new LlmPortAdapter(provider, MODEL, 'claude'),
      new DefaultPromptBuilder({ nativeToolPresentation: 'direct' })
    )

    const result = await port.respondWithTools({
      messages,
      available_tools: [fileWriteDefinition(tool)],
    })

    expect(result).toMatchObject({
      type: 'truncated_tool_calls',
      calls: [{ name: 'file_write', arguments: { path: 'report.md' } }],
      usage: expect.objectContaining({ output_tokens: 300 }),
      model: MODEL,
    })
  })

  it('is not executed by the loop', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'claude-cut-')))
    workspaces.push(root)
    const tool = new FileWriteTool(root)
    const execute = vi.spyOn(tool, 'execute')
    const registry: ToolRegistry = {
      get: name => (name === 'file_write' ? tool : null),
      listDefinitions: () => [fileWriteDefinition(tool)],
      register: vi.fn(),
    }
    const { provider, create } = providerAnswering(fixture, textResponse)
    const config = buildLoopConfig({
      reasoning: new DefaultReasoningPort(
        new LlmPortAdapter(provider, MODEL, 'claude'),
        new DefaultPromptBuilder({ nativeToolPresentation: 'direct' })
      ),
      toolRegistry: registry,
      safety: new BasicSafety(),
      events: new SimpleEventEmitter(),
      conversation: makeFakeConversation(),
      maxIterations: 5,
    })

    const result = await runToolUseLoop(config, messages)

    expect(result).toMatchObject({ type: 'response', content: 'I will write it in parts.' })
    expect(create).toHaveBeenCalledTimes(2)
    expect(execute).not.toHaveBeenCalled()
    await expect(fs.stat(path.join(root, 'report.md'))).rejects.toThrow()
    // The second request answers the cut call on the wire, as a tool_result.
    const second = create.mock.calls[1][0] as {
      messages: Array<{ role: string; content: unknown }>
    }
    const wire = JSON.stringify(second.messages)
    expect(wire).toContain('"tool_use_id":"' + fixture.content[0].id + '"')
    expect(wire).toContain('Error: output_truncated')
    expect(wire).toContain('Split the content across several file_write calls using append: true.')
  })
})
