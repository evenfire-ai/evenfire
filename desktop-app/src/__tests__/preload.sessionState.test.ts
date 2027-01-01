import { expect, it, vi } from 'vitest'

type Handler = (event: unknown, payload: unknown) => unknown

const electron = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  handlers: new Map<string, Handler>(),
  listeners: new Map<string, (event: unknown, payload: unknown) => void>(),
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
    on: (channel: string, listener: (event: unknown, payload: unknown) => void) =>
      electron.listeners.set(channel, listener),
    off: (channel: string) => electron.listeners.delete(channel),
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

async function authOfTheWindow() {
  await import('../preload.js')
  return electron.exposeInMainWorld.mock.calls.find(([name]) => name === 'clerum')?.[1].auth
}

it('tells a window that starts during an exit about it, and then each change', async () => {
  electron.handlers.set('auth:isSigningOut', () => true)
  const auth = await authOfTheWindow()
  const told: boolean[] = []
  const unsubscribe = auth.onSigningOut((signingOut: boolean) => told.push(signingOut))
  await vi.waitFor(() => expect(told).toEqual([true]))
  const send = electron.listeners.get('auth:signingOut')!
  send({}, false)
  expect(told).toEqual([true, false])

  unsubscribe()
  expect(electron.listeners.has('auth:signingOut')).toBe(false)
  auth.onSigningOut((signingOut: boolean) => told.push(signingOut))()
  await Promise.resolve()
  await Promise.resolve()
  expect(told).toEqual([true, false])
})

it('answers a window that asks whether an exit is under way', async () => {
  electron.handlers.set('auth:isSigningOut', () => true)
  expect(await (await authOfTheWindow()).isSigningOut()).toBe(true)
})

it('brings a saved session back unless the window asks only who is inside', async () => {
  const getSessionState = vi.fn(async () => ({ authenticated: false }))
  const { registerIpcHandlers } = await import('../ipc.js')
  registerIpcHandlers({ getSessionState } as never, vi.fn())
  const auth = await authOfTheWindow()

  await auth.getSessionState()
  await auth.getSessionState({ restore: true })
  await auth.getSessionState({ restore: false })

  expect(getSessionState.mock.calls).toEqual([
    [{ restore: true }],
    [{ restore: true }],
    [{ restore: false }],
  ])
})

it('takes the environment that a logout goes on to all the way to main', async () => {
  const logout = vi.fn(async () => undefined)
  const { registerIpcHandlers } = await import('../ipc.js')
  registerIpcHandlers({} as never, logout)
  const auth = await authOfTheWindow()

  await auth.logout({ externalRestApiBaseUrl: 'https://next.example.test', appName: 'Next' })
  await auth.logout()

  expect(logout.mock.calls).toEqual([
    [{ externalRestApiBaseUrl: 'https://next.example.test', appName: 'Next' }],
    [undefined],
  ])
})
