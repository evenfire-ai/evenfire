import { afterEach, expect, it, vi } from 'vitest'

type Listener = (event: unknown, payload: unknown) => void

const electron = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  listeners: new Map<string, Listener>(),
}))

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: electron.exposeInMainWorld },
  ipcRenderer: {
    invoke: vi.fn(),
    on: (channel: string, listener: Listener) => electron.listeners.set(channel, listener),
    off: (channel: string, listener: Listener) => {
      if (electron.listeners.get(channel) === listener) electron.listeners.delete(channel)
    },
  },
  webUtils: { getPathForFile: vi.fn() },
}))

afterEach(() => vi.resetModules())

it('hands the window the state of the session renewal and not the IPC event', async () => {
  await import('../preload.js')
  const { auth } = electron.exposeInMainWorld.mock.calls.find(([name]) => name === 'clerum')?.[1]
  const callback = vi.fn()
  const unsubscribe = auth.onSessionRenewalChanged(callback)

  electron.listeners.get('auth:sessionRenewal')!({ sender: {} }, 'upgrade')
  expect(callback.mock.calls).toEqual([['upgrade']])
  unsubscribe()
  expect(electron.listeners.has('auth:sessionRenewal')).toBe(false)
})
