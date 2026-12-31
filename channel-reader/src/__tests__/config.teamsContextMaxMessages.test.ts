/** The limit of a Teams context read is checked when the process starts. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const NAME = 'CLERUM_TEAMS_CONTEXT_MAX_MESSAGES'

async function loadedLimit(value: string | undefined): Promise<number> {
  vi.stubEnv(NAME, value)
  vi.resetModules()
  return (await import('../config')).config.teamsContextMaxMessages
}

describe(NAME, () => {
  beforeEach(() => vi.stubEnv('CLERUM_HOST_REF', 'test-host'))
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it.each([
    ['absent', undefined, 200],
    ['the smallest', '1', 1],
    ['the largest', '500', 500],
  ])('starts when it is %s', async (_name, value, limit) => {
    await expect(loadedLimit(value)).resolves.toBe(limit)
  })

  it.each(['0', '501', '-1', '2.5', 'many'])('does not start when it is %s', async value => {
    await expect(loadedLimit(value)).rejects.toThrow(NAME)
  })
})
