import { afterEach, describe, expect, it, vi } from 'vitest'
import type fc from 'fast-check'
import {
  AccessList,
  AppendExisting,
  FailIndexRead,
  Head,
  Hydrate,
  HydrateTwice,
  IndexRead,
  type Init,
  NavTitle,
  Rename,
  Settle,
  Tail,
  type World,
  createWorld,
  drain,
} from './__fixtures__/titlesModel'

/**
 * Counterexamples the A6 model run of mini-spec 19 found, shrunk and replayed
 * with a scheduler that follows the shrunk order where it matters. Each test
 * asserts a witness that the path ran, then the invariant.
 *
 * - CE1a/CE1b: closed by the engine's per-chat local title (D-157); regression.
 * - CE2 (#1136), CE4a, CE4b (#1998): out of scope (D-157: A4 Fuera). Skipped;
 *   they fail if run.
 * - CE3: closed: a hydration does not write the local title at all (D-169);
 *   regression.
 * - CE5: out of scope (D-160). Skipped; it fails if run.
 * - CE6: out of scope (D-167); pinned as closing with the next head that lists
 *   the chat (F-11's exit).
 * - CE8: closed by D-176 (the index mask follows the access list); regression.
 */

/**
 * Releases scheduled tasks in creation order, except that while `script` has
 * entries, the oldest task whose label matches the next entry goes first (the
 * order of a shrunk counterexample).
 */
function replayScheduler(script: RegExp[] = []): fc.Scheduler {
  const queue: Array<{ label: string; release: () => void }> = []
  const pending = [...script]
  const scheduler = {
    schedule<T>(promise: Promise<T>, label = '') {
      return new Promise<T>((resolve, reject) => {
        queue.push({ label, release: () => promise.then(resolve, reject) })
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
  w.h.feeds.visibleRows(feed).find(row => row.chatId === chatId)?.title

describe('A6 counterexamples of mini-spec 19', () => {
  // CE1a · T-5 · C19-3 (appendNewEntry over an existing row) × stampActivity's copy.
  // k2 lies beyond the first page of `all`. The first send stamps it: the agent
  // feed's row takes the entry's title as `localTitle`, while `all` gets a copy
  // of that row as it was before the stamp, without it. With no server title
  // the two feeds resolve D and B.
  // After D-169 the first send writes no local title: both feeds read the
  // same sources (the index, the page) and agree.
  it('CE1a (closed, D-157 → D-169): a first send over an existing row titles every feed alike (T-5)', async () => {
    const w = await replay(UNTITLED, [new AppendExisting('k2', 3), new IndexRead(0)])
    // Witness: both feeds list k2, and the index read brought its entry.
    expect(titleIn(w, 'agent:a', 'k2')).toBe('New Chat')
    expect(titleIn(w, 'all', 'k2')).toBe(titleIn(w, 'agent:a', 'k2'))
  })

  // CE1b · T-5 · C19-3 (applyTitle) × row 2 of a later page. A title written
  // only here (navigation, auto-title, never in the index) reaches the feeds
  // that hold the row; `all` gets the row later from a tail with no server
  // title and no local title, and shows the placeholder.
  // After D-169 a navigation writes no title, so there is nothing for a feed
  // that lists the row later to miss.
  it('CE1b (closed, D-157 → D-169): a feed that lists the row later shows what the other shows (T-5)', async () => {
    const w = await replay(UNTITLED, [new NavTitle('k2', 0), new Tail(0)])
    // Witness: `all` got k2 from its tail.
    expect(titleIn(w, 'all', 'k2')).toBeDefined()
    expect(titleIn(w, 'all', 'k2')).toBe(titleIn(w, 'agent:a', 'k2'))
  })

  // CE2 · N-1 (the claim behind D-19-3) · FIX 3. A chat with no server title
  // and no index entry: the refused rename has no title to roll back to, so its
  // title stays the row's `localTitle` and shows by D after the next head.
  it.skip('CE2 [out of scope, D-157; #1136]: a refused rename with nothing to roll back to keeps showing its title (N-1)', async () => {
    const w = await replay(UNTITLED, [new Rename('k1', '4xx', 0), new Head('all', 0)])
    expect(w.model.refused.size).toBe(1)
    const refused = [...w.model.refused][0]
    expect(titleIn(w, 'all', 'k1')).not.toBe(refused)
    expect(titleIn(w, 'agent:a', 'k1')).not.toBe(refused)
  })

  // CE3 · N-1 · C19-3 (hydration writes `localTitle` from its snapshot) × E-RB.
  // A rename is waiting for its PATCH; a hydration reads the entry (the rename's
  // title) before the 4xx rolls it back, and writes it as the row's local title
  // after the rollback. With no server title, D shows the refused title. No
  // outbox lag is involved, so it is not F-1 (A5 accepts the snapshot only there).
  it('CE3 (closed, D-169): a hydration snapshot taken before a rollback brings the refused title back (N-1)', async () => {
    const w = await replay({ ...UNTITLED, k1Index: 'New Chat' }, [
      new Rename('k1', '4xx', 3),
      new Hydrate('k1', false, 0),
    ])
    expect(w.model.refused.size).toBe(1)
    const refused = [...w.model.refused][0]
    // Witness: the rollback reached the disk.
    expect((await w.h.store.getIndex('a')).chats.find(c => c.id === 'k1')?.title).toBe('New Chat')
    expect(titleIn(w, 'agent:a', 'k1')).not.toBe(refused)
    expect(titleIn(w, 'all', 'k1')).not.toBe(refused)
  })

  // CE4 · N-1 · controller (`handleRenameChatForAgent`), not a C19 change. Two
  // renames of one chat start together: both look for a pending entry before
  // awaiting the index, so the second reads the first one's unconfirmed title
  // from disk as its rollback target (the first one's PATCH is already out).
  // Both refused: the rollback shows the first refused title.
  it.skip('CE4a [out of scope, D-157; #1998]: two renames started together roll back to the first one’s refused title (N-1)', async () => {
    const w = await replay(
      { ...UNTITLED, k1Index: 'Saved' },
      [new Rename('k1', '4xx', 0), new Rename('k1', '4xx', 0)],
      [
        /rename R\d+ reads the index/,
        /disk rename k1=R/,
        /rename R\d+ reads the index/,
        /PATCH .* reaches/,
        /disk rename k1=R/,
        /PATCH .* reaches/,
      ]
    )
    expect(w.model.refused.size).toBe(2)
    for (const feed of ['all', 'agent:a'] as const) {
      expect(w.model.refused.has(titleIn(w, feed, 'k1') ?? '')).toBe(false)
    }
  })

  // CE4b · N-1 · controller: the same rollback target, read in another gap.
  // A refused rename leaves the queue before its rollback reaches the disk; a
  // rename started in between finds nothing pending and reads the refused title
  // from the index as its rollback target.
  it.skip('CE4b [out of scope, D-157; #1998]: a rename started while a rollback is written rolls back to the refused title (N-1)', async () => {
    const w = await replay(
      { ...UNTITLED, k1Index: 'Saved' },
      [new Rename('k1', '4xx', 4), new Rename('k1', '4xx', 0)],
      [
        /rename R\d+ reads the index/,
        /disk rename k1=R/,
        /PATCH .* reaches/,
        /PATCH .* answers 4xx/,
        /rename R\d+ reads the index/,
        /disk rename k1=R/,
        /PATCH .* reaches/,
        /disk rename k1=Saved/,
        /PATCH .* answers 4xx/,
      ]
    )
    expect(w.model.refused.size).toBe(2)
    for (const feed of ['all', 'agent:a'] as const) {
      expect(w.model.refused.has(titleIn(w, feed, 'k1') ?? '')).toBe(false)
    }
  })

  // CE5 · T-5 · C19-5 (settled = the current entry's 200) × the host's order.
  // R1's PATCH is out when R3 replaces it; the host applies R3, then R1, so it
  // ends on R1. R1's late 200 writes nothing (superseded) and R3's 200 settles
  // R3. A row of `all` from a tail issued before the settle shows R3 (G); the
  // agent feed's head after it shows the server's R1 (A).
  it.skip('CE5 [out of scope, D-160]: two renames applied out of order by the host leave one title per feed (T-5)', async () => {
    const w = await replay(
      { ...UNTITLED, k2Server: 'S2' },
      [new Rename('k2', '200', 1), new Tail(0), new Rename('k2', '200', 6), new Head('agent:a', 0)],
      [
        /disk rename k2=R1/,
        /page all tail/,
        /disk rename k2=R3/,
        /PATCH R3 reaches/,
        /PATCH R1 reaches/,
        /PATCH R1 answers/,
        /PATCH R3 answers/,
      ]
    )
    // Witness: the host ended on R1 and R3 settled.
    expect(w.serverTitle.get('k2')).toBe('R1')
    expect(w.model.settled.get('k2')?.title).toBe('R3')
    expect(titleIn(w, 'all', 'k2')).toBe(titleIn(w, 'agent:a', 'k2'))
  })

  // CE6 · T-5 · per-feed page observations (V1/V1'), F-11. The agent leaves
  // the list; a first send on k2 inserts a row with no page behind it. When the
  // agent comes back, `all` holds it out of chain until a head lists it; the
  // send moved the session up in the catalog, so the next head does (F-11's
  // exit) and the feeds agree. The divergence before that head is not at rest.
  it('CE6 [out of scope, D-167]: the head that lists the chat again brings `all` into line (F-11)', async () => {
    const w = await replay({ ...UNTITLED, k2Server: 'S2' }, [
      new AccessList(false, 0),
      new AppendExisting('k2', 0),
      new AccessList(true, 0),
      new Head('all', 0),
      new Head('agent:a', 0),
    ])
    // Witness: the send moved k2's catalog activity past the old page.
    const row = w.h.server.rows().find(r => r.hostRef === 'a' && r.chatId === 'k2')!
    expect(Number(row.lastActivityAt)).toBeGreaterThan(Date.parse('2026-12-01T12:00:00Z'))
    expect(titleIn(w, 'agent:a', 'k2')).toBe('S2')
    expect(titleIn(w, 'all', 'k2')).toBe('S2')
  })

  // CE8 · N-1 · V13 guard (E-AN) × F-5, closed by D-176. A rename and its 4xx
  // rollback run while the agent is out of the list; a facade read sampled the
  // index between the two disk writes; the re-read when the agent comes back
  // fails. The mask no longer takes or keeps an agent's sample while it is out
  // of the list, so the refused title cannot come back from it.
  it('CE8 (closed, D-176): a rollback while the agent is out of the list leaves no stale index sample (N-1)', async () => {
    const w = await replay(
      UNTITLED,
      [
        new Hydrate('k2', false, 0),
        new Settle(),
        new AccessList(false, 0),
        new Rename('k2', '4xx', 2),
        new IndexRead(2),
        new FailIndexRead(3),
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
    // Witness: the rename was refused and the disk is back to its old title.
    expect(w.model.refused.size).toBe(1)
    expect((await w.h.store.getIndex('a')).chats.find(c => c.id === 'k2')?.title).toBe('New Chat')
    for (const feed of ['all', 'agent:a'] as const) {
      expect(w.model.refused.has(titleIn(w, feed, 'k2') ?? '')).toBe(false)
    }
  })
})
