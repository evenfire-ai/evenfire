import { randomUUID } from 'node:crypto'
import { decodeJwtPayload } from '../../src/gfs/watchProtocol.js'
import { testSessionToken } from '../sessionTokens.js'
import type { Conn, FakeWatchServer } from './fakeWatchServer.js'

const ROTATION_OVERLAP_MS = 10_000
const EXP_TOLERANCE_MS = 5_000

type Row = {
  userId: string
  jti: string
  /** When each replaced token was replaced. */
  supersededAt: Map<string, number>
  revoked: boolean
}

/**
 * How control-api treats V2 sessions on the watch and on `/me`, as measured
 * against the real services:
 * - a renewal leaves an open stream alone, and so does ending one session; the
 *   server closes the stream at the `exp` of the token it was opened with;
 * - a watch request with an expired token is a 401 that revokes nothing, with
 *   no tolerance, while `/me` still accepts that token for 5 s;
 * - any request with a token replaced more than 10 s ago revokes the session.
 */
export class MeasuredSessions {
  private rows = new Map<string, Row>()
  /** Sessions revoked because a replaced token was presented. */
  reused: string[] = []

  constructor(
    private readonly now: () => number,
    private readonly ttlMs = 3_600_000
  ) {}

  private mint(userId: string, sid: string, jti: string): string {
    const iat = Math.floor(this.now() / 1000)
    return testSessionToken('measured', { userId, sid, jti, iat, exp: iat + this.ttlMs / 1000 })
  }

  signIn(userId: string): string {
    const [sid, jti] = [randomUUID(), randomUUID()]
    this.rows.set(sid, { userId, jti, supersededAt: new Map(), revoked: false })
    return this.mint(userId, sid, jti)
  }

  renew(token: string): string {
    const sid = String(decodeJwtPayload(token)?.sid)
    const row = this.rows.get(sid)!
    row.supersededAt.set(row.jti, this.now())
    row.jti = randomUUID()
    return this.mint(row.userId, sid, row.jti)
  }

  revoke(token: string): void {
    this.rows.get(String(decodeJwtPayload(token)?.sid))!.revoked = true
  }

  private expOf(token: string): number {
    return Number(decodeJwtPayload(token)?.exp) * 1000
  }

  private accepts(token: string, toleranceMs: number): boolean {
    const claims = decodeJwtPayload(token)
    const row = this.rows.get(String(claims?.sid))
    if (!row || row.revoked) return false
    if (this.now() >= this.expOf(token) + toleranceMs) return false
    if (claims?.jti === row.jti) return true
    const replaced = row.supersededAt.get(String(claims?.jti))
    if (replaced !== undefined && this.now() - replaced <= ROTATION_OVERLAP_MS) return true
    row.revoked = true
    this.reused.push(String(claims?.sid))
    return false
  }

  /** Whether `/me` answers 200 to `token`. */
  me(token: string): boolean {
    return this.accepts(token, EXP_TOLERANCE_MS)
  }

  /** The watch of `server` authenticates every request against these sessions. */
  guard(server: FakeWatchServer): this {
    const denied = { kind: 'error', status: 401, code: 'session_invalid' } as const
    server.getPolicy = rec => (this.accepts(rec.token, 0) ? { kind: 'ready' } : denied)
    server.putPolicy = rec => (this.accepts(rec.token, 0) ? { kind: 'accept' } : denied)
    return this
  }

  /** Closes the streams whose opening token has expired, as the registry's timer does. */
  closeExpired(server: FakeWatchServer): Conn[] {
    const expired = server.gets.filter(
      get => get.conn?.alive && this.now() >= this.expOf(get.token)
    )
    return expired.map(get => {
      server.frame({ type: 'stream.closing', reason: 'session_expired' }, get.conn)
      return get.conn!
    })
  }
}
