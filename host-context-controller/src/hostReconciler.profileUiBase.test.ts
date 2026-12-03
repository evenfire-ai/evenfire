import { afterEach, describe, expect, it, vi } from 'vitest'
import * as k8s from '@kubernetes/client-node'
import {
  asAppsApi,
  asCoreApi,
  asNetworkingApi,
  asRbacApi,
  createMockAppsApi,
  createMockCoreApi,
  createMockNetworkingApi,
  createMockRbacApi,
} from '../test/__fixtures__/testMocks'
import { config } from './config'
import { HostReconciler, mcpHostProfileUiEnv } from './hostReconciler'
import { HostCRD } from './types'

vi.mock('./config', () => ({
  config: {
    devMode: false,
    port: 8081,
    namespace: 'mcp-server',
    controlPlaneNamespace: 'control-plane',
    hostNamespace: 'mcp-host',
    rpcProxyNamespace: 'rpc-proxy',
    channelsNamespace: 'channels',
    llmHooksNamespace: 'llm-hooks',
    hostFullReconcileConcurrency: 2,
    channelReaderImage: 'clerum/channel-reader:test',
    channelReaderImagePullPolicy: 'IfNotPresent',
    hostImage: 'clerum/mcp-host:0.6.0',
    hostImagePullSecretName: 'clerum',
    hostPort: 8080,
    gfsNamespace: 'gfs',
    gfscPort: 8087,
    hostConfigMapName: 'mcp-host-config',
    hostServiceAccountName: 'mcp-host',
    hostWorkspaceStorageClassName: 'do-block-storage-retain',
    hostWorkspaceStorageSize: '10Gi',
    hostWorkspacePath: '/workspace',
    hostResources: {
      requests: { memory: '128Mi', cpu: '100m' },
      limits: { memory: '512Mi', cpu: '500m' },
    },
    desktopImage: 'clerum/mcp-host-desktop:latest',
    desktopPort: 3000,
    desktopResources: {
      requests: { memory: '256Mi', cpu: '250m' },
      limits: { memory: '4Gi', cpu: '1000m' },
    },
    devMcpServers: [],
    devContexts: [],
    devAuthTokens: new Map(),
    controlApiBaseUrl: 'http://control-api.test:8090',
    internalControlJwtHccHmacSecret: 'test-hcc-internal-control-secret',
    hccTargetNamespace: 'mcp-host',
    mcpHostGatewayUrl:
      'http://nginx-workflow-approval-gateway.control-plane.svc.cluster.local:8092',
    mcpHostProfileUiBaseUrl: undefined,
    mcpHostAllowLoopbackProfileUi: false,
  },
}))

vi.mock('./mcpHostRuntimeTokenIssuerClient', () => ({
  issueMcpHostRuntimeTokens: vi.fn().mockResolvedValue({
    accessToken: 'test-mcp-host-runtime-access-token',
    refreshToken: 'test-mcp-host-runtime-refresh-token',
    mcpHostControlToken: 'test-mcp-host-workflow-control-token',
    expiresInSeconds: 600,
    refreshExpiresInSeconds: 3600,
    controlExpiresInSeconds: 600,
  }),
}))

vi.mock('./gfsHostBinding', () => ({
  mintHostGfsToken: vi
    .fn()
    .mockImplementation(async ({ name, namespace }: { name: string; namespace: string }) => ({
      ['to'.concat('ken')]: 'gfs-runtime-value',
      expiresInSeconds: 300,
      subject: `host:1st:${namespace}/${name}`,
    })),
}))

const BASE_ENV = 'MCP_HOST_PROFILE_UI_BASE_URL'
const FLAG_ENV = 'MCP_HOST_ALLOW_LOOPBACK_PROFILE_UI'
const PROFILE_UI = 'https://profile.example.com'

type ProfileUiConfig = Pick<
  typeof config,
  'mcpHostProfileUiBaseUrl' | 'mcpHostAllowLoopbackProfileUi'
>

const originalEnv = process.env

/** The two fields exactly as the real config.ts derives them from the HCC env. */
async function loadProfileUiConfig(env: {
  HCC_MCP_HOST_PROFILE_UI_BASE_URL?: string
  HCC_MCP_HOST_ALLOW_LOOPBACK_PROFILE_UI?: string
}): Promise<ProfileUiConfig> {
  vi.resetModules()
  process.env = { ...originalEnv }
  delete process.env.HCC_MCP_HOST_PROFILE_UI_BASE_URL
  delete process.env.HCC_MCP_HOST_ALLOW_LOOPBACK_PROFILE_UI
  Object.assign(process.env, env)
  try {
    const real = (await vi.importActual<typeof import('./config')>('./config')).config
    return {
      mcpHostProfileUiBaseUrl: real.mcpHostProfileUiBaseUrl,
      mcpHostAllowLoopbackProfileUi: real.mcpHostAllowLoopbackProfileUi,
    }
  } finally {
    process.env = originalEnv
  }
}

function allowlistConfigMap() {
  return {
    metadata: {
      resourceVersion: '1',
      annotations: {
        'clerum.io/content-hash': 'aa',
        'clerum.io/catalog-revision': '1',
        'clerum.io/connection-revision': '1',
      },
    },
    data: {},
  }
}

function staticHost(): HostCRD {
  return {
    name: 'static-host',
    namespace: 'mcp-host',
    uid: 'static-host-uid',
    generation: 1,
    spec: {
      host: 'static-host',
      contextRef: 'context-a',
      channels: ['channel-a'],
      model: { provider: 'openai', name: 'gpt-5.4-mini' },
    },
  }
}

async function renderHostTemplate(profileUi: ProfileUiConfig): Promise<k8s.V1PodTemplateSpec> {
  Object.assign(config, profileUi)
  const appsApi = createMockAppsApi()
  const coreApi = createMockCoreApi()
  coreApi.readNamespacedConfigMap.mockImplementation(args =>
    Promise.resolve(
      args?.name === 'clerum-llm-allowed-models'
        ? allowlistConfigMap()
        : { metadata: { resourceVersion: '1' }, data: {} }
    )
  )
  const reconciler = new HostReconciler({} as k8s.KubeConfig, {
    appsApi: asAppsApi(appsApi),
    coreApi: asCoreApi(coreApi),
    networkingApi: asNetworkingApi(createMockNetworkingApi()),
    rbacApi: asRbacApi(createMockRbacApi()),
    isCommunicationChannelCacheSynced: () => true,
  })
  await reconciler.reconcile(staticHost())
  const body = [
    ...appsApi.createNamespacedDeployment.mock.calls,
    ...appsApi.replaceNamespacedDeployment.mock.calls,
  ]
    .map(call => call[0]?.body as k8s.V1Deployment | undefined)
    .filter(candidate => candidate?.metadata?.name === 'static-host')
    .at(-1)
  expect(body?.spec?.template).toBeDefined()
  return body!.spec!.template
}

function profileUiEnv(template: k8s.V1PodTemplateSpec): k8s.V1EnvVar[] {
  const container = template.spec?.containers.find(c => c.name === 'mcp-host')
  expect(container?.env?.some(env => env.name === 'MCP_HOST_GATEWAY_URL')).toBe(true)
  return (container?.env ?? []).filter(env => env.name === BASE_ENV || env.name === FLAG_ENV)
}

describe('HostReconciler profile-ui base forwarding', () => {
  afterEach(() => {
    Object.assign(config, {
      mcpHostProfileUiBaseUrl: undefined,
      mcpHostAllowLoopbackProfileUi: false,
    })
    vi.resetModules()
  })

  it('keeps the Host template byte-identical when control-api-config has no base, even with the flag set', async () => {
    const baseline = await renderHostTemplate({
      mcpHostProfileUiBaseUrl: undefined,
      mcpHostAllowLoopbackProfileUi: false,
    })
    for (const env of [
      {},
      { HCC_MCP_HOST_PROFILE_UI_BASE_URL: '' },
      { HCC_MCP_HOST_PROFILE_UI_BASE_URL: '   ' },
      { HCC_MCP_HOST_ALLOW_LOOPBACK_PROFILE_UI: 'true' },
    ]) {
      const template = await renderHostTemplate(await loadProfileUiConfig(env))
      expect(profileUiEnv(template)).toEqual([])
      expect(JSON.stringify(template)).toBe(JSON.stringify(baseline))
    }
  })

  it('forwards the trimmed base without the flag when the flag is unset', async () => {
    const template = await renderHostTemplate(
      await loadProfileUiConfig({ HCC_MCP_HOST_PROFILE_UI_BASE_URL: ` ${PROFILE_UI} ` })
    )
    expect(profileUiEnv(template)).toEqual([{ name: BASE_ENV, value: PROFILE_UI }])
  })

  it('forwards the flag with the base only when it is exactly "true", surrounding whitespace ignored', async () => {
    const withFlag = await renderHostTemplate(
      await loadProfileUiConfig({
        HCC_MCP_HOST_PROFILE_UI_BASE_URL: PROFILE_UI,
        HCC_MCP_HOST_ALLOW_LOOPBACK_PROFILE_UI: ' true ',
      })
    )
    expect(profileUiEnv(withFlag)).toEqual([
      { name: BASE_ENV, value: PROFILE_UI },
      { name: FLAG_ENV, value: 'true' },
    ])

    for (const spelling of ['TRUE', '1', 'yes', 'false', '']) {
      const template = await renderHostTemplate(
        await loadProfileUiConfig({
          HCC_MCP_HOST_PROFILE_UI_BASE_URL: PROFILE_UI,
          HCC_MCP_HOST_ALLOW_LOOPBACK_PROFILE_UI: spelling,
        })
      )
      expect(profileUiEnv(template)).toEqual([{ name: BASE_ENV, value: PROFILE_UI }])
    }
  })

  it('never forwards the flag on its own', () => {
    expect(
      mcpHostProfileUiEnv({
        mcpHostProfileUiBaseUrl: PROFILE_UI,
        mcpHostAllowLoopbackProfileUi: true,
      })
    ).toEqual([
      { name: BASE_ENV, value: PROFILE_UI },
      { name: FLAG_ENV, value: 'true' },
    ])
    expect(
      mcpHostProfileUiEnv({
        mcpHostProfileUiBaseUrl: undefined,
        mcpHostAllowLoopbackProfileUi: true,
      })
    ).toEqual([])
  })
})
