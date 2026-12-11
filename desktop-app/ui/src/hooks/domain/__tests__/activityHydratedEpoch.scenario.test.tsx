// @vitest-environment jsdom
/**
 * A session opened before any feed lists it, whose turns carry no instant the
 * client can read, is hydrated with the epoch as `updatedAt` ("no known
 * activity"). After a restart the fleet's "last active" of its agent must say
 * so instead of reading the epoch as a real instant ("20000d ago").
 *
 * Real controller, real chat store; the transcript comes from the real
 * `RpcProxyClient` parse.
 */
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, waitFor } from '@testing-library/react'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { formatRelativeTime } from '@lib/format'
import {
  installAppControllerClerum,
  renderAppController,
} from './__fixtures__/appControllerHarness'
import { serverSessionMessages } from './__fixtures__/catalogFixtures'
import { uninstallMockClerum } from './__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const A = 'agent-a'
const B = 'agent-b'
const ORPHAN = 'unlisted-session'

async function settle(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0))
    })
  }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  uninstallMockClerum()
})

it('a hydrated session with no known activity leaves its agent without a last-active time', async () => {
  vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockImplementation(async () => undefined)
  const { clerum } = installAppControllerClerum({ agentNames: [A, B] })
  clerum.catalogServer.setRows([dbRow(B, 'listed', Date.now() - 60_000)])
  clerum.chat.getIndex.mockImplementation((agentRef: string) => clerum.readIndex(agentRef))
  clerum.rpc.loadSessionMessages.mockImplementation(
    async (_host: string, agent: string, id: string) =>
      serverSessionMessages(agent, id, {
        state: 'idle',
        totalTurns: 1,
        turns: [{ number: 1, user_input: 'question', response: 'answer', started_at: 'unknown' }],
      })
  )
  let app = renderAppController()
  await waitFor(() => expect(app.result.current.initialExperienceLoading).toBe(false), {
    timeout: 10_000,
  })
  await settle()

  act(() => {
    app.result.current.handleSelectChatAgent(A, { chatId: ORPHAN })
  })
  await waitFor(
    async () => expect((await clerum.readIndex(A)).chats.some(c => c.id === ORPHAN)).toBe(true),
    { timeout: 10_000 }
  )
  await settle()
  // Witness: what the hydration wrote.
  const entry = (await clerum.readIndex(A)).chats.find(c => c.id === ORPHAN)!
  expect(Date.parse(entry.updatedAt)).toBe(0)

  app.unmount()
  await settle()
  app = renderAppController()
  await waitFor(() => expect(app.result.current.initialExperienceLoading).toBe(false), {
    timeout: 10_000,
  })
  await waitFor(() => expect(app.result.current.agentLastActiveByAgent).toHaveProperty(A))

  const lastActive = app.result.current.agentLastActiveByAgent[A]
  expect(lastActive).toBeNull()
  // What FleetBoard renders for the agent's row.
  expect(formatRelativeTime(lastActive || null)).toBe('No activity yet')
  app.unmount()
})
