import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import type * as http from 'node:http'
import { createRequire } from 'node:module'
import * as os from 'node:os'
import * as path from 'node:path'
import { Readable } from 'node:stream'
import { resourceNameProblem } from '@clerum/gfs-interaction-policy'
import { config } from '../config'
import { WorkflowBrokerRequestError } from '../core/tools/workflowBrokerClient'
import { runMigrations } from '../db/migrate'
import { createDispatcher, dispatch } from '../db/worker/dispatcher'
import type {
  ChannelAttachmentInventoryRow,
  InsertChannelAttachmentResult,
  RetainedChannelAttachmentRow,
} from '../db/worker/protocol'
import { ChannelAttachmentStore } from '../internalTools/channelAttachmentStore'
import type { RuntimeLifecycleGate } from '../lifecycle/statelessHeartbeat'
import { RPCServer } from '../server'
import {
  ChannelAttachmentIngestTracker,
  createChannelAttachmentIngestHandler,
  parseChannelAttachmentMetaHeader,
} from '../server/channelAttachmentIngest'
import type { ChannelAttachmentIngestMetadataV1, ChannelAttachmentReceiptV1 } from '../server/types'
import { channelAttachmentStoreDir } from './channelAttachmentTestHelpers'
import { withRpcProxyEdgeTestAuthentication } from './rpcProxyEdgeTestHeaders'

const { jpegOfSize, realPng } = createRequire(__filename)(
  '../../../packages/llm-provider-attempt-contract/testImageFixtures.cjs'
) as {
  jpegOfSize: (targetBytes: number, width?: number, height?: number) => Buffer
  realPng: (width: number, height: number, seed: number) => Buffer
}

function encodeMeta(meta: ChannelAttachmentIngestMetadataV1): string {
  return Buffer.from(JSON.stringify(meta), 'utf8').toString('base64url')
}

function makeMeta(
  overrides: Partial<ChannelAttachmentIngestMetadataV1> = {}
): ChannelAttachmentIngestMetadataV1 {
  return {
    channelType: 'telegram',
    channelId: 'chat-101',
    sender: 'tg-user-1',
    messageId: `msg-${randomUUID().slice(0, 8)}`,
    providerIdentity: {
      medium: 'telegram',
      providerUserId: 'tg-user-1',
      providerChannelId: 'chat-101',
      providerEventId: `evt-${randomUUID().slice(0, 8)}`,
    },
    providerAttachmentId: `file-${randomUUID().slice(0, 8)}`,
    filename: 'report.pdf',
    declaredMediaType: 'application/pdf',
    ...overrides,
  }
}

/**
 * Valid metadata whose filename brings the encoded header to about 9 KB: above
 * the 8 KiB bound, below Node's 16 KiB limit for all headers (R1-L19).
 */
function oversizedValidMeta(
  base: ChannelAttachmentIngestMetadataV1
): ChannelAttachmentIngestMetadataV1 {
  return { ...base, filename: `${'r'.repeat(6_400)}.pdf` }
}

function channelReaderHeaders(
  meta: ChannelAttachmentIngestMetadataV1,
  overrides: Record<string, string> = {}
): Record<string, string> {
  return {
    'content-type': 'application/octet-stream',
    'x-clerum-edge-caller': 'channel-reader',
    'x-clerum-edge-host-ref': config.hostName,
    'x-clerum-edge-channel-type': meta.channelType,
    'x-clerum-edge-channel-id': meta.channelId,
    'x-clerum-edge-sender': meta.sender,
    'x-clerum-attachment-meta': encodeMeta(meta),
    ...overrides,
  }
}

describe('X4 — POST /v1/runtime/channel-attachments/ingest & handleMessageRoute guard', () => {
  let tmpDir: string
  let db: Database.Database
  let server: RPCServer
  let baseUrl: string
  let store: ChannelAttachmentStore
  let tracker: ChannelAttachmentIngestTracker
  let fenced: boolean
  let fencedCount: number
  let activityCount: number
  let resolveCaller: ReturnType<typeof vi.fn<() => Promise<{ targetUserId?: string } | null>>>

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clerum-ch-att-ingest-'))
    db = new Database(':memory:')
    db.pragma('foreign_keys = ON')
    runMigrations(db)
    const deps = createDispatcher(db)

    store = new ChannelAttachmentStore({
      hostWorkspaceRoot: tmpDir,
      sessionStoreMode: 'sqlite',
      maxFileBytes: 20_971_520,
      statfsFn: async () => ({
        bsize: 4096n,
        blocks: (100n * 1024n * 1024n * 1024n) / 4096n,
        bavail: (50n * 1024n * 1024n * 1024n) / 4096n,
      }),
    })
    await store.initialize({
      listChannelAttachmentInventory: () =>
        dispatch({ kind: 'list_channel_attachment_inventory' }, deps) as Promise<
          ChannelAttachmentInventoryRow[]
        >,
    })
    tracker = new ChannelAttachmentIngestTracker()
    fenced = false
    fencedCount = 0
    activityCount = 0
    resolveCaller = vi.fn<() => Promise<{ targetUserId?: string } | null>>(async () => ({
      targetUserId: 'linked-user-1',
    }))

    const lifecycleGate: RuntimeLifecycleGate = {
      isIntakeFenced: () => fenced,
      noteFencedIntake: () => {
        fencedCount += 1
      },
      noteIntakeActivity: () => {
        activityCount += 1
      },
    }

    const ingestHandler = createChannelAttachmentIngestHandler({
      store,
      insertAttachment: row =>
        dispatch(
          { kind: 'insert_channel_attachment', payload: row },
          deps
        ) as Promise<InsertChannelAttachmentResult>,
      resolveCallerContext: resolveCaller,
      lifecycleGate,
      tracker,
      sessionStoreMode: 'sqlite',
      maxBytes: 20_971_520,
    })

    server = new RPCServer(0)
    server.setLifecycleGate(lifecycleGate)
    server.onChannelAttachmentIngest(ingestHandler)
    server.onMessage(async msg => ({
      success: true,
      status: 'completed',
      response: `ok:${msg.channelAttachmentIds?.length ?? 0}`,
    }))
    await server.start()
    const rawServer = (server as unknown as { server: http.Server }).server
    const address = rawServer.address()
    if (!address || typeof address === 'string') throw new Error('Expected TCP port')
    baseUrl = `http://127.0.0.1:${address.port}`
  })

  afterEach(async () => {
    await server.stop()
    db.close()
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('S21: fences ingest with 503 host_draining, calls noteFencedIntake, and succeeds once fence lifts', async () => {
    fenced = true
    const meta = makeMeta()
    const res1 = await fetch(`${baseUrl}/v1/runtime/channel-attachments/ingest`, {
      method: 'POST',
      headers: channelReaderHeaders(meta),
      body: Buffer.from('%PDF-1.4 fenced test'),
    })
    expect(res1.status).toBe(503)
    const body1 = (await res1.json()) as ChannelAttachmentReceiptV1
    expect(body1).toMatchObject({
      ok: false,
      error: { code: 'host_draining', retryable: true },
    })
    expect(fencedCount).toBe(1)
    expect(
      (db.prepare('SELECT count(*) AS cnt FROM conversation_attachments').get() as { cnt: number })
        .cnt
    ).toBe(0)

    // Liveness witness: lift fence and retry -> 200 OK.
    fenced = false
    const res2 = await fetch(`${baseUrl}/v1/runtime/channel-attachments/ingest`, {
      method: 'POST',
      headers: channelReaderHeaders(meta),
      body: Buffer.from('%PDF-1.4 fenced test'),
    })
    expect(res2.status).toBe(200)
    const body2 = (await res2.json()) as ChannelAttachmentReceiptV1
    expect(body2.ok).toBe(true)
    expect(activityCount).toBe(1)
  })

  it('T-L19-b: parseChannelAttachmentMetaHeader refuses valid metadata whose encoded header exceeds 8 KiB', () => {
    const encoded = encodeMeta(oversizedValidMeta(makeMeta()))
    expect(Buffer.byteLength(encoded)).toBeGreaterThan(8_192)
    expect(Buffer.byteLength(encoded)).toBeLessThan(10_000)

    const parsed = parseChannelAttachmentMetaHeader(encoded)

    expect(parsed).toEqual({ ok: false, message: 'x-clerum-attachment-meta exceeds 8192 bytes' })
    // Liveness: the same metadata with a short filename parses.
    expect(parseChannelAttachmentMetaHeader(encodeMeta(makeMeta()))).toMatchObject({ ok: true })
  })

  it('S22: rejects wrong caller, edge source mismatch, and >8 KiB metadata header with 403/400 and 0 writes', async () => {
    const meta = makeMeta()

    // Wrong edge caller (rpc-proxy) -> blocked by runtimeEdgeGuard(['channel-reader']) (401/403).
    const wrongCaller = await fetch(`${baseUrl}/v1/runtime/channel-attachments/ingest`, {
      method: 'POST',
      headers: channelReaderHeaders(meta, { 'x-clerum-edge-caller': 'rpc-proxy' }),
      body: Buffer.from('hello'),
    })
    expect([401, 403]).toContain(wrongCaller.status)

    // Mismatched x-clerum-edge-sender.
    const mismatchSender = await fetch(`${baseUrl}/v1/runtime/channel-attachments/ingest`, {
      method: 'POST',
      headers: channelReaderHeaders(meta, { 'x-clerum-edge-sender': 'different-sender' }),
      body: Buffer.from('hello'),
    })
    expect(mismatchSender.status).toBe(403)

    // Oversized x-clerum-attachment-meta (> 8 KiB, R1-L19): a valid metadata object whose
    // encoded header is about 9 KB. It stays under Node's 16 KiB total header limit, so
    // the parser's own bound answers with a JSON 400, not a body-less 431.
    const oversizedEncoded = encodeMeta(oversizedValidMeta(meta))
    expect(Buffer.byteLength(oversizedEncoded)).toBeGreaterThan(8_192)
    expect(Buffer.byteLength(oversizedEncoded)).toBeLessThan(10_000)
    const oversizedMeta = await fetch(`${baseUrl}/v1/runtime/channel-attachments/ingest`, {
      method: 'POST',
      headers: channelReaderHeaders(meta, { 'x-clerum-attachment-meta': oversizedEncoded }),
      body: Buffer.from('hello'),
    })
    expect(oversizedMeta.status).toBe(400)
    expect(await oversizedMeta.json()).toEqual({
      ok: false,
      error: {
        code: 'invalid_attachment_metadata',
        message: 'x-clerum-attachment-meta exceeds 8192 bytes',
        retryable: false,
      },
    })

    // Malformed x-clerum-attachment-meta over HTTP -> 400.
    const malformedMeta = await fetch(`${baseUrl}/v1/runtime/channel-attachments/ingest`, {
      method: 'POST',
      headers: channelReaderHeaders(meta, { 'x-clerum-attachment-meta': 'not-valid-json' }),
      body: Buffer.from('hello'),
    })
    expect(malformedMeta.status).toBe(400)

    expect(
      (db.prepare('SELECT count(*) AS cnt FROM conversation_attachments').get() as { cnt: number })
        .cnt
    ).toBe(0)

    // Liveness witness: valid channel-reader request succeeds 200.
    const valid = await fetch(`${baseUrl}/v1/runtime/channel-attachments/ingest`, {
      method: 'POST',
      headers: channelReaderHeaders(meta),
      body: Buffer.from('hello valid'),
    })
    expect(valid.status).toBe(200)
  })

  it('S23: fails closed when linked user is unresolved (403) or broker is down (503 retryable) with 0 PVC/SQLite writes', async () => {
    const meta = makeMeta()

    resolveCaller.mockResolvedValueOnce(null)
    const unresolved = await fetch(`${baseUrl}/v1/runtime/channel-attachments/ingest`, {
      method: 'POST',
      headers: channelReaderHeaders(meta),
      body: Buffer.from('secret'),
    })
    expect(unresolved.status).toBe(403)

    resolveCaller.mockRejectedValueOnce(
      new WorkflowBrokerRequestError(404, 'medium_account_not_found', 'not linked')
    )
    const broker404 = await fetch(`${baseUrl}/v1/runtime/channel-attachments/ingest`, {
      method: 'POST',
      headers: channelReaderHeaders(meta),
      body: Buffer.from('secret'),
    })
    expect(broker404.status).toBe(403)

    resolveCaller.mockRejectedValueOnce(new Error('ETIMEDOUT'))
    const broker503 = await fetch(`${baseUrl}/v1/runtime/channel-attachments/ingest`, {
      method: 'POST',
      headers: channelReaderHeaders(meta),
      body: Buffer.from('secret'),
    })
    expect(broker503.status).toBe(503)
    const body503 = (await broker503.json()) as ChannelAttachmentReceiptV1
    expect(body503).toMatchObject({ ok: false, error: { retryable: true } })

    expect(
      (db.prepare('SELECT count(*) AS cnt FROM conversation_attachments').get() as { cnt: number })
        .cnt
    ).toBe(0)

    // Liveness witness: resolved caller returns 200.
    resolveCaller.mockResolvedValueOnce({ targetUserId: 'linked-user-1' })
    const okRes = await fetch(`${baseUrl}/v1/runtime/channel-attachments/ingest`, {
      method: 'POST',
      headers: channelReaderHeaders(meta),
      body: Buffer.from('secret'),
    })
    expect(okRes.status).toBe(200)
  })

  it('S28 & S49 & S58: classifies spoofed MIME by real bytes, normalizes null/unsafe/300-char filenames, and flags Motion-Photo JPEG visualValid=false without rejecting ingest', async () => {
    // S28: %PDF- bytes named notes.txt (text/plain) -> class: pdf, reader: pdf, mismatch: true.
    const spoofedPdfMeta = makeMeta({ filename: 'notes.txt', declaredMediaType: 'text/plain' })
    const pdfRes = await fetch(`${baseUrl}/v1/runtime/channel-attachments/ingest`, {
      method: 'POST',
      headers: channelReaderHeaders(spoofedPdfMeta),
      body: Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n'),
    })
    expect(pdfRes.status).toBe(200)
    const pdfReceipt = (await pdfRes.json()) as Extract<ChannelAttachmentReceiptV1, { ok: true }>
    expect(pdfReceipt.fileReference.class).toBe('pdf')
    expect(pdfReceipt.fileReference.reader).toBe('pdf')
    expect(pdfReceipt.fileReference.mismatch).toBe(true)

    // S28: random binary bytes named pic.png -> binary_unsupported, reader: none.
    const fakePngMeta = makeMeta({ filename: 'pic.png', declaredMediaType: 'image/png' })
    const fakePngRes = await fetch(`${baseUrl}/v1/runtime/channel-attachments/ingest`, {
      method: 'POST',
      headers: channelReaderHeaders(fakePngMeta),
      body: Buffer.from([0x00, 0x01, 0x02, 0x03, 0xde, 0xad, 0xbe, 0xef]),
    })
    expect(fakePngRes.status).toBe(200)
    const fakePngReceipt = (await fakePngRes.json()) as Extract<
      ChannelAttachmentReceiptV1,
      { ok: true }
    >
    expect(fakePngReceipt.fileReference.class).toBe('binary_unsupported')
    expect(fakePngReceipt.fileReference.reader).toBe('none')

    // S49: null filename (JPEG photo), path/control chars, "..", and 300-char filename.
    const validJpeg = Buffer.from(jpegOfSize(64, 2, 2))
    const nullNameRes = await fetch(`${baseUrl}/v1/runtime/channel-attachments/ingest`, {
      method: 'POST',
      headers: channelReaderHeaders(makeMeta({ filename: null, declaredMediaType: 'image/jpeg' })),
      body: validJpeg,
    })
    expect(nullNameRes.status).toBe(200)
    const nullReceipt = (await nullNameRes.json()) as Extract<
      ChannelAttachmentReceiptV1,
      { ok: true }
    >
    expect(nullReceipt.fileReference.name).toMatch(/^attachment-[a-zA-Z0-9_-]+\.jpg$/)
    expect(resourceNameProblem(nullReceipt.fileReference.name)).toBeNull()
    expect(nullReceipt.visualValid).toBe(true)
    expect(nullReceipt.width).toBe(2)
    expect(nullReceipt.height).toBe(2)

    const unsafeNameRes = await fetch(`${baseUrl}/v1/runtime/channel-attachments/ingest`, {
      method: 'POST',
      headers: channelReaderHeaders(
        makeMeta({ filename: 'Q1/2026\x00report.pdf', declaredMediaType: 'application/pdf' })
      ),
      body: Buffer.from('%PDF-1.4\n%%EOF'),
    })
    expect(unsafeNameRes.status).toBe(200)
    const unsafeReceipt = (await unsafeNameRes.json()) as Extract<
      ChannelAttachmentReceiptV1,
      { ok: true }
    >
    expect(unsafeReceipt.fileReference.name).toBe('Q1_2026report.pdf')
    expect(resourceNameProblem(unsafeReceipt.fileReference.name)).toBeNull()

    const longNameRes = await fetch(`${baseUrl}/v1/runtime/channel-attachments/ingest`, {
      method: 'POST',
      headers: channelReaderHeaders(
        makeMeta({ filename: `${'x'.repeat(300)}.pdf`, declaredMediaType: 'application/pdf' })
      ),
      body: Buffer.from('%PDF-1.4\n%%EOF'),
    })
    expect(longNameRes.status).toBe(200)
    const longReceipt = (await longNameRes.json()) as Extract<
      ChannelAttachmentReceiptV1,
      { ok: true }
    >
    expect(longReceipt.fileReference.name.endsWith('.pdf')).toBe(true)
    expect([...longReceipt.fileReference.name].length).toBeLessThanOrEqual(255)
    expect(resourceNameProblem(longReceipt.fileReference.name)).toBeNull()

    // S58: Motion-Photo JPEG ingests 200 with visualValid: false (row.visual_valid === 0).
    const motionPhoto = Buffer.concat([validJpeg, Buffer.from('motion-photo-mp4-tail')])
    const motionRes = await fetch(`${baseUrl}/v1/runtime/channel-attachments/ingest`, {
      method: 'POST',
      headers: channelReaderHeaders(
        makeMeta({ filename: 'photo.jpg', declaredMediaType: 'image/jpeg' })
      ),
      body: motionPhoto,
    })
    expect(motionRes.status).toBe(200)
    const motionReceipt = (await motionRes.json()) as Extract<
      ChannelAttachmentReceiptV1,
      { ok: true }
    >
    expect(motionReceipt.visualValid).toBe(false)
    const dbRow = db
      .prepare('SELECT visual_valid FROM conversation_attachments WHERE attachment_id = ?')
      .get(motionReceipt.attachmentId) as { visual_valid: number }
    expect(dbRow.visual_valid).toBe(0)
  })

  describe('P-02: control and bidi characters in channel file names; the classifier reads the stored name', () => {
    const TEXT_BYTES = Buffer.from('plain text body for the classifier\n')
    const PDF_BYTES = Buffer.from('%PDF-1.4\n%%EOF')

    async function ingest(
      filename: string | null,
      declaredMediaType: string | null,
      body: Buffer<ArrayBuffer>
    ): Promise<Extract<ChannelAttachmentReceiptV1, { ok: true }>> {
      const res = await fetch(`${baseUrl}/v1/runtime/channel-attachments/ingest`, {
        method: 'POST',
        headers: channelReaderHeaders(makeMeta({ filename, declaredMediaType })),
        body,
      })
      expect(res.status).toBe(200)
      const receipt = (await res.json()) as Extract<ChannelAttachmentReceiptV1, { ok: true }>
      expect(receipt.ok).toBe(true)
      expect(resourceNameProblem(receipt.fileReference.name)).toBeNull()
      return receipt
    }

    it('P02-I1: a right-to-left override inside the name is removed before it is stored', async () => {
      const receipt = await ingest('invoice\u{202e}fdp.pdf', 'application/pdf', PDF_BYTES)
      expect(receipt.fileReference.name).toBe('invoicefdp.pdf')
    })

    it('P02-I2: a name made only of bidi controls is synthesized from the class, with no mismatch', async () => {
      const receipt = await ingest(
        '\u{202e}\u{2066}',
        'image/jpeg',
        Buffer.from(jpegOfSize(64, 2, 2))
      )
      expect(receipt.fileReference.name).toMatch(/^attachment-[a-zA-Z0-9_-]+\.jpg$/)
      expect(receipt.fileReference.mismatch).toBe(false)
    })

    it('P02-I3: a right-to-left name with no control character is stored as sent (liveness)', async () => {
      const name = '\u{5d3}\u{5d5}\u{5d7}.pdf'
      const receipt = await ingest(name, 'application/pdf', PDF_BYTES)
      expect(receipt.fileReference.name).toBe(name)
    })

    it('P02-I4a: a bidi mark after the extension is removed and the classifier sees the .pdf extension', async () => {
      const receipt = await ingest('report.pdf\u{200f}', 'text/plain', TEXT_BYTES)
      expect(receipt.fileReference.name).toBe('report.pdf')
      expect(receipt.fileReference.mismatch).toBe(true)
    })

    it('P02-I4b: a NUL inside the extension is removed and the classifier sees the .pdf extension', async () => {
      const receipt = await ingest('report.pd\u0000f', 'text/plain', TEXT_BYTES)
      expect(receipt.fileReference.name).toBe('report.pdf')
      expect(receipt.fileReference.mismatch).toBe(true)
    })

    it('P02-I5: a bidi override inside the extension gives the same name and class as the clean name', async () => {
      const withOverride = await ingest('notes.m\u{202e}d', null, TEXT_BYTES)
      const clean = await ingest('notes.md', null, TEXT_BYTES)
      for (const receipt of [withOverride, clean]) {
        expect(receipt.fileReference.name).toBe('notes.md')
        expect(receipt.fileReference.class).toBe('markdown')
      }
    })

    it('P02-I6a: a trailing space after the extension is trimmed and the classifier sees .pdf', async () => {
      const receipt = await ingest('report.pdf ', 'text/plain', TEXT_BYTES)
      expect(receipt.fileReference.name).toBe('report.pdf')
      expect(receipt.fileReference.mismatch).toBe(true)
    })

    it('P02-I6b: a trailing no-break space after the extension is trimmed and the classifier sees .pdf', async () => {
      const receipt = await ingest('report.pdf\u{a0}', 'text/plain', TEXT_BYTES)
      expect(receipt.fileReference.name).toBe('report.pdf')
      expect(receipt.fileReference.mismatch).toBe(true)
    })

    it('P02-I7: a separator before a dotted last segment is replaced and the classifier sees .pdf', async () => {
      const receipt = await ingest('report/.pdf', 'text/plain', TEXT_BYTES)
      expect(receipt.fileReference.name).toBe('report_.pdf')
      expect(receipt.fileReference.mismatch).toBe(true)
    })

    it('P02-I8: a hard cut that ends the stored name on .pdf is classified on the stored name', async () => {
      const receipt = await ingest(
        `${'x'.repeat(251)}.pdf${'y'.repeat(40)}`,
        'text/plain',
        TEXT_BYTES
      )
      expect(receipt.fileReference.name).toBe(`${'x'.repeat(251)}.pdf`)
      expect(receipt.fileReference.mismatch).toBe(true)
    })

    it('P02-I-w: clean and trimmed text names are not flagged by themselves (liveness for the mismatch rows)', async () => {
      const pdfName = await ingest('report.pdf', 'text/plain', TEXT_BYTES)
      expect(pdfName.fileReference.name).toBe('report.pdf')
      expect(pdfName.fileReference.mismatch).toBe(true)

      const txtName = await ingest('notes.txt', 'text/plain', TEXT_BYTES)
      expect(txtName.fileReference.name).toBe('notes.txt')
      expect(txtName.fileReference.mismatch).toBe(false)

      const trimmedTxtName = await ingest('notes.txt ', 'text/plain', TEXT_BYTES)
      expect(trimmedTxtName.fileReference.name).toBe('notes.txt')
      expect(trimmedTxtName.fileReference.mismatch).toBe(false)
    })

    it('P02-I9: a trailing space after a code extension gives the same name and class as the clean name', async () => {
      const withSpace = await ingest('main.py ', 'text/plain', TEXT_BYTES)
      const clean = await ingest('main.py', 'text/plain', TEXT_BYTES)
      for (const receipt of [withSpace, clean]) {
        expect(receipt.fileReference.name).toBe('main.py')
        expect(receipt.fileReference.class).toBe('code')
      }
    })
  })

  it('S53: retains >11 MiB PDF when channelAttachmentMaxBytes is 20 MiB and sets documentReadOverLimit=true', async () => {
    const pdfPrefix = Buffer.from('%PDF-1.7\n')
    const bigPdf = Buffer.concat([pdfPrefix, Buffer.alloc(12 * 1024 * 1024, 0x20)])
    const meta = makeMeta({ filename: 'large-report.pdf', declaredMediaType: 'application/pdf' })
    const res = await fetch(`${baseUrl}/v1/runtime/channel-attachments/ingest`, {
      method: 'POST',
      headers: channelReaderHeaders(meta),
      body: bigPdf,
    })
    expect(res.status).toBe(200)
    const receipt = (await res.json()) as Extract<ChannelAttachmentReceiptV1, { ok: true }>
    expect(receipt.ok).toBe(true)
    expect(receipt.fileReference.class).toBe('pdf')
    expect(receipt.fileReference.reader).toBe('pdf')
    expect(receipt.documentReadOverLimit).toBe(true)
  })

  it('S60: pins ChannelAttachmentIngestTracker while slow ingest stream is in flight and awaits completion before drain', async () => {
    const deps = createDispatcher(db)
    const localTracker = new ChannelAttachmentIngestTracker()
    const handler = createChannelAttachmentIngestHandler({
      store,
      insertAttachment: row =>
        dispatch(
          { kind: 'insert_channel_attachment', payload: row },
          deps
        ) as Promise<InsertChannelAttachmentResult>,
      resolveCallerContext: async () => ({ targetUserId: 'linked-user-1' }),
      lifecycleGate: {
        isIntakeFenced: () => fenced,
        noteFencedIntake: () => {
          fencedCount += 1
        },
        noteIntakeActivity: () => {
          activityCount += 1
        },
      },
      tracker: localTracker,
      sessionStoreMode: 'sqlite',
    })

    const pngBytes = realPng(2, 2, 7)
    let releaseChunk!: () => void
    const hold = new Promise<void>(resolve => {
      releaseChunk = resolve
    })
    const slowStream = Readable.from(
      (async function* () {
        yield pngBytes.subarray(0, 16)
        await hold
        yield pngBytes.subarray(16)
      })()
    )

    const meta = makeMeta({ filename: 'slow.png', declaredMediaType: 'image/png' })
    const ingestPromise = handler({
      metadata: meta,
      stream: slowStream,
      contentLength: pngBytes.length,
      caller: {
        caller: 'channel-reader',
        channelType: meta.channelType,
        channelId: meta.channelId,
        sender: meta.sender,
      },
    })

    // Synchronously active immediately after isIntakeFenced() === false!
    expect(localTracker.hasActive()).toBe(true)
    expect(localTracker.count).toBe(1)

    // HCC sends drain: true while slow ingest is in flight.
    fenced = true
    let drained = false
    const drainPromise = localTracker.waitForAll().then(() => {
      drained = true
    })

    // Second ingest after drain fence arrives -> 503 host_draining.
    const secondRes = await handler({
      metadata: makeMeta(),
      stream: Readable.from([Buffer.from('after-drain')]),
      caller: {
        caller: 'channel-reader',
        channelType: 'telegram',
        channelId: 'chat-101',
        sender: 'tg-user-1',
      },
    })
    expect(secondRes.status).toBe(503)
    expect(secondRes.body).toMatchObject({ ok: false, error: { code: 'host_draining' } })
    expect(drained).toBe(false)

    // Release slow stream -> commits cleanly and drain resolves with 0 partials.
    releaseChunk()
    const firstRes = await ingestPromise
    await drainPromise

    expect(firstRes.status).toBe(200)
    expect(firstRes.body.ok).toBe(true)
    expect(drained).toBe(true)
    expect(localTracker.hasActive()).toBe(false)
    const dirEntries = await fs.readdir(channelAttachmentStoreDir(tmpDir))
    expect(dirEntries.filter(f => f.endsWith('.partial'))).toHaveLength(0)
  })

  it('S31 & S33: handleMessageRoute rejects channelAttachmentIds on rpc (400), strips admittedLinkedUserId, and enforces <= 10 count on channel callers', async () => {
    const receivedMessages: unknown[] = []
    server.onMessage(async msg => {
      receivedMessages.push(msg)
      return { success: true, status: 'completed', response: 'ok' }
    })

    // S31: rpc caller sending channelAttachmentIds -> 400 Bad Request.
    const rpcReject = await fetch(`${baseUrl}/v1/runtime/messages`, {
      method: 'POST',
      headers: withRpcProxyEdgeTestAuthentication({
        'content-type': 'application/json',
        'x-clerum-edge-caller': 'rpc-proxy',
        'x-clerum-edge-host-ref': config.hostName,
        'x-clerum-edge-user-id': 'user-1',
      }),
      body: JSON.stringify({
        content: 'hello',
        channelType: 'rpc',
        channelId: 'agent-1',
        sender: 'user-1',
        timestamp: new Date().toISOString(),
        messageId: 'm-rpc-1',
        hostRef: 'ns/host',
        channelAttachmentIds: ['att-1'],
      }),
    })
    expect(rpcReject.status).toBe(400)
    expect(receivedMessages).toHaveLength(0)

    // S33: channel caller sending > 10 channelAttachmentIds -> 200 { success: false, error.code: 'FILE_REFERENCE_INVALID' }.
    const tooMany = await fetch(`${baseUrl}/v1/runtime/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-clerum-edge-caller': 'channel-reader',
        'x-clerum-edge-host-ref': config.hostName,
        'x-clerum-edge-channel-type': 'telegram',
        'x-clerum-edge-channel-id': 'chat-101',
        'x-clerum-edge-sender': 'tg-user-1',
      },
      body: JSON.stringify({
        content: 'analyze all',
        channelType: 'telegram',
        channelId: 'chat-101',
        sender: 'tg-user-1',
        timestamp: new Date().toISOString(),
        messageId: 'm-ch-too-many',
        hostRef: 'ns/host',
        channelAttachmentIds: Array.from({ length: 11 }, (_, i) => `att-${i}`),
      }),
    })
    expect(tooMany.status).toBe(200)
    expect(await tooMany.json()).toMatchObject({
      success: false,
      error: { code: 'FILE_REFERENCE_INVALID' },
    })

    // Liveness witness: valid channel request strips client-supplied admittedLinkedUserId and delivers 3 IDs.
    const validChannel = await fetch(`${baseUrl}/v1/runtime/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-clerum-edge-caller': 'channel-reader',
        'x-clerum-edge-host-ref': config.hostName,
        'x-clerum-edge-channel-type': 'telegram',
        'x-clerum-edge-channel-id': 'chat-101',
        'x-clerum-edge-sender': 'tg-user-1',
      },
      body: JSON.stringify({
        content: 'analyze 3 files',
        channelType: 'telegram',
        channelId: 'chat-101',
        sender: 'tg-user-1',
        timestamp: new Date().toISOString(),
        messageId: 'm-ch-ok',
        hostRef: 'ns/host',
        admittedLinkedUserId: 'spoofed-user',
        channelAttachmentIds: ['att-1', 'att-2', 'att-3'],
      }),
    })
    expect(validChannel.status).toBe(200)
    expect(receivedMessages).toHaveLength(1)
    expect(
      (receivedMessages[0] as { admittedLinkedUserId?: string }).admittedLinkedUserId
    ).toBeUndefined()
    expect(
      (receivedMessages[0] as { channelAttachmentIds?: string[] }).channelAttachmentIds
    ).toEqual(['att-1', 'att-2', 'att-3'])
  })

  it('T-BR13: classifies unrecognized 404/403 broker errors as retryable 503 while mapping medium_account_not_found and communication_channel_access_denied to 403', async () => {
    const meta = makeMeta()

    resolveCaller.mockRejectedValueOnce(
      new WorkflowBrokerRequestError(404, 'route_not_found', 'gateway route missing')
    )
    const route404 = await fetch(`${baseUrl}/v1/runtime/channel-attachments/ingest`, {
      method: 'POST',
      headers: channelReaderHeaders(meta),
      body: Buffer.from('transient-404'),
    })
    expect(route404.status).toBe(503)
    expect(await route404.json()).toMatchObject({
      ok: false,
      error: { code: 'identity_check_unavailable', retryable: true },
    })

    resolveCaller.mockRejectedValueOnce(
      new WorkflowBrokerRequestError(403, 'service_token_invalid', 'token rotation in flight')
    )
    const token403 = await fetch(`${baseUrl}/v1/runtime/channel-attachments/ingest`, {
      method: 'POST',
      headers: channelReaderHeaders(meta),
      body: Buffer.from('transient-403'),
    })
    expect(token403.status).toBe(503)
    expect(await token403.json()).toMatchObject({
      ok: false,
      error: { code: 'identity_check_unavailable', retryable: true },
    })

    // Liveness witness: genuine unresolved / denied codes still return 403 linked_user_unresolved.
    resolveCaller.mockRejectedValueOnce(
      new WorkflowBrokerRequestError(404, 'medium_account_not_found', 'not linked')
    )
    const unresolved = await fetch(`${baseUrl}/v1/runtime/channel-attachments/ingest`, {
      method: 'POST',
      headers: channelReaderHeaders(meta),
      body: Buffer.from('unresolved'),
    })
    expect(unresolved.status).toBe(403)
    expect(await unresolved.json()).toMatchObject({
      ok: false,
      error: { code: 'linked_user_unresolved', retryable: false },
    })

    resolveCaller.mockRejectedValueOnce(
      new WorkflowBrokerRequestError(403, 'communication_channel_access_denied', 'channel denied')
    )
    const denied = await fetch(`${baseUrl}/v1/runtime/channel-attachments/ingest`, {
      method: 'POST',
      headers: channelReaderHeaders(meta),
      body: Buffer.from('denied'),
    })
    expect(denied.status).toBe(403)
    expect(await denied.json()).toMatchObject({
      ok: false,
      error: { code: 'linked_user_unresolved', retryable: false },
    })
  })

  it('T-BR18: rejects metadata header when sender does not match providerIdentity.providerUserId (400) while matching sender succeeds (200)', async () => {
    const mismatchedMeta = makeMeta({
      sender: 'tg-user-spoofed',
      providerIdentity: {
        medium: 'telegram',
        providerUserId: 'tg-user-real',
        providerChannelId: 'chat-101',
        providerEventId: 'evt-br18',
      },
    })
    expect(parseChannelAttachmentMetaHeader(encodeMeta(mismatchedMeta))).toMatchObject({
      ok: false,
      message: 'sender must match providerIdentity.providerUserId',
    })

    const mismatchRes = await fetch(`${baseUrl}/v1/runtime/channel-attachments/ingest`, {
      method: 'POST',
      headers: channelReaderHeaders(mismatchedMeta),
      body: Buffer.from('spoofed-sender'),
    })
    expect(mismatchRes.status).toBe(400)

    // Liveness witness: matching sender succeeds with 200.
    const matchingMeta = makeMeta({
      sender: 'tg-user-real',
      providerIdentity: {
        medium: 'telegram',
        providerUserId: 'tg-user-real',
        providerChannelId: 'chat-101',
        providerEventId: 'evt-br18-ok',
      },
    })
    const okRes = await fetch(`${baseUrl}/v1/runtime/channel-attachments/ingest`, {
      method: 'POST',
      headers: channelReaderHeaders(matchingMeta),
      body: Buffer.from('matching-sender'),
    })
    expect(okRes.status).toBe(200)
  })

  it('T-BR19: main.ts shutdown() drains inFlightChannelAttachmentIngests AFTER rpcServer.stop() and BEFORE conversationStoreHandle.shutdown()', async () => {
    const mainSource = await fs.readFile(path.resolve(__dirname, '../main.ts'), 'utf8')
    const shutdownStart = mainSource.indexOf('async function shutdown(')
    expect(shutdownStart).toBeGreaterThan(-1)
    // The whole function body, not a fixed window: other shutdown steps (the
    // session catalog flush) sit between these calls and move them down.
    const shutdownEnd = mainSource.indexOf('\n}\n', shutdownStart)
    expect(shutdownEnd).toBeGreaterThan(shutdownStart)
    const shutdownBody = mainSource.slice(shutdownStart, shutdownEnd)

    const rpcStopIdx = shutdownBody.indexOf('await rpcServer?.stop()')
    const waitIngestsIdx = shutdownBody.indexOf(
      'await inFlightChannelAttachmentIngests.waitForAll()'
    )
    const storeShutdownIdx = shutdownBody.indexOf('handle.shutdown()')

    expect(rpcStopIdx).toBeGreaterThan(-1)
    expect(waitIngestsIdx).toBeGreaterThan(rpcStopIdx)
    expect(storeShutdownIdx).toBeGreaterThan(waitIngestsIdx)
  })

  it('T-BR21-b: re-ingests expired-but-unswept ready rows with deduplicated=false and unlinks superseded .bin blob while preserving unexpired deduplication', async () => {
    const deps = createDispatcher(db)
    let clockMs = 1_700_000_000_000
    const timedHandler = createChannelAttachmentIngestHandler({
      store,
      insertAttachment: row =>
        dispatch(
          { kind: 'insert_channel_attachment', payload: row },
          deps
        ) as Promise<InsertChannelAttachmentResult>,
      resolveCallerContext: async () => ({ targetUserId: 'linked-user-1' }),
      sessionStoreMode: 'sqlite',
      ttlHours: 1,
      now: () => clockMs,
    })

    const meta = makeMeta({ filename: 'doc.txt', declaredMediaType: 'text/plain' })
    const caller = {
      caller: 'channel-reader' as const,
      channelType: meta.channelType,
      channelId: meta.channelId,
      sender: meta.sender,
    }

    // 1) First ingest at t=0.
    const first = await timedHandler({
      metadata: meta,
      stream: Readable.from([Buffer.from('version-1')]),
      caller,
    })
    expect(first.status).toBe(200)
    expect(first.body.ok).toBe(true)
    const firstId = (first.body as Extract<ChannelAttachmentReceiptV1, { ok: true }>).attachmentId
    const firstRelPath = `${firstId}.bin`

    // 2) Liveness witness: retry before TTL expiry -> deduplicated: true, original .bin preserved.
    clockMs += 60_000
    const deduped = await timedHandler({
      metadata: meta,
      stream: Readable.from([Buffer.from('version-1')]),
      caller,
    })
    expect(deduped.status).toBe(200)
    expect(deduped.body).toMatchObject({
      ok: true,
      attachmentId: firstId,
      deduplicated: true,
    })
    expect(await fs.readdir(channelAttachmentStoreDir(tmpDir))).toEqual([firstRelPath])

    // 3) Advance clock past TTL without running sweep (row remains status='ready' with expires_at <= now).
    clockMs += 2 * 3600 * 1000
    const reingested = await timedHandler({
      metadata: meta,
      stream: Readable.from([Buffer.from('version-2')]),
      caller,
    })
    expect(reingested.status).toBe(200)
    const reingestedBody = reingested.body as Extract<ChannelAttachmentReceiptV1, { ok: true }>
    expect(reingestedBody.ok).toBe(true)
    expect(reingestedBody.deduplicated).toBeUndefined()
    expect(reingestedBody.attachmentId).not.toBe(firstId)

    // Old superseded .bin blob was unlinked; only the new .bin blob remains on disk.
    const filesOnDisk = await fs.readdir(channelAttachmentStoreDir(tmpDir))
    expect(filesOnDisk).toEqual([`${reingestedBody.attachmentId}.bin`])
    expect(filesOnDisk).not.toContain(firstRelPath)
  })

  it('BR-T6 & BR-T4: HTTP /ingest covers dedupe, 413, 507, 503 memory mode, and DB-failure .bin rollback; /messages returns 503 vs 200 on identity codes', async () => {
    // 1) Real HTTP deduplication -> second identical request returns 200 deduplicated: true.
    const dupMeta = makeMeta({ filename: 'dup.txt', declaredMediaType: 'text/plain' })
    const r1 = await fetch(`${baseUrl}/v1/runtime/channel-attachments/ingest`, {
      method: 'POST',
      headers: channelReaderHeaders(dupMeta),
      body: Buffer.from('dedupe-body'),
    })
    expect(r1.status).toBe(200)
    const b1 = (await r1.json()) as Extract<ChannelAttachmentReceiptV1, { ok: true }>
    const r2 = await fetch(`${baseUrl}/v1/runtime/channel-attachments/ingest`, {
      method: 'POST',
      headers: channelReaderHeaders(dupMeta),
      body: Buffer.from('dedupe-body'),
    })
    expect(r2.status).toBe(200)
    const b2 = (await r2.json()) as Extract<ChannelAttachmentReceiptV1, { ok: true }>
    expect(b2.deduplicated).toBe(true)
    expect(b2.attachmentId).toBe(b1.attachmentId)

    // 2) HTTP 413 file_too_large via small maxBytes handler.
    const smallLimitServer = new RPCServer(0)
    const smallTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'clerum-ingest-err-'))
    try {
      const tightStore = new ChannelAttachmentStore({
        hostWorkspaceRoot: smallTmp,
        sessionStoreMode: 'sqlite',
        maxFileBytes: 16,
        hostQuotaBytes: 24,
        userQuotaBytes: 24,
        statfsFn: async () => ({
          bsize: 4096n,
          blocks: (100n * 1024n * 1024n * 1024n) / 4096n,
          bavail: (50n * 1024n * 1024n * 1024n) / 4096n,
        }),
      })
      await tightStore.initialize({ listChannelAttachmentInventory: async () => [] })
      let failDbInsert = false
      let mode: 'sqlite' | 'memory' = 'sqlite'
      const localDeps = createDispatcher(db)
      smallLimitServer.onChannelAttachmentIngest(
        createChannelAttachmentIngestHandler({
          store: tightStore,
          insertAttachment: async row => {
            if (failDbInsert) throw new Error('SQLITE_IOERR simulated failure')
            return dispatch(
              { kind: 'insert_channel_attachment', payload: row },
              localDeps
            ) as Promise<InsertChannelAttachmentResult>
          },
          resolveCallerContext: async () => ({ targetUserId: 'linked-user-1' }),
          maxBytes: 16,
          get sessionStoreMode() {
            return mode
          },
        })
      )
      smallLimitServer.onMessage(async msg => {
        if (msg.content === 'transient-err') {
          return {
            success: false,
            error: {
              code: 'CHANNEL_IDENTITY_CHECK_UNAVAILABLE',
              message: 'broker unavailable',
              retryable: true,
              provider: 'openai',
            },
          }
        }
        return {
          success: false,
          status: 'completed',
          response: 'not linked',
          error: {
            code: 'CHANNEL_IDENTITY_UNRESOLVED',
            message: 'not linked',
            retryable: false,
            provider: 'openai',
          },
        }
      })
      await smallLimitServer.start()
      const addr = (smallLimitServer as unknown as { server: http.Server }).server.address()
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP port')
      const errBaseUrl = `http://127.0.0.1:${addr.port}`

      // 413 file_too_large
      const res413 = await fetch(`${errBaseUrl}/v1/runtime/channel-attachments/ingest`, {
        method: 'POST',
        headers: channelReaderHeaders(makeMeta()),
        body: Buffer.alloc(32, 0x41),
      })
      expect(res413.status).toBe(413)
      expect(await res413.json()).toMatchObject({ ok: false, error: { code: 'file_too_large' } })

      // DB insert failure rolls back committed .bin blob -> 500 + 0 .bin files on disk.
      failDbInsert = true
      const resDbFail = await fetch(`${errBaseUrl}/v1/runtime/channel-attachments/ingest`, {
        method: 'POST',
        headers: channelReaderHeaders(makeMeta()),
        body: Buffer.alloc(12, 0x42),
      })
      expect(resDbFail.status).toBe(500)
      const filesAfterRollback = await fs.readdir(channelAttachmentStoreDir(smallTmp))
      expect(filesAfterRollback.filter(f => f.endsWith('.bin'))).toHaveLength(0)

      // 507 quota_exceeded: commit 16 bytes, then next 12 bytes exceeds 24-byte hostQuotaBytes.
      failDbInsert = false
      const resCommit = await fetch(`${errBaseUrl}/v1/runtime/channel-attachments/ingest`, {
        method: 'POST',
        headers: channelReaderHeaders(makeMeta()),
        body: Buffer.alloc(16, 0x43),
      })
      expect(resCommit.status).toBe(200)
      const res507 = await fetch(`${errBaseUrl}/v1/runtime/channel-attachments/ingest`, {
        method: 'POST',
        headers: channelReaderHeaders(makeMeta()),
        body: Buffer.alloc(12, 0x44),
      })
      expect(res507.status).toBe(507)
      expect(await res507.json()).toMatchObject({ ok: false, error: { code: 'quota_exceeded' } })

      // 503 channel_attachment_store_unavailable when storeMode === 'memory'.
      mode = 'memory'
      const res503Store = await fetch(`${errBaseUrl}/v1/runtime/channel-attachments/ingest`, {
        method: 'POST',
        headers: channelReaderHeaders(makeMeta()),
        body: Buffer.alloc(4, 0x45),
      })
      expect(res503Store.status).toBe(503)
      expect(await res503Store.json()).toMatchObject({
        ok: false,
        error: { code: 'channel_attachment_store_unavailable' },
      })

      // BR-T4: handleMessageRoute returns HTTP 503 on CHANNEL_IDENTITY_CHECK_UNAVAILABLE vs 200 on CHANNEL_IDENTITY_UNRESOLVED.
      const msgHeaders = {
        'content-type': 'application/json',
        'x-clerum-edge-caller': 'channel-reader',
        'x-clerum-edge-host-ref': config.hostName,
        'x-clerum-edge-channel-type': 'telegram',
        'x-clerum-edge-channel-id': 'chat-101',
        'x-clerum-edge-sender': 'tg-user-1',
      }
      const msg503 = await fetch(`${errBaseUrl}/v1/runtime/messages`, {
        method: 'POST',
        headers: msgHeaders,
        body: JSON.stringify({
          content: 'transient-err',
          channelType: 'telegram',
          channelId: 'chat-101',
          sender: 'tg-user-1',
          timestamp: new Date().toISOString(),
          messageId: 'm-503',
          hostRef: config.hostName,
        }),
      })
      expect(msg503.status).toBe(503)
      expect(await msg503.json()).toMatchObject({
        success: false,
        error: { code: 'CHANNEL_IDENTITY_CHECK_UNAVAILABLE', retryable: true },
      })

      const msg200Unresolved = await fetch(`${errBaseUrl}/v1/runtime/messages`, {
        method: 'POST',
        headers: msgHeaders,
        body: JSON.stringify({
          content: 'unresolved-err',
          channelType: 'telegram',
          channelId: 'chat-101',
          sender: 'tg-user-1',
          timestamp: new Date().toISOString(),
          messageId: 'm-200-unres',
          hostRef: config.hostName,
        }),
      })
      expect(msg200Unresolved.status).toBe(200)
      expect(await msg200Unresolved.json()).toMatchObject({
        success: false,
        error: { code: 'CHANNEL_IDENTITY_UNRESOLVED', retryable: false },
      })
    } finally {
      await smallLimitServer.stop()
      await fs.rm(smallTmp, { recursive: true, force: true })
    }
  })
})
