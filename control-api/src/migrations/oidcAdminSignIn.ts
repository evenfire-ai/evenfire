import type { DbClient } from '../db.js'
import { ensureCheck } from './unifiedIdentityAuthority.js'

export const OIDC_ADMIN_SIGN_IN_MIGRATION = '0190_oidc_admin_sign_in'

/**
 * Lets administrators sign in to Control UI through the provider.
 *
 * - `purpose` says whom an attempt signs in, and an administrator's gets a value
 *   of its own.
 * - `created_user` says whether an administrator's attempt created the account.
 *   Such an attempt never ends with an administrator session. It is NULL until
 *   that is known, for each member attempt and for each row of a release that
 *   does not know the column.
 *
 * The table keeps its privileges, which cover a new column too. Without a default
 * the column needs no rewrite. The CHECK reads each row once: an attempt lives ten
 * minutes, and a later one deletes it after a day. A second run changes nothing.
 */
export async function applyOidcAdminSignIn(db: Pick<DbClient, 'query'>): Promise<void> {
  await db.query(`
    ALTER TABLE oidc_protocol_attempts
      ADD COLUMN IF NOT EXISTS created_user BOOLEAN NULL
  `)
  await ensureCheck(db, {
    table: 'oidc_protocol_attempts',
    name: 'oidc_protocol_attempts_purpose_check',
    knows: 'admin-identity-proof-v1',
    expression: `purpose IN ('identity-proof-v1', 'admin-identity-proof-v1')`,
  })
}
