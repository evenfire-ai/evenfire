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
  overrides: Record<string, unknown> = {},
  profileUi = 'https://profile-candidate.example.test'
) {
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
  const rpcProxyBaseUrl = 'https://rpc-discovered.example.test'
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
    desktopProfileUiBaseUrl: validate(profileUi, rest),
    desktopRpcProxyBaseUrl: rpcProxyBaseUrl,
    desktopAppName: 'Producer fixture',
  }
  new Function('router', 'config', route)(router, config)
  if (!response || response.profileUiBaseUrl !== config.desktopProfileUiBaseUrl) {
    throw new Error('External REST fixture did not produce the configured Profile UI origin')
  }
  return {
    ...response,
    responseUrl: `${rest}/api/v1/desktop/environment`,
    ...overrides,
  }
}

it('uses URL-only discovery after a public save with configured RPC', async () => {
  const harness = await createNativeCommitTestHarness()
  const response = await producerEnvironment(harness.restA, {
    rpcProxyBaseUrl: 'invalid RPC ignored by URL-only discovery',
    appName: '',
  })
  const app = harness.service as unknown as {
    saveRuntimeConfig(value: {
      externalRestApiBaseUrl: string
      rpcProxyBaseUrl: string
      appName: string
    }): Promise<unknown>
    authClient: Record<string, ReturnType<typeof vi.fn>>
  }
  const discovery = vi.fn().mockResolvedValue(response)
  const actionLookup = vi.fn()
  app.authClient = {
    getDesktopEnvironment: discovery,
    getDesktopEnvironmentForEndpoint: actionLookup,
  }

  await app.saveRuntimeConfig({
    externalRestApiBaseUrl: harness.restA,
    rpcProxyBaseUrl: 'https://rpc-a.example.test',
    appName: 'Saved name',
  })

  expect(discovery).toHaveBeenCalledOnce()
  expect(discovery).toHaveBeenCalledWith(harness.restA, 10_000)
  expect(actionLookup).not.toHaveBeenCalled()
  expect(harness.runtimeConfig.config).toMatchObject({
    rpcProxyBaseUrl: 'https://rpc-a.example.test',
    appName: 'Saved name',
  })
  expect(harness.runtimeConfig.captureProfileOriginBinding().profileUiBaseUrl).toBe(
    'https://profile-candidate.example.test'
  )
})

it('carries optional origin on the required RPC discovery for a blank configured RPC', async () => {
  const harness = await createNativeCommitTestHarness()
  await harness.runtimeConfig.saveDesktopRuntimeConfig({
    externalRestApiBaseUrl: harness.restA,
    rpcProxyBaseUrl: '',
    appName: 'Before enrichment',
  })
  const response = await producerEnvironment(harness.restA)
  const app = harness.service as unknown as {
    saveRuntimeConfig(value: {
      externalRestApiBaseUrl: string
      rpcProxyBaseUrl: string
      appName: string
    }): Promise<unknown>
    authClient: Record<string, ReturnType<typeof vi.fn>>
    effectiveRuntimeRpcEndpoint: unknown
  }
  const discovery = vi.fn().mockResolvedValue(response)
  app.authClient = { getDesktopEnvironment: discovery }

  await app.saveRuntimeConfig({
    externalRestApiBaseUrl: harness.restA,
    rpcProxyBaseUrl: '',
    appName: 'Saved name',
  })

  expect(discovery).toHaveBeenCalledOnce()
  expect(harness.runtimeConfig.config).toMatchObject({
    rpcProxyBaseUrl: 'https://rpc-discovered.example.test',
    appName: 'Producer fixture',
  })
  expect(harness.runtimeConfig.captureProfileOriginBinding().profileUiBaseUrl).toBe(
    'https://profile-candidate.example.test'
  )
})

it('uses one ordinary discovery for setup and persists its optional origin', async () => {
  const harness = await createNativeCommitTestHarness()
  const response = await producerEnvironment(harness.restA)
  const app = harness.service as unknown as {
    completeDesktopSetup(email: string, token: string): Promise<unknown>
    memberRegistrationServiceClient: Record<string, ReturnType<typeof vi.fn>>
    authClient: Record<string, ReturnType<typeof vi.fn>>
  }
  const discovery = vi.fn().mockResolvedValue(response)
  const actionLookup = vi.fn()
  app.memberRegistrationServiceClient = {
    completeDesktopSetup: vi.fn().mockResolvedValue({
      email: 'user@example.test',
      valid: true,
      externalRestApiBaseUrl: harness.restA,
      rpcProxyBaseUrl: '',
      appName: 'Setup name',
    }),
  }
  app.authClient = {
    getDesktopEnvironment: discovery,
    getDesktopEnvironmentForEndpoint: actionLookup,
  }

  await app.completeDesktopSetup('user@example.test', 'synthetic-setup-token')

  expect(discovery).toHaveBeenCalledOnce()
  expect(discovery).toHaveBeenCalledWith(harness.restA)
  expect(actionLookup).not.toHaveBeenCalled()
  expect(harness.runtimeConfig.config).toMatchObject({
    rpcProxyBaseUrl: 'https://rpc-discovered.example.test',
    appName: 'Producer fixture',
  })
  expect(harness.runtimeConfig.captureProfileOriginBinding().profileUiBaseUrl).toBe(
    'https://profile-candidate.example.test'
  )
})

it('coalesces concurrent URL-only saves with the same selected binding', async () => {
  const harness = await createNativeCommitTestHarness()
  const started = deferred<void>()
  const held = deferred<Awaited<ReturnType<typeof producerEnvironment>>>()
  const app = harness.service as unknown as {
    saveRuntimeConfig(value: {
      externalRestApiBaseUrl: string
      rpcProxyBaseUrl: string
      appName: string
    }): Promise<unknown>
    authClient: Record<string, ReturnType<typeof vi.fn>>
  }
  const response = await producerEnvironment(harness.restA)
  const discovery = vi.fn(() => {
    started.resolve()
    return held.promise
  })
  app.authClient = { getDesktopEnvironment: discovery }
  const save = () =>
    app.saveRuntimeConfig({
      externalRestApiBaseUrl: harness.restA,
      rpcProxyBaseUrl: 'https://rpc-a.example.test',
      appName: 'Environment A',
    })
  const first = save()
  await Promise.race([
    started.promise,
    first.then(() => {
      throw new Error('missing first URL-only request')
    }),
  ])
  const second = save()
  await Promise.resolve()
  expect(discovery).toHaveBeenCalledOnce()
  held.resolve(response)
  await Promise.all([first, second])
  expect(harness.runtimeConfig.captureProfileOriginBinding().profileUiBaseUrl).toBe(
    'https://profile-candidate.example.test'
  )
})

it('keeps URL-only requests separate when configured RPC paths differ', async () => {
  const harness = await createNativeCommitTestHarness()
  const firstStarted = deferred<void>()
  const secondStarted = deferred<void>()
  const firstResponse = deferred<Awaited<ReturnType<typeof producerEnvironment>>>()
  const secondResponse = deferred<Awaited<ReturnType<typeof producerEnvironment>>>()
  const app = harness.service as unknown as {
    saveRuntimeConfig(value: {
      externalRestApiBaseUrl: string
      rpcProxyBaseUrl: string
      appName: string
    }): Promise<unknown>
    authClient: Record<string, ReturnType<typeof vi.fn>>
  }
  const discovery = vi
    .fn()
    .mockImplementationOnce(() => {
      firstStarted.resolve()
      return firstResponse.promise
    })
    .mockImplementationOnce(() => {
      secondStarted.resolve()
      return secondResponse.promise
    })
  app.authClient = { getDesktopEnvironment: discovery }
  const first = app.saveRuntimeConfig({
    externalRestApiBaseUrl: harness.restA,
    rpcProxyBaseUrl: 'https://rpc-a.example.test/first',
    appName: 'Environment A',
  })
  await Promise.race([
    firstStarted.promise,
    first.then(() => {
      throw new Error('missing first URL-only request')
    }),
  ])
  const second = app.saveRuntimeConfig({
    externalRestApiBaseUrl: harness.restA,
    rpcProxyBaseUrl: 'https://rpc-a.example.test/second',
    appName: 'Environment A',
  })
  await Promise.race([
    secondStarted.promise,
    second.then(() => {
      throw new Error('missing incompatible second URL-only request')
    }),
  ])
  expect(discovery).toHaveBeenCalledTimes(2)
  secondResponse.resolve(
    await producerEnvironment(harness.restA, {}, 'https://profile-second.example.test')
  )
  await second
  firstResponse.resolve(
    await producerEnvironment(harness.restA, {}, 'https://profile-first.example.test')
  )
  await first
  expect(harness.runtimeConfig.config.rpcProxyBaseUrl).toBe('https://rpc-a.example.test/second')
  expect(harness.runtimeConfig.captureProfileOriginBinding().profileUiBaseUrl).toBe(
    'https://profile-second.example.test'
  )
})

it('does not coalesce URL-only work with an in-flight RPC-required request', async () => {
  const harness = await createNativeCommitTestHarness()
  await harness.runtimeConfig.saveDesktopRuntimeConfig({
    externalRestApiBaseUrl: harness.restA,
    rpcProxyBaseUrl: '',
    appName: 'Environment A',
  })
  const firstStarted = deferred<void>()
  const secondStarted = deferred<void>()
  const ordinaryResponse = deferred<Awaited<ReturnType<typeof producerEnvironment>>>()
  const urlOnlyResponse = deferred<Awaited<ReturnType<typeof producerEnvironment>>>()
  const app = harness.service as unknown as {
    saveRuntimeConfig(value: {
      externalRestApiBaseUrl: string
      rpcProxyBaseUrl: string
      appName: string
    }): Promise<unknown>
    authClient: Record<string, ReturnType<typeof vi.fn>>
    effectiveRuntimeRpcEndpoint: unknown
  }
  const discovery = vi
    .fn()
    .mockImplementationOnce(() => {
      firstStarted.resolve()
      return ordinaryResponse.promise
    })
    .mockImplementationOnce(() => {
      secondStarted.resolve()
      return urlOnlyResponse.promise
    })
  app.authClient = { getDesktopEnvironment: discovery }
  const ordinary = app.saveRuntimeConfig({
    externalRestApiBaseUrl: harness.restA,
    rpcProxyBaseUrl: '',
    appName: 'Environment A',
  })
  await Promise.race([
    firstStarted.promise,
    ordinary.then(() => {
      throw new Error('missing RPC-required discovery')
    }),
  ])
  const binding = harness.runtimeConfig.captureProfileOriginBinding()
  app.effectiveRuntimeRpcEndpoint = {
    profileId: binding.profileId,
    profileRecordWitness: binding.witness,
    externalRestApiBaseUrl: harness.restA,
    rpcProxyBaseUrl: 'https://rpc-effective.example.test',
    appName: 'Environment A',
  }
  const urlOnly = app.saveRuntimeConfig({
    externalRestApiBaseUrl: harness.restA,
    rpcProxyBaseUrl: '',
    appName: 'Environment A',
  })
  await vi.waitFor(() => expect(discovery).toHaveBeenCalledTimes(2))
  await secondStarted.promise
  urlOnlyResponse.resolve(
    await producerEnvironment(harness.restA, {}, 'https://profile-url-only.example.test')
  )
  await urlOnly
  ordinaryResponse.resolve(
    await producerEnvironment(
      harness.restA,
      { rpcProxyBaseUrl: 'https://rpc-discovered.example.test' },
      'https://profile-rpc-required.example.test'
    )
  )
  await ordinary
  expect(harness.runtimeConfig.config.rpcProxyBaseUrl).toBe('https://rpc-discovered.example.test')
  expect(harness.runtimeConfig.captureProfileOriginBinding().profileUiBaseUrl).toBe(
    'https://profile-url-only.example.test'
  )
})
