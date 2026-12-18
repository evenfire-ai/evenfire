// @vitest-environment jsdom
/**
 * Publication of the cross-agent "Latest sessions" list from the session
 * catalog: one `all` feed whose head carries every Host's sessions. What a page
 * may say is judged when it publishes (access list, Host epochs, tombstones,
 * authority scope); pages come from the fake catalog, encoded by the contract's
 * producer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, waitFor } from '@testing-library/react'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { createHostWakeStore } from '@lib/hostWakeStore'
import { MAX_RENAME_SYNC_ATTEMPTS } from '../useChatListController'
import { localIndex } from './__fixtures__/catalogFixtures'
import { renderController } from './__fixtures__/controllerHarness'
import { serverError } from './__fixtures__/fakeCatalogServer'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const HOST_A = 'stateful-host'
const HOST_B = 'stateless-host'
const HOSTS = [HOST_A, HOST_B]
const at = (minute: number) => Date.parse(`2026-10-14T11:0${minute}:00.000Z`)

let clerum: MockClerum

beforeEach(() => {
  clerum = installMockClerum()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  uninstallMockClerum()
})

const latestIds = (controller: ReturnType<typeof renderController>) =>
  controller.result.current.latestChatSessions.map(chat => chat.id)

/** Holds the catalog's next answers; `release` answers them as they were asked. */
function holdCatalog() {
  clerum.catalogServer.holdCalls(true)
  return () => {
    clerum.catalogServer.holdCalls(false)
    for (const call of clerum.catalogServer.pending()) call.releaseAsSent()
  }
}

describe('Latest sessions publication from the catalog', () => {
  it('interleaves the Hosts rows by last activity', async () => {
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))
    clerum.catalogServer.setRows([
      dbRow(HOST_A, 'a-3', at(3)),
      dbRow(HOST_A, 'a-1', at(1)),
      dbRow(HOST_B, 'b-4', at(4)),
      dbRow(HOST_B, 'b-2', at(2)),
    ])
    const controller = renderController({ selectedAgent: null, agentNames: HOSTS })

    await waitFor(() => expect(latestIds(controller)).toEqual(['b-4', 'a-3', 'b-2', 'a-1']))
  })

  it('does not show a Host removed from the access list while the head was in flight', async () => {
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))
    clerum.catalogServer.setRows([
      dbRow(HOST_A, 'remote-a', at(2)),
      dbRow(HOST_B, 'removed-b', at(1)),
    ])
    const release = holdCatalog()
    const controller = renderController({ selectedAgent: null, agentNames: HOSTS })
    await waitFor(() => expect(clerum.catalogServer.pending()).toHaveLength(1))

    controller.rerender({ selectedAgent: null, agentNames: [HOST_A] })
    await act(async () => {
      release()
    })

    await waitFor(() => expect(latestIds(controller)).toEqual(['remote-a']))
  })

  it('discards an earlier authority scope response and publishes the current one', async () => {
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))
    clerum.catalogServer.setRows([dbRow(HOST_B, 'old-scope-b', at(1))])
    clerum.catalogServer.holdCalls(true)
    const controller = renderController({ selectedAgent: null, agentNames: HOSTS })
    await waitFor(() => expect(clerum.catalogServer.pending()).toHaveLength(1))
    const oldScopeRead = clerum.catalogServer.pending()[0]!

    controller.rerender({
      selectedAgent: null,
      agentNames: HOSTS,
      currentTeamId: 'team-2',
      chatAuthorityTeamId: 'team-2',
    })
    await waitFor(() => expect(clerum.catalogServer.pending()).toHaveLength(2))
    const currentRead = clerum.catalogServer.pending()[1]!

    await act(async () => {
      oldScopeRead.releaseAsSent()
    })
    expect(latestIds(controller)).toEqual([])

    clerum.catalogServer.setRows([dbRow(HOST_B, 'current-scope-b', at(2))])
    await act(async () => {
      clerum.catalogServer.holdCalls(false)
      currentRead.release()
    })
    await waitFor(() => expect(latestIds(controller)).toEqual(['current-scope-b']))
  })

  it('discards the rows of a Host whose authority epoch advanced while the page flew', async () => {
    let bEpoch = 0
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))
    clerum.catalogServer.setRows([
      dbRow(HOST_A, 'remote-a', at(2)),
      dbRow(HOST_B, 'old-epoch-b', at(1)),
    ])
    const release = holdCatalog()
    const controller = renderController({
      selectedAgent: null,
      agentNames: HOSTS,
      getHostAuthorityEpoch: agentRef => (agentRef === HOST_B ? bEpoch : 0),
    })
    await waitFor(() => expect(clerum.catalogServer.pending()).toHaveLength(1))

    bEpoch += 1
    await act(async () => {
      release()
    })

    await waitFor(() => expect(latestIds(controller)).toEqual(['remote-a']))
  })

  it('filters a confirmed tombstone created while the head is pending', async () => {
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))
    clerum.catalogServer.setRows([
      dbRow(HOST_A, 'remote-a', at(3)),
      dbRow(HOST_B, 'deleted-b', at(2)),
      dbRow(HOST_B, 'kept-b', at(1)),
    ])
    const release = holdCatalog()
    const controller = renderController({ selectedAgent: null, agentNames: HOSTS })
    await waitFor(() => expect(clerum.catalogServer.pending()).toHaveLength(1))

    await act(async () => {
      const deletion = await controller.result.current.captureChatDeleteFence(HOST_B)
      await controller.result.current.handleDeleteChatForAgent(HOST_B, 'deleted-b', deletion)
    })
    expect(clerum.chat.delete).toHaveBeenCalledWith(
      HOST_B,
      'deleted-b',
      expect.objectContaining({ version: 1, bindingGeneration: 1 })
    )
    await act(async () => {
      release()
    })

    await waitFor(() => expect(latestIds(controller)).toEqual(['remote-a', 'kept-b']))
  })

  it('keeps every Host saved rows when the catalog fails', async () => {
    clerum.chat.getIndex.mockImplementation(async (agentRef: string) =>
      agentRef === HOST_B
        ? localIndex([{ id: 'saved-b', title: 'Saved B' }])
        : localIndex([{ id: 'saved-a', title: 'Saved A' }])
    )
    clerum.catalog.listSessions.mockRejectedValue(await serverError(503))
    const controller = renderController({ selectedAgent: null, agentNames: HOSTS })

    // The outage toast witnesses that the rejection was handled.
    await waitFor(() =>
      expect(controller.spies.pushToast).toHaveBeenCalledWith(
        'Chat list is offline. Showing saved chats.',
        'info'
      )
    )
    expect([...latestIds(controller)].sort()).toEqual(['saved-a', 'saved-b'])
  })
})

describe('offline renames retry with their own Host', () => {
  function renderWithWakeStore() {
    const hostWakeStore = createHostWakeStore({
      wakeHost: async () => ({ status: 'not-stateless', ageMs: 0 }),
      getHostStatus: async () => ({}),
      isHostAccessBlocked: () => false,
    })
    clerum.chat.getIndex.mockImplementation(async (agentRef: string) =>
      localIndex([{ id: `${agentRef}-chat`, title: `${agentRef} original` }])
    )
    clerum.catalogServer.setRows([
      dbRow(HOST_A, `${HOST_A}-chat`, at(2), { title: 'Server A' }),
      dbRow(HOST_B, `${HOST_B}-chat`, at(1), { title: 'Server B' }),
    ])
    const controller = renderController({ selectedAgent: null, agentNames: HOSTS, hostWakeStore })
    return { controller, hostWakeStore }
  }

  const attemptsFor = (agentRef: string) =>
    clerum.rpc.renameSession.mock.calls.filter(call => call[0] === agentRef).length

  async function renameBothOffline(controller: ReturnType<typeof renderController>) {
    await waitFor(() => expect(controller.result.current.latestChatSessions).toHaveLength(2))
    for (const agentRef of HOSTS) {
      await act(async () => {
        await controller.result.current.handleRenameChatForAgent(
          agentRef,
          `${agentRef}-chat`,
          `Renamed ${agentRef}`
        )
      })
    }
    expect(attemptsFor(HOST_A)).toBe(1)
    expect(attemptsFor(HOST_B)).toBe(1)
  }

  it("retries only the answering Host's renames, without spending another Host's budget", async () => {
    clerum.rpc.renameSession.mockRejectedValue(new Error('fetch failed'))
    const { controller, hostWakeStore } = renderWithWakeStore()
    await renameBothOffline(controller)

    await act(async () => {
      hostWakeStore.noteHostAlive(HOST_A, hostWakeStore.scopeGeneration())
    })
    // A really flushed and failed again; B remains at its first offline failure.
    await waitFor(() => expect(attemptsFor(HOST_A)).toBe(2))
    expect(attemptsFor(HOST_B)).toBe(1)
    expect(
      controller.result.current.latestChatSessions.find(chat => chat.agentRef === HOST_A)?.title
    ).toBe(`Renamed ${HOST_A}`)

    // Reconnect still retries every offline Host. B keeps all its remaining
    // attempts, proving A did not spend them.
    for (let attempt = 1; attempt < MAX_RENAME_SYNC_ATTEMPTS; attempt += 1) {
      await act(async () => {
        window.dispatchEvent(new Event('online'))
      })
      await waitFor(() => expect(attemptsFor(HOST_B)).toBe(attempt + 1))
    }
    await act(async () => {
      window.dispatchEvent(new Event('online'))
    })
    expect(attemptsFor(HOST_B)).toBe(MAX_RENAME_SYNC_ATTEMPTS)
    expect(
      controller.result.current.latestChatSessions.find(chat => chat.agentRef === HOST_B)?.title
    ).toBe(`Renamed ${HOST_B}`)
  })

  it('does not retry an offline rename when a catalog page lists its session', async () => {
    clerum.rpc.renameSession.mockRejectedValue(new Error('fetch failed'))
    const { controller } = renderWithWakeStore()
    await renameBothOffline(controller)

    // A forced head (an access-list change) publishes a page listing both.
    const callsBefore = clerum.catalog.listSessions.mock.calls.length
    controller.rerender({ selectedAgent: null, agentNames: [...HOSTS, 'third-host'] })
    await waitFor(() =>
      expect(clerum.catalog.listSessions.mock.calls.length).toBeGreaterThan(callsBefore)
    )
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    // The page proves the sessions exist, not that their Hosts are awake.
    expect(attemptsFor(HOST_A)).toBe(1)
    expect(attemptsFor(HOST_B)).toBe(1)
  })
})
