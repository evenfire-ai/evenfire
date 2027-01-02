// @vitest-environment jsdom
import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import {
  act,
  cleanup as cleanupDom,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { createHash } from 'node:crypto'
import { type Server, createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { GfsServingHandler, type ServingDeps } from '../../../gfs-controller/src/api/serve.js'
import { PermissionClient } from '../../../gfs-controller/src/authz/permissionClient.js'
import { PgBlobStagingStore } from '../../../gfs-controller/src/db/blobStaging.js'
import { GfsWriteService } from '../../../gfs-controller/src/db/writeStore.js'
import { RateLimiter } from '../../../gfs-controller/src/quota/rateLimit.js'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
} from '../../testSupport/appService.nativeCommitTestHarness.js'
import { testSessionMe } from '../../testSupport/authTestFixtures.js'
import { testSessionToken } from '../../testSupport/sessionTokens.js'
import { desktopQueryKeys } from '../../ui/src/hooks/domain/queryKeys.js'
import { EditorDocumentOwner } from '../../ui/src/lib/editor/documentOwner.js'
import { EditorWorkspacePage } from '../../ui/src/pages/EditorWorkspacePage.js'

afterEach(async () => {
  cleanupDom()
  vi.unstubAllGlobals()
  await Promise.all([...loopbackServers].map(server => closeLoopback(server)))
  await cleanupNativeCommitTestHarness()
})

const loopbackServers = new Set<Server>()

class ResponseSink extends Writable {
  statusCode = 0
  headers: Record<string, string> = {}
  headersSent = false
  private chunks: Buffer[] = []
  writeHead(status: number, headers?: Record<string, string>): this {
    this.statusCode = status
    this.headersSent = true
    if (headers) Object.assign(this.headers, headers)
    return this
  }
  setHeader(name: string, value: string): this {
    this.headers[name] = value
    return this
  }
  _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    done: (error?: Error | null) => void
  ): void {
    this.chunks.push(Buffer.from(chunk))
    done()
  }
  body(): string {
    return Buffer.concat(this.chunks).toString('utf8')
  }
}

async function listenOnLoopback(app: Parameters<typeof createServer>[0]): Promise<{
  server: Server
  origin: string
}> {
  const server = createServer(app)
  server.listen(0, '127.0.0.1')
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve)
    server.once('error', reject)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('expected loopback TCP server')
  loopbackServers.add(server)
  return { server, origin: `http://127.0.0.1:${address.port}` }
}

async function closeLoopback(server: Server | undefined): Promise<void> {
  if (!server?.listening) return
  server.closeAllConnections()
  await new Promise<void>((resolve, reject) => {
    server.close(error => {
      loopbackServers.delete(server)
      if (error) reject(error)
      else resolve()
    })
  })
}

function allowRoute(_request: unknown, _response: unknown, next: () => void): void {
  next()
}

it('runs explicit editor Saves through the real server permission and conditional-write code with controlled storage', async () => {
  const { service, runtimeConfig, restA } = await createNativeCommitTestHarness()
  const nodeFetch = globalThis.fetch.bind(globalThis)
  let controlApiOrigin = ''
  let controlApiServer: Server | undefined
  let externalRestServer: Server | undefined
  const relayStatuses: number[] = []
  const controlApiCalls: Array<{ method: string; path: string; ifMatch: unknown }> = []
  vi.doMock('../../../external-rest-api/src/authToken.js', () => ({
    verifyToken: (token: string) =>
      token === testSessionToken('fixture-session-token')
        ? {
            userId: 'user-1',
            email: 'user@example.test',
            teamId: null,
            role: 'member',
            exp: 9_999_999_999,
          }
        : null,
  }))
  // External REST's real Control API client reads its upstream origin and service identity from
  // this config, so the relay below dispatches through the production client (path guard,
  // status/body mapping, header allowlist and the non-JSON 502 conversion) to the loopback
  // Control API this test starts.
  vi.doMock('../../../external-rest-api/src/config.js', () => ({
    config: new Proxy(
      {},
      {
        get: (_target, key: string | symbol) =>
          key === 'controlApiBaseUrl'
            ? controlApiOrigin
            : key === 'controlApiServiceToken'
              ? 'fixture-service-token'
              : key === 'controlApiServiceName'
                ? 'external-rest-api'
                : 1_000,
      }
    ),
  }))
  vi.doMock('../../../control-api/src/config.js', () => ({
    config: new Proxy(
      { gfscWriteBaseUrl: 'http://gfsc-write.local', gfscProxyTimeoutMs: 300_000 },
      { get: (target, key: string | symbol) => Reflect.get(target, key) ?? 1_000 }
    ),
  }))
  vi.doMock('../../../control-api/src/db.js', () => ({
    pool: { query: async () => ({ rows: [] }) },
    rateLimitPool: { query: async () => ({ rows: [] }) },
    withTransaction: async (run: (client: unknown) => unknown) =>
      run({ query: async () => ({ rows: [] }) }),
  }))
  vi.doMock('../../../control-api/src/auth/gfsToken.js', () => ({
    GFS_DELETE_SCOPE: 'gfs.delete',
    GFS_READ_SCOPE: 'gfs.read',
    GFS_WRITE_SCOPE: 'gfs.write',
    signGfsToken: vi.fn(() => ({ token: 'fixture-gfs-token' })),
  }))
  vi.doMock('../../../control-api/src/gfs/externalAuthority.js', () => ({
    ExternalGfsAuthorityError: class ExternalGfsAuthorityError extends Error {
      constructor(
        readonly status: number,
        readonly code: string
      ) {
        super(code)
      }
    },
    attachExternalGfsAuthority: async (request: any, _response: unknown, next: () => void) => {
      request.gfsAuthority = {
        kind: 'user-session',
        desktopUserId: 'user-1',
        tokenSubject: 'user-1',
      }
      next()
    },
    attachExternalGfsUserLifecycle: async (
      _request: unknown,
      _response: unknown,
      next: () => void
    ) => {
      next()
    },
    signCurrentExternalGfsUserToken: async () => ({
      token: 'fixture-gfs-token',
      expiresInSeconds: 300,
    }),
  }))
  vi.doMock('../../../control-api/src/middleware/externalSessionAuth.js', () => ({
    requireValidExternalSessionToken: (request: any, response: any, next: () => void) => {
      if (request.header('x-user-session-token') !== testSessionToken('fixture-session-token')) {
        response.status(401).json({ error: 'Unauthorized' })
        return
      }
      const claims = { userId: 'user-1', teamId: null, role: 'member' }
      request.externalAuth = claims
      request.externalSessionAuthentication = {
        status: 'authenticated',
        claims,
        authorityContext: { contract: 'v1' },
      }
      next()
    },
  }))
  vi.doMock('../../../control-api/src/middleware/externalGfsRateLimit.js', () => ({
    externalGfsClassRlPerMin: () => 1_000,
    externalGfsPreResolutionRateLimit: allowRoute,
    externalGfsResolvedActorBucketKey: () => 'fixture-actor',
    externalGfsResolvedOperationRateLimit: allowRoute,
    externalGfsSourceIp: () => '127.0.0.1',
    externalGfsTokenUserBucketKey: () => 'fixture-user',
    reportEdgeBackstopDenial: vi.fn(),
  }))
  vi.doMock('../../../control-api/src/middleware/rateLimitMiddleware.js', () => ({
    rateLimitMiddleware: () => allowRoute,
  }))
  vi.doMock('../../../control-api/src/middleware/gfsUploadAdmission.js', () => ({
    createObservedGfsUploadPartBody: vi.fn(),
    gfsUploadAdmission: allowRoute,
  }))
  vi.doMock('../../../control-api/src/gfs/externalGfsRead.js', () => ({
    mintExternalGfsReadToken: vi.fn(),
  }))
  vi.doMock('../../../control-api/src/routes/gfs/grants.js', () => ({
    GfsGrantError: class GfsGrantError extends Error {},
    UUID_RE: /^[0-9a-f-]+$/i,
    driveOf: (value: unknown) => (typeof value === 'string' ? value : 'main'),
    handleGrantDelete: allowRoute,
    handleGrantListForCaller: allowRoute,
    handleGrantWrite: allowRoute,
    heldPermissions: vi.fn(),
    resolveCaller: vi.fn(),
    sendGfsGrantError: vi.fn(),
  }))
  vi.doMock('../../../control-api/src/routes/gfs/resources.js', () => ({ handlePatch: allowRoute }))
  vi.doMock('../../../control-api/src/routes/gfs/shares.js', () => ({
    handleShareDelete: allowRoute,
    handleShareListForCaller: allowRoute,
    handleShareWrite: allowRoute,
  }))
  vi.doMock('../../../control-api/src/routes/gfs/token.js', () => ({
    GFS_DEFAULT_DRIVE: 'main',
    parseRequestedGfsScopes: () => ['gfs.read', 'gfs.write'],
  }))
  vi.doMock('../../../control-api/src/services/directory/index.js', () => ({
    getUserAgents: async () => [],
  }))
  vi.doMock(
    '../../../control-api/src/services/workflows/workflowAuthorityBindingService.js',
    () => ({
      WorkflowAuthorityError: class WorkflowAuthorityError extends Error {},
      requireWorkflowActionAuthority: allowRoute,
    })
  )
  vi.doMock('../../../control-api/src/middleware/controlUIAuth.js', () => ({
    requireAuthForControlUI: allowRoute,
  }))
  const externalRestRequire = createRequire(
    resolve(process.cwd(), '../external-rest-api/package.json')
  )
  const express: any = externalRestRequire('express')
  const [{ createExternalGfsRouter }, { createGfsRouter }] = await Promise.all([
    import('../../../control-api/src/routes/external/gfs.js'),
    import('../../../external-rest-api/src/routes/gfs.js'),
  ])
  const controlApiApp = express()
  controlApiApp.use(express.json())
  controlApiApp.use(createExternalGfsRouter())
  const controlApiListening = await listenOnLoopback(controlApiApp)
  controlApiServer = controlApiListening.server
  controlApiOrigin = controlApiListening.origin
  const externalRestApp = express()
  externalRestApp.use(express.json())
  externalRestApp.use('/api/v1', createGfsRouter())
  const externalRestListening = await listenOnLoopback(externalRestApp)
  externalRestServer = externalRestListening.server
  const state = service as unknown as {
    sessionToken: string
    me: ReturnType<typeof testSessionMe>
    sandboxUiSessionEpoch: number
  }
  state.sessionToken = testSessionToken('fixture-session-token')
  state.me = testSessionMe({ teamId: 'team-a' })
  const handlers = new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>()
  vi.doMock('electron', () => ({
    BrowserWindow: { fromWebContents: vi.fn(), getAllWindows: vi.fn(() => []) },
    Notification: vi.fn(),
    app: { on: vi.fn(), getPath: vi.fn(), getVersion: vi.fn() },
    clipboard: { writeText: vi.fn() },
    dialog: { showSaveDialog: vi.fn() },
    ipcMain: {
      handle: (channel: string, handler: (event: unknown, payload: unknown) => Promise<unknown>) =>
        handlers.set(channel, handler),
      on: vi.fn(),
    },
    shell: { openExternal: vi.fn() },
  }))
  const { registerEditorIpcHandlers } = await import('../ipc.js')
  const sender = {
    mainFrame: { frameToken: 'fixture-frame' },
    isDestroyed: () => false,
    isCrashed: () => false,
  }
  registerEditorIpcHandlers(
    service as never,
    () => ({ webContents: sender, isDestroyed: () => false }) as never
  )
  const event = {
    sender,
    senderFrame: { url: 'file:///fixture/index.html', frameToken: 'fixture-frame' },
  }
  const handler = handlers.get('gfs:editorSave')!
  const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const parentId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
  let version = 0
  let size = 4
  let persistedText = 'base'
  let updates = 0
  const staged: Buffer[] = []
  const deleted: string[] = []
  const row = () => ({
    resource_id: resourceId,
    drive: 'main',
    parent_resource_id: parentId,
    name: 'note.txt',
    kind: 'file',
    path_cache: '/note.txt',
    version,
    bytes: size,
    blob_key: null,
    content_sha256: null,
    deleted_at: null,
    updated_at: new Date('2026-01-01T00:00:00.000Z'),
  })
  const client = {
    async query(sql: string, values: unknown[] = []) {
      if (sql.includes('UPDATE gfs_blob_manifests') && sql.includes("'committed'"))
        return { rows: [{ blob_key: values[0] }] }
      if (
        sql.includes('INSERT INTO gfs_blob_manifests') ||
        sql.includes('DELETE FROM gfs_blob_manifests')
      )
        return { rows: [] }
      if (sql.includes('FOR UPDATE')) return { rows: [row()] }
      if (sql.includes('UPDATE gfs_resources')) {
        updates += 1
        version += 1
        size = Number(values[2])
        persistedText = staged[staged.length - 1]!.toString('utf8')
        return { rows: [{ ...row(), blob_key: values[3], content_sha256: values[4] }] }
      }
      if (sql.includes('SELECT') && sql.includes('blob_key = $3')) return { rows: [] }
      throw new Error(`unexpected controlled transaction query: ${sql}`)
    },
  }
  const manifests = new PgBlobStagingStore({ query: async () => ({ rows: [] }) } as never)
  const blobs = {
    async writeImmutable(id: string, generation: string, data: Buffer) {
      staged.push(Buffer.from(data))
      return {
        blobKey: `${id.replaceAll('-', '')}/${generation}`,
        bytes: data.length,
        contentSha256: createHash('sha256').update(data).digest('hex'),
      }
    },
    async verify() {},
    async deleteByKey(key: string) {
      deleted.push(key)
    },
    async deleteLegacyFlat() {},
  }
  let nextGeneration = 0
  const writes = new GfsWriteService(
    { transaction: async (fn: (value: typeof client) => Promise<unknown>) => fn(client) } as never,
    blobs as never,
    manifests,
    {
      resourceId: () => resourceId,
      generation: () => `11111111-1111-4111-8111-${String(++nextGeneration).padStart(12, '0')}`,
      requestId: () => '22222222-2222-4222-8222-222222222222',
    }
  )
  let grantRead = true
  let grantWrite = true
  const permissionDb = {
    async query(sql: string, values?: unknown[]) {
      if (sql.includes('WITH RECURSIVE'))
        return {
          rows: ((values?.[1] as string[]) ?? []).map(id => ({
            requested_resource_id: id,
            resource_id: resourceId,
          })),
        }
      if (sql.includes('FROM gfs_grants'))
        return {
          rows: [
            {
              resource_id: resourceId,
              subject_type: 'user',
              subject_id: 'user-1',
              permissions: [...(grantRead ? ['read'] : []), ...(grantWrite ? ['write'] : [])],
              inherit: false,
            },
          ],
        }
      if (sql.includes('FROM gfs_shares')) return { rows: [] }
      throw new Error(`unexpected controlled permission query: ${sql}`)
    },
  }
  const audits: unknown[] = []
  const audit = {
    record: async (value: unknown) => {
      audits.push(value)
    },
  }
  const permissions = new PermissionClient(permissionDb as never, audit as never)
  const context = {
    drive: 'main',
    subjects: ['user:user-1'],
    isOperator: false,
    primarySubject: 'user-1',
  }
  const readDecision = await permissions.authorize(context, resourceId, 'read')
  const writeDecision = await permissions.authorize(context, resourceId, 'write')
  expect(readDecision.allowed).toBe(true)
  expect(writeDecision.allowed).toBe(true)
  const server = new GfsServingHandler({
    verifyToken: () => ({
      sub: 'user-1',
      drive: 'main',
      scopes: ['gfs.read', 'gfs.write'],
      pathBindings: [],
      iat: 0,
      exp: 0,
    }),
    resolveContext: async () => ({
      drive: 'main',
      subjects: ['user:user-1'],
      isOperator: false,
      primarySubject: 'user-1',
    }),
    authorize: (
      context: Parameters<ServingDeps['authorize']>[0],
      rid: string,
      operation: Parameters<ServingDeps['authorize']>[2]
    ) => permissions.authorize(context, rid, operation),
    audit: audit as never,
    writeService: writes,
    store: { getResource: async () => null, listChildren: async () => [] },
    blobs: { read: async () => Readable.from([]) },
    rateLimit: {
      reads: new RateLimiter({ limit: 1_000_000, windowMs: 60_000 }),
      writes: new RateLimiter({ limit: 1_000_000, windowMs: 60_000 }),
    },
  } as never)
  const responses: number[] = []
  const producerBodies: string[] = []
  const relayBodies: unknown[] = []
  let ingressHtmlStatus: number | undefined
  const conditionalVersions: number[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const actualUrl = new URL(String(url))
      if (actualUrl.hostname === 'gfsc-write.local') {
        expect(init?.method).toBe('PUT')
        expect(actualUrl.pathname).toBe(`/v1/resources/${resourceId.replaceAll('-', '')}/content`)
        conditionalVersions.push(JSON.parse(String(init?.body)).ifMatch)
        const request = Readable.from([
          Buffer.from(String(init?.body)),
        ]) as unknown as IncomingMessage
        request.url = actualUrl.pathname
        request.method = init?.method ?? 'GET'
        request.headers = Object.fromEntries(new Headers(init?.headers).entries())
        const sink = new ResponseSink()
        expect(await server.tryHandle(request, sink as unknown as ServerResponse)).toBe(true)
        responses.push(sink.statusCode)
        producerBodies.push(sink.body())
        return new Response(sink.body(), { status: sink.statusCode, headers: sink.headers })
      }
      if (actualUrl.origin === controlApiOrigin) {
        // External REST's real client dispatching to the loopback Control API.
        const forwarded =
          typeof init?.body === 'string' ? (JSON.parse(init.body) as { ifMatch?: unknown }) : {}
        controlApiCalls.push({
          method: String(init?.method),
          path: actualUrl.pathname,
          ifMatch: forwarded.ifMatch,
        })
        if (ingressHtmlStatus !== undefined) {
          // The ingress in front of Control API answers some failures with its own HTML page
          // (see ControlApiNonJsonResponseError); Control API itself is never reached.
          const status = ingressHtmlStatus
          ingressHtmlStatus = undefined
          return new Response('<html><body>Service Temporarily Unavailable</body></html>', {
            status,
            headers: { 'content-type': 'text/html' },
          })
        }
        return nodeFetch(url, init)
      }
      expect(actualUrl.origin).toBe(restA)
      const target = new URL(
        `${actualUrl.pathname}${actualUrl.search}`,
        externalRestListening.origin
      )
      const response = await nodeFetch(target, init)
      relayStatuses.push(response.status)
      relayBodies.push(JSON.parse(await response.clone().text()))
      Object.defineProperty(response, 'url', { value: String(url) })
      return response
    })
  )
  const editorService = {
    environmentKey: runtimeConfig.getActiveEnvKey(),
    restRouteBase: restA,
    configuredRpcOrigin: new URL(runtimeConfig.config.rpcProxyBaseUrl).origin,
  }
  const documentOwner = new EditorDocumentOwner()
  documentOwner.publish(
    {
      authenticated: true,
      me: state.me,
      sessionGeneration: 0,
      sandboxUiSessionEpoch: state.sandboxUiSessionEpoch,
      editorService,
    } as never,
    documentOwner.capture()
  )
  const workspace = documentOwner.getWorkspace()!
  let holdNextRead = false
  let heldReadReady = false
  let releaseHeldRead!: () => void
  const heldRead = new Promise<void>(resolve => {
    releaseHeldRead = resolve
  })
  const read = vi.fn(async () => {
    const result = (await permissions.authorize(context, resourceId, 'read')).allowed
      ? {
          kind: 'content' as const,
          text: persistedText,
          version,
          bytes: new TextEncoder().encode(persistedText),
          codec: { bom: false, newline: 'lf' as const },
          resource: { resourceId, drive: 'main', name: 'note.txt' } as never,
        }
      : { kind: 'failure' as const, reason: 'denied' as const }
    if (holdNextRead) {
      holdNextRead = false
      heldReadReady = true
      await heldRead
    }
    return result
  })
  const admitted = documentOwner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    { drive: 'main', resourceId },
    () => true,
    {
      read,
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (admitted.kind !== 'admitted') throw new Error('expected admitted editor')
  const owner = admitted.entry.value.reader
  const input = {
    workspace: workspace.workspace.identity,
    entryIncarnation: admitted.entry.id,
    requestId: '33333333-3333-4333-8333-333333333333',
    drive: 'main',
    resourceId,
  }
  const affordances = vi.fn(async () => {
    const held: string[] = []
    if ((await permissions.authorize(context, resourceId, 'read')).allowed) held.push('read')
    if ((await permissions.authorize(context, resourceId, 'write')).allowed) held.push('write')
    return { held, isOperator: false }
  })
  ;(service as unknown as { gfsClient: { affordances: typeof affordances } }).gfsClient = {
    affordances,
  }
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  let deliveries = 0
  const stopDeliveryCount = queryClient.getQueryCache().subscribe(event => {
    if (event.type === 'updated' && event.action.type === 'success' && !event.action.manual)
      deliveries += 1
  })
  documentOwner.bindReadRestrictionIngress(queryClient, error => {
    throw error
  })
  const send = vi.fn(
    (
      snapshot: { text: string; ifMatch: number; codec: { bom: boolean; newline: 'lf' | 'crlf' } },
      budget: { remainingMs: number; wallCutoffMs: number }
    ) =>
      handler(event, { ...input, ...snapshot, ...budget }) as Promise<
        import('../gfs/editorOutcome.js').EditorSaveResult
      >
  )
  const options = {
    canSave: () => true,
    eligibilityRevision: () => 0,
    canAttribute: () => true,
    attributionRevision: () => 0,
    budgetMs: 300_000,
    send,
  }
  try {
    expect(owner.start()).toBe('started')
    await vi.waitFor(() => expect(owner.view().kind).toBe('visible'))
    expect(read).toHaveBeenCalledTimes(1)
    const scope = `${editorService.environmentKey}:${state.me.id}:${state.me.teamId ?? ''}`
    const observer = new QueryObserver(queryClient, {
      queryKey: desktopQueryKeys.gfsAffordances(scope, resourceId, 'main', 0),
      queryFn: () => service.gfsAffordances(resourceId, 'main'),
      enabled: false,
    })
    expect((await observer.refetch()).data?.held).toEqual(['read', 'write'])
    expect(affordances).toHaveBeenCalledWith(
      resourceId,
      testSessionToken('fixture-session-token'),
      'main'
    )
    expect(deliveries).toBe(1)
    expect(owner.view()).toMatchObject({ kind: 'visible', text: 'base' })
    const editor = owner.attachInput(
      () => true,
      () => 0
    )!
    expect(editor.accept(0, 'edited')).toBe(true)
    grantWrite = false
    expect((await observer.refetch()).data?.held).toEqual(['read'])
    expect(owner.writeRestrictionState()).toEqual({ active: true, sequence: 1 })
    expect(editor.accept(1, 'rejected replacement')).toBe(false)
    expect(send).not.toHaveBeenCalled()
    expect(owner.startSave({ ...options, intent: 'recovery' })).toBe('started')
    await vi.waitFor(() => expect(owner.saveResult()).not.toBe('saving'))
    expect({ result: owner.saveResult(), responses, relayStatuses, controlApiCalls }).toEqual({
      result: { kind: 'refused' },
      responses: [403],
      relayStatuses: [403],
      controlApiCalls: [
        { method: 'PUT', path: `/external/gfs/resources/${resourceId}/content`, ifMatch: 0 },
      ],
    })
    // The producer's structured refusal reaches Desktop through both relays unchanged.
    expect(relayBodies).toEqual([JSON.parse(producerBodies[0]!)])
    expect(relayBodies[0]).toMatchObject({ ok: false, error: { code: 'forbidden' } })
    expect(responses).toEqual([403])
    expect(updates).toBe(0)
    expect(staged).toHaveLength(0)
    expect(owner.view()).toMatchObject({ text: 'edited', revision: 1 })
    grantWrite = true
    expect(owner.startSave({ ...options, intent: 'recovery' })).toBe('started')
    await vi.waitFor(() =>
      expect(owner.saveResult()).toEqual({ kind: 'saved', version: 1, authorityTupleCurrent: true })
    )
    expect(responses).toEqual([403, 200])
    expect(updates).toBe(1)
    expect(staged.map(value => value.toString('utf8'))).toEqual(['edited'])
    expect(version).toBe(1)
    const recoveredEditor = owner.attachInput(
      () => true,
      () => 0
    )!
    const stale = await handler(event, {
      ...input,
      text: 'stale',
      codec: { bom: false, newline: 'lf' },
      ifMatch: 0,
      remainingMs: 10_000,
      wallCutoffMs: Date.now() + 10_000,
    })
    // The producer's structured 412 reaches Desktop through both relays unchanged.
    expect({ relayStatuses, relayBodies }).toEqual({
      relayStatuses: [403, 200, 412],
      relayBodies: producerBodies.map(body => JSON.parse(body)),
    })
    expect(relayBodies[2]).toMatchObject({ ok: false, error: { code: 'precondition_failed' } })
    expect(stale).toEqual({ kind: 'conflict' })
    expect(responses).toEqual([403, 200, 412])
    expect(conditionalVersions).toEqual([0, 0, 0])
    expect(version).toBe(1)
    expect(updates).toBe(1)
    expect(deleted).toHaveLength(1)
    expect(audits.length).toBeGreaterThan(0)
    expect(recoveredEditor.accept(1, 'private later draft')).toBe(true)
    version = 2
    persistedText = 'concurrent server draft'
    expect(owner.startSave(options)).toBe('started')
    await vi.waitFor(() => expect(owner.saveResult()).toEqual({ kind: 'conflict' }))
    expect(responses).toEqual([403, 200, 412, 412])
    expect(conditionalVersions).toEqual([0, 0, 0, 1])
    expect(relayStatuses).toEqual([403, 200, 412, 412])
    expect(controlApiCalls).toEqual([
      {
        method: 'PUT',
        path: `/external/gfs/resources/${resourceId}/content`,
        ifMatch: 0,
      },
      {
        method: 'PUT',
        path: `/external/gfs/resources/${resourceId}/content`,
        ifMatch: 0,
      },
      {
        method: 'PUT',
        path: `/external/gfs/resources/${resourceId}/content`,
        ifMatch: 0,
      },
      {
        method: 'PUT',
        path: `/external/gfs/resources/${resourceId}/content`,
        ifMatch: 1,
      },
    ])
    expect(relayBodies).toEqual(producerBodies.map(body => JSON.parse(body)))
    expect(updates).toBe(1)
    // A non-JSON answer from the hop in front of Control API, at the current version.
    ingressHtmlStatus = 503
    const ingressFailure = await handler(event, {
      ...input,
      text: 'ingress',
      codec: { bom: false, newline: 'lf' },
      ifMatch: 2,
      remainingMs: 10_000,
      wallCutoffMs: Date.now() + 10_000,
    })
    // The ingress answered for Control API, so the real client converts its HTML page into its
    // own structured 502 and Desktop cannot treat the Save as either saved or refused.
    expect({
      relayStatuses: relayStatuses.slice(4),
      relayBodies: relayBodies.slice(4),
      controlApiCalls: controlApiCalls.slice(4),
    }).toEqual({
      relayStatuses: [502],
      relayBodies: [{ error: 'Upstream returned non-JSON body', status: 503 }],
      controlApiCalls: [
        { method: 'PUT', path: `/external/gfs/resources/${resourceId}/content`, ifMatch: 2 },
      ],
    })
    expect(ingressFailure).toEqual({ kind: 'unknown' })
    expect(responses).toEqual([403, 200, 412, 412])
    expect({ persistedText, version, updates }).toEqual({
      persistedText: 'concurrent server draft',
      version: 2,
      updates: 1,
    })
    render(
      React.createElement(EditorWorkspacePage, {
        entry: admitted.entry as never,
        name: 'note.txt',
        isCurrent: () => true,
        subscribe: documentOwner.subscribe,
        snapshot: documentOwner.getSnapshot,
        eligibilityRevision: () => 0,
        save: () => owner.startSave(options),
        retry: () => owner.startReload(),
        resolveConflict: receipt => {
          owner.continueObserved(receipt, () => true)
        },
      })
    )
    const conflictDialog = await screen.findByRole('dialog', { name: 'Resolve file change' })
    expect(
      within(conflictDialog).getByText('Loading the current server version before you choose.')
    ).toBeTruthy()
    fireEvent.click(within(conflictDialog).getByRole('button', { name: 'Fetch current version' }))
    await waitFor(() =>
      expect(owner.conflictObservation()).toEqual({ text: 'concurrent server draft', version: 2 })
    )
    expect(within(conflictDialog).getByText('concurrent server draft')).toBeTruthy()
    expect(owner.view()).toMatchObject({ text: 'private later draft', revision: 2 })
    fireEvent.click(within(conflictDialog).getByRole('button', { name: 'Continue editing' }))
    expect(owner.hasConflictChoice()).toBe(true)
    expect(owner.view()).toMatchObject({ text: 'private later draft', revision: 2 })
    holdNextRead = true
    expect(owner.start()).toBe('started')
    await vi.waitFor(() => expect(heldReadReady).toBe(true))
    const oldRead = read.mock.results[1]!.value
    grantRead = false
    expect((await observer.refetch()).data?.held).toEqual(['write'])
    expect(owner.view()).toEqual({ kind: 'concealed' })
    expect(recoveredEditor.accept(2, 'stale')).toBe(false)
    releaseHeldRead()
    await oldRead
    await Promise.resolve()
    expect(owner.view()).toEqual({ kind: 'concealed' })
    grantRead = true
    expect((await observer.refetch()).data?.held).toEqual(['read', 'write'])
    expect(owner.view()).toEqual({ kind: 'concealed' })
    expect(read).toHaveBeenCalledTimes(3)
    expect({ persistedText, version }).toEqual({
      persistedText: 'concurrent server draft',
      version: 2,
    })
    expect(owner.start()).toBe('started')
    await vi.waitFor(() =>
      expect(owner.view()).toMatchObject({
        text: 'private later draft',
        revision: 2,
        verifiedFloor: 2,
      })
    )
    expect(read).toHaveBeenCalledTimes(4)
  } finally {
    stopDeliveryCount()
    documentOwner.destroy()
    queryClient.clear()
    await closeLoopback(externalRestServer)
    await closeLoopback(controlApiServer)
  }
})
