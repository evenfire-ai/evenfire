import type { DbClient } from '../db.js'
import type { ExternalChannelDisableReason } from './externalChannelIdentityService.js'
import type {
  ExternalChannelIdentityKey,
  ExternalChannelMedium,
} from './externalChannelMediumAdapters.js'

/**
 * Who may not use the external channels (Slack, Teams, Telegram), and where.
 *
 * An exclusion is a row of `external_channel_exclusions`: one member and one
 * scope. It is active until an administrator reverts it. This module is the only
 * place that decides what an exclusion covers and which provider accounts it
 * reaches. Every read takes `db`, so a caller runs it on the pool or inside its
 * own transaction, after its locks. A failed read is the caller's failure: no
 * read answers "not excluded" in its place.
 */

type WorkspaceScopeKind = 'slack_workspace' | 'teams_tenant'

export type ExternalChannelExclusionScope =
  /** Every Slack workspace, every Teams tenant and Telegram, also those connected later. */
  | { kind: 'all_channels' }
  | { kind: WorkspaceScopeKind; providerScopeId: string }
  /** All of Telegram, which has no workspace. */
  | { kind: 'telegram' }

/**
 * Where a message, a link or a button came from. `providerScopeId` is null for
 * Telegram, and for a Slack channel whose workspace is not known yet: only an
 * exclusion from all channels covers that one.
 */
export type ExternalChannelReceivingScope = {
  medium: 'slack' | 'teams' | 'telegram'
  providerScopeId: string | null
}

export type ActiveExternalChannelExclusion = {
  id: string
  scope: ExternalChannelExclusionScope
}

export type ExternalChannelKeyLinkState = {
  /** The key belongs to an excluded or removed person: nobody links it or is resolved by it. */
  excluded: boolean
  /** No email link of the key. A code links it, unless it is also `excluded`. */
  emailLinkBlocked: boolean
}

/** The kind of the exclusion of one Slack workspace or one Teams tenant. */
export const WORKSPACE_SCOPE_KIND = {
  slack: 'slack_workspace',
  teams: 'teams_tenant',
} as const satisfies Record<ExternalChannelMedium, WorkspaceScopeKind>

/**
 * The end reasons that block an email link of the key for good. A removal by an
 * administrator is not one of them: it stops blocking once an exclusion that
 * covers it is reverted.
 */
const LASTING_EMAIL_BLOCKS = Object.keys({
  user_unlink: true,
  retire: true,
  email_revalidation: true,
} satisfies Record<Exclude<ExternalChannelDisableReason, 'admin_removal'>, true>)

/** The form `provider_scope_id` is stored and compared in. */
export function storedProviderScopeId(kind: WorkspaceScopeKind, raw: string): string {
  const id = raw.trim()
  return kind === 'teams_tenant' ? id.toLowerCase() : id
}

export function exclusionCovers(
  scope: ExternalChannelExclusionScope,
  receiving: ExternalChannelReceivingScope
): boolean {
  if (scope.kind === 'all_channels') return true
  if (scope.kind === 'telegram') return receiving.medium === 'telegram'
  if (receiving.medium === 'telegram' || receiving.providerScopeId === null) return false
  return (
    WORKSPACE_SCOPE_KIND[receiving.medium] === scope.kind &&
    storedProviderScopeId(scope.kind, receiving.providerScopeId) ===
      storedProviderScopeId(scope.kind, scope.providerScopeId)
  )
}

export function isExcludedFrom(
  exclusions: readonly ActiveExternalChannelExclusion[],
  receiving: ExternalChannelReceivingScope
): boolean {
  return exclusions.some(exclusion => exclusionCovers(exclusion.scope, receiving))
}

type ExclusionRow =
  | { id: string; kind: 'all_channels'; providerScopeId: null }
  | { id: string; kind: 'telegram'; providerScopeId: null }
  | { id: string; kind: WorkspaceScopeKind; providerScopeId: string }

function toActiveExclusion(row: ExclusionRow): ActiveExternalChannelExclusion {
  return {
    id: row.id,
    scope:
      row.kind === 'all_channels' || row.kind === 'telegram'
        ? { kind: row.kind }
        : { kind: row.kind, providerScopeId: row.providerScopeId },
  }
}

export async function readActiveExclusions(
  db: DbClient,
  userId: string
): Promise<ActiveExternalChannelExclusion[]> {
  const result = await db.query(
    `SELECT id, scope_kind AS "kind", provider_scope_id AS "providerScopeId"
       FROM external_channel_exclusions
      WHERE user_id = $1 AND reverted_at IS NULL`,
    [userId]
  )
  return (result.rows as ExclusionRow[]).map(toActiveExclusion)
}

/** `readActiveExclusions` of many users in one statement. A user with none is not in the map. */
export async function readActiveExclusionsByUser(
  db: Pick<DbClient, 'query'>,
  userIds: readonly string[]
): Promise<Map<string, ActiveExternalChannelExclusion[]>> {
  const result = await db.query(
    `SELECT user_id::text AS "userId", id, scope_kind AS "kind",
            provider_scope_id AS "providerScopeId"
       FROM external_channel_exclusions
      WHERE user_id = ANY($1::uuid[]) AND reverted_at IS NULL`,
    [userIds]
  )
  const byUser = new Map<string, ActiveExternalChannelExclusion[]>()
  for (const row of result.rows as Array<ExclusionRow & { userId: string }>) {
    byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), toActiveExclusion(row)])
  }
  return byUser
}

/**
 * What the ended identities of a Slack or Teams key allow, in one statement.
 * While the key has an active identity, both answers are false.
 *
 * `excluded` looks at the last holder: the user of the identity that ended last,
 * or each user when several ended at the same time. The key is excluded when
 *
 * - an active exclusion of a last holder covers the workspace or tenant,
 *   whatever ended the identity; or
 * - the last identity is a standing removal of a user who still exists. That is
 *   a removal with no exclusion record, for example one an earlier release wrote.
 *
 * A removal by an administrator is standing until a covering exclusion of its
 * user is reverted at or after the time it ended. The removal of a user who no
 * longer exists has none left, so it stands and keeps blocking the email.
 *
 * `emailLinkBlocked` looks at every ended identity of the key, not only the last.
 */
export async function readKeyLinkState(
  db: DbClient,
  key: ExternalChannelIdentityKey & { medium: ExternalChannelMedium }
): Promise<ExternalChannelKeyLinkState> {
  const scopeKind = WORKSPACE_SCOPE_KIND[key.medium]
  const covers = `(e.scope_kind = 'all_channels'
                   OR (e.scope_kind = $4 AND e.provider_scope_id = $5))`
  const result = await db.query(
    `WITH key_identities AS (
       SELECT i.disabled_at,
              i.disabled_reason,
              i.disabled_at = max(i.disabled_at) OVER () AS ended_last,
              EXISTS (SELECT 1 FROM users u WHERE u.id = i.user_id) AS user_exists,
              EXISTS (
                SELECT 1
                  FROM external_channel_exclusions e
                 WHERE e.user_id = i.user_id AND e.reverted_at IS NULL AND ${covers}
              ) AS user_excluded,
              i.disabled_reason = 'admin_removal' AND NOT EXISTS (
                SELECT 1
                  FROM external_channel_exclusions e
                 WHERE e.user_id = i.user_id AND e.reverted_at >= i.disabled_at AND ${covers}
              ) AS standing_removal
         FROM external_channel_identities i
        WHERE i.medium = $1 AND i.provider_scope_id = $2 AND i.provider_account_id = $3
     )
     SELECT COALESCE(bool_or(disabled_at IS NULL), false) AS "hasActive",
            COALESCE(
              bool_or(ended_last AND (user_excluded OR (standing_removal AND user_exists))),
              false
            ) AS "lastHolderExcluded",
            COALESCE(
              bool_or(disabled_reason = ANY($6::text[]) OR standing_removal),
              false
            ) AS "hasBlockingEnd"
       FROM key_identities`,
    [
      key.medium,
      key.providerScopeId,
      key.providerAccountId,
      scopeKind,
      storedProviderScopeId(scopeKind, key.providerScopeId),
      LASTING_EMAIL_BLOCKS,
    ]
  )
  const row = result.rows[0] as {
    hasActive: boolean
    lastHolderExcluded: boolean
    hasBlockingEnd: boolean
  }
  return {
    excluded: !row.hasActive && row.lastHolderExcluded,
    emailLinkBlocked: !row.hasActive && row.hasBlockingEnd,
  }
}

/**
 * Whether a Telegram account belongs to an excluded member: any stored row of
 * the account counts, active or disabled and in any conversation, because a
 * Telegram row does not say who disabled it.
 */
export async function isExcludedTelegramAccount(
  db: DbClient,
  providerUserId: string
): Promise<boolean> {
  const result = await db.query(
    `SELECT EXISTS (
       SELECT 1
         FROM workflow_approval_medium_accounts a
         JOIN external_channel_exclusions e ON e.user_id = a.user_id
        WHERE a.medium = 'telegram'
          AND a.provider_user_id = $1
          AND e.reverted_at IS NULL
          AND e.scope_kind IN ('all_channels', 'telegram')
     ) AS "excluded"`,
    [providerUserId]
  )
  return (result.rows[0] as { excluded: boolean }).excluded
}
