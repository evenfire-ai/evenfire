import { ApiError } from '../../../../../../src/httpClient'
import { RpcProxyClient } from '../../../../../../src/rpcProxyClient'
import type { WakeHostResult } from '../../../../../../src/types'
import {
  HOST_ACCESS_DENIED_CODE,
  HOST_ACCESS_REVOKED_CODE,
} from '../../../../../../src/upstreamErrors'

/**
 * Renderer-side error fixtures built from the REAL main-process producers.
 *
 * A main-process rejection never reaches the renderer as the producer's own
 * Error: `ipcRenderer.invoke` rejects with a new Error whose message is
 * `Error invoking remote method '<channel>': <String(error)>`. Every
 * classifier in `lib/format.ts` therefore parses that wrapped string, and a
 * fixture written by hand without the prefix (or with a message no producer
 * emits) certifies a parser that production never exercises (R2-B1).
 *
 * Each builder below drives the real producer (`RpcProxyClient` over a stubbed
 * `fetch`, `ApiError`, the `AppService` availability mapping) and wraps the
 * result exactly the way Electron does.
 */

const RPC_TOKEN = 'rpc-token'

/**
 * The producers get their base URL here, not from `config`: this module builds
 * an answer at load, and importers that mock `src/config.js` with only the
 * fields they use would otherwise crash it on import. `fetch` is stubbed and no
 * producer message carries the URL, so its value never reaches a fixture.
 */
const newRpcProxyClient = (): RpcProxyClient => new RpcProxyClient(() => 'http://rpc-proxy.test')

/** rpc-proxy's own Host-access denial body (cross-layer contract, R1-M6). */
const HOST_ACCESS_DENIAL_ERROR = 'Forbidden: user cannot access this host'

export type RpcChannel =
  | 'rpc:listSessions'
  | 'rpc:loadSessionMessages'
  | 'rpc:renameSession'
  | 'rpc:invokeHostMessage'
  | 'rpc:getTaskResult'
  | 'rpc:wakeHost'
  | 'rpc:getHostStatus'
  | 'rpc:getHostModels'

/** The rejection `ipcRenderer.invoke` produces for a main-process throw. */
export function wrapLikeElectronIpc(channel: string, error: Error): Error {
  return new Error(`Error invoking remote method '${channel}': ${String(error)}`)
}

function jsonResponse(status: number, statusText: string, body: unknown): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    statusText,
    headers: { 'content-type': 'application/json' },
  })
}

/**
 * Run one RpcProxyClient call against a single canned response and return the
 * Error it throws. Fails loudly when the producer resolves instead: a fixture
 * builder that silently returned nothing would hand the test an `undefined`.
 */
async function rejectionOf(
  response: Response,
  call: (client: RpcProxyClient) => Promise<unknown>
): Promise<Error> {
  const originalFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = (async () => {
    fetchCalls += 1
    return response.clone()
  }) as typeof fetch
  try {
    await call(newRpcProxyClient())
  } catch (error) {
    if (fetchCalls === 0) {
      throw new Error(`producer rejected before calling fetch: ${String(error)}`)
    }
    if (!(error instanceof Error)) throw new Error(`producer threw a non-Error: ${String(error)}`)
    return error
  } finally {
    globalThis.fetch = originalFetch
  }
  throw new Error(`producer resolved for HTTP ${response.status}; expected a rejection`)
}

function callFor(channel: RpcChannel): (client: RpcProxyClient) => Promise<unknown> {
  switch (channel) {
    case 'rpc:listSessions':
      return client => client.listSessions(RPC_TOKEN, 'agent-x', { agent: 'agent-x', limit: 1 })
    case 'rpc:loadSessionMessages':
      return client => client.loadSessionMessages(RPC_TOKEN, 'agent-x', 'agent-x', 'chat-1')
    case 'rpc:renameSession':
      return client => client.renameSession(RPC_TOKEN, 'agent-x', 'agent-x', 'chat-1', 'Title')
    case 'rpc:invokeHostMessage':
      return client =>
        client.invokeHostMessage(
          RPC_TOKEN,
          'agent-x',
          { content: 'hello' },
          { async: true, idempotencyKey: 'fixture-idempotency-key' }
        )
    case 'rpc:getTaskResult':
      return client => client.getTaskResult(RPC_TOKEN, 'agent-x', 'task-1')
    case 'rpc:wakeHost':
      return client => client.wakeHost(RPC_TOKEN, 'agent-x')
    case 'rpc:getHostStatus':
      return client => client.getHostStatus(RPC_TOKEN, 'agent-x')
    case 'rpc:getHostModels':
      return client => client.getHostModels(RPC_TOKEN, 'agent-x', '')
  }
}

/**
 * rpc-proxy's own authorization denial for a user whose access was removed
 * (`code: 'host_access_revoked'`), as the real RpcProxyClient projects it for
 * `channel`, wrapped by IPC.
 */
export async function ipcHostAccessRevoked(channel: RpcChannel): Promise<Error> {
  const error = await rejectionOf(
    jsonResponse(403, 'Forbidden', {
      error: HOST_ACCESS_DENIAL_ERROR,
      code: HOST_ACCESS_REVOKED_CODE,
    }),
    callFor(channel)
  )
  return wrapLikeElectronIpc(channel, error)
}

/**
 * rpc-proxy's own denial that is NOT a removal (`code: 'host_access_denied'`,
 * e.g. a disabled Host). The renderer must treat it as an uncertain 403.
 */
export async function ipcHostAccessDenied(channel: RpcChannel): Promise<Error> {
  const error = await rejectionOf(
    jsonResponse(403, 'Forbidden', {
      error: HOST_ACCESS_DENIAL_ERROR,
      code: HOST_ACCESS_DENIED_CODE,
    }),
    callFor(channel)
  )
  return wrapLikeElectronIpc(channel, error)
}

/**
 * A 403 that does not confirm revocation: an arbitrary upstream 403 body
 * (for example a scope denial passed through from mcp-host).
 */
export async function ipcGenericForbidden(channel: RpcChannel): Promise<Error> {
  const error = await rejectionOf(
    jsonResponse(403, 'Forbidden', { error: 'missing send scope' }),
    callFor(channel)
  )
  return wrapLikeElectronIpc(channel, error)
}

/** A plain HTTP failure through the real producer for `channel`. */
export async function ipcHttpError(
  channel: RpcChannel,
  status: number,
  statusText: string,
  body: unknown
): Promise<Error> {
  const error = await rejectionOf(jsonResponse(status, statusText, body), callFor(channel))
  return wrapLikeElectronIpc(channel, error)
}

/**
 * The "503 body mentions 403" case: a server error whose body text carries an
 * authorization status. Only the response status may classify it.
 */
export function ipcServerErrorMentioning403(channel: RpcChannel): Promise<Error> {
  return ipcHttpError(channel, 503, 'Service Unavailable', {
    error: 'upstream returned 403 Forbidden',
  })
}

/**
 * The exact `AppService.toHostAvailabilityError` text for a waking Host whose
 * name contains a status-looking number (R1-M16: `support-401 is waking`).
 * `AppService` pulls in Electron main-process modules, so the mapping's text
 * is reproduced here; `appService.hostWaking.test.ts` pins the producer side.
 * The Host send and the transcript read map a waking Host to this text; every
 * other channel surfaces the raw 503, so build those with `ipcHttpError`.
 */
export function ipcHostWaking(
  channel: 'rpc:invokeHostMessage' | 'rpc:loadSessionMessages',
  hostRef: string
): Error {
  const cause = new ApiError(
    '503 Service Unavailable: Host is waking up',
    503,
    JSON.stringify({ code: 'host_waking', hostRef, retryAfterMs: 2000 })
  )
  if (!cause.bodyText.includes('"host_waking"')) throw new Error('fixture lost its code')
  return wrapLikeElectronIpc(
    channel,
    new Error(`host_waking: agent host "${hostRef}" is waking up — retry shortly`)
  )
}

/**
 * rpc-proxy's wake-route bodies, copied from its handler (`routes/rpc.ts`, the
 * wake passthrough) the same way the main-process wake tests do; the client
 * parses them with the REAL `RpcProxyClient.wakeHost`.
 */
const WAKE_ROUTE_REPLIES = {
  active: { status: 200, body: { status: 'active' } },
  'wake-requested': { status: 202, body: { status: 'wake-requested' } },
  'not-stateless': { status: 409, body: { status: 'not-stateless' } },
} as const

/**
 * A resolved `rpc:wakeHost` answer as the renderer receives it: the REAL
 * `RpcProxyClient.wakeHost` parses rpc-proxy's body, and main adds the age of
 * the request (`AppService.settleWakeOutcome` spreads the client's answer and
 * appends `ageMs`; `AppService` itself cannot load outside Electron main).
 * `unavailable` is main's own projection of a failure and is not built here.
 */
export async function ipcWakeAnswer(
  status: keyof typeof WAKE_ROUTE_REPLIES,
  ageMs = 0
): Promise<WakeHostResult> {
  const reply = WAKE_ROUTE_REPLIES[status]
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => jsonResponse(reply.status, 'OK', reply.body)) as typeof fetch
  try {
    const answer = await newRpcProxyClient().wakeHost(RPC_TOKEN, 'agent-x')
    return { ...answer, ageMs } as WakeHostResult
  } finally {
    globalThis.fetch = originalFetch
  }
}

/**
 * Built once at load, for synchronous factories (the mock bridge's default):
 * calling ipcWakeAnswer per request would swap the global fetch concurrently.
 */
export const WAKE_ANSWER_NOT_STATELESS: WakeHostResult = await ipcWakeAnswer('not-stateless')
