// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen } from '@testing-library/react'
import { DESKTOP_ROUTES } from '@constants/navigation'
import { deferred } from '@hooks/domain/__tests__/__fixtures__/catalogFixtures'
import { ipcGenericForbidden, ipcWakeAnswer } from '@hooks/domain/__tests__/__fixtures__/ipcErrors'
import type { WakeHostResult } from '../../../src/types'
import {
  A,
  B,
  X,
  Z,
  blankTabsCreatedSince,
  bootApp,
  formatTimeline,
  installShellBridge,
  setChatTimes,
  setUpShellEnvironment,
  settle,
  tearDownShellEnvironment,
} from './__fixtures__/appShellHarness'
import type { AppRecorder, AppSnapshot } from './__fixtures__/appViewModelRecorder'

// main's answers to a wake, built by the real RpcProxyClient.
const wakeAnswers = {} as { notStateless: WakeHostResult; wakeRequested: WakeHostResult }
beforeAll(async () => {
  wakeAnswers.notStateless = await ipcWakeAnswer('not-stateless')
  wakeAnswers.wakeRequested = await ipcWakeAnswer('wake-requested')
})

/**
 * Scenarios for the sidebar "Chats" item (`nav-chat`) when the last chat tab is a
 * persisted chat X of agent A but the selection is elsewhere. S-9 and S-16 assert
 * what the user ends up seeing: the active tab, the selected agent, the shown chat,
 * and that the click seeded no blank chat tab. They are path regressions, not
 * coverage of the retained agent: off the chat route no chat is active, so the
 * focused chat's switch re-selects A in the click's own batch and the outcome is
 * the same whether "Chats" keeps or clears the selection. Keeping the agent is
 * observable only from the chat route itself, which App.showAllSessions.repro
 * covers. The S-10 group runs with the host
 * of the focused chat on an access hold. There the ChatPage autoselect can open a
 * blank tab over the focused chat, a known defect present before this change
 * (GitHub #1749): each such scenario asserts only that no other agent's chat is
 * shown or loaded, and a sibling `it.fails` pins the behavior the fix must reach.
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

function mark(step: string) {
  recorder.step = step
}

function latest(): AppSnapshot {
  return recorder.timeline.at(-1)!
}

/** Fails with the full timeline attached, so a red run explains itself. */
function expectState(label: string, actual: unknown, expected: unknown) {
  expect(actual, formatTimeline(recorder, label)).toEqual(expected)
}

async function openChatXFromSidebar() {
  mark('open-x')
  fireEvent.click(await screen.findByRole('button', { name: 'Open Chat X' }))
  await settle()
  const s = latest()
  expectState('open X', [s.selectedAgent, s.activeChatId, s.navItem], [A, X, 'chat'])
  return s.activeTabId
}

async function openAgentsSettings() {
  mark('open-agents')
  fireEvent.click(screen.getByTestId('nav-settings-menu'))
  fireEvent.click(await screen.findByTestId('nav-agents'))
  await settle()
}

/** Settings → Agents → row of B: the real `openAgentWorkspace(B)` caller. */
async function openAgentWorkspaceOfB() {
  await openAgentsSettings()
  mark('open-b')
  const row = document.querySelector<HTMLElement>(`tr[data-agent-ref="${B}"]`)
  expect(row, formatTimeline(recorder, 'fleet row of B')).toBeTruthy()
  fireEvent.click(row!)
  await settle()
  const s = latest()
  expectState('workspace of B', [s.selectedAgent, s.navItem], [B, 'agents'])
}

/** Clicks "Chats" and returns the timeline index where the click starts. */
function clickChats() {
  const clickIndex = recorder.timeline.length
  mark('click-chats')
  fireEvent.click(screen.getByTestId('nav-chat'))
  return clickIndex
}

/**
 * A held read of a host: a catalog page, or an access check of a held host
 * (a fresh wake for an explicit pick, a wake-free status probe for the
 * implicit default). `pass` answers it with a success of its own channel and
 * `fail` with a 403 that does not confirm revocation, built by that channel's
 * real producer.
 */
type HeldRead = {
  params: unknown
  pass: () => void
  fail: () => void
}

type HeldChannel = 'rpc:loadSessionMessages' | 'rpc:wakeHost' | 'rpc:getHostStatus'

function holdRead(
  held: HeldRead[],
  channel: HeldChannel,
  params: unknown,
  success: () => unknown
): Promise<unknown> {
  const d = deferred<unknown>()
  held.push({
    params,
    pass: () => d.resolve(success()),
    fail: () => void ipcGenericForbidden(channel).then(d.reject),
  })
  return d.promise
}

/**
 * Hold the reads of `agentRef` while `isHeld()`: its transcripts (the opening
 * reconcile), its fresh wakes and its status probes. A non-fresh wake (opening
 * a chat) answers at once: it is not an access check. The session catalog is
 * not a read of the host: the list never puts a host on hold.
 */
function holdHostReads(
  bridge: ShellBridge,
  agentRef: string,
  isHeld: () => boolean,
  held: HeldRead[]
) {
  const loadSessionMessages = bridge.rpc.loadSessionMessages.getMockImplementation() as (
    ...args: unknown[]
  ) => Promise<unknown>
  bridge.rpc.loadSessionMessages = vi.fn(
    (ref: string, agent: string, chatId: string, ...rest: unknown[]) => {
      if (ref !== agentRef || !isHeld()) return loadSessionMessages(ref, agent, chatId, ...rest)
      const transcript = loadSessionMessages(ref, agent, chatId, ...rest)
      return holdRead(
        held,
        'rpc:loadSessionMessages',
        { check: 'transcript', chatId },
        () => transcript
      )
    }
  )
  bridge.rpc.wakeHost = vi.fn((ref: string, options?: { fresh?: boolean }) => {
    if (ref !== agentRef || !isHeld() || options?.fresh !== true) {
      return Promise.resolve(wakeAnswers.notStateless)
    }
    return holdRead(held, 'rpc:wakeHost', { check: 'wake' }, () => wakeAnswers.wakeRequested)
  })
  bridge.rpc.getHostStatus = vi.fn((ref: string) => {
    if (ref !== agentRef || !isHeld()) return Promise.resolve({ hostRef: ref })
    return holdRead(held, 'rpc:getHostStatus', { check: 'status' }, () => ({ hostRef: ref }))
  })
}

type ShellBridge = ReturnType<typeof installShellBridge>

/** Call counts of the per-agent transcript loads, taken before an action. */
function ipcMarkOf(bridge: ShellBridge) {
  return {
    rpc: bridge.rpc.loadSessionMessages.mock.calls.length as number,
    local: bridge.chat.loadMessages.mock.calls.length as number,
  }
}

/**
 * Chat transcripts loaded for `agentRef` since `ipcMark`: the server transcript
 * (`rpc.loadSessionMessages(hostRef, agent, chatId)`) that `switchToChat` and the
 * reconcile issue, and the local page (`chat.loadMessages(agentRef, chatId)`).
 * These are what opening a chat of an agent costs at the bridge.
 */
function loadsOfAgentSince(
  bridge: ShellBridge,
  ipcMark: ReturnType<typeof ipcMarkOf>,
  agentRef: string
) {
  const rpc = (bridge.rpc.loadSessionMessages.mock.calls as unknown[][])
    .slice(ipcMark.rpc)
    .filter(call => call[1] === agentRef)
    .map(call => `rpc:${String(call[2])}`)
  const local = (bridge.chat.loadMessages.mock.calls as unknown[][])
    .slice(ipcMark.local)
    .filter(call => call[0] === agentRef)
    .map(call => `local:${String(call[1])}`)
  return [...rpc, ...local]
}

function tabEntry(snapshot: AppSnapshot, tabId: string | null) {
  return snapshot.tabs.split(' ').find(entry => entry.startsWith(`${tabId}:`)) ?? null
}

/** Every commit since `index` keeps the tab of X with the identity A/X. */
function xTabStaysAXSince(xTabId: string | null, index: number) {
  return recorder.timeline
    .slice(index)
    .every(s => tabEntry(s, xTabId) === `${xTabId}:chat(${A}/${X})`)
}

/**
 * B selected through its workspace, A on an uncertain hold, X of A the last chat
 * tab. Reads of A are held while `holdA.value` is set.
 */
async function startWithAHeldAndBSelected() {
  const bridge = installShellBridge()
  const holdA = { value: false }
  const heldA: HeldRead[] = []
  holdHostReads(bridge, A, () => holdA.value, heldA)
  await bootApp()

  // Start from B: opening X then switches the selection to A and reconciles X
  // against its host. That transcript read stays in flight while the user
  // moves on.
  await openAgentWorkspaceOfB()
  holdA.value = true
  const xTabId = await openChatXFromSidebar()
  expect(heldA.length, formatTimeline(recorder, 'transcript read of A in flight')).toBeGreaterThan(
    0
  )

  await openAgentWorkspaceOfB()

  // A's transcript read fails with a 403 that does not confirm revocation: the
  // real reconcile puts A on an uncertain hold while B stays selected.
  mark('hold-a')
  for (let pass = 0; pass < 4 && heldA.length; pass += 1) {
    heldA.splice(0).forEach(read => read.fail())
    await settle()
  }
  expectState('A held, B kept', [latest().selectedAgent, latest().navItem], [B, 'agents'])
  // The sidebar hides a held Host's sessions: the observable mark of the hold.
  expect(screen.queryByRole('button', { name: 'Open Chat X' })).toBeNull()
  expect(latest().tabs, 'no tab of B before the click').not.toMatch(new RegExp(`chat\\(${B}/`))
  return { bridge, holdA, heldA, xTabId }
}

function clickChatsWithMark(bridge: ShellBridge) {
  const ipcMark = ipcMarkOf(bridge)
  return { clickIndex: clickChats(), ipcMark }
}

/** The commit of the click's batch focuses chat with no agent retained. */
function expectFirstCommitClearsAgent(clickIndex: number) {
  const first = recorder.timeline[clickIndex]
  expectState('commit of the Chats batch', [first?.navItem, first?.selectedAgent], ['chat', null])
}

/**
 * When "Chats" checks first: "Chats" and the ChatPage autoselect (which picks A)
 * each check A once. "Chats" resumes X explicitly (a fresh wake); the autoselect
 * is implicit and only probes the host's status, without waking it.
 */
function expectTwoAccessChecksOfA(heldA: HeldRead[]) {
  expectState(
    'two access checks of A in flight',
    heldA.map(read => read.params),
    [{ check: 'wake' }, { check: 'status' }]
  )
}

/** Base trace for order (b): X keeps A/X, no tab of B appears, nothing of B loads. */
function expectBaseTraceForOrderB(
  xTabId: string | null,
  clickIndex: number,
  ipcMark: ReturnType<typeof ipcMarkOf>,
  bridge: ShellBridge
) {
  expectState(
    'base trace, order (b)',
    {
      xTabStaysAX: xTabStaysAXSince(xTabId, clickIndex),
      tabOfBSinceClick: recorder.timeline
        .slice(clickIndex)
        .some(s => new RegExp(`chat\\(${B}/`).test(s.tabs)),
      loadsOfB: loadsOfAgentSince(bridge, ipcMark, B),
    },
    { xTabStaysAX: true, tabOfBSinceClick: false, loadsOfB: [] }
  )
}

describe('sidebar "Chats" resumes the last chat tab of another agent', () => {
  beforeEach(() => {
    setUpShellEnvironment(recorder)
  })

  afterEach(async () => {
    await tearDownShellEnvironment()
  })

  it('S-9 (path regression): from Settings → Agents with B selected, Chats resumes X of A without a blank tab', async () => {
    installShellBridge()
    await bootApp()
    const xTabId = await openChatXFromSidebar()
    await openAgentWorkspaceOfB()
    const tabsBefore = latest().tabs

    const clickIndex = clickChats()
    await settle()

    const final = latest()
    expectState(
      'S-9',
      {
        activeTabId: final.activeTabId,
        selectedAgent: final.selectedAgent,
        activeChatId: final.activeChatId,
        navItem: final.navItem,
        blankTabsCreatedAfterClick: blankTabsCreatedSince(recorder, clickIndex, tabsBefore),
      },
      {
        activeTabId: xTabId,
        selectedAgent: A,
        activeChatId: X,
        navItem: 'chat',
        blankTabsCreatedAfterClick: [],
      }
    )
  })

  describe('S-10: Chats while the host of the focused chat is on an uncertain hold', () => {
    it('S-10a: B selected, A held, A newest; both access checks of A pass → X stays A/X and active, nothing of B loads', async () => {
      const ctx = await startWithAHeldAndBSelected()
      const { clickIndex, ipcMark } = clickChatsWithMark(ctx.bridge)
      await settle()
      expectFirstCommitClearsAgent(clickIndex)
      expectTwoAccessChecksOfA(ctx.heldA)

      mark('verify-ok')
      ctx.holdA.value = false
      // "Chats" issued its check first, so it resolves first.
      ctx.heldA.splice(0).forEach(read => read.pass())
      await settle()

      expectBaseTraceForOrderB(ctx.xTabId, clickIndex, ipcMark, ctx.bridge)
      expectState('S-10a: X active', latest().activeTabId, ctx.xTabId)
    })

    it('S-10b: B selected, A held, A newest; both access checks of A fail → X stays A/X, nothing of B loads', async () => {
      const ctx = await startWithAHeldAndBSelected()
      const { clickIndex, ipcMark } = clickChatsWithMark(ctx.bridge)
      await settle()
      expectFirstCommitClearsAgent(clickIndex)
      expectTwoAccessChecksOfA(ctx.heldA)

      mark('verify-fail')
      ctx.heldA.splice(0).forEach(read => read.fail())
      await settle()

      expectBaseTraceForOrderB(ctx.xTabId, clickIndex, ipcMark, ctx.bridge)
    })

    /**
     * B selected, A held, B newest: Chats focuses X of A and the access check of
     * A passes. The first commit of the click has no agent selected, and the
     * ChatPage autoselect picks the newest agent (B) and opens a blank of B over
     * X. That blank is a known defect of the autoselect (GitHub #1749), present
     * before this change: S-10c asserts only what must hold regardless, and
     * S-10c-defect pins the behavior the fix must reach.
     */
    async function runS10cToRest() {
      setChatTimes({ [Z]: '2026-11-21T10:00:00.000Z' })
      const ctx = await startWithAHeldAndBSelected()
      const tabsBefore = latest().tabs
      const { clickIndex } = clickChatsWithMark(ctx.bridge)
      await settle()
      expectFirstCommitClearsAgent(clickIndex)

      mark('verify-ok')
      ctx.holdA.value = false
      ctx.heldA.splice(0).forEach(read => read.pass())
      await settle()
      return { ...ctx, clickIndex, tabsBefore }
    }

    /**
     * The state at rest is either the known defect (B selected over a blank of B
     * that was opened as the active tab) or the fixed one (X active, A selected,
     * no blank). Any third outcome is a regression, not the defect.
     */
    function s10cOutcome(ctx: Awaited<ReturnType<typeof runS10cToRest>>) {
      const final = latest()
      const blanks = blankTabsCreatedSince(recorder, ctx.clickIndex, ctx.tabsBefore)
      if (final.selectedAgent === A && final.activeTabId === ctx.xTabId && blanks.length === 0) {
        return 'fixed'
      }
      const activeOpenedAsBlankOfB = recorder.timeline
        .slice(ctx.clickIndex)
        .some(
          s =>
            s.activeTabId === final.activeTabId &&
            tabEntry(s, s.activeTabId) === `${s.activeTabId}:chat(${B}/BLANK)`
        )
      const onlyBlankIsTheActiveOfB =
        blanks.length === 1 && blanks[0] === `${final.activeTabId}:chat(${B}/BLANK)`
      if (final.selectedAgent === B && activeOpenedAsBlankOfB && onlyBlankIsTheActiveOfB) {
        return 'defect-1749'
      }
      return `other: ${JSON.stringify({
        selectedAgent: final.selectedAgent,
        activeTabId: final.activeTabId,
        activeChatId: final.activeChatId,
        blanks,
      })}`
    }

    it('S-10c: B selected, A held, B newest; the access check of A passes → X stays A/X and the rest is the #1749 defect or its fix', async () => {
      const ctx = await runS10cToRest()
      const outcome = s10cOutcome(ctx)
      expectState(
        'S-10c',
        {
          xTabStaysAX: xTabStaysAXSince(ctx.xTabId, ctx.clickIndex),
          knownOutcome: outcome === 'fixed' || outcome === 'defect-1749' ? 'known' : outcome,
        },
        { xTabStaysAX: true, knownOutcome: 'known' }
      )
    })

    // Known defect (GitHub #1749): flip to `it` once the autoselect stops opening
    // a blank over the chat that Chats focused.
    it.fails(
      'S-10c-defect (#1749): Chats keeps X of A active and opens no blank of B',
      async () => {
        const ctx = await runS10cToRest()
        const final = latest()
        expectState(
          'S-10c-defect',
          {
            selectedAgent: final.selectedAgent,
            activeTabId: final.activeTabId,
            blankTabsCreated: blankTabsCreatedSince(recorder, ctx.clickIndex, ctx.tabsBefore),
          },
          { selectedAgent: A, activeTabId: ctx.xTabId, blankTabsCreated: [] }
        )
      }
    )

    /**
     * A switch to B queued before render races Chats focusing X of A. The race
     * commits `selectedAgent = null` once, and the selection effect's autoselect
     * turns that transient null into a blank of A before X is focused again: the
     * same autoselect defect (GitHub #1749), present before this change. S-10d
     * asserts what must hold regardless; S-10d-defect pins the fixed behavior.
     */
    async function runS10dRace() {
      const bridge = installShellBridge()
      // Reads of B are held while `holdB` is set; A always answers.
      let holdB = false
      const heldB: HeldRead[] = []
      holdHostReads(bridge, B, () => holdB, heldB)
      await bootApp()
      await openChatXFromSidebar()

      // Open Z of B: its transcript read stays in flight while the user goes
      // back to X of A.
      holdB = true
      mark('open-z')
      fireEvent.click(await screen.findByRole('button', { name: 'Open Chat Z' }))
      await settle()
      expect(
        heldB.length,
        formatTimeline(recorder, 'transcript read of B in flight')
      ).toBeGreaterThan(0)
      const xTabId = await openChatXFromSidebar()

      // The 403 that does not confirm revocation puts B on an uncertain hold.
      mark('hold-b')
      for (let pass = 0; pass < 4 && heldB.length; pass += 1) {
        heldB.splice(0).forEach(read => read.fail())
        await settle()
      }
      expectState(
        'A/X selected, B held',
        [latest().selectedAgent, latest().activeTabId, latest().navItem],
        [A, xTabId, 'chat']
      )
      expect(screen.queryByRole('button', { name: 'Open Chat Z' })).toBeNull()

      // Workspace of B (the header agent selector's handler): parked on B's check.
      mark('open-workspace-b')
      await act(async () => {
        recorder.vm!.handleOpenAgentWorkspace(B)
      })
      expectState(
        'access check of B in flight',
        heldB.map(read => read.params),
        [{ check: 'wake' }]
      )
      const tabsBefore = latest().tabs
      expect(tabsBefore, 'no settings tab before the race').not.toMatch(/:settings/)

      // The check passes and its continuation (`openAgentWorkspace(B)`) queues
      // `selectedAgent = B`; Chats lands in the same act, before any render.
      const raceIndex = recorder.timeline.length
      const ipcMark = ipcMarkOf(bridge)
      mark('race')
      const handleNavSelect = recorder.vm!.handleNavSelect
      await act(async () => {
        holdB = false
        heldB.splice(0).forEach(read => read.pass())
        for (let tick = 0; tick < 20; tick += 1) await Promise.resolve()
        handleNavSelect(DESKTOP_ROUTES.chat)
      })
      await settle()
      return { bridge, xTabId, tabsBefore, raceIndex, ipcMark }
    }

    it('S-10d: a switch to B queued before render does not win over Chats focusing X of A', async () => {
      const ctx = await runS10dRace()
      const since = recorder.timeline.slice(ctx.raceIndex)
      const final = latest()
      const blanks = blankTabsCreatedSince(recorder, ctx.raceIndex, ctx.tabsBefore)
      expectState(
        'S-10d',
        {
          // Positive evidence the continuation ran: it opened the agents settings tab.
          continuationRan: since.some(s => /:settings/.test(s.tabs)),
          commitsWithBAndXActive: since.filter(
            s => s.selectedAgent === B && s.activeTabId === ctx.xTabId
          ).length,
          loadsOfB: loadsOfAgentSince(ctx.bridge, ctx.ipcMark, B),
          finalIsB: final.selectedAgent === B,
          rest: {
            selectedAgent: final.selectedAgent,
            activeTabId: final.activeTabId,
            activeChatId: final.activeChatId,
          },
          // At most the one blank of A of the known defect (#1749); never a blank
          // of another agent. The defect pin below asserts that none appears.
          blanksOfOtherAgents: blanks.filter(entry => !entry.endsWith(`:chat(${A}/BLANK)`)),
          atMostOneBlank: blanks.length <= 1,
        },
        {
          continuationRan: true,
          commitsWithBAndXActive: 0,
          loadsOfB: [],
          finalIsB: false,
          rest: { selectedAgent: A, activeTabId: ctx.xTabId, activeChatId: X },
          blanksOfOtherAgents: [],
          atMostOneBlank: true,
        }
      )
    })

    // Known defect (GitHub #1749): flip to `it` once the autoselect stops turning
    // the race's transient null into a blank of A.
    it.fails('S-10d-defect (#1749): the race opens no blank tab', async () => {
      const ctx = await runS10dRace()
      expectState(
        'S-10d-defect',
        blankTabsCreatedSince(recorder, ctx.raceIndex, ctx.tabsBefore),
        []
      )
    })
  })

  it('S-16 (path regression): X full screen → "Agent details" → Chats resumes X of A without a blank tab', async () => {
    installShellBridge()
    await bootApp()
    const xTabId = await openChatXFromSidebar()

    mark('agent-details')
    fireEvent.click(screen.getByRole('button', { name: 'Conversation actions for Chat X' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Agent details' }))
    await settle()
    expectState('agent details', [latest().selectedAgent, latest().navItem], [null, 'agents'])
    const tabsBefore = latest().tabs

    const clickIndex = clickChats()
    await settle()

    const final = latest()
    expectState(
      'S-16',
      {
        activeTabId: final.activeTabId,
        selectedAgent: final.selectedAgent,
        activeChatId: final.activeChatId,
        navItem: final.navItem,
        blankTabsCreatedAfterClick: blankTabsCreatedSince(recorder, clickIndex, tabsBefore),
      },
      {
        activeTabId: xTabId,
        selectedAgent: A,
        activeChatId: X,
        navItem: 'chat',
        blankTabsCreatedAfterClick: [],
      }
    )
  })
})
