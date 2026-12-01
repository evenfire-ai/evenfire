import { afterEach, expect, it, vi } from 'vitest'

const originalProfileOrigin = process.env.CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL
const originalExternalRestOrigin = process.env.CONTROL_API_DESKTOP_EXTERNAL_REST_API_BASE_URL
const originalFormerAlias = process.env.DESKTOP_PROFILE_UI_PUBLIC_BASE_URL

afterEach(() => {
  if (originalProfileOrigin === undefined)
    delete process.env.CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL
  else process.env.CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL = originalProfileOrigin
  if (originalExternalRestOrigin === undefined) {
    delete process.env.CONTROL_API_DESKTOP_EXTERNAL_REST_API_BASE_URL
  } else {
    process.env.CONTROL_API_DESKTOP_EXTERNAL_REST_API_BASE_URL = originalExternalRestOrigin
  }
  if (originalFormerAlias === undefined) delete process.env.DESKTOP_PROFILE_UI_PUBLIC_BASE_URL
  else process.env.DESKTOP_PROFILE_UI_PUBLIC_BASE_URL = originalFormerAlias
  vi.resetModules()
})

it.each([
  'https://profile.legacy.example',
  'http://profile.internal.lan',
  'https://profile.example.test/settings',
  ' https://profile.example.test ',
])(
  'preserves the configured Profile UI value without blocking startup: %s',
  async profileOrigin => {
    process.env.CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL = profileOrigin
    process.env.CONTROL_API_DESKTOP_EXTERNAL_REST_API_BASE_URL = 'https://api.example.test'
    vi.resetModules()

    const { config } = await import('../src/config.js')

    expect(config.desktopProfileUiBaseUrl).toBe(profileOrigin)
  }
)

it.each([undefined, ''])(
  'uses the established default when the Profile UI setting is %s',
  async profileOrigin => {
    if (profileOrigin === undefined) delete process.env.CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL
    else process.env.CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL = profileOrigin
    process.env.CONTROL_API_DESKTOP_EXTERNAL_REST_API_BASE_URL = 'https://api.example.test'
    process.env.DESKTOP_PROFILE_UI_PUBLIC_BASE_URL = 'https://profile.other.example'
    vi.resetModules()

    const { config } = await import('../src/config.js')

    expect(config.desktopProfileUiBaseUrl).toBe('http://127.0.0.1:3001')
  }
)
