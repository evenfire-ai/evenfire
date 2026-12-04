/**
 * Evenfire Web App POC — Local Node.js Web BFF (Option A + D1 proof)
 *
 * Directly imports and runs the canonical `desktop-app/src/` protocol modules:
 * - AuthClient (server-to-server, zero Origin/Sec-Fetch-Site headers → no 403 CSRF mismatch)
 * - RpcProxyClient (canonical pagination metadata, stateful 409 handling, SSE streams)
 * - RpcTokenManager (1 per browser session, cleared on logout & team switch)
 * - ChatStore (scoped per envKey + userId on local disk)
 * - GfsClient (read-only EvenDrive browse/preview/download)
 *
 * Zero GCP cluster migrations required. Zero bearer tokens or RPC JWTs exposed to browser JS.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import path from 'node:path'
import { AuthClient } from '../../src/authClient.js'
import { ChatStore } from '../../src/chatStore.js'
import { fetchBoundedBytes } from '../../src/gfs/boundedDownload.js'
import { GfsClient } from '../../src/gfs/uriHandler.js'
import { ApiError, requestJson } from '../../src/httpClient.js'
import { RpcProxyClient } from '../../src/rpcProxyClient.js'
import { RpcTokenManager } from '../../src/rpcTokenManager.js'
import type {
  AccessCatalog,
  AgentWithMcpServers,
  ApprovalMode,
  ChatAuthorityScope,
  ChatDeleteFence,
  HostMessageRequest,
  RpcScope,
  SessionMe,
  SessionMessagesQuery,
  SessionsListQuery,
  ShellAction,
  TeamDirectoryResult,
  TeamMember,
  TeamSummary,
} from '../../src/types.js'
import { proxyAdminRequest, proxyConsoleRequest } from './consoleProxy.js'
import { closeGfsWatches, handleGfsRoute } from './gfsRoutes.js'
import { stopGfsUploads } from './gfsUploads.js'
import {
  config,
  configureEnvironment,
  deleteEnvironmentOption,
  getAdminConsoleUrl,
  getRuntimeConfigState,
  getWebEnvKey,
  isWebEnvironmentConfigured,
  selectEnvironmentOption,
} from './webConfig.js'

const PORT = Number(process.env.WEB_POC_PORT || process.env.PORT || 8888)
const HOST = process.env.WEB_POC_HOST || '127.0.0.1'
const SESSION_COOKIE = 'ef_web_bff_sid'
const DATA_ROOT = path.resolve(process.cwd(), '.web-poc-data')
const STATIC_DIR = path.resolve(process.cwd(), 'ui-dist-web-poc')

const authClient = new AuthClient()
const rpcClient = new RpcProxyClient(() => config.rpcProxyBaseUrl)
const gfsClient = new GfsClient({
  get baseUrl() {
    return config.externalRestApiBaseUrl
  },
  requestJson,
  fetchBytes: (url, token, opts) => fetchBoundedBytes(url, token, opts),
})

interface BffSession {
  sid: string
  sessionToken: string | null
  me: SessionMe | null
  sessionGeneration: number
  bindingGeneration: number
  rpcTokens: RpcTokenManager
  chatStore: ChatStore | null
  chatStoreKey: string | null
  cachedCatalog: AccessCatalog | null
  prewarmLastAt: Map<string, number>
}

const sessions = new Map<string, BffSession>()

function parseCookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {}
  const header = req.headers.cookie
  if (!header) return out
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim()
    const val = part.slice(idx + 1).trim()
    if (key) out[key] = decodeURIComponent(val)
  }
  return out
}

function getOrCreateSession(req: IncomingMessage, res: ServerResponse): BffSession {
  const cookies = parseCookies(req)
  const existingSid = cookies[SESSION_COOKIE]
  if (existingSid && sessions.has(existingSid)) {
    return sessions.get(existingSid)!
  }
  const sid = randomBytes(24).toString('hex')
  const session: BffSession = {
    sid,
    sessionToken: null,
    me: null,
    sessionGeneration: 1,
    bindingGeneration: 1,
    rpcTokens: new RpcTokenManager(authClient),
    chatStore: null,
    chatStoreKey: null,
    cachedCatalog: null,
    prewarmLastAt: new Map(),
  }
  sessions.set(sid, session)
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${sid}; Path=/; HttpOnly; SameSite=Lax`)
  return session
}

function getChatStore(session: BffSession): ChatStore {
  const envKey = getWebEnvKey()
  const userId = session.me?.id || 'anon'
  const key = `${envKey}::${userId}`
  if (session.chatStore && session.chatStoreKey === key) {
    return session.chatStore
  }
  const safeUser = userId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)
  const dir = path.join(DATA_ROOT, envKey, safeUser)
  fs.mkdirSync(dir, { recursive: true })
  const store = new ChatStore(dir)
  if (session.me?.id) {
    store.setAuthorityScope({
      envKey,
      userId: session.me.id,
      teamId: session.me.teamId ?? null,
    })
  }
  session.chatStore = store
  session.chatStoreKey = key
  session.bindingGeneration += 1
  return store
}

function clearSessionAuth(session: BffSession): void {
  void stopGfsUploads(session.sid)
  closeGfsWatches(session.sid)
  session.sessionToken = null
  session.me = null
  session.cachedCatalog = null
  session.rpcTokens.clear()
  session.chatStore = null
  session.chatStoreKey = null
  session.sessionGeneration += 1
  session.bindingGeneration += 1
}

function requireToken(session: BffSession): string {
  if (!session.sessionToken) {
    throw new ApiError('Not signed in.', 401, '')
  }
  return session.sessionToken
}

function shouldRefreshRpcToken(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false
  if (error.status === 401) return true
  if (error.status === 403 && /missing scope/i.test(error.message)) return true
  return false
}

async function withRpcToken<T>(
  session: BffSession,
  scopes: RpcScope[],
  hostRefs: string[] | undefined,
  fn: (rpcToken: string) => Promise<T>,
  retryOnAuth = true
): Promise<T> {
  const token = requireToken(session)
  const effectiveHostRefs = hostRefs?.length ? hostRefs : undefined
  const rpc = await session.rpcTokens.getOrIssue(token, scopes, effectiveHostRefs)
  try {
    return await fn(rpc.token)
  } catch (error) {
    if (retryOnAuth && shouldRefreshRpcToken(error)) {
      session.rpcTokens.clear()
      const fresh = await session.rpcTokens.getOrIssue(token, scopes, effectiveHostRefs)
      return await fn(fresh.token)
    }
    throw error
  }
}

function dedupeStrings(values?: readonly string[]): string[] {
  if (!Array.isArray(values)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of values) {
    const s = String(raw || '').trim()
    if (s && !seen.has(s)) {
      seen.add(s)
      out.push(s)
    }
  }
  return out
}

async function buildAccessCatalog(session: BffSession): Promise<AccessCatalog> {
  const token = requireToken(session)
  session.rpcTokens.clear()
  if (!session.me) {
    session.me = await authClient.getMe(token)
  }
  const me = session.me
  const currentTeamId = String(me.teamId || '').trim()
  const [userContexts, userAgents, teamContexts, teamAgents] = await Promise.all([
    authClient.getMyContexts(token).catch(() => ({ contextIds: [] as string[] })),
    authClient.getMyAgents(token).catch(() => ({ agentNames: [] as string[], agents: [] })),
    currentTeamId
      ? authClient.getTeamContexts(token).catch(() => ({ contextIds: [] as string[] }))
      : Promise.resolve({ contextIds: [] as string[] }),
    currentTeamId
      ? authClient.getTeamAgents(token).catch(() => ({ agentNames: [] as string[], agents: [] }))
      : Promise.resolve({ agentNames: [] as string[], agents: [] }),
  ])

  const userContextIds = dedupeStrings(userContexts.contextIds)
  const teamContextIds = dedupeStrings(teamContexts.contextIds)
  const contextIds = dedupeStrings([...userContextIds, ...teamContextIds])

  const userAgentNames = dedupeStrings(userAgents.agentNames)
  const teamAgentNames = dedupeStrings(teamAgents.agentNames)
  const agentNames = dedupeStrings([...userAgentNames, ...teamAgentNames])

  const mcpServersByAgent: Record<string, string[]> = {}
  const agentMcpServers: Record<string, Array<{ name: string }>> = {}
  const contextMcpServers: Record<string, Array<{ name: string }>> = {}
  const agentContextByName: Record<string, string | null> = {}
  const agentProviderByName: Record<string, string | null> = {}
  const agentDisplayByName: Record<string, string> = {}

  const upsertScoped = (
    target: Record<string, Array<{ name: string }>>,
    key: string,
    names: string[]
  ) => {
    const existing = (target[key] ?? []).map(e => e.name)
    target[key] = dedupeStrings([...existing, ...names]).map(name => ({ name }))
  }

  const collectAgents = (
    list?: Array<{
      name?: string
      agentName?: string
      displayName?: string | null
      contextRef?: string | null
      contextId?: string | null
      provider?: string | null
      model?: { provider?: string | null } | null
      mcpServers?: Array<string | { name?: string }>
    }>
  ) => {
    if (!Array.isArray(list)) return
    for (const a of list) {
      const name = String(a?.name || a?.agentName || '').trim()
      if (!name) continue
      if (!agentNames.includes(name)) agentNames.push(name)
      const display = typeof a?.displayName === 'string' ? a.displayName.trim() : ''
      if (display && !agentDisplayByName[name]) agentDisplayByName[name] = display
      const ctxRef =
        typeof a?.contextRef === 'string' && a.contextRef.trim()
          ? a.contextRef.trim()
          : typeof a?.contextId === 'string' && a.contextId.trim()
            ? a.contextId.trim()
            : null
      if (!(name in agentContextByName) || agentContextByName[name] == null) {
        agentContextByName[name] = ctxRef
      }
      const prov =
        typeof a?.provider === 'string'
          ? a.provider.trim()
          : typeof a?.model?.provider === 'string'
            ? a.model.provider.trim()
            : ''
      if (prov && (!(name in agentProviderByName) || agentProviderByName[name] == null)) {
        agentProviderByName[name] = prov
      }
      const incoming = Array.isArray(a?.mcpServers)
        ? a.mcpServers
            .map(s => (typeof s === 'string' ? s.trim() : String(s?.name || '').trim()))
            .filter(Boolean)
        : []
      const merged = dedupeStrings([...(mcpServersByAgent[name] ?? []), ...incoming])
      mcpServersByAgent[name] = merged
      if (merged.length) {
        upsertScoped(agentMcpServers, name, merged)
        if (ctxRef) upsertScoped(contextMcpServers, ctxRef, merged)
      }
    }
  }

  collectAgents((userAgents as { agents?: never[] }).agents)
  collectAgents((teamAgents as { agents?: never[] }).agents)

  for (const name of agentNames) {
    if (!agentDisplayByName[name]) agentDisplayByName[name] = name
    if (!(name in agentContextByName)) agentContextByName[name] = null
    if (!(name in mcpServersByAgent)) mcpServersByAgent[name] = []
  }

  const catalog: AccessCatalog = {
    userId: me.id,
    teamId: currentTeamId || null,
    userContextIds,
    userAgentNames,
    teamContextIds,
    teamAgentNames,
    contextIds,
    agentNames,
    agentMcpServers,
    contextMcpServers,
    mcpServersByAgent,
    agentContextByName,
    agentProviderByName,
    agentDisplayByName,
  }
  session.cachedCatalog = catalog
  return catalog
}

async function readJsonBody<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  if (!chunks.length) return {} as T
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {} as T
  return JSON.parse(raw) as T
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}

function sendError(res: ServerResponse, error: unknown): void {
  const rawStatus = error instanceof ApiError ? error.status : 500
  const status =
    typeof rawStatus === 'number' &&
    Number.isInteger(rawStatus) &&
    rawStatus >= 100 &&
    rawStatus <= 599
      ? rawStatus
      : 500
  const message = error instanceof Error ? error.message : String(error)
  if (status >= 500) {
    console.error('[web-bff] Error:', error)
  }
  if (!res.headersSent) {
    sendJson(res, status, { error: message, status })
  } else if (!res.writableEnded) {
    res.end()
  }
}

function startSse(res: ServerResponse): {
  send: (payload: unknown) => void
  close: () => void
} {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  res.write(': connected\n\n')
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(': keepalive\n\n')
  }, 15_000)
  return {
    send(payload: unknown) {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify(payload)}\n\n`)
      }
    },
    close() {
      clearInterval(heartbeat)
      if (!res.writableEnded) res.end()
    },
  }
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
}

function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string): void {
  if (!fs.existsSync(STATIC_DIR)) {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end(
      'Web POC UI bundle not built yet. Run `npm run build:web-poc` inside desktop-app/ first.'
    )
    return
  }

  let relPath = pathname === '/' ? 'index.web-poc.html' : pathname.replace(/^\/+/, '')
  let filePath = path.join(STATIC_DIR, relPath)
  if (
    !filePath.startsWith(STATIC_DIR) ||
    !fs.existsSync(filePath) ||
    fs.statSync(filePath).isDirectory()
  ) {
    filePath = path.join(STATIC_DIR, 'index.web-poc.html')
  }
  const ext = path.extname(filePath).toLowerCase()
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=3600',
  })
  fs.createReadStream(filePath).pipe(res)
}

async function handleBff(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const session = getOrCreateSession(req, res)
  const route = url.pathname.slice('/bff'.length)
  const method = (req.method || 'GET').toUpperCase()

  // ---------------- RUNTIME CONFIG & AUTH ----------------
  if (method === 'GET' && route === '/web-poc/admin-console-url') {
    return sendJson(res, 200, { url: '/console', environmentUrl: getAdminConsoleUrl() })
  }

  if (method === 'GET' && route === '/auth/runtime-config') {
    return sendJson(res, 200, getRuntimeConfigState())
  }

  if (method === 'POST' && route === '/auth/runtime-config') {
    const body = await readJsonBody<{
      externalRestApiBaseUrl?: string
      rpcProxyBaseUrl?: string
      appName?: string
    }>(req)
    clearSessionAuth(session)
    const state = await configureEnvironment(body.externalRestApiBaseUrl || '', {
      appName: body.appName,
      rpcProxyBaseUrl: body.rpcProxyBaseUrl,
    })
    return sendJson(res, 200, state)
  }

  if (method === 'POST' && route === '/auth/runtime-config/select') {
    const body = await readJsonBody<{ optionId: string }>(req)
    clearSessionAuth(session)
    return sendJson(res, 200, selectEnvironmentOption(body.optionId))
  }

  if (method === 'POST' && route === '/auth/runtime-config/delete') {
    const body = await readJsonBody<{ optionId: string }>(req)
    clearSessionAuth(session)
    return sendJson(res, 200, deleteEnvironmentOption(body.optionId))
  }

  if (method === 'GET' && route === '/auth/login-methods') {
    return sendJson(res, 200, {
      model: {
        kind: 'methods',
        provider: null,
        password: true,
      },
      generation: session.sessionGeneration,
    })
  }

  if (method === 'GET' && route === '/auth/health') {
    if (!isWebEnvironmentConfigured()) {
      return sendJson(res, 200, {
        externalRestApi: { ok: false, detail: 'Environment not configured' },
        rpcProxy: { ok: false, detail: 'Environment not configured' },
      })
    }
    const [era, rpcp] = await Promise.all([
      authClient
        .health()
        .then(() => ({ ok: true }))
        .catch(e => ({ ok: false, detail: e instanceof Error ? e.message : String(e) })),
      config.rpcProxyBaseUrl
        ? rpcClient
            .health()
            .then(() => ({ ok: true }))
            .catch(e => ({ ok: false, detail: e instanceof Error ? e.message : String(e) }))
        : Promise.resolve({ ok: false, detail: 'RPC Proxy URL not configured' }),
    ])
    return sendJson(res, 200, { externalRestApi: era, rpcProxy: rpcp })
  }

  if (method === 'GET' && route === '/auth/session') {
    if (!session.sessionToken) {
      return sendJson(res, 200, {
        authenticated: false,
        me: null,
        sessionGeneration: session.sessionGeneration,
      })
    }
    try {
      const me = await authClient.getMe(session.sessionToken)
      session.me = me
      getChatStore(session)
      return sendJson(res, 200, {
        authenticated: true,
        me,
        sessionGeneration: session.sessionGeneration,
      })
    } catch (error) {
      if (error instanceof ApiError && [401, 403, 410].includes(error.status)) {
        clearSessionAuth(session)
        return sendJson(res, 200, {
          authenticated: false,
          me: null,
          sessionGeneration: session.sessionGeneration,
        })
      }
      throw error
    }
  }

  if (method === 'POST' && route === '/auth/password-login') {
    const body = await readJsonBody<{ email?: string; password?: string }>(req)
    const email = String(body.email || '')
      .trim()
      .toLowerCase()
    const password = String(body.password || '')
    if (!email || !password) {
      throw new ApiError('Email and password are required.', 400, '')
    }
    if (!isWebEnvironmentConfigured()) {
      throw new ApiError('No Evenfire server URL is configured.', 400, '')
    }
    // Re-run discovery if rpcProxyBaseUrl wasn't resolved yet
    if (!config.rpcProxyBaseUrl) {
      await configureEnvironment(config.externalRestApiBaseUrl)
    }
    const result = await authClient.passwordLogin(email, password)
    session.sessionToken = result.token
    session.me = result.me
    session.rpcTokens.clear()
    session.cachedCatalog = null
    session.sessionGeneration += 1
    getChatStore(session)
    return sendJson(res, 200, {
      authenticated: true,
      me: result.me,
      sessionGeneration: session.sessionGeneration,
    })
  }

  if (method === 'POST' && route === '/auth/logout') {
    clearSessionAuth(session)
    return sendJson(res, 200, { ok: true, sessionGeneration: session.sessionGeneration })
  }

  // ---------------- TEAMS, AGENTS, ACCESS CATALOG ----------------
  if (method === 'GET' && route === '/team/list') {
    const token = requireToken(session)
    const result = await authClient.listTeams(token)
    return sendJson(res, 200, result)
  }

  if (method === 'GET' && route === '/team/members') {
    const token = requireToken(session)
    const result = await authClient.getTeamMembers(token)
    return sendJson(res, 200, result.items || [])
  }

  if (method === 'GET' && (route === '/team/directory' || route === '/team/initial-directory')) {
    const token = requireToken(session)
    const dir: TeamDirectoryResult = await authClient.getInitialTeamDirectory(token)
    return sendJson(res, 200, dir)
  }

  if (method === 'POST' && route === '/team/switch') {
    const token = requireToken(session)
    const { teamId } = await readJsonBody<{ teamId: string }>(req)
    const switched = await authClient.switchTeam(token, teamId)
    void stopGfsUploads(session.sid)
    closeGfsWatches(session.sid)
    session.sessionToken = switched.token
    session.me = await authClient.getMe(switched.token)
    session.rpcTokens.clear()
    session.cachedCatalog = null
    session.sessionGeneration += 1
    getChatStore(session)
    return sendJson(res, 200, {
      authenticated: true,
      me: session.me,
      sessionGeneration: session.sessionGeneration,
    })
  }

  if (method === 'GET' && route === '/access/catalog') {
    const catalog = session.cachedCatalog || (await buildAccessCatalog(session))
    return sendJson(res, 200, catalog)
  }

  if (method === 'POST' && route === '/access/refresh') {
    const catalog = await buildAccessCatalog(session)
    return sendJson(res, 200, catalog)
  }

  if (method === 'GET' && route === '/agents/mine') {
    const result = await authClient.getMyAgents(requireToken(session))
    return sendJson(res, 200, result.agents || [])
  }

  // ---------------- RPC PROXY (CANONICAL RpcProxyClient + RpcTokenManager) ----------------
  if (method === 'POST' && route === '/rpc/list-sessions') {
    const body = await readJsonBody<{
      hostRef: string
      hostRefs?: string[]
      query?: SessionsListQuery
    }>(req)
    const refs = body.hostRefs?.length ? body.hostRefs : [body.hostRef]
    const data = await withRpcToken(session, ['host:session:read', 'host:wake:write'], refs, t =>
      rpcClient.listSessions(t, body.hostRef, body.query || {})
    )
    return sendJson(res, 200, data)
  }

  if (method === 'POST' && route === '/rpc/load-session-messages') {
    const body = await readJsonBody<{
      hostRef: string
      agent: string
      chatId: string
      hostRefs?: string[]
      query?: SessionMessagesQuery
    }>(req)
    const refs = body.hostRefs?.length ? body.hostRefs : [body.hostRef]
    const data = await withRpcToken(session, ['host:session:read', 'host:wake:write'], refs, t =>
      rpcClient.loadSessionMessages(t, body.hostRef, body.agent, body.chatId, body.query || {})
    )
    return sendJson(res, 200, data)
  }

  if (method === 'POST' && route === '/rpc/invoke-host-message') {
    const body = await readJsonBody<{
      hostRef: string
      payload: HostMessageRequest
      hostRefs?: string[]
      options?: { async?: boolean }
    }>(req)
    const refs = body.hostRefs?.length ? body.hostRefs : [body.hostRef]
    const wantsApprovalMode =
      body.payload.approvalMode === 'auto' || body.payload.approvalMode === 'allow_all'
    const scopes: RpcScope[] = wantsApprovalMode
      ? ['host:message:invoke', 'host:task:read', 'host:wake:write', 'host:approval:write']
      : ['host:message:invoke', 'host:task:read', 'host:wake:write']

    const idempotencyKey = randomUUID()
    const contextualPayload: HostMessageRequest = {
      content: body.payload.content,
      channelType: 'rpc',
      channelId: body.hostRef,
      hostRef: body.hostRef,
      sender: session.me?.id,
      metadata: session.me?.teamId ? { teamId: session.me.teamId } : {},
      threadId: body.payload.threadId,
      attachments: body.payload.attachments,
      ...(body.payload.model ? { model: body.payload.model } : {}),
      ...(typeof body.payload.modelSelectionRevision === 'number'
        ? { modelSelectionRevision: body.payload.modelSelectionRevision }
        : {}),
      ...(wantsApprovalMode ? { approvalMode: body.payload.approvalMode } : {}),
      ...(body.payload.fileReferences ? { fileReferences: body.payload.fileReferences } : {}),
      ...(body.payload.locationReferences
        ? { locationReferences: body.payload.locationReferences }
        : {}),
    }

    const data = await withRpcToken(session, scopes, refs, t =>
      rpcClient.invokeHostMessage(t, body.hostRef, contextualPayload, {
        ...body.options,
        idempotencyKey,
      })
    )
    return sendJson(res, 200, data)
  }

  if (method === 'POST' && route === '/rpc/get-task-result') {
    const body = await readJsonBody<{ hostRef: string; taskId: string; hostRefs?: string[] }>(req)
    const refs = body.hostRefs?.length ? body.hostRefs : [body.hostRef]
    const data = await withRpcToken(
      session,
      ['host:message:invoke', 'host:task:read', 'host:wake:write'],
      refs,
      t => rpcClient.getTaskResult(t, body.hostRef, body.taskId)
    )
    return sendJson(res, 200, data)
  }

  if (method === 'POST' && route === '/rpc/get-host-status') {
    const body = await readJsonBody<{ hostRef: string; hostRefs?: string[] }>(req)
    const refs = body.hostRefs?.length ? body.hostRefs : [body.hostRef]
    const data = await withRpcToken(session, ['host:status:read'], refs, t =>
      rpcClient.getHostStatus(t, body.hostRef)
    )
    return sendJson(res, 200, data)
  }

  if (method === 'POST' && route === '/rpc/prewarm-host') {
    const body = await readJsonBody<{ hostRef: string; hostRefs?: string[] }>(req)
    const now = Date.now()
    const last = session.prewarmLastAt.get(body.hostRef) || 0
    if (now - last < 60_000) {
      return sendJson(res, 200, { requested: false, skipped: 'cooldown' })
    }
    session.prewarmLastAt.set(body.hostRef, now)
    const refs = body.hostRefs?.length ? body.hostRefs : [body.hostRef]
    try {
      const resData = await withRpcToken(
        session,
        ['host:message:invoke', 'host:task:read', 'host:wake:write'],
        refs,
        t => rpcClient.prewarmHost(t, body.hostRef)
      )
      return sendJson(res, 200, { requested: true, status: resData.status })
    } catch (error) {
      // Never throw on stateful hosts (409 not-stateless) or wake errors
      return sendJson(res, 200, {
        requested: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  if (method === 'POST' && route === '/rpc/get-host-activity') {
    const body = await readJsonBody<{
      hostRef: string
      limit?: number
      sinceEventId?: string
      hostRefs?: string[]
    }>(req)
    const refs = body.hostRefs?.length ? body.hostRefs : [body.hostRef]
    const data = await withRpcToken(session, ['host:activity:read'], refs, t =>
      rpcClient.getHostActivity(t, body.hostRef, {
        limit: body.limit,
        sinceEventId: body.sinceEventId,
      })
    )
    return sendJson(res, 200, data)
  }

  if (method === 'POST' && route === '/rpc/cancel-task') {
    const body = await readJsonBody<{ hostRef: string; taskId: string }>(req)
    await withRpcToken(
      session,
      ['host:message:invoke', 'host:task:read', 'host:wake:write'],
      [body.hostRef],
      t => rpcClient.cancelTask(t, body.hostRef, body.taskId)
    )
    return sendJson(res, 200, { ok: true })
  }

  if (method === 'POST' && route === '/rpc/approve-tool-call') {
    const body = await readJsonBody<{
      hostRef: string
      taskId: string
      toolCallId: string
      hostRefs?: string[]
      options?: { alwaysApprove?: boolean; shellAction?: ShellAction }
    }>(req)
    const refs = body.hostRefs?.length ? body.hostRefs : [body.hostRef]
    const data = await withRpcToken(session, ['host:approval:write', 'host:wake:write'], refs, t =>
      rpcClient.approveToolCall(
        t,
        body.hostRef,
        body.taskId,
        body.toolCallId,
        body.options?.alwaysApprove === true,
        body.options?.shellAction
      )
    )
    return sendJson(res, 200, data)
  }

  if (method === 'POST' && route === '/rpc/deny-tool-call') {
    const body = await readJsonBody<{
      hostRef: string
      taskId: string
      toolCallId: string
      reason: string
      hostRefs?: string[]
    }>(req)
    const refs = body.hostRefs?.length ? body.hostRefs : [body.hostRef]
    const data = await withRpcToken(session, ['host:approval:write', 'host:wake:write'], refs, t =>
      rpcClient.denyToolCall(t, body.hostRef, body.taskId, body.toolCallId, body.reason)
    )
    return sendJson(res, 200, data)
  }

  if (method === 'POST' && route === '/rpc/get-host-models') {
    const body = await readJsonBody<{ hostRef: string; chatId: string; hostRefs?: string[] }>(req)
    const refs = body.hostRefs?.length ? body.hostRefs : [body.hostRef]
    try {
      const data = await withRpcToken(
        session,
        ['host:session:read', 'host:wake:write'],
        refs,
        t => rpcClient.getHostModels(t, body.hostRef, body.chatId || ''),
        false
      )
      return sendJson(res, 200, data)
    } catch (error) {
      if (error instanceof ApiError && (error.status === 404 || error.status === 501)) {
        return sendJson(res, 200, null)
      }
      throw error
    }
  }

  if (method === 'POST' && route === '/rpc/set-host-model') {
    const body = await readJsonBody<{
      hostRef: string
      chatId: string
      model: string
      hostRefs?: string[]
      expectedRevision?: number
    }>(req)
    const refs = body.hostRefs?.length ? body.hostRefs : [body.hostRef]
    const data = await withRpcToken(
      session,
      ['host:model:write', 'host:wake:write'],
      refs,
      t => rpcClient.setHostModel(t, body.hostRef, body.chatId, body.model, body.expectedRevision),
      false
    )
    return sendJson(res, 200, data)
  }

  if (method === 'POST' && route === '/rpc/rename-session') {
    const body = await readJsonBody<{
      hostRef: string
      agent: string
      chatId: string
      title: string
    }>(req)
    const data = await withRpcToken(session, ['host:session:write'], [body.hostRef], t =>
      rpcClient.renameSession(t, body.hostRef, body.agent, body.chatId, body.title)
    )
    return sendJson(res, 200, data)
  }

  if (method === 'POST' && route === '/rpc/set-approval-mode') {
    const body = await readJsonBody<{
      hostRef: string
      agent: string
      chatId: string
      mode: ApprovalMode
    }>(req)
    const data = await withRpcToken(
      session,
      ['host:approval:write', 'host:wake:write'],
      [body.hostRef],
      t => rpcClient.setApprovalMode(t, body.hostRef, body.agent, body.chatId, body.mode)
    )
    return sendJson(res, 200, data)
  }

  if (method === 'POST' && route === '/rpc/get-context-breakdown') {
    const body = await readJsonBody<{
      hostRef: string
      agent: string
      chatId: string
      hostRefs?: string[]
    }>(req)
    const refs = body.hostRefs?.length ? body.hostRefs : [body.hostRef]
    const data = await withRpcToken(session, ['host:session:read', 'host:wake:write'], refs, t =>
      rpcClient.getContextBreakdown(t, body.hostRef, body.agent, body.chatId)
    )
    return sendJson(res, 200, data)
  }

  if (method === 'POST' && route === '/rpc/list-servers') {
    const body = await readJsonBody<{ hostRefs?: string[] }>(req)
    const catalog = session.cachedCatalog || (await buildAccessCatalog(session))
    const refs = body.hostRefs?.length ? body.hostRefs : catalog.agentNames
    if (!refs.length) return sendJson(res, 200, { servers: [] })
    const data = await withRpcToken(session, ['mcp:servers:list'], refs, t =>
      rpcClient.listServers(t)
    )
    return sendJson(res, 200, data)
  }

  if (method === 'POST' && route === '/rpc/list-connectors') {
    const catalog = session.cachedCatalog || (await buildAccessCatalog(session))
    const refs = catalog.agentNames
    if (!refs.length) return sendJson(res, 200, { connectors: [] })
    const data = await withRpcToken(session, ['mcp:servers:list'], refs, t =>
      rpcClient.getConnectors(t)
    )
    return sendJson(res, 200, data)
  }

  if (method === 'POST' && route === '/rpc/list-artifacts') {
    const body = await readJsonBody<{ hostRef: string; hostRefs?: string[] }>(req)
    const refs = body.hostRefs?.length ? body.hostRefs : [body.hostRef]
    const data = await withRpcToken(
      session,
      ['host:activity:read', 'host:task:read', 'host:wake:write'],
      refs,
      t => rpcClient.listArtifacts(t, body.hostRef)
    )
    return sendJson(res, 200, data)
  }

  if (method === 'POST' && route === '/rpc/download-artifact') {
    const body = await readJsonBody<{ hostRef: string; filename: string; hostRefs?: string[] }>(req)
    const refs = body.hostRefs?.length ? body.hostRefs : [body.hostRef]
    const buf = await withRpcToken(
      session,
      ['host:activity:read', 'host:task:read', 'host:wake:write'],
      refs,
      t => rpcClient.downloadArtifact(t, body.hostRef, body.filename)
    )
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
    res.end(buf)
    return
  }

  if (method === 'GET' && route === '/rpc/token-metadata') {
    return sendJson(res, 200, session.rpcTokens.getMetadata())
  }

  // ---------------- REAL-TIME SSE STREAMS (ZERO LEAKS) ----------------
  if (method === 'GET' && route === '/sse/task-progress') {
    const hostRef = url.searchParams.get('hostRef') || ''
    const taskId = url.searchParams.get('taskId') || ''
    const sse = startSse(res)
    const ac = new AbortController()
    req.on('close', () => {
      ac.abort()
      sse.close()
    })

    const ALLOWED = new Set([
      'tool_start',
      'tool_complete',
      'tool_progress',
      'llm_in_progress',
      'suspended',
      'heartbeat',
    ])

    void (async () => {
      let attempts = 0
      while (!ac.signal.aborted && attempts < 3) {
        attempts += 1
        try {
          const token = requireToken(session)
          const rpc = await session.rpcTokens.getOrIssue(token, ['host:activity:read'], [hostRef])
          let done = false
          await rpcClient.openTaskProgressStream(
            rpc.token,
            hostRef,
            taskId,
            evt => {
              if (ac.signal.aborted) return
              if (evt.event === 'waiting') {
                sse.send({ type: 'waiting', taskId, hostRef })
              } else if (evt.event === 'open') {
                sse.send({ type: 'open', taskId, hostRef })
              } else if (evt.event === 'done') {
                sse.send({ type: 'terminal', data: { taskId, status: 'completed' } })
                done = true
                ac.abort()
              } else if (evt.event === 'terminal') {
                sse.send({ type: 'terminal', data: evt.data })
                done = true
                ac.abort()
              } else if (evt.event === 'auth-expired') {
                session.rpcTokens.clear()
              } else if (evt.event === 'error') {
                sse.send({ type: 'error', message: 'Task progress stream error', data: evt.data })
                done = true
                ac.abort()
              } else if (ALLOWED.has(evt.event)) {
                sse.send({ type: evt.event, data: evt.data })
              }
            },
            ac.signal
          )
          if (done || ac.signal.aborted) break
        } catch (err) {
          if (ac.signal.aborted) break
          if (err instanceof ApiError && err.status === 401) {
            session.rpcTokens.clear()
          }
          await new Promise(r => setTimeout(r, 600 * attempts))
        }
      }
      if (!ac.signal.aborted) {
        sse.send({ type: 'gone', reason: 'stream_ended' })
      }
      sse.close()
    })()
    return
  }

  if (method === 'GET' && route === '/sse/host-status') {
    const hostRef = url.searchParams.get('hostRef') || ''
    const sse = startSse(res)
    const ac = new AbortController()
    req.on('close', () => {
      ac.abort()
      sse.close()
    })
    void (async () => {
      let backoff = 1000
      while (!ac.signal.aborted) {
        try {
          const token = requireToken(session)
          const rpc = await session.rpcTokens.getOrIssue(token, ['host:status:read'], [hostRef])
          backoff = 1000
          await rpcClient.openHostStatusStream(
            rpc.token,
            hostRef,
            evt => {
              if (ac.signal.aborted) return
              if (evt.event === 'open') {
                sse.send({ type: 'open', hostRef, observedAt: new Date().toISOString() })
              } else if (evt.event === 'status') {
                sse.send({ type: 'status', status: evt.data })
              } else if (evt.event === 'auth-expired') {
                session.rpcTokens.clear()
              }
            },
            ac.signal
          )
        } catch (err) {
          if (ac.signal.aborted) break
          if (err instanceof ApiError && err.status === 401) session.rpcTokens.clear()
          await new Promise(r => setTimeout(r, backoff))
          backoff = Math.min(15_000, backoff * 2)
        }
      }
      sse.close()
    })()
    return
  }

  if (method === 'GET' && route === '/sse/host-activity') {
    const hostRef = url.searchParams.get('hostRef') || ''
    const sse = startSse(res)
    const ac = new AbortController()
    req.on('close', () => {
      ac.abort()
      sse.close()
    })
    void (async () => {
      let backoff = 1000
      while (!ac.signal.aborted) {
        try {
          const token = requireToken(session)
          const rpc = await session.rpcTokens.getOrIssue(token, ['host:activity:read'], [hostRef])
          backoff = 1000
          await rpcClient.openHostActivityStream(
            rpc.token,
            hostRef,
            evt => {
              if (ac.signal.aborted) return
              if (evt.event === 'open') {
                sse.send({ type: 'open', hostRef, observedAt: new Date().toISOString() })
              } else if (evt.event === 'activity') {
                sse.send({ type: 'activity', activity: evt.data })
              } else if (evt.event === 'auth-expired') {
                session.rpcTokens.clear()
              }
            },
            ac.signal
          )
        } catch (err) {
          if (ac.signal.aborted) break
          if (err instanceof ApiError && err.status === 401) session.rpcTokens.clear()
          await new Promise(r => setTimeout(r, backoff))
          backoff = Math.min(15_000, backoff * 2)
        }
      }
      sse.close()
    })()
    return
  }

  if (method === 'GET' && route === '/sse/notifications') {
    const sse = startSse(res)
    const ac = new AbortController()
    req.on('close', () => {
      ac.abort()
      sse.close()
    })
    void (async () => {
      let backoff = 1500
      while (!ac.signal.aborted) {
        try {
          const token = requireToken(session)
          backoff = 1500
          await authClient.openWorkflowNotificationStream(
            token,
            evt => {
              if (!ac.signal.aborted) sse.send(evt)
            },
            ac.signal
          )
        } catch {
          if (ac.signal.aborted) break
          await new Promise(r => setTimeout(r, backoff))
          backoff = Math.min(15_000, backoff * 2)
        }
      }
      sse.close()
    })()
    return
  }

  // ---------------- CANONICAL ChatStore (SCOPED PER USER + ENV) ----------------
  if (method === 'POST' && route.startsWith('/chat/')) {
    const store = getChatStore(session)
    const op = route.slice('/chat/'.length)
    const body = await readJsonBody<Record<string, unknown>>(req)

    switch (op) {
      case 'list':
        return sendJson(res, 200, await store.listChats(String(body.agentRef)))
      case 'create':
        return sendJson(
          res,
          200,
          await store.createChat(String(body.agentRef), String(body.chatId))
        )
      case 'rename':
        await store.renameChat(String(body.agentRef), String(body.chatId), String(body.title))
        return sendJson(res, 200, { ok: true })
      case 'get-binding-generation':
        return sendJson(res, 200, { generation: session.bindingGeneration })
      case 'capture-delete-fence': {
        const expected = body.expectedAuthorityScope as ChatAuthorityScope
        const fence: ChatDeleteFence = {
          bindingGeneration: session.bindingGeneration,
          authorityScope: expected,
        }
        return sendJson(res, 200, fence)
      }
      case 'delete': {
        const fence = body.fence as ChatDeleteFence
        return sendJson(
          res,
          200,
          await store.deleteChat(String(body.agentRef), String(body.chatId), fence.authorityScope)
        )
      }
      case 'load-messages':
        return sendJson(
          res,
          200,
          await store.loadMessages(
            String(body.agentRef),
            String(body.chatId),
            body.limit as number | undefined,
            body.offset as number | undefined
          )
        )
      case 'append-messages':
        await store.appendMessages(
          String(body.agentRef),
          String(body.chatId),
          (body.messages as never[]) || []
        )
        return sendJson(res, 200, { ok: true })
      case 'upsert-messages':
        await store.upsertMessages(
          String(body.agentRef),
          String(body.chatId),
          (body.messages as never[]) || []
        )
        return sendJson(res, 200, { ok: true })
      case 'remove-messages':
        return sendJson(res, 200, {
          removed: await store.removeMessages(
            String(body.agentRef),
            String(body.chatId),
            (body.messageIds as string[]) || []
          ),
        })
      case 'replace-messages':
        await store.replaceMessages(
          String(body.agentRef),
          String(body.chatId),
          (body.messages as never[]) || [],
          (body.options as Record<string, unknown>) || {}
        )
        return sendJson(res, 200, { ok: true })
      case 'backfill-counters':
        await store.backfillChatCounters(
          String(body.agentRef),
          String(body.chatId),
          (body.messages as never[]) || []
        )
        return sendJson(res, 200, { ok: true })
      case 'get-last-active':
        return sendJson(res, 200, {
          chatId: await store.getLastActiveChatId(String(body.agentRef)),
        })
      case 'set-last-active':
        await store.setLastActiveChatId(String(body.agentRef), String(body.chatId))
        return sendJson(res, 200, { ok: true })
      case 'get-index':
        return sendJson(res, 200, await store.getIndex(String(body.agentRef)))
      case 'reconcile-server-sessions':
        return sendJson(res, 200, {
          updated: await store.upsertServerSessions(
            String(body.agentRef),
            (body.sessions as Array<{ chatId: string; lastActivityAt?: string; title?: string }>) ||
              []
          ),
        })
      case 'dismiss-onboarding':
        await store.setOnboardingDismissed(String(body.agentRef), true)
        return sendJson(res, 200, { ok: true })
      case 'mark-unread-terminal':
        await store.markUnreadTerminal(String(body.agentRef), String(body.chatId))
        return sendJson(res, 200, { ok: true })
      case 'clear-unread-terminal':
        await store.clearUnreadTerminal(String(body.agentRef), String(body.chatId))
        return sendJson(res, 200, { ok: true })
      default:
        return sendJson(res, 404, { error: `Unknown chat op: ${op}` })
    }
  }

  // These file operations reuse the canonical desktop GFS protocol client.
  if (
    url.pathname.startsWith('/bff/gfs/') &&
    !['/gfs/list-accessible', '/gfs/list-children', '/gfs/resolve'].includes(route)
  ) {
    const tokenAtStart = requireToken(session)
    const baseAtStart = config.externalRestApiBaseUrl
    return handleGfsRoute(req, res, url, {
      sid: session.sid,
      token: requireToken(session),
      client: gfsClient,
      baseUrl: () => config.externalRestApiBaseUrl,
      assertCurrent: () => {
        if (
          !session.sessionToken ||
          session.sessionToken !== tokenAtStart ||
          config.externalRestApiBaseUrl !== baseAtStart
        )
          throw new Error('Upload canceled because the workspace changed.')
      },
      readBody: () => readJsonBody(req),
      json: value => sendJson(res, 200, value),
    })
  }

  // ---------------- BASIC READ-ONLY EVENDRIVE (GFS) ----------------
  if (method === 'POST' && route === '/gfs/list-accessible') {
    const token = requireToken(session)
    const body = await readJsonBody<{ drive?: string; cursor?: string }>(req)
    const data = await gfsClient.listAccessible(token, { drive: body.drive, cursor: body.cursor })
    return sendJson(res, 200, data)
  }

  if (method === 'POST' && route === '/gfs/list-children') {
    const token = requireToken(session)
    const body = await readJsonBody<{ resourceId: string; drive?: string; cursor?: string }>(req)
    const data = await gfsClient.listChildren(body.resourceId, token, {
      drive: body.drive,
      cursor: body.cursor,
    })
    return sendJson(res, 200, data)
  }

  if (method === 'POST' && route === '/gfs/resolve') {
    const token = requireToken(session)
    const body = await readJsonBody<{ uri: string }>(req)
    const data = await gfsClient.resolveUri(body.uri, token)
    return sendJson(res, 200, data)
  }

  // ---------------- WORKFLOW APPROVALS & PREFS ----------------
  if (method === 'GET' && route === '/approvals/pending') {
    const token = requireToken(session)
    const data = await authClient.listPendingWorkflowApprovals(token)
    return sendJson(res, 200, data.items || [])
  }

  if (method === 'POST' && route === '/approvals/decide') {
    const token = requireToken(session)
    const body = await readJsonBody<{
      approvalId: string
      decision: 'approve' | 'deny'
      note?: string
    }>(req)
    const data = await authClient.decideWorkflowApproval(
      token,
      body.approvalId,
      body.decision,
      body.note
    )
    return sendJson(res, 200, data)
  }

  if (method === 'GET' && route === '/notification-preferences') {
    const token = requireToken(session)
    return sendJson(res, 200, await authClient.getNotificationPreferences(token))
  }

  return sendJson(res, 404, { error: `Unknown BFF route: ${method} ${route}` })
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || `${HOST}:${PORT}`}`)
  if (url.pathname.startsWith('/admin-upstream/')) {
    proxyAdminRequest(req, res, url, getAdminConsoleUrl())
    return
  }
  if (
    url.pathname === '/control-api' ||
    url.pathname.startsWith('/control-api/') ||
    url.pathname === '/brand' ||
    url.pathname.startsWith('/brand/')
  ) {
    req.url = '/console' + req.url
    proxyConsoleRequest(req, res)
    return
  }
  if (url.pathname === '/console' || url.pathname.startsWith('/console/')) {
    proxyConsoleRequest(req, res)
    return
  }
  if (url.pathname.startsWith('/bff/')) {
    void handleBff(req, res, url).catch(err => sendError(res, err))
    return
  }
  serveStatic(req, res, url.pathname)
})

// Forward Next dev's HMR WebSocket without exposing the internal console port.
server.on('upgrade', (req, socket, head) => {
  if (!(req.url || '').startsWith('/console/')) {
    socket.destroy()
    return
  }
  const target = new URL(process.env.WEB_POC_CONSOLE_LOCAL_URL || 'http://127.0.0.1:18889')
  const upstream = http.request(new URL(req.url || '/', target), {
    headers: { ...req.headers, host: target.host },
  })
  upstream.on('upgrade', (response, upstreamSocket, upstreamHead) => {
    socket.write(`HTTP/1.1 ${response.statusCode} Switching Protocols\r\n`)
    for (const [name, value] of Object.entries(response.headers)) {
      if (value) socket.write(`${name}: ${Array.isArray(value) ? value.join(', ') : value}\r\n`)
    }
    socket.write('\r\n')
    if (head.length) upstreamSocket.write(head)
    if (upstreamHead.length) socket.write(upstreamHead)
    socket.pipe(upstreamSocket).pipe(socket)
    socket.on('error', () => upstreamSocket.destroy())
    upstreamSocket.on('error', () => socket.destroy())
    socket.on('close', () => upstreamSocket.destroy())
  })
  upstream.on('error', () => socket.destroy())
  upstream.on('response', () => socket.destroy())
  upstream.end()
})

async function boot(): Promise<void> {
  if (config.externalRestApiBaseUrl && !config.rpcProxyBaseUrl) {
    await configureEnvironment(config.externalRestApiBaseUrl)
  }
  server.listen(PORT, HOST, () => {
    console.log(`[web-bff] Evenfire Web App POC listening on http://${HOST}:${PORT}`)
    console.log(
      `[web-bff] Upstream REST=${config.externalRestApiBaseUrl || '(configure in login UI)'} RPC=${config.rpcProxyBaseUrl || '(auto-discovered on setup)'}`
    )
  })
}

process.once('SIGTERM', () => {
  void stopGfsUploads().finally(() => process.exit(0))
})
void boot()
