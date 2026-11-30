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

async function producerEnvironment(
  rest: string,
  profileOrigin: string
): Promise<{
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
    desktopProfileUiBaseUrl: validate(profileOrigin, rest),
    desktopRpcProxyBaseUrl: 'https://rpc-filled.example.test',
    desktopAppName: 'Producer fixture',
  }
  new Function('router', 'config', route)(router, config)
  if (!response || response.profileUiBaseUrl !== profileOrigin) {
    throw new Error('pinned External REST producer omitted the fixture origin')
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

it('keeps a held link action through verified same-record RPC enrichment', async () => {
  const harness = await createNativeCommitTestHarness()
  const producer = await producerEnvironment(harness.restA, 'https://profile.example.test')
  const { profileUiBaseUrl: origin, rpcProxyBaseUrl: rpc } = producer
  const profile = harness.runtimeConfig
    .getDesktopRuntimeConfigState()
    .options.find(option => option.id === harness.optionA.id)
  if (!profile) throw new Error('selected producer-backed profile is unavailable')
  await harness.runtimeConfig.saveDesktopRuntimeConfig({
    externalRestApiBaseUrl: harness.restA,
    rpcProxyBaseUrl: '',
    appName: profile.appName,
  })

  const app = harness.service as unknown as {
    openForgotPassword(email: string): Promise<{ profileUiUrl: string }>
    getDependenciesHealth(): Promise<unknown>
    authClient: Record<string, ReturnType<typeof vi.fn>>
  }
  const { shell } = await import('electron')
  const started = deferred<void>()
  const held = deferred<{
    externalRestApiBaseUrl: string
    responseUrl: string
    profileUiBaseUrl: string
  }>()
  const discovery = vi.fn(() => {
    started.resolve()
    return held.promise
  })
  const ordinary = vi.fn().mockResolvedValue(producer)
  app.authClient = {
    getDesktopEnvironmentForEndpoint: discovery,
    getDesktopEnvironment: ordinary,
    health: vi.fn().mockResolvedValue({ status: 'ok' }),
  }

  const action = app.openForgotPassword('user@example.test')
  await started.promise
  await app.getDependenciesHealth()
  expect(ordinary).toHaveBeenCalledOnce()
  expect(harness.runtimeConfig.captureProfileOriginBinding().rpcBaseUrl).toBe(rpc)

  held.resolve(producer)
  await expect(action).resolves.toEqual({
    profileUiUrl: `${origin}/forgot-password?email=user%40example.test`,
  })
  const saved = JSON.parse(await fs.readFile(harness.optionA.configPath!, 'utf8')) as {
    profileUiBaseUrl?: string
  }
  expect(saved.profileUiBaseUrl).toBe(origin)
  expect(harness.runtimeConfig.captureProfileOriginBinding().profileUiBaseUrl).toBe(origin)
  expect(shell.openExternal).toHaveBeenCalledWith(
    `${origin}/forgot-password?email=user%40example.test`
  )
  expect(discovery).toHaveBeenCalledOnce()
})
