import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { type ModelOptions, sessionProperty } from '../../testSupport/session/sessionModel.js'
import type { SessionCore } from './sessionCore.js'

const RUNS = Number(process.env.SESSION_MODEL_RUNS ?? 300)
// Fixed by default so CI explores the same sequences; override to search further.
const SEED = Number(process.env.SESSION_MODEL_SEED ?? 20261230)

const alphabets: Record<string, ModelOptions> = {
  'renewals, sleeps, sign-ins and requests': { faults: false, uploads: false },
  'the same with uploads and requests that hold the commit queue': { faults: false, uploads: true },
  'the same with faults': { faults: true, uploads: false },
  'everything at once': { faults: true, uploads: true },
}

/** The mark of a refused renewal, which stops every other renewal while it is there. */
const markOf = (core: SessionCore) => (core as unknown as { refusal: object | null }).refusal

describe('SessionCore against the reference servers', () => {
  it.each(Object.entries(alphabets))(
    'keeps the session as the servers and the user leave it: %s',
    async (_name, options) => {
      // Judged at rest: `/me` has answered every question by then, so none can still remove a mark.
      const property = sessionProperty(options, ({ world }) =>
        expect(markOf(world.desktop.core)).toBeNull()
      )
      await fc.assert(property, {
        numRuns: RUNS,
        seed: SEED,
        endOnFailure: process.env.SESSION_MODEL_NO_SHRINK === '1',
      })
    },
    3_600_000
  )
})
