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
