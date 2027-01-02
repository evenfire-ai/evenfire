// @vitest-environment jsdom
/**
 * C4/C5/C6 over the REAL coordinator (`useAppController`) with only the
 * `window.clerum` bridge stubbed. IPC counts stand for wake requests: main's
 * cache is not in play here, so every `wakeHost` call is a request the
 * renderer chose to make. Errors come from the real main-process producers.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { act, waitFor } from '@testing-library/react'
import type { SessionMessagesResult, WakeHostResult } from '../../../../src/types'
import {
  installAppControllerClerum,
  renderAppController,
} from '../domain/__tests__/__fixtures__/appControllerHarness'
import {
  catalogRows,
  deferred,
  localIndex,
  serverSessionMessages,
} from '../domain/__tests__/__fixtures__/catalogFixtures'
import {
  ipcGenericForbidden,
  ipcHostAccessDenied,
  ipcHostAccessRevoked,
  ipcHostWaking,
  ipcHttpError,
  ipcWakeAnswer,
} from '../domain/__tests__/__fixtures__/ipcErrors'
import { uninstallMockClerum } from '../domain/__tests__/__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const AGENT = 'agent-x'
const OTHER = 'agent-y'

const transcript = (chatId: string, text: string): SessionMessagesResult => ({
  agent: AGENT,
  chatId,
  state: 'idle',
  turns: [{ number: 1, user_input: 'hi', response: text, started_at: '2026-01-01T00:00:00.000Z' }],
})

function freshWakes(wakeHost: ReturnType<typeof vi.fn>) {
  return wakeHost.mock.calls.filter(
    ([, options]) => (options as { fresh?: boolean } | undefined)?.fresh === true
  ).length
}

async function boot(options: { agentNames?: string[] } = {}) {
  const handle = installAppControllerClerum({ agentNames: options.agentNames ?? [AGENT, OTHER] })
  const { clerum } = handle
  clerum.chat.getIndex.mockImplementation(async (agentRef: string) =>
    agentRef === AGENT
      ? localIndex([
          { id: 'c1', title: 'one' },
          { id: 'c2', title: 'two' },
        ])
      : localIndex([])
  )
  // The session catalog lists the chats the index holds.
  clerum.catalogServer.setRows(
    catalogRows([
      { agent: AGENT, chatId: 'c1', title: 'one' },
      { agent: AGENT, chatId: 'c2', title: 'two' },
    ])
  )
  const app = renderAppController()
  await waitFor(() => expect(app.result.current.isAuthenticated).toBe(true))
  await waitFor(() => expect(app.result.current.initialExperienceLoading).toBe(false))
  return { ...handle, app }
}

async function openChat(app: Awaited<ReturnType<typeof boot>>['app'], chatId: string) {
  act(() => {
    app.result.current.handleSelectChatAgent(AGENT, { chatId })
  })
  await waitFor(() => expect(app.result.current.activeChatId).toBe(chatId))
}

async function holdHost(
  app: Awaited<ReturnType<typeof boot>>['app'],
  clerum: Awaited<ReturnType<typeof boot>>['clerum']
) {
  clerum.rpc.renameSession.mockRejectedValueOnce(await ipcHostAccessRevoked('rpc:renameSession'))
  await act(async () => {
    await app.result.current.handleRenameChatForAgent(AGENT, 'c1', 'new')
  })
  expect(app.result.current.isHostAccessBlocked(AGENT)).toBe(true)
}

// main's answers to a wake, built by the real RpcProxyClient (`unavailable` is
// main's own projection of a failure and stays written out below).
let wakeRequested: WakeHostResult
let notStateless: WakeHostResult
beforeAll(async () => {
  wakeRequested = await ipcWakeAnswer('wake-requested')
  notStateless = await ipcWakeAnswer('not-stateless')
})

// The chain that gives a settled opening its availability wake back crosses
// several reconciles and store writes, so its waits get an explicit budget.
const WAKE_SETTLE = { timeout: 5_000 }

let unmount: (() => void) | null = null

afterEach(() => {
  unmount?.()
  unmount = null
  vi.useRealTimers()
  vi.restoreAllMocks()
  uninstallMockClerum()
})

describe('C5 · wake triggers', () => {
  it('opening a chat asks its host once; re-selecting the open chat does not', async () => {
    const { clerum, app } = await boot()
    unmount = app.unmount
    clerum.rpc.wakeHost.mockClear()
    await openChat(app, 'c1')
    await waitFor(() => expect(clerum.rpc.wakeHost).toHaveBeenCalledTimes(1))
    expect(clerum.rpc.wakeHost).toHaveBeenCalledWith(AGENT, { fresh: false })

    act(() => {
      app.result.current.handleSelectChatAgent(AGENT, { chatId: 'c1' })
    })
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    expect(clerum.rpc.wakeHost).toHaveBeenCalledTimes(1)
  })

  it('an explicit agent pick wakes its host; the implicit Chats default does not (K1)', async () => {
    const { clerum, app } = await boot()
    unmount = app.unmount
    clerum.rpc.wakeHost.mockClear()
    act(() => {
      app.result.current.handleNavSelect('chat')
    })
    await waitFor(() => expect(app.result.current.selectedAgent).not.toBeNull())
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    expect(clerum.rpc.wakeHost).not.toHaveBeenCalled()

    act(() => {
      app.result.current.handleSelectChatAgent(OTHER)
    })
    await waitFor(() => expect(clerum.rpc.wakeHost).toHaveBeenCalledWith(OTHER, { fresh: false }))
  })
})

describe('scope reset · logout and team change forget every wake', () => {
  it.each(['logout', 'team change'] as const)(
    'after %s a waking host shows idle, and a wake answer of the previous scope does not bring it back',
    async transition => {
      const { clerum, handle, app } = await boot()
      unmount = app.unmount
      const wakeRequested = await ipcWakeAnswer('wake-requested')
      const late = deferred<WakeHostResult>()
      clerum.rpc.wakeHost.mockResolvedValueOnce(wakeRequested).mockReturnValueOnce(late.promise)
      await act(async () => {
        await app.result.current.hostWakeStore.requestWake(AGENT, { reason: 'intent' })
      })
      expect(app.result.current.hostWakeStore.hostWakePhase(AGENT)).toBe('waking')
      let lateOutcome!: ReturnType<typeof app.result.current.hostWakeStore.requestWake>
      act(() => {
        lateOutcome = app.result.current.hostWakeStore.requestWake(AGENT, {
          fresh: true,
          reason: 'intent',
        })
      })
      await waitFor(() => expect(clerum.rpc.wakeHost).toHaveBeenCalledTimes(2))

      if (transition === 'logout') {
        handle.getSessionState.mockResolvedValue({ authenticated: false, me: null })
        handle.logout.mockResolvedValue({ ok: true, sessionGeneration: 2 })
        await act(async () => app.result.current.handleLogout())
        await waitFor(() => expect(app.result.current.isAuthenticated).toBe(false))
      } else {
        await act(async () => {
          await app.result.current.handleEnsureTeamContext({ teamId: 'team-b' })
        })
        await waitFor(() => expect(app.result.current.currentTeamId).toBe('team-b'))
      }
      expect(app.result.current.hostWakeStore.hostWakePhase(AGENT)).toBe('idle')

      late.resolve(wakeRequested)
      await act(async () => {
        await expect(lateOutcome).resolves.toMatchObject({
          result: 'wake-requested',
          discardedBy: 'scope',
        })
      })
      expect(app.result.current.hostWakeStore.hostWakePhase(AGENT)).toBe('idle')
    }
  )
})

describe('C5 · composer.focus in the drawer (S-K1 [comp], controller half)', () => {
  it.each([
    [{ wake: false }, 0],
    [{}, 1],
  ])('drawer selection without a chat %o asks %i wakes', async (wakeOption, wakes) => {
    const { clerum, app } = await boot()
    unmount = app.unmount
    clerum.rpc.wakeHost.mockClear()
    act(() => {
      app.result.current.handleSelectChatAgent(OTHER, {
        selectLatest: false,
        keepNavItem: true,
        ...wakeOption,
      })
    })
    await waitFor(() => expect(app.result.current.selectedAgent).toBe(OTHER))
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    expect(clerum.rpc.wakeHost).toHaveBeenCalledTimes(wakes)
  })

  it("restoring the drawer's last blank chat tab selects and wakes that tab's agent (App half: App.chatDrawer.test.tsx)", async () => {
    const { clerum, app } = await boot()
    unmount = app.unmount
    await openChat(app, 'c1')
    // A blank drawer tab of OTHER, made without a wake so the count below is
    // the restoration's alone.
    act(() => {
      app.result.current.handleSelectChatAgent(OTHER, {
        selectLatest: false,
        keepNavItem: true,
        wake: false,
      })
    })
    await waitFor(() => expect(app.result.current.selectedAgent).toBe(OTHER))
    const blankOfOther = () =>
      app.result.current.workspaceTabs.tabs.find(
        tab => tab.kind === 'chat' && tab.chat?.agentRef === OTHER && !tab.chat?.chatId
      )
    const blank = blankOfOther()
    expect(blank).toBeDefined()
    // The drawer moves back to AGENT's chat; OTHER's blank tab stays.
    act(() => {
      app.result.current.handleSelectChatAgent(AGENT, {
        chatId: 'c1',
        selectLatest: false,
        keepNavItem: true,
      })
    })
    await waitFor(() => expect(app.result.current.selectedAgent).toBe(AGENT))
    expect(blankOfOther()?.id).toBe(blank!.id)
    clerum.rpc.wakeHost.mockClear()
    // The call App's openChatDrawer makes to restore that tab.
    act(() => {
      app.result.current.handleSelectChatAgent(OTHER, {
        selectLatest: false,
        keepNavItem: true,
        workspaceTabId: blank!.id,
      })
    })
    await waitFor(() => expect(app.result.current.selectedAgent).toBe(OTHER))
    await waitFor(() => expect(clerum.rpc.wakeHost).toHaveBeenCalledWith(OTHER, { fresh: false }))
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    expect(clerum.rpc.wakeHost).toHaveBeenCalledTimes(1)
  })

  it('a drawer selection addressed to a tab that is no longer a blank chat aborts without waking its agent', async () => {
    const { clerum, app } = await boot()
    unmount = app.unmount
    const selectedBefore = app.result.current.selectedAgent
    expect(selectedBefore).not.toBe(OTHER)
    clerum.rpc.wakeHost.mockClear()
    act(() => {
      app.result.current.handleSelectChatAgent(OTHER, {
        selectLatest: false,
        keepNavItem: true,
        workspaceTabId: 'tab-that-is-not-a-blank-chat',
      })
    })
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    // The selection was dropped by the blank-tab guard...
    expect(app.result.current.selectedAgent).toBe(selectedBefore)
    // ...and so was its wake: nobody opened that host.
    expect(clerum.rpc.wakeHost).not.toHaveBeenCalled()

    // Control: the same drawer pick without a stale tab is selected and wakes.
    act(() => {
      app.result.current.handleSelectChatAgent(OTHER, { selectLatest: false, keepNavItem: true })
    })
    await waitFor(() => expect(app.result.current.selectedAgent).toBe(OTHER))
    await waitFor(() => expect(clerum.rpc.wakeHost).toHaveBeenCalledWith(OTHER, { fresh: false }))
    expect(clerum.rpc.wakeHost).toHaveBeenCalledTimes(1)
  })
})

describe('C5 · verifyHostAccess', () => {
  it.each<[string, () => Promise<WakeHostResult>, boolean]>([
    ['202 releases the hold', async () => wakeRequested, false],
    [
      'unavailable keeps it',
      async () => ({ status: 'unavailable', ageMs: 0, reason: 'http-error' }),
      true,
    ],
    [
      'a 403 keeps it',
      async () => {
        throw await ipcHostAccessDenied('rpc:wakeHost')
      },
      true,
    ],
  ])('explicit pick of a held host: fresh wake, %s', async (_label, answer, staysHeld) => {
    const { clerum, app } = await boot()
    unmount = app.unmount
    await holdHost(app, clerum)
    clerum.rpc.wakeHost.mockReset()
    clerum.rpc.wakeHost.mockImplementation(answer)
    clerum.rpc.listSessions.mockClear()
    act(() => {
      app.result.current.handleSelectChatAgent(AGENT)
    })
    await waitFor(() => expect(clerum.rpc.wakeHost).toHaveBeenCalledWith(AGENT, { fresh: true }))
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    expect(app.result.current.isHostAccessBlocked(AGENT)).toBe(staysHeld)
    expect(clerum.rpc.listSessions).not.toHaveBeenCalledWith(AGENT, undefined, {
      agent: AGENT,
      limit: 1,
    })
  })

  it('the implicit default re-picking a held host probes without waking', async () => {
    const { clerum, app } = await boot({ agentNames: [AGENT] })
    unmount = app.unmount
    await holdHost(app, clerum)
    clerum.rpc.wakeHost.mockClear()
    clerum.rpc.getHostStatus.mockImplementation(async () => {
      throw await ipcHttpError('rpc:getHostStatus', 500, 'Internal Server Error', {
        error: 'Internal Server Error',
      })
    })
    act(() => {
      app.result.current.handleNavSelect('chat')
    })
    await waitFor(() => expect(clerum.rpc.getHostStatus).toHaveBeenCalled())
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    expect(clerum.rpc.wakeHost).not.toHaveBeenCalled()
    expect(app.result.current.isHostAccessBlocked(AGENT)).toBe(true)
  })
})

describe('C4 · wake-aware opening', () => {
  it('S-15a: a sleeping host shows waking with the chat offline, and the scheduled retry brings the transcript', async () => {
    const { clerum, app } = await boot()
    unmount = app.unmount
    let hostUp = false
    clerum.rpc.wakeHost.mockImplementation(async (): Promise<WakeHostResult> => wakeRequested)
    clerum.rpc.loadSessionMessages.mockImplementation(
      async (_hostRef: string, _agent: string, chatId: string) => {
        if (!hostUp) throw ipcHostWaking('rpc:loadSessionMessages', AGENT)
        return transcript(chatId, 'from the host')
      }
    )
    vi.useFakeTimers({ shouldAdvanceTime: true })
    await openChat(app, 'c1')
    await waitFor(() =>
      expect(app.result.current.hostWakeStore.hostWakePhase(AGENT)).toBe('waking')
    )
    await waitFor(() => expect(app.result.current.sessionStateByChatId.c1?.offlineMode).toBe(true))
    const reads = clerum.rpc.loadSessionMessages.mock.calls.length
    hostUp = true
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100)
    })
    await waitFor(() =>
      expect(clerum.rpc.loadSessionMessages.mock.calls.length).toBeGreaterThan(reads)
    )
    await waitFor(() => expect(app.result.current.hostWakeStore.hostWakePhase(AGENT)).toBe('idle'))
    // `offlineMode` clears before the run hydrates the chat, so wait for the
    // transcript itself.
    await waitFor(() =>
      expect(
        app.result.current.activeMessages.some(message => message.content === 'from the host')
      ).toBe(true)
    )
    expect(app.result.current.sessionStateByChatId.c1?.offlineMode).toBeFalsy()
  })

  it('V15: a retry due while the wake has failed does not run; the banner offers Retry', async () => {
    const { clerum, app } = await boot()
    unmount = app.unmount
    clerum.rpc.wakeHost.mockImplementation(async (): Promise<WakeHostResult> => wakeRequested)
    clerum.rpc.loadSessionMessages.mockImplementation(async () => {
      throw ipcHostWaking('rpc:loadSessionMessages', AGENT)
    })
    vi.useFakeTimers({ shouldAdvanceTime: true })
    await openChat(app, 'c1')
    await waitFor(() =>
      expect(app.result.current.hostWakeStore.hostWakePhase(AGENT)).toBe('waking')
    )
    await waitFor(() => expect(app.result.current.sessionStateByChatId.c1?.syncing).toBeFalsy())
    // A newer wake fails before the retry is due.
    clerum.rpc.wakeHost.mockImplementation(
      async (): Promise<WakeHostResult> => ({ status: 'unavailable', ageMs: 0, reason: 'timeout' })
    )
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 5))
      await app.result.current.hostWakeStore.requestWake(AGENT, {
        fresh: true,
        reason: 'availability',
      })
    })
    expect(app.result.current.hostWakeStore.hostWakePhase(AGENT)).toBe('failed')
    const reads = clerum.rpc.loadSessionMessages.mock.calls.length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000)
      // A retry that fired reaches the bridge only after a few local reads.
      await new Promise(resolve => setTimeout(resolve, 100))
    })
    expect(clerum.rpc.loadSessionMessages.mock.calls.length).toBe(reads)
  })

  it('the retry of a chat the user left does not run', async () => {
    const { clerum, app } = await boot()
    unmount = app.unmount
    clerum.rpc.wakeHost.mockImplementation(async (): Promise<WakeHostResult> => wakeRequested)
    clerum.rpc.loadSessionMessages.mockImplementation(async () => {
      throw ipcHostWaking('rpc:loadSessionMessages', AGENT)
    })
    vi.useFakeTimers({ shouldAdvanceTime: true })
    await openChat(app, 'c1')
    await waitFor(() => expect(app.result.current.sessionStateByChatId.c1?.offlineMode).toBe(true))
    await openChat(app, 'c2')
    await waitFor(() => expect(app.result.current.sessionStateByChatId.c2?.offlineMode).toBe(true))
    const readsOfC1 = () =>
      clerum.rpc.loadSessionMessages.mock.calls.filter(call => call[2] === 'c1').length
    const before = readsOfC1()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000)
      // A retry that fired reaches the bridge only after a few local reads.
      await new Promise(resolve => setTimeout(resolve, 100))
    })
    expect(readsOfC1()).toBe(before)
  })

  it('Retry gives a spent opening its availability wake back', async () => {
    const { clerum, app } = await boot()
    unmount = app.unmount
    // An always-on answer leaves the host idle, so every availability error
    // reaches the idle branch.
    clerum.rpc.wakeHost.mockImplementation(async (): Promise<WakeHostResult> => notStateless)
    clerum.rpc.loadSessionMessages.mockImplementation(async () => {
      throw ipcHostWaking('rpc:loadSessionMessages', AGENT)
    })
    await openChat(app, 'c1')
    await waitFor(() => expect(app.result.current.sessionStateByChatId.c1?.offlineMode).toBe(true))
    // The opening spent its availability wake.
    await waitFor(() => expect(freshWakes(clerum.rpc.wakeHost)).toBe(1))

    await act(async () => {
      await app.result.current.handleRetryActiveChatWake()
    })
    // Retry's own fresh wake, then the restored availability wake.
    expect(freshWakes(clerum.rpc.wakeHost)).toBe(3)
    expect(app.result.current.sessionStateByChatId.c1?.offlineMode).toBe(true)
  })

  it('S-132: a click on the open chat after Retry keeps its loaded pages, like a click without Retry', async () => {
    const { clerum, app } = await boot()
    unmount = app.unmount
    // Three local pages, written through the real store; none carries a
    // server turn, so older pages come from disk only.
    await clerum.chat.create(AGENT, 'c1')
    await clerum.chat.appendMessages(
      AGENT,
      'c1',
      Array.from({ length: 240 }, (_, index) => ({
        id: `m${index}`,
        role: 'user' as const,
        content: `message ${index}`,
        timestamp: index + 1,
      }))
    )
    const idle = await serverSessionMessages(AGENT, 'c1')
    // Each server read is held until the test releases it.
    const pendingSessionReads: Array<ReturnType<typeof deferred<SessionMessagesResult>>> = []
    clerum.rpc.loadSessionMessages.mockImplementation(() => {
      const read = deferred<SessionMessagesResult>()
      pendingSessionReads.push(read)
      return read.promise
    })
    // `syncing` cannot mark the end of a reconcile: the idle SERVER_SNAPSHOT
    // clears it before the hydrate reads the local page. The run's single
    // `stream_recovery` telemetry is emitted after the hydrate, as it finishes.
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const finishedReconciles = () =>
      log.mock.calls.filter(([line]) => line === '[telemetry] stream_recovery').length
    const visibleIds = () => app.result.current.activeMessages.map(message => message.id)
    const sessionReads = () => clerum.rpc.loadSessionMessages.mock.calls.length
    const localReads = () => clerum.chat.loadMessages.mock.calls.length
    const newestPageProbes = () =>
      clerum.chat.loadMessages.mock.calls.filter(
        ([agentRef, chatId, limit, offset]) =>
          agentRef === AGENT && chatId === 'c1' && limit === 1 && offset === 80
      ).length
    const snapshot = () => ({ sessionReads: sessionReads(), reconciles: finishedReconciles() })
    // One reconcile ran: exactly one server read, released, and its run finished.
    const settle = async (before: ReturnType<typeof snapshot>) => {
      await waitFor(() => expect(sessionReads()).toBeGreaterThan(before.sessionReads))
      expect(sessionReads()).toBe(before.sessionReads + 1)
      expect(pendingSessionReads).toHaveLength(1)
      await act(async () => {
        pendingSessionReads.shift()!.resolve(idle)
      })
      await waitFor(() => expect(finishedReconciles()).toBeGreaterThan(before.reconciles))
      expect(finishedReconciles()).toBe(before.reconciles + 1)
    }
    const clickOpenChat = async () => {
      const before = { ...snapshot(), localReads: localReads(), probes: newestPageProbes() }
      act(() => {
        app.result.current.handleSelectChatAgent(AGENT, { chatId: 'c1' })
      })
      await settle(before)
      return {
        sessionReads: sessionReads() - before.sessionReads,
        localReads: localReads() - before.localReads,
        probes: newestPageProbes() - before.probes,
      }
    }

    const beforeOpening = snapshot()
    await openChat(app, 'c1')
    await settle(beforeOpening)
    await waitFor(() => expect(visibleIds()).toHaveLength(80))
    for (let page = 0; page < 2; page += 1) {
      await act(async () => {
        await app.result.current.handleLoadOlderMessages()
      })
    }
    expect(visibleIds()).toHaveLength(240)
    expect(visibleIds()).toContain('m0')

    // Control: a click on the open chat without Retry.
    const control = await clickOpenChat()
    expect(control.sessionReads).toBe(1)
    expect(control.probes).toBe(0)
    expect(visibleIds()).toHaveLength(240)

    // Retry awaits its own reconcile, so it is released before it is awaited.
    const beforeRetry = snapshot()
    let retry!: Promise<void>
    act(() => {
      retry = app.result.current.handleRetryActiveChatWake()
    })
    await settle(beforeRetry)
    await act(async () => {
      await retry
    })

    const afterRetry = await clickOpenChat()
    expect(afterRetry.sessionReads).toBe(1)
    expect(visibleIds()).toHaveLength(240)
    expect(visibleIds()).toContain('m0')
    expect(afterRetry.probes).toBe(0)
    expect(afterRetry.localReads).toBe(control.localReads)
  })

  it('a settled reconcile of the opening gives back its availability wake', async () => {
    const { clerum, app } = await boot()
    unmount = app.unmount
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    let hostUp = false
    clerum.rpc.wakeHost.mockImplementation(async (): Promise<WakeHostResult> => notStateless)
    clerum.rpc.loadSessionMessages.mockImplementation(
      async (_hostRef: string, _agent: string, chatId: string) => {
        if (!hostUp) throw ipcHostWaking('rpc:loadSessionMessages', AGENT)
        return transcript(chatId, 'from the host')
      }
    )
    await openChat(app, 'c1')
    await waitFor(() => expect(freshWakes(clerum.rpc.wakeHost)).toBe(1), WAKE_SETTLE)
    await waitFor(
      () => expect(app.result.current.sessionStateByChatId.c1?.offlineMode).toBe(true),
      WAKE_SETTLE
    )
    // Hours later: a click on the open chat (reused switch) settles.
    hostUp = true
    act(() => {
      app.result.current.handleSelectChatAgent(AGENT, { chatId: 'c1' })
    })
    await waitFor(
      () => expect(app.result.current.sessionStateByChatId.c1?.offlineMode).toBeFalsy(),
      WAKE_SETTLE
    )
    // `offlineMode` clears before the run hydrates the chat, and a click made
    // until the run ends joins it instead of reading the host. Its telemetry is
    // emitted as it finishes.
    await waitFor(
      () =>
        expect(log).toHaveBeenCalledWith('[telemetry] stream_recovery', {
          reason: 'switch_to_chat',
          outcome: 'reconcile_replaced',
        }),
      WAKE_SETTLE
    )
    // The host sleeps again: the next click may ask one availability wake.
    hostUp = false
    act(() => {
      app.result.current.handleSelectChatAgent(AGENT, { chatId: 'c1' })
    })
    await waitFor(() => expect(freshWakes(clerum.rpc.wakeHost)).toBe(2), WAKE_SETTLE)
  })

  it('a click on the open chat joined to an unsettled background run chains its own wake-aware reconcile', async () => {
    const handle = installAppControllerClerum({ agentNames: [AGENT, OTHER] })
    const { clerum } = handle
    let onResume: (() => void) | null = null
    ;(window.clerum as unknown as { system: unknown }).system = {
      ...((window.clerum as unknown as { system?: object }).system ?? {}),
      onResume: (callback: () => void) => {
        onResume = callback
        return () => undefined
      },
    }
    clerum.chat.getIndex.mockImplementation(async (agentRef: string) =>
      agentRef === AGENT ? localIndex([{ id: 'c1', title: 'one' }]) : localIndex([])
    )
    clerum.catalogServer.setRows(catalogRows([{ agent: AGENT, chatId: 'c1', title: 'one' }]))
    // The first opening ends offline on a 404 of an idle host: its
    // availability wake is still unspent.
    clerum.rpc.loadSessionMessages.mockImplementationOnce(async () => {
      throw await ipcHttpError('rpc:loadSessionMessages', 404, 'Not Found', { error: 'missing' })
    })
    const app = renderAppController()
    unmount = app.unmount
    await waitFor(() => expect(app.result.current.initialExperienceLoading).toBe(false))
    await openChat(app, 'c1')
    await waitFor(() => expect(app.result.current.sessionStateByChatId.c1?.offlineMode).toBe(true))
    expect(onResume).not.toBeNull()
    clerum.rpc.wakeHost.mockClear()
    clerum.rpc.wakeHost.mockImplementation(async (): Promise<WakeHostResult> => wakeRequested)
    clerum.rpc.loadSessionMessages.mockImplementation(async () => {
      throw ipcHostWaking('rpc:loadSessionMessages', AGENT)
    })
    // The resume reconcile (not wake-aware) starts first; the click joins it.
    act(() => {
      onResume!()
      app.result.current.handleSelectChatAgent(AGENT, { chatId: 'c1' })
    })
    await waitFor(() => expect(freshWakes(clerum.rpc.wakeHost)).toBe(1), { timeout: 5_000 })
    await waitFor(() =>
      expect(app.result.current.hostWakeStore.hostWakePhase(AGENT)).toBe('waking')
    )
  })

  it('S-90: a scheduled retry runs at its time also when another proof of life left the host idle', async () => {
    const { clerum, app } = await boot()
    unmount = app.unmount
    let hostUp = false
    const wakeRequested = await ipcWakeAnswer('wake-requested')
    clerum.rpc.wakeHost.mockImplementation(async () => wakeRequested)
    clerum.rpc.loadSessionMessages.mockImplementation(
      async (_hostRef: string, _agent: string, chatId: string) => {
        if (!hostUp) throw ipcHostWaking('rpc:loadSessionMessages', AGENT)
        return transcript(chatId, 'from the host')
      }
    )
    vi.useFakeTimers({ shouldAdvanceTime: true })
    await openChat(app, 'c1')
    await waitFor(() =>
      expect(app.result.current.hostWakeStore.hostWakePhase(AGENT)).toBe('waking')
    )
    await waitFor(() => expect(app.result.current.sessionStateByChatId.c1?.offlineMode).toBe(true))
    await waitFor(() => expect(app.result.current.sessionStateByChatId.c1?.syncing).toBeFalsy())
    // Another chat of the host answers before the retry is due. The store's
    // own entry point stands in for that read: any real read of another chat
    // here would make it the active chat and cancel this chat's retry.
    hostUp = true
    act(() => {
      const store = app.result.current.hostWakeStore
      store.noteHostAlive(AGENT, store.scopeGeneration())
    })
    expect(app.result.current.hostWakeStore.hostWakePhase(AGENT)).toBe('idle')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100)
    })
    // `offlineMode` clears before the run hydrates the chat, so wait for the
    // transcript itself.
    await waitFor(() =>
      expect(
        app.result.current.activeMessages.some(message => message.content === 'from the host')
      ).toBe(true)
    )
    expect(app.result.current.sessionStateByChatId.c1?.offlineMode).toBeFalsy()
  })

  it('S-53: Retry waits for its wake before reconciling', async () => {
    const { clerum, app } = await boot()
    unmount = app.unmount
    await openChat(app, 'c1')
    await waitFor(() => expect(app.result.current.sessionStateByChatId.c1?.syncing).toBeFalsy())
    // The host is failed: its wake gave up.
    clerum.rpc.wakeHost.mockImplementation(
      async (): Promise<WakeHostResult> => ({ status: 'unavailable', ageMs: 0, reason: 'timeout' })
    )
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 5))
      await app.result.current.hostWakeStore.requestWake(AGENT, { reason: 'availability' })
    })
    expect(app.result.current.hostWakeStore.hostWakePhase(AGENT)).toBe('failed')
    // The host answers reads only once Retry's wake has reached it.
    const wake = deferred<WakeHostResult>()
    let woken = false
    clerum.rpc.wakeHost.mockImplementation(() => wake.promise)
    clerum.rpc.loadSessionMessages.mockImplementation(
      async (_hostRef: string, _agent: string, chatId: string) => {
        if (!woken) throw ipcHostWaking('rpc:loadSessionMessages', AGENT)
        return transcript(chatId, 'after the wake')
      }
    )
    const active = await ipcWakeAnswer('active')
    let retry!: Promise<void>
    act(() => {
      retry = app.result.current.handleRetryActiveChatWake()
    })
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    woken = true
    await act(async () => {
      wake.resolve(active)
      await retry
    })
    await waitFor(() => expect(app.result.current.sessionStateByChatId.c1?.offlineMode).toBeFalsy())
    expect(
      app.result.current.activeMessages.some(message => message.content === 'after the wake')
    ).toBe(true)
  })

  it('S-122: Retry during a retry of the same opening joins it: one read, and the transcript', async () => {
    const { clerum, app } = await boot()
    unmount = app.unmount
    const wakeRequested = await ipcWakeAnswer('wake-requested')
    clerum.rpc.wakeHost.mockImplementation(async () => wakeRequested)
    clerum.rpc.loadSessionMessages.mockImplementation(async () => {
      throw ipcHostWaking('rpc:loadSessionMessages', AGENT)
    })
    vi.useFakeTimers({ shouldAdvanceTime: true })
    await openChat(app, 'c1')
    await waitFor(() => expect(app.result.current.sessionStateByChatId.c1?.offlineMode).toBe(true))
    await waitFor(() => expect(app.result.current.sessionStateByChatId.c1?.syncing).toBeFalsy())
    // The opening's scheduled retry starts its read; the host answers it later.
    const read = deferred<SessionMessagesResult>()
    clerum.rpc.loadSessionMessages.mockImplementation(() => read.promise)
    const readsBeforeTimer = clerum.rpc.loadSessionMessages.mock.calls.length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100)
    })
    await waitFor(() =>
      expect(clerum.rpc.loadSessionMessages.mock.calls.length).toBe(readsBeforeTimer + 1)
    )
    const readsBeforeRetry = readsBeforeTimer + 1
    let retry!: Promise<void>
    act(() => {
      retry = app.result.current.handleRetryActiveChatWake()
    })
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
      read.resolve(transcript('c1', 'from the host'))
      await retry
    })
    await waitFor(() => expect(app.result.current.sessionStateByChatId.c1?.offlineMode).toBeFalsy())
    expect(
      app.result.current.activeMessages.some(message => message.content === 'from the host')
    ).toBe(true)
    expect(clerum.rpc.loadSessionMessages.mock.calls.length).toBe(readsBeforeRetry)
  })

  it('S-137 variant: a click joined to a background run that settles gives its own opening the wake back', async () => {
    const handle = installAppControllerClerum({ agentNames: [AGENT, OTHER] })
    const { clerum } = handle
    let onResume: (() => void) | null = null
    ;(window.clerum as unknown as { system: unknown }).system = {
      ...((window.clerum as unknown as { system?: object }).system ?? {}),
      onResume: (callback: () => void) => {
        onResume = callback
        return () => undefined
      },
    }
    clerum.chat.getIndex.mockImplementation(async (agentRef: string) =>
      agentRef === AGENT ? localIndex([{ id: 'c1', title: 'one' }]) : localIndex([])
    )
    clerum.catalogServer.setRows(catalogRows([{ agent: AGENT, chatId: 'c1', title: 'one' }]))
    // An always-on answer keeps the host idle, so each availability error
    // reaches the idle branch, which spends the opening's one wake.
    const alwaysOn = await ipcWakeAnswer('not-stateless')
    clerum.rpc.wakeHost.mockImplementation(async () => alwaysOn)
    let hostUp = false
    clerum.rpc.loadSessionMessages.mockImplementation(
      async (_hostRef: string, _agent: string, chatId: string) => {
        if (!hostUp) throw ipcHostWaking('rpc:loadSessionMessages', AGENT)
        return transcript(chatId, 'from the host')
      }
    )
    const app = renderAppController()
    unmount = app.unmount
    await waitFor(() => expect(app.result.current.initialExperienceLoading).toBe(false))
    await openChat(app, 'c1')
    await waitFor(() => expect(app.result.current.sessionStateByChatId.c1?.offlineMode).toBe(true))
    await waitFor(() => expect(freshWakes(clerum.rpc.wakeHost)).toBe(1))
    expect(onResume).not.toBeNull()
    // The resume run (not wake-aware) starts first and its read is in flight;
    // a click on the open chat joins it, and the run settles the host's answer.
    const resumeRead = deferred<SessionMessagesResult>()
    clerum.rpc.loadSessionMessages.mockImplementationOnce(() => resumeRead.promise)
    const readsBefore = clerum.rpc.loadSessionMessages.mock.calls.length
    act(() => {
      onResume!()
    })
    await waitFor(() =>
      expect(clerum.rpc.loadSessionMessages.mock.calls.length).toBe(readsBefore + 1)
    )
    act(() => {
      app.result.current.handleSelectChatAgent(AGENT, { chatId: 'c1' })
    })
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    // Joined: the click issued no read of its own.
    expect(clerum.rpc.loadSessionMessages.mock.calls.length).toBe(readsBefore + 1)
    hostUp = true
    await act(async () => {
      resumeRead.resolve(transcript('c1', 'from the host'))
    })
    await waitFor(() => expect(app.result.current.sessionStateByChatId.c1?.offlineMode).toBeFalsy())
    await waitFor(() => expect(app.result.current.sessionStateByChatId.c1?.syncing).toBeFalsy())
    // The resume run persists the answer after the view settles; let that
    // write end so the next click starts a run of its own.
    await waitFor(() => expect(clerum.chat.replaceMessages).toHaveBeenCalled())
    await act(async () => {
      await Promise.allSettled(
        clerum.chat.replaceMessages.mock.results.map(result => result.value as Promise<unknown>)
      )
    })
    // Hours later the host sleeps: the next click may ask one availability wake.
    hostUp = false
    const readsBeforeSecondClick = clerum.rpc.loadSessionMessages.mock.calls.length
    act(() => {
      app.result.current.handleSelectChatAgent(AGENT, { chatId: 'c1' })
    })
    await waitFor(() =>
      expect(clerum.rpc.loadSessionMessages.mock.calls.length).toBe(readsBeforeSecondClick + 1)
    )
    await waitFor(() => expect(freshWakes(clerum.rpc.wakeHost)).toBe(2))
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50))
    })
    expect(freshWakes(clerum.rpc.wakeHost)).toBe(2)
  })

  it('E14 after the hold has rendered asks no wake: the hold drops the selection', async () => {
    const { clerum, app } = await boot()
    unmount = app.unmount
    await openChat(app, 'c1')
    await holdHost(app, clerum)
    await waitFor(() => expect(app.result.current.selectedAgent).toBeNull())
    clerum.rpc.wakeHost.mockClear()
    await act(async () => {
      await app.result.current.handleRetryActiveChatWake()
    })
    expect(clerum.rpc.wakeHost).not.toHaveBeenCalled()
  })

  // E14 does not check the hold itself. An `uncertain` hold leaves the chat
  // visible until the next render, so a click in that frame asks the store for
  // a wake; the store's hold answers `held` without reaching main.
  //
  // That frame exists only while the held host has no session entry. The hold
  // resets every entry of the host, and that store write makes React render in
  // a microtask, before any click can land. So the opening is parked on its
  // last-active write, which comes before its reconcile creates the entry.
  it('E14 in the frame the host is held asks the store, which refuses the wake', async () => {
    const { clerum, app } = await boot()
    unmount = app.unmount
    const lastActiveWrite = deferred<void>()
    clerum.chat.setLastActive.mockImplementation(() => lastActiveWrite.promise)
    await openChat(app, 'c1')
    await waitFor(() => expect(clerum.chat.setLastActive).toHaveBeenCalledWith(AGENT, 'c1'))
    await waitFor(() => expect(clerum.rpc.wakeHost).toHaveBeenCalledWith(AGENT, { fresh: false }))
    expect(app.result.current.sessionStateByChatId).toEqual({})
    const { handleRenameChatForAgent, handleRetryActiveChatWake, hostWakeStore } =
      app.result.current
    clerum.rpc.wakeHost.mockClear()
    const requestWake = vi.spyOn(hostWakeStore, 'requestWake')
    clerum.rpc.renameSession.mockRejectedValueOnce(await ipcGenericForbidden('rpc:renameSession'))
    clerum.rpc.getHostStatus.mockImplementation(async () => {
      throw await ipcHostAccessDenied('rpc:getHostStatus')
    })
    await act(async () => {
      await handleRenameChatForAgent(AGENT, 'c1', 'new')
      await handleRetryActiveChatWake()
    })
    expect(app.result.current.isHostAccessBlocked(AGENT)).toBe(true)
    expect(requestWake.mock.calls).toEqual([[AGENT, { fresh: true, reason: 'intent' }]])
    await expect(requestWake.mock.results[0]?.value).resolves.toEqual({ result: 'held' })
    expect(clerum.rpc.wakeHost).not.toHaveBeenCalled()
    await act(async () => {
      lastActiveWrite.resolve()
    })
  })

  async function armedWithReadsFailing() {
    const booted = await boot()
    unmount = booted.app.unmount
    const { clerum, app } = booted
    clerum.rpc.wakeHost.mockImplementation(async (): Promise<WakeHostResult> => wakeRequested)
    await openChat(app, 'c1')
    // Let the opening's reconcile settle first: it is a proof of life too.
    await waitFor(() => expect(clerum.rpc.loadSessionMessages).toHaveBeenCalled())
    await waitFor(() => expect(app.result.current.sessionStateByChatId.c1?.syncing).toBeFalsy())
    // From here only the event under test can answer for the host.
    clerum.rpc.loadSessionMessages.mockImplementation(async () => {
      throw ipcHostWaking('rpc:loadSessionMessages', AGENT)
    })
    await act(async () => {
      await app.result.current.hostWakeStore.requestWake(AGENT, { reason: 'availability' })
    })
    expect(app.result.current.hostWakeStore.hostWakePhase(AGENT)).toBe('waking')
    return booted
  }

  it('E19: an accepted send is a proof of life', async () => {
    const { clerum, app } = await armedWithReadsFailing()
    clerum.rpc.invokeHostMessage.mockResolvedValue({ taskId: 'task-1' })
    await act(async () => {
      await app.result.current.handleSendAgentMessage('hello')
    })
    expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(app.result.current.hostWakeStore.hostWakePhase(AGENT)).toBe('idle'))
  })

  it('E19: an activity open is a proof of life; its error event is not', async () => {
    const { clerum, app } = await armedWithReadsFailing()
    // A running task keeps the host's activity stream open.
    clerum.rpc.invokeHostMessage.mockResolvedValue({ taskId: 'task-1' })
    await act(async () => {
      await app.result.current.handleSendAgentMessage('hello')
    })
    await waitFor(() => expect(clerum.hasActivityHandler(AGENT)).toBe(true))
    // A newer wake than the send's proof of life.
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 5))
      await app.result.current.hostWakeStore.requestWake(AGENT, { reason: 'availability' })
    })
    expect(app.result.current.hostWakeStore.hostWakePhase(AGENT)).toBe('waking')
    act(() => {
      clerum.emitActivity(AGENT, { type: 'error', message: 'upstream unavailable' })
    })
    expect(app.result.current.hostWakeStore.hostWakePhase(AGENT)).toBe('waking')
    act(() => {
      clerum.emitActivity(AGENT, { type: 'open' })
    })
    expect(app.result.current.hostWakeStore.hostWakePhase(AGENT)).toBe('idle')
  })
})

describe('C6 · wake-free probes', () => {
  it('a rename 403 with the probe answering 500 toasts without holding the host', async () => {
    const { clerum, app } = await boot()
    unmount = app.unmount
    clerum.rpc.renameSession.mockRejectedValueOnce(await ipcGenericForbidden('rpc:renameSession'))
    clerum.rpc.getHostStatus.mockImplementation(async () => {
      throw await ipcHttpError('rpc:getHostStatus', 500, 'Internal Server Error', {
        error: 'Internal Server Error',
      })
    })
    clerum.rpc.listSessions.mockClear()
    await act(async () => {
      await app.result.current.handleRenameChatForAgent(AGENT, 'c1', 'new')
    })
    expect(clerum.rpc.getHostStatus).toHaveBeenCalledWith(AGENT, undefined, { timeoutMs: 10_000 })
    expect(app.result.current.isHostAccessBlocked(AGENT)).toBe(false)
    expect(app.result.current.toasts.some(t => /permission to rename/.test(t.text))).toBe(true)
    expect(clerum.rpc.listSessions).not.toHaveBeenCalledWith(AGENT, undefined, {
      agent: AGENT,
      limit: 1,
    })
  })

  it('a rename 403 with the probe denied too holds the host as uncertain', async () => {
    const { clerum, app } = await boot()
    unmount = app.unmount
    clerum.rpc.renameSession.mockRejectedValueOnce(await ipcGenericForbidden('rpc:renameSession'))
    clerum.rpc.getHostStatus.mockImplementation(async () => {
      throw await ipcHostAccessDenied('rpc:getHostStatus')
    })
    await act(async () => {
      await app.result.current.handleRenameChatForAgent(AGENT, 'c1', 'new')
    })
    expect(app.result.current.isHostAccessBlocked(AGENT)).toBe(true)
  })

  it('a send 403 with the probe answering 500 is returned without holding the host', async () => {
    const { clerum, app } = await boot()
    unmount = app.unmount
    await openChat(app, 'c1')
    clerum.rpc.invokeHostMessage.mockRejectedValueOnce(
      await ipcGenericForbidden('rpc:invokeHostMessage')
    )
    clerum.rpc.getHostStatus.mockImplementation(async () => {
      throw await ipcHttpError('rpc:getHostStatus', 500, 'Internal Server Error', {
        error: 'Internal Server Error',
      })
    })
    await act(async () => {
      await app.result.current.handleSendAgentMessage('hello')
    })
    expect(clerum.rpc.getHostStatus).toHaveBeenCalledWith(AGENT, undefined, { timeoutMs: 10_000 })
    expect(app.result.current.isHostAccessBlocked(AGENT)).toBe(false)
  })

  it('a send 403 with the probe revoked revokes the host', async () => {
    const { clerum, app } = await boot()
    unmount = app.unmount
    await openChat(app, 'c1')
    clerum.rpc.invokeHostMessage.mockRejectedValueOnce(
      await ipcGenericForbidden('rpc:invokeHostMessage')
    )
    clerum.rpc.getHostStatus.mockImplementation(async () => {
      throw await ipcHostAccessRevoked('rpc:getHostStatus')
    })
    await act(async () => {
      await app.result.current.handleSendAgentMessage('hello')
    })
    expect(app.result.current.isHostAccessBlocked(AGENT)).toBe(true)
  })
})

describe('E16 · offline renames retried by a proof of life', () => {
  async function offlineRename() {
    const booted = await boot()
    unmount = booted.app.unmount
    const { clerum, app } = booted
    // A 502 leaves the rename `offline` (network failure, counted).
    clerum.rpc.renameSession.mockRejectedValueOnce(
      await ipcHttpError('rpc:renameSession', 502, 'Bad Gateway', { error: 'asleep' })
    )
    await act(async () => {
      await app.result.current.handleRenameChatForAgent(AGENT, 'c1', 'new')
    })
    expect(clerum.rpc.renameSession).toHaveBeenCalledTimes(1)
    return booted
  }

  it('a proof of life of the host retries its offline rename', async () => {
    const { clerum, app } = await offlineRename()
    act(() => {
      app.result.current.hostWakeStore.noteHostAlive(
        AGENT,
        app.result.current.hostWakeStore.scopeGeneration()
      )
    })
    await waitFor(() => expect(clerum.rpc.renameSession).toHaveBeenCalledTimes(2))
    expect(clerum.rpc.renameSession).toHaveBeenLastCalledWith(AGENT, AGENT, 'c1', 'new')
  })

  it('a proof of life of another host does not', async () => {
    const { clerum, app } = await offlineRename()
    act(() => {
      app.result.current.hostWakeStore.noteHostAlive(
        OTHER,
        app.result.current.hostWakeStore.scopeGeneration()
      )
    })
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    expect(clerum.rpc.renameSession).toHaveBeenCalledTimes(1)
  })

  it('coexists with a catalog page that lists the chat: one PATCH while one is in flight', async () => {
    const { clerum, app } = await offlineRename()
    const patch = deferred<{ title: string }>()
    clerum.rpc.renameSession.mockImplementation(() => patch.promise)
    act(() => {
      app.result.current.hostWakeStore.noteHostAlive(
        AGENT,
        app.result.current.hostWakeStore.scopeGeneration()
      )
    })
    await waitFor(() => expect(clerum.rpc.renameSession).toHaveBeenCalledTimes(2))
    // A catalog page of this host lists the chat and flushes its renames.
    clerum.catalogServer.setRows(catalogRows([{ agent: AGENT, chatId: 'c1', title: 'old' }]))
    const pageReads = clerum.catalog.listSessions.mock.calls.length
    // Past the feeds' 30 s head cooldown, so the selection reads a page.
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + 31_000)
    act(() => {
      app.result.current.handleSelectChatAgent(AGENT)
    })
    await waitFor(() =>
      expect(clerum.catalog.listSessions.mock.calls.length).toBeGreaterThan(pageReads)
    )
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    expect(clerum.rpc.renameSession).toHaveBeenCalledTimes(2)
    await act(async () => {
      patch.resolve({ title: 'new' })
      await patch.promise
    })
    // Settled: neither trigger re-sends a confirmed rename.
    act(() => {
      app.result.current.hostWakeStore.noteHostAlive(
        AGENT,
        app.result.current.hostWakeStore.scopeGeneration()
      )
    })
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    expect(clerum.rpc.renameSession).toHaveBeenCalledTimes(2)
  })
})
