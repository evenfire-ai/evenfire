import type React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import InvitationPage from '../../app/control-admins/new/page'
import { ADA, BO } from './fixtures/administrators'
import { held, stubControlApi, timedOut } from './fixtures/controlApiStub'

const push = vi.hoisted(() => vi.fn())
const showToast = vi.hoisted(() => vi.fn())
const search = vi.hoisted(() => ({ params: new URLSearchParams() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
  useSearchParams: () => search.params,
}))
vi.mock('@components/Toast', () => ({ useToast: () => ({ showToast }) }))
vi.mock('@components/AuthGate', () => ({
  AuthGate: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
vi.mock('@components/DashboardLayout', () => ({
  DashboardLayout: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

const CAPABILITIES = 'GET /admin/auth/capabilities'
const LOOKUP = 'POST /admin/control-admin-invitations/lookup'
const INVITE = 'POST /admin/control-admin-invitations'
const MAIL = `POST /admin/control-admins/${BO}/onboarding-email`
const SEND_MAIL = 'Send email about admin access'

// AddressLookup and InvitationOutcome in
// control-api/src/services/identity/administratorInvitations.ts.
const member = {
  kind: 'member',
  userId: BO,
  displayName: 'Bo',
  adminGeneration: '9007199254740993',
}
const promoted = {
  kind: 'promoted',
  result: { outcome: 'changed', userId: BO, generation: '9007199254740994' },
}
const invited = {
  kind: 'invited',
  invitation: {
    id: '44444444-4444-4444-8444-444444444444',
    email: 'dee@example.com',
    status: 'pending',
    expiresAt: '2027-01-02T10:00:00.000Z',
    createdAt: '2026-12-31T10:00:00.000Z',
  },
}
const refusal = (error: string, status = 409) => ({ status, body: { error } })
const mode = (identityMode: string) => ({ body: { identityMode, setup: 'done' } })

let api: ReturnType<typeof stubControlApi>

beforeEach(() => {
  search.params = new URLSearchParams()
  api = stubControlApi({
    [CAPABILITIES]: mode('canonical'),
    [LOOKUP]: { body: member },
    [INVITE]: { body: promoted },
  })
})

afterEach(() => {
  cleanup()
  expect(api.unexpected).toEqual([])
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

async function check(address: string) {
  render(<InvitationPage />)
  fireEvent.change(await screen.findByRole('textbox', { name: /Email/ }), {
    target: { value: address },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
}

const button = (name: string) => screen.findByRole('button', { name })

describe('inviting', () => {
  it('an existing user shows "promoted" and who, after a confirmation that names them', async () => {
    await check('bo@example.com')
    const confirm = await button('Make administrator')
    expect(screen.getByRole('heading', { name: 'Promote a member' })).toBeInTheDocument()
    expect(screen.getByText('Bo')).toBeInTheDocument()
    expect(screen.getByText(/No invitation is sent/)).toBeInTheDocument()
    expect(api.sent(INVITE)).toHaveLength(0)

    fireEvent.click(confirm)
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Bo (bo@example.com) was promoted and is an administrator now.'
    )
    expect(api.sent(INVITE)).toEqual([
      {
        route: INVITE,
        body: {
          email: 'bo@example.com',
          expected: { userId: BO, adminGeneration: '9007199254740993' },
        },
        headers: expect.objectContaining({ 'Idempotency-Key': expect.any(String) }),
      },
    ])
    expect(push).not.toHaveBeenCalled()
  })

  it('says it when somebody else was faster', async () => {
    api.on(INVITE, {
      body: { ...promoted, result: { ...promoted.result, outcome: 'already' } },
    })
    await check('bo@example.com')
    fireEvent.click(await button('Make administrator'))
    expect(await screen.findByRole('status')).toHaveTextContent('was an administrator already')
  })

  it('somebody without an account sends an invitation and leads to the list', async () => {
    api.on(LOOKUP, { body: { kind: 'new_account' } })
    api.on(INVITE, { status: 201, body: invited })
    await check('dee@example.com')
    const confirm = await button('Send invite')
    expect(screen.getByText('An invitation is sent by email')).toBeInTheDocument()
    fireEvent.click(confirm)
    await waitFor(() => expect(push).toHaveBeenCalledWith('/users-and-teams/admins'))
    expect(api.sent(INVITE)[0].body).toEqual({ email: 'dee@example.com', expected: 'new_account' })
    expect(showToast).toHaveBeenCalledWith('Admin invitation sent to dee@example.com.', {
      tone: 'success',
    })
  })

  it.each([
    [{ kind: 'administrator', userId: ADA }, /is an administrator already/],
    [{ kind: 'removed' }, /cannot become an administrator/],
  ])('has nothing to confirm for %o', async (found, text) => {
    api.on(LOOKUP, { body: found })
    await check('ada@example.com')
    await button('Back to admins')
    expect(screen.getByText(text, { selector: 'p' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Send invite|Make administrator/ })).toBeNull()
    expect(api.sent(INVITE)).toHaveLength(0)
  })

  it('offers no teams, no Desktop access and no replacement of the inviter', async () => {
    await check('bo@example.com')
    await button('Make administrator')
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(screen.queryByText(/replace|select teams/i)).not.toBeInTheDocument()
  })

  it('takes the address of a link, and still asks whose it is', async () => {
    search.params = new URLSearchParams('email=bo%40example.com&step=review&source=member')
    render(<InvitationPage />)
    expect(await screen.findByRole('textbox', { name: /Email/ })).toHaveValue('bo@example.com')
    expect(api.sent(LOOKUP)).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await button('Make administrator')
  })
})

describe('refusals', () => {
  it('target_changed looks the address up again and needs a new confirmation', async () => {
    api.on(INVITE, refusal('target_changed'))
    await check('bo@example.com')
    const confirm = await button('Make administrator')
    api.on(LOOKUP, { body: { ...member, adminGeneration: '9007199254740994' } })
    fireEvent.click(confirm)
    expect(await screen.findByRole('alert')).toHaveTextContent('Check it and confirm again')
    expect(api.sent(INVITE)).toHaveLength(1)

    api.on(INVITE, { body: promoted })
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Make administrator' })).toBeEnabled()
    )
    fireEvent.click(screen.getByRole('button', { name: 'Make administrator' }))
    await screen.findByRole('status')
    const [first, second] = api.sent(INVITE)
    expect(second.body?.expected).toEqual({ userId: BO, adminGeneration: '9007199254740994' })
    expect(second.headers['Idempotency-Key']).not.toBe(first.headers['Idempotency-Key'])
  })

  it('not_found shows whose the address is now', async () => {
    api.on(INVITE, refusal('not_found', 404))
    await check('bo@example.com')
    const confirm = await button('Make administrator')
    api.on(LOOKUP, { body: { kind: 'new_account' } })
    fireEvent.click(confirm)
    await button('Send invite')
    expect(screen.getByRole('alert')).toHaveTextContent('This account does not exist.')
  })

  it('target_retired shows that the account was removed', async () => {
    api.on(INVITE, refusal('target_retired'))
    await check('bo@example.com')
    const confirm = await button('Make administrator')
    api.on(LOOKUP, { body: { kind: 'removed' } })
    fireEvent.click(confirm)
    expect(await screen.findByRole('heading', { name: 'Removed account' })).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('already been removed')
  })

  it('a lookup without an answer leaves no doubt that nothing was changed', async () => {
    api.on(INVITE, refusal('target_changed'))
    await check('bo@example.com')
    const confirm = await button('Make administrator')
    api.on(LOOKUP, () => Promise.reject(timedOut()))
    fireEvent.click(confirm)
    await button('Continue')
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent(
      'Nothing was changed. This account was changed in the meantime.'
    )
    expect(alert).toHaveTextContent('Request timed out')
    expect(alert).not.toHaveTextContent(/not certain/)
  })

  it('invitation_ended starts a new invitation with the next attempt', async () => {
    api.on(LOOKUP, { body: { kind: 'new_account' } })
    api.on(INVITE, refusal('invitation_ended'))
    await check('dee@example.com')
    fireEvent.click(await button('Send invite'))
    expect(await screen.findByRole('alert')).toHaveTextContent('This invitation has ended')
    api.on(INVITE, { status: 201, body: invited })
    fireEvent.click(await button('Send invite'))
    await waitFor(() => expect(push).toHaveBeenCalled())
    const [first, second] = api.sent(INVITE)
    expect(second.headers['Idempotency-Key']).not.toBe(first.headers['Idempotency-Key'])
  })

  // In administratorInvitations.ts a mail that fails ends the invitation of the first request
  // with a key, but not the one that a repeat has found.
  it.each(['member_registration_unavailable', 'member_registration_misconfigured'])(
    '%s for the first request: the next attempt is a new invitation',
    async code => {
      api.on(LOOKUP, { body: { kind: 'new_account' } })
      api.on(INVITE, refusal(code, 503))
      await check('dee@example.com')
      fireEvent.click(await button('Send invite'))
      await screen.findByRole('alert')
      api.on(INVITE, { status: 201, body: invited })
      fireEvent.click(await button('Send invite'))
      await waitFor(() => expect(push).toHaveBeenCalled())
      const [first, second] = api.sent(INVITE)
      expect(second.headers['Idempotency-Key']).not.toBe(first.headers['Idempotency-Key'])
    }
  )

  it('a failed mail for a repeat keeps the invitation that the first request made', async () => {
    api.on(LOOKUP, { body: { kind: 'new_account' } })
    api.on(INVITE, () => Promise.reject(timedOut()))
    await check('dee@example.com')
    fireEvent.click(await button('Send invite'))
    await screen.findByRole('alert')
    for (const answer of [
      refusal('member_registration_unavailable', 503),
      refusal('member_registration_unavailable', 503),
      { status: 201, body: invited },
    ]) {
      const sent = api.sent(INVITE).length
      api.on(INVITE, answer)
      fireEvent.click(await button('Send invite'))
      await waitFor(() => expect(api.sent(INVITE)).toHaveLength(sent + 1))
    }
    await waitFor(() => expect(push).toHaveBeenCalled())
    const keys = api.sent(INVITE).map(({ headers }) => headers['Idempotency-Key'])
    expect(new Set(keys).size).toBe(1)
  })

  it('without an answer the same request is repeated with the same key', async () => {
    api.on(LOOKUP, { body: { kind: 'new_account' } })
    api.on(INVITE, () => Promise.reject(timedOut()))
    await check('dee@example.com')
    fireEvent.click(await button('Send invite'))
    const alert = await screen.findByRole('alert')
    // The server sends the mail again while nobody has opened the invitation.
    expect(alert).toHaveTextContent('there will be one invitation, but the email can arrive twice')
    expect(alert).not.toHaveTextContent(/nothing/i)
    api.on(INVITE, { status: 201, body: invited })
    fireEvent.click(await button('Send invite'))
    await waitFor(() => expect(push).toHaveBeenCalled())
    const [first, second] = api.sent(INVITE)
    expect(second.headers['Idempotency-Key']).toBe(first.headers['Idempotency-Key'])
  })

  it('without an answer a promotion can be repeated, and nothing happens twice', async () => {
    api.on(INVITE, () => Promise.reject(timedOut()))
    await check('bo@example.com')
    fireEvent.click(await button('Make administrator'))
    expect(await screen.findByRole('alert')).toHaveTextContent('nothing happens a second time')
  })

  it.each([
    ['invitation_open', 409, /Cancel it in the list of admins/],
    ['address_ambiguous', 409, /more than one account/i],
    ['identity_busy', 503, /Try again in a moment/],
    ['member_registration_unavailable', 503, /Invitations are unavailable/],
  ])('%s is explained', async (code, status, text) => {
    api.on(INVITE, refusal(code, status))
    await check('bo@example.com')
    fireEvent.click(await button('Make administrator'))
    expect(await screen.findByRole('alert')).toHaveTextContent(text)
  })

  it('an address that control-api does not accept stays in the field', async () => {
    api.on(LOOKUP, { status: 400, body: { error: 'email must be valid' } })
    await check('bo@example')
    expect(await screen.findByRole('alert')).toHaveTextContent('Enter a valid email address.')
    expect(screen.getByRole('textbox', { name: /Email/ })).toHaveValue('bo@example')
  })
})

describe('sending', () => {
  it('two clicks send one request', async () => {
    const answer = held()
    api.on(INVITE, answer.answer)
    await check('bo@example.com')
    const confirm = await button('Make administrator')
    await act(async () => {
      confirm.click()
      confirm.click()
    })
    answer.resolve({ body: promoted })
    await screen.findByRole('status')
    expect(api.sent(INVITE)).toHaveLength(1)
  })

  it('an answer that comes after the page was left goes nowhere', async () => {
    const answer = held()
    api.on(LOOKUP, { body: { kind: 'new_account' } })
    api.on(INVITE, answer.answer)
    await check('dee@example.com')
    fireEvent.click(await button('Send invite'))
    await waitFor(() => expect(api.sent(INVITE)).toHaveLength(1))
    cleanup()
    answer.resolve({ status: 201, body: invited })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(push).not.toHaveBeenCalled()
    expect(showToast).not.toHaveBeenCalled()
  })
})

describe('the mail to somebody who was promoted', () => {
  const promotion = 'Bo (bo@example.com) was promoted and is an administrator now.'

  async function promote() {
    await check('bo@example.com')
    fireEvent.click(await button('Make administrator'))
    expect(await screen.findByRole('status')).toHaveTextContent(promotion)
  }

  it('is a question, and goes to the person as they are after the promotion', async () => {
    api.on(MAIL, { body: { sent: true } })
    await promote()
    expect(screen.getByText(/The promotion has sent no email\. Do you want/)).toBeInTheDocument()
    expect(
      screen.getByText(
        'It is no invitation and sets no password. If they have none yet, use Send password reset in the list of admins first. Somebody who signs in with an identity provider needs none.'
      )
    ).toBeInTheDocument()
    expect(api.writes().map(({ route }) => route)).toEqual([LOOKUP, INVITE])

    fireEvent.click(screen.getByRole('button', { name: SEND_MAIL }))
    expect(
      await screen.findByText('An email about their admin access was sent to bo@example.com.')
    ).toBeInTheDocument()
    expect(api.sent(MAIL)[0].body).toEqual({
      observedGeneration: '9007199254740994',
      observedEmail: 'bo@example.com',
    })
    expect(api.sent(MAIL)[0].headers['Idempotency-Key']).toEqual(expect.any(String))
    expect(screen.queryByRole('button', { name: SEND_MAIL })).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent(promotion)
    expect(push).not.toHaveBeenCalled()
  })

  it('is not offered for somebody who was an administrator already', async () => {
    api.on(INVITE, {
      body: { ...promoted, result: { ...promoted.result, outcome: 'already' } },
    })
    await check('bo@example.com')
    fireEvent.click(await button('Make administrator'))
    expect(await screen.findByRole('status')).toHaveTextContent('was an administrator already')
    expect(screen.queryByRole('button', { name: SEND_MAIL })).not.toBeInTheDocument()
    expect(screen.queryByText(/has sent no email/)).not.toBeInTheDocument()
  })

  it.each([
    ['member_registration_unavailable', 503, /could not be sent/, true],
    ['member_registration_misconfigured', 503, /not set up correctly/, true],
    ['Internal Server Error', 500, /daily limit/, true],
    ['identity_busy', 503, /Try again in a moment/, true],
    // Trying again cannot help: what the page knows of the person or the service is too old.
    ['onboarding_email_not_supported', 501, /has to be updated first/, false],
    ['target_changed', 409, /send the email from there/, false],
  ])('%s leaves the promotion as it is', async (code, status, text, again) => {
    api.on(MAIL, refusal(code, status))
    await promote()
    fireEvent.click(screen.getByRole('button', { name: SEND_MAIL }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(text)
    expect(alert).not.toHaveTextContent(/nothing was changed|invitation/i)
    expect(screen.getByRole('status')).toHaveTextContent(promotion)
    expect(screen.queryAllByRole('button', { name: SEND_MAIL })).toHaveLength(again ? 1 : 0)
    expect(screen.queryAllByText(/Do you want to send them one/)).toHaveLength(again ? 1 : 0)
  })

  it.each([
    ['unified_accounts_required', 409],
    ['authority_unverifiable', 503],
  ])('%s does not take the message about the promotion away', async (code, status) => {
    api.on(MAIL, refusal(code, status))
    await promote()
    api.on(CAPABILITIES, mode('unavailable'))
    fireEvent.click(screen.getByRole('button', { name: SEND_MAIL }))
    expect(await screen.findByRole('alert')).toHaveTextContent('No email was sent this time.')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(screen.getByRole('status')).toHaveTextContent(promotion)
    expect(api.sent(CAPABILITIES)).toHaveLength(1)
  })

  it('without an answer the same mail is sent again', async () => {
    api.on(MAIL, () => Promise.reject(timedOut()))
    await promote()
    fireEvent.click(screen.getByRole('button', { name: SEND_MAIL }))
    expect(await screen.findByRole('alert')).toHaveTextContent('the same email can arrive twice')
    api.on(MAIL, { body: { sent: true } })
    fireEvent.click(screen.getByRole('button', { name: SEND_MAIL }))
    await screen.findByText(/was sent to bo@example.com/)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    const [first, second] = api.sent(MAIL).map(({ headers }) => headers['Idempotency-Key'])
    expect(second).toBe(first)
  })
})

describe('which accounts administrators have', () => {
  it('unavailable shows a clear message instead of a form', async () => {
    api.on(CAPABILITIES, mode('unavailable'))
    render(<InvitationPage />)
    expect(await screen.findByRole('alert')).toHaveTextContent('cannot verify right now')
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  })

  it('legacy sends what it always sent', async () => {
    api.on(CAPABILITIES, mode('legacy'))
    api.on(INVITE, { status: 201, body: { invitation: invited.invitation } })
    await check('Dee@example.com')
    fireEvent.click(await button('Send invite'))
    await waitFor(() => expect(push).toHaveBeenCalledWith('/users-and-teams/admins'))
    expect(api.routes()).toEqual([CAPABILITIES, INVITE])
    expect(api.sent(INVITE)[0].body).toEqual({
      email: 'dee@example.com',
      createDesktopAccess: false,
      teams: [],
    })
    expect(api.sent(INVITE)[0].headers).not.toHaveProperty('Idempotency-Key')
  })

  it.each(['not_available_with_unified_accounts', 'expected_required'])(
    'a page from before the switch reads the mode again when it is refused: %s',
    async code => {
      api.on(CAPABILITIES, mode('legacy'))
      api.on(INVITE, refusal(code, 400))
      await check('dee@example.com')
      const confirm = await button('Send invite')
      const again = held()
      api.on(CAPABILITIES, again.answer)
      fireEvent.click(confirm)
      expect(await screen.findByText(/work differently since this page was loaded/)).toBeVisible()
      again.resolve(mode('canonical'))
      expect(await screen.findByRole('heading', { name: 'Email address' })).toBeInTheDocument()
    }
  )
})
