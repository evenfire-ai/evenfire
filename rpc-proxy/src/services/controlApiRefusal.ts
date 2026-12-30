import type { Response as ExpressResponse } from 'express'

/** Why the user's own token or session was refused. */
export type UserTokenRefusalCode = 'invalid_token' | 'session_not_live'

export const isUserTokenRefusalCode = (code: unknown): code is UserTokenRefusalCode =>
  code === 'invalid_token' || code === 'session_not_live'

/**
 * The code of a control-api 401 that is about the user, or null for any other
 * 401: rpc-proxy's own service credential, or one of the Kubernetes API that
 * control-api relays. Only the first kind may reach the client as a 401, which
 * makes it ask for another token.
 */
export function userTokenRefusalCode(body: string): UserTokenRefusalCode | null {
  const code = codeOf(body)
  return isUserTokenRefusalCode(code) ? code : null
}

/** Whether a control-api 403 says that the user does not reach the recipe. */
export const isRecipeAccessDenial = (body: string): boolean => codeOf(body) === 'recipe_acl_denied'

function codeOf(body: string): unknown {
  try {
    return (JSON.parse(body) as { code?: unknown } | null)?.code
  } catch {
    // Not the JSON of a coded refusal, so it carries no code.
    return undefined
  }
}

/** rpc-proxy's own refusal of a token that is still valid but too close to its end for a stream. */
export const TOKEN_EXPIRING = 'token_expiring'

export function respondUserTokenRefused(
  res: ExpressResponse,
  code: UserTokenRefusalCode | typeof TOKEN_EXPIRING
): void {
  res.status(401).json({ error: 'Unauthorized', code })
}

export function respondRecipeAccessDenied(res: ExpressResponse): void {
  res.status(403).json({ error: 'recipe_acl_denied', code: 'recipe_acl_denied' })
}
