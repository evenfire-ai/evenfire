/**
 * MCP_HOST_NATIVE_TOOL_NAMES must match the tools mcp-host registers. mcp-host
 * is not importable here, so the truth is its producer fixture
 * (mcp-host/test/fixtures/wire/mcp-host-tool-approval.json, recorded by
 * mcp-host/src/core/approval/__tests__/approvalProducerFixtures.test.ts), plus
 * the names in REGISTERED_OUTSIDE_THE_PRODUCER_FIXTURE.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  MCP_HOST_NATIVE_TOOL_NAMES,
  isMcpHostNativeToolName,
} from '../src/services/mcpHostNativeToolNames.js'

const WIRE = JSON.parse(
  readFileSync(
    resolve(__dirname, '../../mcp-host/test/fixtures/wire/mcp-host-tool-approval.json'),
    'utf8'
  )
) as { tools: Record<string, unknown> }

/**
 * Native tools mcp-host's TaskExecutor registers outside its native registry.
 * The producer fixture is built from that registry, so it does not record them
 * yet. `clerum__spawn_agent` is registered on a channel turn of a Host with
 * `spec.subAgents.enabled`. mcp-host's taskExecutor.spawnRegistration.test.ts
 * names the same exception against the executor's own registry. Once the
 * fixture records a name, the second test fails until it is removed here.
 */
const REGISTERED_OUTSIDE_THE_PRODUCER_FIXTURE: readonly string[] = ['clerum__spawn_agent']

describe('MCP_HOST_NATIVE_TOOL_NAMES', () => {
  it('equals the tool set of the mcp-host producer fixture plus the tools registered outside it', () => {
    const registered = Object.keys(WIRE.tools)
    expect(registered.length).toBeGreaterThanOrEqual(20)
    expect([...MCP_HOST_NATIVE_TOOL_NAMES].sort()).toEqual(
      [...registered, ...REGISTERED_OUTSIDE_THE_PRODUCER_FIXTURE].sort()
    )
  })

  it('names a tool registered outside the fixture only while the fixture does not record it', () => {
    expect(Object.keys(WIRE.tools).length).toBeGreaterThanOrEqual(20)
    expect(
      REGISTERED_OUTSIDE_THE_PRODUCER_FIXTURE.filter(name => Object.hasOwn(WIRE.tools, name))
    ).toEqual([])
  })

  it('has no duplicate and recognizes a name by exact match only', () => {
    expect(new Set(MCP_HOST_NATIVE_TOOL_NAMES).size).toBe(MCP_HOST_NATIVE_TOOL_NAMES.length)
    expect(isMcpHostNativeToolName('shell_exec')).toBe(true)
    expect(isMcpHostNativeToolName('clerum__spawn_agent')).toBe(true)
    expect(isMcpHostNativeToolName('shell_exec2')).toBe(false)
    expect(isMcpHostNativeToolName('a00')).toBe(false)
    expect(isMcpHostNativeToolName('__proto__')).toBe(false)
  })
})
