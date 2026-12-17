/**
 * Session catalog rebuilder scenarios. The host side is real (manager, SQLite
 * store, dispatcher, snapshot ops); the far side is the control-api rebuild
 * model over the ingest model, whose parsing and answers come from the shared
 * contract. Each test names the window/event it covers; assertions are on
 * what control-api ends up holding and on the phases it received.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  MAX_TITLE_BYTES,
  buildInvalidBatchError,
  buildRebuildNotActiveError,
  buildStaleEpochError,
  buildUnknownNonceError,
  parseHostEpoch,
} from '@clerum/session-catalog-contract'
import { createSessionTitleRedactor } from '../../core/safety/sessionTitleRedaction'
import type { CatalogMetaSnapshot, CatalogOutboxBatch, WorkerOp } from '../../db/worker/protocol'
import type { HostLifecycleState } from '../../lifecycle/statelessHeartbeat'
import { logger } from '../../logger'
import { catalogSyncHold } from '../drainGate'
import { sessionCatalogRebuildTotal, sessionCatalogRegressionTotal } from '../metrics'
import { SessionCatalogPublisher } from '../publisher'
import { SessionCatalogRebuilder, type SessionCatalogRebuilderOptions } from '../rebuilder'
import {
  type CatalogHarness,
  HOST,
  USER_A,
  USER_B,
  catalogHarness,
  connectApprovalFor,
  openChannelSession,
  openRpcSession,
  outboxRow,
} from './catalogTestHelpers'
import { ControlApiModel } from './controlApiModel'
import {
  ControlApiRebuildModel,
  type FakeRebuildNet,
  fakeRebuildNet,
  sentPhases,
} from './controlApiRebuildModel'
import { gatewayCatchAll403 } from './gatewayCatchAll'

const SECRET = { name: 'TITLE_FIXTURE_SECRET', value: 'fake-secret-value-for-titles' }
const NONCE_1 = '261202010101-aaaa0001'
const NONCE_2 = '261202010102-bbbb0002'
const HOLD_MS = 900_000
const OTHER_HOST = 'agent-beta'

interface Rig {
  h: CatalogHarness
  model: ControlApiRebuildModel
  net: FakeRebuildNet
  rebuilder: SessionCatalogRebuilder
  clock: { now: number }
  lifecycle: { state: HostLifecycleState }
  sleeps: number[]
  seq: () => Promise<number>
  dbId: () => Promise<string>
}

const rigs: Rig[] = []
const tempDirs: string[] = []

function newRebuilder(
  h: CatalogHarness,
  net: FakeRebuildNet,
  clock: { now: number },
  lifecycle: { state: HostLifecycleState },
  sleeps: number[],
  overrides: Partial<SessionCatalogRebuilderOptions> = {}
): SessionCatalogRebuilder {
  return new SessionCatalogRebuilder({
    hostRef: HOST,
    gatewayBaseUrl: 'https://gateway.example',
    runOp: op => h.handle.persistQueue.enqueueSync(op),
    getAccessToken: () => 'runtime-access',
    redactTitle: createSessionTitleRedactor(() => [SECRET]),
    getLifecycleState: () => lifecycle.state,
    holdMs: HOLD_MS,
    fetchImpl: net.fetch,
    now: () => clock.now,
    // Retries advance the clock instead of waiting.
    sleep: async ms => {
      sleeps.push(ms)
      clock.now += ms
    },
    ...overrides,
  })
}

function rig(overrides: Partial<SessionCatalogRebuilderOptions> = {}, h = catalogHarness()): Rig {
  const model = new ControlApiRebuildModel(new ControlApiModel(HOST))
  const net = fakeRebuildNet(model)
  const clock = { now: 5_000_000 }
  const lifecycle: { state: HostLifecycleState } = { state: 'active' }
  const sleeps: number[] = []
  const rebuilder = newRebuilder(h, net, clock, lifecycle, sleeps, overrides)
  const meta = () =>
    h.handle.persistQueue.enqueueSync<CatalogMetaSnapshot>({ kind: 'catalog_meta_read' })
  const parsed = async () => {
    const result = parseHostEpoch((await meta()).hostEpoch)
    if (!result.ok) throw new Error('invalid epoch')
    return result
  }
  const r: Rig = {
    h,
    model,
    net,
    rebuilder,
    clock,
    lifecycle,
    sleeps,
    seq: async () => (await parsed()).epochSeqNumber,
    dbId: async () => (await parsed()).dbId,
  }
  rigs.push(r)
  return r
}

afterEach(async () => {
  for (const r of rigs.splice(0)) {
    await r.rebuilder.stop({ timeoutMs: 1_000 })
    await r.h.shutdown()
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** The chats of this host's rpc sessions, straight from `sessions`. */
function rpcChats(h: CatalogHarness, userId: string): string[] {
  return (
    h.db
      .prepare(
        `SELECT thread_id FROM sessions
          WHERE channel_type = 'rpc' AND channel_id = ? AND user_id = ? ORDER BY thread_id`
      )
      .all(HOST, userId) as Array<{ thread_id: string }>
  ).map(row => row.thread_id)
}

function catalogChats(r: Rig, userId: string): string[] {
  return [...r.model.ingest.rows.values()]
    .filter(row => !row.deleted && row.event.userId === userId)
    .map(row => row.event.chatId)
    .sort()
}

function modelRow(r: Rig, userId: string, chatId: string) {
  return r.model.ingest.rows.get(`${userId}:${chatId}`)
}

/** Yields to the event loop until `cond` holds (bounded). */
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 5_000; i += 1) {
    if (cond()) return
    await new Promise(resolve => setImmediate(resolve))
  }
  throw new Error('condition not reached')
}

function rowsPhases(r: Rig) {
  return sentPhases(r.net).filter(p => p.phase === 'rows') as Array<{
    pageSeq: number
    attempt: number
    rows: Array<{ version: number; fields: Record<string, unknown> }>
  }>
}

describe('SessionCatalogRebuilder', () => {
  it('V3: a registered nonce runs start → rows → end and the catalog equals the rpc sessions of the host', async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-1')
    await openRpcSession(r.h, USER_A, 'chat-2')
    await openRpcSession(r.h, USER_B, 'chat-3')
    await openChannelSession(r.h, USER_A, 'slack', 'C1', 'T1')
    const seqBefore = await r.seq()
    r.model.register(NONCE_1)

    await r.rebuilder.pollNow()

    expect(r.rebuilder.getLastOutcome()).toEqual({ nonce: NONCE_1, outcome: 'completed' })
    expect(r.model.get(NONCE_1)).toMatchObject({ status: 'completed', attempt: 1, rowCount: 3 })
    expect(catalogChats(r, USER_A)).toEqual(rpcChats(r.h, USER_A))
    expect(catalogChats(r, USER_B)).toEqual(rpcChats(r.h, USER_B))
    expect(sentPhases(r.net).map(p => p.phase)).toEqual(['start', 'rows', 'end'])
    expect(sentPhases(r.net).at(-1)).toMatchObject({ phase: 'end', pageCount: 1 })
    // The start rotated the epoch, and control-api adopted it.
    expect(await r.seq()).toBe(seqBefore + 1)
    expect(r.model.currentEpoch()).toBe(`${await r.dbId()}.${seqBefore + 1}`)
    expect(r.model.ingest.needsRebuild).toBe(false)
    expect(r.rebuilder.wantsHold(r.clock.now)).toBe(false)
  })

  it('V3: zero rpc sessions end with pageCount 0 and no rows phase', async () => {
    const r = rig()
    await openChannelSession(r.h, USER_A, 'slack', 'C1', 'T1')
    r.model.register(NONCE_1)
    await r.rebuilder.pollNow()
    expect(sentPhases(r.net).map(p => p.phase)).toEqual(['start', 'end'])
    expect(sentPhases(r.net).at(-1)).toMatchObject({ pageCount: 0 })
    expect(r.model.get(NONCE_1)).toMatchObject({ status: 'completed', rowCount: 0 })
  })

  it('V3: a state.db whose rpc sessions predate the outbox (no version ever assigned) rebuilds them all', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'catalog-legacy-'))
    tempDirs.push(dir)
    const dbPath = path.join(dir, 'state.db')
    const before = catalogHarness({ dbPath })
    await openRpcSession(before, USER_A, 'chat-legacy-1')
    await openRpcSession(before, USER_A, 'chat-legacy-2')
    await before.shutdown()
    // Roll the file back to before migration 022; reopening runs the real migration.
    const raw = new Database(dbPath)
    raw.exec(`DROP TABLE session_catalog_outbox; DROP TABLE catalog_meta;`)
    raw.prepare(`DELETE FROM migrations_meta WHERE name = '022-session-catalog-outbox'`).run()
    raw.close()
    expect(existsSync(dbPath)).toBe(true)

    const r = rig({}, catalogHarness({ dbPath }))
    const meta = await r.h.handle.persistQueue.enqueueSync<CatalogMetaSnapshot>({
      kind: 'catalog_meta_read',
    })
    expect(meta).toMatchObject({ watermark: 0, pending: 0 })
    r.model.register(NONCE_1)

    await r.rebuilder.pollNow()

    expect(r.model.get(NONCE_1)).toMatchObject({ status: 'completed', rowCount: 2 })
    expect(catalogChats(r, USER_A)).toEqual(['chat-legacy-1', 'chat-legacy-2'])
    // Every later live event lands above the snapshot rows.
    const pageVersion = rowsPhases(r)[0]!.rows[0]!.version
    await openRpcSession(r.h, USER_A, 'chat-after')
    const after = await r.h.handle.persistQueue.enqueueSync<CatalogMetaSnapshot>({
      kind: 'catalog_meta_read',
    })
    expect(after.watermark).toBeGreaterThan(pageVersion)
  })

  it('S-H7/H8: each row carries the watermark of its own page; a live change between pages wins in any order', async () => {
    const r = rig()
    // 200 sessions of USER_B fill the first page; USER_A sorts after them.
    for (let i = 0; i < 200; i += 1) await openRpcSession(r.h, USER_B, `chat-b-${i}`)
    const later = await openRpcSession(r.h, USER_A, 'chat-a-late')
    r.model.register(NONCE_1)
    let changed = false
    r.net.beforeRespond = async (method, body) => {
      if (changed || method !== 'POST' || !body?.includes('"phase":"rows"')) return
      changed = true
      // Between the first and second page read: a live turn on a session of page 2.
      r.h.manager.setTitle(later.conv, 'renamed between pages')
      await r.h.handle.persistQueue.drain()
    }

    await r.rebuilder.pollNow()

    const pages = rowsPhases(r)
    expect(pages.map(p => p.pageSeq)).toEqual([0, 1])
    const [first, second] = pages
    expect(new Set(first!.rows.map(row => row.version)).size).toBe(1)
    expect(second!.rows[0]!.version).toBeGreaterThan(first!.rows[0]!.version)
    expect(second!.rows[0]!.fields.title).toBe('renamed between pages')

    // The live event of the rename (same version as page 2's read) lands after
    // the snapshot and changes nothing; the catalog keeps the newest state.
    const publisher = new SessionCatalogPublisher({
      hostRef: HOST,
      gatewayBaseUrl: 'https://gateway.example',
      runOp: op => r.h.handle.persistQueue.enqueueSync(op),
      getAccessToken: () => 'runtime-access',
      redactTitle: title => title,
      fetchImpl: r.net.publish,
      getSnapshotPageWatermarks: () => r.rebuilder,
    })
    for (let i = 0; i < 5; i += 1) await publisher.flushNow({ timeoutMs: 10_000 })
    await publisher.stop()
    expect(modelRow(r, USER_A, 'chat-a-late')?.event.title).toBe('renamed between pages')
    expect(catalogChats(r, USER_B)).toHaveLength(200)
  })

  it('S-H7/H8: a live change made after a page was read and published before control-api processes that page wins too', async () => {
    const r = rig()
    // 200 sessions of USER_B fill the first page; USER_A sorts after them.
    for (let i = 0; i < 200; i += 1) await openRpcSession(r.h, USER_B, `chat-b-${i}`)
    const later = await openRpcSession(r.h, USER_A, 'chat-a-late')
    r.model.register(NONCE_1)
    const publisher = new SessionCatalogPublisher({
      hostRef: HOST,
      gatewayBaseUrl: 'https://gateway.example',
      runOp: op => r.h.handle.persistQueue.enqueueSync(op),
      getAccessToken: () => 'runtime-access',
      redactTitle: title => title,
      fetchImpl: r.net.publish,
      getSnapshotPageWatermarks: () => r.rebuilder,
    })
    let changed = false
    r.net.beforeAnswer = async (method, body) => {
      if (changed || method !== 'POST' || !body?.includes('"phase":"rows"')) return
      if ((JSON.parse(body) as { pageSeq: number }).pageSeq !== 1) return
      changed = true
      // Page 2 is already read with the old title; its rename reaches
      // control-api as a live event before the page itself does.
      r.h.manager.setTitle(later.conv, 'renamed after the read')
      await r.h.handle.persistQueue.drain()
      for (let i = 0; i < 3; i += 1) await publisher.flushNow({ timeoutMs: 10_000 })
    }

    await r.rebuilder.pollNow()
    await publisher.stop()

    expect(changed).toBe(true)
    expect(r.model.get(NONCE_1)).toMatchObject({ status: 'completed' })
    const second = rowsPhases(r)[1]!
    expect(second.rows[0]!.fields.title).toBeUndefined()
    expect(modelRow(r, USER_A, 'chat-a-late')).toMatchObject({
      deleted: false,
      event: { title: 'renamed after the read' },
    })
    expect(catalogChats(r, USER_B)).toHaveLength(200)
  })

  /**
   * H45 rig: a publisher over the same store and catalog whose batch is read
   * while page 0 is answered, and whose POST reaches control-api only after
   * page 1 (read after a live write, one version above the batch) was
   * applied. `answer` holds the publisher's response back until released.
   */
  async function pageReadAfterBatch(r: Rig) {
    for (let i = 0; i < 200; i += 1) await openRpcSession(r.h, USER_B, `chat-b-${i}`)
    const later = await openRpcSession(r.h, USER_A, 'chat-a-late')
    let batch: CatalogOutboxBatch | null = null
    let reachControlApi!: () => void
    const reached = new Promise<void>(resolve => (reachControlApi = resolve))
    let answer!: () => void
    const answered = new Promise<void>(resolve => (answer = resolve))
    let processed = false
    let posted = false
    const publisher = new SessionCatalogPublisher({
      hostRef: HOST,
      gatewayBaseUrl: 'https://gateway.example',
      runOp: async <T>(op: Parameters<typeof r.h.handle.persistQueue.enqueueSync>[0]) => {
        const result = await r.h.handle.persistQueue.enqueueSync<T>(op)
        if (op.kind === 'catalog_outbox_batch' && batch === null) {
          batch = result as unknown as CatalogOutboxBatch
        }
        return result
      },
      getAccessToken: () => 'runtime-access',
      redactTitle: title => title,
      fetchImpl: async (url, init) => {
        posted = true
        await reached
        const response = await r.net.publish(url, init)
        processed = true
        await answered
        return response
      },
      getSnapshotPageWatermarks: () => r.rebuilder,
    })
    let rowsSeen = 0
    let flush: Promise<void> | null = null
    r.net.beforeRespond = async (method, body) => {
      if (method !== 'POST' || !body?.includes('"phase":"rows"')) return
      rowsSeen += 1
      if (rowsSeen === 1) {
        flush = publisher.flushNow({ timeoutMs: 60_000 })
        await until(() => posted)
        r.h.manager.setTitle(later.conv, 'live between batch and page')
        await r.h.handle.persistQueue.drain()
      } else if (rowsSeen === 2) {
        reachControlApi()
        await until(() => processed)
      }
    }
    return {
      publisher,
      batchWatermark: () => batch!.watermark,
      /** Rows of the batch still in the outbox under the version it sent. */
      unacked: () =>
        batch!.rows.filter(row => {
          const stored = outboxRow(r.h.db, row.sessionId)
          return stored !== undefined && stored.version === row.version
        }).length,
      answer: async () => {
        answer()
        await flush
      },
    }
  }

  async function regressionsApplied(): Promise<number> {
    const values = (await sessionCatalogRegressionTotal.get()).values
    return values.find(v => v.labels.signal === 'applied')?.value ?? 0
  }

  it('S-H13h: a rebuild page read after a batch raises what control-api reports; the batch is acked, no epoch jump', async () => {
    const r = rig()
    const rigPub = await pageReadAfterBatch(r)
    r.model.register(NONCE_1)
    const regressionsBefore = await regressionsApplied()

    await r.rebuilder.pollNow()
    const seqAfterRebuild = await r.seq()
    await rigPub.answer()
    await rigPub.publisher.stop()

    expect(r.model.get(NONCE_1)).toMatchObject({ status: 'completed' })
    // The page control-api applied is above the batch the publisher read.
    const pageVersion = rowsPhases(r)[1]!.rows[0]!.version
    expect(pageVersion).toBeGreaterThan(rigPub.batchWatermark())
    expect(await regressionsApplied()).toBe(regressionsBefore)
    expect(await r.seq()).toBe(seqAfterRebuild)
    expect(r.model.ingest.needsRebuild).toBe(false)
    expect(rigPub.unacked()).toBe(0)
  })

  it('S-H13h (H47): the epoch rotates locally between the page and the 200; the old epoch still bounds the batch', async () => {
    const r = rig()
    const rigPub = await pageReadAfterBatch(r)
    r.model.register(NONCE_1)
    const regressionsBefore = await regressionsApplied()

    await r.rebuilder.pollNow()
    const seqOfBatch = await r.seq()
    // A newer nonce supersedes it: the next run rotates the local epoch while
    // the batch's 200 is still on its way back.
    r.net.beforeRespond = undefined
    r.model.register(NONCE_2)
    await r.rebuilder.pollNow()
    expect(r.model.get(NONCE_2)).toMatchObject({ status: 'completed' })
    expect(await r.seq()).toBe(seqOfBatch + 1)
    await rigPub.answer()
    await rigPub.publisher.stop()

    expect(await regressionsApplied()).toBe(regressionsBefore)
    expect(await r.seq()).toBe(seqOfBatch + 1)
    expect(rigPub.unacked()).toBe(0)
  })

  it("a poll answered by the gateway's catch-all 403 (no rebuild route yet) is an absent endpoint: one warning, no run", async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-old-gateway')
    r.model.register(NONCE_1)
    const warns = vi.spyOn(logger, 'warn')
    try {
      r.net.responders.push(gatewayCatchAll403, gatewayCatchAll403)
      await r.rebuilder.pollNow()
      await r.rebuilder.pollNow()
      const codes = warns.mock.calls.map(([fields]) => (fields as { code?: string }).code)
      expect(codes.filter(code => code === 'catalog_rebuild_endpoint_absent')).toHaveLength(1)
      expect(codes).not.toContain('catalog_rebuild_poll_status')
    } finally {
      warns.mockRestore()
    }
    expect(sentPhases(r.net)).toEqual([])
    expect(r.rebuilder.wantsHold(r.clock.now)).toBe(false)
  })

  it('S-H21b: a whole page of rows that cannot leave the host does not cut the walk', async () => {
    const r = rig()
    // Bound to another host: never sent. USER_B sorts first, so page 1 is all of them.
    for (let i = 0; i < 200; i += 1) await openRpcSession(r.h, USER_B, `chat-x-${i}`, OTHER_HOST)
    await openRpcSession(r.h, USER_A, 'chat-valid-1')
    await openRpcSession(r.h, USER_A, 'chat-valid-2')
    r.model.register(NONCE_1)

    await r.rebuilder.pollNow()

    expect(r.model.get(NONCE_1)).toMatchObject({ status: 'completed', rowCount: 2 })
    expect(catalogChats(r, USER_A)).toEqual(['chat-valid-1', 'chat-valid-2'])
    // Page 0 went out empty: pageSeq does not skip.
    expect(rowsPhases(r).map(p => [p.pageSeq, p.rows.length])).toEqual([
      [0, 0],
      [1, 2],
    ])
    expect(JSON.stringify(sentPhases(r.net))).not.toContain(OTHER_HOST)
  })

  it('S-H21: an oversized title after redaction travels absent and a deleted user is dropped; the rebuild completes', async () => {
    const r = rig()
    const ok = await openRpcSession(r.h, USER_A, 'chat-title-ok')
    r.h.manager.setTitle(ok.conv, `plan ${SECRET.value}`)
    const long = await openRpcSession(r.h, USER_A, 'chat-title-long')
    const filler = 'x'.repeat(MAX_TITLE_BYTES - SECRET.value.length - 1)
    r.h.manager.setTitle(long.conv, `${filler} ${SECRET.value}`)
    await openRpcSession(r.h, USER_B, 'chat-of-deleted-user')
    await r.h.handle.persistQueue.drain()
    r.model.deletedUsers.add(USER_B)
    r.model.register(NONCE_1)

    await r.rebuilder.pollNow()

    expect(r.model.get(NONCE_1)).toMatchObject({ status: 'completed', rowCount: 2 })
    expect(modelRow(r, USER_A, 'chat-title-ok')?.event.title).toBe(`plan [REDACTED:${SECRET.name}]`)
    expect(modelRow(r, USER_A, 'chat-title-long')?.event.title).toBeNull()
    expect(modelRow(r, USER_B, 'chat-of-deleted-user')).toBeUndefined()
    expect(JSON.stringify(sentPhases(r.net))).not.toContain(SECRET.value)
  })

  it('S-H23 (rows): a pendingConnect the contract drops is removed from the row, which keeps its title', async () => {
    const r = rig()
    const { conv } = await openRpcSession(r.h, USER_A, 'chat-bad-connect')
    r.h.manager.setTitle(conv, `plan ${SECRET.value}`)
    await r.h.manager.startTurn(conv, 'do it', 'task-1')
    // Within the SQL length bounds, but a format character the contract rejects.
    await r.h.manager.suspendForApproval(conv, connectApprovalFor('git\u200bhub'))
    const ok = await openRpcSession(r.h, USER_A, 'chat-good-connect')
    await r.h.manager.startTurn(ok.conv, 'do it', 'task-2')
    const good = connectApprovalFor('github')
    await r.h.manager.suspendForApproval(ok.conv, good)
    await r.h.handle.persistQueue.drain()
    r.model.register(NONCE_1)

    await r.rebuilder.pollNow()

    expect(r.model.get(NONCE_1)).toMatchObject({ status: 'completed', rowCount: 2 })
    expect(modelRow(r, USER_A, 'chat-bad-connect')?.event).toMatchObject({
      title: `plan [REDACTED:${SECRET.name}]`,
      pendingApproval: true,
      pendingConnect: null,
    })
    expect(modelRow(r, USER_A, 'chat-good-connect')?.event.pendingConnect).toEqual({
      mcpServerName: 'github',
      requestId: good.request_id,
    })
    const sentRows = rowsPhases(r).flatMap(p => p.rows)
    expect(sentRows.filter(row => 'pendingConnect' in row.fields)).toHaveLength(1)
  })

  it('page split by bytes: every body fits, pageSeq is contiguous, and a retried chunk is resent byte for byte', async () => {
    const r = rig({ maxBodyBytes: 2_000 })
    for (let i = 0; i < 12; i += 1) await openRpcSession(r.h, USER_A, `chat-split-${i}`)
    r.model.register(NONCE_1)
    let failedOnce = false
    r.net.responders.push(
      () => undefined,
      () => undefined,
      () => undefined
    )
    r.net.responders.push(() => {
      failedOnce = true
      return { status: 503, body: {} }
    })

    await r.rebuilder.pollNow()

    expect(failedOnce).toBe(true)
    const rows = r.net.requests.filter(q => q.body?.includes('"phase":"rows"'))
    for (const q of rows) expect(Buffer.byteLength(q.body!, 'utf8')).toBeLessThanOrEqual(2_000)
    const seqs = rowsPhases(r).map(p => p.pageSeq)
    expect(new Set(seqs).size).toBeGreaterThan(1)
    // The 503 retry resent the same body.
    const failedIndex = r.net.requests.findIndex(q => q.status === 503)
    expect(r.net.requests[failedIndex + 1]!.body).toBe(r.net.requests[failedIndex]!.body)
    const pageCount = sentPhases(r.net).at(-1)!.pageCount as number
    expect(pageCount).toBe(Math.max(...seqs) + 1)
    expect(r.model.get(NONCE_1)).toMatchObject({ status: 'completed', rowCount: 12 })
  })

  it('S-H11b: a page whose POST applied but answered 503 is resent with the same pageSeq and not counted twice', async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-11b')
    r.model.register(NONCE_1)
    r.net.responders.push(
      () => undefined,
      () => undefined,
      (_method, body) => {
        r.model.phase(body!)
        return { status: 503, body: {} }
      }
    )

    await r.rebuilder.pollNow()

    const pages = rowsPhases(r)
    expect(pages).toHaveLength(2)
    expect(pages[0]).toEqual(pages[1])
    expect(r.model.get(NONCE_1)).toMatchObject({ status: 'completed', rowCount: 1 })
    expect(sentPhases(r.net).at(-1)).toMatchObject({ phase: 'end', pageCount: 1 })
  })

  it('a 5xx on start retries the same pair without rotating again (idempotent attempt)', async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-start-retry')
    r.model.register(NONCE_1)
    r.net.responders.push(
      () => undefined,
      (_method, body) => {
        r.model.phase(body!)
        return 'network'
      }
    )
    const seqBefore = await r.seq()

    await r.rebuilder.pollNow()

    const starts = sentPhases(r.net).filter(p => p.phase === 'start')
    expect(starts).toHaveLength(2)
    expect(starts[0]).toEqual(starts[1])
    expect(await r.seq()).toBe(seqBefore + 1)
    expect(r.model.get(NONCE_1)).toMatchObject({ status: 'completed', attempt: 1 })
  })

  it('S-H10: a second nonce cancels the run in flight; the old nonce sends nothing more', async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-10')
    r.model.register(NONCE_1)
    let release!: () => void
    const held = new Promise<void>(resolve => {
      release = resolve
    })
    let holding = true
    r.net.beforeRespond = async (method, body) => {
      if (holding && method === 'POST' && body?.includes('"phase":"rows"')) {
        holding = false
        await held
      }
    }
    const first = r.rebuilder.pollNow()
    await vi_waitFor(() => !holding)

    r.model.register(NONCE_2)
    await r.rebuilder.pollNow()
    release()
    await first

    expect(r.model.get(NONCE_1)?.status).toBe('superseded')
    expect(r.model.get(NONCE_2)).toMatchObject({ status: 'completed', rowCount: 1 })
    const phases = sentPhases(r.net)
    const firstOfN2 = phases.findIndex(p => p.nonce === NONCE_2)
    expect(phases.slice(firstOfN2).every(p => p.nonce === NONCE_2)).toBe(true)
    expect(phases.filter(p => p.nonce === NONCE_1).map(p => p.phase)).toEqual(['start', 'rows'])
  })

  it('a poll that returns the nonce already running leaves the run alone (one start, attempt 1)', async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-same-nonce')
    r.model.register(NONCE_1)
    let release!: () => void
    const held = new Promise<void>(resolve => {
      release = resolve
    })
    let holding = true
    r.net.beforeRespond = async (method, body) => {
      if (holding && method === 'POST' && body?.includes('"phase":"rows"')) {
        holding = false
        await held
      }
    }
    const first = r.rebuilder.pollNow()
    await vi_waitFor(() => !holding)

    const second = r.rebuilder.pollNow()
    await vi_waitFor(() => r.net.requests.filter(q => q.method === 'GET').length === 2)
    release()
    await Promise.all([first, second])

    expect(sentPhases(r.net).filter(p => p.phase === 'start')).toHaveLength(1)
    expect(r.model.get(NONCE_1)).toMatchObject({ status: 'completed', attempt: 1, rowCount: 1 })
  })

  it('a row that cannot fit the body cap even alone is left out; the rest of its page is sent', async () => {
    const r = rig({ maxBodyBytes: 800 })
    const big = await openRpcSession(r.h, USER_A, 'chat-big')
    r.h.manager.setTitle(big.conv, 'x'.repeat(MAX_TITLE_BYTES - 2))
    await openRpcSession(r.h, USER_A, 'chat-small')
    await r.h.handle.persistQueue.drain()
    r.model.register(NONCE_1)

    await r.rebuilder.pollNow()

    for (const q of r.net.requests.filter(q => q.body?.includes('"phase":"rows"'))) {
      expect(Buffer.byteLength(q.body!, 'utf8')).toBeLessThanOrEqual(800)
    }
    expect(catalogChats(r, USER_A)).toEqual(['chat-small'])
    expect(r.model.get(NONCE_1)).toMatchObject({ status: 'completed', rowCount: 1 })
  })

  it('S-H11: a pod restart mid-run starts again with a rotated epoch and attempt 2; the old attempt is refused', async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-11')
    r.model.register(NONCE_1)
    let lateRows: string | undefined
    r.net.responders.push(
      () => undefined,
      () => undefined,
      (_method, body) => {
        // The pod dies with this page in flight: it never reaches control-api.
        lateRows = body
        void r.rebuilder.stop({ timeoutMs: 0 })
        return 'network'
      }
    )
    await r.rebuilder.pollNow()
    expect(r.model.get(NONCE_1)).toMatchObject({ status: 'running', attempt: 1 })
    const seqAfterFirst = await r.seq()

    const restarted = newRebuilder(r.h, r.net, r.clock, r.lifecycle, r.sleeps)
    await restarted.pollNow()
    await restarted.stop()

    expect(r.model.get(NONCE_1)).toMatchObject({ status: 'completed', attempt: 2, rowCount: 1 })
    expect(await r.seq()).toBe(seqAfterFirst + 1)
    // The late page of attempt 1 is not active any more.
    const late = r.model.phase(lateRows!)
    expect(late.status).toBe(409)
    expect(late.body).toMatchObject({ error: 'rebuild_not_active' })
  })

  it('S-H13g: the start rotates above the seq control-api showed, not just local + 1', async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-13g')
    const dbId = await r.dbId()
    // control-api confirmed seq k + 1 = 2 that this state.db lost (local is 1).
    r.model.ingest.adopt(dbId, 2)
    r.model.register(NONCE_1)

    await r.rebuilder.pollNow()

    const start = sentPhases(r.net).find(p => p.phase === 'start')!
    expect(start.hostEpoch).toBe(`${dbId}.3`)
    expect(r.model.get(NONCE_1)).toMatchObject({ status: 'completed' })
  })

  it('S11: a current epoch of another database does not move the rotation', async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-other-db')
    r.model.ingest.adopt('otherdatabaseid0000000000000000', 40)
    r.model.register(NONCE_1)
    await r.rebuilder.pollNow()
    const start = sentPhases(r.net).find(p => p.phase === 'start')!
    expect(start.hostEpoch).toBe(`${await r.dbId()}.2`)
    expect(r.model.get(NONCE_1)).toMatchObject({ status: 'completed' })
  })

  it('S-H13b (C6): a stale epoch on start aborts; the next poll rotates above the new seq', async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-stale')
    const dbId = await r.dbId()
    r.model.register(NONCE_1)
    // Between the poll and the start, another start moved control-api to seq 9.
    r.net.responders.push(
      () => undefined,
      () => {
        r.model.ingest.adopt(dbId, 9)
        return undefined
      }
    )
    await r.rebuilder.pollNow()
    expect(r.rebuilder.getLastOutcome()?.outcome).toBe('aborted')
    expect(r.model.get(NONCE_1)?.status).toBe('pending')

    await r.rebuilder.pollNow()
    const starts = sentPhases(r.net).filter(p => p.phase === 'start')
    expect(starts.at(-1)!.hostEpoch).toBe(`${dbId}.10`)
    expect(r.model.get(NONCE_1)).toMatchObject({ status: 'completed' })
  })

  it('S-H20: no start while the heartbeat is draining or drained; the nonce runs once active again', async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-20')
    const seqBefore = await r.seq()
    r.model.register(NONCE_1)
    for (const state of ['draining', 'drained'] as const) {
      r.lifecycle.state = state
      await r.rebuilder.pollNow()
      expect(r.rebuilder.getLastOutcome()).toEqual({ nonce: NONCE_1, outcome: 'not_active' })
    }
    expect(sentPhases(r.net)).toEqual([])
    expect(r.net.requests.filter(q => q.method === 'GET')).toHaveLength(2)
    expect(await r.seq()).toBe(seqBefore)
    expect(r.rebuilder.wantsHold(r.clock.now)).toBe(false)

    r.lifecycle.state = 'active'
    await r.rebuilder.pollNow()
    expect(r.model.get(NONCE_1)).toMatchObject({ status: 'completed' })
  })

  it('S-H20b: a drain during the epoch read of a cycle past the guard stops it before the rotation', async () => {
    const h = catalogHarness()
    let metaHeld = false
    let release!: () => void
    const released = new Promise<void>(resolve => (release = resolve))
    const r = rig(
      {
        runOp: async <T>(op: WorkerOp) => {
          if (op.kind === 'catalog_meta_read' && !metaHeld) {
            metaHeld = true
            await released
          }
          return h.handle.persistQueue.enqueueSync<T>(op)
        },
      },
      h
    )
    await openRpcSession(r.h, USER_A, 'chat-20b')
    const seqBefore = await r.seq()
    // control-api shows this database's epoch, so the cycle reads the local one.
    r.model.ingest.adopt(await r.dbId(), seqBefore)
    r.model.register(NONCE_1)

    const cycle = r.rebuilder.pollNow()
    await vi_waitFor(() => metaHeld)
    r.lifecycle.state = 'draining'
    release()
    await cycle

    expect(r.rebuilder.getLastOutcome()).toEqual({ nonce: NONCE_1, outcome: 'not_active' })
    expect(sentPhases(r.net).filter(p => p.phase === 'start')).toEqual([])
    expect(await r.seq()).toBe(seqBefore)
    expect(r.model.get(NONCE_1)?.status).toBe('pending')
    expect(r.rebuilder.wantsHold(r.clock.now)).toBe(false)
  })

  it('S-H48: a drain after the rotation does not abort: the start and its retry go out and the rebuild ends under the hold', async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-48')
    r.model.register(NONCE_1)
    const holds: boolean[] = []
    r.net.beforeRespond = method => {
      if (method === 'POST') holds.push(catalogSyncHold(null, r.rebuilder, r.clock.now))
    }
    // The drain arrives while the first start is in flight; that start fails
    // with a 5xx and is retried while draining.
    r.net.responders.push(
      () => undefined,
      () => {
        r.lifecycle.state = 'draining'
        return { status: 503, body: {} }
      }
    )

    await r.rebuilder.pollNow()

    const starts = sentPhases(r.net).filter(p => p.phase === 'start')
    expect(starts).toHaveLength(2)
    expect(starts[1]).toEqual(starts[0])
    expect(starts[0]!.hostEpoch).toBe(`${await r.dbId()}.${await r.seq()}`)
    expect(holds.length).toBeGreaterThan(2)
    expect(holds.every(hold => hold)).toBe(true)
    expect(r.rebuilder.getLastOutcome()).toEqual({ nonce: NONCE_1, outcome: 'completed' })
    expect(r.model.get(NONCE_1)).toMatchObject({ status: 'completed', attempt: 1 })
  })

  it('a 400/403/413 aborts and this process never starts the nonce again', async () => {
    for (const status of [400, 403, 413]) {
      const r = rig()
      await openRpcSession(r.h, USER_A, 'chat-rejected')
      r.model.register(NONCE_1)
      r.net.responders.push(
        () => undefined,
        () => ({ status, body: buildInvalidBatchError({ reason: 'fixture' }) })
      )
      await r.rebuilder.pollNow()
      expect(r.rebuilder.getLastOutcome()).toEqual({ nonce: NONCE_1, outcome: 'rejected' })
      await r.rebuilder.pollNow()
      expect(sentPhases(r.net)).toHaveLength(1)
      expect(r.net.requests.filter(q => q.method === 'GET')).toHaveLength(2)
    }
  })

  it('a rows rejection parses a row index past the ingest bound (rebuild page context)', async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-idx')
    r.model.register(NONCE_1)
    r.net.responders.push(
      () => undefined,
      () => undefined,
      () => ({
        status: 400,
        body: buildInvalidBatchError(
          { eventIndex: 150, reason: 'invalid_title' },
          { maxItems: 500 }
        ),
      })
    )
    await r.rebuilder.pollNow()
    expect(r.rebuilder.getLastOutcome()?.outcome).toBe('rejected')
  })

  it('S-H12: the drain hold lasts while the run is in flight and ends with it', async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-12')
    r.model.register(NONCE_1)
    const seen: boolean[] = []
    r.net.beforeRespond = method => {
      if (method === 'POST') seen.push(r.rebuilder.wantsHold(r.clock.now))
    }
    expect(r.rebuilder.wantsHold(r.clock.now)).toBe(false)
    await r.rebuilder.pollNow()
    expect(seen).toEqual([true, true, true])
    expect(r.rebuilder.wantsHold(r.clock.now)).toBe(false)
  })

  it('S-H22: abandoning after the hold does not reopen the window on the next start of the same nonce', async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-22')
    r.model.register(NONCE_1)
    // Rows keep failing until the hold runs out.
    r.net.responders.push(
      () => undefined,
      () => undefined
    )
    for (let i = 0; i < 40; i += 1) r.net.responders.push(() => ({ status: 503, body: {} }))
    await r.rebuilder.pollNow()
    expect(r.rebuilder.getLastOutcome()).toEqual({ nonce: NONCE_1, outcome: 'abandoned' })
    expect(r.rebuilder.wantsHold(r.clock.now)).toBe(false)
    // It retried with backoff until the hold ran out, not forever.
    expect(r.sleeps.length).toBeGreaterThan(5)

    // It gives up before the hold expires (the next wait would cross it);
    // once the window of the first start has passed, it stays closed.
    r.clock.now += 60_000
    r.net.responders.length = 0
    const seen: boolean[] = []
    r.net.beforeRespond = method => {
      if (method === 'POST') seen.push(r.rebuilder.wantsHold(r.clock.now))
    }
    await r.rebuilder.pollNow()
    expect(r.model.get(NONCE_1)).toMatchObject({ status: 'completed', attempt: 2 })
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every(hold => hold === false)).toBe(true)
  })

  it('a 204 poll cancels a run that is no longer active and releases the hold', async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-204')
    r.model.register(NONCE_1)
    let release!: () => void
    const held = new Promise<void>(resolve => {
      release = resolve
    })
    let holding = true
    r.net.beforeRespond = async (method, body) => {
      if (holding && method === 'POST' && body?.includes('"phase":"rows"')) {
        holding = false
        await held
      }
    }
    const first = r.rebuilder.pollNow()
    await vi_waitFor(() => !holding)
    expect(r.rebuilder.wantsHold(r.clock.now)).toBe(true)
    r.net.responders.push(() => ({ status: 204, body: undefined }))
    await r.rebuilder.pollNow()
    release()
    await first
    expect(r.rebuilder.getLastOutcome()).toEqual({ nonce: NONCE_1, outcome: 'cancelled' })
    expect(r.rebuilder.wantsHold(r.clock.now)).toBe(false)
    expect(sentPhases(r.net).filter(p => p.phase === 'end')).toEqual([])
  })
  it('C9: rebuild_total counts every phase answer by result and every run by how it ended', async () => {
    const counts = async () =>
      Object.fromEntries(
        (await sessionCatalogRebuildTotal.get()).values.map(v => [
          `${v.labels.phase}:${v.labels.result}`,
          v.value,
        ])
      )
    const delta = (before: Record<string, number>, after: Record<string, number>) =>
      Object.fromEntries(
        Object.entries(after)
          .map(([key, value]) => [key, value - (before[key] ?? 0)] as const)
          .filter(([, value]) => value !== 0)
      )

    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-metric')
    r.model.register(NONCE_1)
    // The poll, then a 503 on start (retried); the model answers the rest.
    r.net.responders.push(
      () => undefined,
      () => ({ status: 503, body: {} })
    )
    let before = await counts()
    await r.rebuilder.pollNow()
    expect(r.rebuilder.getLastOutcome()).toEqual({ nonce: NONCE_1, outcome: 'completed' })
    expect(delta(before, await counts())).toEqual({
      'start:retryable': 1,
      'start:accepted': 1,
      'rows:accepted': 1,
      'end:accepted': 1,
      'run:completed': 1,
    })

    const s = rig()
    await openRpcSession(s.h, USER_A, 'chat-metric-2')
    s.model.register(NONCE_2)
    s.net.responders.push(
      () => undefined,
      () => undefined,
      () => ({ status: 413, body: buildInvalidBatchError({ reason: 'body_too_large' }) })
    )
    before = await counts()
    await s.rebuilder.pollNow()
    expect(delta(before, await counts())).toEqual({
      'start:accepted': 1,
      'rows:rejected': 1,
      'run:rejected': 1,
    })

    // Each answer that stops a run without rejecting it, on the rows phase.
    const stops: Array<[string, { status: number; body: unknown }]> = [
      [
        'not_active',
        {
          status: 409,
          body: buildRebuildNotActiveError({ status: 'superseded', rebuildError: 'superseded' }),
        },
      ],
      ['stale_epoch', { status: 409, body: buildStaleEpochError(9) }],
      ['unknown_nonce', { status: 404, body: buildUnknownNonceError() }],
      ['unexpected_status', { status: 418, body: {} }],
    ]
    for (const [result, answer] of stops) {
      const t = rig()
      await openRpcSession(t.h, USER_A, `chat-metric-${result}`)
      t.model.register(NONCE_1)
      t.net.responders.push(
        () => undefined,
        () => undefined,
        () => answer
      )
      before = await counts()
      await t.rebuilder.pollNow()
      expect(delta(before, await counts()), result).toEqual({
        'start:accepted': 1,
        [`rows:${result}`]: 1,
        'run:aborted': 1,
      })
    }

    // Retries are counted while they are retried; the answer that outlasts the
    // hold is the run's abandon, not one more retry.
    const u = rig({ holdMs: 2_500 })
    await openRpcSession(u.h, USER_A, 'chat-metric-abandon')
    u.model.register(NONCE_1)
    u.net.responders.push(
      () => undefined,
      () => ({ status: 503, body: {} }),
      () => ({ status: 503, body: {} })
    )
    before = await counts()
    await u.rebuilder.pollNow()
    expect(u.rebuilder.getLastOutcome()).toEqual({ nonce: NONCE_1, outcome: 'abandoned' })
    expect(delta(before, await counts())).toEqual({
      'start:retryable': 1,
      'run:abandoned': 1,
    })
  })
})

async function vi_waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 1_000; i += 1) {
    if (condition()) return
    await new Promise(resolve => setImmediate(resolve))
  }
  throw new Error('condition not reached')
}
