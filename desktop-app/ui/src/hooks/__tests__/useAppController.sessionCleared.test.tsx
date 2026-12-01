// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, waitFor } from '@testing-library/react'
import type { AppService } from '../../../../src/appService.js'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
} from '../../../../testSupport/appService.nativeCommitTestHarness.js'
import {
  installAppControllerClerum,
  renderAppController,
} from '../domain/__tests__/__fixtures__/appControllerHarness'
import { uninstallMockClerum } from '../domain/__tests__/__fixtures__/mockClerum'
import { desktopQueryKeys } from '../domain/queryKeys'

afterEach(() => {
  cleanup()
  uninstallMockClerum()
})

describe('useAppController session-cleared notice', () => {
  it('runs the signed-out transition when main ends the session', async () => {
    const { clerum, handle } = installAppControllerClerum()
    let notifySessionCleared: (() => void) | null = null
    const auth = (clerum as unknown as { auth: { onSessionCleared: ReturnType<typeof vi.fn> } })
      .auth
    auth.onSessionCleared = vi.fn((listener: () => void) => {
      notifySessionCleared = listener
      return () => undefined
    })

    const app = renderAppController()
    await waitFor(() => expect(app.result.current.isAuthenticated).toBe(true))
    const gfsRootKey = [...desktopQueryKeys.gfsRoot, 'session-cleared-probe']
    app.queryClient.setQueryData(gfsRootKey, { held: true })
    const sessionStateCallsBefore = handle.getSessionState.mock.calls.length
    if (!notifySessionCleared) throw new Error('the controller did not subscribe to the notice')

    handle.getSessionState.mockImplementation(async () => ({
      authenticated: false,
      me: null,
      sessionGeneration: 2,
    }))
    act(() => {
      notifySessionCleared?.()
    })

    await waitFor(() => expect(app.result.current.isAuthenticated).toBe(false))
    expect(handle.getSessionState.mock.calls.length).toBeGreaterThan(sessionStateCallsBefore)
    expect(app.result.current.me).toBeNull()
    // The signed-out branch of loadSession drops every GFS query.
    expect(app.queryClient.getQueryData(gfsRootKey)).toBeUndefined()
    app.unmount()
  })
})

describe('useAppController retained environment behavior', () => {
  afterEach(async () => {
    vi.restoreAllMocks()
    await cleanupNativeCommitTestHarness()
  })

  it('keeps a committed environment selected when origin discovery rejects', async () => {
    const native = await createNativeCommitTestHarness()
    const { AuthClient } = await import('../../../../src/authClient.js')
    const discovery = vi
      .spyOn(AuthClient.prototype, 'getDesktopEnvironment')
      .mockRejectedValue(new Error('Profile UI discovery fixture unavailable'))
    const nativeService = native.service as unknown as AppService
    const { clerum, handle } = installAppControllerClerum({
      startAuthenticated: false,
      runtimeConfigState: native.runtimeConfig.getDesktopRuntimeConfigState(),
    })
    const auth = (clerum as unknown as { auth: Record<string, ReturnType<typeof vi.fn>> }).auth
    auth.saveRuntimeConfig.mockImplementation(async config => {
      const state = await nativeService.saveRuntimeConfig(config)
      handle.setRuntimeConfigState(state)
      return state
    })

    const app = renderAppController()
    await waitFor(() =>
      expect(app.result.current.runtimeConfigState?.activeOptionId).toBe(native.optionA.id)
    )
    await act(async () =>
      app.result.current.handleSaveRuntimeConfig({
        externalRestApiBaseUrl: native.restB,
        rpcProxyBaseUrl: native.optionB.rpcProxyBaseUrl,
        appName: 'Environment B',
      })
    )

    expect(discovery).toHaveBeenCalledExactlyOnceWith(native.restB, 10_000)
    await waitFor(() =>
      expect(app.result.current.runtimeConfigState?.activeOptionId).toBe(native.optionB.id)
    )
    expect(app.result.current.runtimeConfigState?.currentConfig).toMatchObject({
      externalRestApiBaseUrl: native.restB,
      rpcProxyBaseUrl: native.optionB.rpcProxyBaseUrl,
    })
    expect(native.runtimeConfig.captureProfileOriginBinding()).not.toHaveProperty(
      'profileUiBaseUrl'
    )
    app.unmount()
  })
})
