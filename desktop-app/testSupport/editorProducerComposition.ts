import { vi } from 'vitest'
import { Readable, Writable } from 'node:stream'
import type {
  EditorCandidateInput,
  EditorReadInput,
  EditorSaveInput,
  EditorWorkspaceFence,
} from '../src/gfs/editorAuthority.js'
import type {
  EditorReadResult,
  EditorResolveResult,
  EditorSaveResult,
} from '../src/gfs/editorOutcome.js'
import { createNativeCommitTestHarness } from './appService.nativeCommitTestHarness.js'
import { testSessionMe } from './authTestFixtures.js'
import { testSessionToken } from './sessionTokens.js'

/**
 * How the controlled GFS storage answers the next conditional replace:
 * - `apply`: the real serving handler authorizes and applies the CAS;
 * - `denied`: the real permission check refuses the write;
 * - `lost`: the CAS is applied, then the response is lost in transport;
 * - `timeout`: the request is held until Main's own deadline aborts it.
 */
export type EditorProducerSaveMode = 'apply' | 'denied' | 'lost' | 'timeout'

type ProducerRow = {
  resourceId: string
  drive: string
  parentResourceId: null
  name: string
  kind: 'file'
  pathCache: string
  version: number
  bytes: number
  blobKey: null
  contentSha256: null
  deletedAt: null
  updatedAt: string
}

/** Writable stand-in for the Node response object the GFS serving handler writes. */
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
  _write(chunk: Buffer | string, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
    this.chunks.push(Buffer.from(chunk))
    done()
  }
  body(): Buffer {
    return Buffer.concat(this.chunks)
  }
}

type ServingMethods = {
  serveResolve(res: unknown, claims: unknown, ctx: unknown, url: URL): Promise<void>
  serveContent(res: unknown, claims: unknown, ctx: unknown, rid: string): Promise<void>
  serveReplace(
    req: unknown,
    res: unknown,
    claims: unknown,
    ctx: unknown,
    resourceId: string,
    requestId: string
  ): Promise<void>
  authorizeOp(claims: unknown, ctx: unknown, rid: string, op: string): Promise<void>
  authorizeChecks(claims: unknown, ctx: unknown, checks: unknown[]): Promise<void>
}

/**
 * One Desktop editor composition from the GFS producer through Main, the
 * registered IPC handlers and the real preload bridge. Renderer tests receive
 * the exact structured-cloned outcomes the production bridge would deliver;
 * only GFS storage (in-memory rows and their bytes) is controlled.
 */
export async function createEditorProducerComposition(options: {
  resourceId: string
  name: string
  text: string
  version?: number
  restA?: string
  /** By default, a V2 one. */
  sessionToken?: string
  /** Further readable files in the same drive, each with its own storage row. */
  extraFiles?: Array<{ resourceId: string; name: string; text: string }>
}) {
  const { service, runtimeConfig, restA } = await createNativeCommitTestHarness({
    restA: options.restA,
  })
  const state = service as unknown as {
    sessionToken: string
    me: ReturnType<typeof testSessionMe>
    sessionGeneration: number
    sandboxUiSessionEpoch: number
    getSessionState(): Promise<unknown>
    withNativeAuthEnvironmentCommit<T>(work: () => Promise<T>): Promise<T>
  }
  state.sessionToken = options.sessionToken ?? testSessionToken('fixture-token')
  state.me = testSessionMe({ teamId: 'team-a' })

  const handlers = new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>()
  let exposed: Record<string, unknown> | undefined
  const sender = {
    mainFrame: { frameToken: 'fixture-frame' },
    isDestroyed: () => false,
    isCrashed: () => false,
  }
  const ipcEvent = {
    sender,
    senderFrame: { url: 'file:///fixture/index.html', frameToken: 'fixture-frame' },
  }
  // Electron structured-clones both directions of an invoke.
  const ipcInvoke = vi.fn(async (channel: string, payload: unknown) => {
    const handler = handlers.get(channel)
    if (!handler) throw new Error(`unexpected IPC channel ${channel}`)
    return structuredClone(await handler(ipcEvent, structuredClone(payload)))
  })
  vi.doMock('electron', () => ({
    BrowserWindow: { fromWebContents: vi.fn(), getAllWindows: vi.fn(() => []) },
    Notification: vi.fn(),
    app: { on: vi.fn(), getPath: vi.fn(), getVersion: vi.fn() },
    clipboard: { writeText: vi.fn() },
    dialog: { showSaveDialog: vi.fn() },
    contextBridge: {
      exposeInMainWorld: (_name: string, value: Record<string, unknown>) => {
        exposed = value
      },
    },
    ipcRenderer: { invoke: ipcInvoke, on: vi.fn(), off: vi.fn(), removeListener: vi.fn() },
    webUtils: { getPathForFile: vi.fn() },
    ipcMain: {
      handle: (channel: string, handler: (event: unknown, payload: unknown) => Promise<unknown>) =>
        handlers.set(channel, handler),
      on: vi.fn(),
    },
    shell: { openExternal: vi.fn() },
  }))
  const { registerEditorIpcHandlers, registerGfsResolveHandler } = await import('../src/ipc.js')
  const mainWindow = () => ({ webContents: sender, isDestroyed: () => false }) as never
  registerEditorIpcHandlers(service as never, mainWindow)
  registerGfsResolveHandler(service as never, mainWindow)
  await import('../src/preload.js')
  if (!exposed) throw new Error('the preload did not expose the desktop bridge')
  const bridge = exposed.gfs as {
    editorSave(input: EditorSaveInput): Promise<EditorSaveResult>
    editorRead(input: EditorReadInput): Promise<EditorReadResult>
    editorResolve(input: EditorCandidateInput): Promise<EditorResolveResult>
    resolveWithEditorEvidence(uri: string, workspace: EditorWorkspaceFence): Promise<unknown>
  }

  // Renderer tests import this file, so a string specifier would put
  // gfs-controller's sources under the renderer typecheck. The producer
  // discovery (scripts/ci/discover-test-producers.mjs) reads these
  // `import(new URL('<relative path>', import.meta.url))` specifiers to
  // install gfs-controller's dependencies. The pathname is percent-decoded so
  // checkouts whose path has spaces or non-ASCII characters load; a literal
  // `%XX` in the checkout path is not supported (accepted limitation).
  const { GfsServingHandler } = await import(
    /* @vite-ignore */ new URL(
      '../../gfs-controller/src/api/serve.ts',
      import.meta.url
    ).pathname.replace(/(?:%[0-9a-f]{2})+/gi, decodeURIComponent)
  )
  const { toView } = await import(
    /* @vite-ignore */ new URL(
      '../../gfs-controller/src/api/read.ts',
      import.meta.url
    ).pathname.replace(/(?:%[0-9a-f]{2})+/gi, decodeURIComponent)
  )
  const { GfsError } = await import(
    /* @vite-ignore */ new URL(
      '../../gfs-controller/src/api/errors.ts',
      import.meta.url
    ).pathname.replace(/(?:%[0-9a-f]{2})+/gi, decodeURIComponent)
  )
  const { toResponse } = await import(
    /* @vite-ignore */ new URL(
      '../../gfs-controller/src/api/envelope.ts',
      import.meta.url
    ).pathname.replace(/(?:%[0-9a-f]{2})+/gi, decodeURIComponent)
  )
  const { assertIfMatch } = await import(
    /* @vite-ignore */ new URL(
      '../../gfs-controller/src/api/write.ts',
      import.meta.url
    ).pathname.replace(/(?:%[0-9a-f]{2})+/gi, decodeURIComponent)
  )
  const serving = GfsServingHandler.prototype as ServingMethods

  const canonical = (resourceId: string) => resourceId.replace(/-/g, '').toLowerCase()
  const seeds = [
    { resourceId: options.resourceId, name: options.name, text: options.text },
    ...(options.extraFiles ?? []),
  ]
  const initialRow = (seed: (typeof seeds)[number]): { row: ProducerRow; text: string } => ({
    text: seed.text,
    row: {
      resourceId: seed.resourceId,
      drive: 'main',
      parentResourceId: null,
      name: seed.name,
      kind: 'file',
      pathCache: `/${seed.name}`,
      version: options.version ?? 1,
      bytes: Buffer.byteLength(seed.text),
      blobKey: null,
      contentSha256: null,
      deletedAt: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  })
  const files = new Map(seeds.map(seed => [canonical(seed.resourceId), initialRow(seed)]))
  const file = (resourceId: string) => {
    const found = files.get(canonical(resourceId))
    if (!found) throw new Error(`unknown fixture resource ${resourceId}`)
    return found
  }
  let saveMode: EditorProducerSaveMode = 'apply'
  let saveGate: (() => Promise<void>) | null = null
  const requests: Array<{ method: string; route: string; ifMatch?: number }> = []
  let writeDenied = false
  const handler = {
    deps: {
      store: {
        getResource: async (_drive: string, rid: string) => {
          const found = files.get(canonical(rid))
          return found ? { ...found.row } : null
        },
      },
      blobs: { read: async (rid: string) => Readable.from([Buffer.from(file(rid).text)]) },
      authorize: async (_ctx: unknown, _rid: string, op: string) => ({
        allowed: op !== 'write' || !writeDenied,
      }),
      writeService: {
        replace: async (input: { resourceId: string; ifMatch?: number; content: Buffer }) => {
          const current = file(input.resourceId)
          try {
            assertIfMatch(current.row.version, input.ifMatch)
          } catch {
            // Same storage refusal as GfsWriteService.assertVersion.
            throw new GfsError(
              'precondition_failed',
              `If-Match ${input.ifMatch} does not match current version ${current.row.version}`
            )
          }
          current.text = input.content.toString('utf8')
          current.row = {
            ...current.row,
            version: current.row.version + 1,
            bytes: input.content.byteLength,
          }
          return { ...current.row }
        },
      },
      audit: {},
    },
  } as Record<string, unknown>
  handler.authorizeOp = serving.authorizeOp.bind(handler)
  handler.authorizeChecks = serving.authorizeChecks.bind(handler)
  const claims = {
    drive: 'main',
    sub: `user:${state.me.id}`,
    scopes: ['gfs.read', 'gfs.write'],
    pathBindings: [],
  }
  const ctx = { primarySubject: { type: 'user', id: state.me.id } }

  /** The GFS serving handler's own error mapping for a thrown route error. */
  const serve = async (work: (res: ResponseSink) => Promise<void>) => {
    const sink = new ResponseSink()
    try {
      await work(sink)
    } catch (error) {
      const mapped = toResponse(error) as { status: number; body: unknown }
      sink.writeHead(mapped.status, { 'Content-Type': 'application/json' })
      sink.end(JSON.stringify(mapped.body))
    }
    return sink
  }
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const target = String(input)
    const url = new URL(target)
    const method = init?.method ?? 'GET'
    let sink: ResponseSink
    if (method === 'PUT') {
      const body = JSON.parse(String(init?.body)) as { ifMatch?: number }
      requests.push({ method, route: url.pathname, ifMatch: body.ifMatch })
      const mode = saveMode
      if (saveGate) await saveGate()
      if (mode === 'timeout') {
        const signal = init?.signal
        await new Promise<never>((_resolve, reject) => {
          const abort = () => reject(signal?.reason ?? new DOMException('aborted', 'AbortError'))
          if (signal?.aborted) abort()
          else signal?.addEventListener('abort', abort, { once: true })
        })
      }
      writeDenied = mode === 'denied'
      sink = await serve(res =>
        serving.serveReplace.call(
          handler,
          Readable.from([Buffer.from(String(init?.body))]),
          res,
          claims,
          ctx,
          canonical(url.pathname.split('/').at(-2)!),
          'fixture-request'
        )
      )
      if (mode === 'lost') throw new TypeError('fetch failed')
    } else if (url.pathname.endsWith('/gfs/resolve')) {
      requests.push({ method, route: url.pathname })
      sink = await serve(res => serving.serveResolve.call(handler, res, claims, ctx, url))
    } else {
      requests.push({ method, route: url.pathname })
      sink = await serve(res =>
        serving.serveContent.call(
          handler,
          res,
          claims,
          ctx,
          canonical(decodeURIComponent(url.pathname.split('/').at(-1)!))
        )
      )
    }
    const response = new Response(sink.statusCode === 204 ? null : new Uint8Array(sink.body()), {
      status: sink.statusCode,
      headers: sink.headers,
    })
    Object.defineProperty(response, 'url', { value: target })
    return response
  })
  vi.stubGlobal('fetch', fetcher)

  return {
    service,
    state,
    runtimeConfig,
    restA,
    bridge,
    exposed,
    handlers,
    ipcInvoke,
    fetcher,
    requests,
    uri: `gfs://main/${canonical(options.resourceId)}`,
    uriOf: (resourceId: string) => `gfs://main/${canonical(resourceId)}`,
    resourceView: (resourceId = options.resourceId) =>
      toView({ ...file(resourceId).row }) as Record<string, unknown>,
    /** The renderer's session snapshot, as Main produces it for `auth:getSessionState`. */
    session: async () => structuredClone(await state.getSessionState()),
    /** A renderer workspace fence for Main's current session, for direct bridge calls. */
    workspaceFence: async (): Promise<EditorWorkspaceFence> => {
      const session = (await state.getSessionState()) as {
        me: { id: string }
        sessionGeneration: number
        sandboxUiSessionEpoch: number
        editorService: EditorWorkspaceFence['editorService']
      }
      return {
        rendererDocumentId: 'fixture-document',
        workspaceIncarnation: 'fixture-workspace',
        sandboxUiSessionEpoch: session.sandboxUiSessionEpoch,
        accountId: session.me.id,
        birthSessionGeneration: session.sessionGeneration,
        editorService: session.editorService,
      }
    },
    server: {
      current: (resourceId = options.resourceId) => ({
        version: file(resourceId).row.version,
        text: file(resourceId).text,
      }),
      /** Restore the initial storage rows so one composition can serve many generated runs. */
      reset() {
        for (const seed of seeds) files.set(canonical(seed.resourceId), initialRow(seed))
        saveMode = 'apply'
        saveGate = null
        requests.length = 0
      },
      externalWrite(next: string, resourceId = options.resourceId) {
        const current = file(resourceId)
        current.text = next
        current.row = {
          ...current.row,
          version: current.row.version + 1,
          bytes: Buffer.byteLength(next),
        }
      },
      externalRename(name: string, resourceId = options.resourceId) {
        const current = file(resourceId)
        current.row = {
          ...current.row,
          name,
          pathCache: `/${name}`,
          version: current.row.version + 1,
        }
      },
      setSaveMode(mode: EditorProducerSaveMode) {
        saveMode = mode
      },
      setSaveGate(gate: (() => Promise<void>) | null) {
        saveGate = gate
      },
    },
  }
}
