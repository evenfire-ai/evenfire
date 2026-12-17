import { describe, it } from 'vitest'
import fc from 'fast-check'
import {
  commandArbs,
  commandTotals,
  initArb,
  knownClasses,
  runWorld,
  tokenCommandArbs,
} from './__fixtures__/titlesModel'

/**
 * A6 of mini-spec 19: the session titles of the chat list against a trivial
 * reference model (world, commands and invariants in `__fixtures__/titlesModel`).
 * Counterexamples found so far are replayed in `catalogFeeds.titles.counterexamples.test.ts`.
 *
 * Env: TITLES_MODEL_RUNS, TITLES_MODEL_SEED, TITLES_MODEL_SHRINK=0 (stop at the first failure),
 * TITLES_MODEL_KNOWN=none|CE1,… (reported classes CE1–CE4 are masked by default).
 */

const RUNS = Number(process.env.TITLES_MODEL_RUNS ?? 150)
const SEED =
  process.env.TITLES_MODEL_SEED === undefined ? 0x19a6 : Number(process.env.TITLES_MODEL_SEED)

describe('session titles against the reference model (A6, mini-spec 19)', () => {
  it('holds T-1…T-5, M-1, K-1 and N-1 at rest under any order of pages, reads, PATCHes and hydration awaits', async () => {
    const started = Date.now()
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        initArb,
        fc.commands(commandArbs, { maxCommands: 30, size: '+1' }),
        async (s, init, commands) => runWorld(s, init, commands)
      ),
      { seed: SEED, numRuns: RUNS, endOnFailure: process.env.TITLES_MODEL_SHRINK === '0' }
    )
    const totals = Object.fromEntries([...commandTotals].sort())
    commandTotals.clear()
    process.stdout.write(
      `[titles-model] runs=${RUNS} seed=${SEED} known=${[...knownClasses].join(',') || '-'} ms=${Date.now() - started} commands=${JSON.stringify(totals)}\n`
    )
  }, 600_000)

  it('holds them for several renames of one chat (rename → settle → rename → rollback, late 200, 404 → 200)', async () => {
    const started = Date.now()
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        initArb,
        fc.commands(tokenCommandArbs, { maxCommands: 20, size: '+1' }),
        async (s, init, commands) => runWorld(s, init, commands)
      ),
      { seed: SEED + 1, numRuns: RUNS, endOnFailure: process.env.TITLES_MODEL_SHRINK === '0' }
    )
    const totals = Object.fromEntries([...commandTotals].sort())
    commandTotals.clear()
    process.stdout.write(
      `[titles-model:token] runs=${RUNS} seed=${SEED + 1} known=${[...knownClasses].join(',') || '-'} ms=${Date.now() - started} commands=${JSON.stringify(totals)}\n`
    )
  }, 600_000)
})
