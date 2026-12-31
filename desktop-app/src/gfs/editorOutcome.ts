import { ApiError } from '../httpClient.js'
import { SESSION_UNCONFIRMED_REASON, SessionUnconfirmedError } from '../sessionUnconfirmed.js'
import { EditorTextError } from './editorTextCodec.js'
import { EditorContentError } from './editorTransport.js'

export type EditorSaveTarget = { resourceId: string; drive: string; ifMatch: number; bytes: number }
export type EditorSaveOutcome =
  | { kind: 'saved'; version: number; authorityTupleCurrent?: boolean }
  | { kind: 'refused'; reason?: typeof SESSION_UNCONFIRMED_REASON }
  | {
      kind:
        | 'success_unverified'
        | 'unknown'
        | 'conflict'
        | 'not_found'
        | 'deleted'
        | 'unsupported_type'
        | 'invalid'
        | 'too_large'
    }

function normalizedResourceId(value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    !/^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(value)
  )
    return null
  return value.replace(/-/g, '').toLowerCase()
}

/** Classify only a complete original-route result; no body or error prose crosses this boundary. */
export function classifyEditorSave(
  result: PromiseSettledResult<unknown>,
  target: EditorSaveTarget,
  originalRouteVerified: boolean
): EditorSaveOutcome {
  // The server refused the token, so it wrote nothing.
  if (result.status === 'rejected' && result.reason instanceof SessionUnconfirmedError)
    return { kind: 'refused', reason: SESSION_UNCONFIRMED_REASON }
  if (!originalRouteVerified) return { kind: 'unknown' }
  if (result.status === 'fulfilled') {
    const value =
      result.value && typeof result.value === 'object' && !Array.isArray(result.value)
        ? (result.value as Record<string, unknown>)
        : null
    if (!value) return { kind: 'unknown' }
    const id = normalizedResourceId(value.resourceId)
    const expectedId = normalizedResourceId(target.resourceId)
    const rid = typeof value.rid === 'string' && /^[0-9a-f]{32}$/.test(value.rid) ? value.rid : null
    const uri =
      typeof value.gfsUri === 'string'
        ? /^gfs:\/\/([^/]+)\/([0-9a-f]{32})$/.exec(value.gfsUri)
        : null
    if (
      (id && id !== expectedId) ||
      (rid && rid !== expectedId) ||
      (typeof value.drive === 'string' && value.drive !== target.drive) ||
      (uri && (uri[1] !== target.drive || uri[2] !== expectedId))
    )
      return { kind: 'unknown' }
    const expectedVersion = target.ifMatch + 1
    if (
      !id ||
      !expectedId ||
      !rid ||
      !uri ||
      value.drive !== target.drive ||
      value.kind !== 'file' ||
      !Number.isSafeInteger(expectedVersion) ||
      value.version !== expectedVersion ||
      value.bytes !== target.bytes
    ) {
      return { kind: 'success_unverified' }
    }
    return { kind: 'saved', version: expectedVersion }
  }
  if (!(result.reason instanceof ApiError)) return { kind: 'unknown' }
  let envelope: unknown
  try {
    envelope = JSON.parse(result.reason.bodyText)
  } catch {
    // A malformed body cannot prove a pre-mutation refusal.
    return { kind: 'unknown' }
  }
  if (
    !envelope ||
    typeof envelope !== 'object' ||
    !('ok' in envelope) ||
    envelope.ok !== false ||
    !('error' in envelope) ||
    !envelope.error ||
    typeof envelope.error !== 'object'
  )
    return { kind: 'unknown' }
  const error = envelope.error as { code?: unknown; reason?: unknown; message?: unknown }
  if (typeof error.message !== 'string') return { kind: 'unknown' }
  const status = result.reason.status
  if (status === 412 && error.code === 'precondition_failed') return { kind: 'conflict' }
  if (status === 404 && error.code === 'not_found') return { kind: 'not_found' }
  if (status === 410 && error.code === 'gone' && error.reason === 'resource_deleted')
    return { kind: 'deleted' }
  if (status === 409 && error.code === 'is_a_directory') return { kind: 'unsupported_type' }
  if (
    (status === 401 && error.code === 'unauthorized') ||
    (status === 403 && error.code === 'forbidden')
  )
    return { kind: 'refused' }
  if (status === 400 && error.code === 'path_invalid') return { kind: 'invalid' }
  if (status === 413 && error.code === 'payload_too_large') return { kind: 'too_large' }
  if (status === 422 && error.code === 'checksum_mismatch') return { kind: 'refused' }
  return { kind: 'unknown' }
}

export type EditorSaveResult =
  | EditorSaveOutcome
  | { kind: 'no_launch'; reason?: string }
  | { kind: 'stale' }

export type EditorReadFailure =
  | 'session_expired'
  | 'not_found'
  | 'deleted'
  | 'unsupported_type'
  | 'denied'
  | 'retryable'
  | 'inconclusive'
  | 'content_too_large'
  | 'invalid_utf8'
  | 'unsupported_newlines'

/** Call only for a still-current request made on a verified original editor route. */
export function classifyEditorReadFailure(
  error: unknown,
  route: 'resolve' | 'content'
): EditorReadFailure {
  if (error instanceof SessionUnconfirmedError) return 'retryable'
  if (error instanceof ApiError) {
    if (error.status === 401) return 'session_expired'
    if (error.status === 429 || (error.status >= 500 && error.status <= 599)) return 'retryable'
    let body: unknown
    try {
      body = JSON.parse(error.bodyText)
    } catch {
      // An undecodable response cannot establish resource or authority evidence.
      return 'inconclusive'
    }
    if (!body || typeof body !== 'object' || !('error' in body)) return 'inconclusive'
    const detail = body.error
    if (
      error.status === 403 &&
      (detail === 'desktop_user_retired' || detail === 'gfs_operator_link_invalid')
    )
      return 'session_expired'
    if (!('ok' in body) || body.ok !== false || !detail || typeof detail !== 'object')
      return 'inconclusive'
    const value = detail as { code?: unknown; reason?: unknown; message?: unknown }
    if (typeof value.message !== 'string') return 'inconclusive'
    if (error.status === 403 && value.code === 'forbidden') return 'denied'
    if (error.status === 404 && value.code === 'not_found') return 'not_found'
    if (error.status === 410 && value.code === 'gone' && value.reason === 'resource_deleted')
      return 'deleted'
    if (route === 'content' && error.status === 409 && value.code === 'is_a_directory')
      return 'unsupported_type'
    return 'inconclusive'
  }
  if (error instanceof EditorContentError || error instanceof EditorTextError) {
    const code = error.code
    if (code === 'content_too_large' || code === 'invalid_utf8' || code === 'unsupported_newlines')
      return code
    if (code === 'incomplete_content') return 'retryable'
  }
  if (
    error instanceof TypeError ||
    (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))
  )
    return 'retryable'
  return 'inconclusive'
}

export type EditorResolveResult =
  | { kind: 'no_launch' | 'expired' | 'stale' }
  | { kind: 'failure'; reason: EditorReadFailure }
  | { kind: 'resolved'; resource: import('./uriHandler.js').ResolvedGfsResource }

export type EditorPreviewResolveResult = {
  legacy:
    | { kind: 'resolved'; resource: import('./uriHandler.js').ResolvedGfsResource }
    | { kind: 'error'; message: string }
  editorEvidence: 'session_expired' | null
}

export type EditorReadResult =
  | { kind: 'no_launch' | 'expired' | 'stale' }
  | { kind: 'failure'; reason: EditorReadFailure }
  | {
      kind: 'content'
      resource: import('./uriHandler.js').ResolvedGfsResource
      version: number
      bytes: Uint8Array
      text: string
      codec: import('./editorTextCodec.js').EditorTextCodec
    }
