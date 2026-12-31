import type { DbClient } from '../../db.js'

/**
 * What has to hold before somebody becomes an administrator, stops being one, or is
 * removed or given another address by one. Every rule is asked under the locks of
 * lockPrincipals, in the transaction of the change.
 */

/** A person as the administrator saw them: the number changes with every change of their authority. */
export type Observed = { userId: string; generation: string }

/** What the administrator has confirmed, for whom. */
export type Confirmation = { action: 'demote' | 'retire'; userId: string }

const STATUS = {
  confirmation_required: 400,
  invalid_observed_generation: 400,
  not_found: 404,
  address_ambiguous: 409,
  email_already_exists: 409,
  idempotency_key_reused: 409,
  invitation_ended: 409,
  invitation_open: 409,
  last_administrator: 409,
  own_address_needs_confirmation: 409,
  self_reduction_forbidden: 409,
  target_changed: 409,
  target_retired: 409,
} as const

export class DesignationError extends Error {
  readonly status: number

  constructor(readonly code: keyof typeof STATUS) {
    super(code)
    this.name = 'DesignationError'
    this.status = STATUS[code]
  }
}

/** A generation as the answers of the API give it: decimal text, no number. */
export const isGeneration = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9]{1,19}$/.test(value)

export function requireGeneration(value: unknown): string {
  if (!isGeneration(value)) throw new DesignationError('invalid_observed_generation')
  return value
}

/** Refuses a confirmation that is missing, or that was given for something or somebody else. */
export function requireConfirmation(
  value: unknown,
  action: Confirmation['action'],
  userId: string
): Confirmation {
  const given = (value ?? {}) as Partial<Record<keyof Confirmation, unknown>>
  if (
    given.action !== action ||
    typeof given.userId !== 'string' ||
    given.userId.toLowerCase() !== userId.toLowerCase()
  ) {
    throw new DesignationError('confirmation_required')
  }
  return { action, userId: userId.toLowerCase() }
}

export type Person = { retired: boolean; isAdministrator: boolean; generation: string }

/**
 * A change that depends on the answer holds the lock on the row of this person. Only
 * managedRetirementRefusalNow asks without it, on purpose: it refuses early, and
 * whoever is not refused is asked again under the locks.
 */
export async function readPerson(
  db: Pick<DbClient, 'query'>,
  userId: string
): Promise<Person | null> {
  const result = await db.query(
    `SELECT lifecycle_state <> 'active' AS retired,
            is_administrator AS "isAdministrator",
            admin_authority_generation::text AS generation
       FROM users
      WHERE id = $1::uuid`,
    [userId]
  )
  return (result.rows[0] as Person | undefined) ?? null
}

/**
 * Returns the person if they still are who the administrator saw. `reducedBy` is the
 * administrator, for a change that takes rights away: nobody does that to
 * themselves.
 */
export async function requireObserved(
  db: Pick<DbClient, 'query'>,
  target: Observed,
  reducedBy?: string
): Promise<Person> {
  const person = await readPerson(db, target.userId)
  if (!person) throw new DesignationError('not_found')
  if (reducedBy === target.userId) throw new DesignationError('self_reduction_forbidden')
  if (person.retired) throw new DesignationError('target_retired')
  if (person.generation !== target.generation) throw new DesignationError('target_changed')
  return person
}

/**
 * The last barrier before the last administrator is demoted or removed. Through a
 * route it never stops anybody: an administrator acts there, and is somebody else.
 * It relies on the population lock.
 */
export async function requireAnotherAdministrator(
  db: Pick<DbClient, 'query'>,
  userId: string
): Promise<void> {
  const others = await db.query(
    `SELECT 1
       FROM users
      WHERE is_administrator AND lifecycle_state = 'active' AND id <> $1::uuid
      LIMIT 1`,
    [userId]
  )
  if (others.rows.length === 0) throw new DesignationError('last_administrator')
}
