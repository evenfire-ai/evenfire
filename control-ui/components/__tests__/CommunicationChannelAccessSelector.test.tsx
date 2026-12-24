import React, { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  type AdminUser,
  type AgentUser,
  type HostResource,
  getAdminTeams,
  getAdminUsers,
  getAgentTeams,
  getAgentUsers,
} from '../../lib/api'
import {
  type ChannelAccessState,
  type StoredChannelAccess,
  changeAccessAgent,
  resetChannelAccess,
} from '../../lib/communicationChannelAccess'
import { CommunicationChannelAccessSelector } from '../CommunicationChannelAccessSelector'
import { useChannelAccess } from '../CommunicationChannelAccessSelector/hooks'

vi.mock('../../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../../lib/api')>('../../lib/api')
  return {
    ...actual,
    getAdminTeams: vi.fn(),
    getAdminUsers: vi.fn(),
    getAgentTeams: vi.fn(),
    getAgentUsers: vi.fn(),
  }
})

const ALL_SELECTED = /^Everyone who has the agent is selected\. Remove the people and teams/
const NOBODY = 'Nobody can talk to the agent in this channel until you add a person or a team.'
const WITHOUT_ACCESS = 'In this channel without direct access to the agent'
const holdersFailed = (agent: string) => `Could not load who has the agent ${agent}.`

function person(id: string): AgentUser {
  return { id, email: `${id}@example.com`, name: null, displayName: `Person ${id}` }
}
function admin(id: string): AdminUser {
  return { ...person(id), picture: null, activeTeamCount: 0 }
}

/** Direct holders of each agent. */
const HOLDERS: Record<string, { users: string[]; teams: string[] }> = {
  'agent-a': { users: ['a1', 'a2'], teams: ['ops'] },
  'agent-b': { users: ['b1'], teams: [] },
}
const TEAMS = ['ops', 'sales']
/** The first page of active members, and a person only a search reaches. */
const FIRST_PAGE = ['a1', 'a2', 'b1', 'x1']
const BEYOND_FIRST_PAGE = 'zed'

let access: ChannelAccessState
let ready: boolean

/** The wiring of a channel page, without the page. */
function Harness({
  stored,
  disabled = false,
  host,
}: {
  stored: StoredChannelAccess | null
  disabled?: boolean
  host?: HostResource
}) {
  const [shown, setShown] = useState(true)
  const editor = useChannelAccess(shown, '')
  const { setAccess } = editor
  React.useEffect(() => {
    setAccess(current =>
      stored ? resetChannelAccess(stored, false) : changeAccessAgent(current, 'agent-a')
    )
  }, [setAccess, stored])
  access = editor.access
  ready = editor.ready
  return (
    <>
      {['agent-a', 'agent-b'].map(agent => (
        <button
          key={agent}
          type="button"
          onClick={() => setAccess(current => changeAccessAgent(current, agent))}
        >
          Choose {agent}
        </button>
      ))}
      <button type="button" onClick={() => setShown(current => !current)}>
        Toggle step
      </button>
      <button type="button" onClick={() => stored && setAccess(resetChannelAccess(stored, false))}>
        Reset
      </button>
      {shown ? (
        <CommunicationChannelAccessSelector
          editor={editor}
          agentHost={host}
          disabled={disabled}
          provider="slack"
        />
      ) : null}
    </>
  )
}

function listChannel(users: string[], teams: string[] = []): StoredChannelAccess {
  return { hostRef: 'agent-a', mode: 'members', users, teams }
}
function openChannel(users: string[] = []): StoredChannelAccess {
  return { hostRef: 'agent-a', mode: 'workspace', users, teams: [] }
}

const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }))
const chooseMode = (name: string) => fireEvent.click(screen.getByRole('radio', { name }))
const EVERYONE = 'Everyone in Evenfire'
const SELECTED = 'Only selected members and teams'
/** The access is loaded, its holders arrived, and a missing list started. */
const settled = () =>
  waitFor(() => {
    expect(access.hostRef).not.toBe('')
    expect(ready).toBe(true)
  })

beforeEach(() => {
  vi.mocked(getAgentUsers).mockImplementation(async agent => ({
    items: HOLDERS[agent].users.map(person),
    activeMembersWithoutAgent: 3,
  }))
  vi.mocked(getAgentTeams).mockImplementation(async agent => ({
    items: HOLDERS[agent].teams.map(id => ({ id, name: `Team ${id}` })),
  }))
  vi.mocked(getAdminTeams).mockResolvedValue({
    items: TEAMS.map(id => ({ id, name: `Team ${id}`, memberCount: 1 })),
  })
  vi.mocked(getAdminUsers).mockImplementation(async (q = '') => ({
    items: (q ? [...FIRST_PAGE, BEYOND_FIRST_PAGE, 'retired'] : FIRST_PAGE)
      .filter(id => !q || id.includes(q))
      .map(id => ({ ...admin(id), lifecycleState: id === 'retired' ? 'retired' : 'active' })),
  }))
})

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

describe('stored entries without direct access', () => {
  it('shows them with Give access and Remove, and drops none on load', async () => {
    render(<Harness stored={listChannel(['a1', 'gone'], ['sales'])} />)
    await settled()

    const section = await screen.findByRole('region', { name: WITHOUT_ACCESS })
    expect(getAgentUsers).toHaveBeenCalledWith('agent-a', expect.anything())
    expect(within(section).getByText('gone')).toBeVisible()
    expect(await within(section).findByText('Team sales (team)')).toBeVisible()
    expect(within(section).queryByText('Person a1')).not.toBeInTheDocument()
    expect(access).toMatchObject({ users: ['a1', 'gone'], teams: ['sales'], grantUsers: [] })

    press('Give access to gone')
    press('Give access to Team sales')
    expect(access).toMatchObject({ grantUsers: ['gone'], grantTeams: ['sales'] })
    expect(within(section).getAllByText('Gets the agent with this save')).toHaveLength(2)

    // Removing an entry removes its mark.
    press('Remove gone from this channel')
    expect(access).toMatchObject({ users: ['a1'], grantUsers: [], grantTeams: ['sales'] })
  })

  it('names an entry by its id, a retired person included', async () => {
    render(<Harness stored={listChannel(['retired'])} />)
    const section = await screen.findByRole('region', { name: WITHOUT_ACCESS })
    expect(await within(section).findByText('Person retired')).toBeVisible()
    // Looked up without the active filter, which leaves retired people out.
    expect(getAdminUsers).toHaveBeenCalledWith('retired')
  })

  it('keeps the focus in the access step when a press takes its button away', async () => {
    const user = userEvent.setup()
    render(<Harness stored={listChannel(['a1', 'gone', 'x1'], ['sales'])} />)
    await settled()
    const button = (name: string) => screen.getByRole('button', { name })
    await screen.findByRole('button', { name: 'Remove Person x1 from this channel' })
    await screen.findByRole('button', { name: 'Remove Team sales from this channel' })

    await user.click(button('Give access to Person x1'))
    expect(access.grantUsers).toEqual(['x1'])
    expect(button('Remove Person x1 from this channel')).toHaveFocus()

    // The next entry, the previous one after the last, and then the picker.
    await user.click(button('Remove Person x1 from this channel'))
    expect(button('Remove Team sales from this channel')).toHaveFocus()
    await user.click(button('Remove Team sales from this channel'))
    expect(button('Remove gone from this channel')).toHaveFocus()
    await user.click(button('Remove gone from this channel'))
    expect(access).toMatchObject({ users: ['a1'], teams: [] })
    const search = screen.getByRole('textbox', { name: 'Search members...' })
    expect(search).toHaveFocus()

    await user.click(button('Remove all'))
    expect(access.users).toEqual([])
    expect(search).toHaveFocus()
  })

  it('offers only Remove for a person who is no longer active', async () => {
    render(<Harness stored={listChannel(['retired', 'x1'])} />)
    const section = await screen.findByRole('region', { name: WITHOUT_ACCESS })
    expect(await within(section).findByText('Person retired')).toBeVisible()
    expect(within(section).getAllByText('No longer active')).toHaveLength(1)
    expect(
      within(section)
        .getAllByRole('button')
        .map(button => button.getAttribute('aria-label'))
    ).toEqual([
      'Remove Person retired from this channel',
      'Give access to Person x1',
      'Remove Person x1 from this channel',
    ])

    press('Remove Person retired from this channel')
    expect(access.users).toEqual(['x1'])
  })

  it('keeps an entry on screen under its id when its name cannot be loaded', async () => {
    vi.mocked(getAdminUsers).mockImplementation(async (q = '') => {
      if (q === 'gone') throw new Error('lookup failed')
      return { items: [] }
    })
    render(<Harness stored={listChannel(['gone'])} />)
    const section = await screen.findByRole('region', { name: WITHOUT_ACCESS })
    await waitFor(() => expect(getAdminUsers).toHaveBeenCalledWith('gone'))
    expect(within(section).getByText('gone')).toBeVisible()
    expect(access.users).toEqual(['gone'])
  })

  it('says what adding and removing does, other channels of the agent included', async () => {
    render(<Harness stored={listChannel(['a1'])} />)
    await settled()
    expect(
      screen.getByText(
        /if they are still listed in another channel of this agent, or the agent has a channel open to everyone, they can use that one too/
      )
    ).toBeVisible()
  })
})

describe('the picker', () => {
  it('scrolls the selected people in their own area, each one within reach', async () => {
    const user = userEvent.setup()
    render(<Harness stored={listChannel(['a1', 'a2'])} />)
    await settled()
    const selected = await screen.findByLabelText('Selected members')
    expect(selected).toHaveClass('cu-selection-dropdown__chips--scroll')
    const rule = readFileSync(resolve(__dirname, '../../app/globals.css'), 'utf8').match(
      /\.cu-selection-dropdown__chips--scroll \{([^}]*)\}/
    )?.[1]
    expect(rule).toMatch(/max-height:/)
    expect(rule).toMatch(/overflow-y: auto/)

    within(selected).getByRole('button', { name: 'Remove Person a1' }).focus()
    await user.tab()
    expect(within(selected).getByRole('button', { name: 'Remove Person a2' })).toHaveFocus()
  })

  it('leaves the focus on the mode and on the tab that show it', async () => {
    const user = userEvent.setup()
    // A focus that is taken with a timer arrives before this one ends.
    const timersRun = () => act(() => new Promise<void>(done => setTimeout(done, 20)))
    render(<Harness stored={openChannel()} />)
    await settled()

    await user.click(screen.getByRole('radio', { name: SELECTED }))
    expect(await screen.findByRole('textbox', { name: 'Search members...' })).toBeVisible()
    await timersRun()
    expect(screen.getByRole('radio', { name: SELECTED })).toHaveFocus()

    const teams = screen.getByRole('tab', { name: /^Teams/ })
    await user.click(teams)
    expect(screen.getByRole('textbox', { name: 'Search teams...' })).toBeVisible()
    await timersRun()
    expect(teams).toHaveFocus()
  })

  it('marks a person or team without direct access, and not a holder', async () => {
    render(<Harness stored={listChannel(['a1'])} />)
    await settled()
    fireEvent.click(await screen.findByRole('option', { name: 'Person x1' }))
    expect(access).toMatchObject({ users: ['a1', 'x1'], grantUsers: ['x1'] })
    fireEvent.click(screen.getByRole('option', { name: 'Person a2' }))
    expect(access).toMatchObject({ users: ['a1', 'x1', 'a2'], grantUsers: ['x1'] })

    fireEvent.click(screen.getByRole('tab', { name: 'Teams (0)' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Team sales' }))
    fireEvent.click(screen.getByRole('option', { name: 'Team ops' }))
    expect(access).toMatchObject({ teams: ['sales', 'ops'], grantTeams: ['sales'] })

    // Clearing an option drops its mark too.
    fireEvent.click(screen.getByRole('option', { name: 'Team sales' }))
    expect(access).toMatchObject({ teams: ['ops'], grantTeams: [] })
  })

  it('searches active members on the server beyond the first page', async () => {
    render(<Harness stored={listChannel(['a1'])} />)
    await settled()
    await screen.findByRole('option', { name: 'Person x1' })
    expect(screen.queryByRole('option', { name: 'Person zed' })).not.toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Members'), { target: { value: 'zed' } })
    fireEvent.click(await screen.findByRole('option', { name: 'Person zed' }))
    expect(getAdminUsers).toHaveBeenCalledWith('zed', { active: true })
    expect(access).toMatchObject({ users: ['a1', 'zed'], grantUsers: ['zed'] })
  })

  it('removes all the entries of one tab only', async () => {
    render(<Harness stored={listChannel(['a1', 'a2'], ['ops'])} />)
    await settled()
    press('Remove all')
    expect(access).toMatchObject({ users: [], teams: ['ops'] })
    expect(screen.queryByText(NOBODY)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: 'Teams (1)' }))
    press('Remove all')
    expect(access.teams).toEqual([])
    expect(screen.getByText(NOBODY)).toBeVisible()
  })

  it('changes nothing while the page is saving', async () => {
    const stored = listChannel(['a1'])
    const { rerender } = render(<Harness stored={stored} />)
    await settled()
    const option = await screen.findByRole('option', { name: 'Person x1' })
    rerender(<Harness stored={stored} disabled />)
    fireEvent.click(option)
    expect(access.users).toEqual(['a1'])
    rerender(<Harness stored={stored} />)
    fireEvent.click(option)
    expect(access.users).toEqual(['a1', 'x1'])
  })
})

describe('start of the list', () => {
  it('starts with every holder when an open channel is restricted, once', async () => {
    render(<Harness stored={openChannel(['old-entry'])} />)
    chooseMode(SELECTED)
    // Before the holders arrive, the entry left from an earlier list is not shown.
    expect(screen.getByRole('tab', { name: 'Members (0)' })).toBeVisible()
    expect(screen.queryByText('old-entry')).not.toBeInTheDocument()
    expect(await screen.findByText(ALL_SELECTED)).toBeVisible()
    expect(access).toMatchObject({ users: ['a1', 'a2'], teams: ['ops'], grantUsers: [] })

    // Later edits stay, also when the mode is switched away and back.
    press('Remove Person a2')
    chooseMode(EVERYONE)
    chooseMode(SELECTED)
    await settled()
    expect(access).toMatchObject({ users: ['a1'], teams: ['ops'] })
    expect(screen.queryByText(ALL_SELECTED)).not.toBeInTheDocument()
  })

  it('keeps the stored list when the mode is switched away and back', async () => {
    render(<Harness stored={listChannel(['a1'])} />)
    await settled()
    chooseMode(EVERYONE)
    expect(screen.getByText(/Shared connectors of this agent can be used/)).toBeVisible()
    chooseMode(SELECTED)
    expect(access.users).toEqual(['a1'])
    expect(screen.queryByText(ALL_SELECTED)).not.toBeInTheDocument()
  })

  it('starts again on every agent change: agent A, B and A again', async () => {
    render(<Harness stored={listChannel(['a1'])} />)
    await settled()
    press('Choose agent-b')
    expect(access).toMatchObject({ users: [], listStart: 'notStarted' })
    expect(ready).toBe(false)
    await settled()
    expect(access).toMatchObject({ users: ['b1'], teams: [], listStart: 'holders' })
    expect(screen.getByText(ALL_SELECTED)).toBeVisible()

    press('Choose agent-a')
    await settled()
    expect(access).toMatchObject({ users: ['a1'], teams: [], listStart: 'stored' })
  })

  it('starts with the holders again on A, B, A of an open channel', async () => {
    render(<Harness stored={openChannel()} />)
    await settled()
    chooseMode(SELECTED)
    await settled()
    press('Remove all')
    press('Choose agent-b')
    await settled()
    press('Choose agent-a')
    await settled()
    expect(access).toMatchObject({ users: ['a1', 'a2'], teams: ['ops'] })
  })

  it('ignores the holders of the previous agent when they arrive late', async () => {
    let answerA!: (value: { items: AgentUser[] }) => void
    vi.mocked(getAgentUsers).mockImplementation(agent =>
      agent === 'agent-a'
        ? new Promise(resolve => {
            answerA = resolve
          })
        : Promise.resolve({ items: [person('b1')] })
    )
    render(<Harness stored={null} />)
    chooseMode(SELECTED)
    await waitFor(() => expect(getAgentUsers).toHaveBeenCalledWith('agent-a', expect.anything()))
    press('Choose agent-b')
    await settled()
    await act(async () => answerA({ items: [person('a1')] }))
    expect(access).toMatchObject({ hostRef: 'agent-b', users: ['b1'] })
  })

  it('shows a failed load, drops nothing and does not start a list', async () => {
    vi.mocked(getAgentUsers).mockRejectedValue(new Error('holders failed'))
    render(<Harness stored={listChannel(['a1', 'gone'])} />)
    expect(await screen.findByRole('alert')).toHaveTextContent(holdersFailed('agent-a'))
    // A stored list was seen, so it can still be saved as it is.
    expect(ready).toBe(true)
    expect(access.users).toEqual(['a1', 'gone'])
    await waitFor(() =>
      expect(screen.getByLabelText('Selected members')).toHaveTextContent('Person a1')
    )
    expect(screen.getByLabelText('Selected members')).toHaveTextContent('gone')

    press('Choose agent-b')
    await waitFor(() => expect(getAgentUsers).toHaveBeenCalledWith('agent-b', expect.anything()))
    expect(await screen.findByRole('alert')).toHaveTextContent(holdersFailed('agent-b'))
    expect(ready).toBe(false)
    expect(access.listStart).toBe('notStarted')
    expect(screen.queryByText(NOBODY)).not.toBeInTheDocument()
  })

  it('loads the holders again with Retry and keeps what was typed', async () => {
    vi.mocked(getAgentUsers).mockRejectedValueOnce(new Error('holders failed'))
    render(<Harness stored={listChannel(['a1'])} />)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(holdersFailed('agent-a'))
    fireEvent.change(screen.getByRole('textbox', { name: 'Search members...' }), {
      target: { value: 'Person' },
    })
    expect(getAgentUsers).toHaveBeenCalledTimes(1)

    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))

    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(getAgentUsers).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('textbox', { name: 'Search members...' })).toHaveValue('Person')
    expect(access.users).toEqual(['a1'])
  })

  it('sets the consequences of an open channel apart from the lines that explain it', async () => {
    render(<Harness stored={openChannel()} />)
    const missing = await screen.findByText(/^3 active members do not have this agent personally/)
    expect(missing).toHaveClass('cu-banner--warning')
    expect(screen.getByText(/^Everyone who has the agent agent-a can talk to it here/)).toHaveClass(
      'cu-muted'
    )
    expect(screen.getByText(/^Shared connectors of this agent/)).toHaveClass('cu-muted')
  })

  it('loads the holders again after a reset with the same values and after reopening', async () => {
    render(<Harness stored={openChannel()} />)
    expect(
      await screen.findByText(/^3 active members do not have this agent personally/)
    ).toBeVisible()
    vi.mocked(getAgentUsers).mockClear()
    vi.mocked(getAgentUsers).mockResolvedValue({
      items: ['a1', 'a2', 'x1'].map(person),
      activeMembersWithoutAgent: 1,
    })
    press('Reset')
    expect(
      screen.queryByText(/active members? do(es)? not have this agent/)
    ).not.toBeInTheDocument()
    expect(
      await screen.findByText(
        '1 active member does not have this agent personally. Without it through a team, they cannot talk here.'
      )
    ).toBeVisible()
    expect(getAgentUsers).toHaveBeenCalledTimes(1)

    press('Toggle step')
    press('Toggle step')
    expect(ready).toBe(false)
    await settled()
    expect(getAgentUsers).toHaveBeenCalledTimes(2)
  })
})

describe('approval line', () => {
  const AGGRESSIVE = /^This channel runs in aggressive mode/
  const SETTINGS = /^In this channel the agent follows its approval settings/
  it.each([
    ['no approval block', {}, AGGRESSIVE],
    ['a ceiling of allow_all', { approval: { modeCeiling: 'allow_all' } }, AGGRESSIVE],
    ['a lower ceiling', { approval: { modeCeiling: 'auto' } }, SETTINGS],
    [
      'mode changes off',
      { approval: { channels: { slack: { allowModeChange: false } } } },
      SETTINGS,
    ],
    ['designated approvers', { approval: { defaultPolicy: 'designated_approvers' } }, SETTINGS],
  ])('follows the Host with %s', async (_label, spec, text) => {
    render(<Harness stored={openChannel()} host={{ metadata: { name: 'agent-a' }, spec }} />)
    await settled()
    expect(screen.getByText(text)).toBeVisible()
    // Tools that run without approval are a warning; the usual settings are not.
    expect(screen.getByText(text)).toHaveClass(
      text === AGGRESSIVE ? 'cu-banner--warning' : 'cu-muted'
    )
  })
})
