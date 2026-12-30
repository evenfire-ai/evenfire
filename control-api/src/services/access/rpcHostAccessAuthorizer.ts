import { config } from '../../config.js'
import type { DbClient } from '../../db.js'
import type { K8sGateway } from '../../k8s.js'
import type { RpcAccessClaims } from '../../profileTypes.js'
import type { ResourceAccessClaims } from '../../utils/auth/resourceAccessToken.js'
import type { HostLifecycleView } from '../hostWakeAction.js'
import { K8sNotFoundError } from '../resourceService.js'
import { isHostAccessAllowed, resolveHostAccess } from './hostAccess.js'
import { isAccessAllowed } from './membershipGrants.js'
import { checkLiveResourceAccess, isSameResource } from './resourceAccess.js'

export type RpcHostAccessDenialReason =
  | 'subject_mismatch'
  | 'host_claim_missing'
  | 'resource_mismatch'
  | 'directory_grant_missing'
  | 'host_missing'
  | 'host_disabled'

export type AuthorizedRpcHostAccess = {
  userId: string
  hostRef: string
  url: string
}

export type RpcHostAccessAuthorization =
  | { authorized: true; connection: AuthorizedRpcHostAccess; host: HostResource }
  | { authorized: false; reason: RpcHostAccessDenialReason | 'session_not_live' }

type HostResource = HostLifecycleView & { spec?: { enabled?: boolean } }

// Below rpc-proxy's default upstream timeout (8 s), so a stalled Kubernetes API
// is answered by control-api as a failure instead of timing out in rpc-proxy.
const HOST_READ_TIMEOUT_SECONDS = 5

async function readHost(
  gateway: Pick<K8sGateway, 'getResourceExact'>,
  hostRef: string
): Promise<HostResource | null> {
  try {
    return (await gateway.getResourceExact('hosts', hostRef, config.hostsNamespace, {
      timeoutSeconds: HOST_READ_TIMEOUT_SECONDS,
      // The signal is what bounds the read: a Kubernetes GET takes no timeout.
      signal: AbortSignal.timeout(HOST_READ_TIMEOUT_SECONDS * 1_000),
    })) as HostResource
  } catch (error) {
    if (error instanceof K8sNotFoundError) return null
    throw error
  }
}

/**
 * The team of an RPC access token is left out on purpose: it only says which
 * team the user signed in with, and the user enters a Host through any of them.
 */
type HostAccessPrincipal =
  | Pick<RpcAccessClaims, 'sub' | 'hostRefs'>
  | Pick<ResourceAccessClaims, 'sub' | 'sid' | 'sv' | 'res'>

async function refusalOf(
  principal: HostAccessPrincipal,
  userId: string,
  hostRef: string,
  db: Pick<DbClient, 'query'>
): Promise<RpcHostAccessDenialReason | 'session_not_live' | null> {
  if ('res' in principal) {
    const host = { kind: 'host', ref: hostRef } as const
    if (principal.sub !== userId || !isSameResource(principal.res, host)) return 'resource_mismatch'
    const { sessionLive, access } = await checkLiveResourceAccess(db, principal, host)
    if (!sessionLive) return 'session_not_live'
    return isAccessAllowed(access) ? null : 'directory_grant_missing'
  }
  if (principal.sub !== userId) return 'subject_mismatch'
  if (!principal.hostRefs.includes(hostRef)) return 'host_claim_missing'
  return isHostAccessAllowed(await resolveHostAccess(db, userId, hostRef))
    ? null
    : 'directory_grant_missing'
}

/** `db` must not be inside a transaction: the session is judged by the clock of the statement. */
export async function authorizeRpcHostAccess(
  gateway: Pick<K8sGateway, 'getResourceExact'>,
  principal: HostAccessPrincipal,
  userId: string,
  hostRef: string,
  db: Pick<DbClient, 'query'>
): Promise<RpcHostAccessAuthorization> {
  const refusal = await refusalOf(principal, userId, hostRef, db)
  if (refusal) return { authorized: false, reason: refusal }

  const host = await readHost(gateway, hostRef)
  if (!host) {
    return { authorized: false, reason: 'host_missing' }
  }
  if (host.spec?.enabled === false) {
    return { authorized: false, reason: 'host_disabled' }
  }

  return {
    authorized: true,
    connection: {
      userId,
      hostRef,
      url: `http://${hostRef}.${config.hostsNamespace}.svc.cluster.local:8080`,
    },
    host,
  }
}
