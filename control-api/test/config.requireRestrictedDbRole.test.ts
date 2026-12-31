import { afterEach, describe, expect, it, vi } from 'vitest'

const KEY = 'CONTROL_API_REQUIRE_RESTRICTED_DB_ROLE'
const REFUSED = `${KEY} must be 'true' or 'false'`

// Both services read this one variable, so both must understand it the same way.
const services = {
  'control-api': async () => (await import('../src/config.js')).config.requireRestrictedDbRole,
  'workflow-recipes': async () =>
    (await import('../../workflow-recipes/src/config.js')).loadConfig().requireRestrictedDbRole,
}

describe.each(Object.entries(services))(`${KEY} in %s`, (_service, read) => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  async function requiredWith(value?: string): Promise<boolean> {
    vi.stubEnv(KEY, value)
    vi.resetModules()
    return read()
  }

  it.each([undefined, '', 'false'])('%j leaves the check at a warning', async value => {
    await expect(requiredWith(value)).resolves.toBe(false)
  })

  it('true refuses an owner connection', async () => {
    await expect(requiredWith('true')).resolves.toBe(true)
  })

  // A typo must not leave the installation with only a warning.
  it.each(['TRUE', '1', 'yes', 'on', 'true ', ' true', '0', 'False', ' '])(
    '%j is refused',
    async value => {
      await expect(requiredWith(value)).rejects.toThrow(REFUSED)
    }
  )
})
