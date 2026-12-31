import type { DbClient } from '../../db.js'
import type { AdminAuthClaims } from '../../utils/auth/adminAuthTypes.js'

/**
 * Who acted, as history keeps it.
 *
 * - `control_admin`: an account of the old administrator table.
 * - `canonical_admin`: a member account that is an administrator. `generation`
 *   is the `admin_authority_generation` the session was issued for.
 * - `deployment_operator`: somebody with access to the deployment itself, who
 *   ran a command. There is no account to name, only the reason they gave.
 *
 * An id alone does not say which table it is from, and the same UUID can be in
 * both. The kind is therefore stored with the id and never derived from it. An
 * id that was stored without a kind is an old administrator account.
 */
export type AdminActor =
  | { namespace: 'control_admin' | 'canonical_admin'; id: string; generation?: string }
  | { namespace: 'deployment_operator'; reason: string }

/** An administrator who has an account. */
export type AdminAccount = Extract<AdminActor, { id: string }>

declare const legacyAdminId: unique symbol

/**
 * The bare id of an old administrator account. It is a type of its own so that
 * the `sub` of a session, which can also be a member account, does not compile
 * where an administrator is expected.
 */
export type LegacyAdminId = string & { readonly [legacyAdminId]: true }

/**
 * The administrator a service records. An old account is passed as its bare id,
 * as it is stored. A member account carries its kind.
 */
export type ActingAdmin = AdminAccount | LegacyAdminId

declare const memberId: unique symbol

/** The id of a member who acts as themselves and not as an administrator. */
export type MemberId = string & { readonly [memberId]: true }

export function actingMember(userId: string): MemberId {
  return userId as MemberId
}

/** The administrator of an authenticated session. Only a proof makes one canonical. */
export function actorFromRequest(adminAuth: Pick<AdminAuthClaims, 'sub' | 'proof'>): AdminAccount {
  const { proof } = adminAuth
  return proof
    ? { namespace: 'canonical_admin', id: proof.userId, generation: proof.generation }
    : { namespace: 'control_admin', id: adminAuth.sub }
}

/** The same administrator in the form that services take. */
export function actingAdmin(adminAuth: Pick<AdminAuthClaims, 'sub' | 'proof'>): ActingAdmin {
  const actor = actorFromRequest(adminAuth)
  return actor.namespace === 'control_admin' ? (actor.id as LegacyAdminId) : actor
}

export function actingAdminId(admin: ActingAdmin): string {
  return typeof admin === 'string' ? admin : admin.id
}

/** Whether both are the same account. The same id of the other kind is somebody else. */
export function isSameAdmin(one: ActingAdmin, other: ActingAdmin): boolean {
  return (
    actingAdminId(one) === actingAdminId(other) &&
    (canonicalAdmin(one) === null) === (canonicalAdmin(other) === null)
  )
}

/** The canonical administrator, or null for an old account, whose rows get no kind. */
export function canonicalAdmin(admin: ActingAdmin): AdminAccount | null {
  return typeof admin !== 'string' && admin.namespace === 'canonical_admin' ? admin : null
}

const CANONICAL_TEXT = 'canonical_admin:'

/**
 * For a text column that has no column for the kind beside it: a canonical
 * administrator is stored as `canonical_admin:<uuid>`, an old account as its id.
 */
export function adminActorText(admin: ActingAdmin): string {
  const canonical = canonicalAdmin(admin)
  return canonical ? `${CANONICAL_TEXT}${canonical.id}` : actingAdminId(admin)
}

/**
 * Who a text of adminActorText names. Everything without the kind counts as the id of
 * an old account, so a text of another form is one that nobody has.
 */
export function adminActorOfText(text: string): AdminAccount {
  return text.startsWith(CANONICAL_TEXT)
    ? { namespace: 'canonical_admin', id: text.slice(CANONICAL_TEXT.length) }
    : { namespace: 'control_admin', id: text }
}

/**
 * The end of the column list, of the value list and of the parameters of an
 * INSERT that names an administrator. All three are empty for an old account,
 * so its statement and its row are the ones from before the kind existed.
 */
export function adminKindColumns(
  admin: ActingAdmin | null,
  firstParameter: number,
  columns: { namespace: string; generation?: string }
): { names: string; values: string; params: Array<string | null> } {
  const canonical = admin === null ? null : canonicalAdmin(admin)
  if (!canonical) return { names: '', values: '', params: [] }
  const names = [columns.namespace]
  const values = [`$${firstParameter}::text`]
  const params: Array<string | null> = [canonical.namespace]
  if (columns.generation) {
    names.push(columns.generation)
    values.push(`$${firstParameter + 1}::bigint`)
    // Without a generation the CHECK of the table refuses the row.
    params.push(canonical.generation ?? null)
  }
  return {
    names: names.map(name => `, ${name}`).join(''),
    values: values.map(value => `, ${value}`).join(''),
    params,
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const LABEL_SQL = {
  control_admin: `SELECT COALESCE(username, email) AS label
                    FROM control_admin_users
                   WHERE id = $1::uuid`,
  canonical_admin: `SELECT COALESCE(p.display_name, u.name, u.email) AS label
                      FROM users u
                 LEFT JOIN profiles p ON p.user_id = u.id
                     WHERE u.id = $1::uuid`,
} as const

/**
 * The name of the actor from the one table of their kind. It is null when that
 * table does not have the id, or when there is no account to look up. The
 * reader then shows the id with its kind: the same id in the other table is
 * somebody else.
 */
export async function resolveActorLabel(
  db: Pick<DbClient, 'query'>,
  actor: AdminActor
): Promise<string | null> {
  // Old rows can hold an id that is not a UUID, and the cast would fail on it.
  if (actor.namespace === 'deployment_operator' || !UUID_PATTERN.test(actor.id)) return null
  const result = await db.query(LABEL_SQL[actor.namespace], [actor.id])
  return (result.rows[0] as { label: string | null } | undefined)?.label ?? null
}
