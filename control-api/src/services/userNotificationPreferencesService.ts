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
    db.query(
      `SELECT preferred_medium AS "preferredMedium",
              preferred_account_id AS "preferredAccountId",
              channel_fallback_enabled AS "channelFallbackEnabled"
         FROM user_notification_preferences
        WHERE user_id = $1`,
      [userId]
    ),
    db.query(
      `SELECT DISTINCT medium
         FROM workflow_approval_medium_accounts
        WHERE user_id = $1
          AND disabled_at IS NULL
          AND NOT projected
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

  return {
    preferredMedium: normalizePreferredMedium(prefsRow?.preferredMedium),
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
  // Every preference field is optional: a field that is absent keeps its stored
  // value. A body that names no preference field writes nothing.
  const mediumNamed = input.preferredMedium !== undefined
  const fallbackNamed = input.channelFallbackEnabled !== undefined
  const accountProvided = input.preferredAccountId !== undefined
  if (!mediumNamed && !fallbackNamed && !accountProvided) {
    throw new Error('invalid_preferred_medium')
  }

  // A named preferredMedium is a valid medium or null.
  const preferredMedium =
    !mediumNamed || input.preferredMedium === null
      ? null
      : normalizePreferredMedium(input.preferredMedium)
  if (mediumNamed && input.preferredMedium !== null && !preferredMedium) {
    throw new Error('invalid_preferred_medium')
  }

  if (fallbackNamed && typeof input.channelFallbackEnabled !== 'boolean') {
    throw new Error('invalid_channel_fallback_enabled')
  }
  // An absent fallback is proposed as false: the INSERT arm stores false (the
  // column is NOT NULL), and the UPDATE arm keeps the stored value.
  const channelFallbackEnabled = input.channelFallbackEnabled === true
  if (input.channelFallbackOptIn !== undefined && typeof input.channelFallbackOptIn !== 'boolean') {
    throw new Error('invalid_channel_fallback_opt_in')
  }
  const optIn = input.channelFallbackOptIn === true

  // preferredAccountId: undefined preserves the stored value; null clears it; a
  // UUID is validated for ownership + active state.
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
          AND NOT projected
        LIMIT 1`,
      [userId, preferredMedium]
    )
    if (!verified.rows.length) {
      throw new Error('preferred_medium_not_verified')
    }
  }

  // Opt-in rule, decided inside the write statement: the fallback can be
  // turned on only by a request that carries channelFallbackOptIn: true, or over
  // a stored true (a missing row counts as false). An absent fallback proposes
  // false, so it never counts as turning it on. For an existing row the
  // DO UPDATE ... WHERE and SET are evaluated on the row version it locks, so a
  // concurrent writer's committed value decides the rule and is kept for every
  // field the request does not name ($7 medium named, $8 fallback named). A
  // stale client copy of true therefore cannot turn a stored false back on;
  // nothing is written.
  // For a missing row the INSERT's WHERE applies the same rule and cannot see a
  // row another request has not committed yet, so a first write of true without
  // the marker that overlaps an opt-in in flight gets 409: the answer of the
  // serial order in which it runs before that opt-in.
  const written = await db.query(
    `INSERT INTO user_notification_preferences
       (user_id, preferred_medium, preferred_account_id, channel_fallback_enabled, updated_at)
     SELECT $1::uuid, $2::text, $3::uuid, $4::boolean, NOW()
      WHERE NOT $4::boolean
         OR $6::boolean
         OR EXISTS (SELECT 1 FROM user_notification_preferences cur WHERE cur.user_id = $1::uuid)
     ON CONFLICT (user_id) DO UPDATE
       SET preferred_medium = CASE
             WHEN $7::boolean THEN EXCLUDED.preferred_medium
             ELSE user_notification_preferences.preferred_medium
           END,
           preferred_account_id = CASE
             WHEN $5::boolean THEN EXCLUDED.preferred_account_id
             ELSE user_notification_preferences.preferred_account_id
           END,
           channel_fallback_enabled = CASE
             WHEN $8::boolean THEN EXCLUDED.channel_fallback_enabled
             ELSE user_notification_preferences.channel_fallback_enabled
           END,
           updated_at = NOW()
       WHERE NOT EXCLUDED.channel_fallback_enabled
          OR $6::boolean
          OR user_notification_preferences.channel_fallback_enabled
     RETURNING user_id`,
    [
      userId,
      preferredMedium,
      preferredAccountId,
      channelFallbackEnabled,
      accountProvided,
      optIn,
      mediumNamed,
      fallbackNamed,
    ]
  )
  if ((written.rowCount ?? 0) === 0) {
    throw new Error('channel_fallback_opt_in_required')
  }

  return getUserNotificationPreferences(userId, db)
}
