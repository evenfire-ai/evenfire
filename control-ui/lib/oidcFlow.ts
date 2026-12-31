import { createHash, randomBytes } from 'node:crypto'
import {
  type OidcSignInFailure,
  type OidcSignInRefusal,
  isOidcSignInRefusal,
} from '@constants/oidcSignIn'
import { CONTROL_ROUTES } from '@constants/routes'

/**
 * The browser side of the administrator sign-in through the identity provider, for
 * `/api/oidc/start` and `/api/oidc/callback`. Profile UI has the same flow for members
 * (profile-ui/app/api/oidc/_flow.ts), and a change of one of them belongs in both. This
 * one is shorter: it has no Desktop, no invitation and no page to return to.
 *
 * control-api decides everything about the attempt and the account. This keeps the
 * browser's half of the attempt in a cookie, and passes on one session cookie.
 */

const COOKIE_MAX_AGE_SECONDS = 600
/** The clocks of control-api and Control UI can differ by a small amount. */
const CLOCK_SKEW_SECONDS = 60
/** control-api stops a call after this time. Control UI waits longer, so that it hears why. */
const OPERATION_DEADLINE_MS = 12_000
const FETCH_TIMEOUT_MS = OPERATION_DEADLINE_MS + 2_000

const CALLBACK_PATH = '/api/oidc/callback'
const SESSION_COOKIE_PREFIX = 'control_ui_admin_session='
const MAX_SESSION_COOKIE_LENGTH = 8192
const MAX_AUTHORIZATION_URL_LENGTH = 8192

const BINDING_RE = /^[A-Za-z0-9_-]{43}$/
const STATE_RE = /^[A-Za-z0-9_-]{32,512}$/
const CODE_RE = /^[\x21-\x7e]{1,4096}$/
const MAX_ISSUER_LENGTH = 2048

const NO_STORE = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
}

/**
 * Why a call to control-api did not work. `unavailable` may pass and `limited` will,
 * so both leave the attempt as it is. The others end it: `rejected` was no attempt of
 * this browser, `used` would fail again or is used up, and `closed` means that
 * control-api does not sign administrators in this way now.
 */
type OidcFlowFailure = 'unavailable' | 'limited' | 'rejected' | 'used' | 'closed'

const FAILURE_CODES: Record<OidcFlowFailure, OidcSignInFailure> = {
  unavailable: 'unavailable',
  limited: 'too_many_attempts',
  rejected: 'unverified',
  used: 'failed',
  closed: 'unavailable',
}

class OidcFlowError extends Error {
  constructor(
    readonly failure: OidcFlowFailure,
    readonly retryAfterSeconds?: number
  ) {
    super(`OIDC sign-in failed: ${failure}`)
  }
}

type OidcCallback =
  | Readonly<{ kind: 'success'; state: string; code: string; issuer?: string }>
  | Readonly<{ kind: 'denied'; state: string }>
  | Readonly<{ kind: 'provider-unavailable'; state: string }>

/** The only answers after which the same attempt can work. Profile UI has the same four. */
const PASSING_FAILURES: readonly unknown[] = [
  'oidc_provider_unavailable',
  'oidc_storage_unavailable',
  'oidc_operation_cancelled',
  'oidc_unavailable',
]

function failureOf(status: number, body: unknown): OidcFlowFailure {
  const { error, retrySameAttempt } = (body ?? {}) as Record<string, unknown>
  if (status === 409 || error === 'authority_unverifiable') return 'closed'
  if (status === 400) return 'rejected'
  return PASSING_FAILURES.includes(error) && retrySameAttempt !== false ? 'unavailable' : 'used'
}

async function callControlApi(
  action: 'configuration' | 'attempts' | 'complete' | 'cancel',
  request: Request,
  body?: object
): Promise<{ answer: Record<string, unknown>; headers: Headers }> {
  const base = process.env.CONTROL_API_INTERNAL_URL
  // Every deployment sets it. Without a deployment there is no https callback either.
  if (!base) throw new OidcFlowError('closed')
  // As it came: control-api takes the address that the proxy in front of this app added,
  // and app/control-api passes the header on in the same way.
  const forwardedFor = request.headers.get('x-forwarded-for')
  let response: Response
  let answer: unknown
  try {
    response = await fetch(`${base.replace(/\/+$/, '')}/api/v1/admin/auth/oidc/${action}`, {
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: {
        accept: 'application/json',
        // The configured callback is https. control-api marks the session cookie Secure for it.
        'x-forwarded-proto': 'https',
        'x-oidc-operation-deadline-ms': String(OPERATION_DEADLINE_MS),
        ...(forwardedFor ? { 'x-forwarded-for': forwardedFor } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    })
    if (response.status !== 429) answer = await response.json()
  } catch {
    // No answer, or none that can be read. Nobody knows whether the attempt was used, so
    // it stays: trying it again tells.
    throw new OidcFlowError('unavailable')
  }
  if (response.status === 429) {
    const seconds = Number(response.headers.get('retry-after'))
    throw new OidcFlowError('limited', seconds > 0 ? Math.ceil(seconds) : undefined)
  }
  if (!response.ok) throw new OidcFlowError(failureOf(response.status, answer))
  return { answer: (answer ?? {}) as Record<string, unknown>, headers: response.headers }
}

/** The callback that control-api is configured with. Throws unless the sign-in is ready. */
export async function getOidcCallbackUrl(request: Request): Promise<URL> {
  const { ready, redirectUri } = (await callControlApi('configuration', request)).answer
  if (ready === true && typeof redirectUri === 'string' && URL.canParse(redirectUri)) {
    const callback = new URL(redirectUri)
    if (callback.protocol === 'https:' && callback.href === `${callback.origin}${CALLBACK_PATH}`) {
      return callback
    }
  }
  throw new OidcFlowError('closed')
}

function newBrowserBinding(): string {
  return randomBytes(32).toString('base64url')
}

/** Named from the state, so that two attempts in one browser do not replace each other. */
function bindingCookieName(state: string): string {
  const digest = createHash('sha256').update(state).digest('hex')
  return `__Host-ef_admin_oidc_${digest.slice(0, 24)}`
}

function bindingCookie(state: string, value: string, maxAge: number): string {
  return `${bindingCookieName(state)}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`
}

export function clearedBindingCookie(state: string): string {
  return bindingCookie(state, '', 0)
}

/** The binding that this browser has for the state. Undefined unless there is exactly one. */
export function readBindingCookie(request: Request, state: string): string | undefined {
  const prefix = `${bindingCookieName(state)}=`
  const found = (request.headers.get('cookie') ?? '')
    .split(';')
    .map(pair => pair.trim())
    .filter(pair => pair.startsWith(prefix))
    .map(pair => pair.slice(prefix.length))
  return found.length === 1 && BINDING_RE.test(found[0]) ? found[0] : undefined
}

function authorizationState(rawUrl: unknown, callback: URL): string | undefined {
  if (typeof rawUrl !== 'string' || rawUrl.length > MAX_AUTHORIZATION_URL_LENGTH) return undefined
  if (!URL.canParse(rawUrl)) return undefined
  const url = new URL(rawUrl)
  const only = (name: string): string => {
    const values = url.searchParams.getAll(name)
    return values.length === 1 ? values[0] : ''
  }
  const clientId = only('client_id')
  const state = only('state')
  const valid =
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    !url.hash &&
    STATE_RE.test(state) &&
    only('redirect_uri') === callback.href &&
    only('response_type') === 'code' &&
    only('response_mode') === 'query' &&
    BINDING_RE.test(only('code_challenge')) &&
    only('code_challenge_method') === 'S256' &&
    STATE_RE.test(only('nonce')) &&
    clientId.length > 0 &&
    clientId.length <= 512 &&
    only('scope').split(' ').sort().join(' ') === 'email openid profile' &&
    !url.searchParams.has('client_secret')
  return valid ? state : undefined
}

/** Starts an attempt. Returns where to send the browser, and the cookie that binds it. */
export async function beginOidcSignIn(
  request: Request,
  callback: URL
): Promise<{ location: string; cookie: string }> {
  const browserBinding = newBrowserBinding()
  const { answer } = await callControlApi('attempts', request, { browserBinding })
  const state = authorizationState(answer.authorizationUrl, callback)
  const expiresAt = typeof answer.expiresAt === 'string' ? Date.parse(answer.expiresAt) : NaN
  const seconds = Math.floor((expiresAt - Date.now()) / 1000)
  // Written so that a date that is none (NaN) is refused too.
  const inTime = seconds > 0 && seconds <= COOKIE_MAX_AGE_SECONDS + CLOCK_SKEW_SECONDS
  if (!state || !inTime) throw new OidcFlowError('unavailable')
  return {
    location: String(answer.authorizationUrl),
    cookie: bindingCookie(state, browserBinding, Math.min(seconds, COOKIE_MAX_AGE_SECONDS)),
  }
}

/** What the provider sent the browser back with. Undefined when it is no answer to an attempt. */
export function parseOidcCallback(request: Request): OidcCallback | undefined {
  const params = new URL(request.url).searchParams
  const [states, codes, errors, issuers] = ['state', 'code', 'error', 'iss'].map(name =>
    params.getAll(name)
  )
  const [state] = states
  if (states.length !== 1 || !STATE_RE.test(state)) return undefined
  if (codes.length + errors.length !== 1 || issuers.length > 1) return undefined
  if (codes.length === 1) {
    const [code] = codes
    const [issuer] = issuers
    if (!CODE_RE.test(code)) return undefined
    if (issuer === undefined) return { kind: 'success', state, code }
    return issuer.length > 0 && issuer.length <= MAX_ISSUER_LENGTH
      ? { kind: 'success', state, code, issuer }
      : undefined
  }
  if (errors[0] === 'access_denied') return { kind: 'denied', state }
  if (['server_error', 'temporarily_unavailable'].includes(errors[0])) {
    return { kind: 'provider-unavailable', state }
  }
  return undefined
}

/**
 * Finishes the attempt. Exactly one session cookie comes out of it, or the reason of a
 * refusal. control-api has used the attempt up by then, so an answer that is neither
 * cannot be repeated.
 */
export async function completeOidcSignIn(
  request: Request,
  attempt: Readonly<{ state: string; code: string; issuer?: string; browserBinding: string }>
): Promise<{ sessionCookie: string } | { refused: OidcSignInRefusal }> {
  const { answer, headers } = await callControlApi('complete', request, attempt)
  if (answer.outcome === 'refused' && isOidcSignInRefusal(answer.reason)) {
    return { refused: answer.reason }
  }
  if (answer.outcome === 'administrator_signed_in') {
    const sessions = headers
      .getSetCookie()
      .filter(cookie => cookie.startsWith(SESSION_COOKIE_PREFIX))
    if (sessions.length === 1 && sessions[0].length <= MAX_SESSION_COOKIE_LENGTH) {
      return { sessionCookie: sessions[0] }
    }
  }
  throw new OidcFlowError('used')
}

export async function cancelOidcSignIn(
  request: Request,
  attempt: Readonly<{ state: string; browserBinding: string }>
): Promise<void> {
  const { answer } = await callControlApi('cancel', request, attempt)
  if (answer.outcome !== 'attempt_cancelled') throw new OidcFlowError('used')
}

export function redirectWithCookies(location: string, cookies: readonly string[]): Response {
  const headers = new Headers({ ...NO_STORE, location })
  for (const cookie of cookies) headers.append('set-cookie', cookie)
  return new Response(null, { status: 303, headers })
}

/** Back to the sign-in page, which has a text for each code. */
export function backToSignIn(
  code: OidcSignInRefusal | OidcSignInFailure,
  cookies: readonly string[] = []
): Response {
  return redirectWithCookies(CONTROL_ROUTES.loginWith({ refused: code }), cookies)
}

/** Which of its texts a failed call to control-api ends with. */
export function failureCode(error: unknown): OidcSignInFailure {
  if (!(error instanceof OidcFlowError)) throw error
  return FAILURE_CODES[error.failure]
}

/**
 * For a request that can work when it is sent again: loading the page again sends it, and
 * the browser has kept its cookie. Undefined after any other failure.
 */
export function repeatPage(error: unknown, text: string): Response | undefined {
  if (!(error instanceof OidcFlowError)) throw error
  const limited = error.failure === 'limited'
  if (!limited && error.failure !== 'unavailable') return undefined
  const { retryAfterSeconds } = error
  return new Response(repeatDocument(limited ? TOO_MANY_TEXT : text), {
    status: limited ? 429 : 503,
    headers: {
      ...NO_STORE,
      'content-type': 'text/html; charset=utf-8',
      ...(retryAfterSeconds ? { 'retry-after': String(retryAfterSeconds) } : {}),
    },
  })
}

const TOO_MANY_TEXT =
  'There were too many sign-in attempts. Wait a minute, then load this page again.'

/** Takes only the fixed texts of this app: nothing here is escaped. */
const repeatDocument = (text: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign-in | Control UI</title>
</head>
<body>
<p>${text}</p>
<p><a href="${CONTROL_ROUTES.login}">Back to the sign-in page</a></p>
</body>
</html>
`
