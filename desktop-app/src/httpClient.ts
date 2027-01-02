import { config } from './config.js'
import { boundedErrorExcerpt, hostAccessDenialMessage } from './upstreamErrors.js'

export class ApiError extends Error {
  status: number
  bodyText: string
  retryAfter?: string

  constructor(message: string, status: number, bodyText: string, retryAfter?: string | null) {
    super(message)
    this.status = status
    this.bodyText = bodyText
    if (retryAfter) this.retryAfter = retryAfter
  }
}

const TRANSIENT_RETRY_DELAY_MS = 250

/**
 * Wrap an optional caller signal with the app-wide client timeout
 * (`config.requestTimeoutMs`, 60s). Exported so the raw-`fetch` methods in
 * `rpcProxyClient` (sessions/approvals/cancel) get the SAME client-side bound as
 * every `requestJson` call — a hung rpc-proxy no longer leaves them pending
 * forever (spec-v2 §4.5-6 / GAP-D3).
 *
 * Built on `AbortSignal.timeout` (matching `authClient.ts`) rather than a manual
 * `setTimeout`: the runtime owns the timer (unref'd, self-collected once the
 * signal is unreachable), so there is no owned handle to leak on the happy path,
 * AND — unlike a `clearTimeout`-on-fetch-settle wrapper — the bound stays armed
 * through the FULL request lifecycle, covering a rpc-proxy that streams headers
 * then stalls the response body (security review, M8 follow-up).
 */
export function withTimeout(signal?: AbortSignal, timeoutMs?: number): AbortSignal {
  // A caller may pass a longer per-call deadline (e.g. GFS uploads) than the
  // app-wide default; fall back to config.requestTimeoutMs otherwise.
  const effectiveTimeoutMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : config.requestTimeoutMs
  const timeout = AbortSignal.timeout(effectiveTimeoutMs)
  if (!signal) return timeout
  // Abort on whichever fires first (caller cancellation OR timeout).
  return AbortSignal.any([signal, timeout])
}

function getErrorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return ''
  const record = error as { code?: unknown; cause?: { code?: unknown } }
  return String(record.cause?.code || record.code || '')
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as { name?: unknown; message?: unknown }
  const name = String(record.name || '')
  const message = String(record.message || '').toLowerCase()
  return name === 'AbortError' || message.includes('aborted')
}

function isTransientNetworkError(error: unknown): boolean {
  if (error instanceof ApiError || isAbortError(error)) {
    return false
  }

  const code = getErrorCode(error)
  if (
    code === 'ECONNRESET' ||
    // Local port-forwards can briefly refuse a socket while kubectl tears down
    // and rebinds the local listener. Retry that case once, then surface the
    // error normally if the endpoint is still unavailable.
    code === 'ECONNREFUSED' ||
    code === 'EPIPE' ||
    code === 'UND_ERR_SOCKET' ||
    code === 'UND_ERR_CONNECT_TIMEOUT'
  ) {
    return true
  }

  const message =
    error instanceof Error ? error.message.toLowerCase() : String(error || '').toLowerCase()
  return (
    message.includes('socket hang up') ||
    message.includes('fetch failed') ||
    message.includes('network error')
  )
}

/**
 * Sends one request with the session token it hands over. Every call reads the token again, so an
 * operation that makes several requests, or repeats one, calls it once per request and never keeps
 * the token: a token that a renewal replaced ends the whole session when it is presented late.
 */
export type SessionSend = <T>(
  request: (sessionToken: string) => Promise<T>,
  options?: SessionSendOptions
) => Promise<T>

export type SessionSendOptions = {
  /**
   * Size of the request's body. A large one may still be on its way when the server checks the
   * token, so main does not replace the token meanwhile.
   */
  bodyBytes?: number
  /** Also ends the waits before and after the request: for a token, and for what a 401 means. */
  signal?: AbortSignal
}

/** Room for the other fields of a JSON body whose size is that of one base64 field. */
const JSON_FIELDS_BYTES = 1024

/** `bodyBytes` of a JSON body that carries a file as `encodedData`. */
export const encodedBodyBytes = (encodedData: string): number =>
  encodedData.length + JSON_FIELDS_BYTES

async function sleep(ms: number): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Stringify an API error value for the ApiError message. Enveloped errors are
 * objects like `{ code: 'forbidden', message: 'not authorized…' }` — plain
 * `String()` on those yields "[object Object]", hiding the actual reason.
 */
function errorMessageFrom(error: unknown): string {
  if (typeof error === 'string') return error
  if (error && typeof error === 'object') {
    const { code, message } = error as { code?: unknown; message?: unknown }
    const parts = [code, message].filter(
      (value): value is string => typeof value === 'string' && value.length > 0
    )
    if (parts.length > 0) return parts.join(': ')
    try {
      return JSON.stringify(error)
    } catch {
      return '[object Object]'
    }
  }
  return String(error)
}

export async function requestJson<T>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'HEAD' | 'DELETE',
  url: string,
  options?: {
    token?: string
    body?: unknown
    headers?: Record<string, string>
    signal?: AbortSignal
    /** Per-call deadline override (ms); defaults to config.requestTimeoutMs. */
    timeoutMs?: number
    /** Editor operations must retain original-route response evidence. */
    redirect?: 'error'
    /** Optional Main-only provenance for the existing request; does not change its redirect policy. */
    observeResponse?: (originalRoute: boolean, status: number) => void
  }
): Promise<T> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(options?.headers ?? {}),
  }
  if (options?.token) {
    headers.authorization = `Bearer ${options.token}`
  }

  const response = await fetch(url, {
    method,
    headers,
    body: options?.body === undefined ? undefined : JSON.stringify(options.body),
    signal: withTimeout(options?.signal, options?.timeoutMs),
    ...(options?.redirect ? { redirect: options.redirect } : {}),
  })

  options?.observeResponse?.(
    !response.redirected && response.url === new URL(url).href,
    response.status
  )

  const raw = await response.text()
  if (!response.ok) {
    const retryAfter = response.headers.get('retry-after')
    const hostAccessMessage = hostAccessDenialMessage(response.status, raw)
    if (hostAccessMessage) {
      throw new ApiError(hostAccessMessage, response.status, raw, retryAfter)
    }
    let msg = raw || response.statusText
    try {
      const parsed = JSON.parse(raw) as { error?: unknown; message?: unknown }
      if (parsed.error) msg = errorMessageFrom(parsed.error)
      if (parsed.message) msg = `${msg} - ${String(parsed.message)}`
    } catch {
      // Keep raw text as message.
    }
    // The full body stays on `bodyText`; the message carries a bounded excerpt.
    throw new ApiError(
      `${response.status} ${response.statusText}: ${boundedErrorExcerpt(msg)}`,
      response.status,
      raw,
      retryAfter
    )
  }

  if (!raw) return {} as T
  return JSON.parse(raw) as T
}

/**
 * Runs `send`, and once more if the network failed. It repeats the whole send rather than the bare
 * request, so that the second one goes out with the session token and URL of its own moment.
 */
export async function retryTransientOnce<T>(send: () => Promise<T>): Promise<T> {
  try {
    return await send()
  } catch (error) {
    if (!isTransientNetworkError(error)) throw error
    await sleep(TRANSIENT_RETRY_DELAY_MS)
    return send()
  }
}
