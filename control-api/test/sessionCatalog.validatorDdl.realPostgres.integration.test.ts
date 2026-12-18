import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import {
  MAX_INT32,
  MAX_MS,
  MIN_MS,
  type ParsedIngestBatch,
  parseIngestBatch,
  serializeCatalogEvent,
} from '@clerum/session-catalog-contract'
import { initDb } from '../src/db.js'
import { ingestSessionCatalogBatch } from '../src/services/sessionCatalog/ingestService.js'
import { decryptTitle } from '../src/services/sessionCatalog/titleCrypto.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import {
  SessionCatalogDatabase,
  TEST_TITLE_KEY,
  databaseUrl,
  quoteIdent,
} from './helpers/sessionCatalogRealPostgres.js'
import './realPostgres.requirement.js'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

// Candidates sit on each limit the DDL or the validator draws, and one step
// past it, in both code points and UTF-16 units / UTF-8 bytes. Each field
// draws an in-limit value most of the time so whole events reach the write.
const EMOJI = '\u{1F600}' // 1 code point, 2 UTF-16 units, 4 UTF-8 bytes
const EURO = '\u20AC' // 1 code point, 3 UTF-8 bytes

function edge<T>(inside: T[], outside: T[]): fc.Arbitrary<T> {
  return fc.oneof(
    { weight: 6, arbitrary: fc.constantFrom(...inside) },
    { weight: 1, arbitrary: fc.constantFrom(...outside) }
  )
}

const chatIds = edge(
  ['c', 'chat:with:colons', 'x'.repeat(256), EMOJI.repeat(256), `${EURO.repeat(255)}e`],
  [
    '',
    'x'.repeat(257),
    EMOJI.repeat(257),
    'nul\u0000inside',
    'bell\u0007',
    'line\nbreak',
    'lone\uD800surrogate',
  ]
)
const titles = edge<string | undefined>(
  [undefined, 't', 'a'.repeat(512), `${EURO.repeat(170)}ab`, EMOJI.repeat(128)],
  ['', 'a'.repeat(513), EURO.repeat(171), 'nul\u0000title', 'tab\ttitle', '\uDC00']
)
const millis = edge(
  [
    MIN_MS,
    MIN_MS + 1,
    MAX_MS,
    MAX_MS - 1,
    0,
    -1,
    8_639_999_999_999_999, // drifts with float interval arithmetic
    1_234_567_890_123_457,
  ],
  [MIN_MS - 1, MAX_MS + 1, 1.5, Number.NaN]
)
const counts = edge([0, 1, MAX_INT32], [MAX_INT32 + 1, -1, 2.5])
const nullableStrings = (max: number) =>
  edge<string | null | undefined>(
    [null, undefined, 'running', 'x', 'x'.repeat(max), EMOJI.repeat(max)],
    ['', 'x'.repeat(max + 1), EMOJI.repeat(max + 1), 'a\u0000b', '\u0007', '\uD83D']
  )
const epochIds = edge(
  ['A'.repeat(16), 'z'.repeat(64), 'Mixed_09-id-xyzA'],
  ['A'.repeat(15), 'z'.repeat(65), 'with.dot.inside-x']
)
const epochSeqs = edge(['1', '999999999999999', '42'], ['9999999999999999', '01', '0', '-1'])
const pendingApprovals = edge<unknown>([true, false], ['true', 0])
// Every pendingConnect, valid or not, keeps the event valid: the property
// checks that what the validator keeps is what the DDL stores.
const pendingServers = edge<unknown>(
  ['github', 'x'.repeat(253), EMOJI.repeat(253)],
  ['', 'x'.repeat(254), EMOJI.repeat(254), 'a\u0000b', 'bell\u0007', '\uD800', 7, undefined]
)
const pendingRequestIds = edge<unknown>(
  ['r', 'x'.repeat(256), EMOJI.repeat(256)],
  ['', 'x'.repeat(257), EMOJI.repeat(257), 'a\u0000b', 'line\nbreak', null]
)
const pendingConnects = fc.oneof(
  fc.constantFrom(undefined, null, 'github', ['github', 'r']),
  fc.record({
    mcpServerName: pendingServers,
    requestId: pendingRequestIds,
    extra: fc.constantFrom(undefined, { nested: true }),
  })
)

describeRealPostgres('session catalog validator ⊆ DDL (P-3) on real PostgreSQL', () => {
  const database = `session_catalog_${randomBytes(6).toString('hex')}`
  let adminPool: Pool | undefined
  let pool: Pool | undefined
  let runtimePool: Pool | undefined
  let db!: SessionCatalogDatabase
  let userId: string
  let run = 0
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

  function nextHost(): string {
    run += 1
    return `p3-${run}`
  }

  it('every event the validator accepts is written by the ingest without a DB error', async () => {
    let accepted = 0
    let pendingStored = 0
    let pendingDropped = 0
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          kind: fc.constantFrom<'upsert' | 'delete'>('upsert', 'delete'),
          chatId: chatIds,
          title: titles,
          startedAtMs: millis,
          lastActivityAtMs: millis,
          turnCount: counts,
          messageCount: counts,
          state: nullableStrings(64),
          activeTaskId: nullableStrings(256),
          pendingApproval: pendingApprovals,
          pendingConnect: pendingConnects,
          upperCaseUser: fc.boolean(),
          epochId: epochIds,
          epochSeq: epochSeqs,
        }),
        async input => {
          const hostRef = nextHost()
          const event = serializeCatalogEvent({
            kind: input.kind,
            version: 1,
            session: {
              userId: input.upperCaseUser ? userId.toUpperCase() : userId,
              hostRef,
              chatId: input.chatId,
              title: input.title,
              startedAtMs: input.startedAtMs,
              lastActivityAtMs: input.lastActivityAtMs,
              turnCount: input.turnCount,
              messageCount: input.messageCount,
              state: input.state as string | null,
              activeTaskId: input.activeTaskId as string | null,
              pendingApproval: input.pendingApproval as boolean,
            },
          })
          // Set on the wire, not through the projection, so malformed shapes
          // (a string, an array, extra keys) reach the validator as sent.
          if (input.kind === 'upsert' && input.pendingConnect !== undefined) {
            ;(event.fields as unknown as Record<string, unknown>).pendingConnect =
              input.pendingConnect
          }
          const parsed = parseIngestBatch({
            hostEpoch: `${input.epochId}.${input.epochSeq}`,
            events: [event],
          })
          if (!parsed.ok) return
          accepted += 1

          // Production path: the same service the route calls. Any DB error
          // rejects this promise and fails the property.
          const outcome = await ingestSessionCatalogBatch(hostRef, parsed.batch, {
            pool: db.runtime,
            titleCrypto: TEST_TITLE_KEY,
          })
          expect(outcome).toMatchObject({ kind: 'processed', counts: { applied: 1 } })

          const parsedEvent = parsed.batch.events[0]
          const [row] = await db.rows(hostRef)
          expect(row).toMatchObject({
            userId,
            chatId: parsedEvent.chatId,
            deleted: input.kind === 'delete',
            startedAtMs: parsedEvent.startedAtMs,
            lastActivityAtMs: parsedEvent.lastActivityAtMs,
            turnCount: parsedEvent.turnCount,
            messageCount: parsedEvent.messageCount,
            hostEpoch: parsed.batch.hostEpoch,
          })
          if (input.kind === 'upsert') {
            expect(row).toMatchObject({
              state: parsedEvent.state,
              activeTaskId: parsedEvent.activeTaskId,
            })
          }
          expect(await db.pendingConnects(hostRef)).toEqual([
            {
              chatId: parsedEvent.chatId,
              server: parsedEvent.pendingConnect?.mcpServerName ?? null,
              requestId: parsedEvent.pendingConnect?.requestId ?? null,
            },
          ])
          if (parsedEvent.pendingConnect !== null) pendingStored += 1
          if (parsedEvent.pendingConnectDropped !== null) pendingDropped += 1
          const title = decryptTitle(
            TEST_TITLE_KEY,
            { hostRef, userId, chatId: parsedEvent.chatId },
            { ciphertext: row.titleCt, nonce: row.titleNonce, keyVersion: row.titleKeyVersion }
          )
          expect(title).toBe(parsedEvent.title)
          expect(await db.host(hostRef)).toMatchObject({
            currentDbId: parsed.batch.dbId,
            currentEpochSeq: parsed.batch.epochSeqNumber,
          })
        }
      ),
      { numRuns: 500, seed: 3861 }
    )
    // The generator must actually reach the write path, not only rejections.
    expect(accepted).toBeGreaterThan(50)
    expect(pendingStored).toBeGreaterThan(5)
    expect(pendingDropped).toBeGreaterThan(5)
  }, 120_000)

  it('rejects in the validator what the DDL rejects at the timestamp and integer limits', async () => {
    const base = {
      userId,
      chatId: 'limit',
      startedAtMs: 0,
      lastActivityAtMs: 0,
      turnCount: 0,
      messageCount: 0,
      pendingApproval: false,
    }
    function batchOf(session: Record<string, unknown>) {
      const hostRef = nextHost()
      const event = serializeCatalogEvent({
        kind: 'upsert',
        version: 1,
        session: { ...base, hostRef, ...session } as never,
      })
      return { hostRef, raw: { hostEpoch: `${'A'.repeat(16)}.1`, events: [event] } }
    }
    function accepted(raw: unknown): boolean {
      return parseIngestBatch(raw).ok
    }
    // The DDL is the oracle: a parsed batch is forced past the validator with
    // one field moved over its limit, and the real write must fail.
    async function forcedWrite(overrides: Record<string, unknown>) {
      const { hostRef, raw } = batchOf({})
      const parsed = parseIngestBatch(raw)
      if (!parsed.ok) throw new Error('base batch must be valid')
      const batch: ParsedIngestBatch = {
        ...parsed.batch,
        events: [{ ...parsed.batch.events[0], ...overrides }],
      }
      return ingestSessionCatalogBatch(hostRef, batch, {
        pool: db.runtime,
        titleCrypto: TEST_TITLE_KEY,
      })
    }

    expect(accepted(batchOf({ startedAtMs: MIN_MS }).raw)).toBe(true)
    expect(accepted(batchOf({ startedAtMs: MIN_MS - 1 }).raw)).toBe(false)
    await expect(forcedWrite({ startedAtMs: MIN_MS })).resolves.toMatchObject({
      kind: 'processed',
    })
    await expect(forcedWrite({ startedAtMs: MIN_MS - 1 })).rejects.toMatchObject({
      code: '22008',
    })

    expect(accepted(batchOf({ turnCount: MAX_INT32 }).raw)).toBe(true)
    expect(accepted(batchOf({ turnCount: MAX_INT32 + 1 }).raw)).toBe(false)
    await expect(forcedWrite({ turnCount: MAX_INT32 + 1 })).rejects.toMatchObject({
      code: '22003',
    })

    expect(accepted(batchOf({ chatId: 'x'.repeat(257) }).raw)).toBe(false)
    await expect(forcedWrite({ chatId: 'x'.repeat(257) })).rejects.toMatchObject({
      code: '23514',
    })

    // state 1..64 and activeTaskId 1..256 in code points: emoji make UTF-8
    // bytes and UTF-16 units differ from the count both sides must agree on.
    for (const [field, max] of [
      ['state', 64],
      ['activeTaskId', 256],
    ] as const) {
      for (const unit of ['x', EMOJI]) {
        for (const length of [1, max]) {
          const value = unit.repeat(length)
          expect(accepted(batchOf({ [field]: value }).raw), `${field} ${length}`).toBe(true)
          await expect(forcedWrite({ [field]: value })).resolves.toMatchObject({
            kind: 'processed',
          })
        }
        const over = unit.repeat(max + 1)
        expect(accepted(batchOf({ [field]: over }).raw), `${field} ${max + 1}`).toBe(false)
        await expect(forcedWrite({ [field]: over })).rejects.toMatchObject({ code: '23514' })
      }
      expect(accepted(batchOf({ [field]: '' }).raw), `${field} empty`).toBe(false)
      await expect(forcedWrite({ [field]: '' })).rejects.toMatchObject({ code: '23514' })
    }

    // pendingConnect: the validator drops what the DDL refuses, so a forced
    // write of a dropped value must fail in the DDL, and the kept limits pass.
    const pair = (mcpServerName: unknown, requestId: unknown) => ({
      pendingApproval: true,
      pendingConnect: { mcpServerName, requestId },
    })
    for (const unit of ['x', EMOJI]) {
      await expect(forcedWrite(pair(unit.repeat(253), unit.repeat(256)))).resolves.toMatchObject({
        kind: 'processed',
      })
      await expect(forcedWrite(pair(unit.repeat(254), 'r'))).rejects.toMatchObject({
        code: '23514',
      })
      await expect(forcedWrite(pair('s', unit.repeat(257)))).rejects.toMatchObject({
        code: '23514',
      })
    }
    await expect(forcedWrite(pair('', 'r'))).rejects.toMatchObject({ code: '23514' })
    await expect(forcedWrite(pair('s', ''))).rejects.toMatchObject({ code: '23514' })
    // Half a pair, or a pair without a pending approval, never reaches a row.
    await expect(forcedWrite(pair('s', null))).rejects.toMatchObject({ code: '23514' })
    await expect(forcedWrite(pair(null, 'r'))).rejects.toMatchObject({ code: '23514' })
    await expect(
      forcedWrite({
        pendingApproval: false,
        pendingConnect: { mcpServerName: 's', requestId: 'r' },
      })
    ).rejects.toMatchObject({ code: '23514' })
    for (const [server, request, approval] of [
      ['s', null, true],
      ['x'.repeat(254), 'r', true],
      ['s', 'r', false],
    ] as const) {
      const { raw } = batchOf({ pendingApproval: approval })
      ;(raw.events[0].fields as unknown as Record<string, unknown>).pendingConnect = {
        mcpServerName: server,
        requestId: request,
      }
      const parsed = parseIngestBatch(raw)
      expect(parsed.ok && parsed.batch.events[0].pendingConnect).toBe(null)
    }

    expect(accepted(batchOf({ chatId: 'a\u0000b' }).raw)).toBe(false)
    await expect(forcedWrite({ chatId: 'a\u0000b' })).rejects.toMatchObject({ code: '22021' })

    // The upper bound is the JS Date range, not the DDL: PostgreSQL still
    // accepts MAX_MS + 1, but the read path builds a Date from the column.
    expect(accepted(batchOf({ startedAtMs: MAX_MS }).raw)).toBe(true)
    expect(accepted(batchOf({ startedAtMs: MAX_MS + 1 }).raw)).toBe(false)
    expect(Number.isNaN(new Date(MAX_MS + 1).getTime())).toBe(true)
  })
})
