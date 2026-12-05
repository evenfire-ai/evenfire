import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  buildAttachmentFileReference,
  classifyBytes,
  resourceNameProblem,
} from '@clerum/gfs-interaction-policy'
import { runMigrations } from '../db/migrate'
import { createDispatcher, dispatch } from '../db/worker/dispatcher'
import type {
  ChannelAttachmentInventoryRow,
  EndObsoleteApprovalSessionResult,
  InsertChannelAttachmentResult,
  PersistedSession,
  PersistedSessionSummary,
  RetainedChannelAttachmentRow,
  SearchMessageRow,
  SessionRow,
  SweptChannelAttachmentRef,
} from '../db/worker/protocol'
import { CHANNEL_ATTACHMENT_HYDRATION_LIMIT } from '../internalTools/channelAttachmentHydration'
import {
  type ChannelAttachmentInventoryReader,
  ChannelAttachmentStore,
  ChannelAttachmentStoreError,
  normalizeChannelFilename,
  prepareChannelAttachmentStoreAtBoot,
  stripChannelFilenameControls,
  usableChannelFilename,
  validateStrictChannelImageContainer,
} from '../internalTools/channelAttachmentStore'
import { PrivateStoreUntrustedError } from '../internalTools/gfsStorePrivateFiles'
import { JPEG_2X2_BASE64, PNG_2X2_BASE64 } from '../llm/__tests__/codexImageFixtures'
import { logger } from '../logger'
import { channelAttachmentStoreDir, putTestBuffer } from './channelAttachmentTestHelpers'

// `readdir` and `unlink` are the boundaries the initialization tests observe:
// both call the real implementation unless a test injects an unlink failure.
const fsHooks = vi.hoisted(() => ({
  unlinkFailure: null as null | ((target: string) => NodeJS.ErrnoException | null),
}))
vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readdir: vi.fn(actual.readdir),
    unlink: vi.fn(async (target: Parameters<typeof actual.unlink>[0]) => {
      const failure = fsHooks.unlinkFailure?.(String(target))
      if (failure) throw failure
      return actual.unlink(target)
    }),
  }
})

const EMPTY_INVENTORY: ChannelAttachmentInventoryReader = {
  listChannelAttachmentInventory: async () => [],
}

function dbInventory(deps: ReturnType<typeof createDispatcher>): ChannelAttachmentInventoryReader {
  return {
    listChannelAttachmentInventory: () =>
      dispatch({ kind: 'list_channel_attachment_inventory' }, deps) as Promise<
        ChannelAttachmentInventoryRow[]
      >,
  }
}

function fixedInventory(
  rows: ChannelAttachmentInventoryRow[]
): ChannelAttachmentInventoryReader & { calls: number } {
  const reader = {
    calls: 0,
    listChannelAttachmentInventory: async () => {
      reader.calls += 1
      return rows
    },
  }
  return reader
}

const HEALTHY_STATFS = async () => ({
  bsize: 4096n,
  blocks: (100n * 1024n * 1024n * 1024n) / 4096n, // 100 GiB total
  bavail: (50n * 1024n * 1024n * 1024n) / 4096n, // 50 GiB available (50% > 15% floor)
})

function openTestDb(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  runMigrations(db)
  return db
}

function makeAttachmentRow(
  overrides: Partial<RetainedChannelAttachmentRow> = {}
): RetainedChannelAttachmentRow {
  const bytes = Buffer.from('hello world attachment')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const attachmentId = overrides.attachment_id ?? randomUUID()
  const classification = classifyBytes({
    bytes,
    totalByteLength: bytes.length,
    declaredMediaType: 'text/plain',
    filename: 'notes.txt',
  })
  const ref = buildAttachmentFileReference({
    attachmentId,
    messageId: 'msg-1',
    name: 'notes.txt',
    declaredMediaType: 'text/plain',
    byteLength: bytes.length,
    digestHex: sha256,
    classification,
  })
  if (!ref.ok) throw new Error(ref.message)

  return {
    attachment_id: attachmentId,
    session_key: 'u-prov:telegram:chat-1',
    linked_user_id: 'linked-user-a',
    provider_event_id: 'evt-1',
    provider_attachment_id: 'att-1',
    storage_rel_path: `${attachmentId}.bin`,
    sha256,
    byte_length: bytes.length,
    file_reference_json: JSON.stringify(ref.value),
    width: null,
    height: null,
    visual_valid: 0,
    created_at: 1_700_000_000,
    expires_at: 1_700_604_800,
    status: 'ready',
    ...overrides,
  }
}

function makeSessionRow(overrides: Partial<SessionRow> = {}): SessionRow {
  return {
    id: overrides.id ?? `sess-${randomUUID()}`,
    session_key: overrides.session_key ?? 'u-prov:telegram:chat-1',
    source: overrides.source ?? 'telegram',
    user_id: overrides.user_id ?? 'u-prov',
    team_id: null,
    channel_type: overrides.channel_type ?? 'telegram',
    channel_id: overrides.channel_id ?? 'chat-1',
    thread_id: overrides.thread_id ?? null,
    model: null,
    model_selections: null,
    system_prompt_stable_hash: null,
    parent_session_id: null,
    started_at: 1_700_000_000,
    last_activity_at: 1_700_000_000,
    turn_count: 1,
    ended_at: null,
    end_reason: null,
    message_count: 1,
    tool_call_count: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cache_tokens_reported: 0,
    title: null,
    state: 'idle',
    active_task_id: null,
    active_trace_context: null,
    approval_mode: 'manual',
    linked_user_id: 'linked-user-a',
    ...overrides,
  }
}

describe('X2 & X3 — ChannelAttachmentStore, SQLite migration 020, and worker ops', () => {
  let tmpDir: string
  let db: Database.Database

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clerum-ch-att-store-'))
    db = openTestDb()
  })

  afterEach(async () => {
    db.close()
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('S24: ingests into conversation_attachments on turn 1 before any sessions row exists with PRAGMA foreign_keys = ON', async () => {
    const deps = createDispatcher(db)
    const row = makeAttachmentRow()

    const inserted = (await dispatch(
      { kind: 'insert_channel_attachment', payload: row },
      deps
    )) as InsertChannelAttachmentResult

    expect(inserted.deduplicated).toBe(false)
    expect(inserted.record.attachment_id).toBe(row.attachment_id)

    const sessionCount = (
      db.prepare('SELECT count(*) AS cnt FROM sessions').get() as { cnt: number }
    ).cnt
    const attachmentCount = (
      db.prepare('SELECT count(*) AS cnt FROM conversation_attachments').get() as { cnt: number }
    ).cnt
    expect(sessionCount).toBe(0)
    expect(attachmentCount).toBe(1)
  })

  it('S26: deduplicates idempotent insert across pod restart with 1 SQLite row and 1 blob', async () => {
    const deps = createDispatcher(db)
    const store1 = new ChannelAttachmentStore({
      hostWorkspaceRoot: tmpDir,
      sessionStoreMode: 'sqlite',
      statfsFn: HEALTHY_STATFS,
    })
    await store1.initialize(dbInventory(deps))
    const payloadBytes = Buffer.from('%PDF-1.4 idempotent content')
    const put1 = await putTestBuffer(store1, {
      bytes: payloadBytes,
      linkedUserId: 'linked-user-a',
    })
    const row1 = makeAttachmentRow({
      attachment_id: put1.attachmentId,
      storage_rel_path: put1.storageRelPath,
      sha256: put1.sha256,
      byte_length: put1.byteLength,
    })
    const res1 = (await dispatch(
      { kind: 'insert_channel_attachment', payload: row1 },
      deps
    )) as InsertChannelAttachmentResult
    expect(res1.deduplicated).toBe(false)

    // Simulate restart by creating a brand new store instance over the same PVC directory.
    const store2 = new ChannelAttachmentStore({
      hostWorkspaceRoot: tmpDir,
      sessionStoreMode: 'sqlite',
      statfsFn: HEALTHY_STATFS,
    })
    await store2.initialize(dbInventory(deps))
    const put2 = await putTestBuffer(store2, {
      bytes: payloadBytes,
      linkedUserId: 'linked-user-a',
    })
    const row2 = makeAttachmentRow({
      attachment_id: put2.attachmentId,
      storage_rel_path: put2.storageRelPath,
      sha256: put2.sha256,
      byte_length: put2.byteLength,
    })
    const res2 = (await dispatch(
      { kind: 'insert_channel_attachment', payload: row2 },
      deps
    )) as InsertChannelAttachmentResult

    expect(res2.deduplicated).toBe(true)
    expect(res2.record.attachment_id).toBe(row1.attachment_id)

    // Clean up duplicate blob just as X4 ingest handler does.
    await store2.removeBlob(put2.storageRelPath)

    const files = await fs.readdir(channelAttachmentStoreDir(tmpDir))
    expect(files).toEqual([put1.storageRelPath])
    const count = (
      db.prepare('SELECT count(*) AS cnt FROM conversation_attachments').get() as { cnt: number }
    ).cnt
    expect(count).toBe(1)
  })

  it('S29: enforces max size (413), upfront concurrent activeReservedBytes disk floor (507), and leaves 0 partials and 0 reserved bytes at rest', async () => {
    const blockSize = 4096n
    // 100 MiB total volume -> 15% floor = 16 MiB (FREE_SPACE_FLOOR_MIN_BYTES = 16_777_216).
    // Give 18.5 MiB (18.5 * 1024 * 1024) available -> headroom above 16 MiB floor is 2.5 MiB.
    // A 2 MiB maxFileBytes stream fits the reservation and fails at limit+1 with file_too_large,
    // while 5 concurrent 1 MiB uploads admit at most 2 and reject 3 with disk_full!
    const totalBlocks = (100n * 1024n * 1024n) / blockSize
    // Exact 18.5 MiB (19,398,656 bytes): 2.5 MiB above the 16 MiB floor.
    const availBlocks = (18n * 1024n * 1024n + 512n * 1024n) / blockSize

    const store = new ChannelAttachmentStore({
      hostWorkspaceRoot: tmpDir,
      sessionStoreMode: 'sqlite',
      maxFileBytes: 2 * 1024 * 1024,
      statfsFn: async () => ({ bsize: blockSize, blocks: totalBlocks, bavail: availBlocks }),
    })
    await store.initialize(EMPTY_INVENTORY)

    // 1) Oversized stream aborts with file_too_large and leaves 0 partials.
    async function* oversizedStream() {
      yield Buffer.alloc(1024 * 1024, 0x41)
      yield Buffer.alloc(1024 * 1024 + 1, 0x42)
    }
    await expect(
      store.putStream({
        stream: oversizedStream(),
        linkedUserId: 'linked-user-a',
      })
    ).rejects.toMatchObject({ code: 'file_too_large' })

    // 2) 5 concurrent 1 MiB streams racing near the 15% floor.
    const oneMiB = Buffer.alloc(1024 * 1024, 0x7a)
    let releaseStreams!: () => void
    const gate = new Promise<void>(resolve => {
      releaseStreams = resolve
    })
    const makeSlowStream = () =>
      (async function* () {
        yield oneMiB.subarray(0, 512 * 1024)
        await gate
        yield oneMiB.subarray(512 * 1024)
      })()

    const resultsPromise = Promise.allSettled(
      Array.from({ length: 5 }, () =>
        store.putStream({
          stream: makeSlowStream(),
          linkedUserId: 'linked-user-a',
          declaredBytes: oneMiB.length,
        })
      )
    )

    // Let all 5 enter statfs + reservation synchronously before releasing chunks.
    await new Promise(resolve => setTimeout(resolve, 30))
    releaseStreams()

    const results = await resultsPromise
    const fulfilled = results.filter(r => r.status === 'fulfilled')
    const rejected = results.filter(r => r.status === 'rejected') as PromiseRejectedResult[]

    expect(fulfilled).toHaveLength(2)
    expect(rejected).toHaveLength(3)
    for (const r of rejected) {
      expect(r.reason).toBeInstanceOf(ChannelAttachmentStoreError)
      expect((r.reason as ChannelAttachmentStoreError).code).toBe('disk_full')
    }

    const dirEntries = await fs.readdir(channelAttachmentStoreDir(tmpDir))
    expect(dirEntries.filter(name => name.endsWith('.partial'))).toHaveLength(0)
    expect(dirEntries.filter(name => name.endsWith('.bin'))).toHaveLength(2)
    // Reservation-release witness: a subsequent small write within the 2.5 MiB headroom succeeds.
    const afterPut = await putTestBuffer(store, {
      bytes: Buffer.alloc(64 * 1024, 0x33),
      linkedUserId: 'linked-user-a',
    })
    expect(afterPut.byteLength).toBe(64 * 1024)
  })

  it('S30: fails closed with channel_attachment_store_unavailable in memory mode without creating directories', async () => {
    const memoryRoot = path.join(tmpDir, 'never-created')
    const store = new ChannelAttachmentStore({
      hostWorkspaceRoot: memoryRoot,
      sessionStoreMode: 'memory',
    })
    await store.initialize(EMPTY_INVENTORY)
    expect(store.isAvailable()).toBe(false)
    await expect(
      putTestBuffer(store, {
        bytes: Buffer.from('secret'),
        linkedUserId: 'linked-user-a',
      })
    ).rejects.toMatchObject({ code: 'channel_attachment_store_unavailable' })

    // Liveness witness: verify the directory was never created while sqlite mode does create it.
    await expect(fs.access(memoryRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    const sqliteStore = new ChannelAttachmentStore({
      hostWorkspaceRoot: path.join(tmpDir, 'sqlite-root'),
      sessionStoreMode: 'sqlite',
      statfsFn: HEALTHY_STATFS,
    })
    await sqliteStore.initialize(EMPTY_INVENTORY)
    const put = await putTestBuffer(sqliteStore, {
      bytes: Buffer.from('ok'),
      linkedUserId: 'linked-user-a',
    })
    expect(put.byteLength).toBe(2)
  })

  it('S37: survives cold restart with a fresh store instance and verifies SHA-256 on read', async () => {
    const deps = createDispatcher(db)
    const originalBytes = Buffer.from('%PDF-1.7 cold-restart-contract-payload')
    const storeBefore = new ChannelAttachmentStore({
      hostWorkspaceRoot: tmpDir,
      sessionStoreMode: 'sqlite',
      statfsFn: HEALTHY_STATFS,
    })
    await storeBefore.initialize(dbInventory(deps))
    const put = await putTestBuffer(storeBefore, {
      bytes: originalBytes,
      linkedUserId: 'linked-user-a',
    })
    const row = makeAttachmentRow({
      attachment_id: put.attachmentId,
      storage_rel_path: put.storageRelPath,
      sha256: put.sha256,
      byte_length: put.byteLength,
    })
    await dispatch({ kind: 'insert_channel_attachment', payload: row }, deps)

    // Cold restart: new ChannelAttachmentStore over same PVC dir.
    const storeAfter = new ChannelAttachmentStore({
      hostWorkspaceRoot: tmpDir,
      sessionStoreMode: 'sqlite',
      statfsFn: HEALTHY_STATFS,
    })
    await storeAfter.initialize(dbInventory(deps))
    const read = await storeAfter.readForOwner(
      {
        getChannelAttachmentForOwner: (attachmentId, sessionKey, linkedUserId, nowEpoch) =>
          dispatch(
            {
              kind: 'get_channel_attachment_for_owner',
              attachmentId,
              sessionKey,
              linkedUserId,
              nowEpoch: nowEpoch ?? 1_700_000_100,
            },
            deps
          ) as Promise<RetainedChannelAttachmentRow | null>,
      },
      {
        attachmentId: put.attachmentId,
        sessionKey: row.session_key,
        linkedUserId: row.linked_user_id,
        nowEpoch: 1_700_000_100,
      }
    )

    expect(read.bytes.equals(originalBytes)).toBe(true)
    // Cross-user isolation witness: User B cannot read User A's attachment.
    await expect(
      storeAfter.readForOwner(
        {
          getChannelAttachmentForOwner: (attachmentId, sessionKey, linkedUserId, nowEpoch) =>
            dispatch(
              {
                kind: 'get_channel_attachment_for_owner',
                attachmentId,
                sessionKey,
                linkedUserId,
                nowEpoch: nowEpoch ?? 1_700_000_100,
              },
              deps
            ) as Promise<RetainedChannelAttachmentRow | null>,
        },
        {
          attachmentId: put.attachmentId,
          sessionKey: row.session_key,
          linkedUserId: 'linked-user-b',
          nowEpoch: 1_700_000_100,
        }
      )
    ).rejects.toMatchObject({ code: 'attachment_not_found' })
  })

  it('S40: pins expired attachments during pending_approvals / processing and sweeps both row and blob once idle', async () => {
    const deps = createDispatcher(db)
    const store = new ChannelAttachmentStore({
      hostWorkspaceRoot: tmpDir,
      sessionStoreMode: 'sqlite',
      statfsFn: HEALTHY_STATFS,
    })
    await store.initialize(dbInventory(deps))
    const payload = Buffer.from('pinned attachment bytes')
    const put = await putTestBuffer(store, {
      bytes: payload,
      linkedUserId: 'linked-user-a',
    })
    const session = makeSessionRow({
      id: 'sess-pinned',
      session_key: 'u-prov:telegram:chat-pin',
      state: 'awaiting_approval',
      active_task_id: 'task-pin',
      linked_user_id: 'linked-user-a',
    })
    await dispatch({ kind: 'insert_session', payload: session }, deps)
    await dispatch(
      {
        kind: 'insert_pending_approval',
        payload: {
          request_id: 'req-pin',
          session_id: session.id,
          task_id: 'task-pin',
          tool_name: 'clerum__gfs_save_attachment',
          tool_call_id: 'tc-1',
          parameters: '{}',
          description: 'Save attachment',
          context_snapshot: '[]',
          completed_results: null,
          intent_summary: null,
          source_message: null,
          registered_at: 1_700_000_000,
          expires_at: 1_700_604_800,
          trace_context: null,
          reason: null,
          mcp_server_name: null,
        },
      },
      deps
    )

    const attRow = makeAttachmentRow({
      attachment_id: put.attachmentId,
      session_key: session.session_key,
      linked_user_id: 'linked-user-a',
      storage_rel_path: put.storageRelPath,
      sha256: put.sha256,
      byte_length: put.byteLength,
      created_at: 1_700_000_000,
      expires_at: 1_700_003_600, // +1 hour
    })
    await dispatch({ kind: 'insert_channel_attachment', payload: attRow }, deps)

    const pastTtl = 1_700_010_000 // past +1 hour TTL
    const dbSweeper = {
      sweepExpiredChannelAttachments: (nowEpoch?: number, limit?: number) =>
        dispatch(
          {
            kind: 'sweep_expired_channel_attachments',
            nowEpoch: nowEpoch ?? pastTtl,
            limit,
          },
          deps
        ) as Promise<SweptChannelAttachmentRef[]>,
    }

    // Sweep while awaiting_approval + pending_approvals exists -> pinned!
    const sweepWhilePinned = await store.sweepExpired(dbSweeper, { nowEpoch: pastTtl })
    expect(sweepWhilePinned.sweptRows).toBe(0)
    expect(sweepWhilePinned.removedBlobs).toBe(0)

    // Still readable while pinned (and also when transitioning to 'processing' after approve deletes pending_approvals — S87).
    await dispatch(
      {
        kind: 'update_session_state',
        sessionId: session.id,
        state: 'processing',
        deletePendingRequestId: 'req-pin',
      },
      deps
    )
    const activeDuringProcessing = (await dispatch(
      {
        kind: 'list_active_channel_attachments',
        sessionKey: session.session_key,
        linkedUserId: 'linked-user-a',
        limit: CHANNEL_ATTACHMENT_HYDRATION_LIMIT,
        nowEpoch: pastTtl,
      },
      deps
    )) as RetainedChannelAttachmentRow[]
    expect(activeDuringProcessing).toHaveLength(1)
    const verified = await store.readVerified(put.storageRelPath, put.sha256)
    expect(verified.equals(payload)).toBe(true)

    // Once session transitions to idle, next sweep deletes both SQLite row and PVC blob.
    await dispatch(
      {
        kind: 'update_session_state',
        sessionId: session.id,
        state: 'idle',
        activeTaskId: null,
      },
      deps
    )
    const sweepAfterIdle = await store.sweepExpired(dbSweeper, { nowEpoch: pastTtl })
    expect(sweepAfterIdle.sweptRows).toBe(1)
    expect(sweepAfterIdle.removedBlobs).toBe(1)

    const remainingRows = (
      db.prepare('SELECT count(*) AS cnt FROM conversation_attachments').get() as { cnt: number }
    ).cnt
    expect(remainingRows).toBe(0)
    const remainingFiles = await fs.readdir(channelAttachmentStoreDir(tmpDir))
    expect(remainingFiles).toHaveLength(0)
  })

  it('S41: fails closed on corrupted blob (SHA-256 mismatch) and symlink swap while untampered sibling reads cleanly', async () => {
    const store = new ChannelAttachmentStore({
      hostWorkspaceRoot: tmpDir,
      sessionStoreMode: 'sqlite',
      statfsFn: HEALTHY_STATFS,
    })
    await store.initialize(EMPTY_INVENTORY)
    const goodBytes = Buffer.from('untampered-sibling-bytes')
    const corruptBytes = Buffer.from('original-bytes-before-tamper')
    const symlinkVictim = Buffer.from('symlink-target-victim')

    const goodPut = await putTestBuffer(store, { bytes: goodBytes, linkedUserId: 'u1' })
    const corruptPut = await putTestBuffer(store, { bytes: corruptBytes, linkedUserId: 'u1' })
    const symlinkPut = await putTestBuffer(store, { bytes: symlinkVictim, linkedUserId: 'u1' })

    const storeDir = channelAttachmentStoreDir(tmpDir)
    // Case A: flip 1 byte on disk.
    const corruptPath = path.join(storeDir, corruptPut.storageRelPath)
    const tampered = Buffer.from(corruptBytes)
    tampered[0] = tampered[0]! ^ 0xff
    await fs.writeFile(corruptPath, tampered, { mode: 0o600 })

    await expect(
      store.readVerified(corruptPut.storageRelPath, corruptPut.sha256)
    ).rejects.toMatchObject({
      code: 'attachment_integrity_failed',
    })

    // Case B: swap committed blob with a symlink to a file outside the store.
    const outsideFile = path.join(tmpDir, 'outside-secret.txt')
    await fs.writeFile(outsideFile, 'top-secret', { mode: 0o600 })
    const symlinkPath = path.join(storeDir, symlinkPut.storageRelPath)
    await fs.unlink(symlinkPath)
    await fs.symlink(outsideFile, symlinkPath)

    await expect(
      store.readVerified(symlinkPut.storageRelPath, symlinkPut.sha256)
    ).rejects.toBeInstanceOf(PrivateStoreUntrustedError)

    // Liveness witness: untampered sibling still reads cleanly.
    const readGood = await store.readVerified(goodPut.storageRelPath, goodPut.sha256)
    expect(readGood.equals(goodBytes)).toBe(true)
  })

  it('S71 & S77: a session ended on revocation stays as an ended row under the partial unique index while a fresh session takes the key, cancelled-approval idle sessions stay visible, and linked_user_id FTS isolation holds', async () => {
    const deps = createDispatcher(db)
    const sessionKey = 'u-prov:telegram:chat-revoke'
    const sessionA = makeSessionRow({
      id: 'sess-user-a',
      session_key: sessionKey,
      user_id: 'u-prov',
      linked_user_id: 'linked-user-a',
      state: 'idle',
    })
    await dispatch({ kind: 'insert_session', payload: sessionA }, deps)
    await dispatch(
      {
        kind: 'insert_message',
        payload: {
          session_id: sessionA.id,
          ordinal: 0,
          role: 'user',
          content: 'ALPHA-SENTINEL-SECRET-771',
          content_parts: null,
          tool_call_id: null,
          tool_calls: null,
          tool_name: null,
          timestamp: 1_700_000_001,
          token_count: null,
          finish_reason: null,
          spillover_ref: null,
          is_error: 0,
          turn_number: 1,
        },
      },
      deps
    )

    // Revocation ends session A atomically -> state='ended', ended_at set.
    const revoked = (await dispatch(
      {
        kind: 'end_obsolete_approval_session',
        sessionKey,
        endedAt: 1_700_000_050,
        endReason: 'identity_revoked',
      },
      deps
    )) as EndObsoleteApprovalSessionResult
    expect(revoked).toEqual({ ended: true, sessionId: sessionA.id })

    // A later session under the identical session_key (the partial unique index allows it).
    const sessionB = makeSessionRow({
      id: 'sess-user-b',
      session_key: sessionKey,
      user_id: 'u-prov',
      linked_user_id: 'linked-user-b',
      state: 'idle',
    })
    await dispatch({ kind: 'insert_session', payload: sessionB }, deps)
    await dispatch(
      {
        kind: 'insert_message',
        payload: {
          session_id: sessionB.id,
          ordinal: 0,
          role: 'user',
          content: 'BETA-PUBLIC-MESSAGE-882',
          content_parts: null,
          tool_call_id: null,
          tool_calls: null,
          tool_name: null,
          timestamp: 1_700_000_060,
          token_count: null,
          finish_reason: null,
          spillover_ref: null,
          is_error: 0,
          turn_number: 1,
        },
      },
      deps
    )

    const loadedActive = (await dispatch(
      { kind: 'load_active_session', sessionKey },
      deps
    )) as PersistedSession | null
    expect(loadedActive?.session.id).toBe(sessionB.id)
    expect(loadedActive?.session.linked_user_id).toBe('linked-user-b')
    expect(loadedActive?.messages).toHaveLength(1)

    const totalRows = (
      db.prepare('SELECT count(*) AS cnt FROM sessions WHERE session_key = ?').get(sessionKey) as {
        cnt: number
      }
    ).cnt
    expect(totalRows).toBe(2)

    // FTS linked_user_id isolation: User B gets 0 hits for User A's sentinel; User A gets 1 hit.
    const ftsUserB = (await dispatch(
      {
        kind: 'fts_search_messages',
        query: 'ALPHA',
        userId: 'u-prov',
        linkedUserId: 'linked-user-b',
        limit: 10,
      },
      deps
    )) as SearchMessageRow[]
    expect(ftsUserB).toHaveLength(0)

    const ftsUserA = (await dispatch(
      {
        kind: 'fts_search_messages',
        query: 'ALPHA',
        userId: 'u-prov',
        linkedUserId: 'linked-user-a',
        limit: 10,
      },
      deps
    )) as SearchMessageRow[]
    expect(ftsUserA).toHaveLength(1)
    expect(ftsUserA[0]!.session_id).toBe(sessionA.id)

    // S77: a Desktop rpc chat row as an older version wrote it before #1700: cancelled during
    // approval, so ended_at and end_reason are set while state='idle'. It
    // MUST remain visible to selectSessionBySessionKey and selectSessionSummariesByPrefix.
    const desktopKey = 'desktop-user-1:rpc:agent-a:chat-99'
    const desktopSession = makeSessionRow({
      id: 'sess-desktop-1',
      session_key: desktopKey,
      source: 'rpc',
      user_id: 'desktop-user-1',
      channel_type: 'rpc',
      channel_id: 'agent-a',
      thread_id: 'chat-99',
      state: 'idle',
      ended_at: 1_700_000_100,
      end_reason: 'cancelled',
      linked_user_id: null,
    })
    await dispatch({ kind: 'insert_session', payload: desktopSession }, deps)

    const loadedDesktop = (await dispatch(
      { kind: 'load_active_session', sessionKey: desktopKey },
      deps
    )) as PersistedSession | null
    expect(loadedDesktop?.session.id).toBe(desktopSession.id)

    const summaries = (await dispatch(
      {
        kind: 'list_session_summaries_by_prefix',
        sessionKeyPrefix: 'desktop-user-1:rpc:',
        userId: 'desktop-user-1',
      },
      deps
    )) as PersistedSessionSummary[]
    expect(summaries.map(s => s.session.id)).toEqual([desktopSession.id])

    // Atomic end_obsolete_approval_session ends session + clears pending_approvals in one tx.
    const endedRes = (await dispatch(
      {
        kind: 'end_obsolete_approval_session',
        sessionKey,
        endedAt: 1_700_000_200,
        endReason: 'identity_revoked',
      },
      deps
    )) as EndObsoleteApprovalSessionResult
    expect(endedRes).toEqual({ ended: true, sessionId: sessionB.id })
    const afterEnd = (await dispatch(
      { kind: 'load_active_session', sessionKey },
      deps
    )) as PersistedSession | null
    expect(afterEnd).toBeNull()
  })

  it('normalizeChannelFilename & validateStrictChannelImageContainer handle edge cases cleanly', () => {
    // Null/empty/traversal/control-char/300-char names all pass resourceNameProblem === null.
    const cases = [
      normalizeChannelFilename(null, 'jpeg', 'abc12345'),
      normalizeChannelFilename('Q1/2026\x00report.pdf', 'pdf', 'abc12345'),
      normalizeChannelFilename('..', 'binary_unsupported', 'abc12345'),
      normalizeChannelFilename('.', 'text', 'abc12345'),
      normalizeChannelFilename(`${'a'.repeat(300)}.pdf`, 'pdf', 'abc12345'),
      normalizeChannelFilename('caf\u0065\u0301\\notes.txt', 'text', 'abc12345'),
    ]
    expect(cases[0]).toBe('attachment-abc12345.jpg')
    expect(cases[1]).toBe('Q1_2026report.pdf')
    expect(cases[2]).toBe('attachment-abc12345.bin')
    expect(cases[4]!.endsWith('.pdf')).toBe(true)
    expect([...cases[4]!].length).toBeLessThanOrEqual(255)
    for (const name of cases) {
      expect(resourceNameProblem(name)).toBeNull()
    }

    // Strict JPEG/PNG framing validation.
    const validPng = Buffer.from(PNG_2X2_BASE64, 'base64')
    const validJpeg = Buffer.from(JPEG_2X2_BASE64, 'base64')
    expect(validateStrictChannelImageContainer(validPng, 'png')).toEqual({
      width: 2,
      height: 2,
      visualValid: true,
    })
    expect(validateStrictChannelImageContainer(validJpeg, 'jpeg')).toEqual({
      width: 2,
      height: 2,
      visualValid: true,
    })

    // Motion-Photo JPEG: trailing bytes after EOI -> visualValid: false.
    const motionPhoto = Buffer.concat([validJpeg, Buffer.from('mp4-trailing-bytes')])
    expect(validateStrictChannelImageContainer(motionPhoto, 'jpeg').visualValid).toBe(false)

    // Truncated JPEG missing EOI -> visualValid: false.
    expect(
      validateStrictChannelImageContainer(validJpeg.subarray(0, validJpeg.length - 2), 'jpeg')
        .visualValid
    ).toBe(false)

    // PNG missing IDAT -> visualValid: false.
    const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const ihdrData = Buffer.alloc(13)
    ihdrData.writeUInt32BE(2, 0)
    ihdrData.writeUInt32BE(2, 4)
    const ihdrChunk = Buffer.concat([
      Buffer.from([0, 0, 0, 13]),
      Buffer.from('IHDR', 'latin1'),
      ihdrData,
      Buffer.alloc(4),
    ])
    const iendChunk = Buffer.concat([
      Buffer.from([0, 0, 0, 0]),
      Buffer.from('IEND', 'latin1'),
      Buffer.alloc(4),
    ])
    const idatlessPng = Buffer.concat([pngSignature, ihdrChunk, iendChunk])
    expect(validateStrictChannelImageContainer(idatlessPng, 'png').visualValid).toBe(false)
  })

  describe('P-02: control and bidi characters in channel file names', () => {
    const C0_AND_DEL_CODE_POINTS = [
      ...Array.from({ length: 0x20 }, (_, codePoint) => codePoint),
      0x7f,
    ].map(codePoint => ({
      label: `U+${codePoint.toString(16).padStart(4, '0').toUpperCase()}`,
      char: String.fromCodePoint(codePoint),
    }))
    const BIDI_CONTROLS = [
      { label: 'U+061C', char: '\u{61c}' },
      { label: 'U+200E', char: '\u{200e}' },
      { label: 'U+200F', char: '\u{200f}' },
      { label: 'U+202A', char: '\u{202a}' },
      { label: 'U+202B', char: '\u{202b}' },
      { label: 'U+202C', char: '\u{202c}' },
      { label: 'U+202D', char: '\u{202d}' },
      { label: 'U+202E', char: '\u{202e}' },
      { label: 'U+2066', char: '\u{2066}' },
      { label: 'U+2067', char: '\u{2067}' },
      { label: 'U+2068', char: '\u{2068}' },
      { label: 'U+2069', char: '\u{2069}' },
    ]
    const PERSIAN_NAME_WITH_ZWNJ = '\u{645}\u{6cc}\u{200c}\u{62e}\u{648}\u{627}\u{647}\u{645}.txt'
    const KEPT_AS_SENT = [
      '\u{1f468}\u{200d}\u{1f469}\u{200d}\u{1f467}.png',
      PERSIAN_NAME_WITH_ZWNJ,
      '\u{5d3}\u{5d5}\u{5d7}.pdf',
      'a\u{2028}b.txt',
    ]
    const LONG_ONLY_BECAUSE_OF_BIDI = `${'a'.repeat(250)}${'\u{202e}'.repeat(10)}.pdf`

    function normalize(filename: string | null | undefined, fileClass: string): string {
      const name = normalizeChannelFilename(filename, fileClass, 'abc12345')
      expect(resourceNameProblem(name)).toBeNull()
      return name
    }

    it.each([...C0_AND_DEL_CODE_POINTS, ...BIDI_CONTROLS])(
      'P02-U0: stripChannelFilenameControls removes $label',
      ({ char }) => {
        expect(stripChannelFilenameControls(`a${char}b`)).toBe('ab')
      }
    )

    it('P02-U0 counts: 33 C0/DEL code points and 12 bidi controls', () => {
      expect(C0_AND_DEL_CODE_POINTS).toHaveLength(33)
      expect(BIDI_CONTROLS).toHaveLength(12)
    })

    it('P02-U0k: stripChannelFilenameControls keeps joiners, separators, selectors and right-to-left letters', () => {
      for (const input of [
        'a\u{200d}b',
        'a\u{200c}b',
        'a\u{2028}b',
        'a\u{fe0f}b',
        '\u{5d3}\u{5d5}\u{5d7}',
      ]) {
        expect(stripChannelFilenameControls(input)).toBe(input)
      }
    })

    it.each(BIDI_CONTROLS)(
      'P02-U1: normalizeChannelFilename removes $label inside the name',
      ({ char }) => {
        expect(normalize(`a${char}b.txt`, 'text')).toBe('ab.txt')
      }
    )

    it('P02-U2: a right-to-left override no longer reverses the visible extension', () => {
      expect(normalize('invoice\u{202e}fdp.exe', 'binary_unsupported')).toBe('invoicefdp.exe')
    })

    it('P02-U3: a name made only of bidi controls is synthesized', () => {
      expect(normalize('\u{202e}\u{2066}\u{200f}', 'binary_unsupported')).toBe(
        'attachment-abc12345.bin'
      )
    })

    it('P02-U4: dots around a bidi control are synthesized like "..", not kept', () => {
      expect(normalize('.\u{202e}.', 'text')).toBe('attachment-abc12345.txt')
    })

    it('P02-U5: bidi marks that hide edge whitespace are removed before trimming', () => {
      expect(normalize('\u{200e} report.pdf\u{200f}', 'pdf')).toBe('report.pdf')
    })

    it('P02-U6: a bidi control between a letter and its combining mark is removed before NFC', () => {
      expect(normalize('cafe\u{202e}\u{301}.txt', 'text')).toBe('caf\u{e9}.txt')
    })

    it('P02-U7: joiners, ZWNJ, right-to-left letters and U+2028 inside the name are kept as sent', () => {
      expect(PERSIAN_NAME_WITH_ZWNJ.normalize('NFC')).toBe(PERSIAN_NAME_WITH_ZWNJ)
      for (const input of KEPT_AS_SENT) {
        expect(normalize(input, 'text')).toBe(input)
      }
    })

    it('P02-U8: a NUL between a letter and its combining mark is removed before NFC (row 8)', () => {
      expect(normalize('e\u0000\u{301}.txt', 'text')).toBe('\u{e9}.txt')
    })

    it('P02-U9: a name over 255 code points only because of bidi controls is not truncated (row 17)', () => {
      expect([...LONG_ONLY_BECAUSE_OF_BIDI]).toHaveLength(264)
      expect(normalize(LONG_ONLY_BECAUSE_OF_BIDI, 'pdf')).toBe(`${'a'.repeat(250)}.pdf`)
    })

    it('P02-UU1: usableChannelFilename returns null when no name is usable, and the normalizer synthesizes', () => {
      for (const input of [null, undefined, '', '   ', '.', '..', '\u{202e}\u{2066}']) {
        expect(usableChannelFilename(input)).toBeNull()
        expect(normalize(input, 'text')).toBe('attachment-abc12345.txt')
      }
    })

    it('P02-UU2: the kept name is the stored name', () => {
      for (const input of [
        'invoice\u{202e}fdp.exe',
        '\u{200e} report.pdf\u{200f}',
        'cafe\u{202e}\u{301}.txt',
        ...KEPT_AS_SENT,
        'e\u0000\u{301}.txt',
        LONG_ONLY_BECAUSE_OF_BIDI,
        'report.pdf ',
        'report/.pdf',
        `${'x'.repeat(251)}.pdf${'y'.repeat(40)}`,
      ]) {
        const kept = usableChannelFilename(input)
        expect(typeof kept).toBe('string')
        expect(kept).toBe(normalize(input, 'text'))
      }
    })
  })

  it('T-BR12: concurrent first putStream calls await the single-flight initialization so hostQuotaBytes cannot be bypassed', async () => {
    const storeDir = channelAttachmentStoreDir(tmpDir)
    await fs.mkdir(storeDir, { recursive: true, mode: 0o700 })
    await fs.chmod(storeDir, 0o700)
    // Pre-populate 900 bytes on disk, named by a row, with hostQuotaBytes = 1000
    // (100 bytes remaining).
    const seededBlob = `${randomUUID()}.bin`
    await fs.writeFile(path.join(storeDir, seededBlob), Buffer.alloc(900, 0x41), { mode: 0o600 })

    const freshStore = new ChannelAttachmentStore({
      hostWorkspaceRoot: tmpDir,
      sessionStoreMode: 'sqlite',
      hostQuotaBytes: 1000,
      userQuotaBytes: 1000,
      statfsFn: HEALTHY_STATFS,
    })
    const initialization = freshStore.initialize(
      fixedInventory([
        { storage_rel_path: seededBlob, linked_user_id: 'linked-user-seed', byte_length: 900 },
      ])
    )

    const makeStream = (len: number) =>
      (async function* () {
        yield Buffer.alloc(len, 0x42)
      })()

    const results = await Promise.allSettled([
      freshStore.putStream({
        stream: makeStream(200),
        linkedUserId: 'linked-user-a',
        declaredBytes: 200,
      }),
      freshStore.putStream({
        stream: makeStream(200),
        linkedUserId: 'linked-user-b',
        declaredBytes: 200,
      }),
    ])
    await initialization
    for (const r of results) {
      expect(r.status).toBe('rejected')
      expect((r as PromiseRejectedResult).reason).toMatchObject({ code: 'quota_exceeded' })
    }

    // Liveness witness: smaller blob within remaining 100 bytes succeeds.
    const small = await putTestBuffer(freshStore, {
      bytes: Buffer.alloc(80, 0x43),
      linkedUserId: 'linked-user-a',
    })
    expect(small.byteLength).toBe(80)
  })

  it('BR-T6: enforces hostQuotaBytes, per-user userQuotaBytes, and cleanupOrphanPartials (preserving active partials)', async () => {
    const store = new ChannelAttachmentStore({
      hostWorkspaceRoot: tmpDir,
      sessionStoreMode: 'sqlite',
      hostQuotaBytes: 1000,
      userQuotaBytes: 400,
      statfsFn: HEALTHY_STATFS,
    })
    await store.initialize(EMPTY_INVENTORY)

    // User A fills 300/400 userQuotaBytes.
    const a1 = await putTestBuffer(store, {
      bytes: Buffer.alloc(300, 0x11),
      linkedUserId: 'linked-user-a',
    })
    expect(a1.byteLength).toBe(300)

    // User A next 150 bytes breaches userQuotaBytes (300 + 150 > 400).
    await expect(
      putTestBuffer(store, {
        bytes: Buffer.alloc(150, 0x12),
        linkedUserId: 'linked-user-a',
      })
    ).rejects.toMatchObject({ code: 'quota_exceeded' })

    // Liveness witness: User B still has 400-byte user quota and host has 700 bytes left.
    const b1 = await putTestBuffer(store, {
      bytes: Buffer.alloc(400, 0x21),
      linkedUserId: 'linked-user-b',
    })
    expect(b1.byteLength).toBe(400)

    // Host now has 700/1000 bytes committed -> User C requesting 350 breaches hostQuotaBytes.
    await expect(
      putTestBuffer(store, {
        bytes: Buffer.alloc(350, 0x31),
        linkedUserId: 'linked-user-c',
      })
    ).rejects.toMatchObject({ code: 'quota_exceeded' })

    // cleanupOrphanPartials: seed a stale .partial and hold an active in-flight putStream.
    const storeDir = channelAttachmentStoreDir(tmpDir)
    const stalePartial = `${randomUUID()}.partial`
    await fs.writeFile(path.join(storeDir, stalePartial), Buffer.from('stale'), { mode: 0o600 })

    let releaseActive!: () => void
    const activeGate = new Promise<void>(resolve => {
      releaseActive = resolve
    })
    let chunkWritten!: () => void
    const chunkWrittenPromise = new Promise<void>(resolve => {
      chunkWritten = resolve
    })
    const activeId = randomUUID()
    const activePut = store.putStream({
      attachmentId: activeId,
      linkedUserId: 'linked-user-c',
      declaredBytes: 50,
      stream: (async function* () {
        yield Buffer.alloc(25, 0x55)
        chunkWritten()
        await activeGate
        yield Buffer.alloc(25, 0x56)
      })(),
    })

    await chunkWrittenPromise
    await new Promise(resolve => setTimeout(resolve, 20))

    // Run cleanup with graceWindowMs=0 while activeId.partial is in flight.
    const cleanup = await store.cleanupOrphanPartials(0)
    expect(cleanup.removed).toBe(1)

    const entriesDuring = await fs.readdir(storeDir)
    expect(entriesDuring).not.toContain(stalePartial)
    expect(entriesDuring).toContain(`${activeId}.partial`)

    releaseActive()
    const activeRes = await activePut
    expect(activeRes.byteLength).toBe(50)
  })

  describe('R1-L22 (X408): putStream compares received bytes with declaredBytes', () => {
    const LINKED = 'linked-user-l22'
    const USER_QUOTA = 1000
    const makeStore = async () => {
      const store = new ChannelAttachmentStore({
        hostWorkspaceRoot: tmpDir,
        sessionStoreMode: 'sqlite',
        hostQuotaBytes: 10_000,
        userQuotaBytes: USER_QUOTA,
        statfsFn: HEALTHY_STATFS,
      })
      await store.initialize(EMPTY_INVENTORY)
      return store
    }

    it.each([
      { id: 'L22-T1 (R422)', streamed: 1000 },
      { id: 'L22-T2 (R423)', streamed: 5 },
    ])(
      '$id: declared 10, streamed $streamed -> storage_write_failed, nothing stored or counted',
      async ({ streamed }) => {
        const store = await makeStore()
        let streamRead = false
        await expect(
          store.putStream({
            linkedUserId: LINKED,
            declaredBytes: 10,
            stream: (async function* () {
              streamRead = true
              yield Buffer.alloc(streamed, 0x61)
            })(),
          })
        ).rejects.toMatchObject({ code: 'storage_write_failed' })
        // Witness: the store opened its partial and consumed the stream.
        expect(streamRead).toBe(true)
        const entries = await fs.readdir(channelAttachmentStoreDir(tmpDir))
        expect(entries.filter(e => e.endsWith('.bin') || e.endsWith('.partial'))).toEqual([])
        // Nothing was counted: the user's whole quota is still available.
        const full = await putTestBuffer(store, {
          bytes: Buffer.alloc(USER_QUOTA, 0x62),
          linkedUserId: LINKED,
        })
        expect(full.byteLength).toBe(USER_QUOTA)
      }
    )

    it('L22-T3: declared equals streamed -> stored and counted', async () => {
      const store = await makeStore()
      const put = await store.putStream({
        linkedUserId: LINKED,
        declaredBytes: 10,
        stream: (async function* () {
          yield Buffer.alloc(4, 0x63)
          yield Buffer.alloc(6, 0x64)
        })(),
      })
      expect(put.byteLength).toBe(10)
      expect(await fs.readdir(channelAttachmentStoreDir(tmpDir))).toEqual([
        `${put.attachmentId}.bin`,
      ])
      // The 10 bytes count against the user quota.
      await expect(
        putTestBuffer(store, { bytes: Buffer.alloc(USER_QUOTA - 9, 0x65), linkedUserId: LINKED })
      ).rejects.toMatchObject({ code: 'quota_exceeded' })
    })
  })

  describe('R1-L12 and R1-L23 (X700-X702, X704): store initialization from the attachment inventory', () => {
    const U = 'linked-user-u'
    const V = 'linked-user-v'
    const USER_QUOTA = 1000
    const makeStore = (overrides: { hostQuotaBytes?: number } = {}) =>
      new ChannelAttachmentStore({
        hostWorkspaceRoot: tmpDir,
        sessionStoreMode: 'sqlite',
        hostQuotaBytes: overrides.hostQuotaBytes ?? 10_000,
        userQuotaBytes: USER_QUOTA,
        statfsFn: HEALTHY_STATFS,
      })
    const put = (store: ChannelAttachmentStore, linkedUserId: string, bytes: number) =>
      putTestBuffer(store, { bytes: Buffer.alloc(bytes, 0x5a), linkedUserId })
    const rowOf = (
      stored: { storageRelPath: string; byteLength: number },
      linkedUserId: string
    ): ChannelAttachmentInventoryRow => ({
      storage_rel_path: stored.storageRelPath,
      linked_user_id: linkedUserId,
      byte_length: stored.byteLength,
    })
    const held = <T>() => {
      let resolve!: (value: T) => void
      const promise = new Promise<T>(r => {
        resolve = r
      })
      return { promise, resolve }
    }
    const settle = () => new Promise(resolve => setTimeout(resolve, 20))
    const blobsOnDisk = async () =>
      (await fs.readdir(channelAttachmentStoreDir(tmpDir))).filter(
        e => e.endsWith('.bin') || e.endsWith('.partial')
      )

    /** Process 1: U holds 3 blobs totalling USER_QUOTA - 10 bytes, V holds 100 bytes. */
    async function seedProcessOne() {
      const storeA = makeStore()
      await storeA.initialize(EMPTY_INVENTORY)
      const uPuts = [
        await put(storeA, U, 330),
        await put(storeA, U, 330),
        await put(storeA, U, 330),
      ]
      const vPut = await put(storeA, V, 100)
      return { uPuts, rows: [...uPuts.map(p => rowOf(p, U)), rowOf(vPut, V)] }
    }

    async function seedBlobs(sizes: number[]): Promise<string[]> {
      const storeDir = channelAttachmentStoreDir(tmpDir)
      await fs.mkdir(storeDir, { recursive: true, mode: 0o700 })
      await fs.chmod(storeDir, 0o700)
      const names: string[] = []
      for (const size of sizes) {
        const name = `${randomUUID()}.bin`
        await fs.writeFile(path.join(storeDir, name), Buffer.alloc(size, 0x41), { mode: 0o600 })
        names.push(name)
      }
      return names
    }

    afterEach(() => {
      fsHooks.unlinkFailure = null
    })

    it('L12-T1 (R700, R701): after a restart the per-user total is seeded from the inventory', async () => {
      const { rows } = await seedProcessOne()
      const storeB = makeStore()
      await storeB.initialize(fixedInventory(rows))
      // (a) U already holds USER_QUOTA - 10 bytes from before the restart.
      await expect(put(storeB, U, 64)).rejects.toMatchObject({ code: 'quota_exceeded' })
      // (b) Witness: V's 64 bytes and U's 5 bytes still fit.
      expect((await put(storeB, V, 64)).byteLength).toBe(64)
      expect((await put(storeB, U, 5)).byteLength).toBe(5)
    })

    it('L12-T1 (c) (R708): concurrent puts issued during initialization wait for it, and exactly one fits', async () => {
      const { rows } = await seedProcessOne()
      const storeC = makeStore()
      const inventory = held<ChannelAttachmentInventoryRow[]>()
      let inventoryCalls = 0
      const initialization = storeC.initialize({
        listChannelAttachmentInventory: () => {
          inventoryCalls += 1
          return inventory.promise
        },
      })
      const puts = Promise.allSettled([put(storeC, U, 6), put(storeC, U, 6)])
      await settle()
      // Witness: initialization is pending on the inventory read, and no put has opened a partial.
      expect(inventoryCalls).toBe(1)
      expect((await blobsOnDisk()).filter(e => e.endsWith('.partial'))).toEqual([])
      inventory.resolve(rows)
      await initialization
      const results = await puts
      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
      expect(results.find(r => r.status === 'rejected')).toMatchObject({
        reason: { code: 'quota_exceeded' },
      })
    })

    it('L12-T2 (R702, R703): removing a blob counted at initialization frees its owner and the host', async () => {
      const { rows, uPuts } = await seedProcessOne()
      // Host total after initialization: 3 * 330 + 100 = 1090; the quota leaves 330 bytes.
      const storeB = makeStore({ hostQuotaBytes: 1420 })
      await storeB.initialize(fixedInventory(rows))
      await expect(put(storeB, U, 330)).rejects.toMatchObject({ code: 'quota_exceeded' })
      await expect(put(storeB, V, 331)).rejects.toMatchObject({ code: 'quota_exceeded' })
      await storeB.removeBlob(uPuts[0]!.storageRelPath)
      expect((await put(storeB, U, 330)).byteLength).toBe(330)
      // Witness: the host total moved by exactly the blob size (1090 - 330 + 330 + 330 = 1420).
      expect((await put(storeB, V, 330)).byteLength).toBe(330)
      await expect(put(storeB, V, 1)).rejects.toMatchObject({ code: 'quota_exceeded' })
    })

    it('L12-T3 (a) (R707): a store that was never initialized refuses puts and sweeps and writes nothing', async () => {
      const store = makeStore()
      // Witness: the store is available, so the refusal comes from the initialization gate.
      expect(store.isAvailable()).toBe(true)
      await expect(put(store, U, 10)).rejects.toMatchObject({
        code: 'channel_attachment_store_unavailable',
      })
      let sweeps = 0
      await expect(
        store.sweepExpired({
          sweepExpiredChannelAttachments: async () => {
            sweeps += 1
            return []
          },
        })
      ).rejects.toMatchObject({ code: 'channel_attachment_store_unavailable' })
      expect(sweeps).toBe(0)
      expect(await blobsOnDisk()).toEqual([])
    })

    it('L12-T3 (b) (R706, R736): a failed inventory read unlinks nothing, and the next put retries initialization', async () => {
      const [orphan] = await seedBlobs([50])
      const store = makeStore()
      let calls = 0
      const reader: ChannelAttachmentInventoryReader = {
        listChannelAttachmentInventory: async () => {
          calls += 1
          if (calls === 1) throw new Error('inventory read failed')
          return []
        },
      }
      await expect(store.initialize(reader)).rejects.toThrow('inventory read failed')
      expect(calls).toBe(1)
      expect(await blobsOnDisk()).toEqual([orphan])
      const stored = await put(store, U, 10)
      expect(calls).toBe(2)
      expect(await blobsOnDisk()).toEqual([stored.storageRelPath])
    })

    it('L12-T4 (R709): a sweep tick waits for a pending initialization before its DB sweep', async () => {
      const store = makeStore()
      const inventory = held<ChannelAttachmentInventoryRow[]>()
      let inventoryCalls = 0
      const initialization = store.initialize({
        listChannelAttachmentInventory: () => {
          inventoryCalls += 1
          return inventory.promise
        },
      })
      let sweeps = 0
      const sweep = store.sweepExpired({
        sweepExpiredChannelAttachments: async () => {
          sweeps += 1
          return []
        },
      })
      await settle()
      expect(inventoryCalls).toBe(1)
      expect(sweeps).toBe(0)
      inventory.resolve([])
      await initialization
      await sweep
      expect(sweeps).toBe(1)
    })

    it('L12-T5 (X704): the boot helper initializes before the partial cleanup, and a failed initialization still cleans up', async () => {
      const storeDir = channelAttachmentStoreDir(tmpDir)
      const order: string[] = []
      const store = makeStore()
      const realInitialize = store.initialize.bind(store)
      const realCleanup = store.cleanupOrphanPartials.bind(store)
      vi.spyOn(store, 'initialize').mockImplementation(async inventory => {
        order.push('initialize')
        await realInitialize(inventory)
        order.push('initialized')
      })
      vi.spyOn(store, 'cleanupOrphanPartials').mockImplementation(async grace => {
        order.push('cleanupOrphanPartials')
        return realCleanup(grace)
      })
      await prepareChannelAttachmentStoreAtBoot(store, EMPTY_INVENTORY)
      expect(order).toEqual(['initialize', 'initialized', 'cleanupOrphanPartials'])
      expect((await put(store, U, 10)).byteLength).toBe(10)

      const failing = makeStore()
      const stalePartial = `${randomUUID()}.partial`
      await fs.writeFile(path.join(storeDir, stalePartial), Buffer.from('stale'), { mode: 0o600 })
      const errorLog = vi.spyOn(logger, 'error')
      try {
        await expect(
          prepareChannelAttachmentStoreAtBoot(failing, {
            listChannelAttachmentInventory: async () => {
              throw new Error('inventory read failed')
            },
          })
        ).resolves.toBeUndefined()
        expect(errorLog).toHaveBeenCalledTimes(1)
        expect(errorLog.mock.calls[0]![1]).toMatch(/initialization failed at boot/)
      } finally {
        errorLog.mockRestore()
      }
      // Witness: the partial cleanup still ran.
      expect(await fs.readdir(storeDir)).not.toContain(stalePartial)
    })

    it('L23-T1 (R704): blobs no row names are unlinked at initialization and never counted', async () => {
      const [a, b] = await seedBlobs([40, 50])
      const storeDir = channelAttachmentStoreDir(tmpDir)
      const store = makeStore({ hostQuotaBytes: 100 })
      const reader = fixedInventory([{ storage_rel_path: a!, linked_user_id: U, byte_length: 40 }])
      const readdirMock = vi.mocked(fs.readdir)
      readdirMock.mockClear()
      const infoLog = vi.spyOn(logger, 'info')
      try {
        await store.initialize(reader)
        expect(infoLog).toHaveBeenCalledWith(
          expect.objectContaining({
            removedOrphanBlobs: 1,
            rowsWithoutBlob: 0,
            orphanUnlinkFailures: 0,
          }),
          expect.any(String)
        )
      } finally {
        infoLog.mockRestore()
      }
      // Host probe: only a's 40 bytes count, so 60 more fit and 1 more does not.
      expect((await put(store, V, 60)).byteLength).toBe(60)
      await expect(put(store, V, 1)).rejects.toMatchObject({ code: 'quota_exceeded' })
      // Cost: one inventory read and one directory read, also after two puts.
      expect(reader.calls).toBe(1)
      expect(readdirMock.mock.calls.filter(call => call[0] === storeDir)).toHaveLength(1)
      const entries = await fs.readdir(storeDir)
      expect(entries).toContain(a)
      expect(entries).not.toContain(b)
    })

    it('L23-T1 empty inventory (R734): every blob is an orphan and the host total is 0', async () => {
      await seedBlobs([30, 30])
      const store = makeStore({ hostQuotaBytes: 100 })
      await store.initialize(fixedInventory([]))
      expect(await blobsOnDisk()).toEqual([])
      expect((await put(store, U, 100)).byteLength).toBe(100)
    })

    it('L23-T1 unlink failure (R735): the orphan stays, is not counted, and the failure is logged with its code', async () => {
      const [a, b] = await seedBlobs([40, 50])
      fsHooks.unlinkFailure = target =>
        target.endsWith(b!) ? Object.assign(new Error('denied'), { code: 'EACCES' }) : null
      const store = makeStore({ hostQuotaBytes: 100 })
      const warnLog = vi.spyOn(logger, 'warn')
      try {
        await store.initialize(
          fixedInventory([{ storage_rel_path: a!, linked_user_id: U, byte_length: 40 }])
        )
        expect(warnLog).toHaveBeenCalledWith(
          expect.objectContaining({
            removedOrphanBlobs: 0,
            orphanUnlinkFailures: 1,
            orphanUnlinkFailureCodes: ['EACCES'],
          }),
          expect.any(String)
        )
      } finally {
        warnLog.mockRestore()
      }
      expect((await blobsOnDisk()).sort()).toEqual([a, b].sort())
      expect((await put(store, V, 60)).byteLength).toBe(60)
    })

    it('L23-T2 (R705, R714): rows whose blob is absent or whose path is not a blob name are not counted', async () => {
      const store = makeStore()
      const infoLog = vi.spyOn(logger, 'info')
      try {
        await store.initialize(
          fixedInventory([
            { storage_rel_path: `${randomUUID()}.bin`, linked_user_id: U, byte_length: 600 },
            { storage_rel_path: '../x', linked_user_id: U, byte_length: 600 },
          ])
        )
        expect(infoLog).toHaveBeenCalledWith(
          expect.objectContaining({ removedOrphanBlobs: 0, rowsWithoutBlob: 2 }),
          expect.any(String)
        )
      } finally {
        infoLog.mockRestore()
      }
      expect((await put(store, U, USER_QUOTA)).byteLength).toBe(USER_QUOTA)
    })

    it('L23-T3 (S703): a later initialize call reuses the resolved initialization and keeps a blob not yet in the DB', async () => {
      const store = makeStore()
      const first = fixedInventory([])
      await store.initialize(first)
      // The put renamed its blob; its row is not inserted yet.
      const stored = await put(store, U, 10)
      const second = fixedInventory([])
      await store.initialize(second)
      expect(first.calls).toBe(1)
      expect(second.calls).toBe(0)
      expect(await blobsOnDisk()).toEqual([stored.storageRelPath])
    })
  })
})
