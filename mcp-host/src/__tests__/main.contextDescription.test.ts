/**
 * Which description the fleet manager of this process holds, driven through the
 * initialization and the poll main.ts runs. The inventory client, the fleet
 * coordinator and the manager are the real ones; the HCC route answers what its
 * own tests recorded.
 */
import { afterEach, expect, it, vi } from 'vitest'
import { contextMapperPollState, createContextMapperPoll, stopContextMapperPolling } from '../main'
import { hccAnswer } from './hccInventoryAnswers'

vi.mock('../workflow/runtimeAuthFactory', async importOriginal => ({
  ...(await importOriginal<typeof import('../workflow/runtimeAuthFactory')>()),
  createMcpHostRuntimeAuth: () => ({ accessToken: 'fixture-access-token' }),
}))

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: class MockClient {
    connect = vi.fn(async () => undefined)
    close = vi.fn(async () => undefined)
    listTools = vi.fn(async () => ({ tools: [] }))
  },
}))

vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
  StreamableHTTPClientTransport: class MockTransport {
    close = vi.fn(async () => undefined)
  },
}))

afterEach(() => {
  stopContextMapperPolling()
  vi.unstubAllGlobals()
})

it('the manager holds the description from its installation, follows each poll and loses it with the fleet', async () => {
  let answer: { body: unknown; status: number } = {
    body: hccAnswer('written description'),
    status: 200,
  }
  const inventoryRequests = vi.fn()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL) => {
      const { pathname } = new URL(url)
      if (pathname === '/ready') return new Response(null, { status: 200 })
      if (pathname !== '/api/v2/hosts/self/mcpservers') throw new Error(`Unexpected ${pathname}`)
      inventoryRequests()
      return new Response(JSON.stringify(answer.body), { status: answer.status })
    })
  )
  const poll = createContextMapperPoll(contextMapperPollState)

  await contextMapperPollState.initialize()
  const manager = contextMapperPollState.getManager()
  if (!manager) throw new Error('The initialization installed no manager')
  expect(manager.contextDescription).toBe('Answers questions about orders and refunds.')
  expect(inventoryRequests).toHaveBeenCalledTimes(1)
  await vi.waitFor(() =>
    expect(manager.configuredConnectors().map(connector => connector.name)).toEqual(['server-a'])
  )

  answer = {
    body: { ...hccAnswer('written description'), contextDescription: 'Answers about invoices.' },
    status: 200,
  }
  await poll()
  expect(manager.contextDescription).toBe('Answers about invoices.')
  // The description came with the inventory: no request of its own.
  expect(inventoryRequests).toHaveBeenCalledTimes(2)

  answer = { body: { error: 'unavailable' }, status: 503 }
  await poll()
  expect(inventoryRequests).toHaveBeenCalledTimes(3)
  expect(manager.contextDescription).toBe('Answers about invoices.')

  answer = { body: hccAnswer('no description'), status: 200 }
  await poll()
  expect(manager.contextDescription).toBeUndefined()

  answer = { body: hccAnswer('written description'), status: 200 }
  await poll()
  expect(manager.contextDescription).toBe('Answers questions about orders and refunds.')
  contextMapperPollState.revoke('fixture', false)
  expect(contextMapperPollState.getManager()).toBeNull()
  await vi.waitFor(() => expect(manager.contextDescription).toBeUndefined())
}, 20_000)
