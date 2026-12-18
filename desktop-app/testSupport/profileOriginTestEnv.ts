import { vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const MANAGED_ENV = [
  'CLERUM_DESKTOP_CONFIG_PATH',
  'EXTERNAL_REST_API_BASE_URL',
  'RPC_PROXY_BASE_URL',
  'PROFILE_UI_BASE_URL',
  'EVENFIRE_ONBOARDING_PREVIEW',
] as const
const originalEnv = Object.fromEntries(MANAGED_ENV.map(name => [name, process.env[name]]))
const tempDirs = new Set<string>()

export const DESKTOP_ENVIRONMENT_PATH = '/api/v1/desktop/environment'

/**
 * Body of `GET /api/v1/desktop/environment` as external-rest-api's desktop router builds it
 * (`appName`, `externalRestApiBaseUrl`, `rpcProxyBaseUrl`), plus `profileUiBaseUrl`, which a server
 * with the field always sends (`null` when unset). `'absent'` leaves the key out, as an older
 * server does. Any other value is sent as given, so a test can publish one that is not a string.
 */
export function desktopEnvironmentBody(
  externalRestApiBaseUrl: string,
  profileUiBaseUrl: unknown
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    appName: 'Synthetic environment',
    externalRestApiBaseUrl,
    rpcProxyBaseUrl: 'https://rpc.synthetic.example.test',
  }
  if (profileUiBaseUrl !== 'absent') body.profileUiBaseUrl = profileUiBaseUrl
  return body
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** REST base a discovery request was sent to, recovered from its URL. */
export function restOfDesktopEnvironmentRequest(url: string): string | null {
  return url.endsWith(DESKTOP_ENVIRONMENT_PATH)
    ? url.slice(0, -DESKTOP_ENVIRONMENT_PATH.length)
    : null
}

export type ProfileOriginModules = Awaited<ReturnType<typeof loadProfileOriginModules>>

/**
 * Imports a fresh config, origin store, discovery and AuthClient against a temporary userData. Only
 * Electron's `app` is replaced; the file system is real.
 */
export async function loadProfileOriginModules(
  options: {
    env?: Partial<Record<(typeof MANAGED_ENV)[number], string>>
    userDataDir?: string
  } = {}
) {
  const userDataDir =
    options.userDataDir ?? (await fs.mkdtemp(path.join(os.tmpdir(), 'evenfire-profile-origin-')))
  tempDirs.add(userDataDir)
  for (const name of MANAGED_ENV) delete process.env[name]
  for (const [name, value] of Object.entries(options.env ?? {})) process.env[name] = value
  vi.resetModules()
  vi.doMock('electron', () => ({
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
  const [config, store, discovery, { AuthClient }] = await Promise.all([
    import('../src/config.js'),
    import('../src/profileOriginStore.js'),
    import('../src/profileOriginDiscovery.js'),
    import('../src/authClient.js'),
  ])
  return { userDataDir, config, store, discovery, client: new AuthClient() }
}

export async function cleanupProfileOriginModules(): Promise<void> {
  for (const name of MANAGED_ENV) {
    const value = originalEnv[name]
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  vi.doUnmock('electron')
  vi.resetModules()
  await Promise.all([...tempDirs].map(dir => fs.rm(dir, { recursive: true, force: true })))
  tempDirs.clear()
}
