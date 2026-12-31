import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
  deferred,
} from '../../testSupport/appService.nativeCommitTestHarness.js'
import { testLoginResult, testSessionMe } from '../../testSupport/authTestFixtures.js'
import { sessionUuid, testSessionToken } from '../../testSupport/sessionTokens.js'
import type { AppService } from '../appService.js'
import { FakeParentWindow } from './__fixtures__/sandboxUiElectronFakes.js'

// AppService asks the active REST for its Profile UI origin on init, switch and login. These hosts
// are placeholders, so the real request would go out to the network: no server has published one.
vi.mock('../profileOriginDiscovery.js', () => ({
  getDiscoveredProfileUiOrigin: () => null,
  refreshProfileOrigin: vi.fn(async () => undefined),
  retainProfileOriginsForRestUrls: vi.fn(),
}))

afterEach(async () => {
  vi.doUnmock('../sandboxUiDriver.js')
  vi.unstubAllGlobals()
  await cleanupNativeCommitTestHarness()
})

type DesktopEnvironmentDiscovery = {
  externalRestApiBaseUrl: string
  rpcProxyBaseUrl: string
  appName: string
}

describe('AppService runtime config discovery ownership', () => {
  it('uses RPC discovery completed before the signed-out login result is installed', async () => {
    const { service, runtimeConfig, restA } = await createNativeCommitTestHarness()
    await runtimeConfig.saveDesktopRuntimeConfig({
      externalRestApiBaseUrl: restA,
      rpcProxyBaseUrl: '',
      appName: 'Environment A',
    })
    const restOnlyEnvKey = runtimeConfig.getDesktopRuntimeConfigState().envKey
    const me = testSessionMe()
    const app = service as unknown as {
      authClient: {
        getDesktopEnvironment: ReturnType<typeof vi.fn>
        passwordLogin: ReturnType<typeof vi.fn>
      }
    }
    app.authClient = {
      getDesktopEnvironment: vi.fn().mockResolvedValue({
        externalRestApiBaseUrl: restA,
        rpcProxyBaseUrl: 'https://rpc-discovered.example.test',
        appName: 'Environment A',
      }),
      passwordLogin: vi
        .fn()
        .mockResolvedValue(testLoginResult(testSessionToken('session-token-a'), me)),
    }

    await service.passwordLogin('user-a@example.test', 'synthetic-password')

    const rpcEnvKey = runtimeConfig.getDesktopRuntimeConfigState().envKey
    const { bindChatStoreForUser } = await import('../chatStoreBinding.js')
    expect(rpcEnvKey).not.toBe(restOnlyEnvKey)
    expect(service.tokenStore.setSessionToken).toHaveBeenCalledWith(
      testSessionToken('session-token-a'),
      rpcEnvKey
    )
    expect(bindChatStoreForUser).toHaveBeenLastCalledWith(
      me.id,
      rpcEnvKey,
      expect.objectContaining({ legacyEnvKeys: [restOnlyEnvKey] })
    )
  })

  it('uses late RPC discovery for the active session without rebinding its durable identity', async () => {
    const { service, runtimeConfig, restA } = await createNativeCommitTestHarness()
    await runtimeConfig.saveDesktopRuntimeConfig({
      externalRestApiBaseUrl: restA,
      rpcProxyBaseUrl: '',
      appName: 'Environment A',
    })
    const restOnlyEnvKey = runtimeConfig.getDesktopRuntimeConfigState().envKey
    const me = testSessionMe()
    const getDesktopEnvironment = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary discovery failure'))
      .mockResolvedValue({
        externalRestApiBaseUrl: restA,
        rpcProxyBaseUrl: 'https://rpc-discovered.example.test',
        appName: 'Environment A',
      })
    const app = service as unknown as {
      authClient: {
        getDesktopEnvironment: typeof getDesktopEnvironment
        passwordLogin: ReturnType<typeof vi.fn>
        health: ReturnType<typeof vi.fn>
      }
      getEffectiveRpcProxyBaseUrl: () => string
      getDependenciesHealth: () => Promise<unknown>
      getChatDeletionFenceAuthority: () => {
        authorityScope: { environmentKey: string }
        sessionGeneration: number
      }
      openSandboxUi: AppService['openSandboxUi']
      gfsScopeIdentity: { environmentKey: string } | null
    }
    app.authClient = {
      getDesktopEnvironment,
      passwordLogin: vi
        .fn()
        .mockResolvedValueOnce(testLoginResult(testSessionToken('session-token-a'), me))
        .mockResolvedValueOnce(testLoginResult(testSessionToken('session-token-b'), me)),
      health: vi.fn().mockResolvedValue({ status: 'ok' }),
    }
    const { AuthClient } = await import('../authClient.js')
    vi.spyOn(AuthClient.prototype, 'issueRpcToken').mockResolvedValue({
      token: 'fixture-rpc-token',
      accessScope: 'team',
      teamId: 'team-a',
      scopes: ['sandbox:ui:view'],
      hostRefs: ['sandbox-ui'],
      expiresInSeconds: 60,
    })
    const { RpcProxyClient } = await import('../rpcProxyClient.js')
    vi.spyOn(RpcProxyClient.prototype, 'health').mockResolvedValue({ status: 'ok' })

    await service.passwordLogin('user-a@example.test', 'synthetic-password')
    const generation = service.getSessionGeneration()
    const { bindChatStoreForUser } = await import('../chatStoreBinding.js')
    const activeBindingCount = vi.mocked(bindChatStoreForUser).mock.calls.length
    expect(service.tokenStore.setSessionToken).toHaveBeenCalledWith(
      testSessionToken('session-token-a'),
      restOnlyEnvKey
    )

    await app.getDependenciesHealth()
    await app.getDependenciesHealth()
    await app.getDependenciesHealth()

    expect(runtimeConfig.getDesktopRuntimeConfigState().envKey).toBe(restOnlyEnvKey)
    expect(runtimeConfig.config.rpcProxyBaseUrl).toBe('')
    expect(app.getEffectiveRpcProxyBaseUrl()).toBe('https://rpc-discovered.example.test')
    expect(getDesktopEnvironment).toHaveBeenCalledTimes(2)
    expect(service.tokenStore.setSessionToken).toHaveBeenCalledTimes(1)
    expect(vi.mocked(bindChatStoreForUser)).toHaveBeenCalledTimes(activeBindingCount)
    expect(app.getChatDeletionFenceAuthority().authorityScope.environmentKey).toBe(restOnlyEnvKey)
    expect(service.getSessionGeneration()).toBe(generation)
    expect(service.getCachedUserId()).toBe(sessionUuid('user-a'))
    expect(app.gfsScopeIdentity?.environmentKey).toBe(restOnlyEnvKey)

    // Opening an app reaches rpc-proxy twice: main mints the session, then the
    // view loads the app from the base URL it is handed.
    const mintFetch = vi.fn(
      async () =>
        new Response(null, {
          status: 204,
          headers: {
            'set-cookie':
              'clerum_sandbox_ui_session=fixture; Path=/api/v1/sandbox-ui/sandbox-recipes/notes/; HttpOnly',
          },
        })
    )
    vi.stubGlobal('fetch', mintFetch)
    let activeView: { launchId: string; webContentsId: number; appRef: string } | null = null
    const mountSandboxUiView = vi.fn(async ({ launchId }: { launchId: string }) => {
      activeView = { launchId, webContentsId: 1, appRef: 'sandbox-recipes/notes' }
    })
    vi.doMock('../sandboxUiDriver.js', () => ({
      mountSandboxUiView,
      unmountSandboxUiView: vi.fn(async () => {
        activeView = null
      }),
      getActiveSandboxUi: () => activeView,
    }))
    await app.openSandboxUi({
      launchId: 'launch-a',
      recipeNs: 'sandbox-recipes',
      recipeName: 'notes',
      bounds: { x: 0, y: 0, width: 400, height: 300 },
      parentWindow: new FakeParentWindow() as never,
    })
    expect(mintFetch).toHaveBeenCalledExactlyOnceWith(
      'https://rpc-discovered.example.test/api/v1/sandbox-ui/sandbox-recipes/notes/session',
      expect.objectContaining({ method: 'POST' })
    )
    expect(mountSandboxUiView).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ rpcProxyUrl: 'https://rpc-discovered.example.test' })
    )

    await service.logout()

    const rpcConfiguredEnvKey = runtimeConfig.getDesktopRuntimeConfigState().envKey
    expect(rpcConfiguredEnvKey).not.toBe(restOnlyEnvKey)
    expect(runtimeConfig.config.rpcProxyBaseUrl).toBe('https://rpc-discovered.example.test')
    expect(service.tokenStore.clearSessionToken).toHaveBeenCalledWith(
      restOnlyEnvKey,
      expect.any(Object)
    )
    expect(app.gfsScopeIdentity).toBeNull()

    await service.passwordLogin('user-b@example.test', 'synthetic-password')
    expect(service.tokenStore.setSessionToken).toHaveBeenLastCalledWith(
      testSessionToken('session-token-b'),
      rpcConfiguredEnvKey
    )
    expect(bindChatStoreForUser).toHaveBeenLastCalledWith(
      sessionUuid('user-a'),
      rpcConfiguredEnvKey,
      expect.objectContaining({ legacyEnvKeys: [restOnlyEnvKey] })
    )
  })

  it('uses discovery completed during saved-session restore without changing durable identity', async () => {
    const { service, runtimeConfig, restA } = await createNativeCommitTestHarness()
    await runtimeConfig.saveDesktopRuntimeConfig({
      externalRestApiBaseUrl: restA,
      rpcProxyBaseUrl: '',
      appName: 'Environment A',
    })
    const restOnlyEnvKey = runtimeConfig.getDesktopRuntimeConfigState().envKey
    const discovery = deferred<DesktopEnvironmentDiscovery>()
    const discoveryStarted = deferred<void>()
    const restoredMe = deferred<ReturnType<typeof testSessionMe>>()
    const getDesktopEnvironment = vi
      .fn()
      .mockRejectedValueOnce(new Error('startup discovery unavailable'))
      .mockImplementationOnce(() => {
        discoveryStarted.resolve()
        return discovery.promise
      })
      .mockRejectedValueOnce(new Error('later discovery must not be needed'))
    const getMeStarted = deferred<void>()
    const getMe = vi.fn(() => {
      getMeStarted.resolve()
      return restoredMe.promise
    })
    const me = testSessionMe()
    const app = service as unknown as {
      authClient: {
        getDesktopEnvironment: typeof getDesktopEnvironment
        getMe: typeof getMe
        health: ReturnType<typeof vi.fn>
      }
      resolveRuntimeConfigIfNeeded: () => Promise<void>
      getEffectiveRpcProxyBaseUrl: () => string
      getDependenciesHealth: () => Promise<unknown>
      rpcClient: { health: ReturnType<typeof vi.fn> }
      gfsScopeIdentity: { environmentKey: string } | null
    }
    app.authClient = {
      getDesktopEnvironment,
      getMe,
      health: vi.fn().mockResolvedValue({ status: 'ok' }),
    }
    app.rpcClient = { health: vi.fn().mockResolvedValue({ status: 'ok' }) }
    service.tokenStore.getSessionToken.mockResolvedValue(
      testSessionToken('synthetic-saved-session-a')
    )
    const { bindChatStoreForUser } = await import('../chatStoreBinding.js')

    const restore = service.getSessionState()
    await getMeStarted.promise
    const discoveryRequest = app.resolveRuntimeConfigIfNeeded()
    await discoveryStarted.promise
    discovery.resolve({
      externalRestApiBaseUrl: restA,
      rpcProxyBaseUrl: 'https://rpc-discovered.example.test',
      appName: 'Environment A',
    })
    await discoveryRequest

    expect(runtimeConfig.getDesktopRuntimeConfigState().envKey).toBe(restOnlyEnvKey)
    expect(runtimeConfig.config.rpcProxyBaseUrl).toBe('')

    restoredMe.resolve(me)
    await expect(restore).resolves.toMatchObject({ authenticated: true, me })
    expect(service.tokenStore.getSessionToken).toHaveBeenCalledWith(restOnlyEnvKey, {
      legacyEnvKeys: [],
    })
    expect(service.tokenStore.setSessionToken).not.toHaveBeenCalled()
    expect(bindChatStoreForUser).toHaveBeenLastCalledWith(
      sessionUuid('user-a'),
      restOnlyEnvKey,
      expect.objectContaining({ legacyEnvKeys: [] })
    )
    expect(app.gfsScopeIdentity?.environmentKey).toBe(restOnlyEnvKey)
    expect(service.getCachedUserId()).toBe(sessionUuid('user-a'))
    expect(app.getEffectiveRpcProxyBaseUrl()).toBe('https://rpc-discovered.example.test')

    await expect(app.getDependenciesHealth()).resolves.toMatchObject({
      externalRestApi: { ok: true },
      rpcProxy: { ok: true },
    })
    expect(app.rpcClient.health).toHaveBeenCalledOnce()
    expect(getDesktopEnvironment).toHaveBeenCalledTimes(2)

    await service.logout()
    expect(runtimeConfig.config.rpcProxyBaseUrl).toBe('https://rpc-discovered.example.test')
    expect(app.gfsScopeIdentity).toBeNull()
  })

  it('commits a restore-pending discovery before an interactive login captures its binding', async () => {
    const { service, runtimeConfig, restA } = await createNativeCommitTestHarness()
    await runtimeConfig.saveDesktopRuntimeConfig({
      externalRestApiBaseUrl: restA,
      rpcProxyBaseUrl: '',
      appName: 'Environment A',
    })
    const restOnlyEnvKey = runtimeConfig.getDesktopRuntimeConfigState().envKey
    const app = service as unknown as {
      authClient: {
        getDesktopEnvironment: ReturnType<typeof vi.fn>
        passwordLogin: ReturnType<typeof vi.fn>
        getMe: ReturnType<typeof vi.fn>
        health: ReturnType<typeof vi.fn>
      }
      getDependenciesHealth: () => Promise<unknown>
    }
    const restoredMe = deferred<ReturnType<typeof testSessionMe>>()
    const restoreStarted = deferred<void>()
    const { RpcProxyClient } = await import('../rpcProxyClient.js')
    vi.spyOn(RpcProxyClient.prototype, 'health').mockResolvedValue({ status: 'ok' })
    service.tokenStore.getSessionToken.mockResolvedValue(
      testSessionToken('synthetic-saved-session')
    )
    app.authClient = {
      getDesktopEnvironment: vi
        .fn()
        .mockRejectedValueOnce(new Error('initial discovery unavailable'))
        .mockResolvedValue({
          externalRestApiBaseUrl: restA,
          rpcProxyBaseUrl: 'https://rpc-discovered.example.test',
          appName: 'Environment A',
        }),
      passwordLogin: vi
        .fn()
        .mockResolvedValue(testLoginResult(testSessionToken('session-token-a'), testSessionMe())),
      getMe: vi.fn(() => {
        restoreStarted.resolve()
        return restoredMe.promise
      }),
      health: vi.fn().mockResolvedValue({ status: 'ok' }),
    }

    const restore = service.getSessionState()
    await restoreStarted.promise
    await app.getDependenciesHealth()
    await service.passwordLogin('user-a@example.test', 'synthetic-password')
    restoredMe.resolve(testSessionMe())
    await restore

    const rpcAwareEnvKey = runtimeConfig.getDesktopRuntimeConfigState().envKey
    expect(rpcAwareEnvKey).not.toBe(restOnlyEnvKey)
    expect(runtimeConfig.config.rpcProxyBaseUrl).toBe('https://rpc-discovered.example.test')
    expect(service.tokenStore.setSessionToken).toHaveBeenCalledWith(
      testSessionToken('session-token-a'),
      rpcAwareEnvKey
    )
  })

  it('discards a stale effective endpoint when a different REST-only profile is selected', async () => {
    const { service, runtimeConfig, restA, restB } = await createNativeCommitTestHarness()
    await runtimeConfig.saveDesktopRuntimeConfig({
      externalRestApiBaseUrl: restA,
      rpcProxyBaseUrl: '',
      appName: 'Environment A',
    })
    await runtimeConfig.saveDesktopRuntimeConfig({
      externalRestApiBaseUrl: restB,
      rpcProxyBaseUrl: '',
      appName: 'Environment B',
    })
    const optionA = runtimeConfig
      .getDesktopRuntimeConfigState()
      .options.find(option => option.externalRestApiBaseUrl === restA)
    const optionB = runtimeConfig
      .getDesktopRuntimeConfigState()
      .options.find(option => option.externalRestApiBaseUrl === restB)
    if (!optionA || !optionB) throw new Error('test runtime profiles were not created')
    await runtimeConfig.selectDesktopRuntimeConfigOption(optionA.id)
    const app = service as unknown as {
      effectiveRuntimeRpcEndpoint:
        | (DesktopEnvironmentDiscovery & { profileId: string | null })
        | null
      pendingRuntimeConfigDiscovery:
        | (DesktopEnvironmentDiscovery & { profileId: string | null })
        | null
      getEffectiveRpcProxyBaseUrl: () => string
    }
    const { AuthClient } = await import('../authClient.js')
    vi.spyOn(AuthClient.prototype, 'getDesktopEnvironment')
      .mockRejectedValueOnce(new Error('initial discovery unavailable'))
      .mockResolvedValue({
        externalRestApiBaseUrl: restA,
        rpcProxyBaseUrl: 'https://rpc-discovered.example.test',
        appName: 'A',
      })
    vi.spyOn(AuthClient.prototype, 'passwordLogin').mockResolvedValue(testLoginResult())
    vi.spyOn(AuthClient.prototype, 'health').mockResolvedValue({ status: 'ok' })
    const { RpcProxyClient } = await import('../rpcProxyClient.js')
    vi.spyOn(RpcProxyClient.prototype, 'health').mockResolvedValue({ status: 'ok' })
    await service.passwordLogin('user-a@example.test', 'synthetic-password')
    const { AppService } = await import('../appService.js')
    await (service as unknown as InstanceType<typeof AppService>).getDependenciesHealth()

    await service.selectRuntimeConfig(optionB.id)

    expect(runtimeConfig.config.externalRestApiBaseUrl).toBe(restB)
    expect(runtimeConfig.config.rpcProxyBaseUrl).toBe('')
    expect(app.getEffectiveRpcProxyBaseUrl()).toBe('')
    expect(app.effectiveRuntimeRpcEndpoint).toBeNull()
    expect(app.pendingRuntimeConfigDiscovery).toBeNull()
  })

  it('commits matching discovery after a failed password login', async () => {
    const { service, runtimeConfig, restA } = await createNativeCommitTestHarness()
    await runtimeConfig.saveDesktopRuntimeConfig({
      externalRestApiBaseUrl: restA,
      rpcProxyBaseUrl: '',
      appName: 'Environment A',
    })
    const app = service as unknown as {
      authClient: {
        getDesktopEnvironment: ReturnType<typeof vi.fn>
        passwordLogin: ReturnType<typeof vi.fn>
      }
      passwordLogin: (email: string, password: string) => Promise<unknown>
    }
    app.authClient = {
      getDesktopEnvironment: vi.fn().mockResolvedValue({
        externalRestApiBaseUrl: restA,
        rpcProxyBaseUrl: 'https://rpc-discovered.example.test',
        appName: 'Environment A',
      }),
      passwordLogin: vi.fn().mockRejectedValue(new Error('password login rejected')),
    }

    await expect(app.passwordLogin('user@example.test', 'password')).rejects.toThrow(
      'login rejected'
    )

    expect(runtimeConfig.config.rpcProxyBaseUrl).toBe('https://rpc-discovered.example.test')
    expect(service.tokenStore.setSessionToken).not.toHaveBeenCalled()
  })

  it('shares a pending discovery for the same profile and REST endpoint', async () => {
    const { service, runtimeConfig, restA } = await createNativeCommitTestHarness()
    await runtimeConfig.saveDesktopRuntimeConfig({
      externalRestApiBaseUrl: restA,
      rpcProxyBaseUrl: '',
      appName: 'Environment A',
    })

    const discovery = deferred<DesktopEnvironmentDiscovery>()
    const discoveryStarted = deferred<void>()
    const getDesktopEnvironment = vi.fn(() => {
      discoveryStarted.resolve()
      return discovery.promise
    })
    const app = service as unknown as {
      authClient: { getDesktopEnvironment: ReturnType<typeof vi.fn> }
      resolveRuntimeConfigIfNeeded: () => Promise<void>
    }
    app.authClient = { getDesktopEnvironment }

    const first = app.resolveRuntimeConfigIfNeeded()
    await discoveryStarted.promise
    const second = app.resolveRuntimeConfigIfNeeded()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(getDesktopEnvironment).toHaveBeenCalledOnce()

    discovery.resolve({
      externalRestApiBaseUrl: restA,
      rpcProxyBaseUrl: 'https://rpc-discovered.example.test',
      appName: 'Environment A',
    })
    await Promise.all([first, second])

    expect(runtimeConfig.config.rpcProxyBaseUrl).toBe('https://rpc-discovered.example.test')
  })

  it('clears a rejected discovery entry so the next call can retry', async () => {
    const { service, runtimeConfig, restA } = await createNativeCommitTestHarness()
    await runtimeConfig.saveDesktopRuntimeConfig({
      externalRestApiBaseUrl: restA,
      rpcProxyBaseUrl: '',
      appName: 'Environment A',
    })

    const getDesktopEnvironment = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary discovery failure'))
      .mockResolvedValue({
        externalRestApiBaseUrl: restA,
        rpcProxyBaseUrl: 'https://rpc-discovered.example.test',
        appName: 'Environment A',
      })
    const app = service as unknown as {
      authClient: { getDesktopEnvironment: ReturnType<typeof vi.fn> }
      resolveRuntimeConfigIfNeeded: () => Promise<void>
    }
    app.authClient = { getDesktopEnvironment }

    await expect(app.resolveRuntimeConfigIfNeeded()).rejects.toThrow('temporary discovery failure')

    await expect(app.resolveRuntimeConfigIfNeeded()).resolves.toBeUndefined()

    expect(getDesktopEnvironment).toHaveBeenCalledTimes(2)
    expect(runtimeConfig.config.rpcProxyBaseUrl).toBe('https://rpc-discovered.example.test')
  })
})
