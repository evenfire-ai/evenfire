/**
 * The connectors an agent can explain come from the inventory of its Host, not
 * from the open connections: a connector nobody has connected yet is listed,
 * one that the admission gate refuses is not.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { McpServerInfo } from '../../types'
import { McpManager } from '../manager'

const sdk = vi.hoisted(() => ({ connects: 0, tools: [] as Array<Record<string, unknown>> }))

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: class MockClient {
    connect = vi.fn(async () => {
      sdk.connects += 1
    })
    close = vi.fn(async () => undefined)
    listTools = vi.fn(async () => ({ tools: sdk.tools }))
  },
}))

vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
  StreamableHTTPClientTransport: class MockTransport {
    close = vi.fn(async () => undefined)
  },
}))

function server(name: string, overrides: Partial<McpServerInfo> = {}): McpServerInfo {
  return {
    name,
    transport: { type: 'streamableHttp', url: `http://${name}/mcp` },
    enabled: true,
    status: { deployed: true, ready: true },
    ...overrides,
  }
}

async function managerWith(...servers: McpServerInfo[]): Promise<McpManager> {
  const manager = new McpManager()
  for (const info of servers) await manager.addServer(info)
  return manager
}

beforeEach(() => {
  sdk.connects = 0
  sdk.tools = []
})

describe('McpManager.configuredConnectors', () => {
  it('lists each connector once, sorted by name, with its description and whose account it uses', async () => {
    sdk.tools = [
      { name: 'first', description: 'one', inputSchema: { type: 'object' } },
      { name: 'second', description: 'two', inputSchema: { type: 'object' } },
    ]
    const manager = await managerWith(
      server('mail', { description: 'Reads mail.', authKind: 'oauth-context' }),
      server('calendar', { description: 'Reads the team calendar.', authKind: 'static' }),
      server('notes')
    )

    expect(manager.configuredConnectors()).toEqual([
      { name: 'calendar', description: 'Reads the team calendar.', personal: false },
      { name: 'mail', description: 'Reads mail.', personal: false },
      { name: 'notes', personal: false },
    ])
  })

  it('lists a remote personal connector that nobody has connected', async () => {
    const manager = await managerWith(
      server('tracker', { description: 'Reads issues.', authKind: 'oauth-user', remote: true })
    )

    expect(manager.configuredConnectors()).toEqual([
      { name: 'tracker', description: 'Reads issues.', personal: true },
    ])
    // Nothing was opened to list it.
    expect(sdk.connects).toBe(0)
    expect(manager.getAllTools()).toEqual([])
  })

  it('leaves out a disabled, a not ready and a non-authoritative connector', async () => {
    const refused = [
      server('disabled', { enabled: false }),
      server('starting', { status: { deployed: true, ready: false } }),
      server('uncertain', { status: { deployed: true, ready: true, authoritative: false } }),
    ]
    const manager = await managerWith(...refused, server('working'))

    // The inventory holds all four.
    expect(manager.getKnownServers().sort()).toEqual([
      'disabled',
      'starting',
      'uncertain',
      'working',
    ])
    expect(manager.configuredConnectors()).toEqual([{ name: 'working', personal: false }])
  })

  it('lists a ready connector that has no tools', async () => {
    const manager = await managerWith(server('quiet'))

    expect(sdk.connects).toBe(1)
    expect(manager.getAllTools()).toEqual([])
    expect(manager.configuredConnectors()).toEqual([{ name: 'quiet', personal: false }])
  })

  it('is empty before the inventory arrives and after the fleet is closed', async () => {
    const manager = new McpManager()
    expect(manager.configuredConnectors()).toEqual([])

    await manager.addServer(server('calendar'))
    manager.setContextDescription('Helps the support team.')
    expect(manager.configuredConnectors()).toHaveLength(1)
    expect(manager.contextDescription).toBe('Helps the support team.')

    await manager.disconnectAll()
    expect(manager.configuredConnectors()).toEqual([])
    expect(manager.contextDescription).toBeUndefined()
  })
})
