import { vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AppServiceOptions } from '../src/appService.js'
import type { LogoutResult } from '../src/types.js'

vi.mock('../src/chatStoreBinding.js', () => ({
  bindChatStoreForUser: vi.fn(),
  unbindChatStore: vi.fn(),
  __setChatStoreBaseDirForTests: vi.fn(),
}))

export type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => {
    resolve = done
  })
  return { promise, resolve }
}

export type NativeCommitTestService = {
  authClient: { passwordLogin: ReturnType<typeof vi.fn> }
  tokenStore: {
    clearSessionToken: ReturnType<typeof vi.fn>
    getSessionToken: ReturnType<typeof vi.fn>
    setSessionToken: ReturnType<typeof vi.fn>
  }
  sessionToken: string | null
  me: { id: string } | null
  gfsScopeIdentity: { ownerId: string; environmentKey: string; baseUrl: string } | null
  passwordLogin: (email: string, password: string) => Promise<unknown>
  logout: () => Promise<LogoutResult>
  selectRuntimeConfig: (optionId: string) => Promise<unknown>
  getSessionState: () => Promise<unknown>
  getCachedUserId: () => string | null
  listGfsUploadSessions: () => Promise<unknown>
}

export type NativeCommitTestHarnessOptions = {
  configuredRest?: string
  profileUiBaseUrl?: string
  restA?: string
  restB?: string
  /** What the service is built with, besides its defaults. */
  appService?: AppServiceOptions
}

const originalEnvironment = {
  appData: process.env.APPDATA,
  configPath: process.env.CLERUM_DESKTOP_CONFIG_PATH,
  externalRest: process.env.EXTERNAL_REST_API_BASE_URL,
  rpcProxy: process.env.RPC_PROXY_BASE_URL,
  profileUi: process.env.PROFILE_UI_BASE_URL,
}
const tempDirs = new Set<string>()

export async function createNativeCommitTestHarness(options: NativeCommitTestHarnessOptions = {}) {
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'evenfire-native-commit-'))
  tempDirs.add(userDataDir)
  delete process.env.CLERUM_DESKTOP_CONFIG_PATH
  delete process.env.EXTERNAL_REST_API_BASE_URL
  delete process.env.RPC_PROXY_BASE_URL
  delete process.env.PROFILE_UI_BASE_URL
  if (options.configuredRest) {
    process.env.EXTERNAL_REST_API_BASE_URL = options.configuredRest
  }
  if (options.profileUiBaseUrl) {
    process.env.PROFILE_UI_BASE_URL = options.profileUiBaseUrl
  }
  vi.resetModules()
  const openExternal = vi.fn(async (_url: string) => undefined)
  vi.doMock('electron', () => ({
    shell: { openExternal },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (token: string) => Buffer.from(`encrypted:${token}`),
      decryptString: (encrypted: Buffer) => encrypted.toString().replace(/^encrypted:/, ''),
    },
    app: {
      getPath: vi.fn((name: string) =>
        name === 'appData' ? path.dirname(userDataDir) : userDataDir
      ),
      isPackaged: false,
      isReady: vi.fn(() => true),
      setName: vi.fn(),
      setPath: vi.fn(),
    },
  }))

  const [{ AppService }, runtimeConfig] = await Promise.all([
    import('../src/appService.js'),
    import('../src/config.js'),
  ])
  const restA = options.restA || 'https://api-a.example.test'
  const restB = options.restB || 'https://api-b.example.test'
  await runtimeConfig.saveDesktopRuntimeConfig({
    externalRestApiBaseUrl: restA,
    rpcProxyBaseUrl: 'https://rpc-a.example.test',
    appName: 'Environment A',
  })
  const optionA = runtimeConfig
    .getDesktopRuntimeConfigState()
    .options.find(option => option.externalRestApiBaseUrl === restA)
  await runtimeConfig.saveDesktopRuntimeConfig({
    externalRestApiBaseUrl: restB,
    rpcProxyBaseUrl: 'https://rpc-b.example.test',
    appName: 'Environment B',
  })
  const optionB = runtimeConfig
    .getDesktopRuntimeConfigState()
    .options.find(option => option.externalRestApiBaseUrl === restB)
  if (!optionA || !optionB) throw new Error('test runtime profiles were not created')
  await runtimeConfig.selectDesktopRuntimeConfigOption(optionA.id)

  const service = new AppService(options.appService) as unknown as NativeCommitTestService
  service.tokenStore = {
    clearSessionToken: vi.fn().mockResolvedValue({ tokenLeft: false }),
    getSessionToken: vi.fn().mockResolvedValue(null),
    setSessionToken: vi.fn().mockResolvedValue(undefined),
  } as never
  return { service, runtimeConfig, restA, restB, optionA, optionB, userDataDir, openExternal }
}

export async function cleanupNativeCommitTestHarness(): Promise<void> {
  for (const [key, value] of Object.entries({
    APPDATA: originalEnvironment.appData,
    CLERUM_DESKTOP_CONFIG_PATH: originalEnvironment.configPath,
    EXTERNAL_REST_API_BASE_URL: originalEnvironment.externalRest,
    RPC_PROXY_BASE_URL: originalEnvironment.rpcProxy,
    PROFILE_UI_BASE_URL: originalEnvironment.profileUi,
  })) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  vi.resetModules()
  await Promise.all([...tempDirs].map(dir => fs.rm(dir, { recursive: true, force: true })))
  tempDirs.clear()
}
