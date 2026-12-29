import { afterEach, describe, expect, it, vi } from 'vitest'

describe('CLERUM_APPROVAL_TIMEOUT', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it('the approval timeout setting is bounded at boot', async () => {
    const key = 'CLERUM_APPROVAL_TIMEOUT'
    for (const value of ['', 'abc', '-1', '1.5', '3e5', '5000ms', '2147483648']) {
      vi.resetModules()
      vi.stubEnv(key, value)
      await expect(import('../config'), `value ${value}`).rejects.toThrow(key)
    }

    for (const [value, expected] of [
      ['5000', 5000],
      ['0', 0],
      [undefined, 0],
    ] as const) {
      vi.resetModules()
      vi.stubEnv(key, value)
      const loaded = await import('../config')
      expect(loaded.config.agentApprovalTimeout, `value ${value}`).toBe(expected)
    }
  })
})
