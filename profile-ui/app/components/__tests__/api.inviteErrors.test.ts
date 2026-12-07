import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProfileApiError, inviteManagedMember } from '@lib/api'

describe('Profile invitation error mapping', () => {
  beforeEach(() => {
    window.localStorage.clear()
    vi.stubGlobal('fetch', vi.fn())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('explains a refused invitation to a removed member address', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'member_email_retired' }), {
        status: 409,
        statusText: 'Conflict',
      })
    )

    const failure = await inviteManagedMember('removed@example.com', 'Removed', []).catch(
      (error: unknown) => error
    )

    expect(fetch).toHaveBeenCalledOnce()
    expect(failure).toBeInstanceOf(ProfileApiError)
    expect(failure).toMatchObject({
      status: 409,
      code: 'member_email_retired',
      message:
        'This email belongs to a removed member. Ask your Evenfire administrator to restore them.',
    })
  })
})
