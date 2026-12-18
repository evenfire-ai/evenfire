/**
 * The session catalog rebuild observer is fed from the reconcile chain without
 * being awaited: a hung control-api must not hold back the reconciles (and so
 * the wakes) of the same Host.
 */
import { describe, expect, it, vi } from 'vitest'
import * as k8s from '@kubernetes/client-node'
import { REBUILD_REQUEST_ANNOTATION } from '@clerum/session-catalog-contract'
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
import { HostReconciler } from './hostReconciler'
import { SessionCatalogRebuildRegistrar } from './sessionCatalogRebuildRegistrar'
import { HostCRD } from './types'

vi.mock('./config', () => ({
  config: {
    hostNamespace: 'mcp-host',
    hostWorkspaceStorageClassName: 'standard',
    hostWorkspaceStorageSize: '1Gi',
    hostWorkspacePath: '/workspace',
    hostImage: 'clerum/mcp-host:test',
    desktopImage: 'clerum/mcp-host-desktop:test',
    hostImagePullPolicy: 'IfNotPresent',
    hostImagePullSecretName: '',
    hostPort: 8080,
    gfsNamespace: 'gfs',
    gfscPort: 8087,
    desktopPort: 3000,
    rpcProxyNamespace: 'rpc-proxy',
    hostRpcProxyEdgeProtocol: 'signed-assertion-v1',
    channelsNamespace: 'channels',
    hostK8sRequestTimeoutMs: 30_000,
    hostFullReconcileConcurrency: 2,
    mcpHostGatewayUrl: 'http://mcp-host-gateway',
    hostResources: {
      requests: { memory: '128Mi', cpu: '50m' },
      limits: { memory: '256Mi', cpu: '200m' },
    },
    desktopResources: {
      requests: { memory: '256Mi', cpu: '100m' },
      limits: { memory: '512Mi', cpu: '500m' },
    },
  },
}))

vi.mock('./gfsHostBinding', () => ({
  mintHostGfsToken: vi
    .fn()
    .mockImplementation(async ({ name, namespace }: { name: string; namespace: string }) => ({
      token: 'gfs-fake-runtime-value',
      expiresInSeconds: 300,
      subject: `host:1st:${namespace}/${name}`,
    })),
}))

const NONCE = '261202010101-aaaa0001'

function annotatedHost(): HostCRD {
  return {
    name: 'chatllm',
    namespace: 'mcp-host',
    spec: { host: 'chatllm', contextRef: 'ctx1', secretRef: 'llm-secret' },
    annotations: { [REBUILD_REQUEST_ANNOTATION]: NONCE },
  } as HostCRD
}

describe('HostReconciler session catalog rebuild registration', () => {
  it('U-C7-6: reconciles of the Host finish while the registration call hangs', async () => {
    const coreApi = createMockCoreApi()
    const missing = new Error('missing') as Error & { code?: number }
    missing.code = 404
    // A missing Host secret is the shortest complete reconcile.
    coreApi.readNamespacedSecret.mockRejectedValue(missing)
    const calls: string[] = []
    const registrar = new SessionCatalogRebuildRegistrar({
      controlApiBaseUrl: 'https://control-api.example',
      signToken: () => 'hcc-internal-token',
      getCachedHost: () => annotatedHost(),
      fetchFn: (async (_url: string | URL, init?: RequestInit) => {
        calls.push(init?.method ?? 'GET')
        return new Promise<Response>(() => undefined)
      }) as typeof fetch,
    })
    const reconciler = new HostReconciler({} as k8s.KubeConfig, {
      appsApi: asAppsApi(createMockAppsApi()),
      coreApi: asCoreApi(coreApi),
      networkingApi: asNetworkingApi(createMockNetworkingApi()),
      rbacApi: asRbacApi(createMockRbacApi()),
      sessionCatalogRebuildObserver: registrar,
    })

    // Bounded: a reconcile held behind the hung call fails here, not by timeout.
    const settled = await Promise.race([
      Promise.all([
        reconciler.reconcile(annotatedHost()),
        reconciler.reconcile(annotatedHost()),
      ]).then(() => 'reconciled' as const),
      new Promise<'held'>(resolve => setTimeout(() => resolve('held'), 1_000)),
    ])

    expect(settled).toBe('reconciled')
    expect(calls).toEqual(['POST'])
    expect(registrar.snapshot('chatllm')).toMatchObject({ inFlight: true, dirty: true })
  })

  it('a Host replaced while its wake fast-path runs is not registered with the old Host annotation', async () => {
    const NEW_NONCE = '261202010102-bbbb0002'
    const oldHost = { ...annotatedHost(), uid: 'chatllm-uid-1', generation: 1 } as HostCRD
    const newHost = {
      ...annotatedHost(),
      uid: 'chatllm-uid-2',
      generation: 1,
      annotations: { [REBUILD_REQUEST_ANNOTATION]: NEW_NONCE },
    } as HostCRD
    let current: HostCRD = oldHost
    const posted: string[] = []
    const registrar = new SessionCatalogRebuildRegistrar({
      controlApiBaseUrl: 'https://control-api.example',
      signToken: () => 'hcc-internal-token',
      getCachedHost: () => current,
      fetchFn: (async (_url: string | URL, init?: RequestInit) => {
        if (init?.method === 'POST') posted.push(JSON.parse(String(init.body)).nonce)
        return new Promise<Response>(() => undefined)
      }) as typeof fetch,
    })
    const reconciler = new HostReconciler({} as k8s.KubeConfig, {
      appsApi: asAppsApi(createMockAppsApi()),
      coreApi: asCoreApi(createMockCoreApi()),
      networkingApi: asNetworkingApi(createMockNetworkingApi()),
      rbacApi: asRbacApi(createMockRbacApi()),
      sessionCatalogRebuildObserver: registrar,
    })
    reconciler.setResolveCurrentHost(name => (name === current.name ? current : undefined))
    reconciler.setHostMutationAuthority(() => ({
      known: true,
      hostRevision: 1,
      contextRevision: 1,
    }))
    const lifecycle = (reconciler as unknown as { lifecycle: { handleWakeFastPath: unknown } })
      .lifecycle
    let fastPaths = 0
    vi.spyOn(
      lifecycle as { handleWakeFastPath: () => Promise<boolean> },
      'handleWakeFastPath'
    ).mockImplementation(async () => {
      fastPaths += 1
      // The watch delivers a new Host with the same name while this await runs.
      if (fastPaths === 1) current = newHost
      return false
    })

    await expect(reconciler.reconcile(oldHost)).rejects.toThrow(/Host identity changed/)
    expect(fastPaths).toBe(1)
    expect(posted).toEqual([])

    // The reconcile of the new Host registers its own nonce.
    await reconciler.reconcile(newHost).catch(() => undefined)
    expect(posted).toEqual([NEW_NONCE])
  })

  it('a deleted Host is forgotten by the registrar', async () => {
    const observer = { observe: vi.fn(), forget: vi.fn() }
    const reconciler = new HostReconciler({} as k8s.KubeConfig, {
      appsApi: asAppsApi(createMockAppsApi()),
      coreApi: asCoreApi(createMockCoreApi()),
      networkingApi: asNetworkingApi(createMockNetworkingApi()),
      rbacApi: asRbacApi(createMockRbacApi()),
      sessionCatalogRebuildObserver: observer,
    })
    const internals = reconciler as unknown as {
      deleteHostRuntimeResources(name: string, namespace: string): Promise<void>
    }
    vi.spyOn(internals, 'deleteHostRuntimeResources').mockResolvedValue()

    await reconciler.reconcileDelete('chatllm', 'mcp-host')

    expect(observer.forget).toHaveBeenCalledWith('chatllm')
  })
})
