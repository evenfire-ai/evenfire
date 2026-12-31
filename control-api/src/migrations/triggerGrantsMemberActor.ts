import type { DbClient } from '../db.js'
import { ensureCheck } from './unifiedIdentityAuthority.js'

export const TRIGGER_GRANTS_MEMBER_ACTOR_MIGRATION = '0191_trigger_grants_member_actor'

/**
 * Lets `trigger_grants_audit` say that a member made the change: `platform_user`,
 * for a team administrator who removes somebody. A member has no generation as an
 * administrator.
 *
 * An id without a kind is an old administrator account. While those administer, a
 * removal by a team administrator still writes none, and no earlier row changes.
 *
 * The CHECK reads each row once. A second run changes nothing.
 */
export async function applyTriggerGrantsMemberActor(db: Pick<DbClient, 'query'>): Promise<void> {
  await ensureCheck(db, {
    table: 'trigger_grants_audit',
    name: 'trigger_grants_audit_admin_actor_check',
    knows: 'platform_user',
    expression: `
      CASE
        WHEN admin_actor_namespace IS NULL THEN admin_actor_generation IS NULL
        WHEN admin_actor_namespace IN ('control_admin', 'platform_user')
          THEN operator_user_id IS NOT NULL AND admin_actor_generation IS NULL
        WHEN admin_actor_namespace = 'canonical_admin'
          THEN operator_user_id IS NOT NULL
               AND admin_actor_generation IS NOT NULL AND admin_actor_generation > 0
        ELSE false
      END`,
  })
}
