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
  const candidate = 'https://profile-candidate.example.test'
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
    desktopProfileUiBaseUrl: validate(candidate, rest),
    desktopRpcProxyBaseUrl: 'https://rpc-a.example.test',
    desktopAppName: 'Producer fixture',
  }
  new Function('router', 'config', route)(router, config)
  if (!response || response.profileUiBaseUrl !== candidate) {
    throw new Error('pinned External REST producer omitted the selected-origin fixture')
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
  [
    'valid disk winner',
    'https://profile-winner.example.test',
    'https://profile-winner.example.test',
  ],
  ['invalid disk marker', 'https://profile-invalid.example.test/path', null],
] as const)(
  'honors the %s when selected-origin discovery completes',
  async (_name, diskOrigin, expectedOrigin) => {
    const harness = await createNativeCommitTestHarness(
      expectedOrigin === null ? { profileUiBaseUrl: 'https://fallback.other.example.test' } : {}
    )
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
    const stored = JSON.parse(await fs.readFile(option.configPath, 'utf8')) as Record<
      string,
      unknown
    >
    await fs.writeFile(
      option.configPath,
      JSON.stringify({ ...stored, profileUiBaseUrl: diskOrigin })
    )
    const winnerBytes = await fs.readFile(option.configPath, 'utf8')

    held.resolve(producer)
    if (expectedOrigin === null) {
      await expect(action).rejects.toThrow('Invalid Profile UI origin')
      expect(harness.runtimeConfig.captureProfileOriginBinding()).toMatchObject({
        profileUiBaseUrl: null,
      })
      expect(shell.openExternal).not.toHaveBeenCalled()
    } else {
      await expect(action).resolves.toEqual({
        profileUiUrl: `${expectedOrigin}/forgot-password?email=user%40example.test`,
      })
      expect(harness.runtimeConfig.captureProfileOriginBinding()).toMatchObject({
        profileUiBaseUrl: expectedOrigin,
      })
      expect(shell.openExternal).toHaveBeenCalledWith(
        `${expectedOrigin}/forgot-password?email=user%40example.test`
      )
    }
    expect(await fs.readFile(option.configPath, 'utf8')).toBe(winnerBytes)
    expect(discovery).toHaveBeenCalledOnce()
  }
)
