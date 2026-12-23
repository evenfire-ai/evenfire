import React, { type ReactNode, useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { HostChannelsTab } from '../HostChannelsTab'

const push = vi.fn()
const router = { push }
const apiGet = vi.fn()
const apiSend = vi.fn()
const showToast = vi.fn()
const confirm = vi.fn()

vi.mock('next/navigation', () => ({
  useRouter: () => router,
}))

vi.mock('next/image', () => ({
  default: (props: React.ImgHTMLAttributes<HTMLImageElement>) => (
    <img {...props} alt={props.alt || ''} />
  ),
}))

vi.mock('@lib/api', () => ({
  apiGet: (...args: unknown[]) => apiGet(...args),
  apiSend: (...args: unknown[]) => apiSend(...args),
  isSilentApiError: () => false,
}))

vi.mock('@components/Toast', () => ({
  useToast: () => ({ showToast }),
}))

vi.mock('@components/ConfirmDialog', () => ({
  useConfirmDialog: () => ({ confirm, confirmDialog: null }),
}))

function HostChannelsHarness({ hostName }: { hostName: string }) {
  const [actions, setActions] = useState<ReactNode>(null)
  return (
    <div>
      <div data-testid="header-actions">{actions}</div>
      <HostChannelsTab hostName={hostName} onActionsChange={setActions} />
    </div>
  )
}

describe('HostChannelsTab', () => {
  beforeEach(() => {
    push.mockReset()
    apiGet.mockReset()
    apiSend.mockReset()
    showToast.mockReset()
    confirm.mockReset()
  })

  it('shows only external channels linked to the current agent and navigates on CTA click', async () => {
    apiGet.mockResolvedValue({
      items: [
        {
          metadata: { name: 'support-telegram', namespace: 'default' },
          spec: {
            hostRef: 'agent-alpha',
            telegram: [],
            telegramSettings: { botHandle: '@support_bot' },
          },
          status: {
            conditions: [
              {
                type: 'SecretResolved',
                status: 'True',
                reason: 'SecretFound',
              },
            ],
          },
        },
        {
          metadata: { name: 'other-agent-slack', namespace: 'default' },
          spec: {
            hostRef: 'agent-beta',
            slack: [],
            slackSettings: { botHandle: '@other_bot' },
          },
        },
      ],
    })

    render(<HostChannelsHarness hostName="agent-alpha" />)

    await waitFor(() => {
      expect(screen.getByText('support-telegram')).toBeInTheDocument()
    })

    expect(screen.queryByText('other-agent-slack')).not.toBeInTheDocument()
    expect(screen.getByText('Telegram')).toBeInTheDocument()
    expect(screen.getByText('Credentials ready')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Add external channel' }))
    expect(push).toHaveBeenCalledWith('/external-channels/new?host=agent-alpha')

    fireEvent.click(screen.getByText('support-telegram'))
    expect(push).toHaveBeenCalledWith('/external-channels/support-telegram/edit')
  })

  it('shows empty state when no channels are linked to the agent', async () => {
    apiGet.mockResolvedValue({ items: [] })

    render(<HostChannelsHarness hostName="agent-alpha" />)

    await waitFor(() => {
      expect(screen.getByText('No external channels linked to this agent yet.')).toBeInTheDocument()
    })
  })

  it('opens the People page of a linked channel from its row menu', async () => {
    apiGet.mockResolvedValue({
      items: [
        {
          metadata: { name: 'support-telegram', namespace: 'default' },
          spec: { hostRef: 'agent-alpha', telegramSettings: { botHandle: '@support_bot' } },
        },
      ],
    })

    render(<HostChannelsHarness hostName="agent-alpha" />)
    fireEvent.click(
      await screen.findByRole('button', { name: 'Actions for external channel support-telegram' })
    )

    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual([
      'Edit channel',
      'People',
      'Delete channel',
    ])
    fireEvent.click(screen.getByRole('menuitem', { name: 'People' }))
    expect(push.mock.calls).toEqual([['/external-channels/support-telegram/people']])
  })

  it('does not open the People page of a channel that is being deleted', async () => {
    apiGet.mockResolvedValue({
      items: [
        {
          metadata: { name: 'support-telegram', namespace: 'default' },
          spec: { hostRef: 'agent-alpha', telegramSettings: { botHandle: '@support_bot' } },
        },
      ],
    })
    confirm.mockResolvedValue(true)
    apiSend.mockReturnValue(new Promise(() => {}))

    render(<HostChannelsHarness hostName="agent-alpha" />)
    const menu = await screen.findByRole('button', {
      name: 'Actions for external channel support-telegram',
    })
    fireEvent.click(menu)
    expect(screen.getByRole('menuitem', { name: 'People' })).toBeEnabled()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete channel' }))
    await waitFor(() => expect(apiSend).toHaveBeenCalledTimes(1))

    // The menu of a row is disabled only when all its actions are.
    expect(menu).toBeDisabled()
  })

  it('deletes a linked channel after confirmation', async () => {
    apiGet
      .mockResolvedValueOnce({
        items: [
          {
            metadata: { name: 'support-telegram', namespace: 'default' },
            spec: {
              hostRef: 'agent-alpha',
              telegram: [],
              telegramSettings: { botHandle: '@support_bot' },
            },
          },
        ],
      })
      .mockResolvedValueOnce({ items: [] })
    confirm.mockResolvedValue(true)
    apiSend.mockResolvedValue({})

    render(<HostChannelsHarness hostName="agent-alpha" />)

    await waitFor(() => {
      expect(screen.getByText('support-telegram')).toBeInTheDocument()
    })

    fireEvent.click(
      screen.getByRole('button', { name: 'Actions for external channel support-telegram' })
    )
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete channel' }))

    await waitFor(() => {
      expect(apiSend).toHaveBeenCalledWith(
        'DELETE',
        '/api/v1/admin/communication-channels/support-telegram'
      )
    })
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(
          "Deleting it does not remove anyone's access to the agent."
        ),
      })
    )
    expect(showToast).toHaveBeenCalledWith('Deleted external channel "support-telegram".', {
      tone: 'success',
    })
  })
})
