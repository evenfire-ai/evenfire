import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { clearAdminAuthToken, formatApiError } from '../../api'
import {
  type IdentityCapabilities,
  parseIdentityCapabilities,
  saysIdentityCapabilitiesChanged,
} from '../../identityCapabilities'
import { useIdentityCapabilities } from '../useIdentityCapabilities'

// The answers of GET /admin/auth/capabilities, built in control-api/src/routes/admin/auth.ts.
const LEGACY = { identityMode: 'legacy', setup: 'done' } as const
const CANONICAL = { identityMode: 'canonical', setup: 'done' } as const

const fetchMock = vi.fn()

const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('useIdentityCapabilities', () => {
  it.each<[IdentityCapabilities]>([
    [LEGACY],
    [{ identityMode: 'legacy', setup: 'pending' }],
    [CANONICAL],
    [{ identityMode: 'canonical', setup: 'pending' }],
    [{ identityMode: 'unavailable', setup: 'done' }],
  ])('reads %j once', async capabilities => {
    fetchMock.mockResolvedValue(answer(capabilities))
    const { result, rerender } = renderHook(() => useIdentityCapabilities())
    expect(result.current).toMatchObject({ capabilities: null, failed: false, loading: true })

    await waitFor(() => expect(result.current.capabilities).toEqual(capabilities))
    rerender()
    expect(result.current).toMatchObject({ failed: false, loading: false })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]![0]).toBe('/control-api/api/v1/admin/auth/capabilities')
  })

  // The body is the one of control-api/src/app.ts for a route that it does not have.
  it('takes the old accounts from a control-api that does not have the route yet', async () => {
    fetchMock.mockResolvedValueOnce(answer({ error: 'Not Found' }, 404))
    const { result } = renderHook(() => useIdentityCapabilities())
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current).toMatchObject({ capabilities: LEGACY, failed: false })

    fetchMock.mockResolvedValueOnce(answer(CANONICAL))
    act(() => result.current.reload())
    await waitFor(() => expect(result.current.capabilities).toEqual(CANONICAL))
  })

  it('keeps the old answer until a new one is there', async () => {
    fetchMock.mockResolvedValueOnce(answer(LEGACY))
    const { result } = renderHook(() => useIdentityCapabilities())
    await waitFor(() => expect(result.current.capabilities).toEqual(LEGACY))

    let answerSecond = (_: Response) => {}
    fetchMock.mockReturnValueOnce(new Promise<Response>(resolve => (answerSecond = resolve)))
    act(() => result.current.reload())
    expect(result.current).toMatchObject({ capabilities: LEGACY, loading: true })

    answerSecond(answer(CANONICAL))
    await waitFor(() => expect(result.current.capabilities).toEqual(CANONICAL))
  })

  it('does not let a late answer replace a newer one', async () => {
    let answerFirst = (_: Response) => {}
    fetchMock.mockReturnValueOnce(new Promise<Response>(resolve => (answerFirst = resolve)))
    const { result } = renderHook(() => useIdentityCapabilities())

    fetchMock.mockResolvedValueOnce(answer(CANONICAL))
    act(() => result.current.reload())
    await waitFor(() => expect(result.current.capabilities).toEqual(CANONICAL))

    await act(async () => answerFirst(answer(LEGACY)))
    expect(result.current.capabilities).toEqual(CANONICAL)
  })

  it.each<[string, () => Promise<Response>]>([
    ['no answer', async () => Promise.reject(new TypeError('Failed to fetch'))],
    [
      'no answer in time',
      async () => Promise.reject(new DOMException('signal timed out', 'TimeoutError')),
    ],
    ['an error', async () => answer({ error: 'Internal Server Error' }, 500)],
    ['a control-api that is not ready', async () => answer({ error: 'Not Found' }, 503)],
    ['a 404 of something in between', async () => new Response('404 not found', { status: 404 })],
    ['a 404 with another reason', async () => answer({ error: 'not_found' }, 404)],
    ['a mode that nobody knows', async () => answer({ identityMode: 'other', setup: 'done' })],
    ['a page instead of an answer', async () => new Response('<html></html>')],
  ])('guesses no mode from %s, and can ask again', async (_name, respond) => {
    fetchMock.mockImplementationOnce(respond)
    const { result } = renderHook(() => useIdentityCapabilities())
    await waitFor(() => expect(result.current.failed).toBe(true))
    expect(result.current).toMatchObject({ capabilities: null, loading: false })

    fetchMock.mockResolvedValueOnce(answer(LEGACY))
    act(() => result.current.reload())
    await waitFor(() => expect(result.current.capabilities).toEqual(LEGACY))
    expect(result.current.failed).toBe(false)
  })

  it('forgets the old answer when it cannot be read again', async () => {
    fetchMock.mockResolvedValueOnce(answer(LEGACY))
    const { result } = renderHook(() => useIdentityCapabilities())
    await waitFor(() => expect(result.current.capabilities).toEqual(LEGACY))

    fetchMock.mockResolvedValueOnce(answer({ error: 'Internal Server Error' }, 500))
    act(() => result.current.reload())
    await waitFor(() => expect(result.current.failed).toBe(true))
    expect(result.current.capabilities).toBeNull()
  })

  it('survives a session that ends while it reads, as on the sign-in page', async () => {
    let respond = (_: Response) => {}
    fetchMock.mockReturnValueOnce(new Promise<Response>(resolve => (respond = resolve)))
    const { result } = renderHook(() => useIdentityCapabilities())
    act(() => clearAdminAuthToken())
    respond(answer(CANONICAL))
    await waitFor(() => expect(result.current.capabilities).toEqual(CANONICAL))
  })
})

describe('parseIdentityCapabilities', () => {
  it.each([
    [undefined],
    [null],
    [{}],
    [{ identityMode: 'legacy' }],
    [{ identityMode: 'canonical', setup: 'later' }],
    [{ identityMode: 'toString', setup: 'done' }],
  ])('refuses %j', body => {
    expect(() => parseIdentityCapabilities(body)).toThrow('unexpected answer')
  })
})

describe('saysIdentityCapabilitiesChanged', () => {
  const refusal = (status: number, error: string) =>
    formatApiError(new Response(null, { status }), JSON.stringify({ error }))

  it.each([
    // routes/admin/controlAdmins.ts, users.ts, administratorInvitations.ts
    [409, 'unified_accounts'],
    [409, 'unified_accounts_required'],
    [400, 'not_available_with_unified_accounts'],
    // http/errorHandler.ts, for LegacyAdminAuthorityError
    [503, 'legacy_accounts_closed'],
    [503, 'authority_unverifiable'],
    // routes/admin/passwordSignIn.ts and firstSetup.ts
    [409, 'setup_pending'],
    [409, 'setup_unavailable'],
    [400, 'username_not_used'],
    // What a page from before the switch gets: administratorInvitations.ts,
    // designationRules.ts and saveMemberProfile in services/directory/users.ts
    [400, 'expected_required'],
    [400, 'confirmation_required'],
    [400, 'invalid_observed_generation'],
    [409, 'binding_changed'],
  ])('is true for %i %s', (status, code) => {
    expect(saysIdentityCapabilitiesChanged(refusal(status, code))).toBe(true)
  })

  it.each([
    [refusal(409, 'target_changed')],
    [refusal(503, 'identity_busy')],
    [refusal(503, 'member_registration_unavailable')],
    [new Error('unified_accounts')],
    [undefined],
  ])('is false for %s', error => {
    expect(saysIdentityCapabilitiesChanged(error)).toBe(false)
  })
})
