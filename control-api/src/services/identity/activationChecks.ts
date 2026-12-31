import { config } from '../../config.js'
import { type DbClient, assertDbReady } from '../../db.js'
import { rootLogger } from '../../observability/logger.js'
import { stableStringify } from '../../utils/stableStringify.js'
import {
  type ApprovedAdmin,
  type Manifest,
  type ManifestBlocker,
  readManifest,
} from '../identityMigration/manifest.js'
import { readRegistryConnection } from '../identityMigration/registryConnection.js'
import { lostConnection } from '../identityMigration/shared.js'
import { isRegistryAuthActive } from '../registryConnectionDb.js'
import {
  type ReviewedAddresses,
  byBindingKey,
  findCollisions,
  isFoundAtSignIn,
  reviewAddresses,
} from './activationAddresses.js'
import { type ActivationEvidence, digestOfEvidence, staleFields } from './activationEvidence.js'
import type { IdentityFloorReading } from './authorityMode.js'
import { readCanonicalConstraints } from './canonicalConstraints.js'

const logger = rootLogger.child({ module: 'identity-activation' })

/** Who is connected to the database, without an address. */
export type OpenConnection = { role: string; applicationName: string; connections: number }

/**
 * Why the switch is not made. It names people by id, and fields by name, and never has
 * a value that somebody typed.
 */
export type ActivationReason =
  /** A field of the evidence is missing, unknown or not in its form. */
  | { code: 'evidence_invalid'; field: string }
  /** The database is not the one of the release of this command. */
  | { code: 'schema_not_current' }
  /** The record of who administers is gone. */
  | { code: 'record_missing' }
  /** The evidence or the record is of another installation than the one of the call. */
  | { code: 'deployment_mismatch'; field: 'evidence' | 'record' }
  /** The release floor says that this installation has unified accounts already. */
  | { code: 'floor_says_canonical' }
  | { code: 'floor_unreadable' }
  /** With other evidence than this. */
  | { code: 'already_activated'; receiptId: string }
  /** It has had member accounts from the start. */
  | { code: 'installed_unified' }
  /** Rules of unified accounts are in the database although old accounts administer. */
  | { code: 'unexpected_rules'; rules: string[] }
  /** Older than 15 minutes, or from the future. */
  | { code: 'evidence_stale'; fields: string[] }
  | { code: 'connections_open'; connections: OpenConnection[] }
  /** A password check has not ended: docs/how-to/password-work-ownership-recovery.md. */
  | { code: 'password_work_abandoned'; rows: number }
  | { code: 'CANONICAL_EMAIL_COLLISION'; accounts: string[][] }
  /** With unified accounts a sign-in would not find this administrator, or somebody else. */
  | { code: 'administrator_address_unusable'; legacyAdminId: string; userId: string }
  /** The listed addresses changed, or nobody has looked at them. */
  | { code: 'addresses_not_reviewed'; digest: string }
  | { code: 'manifest_not_ready'; blockers: ManifestBlocker[] }
  /** Something about the administrators changed since the manifest of the evidence. */
  | { code: 'manifest_changed' }
  | { code: 'approved_list_differs'; missing: string[]; unexpected: string[] }
  /** The evidence keeps the Registry. Disconnect first, and connect again afterwards. */
  | { code: 'registry_window_not_decided' }
  /** There is a connection to the Registry. Disconnect first, and connect again afterwards. */
  | { code: 'registry_connected' }
  /** Under the locks the administrators were not exactly the approved ones. */
  | { code: 'designated_set_differs'; missing: string[]; unexpected: string[] }
  /** Somebody had a lock on this for too long. */
  | { code: 'busy'; waitedFor: string }
  | { code: 'timed_out' }

export type AuthorityRecordState =
  | { state: 'legacy' }
  | { state: 'activated'; receipt: Record<string, unknown> & { receiptId: string } }
  | { state: 'refused'; reason: ActivationReason }

type StoredRecord = {
  mode: 'legacy' | 'canonical'
  deploymentId: string | null
  activationReceipt: (Record<string, unknown> & { receiptId: string }) | null
}

/** Whether the switch is still to be made. A finished one is the answer to the same evidence. */
async function readRecordState(
  db: DbClient,
  deploymentId: string,
  evidence: ActivationEvidence
): Promise<AuthorityRecordState> {
  const refused = (reason: ActivationReason) => ({ state: 'refused', reason }) as const
  const found = await db.query(
    `SELECT mode, deployment_id AS "deploymentId", activation_receipt AS "activationReceipt"
       FROM identity_authority`
  )
  const record = found.rows[0] as StoredRecord | undefined
  if (!record) return refused({ code: 'record_missing' })
  // Old accounts have an id here only if somebody wrote one. It still has to be this one.
  if (record.deploymentId !== null && record.deploymentId !== deploymentId) {
    return refused({ code: 'deployment_mismatch', field: 'record' })
  }
  if (record.mode === 'legacy') {
    const { missing } = await readCanonicalConstraints(db)
    const rules = ALL_RULES.filter(rule => !missing.includes(rule))
    return rules.length > 0 ? refused({ code: 'unexpected_rules', rules }) : { state: 'legacy' }
  }
  const receipt = record.activationReceipt
  if (!receipt) return refused({ code: 'installed_unified' })
  return (receipt.evidence as { digest?: unknown } | undefined)?.digest ===
    digestOfEvidence(evidence)
    ? { state: 'activated', receipt }
    : refused({ code: 'already_activated', receiptId: receipt.receiptId })
}

export const ALL_RULES = [
  'users_email_binding_key',
  'users_admin_generation_guard',
  'control_admin_users_sealed',
]

/**
 * Everybody else who is connected to this database and could write to it. During the
 * switch nobody may: they would go on with what they have read before.
 *
 * A role is left out only if the database says that it cannot write: neither it nor a
 * role that it can become is a superuser, may create roles, owns something, has a right
 * to change a table or may run a function that has the rights of its owner. Processes of
 * PostgreSQL itself have no role.
 */
export async function readOpenConnections(db: DbClient): Promise<OpenConnection[]> {
  const found = await db.query(
    `WITH writers AS (
       SELECT r.oid
         FROM pg_roles r
        WHERE EXISTS (
          SELECT 1
            FROM pg_roles become
           WHERE pg_has_role(r.oid, become.oid, 'MEMBER')
             AND (become.rolsuper
                  OR become.rolcreaterole
                  OR become.rolname IN ('pg_write_all_data', 'pg_write_server_files',
                                        'pg_execute_server_program')
                  OR EXISTS (SELECT 1 FROM pg_database d
                              WHERE d.datname = current_database() AND d.datdba = become.oid)
                  OR EXISTS (
                    SELECT 1
                      FROM pg_namespace n
                     WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
                       AND (n.nspowner = become.oid
                            OR has_schema_privilege(become.oid, n.oid, 'CREATE')))
                  OR EXISTS (
                    SELECT 1
                      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                     WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
                       AND c.relkind IN ('r', 'p', 'v', 'f')
                       AND (c.relowner = become.oid
                            OR has_table_privilege(become.oid, c.oid,
                                                   'INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER')
                            OR has_any_column_privilege(become.oid, c.oid, 'INSERT, UPDATE')))
                  OR EXISTS (
                    SELECT 1
                      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                     WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
                       AND p.prosecdef AND p.prorettype <> 'trigger'::regtype
                       AND has_function_privilege(become.oid, p.oid, 'EXECUTE')))
        )
     )
     SELECT COALESCE(a.usename, '') AS role,
            COALESCE(a.application_name, '') AS "applicationName",
            count(*)::int AS connections
       FROM pg_stat_activity a
      WHERE a.datname = current_database()
        AND a.pid <> pg_backend_pid()
        AND a.usesysid IS NOT NULL
        AND (a.usesysid IN (SELECT oid FROM writers)
             OR NOT EXISTS (SELECT 1 FROM pg_roles r WHERE r.oid = a.usesysid))
      GROUP BY 1, 2
      ORDER BY 1, 2`
  )
  return found.rows as OpenConnection[]
}

/**
 * The accounts that the switch creates are not there yet, so nothing can look for them.
 * The switch does it once they are, with the rules in force, for these as well.
 */
async function addressReasons(
  db: DbClient,
  approved: ApprovedAdmin[],
  evidence: ActivationEvidence,
  addresses: ReviewedAddresses
): Promise<ActivationReason[]> {
  const reasons: ActivationReason[] = []
  const collisions = await findCollisions(db)
  if (collisions.length > 0) {
    reasons.push({ code: 'CANONICAL_EMAIL_COLLISION', accounts: collisions })
  }

  const existing = approved.filter(({ branch }) => branch === 'existing_user')
  const found = await db.query(
    `SELECT id::text AS "userId", email FROM users WHERE id = ANY($1::uuid[])`,
    [existing.map(({ userId }) => userId)]
  )
  const stored = new Map(
    (found.rows as { userId: string; email: string }[]).map(row => [row.userId, row])
  )
  const colliding = new Set(collisions.flat())
  for (const { legacyAdminId, userId } of existing) {
    // Of two accounts with one key no sign-in finds any, and that is the reason above.
    if (colliding.has(userId)) continue
    const account = stored.get(userId)
    if (account && (await isFoundAtSignIn(db, account, byBindingKey))) continue
    reasons.push({ code: 'administrator_address_unusable', legacyAdminId, userId })
  }

  if (addresses.accounts.length > 0 && evidence.reviewedAddresses !== addresses.digest) {
    reasons.push({ code: 'addresses_not_reviewed', digest: addresses.digest })
  }
  return reasons
}

const textOf = ({ legacyAdminId, userId, branch }: ApprovedAdmin) =>
  `${legacyAdminId} ${userId} ${branch}`

function manifestReasons(manifest: Manifest, evidence: ActivationEvidence): ActivationReason[] {
  const reasons: ActivationReason[] = []
  if (manifest.status !== 'READY_FOR_REVALIDATION') {
    reasons.push({ code: 'manifest_not_ready', blockers: manifest.blockers })
  }
  if (manifest.digest !== evidence.manifest.digest) reasons.push({ code: 'manifest_changed' })
  const [found, given] = [manifest.approved, evidence.manifest.approved]
  const isIn = (list: ApprovedAdmin[]) => {
    const texts = new Set(list.map(textOf))
    return (one: ApprovedAdmin) => texts.has(textOf(one))
  }
  const idsNotIn = (list: ApprovedAdmin[], other: ApprovedAdmin[]) =>
    list
      .filter(one => !isIn(other)(one))
      .map(({ legacyAdminId }) => legacyAdminId)
      .sort()
  const [missing, unexpected] = [idsNotIn(found, given), idsNotIn(given, found)]
  if (missing.length > 0 || unexpected.length > 0 || found.length !== given.length) {
    reasons.push({ code: 'approved_list_differs', missing, unexpected })
  }
  return reasons
}

/**
 * Whether what was done about the Registry is enough to switch. The Registry knows an
 * administrator by the id of their account, and that is another one afterwards. Nothing
 * is carried over: an installation disconnects before the switch, and connects again
 * when it has unified accounts. So a connection is refused, and `accepted_window`, which
 * would keep the access of the old administrators for a while, is refused too.
 *
 * The reasons are only codes, so the log says what to do.
 */
async function registryReasons(
  db: DbClient,
  evidence: ActivationEvidence
): Promise<ActivationReason[]> {
  const reasons = await findRegistryReasons(db, evidence)
  for (const { code } of reasons) {
    logger.warn(
      { event: 'identity_activation_registry_in_the_way', code },
      'Disconnect this installation from the Registry before the switch, and take the evidence ' +
        'again. Connect it again after the switch.'
    )
  }
  return reasons
}

async function findRegistryReasons(
  db: DbClient,
  { registry }: ActivationEvidence
): Promise<ActivationReason[]> {
  if (registry.status === 'accepted_window') return [{ code: 'registry_window_not_decided' }]
  if (registry.status === 'contained') return []
  const { connection } = await readRegistryConnection(db)
  // A managed deployment is connected through its configuration and has no row. The
  // question for a self-hosted one would read the same row again, on another connection.
  const isConnected =
    connection !== 'none' ||
    (config.registryConnectionMode === 'managed' && (await isRegistryAuthActive()))
  return isConnected ? [{ code: 'registry_connected' }] : []
}

/** A floor with old accounts has no identity keys at all, so it names no installation. */
function floorReasons(floor: IdentityFloorReading): ActivationReason[] {
  if (floor === 'unreadable') return [{ code: 'floor_unreadable' }]
  return floor.authority === null ? [] : [{ code: 'floor_says_canonical' }]
}

/** Only a table, a column or a migration that is missing is an answer. Anything else is a failure. */
export async function isSchemaCurrent(db: DbClient): Promise<boolean> {
  try {
    await assertDbReady(db)
    return true
  } catch (error) {
    const { code } = error as { code?: string }
    const isMissing = code === undefined || code === '42P01' || code === '42703'
    if (!isMissing || lostConnection(error) !== null) throw error
    logger.error(
      { event: 'identity_activation_schema_not_current', problem: (error as Error).message },
      'the database is not the one of this release'
    )
    return false
  }
}

export type Examination =
  | { state: 'activated'; receipt: Record<string, unknown> & { receiptId: string } }
  | {
      state: 'legacy'
      reasons: ActivationReason[]
      /** Null when a reason keeps the rest from being read. */
      manifest: Manifest | null
      addresses: ReviewedAddresses | null
    }

/**
 * Everything against the switch, all of it at once. Two reasons end the list early,
 * because nothing after them could be read or would mean anything: a schema of another
 * release, and a record that is not of a deployment with old accounts.
 *
 * `now` is the time of the database. Nothing is written.
 */
export async function examine(
  db: DbClient,
  input: {
    deploymentId: string
    evidence: ActivationEvidence
    floor: IdentityFloorReading
    now: Date
  }
): Promise<Examination> {
  const { deploymentId, evidence, floor, now } = input
  const only = (reason: ActivationReason): Examination => ({
    state: 'legacy',
    reasons: [reason],
    manifest: null,
    addresses: null,
  })
  if (!(await isSchemaCurrent(db))) return only({ code: 'schema_not_current' })
  const record = await readRecordState(db, deploymentId, evidence)
  if (record.state === 'refused') return only(record.reason)
  if (record.state === 'activated') return record

  const reasons = floorReasons(floor)
  if (evidence.deploymentId !== deploymentId) {
    reasons.push({ code: 'deployment_mismatch', field: 'evidence' })
  }
  const stale = staleFields(evidence, now)
  if (stale.length > 0) reasons.push({ code: 'evidence_stale', fields: stale })

  const connections = await readOpenConnections(db)
  if (connections.length > 0) reasons.push({ code: 'connections_open', connections })
  const work = await db.query('SELECT count(*)::int AS rows FROM password_verification_work')
  const { rows } = work.rows[0] as { rows: number }
  if (rows > 0) reasons.push({ code: 'password_work_abandoned', rows })

  reasons.push(...(await registryReasons(db, evidence)))
  const manifest = await readManifest(db, now)
  reasons.push(...manifestReasons(manifest, evidence))
  const addresses = await reviewAddresses(db)
  reasons.push(...(await addressReasons(db, manifest.approved, evidence, addresses)))
  return { state: 'legacy', reasons, manifest, addresses }
}
