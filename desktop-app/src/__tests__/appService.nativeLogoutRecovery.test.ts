import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
} from '../../testSupport/appService.nativeCommitTestHarness.js'
import { testLoginResult } from '../../testSupport/authTestFixtures.js'
import { sessionUuid, testSessionToken } from '../../testSupport/sessionTokens.js'

afterEach(cleanupNativeCommitTestHarness)

describe('AppService logout recovery ownership', () => {
  it('keeps the current session when token removal fails on the same runtime boundary', async () => {
    const { service } = await createNativeCommitTestHarness()
    service.authClient = {
      passwordLogin: vi.fn().mockResolvedValue(testLoginResult()),
    } as never
    await service.passwordLogin('user-a@example.test', 'initial-login')
    service.tokenStore.clearSessionToken = vi
      .fn()
      .mockRejectedValue(new Error('keychain unavailable'))

    await expect(service.logout()).rejects.toThrow('keychain unavailable')

    expect(service.getCachedUserId()).toBe(sessionUuid('user-a'))
    expect(service.sessionToken).toBe(testSessionToken('synthetic-session-a'))
    await expect(service.listGfsUploadSessions()).resolves.toEqual([])
  })
})
