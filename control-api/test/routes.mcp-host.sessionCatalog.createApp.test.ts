import { describe, expect, it, vi } from 'vitest'
import { createServer, request as httpRequest } from 'node:http'
import {
  MAX_INGEST_BODY_BYTES,
  parseInvalidBatchError,
  serializeCatalogEvent,
  serializeRebuildPhase,
} from '@clerum/session-catalog-contract'
import { MockGateway } from './mockGateway.js'

vi.mock('../src/config.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/config.js')>()
  return {
    ...actual,
    config: { ...actual.config, jsonBodyLimit: '1mb' },
  }
})

vi.mock('../src/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/db.js')>()
  return {
    ...actual,
    pool: {
      query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
      connect: vi.fn(),
    },
    withTransaction: vi.fn(),
  }
})

vi.mock('../src/services/notificationEmitter.js', () => ({
  emitNotification: vi.fn().mockResolvedValue(undefined),
  enqueueApprovalRequestedNotification: vi.fn().mockResolvedValue(undefined),
  enqueueApprovalUpdatedNotification: vi.fn().mockResolvedValue(undefined),
}))

// Express routes case-insensitively and with a trailing slash, so each alias
// that reaches the handler must also skip the global parser.
const PATHS = [
  '/api/v1/mcp-host/session-catalog/events',
  '/api/v1//mcp-host/session-catalog/events',
  '/API/V1/MCP-HOST/SESSION-CATALOG/EVENTS',
  '/api/v1/mcp-host/session-catalog/events/',
] as const

// A batch the validator accepts, padded with an ignored envelope key: if the
// size cap did not hold, it would reach the JWT check and answer 401.
function paddedBatch(totalBytes: number): string {
  const event = serializeCatalogEvent({
    kind: 'upsert',
    version: 1,
    session: {
      userId: '7f1c3a52-0d4e-4c55-9a51-8a3f1e0b2c11',
      hostRef: 'chatllm',
      chatId: 'c1',
      startedAtMs: 1_700_000_000_000,
      lastActivityAtMs: 1_700_000_000_000,
      turnCount: 1,
      messageCount: 1,
      pendingApproval: false,
    },
  })
  const head = `{"hostEpoch":"${'A'.repeat(16)}.1","events":${JSON.stringify([event])},"pad":"`
  const tail = '"}'
  return head + 'x'.repeat(totalBytes - head.length - tail.length) + tail
}

// A rebuild phase the validator accepts, padded the same way.
function paddedPhase(totalBytes: number): string {
  const phase = serializeRebuildPhase({
    phase: 'start',
    nonce: 'rebuild-0001',
    hostEpoch: `${'A'.repeat(16)}.1`,
    snapshotVersion: 0,
  })
  const head = `${JSON.stringify(phase).slice(0, -1)},"pad":"`
  const tail = '"}'
  return head + 'x'.repeat(totalBytes - head.length - tail.length) + tail
}

async function withApp(run: (port: number) => Promise<void>): Promise<void> {
  const { createApp } = await import('../src/app.js')
  const listener = createServer(createApp(new MockGateway() as never)).listen(0)
  try {
    const address = listener.address()
    if (!address || typeof address === 'string') throw new Error('listener has no port')
    await run(address.port)
  } finally {
    await new Promise<void>((resolve, reject) =>
      listener.close(err => (err ? reject(err) : resolve()))
    )
  }
}

function postChunked(
  port: number,
  path: string,
  body: string
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      },
      res => {
        const chunks: Buffer[] = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(chunks).toString()),
          })
        )
      }
    )
    req.on('error', reject)
    // Several writes without a Content-Length: the body is sent chunked.
    for (let i = 0; i < body.length; i += 16_384) req.write(body.slice(i, i + 16_384))
    req.end()
  })
}

// Emits the request's 'aborted' event as soon as the body reader subscribes
// to it, before any chunk is read; the client still sends the whole body, so
// body-parser drains it and the route can answer. A real disconnect cannot be
// used: Node answers its own bodiless 400 to a half-closed request, and
// body-parser only hands the error on once the request has finished, which for
// a closed socket leaves nobody to read the reply. The error itself comes from
// the real body-parser.
async function postAborted(path: string, body: string): Promise<{ status: number; body: unknown }> {
  const { createApp } = await import('../src/app.js')
  const app = createApp(new MockGateway() as never)
  const listener = createServer((req, res) => {
    const on = req.on.bind(req)
    req.on = ((event: string, listener: (...args: unknown[]) => void) => {
      on(event, listener)
      if (event === 'aborted') process.nextTick(() => req.emit('aborted'))
      return req
    }) as typeof req.on
    app(req, res)
  }).listen(0)
  try {
    const address = listener.address()
    if (!address || typeof address === 'string') throw new Error('listener has no port')
    const res = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    })
    return { status: res.status, body: await res.json() }
  } finally {
    listener.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      listener.close(err => (err ? reject(err) : resolve()))
    )
  }
}

describe('createApp POST /api/v1/mcp-host/session-catalog/events body cap', () => {
  for (const path of PATHS) {
    it(`answers 413 body_too_large past ${MAX_INGEST_BODY_BYTES} bytes before the JWT (${path})`, async () => {
      await withApp(async port => {
        const url = `http://127.0.0.1:${port}${path}`
        const atLimit = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: paddedBatch(MAX_INGEST_BODY_BYTES),
        })
        // At the cap the batch is read and validated, then the JWT is missing.
        expect(atLimit.status).toBe(401)

        const over = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: paddedBatch(MAX_INGEST_BODY_BYTES + 1),
        })
        expect(over.status).toBe(413)
        expect(parseInvalidBatchError(await over.json())).toEqual({
          ok: true,
          error: 'invalid_catalog_batch',
          reason: 'body_too_large',
        })

        const chunked = await postChunked(port, path, paddedBatch(MAX_INGEST_BODY_BYTES + 1))
        expect(chunked.status).toBe(413)
        expect(parseInvalidBatchError(chunked.body)).toEqual({
          ok: true,
          error: 'invalid_catalog_batch',
          reason: 'body_too_large',
        })
      })
    }, 30_000)
  }

  it('answers 400 with its own reason for a compressed body or an unsupported charset, before the JWT', async () => {
    await withApp(async port => {
      const url = `http://127.0.0.1:${port}/api/v1/mcp-host/session-catalog/events`
      const body = paddedBatch(1_024)
      const cases = [
        [
          { 'content-type': 'application/json', 'content-encoding': 'gzip' },
          'unsupported_content_encoding',
        ],
        [{ 'content-type': 'application/json; charset=iso-8859-1' }, 'unsupported_charset'],
      ] as const
      for (const [headers, reason] of cases) {
        const res = await fetch(url, { method: 'POST', headers, body })
        expect(res.status).toBe(400)
        expect(parseInvalidBatchError(await res.json())).toEqual({
          ok: true,
          error: 'invalid_catalog_batch',
          reason,
        })
      }
      // Witness: the same body with plain headers is read and reaches the JWT.
      const plain = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      })
      expect(plain.status).toBe(401)
    })
  })

  it('answers 400 unreadable_body when the body read is aborted, before the JWT', async () => {
    const res = await postAborted('/api/v1/mcp-host/session-catalog/events', paddedBatch(1_024))
    expect(res.status).toBe(400)
    expect(parseInvalidBatchError(res.body)).toEqual({
      ok: true,
      error: 'invalid_catalog_batch',
      reason: 'unreadable_body',
    })
  })

  it('answers 400 invalid_json for a malformed body, without echoing it', async () => {
    await withApp(async port => {
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/mcp-host/session-catalog/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"hostEpoch": "secret-chat-title',
      })
      expect(res.status).toBe(400)
      const text = await res.text()
      expect(text).not.toContain('secret-chat-title')
      expect(parseInvalidBatchError(JSON.parse(text))).toEqual({
        ok: true,
        error: 'invalid_catalog_batch',
        reason: 'invalid_json',
      })
    })
  })
})

describe('createApp POST /api/v1/mcp-host/session-catalog/rebuild body cap', () => {
  const REBUILD_PATHS = [
    '/api/v1/mcp-host/session-catalog/rebuild',
    '/api/v1//mcp-host/session-catalog/rebuild',
    '/API/V1/MCP-HOST/SESSION-CATALOG/REBUILD',
    '/api/v1/mcp-host/session-catalog/rebuild/',
  ] as const
  for (const path of REBUILD_PATHS) {
    it(`answers 413 body_too_large past ${MAX_INGEST_BODY_BYTES} bytes before the JWT (${path})`, async () => {
      await withApp(async port => {
        const url = `http://127.0.0.1:${port}${path}`
        const atLimit = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: paddedPhase(MAX_INGEST_BODY_BYTES),
        })
        // At the cap the phase is read and validated, then the JWT is missing.
        expect(atLimit.status).toBe(401)

        const chunked = await postChunked(port, path, paddedPhase(MAX_INGEST_BODY_BYTES + 1))
        expect(chunked.status).toBe(413)
        expect(parseInvalidBatchError(chunked.body)).toEqual({
          ok: true,
          error: 'invalid_catalog_batch',
          reason: 'body_too_large',
        })
      })
    }, 30_000)
  }
})
