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

  it.each(['true', ' true', 'true ', '\ttrue\n'])(
    'enables on %j (true, surrounding whitespace ignored)',
    async value => {
      process.env[KEY] = value
      const { config } = await import('../src/config.js')
      expect(config.allowLoopbackProfileUi).toBe(true)
    }
  )

  it.each(['', ' ', 'TRUE', 'True', '1', 'yes', 'false', 't rue', 'true1'])(
    'treats %j as disabled without failing boot',
    async value => {
      process.env[KEY] = value
      const { config } = await import('../src/config.js')
      expect(config.allowLoopbackProfileUi).toBe(false)
    }
  )
})
