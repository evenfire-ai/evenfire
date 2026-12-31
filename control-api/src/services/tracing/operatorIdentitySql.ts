import { config } from '../../config.js'

/**
 * The audience that marks a request of an administrator, or null when the
 * configuration gives members the same one, which tells nothing. The issuer
 * cannot mark it: both kinds of session have the same issuer by default.
 */
export function administratorAudience(): string | null {
  return config.adminJwtAudience === config.jwtAudience ? null : config.adminJwtAudience
}

/**
 * Who the operator of an administrative event is. Both event readers use it, so
 * that the list and the detail name the same person.
 *
 * The stored kind decides which table the id is looked up in. The other table
 * can have the same id, and that is somebody else.
 *
 * Events without a kind are from before it existed, or of a member:
 * - Of an administrator's request: only an old administrator account.
 * - Any other: the table that has the id, and nobody when both do.
 *
 * `event` is the alias of the event, `operatorId` an expression for its
 * operator as a UUID, and `audience` the placeholder of administratorAudience().
 */
export function operatorIdentitySql(params: {
  event: string
  operatorId: string
  audience: string
}): { joins: string; displayName: string; kind: string; isNamed: string } {
  const { event, operatorId, audience } = params
  const namespace = `${event}.operator_identity_namespace`
  const onlyUser = 'operator_user.id IS NOT NULL AND operator_admin.id IS NULL'
  const onlyAdmin = 'operator_admin.id IS NOT NULL AND operator_user.id IS NULL'
  return {
    joins: `LEFT JOIN users operator_user
           ON operator_user.id = ${operatorId}
          AND CASE
                WHEN ${namespace} IS NULL THEN (${event}.resource_aud = ${audience}::text) IS NOT TRUE
                ELSE ${namespace} IN ('canonical_admin', 'platform_user')
              END
         LEFT JOIN profiles operator_profile ON operator_profile.user_id = operator_user.id
         LEFT JOIN control_admin_users operator_admin
           ON operator_admin.id = ${operatorId}
          AND (${namespace} IS NULL OR ${namespace} = 'control_admin')`,
    displayName: `CASE
                WHEN ${onlyUser}
                  THEN COALESCE(operator_profile.display_name, operator_user.name, operator_user.email)
                WHEN ${onlyAdmin} THEN COALESCE(operator_admin.username, operator_admin.email)
                ELSE NULL
              END`,
    kind: `CASE
                WHEN ${namespace} IS NOT NULL THEN ${namespace}
                WHEN ${onlyUser} THEN 'platform_user'
                WHEN ${onlyAdmin} THEN 'control_admin'
                WHEN ${event}.operator_sub IS NULL AND ${event}.operator_user_id IS NULL THEN 'system'
                ELSE 'unresolved'
              END`,
    // An id with a stored kind names somebody even when the account is gone.
    isNamed: `(${namespace} IN ('control_admin', 'canonical_admin', 'platform_user')
                OR (operator_user.id IS NOT NULL) <> (operator_admin.id IS NOT NULL))`,
  }
}
