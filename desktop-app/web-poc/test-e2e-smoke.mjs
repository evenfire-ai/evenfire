/**
 * End-to-end verification of the Web App POC BFF:
 * Spins up a hermetic local mock of external-rest-api + rpc-proxy (including
 * /api/v1/desktop/environment discovery, password-login, /rpc/token, sessions,
 * paginated messages, invokeHostMessage, SSE task progress stream, and task result),
 * then verifies the real built `dist-web-poc/server.mjs` against it!
 */
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { webcrypto } from 'node:crypto'
import http from 'node:http'
import vm from 'node:vm'

const ERA_PORT = 18891
const RPCP_PORT = 18894
const BFF_PORT = Number(process.env.WEB_POC_SMOKE_PORT || 18888)

let mockUploadSession
const uploadedParts = []
const mockEra = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${ERA_PORT}`)
  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', () => {
    const raw = Buffer.concat(chunks)
    const body =
      chunks.length && req.headers['content-type'] !== 'application/offset+octet-stream'
        ? JSON.parse(raw.toString())
        : {}

    // Verify BFF strips browser Origin / Sec-Fetch-Site so browserMutationGuard NEVER 403s
    assert.equal(req.headers.origin, undefined, 'BFF must not forward Origin header')
    assert.equal(req.headers['sec-fetch-site'], undefined, 'BFF must not forward Sec-Fetch-Site')

    res.setHeader('content-type', 'application/json')
    if (url.pathname.startsWith('/api/v1/me/gfs/')) {
      assert.equal(req.headers.authorization, 'Bearer mock-session-bearer-token')
      if (url.pathname.includes('/denied/') || body.resourceId === 'denied') {
        res.statusCode = 403
        return res.end(JSON.stringify({ error: 'Forbidden' }))
      }
      if (url.pathname.endsWith('/capabilities'))
        return res.end(
          JSON.stringify({
            upload: {
              resumableV2: {
                enabled: true,
                maxFileBytes: 1024 * 1024,
                maxConcurrentPartsPerSession: 1,
              },
            },
          })
        )
      if (url.pathname.endsWith('/uploads') && req.method === 'POST') {
        mockUploadSession = {
          uploadId: '91919191-9191-4191-8191-919191919191',
          drive: 'main',
          operation: body.operation,
          expectedBytes: body.sizeBytes,
          partBytes: 4,
          partCount: Math.ceil(body.sizeBytes / 4),
          state: 'initiated',
          committedBytes: 0,
          contiguousBytes: 0,
          committedPartCount: 0,
          activePartCount: 0,
          expiresAt: new Date(Date.now() + 60000).toISOString(),
        }
        return res.end(JSON.stringify({ ok: true, data: mockUploadSession }))
      }
      if (url.pathname.includes('/parts/') && req.method === 'PUT') {
        uploadedParts.push({ part: Number(req.headers['upload-part-number']), bytes: raw })
        assert.equal(Number(req.headers['upload-chunk-length']), raw.length)
        return res.end(JSON.stringify({ ok: true }))
      }
      if (url.pathname.endsWith('/complete')) {
        mockUploadSession = {
          ...mockUploadSession,
          state: 'completed',
          committedBytes: mockUploadSession.expectedBytes,
          resultResourceId: '12345678-1234-1234-1234-123456789abc',
          resultVersion: 2,
        }
        return res.end(JSON.stringify({ ok: true, data: mockUploadSession }))
      }
      if (url.pathname.includes('/resources/') && req.method === 'DELETE') {
        assert.equal(body.ifMatch, 7)
        return res.end(
          JSON.stringify({
            ok: true,
            data: { deleted: true, resourceId: '12345678-1234-1234-1234-123456789abc' },
          })
        )
      }
      if (url.pathname.endsWith('/affordances')) {
        if (url.pathname.includes('/read-only/'))
          return res.end(JSON.stringify({ held: ['read'], isOperator: false }))
        return res.end(
          JSON.stringify({ held: ['read', 'write', 'manage_acl', 'share'], isOperator: false })
        )
      }
      if (url.pathname.endsWith('/resolve')) {
        return res.end(
          JSON.stringify({
            ok: true,
            data: {
              drive: 'main',
              resourceId: '12345678-1234-1234-1234-123456789abc',
              gfsUri: 'gfs://main/12345678123412341234123456789abc',
              name: 'hello.txt',
              kind: 'file',
              version: 1,
            },
          })
        )
      }
      if (url.pathname.includes('/proxy/')) {
        res.setHeader('content-type', 'text/plain')
        return res.end('hello from EvenDrive')
      }
      if (url.pathname.endsWith('/grants') || url.pathname.endsWith('/shares')) {
        if (req.method === 'GET')
          return res.end(
            JSON.stringify({
              items: [
                {
                  id: '12345678-1234-1234-1234-123456789abc',
                  permissions: ['read'],
                  subject: { type: 'user', id: 'reader' },
                },
              ],
            })
          )
        assert.deepEqual(
          body.subjects,
          body.subjects[0].type === 'host'
            ? [{ type: 'host', id: '1st:mcp-host/evenfire-assistant' }]
            : [{ type: 'user', id: 'reader' }]
        )
        assert.deepEqual(body.permissions, ['read'])
        return res.end(JSON.stringify({ ok: true }))
      }
      if (req.method === 'DELETE') return res.end(JSON.stringify({ ok: true }))
    }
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
          agents: [
            {
              name: 'evenfire-assistant',
              displayName: 'Evenfire Assistant',
              contextRef: null,
              mcpServers: [],
              gfsSubject: { type: 'host', id: '1st:mcp-host/evenfire-assistant' },
            },
          ],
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

  // Real canonical GFS client through the same cookie-authenticated BFF.
  const postFile = (operation, body) =>
    fetch(`http://127.0.0.1:${BFF_PORT}/bff/gfs/${operation}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  const resourceId = '12345678-1234-1234-1234-123456789abc'
  const uri = 'gfs://main/12345678123412341234123456789abc'
  const permissions = await (await postFile('affordances', { resourceId })).json()
  const readOnly = await (await postFile('affordances', { resourceId: 'read-only' })).json()
  assert.equal(readOnly.canDelegate, false)
  assert.deepEqual(readOnly.grantableBits, [])
  assert.equal((await postFile('affordances', { resourceId: 'denied' })).status, 403)
  assert.equal(
    (
      await postFile('grant', {
        resourceId: 'denied',
        subjectKeys: ['user:reader'],
        bits: ['read'],
      })
    ).status,
    403
  )
  assert.equal(permissions.canDelegate, true)
  assert.equal(permissions.canCreateShare, true)
  assert.deepEqual(permissions.grantableBits, ['read', 'write', 'manage_acl', 'share'])
  for (const operation of ['preview', 'download']) {
    const download = await postFile(operation, { uri, maxBytes: 1024 })
    assert.equal(download.status, 200)
    assert.equal(
      JSON.parse(decodeURIComponent(download.headers.get('x-gfs-resource'))).name,
      'hello.txt'
    )
    assert.equal(await download.text(), 'hello from EvenDrive')
  }
  assert.equal((await postFile('preview', { uri, maxBytes: 100 * 1024 * 1024 + 1 })).status, 400)
  assert.equal((await postFile('preview', { uri, maxBytes: 2 })).status, 413)
  for (const operation of ['list-grants', 'list-shares']) {
    const rows = await (await postFile(operation, { resourceId })).json()
    assert.ok(Array.isArray(rows), 'ACL bridge must return an array, not an items envelope')
    assert.equal(rows[0].permissions[0], 'read')
  }
  for (const operation of ['grant', 'create-share']) {
    assert.equal(
      (await postFile(operation, { resourceId, subjectKeys: ['user:reader'], bits: ['read'] }))
        .status,
      200
    )
  }
  for (const operation of ['revoke-grant', 'revoke-share'])
    assert.equal((await postFile(operation, { id: resourceId })).status, 200)
  const crossSite = await fetch(`http://127.0.0.1:${BFF_PORT}/bff/gfs/grant`, {
    method: 'POST',
    headers: { cookie, origin: 'https://foreign.example', 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(crossSite.status, 403)
  const anonymous = await fetch(`http://127.0.0.1:${BFF_PORT}/bff/gfs/affordances`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ resourceId }),
  })
  assert.equal(anonymous.status, 401)
  // Browser watch connections are isolated by BFF session and cleaned up.
  const watchId = 'smoke-watch'
  const stream = await fetch(`http://127.0.0.1:${BFF_PORT}/bff/gfs/watch?id=${watchId}`, {
    headers: { cookie },
    signal: AbortSignal.timeout(5000),
  })
  assert.equal(stream.status, 200)
  const reader = stream.body.getReader()
  assert.match(new TextDecoder().decode((await reader.read()).value), /web.ready/)
  assert.equal(
    (
      await postFile('watch-subscriptions', {
        id: watchId,
        request: { userId: 'user-miguel', keys: [] },
      })
    ).status,
    200
  )
  assert.equal((await postFile('watch-close', { id: watchId })).status, 200)
  assert.equal((await reader.read()).done, true)
  const reopened = await fetch(`http://127.0.0.1:${BFF_PORT}/bff/gfs/watch?id=${watchId}`, {
    headers: { cookie },
    signal: AbortSignal.timeout(5000),
  })
  assert.equal(reopened.status, 200, 'closing a watch releases its owner id')
  await postFile('watch-close', { id: watchId })
  await reopened.body.cancel()
  const agentTargets = await (
    await fetch(`http://127.0.0.1:${BFF_PORT}/bff/agents/mine`, { headers: { cookie } })
  ).json()
  assert.deepEqual(agentTargets[0].gfsSubject, {
    type: 'host',
    id: '1st:mcp-host/evenfire-assistant',
  })
  assert.equal(
    (
      await postFile('grant', {
        resourceId,
        subjectKeys: ['host:1st:mcp-host/evenfire-assistant'],
        bits: ['read'],
      })
    ).status,
    200
  )
  const deleted = await (await postFile('delete', { resourceId, drive: 'main', ifMatch: 7 })).json()
  assert.equal(deleted.deleted, true)
  const bytes = Buffer.from('browser drag and drop')
  const params = new URLSearchParams({
    operation: 'create',
    target: resourceId,
    name: 'dropped.txt',
    drive: 'main',
    size: String(bytes.length),
  })
  const uploadResponse = await fetch(
    `http://127.0.0.1:${BFF_PORT}/bff/gfs/upload-source?${params}`,
    {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/octet-stream' },
      body: bytes,
    }
  )
  const upload = await uploadResponse.json()
  assert.equal(uploadResponse.status, 200, JSON.stringify(upload))
  let snapshot
  for (let attempt = 0; attempt < 100; attempt++) {
    snapshot = await (await postFile('upload-snapshot', { uploadId: upload.uploadId })).json()
    if (snapshot.state === 'completed' || snapshot.state === 'failed') break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(snapshot.state, 'completed', JSON.stringify(snapshot))
  assert.equal(snapshot.session.resultVersion, 2)
  assert.deepEqual(
    Buffer.concat(uploadedParts.sort((a, b) => a.part - b.part).map(part => part.bytes)),
    bytes
  )
  // Exercise the actual browser adapter with a File, not a filesystem path.
  uploadedParts.length = 0
  const adapter = await build({
    entryPoints: ['web-poc/ui/webBffBridge.ts'],
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    globalName: 'WebAdapter',
  })
  const window = { addEventListener() {} }
  const browser = vm.createContext({
    window,
    location: new URL(`http://127.0.0.1:${BFF_PORT}/app`),
    URL,
    URLSearchParams,
    File,
    Blob,
    crypto: webcrypto,
    setTimeout,
    clearTimeout,
    navigator: {},
    fetch: (path, options = {}) =>
      fetch(new URL(path, `http://127.0.0.1:${BFF_PORT}`), {
        ...options,
        headers: { ...options.headers, cookie },
      }),
  })
  vm.runInContext(adapter.outputFiles[0].text, browser)
  vm.runInContext('WebAdapter.installWebBffBridge()', browser)
  const selected = new File([bytes], 'dragged-browser.txt')
  const opaqueHandle = window.clerum.gfs.getPathForFile(selected)
  assert.match(opaqueHandle, /^browser-file:/)
  const browserUpload = await window.clerum.gfs.createFileFromPath(
    resourceId,
    selected.name,
    opaqueHandle,
    'main'
  )
  assert.equal(browserUpload.state, 'completed')
  assert.deepEqual(
    Buffer.concat(uploadedParts.sort((a, b) => a.part - b.part).map(part => part.bytes)),
    bytes
  )
  const browserDelete = await window.clerum.gfs.deleteResource(resourceId, 'main', 7)
  assert.equal(browserDelete.deleted, true)
  console.log('BROWSER FILE ADAPTER HANDOFF CHECK PASSED!')
  console.log('DELETE, AGENT SHARING & MULTIPART BROWSER UPLOAD CHECKS PASSED!')
  console.log('EVENDRIVE PREVIEW, DOWNLOAD, PERMISSIONS, SHARING, LIMITS & AUTH CHECKS PASSED!')
  console.log('ALL 7 END-TO-END WEB BFF CHECKS PASSED!')
} finally {
  bff.kill()
  mockEra.close()
  mockRpcp.close()
}
