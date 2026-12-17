import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import {
  type PendingRename,
  type PendingRenameView,
  type SettledRename,
  resolveSessionTitle,
} from '@lib/resolveSessionTitle'

/**
 * T2 of the title resolver. The expected title is the decision table written
 * out here, never computed by the module.
 */

const SEED = 0x19a6
const RUNS = 2000
const NOW = Date.UTC(2026, 11, 2, 12)
const PLACEHOLDER = 'Chat k'

type Source = 'pending' | 'settled' | 'server' | 'local' | 'placeholder'

/** The table of the resolver, as the spec states it. */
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

const property = <T>(arb: fc.Arbitrary<T>, body: (value: T) => void) =>
  fc.assert(fc.property(arb, body), { seed: SEED, numRuns: RUNS })

const inputArb = fc.record({
  serverTitle: optionalTitle,
  serverTitleSeq: fc.option(seqArb, { nil: null }),
  localTitle: optionalTitle,
  pending: pendingArb,
  settled: settledArb,
  indexTitle: optionalTitle,
})

const resolve = (input: {
  serverTitle: string | null
  serverTitleSeq: number | null
  localTitle: string | null
  pending: PendingRenameView | null
  settled: SettledRename | null
  indexTitle: string | null
}) =>
  resolveSessionTitle({
    row: { serverTitle: input.serverTitle, serverTitleSeq: input.serverTitleSeq },
    localTitle: input.localTitle,
    pending: input.pending,
    settled: input.settled,
    indexTitle: input.indexTitle,
    placeholder: PLACEHOLDER,
  })

describe('resolveSessionTitle (T2)', () => {
  it('follows the decision table, with the placeholder only when no source has text (T-4)', () => {
    property(inputArb, input => {
      const resolved = resolve(input)
      expect(resolved).toEqual(tableTitle(input))
      // A title equal to the placeholder text is still a title.
      if (resolved.source !== 'placeholder') expect(resolved.title.length).toBeGreaterThan(0)
    })
  })

  it('precedence: a pending rename with text wins; without one, a settled rename no newer page replaced (G)', () => {
    property(inputArb, input => {
      const resolved = resolve(input)
      const { pending, settled } = input
      if (pending && pending.state !== 'none' && pending.title) {
        expect(resolved).toEqual({ title: pending.title, source: 'pending' })
        return
      }
      if (
        settled?.title &&
        (input.serverTitleSeq === null || input.serverTitleSeq <= settled.seq)
      ) {
        expect(resolved).toEqual({ title: settled.title, source: 'settled' })
      }
    })
  })

  it('the server title beats the local and index titles, and the local title beats the index (A/C before D)', () => {
    property(inputArb, input => {
      const resolved = resolve({ ...input, pending: null, settled: null })
      if (input.serverTitle) {
        expect(resolved).toEqual({ title: input.serverTitle, source: 'server' })
      } else if (input.localTitle !== null && input.localTitle !== '') {
        expect(resolved).toEqual({ title: input.localTitle, source: 'local' })
      }
    })
  })
})
