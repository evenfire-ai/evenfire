/**
 * `notificationPreferences:update` rebuilds the renderer payload before it
 * reaches AppService. The copy keeps only the preference fields the payload
 * names, so an absent field stays absent and keeps its stored value on the
 * server. The channel fallback opt-in marker must survive that copy when the
 * renderer sends `true`, and must not appear otherwise.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppService } from '../appService.js'

type Handler = (event: unknown, payload: unknown) => Promise<unknown>

const electron = vi.hoisted(() => ({ handlers: new Map<string, Handler>() }))

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: vi.fn(), getAllWindows: vi.fn(() => []) },
  Notification: vi.fn(),
  app: { on: vi.fn(), getPath: vi.fn(() => '/nonexistent'), getVersion: vi.fn(), isPackaged: true },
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
// ipc.ts only uses AppService as a type at registration.
vi.mock('../appService.js', () => ({ AppService: class {} }))

const savedPreferences = {
  preferredMedium: 'slack',
  channelFallbackEnabled: true,
  verifiedMedia: ['slack'],
}
const service = {
  updateNotificationPreferences: vi.fn(async () => savedPreferences),
}
const trusted = { senderFrame: { url: 'file:///app/index.html' } }
const call = (channel: string, payload: unknown) => {
  const handler = electron.handlers.get(channel)
  if (!handler) throw new Error(`no IPC handler registered for ${channel}`)
  return handler(trusted, payload)
}

beforeAll(async () => {
  const { registerIpcHandlers } = await import('../ipc.js')
  registerIpcHandlers(service as unknown as AppService, async () => 0)
})

beforeEach(() => {
  service.updateNotificationPreferences.mockClear()
})

describe('notificationPreferences:update', () => {
  it('copies the opt-in marker only when it is true', async () => {
    await expect(
      call('notificationPreferences:update', {
        preferredMedium: 'slack',
        channelFallbackEnabled: true,
        channelFallbackOptIn: true,
      })
    ).resolves.toEqual(savedPreferences)
    expect(service.updateNotificationPreferences).toHaveBeenCalledTimes(1)
    expect(service.updateNotificationPreferences.mock.calls[0]![0]).toStrictEqual({
      preferredMedium: 'slack',
      channelFallbackEnabled: true,
      channelFallbackOptIn: true,
    })

    service.updateNotificationPreferences.mockClear()
    await call('notificationPreferences:update', {
      preferredMedium: 'slack',
      channelFallbackEnabled: true,
    })
    expect(service.updateNotificationPreferences).toHaveBeenCalledTimes(1)
    expect(service.updateNotificationPreferences.mock.calls[0]![0]).toStrictEqual({
      preferredMedium: 'slack',
      channelFallbackEnabled: true,
    })

    service.updateNotificationPreferences.mockClear()
    await call('notificationPreferences:update', {
      preferredMedium: 'slack',
      channelFallbackEnabled: true,
      channelFallbackOptIn: 'true',
    })
    expect(service.updateNotificationPreferences).toHaveBeenCalledTimes(1)
    expect(service.updateNotificationPreferences.mock.calls[0]![0]).toStrictEqual({
      preferredMedium: 'slack',
      channelFallbackEnabled: true,
    })
  })

  it.each([
    { payload: { preferredMedium: null } },
    { payload: { preferredMedium: 'telegram' } },
    { payload: { channelFallbackEnabled: false } },
    { payload: { channelFallbackEnabled: true, channelFallbackOptIn: true } },
    { payload: { preferredMedium: 'slack', channelFallbackEnabled: false } },
  ])('forwards only the fields present in the payload: $payload', async ({ payload }) => {
    await expect(call('notificationPreferences:update', payload)).resolves.toEqual(savedPreferences)
    expect(service.updateNotificationPreferences).toHaveBeenCalledTimes(1)
    expect(service.updateNotificationPreferences.mock.calls[0]![0]).toStrictEqual(payload)
  })
})
