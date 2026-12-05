import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { createExternalNotificationsRouter } from '../src/routes/external/notifications.routes.js'

const preferencesMock = vi.hoisted(() => ({
  getUserNotificationPreferences: vi.fn(),
  upsertUserNotificationPreferences: vi.fn(),
}))
const rateLimitMock = vi.hoisted(() => ({ checkAndIncrement: vi.fn() }))

vi.mock('../src/services/userNotificationPreferencesService.js', () => preferencesMock)
vi.mock('../src/services/rateLimiterService.js', () => rateLimitMock)
vi.mock('../src/middleware/mcpHostHttpMetrics.js', () => ({
  mcpHostHttpMetrics:
    () => (_req: express.Request, _res: express.Response, next: express.NextFunction) =>
      next(),
}))
vi.mock('../src/middleware/externalSessionAuth.js', () => ({
  requireValidExternalSessionToken: (
    req: express.Request,
    _res: express.Response,
    next: express.NextFunction
  ) => {
    ;(req as express.Request & { externalAuth?: { userId: string } }).externalAuth = {
      userId: 'user-1',
    }
    next()
  },
}))

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use(createExternalNotificationsRouter())
  return app
}

describe('external notification preferences opt-in marker', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    preferencesMock.upsertUserNotificationPreferences.mockResolvedValue({
      preferredMedium: null,
      preferredAccountId: null,
      channelFallbackEnabled: true,
      verifiedMedia: [],
    })
  })

  it('maps the opt-in errors and forwards the marker', async () => {
    preferencesMock.upsertUserNotificationPreferences.mockRejectedValueOnce(
      new Error('channel_fallback_opt_in_required')
    )
    const conflict = await request(makeApp())
      .put('/external/me/notification-preferences')
      .send({ preferredMedium: null, channelFallbackEnabled: true })
    expect(conflict.status).toBe(409)
    expect(conflict.body).toEqual({ error: 'channel_fallback_opt_in_required' })
    expect(preferencesMock.upsertUserNotificationPreferences).toHaveBeenCalledTimes(1)

    preferencesMock.upsertUserNotificationPreferences.mockRejectedValueOnce(
      new Error('invalid_channel_fallback_opt_in')
    )
    const invalid = await request(makeApp())
      .put('/external/me/notification-preferences')
      .send({ preferredMedium: null, channelFallbackEnabled: true, channelFallbackOptIn: 'true' })
    expect(invalid.status).toBe(400)
    expect(invalid.body).toEqual({ error: 'invalid_channel_fallback_opt_in' })
    expect(preferencesMock.upsertUserNotificationPreferences).toHaveBeenCalledTimes(2)

    const forwarded = await request(makeApp())
      .put('/external/me/notification-preferences')
      .send({ preferredMedium: null, channelFallbackEnabled: true, channelFallbackOptIn: true })
    expect(forwarded.status).toBe(200)
    expect(preferencesMock.upsertUserNotificationPreferences).toHaveBeenCalledTimes(3)
    expect(preferencesMock.upsertUserNotificationPreferences.mock.calls[2]![0]).toBe('user-1')
    expect(preferencesMock.upsertUserNotificationPreferences.mock.calls[2]![1]).toEqual({
      preferredMedium: null,
      preferredAccountId: undefined,
      channelFallbackEnabled: true,
      channelFallbackOptIn: true,
    })
  })
})
