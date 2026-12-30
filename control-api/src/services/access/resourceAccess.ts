import { z } from 'zod'
import type { DbClient } from '../../db.js'
import { isCanonicalUuid, isValidK8sName } from './brokerHostBinding.js'
import { type HostAccess, resolveHostAccess } from './hostAccess.js'
import { ACTIVE_USER, isAccessAllowed } from './membershipGrants.js'
import { type WorkflowAccess, resolveWorkflowAccess } from './workflowAccess.js'

const k8sName = z.string().refine(isValidK8sName)

/** One resource a user can be let into: a Host or a workflow recipe. */
export const accessResourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('host'), ref: k8sName }),
  z.strictObject({ kind: z.literal('recipe'), namespace: k8sName, name: k8sName }),
])
export type AccessResource = z.infer<typeof accessResourceSchema>

export function isSameResource(a: AccessResource, b: AccessResource): boolean {
  if (a.kind === 'host') return b.kind === 'host' && a.ref === b.ref
  return b.kind === 'recipe' && a.namespace === b.namespace && a.name === b.name
}

type Queryable = Pick<DbClient, 'query'>

const resolveAccess = (
  db: Queryable,
  userId: string,
  resource: AccessResource
): Promise<HostAccess | WorkflowAccess> =>
  resource.kind === 'host'
    ? resolveHostAccess(db, userId, resource.ref)
    : resolveWorkflowAccess(db, userId, resource)

/**
 * Whether `userId` reaches `resource`. This does not authenticate, nor does it
 * tell whether the resource still exists in Kubernetes. Throws on a DB error.
 */
export async function isResourceAccessAllowed(
  db: Queryable,
  userId: string,
  resource: AccessResource
): Promise<boolean> {
  return isAccessAllowed(await resolveAccess(db, userId, resource))
}

export interface SessionPrincipal {
  sub: string
  sid: string
  /** The version the session had when the caller's credential was issued. */
  sv: number
}

export interface LiveResourceAccess {
  sessionLive: boolean
  access: HostAccess | WorkflowAccess
}

// `$1` is the user, as in the access queries. A missing row is a session that is
// not live: signing in again deletes the revoked sessions of the user.
const sessionLiveSql = (sid: string, sv: string) => `EXISTS (
         SELECT 1
           FROM external_user_sessions s
           JOIN (SELECT u.id FROM ${ACTIVE_USER}) owner ON owner.id = s.user_id
          WHERE s.sid = ${sid}::uuid
            AND s.session_version = ${sv}
            AND s.revoked_at IS NULL
            AND s.idle_expires_at > NOW()
            AND s.absolute_expires_at > NOW()
       )`

/**
 * Whether the session of `principal` is live right now, and how its user reaches
 * `resource`, in one statement that only reads. Throws on a DB error.
 *
 * This is not `validateUserSessionClaims`, which takes any `jti` but the one of
 * the session token for a stolen token and revokes the session: a credential
 * derived from a session has a `jti` of its own.
 */
export async function checkLiveResourceAccess(
  db: Queryable,
  principal: SessionPrincipal,
  resource: AccessResource
): Promise<LiveResourceAccess> {
  const { sub, sid, sv } = principal
  if (!isCanonicalUuid(sid)) {
    return { sessionLive: false, access: await resolveAccess(db, sub, resource) }
  }
  let sessionLive: boolean | undefined
  // The session is read by the statement that the access rule itself sends, so
  // the rule keeps its own refusals and its own reading of the rows.
  const withSession: Queryable = {
    query: async (accessSql, accessValues = []) => {
      const values = [...(accessValues as unknown[]), sid, sv]
      const result = await db.query(
        `SELECT ${sessionLiveSql(`$${values.length - 1}`, `$${values.length}`)} AS session_live,
                (SELECT to_jsonb(access) FROM (${accessSql}) access) AS access`,
        values
      )
      const row = result.rows[0] as { session_live: boolean; access: unknown }
      sessionLive = row.session_live
      const rows = row.access === null ? [] : [row.access]
      return { ...result, rows, rowCount: rows.length }
    },
  }
  const access = await resolveAccess(withSession, sub, resource)
  if (sessionLive === undefined && isCanonicalUuid(sub)) {
    // The access rule refused the resource without a query.
    const result = await db.query(`SELECT ${sessionLiveSql('$2', '$3')} AS session_live`, [
      sub,
      sid,
      sv,
    ])
    sessionLive = (result.rows[0] as { session_live: boolean }).session_live
  }
  return { sessionLive: sessionLive === true, access }
}
