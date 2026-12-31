import type { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { POST } from '../../app/admin-invitations/[token]/complete/route'
import AcceptControlAdminInvitationPage from '../../app/admin-invitations/[token]/page'

const push = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }))

// It imports `server-only`, which exists only inside a Next build.
vi.mock('@lib/controlAdminCsrf', () => ({
  createControlAdminInvitationCsrfToken: () => 'fixture-csrf',
  verifyControlAdminInvitationCsrfToken: (_token: string, csrf: string) => csrf === 'fixture-csrf',
}))

// The answers are built in control-api/src/routes/admin/administratorInvitations.ts
// (openInvitation, acceptInvitation), auth.ts (capabilities) and http/errorHandler.ts (503).
type Answer = { status: number; body: unknown } | 'lost'
const answer = (status: number, body: unknown): Answer => ({ status, body })
const UNIFIED = answer(200, { identityMode: 'canonical', setup: 'done' })
const LEGACY = answer(200, { identityMode: 'legacy', setup: 'done' })
const EMAIL = 'new-admin@example.test'
const VALID = answer(200, { valid: true, email: EMAIL, invitationUuid: 'fixture-invitation-id' })
const DONE = answer(200, { completed: true, login: { email: EMAIL } })
const TOKEN = 'fixture-invitation'
const ACCOUNT_EXISTS =
  'This invitation cannot be used, because there is an Evenfire account with this address by now. Ask an administrator to make that account an administrator.'
const ACCEPTED =
  'This invitation was accepted already. Sign in with your email address and password.'
const UNKNOWN_OUTCOME =
  'There was no answer in time, so the account may have been created. Open the invitation link again to see whether it was.'

let replies: { capabilities: Answer; validate: Answer; complete: Answer }
let completed: unknown[]

beforeEach(() => {
  push.mockClear()
  completed = []
  replies = { capabilities: UNIFIED, validate: VALID, complete: DONE }
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const route = String(input).split('/').pop() as keyof typeof replies
      if (route === 'complete') completed.push(JSON.parse(String(init!.body)))
      const reply = replies[route]
      if (!reply) throw new Error(`unexpected request: ${String(input)}`)
      if (reply === 'lost') throw new TypeError('fetch failed')
      // Only control-api answers with JSON.
      return typeof reply.body === 'string'
        ? new Response(reply.body, { status: reply.status })
        : Response.json(reply.body, { status: reply.status })
    })
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function openPage(query: Record<string, string> = {}) {
  render(
    await AcceptControlAdminInvitationPage({
      params: Promise.resolve({ token: TOKEN }),
      searchParams: Promise.resolve(query),
    })
  )
}

const FORM = {
  email: EMAIL,
  csrfToken: 'fixture-csrf',
  name: 'New Administrator',
  password: 'fixture-password',
  confirmPassword: 'fixture-password',
}

/** Sends the form as a browser without JavaScript does, and gives where that leads. */
async function sendWithoutJavaScript(values: Record<string, string> = {}) {
  const formData = new FormData()
  for (const [name, value] of Object.entries({ ...FORM, ...values })) formData.set(name, value)
  const res = await POST({ formData: async () => formData } as unknown as NextRequest, {
    params: Promise.resolve({ token: TOKEN }),
  })
  expect(res.status).toBe(303)
  const location = new URL(res.headers.get('location')!, 'http://ui')
  return { path: location.pathname, query: Object.fromEntries(location.searchParams) }
}

async function sendWithJavaScript() {
  await openPage()
  fireEvent.change(screen.getByLabelText('Name *'), { target: { value: ' New Administrator ' } })
  fireEvent.change(screen.getByLabelText('Password *'), { target: { value: FORM.password } })
  fireEvent.change(screen.getByLabelText('Confirm password *'), {
    target: { value: FORM.password },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Finish setup' }))
}

describe('the invitation of an administrator with unified accounts', () => {
  it('asks for a name and one password, and says nothing about a username or the Desktop', async () => {
    await openPage()
    expect(screen.getByRole('heading', { name: 'Become an admin' })).toBeInTheDocument()
    expect(screen.getByText(EMAIL)).toBeInTheDocument()
    const fields = [...document.querySelectorAll('input:not([type=hidden])')]
    expect(fields.map(field => field.getAttribute('name'))).toEqual([
      'name',
      'password',
      'confirmPassword',
    ])
    expect(document.querySelector('form')).toHaveAttribute(
      'action',
      `/admin-invitations/${TOKEN}/complete`
    )
  })

  it('creates the account and leads to the sign-in, with and without JavaScript', async () => {
    await sendWithJavaScript()
    const next = `/admin-invitations/setup-complete?login=${encodeURIComponent(EMAIL)}`
    await waitFor(() => expect(push).toHaveBeenCalledWith(next))
    expect(await sendWithoutJavaScript()).toEqual({
      path: '/admin-invitations/setup-complete',
      query: { login: EMAIL },
    })
    const request = {
      token: TOKEN,
      email: EMAIL,
      name: 'New Administrator',
      password: 'fixture-password',
    }
    expect(completed).toEqual([request, request])
  })

  const refusals: [code: string, reply: Answer, text: string, field?: string][] = [
    [
      'invalid_name',
      answer(400, { error: 'name must be 1 to 120 characters without control characters' }),
      'Name must be 1 to 120 characters without line breaks.',
      'Name *',
    ],
    [
      'invalid_password',
      answer(400, { error: 'password must be between 8 and 256 characters' }),
      'Password must be between 8 and 256 characters.',
      'Password *',
    ],
    [
      'account_rules_not_in_force',
      answer(503, { error: 'account_rules_not_in_force' }),
      'Nothing was created. The database is not ready for new administrators. Tell the administrator who invited you, then try again.',
    ],
    [
      'identity_busy',
      answer(503, { error: 'identity_busy', correlationId: 'fixture' }),
      'Nothing was created. Someone else is changing the same accounts. Try again in a moment.',
    ],
    [
      'member_registration_unavailable',
      answer(503, { error: 'member_registration_unavailable', correlationId: 'fixture' }),
      'The invitation cannot be checked right now. Nothing was created. Try again later.',
    ],
    [
      'authority_unverifiable',
      answer(503, { error: 'authority_unverifiable', correlationId: 'fixture' }),
      'Evenfire cannot verify who administers it right now, so invitations cannot be accepted. Try again later.',
    ],
    [
      'authority_unavailable',
      answer(503, { error: 'authority_unavailable', retryAfterSeconds: 2 }),
      'Evenfire cannot check passwords right now. Try again in a moment.',
    ],
    [
      'rate_limited',
      answer(429, { error: 'rate_limited', retryAfterSeconds: 40 }),
      'Evenfire is busy right now. Nothing was created. Try again in a moment.',
    ],
    ['request_timed_out', 'lost', UNKNOWN_OUTCOME],
    [
      'request_failed',
      answer(500, { error: 'Internal Server Error' }),
      'We could not complete this request. Try again later.',
    ],
  ]

  it('sends nothing more while the next page loads, and can be sent again after a refusal', async () => {
    const button = () => screen.getByRole('button', { name: /^Finish/ })
    replies.complete = answer(503, { error: 'identity_busy', correlationId: 'fixture' })
    await sendWithJavaScript()
    await screen.findByRole('alert')
    await waitFor(() => expect(button()).toBeEnabled())

    replies.complete = DONE
    fireEvent.click(button())
    await waitFor(() => expect(push).toHaveBeenCalled())
    // The page stays until the next one is there.
    await act(async () => {})
    expect(button()).toBeDisabled()
    fireEvent.submit(document.querySelector('form')!)
    expect(completed).toHaveLength(2)
  })

  it.each(refusals)('says why it was refused: %s', async (code, reply, text, label) => {
    replies.complete = reply
    await sendWithJavaScript()
    expect(await screen.findByText(text)).toBeInTheDocument()
    if (label) expect(screen.getByLabelText(label)).toHaveAccessibleDescription(text)
    else expect(screen.getByRole('alert')).toHaveTextContent(text)
    expect(screen.getByLabelText('Name *')).toHaveValue(' New Administrator ')
    cleanup()

    const { path, query } = await sendWithoutJavaScript()
    expect(path).toBe(`/admin-invitations/${TOKEN}`)
    expect(query.error).toBe(code)
    await openPage(query)
    expect(screen.getByText(text)).toBeInTheDocument()
    if (label) expect(screen.getByLabelText(label)).toHaveAccessibleDescription(text)
    expect(screen.getByLabelText('Name *')).toHaveValue('New Administrator')
  })

  it.each([
    ['already_accepted', answer(409, { error: 'already_accepted' }), ACCEPTED, true],
    ['account_exists', answer(409, { error: 'account_exists' }), ACCOUNT_EXISTS, false],
    [
      'invalid_invitation',
      answer(404, { error: 'invalid_invitation' }),
      'This admin invitation is invalid or expired. Ask an administrator for a new one.',
      false,
    ],
  ])('has no form any more after %s', async (_code, reply, text, leadsToSignIn) => {
    const expectOnlyText = () => {
      expect(screen.getByRole('alert')).toHaveTextContent(text)
      expect(document.querySelector('form')).toBeNull()
      const link = screen.queryByRole('link', { name: 'Go to sign in' })
      if (leadsToSignIn) expect(link).toHaveAttribute('href', '/')
      else expect(link).toBeNull()
    }
    replies.complete = reply
    await sendWithJavaScript()
    await screen.findByText(text)
    expectOnlyText()
    cleanup()

    replies.validate = reply
    const { query } = await sendWithoutJavaScript()
    await openPage(query)
    expectOnlyText()
    cleanup()

    await openPage()
    expectOnlyText()
  })

  it.each([
    ['name_required', { name: ' ' }, 'Name *', 'Name is required.'],
    ['password_required', { password: '' }, 'Password *', 'Password is required.'],
    [
      'password_confirmation_required',
      { confirmPassword: '' },
      'Confirm password *',
      'Confirm your password.',
    ],
    [
      'invalid_password',
      { password: 'fixture', confirmPassword: 'fixture' },
      'Password *',
      'Password must be between 8 and 256 characters.',
    ],
    [
      'password_mismatch',
      { confirmPassword: 'fixture-other' },
      'Confirm password *',
      'Password and confirmation must match.',
    ],
  ])('sends nothing with %s', async (code, values, label, text) => {
    const { query } = await sendWithoutJavaScript(values)
    expect(query.error).toBe(code)
    await openPage(query)
    expect(screen.getByLabelText(label)).toHaveAccessibleDescription(text)
    cleanup()

    await openPage()
    for (const [name, value] of Object.entries({ ...FORM, ...values })) {
      const input = document.querySelector(`input:not([type=hidden])[name=${name}]`)
      if (input) fireEvent.change(input, { target: { value } })
    }
    fireEvent.click(screen.getByRole('button', { name: 'Finish setup' }))
    expect(screen.getByLabelText(label)).toHaveAccessibleDescription(text)
    expect(completed).toEqual([])
  })

  it('refuses a form that another page has made', async () => {
    const { query } = await sendWithoutJavaScript({ csrfToken: 'fixture-other' })
    expect(query.error).toBe('form_expired')
    expect(completed).toEqual([])
  })

  it.each(['Your account is locked. Call 555-0100.', 'constructor'])(
    'never shows what the address says: %s',
    async error => {
      await openPage({ error })
      expect(document.body.textContent).not.toContain(error)
      expect(screen.getByRole('alert')).toHaveTextContent(
        'We could not complete this request. Try again later.'
      )
    }
  )

  it.each([
    ['"unavailable"', answer(200, { identityMode: 'unavailable', setup: 'done' })],
    ['nothing', 'lost' as const],
    ['that it failed', answer(500, { error: 'Internal Server Error' })],
    ['that it is not ready', answer(503, { error: 'Not Found' })],
    ['a mode that nobody knows', answer(200, { identityMode: 'other', setup: 'done' })],
    ['less than something in between with a 404', answer(404, '404 not found')],
    ['a 404 with another reason', answer(404, { error: 'not_found' })],
  ])(
    'has a message and no form when control-api says %s about the accounts',
    async (_what, reply) => {
      replies.capabilities = reply
      await openPage()
      expect(screen.getByRole('alert')).toHaveTextContent(/cannot verify who administers it/)
      expect(document.querySelector('form')).toBeNull()
    }
  )

  // The body is the one of control-api/src/app.ts for a route that it does not have.
  it('is not for a control-api from before the unified accounts, which gets the old form', async () => {
    replies.capabilities = answer(404, { error: 'Not Found' })
    await openPage()
    expect(document.querySelector('input[name=username]')).toBeInTheDocument()
    expect(document.querySelector('input[name=name]')).toBeNull()
    expect(console.warn).not.toHaveBeenCalled()
  })

  it('does not say that an account may exist when only the link could not be checked', async () => {
    replies.validate = 'lost'
    await openPage()
    expect(screen.getByRole('alert')).toHaveTextContent(
      'We could not complete this request. Try again later.'
    )
  })

  it('writes no token and no password into the log of the server', async () => {
    replies.complete = answer(503, { error: 'identity_busy', correlationId: 'fixture-correlation' })
    await sendWithoutJavaScript()
    const logged = JSON.stringify(vi.mocked(console.warn).mock.calls)
    expect(logged).toContain('identity_busy')
    expect(logged).not.toContain(TOKEN)
    expect(logged).not.toContain(FORM.password)
  })
})

describe('the form of the old accounts after the switch', () => {
  const CHANGED =
    'How administrators sign in has changed since this page was opened. Fill in the form again.'

  beforeEach(() => {
    replies.complete = answer(400, { error: 'username_not_used' })
  })

  it('leads to the new one with JavaScript', async () => {
    replies.capabilities = LEGACY
    replies.validate = answer(200, {
      valid: true,
      email: EMAIL,
      invitationUuid: 'fixture-invitation-id',
      desktopAccess: null,
    })
    await openPage()
    fireEvent.change(screen.getByLabelText(/^Password/), { target: { value: FORM.password } })
    fireEvent.change(screen.getByLabelText(/^Confirm password/), {
      target: { value: FORM.password },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Finish setup' }))
    await waitFor(() =>
      expect(push).toHaveBeenCalledWith(`/admin-invitations/${TOKEN}?error=form_changed`)
    )
  })

  it('leads to the new one without JavaScript', async () => {
    const formData = new FormData()
    const { name: _name, ...form } = FORM
    for (const [name, value] of Object.entries({ ...form, username: 'fixture-admin' })) {
      formData.set(name, value)
    }
    const res = await POST({ formData: async () => formData } as unknown as NextRequest, {
      params: Promise.resolve({ token: TOKEN }),
    })
    expect(res.headers.get('location')).toBe(`/admin-invitations/${TOKEN}?error=form_changed`)
    replies.validate = VALID
    await openPage({ error: 'form_changed' })
    expect(screen.getByRole('alert')).toHaveTextContent(CHANGED)
    expect(screen.getByLabelText('Name *')).toBeInTheDocument()
  })
})
