import { afterEach, describe, expect, it, vi } from 'vitest'
import type fc from 'fast-check'
import {
  AccessList,
  AutoTitle,
  FailIndexRead,
  Hydrate,
  IndexRead,
  type Init,
  Rename,
  Scope,
  Settle,
  type World,
  checkAtRest,
  converge,
  createWorld,
  drain,
  step,
} from './__fixtures__/titlesModel'

/**
 * Adversarial replays (model world, real engine/merge/resolver/renames),
 * kept as regression tests. The r4-3 oracle variant now runs the disk
 * invariant (an auto-title never replaces a title this device's rename wrote).
 */

const hold: {
  re: RegExp | null
  parked: Array<() => void>
  labels: string[]
  release: (only?: RegExp) => void
} = {
  re: null,
  parked: [],
  labels: [],
  /** Releases every parked task, or only those whose label matches `only`. */
  release(only?: RegExp) {
    if (!only) hold.re = null
    const keep: Array<() => void> = []
    const kept: string[] = []
    const runs = hold.parked.splice(0)
    const labels = hold.labels.splice(0)
    runs.forEach((run, i) => {
      if (!only || only.test(labels[i] ?? '')) run()
      else {
        keep.push(run)
        kept.push(labels[i] ?? '')
      }
    })
    hold.parked.push(...keep)
    hold.labels.push(...kept)
  },
}

function replayScheduler(script: RegExp[] = []): fc.Scheduler {
  const queue: Array<{ label: string; release: () => void }> = []
  const pending = [...script]
  const scheduler = {
    schedule<T>(promise: Promise<T>, label = '') {
      return new Promise<T>((resolve, reject) => {
        const task = { label, release: () => promise.then(resolve, reject) }
        if (hold.re?.test(label)) {
          hold.parked.push(() => queue.push(task))
          hold.labels.push(label)
        } else queue.push(task)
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

const SAVED: Init = {
  k1Server: null,
  k2Server: null,
  k1Index: 'Saved',
  k2Index: null,
  lag: false,
  recentLocalActivity: false,
}

const UNTITLED: Init = { ...SAVED, k1Index: null }

let world: World | null = null
afterEach(() => {
  hold.re = null
  hold.parked.splice(0)
  hold.labels.splice(0)
  world?.h.feeds.dispose()
  world = null
  vi.unstubAllGlobals()
})

const titleIn = (w: World, feed: 'all' | 'agent:a', chatId: string) =>
  w.h.feeds.visibleRows(feed).find(row => row.chatId === chatId)

describe('scope changes, facade samples and the first-send auto-title (model world)', () => {
  /**
   * r4-1 · N-1 · E-SC (same user, team switch) while a refused rename rolls back.
   * The new scope's first index read samples the disk with the refused title;
   * the rollback lands on disk afterwards, but its V13 write is dropped by
   * `stillOwned` (another scope) and nothing asks for a re-read. Sv null → D = R.
   * Found by the reference model at TITLES_MODEL_SEED=4401 (300 runs).
   */
  it('r4-1: a scope change during a rollback leaves the refused title in I for the new scope (N-1)', async () => {
    world = await createWorld(replayScheduler(), SAVED)
    const w = world
    await new Settle().run(w, w)
    hold.re = /disk rename k1=Saved/
    await new Rename('k1', '4xx', 0).run(w, w)
    await quiesce(w)
    // Witness: the rollback's disk write is parked; the refused title is on disk.
    expect(hold.parked.length).toBe(1)
    await new Scope(0).run(w, w)
    await quiesce(w)
    hold.release()
    await drain(w)
    expect((await w.h.store.getIndex('a')).chats.find(c => c.id === 'k1')?.title).toBe('Saved')
    for (const feed of ['all', 'agent:a'] as const) {
      const row = titleIn(w, feed, 'k1')
      expect({ feed, title: row?.title, refused: w.model.refused.has(row?.title ?? '') }).toEqual({
        feed,
        title: row?.title,
        refused: false,
      })
    }
  })

  it('r4-1 (oracle): the model flags it at rest', async () => {
    world = await createWorld(replayScheduler(), SAVED)
    const w = world
    await new Settle().run(w, w)
    hold.re = /disk rename k1=Saved/
    await new Rename('k1', '4xx', 0).run(w, w)
    await quiesce(w)
    await new Scope(0).run(w, w)
    await quiesce(w)
    hold.release()
    await drain(w)
    checkAtRest(w)
  })

  /**
   * r4-2 · N-1 · V3 issue order does not survive leave-and-return: `appliedIssue`
   * is not reset when the agent leaves, and a read issued BEFORE the agent left
   * (sampled between the rename's disk write and the rollback's) is applied when
   * it lands AFTER the comeback, if the comeback re-read failed. r3-1b with the
   * comeback read failing (F-5 premise), not covered by F-5 (refused title, N-1).
   */
  it('r4-2: a pre-leave facade sample applied after the comeback (whose re-read failed) restores the refused title (N-1)', async () => {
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
    expect(hold.parked.length).toBe(1)
    expect(titleIn(w, 'agent:a', 'k2')?.title).toBe('New Chat')
    await new AccessList(false, 0).run(w, w)
    await quiesce(w)
    await new FailIndexRead(0).run(w, w)
    await new AccessList(true, 0).run(w, w)
    await quiesce(w)
    hold.release()
    await drain(w)
    expect((await w.h.store.getIndex('a')).chats.find(c => c.id === 'k2')?.title).toBe('New Chat')
    const row = titleIn(w, 'agent:a', 'k2')
    expect({ title: row?.title, refused: w.model.refused.has(row?.title ?? '') }).toEqual({
      title: row?.title,
      refused: false,
    })
  })

  /**
   * r4-2b: since r4-1 was closed, the rollback asks for a re-read after
   * its write; issued after the facade's and answered while the agent is
   * listed, it raises the floor and drops the facade before the agent leaves,
   * so r4-2 no longer reaches the leave. Here every engine read of the agent
   * answers while it is out (dropped, floor unchanged) and the comeback read
   * fails: only the floor raised on leaving drops the facade's answer.
   */
  it('r4-2b: with the engine reads answered while the agent is out, the pre-leave facade answer is still not taken', async () => {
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
    hold.re = /facade index answers|engine index a answers/
    for (const c of [new Rename('k2', '4xx', 0), new IndexRead(0)]) await c.run(w, w)
    await quiesce(w)
    // Witness: the facade's answer and at least one engine re-read are parked.
    expect(hold.labels).toContain('facade index answers')
    expect(hold.labels.some(label => /engine index a answers/.test(label))).toBe(true)
    await new AccessList(false, 0).run(w, w)
    await quiesce(w)
    hold.re = /facade index answers/
    hold.release(/engine index a answers/)
    await quiesce(w)
    await new FailIndexRead(0).run(w, w)
    await new AccessList(true, 0).run(w, w)
    await quiesce(w)
    // Witness: the comeback read failed and only the facade is still parked.
    expect(hold.labels).toEqual(['facade index answers'])
    hold.release()
    await drain(w)
    expect((await w.h.store.getIndex('a')).chats.find(c => c.id === 'k2')?.title).toBe('New Chat')
    const row = titleIn(w, 'agent:a', 'k2')
    expect({ title: row?.title, refused: w.model.refused.has(row?.title ?? '') }).toEqual({
      title: row?.title,
      refused: false,
    })
    checkAtRest(w)
  })

  it('r4-2 (oracle): the model flags it at rest', async () => {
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
    await new AccessList(false, 0).run(w, w)
    await quiesce(w)
    await new FailIndexRead(0).run(w, w)
    await new AccessList(true, 0).run(w, w)
    await quiesce(w)
    hold.release()
    await drain(w)
    checkAtRest(w)
  })

  /**
   * r4-3: the auto-title, judged without IPC, against a rename made on the
   * empty chat before its first send. The rename's local title write does not
   * re-read the index, so the mask still says `New Chat` with 0 messages; a
   * first send that judges "untitled" from the mask alone, ignoring the local,
   * pending and settled titles, overwrites on disk the title the user gave.
   * Judging on the shown title (pending or local) does not auto-title.
   */
  it('r4-3: the first-send auto-title overwrites on disk a rename made before the first send', async () => {
    world = await createWorld(replayScheduler(), { ...UNTITLED, k1Index: 'New Chat' })
    const w = world
    await new Settle().run(w, w)
    expect(w.h.feeds.mask().localEntries.get('a:k1')?.title).toBe('New Chat')
    await new Rename('k1', '200', 0).run(w, w)
    await drain(w)
    const renamed = (await w.h.store.getIndex('a')).chats.find(c => c.id === 'k1')?.title
    expect(renamed).toMatch(/^R\d+$/)
    await new AutoTitle('k1', 0).run(w, w)
    await drain(w)
    const disk = (await w.h.store.getIndex('a')).chats.find(c => c.id === 'k1')?.title
    expect({ disk }).toEqual({ disk: renamed })
  })

  it('r4-3 (oracle): the model flags an auto-title over a renamed title (disk invariant)', async () => {
    world = await createWorld(replayScheduler(), { ...UNTITLED, k1Index: 'New Chat' })
    const w = world
    await new Settle().run(w, w)
    await new Rename('k1', '200', 0).run(w, w)
    await drain(w)
    await new AutoTitle('k1', 0).run(w, w)
    await drain(w)
    checkAtRest(w)
    await converge(w)
  })

  /**
   * r4-3b: since r4-1 was closed, a finished rename re-reads the index, so
   * r4-3 needs that re-read to fail for the mask to still say New Chat. The
   * auto-title's own condition (no V13, P or S) is what keeps the rename then.
   */
  it('r4-3b: with the rename’s re-read failed, the auto-title still keeps the user’s title on disk', async () => {
    world = await createWorld(replayScheduler(), { ...UNTITLED, k1Index: 'New Chat' })
    const w = world
    await new Settle().run(w, w)
    await new FailIndexRead(0).run(w, w)
    await new Rename('k1', '200', 0).run(w, w)
    await drain(w)
    // Witness: the rename is on disk and the mask still reads New Chat.
    const renamed = (await w.h.store.getIndex('a')).chats.find(c => c.id === 'k1')?.title
    expect(renamed).toMatch(/^R\d+$/)
    expect(w.h.feeds.mask().localEntries.get('a:k1')?.title).toBe('New Chat')
    await new AutoTitle('k1', 0).run(w, w)
    await drain(w)
    const disk = (await w.h.store.getIndex('a')).chats.find(c => c.id === 'k1')?.title
    expect({ disk, violations: w.violations }).toEqual({ disk: renamed, violations: [] })
  })
})

void converge
