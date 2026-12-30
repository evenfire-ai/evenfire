import { z } from 'zod'
import type { DbClient } from '../../db.js'
import { classifyCredential } from './classification.js'
import type {
  AdminFact,
  LinkFact,
  OidcFact,
  PlanFact,
  SourceObservation,
  StoredResolution,
  UserFact,
} from './types.js'

const storedResolution = z.strictObject({
  disposition: z.enum(['same_person', 'distinct_person']),
  targetUserId: z.string().nullable(),
  distinctUserIds: z.array(z.string()),
  observedDigest: z.string().nullable(),
  observedRevision: z.number(),
  observedTargetUserId: z.string().nullable(),
  targetGenerations: z
    .strictObject({
      lifecycleVersion: z.string(),
      passwordAuthGeneration: z.string(),
      adminAuthorityGeneration: z.string(),
    })
    .nullable(),
  corroboration: z.strictObject({
    identityRecord: z.string(),
    controlOfBothAccounts: z.string(),
  }),
  reason: z.string(),
}) satisfies z.ZodType<StoredResolution>

// Only the ids are read back. What matched them is worked out again each time.
const storedContenders = z.array(z.object({ userId: z.string().min(1) }))

type StoredPlan = Omit<PlanFact, 'revision' | 'resolution' | 'contenderIds'> & {
  revision: string
  contenders: unknown
  resolution: unknown
}

/**
 * A stored plan does not have the form in which this service writes it. Reading
 * it as "nothing stored" would hide that. The message says what is wrong and
 * where, and never the value that was found.
 */
export class UnreadablePlanError extends Error {
  constructor(
    readonly legacyAdminId: string,
    what: string,
    problems: string
  ) {
    super(`the stored ${what} for administrator ${legacyAdminId} is malformed: ${problems}`)
    this.name = 'UnreadablePlanError'
  }
}

function problemOf(issue: z.core.$ZodIssue): string {
  if (issue.code === 'unrecognized_keys') {
    return issue.keys.map(key => `${[...issue.path, key].join('.')} (unknown field)`).join(', ')
  }
  return `${issue.path.join('.') || 'the whole value'} (${issue.code})`
}

function readStored<T>(what: string, adminId: string, type: z.ZodType<T>, value: unknown): T {
  const parsed = type.safeParse(value)
  if (parsed.success) return parsed.data
  const problems = parsed.error.issues.map(problemOf).join(', ')
  throw new UnreadablePlanError(adminId, what, problems)
}

function readPlan({ contenders, ...row }: StoredPlan): PlanFact {
  const adminId = row.legacyAdminId
  return {
    ...row,
    contenderIds: readStored('contender list', adminId, storedContenders, contenders).map(
      contender => contender.userId
    ),
    revision: Number(row.revision),
    resolution: readStored('decision', adminId, storedResolution.nullable(), row.resolution),
  }
}

/** Replaces the password hash of a row by what may be kept of it. */
function withoutHash<Fact extends { credential: unknown }>(row: unknown): Fact {
  const { passwordHash, ...columns } = row as { passwordHash: string | null }
  return { ...columns, credential: classifyCredential(passwordHash) } as unknown as Fact
}

/**
 * Reads the administrators, the members and what relates them.
 *
 * The caller owns the transaction. It has to be REPEATABLE READ, so that all
 * statements see one snapshot. They only read, and lock no row, so that no
 * sign-in or account change waits for them. No password hash is returned.
 */
export async function observeSources(db: DbClient): Promise<SourceObservation> {
  const admins = await db.query(
    `SELECT id::text AS id, email, lower(email) AS "emailLower",
            lower(btrim(email)) AS "emailLowerBtrim", username, role, status,
            session_version AS "sessionVersion", password_hash AS "passwordHash"
       FROM control_admin_users`
  )
  const users = await db.query(
    `SELECT id::text AS id, email, lower(email) AS "emailLower",
            lower(btrim(email)) AS "emailLowerBtrim", lifecycle_state AS "lifecycleState",
            lifecycle_version::text AS "lifecycleVersion",
            password_auth_generation::text AS "passwordAuthGeneration",
            admin_authority_generation::text AS "adminAuthorityGeneration",
            password_hash AS "passwordHash"
       FROM users`
  )
  const links = await db.query(
    `SELECT id::text AS id, lineage_id::text AS "lineageId", generation,
            user_id::text AS "userId", control_admin_id::text AS "adminId", source, state,
            row_version::text AS "rowVersion"
       FROM gfs_desktop_operator_links`
  )
  const oidcLinks = await db.query(
    `SELECT connection_id AS "connectionId", issuer, subject, user_id::text AS "userId"
       FROM user_oidc_links`
  )
  const removed = await db.query(
    `SELECT DISTINCT target_user_id::text AS id
       FROM desktop_user_retirement_operations
      WHERE outcome = 'deleted'`
  )
  const plans = await db.query(
    `SELECT legacy_admin_id::text AS "legacyAdminId", proposed_user_id::text AS "proposedUserId",
            observed_target_user_id::text AS "observedTargetUserId", contenders,
            revision::text AS revision, observation_digest AS "observationDigest", resolution
       FROM identity_migration_plans`
  )
  return {
    admins: admins.rows.map(row => withoutHash<AdminFact>(row)),
    users: users.rows.map(row => withoutHash<UserFact>(row)),
    links: links.rows as LinkFact[],
    oidcLinks: oidcLinks.rows as OidcFact[],
    removedUserIds: (removed.rows as { id: string }[]).map(row => row.id),
    plans: (plans.rows as StoredPlan[]).map(readPlan),
  }
}
