import { afterEach, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import discovery from '../../../profile-ui/test/fixtures/desktop-environment-response.json'
import { deferred } from '../../testSupport/appService.nativeCommitTestHarness.js'
import { desktopEnvironmentDiscoveryUrl } from '../desktopEnvironmentUrl.js'

let directory: string | undefined

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.doUnmock('electron')
  vi.resetModules()
  if (directory) await fs.rm(directory, { recursive: true, force: true })
  directory = undefined
})

it.each(['Sandbox', 'GFS'] as const)(
  'rejects a held %s share without writing its origin into a recreated profile',
  async share => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'evenfire-shared-origin-witness-'))
    const profilePath = path.join(directory, 'runtime.json')
    const profile = {
      externalRestApiBaseUrl: discovery.externalRestApiBaseUrl,
      rpcProxyBaseUrl: discovery.rpcProxyBaseUrl,
      appName: discovery.appName,
    }
    await fs.writeFile(profilePath, JSON.stringify(profile), 'utf8')
    vi.stubEnv('CLERUM_DESKTOP_CONFIG_PATH', profilePath)
    vi.stubEnv('EXTERNAL_REST_API_BASE_URL', undefined)
    vi.stubEnv('RPC_PROXY_BASE_URL', undefined)
    vi.stubEnv('PROFILE_UI_BASE_URL', undefined)
    vi.resetModules()
    vi.doMock('electron', () => ({
      app: {
        getPath: () => directory,
        isPackaged: false,
        isReady: () => true,
        setName: vi.fn(),
        setPath: vi.fn(),
      },
    }))

    const [{ AppService }, runtimeConfig, driver] = await Promise.all([
      import('../appService.js'),
      import('../config.js'),
      import('../sandboxUiDriver.js'),
    ])
    vi.spyOn(driver, 'getActiveSandboxUiLocation').mockReturnValue({
      recipeNs: 'sandbox-recipes',
      recipeName: 'task-board',
      path: '/tasks/42',
    })
    const service = new AppService()
    const nativeState = service as unknown as {
      me: { id: string; email: string }
      sessionToken: string
      tokenStore: { clearSessionToken: () => Promise<void> }
      suspendDesktopGfsUploadsForAuthBoundary: () => Promise<void>
      stopAllStreams: () => void
    }
    nativeState.me = { id: 'user-1', email: 'user@example.test' }
    nativeState.sessionToken = 'synthetic-session'
    nativeState.tokenStore.clearSessionToken = vi.fn().mockResolvedValue(undefined)
    nativeState.suspendDesktopGfsUploadsForAuthBoundary = vi.fn().mockResolvedValue(undefined)
    nativeState.stopAllStreams = vi.fn()

    const original = runtimeConfig.captureProfileOriginBinding()
    expect(original).toMatchObject({ profileId: 'custom-file', filePath: profilePath })
    expect(original).not.toHaveProperty('profileUiBaseUrl')

    const requestUrl = desktopEnvironmentDiscoveryUrl(profile.externalRestApiBaseUrl)
    const requestStarted = deferred<string>()
    const heldResponse = deferred<Response>()
    const response = Response.json(discovery)
    Object.defineProperty(response, 'url', { value: requestUrl })
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    fetchMock.mockRejectedValue(new Error('No additional discovery fixture for this request'))
    fetchMock.mockImplementationOnce(input => {
      requestStarted.resolve(String(input))
      return heldResponse.promise
    })

    const clipboard = vi.fn<(url: string) => Promise<void>>().mockResolvedValue(undefined)
    const action =
      share === 'Sandbox'
        ? service.createSandboxUiDeepLink(undefined, clipboard)
        : service.createGfsResourceDeepLink(
            'gfs://main/0123456789abcdef0123456789abcdef',
            clipboard
          )
    const outcome = action.then(
      value => ({ status: 'fulfilled', value }),
      error => ({ status: 'rejected', error })
    )

    try {
      const first = await Promise.race([requestStarted.promise, outcome])
      expect(first).toBe(requestUrl)
      await service.deleteRuntimeConfig('custom-file')
      await expect(fs.readFile(profilePath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
      await service.saveRuntimeConfig(profile)

      const replacement = runtimeConfig.captureProfileOriginBinding()
      expect(replacement).toMatchObject({
        profileId: original.profileId,
        filePath: original.filePath,
        restBaseUrl: original.restBaseUrl,
        rpcBaseUrl: original.rpcBaseUrl,
      })
      expect(replacement.witness).not.toBe(original.witness)
      expect(replacement).not.toHaveProperty('profileUiBaseUrl')
      const replacementBytes = await fs.readFile(profilePath, 'utf8')

      heldResponse.resolve(response)
      expect(await outcome).toMatchObject({ status: 'rejected' })
      expect(await fs.readFile(profilePath, 'utf8')).toBe(replacementBytes)
      expect(runtimeConfig.captureProfileOriginBinding()).not.toHaveProperty('profileUiBaseUrl')
      expect(clipboard).not.toHaveBeenCalled()
    } finally {
      heldResponse.resolve(Response.error())
      await outcome
    }
  }
)
