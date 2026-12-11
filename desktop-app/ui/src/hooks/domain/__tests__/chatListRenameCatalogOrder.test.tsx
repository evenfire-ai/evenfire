// @vitest-environment jsdom
/**
 * #1091 A21 — a catalog page requested before a user rename settled must not
 * show the title it carries over the rename, in the sidebar or the Latest
 * list; the catalog never writes titles to disk.
 *
 * The index and rename IPCs run on a real `ChatStore` in a temp dir, so the
 * per-agent `serializeIndex` queue and the index file are the production ones.
 * The "server" is one mutable title in the fake session catalog: a successful
 * PATCH updates it and a catalog page is answered with the title of the moment
 * it was requested, so an old title can only arrive through a page requested
 * earlier.
 *
 * Every test ends with a positive control: a page requested after the rename
 * settled, carrying another device's title, is shown.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, waitFor } from '@testing-library/react'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { ChatStore } from '../../../../../src/chatStore'
import type { CatalogSessionsQuery } from '../../../../../src/types'
import { renderController } from './__fixtures__/controllerHarness'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const AGENT = 'agent-x'
const NOW = Date.parse('2026-09-12T00:00:00.000Z')

type View = ReturnType<typeof renderController>

let clerum: MockClerum
let dir: string
let store: ChatStore
let serverTitle: string
let renameIpcTitles: string[]
let patchTitles: string[]
let agentListVariant: number
/** Per-title hooks into the local rename IPC: wait for a gate, then write or fail. */
let renameIpcBehaviour: Map<string, { gate?: Promise<void>; fail?: boolean }>

function deferred<T = void>() {
  let resolve!: (v: T) => void
  let reject!: (e?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function wireStore(c: MockClerum, s: ChatStore) {
  c.chat.getIndex.mockImplementation((agentRef: string) => s.getIndex(agentRef))
  c.chat.create.mockImplementation((agentRef: string, id: string) => s.createChat(agentRef, id))
  c.chat.rename.mockImplementation(async (agentRef: string, id: string, title: string) => {
    renameIpcTitles.push(title)
    const behaviour = renameIpcBehaviour.get(title)
    if (behaviour?.fail) {
      if (behaviour.gate) await behaviour.gate
      throw new Error('local rename failed')
    }
    // Main enqueues the write at once (serializeIndex FIFO); only the reply to
    // the renderer waits, as IPC latency does.
    const write = s.renameChat(agentRef, id, title)
    if (behaviour?.gate) await behaviour.gate
    return write
  })
  // The catalog holds the server title of the moment a page is requested.
  c.catalog.listSessions.mockImplementation((query: CatalogSessionsQuery = {}) => {
    c.catalogServer.setRows([dbRow(AGENT, 'c1', NOW, { title: serverTitle })])
    return c.catalogServer.listSessions(query)
  })
}

/** Holds the catalog's answers; each held page is answered as it was requested. */
function holdCatalog() {
  clerum.catalogServer.holdCalls(true)
  const sent = clerum.catalogServer.calls.length
  return {
    requested: () => clerum.catalogServer.calls.length > sent,
    release: () => {
      clerum.catalogServer.holdCalls(false)
      for (const call of clerum.catalogServer.pending()) call.releaseAsSent()
    },
  }
}

/** The PATCH answers when `gate` opens; a success updates the server title. */
function gatePatch(gate: Promise<void>) {
  clerum.rpc.renameSession.mockImplementation(
    async (_h: string, _a: string, _c: string, title: string) => {
      patchTitles.push(title)
      await gate
      serverTitle = title
      return { title }
    }
  )
}

async function diskTitleAfterRestart(): Promise<string | undefined> {
  // A new ChatStore on the same directory is an app restart.
  const restarted = new ChatStore(dir)
  return (await restarted.getIndex(AGENT)).chats.find(c => c.id === 'c1')?.title
}

function sidebarTitle(view: View): string | undefined {
  return view.result.current.chatList.find(c => c.id === 'c1')?.title
}

function latestTitle(view: View): string | undefined {
  return (view.result.current.latestChatSessions as Array<{ id: string; title: string }>).find(
    c => c.id === 'c1'
  )?.title
}

/** A change of the access list forces a head of every mounted feed. */
async function pollCatalog(view: View) {
  agentListVariant += 1
  const agentNames = [AGENT, ...Array.from({ length: agentListVariant }, (_, i) => `agent-y${i}`)]
  await act(async () => {
    view.rerender({ agentNames })
  })
}

/** Lets every answered catalog page publish. */
async function settlePages() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 20))
  })
}

/** Positive control: another device's rename, requested after settle, is shown. */
async function expectFreshPageAccepted(view: View) {
  serverTitle = 'other-device'
  await pollCatalog(view)
  await waitFor(() => expect(latestTitle(view)).toBe('other-device'))
  await waitFor(() => expect(sidebarTitle(view)).toBe('other-device'))
}

async function mountWithOldTitle(): Promise<View> {
  const view = renderController({ selectedAgent: AGENT, agentNames: [AGENT] })
  await waitFor(() => expect(sidebarTitle(view)).toBe('old'))
  await waitFor(() => expect(latestTitle(view)).toBe('old'))
  return view
}

beforeEach(async () => {
  clerum = installMockClerum()
  dir = mkdtempSync(join(tmpdir(), 'chat-rename-catalog-order-'))
  store = new ChatStore(dir)
  await store.createChat(AGENT, 'c1')
  await store.renameChat(AGENT, 'c1', 'old')
  serverTitle = 'old'
  renameIpcTitles = []
  patchTitles = []
  renameIpcBehaviour = new Map()
  agentListVariant = 0
  gatePatch(Promise.resolve())
  wireStore(clerum, store)
})

afterEach(async () => {
  cleanup()
  vi.restoreAllMocks()
  uninstallMockClerum()
})

describe('a page requested before the rename and delivered after it settled', () => {
  async function renameWhilePageInFlight(): Promise<View> {
    const view = await mountWithOldTitle()
    const page = holdCatalog()
    await pollCatalog(view)
    await waitFor(() => expect(page.requested()).toBe(true))

    await act(async () => {
      await view.result.current.handleRenameChatForAgent(AGENT, 'c1', 'new')
    })
    expect(renameIpcTitles).toEqual(['new'])
    expect(patchTitles).toEqual(['new'])
    expect(serverTitle).toBe('new')
    expect(await diskTitleAfterRestart()).toBe('new')

    await act(async () => {
      page.release()
    })
    // Witness: the old page carried the old title and was published.
    expect(clerum.catalogServer.pending()).toHaveLength(0)
    await settlePages()
    return view
  }

  it('T1: keeps the renamed title on disk', async () => {
    const view = await renameWhilePageInFlight()
    expect(await diskTitleAfterRestart()).toBe('new')
    await expectFreshPageAccepted(view)
  })

  it('T7: keeps the renamed title in the sidebar and the Latest list', async () => {
    const view = await renameWhilePageInFlight()
    await waitFor(() => expect(latestTitle(view)).toBeDefined())
    expect(sidebarTitle(view)).toBe('new')
    expect(latestTitle(view)).toBe('new')
    await expectFreshPageAccepted(view)
  })
})

describe('a page processed while the local rename write is in flight', () => {
  async function renameDuringLocalWrite(patch: 'ok' | 'fail'): Promise<View> {
    const localReply = deferred()
    renameIpcBehaviour.set('new', { gate: localReply.promise })
    if (patch === 'fail') {
      clerum.rpc.renameSession.mockImplementation(async (_h, _a, _c, title: string) => {
        patchTitles.push(title)
        throw new Error('fetch failed')
      })
    }
    const view = await mountWithOldTitle()
    const page = holdCatalog()
    await pollCatalog(view)
    await waitFor(() => expect(page.requested()).toBe(true))

    let renaming: Promise<void> | undefined
    await act(async () => {
      renaming = view.result.current.handleRenameChatForAgent(AGENT, 'c1', 'new')
    })
    // Witness: the local write is queued in main and the PATCH waits for it.
    await waitFor(() => expect(renameIpcTitles).toEqual(['new']))
    expect(patchTitles).toEqual([])

    await act(async () => {
      page.release()
    })
    await settlePages()

    await act(async () => {
      localReply.resolve()
      await renaming
    })
    expect(patchTitles).toEqual(['new'])
    return view
  }

  it('T3: PATCH succeeds — disk and sidebar keep the rename', async () => {
    const view = await renameDuringLocalWrite('ok')
    expect(serverTitle).toBe('new')
    expect(sidebarTitle(view)).toBe('new')
    expect(await diskTitleAfterRestart()).toBe('new')
    await expectFreshPageAccepted(view)
  })

  it('T4: PATCH fails — an offline restart still shows the rename', async () => {
    const view = await renameDuringLocalWrite('fail')
    expect(serverTitle).toBe('old')
    expect(sidebarTitle(view)).toBe('new')
    expect(await diskTitleAfterRestart()).toBe('new')

    view.unmount()
    cleanup()
    uninstallMockClerum()
    clerum = installMockClerum()
    wireStore(clerum, new ChatStore(dir))
    clerum.catalog.listSessions.mockRejectedValue(new Error('fetch failed'))
    const after = renderController({ selectedAgent: AGENT, agentNames: [AGENT] })
    await waitFor(() => expect(clerum.chat.getIndex).toHaveBeenCalled())
    await waitFor(() => expect(sidebarTitle(after)).toBeDefined())
    expect(sidebarTitle(after)).toBe('new')
  })
})

describe('a page requested while the PATCH is pending', () => {
  it.each(['before', 'after'] as const)(
    'T5: delivered %s the 200 — not written over the rename',
    async order => {
      const view = await mountWithOldTitle()

      const patch = deferred()
      gatePatch(patch.promise)
      let renaming: Promise<void> | undefined
      await act(async () => {
        renaming = view.result.current.handleRenameChatForAgent(AGENT, 'c1', 'new')
      })
      await waitFor(() => expect(patchTitles).toEqual(['new']))

      const page = holdCatalog()
      await pollCatalog(view)
      // Witness: the page was requested while the PATCH was pending.
      await waitFor(() => expect(page.requested()).toBe(true))
      expect(serverTitle).toBe('old')

      const deliverPage = async () => {
        await act(async () => {
          page.release()
        })
        await settlePages()
      }
      const answerPatch = async () => {
        await act(async () => {
          patch.resolve()
          await renaming
        })
        expect(serverTitle).toBe('new')
      }
      if (order === 'before') {
        await deliverPage()
        await answerPatch()
      } else {
        await answerPatch()
        await deliverPage()
      }

      expect(latestTitle(view)).toBe('new')
      expect(sidebarTitle(view)).toBe('new')
      expect(await diskTitleAfterRestart()).toBe('new')
      await expectFreshPageAccepted(view)
    }
  )
})

describe('re-renames', () => {
  it('T6a: a superseded rename never sends its PATCH', async () => {
    const view = await mountWithOldTitle()
    const firstReply = deferred()
    renameIpcBehaviour.set('first', { gate: firstReply.promise })

    let first: Promise<void> | undefined
    await act(async () => {
      first = view.result.current.handleRenameChatForAgent(AGENT, 'c1', 'first')
    })
    await waitFor(() => expect(renameIpcTitles).toEqual(['first']))
    await act(async () => {
      await view.result.current.handleRenameChatForAgent(AGENT, 'c1', 'second')
    })
    expect(patchTitles).toEqual(['second'])

    await act(async () => {
      firstReply.resolve()
      await first
    })
    // Witness: the first rename's local write completed (FIFO order on disk).
    expect(renameIpcTitles).toEqual(['first', 'second'])
    expect(patchTitles).toEqual(['second'])
    expect(serverTitle).toBe('second')
    expect(await diskTitleAfterRestart()).toBe('second')
    await expectFreshPageAccepted(view)
  })

  it('T6b: a failed local write hands the key back to the pending rename it replaced', async () => {
    const view = await mountWithOldTitle()
    const firstPatch = deferred()
    gatePatch(firstPatch.promise)
    let first: Promise<void> | undefined
    await act(async () => {
      first = view.result.current.handleRenameChatForAgent(AGENT, 'c1', 'first')
    })
    await waitFor(() => expect(patchTitles).toEqual(['first']))

    renameIpcBehaviour.set('second', { fail: true })
    let secondError: unknown
    await act(async () => {
      await view.result.current
        .handleRenameChatForAgent(AGENT, 'c1', 'second')
        .catch(error => (secondError = error))
    })
    expect(secondError).toBeInstanceOf(Error)
    expect(renameIpcTitles).toEqual(['first', 'second'])

    // The first PATCH is still pending: a page requested now carries the old
    // server title and must still be refused.
    const sent = clerum.catalogServer.calls.length
    await pollCatalog(view)
    await waitFor(() => expect(clerum.catalogServer.calls.length).toBeGreaterThan(sent))
    await settlePages()
    expect(serverTitle).toBe('old')
    expect(latestTitle(view)).toBe('first')
    expect(await diskTitleAfterRestart()).toBe('first')

    await act(async () => {
      firstPatch.resolve()
      await first
    })
    expect(serverTitle).toBe('first')
    expect(patchTitles).toEqual(['first'])
    await expectFreshPageAccepted(view)
  })

  it('T6c: a failed local write after the replaced rename settled leaves no pending rename', async () => {
    const view = await mountWithOldTitle()
    const firstPatch = deferred()
    gatePatch(firstPatch.promise)
    let first: Promise<void> | undefined
    await act(async () => {
      first = view.result.current.handleRenameChatForAgent(AGENT, 'c1', 'first')
    })
    await waitFor(() => expect(patchTitles).toEqual(['first']))

    const secondReply = deferred()
    renameIpcBehaviour.set('second', { gate: secondReply.promise, fail: true })
    let second: Promise<void> | undefined
    await act(async () => {
      second = view.result.current.handleRenameChatForAgent(AGENT, 'c1', 'second')
    })
    await waitFor(() => expect(renameIpcTitles).toEqual(['first', 'second']))

    // The first rename's 200 lands while the second waits for its local write.
    await act(async () => {
      firstPatch.resolve()
      await first
    })
    expect(serverTitle).toBe('first')

    let secondError: unknown
    await act(async () => {
      secondReply.resolve()
      await second?.catch(error => (secondError = error))
    })
    expect(secondError).toBeInstanceOf(Error)
    expect(patchTitles).toEqual(['first'])
    expect(await diskTitleAfterRestart()).toBe('first')

    // Nothing is pending any more, so a later server title is accepted.
    await expectFreshPageAccepted(view)
  })

  it('T6d: two overlapping failed local writes leave no stuck pending rename', async () => {
    const view = await mountWithOldTitle()
    const firstPatch = deferred()
    gatePatch(firstPatch.promise)
    let first: Promise<void> | undefined
    await act(async () => {
      first = view.result.current.handleRenameChatForAgent(AGENT, 'c1', 'first')
    })
    await waitFor(() => expect(patchTitles).toEqual(['first']))

    const secondReply = deferred()
    const thirdReply = deferred()
    renameIpcBehaviour.set('second', { gate: secondReply.promise, fail: true })
    renameIpcBehaviour.set('third', { gate: thirdReply.promise, fail: true })
    let second: Promise<void> | undefined
    let third: Promise<void> | undefined
    await act(async () => {
      second = view.result.current.handleRenameChatForAgent(AGENT, 'c1', 'second')
    })
    await waitFor(() => expect(renameIpcTitles).toEqual(['first', 'second']))
    await act(async () => {
      third = view.result.current.handleRenameChatForAgent(AGENT, 'c1', 'third')
    })
    await waitFor(() => expect(renameIpcTitles).toEqual(['first', 'second', 'third']))

    // The superseded second write fails first, then the current third one.
    const errors: unknown[] = []
    await act(async () => {
      secondReply.resolve()
      await second?.catch(error => errors.push(error))
    })
    await act(async () => {
      thirdReply.resolve()
      await third?.catch(error => errors.push(error))
    })
    expect(errors).toHaveLength(2)

    await act(async () => {
      firstPatch.resolve()
      await first
    })
    // Witness: only the first rename reached the server.
    expect(patchTitles).toEqual(['first'])
    expect(serverTitle).toBe('first')
    expect(await diskTitleAfterRestart()).toBe('first')

    // No failed rename is left pending, so a later server title is accepted.
    await expectFreshPageAccepted(view)
  })
})
