import { describe, expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import type { PinnedFetchOptions } from '../src/http/pinnedFetch.js'
import { createOidcDiscoveryScenario, oidcDiscoveryUrl } from './helpers/oidcDiscoveryScenario.js'
import { type OidcFixtureProvider, loadOidcFixture } from './helpers/oidcRealProviderFixtures.js'

// Only DNS and the pinned transport are replaced; both route lazily to the scenario helper.
vi.mock('node:dns/promises', () => ({
  lookup: async (hostname: string) =>
    (await import('./helpers/oidcDiscoveryScenario.js')).scenarioNetwork.lookup(hostname),
}))

vi.mock('../src/http/pinnedFetch.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/http/pinnedFetch.js')>()
  return {
    ...actual,
    pinnedFetch: async (url: string, field: string, options: PinnedFetchOptions = {}) => {
      const { scenarioNetwork } = await import('./helpers/oidcDiscoveryScenario.js')
      return actual.pinnedFetch(url, field, { ...options, transport: scenarioNetwork.transport })
    },
  }
})

const SITE_RULE_MESSAGE = 'OIDC endpoints do not share the configured issuer site'

/** The configured issuer of each provider; the captured document must name the same one. */
const ENV_FOR = {
  entra: {
    CONTROL_API_OIDC_ISSUER:
      'https://login.microsoftonline.com/72f988bf-86f1-41af-91ab-2d7cd011db47/v2.0',
    CONTROL_API_OIDC_TENANT_ID: '72f988bf-86f1-41af-91ab-2d7cd011db47',
  },
  auth0: { CONTROL_API_OIDC_ISSUER: 'https://samples.auth0.com/' },
  okta: { CONTROL_API_OIDC_ISSUER: 'https://okta.okta.com/oauth2/default' },
} satisfies Partial<Record<OidcFixtureProvider, Record<string, string>>>

function browserBinding(): string {
  return randomBytes(32).toString('base64url')
}

describe('real OIDC provider documents through the protocol engine', () => {
  it.each(['entra', 'auth0', 'okta'] as const)(
    '%s: real documents pass discovery, JWKS and begin',
    async name => {
      const { metadata, jwks } = loadOidcFixture(name)
      const scenario = createOidcDiscoveryScenario({ metadata, jwks, env: ENV_FOR[name] })

      expect(await scenario.engine.validateProvider()).toMatchObject({
        status: 'metadata-and-jwks-valid',
      })
      const attempt = await scenario.engine.beginIdentityProofAttempt({
        browserBinding: browserBinding(),
      })
      const authorizationUrl = new URL(attempt.authorizationUrl)
      expect(authorizationUrl.origin + authorizationUrl.pathname).toBe(
        metadata.authorization_endpoint
      )
      expect(scenario.requests.map(request => request.url)).toEqual([
        oidcDiscoveryUrl(ENV_FOR[name].CONTROL_API_OIDC_ISSUER),
        metadata.jwks_uri,
      ])
    }
  )

  it.each(['token_endpoint', 'jwks_uri', 'authorization_endpoint'] as const)(
    'non-Google issuer with %s off-site is refused',
    async field => {
      const { metadata, jwks } = loadOidcFixture('auth0')
      const original = new URL(metadata[field] as string)
      const offSite = `https://elsewhere.example.net${original.pathname}`
      metadata[field] = offSite
      const scenario = createOidcDiscoveryScenario({ metadata, jwks, env: ENV_FOR.auth0 })

      await expect(
        scenario.engine.beginIdentityProofAttempt({ browserBinding: browserBinding() })
      ).rejects.toThrow(SITE_RULE_MESSAGE)
      expect(scenario.requests.map(request => request.url)).toEqual([
        oidcDiscoveryUrl(ENV_FOR.auth0.CONTROL_API_OIDC_ISSUER),
      ])
      expect(scenario.requests.map(request => request.url)).not.toContain(offSite)

      // validateProvider fetches the JWKS when the profile is trusted, so only a refusal keeps it away.
      const fresh = createOidcDiscoveryScenario({ metadata, jwks, env: ENV_FOR.auth0 })
      expect(await fresh.engine.validateProvider()).toMatchObject({ status: 'incompatible' })
      expect(fresh.requests.map(request => request.url)).toEqual([
        oidcDiscoveryUrl(ENV_FOR.auth0.CONTROL_API_OIDC_ISSUER),
      ])
    }
  )
})
