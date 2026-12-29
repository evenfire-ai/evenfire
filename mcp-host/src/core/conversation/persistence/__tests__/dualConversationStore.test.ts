import { describe, expect, it, vi } from 'vitest'
import { buildAttachmentFileReference, classifyBytes } from '@clerum/gfs-interaction-policy'
import type { RetainedChannelAttachmentRow } from '../../../../db/worker/protocol'
import {
  CHANNEL_ATTACHMENT_HYDRATION_LIMIT,
  hydrateActiveChannelAttachments,
} from '../../../../internalTools/channelAttachmentHydration'
import { ConversationManager } from '../../conversation'
import { InMemoryConversationStore } from '../../conversationStore'
import { DualConversationStore } from '../dualConversationStore'
import { makeSqliteStore } from './testHelpers'

describe('DualConversationStore — dual-write parity', () => {
  it('writes flow to both stores and both end up with the same approval', async () => {
    const sqlite = makeSqliteStore({ cacheSize: 4 })
    try {
      const memory = new InMemoryConversationStore()
      const dual = new DualConversationStore(memory, sqlite.store)
      const manager = new ConversationManager(dual)

      const conv = await manager.getOrCreate('u-1:rpc:a:default')
      await manager.startTurn(conv, 'hello', 'test-task')
      await manager.suspendForApproval(conv, {
        request_id: 'req-parity',
        tool_name: 'shell_exec',
        tool_call_id: 'tc-parity',
        parameters: {},
        description: 'parity probe',
        context_snapshot: [],
      })

      // Memory store sees the live mutation immediately.
      const memConv = memory.get('u-1:rpc:a:default')
      expect(memConv?.pending_approval?.request_id).toBe('req-parity')

      // SQLite store has the durable row.
      const rows = sqlite.worker.db
        .prepare('SELECT request_id FROM pending_approvals')
        .all() as Array<{ request_id: string }>
      expect(rows.map(r => r.request_id)).toContain('req-parity')
    } finally {
      await sqlite.shutdown()
    }
  })

  it('forwards the pending approval id of a cancelled turn to both stores', async () => {
    const sqlite = makeSqliteStore({ cacheSize: 4 })
    try {
      const memory = new InMemoryConversationStore()
      const dual = new DualConversationStore(memory, sqlite.store)
      const manager = new ConversationManager(dual)
      const conv = await manager.getOrCreate('u-1:rpc:a:default')
      const memoryCancel = vi.spyOn(memory, 'persistTurnCancel')
      const sqliteCancel = vi.spyOn(sqlite.store, 'persistTurnCancel')

      await dual.persistTurnCancel(conv, 'req-x')

      expect(memoryCancel).toHaveBeenCalledWith(conv, 'req-x')
      expect(sqliteCancel).toHaveBeenCalledWith(conv, 'req-x')
    } finally {
      await sqlite.shutdown()
    }
  })

  it('reads come from the memory store (canonical during validation)', async () => {
    const sqlite = makeSqliteStore({ cacheSize: 4 })
    try {
      const memory = new InMemoryConversationStore()
      const dual = new DualConversationStore(memory, sqlite.store)
      const manager = new ConversationManager(dual)
      const conv = await manager.getOrCreate('u-1:rpc:a:default')
      // The dual store should return the exact memory reference.
      expect(dual.get('u-1:rpc:a:default')).toBe(conv)
    } finally {
      await sqlite.shutdown()
    }
  })

  it('B6 regression — getOrLoad hydrates memory from sqlite on cold-cache miss', async () => {
    // Before the B6 fix, `getOrLoad` returned `memVal` unconditionally; a
    // cold session present in SQLite but absent from memory looked like a
    // brand-new key, which the caller then duplicated via ON CONFLICT
    // (clobbering the original `started_at`). After the fix, the durable
    // row hydrates memory transparently.
    const sqlite = makeSqliteStore({ cacheSize: 4 })
    try {
      const memory = new InMemoryConversationStore()
      const dual = new DualConversationStore(memory, sqlite.store)

      // Seed SQLite with a session, then bypass memory entirely by going
      // through a fresh dual store (memory is empty by construction).
      const seedManager = new ConversationManager(sqlite.store)
      const seeded = await seedManager.getOrCreate('u-cold:rpc:a:default')
      const seededId = seeded.id

      // Memory has no entry; SQLite does. getOrLoad must surface the
      // durable row AND populate memory for subsequent sync hits.
      expect(memory.get('u-cold:rpc:a:default')).toBeUndefined()
      const loaded = await dual.getOrLoad('u-cold:rpc:a:default')
      expect(loaded).toBeDefined()
      expect(loaded?.id).toBe(seededId)
      // Memory now has it (hydrated).
      expect(memory.get('u-cold:rpc:a:default')?.id).toBe(seededId)
    } finally {
      await sqlite.shutdown()
    }
  })

  it('returns memory summaries and messages while recording sqlite parity', async () => {
    const sqlite = makeSqliteStore({ cacheSize: 4 })
    try {
      const memory = new InMemoryConversationStore()
      const parity: Array<{ op: string; match: boolean }> = []
      const dual = new DualConversationStore(memory, sqlite.store, {
        recordParity: (op, match) => parity.push({ op, match }),
      })
      const manager = new ConversationManager(memory)
      const memoryOnly = await manager.getOrCreate('u-1:rpc:a:memory-only')
      await manager.startTurn(memoryOnly, 'memory only', 'task-memory')
      await manager.completeTurn(memoryOnly, 'done')

      const summaries = await dual.listSessionSummariesByPrefix('u-1:rpc:', { limit: 1 })
      expect(summaries.map(summary => summary.chatId)).toEqual(['memory-only'])

      const messages = await dual.getSessionMessagesByKey('u-1:rpc:a:memory-only', 'u-1:rpc:', {
        limit: 1,
      })
      expect(messages?.turns.map(turn => turn.user_input)).toEqual(['memory only'])
      await new Promise(resolve => setImmediate(resolve))
      expect(parity).toContainEqual({ op: 'listSessionSummariesByPrefix', match: false })
      expect(parity).toContainEqual({ op: 'getSessionMessagesByKey', match: false })
    } finally {
      await sqlite.shutdown()
    }
  })

  it('returns a cold sqlite transcript when memory has no session', async () => {
    const sqlite = makeSqliteStore({ cacheSize: 4 })
    try {
      const seedManager = new ConversationManager(sqlite.store)
      const seeded = await seedManager.getOrCreate('u-cold:rpc:a:chat-1')
      await seedManager.startTurn(seeded, 'cold question', 'task-cold')
      await seedManager.completeTurn(seeded, 'cold answer')
      await sqlite.persistQueue.drainSessionKey('u-cold:rpc:a:chat-1')

      const dual = new DualConversationStore(new InMemoryConversationStore(), sqlite.store)
      const page = await dual.getSessionMessagesByKey('u-cold:rpc:a:chat-1', 'u-cold:rpc:', {
        limit: 1,
      })

      expect(page?.turns.map(turn => turn.user_input)).toEqual(['cold question'])
    } finally {
      await sqlite.shutdown()
    }
  })

  it('returns cold sqlite summaries when memory has no sessions', async () => {
    const sqlite = makeSqliteStore({ cacheSize: 4 })
    try {
      const seedManager = new ConversationManager(sqlite.store)
      const seeded = await seedManager.getOrCreate('u-cold:rpc:a:chat-1')
      await seedManager.startTurn(seeded, 'cold question', 'task-cold')
      await seedManager.completeTurn(seeded, 'cold answer')
      await sqlite.persistQueue.drainSessionKey('u-cold:rpc:a:chat-1')

      const dual = new DualConversationStore(new InMemoryConversationStore(), sqlite.store)
      const summaries = await dual.listSessionSummariesByPrefix('u-cold:rpc:', { limit: 10 })

      expect(summaries.map(summary => summary.chatId)).toEqual(['chat-1'])
    } finally {
      await sqlite.shutdown()
    }
  })

  it('records matching parity for summaries written through both stores', async () => {
    const sqlite = makeSqliteStore({ cacheSize: 4 })
    // Memory derives lastActivityAt from `conversation.updated_at` (stamped when
    // the turn completes) while SQLite stamps its row from `Date.now()` when the
    // persist worker writes it — two independent clock reads. They usually land
    // on the same millisecond, but ~2% of runs straddle a boundary and the parity
    // probe reports a spurious mismatch (the source of this test's flake). Freeze
    // the clock so both reads are identical; a whole-second boundary keeps the
    // SQLite seconds↔ms round-trip exact. Only Date is faked, so the persist
    // queue's real setImmediate/setInterval timing (and vi.waitFor) still runs.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
    try {
      const memory = new InMemoryConversationStore()
      const parity: Array<{ op: string; match: boolean }> = []
      const dual = new DualConversationStore(memory, sqlite.store, {
        recordParity: (op, match) => parity.push({ op, match }),
      })
      const manager = new ConversationManager(dual)
      const conversation = await manager.getOrCreate('u-1:rpc:a:chat-1', { userId: 'u-1' })
      await manager.startTurn(conversation, 'question', 'task-1')
      await manager.completeTurn(conversation, 'answer')
      // Writes reach SQLite through the async persist queue; drainPrefix waits
      // for every in-flight write under this prefix so the durable row (stamped
      // at the frozen instant) has landed before the parity probe reads it.
      await sqlite.persistQueue.drainPrefix('u-1:rpc:')
      // Timestamps are now locked into both stores; the clock can advance again.
      vi.useRealTimers()

      await dual.listSessionSummariesByPrefix('u-1:rpc:', { limit: 10 })
      await dual.getSessionMessagesByKey('u-1:rpc:a:chat-1', 'u-1:rpc:', { limit: 10 })
      // getSessionMessagesByKey records its parity fire-and-forget (a
      // queueMicrotask awaiting a SQLite worker round-trip), so poll until both
      // probes have recorded instead of racing a single fixed wait.
      await vi.waitFor(() => {
        expect(parity).toContainEqual({ op: 'listSessionSummariesByPrefix', match: true })
        expect(parity).toContainEqual({ op: 'getSessionMessagesByKey', match: true })
      })
    } finally {
      vi.useRealTimers()
      await sqlite.shutdown()
    }
  })

  it('bounds durable catalog probes when memory already has the requested page', async () => {
    const sqlite = makeSqliteStore({ cacheSize: 128 })
    try {
      const memory = new InMemoryConversationStore()
      const dual = new DualConversationStore(memory, sqlite.store)
      const manager = new ConversationManager(dual)
      for (let index = 0; index < 100; index += 1) {
        await manager.getOrCreate(`u-1:rpc:a:chat-${index.toString().padStart(3, '0')}`, {
          userId: 'u-1',
        })
      }

      const expected = await memory.listSessionSummariesByPrefix('u-1:rpc:', { limit: 2 })
      const sqliteList = vi.spyOn(sqlite.store, 'listSessionSummariesByPrefix')
      const firstPage = await dual.listSessionSummariesByPrefix('u-1:rpc:', { limit: 1 })

      expect(firstPage.map(summary => summary.key)).toEqual([expected[0]!.key])
      expect(sqliteList).toHaveBeenCalledTimes(1)

      const [first] = firstPage
      const secondPage = await dual.listSessionSummariesByPrefix('u-1:rpc:', {
        limit: 1,
        cursor: { updatedAt: first!.lastActivityAt, key: first!.key },
      })
      expect(secondPage.map(summary => summary.key)).toEqual([expected[1]!.key])
      expect(sqliteList).toHaveBeenCalledTimes(2)
    } finally {
      await sqlite.shutdown()
    }
  })

  it('does not repeat a memory-owned key when sqlite has an older copy', async () => {
    const sqlite = makeSqliteStore({ cacheSize: 4 })
    try {
      const memory = new InMemoryConversationStore()
      const memoryManager = new ConversationManager(memory)
      const sqliteManager = new ConversationManager(sqlite.store)
      const keyA = 'u-1:rpc:a:chat-a'
      const keyB = 'u-1:rpc:a:chat-b'
      const keyC = 'u-1:rpc:a:chat-c'

      const memoryA = await memoryManager.getOrCreate(keyA, { userId: 'u-1' })
      const memoryB = await memoryManager.getOrCreate(keyB, { userId: 'u-1' })
      memoryA.updated_at = new Date(400_000)
      memoryB.updated_at = new Date(300_000)

      const sqliteA = await sqliteManager.getOrCreate(keyA, { userId: 'u-1' })
      const sqliteC = await sqliteManager.getOrCreate(keyC, { userId: 'u-1' })
      await sqlite.persistQueue.drainSessionKey(keyA)
      await sqlite.persistQueue.drainSessionKey(keyC)
      sqlite.worker.db
        .prepare('UPDATE sessions SET started_at = ?, last_activity_at = ? WHERE id = ?')
        .run(100, 250, sqliteA.id)
      sqlite.worker.db
        .prepare('UPDATE sessions SET started_at = ?, last_activity_at = ? WHERE id = ?')
        .run(100, 200, sqliteC.id)

      const parity: Array<{ op: string; match: boolean }> = []
      const dual = new DualConversationStore(memory, sqlite.store, {
        recordParity: (op, match) => parity.push({ op, match }),
      })
      const keys: string[] = []
      let cursor: { updatedAt: Date; key: string } | undefined
      for (let pageNumber = 0; pageNumber < 5; pageNumber += 1) {
        const page = await dual.listSessionSummariesByPrefix('u-1:rpc:', {
          limit: 1,
          cursor,
        })
        if (page.length === 0) break
        keys.push(page[0]!.key)
        cursor = { updatedAt: page[0]!.lastActivityAt, key: page[0]!.key }
      }

      expect(keys).toEqual([keyA, keyB, keyC])
      expect(parity).toContainEqual({ op: 'listSessionSummariesByPrefix', match: false })
    } finally {
      await sqlite.shutdown()
    }
  })

  it('keeps canonical memory reads available when sqlite parity probes fail', async () => {
    const sqlite = makeSqliteStore({ cacheSize: 4 })
    try {
      const memory = new InMemoryConversationStore()
      const manager = new ConversationManager(memory)
      const conversation = await manager.getOrCreate('u-1:rpc:a:chat-1')
      await manager.startTurn(conversation, 'question', 'task-1')
      await manager.completeTurn(conversation, 'answer')
      const parity: Array<{ op: string; match: boolean }> = []
      const failingSqlite = new Proxy(sqlite.store, {
        get(target, property, receiver) {
          if (
            property === 'listSessionSummariesByPrefix' ||
            property === 'getSessionMessagesByKey'
          ) {
            return async () => {
              throw new Error('sqlite boom')
            }
          }
          const value = Reflect.get(target, property, receiver)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
      const dual = new DualConversationStore(memory, failingSqlite, {
        recordParity: (op, match) => parity.push({ op, match }),
      })

      await expect(dual.listSessionSummariesByPrefix('u-1:rpc:')).resolves.toHaveLength(1)
      await expect(
        dual.getSessionMessagesByKey('u-1:rpc:a:chat-1', 'u-1:rpc:')
      ).resolves.toBeDefined()
      await new Promise(resolve => setImmediate(resolve))

      expect(parity).toContainEqual({ op: 'listSessionSummariesByPrefix', match: false })
      expect(parity).toContainEqual({ op: 'getSessionMessagesByKey', match: false })
    } finally {
      await sqlite.shutdown()
    }
  })

  it('BR-T8: delegates all 5 channel attachment and obsolete-session methods cleanly across DualConversationStore', async () => {
    const sqlite = makeSqliteStore({ cacheSize: 8 })
    try {
      const memory = new InMemoryConversationStore()
      const dual = new DualConversationStore(memory, sqlite.store)
      const manager = new ConversationManager(dual)

      const sessionKey = 'U_DUAL:slack:C_DUAL:default'
      const nowEpoch = 1_700_000_000

      // 1) insertChannelAttachment
      const inserted = await dual.insertChannelAttachment({
        attachment_id: 'att-dual-1',
        session_key: sessionKey,
        linked_user_id: 'linked-dual-a',
        provider_event_id: 'evt-dual-1',
        provider_attachment_id: 'patt-dual-1',
        storage_rel_path: '00000000-0000-4000-8000-000000000001.bin',
        sha256: 'a'.repeat(64),
        byte_length: 12,
        file_reference_json: '{}',
        width: null,
        height: null,
        visual_valid: 0,
        created_at: nowEpoch,
        expires_at: nowEpoch + 3600,
        status: 'ready',
      })
      expect(inserted.deduplicated).toBe(false)
      expect(inserted.record.attachment_id).toBe('att-dual-1')

      // 2) listActiveChannelAttachments
      const active = await dual.listActiveChannelAttachments(
        sessionKey,
        'linked-dual-a',
        CHANNEL_ATTACHMENT_HYDRATION_LIMIT,
        nowEpoch + 10
      )
      expect(active.map(r => r.attachment_id)).toEqual(['att-dual-1'])
      // Cross-user isolation witness: other user sees 0 rows.
      expect(
        await dual.listActiveChannelAttachments(
          sessionKey,
          'linked-dual-b',
          CHANNEL_ATTACHMENT_HYDRATION_LIMIT,
          nowEpoch + 10
        )
      ).toEqual([])

      // 3) getChannelAttachmentForOwner
      const fetched = await dual.getChannelAttachmentForOwner(
        'att-dual-1',
        sessionKey,
        'linked-dual-a',
        nowEpoch + 10
      )
      expect(fetched?.attachment_id).toBe('att-dual-1')
      expect(
        await dual.getChannelAttachmentForOwner(
          'att-dual-1',
          sessionKey,
          'linked-dual-b',
          nowEpoch + 10
        )
      ).toBeNull()

      // 4) sweepExpiredChannelAttachments
      expect(await dual.sweepExpiredChannelAttachments(nowEpoch + 100)).toEqual([])
      const swept = await dual.sweepExpiredChannelAttachments(nowEpoch + 7200)
      expect(swept).toEqual([
        {
          attachment_id: 'att-dual-1',
          storage_rel_path: '00000000-0000-4000-8000-000000000001.bin',
        },
      ])

      // 5) endObsoleteApprovalSession (ends active session & clears pending approval in both stores)
      const convB = await manager.getOrCreate(sessionKey, {
        userId: 'U_DUAL',
        channelType: 'slack',
        channelId: 'C_DUAL',
        source: 'slack',
        linkedUserId: 'linked-dual-b',
      })
      await manager.startTurn(convB, 'gated', 'task-dual-b')
      await manager.suspendForApproval(convB, {
        request_id: 'req-dual-b',
        tool_name: 'shell_exec',
        tool_call_id: 'tc-dual-b',
        parameters: {},
        description: 'dual suspend',
        context_snapshot: [],
      })

      // Also verify loadAllPendingApprovals preserves the listing's channel type across dual overlay.
      const pendingListings = await dual.loadAllPendingApprovals()
      expect(pendingListings).toHaveLength(1)
      expect(pendingListings[0]).toMatchObject({
        sessionKey,
        channelType: 'slack',
      })

      expect(memory.get(sessionKey)?.id).toBe(convB.id)
      const ended = await dual.endObsoleteApprovalSession({
        sessionKey,
        endReason: 'identity_revoked',
      })
      expect(ended).toEqual({ ended: true, sessionId: convB.id })
      expect(memory.get(sessionKey)).toBeUndefined()
      expect(await dual.loadAllPendingApprovals()).toEqual([])
    } finally {
      await sqlite.shutdown()
    }
  })

  it('L13-T1 (R410, R411): the active list returns the newest `limit` rows and hydration keeps them ascending', async () => {
    const sqlite = makeSqliteStore({ cacheSize: 8 })
    try {
      const memory = new InMemoryConversationStore()
      const dual = new DualConversationStore(memory, sqlite.store)
      const sessionKey = 'U_L13:slack:C_L13:default'
      const linkedUserId = 'linked-l13'
      const nowEpoch = 1_700_000_000
      // Owner decision D9: the hydration window is 50 rows.
      const limit = 50
      const total = limit + 5
      const bytes = Buffer.from('l13 retained text attachment\n')
      const classification = classifyBytes({
        bytes,
        totalByteLength: bytes.length,
        declaredMediaType: 'text/plain',
        filename: 'l13.txt',
      })
      const ids: string[] = []
      for (let i = 0; i < total; i++) {
        const attachmentId = `att-l13-${String(i).padStart(3, '0')}`
        const ref = buildAttachmentFileReference({
          attachmentId,
          messageId: `msg-l13-${i}`,
          name: `l13-${i}.txt`,
          declaredMediaType: 'text/plain',
          byteLength: bytes.length,
          digestHex: 'b'.repeat(64),
          classification,
        })
        if (!ref.ok) throw new Error(ref.message)
        await sqlite.store.insertChannelAttachment({
          attachment_id: attachmentId,
          session_key: sessionKey,
          linked_user_id: linkedUserId,
          provider_event_id: `evt-l13-${i}`,
          provider_attachment_id: `patt-l13-${i}`,
          storage_rel_path: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}.bin`,
          sha256: 'b'.repeat(64),
          byte_length: bytes.length,
          file_reference_json: JSON.stringify(ref.value),
          width: null,
          height: null,
          visual_valid: 0,
          created_at: nowEpoch - total + i,
          expires_at: nowEpoch + 3600,
          status: 'ready',
        })
        ids.push(attachmentId)
      }
      // Witness: every seeded row is active and stored.
      expect(
        sqlite.worker.db.prepare('SELECT COUNT(*) AS n FROM conversation_attachments').get()
      ).toEqual({
        n: total,
      })
      const newestAscending = ids.slice(total - limit)
      const newest = ids[total - 1]!

      // R410 on sqlite and dual: the newest `limit` rows, newest first; the
      // five oldest rows are outside the window.
      for (const store of [sqlite.store, dual]) {
        const rows = await store.listActiveChannelAttachments(
          sessionKey,
          linkedUserId,
          limit,
          nowEpoch
        )
        expect(rows.map(r => r.attachment_id)).toEqual([...newestAscending].reverse())
      }
      // R411: a limit at or above the active row count returns every row.
      expect(
        await sqlite.store.listActiveChannelAttachments(sessionKey, linkedUserId, total, nowEpoch)
      ).toHaveLength(total)

      // Hydration restores ascending order and keeps the newest (current-turn) row.
      const hydrated = await hydrateActiveChannelAttachments({
        conversationStore: sqlite.store,
        sessionKey,
        linkedUserId,
        currentTurnAttachmentIds: [newest],
        nowEpoch,
      })
      expect(hydrated.map(h => h.row.attachment_id)).toEqual(newestAscending)
      expect(hydrated.at(-1)?.row.attachment_id).toBe(newest)
      expect(hydrated.at(-1)?.isCurrentTurn).toBe(true)
      expect(hydrated.filter(h => h.isCurrentTurn)).toHaveLength(1)
      // Hydration uses the D9 window.
      expect(CHANNEL_ATTACHMENT_HYDRATION_LIMIT).toBe(limit)
    } finally {
      await sqlite.shutdown()
    }
  })

  describe('R2-L3: current-turn rows outside the 50-row hydration window', () => {
    const sessionKey = 'U_L3:slack:C_L3:default'
    const linkedUserId = 'linked-l3'
    const nowEpoch = 1_700_000_000
    const bytes = Buffer.from('l3 retained text attachment\n')
    const classification = classifyBytes({
      bytes,
      totalByteLength: bytes.length,
      declaredMediaType: 'text/plain',
      filename: 'l3.txt',
    })

    function l3Row(
      index: number,
      createdAt: number,
      expiresAt: number
    ): RetainedChannelAttachmentRow {
      const attachmentId = `att-l3-${String(index).padStart(3, '0')}`
      const ref = buildAttachmentFileReference({
        attachmentId,
        messageId: `msg-l3-${index}`,
        name: `l3-${index}.txt`,
        declaredMediaType: 'text/plain',
        byteLength: bytes.length,
        digestHex: 'c'.repeat(64),
        classification,
      })
      if (!ref.ok) throw new Error(ref.message)
      return {
        attachment_id: attachmentId,
        session_key: sessionKey,
        linked_user_id: linkedUserId,
        provider_event_id: `evt-l3-${index}`,
        provider_attachment_id: `patt-l3-${index}`,
        storage_rel_path: `00000000-0000-4000-9000-${String(index).padStart(12, '0')}.bin`,
        sha256: 'c'.repeat(64),
        byte_length: bytes.length,
        file_reference_json: JSON.stringify(ref.value),
        width: null,
        height: null,
        visual_valid: 0,
        created_at: createdAt,
        expires_at: expiresAt,
        status: 'ready',
      }
    }

    /** One oldest row (index 0) and `CHANNEL_ATTACHMENT_HYDRATION_LIMIT` newer ones. */
    async function seedOldestPlusWindow(
      sqlite: ReturnType<typeof makeSqliteStore>,
      oldestExpiresAt: number
    ): Promise<string[]> {
      const ids: string[] = []
      for (let i = 0; i <= CHANNEL_ATTACHMENT_HYDRATION_LIMIT; i++) {
        const row = l3Row(i, nowEpoch - 1000 + i, i === 0 ? oldestExpiresAt : nowEpoch + 3600)
        await sqlite.store.insertChannelAttachment(row)
        ids.push(row.attachment_id)
      }
      return ids
    }

    it('L3-T1: a current-turn row older than the window is fetched by id at the same instant and hydrated first', async () => {
      const sqlite = makeSqliteStore({ cacheSize: 8 })
      try {
        const ids = await seedOldestPlusWindow(sqlite, nowEpoch + 3600)
        const oldest = ids[0]!
        const list = vi.spyOn(sqlite.store, 'listActiveChannelAttachments')
        const get = vi.spyOn(sqlite.store, 'getChannelAttachmentForOwner')

        const hydrated = await hydrateActiveChannelAttachments({
          conversationStore: sqlite.store,
          sessionKey,
          linkedUserId,
          currentTurnAttachmentIds: [oldest],
          nowEpoch,
        })

        // Witness: the window dropped the current-turn row.
        expect(list).toHaveBeenCalledTimes(1)
        const windowRows = await list.mock.results[0]!.value
        expect(windowRows).toHaveLength(CHANNEL_ATTACHMENT_HYDRATION_LIMIT)
        expect(windowRows.map((r: RetainedChannelAttachmentRow) => r.attachment_id)).not.toContain(
          oldest
        )
        expect(list).toHaveBeenCalledWith(
          sessionKey,
          linkedUserId,
          CHANNEL_ATTACHMENT_HYDRATION_LIMIT,
          nowEpoch
        )

        expect(hydrated.map(h => h.row.attachment_id)).toEqual(ids)
        expect(hydrated).toHaveLength(CHANNEL_ATTACHMENT_HYDRATION_LIMIT + 1)
        expect(hydrated[0]!.row.attachment_id).toBe(oldest)
        expect(hydrated[0]!.isCurrentTurn).toBe(true)
        expect(hydrated.filter(h => h.isCurrentTurn)).toHaveLength(1)
        // One read by id, judged at the list's instant.
        expect(get).toHaveBeenCalledTimes(1)
        expect(get).toHaveBeenCalledWith(oldest, sessionKey, linkedUserId, nowEpoch)
      } finally {
        await sqlite.shutdown()
      }
    })

    it('L3-T2: an expired, unpinned current-turn row outside the window stays out', async () => {
      const sqlite = makeSqliteStore({ cacheSize: 8 })
      try {
        const ids = await seedOldestPlusWindow(sqlite, nowEpoch - 1)
        const get = vi.spyOn(sqlite.store, 'getChannelAttachmentForOwner')

        const hydrated = await hydrateActiveChannelAttachments({
          conversationStore: sqlite.store,
          sessionKey,
          linkedUserId,
          currentTurnAttachmentIds: [ids[0]!],
          nowEpoch,
        })

        // Witness: the read by id ran and found no active row.
        expect(get).toHaveBeenCalledTimes(1)
        await expect(get.mock.results[0]!.value).resolves.toBeNull()
        expect(hydrated.map(h => h.row.attachment_id)).toEqual(ids.slice(1))
        expect(hydrated.filter(h => h.isCurrentTurn)).toHaveLength(0)
      } finally {
        await sqlite.shutdown()
      }
    })

    it('L3-T3: current-turn ids inside the window cost no read by id', async () => {
      const sqlite = makeSqliteStore({ cacheSize: 8 })
      try {
        const ids = await seedOldestPlusWindow(sqlite, nowEpoch + 3600)
        const list = vi.spyOn(sqlite.store, 'listActiveChannelAttachments')
        const get = vi.spyOn(sqlite.store, 'getChannelAttachmentForOwner')
        const current = ids.slice(-2)

        const hydrated = await hydrateActiveChannelAttachments({
          conversationStore: sqlite.store,
          sessionKey,
          linkedUserId,
          currentTurnAttachmentIds: current,
          nowEpoch,
        })

        // Witness: the list ran once and returned the full window.
        expect(list).toHaveBeenCalledTimes(1)
        expect(hydrated.map(h => h.row.attachment_id)).toEqual(ids.slice(1))
        expect(hydrated.filter(h => h.isCurrentTurn).map(h => h.row.attachment_id)).toEqual(current)
        expect(get).toHaveBeenCalledTimes(0)
      } finally {
        await sqlite.shutdown()
      }
    })

    it('L3-T4: a re-fetched row the list left out for another reason than the limit is sorted into place', async () => {
      const sqlite = makeSqliteStore({ cacheSize: 8 })
      try {
        const rows = [1, 2, 3].map(i => l3Row(i, nowEpoch - 100 + i, nowEpoch + 3600))
        for (const row of rows) await sqlite.store.insertChannelAttachment(row)
        const [t1, t2, t3] = rows.map(r => r.attachment_id) as [string, string, string]
        // The list answers as it does when the `t2` row was expired and its
        // session unpinned at that instant; the read by id then returns it.
        const realList = sqlite.store.listActiveChannelAttachments.bind(sqlite.store)
        const list = vi
          .spyOn(sqlite.store, 'listActiveChannelAttachments')
          .mockImplementation(async (...args) =>
            (await realList(...args)).filter(r => r.attachment_id !== t2)
          )
        const get = vi.spyOn(sqlite.store, 'getChannelAttachmentForOwner')

        const hydrated = await hydrateActiveChannelAttachments({
          conversationStore: sqlite.store,
          sessionKey,
          linkedUserId,
          currentTurnAttachmentIds: [t2],
          nowEpoch,
        })

        expect(list).toHaveBeenCalledTimes(1)
        // Witness: the read by id ran for the `t2` row.
        expect(get).toHaveBeenCalledTimes(1)
        expect(get).toHaveBeenCalledWith(t2, sessionKey, linkedUserId, nowEpoch)
        expect(hydrated.map(h => h.row.attachment_id)).toEqual([t1, t2, t3])
        expect(hydrated.filter(h => h.isCurrentTurn).map(h => h.row.attachment_id)).toEqual([t2])
      } finally {
        await sqlite.shutdown()
      }
    })
  })

  it('L12-T6 (X703): the inventory lists every stored row, with a replaced row under its new path', async () => {
    for (const target of ['sqlite', 'dual'] as const) {
      const sqlite = makeSqliteStore({ cacheSize: 8 })
      try {
        const store =
          target === 'sqlite'
            ? sqlite.store
            : new DualConversationStore(new InMemoryConversationStore(), sqlite.store)
        expect(typeof store.listChannelAttachmentInventory).toBe('function')

        const sessionKey = 'U_L12:slack:C_L12:default'
        const nowEpoch = 1_700_000_000
        const pathFor = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}.bin`
        const rowFor = (
          n: number,
          linkedUserId: string,
          providerEventId: string,
          byteLength: number,
          createdAt: number
        ): RetainedChannelAttachmentRow => ({
          attachment_id: `att-l12-${n}`,
          session_key: sessionKey,
          linked_user_id: linkedUserId,
          provider_event_id: providerEventId,
          provider_attachment_id: `patt-${providerEventId}`,
          storage_rel_path: pathFor(n),
          sha256: 'c'.repeat(64),
          byte_length: byteLength,
          file_reference_json: '{}',
          width: null,
          height: null,
          visual_valid: 0,
          created_at: createdAt,
          expires_at: createdAt + 3600,
          status: 'ready',
        })

        // Two rows for U, one for V.
        for (const row of [
          rowFor(1, 'linked-l12-u', 'evt-l12-u1', 11, nowEpoch),
          rowFor(2, 'linked-l12-u', 'evt-l12-u2', 22, nowEpoch),
          rowFor(3, 'linked-l12-v', 'evt-l12-v1', 33, nowEpoch),
        ]) {
          const inserted = await store.insertChannelAttachment!(row)
          expect(inserted.deduplicated).toBe(false)
        }
        // Replace U's first row: same idempotency key, a new path, created
        // after the old row expired, so the insert replaces instead of
        // deduplicating.
        const replaced = await store.insertChannelAttachment!(
          rowFor(4, 'linked-l12-u', 'evt-l12-u1', 44, nowEpoch + 3600)
        )
        expect(replaced.deduplicated).toBe(false)
        expect(replaced.replacedStorageRelPath).toBe(pathFor(1))
        // Witness: three rows are stored.
        expect(
          sqlite.worker.db.prepare('SELECT COUNT(*) AS n FROM conversation_attachments').get()
        ).toEqual({ n: 3 })

        const inventory = await store.listChannelAttachmentInventory!()
        const byPath = [...inventory].sort((a, b) =>
          a.storage_rel_path.localeCompare(b.storage_rel_path)
        )
        expect(byPath).toEqual([
          { storage_rel_path: pathFor(2), linked_user_id: 'linked-l12-u', byte_length: 22 },
          { storage_rel_path: pathFor(3), linked_user_id: 'linked-l12-v', byte_length: 33 },
          { storage_rel_path: pathFor(4), linked_user_id: 'linked-l12-u', byte_length: 44 },
        ])
        expect(inventory.map(r => r.storage_rel_path)).not.toContain(pathFor(1))
      } finally {
        await sqlite.shutdown()
      }
    }
  })
})
