import { afterEach, describe, expect, it, vi } from 'vitest'

const BASE_KEY = 'MCP_HOST_PROFILE_UI_BASE_URL'
const FLAG_KEY = 'MCP_HOST_ALLOW_LOOPBACK_PROFILE_UI'
const PROFILE_UI_PORT = 3001
const LOOPBACK_PROFILE_UI = `http://127.0.0.1:${PROFILE_UI_PORT}`

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

async function loaded(base: string | undefined, flag?: string) {
  vi.resetModules()
  vi.stubEnv(BASE_KEY, base)
  vi.stubEnv(FLAG_KEY, flag)
  const { config } = await import('./config')
  return config
}

describe('config.profileUiBaseUrl', () => {
  it('carries the normalized origin to the turn context and to the GFS tools', async () => {
    const config = await loaded('https://Profile.Example.com/')
    expect(config.profileUiBaseUrl).toBe('https://profile.example.com')
    expect(config.nativeTool.profileUiBaseUrl).toBe('https://profile.example.com')
  })

  it('is null when unset or invalid', async () => {
    expect((await loaded(undefined)).profileUiBaseUrl).toBeNull()
    const invalid = await loaded('https://profile.example.com/app')
    expect(invalid.profileUiBaseUrl).toBeNull()
    expect(invalid.nativeTool.profileUiBaseUrl).toBeNull()
  })

  it('takes a loopback base only with the loopback flag', async () => {
    expect((await loaded(LOOPBACK_PROFILE_UI)).profileUiBaseUrl).toBeNull()
    expect((await loaded(LOOPBACK_PROFILE_UI, 'true')).profileUiBaseUrl).toBe(LOOPBACK_PROFILE_UI)
  })
})
