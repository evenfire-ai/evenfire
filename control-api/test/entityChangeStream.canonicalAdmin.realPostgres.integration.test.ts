import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import {
  type ClientRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
  request as httpRequest,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import request from 'supertest'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'

/**
 * The feed that tells Control UI what to load again, for an administrator who is
 * a member account and for one with an old account. It goes through the whole
 * application, with the outbox, its dispatcher and the cookie of the session.
 */

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const DEPLOYMENT = 'fixture-deployment'
const PATH = '/api/v1/gfs/entity-changes/stream'

type Frame = { type: string; cursor: string; reason?: string; observedAt?: string }
type Feed = {
  status: number
  frames: Frame[]
  /** The response is complete. */
  ended: boolean
  /** The connection broke before that. */
  cut: boolean
  request: ClientRequest
  incoming: IncomingMessage
  /** The other end of it. */
  served: ServerResponse
}
type Session = { id: string; cookie: string }

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** On a busy machine a single poll of the feed can take some seconds. */
const PATIENCE_MS = 20_000

async function until(condition: () => boolean, ms = PATIENCE_MS): Promise<boolean> {
  const start = performance.now()
  while (!condition() && performance.now() - start < ms) await sleep(10)
  return condition()
}

describeRealPostgres('the feed of Control UI', () => {
  const database = `control_api_admin_feed_${randomBytes(6).toString('hex')}`
  const previousConnectionString = process.env.CONTROL_API_PG_CONNECTION_STRING
  let adminPool: Pool
  let owner: Pool
  let pools: Pool[] = []
  let server: Server
  let floor: string
  let usualFloor: string
  let feeds: Feed[] = []
  let served: ServerResponse
  let mod: {
    config: typeof import('../src/config.js')
    stream: typeof import('../src/routes/entityChangeStream.js')
    tokens: typeof import('../src/utils/auth/adminAuthToken.js')
    cookies: typeof import('../src/utils/auth/sessionCookies.js')
    changes: typeof import('../src/services/entityChangeService.js')
    oldAccounts: typeof import('../src/services/adminAuthService.js')
    sessions: typeof import('../src/services/auth/userSessionService.js')
    db: typeof import('../src/db.js')
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE ${database}`)
    const url = new URL(adminUrl!)
    url.pathname = `/${database}`
    process.env.CONTROL_API_PG_CONNECTION_STRING = url.toString()
    owner = new Pool({ connectionString: url.toString() })

    const db = await import('../src/db.js')
    pools = [db.pool, db.rateLimitPool] as unknown as Pool[]
    for (const pool of pools) pool.on('error', () => {})
    await db.initDb({ connect: () => owner.connect() })
    const { createApp } = await import('../src/app.js')
    const { MockGateway } = await import('./mockGateway.js')
    mod = {
      db,
      config: await import('../src/config.js'),
      stream: await import('../src/routes/entityChangeStream.js'),
      tokens: await import('../src/utils/auth/adminAuthToken.js'),
      cookies: await import('../src/utils/auth/sessionCookies.js'),
      changes: await import('../src/services/entityChangeService.js'),
      oldAccounts: await import('../src/services/adminAuthService.js'),
      sessions: await import('../src/services/auth/userSessionService.js'),
    }
    usualFloor = mod.config.config.identityFloorDir
    floor = await mkdtemp(join(tmpdir(), 'admin-feed-floor-'))
    await writeFile(join(floor, 'identityAuthority'), 'canonical')
    await writeFile(join(floor, 'deploymentId'), DEPLOYMENT)
    server = createApp(new MockGateway() as never).listen(0, '127.0.0.1')
    server.prependListener('request', (_req, res) => (served = res))
    await once(server, 'listening')
    mod.changes.startEntityChangeDispatcher()
  }, 120_000)

  afterAll(async () => {
    try {
      mod?.stream.closeActiveEntityChangeStreams()
      mod?.changes.stopEntityChangeDispatcher()
      if (mod) mod.config.config.identityFloorDir = usualFloor
      if (server) {
        server.closeAllConnections()
        await new Promise<void>(resolve => server.close(() => resolve()))
      }
      for (const pool of [owner, ...pools]) await endPoolAndWaitForClients(pool).catch(() => {})
      if (previousConnectionString === undefined)
        delete process.env.CONTROL_API_PG_CONNECTION_STRING
      else process.env.CONTROL_API_PG_CONNECTION_STRING = previousConnectionString
      if (floor) await rm(floor, { recursive: true, force: true })
      if (adminPool) {
        await adminPool.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
            WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [database]
        )
        await adminPool.query(`DROP DATABASE IF EXISTS ${database}`)
      }
    } finally {
      await adminPool?.end()
    }
  })

  afterEach(() => {
    for (const feed of feeds.splice(0)) feed.request.destroy()
  })

  // ── People and what happens to them ───────────────────────────────────────

  async function member(): Promise<string> {
    const id = randomUUID()
    await owner.query('INSERT INTO users (id, email) VALUES ($1, $2)', [
      id,
      `fixture-${id}@example.test`,
    ])
    return id
  }

  const cookieOf = (token: string) => `${mod.cookies.CONTROL_UI_ADMIN_SESSION_COOKIE}=${token}`

  /** Signs the member in as the administrator that they are now. */
  async function signIn(id: string): Promise<Session> {
    const { rows } = await owner.query<{ generation: string }>(
      'SELECT admin_authority_generation::text AS generation FROM users WHERE id = $1',
      [id]
    )
    return { id, cookie: cookieOf(mod.tokens.signCanonicalAdminToken(id, rows[0]!.generation)) }
  }

  const mark = (id: string, administers: boolean) =>
    owner.query('UPDATE users SET is_administrator = $2 WHERE id = $1', [id, administers])

  async function administrator(): Promise<Session> {
    const id = await member()
    await mark(id, true)
    return signIn(id)
  }

  /** Something in the file system, which every administrator hears about. */
  const CHANGE = `INSERT INTO gfs_resources (resource_id, drive, name, kind, path_cache)
     VALUES (gen_random_uuid(), gen_random_uuid()::text, 'root', 'directory', '/')`

  /** `statement`, and a change of the file system in the same transaction. */
  async function withChange(statement: string, values: unknown[]) {
    const client = await owner.connect()
    try {
      await client.query('BEGIN')
      await client.query(statement, values)
      await client.query(CHANGE)
      await client.query('COMMIT')
    } finally {
      client.release()
    }
  }

  // ── The feed ──────────────────────────────────────────────────────────────

  function open({ cookie }: Pick<Session, 'cookie'>): Promise<Feed> {
    return new Promise((resolve, reject) => {
      const { port } = server.address() as AddressInfo
      const outgoing = httpRequest({ port, path: PATH, headers: { cookie } }, response => {
        const feed: Feed = {
          status: response.statusCode ?? 0,
          frames: [],
          ended: false,
          cut: false,
          request: outgoing,
          incoming: response,
          served,
        }
        feeds.push(feed)
        let text = ''
        response.setEncoding('utf8')
        response.on('data', (chunk: string) => {
          const lines = (text + chunk).split('\n')
          text = lines.pop()!
          if (feed.status === 200) feed.frames.push(...lines.map(l => JSON.parse(l) as Frame))
        })
        response.on('end', () => (feed.ended = true))
        response.on('error', () => (feed.cut = true))
        resolve(feed)
      })
      outgoing.on('error', reject)
      outgoing.end()
    })
  }

  const count = (feed: Feed) => feed.frames.filter(f => f.type === 'scope.invalidated').length

  /** Something changes, and the feed says so. */
  async function hears(feed: Feed) {
    const before = count(feed)
    await owner.query(CHANGE)
    expect(await until(() => count(feed) > before)).toBe(true)
    expect(feed.ended).toBe(false)
  }

  /** An open feed that has just reported a change. */
  async function working(session: Session): Promise<Feed> {
    const feed = await open(session)
    expect(feed.status).toBe(200)
    expect(await until(() => feed.frames.length > 0)).toBe(true)
    expect(feed.frames[0]!.type).toBe('resync_required')
    await hears(feed)
    return feed
  }

  /** Waits until the feed has nothing left to say, and returns how much it has said. */
  async function silent(feed: Feed): Promise<number> {
    const start = performance.now()
    for (;;) {
      const { rows } = await owner.query<{ caught_up: boolean }>(
        `SELECT NOT EXISTS (SELECT 1 FROM entity_change_outbox)
                AND current_cursor = $1::uuid AS caught_up
           FROM entity_change_watermark`,
        [feed.frames.at(-1)!.cursor]
      )
      if (rows[0]!.caught_up) return feed.frames.length
      if (performance.now() - start > PATIENCE_MS) throw new Error('the feed does not catch up')
      await sleep(20)
    }
  }

  /** The feed says that the session is over, and nothing else about changes after `before` frames. */
  async function endsAfter(feed: Feed, before: number, ms?: number) {
    expect(await until(() => feed.ended, ms)).toBe(true)
    expect(feed.frames.slice(before).filter(f => f.type !== 'heartbeat')).toEqual([
      expect.objectContaining({ type: 'stream.closing', reason: 'session_expired' }),
    ])
  }

  /** The client takes nothing any more, and a few KB for it wait in the response. */
  async function stopReading({ incoming, served }: Feed) {
    incoming.pause()
    // The system takes what it has room for, and makes more room for a while.
    for (let waiting = 0; waiting < 100; waiting++) {
      if (served.writableLength === 0) {
        served.write(`${JSON.stringify({ type: 'filler', text: 'x'.repeat(4_000) })}\n`)
        waiting = 0
      }
      await sleep(10)
    }
  }

  /** Something changes, and the feed writes so to a client that does not read. */
  async function writes({ served }: Feed) {
    const before = served.writableLength
    await owner.query(CHANGE)
    expect(await until(() => served.writableLength > before)).toBe(true)
  }

  /** For the feeds that `run` opens. The setting is read when a feed starts and while it runs. */
  async function withHeartbeatEvery(ms: number, run: () => Promise<void>) {
    const { config } = mod.config
    const usual = config.entityChangeStreamHeartbeatMs
    config.entityChangeStreamHeartbeatMs = ms
    try {
      await run()
    } finally {
      config.entityChangeStreamHeartbeatMs = usual
    }
  }

  /** The member administers no more, and no signal says so. */
  async function demoteUnannounced(ids: string[]) {
    const client = await owner.connect()
    try {
      await client.query('BEGIN')
      await client.query('SET LOCAL session_replication_role = replica')
      await client.query('UPDATE users SET is_administrator = false WHERE id = ANY($1)', [ids])
      await client.query('COMMIT')
    } finally {
      client.release()
    }
  }

  describe('while old accounts administer', () => {
    it('legacy tokens work unchanged', async () => {
      const id = await member()
      const { rows } = await owner.query(
        `INSERT INTO control_admin_users (id, username, password_hash) VALUES ($1, $2, 'fixture')
         RETURNING session_version`,
        [id, `fixture-${id}`]
      )
      const session = {
        id,
        cookie: cookieOf(mod.tokens.signAdminToken(id, 'admin', Number(rows[0].session_version))),
      }
      const feed = await working(session)

      // The member with the same id is another account, and does not administer.
      await mark(id, true)
      await hears(feed)
      expect((await open(await signIn(id))).status).toBe(401)
      await mark(id, false)
      await hears(feed)

      const before = await silent(feed)
      await mod.oldAccounts.updateAdminPassword(id, `fixture-${randomUUID()}`)
      await endsAfter(feed, before)
      expect((await open(session)).status).toBe(401)
    })
  })

  describe('when member accounts administer', () => {
    let old: Session

    beforeAll(async () => {
      const id = randomUUID()
      const { publishCanonicalConstraints } =
        await import('../src/services/identity/canonicalConstraints.js')
      const client = await owner.connect()
      try {
        await client.query('BEGIN')
        await client.query(
          `INSERT INTO control_admin_users (id, username, password_hash) VALUES ($1, $2, 'fixture')`,
          [id, `fixture-${id}`]
        )
        const { rows } = await client.query(
          `UPDATE control_admin_users SET status = 'disabled' RETURNING id::text, session_version`
        )
        const { session_version } = rows.find(row => row.id === id)!
        old = {
          id,
          cookie: cookieOf(mod.tokens.signAdminToken(id, 'admin', Number(session_version))),
        }
        await publishCanonicalConstraints(client)
        await client.query('DELETE FROM identity_authority')
        await client.query(
          `INSERT INTO identity_authority (singleton, mode, setup_state, deployment_id)
           VALUES (true, 'canonical', 'initialized', $1)`,
          [DEPLOYMENT]
        )
        await client.query('COMMIT')
      } finally {
        client.release()
      }
      mod.config.config.identityFloorDir = floor
    })

    it('opens for a member account that administers, and for nobody else', async () => {
      await working(await administrator())
      const id = await member()
      expect((await open(await signIn(id))).status).toBe(401)
      expect((await open(old)).status).toBe(401)
    })

    it.each<[string, string]>([
      ['a demotion', 'UPDATE users SET is_administrator = false WHERE id = $1'],
      [
        'another address',
        `UPDATE users SET email = 'fixture-' || gen_random_uuid() || '@example.test' WHERE id = $1`,
      ],
      ['a password reset', `UPDATE users SET password_hash = 'fixture' WHERE id = $1`],
    ])('%s ends it before the next change goes out', async (_what, statement) => {
      const session = await administrator()
      const [feed, other] = [await working(session), await working(await administrator())]
      const before = await silent(feed)
      await silent(other)
      const heard = count(other)
      await withChange(statement, [session.id])
      await endsAfter(feed, before)
      expect((await open(session)).status).toBe(401)
      // The change did go out to somebody who still administers.
      expect(await until(() => count(other) > heard)).toBe(true)
      expect(other.ended).toBe(false)
    })

    it('the feed re-checks its original cookie before sending', async () => {
      const session = await administrator()
      const feed = await working(session)
      const before = await silent(feed)
      // By the time that anybody looks, the same person administers again.
      const client = await owner.connect()
      try {
        await client.query('BEGIN')
        for (const administers of [false, true]) {
          await client.query('UPDATE users SET is_administrator = $2 WHERE id = $1', [
            session.id,
            administers,
          ])
        }
        await client.query(CHANGE)
        await client.query('COMMIT')
      } finally {
        client.release()
      }
      const again = await signIn(session.id)
      await endsAfter(feed, before)
      expect((await open(session)).status).toBe(401)
      await working(again)
    })

    it('signing out ends the feed of that session only', async () => {
      const session = await administrator()
      const second = await signIn(session.id)
      const [feed, other] = [await working(session), await working(second)]
      await request(server)
        .post('/api/v1/admin/auth/logout')
        .set('cookie', session.cookie)
        .expect(200)
      const before = await silent(feed)
      await hears(other)
      await endsAfter(feed, before)
      expect(other.ended).toBe(false)
    })

    it('"sign out everywhere" keeps the feed, because it changes no authority', async () => {
      const session = await administrator()
      const feed = await working(session)
      const version = async () => {
        const { rows } = await owner.query('SELECT lifecycle_version FROM users WHERE id = $1', [
          session.id,
        ])
        return Number(rows[0].lifecycle_version)
      }
      const before = await version()
      await mod.db.withTransaction(db =>
        mod.sessions.revokeAllUserSessions(session.id, 'fixture', db)
      )
      expect(await version()).toBeGreaterThan(before)
      await hears(feed)
      await hears(feed)
      expect((await open(session)).status).toBe(200)
    })

    it('says nothing while the release does not confirm who administers', async () => {
      const feed = await working(await administrator())
      const before = await silent(feed)
      mod.config.config.identityFloorDir = join(floor, 'absent')
      try {
        await owner.query(CHANGE)
        await sleep(2_500)
        expect(feed.frames.length).toBe(before)
      } finally {
        mod.config.config.identityFloorDir = floor
      }
      expect(await until(() => count(feed) > 1)).toBe(true)
      expect(feed.ended).toBe(false)
    })

    it('cuts off a client that takes nothing, and drops what waited for it', async () => {
      const session = await administrator()
      const feed = await working(session)
      const heard = count(feed)
      await stopReading(feed)
      for (let n = 0; n < 3; n++) await writes(feed)
      await mark(session.id, false)
      expect(await until(() => feed.served.writableEnded)).toBe(true)
      await sleep(1_000)
      expect(feed.served.destroyed).toBe(false)
      expect(await until(() => feed.served.destroyed)).toBe(true)

      feed.incoming.resume()
      expect(await until(() => feed.cut)).toBe(true)
      expect(feed.frames.some(({ type }) => type === 'filler')).toBe(true)
      expect(count(feed)).toBe(heard)
      expect(feed.ended).toBe(false)
    }, 60_000)

    it('gives a slow client the time to take the end', async () => {
      const session = await administrator()
      const feed = await working(session)
      const heard = count(feed)
      await stopReading(feed)
      await writes(feed)
      await mark(session.id, false)
      expect(await until(() => feed.served.writableEnded)).toBe(true)
      await sleep(200)
      feed.incoming.resume()
      expect(await until(() => feed.ended)).toBe(true)
      expect(count(feed)).toBe(heard + 1)
      expect(feed.frames.at(-1)).toMatchObject({
        type: 'stream.closing',
        reason: 'session_expired',
      })
    }, 60_000)

    it(
      'checks the cookie before a heartbeat, too',
      () =>
        withHeartbeatEvery(2_000, async () => {
          const session = await administrator()
          const [feed, other] = [await working(session), await working(await administrator())]
          await silent(feed)
          await demoteUnannounced([session.id])
          // One that was checked just before the demotion can still arrive.
          const since = new Date(Date.now() + 500).toISOString()
          const heartbeats = ({ frames }: Feed) =>
            frames.filter(({ type, observedAt }) => type === 'heartbeat' && observedAt! > since)
          expect(await until(() => feed.ended)).toBe(true)
          expect(heartbeats(feed)).toEqual([])
          expect(feed.frames.at(-1)).toMatchObject({
            type: 'stream.closing',
            reason: 'session_expired',
          })
          expect(await until(() => heartbeats(other).length > 0)).toBe(true)
          expect(other.ended).toBe(false)
        }),
      60_000
    )

    // The check before a heartbeat would hide that the periodic one is missing.
    it(
      'ends within the documented bounds when nothing announces the demotion',
      () =>
        withHeartbeatEvery(60_000, async () => {
          const { AUTHORIZATION_RECHECK_MS, BACKPRESSURE_TIMEOUT_MS } = mod.stream
          const { entityChangeStreamPollMs } = mod.config.config
          // docs/architecture/gfs-desktop-operator-parity.md names these numbers.
          const endMs = AUTHORIZATION_RECHECK_MS + entityChangeStreamPollMs
          expect(endMs).toBe(16_000)
          const cutMs = endMs + BACKPRESSURE_TIMEOUT_MS
          expect(cutMs).toBe(21_000)
          const [reads, doesNot] = [await administrator(), await administrator()]
          const [feed, stuck] = [await working(reads), await working(doesNot)]
          await stopReading(stuck)
          await writes(stuck)
          const before = await silent(feed)
          await demoteUnannounced([reads.id, doesNot.id])
          const start = performance.now()
          const measured = async (over: () => boolean) =>
            (await until(over, 50_000)) ? performance.now() - start : Infinity
          const times = Promise.all([
            measured(() => feed.ended),
            measured(() => stuck.served.destroyed),
          ])
          await sleep(1_500)
          expect(feed.ended).toBe(false)
          expect(stuck.served.writableEnded).toBe(false)
          const [ended, cut] = await times
          await endsAfter(feed, before)
          // The statements of a poll come on top, and take long on a busy machine.
          expect(ended).toBeLessThan(endMs + 5_000)
          expect(cut).toBeLessThan(cutMs + 5_000)
        }),
      90_000
    )
  })
})
