import { config } from '../../config.js'
import type { DbClient } from '../../db.js'
import type { K8sGateway } from '../../k8s.js'
import type { RpcAccessClaims } from '../../profileTypes.js'
import { K8sNotFoundError } from '../resourceService.js'
import { isHostAccessAllowed, resolveHostAccess } from './hostAccess.js'

export type RpcHostAccessDenialReason =
  | 'subject_mismatch'
  | 'host_claim_missing'
  | 'directory_grant_missing'
  | 'host_missing'
  | 'host_disabled'

export type AuthorizedRpcHostAccess = {
  userId: string
  hostRef: string
  url: string
}

export type RpcHostAccessAuthorization =
  | { authorized: true; connection: AuthorizedRpcHostAccess }
  | { authorized: false; reason: RpcHostAccessDenialReason }

type HostResource = { spec?: { enabled?: boolean } }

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
 * The token's `teamId` is left out of the claims on purpose: it only says which
 * team the user signed in with, and the user enters a Host through any of them.
 */
export async function authorizeRpcHostAccess(
  gateway: Pick<K8sGateway, 'getResourceExact'>,
  claims: Pick<RpcAccessClaims, 'sub' | 'hostRefs'>,
  userId: string,
  hostRef: string,
  db: Pick<DbClient, 'query'>
): Promise<RpcHostAccessAuthorization> {
  if (claims.sub !== userId) {
    return { authorized: false, reason: 'subject_mismatch' }
  }
  if (!claims.hostRefs.includes(hostRef)) {
    return { authorized: false, reason: 'host_claim_missing' }
  }
  if (!isHostAccessAllowed(await resolveHostAccess(db, userId, hostRef))) {
    return { authorized: false, reason: 'directory_grant_missing' }
  }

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
  }
}
