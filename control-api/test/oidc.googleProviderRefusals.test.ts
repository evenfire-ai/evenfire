import { describe, expect, it, vi } from 'vitest'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import type { PinnedFetchOptions } from '../src/http/pinnedFetch.js'
import { OidcProviderIncompatibleError } from '../src/oidc/protocolResult.js'
import { createOidcDiscoveryScenario } from './helpers/oidcDiscoveryScenario.js'
import { createRsaPublicJwk } from './helpers/oidcR5ProtocolFixture.js'
import { loadOidcFixture } from './helpers/oidcRealProviderFixtures.js'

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

const GOOGLE_ISSUER = 'https://accounts.google.com'
const GOOGLE_DISCOVERY_URL = 'https://accounts.google.com/.well-known/openid-configuration'
const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs'

const PINNED_MESSAGE = 'OIDC endpoint does not match the pinned provider endpoint'
const SITE_RULE_MESSAGE = 'OIDC endpoints do not share the configured issuer site'
const PUBLIC_NETWORK_MESSAGE = 'OIDC endpoint failed public-network validation'

/** Google's shared issuer loads only with an `hd` requirement and body credentials (D9). */
const GOOGLE_ENV: Readonly<Record<string, string>> = Object.freeze({
  CONTROL_API_OIDC_ISSUER: GOOGLE_ISSUER,
  CONTROL_API_OIDC_CLIENT_AUTH_METHOD: 'client_secret_post',
  CONTROL_API_OIDC_REQUIRED_CLAIM_NAME: 'hd',
  CONTROL_API_OIDC_REQUIRED_CLAIM_VALUE: 'workspace.example.test',
})

/** One change to the captured Google fixture or its configuration. */
type GoogleChange = {
  /** Discovery fields replaced in the captured document. */
  metadata?: Record<string, unknown>
  /** Configuration overrides on GOOGLE_ENV. */
  env?: Record<string, string>
  unresolvable?: string[]
  /** Served at the document's `jwks_uri` instead of the captured key set. */
  jwks?: string
}

type Refusal = GoogleChange & {
  change: string
  expected: string
  /** Request URLs, in order; the Google discovery URL alone when omitted. */
  requests?: string[]
}

function googleScenario(change: GoogleChange = {}) {
  const fixture = loadOidcFixture('google')
  return createOidcDiscoveryScenario({
    metadata: { ...fixture.metadata, ...change.metadata },
    jwks: change.jwks ?? fixture.jwks,
    env: { ...GOOGLE_ENV, ...change.env },
    ...(change.unresolvable ? { unresolvable: change.unresolvable } : {}),
  })
}

async function beginRejection(change: GoogleChange) {
  const scenario = googleScenario(change)
  const error = await scenario.engine
    .beginIdentityProofAttempt({ browserBinding: randomBytes(32).toString('base64url') })
    .then(
      () => undefined,
      (rejection: unknown) => rejection
    )
  return { error, urls: scenario.requests.map(request => request.url) }
}

/** The token endpoint or JWKS URI moved off the pinned URL. */
const PINNED_REFUSALS: Refusal[] = [
  {
    change: 'token endpoint on another googleapis host',
    metadata: { token_endpoint: 'https://oauth2.other.googleapis.com/token' },
    expected: PINNED_MESSAGE,
  },
  {
    change: 'JWKS URI on another googleapis host',
    metadata: { jwks_uri: 'https://keys.googleapis.com/oauth2/v3/certs' },
    expected: PINNED_MESSAGE,
  },
  {
    change: 'token endpoint path extended',
    metadata: { token_endpoint: 'https://oauth2.googleapis.com/token/extra' },
    expected: PINNED_MESSAGE,
  },
  {
    change: 'JWKS URI path extended',
    metadata: { jwks_uri: 'https://www.googleapis.com/oauth2/v3/certs/extra' },
    expected: PINNED_MESSAGE,
  },
  {
    change: 'token endpoint with a query',
    metadata: { token_endpoint: 'https://oauth2.googleapis.com/token?x=1' },
    expected: PINNED_MESSAGE,
  },
  {
    change: 'unparseable token endpoint',
    metadata: { token_endpoint: 'not a url' },
    expected: PINNED_MESSAGE,
  },
  {
    change: 'unparseable JWKS URI',
    metadata: { jwks_uri: 'not a url' },
    expected: PINNED_MESSAGE,
  },
  {
    // On the issuer's own site, so the site rule alone would accept it; only the pin refuses it.
    change: 'token endpoint on the issuer site, off the pin',
    metadata: { token_endpoint: 'https://accounts.google.com/o/oauth2/token' },
    expected: PINNED_MESSAGE,
  },
  {
    change: 'token endpoint and JWKS URI both on the issuer site, off the pin',
    metadata: {
      token_endpoint: 'https://accounts.google.com/o/oauth2/token',
      jwks_uri: 'https://accounts.google.com/oauth2/v3/certs',
    },
    expected: PINNED_MESSAGE,
  },
]

const OTHER_REFUSALS: Refusal[] = [
  {
    change: 'authorization endpoint off google.com',
    metadata: { authorization_endpoint: 'https://accounts.example.net/o/oauth2/v2/auth' },
    expected: SITE_RULE_MESSAGE,
  },
  {
    change: 'authorization endpoint with userinfo',
    metadata: { authorization_endpoint: 'https://user@accounts.google.com/o/oauth2/v2/auth' },
    expected: SITE_RULE_MESSAGE,
  },
  {
    change: 'authorization endpoint with a query',
    metadata: { authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth?x=1' },
    expected: 'OIDC authorization endpoint is not a public HTTPS endpoint',
  },
  {
    change: 'pinned token host unresolvable',
    unresolvable: ['oauth2.googleapis.com'],
    expected: PUBLIC_NETWORK_MESSAGE,
  },
  {
    change: 'pinned JWKS host unresolvable',
    unresolvable: ['www.googleapis.com'],
    expected: PUBLIC_NETWORK_MESSAGE,
  },
  {
    change: 'PKCE plain only',
    metadata: { code_challenge_methods_supported: ['plain'] },
    expected: 'OIDC provider does not support PKCE S256',
  },
  {
    change: 'configured and document issuer both https://accounts.google.com/tenant',
    metadata: { issuer: 'https://accounts.google.com/tenant' },
    env: { CONTROL_API_OIDC_ISSUER: 'https://accounts.google.com/tenant' },
    expected: SITE_RULE_MESSAGE,
    requests: ['https://accounts.google.com/tenant/.well-known/openid-configuration'],
  },
  {
    change: 'configured and document issuer both https://sites.google.com',
    metadata: { issuer: 'https://sites.google.com' },
    env: { CONTROL_API_OIDC_ISSUER: 'https://sites.google.com' },
    expected: SITE_RULE_MESSAGE,
    requests: ['https://sites.google.com/.well-known/openid-configuration'],
  },
  {
    change: 'configured and document issuer both https://accounts.google.com/',
    metadata: { issuer: 'https://accounts.google.com/' },
    env: { CONTROL_API_OIDC_ISSUER: 'https://accounts.google.com/' },
    expected: SITE_RULE_MESSAGE,
  },
  {
    change: 'configured https://accounts.google.com/, document unchanged',
    env: { CONTROL_API_OIDC_ISSUER: 'https://accounts.google.com/' },
    expected: 'OIDC discovery issuer does not exactly match configuration',
  },
  {
    // openid-client refuses the document's issuer before trustMetadata runs.
    change: 'configured https://accounts.google.com/tenant, document unchanged',
    env: { CONTROL_API_OIDC_ISSUER: 'https://accounts.google.com/tenant' },
    expected: 'Configured OIDC provider does not meet the supported profile',
    requests: ['https://accounts.google.com/tenant/.well-known/openid-configuration'],
  },
]

describe('Google OIDC endpoint pin refusals', () => {
  it('accept control: the unmodified Google fixture begins and validates', async () => {
    const { metadata } = loadOidcFixture('google')
    const scenario = googleScenario()
    const attempt = await scenario.engine.beginIdentityProofAttempt({
      browserBinding: randomBytes(32).toString('base64url'),
    })
    const authorizationUrl = new URL(attempt.authorizationUrl)
    expect(authorizationUrl.origin + authorizationUrl.pathname).toBe(
      metadata.authorization_endpoint
    )
    expect(scenario.requests.map(request => request.url)).toEqual([GOOGLE_DISCOVERY_URL])

    const fresh = googleScenario()
    expect(await fresh.engine.validateProvider()).toMatchObject({
      status: 'metadata-and-jwks-valid',
    })
    expect(fresh.requests.map(request => request.url)).toEqual([
      GOOGLE_DISCOVERY_URL,
      GOOGLE_JWKS_URL,
    ])
  })

  it.each(PINNED_REFUSALS.map(row => [row.change, row] as const))(
    '%s: refused with the pinned-endpoint message before any endpoint is called',
    async (_change, row) => {
      const begin = await beginRejection(row)
      expect(begin.error).toBeInstanceOf(OidcProviderIncompatibleError)
      expect((begin.error as Error).message).toBe(row.expected)
      expect(begin.urls).toEqual([GOOGLE_DISCOVERY_URL])

      // Begin never reaches the token endpoint or the JWKS; validateProvider would fetch the JWKS.
      const fresh = googleScenario(row)
      expect(await fresh.engine.validateProvider()).toMatchObject({ status: 'incompatible' })
      expect(fresh.requests.map(request => request.url)).toEqual([GOOGLE_DISCOVERY_URL])
    }
  )

  it.each(OTHER_REFUSALS.map(row => [`${row.change}: ${row.expected}`, row] as const))(
    '%s',
    async (_title, row) => {
      const begin = await beginRejection(row)
      expect(begin.error).toBeInstanceOf(OidcProviderIncompatibleError)
      expect((begin.error as Error).message).toBe(row.expected)
      expect(begin.urls).toEqual(row.requests ?? [GOOGLE_DISCOVERY_URL])
    }
  )

  it('a JWKS with one 1024-bit key fails provider validation', async () => {
    const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 1024 })
    const scenario = googleScenario({
      jwks: JSON.stringify({ keys: [createRsaPublicJwk(publicKey, 'google-test-key-1024')] }),
    })

    expect(await scenario.engine.validateProvider()).toMatchObject({ status: 'incompatible' })
    expect(scenario.requests.map(request => request.url)).toEqual([
      GOOGLE_DISCOVERY_URL,
      GOOGLE_JWKS_URL,
    ])
  })
})
