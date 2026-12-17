// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, waitFor } from '@testing-library/react'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { renderController } from './__fixtures__/controllerHarness'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

/**
 * C19-9: the lists resolve titles with the pending and settled renames, so
 * every change of the renames refreshes their projection (19-83, 19-88).
 */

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
  vi.useRealTimers()
  vi.restoreAllMocks()
  uninstallMockClerum()
})

const titleOf = (view: ReturnType<typeof renderController>, chatId: string) =>
  view.result.current.chatList.find(chat => chat.id === chatId)?.title

describe('the list follows the renames (C19-9)', () => {
  // 19-83: the rename's local write fails; `restore` takes the pending rename
  // out of the queue, and the list stops showing it at rest.
  it('stops showing a pending rename once its local write fails and it is restored', async () => {
    clerum.catalogServer.setRows([dbRow(A, 'k', T, { title: 'Server title' })])
    let failWrite!: () => void
    clerum.chat.rename.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failWrite = () => reject(new Error('disk write failed'))
        })
    )
    const view = renderController({ selectedAgent: A, agentNames: [A] })
    await waitFor(() => expect(titleOf(view, 'k')).toBe('Server title'))

    let renaming!: Promise<void>
    act(() => {
      renaming = view.result.current.handleRenameChatForAgent(A, 'k', 'Pending title')
    })
    // Witness: the list shows the pending rename while its write is out.
    await waitFor(() => expect(titleOf(view, 'k')).toBe('Pending title'))

    await act(async () => {
      failWrite()
      await renaming.catch(() => undefined)
    })

    await waitFor(() => expect(titleOf(view, 'k')).toBe('Server title'))
  })
})

describe('a title write cut by a scope change (G1 r4-1)', () => {
  /**
   * A refused rename rolls back; a team switch (same user, same local store)
   * lands while the rollback waits for the binding generation, and the new
   * scope reads the index with the refused title. The rollback is still
   * written, and the new scope reads the index again.
   */
  it('writes the rollback and the new scope lists it', async () => {
    await clerum.chat.create(A, 'k', {})
    await clerum.chat.rename(A, 'k', 'Saved')
    clerum.catalogServer.setRows([dbRow(A, 'k', T, { title: null })])
    let holdBinding = false
    let releaseBinding!: () => void
    clerum.chat.getBindingGeneration.mockImplementation(() =>
      holdBinding
        ? new Promise<number>(resolve => {
            holdBinding = false
            releaseBinding = () => resolve(1)
          })
        : Promise.resolve(1)
    )
    clerum.rpc.renameSession.mockImplementation(async () => {
      holdBinding = true
      throw new Error('Rename session failed (400)')
    })
    const view = renderController({ selectedAgent: A, agentNames: [A] })
    await waitFor(() => expect(titleOf(view, 'k')).toBe('Saved'))

    let renaming!: Promise<void>
    act(() => {
      renaming = view.result.current.handleRenameChatForAgent(A, 'k', 'Refused')
    })
    // Witness: the rollback waits for the binding; the refused title is on disk.
    await waitFor(() => expect(releaseBinding).toBeTypeOf('function'))
    expect((await clerum.readIndex(A)).chats.find(c => c.id === 'k')?.title).toBe('Refused')

    view.rerender({ currentTeamId: 'team-2', chatAuthorityTeamId: 'team-2' })
    // Witness: the new scope read the index with the refused title.
    await waitFor(() => expect(titleOf(view, 'k')).toBe('Refused'))

    await act(async () => {
      releaseBinding()
      await renaming
    })

    expect((await clerum.readIndex(A)).chats.find(c => c.id === 'k')?.title).toBe('Saved')
    await waitFor(() => expect(titleOf(view, 'k')).toBe('Saved'))
  })
})

describe('a title write cut by a user change', () => {
  // The local store is the user's: a write begun for one user is not made
  // once another user signed in, whatever binding generation main answers.
  it('does not write the rollback after the user changed', async () => {
    await clerum.chat.create(A, 'k', {})
    await clerum.chat.rename(A, 'k', 'Saved')
    clerum.catalogServer.setRows([dbRow(A, 'k', T, { title: null })])
    let holdBinding = false
    let releaseBinding!: () => void
    clerum.chat.getBindingGeneration.mockImplementation(() =>
      holdBinding
        ? new Promise<number>(resolve => {
            holdBinding = false
            releaseBinding = () => resolve(2)
          })
        : Promise.resolve(1)
    )
    clerum.rpc.renameSession.mockImplementation(async () => {
      holdBinding = true
      throw new Error('Rename session failed (400)')
    })
    const view = renderController({ selectedAgent: A, agentNames: [A], currentUserId: 'user-1' })
    await waitFor(() => expect(titleOf(view, 'k')).toBe('Saved'))

    let renaming!: Promise<void>
    act(() => {
      renaming = view.result.current.handleRenameChatForAgent(A, 'k', 'Refused')
    })
    // Witness: the rollback waits for the binding.
    await waitFor(() => expect(releaseBinding).toBeTypeOf('function'))
    const writesBefore = clerum.chat.rename.mock.calls.length

    view.rerender({ currentUserId: 'user-2' })
    await act(async () => {
      releaseBinding()
      await renaming
    })

    expect(clerum.chat.rename.mock.calls.length).toBe(writesBefore)
  })
})
