import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'

/**
 * Cross-service regression guard for the host-wake rate-limit budget
 * (config.hostWakeRlPerMin, bucket `host-wake:<hostRef>` in
 * routes/rpc-access/hosts.ts).
 *
 * Three legitimate caller classes share that single per-host bucket:
 *   1. rpc-proxy's wake-and-hold retrigger loop (the mechanism's own
 *      backstop) — rpc-proxy/src/services/wakeAndHold.ts,
 *   2. Desktop on-demand wakes — desktop-app/src/appService.ts (main-process
 *      wake cache) and desktop-app/ui/src/lib/hostWakeStore.ts (re-emission),
 *   3. real user messages.
 * The rate limiter is mounted BEFORE the route handler and the
 * hostWakeCoalesceWindowMs coalescer runs INSIDE the handler (it coalesces
 * annotation projections, not HTTP calls), so EVERY raw call consumes
 * budget. The default budget must therefore cover the mechanism's raw-call
 * worst case with headroom — otherwise correctness-critical message wakes
 * get starved by the backstop + desktop wake noise.
 *
 * The rpc-proxy/deploy constants below are hard-coded mirrors of:
 *   - RPC_PROXY_WAKE_RETRIGGER_MS default  → rpc-proxy/src/config.ts
 *   - RPC_PROXY_WAKE_MAX_HOLD_MS default   → rpc-proxy/src/config.ts
 *   - replicas: 2                          → deploy/base/rpc-proxy/rpc-proxy.yaml
 *   - WAKE_CACHE_TTL_MS, WAKE_FRESH_MIN_INTERVAL_MS → desktop-app/src/appService.ts
 *   - WAKE_REEMIT_AFTER_MS, WAKE_DEADLINE_MS and the one-shot re-emission
 *                                          → desktop-app/ui/src/lib/hostWakeStore.ts
 * and each mirror is verified against the live source file (same idiom as
 * deploy.channelReaderControlApiBoundary.test.ts), so changing the rpc-proxy
 * cadence without re-deriving this budget fails HERE, in control-api CI.
 */

// Hard-coded mirrors (source files named above).
const WAKE_RETRIGGER_MS = 15_000
const WAKE_MAX_HOLD_MS = 48_000
const RPC_PROXY_REPLICAS = 2
const DESKTOP_WAKE_CACHE_TTL_MS = 60_000
const DESKTOP_WAKE_FRESH_MIN_INTERVAL_MS = 5_000
const DESKTOP_WAKE_REEMIT_AFTER_MS = 45_000
const DESKTOP_WAKE_DEADLINE_MS = 90_000
const DESKTOP_CONCURRENT_DEVICES_BUDGET = 4

// Worst case of one device's automatic wakes of one host, in raw calls per
// minute. Every wake POST, fresh or not, refreshes the main-process cache, so a
// non-fresh wake (open, resume, explicit agent choice) only goes out when no
// wake of that host went out in the last WAKE_CACHE_TTL_MS:
//   intent:       1 (only as the first call of the window; a cached failure
//                 is not re-asked by a non-fresh caller)
//   availability: 1 (fresh; only while the store's phase is idle, and it arms
//                 the wake, so a second opening finds the host pending)
//   re-emission:  1 (fresh, WAKE_REEMIT_AFTER_MS after the arm; its own
//                 answer never re-arms, so it fires once per arm)
// The three line up only when the intent answer leaves the host idle (a
// failure): intent at 0, availability right after it, re-emission 45s later.
// Two user gestures add calls, like a message does:
//   Retry: at most 3 per click. From an offline idle chat its fresh wake can
//     leave the host idle (a failure), the reconcile then gets its
//     availability wake back, and that wake's arm re-emits once 45s later.
//     Clicks are gated while the wake or reconcile is in flight, and host
//     answers younger than WAKE_FRESH_MIN_INTERVAL_MS are reused.
//   Explicit pick of a held host: 1 fresh wake (verifyHostAccess); its
//     answer fills the cache, so the pick's own intent wake goes no further.
// A host that answers `not-stateless` breaks the availability line above: the
// answer clears the wake instead of arming it, so the host stays idle and every
// new opening of one of its chats (a user gesture, each with its own opening
// token) asks its own fresh availability wake. Only the main-process fresh floor
// spaces them: a host answer younger than WAKE_FRESH_MIN_INTERVAL_MS is reused.
// With no arm there is no re-emission, so that device's worst case is the intent
// wake plus one availability wake per floor interval.
const DEVICE_INTENT_CALLS_PER_MIN = Math.ceil(60_000 / DESKTOP_WAKE_CACHE_TTL_MS)
const DEVICE_AVAILABILITY_CALLS_PER_MIN = 1
const DEVICE_REEMIT_CALLS_PER_MIN = DESKTOP_WAKE_REEMIT_AFTER_MS < 60_000 ? 1 : 0
const DEVICE_AUTOMATIC_CALLS_PER_MIN =
  DEVICE_INTENT_CALLS_PER_MIN + DEVICE_AVAILABILITY_CALLS_PER_MIN + DEVICE_REEMIT_CALLS_PER_MIN
const DEVICE_NOT_STATELESS_OPENING_CALLS_PER_MIN = Math.floor(
  60_000 / DESKTOP_WAKE_FRESH_MIN_INTERVAL_MS
)
const DEVICE_WORST_CALLS_PER_MIN = Math.max(
  DEVICE_AUTOMATIC_CALLS_PER_MIN,
  DEVICE_INTENT_CALLS_PER_MIN + DEVICE_NOT_STATELESS_OPENING_CALLS_PER_MIN
)
const RETRY_CALLS_PER_CLICK = 3
const HELD_HOST_PICK_CALLS = 1

/**
 * Raw availability wakes of one device for openings of a `not-stateless` host
 * at `openingsMs`: an opening reuses the cached host answer while it is younger
 * than the fresh floor, otherwise it sends a new wake.
 */
function notStatelessAvailabilityCalls(openingsMs: number[]): number {
  let calls = 0
  let lastIssuedAt: number | undefined
  for (const at of openingsMs) {
    if (lastIssuedAt !== undefined && at - lastIssuedAt < DESKTOP_WAKE_FRESH_MIN_INTERVAL_MS) {
      continue
    }
    calls += 1
    lastIssuedAt = at
  }
  return calls
}

// Worst case of the wake-and-hold mechanism alone, in raw calls:
//   per instance: 1 initial + floor(maxHold / retrigger) retriggers = 4
//   fleet-wide:   x replicas (per-instance dedup, no cross-instance dedup) = 8
//   per minute:   8 calls / 48s = 10.0/min
const HOLD_CALLS_PER_INSTANCE = 1 + Math.floor(WAKE_MAX_HOLD_MS / WAKE_RETRIGGER_MS)
const HOLD_CALLS_FLEET = HOLD_CALLS_PER_INSTANCE * RPC_PROXY_REPLICAS
const MECHANISM_CALLS_PER_MIN = HOLD_CALLS_FLEET * (60_000 / WAKE_MAX_HOLD_MS)

const ENV_KEYS = [
  'CONTROL_API_HOST_WAKE_RL_PER_MIN',
  'CONTROL_API_HOST_WAKE_COALESCE_WINDOW_MS',
] as const

async function loadConfigWith(overrides: Partial<Record<(typeof ENV_KEYS)[number], string>>) {
  const originalValues = new Map<string, string | undefined>()
  for (const key of ENV_KEYS) {
    originalValues.set(key, process.env[key])
    delete process.env[key]
  }
  Object.assign(process.env, overrides)
  vi.resetModules()
  try {
    const mod = await import('../src/config.js')
    return mod.config
  } finally {
    for (const key of ENV_KEYS) {
      const value = originalValues.get(key)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function read(relativeFromThisFile: string): string {
  return readFileSync(new URL(relativeFromThisFile, import.meta.url), 'utf-8')
}

/** Fail-loud single-match extraction — a miss means the source moved. */
function extractOne(source: string, pattern: RegExp, label: string): string {
  const match = source.match(pattern)
  if (!match || match[1] === undefined) {
    throw new Error(`Could not extract ${label} with ${pattern} — re-derive the mirrors`)
  }
  return match[1]
}

describe('host-wake rate limit budget (cross-service derivation guard)', () => {
  afterEach(() => {
    vi.resetModules()
  })

  it('mirrors match the live rpc-proxy wake cadence defaults', () => {
    const rpcProxyConfig = read('../../rpc-proxy/src/config.ts')
    const retrigger = extractOne(
      rpcProxyConfig,
      /RPC_PROXY_WAKE_RETRIGGER_MS\s*\|\|\s*'(\d+)'/,
      'rpc-proxy wakeRetriggerMs default'
    )
    const maxHold = extractOne(
      rpcProxyConfig,
      /RPC_PROXY_WAKE_MAX_HOLD_MS\s*\|\|\s*'(\d+)'/,
      'rpc-proxy wakeMaxHoldMs default'
    )
    expect(Number(retrigger)).toBe(WAKE_RETRIGGER_MS)
    expect(Number(maxHold)).toBe(WAKE_MAX_HOLD_MS)
  })

  it('mirror matches the live rpc-proxy replica count', () => {
    const manifest = read('../../deploy/base/rpc-proxy/rpc-proxy.yaml')
    const replicas = extractOne(manifest, /^\s*replicas:\s*(\d+)\s*$/m, 'rpc-proxy replicas')
    expect(Number(replicas)).toBe(RPC_PROXY_REPLICAS)
  })

  it('mirrors match the live desktop wake cadence', () => {
    const appService = read('../../desktop-app/src/appService.ts')
    const wakeStore = read('../../desktop-app/ui/src/lib/hostWakeStore.ts')
    const ms = (source: string, name: string) =>
      Number(
        extractOne(source, new RegExp(`const ${name}\\s*=\\s*([\\d_]+)\\b`), name).replace(/_/g, '')
      )
    expect(ms(appService, 'WAKE_CACHE_TTL_MS')).toBe(DESKTOP_WAKE_CACHE_TTL_MS)
    expect(ms(appService, 'WAKE_FRESH_MIN_INTERVAL_MS')).toBe(DESKTOP_WAKE_FRESH_MIN_INTERVAL_MS)
    expect(ms(wakeStore, 'WAKE_REEMIT_AFTER_MS')).toBe(DESKTOP_WAKE_REEMIT_AFTER_MS)
    expect(ms(wakeStore, 'WAKE_DEADLINE_MS')).toBe(DESKTOP_WAKE_DEADLINE_MS)
    // The re-emission's own answer never re-arms: one re-emission per arm.
    extractOne(
      wakeStore,
      /if \(reason === '(reemit)'\) return 'none'/,
      'desktop one-shot wake re-emission'
    )
    // A not-stateless answer clears the wake: the host stays idle.
    extractOne(
      wakeStore,
      /if \(status === '(not-stateless)'\) return 'clear'/,
      'desktop not-stateless wake clear'
    )
    // A fresh caller reuses only a host answer younger than the fresh floor.
    extractOne(
      appService,
      /now - cached\.issuedAt < (WAKE_FRESH_MIN_INTERVAL_MS)\)/,
      'desktop fresh wake floor'
    )
  })

  it('default budget covers the derived worst case with headroom', async () => {
    const config = await loadConfigWith({})

    // Sanity-pin the derivation arithmetic itself.
    expect(HOLD_CALLS_PER_INSTANCE).toBe(4)
    expect(HOLD_CALLS_FLEET).toBe(8)
    expect(MECHANISM_CALLS_PER_MIN).toBeCloseTo(10.0, 3)
    // The cache window covers a whole minute, the re-emission lands inside
    // it, and the fresh floor sits well under the re-emission, which
    // therefore always goes out.
    expect(DESKTOP_WAKE_CACHE_TTL_MS).toBeGreaterThanOrEqual(60_000)
    expect(DESKTOP_WAKE_REEMIT_AFTER_MS).toBeLessThan(DESKTOP_WAKE_DEADLINE_MS)
    expect(DESKTOP_WAKE_FRESH_MIN_INTERVAL_MS).toBeLessThan(DESKTOP_WAKE_REEMIT_AFTER_MS)
    expect(DEVICE_AUTOMATIC_CALLS_PER_MIN).toBe(3)
    // Openings of a not-stateless host at 0/6/12/18s each pass the fresh floor:
    // four availability wakes, more than the single one an arming answer allows.
    expect(notStatelessAvailabilityCalls([0, 6_000, 12_000, 18_000])).toBe(4)
    // The densest schedule is bounded by the floor alone.
    expect(
      notStatelessAvailabilityCalls(Array.from({ length: 60 }, (_, second) => second * 1_000))
    ).toBe(DEVICE_NOT_STATELESS_OPENING_CALLS_PER_MIN)
    expect(DEVICE_NOT_STATELESS_OPENING_CALLS_PER_MIN).toBe(12)
    expect(DEVICE_WORST_CALLS_PER_MIN).toBe(13)

    // Invariant 1: >=3x the single-hold mechanism volume, so the backstop
    // alone can never come close to exhausting the bucket.
    expect(config.hostWakeRlPerMin).toBeGreaterThanOrEqual(3 * MECHANISM_CALLS_PER_MIN)

    // Invariant 2: one held wake + the worst-case desktop wakes of a few
    // concurrent devices (repeat openings of a not-stateless host included) +
    // one Retry click + one pick of a held host + at least one real message
    // must fit in a single minute. Summing the hold with not-stateless openings
    // over-counts (the hold only runs for a stateless host), which keeps it an
    // upper bound.
    expect(
      MECHANISM_CALLS_PER_MIN +
        DEVICE_WORST_CALLS_PER_MIN * DESKTOP_CONCURRENT_DEVICES_BUDGET +
        RETRY_CALLS_PER_CLICK +
        HELD_HOST_PICK_CALLS +
        1
    ).toBe(67)
    expect(config.hostWakeRlPerMin).toBeGreaterThanOrEqual(
      MECHANISM_CALLS_PER_MIN +
        DEVICE_WORST_CALLS_PER_MIN * DESKTOP_CONCURRENT_DEVICES_BUDGET +
        RETRY_CALLS_PER_CLICK +
        HELD_HOST_PICK_CALLS +
        1
    )
  })

  it('defaults host wake rate limit to the authenticated 150/min budget', async () => {
    const config = await loadConfigWith({})

    expect(config.hostWakeRlPerMin).toBe(150)
  })

  it.each(['0', '-1', '1.5', 'nope'])('rejects invalid host wake budget %s', async value => {
    await expect(loadConfigWith({ CONTROL_API_HOST_WAKE_RL_PER_MIN: value })).rejects.toThrow(
      'CONTROL_API_HOST_WAKE_RL_PER_MIN must be a positive integer'
    )
  })

  it('accepts the host wake rate limit environment override', async () => {
    const config = await loadConfigWith({ CONTROL_API_HOST_WAKE_RL_PER_MIN: '5' })

    expect(config.hostWakeRlPerMin).toBe(5)
  })

  it('keeps the coalescence window default independent of the budget change', async () => {
    const config = await loadConfigWith({})

    expect(config.hostWakeCoalesceWindowMs).toBe(2000)
  })
})
