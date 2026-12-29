import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSign, generateKeyPairSync, type JsonWebKey, type KeyObject } from 'node:crypto'

const ISSUER = 'https://api.botframework.com'
const JWKS_URI = 'https://login.botframework.com/keys'
const APP_ID = '7e9cdb6c-87e8-4b1e-b291-76f7b8bdbe82'

function base64UrlJson(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

function signedTeamsToken(params: {
  privateKey: KeyObject
  kid: string
  serviceUrl: string | null
}): string {
  const header = base64UrlJson({ alg: 'RS256', kid: params.kid, typ: 'JWT' })
  const now = Math.floor(Date.now() / 1000)
  const claims: Record<string, unknown> = {
    aud: APP_ID,
    iss: ISSUER,
    exp: now + 300,
    nbf: now - 10,
  }
  if (params.serviceUrl !== null) claims.serviceurl = params.serviceUrl
  const payload = base64UrlJson(claims)
  const signer = createSign('RSA-SHA256')
  signer.update(`${header}.${payload}`)
  signer.end()
  return `${header}.${payload}.${signer.sign(params.privateKey).toString('base64url')}`
}

describe('verifyTeamsAuthorization', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('accepts matching activity and JWT serviceUrl values on the Teams service host', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const jwk = publicKey.export({ format: 'jwk' }) as JsonWebKey & {
      alg?: string
      kid?: string
      use?: string
    }
    jwk.alg = 'RS256'
    jwk.kid = 'teams-key-1'
    jwk.use = 'sig'
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input)
        if (url === 'https://login.botframework.com/v1/.well-known/openidconfiguration') {
          return Response.json({ issuer: ISSUER, jwks_uri: JWKS_URI })
        }
        if (url === JWKS_URI) return Response.json({ keys: [jwk] })
        return Response.json({}, { status: 404 })
      })
    )
    const { verifyTeamsAuthorization } = await import('../src/teamsAuth.js')
    const token = signedTeamsToken({
      privateKey,
      kid: 'teams-key-1',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
    })

    await expect(
      verifyTeamsAuthorization({
        authorizationHeader: `Bearer ${token}`,
        appId: APP_ID,
        serviceUrl: 'https://smba.trafficmanager.net/amer',
        timeoutMs: 1000,
      })
    ).resolves.toEqual({ ok: true })
  })

  it('rejects a signed Teams activity when the serviceUrl claim does not match the body', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const jwk = publicKey.export({ format: 'jwk' }) as JsonWebKey & {
      alg?: string
      kid?: string
      use?: string
    }
    jwk.alg = 'RS256'
    jwk.kid = 'teams-key-2'
    jwk.use = 'sig'
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input)
        if (url === 'https://login.botframework.com/v1/.well-known/openidconfiguration') {
          return Response.json({ issuer: ISSUER, jwks_uri: JWKS_URI })
        }
        if (url === JWKS_URI) return Response.json({ keys: [jwk] })
        return Response.json({}, { status: 404 })
      })
    )
    const { verifyTeamsAuthorization } = await import('../src/teamsAuth.js')
    const token = signedTeamsToken({
      privateKey,
      kid: 'teams-key-2',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
    })

    await expect(
      verifyTeamsAuthorization({
        authorizationHeader: `Bearer ${token}`,
        appId: APP_ID,
        serviceUrl: 'https://attacker.example.com',
        timeoutMs: 1000,
      })
    ).resolves.toEqual({ ok: false, error: 'teams_service_url_mismatch' })
  })
})

describe('verifyTeamsAuthorization service URL comparison', () => {
  const kid = 'teams-key-compare'
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = publicKey.export({ format: 'jwk' }) as JsonWebKey & {
    alg?: string
    kid?: string
    use?: string
  }
  jwk.alg = 'RS256'
  jwk.kid = kid
  jwk.use = 'sig'

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  async function verifyServiceUrls(claim: string | null, activity: string | null) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input)
        if (url === 'https://login.botframework.com/v1/.well-known/openidconfiguration') {
          return Response.json({ issuer: ISSUER, jwks_uri: JWKS_URI })
        }
        if (url === JWKS_URI) return Response.json({ keys: [jwk] })
        return Response.json({}, { status: 404 })
      })
    )
    const { verifyTeamsAuthorization } = await import('../src/teamsAuth.js')
    const token = signedTeamsToken({ privateKey, kid, serviceUrl: claim })
    const startedAt = performance.now()
    const result = await verifyTeamsAuthorization({
      authorizationHeader: `Bearer ${token}`,
      appId: APP_ID,
      serviceUrl: activity,
      timeoutMs: 1000,
    })
    return { result, elapsedMs: performance.now() - startedAt }
  }

  it.each([
    ['https://smba.trafficmanager.net/amer/', 'https://smba.trafficmanager.net/amer'],
    ['https://smba.trafficmanager.net/amer', 'https://smba.trafficmanager.net/amer//'],
    ['https://smba.trafficmanager.net', 'https://smba.trafficmanager.net/'],
    ['https://smba.trafficmanager.net/amer/', 'https://SMBA.trafficmanager.net/amer/'],
    ['https://smba.trafficmanager.net/amer/', 'https://smba.trafficmanager.net/amer/?x=1'],
    ['https://smba.trafficmanager.net/amer/', 'https://smba.trafficmanager.net/amer/#f'],
  ])('accepts the claim %s for the activity service URL %s', async (claim, activity) => {
    const { result } = await verifyServiceUrls(claim, activity)
    expect(result).toEqual({ ok: true })
  })

  it.each([
    ['https://smba.trafficmanager.net/amer/', 'https://smba.trafficmanager.net/emea/'],
    ['https://smba.trafficmanager.net/amer/', 'https://smba.trafficmanager.net:8443/amer/'],
    ['https://smba.trafficmanager.net/amer/', 'http://smba.trafficmanager.net/amer/'],
    ['https://smba.trafficmanager.net/amer/', 'https://smba.trafficmanager.net.evil.example/amer/'],
    ['https://smba.trafficmanager.net/amer/x', 'https://smba.trafficmanager.net/amer///x'],
    ['https://directline.botframework.com/', 'https://smba.trafficmanager.net/amer/'],
  ])('refuses the claim %s for the activity service URL %s', async (claim, activity) => {
    const { result } = await verifyServiceUrls(claim, activity)
    expect(result).toEqual({ ok: false, error: 'teams_service_url_mismatch' })
  })

  it.each([
    'https://directline.botframework.com/',
    'https://webchat.botframework.com/',
    'https://evilsmba.trafficmanager.net/amer/',
    'https://smba.trafficmanager.net.evil.example/amer/',
    'https://smba.trafficmanager.net./amer/',
    'https://evil.example/smba.trafficmanager.net/',
    'https://smba.infra.gcc.teams.microsoft.com/gcc/',
  ])('refuses the service URL %s outside the Teams service host', async serviceUrl => {
    const { result } = await verifyServiceUrls(serviceUrl, serviceUrl)
    expect(result).toEqual({ ok: false, error: 'teams_service_url_not_allowed' })
    const { result: accepted } = await verifyServiceUrls(
      'https://smba.trafficmanager.net/amer/',
      'https://smba.trafficmanager.net/amer/'
    )
    expect(accepted).toEqual({ ok: true })
  })

  it('refuses an http Teams service URL', async () => {
    const serviceUrl = 'http://smba.trafficmanager.net/amer/'
    const { result } = await verifyServiceUrls(serviceUrl, serviceUrl)
    expect(result).toEqual({ ok: false, error: 'teams_service_url_not_allowed' })
    const { result: accepted } = await verifyServiceUrls(
      'https://smba.trafficmanager.net/amer/',
      'https://smba.trafficmanager.net/amer/'
    )
    expect(accepted).toEqual({ ok: true })
  })

  it('refuses a Teams service URL carrying a port', async () => {
    const serviceUrl = 'https://smba.trafficmanager.net:8443/amer/'
    const { result } = await verifyServiceUrls(serviceUrl, serviceUrl)
    expect(result).toEqual({ ok: false, error: 'teams_service_url_not_allowed' })
    const { result: accepted } = await verifyServiceUrls(
      'https://smba.trafficmanager.net/amer/',
      'https://smba.trafficmanager.net/amer/'
    )
    expect(accepted).toEqual({ ok: true })
  })

  it.each([
    {
      field: 'username',
      setCredential: (url: URL) => {
        url.username = 'fixture-user'
      },
    },
    {
      field: 'password',
      setCredential: (url: URL) => {
        url.password = 'pw'
      },
    },
  ])('refuses a Teams service URL carrying a $field', async ({ setCredential }) => {
    const u = new URL('https://smba.trafficmanager.net/amer/')
    setCredential(u)
    const { result } = await verifyServiceUrls(u.toString(), u.toString())
    expect(result).toEqual({ ok: false, error: 'teams_service_url_not_allowed' })
    const { result: accepted } = await verifyServiceUrls(
      'https://smba.trafficmanager.net/amer/',
      'https://smba.trafficmanager.net/amer/'
    )
    expect(accepted).toEqual({ ok: true })
  })

  it('refuses a scheme-less Teams service URL whose normalized value matches the activity URL', async () => {
    const { result } = await verifyServiceUrls(
      'smba.trafficmanager.net/amer/',
      'smba.trafficmanager.net/amer'
    )
    expect(result).toEqual({ ok: false, error: 'teams_service_url_not_allowed' })
    const { result: accepted } = await verifyServiceUrls(
      'https://smba.trafficmanager.net/amer/',
      'https://smba.trafficmanager.net/amer/'
    )
    expect(accepted).toEqual({ ok: true })
  })

  it.each([
    {
      scenario: 'Teams claim with null activity',
      claim: 'https://smba.trafficmanager.net/amer/',
      activity: null,
    },
    {
      scenario: 'Teams claim with empty activity',
      claim: 'https://smba.trafficmanager.net/amer/',
      activity: '',
    },
    { scenario: 'no claim with null activity', claim: null, activity: null },
    {
      scenario: 'claim outside the Teams host with null activity',
      claim: 'https://directline.botframework.com/',
      activity: null,
    },
  ])('refuses a missing activity service URL for $scenario', async ({ claim, activity }) => {
    const { result } = await verifyServiceUrls(claim, activity)
    expect(result).toEqual({ ok: false, error: 'teams_activity_service_url_missing' })
    const { result: accepted } = await verifyServiceUrls(
      'https://smba.trafficmanager.net/amer/',
      'https://smba.trafficmanager.net/amer/'
    )
    expect(accepted).toEqual({ ok: true })
  })

  it('refuses a missing signed service URL claim when the activity has a Teams service URL', async () => {
    const { result } = await verifyServiceUrls(null, 'https://smba.trafficmanager.net/amer/')
    expect(result).toEqual({ ok: false, error: 'teams_service_url_claim_missing' })
    const { result: accepted } = await verifyServiceUrls(
      'https://smba.trafficmanager.net/amer/',
      'https://smba.trafficmanager.net/amer/'
    )
    expect(accepted).toEqual({ ok: true })
  })

  it.each([
    ['a URL', `https://smba.trafficmanager.net/${'/'.repeat(100_000)}x`],
    ['not a URL', `${'/'.repeat(100_000)}x`],
  ])(
    'compares an activity service URL that is %s with a long run of slashes in linear time',
    async (_shape, activity) => {
      const { result, elapsedMs } = await verifyServiceUrls(
        'https://smba.trafficmanager.net/amer/',
        activity
      )
      expect(result).toEqual({ ok: false, error: 'teams_service_url_mismatch' })
      expect(elapsedMs).toBeLessThan(1_000)
    }
  )
})
