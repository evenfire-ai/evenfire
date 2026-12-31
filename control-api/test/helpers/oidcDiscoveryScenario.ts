import type { PinnedRawResponse, PinnedTransportInput } from '../../src/http/pinnedFetch.js'
import {
  type OidcProviderConfiguration,
  loadOidcProviderConfiguration,
} from '../../src/oidc/configuration.js'
import { OidcProtocolEngine } from '../../src/oidc/protocol.js'
import { OIDC_R5_PUBLIC_IP, OidcR5MemoryAttemptDb } from './oidcR5ProtocolFixture.js'

/**
 * Runs a provider's discovery document through the real OidcProtocolEngine,
 * built by loadOidcProviderConfiguration, with only DNS and the pinned
 * transport replaced. The test file declares the two mocks and routes them,
 * lazily, to `scenarioNetwork`:
 *
 *   vi.mock('node:dns/promises', () => ({
 *     lookup: async (hostname: string) =>
 *       (await import('./helpers/oidcDiscoveryScenario.js')).scenarioNetwork.lookup(hostname),
 *   }))
 *   vi.mock('../src/http/pinnedFetch.js', async importOriginal => {
 *     const actual = await importOriginal<typeof import('../src/http/pinnedFetch.js')>()
 *     return {
 *       ...actual,
 *       pinnedFetch: async (url: string, field: string, options: PinnedFetchOptions = {}) => {
 *         const { scenarioNetwork } = await import('./helpers/oidcDiscoveryScenario.js')
 *         return actual.pinnedFetch(url, field, { ...options, transport: scenarioNetwork.transport })
 *       },
 *     }
 *   })
 *
 * The real pinnedFetch keeps its DNS validation, deadline and `options.signal`
 * handling; the transport also refuses a request whose signal is already aborted.
 * The most recently created scenario answers. A request with no route is still
 * recorded in `requests`, then fails as a transport error, which the engine
 * reports as an unavailable provider.
 */

const ENCRYPTION_KEY = 'ab'.repeat(32)
const JSON_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-type': 'application/json',
})

const BASE_ENV: Readonly<Record<string, string>> = Object.freeze({
  CONTROL_API_OIDC_REGISTRATION_ID: 'real-provider-fixture',
  CONTROL_API_OIDC_DISPLAY_LABEL: 'Real provider fixture',
  CONTROL_API_OIDC_CLIENT_ID: 'real-provider-fixture-client',
  CONTROL_API_OIDC_CLIENT_SECRET: 'real-provider-fixture-client-secret',
  CONTROL_API_OIDC_CLIENT_AUTH_METHOD: 'client_secret_basic',
  CONTROL_API_OIDC_REDIRECT_URI: 'https://control.example.test/api/v1/oidc/callback',
  CONTROL_API_OIDC_RESPONSE_MODE: 'query',
  CONTROL_API_OIDC_TRUST_GENERATION: 'real-provider-fixture-generation',
})

/** One request that reached the transport. DNS lookups are not requests. */
export type ScenarioRequest = {
  method: string
  url: string
  /** Header names lowercased. */
  headers: Record<string, string>
  body?: string
}

/** A canned answer; `headers` defaults to `content-type: application/json`, `body` to empty. */
export type ScenarioResponse = {
  status: number
  body?: string
  headers?: Record<string, string>
}

export type OidcDiscoveryScenarioOptions = {
  /**
   * `CONTROL_API_OIDC_*` overrides for loadOidcProviderConfiguration. The
   * issuer defaults to `metadata.issuer`; discovery is served at the
   * configured issuer's discovery URL.
   */
  env?: Record<string, string>
  /** Served as JSON at the configured issuer's discovery URL. */
  metadata: Record<string, unknown>
  /** Served verbatim at `metadata.jwks_uri`; without it that URL has no answer. */
  jwks?: string
  /** Per-URL answer that takes precedence over every other route, for any method. */
  responses?: Record<string, ScenarioResponse>
  /** Hostnames whose lookup fails with ENOTFOUND (not a transient DNS failure). */
  unresolvable?: string[]
  /** Answers a POST to `metadata.token_endpoint`, served as JSON. */
  tokenHandler?: (request: ScenarioRequest) => { status: number; body: string }
  /** Passed to the engine as `policyEvidenceClaimNames`. */
  policyEvidenceClaimNames?: readonly string[]
}

export type OidcDiscoveryScenario = {
  provider: OidcProviderConfiguration
  engine: OidcProtocolEngine
  /** Every request that reached the transport, in order. */
  requests: ScenarioRequest[]
}

type ActiveScenario = {
  requests: ScenarioRequest[]
  unresolvable: ReadonlySet<string>
  route: (request: ScenarioRequest) => PinnedRawResponse
}

let active: ActiveScenario | undefined

function activeScenario(): ActiveScenario {
  if (!active) throw new Error('No OIDC discovery scenario is active')
  return active
}

/** The discovery URL of OpenID Connect Discovery 1.0 section 4: issuer, no trailing slash, then the well-known path. */
export function oidcDiscoveryUrl(issuer: string): string {
  return new URL(`${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`).href
}

/** Metadata fields are untrusted test input: an unparseable URL stays as written. */
function normalizedUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  try {
    return new URL(value).href
  } catch {
    return value
  }
}

/** The DNS and transport stand-ins the test file's mocks route to. */
export const scenarioNetwork = {
  async lookup(hostname: string): Promise<Array<{ address: string; family: 4 }>> {
    const scenario = activeScenario()
    if (scenario.unresolvable.has(hostname.toLowerCase())) {
      throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), {
        code: 'ENOTFOUND',
        syscall: 'getaddrinfo',
        hostname,
      })
    }
    return [{ address: OIDC_R5_PUBLIC_IP, family: 4 }]
  },

  async transport(input: PinnedTransportInput): Promise<PinnedRawResponse> {
    const scenario = activeScenario()
    const request: ScenarioRequest = {
      method: input.method,
      url: input.url,
      headers: Object.fromEntries(
        Object.entries(input.headers).map(([name, value]) => [name.toLowerCase(), value])
      ),
      ...(input.body !== undefined ? { body: input.body } : {}),
    }
    scenario.requests.push(request)
    if (input.signal.aborted) throw input.signal.reason ?? new Error('request aborted')
    return scenario.route(request)
  },
}

export function createOidcDiscoveryScenario(
  options: OidcDiscoveryScenarioOptions
): OidcDiscoveryScenario {
  const configuredIssuer = options.env?.CONTROL_API_OIDC_ISSUER ?? options.metadata.issuer
  if (typeof configuredIssuer !== 'string') {
    throw new Error('An OIDC discovery scenario needs an issuer in env or metadata')
  }
  const environment: Record<string, string> = {
    ...BASE_ENV,
    CONTROL_API_OIDC_ISSUER: configuredIssuer,
    ...options.env,
  }
  const provider = loadOidcProviderConfiguration(environment, ENCRYPTION_KEY)
  if (!provider) throw new Error('The OIDC discovery scenario configuration did not load')
  const clientSecret = environment.CONTROL_API_OIDC_CLIENT_SECRET!

  const discoveryUrl = oidcDiscoveryUrl(configuredIssuer)
  const jwksUrl = normalizedUrl(options.metadata.jwks_uri)
  const tokenUrl = normalizedUrl(options.metadata.token_endpoint)
  const responses = new Map<string, ScenarioResponse>()
  for (const [url, response] of Object.entries(options.responses ?? {})) {
    responses.set(normalizedUrl(url) ?? url, response)
  }
  const requests: ScenarioRequest[] = []

  const route = (request: ScenarioRequest): PinnedRawResponse => {
    const url = normalizedUrl(request.url) ?? request.url
    const canned = responses.get(url)
    if (canned) {
      return {
        status: canned.status,
        headers: { ...(canned.headers ?? JSON_HEADERS) },
        bodyText: canned.body ?? '',
      }
    }
    if (request.method === 'GET' && url === discoveryUrl) {
      return {
        status: 200,
        headers: { ...JSON_HEADERS },
        bodyText: JSON.stringify(options.metadata),
      }
    }
    if (request.method === 'GET' && options.jwks !== undefined && url === jwksUrl) {
      return { status: 200, headers: { ...JSON_HEADERS }, bodyText: options.jwks }
    }
    if (request.method === 'POST' && options.tokenHandler && url === tokenUrl) {
      const answer = options.tokenHandler(request)
      return { status: answer.status, headers: { ...JSON_HEADERS }, bodyText: answer.body }
    }
    throw new Error(`Unexpected OIDC scenario request: ${request.method} ${request.url}`)
  }

  active = {
    requests,
    unresolvable: new Set((options.unresolvable ?? []).map(hostname => hostname.toLowerCase())),
    route,
  }

  const db = new OidcR5MemoryAttemptDb()
  const engine = new OidcProtocolEngine(provider, {
    purpose: 'identity-proof-v1',
    db: db.client,
    getClientSecret: () => clientSecret,
    encryptionKeyHex: ENCRYPTION_KEY,
    ...(options.policyEvidenceClaimNames
      ? { policyEvidenceClaimNames: options.policyEvidenceClaimNames }
      : {}),
    now: () => Date.now(),
  })

  return { provider, engine, requests }
}
