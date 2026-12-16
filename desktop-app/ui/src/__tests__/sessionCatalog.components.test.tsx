// @vitest-environment jsdom
/**
 * Component scenarios of the host wake over the REAL `App` (ChatPage, the
 * sidebar, All sessions, AgentWorkspace and its host status) and the real
 * coordinator, with only `window.clerum` stubbed by the shell harness. They
 * assert what the user sees and which wake requests leave the renderer, not
 * the store's state.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { SessionCatalogDbRow } from '@clerum/session-catalog-contract'
import { SIDEBAR_SESSION_PREVIEW_LIMIT } from '@constants/navigation'
import { CATALOG_PAGE_LIMIT } from '@constants/sessionCatalog'
import { serverSessionMessages } from '@hooks/domain/__tests__/__fixtures__/catalogFixtures'
import {
  invalidCursor,
  rateLimited,
  serverError,
} from '@hooks/domain/__tests__/__fixtures__/fakeCatalogServer'
import {
  ipcGenericForbidden,
  ipcHttpError,
  ipcWakeAnswer,
} from '@hooks/domain/__tests__/__fixtures__/ipcErrors'
import type { MockClerum } from '@hooks/domain/__tests__/__fixtures__/mockClerum'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import type { CatalogSessionsQuery } from '../../../src/types'
import {
  A,
  B,
  X,
  Z,
  addChats,
  bootApp,
  catalogRowsFor,
  formatTimeline,
  installShellBridge,
  serveAccessCatalog,
  setChatTimes,
  setUpShellEnvironment,
  settle,
  tearDownShellEnvironment,
} from './__fixtures__/appShellHarness'
import type { AppRecorder } from './__fixtures__/appViewModelRecorder'

const recorder = vi.hoisted((): AppRecorder => ({ timeline: [], step: 'boot' }))

vi.mock('@hooks/useAppController', async importOriginal => {
  const mod = await importOriginal<typeof import('@hooks/useAppController')>()
  const { recordingUseAppController } = await import('./__fixtures__/appViewModelRecorder')
  return { ...mod, useAppController: recordingUseAppController(mod.useAppController, recorder) }
})

type Bridge = ReturnType<typeof installShellBridge>

const wakeCalls = (bridge: Bridge) => bridge.rpc.wakeHost.mock.calls as Array<[string, unknown]>

function clickSidebarRow(agentRef: string, chatId: string) {
  const row = document.querySelector<HTMLElement>(
    `[data-testid="latest-session-row"][data-agent-ref="${agentRef}"][data-chat-id="${chatId}"]`
  )
  expect(row, formatTimeline(recorder, `sidebar row ${chatId}`)).toBeTruthy()
  fireEvent.click(within(row!).getByRole('button', { name: /^Open / }))
}

beforeEach(() => {
  setUpShellEnvironment(recorder)
})

afterEach(async () => {
  await tearDownShellEnvironment()
})

describe('S-K1 [comp] · starting on the chat route wakes no host', () => {
  it('boot, the implicit Chats default, the sidebar and All sessions send no wake; opening a session does', async () => {
    // More sessions than the sidebar previews, so it offers "Show all".
    addChats(
      Array.from({ length: 16 }, (_, index) => ({
        agentRef: B,
        id: `chat-b${index + 1}`,
        title: `Chat B${index + 1}`,
        at: new Date(Date.UTC(2026, 9, 30 - index, 10)).toISOString(),
      }))
    )
    const bridge = installShellBridge()
    await bootApp()
    // The implicit default picked the newest agent on the chat route.
    await waitFor(() => {
      expect(recorder.vm?.navItem).toBe('chat')
      expect(recorder.vm?.selectedAgent).toBe(A)
    })
    expect(recorder.vm?.activeChatId, formatTimeline(recorder, 'boot')).toBeNull()
    expect(wakeCalls(bridge)).toEqual([])

    fireEvent.click(screen.getByRole('button', { name: 'Show all' }))
    await settle()
    expect(screen.getAllByTestId('agent-chat-row').length).toBeGreaterThan(0)
    expect(wakeCalls(bridge)).toEqual([])

    // Positive witness: opening a session is the wake intent.
    clickSidebarRow(A, X)
    await waitFor(() => expect(recorder.vm?.activeChatId).toBe(X))
    expect(wakeCalls(bridge).map(([agentRef]) => agentRef)).toEqual([A])
  })

  it('closing All sessions reveals the implicit default blank tab without a wake; clicking that tab wakes it', async () => {
    addChats(
      Array.from({ length: 16 }, (_, index) => ({
        agentRef: B,
        id: `chat-b${index + 1}`,
        title: `Chat B${index + 1}`,
        at: new Date(Date.UTC(2026, 9, 30 - index, 10)).toISOString(),
      }))
    )
    const bridge = installShellBridge()
    await bootApp()
    await waitFor(() => expect(recorder.vm?.selectedAgent).toBe(A))
    expect(recorder.vm?.activeChatId).toBeNull()
    const strip = () => within(screen.getByRole('toolbar', { name: 'Workspace tabs' }))

    fireEvent.click(screen.getByRole('button', { name: 'Show all' }))
    await settle()
    fireEvent.click(strip().getByRole('button', { name: /^Close All sessions/ }))
    await settle()
    await waitFor(() => expect(recorder.vm?.navItem).toBe('chat'))
    expect(recorder.vm?.selectedAgent).toBe(A)
    expect(wakeCalls(bridge), formatTimeline(recorder, 'close All sessions')).toEqual([])

    // Positive witness: picking that same tab in the strip is the user's choice.
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }))
    await settle()
    expect(recorder.vm?.navItem).toBe('sessions')
    const chatTabs = recorder.vm!.workspaceTabs.tabs.filter(tab => tab.kind === 'chat')
    expect(chatTabs).toHaveLength(1)
    fireEvent.click(strip().getByRole('button', { name: chatTabs[0]!.title }))
    await waitFor(() => expect(wakeCalls(bridge)).toEqual([[A, { fresh: false }]]))
  })

  it('a chat-less model list that failed on a sleeping host loads once the host proves alive, without Retry or focus', async () => {
    const bridge = installShellBridge()
    // rpc-proxy's answer to a read without the wake scope on a suspended host.
    const sleeping = await ipcHttpError('rpc:getHostModels', 502, 'Bad Gateway', {
      error: 'Upstream host unavailable',
    })
    bridge.rpc.getHostModels.mockRejectedValue(sleeping)
    bridge.rpc.wakeHost.mockResolvedValue(await ipcWakeAnswer('wake-requested'))
    await bootApp()
    await waitFor(() => expect(recorder.vm?.selectedAgent).toBe(A))
    act(() => {
      recorder.vm!.handleSelectChatAgent(A)
    })
    await waitFor(() => expect(wakeCalls(bridge)).toEqual([[A, { fresh: false }]]))
    await waitFor(() =>
      expect(screen.getAllByLabelText(/^Models unavailable/).length).toBeGreaterThan(0)
    )
    expect(recorder.vm?.hostWakeStore.hostWakePhase(A)).toBe('waking')

    // The host comes up and a producer (a send, an activity open, the wake's
    // status probe) proves it alive.
    bridge.rpc.getHostModels.mockClear()
    bridge.rpc.getHostModels.mockResolvedValue({ models: [] })
    act(() => {
      const store = recorder.vm!.hostWakeStore
      store.noteHostAlive(A, store.scopeGeneration())
    })
    await waitFor(() => expect(screen.queryAllByLabelText(/^Models unavailable/)).toEqual([]))
    expect(bridge.rpc.getHostModels.mock.calls).toEqual([[A, '']])
    expect(wakeCalls(bridge)).toHaveLength(1)
  })

  it('the composer without a chat reads the model list chat-less on boot and on focus; a chat reads it with the chat', async () => {
    // Main issues a wake-capable token for the model read only when it names a
    // chat (appService.hostModels.test.ts); here the renderer side of that
    // contract: no gesture-free read names one, and no wake request leaves.
    const bridge = installShellBridge()
    const modelReads = () => bridge.rpc.getHostModels.mock.calls as Array<[string, string]>
    await bootApp()
    await waitFor(() => expect(recorder.vm?.selectedAgent).toBe(A))
    await waitFor(() => expect(modelReads()).toContainEqual([A, '']))
    expect(recorder.vm?.activeChatId).toBeNull()

    const bootReads = modelReads().length
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    await settle()
    expect(modelReads().length, 'the focus refresh re-reads the list').toBeGreaterThan(bootReads)
    expect(modelReads().every(([, chatId]) => chatId === '')).toBe(true)
    expect(wakeCalls(bridge)).toEqual([])

    // Positive witness: an opened chat reads the list with its id.
    clickSidebarRow(A, X)
    await waitFor(() => expect(recorder.vm?.activeChatId).toBe(X))
    await waitFor(() => expect(modelReads()).toContainEqual([A, X]))
  })

  it('a hold that clears the selection makes ChatPage re-pick the host without waking it (A3-50)', async () => {
    const bridge = installShellBridge()
    await bootApp()
    await waitFor(() => expect(recorder.vm?.selectedAgent).toBe(A))
    // A sleeping host: its wake-free status probe gets rpc-proxy's 500, which
    // neither proves access nor revokes it, so the hold stays.
    const sleeping = await ipcHttpError('rpc:getHostStatus', 500, 'Internal Server Error', {
      error: 'Internal Server Error',
    })
    bridge.rpc.getHostStatus.mockClear()
    bridge.rpc.getHostStatus.mockRejectedValue(sleeping)
    // A rename 403 whose own status probe is denied too puts A on an
    // uncertain hold and clears the selection; ChatPage's implicit default
    // re-runs and picks A again.
    bridge.rpc.getHostStatus.mockRejectedValueOnce(await ipcGenericForbidden('rpc:getHostStatus'))
    bridge.rpc.renameSession.mockRejectedValueOnce(await ipcGenericForbidden('rpc:renameSession'))
    await act(async () => {
      await recorder.vm!.handleRenameChatForAgent(A, X, 'renamed')
    })
    await settle()
    // The implicit re-pick checked A with exactly one status probe of its own
    // (after the rename's), not a wake; the 500 keeps the hold and the selection.
    expect(
      (bridge.rpc.getHostStatus.mock.calls as Array<[string]>).map(([agentRef]) => agentRef)
    ).toEqual([A, A])
    await settle()
    expect(bridge.rpc.getHostStatus).toHaveBeenCalledTimes(2)
    expect(recorder.vm?.isHostAccessBlocked(A)).toBe(true)
    expect(recorder.vm?.selectedAgent, formatTimeline(recorder, 'hold')).toBeNull()
    expect(wakeCalls(bridge)).toEqual([])

    // Positive witness: an explicit pick of the held host checks it with a
    // fresh wake, whose 202 releases the hold.
    bridge.rpc.wakeHost.mockResolvedValue(await ipcWakeAnswer('wake-requested'))
    act(() => {
      recorder.vm!.handleSelectChatAgent(A)
    })
    await settle()
    expect(wakeCalls(bridge)[0]).toEqual([A, { fresh: true }])
    expect(recorder.vm?.isHostAccessBlocked(A)).toBe(false)
  })
})

describe('S-143 [comp] · Retry gives the open chat its re-rejoin quota back (A3-149)', () => {
  const TASK = 'task-x'

  it('a live task capped offline by stream losses rejoins on Retry and the indicator goes away', async () => {
    const bridge = installShellBridge()
    const clerum = window.clerum as unknown as MockClerum
    // The task is still running on the host for every read.
    bridge.rpc.loadSessionMessages.mockImplementation(
      (_hostRef: string, agent: string, chatId: string) =>
        agent === A && chatId === X
          ? serverSessionMessages(A, X, {
              state: 'processing',
              activeTaskId: TASK,
              turns: [
                { number: 1, user_input: 'long running', started_at: '2026-11-20T10:00:00Z' },
              ],
            })
          : serverSessionMessages(agent, chatId)
    )
    await bootApp()
    clickSidebarRow(A, X)
    await waitFor(() => expect(clerum.hasProgressHandler(TASK)).toBe(true))

    // Each stream loss reconciles and re-rejoins until the bounded quota stops
    // it. A drop is resolved once the task is subscribed again (a rejoin) or
    // the chat is shown offline (the quota is spent); only then the next one.
    const offlineIndicator = () => screen.queryByText(/Offline — showing cached chat/)
    for (let drop = 0; drop < 10 && !offlineIndicator(); drop += 1) {
      const subscriptions = clerum.rpc.subscribeTaskProgress.mock.calls.length
      await act(async () => {
        clerum.emitTaskProgress(TASK, { type: 'error', message: 'stream dropped' })
        await Promise.resolve()
      })
      await waitFor(
        () => {
          const rejoined =
            clerum.rpc.subscribeTaskProgress.mock.calls.length > subscriptions &&
            clerum.hasProgressHandler(TASK)
          expect(rejoined || offlineIndicator() !== null).toBe(true)
        },
        { timeout: 15_000 }
      )
    }
    const indicator = offlineIndicator()
    expect(indicator, 'the quota of rejoins ran out').not.toBeNull()
    expect(clerum.hasProgressHandler(TASK)).toBe(false)
    const subscriptionsBefore = clerum.rpc.subscribeTaskProgress.mock.calls.length

    fireEvent.click(within(indicator!).getByRole('button', { name: 'Retry' }))

    // The stream is followed again and the chat is no longer offline.
    await waitFor(() => expect(clerum.hasProgressHandler(TASK)).toBe(true), { timeout: 15_000 })
    await waitFor(() => expect(offlineIndicator()).toBeNull(), { timeout: 15_000 })
    expect(clerum.rpc.subscribeTaskProgress.mock.calls.length).toBeGreaterThan(subscriptionsBefore)
    expect(screen.queryByText(/Offline — showing cached chat/)).toBeNull()
  })
})

// ─── All sessions table over its own feed (C10) and one presentation (C11) ──

/**
 * The table's viewport: it shows `rows` rows from `scrollTop`, and the sentinel
 * under the last row is on screen when that row is. An `IntersectionObserver`
 * notifies, like a browser, only when the sentinel's visibility changes: a list
 * that grows or shrinks behind a visible sentinel does not notify again.
 */
const viewportCleanups: Array<() => void> = []
afterEach(() => {
  viewportCleanups.splice(0).forEach(cleanup => cleanup())
  clockAhead = 0
})

const realDateNow = Date.now.bind(Date)
let clockAhead = 0
/** Moves the wall clock `ms` further ahead of real time; it keeps running. */
function moveClockAhead(ms: number) {
  clockAhead += ms
  vi.spyOn(Date, 'now').mockImplementation(() => realDateNow() + clockAhead)
}

const viewport = {
  rows: 20,
  scrollTop: 0,
  /** Ms between a layout and the observer's notification; 0 notifies at once. */
  notifyLag: 0,
  observers: [] as Array<{
    callback: IntersectionObserverCallback
    target: Element
    visible: boolean | null
  }>,
}

function installViewport(rows: number, { notifyLag = 0 } = {}) {
  viewport.rows = rows
  viewport.scrollTop = 0
  viewport.notifyLag = notifyLag
  viewport.observers = []
  // A browser lays the table out after every commit, before an IPC answer
  // comes back: the sentinel's visibility follows each change of the rows.
  const layout = new MutationObserver(() => layOutViewport())
  layout.observe(document.body, { childList: true, subtree: true })
  viewportCleanups.push(() => layout.disconnect())
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(private readonly callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        viewport.observers.push({ callback: this.callback, target, visible: null })
      }
      unobserve() {}
      disconnect() {
        viewport.observers = viewport.observers.filter(entry => entry.callback !== this.callback)
      }
      takeRecords() {
        return []
      }
    }
  )
}

const tableRowCount = () => document.querySelectorAll('.all-sessions-row').length

/**
 * Lays the table out: a shorter list pulls the scroll up to its new end. With a
 * `notifyLag`, the observer reports the sentinel as a browser does, a frame
 * after the commit that moved it, so effects of that commit still read the old
 * visibility.
 */
function layOutViewport() {
  const count = tableRowCount()
  viewport.scrollTop = Math.min(viewport.scrollTop, Math.max(0, count + 1 - viewport.rows))
  if (viewport.notifyLag > 0) {
    const timer = setTimeout(notifySentinel, viewport.notifyLag)
    viewportCleanups.push(() => clearTimeout(timer))
    return
  }
  notifySentinel()
}

function notifySentinel() {
  const visible = tableRowCount() < viewport.scrollTop + viewport.rows
  for (const entry of [...viewport.observers]) {
    if (entry.visible === visible) continue
    entry.visible = visible
    act(() => {
      entry.callback(
        [{ isIntersecting: visible, target: entry.target } as IntersectionObserverEntry],
        {} as IntersectionObserver
      )
    })
  }
}

/** The user scrolls to the end of the table. */
function scrollTableToEnd() {
  viewport.scrollTop = Math.max(0, tableRowCount() + 1 - viewport.rows)
  layOutViewport()
}

async function settleTable(rounds = 8) {
  for (let round = 0; round < rounds; round += 1) {
    layOutViewport()
    await settle(3)
  }
}

/** Scrolls to the end until no more rows arrive. */
async function scrollTableThrough() {
  for (let pass = 0; pass < 12; pass += 1) {
    const before = tableRowCount()
    scrollTableToEnd()
    await settleTable()
    if (tableRowCount() === before) return
  }
}

const tableRows = () =>
  [...document.querySelectorAll<HTMLElement>('.all-sessions-row')].map(
    row => `${row.dataset.agentRef}/${row.dataset.chatId}`
  )

const tableRowButton = (agentRef: string, chatId: string) => {
  const row = document.querySelector<HTMLElement>(
    `.all-sessions-row[data-agent-ref="${agentRef}"][data-chat-id="${chatId}"]`
  )
  expect(row, `table row ${agentRef}/${chatId}`).toBeTruthy()
  return within(row!).getByRole('button')
}

const sidebarRowButton = (agentRef: string, chatId: string) => {
  const row = document.querySelector<HTMLElement>(
    `[data-testid="latest-session-row"][data-agent-ref="${agentRef}"][data-chat-id="${chatId}"]`
  )
  expect(row, `sidebar row ${agentRef}/${chatId}`).toBeTruthy()
  return within(row!).getByRole('button', { name: /^Open / })
}

const agentSelect = () => screen.getByLabelText('Agent') as HTMLSelectElement
const agentOptions = () =>
  [...agentSelect().options].map(option => [option.value, option.textContent])
const failedMoreRow = () => screen.queryByTestId('all-sessions-more-failed')
const loadingShown = () => screen.queryByRole('heading', { name: 'Loading sessions…' }) !== null
const emptyShown = () => screen.queryByRole('heading', { name: 'No sessions' }) !== null

type CatalogFault = {
  match: (query: CatalogSessionsQuery) => boolean
  error?: () => Promise<Error>
  hold?: boolean
}

/**
 * Serves `rows` through the harness's contract-encoded catalog. Faults apply
 * once, to the first request they match; a held request answers, with the
 * catalog as it is then, when the test releases it.
 */
function serveCatalog(bridge: Bridge, rows: SessionCatalogDbRow[]) {
  const server = (window.clerum as unknown as MockClerum).catalogServer
  server.setRows(rows)
  const faults: CatalogFault[] = []
  const held: Array<{ query: CatalogSessionsQuery; release: () => void }> = []
  bridge.catalog.listSessions.mockImplementation(async (query: CatalogSessionsQuery = {}) => {
    const index = faults.findIndex(fault => fault.match(query))
    if (index >= 0) {
      const [fault] = faults.splice(index, 1)
      if (fault!.hold) await new Promise<void>(release => held.push({ query, release }))
      if (fault!.error) throw await fault!.error()
    }
    return server.listSessions(query)
  })
  return { server, faults, held }
}

const catalogCalls = (bridge: Bridge) =>
  (bridge.catalog.listSessions.mock.calls as Array<[CatalogSessionsQuery?]>).map(([query]) => ({
    feed: query?.agent ? `agent:${query.agent}` : 'all',
    tail: query?.cursor !== undefined,
  }))

const isTailOf = (agent: string | null) => (query: CatalogSessionsQuery) =>
  query.cursor !== undefined && (query.agent ?? null) === agent
const isHeadOf = (agent: string | null) => (query: CatalogSessionsQuery) =>
  query.cursor === undefined && (query.agent ?? null) === agent

const DAY = 24 * 60 * 60_000
const DEC_1 = Date.UTC(2026, 11, 1, 10)

/** `count` sessions of `agent`, `prefix1`… newest first, one minute apart from `newest`. */
const sessionsOf = (agent: string, prefix: string, count: number, newest: number) =>
  Array.from({ length: count }, (_, index) =>
    dbRow(agent, `${prefix}${String(index + 1).padStart(4, '0')}`, newest - index * 60_000, {
      title: `${prefix} ${index + 1}`,
    })
  )

const keysOf = (rows: SessionCatalogDbRow[]) => rows.map(row => `${row.hostRef}/${row.chatId}`)
/** The catalog's own order: newest first, then agent, then chat. */
const inServerOrder = (rows: SessionCatalogDbRow[]) =>
  [...rows].sort(
    (left, right) =>
      Number(right.lastActivityAt) - Number(left.lastActivityAt) ||
      left.hostRef.localeCompare(right.hostRef) ||
      left.chatId.localeCompare(right.chatId)
  )

async function openTable(agentFilter: string | null) {
  act(() => {
    recorder.vm!.openSessionsSection(agentFilter)
  })
  await settleTable()
}

/**
 * Puts `agentRef` on an uncertain hold, as a rename 403 does when the host's
 * own status probe is denied too. Its later probes get rpc-proxy's 502 for a
 * sleeping host, which neither proves access nor revokes it: the hold stays.
 */
async function holdHost(bridge: Bridge, agentRef: string, chatId: string) {
  bridge.rpc.getHostStatus.mockRejectedValue(
    await ipcHttpError('rpc:getHostStatus', 502, 'Bad Gateway', { error: 'Host unreachable' })
  )
  bridge.rpc.getHostStatus.mockRejectedValueOnce(await ipcGenericForbidden('rpc:getHostStatus'))
  bridge.rpc.renameSession.mockRejectedValueOnce(await ipcGenericForbidden('rpc:renameSession'))
  await act(async () => {
    await recorder.vm!.handleRenameChatForAgent(agentRef, chatId, 'renamed')
  })
  await settle()
  expect(recorder.vm?.isHostAccessBlocked(agentRef), `${agentRef} held`).toBe(true)
}

describe('All sessions table (C10) [comp]', () => {
  it('S-8: the table pages its agent filter from that agent’s own feed, to the last session, without reading `all`', async () => {
    const bridge = installShellBridge()
    installViewport(20)
    // A's sessions sit behind a thousand newer sessions of B: a filter over
    // `all` would page through all of B first.
    const rowsOfA = sessionsOf(A, 'a', 120, DEC_1 - 40 * DAY)
    const catalog = [...catalogRowsFor(), ...sessionsOf(B, 'b', 1000, DEC_1), ...rowsOfA]
    serveCatalog(bridge, catalog)
    await bootApp()
    const callsAtOpen = catalogCalls(bridge).length

    await openTable(A)
    await scrollTableThrough()

    const expected = keysOf(inServerOrder(catalog.filter(row => row.hostRef === A)))
    expect(tableRows()).toEqual(expected)
    expect(tableRows().at(-1)).toBe(`${A}/a0120`)
    const sinceOpen = catalogCalls(bridge).slice(callsAtOpen)
    expect(sinceOpen.every(call => call.feed === `agent:${A}`)).toBe(true)
    // The whole of A (122 sessions) in three pages of 50, all from its own feed.
    expect(catalogCalls(bridge).filter(call => call.feed === `agent:${A}`)).toHaveLength(3)
  })

  it('"View all" from New chat opens the agent’s table, which pages past the first 50 to its last session', async () => {
    const bridge = installShellBridge()
    installViewport(20)
    const catalog = [...catalogRowsFor(), ...sessionsOf(A, 'a', 80, DEC_1)]
    serveCatalog(bridge, catalog)
    await bootApp()
    await waitFor(() => expect(recorder.vm?.selectedAgent).toBe(A))

    const sidebar = document.getElementById('desktop-sidebar-navigation')!
    fireEvent.click(within(sidebar).getByRole('button', { name: 'New chat' }))
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'View all' }))
    await settleTable()
    await scrollTableThrough()

    expect(tableRows()).toEqual(keysOf(inServerOrder(catalog.filter(row => row.hostRef === A))))
  })

  /**
   * The observer reports a frame (16 ms) after the commit that moved the
   * sentinel, so the effect of an append still reads it on screen and may page
   * once more. How many more depends on how fast a tail answers.
   */
  async function scrollOnceWithLateObserver(tailLatencyMs: number) {
    const bridge = installShellBridge()
    installViewport(20, { notifyLag: 16 })
    const catalog = [...catalogRowsFor(), ...sessionsOf(A, 'a', 400, DEC_1)]
    serveCatalog(bridge, catalog)
    const served = bridge.catalog.listSessions.getMockImplementation()!
    bridge.catalog.listSessions.mockImplementation(async (query: CatalogSessionsQuery = {}) => {
      if (query.cursor !== undefined) await new Promise(r => setTimeout(r, tailLatencyMs))
      return served(query)
    })
    await bootApp()
    await openTable(A)
    const tails = () => catalogCalls(bridge).filter(c => c.feed === `agent:${A}` && c.tail).length
    expect({ rows: tableRowCount(), tails: tails() }, 'the head, sentinel off screen').toEqual({
      rows: CATALOG_PAGE_LIMIT,
      tails: 0,
    })

    scrollTableToEnd()
    await settleTable(16)
    const afterScroll = tails()
    // With the sentinel reported off screen nothing more is asked.
    await settleTable(16)
    return {
      afterScroll,
      settled: tails(),
      rows: tableRowCount(),
      totalOfA: catalog.filter(row => row.hostRef === A).length,
    }
  }

  it('1900-R3-L3: a scroll to the end pages once; a tail slower than a frame adds at most one page before the observer reports', async () => {
    const paged = await scrollOnceWithLateObserver(40)
    expect(paged.afterScroll).toBeGreaterThanOrEqual(1)
    expect(paged.afterScroll, 'the page asked for, and at most one more').toBeLessThanOrEqual(2)
    expect(paged.settled).toBe(paged.afterScroll)
    expect(paged.rows).toBe(CATALOG_PAGE_LIMIT * (1 + paged.afterScroll))
  })

  it('1900-R3-L3: tails that answer within a frame page on only until the observer reports, then stop', async () => {
    const paged = await scrollOnceWithLateObserver(0)
    expect(paged.afterScroll).toBeGreaterThanOrEqual(1)
    expect(paged.settled, 'nothing more once the sentinel is reported off screen').toBe(
      paged.afterScroll
    )
    expect(paged.rows, 'not the whole catalog').toBeLessThan(paged.totalOfA)
    expect(paged.rows).toBe(CATALOG_PAGE_LIMIT * (1 + paged.afterScroll))
  })

  it('1874-R3-L2: session 51 of an agent, past the first page, is reached by scrolling the table and opens with its transcript', async () => {
    const bridge = installShellBridge()
    installViewport(20)
    const rowsOfA = sessionsOf(A, 'a', 80, DEC_1)
    serveCatalog(bridge, [...catalogRowsFor(), ...rowsOfA])
    // The 51st session of A answers its transcript from the host, through the
    // real rpc-proxy client.
    const served = bridge.rpc.loadSessionMessages.getMockImplementation()!
    bridge.rpc.loadSessionMessages.mockImplementation(
      (hostRef: string, agent: string, chatId: string) =>
        chatId === 'a0051'
          ? serverSessionMessages(agent, chatId, {
              state: 'idle',
              totalTurns: 1,
              turns: [
                {
                  number: 1,
                  user_input: 'question asked in session 51',
                  started_at: new Date(DEC_1).toISOString(),
                },
              ],
            })
          : served(hostRef, agent, chatId)
    )
    await bootApp()
    await waitFor(() => expect(recorder.vm?.selectedAgent).toBe(A))

    const sidebar = document.getElementById('desktop-sidebar-navigation')!
    fireEvent.click(within(sidebar).getByRole('button', { name: 'New chat' }))
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'View all' }))
    await settleTable()
    expect(tableRows()).not.toContain(`${A}/a0051`)

    scrollTableToEnd()
    await settleTable()
    expect(tableRows()[50], 'the 51st row, on the second page').toBe(`${A}/a0051`)

    fireEvent.click(tableRowButton(A, 'a0051'))
    await settle()
    expect({
      chat: recorder.vm?.activeChatId,
      transcript: await screen.findByText('question asked in session 51'),
    }).toEqual({ chat: 'a0051', transcript: expect.any(HTMLElement) })
  })

  it('S-87: a 429 on a tail pauses paging; when its window ends the sentinel still on screen pages again, without scrolling', async () => {
    const bridge = installShellBridge()
    // Taller than one page: the sentinel stays on screen under the first 50.
    installViewport(80)
    const rowsOfA = sessionsOf(A, 'a', 70, DEC_1)
    const { faults } = serveCatalog(bridge, [...catalogRowsFor(), ...rowsOfA])
    faults.push({ match: isTailOf(A), error: () => rateLimited('5') })
    await bootApp()

    await openTable(A)
    const tails = () => catalogCalls(bridge).filter(c => c.feed === `agent:${A}` && c.tail).length
    expect(tableRowCount()).toBe(CATALOG_PAGE_LIMIT)
    expect(tails(), 'the rate-limited tail').toBe(1)

    await settleTable()
    expect(tails(), 'nothing inside the window').toBe(1)

    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 5_200))
    })
    await settleTable()
    expect(tails(), 'the tail after the window, without a scroll').toBe(2)
    expect(tableRowCount()).toBe(72)
  }, 30_000)

  it('S-101: pages whose rows are all held back keep paging until the table fills; at the end of the catalog nothing more is asked', async () => {
    const bridge = installShellBridge()
    installViewport(60)
    // Page 1: 30 of A and 20 of B; page 2: 50 of B; page 3: the last 37 of A.
    const page1 = [...sessionsOf(A, 'a', 30, DEC_1), ...sessionsOf(B, 'b', 20, DEC_1 - 30 * 60_000)]
    const page2 = sessionsOf(B, 'c', 50, DEC_1 - DAY)
    const page3 = sessionsOf(A, 'd', 37, DEC_1 - 2 * DAY)
    serveCatalog(bridge, [...page1, ...page2, ...page3])
    await bootApp()
    await holdHost(bridge, B, 'b0001')

    await openTable(null)
    await settleTable()
    const tails = () => catalogCalls(bridge).filter(c => c.feed === 'all' && c.tail).length

    expect(tableRows()).toEqual(keysOf([...page1.filter(r => r.hostRef === A), ...page3]))
    expect(tails()).toBe(2)
    scrollTableToEnd()
    await settleTable()
    expect(tails(), 'the catalog ended').toBe(2)
  })

  it('a table whose loaded rows are all held back is not "No sessions" while a Retry-After window pauses its open chain', async () => {
    const bridge = installShellBridge()
    installViewport(20)
    // Page 1: 50 sessions of B, held; A's 10 are older, on page 2.
    const rowsOfA = sessionsOf(A, 'a', 10, DEC_1 - DAY)
    const { faults } = serveCatalog(bridge, [...sessionsOf(B, 'b', 50, DEC_1), ...rowsOfA])
    await bootApp()
    await holdHost(bridge, B, 'b0001')
    faults.push({ match: isTailOf(null), error: () => rateLimited('5') })

    await openTable(null)
    const tails = () => catalogCalls(bridge).filter(c => c.feed === 'all' && c.tail).length
    expect(tails(), 'the rate-limited tail').toBe(1)
    expect({ rows: tableRowCount(), empty: emptyShown(), loading: loadingShown() }).toEqual({
      rows: 0,
      empty: false,
      loading: true,
    })

    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 5_500))
    })
    await settleTable()
    expect(tableRows()).toEqual(keysOf(inServerOrder(rowsOfA)))
  }, 30_000)

  it('S-120: a rejected cursor whose forced head fails shows Retry under the table; Retry restarts the chain and paging passes the first 50', async () => {
    const bridge = installShellBridge()
    installViewport(20)
    const rowsOfA = sessionsOf(A, 'a', 120, DEC_1)
    const catalog = [...catalogRowsFor(), ...rowsOfA]
    const { faults } = serveCatalog(bridge, catalog)
    await bootApp()
    await openTable(A)
    expect(tableRowCount()).toBe(CATALOG_PAGE_LIMIT)

    faults.push({ match: isTailOf(A), error: invalidCursor })
    faults.push({ match: isHeadOf(A), error: () => serverError(502) })
    scrollTableToEnd()
    await settleTable()
    expect(failedMoreRow(), 'Retry after the failed forced head').not.toBeNull()
    expect(tableRowCount()).toBe(CATALOG_PAGE_LIMIT)

    fireEvent.click(within(failedMoreRow()!).getByRole('button', { name: 'Retry' }))
    await settleTable()
    expect(failedMoreRow()).toBeNull()
    await scrollTableThrough()
    expect(tableRows()).toEqual(keysOf(inServerOrder(catalog.filter(row => row.hostRef === A))))
  })

  /** A device that never opened B: no local rows to paint while its head waits. */
  function bootWithoutLocalRowsOfB(bridge: Bridge) {
    const indexOf = bridge.chat.getIndex.getMockImplementation()!
    // B's index as the real chat store reads it for an agent never written here.
    const store = window.clerum as unknown as MockClerum
    bridge.chat.getIndex.mockImplementation(async (agentRef: string) =>
      agentRef === B ? store.readIndex(B) : indexOf(agentRef)
    )
    return serveCatalog(bridge, [...catalogRowsFor(), ...sessionsOf(B, 'b', 5, DEC_1)])
  }

  const loadingNotEmpty = { loading: true, empty: false }
  const shownState = () => ({ loading: loadingShown(), empty: emptyShown() })
  const waitPastRetryAfter = async () => {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 5_500))
    })
    await settleTable()
  }

  it('S-9c/S-31c (own 429, A3-197): the table’s first head, held and then rate-limited, shows loading, never empty, and goes out again when the window ends', async () => {
    const bridge = installShellBridge()
    installViewport(20)
    const { server, faults, held } = bootWithoutLocalRowsOfB(bridge)
    faults.push({ match: isHeadOf(B), hold: true, error: () => rateLimited('5') })
    await bootApp()

    await openTable(B)
    expect(held).toHaveLength(1)
    expect(shownState()).toEqual(loadingNotEmpty)

    act(() => held[0]!.release())
    await settleTable()
    expect(shownState()).toEqual(loadingNotEmpty)

    await waitPastRetryAfter()
    expect(tableRows()).toEqual(keysOf(inServerOrder(server.rows().filter(r => r.hostRef === B))))
  }, 30_000)

  it('S-9c/S-31c (another feed’s window, A3-197): a table opened inside a Retry-After window shows loading, then its head goes out when the window ends', async () => {
    const bridge = installShellBridge()
    installViewport(20)
    const { server, faults } = bootWithoutLocalRowsOfB(bridge)
    await bootApp()

    // A focus head of `all`, past its cooldown, opens the user's window.
    faults.push({ match: isHeadOf(null), error: () => rateLimited('5') })
    moveClockAhead(31_000)
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await settle()
    const headsOfB = () =>
      catalogCalls(bridge).filter(call => call.feed === `agent:${B}` && !call.tail).length

    await openTable(B)
    expect(headsOfB(), 'nothing inside the window').toBe(0)
    expect(shownState()).toEqual(loadingNotEmpty)

    await waitPastRetryAfter()
    expect(headsOfB()).toBe(1)
    expect(tableRows()).toEqual(keysOf(inServerOrder(server.rows().filter(r => r.hostRef === B))))
  }, 30_000)

  const FIRST_HEAD_FAILED = "Couldn't load sessions."
  /** What the table shows for a feed whose first head failed: loading, empty, or its own Retry row. */
  const firstHeadState = () => ({
    loading: loadingShown(),
    empty: emptyShown(),
    failure: failedMoreRow()?.textContent?.includes(FIRST_HEAD_FAILED) ?? false,
  })
  const firstHeadFailedShown = { loading: false, empty: false, failure: true }

  it('A3-198: a focus kept through a window does not skip the back-off of a first head that failed; the table offers Retry, which loads the agent’s sessions', async () => {
    const bridge = installShellBridge()
    installViewport(20)
    const { server, faults, held } = bootWithoutLocalRowsOfB(bridge)
    faults.push({ match: isHeadOf(B), error: () => serverError(502) })
    await bootApp()
    await openTable(B)
    const headsOfB = () =>
      catalogCalls(bridge).filter(call => call.feed === `agent:${B}` && !call.tail).length
    expect(headsOfB(), 'the failed first head').toBe(1)
    expect(firstHeadState()).toEqual(firstHeadFailedShown)

    // Past `all`'s cooldown, still inside B's back-off (60 s after one 5xx):
    // a focus head of `all` opens the window, and a second focus lands in it.
    faults.push({ match: isHeadOf(null), error: () => rateLimited('5') })
    moveClockAhead(31_000)
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await settle()
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await waitPastRetryAfter()
    expect(headsOfB(), 'no head inside the back-off').toBe(1)
    // The failed first head is neither "No sessions" nor an endless load.
    expect(firstHeadState()).toEqual(firstHeadFailedShown)

    // No cursor to retry: Retry is a head, and the table loads while it is out.
    faults.push({ match: isHeadOf(B), hold: true })
    fireEvent.click(within(failedMoreRow()!).getByRole('button', { name: 'Retry' }))
    await settleTable()
    expect(headsOfB(), 'Retry sent a head').toBe(2)
    expect(firstHeadState()).toEqual({ loading: true, empty: false, failure: false })

    act(() => held[0]!.release())
    await settleTable()
    expect(tableRows()).toEqual(keysOf(inServerOrder(server.rows().filter(r => r.hostRef === B))))
    expect(failedMoreRow()).toBeNull()
  }, 30_000)

  it('A3-198 (local rows): a first head that failed under the agent’s local sessions says the sessions did not load, not that more did not', async () => {
    const bridge = installShellBridge()
    installViewport(20)
    const { server, faults } = serveCatalog(bridge, [
      ...catalogRowsFor(),
      ...sessionsOf(B, 'b', 5, DEC_1),
    ])
    faults.push({ match: isHeadOf(B), error: () => serverError(502) })
    await bootApp()
    await openTable(B)
    expect(tableRows()).toEqual([`${B}/${Z}`])
    expect(firstHeadState()).toEqual(firstHeadFailedShown)

    fireEvent.click(within(failedMoreRow()!).getByRole('button', { name: 'Retry' }))
    await settleTable()
    expect(tableRows()).toEqual(keysOf(inServerOrder(server.rows().filter(r => r.hostRef === B))))
    expect(failedMoreRow()).toBeNull()
  })
})

describe('Sidebar over the paged `all` feed (L4) [comp]', () => {
  const sidebarRows = () =>
    [...document.querySelectorAll<HTMLElement>('[data-testid="latest-session-row"]')].map(
      row => `${row.dataset.agentRef}/${row.dataset.chatId}`
    )

  it('L4: the sidebar shows the first 15 visible sessions of `all`, while the table pages `all` and while a host is held', async () => {
    const bridge = installShellBridge()
    installViewport(20)
    const catalog = [...sessionsOf(A, 'a', 60, DEC_1), ...sessionsOf(B, 'b', 60, DEC_1 - 30_000)]
    serveCatalog(bridge, catalog)
    await bootApp()
    await openTable(null)
    await scrollTableThrough()
    const all = keysOf(inServerOrder(catalog))
    expect(tableRows()).toEqual(all)
    expect(sidebarRows()).toEqual(all.slice(0, SIDEBAR_SESSION_PREVIEW_LIMIT))

    await holdHost(bridge, B, 'b0001')
    await settleTable()
    const visible = all.filter(row => row.startsWith(`${A}/`))
    expect(tableRows()).toEqual(visible)
    expect(sidebarRows()).toEqual(visible.slice(0, SIDEBAR_SESSION_PREVIEW_LIMIT))
    // A held agent shows no session anywhere, so the selector does not offer it.
    expect(agentOptions().map(([value]) => value)).toEqual(['', A])
  })
})

describe('All sessions presentation and agent selector (C10, C11) [comp]', () => {
  it('S-161: the selector offers every agent of the access list, also one with no session in the loaded pages, and its filter pages its feed', async () => {
    const bridge = installShellBridge()
    installViewport(20)
    // The first page of `all` is all A: B's sessions are older than 50 of A.
    const rowsOfB = sessionsOf(B, 'b', 60, DEC_1 - 30 * DAY)
    const catalog = [...sessionsOf(A, 'a', 60, DEC_1), ...rowsOfB]
    serveCatalog(bridge, catalog)
    await bootApp()

    await openTable(null)
    expect(tableRows().some(row => row.startsWith(`${B}/`))).toBe(false)
    expect(agentOptions()).toEqual([
      ['', 'All agents'],
      [A, A],
      [B, B],
    ])

    fireEvent.change(agentSelect(), { target: { value: B } })
    await settleTable()
    await scrollTableThrough()
    expect(tableRows()).toEqual(keysOf(inServerOrder(rowsOfB)))
  })

  it('S-161 (variant): an agent with no session at all is offered, and its filter shows an empty table', async () => {
    const bridge = installShellBridge()
    installViewport(20)
    const indexOf = bridge.chat.getIndex.getMockImplementation()!
    // B's index as the real chat store reads it for an agent never written here.
    const store = window.clerum as unknown as MockClerum
    bridge.chat.getIndex.mockImplementation(async (agentRef: string) =>
      agentRef === B ? store.readIndex(B) : indexOf(agentRef)
    )
    serveCatalog(bridge, sessionsOf(A, 'a', 10, DEC_1))
    await bootApp()

    await openTable(null)
    expect(agentOptions().map(([value]) => value)).toEqual(['', A, B])
    fireEvent.change(agentSelect(), { target: { value: B } })
    await settleTable()
    expect({ rows: tableRows(), empty: emptyShown(), loading: loadingShown() }).toEqual({
      rows: [],
      empty: true,
      loading: false,
    })
  })

  it('S-155: with the filter on A, a title A shares with B keeps the label the sidebar gives it', async () => {
    const bridge = installShellBridge()
    installViewport(20)
    addChats([
      { agentRef: A, id: 'a-plan', title: 'Plan', at: '2026-11-22T10:00:00.000Z' },
      { agentRef: B, id: 'b-plan', title: 'Plan', at: '2026-11-21T10:00:00.000Z' },
    ])
    void bridge
    await bootApp()

    await openTable(A)
    const label = `Open Plan (${A} · a-plan)`
    expect(sidebarRowButton(A, 'a-plan').getAttribute('aria-label')).toBe(label)
    expect(tableRowButton(A, 'a-plan').getAttribute('aria-label')).toBe(label)
  })

  it('1900-R1-M2: filtering the table by an agent does not rename a row of `all` in the sidebar; the table-only row sharing its title is the one told apart', async () => {
    const bridge = installShellBridge()
    installViewport(20)
    // `all`'s first page is all A: B's sessions, one titled like A's newest,
    // are older than 50 of A, so only B's own feed lists them.
    const titled = (rows: SessionCatalogDbRow[]) => [
      { ...rows[0]!, title: 'Report' },
      ...rows.slice(1),
    ]
    serveCatalog(bridge, [
      ...titled(sessionsOf(A, 'a', 60, DEC_1)),
      ...titled(sessionsOf(B, 'b', 60, DEC_1 - 30 * DAY)),
    ])
    await bootApp()
    await waitFor(() => expect(sidebarRowButton(A, 'a0001')).toBeTruthy())

    const sidebarNames = () => {
      const row = sidebarRowButton(A, 'a0001').closest<HTMLElement>(
        '[data-testid="latest-session-row"]'
      )!
      return {
        open: sidebarRowButton(A, 'a0001').getAttribute('aria-label'),
        rename: within(row)
          .getByRole('button', { name: /^Rename / })
          .getAttribute('aria-label'),
        delete: within(row)
          .getByRole('button', { name: /^Delete / })
          .getAttribute('aria-label'),
        secondary: row.querySelector('.nav-latest-session__agent')?.textContent,
      }
    }
    const unfiltered = {
      open: 'Open Report',
      rename: 'Rename Report',
      delete: 'Delete Report',
      secondary: A,
    }
    expect(sidebarNames()).toEqual(unfiltered)

    await openTable(B)
    expect(tableRows()).toContain(`${B}/b0001`)
    expect(sidebarNames()).toEqual(unfiltered)
    expect(tableRowButton(B, 'b0001').getAttribute('aria-label')).toBe(`Open Report (${B} · b0001)`)
  })

  it('S-156: an agent named like another agent’s identifier is told apart from the start, and a page of that agent does not rename it', async () => {
    const bridge = installShellBridge()
    installViewport(20)
    // A's catalog name is B's identifier; B has no name. No session of B loaded.
    serveAccessCatalog(bridge, [{ name: A, displayName: B }, { name: B }])
    const { server } = serveCatalog(bridge, sessionsOf(A, 'a', 5, DEC_1))
    await bootApp()
    // The access catalog comes from the real producer, which loads asynchronously.
    await waitFor(() => expect(screen.getAllByTestId('latest-session-row')).toHaveLength(5))
    await openTable(null)

    const agentLabelOfA = `${B} (${A})`
    const shown = () => ({
      option: agentOptions().find(([value]) => value === A)?.[1],
      cell: tableRowButton(A, 'a0001').querySelector('.all-sessions-row__agent')?.textContent,
      sidebar: sidebarRowButton(A, 'a0001').querySelector('.nav-latest-session__agent')
        ?.textContent,
    })
    expect(shown()).toEqual({ option: agentLabelOfA, cell: agentLabelOfA, sidebar: agentLabelOfA })

    // B's sessions arrive with the next head of `all`.
    server.setRows([...sessionsOf(A, 'a', 5, DEC_1), ...sessionsOf(B, 'b', 5, DEC_1 - DAY)])
    moveClockAhead(31_000)
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await settleTable()
    expect(tableRows().some(row => row.startsWith(`${B}/`))).toBe(true)
    expect(shown()).toEqual({ option: agentLabelOfA, cell: agentLabelOfA, sidebar: agentLabelOfA })
  })
})

describe('All sessions table — chains, holds and retries (C10) [comp]', () => {
  const tailsOf = (bridge: Bridge, feed: string) =>
    catalogCalls(bridge).filter(call => call.feed === feed && call.tail).length
  const headsOf = (bridge: Bridge, feed: string) =>
    catalogCalls(bridge).filter(call => call.feed === feed && !call.tail).length

  it('S-80: a head that publishes during a tail trims the table and, without a scroll, pages the new chain; the old tail lands with no effect', async () => {
    const bridge = installShellBridge()
    installViewport(20)
    const catalog = [...catalogRowsFor(), ...sessionsOf(A, 'a', 400, DEC_1)]
    const { server, faults, held } = serveCatalog(bridge, catalog)
    await bootApp()
    await openTable(A)
    scrollTableToEnd()
    await settleTable()
    expect(tableRowCount()).toBeGreaterThan(CATALOG_PAGE_LIMIT)

    // The user is at the end: the next tail is slow.
    faults.push({ match: isTailOf(A), hold: true })
    scrollTableToEnd()
    await settleTable()
    expect(held).toHaveLength(1)

    // Sixty new sessions, then a head of A past its cooldown.
    server.addRows(sessionsOf(A, 'n', 60, DEC_1 + DAY))
    const tailsBefore = tailsOf(bridge, `agent:${A}`)
    moveClockAhead(31_000)
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await settleTable()
    const newest = keysOf(inServerOrder(server.rows().filter(row => row.hostRef === A)))
    const newChainTails = tailsOf(bridge, `agent:${A}`) - tailsBefore
    expect(newChainTails, 'page 2 of the new chain, no scroll').toBeGreaterThanOrEqual(1)
    expect(tableRows()).toEqual(newest.slice(0, (1 + newChainTails) * CATALOG_PAGE_LIMIT))

    const rowsBefore = tableRows()
    act(() => held[0]!.release())
    await settleTable()
    expect(tableRows()).toEqual(rowsBefore)
  })

  it('S-126: a table filtered by a held agent pages to the end keeping nothing; a release whose forced head fails shows Retry on the empty table, and Retry reaches session 51', async () => {
    const bridge = installShellBridge()
    installViewport(20)
    setChatTimes({ [Z]: '2026-12-05T10:00:00.000Z' })
    const rowsOfA = sessionsOf(A, 'a', 80, DEC_1)
    const catalog = [...catalogRowsFor(), ...rowsOfA]
    const { faults, held } = serveCatalog(bridge, catalog)
    await bootApp()
    await openTable(A)
    expect(tableRowCount()).toBe(CATALOG_PAGE_LIMIT)

    // While paging on with every row held back, the empty table reads as
    // loading: neither "No sessions" nor a blank card.
    faults.push({ match: isTailOf(A), hold: true })
    await holdHost(bridge, A, 'a0001')
    await settleTable()
    expect(tableRowCount()).toBe(0)
    expect(held, 'a tail of the held agent in flight').toHaveLength(1)
    expect({ empty: emptyShown(), loading: loadingShown() }).toEqual({
      empty: false,
      loading: true,
    })
    act(() => held[0]!.release())
    await settleTable()
    expect(tableRowCount()).toBe(0)
    // Paging went on to the end without keeping a row, and a focus head
    // during the hold keeps the table empty without a Retry.
    moveClockAhead(31_000)
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await settleTable()
    expect(failedMoreRow()).toBeNull()

    // The release's forced head fails.
    faults.push({ match: isHeadOf(A), error: () => serverError(502) })
    bridge.rpc.wakeHost.mockResolvedValue(await ipcWakeAnswer('wake-requested'))
    act(() => {
      recorder.vm!.handleSelectChatAgent(A)
    })
    await settle()
    expect(recorder.vm?.isHostAccessBlocked(A)).toBe(false)
    await openTable(A)
    expect(tableRowCount()).toBe(0)
    expect(failedMoreRow(), 'Retry on the empty table').not.toBeNull()

    fireEvent.click(within(failedMoreRow()!).getByRole('button', { name: 'Retry' }))
    await settleTable()
    await scrollTableThrough()
    expect(tableRows()).toContain(`${A}/a0051`)
    expect(tableRows()).toEqual(keysOf(inServerOrder(catalog.filter(row => row.hostRef === A))))
  })

  it('S-134: a forced head of A deferred by a 429 waits while its feed is unmounted, and goes out as soon as the table mounts it again', async () => {
    const bridge = installShellBridge()
    installViewport(20)
    setChatTimes({ [Z]: '2026-12-05T10:00:00.000Z' })
    const catalog = [...catalogRowsFor(), ...sessionsOf(A, 'a', 30, DEC_1)]
    const { faults } = serveCatalog(bridge, catalog)
    await bootApp()
    await openTable(A)
    await holdHost(bridge, A, 'a0001')
    await settleTable()

    // Release: the forced head of A gets a 429, and the user opens B meanwhile.
    faults.push({ match: isHeadOf(A), error: () => rateLimited('5') })
    bridge.rpc.wakeHost.mockResolvedValue(await ipcWakeAnswer('wake-requested'))
    act(() => {
      recorder.vm!.handleSelectChatAgent(A)
    })
    await settle()
    clickSidebarRow(B, Z)
    await waitFor(() => expect(recorder.vm?.selectedAgent).toBe(B))
    const headsAfterRelease = headsOf(bridge, `agent:${A}`)
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 5_500))
    })
    await settle()
    expect(headsOf(bridge, `agent:${A}`), 'no head for an unmounted feed').toBe(headsAfterRelease)

    faults.push({ match: isHeadOf(A), error: () => serverError(502) })
    await openTable(A)
    expect(headsOf(bridge, `agent:${A}`)).toBe(headsAfterRelease + 1)
    expect(failedMoreRow(), 'Retry under the table').not.toBeNull()
  }, 30_000)

  it('S-135: a forced head of `all` that fails after the access list adds an agent shows Retry in the tab', async () => {
    const bridge = installShellBridge()
    installViewport(20)
    serveAccessCatalog(bridge, [{ name: A }])
    const catalog = [...sessionsOf(A, 'a', 150, DEC_1), ...sessionsOf(B, 'b', 10, DEC_1 - DAY)]
    const { faults } = serveCatalog(bridge, catalog)
    await bootApp()
    await waitFor(() =>
      expect(screen.getAllByTestId('latest-session-row').length).toBeGreaterThan(0)
    )
    await openTable(null)
    expect(tableRowCount()).toBe(CATALOG_PAGE_LIMIT)

    // E13: the access list gains B; its forced head of `all` fails.
    faults.push({ match: isHeadOf(null), error: () => serverError(502) })
    serveAccessCatalog(bridge, [{ name: A }, { name: B }])
    await act(async () => {
      await recorder.vm!.handleRefreshWorkspaceData('agents')
    })
    await settleTable()
    expect(failedMoreRow(), formatTimeline(recorder, 'S-135')).not.toBeNull()
  })
})

describe('One title per chat across surfaces (C11) [comp]', () => {
  it('S-157: a chat renamed elsewhere that only its agent’s feed has seen keeps the title of `all` in the sidebar, the table, the header and the rename editor', async () => {
    const bridge = installShellBridge()
    installViewport(20)
    const k = dbRow(A, 'k', DEC_1, { title: 'Bar' })
    const { server } = serveCatalog(bridge, [...catalogRowsFor(), k])
    await bootApp()

    // Renamed on another device, and a new chat with the same title: only a
    // head of A's own feed sees them (opening k past A's cooldown), not `all`.
    server.setRows([
      ...catalogRowsFor(),
      dbRow(A, 'k', DEC_1, { title: 'Foo' }),
      dbRow(A, 'j', DEC_1 - 60_000, { title: 'Foo' }),
    ])
    const headsOfAll = () =>
      catalogCalls(bridge).filter(call => call.feed === 'all' && !call.tail).length
    const allHeadsBefore = headsOfAll()
    moveClockAhead(31_000)
    clickSidebarRow(A, 'k')
    await waitFor(() => expect(recorder.vm?.activeChatId).toBe('k'))
    await settle()
    await openTable(A)
    expect(headsOfAll(), 'no new head of `all`').toBe(allHeadsBefore)

    const copy = (button: HTMLElement) =>
      button.querySelector('.all-sessions-row__primary, .nav-latest-session__title')?.textContent
    expect({
      sidebar: [
        copy(sidebarRowButton(A, 'k')),
        sidebarRowButton(A, 'k').getAttribute('aria-label'),
      ],
      tableK: [copy(tableRowButton(A, 'k')), tableRowButton(A, 'k').getAttribute('aria-label')],
      tableJ: [copy(tableRowButton(A, 'j')), tableRowButton(A, 'j').getAttribute('aria-label')],
    }).toEqual({
      sidebar: ['Bar', 'Open Bar'],
      tableK: ['Bar', 'Open Bar'],
      tableJ: ['Foo', 'Open Foo'],
    })

    // New chat lists A's sessions from A's own feed, under the same titles.
    fireEvent.click(screen.getByRole('button', { name: 'New chat' }))
    await settle()
    const newChatTitle = (chatId: string) =>
      document
        .querySelector(`.agent-dedicated-session-row[data-chat-id="${chatId}"]`)
        ?.querySelector('.agent-dedicated-session-title')?.textContent
    expect({ k: newChatTitle('k'), j: newChatTitle('j') }).toEqual({ k: 'Bar', j: 'Foo' })
    await openTable(A)

    // Back in the conversation: the header names it "Bar", and the editor
    // starts from "Bar", so renaming it to "Foo" is a change.
    fireEvent.click(tableRowButton(A, 'k'))
    await settle()
    const breadcrumb = screen.getByRole('navigation', { name: 'Chat breadcrumb' })
    expect(within(breadcrumb).getByText('Bar')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Conversation actions for Bar' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
    const input = screen.getByRole('textbox', { name: 'Rename conversation' }) as HTMLInputElement
    expect(input.value).toBe('Bar')
    fireEvent.change(input, { target: { value: 'Foo' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await settle()
    expect(
      (bridge.rpc.renameSession.mock.calls as unknown[][]).some(call => call.includes('Foo'))
    ).toBe(true)
  })
})
