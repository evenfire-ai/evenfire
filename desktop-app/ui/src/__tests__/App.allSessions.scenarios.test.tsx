// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { SIDEBAR_SESSION_PREVIEW_LIMIT } from '@constants/navigation'
import { CATALOG_PAGE_LIMIT } from '@constants/sessionCatalog'
import { deferred } from '@hooks/domain/__tests__/__fixtures__/catalogFixtures'
import type { MockClerum } from '@hooks/domain/__tests__/__fixtures__/mockClerum'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import type { CatalogSessionsQuery } from '../../../src/types'
import {
  A,
  B,
  X,
  Y,
  Z,
  addChats,
  blankTabsCreatedSince,
  bootApp,
  catalogRowsFor,
  formatTimeline,
  installShellBridge,
  serveAccessCatalog,
  setUpShellEnvironment,
  settle,
  tearDownShellEnvironment,
} from './__fixtures__/appShellHarness'
import type { AppRecorder, AppSnapshot } from './__fixtures__/appViewModelRecorder'

/**
 * The All sessions tab over the full `App` (real coordinator, `window.clerum`
 * mocked at the IPC boundary). Each scenario asserts what the user sees: the
 * active tab, the rows of the table, the drawer, and that no blank chat appears.
 */
const recorder = vi.hoisted(
  (): AppRecorder => ({
    timeline: [],
    step: 'boot',
  })
)

vi.mock('@hooks/useAppController', async importOriginal => {
  const mod = await importOriginal<typeof import('@hooks/useAppController')>()
  const { recordingUseAppController } = await import('./__fixtures__/appViewModelRecorder')
  return { ...mod, useAppController: recordingUseAppController(mod.useAppController, recorder) }
})

type ShellBridge = ReturnType<typeof installShellBridge>

function mark(step: string) {
  recorder.step = step
}

function latest(): AppSnapshot {
  return recorder.timeline.at(-1)!
}

function expectState(label: string, actual: unknown, expected: unknown) {
  expect(actual, formatTimeline(recorder, label)).toEqual(expected)
}

/** Older chats of B, the oldest sessions of the sidebar list. */
const OLDER_CHATS_OF_B = Array.from(
  // X, Y, Z and the three of A below, plus these, outgrow the sidebar preview by one.
  { length: SIDEBAR_SESSION_PREVIEW_LIMIT + 1 - 6 },
  (_, index) => ({
    agentRef: B as typeof B,
    id: `chat-b${index + 1}`,
    title: `Chat B${index + 1}`,
    at: new Date(Date.UTC(2026, 9, 30 - index, 10)).toISOString(),
  })
)

/**
 * Three older chats of A (five in all, a full New chat preview of A), and older
 * chats of B so the sidebar has one session more than it previews and shows
 * "Show all".
 */
function addOlderChatsOfA() {
  addChats([
    { agentRef: A, id: 'chat-a3', title: 'Chat A3', at: '2026-11-10T10:00:00.000Z' },
    { agentRef: A, id: 'chat-a4', title: 'Chat A4', at: '2026-11-09T10:00:00.000Z' },
    { agentRef: A, id: 'chat-a5', title: 'Chat A5', at: '2026-11-08T10:00:00.000Z' },
    ...OLDER_CHATS_OF_B,
  ])
}

function sidebarRowButton(agentRef: string, chatId: string) {
  const row = document.querySelector<HTMLElement>(
    `[data-testid="latest-session-row"][data-agent-ref="${agentRef}"][data-chat-id="${chatId}"]`
  )
  expect(row, formatTimeline(recorder, `sidebar row ${agentRef}/${chatId}`)).toBeTruthy()
  return within(row!).getByRole('button', { name: /^Open / })
}

function tableRow(agentRef: string, chatId: string) {
  return document.querySelector<HTMLElement>(
    `[data-testid="agent-chat-row"][data-agent-ref="${agentRef}"][data-chat-id="${chatId}"]`
  )
}

/** `agentRef/chatId` of every All sessions row, in display order. */
function tableRows() {
  return [...document.querySelectorAll<HTMLElement>('[data-testid="agent-chat-row"]')].map(
    row => `${row.dataset.agentRef}/${row.dataset.chatId}`
  )
}

function agentSelect() {
  return screen.getByRole('combobox', { name: 'Agent' }) as HTMLSelectElement
}

function drawerVisible() {
  return document.querySelector('.content-panel--chat-drawer-open') !== null
}

function activeTab() {
  return recorder.vm!.activeWorkspaceTab
}

function sessionsTabs() {
  return recorder.vm!.workspaceTabs.tabs.filter(tab => tab.kind === 'sessions')
}

async function openChatFromSidebar(agentRef: string, chatId: string) {
  mark(`open-${chatId}`)
  fireEvent.click(sidebarRowButton(agentRef, chatId))
  await settle()
  const s = latest()
  expectState(
    `open ${chatId}`,
    [s.selectedAgent, s.activeChatId, s.navItem],
    [agentRef, chatId, 'chat']
  )
  return s.activeTabId
}

function clickShowAll() {
  const index = recorder.timeline.length
  mark('show-all')
  fireEvent.click(screen.getByRole('button', { name: 'Show all' }))
  return index
}

function clickStripTab(tabId: string | null) {
  const select = document.querySelector<HTMLElement>(
    `[data-workspace-tab-id="${tabId}"] .chat-view-tab__select`
  )
  expect(select, formatTimeline(recorder, `strip tab ${tabId}`)).toBeTruthy()
  fireEvent.click(select!)
}

async function openFilesWithDrawer() {
  mark('files')
  fireEvent.click(screen.getByTestId('nav-files'))
  await settle()
  expectState('files', latest().navItem, 'files')
  mark('open-drawer')
  fireEvent.click(screen.getByTestId('chat-drawer-toggle'))
  await settle()
  expect(drawerVisible(), formatTimeline(recorder, 'drawer over Files')).toBe(true)
}

/** Holds session catalog reads while held (boot reads answer). */
function holdCatalogReads(bridge: ShellBridge) {
  const server = (bridge as unknown as MockClerum).catalogServer
  return {
    setHold: (value: boolean) => server.holdCalls(value),
    pending: () => server.pending(),
  }
}

/** Moves the clock past the feeds' 30 s head cooldown. */
function expireCatalogCache() {
  const realNow = Date.now.bind(Date)
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 60_000)
}

/** Transcript loads (server and local) issued since `mark`. */
function transcriptLoadsSince(
  bridge: ShellBridge,
  since: { rpc: number; local: number }
): string[] {
  const rpc = (bridge.rpc.loadSessionMessages.mock.calls as unknown[][])
    .slice(since.rpc)
    .map(call => `rpc:${String(call[1])}/${String(call[2])}`)
  const local = (bridge.chat.loadMessages.mock.calls as unknown[][])
    .slice(since.local)
    .map(call => `local:${String(call[0])}/${String(call[1])}`)
  return [...rpc, ...local]
}

function transcriptMark(bridge: ShellBridge) {
  return {
    rpc: bridge.rpc.loadSessionMessages.mock.calls.length as number,
    local: bridge.chat.loadMessages.mock.calls.length as number,
  }
}

describe('All sessions tab', () => {
  beforeEach(() => {
    setUpShellEnvironment(recorder)
  })

  afterEach(async () => {
    await tearDownShellEnvironment()
  })

  it('S-2: "Show all" with X active opens the single sessions tab, keeps the agent and creates no blank', async () => {
    installShellBridge()
    addOlderChatsOfA()
    await bootApp()
    await openChatFromSidebar(A, X)
    const tabsBefore = latest().tabs

    const clickIndex = clickShowAll()
    await settle()

    const final = latest()
    expectState(
      'S-2',
      {
        navItem: final.navItem,
        activeKind: activeTab()?.kind,
        sessionsTabs: sessionsTabs().map(tab => tab.sessions),
        tabs: final.tabs,
        selectedAgent: final.selectedAgent,
        blankTabsCreated: blankTabsCreatedSince(recorder, clickIndex, tabsBefore),
        rows: tableRows(),
        filter: agentSelect().value,
      },
      {
        navItem: 'sessions',
        activeKind: 'sessions',
        sessionsTabs: [{ agentFilter: null }],
        tabs: `${tabsBefore} ${final.activeTabId}:sessions`,
        selectedAgent: A,
        blankTabsCreated: [],
        rows: [
          `${A}/${X}`,
          `${A}/${Y}`,
          `${B}/${Z}`,
          `${A}/chat-a3`,
          `${A}/chat-a4`,
          `${A}/chat-a5`,
          ...OLDER_CHATS_OF_B.map(chat => `${B}/${chat.id}`),
        ],
        filter: '',
      }
    )
  })

  it('reveal of the sessions tab from the strip shows the list, not a chat', async () => {
    installShellBridge()
    addOlderChatsOfA()
    await bootApp()
    const xTabId = await openChatFromSidebar(A, X)
    clickShowAll()
    await settle()
    const sessionsTabId = latest().activeTabId

    mark('strip-x')
    clickStripTab(xTabId)
    await settle()
    expectState('back on X', [latest().activeTabId, latest().navItem], [xTabId, 'chat'])
    const tabsBefore = latest().tabs
    const revealIndex = recorder.timeline.length

    mark('strip-sessions')
    clickStripTab(sessionsTabId)
    await settle()

    const final = latest()
    expectState(
      'strip reveal of sessions',
      {
        activeTabId: final.activeTabId,
        navItem: final.navItem,
        tabs: final.tabs,
        blankTabsCreated: blankTabsCreatedSince(recorder, revealIndex, tabsBefore),
        listShown: tableRows().length,
      },
      {
        activeTabId: sessionsTabId,
        navItem: 'sessions',
        tabs: tabsBefore,
        blankTabsCreated: [],
        listShown: 6 + OLDER_CHATS_OF_B.length,
      }
    )
  })

  it('S-3: a catalog read of A resolved after "Show all" does not switch away from the list', async () => {
    const bridge = installShellBridge()
    const catalog = holdCatalogReads(bridge)
    addOlderChatsOfA()
    await bootApp()
    await openChatFromSidebar(A, X)

    expireCatalogCache()
    catalog.setHold(true)
    const loads = transcriptMark(bridge)
    clickShowAll()
    await settle(4)
    // The selection effect re-ran for A on the route change: its catalog read
    // is the one in flight.
    expect(
      catalog.pending().length,
      formatTimeline(recorder, 'catalog read in flight')
    ).toBeGreaterThan(0)

    mark('release-catalog')
    catalog.setHold(false)
    catalog.pending().forEach(call => call.release())
    await settle()

    const final = latest()
    expectState(
      'S-3',
      {
        navItem: final.navItem,
        activeKind: activeTab()?.kind,
        transcriptLoads: transcriptLoadsSince(bridge, loads),
      },
      { navItem: 'sessions', activeKind: 'sessions', transcriptLoads: [] }
    )
  })

  it('S-4: a row of the table opens its chat full screen with its transcript', async () => {
    const bridge = installShellBridge()
    addOlderChatsOfA()
    await bootApp()
    await openChatFromSidebar(A, X)
    clickShowAll()
    await settle()
    const tabsBefore = latest().tabs
    const loads = transcriptMark(bridge)
    const openIndex = recorder.timeline.length

    mark('open-y-from-table')
    fireEvent.click(within(tableRow(A, Y)!).getByRole('button', { name: 'Open Chat Y' }))
    await settle()

    const final = latest()
    expectState(
      'S-4',
      {
        navItem: final.navItem,
        activeTab: activeTab()?.chat,
        selectedAgent: final.selectedAgent,
        activeChatId: final.activeChatId,
        blankTabsCreated: blankTabsCreatedSince(recorder, openIndex, tabsBefore),
        yTranscriptLoaded: transcriptLoadsSince(bridge, loads).some(load =>
          load.endsWith(`${A}/${Y}`)
        ),
        drawer: drawerVisible(),
      },
      {
        navItem: 'chat',
        activeTab: { agentRef: A, chatId: Y },
        selectedAgent: A,
        activeChatId: Y,
        blankTabsCreated: [],
        yTranscriptLoaded: true,
        drawer: false,
      }
    )
  })

  it('S-5: "Show all" while a sidebar switch waits on setLastActive keeps the list active', async () => {
    const bridge = installShellBridge()
    addOlderChatsOfA()
    await bootApp()
    await openChatFromSidebar(A, X)

    const heldLastActive: Array<() => void> = []
    bridge.chat.setLastActive.mockImplementation(() => {
      const d = deferred<undefined>()
      heldLastActive.push(() => d.resolve(undefined))
      return d.promise
    })
    mark('open-y')
    fireEvent.click(sidebarRowButton(A, Y))
    await settle(2)
    expect(
      (bridge.chat.setLastActive.mock.calls as unknown[][]).some(
        call => call[0] === A && call[1] === Y
      ),
      formatTimeline(recorder, 'switch to Y parked on setLastActive')
    ).toBe(true)

    clickShowAll()
    await settle(2)
    mark('release-last-active')
    heldLastActive.splice(0).forEach(release => release())
    await settle()

    const final = latest()
    expectState(
      'S-5',
      {
        navItem: final.navItem,
        activeKind: activeTab()?.kind,
        shownChat: final.activeChatId === Y,
      },
      { navItem: 'sessions', activeKind: 'sessions', shownChat: false }
    )
  })

  it('S-11: Files + drawer, Chats, then "Show all" → list without drawer or blank; Files does not reopen the drawer', async () => {
    installShellBridge()
    addOlderChatsOfA()
    await bootApp()
    await openChatFromSidebar(A, X)
    await openFilesWithDrawer()
    const filesTabId = latest().activeTabId

    mark('chats')
    fireEvent.click(screen.getByTestId('nav-chat'))
    await settle()
    expectState('Chats to X', [latest().navItem, latest().activeChatId], ['chat', X])
    const tabsBefore = latest().tabs

    const clickIndex = clickShowAll()
    await settle()
    expectState(
      'S-11 on the list',
      {
        navItem: latest().navItem,
        drawer: drawerVisible(),
        blankTabsCreated: blankTabsCreatedSince(recorder, clickIndex, tabsBefore),
      },
      { navItem: 'sessions', drawer: false, blankTabsCreated: [] }
    )

    mark('strip-files')
    clickStripTab(filesTabId)
    await settle()
    expectState(
      'S-11 back on Files',
      {
        navItem: latest().navItem,
        drawer: drawerVisible(),
        blankTabsCreated: blankTabsCreatedSince(recorder, clickIndex, tabsBefore),
      },
      { navItem: 'files', drawer: false, blankTabsCreated: [] }
    )
  })

  it('S-12: cost of entering the list — one list load from the chat route, none from Files, none for a filter change', async () => {
    const bridge = installShellBridge()
    let generation = 0
    const advance = vi.fn(() => ++generation)
    bridge.gfs = { ...(bridge.gfs ?? {}), advanceUserNavigationGeneration: advance }
    addOlderChatsOfA()
    await bootApp()
    await openChatFromSidebar(A, X)

    const counts = () => ({
      getIndex: bridge.chat.getIndex.mock.calls.length as number,
      catalogReads: bridge.catalog.listSessions.mock.calls.length as number,
      advance: advance.mock.calls.length,
    })
    const delta = (before: ReturnType<typeof counts>) => {
      const after = counts()
      return {
        getIndex: after.getIndex - before.getIndex,
        catalogReads: after.catalogReads - before.catalogReads,
        advance: after.advance - before.advance,
      }
    }

    const fromChat = counts()
    clickShowAll()
    await settle()
    const chatDelta = delta(fromChat)
    expectState(
      'S-12 from chat',
      {
        navItem: latest().navItem,
        getIndex: chatDelta.getIndex,
        catalogReadsAtMostOne: chatDelta.catalogReads <= 1,
        advance: chatDelta.advance,
      },
      { navItem: 'sessions', getIndex: 1, catalogReadsAtMostOne: true, advance: 1 }
    )

    const fromFilter = counts()
    mark('filter-a')
    fireEvent.change(agentSelect(), { target: { value: A } })
    await settle()
    expectState(
      'S-12 filter change',
      { rows: tableRows().every(row => row.startsWith(`${A}/`)), ...delta(fromFilter) },
      { rows: true, getIndex: 0, catalogReads: 0, advance: 0 }
    )

    mark('files')
    fireEvent.click(screen.getByTestId('nav-files'))
    await settle()
    const fromFiles = counts()
    clickShowAll()
    await settle()
    expectState(
      'S-12 from Files',
      { navItem: latest().navItem, ...delta(fromFiles) },
      { navItem: 'sessions', getIndex: 0, catalogReads: 0, advance: 1 }
    )
  })

  it('the list revealed from the strip with the drawer open over Files, then a row, then Files → no drawer and no blank', async () => {
    installShellBridge()
    addOlderChatsOfA()
    await bootApp()
    await openChatFromSidebar(A, X)
    clickShowAll()
    await settle()
    const sessionsTabId = latest().activeTabId
    await openFilesWithDrawer()
    const filesTabId = latest().activeTabId

    mark('strip-sessions')
    clickStripTab(sessionsTabId)
    await settle()
    expectState('list revealed', [latest().navItem, drawerVisible()], ['sessions', false])
    const tabsBefore = latest().tabs
    const openIndex = recorder.timeline.length

    mark('open-y-from-table')
    fireEvent.click(within(tableRow(A, Y)!).getByRole('button', { name: 'Open Chat Y' }))
    await settle()
    expectState('Y full screen', [latest().navItem, latest().activeChatId], ['chat', Y])

    mark('strip-files')
    clickStripTab(filesTabId)
    await settle()
    expectState(
      'list revealed from the strip, back on Files',
      {
        navItem: latest().navItem,
        drawer: drawerVisible(),
        blankTabsCreated: blankTabsCreatedSince(recorder, openIndex, tabsBefore),
      },
      { navItem: 'files', drawer: false, blankTabsCreated: [] }
    )
  })

  it('the drawer over Files reopens on the new chat of the agent opened last from the list, and "Chats" focuses it', async () => {
    installShellBridge()
    addOlderChatsOfA()
    await bootApp()
    const bootBlank = activeTab()
    expectState('boot blank', bootBlank?.chat, { agentRef: A, chatId: null })

    clickShowAll()
    await settle()
    mark(`row-${Z}`)
    fireEvent.click(within(tableRow(B, Z)!).getByRole('button'))
    await settle()
    expectState('row of B', [latest().selectedAgent, latest().activeChatId], [B, Z])

    mark('new-chat')
    fireEvent.click(screen.getByTestId('nav-new-chat'))
    await settle()
    const blankOfB = activeTab()
    expectState('New chat of B', blankOfB?.chat, { agentRef: B, chatId: null })

    clickShowAll()
    await settle()
    const drawerIndex = recorder.timeline.length
    const tabsBefore = latest().tabs
    await openFilesWithDrawer()

    const chatOf = (id: string | undefined) =>
      recorder.vm!.workspaceTabs.tabs.find(tab => tab.id === id)?.chat
    expectState(
      'drawer reopened',
      {
        navItem: latest().navItem,
        drawer: drawerVisible(),
        selectedAgent: latest().selectedAgent,
        activeChatId: latest().activeChatId,
        bootBlank: chatOf(bootBlank?.id),
        blankOfB: chatOf(blankOfB?.id),
        blankTabsCreated: blankTabsCreatedSince(recorder, drawerIndex, tabsBefore),
      },
      {
        navItem: 'files',
        drawer: true,
        selectedAgent: B,
        activeChatId: null,
        bootBlank: { agentRef: A, chatId: null },
        blankOfB: { agentRef: B, chatId: null },
        blankTabsCreated: [],
      }
    )

    mark('chats')
    fireEvent.click(screen.getByTestId('nav-chat'))
    await settle()
    expectState(
      '"Chats" after the drawer',
      {
        navItem: latest().navItem,
        activeTabId: activeTab()?.id,
        bootBlank: chatOf(bootBlank?.id),
      },
      {
        navItem: 'chat',
        activeTabId: blankOfB?.id,
        bootBlank: { agentRef: A, chatId: null },
      }
    )
  })

  it('S-13 (New chat part): New chat from the list opens full screen, never a drawer over the list', async () => {
    installShellBridge()
    addOlderChatsOfA()
    await bootApp()
    await openChatFromSidebar(A, X)
    clickShowAll()
    await settle()
    expectState('list open before New chat', activeTab()?.kind, 'sessions')

    mark('new-chat')
    fireEvent.click(screen.getByTestId('nav-new-chat'))
    await settle()

    const final = latest()
    expectState(
      'S-13 New chat',
      {
        navItem: final.navItem,
        activeTab: activeTab()?.chat,
        drawer: drawerVisible(),
      },
      { navItem: 'chat', activeTab: { agentRef: A, chatId: null }, drawer: false }
    )
  })
})

describe('All sessions labels and agent filter', () => {
  beforeEach(() => {
    setUpShellEnvironment(recorder)
  })

  afterEach(async () => {
    await tearDownShellEnvironment()
  })

  /**
   * A and B share the display name "Helper", and each has a session titled
   * "Plan" (the two newest), so both agent and session labels collide.
   */
  async function bootWithCollidingNames() {
    const bridge = installShellBridge()
    serveAccessCatalog(bridge, [
      { name: A, displayName: 'Helper' },
      { name: B, displayName: 'Helper' },
    ])
    addChats([
      { agentRef: A, id: 'a-plan', title: 'Plan', at: '2026-11-22T10:00:00.000Z' },
      { agentRef: B, id: 'b-plan', title: 'Plan', at: '2026-11-21T10:00:00.000Z' },
      { agentRef: A, id: 'chat-a3', title: 'Chat A3', at: '2026-11-10T10:00:00.000Z' },
      ...OLDER_CHATS_OF_B,
    ])
    await bootApp()
    // The catalog comes from the real producer, which loads asynchronously:
    // wait until the sidebar lists the sessions it unlocks.
    await waitFor(() =>
      expect(screen.getAllByTestId('latest-session-row')).toHaveLength(
        SIDEBAR_SESSION_PREVIEW_LIMIT
      )
    )
    await settle()
    return bridge
  }

  /** Switches team (the real refresh path) to a catalog with these agents. */
  async function switchTeamTo(
    bridge: ShellBridge,
    teamId: string,
    agents: Array<{ name: string; displayName?: string }>
  ) {
    serveAccessCatalog(bridge, agents)
    mark(`team-${teamId}`)
    await act(async () => {
      await recorder.vm!.handleEnsureTeamContext({ teamId })
    })
    await settle()
  }

  function sidebarSessionLabel(agentRef: string, chatId: string) {
    return sidebarRowButton(agentRef, chatId).getAttribute('aria-label')
  }

  function sidebarAgentLine(agentRef: string, chatId: string) {
    return sidebarRowButton(agentRef, chatId).querySelector('.nav-latest-session__agent')
      ?.textContent
  }

  function tableSessionLabel(agentRef: string, chatId: string) {
    return within(tableRow(agentRef, chatId)!).getByRole('button').getAttribute('aria-label')
  }

  function tableAgentCell(agentRef: string, chatId: string) {
    return tableRow(agentRef, chatId)!.querySelector('.all-sessions-row__agent')?.textContent
  }

  function tableSecondLine(agentRef: string, chatId: string) {
    return (
      tableRow(agentRef, chatId)!.querySelector('.all-sessions-row__secondary')?.textContent ?? null
    )
  }

  function surfaces() {
    return {
      plan: {
        sidebar: sidebarSessionLabel(A, 'a-plan'),
        table: tableSessionLabel(A, 'a-plan'),
        tableSecondLine: tableSecondLine(A, 'a-plan'),
      },
      x: {
        sidebarSession: sidebarSessionLabel(A, X),
        tableSession: tableSessionLabel(A, X),
        sidebarAgent: sidebarAgentLine(A, X),
        tableAgent: tableAgentCell(A, X),
        tableSecondLine: tableSecondLine(A, X),
      },
    }
  }

  it('S-15: the table and the sidebar label every shared row the same, with and without a filter, and follow a catalog refresh together', async () => {
    const bridge = await bootWithCollidingNames()
    clickShowAll()
    await settle()

    const collided = {
      plan: {
        sidebar: 'Open Plan (Helper (agent-a) · a-plan)',
        table: 'Open Plan (Helper (agent-a) · a-plan)',
        tableSecondLine: 'Helper (agent-a) · a-plan',
      },
      x: {
        sidebarSession: 'Open Chat X',
        tableSession: 'Open Chat X',
        sidebarAgent: 'Helper (agent-a)',
        tableAgent: 'Helper (agent-a)',
        tableSecondLine: null,
      },
    }
    expectState('S-15 colliding, no filter', surfaces(), collided)

    mark('filter-a')
    fireEvent.change(agentSelect(), { target: { value: A } })
    await settle()
    expectState('S-15 colliding, filter A', surfaces(), collided)

    await switchTeamTo(bridge, 'team-2', [
      { name: A, displayName: 'Helper' },
      { name: B, displayName: 'Other' },
    ])
    expectState(
      'S-15 after the refresh',
      {
        surfaces: surfaces(),
        filter: agentSelect().value,
        tab: activeTab()?.sessions,
        navItem: latest().navItem,
      },
      {
        surfaces: {
          plan: {
            sidebar: 'Open Plan (Helper · a-plan)',
            table: 'Open Plan (Helper · a-plan)',
            tableSecondLine: 'Helper · a-plan',
          },
          x: {
            sidebarSession: 'Open Chat X',
            tableSession: 'Open Chat X',
            sidebarAgent: 'Helper',
            tableAgent: 'Helper',
            tableSecondLine: null,
          },
        },
        filter: A,
        tab: { agentFilter: A },
        navItem: 'sessions',
      }
    )
  })

  it('a table row keeps its accessible name and is described by its Agent and Updated cells', async () => {
    await bootWithCollidingNames()
    clickShowAll()
    await settle()

    // What a screen reader announces for the row: its name, and as its
    // description the Agent and Updated columns that the name leaves out.
    const announced = (agentRef: string, chatId: string, name: string) => {
      const row = tableRow(agentRef, chatId)!
      const agentCell = row.querySelector('.all-sessions-row__agent')!.textContent
      const updatedCell = row.querySelector('.all-sessions-row__time')!.textContent
      const visibleCells = `${agentCell} ${updatedCell}`
      const described = within(row).queryByRole('button', { name, description: visibleCells })
      return { visibleCells, namedAndDescribed: described !== null }
    }

    expectState(
      'table row accessibility',
      {
        plan: announced(A, 'a-plan', 'Open Plan (Helper (agent-a) · a-plan)'),
        x: announced(A, X, 'Open Chat X'),
      },
      {
        plan: {
          visibleCells: expect.stringMatching(/^Helper \(agent-a\) \S/),
          namedAndDescribed: true,
        },
        x: {
          visibleCells: expect.stringMatching(/^Helper \(agent-a\) \S/),
          namedAndDescribed: true,
        },
      }
    )
  })

  it('a session past the sidebar preview shows its state badge in the table, described on the row without changing its name', async () => {
    const bridge = installShellBridge()
    addOlderChatsOfA()
    // Two sessions older than every session the sidebar previews, served only
    // by the catalog: one with a task running on its host, one idle.
    const catalogServer = (bridge as unknown as MockClerum).catalogServer
    const olderOnServer = [
      dbRow(B, 'chat-b-running', Date.parse('2026-10-02T10:00:00.000Z'), {
        title: 'Chat B running',
        state: 'processing',
        activeTaskId: 'task-1',
      }),
      dbRow(B, 'chat-b-idle', Date.parse('2026-10-01T10:00:00.000Z'), { title: 'Chat B idle' }),
    ]
    bridge.catalog.listSessions = vi.fn((query: CatalogSessionsQuery = {}) => {
      catalogServer.setRows([...catalogRowsFor(), ...olderOnServer])
      return catalogServer.listSessions(query)
    })
    await bootApp()
    await openChatFromSidebar(A, X)
    clickShowAll()
    await settle()

    // What the user sees on one table row, and what a screen reader announces
    // for it: its name and, as its description, the cells and badge it shows.
    const shown = (agentRef: string, chatId: string) => {
      const row = tableRow(agentRef, chatId)!
      const badges = [...row.querySelectorAll('.badge')].map(badge =>
        badge.getAttribute('aria-label')
      )
      const visible = [
        row.querySelector('.all-sessions-row__agent')!.textContent,
        row.querySelector('.all-sessions-row__time')!.textContent,
        ...badges,
      ].join(' ')
      const button = within(row).getByRole('button')
      return {
        inSidebar:
          document.querySelector(
            `[data-testid="latest-session-row"][data-agent-ref="${agentRef}"][data-chat-id="${chatId}"]`
          ) !== null,
        badges,
        name: button.getAttribute('aria-label'),
        describedByWhatItShows:
          within(row).queryByRole('button', { description: visible }) !== null,
      }
    }

    expectState(
      'state badges past the sidebar preview',
      {
        running: shown(B, 'chat-b-running'),
        idle: shown(B, 'chat-b-idle'),
      },
      {
        running: {
          inSidebar: false,
          badges: ['Running'],
          name: 'Open Chat B running',
          describedByWhatItShows: true,
        },
        idle: {
          inSidebar: false,
          badges: [],
          name: 'Open Chat B idle',
          describedByWhatItShows: true,
        },
      }
    )
  })

  it('S-17: filtering by one of two agents with the same name shows only its rows, also after the labels change; a team without it empties the list but keeps the filter', async () => {
    const bridge = await bootWithCollidingNames()
    clickShowAll()
    await settle()

    const optionTexts = () =>
      [...agentSelect().options].map(option => [option.value, option.textContent])
    expectState('S-17 options', optionTexts(), [
      ['', 'All agents'],
      [A, 'Helper (agent-a)'],
      [B, 'Helper (agent-b)'],
    ])

    mark('filter-a')
    fireEvent.change(agentSelect(), { target: { value: A } })
    await settle()
    const rowsOfA = [`${A}/a-plan`, `${A}/${X}`, `${A}/${Y}`, `${A}/chat-a3`]
    expectState('S-17 filter A', tableRows(), rowsOfA)

    await switchTeamTo(bridge, 'team-2', [
      { name: A, displayName: 'Helper' },
      { name: B, displayName: 'Other' },
    ])
    expectState(
      'S-17 after the labels change',
      { rows: tableRows(), filter: agentSelect().value },
      { rows: rowsOfA, filter: A }
    )

    await switchTeamTo(bridge, 'team-3', [{ name: B, displayName: 'Other' }])
    expectState(
      'S-17 team without A',
      {
        rows: tableRows(),
        empty: screen.queryByRole('heading', { name: 'No sessions' }) !== null,
        filter: agentSelect().value,
        selectedOption: agentSelect().selectedOptions[0]?.textContent,
        tab: activeTab()?.sessions,
        navItem: latest().navItem,
      },
      {
        rows: [],
        empty: true,
        filter: A,
        selectedOption: A,
        tab: { agentFilter: A },
        navItem: 'sessions',
      }
    )
  })

  it('S-20: with a filter applied the selector still offers the other agents, and "All agents" brings every row back', async () => {
    await bootWithCollidingNames()
    clickShowAll()
    await settle()
    mark('filter-a')
    fireEvent.change(agentSelect(), { target: { value: A } })
    await settle()
    expectState(
      'S-20 filtered',
      {
        options: [...agentSelect().options].map(option => option.value),
        rowsOfB: tableRows().filter(row => row.startsWith(`${B}/`)),
      },
      { options: ['', A, B], rowsOfB: [] }
    )

    mark('all-agents')
    fireEvent.change(agentSelect(), { target: { value: '' } })
    await settle()
    expectState(
      'S-20 all agents',
      { tab: activeTab()?.sessions, rows: tableRows() },
      {
        tab: { agentFilter: null },
        rows: [
          `${A}/a-plan`,
          `${B}/b-plan`,
          `${A}/${X}`,
          `${A}/${Y}`,
          `${B}/${Z}`,
          `${A}/chat-a3`,
          ...OLDER_CHATS_OF_B.map(chat => `${B}/${chat.id}`),
        ],
      }
    )
  })
})

describe('"View all" from New chat', () => {
  beforeEach(() => {
    setUpShellEnvironment(recorder)
  })

  afterEach(async () => {
    await tearDownShellEnvironment()
  })

  /** Six chats of A, one more than the New chat preview shows, so it offers "View all". */
  const CHATS_OF_A = [X, Y, 'chat-a3', 'chat-a4', 'chat-a5', 'chat-a6'].map(id => `${A}/${id}`)

  async function bootWithSixChatsOfA() {
    const bridge = installShellBridge()
    serveAccessCatalog(bridge, [
      { name: A, displayName: 'Alpha' },
      { name: B, displayName: 'Beta' },
    ])
    addOlderChatsOfA()
    addChats([{ agentRef: A, id: 'chat-a6', title: 'Chat A6', at: '2026-11-07T10:00:00.000Z' }])
    await bootApp()
    await waitFor(() =>
      expect(screen.getAllByTestId('latest-session-row')).toHaveLength(
        SIDEBAR_SESSION_PREVIEW_LIMIT
      )
    )
    await settle()
    return bridge
  }

  /** The New chat landing of the selected agent: its preview of latest sessions. */
  function landingButtons() {
    const card = document.querySelector<HTMLElement>('.agent-dedicated-sessions-card')
    expect(card, formatTimeline(recorder, 'New chat landing')).toBeTruthy()
    return within(card!)
      .queryAllByRole('button')
      .map(button => button.textContent)
      .filter(text => ['View all', 'Show more', 'Show less', 'Load more'].includes(text ?? ''))
  }

  function clickViewAll() {
    const index = recorder.timeline.length
    mark('view-all')
    fireEvent.click(screen.getByRole('button', { name: 'View all' }))
    return index
  }

  async function newChat() {
    mark('new-chat')
    fireEvent.click(screen.getByTestId('nav-new-chat'))
    await settle()
  }

  it('S-6: "View all" of A opens the list filtered to A, keeps the filter across a refresh, and reuses the single tab', async () => {
    await bootWithSixChatsOfA()
    await openChatFromSidebar(A, X)
    await newChat()
    expectState(
      'New chat of A',
      { activeTab: activeTab()?.chat, preview: tableRows(), footer: landingButtons() },
      {
        activeTab: { agentRef: A, chatId: null },
        preview: CHATS_OF_A.slice(0, 5),
        footer: ['View all'],
      }
    )
    const newChatTabId = latest().activeTabId
    const tabsBefore = latest().tabs

    const clickIndex = clickViewAll()
    await settle()
    expectState(
      'S-6 list of A',
      {
        navItem: latest().navItem,
        sessionsTabs: sessionsTabs().map(tab => tab.sessions),
        rows: tableRows(),
        filter: agentSelect().value,
        agentCell: tableRow(A, 'chat-a6')?.querySelector('.all-sessions-row__agent')?.textContent,
        blankTabsCreated: blankTabsCreatedSince(recorder, clickIndex, tabsBefore),
      },
      {
        navItem: 'sessions',
        sessionsTabs: [{ agentFilter: A }],
        rows: CHATS_OF_A,
        filter: A,
        agentCell: 'Alpha',
        blankTabsCreated: [],
      }
    )
    const sessionsTabId = latest().activeTabId

    addChats([
      { agentRef: A, id: 'chat-a-new', title: 'Chat A new', at: '2026-11-25T10:00:00.000Z' },
      { agentRef: B, id: 'chat-b-new', title: 'Chat B new', at: '2026-11-24T10:00:00.000Z' },
    ])
    mark('refresh')
    await act(async () => {
      await recorder.vm!.handleEnsureTeamContext({ teamId: 'team-2' })
    })
    await settle()
    expectState(
      'S-6 after the refresh',
      {
        navItem: latest().navItem,
        tab: activeTab()?.sessions,
        rows: tableRows(),
        filter: agentSelect().value,
        // The refresh reached the source: the new chat of B is listed without the filter.
        bInSidebar:
          document.querySelector(`[data-agent-ref="${B}"][data-chat-id="chat-b-new"]`) !== null,
      },
      {
        navItem: 'sessions',
        tab: { agentFilter: A },
        rows: [`${A}/chat-a-new`, ...CHATS_OF_A],
        filter: A,
        bInSidebar: true,
      }
    )

    mark('filter-b')
    fireEvent.change(agentSelect(), { target: { value: B } })
    await settle()
    mark('strip-new-chat')
    clickStripTab(newChatTabId)
    await settle()
    expectState('back on New chat of A', activeTab()?.chat, { agentRef: A, chatId: null })

    clickViewAll()
    await settle()
    expectState(
      'S-6 second View all',
      {
        activeTabId: latest().activeTabId,
        sessionsTabs: sessionsTabs().map(tab => tab.sessions),
        rows: tableRows(),
      },
      {
        activeTabId: sessionsTabId,
        sessionsTabs: [{ agentFilter: A }],
        rows: [`${A}/chat-a-new`, ...CHATS_OF_A],
      }
    )
  })

  it('C10: "View all" also appears when the server has more sessions of A than the five listed', async () => {
    const bridge = installShellBridge()
    addOlderChatsOfA()
    // The catalog holds more sessions of A than one page: older ones beyond
    // the local index, so the first page ends with a cursor.
    const catalogServer = (bridge as unknown as MockClerum).catalogServer
    const olderOnServer = Array.from({ length: CATALOG_PAGE_LIMIT }, (_, n) =>
      dbRow(A, `chat-a-old-${n}`, Date.parse('2026-10-01T10:00:00.000Z') - n * 60_000)
    )
    bridge.catalog.listSessions = vi.fn((query: CatalogSessionsQuery = {}) => {
      catalogServer.setRows([...catalogRowsFor(), ...olderOnServer])
      return catalogServer.listSessions(query)
    })
    await bootApp()
    await openChatFromSidebar(A, X)
    await newChat()
    expectState(
      'New chat of A with a server tail',
      { preview: tableRows(), footer: landingButtons() },
      {
        preview: [X, Y, 'chat-a3', 'chat-a4', 'chat-a5'].map(id => `${A}/${id}`),
        footer: ['View all'],
      }
    )
  })

  it('C10: "View all" is absent with exactly five chats of A and no server tail, and present with six local ones', async () => {
    installShellBridge()
    addOlderChatsOfA()
    await bootApp()
    await openChatFromSidebar(A, X)
    await newChat()
    expectState(
      'New chat of A with five chats',
      { preview: tableRows(), footer: landingButtons() },
      { preview: CHATS_OF_A.slice(0, 5), footer: [] }
    )

    addChats([{ agentRef: A, id: 'chat-a6', title: 'Chat A6', at: '2026-11-07T10:00:00.000Z' }])
    mark('refresh')
    await act(async () => {
      await recorder.vm!.handleEnsureTeamContext({ teamId: 'team-2' })
    })
    await settle()
    expectState(
      'New chat of A with six local chats',
      { activeTab: activeTab()?.chat, preview: tableRows(), footer: landingButtons() },
      {
        activeTab: { agentRef: A, chatId: null },
        preview: CHATS_OF_A.slice(0, 5),
        footer: ['View all'],
      }
    )
  })

  it('S-11: "View all" from New chat in the drawer over Files opens the list of A without drawer or blank', async () => {
    await bootWithSixChatsOfA()
    await openChatFromSidebar(A, X)
    await openFilesWithDrawer()
    const filesTabId = latest().activeTabId
    await newChat()
    expectState(
      'New chat of A in the drawer',
      { navItem: latest().navItem, drawer: drawerVisible(), footer: landingButtons() },
      { navItem: 'files', drawer: true, footer: ['View all'] }
    )
    const tabsBefore = latest().tabs

    const clickIndex = clickViewAll()
    await settle()
    expectState(
      'S-11 View all on the list',
      {
        navItem: latest().navItem,
        tab: activeTab()?.sessions,
        rows: tableRows(),
        drawer: drawerVisible(),
        blankTabsCreated: blankTabsCreatedSince(recorder, clickIndex, tabsBefore),
      },
      {
        navItem: 'sessions',
        tab: { agentFilter: A },
        rows: CHATS_OF_A,
        drawer: false,
        blankTabsCreated: [],
      }
    )

    mark('strip-files')
    clickStripTab(filesTabId)
    await settle()
    expectState(
      'S-11 View all back on Files',
      {
        navItem: latest().navItem,
        drawer: drawerVisible(),
        blankTabsCreated: blankTabsCreatedSince(recorder, clickIndex, tabsBefore),
      },
      { navItem: 'files', drawer: false, blankTabsCreated: [] }
    )
  })

  it('S-13: "View all" from the drawer over Files, a row, then Files → the chat opened full screen and Files shows no drawer or blank', async () => {
    const bridge = await bootWithSixChatsOfA()
    await openChatFromSidebar(A, X)
    await openFilesWithDrawer()
    const filesTabId = latest().activeTabId
    await newChat()
    expect(drawerVisible(), formatTimeline(recorder, 'New chat in the drawer')).toBe(true)
    const tabsBefore = latest().tabs

    const clickIndex = clickViewAll()
    await settle()
    expectState(
      'list of A',
      [latest().navItem, activeTab()?.sessions],
      ['sessions', { agentFilter: A }]
    )

    const loads = transcriptMark(bridge)
    mark('open-y-from-table')
    fireEvent.click(within(tableRow(A, Y)!).getByRole('button', { name: 'Open Chat Y' }))
    await settle()
    expectState(
      'S-13 Y full screen',
      {
        navItem: latest().navItem,
        activeTab: activeTab()?.chat,
        activeChatId: latest().activeChatId,
        drawer: drawerVisible(),
        yTranscriptLoaded: transcriptLoadsSince(bridge, loads).some(load =>
          load.endsWith(`${A}/${Y}`)
        ),
      },
      {
        navItem: 'chat',
        activeTab: { agentRef: A, chatId: Y },
        activeChatId: Y,
        drawer: false,
        yTranscriptLoaded: true,
      }
    )

    mark('strip-files')
    clickStripTab(filesTabId)
    await settle()
    expectState(
      'S-13 back on Files',
      {
        navItem: latest().navItem,
        drawer: drawerVisible(),
        blankTabsCreated: blankTabsCreatedSince(recorder, clickIndex, tabsBefore),
      },
      { navItem: 'files', drawer: false, blankTabsCreated: [] }
    )
  })
})
