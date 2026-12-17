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
 * G1-19-r3: replays against the A6 model world (same scheduler as the
 * counterexamples file). Copied from the red-team; after D-176 (the index mask
 * follows the access list and an issue order) r3-1, r3-1b and r3-4 hold, and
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

describe('G1-19-r3 (model world)', () => {
  /**
   * r3-1 · N-1 · V13 vaciado por E-AN × V3 (máscara) no vaciada × F-5.
   * Rename y rollback con el agente EN la lista (V13 = rollback, sin taint CE8).
   * Una lectura del índice cae entre la escritura del rename y la del rollback:
   * la máscara guarda I = rechazado; V13 la tapa. El agente sale (V13 se borra,
   * la máscara no) y vuelve; su relectura falla. Con Sv nulo, D = I = rechazado.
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
   * r3-1b · N-1 sin ningún fallo de lectura: la muestra vieja (I = rechazado) de
   * una fachada llega DESPUÉS de la relectura del agente que vuelve. Nada ordena
   * las lecturas del índice entre sí: gana la última en llegar, no la última emitida.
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

  it('r3-1b + failed comeback re-read (G1 r4 col-1): an answer issued before the agent left is not taken (N-1)', async () => {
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
   * r3-3 · oráculo: las máscaras de N-1 no caducan. Un rename rechazado con el
   * agente fuera de la lista marca k2 como CE8; el agente vuelve, su relectura
   * funciona y k2 vuelve a `New Chat` (CE8 curado). Más tarde, r3-1 (otra causa)
   * viola N-1 y `checkAtRest` no lo ve: la marca vive toda la corrida.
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
    // CE8 is retired (D-176: the mask follows the access list), and N-1 masks are
    // per refused title: the oracle sees a later refused title of the key.
    checkAtRest(w)
    // ...while a refused title shows with nothing pending (N-1).
    expect({ title: row?.title, refused: w.model.refused.has(row?.title ?? '') }).toEqual({
      title: row?.title,
      refused: false,
    })
  })
})
