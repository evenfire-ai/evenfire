// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import fc from 'fast-check'
import type { AsyncCommand, Scheduler } from 'fast-check'
import { SIDEBAR_SESSION_PREVIEW_LIMIT } from '@constants/navigation'
import {
  agentDisplayLabels,
  sessionDisplayLabels,
  sessionPresentationKey,
} from '@lib/agentDisplayLabels'
import {
  A,
  B,
  X,
  Y,
  Z,
  addChats,
  blankTabsCreatedSince,
  bootApp,
  formatTimeline,
  installShellBridge,
  scheduleShellReads,
  seedTranscripts,
  serveAccessCatalog,
  setChatTimes,
  setUpShellEnvironment,
  settle,
  tearDownShellEnvironment,
  transcriptText,
} from './__fixtures__/appShellHarness'
import type { AppRecorder } from './__fixtures__/appViewModelRecorder'

/**
 * Model-based oracle for the sidebar "Chats", "Show all", "View all" and All
 * sessions flows. The REAL `App` runs over the harness
 * bridge; `fc.scheduler()` owns every session/transcript read (index, catalog,
 * last-active write, both transcript loads), so the awaits of the selection
 * flow resolve in an order fast-check chooses. A trivial reference model —
 * tabs, the active tab, the selected agent and the drawer intent — applies the
 * declared navigation rule of each gesture, and the app is compared with it AT
 * REST, plus the per-gesture checks (no new blank tab, the requested chat is
 * shown, bounded reads) when the gesture ran to rest before the next one.
 *
 * Interleavings it walks: each gesture ends at rest, after 0–2 scheduled reads,
 * or "raw" (no read released and no animation frame flushed), so the next
 * gesture lands inside the effect's index read, the last-active write of a
 * switch, the catalog continuation (its frame and its `listSessions` read) or
 * the transcript loads. The clock moves past the feeds' head cooldown before
 * every gesture, so `listSessions` reaches the scheduler instead of being
 * skipped. React's own commit is not controlled; access holds and the delete
 * and rename IPC are not generated.
 *
 * Scope boundaries the model enforces through preconditions, because they are
 * known behaviours outside this change (they must not fail the oracle):
 * - no host access holds, including while entering the sessions list;
 * - "Agent details" only full screen with the drawer intent closed (with the
 *   intent alive it reaches the ChatPage autoselect inside the drawer);
 * - New chat only with an agent selected (with none, the drawer New chat mounts
 *   the ChatPage autoselect inside the drawer);
 * - catalog refreshes (team switches) only off the chat route: on it the team
 *   switch resets the focused chat through the selection effect's implicit
 *   autoselect, which reproduces the same on the base (`ae5c6c77e`);
 * - chat picks while the drawer is visible are not generated: the drawer
 *   selection machine has its own oracle (useAppController.drawerSelection.model);
 * - re-entering Files with the intent still open after "Chats" ("Chats" does
 *   not close the intent, preexisting): depending on which read resolves first, the
 *   drawer shows a new chat (a blank tab) or the chat that was open. The model
 *   accepts either and adopts the one the app chose.
 *
 * Parts of the model mirror app rules on purpose, because they are the declared
 * rule the gesture must follow, not a re-derivation of the result: `drawerBlank`
 * and `enter` restate how the drawer reconcile places `(agent, no chat)` (reuse
 * the first blank, else append), `openDrawer` restates how the drawer reopens a
 * last chat tab that is a blank bound to an agent (in place, adopting its
 * agent), and `expectedLabels` calls the label allocator
 * on the model's full list. The allocator's own rules are proven in
 * `agentDisplayLabels.test.ts`; here it only fixes what each surface must show.
 *
 * Runs: ALL_SESSIONS_MODEL_RUNS (default 20) × up to 16 gestures over every
 * gesture, plus half as many over the drawer-intent gestures; pinned
 * counterexamples that once escaped run first, on top of those. Each run mounts
 * the full App and costs ~2.3–3.5 s, so the default 30 runs take ~70–105 s in
 * isolation and several times that inside the full suite, where this is the
 * slowest file. Set ALL_SESSIONS_MODEL_RUNS lower to shorten a CI or local run.
 */

const RUNS = Number(process.env.ALL_SESSIONS_MODEL_RUNS ?? 20)

const recorder = vi.hoisted((): AppRecorder => ({ timeline: [], step: 'boot' }))

vi.mock('@hooks/useAppController', async importOriginal => {
  const mod = await importOriginal<typeof import('@hooks/useAppController')>()
  const { recordingUseAppController } = await import('./__fixtures__/appViewModelRecorder')
  return { ...mod, useAppController: recordingUseAppController(mod.useAppController, recorder) }
})

// ─── Fixture: one session list, seeded through the harness ────────────────────

type Agent = typeof A | typeof B
const AGENTS: readonly Agent[] = [A, B]
type Session = { agentRef: Agent; id: string; title: string; at: string }

/**
 * A owns seven chats (more than New chat previews, so it offers "View all"); B
 * owns twelve. Nineteen in all, more than the sidebar previews ("Show all").
 * "Plan" is a title both agents use, so session labels can collide.
 */
const EXTRA: Session[] = [
  { agentRef: A, id: 'a-plan', title: 'Plan', at: '2026-11-17T10:00:00.000Z' },
  { agentRef: B, id: 'b-plan', title: 'Plan', at: '2026-11-16T10:00:00.000Z' },
  ...['a3', 'a4', 'a5', 'a6'].map((key, index) => ({
    agentRef: A as Agent,
    id: `chat-${key}`,
    title: `Chat ${key.toUpperCase()}`,
    at: new Date(Date.UTC(2026, 10, 10 - index, 10)).toISOString(),
  })),
  ...Array.from({ length: 10 }, (_, index) => ({
    agentRef: B as Agent,
    id: `chat-b${index + 1}`,
    title: `Chat B${index + 1}`,
    at: new Date(Date.UTC(2026, 9, 30 - index, 10)).toISOString(),
  })),
]
const SEEDED: Session[] = [
  { agentRef: A, id: X, title: 'Chat X', at: '2026-11-20T10:00:00.000Z' },
  { agentRef: A, id: Y, title: 'Chat Y', at: '2026-11-19T10:00:00.000Z' },
  { agentRef: B, id: Z, title: 'Chat Z', at: '2026-11-18T10:00:00.000Z' },
  ...EXTRA,
]
const ALL_SESSIONS: Session[] = [...SEEDED].sort((left, right) => right.at.localeCompare(left.at))
const PREVIEW = ALL_SESSIONS.slice(0, SIDEBAR_SESSION_PREVIEW_LIMIT)
/** `pickLatestAgent` over this fixture: X, the newest chat, is A's. */
const LATEST_AGENT: Agent = A

const CATALOGS = {
  distinct: { [A]: 'Alpha', [B]: 'Beta' },
  colliding: { [A]: 'Helper', [B]: 'Helper' },
} as const
type CatalogKind = keyof typeof CATALOGS

// ─── Reference model ─────────────────────────────────────────────────────────

type MTab =
  | { kind: 'chat'; agentRef: Agent; chatId: string }
  | { kind: 'blank'; agentRef: Agent | null }
  | { kind: 'sessions'; agentFilter: Agent | null }
  | { kind: 'files' }
  | { kind: 'settings' }

type Model = {
  tabs: MTab[]
  active: number
  /** The last chat-kind tab (persisted or blank) that was active. */
  lastChat: number | null
  selectedAgent: Agent | null
  drawerIntent: boolean
  /** Files re-entered with the intent open: blank or open chat, decided at rest. */
  drawerAmbiguous: boolean
  catalog: CatalogKind
}

const isChatKind = (tab: MTab | undefined) => tab?.kind === 'chat' || tab?.kind === 'blank'
const isDivertable = (tab: MTab | undefined) => tab?.kind === 'files' || tab?.kind === 'settings'
const activeOf = (m: Model) => m.tabs[m.active]
const drawerVisibleIn = (m: Model) => m.drawerIntent && isDivertable(activeOf(m))

function setActive(m: Model, index: number) {
  m.active = index
  if (isChatKind(m.tabs[index])) m.lastChat = index
}

/** The reconcile keeps an active blank aligned with the selected agent. */
function normalize(m: Model) {
  const active = activeOf(m)
  if (active?.kind === 'blank' && m.selectedAgent) active.agentRef = m.selectedAgent
}

/** The drawer shows `(selectedAgent, no chat)`: reuse the first blank, else append one. */
function drawerBlank(m: Model) {
  const index = m.tabs.findIndex(tab => tab.kind === 'blank')
  const blank = m.tabs[index]
  if (blank && blank.kind === 'blank') blank.agentRef = m.selectedAgent
  else m.tabs.push({ kind: 'blank', agentRef: m.selectedAgent })
  // The drawer's blank becomes the last chat tab (prepareDrawerBlankChatTab
  // remembers it), so a later "Chats" click focuses it.
  m.lastChat = index >= 0 ? index : m.tabs.length - 1
}

function upsert(m: Model, match: (tab: MTab) => boolean, make: () => MTab) {
  const index = m.tabs.findIndex(match)
  if (index >= 0) {
    m.tabs[index] = make()
    return index
  }
  m.tabs.push(make())
  return m.tabs.length - 1
}

/** `openChatTab`: dedupe by chat, else collapse into the active blank, else append. */
function openChat(m: Model, agentRef: Agent, chatId: string) {
  const existing = m.tabs.findIndex(
    tab => tab.kind === 'chat' && tab.agentRef === agentRef && tab.chatId === chatId
  )
  if (existing >= 0) setActive(m, existing)
  else if (activeOf(m)?.kind === 'blank') m.tabs[m.active] = { kind: 'chat', agentRef, chatId }
  else {
    m.tabs.push({ kind: 'chat', agentRef, chatId })
    setActive(m, m.tabs.length - 1)
  }
  m.selectedAgent = agentRef
}

function openSessions(m: Model, agentFilter: Agent | null) {
  const index = upsert(
    m,
    tab => tab.kind === 'sessions',
    () => ({ kind: 'sessions', agentFilter })
  )
  setActive(m, index)
  m.drawerIntent = false
}

/** Entering a drawer host from the chat route with the intent open (preexisting). */
function enter(m: Model, index: number) {
  const fromChat = isChatKind(activeOf(m))
  setActive(m, index)
  if (fromChat && drawerVisibleIn(m)) m.drawerAmbiguous = true
}

/**
 * Settles an ambiguous re-entry (see the docstring): adopts the drawer blank
 * when the app placed one, keeps the tabs when the drawer kept the open chat.
 */
function resolveDrawer(m: Model) {
  if (!m.drawerAmbiguous) return
  m.drawerAmbiguous = false
  const withBlank = structuredClone(m)
  drawerBlank(withBlank)
  const real = JSON.stringify(projectReal())
  if (real === JSON.stringify(projectModel(m))) return
  // Anything else fails the comparison against the blank variant.
  m.tabs = withBlank.tabs
}

function sessionsIn(filter: Agent | null) {
  return ALL_SESSIONS.filter(session => filter === null || session.agentRef === filter)
}

function expectedLabels(catalog: CatalogKind) {
  const names = CATALOGS[catalog]
  const agentLabels = agentDisplayLabels(
    [...Object.keys(names), ...ALL_SESSIONS.map(session => session.agentRef)],
    names
  )
  return { agentLabels, sessionLabels: sessionDisplayLabels(ALL_SESSIONS, agentLabels) }
}

// ─── Real side ────────────────────────────────────────────────────────────────

type ShellBridge = ReturnType<typeof installShellBridge>
type Real = {
  bridge: ShellBridge
  scheduler: Scheduler
  advance: ReturnType<typeof vi.fn>
  team: number
  teamSwitches: Promise<unknown>[]
  /** Whether the previous gesture ran to rest (per-gesture checks need it). */
  atRest: boolean
  /** Added to `Date.now`; moved past the feeds' head cooldown before every gesture. */
  clock: { offset: number }
}

/** Longer than the feeds' 30 s head cooldown. */
const CATALOG_CACHE_STEP_MS = 31_000

function projectReal(): string[] {
  return recorder.vm!.workspaceTabs.tabs.map(tab => {
    if (tab.kind === 'chat') {
      return tab.chat?.chatId
        ? `chat:${tab.chat.agentRef}/${tab.chat.chatId}`
        : `blank:${tab.chat?.agentRef ?? '-'}`
    }
    if (tab.kind === 'sessions') return `sessions:${tab.sessions?.agentFilter ?? '*'}`
    return tab.kind
  })
}

function projectModel(m: Model): string[] {
  return m.tabs.map(tab => {
    if (tab.kind === 'chat') return `chat:${tab.agentRef}/${tab.chatId}`
    if (tab.kind === 'blank') return `blank:${tab.agentRef ?? '-'}`
    if (tab.kind === 'sessions') return `sessions:${tab.agentFilter ?? '*'}`
    return tab.kind
  })
}

const drawerVisible = () => document.querySelector('.content-panel--chat-drawer-open') !== null

function counts(real: Real) {
  return {
    getIndex: real.bridge.chat.getIndex.mock.calls.length as number,
    catalogReads: real.bridge.catalog.listSessions.mock.calls.length as number,
    advance: real.advance.mock.calls.length,
  }
}

/**
 * K1 now that All sessions reads its own catalog feed, since `fromCall`: no
 * tail (nothing here scrolls the table), at most one head per feed, and, when
 * `onlyFeed` is given, no head of any other feed. Entering the tab heads its
 * visible feed and the selection heads the selected agent's, each within its
 * cooldown.
 */
function catalogReadsBounded(real: Real, fromCall: number, onlyFeed?: string) {
  const perFeed = new Map<string, number>()
  const calls = real.bridge.catalog.listSessions.mock.calls as Array<
    [{ agent?: string; cursor?: string }?]
  >
  for (const [query] of calls.slice(fromCall)) {
    if (query?.cursor !== undefined) return false
    const feed = query?.agent ? `agent:${query.agent}` : 'all'
    if (onlyFeed !== undefined && feed !== onlyFeed) return false
    perFeed.set(feed, (perFeed.get(feed) ?? 0) + 1)
  }
  return [...perFeed.values()].every(heads => heads <= 1)
}

/** Resolves every scheduled read (and those they start) and lets the app settle. */
async function drain(real: Real) {
  for (let round = 0; round < 40; round += 1) {
    await settle(3)
    await act(async () => {
      await Promise.allSettled(real.teamSwitches)
    })
    if (real.scheduler.count() === 0) {
      await settle(6)
      if (real.scheduler.count() === 0) {
        real.teamSwitches = []
        return
      }
    }
    await act(async () => {
      await real.scheduler.waitAll()
    })
  }
  throw new Error(`the scheduler did not drain\n${real.scheduler.report().join('\n')}`)
}

/** Lets the scheduler resolve up to `releases` pending reads, in its own order. */
async function release(real: Real, releases: number) {
  for (let step = 0; step < releases && real.scheduler.count() > 0; step += 1) {
    await act(async () => {
      await real.scheduler.waitOne()
    })
    await settle(2)
  }
}

type Settle = 'rest' | 'raw' | 0 | 1 | 2
const settleArb = fc.constantFrom<Settle>('rest', 'rest', 'rest', 'raw', 0, 1, 2)

async function finish(real: Real, mode: Settle) {
  if (mode === 'rest') await drain(real)
  else if (mode === 'raw') {
    // Leaves queued animation frames (the catalog continuation) for the next gesture.
    await act(async () => {
      await Promise.resolve()
    })
  } else await settle(2).then(() => release(real, mode))
  real.atRest = mode === 'rest'
}

function expectEq(label: string, actual: unknown, expected: unknown) {
  expect(actual, formatTimeline(recorder, label)).toEqual(expected)
}

/** The state at rest, against the model: tabs, active tab, selection, drawer, lists, labels. */
function assertAtRest(m: Model, label: string) {
  const vm = recorder.vm!
  const active = activeOf(m)
  const sessionsTabs = vm.workspaceTabs.tabs.filter(tab => tab.kind === 'sessions')
  expectEq(`${label}: S2 single sessions tab`, sessionsTabs.length <= 1, true)
  expectEq(
    `${label}: tabs, active tab, selection, drawer`,
    {
      tabs: projectReal(),
      active: vm.workspaceTabs.tabs.findIndex(tab => tab.id === vm.workspaceTabs.activeTabId),
      selectedAgent: vm.selectedAgent,
      drawer: drawerVisible(),
    },
    {
      tabs: projectModel(m),
      active: m.active,
      selectedAgent: m.selectedAgent,
      drawer: drawerVisibleIn(m),
    }
  )
  // L1/L3: a persisted chat tab at rest shows that chat, loaded.
  if (active?.kind === 'chat') {
    // T4: what the user reads is this chat's transcript and no other chat's.
    const page = document.body.textContent ?? ''
    expectEq(
      `${label}: L1/L3 active chat shown`,
      {
        activeChatId: vm.activeChatId,
        loading: vm.chatMessagesLoading,
        transcripts: SEEDED.filter(s => page.includes(transcriptText(s.agentRef, s.id))).map(
          s => `${s.agentRef}/${s.id}`
        ),
      },
      {
        activeChatId: active.chatId,
        loading: false,
        transcripts: [`${active.agentRef}/${active.chatId}`],
      }
    )
  }
  // L4: the sidebar previews the newest sessions and offers "Show all".
  const sidebarRows = [
    ...document.querySelectorAll<HTMLElement>('[data-testid="latest-session-row"]'),
  ]
  expectEq(
    `${label}: L4 sidebar preview`,
    {
      rows: sidebarRows.map(row => `${row.dataset.agentRef}/${row.dataset.chatId}`),
      showAll: screen.queryByRole('button', { name: 'Show all' }) !== null,
    },
    { rows: PREVIEW.map(session => `${session.agentRef}/${session.id}`), showAll: true }
  )
  const { agentLabels, sessionLabels } = expectedLabels(m.catalog)
  const sidebarLabels = Object.fromEntries(
    sidebarRows.map(row => [
      sessionPresentationKey(row.dataset.agentRef!, row.dataset.chatId!),
      within(row)
        .getByRole('button', { name: /^Open / })
        .getAttribute('aria-label'),
    ])
  )
  expectEq(
    `${label}: S6 sidebar labels`,
    sidebarLabels,
    Object.fromEntries(
      PREVIEW.map(session => {
        const key = sessionPresentationKey(session.agentRef, session.id)
        return [key, `Open ${sessionLabels[key]!.label}`]
      })
    )
  )
  if (active?.kind !== 'sessions') return
  // S4/S6 and L2's filter: the table lists the model's rows with the shared labels.
  const tableRows = [...document.querySelectorAll<HTMLElement>('[data-testid="agent-chat-row"]')]
  const select = screen.getByRole('combobox', { name: 'Agent' }) as HTMLSelectElement
  expectEq(
    `${label}: S4/S6 table`,
    {
      filter: select.value,
      rows: tableRows.map(row => ({
        row: `${row.dataset.agentRef}/${row.dataset.chatId}`,
        open: within(row).getByRole('button').getAttribute('aria-label'),
        agent: row.querySelector('.all-sessions-row__agent')?.textContent,
      })),
    },
    {
      filter: active.agentFilter ?? '',
      rows: sessionsIn(active.agentFilter).map(session => {
        const key = sessionPresentationKey(session.agentRef, session.id)
        return {
          row: `${session.agentRef}/${session.id}`,
          open: `Open ${sessionLabels[key]!.label}`,
          agent: agentLabels[session.agentRef],
        }
      }),
    }
  )
}

// ─── Commands (user gestures) ────────────────────────────────────────────────

type Cmd = AsyncCommand<Model, Real>

function command(
  name: string,
  mode: Settle,
  check: (m: Model) => boolean,
  run: (m: Model, real: Real) => Promise<void> | void
): Cmd {
  return {
    check,
    async run(m, real) {
      recorder.step = name
      real.clock.offset += CATALOG_CACHE_STEP_MS
      await run(m, real)
      if (m.drawerAmbiguous) {
        // The re-entry's outcome depends on the read order: settle it, then adopt it.
        await drain(real)
        real.atRest = true
        resolveDrawer(m)
      }
      if (real.atRest) assertAtRest(m, name)
    },
    toString: () => `${name}[${mode}]`,
  }
}

/** "Chats", "Show all", "View all": no new blank chat tab, and bounded reads when both ends were at rest. */
function entryChecks(
  real: Real,
  label: string,
  start: { index: number; tabs: string; counts: ReturnType<typeof counts>; atRest: boolean },
  options: { noBlank: boolean; cost?: 'fromChat' | 'fromOther' }
) {
  if (!real.atRest) return
  if (options.noBlank) {
    expectEq(`${label}: S1 no blank`, blankTabsCreatedSince(recorder, start.index, start.tabs), [])
  }
  if (!options.cost || !start.atRest) return
  const after = counts(real)
  const delta = {
    getIndex: after.getIndex - start.counts.getIndex,
    catalogReads: after.catalogReads - start.counts.catalogReads,
    advance: after.advance - start.counts.advance,
  }
  expectEq(
    `${label}: K1`,
    {
      advance: delta.advance,
      getIndexBounded: delta.getIndex <= (options.cost === 'fromChat' ? 1 : 0),
      catalogReadsBounded: catalogReadsBounded(real, start.counts.catalogReads),
    },
    { advance: 1, getIndexBounded: true, catalogReadsBounded: true }
  )
}

function startOf(real: Real) {
  return {
    index: recorder.timeline.length,
    tabs: recorder.timeline.at(-1)!.tabs,
    counts: counts(real),
    atRest: real.atRest,
  }
}

const clickChats = (mode: Settle) =>
  command(
    'ClickChats',
    mode,
    () => true,
    async (m, real) => {
      const active = activeOf(m)
      const target = isChatKind(active)
        ? m.active
        : m.lastChat !== null
          ? m.lastChat
          : m.tabs.map(isChatKind).lastIndexOf(true)
      const start = startOf(real)
      fireEvent.click(screen.getByTestId('nav-chat'))
      if (target < 0) {
        m.tabs.push({ kind: 'blank', agentRef: null })
        setActive(m, m.tabs.length - 1)
      } else setActive(m, target)
      const focused = activeOf(m)!
      m.selectedAgent = focused.kind === 'chat' ? focused.agentRef : LATEST_AGENT
      normalize(m)
      await finish(real, mode)
      entryChecks(real, 'ClickChats', start, { noBlank: focused.kind === 'chat' })
      if (real.atRest && focused.kind === 'chat') {
        // L1: the focused chat stays active, shown, with its agent selected.
        expectEq(
          'L1',
          [recorder.vm!.activeChatId, recorder.vm!.selectedAgent],
          [focused.chatId, focused.agentRef]
        )
      }
    }
  )

const clickShowAll = (mode: Settle) =>
  command(
    'ClickShowAll',
    mode,
    () => true,
    async (m, real) => {
      const fromChat = isChatKind(activeOf(m))
      const start = startOf(real)
      fireEvent.click(screen.getByRole('button', { name: 'Show all' }))
      openSessions(m, null)
      await finish(real, mode)
      entryChecks(real, 'ClickShowAll', start, {
        noBlank: true,
        cost: fromChat ? 'fromChat' : 'fromOther',
      })
    }
  )

const clickViewAll = (mode: Settle) =>
  command(
    'ClickViewAll',
    mode,
    // Both agents own more chats than New chat previews, so both offer "View all".
    m => activeOf(m)?.kind === 'blank' && m.selectedAgent !== null,
    async (m, real) => {
      // "View all" appears once the New chat preview has loaded, so this gesture
      // cannot land before that read.
      await drain(real)
      real.atRest = true
      const agent = m.selectedAgent!
      const start = startOf(real)
      fireEvent.click(screen.getByRole('button', { name: 'View all' }))
      openSessions(m, agent)
      await finish(real, mode)
      entryChecks(real, 'ClickViewAll', start, { noBlank: true, cost: 'fromChat' })
    }
  )

const setFilter = (filter: Agent | null, mode: Settle) =>
  command(
    `SetFilter(${filter ?? '*'})`,
    mode,
    m => activeOf(m)?.kind === 'sessions',
    async (m, real) => {
      const before = counts(real)
      const wasAtRest = real.atRest
      fireEvent.change(screen.getByRole('combobox', { name: 'Agent' }), {
        target: { value: filter ?? '' },
      })
      m.tabs[m.active] = { kind: 'sessions', agentFilter: filter }
      await finish(real, mode)
      if (wasAtRest && real.atRest) {
        // K1: a filter change is not a navigation and reads no index; it heads
        // only the filter's own feed, within its cooldown.
        const after = counts(real)
        expectEq(
          'K1 filter',
          [
            after.advance - before.advance,
            after.getIndex - before.getIndex,
            catalogReadsBounded(real, before.catalogReads, filter ? `agent:${filter}` : 'all'),
          ],
          [0, 0, true]
        )
      }
    }
  )

function openRow(m: Model, real: Real, session: Session, mode: Settle, label: string) {
  openChat(m, session.agentRef, session.id)
  return finish(real, mode).then(() => {
    if (!real.atRest) return
    // L3: the requested chat is active and shown.
    expectEq(
      label,
      [recorder.vm!.activeWorkspaceTab?.chat, recorder.vm!.activeChatId],
      [{ agentRef: session.agentRef, chatId: session.id }, session.id]
    )
  })
}

const openSidebarRow = (pick: number, mode: Settle) =>
  command(
    `OpenSidebarRow(${PREVIEW[pick % PREVIEW.length]!.id})`,
    mode,
    m => !drawerVisibleIn(m),
    async (m, real) => {
      const session = PREVIEW[pick % PREVIEW.length]!
      const row = document.querySelector<HTMLElement>(
        `[data-testid="latest-session-row"][data-agent-ref="${session.agentRef}"][data-chat-id="${session.id}"]`
      )
      expect(row, formatTimeline(recorder, `sidebar row ${session.id}`)).toBeTruthy()
      fireEvent.click(within(row!).getByRole('button', { name: /^Open / }))
      await openRow(m, real, session, mode, 'L3 sidebar row')
    }
  )

const openAllSessionsRow = (pick: number, mode: Settle) =>
  command(
    `OpenAllSessionsRow(#${pick})`,
    mode,
    m => activeOf(m)?.kind === 'sessions',
    async (m, real) => {
      const active = activeOf(m) as Extract<MTab, { kind: 'sessions' }>
      const rows = sessionsIn(active.agentFilter)
      const session = rows[pick % rows.length]!
      const row = document.querySelector<HTMLElement>(
        `[data-testid="agent-chat-row"][data-agent-ref="${session.agentRef}"][data-chat-id="${session.id}"]`
      )
      expect(row, formatTimeline(recorder, `table row ${session.id}`)).toBeTruthy()
      fireEvent.click(within(row!).getByRole('button'))
      await openRow(m, real, session, mode, 'L3 table row')
    }
  )

const revealTab = (pick: number, mode: Settle) =>
  command(
    `RevealTab(#${pick})`,
    mode,
    m => m.tabs.length > 1,
    async (m, real) => {
      const others = m.tabs.map((_, index) => index).filter(index => index !== m.active)
      const index = others[pick % others.length]!
      const id = recorder.vm!.workspaceTabs.tabs[index]!.id
      const select = document.querySelector<HTMLElement>(
        `[data-workspace-tab-id="${id}"] .chat-view-tab__select`
      )
      expect(select, formatTimeline(recorder, `strip tab #${index}`)).toBeTruthy()
      fireEvent.click(select!)
      const tab = m.tabs[index]!
      if (tab.kind === 'chat') {
        m.drawerIntent = false
        setActive(m, index)
        m.selectedAgent = tab.agentRef
      } else if (tab.kind === 'blank') {
        m.drawerIntent = false
        setActive(m, index)
        m.selectedAgent = tab.agentRef ?? LATEST_AGENT
        normalize(m)
      } else if (tab.kind === 'sessions') {
        m.drawerIntent = false
        setActive(m, index)
      } else enter(m, index)
      await finish(real, mode)
    }
  )

const goFiles = (mode: Settle) =>
  command(
    'GoFiles',
    mode,
    () => true,
    async (m, real) => {
      fireEvent.click(screen.getByTestId('nav-files'))
      enter(
        m,
        upsert(
          m,
          tab => tab.kind === 'files',
          () => ({ kind: 'files' })
        )
      )
      await finish(real, mode)
    }
  )

const openDrawer = (mode: Settle) =>
  command(
    'OpenDrawer',
    mode,
    m => activeOf(m)?.kind === 'files' && !m.drawerIntent && m.selectedAgent !== null,
    async (m, real) => {
      fireEvent.click(screen.getByTestId('chat-drawer-toggle'))
      m.drawerIntent = true
      // The drawer reopens on the last chat tab: a real chat is restored, and a
      // blank bound to an agent is reused in place (its agent becomes the
      // selection; neither the tab nor the last-chat slot moves). With no last chat
      // tab, or a blank without an agent, it shows a new chat of the selected
      // agent in the first blank.
      const last = m.lastChat === null ? undefined : m.tabs[m.lastChat]
      if (last?.kind === 'blank' && last.agentRef) m.selectedAgent = last.agentRef
      else if (last?.kind !== 'chat') drawerBlank(m)
      await finish(real, mode)
    }
  )

const newChat = (mode: Settle) =>
  command(
    'NewChat',
    mode,
    m => m.selectedAgent !== null,
    async (m, real) => {
      fireEvent.click(screen.getByTestId('nav-new-chat'))
      if (isDivertable(activeOf(m))) {
        // A divertable tab keeps its place and opens a new chat in the drawer.
        m.drawerIntent = true
        drawerBlank(m)
      } else if (activeOf(m)?.kind !== 'blank') {
        m.tabs.push({ kind: 'blank', agentRef: m.selectedAgent })
        setActive(m, m.tabs.length - 1)
      }
      normalize(m)
      await finish(real, mode)
    }
  )

const agentDetails = (mode: Settle) =>
  command(
    'AgentDetails',
    mode,
    m => activeOf(m)?.kind === 'chat' && !m.drawerIntent,
    async (m, real) => {
      // The header renders once the chat is shown; let it settle before clicking.
      await drain(real)
      real.atRest = true
      const active = activeOf(m) as Extract<MTab, { kind: 'chat' }>
      const title = ALL_SESSIONS.find(session => session.id === active.chatId)!.title
      fireEvent.click(screen.getByRole('button', { name: `Conversation actions for ${title}` }))
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Agent details' }))
      setActive(
        m,
        upsert(
          m,
          tab => tab.kind === 'settings',
          () => ({ kind: 'settings' })
        )
      )
      m.selectedAgent = null
      await finish(real, mode)
    }
  )

/**
 * A catalog refresh through the real path: a team switch serving this catalog. Off the chat
 * route only: on it the switch resets the focused chat (preexisting, see above).
 */
const refreshCatalog = (catalog: CatalogKind) =>
  command(
    `RefreshCatalog(${catalog})`,
    'rest',
    m => activeOf(m)?.kind === 'sessions' || (activeOf(m)?.kind === 'files' && !m.drawerIntent),
    async (m, real) => {
      serveAccessCatalog(
        real.bridge,
        AGENTS.map(name => ({ name, displayName: CATALOGS[catalog][name] }))
      )
      real.team += 1
      const teamId = `team-${real.team}`
      act(() => {
        real.teamSwitches.push(recorder.vm!.handleEnsureTeamContext({ teamId }))
      })
      m.catalog = catalog
      await finish(real, 'rest')
    }
  )

const pickArb = fc.nat({ max: 40 })
const filterArb = fc.constantFrom<Agent | null>(A, B, null)
// The list and Files gestures need the list (or Files) active first, so they
// carry twice the weight; uniform weights ran SetFilter once in 60 runs.
const listArbs = [
  settleArb.map(clickShowAll),
  fc.tuple(filterArb, settleArb).map(([f, s]) => setFilter(f, s)),
  fc.tuple(pickArb, settleArb).map(([p, s]) => openAllSessionsRow(p, s)),
  settleArb.map(goFiles),
]
const commandArbs = [
  ...listArbs,
  settleArb.map(clickChats),
  settleArb.map(clickShowAll),
  settleArb.map(clickViewAll),
  fc.tuple(filterArb, settleArb).map(([f, s]) => setFilter(f, s)),
  fc.tuple(pickArb, settleArb).map(([p, s]) => openSidebarRow(p, s)),
  fc.tuple(pickArb, settleArb).map(([p, s]) => openAllSessionsRow(p, s)),
  fc.tuple(pickArb, settleArb).map(([p, s]) => revealTab(p, s)),
  settleArb.map(goFiles),
  settleArb.map(openDrawer),
  settleArb.map(newChat),
  settleArb.map(agentDetails),
  fc.constantFrom<CatalogKind>('distinct', 'colliding').map(refreshCatalog),
]

/**
 * The gestures that open, carry or close the drawer intent ("Chats", "Show all",
 * "View all", a table row, a strip tab, Files, the drawer and New chat). A live intent needs Files + open drawer before an entry and a
 * return to Files; over every gesture that chain is rare (a mutant keeping the
 * intent alive in the entry wrapper survived 200 runs), so this alphabet gets its
 * own property. Chains of five or more gestures (reveal of the list with the
 * intent alive, "View all" with the intent alive) stay rare here too: their
 * scenario tests (the list revealed from the strip over Files, S-11, S-13) are
 * what pins them.
 */
const drawerIntentArbs = [
  settleArb.map(clickChats),
  settleArb.map(clickShowAll),
  settleArb.map(clickViewAll),
  fc.tuple(pickArb, settleArb).map(([p, s]) => openAllSessionsRow(p, s)),
  fc.tuple(pickArb, settleArb).map(([p, s]) => revealTab(p, s)),
  settleArb.map(goFiles),
  settleArb.map(openDrawer),
  settleArb.map(newChat),
]

async function setup(scheduler: Scheduler) {
  setUpShellEnvironment(recorder)
  const bridge = installShellBridge()
  const advance = vi.fn(() => advance.mock.calls.length)
  bridge.gfs = { ...(bridge.gfs ?? {}), advanceUserNavigationGeneration: advance }
  serveAccessCatalog(
    bridge,
    AGENTS.map(name => ({ name, displayName: CATALOGS.distinct[name] }))
  )
  setChatTimes({
    [X]: ALL_SESSIONS.find(s => s.id === X)!.at,
    [Y]: ALL_SESSIONS.find(s => s.id === Y)!.at,
    [Z]: ALL_SESSIONS.find(s => s.id === Z)!.at,
  })
  addChats(EXTRA)
  await seedTranscripts(SEEDED)
  await bootApp()
  // The catalog comes from the real producer, which loads asynchronously: boot
  // is over once the sidebar lists the sessions it unlocks and an agent is picked.
  await waitFor(() => {
    expect(screen.getAllByTestId('latest-session-row')).toHaveLength(PREVIEW.length)
    expect(recorder.vm?.selectedAgent).toBe(LATEST_AGENT)
  })
  await settle()
  // Boot runs unscheduled; from here on the scheduler owns every read.
  scheduleShellReads(bridge, fn => scheduler.scheduleFunction(fn))
  const clock = { offset: 0 }
  const realNow = Date.now.bind(Date)
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clock.offset)
  const real: Real = {
    bridge,
    scheduler,
    advance,
    team: 1,
    teamSwitches: [],
    atRest: true,
    clock,
  }
  const model: Model = {
    tabs: [{ kind: 'blank', agentRef: LATEST_AGENT }],
    active: 0,
    lastChat: 0,
    selectedAgent: LATEST_AGENT,
    drawerIntent: false,
    drawerAmbiguous: false,
    catalog: 'distinct',
  }
  assertAtRest(model, 'boot')
  return { model, real }
}

describe('All sessions — reference model', () => {
  afterEach(async () => {
    cleanup()
    await tearDownShellEnvironment()
  })

  // A fixed sequence runs before the generated ones, with a scheduler drawn from a
  // fixed seed, so a counterexample that once escaped keeps running on every pass.
  const pinned = (commands: Cmd[]): [Scheduler, Cmd[]] => [
    fc.sample(fc.scheduler(), { seed: 1, numRuns: 1 })[0]!,
    commands,
  ]

  const property = (
    arbs: Array<fc.Arbitrary<Cmd>>,
    runs: number,
    examples: Array<[Scheduler, Cmd[]]> = []
  ) =>
    fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.commands(arbs, { maxCommands: 16, size: 'max' }),
        async (scheduler, commands) => {
          const { model, real } = await setup(scheduler)
          try {
            await fc.asyncModelRun(() => ({ model, real }), commands)
            await drain(real)
            assertAtRest(model, 'final')
          } finally {
            await tearDownShellEnvironment()
          }
        }
      ),
      {
        // fast-check counts examples inside numRuns and runs them first, so a
        // reported path includes them: they stay in place for a seed/path replay.
        numRuns: runs + examples.length,
        endOnFailure: true,
        examples,
        ...(process.env.FC_SEED
          ? { seed: Number(process.env.FC_SEED), path: process.env.FC_PATH }
          : {}),
      }
    )

  it('agrees with the reference model at rest for scheduled gesture sequences', async () => {
    await property(commandArbs, RUNS, [
      // The drawer reopens on the blank of the agent opened last, leaving the
      // boot blank of the other agent untouched.
      pinned([
        clickShowAll('rest'),
        openAllSessionsRow(12, 1),
        newChat('rest'),
        clickShowAll(1),
        goFiles('rest'),
        openDrawer('rest'),
      ]),
    ])
  }, 600_000)

  it('agrees with the reference model across drawer-intent gestures', async () => {
    await property(drawerIntentArbs, Math.ceil(RUNS / 2), [
      // Reopening the drawer on a blank keeps it as the last chat tab, so
      // "Chats" focuses it rather than the first blank.
      pinned([
        clickShowAll('rest'),
        newChat('raw'),
        goFiles('rest'),
        openDrawer('rest'),
        clickChats(2),
      ]),
    ])
  }, 600_000)
})
