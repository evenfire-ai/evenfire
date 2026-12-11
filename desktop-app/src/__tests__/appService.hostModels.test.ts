import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppService } from '../appService.js'

vi.mock('../chatStoreBinding.js', () => ({
  bindChatStoreForUser: vi.fn(),
  getChatStore: vi.fn(),
  unbindChatStore: vi.fn(),
}))

/**
 * Wires an AppService with `issueRpcTokenForHostRefs` stubbed so the tests can
 * assert the exact scope set each model-selector method requests (R2 §3.4/§8.2),
 * without touching team resolution or the real RPC token manager. Mirrors the
 * canonical `getContextBreakdown` chain.
 */
function modelService() {
  const issueRpcTokenForHostRefs = vi
    .fn()
    .mockResolvedValue({ token: 'rpc-token', scopes: [], hostRefs: [] })
  const rpcClient = {
    getHostModels: vi.fn(),
    setHostModel: vi.fn(),
  }
  const service = new AppService() as any
  service.issueRpcTokenForHostRefs = issueRpcTokenForHostRefs
  service.rpcClient = rpcClient
  return { service, issueRpcTokenForHostRefs, rpcClient }
}

describe('AppService.getHostModels', () => {
  it('issues a host:session:read token and forwards hostRef+chatId', async () => {
    const { service, issueRpcTokenForHostRefs, rpcClient } = modelService()
    const payload = {
      provider: 'claude',
      hostDefault: 'claude-opus-4-8',
      sessionModel: 'claude-haiku-4-5',
      degraded: false,
      models: [{ name: 'claude-opus-4-8' }, { name: 'claude-haiku-4-5' }],
    }
    rpcClient.getHostModels.mockResolvedValue(payload)

    const result = await service.getHostModels('chatllm', 'chat-1')

    expect(result).toEqual(payload)
    // Reading the list reuses the session-read scope — NOT the write scope — and
    // (issue #791) additionally requests host:wake:write so loading the list can
    // wake a suspended stateless Host.
    expect(issueRpcTokenForHostRefs).toHaveBeenCalledWith(
      ['host:session:read', 'host:wake:write'],
      ['chatllm']
    )
    expect(rpcClient.getHostModels).toHaveBeenCalledWith('rpc-token', 'chatllm', 'chat-1')
  })

  it('defaults hostRefs to the target host but honors an explicit set', async () => {
    const { service, issueRpcTokenForHostRefs, rpcClient } = modelService()
    rpcClient.getHostModels.mockResolvedValue(null)

    await service.getHostModels('chatllm', 'chat-1', ['chatllm', 'other-host'])

    expect(issueRpcTokenForHostRefs).toHaveBeenCalledWith(
      ['host:session:read', 'host:wake:write'],
      ['chatllm', 'other-host']
    )
  })

  it('propagates the null the client returns for a host without the endpoint', async () => {
    const { service, rpcClient } = modelService()
    rpcClient.getHostModels.mockResolvedValue(null)
    await expect(service.getHostModels('chatllm', 'chat-1')).resolves.toBeNull()
  })

  it('swallows a runtime missing-token 401 to null so the selector hides', async () => {
    const { service, rpcClient } = modelService()
    rpcClient.getHostModels.mockRejectedValue(
      new Error('Get host models failed (401): missing token')
    )
    await expect(service.getHostModels('chatllm', 'chat-1')).resolves.toBeNull()
  })

  it('rethrows a genuine error', async () => {
    const { service, rpcClient } = modelService()
    rpcClient.getHostModels.mockRejectedValue(new Error('Get host models failed (500): boom'))
    await expect(service.getHostModels('chatllm', 'chat-1')).rejects.toThrow('500')
  })

  it('requires hostRef but treats chatId as optional (host-level list)', async () => {
    const { service, issueRpcTokenForHostRefs } = modelService()
    await expect(service.getHostModels('', 'chat-1')).rejects.toThrow('hostRef is required')
    expect(issueRpcTokenForHostRefs).not.toHaveBeenCalled()
  })

  it('allows an absent chatId and forwards an empty chatId to the client (new-chat composer)', async () => {
    // R2 new-chat composer: the model LIST is host-level, so a brand-new chat with
    // no id still resolves the list. The empty chatId flows through; the client
    // omits the `?chatId=` query so the server returns `sessionModel: null`.
    // The composer reads it on mount and on every window focus, which are not
    // gestures that may wake the host: the token carries no wake scope.
    const { service, issueRpcTokenForHostRefs, rpcClient } = modelService()
    rpcClient.getHostModels.mockResolvedValue({
      provider: 'claude',
      hostDefault: 'claude-opus-4-8',
      sessionModel: null,
      degraded: false,
      models: [{ name: 'claude-opus-4-8' }],
    })

    const result = await service.getHostModels('chatllm', '')

    expect(result?.sessionModel).toBeNull()
    expect(issueRpcTokenForHostRefs).toHaveBeenCalledWith(['host:session:read'], ['chatllm'])
    expect(rpcClient.getHostModels).toHaveBeenCalledWith('rpc-token', 'chatllm', '')
  })
})

describe('AppService.setHostModel', () => {
  it.each([undefined, 7])(
    'forwards the selection and its optional revision %s under the existing scope',
    async revision => {
      const { service, issueRpcTokenForHostRefs, rpcClient } = modelService()
      rpcClient.setHostModel.mockResolvedValue({
        effective: 'next-task',
        provider: 'claude',
        model: 'claude-haiku-4-5',
      })

      const result = await service.setHostModel(
        'chatllm',
        'chat-1',
        'claude-haiku-4-5',
        undefined,
        revision
      )

      expect(result.effective).toBe('next-task')
      // The write path is gated by the dedicated write scope (§8.2) and (issue
      // #791) additionally requests host:wake:write so a model swap can wake a
      // suspended stateless Host.
      expect(issueRpcTokenForHostRefs).toHaveBeenCalledWith(
        ['host:model:write', 'host:wake:write'],
        ['chatllm']
      )
      expect(rpcClient.setHostModel).toHaveBeenCalledWith(
        'rpc-token',
        'chatllm',
        'chat-1',
        'claude-haiku-4-5',
        revision
      )
    }
  )

  it('propagates a model_not_allowed rejection unchanged (no swallow)', async () => {
    const { service, rpcClient } = modelService()
    rpcClient.setHostModel.mockRejectedValue(
      new Error('Set host model rejected (model_not_allowed)')
    )
    await expect(service.setHostModel('chatllm', 'chat-1', 'banned')).rejects.toThrow(
      'model_not_allowed'
    )
  })

  it('requires hostRef, chatId, and model', async () => {
    const { service, issueRpcTokenForHostRefs } = modelService()
    await expect(service.setHostModel('', 'chat-1', 'm')).rejects.toThrow(
      'hostRef, chatId, and model are required'
    )
    await expect(service.setHostModel('chatllm', '', 'm')).rejects.toThrow(
      'hostRef, chatId, and model are required'
    )
    await expect(service.setHostModel('chatllm', 'chat-1', '')).rejects.toThrow(
      'hostRef, chatId, and model are required'
    )
    expect(issueRpcTokenForHostRefs).not.toHaveBeenCalled()
  })
})

describe('AppService.getHostModels without a chat · the token that reaches /models', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('never carries host:wake:write, even right after a wake-capable session read of the same host', async () => {
    // The real RpcTokenManager and AuthClient; only the team plumbing and the
    // token route (which grants exactly the requested scopes) are stubbed.
    const scopesByToken = new Map<string, string[]>()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          scopes: string[]
          hostRefs?: string[]
        }
        const token = `synthetic-rpc-token-${scopesByToken.size + 1}`
        scopesByToken.set(token, body.scopes)
        return new Response(
          JSON.stringify({
            token,
            accessScope: 'team',
            teamId: null,
            scopes: body.scopes,
            hostRefs: body.hostRefs ?? [],
            expiresInSeconds: 300,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      })
    )
    const service = new AppService() as any
    service.resolveTeamForHostRefs = vi.fn().mockResolvedValue(null)
    service.runWithTeamContext = (_teamId: unknown, operation: (token: string) => unknown) =>
      operation('synthetic-session-token')
    service.rpcClient = {
      listSessions: vi.fn().mockResolvedValue({ sessions: [], hasMore: false }),
      getHostModels: vi.fn().mockResolvedValue(null),
    }

    await service.listSessions('chatllm')
    await service.getHostModels('chatllm', '')

    const [[listToken]] = service.rpcClient.listSessions.mock.calls
    const [[modelsToken]] = service.rpcClient.getHostModels.mock.calls
    expect(scopesByToken.get(listToken)).toContain('host:wake:write')
    expect(scopesByToken.get(modelsToken)).toEqual(['host:session:read'])
  })
})
