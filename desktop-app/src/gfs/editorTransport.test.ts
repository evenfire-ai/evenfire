import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fetchEditorContent } from './editorTransport.js'

const producer = JSON.parse(
  readFileSync(
    new URL('../../../control-api/test/fixtures/gfs/content-response.json', import.meta.url),
    'utf8'
  )
) as {
  status: number
  headers: Record<string, string>
  bodyBase64: string
}
const sourceBytes = Buffer.from(producer.bodyBase64, 'base64')
const url = 'https://api.example.test/api/v1/me/gfs/proxy/file'

describe('editor version-bound content', () => {
  it('rejects a partial HTTP response even when its length and version headers are otherwise valid', async () => {
    const fetcher = vi.fn(
      async () => new Response(sourceBytes, { status: 206, headers: producer.headers })
    )
    await expect(
      fetchEditorContent(url, 'fixture-token', new AbortController().signal, fetcher)
    ).rejects.toMatchObject({ code: 'invalid_metadata' })
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it('rejects a success response that carries partial-content metadata', async () => {
    const headers = new Headers(producer.headers)
    headers.set('content-range', `bytes 0-${sourceBytes.length - 1}/${sourceBytes.length + 1}`)
    const fetcher = vi.fn(async () => new Response(sourceBytes, { status: 200, headers }))
    await expect(
      fetchEditorContent(url, 'fixture-token', new AbortController().signal, fetcher)
    ).rejects.toMatchObject({ code: 'invalid_metadata' })
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it('classifies a refused redirect as inconclusive rather than a retryable network failure', async () => {
    const { classifyEditorReadFailure } = await import('./editorOutcome.js')
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.redirect === 'error') throw new TypeError('fetch failed')
      return new Response(null, {
        status: 302,
        headers: { location: 'https://other.example.test/' },
      })
    })
    let reason: unknown
    try {
      await fetchEditorContent(url, 'fixture-token', new AbortController().signal, fetcher)
    } catch (error) {
      reason = error
    }
    expect(classifyEditorReadFailure(reason, 'content')).toBe('inconclusive')
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it('does not follow a real HTTP redirect or classify it as retryable', async () => {
    const { classifyEditorReadFailure } = await import('./editorOutcome.js')
    const { resolveEditorResource } = await import('./editorTransport.js')
    let destinationRequests = 0
    const server = createServer((req, res) => {
      if (req.url === '/target') {
        destinationRequests++
        res.end('unexpected')
        return
      }
      res.writeHead(302, { location: '/target' })
      res.end()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const address = server.address() as AddressInfo
      let reason: unknown
      try {
        await fetchEditorContent(
          `http://${address.address}:${address.port}/source`,
          'fixture-token',
          new AbortController().signal
        )
      } catch (error) {
        reason = error
      }
      expect(classifyEditorReadFailure(reason, 'content')).toBe('inconclusive')
      reason = undefined
      try {
        await resolveEditorResource(
          `http://${address.address}:${address.port}`,
          `gfs://main/${'a'.repeat(32)}`,
          'fixture-token',
          new AbortController().signal
        )
      } catch (error) {
        reason = error
      }
      expect(classifyEditorReadFailure(reason, 'resolve')).toBe('inconclusive')
      expect(destinationRequests).toBe(0)
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close(error => (error ? reject(error) : resolve()))
      )
    }
  })

  it('returns the producer version and exact bytes with identity encoding and no redirects', async () => {
    const fetcher = vi.fn(
      async () => new Response(sourceBytes, { status: producer.status, headers: producer.headers })
    )
    const result = await fetchEditorContent(
      url,
      'fixture-token',
      new AbortController().signal,
      fetcher
    )
    expect(result.version).toBe(Number(producer.headers['X-Gfs-Version']))
    expect(Buffer.from(result.bytes)).toEqual(sourceBytes)
    expect(fetcher).toHaveBeenCalledWith(
      url,
      expect.objectContaining({
        redirect: 'manual',
        headers: { authorization: 'Bearer fixture-token', 'accept-encoding': 'identity' },
      })
    )
  })

  it('accepts a valid zero version and empty body', async () => {
    const headers = new Headers(producer.headers)
    headers.set('x-gfs-version', '0')
    headers.set('content-length', '0')
    const fetcher = vi.fn(async () => new Response(null, { headers }))
    await expect(
      fetchEditorContent(url, 'fixture-token', new AbortController().signal, fetcher)
    ).resolves.toEqual({
      version: 0,
      bytes: new Uint8Array(),
    })
  })

  it('rejects invalid metadata without waiting for a stalled body cancellation', async () => {
    const body = new ReadableStream({ cancel: () => new Promise<void>(() => {}) })
    const fetcher = vi.fn(async () => new Response(body, { headers: { 'content-length': '1' } }))
    await expect(
      fetchEditorContent(url, 'fixture-token', new AbortController().signal, fetcher)
    ).rejects.toThrow('invalid_metadata')
  }, 500)

  it('does not publish a truncated response', async () => {
    const headers = new Headers(producer.headers)
    headers.set('content-length', String(sourceBytes.length + 1))
    const fetcher = vi.fn(async () => new Response(sourceBytes, { headers }))
    await expect(
      fetchEditorContent(url, 'fixture-token', new AbortController().signal, fetcher)
    ).rejects.toThrow('incomplete_content')
  })

  it.each([
    ['x-gfs-version', null, 'invalid_metadata'],
    ['x-gfs-version', '-1', 'invalid_metadata'],
    ['x-gfs-version', '9007199254740992', 'invalid_metadata'],
    ['content-length', null, 'invalid_metadata'],
    ['content-length', '3', 'invalid_metadata'],
    ['content-length', '2097153', 'content_too_large'],
    ['content-encoding', 'gzip', 'unsupported_encoding'],
    ['content-encoding', 'identity, gzip', 'unsupported_encoding'],
  ])('rejects untrusted %s metadata %s', async (name, value, code) => {
    const headers = new Headers(producer.headers)
    if (value === null) headers.delete(name)
    else headers.set(name, value)
    const fetcher = vi.fn(async () => new Response(sourceBytes, { status: 200, headers }))
    await expect(
      fetchEditorContent(url, 'fixture-token', new AbortController().signal, fetcher)
    ).rejects.toMatchObject({ code })
    expect(fetcher).toHaveBeenCalledOnce()
  })
})

describe('editor conditional write basis', () => {
  it('accepts zero and safe integers but refuses absent or coerced conditions', async () => {
    const { isEditorIfMatch } = await import('./editorTransport.js')
    for (const accepted of [0, 1, Number.MAX_SAFE_INTEGER])
      expect(isEditorIfMatch(accepted)).toBe(true)
    for (const rejected of [
      undefined,
      null,
      '0',
      -1,
      1.5,
      NaN,
      Infinity,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(isEditorIfMatch(rejected)).toBe(false)
    }
  })
})

describe('editor route construction', () => {
  it('keeps the exact configured prefix and refuses suffixes hidden by query or fragment', async () => {
    const { editorRouteUrl } = await import('./editorTransport.js')
    const path = '/api/v1/me/gfs/resolve?uri=gfs%3A%2F%2Fmain%2Ffile'
    expect(editorRouteUrl('https://api.example.test/prefix', path)).toBe(
      `https://api.example.test/prefix${path}`
    )
    expect(() => editorRouteUrl('https://api.example.test/prefix#anchor', path)).toThrow(
      'invalid_editor_route'
    )
    expect(() => editorRouteUrl('https://api.example.test/prefix?query=1', path)).toThrow(
      'invalid_editor_route'
    )
  })
})

describe('editor canonical resolve', () => {
  it('does not admit a producer-shaped resource from an unexpected success status', async () => {
    const { resolveEditorResource } = await import('./editorTransport.js')
    const fetcher = vi.fn(
      async () => new Response(JSON.stringify({ ok: true, data: {} }), { status: 201 })
    )
    await expect(
      resolveEditorResource(
        'https://api.example.test',
        `gfs://main/${'a'.repeat(32)}`,
        'fixture-token',
        new AbortController().signal,
        fetcher
      )
    ).rejects.toMatchObject({ code: 'invalid_metadata' })
    expect(fetcher).toHaveBeenCalledOnce()
  })
  it('returns the actual GFS producer resource on the exact route without redirects', async () => {
    const { toView } = await import('../../../gfs-controller/src/api/read.js')
    const { resolveEditorResource } = await import('./editorTransport.js')
    // This row is copied from the GFS serving producer test.
    const view = toView({
      resourceId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      drive: 'main',
      parentResourceId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      name: 'report.pdf',
      kind: 'file',
      pathCache: '/docs/report.pdf',
      version: 2,
      bytes: 11,
      blobKey: null,
      contentSha256: null,
      deletedAt: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    const fetcher = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true, data: view }), {
          headers: { 'content-type': 'application/json' },
        })
    )
    const signal = new AbortController().signal
    await expect(
      resolveEditorResource(
        'https://api.example.test/prefix',
        view.gfsUri,
        'fixture-token',
        signal,
        fetcher
      )
    ).resolves.toEqual(view)
    expect(fetcher).toHaveBeenCalledOnce()
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ redirect: 'manual' })
    await expect(
      resolveEditorResource(
        'https://api.example.test/prefix',
        `gfs://main/${'b'.repeat(32)}`,
        'fixture-token',
        signal,
        fetcher
      )
    ).rejects.toThrow('invalid_editor_resolve')
  })

  it('rejects a malformed resource ID even when removing hyphens yields the expected ID', async () => {
    const { toView } = await import('../../../gfs-controller/src/api/read.js')
    const { resolveEditorResource } = await import('./editorTransport.js')
    const view = toView({
      resourceId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      drive: 'main',
      parentResourceId: null,
      name: 'note.txt',
      kind: 'file',
      pathCache: '/note.txt',
      version: 1,
      bytes: 0,
      blobKey: null,
      contentSha256: null,
      deletedAt: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    const fetcher = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ ok: true, data: { ...view, resourceId: `-${view.resourceId}` } })
        )
    )
    await expect(
      resolveEditorResource(
        'https://api.example.test',
        view.gfsUri,
        'fixture-token',
        new AbortController().signal,
        fetcher
      )
    ).rejects.toThrow('invalid_editor_resolve')
  })
})

describe('editor conditional replacement transport', () => {
  it('dispatches the real in-memory replace path once with ifMatch zero and redirect refusal', async () => {
    const { GfsClient } = await import('./uriHandler.js')
    const { toView } = await import('../../../gfs-controller/src/api/read.js')
    const view = toView({
      resourceId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      drive: 'main',
      parentResourceId: null,
      name: 'note.txt',
      kind: 'file',
      pathCache: '/note.txt',
      version: 1,
      bytes: 11,
      blobKey: null,
      contentSha256: null,
      deletedAt: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    const requestJson = vi.fn(async () => ({ ok: true, data: view }))
    const client = new GfsClient({
      baseUrl: 'https://api.example.test',
      requestJson: requestJson as never,
      fetchBytes: vi.fn(),
    })
    const signal = new AbortController().signal
    const actual = await client.replaceEditorFile(
      {
        resourceId: view.resourceId,
        drive: view.drive,
        encodedData: producer.bodyBase64,
        ifMatch: 0,
      },
      'fixture-token',
      signal,
      1500
    )
    expect(actual).toEqual(view)
    expect(requestJson).toHaveBeenCalledOnce()
    expect(requestJson).toHaveBeenCalledWith(
      'PUT',
      expect.stringContaining('/content?drive=main'),
      expect.objectContaining({
        body: { contentBase64: producer.bodyBase64, ifMatch: 0 },
        token: 'fixture-token',
        signal,
        timeoutMs: 1500,
        redirect: 'error',
      })
    )
  })

  it('does not call the transport for invalid or missing conditions', async () => {
    const { GfsClient } = await import('./uriHandler.js')
    const requestJson = vi.fn()
    const client = new GfsClient({
      baseUrl: 'https://api.example.test',
      requestJson: requestJson as never,
      fetchBytes: vi.fn(),
    })
    for (const ifMatch of [
      undefined,
      null,
      '0',
      -1,
      1.5,
      NaN,
      Infinity,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      await expect(
        client.replaceEditorFile(
          { resourceId: 'fixture-resource', encodedData: '', ifMatch } as never,
          'fixture-token',
          new AbortController().signal,
          1000
        )
      ).rejects.toThrow('invalid_editor_condition')
    }
    expect(requestJson).not.toHaveBeenCalled()
  })
})
