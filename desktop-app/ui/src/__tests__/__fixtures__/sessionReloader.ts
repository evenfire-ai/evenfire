import { vi } from 'vitest'
import { act } from '@testing-library/react'

type Bridge = Record<string, any>
type Snapshot = { attemptId: number; phase: 'ended'; outcome: 'signed_in' }

/**
 * Makes the window load the session again without a new document, as it does once a sign-in through
 * the browser has gone well: a password sign-in that crosses it can leave another user inside.
 * Install it before the App mounts.
 */
export function sessionReloader(bridge: Bridge): () => Promise<void> {
  let tell: ((snapshot: Snapshot) => void) | null = null
  let attemptId = 0
  bridge.auth.onBrowserSignInChanged = vi.fn((listener: typeof tell) => {
    tell = listener
    return vi.fn()
  })
  bridge.auth.acknowledgeBrowserSignInResult = vi.fn(async (id: number) => ({
    attemptId: id,
    phase: 'idle',
  }))
  return async () => {
    if (!tell) throw new Error('the App did not subscribe to the browser sign-in')
    attemptId += 1
    await act(async () => {
      tell!({ attemptId, phase: 'ended', outcome: 'signed_in' })
      await Promise.resolve()
    })
  }
}
