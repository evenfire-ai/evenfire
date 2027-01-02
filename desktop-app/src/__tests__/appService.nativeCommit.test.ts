import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
  deferred,
} from '../../testSupport/appService.nativeCommitTestHarness.js'
import { sessionUuid, testSessionToken } from '../../testSupport/sessionTokens.js'

afterEach(cleanupNativeCommitTestHarness)

describe('AppService native auth and environment commit ordering', () => {
  it('persists real version-2 GFS state as suspended_auth on logout', async () => {
    const { service } = await createNativeCommitTestHarness()
    const me = {
      id: sessionUuid('user-a'),
      email: 'user-a@example.test',
      name: 'User A',
      picture: null,
      teamId: 'team-a',
      teamName: 'Team A',
      role: 'member',
    }
    service.authClient = {
      passwordLogin: vi
        .fn()
        .mockResolvedValue({ token: testSessionToken('synthetic-session-a'), me }),
    } as never
    await service.passwordLogin('user-a@example.test', 'synthetic-password')
    const app = service as unknown as {
      gfsScopeIdentity: {
        ownerId: string
        teamId: string | null
        environmentKey: string
        baseUrl: string
      }
      gfsAuthEpoch: number
      persistDesktopGfsUpload(record: unknown): Promise<void>
      desktopGfsUploadStatePath(): Promise<string>
    }
    const identity = app.gfsScopeIdentity
    const uploadId = '92929292-9292-4292-8292-929292929292'
    await app.persistDesktopGfsUpload({
      version: 2,
      uploadId,
      filePath: '/tmp/payload.bin',
      fileName: 'payload.bin',
      fileSize: 4,
      target: { operation: 'create', parentRid: 'parent-a' },
      name: 'payload.bin',
      session: {
        uploadId,
        drive: 'main',
        operation: 'create',
        expectedBytes: 4,
        partBytes: 4,
        partCount: 1,
        state: 'uploading',
        contiguousBytes: 0,
        committedBytes: 0,
        committedPartCount: 0,
        activePartCount: 0,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      scope: { ...identity, drive: 'main', authEpoch: app.gfsAuthEpoch },
      status: 'active',
      updatedAt: new Date().toISOString(),
    })

    await service.logout()

    const statePath = await app.desktopGfsUploadStatePath()
    const state = JSON.parse(await fs.readFile(statePath, 'utf8')) as {
      version: number
      records: Array<{ uploadId: string; status: string }>
    }
    expect(state.version).toBe(2)
    expect(state.records).toEqual([expect.objectContaining({ uploadId, status: 'suspended_auth' })])
  })

  it('rejects desktop setup while preserving the active authenticated environment', async () => {
    const { service, runtimeConfig, restA, restB } = await createNativeCommitTestHarness()
    const me = { id: sessionUuid('user-a'), email: 'user-a@example.test', teamId: 'team-a' }
    service.authClient = {
      passwordLogin: vi
        .fn()
        .mockResolvedValue({ token: testSessionToken('synthetic-session-a'), me }),
    } as never
    const setupRequest = vi.fn().mockResolvedValue({
      valid: true,
      email: 'user-a@example.test',
      externalRestApiBaseUrl: restB,
      rpcProxyBaseUrl: 'https://rpc-b.example.test',
      appName: 'Environment B',
    })
    const serviceInternals = service as unknown as {
      memberRegistrationServiceClient: { completeDesktopSetup: typeof setupRequest }
      completeDesktopSetup: (email: string, authorizationToken: string) => Promise<unknown>
      getSessionGeneration: () => number
    }
    serviceInternals.memberRegistrationServiceClient = { completeDesktopSetup: setupRequest }

    await service.passwordLogin('user-a@example.test', 'synthetic-password')
    const runtimeBeforeSetup = runtimeConfig.getDesktopRuntimeConfigState()
    const generationBeforeSetup = serviceInternals.getSessionGeneration()
    const gfsScopeBeforeSetup = service.gfsScopeIdentity

    await expect(
      serviceInternals.completeDesktopSetup('user-a@example.test', 'synthetic-setup-token')
    ).rejects.toThrow('desktop_setup_requires_signout')

    expect(setupRequest).not.toHaveBeenCalled()
    expect(runtimeConfig.getDesktopRuntimeConfigState()).toEqual(runtimeBeforeSetup)
    expect(runtimeConfig.config.externalRestApiBaseUrl).toBe(restA)
    expect(service.sessionToken).toBe(testSessionToken('synthetic-session-a'))
    expect(service.getCachedUserId()).toBe(sessionUuid('user-a'))
    await expect(service.getSessionState()).resolves.toMatchObject({ authenticated: true, me })
    expect(serviceInternals.getSessionGeneration()).toBe(generationBeforeSetup)
    expect(service.gfsScopeIdentity).toEqual(gfsScopeBeforeSetup)
  })

  it('rejects desktop setup while an explicit login is in flight', async () => {
    const { service } = await createNativeCommitTestHarness()
    const loginStarted = deferred<void>()
    const loginResponse = deferred<{
      token: string
      me: { id: string; email: string; teamId: string }
    }>()
    const me = { id: sessionUuid('user-a'), email: 'user-a@example.test', teamId: 'team-a' }
    service.authClient = {
      passwordLogin: vi.fn(() => {
        loginStarted.resolve()
        return loginResponse.promise
      }),
    } as never
    const setupRequest = vi.fn().mockRejectedValue(new Error('unexpected setup dispatch'))
    const serviceInternals = service as unknown as {
      memberRegistrationServiceClient: { completeDesktopSetup: typeof setupRequest }
      completeDesktopSetup: (email: string, authorizationToken: string) => Promise<unknown>
    }
    serviceInternals.memberRegistrationServiceClient = { completeDesktopSetup: setupRequest }

    const login = service.passwordLogin('user-a@example.test', 'synthetic-password')
    await loginStarted.promise
    const generationDuringLogin = service.getSessionGeneration()
    const setupOutcome = await serviceInternals
      .completeDesktopSetup('user-a@example.test', 'synthetic-setup-token')
      .then(
        () => ({ error: null as unknown }),
        error => ({ error })
      )
    const generationAfterSetup = service.getSessionGeneration()
    loginResponse.resolve({ token: testSessionToken('synthetic-session-a'), me })
    const loginOutcome = await login.then(
      result => ({ result, error: null as unknown }),
      error => ({ result: null, error })
    )

    expect(setupOutcome.error).toBeInstanceOf(Error)
    expect((setupOutcome.error as Error).message).toBe('auth_transition_in_progress')
    expect(setupRequest).not.toHaveBeenCalled()
    expect(generationAfterSetup).toBe(generationDuringLogin)
    expect(loginOutcome.error).toBeNull()
    expect(loginOutcome.result).toMatchObject({ authenticated: true, me })
    expect(service.getSessionGeneration()).toBe(generationDuringLogin + 1)
  })

  it('uses the captured generation when login wins before setup dispatch', async () => {
    const { service } = await createNativeCommitTestHarness()
    const me = { id: sessionUuid('user-a'), email: 'user-a@example.test', teamId: 'team-a' }
    service.authClient = {
      passwordLogin: vi
        .fn()
        .mockResolvedValue({ token: testSessionToken('synthetic-session-a'), me }),
    } as never
    const setupRequest = vi.fn().mockResolvedValue({
      valid: true,
      email: 'user-a@example.test',
      externalRestApiBaseUrl: 'https://api-b.example.test',
      rpcProxyBaseUrl: 'https://rpc-b.example.test',
      appName: 'Environment B',
    })
    const app = service as unknown as {
      memberRegistrationServiceClient: { completeDesktopSetup: typeof setupRequest }
      completeDesktopSetup: (email: string, authorizationToken: string) => Promise<unknown>
      withNativeAuthEnvironmentCommit<T>(operation: () => Promise<T>): Promise<T>
    }
    app.memberRegistrationServiceClient = { completeDesktopSetup: setupRequest }
    const originalCommit = app.withNativeAuthEnvironmentCommit.bind(service)
    let commitCount = 0
    app.withNativeAuthEnvironmentCommit = async operation => {
      commitCount += 1
      if (commitCount === 2) {
        app.withNativeAuthEnvironmentCommit = originalCommit
        await service.passwordLogin('user-a@example.test', 'synthetic-login-before-setup-dispatch')
      }
      return originalCommit(operation)
    }

    await expect(
      app.completeDesktopSetup('user-a@example.test', 'synthetic-setup-token')
    ).rejects.toThrow('stale_session_generation')

    expect(setupRequest).not.toHaveBeenCalled()
    expect(service.sessionToken).toBe(testSessionToken('synthetic-session-a'))
    expect(service.getCachedUserId()).toBe(sessionUuid('user-a'))
  })

  it('rejects handoff environment saves after auth changes or while auth is active', async () => {
    const { service, runtimeConfig, optionB, restA, restB } = await createNativeCommitTestHarness()
    const loginStarted = deferred<void>()
    const loginResponse = deferred<{
      token: string
      me: { id: string; email: string; teamId: string }
    }>()
    const me = { id: sessionUuid('user-a'), email: 'user-a@example.test', teamId: 'team-a' }
    service.authClient = {
      passwordLogin: vi.fn(() => {
        loginStarted.resolve()
        return loginResponse.promise
      }),
    } as never

    const nextConfig = {
      appName: 'Environment B',
      externalRestApiBaseUrl: restB,
      rpcProxyBaseUrl: 'https://rpc-b.example.test',
    }
    const saveRuntimeConfigForHandoff = service.saveRuntimeConfig.bind(service) as (
      config: Parameters<typeof service.saveRuntimeConfig>[0],
      expectedSessionGeneration: number
    ) => Promise<unknown>
    const expectedGeneration = service.getSessionGeneration()
    const login = service.passwordLogin('user-a@example.test', 'synthetic-password')
    await loginStarted.promise
    const generationDuringLogin = service.getSessionGeneration()

    await expect(
      service.selectRuntimeConfigForHandoff(optionB.id, expectedGeneration)
    ).rejects.toThrow('stale_session_generation')
    await expect(
      service.selectRuntimeConfigForHandoff(optionB.id, generationDuringLogin)
    ).rejects.toThrow('auth_transition_in_progress')
    await expect(saveRuntimeConfigForHandoff(nextConfig, expectedGeneration)).rejects.toThrow(
      'stale_session_generation'
    )
    await expect(saveRuntimeConfigForHandoff(nextConfig, generationDuringLogin)).rejects.toThrow(
      'auth_transition_in_progress'
    )
    expect(runtimeConfig.config.externalRestApiBaseUrl).toBe(restA)

    loginResponse.resolve({ token: testSessionToken('synthetic-session-a'), me })
    await expect(login).resolves.toMatchObject({ authenticated: true, me })
    const authenticatedGeneration = service.getSessionGeneration()
    await expect(
      service.selectRuntimeConfigForHandoff(optionB.id, authenticatedGeneration)
    ).rejects.toThrow('desktop_setup_requires_signout')
    await expect(saveRuntimeConfigForHandoff(nextConfig, authenticatedGeneration)).rejects.toThrow(
      'desktop_setup_requires_signout'
    )
    expect(runtimeConfig.config.externalRestApiBaseUrl).toBe(restA)
    await expect(service.getSessionState()).resolves.toMatchObject({
      authenticated: true,
      me,
    })
  })

  it('keeps a pending environment selection ahead of a login commit', async () => {
    const { service, runtimeConfig, restA, restB, optionB } = await createNativeCommitTestHarness()
    const loginStarted = deferred<void>()
    const releaseLogin = deferred<void>()
    let handoffRequestRest = ''
    service.authClient = {
      passwordLogin: vi.fn(async (email: string) => {
        const requestRest = runtimeConfig.config.externalRestApiBaseUrl
        if (email === 'user-b@example.test') {
          handoffRequestRest = requestRest
          loginStarted.resolve()
          await releaseLogin.promise
          return requestRest === restA
            ? {
                token: testSessionToken('synthetic-session-a-next'),
                me: { id: sessionUuid('user-a'), email: 'user-a@example.test' },
              }
            : {
                token: testSessionToken('synthetic-session-b', { userId: 'user-b' }),
                me: { id: sessionUuid('user-b'), email: 'user-b@example.test' },
              }
        }
        return {
          token: testSessionToken('synthetic-session-a'),
          me: { id: sessionUuid('user-a'), email: 'user-a@example.test' },
        }
      }),
    } as never
    await service.passwordLogin('user-a@example.test', 'initial-login')

    let handoffLogin: Promise<unknown> | null = null
    const selectReal = runtimeConfig.selectDesktopRuntimeConfigOption.bind(runtimeConfig)
    vi.spyOn(runtimeConfig, 'selectDesktopRuntimeConfigOption').mockImplementation(async id => {
      if (id === optionB.id)
        handoffLogin = service.passwordLogin('user-b@example.test', 'handoff-login')
      await selectReal(id)
    })

    const selection = service.selectRuntimeConfig(optionB.id)
    const selectionOutcome = await selection.then(
      value => ({ status: 'fulfilled' as const, value }),
      reason => ({ status: 'rejected' as const, reason })
    )
    await loginStarted.promise
    releaseLogin.resolve()
    const loginOutcome = await handoffLogin

    expect(selectionOutcome.status).toBe('fulfilled')
    expect(handoffRequestRest).toBe(restB)
    expect(loginOutcome).toMatchObject({
      authenticated: true,
      me: { id: sessionUuid('user-b'), email: 'user-b@example.test' },
    })
    expect(runtimeConfig.getDesktopRuntimeConfigState().activeOptionId).toBe(optionB.id)
    await expect(service.getSessionState()).resolves.toMatchObject({
      authenticated: true,
      me: { id: sessionUuid('user-b') },
    })
    await expect(service.listGfsUploadSessions()).resolves.toEqual([])
    expect(service.gfsScopeIdentity).toMatchObject({
      ownerId: sessionUuid('user-b'),
      environmentKey: runtimeConfig.getDesktopRuntimeConfigState().envKey,
      baseUrl: restB,
    })
  })
})
