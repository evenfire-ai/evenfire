/**
 * S27 (R56): `spec.slackSettings.readableExternalBots` in the Control UI.
 * - the edit draft round-trips a stored list, so a save that does not touch it
 *   writes it back (the save is a full-spec PUT);
 * - the input keeps what the operator types and refuses bad ids, duplicates,
 *   more than 50 entries and legacy B... bot ids;
 * - the create page sends the list it was given, and refuses a B... id before
 *   any request.
 */
import React, { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { CommunicationChannelProviderSetup } from '@components/CommunicationChannelProviderSetup'
import type { ProviderDraft } from '@components/CommunicationChannelProviderSetup/types'
import { ToastProvider } from '@components/Toast'
import CreateCommunicationChannelPage from '../../app/communication-channels/new/page'
import * as api from '../../lib/api'
import { storedChannelAccess } from '../../lib/communicationChannelAccess'
import {
  buildCommunicationChannelSpec,
  createCommunicationChannelDraft,
  slackReadableExternalBotsError,
} from '../../lib/communicationChannelEdit'
import type { CommunicationChannelItem } from '../../lib/communicationChannels'

const mockNavigation = vi.hoisted(() => ({
  push: vi.fn(),
  searchParams: new URLSearchParams(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockNavigation.push }),
  useSearchParams: () => mockNavigation.searchParams,
}))

vi.mock('@components/AuthGate', () => ({
  AuthGate: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

vi.mock('@components/DashboardLayout', () => ({
  DashboardLayout: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

vi.mock('../../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../../lib/api')>('../../lib/api')
  return {
    ...actual,
    apiGet: vi.fn().mockResolvedValue({ items: [{ metadata: { name: 'agent-a' } }] }),
    apiSend: vi.fn().mockResolvedValue({}),
    getAgentTeams: vi.fn().mockResolvedValue({ items: [] }),
    getAgentUsers: vi.fn().mockResolvedValue({ items: [], activeMembersWithoutAgent: 2 }),
  }
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

beforeEach(() => {
  vi.mocked(api.apiGet).mockResolvedValue({ items: [{ metadata: { name: 'agent-a' } }] })
  vi.mocked(api.apiSend).mockResolvedValue({})
})

const STORED = ['U0READBOT01', 'W0READBOT02']

function slackChannel(slackSettings: Record<string, unknown>): CommunicationChannelItem {
  return {
    metadata: { name: 'support', namespace: 'channels' },
    spec: {
      hostRef: 'agent-a',
      access: { users: [], teams: [] },
      slack: [],
      slackSettings,
    },
  }
}

const ACCESS = storedChannelAccess(slackChannel({}))

describe('edit draft round trip', () => {
  it('writes a stored list back unchanged on a save that does not touch it', () => {
    const draft = createCommunicationChannelDraft(
      slackChannel({ botHandle: 'Support', replyInThreads: true, readableExternalBots: STORED })
    )
    expect(draft.slackReadableExternalBots).toEqual(STORED)

    const spec = buildCommunicationChannelSpec(draft, ACCESS)
    expect(spec.slackSettings).toEqual({
      botHandle: 'Support',
      replyInThreads: true,
      readableExternalBots: STORED,
    })
  })

  it('sends trimmed ids without blank lines, and no field when the input is empty', () => {
    const draft = createCommunicationChannelDraft(
      slackChannel({ botHandle: 'Support', replyInThreads: true })
    )
    expect(draft.slackReadableExternalBots).toEqual([])
    // Witness: the Slack settings are written, without the list.
    expect(buildCommunicationChannelSpec(draft, ACCESS).slackSettings).toEqual({
      botHandle: 'Support',
      replyInThreads: true,
    })

    const edited = { ...draft, slackReadableExternalBots: [' U0READBOT01 ', '', 'W0READBOT02'] }
    expect(
      buildCommunicationChannelSpec(edited, ACCESS).slackSettings?.readableExternalBots
    ).toEqual(STORED)

    const emptied = { ...draft, slackReadableExternalBots: ['', '  '] }
    expect(buildCommunicationChannelSpec(emptied, ACCESS).slackSettings).toEqual({
      botHandle: 'Support',
      replyInThreads: true,
    })
  })
})

describe('slackReadableExternalBotsError', () => {
  const fifty = Array.from({ length: 50 }, (_, index) => `U${String(index).padStart(8, '0')}`)
  const cases: Array<{ name: string; lines: string[]; error: string | null }> = [
    { name: 'U and W member ids', lines: STORED, error: null },
    { name: 'no ids', lines: [], error: null },
    { name: 'blank lines only', lines: ['', ' '], error: null },
    { name: '50 ids', lines: fifty, error: null },
    { name: '51 ids', lines: [...fifty, 'U99999999'], error: 'List at most 50 bots.' },
    {
      name: 'a legacy B... bot id',
      lines: ['B0LEGACY001'],
      error:
        "B0LEGACY001 is a bot ID. Use the bot's member ID (U... or W...) from its Slack profile.",
    },
    {
      name: 'a lowercase id',
      lines: ['u0readbot01'],
      error: 'u0readbot01 is not a Slack member ID (U... or W...).',
    },
    { name: 'a too short id', lines: ['U0'], error: 'U0 is not a Slack member ID (U... or W...).' },
    {
      name: 'a duplicate',
      lines: ['U0READBOT01', ' U0READBOT01'],
      error: 'U0READBOT01 is listed twice.',
    },
  ]

  it.each(cases)('$name', ({ lines, error }) => {
    expect(slackReadableExternalBotsError(lines)).toBe(error)
  })
})

describe('provider setup input', () => {
  function Harness({ initial }: { initial: ProviderDraft }) {
    const [draft, setDraft] = useState(initial)
    return (
      <>
        <CommunicationChannelProviderSetup
          channelName="support"
          activeProvider="slack"
          draft={draft}
          onChange={setDraft}
          onProviderChange={() => undefined}
          saving={false}
          credentials={null}
        />
        <output data-testid="draft-list">{JSON.stringify(draft.slackReadableExternalBots)}</output>
      </>
    )
  }

  const BASE: ProviderDraft = {
    slackBotHandle: 'Support',
    slackReplyInThreads: true,
    slackReadableExternalBots: [],
    teamsAppName: '',
    teamsAppId: '',
    teamsTenantId: '',
    teamsReplyInThreads: true,
    telegramBotHandle: '',
    telegramReplyOnlyWhenMentioned: true,
  }

  function renderInput(initial: ProviderDraft) {
    render(
      <ToastProvider>
        <Harness initial={initial} />
      </ToastProvider>
    )
    return screen.getByLabelText('Other bots the app may read') as HTMLTextAreaElement
  }

  it('shows a stored list one id per line and keeps typed text as typed', () => {
    const input = renderInput({ ...BASE, slackReadableExternalBots: STORED })
    expect(input.value).toBe('U0READBOT01\nW0READBOT02')

    fireEvent.change(input, { target: { value: 'U0READBOT01\n' } })
    expect(input.value).toBe('U0READBOT01\n')
    expect(screen.getByTestId('draft-list')).toHaveTextContent('["U0READBOT01",""]')
    expect(screen.queryByText(/is not a Slack member ID|is a bot ID/)).not.toBeInTheDocument()
  })

  it('refuses a legacy B... bot id inline', () => {
    const input = renderInput(BASE)
    fireEvent.change(input, { target: { value: 'B0LEGACY001' } })

    expect(
      screen.getByText(
        "B0LEGACY001 is a bot ID. Use the bot's member ID (U... or W...) from its Slack profile."
      )
    ).toBeInTheDocument()
    expect(input).toHaveAttribute('aria-describedby', 'slack-readable-external-bots-error')
  })
})

describe('create page', () => {
  async function fillSlackProviderStep(readableBots: string) {
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )
    await waitFor(() => {
      expect(screen.queryByText('Loading agents...')).not.toBeInTheDocument()
    })
    fireEvent.change(screen.getByPlaceholderText(/channel-name/i), {
      target: { value: 'support' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^agent\b/i }))
    fireEvent.click(screen.getByRole('option', { name: 'agent-a' }))
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Communication channel provider' }))
    fireEvent.click(screen.getByRole('option', { name: 'Slack' }))
    fireEvent.change(screen.getByPlaceholderText('Your Slack App'), {
      target: { value: 'Support' },
    })
    fireEvent.change(screen.getByLabelText('Other bots the app may read'), {
      target: { value: readableBots },
    })
    fireEvent.change(screen.getByLabelText('Slack Signing Secret'), {
      target: { value: 'fixture-signing-secret' },
    })
    fireEvent.change(screen.getByLabelText('Slack Bot User OAuth Token'), {
      target: { value: 'fixture-bot-token' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
  }

  it('sends the list in slackSettings.readableExternalBots', async () => {
    await fillSlackProviderStep('U0READBOT01\n\n W0READBOT02 ')
    fireEvent.click(await screen.findByRole('button', { name: 'Create channel' }))
    // A new channel is open to everyone, so creating it asks first.
    fireEvent.click(await screen.findByRole('button', { name: 'Create and give access' }))

    await waitFor(() => expect(api.apiSend).toHaveBeenCalled())
    const [, , body] = vi.mocked(api.apiSend).mock.calls[0] as [
      string,
      string,
      { spec: { slackSettings?: Record<string, unknown> } },
    ]
    expect(body.spec.slackSettings).toEqual({
      botHandle: 'Support',
      replyInThreads: true,
      readableExternalBots: STORED,
    })
  })

  it('refuses a legacy B... bot id before any request', async () => {
    await fillSlackProviderStep('B0LEGACY001')

    // Witness: the provider step ran its checks and stayed open with the error.
    await waitFor(() =>
      expect(
        screen.getAllByText(
          "B0LEGACY001 is a bot ID. Use the bot's member ID (U... or W...) from its Slack profile."
        ).length
      ).toBe(2)
    )
    expect(screen.queryByRole('button', { name: 'Create channel' })).not.toBeInTheDocument()
    expect(api.apiSend).not.toHaveBeenCalled()
  })
})
