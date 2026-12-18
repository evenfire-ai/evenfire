import { afterEach, describe, expect, it, vi } from 'vitest'
import type fc from 'fast-check'
import {
  AccessList,
  FailIndexRead,
  Hydrate,
  IndexRead,
  type Init,
  Rename,
  Settle,
  type World,
  checkAtRest,
  createWorld,
  drain,
  step,
} from './__fixtures__/titlesModel'

/** Rest of the scheduler without waiting for the model's ops (one of them is parked). */
async function quiesce(w: World) {
  for (let i = 0; i < 2000; i += 1) {
    await w.h.io()
    if (w.s.count() === 0) {
      await w.h.io()
      if (w.s.count() === 0) return
    }
    await step(w)
  }
}

/**
 * Scheduler with a hold: tasks whose label matches `hold.re` stay out of the
 * queue (and of `count()`) until `hold.release()`; the model's drain cannot see
 * them, as a reply main has not sent yet.
 */
const hold: { re: RegExp | null; parked: Array<() => void>; release: () => void } = {
  re: null,
  parked: [],
  release() {
    hold.re = null
    for (const run of hold.parked.splice(0)) run()
  },
}

/**
 * Adversarial replays against the title model world (same scheduler as the
 * counterexamples file). Since the index mask follows the access list and an
 * issue order, r3-1, r3-1b and r3-4 hold, and
 * r3-3 checks the narrowed N-1 masks.
 */
function replayScheduler(script: RegExp[] = []): fc.Scheduler {
  const queue: Array<{ label: string; release: () => void }> = []
  const pending = [...script]
  const scheduler = {
    schedule<T>(promise: Promise<T>, label = '') {
      return new Promise<T>((resolve, reject) => {
        const task = { label, release: () => promise.then(resolve, reject) }
        if (hold.re?.test(label)) hold.parked.push(() => queue.push(task))
        else queue.push(task)
      })
    },
    count: () => queue.length,
    async waitOne() {
      let index = 0
      if (pending.length > 0) {
        const found = queue.findIndex(task => pending[0]!.test(task.label))
        if (found >= 0) {
          index = found
          pending.shift()
        }
      }
      queue.splice(index, 1)[0]?.release()
      await new Promise(resolve => setImmediate(resolve))
    },
  }
  return scheduler as unknown as fc.Scheduler
}

const UNTITLED: Init = {
  k1Server: null,
  k2Server: null,
  k1Index: null,
  k2Index: null,
  lag: false,
  recentLocalActivity: false,
}

let world: World | null = null
afterEach(() => {
  world?.h.feeds.dispose()
  world = null
  vi.unstubAllGlobals()
})

async function replay(
  init: Init,
  commands: Array<{ run: (m: World, r: World) => Promise<void> }>,
  script: RegExp[] = []
) {
  world = await createWorld(replayScheduler(script), init)
  for (const command of commands) await command.run(world, world)
  await drain(world)
  return world
}

const titleIn = (w: World, feed: 'all' | 'agent:a', chatId: string) =>
  w.h.feeds.visibleRows(feed).find(row => row.chatId === chatId)

describe('index mask replays (model world)', () => {
  /**
   * r3-1: the chat's local title is cleared when its agent leaves the access
   * list, but the index sample was not. A rename and its rollback run with the
   * agent in the list (the local title holds the rollback; no CE8 taint). An
   * index read lands between the rename's disk write and the rollback's, so the
   * index mask samples the refused title; the local title hides it. The agent
   * leaves (the local title goes, the sample stays) and comes back, and its
   * re-read fails. With no server title, the row falls back to the stale
   * sample and shows the refused title.
   */
  it('r3-1: V13 cleared on E-AN uncovers a stale index sample with the refused title (N-1)', async () => {
    const w = await replay(
      UNTITLED,
      [
        new Hydrate('k2', false, 0),
        new Settle(),
        new Rename('k2', '4xx', 2),
        new IndexRead(2),
        new Settle(),
        new AccessList(false, 0),
        new Settle(),
        new FailIndexRead(0),
        new AccessList(true, 0),
      ],
      [
        /rename R\d+ reads/,
        /disk rename k2=R/,
        /facade samples/,
        /facade index answers/,
        /PATCH .* reaches/,
        /PATCH .* answers 4xx/,
        /disk rename k2=New Chat/,
      ]
    )
    // Witness: the refused rename ran with the agent listed (no CE8 taint).
    expect(w.model.refused.size).toBe(1)
    expect((await w.h.store.getIndex('a')).chats.find(c => c.id === 'k2')?.title).toBe('New Chat')
    const row = titleIn(w, 'agent:a', 'k2')
    // The invariant (N-1): nothing pending, the refused title must not show.
    expect({ title: row?.title, refused: w.model.refused.has(row?.title ?? '') }).toEqual({
      title: row?.title,
      refused: false,
    })
  })

  it('r3-1 (oracle): the model at rest flags it', async () => {
    const w = await replay(
      UNTITLED,
      [
        new Hydrate('k2', false, 0),
        new Settle(),
        new Rename('k2', '4xx', 2),
        new IndexRead(2),
        new Settle(),
        new AccessList(false, 0),
        new Settle(),
        new FailIndexRead(0),
        new AccessList(true, 0),
      ],
      [
        /rename R\d+ reads/,
        /disk rename k2=R/,
        /facade samples/,
        /facade index answers/,
        /PATCH .* reaches/,
        /PATCH .* answers 4xx/,
        /disk rename k2=New Chat/,
      ]
    )
    checkAtRest(w)
  })

  /**
   * r3-1b: the refused title comes back with no failed read. A facade's stale
   * index sample (holding the refused title) answers AFTER the re-read of the
   * agent that came back. Nothing orders index reads among themselves, so
   * without an issue order the last to answer wins, not the last issued.
   */
  it('r3-1b: a facade sample answered after the comeback re-read restores the refused title (N-1, no failed read)', async () => {
    hold.re = null
    world = await createWorld(
      replayScheduler([
        /rename R\d+ reads/,
        /disk rename k2=R/,
        /facade samples/,
        /PATCH .* reaches/,
        /PATCH .* answers 4xx/,
        /disk rename k2=New Chat/,
      ]),
      UNTITLED
    )
    const w = world
    for (const c of [new Hydrate('k2', false, 0), new Settle()]) await c.run(w, w)
    hold.re = /facade index answers/
    for (const c of [new Rename('k2', '4xx', 0), new IndexRead(0)]) await c.run(w, w)
    await quiesce(w)
    // Witness: the rollback is on disk and in V13 with the agent listed; the facade reply is out.
    expect(hold.parked.length).toBe(1)
    expect(titleIn(w, 'agent:a', 'k2')?.title).toBe('New Chat')
    await new AccessList(false, 0).run(w, w)
    await quiesce(w)
    await new AccessList(true, 0).run(w, w)
    await quiesce(w)
    expect(titleIn(w, 'agent:a', 'k2')?.title).toBe('New Chat')
    hold.release()
    await drain(w)
    const row = titleIn(w, 'agent:a', 'k2')
    expect({ title: row?.title, refused: w.model.refused.has(row?.title ?? '') }).toEqual({
      title: row?.title,
      refused: false,
    })
  })

  it('r3-1b + failed comeback re-read: an answer issued before the agent left is not taken (N-1)', async () => {
    hold.re = null
    world = await createWorld(
      replayScheduler([
        /rename R\d+ reads/,
        /disk rename k2=R/,
        /facade samples/,
        /PATCH .* reaches/,
        /PATCH .* answers 4xx/,
        /disk rename k2=New Chat/,
      ]),
      UNTITLED
    )
    const w = world
    for (const c of [new Hydrate('k2', false, 0), new Settle()]) await c.run(w, w)
    hold.re = /facade index answers/
    for (const c of [new Rename('k2', '4xx', 0), new IndexRead(0)]) await c.run(w, w)
    await quiesce(w)
    // Witness: the rollback is on disk and in V13 with the agent listed; the facade reply is out.
    expect(hold.parked.length).toBe(1)
    expect(titleIn(w, 'agent:a', 'k2')?.title).toBe('New Chat')
    await new AccessList(false, 0).run(w, w)
    await quiesce(w)
    await new FailIndexRead(0).run(w, w)
    await new AccessList(true, 0).run(w, w)
    await quiesce(w)
    hold.release()
    await drain(w)
    const row = titleIn(w, 'agent:a', 'k2')
    expect({ title: row?.title, refused: w.model.refused.has(row?.title ?? '') }).toEqual({
      title: row?.title,
      refused: false,
    })
  })

  /**
   * r3-3, about the oracle: the N-1 exemptions must not outlive their cause. A
   * rename refused while the agent is out of the list taints k2 as CE8; the
   * agent comes back, its re-read works and k2 is back to `New Chat` (CE8
   * healed). Later r3-1, a different cause, breaks N-1; a taint that lives for
   * the whole run would hide it from `checkAtRest`.
   */
  it('r3-3: a CE8 taint that already healed masks a later N-1 violation for good', async () => {
    const w = await replay(
      UNTITLED,
      [
        new Hydrate('k2', false, 0),
        new Settle(),
        new AccessList(false, 0),
        new Rename('k2', '4xx', 0),
        new Settle(),
        new AccessList(true, 0),
        new Settle(),
        // r3-1 from here (listed during rename and rollback)
        new Rename('k2', '4xx', 2),
        new IndexRead(2),
        new Settle(),
        new AccessList(false, 0),
        new Settle(),
        new FailIndexRead(0),
        new AccessList(true, 0),
      ],
      [
        /rename R\d+ reads/,
        /disk rename k2=R/,
        /PATCH .* reaches/,
        /PATCH .* answers 4xx/,
        /disk rename k2=New Chat/,
        /rename R\d+ reads/,
        /disk rename k2=R/,
        /facade samples/,
        /facade index answers/,
        /PATCH .* reaches/,
        /PATCH .* answers 4xx/,
        /disk rename k2=New Chat/,
      ]
    )
    const row = titleIn(w, 'agent:a', 'k2')
    // CE8 is retired (the mask follows the access list), and N-1 masks are
    // per refused title: the oracle sees a later refused title of the key.
    checkAtRest(w)
    // ...while a refused title shows with nothing pending (N-1).
    expect({ title: row?.title, refused: w.model.refused.has(row?.title ?? '') }).toEqual({
      title: row?.title,
      refused: false,
    })
  })
})
