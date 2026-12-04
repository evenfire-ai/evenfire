// @vitest-environment jsdom
/**
 * The agent activity panel totals the error and tool-call aggregates the local
 * index persists. Chats come from a real `ChatStore` (the aggregates are its
 * own), the session catalog lists them, and the panel must not re-read their
 * transcripts to count: it scans at most 20 chats per pass, 1000 messages each.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, waitFor } from '@testing-library/react'
import {
  installAppControllerClerum,
  renderAppController,
} from '../domain/__tests__/__fixtures__/appControllerHarness'
import { catalogRows } from '../domain/__tests__/__fixtures__/catalogFixtures'
import { uninstallMockClerum } from '../domain/__tests__/__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const AGENT = 'agent-x'
const CHATS = 25

describe('agent activity totals over the session catalog', () => {
  let unmount: (() => void) | null = null

  afterEach(() => {
    unmount?.()
    unmount = null
    vi.restoreAllMocks()
    uninstallMockClerum()
  })

  it('totals every chat from the index aggregates without reading transcripts', async () => {
    const { clerum } = installAppControllerClerum({ agentNames: [AGENT] })
    const ids = Array.from({ length: CHATS }, (_, n) => `chat-${String(n).padStart(2, '0')}`)
    for (const id of ids) {
      await clerum.chat.create(AGENT, id)
      await clerum.chat.appendMessages(AGENT, id, [
        { id: `${id}-q`, role: 'user', content: 'q', timestamp: 1 },
        {
          id: `${id}-a`,
          role: 'assistant',
          content: 'failed',
          timestamp: 2,
          isError: true,
          toolSteps: [
            { toolName: 'search', displayName: 'Search', state: 'completed' },
            { toolName: 'write', displayName: 'Write', state: 'error' },
          ],
        },
      ])
    }
    clerum.chat.getIndex.mockImplementation((agentRef: string) => clerum.readIndex(agentRef))
    clerum.catalogServer.setRows(
      catalogRows(
        ids.map((chatId, n) => ({
          agent: AGENT,
          chatId,
          messageCount: 2,
          lastActivityAt: new Date(
            Date.parse('2026-11-20T10:00:00.000Z') - n * 60_000
          ).toISOString(),
        }))
      )
    )

    const app = renderAppController()
    unmount = app.unmount
    await waitFor(() => expect(app.result.current.isAuthenticated).toBe(true))
    await waitFor(() => expect(app.result.current.initialExperienceLoading).toBe(false))
    const readsBefore = clerum.chat.loadMessages.mock.calls.length
    act(() => {
      app.result.current.handleSelectChatAgent(AGENT, { selectLatest: false })
    })
    await waitFor(() => expect(app.result.current.chatList).toHaveLength(CHATS))
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50))
    })

    expect(app.result.current.selectedAgentActivitySummary).toMatchObject({
      conversations: CHATS,
      messages: CHATS * 2,
      errors: CHATS,
      toolCalls: CHATS * 2,
    })
    // The counts come from the index: no transcript was read to compute them.
    expect(
      clerum.chat.loadMessages.mock.calls.slice(readsBefore).filter(call => call[2] === 1000)
    ).toEqual([])
  })
})
