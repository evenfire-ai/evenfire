import { afterEach, describe, expect, it, vi } from 'vitest'

// #1515 — one expiry per approval pause. The lifetime setting is validated at
// boot (X12); the pause is stamped once (X13); every pause has a live timer from
// that stamp (X14); the timeout answer names the expiry (X16).

const TTL = 'CLERUM_PENDING_APPROVAL_TTL_HOURS'

describe('approval lifetime', () => {
  describe('S14', () => {
    afterEach(() => {
      vi.unstubAllEnvs()
      vi.resetModules()
    })

    it('the lifetime setting is bounded at boot', async () => {
      for (const value of ['0', 'abc', '-1', '597']) {
        vi.resetModules()
        vi.stubEnv(TTL, value)
        await expect(import('../../config'), `value ${value}`).rejects.toThrow(TTL)
      }

      vi.resetModules()
      vi.stubEnv(TTL, '596')
      const upper = await import('../../config')
      expect(upper.config.pendingApprovalTtlMs).toBe(596 * 3600 * 1000)

      vi.resetModules()
      vi.stubEnv(TTL, undefined)
      const unset = await import('../../config')
      expect(unset.config.pendingApprovalTtlMs).toBe(168 * 3600 * 1000)
    })
  })
})
