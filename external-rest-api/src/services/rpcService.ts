import { ControlApiError, controlApiRequest } from '../controlApiClient.js'
import { RpcAccessScope, RpcScope } from '../types.js'

type IssuedRpcToken = {
  token: string
  accessScope: RpcAccessScope
  teamId: string | null
  scopes: RpcScope[]
  hostRefs: string[]
  expiresInSeconds: number
  droppedScopes?: RpcScope[]
}

type IssuedResourceToken = {
  token: string
  resource: { kind: 'host'; ref: string } | { kind: 'recipe'; namespace: string; name: string }
  expiresInSeconds: number
}

export type RpcAccessTokenResult = IssuedRpcToken | { error: string }

export async function issueRpcAccessToken(
  sessionToken: string,
  requestedScopesInput: unknown,
  requestedHostRefsInput: unknown
): Promise<RpcAccessTokenResult> {
  try {
    return await controlApiRequest<IssuedRpcToken>('POST', '/external/rpc/token', {
      body: {
        sessionToken,
        scopes: requestedScopesInput,
        hostRefs: requestedHostRefsInput,
      },
    })
  } catch (error) {
    // Relay control-api's specific denial reason (e.g. `host_access_denied`)
    // instead of collapsing every 403 to a generic message, so the desktop app
    // and logs can tell the denials apart.
    if (error instanceof ControlApiError && error.status === 403) {
      const reason = error.code ?? 'forbidden'
      return { error: reason }
    }
    throw error
  }
}

/**
 * The body goes as it came: control-api refuses one that does not name exactly
 * one resource, and picking a field here would hide the rest from it.
 */
export function issueResourceToken(input: {
  sessionToken: string
  requestBody: unknown
  clientVersion?: string
}): Promise<IssuedResourceToken> {
  return controlApiRequest<IssuedResourceToken>('POST', '/external/rpc/resource-token', {
    userSessionToken: input.sessionToken,
    body: input.requestBody,
    ...(input.clientVersion
      ? { extraHeaders: { 'x-evenfire-client-version': input.clientVersion } }
      : {}),
  })
}
