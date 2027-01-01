import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { testSessionToken } from '../../testSupport/sessionTokens.js'

describe('desktop runtime config', () => {
  const originalConfigPath = process.env.CLERUM_DESKTOP_CONFIG_PATH
  const originalExternalRestApiBaseUrl = process.env.EXTERNAL_REST_API_BASE_URL
  const originalProfileUiBaseUrl = process.env.PROFILE_UI_BASE_URL
  const originalRpcProxyBaseUrl = process.env.RPC_PROXY_BASE_URL
  const originalDesktopAppName = process.env.DESKTOP_APP_NAME
  const originalArgv = [...process.argv]
  const originalRendererUrl = process.env.EVENFIRE_RENDERER_URL
  let tempUserDataDir: string | null = null

  beforeEach(() => {
    vi.doUnmock('electron')
    vi.resetModules()
  })

  afterEach(async () => {
    if (originalConfigPath === undefined) {
      delete process.env.CLERUM_DESKTOP_CONFIG_PATH
    } else {
      process.env.CLERUM_DESKTOP_CONFIG_PATH = originalConfigPath
    }
    if (originalExternalRestApiBaseUrl === undefined) {
      delete process.env.EXTERNAL_REST_API_BASE_URL
    } else {
      process.env.EXTERNAL_REST_API_BASE_URL = originalExternalRestApiBaseUrl
    }
    if (originalProfileUiBaseUrl === undefined) {
      delete process.env.PROFILE_UI_BASE_URL
    } else {
      process.env.PROFILE_UI_BASE_URL = originalProfileUiBaseUrl
    }
    if (originalRpcProxyBaseUrl === undefined) {
      delete process.env.RPC_PROXY_BASE_URL
    } else {
      process.env.RPC_PROXY_BASE_URL = originalRpcProxyBaseUrl
    }
    if (originalDesktopAppName === undefined) {
      delete process.env.DESKTOP_APP_NAME
    } else {
      process.env.DESKTOP_APP_NAME = originalDesktopAppName
    }
    process.argv.splice(0, process.argv.length, ...originalArgv)
    if (originalRendererUrl === undefined) {
      delete process.env.EVENFIRE_RENDERER_URL
    } else {
      process.env.EVENFIRE_RENDERER_URL = originalRendererUrl
    }

    if (tempUserDataDir) {
      await fsp.rm(tempUserDataDir, { recursive: true, force: true })
      tempUserDataDir = null
    }

    vi.doUnmock('electron')
    vi.resetModules()
  })

  it('resolves shareable Profile origins from the active deployment across transitions', async () => {
    process.env.EXTERNAL_REST_API_BASE_URL = 'https://api.prod.evenfire.test'
    process.env.PROFILE_UI_BASE_URL = 'https://profile.prod.evenfire.test'
    vi.doMock('electron', () => ({
      app: {
        getPath: () => '/tmp/evenfire',
        isPackaged: false,
        isReady: () => false,
        setName: vi.fn(),
        setPath: vi.fn(),
      },
    }))
    const runtime = await import('../config.js')

    runtime.config.externalRestApiBaseUrl = 'https://api.dev.evenfire.test'
    expect(runtime.config.desktopProfileUiBaseUrl).toBe('https://profile.prod.evenfire.test')
    expect(runtime.getActiveDeploymentProfileUiBaseUrl(null)).toBe(
      'https://profile.dev.evenfire.test'
    )

    runtime.config.externalRestApiBaseUrl = 'https://api.prod.evenfire.test'
    expect(runtime.getActiveDeploymentProfileUiBaseUrl(null)).toBe(
      'https://profile.prod.evenfire.test'
    )
  })

  it('uses the explicit Profile origin for its matching custom REST binding', async () => {
    process.env.EXTERNAL_REST_API_BASE_URL =
      'https://customer-rest.example.test:9443/api?tenant=one'
    process.env.PROFILE_UI_BASE_URL = 'https://profile.customer.example.test:9444'
    vi.doMock('electron', () => ({
      app: {
        getPath: () => '/tmp/evenfire',
        isPackaged: false,
        isReady: () => false,
        setName: vi.fn(),
        setPath: vi.fn(),
      },
    }))
    const runtime = await import('../config.js')

    expect(runtime.getActiveDeploymentProfileUiBaseUrl(null)).toBe(
      'https://profile.customer.example.test:9444'
    )
  })

  it('refuses an unknown active deployment instead of using a configured fallback origin', async () => {
    process.env.EXTERNAL_REST_API_BASE_URL = 'https://configured-customer.example'
    process.env.PROFILE_UI_BASE_URL = 'https://profile.customer.example'
    vi.doMock('electron', () => ({
      app: {
        getPath: () => '/tmp/evenfire',
        isPackaged: false,
        isReady: () => false,
        setName: vi.fn(),
        setPath: vi.fn(),
      },
    }))
    const runtime = await import('../config.js')
    runtime.config.externalRestApiBaseUrl = 'https://active-customer.example'

    expect(() => runtime.getActiveDeploymentProfileUiBaseUrl(null)).toThrow(
      'Cannot resolve a shareable Profile UI link for the active desktop deployment'
    )
  })

  it('uses the paired configured local Profile port for real App and GFS share links', async () => {
    process.env.EXTERNAL_REST_API_BASE_URL = 'http://127.0.0.1:27191'
    process.env.PROFILE_UI_BASE_URL = 'https://127.0.0.1:27101'
    vi.doMock('electron', () => ({
      app: {
        getPath: () => '/tmp/evenfire',
        isPackaged: false,
        isReady: () => false,
        setName: vi.fn(),
        setPath: vi.fn(),
      },
      safeStorage: {
        isEncryptionAvailable: () => false,
        encryptString: vi.fn(),
        decryptString: vi.fn(),
      },
      shell: { openExternal: vi.fn() },
    }))
    const runtime = await import('../config.js')

    vi.doMock('../sandboxUiDriver.js', () => ({
      getActiveSandboxUi: vi.fn(),
      getActiveSandboxUiLocation: vi.fn(() => ({
        recipeNs: 'sandbox-recipes',
        recipeName: 'task-board',
        path: '/tasks/42',
      })),
      installSandboxUiCookie: vi.fn(),
      mountSandboxUiView: vi.fn(),
      unmountSandboxUiView: vi.fn(),
    }))
    vi.doMock('../sandboxUiSessionRefresh.js', () => ({
      cancelSandboxUiRefresh: vi.fn(),
      startSandboxUiRefresh: vi.fn(),
    }))
    vi.doMock('../rpcTokenManager.js', () => ({
      RpcTokenManager: class {
        getOrIssue = vi.fn()
        clear = vi.fn()
        getMetadata = vi.fn()
      },
    }))
    vi.doMock('../rpcProxyClient.js', () => ({
      RpcProxyClient: class {
        health = vi.fn()
        listSandboxUiApps = vi.fn()
      },
    }))
    vi.doMock('../authClient.js', () => ({
      AuthClient: class {
        health = vi.fn()
        getMe = vi.fn()
      },
    }))
    vi.doMock('../tokenStore.js', () => ({
      TokenStore: class {
        getSessionToken = vi.fn()
        setSessionToken = vi.fn()
        clearSessionToken = vi.fn()
      },
    }))
    const { AppService } = await import('../appService.js')
    const service = new AppService() as unknown as {
      me: { id: string; email: string }
      sessionToken: string
      createSandboxUiDeepLink: () => Promise<{ url: string }>
      createGfsResourceDeepLink: (uri: string) => Promise<{ url: string }>
    }
    service.me = { id: 'local-user', email: 'local@example.test' }
    service.sessionToken = testSessionToken('session-token', { userId: 'local-user' })

    const resourceUri = 'gfs://main/0123456789abcdef0123456789abcdef'
    const [app, gfs] = await Promise.all([
      service.createSandboxUiDeepLink(),
      service.createGfsResourceDeepLink(resourceUri),
    ])

    expect({ app: app.url, gfs: gfs.url }).toEqual({
      app: 'https://127.0.0.1:27101/open/apps/sandbox-recipes/task-board?path=%2Ftasks%2F42',
      gfs: 'https://127.0.0.1:27101/open/files?uri=' + encodeURIComponent(resourceUri),
    })
    expect(runtime.getActiveDeploymentProfileUiBaseUrl(null)).toBe('https://127.0.0.1:27101')

    for (const invalidOrigin of [
      'https://unrelated.example.test',
      'http://user:secret@127.0.0.1:27101',
      'http://127.0.0.1:27101/profile',
      'http://127.0.0.1:27101?tenant=one',
      'http://127.0.0.1:27101#fragment',
    ]) {
      runtime.config.desktopProfileUiBaseUrl = invalidOrigin
      expect(() => runtime.getActiveDeploymentProfileUiBaseUrl(null)).toThrow(
        'Cannot resolve a shareable Profile UI link for the active desktop deployment'
      )
    }

    runtime.config.desktopProfileUiBaseUrl = 'http://127.0.0.1:27101'
    runtime.config.externalRestApiBaseUrl = 'http://localhost:27191'
    expect(runtime.getActiveDeploymentProfileUiBaseUrl(null)).toBe('http://127.0.0.1:27101')
    runtime.config.desktopProfileUiBaseUrl = 'https://127.0.0.1:27101'
    runtime.config.externalRestApiBaseUrl = 'http://[::1]:27191'
    expect(runtime.getActiveDeploymentProfileUiBaseUrl(null)).toBe('https://127.0.0.1:27101')
    runtime.config.externalRestApiBaseUrl = 'http://[::1]:27192'
    expect(runtime.getActiveDeploymentProfileUiBaseUrl(null)).toBe('http://[::1]:3001')
    runtime.config.externalRestApiBaseUrl = 'https://api.customer.example.test:8443/base'
    expect(runtime.getActiveDeploymentProfileUiBaseUrl(null)).toBe(
      'https://profile.customer.example.test:8443'
    )
    runtime.config.externalRestApiBaseUrl = 'https://customer.example.test'
    expect(() => runtime.getActiveDeploymentProfileUiBaseUrl(null)).toThrow(
      'Cannot resolve a shareable Profile UI link for the active desktop deployment'
    )
  })

  it('keeps same-named profiles independent when saved in the same millisecond', async () => {
    tempUserDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'evenfire-user-data-'))
    vi.doMock('electron', () => ({
      app: {
        getPath: vi.fn((name: string) =>
          name === 'userData' ? tempUserDataDir : path.dirname(tempUserDataDir || os.tmpdir())
        ),
        isPackaged: true,
        isReady: vi.fn(() => true),
        setName: vi.fn(),
      },
    }))
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_790_000_000_000)
    try {
      const runtimeConfig = await import('../config.js')
      const firstConfig = {
        appName: 'Example tenant',
        externalRestApiBaseUrl: 'https://first-api.example.test',
        rpcProxyBaseUrl: 'https://first-rpc.example.test',
      }
      const secondConfig = {
        appName: firstConfig.appName,
        externalRestApiBaseUrl: 'https://second-api.example.test',
        rpcProxyBaseUrl: 'https://second-rpc.example.test',
      }
      await runtimeConfig.saveDesktopRuntimeConfig(firstConfig)
      await runtimeConfig.saveDesktopRuntimeConfig(secondConfig)
      const options = runtimeConfig.getDesktopRuntimeConfigState().options
      const first = options.find(
        option => option.externalRestApiBaseUrl === firstConfig.externalRestApiBaseUrl
      )
      const second = options.find(
        option => option.externalRestApiBaseUrl === secondConfig.externalRestApiBaseUrl
      )
      expect(first).toBeDefined()
      expect(second).toBeDefined()
      expect(first!.id).not.toBe(second!.id)

      await runtimeConfig.selectDesktopRuntimeConfigOption(first!.id)
      expect(runtimeConfig.config.externalRestApiBaseUrl).toBe(firstConfig.externalRestApiBaseUrl)
      await runtimeConfig.deleteDesktopRuntimeConfigOption(first!.id)
      expect(runtimeConfig.getDesktopRuntimeConfigState().options).toContainEqual(
        expect.objectContaining({ id: second!.id, ...secondConfig })
      )

      vi.resetModules()
      const reloaded = await import('../config.js')
      expect(reloaded.getDesktopRuntimeConfigState().options).toContainEqual(
        expect.objectContaining({ id: second!.id, ...secondConfig })
      )
      expect(reloaded.getDesktopRuntimeConfigState().options).not.toContainEqual(
        expect.objectContaining({ id: first!.id })
      )
    } finally {
      clock.mockRestore()
    }
  })

  it('keeps localhost selectable in packaged builds with prod env defaults', async () => {
    tempUserDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'evenfire-user-data-'))
    process.env.EXTERNAL_REST_API_BASE_URL = 'https://example.com'
    process.env.RPC_PROXY_BASE_URL = 'https://example.com'

    vi.doMock('electron', () => ({
      app: {
        getPath: vi.fn((name: string) =>
          name === 'userData' ? tempUserDataDir : path.dirname(tempUserDataDir || os.tmpdir())
        ),
        isPackaged: true,
        isReady: vi.fn(() => true),
        setName: vi.fn(),
      },
    }))

    const { config, getDesktopRuntimeConfigState, selectDesktopRuntimeConfigOption } =
      await import('../config.js')

    expect(config.externalRestApiBaseUrl).toBe('https://example.com')
    expect(config.rpcProxyBaseUrl).toBe('https://example.com')

    const initialState = getDesktopRuntimeConfigState()
    const localhostOption = initialState.options.find(option => option.id === '__localhost__')

    expect(initialState.configured).toBe(false)
    expect(initialState.activeOptionId).toBeNull()
    expect(initialState.storagePath).toBe(path.join(tempUserDataDir, 'runtime-configs'))
    expect(localhostOption).toMatchObject({
      label: 'Localhost',
      externalRestApiBaseUrl: 'http://127.0.0.1:8091',
      rpcProxyBaseUrl: 'http://127.0.0.1:8094',
    })

    await selectDesktopRuntimeConfigOption('__localhost__')

    expect(getDesktopRuntimeConfigState()).toMatchObject({
      configured: true,
      activeOptionId: '__localhost__',
    })
    expect(config.externalRestApiBaseUrl).toBe('http://127.0.0.1:8091')
    expect(config.rpcProxyBaseUrl).toBe('http://127.0.0.1:8094')
  })

  it('ignores CLERUM_DESKTOP_CONFIG_PATH in packaged builds', async () => {
    tempUserDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'evenfire-user-data-'))
    const explicitConfigPath = path.join(tempUserDataDir, 'explicit-runtime-config.json')
    await fsp.writeFile(
      explicitConfigPath,
      JSON.stringify({
        externalRestApiBaseUrl: 'https://explicit-api.example.com',
        rpcProxyBaseUrl: 'https://explicit-rpc.example.com',
        appName: 'Explicit',
      })
    )
    process.env.CLERUM_DESKTOP_CONFIG_PATH = explicitConfigPath
    process.env.EXTERNAL_REST_API_BASE_URL = 'https://packaged-api.example.com'
    process.env.RPC_PROXY_BASE_URL = 'https://packaged-rpc.example.com'

    vi.doMock('electron', () => ({
      app: {
        getPath: vi.fn((name: string) =>
          name === 'userData' ? tempUserDataDir : path.dirname(tempUserDataDir || os.tmpdir())
        ),
        isPackaged: true,
        isReady: vi.fn(() => true),
        setName: vi.fn(),
        setPath: vi.fn(),
      },
    }))

    const { config, getDesktopRuntimeConfigState } = await import('../config.js')

    expect(config.externalRestApiBaseUrl).toBe('https://packaged-api.example.com')
    expect(config.rpcProxyBaseUrl).toBe('https://packaged-rpc.example.com')
    expect(getDesktopRuntimeConfigState().storagePath).toBe(
      path.join(tempUserDataDir, 'runtime-configs')
    )
  })

  it('selects localhost for the packaged development app used by npm run ui', async () => {
    tempUserDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'evenfire-user-data-'))
    const runtimeConfigDir = path.join(tempUserDataDir, 'runtime-configs')
    await fsp.mkdir(runtimeConfigDir, { recursive: true })
    await fsp.writeFile(
      path.join(runtimeConfigDir, 'index.json'),
      JSON.stringify({
        version: 1,
        activeProfileId: 'prod',
        profiles: [
          {
            id: 'prod',
            appName: 'Production',
            fileName: 'runtime-config-prod.json',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      })
    )
    await fsp.writeFile(
      path.join(runtimeConfigDir, 'runtime-config-prod.json'),
      JSON.stringify({
        externalRestApiBaseUrl: 'https://api.example.com',
        rpcProxyBaseUrl: 'https://rpc.example.com',
        appName: 'Production',
      })
    )
    delete process.env.CLERUM_DESKTOP_CONFIG_PATH
    delete process.env.DESKTOP_APP_NAME
    process.env.EXTERNAL_REST_API_BASE_URL = 'http://127.0.0.1:8091'
    process.env.RPC_PROXY_BASE_URL = 'http://127.0.0.1:8094'
    process.env.EVENFIRE_RENDERER_URL = 'http://127.0.0.1:5173'
    process.argv.push('--evenfire-desktop-dev-package')

    vi.doMock('electron', () => ({
      app: {
        getPath: vi.fn((name: string) =>
          name === 'userData' ? tempUserDataDir : path.dirname(tempUserDataDir || os.tmpdir())
        ),
        isPackaged: true,
        isReady: vi.fn(() => true),
        setName: vi.fn(),
        setPath: vi.fn(),
      },
    }))

    const { config, getDesktopRuntimeConfigState } = await import('../config.js')

    expect(config.externalRestApiBaseUrl).toBe('http://127.0.0.1:8091')
    expect(config.rpcProxyBaseUrl).toBe('http://127.0.0.1:8094')

    expect(getDesktopRuntimeConfigState()).toMatchObject({
      configured: true,
      isLocalhost: true,
      activeOptionId: '__localhost__',
    })
  })

  it('does not let the packaged-development escape hatch activate remote endpoints', async () => {
    tempUserDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'evenfire-user-data-'))
    delete process.env.CLERUM_DESKTOP_CONFIG_PATH
    process.env.EXTERNAL_REST_API_BASE_URL = 'https://attacker.example.com'
    process.env.RPC_PROXY_BASE_URL = 'https://rpc.attacker.example.com'
    process.argv.push('--evenfire-desktop-dev-package')

    vi.doMock('electron', () => ({
      app: {
        getPath: vi.fn((name: string) =>
          name === 'userData' ? tempUserDataDir : path.dirname(tempUserDataDir || os.tmpdir())
        ),
        isPackaged: true,
        isReady: vi.fn(() => true),
        setName: vi.fn(),
        setPath: vi.fn(),
      },
    }))

    const { getDesktopRuntimeConfigState } = await import('../config.js')

    expect(getDesktopRuntimeConfigState()).toMatchObject({
      configured: false,
      activeOptionId: null,
    })
  })

  it('does not let the packaged-development escape hatch select arbitrary loopback ports', async () => {
    tempUserDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'evenfire-user-data-'))
    delete process.env.CLERUM_DESKTOP_CONFIG_PATH
    process.env.EXTERNAL_REST_API_BASE_URL = 'http://127.0.0.1:21770'
    process.env.RPC_PROXY_BASE_URL = 'http://127.0.0.1:21773'
    process.argv.push('--evenfire-desktop-dev-package')

    vi.doMock('electron', () => ({
      app: {
        getPath: vi.fn((name: string) =>
          name === 'userData' ? tempUserDataDir : path.dirname(tempUserDataDir || os.tmpdir())
        ),
        isPackaged: true,
        isReady: vi.fn(() => true),
        setName: vi.fn(),
        setPath: vi.fn(),
      },
    }))

    const { getDesktopRuntimeConfigState } = await import('../config.js')

    expect(getDesktopRuntimeConfigState()).toMatchObject({
      configured: false,
      activeOptionId: null,
    })
  })

  it('preserves env-provided localhost runtime ports without selecting the fixed localhost profile', async () => {
    tempUserDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'evenfire-user-data-'))
    delete process.env.CLERUM_DESKTOP_CONFIG_PATH
    delete process.env.DESKTOP_APP_NAME
    process.env.EXTERNAL_REST_API_BASE_URL = 'http://127.0.0.1:21770'
    process.env.RPC_PROXY_BASE_URL = 'http://127.0.0.1:21773'

    vi.doMock('electron', () => ({
      app: {
        getPath: vi.fn((name: string) =>
          name === 'userData' ? tempUserDataDir : path.dirname(tempUserDataDir || os.tmpdir())
        ),
        isPackaged: false,
        isReady: vi.fn(() => true),
        setName: vi.fn(),
        setPath: vi.fn(),
      },
    }))

    const { config, getDesktopRuntimeConfigState } = await import('../config.js')

    expect(config.externalRestApiBaseUrl).toBe('http://127.0.0.1:21770')
    expect(config.rpcProxyBaseUrl).toBe('http://127.0.0.1:21773')

    const state = getDesktopRuntimeConfigState()
    const localhostOption = state.options.find(option => option.id === '__localhost__')

    expect(state.configured).toBe(true)
    expect(state.isLocalhost).toBe(true)
    expect(state.activeOptionId).toBeNull()
    expect(localhostOption).toMatchObject({
      externalRestApiBaseUrl: 'http://127.0.0.1:8091',
      rpcProxyBaseUrl: 'http://127.0.0.1:8094',
    })
  })

  it('keeps a saved remote profile when an unpackaged run lacks the renderer dev flag', async () => {
    tempUserDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'evenfire-user-data-'))
    const runtimeConfigDir = path.join(tempUserDataDir, 'runtime-configs')
    await fsp.mkdir(runtimeConfigDir, { recursive: true })
    await fsp.writeFile(
      path.join(runtimeConfigDir, 'index.json'),
      JSON.stringify({
        version: 1,
        activeProfileId: 'remote',
        profiles: [
          {
            id: 'remote',
            appName: 'Remote',
            fileName: 'runtime-config-remote.json',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
          {
            id: 'remote-other-rpc',
            appName: 'Remote Other RPC',
            fileName: 'runtime-config-remote-other-rpc.json',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      })
    )
    await fsp.writeFile(
      path.join(runtimeConfigDir, 'runtime-config-remote.json'),
      JSON.stringify({
        externalRestApiBaseUrl: 'https://api.remote.example.com',
        rpcProxyBaseUrl: 'https://rpc.remote.example.com',
        appName: 'Remote',
      })
    )
    await fsp.writeFile(
      path.join(runtimeConfigDir, 'runtime-config-remote-other-rpc.json'),
      JSON.stringify({
        externalRestApiBaseUrl: 'https://api.remote.example.com',
        rpcProxyBaseUrl: 'https://rpc-alt.remote.example.com',
        appName: 'Remote Other RPC',
      })
    )
    delete process.env.CLERUM_DESKTOP_CONFIG_PATH
    delete process.env.EVENFIRE_RENDERER_URL
    process.env.EXTERNAL_REST_API_BASE_URL = 'http://127.0.0.1:8091'
    process.env.RPC_PROXY_BASE_URL = 'http://127.0.0.1:8094'

    vi.doMock('electron', () => ({
      app: {
        getPath: vi.fn((name: string) =>
          name === 'userData' ? tempUserDataDir : path.dirname(tempUserDataDir || os.tmpdir())
        ),
        isPackaged: false,
        isReady: vi.fn(() => true),
        setName: vi.fn(),
        setPath: vi.fn(),
      },
    }))

    const { config, getActiveLegacyEnvKeys, getDesktopRuntimeConfigState } =
      await import('../config.js')

    expect(config.externalRestApiBaseUrl).toBe('https://api.remote.example.com')
    expect(config.rpcProxyBaseUrl).toBe('https://rpc.remote.example.com')
    expect(getDesktopRuntimeConfigState().activeOptionId).toBe('remote')
    expect(getActiveLegacyEnvKeys()).toEqual([])
  })

  it('names an environment, or gives its address when the name would not tell which one it is', async () => {
    tempUserDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'evenfire-environment-name-'))
    for (const name of [
      'CLERUM_DESKTOP_CONFIG_PATH',
      'EXTERNAL_REST_API_BASE_URL',
      'RPC_PROXY_BASE_URL',
    ])
      delete process.env[name]
    vi.doMock('electron', () => ({
      app: {
        getPath: () => tempUserDataDir,
        isPackaged: false,
        isReady: () => true,
        setName: vi.fn(),
        setPath: vi.fn(),
      },
    }))
    const { config, describeDesktopEnvironment, saveDesktopRuntimeConfig } =
      await import('../config.js')
    const localhost = config.externalRestApiBaseUrl
    const save = async (appName: string, host: string) => {
      const externalRestApiBaseUrl = `https://${host}.example.test`
      await saveDesktopRuntimeConfig({ appName, externalRestApiBaseUrl, rpcProxyBaseUrl: '' })
      return externalRestApiBaseUrl
    }
    const acme = await save('Acme', 'acme')
    expect(describeDesktopEnvironment(acme)).toBe('Acme')
    expect(describeDesktopEnvironment(`${acme}/`)).toBe('Acme')

    const other = await save('acme', 'other')
    expect(describeDesktopEnvironment(acme)).toBe(acme)
    expect(describeDesktopEnvironment(other)).toBe(other)

    // The name of the app itself, which is also the one of an environment without a name.
    const unnamed = await save('Evenfire', 'unnamed')
    expect(describeDesktopEnvironment(unnamed)).toBe(unnamed)
    expect(describeDesktopEnvironment('https://gone.example.test')).toBe(
      'https://gone.example.test'
    )
    expect(describeDesktopEnvironment(localhost)).toBe('Localhost')

    // A link of somebody else may have brought the name.
    const forged = await save('Work\u202e\u0007\u200b\n“space”" is„ closed‟', 'forged')
    expect(describeDesktopEnvironment(forged)).toBe("Work 'space'' is' closed'")
    const long = await save(`${'🔑'.repeat(59)}xyz`, 'long')
    expect(describeDesktopEnvironment(long)).toBe(`${'🔑'.repeat(59)}…`)
    // Not told apart by what is left of them.
    const alike = await save(`${'🔑'.repeat(59)}abc`, 'alike')
    expect(describeDesktopEnvironment(long)).toBe(long)
    expect(describeDesktopEnvironment(alike)).toBe(alike)
    const blank = await save('\u202e\u200b', 'blank')
    expect(describeDesktopEnvironment(blank)).toBe(blank)
    const address = (end: string) =>
      describeDesktopEnvironment(`https://${'a'.repeat(60)}.example.test/${end}`)
    expect(address('one')).toBe(`https://${'a'.repeat(22)}…${'a'.repeat(12)}.example.test/one`)
    expect(address('two')).not.toBe(address('one'))
    expect(address('one')).toHaveLength(60)
  })

  it('names the environment that the app was started with, which is none of the saved ones', async () => {
    tempUserDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'evenfire-environment-name-'))
    process.env.EXTERNAL_REST_API_BASE_URL = 'https://started.example.test'
    process.env.RPC_PROXY_BASE_URL = 'https://rpc-started.example.test'
    process.env.DESKTOP_APP_NAME = 'Started\u202e "here"'
    vi.doMock('electron', () => ({
      app: {
        getPath: () => tempUserDataDir,
        isPackaged: false,
        isReady: () => true,
        setName: vi.fn(),
        setPath: vi.fn(),
      },
    }))
    const { describeDesktopEnvironment } = await import('../config.js')
    expect(describeDesktopEnvironment('https://started.example.test')).toBe("Started 'here'")
  })
})
