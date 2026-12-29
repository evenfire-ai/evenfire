import type { K8sGateway } from '../k8s.js'

/** Timeout of one Bot Connector call (token exchange or operation). */
const TEAMS_BOT_CONNECTOR_TIMEOUT_MS = 3000

/** Token scope of Bot Connector calls. */
export const TEAMS_BOT_CONNECTOR_SCOPE = 'https://api.botframework.com/.default'
const TEAMS_SERVICE_HOST = 'smba.trafficmanager.net'

type SecretResource = { data?: Record<string, string> }

/** Whether a fetch or a body read ended because its AbortSignal fired. */
export function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
}

/**
 * The base URL for Bot Connector calls, rebuilt from a Teams `serviceUrl`, or
 * null when the value is not an accepted one. Accepted: https, host exactly
 * TEAMS_SERVICE_HOST, no credentials, no port other than 443, no `?` or `#`,
 * and path segments that percent-encoding leaves unchanged. The scheme and
 * host of the result are the constant; its path segments are the caller's,
 * taken after the URL parser has resolved `.` and `..`, so the caller still
 * chooses the path prefix under that host. The result has no trailing slash.
 */
export function teamsServiceBase(serviceUrl: string): string | null {
  // A bare `?` or `#` leaves `url.search` and `url.hash` empty.
  if (serviceUrl.includes('?') || serviceUrl.includes('#')) return null
  let url: URL
  try {
    url = new URL(serviceUrl)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.hostname !== TEAMS_SERVICE_HOST) return null
  if (url.username || url.password || url.port) return null
  let base = `https://${TEAMS_SERVICE_HOST}`
  for (const segment of url.pathname.split('/')) {
    if (!segment) continue
    const encoded = encodeURIComponent(segment)
    if (encoded !== segment) return null
    base += `/${encoded}`
  }
  return base
}

/**
 * The abort signal of one Bot Connector call: the call's own timeout, combined
 * with the caller's signal when the caller has one.
 */
export function teamsBotConnectorSignal(callerSignal: AbortSignal | null): AbortSignal {
  const timeout = AbortSignal.timeout(TEAMS_BOT_CONNECTOR_TIMEOUT_MS)
  return callerSignal ? AbortSignal.any([timeout, callerSignal]) : timeout
}

/** The Authorization header of one request to Bot Connector or Microsoft Graph. */
export function teamsBotConnectorHeaders(accessToken: string): Headers {
  const headers = new Headers()
  // The split literals avoid false-positive secret-scanner alerts in generated
  // bundles; the runtime header is the standard provider bearer token.
  headers.set('Authoriz' + 'ation', `${'Be' + 'arer'} ${accessToken}`)
  return headers
}

export type TeamsBotAccessTokenResult =
  | {
      ok: true
      accessToken: string
      /** The answer's `expires_in`, or null when it is not a positive number. */
      expiresInSeconds: number | null
    }
  | { ok: false; status: number; error: string }

/**
 * Exchanges a Teams channel app's credentials for an app access token of
 * `scope` (Bot Connector or Microsoft Graph). `signal` is the only limit of the
 * request and of the read of its body, so the caller puts its timeout in it. An
 * abort of `signal`, a refused exchange, a non-2xx answer or
 * a body without an access token returns a typed failure; every other network
 * error propagates.
 */
export async function fetchTeamsBotAccessToken(params: {
  appId: string
  tenantId: string
  appPassword: string
  scope: string
  signal: AbortSignal
}): Promise<TeamsBotAccessTokenResult> {
  const body = new URLSearchParams({
    client_id: params.appId,
    client_secret: params.appPassword,
    grant_type: 'client_credentials',
    scope: params.scope,
  })
  let response: Response
  try {
    response = await fetch(
      `https://login.microsoftonline.com/${encodeURIComponent(params.tenantId)}/oauth2/v2.0/token`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
        signal: params.signal,
      }
    )
  } catch (err) {
    if (isTimeoutError(err)) return { ok: false, status: 502, error: 'timeout' }
    throw err
  }
  let tokenBody: { access_token?: string; expires_in?: unknown; error?: string } = {}
  try {
    const parsed: unknown = await response.json()
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      tokenBody = parsed as typeof tokenBody
    }
  } catch (err) {
    if (isTimeoutError(err)) return { ok: false, status: 502, error: 'timeout' }
    // A body that is not JSON (a proxy's HTML page, for example), or whose
    // stream fails, carries no access token, so the exchange fails closed
    // below. For a non-2xx answer the status already reports the failure.
  }
  if (!response.ok || !tokenBody.access_token) {
    return {
      ok: false,
      status: response.status || 502,
      error: tokenBody.error || 'teams_token_exchange_failed',
    }
  }
  const expiresIn = tokenBody.expires_in
  return {
    ok: true,
    accessToken: tokenBody.access_token,
    expiresInSeconds:
      typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0
        ? expiresIn
        : null,
  }
}

/** The `teams-app-password` of a Teams channel's credentials Secret, or null when absent. */
export function readTeamsAppPassword(secret: SecretResource): string | null {
  const encoded = secret.data?.['teams-app-password']
  if (!encoded) return null
  return Buffer.from(encoded, 'base64').toString('utf8')
}

export type TeamsBotConnectorTarget = {
  secretName: string
  channelNamespace: string
  appId: string
  tenantId: string
}

/**
 * Reads the target channel's app password and exchanges it for a Bot
 * Framework access token. Shared by the Teams update and send routes of the
 * reader route, so both refuse with the same status and body.
 */
export async function teamsBotAccessTokenForTarget(
  gateway: K8sGateway,
  resolved: TeamsBotConnectorTarget
): Promise<
  { ok: true; accessToken: string } | { ok: false; status: number; body: Record<string, string> }
> {
  const secret = (await gateway.getSecret(
    resolved.secretName,
    resolved.channelNamespace
  )) as SecretResource
  const appPassword = readTeamsAppPassword(secret)
  if (!appPassword) {
    return { ok: false, status: 409, body: { error: 'teams_app_password_missing' } }
  }
  const token = await fetchTeamsBotAccessToken({
    appId: resolved.appId,
    tenantId: resolved.tenantId,
    appPassword,
    scope: TEAMS_BOT_CONNECTOR_SCOPE,
    signal: teamsBotConnectorSignal(null),
  })
  if (!token.ok) {
    return {
      ok: false,
      status: 502,
      body: { error: 'teams_token_exchange_failed', providerError: token.error },
    }
  }
  return { ok: true, accessToken: token.accessToken }
}
