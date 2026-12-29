import { MAX_RENEWALS, ME_FRESH_MS, STEP_MS } from './constants'
import type { Turn } from './turn'
import type { SessionUser, StopCause, Verdict } from './types'

/** `null` for a body that does not say who it is: a 200 of a proxy proves nothing. */
export function userIn(body: unknown): SessionUser | null {
  const user = body as Partial<SessionUser> | null
  return typeof user?.id === 'string' && typeof user.email === 'string'
    ? (user as SessionUser)
    : null
}

/**
 * Finds out whether the session is alive, renewing it if its token expired. Only a token that `/me`
 * has just refused is renewed: renewing one still in force turns any late request into a reuse, and
 * the server closes the session.
 */
export async function resolveSession(
  turn: Turn,
  wall: () => number,
  stop: () => StopCause | null
): Promise<Verdict> {
  let renewal: 'none' | 'accepted' | 'refused' = 'none'
  let refused = false
  let askedAgain = false
  for (;;) {
    const before = stop()
    if (before) return { kind: 'stopped', cause: before }
    const askedAt = wall()
    const me = await turn.ask('GET', '/api/v1/me', STEP_MS)
    const after = stop()
    if (after) return { kind: 'stopped', cause: after }

    const user = me.status === 200 ? userIn(me.body) : null
    if (user) return { kind: 'live', me: user, refused }
    if (me.status !== 401) return { kind: 'unknown' }
    if (renewal === 'accepted') return { kind: 'rejected' }
    if (renewal === 'refused') return { kind: 'ended' }
    refused = true

    const age = wall() - askedAt
    if (age < 0 || age > ME_FRESH_MS) {
      // This page was stopped after asking: another one may have renewed since.
      if (askedAgain) return { kind: 'unknown' }
      askedAgain = true
      continue
    }
    // A renew cut short loses its cookie, so it only starts with its whole time ahead.
    if (turn.renewals === MAX_RENEWALS || turn.left() < STEP_MS) return { kind: 'unknown' }
    turn.renewals += 1
    const renewed = await turn.ask('POST', '/api/v1/auth/session/renew', STEP_MS)
    if (renewed.status === 200) renewal = 'accepted'
    else if (renewed.status === 401) renewal = 'refused'
    // Without an answer it may have rotated and lost the cookie: ask again right away, while the
    // server still returns the same successor for the old token.
    else if (renewed.status !== 0) return { kind: 'unknown' }
  }
}
