import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { PROFILE_ROUTES } from '@constants/routes'
import type { AcceptInvitationResponse, InvitationPreview } from '@/app/types/api'
import { InvitationClient } from '../../invitations/[token]/InvitationClient'

const TEAMS = [
  { id: 'synthetic-team-one', name: 'Team One', role: 'member' },
  { id: 'synthetic-team-two', name: 'Team Two', role: 'member' },
]

const preview = (teams: typeof TEAMS): InvitationPreview => ({
  id: 'synthetic-invitation-row',
  teamId: teams[0]?.id ?? null,
  teamName: teams[0]?.name ?? null,
  teams,
  email: 'administrator@example.invalid',
  role: 'member',
  purpose: 'member_invitation',
  status: 'pending',
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  acceptedAt: null,
  userId: 'synthetic-user-id',
  passwordPending: true,
})

/**
 * What acceptInvitationInTransaction of control-api answers to an administrator
 * (src/services/directory/membership.ts); the edge passes it on. The password is still
 * pending for somebody who signs in through a provider only.
 */
const accepted = (
  teams: typeof TEAMS,
  state: Partial<AcceptInvitationResponse>
): AcceptInvitationResponse => ({
  accepted: true,
  ...preview(teams),
  purpose: 'member_invitation',
  status: 'accepted',
  acceptedAt: new Date().toISOString(),
  replay: true,
  ...state,
})

function edgeAnswers(status: number, body: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (!String(input).endsWith('/api/v1/invitations/accept')) {
        return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 })
      }
      // HTTP/2 has no status text.
      return new Response(JSON.stringify(body), { status, statusText: '' })
    })
  )
}

async function accept(teams: typeof TEAMS) {
  render(
    <InvitationClient
      invitationToken="synthetic-invitation-link"
      initialInvitation={preview(teams)}
      initialError=""
    />
  )
  fireEvent.click(screen.getByRole('button', { name: 'Accept invitation' }))
}

beforeEach(() => window.localStorage.clear())

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('an administrator who accepts an invitation to a team', () => {
  it.each([
    {
      passwordPending: true,
      teams: TEAMS.slice(0, 1),
      says: 'The team was added to your account.',
    },
    { passwordPending: false, teams: TEAMS, says: 'The teams were added to your account.' },
    { passwordPending: true, teams: [], says: 'The invitation was accepted.' },
  ])('learns that it worked and signs in: $says', async ({ passwordPending, teams, says }) => {
    edgeAnswers(200, accepted(teams, { signInRequired: true, passwordPending }))
    await accept(teams)

    expect(await screen.findByText(says)).toBeInTheDocument()
    expect(screen.getByText('Sign in with your usual account to continue.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute(
      'href',
      PROFILE_ROUTES.login({ email: 'administrator@example.invalid' })
    )
    expect(screen.queryByLabelText('Password')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Set password and continue' })).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('leaves the password form to everybody else', async () => {
    edgeAnswers(200, { ...accepted(TEAMS, {}), replay: undefined })
    await accept(TEAMS)
    expect(await screen.findByRole('button', { name: 'Set password and continue' })).toBeEnabled()
    expect(screen.queryByText('Sign in with your usual account to continue.')).toBeNull()
  })
})
