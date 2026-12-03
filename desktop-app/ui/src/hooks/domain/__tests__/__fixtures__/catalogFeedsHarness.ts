import { inject, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { ChatStore } from '../../../../../../src/chatStore'
import type { ChatAuthorityScope } from '../../../../../../src/types'
import { listCatalogSessionsPage } from '../../../useChatStore'
import { type CatalogFeeds, createCatalogFeeds } from '../../catalogFeeds'
import type {
  CatalogFacadeIntent,
  CatalogFeedKey,
  CatalogLocalIndex,
  CatalogPublication,
} from '../../catalogFeeds.types'
import { deletedChatIdsForScope } from '../../useChatListController'
import { type FakeCatalogServer, createFakeCatalogServer } from './fakeCatalogServer'
import type {} from './mockClerumStoreRoot'

export const SCOPE: ChatAuthorityScope = {
  environmentKey: 'env-test',
  userId: 'user-test',
  teamId: 'team-a',
}

interface TombstoneCall {
  release: () => void
  fail: () => void
  settled: boolean
}

export interface FeedsHarnessOptions {
  agents: string[]
  /** Writes the local store through its real API before the feeds start. */
  local?: (store: ChatStore) => Promise<void>
}

/**
 * The feeds engine over its real seams: catalog pages through
 * `listCatalogSessionsPage` into a fake catalog server, tombstones and local
 * indexes read from a real `ChatStore` on a temp dir. Host authority, the
 * clock and the timers are the test's.
 */
export async function createFeedsHarness(options: FeedsHarnessOptions) {
  const server: FakeCatalogServer = createFakeCatalogServer()
  vi.stubGlobal('window', { clerum: { catalog: { listSessions: server.listSessions } } })

  const storeDir = mkdtempSync(join(inject('mockClerumStoreRoot'), 'feeds-'))
  const store = new ChatStore(storeDir)
  store.setAuthorityScope(SCOPE)
  await options.local?.(store)

  // Reads go to the real store on disk; `settle` waits for them, since fake
  // timers do not advance file I/O.
  const pendingIo = new Set<Promise<unknown>>()
  const track = <T>(promise: Promise<T>): Promise<T> => {
    pendingIo.add(promise)
    void promise.then(
      () => pendingIo.delete(promise),
      () => pendingIo.delete(promise)
    )
    return promise
  }
  const readIndex = async (agent: string): Promise<CatalogLocalIndex> => {
    const index = await store.getIndex(agent)
    return { entries: index.chats, deletedChatIds: deletedChatIdsForScope(index, SCOPE) }
  }

  const authority = {
    agentNames: [...options.agents],
    blocked: new Set<string>(),
    epochs: new Map<string, number>(),
    deleted: new Set<string>(),
    activeKey: null as string | null,
  }
  const tombstoneCalls: TombstoneCall[] = []
  let holdTombstones = false
  let holdIndexes = false
  const heldIndexReads: Array<() => void> = []
  let failTombstones = 0
  const publications: CatalogPublication[] = []
  /** How many times the engine told its consumer to re-read. */
  const changes = { count: 0 }
  const facadeSettled: Array<{ key: CatalogFeedKey; facade: CatalogFacadeIntent }> = []
  const headFailures: Array<{ key: CatalogFeedKey; error: unknown }> = []
  /** How many catalog requests had left when the snapshot floor was raised. */
  const floorRaisedAfter: number[] = []

  const feeds: CatalogFeeds = createCatalogFeeds({
    listCatalogSessions: listCatalogSessionsPage,
    listTombstones: () =>
      new Promise((resolve, reject) => {
        const failing = failTombstones > 0
        if (failing) failTombstones -= 1
        const call: TombstoneCall = {
          settled: false,
          release: () => {
            if (call.settled) return
            call.settled = true
            if (failing) reject(new Error('index read failed'))
            else track(store.listTombstones()).then(resolve, reject)
          },
          fail: () => {
            if (call.settled) return
            call.settled = true
            reject(new Error('index read failed'))
          },
        }
        tombstoneCalls.push(call)
        if (!holdTombstones) call.release()
      }),
    readLocalIndex: agent => {
      if (!holdIndexes) return track(readIndex(agent))
      return new Promise((resolve, reject) =>
        heldIndexReads.push(() => track(readIndex(agent)).then(resolve, reject))
      )
    },
    getAgentNames: () => authority.agentNames,
    isHostAccessBlocked: agent => authority.blocked.has(agent),
    getHostAuthorityEpoch: agent => authority.epochs.get(agent) ?? 0,
    isDeletedLocally: (agent, chatId) => authority.deleted.has(`${agent}:${chatId}`),
    getActiveChatKey: () => authority.activeKey,
    renameState: () => 'none',
    placeholderFor: chatId => `Chat ${chatId}`,
    raiseSnapshotFloor: () => {
      floorRaisedAfter.push(server.calls.length)
    },
    onPublish: publication => {
      publications.push(publication)
    },
    onFacadeSettled: (key, facade) => {
      facadeSettled.push({ key, facade })
    },
    onHeadFailure: (key, error) => {
      headFailures.push({ key, error })
    },
    onChange: () => {
      changes.count += 1
    },
    now: () => Date.now(),
    setTimer: (callback, ms) => setTimeout(callback, ms),
    clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
  })

  /** Runs every promise and every timer due within `ms` of fake time. */
  const settle = async (ms = 0) => {
    await vi.advanceTimersByTimeAsync(ms)
    for (let round = 0; round < 10 && pendingIo.size > 0; round += 1) {
      await Promise.allSettled([...pendingIo])
      await vi.advanceTimersByTimeAsync(0)
    }
  }

  const visibleKeys = (key: CatalogFeedKey) =>
    feeds.visibleRows(key).map(row => `${row.agent}:${row.chatId}`)

  /** Catalog requests a feed sent, in order: `head` has no cursor. */
  const requests = (agent?: string) =>
    server.calls
      .filter(call => (call.query.agent ?? undefined) === agent)
      .map(call => (call.query.cursor ? 'tail' : 'head'))

  return {
    feeds,
    server,
    store,
    authority,
    publications,
    changes,
    facadeSettled,
    headFailures,
    floorRaisedAfter,
    tombstoneCalls,
    holdTombstones: (value: boolean) => {
      holdTombstones = value
    },
    holdIndexes: (value: boolean) => {
      holdIndexes = value
    },
    releaseIndexes: () => {
      for (const release of heldIndexReads.splice(0)) release()
    },
    /** The agent's folder in the real store, to damage its index on disk. */
    agentDir: (agent: string) => join(storeDir, agent),
    failTombstones: (times: number) => {
      failTombstones = times
    },
    settle,
    visibleKeys,
    requests,
    /** Enter the first scope with menu data loaded and the given feeds mounted. */
    start: async (mounted: CatalogFeedKey[], generation = 1) => {
      for (const key of mounted) feeds.mountFeed(key)
      feeds.setLoadMenuData(true)
      feeds.enterScope({ generation, scope: 'scope-a', sameUser: true })
      await settle()
    },
  }
}

export type FeedsHarness = Awaited<ReturnType<typeof createFeedsHarness>>
