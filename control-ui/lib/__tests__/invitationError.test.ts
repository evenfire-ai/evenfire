import { describe, expect, it } from 'vitest'
import { formatApiError } from '../api'
import {
  describeRestoreInvitationError,
  describeRetiredMemberInvitationError,
} from '../invitationError'

const REMOVED_USER_ID = '11111111-1111-4111-8111-111111111111'

// The body is the invitation guard's real 409 answer (control-api
// routes/admin/teamInvitations.ts sendExistingMemberConflict).
function retiredRefusal(): Error {
  const body = JSON.stringify({
    error: 'member_email_retired',
    message:
      'This email belongs to a removed member. Confirm to invite them again; accepting the invitation restores their account.',
    email: 'removed@example.com',
    removedAt: '2026-12-03T12:00:00.000Z',
    userId: REMOVED_USER_ID,
  })
  return formatApiError(new Response(body, { status: 409, statusText: 'Conflict' }), body)
}

describe('describeRetiredMemberInvitationError', () => {
  it('shows removedAt from the 409 body', () => {
    const error = retiredRefusal()
    // Positive: the raw error carries the code the helper keys on.
    expect((error as Error & { code?: string }).code).toBe('member_email_retired')
    expect(describeRetiredMemberInvitationError(error)).toEqual({
      removedAt: '2026-12-03T12:00:00.000Z',
      userId: REMOVED_USER_ID,
    })
  })

  it('detects the refusal by its code, not its message text', () => {
    const body = JSON.stringify({ error: 'member_email_retired', message: 'Any other wording' })
    const error = formatApiError(new Response(body, { status: 409, statusText: 'Conflict' }), body)
    expect(describeRetiredMemberInvitationError(error)).toEqual({
      removedAt: null,
      userId: null,
    })
  })

  it('leaves every other error to the caller', () => {
    const body = JSON.stringify({ error: 'member_exists', message: 'A member with this email' })
    const other = formatApiError(new Response(body, { status: 409, statusText: 'Conflict' }), body)
    expect(describeRetiredMemberInvitationError(other)).toBeUndefined()
    expect(describeRetiredMemberInvitationError('boom')).toBeUndefined()
  })
})

describe('describeRestoreInvitationError', () => {
  it('shows the member_not_removed refusal without the status prefix', () => {
    // The route's real answer (teamInvitations.ts sendMemberNotRemoved).
    const body = JSON.stringify({
      error: 'member_not_removed',
      message: 'This email does not belong to a removed member.',
      email: 'removed@example.com',
    })
    const error = formatApiError(new Response(body, { status: 409, statusText: 'Conflict' }), body)
    expect(error.message).toBe('409 Conflict - This email does not belong to a removed member.')
    expect(describeRestoreInvitationError(error)).toBe(
      'This email does not belong to a removed member.'
    )
  })

  it('keeps the message of any other error', () => {
    expect(describeRestoreInvitationError(new Error('upstream failure'))).toBe('upstream failure')
    expect(describeRestoreInvitationError('boom')).toBe('Failed to create invitation')
  })
})
