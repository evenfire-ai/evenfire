import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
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

  it('maps every error of the PUT case table to its status', async () => {
    const table = JSON.parse(
      readFileSync(
        new URL('../../tests/contracts/notification-preferences-put-cases.json', import.meta.url),
        'utf8'
      )
    ) as {
      cases: Array<{
        id: string
        body: Record<string, unknown>
        expect: { status: number; error?: string }
      }>
    }
    const errorCases = table.cases.filter(testCase => testCase.expect.status !== 200)
    expect(errorCases.length).toBeGreaterThan(0)

    for (const [index, testCase] of errorCases.entries()) {
      const error = testCase.expect.error
      if (!error)
        throw new Error(`case ${testCase.id} has status ${testCase.expect.status} and no error`)
      // Symbolic account refs are replaced by a well-formed UUID; the service is mocked.
      const body = Object.fromEntries(
        Object.entries(testCase.body).map(([key, value]) => [
          key,
          typeof value === 'string' && value.startsWith('@') ? randomUUID() : value,
        ])
      )
      preferencesMock.upsertUserNotificationPreferences.mockRejectedValueOnce(new Error(error))

      const response = await request(makeApp())
        .put('/external/me/notification-preferences')
        .send(body)

      expect({ id: testCase.id, status: response.status, body: response.body }).toEqual({
        id: testCase.id,
        status: testCase.expect.status,
        body: { error },
      })
      expect(preferencesMock.upsertUserNotificationPreferences).toHaveBeenCalledTimes(index + 1)
    }
  })
})
