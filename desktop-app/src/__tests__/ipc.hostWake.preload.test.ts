import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AppService } from '../appService.js'

/**
 * The host wake channels joined end to end: the renderer calls the real preload member, its
 * `ipcRenderer.invoke` is routed into the real main handler, and the test reads what reached
 * `AppService`. The handler tests alone call main with a payload written by hand, so a preload
 * that stops sending `fresh` (the Retry button's whole point) or `timeoutMs` stays green there.
 */

type Handler = (event: unknown, payload?: unknown) => Promise<unknown>

const electron = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  exposeInMainWorld: vi.fn(),
  invoke: vi.fn(),
}))

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: vi.fn(), getAllWindows: vi.fn(() => []) },
  Notification: vi.fn(),
  app: { on: vi.fn(), getPath: vi.fn(), getVersion: vi.fn() },
  clipboard: { writeText: vi.fn() },
  dialog: { showSaveDialog: vi.fn() },
  shell: { openExternal: vi.fn() },
  ipcMain: {
    handle: vi.fn((channel: string, handler: Handler) => {
      electron.handlers.set(channel, handler)
    }),
    on: vi.fn(),
    removeHandler: vi.fn(),
  },
  contextBridge: { exposeInMainWorld: electron.exposeInMainWorld },
  ipcRenderer: { invoke: electron.invoke, on: vi.fn(), off: vi.fn() },
  webUtils: { getPathForFile: vi.fn() },
}))
vi.mock('../appService.js', () => ({ AppService: class {} }))

const trusted = { senderFrame: { url: 'file:///app/index.html' } }

const service = {
  wakeHost: vi.fn(),
  invalidateWake: vi.fn(),
  getHostStatus: vi.fn(),
}

beforeAll(async () => {
  vi.stubEnv('EVENFIRE_RENDERER_URL', '')
  const { registerIpcHandlers } = await import('../ipc.js')
  registerIpcHandlers(service as unknown as AppService, async () => 0)
})

afterEach(() => {
  for (const method of Object.values(service)) method.mockReset()
  electron.exposeInMainWorld.mockReset()
  electron.invoke.mockReset()
  vi.resetModules()
})

afterAll(() => {
  vi.unstubAllEnvs()
})

async function exposedRpc(): Promise<typeof window.clerum.rpc> {
  electron.invoke.mockImplementation((channel: string, payload?: unknown) => {
    const registered = electron.handlers.get(channel)
    if (!registered) throw new Error(`${channel} handler was not registered`)
    return registered(trusted, payload)
  })
  await import('../preload.js')
  const exposed = electron.exposeInMainWorld.mock.calls.find(([name]) => name === 'clerum')?.[1]
  if (!exposed?.rpc) throw new Error('preload exposed no clerum.rpc')
  return exposed.rpc
}

describe('host wake preload members reach the main handlers', () => {
  it('wakeHost carries fresh and hostRefs to AppService.wakeHost', async () => {
    service.wakeHost.mockResolvedValue({ status: 'wake-requested', ageMs: 0 })
    const rpc = await exposedRpc()

    await expect(
      rpc.wakeHost('chatllm', { fresh: true, hostRefs: ['chatllm', 'b'] })
    ).resolves.toEqual({ status: 'wake-requested', ageMs: 0 })
    await rpc.wakeHost('chatllm', { hostRefs: ['chatllm'] })
    await rpc.wakeHost('chatllm')

    expect(service.wakeHost.mock.calls).toEqual([
      ['chatllm', { fresh: true, hostRefs: ['chatllm', 'b'] }],
      ['chatllm', { fresh: false, hostRefs: ['chatllm'] }],
      ['chatllm', { fresh: false, hostRefs: undefined }],
    ])
  })

  it('invalidateWake carries the host to AppService.invalidateWake', async () => {
    const rpc = await exposedRpc()

    await rpc.invalidateWake('chatllm')

    expect(service.invalidateWake.mock.calls).toEqual([['chatllm']])
  })

  it('getHostStatus carries the probe deadline to AppService.getHostStatus', async () => {
    const rpc = await exposedRpc()

    await rpc.getHostStatus('chatllm', ['chatllm'], { timeoutMs: 10_000 })
    await rpc.getHostStatus('chatllm', ['chatllm'])

    expect(service.getHostStatus.mock.calls).toEqual([
      ['chatllm', ['chatllm'], { timeoutMs: 10_000 }],
      ['chatllm', ['chatllm']],
    ])
  })
})
