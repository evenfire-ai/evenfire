import type { DbClient } from '../../db.js'
import { ALL_RULES } from './activationChecks.js'
import { readCanonicalConstraints } from './canonicalConstraints.js'

/** Where a deployment stands. People are named by id only. */
export type ActivationStatus = {
  /**
   * - `not_activated`: old accounts administer, and nothing of a switch is there.
   * - `activated`: it was switched, and all that belongs to it is there.
   * - `installed`: it has had member accounts from the start.
   * - `inconsistent`: what is there does not fit together, see the two lists.
   */
  status: 'not_activated' | 'activated' | 'installed' | 'inconsistent'
  mode: 'legacy' | 'canonical' | null
  setupState: 'setup_pending' | 'initialized' | null
  deploymentId: string | null
  /** Of the switch, or of the first setup. */
  receiptId: string | null
  missing: string[]
  unexpected: string[]
  /** Who administers now. An old account has no generation. */
  administrators: { id: string; generation: string | null }[]
}

type StoredRecord = {
  mode: 'legacy' | 'canonical'
  setupState: 'setup_pending' | 'initialized'
  deploymentId: string | null
  activated: boolean
  receiptId: string | null
  hasSessionLimit: boolean
}

const listed = (problems: Record<string, boolean>) =>
  Object.keys(problems).filter(name => problems[name])

/**
 * Reads the record, the receipt, the three rules and the administrators together. The
 * caller has begun a transaction with one snapshot and has read nothing in it.
 *
 * A switch that is being committed has the record locked. The lock comes first, because
 * a SELECT takes its snapshot before it waits and would then show the state of before.
 */
export async function readActivationStatus(
  db: DbClient,
  deploymentId: string
): Promise<ActivationStatus> {
  await db.query('LOCK TABLE identity_authority IN ACCESS SHARE MODE')
  const stored = await db.query(
    `SELECT mode, setup_state AS "setupState", deployment_id AS "deploymentId",
            activation_receipt IS NOT NULL AS activated,
            COALESCE(activation_receipt, setup_receipt)->>'receiptId' AS "receiptId",
            sessions_valid_after IS NOT NULL AS "hasSessionLimit"
       FROM identity_authority`
  )
  const record = stored.rows[0] as StoredRecord | undefined
  const missingRules = (await readCanonicalConstraints(db)).missing
  const isCanonical = record?.mode === 'canonical'
  const found = await db.query(
    isCanonical
      ? `SELECT id::text AS id, admin_authority_generation::text AS generation
           FROM users WHERE is_administrator AND lifecycle_state = 'active' ORDER BY id`
      : `SELECT id::text AS id, NULL AS generation
           FROM control_admin_users WHERE status = 'active' ORDER BY id`
  )
  const administrators = found.rows as ActivationStatus['administrators']

  const isOther = record !== undefined && ![null, deploymentId].includes(record.deploymentId)
  const missing = listed({ record: !record, deployment_id: isOther })
  const unexpected: string[] = []
  if (record && isCanonical) {
    const isSetUp = record.setupState === 'initialized'
    missing.push(
      ...missingRules,
      ...listed({
        receipt: isSetUp && !record.receiptId,
        sessions_valid_after: record.activated && !record.hasSessionLimit,
        administrators: isSetUp && administrators.length === 0,
      })
    )
  } else if (record) {
    unexpected.push(
      ...ALL_RULES.filter(rule => !missingRules.includes(rule)),
      ...listed({ receipt: record.activated })
    )
  }

  const consistent = !isCanonical ? 'not_activated' : record.activated ? 'activated' : 'installed'
  return {
    status: missing.length + unexpected.length > 0 ? 'inconsistent' : consistent,
    mode: record?.mode ?? null,
    setupState: record?.setupState ?? null,
    deploymentId: record?.deploymentId ?? null,
    receiptId: record?.receiptId ?? null,
    missing,
    unexpected,
    administrators,
  }
}
