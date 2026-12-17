// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, waitFor } from '@testing-library/react'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { renderController } from './__fixtures__/controllerHarness'
import { ipcHttpError } from './__fixtures__/ipcErrors'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

// G0-26 (F-13): the rollback's local write fails after a refused rename. The same
// test ran on the base (ed5c3efd5) with the same outcome.

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const A = 'agent-a'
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

it('G0-26: the rollback write fails after a refused rename', async () => {
  // The entry has a title on disk; the server has none (Sv null).
  await clerum.chat.create(A, 'k', { title: 'Saved', updatedAt: new Date(T).toISOString() })
  clerum.catalogServer.setRows([dbRow(A, 'k', T, { title: null })])
  clerum.rpc.renameSession.mockRejectedValue(
    await ipcHttpError('rpc:renameSession', 400, 'Bad Request', { error: 'invalid title' })
  )
  const realRename = clerum.chat.rename.getMockImplementation()!
  clerum.chat.rename
    .mockImplementationOnce(realRename) // the rename's own local write
    .mockImplementationOnce(() => Promise.reject(new Error('disk write failed'))) // the rollback's
  const view = renderController({ selectedAgent: A, agentNames: [A] })
  const title = () => view.result.current.chatList.find(chat => chat.id === 'k')?.title
  // The row is listed (the base shows the placeholder here: M1, which spec 19 fixes).
  await waitFor(() => expect(title()).toBeDefined())
  const before = title()

  await act(async () => {
    await view.result.current.handleRenameChatForAgent(A, 'k', 'Refused').catch(() => undefined)
  })
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 50))
  })

  const disk = (await clerum.readIndex(A)).chats.find(chat => chat.id === 'k')?.title
  const writes = clerum.chat.rename.mock.calls.map(call => call[2])
  process.stdout.write(`G0-26 ${JSON.stringify({ before, shown: title(), disk, writes })}\n`)
  // Witness: both local writes were attempted (the rename's, then the rollback's).
  expect(writes).toEqual(['Refused', 'Saved'])
  // F-13: the refused title stays shown and on disk.
  expect({ shown: title(), disk }).toEqual({ shown: 'Refused', disk: 'Refused' })
})
