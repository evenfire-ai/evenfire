// @vitest-environment jsdom
/**
 * F4: a wake answer cached in main before a Host hold carries the authority of
 * that moment. Holding a Host therefore drops its cached wake answer, so a
 * reader that starts after `verifyHostAccess` releases the hold asks again.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, waitFor } from '@testing-library/react'
import {
  installAppControllerClerum,
  renderAppController,
} from '../domain/__tests__/__fixtures__/appControllerHarness'
import { localIndex } from '../domain/__tests__/__fixtures__/catalogFixtures'
import { ipcHostAccessRevoked } from '../domain/__tests__/__fixtures__/ipcErrors'
import { uninstallMockClerum } from '../domain/__tests__/__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('useAppController Host hold and the cached wake answer', () => {
  let unmount: (() => void) | null = null

  afterEach(() => {
    unmount?.()
    unmount = null
    vi.restoreAllMocks()
    uninstallMockClerum()
  })

  it('holding a Host drops its cached wake answer in main', async () => {
    const { clerum } = installAppControllerClerum({ agentNames: ['agent-x', 'agent-y'] })
    clerum.chat.getIndex.mockImplementation(async (agentRef: string) =>
      agentRef === 'agent-x' ? localIndex([{ id: 'c1', title: 'old' }]) : localIndex([])
    )
    clerum.rpc.renameSession.mockRejectedValue(await ipcHostAccessRevoked('rpc:renameSession'))

    const app = renderAppController()
    unmount = app.unmount
    await waitFor(() => expect(app.result.current.isAuthenticated).toBe(true))
    await waitFor(() => expect(app.result.current.initialExperienceLoading).toBe(false))
    expect(clerum.rpc.invalidateWake).not.toHaveBeenCalled()

    await act(async () => {
      await app.result.current.handleRenameChatForAgent('agent-x', 'c1', 'new')
    })

    expect(app.result.current.isHostAccessBlocked('agent-x')).toBe(true)
    expect(clerum.rpc.invalidateWake).toHaveBeenCalledWith('agent-x')
  })
})
