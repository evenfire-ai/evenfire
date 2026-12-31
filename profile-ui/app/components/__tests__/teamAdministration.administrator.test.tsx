import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import { AuthProvider } from '@components/AuthContext'
import { ProfileAppFrame } from '@components/ProfileAppFrame'
import { ToastProvider } from '@components/Toast'
import { EXTERNAL_REST_API_BASE_URL } from '@constants/api'
import { resetProfileAccessCache } from '@lib/profileAccess'
import MembersLayout from '../../members/layout'
import MembersPage from '../../members/page'

vi.mock('next/navigation', () => ({
  usePathname: () => '/members',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))

// What getMe of control-api answers (src/services/directory/membership.ts): the mark is
// there for an administrator only. The role is the one in the current team, and stays.
const TEAM_ADMIN = {
  id: 'synthetic-member-id',
  email: 'lead@example.invalid',
  name: 'Synthetic Lead',
  picture: null,
  teamId: 'synthetic-team',
  teamName: 'Synthetic Team',
  role: 'admin',
  profile: {
    displayName: 'Synthetic Lead',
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
const ADMINISTRATOR = { ...TEAM_ADMIN, isAdministrator: true }

let me: object
let asked: string[]

function answerTo(path: string): unknown {
  if (path === '/api/v1/me') return me
  if (path === '/api/v1/members/manageable-teams') {
    return {
      items: [
        { id: 'synthetic-team', name: 'Synthetic Team', role: 'admin', canAssignLeader: true },
      ],
    }
  }
  if (path === '/api/v1/members' || path === '/api/v1/members/invitations') return { items: [] }
  if (path === '/api/v1/workflow-approval-mediums/targets') return { items: [] }
  if (path === '/api/v1/desktop/release') return { releaseId: null }
  throw new Error(`unexpected request: ${path}`)
}

beforeEach(() => {
  window.localStorage.clear()
  resetProfileAccessCache()
  asked = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input).replace(EXTERNAL_REST_API_BASE_URL, '')
      asked.push(path)
      return new Response(JSON.stringify(answerTo(path)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

/** Opens /members, as a reload of the page does. */
function openMembers() {
  cleanup()
  resetProfileAccessCache()
  asked = []
  render(
    <ToastProvider>
      <AuthProvider>
        <ProfileAppFrame>
          <MembersLayout>
            <MembersPage />
          </MembersLayout>
        </ProfileAppFrame>
      </AuthProvider>
    </ToastProvider>
  )
}

describe('team administration in Profile UI', () => {
  it('is hidden for an administrator and shown again after they were demoted', async () => {
    me = ADMINISTRATOR
    openMembers()

    expect(
      await screen.findByText('You are an administrator. Manage teams and members in Control UI.')
    ).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Members' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Invite member' })).toBeNull()
    // Their own resources stay.
    const sidebar = within(screen.getByRole('complementary', { name: 'Main navigation' }))
    for (const name of ['Social channels', 'Connected Accounts', 'Settings']) {
      expect(sidebar.getByRole('link', { name })).toBeInTheDocument()
    }
    expect(asked).not.toContain('/api/v1/members')

    me = TEAM_ADMIN
    openMembers()

    expect(await screen.findByRole('link', { name: 'Members' })).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Invite member' })).toBeEnabled()
    expect(screen.queryByText(/You are an administrator/)).toBeNull()
  })
})
