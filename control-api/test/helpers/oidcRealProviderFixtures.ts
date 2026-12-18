import { readFileSync } from 'node:fs'

/** Providers whose public discovery document and JWKS are captured under test/fixtures/oidc/. */
export type OidcFixtureProvider = 'google' | 'entra' | 'auth0' | 'okta'

/**
 * Reads one provider's verbatim capture (provenance in test/fixtures/oidc/README.md).
 * The metadata is parsed afresh on every call, so a test may change one field
 * without affecting another test; the JWKS stays the captured text.
 */
export function loadOidcFixture(provider: OidcFixtureProvider): {
  metadata: Record<string, unknown>
  jwks: string
} {
  const metadata = JSON.parse(
    readFileSync(new URL(`../fixtures/oidc/${provider}/discovery.json`, import.meta.url), 'utf8')
  ) as Record<string, unknown>
  const jwks = readFileSync(
    new URL(`../fixtures/oidc/${provider}/jwks.json`, import.meta.url),
    'utf8'
  )
  return { metadata, jwks }
}
