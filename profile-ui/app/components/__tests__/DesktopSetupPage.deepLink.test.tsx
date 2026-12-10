import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { AuthState } from '@components/AuthContext/types'
import type { Me } from '@/app/types/profile'
import handoffGolden from '@/test/fixtures/desktop-handoff-links.golden.json'
import DesktopSetupPage from '../../desktop-setup/page'

const mocks = vi.hoisted(() => ({
  authState: { isLoggedIn: true, isLoading: false, me: null } as AuthState,
  createDesktopAuthorization: vi.fn(),
}))

vi.mock('@components/AuthContext', () => ({
  useAuth: () => ({
    authState: mocks.authState,
    checkAuth: vi.fn(),
    login: vi.fn(),
    logout: vi.fn(),
    signOutIncomplete: false,
    signOutPending: false,
    retrySignOut: vi.fn(),
  }),
}))

vi.mock('@lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('@lib/api')>()
  return { ...actual, createDesktopAuthorization: mocks.createDesktopAuthorization }
})

function sessionMember(email: string): Me {
  return {
    id: 'user-1',
    email,
    name: 'Fixture Member',
    role: 'member',
    teamId: null,
    teamName: null,
    profile: {
      displayName: 'Fixture Member',
      channels: {
        emails: [],
        telegramHandles: [],
        slackUserNames: [],
        telegramIds: [],
        discordUserNames: [],
        whatsappNumbers: [],
      },
    },
  }
}

let location: { href: string }

beforeEach(() => {
  mocks.createDesktopAuthorization.mockReset()
  location = { href: 'https://profile.example.com/desktop-setup' }
  vi.stubGlobal('location', location)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

// The golden rows were recorded from the password page this branch replaces, which read the
// email from `?email=`. The page now takes it from the session, so each row's email is the
// session member's, and the link must still be the recorded one byte for byte.
describe('DesktopSetupPage desktop-setup deep link', () => {
  it.each(handoffGolden.setup)(
    'navigates to the exact link of the previous builder for the session email $emailParam',
    async ({ emailParam, authorizationToken, href }) => {
      mocks.authState = { isLoggedIn: true, isLoading: false, me: sessionMember(emailParam) }
      mocks.createDesktopAuthorization.mockResolvedValue({
        authorizationToken,
        expiresInSeconds: 120,
      })

      render(<DesktopSetupPage />)
      fireEvent.click(screen.getByRole('button', { name: /^Authorize Desktop for / }))

      await waitFor(() => expect(location.href).toBe(href))
      expect(mocks.createDesktopAuthorization).toHaveBeenCalledOnce()
      expect(mocks.createDesktopAuthorization).toHaveBeenCalledWith()
    }
  )
})
