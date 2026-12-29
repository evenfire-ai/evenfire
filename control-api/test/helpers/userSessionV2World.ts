import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Pool, type PoolClient } from 'pg'
import type { UserSessionV2Claims } from '../../src/utils/auth/userSessionV2Token.js'
import { endPoolAndWaitForClients } from './realPostgresTeardown.js'

// Shared real stack for the V2 user-session tests: the real control-api routes on a real Postgres,
// where a test decides when each transaction of a request starts, holds the session row from a
// second connection, fails a transaction, or cuts the connection after the server applied a COMMIT.
//
// Every request runs under a flow. The flow gates and stamps the transactions the request opens, so
// a model can tell how many it used and in which interval each of them can have taken effect.
//
// Postgres' clock never moves. Time passes by moving every instant of the user's rows into the past
// and by signing a presented token with the real signer and an `iat` moved by the same amount.

export const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

let ticks = 0
/** One counter over every stamp, to order events of different flows. */
export const tick = () => ++ticks

export type Tx = {
  /** When the transaction got its connection and when it ended. */
  enter: number | null
  exit: number | null
  exitWall: number | null
  committed: boolean
  pid: number
  /** Statements that write external_user_sessions. */
  writes: string[]
  /** The current jti left by a transaction whose COMMIT was applied and never acknowledged. */
  appliedJti?: string | null
}

export type Flow = {
  id: string
  txs: Tx[]
  gate: ((label: string) => Promise<unknown>) | null
  waiting: boolean
  /** Index of the transaction whose connection attempt fails. */
  failTx?: number
  /** Index of the transaction whose COMMIT is applied but never acknowledged. */
  cutTx?: number
  sid?: string
}

export type Reply = { status: number; body: any; headers: Headers }

const flows = new AsyncLocalStorage<Flow>()
const registered = new Map<string, Flow>()

function connectionReset(): Error {
  return Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
}

/** Turned off, the policy is the one the configuration compiles with V2 issuance disabled. */
export const v2Issuance = { on: true }

/** The real policy compiler with V2 issuance on, for `vi.mock` of the runtime policy. */
export async function v2IssuancePolicyModule(
  importOriginal: () => Promise<
    typeof import('../../src/services/access/userAccessRuntimePolicy.js')
  >
) {
  const real = await importOriginal()
  const p = await import('../../src/services/access/userAccessPolicy.js')
  const compile = (sessionV2Issuance: boolean) =>
    p.compileUserAccessPolicy(
      { ...p.configuredUserAccessIntent, sessionV2Issuance },
      { ...p.reconstructionReadiness, sessionV2Issuance: 'ready' }
    )
  const [on, off] = [compile(true), compile(false)]
  return { ...real, resolveEffectiveUserAccessPolicy: async () => (v2Issuance.on ? on : off) }
}

export type Row = {
  sid: string
  session_version: number
  current_jti: string
  prior_jti: string | null
  revocation_reason: string | null
  revoked: boolean
  /** Seconds, against the database clock at the read. */
  used_ago: number
  idle_in: number
  absolute_in: number
  issued_ago: number
}

export const userSessionV2Database = () =>
  `control_api_session_v2_${randomBytes(6).toString('hex')}`

/** The suite owns the database: it creates it before this call and drops it after `close`. */
export async function createUserSessionV2World(adminUrl: string, database: string) {
  const url = new URL(adminUrl)
  url.pathname = `/${database}`
  const connectionString = url.toString()
  const previousEnv = process.env.CONTROL_API_PG_CONNECTION_STRING
  process.env.CONTROL_API_PG_CONNECTION_STRING = connectionString

  const dbModule = await import('../../src/db.js')
  const corePool = dbModule.pool as unknown as Pool
  const limiterPool = dbModule.rateLimitPool as unknown as Pool
  if (
    (corePool as unknown as { options: { connectionString?: string } }).options.connectionString !==
    connectionString
  ) {
    throw new Error('src/db.ts was evaluated before this world set its database')
  }
  corePool.on('error', () => {})
  limiterPool.on('error', () => {})
  const migrationPool = new Pool({ connectionString })
  await dbModule.initDb({ connect: () => migrationPool.connect() })
  await endPoolAndWaitForClients(migrationPool)
  /** The test's own connections: observation, fixtures and the held rows. */
  const side = new Pool({ connectionString, max: 6 })
  side.on('error', () => {})

  const { config } = await import('../../src/config.js')
  // The model presents far more requests per minute than one client may.
  Object.assign(config, {
    approvalRlExternalClientIpPerMin: 1e8,
    approvalRlExternalEdgePerMin: 1e8,
  })
  const { createApp } = await import('../../src/app.js')
  const { MockGateway } = await import('../mockGateway.js')
  const sessions = await import('../../src/services/auth/userSessionService.js')
  const issuance = await import('../../src/services/auth/externalSessionIssuance.js')
  const runtimePolicy = await import('../../src/services/access/userAccessRuntimePolicy.js')
  const tokens = await import('../../src/utils/auth/userSessionV2Token.js')
  const directoryUsers = await import('../../src/services/directory/users.js')

  // ─── Transactions of a flow ──────────────────────────────────────────────
  const connect = corePool.connect.bind(corePool)
  async function flowConnect(flow: Flow): Promise<PoolClient> {
    const index = flow.txs.length
    const tx: Tx = {
      enter: null,
      exit: null,
      exitWall: null,
      committed: false,
      pid: 0,
      writes: [],
    }
    flow.txs.push(tx)
    if (flow.gate) {
      flow.waiting = true
      await flow.gate(`${flow.id}:tx${index}`)
      flow.waiting = false
    }
    if (flow.failTx === index) {
      tx.enter = tick()
      tx.exit = tick()
      tx.exitWall = Date.now()
      throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
    }
    const client = await connect()
    tx.pid = (client as unknown as { processID: number }).processID
    tx.enter = tick()
    const query = client.query.bind(client) as (text: string, values?: unknown[]) => Promise<any>
    const finish = (committed: boolean) => {
      if (tx.exit !== null) return
      tx.exit = tick()
      tx.exitWall = Date.now()
      tx.committed = committed
    }
    const own = client as unknown as { query?: unknown; release: (e?: unknown) => void }
    own.query = async (text: string, values?: unknown[]) => {
      if (/(UPDATE|INSERT INTO|DELETE FROM)\s+external_user_sessions/.test(text)) {
        tx.writes.push(text)
      }
      if (text === 'COMMIT' && flow.cutTx === index) {
        const jti = await query(
          `SELECT current_jti::text AS jti, pg_current_xact_id()::text AS xid
             FROM (SELECT 1) one LEFT JOIN external_user_sessions ON sid = $1`,
          [flow.sid]
        )
        tx.appliedJti = jti.rows[0].jti
        // The server's answer is never read: the socket stops delivering before the COMMIT goes
        // out, and it is destroyed once another connection sees the transaction committed.
        const stream = (client as unknown as { connection: { stream: any } }).connection.stream
        stream.pause()
        const pending = query('COMMIT')
        for (let i = 0; ; i += 1) {
          const s = await side.query('SELECT pg_xact_status($1::text::xid8) AS s', [
            jti.rows[0].xid,
          ])
          if (s.rows[0].s === 'committed') break
          if (i > 500) throw new Error('the cut COMMIT was not applied')
          await sleep(2)
        }
        finish(true)
        stream.destroy(connectionReset())
        return pending
      }
      const result = await query(text, values)
      if (text === 'COMMIT') finish(true)
      if (text === 'ROLLBACK') finish(false)
      return result
    }
    const release = own.release
    own.release = (e?: unknown) => {
      finish(false)
      delete own.query
      release(e)
    }
    return client
  }
  ;(corePool as unknown as { connect: unknown }).connect = (callback?: unknown) => {
    if (callback) return (connect as unknown as (c: unknown) => unknown)(callback)
    const flow = flows.getStore()
    return flow ? flowConnect(flow) : connect()
  }

  // ─── Routes ──────────────────────────────────────────────────────────────
  const app = createApp(new MockGateway() as never)
  const server: Server = createServer((req, res) => {
    const flow = registered.get(String(req.headers['x-test-flow'] ?? ''))
    if (flow) flows.run(flow, () => app(req, res))
    else app(req, res)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`
  const serviceToken = config.internalServiceTokens['external-rest-api']

  const newFlow = (opts: Partial<Pick<Flow, 'gate' | 'failTx' | 'cutTx' | 'sid'>> = {}): Flow => ({
    id: randomUUID(),
    txs: [],
    gate: null,
    waiting: false,
    ...opts,
  })

  const ROUTES = {
    renew: ['POST', '/external/auth/session/renew'],
    logout: ['POST', '/external/auth/session/logout'],
    use: ['GET', '/external/access/capabilities'],
    verify: ['POST', '/external/auth/verify'],
    revokeAll: ['POST', '/external/auth/sessions/revoke-all'],
    switchTeam: ['POST', '/external/auth/session-token'],
    rpcToken: ['POST', '/external/rpc/token'],
  } as const

  /** One request of the edge to control-api, under its flow. */
  function send(
    route: keyof typeof ROUTES,
    token: string,
    flow: Flow = newFlow(),
    body: Record<string, unknown> = route === 'verify' ? { token } : {}
  ) {
    registered.set(flow.id, flow)
    const [method, path] = ROUTES[route]
    const reply: Promise<Reply> = fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${serviceToken}`,
        'x-service-token': 'external-rest-api',
        'x-user-session-token': token,
        'x-test-flow': flow.id,
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      },
      ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
    })
      .then(async res => ({
        status: res.status,
        body: await res.json().catch(() => null),
        headers: res.headers,
      }))
      .finally(() => registered.delete(flow.id))
    return { flow, reply }
  }

  /** Runs a service call under a flow, so its transactions are gated and stamped too. */
  const run = <T>(flow: Flow, work: () => Promise<T>): Promise<T> => flows.run(flow, work)

  async function blocked(pid: number): Promise<boolean> {
    const r = await side.query('SELECT cardinality(pg_blocking_pids($1)) > 0 AS b', [pid])
    return r.rows[0].b
  }

  /** Waits until the flow waits at a gate, waits for a lock in Postgres, or is over. */
  async function parked(flow: Flow, over: () => boolean): Promise<'gate' | 'lock' | 'over'> {
    for (let i = 0; i < 3_000; i += 1) {
      if (over()) return 'over'
      if (flow.waiting) return 'gate'
      const tx = flow.txs.at(-1)
      if (tx && tx.enter !== null && tx.exit === null && (await blocked(tx.pid))) return 'lock'
      await sleep(1)
    }
    throw new Error(`flow neither parked nor finished: ${JSON.stringify(flow.txs)}`)
  }

  // ─── Fixtures ────────────────────────────────────────────────────────────
  const actor = (
    await side.query(
      `INSERT INTO control_admin_users(username, password_hash) VALUES ('session-v2-actor', 'x')
       RETURNING id::text AS id`
    )
  ).rows[0].id as string

  async function newUser() {
    const userId = randomUUID()
    const email = `${userId}@example.test`
    await side.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'session v2')`, [
      userId,
      email,
    ])
    return { userId, email }
  }
  type User = Awaited<ReturnType<typeof newUser>>

  /** The producer every login route calls, for the V2 contract. */
  async function login(user: User) {
    const policy = await runtimePolicy.resolveEffectiveUserAccessPolicy()
    const out = await issuance.issueExternalUserSession(
      {
        contract: 'v2',
        ...user,
        teamId: null,
        role: 'member',
        authenticationMethods: ['pwd'],
      } as never,
      { policy }
    )
    return out.token
  }

  const retire = (userId: string, keepRow: boolean) =>
    directoryUsers.retireDesktopUser(
      { kind: 'control_admin', controlAdminId: actor },
      userId,
      'session v2 test',
      randomUUID(),
      randomUUID(),
      { retainWithoutLinkHistory: keepRow }
    )

  /** Moves every instant of the user's sessions `seconds` into the past. */
  const age = (db: Pick<PoolClient, 'query'>, userId: string, seconds: number) =>
    db.query(
      `UPDATE external_user_sessions
          SET current_issued_at = current_issued_at - make_interval(secs => $2),
              prior_jti_expires_at = prior_jti_expires_at - make_interval(secs => $2),
              created_at = created_at - make_interval(secs => $2),
              last_used_at = last_used_at - make_interval(secs => $2),
              idle_expires_at = idle_expires_at - make_interval(secs => $2),
              absolute_expires_at = absolute_expires_at - make_interval(secs => $2),
              revoked_at = revoked_at - make_interval(secs => $2),
              authenticated_at = authenticated_at - make_interval(secs => $2)
        WHERE user_id = $1`,
      [userId, seconds]
    )

  /** Holds the user's session rows from another connection until released. */
  async function holdRows(userId: string) {
    const client = await side.connect()
    await client.query('BEGIN')
    const held = await client.query(
      `SELECT sid::text FROM external_user_sessions WHERE user_id = $1 FOR UPDATE`,
      [userId]
    )
    return {
      client,
      sids: new Set(held.rows.map(row => row.sid as string)),
      async release() {
        await client.query('COMMIT')
        client.release()
      },
    }
  }

  async function rows(userId: string): Promise<Row[]> {
    const r = await side.query(
      `SELECT sid::text, session_version, current_jti::text, prior_jti::text, revocation_reason,
              revoked_at IS NOT NULL AS revoked,
              extract(epoch FROM clock_timestamp() - last_used_at)::float8 AS used_ago,
              extract(epoch FROM idle_expires_at - clock_timestamp())::float8 AS idle_in,
              extract(epoch FROM absolute_expires_at - clock_timestamp())::float8 AS absolute_in,
              extract(epoch FROM clock_timestamp() - current_issued_at)::float8 AS issued_ago
         FROM external_user_sessions WHERE user_id = $1 ORDER BY sid`,
      [userId]
    )
    return r.rows as Row[]
  }

  const claimsOf = (token: string): UserSessionV2Claims =>
    JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString())

  /** The same claims signed by the real signer `secondsAgo` in the past. */
  function sign(claims: UserSessionV2Claims, over: { ago?: number; sv?: number } = {}): string {
    const iat = Math.floor(Date.now() / 1000) - (over.ago ?? 0)
    return tokens.signUserSessionV2Token(
      {
        sub: claims.sub,
        sid: claims.sid,
        jti: claims.jti,
        sv: over.sv ?? claims.sv,
        ...(claims.email ? { email: claims.email } : {}),
        auth_time: iat,
        amr: [...claims.amr],
      },
      iat
    )
  }

  async function close(): Promise<void> {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await endPoolAndWaitForClients(side).catch(() => {})
    await endPoolAndWaitForClients(corePool).catch(() => {})
    await endPoolAndWaitForClients(limiterPool).catch(() => {})
    if (previousEnv === undefined) delete process.env.CONTROL_API_PG_CONNECTION_STRING
    else process.env.CONTROL_API_PG_CONNECTION_STRING = previousEnv
  }

  return {
    connectionString,
    base,
    serviceToken,
    corePool,
    side,
    sessions,
    tokens,
    newFlow,
    send,
    run,
    blocked,
    parked,
    newUser,
    login,
    retire,
    age,
    holdRows,
    rows,
    claimsOf,
    sign,
    close,
  }
}

export type UserSessionV2World = Awaited<ReturnType<typeof createUserSessionV2World>>
export type SessionUser = Awaited<ReturnType<UserSessionV2World['newUser']>>
