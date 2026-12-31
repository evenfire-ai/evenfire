import { randomUUID } from 'node:crypto'
import { config } from '../../config.js'
import type { DbClient } from '../../db.js'
import type { ControlAdminOnboarding } from '../controlAdminInvitationRegistrationService.js'
import { INVITATION_TTL_HOURS } from '../directory/invitationStore.js'
import { requireIdempotencyKey } from '../directory/users.js'
import { MemberRegistrationMisconfiguredError } from '../memberRegistrationErrors.js'
import { belongsToAccount } from './accountBinding.js'
import { type CanonicalAdminProof, withProtectedAdmin } from './adminProof.js'
import { sha256 } from './designation.js'
import { DesignationError, type Observed, requireGeneration } from './designationRules.js'

/**
 * The mail that tells a member that they are an administrator now. An administrator
 * asks for it after the promotion, which stays whatever happens to the mail.
 */

const ONBOARDING_OPERATION = 'administrator.onboarding_email'

/** An administrator as the page has shown them. */
export type ObservedAdministrator = Observed & { email: string }

/** Returns the address of the account now, or refuses when the person is not exactly this one. */
export async function requireObservedAdministrator(
  db: Pick<DbClient, 'query'>,
  { userId, generation, email }: ObservedAdministrator
): Promise<{ email: string; bindingKey: string }> {
  const found = await db.query(
    `SELECT email, lower(btrim(email)) AS "bindingKey"
       FROM users
      WHERE id = $1::uuid
        AND is_administrator
        AND lifecycle_state = 'active'
        AND admin_authority_generation::text = $2
        AND ${belongsToAccount('email', '$3::text')}`,
    // No text in PostgreSQL has a zero byte, and asking for one is an error.
    [userId, requireGeneration(generation), email.includes('\0') ? null : email]
  )
  const person = found.rows[0] as { email: string; bindingKey: string } | undefined
  if (!person) throw new DesignationError('target_changed')
  return person
}

/** What a repeated request sends again. The address is that of the account, see below. */
type StoredOnboarding = Omit<ControlAdminOnboarding, 'email'>

/**
 * Stores what the mail is made of, or returns what the same request has stored before.
 * The service takes an id again only with the same values, so they are stored before it
 * is asked, and a request whose answer got lost can be repeated.
 *
 * The address is not stored, because nobody can delete a receipt. It is the one that the
 * account has now, and the fingerprint tells whether the first request had the same.
 */
export async function prepareAdministratorOnboarding(
  proof: CanonicalAdminProof,
  target: ObservedAdministrator,
  idempotencyKey: string
): Promise<ControlAdminOnboarding> {
  const key = requireIdempotencyKey(idempotencyKey)
  const { controlUiBaseUrl, controlUiAppName: appName } = config
  // The service appends the path of the page to it, and refuses one of these.
  if (/[?#]/.test(controlUiBaseUrl)) {
    throw new MemberRegistrationMisconfiguredError(
      'CONTROL_API_CONTROL_UI_BASE_URL must not contain ? or #'
    )
  }

  return withProtectedAdmin(proof, { population: false, userIds: [] }, async db => {
    const { email, bindingKey } = await requireObservedAdministrator(db, target)
    // The receipt has the key only as a hash. With the key itself in here, nobody can
    // find the address by guessing.
    const intent = sha256(
      JSON.stringify({
        action: 'onboarding_email',
        userId: target.userId.toLowerCase(),
        address: bindingKey,
        idempotencyKey: key,
      })
    )
    const issuedAt = Date.now()
    const onboarding: StoredOnboarding = {
      onboardingUuid: randomUUID(),
      issuedAt: new Date(issuedAt).toISOString(),
      expiresAt: new Date(issuedAt + INVITATION_TTL_HOURS * 60 * 60 * 1000).toISOString(),
      controlUiBaseUrl,
      appName,
    }
    // Waits for a request with the same key that is not committed yet.
    await db.query(
      `INSERT INTO admin_operation_receipts
         (actor_user_id, operation, idempotency_key_hash, intent_fingerprint, result)
       VALUES ($1::uuid, $2, $3, $4, $5::jsonb)
       ON CONFLICT DO NOTHING`,
      [proof.userId, ONBOARDING_OPERATION, sha256(key), intent, JSON.stringify(onboarding)]
    )
    const found = await db.query(
      `SELECT intent_fingerprint AS intent, result
         FROM admin_operation_receipts
        WHERE actor_user_id = $1::uuid AND operation = $2 AND idempotency_key_hash = $3`,
      [proof.userId, ONBOARDING_OPERATION, sha256(key)]
    )
    const stored = found.rows[0] as { intent: string; result: StoredOnboarding }
    if (stored.intent !== intent) throw new DesignationError('idempotency_key_reused')
    return { ...stored.result, email }
  })
}
