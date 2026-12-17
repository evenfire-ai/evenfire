// @vitest-environment jsdom
/**
 * The All sessions table filtered by an agent that leaves the access list
 * (S-19-5c). The agent's feed asks nothing while its agent is out, so the
 * table shows it empty, not loading; when the agent comes back the feed asks
 * a head again. The table reads `loading` from the engine's feed view, which
 * already requires the agent to be listed. Driven through the real chat
 * controller; catalog pages come from the contract's producer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, waitFor } from '@testing-library/react'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { renderController } from './__fixtures__/controllerHarness'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const A = 'agent-a'
const B = 'agent-b'
const T = Date.parse('2026-11-20T10:00:00.000Z')

let clerum: MockClerum

beforeEach(() => {
  clerum = installMockClerum()
  clerum.chat.getIndex.mockImplementation((agentRef: string) => clerum.readIndex(agentRef))
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  uninstallMockClerum()
})

const headsOf = (agent: string) =>
  clerum.catalogServer.calls.filter(call => call.query.agent === agent && !call.query.cursor)

async function settle() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 20))
  })
}

describe('the All sessions table filtered by an agent that leaves the access list (S-19-5c)', () => {
  it('shows the feed empty and not loading while the agent is out, and loads it again when it returns', async () => {
    clerum.catalogServer.setRows([dbRow(A, 'k', T), dbRow(B, 'b', T)])
    clerum.catalogServer.holdCalls(true)
    const view = renderController({ selectedAgent: null, agentNames: [A, B] })
    act(() => {
      view.result.current.mountSessionsTableFeed(A)
    })
    await waitFor(() => expect(headsOf(A).length).toBe(1))
    // Witness: the table waits for that head.
    expect(view.result.current.sessionsTableFeed?.key).toBe(`agent:${A}`)
    expect(view.result.current.sessionsTableFeed?.loading).toBe(true)

    view.rerender({ selectedAgent: null, agentNames: [B] })
    await settle()
    expect(view.result.current.sessionsTableFeed?.loading).toBe(false)
    expect(view.result.current.sessionsTableFeed?.rows).toEqual([])
    clerum.catalogServer.holdCalls(false)
    for (const call of clerum.catalogServer.pending()) {
      if (call.query.agent !== A) call.release()
    }
    await settle()
    // A refresh of the table while the agent is out asks nothing either.
    act(() => {
      view.result.current.sessionsTableFeed?.refresh()
    })
    await settle()
    expect(view.result.current.sessionsTableFeed?.loading).toBe(false)
    // Only the head sent before the agent left.
    expect(headsOf(A).length).toBe(1)
    const headsWhileOut = headsOf(A).length

    view.rerender({ selectedAgent: null, agentNames: [A, B] })
    await waitFor(() => expect(headsOf(A).length).toBeGreaterThan(headsWhileOut))
    await waitFor(() =>
      expect(view.result.current.sessionsTableFeed?.rows.map(row => row.id)).toEqual(['k'])
    )
    expect(view.result.current.sessionsTableFeed?.loading).toBe(false)
  })
})
