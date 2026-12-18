import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import {
  parseBindingMismatchError,
  parseIngestResponse,
  parseInvalidBatchError,
  parseStaleEpochError,
} from '@clerum/session-catalog-contract'
import { config } from '../src/config.js'
import { initDb } from '../src/db.js'
import {
  sessionCatalogEpochAdoptedTotal,
  sessionCatalogIngestDroppedTotal,
  sessionCatalogIngestEventsTotal,
  sessionCatalogIngestRejectedTotal,
  sessionCatalogPendingConnectDroppedTotal,
  sessionCatalogTitleUnavailableTotal,
} from '../src/observability/metrics.js'
import { decryptTitle } from '../src/services/sessionCatalog/titleCrypto.js'
import { issueMcpHostAccessJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import { capturePinoOutput } from './helpers/pinoOutputCapture.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { grantUserAgent, readAll } from './helpers/sessionCatalogRead.js'
import {
  EVENTS_PATH,
  SessionCatalogDatabase,
  TEST_TITLE_KEY,
  databaseUrl,
  dbId,
  deleteEvent,
  hostToken,
  postBatch,
  quoteIdent,
  session,
  upsertEvent,
} from './helpers/sessionCatalogRealPostgres.js'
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

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

function newHostRef(): string {
  return `host-${randomBytes(5).toString('hex')}`
}

type CounterLike = {
  get(): Promise<{ values: Array<{ value: number; labels: Record<string, unknown> }> }>
}

async function counterValue(counter: CounterLike, labels: Record<string, string> = {}) {
  const { values } = await counter.get()
  const match = values.find(v =>
    Object.entries(labels).every(([key, value]) => v.labels[key] === value)
  )
  return match?.value ?? 0
}

// Reads every counter of `labels` before `run` and returns how much each grew.
async function counterDeltas<K extends string>(
  counters: Record<K, [CounterLike, Record<string, string>?]>,
  run: () => Promise<unknown>
): Promise<Record<K, number>> {
  const keys = Object.keys(counters) as K[]
  const before = await Promise.all(keys.map(k => counterValue(counters[k][0], counters[k][1])))
  await run()
  const after = await Promise.all(keys.map(k => counterValue(counters[k][0], counters[k][1])))
  return Object.fromEntries(keys.map((k, i) => [k, after[i] - before[i]])) as Record<K, number>
}

describeRealPostgres('session catalog ingest (C3/C4) on real PostgreSQL', () => {
  const database = `session_catalog_${randomBytes(6).toString('hex')}`
  let adminPool: Pool | undefined
  let pool: Pool | undefined
  let runtimePool: Pool | undefined
  let db!: SessionCatalogDatabase
  let userId: string
  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE ${quoteIdent(database)}`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
    await initDb({ connect: () => pool!.connect() })
    // The role is a startup parameter, so it is set before the first query on
    // each connection.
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

  async function send(hostRef: string, hostEpoch: string, events: unknown[]) {
    return postBatch(db.app(), { hostEpoch, events }, hostToken(hostRef))
  }

  // What the C7 read lists for the user on this Host (T4).
  async function listed(hostRef: string) {
    await grantUserAgent(db.admin, userId, hostRef)
    return (await readAll(db.runtime, { userId, agent: hostRef })).map(i => ({
      chatId: i.chatId,
      turnCount: i.turnCount,
    }))
  }

  function ok(body: unknown) {
    const parsed = parseIngestResponse(body)
    if (!parsed.ok) throw new Error(`not an ingest response: ${JSON.stringify(body)}`)
    return {
      appliedThroughVersion: parsed.appliedThroughVersion,
      lastAppliedVersion: parsed.lastAppliedVersion,
    }
  }

  describe('HTTP contract', () => {
    it('answers 400 for an invalid batch before verifying any JWT', async () => {
      const hostRef = newHostRef()
      const res = await postBatch(db.app(), { hostEpoch: 'short.1', events: [] })
      expect(res.status).toBe(400)
      expect(parseInvalidBatchError(res.body)).toMatchObject({ ok: true })
      expect(await db.host(hostRef)).toBeNull()
    })

    it('answers 401 for a valid batch without a token, without writing', async () => {
      const hostRef = newHostRef()
      const event = upsertEvent(1, session({ userId, hostRef, chatId: 'c1' }))
      const res = await postBatch(db.app(), { hostEpoch: `${dbId()}.1`, events: [event] })
      expect(res.status).toBe(401)
      expect(await db.host(hostRef)).toBeNull()
    })

    it('rejects a recipe-shaped token binding with 403 at eventIndex 0', async () => {
      const recipeToken = issueMcpHostAccessJwt('sandbox-recipes', 'some-recipe').token
      const event = upsertEvent(1, session({ userId, hostRef: 'some-recipe', chatId: 'c1' }))
      const res = await postBatch(
        db.app(),
        { hostEpoch: `${dbId()}.1`, events: [event] },
        recipeToken
      )
      expect(res.status).toBe(403)
      expect(parseBindingMismatchError(res.body)).toMatchObject({ ok: true, eventIndex: 0 })
      expect(await db.rows('some-recipe')).toEqual([])
    })
  })

  it('a Host past its ingest budget gets 429 without a write; another Host keeps its own budget', async () => {
    const budget = config.sessionCatalogIngestRlPerMin
    config.sessionCatalogIngestRlPerMin = 2
    limiterBackend.available = false
    try {
      // The limiter's own counter is per router instance: one app for the whole test.
      const app = db.app()
      const hostRef = newHostRef()
      const other = newHostRef()
      const epoch = `${dbId()}.1`
      const batch = (host: string, version: number, chatId: string) =>
        postBatch(
          app,
          {
            hostEpoch: epoch,
            events: [upsertEvent(version, session({ userId, hostRef: host, chatId }))],
          },
          hostToken(host)
        )
      expect((await batch(hostRef, 1, 'a')).status).toBe(200)
      expect((await batch(hostRef, 2, 'b')).status).toBe(200)
      const limited = await batch(hostRef, 3, 'c')
      expect(limited.status).toBe(429)
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0)
      expect((await db.rows(hostRef)).map(r => r.chatId)).toEqual(['a', 'b'])
      expect((await batch(other, 1, 'a')).status).toBe(200)
    } finally {
      config.sessionCatalogIngestRlPerMin = budget
      limiterBackend.available = true
    }
  })

  it('S-2 (H2): a retried batch over existing rows is ignored by version and answers the same', async () => {
    const hostRef = newHostRef()
    const epoch = `${dbId()}.1`
    const first = [
      upsertEvent(1, session({ userId, hostRef, chatId: 'a', turnCount: 1 })),
      upsertEvent(2, session({ userId, hostRef, chatId: 'b', turnCount: 1 })),
    ]
    const r1 = await send(hostRef, epoch, first)
    expect(r1.status).toBe(200)
    const before = await db.rows(hostRef)

    // Same versions, different content: a retry must not rewrite the rows.
    const retry = [
      upsertEvent(1, session({ userId, hostRef, chatId: 'a', turnCount: 9 })),
      upsertEvent(2, session({ userId, hostRef, chatId: 'b', turnCount: 9 })),
    ]
    let r2!: Awaited<ReturnType<typeof send>>
    const deltas = await counterDeltas(
      {
        ignoredVersion: [sessionCatalogIngestEventsTotal, { result: 'ignored_version' }],
        applied: [sessionCatalogIngestEventsTotal, { result: 'applied' }],
      },
      async () => {
        r2 = await send(hostRef, epoch, retry)
      }
    )
    expect(deltas).toEqual({ ignoredVersion: 2, applied: 0 })
    expect(r2.status).toBe(200)
    expect(ok(r2.body)).toEqual(ok(r1.body))
    expect(ok(r2.body)).toEqual({ appliedThroughVersion: 2, lastAppliedVersion: 2 })
    expect(await db.rows(hostRef)).toEqual(before)
    expect((await db.rows(hostRef)).map(r => r.turnCount)).toEqual([1, 1])
  })

  it('S-3 (H3): an upsert v5 after a delete v6 leaves the v6 tombstone', async () => {
    const hostRef = newHostRef()
    const epoch = `${dbId()}.1`
    const s = session({ userId, hostRef, chatId: 'x' })
    expect((await send(hostRef, epoch, [deleteEvent(6, s)])).status).toBe(200)
    expect((await send(hostRef, epoch, [upsertEvent(5, s)])).status).toBe(200)
    const [row] = await db.rows(hostRef)
    expect(row).toMatchObject({ chatId: 'x', deleted: true, version: 6 })
    expect(await listed(hostRef)).toEqual([])
  })

  it('S-10 (H10/H23): a late duplicate of a processed event does not resurrect a removed row', async () => {
    const hostRef = newHostRef()
    const epoch = `${dbId()}.1`
    const old = upsertEvent(2, session({ userId, hostRef, chatId: 'gone' }))
    expect(
      (
        await send(hostRef, epoch, [
          upsertEvent(1, session({ userId, hostRef, chatId: 'kept' })),
          old,
          upsertEvent(3, session({ userId, hostRef, chatId: 'kept', turnCount: 3 })),
        ])
      ).status
    ).toBe(200)
    // Stands in for the rebuild swap or the tombstone purge, which remove the
    // row physically; both arrive with the rebuild in the next phase.
    await db.admin.query(`DELETE FROM session_catalog WHERE host_ref = $1 AND chat_id = 'gone'`, [
      hostRef,
    ])

    let res!: Awaited<ReturnType<typeof send>>
    const deltas = await counterDeltas(
      { ignoredProcessed: [sessionCatalogIngestEventsTotal, { result: 'ignored_processed' }] },
      async () => {
        res = await send(hostRef, epoch, [old])
      }
    )
    expect(deltas).toEqual({ ignoredProcessed: 1 })
    expect(res.status).toBe(200)
    expect(ok(res.body)).toEqual({ appliedThroughVersion: 2, lastAppliedVersion: 3 })
    expect((await db.rows(hostRef)).map(r => r.chatId)).toEqual(['kept'])
    expect(await listed(hostRef)).toEqual([{ chatId: 'kept', turnCount: 3 }])
  })

  // The same guard as S-10 seen from the other side: a new key whose version
  // is at or below the watermark is indistinguishable from a late duplicate
  // of a removed row, so it is dropped as processed and only the next rebuild
  // brings it back. Reordering converges only because the publisher sends one
  // batch at a time in ascending version order.
  it('S-10b: a new session in a batch at or below the watermark is dropped as processed', async () => {
    const hostRef = newHostRef()
    const epoch = `${dbId()}.1`
    expect(
      (await send(hostRef, epoch, [upsertEvent(5, session({ userId, hostRef, chatId: 'old' }))]))
        .status
    ).toBe(200)

    let res!: Awaited<ReturnType<typeof send>>
    const deltas = await counterDeltas(
      { ignoredProcessed: [sessionCatalogIngestEventsTotal, { result: 'ignored_processed' }] },
      async () => {
        res = await send(hostRef, epoch, [
          upsertEvent(2, session({ userId, hostRef, chatId: 'new' })),
        ])
      }
    )
    expect(deltas).toEqual({ ignoredProcessed: 1 })
    expect(res.status).toBe(200)
    expect(ok(res.body)).toEqual({ appliedThroughVersion: 2, lastAppliedVersion: 5 })
    expect(await listed(hostRef)).toEqual([{ chatId: 'old', turnCount: 1 }])
  })

  it('S-11 (H11): a new epoch is adopted, resets the watermark and applies over older rows', async () => {
    const hostRef = newHostRef()
    const first = `${dbId()}.4`
    await send(hostRef, first, [
      upsertEvent(50, session({ userId, hostRef, chatId: 'a', turnCount: 50 })),
    ])

    const fresh = `${dbId()}.1`
    let res!: Awaited<ReturnType<typeof send>>
    const deltas = await counterDeltas({ adopted: [sessionCatalogEpochAdoptedTotal] }, async () => {
      res = await send(hostRef, fresh, [
        upsertEvent(1, session({ userId, hostRef, chatId: 'a', turnCount: 1 })),
      ])
    })
    expect(deltas).toEqual({ adopted: 1 })
    expect(res.status).toBe(200)
    expect(ok(res.body)).toEqual({ appliedThroughVersion: 1, lastAppliedVersion: 1 })
    const [freshDbId] = fresh.split('.')
    expect(await db.host(hostRef)).toEqual({
      currentDbId: freshDbId,
      currentEpochSeq: 1,
      lastAppliedVersion: 1,
      maxKnownVersion: 1,
      needsRebuild: true,
    })
    expect(await db.rows(hostRef)).toMatchObject([
      { chatId: 'a', hostEpoch: fresh, version: 1, turnCount: 1, deleted: false },
    ])
    expect(await listed(hostRef)).toEqual([{ chatId: 'a', turnCount: 1 }])
  })

  it('S-12 (H12): a batch of an earlier seq of the same dbId gets 409 without writing', async () => {
    const hostRef = newHostRef()
    const id = dbId()
    await send(hostRef, `${id}.2`, [upsertEvent(1, session({ userId, hostRef, chatId: 'a' }))])
    const before = await db.rows(hostRef)
    const hostBefore = await db.host(hostRef)

    let res!: Awaited<ReturnType<typeof send>>
    const deltas = await counterDeltas(
      {
        rejected: [sessionCatalogIngestRejectedTotal, { reason: 'stale_epoch' }],
        adopted: [sessionCatalogEpochAdoptedTotal],
        applied: [sessionCatalogIngestEventsTotal, { result: 'applied' }],
      },
      async () => {
        res = await send(hostRef, `${id}.1`, [
          upsertEvent(7, session({ userId, hostRef, chatId: 'b' })),
        ])
      }
    )
    expect(deltas).toEqual({ rejected: 1, adopted: 0, applied: 0 })
    expect(res.status).toBe(409)
    expect(parseStaleEpochError(res.body)).toEqual({
      ok: true,
      error: 'stale_epoch',
      currentEpochSeq: 2,
    })
    expect(await db.rows(hostRef)).toEqual(before)
    expect(await db.host(hostRef)).toEqual(hostBefore)
  })

  it('S-17 (H18): an event for a user that does not exist is dropped as processed', async () => {
    const hostRef = newHostRef()
    const ghost = randomUUID()
    let res!: Awaited<ReturnType<typeof send>>
    const deltas = await counterDeltas(
      {
        droppedLive: [sessionCatalogIngestDroppedTotal, { reason: 'unknown_user', path: 'live' }],
        dropped: [sessionCatalogIngestEventsTotal, { result: 'dropped' }],
        applied: [sessionCatalogIngestEventsTotal, { result: 'applied' }],
      },
      async () => {
        res = await send(hostRef, `${dbId()}.1`, [
          upsertEvent(1, session({ userId: ghost, hostRef, chatId: 'ghost' })),
          upsertEvent(2, session({ userId, hostRef, chatId: 'real' })),
        ])
      }
    )
    expect(deltas).toEqual({ droppedLive: 1, dropped: 1, applied: 1 })
    expect(res.status).toBe(200)
    expect(ok(res.body)).toEqual({ appliedThroughVersion: 2, lastAppliedVersion: 2 })
    expect((await db.rows(hostRef)).map(r => [r.userId, r.chatId])).toEqual([[userId, 'real']])
  })

  it('S-19 (H21): titles are ciphertext bound to the key; another key reads no title', async () => {
    const hostRef = newHostRef()
    const title = 'Quarterly plan — draft'
    await send(hostRef, `${dbId()}.1`, [
      upsertEvent(1, session({ userId, hostRef, chatId: 't', title })),
    ])
    const [row] = await db.rows(hostRef)
    expect(row.titleCt).not.toBeNull()
    expect(row.titleCt!.includes(Buffer.from(title, 'utf8'))).toBe(false)
    expect(row.titleKeyVersion).toBe('v1')
    const identity = { hostRef, userId, chatId: 't' }
    const stored = {
      ciphertext: row.titleCt,
      nonce: row.titleNonce,
      keyVersion: row.titleKeyVersion,
    }

    expect(decryptTitle(TEST_TITLE_KEY, identity, stored)).toBe(title)
    const rotatedKey = { ...TEST_TITLE_KEY, key: Buffer.from('cd'.repeat(32), 'hex') }
    expect(decryptTitle(rotatedKey, identity, stored)).toBeNull()
    expect(decryptTitle({ ...TEST_TITLE_KEY, keyVersion: 'v2' }, identity, stored)).toBeNull()
    // The AAD binds the identity: the same ciphertext on another chat does not open.
    expect(decryptTitle(TEST_TITLE_KEY, { ...identity, chatId: 'other' }, stored)).toBeNull()
  })

  it('S-19 (C2): without a key the session is stored with an absent title', async () => {
    const hostRef = newHostRef()
    let res!: Awaited<ReturnType<typeof postBatch>>
    const deltas = await counterDeltas(
      { titleUnavailable: [sessionCatalogTitleUnavailableTotal] },
      async () => {
        res = await postBatch(
          db.app({ available: false }),
          {
            hostEpoch: `${dbId()}.1`,
            events: [upsertEvent(1, session({ userId, hostRef, chatId: 't', title: 'secret' }))],
          },
          hostToken(hostRef)
        )
      }
    )
    expect(deltas).toEqual({ titleUnavailable: 1 })
    expect(res.status).toBe(200)
    expect(await db.rows(hostRef)).toMatchObject([
      { chatId: 't', titleCt: null, titleNonce: null, titleKeyVersion: null, deleted: false },
    ])
  })

  it('S-19 (C2): only titles actually stored as absent are counted, not dropped or retried ones', async () => {
    const hostRef = newHostRef()
    const app = db.app({ available: false })
    const body = {
      hostEpoch: `${dbId()}.1`,
      events: [
        upsertEvent(1, session({ userId: randomUUID(), hostRef, chatId: 'ghost', title: 'g' })),
        upsertEvent(2, session({ userId, hostRef, chatId: 'titled', title: 't' })),
        upsertEvent(3, session({ userId, hostRef, chatId: 'untitled' })),
      ],
    }
    const titleUnavailable: [CounterLike] = [sessionCatalogTitleUnavailableTotal]
    const first = await counterDeltas({ titleUnavailable }, async () => {
      expect((await postBatch(app, body, hostToken(hostRef))).status).toBe(200)
    })
    expect(first).toEqual({ titleUnavailable: 1 })
    expect((await db.rows(hostRef)).map(r => [r.chatId, r.titleCt])).toEqual([
      ['titled', null],
      ['untitled', null],
    ])

    // The publisher's retry is ignored by version and stores nothing new.
    const retry = await counterDeltas({ titleUnavailable }, async () => {
      expect((await postBatch(app, body, hostToken(hostRef))).status).toBe(200)
    })
    expect(retry).toEqual({ titleUnavailable: 0 })
  })

  describe('pendingConnect (S13)', () => {
    const PENDING = { mcpServerName: 'github', requestId: 'req-1' }

    // The C7 item of one session as the desktop parses it, or undefined.
    async function itemOf(hostRef: string, chatId: string) {
      await grantUserAgent(db.admin, userId, hostRef)
      return (await readAll(db.runtime, { userId, agent: hostRef })).find(i => i.chatId === chatId)
    }

    function waiting(hostRef: string, chatId: string, extra: Record<string, unknown> = {}) {
      return session({ userId, hostRef, chatId, pendingApproval: true, ...extra })
    }

    it('S-42 (H52): only v1 carries the pair to the C7 item', async () => {
      const hostRef = newHostRef()
      const res = await send(hostRef, `${dbId()}.1`, [
        upsertEvent(1, waiting(hostRef, 'c', { pendingConnect: PENDING })),
      ])
      expect(res.status).toBe(200)
      expect(await itemOf(hostRef, 'c')).toMatchObject({
        pendingApproval: true,
        pendingConnect: PENDING,
      })
    })

    // v2 is the whole row: whether the approval resolved or another one is
    // pending, an upsert without the pair clears it, in either arrival order.
    for (const v2Approval of [false, true]) {
      for (const order of ['v1-then-v2', 'v2-then-v1'] as const) {
        it(`S-42 (H52): upsert v2 without the pair (pendingApproval ${v2Approval}), ${order}`, async () => {
          const hostRef = newHostRef()
          const epoch = `${dbId()}.1`
          const v1 = upsertEvent(1, waiting(hostRef, 'c', { pendingConnect: PENDING }))
          const v2 = upsertEvent(
            2,
            waiting(hostRef, 'c', { pendingApproval: v2Approval, turnCount: 2 })
          )
          const batches = order === 'v1-then-v2' ? [[v1], [v2]] : [[v2], [v1]]
          for (const events of batches)
            expect((await send(hostRef, epoch, events)).status).toBe(200)
          const item = await itemOf(hostRef, 'c')
          expect(item).toMatchObject({ turnCount: 2, pendingApproval: v2Approval })
          expect(item).not.toHaveProperty('pendingConnect')
          expect(await db.pendingConnects(hostRef)).toEqual([
            { chatId: 'c', server: null, requestId: null },
          ])
        })
      }
    }

    it('S-44 (H51): an invalid pendingConnect is stored as absent and the rest of the batch applies', async () => {
      const hostRef = newHostRef()
      const tag = randomBytes(6).toString('hex')
      const secretServer = `srv-${tag}`
      const secretRequest = `req-${tag}`
      const controlChar = upsertEvent(
        1,
        waiting(hostRef, 'bad-char', {
          pendingConnect: { mcpServerName: `${secretServer}\u0007`, requestId: secretRequest },
        })
      )
      const noApproval = upsertEvent(
        2,
        waiting(hostRef, 'no-approval', {
          pendingApproval: false,
          pendingConnect: { mcpServerName: secretServer, requestId: secretRequest },
        })
      )
      const valid = upsertEvent(3, waiting(hostRef, 'valid', { pendingConnect: PENDING }))
      const capture = capturePinoOutput()
      let deltas!: Record<'ingest' | 'applied', number>
      try {
        deltas = await counterDeltas(
          {
            ingest: [sessionCatalogPendingConnectDroppedTotal, { path: 'ingest' }],
            applied: [sessionCatalogIngestEventsTotal, { result: 'applied' }],
          },
          async () => {
            const res = await send(hostRef, `${dbId()}.1`, [controlChar, noApproval, valid])
            expect(res.status).toBe(200)
            expect(ok(res.body)).toEqual({ appliedThroughVersion: 3, lastAppliedVersion: 3 })
          }
        )
      } finally {
        capture.restore()
      }
      expect(deltas).toEqual({ ingest: 2, applied: 3 })
      await grantUserAgent(db.admin, userId, hostRef)
      const items = await readAll(db.runtime, { userId, agent: hostRef })
      expect(items.map(i => [i.chatId, i.pendingConnect ?? null])).toEqual([
        ['bad-char', null],
        ['no-approval', null],
        ['valid', PENDING],
      ])
      // The pair is data of the session: never in a log line or a label.
      for (const line of capture.lines) {
        expect(line).not.toContain(secretServer)
        expect(line).not.toContain(secretRequest)
      }
      expect(
        capture.records().some(r => r.reason === 'pending_connect_invalid' && r.count === 2)
      ).toBe(true)

      // The publisher's retry is ignored by version and counts nothing again.
      const retry = await counterDeltas(
        { ingest: [sessionCatalogPendingConnectDroppedTotal, { path: 'ingest' }] },
        async () => {
          const res = await send(hostRef, `${(await db.host(hostRef))!.currentDbId}.1`, [
            controlChar,
            noApproval,
            valid,
          ])
          expect(res.status).toBe(200)
        }
      )
      expect(retry).toEqual({ ingest: 0 })
    })

    it('S-44 (H51): extra keys inside pendingConnect are ignored and the pair is kept', async () => {
      const hostRef = newHostRef()
      const event = upsertEvent(1, waiting(hostRef, 'c'))
      ;(event.fields as unknown as Record<string, unknown>).pendingConnect = {
        ...PENDING,
        scopes: ['repo'],
        nested: { future: true },
      }
      const res = await send(hostRef, `${dbId()}.1`, [event])
      expect(res.status).toBe(200)
      expect((await itemOf(hostRef, 'c'))?.pendingConnect).toEqual(PENDING)
    })
  })

  it('S-22 (H26): one foreign event rejects the whole batch with 403 and its index', async () => {
    const hostRef = newHostRef()
    let res!: Awaited<ReturnType<typeof send>>
    const deltas = await counterDeltas(
      { rejected: [sessionCatalogIngestRejectedTotal, { reason: 'host_binding_mismatch' }] },
      async () => {
        res = await send(hostRef, `${dbId()}.1`, [
          upsertEvent(1, session({ userId, hostRef, chatId: 'mine' })),
          upsertEvent(2, session({ userId, hostRef: 'someone-else', chatId: 'theirs' })),
          upsertEvent(3, session({ userId, hostRef: 'third-host', chatId: 'more' })),
        ])
      }
    )
    expect(deltas).toEqual({ rejected: 1 })
    expect(res.status).toBe(403)
    expect(parseBindingMismatchError(res.body)).toEqual({
      ok: true,
      error: 'host_binding_mismatch',
      eventIndex: 1,
    })
    expect(await db.host(hostRef)).toBeNull()
    expect(await db.rows(hostRef)).toEqual([])
    expect(await db.rows('someone-else')).toEqual([])
  })

  it('S-29 (H32): a batch in flight with the previous seq after a rotation gets 409, then the new seq converges', async () => {
    const hostRef = newHostRef()
    const id = dbId()
    await send(hostRef, `${id}.3`, [upsertEvent(10, session({ userId, hostRef, chatId: 'a' }))])
    // The rotated epoch reaches control-api first (here through a live batch).
    await send(hostRef, `${id}.4`, [upsertEvent(1, session({ userId, hostRef, chatId: 'b' }))])

    const late = upsertEvent(11, session({ userId, hostRef, chatId: 'a', turnCount: 11 }))
    const stale = await send(hostRef, `${id}.3`, [late])
    expect(stale.status).toBe(409)
    expect(parseStaleEpochError(stale.body)).toMatchObject({ ok: true, currentEpochSeq: 4 })
    expect((await db.rows(hostRef)).find(r => r.chatId === 'a')).toMatchObject({ version: 10 })

    // The publisher re-sends with its new epoch: rule R applies it (other epoch).
    const resent = upsertEvent(2, session({ userId, hostRef, chatId: 'a', turnCount: 11 }))
    expect((await send(hostRef, `${id}.4`, [resent])).status).toBe(200)
    expect((await db.rows(hostRef)).find(r => r.chatId === 'a')).toMatchObject({
      hostEpoch: `${id}.4`,
      version: 2,
      turnCount: 11,
    })
  })

  it('S-29b (H38): a seq seen after a higher one is never adopted', async () => {
    const hostRef = newHostRef()
    const id = dbId()
    // seq k+1 is adopted before any batch of seq k arrives.
    await send(hostRef, `${id}.8`, [upsertEvent(1, session({ userId, hostRef, chatId: 'a' }))])
    const res = await send(hostRef, `${id}.7`, [
      upsertEvent(5, session({ userId, hostRef, chatId: 'a', turnCount: 5 })),
    ])
    expect(res.status).toBe(409)
    expect(parseStaleEpochError(res.body)).toMatchObject({ ok: true, currentEpochSeq: 8 })
    expect(await db.host(hostRef)).toMatchObject({ currentDbId: id, currentEpochSeq: 8 })
    expect(await db.rows(hostRef)).toMatchObject([{ hostEpoch: `${id}.8`, version: 1 }])
  })

  it('S-30 (H33): the 409 carries currentEpochSeq and the jump to S+1 is adopted and applies', async () => {
    const hostRef = newHostRef()
    const id = dbId()
    await send(hostRef, `${id}.5`, [upsertEvent(40, session({ userId, hostRef, chatId: 'a' }))])
    const restored = await send(hostRef, `${id}.2`, [
      upsertEvent(3, session({ userId, hostRef, chatId: 'a', turnCount: 3 })),
    ])
    const stale = parseStaleEpochError(restored.body)
    if (!stale.ok) throw new Error('expected stale_epoch')
    expect(stale.currentEpochSeq).toBe(5)

    const jumped = await send(hostRef, `${id}.${stale.currentEpochSeq + 1}`, [
      upsertEvent(3, session({ userId, hostRef, chatId: 'a', turnCount: 3 })),
    ])
    expect(jumped.status).toBe(200)
    expect(ok(jumped.body)).toEqual({ appliedThroughVersion: 3, lastAppliedVersion: 3 })
    expect(await db.host(hostRef)).toMatchObject({
      currentEpochSeq: 6,
      lastAppliedVersion: 3,
      needsRebuild: true,
    })
    expect(await db.rows(hostRef)).toMatchObject([
      { chatId: 'a', hostEpoch: `${id}.6`, version: 3, turnCount: 3 },
    ])
  })

  it('S-31 (H34): a delete without a row writes a minimal tombstone from the payload', async () => {
    const hostRef = newHostRef()
    const res = await send(hostRef, `${dbId()}.1`, [
      deleteEvent(4, {
        userId,
        hostRef,
        chatId: 'never-seen',
        startedAtMs: 1_600_000_000_123,
        lastActivityAtMs: 1_600_000_500_456,
      }),
    ])
    expect(res.status).toBe(200)
    expect(await db.rows(hostRef)).toEqual([
      expect.objectContaining({
        chatId: 'never-seen',
        deleted: true,
        version: 4,
        startedAtMs: 1_600_000_000_123,
        lastActivityAtMs: 1_600_000_500_456,
        turnCount: 0,
        messageCount: 0,
        pendingApproval: false,
        titleCt: null,
      }),
    ])
    expect(await listed(hostRef)).toEqual([])
  })

  it('S-35 (H43): a batch with reused versions answers the higher lastAppliedVersion', async () => {
    const hostRef = newHostRef()
    const epoch = `${dbId()}.1`
    await send(hostRef, epoch, [upsertEvent(150, session({ userId, hostRef, chatId: 'a' }))])
    const res = await send(hostRef, epoch, [
      upsertEvent(110, session({ userId, hostRef, chatId: 'b' })),
      upsertEvent(120, session({ userId, hostRef, chatId: 'a', turnCount: 7 })),
    ])
    expect(res.status).toBe(200)
    expect(ok(res.body)).toEqual({ appliedThroughVersion: 120, lastAppliedVersion: 150 })
  })

  it('S-38 (H46): an invalid envelope answers 400 without eventIndex', async () => {
    const hostRef = newHostRef()
    const valid = upsertEvent(2, session({ userId, hostRef, chatId: 'a' }))
    const envelopes: unknown[] = [
      { hostEpoch: 'too-short.1', events: [valid] },
      { hostEpoch: `${dbId()}.01`, events: [valid] },
      { hostEpoch: `${dbId()}.1`, events: [] },
      { hostEpoch: `${dbId()}.1`, events: [valid, { ...valid, version: 1 }] },
      [valid],
    ]
    const deltas = await counterDeltas(
      { rejected: [sessionCatalogIngestRejectedTotal, { reason: 'invalid_catalog_batch' }] },
      async () => {
        for (const body of envelopes) {
          const res = await postBatch(db.app(), body, hostToken(hostRef))
          expect(res.status).toBe(400)
          const parsed = parseInvalidBatchError(res.body)
          expect(parsed).toMatchObject({ ok: true, error: 'invalid_catalog_batch' })
          expect(res.body).not.toHaveProperty('eventIndex')
        }
      }
    )
    expect(deltas).toEqual({ rejected: envelopes.length })
    expect(await db.host(hostRef)).toBeNull()
  })

  it('S-39 (H47): fields that disagree with the sessionKey answer 400 with the event index', async () => {
    const hostRef = newHostRef()
    const good = upsertEvent(1, session({ userId, hostRef, chatId: 'a' }))
    const bad = upsertEvent(2, session({ userId, hostRef, chatId: 'b' }))
    bad.fields.chatId = 'not-b'
    let res!: Awaited<ReturnType<typeof send>>
    const deltas = await counterDeltas(
      { rejected: [sessionCatalogIngestRejectedTotal, { reason: 'fields_mismatch' }] },
      async () => {
        res = await send(hostRef, `${dbId()}.1`, [good, bad])
      }
    )
    expect(deltas).toEqual({ rejected: 1 })
    expect(res.status).toBe(400)
    expect(parseInvalidBatchError(res.body)).toEqual({
      ok: true,
      error: 'invalid_catalog_batch',
      eventIndex: 1,
      reason: 'fields_mismatch',
    })
    expect(await db.rows(hostRef)).toEqual([])
  })

  it('P-1 (H1, S10): concurrent epoch adoptions of one Host never leave a lower seq', async () => {
    for (let round = 0; round < 20; round += 1) {
      const hostRef = newHostRef()
      const id = dbId()
      const app = db.app()
      const token = hostToken(hostRef)
      await postBatch(
        app,
        {
          hostEpoch: `${id}.1`,
          events: [upsertEvent(1, session({ userId, hostRef, chatId: 'a' }))],
        },
        token
      )
      const batches = [2, 3, 4, 5].map(seq => ({
        hostEpoch: `${id}.${seq}`,
        events: [upsertEvent(seq, session({ userId, hostRef, chatId: `s${seq}` }))],
      }))
      const responses = await Promise.all(batches.map(body => postBatch(app, body, token)))
      expect(responses.every(r => r.status === 200 || r.status === 409)).toBe(true)
      expect(await db.host(hostRef)).toMatchObject({ currentDbId: id, currentEpochSeq: 5 })
      // Every 409 told its sender the epoch that was current when it was refused.
      for (const r of responses.filter(r => r.status === 409)) {
        expect(parseStaleEpochError(r.body)).toMatchObject({ ok: true })
      }
    }
  })

  it('P-1 (H1): concurrent batches of one Host converge to the highest version per key', async () => {
    for (let round = 0; round < 8; round += 1) {
      const hostRef = newHostRef()
      const epoch = `${dbId()}.1`
      const app = db.app()
      const token = hostToken(hostRef)
      const low = [1, 2, 3].map(v =>
        upsertEvent(v, session({ userId, hostRef, chatId: `k${v}`, turnCount: v }))
      )
      const high = [4, 5, 6].map(v =>
        upsertEvent(v, session({ userId, hostRef, chatId: `k${v - 3}`, turnCount: v }))
      )
      const [a, b] = await Promise.all([
        postBatch(app, { hostEpoch: epoch, events: round % 2 ? low : high }, token),
        postBatch(app, { hostEpoch: epoch, events: round % 2 ? high : low }, token),
      ])
      expect([a.status, b.status]).toEqual([200, 200])
      expect((await db.rows(hostRef)).map(r => [r.chatId, r.version, r.turnCount])).toEqual([
        ['k1', 4, 4],
        ['k2', 5, 5],
        ['k3', 6, 6],
      ])
      expect(await db.host(hostRef)).toMatchObject({ lastAppliedVersion: 6 })
    }
  })

  describe('S8: logs never carry the chatId, title or sessionKey of a batch', () => {
    // Each event gets its own random chatId and title, so a leaked value can
    // only come from this batch.
    function secretSession(hostRef: string, owner = userId) {
      const tag = randomBytes(6).toString('hex')
      return session({
        userId: owner,
        hostRef,
        chatId: `chat-${tag}`,
        title: `title-${tag}`,
      })
    }

    function secretsOf(events: Array<{ sessionKey: string; fields: { chatId?: string } }>) {
      return events.flatMap(event => {
        const fields = event.fields as { chatId?: string; title?: string }
        const chatId = event.sessionKey.slice(event.sessionKey.lastIndexOf(':') + 1)
        return [event.sessionKey, chatId, fields.chatId, fields.title].filter(
          (value): value is string => typeof value === 'string'
        )
      })
    }

    async function logsOf(run: () => Promise<unknown>) {
      const capture = capturePinoOutput()
      try {
        await run()
      } finally {
        capture.restore()
      }
      return capture
    }

    function expectNoSecrets(lines: string[], secrets: string[]) {
      expect(secrets.length).toBeGreaterThan(0)
      for (const line of lines) {
        for (const secret of secrets) expect(line).not.toContain(secret)
      }
    }

    it('400 before the JWT: envelope, event and unparseable body', async () => {
      const hostRef = newHostRef()
      const valid = upsertEvent(1, secretSession(hostRef))
      const invalidEvent = upsertEvent(2, secretSession(hostRef))
      ;(invalidEvent.fields as { turnCount: unknown }).turnCount = 'many'
      const rawSecret = `chat-${randomBytes(6).toString('hex')}`
      const capture = await logsOf(async () => {
        expect((await postBatch(db.app(), { hostEpoch: 'short.1', events: [valid] })).status).toBe(
          400
        )
        expect(
          (await postBatch(db.app(), { hostEpoch: `${dbId()}.1`, events: [valid, invalidEvent] }))
            .status
        ).toBe(400)
        const raw = await request(db.app())
          .post(EVENTS_PATH)
          .set('content-type', 'application/json')
          .send(`{"hostEpoch":"${rawSecret}`)
        expect(raw.status).toBe(400)
      })
      expect(
        capture.records().filter(r => r.event === 'session_catalog_batch_rejected')
      ).toHaveLength(3)
      expectNoSecrets(capture.lines, [...secretsOf([valid, invalidEvent]), rawSecret])
    })

    it('a rejection before the JWT logs at debug; an authenticated one at warn', async () => {
      const hostRef = newHostRef()
      const id = dbId()
      const valid = upsertEvent(1, secretSession(hostRef))
      const mismatched = upsertEvent(2, secretSession(hostRef))
      mismatched.fields.chatId = `chat-${randomBytes(6).toString('hex')}`
      expect((await send(hostRef, `${id}.2`, [valid])).status).toBe(200)
      const capture = await logsOf(async () => {
        await postBatch(db.app(), { hostEpoch: 'short.1', events: [valid] })
        await request(db.app())
          .post(EVENTS_PATH)
          .set('content-type', 'application/json')
          .send('{"hostEpoch":')
        await postBatch(db.app(), { hostEpoch: 'short.1', events: [valid] }, hostToken(hostRef))
        await send(hostRef, `${id}.2`, [valid, mismatched])
        await send(hostRef, `${id}.2`, [upsertEvent(3, secretSession('someone-else'))])
        await send(hostRef, `${id}.1`, [upsertEvent(4, secretSession(hostRef))])
      })
      const DEBUG = 20
      const WARN = 40
      expect(
        capture
          .records()
          .filter(r => r.event === 'session_catalog_batch_rejected')
          .map(r => [r.status, r.reason, r.level])
      ).toEqual([
        // A token does not change the level: shape checks run before it is read.
        [400, 'invalid_catalog_batch', DEBUG],
        [400, 'invalid_catalog_batch', DEBUG],
        [400, 'invalid_catalog_batch', DEBUG],
        [400, 'fields_mismatch', WARN],
        [403, 'host_binding_mismatch', WARN],
        [409, 'stale_epoch', WARN],
      ])
    })

    it('the ingest service logs through the request logger and keeps its correlationId', async () => {
      const hostRef = newHostRef()
      const correlationId = randomUUID()
      const capture = await logsOf(async () => {
        const res = await postBatch(
          db.app({ available: false }),
          { hostEpoch: `${dbId()}.1`, events: [upsertEvent(1, secretSession(hostRef))] },
          hostToken(hostRef)
        ).set('x-correlation-id', correlationId)
        expect(res.status).toBe(200)
      })
      const serviceLines = capture
        .records()
        .filter(r => r.reason === 'epoch_adopted' || r.reason === 'title_key_unavailable')
      expect(serviceLines.map(r => [r.reason, r.correlationId, r.module, r.hostRef])).toEqual([
        ['epoch_adopted', correlationId, 'session-catalog', hostRef],
        ['title_key_unavailable', correlationId, 'session-catalog', hostRef],
      ])
    })

    it('400 fields_mismatch and 403 host_binding_mismatch after the JWT', async () => {
      const hostRef = newHostRef()
      const good = upsertEvent(1, secretSession(hostRef))
      const mismatched = upsertEvent(2, secretSession(hostRef))
      mismatched.fields.chatId = `chat-${randomBytes(6).toString('hex')}`
      const foreign = upsertEvent(2, secretSession('someone-else'))
      const capture = await logsOf(async () => {
        expect((await send(hostRef, `${dbId()}.1`, [good, mismatched])).status).toBe(400)
        expect((await send(hostRef, `${dbId()}.1`, [good, foreign])).status).toBe(403)
      })
      expect(
        capture
          .records()
          .filter(r => r.event === 'session_catalog_batch_rejected')
          .map(r => [r.reason, r.hostRef])
      ).toEqual([
        ['fields_mismatch', hostRef],
        ['host_binding_mismatch', hostRef],
      ])
      expectNoSecrets(capture.lines, secretsOf([good, mismatched, foreign]))
    })

    it('409 stale_epoch', async () => {
      const hostRef = newHostRef()
      const id = dbId()
      expect(
        (await send(hostRef, `${id}.2`, [upsertEvent(1, secretSession(hostRef))])).status
      ).toBe(200)
      const late = [upsertEvent(5, secretSession(hostRef)), upsertEvent(6, secretSession(hostRef))]
      const capture = await logsOf(async () => {
        expect((await send(hostRef, `${id}.1`, late)).status).toBe(409)
      })
      expect(capture.records()).toContainEqual(
        expect.objectContaining({
          event: 'session_catalog_batch_rejected',
          reason: 'stale_epoch',
          status: 409,
        })
      )
      expectNoSecrets(capture.lines, secretsOf(late))
    })

    it('epoch adoption and the processed batch', async () => {
      const hostRef = newHostRef()
      const events = [
        upsertEvent(1, secretSession(hostRef)),
        deleteEvent(2, secretSession(hostRef)),
        upsertEvent(3, secretSession(hostRef, randomUUID())),
      ]
      const capture = await logsOf(async () => {
        expect((await send(hostRef, `${dbId()}.1`, events)).status).toBe(200)
      })
      const records = capture.records()
      expect(records).toContainEqual(expect.objectContaining({ hostRef, reason: 'epoch_adopted' }))
      expect(records).toContainEqual(
        expect.objectContaining({
          event: 'session_catalog_batch_processed',
          applied: 2,
          dropped: 1,
        })
      )
      expectNoSecrets(capture.lines, secretsOf(events))
    })

    it('titles stored as absent without a key', async () => {
      const hostRef = newHostRef()
      const events = [
        upsertEvent(1, secretSession(hostRef)),
        upsertEvent(2, secretSession(hostRef)),
      ]
      const capture = await logsOf(async () => {
        const res = await postBatch(
          db.app({ available: false }),
          { hostEpoch: `${dbId()}.1`, events },
          hostToken(hostRef)
        )
        expect(res.status).toBe(200)
      })
      expect(capture.records()).toContainEqual(
        expect.objectContaining({ hostRef, reason: 'title_key_unavailable', count: 2 })
      )
      expectNoSecrets(capture.lines, secretsOf(events))
    })
  })
})
