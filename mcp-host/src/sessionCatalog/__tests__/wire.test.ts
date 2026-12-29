/**
 * `prepareCatalogWire` on what the host really stores: every candidate comes
 * from the SQL emission (outbox or snapshot page) through its reader, never
 * hand-built.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { serializeCatalogEvent, serializeCatalogRow } from '@clerum/session-catalog-contract'
import { prepareStatements } from '../../db/statements'
import type { CatalogSnapshotPage } from '../../db/worker/protocol'
import { logger } from '../../logger'
import { catalogEventFromOutboxRow, catalogRowFromSnapshot } from '../outboxEvent'
import { prepareCatalogWire } from '../wire'
import {
  type CatalogHarness,
  HOST,
  USER_A,
  catalogHarness,
  openRpcSession,
  outboxRow,
  rpcSessionKey,
} from './catalogTestHelpers'

/** What goes on the wire is the JSON text, so compare that. */
const asSent = (value: unknown): unknown => JSON.parse(JSON.stringify(value))

describe('prepareCatalogWire', () => {
  let h: CatalogHarness

  beforeEach(() => {
    h = catalogHarness()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await h.shutdown()
  })

  async function storedEvent(chatId: string, title?: string) {
    const { conv, key } = await openRpcSession(h, USER_A, chatId)
    if (title !== undefined) {
      h.manager.setTitle(conv, title)
      await h.handle.persistQueue.drainSessionKey(key)
    }
    const row = outboxRow(h.db, conv.id)
    if (!row) throw new Error(`no outbox row for ${chatId}`)
    return catalogEventFromOutboxRow(row)
  }

  it('a redactor that throws drops the title, reports it as dropped and logs without the title', async () => {
    const event = await storedEvent('chat-redactor', 'raw secret title')
    const warns = vi.spyOn(logger, 'warn')

    const prepared = prepareCatalogWire(event, {
      hostRef: HOST,
      redactTitle: title => {
        throw new Error(`could not redact ${title}`)
      },
    })

    expect(prepared).toMatchObject({ ok: true, titleDropped: true })
    if (!prepared.ok) throw new Error('unreachable')
    expect(prepared.wire.fields.title).toBeUndefined()
    expect(warns).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'catalog_title_redaction_failed', errorName: 'Error' }),
      expect.any(String)
    )
    expect(JSON.stringify(warns.mock.calls)).not.toContain('raw secret title')
  })

  it('a redactor that works keeps the title and reports nothing dropped', async () => {
    const event = await storedEvent('chat-redacted', 'plain title')
    const warns = vi.spyOn(logger, 'warn')

    const prepared = prepareCatalogWire(event, { hostRef: HOST, redactTitle: t => t.toUpperCase() })

    expect(prepared).toMatchObject({ ok: true, titleDropped: false })
    if (!prepared.ok) throw new Error('unreachable')
    expect(prepared.wire.fields.title).toBe('PLAIN TITLE')
    expect(warns).not.toHaveBeenCalled()
  })

  // The shape on the wire is the contract serializer's projection of the
  // session, with the host's stored key; the stored payload is only its input.
  describe('is the contract serializer output', () => {
    function storedTimes(sessionId: string) {
      return h.db
        .prepare('SELECT started_at, last_activity_at FROM sessions WHERE id = ?')
        .get(sessionId) as { started_at: number; last_activity_at: number | null }
    }
    const ms = (seconds: number) => Math.round(seconds * 1000)

    it('for a live upsert', async () => {
      const { conv, key } = await openRpcSession(h, USER_A, 'chat-upsert')
      h.manager.setTitle(conv, 'plain title')
      await h.handle.persistQueue.drainSessionKey(key)
      const row = outboxRow(h.db, conv.id)
      if (!row) throw new Error('no outbox row')
      const times = storedTimes(conv.id)

      const prepared = prepareCatalogWire(catalogEventFromOutboxRow(row), {
        hostRef: HOST,
        redactTitle: t => t,
      })

      if (!prepared.ok) throw new Error(prepared.code)
      const expected = serializeCatalogEvent({
        kind: 'upsert',
        version: row.version,
        session: {
          userId: USER_A,
          hostRef: HOST,
          chatId: 'chat-upsert',
          title: 'plain title',
          startedAtMs: ms(times.started_at),
          lastActivityAtMs: ms(times.last_activity_at ?? times.started_at),
          turnCount: 0,
          messageCount: 0,
          state: conv.state,
          activeTaskId: null,
          pendingApproval: false,
          pendingConnect: null,
        },
      })
      expect(asSent(prepared.wire)).toStrictEqual(
        asSent({ ...expected, sessionKey: rpcSessionKey(USER_A, 'chat-upsert') })
      )
    })

    it('for a tombstone', async () => {
      const { conv } = await openRpcSession(h, USER_A, 'chat-delete')
      const session = h.db
        .prepare(
          `SELECT id, channel_type, channel_id, user_id, thread_id, session_key,
                  started_at, last_activity_at, state FROM sessions WHERE id = ?`
        )
        .get(conv.id)
      prepareStatements(h.db).catalogDelete.run(session)
      const row = outboxRow(h.db, conv.id)
      if (row?.kind !== 'delete') throw new Error('no tombstone')
      const times = storedTimes(conv.id)

      const prepared = prepareCatalogWire(catalogEventFromOutboxRow(row), {
        hostRef: HOST,
        redactTitle: t => t,
      })

      if (!prepared.ok) throw new Error(prepared.code)
      const expected = serializeCatalogEvent({
        kind: 'delete',
        version: row.version,
        session: {
          userId: USER_A,
          hostRef: HOST,
          chatId: 'chat-delete',
          startedAtMs: ms(times.started_at),
          lastActivityAtMs: ms(times.last_activity_at ?? times.started_at),
        },
      })
      expect(asSent(prepared.wire)).toStrictEqual(
        asSent({ ...expected, sessionKey: rpcSessionKey(USER_A, 'chat-delete') })
      )
    })

    it('for a rebuild snapshot row', async () => {
      const { conv } = await openRpcSession(h, USER_A, 'chat-row')
      const page = await h.handle.persistQueue.enqueueSync<CatalogSnapshotPage>({
        kind: 'catalog_snapshot_page',
        limit: 10,
      })
      const stored = page.rows.find(r => r.sessionId === conv.id)
      if (!stored) throw new Error('no snapshot row')
      const times = storedTimes(conv.id)

      const prepared = prepareCatalogWire(catalogRowFromSnapshot(stored.payload, page.watermark), {
        hostRef: HOST,
        redactTitle: t => t,
      })

      if (!prepared.ok) throw new Error(prepared.code)
      const expected = serializeCatalogRow(
        {
          userId: USER_A,
          hostRef: HOST,
          chatId: 'chat-row',
          startedAtMs: ms(times.started_at),
          lastActivityAtMs: ms(times.last_activity_at ?? times.started_at),
          turnCount: 0,
          messageCount: 0,
          state: conv.state,
          activeTaskId: null,
          pendingApproval: false,
          pendingConnect: null,
        },
        page.watermark
      )
      expect(asSent(prepared.wire)).toStrictEqual(
        asSent({ ...expected, sessionKey: rpcSessionKey(USER_A, 'chat-row') })
      )
    })
  })
})
