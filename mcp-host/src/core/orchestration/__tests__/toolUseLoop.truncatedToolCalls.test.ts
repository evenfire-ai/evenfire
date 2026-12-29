/**
 * A response cut at the output limit while emitting tool calls must never run
 * those calls. The loop answers each call with a synthetic tool result that
 * tells the model how to recover, and ends the turn once the recovery budget
 * is spent. Every test drives the real DefaultReasoningPort, so the
 * classification under test is the production one.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { anthropicMaxTokensResponse } from '../../../llm/__tests__/anthropicMaxTokensResponse'
import captured from '../../../llm/__tests__/fixtures/anthropicMessagesMaxTokensToolUse.forcedToolChoice.json'
import { openAiFamilyLengthResponse } from '../../../llm/__tests__/openAiFamilyLengthResponse'
import { ClaudeProvider } from '../../../llm/claude'
import { logger } from '../../../logger'
import { makeFakeConversation } from '../../conversation/__testing__/makeFakeConversation'
import { LlmError, LlmErrorCode } from '../../errors'
import type { Tool, ToolRegistry } from '../../interfaces'
import { DefaultReasoningPort } from '../../reasoning/port'
import { DefaultPromptBuilder } from '../../reasoning/promptBuilder'
import { BasicSafety } from '../../safety/safety'
import type {
  ChatMessage,
  ToolCall,
  ToolCompletionResponse,
  ToolDefinition,
  ToolOutput,
} from '../../types'
import { FinishReason } from '../../types'
import { SimpleEventEmitter } from '../eventEmitter'
import { buildLoopConfig } from '../loopConfig'
import { runToolUseLoop } from '../toolUseLoop'
import { truncationOutputTokens } from '../truncatedToolCalls'

const OUTPUT_TRUNCATED = 'Error: output_truncated'
const NOT_EXECUTED = 'Error: not_executed'
const ONE_CALL = 'Issue exactly one tool call per response.'
const GFS_CHUNKS =
  'Do not retry inline. Write the content to the workspace in parts with file_write (first call without append, then append: true) and publish it with clerum__gfs_write_from_workspace.'
const GFS_NO_UPLOAD = 'Do not shorten the content to make it fit'
const GENERATOR = 'Split it into several smaller documents; do not drop content silently.'
const FILE_WRITE_CHUNKS = 'Split the content across several file_write calls using append: true.'
const GENERIC = 'Retry with smaller arguments.'

const UPLOAD_TOOLS = ['clerum__gfs_write_from_workspace', 'clerum__gfs_create_file_from_workspace']
const FULL_CHAT_TOOLS = [
  'file_write',
  'file_read',
  'clerum__gfs_write',
  'clerum__gfs_create_file',
  'clerum__generate_docx',
  ...UPLOAD_TOOLS,
]

// What a cut call keeps: Anthropic drops the key it was writing, so a cut
// write carries its target and not its content.
const CUT_INPUT: Record<string, Record<string, unknown>> = {
  file_write: { path: 'report.md' },
  clerum__gfs_write: { drive: 'main' },
  clerum__gfs_create_file: { drive: 'main' },
  clerum__generate_docx: { filename: 'report.docx' },
}

let callSeq = 0
function call(name: string, args: Record<string, unknown> = CUT_INPUT[name] ?? {}): ToolCall {
  callSeq += 1
  return { id: `tc_${callSeq}`, name, arguments: args }
}

/**
 * The claude driver's response to a real max_tokens cut with these calls.
 * `override` stands for providers whose counters differ (none, or unreported).
 */
async function cut(
  calls: ToolCall[],
  override: Partial<Pick<ToolCompletionResponse, 'usage' | 'usage_reported'>> = {}
): Promise<ToolCompletionResponse> {
  const response = await anthropicMaxTokensResponse(
    calls.map(c => ({ id: c.id, name: c.name, input: c.arguments })),
    { outputTokens: 16384 }
  )
  return { ...response, ...override }
}

/** The claude driver's response to an end_turn that carries no content blocks. */
async function empty(): Promise<ToolCompletionResponse> {
  const response = structuredClone(captured) as Record<string, unknown>
  response.content = []
  response.stop_reason = 'end_turn'
  const create = vi.fn().mockResolvedValue(response)
  const provider = new ClaudeProvider(
    { baseURL: 'https://api.anthropic.com', messages: { create } } as never,
    captured.model
  )
  return provider.completeSingleTurnWithTools([{ role: 'user', content: 'empty fixture' }], [])
}

function sane(calls: ToolCall[]): ToolCompletionResponse {
  return {
    content: null,
    tool_calls: calls,
    usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
    finish_reason: FinishReason.ToolUse,
  }
}

function text(content = 'done'): ToolCompletionResponse {
  return {
    content,
    tool_calls: null,
    usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
    finish_reason: FinishReason.Stop,
  }
}

function mockTool(name: string): Tool {
  return {
    name: () => name,
    description: () => `Mock ${name}`,
    parametersSchema: () => ({ type: 'object', properties: {} }),
    execute: vi.fn(
      async (): Promise<ToolOutput> => ({ content: `${name} ok`, duration_ms: 1, is_error: false })
    ),
    requiresSanitization: () => false,
    requiresApproval: () => false,
  }
}

function run(
  responses: Array<ToolCompletionResponse | Promise<ToolCompletionResponse>>,
  toolNames: string[] = FULL_CHAT_TOOLS,
  presented?: (name: string) => boolean,
  providerName: string | null = 'claude'
) {
  const completeWithTools = vi.fn()
  for (const response of responses) completeWithTools.mockResolvedValueOnce(response)
  completeWithTools.mockRejectedValue(new Error('unexpected extra model call'))
  const tools = new Map(toolNames.map(name => [name, mockTool(name)]))
  const registry: ToolRegistry = {
    get: name => tools.get(name) ?? null,
    listDefinitions: () =>
      [...tools.values()].map(tool => ({
        name: tool.name(),
        description: tool.description(),
        parameters: tool.parametersSchema(),
      })),
    register: vi.fn(),
  }
  const reasoning = new DefaultReasoningPort(
    { complete: vi.fn(), completeWithTools, modelName: () => 'claude-test' },
    new DefaultPromptBuilder({ nativeToolPresentation: 'direct' })
  )
  const config = buildLoopConfig({
    reasoning,
    toolRegistry: registry,
    safety: new BasicSafety(),
    events: new SimpleEventEmitter(),
    conversation: makeFakeConversation(),
    maxIterations: 20,
    // Deferred presentation: some registered tools are left out of the list
    // sent to the model while staying callable.
    ...(presented
      ? {
          loopController: {
            refreshTools: async (definitions: ToolDefinition[]) =>
              definitions.filter(definition => presented(definition.name)),
          },
        }
      : {}),
  })
  config.providerName = providerName ?? undefined
  const executed = (name: string) =>
    (tools.get(name)?.execute as ReturnType<typeof vi.fn> | undefined)?.mock.calls.length ?? 0
  const sentMessages = (callIndex: number): ChatMessage[] =>
    completeWithTools.mock.calls[callIndex][0].messages
  const toolMessages = (callIndex: number) =>
    sentMessages(callIndex).filter(message => message.role === 'tool')
  return {
    result: runToolUseLoop(config, [{ role: 'user', content: 'Write the report to GFS' }]),
    completeWithTools,
    executed,
    sentMessages,
    toolMessages,
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('runToolUseLoop — tool calls cut at the output limit', () => {
  it('does not run a cut call and sends the model a recovery result for it with empty arguments', async () => {
    const gfsWrite = call('clerum__gfs_write')
    const h = run([cut([gfsWrite]), text('I will write it in parts.')])

    const result = await h.result

    expect(result).toMatchObject({ type: 'response', content: 'I will write it in parts.' })
    expect(h.completeWithTools).toHaveBeenCalledTimes(2)
    expect(h.executed('clerum__gfs_write')).toBe(0)
    const second = h.sentMessages(1)
    const assistant = second.find(m => m.role === 'assistant' && m.tool_calls?.length)
    expect(assistant?.tool_calls).toEqual([
      { id: gfsWrite.id, name: 'clerum__gfs_write', arguments: {} },
    ])
    const [toolMessage] = h.toolMessages(1)
    expect(toolMessage).toMatchObject({ tool_call_id: gfsWrite.id, name: 'clerum__gfs_write' })
    expect(toolMessage.content).toContain(OUTPUT_TRUNCATED)
    expect(toolMessage.content).toContain('was NOT executed; nothing was written.')
  })

  it('replays the visible text and reasoning_content of a cut response in the next request', async () => {
    const h = run([
      openAiFamilyLengthResponse(
        [
          {
            id: 'call_cut',
            name: 'file_write',
            arguments: '{"path": "report.md", "content": "par',
          },
        ],
        {
          content: 'Writing the report now.',
          reasoningContent: 'The report fits in a single write.',
        }
      ),
      text('I will write it in parts.'),
    ])

    const result = await h.result

    expect(result).toMatchObject({ type: 'response', content: 'I will write it in parts.' })
    expect(h.completeWithTools).toHaveBeenCalledTimes(2)
    const assistant = h.sentMessages(1).find(m => m.role === 'assistant' && m.tool_calls?.length)
    expect(assistant).toEqual({
      role: 'assistant',
      content: 'Writing the report now.',
      reasoning_content: 'The report fits in a single write.',
      tool_calls: [{ id: 'call_cut', name: 'file_write', arguments: {} }],
    })
  })

  it('ends the turn with LLM_OUTPUT_TRUNCATED after two consecutive cut responses', async () => {
    const h = run([cut([call('clerum__gfs_write')]), cut([call('clerum__gfs_write')]), text()])

    const result = await h.result

    expect(result.type).toBe('error')
    if (result.type !== 'error') return
    expect(result.error).toBeInstanceOf(LlmError)
    expect((result.error as LlmError).code).toBe(LlmErrorCode.OutputTruncated)
    expect((result.error as LlmError).retryable).toBe(false)
    expect((result.error as LlmError).provider).toBe('claude')
    expect(result.error.message).not.toMatch(/empty response/i)
    expect(h.completeWithTools).toHaveBeenCalledTimes(2)
    expect(h.executed('clerum__gfs_write')).toBe(0)
  })

  it('names the provider as unknown, never the model, when the session provider is not set', async () => {
    const h = run(
      [cut([call('clerum__gfs_write')]), cut([call('clerum__gfs_write')])],
      FULL_CHAT_TOOLS,
      undefined,
      null
    )

    const result = await h.result

    expect(result.type).toBe('error')
    if (result.type !== 'error') return
    expect((result.error as LlmError).code).toBe(LlmErrorCode.OutputTruncated)
    expect((result.error as LlmError).provider).toBe('unknown')
  })

  it('resets the consecutive count after a healthy response', async () => {
    const h = run([
      cut([call('clerum__gfs_write')]),
      sane([call('file_write', { path: 'notes.md', content: 'ok' })]),
      cut([call('clerum__gfs_write')]),
      text('finished'),
    ])

    const result = await h.result

    expect(h.completeWithTools).toHaveBeenCalledTimes(4)
    expect(result).toMatchObject({ type: 'response', content: 'finished' })
    expect(h.executed('file_write')).toBe(1)
  })

  it('keeps the consecutive count across a recovered error response', async () => {
    // A recovered error is not a healthy response: the model produced nothing
    // usable, so the next cut is still the second in a row.
    const h = run([
      cut([call('clerum__gfs_write')]),
      empty(),
      cut([call('clerum__gfs_write')]),
      text('should not be reached'),
    ])

    const result = await h.result

    expect(h.completeWithTools).toHaveBeenCalledTimes(3)
    // Witness: the empty response was recovered from, not returned.
    expect(
      h
        .sentMessages(2)
        .some(m => m.role === 'user' && /previous assistant turn/i.test(String(m.content)))
    ).toBe(true)
    expect(result.type).toBe('error')
    if (result.type !== 'error') return
    expect((result.error as LlmError).code).toBe(LlmErrorCode.OutputTruncated)
    expect(h.executed('clerum__gfs_write')).toBe(0)
  })

  it('ends the turn on the fifth cut response even when each one is followed by a healthy one', async () => {
    const responses: Array<ToolCompletionResponse | Promise<ToolCompletionResponse>> = []
    for (let i = 0; i < 5; i++) {
      responses.push(cut([call('clerum__gfs_write')]))
      if (i < 4) responses.push(sane([call('file_write', { path: 'notes.md', content: 'ok' })]))
    }
    responses.push(text('should not be reached'))
    const h = run(responses)

    const result = await h.result

    expect(h.completeWithTools).toHaveBeenCalledTimes(9)
    expect(result.type).toBe('error')
    if (result.type === 'error') {
      expect((result.error as LlmError).code).toBe(LlmErrorCode.OutputTruncated)
    }
    expect(h.executed('file_write')).toBe(4)
  })

  describe('recovery instruction by tool', () => {
    async function lastToolText(
      cutCall: ToolCall,
      toolNames: string[] = FULL_CHAT_TOOLS,
      response: Promise<ToolCompletionResponse> | ToolCompletionResponse = cut([cutCall])
    ): Promise<string> {
      const h = run([response, text()], toolNames)
      await h.result
      expect(h.completeWithTools).toHaveBeenCalledTimes(2)
      const messages = h.toolMessages(1)
      return messages[messages.length - 1].content as string
    }

    it('tells a cut gfs_write to write workspace chunks and publish them with the upload tool', async () => {
      const message = await lastToolText(call('clerum__gfs_write'))
      expect(message).toContain(GFS_CHUNKS)
    })

    it('names the create-file upload tool for a cut gfs_create_file', async () => {
      const message = await lastToolText(call('clerum__gfs_create_file'))
      expect(message).toContain('publish it with clerum__gfs_create_file_from_workspace.')
    })

    it('tells a cut generator to split the document', async () => {
      const message = await lastToolText(call('clerum__generate_docx'))
      expect(message).toContain(GENERATOR)
    })

    it('gives a cut file_write the generic instruction when file_write is not registered', async () => {
      const message = await lastToolText(
        call('file_write'),
        FULL_CHAT_TOOLS.filter(name => name !== 'file_write')
      )
      expect(message).toContain(GENERIC)
      expect(message).not.toContain(FILE_WRITE_CHUNKS)
    })

    it('gives a cut file_write the append instruction in chat without the upload tools', async () => {
      const message = await lastToolText(
        call('file_write'),
        FULL_CHAT_TOOLS.filter(name => !UPLOAD_TOOLS.includes(name))
      )
      expect(message).toContain(FILE_WRITE_CHUNKS)
      expect(message).toContain(ONE_CALL)
    })

    it('tells a cut gfs_write not to shorten the content when the upload tool is not registered', async () => {
      const withoutUpload = FULL_CHAT_TOOLS.filter(name => !UPLOAD_TOOLS.includes(name))
      const message = await lastToolText(call('clerum__gfs_write'), withoutUpload)
      expect(message).toContain(GFS_NO_UPLOAD)
      expect(message).not.toContain('file_write (first call')
      const generator = await lastToolText(call('clerum__generate_docx'), withoutUpload)
      expect(generator).toContain(GENERATOR)
    })

    it('falls back to the no-upload instruction when file_write is missing but the upload exists', async () => {
      const message = await lastToolText(
        call('clerum__gfs_write'),
        FULL_CHAT_TOOLS.filter(name => name !== 'file_write')
      )
      expect(message).toContain(GFS_NO_UPLOAD)
    })

    it('counts registered tools left out of the presented list as available', async () => {
      const deferred = new Set(['file_write', ...UPLOAD_TOOLS])
      const presented = (name: string) => !deferred.has(name)
      const gfs = run([cut([call('clerum__gfs_write')]), text()], FULL_CHAT_TOOLS, presented)
      await gfs.result
      // Witness: the deferred tools really were absent from the request.
      const presentedNames = gfs.completeWithTools.mock.calls[0][0].tools.map(
        (tool: ToolDefinition) => tool.name
      )
      expect(presentedNames).not.toContain('file_write')
      expect(presentedNames).not.toContain('clerum__gfs_write_from_workspace')
      expect(gfs.toolMessages(1)[0].content).toContain(GFS_CHUNKS)

      const fileWrite = run([cut([call('file_write')]), text()], FULL_CHAT_TOOLS, presented)
      await fileWrite.result
      expect(fileWrite.toolMessages(1)[0].content).toContain(FILE_WRITE_CHUNKS)
    })

    it('uses the target tool of a deferred clerum__tool_call when its arguments parse', async () => {
      const message = await lastToolText(
        // The target name was finished; the arguments object was not.
        call('clerum__tool_call', { name: 'clerum__gfs_write' }),
        [...FULL_CHAT_TOOLS, 'clerum__tool_call']
      )
      expect(message).toContain(GFS_CHUNKS)
    })

    it('gives a deferred call with unparseable arguments the generic instruction', async () => {
      // An OpenAI-family cut: the call keeps its arguments string cut mid-JSON.
      const openAiFamilyCut = await openAiFamilyLengthResponse(
        [
          {
            id: 'call_deferred',
            name: 'clerum__tool_call',
            arguments:
              '{"name": "clerum__gfs_write", "arguments": {"drive": "main", "content": "abc',
          },
        ],
        { completionTokens: 16384 }
      )
      expect(openAiFamilyCut.finish_reason).toBe(FinishReason.Length)
      const [deferred] = openAiFamilyCut.tool_calls ?? []
      // Witness: the driver could not parse the target name out of the cut JSON.
      expect(Object.keys(deferred.arguments)).toEqual(['_raw'])
      const message = await lastToolText(
        deferred,
        [...FULL_CHAT_TOOLS, 'clerum__tool_call'],
        openAiFamilyCut
      )
      expect(message).toContain(GENERIC)
      expect(message).not.toContain(GFS_CHUNKS)
    })

    it('uses the generic instruction for any other tool', async () => {
      const message = await lastToolText(call('shell_exec', { command: 'echo' }), [
        ...FULL_CHAT_TOOLS,
        'shell_exec',
      ])
      expect(message).toBe(
        "Error: output_truncated — this tool call was cut off at the model's output limit and was NOT executed; nothing was written. Retry with smaller arguments. Issue exactly one tool call per response. Your response was cut at ~16384 output tokens; keep each part under ~5461 tokens (≈21 KB)."
      )
    })
  })

  describe('size guidance', () => {
    // A tool without its own row (an MCP write, memory_write…) shares the
    // output limit just the same, so it gets the same guidance.
    const GUIDED_TOOLS = ['clerum__gfs_write', 'shell_exec']

    async function cutText(
      name: string,
      usage: Partial<Pick<ToolCompletionResponse, 'usage' | 'usage_reported'>>
    ): Promise<string> {
      const h = run([cut([call(name)], usage), text()], [...FULL_CHAT_TOOLS, 'shell_exec'])
      await h.result
      return h.toolMessages(1)[0].content as string
    }

    it.each(GUIDED_TOOLS)(
      'asks a cut %s for one call per response and quotes a part size derived from the cut',
      async name => {
        const message = await cutText(name, {})
        expect(message).toContain(ONE_CALL)
        expect(message).toContain(
          'Your response was cut at ~16384 output tokens; keep each part under ~5461 tokens (≈21 KB).'
        )
      }
    )

    const unusableUsage: Array<
      [string, Partial<Pick<ToolCompletionResponse, 'usage' | 'usage_reported'>>]
    > = [
      ['zero output tokens', { usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 } }],
      ['unreported usage', { usage_reported: false }],
    ]
    it.each(
      GUIDED_TOOLS.flatMap(name =>
        unusableUsage.map(([label, usage]) => [name, label, usage] as const)
      )
    )(
      'omits the part size of a cut %s with %s but keeps the one-call rule',
      async (name, _label, usage) => {
        const message = await cutText(name, usage)
        expect(message).toContain(ONE_CALL)
        expect(message).not.toContain('Your response was cut at')
      }
    )

    // No driver returns a cut without usage, so this guard is checked on the
    // function itself rather than through a fabricated response.
    it('derives no part size when the result carries no usage', () => {
      expect(truncationOutputTokens(undefined, true)).toBeUndefined()
      expect(truncationOutputTokens(undefined, undefined)).toBeUndefined()
      expect(
        truncationOutputTokens({ input_tokens: 1, output_tokens: 16384, total_tokens: 16385 }, true)
      ).toBe(16384)
    })

    it('runs a later response with two healthy file_write calls', async () => {
      const h = run([
        cut([call('clerum__gfs_write')]),
        sane([
          call('file_write', { path: 'report.md', content: 'x' }),
          call('file_write', { path: 'report.md', content: 'y', append: true }),
        ]),
        text(),
      ])
      await h.result
      expect(h.executed('file_write')).toBe(2)
      expect(h.executed('clerum__gfs_write')).toBe(0)
    })
  })

  it('runs no call of a cut batch and reports only the last one as cut', async () => {
    const fileRead = call('file_read', { path: 'notes.md' })
    const gfsWrite = call('clerum__gfs_write')
    const h = run([cut([fileRead, gfsWrite]), text()])

    await h.result

    expect(h.executed('file_read')).toBe(0)
    expect(h.executed('clerum__gfs_write')).toBe(0)
    const messages = h.toolMessages(1)
    expect(messages.map(m => m.tool_call_id)).toEqual([fileRead.id, gfsWrite.id])
    expect(messages[0].content).toBe(
      'Error: not_executed — the response was truncated after this call; nothing was run. Re-issue it in a later response.'
    )
    expect(messages[1].content).toContain(OUTPUT_TRUNCATED)
    expect(messages[1].content).toContain(GFS_CHUNKS)
  })

  it('logs tool_calls_truncated for a recovered and for a terminal cut', async () => {
    const warn = vi.spyOn(logger, 'warn')
    const h = run([cut([call('clerum__gfs_write')]), cut([call('clerum__generate_docx')])])

    await h.result

    const entries = warn.mock.calls
      .filter(([, msg]) => msg === 'tool_calls_truncated')
      .map(([fields]) => fields)
    expect(entries).toEqual([
      expect.objectContaining({
        provider: 'claude',
        model: 'claude-test',
        toolNames: ['clerum__gfs_write'],
        iteration: 0,
        consecutive: 1,
        thisTurn: 1,
        outcome: 'recovered',
      }),
      expect.objectContaining({
        toolNames: ['clerum__generate_docx'],
        iteration: 1,
        consecutive: 2,
        thisTurn: 2,
        outcome: 'terminal',
      }),
    ])
  })
})
