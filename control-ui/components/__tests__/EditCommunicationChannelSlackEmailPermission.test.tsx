import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ToastProvider } from '@components/Toast'
import EditCommunicationChannelPage from '../../app/communication-channels/[name]/edit/page'
import * as api from '../../lib/api'
import { CommunicationChannelsTable } from '../CommunicationChannelsTable'

/**
 * The Slack email permission notice on the channel edit page
 * and the copy about the conversations of each provider tab.
 */

const navigation = vi.hoisted(() => ({
  params: { name: 'slack-channel' },
  push: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useParams: () => navigation.params,
  useRouter: () => ({ push: navigation.push }),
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
    apiGet: vi.fn(),
    apiSend: vi.fn().mockResolvedValue({}),
    getAgentTeams: vi.fn().mockResolvedValue({ items: [] }),
    getAgentUsers: vi.fn().mockResolvedValue({ items: [] }),
  }
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  navigation.params = { name: 'slack-channel' }
})

/** Written out rather than imported: the link and the copy are the feature. */
const RUNBOOK_URL =
  'https://github.com/evenfire-ai/evenfire/blob/main/docs/how-to/connect-slack.md#turn-on-email-linking'
const SLACK_CONVERSATIONS_TEXT =
  'Slack conversations are not listed: they do not decide who can use this channel. To stop a person, take away their access to the channel or its agent. Revoke (or Remove, when the account has no conversation), in the Linked accounts tab of their page under Users & Teams, unlinks their Slack account and keeps the person out of every channel of that workspace until an administrator lets them in again.'
const TELEGRAM_SUBTITLE =
  "Chats where someone confirmed a code. Apart from link codes, the bot reads no other chat. Deleting one does not unlink anyone or take away their access: do that in the channel's access, or with Revoke in the person's Linked accounts tab."
const TEAMS_SUBTITLE =
  "Conversations where someone confirmed a code. Deleting one does not stop the people in it, unlink anyone or take away their access: do that in the channel's access, or with Revoke (or Remove, when the account has no conversation) in the person's Linked accounts tab."
const TELEGRAM_DELETE_MESSAGE =
  'Delete this Telegram conversation? The bot stops answering everyone in that chat, and approvals in it are refused, until someone confirms a new code there. No one is unlinked and no one loses access to the channel.'
const TEAMS_DELETE_MESSAGE =
  'Delete this Teams conversation? Its reply setting and its stored address are removed, and a notice may not reach it until someone writes there again. No one is unlinked and no one loses access to the channel.'

/** The paragraph whose whole text is `text`, bold words included. */
function paragraph(text: string): HTMLElement {
  return screen.getByText(
    (_content, element) => element?.tagName === 'P' && element.textContent === text
  )
}

type ChannelSpec = Record<string, unknown>

const SLACK_CONVERSATION = {
  channelId: 'C1',
  workspaceId: 'T1',
  userIds: ['U1'],
  title: 'Slack General',
}
const TEAMS_CONVERSATION = {
  channelId: '19:channel@thread.tacv2',
  tenantId: '21e08d37-8d53-4144-87cb-557b8298aed3',
  conversationType: 'channel',
  title: 'Teams General',
  confirmedAt: '2026-07-10T12:00:00Z',
}
const SLACK_SPEC: ChannelSpec = {
  credentialsSecretRef: { name: 'cc-slack-channel-credentials' },
  slackSettings: { botHandle: 'Evenfire', replyOnlyWhenMentioned: true },
  slack: [SLACK_CONVERSATION],
}
const ALL_PROVIDERS_SPEC: ChannelSpec = {
  ...SLACK_SPEC,
  telegramSettings: { botHandle: '@ops_bot', replyOnlyWhenMentioned: true },
  telegram: [{ channelId: 'chat-1', chatType: 'private', title: 'Telegram General' }],
  teamsSettings: { appName: 'evenfire', appId: '', tenantId: '' },
  teams: [TEAMS_CONVERSATION],
}

const permissionPath = (name: string) =>
  `/api/v1/admin/communication-channels/${name}/slack-email-permission`

type MockedChannel = { spec: ChannelSpec; permission: unknown }

/**
 * Mocks the page's reads for every channel in `channels`, keyed by name. `permission` is what that
 * channel's email-permission read answers: a body, an Error the request rejects with, or a promise
 * that keeps the read pending until the test settles it.
 */
function mockChannels(channels: Record<string, MockedChannel>) {
  vi.mocked(api.apiGet).mockImplementation(async path => {
    if (path === '/api/v1/admin/hosts') return { items: [{ metadata: { name: 'agent-a' } }] }
    for (const [name, { spec, permission }] of Object.entries(channels)) {
      if (path === `/api/v1/admin/communication-channels/${name}`) {
        return {
          item: {
            metadata: { name, namespace: 'channels' },
            spec: { access: { users: [], teams: [] }, hostRef: 'agent-a', ...spec },
          },
        }
      }
      if (path === `/api/v1/admin/communication-channels/${name}/credentials`) {
        return { name, keys: [] }
      }
      if (path === permissionPath(name)) {
        if (permission instanceof Error) throw permission
        return permission
      }
    }
    throw new Error(`unexpected read ${path}`)
  })
}

/** Opens the page on `name`, the only channel its reads know. */
function mockChannel(name: string, spec: ChannelSpec, permission: unknown) {
  navigation.params = { name }
  mockChannels({ [name]: { spec, permission } })
}

/** A permission read the test settles itself, after the page has moved on to another channel. */
function deferredPermission() {
  let resolve!: (body: unknown) => void
  let reject!: (error: Error) => void
  const promise = new Promise<unknown>((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })
  return { promise, resolve, reject }
}

/** Settles a pending read and waits until the page has handled it. */
async function settleRead(settle: () => void) {
  await act(async () => {
    settle()
    await new Promise(done => setTimeout(done, 0))
  })
}

function readsOf(path: string): number {
  return vi.mocked(api.apiGet).mock.calls.filter(([called]) => called === path).length
}

function pageTree() {
  return (
    <ToastProvider>
      <EditCommunicationChannelPage />
    </ToastProvider>
  )
}

/** Renders the page on its Provider step; `navigate` moves the mounted page to another channel. */
async function renderLoadedPage() {
  const { rerender } = render(pageTree())
  fireEvent.click(await screen.findByRole('button', { name: /Provider/ }))
  return {
    navigate(name: string) {
      navigation.params = { name }
      rerender(pageTree())
    },
  }
}

function selectProvider(name: string) {
  fireEvent.click(screen.getByRole('button', { name: 'Communication channel provider' }))
  fireEvent.click(screen.getByRole('option', { name }))
}

const OFF = 'Email linking is off'
const UNCHECKED = 'Email linking could not be checked'

/** The whole notice with that title: the live region around it. */
function noticeOf(title: HTMLElement): HTMLElement {
  const notice = title.closest<HTMLElement>('[role="status"]')
  if (!notice) throw new Error(`"${title.textContent}" is not inside a role="status" element`)
  return notice
}

describe('Slack email permission on the channel edit page', () => {
  it('missing: a warning that names users:read.email and links the email-linking runbook', async () => {
    mockChannel('slack-channel', SLACK_SPEC, { state: 'missing' })
    await renderLoadedPage()

    const notice = noticeOf(await screen.findByText(OFF))
    expect(notice).toHaveClass('cu-warning-card')
    expect(notice).toHaveTextContent(/does not have the users:read\.email permission/)
    expect(notice).toHaveTextContent('People already linked keep working')
    expect(notice).toHaveTextContent('cannot be opened to "Everyone in Evenfire"')
    expect(notice).toHaveTextContent('A channel that is already open stays open.')
    expect(notice).toHaveTextContent(
      'In a workspace your company does not administer, leave it off'
    )
    expect(within(notice).getByRole('link', { name: 'Turn on email linking' })).toHaveAttribute(
      'href',
      RUNBOOK_URL
    )
    // The channel works without the permission, so this is not an error.
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText(UNCHECKED)).not.toBeInTheDocument()
    // One email-permission read per page load, to the edit page's admin path.
    expect(readsOf(permissionPath('slack-channel'))).toBe(1)
  })

  it('unknown: "could not be checked", and no error', async () => {
    mockChannel('slack-channel', SLACK_SPEC, { state: 'unknown' })
    await renderLoadedPage()

    expect(noticeOf(await screen.findByText(UNCHECKED))).toHaveTextContent(
      'Check that the bot token is saved and that Slack is reachable.'
    )
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Turn on email linking' })).not.toBeInTheDocument()
    expect(readsOf(permissionPath('slack-channel'))).toBe(1)
  })

  it('granted: nothing is shown', async () => {
    mockChannel('slack-channel', SLACK_SPEC, { state: 'granted' })
    await renderLoadedPage()

    // Witness: the page loaded and the read was answered.
    expect(await screen.findByLabelText(/Slack App Name/)).toHaveValue('Evenfire')
    await waitFor(() => expect(readsOf(permissionPath('slack-channel'))).toBe(1))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText(/users:read\.email/)).not.toBeInTheDocument()
    expect(screen.queryByText(UNCHECKED)).not.toBeInTheDocument()
  })

  it('a failed read is shown as "could not be checked" without the raw error, never as granted', async () => {
    mockChannel('slack-channel', SLACK_SPEC, new Error('Request failed with 502'))
    await renderLoadedPage()

    expect(await screen.findByText(UNCHECKED)).toBeInTheDocument()
    expect(screen.queryByText(/502/)).not.toBeInTheDocument()
    expect(readsOf(permissionPath('slack-channel'))).toBe(1)
  })

  it('a body without a valid state is shown as "could not be checked", never as granted', async () => {
    mockChannel('slack-channel', SLACK_SPEC, { state: 'yes' })
    await renderLoadedPage()

    expect(await screen.findByText(UNCHECKED)).toBeInTheDocument()
  })

  it('Retry asks again, keeps the focus and shows the new answer', async () => {
    mockChannel('slack-channel', SLACK_SPEC, { state: 'unknown' })
    await renderLoadedPage()
    const notice = noticeOf(await screen.findByText(UNCHECKED))
    const second = deferredPermission()
    mockChannel('slack-channel', SLACK_SPEC, second.promise)

    const button = within(notice).getByRole('button', { name: 'Retry' })
    button.focus()
    fireEvent.click(button)

    // The notice stays while the new check runs, and the check is sent once. A
    // button with `disabled` would lose the focus.
    expect(button).toHaveTextContent('Checking...')
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(button).toBeEnabled()
    expect(button).toHaveFocus()
    fireEvent.click(button)
    expect(readsOf(permissionPath('slack-channel'))).toBe(2)
    await settleRead(() => second.resolve({ state: 'missing' }))
    expect(screen.getByText(OFF)).toBeInTheDocument()
    expect(screen.queryByText(UNCHECKED)).not.toBeInTheDocument()
    // The page itself was not loaded again.
    expect(readsOf('/api/v1/admin/communication-channels/slack-channel')).toBe(1)
  })

  it('saving with missing is not blocked: the PUT is sent', async () => {
    mockChannel('slack-channel', SLACK_SPEC, { state: 'missing' })
    await renderLoadedPage()
    expect(await screen.findByText(OFF)).toBeInTheDocument()

    selectProvider('Slack')
    fireEvent.change(screen.getByLabelText(/Slack App Name/), { target: { value: 'Ops Bot' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(navigation.push).toHaveBeenCalled())
    const puts = vi
      .mocked(api.apiSend)
      .mock.calls.filter(
        ([method, path]) =>
          method === 'PUT' && path === '/api/v1/admin/communication-channels/slack-channel'
      )
    expect(puts).toHaveLength(1)
    // Still one read: the save's own re-reads do not repeat the email-permission read.
    expect(readsOf(permissionPath('slack-channel'))).toBe(1)
  })

  it('reads the permission once per load: draft edits, steps and tabs do not repeat it', async () => {
    mockChannel('slack-channel', ALL_PROVIDERS_SPEC, { state: 'missing' })
    await renderLoadedPage()
    expect(await screen.findByText(OFF)).toBeInTheDocument()

    selectProvider('Microsoft Teams')
    selectProvider('Slack')
    fireEvent.change(screen.getByLabelText(/Slack App Name/), { target: { value: 'Ops Bot' } })
    fireEvent.click(screen.getByRole('button', { name: /Access/ }))

    expect(readsOf(permissionPath('slack-channel'))).toBe(1)
    // The answer stays on screen through all of that.
    expect(screen.getByText(OFF)).toBeInTheDocument()
  })

  it('a channel that is not Slack is not read', async () => {
    mockChannel(
      'telegram-channel',
      { telegramSettings: { botHandle: '@ops_bot', replyOnlyWhenMentioned: true } },
      { state: 'missing' }
    )
    await renderLoadedPage()

    // Witness: the page loaded its channel.
    expect(await screen.findByLabelText(/Telegram bot handle/)).toHaveValue('@ops_bot')
    expect(readsOf('/api/v1/admin/communication-channels/telegram-channel')).toBe(1)
    expect(readsOf(permissionPath('telegram-channel'))).toBe(0)
    expect(screen.queryByText(/users:read\.email/)).not.toBeInTheDocument()
  })
})

describe('an email-permission answer that arrives after the page moved to another channel', () => {
  /** Only the second Slack channel has this App Name, so the field shows that it loaded. */
  const SECOND_SLACK_SPEC: ChannelSpec = {
    ...SLACK_SPEC,
    slackSettings: { botHandle: 'Slack Support', replyOnlyWhenMentioned: true },
  }

  it("a late answer does not replace the current channel's answer", async () => {
    const firstRead = deferredPermission()
    mockChannels({
      'slack-a': { spec: SLACK_SPEC, permission: firstRead.promise },
      'slack-b': { spec: SECOND_SLACK_SPEC, permission: { state: 'unknown' } },
    })
    navigation.params = { name: 'slack-a' }
    const { navigate } = await renderLoadedPage()
    await waitFor(() => expect(readsOf(permissionPath('slack-a'))).toBe(1))

    navigate('slack-b')
    expect(await screen.findByDisplayValue('Slack Support')).toBeInTheDocument()
    expect(await screen.findByText(UNCHECKED)).toBeInTheDocument()

    await settleRead(() => firstRead.resolve({ state: 'missing' }))

    expect(screen.queryByText(OFF)).not.toBeInTheDocument()
    expect(screen.getByText(UNCHECKED)).toBeInTheDocument()
    // Witnesses: the second channel is on screen, and each channel was read once.
    expect(screen.getByLabelText(/Slack App Name/)).toHaveValue('Slack Support')
    expect(readsOf(permissionPath('slack-a'))).toBe(1)
    expect(readsOf(permissionPath('slack-b'))).toBe(1)
  })

  it("a late failure does not replace the current channel's answer", async () => {
    const firstRead = deferredPermission()
    mockChannels({
      'slack-a': { spec: SLACK_SPEC, permission: firstRead.promise },
      'slack-b': { spec: SECOND_SLACK_SPEC, permission: { state: 'missing' } },
    })
    navigation.params = { name: 'slack-a' }
    const { navigate } = await renderLoadedPage()
    await waitFor(() => expect(readsOf(permissionPath('slack-a'))).toBe(1))

    navigate('slack-b')
    expect(await screen.findByDisplayValue('Slack Support')).toBeInTheDocument()
    expect(await screen.findByText(OFF)).toBeInTheDocument()

    await settleRead(() => firstRead.reject(new Error('Request failed with 502')))

    expect(screen.getByText(OFF)).toBeInTheDocument()
    expect(screen.queryByText(UNCHECKED)).not.toBeInTheDocument()
    // Witnesses: the second channel is on screen, and each channel was read once.
    expect(screen.getByLabelText(/Slack App Name/)).toHaveValue('Slack Support')
    expect(readsOf(permissionPath('slack-a'))).toBe(1)
    expect(readsOf(permissionPath('slack-b'))).toBe(1)
  })

  it('a late answer shows nothing on a channel that is not Slack', async () => {
    const firstRead = deferredPermission()
    mockChannels({
      'slack-a': { spec: SLACK_SPEC, permission: firstRead.promise },
      'telegram-channel': {
        spec: { telegramSettings: { botHandle: '@ops_bot', replyOnlyWhenMentioned: true } },
        permission: { state: 'granted' },
      },
    })
    navigation.params = { name: 'slack-a' }
    const { navigate } = await renderLoadedPage()
    await waitFor(() => expect(readsOf(permissionPath('slack-a'))).toBe(1))

    navigate('telegram-channel')
    // The read settles only after the Telegram channel loaded: the load itself clears the notice,
    // so an earlier answer would be hidden whether or not the read was invalidated.
    expect(await screen.findByLabelText(/Telegram bot handle/)).toHaveValue('@ops_bot')

    await settleRead(() => firstRead.resolve({ state: 'missing' }))

    expect(screen.queryByText(OFF)).not.toBeInTheDocument()
    expect(screen.queryByText(/users:read\.email/)).not.toBeInTheDocument()
    // Witnesses: the Telegram channel is on screen, and only the Slack channel was read.
    expect(screen.getByLabelText(/Telegram bot handle/)).toHaveValue('@ops_bot')
    expect(readsOf(permissionPath('slack-a'))).toBe(1)
    expect(readsOf(permissionPath('telegram-channel'))).toBe(0)
  })
})

describe('conversations of each provider tab', () => {
  it('states what deleting a Telegram or Teams conversation does, and lists no Slack one', async () => {
    mockChannel('slack-channel', ALL_PROVIDERS_SPEC, { state: 'granted' })
    await renderLoadedPage()

    selectProvider('Telegram')
    expect(paragraph(TELEGRAM_SUBTITLE)).toBeInTheDocument()
    expect(screen.getByText('Telegram General')).toBeInTheDocument()

    selectProvider('Microsoft Teams')
    expect(paragraph(TEAMS_SUBTITLE)).toBeInTheDocument()
    expect(screen.getByText('Teams General')).toBeInTheDocument()

    selectProvider('Slack')
    expect(paragraph(SLACK_CONVERSATIONS_TEXT)).toBeInTheDocument()
    expect(screen.queryByText('Confirmed conversations')).not.toBeInTheDocument()
    expect(screen.queryByText('Slack General')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Actions for/ })).not.toBeInTheDocument()
  })

  it.each([
    ['Telegram', 'Telegram General', TELEGRAM_DELETE_MESSAGE],
    ['Microsoft Teams', 'Teams General', TEAMS_DELETE_MESSAGE],
  ])('the %s delete confirm states its effect', async (provider, title, message) => {
    mockChannel('slack-channel', ALL_PROVIDERS_SPEC, { state: 'granted' })
    await renderLoadedPage()
    const user = userEvent.setup()

    selectProvider(provider)
    await user.click(screen.getByRole('button', { name: `Actions for ${title}` }))
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByText(message)).toBeInTheDocument()
    // Cancelled: nothing was written.
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(api.apiSend).not.toHaveBeenCalled()
  })
})

describe('channels table (no indicator, no request)', () => {
  it('renders the Slack rows with no permission indicator and no email-permission request', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const slackItem = (name: string) => ({
      metadata: { name, namespace: 'channels' },
      spec: {
        hostRef: 'agent-a',
        slackSettings: { botHandle: 'Evenfire', replyOnlyWhenMentioned: true },
      },
    })
    render(
      <ToastProvider>
        <CommunicationChannelsTable
          provider="slack"
          items={[slackItem('slack-a'), slackItem('slack-b')]}
          onChanged={vi.fn().mockResolvedValue(undefined)}
        />
      </ToastProvider>
    )

    // Witness: both Slack rows rendered.
    expect(screen.getByText('slack-a')).toBeInTheDocument()
    expect(screen.getByText('slack-b')).toBeInTheDocument()
    expect(screen.getAllByRole('row').filter(row => row.closest('tbody'))).toHaveLength(2)
    expect(vi.mocked(api.apiGet)).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(screen.queryByText(/users:read\.email/)).not.toBeInTheDocument()
    expect(screen.queryByText(UNCHECKED)).not.toBeInTheDocument()
    fetchSpy.mockRestore()
  })
})
