/**
 * `prepareCatalogWire` on what the host really stores: every candidate comes
 * from the SQL emission through the outbox reader, never hand-built.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { logger } from '../../logger'
import { catalogEventFromOutboxRow } from '../outboxEvent'
import { prepareCatalogWire } from '../wire'
import {
  type CatalogHarness,
  HOST,
  USER_A,
  catalogHarness,
  openRpcSession,
  outboxRow,
} from './catalogTestHelpers'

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
})
