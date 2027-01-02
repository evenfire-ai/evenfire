import {
  FakeSessionServer,
  type Reply,
  type ServerDrift,
  claimsOf,
  noFaults,
} from './fakeSessionServer.js'
import type { ServerDriver } from './sessionServerConformance.js'
import { SimClock } from './simClock.js'

/** What the ingress in front of the edge holds of a body before it forwards the request. */
export const INGRESS_BUFFER_BYTES = 1024 * 1024

/**
 * How long after the dispatch the server checks the token of a request with a body. The edge
 * forwards the headers at once (`bufferBytes` 0); the ingress first waits for its buffer or for
 * the whole body.
 */
export function tokenCheckDelayMs(
  bodyBytes: number,
  bytesPerSecond: number,
  bufferBytes: number,
  latencyMs: number
): number {
  return latencyMs + (Math.min(bodyBytes, bufferBytes) / bytesPerSecond) * 1000
}

/** The conformance scenarios over `FakeSessionServer`; no real time passes. */
export function fakeSessionServerDriver(drift?: ServerDrift): ServerDriver {
  // Off the second boundary, as a real clock almost always is.
  const clock = new SimClock(Date.UTC(2026, 11, 22, 12) + 437)
  const server = new FakeSessionServer(() => clock.serverNow(), { drift })
  let users = 0
  const answer = async (reply: Reply) => reply
  const advance = (ms: number) => clock.moveTo(clock.monoNow() + Math.max(0, ms))
  return {
    name: 'fake',
    async issue() {
      const token = server.issue(`user-${(users += 1)}`)
      const { sid, jti } = claimsOf(token)
      return { token, sid, jti }
    },
    async twoLogins() {
      const user = `user-${(users += 1)}`
      return [server.issue(user), server.issue(user)]
    },
    renew: token => answer(server.renew(token)),
    me: token => answer(server.me(token)),
    logout: token => answer(server.logout(token)),
    protectedRoute: token => answer(server.protectedRoute(token)),
    login: () => answer(server.login(`user-${(users += 1)}`)),
    async fault(fault) {
      Object.assign(server.faults, noFaults(), {
        credentialRefused: fault === 'credentialRefused',
        minimumVersion: fault === 'minimumVersion',
        policyOff: fault === 'issuanceOff' ? 'issuance' : null,
        databaseDown: fault === 'databaseDown',
      })
    },
    async row(sid) {
      const row = server.rows.get(sid)!
      return {
        currentJti: row.currentJti,
        priorJti: row.priorJti,
        priorJtiExpiresAtMs: row.priorJtiExpiresAtMs,
        revoked: row.revocationReason !== null,
        reason: row.revocationReason,
        sv: row.sv,
      }
    },
    backdate: async (token, secondsAgo) => server.backdate(token, secondsAgo),
    now: () => clock.serverNow(),
    async sleepUntil(ms) {
      advance(ms - clock.serverNow())
    },
    async slowBody(token, sid, { totalBytes, chunk, everyMs }) {
      const start = clock.serverNow()
      advance(tokenCheckDelayMs(totalBytes, (chunk / everyMs) * 1000, 0, 20))
      const accepted = server.protectedRoute(token).status === 200
      const validatedAtMs = accepted ? clock.serverNow() - start : -1
      server.renew(token)
      advance((totalBytes / chunk) * everyMs)
      return { validatedAtMs, revokedAfter: server.rows.get(sid)!.revocationReason !== null }
    },
    async stopControlApi() {
      server.faults.controlApiDown = true
    },
  }
}
