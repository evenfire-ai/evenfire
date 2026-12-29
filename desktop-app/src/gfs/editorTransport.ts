import { ApiError } from '../httpClient.js'
import { editorRouteUrl } from './editorAuthority.js'
import { MAX_EDITOR_BYTES } from './editorPolicy.js'
import { type ResolvedGfsResource, parseGfsUri } from './uriHandler.js'

export { editorRouteUrl, isEditorIfMatch } from './editorAuthority.js'

export class EditorContentError extends Error {
  constructor(
    readonly code:
      | 'invalid_metadata'
      | 'content_too_large'
      | 'unsupported_encoding'
      | 'incomplete_content'
  ) {
    super(code)
    this.name = 'EditorContentError'
  }
}

function nonnegativeSafeInteger(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value)) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
}

/** Fetch one version-bound editor body. The caller owns the original request deadline. */
export async function fetchEditorContent(
  url: string,
  token: string,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch
): Promise<{ version: number; bytes: Uint8Array }> {
  const response = await fetcher(url, {
    headers: { authorization: `Bearer ${token}`, 'accept-encoding': 'identity' },
    signal,
    // Observe redirects without following them so they are not mistaken for retryable network failures.
    redirect: 'manual',
  })
  if (response.status >= 300 && response.status < 400) {
    void response.body?.cancel().catch(() => undefined)
    throw new EditorContentError('invalid_metadata')
  }
  if (!response.ok) {
    throw new ApiError(
      'gfs editor download failed',
      response.status,
      await response.text(),
      response.headers.get('retry-after')
    )
  }
  if (response.status !== 200 || response.headers.has('content-range')) {
    void response.body?.cancel().catch(() => undefined)
    throw new EditorContentError('invalid_metadata')
  }
  const version = nonnegativeSafeInteger(response.headers.get('x-gfs-version'))
  const length = nonnegativeSafeInteger(response.headers.get('content-length'))
  const encoding = response.headers.get('content-encoding')
  const invalid =
    version === null || length === null
      ? 'invalid_metadata'
      : length > MAX_EDITOR_BYTES
        ? 'content_too_large'
        : encoding !== null && encoding.trim().toLowerCase() !== 'identity'
          ? 'unsupported_encoding'
          : null
  if (invalid) {
    // Cancellation is best-effort: a hostile stream must not delay the terminal result.
    void response.body?.cancel().catch(() => undefined)
    throw new EditorContentError(invalid)
  }
  // The guard above rejects null and oversized values before any body is read.
  if (version === null || length === null) throw new EditorContentError('invalid_metadata')
  const reader = response.body?.getReader()
  if (!reader) {
    if (length !== 0) throw new EditorContentError('incomplete_content')
    return { version, bytes: new Uint8Array() }
  }
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > length) {
        // A stalled cancellation must not prevent this invalid response from settling.
        void reader.cancel().catch(() => undefined)
        throw new EditorContentError('invalid_metadata')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  if (total !== length) throw new EditorContentError('incomplete_content')
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { version, bytes }
}

/** Resolve through the editor's exact original route; callers establish current authority. */
export async function resolveEditorResource(
  restRouteBase: string,
  uri: string,
  token: string,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch
): Promise<ResolvedGfsResource> {
  const parsed = parseGfsUri(uri)
  const route = `/api/v1/me/gfs/resolve?uri=${encodeURIComponent(uri)}`
  const response = await fetcher(editorRouteUrl(restRouteBase, route), {
    method: 'GET',
    headers: { authorization: `Bearer ${token}` },
    signal,
    redirect: 'manual',
  })
  if (response.status >= 300 && response.status < 400) {
    void response.body?.cancel().catch(() => undefined)
    throw new EditorContentError('invalid_metadata')
  }
  const raw = await response.text()
  if (!response.ok)
    throw new ApiError(
      'gfs editor resolve failed',
      response.status,
      raw,
      response.headers.get('retry-after')
    )
  if (response.status !== 200) throw new EditorContentError('invalid_metadata')
  let envelope: unknown
  try {
    envelope = JSON.parse(raw)
  } catch {
    throw new Error('invalid_editor_resolve')
  }
  if (
    !envelope ||
    typeof envelope !== 'object' ||
    !('ok' in envelope) ||
    envelope.ok !== true ||
    !('data' in envelope) ||
    !envelope.data ||
    typeof envelope.data !== 'object'
  )
    throw new Error('invalid_editor_resolve')
  const resource = envelope.data as Record<string, unknown>
  const rid = typeof resource.rid === 'string' ? resource.rid : ''
  const resourceId = typeof resource.resourceId === 'string' ? resource.resourceId : ''
  if (
    resource.drive !== parsed.drive ||
    !/^[0-9a-f]{32}$/.test(rid) ||
    (parsed.rid !== null && parsed.rid !== rid) ||
    !/^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(
      resourceId
    ) ||
    resourceId.replace(/-/g, '').toLowerCase() !== rid ||
    resource.gfsUri !== `gfs://${parsed.drive}/${rid}` ||
    typeof resource.name !== 'string' ||
    (resource.kind !== 'file' && resource.kind !== 'directory') ||
    typeof resource.version !== 'number' ||
    !Number.isSafeInteger(resource.version) ||
    resource.version < 0 ||
    typeof resource.bytes !== 'number' ||
    !Number.isSafeInteger(resource.bytes) ||
    resource.bytes < 0
  ) {
    throw new Error('invalid_editor_resolve')
  }
  return resource as unknown as ResolvedGfsResource
}
