import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import CommunicationChannelRefusalsPage from '../../app/communication-channels/[name]/refusals/page'
import * as api from '../../lib/api'
import type {
  ExternalChannelRefusals,
  ExternalChannelRefusedMessage,
} from '../../lib/externalChannelRefusals'

const navigation = vi.hoisted(() => ({ name: 'support-bot', push: vi.fn() }))

vi.mock('next/navigation', () => ({
  useParams: () => ({ name: navigation.name }),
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
  return { ...actual, apiGet: vi.fn() }
})

const EMPTY_TEXT = 'No data'
const LIMIT_TEXT = 'The limit of 1,000 messages was reached. Later ones are not listed.'

function message(
  overrides: Partial<ExternalChannelRefusedMessage> = {}
): ExternalChannelRefusedMessage {
  return {
    refusedAt: '2026-12-23T10:42:07.000Z',
    medium: 'slack',
    providerScopeId: 'T0EXAMPLE',
    providerAccountId: 'U0EXAMPLE7',
    user: null,
    conversationId: 'D0EXAMPLE1',
    conversationTitle: null,
    reason: 'medium_account_not_found',
    text: 'Hello?',
    ...overrides,
  }
}

function refusals(overrides: Partial<ExternalChannelRefusals> = {}): ExternalChannelRefusals {
  return {
    today: '2026-12-23',
    dailyLimit: 1000,
    days: [{ day: '2026-12-23', medium: 'slack', reason: 'medium_account_not_found', count: 1 }],
    messages: [message()],
    more: false,
    ...overrides,
  }
}

function deferred<T>() {
  let settle!: { resolve: (value: T) => void; reject: (reason: unknown) => void }
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    settle = { resolve: resolvePromise, reject: rejectPromise }
  })
  return { promise, ...settle }
}

const PERMISSION_PATH = '/api/v1/admin/communication-channels/support-bot/slack-email-permission'

async function renderAnswer(answer: ExternalChannelRefusals, permission = 'granted') {
  vi.mocked(api.apiGet).mockImplementation(async path =>
    path === PERMISSION_PATH ? { state: permission } : answer
  )
  const view = render(<CommunicationChannelRefusalsPage />)
  await act(async () => {})
  return view
}

/** The page of another channel, in the same mounted instance as a route change gives. */
function goTo(name: string, rerender: (ui: React.ReactElement) => void) {
  navigation.name = name
  rerender(<CommunicationChannelRefusalsPage />)
}

const daysTable = () => screen.getByRole('table', { name: 'Refused messages by day' })
const messagesTable = () => screen.getByRole('table', { name: 'Refused messages' })

function headers(table: HTMLElement) {
  return within(table)
    .getAllByRole('columnheader')
    .map(header => header.textContent)
}

function bodyRows(table: HTMLElement) {
  return within(table)
    .getAllByRole('row')
    .slice(1)
    .map(row => within(row).getAllByRole('cell'))
}

function cellTexts(table: HTMLElement) {
  return bodyRows(table).map(cells => cells.map(cell => cell.textContent))
}

beforeEach(() => {
  navigation.name = 'support-bot'
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('ExternalChannelRefusalsPage', () => {
  it('reads the refused messages of the channel in the URL and says what it lists', async () => {
    await renderAnswer(refusals())

    expect(api.apiGet).toHaveBeenCalledTimes(1)
    expect(api.apiGet).toHaveBeenCalledWith(
      '/api/v1/admin/communication-channels/support-bot/refused-messages'
    )
    expect(screen.getByRole('heading', { name: 'Refusals: support-bot' })).toBeInTheDocument()
    expect(
      screen.getByText(
        'Last 30 days (UTC). Each message is counted once; an edited Slack message counts again. Days without refusals are not listed. Messages refused before this version are not listed.'
      )
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        'The newest 200. Kept for 30 days, then deleted. Only the first 300 characters of each message are stored. Button presses are not listed. Telegram messages that the bot ignores without an answer are not listed either.'
      )
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Back to channels' }))
    expect(navigation.push).toHaveBeenCalledWith('/external-channels')
  })

  it('gives one row per day, a column per reason present and the total last', async () => {
    await renderAnswer(
      refusals({
        days: [
          { day: '2026-12-23', medium: 'slack', reason: 'channel_missing', count: 1 },
          { day: '2026-12-23', medium: 'slack', reason: 'medium_account_not_found', count: 2 },
          { day: '2026-12-22', medium: 'slack', reason: 'email_lookup_failed', count: 1 },
        ],
      })
    )

    expect(headers(daysTable())).toEqual([
      'Day',
      'Sender not linked',
      "Not in the channel's list",
      'Email lookup failed',
      'Total',
    ])
    expect(cellTexts(daysTable())).toEqual([
      ['2026-12-23', '2', '1', '0', '3'],
      ['2026-12-22', '0', '0', '1', '1'],
    ])
    expect(headers(messagesTable())[1]).toBe('Slack account')
  })

  it('shows the labels of the other reasons, and an unknown reason as its code', async () => {
    const reasons = [
      'agent_missing',
      'channel_missing',
      'excluded',
      'communication_channel_access_denied',
      'lookup_permission_missing',
      'communication_channel_not_allowed',
      'communication_channel_binding_mismatch',
      'a_reason_added_later',
      'constructor',
    ]
    await renderAnswer(
      refusals({
        days: reasons.map(reason => ({ day: '2026-12-23', medium: 'slack', reason, count: 1 })),
        messages: reasons.map(reason => message({ reason })),
      })
    )

    const labels = [
      'Agent not assigned',
      "Not in the channel's list",
      'Excluded',
      'No access',
      'Missing users:read.email',
      'Conversation not in the channel',
      'Bot handle does not match',
      'a_reason_added_later',
      'constructor',
    ]
    expect(headers(daysTable())).toEqual(['Day', ...labels, 'Total'])
    expect(cellTexts(messagesTable()).map(cells => cells[4])).toEqual(labels)
  })

  it.each([
    ['missing', 'Email linking is off'],
    ['unknown', 'Email linking could not be checked'],
    // The counts cover 30 days, so the reason outlives the fix.
    ['granted', null],
  ])('says what the Slack app holds now when the permission is %s', async (permission, title) => {
    await renderAnswer(
      refusals({
        days: [
          { day: '2026-12-23', medium: 'slack', reason: 'lookup_permission_missing', count: 1 },
        ],
        messages: [message({ reason: 'lookup_permission_missing' })],
      }),
      permission
    )

    expect(
      vi.mocked(api.apiGet).mock.calls.filter(([path]) => path === PERMISSION_PATH)
    ).toHaveLength(1)
    expect(screen.queryAllByText(/^Email linking/).map(text => text.textContent)).toEqual(
      title ? [title] : []
    )
    expect(headers(daysTable())).toContain('Missing users:read.email')
  })

  it('does not read the Slack permission when no message was refused for it', async () => {
    await renderAnswer(refusals(), 'missing')

    expect(screen.getByText('Hello?')).toBeInTheDocument()
    expect(vi.mocked(api.apiGet).mock.calls.map(([path]) => path)).toEqual([
      '/api/v1/admin/communication-channels/support-bot/refused-messages',
    ])
    expect(screen.queryByText(/^Email linking/)).not.toBeInTheDocument()
  })

  it('shows the time in UTC, the account, the user, the conversation and the text', async () => {
    await renderAnswer(
      refusals({
        messages: [
          message({
            user: { userId: 'user-3', name: 'Person Three', email: 'three@example.com' },
            conversationId: 'C0EXAMPLE1',
            conversationTitle: 'support',
            reason: 'agent_missing',
            text: 'What is our refund policy?',
          }),
          message({ refusedAt: '2026-12-22T23:59:59.000Z', text: '' }),
        ],
      })
    )

    expect(cellTexts(messagesTable())).toEqual([
      [
        '12-23 10:42',
        'U0EXAMPLE7',
        'Person Three',
        'support',
        'Agent not assigned',
        'What is our refund policy?',
      ],
      // Without a title the conversation is its id; without text the cell says so.
      ['12-22 23:59', 'U0EXAMPLE7', 'Not linked', 'D0EXAMPLE1', 'Sender not linked', 'No text'],
    ])
    expect(screen.getByRole('link', { name: 'Person Three' })).toHaveAttribute(
      'href',
      '/users-and-teams/users/user-3/linked-accounts'
    )
  })

  it('shows markup, Markdown, links and line breaks as they were stored', async () => {
    const text =
      '<b>bold</b> <img src="x" alt="picture"> **strong** [site](https://example.com)\nhttps://example.com/second'
    await renderAnswer(refusals({ messages: [message({ text })] }))

    const cell = bodyRows(messagesTable())[0][5]
    expect(cell.textContent).toBe(text)
    expect(cell.querySelectorAll('*')).toHaveLength(0)
    // The line break is visible only with the style of the cell.
    expect(cell).toHaveClass('cu-refusals-messages-table__text')
    const css = readFileSync(resolve(__dirname, '../../app/globals.css'), 'utf8')
    expect(css).toMatch(/\.cu-refusals-messages-table__text \{[^}]*white-space: pre-wrap;/)
  })

  it('says the limit was reached on every row of a day whose sum over providers reaches it', async () => {
    await renderAnswer(
      refusals({
        days: [
          { day: '2026-12-23', medium: 'slack', reason: 'medium_account_not_found', count: 500 },
          { day: '2026-12-23', medium: 'slack', reason: 'agent_missing', count: 100 },
          { day: '2026-12-23', medium: 'teams', reason: 'medium_account_not_found', count: 400 },
          { day: '2026-12-22', medium: 'slack', reason: 'medium_account_not_found', count: 599 },
          { day: '2026-12-22', medium: 'teams', reason: 'medium_account_not_found', count: 400 },
        ],
        messages: [message(), message({ medium: 'teams', providerAccountId: 'teams-account' })],
      })
    )

    expect(headers(daysTable())).toEqual([
      'Day',
      'Provider',
      'Sender not linked',
      'Agent not assigned',
      'Total',
    ])
    expect(cellTexts(daysTable())).toEqual([
      [`2026-12-23${LIMIT_TEXT}`, 'Slack', '500', '100', '600'],
      [`2026-12-23${LIMIT_TEXT}`, 'Microsoft Teams', '400', '0', '400'],
      ['2026-12-22', 'Slack', '599', '0', '599'],
      ['2026-12-22', 'Microsoft Teams', '400', '0', '400'],
    ])
    // With several providers each account names its own.
    expect(headers(messagesTable())[1]).toBe('Account')
    expect(cellTexts(messagesTable()).map(cells => cells[1])).toEqual([
      'Slack U0EXAMPLE7',
      'Microsoft Teams teams-account',
    ])
  })

  it('says that older messages are not listed only when there are more', async () => {
    const moreText = 'Older messages are not listed here. The counts by day include them.'
    await renderAnswer(refusals({ more: true }))
    expect(screen.getByText(moreText)).toBeInTheDocument()
    cleanup()

    await renderAnswer(refusals())
    expect(screen.getByText('Hello?')).toBeInTheDocument()
    expect(screen.queryByText(moreText)).not.toBeInTheDocument()
  })

  it('shows the loading state, then the empty state of a channel without refusals', async () => {
    const read = deferred<unknown>()
    vi.mocked(api.apiGet).mockReturnValue(read.promise)
    render(<CommunicationChannelRefusalsPage />)

    expect(screen.getAllByRole('status')).toHaveLength(2)
    expect(screen.queryByText(EMPTY_TEXT)).not.toBeInTheDocument()

    await act(async () => read.resolve(refusals({ days: [], messages: [] })))
    expect(screen.getAllByText(EMPTY_TEXT)).toHaveLength(2)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it.each([
    ['a missing channel, or a control-api without the endpoint', '404 Not Found'],
    ['a failed read', '502 Bad Gateway'],
  ])('shows the error of %s, never an empty list', async (_case, text) => {
    vi.mocked(api.apiGet).mockRejectedValue(new Error(text))
    render(<CommunicationChannelRefusalsPage />)
    await act(async () => {})

    // One read fills both tables, so its error is shown once.
    expect(within(daysTable()).getByRole('alert')).toHaveTextContent(
      `Refused messages could not be loaded: ${text}`
    )
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(within(messagesTable()).getByText('Not loaded.')).toBeInTheDocument()
    expect(screen.queryByText(EMPTY_TEXT)).not.toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('reads again on Retry, which keeps the focus, and shows the rows', async () => {
    vi.mocked(api.apiGet).mockRejectedValueOnce(new Error('502 Bad Gateway'))
    render(<CommunicationChannelRefusalsPage />)
    await act(async () => {})
    const second = deferred<unknown>()
    vi.mocked(api.apiGet).mockReturnValue(second.promise)

    const button = screen.getByRole('button', { name: 'Retry' })
    button.focus()
    fireEvent.click(button)

    expect(button).toHaveFocus()
    expect(button).toHaveTextContent('Loading...')
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(button).toBeEnabled()
    fireEvent.click(button)
    await act(async () => second.resolve(refusals()))
    expect(api.apiGet).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('Hello?')).toBeInTheDocument()
  })

  it('shows no error when the session expired: the app is already redirecting', async () => {
    vi.mocked(api.apiGet).mockRejectedValue(
      Object.assign(new Error('Session expired'), { silent: true })
    )
    render(<CommunicationChannelRefusalsPage />)
    await act(async () => {})

    // Witness: the read was made and refused.
    expect(api.apiGet).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(/Session expired/)).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  describe('when the operator opens another channel', () => {
    const first = refusals({ messages: [message({ text: 'Message of the first channel' })] })
    const second = refusals({ messages: [message({ text: 'Message of the second channel' })] })

    it('hides the rows of the first one while the second is read, and when that read fails', async () => {
      const { rerender } = await renderAnswer(first)
      expect(screen.getByText('Message of the first channel')).toBeInTheDocument()

      const secondRead = deferred<unknown>()
      vi.mocked(api.apiGet).mockReturnValue(secondRead.promise)
      goTo('sales-bot', rerender)

      expect(api.apiGet).toHaveBeenLastCalledWith(
        '/api/v1/admin/communication-channels/sales-bot/refused-messages'
      )
      expect(screen.getAllByRole('status')).toHaveLength(2)
      expect(screen.queryByText('Message of the first channel')).not.toBeInTheDocument()

      await act(async () => secondRead.reject(new Error('502 Bad Gateway')))
      expect(screen.getByRole('alert')).toHaveTextContent('502 Bad Gateway')
      expect(screen.queryByText('Message of the first channel')).not.toBeInTheDocument()
    })

    it('hides the error of the first one while the second is read', async () => {
      vi.mocked(api.apiGet).mockRejectedValue(new Error('502 Bad Gateway'))
      const { rerender } = render(<CommunicationChannelRefusalsPage />)
      await act(async () => {})
      expect(screen.getByRole('alert')).toHaveTextContent('502 Bad Gateway')

      vi.mocked(api.apiGet).mockReturnValue(deferred<unknown>().promise)
      goTo('sales-bot', rerender)

      expect(screen.getAllByRole('status')).toHaveLength(2)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it.each([
      ['answer', (read: ReturnType<typeof deferred<unknown>>) => read.resolve(first)],
      ['error', (read: ReturnType<typeof deferred<unknown>>) => read.reject(new Error('late'))],
    ])('drops the %s of the first one when it arrives last', async (_case, settle) => {
      const firstRead = deferred<unknown>()
      vi.mocked(api.apiGet).mockReturnValueOnce(firstRead.promise).mockResolvedValueOnce(second)
      const { rerender } = render(<CommunicationChannelRefusalsPage />)
      goTo('sales-bot', rerender)
      await act(async () => {})
      expect(screen.getByText('Message of the second channel')).toBeInTheDocument()

      await act(async () => settle(firstRead))

      expect(api.apiGet).toHaveBeenCalledTimes(2)
      expect(screen.getByText('Message of the second channel')).toBeInTheDocument()
      expect(screen.queryByText('Message of the first channel')).not.toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })
  })

  // Known gap: the page reads once per opening. When the channel is deleted and
  // one with the same name is created, an open page keeps the old rows.
  it('keeps the rows of an open page until it is read again', async () => {
    const { rerender, unmount } = await renderAnswer(refusals())
    vi.mocked(api.apiGet).mockResolvedValue(refusals({ days: [], messages: [] }))
    goTo('support-bot', rerender)
    await act(async () => {})
    expect(api.apiGet).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Hello?')).toBeInTheDocument()

    unmount()
    render(<CommunicationChannelRefusalsPage />)
    await act(async () => {})
    expect(api.apiGet).toHaveBeenCalledTimes(2)
    expect(screen.getAllByText(EMPTY_TEXT)).toHaveLength(2)
    expect(screen.queryByText('Hello?')).not.toBeInTheDocument()
  })
})
