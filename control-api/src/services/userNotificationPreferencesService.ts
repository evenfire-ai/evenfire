import { type DbClient, pool } from '../db.js'
import { getVerifiedMediumAccountById } from './workflowApprovalMediumIdentityService.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type WorkflowApprovalNotificationMedium = 'telegram' | 'slack' | 'teams'

export type UserNotificationPreferences = {
  preferredMedium: WorkflowApprovalNotificationMedium | null
  preferredAccountId: string | null
  channelFallbackEnabled: boolean
  verifiedMedia: WorkflowApprovalNotificationMedium[]
}

function normalizePreferredMedium(value: unknown): WorkflowApprovalNotificationMedium | null {
  const medium = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (medium === 'telegram' || medium === 'slack' || medium === 'teams') return medium
  return null
}

export async function getUserNotificationPreferences(
  userId: string,
  db: DbClient = pool
): Promise<UserNotificationPreferences> {
  const [prefsResult, mediaResult] = await Promise.all([
    // The preferred account is reported only while it is an active account
    // owned by the user; the stored row is not rewritten by a read.
    db.query(
      `SELECT unp.preferred_medium AS "preferredMedium",
              pa.id AS "preferredAccountId",
              unp.channel_fallback_enabled AS "channelFallbackEnabled"
         FROM user_notification_preferences unp
         LEFT JOIN workflow_approval_medium_accounts pa
           ON pa.id = unp.preferred_account_id
          AND pa.user_id = unp.user_id
          AND pa.disabled_at IS NULL
        WHERE unp.user_id = $1`,
      [userId]
    ),
    db.query(
      `SELECT DISTINCT medium
         FROM workflow_approval_medium_accounts
        WHERE user_id = $1
          AND disabled_at IS NULL
        ORDER BY medium`,
      [userId]
    ),
  ])

  const prefsRow = prefsResult.rows[0] as
    | {
        preferredMedium: string | null
        preferredAccountId: string | null
        channelFallbackEnabled: boolean
      }
    | undefined
  const verifiedMedia = (mediaResult.rows as Array<{ medium: string | null }>)
    .map(row => normalizePreferredMedium(row.medium))
    .filter((medium): medium is WorkflowApprovalNotificationMedium => medium !== null)

  // The preferred medium is reported only while the user has an active account
  // in it, so a client that echoes the read never sends an unusable medium.
  const storedMedium = normalizePreferredMedium(prefsRow?.preferredMedium)
  return {
    preferredMedium: storedMedium && verifiedMedia.includes(storedMedium) ? storedMedium : null,
    preferredAccountId: prefsRow?.preferredAccountId ?? null,
    // The external channel fallback is opt-in: no row means off.
    channelFallbackEnabled: prefsRow?.channelFallbackEnabled ?? false,
    verifiedMedia,
  }
}

export async function upsertUserNotificationPreferences(
  userId: string,
  input: {
    preferredMedium?: unknown
    preferredAccountId?: unknown
    channelFallbackEnabled?: unknown
    channelFallbackOptIn?: unknown
  },
  db: DbClient = pool
): Promise<UserNotificationPreferences> {
  // Strict PUT semantics: preferredMedium must be explicitly provided (a valid medium or null).
  if (input.preferredMedium === undefined) {
    throw new Error('invalid_preferred_medium')
  }
  const preferredMedium =
    input.preferredMedium === null ? null : normalizePreferredMedium(input.preferredMedium)
  if (input.preferredMedium !== null && !preferredMedium) {
    throw new Error('invalid_preferred_medium')
  }

  if (typeof input.channelFallbackEnabled !== 'boolean') {
    throw new Error('invalid_channel_fallback_enabled')
  }
  const channelFallbackEnabled = input.channelFallbackEnabled
  if (input.channelFallbackOptIn !== undefined && typeof input.channelFallbackOptIn !== 'boolean') {
    throw new Error('invalid_channel_fallback_opt_in')
  }
  const optIn = input.channelFallbackOptIn === true

  // preferredAccountId is OPTIONAL (backward-compatible): undefined preserves the
  // stored value; null clears it; a UUID is validated for ownership + active state.
  const accountProvided = input.preferredAccountId !== undefined
  let preferredAccountId: string | null = null
  if (accountProvided && input.preferredAccountId !== null) {
    if (typeof input.preferredAccountId !== 'string' || !UUID_RE.test(input.preferredAccountId)) {
      throw new Error('preferred_account_not_found')
    }
    const account = await getVerifiedMediumAccountById(userId, input.preferredAccountId, db)
    if (!account) {
      throw new Error('preferred_account_not_found')
    }
    preferredAccountId = account.id
  }

  if (preferredMedium) {
    const verified = await db.query(
      `SELECT 1
         FROM workflow_approval_medium_accounts
        WHERE user_id = $1
          AND medium = $2
          AND disabled_at IS NULL
        LIMIT 1`,
      [userId, preferredMedium]
    )
    if (!verified.rows.length) {
      throw new Error('preferred_medium_not_verified')
    }
  }

  // Opt-in rule, decided inside the write statement: the fallback can be
  // turned on only by a request that carries channelFallbackOptIn: true, or over
  // a stored true (a missing row counts as false). For an existing row the
  // DO UPDATE ... WHERE is evaluated on the row version it locks, so a
  // concurrent writer's committed value decides. A stale client copy of true
  // therefore cannot turn a stored false back on; nothing is written.
  const written = await db.query(
    `INSERT INTO user_notification_preferences
       (user_id, preferred_medium, preferred_account_id, channel_fallback_enabled, updated_at)
     SELECT $1::uuid, $2::text, $3::uuid, $4::boolean, NOW()
      WHERE NOT $4::boolean
         OR $6::boolean
         OR EXISTS (SELECT 1 FROM user_notification_preferences cur WHERE cur.user_id = $1::uuid)
     ON CONFLICT (user_id) DO UPDATE
       SET preferred_medium = EXCLUDED.preferred_medium,
           preferred_account_id = CASE
             WHEN $5::boolean THEN EXCLUDED.preferred_account_id
             ELSE user_notification_preferences.preferred_account_id
           END,
           channel_fallback_enabled = EXCLUDED.channel_fallback_enabled,
           updated_at = NOW()
       WHERE NOT EXCLUDED.channel_fallback_enabled
          OR $6::boolean
          OR user_notification_preferences.channel_fallback_enabled
     RETURNING user_id`,
    [userId, preferredMedium, preferredAccountId, channelFallbackEnabled, accountProvided, optIn]
  )
  if ((written.rowCount ?? 0) === 0) {
    throw new Error('channel_fallback_opt_in_required')
  }

  return getUserNotificationPreferences(userId, db)
}
