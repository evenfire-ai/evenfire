/**
 * Differential suite (T1) for the control-api models the mcp-host catalog
 * tests answer from: `ControlApiModel` (ingest) and `ControlApiRebuildModel`
 * (HCC register/status, Host poll and start/rows/end, the absolute deadline).
 * The same random sequence of requests goes to the model and to the real
 * routes and services over a real database; every answer and the observable
 * state after it (Host row, catalog rows with their rebuild mark, rebuilds)
 * must be equal. A divergence is a model bug: the model is the oracle of the
 * Host suites, and an oracle that answers what control-api never would proves
 * nothing there.
 *
 * Requests are built with the contract's own serializers, as the Host sends
 * them. The deadline is crossed by moving the registration back in both, so
 * "expired" means the same thing on both sides.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import {
  type CatalogSessionInput,
  serializeCatalogEvent,
  serializeCatalogRow,
  serializeRebuildPhase,
} from '@clerum/session-catalog-contract'
import { ControlApiModel } from '../../mcp-host/src/sessionCatalog/__tests__/controlApiModel.ts'
import { ControlApiRebuildModel } from '../../mcp-host/src/sessionCatalog/__tests__/controlApiRebuildModel.ts'
import { initDb } from '../src/db.js'
import { decryptTitle } from '../src/services/sessionCatalog/titleCrypto.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import {
  SessionCatalogDatabase,
  TEST_TITLE_KEY,
  databaseUrl,
  dbId,
  quoteIdent,
} from './helpers/sessionCatalogRealPostgres.js'
import { RebuildHarness } from './helpers/sessionCatalogRebuildHarness.js'
import './realPostgres.requirement.js'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

// The Host routes rate-limit per Host against the limiter's own pool, which no
// test database backs: each Host request would wait out its connect timeout
// before the in-process fallback. Neither model limits, so it always allows.
vi.mock('../src/services/rateLimiterService.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/rateLimiterService.js')>()),
  checkAndIncrement: vi.fn(async () => ({
    allowed: true,
    remaining: 99,
    resetMs: Date.now() + 60_000,
    windowStartMs: Date.now(),
    count: 1,
    backendAvailable: true,
  })),
}))

// The deadline both sides apply. A registration moved back by twice that is
// past it; a fresh one never is during a run.
const TIMEOUT_MS = 60_000
const BACKDATE_MS = 120_000
// Low enough for a random sequence to reach the page cap.
const MAX_PAGES = 1
// Few nonces, so phases mostly address the registered one.
const NONCES = 2
const RUNS = Number(process.env.SESSION_CATALOG_DIFF_RUNS ?? 200)
// The seeded coverage run: fixed seed and run count, so its outcomes never vary.
const COVERAGE_SEED = 1
const COVERAGE_RUNS = 200
const COVERAGE_WITNESSES = [
  'ingest:200',
  'ingest:409:stale_epoch',
  'start:200',
  'start:409:stale_epoch',
  'start:409:rebuild_not_active',
  'rows:204',
  'rows:400:version_below_snapshot',
  'rows:409:rebuild_not_active',
  'end:200:completed',
  'end:200:failed',
  'rows:400:too_many_pages',
  'poll:200',
  'status:200',
  'status:200:timeout',
  'rows:409:rebuild_not_active:timeout',
] as const

type Answer = { status: number; body: unknown }

type EpochPick = { db: 0 | 1; seqDelta: -1 | 0 | 1 | 2 }
type SessionPick = {
  user: 0 | 1 | 2
  chat: number
  turnCount: number
  state: string | null
  title: string | null
  pendingApproval: boolean
  /** 0: no connect card; 1 or 2: one of two cards, sent only with pendingApproval. */
  connect: 0 | 1 | 2
}
type EventPick = SessionPick & { kind: 'upsert' | 'delete'; step: number }

type Action =
  | { t: 'ingest'; epoch: EpochPick; firstOffset: number; events: EventPick[] }
  | { t: 'register'; nonce: number }
  | { t: 'status' }
  | { t: 'poll' }
  | {
      t: 'start'
      nonce: number
      epoch: EpochPick | 'repeat'
      versionOffset: number
    }
  | {
      t: 'rows'
      nonce: number
      attemptDelta: 0 | -1
      pageSeq: number
      rows: Array<SessionPick & { versionDelta: number }>
    }
  /** The next new page of the current attempt, empty: walks a run up to the page cap. */
  | { t: 'nextPage'; nonce: number }
  | { t: 'end'; nonce: number; attemptDelta: 0 | -1; pageCountDelta: -1 | 0 | 1 }
  | { t: 'expire'; nonce: number }

const epochArb: fc.Arbitrary<EpochPick> = fc.record({
  db: fc.constantFrom(0 as const, 1 as const),
  seqDelta: fc.constantFrom(-1 as const, 0 as const, 1 as const, 2 as const),
})
const sessionArb: fc.Arbitrary<SessionPick> = fc.record({
  user: fc.constantFrom(0 as const, 1 as const, 2 as const),
  chat: fc.integer({ min: 0, max: 3 }),
  turnCount: fc.integer({ min: 0, max: 5 }),
  state: fc.constantFrom(null, 'idle', 'processing'),
  title: fc.constantFrom(null, 'Plan', 'Notes'),
  pendingApproval: fc.boolean(),
  connect: fc.constantFrom(0 as const, 0 as const, 1 as const, 2 as const),
})
const nonceArb = fc.integer({ min: 0, max: NONCES - 1 })

const actionArb: fc.Arbitrary<Action> = fc.oneof(
  {
    arbitrary: fc.record({
      t: fc.constant('ingest' as const),
      // Mostly the current epoch: a moving epoch makes every page of a run stale.
      epoch: fc.oneof(
        { arbitrary: epochArb, weight: 1 },
        {
          arbitrary: fc.record({ db: fc.constant(0 as const), seqDelta: fc.constant(0 as const) }),
          weight: 2,
        }
      ),
      firstOffset: fc.integer({ min: -3, max: 3 }),
      events: fc.array(
        fc.record({
          user: fc.constantFrom(0 as const, 1 as const, 2 as const),
          chat: fc.integer({ min: 0, max: 3 }),
          turnCount: fc.integer({ min: 0, max: 5 }),
          state: fc.constantFrom(null, 'idle', 'processing'),
          title: fc.constantFrom(null, 'Plan', 'Notes'),
          pendingApproval: fc.boolean(),
          connect: fc.constantFrom(0 as const, 0 as const, 1 as const, 2 as const),
          kind: fc.constantFrom('upsert' as const, 'upsert' as const, 'delete' as const),
          step: fc.integer({ min: 1, max: 2 }),
        }),
        { minLength: 1, maxLength: 4 }
      ),
    }),
    weight: 4,
  },
  { arbitrary: fc.record({ t: fc.constant('register' as const), nonce: nonceArb }), weight: 3 },
  { arbitrary: fc.constant({ t: 'status' } as const), weight: 1 },
  { arbitrary: fc.constant({ t: 'poll' } as const), weight: 1 },
  {
    arbitrary: fc.record({
      t: fc.constant('start' as const),
      nonce: nonceArb,
      // A stale start needs a seq below the adopted one, which a first start
      // only reaches once it adopted above 1: weigh it up.
      epoch: fc.oneof(
        epochArb,
        fc.record({
          db: fc.constantFrom(0 as const, 1 as const),
          seqDelta: fc.constant(-1 as const),
        }),
        fc.constant('repeat' as const)
      ),
      versionOffset: fc.integer({ min: -2, max: 3 }),
    }),
    weight: 3,
  },
  {
    arbitrary: fc.record({
      t: fc.constant('rows' as const),
      nonce: nonceArb,
      attemptDelta: fc.constantFrom(0 as const, 0 as const, -1 as const),
      pageSeq: fc.integer({ min: 0, max: 3 }),
      rows: fc.array(
        fc.record({
          user: fc.constantFrom(0 as const, 1 as const, 2 as const),
          chat: fc.integer({ min: 0, max: 3 }),
          turnCount: fc.integer({ min: 0, max: 5 }),
          state: fc.constantFrom(null, 'idle', 'processing'),
          title: fc.constantFrom(null, 'Plan', 'Notes'),
          pendingApproval: fc.boolean(),
          connect: fc.constantFrom(0 as const, 0 as const, 1 as const, 2 as const),
          // Mostly at or above the snapshot: a row below it fails the rebuild,
          // and a run must also get far enough to fill pages and end.
          versionDelta: fc.constantFrom(-2, -1, 0, 0, 0, 1, 2),
        }),
        { maxLength: 2 }
      ),
    }),
    weight: 6,
  },
  {
    arbitrary: fc.record({
      t: fc.constant('end' as const),
      nonce: nonceArb,
      attemptDelta: fc.constantFrom(0 as const, 0 as const, -1 as const),
      pageCountDelta: fc.constantFrom(-1 as const, 0 as const, 0 as const, 1 as const),
    }),
    weight: 3,
  },
  { arbitrary: fc.record({ t: fc.constant('nextPage' as const), nonce: nonceArb }), weight: 3 },
  { arbitrary: fc.record({ t: fc.constant('expire' as const), nonce: nonceArb }), weight: 2 }
)

describeRealPostgres('session catalog control-api models vs the real services (T1)', () => {
  const database = `session_catalog_diff_${randomBytes(6).toString('hex')}`
  let adminPool: Pool | undefined
  let pool: Pool | undefined
  let runtimePool: Pool | undefined
  let db!: SessionCatalogDatabase
  let users: [string, string, string]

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
    // The third user is never seeded: control-api does not know it.
    users = [await db.seedUser(), await db.seedUser(), randomUUID()]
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

  /** One Host on both sides: the real routes over the database, and the model. */
  class Pair {
    readonly hostRef = `host-${randomBytes(5).toString('hex')}`
    readonly dbIds: [string, string] = [dbId(), dbId()]
    readonly nonces = Array.from({ length: 4 }, (_, i) => `${randomBytes(4).toString('hex')}-n${i}`)
    readonly real = new RebuildHarness({
      pool: runtimePool!,
      timeoutMs: TIMEOUT_MS,
      maxPagesPerRebuild: MAX_PAGES,
    })
    readonly model = new ControlApiRebuildModel(new ControlApiModel(this.hostRef), {
      timeoutMs: TIMEOUT_MS,
      maxPagesPerRebuild: MAX_PAGES,
    })
    /** The last start pair sent per nonce, for an idempotent retry. */
    private readonly lastStart = new Map<string, { hostEpoch: string; snapshotVersion: number }>()
    readonly trace: string[] = []

    /** `reached` collects the outcomes of the model's answers (coverage of the property). */
    constructor(private readonly reached?: Set<string>) {
      this.model.ingest.deletedUsers.add(users[2])
    }

    session(pick: SessionPick): CatalogSessionInput {
      return {
        userId: users[pick.user],
        hostRef: this.hostRef,
        chatId: `chat-${pick.chat}`,
        title: pick.title,
        startedAtMs: 1_700_000_000_000 + pick.chat,
        lastActivityAtMs: 1_700_000_100_000 + pick.turnCount,
        turnCount: pick.turnCount,
        messageCount: pick.turnCount * 2,
        state: pick.state,
        activeTaskId: pick.state === 'processing' ? `task-${pick.turnCount}` : null,
        pendingApproval: pick.pendingApproval,
        pendingConnect:
          pick.pendingApproval && pick.connect !== 0
            ? {
                mcpServerName: pick.connect === 1 ? 'github' : 'jira',
                requestId: `req-${pick.connect}`,
              }
            : null,
      }
    }

    /** The epoch an abstract pick names, relative to what control-api holds now. */
    epoch(pick: EpochPick): { hostEpoch: string } {
      const id = this.dbIds[pick.db]
      const { dbId: current, seq } = this.model.ingest
      const base = current === id && seq !== null ? seq : 1
      return { hostEpoch: `${id}.${Math.max(1, base + pick.seqDelta)}` }
    }

    async apply(action: Action): Promise<void> {
      this.trace.push(JSON.stringify(action))
      const [real, model] = await this.both(action)
      this.reached?.add(outcomeLabel(action, model))
      expect(normalize(real), `answer to ${this.trace.at(-1)}`).toEqual(normalize(model))
      await this.compareState()
    }

    private async both(action: Action): Promise<[Answer, Answer]> {
      const { model, real, hostRef } = this
      switch (action.t) {
        case 'ingest': {
          const { hostEpoch } = this.epoch(action.epoch)
          let version = Math.max(1, model.ingest.lastApplied + action.firstOffset)
          const events = action.events.map((pick, i) => {
            if (i > 0) version += pick.step
            const session = this.session(pick)
            return pick.kind === 'delete'
              ? serializeCatalogEvent({ kind: 'delete', version, session })
              : serializeCatalogEvent({ kind: 'upsert', version, session })
          })
          const body = JSON.stringify({ hostEpoch, events })
          const res = await real.ingest(hostRef, hostEpoch, events)
          return [{ status: res.status, body: res.body }, model.ingest.handle(body)]
        }
        case 'register': {
          const nonce = this.nonces[action.nonce]!
          const res = await real.register(hostRef, nonce)
          return [answer(res), model.registerResponse(nonce)]
        }
        case 'status':
          return [answer(await real.status(hostRef)), model.status()]
        case 'poll':
          return [answer(await real.poll(hostRef)), model.poll()]
        case 'start': {
          const nonce = this.nonces[action.nonce]!
          const repeat = action.epoch === 'repeat' ? this.lastStart.get(nonce) : undefined
          const pair = repeat ?? {
            hostEpoch: this.epoch(action.epoch === 'repeat' ? { db: 0, seqDelta: 1 } : action.epoch)
              .hostEpoch,
            snapshotVersion: Math.max(0, model.ingest.maxKnown + action.versionOffset),
          }
          this.lastStart.set(nonce, pair)
          const phase = serializeRebuildPhase({ phase: 'start', nonce, ...pair })
          return [answer(await real.phase(hostRef, phase)), model.phase(JSON.stringify(phase))]
        }
        case 'rows': {
          const nonce = this.nonces[action.nonce]!
          const rebuild = model.get(nonce)
          const snapshotVersion = rebuild?.snapshotVersion ?? 1
          const rows = action.rows.map(pick =>
            serializeCatalogRow(
              this.session(pick),
              Math.max(1, snapshotVersion + pick.versionDelta)
            )
          )
          const phase = serializeRebuildPhase({
            phase: 'rows',
            nonce,
            attempt: Math.max(1, (rebuild?.attempt ?? 1) + action.attemptDelta),
            pageSeq: action.pageSeq,
            rows,
          })
          return [answer(await real.phase(hostRef, phase)), model.phase(JSON.stringify(phase))]
        }
        case 'nextPage': {
          const nonce = this.nonces[action.nonce]!
          const rebuild = model.get(nonce)
          const phase = serializeRebuildPhase({
            phase: 'rows',
            nonce,
            attempt: Math.max(1, rebuild?.attempt ?? 1),
            pageSeq: rebuild?.pagesReceived.size ?? 0,
            rows: [],
          })
          return [answer(await real.phase(hostRef, phase)), model.phase(JSON.stringify(phase))]
        }
        case 'end': {
          const nonce = this.nonces[action.nonce]!
          const rebuild = model.get(nonce)
          const phase = serializeRebuildPhase({
            phase: 'end',
            nonce,
            attempt: Math.max(1, (rebuild?.attempt ?? 1) + action.attemptDelta),
            pageCount: Math.max(0, (rebuild?.pagesReceived.size ?? 0) + action.pageCountDelta),
          })
          return [answer(await real.phase(hostRef, phase)), model.phase(JSON.stringify(phase))]
        }
        case 'expire': {
          const nonce = this.nonces[action.nonce]!
          await db.admin.query(
            `UPDATE session_catalog_rebuilds
                SET registered_at = now() - ($3::bigint * interval '1 millisecond')
              WHERE host_ref = $1 AND nonce = $2`,
            [hostRef, nonce, BACKDATE_MS]
          )
          model.backdate(nonce, BACKDATE_MS)
          return [
            { status: 0, body: null },
            { status: 0, body: null },
          ]
        }
      }
    }

    async compareState(): Promise<void> {
      const label = `state after ${this.trace.at(-1)}`
      const { ingest } = this.model
      const host = await db.host(this.hostRef)
      expect(
        host ?? {
          currentDbId: null,
          currentEpochSeq: null,
          lastAppliedVersion: 0,
          maxKnownVersion: 0,
          needsRebuild: false,
        },
        label
      ).toEqual({
        currentDbId: ingest.dbId,
        currentEpochSeq: ingest.seq,
        lastAppliedVersion: ingest.lastApplied,
        maxKnownVersion: ingest.maxKnown,
        needsRebuild: ingest.needsRebuild,
      })

      const marks = await db.admin.query(
        `SELECT user_id::text, chat_id, rebuild_mark FROM session_catalog WHERE host_ref = $1`,
        [this.hostRef]
      )
      const markOf = new Map(
        (
          marks.rows as Array<{ user_id: string; chat_id: string; rebuild_mark: string | null }>
        ).map(r => [`${r.user_id}:${r.chat_id}`, r.rebuild_mark])
      )
      const realRows = Object.fromEntries(
        (await db.rows(this.hostRef)).map(row => {
          const key = `${row.userId}:${row.chatId}`
          return [
            key,
            {
              epoch: row.hostEpoch,
              version: row.version,
              deleted: row.deleted,
              mark: markOf.get(key) ?? null,
              ...(row.deleted
                ? {}
                : {
                    startedAtMs: row.startedAtMs,
                    lastActivityAtMs: row.lastActivityAtMs,
                    turnCount: row.turnCount,
                    messageCount: row.messageCount,
                    state: row.state,
                    activeTaskId: row.activeTaskId,
                    pendingApproval: row.pendingApproval,
                    pendingConnect: row.pendingConnect,
                    // Compared as text, not presence: a title stored under the
                    // wrong row or swapped by a rule R decision shows here.
                    title: decryptTitle(
                      TEST_TITLE_KEY,
                      { hostRef: this.hostRef, userId: row.userId, chatId: row.chatId },
                      {
                        ciphertext: row.titleCt,
                        nonce: row.titleNonce,
                        keyVersion: row.titleKeyVersion,
                      }
                    ),
                  }),
            },
          ]
        })
      )
      const modelRows = Object.fromEntries(
        [...ingest.rows.entries()].map(([key, row]) => [
          key,
          {
            epoch: row.epoch,
            version: row.version,
            deleted: row.deleted,
            mark: this.model.marks.get(key) ?? null,
            ...(row.deleted
              ? {}
              : {
                  startedAtMs: row.event.startedAtMs,
                  lastActivityAtMs: row.event.lastActivityAtMs,
                  turnCount: row.event.turnCount,
                  messageCount: row.event.messageCount,
                  state: row.event.state,
                  activeTaskId: row.event.activeTaskId,
                  pendingApproval: row.event.pendingApproval,
                  pendingConnect: row.event.pendingConnect,
                  title: row.event.title,
                }),
          },
        ])
      )
      expect(realRows, label).toEqual(modelRows)

      const rebuilds = await db.admin.query(
        `SELECT nonce, status, attempt, error, row_count, snapshot_epoch,
                snapshot_version::text, pages_received, completed_at IS NOT NULL AS completed
           FROM session_catalog_rebuilds WHERE host_ref = $1 ORDER BY nonce`,
        [this.hostRef]
      )
      expect(
        (rebuilds.rows as Array<Record<string, unknown>>).map(r => ({
          nonce: r.nonce,
          status: r.status,
          attempt: r.attempt,
          error: r.error,
          rowCount: r.row_count,
          snapshotEpoch: r.snapshot_epoch,
          snapshotVersion: r.snapshot_version === null ? null : Number(r.snapshot_version),
          pages: [...(r.pages_received as number[])].sort((a, b) => a - b),
          completed: r.completed,
        })),
        label
      ).toEqual(
        [...this.model.rebuilds]
          .sort((a, b) => (a.nonce < b.nonce ? -1 : 1))
          .map(r => ({
            nonce: r.nonce,
            status: r.status,
            attempt: r.attempt,
            error: r.error,
            rowCount: r.rowCount,
            snapshotEpoch: r.snapshotEpoch,
            snapshotVersion: r.snapshotVersion,
            pages: [...r.pagesReceived].sort((a, b) => a - b),
            completed: r.completedAt !== null,
          }))
      )
    }
  }

  let pair: Pair
  beforeEach(() => {
    pair = new Pair()
  })

  it('a registered rebuild past its deadline: the poll, the phases and the status read time it out alike', async () => {
    await pair.apply({ t: 'register', nonce: 0 })
    await pair.apply({ t: 'start', nonce: 0, epoch: { db: 0, seqDelta: 0 }, versionOffset: 0 })
    await pair.apply({
      t: 'rows',
      nonce: 0,
      attemptDelta: 0,
      pageSeq: 0,
      rows: [{ ...pick(0, 1), versionDelta: 0 }],
    })
    await pair.apply({ t: 'expire', nonce: 0 })
    // A phase that finds it expired commits the timeout and answers not active.
    await pair.apply({
      t: 'rows',
      nonce: 0,
      attemptDelta: 0,
      pageSeq: 1,
      rows: [{ ...pick(1, 2), versionDelta: 1 }],
    })
    await pair.apply({ t: 'status' })
    await pair.apply({ t: 'poll' })
    await pair.apply({ t: 'end', nonce: 0, attemptDelta: 0, pageCountDelta: 0 })
  })

  it('a pending rebuild that the Host never reaches: the poll answers 204 and the status read fails it', async () => {
    await pair.apply({ t: 'register', nonce: 0 })
    await pair.apply({ t: 'expire', nonce: 0 })
    await pair.apply({ t: 'status' })
    await pair.apply({ t: 'register', nonce: 1 })
    await pair.apply({ t: 'expire', nonce: 1 })
    await pair.apply({ t: 'poll' })
    await pair.apply({ t: 'status' })
    // Registration does not apply the deadline: a new nonce supersedes an expired one.
    await pair.apply({ t: 'register', nonce: 2 })
    await pair.apply({ t: 'expire', nonce: 2 })
    await pair.apply({ t: 'register', nonce: 3 })
    await pair.apply({ t: 'status' })
  })

  it('a retried end of a completed attempt answers the same result even past the deadline', async () => {
    await pair.apply({ t: 'register', nonce: 0 })
    await pair.apply({ t: 'start', nonce: 0, epoch: { db: 1, seqDelta: 0 }, versionOffset: 0 })
    await pair.apply({
      t: 'rows',
      nonce: 0,
      attemptDelta: 0,
      pageSeq: 0,
      rows: [{ ...pick(0, 0), versionDelta: 0 }],
    })
    await pair.apply({ t: 'end', nonce: 0, attemptDelta: 0, pageCountDelta: 0 })
    await pair.apply({ t: 'expire', nonce: 0 })
    await pair.apply({ t: 'end', nonce: 0, attemptDelta: 0, pageCountDelta: 0 })
    await pair.apply({ t: 'status' })
  })

  it('a page past the page cap fails the rebuild alike', async () => {
    await pair.apply({ t: 'register', nonce: 0 })
    await pair.apply({ t: 'start', nonce: 0, epoch: { db: 0, seqDelta: 0 }, versionOffset: 0 })
    for (let pageSeq = 0; pageSeq <= MAX_PAGES; pageSeq += 1) {
      await pair.apply({ t: 'rows', nonce: 0, attemptDelta: 0, pageSeq, rows: [] })
    }
    // A page already received is not a new page and passes the cap.
    await pair.apply({ t: 'status' })
  })

  /** Runs random sequences through both sides; `reached` collects the model's outcomes. */
  async function explore(reached: Set<string>, numRuns: number, seed?: number): Promise<void> {
    await fc.assert(
      fc.asyncProperty(
        fc.array(actionArb, { minLength: 1, maxLength: 40, size: 'max' }),
        async actions => {
          const run = new Pair(reached)
          for (const action of actions) await run.apply(action)
        }
      ),
      { numRuns, ...(seed === undefined ? {} : { seed }) }
    )
  }

  // Exploration: a fresh seed each run, so every CI run tries new sequences.
  // It asserts only that both sides agree; which outcomes a given seed happens
  // to reach varies, and requiring them here turned a rare miss into a red run.
  it('random sequences of ingest, register, status, poll, phases and expiry answer and end alike', async () => {
    await explore(new Set<string>(), RUNS)
  }, 300_000)

  // Coverage: a fixed seed reaches every outcome below, so a generator change
  // that stops producing one of them fails here deterministically.
  it('the seeded sequences reach every outcome the differential has to compare', async () => {
    // Only the property's own outcomes: the fixed scenarios above must not
    // stand in for what the generator reaches.
    const reached = new Set<string>()
    await explore(reached, COVERAGE_RUNS, COVERAGE_SEED)
    for (const outcome of COVERAGE_WITNESSES) {
      // A label may carry the rebuild error after it (`…:superseded`, `…:timeout`).
      expect(
        [...reached].some(label => label === outcome || label.startsWith(`${outcome}:`)),
        `seed ${COVERAGE_SEED} never reached ${outcome}: ${[...reached].sort().join(' ')}`
      ).toBe(true)
    }
  }, 300_000)
})

function pick(user: 0 | 1 | 2, chat: number): SessionPick {
  return {
    user,
    chat,
    turnCount: 1,
    state: 'idle',
    title: 'Plan',
    pendingApproval: false,
    connect: 0,
  }
}

function outcomeLabel(action: Action, model: Answer): string {
  const body = (model.body ?? {}) as Record<string, unknown>
  const detail =
    action.t === 'end' && model.status === 200
      ? body.status
      : model.status >= 400
        ? (body.reason ?? body.error)
        : undefined
  // The rebuild error says why a rebuild stopped: the deadline shows as `timeout`.
  const rebuildError =
    model.status === 409 ? body.rebuildError : action.t === 'status' ? body.error : undefined
  const name = action.t === 'nextPage' ? 'rows' : action.t
  return [name, model.status, detail, rebuildError ?? undefined]
    .filter(v => v !== undefined)
    .join(':')
}

function answer(res: { status: number; body: unknown }): Answer {
  return { status: res.status, body: res.body }
}

/** A 204 has no body on either side; a completion time is compared by presence. */
function normalize(answer: Answer): Answer {
  if (answer.status === 204) return { status: 204, body: null }
  const body = answer.body as Record<string, unknown> | undefined
  if (body && typeof body === 'object' && 'completedAt' in body) {
    return { status: answer.status, body: { ...body, completedAt: body.completedAt !== null } }
  }
  return answer
}
