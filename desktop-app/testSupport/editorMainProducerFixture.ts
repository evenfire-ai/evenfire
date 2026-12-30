import { vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { EditorCandidateInput, EditorReadInput } from '../src/gfs/editorAuthority.js'
import type { EditorReadResult, EditorResolveResult } from '../src/gfs/editorOutcome.js'
import { createNativeCommitTestHarness } from './appService.nativeCommitTestHarness.js'
import { testSessionMe } from './authTestFixtures.js'
import { testSessionToken } from './sessionTokens.js'

/** Exercise the registered Main IPC handler and real transport with GFS producer responses. */
export async function createEditorMainProducerFixture(resourceId: string, name: string) {
  const { service, runtimeConfig, restA } = await createNativeCommitTestHarness({
    restA: 'https://service.example.test',
  })
  const state = service as unknown as {
    sessionToken: string
    me: ReturnType<typeof testSessionMe>
    sandboxUiSessionEpoch: number
    sessionGenerationValue: number
    getSessionState(): Promise<unknown>
  }
  state.sessionToken = testSessionToken('fixture-token', { userId: 'user-1' })
  state.me = testSessionMe({ id: 'user-1', teamId: 'team-1' })
  state.sandboxUiSessionEpoch = 1
  state.sessionGenerationValue = 1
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
  const { registerEditorIpcHandlers } = await import('../src/ipc.js')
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
  // GfsServingHandler's content response (pinned by gfs-controller src/api/serve.test.ts). Both
  // relays forward its status, content type and length, version and bytes to Desktop unchanged.
  const producer = JSON.parse(
    readFileSync(
      resolve(process.cwd(), '../control-api/test/fixtures/gfs/content-response.json'),
      'utf8'
    )
  ) as { status: number; headers: Record<string, string>; bodyBase64: string }
  const bytes = Buffer.from(producer.bodyBase64, 'base64')
  const version = Number(producer.headers['X-Gfs-Version'])
  const row = {
    resourceId,
    drive: 'main',
    parentResourceId: null,
    name,
    kind: 'file',
    pathCache: `/${name}`,
    version,
    bytes: bytes.length,
    blobKey: null,
    contentSha256: null,
    deletedAt: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  } as const
  // A renderer test imports this file, so a string specifier would put
  // gfs-controller's sources under the renderer typecheck. The producer
  // discovery (scripts/ci/discover-test-producers.mjs) reads these
  // `import(new URL('<relative path>', import.meta.url))` specifiers to
  // install gfs-controller's dependencies. The pathname is percent-decoded so
  // checkouts whose path has spaces or non-ASCII characters load; a literal
  // `%XX` in the checkout path is not supported (accepted limitation).
  const { toView } = await import(
    /* @vite-ignore */ new URL(
      '../../gfs-controller/src/api/read.ts',
      import.meta.url
    ).pathname.replace(/(?:%[0-9a-f]{2})+/gi, decodeURIComponent)
  )
  const resource = toView(row)
  const { GfsServingHandler } = await import(
    /* @vite-ignore */ new URL(
      '../../gfs-controller/src/api/serve.ts',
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
  const resolveProducer = (
    GfsServingHandler.prototype as unknown as {
      serveResolve(
        this: unknown,
        res: unknown,
        claims: unknown,
        ctx: unknown,
        url: URL
      ): Promise<void>
    }
  ).serveResolve
  let mode: 'content' | 'denied' | 'invalid' = 'content'
  let hold: Promise<void> | undefined
  const fetcher = vi.fn(async (url: string | URL | Request) => {
    const target = String(url)
    let response: Response
    if (target.includes('/gfs/resolve?')) {
      let status = 0
      let body = ''
      const output = {
        writeHead: (code: number) => {
          status = code
        },
        end: (data: string) => {
          body = data
        },
      }
      await resolveProducer.call(
        {
          deps: { store: { getResource: vi.fn(async () => row) } },
          authorizeOp: vi.fn(async () => {}),
        },
        output,
        { drive: 'main' },
        {},
        new URL(target)
      )
      response = new Response(body, { status })
    } else if (mode === 'denied') {
      const denial = toResponse(new GfsError('forbidden', 'fixture denied'))
      response = new Response(JSON.stringify(denial.body), { status: denial.status })
    } else {
      if (hold) await hold
      const headers = new Headers(producer.headers)
      if (mode === 'invalid') headers.delete('X-Gfs-Version')
      response = new Response(bytes, { status: producer.status, headers })
    }
    Object.defineProperty(response, 'url', { value: target })
    return response
  })
  vi.stubGlobal('fetch', fetcher)
  const bridge = {
    editorResolve: vi.fn(
      async (input: EditorCandidateInput) =>
        structuredClone(
          await handlers.get('gfs:editorResolve')!(event, structuredClone(input))
        ) as EditorResolveResult
    ),
    editorRead: vi.fn(
      async (input: EditorReadInput) =>
        structuredClone(
          await handlers.get('gfs:editorRead')!(event, structuredClone(input))
        ) as EditorReadResult
    ),
  }
  return {
    bridge,
    resource,
    version,
    text: new TextDecoder().decode(bytes),
    runtimeConfig,
    session: await state.getSessionState(),
    restA,
    setMode: (next: typeof mode) => {
      mode = next
    },
    setHold: (pending: Promise<void>) => {
      hold = pending
    },
  }
}
