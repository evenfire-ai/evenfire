/**
 * The spawn-local denial set and the loop controller wrapper that refuses a
 * call in it, through the real admitToolCall.
 */
import { describe, expect, it, vi } from 'vitest'
import type { AgentEventEmitter, LoopController, Safety, Tool } from '../../core/interfaces'
import type { LoopConfig } from '../../core/orchestration/loopConfig'
import { admitToolCall } from '../../core/orchestration/toolCallPolicy'
import type { Conversation, ToolOutput } from '../../core/types'
import { HELPER_SPAWN_DENIED_TEXT } from '../limits'
import { SpawnDenials, withSpawnDenials } from '../spawnDenials'

describe('SpawnDenials', () => {
  it('keeps two shell commands apart and treats two calls of another tool as the same', () => {
    const denials = new SpawnDenials()
    denials.add('shell_exec', { command: 'rm -rf build' }, 'denied')
    denials.add('http_request', { url: 'https://example.test/a' }, 'approval_timeout')

    expect(denials.has('shell_exec', { command: 'rm -rf build' })).toBe(true)
    expect(denials.has('shell_exec', { command: 'ls' })).toBe(false)
    expect(denials.reasonFor('shell_exec', { command: 'ls' })).toBeUndefined()
    expect(denials.has('http_request', { url: 'https://example.test/b', method: 'POST' })).toBe(
      true
    )
    expect(denials.reasonFor('http_request', {})).toBe('approval_timeout')
    expect(denials.has('file_read', {})).toBe(false)
  })

  it('reasonFor returns the reason the key was first added with', () => {
    const denials = new SpawnDenials()
    denials.add('shell_exec', { command: 'make deploy' }, 'approval_timeout')
    denials.add('shell_exec', { command: 'make deploy' }, 'denied')
    denials.add('jira__create', { title: 'a' }, 'denied')
    denials.add('jira__create', { title: 'b' }, 'approval_timeout')

    expect(denials.reasonFor('shell_exec', { command: 'make deploy' })).toBe('approval_timeout')
    expect(denials.reasonFor('jira__create', {})).toBe('denied')
  })
})

function stubTool(name: string): Tool & { execute: ReturnType<typeof vi.fn> } {
  return {
    name: () => name,
    description: () => `${name} stub`,
    parametersSchema: () => ({ type: 'object', properties: {} }),
    requiresSanitization: () => false,
    requiresApproval: () => true,
    execute: vi.fn(
      async (): Promise<ToolOutput> => ({ content: 'ran', duration_ms: 1, is_error: false })
    ),
  }
}

function inner(): LoopController & { beforeTool: ReturnType<typeof vi.fn> } {
  return {
    shouldAccept: vi.fn(() => false),
    onTextRejected: vi.fn(() => null),
    beforeTool: vi.fn<LoopController['beforeTool']>(() => 'proceed'),
    onExhaustion: vi.fn(() => 'exhausted'),
    refreshTools: vi.fn(async tools => tools),
  }
}

function config(loopController: LoopController, tools: Tool[]): LoopConfig {
  const byName = new Map(tools.map(tool => [tool.name(), tool]))
  const events: AgentEventEmitter = { emit: () => {}, on: () => {}, off: () => {} }
  const safety: Safety = {
    validateInput: () => ({ is_valid: true, errors: [] }),
    validateToolParams: () => ({ is_valid: true, errors: [] }),
    sanitizeOutput: (_n, output) => ({ content: output, was_modified: false, warnings: [] }),
    wrapForLlm: (_n, content) => content,
  }
  return {
    reasoning: {} as never,
    toolRegistry: {
      get: name => byName.get(name) ?? null,
      listDefinitions: () => [],
      register: () => {},
    },
    safety,
    events,
    conversation: {
      id: 'spawn-denials',
      auto_approved_tools: new Set(),
    } as unknown as Conversation,
    loopController,
    contextManager: {} as never,
    toolOutputProcessor: {
      beforeExecution: () => ({ is_valid: true, errors: [] }),
      afterExecution: (_n, out) => out.content,
    },
    maxIterations: 10,
    toolTimeout: 5000,
    toolProgressInterval: 0,
  }
}

describe('withSpawnDenials', () => {
  it('a denied call gets the spawn-denied text as an error result, and onDenied fires once with its reason', async () => {
    const denials = new SpawnDenials()
    denials.add('shell_exec', { command: 'rm -rf build' }, 'approval_timeout')
    const delegate = inner()
    const onDenied = vi.fn()
    const shell = stubTool('shell_exec')
    const loop = config(withSpawnDenials(delegate, denials, onDenied), [shell])

    const admission = await admitToolCall(
      { id: 'call-denied', name: 'shell_exec', arguments: { command: 'rm -rf build' } },
      loop,
      0
    )

    expect(admission).toEqual({
      kind: 'result',
      toolResult: {
        tool_call_id: 'call-denied',
        name: 'shell_exec',
        content: HELPER_SPAWN_DENIED_TEXT,
        is_error: true,
      },
    })
    expect(onDenied).toHaveBeenCalledTimes(1)
    expect(onDenied).toHaveBeenCalledWith(
      'shell_exec',
      { command: 'rm -rf build' },
      'approval_timeout'
    )
    expect(delegate.beforeTool).not.toHaveBeenCalled()
    expect(shell.execute).not.toHaveBeenCalled()
  })

  it('every other call, and every other method, is delegated', async () => {
    const denials = new SpawnDenials()
    denials.add('shell_exec', { command: 'rm -rf build' }, 'denied')
    const delegate = inner()
    const suspension = {
      type: 'suspend' as const,
      cause: 'ordinary' as const,
      approval: {
        request_id: 'req-delegated',
        tool_name: 'shell_exec',
        parameters: { command: 'ls' },
        description: 'needs approval',
        tool_call_id: 'call-other',
        context_snapshot: [],
      },
    }
    delegate.beforeTool.mockReturnValue(suspension)
    const onDenied = vi.fn()
    const wrapped = withSpawnDenials(delegate, denials, onDenied)

    expect(wrapped.beforeTool('shell_exec', { command: 'ls' }, 'call-other')).toBe(suspension)
    expect(delegate.beforeTool).toHaveBeenCalledWith('shell_exec', { command: 'ls' }, 'call-other')
    expect(onDenied).not.toHaveBeenCalled()

    expect(wrapped.shouldAccept('text', 2)).toBe(false)
    expect(delegate.shouldAccept).toHaveBeenCalledWith('text', 2)
    expect(wrapped.onTextRejected('text', 3)).toBeNull()
    expect(delegate.onTextRejected).toHaveBeenCalledWith('text', 3)
    expect(wrapped.onExhaustion(4)).toBe('exhausted')
    expect(delegate.onExhaustion).toHaveBeenCalledWith(4)
    const tools = [{ name: 'file_read', description: 'read', parameters: {} }]
    expect(await wrapped.refreshTools(tools)).toBe(tools)
    expect(delegate.refreshTools).toHaveBeenCalledWith(tools)
  })
})
