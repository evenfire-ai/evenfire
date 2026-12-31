// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, waitFor } from '@testing-library/react'
import {
  SESSION_UNCONFIRMED_TEXT,
  SessionUnconfirmedError,
} from '../../../../src/sessionUnconfirmed'
import type { SessionRenewalState } from '../../../../src/types'
import {
  installAppControllerClerum,
  renderAppController,
} from '../domain/__tests__/__fixtures__/appControllerHarness'
import { uninstallMockClerum } from '../domain/__tests__/__fixtures__/mockClerum'

afterEach(() => {
  cleanup()
  uninstallMockClerum()
})

it('shows the state main had when the window opened, and then each change', async () => {
  const { clerum, handle } = installAppControllerClerum()
  let notify!: (state: SessionRenewalState) => void
  const unsubscribe = vi.fn()
  const { auth } = clerum as unknown as { auth: Record<string, unknown> }
  auth.onSessionRenewalChanged = vi.fn((listener: typeof notify) => {
    notify = listener
    return unsubscribe
  })
  const answer = handle.getSessionState.getMockImplementation() as () => Promise<object>
  handle.getSessionState.mockImplementation(async () => ({
    ...(await answer()),
    sessionRenewal: 'unrenewed',
  }))

  const app = renderAppController()
  await waitFor(() => expect(app.result.current.sessionRenewal).toBe('unrenewed'))
  // The session goes on: nobody is signed out.
  await waitFor(() => expect(app.result.current.isAuthenticated).toBe(true))
  act(() => notify('upgrade'))
  expect(app.result.current.sessionRenewal).toBe('upgrade')
  act(() => notify('ok'))
  expect(app.result.current.sessionRenewal).toBe('ok')
  expect(app.result.current.isAuthenticated).toBe(true)
  app.unmount()
  expect(unsubscribe).toHaveBeenCalledTimes(1)
})

it('keeps a change that came while the rest of the session was loading', async () => {
  const { clerum, handle } = installAppControllerClerum({ delayAuthenticatedLoad: true })
  let notify!: (state: SessionRenewalState) => void
  const { auth } = clerum as unknown as { auth: Record<string, unknown> }
  auth.onSessionRenewalChanged = (listener: typeof notify) => {
    notify = listener
    return () => undefined
  }
  const answer = handle.getSessionState.getMockImplementation() as () => Promise<object>
  handle.getSessionState.mockImplementation(async () => ({
    ...(await answer()),
    sessionRenewal: 'unrenewed',
  }))

  const app = renderAppController()
  await waitFor(() => expect(app.result.current.sessionRenewal).toBe('unrenewed'))
  act(() => notify('ok'))
  await act(async () => handle.resolveAuthenticatedLoad())
  expect(app.result.current.sessionRenewal).toBe('ok')
  app.unmount()
})

it('shows no internal code when the session cannot be loaded after signing out', async () => {
  const { handle } = installAppControllerClerum()
  handle.logout.mockResolvedValue({ ok: true, sessionGeneration: 2 })
  const app = renderAppController()
  await waitFor(() => expect(app.result.current.isAuthenticated).toBe(true))
  await waitFor(() => expect(app.result.current.initialExperienceLoading).toBe(false))
  handle.setSessionStateError(
    new Error(
      `Error invoking remote method 'auth:getSessionState': ${new SessionUnconfirmedError()}`
    )
  )

  await act(async () => app.result.current.handleLogout())
  expect(app.result.current.statusText).toBe(
    `Signed out, but could not refresh the desktop session: ${SESSION_UNCONFIRMED_TEXT}`
  )
  expect(app.result.current.isAuthenticated).toBe(false)
  app.unmount()
})
