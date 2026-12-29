/**
 * The People page of an External Channel. Only `fetch` is replaced: the page,
 * its tables, its three readers and `apiGet` are the real ones.
 */
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ExternalChannelPeoplePage from '../../app/communication-channels/[name]/people/page'
import { setGlobalAuthErrorHandler } from '../../lib/api'
import type { CommunicationChannelItem } from '../../lib/communicationChannels'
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
type HeldRead = {
  channel: string
  kind: 'details' | 'slack-email-permission' | List
  answer: (status: number, body: unknown) => void
}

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
        /\/admin\/communication-channels\/([^/]+)(?:\/(linked-people|unlinked-senders|slack-email-permission))?$/.exec(
          String(input)
        )
      if (!match) throw new Error(`Unexpected request: ${String(input)}`)
      return new Promise<Response>(resolve => {
        reads.push({
          channel: decodeURIComponent(match[1]),
          kind: (match[2] as Exclude<HeldRead['kind'], 'details'> | undefined) ?? 'details',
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

afterEach(async () => {
  cleanup()
  // `apiGet` shares a pending read of the same path, so none may outlive its test.
  for (const held of reads) held.answer(200, {})
  await new Promise(resolve => setTimeout(resolve, 0))
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

/** control-api's test of the two lists gets the same answers from the routes. */
const contract = JSON.parse(
  readFileSync(resolve(__dirname, '../../../tests/contracts/external-channel-people.json'), 'utf8')
) as {
  linkedPeople: { items: ExternalChannelLinkedPerson[]; more: boolean }
  unlinkedSenders: { items: ExternalChannelUnlinkedSender[]; more: boolean }
}

/** The Slack person of the server's answer. */
const person = (
  overrides: Partial<ExternalChannelLinkedPerson> = {}
): ExternalChannelLinkedPerson => ({ ...contract.linkedPeople.items[0], ...overrides })

/** The Telegram person: no workspace, and linked by a code as every Telegram account. */
const telegramPerson = () => contract.linkedPeople.items[1]

/** The Slack sender without a match of the server's answer. */
const sender = (
  overrides: Partial<ExternalChannelUnlinkedSender> = {}
): ExternalChannelUnlinkedSender => ({ ...contract.unlinkedSenders.items[0], ...overrides })

function details(
  spec: CommunicationChannelItem['spec'] = {
    hostRef: 'support-agent',
    slackSettings: { workspaceId: 'T0EXAMPLE' },
  }
): CommunicationChannelItem {
  return { metadata: { name: 'support-bot', namespace: 'channels' }, spec }
}

/** The read of one kind that an opening sent; openings count from 1. */
function read(kind: HeldRead['kind'], opening = 1): HeldRead {
  const found = reads.filter(candidate => candidate.kind === kind)[opening - 1]
  if (!found) throw new Error(`Opening ${opening} sent no ${kind} read`)
  return found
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
/** The provider chips, the agent line and the error of the page header. */
const header = () => ({
  providers: [...document.querySelectorAll('.cu-chip')].map(chip => chip.textContent),
  agent: screen.queryByText(/^Agent:/)?.textContent ?? null,
  error: screen.queryByText(/^Could not load the channel details/)?.textContent ?? null,
})
const EMPTY_HEADER = { providers: [], agent: null, error: null }
const day = (iso: string) => new Date(iso).toLocaleDateString()

/** Opens the page and answers its three reads. */
async function open(people: unknown[], senders: unknown[], more = false) {
  render(<ExternalChannelPeoplePage />)
  expect(reads.map(({ channel, kind }) => [channel, kind])).toEqual([
    ['support-bot', 'details'],
    ['support-bot', 'linked-people'],
    ['support-bot', 'unlinked-senders'],
  ])
  await answer(read('details'), 200, details())
  await answer(read('linked-people'), 200, { items: people, more })
  await answer(read('unlinked-senders'), 200, { items: senders, more })
}

// Each text names every cause that the server records as `provider_only`.
const SLACK_NOT_ELIGIBLE =
  'Not eligible for email linking: not visible to the app, from another or an unknown workspace, a guest, a bot, deactivated or without an email'
const TEAMS_NOT_ELIGIBLE =
  'Not eligible for email linking: from another tenant, not a regular member (a guest, for example), without an email, or Teams gave incomplete or mismatched data'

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
      'Last email lookup',
      'Evenfire user',
      'Last recorded',
    ])
    expect(cells(sendersTable())).toEqual([
      ['U0EXAMPLE7', 'No single active Evenfire user with this email', 'None', seen],
      ['U0EXAMPLE8', SLACK_NOT_ELIGIBLE, 'None', seen],
      ['U0EXAMPLE9', 'Not recorded', 'None', seen],
    ])
    expect(screen.queryByText(/^Only the first/)).not.toBeInTheDocument()
    expect(screen.queryByRole('tab')).not.toBeInTheDocument()
  })

  it('shows every row of the answers that control-api gives', async () => {
    const { linkedPeople, unlinkedSenders } = contract
    await open(linkedPeople.items, unlinkedSenders.items)

    const since = linkedPeople.items.map(item => day(item.linkedSince))
    expect(cells(linkedTable())).toEqual([
      ['Person One', 'one@example.com', 'Slack U0EXAMPLE1', 'Email', since[0]],
      ['Person One', 'one@example.com', 'Telegram 7001', 'Code', since[1]],
      [
        'Person Two',
        'two@example.com',
        `Microsoft Teams ${linkedPeople.items[2].providerAccountId}`,
        'Code',
        since[2],
      ],
    ])
    const seen = unlinkedSenders.items.map(item => day(item.lastSeenAt))
    expect(cells(sendersTable())).toEqual([
      ['Slack U0EXAMPLE7', 'No single active Evenfire user with this email', 'None', seen[0]],
      [
        'Slack U0EXAMPLE8',
        'Matched an Evenfire user who could not use this channel',
        'Person Two',
        seen[1],
      ],
      [
        `Microsoft Teams ${unlinkedSenders.items[2].providerAccountId}`,
        TEAMS_NOT_ELIGIBLE,
        'None',
        seen[2],
      ],
    ])
  })

  it.each<[string, CommunicationChannelItem['spec'], string[], string]>([
    ['one provider', details().spec, ['Slack'], 'Agent: support-agent'],
    [
      'several providers',
      {
        hostRef: 'support-agent',
        telegramSettings: { botHandle: '@support_bot' },
        slack: [{ channelId: 'C0EXAMPLE' }],
        teamsSettings: { appId: 'app-1' },
      },
      ['Telegram', 'Slack', 'Microsoft Teams'],
      'Agent: support-agent',
    ],
    ['no provider and no agent', {}, [], 'Agent: -'],
  ])('shows the header of a channel with %s', async (_case, spec, providers, agent) => {
    render(<ExternalChannelPeoplePage />)
    expect(screen.getByRole('heading', { name: 'support-bot' })).toBeInTheDocument()
    expect(header()).toEqual(EMPTY_HEADER)

    await answer(read('details'), 200, details(spec))

    expect(header()).toEqual({ providers, agent, error: null })
    // The tables wait for their own reads.
    expect(within(linkedTable()).getByRole('status')).toBeInTheDocument()
    expect(within(sendersTable()).getByRole('status')).toBeInTheDocument()
  })

  it('shows a stored channel without a spec as one with no provider and no agent', async () => {
    render(<ExternalChannelPeoplePage />)
    await answer(read('details'), 200, { metadata: { name: 'support-bot', namespace: 'channels' } })

    expect(header()).toEqual({ providers: [], agent: 'Agent: -', error: null })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it.each([
    [500, { error: 'internal', message: 'The read failed' }, 'The read failed'],
    [200, {}, 'The answer is incomplete'],
    // No body at all.
    [200, undefined, 'The answer is incomplete'],
  ])(
    'shows the failure of the header read (%i) next to two loaded tables',
    async (status, body, reason) => {
      render(<ExternalChannelPeoplePage />)
      await answer(read('details'), status, body)
      await answer(read('linked-people'), 200, { items: [person()], more: false })
      await answer(read('unlinked-senders'), 200, { items: [sender()], more: false })

      expect(header()).toEqual({
        providers: [],
        agent: null,
        error: `Could not load the channel details: ${reason}`,
      })
      expect(screen.getAllByRole('alert')).toHaveLength(1)
      expect(cells(linkedTable()).map(row => row[0])).toEqual(['Person One'])
      expect(cells(sendersTable()).map(row => row[0])).toEqual(['U0EXAMPLE7'])
    }
  )

  it('names the provider of each account when a channel has several', async () => {
    await open(
      [person(), telegramPerson()],
      [sender({ medium: 'teams', providerAccountId: 'aad-1', outcome: 'provider_only' })]
    )

    expect(headings(linkedTable())[2]).toBe('Account')
    expect(cells(linkedTable()).map(row => row[2])).toEqual(['Slack U0EXAMPLE1', 'Telegram 7001'])
    expect(headings(sendersTable())[0]).toBe('Microsoft Teams account')
    expect(cells(sendersTable())[0].slice(0, 2)).toEqual(['aad-1', TEAMS_NOT_ELIGIBLE])
  })

  it('names the workspace or tenant when one provider has several', async () => {
    await open(
      [
        person(),
        person({ providerWorkspaceId: 'T0OTHER', providerAccountId: 'U0EXAMPLE2' }),
        person({ medium: 'teams', providerWorkspaceId: 'tenant-1', providerAccountId: 'aad-1' }),
        telegramPerson(),
      ],
      [sender(), sender({ providerWorkspaceId: 'T0OTHER' })]
    )

    expect(headings(linkedTable())).toEqual([
      'Person',
      'Email',
      'Account',
      'Workspace or tenant',
      'Linked by',
      'Linked since',
    ])
    expect(cells(linkedTable()).map(row => row.slice(2, 5))).toEqual([
      ['Slack U0EXAMPLE1', 'T0EXAMPLE', 'Email'],
      ['Slack U0EXAMPLE2', 'T0OTHER', 'Email'],
      ['Microsoft Teams aad-1', 'tenant-1', 'Email'],
      ['Telegram 7001', '', 'Code'],
    ])
    expect(headings(sendersTable())).toEqual([
      'Slack account',
      'Workspace or tenant',
      'Last email lookup',
      'Evenfire user',
      'Last recorded',
    ])
    expect(cells(sendersTable()).map(row => row.slice(0, 2))).toEqual([
      ['U0EXAMPLE7', 'T0EXAMPLE'],
      ['U0EXAMPLE7', 'T0OTHER'],
    ])
  })

  it.each<[string, Partial<ExternalChannelLinkedPerson>[]]>([
    ['one workspace', [{}, { providerAccountId: 'U0EXAMPLE2' }]],
    [
      'two providers with one workspace each',
      [{}, { medium: 'teams', providerWorkspaceId: 'tenant-1', providerAccountId: 'aad-1' }],
    ],
  ])('leaves the workspace out for %s', async (_case, people) => {
    await open(people.map(person), [])

    expect(cells(linkedTable()).map(row => row.length)).toEqual([5, 5])
    expect(headings(linkedTable())).toHaveLength(5)
    expect(headings(linkedTable())).not.toContain('Workspace or tenant')
  })

  it.each([
    {
      kind: 'linked-people' as const,
      table: linkedTable,
      columns: 5,
      items: [person(), person({ providerWorkspaceId: 'T0OTHER' })],
    },
    {
      kind: 'unlinked-senders' as const,
      table: sendersTable,
      columns: 4,
      items: [sender(), sender({ providerWorkspaceId: 'T0OTHER' })],
    },
  ])(
    'spans the whole table of $kind in every state without rows',
    async ({ kind, table, columns, items }) => {
      const page = render(<ExternalChannelPeoplePage />)
      const spanned = () => {
        const [cell, ...others] = within(table()).getAllByRole('cell')
        expect(others).toEqual([])
        return [Number(cell.getAttribute('colspan')), headings(table()).length]
      }
      await answer(read(kind), 200, { items, more: false })
      expect(headings(table())).toHaveLength(columns + 1)

      // The wide table of the first channel gives way to the three states.
      navigation.name = 'sales-bot'
      page.rerender(<ExternalChannelPeoplePage />)
      expect(within(table()).getByRole('status')).toBeInTheDocument()
      expect(spanned()).toEqual([columns, columns])
      await answer(read(kind, 2), 500, { error: 'internal', message: 'The read failed' })
      expect(within(table()).getByRole('alert')).toBeInTheDocument()
      expect(spanned()).toEqual([columns, columns])

      navigation.name = 'support-bot'
      page.rerender(<ExternalChannelPeoplePage />)
      await answer(read(kind, 3), 200, { items: [], more: false })
      expect(within(table()).getByText('No data')).toBeInTheDocument()
      expect(spanned()).toEqual([columns, columns])
    }
  )

  it('says who the lists leave out', async () => {
    await open([telegramPerson()], [])

    expect(
      screen.getByText(
        /For Slack and Microsoft Teams, people who linked their account in this channel or, with an account already linked, used the agent here\. For Telegram, people who confirmed a conversation: other linked people can write in a confirmed group without being listed here\. Open a person to see or revoke their linked accounts\./
      )
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        /^Slack and Microsoft Teams accounts recorded in the last 30 days .* Some senders are not listed: .* Telegram accounts are not listed/
      )
    ).toBeInTheDocument()
    expect(within(linkedTable()).getByText('Person One')).toBeInTheDocument()
    expect(within(sendersTable()).getByText('No data')).toBeInTheDocument()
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
    expect(navigation.push.mock.calls).toEqual([
      [`/users-and-teams/users/${person().userId}/linked-accounts`],
    ])

    const outcome = 'Matched an Evenfire user who could not use this channel'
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
  ])('shows the failure of %s next to the header and the rows of %s', async (failing, working) => {
    render(<ExternalChannelPeoplePage />)
    const table = (list: List) => (list === 'linked-people' ? linkedTable() : sendersTable())

    await answer(read('details'), 200, details())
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
    expect(header()).toEqual({ providers: ['Slack'], agent: 'Agent: support-agent', error: null })
    expect(within(table(working)).queryByRole('alert')).not.toBeInTheDocument()
    expect(
      within(table(working)).getByText(working === 'linked-people' ? 'U0EXAMPLE1' : 'U0EXAMPLE7')
    ).toBeInTheDocument()
  })

  it('shows the read error of a control-api without these reads, never an empty list', async () => {
    render(<ExternalChannelPeoplePage />)
    await answer(read('linked-people'), 404, { error: 'Not Found' })
    // An answer without its fields is an error too.
    await answer(read('unlinked-senders'), 200, {})

    expect(within(linkedTable()).getByRole('alert')).toHaveTextContent(
      /^Could not load linked people: 404/
    )
    expect(within(sendersTable()).getByRole('alert')).toHaveTextContent(
      'Could not load senders without a link: The answer is incomplete'
    )
    expect(screen.queryByText(/^No /)).not.toBeInTheDocument()
  })

  it('says only that the channel was not found, without its tables', async () => {
    render(<ExternalChannelPeoplePage />)
    const notFound = { error: 'CommunicationChannel "support-bot" not found' }
    await answer(read('linked-people'), 404, notFound)
    await answer(read('unlinked-senders'), 404, notFound)
    await answer(read('details'), 404, notFound)

    const notice = screen.getByRole('alert')
    expect(within(notice).getByText('This channel was not found')).toBeVisible()
    expect(
      within(notice).getByText('It may have been deleted, or the link may be wrong.')
    ).toBeVisible()
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
    // The only way back on the page: the header does not repeat it.
    const back = screen.getByRole('button', { name: 'Back to channels' })
    expect(notice).toContainElement(back)
    fireEvent.click(back)
    expect(navigation.push).toHaveBeenCalledWith('/external-channels')
  })

  it('says above the senders that the Slack app cannot link by email', async () => {
    await open([], [])
    expect(screen.queryByText('Email linking is off')).not.toBeInTheDocument()

    await answer(read('slack-email-permission'), 200, { state: 'missing' })

    const title = screen.getByText('Email linking is off')
    expect(title.closest('[role="status"]')).toHaveTextContent('users:read.email')
    expect(
      title.compareDocumentPosition(sendersTable()) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(
      title.compareDocumentPosition(linkedTable()) & Node.DOCUMENT_POSITION_PRECEDING
    ).toBeTruthy()
  })

  it('does not read the Slack permission of a channel without Slack', async () => {
    render(<ExternalChannelPeoplePage />)
    await answer(read('details'), 200, details({ telegramSettings: { botHandle: '@support_bot' } }))

    // Witness: the channel is on screen as a Telegram channel.
    expect(header().providers).toEqual(['Telegram'])
    expect(reads.map(({ kind }) => kind)).toEqual(['details', 'linked-people', 'unlinked-senders'])
  })

  it('reads the Slack permission of the loaded channel only, not of the name in the URL', async () => {
    const page = render(<ExternalChannelPeoplePage />)
    await answer(read('details'), 200, details())
    expect(read('slack-email-permission').channel).toBe('support-bot')

    navigation.name = 'sales-bot'
    page.rerender(<ExternalChannelPeoplePage />)
    // Witness: the new channel was asked for, and it has not answered.
    expect(read('details', 2).channel).toBe('sales-bot')
    expect(reads.filter(({ kind }) => kind === 'slack-email-permission')).toHaveLength(1)
  })

  it('refuses a list that does not say whether it was cut', async () => {
    render(<ExternalChannelPeoplePage />)
    await answer(read('linked-people'), 200, { items: [person()] })
    await answer(read('unlinked-senders'), 200, { items: [sender()] })

    expect(within(linkedTable()).getByRole('alert')).toHaveTextContent(
      'Could not load linked people: The answer is incomplete'
    )
    expect(within(sendersTable()).getByRole('alert')).toHaveTextContent(
      'Could not load senders without a link: The answer is incomplete'
    )
  })

  it.each<HeldRead['kind']>(['details', 'linked-people', 'unlinked-senders'])(
    'shows no error when the session expired during the read of %s',
    async kind => {
      const sessionExpired = vi.fn()
      setGlobalAuthErrorHandler(sessionExpired)
      try {
        render(<ExternalChannelPeoplePage />)
        await answer(read(kind), 401, { error: 'unauthorized' })

        // The read was refused, and the app was told to sign in again.
        expect(sessionExpired).toHaveBeenCalledTimes(1)
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        expect(header()).toEqual(EMPTY_HEADER)
        expect(within(linkedTable()).getByRole('status')).toBeInTheDocument()
        expect(within(sendersTable()).getByRole('status')).toBeInTheDocument()
      } finally {
        setGlobalAuthErrorHandler(() => {})
      }
    }
  )

  it('never shows the rows or the errors of a channel under another one', async () => {
    const page = render(<ExternalChannelPeoplePage />)
    await answer(read('linked-people'), 200, { items: [person()], more: false })
    expect(within(linkedTable()).getByText('Person One')).toBeInTheDocument()

    navigation.name = 'sales-bot'
    page.rerender(<ExternalChannelPeoplePage />)
    expect(screen.getByRole('heading', { name: 'sales-bot' })).toBeInTheDocument()
    expect(within(linkedTable()).getByRole('status')).toHaveTextContent('Loading linked people…')
    expect(within(linkedTable()).queryByText('Person One')).not.toBeInTheDocument()

    expect(reads.slice(3).map(({ channel }) => channel)).toEqual(Array(3).fill('sales-bot'))
    await answer(read('linked-people', 2), 200, {
      items: [person({ name: 'Person Two' })],
      more: false,
    })
    await answer(read('unlinked-senders', 2), 200, {
      items: [sender({ providerAccountId: 'U0SALES' })],
      more: false,
    })
    // The senders of the first channel answer last.
    await answer(read('unlinked-senders'), 200, { items: [sender()], more: false })

    expect(cells(linkedTable()).map(row => row[0])).toEqual(['Person Two'])
    expect(cells(sendersTable()).map(row => row[0])).toEqual(['U0SALES'])
  })

  it.each<[string, number, unknown, ReturnType<typeof header>]>([
    [
      'details',
      200,
      details(),
      { providers: ['Slack'], agent: 'Agent: support-agent', error: null },
    ],
    [
      'error',
      500,
      { error: 'internal', message: 'Support failure' },
      {
        providers: [],
        agent: null,
        error: 'Could not load the channel details: Support failure',
      },
    ],
  ])(
    'never shows the %s of the header of a channel under another one',
    async (_case, status, body, first) => {
      const page = render(<ExternalChannelPeoplePage />)
      const go = (name: string) => {
        navigation.name = name
        page.rerender(<ExternalChannelPeoplePage />)
      }
      // What the first channel answers would be on screen, were it still open.
      await answer(read('details'), status, body)
      expect(header()).toEqual(first)

      go('sales-bot')
      expect(header()).toEqual(EMPTY_HEADER)
      go('support-bot')
      go('sales-bot')
      expect(screen.getByRole('heading', { name: 'sales-bot' })).toBeInTheDocument()

      await answer(
        read('details', 4),
        200,
        details({ hostRef: 'sales-agent', teamsSettings: { appId: 'app-1' } })
      )
      // The second opening of the first channel answers last.
      expect(read('details', 3).channel).toBe('support-bot')
      await answer(read('details', 3), status, body)

      expect(header()).toEqual({
        providers: ['Microsoft Teams'],
        agent: 'Agent: sales-agent',
        error: null,
      })
    }
  )

  it('never shows an older answer over a newer one for the same channel', async () => {
    const page = render(<ExternalChannelPeoplePage />)
    for (const name of ['sales-bot', 'support-bot']) {
      navigation.name = name
      page.rerender(<ExternalChannelPeoplePage />)
    }
    // The second opening of the channel has requests of its own.
    expect(reads.map(({ channel }) => channel)).toEqual([
      ...Array(3).fill('support-bot'),
      ...Array(3).fill('sales-bot'),
      ...Array(3).fill('support-bot'),
    ])
    await answer(read('details', 3), 200, details({ hostRef: 'newer-agent' }))
    await answer(read('linked-people', 3), 200, {
      items: [person({ name: 'Newer' })],
      more: false,
    })
    await answer(read('unlinked-senders', 3), 200, {
      items: [sender({ providerAccountId: 'UNEW' })],
      more: false,
    })
    await answer(read('details'), 200, details({ hostRef: 'older-agent' }))
    await answer(read('linked-people'), 200, { items: [person({ name: 'Older' })], more: false })
    await answer(read('unlinked-senders'), 500, { error: 'internal', message: 'Older failure' })

    expect(header()).toEqual({ providers: [], agent: 'Agent: newer-agent', error: null })
    expect(cells(linkedTable()).map(row => row[0])).toEqual(['Newer'])
    expect(cells(sendersTable()).map(row => row[0])).toEqual(['UNEW'])
  })
})
