import { WorkflowBrokerRequestError } from '../core/tools/workflowBrokerClient'
import { logger } from '../logger'
import type { ProviderIdentity } from '../server/types'
import { communicationChannelRefOf } from '../session/types'

export type ExternalChannelType = 'telegram' | 'slack' | 'teams'

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isExternalChannelType(
  channelType: string | null | undefined
): channelType is ExternalChannelType {
  return channelType === 'telegram' || channelType === 'slack' || channelType === 'teams'
}

/**
 * Minimal allowlisted `ProviderIdentity` persisted on approvals, tasks, and
 * pending results (`X11`). Keeps the Teams object id when it is a GUID, strips
 * volatile per-delivery fields (`providerEventId`, `serviceUrl`) and any
 * unexpected caller-supplied keys.
 */
export function allowlistProviderIdentity(
  identity: ProviderIdentity | undefined | null
): ProviderIdentity | undefined {
  if (!identity || !isExternalChannelType(identity.medium)) return undefined
  const providerUserId = typeof identity.providerUserId === 'string' ? identity.providerUserId : ''
  const providerChannelId =
    typeof identity.providerChannelId === 'string' ? identity.providerChannelId : ''
  if (!providerUserId.trim() || !providerChannelId.trim()) return undefined

  let providerTarget: ProviderIdentity['providerTarget']
  if (identity.providerTarget && typeof identity.providerTarget === 'object') {
    const t = identity.providerTarget
    if (
      typeof t.hostRef === 'string' &&
      typeof t.communicationChannelNamespace === 'string' &&
      typeof t.communicationChannelName === 'string'
    ) {
      providerTarget = {
        hostRef: t.hostRef,
        communicationChannelNamespace: t.communicationChannelNamespace,
        communicationChannelName: t.communicationChannelName,
        ...(typeof t.providerBotId === 'string' || t.providerBotId === null
          ? { providerBotId: t.providerBotId }
          : {}),
        ...(typeof t.providerBotUsername === 'string' || t.providerBotUsername === null
          ? { providerBotUsername: t.providerBotUsername }
          : {}),
      }
    }
  }

  const providerDirectoryUserId =
    typeof identity.providerDirectoryUserId === 'string' &&
    GUID_RE.test(identity.providerDirectoryUserId)
      ? identity.providerDirectoryUserId
      : undefined

  return {
    medium: identity.medium,
    providerUserId,
    ...(providerDirectoryUserId !== undefined ? { providerDirectoryUserId } : {}),
    ...(identity.providerWorkspaceId !== undefined
      ? { providerWorkspaceId: identity.providerWorkspaceId }
      : {}),
    providerChannelId,
    ...(identity.providerChannelType !== undefined
      ? { providerChannelType: identity.providerChannelType }
      : {}),
    ...(providerTarget !== undefined ? { providerTarget } : {}),
  }
}

/**
 * Workspace or Telegram bot-target isolation key (`X11`, `R80`).
 * Uses `providerWorkspaceId` for Slack/Teams, falling back to
 * `communicationChannelNamespace/communicationChannelName` (or `hostRef`)
 * from `providerTarget` for Telegram so reconciliation never crosses
 * workspaces, tenants, or bots.
 */
export function workspaceOrTargetKeyForIdentity(
  identity: ProviderIdentity | undefined | null
): string | undefined {
  if (!identity) return undefined
  const workspaceId = identity.providerWorkspaceId?.trim()
  if (workspaceId) return workspaceId
  const target = identity.providerTarget
  if (!target) return undefined
  const ns = target.communicationChannelNamespace?.trim()
  const name = target.communicationChannelName?.trim()
  if (ns && name) return `${ns}/${name}`
  const hostRef = target.hostRef?.trim()
  return hostRef || undefined
}

/**
 * Tenant-wide Teams person key: the lower-cased Entra object id, or null.
 * Returns a value only for a Teams identity whose `providerDirectoryUserId`
 * is a GUID; Slack and Telegram identities always yield `null`. Lower-cased
 * because control-api keys a Teams person by the lower-cased object id.
 */
export function directoryUserKeyForIdentity(
  identity: ProviderIdentity | undefined | null
): string | null {
  if (!identity || identity.medium !== 'teams') return null
  const directoryUserId = identity.providerDirectoryUserId
  if (typeof directoryUserId !== 'string' || !GUID_RE.test(directoryUserId)) return null
  return directoryUserId.toLowerCase()
}

export type DetailedAuthorizationFailure =
  | 'account_unresolved'
  | 'channel_access_denied'
  | 'configuration'
  | 'error'

/** The code control-api answers with `403` when the Slack app lacks `users:read.email`. */
const LOOKUP_PERMISSION_MISSING = 'lookup_permission_missing'

/**
 * Each broker code is bound to the exact HTTP status control-api emits it with.
 * Splits `404 medium_account_not_found` (`account_unresolved`, workspace-wide)
 * from `403 communication_channel_access_denied` (`channel_access_denied`,
 * single-channel), and reports `403 lookup_permission_missing` (the Slack app
 * lacks the `users:read.email` scope) as `configuration`, a failure that lasts
 * until the app is reinstalled. Everything else (5xx, timeouts, unrecognized
 * codes) is `'error'`. Callers treat `configuration` exactly as they treat
 * `'error'`; only the log line differs (`logResolveFailure`).
 */
export function classifyAuthorizationFailureDetailed(error: unknown): DetailedAuthorizationFailure {
  if (error instanceof WorkflowBrokerRequestError && error.code) {
    if (error.code === 'medium_account_not_found' && error.status === 404) {
      return 'account_unresolved'
    }
    if (error.code === 'communication_channel_access_denied' && error.status === 403) {
      return 'channel_access_denied'
    }
    if (error.code === LOOKUP_PERMISSION_MISSING && error.status === 403) {
      return 'configuration'
    }
  }
  return 'error'
}

/**
 * Logs a resolve failure at a site that goes on as for `'error'`. A
 * `configuration` failure repeats on every message from an unlinked sender
 * until the Slack app is reinstalled, so it is one error-level line naming the medium, the
 * CommunicationChannel ref and the code, in place of the site's own warn.
 * Every other class logs the site's warn unchanged.
 */
export function logResolveFailure(
  kind: DetailedAuthorizationFailure,
  identity: ProviderIdentity | undefined | null,
  siteWarn: { fields: Record<string, unknown>; message: string }
): void {
  if (kind === 'configuration') {
    logger.error(
      {
        medium: identity?.medium ?? null,
        communicationChannelRef: communicationChannelRefForIdentity(identity),
        code: LOOKUP_PERMISSION_MISSING,
      },
      'Slack app lacks the users:read.email scope; sender identity cannot be resolved until the app is reinstalled'
    )
    return
  }
  logger.warn(siteWarn.fields, siteWarn.message)
}

export interface ChannelReconcileFilter {
  medium: ExternalChannelType
  workspaceOrTargetKey?: string | null
  providerUserId: string
  /**
   * Tenant-wide Teams person key (`directoryUserKeyForIdentity`), or `null`
   * when the identity carries none (Slack, Telegram, or a Teams activity
   * without an object id). When both the filter and a record carry it, it
   * decides "same person" in place of `providerUserId`.
   */
  providerDirectoryUserId: string | null
  /** `null` = workspace/target-wide (`resolved` or `404`); string = single denied channel (`403`). */
  channelScope: string | null
  /** `null` = revoked (matches all in scope); string = resolved live user (matches `linkedUserId !== liveLinkedUserId`). */
  liveLinkedUserId: string | null
  /**
   * `<namespace>/<name>` of the denied CommunicationChannel. Set only for a
   * `403 communication_channel_access_denied` (with `channelScope`), so the
   * revoke ends the records of that CommunicationChannel and leaves those of
   * another CommunicationChannel in the same provider conversation. Absent or
   * `null` = every CommunicationChannel of the key.
   */
  communicationChannelRef?: string | null
}

export interface ChannelIdentityScopedRecord {
  medium?: string | null
  workspaceOrTargetKey?: string | null
  providerUserId?: string | null
  /**
   * Tenant-wide Teams person key of the record (`directoryUserKeyForIdentity`),
   * or `null` when its identity carries none (Slack, Telegram, or a Teams
   * record written without an object id).
   */
  providerDirectoryUserId: string | null
  providerChannelId?: string | null
  linkedUserId?: string | null
  /** `<namespace>/<name>` of the record's CommunicationChannel, or `null` when it names none. */
  communicationChannelRef?: string | null
}

/**
 * The CommunicationChannel ref of a record's provider identity: the same
 * completeness test as the session channel id (`communicationChannelRefOf`).
 */
export function communicationChannelRefForIdentity(
  identity: ProviderIdentity | undefined | null
): string | null {
  return communicationChannelRefOf(identity?.providerTarget)
}

/**
 * Strict scope predicate for `AgentStateMachine.reconcileChannelIdentity` (`R80`).
 * The record must be the same person: the Teams directory id when both the
 * record and the filter carry it, else the provider user id. Medium,
 * workspace or target key, channel scope and CommunicationChannel still
 * bound the match.
 */
export function matchesChannelReconcileTarget(
  record: ChannelIdentityScopedRecord,
  filter: ChannelReconcileFilter
): boolean {
  if (record.medium !== filter.medium) return false
  const filterDir = filter.providerDirectoryUserId
  const recordDir = record.providerDirectoryUserId
  if (filterDir !== null && recordDir !== null) {
    if (recordDir !== filterDir) return false
  } else if (record.providerUserId !== filter.providerUserId) return false

  const filterWs = filter.workspaceOrTargetKey?.trim() || null
  const recordWs = record.workspaceOrTargetKey?.trim() || null
  if (filterWs !== null || recordWs !== null) {
    if (filterWs !== recordWs) return false
  }

  if (filter.channelScope !== null) {
    if (record.providerChannelId !== filter.channelScope) return false
  }

  // CC-exact revoke: compared only when the filter names a CommunicationChannel;
  // a record that names none still matches, as before the CC was recorded.
  const filterRef = filter.communicationChannelRef ?? null
  const recordRef = record.communicationChannelRef ?? null
  if (filterRef !== null && recordRef !== null && recordRef !== filterRef) return false

  if (filter.liveLinkedUserId === null) {
    return true
  }
  return (record.linkedUserId ?? null) !== filter.liveLinkedUserId
}
