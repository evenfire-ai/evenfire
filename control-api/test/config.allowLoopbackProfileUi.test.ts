import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const KEY = 'CONTROL_API_ALLOW_LOOPBACK_PROFILE_UI'
const original = process.env[KEY]

beforeEach(() => {
  delete process.env[KEY]
  vi.resetModules()
})

afterEach(() => {
  if (original === undefined) delete process.env[KEY]
  else process.env[KEY] = original
  vi.resetModules()
})

describe(KEY, () => {
  it('defaults to disabled when absent', async () => {
    const { config } = await import('../src/config.js')
    expect(config.allowLoopbackProfileUi).toBe(false)
  })

  it('enables only on the exact value true', async () => {
    process.env[KEY] = 'true'
    const { config } = await import('../src/config.js')
    expect(config.allowLoopbackProfileUi).toBe(true)
  })

  it.each(['', 'TRUE', '1', 'yes', 'false', ' true'])(
    'treats %j as disabled without failing boot',
    async value => {
      process.env[KEY] = value
      const { config } = await import('../src/config.js')
      expect(config.allowLoopbackProfileUi).toBe(false)
    }
  )
})
