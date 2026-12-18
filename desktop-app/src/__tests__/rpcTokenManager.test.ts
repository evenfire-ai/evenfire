import { afterEach, describe, expect, it, vi } from 'vitest'
import { AuthClient } from '../authClient.js'
import { RpcTokenManager } from '../rpcTokenManager.js'
import type { RpcTokenResult } from '../types.js'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => {
    resolve = done
  })
  return { promise, resolve }
}

const issuedToken = (token: string): RpcTokenResult => ({
  token,
  accessScope: 'team',
  teamId: 'team-a',
  scopes: ['host:activity:read'],
  hostRefs: ['chatllm'],
  expiresInSeconds: 300,
})

describe('RpcTokenManager', () => {
  it('does not cache a token whose request completed after the cache was cleared', async () => {
    const pending = deferred<RpcTokenResult>()
    const issueRpcToken = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(issuedToken('test-token-new'))
    const manager = new RpcTokenManager({ issueRpcToken } as unknown as AuthClient)

    const oldSessionRequest = manager.getOrIssue('old-session', ['host:activity:read'], ['chatllm'])
    manager.clear()
    pending.resolve(issuedToken('test-token-old'))
    await expect(oldSessionRequest).resolves.toMatchObject({ token: 'test-token-old' })

    expect(manager.getMetadata()).toEqual({ expiresAtMs: null, scopes: [], hostRefs: [] })
    await expect(
      manager.getOrIssue('new-session', ['host:activity:read'], ['chatllm'])
    ).resolves.toMatchObject({ token: 'test-token-new' })
    expect(issueRpcToken).toHaveBeenCalledTimes(2)
  })
})

/**
 * The real AuthClient against a stubbed token route that grants exactly the
 * requested scopes, so the cache sees what the issuer would return.
 */
function grantingTokenRoute() {
  const issued: Array<{ token: string; scopes: string[] }> = []
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { scopes: string[]; hostRefs?: string[] }
    const token = `synthetic-rpc-token-${issued.length + 1}`
    issued.push({ token, scopes: body.scopes })
    return new Response(
      JSON.stringify({
        token,
        accessScope: 'team',
        teamId: 'team-a',
        scopes: body.scopes,
        hostRefs: body.hostRefs ?? [],
        expiresInSeconds: 300,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  })
  vi.stubGlobal('fetch', fetchMock)
  return { issued, fetchMock }
}

describe('RpcTokenManager · a wake-capable token never serves a read that did not ask to wake', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each([
    [
      'the chat-less model list after a session read',
      ['host:session:read', 'host:wake:write'],
      ['host:session:read'],
    ],
    [
      'an activity read after an artifact read',
      ['host:activity:read', 'host:task:read', 'host:wake:write'],
      ['host:activity:read'],
    ],
  ] as const)(
    '%s gets its own token without the wake scope',
    async (_case, wakeScopes, readScopes) => {
      const { issued, fetchMock } = grantingTokenRoute()
      const manager = new RpcTokenManager(new AuthClient())

      const wakeCapable = await manager.getOrIssue(
        'synthetic-session',
        [...wakeScopes],
        ['chatllm']
      )
      const read = await manager.getOrIssue('synthetic-session', [...readScopes], ['chatllm'])

      expect(read.token).not.toBe(wakeCapable.token)
      expect(read.scopes).not.toContain('host:wake:write')
      expect(issued.find(entry => entry.token === read.token)?.scopes).toEqual(readScopes)
      expect(fetchMock).toHaveBeenCalledTimes(2)
    }
  )

  it('a token without the wake scope still serves a narrower read, and a wake request still reuses a wake-capable token', async () => {
    const { fetchMock } = grantingTokenRoute()
    const manager = new RpcTokenManager(new AuthClient())

    const wide = await manager.getOrIssue(
      'synthetic-session',
      ['host:activity:read', 'host:task:read'],
      ['chatllm']
    )
    await expect(
      manager.getOrIssue('synthetic-session', ['host:activity:read'], ['chatllm'])
    ).resolves.toMatchObject({ token: wide.token })

    const wake = await manager.getOrIssue(
      'synthetic-session',
      ['host:session:read', 'host:wake:write'],
      ['chatllm']
    )
    await expect(
      manager.getOrIssue('synthetic-session', ['host:session:read', 'host:wake:write'], ['chatllm'])
    ).resolves.toMatchObject({ token: wake.token })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
