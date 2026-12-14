import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { LlmErrorCode } from '../../core/errors'
import { FinishReason, type ToolCompletionResponse } from '../../core/types'
import type { SingleTurnProvider } from '../../llm'
import { openAiFamilyLengthResponse } from '../../llm/__tests__/openAiFamilyLengthResponse'
import { anthropicApiError } from '../../llm/__tests__/sdkErrorFixtures'
import { ClaudeProvider } from '../../llm/claude'
import type { McpClientConnection, McpClientFactory } from '../stepRouter'
import { WorkflowService } from '../workflowService'

// ─── Mock Factories ─────────────────────────────────────────────────────

function mockLlmProvider(
  responses: Array<{
    content: string | null
    tool_calls?: Array<{ name: string; arguments: Record<string, unknown> }> | null
    finish_reason?: FinishReason | string
    /** A driver-produced response, returned as is. */
    response?: ToolCompletionResponse
  }>
): SingleTurnProvider {
  let callIndex = 0
  return {
    completeSingleTurn: vi.fn().mockImplementation(() => {
      const r = responses[callIndex++] ?? { content: 'done' }
      return Promise.resolve({
        content: r.content ?? '',
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        finish_reason: r.finish_reason ?? 'stop',
      })
    }),
    completeSingleTurnWithTools: vi.fn().mockImplementation(() => {
      const r = responses[callIndex++] ?? { content: 'done', tool_calls: null }
      if (r.response) return Promise.resolve(structuredClone(r.response))
      return Promise.resolve({
        content: r.content,
        tool_calls: r.tool_calls ?? null,
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        finish_reason: r.finish_reason ?? (r.tool_calls ? 'tool_use' : 'stop'),
      })
    }),
    getProviderType: () => 'openai',
    classifyError: vi.fn(() => ({
      code: LlmErrorCode.ApiCallFailed,
      retryable: true,
      message: 'mock',
    })),
  }
}

afterEach(() => {
  delete process.env.MCP_HOST_WORKFLOW_MAX_OUTPUT_TOKENS
})

function mockLlmFactory(provider: SingleTurnProvider) {
  return () => provider
}

function mockMcpClient(
  tools: Array<{ name: string }> = [],
  callResults: Record<string, unknown> = {}
): McpClientConnection {
  return {
    connect: vi.fn().mockResolvedValue(undefined),
    listTools: vi.fn().mockResolvedValue(tools.map(t => ({ name: t.name, description: '' }))),
    callTool: vi
      .fn()
      .mockImplementation((name: string) =>
        Promise.resolve({ content: callResults[name] ?? `result-${name}`, isError: false })
      ),
    disconnect: vi.fn().mockResolvedValue(undefined),
  }
}

function mockMcpFactory(clients: Map<string, McpClientConnection>): McpClientFactory {
  return server => clients.get(server.name) ?? mockMcpClient()
}

function createConfiguredService(
  llmProvider: SingleTurnProvider,
  mcpClients?: Map<string, McpClientConnection>
) {
  const svc = new WorkflowService('test-recipe', {
    llmFactory: mockLlmFactory(llmProvider),
    mcpClientFactory: mcpClients ? mockMcpFactory(mcpClients) : () => mockMcpClient(),
  })
  svc.configure({ provider: 'openai', model: 'gpt-4', apiKey: 'sk-123' })
  return svc
}

describe('POST /execute — happy path', () => {
  it('connects to declared MCP servers', async () => {
    const client = mockMcpClient([{ name: 'tool1' }])
    const llm = mockLlmProvider([{ content: 'done', tool_calls: null }])
    const svc = createConfiguredService(llm, new Map([['srv', client]]))

    await svc.executeStep({
      stepId: 's1',
      instruction: 'do stuff',
      mcpServers: [{ name: 'srv', url: 'http://srv' }],
    })
    expect(client.connect).toHaveBeenCalled()
  })

  it('calls LLM with filtered tool list', async () => {
    const llm = mockLlmProvider([{ content: 'ok', tool_calls: null }])
    const client = mockMcpClient([{ name: 'read' }, { name: 'write' }])
    const svc = createConfiguredService(llm, new Map([['db', client]]))

    await svc.executeStep({
      stepId: 's1',
      instruction: 'query',
      mcpServers: [{ name: 'db', url: 'http://db' }],
      allowedTools: { include: ['db__read'] },
    })

    expect(llm.completeSingleTurnWithTools).toHaveBeenCalled()
  })

  it('passes caller abort signal into the LLM provider', async () => {
    let providerSignal: AbortSignal | undefined
    let markProviderCalled!: () => void
    const providerCalled = new Promise<void>(resolve => {
      markProviderCalled = resolve
    })
    const completeSingleTurnWithTools = vi.fn(
      (
        _messages: Parameters<SingleTurnProvider['completeSingleTurnWithTools']>[0],
        _tools: Parameters<SingleTurnProvider['completeSingleTurnWithTools']>[1],
        options?: Parameters<SingleTurnProvider['completeSingleTurnWithTools']>[2]
      ): Promise<ToolCompletionResponse> =>
        new Promise<ToolCompletionResponse>((_resolve, reject) => {
          providerSignal = options?.signal
          markProviderCalled()
          if (options?.signal?.aborted) {
            reject(new Error(String(options.signal.reason ?? 'aborted')))
            return
          }
          options?.signal?.addEventListener(
            'abort',
            () => reject(new Error(String(options.signal?.reason ?? 'aborted'))),
            { once: true }
          )
        })
    )
    const llm: SingleTurnProvider = {
      completeSingleTurn: vi.fn(),
      completeSingleTurnWithTools,
      getProviderType: () => 'openai',
      classifyError: vi.fn(() => ({
        code: LlmErrorCode.ApiCallFailed,
        retryable: true,
        message: 'mock',
      })),
    }
    const client = mockMcpClient([{ name: 'read' }])
    const svc = createConfiguredService(llm, new Map([['db', client]]))
    const controller = new AbortController()

    const pending = svc.executeStep(
      {
        stepId: 's1',
        instruction: 'query',
        mcpServers: [{ name: 'db', url: 'http://db' }],
      },
      undefined,
      { signal: controller.signal }
    )
    await providerCalled
    controller.abort('client-disconnected')
    const result = await pending

    expect(result.status).toBe('failed')
    expect(result.error).toBe('client-disconnected')
    expect(providerSignal).toBeInstanceOf(AbortSignal)
  })

  it('dispatches tool calls returned by LLM', async () => {
    const client = mockMcpClient([{ name: 'read' }])
    const llm = mockLlmProvider([
      { content: null, tool_calls: [{ name: 'db__read', arguments: { q: 'SELECT 1' } }] },
      { content: 'Query result: 1', tool_calls: null },
    ])
    const svc = createConfiguredService(llm, new Map([['db', client]]))

    const result = await svc.executeStep({
      stepId: 's1',
      instruction: 'query',
      mcpServers: [{ name: 'db', url: 'http://db' }],
    })

    expect(client.callTool).toHaveBeenCalledWith(
      'read',
      { q: 'SELECT 1' },
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        timeoutMs: expect.any(Number),
      })
    )
    const callOptions = (client.callTool as ReturnType<typeof vi.fn>).mock.calls[0]?.[2]
    expect(callOptions?.signal.aborted).toBe(false)
    expect(callOptions?.timeoutMs).toBeGreaterThan(0)
    expect(result.status).toBe('completed')
  })

  it('continues LLM loop until no tool calls in response', async () => {
    const client = mockMcpClient([{ name: 't1' }])
    const llm = mockLlmProvider([
      { content: null, tool_calls: [{ name: 'srv__t1', arguments: {} }] },
      { content: null, tool_calls: [{ name: 'srv__t1', arguments: {} }] },
      { content: 'final answer', tool_calls: null },
    ])
    const svc = createConfiguredService(llm, new Map([['srv', client]]))

    const result = await svc.executeStep({
      stepId: 's1',
      instruction: 'loop test',
      mcpServers: [{ name: 'srv', url: 'http://srv' }],
    })

    expect(result.output).toBe('final answer')
    expect(result.toolsCalled).toHaveLength(2)
  })

  it('returns StepExecutionResult with output, toolsCalled, tokensUsed', async () => {
    const llm = mockLlmProvider([{ content: 'done', tool_calls: null }])
    const svc = createConfiguredService(llm)

    const result = await svc.executeStep({ stepId: 's1', instruction: 'test' })
    expect(result.stepId).toBe('s1')
    expect(result.status).toBe('completed')
    expect(result.output).toBe('done')
    expect(result.tokensUsed).toBeDefined()
  })

  it('includes completedAt in ISO 8601 format', async () => {
    const llm = mockLlmProvider([{ content: 'done' }])
    const svc = createConfiguredService(llm)

    const result = await svc.executeStep({ stepId: 's1', instruction: 'test' })
    expect(result.completedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('passes MCP_HOST_WORKFLOW_MAX_OUTPUT_TOKENS to text-only provider calls when configured', async () => {
    process.env.MCP_HOST_WORKFLOW_MAX_OUTPUT_TOKENS = '2048'
    const llm = mockLlmProvider([{ content: 'done', tool_calls: null }])
    const svc = createConfiguredService(llm)

    await svc.executeStep({ stepId: 's1', instruction: 'test' })

    expect(llm.completeSingleTurn).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ max_tokens: 2048 })
    )
  })

  it('passes MCP_HOST_WORKFLOW_MAX_OUTPUT_TOKENS to tool-capable provider calls when configured', async () => {
    process.env.MCP_HOST_WORKFLOW_MAX_OUTPUT_TOKENS = '1024'
    const llm = mockLlmProvider([{ content: 'ok', tool_calls: null }])
    const svc = createConfiguredService(llm)

    await svc.executeStep({
      stepId: 's1',
      instruction: 'generate report',
      allowedTools: { include: ['clerum__generate_pdf'] },
    })

    expect(llm.completeSingleTurnWithTools).toHaveBeenCalledWith(
      expect.any(Array),
      expect.any(Array),
      expect.objectContaining({ max_tokens: 1024 })
    )
  })

  it('retries once when provider stops by length and completes with continuation output', async () => {
    const llm = mockLlmProvider([
      { content: 'part one', finish_reason: FinishReason.Length },
      { content: 'part two', finish_reason: FinishReason.Stop },
    ])
    const svc = createConfiguredService(llm)

    const result = await svc.executeStep({ stepId: 's1', instruction: 'write report' })

    expect(result.status).toBe('completed')
    expect(result.output).toBe('part one\npart two')
    expect(llm.completeSingleTurn).toHaveBeenCalledTimes(2)
  })

  it('fails explicitly when provider remains length-limited without an artifact', async () => {
    const llm = mockLlmProvider([
      { content: 'part one', finish_reason: FinishReason.Length },
      { content: 'part two', finish_reason: FinishReason.Length },
    ])
    const svc = createConfiguredService(llm)

    const result = await svc.executeStep({ stepId: 's1', instruction: 'write report' })

    expect(result.status).toBe('failed')
    expect(result.error).toContain('provider_output_length_exceeded')
    expect(llm.completeSingleTurn).toHaveBeenCalledTimes(2)
  })

  it('keeps artifact source of truth when provider remains length-limited after creating an artifact', async () => {
    const artifact = {
      success: true,
      artifact: {
        name: 'report.pdf',
        format: 'pdf',
        path: '/output/report.pdf',
        sizeBytes: 12,
        createdAt: '2026-05-13T00:00:00.000Z',
      },
    }
    const client = mockMcpClient([{ name: 'make_report' }], { make_report: artifact })
    const llm = mockLlmProvider([
      {
        content: null,
        tool_calls: [
          {
            name: 'srv__make_report',
            arguments: { filename: 'report.pdf' },
          },
        ],
      },
      { content: 'partial summary', finish_reason: FinishReason.Length },
      { content: 'still partial', finish_reason: FinishReason.Length },
    ])
    const svc = createConfiguredService(llm, new Map([['srv', client]]))

    const result = await svc.executeStep({
      stepId: 'generate-report',
      instruction: 'generate a report',
      mcpServers: [{ name: 'srv', url: 'http://srv' }],
    })

    expect(result.status).toBe('completed')
    expect(result.output).toContain('Use the run artifacts for the complete output')
    expect(result.output).toContain('report.pdf')
    expect(result.toolsCalled).toHaveLength(1)
  })
})

describe('POST /execute — tool scoping', () => {
  it('uses text-only LLM calls for steps without MCP servers or explicit allowedTools', async () => {
    const llm = mockLlmProvider([{ content: 'analysis complete', tool_calls: null }])
    const svc = createConfiguredService(llm)

    await svc.executeStep({
      stepId: 'analysis',
      instruction: 'summarize the prior output',
    })

    expect(llm.completeSingleTurn).toHaveBeenCalledTimes(1)
    expect(llm.completeSingleTurnWithTools).not.toHaveBeenCalled()
  })

  it('presents internal tools only when explicitly allowed by the step', async () => {
    const llm = mockLlmProvider([{ content: 'ok', tool_calls: null }])
    const svc = createConfiguredService(llm)

    await svc.executeStep({
      stepId: 'generate-report',
      instruction: 'generate a report',
      allowedTools: { include: ['clerum__generate_pdf'] },
    })

    const callArgs = (llm.completeSingleTurnWithTools as ReturnType<typeof vi.fn>).mock.calls[0]
    const tools = callArgs[1]
    expect(tools).toHaveLength(1)
    expect(tools[0].name).toBe('clerum__generate_pdf')
  })

  it('presents only allowedTools.include tools to LLM', async () => {
    const client = mockMcpClient([{ name: 'read' }, { name: 'write' }, { name: 'delete' }])
    const llm = mockLlmProvider([{ content: 'ok', tool_calls: null }])
    const svc = createConfiguredService(llm, new Map([['db', client]]))

    await svc.executeStep({
      stepId: 's1',
      instruction: 'safe query',
      mcpServers: [{ name: 'db', url: 'http://db' }],
      allowedTools: { include: ['db__read'] },
    })

    const callArgs = (llm.completeSingleTurnWithTools as ReturnType<typeof vi.fn>).mock.calls[0]
    const tools = callArgs[1]
    expect(tools).toHaveLength(1)
    expect(tools[0].name).toBe('db__read')
  })

  it('forwards explicit toolChoice to the tool-calling provider call', async () => {
    const client = mockMcpClient([{ name: 'read' }])
    const llm = mockLlmProvider([
      { content: null, tool_calls: [{ name: 'db__read', arguments: { id: 'one' } }] },
      { content: 'ok', tool_calls: null },
    ])
    const svc = createConfiguredService(llm, new Map([['db', client]]))

    await svc.executeStep({
      stepId: 's1',
      instruction: 'safe query',
      mcpServers: [{ name: 'db', url: 'http://db' }],
      allowedTools: { include: ['db__read'] },
      toolChoice: 'required',
      maxIterations: 2,
    })

    const callArgs = (llm.completeSingleTurnWithTools as ReturnType<typeof vi.fn>).mock.calls[0]
    expect(callArgs[2]).toEqual(expect.objectContaining({ tool_choice: 'required' }))
  })

  it('fails explicit toolChoice=required when the provider never emits a structured tool call', async () => {
    const client = mockMcpClient([{ name: 'read' }])
    const llm = mockLlmProvider([
      { content: 'plain text is not enough', tool_calls: null },
      { content: 'still no tool call', tool_calls: null },
    ])
    const svc = createConfiguredService(llm, new Map([['db', client]]))

    const result = await svc.executeStep({
      stepId: 's1',
      instruction: 'safe query',
      mcpServers: [{ name: 'db', url: 'http://db' }],
      allowedTools: { include: ['db__read'] },
      toolChoice: 'required',
      maxIterations: 2,
    })

    expect(result.status).toBe('failed')
    expect(result.error).toContain('required-tool-call-not-made')
    expect(client.callTool).not.toHaveBeenCalled()
    expect(llm.completeSingleTurnWithTools).toHaveBeenCalledTimes(2)
    const calls = (llm.completeSingleTurnWithTools as ReturnType<typeof vi.fn>).mock.calls
    expect(calls[0][1]).toHaveLength(1)
    expect(calls[1][1]).toHaveLength(1)
    expect(calls[1][2]).toEqual(expect.objectContaining({ tool_choice: 'required' }))
  })

  it('fails explicit toolChoice=required when the required tool returns an error result', async () => {
    const client = mockMcpClient([{ name: 'read' }], {
      read: { success: false, error: 'broker denied the workflow trigger' },
    })
    const llm = mockLlmProvider([
      { content: null, tool_calls: [{ name: 'db__read', arguments: { id: 'one' } }] },
      { content: 'done anyway', tool_calls: null },
    ])
    const svc = createConfiguredService(llm, new Map([['db', client]]))

    const result = await svc.executeStep({
      stepId: 's1',
      instruction: 'safe query',
      mcpServers: [{ name: 'db', url: 'http://db' }],
      allowedTools: { include: ['db__read'] },
      toolChoice: 'required',
      maxIterations: 2,
    })

    expect(result.status).toBe('failed')
    expect(result.error).toContain('required-tool-call-failed')
    expect(result.error).toContain('broker denied the workflow trigger')
    expect(client.callTool).toHaveBeenCalledWith(
      'read',
      { id: 'one' },
      expect.objectContaining({
        signal: expect.any(Object),
        timeoutMs: expect.any(Number),
      })
    )
  })

  it('does not present disallowed tools even when server exposes them', async () => {
    const client = mockMcpClient([{ name: 'read' }, { name: 'delete' }])
    const llm = mockLlmProvider([{ content: 'ok', tool_calls: null }])
    const svc = createConfiguredService(llm, new Map([['db', client]]))

    await svc.executeStep({
      stepId: 's1',
      instruction: 'safe',
      mcpServers: [{ name: 'db', url: 'http://db' }],
      allowedTools: { include: ['db__read'] },
    })

    const tools = (llm.completeSingleTurnWithTools as ReturnType<typeof vi.fn>).mock.calls[0][1]
    expect(tools.some((t: { name: string }) => t.name === 'db__delete')).toBe(false)
  })
})

describe('POST /execute — connection failure', () => {
  it('returns failed with error when MCP connect fails', async () => {
    const client = mockMcpClient()
    ;(client.connect as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('refused'))
    const llm = mockLlmProvider([])
    const svc = createConfiguredService(llm, new Map([['bad', client]]))

    const result = await svc.executeStep({
      stepId: 's1',
      instruction: 'test',
      mcpServers: [{ name: 'bad', url: 'http://bad' }],
    })
    expect(result.status).toBe('failed')
  })
})

describe('POST /execute — SOUL lifecycle', () => {
  it('uses per-step SOUL when soulOverrideActive is true', async () => {
    const llm = mockLlmProvider([{ content: 'ok' }])
    const svc = new WorkflowService('test', {
      llmFactory: mockLlmFactory(llm),
      mcpClientFactory: () => mockMcpClient(),
      globalSoulContent: 'Global SOUL',
    })
    svc.configure({ provider: 'openai', model: 'gpt-4', apiKey: 'k', soulContent: 'Step SOUL' })

    expect(svc.getActiveSoulContent()).toBe('Step SOUL')
  })

  it('reverts to global SOUL after step completes successfully', async () => {
    const llm = mockLlmProvider([{ content: 'ok' }])
    const svc = new WorkflowService('test', {
      llmFactory: mockLlmFactory(llm),
      mcpClientFactory: () => mockMcpClient(),
      globalSoulContent: 'Global SOUL',
    })
    svc.configure({ provider: 'openai', model: 'gpt-4', apiKey: 'k', soulContent: 'Step SOUL' })

    await svc.executeStep({ stepId: 's1', instruction: 'test' })

    expect(svc.isSoulOverrideActive()).toBe(false)
    expect(svc.getActiveSoulContent()).toBe('Global SOUL')
  })

  it('reverts to global SOUL after step fails', async () => {
    const client = mockMcpClient()
    ;(client.connect as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('fail'))
    const llm = mockLlmProvider([])
    const svc = new WorkflowService('test', {
      llmFactory: mockLlmFactory(llm),
      mcpClientFactory: () => client,
      globalSoulContent: 'Global',
    })
    svc.configure({ provider: 'openai', model: 'gpt-4', apiKey: 'k', soulContent: 'Override' })

    await svc.executeStep({
      stepId: 's1',
      instruction: 'test',
      mcpServers: [{ name: 's', url: 'http://s' }],
    })

    expect(svc.isSoulOverrideActive()).toBe(false)
  })
})

describe('POST /execute — not configured', () => {
  it('returns failed when service not configured', async () => {
    const svc = new WorkflowService('test')
    const result = await svc.executeStep({ stepId: 's1', instruction: 'test' })
    expect(result.status).toBe('failed')
    expect(result.error).toContain('not configured')
  })
})

describe('POST /execute — ToolCallRecord', () => {
  it('records serverName, toolName, args, result, durationMs for each tool call', async () => {
    const client = mockMcpClient([{ name: 'add' }], { add: 42 })
    const llm = mockLlmProvider([
      { content: null, tool_calls: [{ name: 'calc__add', arguments: { a: 1, b: 2 } }] },
      { content: '42' },
    ])
    const svc = createConfiguredService(llm, new Map([['calc', client]]))

    const result = await svc.executeStep({
      stepId: 's1',
      instruction: 'add',
      mcpServers: [{ name: 'calc', url: 'http://calc' }],
    })

    expect(result.toolsCalled).toHaveLength(1)
    expect(result.toolsCalled![0].serverName).toBe('calc')
    expect(result.toolsCalled![0].toolName).toBe('add')
    expect(result.toolsCalled![0].durationMs).toBeGreaterThanOrEqual(0)
  })

  it('records multiple tool calls in order of dispatch', async () => {
    const client = mockMcpClient([{ name: 'a' }, { name: 'b' }])
    const llm = mockLlmProvider([
      { content: null, tool_calls: [{ name: 'srv__a', arguments: {} }] },
      { content: null, tool_calls: [{ name: 'srv__b', arguments: {} }] },
      { content: 'done' },
    ])
    const svc = createConfiguredService(llm, new Map([['srv', client]]))

    const result = await svc.executeStep({
      stepId: 's1',
      instruction: 'multi',
      mcpServers: [{ name: 'srv', url: 'http://srv' }],
    })

    expect(result.toolsCalled).toHaveLength(2)
    expect(result.toolsCalled![0].toolName).toBe('a')
    expect(result.toolsCalled![1].toolName).toBe('b')
  })
})

describe('POST /execute — tool calls cut at the output limit', () => {
  type Response = Parameters<typeof mockLlmProvider>[0][number]
  // The step's provider is OpenAI-family: a call cut mid-JSON reaches the step
  // as the Chat Completions driver decodes it.
  const cuts = new Map<string, ToolCompletionResponse>()
  beforeAll(async () => {
    for (const name of ['srv__write', 'clerum__gfs_write', 'clerum__generate_markdown']) {
      cuts.set(
        name,
        await openAiFamilyLengthResponse([
          { id: `call_${name}`, name, arguments: '{"path": "report.md", "content": "par' },
        ])
      )
    }
  })
  const cutCall = (name = 'srv__write'): Response => {
    const response = cuts.get(name)
    if (!response) throw new Error(`no driver-derived cut for ${name}`)
    return { content: null, response }
  }
  const saneCall = (): Response => ({
    content: null,
    tool_calls: [{ name: 'srv__write', arguments: { content: 'small' } }],
  })
  const sentMessages = (llm: SingleTurnProvider, callIndex: number) =>
    (llm.completeSingleTurnWithTools as ReturnType<typeof vi.fn>).mock.calls[
      callIndex
    ][0] as Array<{
      role: string
      content: string
    }>
  const roles = (messages: Array<{ role: string }>) => messages.map(m => m.role)

  function step(llm: SingleTurnProvider, client = mockMcpClient([{ name: 'write' }])) {
    const svc = createConfiguredService(llm, new Map([['srv', client]]))
    return {
      client,
      result: svc.executeStep({
        stepId: 'write-report',
        instruction: 'write the report',
        mcpServers: [{ name: 'srv', url: 'http://srv' }],
        allowedTools: {
          include: ['srv__write', 'clerum__generate_markdown', 'clerum__gfs_write'],
        },
      }),
    }
  }

  it('does not run a cut call, answers with an assistant/user pair, and fails on the second cut', async () => {
    const llm = mockLlmProvider([cutCall(), cutCall(), { content: 'unreachable' }])
    const { client, result } = step(llm)

    const outcome = await result

    expect(llm.completeSingleTurnWithTools).toHaveBeenCalledTimes(2)
    expect(client.callTool).not.toHaveBeenCalled()
    expect(roles(sentMessages(llm, 1))).toEqual(['system', 'user', 'assistant', 'user'])
    const [, , assistant, user] = sentMessages(llm, 1)
    expect(assistant.content).toBe('Tool call: srv__write (truncated, not executed)')
    expect(user.content).toContain('[SYSTEM] output_truncated')
    expect(user.content).toContain('- srv__write: Error: output_truncated')
    expect(user.content).toContain(
      "- srv__write: Error: output_truncated — this tool call was cut off at the model's output limit and was NOT executed; nothing was written. Retry with smaller arguments. Issue exactly one tool call per response."
    )
    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('provider_output_length_exceeded')
    expect(outcome.toolsCalled).toEqual([])
  })

  async function requiredStep(responses: Response[], maxIterations: number) {
    const llm = mockLlmProvider(responses)
    const client = mockMcpClient([{ name: 'write' }])
    const svc = createConfiguredService(llm, new Map([['srv', client]]))
    const outcome = await svc.executeStep({
      stepId: 'write-report',
      instruction: 'write the report',
      mcpServers: [{ name: 'srv', url: 'http://srv' }],
      toolChoice: 'required',
      maxIterations,
    })
    return { llm, client, outcome }
  }

  it('fails a required step cut on its last iteration with the retryable missing-call error', async () => {
    const { llm, client, outcome } = await requiredStep([cutCall(), { content: 'unreachable' }], 1)

    expect(llm.completeSingleTurnWithTools).toHaveBeenCalledTimes(1)
    expect(client.callTool).not.toHaveBeenCalled()
    expect(outcome.status).toBe('failed')
    expect(outcome.error).toBe(
      "required-tool-call-not-made: step required a structured tool call but the last response's tool call was cut at the model's output limit"
    )
    // The workflow runtime refuses to retry any error containing this code.
    expect(outcome.error).not.toContain('provider_output_length_exceeded')
  })

  it('keeps the non-retryable length error when the cut budget runs out on the last iteration', async () => {
    const { llm, client, outcome } = await requiredStep(
      [cutCall(), cutCall(), { content: 'unreachable' }],
      2
    )

    expect(llm.completeSingleTurnWithTools).toHaveBeenCalledTimes(2)
    expect(client.callTool).not.toHaveBeenCalled()
    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('provider_output_length_exceeded')
  })

  it('fails a non-required step cut on the iteration before the one that withholds tools', async () => {
    const llm = mockLlmProvider([cutCall(), { content: 'I will now write part 1.' }])
    const client = mockMcpClient([{ name: 'write' }])
    const svc = createConfiguredService(llm, new Map([['srv', client]]))

    const outcome = await svc.executeStep({
      stepId: 'write-report',
      instruction: 'write the report',
      mcpServers: [{ name: 'srv', url: 'http://srv' }],
      maxIterations: 2,
    })

    expect(llm.completeSingleTurnWithTools).toHaveBeenCalledTimes(1)
    expect(client.callTool).not.toHaveBeenCalled()
    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('provider_output_length_exceeded')
  })

  const FINAL_ANSWER_NOTE =
    'No more tool calls are available in this step: answer with the results you already have.'

  async function cutBeforeFinalAnswer(toolChoice?: 'required') {
    const llm = mockLlmProvider([saneCall(), cutCall(), { content: 'final summary' }])
    const client = mockMcpClient([{ name: 'write' }])
    const svc = createConfiguredService(llm, new Map([['srv', client]]))
    const outcome = await svc.executeStep({
      stepId: 'research',
      instruction: 'research and summarize',
      mcpServers: [{ name: 'srv', url: 'http://srv' }],
      maxIterations: 3,
      ...(toolChoice ? { toolChoice } : {}),
    })
    return { llm, client, outcome }
  }

  it('gives a step that already called a tool its final answer after a cut on the iteration before', async () => {
    const { llm, client, outcome } = await cutBeforeFinalAnswer()

    expect(llm.completeSingleTurnWithTools).toHaveBeenCalledTimes(3)
    expect(client.callTool).toHaveBeenCalledTimes(1)
    const finalCall = (llm.completeSingleTurnWithTools as ReturnType<typeof vi.fn>).mock.calls[2]
    expect(finalCall[1]).toEqual([])
    const note = sentMessages(llm, 2).at(-1)!
    expect(note.role).toBe('user')
    expect(note.content).toContain('[SYSTEM] output_truncated')
    expect(note.content).toContain(FINAL_ANSWER_NOTE)
    expect(outcome.status).toBe('completed')
    expect(outcome.output).toBe('final summary')
  })

  it('does not ask a step about to give its final answer to re-issue the cut call', async () => {
    const { llm } = await cutBeforeFinalAnswer()

    const note = sentMessages(llm, 2).at(-1)!
    expect(note.content).toContain(FINAL_ANSWER_NOTE)
    expect(note.content).not.toContain('Issue exactly one tool call per response.')
    expect(note.content).not.toContain('Retry with smaller arguments.')
  })

  it('gives a required step that already called a tool its final answer after a late cut', async () => {
    const { llm, client, outcome } = await cutBeforeFinalAnswer('required')

    expect(llm.completeSingleTurnWithTools).toHaveBeenCalledTimes(3)
    expect(client.callTool).toHaveBeenCalledTimes(1)
    expect(outcome.status).toBe('completed')
    expect(outcome.output).toBe('final summary')
  })

  it('lets a required step that has not called a tool recover a cut on the iteration before its last', async () => {
    const { llm, client, outcome } = await requiredStep(
      [cutCall(), saneCall(), { content: 'unreachable' }],
      2
    )

    expect(llm.completeSingleTurnWithTools).toHaveBeenCalledTimes(2)
    const offeredOnRetry = (llm.completeSingleTurnWithTools as ReturnType<typeof vi.fn>).mock
      .calls[1][1] as unknown[]
    expect(offeredOnRetry.length).toBeGreaterThan(0)
    expect(client.callTool).toHaveBeenCalledTimes(1)
    expect(outcome.status).toBe('completed')
  })

  it('keeps an artifact the step already produced when the cut budget runs out', async () => {
    const artifact = {
      success: true,
      artifact: {
        name: 'report.pdf',
        format: 'pdf',
        path: '/output/report.pdf',
        sizeBytes: 12,
        createdAt: '2026-05-13T00:00:00.000Z',
      },
    }
    const client = mockMcpClient([{ name: 'write' }], { write: artifact })
    const llm = mockLlmProvider([saneCall(), cutCall(), cutCall()])
    const { result } = step(llm, client)

    const outcome = await result

    expect(llm.completeSingleTurnWithTools).toHaveBeenCalledTimes(3)
    expect(outcome.status).toBe('completed')
    expect(outcome.output).toContain('report.pdf')
    expect(outcome.toolsCalled).toHaveLength(1)
  })

  it('tells a cut gfs_write not to shorten the content, as chat does without the upload tool', async () => {
    const llm = mockLlmProvider([cutCall('clerum__gfs_write'), { content: 'stopped' }])
    const { result } = step(llm)

    await result

    const user = sentMessages(llm, 1).at(-1)!
    expect(user.content).toContain(
      'Do not shorten the content to make it fit; split it into several files (part 1, part 2…) or tell the user the content is too large to write in one call.'
    )
  })

  it('tells a cut generator to split the document, with the one-call rule', async () => {
    const llm = mockLlmProvider([cutCall('clerum__generate_markdown'), { content: 'stopped' }])
    const { result } = step(llm)

    await result

    const user = sentMessages(llm, 1).at(-1)!
    expect(user.content).toContain(
      'Split it into several smaller documents; do not drop content silently.'
    )
    expect(user.content).toContain('Issue exactly one tool call per response.')
  })

  it('resets the consecutive count after a healthy response and fails on the fifth cut of the step', async () => {
    const alternating = mockLlmProvider([cutCall(), saneCall(), cutCall(), { content: 'finished' }])
    const first = step(alternating)
    const recovered = await first.result
    expect(alternating.completeSingleTurnWithTools).toHaveBeenCalledTimes(4)
    expect(recovered.status).toBe('completed')
    expect(recovered.output).toBe('finished')
    expect(roles(sentMessages(alternating, 3))).toEqual([
      'system',
      'user',
      'assistant',
      'user',
      'assistant',
      'user',
      'assistant',
      'user',
    ])

    const responses: Response[] = []
    for (let i = 0; i < 5; i++) {
      responses.push(cutCall())
      if (i < 4) responses.push(saneCall())
    }
    responses.push({ content: 'unreachable' })
    const capped = mockLlmProvider(responses)
    const second = step(capped)
    const outcome = await second.result
    expect(capped.completeSingleTurnWithTools).toHaveBeenCalledTimes(9)
    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('provider_output_length_exceeded')
    expect(second.client.callTool).toHaveBeenCalledTimes(4)
  })

  it('names the fallback pair that served the cut responses in tool_calls_truncated', async () => {
    // The primary is the real claude driver failing with a retryable overload,
    // so the step's failover provider moves to the fallback, which cuts twice.
    const create = vi
      .fn()
      .mockRejectedValue(anthropicApiError(529, 'overloaded_error', 'overloaded'))
    const primary = new ClaudeProvider(
      { baseURL: 'https://api.anthropic.com', messages: { create } } as never,
      'claude-test'
    )
    const fallback = mockLlmProvider([cutCall(), cutCall()])
    const svc = new WorkflowService('test-recipe', {
      llmFactory: (_provider, _model, apiKey) =>
        apiKey === 'fake-primary-key' ? primary : fallback,
      mcpClientFactory: () => mockMcpClient([{ name: 'write' }]),
    })
    svc.configure({
      provider: 'claude',
      model: 'claude-test',
      apiKey: 'fake-primary-key',
      llmPolicy: {
        fallbacks: [{ provider: 'openai', model: 'gpt-4.1', apiKey: 'fake-fallback-key' }],
      },
    })
    const { logger } = await import('../../logger')
    const warn = vi.spyOn(logger, 'warn')

    const outcome = await svc.executeStep({
      stepId: 'write-report',
      instruction: 'write the report',
      mcpServers: [{ name: 'srv', url: 'http://srv' }],
    })

    const entries = warn.mock.calls
      .filter(([, msg]) => msg === 'tool_calls_truncated')
      .map(([fields]) => fields)
    warn.mockRestore()
    expect(fallback.completeSingleTurnWithTools).toHaveBeenCalledTimes(2)
    expect(outcome.error).toContain('provider_output_length_exceeded')
    expect(entries).toEqual([
      expect.objectContaining({ provider: 'openai', model: 'gpt-4.1', outcome: 'recovered' }),
      expect.objectContaining({ provider: 'openai', model: 'gpt-4.1', outcome: 'terminal' }),
    ])
  })

  it('logs tool_calls_truncated with the step id and outcome', async () => {
    const { logger } = await import('../../logger')
    const warn = vi.spyOn(logger, 'warn')
    const llm = mockLlmProvider([cutCall(), cutCall()])
    const { result } = step(llm)

    await result

    const entries = warn.mock.calls
      .filter(([, msg]) => msg === 'tool_calls_truncated')
      .map(([fields]) => fields)
    warn.mockRestore()
    expect(entries).toEqual([
      expect.objectContaining({
        stepId: 'write-report',
        provider: 'openai',
        model: 'gpt-4',
        toolNames: ['srv__write'],
        iteration: 1,
        consecutive: 1,
        outcome: 'recovered',
      }),
      expect.objectContaining({
        stepId: 'write-report',
        iteration: 2,
        consecutive: 2,
        outcome: 'terminal',
      }),
    ])
  })
})
