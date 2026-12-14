import { afterEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import path from 'node:path'
import { StdioBridge } from '../src/bridge'
import { BridgeConfig } from '../src/types'
import { freePort } from './freePort'

const MOCK_SERVER = path.resolve(__dirname, 'mock-correlation-server.js')
const SDK_SERVER = path.resolve(__dirname, 'sdk-stdio-server.js')

function makeConfig(port: number, server: string): BridgeConfig {
  return {
    command: 'node',
    args: [server],
    port,
    healthPath: '/health',
    restartMax: 0,
    restartDelay: 100,
    initTimeout: 5000,
    shutdownTimeout: 5000,
    logLevel: 'info',
  }
}

type Reply = { status: number; body: any }

async function post(port: number, message: unknown): Promise<Reply> {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(message),
  })
  return { status: res.status, body: await res.json() }
}

const call = (id: unknown, name: string, args: Record<string, unknown> = {}) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: args },
})

const textOf = (reply: Reply): string => reply.body.result.content[0].text

async function seenByChild(port: number): Promise<Array<{ id: unknown; method: string | null }>> {
  return JSON.parse(textOf(await post(port, call('seen-query', 'seen'))))
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

describe('StdioBridge request correlation', () => {
  let bridge: StdioBridge | null = null

  afterEach(async () => {
    vi.useRealTimers()
    if (bridge) {
      await bridge.stop()
      bridge = null
    }
  })

  async function start(server = MOCK_SERVER): Promise<number> {
    bridge = new StdioBridge(makeConfig(await freePort(), server))
    await bridge.start()
    return bridge.getPort()
  }

  it('answers each request on its own when two requests in flight carry the same id', async () => {
    const port = await start()
    const first = post(port, call(7, 'delayed_echo', { text: 'first-caller', delayMs: 150 }))
    await sleep(50)
    const second = post(port, call(7, 'delayed_echo', { text: 'second-caller', delayMs: 400 }))

    const secondReply = await second
    expect(textOf(secondReply)).toBe('second-caller')
    expect(secondReply.body.id).toBe(7)
    const firstReply = await first
    expect(textOf(firstReply)).toBe('first-caller')
    expect(firstReply.body.id).toBe(7)
  })

  it.each([[0], [41], ['abc'], ['0']])('answers with the caller id %j, type included', async id => {
    const port = await start()
    const reply = await post(port, call(id, 'delayed_echo', { text: 'ok', delayMs: 1 }))
    expect(reply.body.id).toBe(id)
    expect(textOf(reply)).toBe('ok')
  })

  it('serves two MCP SDK clients over Streamable HTTP at the same time', async () => {
    const port = await start(SDK_SERVER)
    const connect = async (name: string): Promise<Client> => {
      const client = new Client({ name, version: '1.0.0' })
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`))
      )
      return client
    }
    const first = await connect('first')
    const second = await connect('second')
    try {
      for (const client of [first, second]) {
        expect(client.getServerVersion()?.name).toBe('sdk-stdio-server')
        expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(['echo_in_pairs'])
      }
      // The server answers neither call before it has received both.
      const expectOwnAnswer = async (client: Client, text: string): Promise<void> => {
        const params = { name: 'echo_in_pairs', arguments: { text } }
        const result = await client.callTool(params, undefined, { timeout: 3000 })
        expect(result.content).toEqual([{ type: 'text', text }])
      }
      await Promise.all([
        expectOwnAnswer(first, 'from-first'),
        expectOwnAnswer(second, 'from-second'),
      ])
    } finally {
      await first.close()
      await second.close()
    }
  })

  it('drops an answer that arrives after its request timed out', async () => {
    const port = await start()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const timedOut = post(port, call(5, 'delayed_echo', { text: 'late-answer', delayMs: 300 }))
    // Let the request reach the bridge, then fire the bridge's 30 s timer.
    const entries = (bridge as unknown as { pending: Map<number, unknown> }).pending
    await vi.waitFor(() => expect(entries.size).toBe(1))
    await vi.advanceTimersByTimeAsync(30_000)
    const timedOutReply = await timedOut
    expect(timedOutReply.body).toEqual({
      jsonrpc: '2.0',
      id: 5,
      error: { code: -32603, message: 'Request timeout' },
    })
    vi.useRealTimers()
    expect(entries.size).toBe(0)

    const later = await post(port, call(5, 'delayed_echo', { text: 'later-caller', delayMs: 600 }))
    expect(textOf(later)).toBe('later-caller')
    // Witness: the child did receive the first call, so its late answer was produced.
    const calls = (await seenByChild(port)).filter(entry => entry.method === 'tools/call')
    expect(calls.length).toBe(3)
  })

  it('does not treat a request sent by the child as the answer to a pending call', async () => {
    const port = await start()
    const reply = await post(
      port,
      call('r1', 'request_then_echo', { text: 'real-answer', delayMs: 50 })
    )
    expect(reply.body.method).toBeUndefined()
    expect(textOf(reply)).toBe('real-answer')
    expect(reply.body.id).toBe('r1')
  })

  it('answers with the caller id when the child exits', async () => {
    const port = await start()
    const reply = await post(port, call('closing', 'exit_without_answer'))
    expect(reply.body).toEqual({
      jsonrpc: '2.0',
      id: 'closing',
      error: { code: -32603, message: 'stdio process closed' },
    })
  })

  it('answers with the caller id when the bridge stops', async () => {
    const port = await start()
    const pending = post(port, call('stopping', 'delayed_echo', { text: 'never', delayMs: 5000 }))
    await sleep(100)
    const stopped = bridge!.stop()
    const reply = await pending
    expect(reply.body).toEqual({
      jsonrpc: '2.0',
      id: 'stopping',
      error: { code: -32603, message: 'Bridge shutting down' },
    })
    await stopped
    bridge = null
  })

  it('acknowledges a cancellation without forwarding it to the child', async () => {
    const port = await start()
    const running = post(port, call(41, 'delayed_echo', { text: 'running-answer', delayMs: 300 }))
    await sleep(50)
    // 41 is the id the caller sent; 1 is the id the bridge issued for that request.
    for (const requestId of [41, 1]) {
      const ack = await post(port, {
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId },
      })
      expect(ack.status).toBe(200)
    }
    // The same cancellation sent as a request (with an id) is answered here, not by the child.
    const asRequest = await post(port, {
      jsonrpc: '2.0',
      id: 'cancel-as-request',
      method: 'notifications/cancelled',
      params: { requestId: 1 },
    })
    expect(asRequest.body).toEqual({
      jsonrpc: '2.0',
      id: 'cancel-as-request',
      error: { code: -32601, message: 'Method not found' },
    })
    await post(port, { jsonrpc: '2.0', method: 'notifications/initialized' })

    expect(textOf(await running)).toBe('running-answer')
    const methods = (await seenByChild(port)).map(entry => entry.method)
    // Witness: the notification path is live, another notification did reach the child.
    expect(methods).toContain('notifications/initialized')
    expect(methods).not.toContain('notifications/cancelled')
  })

  it("returns the child's JSON-RPC error with the caller id and drops the entry", async () => {
    const port = await start()
    const reply = await post(port, call('failing', 'fail', { text: 'refused by the child' }))
    expect(reply.body).toEqual({
      jsonrpc: '2.0',
      id: 'failing',
      error: { code: -32602, message: 'refused by the child' },
    })
    expect((bridge as unknown as { pending: Map<number, unknown> }).pending.size).toBe(0)
  })

  it('runs a request whose id has an invalid type and returns that id', async () => {
    const port = await start()
    const reply = await post(port, call(true, 'delayed_echo', { text: 'ran', delayMs: 1 }))
    expect(reply.body.id).toBe(true)
    expect(textOf(reply)).toBe('ran')
  })

  it('rejects a JSON-RPC batch without passing it to the child', async () => {
    const port = await start()
    const reply = await post(port, [call(1, 'delayed_echo', { text: 'batched', delayMs: 1 })])
    expect(reply.status).toBe(400)
    expect(reply.body).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'JSON-RPC batches are not supported' },
    })
    // Witness: the child is reachable and saw only this query.
    const seen = await seenByChild(port)
    expect(seen).toEqual([{ id: 1, method: 'tools/call', isArray: false }])
  })
})
