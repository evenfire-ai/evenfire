import { type DbClient, type DbTransactionClient, pool, withTransaction } from '../db.js'
import {
  type ExternalChannelExclusionScope,
  WORKSPACE_SCOPE_KIND,
  exclusionCovers,
  storedProviderScopeId,
} from './externalChannelExclusions.js'
import { lockExternalChannelIdentityKeys } from './externalChannelIdentityKeyLock.js'
import {
  clearPreferredAccounts,
  disableExternalChannelIdentityKey,
} from './externalChannelIdentityService.js'
import {
  type ExternalChannelIdentityKey,
  type ExternalChannelMedium,
  type ExternalChannelMediumAdapter,
  externalChannelMediumAdapterFor,
} from './externalChannelMediumAdapters.js'
import {
  type ActingAdmin,
  actingAdminId,
  adminKindColumns,
  canonicalAdmin,
} from './identity/adminActor.js'

/**
 * What an administrator does with the exclusions from the external channels:
 * exclude a member, revert one exclusion, and list a member's exclusions. What
 * an exclusion covers is decided in `externalChannelExclusions.ts`.
 */

export type ExternalChannelExclusion = {
  id: string
  scope: ExternalChannelExclusionScope
  /** ISO 8601 timestamp. */
  createdAt: string
  /** The administrator, or null for an exclusion the upgrade wrote for an earlier removal. */
  createdBy: string | null
  /** Set only when `createdBy` is a member account. Otherwise it is an old administrator account. */
  createdByType?: 'canonical_admin'
  /** ISO 8601 timestamp, or null while the exclusion is active. */
  revertedAt: string | null
  revertedBy: string | null
  /** As `createdByType`. */
  revertedByType?: 'canonical_admin'
}

export type ExcludeMemberResult =
  /** `created` is false when the member was already excluded from the scope. */
  | { kind: 'excluded'; exclusion: ExternalChannelExclusion; created: boolean }
  | { kind: 'member_not_found' }
  /** The link the administrator removed had ended by then. Nothing was written. */
  | { kind: 'link_ended' }

const EXCLUSIONS_LIMIT = 100

const SLACK_WORKSPACE_ID_RE = /^T[A-Z0-9]+$/
const TEAMS_TENANT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const EXCLUSION_COLUMNS = `id,
            scope_kind AS "kind",
            provider_scope_id AS "providerScopeId",
            created_at AS "createdAt",
            created_by AS "createdBy",
            created_by_type AS "createdByType",
            reverted_at AS "revertedAt",
            reverted_by AS "revertedBy",
            reverted_by_type AS "revertedByType"`

/** The media whose account rows a scope can cover. */
const MEDIA_OF_SCOPE: Record<
  ExternalChannelExclusionScope['kind'],
  ReadonlyArray<ExternalChannelMedium | 'telegram'>
> = {
  all_channels: ['slack', 'teams', 'telegram'],
  slack_workspace: ['slack'],
  teams_tenant: ['teams'],
  telegram: ['telegram'],
}

type ExclusionRow = {
  id: string
  createdAt: Date
  createdBy: string | null
  createdByType: string | null
  revertedAt: Date | null
  revertedBy: string | null
  revertedByType: string | null
} & (
  | { kind: 'all_channels'; providerScopeId: null }
  | { kind: 'telegram'; providerScopeId: null }
  | { kind: 'slack_workspace' | 'teams_tenant'; providerScopeId: string }
)

function exclusionOf(row: ExclusionRow): ExternalChannelExclusion {
  return {
    id: row.id,
    scope:
      row.kind === 'all_channels' || row.kind === 'telegram'
        ? { kind: row.kind }
        : { kind: row.kind, providerScopeId: row.providerScopeId },
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
    ...(row.createdByType === 'canonical_admin' ? { createdByType: row.createdByType } : {}),
    revertedAt: row.revertedAt === null ? null : row.revertedAt.toISOString(),
    revertedBy: row.revertedBy,
    ...(row.revertedByType === 'canonical_admin' ? { revertedByType: row.revertedByType } : {}),
  }
}

/** The scope an administrator sent, or null when it is not one of the four valid forms. */
export function parseExclusionScope(value: unknown): ExternalChannelExclusionScope | null {
  if (typeof value !== 'object' || value === null) return null
  const { kind, providerScopeId } = value as { kind?: unknown; providerScopeId?: unknown }
  if (kind === 'all_channels' || kind === 'telegram') {
    return providerScopeId === undefined ? { kind } : null
  }
  if (kind !== 'slack_workspace' && kind !== 'teams_tenant') return null
  if (typeof providerScopeId !== 'string') return null
  const id = storedProviderScopeId(kind, providerScopeId)
  const valid = (kind === 'slack_workspace' ? SLACK_WORKSPACE_ID_RE : TEAMS_TENANT_ID_RE).test(id)
  return valid ? { kind, providerScopeId: id } : null
}

/** The scope that removing a link of this workspace or tenant excludes from. */
export function workspaceExclusionScope(
  medium: ExternalChannelMedium,
  providerScopeId: string
): ExternalChannelExclusionScope {
  return { kind: WORKSPACE_SCOPE_KIND[medium], providerScopeId }
}

/**
 * The member's exclusions, active ones first, then newest first, at most
 * `EXCLUSIONS_LIMIT`. `truncated` says that there are more.
 */
export async function listExclusions(
  userId: string
): Promise<{ items: ExternalChannelExclusion[]; truncated: boolean }> {
  const result = await pool.query(
    `SELECT ${EXCLUSION_COLUMNS}
       FROM external_channel_exclusions
      WHERE user_id = $1
      ORDER BY reverted_at IS NOT NULL, created_at DESC, id
      LIMIT $2`,
    [userId, EXCLUSIONS_LIMIT + 1]
  )
  const rows = result.rows as ExclusionRow[]
  return {
    items: rows.slice(0, EXCLUSIONS_LIMIT).map(exclusionOf),
    truncated: rows.length > EXCLUSIONS_LIMIT,
  }
}

/**
 * Excludes a member from a scope and ends every link they have there, in one
 * transaction. When the member is already excluded, it keeps the record and
 * ends whatever is linked again.
 *
 * The locks follow the order `externalChannelIdentityKeyLock.ts` documents: the
 * member's `users` row, the locks of the member's keys, the identities, the
 * account rows by ascending id. The `users` lock conflicts with the one every
 * link of the member takes, so a link either commits before the links are read
 * here, and is ended, or starts after this commits and can read the exclusion.
 *
 * A Telegram account can have rows of several members, one per conversation. An
 * exclusion that covers Telegram also ends the rows other members hold of an
 * account this member ever linked. Those members are not excluded.
 *
 * `isStillLinked` belongs to a remove button. It runs once the links are locked,
 * and false means the link had already ended, so nothing is written.
 */
export async function excludeMember(
  params: {
    userId: string
    scope: ExternalChannelExclusionScope
    createdBy: ActingAdmin
    isStillLinked?: (db: DbClient) => Promise<boolean>
  },
  db?: DbTransactionClient
): Promise<ExcludeMemberResult> {
  const { userId, scope } = params
  const run = async (db: DbTransactionClient): Promise<ExcludeMemberResult> => {
    if (!(await lockMember(db, userId))) return { kind: 'member_not_found' }

    // The key locks come before the identity rows, so the keys are read first
    // without a row lock. An identity can end while this waits for its key.
    const identities = await readActiveIdentitiesInScope(db, userId, scope)
    await lockExternalChannelIdentityKeys(
      db,
      identities.map(({ adapter, key }) => ({ medium: adapter.medium, key }))
    )
    const stillActive = await lockActiveIdentities(
      db,
      identities.map(({ id }) => id)
    )
    const accountIds = await lockActiveAccountRowsInScope(db, userId, scope)
    if (params.isStillLinked && !(await params.isStillLinked(db))) return { kind: 'link_ended' }

    const { exclusion, created } = await insertOrKeepExclusion(db, params)

    for (const { id, adapter, key } of identities) {
      if (!stillActive.has(id)) continue
      await disableExternalChannelIdentityKey(db, adapter, key, 'admin_removal')
    }
    // What is left are the rows no active identity of the member stands for, as
    // every Telegram row.
    const disabled = await db.query(
      `UPDATE workflow_approval_medium_accounts
          SET disabled_at = now(), updated_at = now()
        WHERE id = ANY($1::uuid[]) AND disabled_at IS NULL
        RETURNING id`,
      [accountIds]
    )
    await clearPreferredAccounts(
      db,
      (disabled.rows as Array<{ id: string }>).map(row => row.id)
    )
    return { kind: 'excluded', exclusion, created }
  }
  return db ? run(db) : withTransaction(run)
}

/**
 * Closes one active exclusion of the member; false when the member has no such
 * active exclusion. It links nobody again and leaves the ended identities as
 * they are. `clock_timestamp()` is read after the member's row is locked, so it
 * is later than the end of every link an exclusion ended before.
 */
export async function revertExclusion(
  params: {
    userId: string
    exclusionId: string
    revertedBy: ActingAdmin
  },
  db?: DbTransactionClient
): Promise<boolean> {
  const canonical = canonicalAdmin(params.revertedBy)
  const run = async (db: DbTransactionClient) => {
    if (!(await lockMember(db, params.userId))) return false
    const result = await db.query(
      `UPDATE external_channel_exclusions
          SET reverted_at = clock_timestamp(),
              reverted_by = $3${canonical ? ', reverted_by_type = $4' : ''}
        WHERE id = $1 AND user_id = $2 AND reverted_at IS NULL`,
      [
        params.exclusionId,
        params.userId,
        actingAdminId(params.revertedBy),
        ...(canonical ? [canonical.namespace] : []),
      ]
    )
    return (result.rowCount ?? 0) > 0
  }
  return db ? run(db) : withTransaction(run)
}

/**
 * Locks the member's row, whatever its lifecycle state; false when there is
 * none. `FOR NO KEY UPDATE` waits for a link, a confirm and a retirement of the
 * member, but not for a writer that only references the row.
 */
async function lockMember(db: DbClient, userId: string): Promise<boolean> {
  const result = await db.query(`SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE`, [userId])
  return (result.rowCount ?? 0) > 0
}

async function readActiveIdentitiesInScope(
  db: DbClient,
  userId: string,
  scope: ExternalChannelExclusionScope
): Promise<
  Array<{ id: string; adapter: ExternalChannelMediumAdapter; key: ExternalChannelIdentityKey }>
> {
  const result = await db.query(
    `SELECT id,
            medium,
            provider_scope_id AS "providerScopeId",
            provider_account_id AS "providerAccountId"
       FROM external_channel_identities
      WHERE user_id = $1 AND disabled_at IS NULL`,
    [userId]
  )
  return (
    result.rows as Array<{ id: string; medium: ExternalChannelMedium } & ExternalChannelIdentityKey>
  )
    .filter(row => exclusionCovers(scope, row))
    .map(({ id, medium, providerScopeId, providerAccountId }) => {
      const adapter = externalChannelMediumAdapterFor(medium)
      if (!adapter) throw new Error(`unsupported_external_channel_medium: ${medium}`)
      return { id, adapter, key: { providerScopeId, providerAccountId } }
    })
}

/** Locks those of the identities that are still active, and returns their ids. */
async function lockActiveIdentities(db: DbClient, ids: string[]): Promise<Set<string>> {
  const result = await db.query(
    `SELECT id
       FROM external_channel_identities
      WHERE id = ANY($1::uuid[]) AND disabled_at IS NULL
      ORDER BY id
      FOR UPDATE`,
    [ids]
  )
  return new Set((result.rows as Array<{ id: string }>).map(row => row.id))
}

/**
 * Locks, in one statement and by ascending id, the member's active account rows
 * in the scope and, when it covers Telegram, every active row of each Telegram
 * account with a stored row of the member. Returns their ids.
 */
async function lockActiveAccountRowsInScope(
  db: DbClient,
  userId: string,
  scope: ExternalChannelExclusionScope
): Promise<string[]> {
  const own = await db.query(
    `SELECT id, medium, provider_workspace_id AS "providerScopeId"
       FROM workflow_approval_medium_accounts
      WHERE user_id = $1 AND disabled_at IS NULL AND medium = ANY($2::text[])`,
    [userId, MEDIA_OF_SCOPE[scope.kind]]
  )
  const ownInScope = (
    own.rows as Array<{
      id: string
      medium: ExternalChannelMedium | 'telegram'
      providerScopeId: string | null
    }>
  ).filter(row => exclusionCovers(scope, row))
  const locked = await db.query(
    `SELECT id
       FROM workflow_approval_medium_accounts
      WHERE disabled_at IS NULL
        AND ((id = ANY($1::uuid[]) AND user_id = $2)
             OR ($3::boolean
                 AND medium = 'telegram'
                 AND provider_user_id IN (
                   SELECT provider_user_id
                     FROM workflow_approval_medium_accounts
                    WHERE user_id = $2 AND medium = 'telegram'
                 )))
      ORDER BY id
      FOR NO KEY UPDATE`,
    [
      ownInScope.map(row => row.id),
      userId,
      exclusionCovers(scope, { medium: 'telegram', providerScopeId: null }),
    ]
  )
  return (locked.rows as Array<{ id: string }>).map(row => row.id)
}

/** The caller holds the member's row, so no other exclusion of the member is being written. */
async function insertOrKeepExclusion(
  db: DbClient,
  params: { userId: string; scope: ExternalChannelExclusionScope; createdBy: ActingAdmin }
): Promise<{ exclusion: ExternalChannelExclusion; created: boolean }> {
  const { userId, scope } = params
  const providerScopeId =
    scope.kind === 'all_channels' || scope.kind === 'telegram'
      ? null
      : storedProviderScopeId(scope.kind, scope.providerScopeId)
  // The types require an administrator. An untyped caller that names none stores
  // an empty value, as before the kinds existed.
  const createdBy: ActingAdmin | null = params.createdBy ?? null
  const kind = adminKindColumns(createdBy, 5, { namespace: 'created_by_type' })
  const inserted = await db.query(
    `INSERT INTO external_channel_exclusions
       (user_id, scope_kind, provider_scope_id, created_by${kind.names})
     VALUES ($1, $2, $3, $4${kind.values})
     ON CONFLICT DO NOTHING
     RETURNING ${EXCLUSION_COLUMNS}`,
    [
      userId,
      scope.kind,
      providerScopeId,
      createdBy === null ? null : actingAdminId(createdBy),
      ...kind.params,
    ]
  )
  if ((inserted.rowCount ?? 0) > 0) {
    return { exclusion: exclusionOf(inserted.rows[0] as ExclusionRow), created: true }
  }
  const active = await db.query(
    `SELECT ${EXCLUSION_COLUMNS}
       FROM external_channel_exclusions
      WHERE user_id = $1 AND scope_kind = $2 AND provider_scope_id IS NOT DISTINCT FROM $3
        AND reverted_at IS NULL`,
    [userId, scope.kind, providerScopeId]
  )
  return { exclusion: exclusionOf(active.rows[0] as ExclusionRow), created: false }
}
