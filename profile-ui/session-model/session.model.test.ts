// @vitest-environment node
import { describe, expect, it, onTestFailed } from 'vitest'
import fc from 'fast-check'
import { writeFileSync } from 'node:fs'
import { act, session } from './commands'
import { acceptedLoss, tally, violations } from './oracle'
import { trace } from './trace'
import { World, type WorldOptions } from './world'

/*
 * Model of the profile-ui session coordinator: two or three pages of one browser over one cookie
 * jar, one lock queue, one V2 server and a clock that jumps. The coordinator is the real one.
 *
 *   SESSION_MODEL_SEED, _RUNS   which runs
 *   SESSION_MODEL_LONG=1        sequences of up to 16 steps instead of 7
 *   SESSION_MODEL_SHRINK=1      reduce the counterexample
 *   SESSION_MODEL_TRACE=<file>  the last counterexample, step by step
 *   SESSION_MODEL_STATS=<file>  how many runs reached each case
 */
const seed = Number(process.env.SESSION_MODEL_SEED ?? 1)
const numRuns = Number(process.env.SESSION_MODEL_RUNS ?? 2_000)
const long = process.env.SESSION_MODEL_LONG === '1'

const options: fc.Arbitrary<WorldOptions> = fc.record({
  tabs: fc.constantFrom(2, 2, 3),
  locks: fc.constantFrom('ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'absent', 'rejects'),
  edgeAhead: fc.constantFrom(0, 0, 0, 0, 0, 0, 0, 0, -8, 8),
  cookie: fc.constantFrom('ana', 'ana', 'ana', 'ana', 'none'),
  cookieAt: fc.constantFrom('queued', 'queued', 'sent'),
  storage: fc.constantFrom('ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'full', 'blocked'),
})

/** At rest, one more read per page: with a live session and a network everybody gets their data. */
async function probe(w: World): Promise<string[]> {
  const out: string[] = []
  // A cookie left behind by a renew whose answer was lost works for 10 s and dies with the first
  // renewal after them: accepted, so either end is right.
  const jar = w.jar
  const lost =
    jar !== null &&
    w.seen.some(
      e =>
        e.type === 'server' &&
        e.event.type === 'rotated' &&
        e.event.from === jar &&
        !w.writes.some(x => x.after === (e.event as { to: unknown }).to) &&
        acceptedLoss(e.request!)
    )
  const alive = w.fenceUp() ? null : w.server.alive(w.jar)
  const strict = w.server.issuesV2 && w.options.edgeAhead === 0
  const pages = w.tabs.filter(t => t.alive && t.view === 'in')
  const before = w.seen.length
  await act.expire().run({}, w)
  const ops = pages.map(tab => ({
    tab,
    who: tab.shown!,
    op: w.run('get', tab, op => tab.coordinator.request('GET', '/api/v1/data', { op: op.id })),
  }))
  await w.settle()
  if (!strict) return out
  const news = w.seen.slice(before)
  for (const { tab, who, op } of ops) {
    const end = op.outcome?.kind
    const name = `${tab.slot}.${tab.generation} (${who.id})`
    if (!op.tab.alive || end === 'dropped') {
      // Another person's cookie: the page reloads itself.
      if (alive && alive.id === who.id) out.push(`page: ${name} reloaded on its own session`)
    } else if (lost && (end === 'ended' || end === 'response')) {
      w.count('accepted lost renewal: page, the cookie was left behind')
    } else if (alive ? end !== 'response' || op.outcome.status !== 200 : end !== 'ended') {
      out.push(
        `page: ${name} got ${JSON.stringify(op.outcome)} with ${alive ? 'a live' : 'no'} session`
      )
    }
  }
  const rotations = news.filter(e => e.type === 'server' && e.event.type === 'rotated').length
  if (w.options.locks === 'ok' && rotations > 1)
    out.push(`one-rotation: ${rotations} rotations for one expiry`)
  return out
}

const REQUIRED = [
  'renewal of an expired token',
  'replay after renewing',
  'same successor in the overlap',
  'session revoked by reuse',
  'answer of the renew lost',
  'second renew in a turn',
  'another page had already renewed',
  'wait expired',
  'turn of a frozen page',
  'cookie of somebody else: reload',
  'session over',
  'click discarded',
  '401 after renewing (rejected)',
  'nothing concluded (unavailable)',
  'replay too late (stale)',
  'form too old before its first send',
  'failed reset with the fence up',
  'session over with the silent request first',
  'fence of another page leads to the sign-in form',
  'wrong current password',
  'password with its token renewed first',
  'sign-out without the lock',
  'sign-out with the lock',
  'unconfirmed sign-out',
  'confirmed sign-out',
  'sign-in after waiting for the renew of another page',
  'invitation with an expired cookie',
  'invitation with its session over',
  'cookie taken on leaving (WebKit)',
  'no Web Locks',
  'Web Locks that refuse',
  'clock skew of the edge',
  'external sign-in with another page renewing',
  'invitation of another account, by the 403',
  'invitation of another account, after renewing',
  'sign-out from the invitation of another account',
  'notice of another account after reloading',
  '429 of the renew',
  'renew with its body cut',
  'localStorage does not write',
  'localStorage not available',
  'unconfirmed sign-out whose fence cannot be saved',
  'sign-in with V2 off (426)',
  'wait expired behind a stopped owner',
  'wait expired behind slow turns',
  'Settings paints its own /me',
  'Settings reads somebody else and reloads',
  'profile saved',
  'first send refused, of another account',
  'replay refused, of another account',
  'profile refused, of another account',
  'password refused, of another account',
  'sign-out of the session of another account',
  'invitation not sent again because of its age',
  'invitation not sent again for lack of time',
  'invitation sent while the opening check ends the session',
  'password changed with its answer discarded',
  'unreadable /me',
  'failure of an acceptance',
  'failure of a reset',
  'failure of a read',
  'sign-out from the unavailable screen',
  'sign-out tried again',
  'invitation with its session over and its token in force (503)',
  'invitation tried again after being saved without an answer',
  'invitation with a 503 and its session alive',
  'body stalled until the limit of its step',
  '404 of /me outside a turn',
  '404 of /me in a renewal',
  '404 of /me before the password',
  '404 of /me after the password',
  '404 of /me in an invitation',
  'back to the sign-in form with its submit on its way',
]

describe('session coordinator model', () => {
  it('keeps the invariants at rest', async () => {
    const reached = new Map<string, number>()
    let runs = 0
    let last = ''
    onTestFailed(() => {
      if (process.env.SESSION_MODEL_TRACE) writeFileSync(process.env.SESSION_MODEL_TRACE, last)
    })
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), options, session(long), async (s, o, blocks) => {
        const w = new World(s, o)
        const found: string[] = []
        await w.settle()
        for (const c of blocks.flat()) await c.run({}, w)
        // First with the frozen pages still frozen: the others must not depend on them.
        await w.settle()
        found.push(...violations(w).map(v => `${v.invariant}: ${v.detail}`))
        if (found.length === 0) {
          for (const tab of w.tabs) if (tab.alive && tab.frozen) w.thaw(tab)
          w.offline = false
          w.faults.length = 0
          await w.settle()
          found.push(...(await probe(w)))
          const again = violations(w).map(v => `${v.invariant}: ${v.detail}`)
          found.push(...again)
        }
        if (found.length === 0) {
          tally(w)
          runs += 1
          for (const what of w.counts.keys()) reached.set(what, (reached.get(what) ?? 0) + 1)
        }
        if (found.length > 0) last = trace(w)
        expect(found).toEqual([])
      }),
      { seed, numRuns, endOnFailure: !process.env.SESSION_MODEL_SHRINK, verbose: 0 }
    )
    if (process.env.SESSION_MODEL_STATS) {
      writeFileSync(
        process.env.SESSION_MODEL_STATS,
        JSON.stringify({ seed, runs, reached: Object.fromEntries([...reached].sort()) }, null, 1)
      )
    }
    expect(REQUIRED.filter(what => !reached.has(what))).toEqual([])
  }, 600_000)
})
