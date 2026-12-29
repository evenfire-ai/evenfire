// @vitest-environment jsdom
/**
 * chat-indicadores — the navbar "Latest sessions" list spans agents, so its
 * Running / Awaiting-approval / Completed-unread badges must be driven by a
 * CROSS-agent session-state map. This locks in that the catalog feeds seed
 * `sessionStateByChatKey` for agents OTHER than the selected one (the
 * selected-agent-only `sessionStateByChatId` map can't cover them). Catalog
 * pages come from the fake session catalog (the contract's producer).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeTaskKey } from '@contexts/AgentTaskTrackerContext/types'
import { act, waitFor } from '@testing-library/react'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { renderController } from './__fixtures__/controllerHarness'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let clerum: MockClerum

beforeEach(() => {
  clerum = installMockClerum()
})

afterEach(() => {
  vi.restoreAllMocks()
  uninstallMockClerum()
})

describe('sidebar badges across agents (chat-indicadores)', () => {
  it('seeds sessionStateByChatKey from a NON-selected agent catalog row', async () => {
    // agent-y is not the selected agent, yet its awaiting-approval session must
    // surface a state entry so the navbar can render its badge.
    clerum.catalogServer.setRows([
      dbRow('agent-y', 'chat-y', Date.now(), {
        state: 'awaiting_approval',
        activeTaskId: 'task-y',
        pendingApproval: true,
        turnCount: 2,
      }),
    ])

    const { result } = renderController({
      selectedAgent: 'agent-x',
      agentNames: ['agent-x', 'agent-y'],
    })

    const key = makeTaskKey('agent-y', 'chat-y')
    await waitFor(() =>
      expect(result.current.sessionStateByChatKey[key]?.state).toBe('awaiting_approval')
    )
    // And the cross-agent session shows up in the navbar list itself.
    await waitFor(() =>
      expect(
        result.current.latestChatSessions.some(s => s.agentRef === 'agent-y' && s.id === 'chat-y')
      ).toBe(true)
    )
  })

  it("seeds the selected agent's badge state from its own feed", async () => {
    clerum.catalogServer.setRows([
      dbRow('agent-x', 'chat-x', Date.now(), {
        state: 'awaiting_approval',
        activeTaskId: 'task-x',
        pendingApproval: true,
      }),
    ])
    const { result } = renderController({
      selectedAgent: 'agent-x',
      agentNames: ['agent-x'],
    })
    // Witness: the selected agent's own feed asked for its page.
    await waitFor(() =>
      expect(clerum.catalog.listSessions).toHaveBeenCalledWith(
        expect.objectContaining({ agent: 'agent-x' })
      )
    )

    const key = makeTaskKey('agent-x', 'chat-x')
    await waitFor(() =>
      expect(result.current.sessionStateByChatKey[key]?.state).toBe('awaiting_approval')
    )
  })

  it('does not let a stale server snapshot downgrade a live processing task to idle', async () => {
    // The loader re-runs on agentNames refetch; its snapshot reports idle for a
    // chat whose local send just flipped to processing. The live badge must win.
    clerum.rpc.invokeHostMessage.mockResolvedValue({ taskId: 'task-live' })
    clerum.rpc.getTaskResult.mockResolvedValue({ response: 'done' })
    const { result, rerender } = renderController({
      selectedAgent: 'agent-x',
      agentNames: ['agent-x'],
      navItem: 'chat',
    })
    await waitFor(() => expect(clerum.chat.getIndex).toHaveBeenCalled())

    await act(async () => {
      await result.current.handleSendAgentMessage('hi')
    })
    await waitFor(() => expect(clerum.hasProgressHandler('task-live')).toBe(true))
    const chatId = result.current.activeChatId!
    const key = makeTaskKey('agent-x', chatId)
    expect(result.current.sessionStateByChatKey[key]?.state).toBe('processing')

    // The catalog now reports the same chat as idle (its outbox lags the live
    // task). A change of agentNames forces a head; the live state must survive.
    clerum.catalogServer.setRows([dbRow('agent-x', chatId, Date.now(), { state: 'idle' })])
    const callsBefore = clerum.catalog.listSessions.mock.calls.length
    await act(async () => {
      rerender({ agentNames: ['agent-x', 'agent-z'] })
    })
    await waitFor(() =>
      expect(clerum.catalog.listSessions.mock.calls.length).toBeGreaterThan(callsBefore)
    )
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    expect(result.current.sessionStateByChatKey[key]?.state).toBe('processing')
  })
})
