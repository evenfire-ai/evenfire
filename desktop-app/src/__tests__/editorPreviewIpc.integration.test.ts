import { afterEach, expect, it, vi } from 'vitest'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
  deferred,
} from '../../testSupport/appService.nativeCommitTestHarness.js'
import { testSessionMe } from '../../testSupport/authTestFixtures.js'
import { testV1SessionToken } from '../../testSupport/gfsWatch/sessionTokens.js'

afterEach(async () => {
  vi.unstubAllGlobals()
  await cleanupNativeCommitTestHarness()
})

it('projects scoped editor evidence through the existing resolve IPC while preserving the legacy result', async () => {
  const { service, runtimeConfig, restA } = await createNativeCommitTestHarness()
  const state = service as unknown as {
    sessionToken: string
    me: ReturnType<typeof testSessionMe>
    sandboxUiSessionEpoch: number
  }
  state.sessionToken = testV1SessionToken('fixture-token')
  state.me = testSessionMe({ teamId: 'team-a' })
  const handlers = new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>()
  let ipcEvent: unknown
  let exposed: Record<string, any> | undefined
  vi.doMock('electron', () => ({
    BrowserWindow: { fromWebContents: vi.fn(), getAllWindows: vi.fn(() => []) },
    Notification: vi.fn(),
    app: { on: vi.fn(), getPath: vi.fn(), getVersion: vi.fn() },
    clipboard: { writeText: vi.fn() },
    dialog: { showSaveDialog: vi.fn() },
    contextBridge: {
      exposeInMainWorld: (_name: string, value: Record<string, any>) => {
        exposed = value
      },
    },
    ipcRenderer: {
      invoke: (channel: string, payload: unknown) => {
        const handler = handlers.get(channel)
        if (!handler) throw new Error(`unexpected IPC channel ${channel}`)
        return handler(ipcEvent, payload)
      },
      on: vi.fn(),
      off: vi.fn(),
      removeListener: vi.fn(),
    },
    webUtils: { getPathForFile: vi.fn() },
    ipcMain: {
      handle: (channel: string, handler: (event: unknown, payload: unknown) => Promise<unknown>) =>
        handlers.set(channel, handler),
      on: vi.fn(),
    },
    shell: { openExternal: vi.fn() },
  }))
  const { registerGfsResolveHandler } = await import('../ipc.js')
  const sender = {
    mainFrame: { frameToken: 'fixture-frame' },
    isDestroyed: () => false,
    isCrashed: () => false,
  }
  registerGfsResolveHandler(
    service as never,
    () => ({ webContents: sender, isDestroyed: () => false }) as never
  )
  const event = {
    sender,
    senderFrame: { url: 'file:///fixture/index.html', frameToken: 'fixture-frame' },
  }
  ipcEvent = event
  const handler = handlers.get('gfs:resolve')!
  await import('../preload.js')
  if (!exposed) throw new Error('the preload did not expose the desktop bridge')
  const uri = `gfs://main/${'a'.repeat(32)}`
  const workspace = {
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
  }
  const response = (url: string, status: number, body: unknown, redirected = false) => {
    const value = new Response(JSON.stringify(body), { status })
    Object.defineProperties(value, { url: { value: url }, redirected: { value: redirected } })
    return value
  }
  // This flat 401 is emitted by the existing Control API GFS session boundary.
  const fetcher = vi.fn(async (url: string | URL | Request) =>
    response(String(url), 401, { error: 'Unauthorized' })
  )
  vi.stubGlobal('fetch', fetcher)
  const { toView } = await import('../../../gfs-controller/src/api/read.js')
  const resource = toView({
    resourceId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    drive: 'main',
    parentResourceId: null,
    name: 'note.txt',
    kind: 'file',
    pathCache: '/note.txt',
    version: 1,
    bytes: 0,
    blobKey: null,
    contentSha256: null,
    deletedAt: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  fetcher.mockImplementationOnce(async url =>
    response(String(url), 200, { ok: true, data: resource })
  )
  fetcher.mockImplementationOnce(async url =>
    response(String(url), 200, { ok: true, data: resource })
  )
  const ordinary = await handler(event, { uri })
  await expect(exposed.gfs.resolveWithEditorEvidence(uri, workspace)).resolves.toEqual({
    legacy: { kind: 'resolved', resource: ordinary },
    editorEvidence: null,
  })
  expect(ordinary).toEqual(resource)
  let legacyMessage = ''
  try {
    await handler(event, { uri })
  } catch (error) {
    legacyMessage = (error as Error).message
  }
  expect(legacyMessage).toContain('httpStatus=401')
  await expect(exposed.gfs.resolveWithEditorEvidence(uri, workspace)).resolves.toEqual({
    legacy: { kind: 'error', message: legacyMessage },
    editorEvidence: 'session_expired',
  })
  expect(fetcher).toHaveBeenCalledTimes(4)

  vi.doMock('../../../control-api/src/config.js', () => ({ config: {} }))
  vi.doMock('../../../control-api/src/auth/gfsToken.js', () => ({ signGfsToken: vi.fn() }))
  vi.doMock('../../../control-api/src/db.js', () => ({ withTransaction: vi.fn() }))
  vi.doMock('../../../control-api/src/services/gfsDesktopOperatorLinkService.js', () => ({
    GfsDesktopOperatorLinkError: class extends Error {},
    gfsDesktopOperatorLinkService: {},
  }))
  const { ExternalGfsAuthorityError } =
    await import('../../../control-api/src/gfs/externalAuthority.js')
  const authorityError = new ExternalGfsAuthorityError(403, 'desktop_user_retired')
  // The external GFS route serializes this producer code as its flat error field.
  fetcher.mockImplementationOnce(async url =>
    response(String(url), authorityError.status, { error: authorityError.code }, true)
  )
  expect(
    ((await handler(event, { uri, editorWorkspace: workspace })) as { editorEvidence: unknown })
      .editorEvidence
  ).toBeNull()
  fetcher.mockImplementationOnce(async url =>
    response(String(url), authorityError.status, { error: authorityError.code })
  )
  expect(
    ((await handler(event, { uri, editorWorkspace: workspace })) as { editorEvidence: unknown })
      .editorEvidence
  ).toBe('session_expired')

  const held = deferred<Response>()
  fetcher.mockReturnValueOnce(held.promise)
  const pending = handler(event, { uri, editorWorkspace: workspace })
  const target = String(fetcher.mock.calls.at(-1)?.[0])
  sender.mainFrame.frameToken = 'replacement-frame'
  held.resolve(response(target, 401, { error: 'Unauthorized' }))
  expect(((await pending) as { editorEvidence: unknown }).editorEvidence).toBeNull()
  expect(fetcher).toHaveBeenCalledTimes(7)
})
