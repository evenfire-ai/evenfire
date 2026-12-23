/**
 * The People page of an External Channel. Only `fetch` is replaced: the page,
 * its tables, its two readers and `apiGet` are the real ones.
 */
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import ExternalChannelPeoplePage from '../../app/communication-channels/[name]/people/page'
import type {
  ExternalChannelLinkedPerson,
  ExternalChannelUnlinkedSender,
} from '../../lib/externalChannelPeople'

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

type List = 'linked-people' | 'unlinked-senders'
type HeldRead = { channel: string; list: List; answer: (status: number, body: unknown) => void }

/** Every request the page sent, in order; each one waits for its `answer`. */
let reads: HeldRead[] = []

beforeEach(() => {
  reads = []
  navigation.name = 'support-bot'
  // The mock ignores the abort signal: an answer that is already on its way
  // still arrives after the operator has left the channel.
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      const match =
        /\/admin\/communication-channels\/([^/]+)\/(linked-people|unlinked-senders)$/.exec(
          String(input)
        )
      if (!match) throw new Error(`Unexpected request: ${String(input)}`)
      return new Promise<Response>(resolve => {
        reads.push({
          channel: decodeURIComponent(match[1]),
          list: match[2] as List,
          answer: (status, body) =>
            resolve(
              new Response(JSON.stringify(body), {
                status,
                headers: { 'content-type': 'application/json' },
              })
            ),
        })
      })
    })
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

function person(overrides: Partial<ExternalChannelLinkedPerson> = {}): ExternalChannelLinkedPerson {
  return {
    userId: 'user-1',
    name: 'Person One',
    email: 'one@example.com',
    medium: 'slack',
    providerWorkspaceId: 'T0EXAMPLE',
    providerAccountId: 'U0EXAMPLE1',
    linkedBy: 'email',
    linkedSince: '2026-12-18T12:00:00.000Z',
    ...overrides,
  }
}

function sender(
  overrides: Partial<ExternalChannelUnlinkedSender> = {}
): ExternalChannelUnlinkedSender {
  return {
    medium: 'slack',
    providerWorkspaceId: 'T0EXAMPLE',
    providerAccountId: 'U0EXAMPLE7',
    outcome: 'no_user_match',
    matchedUser: null,
    lastSeenAt: '2026-12-22T12:00:00.000Z',
    ...overrides,
  }
}

async function answer(read: HeldRead, status: number, body: unknown) {
  await act(async () => {
    read.answer(status, body)
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}

const linkedTable = () => screen.getByRole('table', { name: 'Linked people' })
const sendersTable = () => screen.getByRole('table', { name: 'Senders without a link' })
const headings = (table: HTMLElement) =>
  within(table)
    .getAllByRole('columnheader')
    .map(cell => cell.textContent)
/** The text of every cell, row by row, without the heading row. */
const cells = (table: HTMLElement) =>
  within(table)
    .getAllByRole('row')
    .slice(1)
    .map(row =>
      within(row)
        .getAllByRole('cell')
        .map(cell => cell.textContent)
    )
const day = (iso: string) => new Date(iso).toLocaleDateString()

/** Opens the page and answers its two reads. */
async function open(people: unknown[], senders: unknown[], more = false) {
  render(<ExternalChannelPeoplePage />)
  expect(reads.map(({ channel, list }) => [channel, list])).toEqual([
    ['support-bot', 'linked-people'],
    ['support-bot', 'unlinked-senders'],
  ])
  await answer(reads[0], 200, { items: people, more })
  await answer(reads[1], 200, { items: senders, more })
}

describe('ExternalChannelPeoplePage', () => {
  it('lists the linked people and the senders without a link', async () => {
    await open(
      [
        person(),
        person({
          userId: 'user-2',
          name: null,
          email: 'two@example.com',
          providerAccountId: 'U0EXAMPLE2',
          linkedBy: 'code',
        }),
        person({
          userId: 'user-3',
          name: 'Person Three',
          email: 'three@example.com',
          providerAccountId: 'U0EXAMPLE3',
          linkedBy: null,
        }),
      ],
      [
        sender(),
        sender({ providerAccountId: 'U0EXAMPLE8', outcome: 'provider_only' }),
        sender({ providerAccountId: 'U0EXAMPLE9', outcome: null }),
      ]
    )

    expect(screen.getByRole('heading', { name: 'support-bot' })).toBeInTheDocument()
    const since = day(person().linkedSince)
    expect(headings(linkedTable())).toEqual([
      'Person',
      'Email',
      'Slack account',
      'Linked by',
      'Linked since',
    ])
    expect(cells(linkedTable())).toEqual([
      ['Person One', 'one@example.com', 'U0EXAMPLE1', 'Email', since],
      ['two@example.com', 'two@example.com', 'U0EXAMPLE2', 'Code', since],
      ['Person Three', 'three@example.com', 'U0EXAMPLE3', 'Not recorded', since],
    ])
    const seen = day(sender().lastSeenAt)
    expect(headings(sendersTable())).toEqual([
      'Slack account',
      'Last lookup',
      'Evenfire user',
      'Last seen',
    ])
    expect(cells(sendersTable())).toEqual([
      ['U0EXAMPLE7', 'No Evenfire user with this email', 'None', seen],
      ['U0EXAMPLE8', 'Slack gave no email that can be used', 'None', seen],
      ['U0EXAMPLE9', 'Not recorded', 'None', seen],
    ])
    expect(screen.queryByText(/^Only the first/)).not.toBeInTheDocument()
    expect(screen.queryByRole('tab')).not.toBeInTheDocument()
  })

  it('names the provider of each account when a channel has several', async () => {
    await open(
      [
        person(),
        person({ medium: 'telegram', providerWorkspaceId: null, providerAccountId: '7001' }),
      ],
      [sender({ medium: 'teams', providerAccountId: 'aad-1', outcome: 'provider_only' })]
    )

    expect(headings(linkedTable())[2]).toBe('Account')
    expect(cells(linkedTable()).map(row => row[2])).toEqual(['Slack U0EXAMPLE1', 'Telegram 7001'])
    expect(headings(sendersTable())[0]).toBe('Microsoft Teams account')
    expect(cells(sendersTable())[0].slice(0, 2)).toEqual([
      'aad-1',
      'Microsoft Teams gave no email that can be used',
    ])
  })

  it('says who the lists leave out', async () => {
    await open([person({ medium: 'telegram', providerWorkspaceId: null })], [])

    expect(
      screen.getByText(
        /For Slack and Microsoft Teams, people with a linked account who wrote in this channel\. For Telegram, people who confirmed a conversation: other linked people can write in a confirmed group without being listed here\./
      )
    ).toBeInTheDocument()
    expect(
      screen.getByText(/^Slack and Microsoft Teams accounts .* Telegram accounts are not listed/)
    ).toBeInTheDocument()
    expect(within(linkedTable()).getByText('Person One')).toBeInTheDocument()
    expect(within(sendersTable()).getByText(/^No senders without a link/)).toBeInTheDocument()
  })

  it('opens the linked accounts of a linked person and of a matched user', async () => {
    await open(
      [person()],
      [
        sender({
          outcome: 'match_denied',
          matchedUser: { userId: 'user/8', name: 'Person Eight', email: 'eight@example.com' },
        }),
        sender({
          providerAccountId: 'U0EXAMPLE8',
          outcome: 'match_denied',
          matchedUser: { userId: 'user-9', name: null, email: 'nine@example.com' },
        }),
        sender({ providerAccountId: 'U0EXAMPLE9', outcome: 'match_denied' }),
      ]
    )

    fireEvent.click(within(linkedTable()).getByText('Person One'))
    expect(navigation.push.mock.calls).toEqual([['/users-and-teams/users/user-1/linked-accounts']])

    const outcome = 'Matches an Evenfire user who cannot use this channel'
    expect(cells(sendersTable()).map(row => row.slice(1, 3))).toEqual([
      [outcome, 'Person Eight'],
      [outcome, 'nine@example.com'],
      [outcome, 'Deleted or not active'],
    ])
    expect(screen.getByRole('link', { name: 'Person Eight' })).toHaveAttribute(
      'href',
      '/users-and-teams/users/user%2F8/linked-accounts'
    )
    expect(screen.getByRole('link', { name: 'nine@example.com' })).toHaveAttribute(
      'href',
      '/users-and-teams/users/user-9/linked-accounts'
    )
  })

  it('says when a list is cut at its limit', async () => {
    const accounts = Array.from({ length: 200 }, (_, index) => `U${index}`)
    await open(
      accounts.map(providerAccountId => person({ providerAccountId })),
      accounts.map(providerAccountId => sender({ providerAccountId })),
      true
    )

    expect(cells(linkedTable())).toHaveLength(200)
    expect(screen.getByText('Only the first 200 linked accounts are shown.')).toBeInTheDocument()
    expect(
      screen.getByText('Only the first 200 senders are shown, newest first.')
    ).toBeInTheDocument()
  })

  it.each<[List, List]>([
    ['linked-people', 'unlinked-senders'],
    ['unlinked-senders', 'linked-people'],
  ])('shows the failure of %s next to the rows of %s', async (failing, working) => {
    render(<ExternalChannelPeoplePage />)
    const table = (list: List) => (list === 'linked-people' ? linkedTable() : sendersTable())
    const read = (list: List) => reads.find(candidate => candidate.list === list)!

    await answer(read(failing), 500, { error: 'internal', message: 'The read failed' })
    await answer(read(working), 200, {
      items: [working === 'linked-people' ? person() : sender()],
      more: false,
    })

    expect(within(table(failing)).getByRole('alert')).toHaveTextContent(
      failing === 'linked-people'
        ? 'Could not load linked people: The read failed'
        : 'Could not load senders without a link: The read failed'
    )
    expect(within(table(failing)).queryByText(/^No /)).not.toBeInTheDocument()
    expect(within(table(working)).queryByRole('alert')).not.toBeInTheDocument()
    expect(
      within(table(working)).getByText(working === 'linked-people' ? 'U0EXAMPLE1' : 'U0EXAMPLE7')
    ).toBeInTheDocument()
  })

  it('shows the read error of a control-api without these reads, never an empty list', async () => {
    render(<ExternalChannelPeoplePage />)
    await answer(reads[0], 404, { error: 'Not Found' })
    // An answer without its fields is an error too.
    await answer(reads[1], 200, {})

    expect(within(linkedTable()).getByRole('alert')).toHaveTextContent(
      /^Could not load linked people: 404/
    )
    expect(within(sendersTable()).getByRole('alert')).toHaveTextContent(
      'Could not load senders without a link: The answer is incomplete'
    )
    expect(screen.queryByText(/^No /)).not.toBeInTheDocument()
  })

  it('never shows the rows or the errors of a channel under another one', async () => {
    const page = render(<ExternalChannelPeoplePage />)
    await answer(reads[0], 200, { items: [person()], more: false })
    expect(within(linkedTable()).getByText('Person One')).toBeInTheDocument()

    navigation.name = 'sales-bot'
    page.rerender(<ExternalChannelPeoplePage />)
    expect(screen.getByRole('heading', { name: 'sales-bot' })).toBeInTheDocument()
    expect(within(linkedTable()).getByRole('status')).toHaveTextContent('Loading linked people…')
    expect(within(linkedTable()).queryByText('Person One')).not.toBeInTheDocument()

    expect(reads.slice(2).map(({ channel }) => channel)).toEqual(['sales-bot', 'sales-bot'])
    await answer(reads[2], 200, { items: [person({ name: 'Person Two' })], more: false })
    await answer(reads[3], 200, {
      items: [sender({ providerAccountId: 'U0SALES' })],
      more: false,
    })
    // The senders of the first channel answer last.
    await answer(reads[1], 200, { items: [sender()], more: false })

    expect(cells(linkedTable()).map(row => row[0])).toEqual(['Person Two'])
    expect(cells(sendersTable()).map(row => row[0])).toEqual(['U0SALES'])
  })

  it('never shows an older answer over a newer one for the same channel', async () => {
    const page = render(<ExternalChannelPeoplePage />)
    for (const name of ['sales-bot', 'support-bot']) {
      navigation.name = name
      page.rerender(<ExternalChannelPeoplePage />)
    }
    // The second opening of the channel has requests of its own.
    expect(reads.map(({ channel }) => channel)).toEqual([
      'support-bot',
      'support-bot',
      'sales-bot',
      'sales-bot',
      'support-bot',
      'support-bot',
    ])
    await answer(reads[4], 200, { items: [person({ name: 'Newer' })], more: false })
    await answer(reads[5], 200, { items: [sender({ providerAccountId: 'UNEW' })], more: false })
    await answer(reads[0], 200, { items: [person({ name: 'Older' })], more: false })
    await answer(reads[1], 500, { error: 'internal', message: 'Older failure' })

    expect(cells(linkedTable()).map(row => row[0])).toEqual(['Newer'])
    expect(cells(sendersTable()).map(row => row[0])).toEqual(['UNEW'])
  })
})
