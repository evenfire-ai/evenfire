import type { DbClient } from '../db.js'

export const UNIFIED_IDENTITY_CODEX_SIGN_IN_MIGRATION = '0189_unified_identity_codex_sign_in_states'

/**
 * Who started a sign-in to a Codex subscription in the browser. The provider sends
 * the browser to a public callback that has no session, so the state row has to
 * say whose administration is checked before the subscription is stored.
 *
 * `started_by` is the proof of an administrator who is a member account, in the
 * shape that parseStoredAdminProof accepts. It is NULL for an old account, for a
 * device sign-in, whose polls have a session, and for each row of a release that
 * does not know the column.
 *
 * The table keeps its privileges, which cover a new column too. Without a default
 * the column needs no rewrite. A second run changes nothing.
 */
export async function applyUnifiedIdentityCodexSignIn(db: Pick<DbClient, 'query'>): Promise<void> {
  await db.query(`
    ALTER TABLE codex_subscription_oauth_states
      ADD COLUMN IF NOT EXISTS started_by JSONB NULL
  `)
}
