// @vitest-environment jsdom
/**
 * Selecting a held agent defers the selection behind `verifyHostAccess`. If the
 * user enters All sessions while that verify is in flight, the list is the
 * latest intent: the verify still releases the hold, but its continuation must
 * not pull focus back to the chat or the agent workspace.
 *
 * The hold is produced by the real path (a rename rejected with the Electron-
 * wrapped Host-access error) and the verify by the real fresh `wakeHost` call
 * (both variants select the held agent without `wake: false`), held open with a
 * deferred.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, waitFor } from '@testing-library/react'
import {
  installAppControllerClerum,
  renderAppController,
} from '../domain/__tests__/__fixtures__/appControllerHarness'
import {
  deferred,
  localIndex,
  serverSessions,
} from '../domain/__tests__/__fixtures__/catalogFixtures'
import { ipcHostAccessRevoked } from '../domain/__tests__/__fixtures__/ipcErrors'
import { uninstallMockClerum } from '../domain/__tests__/__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const HELD_AGENT = 'agent-x'

describe('entering All sessions retires a held selection', () => {
  let unmount: (() => void) | null = null
  afterEach(() => {
    unmount?.()
    unmount = null
    vi.restoreAllMocks()
    uninstallMockClerum()
  })

  it.each([
    ['chat selection', 'chat'],
    ['agent workspace', 'workspace'],
  ] as const)(
    'S-18-n1: a held %s resolved after "View all" leaves focus on All sessions',
    async (_label, variant) => {
      const { clerum } = installAppControllerClerum({ agentNames: [HELD_AGENT, 'agent-y'] })
      const verify = deferred<void>()
      let verifyArmed = false
      let verifyCalls = 0
      clerum.chat.getIndex.mockImplementation(async (agentRef: string) =>
        agentRef === HELD_AGENT ? localIndex([{ id: 'c1', title: 'old' }]) : localIndex([])
      )
      clerum.rpc.listSessions.mockImplementation(async () => serverSessions([]))
      const defaultWake = clerum.rpc.wakeHost.getMockImplementation()!
      clerum.rpc.wakeHost.mockImplementation(
        async (hostRef: string, options?: { fresh?: boolean }) => {
          if (verifyArmed && hostRef === HELD_AGENT && options?.fresh) {
            verifyCalls += 1
            await verify.promise
          }
          return defaultWake(hostRef, options)
        }
      )
      clerum.rpc.renameSession.mockRejectedValue(await ipcHostAccessRevoked('rpc:renameSession'))

      const app = renderAppController()
      unmount = app.unmount
      await waitFor(() => expect(app.result.current.isAuthenticated).toBe(true))
      await waitFor(() => expect(app.result.current.initialExperienceLoading).toBe(false))

      act(() => {
        app.result.current.handleSelectChatAgent('agent-y')
      })
      await act(async () => {
        await app.result.current.handleRenameChatForAgent(HELD_AGENT, 'c1', 'new')
      })
      expect(app.result.current.isHostAccessBlocked(HELD_AGENT)).toBe(true)

      verifyArmed = true
      act(() => {
        if (variant === 'workspace') app.result.current.handleOpenAgentWorkspace(HELD_AGENT)
        else app.result.current.handleSelectChatAgent(HELD_AGENT, { chatId: 'c1' })
      })
      act(() => {
        app.result.current.openSessionsSection(null)
      })
      expect(app.result.current.activeWorkspaceTab?.kind).toBe('sessions')

      await act(async () => {
        verify.resolve()
        await verify.promise
      })
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 30))
      })

      // The verify ran and released the hold; only its navigation is dropped.
      expect(verifyCalls).toBe(1)
      expect(app.result.current.isHostAccessBlocked(HELD_AGENT)).toBe(false)
      expect(app.result.current.activeWorkspaceTab?.kind).toBe('sessions')
    }
  )
})
