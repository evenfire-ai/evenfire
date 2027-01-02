import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Pool } from 'pg'
import { externalSessionPurposes } from './helpers/externalSessionPurposes.js'
import {
  type SessionUser,
  type UserSessionV2World,
  createUserSessionV2World,
  sleep,
  userSessionV2Database,
} from './helpers/userSessionV2World.js'
import './realPostgres.requirement.ts'

// Scenarios of the V2 session contract that need one exact order, on the real routes and Postgres.
// The property suite explores the orders; each of these fixes the one a change was made for.

// The configuration is fixed for the life of a process, and one scenario turns V2 off while a
// session lives. Turned on, the policy is the one of the deployment.
const v2Issuance = vi.hoisted(() => ({ on: true }))

vi.mock('../src/services/access/userAccessRuntimePolicy.js', async importOriginal => {
  const actual =
    await importOriginal<typeof import('../src/services/access/userAccessRuntimePolicy.js')>()
  const { configuredUserAccessIntent } = await import('../src/services/access/userAccessPolicy.js')
  return {
    ...actual,
    resolveEffectiveUserAccessPolicy: (
      options?: Parameters<typeof actual.resolveEffectiveUserAccessPolicy>[0]
    ) =>
      actual.resolveEffectiveUserAccessPolicy(
        v2Issuance.on
          ? options
          : { ...options, intent: { ...configuredUserAccessIntent, sessionV2Issuance: false } }
      ),
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip
const DAY = 86_400

describeRealPostgres('V2 user session scenarios', () => {
  let w: UserSessionV2World
  let adminPool: Pool | undefined
  const database = userSessionV2Database()
  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    w = await createUserSessionV2World(adminUrl!, database)
  }, 120_000)
  afterAll(async () => {
    try {
      await w?.close()
      await adminPool?.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
    } finally {
      await adminPool?.end()
    }
  })

  const ask = (route: Parameters<UserSessionV2World['send']>[0], token: string, o = {}) =>
    w.send(route, token, w.newFlow(o)).reply
  const row = async (u: SessionUser, sid: string) =>
    (await w.rows(u.userId)).find(r => r.sid === sid)
  const reason = async (u: SessionUser, sid: string) => (await row(u, sid))?.revocation_reason
  /** The whole row, to tell that nothing in it changed. */
  const stored = async (sid: string) =>
    (await w.side.query(`SELECT * FROM external_user_sessions WHERE sid = $1`, [sid])).rows[0]
  const expired = (token: string) => w.sign(w.claimsOf(token), { ago: 3_700 })
  async function session() {
    const u = await w.newUser()
    const a = await w.login(u)
    return { u, a, sid: w.claimsOf(a).sid }
  }

  it('decides a renewal once when the overlap ends before a second transaction could start', async () => {
    const s = await session()
    expect((await ask('renew', s.a)).status).toBe(200)
    let atGate!: () => void
    const reached = new Promise<void>(r => (atGate = r))
    let open!: () => void
    const gate = new Promise<void>(r => (open = r))
    let n = 0
    const q = w.send(
      'renew',
      expired(s.a),
      w.newFlow({
        gate: async () => {
          n += 1
          if (n < 2) return
          atGate()
          await gate
        },
      })
    )
    // One transaction answers; a second one would find the overlap over and revoke.
    await Promise.race([q.reply, reached])
    await w.age(w.side, s.u.userId, 13)
    open()
    expect((await q.reply).status).toBe(200)
    expect(q.flow.txs).toHaveLength(1)
    expect(await reason(s.u, s.sid)).toBeNull()
  })

  it('reads the clock after the lock: an overlap that ends during the wait is over', async () => {
    // Real time, unlike the model: moving the row instead of the clock cannot tell the two reads.
    const s = await session()
    expect((await ask('renew', s.a)).status).toBe(200)
    const hold = await w.holdRows(s.u.userId)
    const end = await hold.client.query(
      `UPDATE external_user_sessions
          SET prior_jti_expires_at = date_trunc('second', clock_timestamp()) + interval '1 second'
        WHERE sid = $1 RETURNING prior_jti_expires_at::text AS t`,
      [s.sid]
    )
    let over = false
    const q = w.send('renew', s.a)
    void q.reply.finally(() => (over = true))
    expect(await w.parked(q.flow, () => over)).toBe('lock')
    const passed = async () =>
      (
        await w.side.query(
          `SELECT date_trunc('second', clock_timestamp()) > $1::timestamptz AS p`,
          [end.rows[0].t]
        )
      ).rows[0].p
    expect(await passed()).toBe(false)
    while (!(await passed())) await sleep(20)
    await hold.release()
    expect((await q.reply).status).toBe(401)
    expect(await reason(s.u, s.sid)).toBe('representation_reuse')
  })

  /** Renews with the prior token `seconds` after the rotation that replaced it. */
  async function renewPriorAfter(seconds: number) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const s = await session()
      const successor = await ask('renew', s.a)
      expect(successor.status).toBe(200)
      await w.age(w.side, s.u.userId, seconds)
      const reply = await ask('renew', s.a)
      const at = await w.side.query(
        `SELECT extract(epoch FROM date_trunc('second', clock_timestamp()) - current_issued_at)::int
                AS elapsed
           FROM external_user_sessions WHERE sid = $1`,
        [s.sid]
      )
      // A slow machine can carry the request into the next seconds: only this one is the case.
      if (at.rows[0].elapsed > seconds + 1) continue
      return { ...s, successor, reply }
    }
    throw new Error(`no renewal was answered ${seconds} s after its rotation`)
  }

  it('honours the prior token 9 s after the rotation and takes it for reuse at 12 s', async () => {
    const within = await renewPriorAfter(9)
    expect(within.reply.status).toBe(200)
    expect(w.claimsOf(within.reply.body.token).jti).toBe(
      w.claimsOf(within.successor.body.token).jti
    )
    expect(await reason(within.u, within.sid)).toBeNull()

    const past = await renewPriorAfter(12)
    expect(past.reply.status).toBe(401)
    expect(await reason(past.u, past.sid)).toBe('representation_reuse')
  })

  it('reports what the returned token has left, on the database clock', async () => {
    const s = await session()
    const b = await ask('renew', s.a)
    expect(b.body.expiresInSeconds).toBe(3_600)
    await w.age(w.side, s.u.userId, 5)
    const again = await ask('renew', s.a)
    expect(w.claimsOf(again.body.token).jti).toBe(w.claimsOf(b.body.token).jti)
    expect(again.body.expiresInSeconds).toBeLessThanOrEqual(3_595)
    expect(again.body.expiresInSeconds).toBeGreaterThanOrEqual(3_590)
    // The retry with the prior token is not a use of the session; renewing with the current one is.
    expect((await row(s.u, s.sid))!.used_ago).toBeGreaterThanOrEqual(5)

    const current = await ask('renew', b.body.token)
    expect(w.claimsOf(current.body.token).jti).toBe(w.claimsOf(b.body.token).jti)
    expect(current.body.expiresInSeconds).toBeLessThanOrEqual(3_595)
    expect(current.body.expiresInSeconds).toBeGreaterThanOrEqual(3_590)
    expect((await row(s.u, s.sid))!.used_ago).toBeLessThan(5)
  })

  it('refuses a token issued in the future, and leaves the row', async () => {
    const s = await session()
    const before = await stored(s.sid)
    const future = w.sign(w.claimsOf(s.a), { ago: -10 })
    expect((await ask('renew', future)).status).toBe(401)
    expect(await stored(s.sid)).toEqual(before)
  })

  it('renews to the end of the absolute limit, which the idle limit never passes', async () => {
    const s = await session()
    let token = s.a
    // From day 16 on, 14 more idle days would pass day 30.
    for (const days of [8, 8, 8, 5]) {
      await w.age(w.side, s.u.userId, days * DAY)
      const r = await ask('renew', w.sign(w.claimsOf(token), { ago: days * DAY }))
      expect(r.status).toBe(200)
      token = r.body.token
      const limits = await w.side.query(
        `SELECT idle_expires_at <= absolute_expires_at AS within
           FROM external_user_sessions WHERE sid = $1`,
        [s.sid]
      )
      expect(limits.rows[0].within).toBe(true)
    }
    await w.age(w.side, s.u.userId, 2 * DAY)
    const r = await ask('renew', w.sign(w.claimsOf(token), { ago: 2 * DAY }))
    expect(r.status).toBe(401)
    expect(await reason(s.u, s.sid)).toBe('absolute_expired')
  })

  it('refuses to renew with V2 turned off, and leaves the row', async () => {
    const s = await session()
    const current = (await ask('renew', s.a)).body.token as string
    await w.age(w.side, s.u.userId, 60)
    const before = await stored(s.sid)
    v2Issuance.on = false
    try {
      for (const token of [current, expired(current), s.a, expired(s.a)]) {
        expect((await ask('renew', token)).status).toBe(401)
        expect(await stored(s.sid)).toEqual(before)
      }
    } finally {
      v2Issuance.on = true
    }
    expect((await ask('renew', current)).status).toBe(200)
  })

  it('does not lengthen the session with a logout whose second transaction fails', async () => {
    const s = await session()
    await w.age(w.side, s.u.userId, 13 * DAY)
    const before = await stored(s.sid)
    const r = await ask('logout', expired(s.a), { failTx: 1 })
    expect(r.status).toBe(503)
    expect(await stored(s.sid)).toEqual(before)
    expect((await row(s.u, s.sid))!.revoked).toBe(false)
  })

  it('judges the token of a logout again in its second transaction', async () => {
    const s = await session()
    expect((await ask('renew', s.a)).status).toBe(200)
    let atGate!: () => void
    const reached = new Promise<void>(r => (atGate = r))
    let open!: () => void
    const gate = new Promise<void>(r => (open = r))
    let n = 0
    const q = w.send(
      'logout',
      s.a,
      w.newFlow({
        gate: async () => {
          n += 1
          if (n < 2) return
          atGate()
          await gate
        },
      })
    )
    await Promise.race([q.reply, reached])
    expect(await reason(s.u, s.sid)).toBeNull()
    await w.age(w.side, s.u.userId, 13)
    open()
    const r = await q.reply
    expect([r.status, r.body]).toEqual([200, { revoked: false }])
    expect(await reason(s.u, s.sid)).toBe('representation_reuse')
  })

  it('answers an uncertain COMMIT with the session code and leaves the successor in the row', async () => {
    const s = await session()
    const r = await ask('renew', expired(s.a), { cutTx: 0, sid: s.sid })
    expect([r.status, r.body.error, r.headers.get('retry-after')]).toEqual([
      503,
      'session_backend_unavailable',
      '2',
    ])
    const after = await row(s.u, s.sid)
    expect(after!.prior_jti).toBe(w.claimsOf(s.a).jti)
    const again = await ask('renew', expired(s.a))
    expect(w.claimsOf(again.body.token).jti).toBe(after!.current_jti)
  })

  it('retires a user after the renewal that already waits for the row, whose token no route accepts', async () => {
    const s = await session()
    const hold = await w.holdRows(s.u.userId)
    let over = false
    const q = w.send('renew', s.a)
    void q.reply.finally(() => (over = true))
    expect(await w.parked(q.flow, () => over)).toBe('lock')
    const flow = w.newFlow()
    let done = false
    const retirement = w.run(flow, () => w.retire(s.u.userId, true)).finally(() => (done = true))
    expect(await w.parked(flow, () => done)).toBe('lock')
    await hold.release()
    const r = await q.reply
    expect(r.status).toBe(200)
    await retirement
    expect(await reason(s.u, s.sid)).toBe('member_removed')
    for (const route of ['use', 'renew', 'logout'] as const) {
      expect((await ask(route, r.body.token)).status, route).toBe(401)
    }
  })

  it('lets the 21st login close the session that is being renewed', async () => {
    const s = await session()
    await w.age(w.side, s.u.userId, 60)
    for (let i = 0; i < 19; i += 1) await w.login(s.u)
    const hold = await w.holdRows(s.u.userId)
    let over = false
    const q = w.send('renew', s.a)
    void q.reply.finally(() => (over = true))
    expect(await w.parked(q.flow, () => over)).toBe('lock')
    const flow = w.newFlow()
    let done = false
    const login = w.run(flow, () => w.login(s.u)).finally(() => (done = true))
    expect(await w.parked(flow, () => done)).toBe('lock')
    await hold.release()
    expect((await q.reply).status).toBe(200)
    await login
    expect(await reason(s.u, s.sid)).toBe('session_limit')
  })

  it('agrees with the observer in the last second of the overlap, and names the token presented', async () => {
    const { observeExternalSessionCurrentness } =
      await import('../src/services/auth/externalSessionCurrentnessObserver.js')
    const { authenticateExternalUserSession } =
      await import('../src/services/auth/externalSessionAuthentication.js')
    let s = await session()
    for (;;) {
      expect((await ask('renew', s.a)).status).toBe(200)
      const auth = await authenticateExternalUserSession(s.a, { purpose: 'protected' })
      if (auth.status !== 'authenticated') throw new Error('the prior token did not authenticate')
      expect(auth.claims.jti).toBe(w.claimsOf(s.a).jti)
      const at = await w.side.query(
        `UPDATE external_user_sessions SET prior_jti_expires_at = date_trunc('second', clock_timestamp())
          WHERE sid = $1 RETURNING prior_jti_expires_at::text AS t`,
        [s.sid]
      )
      await sleep(20)
      const seen = await observeExternalSessionCurrentness(auth)
      const accepted = await w.sessions.validateUserSessionClaims(w.claimsOf(s.a))
      const same = await w.side.query(
        `SELECT date_trunc('second', clock_timestamp()) = $1::timestamptz AS same`,
        [at.rows[0].t]
      )
      // Both answers count only if the database clock is still in that second.
      if (!same.rows[0].same) {
        s = await session()
        continue
      }
      expect([accepted.status, seen.status]).toEqual(['valid', 'current'])
      break
    }
  })

  it('keeps the session live for authorization through the last second of the overlap', async () => {
    const { AccessExecutionBudget } =
      await import('../src/services/access/accessExecutionBudget.js')
    const { loadPrincipalAuthoritySnapshot } =
      await import('../src/services/access/principalAuthoritySnapshot.js')
    const s = await session()
    expect((await ask('renew', s.a)).status).toBe(200)
    const { sid, jti, sv } = w.claimsOf(s.a)
    const client = await w.side.connect()
    /** With the prior token, `after` whole seconds past the second its overlap ends in. */
    const live = async (after: number) => {
      await client.query(
        `UPDATE external_user_sessions
            SET prior_jti_expires_at = date_trunc('second', NOW()) - make_interval(secs => $2)
          WHERE sid = $1`,
        [sid, after]
      )
      const budget = AccessExecutionBudget.create('action')
      try {
        const snapshot = await loadPrincipalAuthoritySnapshot({
          db: client,
          budget,
          session: { contract: 'v2', userId: s.u.userId, sid, jti, sessionVersion: sv },
        })
        return snapshot!.sessionLive
      } finally {
        budget.close()
      }
    }
    try {
      // NOW() does not move inside a transaction, so the answers do not depend on when this runs.
      await client.query('BEGIN')
      expect([await live(0), await live(1), await live(2)]).toEqual([true, false, false])
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })

  describe('an expired token anywhere but the renewal and the logout', () => {
    type Presented = { token: string; user: SessionUser; teamId: string }
    /** Whether each request that authenticates for a purpose accepted the session presented. */
    const REQUESTS: Record<string, Record<string, (p: Presented) => Promise<boolean>>> = {
      protected: {
        'GET /external/access/capabilities': p => accepted('use', p),
        'POST /external/auth/sessions/revoke-all': p => accepted('revokeAll', p),
      },
      verify: { 'POST /external/auth/verify': p => accepted('verify', p) },
      switch: {
        'POST /external/auth/session-token': p =>
          accepted('switchTeam', p, { ...p.user, teamId: p.teamId, role: 'member' }),
      },
      rpc_legacy: {
        'POST /external/rpc/token': p =>
          accepted('rpcToken', p, { sessionToken: p.token, scopes: [], hostRefs: ['none'] }),
      },
      // No route asks for it today.
      workflow_user: {
        'the authentication boundary': async p => {
          const { authenticateExternalUserSession } =
            await import('../src/services/auth/externalSessionAuthentication.js')
          const a = await authenticateExternalUserSession(p.token, { purpose: 'workflow_user' })
          return a.status === 'authenticated'
        },
      },
    }
    const purposes = externalSessionPurposes().filter(p => p !== 'revoke_cleanup')

    async function accepted(
      route: Parameters<UserSessionV2World['send']>[0],
      p: Presented,
      body?: Record<string, unknown>
    ) {
      const { status } = await w.send(route, p.token, w.newFlow(), body).reply
      // Past the authentication, a request may still be refused for what it asks.
      expect([200, 401, 403]).toContain(status)
      return status !== 401
    }
    async function member() {
      const s = await session()
      const team = await w.side.query(
        `INSERT INTO teams (name) VALUES ('session v2') RETURNING id::text AS id`
      )
      const teamId = team.rows[0].id as string
      await w.side.query(
        `INSERT INTO team_members (team_id, user_id, role, status)
         VALUES ($1, $2, 'member', 'active')`,
        [teamId, s.u.userId]
      )
      return { ...s, teamId }
    }

    it('covers every purpose the boundary declares', () => {
      expect(Object.keys(REQUESTS).sort()).toEqual([...purposes].sort())
    })

    const cases = purposes.flatMap(purpose =>
      Object.entries(REQUESTS[purpose] ?? {}).flatMap(([name, request]) =>
        (['current', 'superseded'] as const).map(which => ({ which, purpose, name, request }))
      )
    )
    it.each(cases)('$which, for $purpose: $name', async ({ which, request }) => {
      const s = await member()
      const present = (token: string) => request({ token, user: s.u, teamId: s.teamId })
      const current = (await ask('renew', s.a)).body.token as string
      await w.age(w.side, s.u.userId, 3_700)
      const before = await stored(s.sid)
      expect(before.revoked_at).toBeNull()

      const refused = !(await present(expired(which === 'current' ? current : s.a)))
      expect({ refused, row: await stored(s.sid) }).toEqual({ refused: true, row: before })

      // The same request with an unexpired token gets in: the expiry is what refused it.
      expect(await present(w.sign(w.claimsOf(current)))).toBe(true)
    })
  })
})
