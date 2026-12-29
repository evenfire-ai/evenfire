import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import {
  MAX_REBUILD_ROWS,
  parseBindingMismatchError,
  parseInvalidBatchError,
  parseRebuildEndResponse,
  parseRebuildNotActiveError,
  parseRebuildPoll,
  parseRebuildRegisterResponse,
  parseRebuildResultAnnotation,
  parseRebuildStartResponse,
  parseRebuildStatusResponse,
  parseStaleEpochError,
  parseUnknownNonceError,
  serializeRebuildPhase,
} from '@clerum/session-catalog-contract'
import { config } from '../src/config.js'
import { initDb } from '../src/db.js'
import {
  sessionCatalogEpochAdoptedTotal,
  sessionCatalogIngestDroppedTotal,
  sessionCatalogPendingConnectDroppedTotal,
  sessionCatalogRebuildTotal,
  sessionCatalogTitleUnavailableTotal,
} from '../src/observability/metrics.js'
import {
  sessionCatalogHostsNeedingRebuild,
  sessionCatalogResultAnnotationFailedTotal,
  setSessionCatalogNeedsRebuildSource,
} from '../src/observability/metrics.js'
import { createAuthMcpHostRoutes } from '../src/routes/auth/mcp-host/index.js'
import { WAKE_REQUESTED_ANNOTATION } from '../src/services/hostWakeAction.js'
import { K8sNotFoundError } from '../src/services/resourceService.js'
import { countHostsNeedingRebuild } from '../src/services/sessionCatalog/readService.js'
import {
  registerSessionCatalogRebuild,
  writeRebuildResultAnnotation,
} from '../src/services/sessionCatalog/rebuildService.js'
import { issueMcpHostAccessJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { grantUserAgent, readAll } from './helpers/sessionCatalogRead.js'
import {
  SessionCatalogDatabase,
  databaseUrl,
  dbId,
  deleteEvent,
  quoteIdent,
  session,
  upsertEvent,
} from './helpers/sessionCatalogRealPostgres.js'
import {
  HCC_REBUILDS_PATH,
  RebuildHarness,
  internalControlToken,
  pausingPool,
  snapshotRow,
} from './helpers/sessionCatalogRebuildHarness.js'
import './realPostgres.requirement.js'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

// The limiter's Postgres counter runs on its own pool, outside this suite's
// database. It answers "allowed" here, or "backend unavailable" when a test
// needs the limiter's own in-process counter to count for real.
const limiterBackend = vi.hoisted(() => ({ available: true }))
vi.mock('../src/services/rateLimiterService.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/rateLimiterService.js')>()),
  checkAndIncrement: vi.fn(async () => ({
    allowed: limiterBackend.available,
    remaining: 99,
    resetMs: Date.now() + 60_000,
    windowStartMs: Date.now(),
    count: 1,
    backendAvailable: limiterBackend.available,
  })),
}))

// The attempt cap the rebuild service reads from the contract. Lowered by one
// test to prove the service takes it from MAX_ATTEMPTS and not from a literal.
const attemptCap = vi.hoisted(() => ({ override: undefined as number | undefined }))
vi.mock('@clerum/session-catalog-contract', async importOriginal => {
  const actual = await importOriginal<typeof import('@clerum/session-catalog-contract')>()
  return {
    ...actual,
    get MAX_ATTEMPTS() {
      return attemptCap.override ?? actual.MAX_ATTEMPTS
    },
  }
})

// The production routes reach the wake generation through the core pool. It
// answers from this suite's database only while `target` is set, and is the
// real core pool otherwise.
const corePoolRoute = vi.hoisted(() => ({ target: undefined as unknown }))
vi.mock('../src/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/db.js')>()
  const routed = new Proxy(actual.pool, {
    get(base, prop) {
      const target = (corePoolRoute.target ?? base) as typeof base
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return { ...actual, pool: routed, corePool: routed }
})

/**
 * The Kubernetes side of executeHostWake: Host objects by name, as the
 * apiserver answers them, and every annotation patch, in order.
 */
class HostLifecycleGateway {
  readonly hosts = new Map<string, unknown>()
  readonly wakePatches: Array<{ name: string; key: string; value: number; namespace?: string }> = []
  readonly resultPatches: Array<{ name: string; annotations: Record<string, string> }> = []

  async getResource(plural: string, name: string): Promise<unknown> {
    if (plural !== 'hosts') throw new Error(`unexpected plural ${plural}`)
    const host = this.hosts.get(name)
    if (host === undefined) throw new K8sNotFoundError(`hosts/${name} not found`)
    return host
  }

  async patchAnnotationMonotonic(
    _plural: string,
    name: string,
    key: string,
    value: number,
    namespace?: string
  ): Promise<unknown> {
    this.wakePatches.push({ name, key, value, namespace })
    return {}
  }

  async patchResourceAnnotations(
    _plural: string,
    name: string,
    annotations: Record<string, string>
  ): Promise<unknown> {
    this.resultPatches.push({ name, annotations })
    return {}
  }
}

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

// Short enough that a backdated registration is past it, long enough that a
// fresh one never is during a test.
const TIMEOUT_MS = 60_000

type CounterLike = {
  get(): Promise<{ values: Array<{ value: number; labels: Record<string, unknown> }> }>
}

async function counterValue(counter: CounterLike, labels: Record<string, string> = {}) {
  const match = (await counter.get()).values.find(v =>
    Object.entries(labels).every(([k, want]) => v.labels[k] === want)
  )
  return match?.value ?? 0
}

function newHostRef(): string {
  return `host-${randomBytes(5).toString('hex')}`
}

function newNonce(): string {
  return `n-${randomBytes(6).toString('hex')}`
}

describeRealPostgres('session catalog rebuild (C5/C5.1/C6) on real PostgreSQL', () => {
  const database = `session_catalog_rb_${randomBytes(6).toString('hex')}`
  let adminPool: Pool | undefined
  let pool: Pool | undefined
  let runtimePool: Pool | undefined
  let db!: SessionCatalogDatabase
  let userId: string
  let h!: RebuildHarness

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE ${quoteIdent(database)}`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
    await initDb({ connect: () => pool!.connect() })
    runtimePool = new Pool({
      connectionString: databaseUrl(adminUrl, database),
      options: '-c role=control_api_runtime',
    })
    db = new SessionCatalogDatabase(pool, runtimePool)
    userId = await db.seedUser()
  }, 60_000)

  afterAll(async () => {
    try {
      await endPoolAndWaitForClients(runtimePool)
      await endPoolAndWaitForClients(pool)
      if (!adminPool) return
      await waitForDatabaseConnectionsToClose(adminPool, database)
      await adminPool.query(`DROP DATABASE IF EXISTS ${quoteIdent(database)}`)
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(() => {
    h = new RebuildHarness({ pool: runtimePool!, timeoutMs: TIMEOUT_MS })
  })

  // The observable catalog of a Host: what the C7 read lists for the user
  // with the Host granted, page by page, by chatId (T4). Every session here
  // has the same lastActivityAt, so the keyset order is the chatId order.
  async function visible(hostRef: string) {
    await grantUserAgent(db.admin, userId, hostRef)
    return (await readAll(runtimePool!, { userId, agent: hostRef })).map(i => i.chatId)
  }

  // The C7 item of one session, or undefined when the read does not list it.
  async function item(hostRef: string, chatId: string) {
    await grantUserAgent(db.admin, userId, hostRef)
    return (await readAll(runtimePool!, { userId, agent: hostRef })).find(i => i.chatId === chatId)
  }

  async function row(hostRef: string, chatId: string) {
    return (await db.rows(hostRef)).find(r => r.chatId === chatId)
  }

  async function backdateRegistration(hostRef: string, nonce: string) {
    await db.admin.query(
      `UPDATE session_catalog_rebuilds SET registered_at = now() - interval '2 minutes'
        WHERE host_ref = $1 AND nonce = $2`,
      [hostRef, nonce]
    )
  }

  async function statusOf(hostRef: string) {
    const res = await h.status(hostRef)
    expect(res.status).toBe(200)
    const parsed = parseRebuildStatusResponse(res.body)
    if (!parsed.ok) throw new Error(`not a status response: ${JSON.stringify(res.body)}`)
    return parsed
  }

  async function started(res: { status: number; body: unknown }) {
    expect(res.status).toBe(200)
    const parsed = parseRebuildStartResponse(res.body)
    if (!parsed.ok) throw new Error(`not a start response: ${JSON.stringify(res.body)}`)
    return parsed.attempt
  }

  function notActive(res: { status: number; body: unknown }) {
    expect(res.status).toBe(409)
    return parseRebuildNotActiveError(res.body)
  }

  function annotation(hostRef: string) {
    const value = h.gateway.last(hostRef)
    return value === undefined ? undefined : parseRebuildResultAnnotation(value)
  }

  function s(hostRef: string, chatId: string, extra: Record<string, unknown> = {}) {
    return session({ userId, hostRef, chatId, ...extra })
  }

  describe('HTTP contract', () => {
    it('HCC routes answer 401 without a token and 403 for a non-hcc issuer, without writing', async () => {
      const hostRef = newHostRef()
      const nonce = newNonce()
      const anonymous = await request(h.app)
        .post('/auth/session-catalog/rebuilds')
        .send({ hostRef, nonce })
      expect(anonymous.status).toBe(401)
      const wrc = await h.register(hostRef, nonce, internalControlToken('wrc'))
      expect(wrc.status).toBe(403)
      expect(wrc.body).toEqual({ error: 'issuer_not_allowed' })
      const wrcStatus = await h.status(hostRef, internalControlToken('wrc'))
      expect(wrcStatus.status).toBe(403)
      expect(await db.host(hostRef)).toBeNull()
      // Witness: the same request with an hcc token registers.
      expect((await h.register(hostRef, nonce)).status).toBe(201)
    })

    it('HCC routes answer 400 for a malformed hostRef or nonce', async () => {
      expect((await h.register('Not_A_Host', newNonce())).status).toBe(400)
      expect((await h.register(newHostRef(), 'BAD')).status).toBe(400)
      expect((await h.status('Not_A_Host')).status).toBe(400)
    })

    it('the HCC status read of a Host without rebuilds answers 404 unknown_nonce', async () => {
      const res = await h.status(newHostRef())
      expect(res.status).toBe(404)
      expect(parseUnknownNonceError(res.body)).toMatchObject({ ok: true })
    })

    it('a phase with an invalid envelope answers 400 before verifying any JWT', async () => {
      const hostRef = newHostRef()
      const res = await request(h.app)
        .post('/mcp-host/session-catalog/rebuild')
        .send({ phase: 'start', nonce: 'x' })
      expect(res.status).toBe(400)
      expect(parseInvalidBatchError(res.body)).toMatchObject({ ok: true })
      expect(res.body.eventIndex).toBeUndefined()
      expect(await db.host(hostRef)).toBeNull()
    })

    it('a valid phase without a token answers 401; a recipe-shaped binding answers 403', async () => {
      const hostRef = newHostRef()
      const nonce = newNonce()
      await h.register(hostRef, nonce)
      const body = serializeRebuildPhase({
        phase: 'start',
        nonce,
        hostEpoch: `${dbId()}.1`,
        snapshotVersion: 0,
      })
      const anonymous = await request(h.app).post('/mcp-host/session-catalog/rebuild').send(body)
      expect(anonymous.status).toBe(401)
      const recipe = await h.phase(
        hostRef,
        body,
        issueMcpHostAccessJwt('sandbox-recipes', 'some-recipe').token
      )
      expect(recipe.status).toBe(403)
      expect(parseBindingMismatchError(recipe.body)).toMatchObject({ ok: true })
      expect((await statusOf(hostRef)).status).toBe('pending')
    })

    it('a phase for a nonce never registered on the Host answers 404 unknown_nonce', async () => {
      const hostRef = newHostRef()
      await h.register(hostRef, newNonce())
      const res = await h.start(hostRef, newNonce(), `${dbId()}.1`, 0)
      expect(res.status).toBe(404)
      expect(parseUnknownNonceError(res.body)).toMatchObject({ ok: true })
      // Another Host's token never reaches this Host's rebuild either.
      const other = await h.start(newHostRef(), newNonce(), `${dbId()}.1`, 0)
      expect(other.status).toBe(404)
    })

    it('the poll answers 204 without an active rebuild and the active one with currentEpoch otherwise', async () => {
      const hostRef = newHostRef()
      expect((await h.poll(hostRef)).status).toBe(204)
      const nonce = newNonce()
      await h.register(hostRef, nonce)
      const pending = await h.poll(hostRef)
      expect(pending.status).toBe(200)
      expect(parseRebuildPoll(pending.body)).toEqual({
        ok: true,
        nonce,
        attempt: 0,
        currentEpoch: null,
      })
    })
  })

  it('S-4 (H4): a snapshot row older than a live delete marks it without reviving it', async () => {
    const hostRef = newHostRef()
    const nonce = newNonce()
    const epoch = `${dbId()}.1`
    await h.register(hostRef, nonce)
    const attempt = await started(await h.start(hostRef, nonce, epoch, 5))
    await h.ingest(hostRef, epoch, [
      upsertEvent(10, s(hostRef, 'c1')),
      deleteEvent(30, s(hostRef, 'c1')),
    ])
    expect(
      (await h.rows(hostRef, nonce, attempt, 0, [snapshotRow(s(hostRef, 'c1'), 20)])).status
    ).toBe(204)
    expect(await row(hostRef, 'c1')).toMatchObject({ deleted: true, version: 30 })
    expect((await h.end(hostRef, nonce, attempt, 1)).status).toBe(200)
    expect(await visible(hostRef)).toEqual([])
  })

  it('S-5 (H5): a snapshot row older than a live upsert keeps the live fields and survives the swap', async () => {
    const hostRef = newHostRef()
    const nonce = newNonce()
    const epoch = `${dbId()}.1`
    await h.register(hostRef, nonce)
    const attempt = await started(await h.start(hostRef, nonce, epoch, 5))
    await h.ingest(hostRef, epoch, [upsertEvent(30, s(hostRef, 'c1', { turnCount: 9 }))])
    await h.rows(hostRef, nonce, attempt, 0, [snapshotRow(s(hostRef, 'c1', { turnCount: 4 }), 20)])
    // The row the snapshot did not rewrite is still marked, so it counts.
    expect(parseRebuildEndResponse((await h.end(hostRef, nonce, attempt, 1)).body)).toMatchObject({
      status: 'completed',
      rowCount: 1,
    })
    expect(await visible(hostRef)).toEqual(['c1'])
    expect(await row(hostRef, 'c1')).toMatchObject({ version: 30 })
    expect(await item(hostRef, 'c1')).toMatchObject({ turnCount: 9 })
  })

  it('S-6 (H6): a live event between V and W_p converges to the page whichever lands first', async () => {
    const hostRef = newHostRef()
    const nonce = newNonce()
    const epoch = `${dbId()}.1`
    await h.register(hostRef, nonce)
    const attempt = await started(await h.start(hostRef, nonce, epoch, 10))
    // c1: the live event lands before its page row; c2: after it.
    await h.ingest(hostRef, epoch, [upsertEvent(15, s(hostRef, 'c1', { turnCount: 1 }))])
    await h.rows(hostRef, nonce, attempt, 0, [
      snapshotRow(s(hostRef, 'c1', { turnCount: 5 }), 20),
      snapshotRow(s(hostRef, 'c2', { turnCount: 6 }), 20),
    ])
    await h.ingest(hostRef, epoch, [upsertEvent(16, s(hostRef, 'c2', { turnCount: 2 }))])
    expect((await h.end(hostRef, nonce, attempt, 1)).status).toBe(200)
    expect(await visible(hostRef)).toEqual(['c1', 'c2'])
    expect(await row(hostRef, 'c1')).toMatchObject({ version: 20 })
    expect(await row(hostRef, 'c2')).toMatchObject({ version: 20 })
    expect(await item(hostRef, 'c1')).toMatchObject({ turnCount: 5 })
    expect(await item(hostRef, 'c2')).toMatchObject({ turnCount: 6 })
  })

  it('S-7 (H7): a snapshot row at exactly the stored version is marked and kept through the swap', async () => {
    const hostRef = newHostRef()
    const nonce = newNonce()
    const epoch = `${dbId()}.1`
    await h.register(hostRef, nonce)
    const attempt = await started(await h.start(hostRef, nonce, epoch, 20))
    // A Host gives one version one content, so the live event and the
    // snapshot row of v20 are the same session. Whether the tie rewrites the
    // fields is then unobservable; what matters is that the row is marked.
    const c1 = s(hostRef, 'c1', { turnCount: 7 })
    await h.ingest(hostRef, epoch, [upsertEvent(20, c1)])
    expect((await h.rows(hostRef, nonce, attempt, 0, [snapshotRow(c1, 20)])).status).toBe(204)
    const marked = await db.admin.query<{ rebuild_mark: string | null }>(
      `SELECT rebuild_mark FROM session_catalog WHERE host_ref = $1 AND chat_id = 'c1'`,
      [hostRef]
    )
    expect(marked.rows).toEqual([{ rebuild_mark: `${nonce}:${attempt}` }])
    // version 20 <= V = 20: only the mark keeps it through the swap.
    expect(parseRebuildEndResponse((await h.end(hostRef, nonce, attempt, 1)).body)).toEqual({
      ok: true,
      status: 'completed',
      rowCount: 1,
      error: null,
    })
    expect(await visible(hostRef)).toEqual(['c1'])
    expect(await row(hostRef, 'c1')).toMatchObject({ version: 20 })
    expect(await item(hostRef, 'c1')).toMatchObject({ turnCount: 7 })
  })

  it('S-8 (H8): rows the Host no longer reports go in the swap, of an earlier epoch or at or below V', async () => {
    const hostRef = newHostRef()
    const nonce = newNonce()
    const d = dbId()
    await h.ingest(hostRef, `${d}.1`, [
      upsertEvent(1, s(hostRef, 'old-epoch')),
      upsertEvent(2, s(hostRef, 'kept')),
    ])
    await h.register(hostRef, nonce)
    const attempt = await started(await h.start(hostRef, nonce, `${d}.2`, 10))
    await h.ingest(hostRef, `${d}.2`, [upsertEvent(5, s(hostRef, 'below-v'))])
    await h.ingest(hostRef, `${d}.2`, [upsertEvent(11, s(hostRef, 'live-above-v'))])
    await h.rows(hostRef, nonce, attempt, 0, [snapshotRow(s(hostRef, 'kept'), 10)])
    const res = await h.end(hostRef, nonce, attempt, 1)
    expect(parseRebuildEndResponse(res.body)).toEqual({
      ok: true,
      status: 'completed',
      rowCount: 1,
      error: null,
    })
    expect(await visible(hostRef)).toEqual(['kept', 'live-above-v'])
  })

  it('S-9 (H9): a session deleted on the Host before its page is swapped out and its late delete leaves a tombstone', async () => {
    const hostRef = newHostRef()
    const nonce = newNonce()
    const epoch = `${dbId()}.1`
    await h.register(hostRef, nonce)
    const attempt = await started(await h.start(hostRef, nonce, epoch, 10))
    await h.ingest(hostRef, epoch, [upsertEvent(5, s(hostRef, 'c1'))])
    await h.rows(hostRef, nonce, attempt, 0, [])
    expect((await h.end(hostRef, nonce, attempt, 1)).status).toBe(200)
    expect(await row(hostRef, 'c1')).toBeUndefined()
    await h.ingest(hostRef, epoch, [deleteEvent(15, s(hostRef, 'c1'))])
    expect(await row(hostRef, 'c1')).toMatchObject({ deleted: true, version: 15 })
    expect(await visible(hostRef)).toEqual([])
  })

  it('S-10 (H10/H23): the swap purges processed tombstones and a late duplicate does not resurrect them', async () => {
    const hostRef = newHostRef()
    const nonce = newNonce()
    const epoch = `${dbId()}.1`
    await h.register(hostRef, nonce)
    const attempt = await started(await h.start(hostRef, nonce, epoch, 1))
    await h.ingest(hostRef, epoch, [upsertEvent(2, s(hostRef, 'c1'))])
    await h.ingest(hostRef, epoch, [deleteEvent(3, s(hostRef, 'c1'))])
    await h.rows(hostRef, nonce, attempt, 0, [])
    expect((await h.end(hostRef, nonce, attempt, 1)).status).toBe(200)
    // Version 3 > V = 1 survives the swap; at or below last_applied it is purged.
    expect(await db.rows(hostRef)).toEqual([])
    const resend = await h.ingest(hostRef, epoch, [upsertEvent(2, s(hostRef, 'c1'))])
    expect(resend.status).toBe(200)
    expect(await db.rows(hostRef)).toEqual([])
    expect(await visible(hostRef)).toEqual([])
  })

  // A Host restored to a checkpoint taken before the delete reports the
  // session again under a new epoch: the snapshot row clears the tombstone of
  // the earlier epoch instead of keeping it deleted.
  it('S-10c: a snapshot row of a new epoch clears a tombstone of the earlier epoch', async () => {
    const hostRef = newHostRef()
    const nonce = newNonce()
    const d = dbId()
    await h.ingest(hostRef, `${d}.1`, [
      upsertEvent(1, s(hostRef, 'c1')),
      deleteEvent(2, s(hostRef, 'c1')),
    ])
    expect(await row(hostRef, 'c1')).toMatchObject({ deleted: true, version: 2 })
    await h.register(hostRef, nonce)
    const attempt = await started(await h.start(hostRef, nonce, `${d}.2`, 1))
    expect(
      (await h.rows(hostRef, nonce, attempt, 0, [snapshotRow(s(hostRef, 'c1'), 1)])).status
    ).toBe(204)
    expect(parseRebuildEndResponse((await h.end(hostRef, nonce, attempt, 1)).body)).toMatchObject({
      status: 'completed',
      rowCount: 1,
    })
    expect(await row(hostRef, 'c1')).toMatchObject({ deleted: false, version: 1 })
    expect(await visible(hostRef)).toEqual(['c1'])
  })

  it('S-13 (H13): a restarted Host raises the attempt; the old attempt is rejected and its unsent rows go', async () => {
    const hostRef = newHostRef()
    const nonce = newNonce()
    const d = dbId()
    await h.register(hostRef, nonce)
    const first = await started(await h.start(hostRef, nonce, `${d}.1`, 0))
    expect(first).toBe(1)
    await h.rows(hostRef, nonce, first, 0, [
      snapshotRow(s(hostRef, 'c1'), 1),
      snapshotRow(s(hostRef, 'c2'), 1),
    ])
    const second = await started(await h.start(hostRef, nonce, `${d}.2`, 0))
    expect(second).toBe(2)
    const lateRows = await h.rows(hostRef, nonce, first, 1, [snapshotRow(s(hostRef, 'c3'), 1)])
    expect(notActive(lateRows)).toMatchObject({ ok: true, status: 'running' })
    await h.rows(hostRef, nonce, second, 0, [snapshotRow(s(hostRef, 'c1'), 1)])
    expect(notActive(await h.end(hostRef, nonce, first, 1))).toMatchObject({ status: 'running' })
    const done = await h.end(hostRef, nonce, second, 1)
    expect(parseRebuildEndResponse(done.body)).toMatchObject({ status: 'completed', rowCount: 1 })
    expect(await visible(hostRef)).toEqual(['c1'])
  })

  it('S-14 (H14): a repeated page is idempotent; a missing page fails the rebuild without a swap', async () => {
    const hostRef = newHostRef()
    const d = dbId()
    const nonce = newNonce()
    await h.register(hostRef, nonce)
    const attempt = await started(await h.start(hostRef, nonce, `${d}.1`, 0))
    await h.rows(hostRef, nonce, attempt, 0, [snapshotRow(s(hostRef, 'c1'), 1)])
    await h.rows(hostRef, nonce, attempt, 0, [snapshotRow(s(hostRef, 'c1'), 1)])
    await h.rows(hostRef, nonce, attempt, 1, [snapshotRow(s(hostRef, 'c2'), 1)])
    const done = await h.end(hostRef, nonce, attempt, 2)
    expect(parseRebuildEndResponse(done.body)).toMatchObject({ status: 'completed', rowCount: 2 })

    const nonce2 = newNonce()
    await h.ingest(hostRef, `${d}.1`, [upsertEvent(1, s(hostRef, 'unreported'))])
    await h.register(hostRef, nonce2)
    const attempt2 = await started(await h.start(hostRef, nonce2, `${d}.2`, 5))
    await h.rows(hostRef, nonce2, attempt2, 0, [snapshotRow(s(hostRef, 'c1'), 5)])
    const incomplete = await h.end(hostRef, nonce2, attempt2, 2)
    expect(parseRebuildEndResponse(incomplete.body)).toEqual({
      ok: true,
      status: 'failed',
      rowCount: null,
      error: 'incomplete_pages',
    })
    // A retried end of the same attempt gets the same failure, not a 409.
    const retried = await h.end(hostRef, nonce2, attempt2, 2)
    expect(retried.status).toBe(200)
    expect(retried.body).toEqual(incomplete.body)
    expect(await visible(hostRef)).toEqual(['c1', 'c2', 'unreported'])
    expect(await statusOf(hostRef)).toMatchObject({ status: 'failed', error: 'incomplete_pages' })
    expect(annotation(hostRef)).toMatchObject({
      nonce: nonce2,
      status: 'failed',
      error: 'incomplete_pages',
    })
  })

  it('S-18 (H19): the deadline and a concurrent end serialize; the late end gets 409 and no swap runs', async () => {
    const hostRef = newHostRef()
    const nonce = newNonce()
    const d = dbId()
    await h.ingest(hostRef, `${d}.1`, [upsertEvent(1, s(hostRef, 'old'))])
    await h.register(hostRef, nonce)
    const attempt = await started(await h.start(hostRef, nonce, `${d}.2`, 0))
    await h.rows(hostRef, nonce, attempt, 0, [])
    await backdateRegistration(hostRef, nonce)
    const [status, end] = await Promise.all([h.status(hostRef), h.end(hostRef, nonce, attempt, 1)])
    expect(parseRebuildStatusResponse(status.body)).toMatchObject({
      status: 'failed',
      error: 'timeout',
    })
    expect(notActive(end)).toMatchObject({ status: 'failed', rebuildError: 'timeout' })
    expect(await visible(hostRef)).toEqual(['old'])
    expect(annotation(hostRef)).toMatchObject({ nonce, status: 'failed', error: 'timeout' })
  })

  it('S-20 (H24/H37): superseding writes the old nonce terminal, then the new one; never a pending value', async () => {
    const hostRef = newHostRef()
    const n1 = newNonce()
    const n2 = newNonce()
    await h.register(hostRef, n1)
    const a1 = await started(await h.start(hostRef, n1, `${dbId()}.1`, 0))
    const res = await h.register(hostRef, n2)
    expect(res.status).toBe(201)
    expect(parseRebuildRegisterResponse(res.body)).toEqual({
      ok: true,
      status: 'pending',
      latest: { nonce: n2, status: 'pending' },
    })
    expect(h.gateway.last(hostRef)).toBe(`${n1}:superseded:0:superseded`)
    expect(notActive(await h.end(hostRef, n1, a1, 0))).toMatchObject({
      status: 'superseded',
      rebuildError: 'superseded',
    })
    const d = dbId()
    const a2 = await started(await h.start(hostRef, n2, `${d}.1`, 0))
    await h.end(hostRef, n2, a2, 0)
    expect(h.gateway.values(hostRef)).toEqual([
      `${n1}:superseded:0:superseded`,
      `${n2}:completed:0:-`,
    ])
    for (const value of h.gateway.values(hostRef)) {
      expect(parseRebuildResultAnnotation(value)).toMatchObject({ ok: true })
    }
  })

  it("S-21 (H25): registering wakes the Host; one that never returns times out on HCC's read", async () => {
    const hostRef = newHostRef()
    const nonce = newNonce()
    expect((await h.register(hostRef, nonce)).status).toBe(201)
    expect(h.wake.count(hostRef)).toBe(1)
    expect(await statusOf(hostRef)).toMatchObject({ nonce, status: 'pending' })
    expect(h.wake.count(hostRef)).toBe(2)
    expect(h.gateway.values(hostRef)).toEqual([])
    await backdateRegistration(hostRef, nonce)
    expect(await statusOf(hostRef)).toMatchObject({ status: 'failed', error: 'timeout' })
    expect(h.wake.count(hostRef)).toBe(2)
    expect(h.gateway.values(hostRef)).toEqual([`${nonce}:failed:0:timeout`])
  })

  it('S-21 (C5.1): every HCC read of a terminal rebuild rewrites the annotation, repairing a failed write', async () => {
    const hostRef = newHostRef()
    const nonce = newNonce()
    await h.register(hostRef, nonce)
    const attempt = await started(await h.start(hostRef, nonce, `${dbId()}.1`, 0))
    h.gateway.failPatches = 1
    const failedBefore = await counterValue(sessionCatalogResultAnnotationFailedTotal)
    expect((await h.end(hostRef, nonce, attempt, 0)).status).toBe(200)
    expect(h.gateway.values(hostRef)).toEqual([])
    expect((await counterValue(sessionCatalogResultAnnotationFailedTotal)) - failedBefore).toBe(1)
    await statusOf(hostRef)
    expect(h.gateway.values(hostRef)).toEqual([`${nonce}:completed:0:-`])
  })

  it('S-24 (H27): a snapshot row of a deleted user is dropped as processed and the rebuild completes', async () => {
    const hostRef = newHostRef()
    const nonce = newNonce()
    await h.register(hostRef, nonce)
    const attempt = await started(await h.start(hostRef, nonce, `${dbId()}.1`, 0))
    const before = await sessionCatalogIngestDroppedTotal.get()
    const droppedBefore =
      before.values.find(v => v.labels.reason === 'unknown_user' && v.labels.path === 'rebuild')
        ?.value ?? 0
    const ghost = session({ userId: randomUUID(), hostRef, chatId: 'ghost' })
    expect(
      (
        await h.rows(hostRef, nonce, attempt, 0, [
          snapshotRow(ghost, 1),
          snapshotRow(s(hostRef, 'c1'), 1),
        ])
      ).status
    ).toBe(204)
    const done = await h.end(hostRef, nonce, attempt, 1)
    expect(parseRebuildEndResponse(done.body)).toMatchObject({ status: 'completed', rowCount: 1 })
    expect(await visible(hostRef)).toEqual(['c1'])
    const after = await sessionCatalogIngestDroppedTotal.get()
    const droppedAfter =
      after.values.find(v => v.labels.reason === 'unknown_user' && v.labels.path === 'rebuild')
        ?.value ?? 0
    expect(droppedAfter - droppedBefore).toBe(1)
  })

  describe('pendingConnect in snapshot rows (S13)', () => {
    const PENDING = { mcpServerName: 'github', requestId: 'req-1' }

    function waiting(hostRef: string, chatId: string, extra: Record<string, unknown> = {}) {
      return s(hostRef, chatId, { pendingApproval: true, ...extra })
    }

    // One complete rebuild of `rows` in the given epoch at snapshot version 0.
    async function rebuildWith(
      hostRef: string,
      epoch: string,
      rows: ReturnType<typeof snapshotRow>[]
    ) {
      const nonce = newNonce()
      expect((await h.register(hostRef, nonce)).status).toBe(201)
      const attempt = await started(await h.start(hostRef, nonce, epoch, 0))
      expect((await h.rows(hostRef, nonce, attempt, 0, rows)).status).toBe(204)
      const done = await h.end(hostRef, nonce, attempt, 1)
      expect(parseRebuildEndResponse(done.body)).toMatchObject({ status: 'completed' })
    }

    it('S-43 (H53): a snapshot row with the pair, then a live upsert above W_p without it', async () => {
      const hostRef = newHostRef()
      const epoch = `${dbId()}.1`
      await rebuildWith(hostRef, epoch, [
        snapshotRow(waiting(hostRef, 'c', { pendingConnect: PENDING }), 5),
      ])
      expect((await item(hostRef, 'c'))?.pendingConnect).toEqual(PENDING)
      const live = await h.ingest(hostRef, epoch, [
        upsertEvent(6, waiting(hostRef, 'c', { turnCount: 6 })),
      ])
      expect(live.status).toBe(200)
      const after = await item(hostRef, 'c')
      expect(after).toMatchObject({ turnCount: 6, pendingApproval: true })
      expect(after).not.toHaveProperty('pendingConnect')
    })

    it('S-43 (H53): a live upsert above W_p without the pair, then the snapshot row with it', async () => {
      const hostRef = newHostRef()
      const epoch = `${dbId()}.1`
      const live = await h.ingest(hostRef, epoch, [
        upsertEvent(6, waiting(hostRef, 'c', { turnCount: 6 })),
      ])
      expect(live.status).toBe(200)
      await rebuildWith(hostRef, epoch, [
        snapshotRow(waiting(hostRef, 'c', { pendingConnect: PENDING }), 5),
      ])
      const after = await item(hostRef, 'c')
      expect(after).toMatchObject({ turnCount: 6 })
      expect(after).not.toHaveProperty('pendingConnect')
    })

    it('S-43 (H53): a newer snapshot row without the pair clears the one of a live upsert below W_p', async () => {
      const hostRef = newHostRef()
      const epoch = `${dbId()}.1`
      const live = await h.ingest(hostRef, epoch, [
        upsertEvent(4, waiting(hostRef, 'c', { pendingConnect: PENDING })),
      ])
      expect(live.status).toBe(200)
      expect((await item(hostRef, 'c'))?.pendingConnect).toEqual(PENDING)
      await rebuildWith(hostRef, epoch, [snapshotRow(waiting(hostRef, 'c', { turnCount: 5 }), 5)])
      const after = await item(hostRef, 'c')
      expect(after).toMatchObject({ turnCount: 5, pendingApproval: true })
      expect(after).not.toHaveProperty('pendingConnect')
    })

    it('S-45 (H54): a row with an invalid pendingConnect is written without it and the rebuild completes', async () => {
      const hostRef = newHostRef()
      const nonce = newNonce()
      await h.register(hostRef, nonce)
      const attempt = await started(await h.start(hostRef, nonce, `${dbId()}.1`, 0))
      const rows = [
        snapshotRow(
          waiting(hostRef, 'a', {
            pendingConnect: { mcpServerName: 'bell\u0007', requestId: 'r' },
          }),
          1
        ),
        snapshotRow(s(hostRef, 'b'), 1),
        snapshotRow(waiting(hostRef, 'c', { pendingConnect: PENDING }), 1),
      ]
      const dropped = async () =>
        (await sessionCatalogPendingConnectDroppedTotal.get()).values.find(
          v => v.labels.path === 'rebuild'
        )?.value ?? 0
      const before = await dropped()
      expect((await h.rows(hostRef, nonce, attempt, 0, rows)).status).toBe(204)
      expect((await dropped()) - before).toBe(1)
      const done = await h.end(hostRef, nonce, attempt, 1)
      expect(parseRebuildEndResponse(done.body)).toMatchObject({ status: 'completed', rowCount: 3 })
      await grantUserAgent(db.admin, userId, hostRef)
      const items = await readAll(runtimePool!, { userId, agent: hostRef })
      expect(items.map(i => [i.chatId, i.pendingConnect ?? null])).toEqual([
        ['a', null],
        ['b', null],
        ['c', PENDING],
      ])
      expect(await db.pendingConnects(hostRef)).toEqual([
        { chatId: 'a', server: null, requestId: null },
        { chatId: 'b', server: null, requestId: null },
        { chatId: 'c', server: 'github', requestId: 'req-1' },
      ])
    })
  })

  it('a rows page repeated in the same attempt counts what it stored as absent once', async () => {
    const keyless = new RebuildHarness({
      pool: runtimePool!,
      timeoutMs: TIMEOUT_MS,
      titleCrypto: { available: false },
    })
    const hostRef = newHostRef()
    const nonce = newNonce()
    await keyless.register(hostRef, nonce)
    const attempt = await started(await keyless.start(hostRef, nonce, `${dbId()}.1`, 0))
    const rows = [
      snapshotRow(
        s(hostRef, 'a', {
          title: 'Plan',
          pendingApproval: true,
          pendingConnect: { mcpServerName: 'bell\u0007', requestId: 'r' },
        }),
        1
      ),
    ]
    const value = async (counter: CounterLike, path?: string) =>
      (await counter.get()).values.find(v => path === undefined || v.labels.path === path)?.value ??
      0
    const before = {
      pending: await value(sessionCatalogPendingConnectDroppedTotal, 'rebuild'),
      title: await value(sessionCatalogTitleUnavailableTotal),
    }
    // The rebuilder resends a page whose answer it lost.
    expect((await keyless.rows(hostRef, nonce, attempt, 0, rows)).status).toBe(204)
    expect((await keyless.rows(hostRef, nonce, attempt, 0, rows)).status).toBe(204)
    expect({
      pending: (await value(sessionCatalogPendingConnectDroppedTotal, 'rebuild')) - before.pending,
      title: (await value(sessionCatalogTitleUnavailableTotal)) - before.title,
    }).toEqual({ pending: 1, title: 1 })
    // Witness that the repeat was processed, not rejected: the rebuild completes.
    const done = await keyless.end(hostRef, nonce, attempt, 1)
    expect(parseRebuildEndResponse(done.body)).toMatchObject({ status: 'completed', rowCount: 1 })
  })

  describe('S-25 (H28): an invalid or foreign page fails the rebuild at once, without writes', () => {
    async function runInvalid(
      send: (
        hostRef: string,
        nonce: string,
        attempt: number
      ) => Promise<{ status: number; body: unknown }>
    ) {
      const hostRef = newHostRef()
      const nonce = newNonce()
      await h.register(hostRef, nonce)
      const attempt = await started(await h.start(hostRef, nonce, `${dbId()}.1`, 10))
      const res = await send(hostRef, nonce, attempt)
      expect(await db.rows(hostRef)).toEqual([])
      expect(await statusOf(hostRef)).toMatchObject({ status: 'failed', error: 'invalid_page' })
      expect(h.gateway.last(hostRef)).toBe(`${nonce}:failed:0:invalid_page`)
      // The next page of the same attempt is not active any more.
      expect(notActive(await h.rows(hostRef, nonce, attempt, 1, []))).toMatchObject({
        status: 'failed',
        rebuildError: 'invalid_page',
      })
      return res
    }

    it('a row below snapshotVersion answers 400 with its index', async () => {
      const res = await runInvalid((hostRef, nonce, attempt) =>
        h.rows(hostRef, nonce, attempt, 0, [
          snapshotRow(s(hostRef, 'ok'), 10),
          snapshotRow(s(hostRef, 'old'), 9),
        ])
      )
      expect(res.status).toBe(400)
      expect(parseInvalidBatchError(res.body)).toMatchObject({ eventIndex: 1 })
    })

    it('a row the validator rejects answers 400 with its index', async () => {
      const res = await runInvalid((hostRef, nonce, attempt) => {
        const page = serializeRebuildPhase({
          phase: 'rows',
          nonce,
          attempt,
          pageSeq: 0,
          rows: [snapshotRow(s(hostRef, 'ok'), 10), snapshotRow(s(hostRef, 'bad'), 10)],
        })
        // A rebuilder bug: the producer refuses this shape, so it is altered after serializing.
        ;(page.rows[1].fields as { turnCount: number }).turnCount = -1
        return h.phase(hostRef, page)
      })
      expect(res.status).toBe(400)
      expect(parseInvalidBatchError(res.body)).toMatchObject({ eventIndex: 1 })
    })

    // A page holds up to MAX_REBUILD_ROWS rows, more than an ingest batch's
    // events: the index of a bad row past the ingest bound still goes back.
    function page150(hostRef: string, bad: ReturnType<typeof snapshotRow>) {
      const rows = Array.from({ length: 150 }, (_, i) => snapshotRow(s(hostRef, `c${i}`), 10))
      rows[120] = bad
      return rows
    }

    it('a row below snapshotVersion at index 120 of a 150-row page answers 400 with eventIndex 120', async () => {
      const res = await runInvalid((hostRef, nonce, attempt) =>
        h.rows(hostRef, nonce, attempt, 0, page150(hostRef, snapshotRow(s(hostRef, 'old'), 9)))
      )
      expect(res.status).toBe(400)
      expect(parseInvalidBatchError(res.body, { maxItems: MAX_REBUILD_ROWS })).toMatchObject({
        ok: true,
        eventIndex: 120,
      })
    })

    it('a row of another Host at index 120 of a 150-row page answers 403 with eventIndex 120', async () => {
      const res = await runInvalid((hostRef, nonce, attempt) =>
        h.rows(
          hostRef,
          nonce,
          attempt,
          0,
          page150(
            hostRef,
            snapshotRow(session({ userId, hostRef: 'someone-else', chatId: 'x' }), 10)
          )
        )
      )
      expect(res.status).toBe(403)
      expect(parseBindingMismatchError(res.body, { maxItems: MAX_REBUILD_ROWS })).toMatchObject({
        ok: true,
        eventIndex: 120,
      })
    })

    it('a row of another Host answers 403 with its index', async () => {
      const res = await runInvalid((hostRef, nonce, attempt) =>
        h.rows(hostRef, nonce, attempt, 0, [
          snapshotRow(s(hostRef, 'ok'), 10),
          snapshotRow(session({ userId, hostRef: 'someone-else', chatId: 'x' }), 10),
        ])
      )
      expect(res.status).toBe(403)
      expect(parseBindingMismatchError(res.body)).toMatchObject({ eventIndex: 1 })
    })
  })

  describe('S-25 (H28): a bad page outside the current attempt or epoch does not fail the rebuild', () => {
    it('a foreign page of an older attempt answers 409 rebuild_not_active and the rebuild stays running', async () => {
      const hostRef = newHostRef()
      const nonce = newNonce()
      const d = dbId()
      await h.register(hostRef, nonce)
      const first = await started(await h.start(hostRef, nonce, `${d}.1`, 10))
      const second = await started(await h.start(hostRef, nonce, `${d}.2`, 10))
      const res = await h.rows(hostRef, nonce, first, 0, [
        snapshotRow(session({ userId, hostRef: 'someone-else', chatId: 'x' }), 10),
      ])
      expect(notActive(res)).toMatchObject({ ok: true, status: 'running' })
      expect(await statusOf(hostRef)).toMatchObject({ status: 'running', attempt: second })
      expect(h.gateway.values(hostRef)).toEqual([])
    })

    it('an invalid page of a snapshot epoch that moved on answers 409 stale_epoch and the rebuild stays running', async () => {
      const hostRef = newHostRef()
      const nonce = newNonce()
      const d = dbId()
      await h.register(hostRef, nonce)
      const attempt = await started(await h.start(hostRef, nonce, `${d}.1`, 10))
      await h.ingest(hostRef, `${d}.2`, [upsertEvent(1, s(hostRef, 'live'))])
      const res = await h.rows(hostRef, nonce, attempt, 0, [snapshotRow(s(hostRef, 'old'), 9)])
      expect(res.status).toBe(409)
      expect(parseStaleEpochError(res.body)).toMatchObject({ ok: true, currentEpochSeq: 2 })
      expect(await statusOf(hostRef)).toMatchObject({ status: 'running', attempt })
    })

    it('a foreign page of a snapshot epoch that moved on answers 409 stale_epoch and the rebuild stays running', async () => {
      const hostRef = newHostRef()
      const nonce = newNonce()
      const d = dbId()
      await h.register(hostRef, nonce)
      const attempt = await started(await h.start(hostRef, nonce, `${d}.1`, 10))
      await h.ingest(hostRef, `${d}.2`, [upsertEvent(1, s(hostRef, 'live'))])
      const res = await h.rows(hostRef, nonce, attempt, 0, [
        snapshotRow(session({ userId, hostRef: 'someone-else', chatId: 'x' }), 10),
      ])
      expect(res.status).toBe(409)
      expect(parseStaleEpochError(res.body)).toMatchObject({ ok: true, currentEpochSeq: 2 })
      expect(await statusOf(hostRef)).toMatchObject({ status: 'running', attempt })
      expect(h.gateway.values(hostRef)).toEqual([])
    })
  })

  it('pages_received is capped: a page past the cap fails the rebuild, a repeated one does not count', async () => {
    const capped = new RebuildHarness({
      pool: runtimePool!,
      timeoutMs: TIMEOUT_MS,
      maxPagesPerRebuild: 2,
    })
    const hostRef = newHostRef()
    const nonce = newNonce()
    await capped.register(hostRef, nonce)
    const attempt = await started(await capped.start(hostRef, nonce, `${dbId()}.1`, 0))
    expect((await capped.rows(hostRef, nonce, attempt, 0, [])).status).toBe(204)
    expect((await capped.rows(hostRef, nonce, attempt, 7, [])).status).toBe(204)
    expect((await capped.rows(hostRef, nonce, attempt, 7, [])).status).toBe(204)
    const over = await capped.rows(hostRef, nonce, attempt, 1, [])
    expect(over.status).toBe(400)
    expect(parseInvalidBatchError(over.body)).toEqual({
      ok: true,
      error: 'invalid_catalog_batch',
      reason: 'too_many_pages',
    })
    const status = parseRebuildStatusResponse((await capped.status(hostRef)).body)
    expect(status).toMatchObject({ status: 'failed', error: 'invalid_page' })
    expect(capped.gateway.last(hostRef)).toBe(`${nonce}:failed:0:invalid_page`)
  })

  it('the Host poll applies the absolute deadline: 204 and the timeout annotation', async () => {
    const hostRef = newHostRef()
    const nonce = newNonce()
    await h.register(hostRef, nonce)
    await backdateRegistration(hostRef, nonce)
    expect((await h.poll(hostRef)).status).toBe(204)
    expect(h.gateway.values(hostRef)).toEqual([`${nonce}:failed:0:timeout`])
    expect(
      await db.admin
        .query(
          `SELECT status, error FROM session_catalog_rebuilds WHERE host_ref = $1 AND nonce = $2`,
          [hostRef, nonce]
        )
        .then(r => r.rows[0])
    ).toEqual({ status: 'failed', error: 'timeout' })
  })

  it('C5.1: the result annotation is written only for a terminal rebuild', async () => {
    const hostRef = newHostRef()
    const nonce = newNonce()
    await h.register(hostRef, nonce)
    const failedBefore =
      (await sessionCatalogResultAnnotationFailedTotal.get()).values[0]?.value ?? 0
    // pending
    await writeRebuildResultAnnotation(hostRef, nonce, h.deps)
    const attempt = await started(await h.start(hostRef, nonce, `${dbId()}.1`, 0))
    // running
    await writeRebuildResultAnnotation(hostRef, nonce, h.deps)
    expect(h.gateway.values(hostRef)).toEqual([])
    const failedAfter =
      (await sessionCatalogResultAnnotationFailedTotal.get()).values[0]?.value ?? 0
    expect(failedAfter - failedBefore).toBe(0)
    // Witness: once terminal, the same call writes.
    await h.end(hostRef, nonce, attempt, 0)
    h.gateway.patches.length = 0
    await writeRebuildResultAnnotation(hostRef, nonce, h.deps)
    expect(h.gateway.values(hostRef)).toEqual([`${nonce}:completed:0:-`])
  })

  it('S-26 (H29): the deadline counts from registration, and a fourth start exhausts the attempts', async () => {
    const hostRef = newHostRef()
    const d = dbId()
    const nonce = newNonce()
    await h.register(hostRef, nonce)
    expect(await started(await h.start(hostRef, nonce, `${d}.1`, 0))).toBe(1)
    expect(await started(await h.start(hostRef, nonce, `${d}.2`, 0))).toBe(2)
    expect(await started(await h.start(hostRef, nonce, `${d}.3`, 0))).toBe(3)
    expect(notActive(await h.start(hostRef, nonce, `${d}.4`, 0))).toMatchObject({
      status: 'failed',
      rebuildError: 'attempts_exhausted',
    })
    expect(h.gateway.last(hostRef)).toBe(`${nonce}:failed:0:attempts_exhausted`)

    // A start just now does not move the deadline: registration is the anchor.
    const nonce2 = newNonce()
    await h.register(hostRef, nonce2)
    await started(await h.start(hostRef, nonce2, `${d}.5`, 0))
    await backdateRegistration(hostRef, nonce2)
    expect(notActive(await h.start(hostRef, nonce2, `${d}.6`, 0))).toMatchObject({
      status: 'failed',
      rebuildError: 'timeout',
    })
    expect(h.gateway.last(hostRef)).toBe(`${nonce2}:failed:0:timeout`)
  })

  it('a Host past its rebuild budget gets 429 on the poll and the phases; another Host keeps its own', async () => {
    const budget = config.sessionCatalogRebuildRlPerMin
    config.sessionCatalogRebuildRlPerMin = 2
    limiterBackend.available = false
    try {
      // The limiter's own counter is per router instance: one harness for the whole test.
      const limited = new RebuildHarness({ pool: runtimePool!, timeoutMs: TIMEOUT_MS })
      const hostRef = newHostRef()
      const nonce = newNonce()
      await limited.register(hostRef, nonce).expect(201)
      expect((await limited.poll(hostRef)).status).toBe(200)
      expect((await limited.poll(hostRef)).status).toBe(200)
      const poll = await limited.poll(hostRef)
      expect(poll.status).toBe(429)
      expect(Number(poll.headers['retry-after'])).toBeGreaterThan(0)
      const start = await limited.start(hostRef, nonce, `${dbId()}.1`, 0)
      expect(start.status).toBe(429)
      expect(await statusOf(hostRef)).toMatchObject({ status: 'pending' })
      expect((await limited.poll(newHostRef())).status).toBe(204)
    } finally {
      config.sessionCatalogRebuildRlPerMin = budget
      limiterBackend.available = true
    }
  })

  it('S-26 (H29): the attempt cap is the contract MAX_ATTEMPTS', async () => {
    const hostRef = newHostRef()
    const d = dbId()
    const nonce = newNonce()
    attemptCap.override = 2
    try {
      await h.register(hostRef, nonce)
      expect(await started(await h.start(hostRef, nonce, `${d}.1`, 0))).toBe(1)
      expect(await started(await h.start(hostRef, nonce, `${d}.2`, 0))).toBe(2)
      expect(notActive(await h.start(hostRef, nonce, `${d}.3`, 0))).toMatchObject({
        status: 'failed',
        rebuildError: 'attempts_exhausted',
      })
    } finally {
      attemptCap.override = undefined
    }
  })

  it('S-46 (H55): a late start of an older epoch at the cap gets 409 stale_epoch and spends no attempt', async () => {
    const hostRef = newHostRef()
    const d = dbId()
    const nonce = newNonce()
    attemptCap.override = 3
    try {
      await h.register(hostRef, nonce)
      expect(await started(await h.start(hostRef, nonce, `${d}.1`, 0))).toBe(1)
      expect(await started(await h.start(hostRef, nonce, `${d}.2`, 0))).toBe(2)
      expect(await started(await h.start(hostRef, nonce, `${d}.3`, 0))).toBe(3)

      // A start of .2 that hung in control-api and takes the Host lock after the current .3 one.
      const late = await h.start(hostRef, nonce, `${d}.2`, 0)
      expect(late.status).toBe(409)
      expect(parseStaleEpochError(late.body)).toEqual({
        ok: true,
        error: 'stale_epoch',
        currentEpochSeq: 3,
      })
      expect(await statusOf(hostRef)).toMatchObject({ nonce, status: 'running', attempt: 3 })
      expect(parseRebuildEndResponse((await h.end(hostRef, nonce, 3, 0)).body)).toMatchObject({
        status: 'completed',
      })
      expect(h.gateway.last(hostRef)).toBe(`${nonce}:completed:0:-`)

      // Variant: at the cap with .3 current, the late .2 still spends nothing, and a
      // genuinely new start (.4) is the one that exhausts the attempts.
      const host2 = newHostRef()
      const nonce2 = newNonce()
      await h.register(host2, nonce2)
      for (const [seq, attempt] of [
        [1, 1],
        [2, 2],
        [3, 3],
      ] as const) {
        expect(await started(await h.start(host2, nonce2, `${d}.${seq}`, 0))).toBe(attempt)
      }
      expect((await h.start(host2, nonce2, `${d}.2`, 0)).status).toBe(409)
      expect(await statusOf(host2)).toMatchObject({ nonce: nonce2, status: 'running', attempt: 3 })
      expect(notActive(await h.start(host2, nonce2, `${d}.4`, 0))).toMatchObject({
        status: 'failed',
        rebuildError: 'attempts_exhausted',
      })
      expect(await statusOf(host2)).toMatchObject({ nonce: nonce2, status: 'failed', attempt: 3 })
    } finally {
      attemptCap.override = undefined
    }
  })

  it('S-27 (H30): a retried start with the same pair gets the same attempt and its rows are accepted', async () => {
    const hostRef = newHostRef()
    const nonce = newNonce()
    const epoch = `${dbId()}.1`
    await h.register(hostRef, nonce)
    expect(await started(await h.start(hostRef, nonce, epoch, 3))).toBe(1)
    expect(await started(await h.start(hostRef, nonce, epoch, 3))).toBe(1)
    expect((await h.rows(hostRef, nonce, 1, 0, [snapshotRow(s(hostRef, 'c1'), 3)])).status).toBe(
      204
    )
    expect(parseRebuildEndResponse((await h.end(hostRef, nonce, 1, 1)).body)).toMatchObject({
      status: 'completed',
      rowCount: 1,
    })
  })

  it('S-28 (H31): rows and end of a snapshot epoch that is no longer current get 409 stale_epoch and change nothing', async () => {
    const hostRef = newHostRef()
    const nonce = newNonce()
    const d = dbId()
    await h.register(hostRef, nonce)
    const attempt = await started(await h.start(hostRef, nonce, `${d}.1`, 0))
    await h.ingest(hostRef, `${d}.2`, [upsertEvent(1, s(hostRef, 'live'))])
    const rows = await h.rows(hostRef, nonce, attempt, 0, [snapshotRow(s(hostRef, 'c1'), 1)])
    expect(rows.status).toBe(409)
    expect(parseStaleEpochError(rows.body)).toMatchObject({ ok: true, currentEpochSeq: 2 })
    const end = await h.end(hostRef, nonce, attempt, 0)
    expect(end.status).toBe(409)
    expect(parseStaleEpochError(end.body)).toMatchObject({ currentEpochSeq: 2 })
    expect(await statusOf(hostRef)).toMatchObject({ status: 'running', attempt })
    expect(await db.host(hostRef)).toMatchObject({ currentDbId: d, currentEpochSeq: 2 })
    expect(await visible(hostRef)).toEqual(['live'])
  })

  it('C4: the needs_rebuild gauge counts Hosts with an adopted epoch until a completed swap', async () => {
    // The gauge reads the database at scrape time, so it sees every replica's
    // writes; here it reads this suite's database.
    setSessionCatalogNeedsRebuildSource(() => countHostsNeedingRebuild(runtimePool!), {
      ttlMs: 0,
    })
    async function gauge() {
      const { values } = await sessionCatalogHostsNeedingRebuild.get()
      return values[0]?.value ?? 0
    }
    const hostRef = newHostRef()
    const d = dbId()
    const before = await gauge()
    await h.ingest(hostRef, `${d}.1`, [upsertEvent(1, s(hostRef, 'c1'))])
    expect(await gauge()).toBe(before + 1)
    const nonce = newNonce()
    await h.register(hostRef, nonce)
    const attempt = await started(await h.start(hostRef, nonce, `${d}.2`, 0))
    expect(await gauge()).toBe(before + 1)
    await h.rows(hostRef, nonce, attempt, 0, [snapshotRow(s(hostRef, 'c1'), 1)])
    expect((await h.end(hostRef, nonce, attempt, 1)).status).toBe(200)
    expect(await gauge()).toBe(before)
  })

  it('S-29 (H32/E17): start adopts the rotated epoch, and end clears needs_rebuild without adopting', async () => {
    const hostRef = newHostRef()
    const nonce = newNonce()
    const d = dbId()
    await h.ingest(hostRef, `${d}.1`, [upsertEvent(7, s(hostRef, 'c1'))])
    const entered = async () => ({
      pending: await counterValue(sessionCatalogRebuildTotal, { status: 'pending' }),
      running: await counterValue(sessionCatalogRebuildTotal, { status: 'running' }),
      completed: await counterValue(sessionCatalogRebuildTotal, { status: 'completed' }),
    })
    const enteredBefore = await entered()
    const adoptedBefore = await counterValue(sessionCatalogEpochAdoptedTotal)
    await h.register(hostRef, nonce)
    const attempt = await started(await h.start(hostRef, nonce, `${d}.2`, 7))
    expect((await counterValue(sessionCatalogEpochAdoptedTotal)) - adoptedBefore).toBe(1)
    expect(await db.host(hostRef)).toMatchObject({
      currentEpochSeq: 2,
      lastAppliedVersion: 0,
      needsRebuild: true,
    })
    expect(await statusOf(hostRef)).toMatchObject({ needsRebuild: true })
    // A batch still in flight with the previous seq is now behind.
    expect((await h.ingest(hostRef, `${d}.1`, [upsertEvent(8, s(hostRef, 'c1'))])).status).toBe(409)
    await h.rows(hostRef, nonce, attempt, 0, [snapshotRow(s(hostRef, 'c1'), 7)])
    await h.end(hostRef, nonce, attempt, 1)
    expect(await db.host(hostRef)).toMatchObject({ currentEpochSeq: 2, needsRebuild: false })
    expect(await statusOf(hostRef)).toMatchObject({ status: 'completed', needsRebuild: false })
    // The end does not adopt; each status the rebuild entered counts once.
    expect((await counterValue(sessionCatalogEpochAdoptedTotal)) - adoptedBefore).toBe(1)
    const enteredAfter = await entered()
    expect({
      pending: enteredAfter.pending - enteredBefore.pending,
      running: enteredAfter.running - enteredBefore.running,
      completed: enteredAfter.completed - enteredBefore.completed,
    }).toEqual({ pending: 1, running: 1, completed: 1 })
  })

  it('S-30 (H39): a start behind the current seq gets 409 with currentEpochSeq and leaves the rebuild pending', async () => {
    const hostRef = newHostRef()
    const nonce = newNonce()
    const d = dbId()
    await h.ingest(hostRef, `${d}.5`, [upsertEvent(1, s(hostRef, 'c1'))])
    await h.register(hostRef, nonce)
    const res = await h.start(hostRef, nonce, `${d}.4`, 0)
    expect(res.status).toBe(409)
    expect(parseStaleEpochError(res.body)).toEqual({
      ok: true,
      error: 'stale_epoch',
      currentEpochSeq: 5,
    })
    expect(await statusOf(hostRef)).toMatchObject({ status: 'pending', attempt: 0 })
    expect(await db.host(hostRef)).toMatchObject({ currentEpochSeq: 5 })
  })

  it('S-32 (H35): a retried end answers the same result without a second swap', async () => {
    const hostRef = newHostRef()
    const nonce = newNonce()
    const epoch = `${dbId()}.1`
    await h.register(hostRef, nonce)
    const attempt = await started(await h.start(hostRef, nonce, epoch, 10))
    await h.rows(hostRef, nonce, attempt, 0, [snapshotRow(s(hostRef, 'c1'), 10)])
    const first = await h.end(hostRef, nonce, attempt, 1)
    // A live session at or below V after the swap: a second swap would drop it.
    await h.ingest(hostRef, epoch, [upsertEvent(5, s(hostRef, 'after'))])
    const retry = await h.end(hostRef, nonce, attempt, 1)
    expect(retry.status).toBe(200)
    expect(retry.body).toEqual(first.body)
    expect(await visible(hostRef)).toEqual(['after', 'c1'])
  })

  it("S-33 (H36): HCC's read wakes the Host again while the rebuild is running", async () => {
    const hostRef = newHostRef()
    const nonce = newNonce()
    await h.register(hostRef, nonce)
    await started(await h.start(hostRef, nonce, `${dbId()}.1`, 0))
    const before = h.wake.count(hostRef)
    expect(await statusOf(hostRef)).toMatchObject({ status: 'running' })
    expect(h.wake.count(hostRef)).toBe(before + 1)
  })

  it('S-34: re-registering an old nonce answers its own status and the open rebuild as latest', async () => {
    const hostRef = newHostRef()
    const n1 = newNonce()
    const n2 = newNonce()
    await h.register(hostRef, n1)
    await h.register(hostRef, n2)
    const again = await h.register(hostRef, n1)
    expect(again.status).toBe(200)
    expect(parseRebuildRegisterResponse(again.body)).toEqual({
      ok: true,
      status: 'superseded',
      latest: { nonce: n2, status: 'pending' },
    })
  })

  it('S-36 (H42): the poll shows the current epoch and a start above it adopts and swaps out the lost line', async () => {
    const hostRef = newHostRef()
    const nonce = newNonce()
    const d = dbId()
    await h.register(hostRef, nonce)
    // start of k+1 = 2 committed in control-api; the Host lost it.
    const first = await started(await h.start(hostRef, nonce, `${d}.2`, 0))
    await h.rows(hostRef, nonce, first, 0, [snapshotRow(s(hostRef, 'ghost'), 1)])
    await h.ingest(hostRef, `${d}.2`, [upsertEvent(4, s(hostRef, 'ghost-live'))])
    const poll = await h.poll(hostRef)
    expect(parseRebuildPoll(poll.body)).toEqual({
      ok: true,
      nonce,
      attempt: first,
      currentEpoch: `${d}.2`,
    })
    // The rebuilder rotates to max(local + 1, S + 1) = 3.
    const second = await started(await h.start(hostRef, nonce, `${d}.3`, 0))
    expect(second).toBe(first + 1)
    expect(await db.host(hostRef)).toMatchObject({
      currentEpochSeq: 3,
      lastAppliedVersion: 0,
      needsRebuild: true,
    })
    await h.rows(hostRef, nonce, second, 0, [snapshotRow(s(hostRef, 'real'), 1)])
    expect((await h.end(hostRef, nonce, second, 1)).status).toBe(200)
    expect(await visible(hostRef)).toEqual(['real'])
  })

  it('S-37 (H45): an unknown Host fails a pending rebuild, but not one a start already moved to running', async () => {
    const hostRef = newHostRef()
    const nonce = newNonce()
    h.wake.next = async () => ({ kind: 'unknown' })
    const res = await h.register(hostRef, nonce)
    expect(parseRebuildRegisterResponse(res.body)).toMatchObject({
      status: 'failed',
      latest: { nonce, status: 'failed' },
    })
    expect(await statusOf(hostRef)).toMatchObject({ status: 'failed', error: 'unknown_host' })
    expect(h.gateway.last(hostRef)).toBe(`${nonce}:failed:0:unknown_host`)

    const hostRef2 = newHostRef()
    const nonce2 = newNonce()
    h.wake.next = async ref => {
      // The Host's start lands between the registration commit and the wake.
      await started(await h.start(ref, nonce2, `${dbId()}.1`, 0))
      return { kind: 'unknown' }
    }
    await h.register(hostRef2, nonce2)
    h.wake.next = async () => ({ kind: 'active', wakeGeneration: null })
    expect(await statusOf(hostRef2)).toMatchObject({ status: 'running', error: null })
    expect(h.gateway.values(hostRef2)).toEqual([])
  })

  // Every other scenario injects the wake. This one mounts the routes as
  // app.ts does, so the registration reaches executeHostWake on the gateway
  // createAuthMcpHostRoutes received, and the wake generation on the database.
  it('S-21 (C5): the production routes wake a suspended Host and fail the rebuild of an unknown one', async () => {
    const gateway = new HostLifecycleGateway()
    const suspended = newHostRef()
    gateway.hosts.set(suspended, {
      metadata: { name: suspended, namespace: config.hostsNamespace },
      spec: { lifecycle: { stateless: true } },
      status: { lifecycle: { state: 'suspended' } },
    })
    const unknown = newHostRef()
    const app = express()
    app.use('/auth', express.json())
    app.use(createAuthMcpHostRoutes(gateway as never))
    const register = (hostRef: string, nonce: string) =>
      request(app)
        .post(HCC_REBUILDS_PATH)
        .set('Authorization', `Bearer ${internalControlToken()}`)
        .send({ hostRef, nonce })

    corePoolRoute.target = runtimePool
    try {
      const woken = await register(suspended, newNonce())
      expect(woken.status).toBe(201)
      expect(parseRebuildRegisterResponse(woken.body)).toMatchObject({ status: 'pending' })
      expect(gateway.wakePatches).toEqual([
        {
          name: suspended,
          key: WAKE_REQUESTED_ANNOTATION,
          value: 1,
          namespace: config.hostsNamespace,
        },
      ])

      const nonce = newNonce()
      const failed = await register(unknown, nonce)
      expect(parseRebuildRegisterResponse(failed.body)).toMatchObject({
        status: 'failed',
        latest: { nonce, status: 'failed' },
      })
      expect(gateway.resultPatches.map(p => p.name)).toEqual([unknown])
    } finally {
      corePoolRoute.target = undefined
    }
  })

  it('S-37 (C5): a wake that fails in Kubernetes leaves the rebuild pending for the next read', async () => {
    const hostRef = newHostRef()
    const nonce = newNonce()
    h.wake.next = async () => {
      throw new Error('apiserver unavailable')
    }
    expect((await h.register(hostRef, nonce)).status).toBe(201)
    h.wake.next = async () => ({ kind: 'active', wakeGeneration: null })
    expect(await statusOf(hostRef)).toMatchObject({ status: 'pending' })
    expect(h.wake.count(hostRef)).toBe(2)
  })

  it('S-40 (H49): a snapshot page raises the reported watermark above the live one', async () => {
    const hostRef = newHostRef()
    const nonce = newNonce()
    const epoch = `${dbId()}.1`
    await h.register(hostRef, nonce)
    const attempt = await started(await h.start(hostRef, nonce, epoch, 100))
    await h.ingest(hostRef, epoch, [upsertEvent(150, s(hostRef, 'live'))])
    await h.rows(hostRef, nonce, attempt, 0, [snapshotRow(s(hostRef, 'snap'), 200)])
    const res = await h.ingest(hostRef, epoch, [
      upsertEvent(160, s(hostRef, 'a')),
      upsertEvent(180, s(hostRef, 'b')),
    ])
    expect(res.lastAppliedVersion).toBe(200)
    expect(await db.host(hostRef)).toMatchObject({ lastAppliedVersion: 180, maxKnownVersion: 200 })
  })

  it('S-41 (H50): a registration that waited for the Host lock still leaves its active rebuild as latest', async () => {
    const hostRef = newHostRef()
    const n2 = newNonce()
    const n3 = newNonce()
    const paused = pausingPool(runtimePool!, text =>
      text.includes('INSERT INTO session_catalog_hosts')
    )
    // N2's transaction begins first and pauses before its first statement.
    const n2Registration = registerSessionCatalogRebuild(hostRef, n2, {
      ...h.deps,
      pool: paused.pool,
    })
    await paused.paused
    await new Promise(resolve => setTimeout(resolve, 20))
    expect((await h.register(hostRef, n3)).status).toBe(201)
    paused.release()
    const n2Outcome = await n2Registration
    expect(n2Outcome).toEqual({
      created: true,
      status: 'pending',
      latest: { nonce: n2, status: 'pending' },
    })
    // The interleaving H50 describes: N3 registered first, and N2, whose
    // transaction began earlier, took the Host lock after it and superseded it.
    const rows = await db.admin.query(
      `SELECT nonce, status FROM session_catalog_rebuilds WHERE host_ref = $1 ORDER BY nonce`,
      [hostRef]
    )
    expect(Object.fromEntries(rows.rows.map(r => [r.nonce, r.status]))).toEqual({
      [n2]: 'pending',
      [n3]: 'superseded',
    })
    expect(await statusOf(hostRef)).toMatchObject({ nonce: n2, status: 'pending' })
    expect(parseRebuildPoll((await h.poll(hostRef)).body)).toMatchObject({ nonce: n2 })

    // Through N2's terminal state: with both rebuilds terminal, latest is still
    // N2, so HCC reads N2 and the annotation it repairs is N2's, never N3's.
    expect(await started(await h.start(hostRef, n2, `${dbId()}.1`, 0))).toBe(1)
    expect(parseRebuildEndResponse((await h.end(hostRef, n2, 1, 0)).body)).toMatchObject({
      status: 'completed',
    })
    expect(await statusOf(hostRef)).toMatchObject({ nonce: n2, status: 'completed' })
    expect(h.gateway.last(hostRef)).toBe(`${n2}:completed:0:-`)
    const reregistered = parseRebuildRegisterResponse((await h.register(hostRef, n3)).body)
    expect(reregistered).toMatchObject({ latest: { nonce: n2, status: 'completed' } })
  })
})
