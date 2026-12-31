import { apiGet } from './api'

/** The name of the identity provider that administrators can sign in through now, or null. */
export async function getOidcSignInLabel(): Promise<string | null> {
  const { ready, displayLabel } = (await apiGet(
    '/api/v1/admin/auth/oidc/configuration',
    {},
    // Nobody is signed in on the page that asks, so a 401 is no session that expired.
    { silentUnauthorized: true }
  )) as { ready?: unknown; displayLabel?: unknown }
  return ready === true && typeof displayLabel === 'string' ? displayLabel : null
}
