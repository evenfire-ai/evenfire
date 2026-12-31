import { readFile, readlink } from 'node:fs/promises'
import { join } from 'node:path'
import { config } from '../../config.js'
import type { DbClient } from '../../db.js'
import { UNIFIED_IDENTITY_AUTHORITY_MIGRATION } from '../../migrations/unifiedIdentityAuthority.js'
import { rootLogger } from '../../observability/logger.js'

const logger = rootLogger.child({ module: 'identity-authority' })

/**
 * Who administers this deployment: the accounts of `control_admin_users`
 * (`legacy`) or member accounts (`canonical`). The database says it in
 * `identity_authority`, and the release floor, which outlives a database
 * restore, confirms it. Where the two contradict each other the answer is
 * `unverifiable`, and administration, first setup and team creation by members
 * stay closed.
 */
export type AuthorityState =
  | { mode: 'legacy' }
  | { mode: 'canonical'; setup: 'setup_pending' | 'initialized'; deploymentId: string }
  | {
      mode: 'unverifiable'
      reason:
        | 'record_missing'
        | 'floor_says_canonical'
        | 'floor_record_missing'
        | 'floor_unreadable'
        | 'deployment_mismatch'
        | 'receipt_mismatch'
    }

/** The identity keys of ConfigMap `control-api-release-floor`. */
export type IdentityFloor = {
  authority: 'canonical' | null
  deploymentId: string | null
  receiptId: string | null
}

/** An absent floor has no keys. One that is damaged or cannot be read is `unreadable`. */
export type IdentityFloorReading = IdentityFloor | 'unreadable'

/** Refuses a request that the authority does not allow now. The response has only the code. */
export class LegacyAdminAuthorityError extends Error {
  readonly status = 503

  constructor(readonly code: 'authority_unverifiable' | 'legacy_accounts_closed') {
    super(code)
    this.name = 'LegacyAdminAuthorityError'
  }
}

type AuthorityRecord = {
  mode: 'legacy' | 'canonical'
  setup_state: 'setup_pending' | 'initialized'
  deployment_id: string | null
  setup_receipt: unknown
  activation_receipt: unknown
}

const UNDEFINED_TABLE = '42P01'

const isUndefinedTable = (error: unknown) =>
  (error as { code?: unknown } | null)?.code === UNDEFINED_TABLE

async function readRecord(db: Pick<DbClient, 'query'>): Promise<AuthorityRecord | undefined> {
  try {
    const result = await db.query(
      `SELECT mode, setup_state, deployment_id, setup_receipt, activation_receipt
         FROM identity_authority`
    )
    return result.rows[0] as AuthorityRecord | undefined
  } catch (error) {
    if (!isUndefinedTable(error)) throw error
    if (await authorityMigrationRan(db)) return undefined
    // A schema from before the record knows only the old accounts.
    return {
      mode: 'legacy',
      setup_state: 'initialized',
      deployment_id: null,
      setup_receipt: null,
      activation_receipt: null,
    }
  }
}

async function authorityMigrationRan(db: Pick<DbClient, 'query'>): Promise<boolean> {
  try {
    const result = await db.query('SELECT 1 FROM schema_migrations WHERE version = $1', [
      UNIFIED_IDENTITY_AUTHORITY_MIGRATION,
    ])
    return result.rows.length > 0
  } catch (error) {
    if (isUndefinedTable(error)) return false
    throw error
  }
}

/**
 * The id of the receipt that made the record canonical: the key `receiptId` of
 * the activation receipt, or of the setup receipt of a fresh installation.
 */
function receiptIdOf(record: AuthorityRecord): string | null {
  const receipt = record.activation_receipt ?? record.setup_receipt
  const id = (receipt as { receiptId?: unknown } | null)?.receiptId
  return typeof id === 'string' && id !== '' ? id : null
}

/** The id of the receipt of the record, or null when there is none. */
export async function readReceiptId(db: Pick<DbClient, 'query'>): Promise<string | null> {
  const record = await readRecord(db)
  return record ? receiptIdOf(record) : null
}

export async function readAuthority(
  db: Pick<DbClient, 'query'>,
  floor: IdentityFloor
): Promise<AuthorityState> {
  const record = await readRecord(db)
  if (!record) return { mode: 'unverifiable', reason: 'record_missing' }
  if (record.mode === 'legacy') {
    return floor.authority === null
      ? { mode: 'legacy' }
      : { mode: 'unverifiable', reason: 'floor_says_canonical' }
  }
  if (floor.authority === null) return { mode: 'unverifiable', reason: 'floor_record_missing' }
  if (record.deployment_id === null || record.deployment_id !== floor.deploymentId) {
    return { mode: 'unverifiable', reason: 'deployment_mismatch' }
  }
  if (floor.receiptId !== null && floor.receiptId !== receiptIdOf(record)) {
    return { mode: 'unverifiable', reason: 'receipt_mismatch' }
  }
  return { mode: 'canonical', setup: record.setup_state, deploymentId: record.deployment_id }
}

const isAbsent = (error: unknown) => (error as { code?: unknown } | null)?.code === 'ENOENT'

/** The value of a key, blank included, or null when the key is absent. */
async function readKey(dir: string, key: string): Promise<string | null> {
  try {
    return (await readFile(join(dir, key), 'utf8')).trim()
  } catch (error) {
    if (isAbsent(error)) return null
    throw error
  }
}

/** The directory that `..data` names now, or null when the volume has none. */
async function currentVersion(dir: string): Promise<string | null> {
  try {
    return await readlink(join(dir, '..data'))
  } catch (error) {
    if (isAbsent(error)) return null
    throw error
  }
}

const READ_ATTEMPTS = 3

/**
 * Reads the mounted ConfigMap. An update of the volume switches the link
 * `..data` to a new directory and removes the old one, so a file that is missing
 * during an update says nothing. The answer therefore counts only if the link
 * is the same before and after.
 *
 * `afterRead` lets a test change the volume in between.
 */
export async function readIdentityFloor(
  dir: string,
  afterRead?: () => Promise<void>
): Promise<IdentityFloorReading> {
  try {
    for (let attempt = 0; attempt < READ_ATTEMPTS; attempt += 1) {
      const version = await currentVersion(dir)
      const source = version === null ? dir : join(dir, version)
      const authority = await readKey(source, 'identityAuthority')
      const deploymentId = await readKey(source, 'deploymentId')
      const receiptId = await readKey(source, 'identityReceiptId')
      await afterRead?.()
      if ((await currentVersion(dir)) !== version) continue
      // Whoever writes an id writes the authority in the same request, so an id
      // without one, or a blank value, is damage. It must not look like a
      // deployment that has no authority recorded.
      const damaged =
        authority === null
          ? deploymentId !== null || receiptId !== null
          : authority !== 'canonical' || deploymentId === '' || receiptId === ''
      if (damaged) {
        logger.warn({ dir }, 'The identity keys of the release floor are damaged or unknown')
        return 'unreadable'
      }
      return { authority: authority === null ? null : 'canonical', deploymentId, receiptId }
    }
    logger.warn({ dir }, 'The release floor kept changing while it was read')
  } catch (error) {
    logger.warn({ err: error, dir }, 'The release floor cannot be read')
  }
  return 'unreadable'
}

const FLOOR_CACHE_MS = 5_000
let cachedFloor: { dir: string; readAt: number; reading: Promise<IdentityFloorReading> } | undefined

/**
 * The floor of this deployment, read at most every 5 seconds. A pod can be
 * older than its floor: a fresh installation starts it before the floor exists.
 */
export function cachedIdentityFloor(): Promise<IdentityFloorReading> {
  const dir = config.identityFloorDir
  const now = performance.now()
  if (!cachedFloor || cachedFloor.dir !== dir || now - cachedFloor.readAt >= FLOOR_CACHE_MS) {
    cachedFloor = { dir, readAt: now, reading: readIdentityFloor(dir) }
  }
  return cachedFloor.reading
}
