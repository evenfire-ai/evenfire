import { describe, expect, it, vi } from 'vitest'
import { logger } from '../logger'
import { ApprovalPromptHistoryClient } from './approvalPromptHistoryClient'

const INPUT = {
  approvalRequestId: '00000000-0000-4000-8000-000000000123',
  runId: '00000000-0000-4000-8000-000000000456',
  hostRef: 'sandbox-recipes/example',
  sessionId: 'session-1',
  origin: 'direct_chat' as const,
  prompt: 'Use Bearer abc.def.ghi and secret-value',
}

describe('ApprovalPromptHistoryClient', () => {
  it('defaults off without making a request', async () => {
    const fetchImpl = vi.fn()
    const client = new ApprovalPromptHistoryClient({
      baseUrl: 'http://control-api',
      getAccessToken: () => 'runtime-token',
      fetchImpl: fetchImpl as never,
    })

    await expect(client.capture(INPUT)).resolves.toBe('disabled')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('redacts protected values before enforcing bytes and sending', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 202 }))
    const client = new ApprovalPromptHistoryClient({
      baseUrl: 'http://control-api/',
      getAccessToken: () => 'runtime-token',
      enabled: true,
      maxBytes: 16_384,
      fetchImpl: fetchImpl as never,
    })

    await expect(client.capture(INPUT, ['secret-value'])).resolves.toBe('captured')
    const request = fetchImpl.mock.calls[0]
    const body = JSON.parse(String(request[1].body)) as Record<string, unknown>
    expect(body).toMatchObject({
      approvalRequestId: INPUT.approvalRequestId,
      runId: INPUT.runId,
      hostRef: INPUT.hostRef,
      sessionId: INPUT.sessionId,
      origin: INPUT.origin,
    })
    expect(body.prompt).toBe('Use [REDACTED] and [REDACTED]')
    expect(String(request[1].body)).not.toContain('abc.def.ghi')
    expect(String(request[1].body)).not.toContain('secret-value')
  })

  it('rejects a redacted prompt above the configured byte limit', async () => {
    const fetchImpl = vi.fn()
    const client = new ApprovalPromptHistoryClient({
      baseUrl: 'http://control-api',
      getAccessToken: () => 'runtime-token',
      enabled: true,
      maxBytes: 1_024,
      fetchImpl: fetchImpl as never,
    })

    await expect(client.capture({ ...INPUT, prompt: 'x'.repeat(1_025) })).resolves.toBe('rejected')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('refreshes once on 403 and retries with the current access token', async () => {
    let token = 'stale'
    const refreshOnUnauthorized = vi.fn(async () => {
      token = 'fresh'
    })
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
    const client = new ApprovalPromptHistoryClient({
      baseUrl: 'http://control-api',
      getAccessToken: () => token,
      refreshOnUnauthorized,
      enabled: true,
      fetchImpl: fetchImpl as never,
    })

    await expect(client.capture(INPUT)).resolves.toBe('captured')
    expect(refreshOnUnauthorized).toHaveBeenCalledTimes(1)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    const second = fetchImpl.mock.calls[1]?.[1] as RequestInit
    expect(second.headers).toMatchObject({ authorization: 'Bearer fresh' })
  })

  it('logs a failed refresh and reports unavailable', async () => {
    const refreshOnUnauthorized = vi.fn(async () => {
      throw new Error('reIssueTokens: unauthorized')
    })
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 401 }))
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const client = new ApprovalPromptHistoryClient({
      baseUrl: 'http://control-api',
      getAccessToken: () => 'runtime-token',
      refreshOnUnauthorized,
      enabled: true,
      fetchImpl: fetchImpl as never,
    })

    await expect(client.capture(INPUT)).resolves.toBe('unavailable')
    expect(refreshOnUnauthorized).toHaveBeenCalledTimes(1)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(
      { err: 'reIssueTokens: unauthorized' },
      'approval prompt history refresh failed'
    )
    warn.mockRestore()
  })

  it('returns rejected when 403 persists after the one refresh', async () => {
    const refreshOnUnauthorized = vi.fn(async () => {})
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 403 }))
    const client = new ApprovalPromptHistoryClient({
      baseUrl: 'http://control-api',
      getAccessToken: () => 'runtime-token',
      refreshOnUnauthorized,
      enabled: true,
      fetchImpl: fetchImpl as never,
    })

    await expect(client.capture(INPUT)).resolves.toBe('rejected')
    expect(refreshOnUnauthorized).toHaveBeenCalledTimes(1)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('reports invalid enabled configuration as unavailable without sending', async () => {
    const fetchImpl = vi.fn()
    const client = new ApprovalPromptHistoryClient({
      baseUrl: 'http://control-api',
      getAccessToken: () => 'runtime-token',
      enabled: true,
      maxBytes: Number.NaN,
      fetchImpl: fetchImpl as never,
    })

    await expect(client.capture(INPUT)).resolves.toBe('unavailable')
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})
