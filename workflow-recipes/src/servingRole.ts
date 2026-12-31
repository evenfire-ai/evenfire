import type { Pool } from 'pg'
import type { Logger } from './observability/logger'

type ServingRoleProblem = {
  message: string
  fields:
    | { event: 'serving_role_is_owner'; role: string; condition: string }
    | { event: 'serving_role_unreadable'; reason: string }
}

// One row for each role the connection acts as. SET ROLE is decided by the role
// that logged in, every other right by the current one. pg_has_role knows 'SET'
// from PostgreSQL 16; before that every member could SET ROLE, which is 'MEMBER'.
// Without SET, a membership that inherits still gives the rights of the owner.
const SERVING_ROLES_SQL = `
  SELECT r.rolname AS role,
         CASE
           WHEN r.rolsuper THEN 'is a superuser'
           WHEN r.oid = users.relowner THEN 'owns public.users'
           WHEN pg_has_role(r.oid, users.relowner,
                            CASE WHEN current_setting('server_version_num')::int >= 160000
                                 THEN 'SET' ELSE 'MEMBER' END)
             THEN 'can SET ROLE to the owner of public.users'
           WHEN pg_has_role(r.oid, users.relowner, 'USAGE')
             THEN 'inherits the rights of the owner of public.users'
         END AS condition
    FROM pg_roles r
    JOIN pg_class users ON users.relname = 'users'
    JOIN pg_namespace n ON n.oid = users.relnamespace AND n.nspname = 'public'
   WHERE r.rolname IN (session_user, current_user)
   ORDER BY r.rolname <> session_user`

// pg gives its own timeouts a message and no code.
const PG_TIMEOUT_MESSAGES = new Set([
  'timeout expired',
  'timeout exceeded when trying to connect',
  'Connection terminated due to connection timeout',
  'Query read timeout',
])

/** A code or a fixed word: the message of the driver can name the host and the login. */
function failureReason(error: unknown): string {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown }
  if (typeof code === 'string') return code
  return PG_TIMEOUT_MESSAGES.has(message as string) ? 'timeout' : 'no error code'
}

function unreadableServingRole(reason: string): ServingRoleProblem {
  return {
    message: `the database role of this service could not be checked (${reason})`,
    fields: { event: 'serving_role_unreadable', reason },
  }
}

async function findServingRoleProblem(db: Pick<Pool, 'query'>): Promise<ServingRoleProblem | null> {
  let roles: Array<{ role: string; condition: string | null }>
  try {
    roles = (await db.query(SERVING_ROLES_SQL)).rows
  } catch (error) {
    return unreadableServingRole(failureReason(error))
  }
  if (roles.length === 0) return unreadableServingRole('public.users is not in the database')

  for (const { role, condition } of roles) {
    if (condition) {
      return {
        message: `the database role "${role}" ${condition}; this service must connect with its restricted runtime role`,
        fields: { event: 'serving_role_is_owner', role, condition },
      }
    }
  }
  return null
}

/**
 * Refuses to serve over a connection that has the rights of the owner of the
 * tenant's tables, or whose role cannot be checked. Without requireRestricted
 * it logs one warning instead.
 *
 * A copy of the check in control-api/src/startupGuards.ts. One test runs both:
 * control-api/test/startupGuards.servingRole.realPostgres.integration.test.ts.
 */
export async function assertServingRoleIsRestricted(
  db: Pick<Pool, 'query'>,
  requireRestricted: boolean,
  log: Pick<Logger, 'warn'>
): Promise<void> {
  const problem = await findServingRoleProblem(db)
  if (!problem) return
  if (requireRestricted) throw new Error(`${problem.fields.event}: ${problem.message}`)
  log.warn(problem.message, problem.fields)
}
