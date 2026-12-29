import { pool } from '../db.js'
import type { ExternalChannelMedium } from './externalChannelMediumAdapters.js'

/**
 * The pause of a channel's email lookups after a failed one. A lookup that
 * fails, or that finds the email permission missing, writes one row per channel
 * and medium in `external_channel_lookup_pauses`; until `paused_until` no
 * request of that channel calls the provider. After it, one request at a time
 * claims the row and calls again (the probe).
 *
 * A caller enters the gate, looks the sender up unless it is paused, and then
 * settles with the gate it got. Every statement commits on its own, because no
 * transaction may stay open during a provider call. Every time is the
 * database's `now()`, so replicas compare one clock. A database error
 * propagates: the caller must not call the provider without an answer.
 */
export type LookupPauseCause = 'failed' | 'permission_missing'

export type LookupGate =
  | { state: 'open' }
  /** `claim`: the row's `updated_at` as text; a JS Date would drop its microseconds. */
  | { state: 'probe'; claim: string }
  | { state: 'paused'; cause: LookupPauseCause }

/** Longer than one lookup: two provider calls of at most 3 s and the token read. */
const PROBE_HOLD = "interval '10 seconds'"
const DEFAULT_PAUSE_SECONDS = 60
const MAX_PAUSE_SECONDS = 600

export async function enterLookupGate(
  ref: string,
  medium: ExternalChannelMedium
): Promise<LookupGate> {
  const read = await pool.query(
    `SELECT cause, paused_until > now() AS live
       FROM external_channel_lookup_pauses
      WHERE communication_channel_ref = $1 AND medium = $2`,
    [ref, medium]
  )
  const row = read.rows[0] as { cause: LookupPauseCause; live: boolean } | undefined
  if (!row) return { state: 'open' }
  if (row.live) return { state: 'paused', cause: row.cause }

  const claimed = await pool.query(
    `UPDATE external_channel_lookup_pauses
        SET paused_until = now() + ${PROBE_HOLD}, updated_at = now()
      WHERE communication_channel_ref = $1 AND medium = $2 AND paused_until <= now()
      RETURNING updated_at::text AS claim`,
    [ref, medium]
  )
  const probe = claimed.rows[0] as { claim: string } | undefined
  // No row: another request claimed the pause, or ended it, since the read.
  return probe ? { state: 'probe', claim: probe.claim } : { state: 'paused', cause: row.cause }
}

/**
 * Records what the lookup behind `gate` found. `failure` is null for every
 * outcome that does not pause the channel.
 *
 * A failure keeps the later of the stored and the new end. Without a failure
 * only a probe ends the pause, and only while the row still has its claim: a
 * probe that outlasted its hold must not delete the pause a later request wrote.
 */
export async function settleLookup(params: {
  ref: string
  medium: ExternalChannelMedium
  gate: Exclude<LookupGate, { state: 'paused' }>
  failure: { cause: LookupPauseCause; retryAfterSeconds: number | null } | null
}): Promise<void> {
  const { ref, medium, gate, failure } = params
  if (failure) {
    await pool.query(
      `INSERT INTO external_channel_lookup_pauses AS pause
         (communication_channel_ref, medium, paused_until, cause, updated_at)
       VALUES ($1, $2, now() + make_interval(secs => $3), $4, now())
       ON CONFLICT (communication_channel_ref, medium)
       DO UPDATE SET paused_until = GREATEST(pause.paused_until, EXCLUDED.paused_until),
                     cause = EXCLUDED.cause,
                     updated_at = EXCLUDED.updated_at`,
      [ref, medium, pauseSeconds(failure.retryAfterSeconds), failure.cause]
    )
    return
  }
  if (gate.state === 'open') return
  await pool.query(
    `DELETE FROM external_channel_lookup_pauses
      WHERE communication_channel_ref = $1 AND medium = $2 AND updated_at = $3::timestamptz`,
    [ref, medium, gate.claim]
  )
}

/**
 * The wait is provider input, so it is bounded: at most ten minutes, and a
 * value that is not a positive integer counts as no value.
 */
function pauseSeconds(retryAfterSeconds: number | null): number {
  if (retryAfterSeconds === null || !Number.isInteger(retryAfterSeconds) || retryAfterSeconds < 1) {
    return DEFAULT_PAUSE_SECONDS
  }
  return Math.min(retryAfterSeconds, MAX_PAUSE_SECONDS)
}
