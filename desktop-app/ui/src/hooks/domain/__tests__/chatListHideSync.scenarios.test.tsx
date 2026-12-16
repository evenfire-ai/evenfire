// @vitest-environment jsdom
/**
 * A local deletion reaches the session catalog, and stays out of every list,
 * across the events that race it: a team switch, a host hold and its release,
 * a user switch, a failing or refused POST. Driven through the real chat
 * controller; the bridge is the real chat store (tombstones, acks) and the
 * fake session catalog (pages and hide answers from the contract's builders,
 * failures from the real main-process client). Each test asserts what the user
 * sees in the lists and what the catalog ends up hiding.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, waitFor } from '@testing-library/react'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import type {
  ChatAuthorityScope,
  ChatDeleteFence,
  ChatTombstoneListing,
} from '../../../../../src/types'
import { renderController } from './__fixtures__/controllerHarness'
import { hideRateLimited, hideServerError } from './__fixtures__/fakeCatalogServer'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const A = 'agent-a'
const T = Date.parse('2026-11-20T10:00:00.000Z')
const USER: ChatAuthorityScope = { environmentKey: 'env-test', userId: 'user-1', teamId: 'team-1' }
const BASE = { currentUserId: 'user-1', agentNames: [A], selectedAgent: null }

let clerum: MockClerum

beforeEach(() => {
  clerum = installMockClerum()
  clerum.chat.getIndex.mockImplementation((agentRef: string) => clerum.readIndex(agentRef))
  clerum.bindIdentity(USER)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  uninstallMockClerum()
})

type View = ReturnType<typeof renderController>

const latestIds = (view: View) => view.result.current.latestChatSessions.map(row => row.id)
const listIds = (view: View) => view.result.current.chatList.map(row => row.id)

async function settle(ms = 20) {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, ms))
  })
}

/** The next `chat:delete` waits for the returned release. */
function deferNextDelete() {
  let release!: () => void
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  const original = clerum.chat.delete.getMockImplementation()!
  clerum.chat.delete.mockImplementationOnce(async (...args: unknown[]) => {
    await gate
    return original(...args)
  })
  return () => release()
}

async function tombstoneOf(chatId: string, agent = A) {
  const index = await clerum.readIndex(agent)
  return (index.deletedChatTombstones ?? []).find(tombstone => tombstone.chatId === chatId)
}

/** A deletion this device made before the controller mounted. */
async function deletedBeforeMount(chatId: string, agent = A, scope = USER) {
  await clerum.chat.create(agent, chatId)
  const fence: ChatDeleteFence = {
    version: 1,
    authorityScope: scope,
    bindingGeneration: 1,
    sessionGeneration: 1,
  }
  await clerum.chat.delete(agent, chatId, fence)
}

/** Confirms the deletion of `chatId` and returns its outcome, still pending. */
async function startDelete(view: View, chatId: string): Promise<{ outcome: Promise<unknown> }> {
  const deletion = await act(() => view.result.current.captureChatDeleteFence(A))
  let outcome: Promise<unknown> = Promise.resolve()
  act(() => {
    outcome = view.result.current.handleDeleteChatForAgent(A, chatId, deletion)
  })
  return { outcome }
}

describe('the order of a deletion: mask, hide, then the ownership guard', () => {
  it('S-22: delete, then a team switch before storage answers: the hide is sent and the chat stays out', async () => {
    clerum.catalogServer.setRows([dbRow(A, 'x', T), dbRow(A, 'keep', T - 1000)])
    const view = renderController(BASE)
    await waitFor(() => expect(latestIds(view)).toEqual(['x', 'keep']))

    const release = deferNextDelete()
    const { outcome } = await startDelete(view, 'x')
    view.rerender({ currentTeamId: 'team-2', chatAuthorityTeamId: 'team-2' })
    await settle()
    await act(async () => {
      release()
      await outcome
    })
    await settle()

    await expect(outcome).resolves.toBe('deleted')
    await waitFor(() => expect(clerum.catalogServer.hiddenKeys()).toEqual([`${A}:x`]))
    expect(latestIds(view)).toEqual(['keep'])
    // The ack lands after the POST answers: its index write is still on its way.
    await waitFor(async () =>
      expect((await tombstoneOf('x'))?.serverHiddenAt).toEqual(expect.any(String))
    )
  })

  it('S-150: a release whose head already published the chat does not bring it back once storage answers', async () => {
    clerum.catalogServer.setRows([dbRow(A, 'x', T), dbRow(A, 'keep', T - 1000)])
    const view = renderController({ ...BASE, selectedAgent: A })
    await waitFor(() => expect(latestIds(view)).toEqual(['x', 'keep']))

    const release = deferNextDelete()
    const { outcome } = await startDelete(view, 'x')
    view.hostAuthority.hold(A, 'uncertain')
    await settle()
    view.hostAuthority.release(A)
    await waitFor(() => expect(latestIds(view)).toEqual(['x', 'keep']))
    await act(async () => {
      release()
      await outcome
    })
    await settle()

    await expect(outcome).resolves.toBe('deleted')
    expect(latestIds(view)).toEqual(['keep'])
    expect(listIds(view)).toEqual(['keep'])
    await waitFor(() => expect(clerum.catalogServer.hiddenKeys()).toEqual([`${A}:x`]))
  })

  it("S-150 (E7): a user switch before storage answers writes no mask into the next user's lists", async () => {
    clerum.catalogServer.setRows([dbRow(A, 'x', T), dbRow(A, 'keep', T - 1000)])
    const view = renderController(BASE)
    await waitFor(() => expect(latestIds(view)).toEqual(['x', 'keep']))

    const release = deferNextDelete()
    const { outcome } = await startDelete(view, 'x')
    view.rerender({ currentUserId: 'user-2' })
    await settle()
    await act(async () => {
      release()
      await outcome
    })
    await settle()
    // The deletion still landed, for user-1: without this the lists below
    // would show `x` also when the delete never went through.
    await expect(outcome).resolves.toBe('deleted')
    expect(await tombstoneOf('x')).toMatchObject({ chatId: 'x', authorityScope: USER })
    // user-2's catalog lists a chat with the same key: it is not user-1's deletion.
    view.rerender({ currentUserId: 'user-2', agentNames: [A, 'agent-b'] })
    await settle(50)

    await waitFor(() => expect(latestIds(view)).toEqual(['x', 'keep']))
  })

  it('S-151: the active chat, alone in its agent, is deleted while the replacement chat fails to create', async () => {
    clerum.catalogServer.setRows([dbRow(A, 'x', T)])
    const view = renderController({ ...BASE, selectedAgent: A, navItem: 'chat' })
    await waitFor(() => expect(view.result.current.activeChatId).toBe('x'))
    clerum.chat.create.mockRejectedValue(new Error('disk full'))

    const { outcome } = await startDelete(view, 'x')
    await act(async () => {
      await outcome.catch(() => undefined)
    })
    await settle()

    expect(latestIds(view)).not.toContain('x')
    expect(listIds(view)).not.toContain('x')
    await waitFor(() => expect(clerum.catalogServer.hiddenKeys()).toEqual([`${A}:x`]))
  })

  it("S-159: a team switch's tombstone listing read before the save does not bring the chat back", async () => {
    clerum.catalogServer.setRows([dbRow(A, 'x', T), dbRow(A, 'keep', T - 1000)])
    const view = renderController(BASE)
    await waitFor(() => expect(latestIds(view)).toEqual(['x', 'keep']))

    const release = deferNextDelete()
    const { outcome } = await startDelete(view, 'x')
    // The listing of the next team reads the index now, before the delete saves.
    let releaseListing!: () => void
    const original = clerum.chat.listTombstones.getMockImplementation()!
    clerum.chat.listTombstones.mockImplementationOnce(async () => {
      const listing = (await original()) as ChatTombstoneListing
      await new Promise<void>(resolve => {
        releaseListing = resolve
      })
      return listing
    })
    view.rerender({ currentTeamId: 'team-2', chatAuthorityTeamId: 'team-2' })
    await waitFor(() => expect(releaseListing).toBeDefined())
    await act(async () => {
      release()
      await outcome
    })
    await act(async () => {
      releaseListing()
    })
    await settle(50)

    expect(latestIds(view)).toEqual(['keep'])
  })
})

describe('the hide sync', () => {
  it('S-23b: a deletion made while a hide is in flight is sent by the final pass', async () => {
    clerum.catalogServer.setRows([dbRow(A, 'x', T), dbRow(A, 'y', T - 1000)])
    const view = renderController(BASE)
    await waitFor(() => expect(latestIds(view)).toEqual(['x', 'y']))

    clerum.catalogServer.holdHides(true)
    await act(async () => (await startDelete(view, 'x')).outcome)
    await waitFor(() => expect(clerum.catalogServer.pendingHides()).toHaveLength(1))
    await act(async () => (await startDelete(view, 'y')).outcome)
    clerum.catalogServer.holdHides(false)
    await act(async () => {
      for (const call of clerum.catalogServer.pendingHides()) call.release()
    })

    await waitFor(() =>
      expect(clerum.catalogServer.hiddenKeys().sort()).toEqual([`${A}:x`, `${A}:y`])
    )
    await waitFor(async () => expect((await tombstoneOf('y'))?.serverHiddenAt).toBeDefined())
    expect(latestIds(view)).toEqual([])
  })

  it('S-24: a failed hide keeps the chat masked and is resent on `online`', async () => {
    clerum.catalogServer.setRows([dbRow(A, 'x', T), dbRow(A, 'keep', T - 1000)])
    clerum.catalogServer.failNextHides(await hideServerError(503))
    const view = renderController(BASE)
    await waitFor(() => expect(latestIds(view)).toEqual(['x', 'keep']))

    await act(async () => (await startDelete(view, 'x')).outcome)
    await waitFor(() => expect(clerum.catalogServer.hideCalls).toHaveLength(1))
    await settle()
    expect((await tombstoneOf('x'))?.serverHiddenAt).toBeUndefined()
    expect(latestIds(view)).toEqual(['keep'])

    act(() => {
      window.dispatchEvent(new Event('online'))
    })
    await waitFor(() => expect(clerum.catalogServer.hiddenKeys()).toEqual([`${A}:x`]))
    await waitFor(async () => expect((await tombstoneOf('x'))?.serverHiddenAt).toBeDefined())
  })

  it('S-24c: an item the catalog cannot take is acknowledged as rejected; the rest of the batch is hidden', async () => {
    const legacy = 'Legacy_Agent'
    await deletedBeforeMount('old', legacy)
    await deletedBeforeMount('y')
    renderController(BASE)

    await waitFor(async () => expect((await tombstoneOf('y'))?.serverHiddenAt).toBeDefined())
    expect(clerum.catalogServer.hiddenKeys()).toEqual([`${A}:y`])
    // Each agent's index is written on its own: wait for the other agent's ack too.
    await waitFor(async () => {
      const rejected = await tombstoneOf('old', legacy)
      expect(rejected?.serverHiddenAt).toEqual(expect.any(String))
      expect(rejected?.serverHideRejected).toBe('invalid_item')
    })
  })

  it('S-25: a hide whose ack never landed is resent after a restart, and converges', async () => {
    await deletedBeforeMount('x')
    clerum.chat.ackTombstones.mockRejectedValueOnce(new Error('app quit'))
    const first = renderController(BASE)
    await waitFor(() => expect(clerum.catalogServer.hiddenKeys()).toEqual([`${A}:x`]))
    await settle()
    expect((await tombstoneOf('x'))?.serverHiddenAt).toBeUndefined()
    first.unmount()

    renderController(BASE)
    await waitFor(async () => expect((await tombstoneOf('x'))?.serverHiddenAt).toBeDefined())
    expect(clerum.catalogServer.hideCalls).toHaveLength(2)
    expect(clerum.catalogServer.hiddenKeys()).toEqual([`${A}:x`])
  })

  it('S-162: a hide over the hidden limit is settled, never resent, and the chat stays out here', async () => {
    clerum.catalogServer.setRows([
      dbRow(A, 'x', T),
      dbRow(A, 'y', T - 1000),
      dbRow(A, 'z', T - 2000),
      dbRow(A, 'keep', T - 3000),
    ])
    // Another device already hid z; the user has room for one more.
    await clerum.catalogServer.hideSessions(USER, USER, [{ agent: A, chatId: 'z' }])
    clerum.catalogServer.setHiddenLimit(2)
    for (const chatId of ['x', 'y', 'z']) await deletedBeforeMount(chatId)
    const view = renderController(BASE)

    await waitFor(async () => expect((await tombstoneOf('z'))?.serverHiddenAt).toBeDefined())
    await waitFor(async () => {
      for (const chatId of ['x', 'y', 'z']) {
        expect((await tombstoneOf(chatId))?.serverHiddenAt).toEqual(expect.any(String))
      }
      expect((await tombstoneOf('y'))?.serverHideRejected).toBe('hidden_limit')
      expect((await tombstoneOf('x'))?.serverHideRejected).toBeUndefined()
    })
    const sent = clerum.catalogServer.hideCalls.length

    act(() => {
      window.dispatchEvent(new Event('online'))
    })
    await settle(50)
    expect(clerum.catalogServer.hideCalls).toHaveLength(sent)
    await waitFor(() => expect(latestIds(view)).toEqual(['keep']))
  })

  it('1900-R1-L3: a team switch of the same user keeps the 429 window; the hide goes out once it ends', async () => {
    await deletedBeforeMount('x')
    clerum.catalogServer.failNextHides(await hideRateLimited('60'))
    const view = renderController(BASE)
    await waitFor(() => expect(clerum.catalogServer.hideCalls).toHaveLength(1))
    await settle()

    view.rerender({ currentTeamId: 'team-2', chatAuthorityTeamId: 'team-2' })
    await settle(50)
    expect(clerum.catalogServer.hideCalls).toHaveLength(1)
    expect((await tombstoneOf('x'))?.serverHiddenAt).toBeUndefined()

    // Past the window, the next trigger sends it.
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + 61_000)
    act(() => {
      window.dispatchEvent(new Event('online'))
    })
    await waitFor(() => expect(clerum.catalogServer.hiddenKeys()).toEqual([`${A}:x`]))
    expect(clerum.catalogServer.hideCalls).toHaveLength(2)
  })

  it("1900-R1-L3: a user switch drops the previous user's 429 window; the next user's hide goes out at once", async () => {
    await deletedBeforeMount('x')
    clerum.catalogServer.failNextHides(await hideRateLimited('60'))
    const view = renderController(BASE)
    await waitFor(() => expect(clerum.catalogServer.hideCalls).toHaveLength(1))
    await settle()

    const user2: ChatAuthorityScope = { ...USER, userId: 'user-2' }
    clerum.bindIdentity(user2)
    await deletedBeforeMount('y', A, user2)
    view.rerender({ currentUserId: 'user-2' })
    await waitFor(() => expect(clerum.catalogServer.hiddenKeys()).toEqual([`${A}:y`]))
    expect(clerum.catalogServer.hideCalls).toHaveLength(2)
  })
})
