import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import Page from '../../app/page'
import { AuthProvider } from '../AuthContext'
import { ToastProvider } from '../Toast'

const page = vi.hoisted(() => ({ search: '', replace: vi.fn() }))

vi.mock('next/navigation', () => {
  const router = { replace: page.replace }
  return { useRouter: () => router, useSearchParams: () => new URLSearchParams(page.search) }
})

// The answers are built in control-api/src: routes/admin/auth.ts (capabilities, reset),
// routes/admin/passwordSignIn.ts and middleware/passwordLoginAdmission.ts (sign-in),
// routes/admin/firstSetup.ts (setup).
type Answer = { status: number; body: unknown }
const answer = (status: number, body: unknown): Answer => ({ status, body })
const mode = (identityMode: string, setup = 'done') => answer(200, { identityMode, setup })
const LEGACY = mode('legacy')
const UNIFIED = mode('canonical')
const PENDING = mode('canonical', 'pending')
const UNAVAILABLE = mode('unavailable')
const UNAUTHORIZED = answer(401, { error: 'Unauthorized' })
const ME = {
  id: 'fixture-administrator',
  username: 'admin@example.test',
  email: 'admin@example.test',
  name: 'Fixture Administrator',
  role: 'admin',
}

const CAPABILITIES = 'GET /admin/auth/capabilities'
const WHO_AM_I = 'GET /admin/auth/me'
const LOGIN = 'POST /admin/auth/login'
const RESET = 'POST /admin/auth/password-reset/request'
const SETUP = 'POST /admin/auth/setup'

type Reply = Answer | 'lost' | Promise<Answer>
/** What control-api answers to each request. The last answer of a list stays. */
let replies: Record<string, Reply[]>
let sent: { request: string; body: unknown }[]

const bodies = (request: string) => sent.filter(one => one.request === request).map(one => one.body)

beforeEach(() => {
  page.search = ''
  page.replace.mockClear()
  sent = []
  replies = {
    [WHO_AM_I]: [UNAUTHORIZED],
    'GET /admin/auth/oidc/configuration': [answer(200, { ready: false, displayLabel: null })],
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input).replace(/^.*\/api\/v1/, '')
      const request = `${init?.method ?? 'GET'} ${path}`
      sent.push({ request, body: init?.body ? JSON.parse(String(init.body)) : undefined })
      const list = replies[request]
      if (!list) throw new Error(`unexpected request: ${request}`)
      const reply = await (list.length > 1 ? list.shift()! : list[0]!)
      if (reply === 'lost') throw new TypeError('Failed to fetch')
      return new Response(JSON.stringify(reply.body), { status: reply.status })
    })
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function open(...capabilities: Reply[]) {
  replies[CAPABILITIES] = capabilities
  render(
    <ToastProvider>
      <AuthProvider>
        <Page />
      </AuthProvider>
    </ToastProvider>
  )
}

const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))

async function signIn(label: string, login: string) {
  await screen.findByLabelText(label)
  type(label, login)
  type('Password', 'fixture-password')
  press('Sign in')
}

const alert = async () => (await screen.findByRole('alert')).textContent

describe('the sign-in page', () => {
  it('sign-in asks for email in canonical mode and username in legacy mode', async () => {
    replies[LOGIN] = [UNAUTHORIZED]
    open(LEGACY)
    await signIn('Username or email', ' operator ')
    expect(await screen.findByText('401 - {"error":"Unauthorized"}')).toBeInTheDocument()
    expect(screen.getByText('Sign in with your configured operator account.')).toBeInTheDocument()
    const old = screen.getByLabelText('Username or email')
    expect(old).toHaveAttribute('id', 'cu-login-user')
    expect(old).not.toHaveAttribute('type')
    expect(bodies(LOGIN)).toEqual([{ username: 'operator', password: 'fixture-password' }])

    cleanup()
    open(UNIFIED)
    await signIn('Email', 'admin@example.test')
    expect(screen.queryByLabelText('Username or email')).toBeNull()
    expect(screen.getByLabelText('Email')).toHaveAttribute('id', 'cu-login-user')
    expect(screen.getByLabelText('Email')).toHaveAttribute('type', 'email')
    // The same field of the request. It is what control-api reads with either accounts.
    await waitFor(() => expect(bodies(LOGIN)).toHaveLength(2))
    expect(bodies(LOGIN)[1]).toEqual({
      username: 'admin@example.test',
      password: 'fixture-password',
    })
  })

  it.each([
    ['answers "unavailable"', UNAVAILABLE, /cannot verify who administers it/],
    ['answers with an error', answer(500, { error: 'Internal Server Error' }), /no answer/],
    ['does not answer', 'lost' as const, /no answer/],
  ])(
    'unavailable shows a clear message instead of a sign-in form: control-api %s',
    async (_what, reply, text) => {
      page.search = 'refused=no_account'
      open(reply, UNIFIED)
      expect(await alert()).toMatch(text)
      expect(document.querySelector('form, input')).toBeNull()
      expect(sent.map(one => one.request)).not.toContain('GET /admin/auth/oidc/configuration')

      press('Try again')
      expect(await screen.findByLabelText('Email')).toBeInTheDocument()
    }
  )

  it.each([
    [
      UNAUTHORIZED,
      'The email and password do not match an account that can sign in to Control UI.',
    ],
    [answer(400, { error: 'invalid_request' }), 'Enter your email address and your password.'],
    [
      answer(429, { error: 'rate_limited', retryAfterSeconds: 40 }),
      'Evenfire cannot check the password right now. Try again in 40 seconds.',
    ],
    [
      answer(429, { error: 'rate_limited', retryAfterSeconds: 840 }),
      'Too many attempts. Try again in 14 minutes.',
    ],
    [
      answer(503, { error: 'authority_unavailable', retryAfterSeconds: 2 }),
      'Evenfire cannot check passwords right now. Try again in 2 seconds.',
    ],
    [answer(500, { error: 'Internal Server Error' }), 'The sign-in did not work. Try again later.'],
    ['lost' as const, 'There was no answer from Evenfire. Check your connection and try again.'],
  ])('says in words why unified accounts were refused: %j', async (reply, text) => {
    replies[LOGIN] = [reply]
    open(UNIFIED)
    await signIn('Email', 'admin@example.test')
    expect(await alert()).toBe(text)
    expect(bodies(CAPABILITIES)).toHaveLength(1)
  })

  it('asks again how to sign in when a refusal says that this has changed', async () => {
    replies[LOGIN] = [answer(503, { error: 'authority_unverifiable', correlationId: 'fixture' })]
    open(UNIFIED, UNAVAILABLE)
    await signIn('Email', 'admin@example.test')
    expect(await screen.findByText(/cannot verify who administers it/)).toBeInTheDocument()
    expect(document.querySelector('form')).toBeNull()
  })

  it.each([
    ['old', LEGACY, 'Username or email'],
    ['unified', UNIFIED, 'Email'],
  ])(
    'does not say that anything has changed when it has not, with %s accounts',
    async (_which, sameMode, label) => {
      const unverifiable = answer(503, {
        error: 'authority_unverifiable',
        correlationId: 'fixture',
      })
      replies[LOGIN] = [unverifiable]
      replies[RESET] = [unverifiable]
      open(sameMode)
      await signIn(label, 'admin@example.test')
      const text = 'Evenfire could not verify who administers it. Try again.'
      expect(await screen.findByText(text)).toBeInTheDocument()
      await waitFor(() => expect(bodies(CAPABILITIES)).toHaveLength(2))
      expect(screen.getByLabelText(label)).toHaveValue('admin@example.test')

      press('Forgot my password')
      expect(screen.queryByText(text)).toBeNull()
      press('Send reset link')
      expect(await screen.findByText(text)).toBeInTheDocument()
      await waitFor(() => expect(bodies(CAPABILITIES)).toHaveLength(3))
      expect(screen.queryByText(/has changed/)).toBeNull()
    }
  )

  it('says that it has changed when a refusal is followed by another mode', async () => {
    replies[LOGIN] = [answer(409, { error: 'unified_accounts_required' })]
    open(UNIFIED, UNIFIED, LEGACY)
    await signIn('Email', 'admin@example.test')
    expect(await alert()).toBe('The sign-in did not work. Try again later.')
    await waitFor(() => expect(bodies(CAPABILITIES)).toHaveLength(2))
    press('Sign in')
    expect(await screen.findByLabelText('Username or email')).toBeInTheDocument()
    expect(
      screen.getByText('How administrators sign in has changed. Check the form and try again.')
    ).toBeInTheDocument()
  })

  it('keeps the old form when nobody answers whether the mode is still the same', async () => {
    replies[LOGIN] = [UNAUTHORIZED]
    open(LEGACY, 'lost', answer(500, { error: 'Internal Server Error' }), UNIFIED)
    await signIn('Username or email', 'operator')
    for (const reads of [2, 3]) {
      await waitFor(() => expect(bodies(CAPABILITIES)).toHaveLength(reads))
      expect(await screen.findByText('401 - {"error":"Unauthorized"}')).toBeInTheDocument()
      expect(screen.getByLabelText('Username or email')).toHaveValue('operator')
      press('Sign in')
    }
    expect(await screen.findByLabelText('Email')).toBeInTheDocument()
  })

  it('shows no form that is known to be wrong when nobody answers which one is right', async () => {
    replies[LOGIN] = [
      UNAUTHORIZED,
      answer(503, { error: 'authority_unverifiable', correlationId: 'fixture' }),
    ]
    open(LEGACY, 'lost')
    await signIn('Username or email', 'operator')
    await waitFor(() => expect(bodies(CAPABILITIES)).toHaveLength(2))
    await screen.findByText(/^401/)
    press('Sign in')
    expect(await alert()).toMatch(/no answer from Evenfire about how to sign in/)
    expect(document.querySelector('form')).toBeNull()
  })

  it('does not bring such a form back when a wrong password follows before the answer', async () => {
    replies[LOGIN] = [
      answer(503, { error: 'authority_unverifiable', correlationId: 'fixture' }),
      UNAUTHORIZED,
    ]
    open(LEGACY, new Promise<Answer>(() => {}), 'lost')
    await signIn('Username or email', 'operator')
    await waitFor(() => expect(bodies(CAPABILITIES)).toHaveLength(2))
    await screen.findByText('Evenfire could not verify who administers it. Try again.')
    press('Sign in')
    await waitFor(() => expect(bodies(CAPABILITIES)).toHaveLength(3))
    expect(
      await screen.findByText(/no answer from Evenfire about how to sign in/)
    ).toBeInTheDocument()
    expect(document.querySelector('form')).toBeNull()
  })

  it.each(['operator', 'admin@example.test'])(
    'shows the new form when %s is refused after the switch',
    async login => {
      replies[LOGIN] = [UNAUTHORIZED]
      open(LEGACY, UNIFIED)
      await signIn('Username or email', login)
      expect(await screen.findByLabelText('Email')).toBeInTheDocument()
      expect(await alert()).toBe(
        'How administrators sign in has changed. Check the form and try again.'
      )
    }
  )

  it('words a refusal for the form that is there when it comes', async () => {
    const newMode = Promise.withResolvers<Answer>()
    const secondRefusal = Promise.withResolvers<Answer>()
    replies[LOGIN] = [UNAUTHORIZED, secondRefusal.promise]
    open(LEGACY, newMode.promise)
    await signIn('Username or email', 'admin@example.test')
    await screen.findByText(/^401/)
    press('Sign in')
    newMode.resolve(UNIFIED)
    await screen.findByLabelText('Email')
    secondRefusal.resolve(UNAUTHORIZED)
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        'The email and password do not match an account that can sign in to Control UI.'
      )
    )
  })

  it('keeps the old form and its text when a refusal comes before the switch', async () => {
    replies[LOGIN] = [UNAUTHORIZED]
    open(LEGACY)
    await signIn('Username or email', 'admin@example.test')
    await waitFor(() => expect(bodies(CAPABILITIES)).toHaveLength(2))
    expect(screen.getByText('401 - {"error":"Unauthorized"}')).toBeInTheDocument()
    expect(screen.getByLabelText('Username or email')).toHaveValue('admin@example.test')
  })
})

describe('"Forgot my password"', () => {
  async function askForReset(label: string, login: string) {
    await screen.findByLabelText(label)
    type(label, login)
    press('Forgot my password')
    press('Send reset link')
  }

  it('with old accounts says what it said', async () => {
    replies[RESET] = [answer(202, { requested: true })]
    open(LEGACY)
    await askForReset('Username or email', 'operator')
    expect(
      await screen.findByText('If that admin has a registered email, a reset link will be sent.')
    ).toBeInTheDocument()
    expect(screen.getByText('Send a password reset link to your admin email.')).toBeInTheDocument()
    expect(bodies(RESET)).toEqual([{ username: 'operator' }])
  })

  it('keeps its promise when nobody answers whether the mode is still the same', async () => {
    replies[RESET] = [answer(202, { requested: true })]
    open(LEGACY, 'lost')
    await askForReset('Username or email', 'operator')
    await waitFor(() => expect(bodies(CAPABILITIES)).toHaveLength(2))
    expect(
      await screen.findByText('If that admin has a registered email, a reset link will be sent.')
    ).toBeInTheDocument()
  })

  // control-api accepts it after the switch too, but then a username finds no account.
  it('takes its promise back when the link was asked for after the switch', async () => {
    replies[RESET] = [answer(202, { requested: true })]
    open(LEGACY, UNIFIED)
    await askForReset('Username or email', 'operator')
    expect(await screen.findByLabelText('Email')).toHaveValue('operator')
    expect(await alert()).toBe(
      'How administrators sign in has changed. Check the form and try again.'
    )
    expect(screen.queryByText(/a reset link will be sent/)).toBeNull()
  })

  it('with unified accounts says where the link leads, and not whether there is an account', async () => {
    replies[RESET] = [answer(202, { requested: true })]
    open(UNIFIED)
    await askForReset('Email', 'admin@example.test')
    expect(
      await screen.findByText(
        'If an Evenfire account has this email address, a reset link will be sent. It opens Profile UI. Set the new password there, then sign in here with it.'
      )
    ).toBeInTheDocument()
    expect(bodies(RESET)).toEqual([{ username: 'admin@example.test' }])
  })

  it.each([
    [
      answer(429, {
        error: 'Too Many Requests',
        code: 'rate_limited',
        message: 'This request limit has been reached. Try again in 30 seconds.',
        retryAfterSeconds: 30,
      }),
      'Too many attempts. Try again in 30 seconds.',
    ],
    [
      answer(503, { error: 'member_registration_unavailable', correlationId: 'fixture' }),
      'The reset link could not be sent. Try again later.',
    ],
    ['lost' as const, 'There was no answer from Evenfire. Check your connection and try again.'],
  ])('says why no link was sent: %j', async (reply, text) => {
    replies[RESET] = [reply]
    open(UNIFIED)
    await askForReset('Email', 'admin@example.test')
    expect(await alert()).toBe(text)
  })
})

describe('the first setup', () => {
  async function setUp() {
    await screen.findByRole('heading', { name: 'Set up Evenfire' })
    type('Email *', ' admin@example.test ')
    type('Name *', ' Fixture Administrator ')
    type('Password *', 'fixture-password')
    type('Confirm password *', 'fixture-password')
    press('Create administrator')
  }

  it('is no page of its own with old accounts', async () => {
    open(mode('legacy', 'pending'))
    expect(await screen.findByLabelText('Username or email')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Set up Evenfire' })).toBeNull()
  })

  it('creates the first administrator, whose session leads into Control UI', async () => {
    replies[SETUP] = [answer(200, { me: ME })]
    replies[WHO_AM_I] = [UNAUTHORIZED, answer(200, { me: ME })]
    open(PENDING, UNIFIED)
    await setUp()
    await waitFor(() => expect(page.replace).toHaveBeenCalledWith('/agents'))
    expect(bodies(SETUP)).toEqual([
      { email: 'admin@example.test', name: 'Fixture Administrator', password: 'fixture-password' },
    ])
  })

  it.each([
    ['there is no session after it', answer(200, { me: ME })],
    ['its answer is lost', 'lost' as const],
  ])('is followed by the sign-in when %s', async (_what, reply) => {
    replies[SETUP] = [reply]
    open(PENDING, UNIFIED)
    await setUp()
    expect(
      await screen.findByText('Evenfire is set up. Sign in as its administrator.')
    ).toBeInTheDocument()
    expect(screen.getByLabelText('Email')).toHaveValue('admin@example.test')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it.each<[string, Reply[], Reply[]]>([
    ['at once', [], [UNIFIED]],
    ['after a try without an answer', ['lost'], [PENDING, UNIFIED]],
  ])('says that somebody else was faster: %s', async (_when, before, capabilities) => {
    replies[SETUP] = [...before, answer(409, { error: 'setup_unavailable' })]
    open(PENDING, ...capabilities)
    await setUp()
    if (before.length > 0) {
      await waitFor(() => expect(bodies(CAPABILITIES)).toHaveLength(2))
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Create administrator' })).toBeEnabled()
      )
      press('Create administrator')
    }
    expect(await screen.findByLabelText('Email')).toHaveValue('')
    expect(await alert()).toBe(
      'Evenfire was set up already, and this request created nothing. If it was not you, find out who did it before you go on.'
    )
    expect(screen.queryByText('Evenfire is set up. Sign in as its administrator.')).toBeNull()
  })

  it.each([
    [
      answer(409, { error: 'setup_account_not_verified' }),
      'This address cannot be used with that password. If it already belongs to an Evenfire account, enter the current password of that account.',
    ],
    [
      answer(503, { error: 'account_rules_not_in_force' }),
      'Nothing was created. The database is not ready for the setup. Check the logs of control-api, then try again.',
    ],
    [
      answer(503, { error: 'setup_state_conflict' }),
      'Nothing was created. The records of this installation contradict each other. Check the logs of control-api.',
    ],
    [
      answer(503, { error: 'Initial admin setup is incomplete; retry' }),
      'The setup did not finish. Try again.',
    ],
    [
      answer(429, { error: 'rate_limited', retryAfterSeconds: 40 }),
      'Evenfire cannot check the password right now. Try again in 40 seconds.',
    ],
    [
      answer(503, { error: 'authority_unavailable', retryAfterSeconds: 2 }),
      'Evenfire cannot check passwords right now. Try again in 2 seconds.',
    ],
    ['lost' as const, 'There was no answer from Evenfire. Check your connection and try again.'],
  ])('keeps what was typed and says why nothing came of it: %j', async (reply, text) => {
    replies[SETUP] = [reply]
    open(PENDING)
    await setUp()
    expect(await alert()).toBe(text)
    expect(screen.getByLabelText('Email *')).toHaveValue('admin@example.test')
    expect(screen.getByLabelText('Password *')).toHaveValue('fixture-password')
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Create administrator' })).toBeEnabled()
    )
  })

  it.each([
    ['email must be valid', 'Email *', 'Enter a valid email address.'],
    [
      'name must be 1 to 120 characters without control characters',
      'Name *',
      'Name must be 1 to 120 characters without line breaks.',
    ],
    [
      'password must be between 8 and 256 characters',
      'Password *',
      'Password must be between 8 and 256 characters.',
    ],
  ])('puts "%s" beside its field', async (error, label, text) => {
    replies[SETUP] = [answer(400, { error })]
    open(PENDING)
    await setUp()
    expect(await screen.findByText(text)).toBeInTheDocument()
    expect(screen.getByLabelText(label)).toHaveAccessibleDescription(text)
  })

  it('sends nothing while something is missing or the passwords differ', async () => {
    open(PENDING)
    await screen.findByRole('heading', { name: 'Set up Evenfire' })
    press('Create administrator')
    expect(await screen.findByText('Email is required.')).toBeInTheDocument()
    type('Email *', 'admin@example.test')
    type('Name *', 'Fixture Administrator')
    type('Password *', 'fixture-password')
    type('Confirm password *', 'fixture-other')
    press('Create administrator')
    expect(await screen.findByText('Password and confirmation must match.')).toBeInTheDocument()
    expect(bodies(SETUP)).toEqual([])
  })
})
