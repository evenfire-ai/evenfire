// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { UnavailablePage } from '@pages/UnavailablePage'
import {
  SESSION_UNCONFIRMED_TEXT,
  SessionUnconfirmedError,
} from '../../../../src/sessionUnconfirmed'

const auth = vi.hoisted(() => ({
  busy: false,
  dependencyHealth: null,
  setBooting: vi.fn(),
  setStatus: vi.fn(),
  loadSession: vi.fn(),
}))
vi.mock('@contexts/AuthContext', () => ({ useAuthContext: () => auth }))

afterEach(cleanup)

it('shows a failed recheck without the code of the error', async () => {
  auth.loadSession.mockRejectedValue(
    new Error(
      `Error invoking remote method 'auth:getSessionState': ${new SessionUnconfirmedError()}`
    )
  )
  render(<UnavailablePage />)
  fireEvent.click(screen.getByRole('button', { name: 'Retry Health Check' }))
  await waitFor(() =>
    expect(auth.setStatus).toHaveBeenCalledWith(
      `Health recheck failed: ${SESSION_UNCONFIRMED_TEXT}`,
      'error'
    )
  )
  expect(auth.setBooting).toHaveBeenLastCalledWith(false)
})
