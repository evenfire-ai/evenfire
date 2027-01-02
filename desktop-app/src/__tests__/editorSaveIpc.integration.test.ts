import { afterEach, expect, it, vi } from 'vitest'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
} from '../../testSupport/appService.nativeCommitTestHarness.js'
import { testSessionMe } from '../../testSupport/authTestFixtures.js'
import { testSessionToken } from '../../testSupport/sessionTokens.js'

afterEach(async () => {
  vi.unstubAllGlobals()
  await cleanupNativeCommitTestHarness()
})

it('enforces conditions through the trusted IPC and real Main transport', async () => {
  const { service, runtimeConfig, restA } = await createNativeCommitTestHarness()
  const state = service as unknown as {
    sessionToken: string
    me: ReturnType<typeof testSessionMe>
    sandboxUiSessionEpoch: number
  }
  state.sessionToken = testSessionToken('fixture-token')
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
  const { toView } = await import('../../../gfs-controller/src/api/read.js')
  const { GfsError } = await import('../../../gfs-controller/src/api/errors.js')
  const { toResponse } = await import('../../../gfs-controller/src/api/envelope.js')
  const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const saved = toView({
    resourceId,
    drive: 'main',
    parentResourceId: null,
    name: 'note.txt',
    kind: 'file',
    pathCache: '/note.txt',
    version: 1,
    bytes: 3,
    blobKey: null,
    contentSha256: null,
    deletedAt: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  const conflict = toResponse(new GfsError('precondition_failed', 'fixture'))
  const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const match = JSON.parse(String(init?.body)).ifMatch
    const response =
      match === 0
        ? new Response(JSON.stringify({ ok: true, data: saved }), { status: 200 })
        : new Response(JSON.stringify(conflict.body), { status: conflict.status })
    Object.defineProperty(response, 'url', { value: String(url) })
    return response
  })
  vi.stubGlobal('fetch', fetcher)
  const input = {
    workspace: {
      rendererDocumentId: 'fixture-document',
      workspaceIncarnation: 'fixture-workspace',
      sandboxUiSessionEpoch: state.sandboxUiSessionEpoch,
      accountId: state.me.id,
      editorService: {
        environmentKey: runtimeConfig.getActiveEnvKey(),
        restRouteBase: restA,
        configuredRpcOrigin: new URL(runtimeConfig.config.rpcProxyBaseUrl).origin,
      },
      birthSessionGeneration: 0,
    },
    entryIncarnation: 'fixture-entry',
    requestId: 'fixture-request',
    drive: 'main',
    resourceId,
    remainingMs: 10000,
    wallCutoffMs: Date.now() + 10000,
    text: 'abc',
    codec: { bom: false, newline: 'lf' },
  }
  for (const ifMatch of [
    undefined,
    null,
    '0',
    true,
    {},
    -1,
    0.5,
    NaN,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    await expect(handler(event, { ...input, ifMatch })).resolves.toMatchObject({
      kind: 'no_launch',
    })
  }
  expect(fetcher).not.toHaveBeenCalled()
  await expect(handler(event, { ...input, ifMatch: 0 })).resolves.toEqual({
    kind: 'saved',
    version: 1,
    authorityTupleCurrent: true,
  })
  await expect(handler(event, { ...input, ifMatch: 7 })).resolves.toEqual({ kind: 'conflict' })
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).ifMatch)).toEqual([
    0, 7,
  ])

  // Exercise the renderer owner through the same trusted IPC and Main route.
  // Access predicates are controlled; the producer-shaped response above is unchanged.
  const { EditorEntryReadOwner } = await import('../../ui/src/lib/editor/entry.js')
  const owner = new EditorEntryReadOwner({
    read: async () => ({
      kind: 'content',
      text: '',
      version: 0,
      bytes: new Uint8Array(),
      codec: { bom: false, newline: 'lf' },
      resource: { resourceId, drive: 'main', name: 'note.txt' } as never,
    }),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  expect(owner.start()).toBe('started')
  await vi.waitFor(() => expect(owner.view().kind).toBe('visible'))
  const editor = owner.attachInput(
    () => true,
    () => 0
  )!
  expect(editor.accept(0, 'abc')).toBe(true)
  const send = vi.fn(
    (
      snapshot: { text: string; ifMatch: number; codec: { bom: boolean; newline: 'lf' | 'crlf' } },
      budget: { remainingMs: number; wallCutoffMs: number }
    ) =>
      handler(event, { ...input, ...snapshot, ...budget }) as Promise<
        import('../gfs/editorOutcome.js').EditorSaveResult
      >
  )
  expect(
    owner.startSave({
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => 0,
      budgetMs: 300_000,
      send,
    })
  ).toBe('started')
  await vi.waitFor(() =>
    expect(owner.saveResult()).toEqual({ kind: 'saved', version: 1, authorityTupleCurrent: true })
  )
  expect(send).toHaveBeenCalledTimes(1)
  expect(fetcher).toHaveBeenCalledTimes(3)
  expect(JSON.parse(String(fetcher.mock.calls[2]![1]?.body)).ifMatch).toBe(0)
  expect(owner.hasUnresolvedText()).toBe(false)
  owner.dispose()

  // A current rename to an unsupported source is returned by the real Main
  // read route as a typed failure before a second content GET.
  const unsupported = toView({
    resourceId,
    drive: 'main',
    parentResourceId: null,
    name: 'note.pdf',
    kind: 'file',
    pathCache: '/note.pdf',
    version: 2,
    bytes: 3,
    blobKey: null,
    contentSha256: null,
    deletedAt: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  let renamed = false
  const readFetch = vi.fn(async (url: string | URL | Request) => {
    const target = String(url)
    const response = target.includes('/resolve?')
      ? new Response(JSON.stringify({ ok: true, data: renamed ? unsupported : saved }), {
          status: 200,
        })
      : new Response('abc', {
          status: 200,
          headers: { 'content-length': '3', 'x-gfs-version': '1' },
        })
    Object.defineProperty(response, 'url', { value: target })
    return response
  })
  vi.stubGlobal('fetch', readFetch)
  const readHandler = handlers.get('gfs:editorRead')!
  const readOutcomes: import('../gfs/editorOutcome.js').EditorReadResult[] = []
  const readOwner = new EditorEntryReadOwner({
    read: async budget => {
      const outcome = (await readHandler(event, {
        ...input,
        ...budget,
        uri: saved.gfsUri,
      })) as import('../gfs/editorOutcome.js').EditorReadResult
      readOutcomes.push(outcome)
      return outcome
    },
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    expect(readOwner.start()).toBe('started')
    await vi.waitFor(() => expect(readOwner.view()).toMatchObject({ kind: 'visible', text: 'abc' }))
    expect(readFetch).toHaveBeenCalledTimes(2)
    const inputOwner = readOwner.attachInput(
      () => true,
      () => 0
    )!
    expect(inputOwner.accept(0, 'accepted draft')).toBe(true)
    renamed = true
    expect(readOwner.start()).toBe('started')
    await vi.waitFor(() => expect(readOwner.status()).toBe('restricted'))
    expect(readOutcomes[1]).toEqual({ kind: 'failure', reason: 'unsupported_type' })
    expect(readOwner.view()).toMatchObject({ kind: 'visible', text: 'accepted draft' })
    expect(inputOwner.accept(1, 'obsolete edit')).toBe(false)
    const blockedSend = vi.fn(async () => ({ kind: 'unknown' as const }))
    expect(
      readOwner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send: blockedSend,
      })
    ).toBe('unavailable')
    expect(blockedSend).not.toHaveBeenCalled()
    expect(readFetch).toHaveBeenCalledTimes(3)
  } finally {
    readOwner.dispose()
  }
})
