import { afterEach, describe, expect, it, vi } from 'vitest'
import { type KeyObject, createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import type { PinnedFetchOptions } from '../src/http/pinnedFetch.js'
import { memberPolicyEvidenceClaimNames } from '../src/oidc/memberEligibility.js'
import { OidcAttemptRejectedError } from '../src/oidc/protocolResult.js'
import {
  type OidcDiscoveryScenarioOptions,
  createOidcDiscoveryScenario,
  oidcDiscoveryUrl,
} from './helpers/oidcDiscoveryScenario.js'
import { createRsaPublicJwk, signIdToken } from './helpers/oidcR5ProtocolFixture.js'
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
const CLIENT_ID = 'google-fixture-client'
const CLIENT_SECRET = 'google-fixture-client-secret'
const HD = 'workspace.example.test'

/** Google's shared issuer loads only with an `hd` requirement and body credentials (D9). */
const GOOGLE_ENV = {
  CONTROL_API_OIDC_ISSUER: GOOGLE_ISSUER,
  CONTROL_API_OIDC_CLIENT_ID: CLIENT_ID,
  CONTROL_API_OIDC_CLIENT_SECRET: CLIENT_SECRET,
  CONTROL_API_OIDC_CLIENT_AUTH_METHOD: 'client_secret_post',
  CONTROL_API_OIDC_REQUIRED_CLAIM_NAME: 'hd',
  CONTROL_API_OIDC_REQUIRED_CLAIM_VALUE: HD,
}

type SigningKey = { privateKey: KeyObject; publicJwk: Record<string, unknown>; kid: string }

function signingKey(kid: string): SigningKey {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  return { privateKey, kid, publicJwk: createRsaPublicJwk(publicKey, kid) }
}

function jwksText(keys: SigningKey[]): string {
  return JSON.stringify({ keys: keys.map(key => key.publicJwk) })
}

/** The claim names the sign-in route passes for this configuration, read from the loaded provider. */
function googlePolicyEvidenceClaimNames(): readonly string[] {
  const { metadata } = loadOidcFixture('google')
  const { provider } = createOidcDiscoveryScenario({ metadata, env: GOOGLE_ENV })
  return memberPolicyEvidenceClaimNames(provider.memberEligibility)
}

/**
 * Google's captured discovery document, with a token endpoint that redeems the
 * code (PKCE checked) for an ID token signed by `signer`, and the pinned JWKS
 * URL serving `served`. Both can change between attempts.
 */
function googleSignIn(keys: { served: SigningKey[]; signer: SigningKey }) {
  const { metadata } = loadOidcFixture('google')
  let signer = keys.signer
  let challenge = ''
  let nonce = ''
  const options: OidcDiscoveryScenarioOptions = {
    metadata,
    env: GOOGLE_ENV,
    jwks: jwksText(keys.served),
    policyEvidenceClaimNames: googlePolicyEvidenceClaimNames(),
    tokenHandler: request => {
      const form = new URLSearchParams(request.body ?? '')
      const verifier = form.get('code_verifier') ?? ''
      if (createHash('sha256').update(verifier).digest('base64url') !== challenge) {
        return { status: 400, body: JSON.stringify({ error: 'invalid_grant' }) }
      }
      const now = Math.floor(Date.now() / 1000)
      const idToken = signIdToken(
        signer.privateKey,
        {
          iss: GOOGLE_ISSUER,
          sub: 'google-fixture-subject',
          aud: CLIENT_ID,
          azp: CLIENT_ID,
          exp: now + 300,
          iat: now,
          nonce,
          hd: HD,
          email: `member@${HD}`,
          email_verified: true,
        },
        signer.kid
      )
      return {
        status: 200,
        body: JSON.stringify({
          access_token: 'google-fixture-access-token',
          token_type: 'Bearer',
          expires_in: 300,
          id_token: idToken,
        }),
      }
    },
  }
  const scenario = createOidcDiscoveryScenario(options)

  return {
    ...scenario,
    serve(next: SigningKey[]) {
      options.jwks = jwksText(next)
    },
    signWith(next: SigningKey) {
      signer = next
    },
    /** Begin, then answer the callback; `issuer` is the callback's `iss` parameter, `null` for none. */
    async complete(issuer: string | null = GOOGLE_ISSUER) {
      const browserBinding = randomBytes(32).toString('base64url')
      const attempt = await scenario.engine.beginIdentityProofAttempt({ browserBinding })
      const params = new URL(attempt.authorizationUrl).searchParams
      nonce = params.get('nonce') ?? ''
      challenge = params.get('code_challenge') ?? ''
      return scenario.engine.completeIdentityProofAttempt({
        state: params.get('state')!,
        browserBinding,
        code: 'google-fixture-code',
        ...(issuer !== null ? { issuer } : {}),
      })
    },
  }
}

function requestLines(requests: Array<{ method: string; url: string }>): string[] {
  return requests.map(request => `${request.method} ${request.url}`)
}

describe('Google OIDC provider through the protocol engine', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('Google: real documents pass discovery, JWKS and begin', async () => {
    const { metadata, jwks } = loadOidcFixture('google')
    const s = createOidcDiscoveryScenario({
      metadata,
      jwks,
      env: GOOGLE_ENV,
      policyEvidenceClaimNames: googlePolicyEvidenceClaimNames(),
    })

    const attempt = await s.engine.beginIdentityProofAttempt({
      browserBinding: randomBytes(32).toString('base64url'),
    })
    const authorizationUrl = new URL(attempt.authorizationUrl)
    expect(authorizationUrl.origin + authorizationUrl.pathname).toBe(
      metadata.authorization_endpoint
    )
    expect(await s.engine.validateProvider()).toMatchObject({
      status: 'metadata-and-jwks-valid',
    })
    expect(s.requests.map(request => request.url)).toEqual([
      oidcDiscoveryUrl(GOOGLE_ISSUER),
      metadata.jwks_uri,
    ])
  })

  it('Google: complete path sends body credentials to the pinned token URL and verifies with the pinned JWKS', async () => {
    const key = signingKey('google-test-key-1')
    const s = googleSignIn({ served: [key], signer: key })

    const proof = await s.complete()

    expect(requestLines(s.requests)).toEqual([
      'GET https://accounts.google.com/.well-known/openid-configuration',
      'POST https://oauth2.googleapis.com/token',
      'GET https://www.googleapis.com/oauth2/v3/certs',
    ])
    expect(s.requests[1]!.headers.authorization).toBeUndefined()
    const body = new URLSearchParams(s.requests[1]!.body)
    expect([body.get('client_id'), body.get('client_secret')]).toEqual([CLIENT_ID, CLIENT_SECRET])
    expect(proof.issuer).toBe(GOOGLE_ISSUER)
    expect(proof.verifiedClaims.claims.hd).toEqual({ status: 'present', value: HD })
  })

  it('Google: a token signed by an unserved key is rejected', async () => {
    // Same key id as the served key, different key pair: only the signature check can refuse it.
    const served = signingKey('google-test-key-1')
    const unserved = signingKey('google-test-key-1')
    const s = googleSignIn({ served: [served], signer: unserved })

    const error = await s.complete().then(
      () => undefined,
      (rejection: unknown) => rejection
    )

    expect(error).toBeInstanceOf(OidcAttemptRejectedError)
    expect((error as OidcAttemptRejectedError).attemptReason).toBe('provider-response')
    expect(requestLines(s.requests)).toEqual([
      'GET https://accounts.google.com/.well-known/openid-configuration',
      'POST https://oauth2.googleapis.com/token',
      'GET https://www.googleapis.com/oauth2/v3/certs',
    ])
  })

  it('Google: a callback without iss is rejected', async () => {
    const key = signingKey('google-test-key-1')
    const s = googleSignIn({ served: [key], signer: key })

    const error = await s.complete(null).then(
      () => undefined,
      (rejection: unknown) => rejection
    )

    expect(error).toBeInstanceOf(OidcAttemptRejectedError)
    expect((error as OidcAttemptRejectedError).attemptReason).toBe('issuer-binding')
    // Discovery ran and begin succeeded; the callback was refused before the token request.
    expect(requestLines(s.requests)).toEqual([
      'GET https://accounts.google.com/.well-known/openid-configuration',
    ])
  })

  it('Google: a rotated key is used once the key set is 60 s old', async () => {
    const first = signingKey('google-test-key-1')
    const s = googleSignIn({ served: [first], signer: first })
    await s.complete()

    const rotated = signingKey('google-test-key-2')
    s.serve([rotated])
    s.signWith(rotated)
    vi.setSystemTime(Date.now() + 60_000)
    const proof = await s.complete()

    expect(proof.verifiedClaims.claims.hd).toEqual({ status: 'present', value: HD })
    expect(requestLines(s.requests)).toEqual([
      'GET https://accounts.google.com/.well-known/openid-configuration',
      'POST https://oauth2.googleapis.com/token',
      'GET https://www.googleapis.com/oauth2/v3/certs',
      'POST https://oauth2.googleapis.com/token',
      'GET https://www.googleapis.com/oauth2/v3/certs',
    ])
  })
})
