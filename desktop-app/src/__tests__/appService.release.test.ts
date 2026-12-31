import { afterEach, describe, expect, it, vi } from 'vitest'
import { app } from 'electron'
import { AppService } from '../appService.js'

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => '/tmp/clerum-desktop-test'),
    getVersion: vi.fn(() => '0.1.249'),
    isPackaged: false,
    isReady: vi.fn(() => false),
  },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
  shell: {
    openExternal: vi.fn(),
  },
}))

type ReleaseTestService = {
  sessionToken: string
  authClient: {
    getDesktopReleasePolicy: ReturnType<typeof vi.fn>
  }
  getDesktopReleaseStatus: () => Promise<{
    checked: boolean
    currentVersion: string
    latestVersion: string
    minimumVersion: string
    updateRequired: boolean
    releaseUrl: string
    releaseId?: string
    releaseTag?: string
    externalRestApiVersion?: string
    rpcProxyVersion?: string
    reason?: string
  }>
  getDesktopAppInfo: () => Promise<{
    appName: string
    version: string
    isPackaged: boolean
  }>
}

const RELEASE_POLICY = {
  releaseId: 'master-abc123',
  externalRestApiVersion: '0.1.50',
  rpcProxyVersion: '0.1.36',
  desktopVersion: '0.1.250',
  minimumDesktopVersion: '0.1.250',
  releaseTag: 'desktop-app-0.1.250',
  releaseUrl: 'https://github.com/your-org/evenfire/releases/tag/desktop-app-0.1.250',
}

const ENV_KEYS = ['npm_package_version', 'EVENFIRE_ENFORCE_DESKTOP_UPDATE'] as const
const savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]))
const mutableApp = app as unknown as { isPackaged: boolean }
const savedArgv = [...process.argv]

function createService(): ReleaseTestService {
  const service = new AppService() as unknown as ReleaseTestService
  service.sessionToken = 'session-token'
  service.authClient = {
    getDesktopReleasePolicy: vi.fn().mockResolvedValue(RELEASE_POLICY),
  }
  return service
}

/** A packaged install reports its own version through Electron. */
function runAsPackagedApp(version: string) {
  mutableApp.isPackaged = true
  vi.mocked(app.getVersion).mockReturnValue(version)
}

/** A local `npm run dev` build reports Electron's version, so the package version wins. */
function runAsLocalBuild(packageVersion: string) {
  mutableApp.isPackaged = false
  vi.mocked(app.getVersion).mockReturnValue('41.3.0')
  process.env.npm_package_version = packageVersion
}

afterEach(() => {
  mutableApp.isPackaged = false
  process.argv.splice(0, process.argv.length, ...savedArgv)
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  vi.restoreAllMocks()
})

describe('AppService.getDesktopReleaseStatus', () => {
  it('does not block a local build below the minimum desktop version', async () => {
    runAsLocalBuild('0.1.249')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const service = createService()

    await expect(service.getDesktopReleaseStatus()).resolves.toEqual({
      checked: true,
      currentVersion: '0.1.249',
      latestVersion: '0.1.250',
      minimumVersion: '0.1.250',
      updateRequired: false,
      reason: 'local_build_not_enforced',
      releaseUrl: 'https://github.com/your-org/evenfire/releases/tag/desktop-app-0.1.250',
      releaseId: 'master-abc123',
      releaseTag: 'desktop-app-0.1.250',
      externalRestApiVersion: '0.1.50',
      rpcProxyVersion: '0.1.36',
    })
    expect(service.authClient.getDesktopReleasePolicy).toHaveBeenCalledWith('session-token')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('EVENFIRE_ENFORCE_DESKTOP_UPDATE=1'))

    await expect(service.getDesktopAppInfo()).resolves.toEqual({
      appName: 'Evenfire',
      version: '0.1.249',
      isPackaged: false,
    })
  })

  it('does not block the branded dev package that npm run dev launches', async () => {
    runAsPackagedApp('0.1.249')
    process.argv.push('--evenfire-desktop-dev-package')
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const status = await createService().getDesktopReleaseStatus()

    expect(status.currentVersion).toBe('0.1.249')
    expect(status.updateRequired).toBe(false)
    expect(status.reason).toBe('local_build_not_enforced')
  })

  it('reports no exemption for a local build at the minimum desktop version', async () => {
    runAsLocalBuild('0.1.250')
    const status = await createService().getDesktopReleaseStatus()

    expect(status.updateRequired).toBe(false)
    expect(status.reason).toBeUndefined()
  })

  it('blocks a local build below the minimum when EVENFIRE_ENFORCE_DESKTOP_UPDATE=1', async () => {
    runAsLocalBuild('0.1.249')
    process.env.EVENFIRE_ENFORCE_DESKTOP_UPDATE = '1'
    const status = await createService().getDesktopReleaseStatus()

    expect(status.updateRequired).toBe(true)
    expect(status.reason).toBeUndefined()
  })

  it('blocks a packaged app below the minimum desktop version', async () => {
    runAsPackagedApp('0.1.249')
    const status = await createService().getDesktopReleaseStatus()

    expect(status.currentVersion).toBe('0.1.249')
    expect(status.updateRequired).toBe(true)
    expect(status.reason).toBeUndefined()
  })

  it('does not block a packaged app at the minimum desktop version', async () => {
    runAsPackagedApp('0.1.250')
    const status = await createService().getDesktopReleaseStatus()

    expect(status.updateRequired).toBe(false)
  })
})
