import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { AdminUserContext } from '@lib/api'
import { PersonChangeDialog } from '../PersonChangeDialog'
import type { PersonChange, PersonChangeTarget } from '../PersonChangeDialog/types'
import { BO, CLEO, oldPersonContext, personContext } from './fixtures/administrators'
import { held, stubControlApi, timedOut } from './fixtures/controlApiStub'

const showToast = vi.hoisted(() => vi.fn())
vi.mock('@components/Toast', () => ({ useToast: () => ({ showToast }) }))

const CONTEXT = `GET /admin/users/${BO}/context`
const PROMOTE = `POST /admin/users/${BO}/promote`
const DEMOTE = `POST /admin/users/${BO}/demote`
const REMOVE = `DELETE /admin/users/${BO}`
const MAIL = `POST /admin/control-admins/${BO}/onboarding-email`
const SEND_MAIL = 'Send email about admin access'

const changed = { outcome: 'changed', userId: BO, generation: '9007199254740994' }
const onChanged = vi.fn()
const onOutdated = vi.fn()
const onModeChanged = vi.fn()

function Page({ change, userId = BO }: { change: PersonChange; userId?: string }) {
  const [target, setTarget] = useState<PersonChangeTarget | null>(null)
  return (
    <>
      <button onClick={() => setTarget({ userId, change })}>open</button>
      <button onClick={() => setTarget({ userId: CLEO, change })}>open the next</button>
      <PersonChangeDialog
        target={target}
        onClose={() => setTarget(null)}
        onChanged={onChanged}
        onOutdated={onOutdated}
        onModeChanged={onModeChanged}
      />
    </>
  )
}

function open(change: PersonChange) {
  render(<Page change={change} />)
  const opener = screen.getByRole('button', { name: 'open' })
  opener.focus()
  fireEvent.click(opener)
  return opener
}

const dialog = () => screen.getByRole('alertdialog')
const confirmButton = (name: string) => within(dialog()).getByRole('button', { name })

async function ready(name: string) {
  await waitFor(() => expect(confirmButton(name)).toBeEnabled())
  return confirmButton(name)
}

const context = (over: Partial<AdminUserContext> = {}) => ({ body: personContext(over) })
const administers = context({ isAdministrator: true })

let api: ReturnType<typeof stubControlApi>

beforeEach(() => {
  api = stubControlApi({
    [CONTEXT]: context(),
    [`GET /admin/users/${BO}/teams`]: { body: { items: [] } },
    'GET /admin/teams': { body: { items: [] } },
  })
})

afterEach(() => {
  cleanup()
  expect(api.unexpected).toEqual([])
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('demote and retire each need their own confirmation naming the person', () => {
  it('promoting says what stays and sends what was seen', async () => {
    api.on(PROMOTE, { body: changed })
    open('promote')
    const button = await ready('Make administrator')
    expect(dialog()).toHaveAccessibleName('Make Bo an administrator?')
    expect(dialog()).toHaveAccessibleDescription(/Bo \(bo@example\.com\) gets full access/)
    // An empty content area would be drawn as a band of its own.
    expect(dialog().querySelector('.eft-dialog__content')).toBeNull()
    expect(dialog()).toHaveAccessibleDescription(/teams, agents and access to the Desktop App stay/)
    expect(api.writes()).toEqual([])

    fireEvent.click(button)
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith({ userId: BO, change: 'promote' }))
    expect(api.writes()).toEqual([
      expect.objectContaining({
        route: PROMOTE,
        body: { observedGeneration: '9007199254740993' },
        headers: expect.objectContaining({ 'Idempotency-Key': expect.any(String) }),
      }),
    ])
    expect(showToast).toHaveBeenCalledWith('Bo is an administrator now.', { tone: 'success' })
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('demoting says what ends and that access as a member stays', async () => {
    api.on(CONTEXT, administers)
    api.on(DEMOTE, { body: changed })
    open('demote')
    const button = await ready('Demote')
    expect(dialog()).toHaveAccessibleName('Demote Bo?')
    expect(dialog()).toHaveAccessibleDescription(/loses access to Control UI at once/)
    expect(dialog()).toHaveAccessibleDescription(/They stay a member/)

    fireEvent.click(button)
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
    expect(api.writes().map(({ route, body }) => ({ route, body }))).toEqual([
      {
        route: DEMOTE,
        body: {
          observedGeneration: '9007199254740993',
          confirm: { action: 'demote', userId: BO },
        },
      },
    ])
  })

  it('removing says what ends, for an administrator the access to Control UI too', async () => {
    api.on(CONTEXT, administers)
    api.on(REMOVE, { body: { deleted: true, id: BO } })
    open('remove')
    const button = await ready('Remove')
    expect(dialog()).toHaveAccessibleName('Remove Bo?')
    expect(dialog()).toHaveAccessibleDescription(/can no longer sign in/)
    expect(dialog()).toHaveAccessibleDescription(/ends their access to Control UI/)

    fireEvent.click(button)
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
    expect(api.writes().map(({ route, body }) => ({ route, body }))).toEqual([
      {
        route: REMOVE,
        body: {
          reason: 'control_ui_user_retirement',
          observedGeneration: '9007199254740993',
          confirm: { action: 'retire', userId: BO },
        },
      },
    ])
  })

  it('removing a member does not speak of an administrator', async () => {
    open('remove')
    await ready('Remove')
    expect(dialog()).not.toHaveTextContent('Control UI')
  })

  it('canceling changes nothing and gives the focus back', async () => {
    const opener = open('remove')
    await ready('Remove')
    fireEvent.click(confirmButton('Cancel'))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(opener).toHaveFocus()
    expect(api.writes()).toEqual([])
  })
})

describe('the question about the mail after a promotion', () => {
  const question = () => screen.findByRole('dialog', { name: 'Bo is an administrator now.' })

  async function promote() {
    const opener = open('promote')
    fireEvent.click(await ready('Make administrator'))
    return opener
  }

  it('comes with the message that it worked, and sends nothing by itself', async () => {
    api.on(PROMOTE, { body: changed })
    const opener = await promote()
    const asked = await question()
    expect(showToast).toHaveBeenCalledWith('Bo is an administrator now.', { tone: 'success' })
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(within(asked).getByText(/The promotion has sent no email\. Do you want/)).toBeVisible()
    // Whoever presses Enter once more than needed sends no mail with it.
    expect(within(asked).getByRole('button', { name: 'Close' })).toHaveFocus()
    expect(api.writes().map(({ route }) => route)).toEqual([PROMOTE])

    fireEvent.click(within(asked).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(opener).toHaveFocus()
    expect(api.writes()).toHaveLength(1)
  })

  it('sends it to the person as they are after the promotion', async () => {
    api.on(PROMOTE, { body: changed })
    api.on(MAIL, { body: { sent: true } })
    await promote()
    const asked = await question()
    fireEvent.click(within(asked).getByRole('button', { name: SEND_MAIL }))
    expect(
      await within(asked).findByText(
        'An email about their admin access was sent to bo@example.com.'
      )
    ).toBeVisible()
    expect(api.sent(MAIL).map(({ body }) => body)).toEqual([
      { observedGeneration: '9007199254740994', observedEmail: 'bo@example.com' },
    ])
  })

  it.each([
    [{ body: { sent: true } }, /was sent to/],
    [{ status: 503, body: { error: 'authority_unverifiable' } }, /No email was sent/],
  ])('Escape closes it during and after the sending: %j', async (result, text) => {
    api.on(PROMOTE, { body: changed })
    const answer = held()
    api.on(MAIL, answer.answer)
    await promote()
    const asked = await question()
    const send = within(asked).getByRole('button', { name: SEND_MAIL })
    send.focus()
    fireEvent.click(send)
    // A browser takes the focus from a button that is disabled or gone, and then no key
    // reaches the dialog any more. jsdom does so only for the second.
    expect(await within(asked).findByRole('button', { name: 'Sending…' })).not.toHaveFocus()
    expect(asked).toContainElement(document.activeElement as HTMLElement)
    answer.resolve(result)
    await within(asked).findByText(text)
    expect(asked).toContainElement(document.activeElement as HTMLElement)
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('a mail that fails leaves the message as it is', async () => {
    api.on(PROMOTE, { body: changed })
    api.on(MAIL, { status: 503, body: { error: 'authority_unverifiable' } })
    await promote()
    fireEvent.click(within(await question()).getByRole('button', { name: SEND_MAIL }))
    expect(await screen.findByRole('alert')).toHaveTextContent('No email was sent this time.')
    await question()
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(onModeChanged).not.toHaveBeenCalled()
  })

  it('does not come when somebody else was faster', async () => {
    api.on(PROMOTE, { body: { ...changed, outcome: 'already' } })
    await promote()
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
    expect(showToast).toHaveBeenCalledWith('Bo is an administrator now.', { tone: 'success' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('does not come after a demotion', async () => {
    api.on(CONTEXT, administers)
    api.on(DEMOTE, { body: changed })
    open('demote')
    fireEvent.click(await ready('Demote'))
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })
})

describe('teams that a removal leaves empty', () => {
  const team = { id: 'team-1', name: 'Alone', role: 'member' }
  beforeEach(() => {
    api.on(`GET /admin/users/${BO}/teams`, { body: { items: [team] } })
    api.on('GET /admin/teams', { body: { items: [{ ...team, memberCount: 1 }] } })
    api.on(REMOVE, { body: { deleted: true, id: BO } })
  })

  it('are deleted when asked for, after the person', async () => {
    api.on('DELETE /admin/teams/team-1', { body: { deleted: true, id: 'team-1' } })
    open('remove')
    await ready('Remove')
    fireEvent.click(within(dialog()).getByRole('checkbox', { name: /Delete empty teams too/ }))
    fireEvent.click(confirmButton('Remove'))
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
    expect(api.writes().map(({ route }) => route)).toEqual([REMOVE, 'DELETE /admin/teams/team-1'])
  })

  it('stay otherwise', async () => {
    open('remove')
    fireEvent.click(await ready('Remove'))
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
    expect(api.writes().map(({ route }) => route)).toEqual([REMOVE])
  })

  it('that could not be deleted are named, and the person is gone', async () => {
    api.on('DELETE /admin/teams/team-1', { status: 409, body: { error: 'team_not_empty' } })
    open('remove')
    await ready('Remove')
    fireEvent.click(within(dialog()).getByRole('checkbox', { name: /Delete empty teams too/ }))
    fireEvent.click(confirmButton('Remove'))
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
    expect(showToast).toHaveBeenCalledWith(
      'Bo was removed. This team could not be deleted: Alone.',
      { tone: 'error' }
    )
  })
})

describe('sending', () => {
  it('a double click sends one request', async () => {
    const answer = held()
    api.on(PROMOTE, answer.answer)
    open('promote')
    const button = await ready('Make administrator')
    fireEvent.click(button)
    fireEvent.click(button)
    answer.resolve({ body: changed })
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
    expect(api.sent(PROMOTE)).toHaveLength(1)
  })

  it('two clicks before the page is drawn again send one request', async () => {
    api.on(PROMOTE, { body: changed })
    open('promote')
    const button = await ready('Make administrator')
    // One batch: the button is still enabled for the second click.
    await act(async () => {
      button.click()
      button.click()
    })
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
    expect(api.sent(PROMOTE)).toHaveLength(1)
  })

  it('without an answer nobody says that nothing was changed, and the key stays', async () => {
    api.on(DEMOTE, () => Promise.reject(timedOut()))
    api.on(CONTEXT, administers)
    open('demote')
    fireEvent.click(await ready('Demote'))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('it is not certain whether this was done')
    expect(alert).not.toHaveTextContent(/nothing was changed/i)

    api.on(DEMOTE, { body: changed })
    fireEvent.click(await ready('Demote'))
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
    const [first, second] = api.sent(DEMOTE)
    expect(second.headers['Idempotency-Key']).toBe(first.headers['Idempotency-Key'])
    expect(second.body).toEqual(first.body)
  })

  it.each([
    ['last_administrator', 409, /Make somebody else an administrator first/],
    ['self_reduction_forbidden', 409, /Ask another administrator/],
    ['identity_busy', 503, /Try again in a moment/],
    ['authority_unverifiable', 503, /cannot verify right now who is an administrator/],
  ])('%s is explained and leaves the dialog open', async (error, status, text) => {
    api.on(CONTEXT, administers)
    api.on(DEMOTE, { status, body: { error } })
    open('demote')
    fireEvent.click(await ready('Demote'))
    expect(await screen.findByRole('alert')).toHaveTextContent(text)
    expect(onChanged).not.toHaveBeenCalled()
  })

  it('a refusal that says that the mode changed makes the page ask for it', async () => {
    api.on(PROMOTE, { status: 409, body: { error: 'unified_accounts_required' } })
    open('promote')
    fireEvent.click(await ready('Make administrator'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Reload the page')
    expect(onModeChanged).toHaveBeenCalledTimes(1)
  })
})

describe('somebody else has removed the person', () => {
  it.each([
    ['target_retired', 409, /already been removed/],
    ['not_found', 404, /does not exist/],
  ])('%s is settled: nothing to confirm, and the page reads again', async (error, status, text) => {
    api.on(REMOVE, { status, body: { error } })
    open('remove')
    fireEvent.click(await ready('Remove'))
    expect(await screen.findByRole('alert')).toHaveTextContent(text)
    expect(dialog()).toHaveAccessibleDescription(/^Bo has already been removed\./)
    await waitFor(() => expect(confirmButton('Cancel')).toBeEnabled())
    expect(confirmButton('Remove')).toBeDisabled()
    expect(onOutdated).toHaveBeenCalledTimes(1)
    expect(onChanged).not.toHaveBeenCalled()
  })

  it.each([
    ['promote', 'Make administrator'],
    ['demote', 'Demote'],
    ['remove', 'Remove'],
  ] as const)('before the dialog to %s opened: nothing to confirm', async (change, label) => {
    api.on(CONTEXT, context({ isAdministrator: true, lifecycleState: 'retired' }))
    open(change)
    await waitFor(() => expect(onOutdated).toHaveBeenCalledTimes(1))
    expect(dialog()).toHaveAccessibleDescription('Bo has already been removed.')
    expect(confirmButton(label)).toBeDisabled()
  })
})

describe('target_changed refreshes the person and explains it', () => {
  it('shows what changed and needs a new confirmation with a new key', async () => {
    api.on(DEMOTE, { status: 409, body: { error: 'target_changed' } })
    api.on(CONTEXT, administers)
    open('demote')
    const button = await ready('Demote')
    api.on(
      CONTEXT,
      context({
        isAdministrator: true,
        email: 'bo.new@example.com',
        adminGeneration: '9007199254740994',
      })
    )
    fireEvent.click(button)
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Their email address is bo.new@example.com now.'
    )
    expect(dialog()).toHaveTextContent('(bo.new@example.com)')
    expect(onOutdated).toHaveBeenCalledTimes(1)
    expect(api.sent(DEMOTE)).toHaveLength(1)

    api.on(DEMOTE, { body: changed })
    fireEvent.click(await ready('Demote'))
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
    const [first, second] = api.sent(DEMOTE)
    expect(second.body?.observedGeneration).toBe('9007199254740994')
    expect(second.headers['Idempotency-Key']).not.toBe(first.headers['Idempotency-Key'])
  })

  it('has nothing to confirm when somebody else has done it', async () => {
    api.on(DEMOTE, { status: 409, body: { error: 'target_changed' } })
    api.on(CONTEXT, administers)
    open('demote')
    const button = await ready('Demote')
    api.on(CONTEXT, context({ adminGeneration: '9007199254740994' }))
    fireEvent.click(button)
    expect(await screen.findByRole('alert')).toHaveTextContent('not an administrator any more')
    await waitFor(() => expect(within(dialog()).getByText('Cancel')).toBeEnabled())
    expect(confirmButton('Demote')).toBeDisabled()
  })

  it('confirms nobody who cannot be loaded again', async () => {
    api.on(DEMOTE, { status: 409, body: { error: 'target_changed' } })
    api.on(CONTEXT, administers)
    open('demote')
    const button = await ready('Demote')
    api.on(CONTEXT, { status: 500, body: { error: 'internal' } })
    fireEvent.click(button)
    expect(await screen.findByRole('alert')).toHaveTextContent('changed in the meantime')
    await waitFor(() => expect(confirmButton('Cancel')).toBeEnabled())
    expect(confirmButton('Demote')).toBeDisabled()
  })
})

describe('opening', () => {
  it('a page that shows an old state is told, and nothing can be confirmed', async () => {
    api.on(CONTEXT, administers)
    open('promote')
    await waitFor(() => expect(onOutdated).toHaveBeenCalledTimes(1))
    expect(dialog()).toHaveTextContent('Bo is an administrator already.')
    expect(confirmButton('Make administrator')).toBeDisabled()
  })

  it('without the person nothing can be confirmed', async () => {
    api.on(CONTEXT, { status: 500, body: { error: 'internal' } })
    open('remove')
    expect(await screen.findByRole('alert')).toHaveTextContent('500')
    expect(confirmButton('Remove')).toBeDisabled()
    expect(onOutdated).not.toHaveBeenCalled()
  })

  it('a person who does not exist any more is settled too', async () => {
    api.on(CONTEXT, { status: 404, body: { error: 'not_found' } })
    open('remove')
    expect(await screen.findByRole('alert')).toHaveTextContent('This account does not exist.')
    expect(confirmButton('Remove')).toBeDisabled()
    expect(onOutdated).toHaveBeenCalledTimes(1)
  })

  it('a slow answer for the previous person does not appear for the next one', async () => {
    const slow = held()
    api.on(CONTEXT, slow.answer)
    api.on(`GET /admin/users/${CLEO}/context`, {
      body: personContext({ id: CLEO, name: 'Cleo', email: 'cleo@example.com' }),
    })
    open('promote')
    fireEvent.click(screen.getByRole('button', { name: 'open the next', hidden: true }))
    await screen.findByText('Make Cleo an administrator?')
    slow.resolve(context())
    await waitFor(() => expect(api.sent(CONTEXT)).toHaveLength(1))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(dialog()).toHaveAccessibleName('Make Cleo an administrator?')
    expect(dialog()).not.toHaveTextContent('bo@example.com')
  })

  it('an old session is told that the accounts have changed', async () => {
    api.on(CONTEXT, { body: oldPersonContext() })
    open('promote')
    expect(await screen.findByRole('alert')).toHaveTextContent('Reload the page')
    expect(onModeChanged).toHaveBeenCalledTimes(1)
  })
})
