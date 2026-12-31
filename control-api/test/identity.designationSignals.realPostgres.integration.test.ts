import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { type ClientRequest, type Server, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import request from 'supertest'
import { registryTestDatabase } from './helpers/gfsWatchRegistryEnv.js'
import type {
  BuiltRegistry,
  FakeSocket,
  RegistryHarness,
  TestUser,
} from './helpers/gfsWatchRegistryHarness.js'
import { loadHelpers } from './helpers/gfsWatchRegistryLoad.js'
import './realPostgres.requirement.ts'

/**
 * What hears of a demotion and of a removal: the live updates of the Desktop user who
 * is linked to the administrator, and the feed of Control UI that the administrator
 * has open. The routes send no signal of their own. The triggers of the tables do.
 */

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const DEPLOYMENT = 'fixture-deployment'
const PATIENCE_MS = 20_000

type Frame = { type: string; reason?: string }
type Feed = { frames: Frame[]; ended: boolean; request: ClientRequest }
type Administrator = { user: TestUser; generation: string; cookie: string }

describeRealPostgres('the signals of a demotion and of a removal', () => {
  let adminPool: Pool
  let h: RegistryHarness
  let b: BuiltRegistry
  let floor: string
  let usual: Partial<RegistryHarness['modules']['config']['config']>
  let server: Server
  let feeds: Feed[] = []
  let mod: {
    stream: typeof import('../src/routes/entityChangeStream.js')
    tokens: typeof import('../src/utils/auth/adminAuthToken.js')
    cookies: typeof import('../src/utils/auth/sessionCookies.js')
    changes: typeof import('../src/services/entityChangeService.js')
  }

  beforeAll(async () => {
    const { createRegistryHarness } = await loadHelpers()
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE ${registryTestDatabase}`)
    h = await createRegistryHarness(adminUrl!)
    const { config } = h.modules.config
    usual = {
      identityFloorDir: config.identityFloorDir,
      desktopGfsOperatorLinkingEnabled: config.desktopGfsOperatorLinkingEnabled,
    }
    floor = await mkdtemp(join(tmpdir(), 'designation-signals-floor-'))
    await writeFile(join(floor, 'identityAuthority'), 'canonical')
    await writeFile(join(floor, 'deploymentId'), DEPLOYMENT)
    config.desktopGfsOperatorLinkingEnabled = true
    config.identityFloorDir = floor

    const { publishCanonicalConstraints } =
      await import('../src/services/identity/canonicalConstraints.js')
    const client = await h.writer.connect()
    try {
      await client.query('BEGIN')
      await client.query(`UPDATE control_admin_users SET status = 'disabled'`)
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

    const { createApp } = await import('../src/app.js')
    const { MockGateway } = await import('./mockGateway.js')
    mod = {
      stream: await import('../src/routes/entityChangeStream.js'),
      tokens: await import('../src/utils/auth/adminAuthToken.js'),
      cookies: await import('../src/utils/auth/sessionCookies.js'),
      changes: await import('../src/services/entityChangeService.js'),
    }
    server = createApp(new MockGateway() as never).listen(0, '127.0.0.1')
    await once(server, 'listening')
    mod.changes.startEntityChangeDispatcher()
  }, 120_000)

  afterAll(async () => {
    try {
      mod?.stream.closeActiveEntityChangeStreams()
      mod?.changes.stopEntityChangeDispatcher()
      if (server) {
        server.closeAllConnections()
        await new Promise<void>(resolve => server.close(() => resolve()))
      }
      if (h) Object.assign(h.modules.config.config, usual)
      await h?.teardown()
      if (floor) await rm(floor, { recursive: true, force: true })
      if (adminPool) {
        await adminPool.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
            WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [registryTestDatabase]
        )
        await adminPool.query(`DROP DATABASE IF EXISTS ${registryTestDatabase}`)
      }
    } finally {
      await adminPool?.end()
    }
  })

  afterEach(async () => {
    for (const feed of feeds.splice(0)) feed.request.destroy()
    await b?.stop()
    expect(b?.violations() ?? []).toEqual([])
  })

  const generationOf = async (user: TestUser) => {
    const { rows } = await h.writer.query(
      'SELECT admin_authority_generation::text AS generation FROM users WHERE id = $1',
      [user.userId]
    )
    return (rows[0] as { generation: string }).generation
  }

  async function administrator(): Promise<Administrator> {
    const user = await h.createUser()
    await h.writer.query('UPDATE users SET is_administrator = true WHERE id = $1', [user.userId])
    const generation = await generationOf(user)
    const token = mod.tokens.signCanonicalAdminToken(user.userId, generation)
    const cookie = `${mod.cookies.CONTROL_UI_ADMIN_SESSION_COOKIE}=${token}`
    return { user, generation, cookie }
  }

  async function linkedTo(parent: TestUser): Promise<TestUser> {
    const user = await h.createUser()
    await h.writer.query(
      `INSERT INTO gfs_desktop_operator_links
         (id, lineage_id, generation, state, source, row_version, user_id,
          canonical_admin_user_id, created_by_canonical_admin_user_id)
       VALUES (gen_random_uuid(), gen_random_uuid(), 1, 'active', 'initial_setup', 1, $1, $2, $2)`,
      [user.userId, parent.userId]
    )
    return user
  }

  async function watch(user: TestUser): Promise<FakeSocket> {
    const { socket, outcome } = b.open(user, [])
    expect(await outcome).toEqual({ kind: 'stream' })
    return socket
  }
  const reasons = (socket: FakeSocket) => socket.framesOf('stream.closing').map(f => f.reason)

  function openFeed({ cookie }: Administrator): Promise<Feed> {
    return new Promise((resolve, reject) => {
      const { port } = server.address() as AddressInfo
      const path = '/api/v1/gfs/entity-changes/stream'
      const outgoing = httpRequest({ port, path, headers: { cookie } }, response => {
        const feed: Feed = { frames: [], ended: false, request: outgoing }
        feeds.push(feed)
        let text = ''
        response.setEncoding('utf8')
        response.on('data', (chunk: string) => {
          const lines = (text + chunk).split('\n')
          text = lines.pop()!
          feed.frames.push(...lines.map(line => JSON.parse(line) as Frame))
        })
        response.on('end', () => (feed.ended = true))
        response.on('error', () => {})
        if (response.statusCode === 200) resolve(feed)
        else reject(new Error(`the feed answered ${response.statusCode}`))
      })
      outgoing.on('error', reject)
      outgoing.end()
    })
  }

  async function until(condition: () => boolean): Promise<boolean> {
    const start = performance.now()
    while (!condition() && performance.now() - start < PATIENCE_MS) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    return condition()
  }

  it.each([
    ['demotion', 'post', (id: string) => `/users/${id}/demote`, 'demote'],
    ['removal', 'delete', (id: string) => `/users/${id}`, 'retire'],
  ] as const)(
    'a %s sends one signal about the person, and ends the watch of the link and the feed',
    async (_name, method, path, action) => {
      b = await h.build()
      const [admin, other] = [await administrator(), await administrator()]
      const linked = await linkedTo(other.user)
      const bystander = await linkedTo(admin.user)
      await h.barrier()
      const watches = { linked: await watch(linked), bystander: await watch(bystander) }
      const feed = { other: await openFeed(other), admin: await openFeed(admin) }
      expect(await until(() => Object.values(feed).every(f => f.frames.length > 0))).toBe(true)

      const heard: string[] = []
      const listener = await h.writer.connect()
      try {
        listener.on('notification', ({ payload }) => heard.push(payload ?? ''))
        await listener.query('LISTEN gfs_authz_changed; LISTEN fixture_end')
        const userId = other.user.userId
        const answer = await request(server)
          [method](`/api/v1/admin${path(userId)}`)
          .set('Cookie', admin.cookie)
          .set('Idempotency-Key', randomUUID())
          .send({
            reason: 'fixture',
            observedGeneration: other.generation,
            confirm: { action, userId },
          })
        expect(answer.status).toBe(200)
        // PostgreSQL delivers in the order of the commits.
        await h.writer.query(`SELECT pg_notify('fixture_end', 'end-of-fixture')`)
        expect(await until(() => heard.includes('end-of-fixture'))).toBe(true)
        expect(heard.filter(payload => payload === `u:${userId}`)).toEqual([`u:${userId}`])
      } finally {
        await listener.query('UNLISTEN *')
        listener.removeAllListeners('notification')
        listener.release()
      }

      await h.barrier()
      await b.advance(300)
      await b.settle(() => reasons(watches.linked).length > 0)
      expect(reasons(watches.linked)).toEqual(['reauthorize'])
      // The Desktop user opens it again, as an ordinary member.
      const { socket, outcome } = b.open(linked, [])
      expect(await outcome).toEqual({ kind: 'stream' })
      expect(b.connOf(socket)!.principalKind).toBe('user')

      expect(await until(() => feed.other.ended)).toBe(true)
      expect(feed.other.frames.at(-1)).toMatchObject({
        type: 'stream.closing',
        reason: 'session_expired',
      })
      // The administrator who did it, and who is linked to them, go on.
      expect(reasons(watches.bystander)).toEqual([])
      expect(feed.admin.ended).toBe(false)
    }
  )
})
