import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
} from '../../testSupport/appService.nativeCommitTestHarness.js'
import {
  LEGACY_DISCOVERY_ORIGIN,
  cleanupProfileOriginFetch,
  stubProfileOriginFetch,
} from '../../testSupport/profileOriginAppService.js'
import { desktopEnvironmentBody, jsonResponse } from '../../testSupport/profileOriginTestEnv.js'
import type { SessionMe } from '../types.js'

const REST_A = 'https://api.alpha.example.test'
const REST_B = 'https://api.bravo.example.test'
const REST_C = 'https://api.charlie.example.test'
const REST_D = 'https://api.delta.example.test'
const ORIGIN = {
  [REST_A]: 'https://portal.alpha.example.test',
  [REST_B]: 'https://portal.bravo.example.test',
  [REST_C]: 'https://portal.charlie.example.test',
  [REST_D]: 'https://portal.delta.example.test',
}
const GFS_URI = 'gfs://main/0123456789abcdef0123456789abcdef'
const USER: SessionMe = {
  id: 'user-1',
  email: 'user@example.test',
  name: 'User One',
  picture: null,
  teamId: 'team-1',
  teamName: 'Team One',
  role: 'member',
} as SessionMe

type Harness = Awaited<ReturnType<typeof createNativeCommitTestHarness>>
type Service = {
  me: { id: string; email: string } | null
  sessionToken: string | null
  authClient: {
    passwordLogin: (...args: unknown[]) => Promise<unknown>
    googleLogin: (...args: unknown[]) => Promise<unknown>
  }
  memberRegistrationServiceClient: unknown
  tokenStore: { getSessionToken: ReturnType<typeof vi.fn> }
  initialize: () => Promise<unknown>
  saveRuntimeConfig: (next: {
    externalRestApiBaseUrl: string
    rpcProxyBaseUrl: string
    appName: string
  }) => Promise<unknown>
  selectRuntimeConfig: (id: string) => Promise<unknown>
  deleteRuntimeConfig: (id: string) => Promise<unknown>
  passwordLogin: (email: string, password: string) => Promise<unknown>
  googleLogin: (token: string) => Promise<unknown>
  completeDesktopSetup: (email: string, token: string) => Promise<unknown>
  startDesktopSetup: (email: string) => Promise<{ profileUiUrl: string }>
  openForgotPassword: (email: string) => Promise<{ profileUiUrl: string }>
  createGfsResourceDeepLink: (uri: string) => Promise<{ url: string }>
  suspendDesktopGfsUploadsForAuthBoundary: () => Promise<void>
  stopAllStreams: () => void
}

afterEach(async () => {
  cleanupProfileOriginFetch()
  await cleanupNativeCommitTestHarness()
  vi.restoreAllMocks()
})

async function harnessFor(): Promise<{ harness: Harness; service: Service }> {
  const harness = await createNativeCommitTestHarness({ restA: REST_A, restB: REST_B })
  const service = harness.service as unknown as Service
  service.suspendDesktopGfsUploadsForAuthBoundary = vi.fn().mockResolvedValue(undefined)
  service.stopAllStreams = vi.fn()
  return { harness, service }
}

function gfsLink(origin: string): string {
  return `${origin}/open/files?uri=${encodeURIComponent(GFS_URI)}`
}

async function copiedGfsLink(service: Service): Promise<string> {
  if (!service.sessionToken) {
    service.sessionToken = 'synthetic-session-copy'
    service.me = { id: USER.id, email: USER.email }
  }
  return (await service.createGfsResourceDeepLink(GFS_URI)).url
}

async function expectCopiedLinkEventually(service: Service, origin: string): Promise<void> {
  await vi.waitFor(async () => expect(await copiedGfsLink(service)).toBe(gfsLink(origin)), {
    timeout: 2_000,
    interval: 10,
  })
}

async function withGuard<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} waited for the refresh`)), 3_000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function useLogin(service: Service): void {
  const result = { token: 'synthetic-login-session', me: USER }
  service.authClient.passwordLogin = vi.fn().mockResolvedValue(result)
  service.authClient.googleLogin = vi.fn().mockResolvedValue(result)
}

describe('ESC-12: every trigger refreshes the active REST after its commit', () => {
  it('E1: startup', async () => {
    const { service } = await harnessFor()
    const fetchStub = stubProfileOriginFetch({ [REST_A]: ORIGIN[REST_A] })
    await service.initialize()
    await expectCopiedLinkEventually(service, ORIGIN[REST_A])
    expect(fetchStub.discoveryCalls()).toEqual([REST_A])
  })

  it('E3: save', async () => {
    const { service } = await harnessFor()
    stubProfileOriginFetch({ [REST_C]: ORIGIN[REST_C] })
    await service.saveRuntimeConfig({
      externalRestApiBaseUrl: REST_C,
      rpcProxyBaseUrl: 'https://rpc-c.example.test',
      appName: 'Charlie',
    })
    await expectCopiedLinkEventually(service, ORIGIN[REST_C])
  })

  it('E4: select', async () => {
    const { harness, service } = await harnessFor()
    stubProfileOriginFetch({ [REST_B]: ORIGIN[REST_B] })
    await service.selectRuntimeConfig(harness.optionB.id)
    await expectCopiedLinkEventually(service, ORIGIN[REST_B])
  })

  it('E6: delete of the active profile refreshes the one that takes over', async () => {
    const { harness, service } = await harnessFor()
    const fetchStub = stubProfileOriginFetch({ [REST_A]: ORIGIN[REST_A], [REST_B]: ORIGIN[REST_B] })
    await service.selectRuntimeConfig(harness.optionB.id)
    await vi.waitFor(() => expect(fetchStub.discoveryCalls()).toEqual([REST_B]))
    await service.deleteRuntimeConfig(harness.optionB.id)
    expect(harness.runtimeConfig.config.externalRestApiBaseUrl).toBe(REST_A)
    await expectCopiedLinkEventually(service, ORIGIN[REST_A])
  })

  it('E7: password login', async () => {
    const { service } = await harnessFor()
    useLogin(service)
    stubProfileOriginFetch({ [REST_A]: ORIGIN[REST_A] })
    await service.passwordLogin(USER.email, 'synthetic-password')
    expect(service.sessionToken).toBe('synthetic-login-session')
    await expectCopiedLinkEventually(service, ORIGIN[REST_A])
  })

  it('E8: Google login', async () => {
    const { service } = await harnessFor()
    useLogin(service)
    stubProfileOriginFetch({ [REST_A]: ORIGIN[REST_A] })
    await service.googleLogin('synthetic-google-token')
    expect(service.sessionToken).toBe('synthetic-login-session')
    await expectCopiedLinkEventually(service, ORIGIN[REST_A])
  })

  it('E9: desktop setup', async () => {
    const { harness, service } = await harnessFor()
    service.memberRegistrationServiceClient = {
      completeDesktopSetup: vi.fn().mockResolvedValue({
        valid: true,
        email: USER.email,
        externalRestApiBaseUrl: REST_D,
        rpcProxyBaseUrl: '',
        appName: 'Delta',
      }),
    }
    const fetchStub = stubProfileOriginFetch({ [REST_D]: ORIGIN[REST_D] })
    await service.completeDesktopSetup(USER.email, 'synthetic-setup-token')
    expect(harness.runtimeConfig.config.externalRestApiBaseUrl).toBe(REST_D)
    await expectCopiedLinkEventually(service, ORIGIN[REST_D])
    expect(fetchStub.discoveryCalls()).toEqual([REST_D])
    expect(await copiedGfsLink(service)).not.toContain(new URL(LEGACY_DISCOVERY_ORIGIN).host)
  })

  it('a failed login does not refresh', async () => {
    const { service } = await harnessFor()
    service.authClient.passwordLogin = vi.fn().mockRejectedValue(new Error('synthetic 401'))
    const fetchStub = stubProfileOriginFetch({ [REST_A]: ORIGIN[REST_A] })
    await expect(service.passwordLogin(USER.email, 'synthetic-password')).rejects.toThrow(
      'synthetic 401'
    )
    await new Promise(resolve => setImmediate(resolve))
    expect(service.authClient.passwordLogin).toHaveBeenCalledTimes(1)
    expect(fetchStub.discoveryCalls()).toEqual([])
  })
})

describe('a refused origin drops the stored one (ESC-5g)', () => {
  it('ESC-5g: after a refused answer the copied link goes back to what it was before any refresh', async () => {
    const { service } = await harnessFor()
    stubProfileOriginFetch({})
    const linkBeforeAnyRefresh = await copiedGfsLink(service)
    service.sessionToken = null
    service.me = null

    const fetchStub = stubProfileOriginFetch({ [REST_A]: ORIGIN[REST_A] })
    await service.initialize()
    await expectCopiedLinkEventually(service, ORIGIN[REST_A])
    expect(linkBeforeAnyRefresh).not.toBe(gfsLink(ORIGIN[REST_A]))

    fetchStub.answers[REST_A] = 'http://portal.alpha.example.test'
    useLogin(service)
    await service.passwordLogin(USER.email, 'synthetic-password')
    await vi.waitFor(() => expect(fetchStub.discoveryCalls()).toEqual([REST_A, REST_A]))
    await vi.waitFor(async () => expect(await copiedGfsLink(service)).toBe(linkBeforeAnyRefresh), {
      timeout: 2_000,
      interval: 10,
    })
  })
})

describe('startup when the environments cannot be listed', () => {
  it('warns, skips retain and still refreshes the active REST', async () => {
    const { harness, service } = await harnessFor()
    stubProfileOriginFetch({ [REST_A]: ORIGIN[REST_A] })
    vi.spyOn(harness.runtimeConfig, 'getKnownDesktopRestEndpoints').mockImplementation(() => {
      throw new Error('synthetic bug')
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined)

    await service.initialize()

    const listing = '[profile-origin] could not list known environments'
    expect(warn).toHaveBeenCalledWith(listing, { reason: 'Error' })
    expect(debug).not.toHaveBeenCalledWith(listing, expect.anything())
    await expectCopiedLinkEventually(service, ORIGIN[REST_A])
  })
})

describe('the refresh never holds startup or login (ESC-6)', () => {
  it('ESC-6: restore finishes while the refresh never answers', async () => {
    const { service } = await harnessFor()
    const fetchStub = stubProfileOriginFetch({ [REST_A]: 'hang' })

    await expect(withGuard(service.initialize(), 'startup')).resolves.toMatchObject({
      authenticated: false,
    })
    expect(fetchStub.discoveryCalls()).toEqual([REST_A])
  })

  it('ESC-6: login finishes while the refresh never answers', async () => {
    const { service } = await harnessFor()
    useLogin(service)
    const fetchStub = stubProfileOriginFetch({ [REST_A]: 'hang' })

    await expect(
      withGuard(service.passwordLogin(USER.email, 'synthetic-password'), 'login')
    ).resolves.toMatchObject({ authenticated: true })
    expect(fetchStub.discoveryCalls()).toEqual([REST_A])
  })
})

describe('the refresh never touches the runtime profiles (ESC-7, ESC-2)', () => {
  function snapshotProfiles(harness: Harness): Record<string, string> {
    const dir = harness.runtimeConfig.runtimeConfigDirectoryPath()
    return Object.fromEntries(
      fs
        .readdirSync(dir)
        .filter(name => !name.startsWith('profile-origins.json'))
        .sort()
        .map(name => [name, fs.readFileSync(path.join(dir, name), 'utf8')])
    )
  }

  it('ESC-7: profile files, the index and the env key are byte-identical after refreshes', async () => {
    const { harness, service } = await harnessFor()
    const before = snapshotProfiles(harness)
    const envKeyBefore = harness.runtimeConfig.getActiveEnvKey()
    const fetchStub = stubProfileOriginFetch({ [REST_A]: ORIGIN[REST_A], [REST_B]: ORIGIN[REST_B] })
    const discovery = await import('../profileOriginDiscovery.js')
    const client = service.authClient as never

    await discovery.refreshProfileOrigin(REST_A, { client })
    await discovery.refreshProfileOrigin(REST_B, { client })
    fetchStub.answers[REST_A] = null
    await discovery.refreshProfileOrigin(REST_A, { client })
    fetchStub.answers[REST_B] = 'absent'
    await discovery.refreshProfileOrigin(REST_B, { client })

    expect(fetchStub.discoveryCalls()).toHaveLength(4)
    expect(
      fs.existsSync(
        path.join(harness.runtimeConfig.runtimeConfigDirectoryPath(), 'profile-origins.json')
      )
    ).toBe(true)
    expect(snapshotProfiles(harness)).toEqual(before)
    expect(harness.runtimeConfig.getActiveEnvKey()).toBe(envKeyBefore)
  })

  it('ESC-2: editing the profile while its refresh is in flight keeps the edit', async () => {
    const { harness, service } = await harnessFor()
    let answer!: (response: Response) => void
    const pending = new Promise<Response>(resolve => {
      answer = resolve
    })
    const fetchStub = stubProfileOriginFetch({ [REST_A]: () => pending })
    const edit = (appName: string) =>
      service.saveRuntimeConfig({
        externalRestApiBaseUrl: REST_A,
        rpcProxyBaseUrl: 'https://rpc-a.example.test',
        appName,
      })

    await edit('Alpha renamed')
    expect(fetchStub.discoveryCalls()).toEqual([REST_A])
    await edit('Alpha renamed twice')
    answer(jsonResponse(desktopEnvironmentBody(REST_A, ORIGIN[REST_A])))
    await expectCopiedLinkEventually(service, ORIGIN[REST_A])

    const active = harness.runtimeConfig
      .getDesktopRuntimeConfigState()
      .options.find(option => option.externalRestApiBaseUrl === REST_A)!
    expect(JSON.parse(fs.readFileSync(active.configPath!, 'utf8'))).toEqual({
      externalRestApiBaseUrl: REST_A,
      rpcProxyBaseUrl: 'https://rpc-a.example.test',
      appName: 'Alpha renamed twice',
    })
  })
})

describe('onboarding and unusable RESTs (ESC-10, ESC-13)', () => {
  it('ESC-10: while unconfigured, setup uses the activation and no refresh is sent', async () => {
    const { harness, service } = await harnessFor()
    await harness.runtimeConfig.clearDesktopRuntimeConfigSelection()
    expect(harness.runtimeConfig.isDesktopRuntimeConfigured()).toBe(false)
    const defaultRest = harness.runtimeConfig.config.externalRestApiBaseUrl
    const store = await import('../profileOriginStore.js')
    store.setProfileOrigin(store.profileOriginRestKey(defaultRest)!, 'http://localhost:4901')
    const fetchStub = stubProfileOriginFetch({ [defaultRest]: 'http://localhost:4902' })
    service.memberRegistrationServiceClient = {
      getInvitationProfile: vi.fn().mockResolvedValue({
        email: USER.email,
        appName: 'Invited',
        profileUiBaseUrl: 'https://portal.invited.example.test',
      }),
    }

    await service.initialize()
    const setup = await service.startDesktopSetup(USER.email)
    const forgot = await service.openForgotPassword('')

    expect(setup.profileUiUrl).toBe(
      'https://portal.invited.example.test/desktop-setup?email=user%40example.test'
    )
    expect(forgot.profileUiUrl).toBe(
      `${harness.runtimeConfig.config.desktopProfileUiBaseUrl}/forgot-password`
    )
    expect(forgot.profileUiUrl).not.toContain('localhost:4901')
    expect(fetchStub.discoveryCalls()).toEqual([])
  })

  it('ESC-13: an active REST with credentials falls back and startup is not held', async () => {
    const { harness } = await harnessFor()
    for (const option of harness.runtimeConfig.getDesktopRuntimeConfigState().options) {
      if (option.source === 'file') {
        await harness.runtimeConfig.deleteDesktopRuntimeConfigOption(option.id)
      }
    }
    process.env.EXTERNAL_REST_API_BASE_URL =
      'https://synthetic-user:synthetic-pass@api.cred.example.test'
    process.env.RPC_PROXY_BASE_URL = 'https://rpc.cred.example.test'
    try {
      vi.resetModules()
      const [{ AppService }, runtimeConfig] = await Promise.all([
        import('../appService.js'),
        import('../config.js'),
      ])
      const service = new AppService({
        tokenStore: {
          getSessionToken: vi.fn().mockResolvedValue(null),
          clearSessionToken: vi.fn().mockResolvedValue(undefined),
          setSessionToken: vi.fn().mockResolvedValue(undefined),
        } as never,
      })
      const fetchStub = stubProfileOriginFetch({})
      expect(runtimeConfig.isDesktopRuntimeConfigured()).toBe(true)
      expect(runtimeConfig.config.externalRestApiBaseUrl).toContain('synthetic-user')

      await expect(service.openForgotPassword('')).resolves.toEqual({
        profileUiUrl: 'https://profile.cred.example.test/forgot-password',
      })
      // The saved-session restore already refuses a REST with credentials on its own, when it
      // captures the auth environment binding; what matters here is that startup settles and the
      // origin refresh neither throws into it nor sends a request.
      const startup = service.initialize().then(
        () => 'resolved',
        (error: Error) => error.message
      )
      await expect(withGuard(startup, 'startup')).resolves.toBe(
        'Desktop environment URLs must use http(s) without credentials'
      )
      expect(fetchStub.discoveryCalls()).toEqual([])
    } finally {
      delete process.env.RPC_PROXY_BASE_URL
    }
  })
})

describe('retain only runs when every saved profile was read (K7, R-16b)', () => {
  type RuntimeConfigModule = Harness['runtimeConfig']

  /** A new process on the same userData: config, store and AppService are imported again. */
  async function restart(): Promise<{ service: Service; runtimeConfig: RuntimeConfigModule }> {
    vi.resetModules()
    const [{ AppService }, runtimeConfig] = await Promise.all([
      import('../appService.js'),
      import('../config.js'),
    ])
    const service = new AppService({
      tokenStore: {
        getSessionToken: vi.fn().mockResolvedValue(null),
        clearSessionToken: vi.fn().mockResolvedValue(undefined),
        setSessionToken: vi.fn().mockResolvedValue(undefined),
      } as never,
    }) as unknown as Service
    service.suspendDesktopGfsUploadsForAuthBoundary = vi.fn().mockResolvedValue(undefined)
    service.stopAllStreams = vi.fn()
    return { service, runtimeConfig: runtimeConfig as RuntimeConfigModule }
  }

  function optionFor(runtimeConfig: RuntimeConfigModule, rest: string) {
    const option = runtimeConfig
      .getDesktopRuntimeConfigState()
      .options.find(candidate => candidate.externalRestApiBaseUrl === rest)
    if (!option?.configPath) throw new Error(`no saved profile for ${rest}`)
    return option as typeof option & { configPath: string }
  }

  /** Stores B's origin through a real refresh, then goes back to A. */
  async function storeOriginOfB(harness: Harness, service: Service): Promise<void> {
    const fetchStub = stubProfileOriginFetch({ [REST_B]: ORIGIN[REST_B] })
    await service.selectRuntimeConfig(harness.optionB.id)
    await expectCopiedLinkEventually(service, ORIGIN[REST_B])
    fetchStub.answers[REST_B] = 'hang'
    await service.selectRuntimeConfig(harness.optionA.id)
  }

  /** Settles a fire-and-forget refresh that the stub answers with a 404. */
  async function settle(): Promise<void> {
    await new Promise(resolve => setImmediate(resolve))
  }

  /** After the profiles are readable again, B's link must still use the origin B published. */
  async function expectOriginOfBStillServes(): Promise<void> {
    const { service, runtimeConfig } = await restart()
    // The server does not answer, so only what is on disk can produce B's origin.
    stubProfileOriginFetch({})
    await service.selectRuntimeConfig(optionFor(runtimeConfig, REST_B).id)
    expect(await copiedGfsLink(service)).toBe(gfsLink(ORIGIN[REST_B]))
  }

  it.each([
    ['a saved profile', 'profile'],
    ['index.json', 'index'],
  ] as const)('E1: with %s unreadable, startup keeps the other REST origin', async (_, broken) => {
    const { harness, service } = await harnessFor()
    await storeOriginOfB(harness, service)
    const target =
      broken === 'profile'
        ? optionFor(harness.runtimeConfig, REST_B).configPath
        : path.join(harness.runtimeConfig.runtimeConfigDirectoryPath(), 'index.json')
    const original = fs.readFileSync(target, 'utf8')
    fs.writeFileSync(target, '{ not json')

    const unreadable = await restart()
    stubProfileOriginFetch({})
    await unreadable.service.initialize()
    await settle()

    fs.writeFileSync(target, original)
    await expectOriginOfBStillServes()
  })

  it('E6: deleting a profile while another is unreadable keeps that REST origin', async () => {
    const { harness, service } = await harnessFor()
    await storeOriginOfB(harness, service)
    await harness.runtimeConfig.saveDesktopRuntimeConfig({
      externalRestApiBaseUrl: REST_C,
      rpcProxyBaseUrl: 'https://rpc-c.example.test',
      appName: 'Charlie',
    })
    const profileB = optionFor(harness.runtimeConfig, REST_B).configPath
    const original = fs.readFileSync(profileB, 'utf8')
    fs.writeFileSync(profileB, '{ not json')

    const unreadable = await restart()
    stubProfileOriginFetch({})
    await unreadable.service.deleteRuntimeConfig(optionFor(unreadable.runtimeConfig, REST_C).id)
    await settle()

    // Deleting rewrites index.json from the profiles read this session, so B is no longer listed.
    // The origin is keyed by REST: adding B again, with its server silent, must find it.
    fs.writeFileSync(profileB, original)
    const { service: restarted, runtimeConfig } = await restart()
    stubProfileOriginFetch({})
    await restarted.saveRuntimeConfig({
      externalRestApiBaseUrl: REST_B,
      rpcProxyBaseUrl: 'https://rpc-b.example.test',
      appName: 'Environment B',
    })
    await settle()
    expect(runtimeConfig.config.externalRestApiBaseUrl).toBe(REST_B)
    expect(await copiedGfsLink(restarted)).toBe(gfsLink(ORIGIN[REST_B]))
  })

  it('E6: with every profile read, deleting a profile drops its origin', async () => {
    const { harness, service } = await harnessFor()
    await storeOriginOfB(harness, service)
    stubProfileOriginFetch({})
    await service.deleteRuntimeConfig(harness.optionB.id)
    await settle()

    // B comes back as a new environment whose server does not answer: nothing on disk may
    // still name an origin for it.
    const { service: restarted, runtimeConfig } = await restart()
    stubProfileOriginFetch({})
    await restarted.saveRuntimeConfig({
      externalRestApiBaseUrl: REST_B,
      rpcProxyBaseUrl: 'https://rpc-b.example.test',
      appName: 'Environment B',
    })
    await settle()
    expect(runtimeConfig.config.externalRestApiBaseUrl).toBe(REST_B)
    expect(await copiedGfsLink(restarted)).toBe(
      gfsLink(runtimeConfig.config.desktopProfileUiBaseUrl)
    )
  })

  it('E1: with every profile read, startup drops the origin of a REST no profile uses', async () => {
    const { service } = await harnessFor()
    stubProfileOriginFetch({ [REST_D]: ORIGIN[REST_D] })
    const discovery = await import('../profileOriginDiscovery.js')
    await discovery.refreshProfileOrigin(REST_D, { client: service.authClient as never })

    const started = await restart()
    stubProfileOriginFetch({})
    await started.service.initialize()
    await settle()

    const { service: restarted, runtimeConfig } = await restart()
    stubProfileOriginFetch({})
    await restarted.saveRuntimeConfig({
      externalRestApiBaseUrl: REST_D,
      rpcProxyBaseUrl: 'https://rpc-d.example.test',
      appName: 'Delta',
    })
    await settle()
    expect(runtimeConfig.config.externalRestApiBaseUrl).toBe(REST_D)
    expect(await copiedGfsLink(restarted)).toBe(
      gfsLink(runtimeConfig.config.desktopProfileUiBaseUrl)
    )
  })
})
