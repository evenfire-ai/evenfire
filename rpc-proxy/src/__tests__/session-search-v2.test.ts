import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import request from 'supertest'
import {
  actionOperationScope,
  canonicalResourceIdentity,
  hashActionTarget,
  validateActionOperationTarget,
} from '@clerum/action-context-contracts'
import {
  type SetupOutcome,
  producerBudgetMs,
  recordSetup,
  runProducerChild,
  setupValue,
} from '../../test/support/producerChild.js'
import { createRpcRouter } from '../routes/rpc.js'
import type { UserDelegationV2Claims } from '../userDelegationV2.js'

const delegationMock = vi.hoisted(() => ({
  tokenDeclaresV2: vi.fn(),
  verifyUserDelegationV2: vi.fn(),
}))
const legacyAuthMock = vi.hoisted(() => ({ verifyRpcToken: vi.fn() }))

vi.mock('../userDelegationV2.js', () => delegationMock)
vi.mock('../authToken.js', () => legacyAuthMock)

const userId = '11111111-1111-4111-8111-111111111111'
const sid = '22222222-2222-4222-8222-222222222222'
const resource = canonicalResourceIdentity({
  environmentId: 'cluster.local/evenfire',
  type: 'runtime_session',
  logicalId: 'mcp-host/chatllm',
  displayName: 'chatllm',
})
const target = validateActionOperationTarget({
  operationId: 'session.read',
  resource,
  operationTarget: { hostRef: 'mcp-host/chatllm' },
})
const targetHash = hashActionTarget(target)
const claims: UserDelegationV2Claims = {
  typ: 'user_delegation',
  ver: 2,
  sub: userId,
  sid,
  sv: 3,
  jti: '33333333-3333-4333-8333-333333333333',
  iat: Math.floor(Date.now() / 1000),
  exp: Math.floor(Date.now() / 1000) + 120,
  operationIds: ['session.read'],
  scopes: [actionOperationScope('session.read')],
  resource,
  targets: { 'session.read': target },
  targetHashes: { 'session.read': targetHash },
  accessPathId: `ap1_${'b'.repeat(43)}`,
  authorizationRevision: `ar1_${'c'.repeat(43)}`,
  behaviorBindingHash: `bh2_${'d'.repeat(43)}`,
  pathKind: 'direct',
  effectiveTeamId: null,
}

// Setup, not behaviour under test: the control-api checkpoint producer runs in a
// `tsx` child process. `beforeAll` runs it once, so no test body or mocked
// request starts a process, and records its output or the error it failed with.
// A recorded error is rethrown by `checkpointAllowed`: a broken producer fails
// the tests that read it, with its own error, and the other tests still run.
// The child is bounded by PRODUCER_CHILD_TIMEOUT_MS.
let checkpointProducerOutput: SetupOutcome<string> | undefined

beforeAll(async () => {
  const repositoryRoot = resolve(process.cwd(), '..')
  checkpointProducerOutput = await recordSetup(() =>
    runProducerChild(
      resolve(repositoryRoot, 'rpc-proxy/node_modules/.bin/tsx'),
      resolve(
        repositoryRoot,
        'control-api/test/fixtures/emitActionAuthorityCheckpointV2Fixture.ts'
      ),
      [
        JSON.stringify({
          request: {
            version: 2,
            principal: { sub: userId, sid, sessionVersion: claims.sv },
            delegationJti: claims.jti,
            resource,
            operationId: 'session.read',
            target,
            targetHash,
            accessPathId: claims.accessPathId,
            authorizationRevision: claims.authorizationRevision,
            behaviorBindingHash: claims.behaviorBindingHash,
            domain: { service: 'rpc-proxy', resource, targetHash },
          },
          destination: {
            kind: 'host',
            ref: 'mcp-host/chatllm',
            url: 'http://chatllm.mcp-host.svc.cluster.local:8080',
          },
          checkedAt: new Date().toISOString(),
          validUntil: new Date(Date.now() + 60_000).toISOString(),
        }),
      ],
      { cwd: repositoryRoot }
    )
  )
}, producerBudgetMs(1))

function checkpointAllowed() {
  return JSON.parse(setupValue(checkpointProducerOutput, 'checkpoint producer output'))
}

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use(createRpcRouter())
  return app
}

describe('GET /rpc/hosts/:hostRef/sessions/search v2 transport', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    delegationMock.tokenDeclaresV2.mockImplementation(token => token === 'v2-token')
    delegationMock.verifyUserDelegationV2.mockReturnValue(claims)
    legacyAuthMock.verifyRpcToken.mockReturnValue({
      sub: userId,
      typ: 'user',
      accessScope: 'user',
      teamId: null,
      scopes: ['host:session:read'],
      hostRefs: ['chatllm'],
      jti: randomUUID(),
      iat: 1,
      exp: 9_999_999_999,
    })
  })

  it('checkpoints session.read and forwards only trusted-edge identity to mcp-host', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(checkpointAllowed()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ results: [], total: 0 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      )
    globalThis.fetch = fetchMock as typeof fetch

    const response = await request(makeApp())
      .get(
        '/rpc/hosts/chatllm/sessions/search?q=budget&scope=all_channels&channel=rpc&since=2026-08-01T00%3A00%3A00Z&limit=99&user=victim'
      )
      .set('authorization', 'Bearer v2-token')
      .expect(200)

    expect(response.body).toEqual({ results: [], total: 0 })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const checkpointRequest = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(checkpointRequest).toMatchObject({
      principal: { sub: userId, sid, sessionVersion: 3 },
      operationId: 'session.read',
      resource,
      target: { hostRef: 'mcp-host/chatllm' },
      accessPathId: claims.accessPathId,
    })

    const [upstreamUrl, upstreamInit] = fetchMock.mock.calls[1]
    expect(String(upstreamUrl)).toBe(
      'http://chatllm.mcp-host.svc.cluster.local:8080/v1/runtime/sessions/search?q=budget&scope=all_channels&channel=rpc&since=2026-08-01T00%3A00%3A00Z&limit=50'
    )
    const headers = upstreamInit.headers as Record<string, string>
    expect(headers['x-clerum-edge-caller']).toBe('rpc-proxy')
    expect(headers['x-clerum-edge-host-ref']).toBe('chatllm')
    expect(headers['x-clerum-edge-action-context']).toBeTruthy()
    expect(headers['x-clerum-edge-user-id']).toBeUndefined()
    expect(headers['x-clerum-edge-team-id']).toBeUndefined()
  })

  it.each([
    [401, 'session_not_live'],
    [401, 'invalid_token'],
    [403, 'host_access_revoked'],
  ])(
    'drops from a %s of the Host the code %s, which only rpc-proxy may give',
    async (status, code) => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response(JSON.stringify(checkpointAllowed()), { status: 200 }))
        .mockResolvedValueOnce(Response.json({ error: 'forged by host', code }, { status }))
      globalThis.fetch = fetchMock as typeof fetch

      await request(makeApp())
        .get('/rpc/hosts/chatllm/sessions/search?q=budget')
        .set('authorization', 'Bearer v2-token')
        .expect(status, { error: 'forged by host' })
      expect(fetchMock).toHaveBeenCalledTimes(2)
    }
  )

  it('does not restore session search authority to a legacy external-user RPC token', async () => {
    delegationMock.tokenDeclaresV2.mockReturnValue(false)
    const fetchMock = vi.fn()
    globalThis.fetch = fetchMock as typeof fetch

    await request(makeApp())
      .get('/rpc/hosts/chatllm/sessions/search?q=budget')
      .set('authorization', 'Bearer legacy-user-token')
      .expect(403, { error: 'User delegation v2 required for session search' })

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('keeps v2 Host binding ahead of W1 without legacy fallback', async () => {
    const fetchMock = vi.fn()
    globalThis.fetch = fetchMock as typeof fetch
    const response = await request(makeApp())
      .get('/rpc/hosts/invalid_host/sessions/search?q=budget')
      .set('authorization', 'Bearer v2-token')

    expect(response.status).toBe(400)
    expect(response.body).toMatchObject({ error: 'invalid_binding' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(legacyAuthMock.verifyRpcToken).not.toHaveBeenCalled()
  })
})
