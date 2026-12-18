// @vitest-environment jsdom
/**
 * Catalog failure handling and Host authority in `useChatListController`,
 * driven through the real controller over the fake session catalog (pages from
 * the contract's producer, rejections from the real main-process client) and
 * the production Host-authority store.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, waitFor } from '@testing-library/react'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { localIndex } from './__fixtures__/catalogFixtures'
import { renderController } from './__fixtures__/controllerHarness'
import { serverError } from './__fixtures__/fakeCatalogServer'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let clerum: MockClerum

beforeEach(() => {
  clerum = installMockClerum()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  uninstallMockClerum()
})

const OFFLINE_TOAST = 'Chat list is offline. Showing saved chats.'

const catalogToasts = (pushToast: ReturnType<typeof vi.fn>) =>
  pushToast.mock.calls.filter(([message]) => String(message) === OFFLINE_TOAST)

const T = Date.parse('2026-11-20T10:00:00.000Z')

/** Let pending promise continuations run without advancing any timer. */
async function flushMicrotasks(until: () => boolean): Promise<void> {
  for (let turn = 0; turn < 200 && !until(); turn += 1) {
    await Promise.resolve()
  }
  if (!until()) throw new Error('condition not reached within 200 microtask turns')
}

describe('catalog offline toast (R2-L4, NEW-tq-5, NEW-dui-5/6)', () => {
  it('keeps the saved chats, holds no Host and shows one toast when the catalog is down', async () => {
    clerum.catalog.listSessions.mockRejectedValue(await serverError(503))
    clerum.chat.getIndex.mockResolvedValue(localIndex([{ id: 'cached-a', title: 'Cached chat' }]))
    const controller = renderController({ selectedAgent: 'agent-a', agentNames: ['agent-a'] })

    await waitFor(() => expect(clerum.catalog.listSessions).toHaveBeenCalled())
    await waitFor(() =>
      expect(controller.result.current.chatList.map(chat => chat.id)).toEqual(['cached-a'])
    )
    await waitFor(() =>
      expect(catalogToasts(controller.spies.pushToast)).toEqual([[OFFLINE_TOAST, 'info']])
    )
    // The catalog says nothing about any Host: its failure never holds one.
    expect(controller.hostAuthority.isBlocked('agent-a')).toBe(false)
  })

  it('shows one offline toast for several feeds failing and none for a later failure', async () => {
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))
    clerum.catalog.listSessions.mockRejectedValue(await serverError(503))
    const controller = renderController({
      selectedAgent: 'agent-a',
      agentNames: ['agent-a', 'agent-b'],
    })

    await waitFor(() => expect(catalogToasts(controller.spies.pushToast)).toHaveLength(1))
    const callsBefore = clerum.catalog.listSessions.mock.calls.length

    // A later failure while the outage is already reported: a new agent forces
    // a head of every mounted feed.
    controller.rerender({ selectedAgent: 'agent-a', agentNames: ['agent-a', 'agent-b', 'agent-c'] })
    await waitFor(() =>
      expect(clerum.catalog.listSessions.mock.calls.length).toBeGreaterThan(callsBefore)
    )
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    expect(catalogToasts(controller.spies.pushToast)).toHaveLength(1)
  })

  it('drops a queued offline toast when the controller unmounts', async () => {
    clerum.catalogServer.holdCalls(true)
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))
    const controller = renderController({ selectedAgent: null, agentNames: ['agent-a'] })
    await waitFor(() => expect(clerum.catalogServer.pending()).toHaveLength(1))
    const unavailable = await serverError(503)

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    clerum.catalogServer.pending()[0]!.fail(unavailable)
    // Witness: the rejection reached the controller and queued the toast.
    await flushMicrotasks(() => vi.getTimerCount() === 1)

    controller.unmount()
    expect(vi.getTimerCount()).toBe(0)
    vi.runOnlyPendingTimers()
    expect(catalogToasts(controller.spies.pushToast)).toEqual([])
  })

  it('drops the previous scope’s queued offline toast when the scope changes', async () => {
    const unavailable = await serverError(503)
    clerum.catalogServer.holdCalls(true)
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))
    const controller = renderController({ selectedAgent: null, agentNames: ['agent-a'] })
    await waitFor(() => expect(clerum.catalogServer.pending()).toHaveLength(1))

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    clerum.catalogServer.pending()[0]!.fail(unavailable)
    // Witness: the old scope's rejection queued its toast.
    await flushMicrotasks(() => vi.getTimerCount() === 1)

    // The new scope is down as well and queues its own toast.
    clerum.catalogServer.failNext(unavailable)
    clerum.catalogServer.holdCalls(false)
    act(() => {
      controller.rerender({ selectedAgent: null, agentNames: ['agent-a'], currentTeamId: 'team-2' })
    })
    await flushMicrotasks(() => clerum.catalog.listSessions.mock.calls.length === 2)
    for (let turn = 0; turn < 200; turn += 1) await Promise.resolve()
    act(() => {
      vi.runOnlyPendingTimers()
    })

    // One toast for the one outage the user is looking at, never a second
    // one flushed from the scope they left.
    expect(catalogToasts(controller.spies.pushToast)).toEqual([[OFFLINE_TOAST, 'info']])
  })

  it('ignores a success from an earlier scope when deduplicating the next outage', async () => {
    const unavailable = await serverError(503)
    clerum.catalogServer.setRows([dbRow('agent-a', 'old-scope', T)])
    clerum.catalogServer.holdCalls(true)
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))
    const controller = renderController({ selectedAgent: 'agent-a', agentNames: ['agent-a'] })
    await waitFor(() => expect(clerum.catalogServer.pending().length).toBeGreaterThanOrEqual(1))
    const teamOneReads = clerum.catalogServer.pending()

    // team-2 is down.
    clerum.catalogServer.holdCalls(false)
    clerum.catalog.listSessions.mockRejectedValue(unavailable)
    controller.rerender({
      selectedAgent: 'agent-a',
      agentNames: ['agent-a'],
      currentTeamId: 'team-2',
    })
    await waitFor(() => expect(catalogToasts(controller.spies.pushToast)).toHaveLength(1))

    // team-1's reads succeed late.
    await act(async () => {
      for (const call of teamOneReads) call.release()
      await new Promise(resolve => setTimeout(resolve, 0))
    })

    // Another failure in team-2, via a catalog change that reloads every feed.
    const callsBefore = clerum.catalog.listSessions.mock.calls.length
    controller.rerender({
      selectedAgent: 'agent-a',
      agentNames: ['agent-a', 'agent-b'],
      currentTeamId: 'team-2',
    })
    await waitFor(() =>
      expect(clerum.catalog.listSessions.mock.calls.length).toBeGreaterThan(callsBefore)
    )
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    expect(catalogToasts(controller.spies.pushToast)).toHaveLength(1)
    expect(controller.result.current.chatList.map(chat => chat.id)).not.toContain('old-scope')
    expect(controller.result.current.latestChatSessions.map(chat => chat.id)).not.toContain(
      'old-scope'
    )
  })
})

describe('Host authority in the cross-agent list (R2-M5, R1-L11, R1-M10)', () => {
  function heldCatalog() {
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))
    clerum.catalogServer.setRows([
      dbRow('host-x', 'host-x-session', T),
      dbRow('host-y', 'host-y-session', T - 1000),
    ])
    clerum.catalogServer.holdCalls(true)
    const releaseAll = () => {
      clerum.catalogServer.holdCalls(false)
      for (const call of clerum.catalogServer.pending()) call.release()
    }
    return { releaseAll }
  }

  it("keeps Host X's in-flight sessions when Host Y is held", async () => {
    const { releaseAll } = heldCatalog()
    const controller = renderController({
      selectedAgent: null,
      agentNames: ['host-x', 'host-y'],
    })
    await waitFor(() => expect(clerum.catalogServer.pending()).toHaveLength(1))
    const readsBeforeHold = clerum.catalog.listSessions.mock.calls.length

    controller.hostAuthority.hold('host-y', 'revoked')
    await act(async () => {
      releaseAll()
    })

    await waitFor(() =>
      expect(controller.result.current.latestChatSessions.map(chat => chat.id)).toEqual([
        'host-x-session',
      ])
    )
    // A hold reloads nothing: the in-flight read is the one that published.
    expect(clerum.catalog.listSessions.mock.calls.length).toBe(readsBeforeHold)
  })

  it('reloads a Host whose sessions were discarded while it was held', async () => {
    const { releaseAll } = heldCatalog()
    clerum.catalogServer.setRows([dbRow('host-y', 'host-y-session', T)])
    const controller = renderController({ selectedAgent: null, agentNames: ['host-y'] })
    await waitFor(() => expect(clerum.catalogServer.pending()).toHaveLength(1))

    controller.hostAuthority.hold('host-y', 'uncertain')
    await act(async () => {
      releaseAll()
    })
    await waitFor(() => expect(controller.result.current.latestChatSessionsLoading).toBe(false))
    expect(controller.result.current.latestChatSessions).toEqual([])

    controller.hostAuthority.release('host-y')
    await waitFor(() =>
      expect(controller.result.current.latestChatSessions.map(chat => chat.id)).toEqual([
        'host-y-session',
      ])
    )
  })

  it('returns the same latestChatSessions reference until its inputs change', async () => {
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))
    clerum.catalogServer.setRows([
      dbRow('host-x', 'host-x-session', T),
      dbRow('host-y', 'host-y-session', T - 1000),
    ])
    const controller = renderController({
      selectedAgent: null,
      agentNames: ['host-x', 'host-y'],
    })
    await waitFor(() => expect(controller.result.current.latestChatSessions).toHaveLength(2))
    await waitFor(() => expect(controller.result.current.latestChatSessionsLoading).toBe(false))

    const first = controller.result.current.latestChatSessions
    controller.rerender({ selectedAgent: null, agentNames: ['host-x', 'host-y'] })
    expect(controller.result.current.latestChatSessions).toBe(first)

    controller.hostAuthority.hold('host-y', 'uncertain')
    const afterHold = controller.result.current.latestChatSessions
    expect(afterHold).not.toBe(first)
    expect(afterHold.map(chat => chat.id)).toEqual(['host-x-session'])
  })
})
