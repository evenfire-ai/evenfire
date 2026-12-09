import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { RemovedUser } from '../../lib/api'
import { RestoreMemberDialog } from '../RestoreMemberDialog'

const USER_ID = '11111111-1111-4111-8111-111111111111'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

// Shape of one GET /admin/users/removed item (control-api RemovedMember).
const removedMember: RemovedUser = {
  id: USER_ID,
  email: 'ana@example.com',
  name: 'Ana Ruiz',
  displayName: 'Ana Ruiz',
  removedAt: '2026-12-03T12:00:00.000Z',
  removedByType: 'control_admin',
  lifecycleVersion: 3,
  previousTeams: [
    { teamId: 'team-platform', teamName: 'Platform team', role: 'admin' },
    { teamId: 'team-dev', teamName: 'Dev team', role: 'member' },
  ],
}

const teams = [
  { id: 'team-platform', name: 'Platform team' },
  { id: 'team-dev', name: 'Dev team' },
  { id: 'team-support', name: 'Support team' },
]

function jsonResponse(status: number, body: unknown, statusText = 'OK') {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { 'content-type': 'application/json' },
  })
}

function restoredResponse() {
  return jsonResponse(200, { restored: true, id: USER_ID, lifecycleVersion: 4 })
}

function conflictResponse(code: string) {
  return jsonResponse(409, { error: code }, 'Conflict')
}

function sentHeaders(fetchMock: ReturnType<typeof vi.fn>, call: number) {
  return (fetchMock.mock.calls[call]?.[1] as RequestInit).headers as Record<string, string>
}

function sentBody(fetchMock: ReturnType<typeof vi.fn>, call: number) {
  return JSON.parse(String((fetchMock.mock.calls[call]?.[1] as RequestInit).body))
}

function renderDialog(overrides: { onRestored?: () => void; onDismiss?: () => void } = {}) {
  const onRestored = overrides.onRestored ?? vi.fn()
  const onDismiss = overrides.onDismiss ?? vi.fn()
  const view = render(
    <RestoreMemberDialog
      member={removedMember}
      teams={teams}
      onDismiss={onDismiss}
      onRestored={onRestored}
    />
  )
  return { ...view, onRestored, onDismiss, dialog: screen.getByRole('dialog') }
}

function typeReason(value: string) {
  fireEvent.change(screen.getByLabelText('Reason (required)'), { target: { value } })
}

describe('RestoreMemberDialog', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('shows the restore copy', () => {
    const { dialog } = renderDialog()

    expect(within(dialog).getByRole('heading', { name: 'Restore member?' })).toBeInTheDocument()
    expect(dialog).toHaveTextContent(
      'Ana Ruiz (ana@example.com) was removed on 3 Dec 2026. Restoring makes the account active again with only the access you choose below. Sessions, connectors, approval channels, Host and workflow access are not restored.'
    )
    expect(within(dialog).getByText('Previously in')).toBeInTheDocument()
    expect(within(dialog).getByLabelText('Add to other teams')).toBeInTheDocument()
    expect(within(dialog).getByLabelText('Reason (required)')).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Restore account' })).toBeInTheDocument()
  })

  it('offers previous teams unticked and sends only the ticked ones', async () => {
    fetchMock.mockResolvedValueOnce(restoredResponse())
    const { dialog, onRestored } = renderDialog()

    const platform = within(dialog).getByRole('checkbox', { name: 'Platform team' })
    const dev = within(dialog).getByRole('checkbox', { name: 'Dev team' })
    expect(platform).not.toBeChecked()
    expect(dev).not.toBeChecked()
    // Each previous team offers its previous role.
    expect(within(dialog).getByLabelText('Role in Platform team')).toHaveValue('admin')
    expect(within(dialog).getByLabelText('Role in Dev team')).toHaveValue('member')
    // Previous teams are not offered again under "Add to other teams".
    expect(within(dialog).queryByRole('option', { name: 'Platform team' })).toBeNull()
    expect(within(dialog).queryByRole('option', { name: 'Dev team' })).toBeNull()

    fireEvent.click(dev)
    fireEvent.change(within(dialog).getByLabelText('Role in Dev team'), {
      target: { value: 'inviter' },
    })
    fireEvent.click(within(dialog).getByRole('option', { name: 'Support team' }))
    typeReason('  Back from leave  ')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restore account' }))

    await waitFor(() => expect(onRestored).toHaveBeenCalledTimes(1))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      `/control-api/api/v1/admin/users/${USER_ID}/restore`
    )
    expect(sentBody(fetchMock, 0)).toEqual({
      reason: 'Back from leave',
      lifecycleVersion: 3,
      teams: [
        { teamId: 'team-dev', role: 'inviter' },
        { teamId: 'team-support', role: 'member' },
      ],
    })
    expect(onRestored).toHaveBeenCalledWith({ id: USER_ID, lifecycleVersion: 4 })
  })

  it('requires a reason', async () => {
    fetchMock.mockResolvedValueOnce(restoredResponse())
    const { dialog } = renderDialog()
    const submit = within(dialog).getByRole('button', { name: 'Restore account' })

    expect(submit).toBeDisabled()
    typeReason('   ')
    expect(submit).toBeDisabled()
    fireEvent.click(submit)
    expect(fetchMock).not.toHaveBeenCalled()

    typeReason('Rehired')
    expect(submit).toBeEnabled()
    fireEvent.click(submit)

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(sentBody(fetchMock, 0)).toEqual({ reason: 'Rehired', lifecycleVersion: 3, teams: [] })
  })

  it('sends one Idempotency-Key across a retry', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(
          503,
          { error: 'unavailable', message: 'temporary upstream failure' },
          'Service Unavailable'
        )
      )
      .mockResolvedValueOnce(restoredResponse())
    const { dialog, onRestored } = renderDialog()
    typeReason('Rehired')

    fireEvent.click(within(dialog).getByRole('button', { name: 'Restore account' }))
    await waitFor(() => expect(dialog).toHaveTextContent('temporary upstream failure'))
    expect(onRestored).not.toHaveBeenCalled()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Restore account' }))
    await waitFor(() => expect(onRestored).toHaveBeenCalledTimes(1))

    expect(fetchMock).toHaveBeenCalledTimes(2)
    const first = sentHeaders(fetchMock, 0)
    const second = sentHeaders(fetchMock, 1)
    expect(first['Idempotency-Key']).toMatch(UUID_RE)
    expect(second['Idempotency-Key']).toBe(first['Idempotency-Key'])
    expect(second['x-correlation-id']).toBe(first['x-correlation-id'])
  })

  it('uses a new Idempotency-Key after the dialog is closed and opened again', async () => {
    fetchMock
      .mockResolvedValueOnce(conflictResponse('restore_conflict'))
      .mockResolvedValueOnce(restoredResponse())
    const first = renderDialog()
    typeReason('Rehired')
    fireEvent.click(within(first.dialog).getByRole('button', { name: 'Restore account' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(first.dialog).toHaveTextContent(
        'This member changed since the list loaded. Reload and try again.'
      )
    )
    first.unmount()

    const second = renderDialog()
    typeReason('Rehired')
    fireEvent.click(within(second.dialog).getByRole('button', { name: 'Restore account' }))
    await waitFor(() => expect(second.onRestored).toHaveBeenCalledTimes(1))

    expect(sentHeaders(fetchMock, 1)['Idempotency-Key']).toMatch(UUID_RE)
    expect(sentHeaders(fetchMock, 1)['Idempotency-Key']).not.toBe(
      sentHeaders(fetchMock, 0)['Idempotency-Key']
    )
  })

  it.each([
    ['restore_conflict', 'This member changed since the list loaded. Reload and try again.'],
    ['not_removed', 'This member is already active.'],
  ])('explains a %s 409 in the dialog', async (code, message) => {
    fetchMock.mockResolvedValueOnce(conflictResponse(code))
    const { dialog, onRestored } = renderDialog()
    typeReason('Rehired')

    fireEvent.click(within(dialog).getByRole('button', { name: 'Restore account' }))

    await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent(message))
    expect(dialog).not.toHaveTextContent(code)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(onRestored).not.toHaveBeenCalled()
  })

  it('sends one request on a double click and cannot be closed while it runs', async () => {
    let resolveFetch: (response: Response) => void = () => undefined
    fetchMock.mockImplementationOnce(
      () => new Promise<Response>(resolve => (resolveFetch = resolve))
    )
    const { dialog, onRestored, onDismiss } = renderDialog()
    typeReason('Rehired')
    const submit = within(dialog).getByRole('button', { name: 'Restore account' })

    fireEvent.click(submit)
    fireEvent.click(submit)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled()
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(onDismiss).not.toHaveBeenCalled()

    await act(async () => resolveFetch(restoredResponse()))
    await waitFor(() => expect(onRestored).toHaveBeenCalledTimes(1))
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('ignores a response that arrives after the dialog closed', async () => {
    let resolveFetch: (response: Response) => void = () => undefined
    fetchMock.mockImplementationOnce(
      () => new Promise<Response>(resolve => (resolveFetch = resolve))
    )
    const { dialog, onRestored, unmount } = renderDialog()
    typeReason('Rehired')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restore account' }))
    // Positive: the restore request was sent before the dialog went away.
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

    unmount()
    await act(async () => resolveFetch(restoredResponse()))

    expect(onRestored).not.toHaveBeenCalled()
  })
})
