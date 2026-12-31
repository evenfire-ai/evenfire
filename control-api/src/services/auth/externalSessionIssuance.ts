import { type DbClient, pool, withTransaction } from '../../db.js'
import type { AuthClaims, TeamRole } from '../../profileTypes.js'
import { signExternalSessionToken } from '../../utils/auth/externalSessionAuthToken.js'
import {
  type EffectiveUserAccessPolicy,
  compareSemanticVersions,
} from '../access/userAccessPolicy.js'
import { sameBindingKey } from '../identity/accountBinding.js'
import type { ExternalSessionClient } from './externalSessionAuthentication.js'
import { ExternalSessionIssuanceUnavailableError } from './externalSessionIssuanceError.js'
import { legacySecurityCutoffRejects } from './legacySecurityCutoff.js'
import {
  createUserSession,
  loadSessionDatabaseNow,
  validateLegacyUserSession,
} from './userSessionService.js'

export type ExternalSessionContract = 'v1' | 'v2'
export { ExternalSessionIssuanceUnavailableError } from './externalSessionIssuanceError.js'

export type ExternalSessionSelection =
  | { status: 'selected'; contract: ExternalSessionContract }
  | { status: 'upgrade_required'; reason: string }

export type LegacyExternalSessionExchange =
  | { status: 'issued'; token: string; role: TeamRole }
  | { status: 'invalid_session' }
  | { status: 'membership_not_found' }

type SessionTransaction = <T>(work: (db: DbClient) => Promise<T>) => Promise<T>

/**
 * Lifecycle columns a caller read from the user row while holding that row's
 * lock (`FOR NO KEY UPDATE` or stronger) in the transaction of `db`.
 */
export type LockedUserLifecycle = { lifecycleState: unknown; lifecycleVersion: unknown }

type ExternalSessionIssuanceOptions =
  | {
      db?: Pick<DbClient, 'query'>
      policy: EffectiveUserAccessPolicy
      lockedUser?: undefined
    }
  | {
      db: Pick<DbClient, 'query'>
      policy: EffectiveUserAccessPolicy
      lockedUser: LockedUserLifecycle
    }

export function selectExternalSessionRepresentation(
  client: ExternalSessionClient,
  policy: EffectiveUserAccessPolicy
): ExternalSessionSelection {
  if (policy.enforceMinimumClient && policy.minimumClientVersion) {
    const comparison = client.version
      ? compareSemanticVersions(client.version, policy.minimumClientVersion)
      : null
    if (comparison === null || comparison < 0) {
      return { status: 'upgrade_required', reason: 'minimum_client_version' }
    }
  }

  if (client.requestedContract === 'v2') {
    return policy.issueV2
      ? { status: 'selected', contract: 'v2' }
      : { status: 'upgrade_required', reason: 'session_v2_issuance_unavailable' }
  }
  if (client.requestedContract === 'v1' || client.requestedContract === undefined) {
    return policy.issueV1
      ? { status: 'selected', contract: 'v1' }
      : { status: 'upgrade_required', reason: 'legacy_session_issuance_unavailable' }
  }
  return { status: 'upgrade_required', reason: 'unsupported_session_contract' }
}

export async function issueExternalUserSession(
  input: {
    contract: ExternalSessionContract
    userId: string
    email: string
    teamId: string | null
    role: TeamRole
    // Legacy callers may still supply the generation they observed. V1 issuance
    // never signs it: it signs the generation read under the user lock, either
    // the caller's `lockedUser` row or its own locked read below.
    authGeneration?: number
    authenticationMethods: string[]
  },
  options: ExternalSessionIssuanceOptions
): Promise<{ token: string; contract: ExternalSessionContract }> {
  const policy = options.policy
  if (input.contract === 'v2') {
    if (!policy.issueV2 || !policy.acceptV2) {
      throw new Error('user-session v2 issuance is not effective')
    }
    const sessionInput = {
      userId: input.userId,
      email: input.email,
      authenticationMethods: input.authenticationMethods,
    }
    const session = options.lockedUser
      ? await createUserSession(sessionInput, { db: options.db, userLocked: true })
      : options.db
        ? await createUserSession(sessionInput, { db: options.db })
        : await createUserSession(sessionInput)
    return { token: session.token, contract: 'v2' }
  }

  if (!policy.issueV1 || !policy.acceptV1) {
    throw new Error('legacy user-session issuance is not effective')
  }

  const lockedUser = options.lockedUser
  const issueLegacy = async (db: Pick<DbClient, 'query'>) => {
    const row = lockedUser
      ? {
          lifecycle_state: lockedUser.lifecycleState,
          lifecycle_version: lockedUser.lifecycleVersion,
        }
      : ((
          await db.query(
            `SELECT lifecycle_state, lifecycle_version
               FROM users
              WHERE id = $1
              FOR NO KEY UPDATE`,
            [input.userId]
          )
        ).rows[0] as { lifecycle_state?: unknown; lifecycle_version?: unknown } | undefined)
    const authGeneration = Number(row?.lifecycle_version)
    if (
      row?.lifecycle_state !== 'active' ||
      !Number.isSafeInteger(authGeneration) ||
      authGeneration < 1
    ) {
      throw new Error('legacy user-session issuance requires an active lifecycle generation')
    }
    const issuedAt = Math.floor((await loadSessionDatabaseNow(db)).getTime() / 1000)
    const epoch = await db.query(
      `SELECT valid_after
         FROM external_user_session_security_epochs
        WHERE user_id = $1
        LIMIT 1`,
      [input.userId]
    )
    const validAfter = (epoch.rows[0] as { valid_after?: Date | string | null } | undefined)
      ?.valid_after
    if (legacySecurityCutoffRejects(issuedAt, validAfter)) {
      throw new ExternalSessionIssuanceUnavailableError()
    }
    return signExternalSessionToken({
      userId: input.userId,
      email: input.email,
      teamId: input.teamId,
      role: input.role,
      authGeneration,
      iat: issuedAt,
    })
  }

  return {
    token: options.db ? await issueLegacy(options.db) : await withTransaction(issueLegacy),
    contract: 'v1',
  }
}

/**
 * Revalidates and replaces a legacy V1 representation from one locked snapshot.
 * Lock order: user/lifecycle -> epoch/revocation reads -> membership -> signing.
 */
export async function exchangeLegacyExternalUserSession(
  input: {
    token: string
    claims: AuthClaims
    userId: string
    email: string
    teamId: string
    role: TeamRole
  },
  options: {
    policy: EffectiveUserAccessPolicy
    transaction?: SessionTransaction
    onDatabaseFailure?: (error: unknown) => unknown
    /** What the caller has found out. Outer spaces are then no part of an address. */
    unifiedAccounts?: boolean
  }
): Promise<LegacyExternalSessionExchange> {
  const { unifiedAccounts = false } = options
  const spelled = (address: string) => (unifiedAccounts ? address.trim() : address).toLowerCase()
  if (
    input.claims.userId !== input.userId ||
    spelled(input.claims.email) !== spelled(input.email)
  ) {
    return { status: 'invalid_session' }
  }
  const run =
    options.transaction ??
    (<T>(work: (db: DbClient) => Promise<T>) =>
      withTransaction(work, pool, { onDatabaseFailure: options.onDatabaseFailure }))
  return run(async db => {
    const validation = await validateLegacyUserSession(input.token, input.claims, {
      db,
      lockUser: true,
    })
    if (validation.status !== 'valid') return { status: 'invalid_session' }

    const membership = await db.query(
      `SELECT tm.role, u.lifecycle_state, u.lifecycle_version
         FROM users u
         JOIN team_members tm ON tm.user_id = u.id
        WHERE u.id = $1
          AND ${unifiedAccounts ? sameBindingKey('u.email', '$2') : 'LOWER(u.email) = LOWER($2)'}
          AND tm.team_id = $3
          AND tm.status = 'active'
          AND u.lifecycle_state = 'active'
        LIMIT 1
        FOR UPDATE OF tm`,
      [input.userId, input.email, input.teamId]
    )
    const row = membership.rows[0] as
      | { role?: TeamRole; lifecycle_state?: unknown; lifecycle_version?: number | string }
      | undefined
    if (!row?.role || row.role !== input.role) return { status: 'membership_not_found' }

    // validateLegacyUserSession({ lockUser: true }) holds the user row lock in
    // this transaction, so the lifecycle read above is the locked snapshot.
    const issued = await issueExternalUserSession(
      {
        contract: 'v1',
        userId: input.userId,
        email: input.email,
        teamId: input.teamId,
        role: row.role,
        authGeneration: Number(row.lifecycle_version),
        authenticationMethods: [],
      },
      {
        db,
        policy: options.policy,
        lockedUser: {
          lifecycleState: row.lifecycle_state,
          lifecycleVersion: row.lifecycle_version,
        },
      }
    )
    return { status: 'issued', token: issued.token, role: row.role }
  })
}
