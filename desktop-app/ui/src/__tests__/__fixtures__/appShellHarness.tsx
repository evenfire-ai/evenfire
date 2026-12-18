import { vi } from 'vitest'
import { AgentTaskTrackerProvider } from '@contexts/AgentTaskTrackerContext'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen } from '@testing-library/react'
import { type SessionCatalogDbRow } from '@clerum/session-catalog-contract'
import { accessCatalogFromWire } from '@components/agents/__tests__/__fixtures__/accessCatalog'
import { installAppControllerClerum } from '@hooks/domain/__tests__/__fixtures__/appControllerHarness'
import { serverSessionMessages } from '@hooks/domain/__tests__/__fixtures__/catalogFixtures'
import { uninstallMockClerum } from '@hooks/domain/__tests__/__fixtures__/mockClerum'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { App } from '@/App'
import type { CatalogSessionsQuery, ChatIndex } from '../../../../src/types'
import type { AppRecorder } from './appViewModelRecorder'

/**
 * Full `App` mount over a mocked `window.clerum` (the IPC boundary), shared by the
 * suites that observe the real coordinator through `appViewModelRecorder`.
 *
 * Two agents: A owns chats X (newest) and Y; B owns Z. `requestAnimationFrame` is
 * captured so post-paint work runs only when a test flushes it.
 */
export const A = 'agent-a'
export const B = 'agent-b'
export const X = 'chat-x'
export const Y = 'chat-y'
export const Z = 'chat-z'

const DEFAULT_CHAT_TIMES = {
  [X]: '2026-11-20T10:00:00.000Z',
  [Y]: '2026-11-19T10:00:00.000Z',
  [Z]: '2026-11-18T10:00:00.000Z',
}
type ChatTimes = typeof DEFAULT_CHAT_TIMES

let chatTimes: ChatTimes = { ...DEFAULT_CHAT_TIMES }

type ExtraChat = { agentRef: typeof A | typeof B; id: string; title: string; at: string }
let extraChats: ExtraChat[] = []

/**
 * Adds chats to agent A or B for the current test, in both the local index and
 * the server catalog. The sidebar previews only the newest sessions, so a test
 * that needs "Show all" adds enough of them. `setUpShellEnvironment` clears them.
 */
export function addChats(chats: ExtraChat[]) {
  extraChats = [...extraChats, ...chats]
}

const extraChatsOf = (agentRef: string) =>
  extraChats.filter(chat => chat.agentRef === (agentRef === A ? A : B))

/**
 * Overrides the activity time of chats X/Y/Z for the current test. Both the local
 * index and the server catalog read it, so per-agent recency (`pickLatestAgent`)
 * follows. `setUpShellEnvironment` restores the defaults: A (via X) is newest.
 */
export function setChatTimes(overrides: Partial<ChatTimes>) {
  chatTimes = { ...chatTimes, ...overrides }
}

const frames: FrameRequestCallback[] = []

export function indexFor(agentRef: string): ChatIndex {
  const T_X = chatTimes[X]
  const T_Y = chatTimes[Y]
  const T_Z = chatTimes[Z]
  const chats =
    agentRef === A
      ? [
          { id: X, title: 'Chat X', createdAt: T_X, updatedAt: T_X, messageCount: 2 },
          { id: Y, title: 'Chat Y', createdAt: T_Y, updatedAt: T_Y, messageCount: 2 },
        ]
      : [{ id: Z, title: 'Chat Z', createdAt: T_Z, updatedAt: T_Z, messageCount: 2 }]
  for (const chat of extraChatsOf(agentRef)) {
    chats.push({
      id: chat.id,
      title: chat.title,
      createdAt: chat.at,
      updatedAt: chat.at,
      messageCount: 2,
    })
  }
  return {
    version: 1,
    lastActiveChatId: agentRef === A ? X : Z,
    onboardingDismissed: false,
    chats,
  }
}

/**
 * The session catalog the harness serves: X/Y of A, Z of B and the extra chats,
 * with the same titles and activity times as the local index. Encoded into
 * pages by the contract's producer (the fake catalog server).
 */
export function catalogRowsFor(agentRef?: string): SessionCatalogDbRow[] {
  const rows = [
    dbRow(A, X, Date.parse(chatTimes[X]), { title: 'Chat X' }),
    dbRow(A, Y, Date.parse(chatTimes[Y]), { title: 'Chat Y' }),
    dbRow(B, Z, Date.parse(chatTimes[Z]), { title: 'Chat Z' }),
    ...extraChats.map(chat =>
      dbRow(chat.agentRef, chat.id, Date.parse(chat.at), { title: chat.title })
    ),
  ]
  return agentRef === undefined ? rows : rows.filter(row => row.hostRef === agentRef)
}

/**
 * Serves the access catalog through the REAL main-process producer
 * (`AppService.getAccessCatalog`) with the given agents and display names, for
 * the team the session is currently in. Reassign it to change the catalog a
 * later refresh (a team switch) returns.
 */
export function serveAccessCatalog(
  bridge: ReturnType<typeof installShellBridge>,
  agents: Array<{ name: string; displayName?: string }>
) {
  bridge.access.refreshCatalog = vi.fn(async () => {
    const me = await bridge.auth.getSessionState()
    return accessCatalogFromWire(
      agents.map(agent => ({ ...agent, contextRef: null })),
      { id: me.me.id, teamId: me.me.teamId }
    )
  })
}

/** Installs the bridge with the namespaces `App` touches on mount. */
export function installShellBridge() {
  const { clerum } = installAppControllerClerum({ agentNames: [A, B] })
  const bridge = window.clerum as unknown as Record<string, any>
  bridge.chat.getIndex = vi.fn(async (agentRef: string) => indexFor(agentRef))
  bridge.rpc.getHostModels = vi.fn().mockResolvedValue({ models: [] })
  // The catalog is read as it stands when a request leaves, so a test that
  // changes the chat times or adds chats after install is served the new rows.
  bridge.catalog.listSessions = vi.fn((query: CatalogSessionsQuery = {}) => {
    clerum.catalogServer.setRows(catalogRowsFor())
    return clerum.catalogServer.listSessions(query)
  })
  bridge.rpc.loadSessionMessages = vi.fn((_hostRef: string, agent: string, chatId: string) =>
    serverSessionMessages(agent, chatId)
  )
  bridge.app = { rendererReady: vi.fn().mockResolvedValue(undefined) }
  bridge.shortcuts = { onCommand: vi.fn(() => vi.fn()) }
  bridge.sandboxUi = {
    listApps: vi.fn().mockResolvedValue({ apps: [] }),
    listPendingDeepLinks: vi.fn().mockResolvedValue({ links: [] }),
    clearPendingDeepLinks: vi.fn().mockResolvedValue(undefined),
    onDeepLink: vi.fn(() => vi.fn()),
    onSessionInvalidated: vi.fn(() => vi.fn()),
    onTitleChanged: vi.fn(() => vi.fn()),
    onClosed: vi.fn(() => vi.fn()),
    onRefreshError: vi.fn(() => vi.fn()),
    onFindResult: vi.fn(() => vi.fn()),
    open: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    getLocation: vi.fn().mockResolvedValue(null),
    setVisible: vi.fn().mockResolvedValue(undefined),
    setBounds: vi.fn().mockResolvedValue(undefined),
    capturePreview: vi.fn().mockResolvedValue(null),
    stopFindInPage: vi.fn().mockResolvedValue(undefined),
    focusActive: vi.fn().mockResolvedValue(true),
    reload: vi.fn().mockResolvedValue(undefined),
  }
  bridge.pluginSdk = { onOpenGfsResource: vi.fn(() => vi.fn()) }
  return bridge
}

/**
 * Writes one user message per chat through the bridge's REAL chat store
 * (`chat.create` + `chat.appendMessages`), so an opened chat shows its own
 * transcript. Call it after `installShellBridge` and before `bootApp`.
 */
export async function seedTranscripts(chats: Array<{ agentRef: string; id: string }>) {
  const bridge = window.clerum as unknown as Record<string, any>
  for (const chat of chats) {
    await bridge.chat.create(chat.agentRef, chat.id)
    await bridge.chat.appendMessages(chat.agentRef, chat.id, [
      {
        id: `${chat.id}-seed`,
        role: 'user',
        content: transcriptText(chat.agentRef, chat.id),
        timestamp: 1,
      },
    ])
  }
}

/**
 * The text `seedTranscripts` stores for one chat. Bracketed so no chat's text is a
 * prefix of another's (`chat-b1` / `chat-b10`) when a test searches the page.
 */
export const transcriptText = (agentRef: string, chatId: string) =>
  `[transcript of ${agentRef}/${chatId}]`

/**
 * Puts every session and transcript read of the bridge under `schedule`, so a
 * test decides the order in which they resolve. It wraps whatever the harness
 * serves (the index, the session catalog, last-active writes and both transcript
 * loads), keeping where sessions come from in this file only.
 */
export function scheduleShellReads(
  bridge: ReturnType<typeof installShellBridge>,
  schedule: <Args extends unknown[], R>(
    fn: (...args: Args) => Promise<R>
  ) => (...args: Args) => Promise<R>
) {
  const wrap = (target: Record<string, any>, method: string) => {
    const served = target[method].getMockImplementation() as (...args: unknown[]) => unknown
    const scheduled = schedule(async (...args: unknown[]) => served(...args))
    target[method].mockImplementation(scheduled)
  }
  wrap(bridge.chat, 'getIndex')
  wrap(bridge.chat, 'setLastActive')
  wrap(bridge.chat, 'loadMessages')
  wrap(bridge.catalog, 'listSessions')
  wrap(bridge.rpc, 'loadSessionMessages')
}

export function renderApp() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <AgentTaskTrackerProvider>
        <App />
      </AgentTaskTrackerProvider>
    </QueryClientProvider>
  )
}

export async function flushFrames() {
  for (let pass = 0; pass < 8 && frames.length; pass += 1) {
    await act(async () => {
      frames.splice(0).forEach(callback => callback(performance.now()))
      await Promise.resolve()
    })
  }
}

/**
 * Real `setImmediate`, captured before any test fakes timers: the chat store
 * under the bridge writes real files, so a settle on a fake clock must still
 * yield real event-loop turns for that I/O to finish.
 */
const realSetImmediate = globalThis.setImmediate
let fakeClockSettle = false

/**
 * For suites that run on fake timers without `shouldAdvanceTime`: `settle`
 * then runs only timers already due (`advanceTimersByTimeAsync(0)`) plus real
 * I/O turns, so the fake clock moves only when the suite advances it.
 * `setUpShellEnvironment` turns it off again.
 */
export function useFakeClockSettle(enabled: boolean) {
  fakeClockSettle = enabled
}

export async function settle(rounds = 12) {
  for (let i = 0; i < rounds; i += 1) {
    await flushFrames()
    await act(async () => {
      if (fakeClockSettle) {
        await vi.advanceTimersByTimeAsync(0)
        await new Promise(resolve => realSetImmediate(resolve))
        await new Promise(resolve => realSetImmediate(resolve))
      } else {
        await new Promise(resolve => setTimeout(resolve, 5))
      }
    })
  }
}

/** Mounts `App` and waits until the authenticated shell has settled. */
export async function bootApp() {
  renderApp()
  for (let pass = 0; pass < 8; pass += 1) {
    if (screen.queryByTestId('nav-files')) break
    await flushFrames()
    await act(async () => {
      await Promise.resolve()
    })
  }
  await screen.findByTestId('nav-files')
  await settle()
}

const BLANK_CHAT_TAB = /^([^:]+):chat\([^/]*\/BLANK\)$/

/**
 * Blank chat tabs (`<id>:chat(<agent>/BLANK)`) seen in any commit since `index`
 * whose id was not already a blank tab in `tabsBefore`. Comparing ids, not the
 * mere presence of a blank, keeps a pre-existing blank from hiding a new one.
 */
export function blankTabsCreatedSince(recorder: AppRecorder, index: number, tabsBefore: string) {
  const blankBefore = new Set(
    tabsBefore.split(' ').flatMap(entry => BLANK_CHAT_TAB.exec(entry)?.[1] ?? [])
  )
  const created = new Set<string>()
  for (const snapshot of recorder.timeline.slice(index)) {
    for (const entry of snapshot.tabs.split(' ')) {
      const id = BLANK_CHAT_TAB.exec(entry)?.[1]
      if (id && !blankBefore.has(id)) created.add(entry)
    }
  }
  return [...created]
}

export function formatTimeline(recorder: AppRecorder, label: string) {
  const lines = recorder.timeline.map(
    (s, i) =>
      `${String(i).padStart(3)} [${s.step}] nav=${s.navItem} sel=${s.selectedAgent} chat=${s.activeChatId} active=${s.activeTabId} | ${s.tabs}`
  )
  return `\n==== ${label} ====\n${lines.join('\n')}\n`
}

export function setUpShellEnvironment(recorder: AppRecorder) {
  fakeClockSettle = false
  frames.length = 0
  chatTimes = { ...DEFAULT_CHAT_TIMES }
  extraChats = []
  recorder.timeline.length = 0
  recorder.vm = null
  recorder.step = 'boot'
  window.localStorage.clear()
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.spyOn(console, 'info').mockImplementation(() => undefined)
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.push(callback)
    return frames.length
  })
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()
    }
  )
  vi.stubGlobal(
    'matchMedia',
    vi.fn(
      () =>
        ({
          matches: false,
          media: '(max-width: 759px)',
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }) as MediaQueryList
    )
  )
  Object.defineProperty(Element.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn(),
  })
}

export async function tearDownShellEnvironment() {
  fakeClockSettle = false
  cleanup()
  await new Promise(resolve => window.setTimeout(resolve, 0))
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  uninstallMockClerum()
}
