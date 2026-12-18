/**
 * Worker ops of the session catalog: batch, ack, quarantine, meta read,
 * snapshot paging, epoch rotation and the regression jump. Rows come from the
 * real emission (catalogTestHelpers); epochs are checked with the contract's
 * own parser.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseHostEpoch, validateCatalogRow } from '@clerum/session-catalog-contract'
import { prepareStatements } from '../../db/statements'
import { MAX_CATALOG_EPOCH_SEQ } from '../../db/worker/dispatcher'
import type {
  CatalogMetaSnapshot,
  CatalogOutboxBatch,
  CatalogRebuildBegin,
  CatalogSnapshotPage,
} from '../../db/worker/protocol'
import { catalogRowFromSnapshot } from '../outboxEvent'
import {
  type CatalogHarness,
  USER_A,
  USER_B,
  catalogHarness,
  legacyEndedRpcSession,
  nextVersion,
  openChannelSession,
  openRpcSession,
  outboxCount,
  outboxRow,
  reopenAfterRestart,
} from './catalogTestHelpers'

function epochSeq(hostEpoch: string): number {
  const parsed = parseHostEpoch(hostEpoch)
  if (!parsed.ok) throw new Error(`invalid host epoch ${hostEpoch}`)
  return parsed.epochSeqNumber
}

function dbIdOf(hostEpoch: string): string {
  const parsed = parseHostEpoch(hostEpoch)
  if (!parsed.ok) throw new Error(`invalid host epoch ${hostEpoch}`)
  return parsed.dbId
}

describe('session catalog worker ops (C3)', () => {
  let h: CatalogHarness
  const run = <T>(op: Parameters<CatalogHarness['handle']['persistQueue']['enqueueSync']>[0]) =>
    h.handle.persistQueue.enqueueSync<T>(op)

  beforeEach(() => {
    h = catalogHarness()
  })

  afterEach(async () => {
    await h.shutdown()
  })

  it('catalog_meta_read: a fresh state.db has a parseable epoch with seq 1 and nothing pending', async () => {
    const meta = await run<CatalogMetaSnapshot>({ kind: 'catalog_meta_read' })
    expect(epochSeq(meta.hostEpoch)).toBe(1)
    expect(meta).toMatchObject({ watermark: 0, pending: 0, quarantined: 0 })
  })

  it('catalog_outbox_batch: ascending versions, bounded by limit and by the watermark of the same read', async () => {
    const sessions = []
    for (let i = 0; i < 4; i += 1) sessions.push(await openRpcSession(h, USER_A, `chat-${i}`))
    // Re-emitting the first moves it to the end of the version order.
    h.manager.setTitle(sessions[0].conv, 'moved')
    await h.handle.persistQueue.drainSessionKey(sessions[0].key)

    const batch = await run<CatalogOutboxBatch>({ kind: 'catalog_outbox_batch', limit: 3 })
    expect(batch.rows.map(r => r.sessionId)).toEqual(sessions.slice(1, 4).map(s => s.conv.id))
    const versions = batch.rows.map(r => r.version)
    expect(versions).toEqual([...versions].sort((a, b) => a - b))
    expect(batch.watermark).toBe(nextVersion(h.db) - 1)
    for (const v of versions) expect(v).toBeLessThanOrEqual(batch.watermark)
    expect(epochSeq(batch.hostEpoch)).toBe(1)
  })

  it('catalog_outbox_batch and catalog_snapshot_page reject limits outside their bounds', async () => {
    for (const limit of [0, 101, 1.5, -1]) {
      await expect(run({ kind: 'catalog_outbox_batch', limit })).rejects.toThrow(/limit/)
    }
    for (const limit of [0, 201]) {
      await expect(run({ kind: 'catalog_snapshot_page', limit })).rejects.toThrow(/limit/)
    }
  })

  it('catalog_outbox_ack: a row overwritten while the POST was in flight survives (S-H1 unit)', async () => {
    const a = await openRpcSession(h, USER_A, 'chat-ack-a')
    const b = await openRpcSession(h, USER_B, 'chat-ack-b')
    const batch = await run<CatalogOutboxBatch>({ kind: 'catalog_outbox_batch', limit: 100 })
    const sent = batch.rows.map(r => ({ sessionId: r.sessionId, version: r.version }))

    // E1 on `a` while the batch is in flight.
    h.manager.setTitle(a.conv, 'newer')
    await h.handle.persistQueue.drainSessionKey(a.key)
    const overwritten = outboxRow(h.db, a.conv.id)!

    const result = await run<{ deleted: number }>({ kind: 'catalog_outbox_ack', pairs: sent })
    expect(result.deleted).toBe(1)
    expect(outboxRow(h.db, b.conv.id)).toBeUndefined()
    expect(outboxRow(h.db, a.conv.id)).toEqual(overwritten)
    expect(overwritten.version).toBeGreaterThan(sent[0].version)
  })

  it('catalog_outbox_ack: rejects pairs that are not an array, and an empty list deletes nothing', async () => {
    await openRpcSession(h, USER_A, 'chat-ack-empty')
    await expect(run({ kind: 'catalog_outbox_ack', pairs: null as unknown as [] })).rejects.toThrow(
      /pairs must be an array/
    )
    expect(await run<{ deleted: number }>({ kind: 'catalog_outbox_ack', pairs: [] })).toEqual({
      deleted: 0,
    })
    expect(outboxCount(h.db)).toBe(1)
  })

  it('catalog_outbox_quarantine: only the matching version, excluded from batch and pending, cleared by a re-emission', async () => {
    const a = await openRpcSession(h, USER_A, 'chat-q')
    const v1 = outboxRow(h.db, a.conv.id)!.version

    expect(
      await run<{ quarantined: number }>({
        kind: 'catalog_outbox_quarantine',
        sessionId: a.conv.id,
        version: v1 + 1,
      })
    ).toEqual({ quarantined: 0 })
    expect(
      await run<{ quarantined: number }>({
        kind: 'catalog_outbox_quarantine',
        sessionId: a.conv.id,
        version: v1,
      })
    ).toEqual({ quarantined: 1 })

    const batch = await run<CatalogOutboxBatch>({ kind: 'catalog_outbox_batch', limit: 100 })
    expect(batch.rows).toEqual([])
    expect(await run<CatalogMetaSnapshot>({ kind: 'catalog_meta_read' })).toMatchObject({
      pending: 0,
      quarantined: 1,
    })

    h.manager.setTitle(a.conv, 'fixed')
    await h.handle.persistQueue.drainSessionKey(a.key)
    const after = await run<CatalogOutboxBatch>({ kind: 'catalog_outbox_batch', limit: 100 })
    expect(after.rows.map(r => r.sessionId)).toEqual([a.conv.id])
    expect(await run<CatalogMetaSnapshot>({ kind: 'catalog_meta_read' })).toMatchObject({
      pending: 1,
      quarantined: 0,
    })
  })

  it('catalog_snapshot_page: pages rpc sessions by raw id cursor and reads the watermark of each page', async () => {
    await openChannelSession(h, USER_A, 'slack', 'T01', 'C01')
    const ids: string[] = []
    for (let i = 0; i < 5; i += 1) ids.push((await openRpcSession(h, USER_A, `snap-${i}`)).conv.id)
    ids.sort()

    const seen: string[] = []
    let after: string | undefined
    for (let pages = 0; pages < 10; pages += 1) {
      const page = await run<CatalogSnapshotPage>({
        kind: 'catalog_snapshot_page',
        afterSessionId: after,
        limit: 2,
      })
      expect(page.watermark).toBe(nextVersion(h.db) - 1)
      for (const row of page.rows) {
        const valid = validateCatalogRow(catalogRowFromSnapshot(row.payload, page.watermark))
        expect(valid.ok).toBe(true)
        seen.push(row.sessionId)
      }
      expect(page.rawCount).toBe(page.rows.length)
      expect(page.lastSessionId).toBe(page.rows.at(-1)?.sessionId ?? null)
      if (page.rawCount < 2) break
      after = page.lastSessionId!
    }
    expect(seen).toEqual(ids)
  })

  it('catalog_snapshot_page: a legacy ended rpc row is left out, so its live sibling is the only row of the chat', async () => {
    // The active-key index skips ended rows, so the same chat reopens as a new
    // session next to the ended one. Both pages carry one watermark: two rows
    // for the chat would leave control-api to pick by its own row order.
    const ended = await legacyEndedRpcSession(h, USER_A, 'chat-pair')
    const live = await reopenAfterRestart(h, USER_A, 'chat-pair')
    expect(live.conv.id).not.toBe(ended.conv.id)
    // An ended row with no live sibling is not published either.
    await legacyEndedRpcSession(h, USER_B, 'chat-ended-alone')

    const page = await run<CatalogSnapshotPage>({ kind: 'catalog_snapshot_page', limit: 200 })
    const published = page.rows.map(row => {
      const { chatId, state } = JSON.parse(row.payload) as { chatId: string; state: string }
      return { sessionId: row.sessionId, chatId, state }
    })
    expect(published).toEqual([{ sessionId: live.conv.id, chatId: 'chat-pair', state: 'idle' }])
    expect(page.rawCount).toBe(1)
  })

  it('catalog_snapshot_page: the projection reads sessions and pending_approvals, never messages (K3)', () => {
    const source = prepareStatements(h.db).catalogSnapshotPage.source
    expect(source).toMatch(/FROM sessions s/)
    expect(source).not.toMatch(/\bmessages\b/)
  })

  it('catalog_rebuild_begin: rotates the epoch, keeps next_version, and returns the watermark', async () => {
    await openRpcSession(h, USER_A, 'chat-r')
    const before = await run<CatalogMetaSnapshot>({ kind: 'catalog_meta_read' })
    const versionBefore = nextVersion(h.db)

    const begun = await run<CatalogRebuildBegin>({ kind: 'catalog_rebuild_begin' })
    expect(epochSeq(begun.hostEpoch)).toBe(epochSeq(before.hostEpoch) + 1)
    expect(dbIdOf(begun.hostEpoch)).toBe(dbIdOf(before.hostEpoch))
    expect(begun.snapshotVersion).toBe(versionBefore - 1)
    expect(nextVersion(h.db)).toBe(versionBefore)

    // The next batch already travels with the rotated epoch.
    const batch = await run<CatalogOutboxBatch>({ kind: 'catalog_outbox_batch', limit: 100 })
    expect(batch.hostEpoch).toBe(begun.hostEpoch)
  })

  it('catalog_rebuild_begin: with no version ever assigned it reserves version 1 for the snapshot', async () => {
    expect(nextVersion(h.db)).toBe(1)
    const begun = await run<CatalogRebuildBegin>({ kind: 'catalog_rebuild_begin' })
    // Snapshot rows carry the watermark as their version, and the contract
    // starts versions at 1.
    expect(begun.snapshotVersion).toBe(1)
    const page = await run<CatalogSnapshotPage>({ kind: 'catalog_snapshot_page', limit: 200 })
    expect(page.watermark).toBe(1)
    // The next live event is above every snapshot row.
    await openRpcSession(h, USER_A, 'chat-after-begin')
    expect(
      outboxRow(
        h.db,
        (await run<CatalogOutboxBatch>({ kind: 'catalog_outbox_batch', limit: 1 })).rows[0]!
          .sessionId
      )?.version
    ).toBe(2)
  })

  it('catalog_rebuild_begin: rotates above the seq control-api showed (S11)', async () => {
    // local 1, S = 5 → presents 6.
    const above = await run<CatalogRebuildBegin>({ kind: 'catalog_rebuild_begin', minSeq: 6 })
    expect(epochSeq(above.hostEpoch)).toBe(6)
    // local 6, S = 2 → local + 1 wins.
    const local = await run<CatalogRebuildBegin>({ kind: 'catalog_rebuild_begin', minSeq: 3 })
    expect(epochSeq(local.hostEpoch)).toBe(7)
  })

  it('catalog_epoch_raise: max(local, minSeq), never lower and never +1 when already above', async () => {
    const raised = await run<{ hostEpoch: string }>({ kind: 'catalog_epoch_raise', minSeq: 4 })
    expect(epochSeq(raised.hostEpoch)).toBe(4)
    const same = await run<{ hostEpoch: string }>({ kind: 'catalog_epoch_raise', minSeq: 2 })
    expect(same.hostEpoch).toBe(raised.hostEpoch)
    const meta = await run<CatalogMetaSnapshot>({ kind: 'catalog_meta_read' })
    expect(meta.hostEpoch).toBe(raised.hostEpoch)
  })

  it('the epoch seq cap is the largest the contract accepts, and both ops fail at it without writing', async () => {
    const dbId = dbIdOf((await run<CatalogMetaSnapshot>({ kind: 'catalog_meta_read' })).hostEpoch)
    expect(parseHostEpoch(`${dbId}.${MAX_CATALOG_EPOCH_SEQ}`).ok).toBe(true)
    expect(parseHostEpoch(`${dbId}.${MAX_CATALOG_EPOCH_SEQ + 1}`).ok).toBe(false)

    await expect(
      run({ kind: 'catalog_epoch_raise', minSeq: MAX_CATALOG_EPOCH_SEQ + 1 })
    ).rejects.toThrow(/exceeds/)
    await expect(
      run({ kind: 'catalog_rebuild_begin', minSeq: MAX_CATALOG_EPOCH_SEQ + 1 })
    ).rejects.toThrow(/exceeds/)
    expect(
      epochSeq((await run<CatalogMetaSnapshot>({ kind: 'catalog_meta_read' })).hostEpoch)
    ).toBe(1)

    await run({ kind: 'catalog_epoch_raise', minSeq: MAX_CATALOG_EPOCH_SEQ })
    await expect(run({ kind: 'catalog_rebuild_begin' })).rejects.toThrow(/exceeds/)
    expect(
      epochSeq((await run<CatalogMetaSnapshot>({ kind: 'catalog_meta_read' })).hostEpoch)
    ).toBe(MAX_CATALOG_EPOCH_SEQ)
  })

  it('rejects a non-positive or fractional minSeq and malformed ack pairs', async () => {
    for (const minSeq of [0, -1, 1.5]) {
      await expect(run({ kind: 'catalog_epoch_raise', minSeq })).rejects.toThrow(/minSeq/)
      await expect(run({ kind: 'catalog_rebuild_begin', minSeq })).rejects.toThrow(/minSeq/)
    }
    await expect(
      run({
        kind: 'catalog_outbox_ack',
        pairs: [{ sessionId: 's', version: Number.NaN }],
      })
    ).rejects.toThrow(/pair/)
    expect(outboxCount(h.db)).toBe(0)
  })
})
