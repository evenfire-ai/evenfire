import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { mergeCatalogFeedPage } from '@lib/catalogFeedMerge'
import type { CatalogFeedChain, CatalogFeedRow } from '@lib/catalogFeedMerge.types'
import {
  type PendingRename,
  type PendingRenameView,
  type SettledRename,
  resolveSessionTitle,
} from '@lib/resolveSessionTitle'
import { dbRow, localRow, pageOf } from './__fixtures__/catalogFeedPages'

/**
 * T2 of the title resolver and of the merge that feeds it. The expected title
 * is the decision table written out here, never computed by the module.
 */

const SEED = 0x19a6
const RUNS = 2000
const NOW = Date.UTC(2026, 11, 2, 12)
const PLACEHOLDER = 'Chat k'

type Source = 'pending' | 'settled' | 'server' | 'local' | 'placeholder'

/** The decision table of the resolver, written out independently of it. */
function tableTitle(input: {
  serverTitle: string | null
  serverTitleSeq: number | null
  localTitle: string | null
  pending: PendingRenameView | null
  settled: SettledRename | null
  indexTitle: string | null
}): { title: string; source: Source } {
  const text = (value: string | null | undefined): value is string => !!value
  if (input.pending && input.pending.state !== 'none' && text(input.pending.title)) {
    return { title: input.pending.title, source: 'pending' }
  }
  if (
    input.settled &&
    text(input.settled.title) &&
    (input.serverTitleSeq === null || input.serverTitleSeq <= input.settled.seq)
  ) {
    return { title: input.settled.title, source: 'settled' }
  }
  if (text(input.serverTitle)) return { title: input.serverTitle, source: 'server' }
  const local = input.localTitle !== null ? input.localTitle : input.indexTitle
  if (text(local)) return { title: local, source: 'local' }
  return { title: PLACEHOLDER, source: 'placeholder' }
}

// The placeholder text is a possible real title (T-4).
const titleArb = fc.constantFrom('Old', 'New', 'Other', '', PLACEHOLDER)
const seqArb = fc.integer({ min: 1, max: 12 })
const pendingArb = fc.option(
  fc.record({
    title: titleArb,
    state: fc.constantFrom<PendingRename>('in-flight', 'offline', 'none'),
  }),
  { nil: null }
)
const settledArb = fc.option(fc.record({ seq: seqArb, title: titleArb }), { nil: null })
const optionalTitle = fc.option(titleArb, { nil: null })

/**
 * A page that lists the row: its issue sequence and the title it carries. The
 * contract's producer never emits an empty title (it rejects the row).
 */
const pageArb = fc.record({
  seq: seqArb,
  title: fc.option(fc.constantFrom('Old', 'New', 'Other', PLACEHOLDER), { nil: null }),
})
/** A local writer (rename, navigation, hydration): the title it writes. */
const writeArb = titleArb.filter(title => title.length > 0)

type Event = { kind: 'page'; seq: number; title: string | null } | { kind: 'write'; title: string }

const eventsArb = fc.array(
  fc.oneof(
    pageArb.map((p): Event => ({ kind: 'page', ...p })),
    writeArb.map((title): Event => ({ kind: 'write', title }))
  ),
  { maxLength: 8 }
)

const CHAIN: CatalogFeedChain = { id: 5, status: 'open', cursor: 'c', tailError: false }

/** A chat's title sources: its feed row and the engine's local title for it. */
interface Sourced {
  row: CatalogFeedRow
  localTitle: string | null
}

/** Applies one event the way the engine does: the merge, or a local writer. */
function apply(state: Sourced | null, event: Event): Sourced {
  const row = state?.row ?? localRow({ agent: 'a', chatId: 'k' })
  if (event.kind === 'write') return { row, localTitle: event.title }
  let next = 100
  const { rows } = mergeCatalogFeedPage(
    state ? [row] : [],
    CHAIN,
    0,
    pageOf([dbRow('a', 'k', NOW, { title: event.title })]),
    'tail',
    {
      issueSeq: event.seq,
      filteredAgents: new Set(),
      activeKey: null,
      now: NOW,
      nextChainId: () => next++,
    }
  )
  return { row: rows[0]!, localTitle: state?.localTitle ?? null }
}

const fold = (events: readonly Event[]) =>
  events.reduce<Sourced | null>((state, event) => apply(state, event), null)

const resolve = (
  state: Sourced,
  pending: PendingRenameView | null,
  settled: SettledRename | null,
  indexTitle: string | null
) =>
  resolveSessionTitle({
    row: state.row,
    localTitle: state.localTitle,
    pending,
    settled,
    indexTitle,
    placeholder: PLACEHOLDER,
  })

const property = <T>(arb: fc.Arbitrary<T>, body: (value: T) => void) =>
  fc.assert(fc.property(arb, body), { seed: SEED, numRuns: RUNS })

describe('resolveSessionTitle (T2)', () => {
  it('follows the decision table, with the placeholder only when no source has text (T-4)', () => {
    property(
      fc.record({
        serverTitle: optionalTitle,
        serverTitleSeq: fc.option(seqArb, { nil: null }),
        localTitle: optionalTitle,
        pending: pendingArb,
        settled: settledArb,
        indexTitle: optionalTitle,
      }),
      input => {
        const row = localRow({
          agent: 'a',
          chatId: 'k',
          serverTitle: input.serverTitle,
          serverTitleSeq: input.serverTitleSeq,
        })
        const resolved = resolve(
          { row, localTitle: input.localTitle },
          input.pending,
          input.settled,
          input.indexTitle
        )
        expect(resolved).toEqual(tableTitle(input))
        // A title equal to the placeholder text is still a title.
        if (resolved.source !== 'placeholder') expect(resolved.title.length).toBeGreaterThan(0)
      }
    )
  })

  it('precedence: a pending rename with text wins; without one, an applicable settled rename', () => {
    property(
      fc.record({
        events: eventsArb,
        pending: pendingArb,
        settled: settledArb,
        index: optionalTitle,
      }),
      ({ events, pending, settled, index }) => {
        const row = fold(events)
        if (row === null) return
        const resolved = resolve(row, pending, settled, index)
        if (pending && pending.state !== 'none' && pending.title) {
          expect(resolved.title).toBe(pending.title)
          return
        }
        const pages = events.filter(e => e.kind === 'page')
        const newest = Math.max(0, ...pages.map(p => p.seq))
        if (settled?.title && (pages.length === 0 || newest <= settled.seq)) {
          expect(resolved.title).toBe(settled.title)
        }
      }
    )
  })

  it('idempotence: the same page twice leaves the same sources and title', () => {
    property(
      fc.record({ events: eventsArb, page: pageArb, settled: settledArb }),
      ({ events, page, settled }) => {
        const event: Event = { kind: 'page', ...page }
        const once = apply(fold(events), event)
        const twice = apply(once, event)
        expect(sources(twice)).toEqual(sources(once))
        expect(resolve(twice, null, settled, null)).toEqual(resolve(once, null, settled, null))
      }
    )
  })

  it('commutativity (T-1): two pages in either order leave the same title', () => {
    property(
      fc
        .record({ first: pageArb, second: pageArb, base: eventsArb, settled: settledArb })
        // Two pages with the same sequence are one request: never two titles.
        .filter(({ first, second }) => first.seq !== second.seq),
      ({ first, second, base, settled }) => {
        const p1: Event = { kind: 'page', ...first }
        const p2: Event = { kind: 'page', ...second }
        const ab = fold([...base, p1, p2])!
        const ba = fold([...base, p2, p1])!
        expect(sources(ab)).toEqual(sources(ba))
        expect(resolve(ab, null, settled, 'Index')).toEqual(resolve(ba, null, settled, 'Index'))
      }
    )
  })

  it('composability: the title is the table over the newest page and the last local write, in any order', () => {
    property(
      fc.record({
        events: eventsArb,
        pending: pendingArb,
        settled: settledArb,
        index: optionalTitle,
        order: fc.infiniteStream(fc.nat()),
      }),
      ({ events, pending, settled, index, order }) => {
        // Pages may arrive in any order; local writes keep theirs.
        const pages = events.filter((e): e is Extract<Event, { kind: 'page' }> => e.kind === 'page')
        const writes = events.filter(e => e.kind === 'write')
        const seqs = new Set<number>()
        const distinct = pages.filter(p => (seqs.has(p.seq) ? false : (seqs.add(p.seq), true)))
        const shuffled = [...distinct]
        const it = order[Symbol.iterator]()
        for (let i = shuffled.length - 1; i > 0; i--) {
          const j = (it.next().value as number) % (i + 1)
          ;[shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!]
        }
        const interleaved: Event[] = []
        let w = 0
        for (const p of shuffled) {
          if (w < writes.length && (it.next().value as number) % 2 === 0)
            interleaved.push(writes[w++]!)
          interleaved.push(p)
        }
        while (w < writes.length) interleaved.push(writes[w++]!)
        const row = fold(interleaved)
        if (row === null) return
        const newest = distinct.reduce<(typeof distinct)[number] | null>(
          (best, p) => (best === null || p.seq > best.seq ? p : best),
          null
        )
        const lastWrite =
          writes.length > 0 ? (writes[writes.length - 1] as { title: string }).title : null
        expect(resolve(row, pending, settled, index)).toEqual(
          tableTitle({
            serverTitle: newest?.title ?? null,
            serverTitleSeq: newest?.seq ?? null,
            localTitle: lastWrite,
            pending,
            settled,
            indexTitle: index,
          })
        )
      }
    )
  })
})

function sources(state: Sourced) {
  return {
    serverTitle: state.row.serverTitle,
    serverTitleSeq: state.row.serverTitleSeq,
    localTitle: state.localTitle,
  }
}
