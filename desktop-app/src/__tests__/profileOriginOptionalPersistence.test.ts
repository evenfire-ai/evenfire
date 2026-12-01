import { afterEach, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import { isIP } from 'node:net'
import ts from 'typescript'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
  deferred,
} from '../../testSupport/appService.nativeCommitTestHarness.js'

afterEach(async () => {
  vi.restoreAllMocks()
  await cleanupNativeCommitTestHarness()
})

async function producerEnvironment(rest: string): Promise<{
  appName: string
  externalRestApiBaseUrl: string
  rpcProxyBaseUrl: string
  profileUiBaseUrl: string
  responseUrl: string
}> {
  const source = await fs.readFile('../external-rest-api/src/config.ts', 'utf8')
  const slice = source.slice(
    source.indexOf('function isLoopbackHostname'),
    source.indexOf('function positiveIntegerFromEnv')
  )
  const javascript = ts.transpileModule(slice.replace('export function', 'function'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText
  const validate = new Function('isIP', javascript + '\nreturn optionalDesktopProfileUiBaseUrl')(
    isIP
  ) as (profileUi: string | undefined, restBaseUrl: string) => string | undefined
  const routeSource = await fs.readFile('../external-rest-api/src/routes/desktop.ts', 'utf8')
  const route = routeSource
    .slice(
      routeSource.indexOf("router.get('/desktop/environment'"),
      routeSource.indexOf("router.get('/desktop/release'")
    )
    .trim()
  let response: Record<string, unknown> | undefined
  const router = {
    get(_path: string, handler: (request: unknown, response: unknown) => void) {
      handler(
        {},
        {
          status: () => ({
            json: (value: unknown) => {
              response = JSON.parse(JSON.stringify(value))
            },
          }),
        }
      )
    },
  }
  const config = {
    publicBaseUrl: rest,
    desktopProfileUiBaseUrl: validate('https://profile-candidate.example.test', rest),
    desktopRpcProxyBaseUrl: 'https://rpc-a.example.test',
    desktopAppName: 'Producer fixture',
  }
  new Function('router', 'config', route)(router, config)
  if (!response || response.profileUiBaseUrl !== config.desktopProfileUiBaseUrl) {
    throw new Error('External REST fixture did not produce the configured Profile UI origin')
  }
  return {
    ...(response as {
      appName: string
      externalRestApiBaseUrl: string
      rpcProxyBaseUrl: string
      profileUiBaseUrl: string
    }),
    responseUrl: `${rest}/api/v1/desktop/environment`,
  }
}

it.each([
  'unreadable saved profile',
  'malformed saved profile',
  'disk binding mismatch',
  'failed profile write',
] as const)(
  'uses the caller fallback without caching discovery when persistence hits a %s',
  async failure => {
    const fallback = 'https://fallback.other.example.test'
    const harness = await createNativeCommitTestHarness({ profileUiBaseUrl: fallback })
    const option = harness.optionA
    if (!option.configPath) throw new Error('selected indexed profile file is unavailable')
    const producer = await producerEnvironment(harness.restA)
    const app = harness.service as unknown as {
      openForgotPassword(email: string): Promise<{ profileUiUrl: string }>
      authClient: Record<string, ReturnType<typeof vi.fn>>
    }
    const { shell } = await import('electron')
    const started = deferred<void>()
    const held = deferred<typeof producer>()
    const discovery = vi.fn(() => {
      started.resolve()
      return held.promise
    })
    app.authClient = {
      getDesktopEnvironmentForEndpoint: discovery,
      getDesktopEnvironment: vi.fn().mockResolvedValue(producer),
      health: vi.fn().mockResolvedValue({ status: 'ok' }),
    }

    const action = app.openForgotPassword('user@example.test')
    await started.promise
    if (failure === 'malformed saved profile') {
      await fs.writeFile(option.configPath, '{')
    } else if (failure === 'disk binding mismatch') {
      const stored = JSON.parse(await fs.readFile(option.configPath, 'utf8')) as Record<
        string,
        unknown
      >
      await fs.writeFile(
        option.configPath,
        JSON.stringify({
          ...stored,
          externalRestApiBaseUrl: 'https://other-rest.example.test',
        })
      )
    }
    const bytesBeforeResolution = await fs.readFile(option.configPath, 'utf8')
    if (failure === 'unreadable saved profile') {
      const readFile = vi.spyOn(fs, 'readFile')
      readFile.mockImplementation((...args: Parameters<typeof fs.readFile>) => {
        if (String(args[0]) === option.configPath)
          return Promise.reject(new Error('disk unavailable')) as never
        return readFile.wrappedMethod(...args)
      })
    } else if (failure === 'failed profile write') {
      vi.spyOn(fs, 'writeFile').mockRejectedValue(new Error('disk unavailable'))
    }
    held.resolve(producer)

    await expect(action).resolves.toEqual({
      profileUiUrl: `${fallback}/forgot-password?email=user%40example.test`,
    })
    vi.restoreAllMocks()
    expect(await fs.readFile(option.configPath, 'utf8')).toBe(bytesBeforeResolution)
    expect(harness.runtimeConfig.captureProfileOriginBinding()).not.toHaveProperty(
      'profileUiBaseUrl'
    )
    expect(shell.openExternal).toHaveBeenCalledWith(
      `${fallback}/forgot-password?email=user%40example.test`
    )
    expect(discovery).toHaveBeenCalledOnce()
  }
)

it('uses producer discovery before a paired fallback and keeps the first saved origin', async () => {
  const rest = 'https://api-a.example.test'
  const fallback = 'https://paired-fallback.example.test'
  const harness = await createNativeCommitTestHarness({
    configuredRest: rest,
    profileUiBaseUrl: fallback,
  })
  const producer = await producerEnvironment(rest)
  const app = harness.service as unknown as {
    openForgotPassword(email: string): Promise<{ profileUiUrl: string }>
    authClient: Record<string, ReturnType<typeof vi.fn>>
  }
  const discovery = vi.fn().mockResolvedValue(producer)
  app.authClient = { getDesktopEnvironmentForEndpoint: discovery }
  const expectedUrl = `${producer.profileUiBaseUrl}/forgot-password?email=user%40example.test`
  const { shell } = await import('electron')

  await expect(app.openForgotPassword('user@example.test')).resolves.toEqual({
    profileUiUrl: expectedUrl,
  })
  expect(discovery).toHaveBeenCalledExactlyOnceWith(rest, undefined, 10_000)
  expect(harness.runtimeConfig.captureProfileOriginBinding().profileUiBaseUrl).toBe(
    producer.profileUiBaseUrl
  )

  await expect(app.openForgotPassword('user@example.test')).resolves.toEqual({
    profileUiUrl: expectedUrl,
  })
  expect(discovery).toHaveBeenCalledOnce()
  expect(shell.openExternal).toHaveBeenLastCalledWith(expectedUrl)
})
