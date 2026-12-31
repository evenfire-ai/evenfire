import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { Agent, type IncomingMessage, get as httpGet } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import type { Logger } from '../src/observability/logger.js'
import type { GfsKey, Uuid } from '../src/services/gfsWatch/keys.js'
import { registryTestDatabase } from './helpers/gfsWatchRegistryEnv.js'
import type {
  BuiltRegistry,
  FakeSocket,
  RegistryHarness,
  TestUser,
} from './helpers/gfsWatchRegistryHarness.js'
import { type Loaded, loadHelpers } from './helpers/gfsWatchRegistryLoad.js'
import { startTcpProxy } from './helpers/tcpProxy.js'
import './realPostgres.requirement.ts'

/**
 * The live updates of Desktop users who are linked to an administrator. Such a
 * stream hears of every file of the deployment, so it has to end when its
 * administrator changes. The changes are committed writes, and the hints come
 * from the triggers of the tables.
 */

let createRegistryHarness!: Loaded['createRegistryHarness'],
  quoteIdent!: Loaded['quoteIdent'],
  sleep!: Loaded['sleep']

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const DEPLOYMENT = 'fixture-deployment'

describeRealPostgres('the watch of a Desktop user who is linked to an administrator', () => {
  let adminPool: Pool | undefined
  let h: RegistryHarness
  let b: BuiltRegistry
  let floor: string
  let usual: Partial<RegistryHarness['modules']['config']['config']>
  let unhandled: unknown[] = []
  const onUnhandled = (e: unknown) => unhandled.push(e)

  beforeAll(async () => {
    ;({ createRegistryHarness, quoteIdent, sleep } = await loadHelpers())
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE ${quoteIdent(registryTestDatabase)}`)
    h = await createRegistryHarness(adminUrl!)
    const { config } = h.modules.config
    usual = {
      identityFloorDir: config.identityFloorDir,
      desktopGfsOperatorLinkingEnabled: config.desktopGfsOperatorLinkingEnabled,
    }
    config.desktopGfsOperatorLinkingEnabled = true
    floor = await mkdtemp(join(tmpdir(), 'gfs-watch-floor-'))
    await writeFile(join(floor, 'identityAuthority'), 'canonical')
    await writeFile(join(floor, 'deploymentId'), DEPLOYMENT)
    process.on('unhandledRejection', onUnhandled)
    process.on('uncaughtException', onUnhandled)
  }, 120_000)

  afterAll(async () => {
    try {
      process.off('unhandledRejection', onUnhandled)
      process.off('uncaughtException', onUnhandled)
      if (h) Object.assign(h.modules.config.config, usual)
      await h?.teardown()
      if (adminPool) {
        await adminPool.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
            WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [registryTestDatabase]
        )
        await adminPool.query(`DROP DATABASE IF EXISTS ${quoteIdent(registryTestDatabase)}`)
      }
      if (floor) await rm(floor, { recursive: true, force: true })
    } finally {
      await adminPool?.end()
    }
  })

  afterEach(async () => {
    await b?.stop()
    expect(b?.violations() ?? []).toEqual([])
    // Nobody stays on hold, and no index keeps a stream that has ended.
    expect([...(b?.registry.state.holdUsers.keys() ?? [])]).toEqual([])
    expect([...(b?.registry.state.byMemberAdmin.keys() ?? [])]).toEqual([])
    expect(unhandled).toEqual([])
    unhandled = []
  })

  // ── People and what happens to them ───────────────────────────────────────

  const write = (text: string, values: unknown[] = []) => h.writer.query(text, values)

  async function inOneTransaction(...statements: [string, unknown[]][]) {
    const client = await h.writer.connect()
    try {
      await client.query('BEGIN')
      for (const [text, values] of statements) await client.query(text, values)
      await client.query('COMMIT')
    } finally {
      client.release()
    }
  }

  /** A member account that administers. */
  async function administrator(): Promise<TestUser> {
    const user = await h.createUser()
    await write('UPDATE users SET is_administrator = true WHERE id = $1', [user.userId])
    return user
  }

  /** A Desktop user who is linked to `parent`. */
  async function linkedTo(parent: TestUser): Promise<TestUser> {
    const user = await h.createUser()
    await linkTo(parent, user)
    return user
  }

  const linkTo = (parent: TestUser, user: TestUser) =>
    write(
      `INSERT INTO gfs_desktop_operator_links
         (id, lineage_id, generation, state, source, row_version, user_id,
          canonical_admin_user_id, created_by_canonical_admin_user_id)
       VALUES (gen_random_uuid(), gen_random_uuid(), 1, 'active', 'initial_setup', 1, $1, $2, $2)`,
      [user.userId, parent.userId]
    )

  const mark = (who: TestUser, administers: boolean): [string, unknown[]] => [
    'UPDATE users SET is_administrator = $2 WHERE id = $1',
    [who.userId, administers],
  ]
  const revokeLinksOf = (parent: TestUser): [string, unknown[]] => [
    `UPDATE gfs_desktop_operator_links
        SET state = 'revoked', revoked_at = now(), revocation_reason = 'fixture',
            revoked_by_type = 'deployment_operator'
      WHERE canonical_admin_user_id = $1 AND state = 'active'`,
    [parent.userId],
  ]
  const demoteAndPromote = async (who: TestUser) => {
    await write(...mark(who, false))
    await write(...mark(who, true))
  }

  /** Keeps the row of the member, as for everybody who has signed in with a provider. */
  async function retire(who: TestUser) {
    const { withTransaction } = await import('../src/db.js')
    const { retireDesktopUser } = await import('../src/services/directory/users.js')
    const by = await h.createUser()
    await withTransaction(db =>
      retireDesktopUser(
        { kind: 'platform_user', desktopUserId: by.userId },
        who.userId,
        'fixture',
        randomUUID(),
        randomUUID(),
        { db, retainWithoutLinkHistory: true }
      )
    )
  }

  /** Runs a write without the signal of the trigger, like one that never arrived. */
  async function unheard(change: () => Promise<unknown>) {
    const trigger = (state: string) =>
      write(`ALTER TABLE users ${state} TRIGGER gfs_authz_changed_update_notify`)
    await trigger('DISABLE')
    try {
      await change()
    } finally {
      await trigger('ENABLE')
    }
  }

  // ── Streams ───────────────────────────────────────────────────────────────

  async function ready(user: TestUser, keys: GfsKey[] = [], from: BuiltRegistry = b) {
    const { socket, outcome } = from.open(user, keys)
    expect(await outcome).toEqual({ kind: 'stream' })
    return { socket, conn: from.connOf(socket)! }
  }

  const reasons = (socket: FakeSocket) => socket.framesOf('stream.closing').map(f => f.reason)
  /** How many streams have closed so far, by reason. */
  async function closes() {
    const { values } = await h.modules.metrics.gfsWatchDisconnectsTotal.get()
    // The entries go on counting.
    const counts = new Map(values.map(({ labels, value }) => [labels.reason, value]))
    return (reason: string) => counts.get(reason) ?? 0
  }
  const types = (socket: FakeSocket) => socket.frames.map(f => f.type)
  const until = (f: () => boolean, ms?: number) => b.settle(f, ms)
  /** Lets the signals of the writes so far arrive, and then `ms` pass. */
  async function after(ms = 300) {
    await h.barrier()
    await b.advance(ms)
    await until(() => b.registry.state.windows().authzWindow === null)
    await until(() => b.registry.state.windows().sessionWindow === null)
    await b.settle()
  }
  /** The registry behind its route, for clients with a real connection. */
  async function overHttp() {
    const { createExternalGfsWatchRouter } =
      await import('../src/routes/external/gfsWatch.routes.js')
    let served: express.Response
    const app = express()
    app.use((_req, res, next) => {
      served = res
      next()
    })
    app.use(createExternalGfsWatchRouter({ registry: () => b.registry }))
    const server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address() as AddressInfo
    // As between the two services: a connection is used again after an answer.
    const agent = new Agent({ keepAlive: true })
    return {
      /** Both ends of an open stream. The client takes nothing until it is told to. */
      async connect(user: TestUser) {
        const incoming = await new Promise<IncomingMessage>((resolve, reject) => {
          const headers = { 'x-user-session-token': user.token }
          httpGet({ port, agent, path: '/external/gfs/watch', headers }, resolve).on(
            'error',
            reject
          )
        })
        expect(incoming.statusCode).toBe(200)
        incoming.on('error', () => {})
        return { incoming, served }
      },
      async stop() {
        agent.destroy()
        server.closeAllConnections()
        await new Promise<void>(resolve => server.close(() => resolve()))
      },
    }
  }
  /** More than the buffers of the two sockets take. */
  const MORE_THAN_FITS = ' '.repeat(32 * 1024 * 1024)
  const alive = (...sockets: FakeSocket[]) => {
    for (const socket of sockets) {
      expect(reasons(socket)).toEqual([])
      expect(socket.ended).toBe(0)
    }
  }

  describe('while old accounts administer', () => {
    it('legacy links and watches work unchanged', async () => {
      b = await h.build()
      const [ordinary, linked, namesake] = [
        await h.createUser(),
        await h.createUser(),
        await h.createUser(),
      ]
      // An old account may have the id of a member. They are still two accounts.
      const oldAdmin = namesake.userId
      await write(
        `INSERT INTO control_admin_users (id, username, password_hash) VALUES ($1, $2, 'fixture')`,
        [oldAdmin, `fixture-${oldAdmin}`]
      )
      await h.authz.link(linked.userId, oldAdmin)
      const file = await h.tree.add('file')
      await h.authz.grant(file, 'user', ordinary.userId)
      await h.barrier()
      const streams = {
        ordinary: await ready(ordinary, [h.key('file', file)]),
        linked: await ready(linked, [h.key('file', file)]),
        namesake: await ready(namesake),
      }
      expect(streams.ordinary.conn.principalKind).toBe('user')
      expect(streams.linked.conn.principalKind).toBe('linked_operator')

      await h.tree.rename(file)
      await after()
      for (const { socket } of [streams.ordinary, streams.linked]) {
        expect(socket.last('changed')).toMatchObject({ keys: [h.key('file', file)] })
      }

      // The member with that id changes, and only their own stream ends.
      await write(...mark(namesake, true))
      await after()
      expect(reasons(streams.namesake.socket)).toEqual(['reauthorize'])
      expect(b.gates.expansion.calls).toBe(0)
      await b.advance(20_000)
      await b.settle()
      alive(streams.ordinary.socket, streams.linked.socket)

      await h.authz.bumpAdmin(oldAdmin)
      await after()
      expect(b.gates.expansion.calls).toBe(1)
      expect(reasons(streams.linked.socket)).toEqual(['reauthorize'])
      alive(streams.ordinary.socket)
      const again = await ready(linked)
      expect(again.conn.principalKind).toBe('linked_operator')

      await write(`UPDATE control_admin_users SET status = 'disabled' WHERE id = $1`, [oldAdmin])
      await after()
      expect(reasons(again.socket)).toEqual(['reauthorize'])
      const refused = await b.open(linked, []).outcome
      expect(refused).toMatchObject({
        kind: 'classify',
        origin: 'authority',
        error: { status: 403, code: 'gfs_operator_link_invalid' },
      })
      alive(streams.ordinary.socket)
    })
  })

  describe('when member accounts administer', () => {
    beforeAll(async () => {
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
      h.modules.config.config.identityFloorDir = floor
    })

    it("demotion closes the admin's watch and the linked Desktop user's elevated watch, while their ordinary watch reopens", async () => {
      b = await h.build()
      const [admin, other] = [await administrator(), await administrator()]
      const [linked, linkedToOther] = [await linkedTo(admin), await linkedTo(other)]
      const ordinary = await h.createUser()
      const file = await h.tree.add('file')
      await h.barrier()
      const own = await ready(admin)
      const elevated = [await ready(linked, [h.key('file', file)]), await ready(linked)]
      const bystanders = [await ready(linkedToOther), await ready(other), await ready(ordinary)]
      expect(elevated.map(s => s.conn.principalKind)).toEqual([
        'linked_operator',
        'linked_operator',
      ])

      await write(...mark(admin, false))
      await after()
      for (const { socket } of [own, ...elevated]) expect(reasons(socket)).toEqual(['reauthorize'])
      alive(...bystanders.map(s => s.socket))
      // The streams are found in the memory of the process.
      expect(b.gates.expansion.calls).toBe(0)

      // As long as the link is there, its Desktop user is not taken for an ordinary one.
      expect(await b.open(linked, []).outcome).toMatchObject({
        kind: 'classify',
        origin: 'authority',
        error: { status: 403, code: 'gfs_operator_link_invalid' },
      })
      await write(...revokeLinksOf(admin))
      await after()
      for (const user of [admin, linked]) {
        const { socket, conn } = await ready(user)
        expect(conn.principalKind).toBe('user')
        await b.advance(20_000)
        await b.settle()
        alive(socket)
      }
      alive(...bystanders.map(s => s.socket))
    })

    it.each<[string, (admin: TestUser) => Promise<unknown>]>([
      ['demoted', admin => write(...mark(admin, false))],
      ['demoted and promoted at once', demoteAndPromote],
      [
        'given another password',
        admin => write(`UPDATE users SET password_hash = 'fixture' WHERE id = $1`, [admin.userId]),
      ],
      [
        'given another address',
        admin =>
          write('UPDATE users SET email = $2 WHERE id = $1', [
            admin.userId,
            `fixture-${admin.userId}@example.test`,
          ]),
      ],
      ['retired', retire],
      ['no longer linked', admin => write(...revokeLinksOf(admin))],
      [
        'demoted and unlinked at once',
        admin => inOneTransaction(mark(admin, false), revokeLinksOf(admin)),
      ],
    ])('the stream ends when the administrator is %s', async (_what, change) => {
      b = await h.build()
      const admin = await administrator()
      const linked = await linkedTo(admin)
      await h.barrier()
      const { socket } = await ready(linked)
      await b.advance(20_000)
      await b.settle()
      expect(types(socket)).toEqual(['ready', 'heartbeat'])

      await change(admin)
      await after()
      expect(types(socket)).toEqual(['ready', 'heartbeat', 'stream.closing'])
      expect(reasons(socket)).toEqual(['reauthorize'])
      expect(socket.ended).toBe(1)
    })

    it('the stream stays when something else changes about the administrator', async () => {
      b = await h.build()
      const [admin, other] = [await administrator(), await administrator()]
      const [linked, linkedToOther] = [await linkedTo(admin), await linkedTo(other)]
      const file = await h.tree.add('file')
      await h.barrier()
      const own = await ready(admin)
      const [elevated, ofOther] = [await ready(linked), await ready(linkedToOther)]

      await write(`UPDATE users SET name = 'fixture' WHERE id = $1`, [admin.userId])
      await h.authz.grant(file, 'user', admin.userId)
      await write(...mark(other, false))
      await after()
      // The signals were read: the grant and the other administrator had an effect.
      expect(reasons(own.socket)).toEqual(['reauthorize'])
      expect(reasons(ofOther.socket)).toEqual(['reauthorize'])
      alive(elevated.socket)
    })

    it('demote then promote between two notifications still closes the old stream', async () => {
      b = await h.build()
      const admin = await administrator()
      const linked = await linkedTo(admin)
      const file = await h.tree.add('file')
      await h.barrier()
      const [heartbeat, command] = [await ready(linked), await ready(linked)]
      const before = heartbeat.conn.authority

      await unheard(() => demoteAndPromote(admin))
      await after()
      // Nobody was told, and the person administers again.
      alive(heartbeat.socket, command.socket)
      const { rows } = await write('SELECT is_administrator FROM users WHERE id = $1', [
        admin.userId,
      ])
      expect(rows).toEqual([{ is_administrator: true }])

      // Another set of files for the old stream needs a token, and gets none.
      await h.notifyCmd({
        c: command.conn.connId,
        s: 1,
        u: linked.userId,
        g: command.conn.binding.authGeneration,
        r: randomUUID() as Uuid,
        keys: new Set([h.key('file', file)]),
      })
      await b.settle()
      expect(types(command.socket)).toEqual(['ready', 'stream.closing'])
      expect(reasons(command.socket)).toEqual(['reauthorize'])
      alive(heartbeat.socket)

      await b.advance(20_000)
      await until(() => heartbeat.socket.ended > 0)
      expect(reasons(heartbeat.socket)).toEqual(['reauthorize'])

      // The new stream belongs to the authority of now, and stays.
      const next = await ready(linked, [h.key('file', file)])
      expect(next.conn.principalKind).toBe('linked_operator')
      expect(next.conn.authority).not.toEqual(before)
      await b.advance(20_000)
      await b.settle()
      alive(next.socket)
    })

    it('a queued frame is not delivered after the hold', async () => {
      b = await h.build()
      const [admin, other] = [await administrator(), await administrator()]
      const [linked, linkedToOther] = [await linkedTo(admin), await linkedTo(other)]
      const file = await h.tree.add('file')
      await h.barrier()
      const revoked = await ready(linked, [h.key('file', file)])
      const current = await ready(linkedToOther, [h.key('file', file)])

      // The change is seen first, so its frames are due before the stream closes.
      await h.tree.rename(file)
      await h.barrier()
      expect([...revoked.conn.pending]).toEqual([h.key('file', file)])
      await b.advance(100)
      await write(...mark(admin, false))
      await h.barrier()
      await b.advance(200)
      await until(() => current.socket.framesOf('roots_changed').length > 0)
      expect(types(current.socket).sort()).toEqual(['changed', 'ready', 'roots_changed'])
      // The time of the frames is over, and that of the close is not.
      expect(types(revoked.socket)).toEqual(['ready'])
      expect(revoked.socket.ended).toBe(0)

      await b.advance(100)
      await until(() => revoked.socket.ended > 0)
      expect(types(revoked.socket)).toEqual(['ready', 'stream.closing'])
    })

    it('the hold lasts as long as the window waits for something else', async () => {
      b = await h.build()
      const admin = await administrator()
      const [linked, ordinary] = [await linkedTo(admin), await h.createUser()]
      const file = await h.tree.add('file')
      const team = await h.authz.createTeam()
      await h.barrier()
      const held = await ready(linked, [h.key('file', file)])
      const free = await ready(ordinary, [h.key('file', file)])

      // The members of a changed team are read first. That fails, and the second
      // attempt takes long.
      b.gates.expansion.mode = 'fail'
      await h.authz.grant(file, 'team', team)
      await write(...mark(admin, false))
      await h.barrier()
      await b.advance(300)
      await until(() => b.registry.state.windows().expansionRetry !== null)
      b.gates.expansion.mode = 'hold'
      await b.advance(500)
      await until(() => b.gates.expansion.held.length === 1)
      await h.tree.rename(file)
      await h.barrier()
      await b.advance(3_000)
      expect(types(free.socket)).toContain('changed')
      expect(types(held.socket)).toEqual(['ready'])
      expect(held.socket.ended).toBe(0)

      b.gates.expansion.mode = 'pass'
      b.gates.expansion.releaseAll()
      await until(() => held.socket.ended > 0)
      expect(types(held.socket)).toEqual(['ready', 'stream.closing'])
      alive(free.socket)
    })

    it('an answer that is still being read does not go out after the hold', async () => {
      b = await h.build()
      const admin = await administrator()
      const linked = await linkedTo(admin)
      const file = await h.tree.add('file')
      await h.barrier()
      const { socket, conn } = await ready(linked)
      const command = (s: number, keys: GfsKey[]) =>
        h.notifyCmd({
          c: conn.connId,
          s,
          u: linked.userId,
          g: conn.binding.authGeneration,
          r: randomUUID() as Uuid,
          keys: new Set(keys),
        })
      await command(1, [h.key('file', file)])
      await b.settle()
      expect(socket.last('subscriptions')).toMatchObject({ accepted: [h.key('file', file)] })
      await command(2, [])
      await b.settle()

      b.gates.read.mode = 'hold'
      await command(3, [h.key('file', file)])
      await until(() => b.gates.read.held.length === 1)
      await write(...mark(admin, false))
      await h.barrier()
      b.gates.read.releaseAll()
      await b.settle()
      expect(socket.framesOf('subscriptions').map(f => f.seq)).toEqual([1, 2])
      await b.advance(300)
      await until(() => socket.ended > 0)
      expect(types(socket)).toEqual(['ready', 'subscriptions', 'subscriptions', 'stream.closing'])
    })

    let betweenReadingAndUsing: () => Promise<unknown>

    /** Between reading whose rights a stream has and using them, the test does something. */
    async function buildWithPause() {
      const { resolveExternalGfsAuthorityForSession } =
        await import('../src/gfs/externalAuthority.js')
      betweenReadingAndUsing = async () => undefined
      return h.build({
        resolveAuthority: async authentication => {
          const authority = await resolveExternalGfsAuthorityForSession(authentication)
          await betweenReadingAndUsing()
          return authority
        },
      })
    }

    it('a stream does not open for an administrator who changed while it was opening', async () => {
      b = await buildWithPause()
      const admin = await administrator()
      const linked = await linkedTo(admin)
      await h.barrier()
      await b.advance(300)
      expect((await ready(linked)).conn.principalKind).toBe('linked_operator')

      // The signal arrives before the stream knows whose rights it has.
      betweenReadingAndUsing = async () => {
        await demoteAndPromote(admin)
        await h.barrier()
      }
      const late = b.open(linked, [])
      expect(await late.outcome).toMatchObject({
        kind: 'reply',
        status: 503,
        code: 'watch_reauthorize',
      })
      expect(late.socket.frames).toEqual([])

      // Or while its files are being read, which it would then get an answer for.
      betweenReadingAndUsing = async () => undefined
      await after()
      const file = await h.tree.add('file')
      b.gates.read.mode = 'hold'
      const reading = b.open(linked, [h.key('file', file)])
      await until(() => b.gates.read.held.length === 1)
      await demoteAndPromote(admin)
      await h.barrier()
      b.gates.read.mode = 'pass'
      b.gates.read.releaseAll()
      expect(await reading.outcome).toMatchObject({ status: 503, code: 'watch_reauthorize' })
      expect(reading.socket.frames).toEqual([])
    })

    it('a stream does not open when nobody can say whether its administrator changed', async () => {
      b = await buildWithPause()
      const admin = await administrator()
      const linked = await linkedTo(admin)
      await h.barrier()
      await b.advance(300)

      // The signal is over before the stream can hear it, and the link cannot be
      // read. Without files nothing else would ask the database.
      betweenReadingAndUsing = async () => {
        await write(...mark(admin, false))
        await h.barrier()
        await write('ALTER TABLE gfs_desktop_operator_links RENAME TO links_elsewhere')
      }
      const before = await closes()
      const opening = b.open(linked, [])
      const outcome = await opening.outcome.finally(() =>
        write('ALTER TABLE links_elsewhere RENAME TO gfs_desktop_operator_links')
      )
      // It is a failure and not a change of the administrator, and is logged.
      expect(outcome).toMatchObject({ kind: 'classify', origin: 'authority' })
      const { classify } = await import('../src/routes/external/gfsWatch.routes.js')
      const warn = vi.fn()
      expect(
        classify((outcome as { error: unknown }).error, 'authority', { warn } as unknown as Logger)
      ).toMatchObject({ status: 503, code: 'gfs_authority_unavailable' })
      expect(warn).toHaveBeenCalledOnce()
      const now = await closes()
      expect(now('internal') - before('internal')).toBe(1)
      expect(now('reauthorize') - before('reauthorize')).toBe(0)
      expect(opening.socket.headersSent).toBe(false)
      expect(opening.socket.frames).toEqual([])
      expect(b.registry.state.byConnId.size).toBe(0)

      // With the table back a stream opens again.
      betweenReadingAndUsing = async () => undefined
      const other = await linkedTo(await administrator())
      await after()
      expect((await ready(other)).conn.principalKind).toBe('linked_operator')
    })

    it('a stream whose link is compared for too long is opened again by the client', async () => {
      b = await buildWithPause()
      const linked = await linkedTo(await administrator())
      await h.barrier()
      await b.advance(300)
      const holder = await h.writer.connect()
      try {
        betweenReadingAndUsing = async () => {
          await holder.query('BEGIN')
          await holder.query('LOCK TABLE gfs_desktop_operator_links IN ACCESS EXCLUSIVE MODE')
        }
        const before = await closes()
        const opening = b.open(linked, [], { srvDeadlineMs: 5_000 })
        await until(() => b.registry.state.byMemberAdmin.size === 1)
        await b.advance(5_000)
        expect(await opening.outcome).toMatchObject({ status: 503, code: 'watch_reopen' })
        expect(opening.socket.frames).toEqual([])
        const now = await closes()
        expect(now('deadline') - before('deadline')).toBe(1)
      } finally {
        await holder.query('ROLLBACK')
        holder.release()
      }
    })

    it('"sign out everywhere" keeps an administrator\'s watch', async () => {
      b = await h.build()
      const admin = await administrator()
      const linked = await linkedTo(admin)
      const file = await h.tree.add('file')
      await h.barrier()
      const own = await ready(admin)
      const elevated = await ready(linked, [h.key('file', file)])

      await h.lifecycle.revokeAll(admin.userId)
      await after()
      expect(reasons(own.socket)).toEqual(['session_expired'])
      await h.tree.rename(file)
      await after()
      expect(elevated.socket.last('changed')).toMatchObject({ keys: [h.key('file', file)] })
      await b.advance(20_000)
      await b.settle()
      alive(elevated.socket)

      // The Desktop user signs out everywhere: this stream is part of their session.
      await h.lifecycle.revokeAll(linked.userId)
      await after()
      expect(reasons(elevated.socket)).toEqual(['session_expired'])
    })

    it('"sign out everywhere" ends the watch of an administrator who is linked to themselves', async () => {
      b = await h.build()
      const admin = await administrator()
      await linkTo(admin, admin)
      await h.barrier()
      const own = await ready(admin)
      expect(own.conn.principalKind).toBe('linked_operator')

      await h.lifecycle.revokeAll(admin.userId)
      await after()
      expect(reasons(own.socket)).toEqual(['session_expired'])
    })

    it('a password reset ends both', async () => {
      b = await h.build()
      const admin = await administrator()
      const linked = await linkedTo(admin)
      await h.barrier()
      const [own, elevated] = [await ready(admin), await ready(linked)]
      await h.lifecycle.changePassword(admin.userId)
      await after()
      expect(own.socket.ended).toBe(1)
      expect(reasons(elevated.socket)).toEqual(['reauthorize'])
    })

    it('a signal that cannot be read ends the stream as well', async () => {
      b = await h.build()
      const linked = await linkedTo(await administrator())
      await h.barrier()
      const { socket } = await ready(linked)
      await write(`SELECT pg_notify('gfs_authz_changed', 'fixture')`)
      await after()
      expect(reasons(socket)).toEqual(['reauthorize'])
    })

    it('a listener that comes back gives an old stream nothing', async () => {
      b = await h.build()
      const admin = await administrator()
      const linked = await linkedTo(admin)
      const file = await h.tree.add('file')
      await h.barrier()
      const old = await ready(linked, [h.key('file', file)])
      expect(await h.terminateListener()).toBe(1)
      await until(() => !b.registry.listenerReady())
      expect(reasons(old.socket)).toEqual(['listener_lost'])
      await demoteAndPromote(admin)
      expect(await b.open(linked, []).outcome).toMatchObject({
        status: 503,
        code: 'watch_listener_unavailable',
      })

      for (let i = 0; i < 40 && !b.registry.listenerReady(); i += 1) {
        await b.advance(500)
        await sleep(25)
      }
      const next = await ready(linked, [h.key('file', file)])
      await h.tree.rename(file)
      await after()
      expect(types(next.socket)).toContain('changed')
      expect(types(old.socket)).toEqual(['ready', 'stream.closing'])
    })

    it('with the listener disconnected, a revoked stream closes within the documented bound', async () => {
      const { ECHO_CHECK_EVERY_MS, ECHO_LOST_AFTER_MS } =
        await import('../src/services/gfsWatch/listener.js')
      const { systemWatchClock } = await import('../src/services/gfsWatch/runtime.js')
      const { DRAIN_TIMEOUT_MS, GFS_WATCH_DEFAULT_HEARTBEAT_MS } = h.modules.registry
      const boundMs = ECHO_LOST_AFTER_MS + ECHO_CHECK_EVERY_MS + DRAIN_TIMEOUT_MS
      // docs/architecture/gfs-desktop-operator-parity.md names this number.
      expect(boundMs).toBe(30_000)

      const target = new URL(h.connectionString)
      const proxy = await startTcpProxy(Number(target.port || 5432), target.hostname)
      target.hostname = '127.0.0.1'
      target.port = String(proxy.port)
      // In real time. The second one asks about its link too late to help, so
      // only the missing echo can end it.
      const watch = (heartbeatMs: number) =>
        h.build({
          clock: systemWatchClock,
          listenConnectionString: target.toString(),
          heartbeatMs,
        })
      b = await watch(GFS_WATCH_DEFAULT_HEARTBEAT_MS)
      const withoutHeartbeat = await watch(2 * boundMs)
      try {
        const admin = await administrator()
        const linked = await linkedTo(admin)
        await sleep(500)
        const sockets: FakeSocket[] = []
        for (const from of [b, withoutHeartbeat])
          sockets.push((await ready(linked, [], from)).socket)

        // Neither side of the connection hears that it is broken.
        proxy.setTraffic('frozen')
        const start = performance.now()
        await write(...mark(admin, false))
        await sleep(1_000)
        alive(...sockets)
        while (sockets.some(s => s.ended === 0) && performance.now() - start < 60_000) {
          await sleep(20)
        }
        expect(sockets.map(s => s.ended)).toEqual([1, 1])
        expect(performance.now() - start).toBeLessThan(boundMs)
        // Whatever is first ends the one with the usual heartbeat.
        expect(['reauthorize', 'listener_lost']).toContain(reasons(sockets[0]!)[0])
        expect(reasons(sockets[1]!)).toEqual(['listener_lost'])
      } finally {
        await withoutHeartbeat.stop()
        await proxy.close()
      }
    }, 90_000)

    it('a client that takes nothing is cut off, and one that reads sees the normal end', async () => {
      b = await h.build()
      const http = await overHttp()
      try {
        const admin = await administrator()
        const linked = await linkedTo(admin)
        await h.barrier()
        const stuck = await http.connect(linked)
        const reading = await http.connect(linked)
        const connection = reading.incoming.socket
        let text = ''
        reading.incoming.setEncoding('utf8').on('data', (chunk: string) => (text += chunk))
        stuck.served.write(MORE_THAN_FITS)

        await write(...mark(admin, false))
        await after()
        await until(() => reading.incoming.complete)
        expect(text).toContain('"reason":"reauthorize"')
        await b.advance(4_000)
        expect(stuck.served.writableEnded).toBe(true)
        expect(stuck.served.destroyed).toBe(false)
        await b.advance(1_000)
        expect(stuck.served.destroyed).toBe(true)
        expect(reading.served.writableFinished).toBe(true)
        expect(connection.destroyed).toBe(false)
      } finally {
        await http.stop()
      }
    })

    it('the stream of an ordinary Desktop user waits for its client', async () => {
      b = await h.build()
      const http = await overHttp()
      try {
        const [ordinary, admin] = [await h.createUser(), await administrator()]
        const linked = await linkedTo(admin)
        await h.barrier()
        const [stuck, elevated] = [await http.connect(ordinary), await http.connect(linked)]
        for (const { served } of [stuck, elevated]) served.write(MORE_THAN_FITS)

        await h.lifecycle.revokeAll(ordinary.userId)
        await write(...mark(admin, false))
        await after()
        await b.advance(30_000)
        expect(stuck.served.writableEnded).toBe(true)
        expect(stuck.served.destroyed).toBe(false)
        expect(elevated.served.destroyed).toBe(true)
      } finally {
        await http.stop()
      }
    })

    it('no timer is left when the client has gone', async () => {
      b = await h.build()
      const admin = await administrator()
      const linked = await linkedTo(admin)
      await after()
      const before = b.clock.pendingCount()
      const first = await ready(linked)
      expect(b.clock.pendingCount()).toBeGreaterThan(before)
      first.socket.emitGone()
      expect(first.conn.closeReason).toBe('client_gone')
      expect(b.clock.pendingCount()).toBe(before)

      // Here the stream ends first, and the client takes the end.
      const second = await ready(linked)
      await write(...mark(admin, false))
      await after()
      expect(reasons(second.socket)).toEqual(['reauthorize'])
      expect(b.clock.pendingCount()).toBe(before + 1)
      second.socket.emitGone()
      expect(b.clock.pendingCount()).toBe(before)
    })
  })
})
