import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppService } from '../appService.js'

type Handler = (event: unknown, payload?: unknown) => Promise<unknown>

const electron = vi.hoisted(() => ({ handlers: new Map<string, Handler>() }))

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: vi.fn(), getAllWindows: vi.fn(() => []) },
  Notification: vi.fn(),
  app: { on: vi.fn(), getPath: vi.fn(), getVersion: vi.fn() },
  clipboard: { writeText: vi.fn() },
  dialog: { showSaveDialog: vi.fn() },
  ipcMain: {
    handle: vi.fn((channel: string, handler: Handler) => {
      electron.handlers.set(channel, handler)
    }),
    on: vi.fn(),
    removeHandler: vi.fn(),
  },
}))
vi.mock('../appService.js', () => ({ AppService: class {} }))

const logout = vi.fn(async (_next?: unknown): Promise<unknown> => ({ savedTokenLeft: true }))
const trusted = { senderFrame: { url: 'file:///app/index.html' } }
const ask = (event: unknown, payload?: unknown) =>
  electron.handlers.get('auth:logout')!(event, payload)

beforeEach(async () => {
  const { registerIpcHandlers } = await import('../ipc.js')
  registerIpcHandlers({} as AppService, logout)
  logout.mockClear()
})

describe('auth:logout', () => {
  it('answers nothing: what the user has to know goes to the next window', async () => {
    expect(await ask(trusted, { nextEnvironment: undefined })).toBeUndefined()
    expect(logout.mock.calls).toEqual([[undefined]])
  })

  it('hands over the environment that the next window goes on with, and nothing else of it', async () => {
    await ask(trusted, {
      nextEnvironment: {
        externalRestApiBaseUrl: ' https://api.example.test ',
        appName: 'Acme',
        rpcProxyBaseUrl: 'https://rpc.example.test',
      },
    })
    expect(logout.mock.calls).toEqual([
      [{ externalRestApiBaseUrl: 'https://api.example.test', appName: 'Acme' }],
    ])
  })

  it('is refused to an untrusted sender', async () => {
    await expect(ask({ senderFrame: { url: 'https://untrusted.example' } })).rejects.toThrow(
      'Untrusted IPC sender'
    )
    expect(logout).not.toHaveBeenCalled()
  })

  it('tells the window of a failure, because that window stays', async () => {
    logout.mockRejectedValueOnce(new Error('no'))
    await expect(ask(trusted)).rejects.toThrow('no')
  })
})
