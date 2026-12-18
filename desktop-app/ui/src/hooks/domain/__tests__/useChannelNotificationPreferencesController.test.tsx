// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { UserNotificationPreferences } from '../../../../../src/types'
import { useChannelNotificationPreferencesController } from '../useChannelNotificationPreferencesController'

function installNotificationPreferences(get: () => Promise<UserNotificationPreferences>) {
  const clerum = {
    notificationPreferences: {
      get: vi.fn(get),
      update: vi.fn(),
    },
  }
  Object.defineProperty(window, 'clerum', { configurable: true, value: clerum })
  return clerum.notificationPreferences
}

afterEach(() => {
  cleanup()
  delete (window as { clerum?: unknown }).clerum
  vi.restoreAllMocks()
})

it('reports the fallback as off before preferences load, and takes the loaded value', async () => {
  let resolveGet: (value: UserNotificationPreferences) => void = () => {
    throw new Error('get was not called')
  }
  const api = installNotificationPreferences(
    () =>
      new Promise<UserNotificationPreferences>(resolve => {
        resolveGet = resolve
      })
  )
  const pushToast = vi.fn()

  const { result } = renderHook(() =>
    useChannelNotificationPreferencesController({ isAuthenticated: true, pushToast })
  )

  await waitFor(() => expect(api.get).toHaveBeenCalledTimes(1))
  expect(result.current.channelNotificationPreferencesLoading).toBe(true)
  expect(result.current.channelNotificationPreferences.channelFallbackEnabled).toBe(false)

  await act(async () => {
    resolveGet({ preferredMedium: null, channelFallbackEnabled: true, verifiedMedia: [] })
  })

  expect(result.current.channelNotificationPreferences.channelFallbackEnabled).toBe(true)
  expect(pushToast).not.toHaveBeenCalled()
})

it('reports the fallback as off when signed out', async () => {
  const api = installNotificationPreferences(async () => ({
    preferredMedium: null,
    channelFallbackEnabled: true,
    verifiedMedia: [],
  }))
  const pushToast = vi.fn()

  const { result, rerender } = renderHook(
    ({ isAuthenticated }: { isAuthenticated: boolean }) =>
      useChannelNotificationPreferencesController({ isAuthenticated, pushToast }),
    { initialProps: { isAuthenticated: true } }
  )
  await waitFor(() =>
    expect(result.current.channelNotificationPreferences.channelFallbackEnabled).toBe(true)
  )
  expect(api.get).toHaveBeenCalledTimes(1)

  rerender({ isAuthenticated: false })

  await waitFor(() =>
    expect(result.current.channelNotificationPreferences.channelFallbackEnabled).toBe(false)
  )
  expect(api.get).toHaveBeenCalledTimes(1)
})

it.each([
  { reason: '409', error: new Error('409 Conflict: channel_fallback_opt_in_required') },
  { reason: '400', error: new Error('400 Bad Request: preferred_medium_not_verified') },
  { reason: 'network', error: new TypeError('fetch failed') },
])('a failed save shows the error and keeps the held preferences: $reason', async ({ error }) => {
  const loaded: UserNotificationPreferences = {
    preferredMedium: 'telegram',
    channelFallbackEnabled: false,
    verifiedMedia: ['slack', 'telegram'],
  }
  const api = installNotificationPreferences(async () => loaded)
  api.update.mockRejectedValue(error)
  const pushToast = vi.fn()

  const { result } = renderHook(() =>
    useChannelNotificationPreferencesController({ isAuthenticated: true, pushToast })
  )
  await waitFor(() => expect(result.current.channelNotificationPreferences).toStrictEqual(loaded))
  expect(result.current.channelNotificationPreferencesLoading).toBe(false)

  await act(async () => {
    await result.current.saveChannelNotificationPreferences({ preferredMedium: 'slack' })
  })

  expect(api.update).toHaveBeenCalledTimes(1)
  expect(api.update).toHaveBeenCalledWith({ preferredMedium: 'slack' })
  expect(pushToast).toHaveBeenCalledTimes(1)
  expect(pushToast).toHaveBeenCalledWith(
    `Failed to save channel notification preferences: ${error.message}`,
    'error'
  )
  expect(result.current.channelNotificationPreferences).toStrictEqual(loaded)
  expect(result.current.channelNotificationPreferencesSaving).toBe(false)
})
