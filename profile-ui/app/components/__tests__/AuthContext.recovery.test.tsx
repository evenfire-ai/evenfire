import React, { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { resetProfileAccessCache } from '@lib/profileAccess'
import { AuthProvider, useAuth } from '../AuthContext'
import { ToastProvider } from '../Toast'

const apiMocks = vi.hoisted(() => ({
  clearToken: vi.fn(),
  getMe: vi.fn(),
  isSilentApiError: vi.fn(),
  loginWithPassword: vi.fn(),
  logoutProfileUI: vi.fn(),
  setAccountSwitchHandler: vi.fn(),
  setGlobalAuthErrorHandler: vi.fn(),
}))

vi.mock('@lib/api', () => ({
  ...apiMocks,
  checkSession: apiMocks.getMe,
  getMeAfterLogin: apiMocks.getMe,
}))
vi.mock('@lib/profileAccess', () => ({ resetProfileAccessCache: vi.fn() }))

function AuthProbe() {
  const { authState, checkAuth } = useAuth()
  const [checkResult, setCheckResult] = useState('not-checked')
  return (
    <div>
      <div data-testid="auth-state">
        {authState.isLoggedIn ? `signed-in:${authState.me?.email}` : 'signed-out'}
      </div>
      <div data-testid="auth-check-result">{checkResult}</div>
      <button
        type="button"
        onClick={() => {
          void checkAuth().then(result => setCheckResult(result.status))
        }}
      >
        Check recovered session
      </button>
    </div>
  )
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

const member = {
  id: 'recovered-user',
  email: 'member@example.test',
  name: 'Member',
}

beforeEach(() => {
  vi.clearAllMocks()
  apiMocks.isSilentApiError.mockReturnValue(false)
})

afterEach(cleanup)

describe('AuthProvider verified recovery session', () => {
  it('returns an observable retryable result when session hydration is temporarily unavailable', async () => {
    apiMocks.getMe
      .mockResolvedValueOnce(member)
      .mockRejectedValueOnce(new Error('temporary /me outage'))
      .mockResolvedValueOnce(member)

    render(
      <ToastProvider>
        <AuthProvider>
          <AuthProbe />
        </AuthProvider>
      </ToastProvider>
    )

    await waitFor(() => expect(screen.getByTestId('auth-state')).toHaveTextContent('signed-in:'))
    fireEvent.click(screen.getByRole('button', { name: 'Check recovered session' }))
    await waitFor(() =>
      expect(screen.getByTestId('auth-check-result')).toHaveTextContent('unavailable')
    )
    expect(screen.getByTestId('auth-state')).toHaveTextContent('signed-in:member@example.test')

    fireEvent.click(screen.getByRole('button', { name: 'Check recovered session' }))
    await waitFor(() =>
      expect(screen.getByTestId('auth-check-result')).toHaveTextContent('authenticated')
    )
    expect(screen.getByTestId('auth-state')).toHaveTextContent('signed-in:member@example.test')
  })

  it('ignores an older anonymous auth check after recovery establishes a session', async () => {
    const initialAnonymousCheck = deferred<typeof member>()
    apiMocks.getMe.mockReturnValueOnce(initialAnonymousCheck.promise).mockResolvedValueOnce(member)

    render(
      <ToastProvider>
        <AuthProvider>
          <AuthProbe />
        </AuthProvider>
      </ToastProvider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Check recovered session' }))
    await waitFor(() =>
      expect(screen.getByTestId('auth-state')).toHaveTextContent('signed-in:member@example.test')
    )

    await act(async () => {
      initialAnonymousCheck.reject(new Error('anonymous request completed after recovery'))
      await initialAnonymousCheck.promise.catch(() => undefined)
    })

    expect(screen.getByTestId('auth-state')).toHaveTextContent('signed-in:member@example.test')
    expect(apiMocks.clearToken).not.toHaveBeenCalled()
  })

  it('forgets the teams of the user when the check finds no session', async () => {
    apiMocks.getMe.mockResolvedValueOnce(member).mockRejectedValueOnce(new Error('Session expired'))
    render(
      <ToastProvider>
        <AuthProvider>
          <AuthProbe />
        </AuthProvider>
      </ToastProvider>
    )
    await waitFor(() => expect(screen.getByTestId('auth-state')).toHaveTextContent('signed-in:'))
    expect(resetProfileAccessCache).not.toHaveBeenCalled()

    apiMocks.isSilentApiError.mockReturnValue(true)
    fireEvent.click(screen.getByRole('button', { name: 'Check recovered session' }))
    await waitFor(() => expect(screen.getByTestId('auth-state')).toHaveTextContent('signed-out'))
    expect(resetProfileAccessCache).toHaveBeenCalledTimes(1)
  })
})
