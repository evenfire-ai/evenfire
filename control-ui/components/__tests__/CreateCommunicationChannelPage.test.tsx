/**
 * B5 namespace-honesty: asserts that CreateCommunicationChannelPage
 * - no longer renders a Namespace text input
 * - does not include `metadata.namespace` in the POST body
 *
 * B6 credential save confirmation / error surface:
 * - success path shows a success toast
 * - API 400 (credentials-required) surfaces the specific error message via StatusBanner
 *
 * Create polish:
 * - provider setup uses a Telegram/Slack/Teams icon dropdown with provider-scoped credentials
 * - route fields are absent because conversations are confirmed from Profile UI
 */
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ToastProvider } from '@components/Toast'
import CreateCommunicationChannelPage from '../../app/communication-channels/new/page'
import * as api from '../../lib/api'

const mockNavigation = vi.hoisted(() => ({
  push: vi.fn(),
  searchParams: new URLSearchParams(),
}))
const mockPush = mockNavigation.push
const mockSearchParams = mockNavigation.searchParams

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => mockSearchParams,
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
    getAgentUsers: vi.fn(),
    getAdminTeams: vi.fn().mockResolvedValue({ items: [] }),
    getAdminUsers: vi.fn().mockResolvedValue({ items: [] }),
  }
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

beforeEach(() => {
  Array.from(mockSearchParams.keys()).forEach(key => mockSearchParams.delete(key))
  vi.mocked(api.apiGet).mockResolvedValue({ items: [{ metadata: { name: 'agent-a' } }] })
  vi.mocked(api.apiSend).mockResolvedValue({ accessChangeApplied: true })
  vi.mocked(api.getAgentTeams).mockResolvedValue({ items: [] })
  vi.mocked(api.getAgentUsers).mockResolvedValue({ items: [], activeMembersWithoutAgent: 2 })
})

/** Shared helper: fill step 1 and advance to step 2. */
async function fillStep1AndContinue() {
  await waitFor(() => {
    expect(screen.queryByText('Loading agents...')).not.toBeInTheDocument()
  })
  fireEvent.change(screen.getByPlaceholderText(/channel-name/i), {
    target: { value: 'my-channel' },
  })
  fireEvent.click(screen.getByRole('button', { name: /^agent\b/i }))
  fireEvent.click(screen.getByRole('option', { name: 'agent-a' }))
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
  await screen.findByRole('button', { name: 'Communication channel provider' })
}

/** Leaves the provider step and creates the channel when the step is valid. */
async function submitFromProviderStep({ everyone = true } = {}) {
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
  const create = screen.queryByRole('button', { name: 'Create channel' })
  if (!create) return
  await waitFor(() => expect(create).toBeEnabled())
  fireEvent.click(create)
  if (everyone) {
    fireEvent.click(await screen.findByRole('button', { name: 'Create and give access' }))
  }
}

function selectProvider(name: string) {
  fireEvent.click(screen.getByRole('button', { name: 'Communication channel provider' }))
  fireEvent.click(screen.getByRole('option', { name }))
}

function selectTelegramAndToken() {
  selectProvider('Telegram')
  fireEvent.change(screen.getByPlaceholderText('@your_bot'), {
    target: { value: '@clerum_test_bot' },
  })
  fireEvent.change(screen.getByLabelText('Telegram bot token'), {
    target: { value: '123456789:ABCDEF' },
  })
}

describe('CreateCommunicationChannelPage — B5 namespace honesty', () => {
  beforeEach(() => {
    mockPush.mockClear()
  })

  it('does not render a Namespace input field', async () => {
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )

    // Wait for the hosts to load so the form is fully initialised
    await waitFor(() => {
      expect(screen.queryByText('Loading agents...')).not.toBeInTheDocument()
    })

    // There must be no field labelled "Namespace" on the form
    expect(screen.queryByLabelText('Namespace')).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: /namespace/i })).not.toBeInTheDocument()
  })

  it('POST body does not include metadata.namespace', async () => {
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )

    await fillStep1AndContinue()
    selectTelegramAndToken()

    await submitFromProviderStep()

    await waitFor(() => {
      expect(api.apiSend).toHaveBeenCalled()
    })

    const [, , body] = vi.mocked(api.apiSend).mock.calls[0] as [
      string,
      string,
      Record<string, unknown>,
    ]
    expect(body).toHaveProperty('metadata')
    const metadata = body.metadata as Record<string, unknown>
    expect(metadata).not.toHaveProperty('namespace')
    expect(metadata).toHaveProperty('name', 'my-channel')
  })
})

describe('CreateCommunicationChannelPage — B6 credential save confirmation / error surface', () => {
  beforeEach(() => {
    mockPush.mockClear()
    vi.mocked(api.apiSend).mockResolvedValue({ accessChangeApplied: true })
  })

  it('shows a success toast after the channel is created', async () => {
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )

    await fillStep1AndContinue()
    selectTelegramAndToken()
    await submitFromProviderStep()

    await waitFor(() => {
      expect(screen.getByText('Communication channel created.')).toBeInTheDocument()
    })
  })

  it('surfaces the specific API error message when the POST fails (e.g. credentials required)', async () => {
    vi.mocked(api.apiSend).mockRejectedValue(
      api.formatApiError(
        new Response(null, { status: 400, statusText: 'Bad Request' }),
        JSON.stringify({
          error:
            'A CommunicationChannel with a provider (telegram, slack, or email) requires credentials.',
        })
      )
    )

    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )

    await fillStep1AndContinue()
    selectTelegramAndToken()
    await submitFromProviderStep()

    await waitFor(() => {
      // The cu-banner--error should contain the specific API message, not a generic one
      expect(screen.getByText(/requires credentials/i)).toBeInTheDocument()
    })
    // No navigation on error
    expect(mockPush).not.toHaveBeenCalled()
  })
})

describe('CreateCommunicationChannelPage — provider setup', () => {
  beforeEach(() => {
    mockPush.mockClear()
    vi.mocked(api.apiSend).mockResolvedValue({ accessChangeApplied: true })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('stays in the first step when the name has more than 63 characters', async () => {
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )
    await waitFor(() => {
      expect(screen.queryByText('Loading agents...')).not.toBeInTheDocument()
    })
    const name = screen.getByPlaceholderText(/channel-name/i)
    fireEvent.click(screen.getByRole('button', { name: /^agent\b/i }))
    fireEvent.click(screen.getByRole('option', { name: 'agent-a' }))
    fireEvent.change(name, { target: { value: 'a'.repeat(64) } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(screen.getByText('Channel name can have at most 63 characters.')).toBeVisible()

    fireEvent.change(name, { target: { value: 'a'.repeat(63) } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(
      await screen.findByRole('button', { name: 'Communication channel provider' })
    ).toBeVisible()
  })

  it('shows provider-scoped credentials without route or Email controls', async () => {
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )

    await fillStep1AndContinue()

    expect(
      screen.getByRole('button', { name: 'Communication channel provider' })
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Communication channel provider' }))
    expect(screen.getByRole('option', { name: 'Telegram' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Slack' })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'Email' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('option', { name: 'Telegram' }))
    expect(screen.getByLabelText('Telegram bot token')).toBeInTheDocument()
    expect(screen.getByPlaceholderText('@your_bot')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Telegram reply behavior' })).toHaveTextContent(
      'Only when mentioned'
    )
    expect(screen.queryByLabelText('Slack Signing Secret')).not.toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: /telegram chat type/i })).not.toBeInTheDocument()
    expect(screen.queryByPlaceholderText(/Telegram channel ID/i)).not.toBeInTheDocument()

    selectProvider('Slack')
    // A new Slack channel starts with threads on and has no reply behavior.
    expect(screen.getByRole('button', { name: 'Slack reply location' })).toHaveTextContent(
      'In threads'
    )
    expect(screen.queryByRole('button', { name: 'Slack reply behavior' })).not.toBeInTheDocument()
    expect(
      screen.getByLabelText(/When enabled, app responses are posted in a Slack thread/)
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Slack reply location' }))
    fireEvent.click(screen.getByRole('option', { name: 'In the conversation' }))
    expect(screen.getByRole('button', { name: 'Slack reply location' })).toHaveTextContent(
      'In the conversation'
    )

    expect(screen.getByLabelText('Slack Signing Secret')).toBeInTheDocument()
    expect(screen.getByLabelText('Slack Bot User OAuth Token')).toBeInTheDocument()
    expect(screen.queryByLabelText('Telegram bot token')).not.toBeInTheDocument()
  })

  it('shows a Teams bot create command using generated .env labels and channel endpoint', async () => {
    vi.stubEnv('NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL', 'https://webhook.example.com')
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )

    await fillStep1AndContinue()
    selectProvider('Microsoft Teams')
    expect(screen.queryByRole('button', { name: 'Reply behavior' })).not.toBeInTheDocument()

    const botNameInput = screen.getByLabelText(/^Name/)
    fireEvent.change(botNameInput, {
      target: { value: 'Evenfire Bot' },
    })

    // appName is a free-form display name on both the CRD and control-api, and
    // the Teams CLI documents --name the same way, so what the operator types
    // is what the command must carry.
    expect(botNameInput).toHaveValue('Evenfire Bot')
    expect(
      screen.getByText(/The command writes CLIENT_ID, TENANT_ID and CLIENT_SECRET into/i)
    ).toBeInTheDocument()
    // supportsFiles is a manifest property, not a Developer Portal toggle. The
    // panel used to point at a checkbox the current portal does not present.
    expect(screen.getByText(/bots\[0\]\.supportsFiles=true/)).toBeInTheDocument()
    expect(screen.getByText(/direct chat only, not in a channel/i)).toBeInTheDocument()

    const command = screen.getByText(/teams app create/).closest('pre')
    expect(command).toHaveTextContent('teams app create')
    // Quoted, so a display name with a space stays one argument.
    expect(command).toHaveTextContent('--name "Evenfire Bot"')
    expect(command).toHaveTextContent('--endpoint "https://webhook.example.com/webhooks/teams/')
    // channel-reader uses a tenant-scoped token URL, so a multi-tenant app fails
    // with AADSTS. The CLI does not document its default, so the flag is pinned.
    expect(command).toHaveTextContent('--sign-in-audience myOrg')
    expect(command).toHaveTextContent('--env .env')
    expect(screen.getByLabelText(/^CLIENT_ID/)).toBeInTheDocument()
    expect(screen.getByLabelText(/^TENANT_ID/)).toBeInTheDocument()
    expect(screen.getByLabelText('CLIENT_SECRET')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy Teams bot create command' })).toBeEnabled()
  })

  // The list used to narrate three steps and then drop both commands after it, so
  // "run this" in step 1 pointed past step 3 at a block that was not even the
  // command step 3 talked about. Each command now sits in the step that means it.
  it('puts each Teams command inside the step that tells you to run it', async () => {
    vi.stubEnv('NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL', 'https://webhook.example.com')
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )

    await fillStep1AndContinue()
    selectProvider('Microsoft Teams')
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Evenfire Bot' } })

    const steps = screen.getByText(/Run this from any directory/i).closest('ol')
    const items = Array.from(steps?.querySelectorAll(':scope > li') ?? [])
    expect(items).toHaveLength(4)

    expect(items[0].querySelector('pre')).toHaveTextContent('teams app create')
    // File support comes BEFORE install: an installed app keeps the manifest it
    // was installed with, so enabling it afterwards means reinstalling.
    // Named placeholder, never `<appId>`: angle brackets are a redirect in sh and
    // zsh, so pasting the command unedited fails with "no such file or directory".
    expect(items[1].querySelector('pre')).toHaveTextContent(
      "teams app manifest update YOUR_CLIENT_ID --set-json 'bots[0].supportsFiles=true' --yes"
    )
    expect(items[2].querySelector('pre')).toBeNull()
    // The install step carries no command until both ids are filled in, at which
    // point it renders a link rather than something to paste into a terminal.
    expect(items[3].textContent ?? '').toMatch(/install the app in Teams/i)
    expect(items[3].querySelector('a')).toBeNull()
  })

  // Inline <code> is not copyable, and this command is the one with the trap in it.
  it('makes the file support command copyable and fills in CLIENT_ID once pasted', async () => {
    vi.stubEnv('NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL', 'https://webhook.example.com')
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )

    await fillStep1AndContinue()
    selectProvider('Microsoft Teams')

    expect(
      screen.getByRole('button', { name: 'Copy Teams file support command' })
    ).toBeInTheDocument()

    // On a teams-managed bot the app id IS CLIENT_ID, so the placeholder resolves
    // to a command that can be run as copied.
    fireEvent.change(screen.getByLabelText(/^CLIENT_ID/), {
      target: { value: '11111111-2222-3333-4444-555555555555' },
    })
    expect(
      screen.getByText(
        "teams app manifest update 11111111-2222-3333-4444-555555555555 --set-json 'bots[0].supportsFiles=true' --yes"
      )
    ).toBeInTheDocument()
  })

  it('warns and still renders a placeholder-origin command when the deployment has no public webhook origin', async () => {
    // No NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL and jsdom's hostname is
    // localhost (not app.*), which is the minikube case. The endpoint the CLI
    // would need is a bare path here, and registering a Teams bot against a
    // bare path points it at a host that does not exist -- but leaving the
    // operator with nothing to run is worse: the documented minikube workflow
    // is to substitute a real origin for the placeholder by hand, so the
    // command still renders, built from the marker origin.
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )

    await fillStep1AndContinue()
    selectProvider('Microsoft Teams')
    fireEvent.change(screen.getByLabelText(/^Name/), {
      target: { value: 'Evenfire Bot' },
    })

    const panel = screen.getByText(/teams app create/).closest('.cu-channel-provider-panel')
    expect(panel?.textContent ?? '').toMatch(
      /NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL|no public webhook origin/i
    )

    const command = screen.getByText(/teams app create/).closest('pre')
    expect(command).toHaveTextContent('--name "Evenfire Bot"')
    // Pin the literal placeholder origin: this is what the operator is being
    // told to replace by hand.
    expect(command).toHaveTextContent('--endpoint "https://<public-webhook-origin>/webhooks/teams/')
    expect(screen.getByRole('button', { name: 'Copy Teams bot create command' })).toBeEnabled()
  })

  it('treats an http webhook origin as unusable, since Microsoft requires https', async () => {
    // Microsoft needs a publicly reachable HTTPS messaging endpoint, so an http
    // origin has to land in the warning branch -- and that branch must still
    // render a usable command, not the marker origin glued onto an absolute
    // http URL.
    vi.stubEnv('NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL', 'http://webhook.example.com')
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )

    await fillStep1AndContinue()
    selectProvider('Microsoft Teams')
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Evenfire Bot' } })

    const panel = screen.getByText(/teams app create/).closest('.cu-channel-provider-panel')
    expect(panel?.textContent ?? '').toMatch(/no public webhook origin/i)

    const command = screen.getByText(/teams app create/).closest('pre')
    expect(command).toHaveTextContent('--endpoint "https://<public-webhook-origin>/webhooks/teams/')
    expect(command?.textContent ?? '').not.toContain('http://webhook.example.com')
  })

  it('validates Teams CLIENT_ID and TENANT_ID before submission', async () => {
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )

    await fillStep1AndContinue()
    selectProvider('Microsoft Teams')
    fireEvent.change(screen.getByLabelText(/^Name/), {
      target: { value: 'evenfire-bot' },
    })
    fireEvent.change(screen.getByLabelText('CLIENT_SECRET'), {
      target: { value: 'secret' },
    })
    fireEvent.change(screen.getByLabelText(/^CLIENT_ID/), {
      target: { value: 'not-a-uuid' },
    })
    fireEvent.change(screen.getByLabelText(/^TENANT_ID/), {
      target: { value: '21e08d37-8d53-4144-87cb-557b8298aed3' },
    })
    await submitFromProviderStep()

    expect(await screen.findByText('CLIENT_ID must be a valid UUID.')).toBeInTheDocument()
    expect(api.apiSend).not.toHaveBeenCalled()
  })

  it('requires a Teams bot name before submitting', async () => {
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )

    await fillStep1AndContinue()
    selectProvider('Microsoft Teams')
    fireEvent.change(screen.getByLabelText('CLIENT_SECRET'), { target: { value: 'secret' } })
    fireEvent.change(screen.getByLabelText(/^CLIENT_ID/), {
      target: { value: '7e9cdb6c-87e8-4b1e-b291-76f7b8bdbe82' },
    })
    fireEvent.change(screen.getByLabelText(/^TENANT_ID/), {
      target: { value: '21e08d37-8d53-4144-87cb-557b8298aed3' },
    })
    await submitFromProviderStep()

    // The name is free-form, but it is not optional: control-api rejects an
    // appName that is present and empty, and the whole setup command is built
    // around it.
    expect(await screen.findByText('Teams bot name is required.')).toBeInTheDocument()
    expect(api.apiSend).not.toHaveBeenCalled()
  })

  it('rejects a Teams bot name past the 80 character server limit', async () => {
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )

    await fillStep1AndContinue()
    selectProvider('Microsoft Teams')
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'a'.repeat(81) } })
    fireEvent.change(screen.getByLabelText('CLIENT_SECRET'), { target: { value: 'secret' } })
    fireEvent.change(screen.getByLabelText(/^CLIENT_ID/), {
      target: { value: '7e9cdb6c-87e8-4b1e-b291-76f7b8bdbe82' },
    })
    fireEvent.change(screen.getByLabelText(/^TENANT_ID/), {
      target: { value: '21e08d37-8d53-4144-87cb-557b8298aed3' },
    })
    await submitFromProviderStep()

    expect(
      await screen.findByText('Teams bot name must be 80 characters or fewer.')
    ).toBeInTheDocument()
    expect(api.apiSend).not.toHaveBeenCalled()
  })

  it.each([
    { choice: null, replyInThreads: true },
    { choice: 'In the conversation', replyInThreads: false },
  ])('submits Teams settings with reply location $choice', async ({ choice, replyInThreads }) => {
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )

    await fillStep1AndContinue()
    selectProvider('Microsoft Teams')
    const location = screen.getByRole('button', { name: 'Teams reply location' })
    expect(location).toHaveTextContent('In threads')
    if (choice) {
      fireEvent.click(location)
      fireEvent.click(screen.getByRole('option', { name: choice }))
    }
    fireEvent.change(screen.getByLabelText(/^Name/), {
      target: { value: 'Evenfire Bot' },
    })
    fireEvent.change(screen.getByLabelText(/^CLIENT_ID/), {
      target: { value: '7e9cdb6c-87e8-4b1e-b291-76f7b8bdbe82' },
    })
    fireEvent.change(screen.getByLabelText(/^TENANT_ID/), {
      target: { value: '21e08d37-8d53-4144-87cb-557b8298aed3' },
    })
    fireEvent.change(screen.getByLabelText('CLIENT_SECRET'), {
      target: { value: 'secret' },
    })
    await submitFromProviderStep()

    await waitFor(() => expect(api.apiSend).toHaveBeenCalled())
    expect(api.apiSend).toHaveBeenCalledWith(
      'POST',
      '/api/v1/admin/communication-channels',
      expect.objectContaining({
        metadata: { name: 'my-channel' },
        spec: expect.objectContaining({
          hostRef: 'agent-a',
          // Exact object: a new Teams channel stores no mention option.
          teamsSettings: {
            // Persisted exactly as typed: no kebab-casing on the way to the spec.
            appName: 'Evenfire Bot',
            appId: '7e9cdb6c-87e8-4b1e-b291-76f7b8bdbe82',
            tenantId: '21e08d37-8d53-4144-87cb-557b8298aed3',
            replyInThreads,
          },
        }),
        credentials: { 'teams-app-password': 'secret' },
      })
    )
  })

  it('sends only the selected provider, not empty arrays for the other two', async () => {
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )

    await fillStep1AndContinue()
    selectProvider('Microsoft Teams')
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Evenfire Bot' } })
    fireEvent.change(screen.getByLabelText(/^CLIENT_ID/), {
      target: { value: '7e9cdb6c-87e8-4b1e-b291-76f7b8bdbe82' },
    })
    fireEvent.change(screen.getByLabelText(/^TENANT_ID/), {
      target: { value: '21e08d37-8d53-4144-87cb-557b8298aed3' },
    })
    fireEvent.change(screen.getByLabelText('CLIENT_SECRET'), { target: { value: 'secret' } })
    await submitFromProviderStep()

    await waitFor(() => expect(api.apiSend).toHaveBeenCalled())
    const body = vi.mocked(api.apiSend).mock.calls[0][2] as { spec: Record<string, unknown> }
    const specKeys = Object.keys(body.spec)

    // A Teams channel used to ship `telegram: []` and `slack: []` too. Those are
    // truthy in channel-reader's provider guards, which made it treat the channel
    // as a misconfigured Telegram channel and skip its real providers.
    expect(specKeys).toContain('teamsSettings')
    expect(specKeys).not.toContain('telegram')
    expect(specKeys).not.toContain('telegramSettings')
    expect(specKeys).not.toContain('slack')
    expect(specKeys).not.toContain('slackSettings')
  })

  it('prefills copied access and agent while creating the selected provider', async () => {
    mockSearchParams.set('copyFrom', 'source-channel')
    mockSearchParams.set('provider', 'slack')
    vi.mocked(api.getAgentTeams).mockResolvedValue({
      items: [{ id: 'team-a', name: 'Team A' }],
    })
    vi.mocked(api.getAgentUsers).mockResolvedValue({
      items: [
        {
          id: 'user-a',
          email: 'user-a@example.com',
          name: 'User A',
          displayName: 'User A',
        },
      ],
    })
    vi.mocked(api.apiGet).mockImplementation(async path => {
      if (path === '/api/v1/admin/hosts') {
        return { items: [{ metadata: { name: 'agent-a' } }] }
      }
      if (path === '/api/v1/admin/communication-channels/source-channel') {
        return {
          metadata: { name: 'source-channel' },
          spec: {
            access: {
              teams: ['team-a'],
              users: ['user-a'],
            },
            hostRef: 'agent-a',
            telegram: [],
            telegramSettings: {
              botHandle: '@source_bot',
              replyOnlyWhenMentioned: true,
            },
          },
        }
      }
      return { items: [] }
    })

    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )

    await waitFor(() => {
      expect(screen.queryByText('Loading agents...')).not.toBeInTheDocument()
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /^agent\b/i })).toHaveTextContent('agent-a')
    })
    expect(screen.getByPlaceholderText(/channel-name/i)).toHaveValue('')

    fireEvent.change(screen.getByPlaceholderText(/channel-name/i), {
      target: { value: 'copied-channel' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))

    const providerSelector = await screen.findByRole('button', {
      name: 'Communication channel provider',
    })
    expect(providerSelector).toHaveTextContent('Slack')

    fireEvent.change(screen.getByPlaceholderText('Your Slack App'), {
      target: { value: 'Evenfire Test App' },
    })
    fireEvent.change(screen.getByLabelText('Slack Signing Secret'), {
      target: { value: 'signing-secret' },
    })
    fireEvent.change(screen.getByLabelText('Slack Bot User OAuth Token'), {
      target: { value: 'xoxb-token' },
    })
    await submitFromProviderStep({ everyone: false })

    await waitFor(() => {
      expect(api.apiSend).toHaveBeenCalled()
    })

    const [, , body] = vi.mocked(api.apiSend).mock.calls[0] as [
      string,
      string,
      {
        spec: {
          access: { teams: string[]; users: string[] }
          hostRef: string
          slackSettings?: { botHandle?: string }
        }
      },
    ]
    expect(body.spec.hostRef).toBe('agent-a')
    expect(body.spec.access).toEqual({ mode: 'members', teams: ['team-a'], users: ['user-a'] })
    expect(body.spec.slackSettings?.botHandle).toBe('Evenfire Test App')
  })
})

/**
 * The cold start: a Slack channel cannot be created without a bot token, and the
 * bot token does not exist until a Slack app has been installed — but installing
 * one needs the scopes, the six events, and both Request URLs, none of which the
 * create page offered. The manifest carries all of it, and the Request URL is
 * derivable from the channel name alone, so it can be handed over here rather
 * than only after the channel exists.
 */
describe('CreateCommunicationChannelPage — Slack app manifest', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  function decodeSlackTarget(manifestYaml: string): unknown {
    const match = manifestYaml.match(/\/webhooks\/slack\/slack%3A([A-Za-z0-9_-]+)/)
    if (!match) throw new Error(`no slack target id in manifest:\n${manifestYaml}`)
    const b64 = match[1].replace(/-/g, '+').replace(/_/g, '/')
    return JSON.parse(Buffer.from(b64, 'base64').toString())
  }

  async function goToSlackProviderStep(rawName: string) {
    await waitFor(() => {
      expect(screen.queryByText('Loading agents...')).not.toBeInTheDocument()
    })
    fireEvent.change(screen.getByPlaceholderText(/channel-name/i), {
      target: { value: rawName },
    })
    fireEvent.click(screen.getByRole('button', { name: /^agent\b/i }))
    fireEvent.click(screen.getByRole('option', { name: 'agent-a' }))
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await screen.findByRole('button', { name: 'Communication channel provider' })
    selectProvider('Slack')
  }

  it('offers a manifest on the create page, before any channel exists', async () => {
    vi.stubEnv('NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL', 'https://webhook.example.com')
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )
    await goToSlackProviderStep('support-bot')
    fireEvent.change(document.getElementById('slack-bot-handle')!, {
      target: { value: 'Evenfire' },
    })

    const manifest = await screen.findByText(/display_information:/)
    // Both Request URLs, because setting only Event Subscriptions is what leaves
    // approval buttons dead with nothing in the logs.
    expect(manifest.textContent?.match(/request_url:/g) ?? []).toHaveLength(2)
    expect(manifest.textContent).toContain('https://webhook.example.com/webhooks/slack/')
    // Apps installed before file attachments need files:read and a reinstall (R1-L4); the
    // hint sits in the same field as the manifest that carries the scope.
    expect(manifest.textContent).toContain('- files:read')
    const reinstallHint = screen.getByText(/reinstall the app to the workspace/i)
    expect(manifest.closest('.cu-field')).toContainElement(reinstallHint)
  })

  it('points the Request URL at the channel the create actually writes', async () => {
    // The manifest is handed over BEFORE the channel exists, so the one thing that
    // can silently go wrong is the URL naming a channel the save never creates —
    // the wrong-Request-URL failure this whole manifest was written to remove.
    // Pinning the manifest against the POST body is what makes them impossible to
    // drift apart; asserting a hardcoded name would only restate the fixture.
    vi.stubEnv('NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL', 'https://webhook.example.com')
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )
    await goToSlackProviderStep('My Support Bot')
    fireEvent.change(document.getElementById('slack-bot-handle')!, {
      target: { value: 'Evenfire' },
    })

    const manifest = await screen.findByText(/display_information:/)
    const encoded = decodeSlackTarget(manifest.textContent ?? '') as {
      namespace: string
      name: string
    }

    fireEvent.change(screen.getByLabelText('Slack Signing Secret'), {
      target: { value: 'signing-secret' },
    })
    fireEvent.change(screen.getByLabelText('Slack Bot User OAuth Token'), {
      target: { value: 'xoxb-token' },
    })
    await submitFromProviderStep()
    await waitFor(() => {
      expect(api.apiSend).toHaveBeenCalled()
    })

    const [, , body] = vi.mocked(api.apiSend).mock.calls[0] as [
      string,
      string,
      { metadata: { name: string } },
    ]
    expect(encoded.name).toBe(body.metadata.name)
    expect(encoded.namespace).toBe('channels')
  })

  it('links straight to Slack app creation, in a new tab', async () => {
    // The manifest is only useful next to the page that consumes it, and that page
    // is a different site. Sending the operator to find it themselves is the step
    // this whole panel exists to remove. New tab, because the half-filled create
    // form must survive the trip.
    vi.stubEnv('NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL', 'https://webhook.example.com')
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )
    await goToSlackProviderStep('support-bot')
    fireEvent.change(document.getElementById('slack-bot-handle')!, {
      target: { value: 'Evenfire' },
    })
    await screen.findByText(/display_information:/)

    const link = screen.getByRole('link', { name: /create.*slack app/i })
    expect(link).toHaveAttribute('href', 'https://api.slack.com/apps?new_app=1')
    expect(link).toHaveAttribute('target', '_blank')
    // Untrusted target: never hand it a live window.opener back to this form.
    expect(link.getAttribute('rel') ?? '').toMatch(/noreferrer|noopener/)
  })

  it('explains itself when the deployment has no public webhook address', async () => {
    // Minikube and localhost: no env var and a non-app.* hostname, so
    // webhookUrlForPath returns a bare path and no manifest can be generated. The
    // edit page shows a warning naming the missing variable; rendering nothing
    // here leaves the operator following a doc that promises a manifest, with no
    // cause shown anywhere. jsdom's hostname is localhost, so simply not stubbing
    // the env reproduces it.
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )
    await goToSlackProviderStep('support-bot')
    fireEvent.change(document.getElementById('slack-bot-handle')!, {
      target: { value: 'Evenfire' },
    })

    expect(screen.queryByText(/display_information:/)).not.toBeInTheDocument()
    const panel = document.querySelector('.cu-channel-provider-panel')
    expect(panel?.textContent ?? '').toMatch(
      /NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL|no public webhook address/i
    )
  })

  it('offers no manifest until the Slack App Name is set', async () => {
    // The app name is the manifest's display_information.name. Emitting one with a
    // placeholder would install an app under a name the operator never chose.
    vi.stubEnv('NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL', 'https://webhook.example.com')
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )
    await goToSlackProviderStep('support-bot')

    expect(screen.queryByText(/display_information:/)).not.toBeInTheDocument()
  })
})

describe('CreateCommunicationChannelPage — Teams CLI instruction', () => {
  it('does not tell the operator to run the command from a Teams CLI project directory', async () => {
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )

    await fillStep1AndContinue()
    selectProvider('Microsoft Teams')

    // Absence of old sentence
    expect(screen.queryByText(/project directory that has the Teams CLI project/i)).toBeNull()
    // Presence of new sentence confirms the Teams instruction panel renders
    expect(
      screen.getByText(
        /Run this from any directory. The command writes CLIENT_ID, TENANT_ID and CLIENT_SECRET into/i
      )
    ).toBeInTheDocument()
  })
})

/**
 * An operator without an authenticated Teams CLI, or without a tenant that
 * permits sideloading, used to hit both assumptions unannounced, only after
 * copying the `teams app create` command. The prerequisites block exists to
 * surface both before that command, and to point at the full guide.
 */
describe('CreateCommunicationChannelPage — Teams prerequisites', () => {
  const TEAMS_GUIDE_URL =
    'https://github.com/evenfire-ai/evenfire/blob/main/docs/how-to/connect-teams.md'

  it('shows CLI install/login and the sideloading check before the Teams provider is selected', async () => {
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )

    await fillStep1AndContinue()
    selectProvider('Microsoft Teams')

    expect(screen.getByText(/npm install -g @microsoft\/teams\.cli/)).toBeInTheDocument()
    expect(screen.getByText('teams login')).toBeInTheDocument()
    expect(screen.getByText('Sideloading: enabled')).toBeInTheDocument()
    // The point of running `teams status` at all: it proves both prerequisites
    // in one shot, and a disabled result means propagation, not breakage.
    expect(screen.getByText(/proves both prerequisites/i)).toBeInTheDocument()
    expect(screen.getByText(/not that anything is broken/i)).toBeInTheDocument()
  })

  it('links to the Teams setup guide', async () => {
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )

    await fillStep1AndContinue()
    selectProvider('Microsoft Teams')

    const link = screen.getByRole('link', { name: /Teams setup guide/i })
    expect(link).toHaveAttribute('href', TEAMS_GUIDE_URL)
    expect(link).toHaveAttribute('target', '_blank')
  })

  it('does not show the Teams prerequisites on the Telegram provider', async () => {
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )

    await fillStep1AndContinue()

    expect(screen.queryByText('Sideloading: enabled')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Teams setup guide/i })).not.toBeInTheDocument()
  })
})

describe('CreateCommunicationChannelPage — Teams install link', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('offers no install link until both ids are present, then builds it from them', async () => {
    vi.stubEnv('NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL', 'https://webhook.example.com')
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )

    await fillStep1AndContinue()
    selectProvider('Microsoft Teams')
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Evenfire Bot' } })

    // A link built from half the values fails as "app cannot be found", which is
    // indistinguishable from catalog lag, so none is offered until both are real.
    expect(screen.queryByRole('link', { name: 'Install in Teams' })).not.toBeInTheDocument()

    const appId = '0cd0e1e6-adf7-40f4-952f-79006d320a05'
    const tenantId = '18517e81-9d09-4c73-88f3-e84a6c90c3d9'
    fireEvent.change(screen.getByLabelText(/^CLIENT_ID/), { target: { value: appId } })
    expect(screen.queryByRole('link', { name: 'Install in Teams' })).not.toBeInTheDocument()

    fireEvent.change(screen.getByLabelText(/^TENANT_ID/), { target: { value: tenantId } })

    const link = screen.getByRole('link', { name: 'Install in Teams' })
    expect(link).toHaveAttribute(
      'href',
      `https://teams.microsoft.com/l/app/${appId}?installAppPackage=true&appTenantId=${tenantId}`
    )
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', expect.stringContaining('noopener'))
  })

  it('keeps the package fallback collapsed, so it does not read as a step of its own', async () => {
    vi.stubEnv('NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL', 'https://webhook.example.com')
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )

    await fillStep1AndContinue()
    selectProvider('Microsoft Teams')
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Evenfire Bot' } })
    const appId = '0cd0e1e6-adf7-40f4-952f-79006d320a05'
    fireEvent.change(screen.getByLabelText(/^CLIENT_ID/), { target: { value: appId } })
    fireEvent.change(screen.getByLabelText(/^TENANT_ID/), {
      target: { value: '18517e81-9d09-4c73-88f3-e84a6c90c3d9' },
    })

    // Downloading a package is a recovery path for Teams' catalog lag, not
    // something every operator does. Rendered as a sibling of the install link it
    // reads as a required step and sends people to hand-upload an app the link
    // would have installed. It stays inside a closed disclosure.
    const command = screen.getByText(`teams app package download ${appId}`)
    const disclosure = command.closest('details')
    expect(disclosure).not.toBeNull()
    expect(disclosure).not.toHaveAttribute('open')
    expect(
      within(disclosure as HTMLElement).getByText('Install now by uploading the package')
    ).toBeInTheDocument()
  })

  it('warns about the catalog wait up front, outside the collapsed fallback', async () => {
    vi.stubEnv('NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL', 'https://webhook.example.com')
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )

    await fillStep1AndContinue()
    selectProvider('Microsoft Teams')
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Evenfire Bot' } })
    fireEvent.change(screen.getByLabelText(/^CLIENT_ID/), {
      target: { value: '0cd0e1e6-adf7-40f4-952f-79006d320a05' },
    })
    fireEvent.change(screen.getByLabelText(/^TENANT_ID/), {
      target: { value: '18517e81-9d09-4c73-88f3-e84a6c90c3d9' },
    })

    // Teams publishes to its catalog on its own schedule, so the link routinely
    // 404s for the first few minutes. Stated only inside the collapsed fallback,
    // this reaches the operator AFTER they have read "app cannot be found" as a
    // broken setup and started debugging the wrong thing. It has to be visible
    // before the click, so it must not sit inside the disclosure.
    const note = screen.getByText(/not in the Teams catalog yet/)
    expect(note.closest('details')).toBeNull()
  })
})

it('starts creation with the provider selected from the channel list tab', async () => {
  mockSearchParams.set('provider', 'slack')
  render(
    <ToastProvider>
      <CreateCommunicationChannelPage />
    </ToastProvider>
  )
  await fillStep1AndContinue()
  expect(screen.getByRole('button', { name: 'Communication channel provider' })).toHaveTextContent(
    'Slack'
  )
  expect(screen.getByLabelText('Slack Bot User OAuth Token')).toBeInTheDocument()
  expect(screen.queryByLabelText('Telegram bot token')).not.toBeInTheDocument()
})

it('keeps access in step three and preserves provider credentials when going back', async () => {
  render(
    <ToastProvider>
      <CreateCommunicationChannelPage />
    </ToastProvider>
  )
  await fillStep1AndContinue()
  expect(screen.queryByRole('tab', { name: /Members/ })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Create channel' })).not.toBeInTheDocument()
  selectTelegramAndToken()
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
  expect(await screen.findByRole('heading', { name: 'Communication access' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Create channel' })).toBeInTheDocument()
  expect(
    screen.queryByRole('button', { name: 'Communication channel provider' })
  ).not.toBeInTheDocument()
  expect(api.apiSend).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Back' }))
  expect(screen.getByLabelText('Telegram bot token')).toHaveValue('123456789:ABCDEF')
  await submitFromProviderStep()
  await waitFor(() => expect(api.apiSend).toHaveBeenCalled())
})

/**
 * S11 (R44, X19): a new Slack channel starts with "reply in thread" on and
 * sends no `replyOnlyWhenMentioned`. The page shows the mention rule instead of
 * a reply behavior control, and no reply-to-all warning.
 */
describe('CreateCommunicationChannelPage — new Slack channel settings', () => {
  const WORKSPACE_SENTENCE = 'The workspace is detected when a user verifies a Slack conversation.'

  it('keeps the operator choice when threads are turned off before create', async () => {
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )
    await fillStep1AndContinue()
    selectProvider('Slack')
    fireEvent.click(screen.getByRole('button', { name: 'Slack reply location' }))
    fireEvent.click(screen.getByRole('option', { name: 'In the conversation' }))
    fireEvent.change(screen.getByPlaceholderText('Your Slack App'), {
      target: { value: 'Support Bot' },
    })
    fireEvent.change(screen.getByLabelText('Slack Signing Secret'), {
      target: { value: 'fake-signing-secret' },
    })
    fireEvent.change(screen.getByLabelText('Slack Bot User OAuth Token'), {
      target: { value: 'xoxb-fake-test-token' },
    })
    await submitFromProviderStep()

    await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1))
    const body = vi.mocked(api.apiSend).mock.calls[0][2] as {
      spec: { slackSettings?: Record<string, unknown> }
    }
    expect(body.spec.slackSettings).toEqual({ botHandle: 'Support Bot', replyInThreads: false })
  })

  it('creates a Slack channel with threads on and no reply option', async () => {
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )
    await fillStep1AndContinue()
    selectProvider('Slack')

    expect(screen.getByRole('button', { name: 'Slack reply location' })).toHaveTextContent(
      'In threads'
    )
    expect(screen.queryByRole('button', { name: 'Slack reply behavior' })).not.toBeInTheDocument()
    expect(screen.getByTestId('slack-mention-rule')).toHaveTextContent(
      'In a thread this app follows alone, a follow-up that names no other bot is answered without a mention.'
    )

    fireEvent.change(screen.getByPlaceholderText('Your Slack App'), {
      target: { value: 'Support Bot' },
    })
    // A bot handle once made a reply-to-all channel warn; no copy of that warning remains.
    expect(screen.queryByText(/replies to every message/i)).not.toBeInTheDocument()
    expect(
      screen.getByText(
        'Install your Slack app in the workspace, then paste the Signing Secret and Bot User OAuth token. ' +
          'The workspace is detected when a user verifies a Slack conversation.'
      )
    ).toBeInTheDocument()
    expect(screen.getByText(WORKSPACE_SENTENCE, { exact: false })).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Slack Signing Secret'), {
      target: { value: 'fake-signing-secret' },
    })
    fireEvent.change(screen.getByLabelText('Slack Bot User OAuth Token'), {
      target: { value: 'xoxb-fake-test-token' },
    })
    await submitFromProviderStep()

    await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1))
    expect(api.apiSend).toHaveBeenCalledTimes(1)
    const [method, path, body] = vi.mocked(api.apiSend).mock.calls[0] as [
      string,
      string,
      { spec: { slackSettings?: Record<string, unknown> } },
    ]
    expect(method).toBe('POST')
    expect(path).toBe('/api/v1/admin/communication-channels')
    // The exact object is the witness that the Slack settings were captured:
    // threads on, and no reply option key at all.
    expect(body.spec.slackSettings).toEqual({ botHandle: 'Support Bot', replyInThreads: true })
    expect(Object.keys(body.spec.slackSettings ?? {})).not.toContain('replyOnlyWhenMentioned')
  })

  it('pre-selects the agent from the ?host= query parameter', async () => {
    mockSearchParams.set('host', 'agent-a')

    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )

    await waitFor(() => {
      expect(screen.queryByText('Loading agents...')).not.toBeInTheDocument()
    })

    fireEvent.change(screen.getByPlaceholderText(/channel-name/i), {
      target: { value: 'preselected-channel' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))

    await screen.findByRole('button', { name: 'Communication channel provider' })
    selectTelegramAndToken()
    await submitFromProviderStep()

    await waitFor(() =>
      expect(api.apiSend).toHaveBeenCalledWith(
        'POST',
        '/api/v1/admin/communication-channels',
        expect.objectContaining({ spec: expect.objectContaining({ hostRef: 'agent-a' }) })
      )
    )
  })
})

describe('CreateCommunicationChannelPage — who can talk to the agent', () => {
  const EVERYONE = 'Everyone in Evenfire'
  const SELECTED = 'Only selected members and teams'
  const CONFIRM = 'Create and give access'

  type CreateBody = {
    spec: { hostRef: string; access: { mode: string; users: string[]; teams: string[] } }
    accessChange: Record<string, unknown>
  }

  function person(id: string) {
    return { id, email: `${id}@example.com`, name: null, displayName: `Person ${id}` }
  }
  function posts(): CreateBody[] {
    return vi.mocked(api.apiSend).mock.calls.map(call => call[2] as CreateBody)
  }
  function renderPage() {
    render(
      <ToastProvider>
        <CreateCommunicationChannelPage />
      </ToastProvider>
    )
  }
  function chooseAgent(name: string) {
    fireEvent.click(screen.getByRole('button', { name: /^agent\b/i }))
    fireEvent.click(screen.getByRole('option', { name }))
  }
  const createButton = () => screen.getByRole('button', { name: 'Create channel' })
  async function openAccessStep(fill: () => void = selectTelegramAndToken) {
    await fillStep1AndContinue()
    fill()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(createButton()).toBeEnabled())
  }
  function fillSlack() {
    selectProvider('Slack')
    fireEvent.change(screen.getByPlaceholderText('Your Slack App'), { target: { value: 'Bot' } })
    fireEvent.change(screen.getByLabelText('Slack Signing Secret'), {
      target: { value: 'fake-signing-secret' },
    })
    fireEvent.change(screen.getByLabelText('Slack Bot User OAuth Token'), {
      target: { value: 'xoxb-fake-test-token' },
    })
  }
  function fillTeams() {
    selectProvider('Microsoft Teams')
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Bot' } })
    fireEvent.change(screen.getByLabelText(/^CLIENT_ID/), {
      target: { value: '7e9cdb6c-87e8-4b1e-b291-76f7b8bdbe82' },
    })
    fireEvent.change(screen.getByLabelText(/^TENANT_ID/), {
      target: { value: '21e08d37-8d53-4144-87cb-557b8298aed3' },
    })
    fireEvent.change(screen.getByLabelText('CLIENT_SECRET'), { target: { value: 'fake-secret' } })
  }

  it.each([
    [
      'Slack',
      fillSlack,
      'once their Slack account is linked. The Slack app needs the users:read.email permission.',
    ],
    ['Teams', fillTeams, 'once their Teams account is linked.'],
    ['Telegram', selectTelegramAndToken, 'after linking their Telegram account with a code.'],
  ])(
    'opens a new %s channel to everyone by default, after a confirmation',
    async (_name, fill, linked) => {
      renderPage()
      await openAccessStep(fill)
      expect(screen.getByRole('radio', { name: EVERYONE })).toBeChecked()
      expect(screen.getByRole('radio', { name: EVERYONE })).toHaveAccessibleDescription(
        `Every active Evenfire member gets access to this agent when you create the channel, and can talk to it here ${linked}`
      )
      expect(
        screen.getByText(
          /^Creating this channel gives the agent agent-a to every active Evenfire member and to members who join later, except guests who sign in without an invitation\./
        )
      ).toHaveClass('cu-banner--warning')

      vi.mocked(api.getAgentUsers).mockClear()
      fireEvent.click(createButton())
      const dialog = await screen.findByRole('alertdialog', { name: 'Give agent-a to everyone?' })
      // The count was asked for at the press, and nothing was sent before the answer.
      expect(api.getAgentUsers).toHaveBeenCalledWith('agent-a')
      expect(api.apiSend).not.toHaveBeenCalled()

      fireEvent.click(within(dialog).getByRole('button', { name: CONFIRM }))
      await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1))
      expect(posts()).toHaveLength(1)
      expect(posts()[0]).toMatchObject({
        spec: { hostRef: 'agent-a', access: { mode: 'workspace', users: [], teams: [] } },
        accessChange: {},
      })
    }
  )

  it.each([
    [
      'some members',
      2,
      [],
      '2 members who do not have the agent agent-a will get it now, and members who join later will get it too, except guests who sign in without an invitation. They get the agent in Desktop, its MCP tools and its files. Members who join later include anyone that a team Leader or Inviter invites; no operator approves those invitations.',
    ],
    [
      'one member',
      1,
      [],
      '1 member who does not have the agent agent-a will get it now, and members who join later will get it too, except guests who sign in without an invitation. They get the agent in Desktop, its MCP tools and its files. Members who join later include anyone that a team Leader or Inviter invites; no operator approves those invitations.',
    ],
    [
      'one member, an agent with teams',
      1,
      [{ id: 'team-a', name: 'Team A' }],
      '1 member who does not have the agent personally will get it now, and members who join later will get it too, except guests who sign in without an invitation. They get the agent in Desktop, its MCP tools and its files. Members who join later include anyone that a team Leader or Inviter invites; no operator approves those invitations.',
    ],
    [
      'an agent with teams',
      2,
      [{ id: 'team-a', name: 'Team A' }],
      '2 members who do not have the agent personally will get it now, and members who join later will get it too, except guests who sign in without an invitation. They get the agent in Desktop, its MCP tools and its files. Members who join later include anyone that a team Leader or Inviter invites; no operator approves those invitations.',
    ],
    [
      'nobody left',
      0,
      [],
      'Every active member already has the agent agent-a. Members who join later will get it too, except guests who sign in without an invitation. Members who join later include anyone that a team Leader or Inviter invites; no operator approves those invitations.',
    ],
  ])('says who will get the agent: %s', async (_label, count, teams, text) => {
    vi.mocked(api.getAgentUsers).mockResolvedValue({ items: [], activeMembersWithoutAgent: count })
    vi.mocked(api.getAgentTeams).mockResolvedValue({ items: teams })
    renderPage()
    await openAccessStep()
    fireEvent.click(createButton())
    expect(await screen.findByRole('alertdialog')).toHaveAccessibleDescription(text)
  })

  it('sends nothing when the confirmation is cancelled, and keeps the form', async () => {
    renderPage()
    await openAccessStep()
    fireEvent.click(createButton())
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(createButton()).toBeEnabled())
    expect(createButton()).toHaveFocus()
    expect(api.apiSend).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByLabelText('Telegram bot token')).toHaveValue('123456789:ABCDEF')

    await submitFromProviderStep()
    await waitFor(() => expect(posts()).toHaveLength(1))
  })

  it.each([
    ['fails', () => vi.mocked(api.getAgentUsers).mockRejectedValueOnce(new Error('no count'))],
    [
      'is missing from an older server',
      () => vi.mocked(api.getAgentUsers).mockResolvedValueOnce({ items: [person('u1')] }),
    ],
  ])('does not open the channel when the count %s; list mode works', async (_label, breakCount) => {
    vi.mocked(api.getAgentUsers).mockResolvedValue({ items: [person('u1')] })
    renderPage()
    await openAccessStep()
    breakCount()
    fireEvent.click(createButton())
    expect(
      await screen.findByText('Could not load how many members would get this agent. Try again.')
    ).toBeVisible()
    expect(within(screen.getByRole('alert')).getByText('The channel was not saved')).toBeVisible()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(api.apiSend).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('radio', { name: SELECTED }))
    await waitFor(() => expect(createButton()).toBeEnabled())
    fireEvent.click(createButton())
    await waitFor(() => expect(posts()).toHaveLength(1))
    expect(posts()[0]).toMatchObject({
      spec: { access: { mode: 'members', users: ['u1'], teams: [] } },
      accessChange: {},
    })
  })

  it('says that the holders could not be loaded until a load succeeds', async () => {
    const failed = 'Could not load who has the agent agent-a.'
    vi.mocked(api.getAgentUsers).mockRejectedValue(new Error('500 Internal Server Error'))
    renderPage()
    await openAccessStep()
    expect(screen.getByRole('alert')).toHaveTextContent(failed)

    // The question before creating reads the holders too, and fails as well.
    fireEvent.click(createButton())
    expect(await screen.findByText(/^Could not load how many members/)).toBeVisible()
    expect(screen.getByText(failed)).toBeVisible()
    expect(screen.queryByText(/500 Internal Server Error/)).not.toBeInTheDocument()

    // The advice: opening the step again loads again, whether or not it works.
    const reopenStep = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Back' }))
      expect(screen.queryByText(failed)).not.toBeInTheDocument()
      vi.mocked(api.getAgentUsers).mockClear()
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    }
    await waitFor(() => expect(screen.getByRole('button', { name: 'Back' })).toBeEnabled())
    reopenStep()
    await waitFor(() =>
      expect(api.getAgentUsers).toHaveBeenCalledWith('agent-a', expect.anything())
    )
    expect(await screen.findByText(failed)).toBeVisible()

    vi.mocked(api.getAgentUsers).mockResolvedValue({ items: [], activeMembersWithoutAgent: 2 })
    reopenStep()
    await waitFor(() => expect(createButton()).toBeEnabled())
    expect(api.getAgentUsers).toHaveBeenCalledWith('agent-a', expect.anything())
    expect(screen.queryByText(failed)).not.toBeInTheDocument()
    expect(posts()).toHaveLength(0)
  })

  it('drops the failed load of the holders once the question could read them', async () => {
    const failed = /^Could not load who has the agent agent-a\./
    vi.mocked(api.getAgentUsers).mockRejectedValue(new Error('500 Internal Server Error'))
    renderPage()
    await openAccessStep()
    expect(screen.getByRole('alert')).toHaveTextContent(failed)

    vi.mocked(api.getAgentUsers).mockResolvedValue({ items: [], activeMembersWithoutAgent: 2 })
    fireEvent.click(createButton())
    fireEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' })
    )
    await waitFor(() => expect(screen.queryByText(failed)).not.toBeInTheDocument())
    expect(createButton()).toHaveFocus()
    expect(posts()).toHaveLength(0)
  })

  it('does not create the channel with Enter in the search of members', async () => {
    const user = userEvent.setup()
    vi.mocked(api.getAgentUsers).mockResolvedValue({ items: [person('u1')] })
    renderPage()
    await openAccessStep()
    await user.click(screen.getByRole('radio', { name: SELECTED }))
    await waitFor(() => expect(createButton()).toBeEnabled())
    await user.type(screen.getByRole('textbox', { name: 'Search members...' }), 'u1{Enter}')
    expect(posts()).toHaveLength(0)

    await user.click(createButton())
    await waitFor(() => expect(posts()).toHaveLength(1))
  })

  it('disables the form from the press and sends what it held then, once', async () => {
    renderPage()
    await openAccessStep()
    let answerCount!: (value: { items: []; activeMembersWithoutAgent: number }) => void
    vi.mocked(api.getAgentUsers).mockClear()
    vi.mocked(api.getAgentUsers).mockImplementationOnce(
      () => new Promise(resolve => (answerCount = resolve))
    )
    fireEvent.click(createButton())
    const pending = await screen.findByRole('button', { name: 'Creating...' })
    expect(pending).toBeDisabled()
    expect(screen.getByRole('radio', { name: SELECTED })).toBeDisabled()
    fireEvent.submit(pending.closest('form')!)
    expect(api.getAgentUsers).toHaveBeenCalledTimes(1)

    answerCount({ items: [], activeMembersWithoutAgent: 4 })
    fireEvent.click(await screen.findByRole('button', { name: CONFIRM }))
    await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1))
    expect(posts()).toHaveLength(1)
    expect(posts()[0].spec.access.mode).toBe('workspace')
  })

  it('reports the number of members the server granted, not the counted one', async () => {
    vi.mocked(api.apiSend).mockResolvedValue({
      accessChangeApplied: true,
      grantedEveryone: { agent: 'agent-a', users: 7 },
    })
    renderPage()
    await openAccessStep()
    fireEvent.click(createButton())
    expect(await screen.findByRole('alertdialog')).toHaveAccessibleDescription(/^2 members/)
    fireEvent.click(screen.getByRole('button', { name: CONFIRM }))
    await waitFor(() =>
      expect(
        screen.getByText('Communication channel created. 7 members got the agent agent-a.')
      ).toBeInTheDocument()
    )
  })

  it('sends the list with the people it gives the agent to', async () => {
    vi.mocked(api.getAgentUsers).mockResolvedValue({ items: [person('u1')] })
    vi.mocked(api.getAdminUsers).mockResolvedValue({
      items: [{ ...person('u2'), picture: null, activeTeamCount: 0 }],
    })
    renderPage()
    await openAccessStep()
    fireEvent.click(screen.getByRole('radio', { name: SELECTED }))
    fireEvent.click(await screen.findByRole('option', { name: 'Person u2' }))
    fireEvent.click(createButton())
    await waitFor(() => expect(posts()).toHaveLength(1))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(posts()[0]).toMatchObject({
      spec: { access: { mode: 'members', users: ['u1', 'u2'], teams: [] } },
      accessChange: { grantUsers: ['u2'], grantTeams: [] },
    })
  })

  it('starts the list again for another agent', async () => {
    vi.mocked(api.apiGet).mockResolvedValue({
      items: [{ metadata: { name: 'agent-a' } }, { metadata: { name: 'agent-b' } }],
    })
    vi.mocked(api.getAgentUsers).mockImplementation(async agent => ({
      items: [person(agent === 'agent-a' ? 'a1' : 'b1')],
    }))
    renderPage()
    await openAccessStep()
    fireEvent.click(screen.getByRole('radio', { name: SELECTED }))
    expect(await screen.findByRole('button', { name: 'Remove Person a1' })).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: /Name and assign/ }))
    chooseAgent('agent-b')
    fireEvent.click(screen.getByRole('button', { name: /Members and teams/ }))
    expect(createButton()).toBeDisabled()
    expect(await screen.findByText(/^Everyone who has the agent is selected/)).toBeVisible()
    fireEvent.click(createButton())
    await waitFor(() => expect(posts()).toHaveLength(1))
    expect(posts()[0].spec).toMatchObject({ hostRef: 'agent-b', access: { users: ['b1'] } })
  })

  it.each([
    ['open', { mode: 'workspace', users: ['old'], teams: [] }],
    ['list', { users: ['u1', 'gone'], teams: ['team-a'] }],
  ])('copies the mode of an %s channel', async (kind, sourceAccess) => {
    mockSearchParams.set('copyFrom', 'source-channel')
    mockSearchParams.set('provider', 'telegram')
    vi.mocked(api.apiGet).mockImplementation(async path =>
      path === '/api/v1/admin/communication-channels/source-channel'
        ? {
            metadata: { name: 'source-channel' },
            spec: { hostRef: 'agent-a', access: sourceAccess },
          }
        : { items: [{ metadata: { name: 'agent-a' } }] }
    )
    vi.mocked(api.getAgentUsers).mockResolvedValue({
      items: [person('u1')],
      activeMembersWithoutAgent: 1,
    })
    renderPage()
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /^agent\b/i })).toHaveTextContent('agent-a')
    )
    fireEvent.change(screen.getByPlaceholderText(/channel-name/i), { target: { value: 'copy' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    selectTelegramAndToken()
    await submitFromProviderStep({ everyone: kind === 'open' })
    await waitFor(() => expect(posts()).toHaveLength(1))
    expect(posts()[0]).toMatchObject({
      spec: {
        access:
          kind === 'open'
            ? { mode: 'workspace', users: [], teams: [] }
            : { mode: 'members', users: ['u1', 'gone'], teams: ['team-a'] },
      },
      accessChange: {},
    })
  })

  it('looks for the copy source in the list when its own read answers 404', async () => {
    mockSearchParams.set('copyFrom', 'source-channel')
    mockSearchParams.set('provider', 'telegram')
    const { apiGet: realApiGet } =
      await vi.importActual<typeof import('../../lib/api')>('../../lib/api')
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              error: 'communicationchannels/source-channel not found in namespace channels',
              correlationId: 'c1',
            }),
            { status: 404, statusText: 'Not Found' }
          )
      )
    )
    vi.mocked(api.apiGet).mockImplementation(async path =>
      path === '/api/v1/admin/communication-channels/source-channel'
        ? realApiGet(path)
        : { items: [] }
    )
    try {
      renderPage()
      expect(
        await screen.findByText('Communication channel source-channel was not found.')
      ).toBeVisible()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('shows a refused read of the copy source instead of searching the list', async () => {
    mockSearchParams.set('copyFrom', 'source-channel')
    mockSearchParams.set('provider', 'telegram')
    const { apiGet: realApiGet } =
      await vi.importActual<typeof import('../../lib/api')>('../../lib/api')
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              error: 'communicationchannels.clerum.io "source-channel" is forbidden',
              correlationId: 'c1',
            }),
            { status: 403, statusText: 'Forbidden' }
          )
      )
    )
    vi.mocked(api.apiGet).mockImplementation(async path =>
      path === '/api/v1/admin/communication-channels/source-channel'
        ? realApiGet(path)
        : { items: [] }
    )
    try {
      renderPage()
      expect(await screen.findByText('403 Forbidden')).toBeVisible()
      expect(api.apiGet).not.toHaveBeenCalledWith('/api/v1/admin/communication-channels')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('never creates an email channel, also when a copy link names one', async () => {
    mockSearchParams.set('copyFrom', 'inbox')
    mockSearchParams.set('provider', 'email')
    renderPage()
    await openAccessStep()
    fireEvent.click(screen.getByRole('radio', { name: SELECTED }))
    await waitFor(() => expect(createButton()).toBeEnabled())
    fireEvent.click(createButton())
    await waitFor(() => expect(posts()).toHaveLength(1))
    expect(posts()[0].spec).toHaveProperty('telegramSettings')
    expect(posts()[0].spec).not.toHaveProperty('email')
  })

  it('warns when the server created the channel without processing the access', async () => {
    vi.mocked(api.apiSend).mockResolvedValue({})
    renderPage()
    await openAccessStep()
    fireEvent.click(screen.getByRole('radio', { name: SELECTED }))
    await waitFor(() => expect(createButton()).toBeEnabled())
    fireEvent.click(createButton())
    await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1))
    expect(
      screen.getByText(
        'The server saved the channel but did not process the access change. People you added may not have the agent. Reload the page and check.'
      )
    ).toBeVisible()
    expect(screen.queryByText('Communication channel created.')).not.toBeInTheDocument()
  })

  const MAY_BE_CREATED =
    'Check the External Channels list in another tab before you create it again. Do not leave or reload this page: that clears the form.'
  /** control-api's contract test gets the same answer from the route. */
  const nameTaken = (
    JSON.parse(
      readFileSync(
        resolve(__dirname, '../../../tests/contracts/control-ui-error-codes.json'),
        'utf8'
      )
    ) as { communicationChannel: Record<string, { status: number; body: Record<string, unknown> }> }
  ).communicationChannel.name_taken_by_secret!
  const apiError = (status: number, body: Record<string, unknown>) =>
    api.formatApiError(new Response(null, { status }), JSON.stringify(body))

  it.each([
    [
      'names the people and teams the server refused',
      () =>
        apiError(422, {
          error: 'access_subject_not_found',
          userIds: ['u1'],
          teamIds: ['team-x'],
        }),
      'The channel was not saved',
      'Person u1, team-x are no longer active or were deleted. Remove them from the list and save again.',
    ],
    [
      'names the only person the server refused',
      () => apiError(422, { error: 'access_subject_not_found', userIds: ['u1'], teamIds: [] }),
      'The channel was not saved',
      'Person u1 is no longer active or was deleted. Remove them from the list and save again.',
    ],
    [
      'names a channel name that is in use',
      () => apiError(nameTaken.status, { ...nameTaken.body, correlationId: 'c1' }),
      'The channel was not saved',
      'A channel named "my-channel" already exists. Choose another name in the Channel step.',
    ],
    [
      'does not claim a result after a server error',
      () => apiError(500, { error: 'Internal Server Error' }),
      'The channel may have been created',
      `500 - Internal Server Error. ${MAY_BE_CREATED}`,
    ],
    [
      'does not claim a result when no answer came',
      () => new Error(api.REQUEST_TIMED_OUT_MESSAGE),
      'The channel may have been created',
      `Request timed out. Check that Control API is reachable. ${MAY_BE_CREATED}`,
    ],
  ])('%s', async (_label, error, title, text) => {
    vi.mocked(api.getAgentUsers).mockResolvedValue({ items: [person('u1')] })
    vi.mocked(api.apiSend).mockRejectedValue(error())
    renderPage()
    await openAccessStep()
    fireEvent.click(screen.getByRole('radio', { name: SELECTED }))
    await waitFor(() => expect(createButton()).toBeEnabled())
    fireEvent.click(createButton())
    expect(await screen.findByText(text)).toBeVisible()
    expect(within(screen.getByRole('alert')).getByText(title)).toBeVisible()
    expect(posts()).toHaveLength(1)
    expect(mockPush).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Remove Person u1' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByLabelText('Telegram bot token')).toHaveValue('123456789:ABCDEF')
  })

  it.each([
    [
      'the missing permission',
      409,
      'slack_email_permission_required',
      'The channel was not saved: its Slack app does not have the users:read.email permission, so it cannot be set to "Everyone in Evenfire". Add the permission, reinstall the app and save the bot token again. In a workspace your company does not administer, choose "Only selected members and teams".',
      '"Everyone in Evenfire" needs a Slack app with the users:read.email permission. Add the permission, reinstall the app and save its bot token again. In a workspace your company does not administer, choose "Only selected members and teams".',
    ],
    [
      'a bot token Slack does not accept',
      400,
      'slack_bot_token_rejected',
      "Slack rejected this channel's bot token: token_revoked.",
      "Slack rejected this channel's bot token: token_revoked. Enter a valid bot token in the Provider step and save again.",
    ],
    [
      'a permission check without an answer',
      503,
      'slack_email_permission_check_unavailable',
      'control-api could not check that the Slack app of this channel has the users:read.email permission: Slack gave no usable answer, or control-api could not read the credentials Secret of this channel. This request saved nothing. Try again.',
      "Evenfire could not check whether this channel's Slack app has the users:read.email permission. Try again in a moment.",
    ],
  ])('says why a create was refused for %s', async (_case, status, code, error, text) => {
    vi.mocked(api.apiSend).mockRejectedValue(apiError(status, { code, error }))
    renderPage()
    await openAccessStep(fillSlack)
    fireEvent.click(createButton())
    fireEvent.click(await screen.findByRole('button', { name: CONFIRM }))
    // The whole text: nothing about a channel that may have been created.
    expect(await screen.findByText(text)).toBeVisible()
    expect(within(screen.getByRole('alert')).getByText('The channel was not saved')).toBeVisible()
    expect(posts()).toHaveLength(1)
    expect(mockPush).not.toHaveBeenCalled()
    expect(screen.getByRole('radio', { name: EVERYONE })).toBeEnabled()
  })
})
