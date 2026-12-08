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
import { serverSessionMessages } from '@hooks/domain/__tests__/__fixtures__/catalogFixtures'
import {
  ipcGenericForbidden,
  ipcHttpError,
  ipcWakeAnswer,
} from '@hooks/domain/__tests__/__fixtures__/ipcErrors'
import type { MockClerum } from '@hooks/domain/__tests__/__fixtures__/mockClerum'
import {
  A,
  B,
  X,
  addChats,
  bootApp,
  formatTimeline,
  installShellBridge,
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
