import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Express } from 'express'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool, type PoolClient } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import {
  type DbTransactionClient,
  pool as corePool,
  rateLimitPool,
  withTransaction,
} from '../src/db.js'
import { resolveExternalGfsAuthority } from '../src/gfs/externalAuthority.js'
import { deleteControlAdmin } from '../src/services/adminAuthService.js'
import { provisionAdminDesktopWorkspace } from '../src/services/directory/adminProvisioning.js'
import { retireDesktopUser } from '../src/services/directory/users.js'
import {
  GfsDesktopOperatorLinkService,
  gfsDesktopOperatorLinkService as links,
} from '../src/services/gfsDesktopOperatorLinkService.js'
import {
  type CanonicalAdminProof,
  withProtectedAdmin,
} from '../src/services/identity/adminProof.js'
import { appendControlApiPermissionEventsInTransaction } from '../src/services/tracing/controlApiPermissionEvents.js'
import {
  signAdminToken,
  signCanonicalAdminToken,
  verifyAdminToken,
} from '../src/utils/auth/adminAuthToken.js'
import { CONTROL_UI_ADMIN_SESSION_COOKIE } from '../src/utils/auth/sessionCookies.js'
import { MigrationDatabases, runInitDb } from './helpers/migrationDatabases.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const DEPLOYMENT = 'fixture-deployment'
/**
 * What old accounts got and stored in the revision before a member account could
 * be the parent of a link, recorded there. When a value changes on purpose,
 * change the file by hand: a recording of the code under test would prove nothing.
 */
const OLD_ACCOUNTS = new URL('./fixtures/operatorLinksOfOldAccounts.json', import.meta.url)

// A change of administration names both, because the trigger that advances the
// generation is not part of this schema yet.
const DEMOTE = `UPDATE users SET is_administrator = false,
  admin_authority_generation = admin_authority_generation + 1 WHERE id = $1`
const PROMOTE = `UPDATE users SET is_administrator = true,
  admin_authority_generation = admin_authority_generation + 1 WHERE id = $1`

type Row = Record<string, unknown>
type Answer = { status: number; body: Row }
type Administrator = { userId: string; token: string; proof: CanonicalAdminProof }

/** A promise that the test fulfils. afterEach opens those that a failed test leaves. */
let gates: (() => void)[] = []
function gate() {
  let open!: () => void
  const opened = new Promise<void>(resolve => {
    open = resolve
  })
  gates.push(open)
  return { open, opened }
}

describeRealPostgres('Desktop operator links with a member account as parent', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let databaseUrl: string
  let floors: string
  let owner: Pool
  let serving: Pool
  let app: Express
  let sessions: PoolClient[] = []
  let running: Promise<unknown>[] = []
  /** Every statement that the service has sent. */
  let statements: { text: string; values: unknown[] }[] = []

  /**
   * The pool of the service. Some tests hold a lock and look around, which can
   * take a slow machine longer than the limits of lockPrincipals, so these are
   * longer than a test may run.
   */
  function servingPool(settings = ''): Pool {
    const pool = new Pool({
      connectionString: databaseUrl,
      options: `-c role=control_api_runtime ${settings}`,
    })
    pool.on('connect', client => {
      const query = client.query.bind(client) as (...args: unknown[]) => unknown
      client.query = ((text: unknown, values: unknown, ...rest: unknown[]) => {
        statements.push({ text: String(text), values: Array.isArray(values) ? values : [] })
        const setsLimits = String(text).includes('set_config(name')
        return query(text, setsLimits ? [60_000, 60_000] : values, ...rest)
      }) as typeof client.query
    })
    return pool
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    const database = await databases.create('operator_links')
    owner = database.pool
    databaseUrl = database.url.toString()
    await runInitDb(owner)

    serving = servingPool()
    vi.spyOn(corePool, 'connect').mockImplementation((() =>
      serving.connect()) as typeof corePool.connect)
    vi.spyOn(corePool, 'query').mockImplementation(((...args: Parameters<Pool['query']>) =>
      serving.query(...args)) as typeof corePool.query)
    vi.spyOn(rateLimitPool, 'query').mockImplementation(((...args: Parameters<Pool['query']>) =>
      serving.query(...args)) as typeof rateLimitPool.query)

    floors = await mkdtemp(join(tmpdir(), 'operator-links-floor-'))
    await writeFile(join(floors, 'identityAuthority'), 'canonical')
    await writeFile(join(floors, 'deploymentId'), DEPLOYMENT)
    app = createApp(new MockGateway() as never)
  }, 120_000)

  afterAll(async () => {
    try {
      vi.restoreAllMocks()
      if (serving) await endPoolAndWaitForClients(serving)
      await databases?.close(database => adminPool.query(`DROP DATABASE IF EXISTS ${database}`))
      if (floors) await rm(floors, { recursive: true, force: true })
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    await canonicalMode()
    statements = []
  })

  afterEach(async () => {
    for (const open of gates) open()
    gates = []
    for (const session of sessions) {
      await session.query('ROLLBACK')
      session.release()
    }
    sessions = []
    await Promise.all(running)
    running = []
  })

  // ── The deployment and its people ─────────────────────────────────────────

  async function record(mode: 'legacy' | 'canonical') {
    await owner.query('DELETE FROM identity_authority')
    await owner.query(
      `INSERT INTO identity_authority (singleton, mode, setup_state, deployment_id)
       VALUES (true, $1, 'initialized', $2)`,
      [mode, mode === 'canonical' ? DEPLOYMENT : null]
    )
  }

  async function canonicalMode() {
    config.identityFloorDir = floors
    await record('canonical')
  }

  async function legacyMode() {
    config.identityFloorDir = join(floors, 'absent')
    await record('legacy')
  }

  async function member(isAdministrator = false, id: string = randomUUID()): Promise<string> {
    await owner.query('INSERT INTO users (id, email, is_administrator) VALUES ($1, $2, $3)', [
      id,
      `fixture-${id}@example.test`,
      isAdministrator,
    ])
    return id
  }

  async function oldAccount(id: string = randomUUID()): Promise<string> {
    await owner.query(
      `INSERT INTO control_admin_users (id, username, password_hash, role, status, session_version)
       VALUES ($1, $2, 'fixture', 'admin', 'active', 4)`,
      [id, `fixture-${id}`]
    )
    return id
  }

  // ── Requests and rows ─────────────────────────────────────────────────────

  const oldSession = (id: string) => signAdminToken(id, 'admin', 4)

  async function send(
    token: string,
    method: 'get' | 'post' | 'delete',
    path: string,
    body: object = {},
    headers: Record<string, string> = {}
  ): Promise<Answer> {
    const { status, body: answered } = await request(app)
      [method](`/api/v1${path}`)
      .set('Cookie', `${CONTROL_UI_ADMIN_SESSION_COOKIE}=${token}`)
      .set(headers)
      .send(method === 'get' ? undefined : body)
    return { status, body: answered as Row }
  }

  const linkPath = (adminId: string) => `/admin/control-admins/${adminId}/gfs-operator-link`

  async function rowsOf(table: string, where: string, values: unknown[]): Promise<Row[]> {
    const { rows } = await owner.query(
      `SELECT to_jsonb(t) AS stored FROM ${table} t WHERE ${where}`,
      values
    )
    return rows.map(row => (row as { stored: Row }).stored)
  }

  /** The administrative events that `work` adds. */
  async function eventsOf(work: () => PromiseLike<unknown>): Promise<Row[]> {
    const { rows } = await owner.query(
      'SELECT COALESCE(max(ingest_sequence), 0)::text AS last FROM administrative_events'
    )
    await work()
    return rowsOf(
      'administrative_events',
      'ingest_sequence > $1::bigint ORDER BY ingest_sequence',
      [(rows[0] as { last: string }).last]
    )
  }

  // ── Member accounts ───────────────────────────────────────────────────────

  async function signIn(userId: string): Promise<Administrator> {
    const { rows } = await owner.query(
      'SELECT admin_authority_generation::text AS generation FROM users WHERE id = $1',
      [userId]
    )
    const token = signCanonicalAdminToken(userId, (rows[0] as { generation: string }).generation)
    return { userId, token, proof: verifyAdminToken(token)!.proof! }
  }

  const administrator = async (id?: string) => signIn(await member(true, id))

  const parentOf = ({ userId, proof }: Administrator) => ({
    kind: 'canonical_admin' as const,
    userId,
    generation: proof.generation,
  })

  const create = (
    by: Administrator,
    parent: Administrator,
    desktopUserId: string,
    service: GfsDesktopOperatorLinkService = links
  ) =>
    service.link({
      proof: by.proof,
      parent: parentOf(parent),
      desktopUserId,
      source: 'initial_setup',
    })

  /** What a demotion does: it takes the administration away and ends the link. */
  const demote = (
    by: Administrator,
    userId: string,
    beforeCommit: () => Promise<unknown> = async () => {}
  ) =>
    withProtectedAdmin(by.proof, { population: true, userIds: [userId] }, async db => {
      await db.query(DEMOTE, [userId])
      await links.retireParentInTransaction(db, {
        kind: 'canonical_admin',
        parentId: userId,
        actor: { kind: 'canonical_admin', userId: by.userId },
        reason: 'administration ended',
      })
      await beforeCommit()
    })

  async function retired(userId: string): Promise<string> {
    await owner.query(
      `WITH operation AS (
         INSERT INTO desktop_user_retirement_operations
           (actor_type, actor_canonical_admin_user_id, target_user_id, idempotency_key_hash,
            request_fingerprint, reason)
         VALUES ('canonical_admin', $1, $1, repeat('a', 64), repeat('b', 64), 'fixture')
         RETURNING id
       )
       UPDATE users
          SET lifecycle_state = 'retired', retired_at = now(), retirement_reason = 'fixture',
              retired_by_type = 'canonical_admin', retired_by_canonical_admin_user_id = $1,
              retirement_operation_id = operation.id
         FROM operation
        WHERE users.id = $1`,
      [userId]
    )
    return userId
  }

  /** A link that is written directly, for example one of an old account. */
  async function storedLink(columns: Row): Promise<Row> {
    const all: Row = {
      id: randomUUID(),
      lineage_id: randomUUID(),
      generation: 1,
      state: 'active',
      source: 'initial_setup',
      row_version: 1,
      ...columns,
    }
    const names = Object.keys(all)
    const { rows } = await owner.query(
      `INSERT INTO gfs_desktop_operator_links AS t (${names.join(', ')})
       VALUES (${names.map((_, index) => `$${index + 1}`).join(', ')})
       RETURNING to_jsonb(t) AS stored`,
      Object.values(all)
    )
    return (rows[0] as { stored: Row }).stored
  }

  const ownedBy = (userId: string) => ({
    canonical_admin_user_id: userId,
    created_by_canonical_admin_user_id: userId,
  })

  const revokedBy = (userId: string) => ({
    state: 'revoked',
    row_version: 2,
    revoked_at: new Date(),
    revoked_by_type: 'canonical_admin',
    revoked_by_canonical_admin_user_id: userId,
    revocation_reason: 'fixture',
  })

  /** A link of an old account that later got this member account as a parent too. */
  const adoptedLink = async (parent: string, desktopUserId: string) =>
    storedLink({
      user_id: desktopUserId,
      control_admin_id: await oldAccount(),
      created_by: await oldAccount(),
      canonical_admin_user_id: parent,
    })

  const linksOf = (desktopUserId: string) =>
    rowsOf('gfs_desktop_operator_links', 'user_id = $1 ORDER BY lineage_id, generation', [
      desktopUserId,
    ])

  const detailOf = (event: Row) => String((event.payload_metadata as Row).detail_ref)

  const read = (by: Administrator, parentId: string) => send(by.token, 'get', linkPath(parentId))
  const revoke = (by: Administrator, parentId: string, body: object = {}) =>
    send(by.token, 'delete', linkPath(parentId), { reason: 'fixture', ...body })
  const reactivate = (by: Administrator, parentId: string, confirmed: object) =>
    send(by.token, 'post', `${linkPath(parentId)}/reactivate`, { reason: 'fixture', ...confirmed })

  /** What an administrator sees before they confirm a reactivation. */
  async function confirmation(by: Administrator, parentId: string) {
    const { status, body } = await read(by, parentId)
    expect(status).toBe(200)
    const { parentGeneration, predecessorId, lineageGeneration, rowVersion } = body
    return { parentGeneration, predecessorId, lineageGeneration, rowVersion }
  }

  const conflict = (conflictIdentity: string | null) =>
    expect.objectContaining({ code: 'link_conflict', conflictIdentity })
  const CONFLICT = { status: 409, body: { error: 'link_conflict' } }
  const NOT_FOUND = { status: 404, body: { error: 'not_found' } }

  // ── Two requests at the same time ─────────────────────────────────────────

  /** Starts work that waits for something, and lets afterEach wait for its end. */
  function started<T>(work: Promise<T>): Promise<T> {
    running.push(work.catch(() => undefined))
    return work
  }

  /** A second session with an open transaction. */
  async function session(statement: string, values: unknown[]) {
    const client = await owner.connect()
    sessions.push(client)
    await client.query('BEGIN')
    await client.query(statement, values)
    return { commit: () => client.query('COMMIT') }
  }

  async function sessionsWait(count: number) {
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const { rows } = await owner.query(
        `SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`
      )
      if (rows.length === count) return
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error(`never happened: ${count} sessions wait for a lock`)
  }

  /** The service, which stops after its last write until the test lets it finish. */
  function stoppingService() {
    const written = gate()
    const finish = gate()
    const service = new GfsDesktopOperatorLinkService({
      appendPermissionEvents: async (db, params) => {
        const operationId = await appendControlApiPermissionEventsInTransaction(db, params)
        written.open()
        await finish.opened
        return operationId
      },
    })
    return { service, written: written.opened, finish: finish.open }
  }

  /** A demotion that has written everything and commits, or not, when the test says so. */
  async function openDemotion(by: Administrator, userId: string) {
    const changed = gate()
    const finish = gate()
    let undone = false
    const demotion = started(
      demote(by, userId, async () => {
        changed.open()
        await finish.opened
        if (undone) throw new Error('fixture rollback')
      })
    )
    await Promise.race([changed.opened, demotion])
    return {
      commit: async () => {
        finish.open()
        await demotion
      },
      rollback: async () => {
        undone = true
        finish.open()
        await expect(demotion).rejects.toThrow('fixture rollback')
      },
    }
  }

  // ── What is stored ────────────────────────────────────────────────────────

  it('a canonical link stores no legacy ids', async () => {
    const creator = await administrator()
    const parent = await administrator()
    const desktopUser = await member()
    const OLD_IDS = {
      control_admin_id: null,
      created_by: null,
      revoked_by_id: null,
      revoked_by_control_admin_id: null,
      revoked_by_desktop_user_id: null,
    }
    const byCreator = {
      operator_sub: creator.userId,
      operator_user_id: creator.userId,
      operator_identity_namespace: 'canonical_admin',
      target_ref: `gfs_desktop_operator_link:${desktopUser}:canonical_admin:${parent.userId}`,
      target_user_id: desktopUser,
    }

    const created = await eventsOf(() => create(creator, parent, desktopUser))
    const [link] = await linksOf(desktopUser)
    expect(link).toMatchObject({
      ...OLD_IDS,
      canonical_admin_user_id: parent.userId,
      created_by_canonical_admin_user_id: creator.userId,
      generation: 1,
      predecessor_id: null,
      state: 'active',
      row_version: 1,
    })
    expect(created).toMatchObject([{ ...byCreator, action: 'permission_grant' }])
    const people = `desktop_user_id:${desktopUser};canonical_admin_user_id:${parent.userId}`
    const lineage = `source:initial_setup;lineage_id:${link!.lineage_id}`
    expect(detailOf(created[0]!)).toBe(`event:link.created;${people};${lineage};generation:1`)

    const answer = {
      canonicalAdminUserId: parent.userId,
      desktopUserId: desktopUser,
    }
    const revoked = await eventsOf(async () => {
      expect(await revoke(creator, parent.userId, { rowVersion: 1 })).toEqual({
        status: 200,
        body: {
          ...answer,
          revoked: true,
          gfsOperatorLinkStatus: 'revoked',
          generation: 1,
          rowVersion: 2,
        },
      })
    })
    expect((await linksOf(desktopUser))[0]).toMatchObject({
      ...OLD_IDS,
      state: 'revoked',
      row_version: 2,
      revoked_by_type: 'canonical_admin',
      revoked_by_canonical_admin_user_id: creator.userId,
      revocation_reason: 'fixture',
    })
    expect(revoked).toMatchObject([{ ...byCreator, action: 'permission_revoke' }])
    expect(detailOf(revoked[0]!)).toBe(
      `event:link.revoked;${people};${lineage};generation:1;reason:fixture`
    )

    const confirmed = await confirmation(creator, parent.userId)
    const reactivated = await eventsOf(async () => {
      expect(await reactivate(creator, parent.userId, confirmed)).toEqual({
        status: 200,
        body: {
          ...answer,
          reactivated: true,
          gfsOperatorLinkStatus: 'active',
          generation: 2,
          rowVersion: 1,
        },
      })
    })
    expect((await linksOf(desktopUser))[1]).toMatchObject({
      ...OLD_IDS,
      canonical_admin_user_id: parent.userId,
      created_by_canonical_admin_user_id: creator.userId,
      lineage_id: link!.lineage_id,
      generation: 2,
      predecessor_id: link!.id,
      state: 'active',
      row_version: 1,
    })
    expect(reactivated).toMatchObject([{ ...byCreator, action: 'permission_grant' }])
    expect(detailOf(reactivated[0]!)).toBe(
      `event:link.reactivated;${people};${lineage};generation:2;predecessor_id:${link!.id};reason:fixture`
    )
  })

  it('an adopted link keeps its original creator', async () => {
    const admin = await administrator()
    const parent = await administrator()
    const desktopUser = await member()
    const adopted = await adoptedLink(parent.userId, desktopUser)

    const events = await eventsOf(async () => {
      expect((await revoke(admin, parent.userId)).body.revoked).toBe(true)
    })
    const [revoked] = await linksOf(desktopUser)
    expect(revoked).toEqual({
      ...adopted,
      ...revokedBy(admin.userId),
      revoked_at: expect.any(String),
    })
    // The history of a link stays under the name that its first event has.
    expect(events).toMatchObject([
      {
        operator_identity_namespace: 'canonical_admin',
        target_ref: `gfs_desktop_operator_link:${desktopUser}:${adopted.control_admin_id}`,
      },
    ])
    expect(detailOf(events[0]!)).toContain(
      `;control_admin_id:${adopted.control_admin_id};canonical_admin_user_id:${parent.userId};`
    )

    const seen = await confirmation(admin, parent.userId)
    expect((await reactivate(admin, parent.userId, seen)).body.reactivated).toBe(true)
    const [predecessor, successor] = await linksOf(desktopUser)
    expect(predecessor).toEqual(revoked)
    expect(successor).toMatchObject({
      lineage_id: adopted.lineage_id,
      generation: 2,
      predecessor_id: adopted.id,
      state: 'active',
      control_admin_id: null,
      created_by: null,
      canonical_admin_user_id: parent.userId,
      created_by_canonical_admin_user_id: admin.userId,
    })
  })

  // ── What an administrator confirmed ───────────────────────────────────────

  it('reactivating with a confirmation captured before a demotion is refused', async () => {
    const admin = await administrator()
    const parent = await administrator()
    const desktopUser = await member()
    await create(admin, parent, desktopUser)
    await revoke(admin, parent.userId)
    const before = await confirmation(admin, parent.userId)
    await owner.query(DEMOTE, [parent.userId])
    await owner.query(PROMOTE, [parent.userId])
    const after = await confirmation(admin, parent.userId)
    expect(before.parentGeneration).toBe(parent.proof.generation)
    expect(after).toEqual({ ...before, parentGeneration: expect.any(String) })
    expect(after.parentGeneration).not.toBe(before.parentGeneration)

    const stored = await linksOf(desktopUser)
    const events = await eventsOf(async () => {
      expect(await reactivate(admin, parent.userId, before)).toEqual(CONFLICT)
    })
    expect(events).toEqual([])
    expect(await linksOf(desktopUser)).toEqual(stored)

    expect((await reactivate(admin, parent.userId, after)).body.reactivated).toBe(true)
    expect(await linksOf(desktopUser)).toHaveLength(2)
  })

  it('a reactivation needs all that the administrator saw, exactly', async () => {
    const admin = await administrator()
    const parent = await administrator()
    const desktopUser = await member()
    await create(admin, parent, desktopUser)
    const parentGeneration = parent.proof.generation
    expect((await read(admin, parent.userId)).body).toEqual({
      gfsOperatorLinkStatus: 'active',
      canonicalAdminUserId: parent.userId,
      parentKind: 'canonical_admin',
      desktopUserId: desktopUser,
      generation: 1,
      rowVersion: 1,
      revocationReason: null,
      parentGeneration,
      // An active link cannot be reactivated.
      predecessorId: null,
      lineageGeneration: 1,
    })
    await revoke(admin, parent.userId)
    const [stored] = await linksOf(desktopUser)
    const seen = await confirmation(admin, parent.userId)
    expect(seen).toEqual({
      parentGeneration,
      predecessorId: stored!.id,
      lineageGeneration: 1,
      rowVersion: 2,
    })

    const INVALID = { status: 400, body: { error: 'invalid_input' } }
    const refused = async (changed: object, answer: Answer) => {
      const events = await eventsOf(async () => {
        const got = await reactivate(admin, parent.userId, { ...seen, ...changed })
        expect({ changed, got }).toEqual({ changed, got: answer })
      })
      expect(events).toEqual([])
      expect(await linksOf(desktopUser)).toEqual([stored])
    }
    for (const missing of Object.keys(seen)) await refused({ [missing]: undefined }, INVALID)
    await refused({ reason: '' }, INVALID)
    // A number could have lost its last digits on the way.
    await refused({ parentGeneration: Number(parentGeneration) }, INVALID)
    await refused({ parentGeneration: `0${parentGeneration}` }, INVALID)
    await refused({ parentGeneration: `${parentGeneration}0` }, CONFLICT)
    await refused({ predecessorId: randomUUID() }, CONFLICT)
    await refused({ lineageGeneration: 2 }, CONFLICT)
    await refused({ rowVersion: 1 }, CONFLICT)

    const successor = await reactivate(admin, parent.userId, seen)
    expect(successor.body.reactivated).toBe(true)
    // A repeat, for example after a lost answer, finds the successor.
    const written = await linksOf(desktopUser)
    const again = await eventsOf(async () => {
      expect(await reactivate(admin, parent.userId, seen)).toEqual(successor)
    })
    expect(again).toEqual([])
    expect(await linksOf(desktopUser)).toEqual(written)
    expect(written).toHaveLength(2)
  })

  it('two histories with equal row versions are not interchangeable', async () => {
    const admin = await administrator()
    const parent = await administrator()

    // The first and the second generation of one lineage.
    const desktopUser = await member()
    await create(admin, parent, desktopUser)
    await revoke(admin, parent.userId)
    const first = await confirmation(admin, parent.userId)
    await reactivate(admin, parent.userId, first)
    await revoke(admin, parent.userId)
    const second = await confirmation(admin, parent.userId)
    expect(second.rowVersion).toBe(first.rowVersion)
    expect(await reactivate(admin, parent.userId, first)).toEqual(CONFLICT)
    const mixed = { ...second, predecessorId: first.predecessorId }
    expect(await reactivate(admin, parent.userId, mixed)).toEqual(CONFLICT)
    expect(await linksOf(desktopUser)).toHaveLength(2)
    // The active link is the successor of the second generation, not of the first.
    expect((await reactivate(admin, parent.userId, second)).body.generation).toBe(3)
    expect(await reactivate(admin, parent.userId, first)).toEqual(CONFLICT)
    expect(await linksOf(desktopUser)).toHaveLength(3)

    // Two lineages of one parent, with different Desktop users.
    const one = await administrator()
    const [left, right] = [await member(), await member()]
    const history = (user_id: string) =>
      storedLink({ user_id, ...ownedBy(one.userId), ...revokedBy(admin.userId) })
    const [ofLeft, ofRight] = [await history(left), await history(right)]
    const seen = { parentGeneration: one.proof.generation, lineageGeneration: 1, rowVersion: 2 }
    // Another parent cannot take the lineage over.
    expect(await reactivate(admin, parent.userId, { ...seen, predecessorId: ofLeft.id })).toEqual(
      CONFLICT
    )
    expect(
      await reactivate(admin, one.userId, { ...seen, predecessorId: ofLeft.id })
    ).toMatchObject({ status: 200, body: { desktopUserId: left, generation: 2 } })
    expect(await linksOf(left)).toMatchObject([
      { id: ofLeft.id },
      { predecessor_id: ofLeft.id, lineage_id: ofLeft.lineage_id, state: 'active' },
    ])
    // The parent has an active link now, and it is not the successor of this one.
    expect(await reactivate(admin, one.userId, { ...seen, predecessorId: ofRight.id })).toEqual(
      CONFLICT
    )
    expect(await linksOf(right)).toEqual([ofRight])
  })

  it('a revocation that names a generation ends no other one', async () => {
    const [admin, parent, desktopUser] = [
      await administrator(),
      await administrator(),
      await member(),
    ]
    await create(admin, parent, desktopUser)
    const { generation, rowVersion } = (await read(admin, parent.userId)).body
    const seen = { generation, rowVersion }
    expect(seen).toEqual({ generation: 1, rowVersion: 1 })

    // Meanwhile somebody else revokes it and reactivates it: the row version is 1 again.
    await revoke(admin, parent.userId)
    await reactivate(admin, parent.userId, await confirmation(admin, parent.userId))
    expect((await read(admin, parent.userId)).body).toMatchObject({ generation: 2, rowVersion: 1 })
    const before = await linksOf(desktopUser)
    const events = await eventsOf(async () => {
      expect(await revoke(admin, parent.userId, seen)).toEqual(CONFLICT)
      expect(await revoke(admin, parent.userId, { ...seen, generation: 'x' })).toEqual({
        status: 400,
        body: { error: 'invalid_input' },
      })
    })
    expect(events).toEqual([])
    expect(await linksOf(desktopUser)).toEqual(before)

    // The current one is revoked, and a repeat after a lost answer is no error.
    const current = { ...seen, generation: 2 }
    expect(await revoke(admin, parent.userId, current)).toMatchObject({
      status: 200,
      body: { revoked: true, generation: 2 },
    })
    expect(await revoke(admin, parent.userId, current)).toMatchObject({
      status: 200,
      body: { revoked: false, gfsOperatorLinkStatus: 'revoked', generation: 2 },
    })
  })

  it('a generation that changes while a revocation waits is not ended', async () => {
    const [admin, parent, desktopUser] = [
      await administrator(),
      await administrator(),
      await member(),
    ]
    await create(admin, parent, desktopUser)
    // The route has read the first generation. The service decides about the locked one.
    await revoke(admin, parent.userId)
    await reactivate(admin, parent.userId, await confirmation(admin, parent.userId))
    const unlink = (generation?: number) =>
      links.unlink({
        proof: admin.proof,
        parent: { kind: 'canonical_admin', userId: parent.userId },
        desktopUserId: desktopUser,
        ...(generation === undefined ? {} : { generation }),
        rowVersion: 1,
        reason: 'fixture',
      })
    await expect(unlink(1)).rejects.toMatchObject({ code: 'link_conflict' })
    // Whoever names none ends the active one, as before.
    expect(await unlink()).toMatchObject({ unlinked: true, link: { generation: 2 } })
  })

  it('only an active administrator and an active Desktop user get a link', async () => {
    const admin = await administrator()
    const parent = await administrator()
    const desktopUser = await member()
    const ordinary = await signIn(await member())
    const retiredParent = await signIn(await retired(await member(true)))
    const retiredUser = await retired(await member())
    const nobody = randomUUID()
    const refused = (work: Promise<unknown>, code: string) =>
      expect(work).rejects.toMatchObject({ code })

    await refused(create(admin, ordinary, desktopUser), 'canonical_admin_inactive')
    await refused(create(admin, retiredParent, desktopUser), 'canonical_admin_inactive')
    const unknown = { ...parent, userId: nobody }
    await refused(create(admin, unknown, desktopUser), 'canonical_admin_not_found')
    await refused(create(admin, parent, retiredUser), 'desktop_user_retired')
    await refused(create(admin, parent, nobody), 'desktop_user_not_found')
    await owner.query(DEMOTE, [parent.userId])
    await owner.query(PROMOTE, [parent.userId])
    await refused(create(admin, parent, desktopUser), 'link_conflict')
    expect(await linksOf(desktopUser)).toEqual([])
    const current = await signIn(parent.userId)
    expect(await create(admin, current, desktopUser)).toMatchObject({ created: true })
    expect(await create(admin, current, desktopUser)).toMatchObject({ created: false })
    expect(await linksOf(desktopUser)).toHaveLength(1)

    // The same for a reactivation. Here not even the generation differs.
    await revoke(admin, parent.userId)
    const designated = (value: boolean) =>
      owner.query('UPDATE users SET is_administrator = $2 WHERE id = $1', [parent.userId, value])
    const seen = await confirmation(admin, parent.userId)
    await designated(false)
    expect(await reactivate(admin, parent.userId, seen)).toEqual({
      status: 409,
      body: { error: 'canonical_admin_inactive' },
    })
    await designated(true)
    await retired(desktopUser)
    expect(await reactivate(admin, parent.userId, seen)).toEqual({
      status: 409,
      body: { error: 'desktop_user_retired' },
    })
    expect(await linksOf(desktopUser)).toHaveLength(1)
  })

  it('a link can be revoked after its parent has lost the administration', async () => {
    const admin = await administrator()
    const parent = await administrator()
    const desktopUser = await member()
    await create(admin, parent, desktopUser)
    await owner.query(DEMOTE, [parent.userId])
    expect(await revoke(admin, parent.userId, { rowVersion: 2 })).toEqual(CONFLICT)
    for (const invalid of [{ rowVersion: null }, { reason: '' }]) {
      expect(await revoke(admin, parent.userId, invalid)).toEqual({
        status: 400,
        body: { error: 'invalid_input' },
      })
    }
    expect(await linksOf(desktopUser)).toMatchObject([{ state: 'active', row_version: 1 }])
    expect((await revoke(admin, parent.userId, { rowVersion: 1 })).body.revoked).toBe(true)
    expect(await linksOf(desktopUser)).toMatchObject([{ state: 'revoked', row_version: 2 }])
    expect(await revoke(admin, parent.userId)).toEqual({
      status: 200,
      body: {
        revoked: false,
        gfsOperatorLinkStatus: 'revoked',
        canonicalAdminUserId: parent.userId,
        desktopUserId: desktopUser,
        generation: 1,
        rowVersion: 2,
      },
    })
  })

  // ── One active link ───────────────────────────────────────────────────────

  it('one active link per parent and per Desktop user', async () => {
    const admin = await administrator()
    const [parent, otherParent] = [await administrator(), await administrator()]
    const [desktopUser, otherUser] = [await member(), await member()]
    await create(admin, parent, desktopUser)
    await expect(create(admin, parent, otherUser)).rejects.toEqual(conflict('canonical_admin'))
    await expect(create(admin, otherParent, desktopUser)).rejects.toEqual(conflict('desktop_user'))
    await create(admin, otherParent, otherUser)
    await expect(create(admin, parent, otherUser)).rejects.toEqual(conflict('both'))
    await revoke(admin, otherParent.userId)
    // A link that was revoked comes back only by an explicit reactivation.
    await expect(create(admin, otherParent, otherUser)).rejects.toEqual(conflict(null))

    // The parent is free, but the Desktop user has another administrator by now.
    const seen = await confirmation(admin, otherParent.userId)
    const third = await administrator()
    await storedLink({ user_id: otherUser, ...ownedBy(third.userId) })
    expect(await reactivate(admin, otherParent.userId, seen)).toEqual(CONFLICT)
    // Now both sides have another one.
    await storedLink({ user_id: await member(), ...ownedBy(otherParent.userId) })
    const again = links.reactivate({
      proof: admin.proof,
      parent: parentOf(otherParent),
      predecessorId: seen.predecessorId as string,
      lineageGeneration: 1,
      rowVersion: 2,
      reason: 'fixture',
    })
    await expect(again).rejects.toEqual(conflict('both'))
    expect(await linksOf(otherUser)).toHaveLength(2)
  })

  it('one active link also for two simultaneous requests', async () => {
    const [one, two] = [await administrator(), await administrator()]

    async function together(lockedFirst: string, requests: (() => Promise<unknown>)[]) {
      const holder = await session('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [lockedFirst])
      const results = Promise.allSettled(requests.map(start => started(start())))
      await sessionsWait(requests.length)
      await holder.commit()
      return (await results).map(result =>
        result.status === 'fulfilled' ? 'created' : result.reason
      )
    }

    const parent = await administrator()
    const [left, right] = [await member(), await member()]
    const forParent = await together(parent.userId, [
      () => create(one, parent, left),
      () => create(two, parent, right),
    ])
    expect(forParent).toEqual(expect.arrayContaining(['created', conflict('canonical_admin')]))
    expect([...(await linksOf(left)), ...(await linksOf(right))]).toHaveLength(1)

    const desktopUser = await member()
    const [first, second] = [await administrator(), await administrator()]
    const forUser = await together(desktopUser, [
      () => create(one, first, desktopUser),
      () => create(two, second, desktopUser),
    ])
    expect(forUser).toEqual(expect.arrayContaining(['created', conflict('desktop_user')]))
    expect(await linksOf(desktopUser)).toMatchObject([{ state: 'active' }])
  })

  it('a writer that takes no locks causes a conflict and no failure', async () => {
    const admin = await administrator()
    for (const same of ['canonical_admin', 'desktop_user'] as const) {
      const [parent, other] = [await administrator(), await administrator()]
      const [desktopUser, otherUser] = [await member(), await member()]
      const writer = await session(
        `INSERT INTO gfs_desktop_operator_links
           (id, lineage_id, generation, user_id, canonical_admin_user_id, state, source,
            created_by_canonical_admin_user_id, row_version)
         VALUES (gen_random_uuid(), gen_random_uuid(), 1, $1, $2, 'active', 'initial_setup', $2, 1)`,
        same === 'canonical_admin' ? [otherUser, parent.userId] : [desktopUser, other.userId]
      )
      const refused = expect(started(create(admin, parent, desktopUser))).rejects.toEqual(
        conflict(same)
      )
      await sessionsWait(1)
      await writer.commit()
      await refused
    }
  })

  // ── Locks ─────────────────────────────────────────────────────────────────

  const ROW_LOCK = /^SELECT 1 FROM users WHERE id = \$1 FOR (.+)$/
  const LINK_LOCK_OR_WRITE =
    /FROM gfs_desktop_operator_links[\s\S]*FOR UPDATE|(INTO|UPDATE) gfs_desktop_operator_links/

  /** Who `work` locks. It has to lock them all at once, and before any link. */
  async function locksOf(work: () => Promise<unknown>) {
    statements = []
    await work()
    const inLine = statements.filter(({ text }) => text.includes('pg_advisory_xact_lock(class'))
    expect(inLine).toHaveLength(1)
    const rows = statements.flatMap(({ text, values }) => {
      const mode = ROW_LOCK.exec(text)?.[1]
      return mode ? [{ id: values[0], mode }] : []
    })
    expect(inLine[0]!.values).toContainEqual(rows.map(({ id }) => id))
    const lastLock = statements.findLastIndex(({ text }) => ROW_LOCK.test(text))
    const firstLink = statements.findIndex(({ text }) => LINK_LOCK_OR_WRITE.test(text))
    expect(firstLink).toBeGreaterThan(lastLock)
    return rows
  }

  it('a link where one person is both sides locks that row once', async () => {
    const both = await administrator()
    const once = [{ id: both.userId, mode: 'NO KEY UPDATE' }]
    expect(await locksOf(() => create(both, both, both.userId))).toEqual(once)
    expect(await locksOf(() => revoke(both, both.userId))).toEqual(once)
    const seen = await confirmation(both, both.userId)
    expect(await locksOf(() => reactivate(both, both.userId, seen))).toEqual(once)
    expect(await linksOf(both.userId)).toMatchObject([
      { state: 'revoked', canonical_admin_user_id: both.userId },
      { state: 'active', canonical_admin_user_id: both.userId },
    ])
  })

  it('locks three different people together', async () => {
    const admin = await administrator()
    const parent = await administrator()
    const desktopUser = await member()
    const three = [
      { id: admin.userId, mode: 'SHARE' },
      { id: parent.userId, mode: 'NO KEY UPDATE' },
      { id: desktopUser, mode: 'NO KEY UPDATE' },
    ].sort((one, other) => (one.id < other.id ? -1 : 1))
    expect(await locksOf(() => create(admin, parent, desktopUser))).toEqual(three)
    expect(await locksOf(() => revoke(admin, parent.userId))).toEqual(three)
    const seen = await confirmation(admin, parent.userId)
    expect(await locksOf(() => reactivate(admin, parent.userId, seen))).toEqual(three)
    expect(await linksOf(desktopUser)).toHaveLength(2)
  })

  it('a demotion that waits for a running creation ends the new link', async () => {
    const [admin, demoting] = [await administrator(), await administrator()]
    const parent = await administrator()
    const desktopUser = await member()
    const slow = stoppingService()
    const creation = started(create(admin, parent, desktopUser, slow.service))
    await Promise.race([slow.written, creation])
    const demotion = started(demote(demoting, parent.userId))
    await sessionsWait(1)
    slow.finish()
    expect(await creation).toMatchObject({ created: true })
    await demotion
    expect(await linksOf(desktopUser)).toMatchObject([
      { state: 'revoked', revoked_by_canonical_admin_user_id: demoting.userId },
    ])
  })

  it('a creation that waits for a running demotion is refused', async () => {
    const [admin, demoting] = [await administrator(), await administrator()]
    /** What `work` ends with, when it waits for a demotion that ends like this. */
    const afterDemotion = async (
      demoted: string,
      end: 'commit' | 'rollback',
      work: () => Promise<unknown>
    ) => {
      const demotion = await openDemotion(demoting, demoted)
      const result = started(work()).catch((error: unknown) => error)
      await sessionsWait(1)
      await demotion[end]()
      return result
    }

    const parent = await administrator()
    const desktopUser = await member()
    const creation = () => create(admin, parent, desktopUser)
    expect(await afterDemotion(parent.userId, 'commit', creation)).toEqual(conflict(null))
    expect(await linksOf(desktopUser)).toEqual([])

    // A demotion that is undone changes nothing.
    const kept = await administrator()
    const allowed = () => create(admin, kept, desktopUser)
    expect(await afterDemotion(kept.userId, 'rollback', allowed)).toMatchObject({ created: true })
    expect(await linksOf(desktopUser)).toMatchObject([{ state: 'active' }])

    // A reactivation that was confirmed before the demotion.
    await revoke(admin, kept.userId)
    const seen = await confirmation(admin, kept.userId)
    const again = () => reactivate(admin, kept.userId, seen)
    expect(await afterDemotion(kept.userId, 'commit', again)).toEqual(CONFLICT)
    expect(await linksOf(desktopUser)).toHaveLength(1)

    // The administrator who creates the link is the one who is demoted.
    const [other, free] = [await administrator(), await member()]
    const byDemoted = () => create(admin, other, free)
    expect(await afterDemotion(admin.userId, 'commit', byDemoted)).toMatchObject({
      code: 'admin_proof_stale',
    })
    expect(await linksOf(free)).toEqual([])
  })

  it('a session that has ended changes no link', async () => {
    const admin = await administrator()
    const parent = await administrator()
    const [linked, free] = [await member(), await member()]
    await create(admin, parent, linked)
    const signedOut = await administrator()
    await owner.query(
      `INSERT INTO control_admin_revoked_tokens (jti, expires_at)
       VALUES ($1, now() + interval '1 day')`,
      [signedOut.proof.jti]
    )
    const stale = expect.objectContaining({ code: 'admin_proof_stale' })
    await expect(create(signedOut, await administrator(), free)).rejects.toEqual(stale)
    expect(await linksOf(free)).toEqual([])

    const unlink = (by: Administrator) =>
      links.unlink({
        proof: by.proof,
        parent: { kind: 'canonical_admin', userId: parent.userId },
        desktopUserId: linked,
        rowVersion: 1,
        reason: 'fixture',
      })
    await expect(unlink(signedOut)).rejects.toEqual(stale)
    expect(await linksOf(linked)).toMatchObject([{ state: 'active' }])
    expect(await unlink(admin)).toMatchObject({ unlinked: true })

    const [stored] = await linksOf(linked)
    const again = (by: Administrator) =>
      links.reactivate({
        proof: by.proof,
        parent: parentOf(parent),
        predecessorId: stored!.id as string,
        lineageGeneration: 1,
        rowVersion: 2,
        reason: 'fixture',
      })
    await expect(again(signedOut)).rejects.toEqual(stale)
    expect(await linksOf(linked)).toHaveLength(1)
    expect(await again(admin)).toMatchObject({ reactivated: true })
    expect(await linksOf(linked)).toHaveLength(2)
  })

  // ── Whose link an id names ────────────────────────────────────────────────

  it('the session decides which kind of account an id names', async () => {
    const linkOfOldAccount = async (id: string) => {
      await oldAccount(id)
      return storedLink({ user_id: await member(), control_admin_id: id, created_by: id })
    }
    const admin = await administrator()
    // One id is an old account and an administrator, one is an old account and an
    // ordinary member, and one is only an old account. All three have a link.
    const [shared, ordinary, old] = [randomUUID(), randomUUID(), randomUUID()]
    const parent = await administrator(shared)
    await member(false, ordinary)
    const oldLinks = {
      shared: await linkOfOldAccount(shared),
      ordinary: await linkOfOldAccount(ordinary),
      old: await linkOfOldAccount(old),
    }
    const desktopUser = await member()
    await create(admin, parent, desktopUser)

    const guessed = {
      parentGeneration: '1',
      predecessorId: oldLinks.ordinary.id,
      lineageGeneration: 1,
      rowVersion: 1,
    }
    for (const id of [ordinary, old, randomUUID()]) {
      expect(await read(admin, id)).toEqual(NOT_FOUND)
      expect(await revoke(admin, id)).toEqual(NOT_FOUND)
      expect(await reactivate(admin, id, guessed)).toEqual(NOT_FOUND)
    }
    expect(await read(admin, 'not-an-id')).toEqual({
      status: 400,
      body: { error: 'invalid_input' },
    })

    expect((await read(admin, shared)).body).toMatchObject({ desktopUserId: desktopUser })
    expect((await revoke(admin, shared)).body).toMatchObject({ desktopUserId: desktopUser })
    const seen = await confirmation(admin, shared)
    expect((await reactivate(admin, shared, seen)).body).toMatchObject({
      desktopUserId: desktopUser,
      reactivated: true,
    })
    for (const link of Object.values(oldLinks)) {
      expect(await linksOf(link.user_id as string)).toEqual([link])
    }

    // The same id in a session of an old account.
    await legacyMode()
    const stored = await linksOf(desktopUser)
    expect((await send(oldSession(old), 'get', linkPath(shared))).body).toMatchObject({
      controlAdminId: shared,
      desktopUserId: oldLinks.shared.user_id,
    })
    expect(
      (await send(oldSession(old), 'delete', linkPath(shared), { reason: 'fixture' })).body
    ).toMatchObject({ revoked: true, desktopUserId: oldLinks.shared.user_id })
    expect(await linksOf(oldLinks.shared.user_id as string)).toMatchObject([
      { state: 'revoked', revoked_by_control_admin_id: old },
    ])
    expect(await linksOf(desktopUser)).toEqual(stored)
  })

  // ── The history of the old account that a member was ─────────────────────

  /** An administrator, and the old account that they were before. */
  async function formerAccount() {
    const admin = await administrator()
    const old = await oldAccount()
    await owner.query(
      'INSERT INTO identity_admin_mappings (legacy_admin_id, user_id) VALUES ($1, $2)',
      [old, admin.userId]
    )
    return { ...admin, old }
  }

  const ownedByOld = (id: string) => ({ control_admin_id: id, created_by: id })

  const revokedByOld = (id: string) => ({
    state: 'revoked',
    row_version: 2,
    revoked_at: new Date(),
    revoked_by_type: 'control_admin',
    revoked_by_id: id,
    revoked_by_control_admin_id: id,
    revocation_reason: 'fixture',
  })

  const revokedOldLink = async (old: string, columns: Row = {}) =>
    storedLink({ user_id: await member(), ...ownedByOld(old), ...revokedByOld(old), ...columns })

  it('an administrator gets a successor of the link that they had as an old account', async () => {
    const [admin, parent] = [await administrator(), await formerAccount()]
    const before = await revokedOldLink(parent.old)
    const desktopUser = before.user_id as string
    expect(await read(admin, parent.userId)).toEqual({
      status: 200,
      body: {
        gfsOperatorLinkStatus: 'revoked',
        canonicalAdminUserId: parent.userId,
        parentKind: 'control_admin',
        desktopUserId: desktopUser,
        generation: 1,
        rowVersion: 2,
        revocationReason: 'fixture',
        parentGeneration: parent.proof.generation,
        predecessorId: before.id,
        lineageGeneration: 1,
      },
    })

    // What was confirmed before a demotion is refused here too.
    const stale = await confirmation(admin, parent.userId)
    await owner.query(DEMOTE, [parent.userId])
    await owner.query(PROMOTE, [parent.userId])
    expect(await reactivate(admin, parent.userId, stale)).toEqual(CONFLICT)
    expect(await linksOf(desktopUser)).toEqual([before])

    const seen = await confirmation(admin, parent.userId)
    for (const changed of [{ lineageGeneration: 2 }, { rowVersion: 1 }]) {
      expect(await reactivate(admin, parent.userId, { ...seen, ...changed })).toEqual(CONFLICT)
    }
    const events = await eventsOf(async () => {
      expect((await reactivate(admin, parent.userId, seen)).body.reactivated).toBe(true)
    })
    const [predecessor, successor, ...more] = await linksOf(desktopUser)
    expect(more).toEqual([])
    expect(predecessor).toEqual(before)
    expect(successor).toMatchObject({
      lineage_id: before.lineage_id,
      generation: 2,
      predecessor_id: before.id,
      state: 'active',
      control_admin_id: null,
      created_by: null,
      canonical_admin_user_id: parent.userId,
      created_by_canonical_admin_user_id: admin.userId,
    })
    expect(events).toMatchObject([
      {
        operator_sub: admin.userId,
        operator_identity_namespace: 'canonical_admin',
        target_ref: `gfs_desktop_operator_link:${desktopUser}:canonical_admin:${parent.userId}`,
      },
    ])
    expect(detailOf(events[0]!)).toContain(`;predecessor_id:${before.id};`)

    // A repeat finds the successor and writes nothing.
    const again = await eventsOf(async () => {
      expect((await reactivate(admin, parent.userId, seen)).body).toMatchObject({
        reactivated: true,
        generation: 2,
      })
    })
    expect(again).toEqual([])
    expect(await linksOf(desktopUser)).toEqual([predecessor, successor])
    expect((await read(admin, parent.userId)).body).toMatchObject({
      gfsOperatorLinkStatus: 'active',
      parentKind: 'canonical_admin',
      generation: 2,
    })
  })

  it('an active link of an old account is no link of the member they became', async () => {
    const [admin, parent] = [await administrator(), await formerAccount()]
    const lineage_id = randomUUID()
    const first = await revokedOldLink(parent.old, { lineage_id })
    const desktopUser = first.user_id as string
    const active = await storedLink({
      user_id: desktopUser,
      ...ownedByOld(parent.old),
      lineage_id,
      generation: 2,
      predecessor_id: first.id,
    })
    expect((await read(admin, parent.userId)).body).toMatchObject({
      gfsOperatorLinkStatus: 'active',
      parentKind: 'control_admin',
      desktopUserId: desktopUser,
      generation: 2,
      predecessorId: null,
    })
    const seen = { parentGeneration: parent.proof.generation }
    const ofFirst = { ...seen, predecessorId: first.id, lineageGeneration: 1, rowVersion: 2 }
    const ofActive = { ...seen, predecessorId: active.id, lineageGeneration: 2, rowVersion: 1 }
    // The active one is the successor of the first, but not one that was granted here.
    for (const named of [ofFirst, ofActive]) {
      expect(await reactivate(admin, parent.userId, named)).toEqual(CONFLICT)
    }
    await expect(create(admin, parent, desktopUser)).rejects.toEqual(conflict('both'))
    expect(await linksOf(desktopUser)).toEqual([first, active])

    const events = await eventsOf(async () => {
      expect((await revoke(admin, parent.userId, { rowVersion: 1 })).body).toMatchObject({
        revoked: true,
        generation: 2,
        rowVersion: 2,
      })
    })
    const revoked = { ...active, ...revokedBy(admin.userId), revoked_at: expect.any(String) }
    expect(await linksOf(desktopUser)).toEqual([first, revoked])
    expect(events).toMatchObject([
      {
        operator_identity_namespace: 'canonical_admin',
        target_ref: `gfs_desktop_operator_link:${desktopUser}:${parent.old}`,
      },
    ])
    const confirmed = await confirmation(admin, parent.userId)
    expect((await reactivate(admin, parent.userId, confirmed)).body.generation).toBe(3)
  })

  it('a revocation ends only the link of the two people that it names', async () => {
    const [admin, parent, other] = [
      await administrator(),
      await formerAccount(),
      await formerAccount(),
    ]
    const [ofParent, ofOther] = [await member(), await member()]
    await storedLink({ user_id: ofParent, ...ownedByOld(parent.old) })
    const unlink = (by: Administrator, desktopUserId: string) =>
      links.unlink({
        proof: admin.proof,
        parent: { kind: 'canonical_admin', userId: by.userId },
        desktopUserId,
        rowVersion: 1,
        reason: 'fixture',
      })
    await expect(unlink(other, ofParent)).rejects.toEqual(conflict('desktop_user'))
    await expect(unlink(parent, ofOther)).rejects.toEqual(conflict('canonical_admin'))
    await storedLink({ user_id: ofOther, ...ownedByOld(other.old) })
    await expect(unlink(parent, ofOther)).rejects.toEqual(conflict('both'))
    for (const user of [ofParent, ofOther]) {
      expect(await linksOf(user)).toMatchObject([{ state: 'active', row_version: 1 }])
    }
    expect(await unlink(parent, ofParent)).toMatchObject({ unlinked: true })
    expect(await linksOf(ofOther)).toMatchObject([{ state: 'active', row_version: 1 }])
  })

  it('an active link of the old account stops the successor of another link', async () => {
    const [admin, parent] = [await administrator(), await formerAccount()]
    const own = await storedLink({
      user_id: await member(),
      ...ownedBy(parent.userId),
      ...revokedBy(admin.userId),
    })
    const old = await storedLink({
      user_id: await member(),
      ...ownedByOld(parent.old),
      created_at: new Date(Date.UTC(2026, 0, 1)),
    })
    // No unique index refuses this: the two links name the parent in two columns.
    const named = {
      parentGeneration: parent.proof.generation,
      predecessorId: own.id,
      lineageGeneration: 1,
      rowVersion: 2,
    }
    expect(await reactivate(admin, parent.userId, named)).toEqual(CONFLICT)
    expect(await linksOf(own.user_id as string)).toEqual([own])

    // The read shows the active one, although the other one is newer.
    const { body } = await read(admin, parent.userId)
    expect(body).toMatchObject({ gfsOperatorLinkStatus: 'active', desktopUserId: old.user_id })
    await revoke(admin, parent.userId, { rowVersion: body.rowVersion })
    expect(await linksOf(old.user_id as string)).toMatchObject([{ state: 'revoked' }])
    expect((await reactivate(admin, parent.userId, named)).body).toMatchObject({
      reactivated: true,
      desktopUserId: own.user_id,
    })
  })

  it('the history of an old account that somebody else was stays foreign', async () => {
    const [admin, parent, other] = [
      await administrator(),
      await formerAccount(),
      await formerAccount(),
    ]
    const unmapped = await oldAccount()
    // The last one was adopted by somebody else than the mapping names.
    const foreign = {
      unmapped: await revokedOldLink(unmapped),
      ofOther: await revokedOldLink(other.old),
      adopted: await revokedOldLink(parent.old, { canonical_admin_user_id: other.userId }),
    }
    expect((await read(admin, parent.userId)).body).toMatchObject({ parentKind: null })
    for (const old of [unmapped, other.old]) expect(await read(admin, old)).toEqual(NOT_FOUND)
    const named = (link: Row, by: Administrator) => ({
      parentGeneration: by.proof.generation,
      predecessorId: link.id,
      lineageGeneration: 1,
      rowVersion: 2,
    })
    for (const link of Object.values(foreign)) {
      expect(await reactivate(admin, parent.userId, named(link, parent))).toEqual(CONFLICT)
      // As for old accounts, the history of a Desktop user stops a new link.
      const desktopUser = link.user_id as string
      await expect(create(admin, parent, desktopUser)).rejects.toEqual(conflict(null))
      expect(await linksOf(desktopUser)).toEqual([link])
    }
    const { ofOther } = foreign
    expect((await reactivate(admin, other.userId, named(ofOther, other))).body).toMatchObject({
      reactivated: true,
      desktopUserId: ofOther.user_id,
    })

    const linked = await member()
    const active = await storedLink({ user_id: linked, ...ownedByOld(unmapped) })
    await expect(create(admin, parent, linked)).rejects.toEqual(conflict('desktop_user'))
    expect(await linksOf(linked)).toEqual([active])
  })

  it('a link that somebody else adopts meanwhile gets no successor', async () => {
    const [admin, parent, other] = [
      await administrator(),
      await formerAccount(),
      await administrator(),
    ]
    const link = await revokedOldLink(parent.old)
    const seen = await confirmation(admin, parent.userId)
    const adoption = await session(
      'UPDATE gfs_desktop_operator_links SET canonical_admin_user_id = $2 WHERE id = $1',
      [link.id, other.userId]
    )
    const refused = started(reactivate(admin, parent.userId, seen))
    await sessionsWait(1)
    await adoption.commit()
    expect(await refused).toEqual(CONFLICT)
    expect(await linksOf(link.user_id as string)).toEqual([
      { ...link, canonical_admin_user_id: other.userId },
    ])
  })

  it('an administrator gets no second lineage beside the one of their old account', async () => {
    const admin = await administrator()
    const free = await member()
    const [ended, active] = [await formerAccount(), await formerAccount()]
    await revokedOldLink(ended.old)
    await storedLink({ user_id: await member(), ...ownedByOld(active.old) })
    await expect(create(admin, ended, free)).rejects.toEqual(conflict(null))
    await expect(create(admin, active, free)).rejects.toEqual(conflict('canonical_admin'))
    expect(await linksOf(free)).toEqual([])
    const without = await formerAccount()
    expect(await create(admin, without, free)).toMatchObject({ created: true })
  })

  it('shows the newest of two lineages, not the longer one', async () => {
    const [admin, parent] = [await administrator(), await formerAccount()]
    const longer = { lineage_id: randomUUID(), user_id: await member() }
    const at = (day: number) => ({ created_at: new Date(Date.UTC(2026, 0, day)) })
    const first = await revokedOldLink(parent.old, { ...longer, ...at(1) })
    await revokedOldLink(parent.old, {
      ...longer,
      ...at(2),
      generation: 2,
      predecessor_id: first.id,
    })
    const newest = await storedLink({
      user_id: await member(),
      ...ownedBy(parent.userId),
      ...revokedBy(admin.userId),
      ...at(3),
    })
    const seen = await confirmation(admin, parent.userId)
    expect(seen).toMatchObject({ predecessorId: newest.id, lineageGeneration: 1 })
    expect((await reactivate(admin, parent.userId, seen)).body).toMatchObject({
      reactivated: true,
      desktopUserId: newest.user_id,
      generation: 2,
    })
  })

  it('says that an administrator without a link has none', async () => {
    const admin = await administrator()
    expect(await read(admin, admin.userId)).toEqual({
      status: 200,
      body: {
        gfsOperatorLinkStatus: 'revoked',
        canonicalAdminUserId: admin.userId,
        parentKind: null,
        desktopUserId: null,
        generation: null,
        rowVersion: null,
        revocationReason: null,
        parentGeneration: admin.proof.generation,
        predecessorId: null,
        lineageGeneration: null,
      },
    })
    expect((await revoke(admin, admin.userId)).body).toMatchObject({
      revoked: false,
      desktopUserId: null,
    })
  })

  it('gives access to files only while accounts like its parent administer', async () => {
    const admin = await administrator()
    const parent = await administrator()
    const desktopUser = await member()
    await create(admin, parent, desktopUser)
    const old = await oldAccount()
    const linkedToOld = await member()
    await storedLink({ user_id: linkedToOld, control_admin_id: old, created_by: old })

    const authority = (id: string) =>
      resolveExternalGfsAuthority(id, {
        linkingEnabled: true,
        resolveActiveLink: userId => links.resolveActiveLink(userId),
        resolveActiveMemberLink: userId => links.resolveActiveMemberLink(userId),
        isDesktopUserActive: userId => links.isDesktopUserActive(userId),
      })
    const ordinary = (id: string) => ({ kind: 'user-session', desktopUserId: id, tokenSubject: id })
    expect(await linksOf(desktopUser)).toMatchObject([{ state: 'active' }])
    expect(await links.resolveActiveLink(desktopUser)).toBeNull()
    expect(await links.resolveActiveMemberLink(linkedToOld)).toBeNull()
    expect(await authority(desktopUser)).toMatchObject({
      kind: 'linked-admin',
      regime: 'canonical_admin',
      controlAdminId: parent.userId,
    })
    expect(await authority(linkedToOld)).toEqual(ordinary(linkedToOld))

    await legacyMode()
    expect(await authority(desktopUser)).toEqual(ordinary(desktopUser))
    expect(await links.resolveActiveLink(linkedToOld)).toMatchObject({ controlAdminId: old })
    expect(await authority(linkedToOld)).toMatchObject({
      kind: 'linked-admin',
      controlAdminId: old,
    })
  })

  // ── The end of a parent ───────────────────────────────────────────────────

  it('a parent who loses the administration loses the link, created or adopted', async () => {
    const admin = await administrator()
    const [created, adopted] = [await administrator(), await administrator()]
    const [first, second] = [await member(), await member()]
    await create(admin, created, first)
    const before = await adoptedLink(adopted.userId, second)
    for (const [parent, desktopUser] of [
      [created, first],
      [adopted, second],
    ] as const) {
      const events = await eventsOf(() => demote(admin, parent.userId))
      expect(await linksOf(desktopUser)).toMatchObject([
        {
          ...revokedBy(admin.userId),
          revoked_at: expect.any(String),
          revocation_reason: 'administration ended',
        },
      ])
      expect(events).toMatchObject([
        { payload_metadata: { status: 'unlinked' } },
        {
          target_ref: `canonical_admin:${parent.userId}`,
          target_user_id: parent.userId,
          payload_metadata: {
            resource_class: 'gfs_desktop_operator_canonical_admin',
            status: 'retired',
          },
        },
      ])
      for (const event of events) {
        expect(event).toMatchObject({
          operator_sub: admin.userId,
          operator_identity_namespace: 'canonical_admin',
        })
        expect(detailOf(event)).toContain(`;canonical_admin_user_id:${parent.userId};`)
        expect(detailOf(event)).toContain(
          `;actor_type:canonical_admin;actor_canonical_admin_user_id:${admin.userId};`
        )
      }
    }
    expect((await linksOf(second))[0]).toMatchObject({
      control_admin_id: before.control_admin_id,
      created_by: before.created_by,
      created_by_canonical_admin_user_id: null,
    })
    // Without a link there is nothing to end.
    const without = await administrator()
    expect(await eventsOf(() => demote(admin, without.userId))).toEqual([])
  })

  it('one person on both sides loses the link once', async () => {
    const admin = await administrator()
    const both = await administrator()
    await create(both, both, both.userId)
    const operationId = randomUUID()
    const end = (db: DbTransactionClient, kind: 'canonical_admin' | 'desktop_user') =>
      links.retireParentInTransaction(db, {
        kind,
        parentId: both.userId,
        actor: { kind: 'canonical_admin', userId: admin.userId },
        reason: 'fixture',
        operationId,
      })
    const events = await eventsOf(() =>
      withTransaction(async db => {
        expect(await end(db, 'canonical_admin')).toBe(true)
        expect(await end(db, 'desktop_user')).toBe(true)
      })
    )
    expect(await linksOf(both.userId)).toMatchObject([{ state: 'revoked', row_version: 2 }])
    expect(events.map(event => [event.target_ref, detailOf(event).split(';')[0]])).toEqual([
      [
        `gfs_desktop_operator_link:${both.userId}:canonical_admin:${both.userId}`,
        'event:link.revoked',
      ],
      [`canonical_admin:${both.userId}`, 'event:parent.retired'],
      [`desktop_user:${both.userId}`, 'event:parent.retired'],
    ])
  })

  it('a longer history does not hide the active link of a parent', async () => {
    const admin = await administrator()
    for (const kind of ['canonical_admin', 'desktop_user'] as const) {
      const both = await administrator()
      const own = { user_id: both.userId, ...ownedBy(both.userId) }
      const ended = { ...own, ...revokedBy(admin.userId), lineage_id: randomUUID() }
      const first = await storedLink(ended)
      const last = await storedLink({ ...ended, generation: 2, predecessor_id: first.id })
      const active = await storedLink(own)
      expect((await read(admin, both.userId)).body).toMatchObject({
        gfsOperatorLinkStatus: 'active',
        generation: 1,
      })
      await withTransaction(db =>
        links.retireParentInTransaction(db, {
          kind,
          parentId: both.userId,
          actor: { kind: 'canonical_admin', userId: admin.userId },
          reason: 'fixture',
        })
      )
      const after = await linksOf(both.userId)
      expect(after.find(({ id }) => id === active.id)).toMatchObject({ state: 'revoked' })
      expect(after.filter(({ id }) => id !== active.id)).toEqual([first, last])
    }
  })

  it('a team manager removes a Desktop user whose link has a member account as parent', async () => {
    const admin = await administrator()
    const parent = await administrator()
    const [desktopUser, manager] = [await member(), await member()]
    await create(admin, parent, desktopUser)
    const events = await eventsOf(() =>
      retireDesktopUser(
        { kind: 'platform_user', desktopUserId: manager },
        desktopUser,
        'fixture',
        randomUUID(),
        null
      )
    )
    expect(await linksOf(desktopUser)).toMatchObject([
      {
        state: 'revoked',
        revoked_by_type: 'platform_user',
        revoked_by_desktop_user_id: manager,
        revoked_by_canonical_admin_user_id: null,
      },
    ])
    expect(events).toMatchObject([
      { operator_sub: manager, operator_identity_namespace: null },
      { operator_sub: manager, target_ref: `desktop_user:${desktopUser}` },
    ])
  })

  // The route is closed for a member account. What the service writes for one stays.
  const removeAccount = (by: Administrator, id: string) => deleteControlAdmin(by.proof, id)

  /** An old account and its active link. */
  async function linkedAccount(desktopUserId: string) {
    const id = await oldAccount()
    const link = await storedLink({ user_id: desktopUserId, control_admin_id: id, created_by: id })
    return { id, link }
  }

  it.each(['nobody else', 'an old account'])(
    'names the member who removes an old account, when %s has the same id',
    async other => {
      const admin = await administrator()
      if (other === 'an old account') await oldAccount(admin.userId)
      const desktopUser = await member()
      const { id: removed } = await linkedAccount(desktopUser)

      const events = await eventsOf(async () => {
        expect(await removeAccount(admin, removed)).toEqual({ deleted: true })
      })
      expect(await linksOf(desktopUser)).toMatchObject([
        {
          state: 'revoked',
          revoked_by_type: 'canonical_admin',
          revoked_by_canonical_admin_user_id: admin.userId,
          revoked_by_id: null,
          revoked_by_control_admin_id: null,
        },
      ])
      // The end of the link, of its parent and of the account.
      expect(events).toHaveLength(3)
      for (const event of events) {
        expect(event).toMatchObject({
          operator_sub: admin.userId,
          operator_user_id: admin.userId,
          operator_identity_namespace: 'canonical_admin',
        })
      }
      for (const event of events.slice(0, 2)) {
        expect(detailOf(event)).toContain(
          `;actor_type:canonical_admin;actor_canonical_admin_user_id:${admin.userId};`
        )
      }
      expect(
        await rowsOf('control_admin_deletion_audit', 'target_admin_id = $1', [removed])
      ).toMatchObject([{ actor_admin_id: admin.userId, actor_username: null }])
    }
  )

  it('a removal and a demotion of the administrator who removes follow each other', async () => {
    const [admin, demoting] = [await administrator(), await administrator()]
    const { id, link } = await linkedAccount(await member())
    const stored = async () => ({
      links: await linksOf(link.user_id as string),
      account: await rowsOf('control_admin_users', 'id = $1', [id]),
      audit: await rowsOf('control_admin_deletion_audit', 'target_admin_id = $1', [id]),
    })
    const before = await stored()
    const holdAccount = () =>
      session('SELECT 1 FROM control_admin_users WHERE id = $1 FOR UPDATE', [id])

    // The session is good when the request comes in, and the demotion commits
    // while the removal waits.
    const holder = await holdAccount()
    const demotion = await openDemotion(demoting, admin.userId)
    const refused = started(removeAccount(admin, id))
    await sessionsWait(1)
    const events = await eventsOf(async () => {
      await demotion.commit()
      await holder.commit()
      await expect(refused).rejects.toMatchObject({ status: 401, code: 'admin_proof_stale' })
    })
    expect(events).toEqual([])
    expect(await stored()).toEqual(before)

    // A demotion that comes later waits for the removal.
    const other = await administrator()
    const again = await holdAccount()
    const removal = started(removeAccount(other, id))
    await sessionsWait(1)
    const later = started(demote(demoting, other.userId))
    await sessionsWait(2)
    await again.commit()
    expect(await removal).toEqual({ deleted: true })
    await later
    expect(await linksOf(link.user_id as string)).toMatchObject([
      { state: 'revoked', revoked_by_canonical_admin_user_id: other.userId },
    ])
  })

  it.each(['the administrator who removes', 'somebody else'])(
    'a removal and the retirement of the linked Desktop user both end, when that is %s',
    async who => {
      const [admin, manager] = [await administrator(), await member()]
      const desktopUser = who === 'somebody else' ? await member() : admin.userId
      const { id, link } = await linkedAccount(desktopUser)
      const holder = await session(
        'SELECT 1 FROM gfs_desktop_operator_links WHERE id = $1 FOR UPDATE',
        [link.id]
      )
      const removal = started(removeAccount(admin, id))
      await sessionsWait(1)
      const retirement = started(
        retireDesktopUser(
          { kind: 'platform_user', desktopUserId: manager },
          desktopUser,
          'fixture',
          randomUUID(),
          null
        )
      )
      await sessionsWait(2)
      await holder.commit()
      expect(await removal).toEqual({ deleted: true })
      expect(await retirement).toMatchObject({ outcome: 'retired' })
      expect(await linksOf(desktopUser)).toMatchObject([
        { state: 'revoked', row_version: 2, revoked_by_canonical_admin_user_id: admin.userId },
      ])
    }
  )

  // ── A transaction of the caller ───────────────────────────────────────────

  it('a transaction that creates the administrator can create the link too', async () => {
    const setup = (id: string, end: 'commit' | 'rollback') =>
      withTransaction(async db => {
        await db.query('INSERT INTO users (id, email, is_administrator) VALUES ($1, $2, true)', [
          id,
          `fixture-${id}@example.test`,
        ])
        const { rows } = await db.query(
          'SELECT admin_authority_generation::text AS generation FROM users WHERE id = $1',
          [id]
        )
        const { generation } = rows[0] as { generation: string }
        const result = await links.linkInTransaction(db, {
          actor: { kind: 'canonical_admin', userId: id },
          parent: { kind: 'canonical_admin', userId: id, generation },
          desktopUserId: id,
          source: 'initial_setup',
          requestId: 'fixture-setup',
        })
        if (end === 'rollback') throw new Error('fixture rollback')
        return result
      })
    const id = randomUUID()
    const undone = await eventsOf(() =>
      expect(setup(id, 'rollback')).rejects.toThrow('fixture rollback')
    )
    expect([undone, await linksOf(id)]).toEqual([[], []])

    const events = await eventsOf(async () => {
      const locked = await locksOf(async () => {
        expect(await setup(id, 'commit')).toMatchObject({ created: true })
      })
      expect(locked).toEqual([{ id, mode: 'NO KEY UPDATE' }])
    })
    expect(await linksOf(id)).toMatchObject([{ ...ownedBy(id), state: 'active' }])
    expect(events).toMatchObject([
      {
        operator_sub: id,
        operator_identity_namespace: 'canonical_admin',
        request_id: 'fixture-setup',
      },
    ])
  })

  // ── Old accounts ──────────────────────────────────────────────────────────

  const dependenciesOf = (service: GfsDesktopOperatorLinkService) =>
    (
      service as unknown as {
        dependencies: {
          appendPermissionEvents: typeof appendControlApiPermissionEventsInTransaction
        }
      }
    ).dependencies

  /**
   * Runs `work` with ids and a time that are the same in every run. A hash of an
   * event covers all of them.
   */
  async function repeatable<T>(work: () => Promise<T>): Promise<T> {
    await owner.query(`
      CREATE SCHEMA fixture_ids;
      CREATE SEQUENCE fixture_ids.used;
      CREATE FUNCTION fixture_ids.gen_random_uuid() RETURNS uuid LANGUAGE sql VOLATILE AS $$
        SELECT ('dbdbdbdb-0000-4000-8000-' || lpad(nextval('fixture_ids.used')::text, 12, '0'))::uuid
      $$;
      GRANT USAGE ON SCHEMA fixture_ids TO control_api_runtime;
      GRANT USAGE ON SEQUENCE fixture_ids.used TO control_api_runtime;
      ALTER TABLE control_admin_deletion_audit
        ALTER COLUMN id SET DEFAULT fixture_ids.gen_random_uuid();
      ALTER TABLE desktop_user_retirement_operations
        ALTER COLUMN id SET DEFAULT fixture_ids.gen_random_uuid();
    `)
    const usual = serving
    serving = servingPool('-c search_path=fixture_ids,pg_catalog,public')
    let used = 0
    const numbered = vi
      .spyOn(dependenciesOf(links), 'appendPermissionEvents')
      .mockImplementation((db, params) => {
        used += 1
        return appendControlApiPermissionEventsInTransaction(db, {
          operationId: `aaaaaaaa-0000-4000-8000-${String(used).padStart(12, '0')}`,
          ...Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined)),
        } as typeof params)
      })
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T00:00:00Z') })
    try {
      return await work()
    } finally {
      vi.useRealTimers()
      numbered.mockRestore()
      await endPoolAndWaitForClients(serving)
      serving = usual
    }
  }

  /** Everything that an old account can do with a link: the answers, the rows and the events. */
  async function whatOldAccountsDo() {
    const id = (number: number) => `11111111-0000-4000-8000-00000000000${number}`
    const [first, second, third] = [id(1), id(2), id(3)] as const
    const [linked, removed, left, manager] = [id(4), id(5), id(6), id(7)] as const
    for (const admin of [first, second, third]) await oldAccount(admin)
    for (const person of [linked, removed, left, manager]) await member(false, person)

    const answers: Record<string, unknown> = {}
    const headers = { 'x-correlation-id': id(8) }
    const ask = async (
      what: string,
      admin: string,
      method: 'get' | 'post' | 'delete',
      path: string,
      body: object = {},
      more: Record<string, string> = {}
    ) => {
      answers[what] = await send(oldSession(admin), method, path, body, { ...headers, ...more })
    }
    const attempt = async (what: string, work: () => Promise<unknown>) => {
      answers[what] = await work().then(
        () => 'done',
        ({ code, conflictIdentity }: Row) => ({ code, conflictIdentity })
      )
    }
    const setup = () =>
      provisionAdminDesktopWorkspace({
        controlAdminId: first,
        email: `fixture-${linked}@example.test`,
        displayName: 'Fixture',
        passwordHash: 'fixture',
        agentNames: [],
        contextIds: [],
        linkDesktopOperator: true,
        requestId: 'fixture-setup',
        seedPassword: false,
      })
    const link = (desktopUserId: string, controlAdminId: string) => () =>
      links.link({
        desktopUserId,
        controlAdminId,
        operatorSub: first,
        source: 'initial_setup',
        requestId: null,
      })

    const events = await eventsOf(async () => {
      await attempt('first setup', setup)
      await attempt('first setup again', setup)
      await attempt('another administrator for the same Desktop user', link(linked, second))
      await attempt('another Desktop user for the same administrator', link(removed, first))
      await ask('read the active link', second, 'get', linkPath(first))
      await ask('revoke without a reason', first, 'delete', linkPath(first))
      await ask('revoke an old version', first, 'delete', linkPath(first), {
        rowVersion: 9,
        reason: 'fixture',
      })
      await ask('revoke', second, 'delete', linkPath(first), { rowVersion: 1, reason: 'fixture' })
      await ask('revoke again', second, 'delete', linkPath(first), { reason: 'fixture' })
      await ask('read the revoked link', second, 'get', linkPath(first))
      await attempt('link the same pair again', link(linked, first))
      const reactivate = `${linkPath(first)}/reactivate`
      await ask('reactivate without a version', first, 'post', reactivate, { reason: 'fixture' })
      await ask('reactivate an old version', first, 'post', reactivate, {
        rowVersion: 9,
        reason: 'fixture',
      })
      const confirmed = { rowVersion: 2, reason: 'fixture' }
      await ask('reactivate', first, 'post', reactivate, confirmed)
      await ask('reactivate again', first, 'post', reactivate, confirmed)
      await ask('read the successor', first, 'get', linkPath(first))
      await ask('read the id of a member', first, 'get', linkPath(manager))
      await ask('revoke with the id of a member', first, 'delete', linkPath(manager))
      await ask(
        'reactivate with the id of a member',
        first,
        'post',
        `${linkPath(manager)}/reactivate`,
        confirmed
      )
      await ask('remove the administrator', second, 'delete', `/admin/control-admins/${first}`)

      await attempt('link the second pair', link(removed, second))
      await ask(
        'remove the Desktop user',
        third,
        'delete',
        `/admin/users/${removed}`,
        { reason: 'fixture' },
        { 'Idempotency-Key': 'fixture' }
      )
      await attempt('link the third pair', link(left, third))
      await attempt('a team manager removes the Desktop user', () =>
        retireDesktopUser(
          { kind: 'platform_user', desktopUserId: manager },
          left,
          'fixture',
          'fixture',
          null
        )
      )
    })
    const rows = await rowsOf(
      'gfs_desktop_operator_links',
      'user_id = ANY($1::uuid[]) ORDER BY lineage_id, generation',
      [[linked, removed, left]]
    )
    // The database wrote these with its own clock.
    const TIMES = ['created_at', 'revoked_at']
    return {
      answers,
      rows: rows.map(row =>
        Object.fromEntries(
          Object.entries(row).map(([column, value]) => [
            column,
            TIMES.includes(column) && value !== null ? 'TIME' : value,
          ])
        )
      ),
      events: events.map(event => ({
        source_event_id: event.source_event_id,
        operator_sub: event.operator_sub,
        operator_identity_namespace: event.operator_identity_namespace,
        target_ref: event.target_ref,
        request_id: event.request_id,
        payload_metadata: event.payload_metadata,
        payload_sha256: event.payload_sha256,
      })),
    }
  }

  it('links of old accounts work unchanged while these administer the deployment', async () => {
    await legacyMode()
    expect(await repeatable(whatOldAccountsDo)).toEqual(
      JSON.parse(await readFile(OLD_ACCOUNTS, 'utf8'))
    )
  })
})
