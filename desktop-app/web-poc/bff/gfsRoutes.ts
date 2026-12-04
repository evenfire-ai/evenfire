import type { IncomingMessage, ServerResponse } from 'node:http'
import { delegationAffordances } from '../../src/gfs/delegation.js'
import { GFS_PREVIEW_MAX_BYTES } from '../../src/gfs/previewLimits.js'
import { GfsClient, parseSubjectKey } from '../../src/gfs/uriHandler.js'
import { createGfsWatchClient } from '../../src/gfs/watchClient.js'
import { ApiError } from '../../src/httpClient.js'
import { controlGfsUpload, stageGfsUpload } from './gfsUploads.js'

const watches = new Map<
  string,
  {
    sid: string
    client: ReturnType<typeof createGfsWatchClient>
    owner: {
      id: number
      isDestroyed(): boolean
      mainFrameToken(): string
      send(event: unknown): void
    }
    close(): void
  }
>()
let ownerId = 0
export function closeGfsWatches(sid: string): void {
  for (const watch of watches.values()) if (watch.sid === sid) watch.close()
}

async function handleGfsRouteInner(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  context: {
    sid: string
    token: string
    client: GfsClient
    baseUrl: () => string
    assertCurrent: () => void
    readBody: () => Promise<Record<string, any>>
    json: (value: unknown) => void
  }
): Promise<void> {
  const { client, token, json } = context
  const port = process.env.WEB_POC_PORT || process.env.PORT || '8888'
  const allowed = new Set([`http://localhost:${port}`, `http://127.0.0.1:${port}`])
  if (
    req.headers['sec-fetch-site'] === 'cross-site' ||
    (req.headers.origin && !allowed.has(req.headers.origin))
  )
    throw new ApiError('Cross-origin file request denied.', 403, '')
  if (
    req.method === 'POST' &&
    !url.pathname.endsWith('/upload-source') &&
    !req.headers['content-type']?.startsWith('application/json')
  )
    throw new ApiError('JSON body required.', 415, '')
  const route = url.pathname.slice('/bff/gfs/'.length)
  if (req.method === 'GET' && route === 'watch') {
    const id = url.searchParams.get('id') || ''
    if (!/^[\w-]{1,80}$/.test(id) || watches.has(id))
      throw new ApiError('Invalid watch id.', 400, '')
    const watchClient = createGfsWatchClient({
      baseUrl: context.baseUrl,
      readHopDepth: () => 0,
      onSessionExpiredVerdict: () => {},
      log: { warn: () => {}, error: () => {} },
    })
    let closed = false
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    })
    res.flushHeaders()
    const owner = {
      id: ++ownerId,
      isDestroyed: () => closed,
      mainFrameToken: () => id,
      send: (event: unknown) => {
        if (!closed) res.write(`data: ${JSON.stringify(event)}\n\n`)
      },
    }
    const heartbeat = setInterval(() => {
      if (!closed) res.write(': keepalive\n\n')
    }, 15000)
    const close = () => {
      if (closed) return
      closed = true
      clearInterval(heartbeat)
      watchClient.dispose()
      watches.delete(id)
      res.end()
    }
    watches.set(id, { sid: context.sid, client: watchClient, owner, close })
    res.on('close', close)
    watchClient.onSessionToken(token)
    // The browser submits the current priority list only after SSE is open.
    res.write(`data: ${JSON.stringify({ type: 'web.ready' })}\n\n`)
    return
  }
  if (req.method === 'POST' && route === 'upload-source') {
    if (req.headers['content-type'] !== 'application/octet-stream')
      throw new ApiError('Binary file required.', 415, '')
    return json(
      await stageGfsUpload(req, url, {
        sid: context.sid,
        token,
        baseUrl: context.baseUrl(),
        assertCurrent: context.assertCurrent,
        authorize: async (id, drive) => {
          const authority = await client.affordances(id, token, drive)
          if (!authority.isOperator && !authority.held.includes('write'))
            throw new ApiError('Write permission is required.', 403, '')
        },
      })
    )
  }
  if (req.method !== 'POST') throw new ApiError('Method not allowed.', 405, '')
  const body = await context.readBody()
  if (route.startsWith('upload-')) return json(await controlGfsUpload(context.sid, route, body))
  if (route === 'watch-subscriptions' || route === 'watch-close') {
    const watch = watches.get(body.id)
    if (!watch || watch.sid !== context.sid) throw new ApiError('Watch not found.', 404, '')
    if (route === 'watch-close') {
      watch.close()
      return json({ ok: true })
    }
    watch.client.onSessionToken(token)
    return json(watch.client.setSubscriptions(watch.owner, body.request, body.id))
  }
  switch (route) {
    case 'delete':
      return json(
        await client.deleteResource(
          { resourceId: body.resourceId, drive: body.drive, ifMatch: body.ifMatch },
          token
        )
      )
    case 'affordances': {
      const held = await client.affordances(body.resourceId, token, body.drive)
      if (!Array.isArray(held.held)) throw new Error('Invalid file permissions response.')
      return json(delegationAffordances(new Set(held.held), held.isOperator))
    }
    case 'download':
    case 'preview': {
      const limit = body.maxBytes ?? GFS_PREVIEW_MAX_BYTES
      if (!Number.isSafeInteger(limit) || limit <= 0 || limit > GFS_PREVIEW_MAX_BYTES)
        throw new ApiError('Invalid download limit.', 400, '')
      const abort = new AbortController()
      res.on('close', () => abort.abort())
      const download = await client.download(String(body.uri), token, {
        maxBytes: limit,
        signal: abort.signal,
      })
      // Binary payload avoids base64 inflation; metadata is a separate header.
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'cache-control': 'no-store',
        'x-gfs-resource': encodeURIComponent(JSON.stringify(download.resource)),
        'x-content-type-options': 'nosniff',
      })
      res.end(Buffer.from(download.bytes))
      return
    }
    case 'list-grants':
      return json(await client.listGrants(body, token))
    case 'list-shares':
      return json(await client.listShares(body, token))
    case 'grant':
      await client.grant(
        {
          resourceId: body.resourceId,
          drive: body.drive,
          subjects: body.subjectKeys.map(parseSubjectKey),
          permissions: body.bits,
          inherit: body.inherit ?? true,
        },
        token
      )
      return json({ ok: true })
    case 'create-share':
      await client.createShare(
        {
          resourceId: body.resourceId,
          drive: body.drive,
          subjects: body.subjectKeys.map(parseSubjectKey),
          permissions: ['read'],
          includeDescendants: true,
        },
        token
      )
      return json({ ok: true })
    case 'revoke-grant':
      await client.revokeGrant(body.id, token)
      return json({ ok: true })
    case 'revoke-share':
      await client.revokeShare(body.id, token)
      return json({ ok: true })
    default:
      throw new ApiError('Unknown file operation.', 404, '')
  }
}

export async function handleGfsRoute(
  ...args: Parameters<typeof handleGfsRouteInner>
): Promise<void> {
  try {
    await handleGfsRouteInner(...args)
  } catch (error) {
    const cause = error instanceof Error ? error.cause : null
    if (cause instanceof ApiError)
      throw new ApiError(
        error instanceof Error ? error.message : cause.message,
        cause.status,
        cause.bodyText
      )
    throw error
  }
}
