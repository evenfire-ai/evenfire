// @vitest-environment jsdom
/**
 * The hide sync's windows and its scope token, over the real chat store
 * (tombstones, acknowledgements) and the fake session catalog behind
 * `catalog:hideSessions` (the contract's response builder, main's identity
 * check). Only the clock and the timers are the test's, so a 5-minute retry
 * or a 1-hour backoff can elapse. Each test asserts what reaches the catalog
 * and what the store holds as acknowledged.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatAuthorityScope, ChatDeleteFence } from '../../../../../src/types'
import { createHiddenSessionsSync } from '../hiddenSessionsSync'
import { hideBadRequest, hideRateLimited, hideServerError } from './__fixtures__/fakeCatalogServer'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

const A = 'agent-a'
const USER_A: ChatAuthorityScope = {
  environmentKey: 'env-test',
  userId: 'user-a',
  teamId: 'team-1',
}
const USER_A_T2: ChatAuthorityScope = { ...USER_A, teamId: 'team-2' }
const USER_B: ChatAuthorityScope = {
  environmentKey: 'env-test',
  userId: 'user-b',
  teamId: 'team-1',
}
const MINUTE = 60_000

let clerum: MockClerum

beforeEach(() => {
  clerum = installMockClerum()
})

afterEach(() => {
  vi.restoreAllMocks()
  uninstallMockClerum()
})

/**
 * A clock and a timer queue the test advances by hand. `wallLagMs` makes the
 * wall clock read that much earlier than a timer's due time when it fires (a
 * timer firing early, or the clock stepping back).
 */
function manualTime(wallLagMs = 0) {
  let now = 1_000_000
  let nextId = 0
  const timers = new Map<number, { at: number; callback: () => void }>()
  return {
    now: () => now,
    setTimer: (callback: () => void, ms: number) => {
      nextId += 1
      timers.set(nextId, { at: now + ms, callback })
      return nextId
    },
    clearTimer: (handle: unknown) => {
      timers.delete(handle as number)
    },
    /** Timers armed and not yet fired. */
    pending: () => timers.size,
    async advance(ms: number) {
      const until = now + ms
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= until)
          .sort((left, right) => left[1].at - right[1].at)[0]
        if (!due) break
        timers.delete(due[0])
        now = due[1].at - wallLagMs
        due[1].callback()
        now = due[1].at
        await flush()
      }
      now = until
      await flush()
    },
  }
}

async function flush() {
  for (let n = 0; n < 20; n += 1) await new Promise(resolve => setTimeout(resolve, 0))
}

/** Deletes `chatId` through the real store, as `chat:delete` does for `scope`. */
async function deleteLocally(scope: ChatAuthorityScope, chatId: string, agent = A) {
  await clerum.chat.create(agent, chatId)
  const fence: ChatDeleteFence = {
    version: 1,
    authorityScope: scope,
    bindingGeneration: 1,
    sessionGeneration: 1,
  }
  await clerum.chat.delete(agent, chatId, fence)
}

async function acked(chatId: string, agent = A) {
  const index = await clerum.readIndex(agent)
  return (index.deletedChatTombstones ?? [])
    .filter(tombstone => tombstone.chatId === chatId)
    .some(tombstone => typeof tombstone.serverHiddenAt === 'string')
}

function syncOver(time: ReturnType<typeof manualTime>) {
  const warn = vi.fn()
  const sync = createHiddenSessionsSync({
    listUnacked: scope => clerum.chat.listUnackedTombstones(scope),
    hide: (scope, items) => clerum.catalog.hideSessions(scope, items),
    ack: (scope, acks) => clerum.chat.ackTombstones(scope, acks),
    warn,
    now: time.now,
    setTimer: time.setTimer,
    clearTimer: time.clearTimer,
  })
  return { sync, warn }
}

async function ackedCount(agent = A) {
  const index = await clerum.readIndex(agent)
  return (index.deletedChatTombstones ?? []).filter(
    tombstone => typeof tombstone.serverHiddenAt === 'string'
  ).length
}

const posts = () => clerum.catalogServer.hideCalls.length

describe('retry timer', () => {
  it('S-24d: a 5xx with no online event is resent by the 5-minute timer', async () => {
    clerum.bindIdentity(USER_A)
    await deleteLocally(USER_A, 'x')
    clerum.catalogServer.failNextHides(await hideServerError(503))
    const time = manualTime()
    const { sync, warn } = syncOver(time)

    sync.enterScope({ generation: 1, scope: USER_A, sameUser: false })
    await flush()
    await vi.waitFor(() => expect(posts()).toBe(1))
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith('[session-catalog] hide sync failed; retrying later', {
        stage: 'hide',
        status: 503,
      })
    )
    expect(await acked('x')).toBe(false)

    await time.advance(5 * MINUTE)
    await vi.waitFor(() => expect(posts()).toBe(2))
    await vi.waitFor(() => expect(clerum.catalogServer.hiddenKeys()).toEqual([`${A}:x`]))
    await vi.waitFor(async () => expect(await acked('x')).toBe(true))
  })
})

describe('windows belong to the user', () => {
  it('S-24e: a 400 backs off 1 min; a delete and online inside it send nothing; user B sends at once', async () => {
    clerum.bindIdentity(USER_A)
    await deleteLocally(USER_A, 'x')
    clerum.catalogServer.failNextHides(await hideBadRequest())
    const time = manualTime()
    const { sync, warn } = syncOver(time)

    sync.enterScope({ generation: 1, scope: USER_A, sameUser: false })
    await flush()
    await vi.waitFor(() => expect(posts()).toBe(1))
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith('[session-catalog] hide batch refused', { status: 400 })
    )

    await deleteLocally(USER_A, 'y')
    sync.trigger() // the delete
    sync.trigger() // `online`
    await time.advance(MINUTE - 1)
    await vi.waitFor(() => expect(posts()).toBe(1))

    await time.advance(1)
    await vi.waitFor(() => expect(posts()).toBe(2))
    await vi.waitFor(() =>
      expect(clerum.catalogServer.hiddenKeys().sort()).toEqual([`${A}:x`, `${A}:y`])
    )

    // A refuses again; user B does not inherit A's backoff.
    await deleteLocally(USER_A, 'z')
    clerum.catalogServer.failNextHides(await hideBadRequest())
    sync.trigger()
    await flush()
    await vi.waitFor(() => expect(posts()).toBe(3))
    clerum.bindIdentity(USER_B)
    await deleteLocally(USER_B, 'b-1')
    sync.enterScope({ generation: 2, scope: USER_B, sameUser: false })
    await flush()
    await vi.waitFor(() => expect(posts()).toBe(4))
    await vi.waitFor(() => expect(clerum.catalogServer.hiddenKeys()).toContain(`${A}:b-1`))
    await vi.waitFor(async () => expect(await acked('b-1')).toBe(true))
  })

  it('a window timer that fires while the wall clock reads 1 ms early still sends the deletions held back', async () => {
    clerum.bindIdentity(USER_A)
    await deleteLocally(USER_A, 'x')
    clerum.catalogServer.failNextHides(await hideRateLimited('30'))
    const time = manualTime(1)
    const { sync } = syncOver(time)

    sync.enterScope({ generation: 1, scope: USER_A, sameUser: false })
    await flush()
    sync.trigger() // inside the window: held back for the timer
    await time.advance(30_000)
    await vi.waitFor(() => expect(posts()).toBe(2))
    await vi.waitFor(async () => expect(await acked('x')).toBe(true))

    // The same for a 400's backoff.
    await deleteLocally(USER_A, 'y')
    clerum.catalogServer.failNextHides(await hideBadRequest())
    sync.trigger()
    await flush()
    sync.trigger()
    await time.advance(60 * MINUTE)
    await vi.waitFor(() => expect(posts()).toBe(4))
    await vi.waitFor(async () => expect(await acked('y')).toBe(true))
  })

  it('S-24b: a 429 waits for its Retry-After; nothing is sent inside the window', async () => {
    clerum.bindIdentity(USER_A)
    await deleteLocally(USER_A, 'x')
    clerum.catalogServer.failNextHides(await hideRateLimited('30'))
    const time = manualTime()
    const { sync } = syncOver(time)

    sync.enterScope({ generation: 1, scope: USER_A, sameUser: false })
    await flush()
    sync.trigger()
    await time.advance(30_000 - 1)
    await vi.waitFor(() => expect(posts()).toBe(1))

    await time.advance(1)
    await vi.waitFor(() => expect(posts()).toBe(2))
    await vi.waitFor(async () => expect(await acked('x')).toBe(true))
  })
})

describe('the scope token (S-98)', () => {
  /** Holds the next hide until the test releases it, then answers as main does. */
  function holdNextHide() {
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const answer = clerum.catalog.hideSessions.getMockImplementation()!
    clerum.catalog.hideSessions.mockImplementationOnce(async (scope, items) => {
      await gate
      return answer(scope, items)
    })
    return () => release()
  }

  it('scope_changed after a user switch stops without backoff, and the dirty pass sends B at once', async () => {
    clerum.bindIdentity(USER_A)
    await deleteLocally(USER_A, 'x')
    const time = manualTime()
    const { sync, warn } = syncOver(time)
    const release = holdNextHide()
    sync.enterScope({ generation: 1, scope: USER_A, sameUser: false })
    await flush()

    // Main switched to B before the batch reached it; the renderer follows.
    clerum.bindIdentity(USER_B)
    await deleteLocally(USER_B, 'b-1')
    sync.enterScope({ generation: 2, scope: USER_B, sameUser: false })
    release()
    await flush()

    await vi.waitFor(() =>
      expect(clerum.catalogServer.hideCalls.map(call => call.scope.userId)).toEqual(['user-b'])
    )
    await vi.waitFor(() => expect(clerum.catalogServer.hiddenKeys()).toEqual([`${A}:b-1`]))
    await vi.waitFor(async () => expect(await acked('b-1')).toBe(true))
    expect(warn).not.toHaveBeenCalled()
  })

  it('scope_changed with the same generation backs off and logs instead of failing silently', async () => {
    clerum.bindIdentity(USER_A)
    await deleteLocally(USER_A, 'x')
    // Main's session is B's while the store and this renderer still hold A.
    const hide = clerum.catalog.hideSessions.mockImplementation((scope, items) =>
      clerum.catalogServer.hideSessions(USER_B, scope, items)
    )
    const time = manualTime()
    const { sync, warn } = syncOver(time)

    sync.enterScope({ generation: 1, scope: USER_A, sameUser: false })
    await flush()
    await vi.waitFor(() => expect(hide).toHaveBeenCalledTimes(1))
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        '[session-catalog] hide batch refused: identity mismatch',
        {}
      )
    )

    sync.trigger()
    await time.advance(MINUTE - 1)
    await vi.waitFor(() => expect(hide).toHaveBeenCalledTimes(1))
    await time.advance(1)
    await vi.waitFor(() => expect(hide).toHaveBeenCalledTimes(2))
  })

  it('a 429 in flight across a team switch of the same user still sets the window', async () => {
    clerum.bindIdentity(USER_A)
    await deleteLocally(USER_A, 'x')
    clerum.catalogServer.failNextHides(await hideRateLimited('30'))
    const time = manualTime()
    const { sync } = syncOver(time)
    const release = holdNextHide()
    sync.enterScope({ generation: 1, scope: USER_A, sameUser: false })
    await flush()

    sync.enterScope({ generation: 2, scope: USER_A_T2, sameUser: true })
    release()
    await flush()
    sync.trigger()
    await time.advance(30_000 - 1)
    await vi.waitFor(() => expect(posts()).toBe(1))

    await time.advance(1)
    await vi.waitFor(() => expect(posts()).toBe(2))
    await vi.waitFor(async () => expect(await acked('x')).toBe(true))
  })

  it("a 429 of user A that lands after the switch to B does not hold B's hides back", async () => {
    clerum.bindIdentity(USER_A)
    await deleteLocally(USER_A, 'x')
    clerum.catalogServer.failNextHides(await hideRateLimited('30'))
    const time = manualTime()
    const { sync } = syncOver(time)
    // A's POST reached the catalog; its answer is still on the way.
    clerum.catalogServer.holdHides(true)
    sync.enterScope({ generation: 1, scope: USER_A, sameUser: false })
    await flush()
    await vi.waitFor(() => expect(clerum.catalogServer.pendingHides()).toHaveLength(1))

    clerum.bindIdentity(USER_B)
    await deleteLocally(USER_B, 'b-1')
    sync.enterScope({ generation: 2, scope: USER_B, sameUser: false })
    clerum.catalogServer.holdHides(false)
    for (const call of clerum.catalogServer.pendingHides()) call.release()
    await flush()

    await vi.waitFor(() =>
      expect(clerum.catalogServer.hideCalls.map(call => call.scope.userId)).toEqual([
        'user-a',
        'user-b',
      ])
    )
    await vi.waitFor(() => expect(clerum.catalogServer.hiddenKeys()).toEqual([`${A}:b-1`]))
    await vi.waitFor(async () => expect(await acked('b-1')).toBe(true))
  })

  it('S-23: an answer that lands after logout is not acknowledged; the next login resends', async () => {
    clerum.bindIdentity(USER_A)
    await deleteLocally(USER_A, 'x')
    const time = manualTime()
    const { sync } = syncOver(time)
    const release = holdNextHide()
    sync.enterScope({ generation: 1, scope: USER_A, sameUser: false })
    await flush()

    sync.leaveScope()
    release()
    await flush()
    await vi.waitFor(() => expect(clerum.catalogServer.hiddenKeys()).toEqual([`${A}:x`]))
    expect(await acked('x')).toBe(false)

    sync.enterScope({ generation: 2, scope: USER_A, sameUser: false })
    await flush()
    await vi.waitFor(() => expect(posts()).toBe(2))
    await vi.waitFor(async () => expect(await acked('x')).toBe(true))
  })
})

describe('migration', () => {
  it('sends a backlog in batches of 100 one second apart, and stops at a scope change', async () => {
    clerum.bindIdentity(USER_A)
    for (let n = 0; n < 150; n += 1) await deleteLocally(USER_A, `c-${n}`)
    const time = manualTime()
    const { sync } = syncOver(time)

    sync.enterScope({ generation: 1, scope: USER_A, sameUser: false })
    await flush()
    await vi.waitFor(() =>
      expect(clerum.catalogServer.hideCalls.map(call => call.items.length)).toEqual([100])
    )
    // The first batch is acknowledged and the pass waits in the pause between
    // batches when the scope changes.
    await vi.waitFor(async () => expect(await ackedCount()).toBe(100))
    await vi.waitFor(() => expect(time.pending()).toBe(1))

    sync.leaveScope()
    await time.advance(1_000)
    await vi.waitFor(() => expect(posts()).toBe(1))

    sync.enterScope({ generation: 2, scope: USER_A, sameUser: false })
    await flush()
    await vi.waitFor(() =>
      expect(clerum.catalogServer.hideCalls.map(call => call.items.length)).toEqual([100, 50])
    )
    await vi.waitFor(() => expect(clerum.catalogServer.hiddenKeys()).toHaveLength(150))
  })

  it('1900-R1-L5: hides over the hidden limit are reported once their batch is acknowledged, even when a later batch fails', async () => {
    clerum.bindIdentity(USER_A)
    for (let n = 0; n < 150; n += 1) await deleteLocally(USER_A, `c-${n}`)
    clerum.catalogServer.setHiddenLimit(90)
    const time = manualTime()
    const { sync, warn } = syncOver(time)
    const limitWarnings = () =>
      warn.mock.calls.filter(
        ([message]) => message === '[session-catalog] hides over the hidden limit'
      )

    sync.enterScope({ generation: 1, scope: USER_A, sameUser: false })
    await flush()
    // The first batch hides 90 and settles 10 over the limit; the second fails.
    await vi.waitFor(async () => expect(await ackedCount()).toBe(100))
    await vi.waitFor(() => expect(time.pending()).toBe(1))
    clerum.catalogServer.failNextHides(await hideServerError(503))
    await time.advance(1_000)
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith('[session-catalog] hide sync failed; retrying later', {
        stage: 'hide',
        status: 503,
      })
    )

    expect(clerum.catalogServer.hideCalls.map(call => call.items.length)).toEqual([100, 50])
    expect(limitWarnings()).toEqual([
      ['[session-catalog] hides over the hidden limit', { count: 10 }],
    ])
  })
})
