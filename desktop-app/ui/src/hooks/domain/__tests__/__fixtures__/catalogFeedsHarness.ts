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
  CatalogFeedsDeps,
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
  /** Every engine read of a local index waits for this before it samples the disk. */
  readGate?: (agent: string) => Promise<void>
  /** Every engine read of a local index answers through this, after it sampled the disk. */
  readDeliver?: (agent: string, read: Promise<CatalogLocalIndex>) => Promise<CatalogLocalIndex>
  /** Called with every page the engine publishes, after the harness records it. */
  onPublish?: (publication: CatalogPublication) => void
  /** The engine's clock and timers; the real ones (or vitest's fakes) by default. */
  clock?: Pick<CatalogFeedsDeps, 'now' | 'setTimer' | 'clearTimer'>
  /** Main's answer to a mark; the real store writes it unless it rejects first. */
  markFails?: () => boolean
  /** The dependency throws before returning a promise (a broken bridge). */
  markThrowsAtOnce?: boolean
  /** The controller's renames, as the engine's reads ask for them. */
  pendingRename?: CatalogFeedsDeps['pendingRename']
  settledRename?: CatalogFeedsDeps['settledRename']
}

/** How a write of the unread flag settles, as main answers it. */
export type UnreadWriteOutcome = 'ok' | 'before-write' | 'after-write'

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
  let holdIndexesAfterRead = false
  const heldIndexReads: Array<() => void> = []
  /** Agents whose local index the engine asked for, in order. */
  const indexReads: string[] = []
  let holdUnreadWrites = false
  const heldUnreadWrites: Array<() => void> = []
  // Main runs the index writes of an agent one after another, in arrival order.
  const writeQueues = new Map<string, Promise<void>>()
  let failTombstones = 0
  const publications: CatalogPublication[] = []
  /** How many times the engine told its consumer to re-read. */
  const changes = { count: 0 }
  const facadeSettled: Array<{ key: CatalogFeedKey; facade: CatalogFacadeIntent }> = []
  const headFailures: Array<{ key: CatalogFeedKey; error: unknown }> = []
  /** How many catalog requests had left when the snapshot floor was raised. */
  const floorRaisedAfter: number[] = []

  /** Every mark the engine sent to main, batch by batch. */
  const marks: Array<{
    scope: ChatAuthorityScope
    marks: Array<{ agent: string; chatId: string }>
  }> = []
  const feeds: CatalogFeeds = createCatalogFeeds({
    listCatalogSessions: listCatalogSessionsPage,
    markServerAcknowledged: (scope, batch) => {
      marks.push({ scope, marks: batch })
      if (options.markThrowsAtOnce) throw new Error('bridge is broken')
      if (options.markFails?.()) return Promise.reject(new Error('IPC failed'))
      return track(store.markServerAcknowledged(scope, batch))
    },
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
      indexReads.push(agent)
      const gate = options.readGate
      const deliver = options.readDeliver
      if (gate && deliver)
        return deliver(
          agent,
          gate(agent).then(() => track(readIndex(agent)))
        )
      if (gate) return gate(agent).then(() => track(readIndex(agent)))
      if (holdIndexesAfterRead) {
        const sampled = track(readIndex(agent))
        return new Promise((resolve, reject) =>
          heldIndexReads.push(() => {
            sampled.then(resolve, reject)
          })
        )
      }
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
    pendingRename: options.pendingRename ?? (() => null),
    settledRename: options.settledRename ?? (() => null),
    placeholderFor: chatId => `Chat ${chatId}`,
    raiseSnapshotFloor: () => {
      floorRaisedAfter.push(server.calls.length)
    },
    onPublish: publication => {
      publications.push(publication)
      options.onPublish?.(publication)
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
    now: options.clock?.now ?? (() => Date.now()),
    setTimer: options.clock?.setTimer ?? ((callback, ms) => setTimeout(callback, ms)),
    clearTimer:
      options.clock?.clearTimer ??
      (handle => clearTimeout(handle as ReturnType<typeof setTimeout>)),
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

  /**
   * The IPC write of the unread flag: the real store writes the index, queued
   * per agent as main does. `before-write` is a store main could not reach (no
   * binding); `after-write` is a reply lost after the index was saved.
   */
  const unreadWrite = (
    kind: 'mark' | 'clear',
    agent: string,
    chatId: string,
    outcome: UnreadWriteOutcome = 'ok',
    /** When main gets to the write; it still waits for the agent's earlier writes. */
    scheduled: Promise<unknown> = Promise.resolve()
  ): Promise<void> => {
    const gate = new Promise<void>(resolve => {
      if (holdUnreadWrites) heldUnreadWrites.push(resolve)
      else resolve()
    }).then(() => scheduled)
    if (outcome === 'before-write') {
      return gate.then(() => {
        throw new Error('Not authenticated')
      })
    }
    const previous = writeQueues.get(agent) ?? Promise.resolve()
    const run = Promise.all([previous, gate]).then(async () => {
      await track(
        kind === 'mark'
          ? store.markUnreadTerminal(agent, chatId)
          : store.clearUnreadTerminal(agent, chatId)
      )
      if (outcome === 'after-write') throw new Error('IPC reply lost')
    })
    writeQueues.set(
      agent,
      run.catch(() => undefined)
    )
    return run
  }

  /** The unread flag of a chat on disk. */
  const diskUnread = async (agent: string, chatId: string) =>
    (await store.getIndex(agent)).chats.find(chat => chat.id === chatId)?.unreadTerminal === true

  /** The unread flag a feed shows for a chat, or `undefined` when it does not list it. */
  const shownUnread = (key: CatalogFeedKey, agent: string, chatId: string) =>
    feeds.visibleRows(key).find(row => row.agent === agent && row.chatId === chatId)?.unreadTerminal

  /** Waits for the real disk I/O the harness tracks, without moving timers. */
  const io = async () => {
    for (let round = 0; round < 50; round += 1) {
      await new Promise(resolve => setImmediate(resolve))
      if (pendingIo.size === 0) return
      await Promise.allSettled([...pendingIo])
    }
    throw new Error('harness: disk I/O did not settle')
  }

  return {
    feeds,
    server,
    io,
    /** Counts a promise of real disk I/O so `io()` and `settle()` wait for it. */
    track,
    readIndex,
    store,
    authority,
    publications,
    marks,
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
    /** Reads sample the disk at once but answer only on `releaseIndexes`. */
    holdIndexesAfterRead: (value: boolean) => {
      holdIndexesAfterRead = value
    },
    releaseIndexes: () => {
      for (const release of heldIndexReads.splice(0)) release()
    },
    indexReads,
    unreadWrite,
    /** Writes wait until `releaseUnreadWrites`; main still applies them in arrival order. */
    holdUnreadWrites: (value: boolean) => {
      holdUnreadWrites = value
    },
    releaseUnreadWrites: () => {
      for (const release of heldUnreadWrites.splice(0)) release()
    },
    diskUnread,
    shownUnread,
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
      feeds.enterScope({ generation, scope: 'scope-a', sameUser: true, authorityScope: SCOPE })
      await settle()
    },
  }
}

export type FeedsHarness = Awaited<ReturnType<typeof createFeedsHarness>>
