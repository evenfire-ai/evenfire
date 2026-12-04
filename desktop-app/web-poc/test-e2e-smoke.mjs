/**
 * End-to-end verification of the Web App POC BFF:
 * Spins up a hermetic local mock of external-rest-api + rpc-proxy (including
 * /api/v1/desktop/environment discovery, password-login, /rpc/token, sessions,
 * paginated messages, invokeHostMessage, SSE task progress stream, and task result),
 * then verifies the real built `dist-web-poc/server.mjs` against it!
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'

const ERA_PORT = 18891
const RPCP_PORT = 18894
const BFF_PORT = 18888

const mockEra = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${ERA_PORT}`)
  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', () => {
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}

    // Verify BFF strips browser Origin / Sec-Fetch-Site so browserMutationGuard NEVER 403s
    assert.equal(req.headers.origin, undefined, 'BFF must not forward Origin header')
    assert.equal(req.headers['sec-fetch-site'], undefined, 'BFF must not forward Sec-Fetch-Site')

    res.setHeader('content-type', 'application/json')
    if (url.pathname === '/health') return res.end(JSON.stringify({ status: 'ok' }))
    if (url.pathname === '/api/v1/desktop/environment') {
      return res.end(
        JSON.stringify({
          appName: 'Evenfire GCP Mock',
          externalRestApiBaseUrl: `http://127.0.0.1:${ERA_PORT}`,
          rpcProxyBaseUrl: `http://127.0.0.1:${RPCP_PORT}`,
          profileUiBaseUrl: null,
        })
      )
    }
    if (url.pathname === '/api/v1/auth/password-login') {
      return res.end(
        JSON.stringify({
          token: 'mock-session-bearer-token',
          me: {
            id: 'user-miguel',
            email: body.email,
            name: 'Miguel',
            teamId: 'team-1',
            teamName: "Miguel's Team",
          },
        })
      )
    }
    if (url.pathname === '/api/v1/me') {
      return res.end(
        JSON.stringify({
          id: 'user-miguel',
          email: 'miguel@company.com',
          name: 'Miguel',
          teamId: 'team-1',
          teamName: "Miguel's Team",
        })
      )
    }
    if (url.pathname === '/api/v1/me/agents') {
      return res.end(
        JSON.stringify({
          agentNames: ['evenfire-assistant'],
          items: [
            {
              agentName: 'evenfire-assistant',
              displayName: 'Evenfire Assistant',
              mcpServers: [],
              provider: 'openai',
            },
          ],
        })
      )
    }
    if (url.pathname === '/api/v1/me/contexts' || url.pathname === '/api/v1/team/contexts') {
      return res.end(JSON.stringify({ contextIds: [], items: [] }))
    }
    if (url.pathname === '/api/v1/team/agents') {
      return res.end(JSON.stringify({ agentNames: ['evenfire-assistant'], items: [] }))
    }
    if (url.pathname === '/api/v1/rpc/token') {
      return res.end(
        JSON.stringify({
          token: 'mock-scoped-rpc-jwt',
          accessScope: 'team',
          teamId: 'team-1',
          scopes: body.scopes || [],
          hostRefs: body.hostRefs || [],
          expiresInSeconds: 300,
        })
      )
    }
    res.statusCode = 404
    res.end(JSON.stringify({ error: `Unhandled ERA route: ${url.pathname}` }))
  })
})

const mockRpcp = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${RPCP_PORT}`)
  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', () => {
    assert.equal(req.headers.authorization, 'Bearer mock-scoped-rpc-jwt')
    if (url.pathname === '/api/v1/rpc/hosts/evenfire-assistant/sessions') {
      res.setHeader('content-type', 'application/json')
      return res.end(
        JSON.stringify({
          items: [
            {
              chatId: 'chat-1',
              agent: 'evenfire-assistant',
              title: 'Q4 Launch Plan',
              turnCount: 2,
              messageCount: 2,
              lastActivityAt: '2026-12-04T12:00:00Z',
            },
          ],
        })
      )
    }
    if (
      url.pathname ===
      '/api/v1/rpc/hosts/evenfire-assistant/sessions/evenfire-assistant/chat-1/messages'
    ) {
      res.setHeader('content-type', 'application/json')
      return res.end(
        JSON.stringify({
          chatId: 'chat-1',
          agent: 'evenfire-assistant',
          totalTurns: 50,
          oldestTurnNumber: 49,
          latestTurnNumber: 50,
          hasMoreBefore: true,
          hasMoreAfter: false,
          turns: [
            {
              number: 49,
              user_input: 'Hello!',
              response: 'Hi Miguel!',
              started_at: '2026-12-04T11:59:00Z',
              completed_at: '2026-12-04T12:00:00Z',
            },
          ],
        })
      )
    }
    if (url.pathname === '/api/v1/rpc/hosts/evenfire-assistant/messages') {
      res.setHeader('content-type', 'application/json')
      return res.end(JSON.stringify({ taskId: 'task-42', status: 'accepted' }))
    }
    if (url.pathname === '/api/v1/rpc/hosts/evenfire-assistant/tasks/task-42/progress/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`event: open\ndata: {"taskId":"task-42"}\n\n`)
      res.write(`event: llm_in_progress\ndata: {"taskId":"task-42"}\n\n`)
      res.write(`event: done\ndata: {"taskId":"task-42"}\n\n`)
      return res.end()
    }
    if (url.pathname === '/api/v1/rpc/hosts/evenfire-assistant/tasks/task-42/result') {
      res.setHeader('content-type', 'application/json')
      return res.end(
        JSON.stringify({
          taskId: 'task-42',
          status: 'completed',
          response: { content: 'Real web chat reply confirmed, Miguel!' },
        })
      )
    }
    if (url.pathname === '/api/v1/rpc/hosts/evenfire-assistant/wake') {
      res.statusCode = 409
      res.setHeader('content-type', 'application/json')
      return res.end(JSON.stringify({ status: 'not-stateless' }))
    }
    res.statusCode = 404
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ error: `Unhandled RPCP route: ${url.pathname}` }))
  })
})

await new Promise(r => mockEra.listen(ERA_PORT, '127.0.0.1', r))
await new Promise(r => mockRpcp.listen(RPCP_PORT, '127.0.0.1', r))

const bff = spawn('node', ['./dist-web-poc/server.mjs'], {
  env: {
    ...process.env,
    WEB_POC_PORT: String(BFF_PORT),
    EVENFIRE_REST_API_URL: `http://127.0.0.1:${ERA_PORT}`,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})

await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('BFF boot timeout')), 5000)
  bff.stdout.on('data', d => {
    if (String(d).includes('listening on')) {
      clearTimeout(timer)
      resolve()
    }
  })
  bff.stderr.on('data', d => process.stderr.write(d))
})

try {
  // 1. Auto-discovered runtime config (no RPC URL needed!)
  const rcRes = await fetch(`http://127.0.0.1:${BFF_PORT}/bff/auth/runtime-config`)
  const cookie = rcRes.headers.get('set-cookie').split(';')[0]
  const rc = await rcRes.json()
  assert.equal(rc.configured, true)
  assert.equal(rc.currentConfig.rpcProxyBaseUrl, `http://127.0.0.1:${RPCP_PORT}`)

  // 2. Password login (verifies HttpOnly cookie session, NO bearer token exposed in body!)
  const loginRes = await fetch(`http://127.0.0.1:${BFF_PORT}/bff/auth/password-login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ email: 'miguel@company.com', password: 'secret' }),
  })
  const login = await loginRes.json()
  assert.equal(login.authenticated, true)
  assert.equal(login.me.name, 'Miguel')
  assert.equal(login.token, undefined, 'Bearer token must NEVER leak to browser')

  // 3. Access catalog & agents
  const catalog = await (
    await fetch(`http://127.0.0.1:${BFF_PORT}/bff/access/catalog`, { headers: { cookie } })
  ).json()
  assert.ok(Array.isArray(catalog.userAgentNames))
  assert.ok(Array.isArray(catalog.teamAgentNames))
  assert.equal(catalog.agentNames[0], 'evenfire-assistant')
  const agents = await (
    await fetch(`http://127.0.0.1:${BFF_PORT}/bff/agents/mine`, { headers: { cookie } })
  ).json()
  assert.equal(agents[0].name, 'evenfire-assistant')

  // 4. Prewarm on stateful host (canonical RpcProxyClient handles 409 not-stateless gracefully!)
  const prewarm = await (
    await fetch(`http://127.0.0.1:${BFF_PORT}/bff/rpc/prewarm-host`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ hostRef: 'evenfire-assistant' }),
    })
  ).json()
  assert.equal(prewarm.requested, true)
  assert.equal(prewarm.status, 'not-stateless')

  // 5. List chat sessions
  const sessions = await (
    await fetch(`http://127.0.0.1:${BFF_PORT}/bff/rpc/list-sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ hostRef: 'evenfire-assistant' }),
    })
  ).json()
  assert.equal(sessions.items[0].title, 'Q4 Launch Plan')
  assert.equal(sessions.items[0].messageCount, 2)

  // 6. Load paginated messages (verifies totalTurns & hasMoreBefore are NOT dropped!)
  const msgs = await (
    await fetch(`http://127.0.0.1:${BFF_PORT}/bff/rpc/load-session-messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        hostRef: 'evenfire-assistant',
        agent: 'evenfire-assistant',
        chatId: 'chat-1',
      }),
    })
  ).json()
  assert.equal(msgs.hasMoreBefore, true)
  assert.equal(msgs.totalTurns, 50)
  assert.equal(msgs.turns.length, 1)

  // 7. Send chat message + consume SSE progress stream + fetch final reply
  const invoke = await (
    await fetch(`http://127.0.0.1:${BFF_PORT}/bff/rpc/invoke-host-message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        hostRef: 'evenfire-assistant',
        payload: { content: 'Ping from Web App POC!', threadId: 'chat-1' },
        options: { async: true },
      }),
    })
  ).json()
  assert.equal(invoke.taskId, 'task-42')

  const sseRes = await fetch(
    `http://127.0.0.1:${BFF_PORT}/bff/sse/task-progress?hostRef=evenfire-assistant&taskId=task-42`,
    { headers: { cookie } }
  )
  const sseText = await sseRes.text()
  assert.match(sseText, /"type":"open"/)
  assert.match(sseText, /"type":"llm_in_progress"/)
  assert.match(sseText, /"type":"terminal"/)

  const result = await (
    await fetch(`http://127.0.0.1:${BFF_PORT}/bff/rpc/get-task-result`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ hostRef: 'evenfire-assistant', taskId: 'task-42' }),
    })
  ).json()
  assert.equal(result.response.content, 'Real web chat reply confirmed, Miguel!')

  console.log('ALL 7 END-TO-END WEB BFF CHECKS PASSED!')
} finally {
  bff.kill()
  mockEra.close()
  mockRpcp.close()
}
