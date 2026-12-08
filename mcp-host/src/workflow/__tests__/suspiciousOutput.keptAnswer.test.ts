/**
 * After a flagged final answer, executeStep sends one corrective that keeps the tools, and keeps
 * the flagged answer when it is real and the reply to the corrective is no better.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LlmErrorCode } from '../../core/errors'
import type { SingleTurnProvider } from '../../llm'
import type { McpClientConnection } from '../stepRouter'
import { WorkflowService } from '../workflowService'

type Reply = {
  content: string | null
  tool_calls?: Array<{ name: string; arguments: Record<string, unknown> }>
}

const TOOL_CALL: Reply = { content: null, tool_calls: [{ name: 'srv__t1', arguments: {} }] }
// A long review the model ended with a stray closing tag.
const REVIEW = `## Review\n\n${'A finding with its evidence. '.repeat(330)}</tool_call>`
const CLEAN =
  'A complete final answer, written in full after reading every tool result it needed, with its findings and evidence.'

const helpers = WorkflowService as unknown as {
  isToolCallJson(text: string): boolean
  isRealAnswer(content: string, toolCallCount: number): boolean
}

function scriptedLlm(replies: Reply[]): SingleTurnProvider {
  let index = 0
  const next = () => {
    const reply = replies[index++] ?? { content: 'unscripted reply' }
    return Promise.resolve({
      content: reply.content,
      tool_calls: reply.tool_calls ?? null,
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      finish_reason: reply.tool_calls ? 'tool_use' : 'stop',
    })
  }
  return {
    completeSingleTurn: vi.fn().mockImplementation(next),
    completeSingleTurnWithTools: vi.fn().mockImplementation(next),
    getProviderType: () => 'openai',
    classifyError: vi.fn(() => ({
      code: LlmErrorCode.ApiCallFailed,
      retryable: true,
      message: 'mock',
    })),
  }
}

function toolClient(): McpClientConnection {
  return {
    connect: vi.fn().mockResolvedValue(undefined),
    listTools: vi.fn().mockResolvedValue([{ name: 't1', description: '' }]),
    callTool: vi.fn().mockResolvedValue({ content: 'tool result', isError: false }),
    disconnect: vi.fn().mockResolvedValue(undefined),
  }
}

async function run(replies: Reply[]) {
  const llm = scriptedLlm(replies)
  const svc = new WorkflowService('test-recipe', {
    llmFactory: () => llm,
    mcpClientFactory: () => toolClient(),
  })
  svc.configure({ provider: 'openai', model: 'gpt-4', apiKey: 'fake-api-key' })
  const result = await svc.executeStep({
    stepId: 'review',
    instruction: 'review the change',
    mcpServers: [{ name: 'srv', url: 'http://srv' }],
  })
  const calls = (llm.completeSingleTurnWithTools as ReturnType<typeof vi.fn>).mock.calls as Array<
    [Array<{ role: string; content: string }>, unknown[]]
  >
  return { result, calls }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('tool call written as text', () => {
  it('reads a JSON call that stands alone, sits in a fence, ends the text or is wrapped', () => {
    for (const text of [
      '{"name":"search","arguments":{"q":"vitest"}}',
      '```json\n{"name":"search","arguments":{"q":"vitest"}}\n```',
      'I will look it up.\n{"name":"search","arguments":{"q":"vitest"}}',
      '{"type":"function","function":{"name":"search","arguments":"{\\"q\\":\\"vitest\\"}"}}',
      '[{"name":"search","parameters":{"q":"vitest"}}]',
    ]) {
      expect(helpers.isToolCallJson(text), text).toBe(true)
    }
  })

  it('does not read a JSON answer or a call quoted inside prose as a call', () => {
    for (const text of [
      '{"summary":"Two findings","findings":[{"file":"a.ts","line":3}]}',
      'The request {"name":"search","arguments":{}} is valid and needs no change.',
    ]) {
      expect(helpers.isToolCallJson(text), text).toBe(false)
    }
  })

  it('counts a long review with a stray closing tag as a real answer, and Tool call lines as none', () => {
    expect(REVIEW.length).toBeGreaterThan(9_000)
    expect(helpers.isRealAnswer(REVIEW, 1)).toBe(true)
    expect(helpers.isRealAnswer('Tool call: srv__search', 1)).toBe(false)
    expect(helpers.isRealAnswer('Tool call: srv__search\n{"q":"vitest"}', 1)).toBe(false)
  })
})

describe('executeStep after a flagged answer', () => {
  it('sends one corrective that keeps the tools available', async () => {
    const { calls } = await run([TOOL_CALL, { content: REVIEW }, { content: CLEAN }])

    expect(calls).toHaveLength(3)
    const [messages, tools] = calls[2]
    expect(tools.length).toBeGreaterThan(0)
    const correctives = messages.filter(m => m.role === 'user' && m.content.startsWith('[SYSTEM]'))
    expect(correctives.map(m => m.content)).toEqual([
      '[SYSTEM] Your last reply looked like a tool call written as text. To call a tool, use the ' +
        'tool-calling interface. If that reply was your final answer, send it again in full without ' +
        'tool-call markup.',
    ])
  })

  it('keeps the first answer when the reply to the corrective is blank', async () => {
    const { result } = await run([TOOL_CALL, { content: REVIEW }, { content: '' }])

    expect(result.status).toBe('completed')
    expect(result.output).toBe(REVIEW)
    expect(result.outputRecovery).toEqual({ rule: 'tool-call-fragment', keptOriginal: true })
  })

  it('keeps the first answer over a short note or a tool call written as text', async () => {
    for (const later of ['Done.', 'Tool call: srv__t1']) {
      const { result } = await run([TOOL_CALL, { content: REVIEW }, { content: later }])

      expect(result.output, later).toBe(REVIEW)
      expect(result.outputRecovery, later).toEqual({
        rule: 'tool-call-fragment',
        keptOriginal: true,
      })
    }
  })

  it('returns a clean answer of 100 characters or more instead of the first answer', async () => {
    expect(CLEAN.length).toBeGreaterThanOrEqual(100)
    const { result } = await run([TOOL_CALL, { content: REVIEW }, { content: CLEAN }])

    expect(result.output).toBe(CLEAN)
    expect(result.outputRecovery).toEqual({ rule: 'tool-call-fragment', keptOriginal: false })
  })
})
