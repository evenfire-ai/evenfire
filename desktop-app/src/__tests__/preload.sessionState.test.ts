import { expect, it, vi } from 'vitest'

type Handler = (event: unknown, payload: unknown) => unknown

const electron = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  handlers: new Map<string, Handler>(),
}))

/** The window's side and main's side in one process, over the structured clone that IPC does. */
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: electron.exposeInMainWorld },
  ipcRenderer: {
    invoke: async (channel: string, payload: unknown) =>
      electron.handlers.get(channel)!(
        { senderFrame: { url: 'file:///app/index.html' }, sender: { id: 1 } },
        structuredClone(payload)
      ),
    on: vi.fn(),
    off: vi.fn(),
  },
  webUtils: { getPathForFile: vi.fn() },
  ipcMain: {
    handle: (channel: string, handler: Handler) => electron.handlers.set(channel, handler),
    on: vi.fn(),
  },
  BrowserWindow: { fromWebContents: vi.fn(), getAllWindows: () => [] },
  Notification: vi.fn(),
  app: { on: vi.fn(), getPath: vi.fn(), getVersion: vi.fn() },
  clipboard: { writeText: vi.fn() },
  dialog: { showSaveDialog: vi.fn() },
}))

it('brings a saved session back unless the window asks only who is inside', async () => {
  const getSessionState = vi.fn(async () => ({ authenticated: false }))
  const { registerIpcHandlers } = await import('../ipc.js')
  registerIpcHandlers({ getSessionState } as never, vi.fn())
  await import('../preload.js')
  const { auth } = electron.exposeInMainWorld.mock.calls.find(([name]) => name === 'clerum')?.[1]

  await auth.getSessionState()
  await auth.getSessionState({ restore: true })
  await auth.getSessionState({ restore: false })

  expect(getSessionState.mock.calls).toEqual([
    [{ restore: true }],
    [{ restore: true }],
    [{ restore: false }],
  ])
})
