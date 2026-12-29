/**
 * Opt-in check for tests that read an effect's result too early.
 *
 * React runs a commit's passive effects (`useEffect` bodies and their
 * cleanups) in a later Scheduler task, which Node posts with `setImmediate`.
 * Testing Library's waits return through a `setTimeout(0)`. When the thread
 * stalls for 1 ms or more between the two, that timer fires first. A test that
 * waits for the DOM and then reads focus, a reported overlay or a listener an
 * effect registers sees the state from before the effect. On a busy CI runner
 * that happens once in a few hundred runs.
 *
 * `DESKTOP_TEST_SCHEDULER_STALL_MS=<ms>` makes it happen every time: each
 * Scheduler task is followed, in the same event-loop phase, by a task that
 * blocks the thread for `<ms>`. Other `setImmediate` users (Node, the main
 * process code under test) are left alone. Unset or empty, this file changes
 * nothing.
 *
 * The Scheduler task is recognised by its function name, so a React upgrade
 * could stop this from matching anything. `ui/src/__tests__/schedulerStall.test.tsx`
 * fails the stall run when that happens.
 *
 * It is the first setup file because React's Scheduler keeps the
 * `setImmediate` it finds when React DOM is first imported.
 */
const STALLED = Symbol.for('evenfire.desktop.schedulerStall')

/** The function React's Scheduler posts for each task (scheduler/cjs/scheduler.*.js). */
const SCHEDULER_TASK_NAME = 'performWorkUntilDeadline'

type StallableSetImmediate = typeof setImmediate & { [STALLED]?: true }

function configuredSchedulerStallMs(): number {
  const raw = process.env.DESKTOP_TEST_SCHEDULER_STALL_MS
  if (raw === undefined || raw === '') return 0
  const ms = Number(raw)
  if (!Number.isFinite(ms) || ms < 0) {
    throw new Error(
      `DESKTOP_TEST_SCHEDULER_STALL_MS must be a number of milliseconds of 0 or more, got "${raw}"`
    )
  }
  return ms
}

const stallMs = configuredSchedulerStallMs()
const original = globalThis.setImmediate as StallableSetImmediate
// The real clock, taken before any test installs fake timers. Vitest's fake
// timers also freeze performance.now(), and a stall timed by the frozen clock
// would never end.
const realNow = performance.now.bind(performance)

// A worker that runs several files loads this file once per file; wrapping
// again would add one more stall each time.
if (stallMs > 0 && !original[STALLED]) {
  const stalled = (<TArgs extends unknown[]>(
    callback: (...args: TArgs) => void,
    ...args: TArgs
  ) => {
    const handle = original(callback, ...args)
    if (callback.name === SCHEDULER_TASK_NAME) {
      original(() => {
        const end = realNow() + stallMs
        while (realNow() < end) {
          // Blocks the thread, the way a busy runner does.
        }
      })
    }
    return handle
  }) as unknown as StallableSetImmediate
  stalled[STALLED] = true
  globalThis.setImmediate = stalled
}

export {}
