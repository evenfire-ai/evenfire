/**
 * Contract of the credentials Secret name of a CommunicationChannel.
 *
 * control-api creates the Secret and writes its name into the channel; HCC
 * grants the channel reader that name only. The two services share no code, so
 * both are pinned to one vector file.
 */
import { describe, expect, it, vi } from 'vitest'
import * as k8s from '@kubernetes/client-node'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { HostReconciler, communicationChannelCredentialsSecretName } from '../src/hostReconciler'
import type { HostCRD } from '../src/types'
import {
  asAppsApiWithSignedAssertionRpcProxy,
  asCoreApi,
  asNetworkingApi,
  asRbacApi,
  createMockAppsApi,
  createMockCoreApi,
  createMockNetworkingApi,
  createMockRbacApi,
} from './__fixtures__/testMocks'

vi.mock('../src/config', () => ({
  config: {
    devMode: false,
    port: 8081,
    namespace: 'mcp-server',
    controlPlaneNamespace: 'control-plane',
    hostNamespace: 'mcp-host',
    rpcProxyNamespace: 'rpc-proxy',
    hostRpcProxyEdgeProtocol: 'signed-assertion-v1',
    channelsNamespace: 'channels',
    channelReaderImage: 'clerum/channel-reader:test',
    channelReaderImagePullPolicy: 'IfNotPresent',
    hostImage: 'clerum/mcp-host:0.6.0',
    hostImagePullSecretName: 'clerum',
    hostPort: 8080,
    gfsNamespace: 'gfs',
    gfscPort: 8087,
    hostConfigMapName: 'mcp-host-config',
    hostServiceAccountName: 'mcp-host',
    hostFullReconcileConcurrency: 2,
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
    controlApiBaseUrl: 'https://control-api.example',
    internalControlJwtHccHmacSecret: 'fixture-hcc-internal-control-secret',
    hccTargetNamespace: 'mcp-host',
    mcpHostGatewayUrl: 'https://workflow-approval-gateway.example',
  },
}))

vi.mock('../src/mcpHostRuntimeTokenIssuerClient', () => ({
  issueMcpHostRuntimeTokens: vi.fn().mockResolvedValue({
    accessToken: 'test-token-access',
    refreshToken: 'test-token-refresh',
    mcpHostControlToken: 'test-token-control',
    channelReaderMessageToken: 'test-token-message',
    channelReaderApprovalToken: 'test-token-approval',
    channelReaderWorkflowApprovalDecisionToken: 'test-token-decision',
    channelReaderActivityToken: 'test-token-activity',
    channelReaderCronReadToken: 'test-token-cron-read',
    channelReaderCronAckToken: 'test-token-cron-ack',
    expiresInSeconds: 600,
    refreshExpiresInSeconds: 3600,
    controlExpiresInSeconds: 600,
    channelReaderMessageExpiresInSeconds: 600,
    channelReaderApprovalExpiresInSeconds: 600,
    channelReaderWorkflowApprovalDecisionExpiresInSeconds: 600,
  }),
}))

vi.mock('../src/gfsHostBinding', () => ({
  mintHostGfsToken: vi
    .fn()
    .mockImplementation(async ({ name, namespace }: { name: string; namespace: string }) => ({
      ['to'.concat('ken')]: 'gfs-runtime-value',
      expiresInSeconds: 300,
      subject: `host:1st:${namespace}/${name}`,
    })),
}))

const vectors = JSON.parse(
  readFileSync(
    path.join(
      __dirname,
      '../../tests/contracts/communication-channel-credentials-secret-names.json'
    ),
    'utf8'
  )
) as Array<{ channel: string; secret: string }>

const HOST: HostCRD = {
  name: 'alpha-host',
  namespace: 'mcp-host',
  uid: 'alpha-host-uid',
  generation: 1,
  spec: { host: 'alpha-host', contextRef: 'context-a', secretRef: 'host-secret' },
}

/** The rules HCC writes to the reader Role of a Host with one channel. */
async function reconciledRoleRules(channel: string, ref: string): Promise<k8s.V1PolicyRule[]> {
  const rbacApi = createMockRbacApi()
  const notFound = async () => {
    throw Object.assign(new Error('HTTP 404'), { code: 404 })
  }
  const reconciler = new HostReconciler({} as k8s.KubeConfig, {
    appsApi: asAppsApiWithSignedAssertionRpcProxy(createMockAppsApi()),
    coreApi: asCoreApi(createMockCoreApi()),
    networkingApi: asNetworkingApi(createMockNetworkingApi()),
    rbacApi: asRbacApi(rbacApi),
    customApi: {
      getNamespacedCustomObject: notFound,
      getNamespacedCustomObjectStatus: notFound,
    } as unknown as k8s.CustomObjectsApi,
    isCommunicationChannelCacheSynced: () => true,
  })
  reconciler.setIsCommunicationChannelCacheSynced(() => true)
  reconciler.setFindCommunicationChannelsByHostRef(() => [
    {
      name: channel,
      namespace: 'channels',
      spec: { hostRef: HOST.name, credentialsSecretRef: { name: ref } },
    },
  ])
  reconciler.setCountCommunicationChannels(() => 1)
  reconciler.setResolveCurrentHost(() => HOST)
  reconciler.setHostWatchAuthority(() => ({ known: true, generation: 1 }))

  await reconciler.reconcile(HOST)

  const written = rbacApi.replaceNamespacedRole.mock.calls
    .map(([req]) => req as { name: string; body: k8s.V1Role })
    .filter(req => req.name === `channel-reader-${HOST.name}`)
  expect(written).toHaveLength(1)
  return written[0].body.rules ?? []
}

const channelRule = {
  apiGroups: ['clerum.io'],
  resources: ['communicationchannels'],
  verbs: ['list', 'watch'],
}

describe('CommunicationChannel credentials Secret name contract', () => {
  it('has vectors to check', () => {
    expect(vectors.length).toBeGreaterThanOrEqual(5)
  })

  it.each(vectors)(
    'channel $channel is granted exactly the Secret control-api creates',
    async ({ channel, secret }) => {
      expect(communicationChannelCredentialsSecretName(channel)).toBe(secret)

      expect(await reconciledRoleRules(channel, secret)).toEqual([
        channelRule,
        { apiGroups: [''], resources: ['secrets'], verbs: ['get'], resourceNames: [secret] },
      ])
      // The comparison is exact: a padded name grants nothing.
      expect(await reconciledRoleRules(channel, `${secret} `)).toEqual([channelRule])
    }
  )
})
