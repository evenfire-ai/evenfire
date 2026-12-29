import { config } from './config.js'
import { currentExternalClientIp } from './requestContext.js'

type RequestMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

function addExternalClientIdentity(headers: Record<string, string>): void {
  const clientIp = currentExternalClientIp()
  if (clientIp) headers['x-external-client-ip'] = clientIp
}

// Response headers are an API contract only where a caller can safely act on
// them. In particular, never relay Set-Cookie, server identity, CORS, or
// arbitrary proxy headers from the internal control-api boundary.
export class ControlApiError extends Error {
  status: number
  body: unknown
  headers: Record<string, string>
  constructor(
    message: string,
    status: number,
    body: unknown,
    responseHeaders: Record<string, string> = {}
  ) {
    super(message)
    this.name = 'ControlApiError'
    this.status = status
    this.body = body
    this.headers = responseHeaders
  }

  get code(): string | null {
    const body = this.body
    if (
      body !== null &&
      typeof body === 'object' &&
      'error' in body &&
      typeof body.error === 'string'
    ) {
      return body.error
    }
    return null
  }
}

/**
 * The 502 this client answers when an upstream body does not parse as JSON. A
 * 502 control-api itself sends parses, so callers that give a meaning to the
 * status can tell the two apart; `upstreamStatus` is the status that came back.
 */
export class ControlApiNonJsonResponseError extends ControlApiError {
  constructor(
    message: string,
    readonly upstreamStatus: number,
    responseHeaders: Record<string, string>
  ) {
    super(
      message,
      502,
      { error: 'Upstream returned non-JSON body', status: upstreamStatus },
      responseHeaders
    )
  }
}

/**
 * control-api sends the public `401 {error:{code:'invalid_session'}}` envelope from
 * `/external/users/:id/me` and the `/external/auth/*` session routes; `/external/auth/verify`
 * is the exception and answers a bare 401. Every route behind
 * its `requireValidExternalSessionToken` (`/external/users/*` except `/me`,
 * `/external/teams/*`, `/external/members/*` and the other session-plane routes) answers
 * an ended session with a bare 401. The refusal of this edge's own credential, which
 * control-api sends with that same body, is never a 401 here
 * (ControlApiCredentialRefusedError).
 */
export function isControlApiInvalidSession(error: unknown): error is ControlApiError {
  if (!(error instanceof ControlApiError) || error.status !== 401) return false
  const body = error.body
  if (body === null || typeof body !== 'object' || !('error' in body)) return false
  const envelope = body.error
  return (
    typeof envelope === 'object' &&
    envelope !== null &&
    'code' in envelope &&
    envelope.code === 'invalid_session'
  )
}

/**
 * control-api's internal-service gate (control-api/src/middleware/internalServiceAuth.ts) marks
 * every refusal of a caller's own service credential with this header and value, beside the bare
 * `401 {"error":"Unauthorized"}` a route also sends for an ended session or a missing account.
 */
const INTERNAL_SERVICE_AUTH_REFUSAL_HEADER = 'x-internal-service-auth-refusal'
const INTERNAL_SERVICE_CREDENTIAL_REJECTED = 'service_credential_rejected'

/**
 * control-api refused this edge's own service credential. That is an outage of the edge, which
 * signing in again cannot fix, so routes see the 503 of an unavailable authority: read as a 401
 * it would end sessions that are still valid. `upstreamStatus` is the status that came back.
 */
export class ControlApiCredentialRefusedError extends ControlApiError {
  readonly upstreamStatus = 401
  constructor() {
    super(
      "Control API refused this edge's service credential",
      503,
      { error: 'authority_unavailable' },
      { 'retry-after': '2', 'cache-control': 'no-store' }
    )
  }
}

/**
 * Every call to a control-api route that checks the service credential passes its response
 * here first. The cause is logged here because past this point the refusal is a 503 like any
 * other.
 */
function assertServiceCredentialAccepted(response: Response): void {
  if (
    response.status !== 401 ||
    response.headers.get(INTERNAL_SERVICE_AUTH_REFUSAL_HEADER) !==
      INTERNAL_SERVICE_CREDENTIAL_REJECTED
  ) {
    return
  }
  void response.body?.cancel().catch(() => undefined)
  const error = new ControlApiCredentialRefusedError()
  // The request path is left out: it can carry an invitation token.
  console.error(
    JSON.stringify({
      msg: "control-api refused this edge's service credential",
      ...controlApiFailureLogFields(error),
    })
  )
  throw error
}

export type ControlApiTransportOperation = 'read' | 'mutation'
export type ControlApiTransportPhase = 'dispatch' | 'response'

export class ControlApiTransportError extends Error {
  constructor(
    readonly operation: ControlApiTransportOperation,
    readonly phase: ControlApiTransportPhase
  ) {
    super('Control API transport failed')
    this.name = 'ControlApiTransportError'
  }
}

export class ControlApiUnexpectedResponseError extends Error {
  constructor() {
    super('Control API returned an unsupported response')
    this.name = 'ControlApiUnexpectedResponseError'
  }
}

/**
 * A caller-influenced control-api path would have selected a route other than
 * the one the edge intended. It is a client error, not an upstream failure:
 * extend ControlApiError so the app's existing 4xx handler maps it to a public
 * invalid-request error without a new status scheme.
 */
export class ControlApiPathError extends ControlApiError {
  constructor() {
    super('Control API request path is not allowed', 400, { error: 'invalid_request' })
    this.name = 'ControlApiPathError'
  }
}

export type ControlApiFailureLogFields = Readonly<{ error: string; upstreamStatus?: number }>

/**
 * The `error` a route logs for a control-api answer it could not use. Such an answer carries
 * no error object, so it has no class to name.
 */
export const UNUSABLE_CONTROL_API_ANSWER = 'unusable_answer'

/**
 * What an edge route may log about a failed control-api call: the error's class and, when
 * control-api answered, the status it answered (for a non-JSON body or a refused service
 * credential, the status that came back, not the 502 or 503 this client turns it into). Never
 * the message, which embeds the control-api path and upstream error text, and never the body.
 */
export function controlApiFailureLogFields(error: unknown): ControlApiFailureLogFields {
  // `constructor.name`, not `name`: ControlApiNonJsonResponseError inherits ControlApiError's.
  const errorClass = error instanceof Error ? error.constructor.name : typeof error
  if (
    error instanceof ControlApiNonJsonResponseError ||
    error instanceof ControlApiCredentialRefusedError
  ) {
    return { error: errorClass, upstreamStatus: error.upstreamStatus }
  }
  if (error instanceof ControlApiError) return { error: errorClass, upstreamStatus: error.status }
  return { error: errorClass }
}

const DOT_SEGMENT = /^(?:\.|\.\.)$/
const RAW_QUERY_CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/

/**
 * The single boundary that keeps a caller-influenced value from selecting a
 * different control-api route. Call sites interpolate route parameters into
 * `path`; URL construction would otherwise normalize dot segments or drop a
 * `#` fragment and dispatch the resulting path with this edge's service
 * identity. A `?` is rejected too: an unencoded value would truncate the path
 * and select another handler below the call site's literal prefix.
 *
 * The only caller that forwards an opaque query string (the SharedFileSystem
 * relay) passes it through `rawQueryString` instead, which is validated
 * separately and appended after the pathname has been validated.
 */
export function assertControlApiPathAllowed(path: string): void {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`
  if (normalizedPath.includes('?')) throw new ControlApiPathError()
  if (normalizedPath.includes('#')) throw new ControlApiPathError()

  // Express decodes encoded separators and dots in route params before a call
  // site interpolates them. Decode both for the segment check so a value that a
  // proxy or another decoder could still resolve cannot pass as a literal.
  const decodedSegments = normalizedPath.replace(/%2f/gi, '/').replace(/%2e/gi, '.').split('/')
  if (decodedSegments.some(segment => DOT_SEGMENT.test(segment))) {
    throw new ControlApiPathError()
  }

  const base = config.controlApiBaseUrl.replace(/\/+$/, '')
  const basePathname = new URL(base).pathname.replace(/\/+$/, '')
  const constructedPathname = new URL(`${base}${normalizedPath}`).pathname
  if (constructedPathname !== `${basePathname}${normalizedPath}`) {
    throw new ControlApiPathError()
  }
}

/**
 * Validate the opaque query string that the SharedFileSystem relay forwards.
 * The bytes must reach control-api unchanged, so this never runs through
 * `URLSearchParams`. It is appended only after the pathname is validated.
 */
export function assertControlApiRawQueryAllowed(rawQueryString: string): void {
  if (rawQueryString === '') return
  if (!rawQueryString.startsWith('?')) throw new ControlApiPathError()
  if (rawQueryString.includes('#')) throw new ControlApiPathError()
  if (RAW_QUERY_CONTROL_CHARACTER.test(rawQueryString)) throw new ControlApiPathError()
}

const FORWARDABLE_RESPONSE_HEADERS = [
  'retry-after',
  'ratelimit',
  'ratelimit-policy',
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
  'x-request-id',
  // Only the GFS watch routes emit it; their client picks its reaction from it
  // without reading the body.
  'x-watch-error',
] as const

function forwardableResponseHeaders(headers: Headers, status: number): Record<string, string> {
  const result: Record<string, string> = {}
  for (const name of FORWARDABLE_RESPONSE_HEADERS) {
    const value = headers.get(name)
    if (value) result[name] = value
  }
  // Caching guidance is an outage contract, not free-form metadata: control-api
  // sends `no-store` on a session-backend 503 so no intermediary caches a
  // transient authority failure. Only that literal value is relayed.
  if (status === 503 && headers.get('cache-control')?.trim().toLowerCase() === 'no-store') {
    result['cache-control'] = 'no-store'
  }
  return result
}

/**
 * A list value is sent as one parameter per element, in order, so a repeated
 * query key reaches control-api with every value.
 */
export type ControlApiQuery = Record<string, string | readonly string[] | undefined>

function buildUrl(path: string, query?: ControlApiQuery, rawQueryString?: string): string {
  assertControlApiPathAllowed(path)
  if (rawQueryString !== undefined) assertControlApiRawQueryAllowed(rawQueryString)
  if (query !== undefined && rawQueryString !== undefined) {
    throw new Error('control-api raw query and structured query are mutually exclusive')
  }
  const base = config.controlApiBaseUrl.replace(/\/+$/, '')
  const normalizedPath = path.startsWith('/') ? path : `/${path}`
  const url = new URL(`${base}${normalizedPath}`)
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (Array.isArray(value)) {
        for (const item of value) url.searchParams.append(key, String(item))
      } else if (value !== undefined && value !== '') {
        url.searchParams.set(key, String(value))
      }
    }
  }
  // Append the relayed query only after both the pathname and the query string
  // passed validation, and keep its bytes untouched.
  return rawQueryString ? `${url.toString()}${rawQueryString}` : url.toString()
}

async function readResponseText(response: Response): Promise<string> {
  try {
    return await response.text()
  } catch (error) {
    return error instanceof Error
      ? `Failed to read error body: ${error.message}`
      : 'Failed to read error body'
  }
}

export interface ControlApiResponse<T> {
  data: T
  status: number
}

export async function controlApiRequestWithStatus<T>(
  method: RequestMethod,
  path: string,
  options?: {
    query?: ControlApiQuery
    body?: unknown
    userSessionToken?: string
    extraHeaders?: Record<string, string>
    signal?: AbortSignal
    redirect?: RequestRedirect
  }
): Promise<ControlApiResponse<T>> {
  // Build and validate the URL before any credential enters a request object.
  const url = buildUrl(path, options?.query)
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    authorization: `Bearer ${config.controlApiServiceToken}`,
    'x-service-token': config.controlApiServiceName,
  }
  addExternalClientIdentity(headers)
  if (options?.userSessionToken) {
    headers['x-user-session-token'] = options.userSessionToken
  }
  if (options?.extraHeaders) {
    Object.assign(headers, options.extraHeaders)
  }

  const body = options?.body !== undefined ? JSON.stringify(options.body) : undefined
  const operation: ControlApiTransportOperation =
    method === 'GET' || method === 'HEAD' ? 'read' : 'mutation'
  let response: Response
  try {
    response = await fetch(url, {
      method,
      headers,
      body,
      signal: options?.signal,
      ...(options?.redirect ? { redirect: options.redirect } : {}),
    })
  } catch {
    throw new ControlApiTransportError(operation, 'dispatch')
  }
  assertServiceCredentialAccepted(response)

  let raw: string
  try {
    raw = await response.text()
  } catch {
    throw new ControlApiTransportError(operation, 'response')
  }
  let parsed: unknown = null
  let parseError = false
  if (raw) {
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      // Intermediate proxies (e.g. the profile-control-funnel nginx) can
      // return an HTML error body when a path is blocked. Surface it as a
      // structured 502 upstream error instead of propagating a raw
      // SyntaxError through Express' default error handler (which masks it
      // as an opaque 500).
      parseError = true
    }
  }

  if (parseError) {
    throw new ControlApiNonJsonResponseError(
      `Control API ${method} ${path} returned non-JSON body (status=${response.status})`,
      response.status,
      forwardableResponseHeaders(response.headers, 502)
    )
  }

  if (!response.ok) {
    const errorMessage =
      parsed && typeof parsed === 'object' && 'error' in parsed
        ? String((parsed as { error: unknown }).error)
        : raw
    throw new ControlApiError(
      `Control API ${method} ${path} failed (${response.status}): ${errorMessage}`,
      response.status,
      parsed,
      forwardableResponseHeaders(response.headers, response.status)
    )
  }

  return { data: parsed as T, status: response.status }
}

export async function controlApiRequest<T>(
  method: RequestMethod,
  path: string,
  options?: {
    query?: ControlApiQuery
    body?: unknown
    userSessionToken?: string
    extraHeaders?: Record<string, string>
  }
): Promise<T> {
  const result = await controlApiRequestWithStatus<T>(method, path, options)
  return result.data
}

export async function controlApiBinaryRequestWithStatus(
  method: 'GET',
  path: string,
  options?: {
    query?: ControlApiQuery
    userSessionToken?: string
    extraHeaders?: Record<string, string>
  }
): Promise<{ body: Buffer; status: number; headers: Record<string, string> }> {
  // Build and validate the URL before any credential enters a request object.
  const url = buildUrl(path, options?.query)
  const headers: Record<string, string> = {
    authorization: `Bearer ${config.controlApiServiceToken}`,
    'x-service-token': config.controlApiServiceName,
  }
  addExternalClientIdentity(headers)
  if (options?.userSessionToken) {
    headers['x-user-session-token'] = options.userSessionToken
  }
  if (options?.extraHeaders) {
    Object.assign(headers, options.extraHeaders)
  }

  const response = await fetch(url, { method, headers })
  assertServiceCredentialAccepted(response)
  if (!response.ok) {
    let parsed: unknown = null
    const raw = await readResponseText(response)
    try {
      parsed = raw ? JSON.parse(raw) : null
    } catch {
      parsed = { error: raw || response.statusText }
    }
    throw new ControlApiError(
      `Control API ${method} ${path} failed (${response.status})`,
      response.status,
      parsed,
      forwardableResponseHeaders(response.headers, response.status)
    )
  }

  const responseHeaders: Record<string, string> = {
    'content-type': response.headers.get('content-type') ?? 'application/octet-stream',
  }
  const contentLength = response.headers.get('content-length')
  const contentDisposition = response.headers.get('content-disposition')
  if (contentLength) responseHeaders['content-length'] = contentLength
  if (contentDisposition) responseHeaders['content-disposition'] = contentDisposition

  return {
    body: Buffer.from(await response.arrayBuffer()),
    status: response.status,
    headers: responseHeaders,
  }
}

export async function controlApiStreamRequest(
  method: RequestMethod,
  path: string,
  options?: {
    query?: ControlApiQuery
    rawQueryString?: string
    userSessionToken?: string
    extraHeaders?: Record<string, string>
    signal?: AbortSignal
    body?: unknown
    /** `false` returns a failed response as is, except a refusal of the service credential. */
    throwOnHttpError?: boolean
    redirect?: RequestRedirect
  }
): Promise<Response> {
  // Build and validate the URL before any credential enters a request object.
  const url = buildUrl(path, options?.query, options?.rawQueryString)
  const headers: Record<string, string> = {
    authorization: `Bearer ${config.controlApiServiceToken}`,
    'x-service-token': config.controlApiServiceName,
  }
  addExternalClientIdentity(headers)
  if (options?.userSessionToken) {
    headers['x-user-session-token'] = options.userSessionToken
  }
  if (options?.extraHeaders) {
    Object.assign(headers, options.extraHeaders)
  }

  const fetchInit: RequestInit & { duplex?: 'half' } = {
    method,
    headers,
    signal: options?.signal,
    body: options?.body as BodyInit | null | undefined,
    ...(options?.redirect ? { redirect: options.redirect } : {}),
  }
  if (options?.body && typeof options.body === 'object' && Symbol.asyncIterator in options.body) {
    fetchInit.duplex = 'half'
  }
  const response = await fetch(url, fetchInit)
  assertServiceCredentialAccepted(response)
  if (!response.ok && options?.throwOnHttpError !== false) {
    let parsed: unknown = null
    const raw = await readResponseText(response)
    try {
      parsed = raw ? JSON.parse(raw) : null
    } catch {
      parsed = { error: raw || response.statusText }
    }
    throw new ControlApiError(
      `Control API ${method} ${path} failed (${response.status})`,
      response.status,
      parsed,
      forwardableResponseHeaders(response.headers, response.status)
    )
  }
  return response
}

/**
 * PUBLIC passthrough GET to control-api, for routes that do not check the
 * service credential. Unlike the other helpers this does NOT parse JSON, attach
 * a user session, or throw on a non-2xx status — it relays control-api's
 * response verbatim (status, content-type, body). Used by the OAuth
 * callback route, where the provider redirects the user's browser to a public,
 * state-authenticated control-api endpoint that returns an HTML page on success
 * or a JSON error otherwise. `rawQueryString` (leading '?') is appended as-is so
 * the signed `state` and `code` are never re-encoded.
 */
export async function controlApiPassthroughGet(
  path: string,
  rawQueryString: string
): Promise<{ status: number; contentType: string; body: string }> {
  assertControlApiPathAllowed(path)
  assertControlApiRawQueryAllowed(rawQueryString)
  const base = config.controlApiBaseUrl.replace(/\/+$/, '')
  const normalizedPath = path.startsWith('/') ? path : `/${path}`
  const response = await fetch(`${base}${normalizedPath}${rawQueryString}`, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${config.controlApiServiceToken}`,
      'x-service-token': config.controlApiServiceName,
      ...(currentExternalClientIp() ? { 'x-external-client-ip': currentExternalClientIp()! } : {}),
    },
  })
  return {
    status: response.status,
    contentType: response.headers.get('content-type') ?? 'text/plain; charset=utf-8',
    body: await response.text(),
  }
}
