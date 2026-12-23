/**
 * file_write, file_read, memory_write and memory_search refuse a call whose
 * required fields are missing or mistyped with a recoverable tool error,
 * instead of crashing inside execute(). Everything else the model sends today
 * (nulls, out-of-range or loosely typed optionals) keeps working as before.
 * Real tools and real schemas throughout; only the loop config is minimal.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { WorkspaceService } from '../../../workspace/service'
import type { AgentEventEmitter, Safety, Tool, ToolRegistry } from '../../interfaces'
import { DefaultToolOutputProcessor } from '../../safety/toolOutputProcessor'
import { FileReadTool } from '../../tools/fileRead'
import { FileWriteTool } from '../../tools/fileWrite'
import { JsonTransformTool } from '../../tools/jsonTransform'
import { MemorySearchTool, PersistentMemoryWriteTool } from '../../tools/memory'
import { createWorkflowTools } from '../../tools/workflow'
import type { AgentEvent, Conversation, ToolCall, ToolDefinition } from '../../types'
import type { LoopConfig } from '../loopConfig'
import { admitToolCall } from '../toolCallPolicy'
import { executeSingleTool } from '../toolUseLoopSingleTool'

const passSafety: Safety = {
  validateInput: () => ({ is_valid: true, errors: [] }),
  validateToolParams: () => ({ is_valid: true, errors: [] }),
  sanitizeOutput: (_n, output) => ({ content: output, was_modified: false, warnings: [] }),
  wrapForLlm: (_n, content) => content,
}

let root: string
let tools: Record<string, Tool>
let events: AgentEvent[]

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'native-args-')))
  const workspace = new WorkspaceService(root)
  tools = {
    file_write: new FileWriteTool(root),
    file_read: new FileReadTool(root),
    memory_write: new PersistentMemoryWriteTool(workspace, () => false),
    memory_search: new MemorySearchTool(workspace),
  }
  events = []
})
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

function config(): LoopConfig {
  const toolRegistry: ToolRegistry = {
    get: name => tools[name] ?? null,
    listDefinitions: (): ToolDefinition[] => [],
    register: () => {},
  }
  const emitter: AgentEventEmitter = { emit: e => events.push(e), on: () => {}, off: () => {} }
  return {
    reasoning: {} as never,
    toolRegistry,
    safety: passSafety,
    events: emitter,
    conversation: {
      pending_approval: undefined,
      auto_approved_tools: new Set<string>(),
    } as unknown as Conversation,
    loopController: {
      shouldAccept: () => true,
      onTextRejected: () => null,
      beforeTool: () => 'proceed',
      onExhaustion: () => '',
      refreshTools: async t => t,
    },
    contextManager: {} as never,
    toolOutputProcessor: new DefaultToolOutputProcessor(passSafety),
    maxIterations: 10,
    toolTimeout: 5000,
    toolProgressInterval: 0,
  }
}

const call = (name: string, args: Record<string, unknown>): ToolCall => ({
  id: `c-${name}`,
  name,
  arguments: args,
})

async function execute(name: string, args: Record<string, unknown>) {
  return executeSingleTool(call(name, args), config(), 0)
}

describe('native tools — required arguments', () => {
  it.each([
    ['file_write', { path: 'a.md' }, "arguments must have required property 'content'"],
    ['file_write', { content: 'x' }, "arguments must have required property 'path'"],
    ['file_read', {}, "arguments must have required property 'path'"],
    ['memory_write', { target: 'memory' }, "arguments must have required property 'content'"],
    ['memory_search', {}, "arguments must have required property 'query'"],
  ])('%s %j is a recoverable parameter error', async (name, args, message) => {
    const result = await execute(name, args)
    expect(result.is_error).toBe(true)
    expect(result.content).toBe(`Parameter validation failed: ${message}`)
  })

  it('refuses a cut-off file_write without writing, and the complete call writes', async () => {
    const cut = await execute('file_write', { path: 'report.md' })
    expect(cut.content).toContain('Parameter validation failed')
    await expect(fs.stat(path.join(root, 'report.md'))).rejects.toThrow()

    const whole = await execute('file_write', { path: 'report.md', content: '# Report' })
    expect(whole.is_error).toBe(false)
    expect(await fs.readFile(path.join(root, 'report.md'), 'utf8')).toBe('# Report')
  })

  it('refuses a mistyped required field', async () => {
    const result = await execute('file_write', { path: 'a.md', content: 123 })
    expect(result.is_error).toBe(true)
    expect(result.content).toBe('Parameter validation failed: content must be string')
  })

  it('refuses a null required field', async () => {
    const result = await execute('file_read', { path: null })
    expect(result.content).toBe('Parameter validation failed: path must be string')
  })

  it('runs calls with nulls in unset optional fields', async () => {
    const write = await execute('file_write', { path: 'n.md', content: 'hi', append: null })
    expect(write).toMatchObject({ is_error: false })
    const read = await execute('file_read', { path: 'n.md', encoding: null })
    expect(read.is_error).toBe(false)
    expect(read.content).toContain('hi')
  })

  it('keeps accepting loosely typed and out-of-range optionals', async () => {
    await execute('memory_write', { content: 'quarterly plan', target: 'memory' })
    for (const limit of [50, '10']) {
      const search = await execute('memory_search', { query: 'plan', limit })
      expect(search.is_error).toBe(false)
      expect(search.content).not.toContain('Parameter validation failed')
    }
    await execute('file_write', { path: 's.md', content: 'a' })
    const append = await execute('file_write', { path: 's.md', content: 'b', append: 'true' })
    expect(append.is_error).toBe(false)
    expect(await fs.readFile(path.join(root, 's.md'), 'utf8')).toBe('ab')
  })

  it('does not change the arguments of the call it validates', async () => {
    const args = { path: 'k.md', content: 'v', append: null, extra: { nested: [1] } }
    const before = structuredClone(args)
    const tool = tools.file_write
    expect(tool.validateParams?.(args)).toEqual({ is_valid: true, errors: [] })
    expect(args).toEqual(before)
  })

  it('refuses at admission, before any approval gate, with the same message', async () => {
    const admission = await admitToolCall(call('file_write', { path: 'a.md' }), config(), 0)
    expect(admission).toEqual({
      kind: 'result',
      toolResult: {
        tool_call_id: 'c-file_write',
        name: 'file_write',
        content: "Parameter validation failed: arguments must have required property 'content'",
        is_error: true,
      },
    })
    expect(events.some(e => e.type === 'safety:input_blocked')).toBe(true)
  })

  it('leaves workflow_trigger aliases and json_transform validation as they are', async () => {
    const trigger = createWorkflowTools({
      getEnv: key =>
        ({
          MCP_HOST_GATEWAY_URL: 'http://gateway:8092',
          MCP_HOST_WORKFLOW_CONTROL_TOKEN: 'control-fixture',
          MCP_HOST_RUNTIME_ACCESS_TOKEN: 'access-fixture',
          MCP_HOST_RUNTIME_REFRESH_TOKEN: 'refresh-fixture',
        })[key],
    }).find(tool => tool.name() === 'workflow_trigger')
    expect(trigger).toBeDefined()
    // Its schema requires `name`; the alias the tool accepts must not be refused.
    const aliased = (await trigger!.validateParams?.({
      workflowName: 'risk-review',
      inputs: {},
    })) ?? { is_valid: true }
    expect(aliased.is_valid).toBe(true)

    // Both input and file satisfy every `required` field but break its own rule.
    expect(
      new JsonTransformTool().validateParams({ input: '{}', file: 'a.json', operation: 'get' })
        .is_valid
    ).toBe(false)
  })
})
