import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import jwt from 'jsonwebtoken'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import request from 'supertest'
import {
  HOST_EDGE_ASSERTION_AUDIENCE,
  HOST_EDGE_ASSERTION_CLAIM_TYPE,
  HOST_EDGE_ASSERTION_JWT_TYPE,
} from '@clerum/action-context-contracts'
import { config } from '../config.js'
import { apiErrorHandler } from '../errorHandler.js'
import { createRpcRouter } from '../routes/rpc.js'
import { createRpcHostActivityStreamRouter } from '../routes/rpcHostActivityStream.js'
import { createRpcHostProgressStreamRouter } from '../routes/rpcHostProgressStream.js'
import { createRpcHostStatusStreamRouter } from '../routes/rpcHostStatusStream.js'
import { hostAccessDenialCodeForReason } from '../services/hostAccessDenial.js'

// PR #849 R1-M6 producer side (also R1-L7 on the rpc-proxy side).
//
// rpc-proxy's OWN Host-authorization 403 carries `code`
// (`host_access_revoked` | `host_access_denied`) at every site. Only the JWT
// verifier is mocked: the real routers, the real mcpProxyService and the real
// controlApiRestService run, and the only stubbed boundary is `fetch`. That
// makes the control-api reason -> code mapping observable end to end and lets a
// passthrough mcp-host 403 prove it is NOT rewritten.

const authTokenMock = vi.hoisted(() => ({ verifyRpcToken: vi.fn() }))
vi.mock('../authToken.js', () => authTokenMock)

const DENIED_ERROR = 'Forbidden: user cannot access this host'

// control-api reports why it denied Host access in this response header; its 403
// body is always exactly {"error":"Forbidden"}. Pinned literally so the test
// fails if rpc-proxy and control-api ever disagree on the name.
const REASON_HEADER = 'x-host-access-denial-reason'
const CONTROL_API_403_BODY = { error: 'Forbidden' }

const CLAIMS = {
  sub: 'user-uuid-123',
  typ: 'user' as const,
  accessScope: 'team' as const,
  teamId: 'team-1',
  scopes: [
    'host:message:invoke',
    'host:wake:write',
    'host:approval:write',
    'host:session:read',
    'host:session:write',
    'host:model:write',
    'host:task:read',
    'host:activity:read',
    'host:status:read',
    'host:health:read',
  ],
  hostRefs: ['chatllm'],
  jti: 'j1',
  iat: 1,
  exp: 9999999999,
}

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use(createRpcHostStatusStreamRouter())
  app.use(createRpcHostActivityStreamRouter())
  app.use(createRpcHostProgressStreamRouter())
  app.use(createRpcRouter())
  app.use(apiErrorHandler)
  return app
}

type ControlApiAnswer = { status: number; body?: unknown; headers?: Record<string, string> }
type ControlApiRequest = { url: string; init?: RequestInit }
const originalFetch = globalThis.fetch
let controlApiAnswer: ControlApiAnswer
let controlApiCalls: string[]
let controlApiRequests: ControlApiRequest[]
let hostCalls: string[]
let hostAnswer: { status: number; body: string }

beforeEach(() => {
  vi.clearAllMocks()
  authTokenMock.verifyRpcToken.mockReturnValue({ ...CLAIMS })
  controlApiCalls = []
  controlApiRequests = []
  hostCalls = []
  hostAnswer = { status: 200, body: '{}' }
  controlApiAnswer = {
    status: 403,
    body: CONTROL_API_403_BODY,
    headers: { [REASON_HEADER]: 'directory_grant_missing' },
  }
  globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/rpc/access/users/')) {
      controlApiCalls.push(url)
      controlApiRequests.push({ url, init })
      return new Response(
        controlApiAnswer.body === undefined ? null : JSON.stringify(controlApiAnswer.body),
        {
          status: controlApiAnswer.status,
          headers: { 'content-type': 'application/json', ...controlApiAnswer.headers },
        }
      )
    }
    hostCalls.push(url)
    if (hostAnswer.status === 200 && hostAnswer.body === '{}') {
      // Minimal route-shaped success payloads so the liveness witnesses exercise
      // the same rail the route would use in production. Explicit hostAnswer
      // overrides in a test always win.
      if (url.endsWith('/v1/runtime/status')) {
        return new Response(JSON.stringify({ agent: { state: 'running' }, queue: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith('/rpc/hosts/chatllm/wake')) {
        return new Response(JSON.stringify({ status: 'active' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
    }
    return new Response(hostAnswer.body, {
      status: hostAnswer.status,
      headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof fetch
})

afterEach(() => {
  globalThis.fetch = originalFetch
})

type RouteCase = {
  label: string
  method: 'get' | 'post' | 'patch'
  path: string
  body?: Record<string, unknown>
}

// Every rpc-proxy route that resolves a Host and answers its own authorization
// 403: the 16 in rpc.ts plus the three streams.
const DENYING_ROUTES: RouteCase[] = [
  {
    label: 'messages',
    method: 'post',
    path: '/rpc/hosts/chatllm/messages',
    body: { content: 'hi' },
  },
  { label: 'wake', method: 'post', path: '/rpc/hosts/chatllm/wake' },
  {
    label: 'approve',
    method: 'post',
    path: '/rpc/hosts/chatllm/approvals/approve',
    body: { toolCallId: 'tc-1' },
  },
  {
    label: 'deny',
    method: 'post',
    path: '/rpc/hosts/chatllm/approvals/deny',
    body: { toolCallId: 'tc-1' },
  },
  { label: 'sessions', method: 'get', path: '/rpc/hosts/chatllm/sessions' },
  {
    label: 'session messages',
    method: 'get',
    path: '/rpc/hosts/chatllm/sessions/agent-a/chat-1/messages',
  },
  {
    label: 'context breakdown',
    method: 'get',
    path: '/rpc/hosts/chatllm/sessions/agent-a/chat-1/context-breakdown',
  },
  {
    label: 'session rename',
    method: 'patch',
    path: '/rpc/hosts/chatllm/sessions/agent-a/chat-1/name',
    body: { title: 'renamed' },
  },
  {
    label: 'session approval mode',
    method: 'patch',
    path: '/rpc/hosts/chatllm/sessions/agent-a/chat-1/approval-mode',
    body: { mode: 'auto' },
  },
  { label: 'models', method: 'get', path: '/rpc/hosts/chatllm/models' },
  {
    label: 'set model',
    method: 'post',
    path: '/rpc/hosts/chatllm/model',
    body: { chatId: 'c1', model: 'claude-haiku-4-5' },
  },
  { label: 'artifacts list', method: 'get', path: '/rpc/hosts/chatllm/artifacts' },
  {
    label: 'artifact download',
    method: 'get',
    path: '/rpc/hosts/chatllm/artifacts/report.pdf/download',
  },
  { label: 'activity', method: 'get', path: '/rpc/hosts/chatllm/activity' },
  { label: 'status', method: 'get', path: '/rpc/hosts/chatllm/status' },
  { label: 'health', method: 'get', path: '/rpc/hosts/chatllm/health' },
  { label: 'status stream', method: 'get', path: '/rpc/hosts/chatllm/status/stream' },
  { label: 'activity stream', method: 'get', path: '/rpc/hosts/chatllm/activity/stream' },
  {
    label: 'progress stream',
    method: 'get',
    path: '/rpc/hosts/chatllm/tasks/task-1/progress/stream',
  },
]

function send(route: RouteCase) {
  const pending = request(makeApp())[route.method](route.path).set('authorization', 'Bearer tok')
  return route.body ? pending.send(route.body) : pending
}

// The status stream reads the assertion's `exp` before each poll, so the
// authorized connection carries an assertion signed the way control-api signs it
// (RS256, the assertion JWT type, the Host runtime audience), `exp` 300 s ahead.
const EDGE_KEYS = generateKeyPairSync('rsa', { modulusLength: 2048 })
const NOW_SECONDS = Math.floor(Date.now() / 1000)
const SIGNED_EDGE_ASSERTION = jwt.sign(
  {
    typ: HOST_EDGE_ASSERTION_CLAIM_TYPE,
    v: 1,
    iss: 'control-api',
    sub: CLAIMS.sub,
    host: `${config.hostNamespace}/chatllm`,
    jti: randomUUID(),
    iat: NOW_SECONDS,
    exp: NOW_SECONDS + 300,
    teamId: CLAIMS.teamId,
    scopes: CLAIMS.scopes,
  },
  EDGE_KEYS.privateKey,
  {
    algorithm: 'RS256',
    audience: HOST_EDGE_ASSERTION_AUDIENCE,
    header: { alg: 'RS256', typ: HOST_EDGE_ASSERTION_JWT_TYPE },
  }
)

const CONTROL_API_CONNECTION = {
  userId: CLAIMS.sub,
  hostRef: 'chatllm',
  url: 'http://chatllm.mcp-host.svc.cluster.local:8080',
  bindingStatus: 'recorded',
  edgeAssertion: SIGNED_EDGE_ASSERTION,
}

/**
 * Liveness witness for the negative `hostCalls` assertions: run the same route
 * with a successful control-api authorization and prove it reaches its Host
 * rail. A long-lived SSE route never completes, so its response is aborted once
 * the Host call is observable.
 */
async function proveAuthorizedForwarding(route: RouteCase): Promise<void> {
  controlApiAnswer = { status: 200, body: CONTROL_API_CONNECTION }
  const pending = send(route)
  let settled = false
  const completion = pending.then(
    () => {
      settled = true
    },
    () => {
      settled = true
    }
  )
  const deadline = Date.now() + 2_000
  while (!settled && hostCalls.length === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  if (!settled) pending.abort()
  await completion
}

describe('host authorization 403 carries a machine-readable code at every site', () => {
  it.each(DENYING_ROUTES)(
    '$label: membership/grant revocation -> host_access_revoked',
    async route => {
      const res = await send(route)

      // Witness: the request reached control-api and no host was contacted.
      expect(controlApiCalls).toHaveLength(1)
      expect(hostCalls).toEqual([])
      expect(res.status).toBe(403)
      expect(res.body).toEqual({ error: DENIED_ERROR, code: 'host_access_revoked' })
    }
  )

  it.each(DENYING_ROUTES)(
    '$label: an unbound control-api 404 -> host_access_denied',
    async route => {
      await proveAuthorizedForwarding(route)
      // Witness: an authorized request reached control-api and the route then
      // contacted its Host rail, so both counters are live before the refusal.
      expect(controlApiCalls).toHaveLength(1)
      expect(hostCalls).toHaveLength(1)

      controlApiAnswer = { status: 404, body: { error: 'not found' } }

      const res = await send(route)

      // Witness: the refused request still reached control-api (authorization
      // ran) and contacted no Host rail.
      expect(controlApiCalls).toHaveLength(2)
      expect(hostCalls).toHaveLength(1)
      expect(res.status).toBe(403)
      expect(res.body).toEqual({ error: DENIED_ERROR, code: 'host_access_denied' })
    }
  )

  it('messages: a real 403 denial stays host_access_denied', async () => {
    // Witness for the 404 test above: a coded 403 is still mapped on the same
    // route, so the 404 denial is not a blanket replacement of every refusal.
    const messages = DENYING_ROUTES.find(route => route.label === 'messages')!
    await proveAuthorizedForwarding(messages)
    expect(controlApiCalls).toHaveLength(1)
    expect(hostCalls).toHaveLength(1)

    controlApiAnswer = {
      status: 403,
      body: CONTROL_API_403_BODY,
      headers: { [REASON_HEADER]: 'host_disabled' },
    }

    const res = await send(messages)

    // The refused request still reached control-api and did not forward.
    expect(controlApiCalls).toHaveLength(2)
    expect(hostCalls).toHaveLength(1)
    expect(res.status).toBe(403)
    expect(res.body).toEqual({ error: DENIED_ERROR, code: 'host_access_denied' })
  })

  it('messages: a threaded send posts the binding to the parent path, and a 404 is an unavailable authority', async () => {
    const threaded: RouteCase = {
      label: 'messages with threadId',
      method: 'post',
      path: '/rpc/hosts/chatllm/messages',
      body: { content: 'hi', threadId: 'thread-1' },
    }
    await proveAuthorizedForwarding(threaded)
    expect(controlApiCalls).toHaveLength(1)
    expect(hostCalls).toHaveLength(1)

    // The threaded send is the direct-run-bound production shape: it POSTs
    // the derived binding to the parent Host path before forwarding.
    expect(String(controlApiRequests[0]!.url)).toMatch(/\/mcp-hosts\/chatllm$/)
    expect(controlApiRequests[0]!.init?.method).toBe('POST')
    expect(JSON.parse(String(controlApiRequests[0]!.init?.body))).toMatchObject({
      runId: expect.any(String),
      sessionId: 'thread-1',
      origin: 'direct_chat',
    })

    controlApiAnswer = { status: 404, body: { error: 'not found' } }

    const res = await send(threaded)

    expect(controlApiCalls).toHaveLength(2)
    expect(hostCalls).toHaveLength(1)
    expect(res.status).toBe(503)
    expect(res.body).toEqual({ error: 'authority_unavailable' })
  })

  // These two answer their own 404 (rather than a coded 403) on a Host denial,
  // so they live outside DENYING_ROUTES. An unbound control-api 404 is that
  // denial, not an upstream failure.
  it.each([
    {
      label: 'task result',
      method: 'get' as const,
      path: '/rpc/hosts/chatllm/tasks/task-1/result',
    },
    {
      label: 'task cancel',
      method: 'post' as const,
      path: '/rpc/hosts/chatllm/tasks/task-1/cancel',
    },
  ])('$label: an unbound control-api 404 stays Host-not-accessible', async route => {
    await proveAuthorizedForwarding(route)
    expect(controlApiCalls).toHaveLength(1)
    expect(hostCalls).toHaveLength(1)

    controlApiAnswer = { status: 404, body: { error: 'not found' } }

    const res = await send(route)

    expect(controlApiCalls).toHaveLength(2)
    expect(hostCalls).toHaveLength(1)
    expect(res.status).toBe(404)
    expect(res.body).toEqual({ error: 'Host not found or not accessible' })
  })
})

describe('R3-L8 hostAccessDenialCodeForReason', () => {
  it('subject_mismatch is a denial; a removed grant is a revocation', () => {
    // Positive control: the revoked set is live.
    expect(hostAccessDenialCodeForReason('directory_grant_missing')).toBe('host_access_revoked')
    expect(hostAccessDenialCodeForReason('subject_mismatch')).toBe('host_access_denied')
  })
})

describe('control-api 403 reason -> code mapping', () => {
  const status = DENYING_ROUTES.find(route => route.label === 'status')!

  it.each([
    ['directory_grant_missing', 'host_access_revoked'],
    // Not a reason control-api sends: the user may still enter through another team.
    ['team_membership_missing', 'host_access_denied'],
    // R3-L8: the route's userId is the token's own sub, so a mismatch is a
    // request-shape error, not a removed grant.
    ['subject_mismatch', 'host_access_denied'],
    ['host_disabled', 'host_access_denied'],
    ['host_missing', 'host_access_denied'],
    ['host_claim_missing', 'host_access_denied'],
    ['a_reason_added_later', 'host_access_denied'],
  ])('reason %s -> %s', async (reason, code) => {
    controlApiAnswer = {
      status: 403,
      body: CONTROL_API_403_BODY,
      headers: { [REASON_HEADER]: reason },
    }

    const res = await send(status)

    expect(controlApiCalls).toHaveLength(1)
    expect(res.status).toBe(403)
    expect(res.body).toEqual({ error: DENIED_ERROR, code })
  })

  it.each([
    ['the header is absent', {}],
    ['the header is empty', { [REASON_HEADER]: '' }],
  ])(
    '%s -> host_access_denied (an unreadable reason never proves revocation)',
    async (_l, headers) => {
      controlApiAnswer = { status: 403, body: CONTROL_API_403_BODY, headers }

      const res = await send(status)

      expect(controlApiCalls).toHaveLength(1)
      expect(res.body).toEqual({ error: DENIED_ERROR, code: 'host_access_denied' })
    }
  )

  // Only reasons that map to host_access_revoked as a header give this test
  // power: a denied-anyway reason would pass even if the body were read.
  it('a legacy body-only revoking reason (no header) is ignored -> host_access_denied', async () => {
    // Proves the 403 body is never read: the same reason that maps to
    // host_access_revoked when sent as the header must not count from the body.
    controlApiAnswer = {
      status: 403,
      body: { error: 'Forbidden', reason: 'directory_grant_missing' },
      headers: {},
    }

    const res = await send(status)

    expect(controlApiCalls).toHaveLength(1)
    expect(res.status).toBe(403)
    expect(res.body).toEqual({ error: DENIED_ERROR, code: 'host_access_denied' })
  })
})

describe('passthrough and non-authorization responses are left untouched', () => {
  beforeEach(() => {
    controlApiAnswer = {
      status: 200,
      body: {
        userId: CLAIMS.sub,
        hostRef: 'chatllm',
        url: 'http://chatllm.mcp-host.svc.cluster.local:8080',
        edgeAssertion: 'edge-assertion-fixture',
      },
    }
  })

  it('an mcp-host 403 body is relayed verbatim, without a `code`', async () => {
    hostAnswer = { status: 403, body: JSON.stringify({ error: 'Forbidden by mcp-host policy' }) }

    const res = await send(DENYING_ROUTES.find(route => route.label === 'approve')!)

    // Witness: the host was contacted, so this 403 is the host's, not ours.
    expect(controlApiCalls).toHaveLength(1)
    expect(hostCalls).toHaveLength(1)
    expect(res.status).toBe(403)
    expect(JSON.parse(res.text)).toEqual({ error: 'Forbidden by mcp-host policy' })
    expect(res.text).not.toContain('"code"')
  })

  it('an mcp-host 403 on the artifact download is relayed verbatim, without a `code`', async () => {
    hostAnswer = { status: 403, body: JSON.stringify({ error: 'artifact not readable' }) }

    const res = await send(DENYING_ROUTES.find(route => route.label === 'artifact download')!)

    expect(hostCalls).toHaveLength(1)
    expect(res.status).toBe(403)
    expect(JSON.parse(res.text)).toEqual({ error: 'artifact not readable' })
  })

  it('an mcp-host 403 text body naming a reserved code is relayed verbatim', async () => {
    hostAnswer = { status: 403, body: 'host_access_revoked' }

    const res = await send(DENYING_ROUTES.find(route => route.label === 'approve')!)

    expect(hostCalls).toHaveLength(1)
    expect(res.status).toBe(403)
    expect(res.text).toBe('host_access_revoked')
  })

  it('a non-403 mcp-host body is relayed verbatim even when it carries a reserved code', async () => {
    const body = JSON.stringify({ ok: true, code: 'host_access_revoked' })
    hostAnswer = { status: 200, body }

    const res = await send(DENYING_ROUTES.find(route => route.label === 'approve')!)

    expect(hostCalls).toHaveLength(1)
    expect(res.status).toBe(200)
    expect(res.text).toBe(body)
  })

  it('control-api 401 is not a Host denial and gets no `code`', async () => {
    controlApiAnswer = { status: 401, body: { error: 'token rejected' } }
    authTokenMock.verifyRpcToken.mockReturnValue({ ...CLAIMS })

    const res = await send(DENYING_ROUTES.find(route => route.label === 'status')!)

    expect(controlApiCalls).toHaveLength(1)
    expect(res.body).not.toHaveProperty('code')
  })
})

// PR #849 ADV-SEC-1. Desktop reads the `code` of any 403 JSON body as
// rpc-proxy's own verdict, so an mcp-host 403 carrying a reserved code would
// forge a confirmed revocation (or denial). Every route that relays an mcp-host
// body must drop that field while keeping the status and the other fields.
describe('an mcp-host 401 or 403 never reaches the client with a reserved code', () => {
  type PassthroughCase = RouteCase & {
    /** The mcp-host path the route forwards to (witness the host was called). */
    hostPath: string
    /** A route that answers rpc-proxy's own 403 (cancel answers its own denial as 404). */
    ownDenial?: RouteCase
  }

  const byLabel = (label: string) => DENYING_ROUTES.find(route => route.label === label)!

  // Every site in rpc.ts that relays an mcp-host response body.
  const PASSTHROUGH_ROUTES: PassthroughCase[] = [
    { ...byLabel('approve'), hostPath: '/v1/runtime/approvals/approve' },
    { ...byLabel('deny'), hostPath: '/v1/runtime/approvals/deny' },
    { ...byLabel('sessions'), hostPath: '/v1/runtime/sessions' },
    {
      ...byLabel('session messages'),
      hostPath: '/v1/runtime/sessions/agent-a/chat-1/messages',
    },
    {
      ...byLabel('context breakdown'),
      hostPath: '/v1/runtime/sessions/agent-a/chat-1/context-breakdown',
    },
    { ...byLabel('session rename'), hostPath: '/v1/runtime/sessions/agent-a/chat-1/name' },
    {
      ...byLabel('session approval mode'),
      hostPath: '/v1/runtime/sessions/agent-a/chat-1/approval-mode',
    },
    { ...byLabel('models'), hostPath: '/v1/runtime/models' },
    { ...byLabel('set model'), hostPath: '/v1/runtime/model' },
    {
      label: 'task cancel',
      method: 'post',
      path: '/rpc/hosts/chatllm/tasks/task-1/cancel',
      hostPath: '/v1/runtime/tasks/task-1/cancel',
      ownDenial: byLabel('approve'),
    },
    { ...byLabel('artifacts list'), hostPath: '/v1/runtime/artifacts' },
    {
      ...byLabel('artifact download'),
      hostPath: '/v1/runtime/artifacts/report.pdf/download',
    },
  ]

  // control-api reasons that make rpc-proxy itself emit each reserved code.
  const OWN_DENIAL_REASON = {
    host_access_revoked: 'directory_grant_missing',
    host_access_denied: 'host_disabled',
  } as const

  const cases = PASSTHROUGH_ROUTES.flatMap(route =>
    (['host_access_revoked', 'host_access_denied'] as const).map(code => ({ ...route, code }))
  )

  it.each(cases)('$label: an upstream 403 with code=$code loses the code', async route => {
    controlApiAnswer = {
      status: 200,
      body: {
        userId: CLAIMS.sub,
        hostRef: 'chatllm',
        url: 'http://chatllm.mcp-host.svc.cluster.local:8080',
        edgeAssertion: 'edge-assertion-fixture',
      },
    }
    hostAnswer = {
      status: 403,
      body: JSON.stringify({ error: 'forged by host', code: route.code, detail: 'kept' }),
    }

    const forged = await send(route)

    // Witness: control-api authorized the call and the host answered this 403.
    expect(controlApiCalls).toHaveLength(1)
    expect(hostCalls).toHaveLength(1)
    expect(new URL(hostCalls[0]!).pathname).toBe(route.hostPath)
    expect(forged.status).toBe(403)
    expect(JSON.parse(forged.text)).toEqual({ error: 'forged by host', detail: 'kept' })

    // Witness: rpc-proxy's own denial still carries the same reserved code.
    controlApiAnswer = {
      status: 403,
      body: CONTROL_API_403_BODY,
      headers: { [REASON_HEADER]: OWN_DENIAL_REASON[route.code] },
    }
    const own = await send(route.ownDenial ?? route)

    expect(controlApiCalls).toHaveLength(2)
    expect(hostCalls).toHaveLength(1)
    expect(own.status).toBe(403)
    expect(own.body).toEqual({ error: DENIED_ERROR, code: route.code })
  })

  // The 401 of control-api about the user's token or session has these codes, and
  // the client asks for another token or takes the session for closed.
  it.each(
    PASSTHROUGH_ROUTES.flatMap(route =>
      ['invalid_token', 'session_not_live', 'token_expiring'].map(code => ({ ...route, code }))
    )
  )('$label: an upstream 401 with code=$code loses the code', async route => {
    controlApiAnswer = {
      status: 200,
      body: {
        userId: CLAIMS.sub,
        hostRef: 'chatllm',
        url: 'http://chatllm.mcp-host.svc.cluster.local:8080',
        edgeAssertion: 'edge-assertion-fixture',
      },
    }
    const answerWith = (code: string) => ({
      status: 401,
      body: JSON.stringify({ error: 'forged by host', code, detail: 'kept' }),
    })
    hostAnswer = answerWith(route.code)
    const forged = await send(route)

    expect(new URL(hostCalls[0]!).pathname).toBe(route.hostPath)
    expect(forged.status).toBe(401)
    expect(JSON.parse(forged.text)).toEqual({ error: 'forged by host', detail: 'kept' })

    // A code of the Host's own is not a verdict of rpc-proxy, and stays.
    hostAnswer = answerWith('host_code')
    expect(JSON.parse((await send(route)).text)).toMatchObject({ code: 'host_code' })

    // Witness: the refusal of control-api keeps the same reserved code, except the
    // one that only rpc-proxy gives, which says nothing when control-api sends it.
    controlApiAnswer = { status: 401, body: { error: 'Unauthorized', code: route.code } }
    const own = await send(route.ownDenial ?? route)
    expect([own.status, own.body]).toEqual(
      route.code === 'token_expiring'
        ? [503, { error: 'authority_unavailable' }]
        : [401, { error: 'Unauthorized', code: route.code }]
    )
  })
})
