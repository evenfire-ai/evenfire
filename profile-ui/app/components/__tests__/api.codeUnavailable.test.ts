import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProfileApiError, clearUnconfirmedLogout } from '@lib/api'
import {
  createWorkflowApprovalMediumChallenge,
  createWorkflowApprovalMediumLinkSession,
} from '@lib/approvalChannels'

const RETRY_MESSAGE = 'A verification code could not be created right now. Try again in a moment.'

function unavailableResponse(code: string): Response {
  return new Response(JSON.stringify({ error: code }), {
    status: 503,
    statusText: 'Service Unavailable',
    headers: { 'Content-Type': 'application/json' },
  })
}

async function rejectionOf(request: Promise<unknown>): Promise<unknown> {
  try {
    await request
  } catch (err) {
    return err
  }
  throw new Error('Expected the request to reject')
}

describe('Profile API verification code unavailability', () => {
  beforeEach(() => {
    window.localStorage.clear()
    clearUnconfirmedLogout()
    vi.stubGlobal('fetch', vi.fn())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each([
    [
      'challenge_code_unavailable',
      '/api/v1/workflow-approval-mediums/challenges',
      () =>
        createWorkflowApprovalMediumChallenge({
          medium: 'telegram',
          targetId: 'fixture-target-1',
        }),
    ],
    [
      'link_session_code_unavailable',
      '/api/v1/workflow-approval-mediums/link-sessions',
      () =>
        createWorkflowApprovalMediumLinkSession({
          medium: 'slack',
          targetId: 'fixture-target-2',
        }),
    ],
  ])('reports the retry message for a 503 %s answer', async (code, endpoint, startRequest) => {
    vi.mocked(fetch).mockResolvedValueOnce(unavailableResponse(code))

    const error = await rejectionOf(startRequest())

    expect(error).toBeInstanceOf(ProfileApiError)
    expect((error as ProfileApiError).status).toBe(503)
    expect((error as ProfileApiError).code).toBe(code)
    expect((error as ProfileApiError).message).toBe(RETRY_MESSAGE)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(String(vi.mocked(fetch).mock.calls[0]?.[0])).toContain(endpoint)
  })

  it('keeps the generic message for a 503 with another error code', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(unavailableResponse('rate_limit_unavailable'))

    const error = await rejectionOf(
      createWorkflowApprovalMediumChallenge({
        medium: 'telegram',
        targetId: 'fixture-target-1',
      })
    )

    expect(error).toBeInstanceOf(ProfileApiError)
    expect((error as ProfileApiError).status).toBe(503)
    expect((error as ProfileApiError).code).toBe('rate_limit_unavailable')
    expect((error as ProfileApiError).message).toBe(
      '503 Service Unavailable - rate_limit_unavailable'
    )
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(String(vi.mocked(fetch).mock.calls[0]?.[0])).toContain(
      '/api/v1/workflow-approval-mediums/challenges'
    )
  })
})
