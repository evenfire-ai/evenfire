// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, screen } from '@testing-library/react'
import type { SessionRenewalState } from '../../../src/types'
import {
  bootApp,
  installShellBridge,
  setUpShellEnvironment,
  tearDownShellEnvironment,
} from './__fixtures__/appShellHarness'

beforeEach(() => setUpShellEnvironment({ timeline: [], step: 'boot' }))
afterEach(tearDownShellEnvironment)

it('tells the user that the session is not renewed, takes nothing away, and stops saying it', async () => {
  const bridge = installShellBridge()
  let notify!: (state: SessionRenewalState) => void
  bridge.auth.onSessionRenewalChanged = vi.fn((listener: typeof notify) => {
    notify = listener
    return () => undefined
  })
  await bootApp()
  expect(screen.queryByText(/renew your session/)).toBeNull()
  const regions = screen.getAllByRole('status')

  act(() => notify('unrenewed'))
  const text = screen.getByText(/^Evenfire could not renew your session\./)
  // A screen reader only announces what changes in a region that it already knew.
  expect(regions).toContain(text.closest('[role="status"]'))
  act(() => notify('upgrade'))
  expect(screen.getByText(/^This version of Evenfire is too old/)).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Open Chat X' })).toBeTruthy()

  act(() => notify('ok'))
  expect(screen.queryByText(/renew your session/)).toBeNull()
})
