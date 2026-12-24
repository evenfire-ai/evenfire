import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
// Output of GET /desktop/environment before profileUiBaseUrl existed; the base
// suite asserts the real route returns exactly this object.
import desktopEnvironmentBeforeProfileUiBase from '../../profile-ui/test/fixtures/desktop-environment-response.json'

const ENV_NAME = 'EXTERNAL_REST_API_DESKTOP_PROFILE_UI_BASE_URL'

async function loadConfig() {
  vi.resetModules()
  return (await import('../src/config.js')).config
}

async function getEnvironment() {
  vi.resetModules()
  const { createApp } = await import('../src/app.js')
  return request(createApp()).get('/api/v1/desktop/environment').expect(200)
}

function warnCalls(spy: ReturnType<typeof vi.spyOn>): string[] {
  return spy.mock.calls.map(args => args.map(String).join(' '))
}

beforeEach(() => {
  vi.stubEnv('EXTERNAL_REST_API_PUBLIC_BASE_URL', 'https://api.example.com/')
  vi.stubEnv('EXTERNAL_REST_API_DESKTOP_RPC_PROXY_BASE_URL', 'https://rpc.example.com/')
  vi.stubEnv('EXTERNAL_REST_API_DESKTOP_APP_NAME', 'Example Tenant')
  vi.stubEnv(ENV_NAME, undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe('GET /desktop/environment always carries profileUiBaseUrl, an origin or null', () => {
  it('derives profile.<host> from an https api.<host> public REST when the variable is absent', async () => {
    const res = await getEnvironment()

    expect(Object.prototype.hasOwnProperty.call(res.body, 'profileUiBaseUrl')).toBe(true)
    expect(res.body.profileUiBaseUrl).toBe('https://profile.example.com')
  })

  it.each([
    ['prod-shaped host', 'https://api.prod.example.test', 'https://profile.prod.example.test'],
    ['dev-shaped host', 'https://api.dev.example.test/', 'https://profile.dev.example.test'],
    [
      'custom api host and port',
      'https://api.customer.example:8443/rest',
      'https://profile.customer.example:8443',
    ],
  ])('publishes the same-environment origin for %s', async (_label, publicRest, expected) => {
    vi.stubEnv('EXTERNAL_REST_API_PUBLIC_BASE_URL', publicRest)

    const res = await getEnvironment()

    expect(res.body.profileUiBaseUrl).toBe(expected)
    expect(res.body.externalRestApiBaseUrl).toBe(publicRest.replace(/\/+$/, ''))
  })

  it.each([
    ['non-api host', 'https://rest.customer.example'],
    ['loopback', 'http://127.0.0.1:8091'],
    ['plain http api host', 'http://api.customer.example'],
  ])('publishes null when the public REST cannot be rewritten (%s)', async (_label, publicRest) => {
    vi.stubEnv('EXTERNAL_REST_API_PUBLIC_BASE_URL', publicRest)

    const res = await getEnvironment()

    expect(Object.prototype.hasOwnProperty.call(res.body, 'profileUiBaseUrl')).toBe(true)
    expect(res.body.profileUiBaseUrl).toBeNull()
  })

  it.each([
    ['not a URL', 'profile.example.com'],
    ['non-http scheme', 'ftp://profile.example.com'],
    ['userinfo', 'https://operator:hunter2@profile.example.com'],
    ['path', 'https://profile.example.com/app'],
    ['query', 'https://profile.example.com/?tenant=a'],
    ['fragment', 'https://profile.example.com/#top'],
  ])('publishes null for an unusable value (%s)', async (_label, raw) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.stubEnv(ENV_NAME, raw)

    const res = await getEnvironment()

    expect(Object.prototype.hasOwnProperty.call(res.body, 'profileUiBaseUrl')).toBe(true)
    expect(res.body.profileUiBaseUrl).toBeNull()
  })

  it.each([
    ['trailing slash', 'https://profile.example.com/', 'https://profile.example.com'],
    [
      'upper case and default port',
      'HTTPS://Profile.Example.COM:443/',
      'https://profile.example.com',
    ],
    ['explicit port', 'https://profile.example.com:8443', 'https://profile.example.com:8443'],
    // The server publishes what the operator configured; whether a loopback
    // origin may be trusted is decided by the desktop.
    ['loopback', 'http://127.0.0.1:3001/', 'http://127.0.0.1:3001'],
  ])('publishes the normalized origin (%s)', async (_label, raw, expected) => {
    vi.stubEnv(ENV_NAME, raw)

    const res = await getEnvironment()

    expect(res.body.profileUiBaseUrl).toBe(expected)
  })
})

describe('profileUiBaseUrl is additive: the other fields keep their exact shape', () => {
  it('leaves the other fields exactly as the route returned them before', async () => {
    const res = await getEnvironment()

    const { profileUiBaseUrl, ...rest } = res.body
    expect(profileUiBaseUrl).toBe('https://profile.example.com')
    expect(rest).toEqual(desktopEnvironmentBeforeProfileUiBase)
  })

  it('leaves the other fields unchanged when the public REST does not rewrite', async () => {
    vi.stubEnv('EXTERNAL_REST_API_PUBLIC_BASE_URL', 'https://rest.customer.example')

    const res = await getEnvironment()

    const { profileUiBaseUrl, ...rest } = res.body
    expect(profileUiBaseUrl).toBeNull()
    expect(rest).toEqual({
      ...desktopEnvironmentBeforeProfileUiBase,
      externalRestApiBaseUrl: 'https://rest.customer.example',
    })
  })

  it('does not change the other fields when a base is configured', async () => {
    vi.stubEnv(ENV_NAME, 'https://profile.example.com')

    const res = await getEnvironment()

    const { profileUiBaseUrl, ...rest } = res.body
    expect(profileUiBaseUrl).toBe('https://profile.example.com')
    expect(rest).toEqual(desktopEnvironmentBeforeProfileUiBase)
  })
})

describe('config.desktopProfileUiBaseUrl at startup: invalid input publishes null and warns once without the raw value', () => {
  it('starts with null and exactly one warning that never echoes the raw value', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.stubEnv(ENV_NAME, 'https://operator:hunter2@profile.example.com/app')

    const config = await loadConfig()

    expect(config.desktopProfileUiBaseUrl).toBeNull()
    const calls = warnCalls(warn)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain(ENV_NAME)
    expect(calls[0]).not.toContain('operator')
    expect(calls[0]).not.toContain('hunter2')
    expect(calls[0]).not.toContain('profile.example.com')
  })

  it.each([
    ['absent', undefined],
    ['empty', ''],
    ['blank', '  '],
  ])(
    'treats an %s variable as unset and derives from the public REST without warning',
    async (_label, raw) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      vi.stubEnv(ENV_NAME, raw)

      const config = await loadConfig()

      expect(config.desktopProfileUiBaseUrl).toBe('https://profile.example.com')
      expect(warn).not.toHaveBeenCalled()
    }
  )

  it('does not replace an invalid explicit value with the derived origin', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.stubEnv('EXTERNAL_REST_API_PUBLIC_BASE_URL', 'https://api.prod.example.test')
    vi.stubEnv(ENV_NAME, 'https://profile.example.com/app')

    const config = await loadConfig()

    expect(config.desktopProfileUiBaseUrl).toBeNull()
    expect(warn).toHaveBeenCalledOnce()
  })

  it('keeps an explicit origin ahead of the public-REST derivation', async () => {
    vi.stubEnv('EXTERNAL_REST_API_PUBLIC_BASE_URL', 'https://api.prod.example.test')
    vi.stubEnv(ENV_NAME, 'https://profile.custom.example')

    const config = await loadConfig()

    expect(config.desktopProfileUiBaseUrl).toBe('https://profile.custom.example')
  })

  it('accepts a valid origin without warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.stubEnv(ENV_NAME, 'https://profile.example.com/')

    const config = await loadConfig()

    expect(config.desktopProfileUiBaseUrl).toBe('https://profile.example.com')
    expect(warn).not.toHaveBeenCalled()
  })
})
