import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
} from '../../testSupport/appService.nativeCommitTestHarness.js'
import { testLoginResult } from '../../testSupport/authTestFixtures.js'

afterEach(cleanupNativeCommitTestHarness)

describe('AppService logout when the saved token stays', () => {
  it('ends the session anyway, and says that the token is left', async () => {
    const { service } = await createNativeCommitTestHarness()
    service.authClient = {
      passwordLogin: vi.fn().mockResolvedValue(testLoginResult()),
    } as never
    await service.passwordLogin('user-a@example.test', 'initial-login')
    service.tokenStore.clearSessionToken = vi
      .fn()
      .mockRejectedValue(new Error('keychain unavailable'))

    await expect(service.logout()).resolves.toMatchObject({ savedTokenLeft: true })

    expect(service.getCachedUserId()).toBeNull()
    expect(service.sessionToken).toBeNull()
    await expect(service.listGfsUploadSessions()).rejects.toThrow(/Not authenticated|unavailable/)
  })
})
