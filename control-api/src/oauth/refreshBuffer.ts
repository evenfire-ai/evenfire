/**
 * Reactive refresh buffer (Br): a stored access token is treated as stale, and
 * refreshed on demand, once it is within this window of expiry. The default when
 * a caller passes no `refreshBufferMs`. Exported so the proactive buffer (Bp) can
 * be validated `Bp > Br` at config load (mini-spec L §3) against the SAME source
 * of truth the reactive path uses — never a re-typed literal.
 *
 * It has a module of its own, without imports, because `config.ts` reads it. The
 * other OAuth modules load `db.ts`, which needs a finished `config`.
 */
export const REACTIVE_REFRESH_BUFFER_MS = 60_000
