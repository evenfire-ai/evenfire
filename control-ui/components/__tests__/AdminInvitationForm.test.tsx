import type { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { STATUS_CODES } from 'node:http'
import { resolve } from 'node:path'
import { validateControlAdminInvitation } from '@lib/api'
import { validateControlAdminInvitationServer } from '@lib/controlAdminPublicServerApi'
import { AdminInvitationForm } from '../../app/admin-invitations/[token]/AdminInvitationForm'
import { POST } from '../../app/admin-invitations/[token]/complete/route'
import AcceptControlAdminInvitationPage from '../../app/admin-invitations/[token]/page'
import { POST as POST_PASSWORD_RESET } from '../../app/admin-password-resets/[token]/complete/route'

const mockPush = vi.fn()

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: mockPush,
  }),
}))

// It imports `server-only`, which exists only inside a Next build.
vi.mock('@lib/controlAdminCsrf', () => ({
  createControlAdminInvitationCsrfToken: () => 'fixture-csrf',
  verifyControlAdminInvitationCsrfToken: (_token: string, csrf: string) => csrf === 'fixture-csrf',
  verifyControlAdminPasswordResetCsrfToken: () => true,
}))

/** control-api's contract test gets the same answers from the routes. */
type Answer = { status: number; body: Record<string, unknown> }
const contract = JSON.parse(
  readFileSync(resolve(__dirname, '../../../tests/contracts/control-ui-error-codes.json'), 'utf8')
) as { adminInvitation: Record<string, Answer>; adminPasswordReset: Record<string, Answer> }

const GENERAL = 'We could not complete this request. Try again later.'
const BUSY =
  'Nothing was changed. Someone else is changing the administrator you replace, or one of their connectors is being renewed. Try again in a moment.'
const TIMED_OUT =
  'Request timed out. Check that Control API and member-registration-service are running.'
const TOKEN = 'fixture-invitation'
const FORM = {
  email: 'member@example.com',
  csrfToken: 'fixture-csrf',
  username: 'member',
  password: 'fixture-password',
  confirmPassword: 'fixture-password',
}

describe('AdminInvitationForm', () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('mounts separate Desktop App password fields and updates the same-password checkbox', () => {
    render(
      <AdminInvitationForm
        csrfToken="fixture-csrf"
        desktopTeams={[{ id: 'team-1', name: 'Engineering' }]}
        email="member@example.com"
        hasDesktopAccess
        token="invite-token"
      />
    )

    expect(screen.getByLabelText('Use same password for Desktop App')).toBeChecked()
    expect(screen.getByLabelText(/^Desktop App password/)).toBeInTheDocument()
    expect(screen.getByLabelText(/^Confirm Desktop App password/)).toBeInTheDocument()

    fireEvent.click(screen.getByLabelText('Use same password for Desktop App'))

    expect(screen.getByLabelText('Use same password for Desktop App')).not.toBeChecked()
    expect(screen.getByLabelText(/^Desktop App password/)).toBeInTheDocument()
    expect(screen.getByLabelText(/^Confirm Desktop App password/)).toBeInTheDocument()
  })
})

/** Answers `complete` with a refusal and `validate` with a valid invitation. */
function stubControlApi({ status, body }: { status: number; body: Answer['body'] | string }) {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const fetchMock = vi.fn(async (url: string | URL | Request) => {
    // control-api/src/routes/admin/auth.ts, GET /admin/auth/capabilities
    if (String(url).endsWith('/capabilities')) {
      return Response.json({ identityMode: 'legacy', setup: 'done' })
    }
    return String(url).endsWith('/validate')
      ? Response.json({
          valid: true,
          email: FORM.email,
          invitationUuid: 'invitation-id',
          desktopAccess: { id: 'desktop-id', teams: [] },
        })
      : new Response(typeof body === 'string' ? body : JSON.stringify(body), {
          status,
          statusText: STATUS_CODES[status],
        })
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function formRequest(values: Record<string, string>): NextRequest {
  const formData = new FormData()
  for (const [name, value] of Object.entries(values)) formData.set(name, value)
  // The routes read nothing else of the request.
  return { formData: async () => formData } as unknown as NextRequest
}

/** What Node rejects with. The DOMException of jsdom is not an `Error`. */
const timeoutError = () =>
  Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' })

const context = { params: Promise.resolve({ token: TOKEN }) }

/** Sends the form without JavaScript and returns the query of the redirect. */
async function submitWithoutJavaScript(values: Record<string, string> = {}) {
  const res = await POST(formRequest({ ...FORM, ...values }), context)
  expect(res.status).toBe(303)
  return Object.fromEntries(new URL(res.headers.get('location')!, 'http://ui').searchParams)
}

async function renderPage(query: Record<string, string>) {
  render(
    await AcceptControlAdminInvitationPage({
      params: Promise.resolve({ token: TOKEN }),
      searchParams: Promise.resolve(query),
    })
  )
}

const LABELS: Record<string, RegExp> = {
  username: /^Username/,
  password: /^Password/,
  confirmPassword: /^Confirm password/,
  memberPassword: /^Desktop App password/,
  confirmMemberPassword: /^Confirm Desktop App password/,
}

function expectOnlyInvalidField(field: string | null, text: string) {
  for (const [name, label] of Object.entries(LABELS)) {
    const input = screen.getByLabelText(label)
    expect(input).toHaveAttribute('aria-invalid', String(name === field))
    if (name === field) expect(input).toHaveAccessibleDescription(text)
  }
  if (field === null) expect(screen.getByText(text)).toHaveClass('cu-banner--error')
}

function submitWithJavaScript() {
  render(
    <AdminInvitationForm
      csrfToken="fixture-csrf"
      desktopTeams={[]}
      email={FORM.email}
      hasDesktopAccess
      token={TOKEN}
    />
  )
  fireEvent.change(screen.getByLabelText(LABELS.password!), { target: { value: FORM.password } })
  fireEvent.change(screen.getByLabelText(LABELS.confirmPassword!), {
    target: { value: FORM.password },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Finish setup' }))
}

const refusals: Array<[code: string, field: string | null, answer: Answer, text: string]> = [
  [
    'invalid_username',
    'username',
    contract.adminInvitation.invalid_username!,
    'Username must be 3-64 characters and use letters, numbers, dots, dashes or underscores.',
  ],
  [
    'invalid_password',
    'password',
    contract.adminInvitation.invalid_password!,
    'Password must be between 8 and 256 characters.',
  ],
  [
    'invalid_member_password',
    'memberPassword',
    contract.adminInvitation.invalid_member_password!,
    'Desktop App password must be between 8 and 256 characters.',
  ],
  // The codes that the services of control-api already send in `error`.
  [
    'duplicate_username',
    'username',
    { status: 409, body: { error: 'duplicate_username' } },
    'That username is already taken.',
  ],
  [
    'duplicate_email',
    null,
    { status: 409, body: { error: 'duplicate_email' } },
    'That email is already registered.',
  ],
  ['removal_busy', null, contract.adminInvitation.removal_busy!, BUSY],
]

describe('a refused admin invitation', () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('covers every refusal of the contract', () => {
    expect(refusals.map(([code]) => code)).toEqual(
      expect.arrayContaining(Object.keys(contract.adminInvitation))
    )
  })

  describe.each(refusals)('%s', (code, field, answer, text) => {
    const reworded = answer.body.code
      ? { ...answer, body: { ...answer.body, error: 'otra frase' } }
      : answer

    it.each([
      ['the sentence of the route', answer],
      ['another sentence', reworded],
    ])('marks the field with JavaScript, with %s', async (_case, sent) => {
      stubControlApi(sent)
      submitWithJavaScript()
      await waitFor(() =>
        field
          ? expect(screen.getByLabelText(LABELS[field]!)).toHaveAttribute('aria-invalid', 'true')
          : expect(screen.getByText(text)).toBeVisible()
      )
      // The client has no text of its own for this one: it shows the server's.
      expectOnlyInvalidField(field, code === 'invalid_username' ? String(sent.body.error) : text)
    })

    it.each([
      ['the sentence of the route', answer],
      ['another sentence', reworded],
    ])('marks the field without JavaScript, with %s', async (_case, sent) => {
      stubControlApi(sent)
      const query = await submitWithoutJavaScript()
      expect(query).toEqual({ error: code, username: FORM.username, ...(field ? { field } : {}) })
      await renderPage(query)
      expectOnlyInvalidField(field, text)
    })
  })

  it('does not blame the admin password for a Desktop App password refused later', async () => {
    // `setInvitationPasswordForUser` trims the password that the route measured whole.
    const answer = { status: 409, body: { error: 'invalid_password' } }
    stubControlApi(answer)
    const query = await submitWithoutJavaScript()
    await renderPage(query)
    expectOnlyInvalidField(null, GENERAL)
    cleanup()

    submitWithJavaScript()
    expect(await screen.findByText('invalid_password')).toBeVisible()
    expectOnlyInvalidField(null, 'invalid_password')
  })

  it.each([
    ['username_required', 'username', { username: '' }, 'Username is required.'],
    ['password_required', 'password', { password: '' }, 'Password is required.'],
    [
      'password_confirmation_required',
      'confirmPassword',
      { confirmPassword: '' },
      'Confirm your password.',
    ],
    ['fields_required', null, { email: '' }, 'All fields are required.'],
    [
      'invalid_password',
      'password',
      { password: 'fixture' },
      'Password must be between 8 and 256 characters.',
    ],
    [
      'password_mismatch',
      'confirmPassword',
      { confirmPassword: 'fixture-other' },
      'Password and confirmation must match.',
    ],
    [
      'invalid_member_password',
      'memberPassword',
      { memberPassword: 'fixture' },
      'Desktop App password must be between 8 and 256 characters.',
    ],
    [
      'member_password_mismatch',
      'confirmMemberPassword',
      { memberPassword: 'fixture-desktop', confirmMemberPassword: 'fixture-other' },
      'Desktop App password and confirmation must match.',
    ],
    [
      'form_expired',
      null,
      { csrfToken: 'fixture-old' },
      'Invitation form expired. Reopen the invitation link.',
    ],
  ])('the console refuses the form: %s', async (code, field, values, text) => {
    const fetchMock = stubControlApi({ status: 500, body: {} })
    const query = await submitWithoutJavaScript(values)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(query.error).toBe(code)
    await renderPage(query)
    expectOnlyInvalidField(field, text)
  })

  it.each([
    [
      // control-api/src/middleware/rateLimitMiddleware.ts
      'too many requests',
      {
        status: 429,
        body: {
          error: 'Too Many Requests',
          code: 'rate_limited',
          message: 'This request limit has been reached. Try again in 8 seconds.',
          retryAfterSeconds: 8,
        },
      },
      'rate_limited',
      'Too many attempts. Try again later.',
    ],
    [
      'a 429 of a proxy, without a code',
      { status: 429, body: '<h1>429 Too Many Requests</h1>' },
      'rate_limited',
      'Too many attempts. Try again later.',
    ],
    [
      'an unknown code',
      { status: 500, body: { error: 'Internal Server Error', code: 'brand_new_code' } },
      'request_failed',
      GENERAL,
    ],
    [
      'an error without a code',
      { status: 500, body: { error: 'Internal Server Error' } },
      'request_failed',
      GENERAL,
    ],
  ])('without JavaScript, %s', async (_case, answer, code, text) => {
    stubControlApi(answer)
    const query = await submitWithoutJavaScript()
    expect(query).toEqual({ error: code, username: FORM.username })
    await renderPage(query)
    expectOnlyInvalidField(null, text)
  })

  it('without JavaScript, says that the request timed out', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(timeoutError()))
    const query = await submitWithoutJavaScript()
    expect(query).toEqual({ error: 'request_timed_out', username: FORM.username })
    stubControlApi({ status: 500, body: {} })
    await renderPage(query)
    expectOnlyInvalidField(null, TIMED_OUT)
  })

  describe('an answer that comes late', () => {
    const SECOND = 1_000

    beforeEach(() => {
      vi.useFakeTimers()
      // The real one does not follow the fake timers.
      vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
        const controller = new AbortController()
        setTimeout(() => controller.abort(timeoutError()), ms)
        return controller.signal
      })
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    /** Answers `complete` with `answer` after `ms`, unless the page gives up before. */
    function answerAfter(ms: number, { status, body }: Answer) {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      vi.stubGlobal(
        'fetch',
        vi.fn(
          (_url: string, init: RequestInit) =>
            new Promise<Response>((resolveAnswer, reject) => {
              setTimeout(
                () =>
                  resolveAnswer(
                    new Response(JSON.stringify(body), { status, statusText: STATUS_CODES[status] })
                  ),
                ms
              )
              init.signal!.addEventListener('abort', () => reject(init.signal!.reason))
            })
        )
      )
    }

    const busy = contract.adminInvitation.removal_busy!

    it('reaches the person after 16 seconds with JavaScript', async () => {
      answerAfter(16 * SECOND, busy)
      submitWithJavaScript()

      await act(() => vi.advanceTimersByTimeAsync(15.5 * SECOND))
      expect(screen.queryByText(TIMED_OUT)).not.toBeInTheDocument()
      await act(() => vi.advanceTimersByTimeAsync(SECOND))

      expectOnlyInvalidField(null, BUSY)
    })

    it('reaches the person after 16 seconds without JavaScript', async () => {
      answerAfter(16 * SECOND, busy)
      const redirect = submitWithoutJavaScript()
      await vi.advanceTimersByTimeAsync(16 * SECOND)
      expect(await redirect).toEqual({ error: 'removal_busy', username: FORM.username })
    })

    it('says after 30 seconds that the request timed out, not that nothing was changed', async () => {
      answerAfter(31 * SECOND, busy)
      submitWithJavaScript()
      await act(() => vi.advanceTimersByTimeAsync(30 * SECOND))
      expectOnlyInvalidField(null, TIMED_OUT)
      expect(screen.queryByText(/Nothing was changed/)).not.toBeInTheDocument()
      cleanup()

      const redirect = submitWithoutJavaScript()
      await vi.advanceTimersByTimeAsync(30 * SECOND)
      expect(await redirect).toEqual({ error: 'request_timed_out', username: FORM.username })
    })

    it.each([
      ['with JavaScript', () => validateControlAdminInvitation(TOKEN)],
      ['without JavaScript', () => validateControlAdminInvitationServer(TOKEN)],
    ])('another request of a signed link still stops after 15 seconds, %s', async (_case, send) => {
      answerAfter(16 * SECOND, { status: 200, body: { valid: true } })
      const settled = vi.fn()
      const request = send().then(settled, settled)

      await vi.advanceTimersByTimeAsync(15 * SECOND - 1)
      expect(settled).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await request

      expect(settled).toHaveBeenCalledWith(expect.objectContaining({ message: TIMED_OUT }))
    })
  })

  it.each(['Your account is locked. Call 555-0100.', 'constructor', 'brand_new_code'])(
    'never shows what the URL says: %s',
    async error => {
      stubControlApi({ status: 500, body: {} })
      await renderPage({ error, field: 'username' })
      expect(screen.queryByText(error)).not.toBeInTheDocument()
      expectOnlyInvalidField('username', GENERAL)
      cleanup()
      await renderPage({ error, field: 'constructor' })
      expect(screen.queryByText(error)).not.toBeInTheDocument()
      expectOnlyInvalidField(null, GENERAL)
    }
  )
})

describe('a refused admin password reset', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it.each(['the sentence of the route', 'otra frase'])('keeps its text, with %s', async error => {
    const { status, body } = contract.adminPasswordReset.invalid_password!
    stubControlApi({ status, body: error === 'otra frase' ? { ...body, error } : body })
    const res = await POST_PASSWORD_RESET(formRequest(FORM), context)
    const location = new URL(res.headers.get('location')!, 'http://ui')
    expect(location.searchParams.get('error')).toBe(
      'Password must be between 8 and 256 characters.'
    )
  })
})
