import { afterEach, describe, expect, it, vi } from 'vitest'
import { RPCClient } from '../rpcClient'
import type { Message } from '../types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

function telegramMessage(): Message {
  return {
    channelType: 'telegram',
    channelId: '424242',
    sender: '123456',
    content: 'listar workflows',
    timestamp: new Date('2026-05-29T10:00:00.000Z'),
    messageId: 'telegram:424242:9001',
    providerIdentity: {
      medium: 'telegram',
      providerUserId: '123456',
      providerChannelId: '424242',
      providerEventId: 'telegram:424242:9001',
    },
  }
}

describe('RPCClient workflow provider boundary', () => {
  const fetchMock = vi.fn<typeof fetch>()

  afterEach(() => {
    vi.unstubAllGlobals()
    fetchMock.mockReset()
  })

  it('forwards stable provider identity to mcp-host without resolving workflow targets in channel-reader', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: true, status: 'completed', response: 'ok' }),
    } as Response)
    vi.stubGlobal('fetch', fetchMock)
    const result = await new RPCClient('http://mcp-host.test').sendMessage(telegramMessage())

    expect(result.success).toBe(true)
    expect(fetchMock).toHaveBeenCalledWith(
      'http://mcp-host.test/v1/runtime/messages',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'x-clerum-edge-caller': 'channel-reader',
          'x-clerum-edge-host-ref': 'test-host',
          'x-clerum-edge-channel-type': 'telegram',
          'x-clerum-edge-channel-id': '424242',
          'x-clerum-edge-sender': '123456',
        }),
      })
    )
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toMatchObject({
      channelType: 'telegram',
      channelId: '424242',
      sender: '123456',
      providerIdentity: {
        medium: 'telegram',
        providerUserId: '123456',
        providerChannelId: '424242',
      },
    })
    expect(fetchMock.mock.calls.map(call => String(call[0])).join('\n')).not.toContain(
      '/api/v1/workflows/effective-targets/resolve'
    )
  })

  it('downloads workflow results through the deterministic provider endpoint', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        success: true,
        status: 'completed',
        response: 'Workflow result is ready.',
      }),
    } as Response)
    vi.stubGlobal('fetch', fetchMock)

    const result = await new RPCClient('http://mcp-host.test').downloadWorkflowResult(
      telegramMessage(),
      'due-diligence'
    )

    expect(result.success).toBe(true)
    expect(fetchMock).toHaveBeenCalledWith(
      'http://mcp-host.test/v1/runtime/workflow-results/latest',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'x-clerum-edge-caller': 'channel-reader',
          'x-clerum-edge-channel-type': 'telegram',
          'x-clerum-edge-channel-id': '424242',
          'x-clerum-edge-sender': '123456',
        }),
      })
    )
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toEqual({
      workflowName: 'due-diligence',
      providerIdentity: {
        medium: 'telegram',
        providerUserId: '123456',
        providerChannelId: '424242',
        providerEventId: 'telegram:424242:9001',
      },
      source: {
        channelType: 'telegram',
        channelId: '424242',
        sender: '123456',
        messageId: 'telegram:424242:9001',
        timestamp: '2026-05-29T10:00:00.000Z',
      },
    })
  })

  it('requests the exact workflow run selected by a provider button', async () => {
    const workflowRunId = '11111111-2222-4333-8444-555555555555'
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: true, status: 'completed', response: 'Ready.' }),
    } as Response)
    vi.stubGlobal('fetch', fetchMock)

    const result = await new RPCClient('http://mcp-host.test').downloadWorkflowResultByRun(
      telegramMessage(),
      workflowRunId,
      'result.pdf'
    )

    expect(result.success).toBe(true)
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toMatchObject({
      workflowRunId,
      artifactName: 'result.pdf',
      providerIdentity: { medium: 'telegram', providerUserId: '123456' },
    })
    expect(JSON.parse(String(init.body))).not.toHaveProperty('workflowName')
  })
})

describe('RPCClient provider message authorization', () => {
  const fetchMock = vi.fn<typeof fetch>()

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    fetchMock.mockReset()
  })

  function refusedLines(warn: { mock: { calls: unknown[][] } }): unknown[] {
    return warn.mock.calls
      .map(call => String(call[0]))
      .filter(line => line.includes('provider_authorization_refused'))
      .map(line => JSON.parse(line))
  }

  // R151: every non-retryable status is a definitive refusal.
  it.each([400, 401, 403, 500, 501])('authorize statuses: %i is definitive', async status => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ authorized: false, reason: 'error' }), { status })
    )
    vi.stubGlobal('fetch', fetchMock)

    const result = await new RPCClient('http://mcp-host.test').authorizeProviderMessage(
      telegramMessage().providerIdentity!
    )

    expect(result).toEqual({ authorized: false })
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      'http://mcp-host.test/v1/runtime/provider-messages/authorize'
    )
    expect(refusedLines(warn)).toEqual([
      { level: 'warn', msg: 'provider_authorization_refused', status },
    ])
  })

  // R150: rate limiting and an unavailable Host stay undecided.
  it.each([429, 502, 503, 504])('authorize statuses: %i is retryable', async status => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ authorized: false }), { status }))
    vi.stubGlobal('fetch', fetchMock)

    const result = await new RPCClient('http://mcp-host.test').authorizeProviderMessage(
      telegramMessage().providerIdentity!
    )

    expect(result).toEqual({ authorized: false, reason: 'error' })
    // Liveness witness: the request reached mcp-host and its answer was read.
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(refusedLines(warn)).toEqual([])
  })
})
