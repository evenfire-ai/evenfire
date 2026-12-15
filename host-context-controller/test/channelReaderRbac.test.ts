/**
 * Scenarios for the per-Host channel-reader RBAC, the CommunicationChannel
 * SecretResolved condition and the gauge that counts unusable Secrets.
 *
 * The Kubernetes side is one in-memory store (ServiceAccounts, Roles,
 * RoleBindings, the channel-reader Deployment, the credentials Secrets and the
 * CommunicationChannel objects with their status subresource). Every call the
 * reconciler makes against it is appended to one call log, so a test can
 * assert both what was written and the order of the writes.
 */
import { type MockInstance, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as k8s from '@kubernetes/client-node'
import { HostReconciler } from '../src/hostReconciler'
import { HostContextLogger } from '../src/logger'
import { channelReaderCredentialsUnavailable } from '../src/metrics'
import type { CommunicationChannelCRD, HostCRD } from '../src/types'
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

const H = 'alpha-host'
const READER = `channel-reader-${H}`
const H2 = 'beta-host'
const NS = 'channels'
const WAITING = 'channel-reader: waiting for CommunicationChannel inventory'
/** The credentials Secret control-api creates for a channel. */
const own = (channel: string) => `cc-${channel}-credentials`
/** A Secret of the channels namespace that belongs to another workload. */
const FOREIGN = 'workflow-approval-request-reader-credentials'
/** The condition message of a channel whose ref names a Secret that is not its own. */
const foreignMessage = (channel: string, ref: string, host = H) =>
  `Secret "${NS}/${ref}" is not this channel's credentials Secret ("${NS}/${own(channel)}"). HCC grants the channel reader of Host "${host}" access to a channel's own credentials Secret only, so this reference grants none.`
const UNRESOLVED = 'were not resolved in this turn'

function makeHost(): HostCRD {
  return {
    name: H,
    namespace: 'mcp-host',
    uid: 'alpha-host-uid',
    generation: 1,
    spec: { host: H, contextRef: 'context-a', secretRef: 'host-secret' },
  }
}

type Obj = Record<string, any>
type Condition = { type: string; status: string; reason: string; message: string }

function apiError(code: number): Error & { code: number } {
  return Object.assign(new Error(`HTTP ${code}`), { code })
}

/**
 * The in-memory API. `objects` holds the channel-reader SA, Role, RoleBinding
 * and Deployment by `<Kind>/<name>`; `secrets` the credentials Secrets of the
 * channels namespace; `channels` the CommunicationChannel objects. The CC
 * cache the reconciler reads is `channels` itself, as the watcher would hold it.
 */
function createWorld() {
  const calls: string[] = []
  const objects = new Map<string, Obj>()
  const secrets = new Map<string, Record<string, string>>()
  const channels = new Map<string, Obj>()
  let rv = 100
  const nextRv = () => String((rv += 1))
  const failures = new Map<string, unknown>()
  const failNext = (key: string, err: unknown) => failures.set(key, err)
  const maybeFail = (key: string) => {
    const err = failures.get(key)
    if (err !== undefined) {
      failures.delete(key)
      throw err
    }
  }

  const appsApi = createMockAppsApi()
  const coreApi = createMockCoreApi()
  const rbacApi = createMockRbacApi()
  const networkingApi = createMockNetworkingApi()

  function storeBacked(kind: string, mock: any, verbs: Record<string, string>) {
    for (const [method, verb] of Object.entries(verbs)) {
      const original = mock[method].getMockImplementation()
      mock[method].mockImplementation(async (req: Obj, ...rest: unknown[]) => {
        const name: string | undefined = req.name ?? req.body?.metadata?.name
        const namespace: string | undefined = req.namespace
        if (
          namespace !== NS ||
          !name?.startsWith('channel-reader-') ||
          name.endsWith('-runtime-auth')
        ) {
          return original ? original(req, ...rest) : {}
        }
        const key = `${kind}/${name}`
        calls.push(`${verb} ${key}`)
        maybeFail(`${verb} ${key}`)
        const live = objects.get(key)
        if (verb === 'read') {
          if (!live) throw apiError(404)
          return structuredClone(live)
        }
        if (verb === 'create') {
          if (live) throw apiError(409)
          const body = structuredClone(req.body)
          body.metadata = { ...body.metadata, resourceVersion: nextRv(), uid: `uid-${key}` }
          objects.set(key, body)
          return structuredClone(body)
        }
        if (verb === 'replace') {
          if (!live) throw apiError(404)
          if (req.body.metadata?.resourceVersion !== live.metadata.resourceVersion) {
            throw apiError(409)
          }
          const body = structuredClone(req.body)
          body.metadata = { ...body.metadata, resourceVersion: nextRv() }
          objects.set(key, body)
          return structuredClone(body)
        }
        if (verb === 'patch') {
          if (!live) throw apiError(404)
          // As the API server does: an undefined value is lost on the wire, null
          // deletes the key, and an emptied map is not stored.
          const body = JSON.parse(JSON.stringify(req.body))
          const { annotations: stored, ...metadata } = live.spec.template.metadata ?? {}
          const annotations = Object.fromEntries(
            Object.entries({
              ...stored,
              ...body.spec?.template?.metadata?.annotations,
            }).filter(([, value]) => value !== null)
          )
          live.spec.template.metadata =
            Object.keys(annotations).length > 0 ? { ...metadata, annotations } : metadata
          live.metadata.resourceVersion = nextRv()
          return structuredClone(live)
        }
        if (verb === 'delete') {
          if (!live) throw apiError(404)
          objects.delete(key)
          return {}
        }
        throw new Error(`unhandled verb ${verb}`)
      })
    }
  }

  storeBacked('ServiceAccount', coreApi, {
    readNamespacedServiceAccount: 'read',
    createNamespacedServiceAccount: 'create',
    deleteNamespacedServiceAccount: 'delete',
  })
  storeBacked('Role', rbacApi, {
    readNamespacedRole: 'read',
    createNamespacedRole: 'create',
    replaceNamespacedRole: 'replace',
    deleteNamespacedRole: 'delete',
  })
  storeBacked('RoleBinding', rbacApi, {
    readNamespacedRoleBinding: 'read',
    createNamespacedRoleBinding: 'create',
    replaceNamespacedRoleBinding: 'replace',
    deleteNamespacedRoleBinding: 'delete',
  })
  storeBacked('Deployment', appsApi, {
    readNamespacedDeployment: 'read',
    createNamespacedDeployment: 'create',
    replaceNamespacedDeployment: 'replace',
    patchNamespacedDeployment: 'patch',
    deleteNamespacedDeployment: 'delete',
  })

  const originalSecretRead = coreApi.readNamespacedSecret.getMockImplementation()
  coreApi.readNamespacedSecret.mockImplementation(async (req: Obj, ...rest: unknown[]) => {
    if (req.namespace === NS) {
      calls.push(`read Secret/${req.name}`)
      maybeFail(`read Secret/${req.name}`)
      const data = secrets.get(req.name)
      if (!data) throw apiError(404)
      return { metadata: { name: req.name, namespace: NS }, data }
    }
    return originalSecretRead ? originalSecretRead(req, ...rest) : {}
  })

  const customApi = {
    getNamespacedCustomObjectStatus: vi.fn(async (req: Obj) => {
      calls.push(`get status CommunicationChannel/${req.name}`)
      maybeFail(`get status CommunicationChannel/${req.name}`)
      const live = channels.get(req.name)
      if (!live) throw apiError(404)
      return structuredClone(live)
    }),
    patchNamespacedCustomObjectStatus: vi.fn(async (req: Obj) => {
      calls.push(`patch status CommunicationChannel/${req.name}`)
      maybeFail(`patch status CommunicationChannel/${req.name}`)
      const live = channels.get(req.name)
      if (!live) throw apiError(404)
      for (const op of req.body as Obj[]) {
        if (op.op === 'test') {
          if (op.path !== '/metadata/resourceVersion') throw new Error(`test on ${op.path}`)
          if (op.value !== live.metadata.resourceVersion) throw apiError(422)
        } else if (op.op === 'add' && op.path === '/status') {
          live.status = structuredClone(op.value)
        } else if (op.op === 'add' && op.path === '/status/conditions') {
          // JSON Patch `add` on a member of a missing parent fails.
          if (typeof live.status !== 'object' || live.status === null) throw apiError(422)
          live.status.conditions = structuredClone(op.value)
        } else {
          throw new Error(`unhandled patch op ${op.op} ${op.path}`)
        }
      }
      live.metadata.resourceVersion = nextRv()
      return structuredClone(live)
    }),
    getNamespacedCustomObject: vi.fn(async () => {
      throw apiError(404)
    }),
  }

  const synced = { current: true }
  const reconciler = new HostReconciler({} as k8s.KubeConfig, {
    appsApi: asAppsApiWithSignedAssertionRpcProxy(appsApi),
    coreApi: asCoreApi(coreApi),
    networkingApi: asNetworkingApi(networkingApi),
    rbacApi: asRbacApi(rbacApi),
    customApi: customApi as unknown as k8s.CustomObjectsApi,
    isCommunicationChannelCacheSynced: () => synced.current,
  })
  const syncedSpy = vi.fn(() => synced.current)
  reconciler.setIsCommunicationChannelCacheSynced(syncedSpy)
  const cacheList = (hostRef: string): CommunicationChannelCRD[] =>
    [...channels.values()]
      .filter(cc => cc.spec.hostRef === hostRef)
      .map(cc => ({ name: cc.metadata.name, namespace: NS, spec: structuredClone(cc.spec) }))
  reconciler.setFindCommunicationChannelsByHostRef(cacheList)
  reconciler.setCountCommunicationChannels(hostRef => cacheList(hostRef).length)
  reconciler.setFindCommunicationChannelsByCredentialsSecretName(name =>
    [...channels.values()]
      .filter(cc => cc.spec.credentialsSecretRef?.name === name)
      .map(cc => ({ name: cc.metadata.name, namespace: NS, spec: structuredClone(cc.spec) }))
  )
  const host = makeHost()
  // A second admitted Host, for channels that move between Hosts.
  const host2: HostCRD = {
    ...makeHost(),
    name: H2,
    uid: 'beta-host-uid',
    spec: { ...makeHost().spec, host: H2 },
  }
  reconciler.setResolveCurrentHost(name => (name === H ? host : name === H2 ? host2 : undefined))
  reconciler.setHostWatchAuthority(() => ({ known: true, generation: 1 }))

  function addChannel(name: string, secretName?: string, hostRef = H) {
    channels.set(name, {
      metadata: { name, namespace: NS, resourceVersion: nextRv() },
      spec: { hostRef, ...(secretName ? { credentialsSecretRef: { name: secretName } } : {}) },
    })
  }
  const condition = (name: string): Condition | undefined =>
    channels.get(name)?.status?.conditions?.find((c: Condition) => c.type === 'SecretResolved')
  const role = (hostName = H) => objects.get(`Role/channel-reader-${hostName}`)
  const secretRule = (hostName = H) =>
    role(hostName)?.rules?.find((rule: Obj) => rule.resources?.includes('secrets'))
  const revision = (): string | undefined =>
    objects.get(`Deployment/${READER}`)?.spec.template.metadata?.annotations?.[
      'clerum.io/credentials-revision'
    ]
  const writes = (kind: string) =>
    calls.filter(c => /^(create|replace|patch|delete) /.test(c) && c.includes(` ${kind}/`))

  return {
    calls,
    objects,
    secrets,
    channels,
    host,
    host2,
    reconciler,
    appsApi,
    coreApi,
    rbacApi,
    customApi,
    synced,
    syncedSpy,
    failNext,
    addChannel,
    condition,
    role,
    secretRule,
    revision,
    writes,
  }
}

async function gauge(host = H): Promise<number | undefined> {
  const { values } = await channelReaderCredentialsUnavailable.get()
  return values.find(v => v.labels.host === host)?.value
}

let errorLog: MockInstance<HostContextLogger['error']>
let warnLog: MockInstance<HostContextLogger['warn']>
beforeEach(() => {
  channelReaderCredentialsUnavailable.reset()
  errorLog = vi.spyOn(HostContextLogger.prototype, 'error')
  warnLog = vi.spyOn(HostContextLogger.prototype, 'warn')
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('channel-reader RBAC', () => {
  it('creates reader RBAC for a Host with no channels', async () => {
    const w = createWorld()
    await w.reconciler.reconcile(w.host)

    expect(w.calls.filter(c => c === `create ServiceAccount/${READER}`)).toHaveLength(1)
    expect(w.calls.filter(c => c === `create Role/${READER}`)).toHaveLength(1)
    expect(w.calls.filter(c => c === `create RoleBinding/${READER}`)).toHaveLength(1)
    expect(w.role()?.rules).toEqual([
      {
        apiGroups: ['clerum.io'],
        resources: ['communicationchannels'],
        verbs: ['list', 'watch'],
      },
    ])
    const binding = w.objects.get(`RoleBinding/${READER}`)
    expect(binding?.roleRef).toMatchObject({ kind: 'Role', name: READER })
    expect(binding?.subjects).toEqual([{ kind: 'ServiceAccount', name: READER, namespace: NS }])
    const deployment = w.objects.get(`Deployment/${READER}`)
    expect(deployment?.spec.replicas).toBe(0)
    expect(deployment?.spec.template.spec.serviceAccountName).toBe(READER)
  })

  it("grants only each channel's own credentials Secret", async () => {
    const w = createWorld()
    // A Role written by a version that granted every Secret the channels name.
    await w.reconciler.reconcile(w.host)
    w.role()!.rules.push({
      apiGroups: [''],
      resources: ['secrets'],
      resourceNames: ['cc-c1-credentials', 'cc-c3-credentials', 'cred-x', FOREIGN],
      verbs: ['get'],
    })
    w.addChannel('c3', 'cc-c3-credentials')
    w.addChannel('c1', 'cc-c1-credentials')
    w.addChannel('c2', FOREIGN)
    w.addChannel('c4', 'cred-x')
    w.secrets.set('cc-c1-credentials', { token: 'fixture-secret-data' })
    w.secrets.set(FOREIGN, { token: 'fixture-secret-data' })
    w.calls.length = 0

    await w.reconciler.reconcile(w.host)

    expect(w.secretRule()).toEqual({
      apiGroups: [''],
      resources: ['secrets'],
      resourceNames: ['cc-c1-credentials', 'cc-c3-credentials'],
      verbs: ['get'],
    })
    expect(w.calls).toContain(`replace Role/${READER}`)
    expect(w.objects.get(`Deployment/${READER}`)?.spec.replicas).toBe(1)
    expect(w.condition('c1')).toMatchObject({ status: 'True', reason: 'SecretFound' })
    expect(w.condition('c3')).toMatchObject({ status: 'False', reason: 'SecretNotFound' })
    for (const [channel, ref] of [
      ['c2', FOREIGN],
      ['c4', 'cred-x'],
    ]) {
      expect(w.condition(channel)).toMatchObject({
        status: 'False',
        reason: 'ReaderAccessNotGranted',
        message: foreignMessage(channel, ref),
      })
      expect(w.calls).not.toContain(`read Secret/${ref}`)
    }
    expect(w.calls).toContain('read Secret/cc-c1-credentials')
    expect(await gauge()).toBe(3)
  })

  it("another channel's own Secret is not granted across channels or Hosts", async () => {
    const w = createWorld()
    w.addChannel('c1', 'cc-c1-credentials')
    w.addChannel('c2', 'cc-c1-credentials')
    w.addChannel('c5', 'cc-c1-credentials', H2)
    w.secrets.set('cc-c1-credentials', { token: 'fixture-secret-data' })

    await w.reconciler.reconcile(w.host)
    await w.reconciler.reconcile(w.host2)

    expect(w.secretRule(H)?.resourceNames).toEqual(['cc-c1-credentials'])
    expect(w.condition('c1')).toMatchObject({ status: 'True', reason: 'SecretFound' })
    expect(w.condition('c2')).toMatchObject({
      status: 'False',
      reason: 'ReaderAccessNotGranted',
      message: foreignMessage('c2', 'cc-c1-credentials'),
    })
    expect(w.calls).toContain(`read Role/channel-reader-${H2}`)
    expect(w.calls).toContain(`create Role/channel-reader-${H2}`)
    expect(w.role(H2)).toBeDefined()
    expect(w.secretRule(H2)).toBeUndefined()
    expect(w.condition('c5')).toMatchObject({
      status: 'False',
      reason: 'ReaderAccessNotGranted',
      message: foreignMessage('c5', 'cc-c1-credentials', H2),
    })
  })

  it('a ref that goes foreign, own, foreign', async () => {
    const w = createWorld()
    w.secrets.set('cc-c1-credentials', { token: 'fixture-secret-data' })
    w.secrets.set(FOREIGN, { token: 'fixture-secret-data' })

    w.addChannel('c1', FOREIGN)
    await w.reconciler.reconcile(w.host)
    expect(w.objects.has(`Deployment/${READER}`)).toBe(true)
    expect(w.revision()).toBeUndefined()
    expect(w.secretRule()).toBeUndefined()
    expect(w.condition('c1')).toMatchObject({ status: 'False', reason: 'ReaderAccessNotGranted' })

    w.addChannel('c1', 'cc-c1-credentials')
    w.appsApi.replaceNamespacedDeployment.mockClear()
    await w.reconciler.reconcile(w.host)
    const written = w.appsApi.replaceNamespacedDeployment.mock.calls
      .map(([req]) => req as Obj)
      .filter(req => req.name === READER)
    expect(written).toHaveLength(1)
    expect(
      written[0].body.spec.template.metadata.annotations['clerum.io/credentials-revision']
    ).toMatch(/^[0-9a-f]{64}$/)
    expect(w.revision()).toMatch(/^[0-9a-f]{64}$/)
    expect(w.secretRule()?.resourceNames).toEqual(['cc-c1-credentials'])
    expect(w.condition('c1')).toMatchObject({ status: 'True', reason: 'SecretFound' })

    w.addChannel('c1', FOREIGN)
    w.calls.length = 0
    await w.reconciler.reconcile(w.host)
    expect(w.calls).toContain(`replace Role/${READER}`)
    expect(w.calls).toContain(`replace Deployment/${READER}`)
    expect(w.revision()).toBeUndefined()
    expect(w.secretRule()).toBeUndefined()
    expect(w.condition('c1')).toMatchObject({ status: 'False', reason: 'ReaderAccessNotGranted' })
  })

  it('a Host whose only channel names a foreign Secret', async () => {
    const w = createWorld()
    w.addChannel('c1', FOREIGN)
    w.secrets.set(FOREIGN, { token: 'fixture-secret-data' })

    await w.reconciler.reconcile(w.host)

    expect(w.calls).toContain(`create Role/${READER}`)
    expect(w.role()).toBeDefined()
    expect(w.secretRule()).toBeUndefined()
    expect(w.objects.get(`Deployment/${READER}`)?.spec.replicas).toBe(1)
    expect(w.revision()).toBeUndefined()
    expect(w.condition('c1')).toMatchObject({
      status: 'False',
      reason: 'ReaderAccessNotGranted',
      message: foreignMessage('c1', FOREIGN),
    })

    w.calls.length = 0
    await w.reconciler.patchChannelReaderRevisionAnnotation(H)

    expect(w.calls).toContain(`patch Deployment/${READER}`)
    expect(w.revision()).toBeUndefined()
    expect(w.role()).toBeDefined()
    expect(w.secretRule()).toBeUndefined()
  })

  it('reconciles and revision patches agree on a Host that is granted no Secret', async () => {
    const w = createWorld()
    w.addChannel('c1', FOREIGN)
    const template = () => w.objects.get(`Deployment/${READER}`)?.spec.template
    await w.reconciler.reconcile(w.host)
    const created = structuredClone(template())
    expect(created).toBeDefined()
    expect(w.revision()).toBeUndefined()
    w.calls.length = 0

    for (const turn of [1, 2]) {
      await w.reconciler.patchChannelReaderRevisionAnnotation(H)
      expect(w.calls.filter(c => c === `patch Deployment/${READER}`)).toHaveLength(turn)
      expect(template()).toEqual(created)

      await w.reconciler.reconcile(w.host)
      expect(template()).toEqual(created)
    }

    const bodies = w.appsApi.patchNamespacedDeployment.mock.calls
      .map(([req]: any[]) => req)
      .filter((req: Obj) => req.name === READER)
      .map((req: Obj) => req.body.spec.template.metadata.annotations)
    expect(bodies).toEqual([
      { 'clerum.io/credentials-revision': null },
      { 'clerum.io/credentials-revision': null },
    ])
    expect(w.calls).not.toContain(`replace Deployment/${READER}`)
  })

  it('a revision patch removes the revision when the last own ref goes foreign', async () => {
    const w = createWorld()
    w.addChannel('c1', own('c1'))
    w.secrets.set(own('c1'), { token: 'fixture-secret-data' })
    await w.reconciler.reconcile(w.host)
    expect(w.revision()).toMatch(/^[0-9a-f]{64}$/)

    w.addChannel('c1', FOREIGN)
    w.calls.length = 0
    await w.reconciler.patchChannelReaderRevisionAnnotation(H)
    expect(w.calls).toContain(`patch Deployment/${READER}`)
    expect(w.revision()).toBeUndefined()

    w.calls.length = 0
    await w.reconciler.reconcile(w.host)
    expect(w.calls).toContain(`read Deployment/${READER}`)
    expect(w.calls).not.toContain(`replace Deployment/${READER}`)
    expect(w.revision()).toBeUndefined()
  })

  it('new Secret granted before the roll', async () => {
    const w = createWorld()
    w.addChannel('c1', own('c1'))
    w.secrets.set(own('c1'), { token: 'fixture-secret-data' })
    await w.reconciler.reconcile(w.host)
    w.calls.length = 0

    w.addChannel('c2', own('c2'))
    w.secrets.set(own('c2'), { token: 'fixture-secret-data' })
    await w.reconciler.reconcile(w.host)

    const roleUpdate = w.calls.indexOf(`replace Role/${READER}`)
    const deploymentUpdate = w.calls.indexOf(`replace Deployment/${READER}`)
    expect(roleUpdate).toBeGreaterThanOrEqual(0)
    expect(deploymentUpdate).toBeGreaterThanOrEqual(0)
    expect(roleUpdate).toBeLessThan(deploymentUpdate)
    expect(w.secretRule()?.resourceNames).toEqual([own('c1'), own('c2')])
  })

  it('a cache change during a pass waits for the next pass', async () => {
    const w = createWorld()
    w.secrets.set(own('c1'), { token: 'fixture-secret-data' })
    // The Host's first channel arrives while the pass is inside the RBAC step,
    // after the snapshot was taken.
    const storeRead = w.rbacApi.readNamespacedRole.getMockImplementation()!
    let added = false
    w.rbacApi.readNamespacedRole.mockImplementation(async (req: Obj) => {
      if (req.name === READER && !added) {
        added = true
        w.addChannel('c1', own('c1'))
      }
      return storeRead(req)
    })

    await w.reconciler.reconcile(w.host)

    expect(added).toBe(true)
    expect(w.objects.get(`Deployment/${READER}`)?.spec.replicas).toBe(0)
    expect(w.secretRule()).toBeUndefined()

    await w.reconciler.reconcile(w.host)

    expect(w.objects.get(`Deployment/${READER}`)?.spec.replicas).toBe(1)
    expect(w.secretRule()?.resourceNames).toEqual([own('c1')])
  })

  it.each([
    ['ServiceAccount', 'coreApi', 'readNamespacedServiceAccount'],
    ['Role', 'rbacApi', 'readNamespacedRole'],
    ['RoleBinding', 'rbacApi', 'readNamespacedRoleBinding'],
  ] as const)(
    'a Host deleted while its reader %s is read gets no further reader object',
    async (kind, api, method) => {
      const w = createWorld()
      w.addChannel('c1', own('c1'))
      w.secrets.set(own('c1'), { token: 'fixture-secret-data' })
      const read = (w[api] as Obj)[method]
      const storeRead = read.getMockImplementation()!
      read.mockImplementation(async (req: Obj) => {
        if (req.name === READER) w.reconciler.setResolveCurrentHost(() => undefined)
        return storeRead(req)
      })

      await expect(w.reconciler.reconcile(w.host)).rejects.toThrow('Host identity changed before')

      // Liveness witness: the pass reached this object and found it missing.
      const readAt = w.calls.indexOf(`read ${kind}/${READER}`)
      expect(readAt).toBeGreaterThanOrEqual(0)
      expect(w.calls.slice(readAt).filter(c => c.startsWith('create '))).toEqual([])
      expect(w.objects.has(`${kind}/${READER}`)).toBe(false)
      expect(w.objects.has(`Deployment/${READER}`)).toBe(false)
    }
  )

  it('cache not authoritative', async () => {
    const w = createWorld()
    w.addChannel('c1', own('c1'))
    w.synced.current = false
    const enqueue = vi.spyOn(w.reconciler as any, 'enqueueControllerError')
    const service = vi.spyOn(w.reconciler as any, 'reconcileChannelReaderService')
    // The Host's runtime-token scope was observed before the cache was lost, so
    // the token step does not hold the pass before the reader block.
    vi.spyOn(w.reconciler as any, 'provisionRuntimeTokenRevision').mockResolvedValue({
      revision: 'runtime-revision',
      scopeHash: (HostReconciler as any).runtimeTokenScopeHash(w.host, true),
    })

    await w.reconciler.reconcile(w.host)

    expect(w.syncedSpy).toHaveBeenCalled()
    expect(service).toHaveBeenCalledOnce()
    for (const kind of ['ServiceAccount', 'Role', 'RoleBinding', 'Deployment']) {
      expect(w.writes(kind)).toEqual([])
    }
    // The Host runtime itself is healthy: only its channel-reader waits.
    expect(w.reconciler.getStatus(H)?.message).toBe('Running')
    expect(w.reconciler.getStatus(H)?.channelReader).toMatchObject({
      ready: false,
      message: WAITING,
    })
    expect(enqueue.mock.calls.map(([, reason]) => reason)).not.toContain(
      'channel_reader_reconcile_failed'
    )
  })

  it('a Service failure while waiting for the inventory stays loud', async () => {
    const w = createWorld()
    w.addChannel('c1', own('c1'))
    w.synced.current = false
    const enqueue = vi.spyOn(w.reconciler as any, 'enqueueControllerError')
    const service = vi.spyOn(w.reconciler as any, 'reconcileChannelReaderService')
    vi.spyOn(w.reconciler as any, 'provisionRuntimeTokenRevision').mockResolvedValue({
      revision: 'runtime-revision',
      scopeHash: (HostReconciler as any).runtimeTokenScopeHash(w.host, true),
    })
    const serviceRead = w.coreApi.readNamespacedService.getMockImplementation()
    w.coreApi.readNamespacedService.mockImplementation(async (req: Obj, ...rest: unknown[]) => {
      if (req.namespace === NS && req.name === READER) throw apiError(500)
      return serviceRead ? serviceRead(req, ...rest) : {}
    })

    await expect(w.reconciler.reconcile(w.host)).rejects.toThrow(
      `Failed to converge channel-reader resources for Host "${H}"`
    )

    expect(service).toHaveBeenCalledOnce()
    expect(w.coreApi.readNamespacedService).toHaveBeenCalledWith(
      expect.objectContaining({ name: READER, namespace: NS })
    )
    expect(w.calls.filter(c => /(ServiceAccount|Role|RoleBinding|Deployment)\//.test(c))).toEqual(
      []
    )
    expect(w.reconciler.getStatus(H)?.channelReader).toMatchObject({
      ready: false,
      message: WAITING,
    })
    expect(w.reconciler.getStatus(H)?.message).toBe('channel-reader: HTTP 500')
    expect(
      enqueue.mock.calls.filter(([, reason]) => reason === 'channel_reader_reconcile_failed')
    ).toHaveLength(1)
  })

  it('foreign SA refused', async () => {
    const w = createWorld()
    w.addChannel('c1', own('c1'))
    w.objects.set(`ServiceAccount/${READER}`, {
      metadata: { name: READER, namespace: NS, resourceVersion: '5', labels: {} },
    })
    const enqueue = vi.spyOn(w.reconciler as any, 'enqueueControllerError')

    await expect(w.reconciler.reconcile(w.host)).rejects.toThrow(
      `Failed to converge channel-reader resources for Host "${H}"`
    )
    expect(w.reconciler.getStatus(H)?.message).toContain(
      `channel-reader ServiceAccount "${NS}/${READER}" is not HCC-owned`
    )

    expect(w.calls).toContain(`read ServiceAccount/${READER}`)
    for (const kind of ['Role', 'RoleBinding', 'Deployment']) {
      expect(w.writes(kind)).toEqual([])
    }
    expect(enqueue.mock.calls.map(([, reason]) => reason)).toContain(
      'channel_reader_reconcile_failed'
    )
  })

  it('a reader ServiceAccount recreated without HCC labels is refused on the next pass', async () => {
    const w = createWorld()
    w.addChannel('c1', own('c1'))
    w.secrets.set(own('c1'), { token: 'fixture-secret-data' })
    await w.reconciler.reconcile(w.host)
    w.objects.set(`ServiceAccount/${READER}`, {
      metadata: { name: READER, namespace: NS, resourceVersion: '77', labels: {} },
    })
    w.calls.length = 0

    await expect(w.reconciler.reconcile(w.host)).rejects.toThrow(
      `Failed to converge channel-reader resources for Host "${H}"`
    )

    expect(w.calls).toContain(`read ServiceAccount/${READER}`)
    expect(w.reconciler.getStatus(H)?.message).toContain(
      `channel-reader ServiceAccount "${NS}/${READER}" is not HCC-owned`
    )
    for (const kind of ['Role', 'RoleBinding', 'Deployment']) {
      expect(w.writes(kind)).toEqual([])
    }
    expect(w.objects.get(`RoleBinding/${READER}`)?.subjects).toEqual([
      { kind: 'ServiceAccount', name: READER, namespace: NS },
    ])
  })

  it('RB with other roleRef refused', async () => {
    const w = createWorld()
    await w.reconciler.reconcile(w.host)
    const binding = w.objects.get(`RoleBinding/${READER}`)!
    binding.roleRef = { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: 'other' }
    const before = structuredClone(binding)
    w.calls.length = 0

    await expect(w.reconciler.reconcile(w.host)).rejects.toThrow(
      `Failed to converge channel-reader resources for Host "${H}"`
    )
    expect(w.reconciler.getStatus(H)?.message).toContain('roleRef differs')

    expect(w.calls).toContain(`read RoleBinding/${READER}`)
    expect(w.objects.get(`RoleBinding/${READER}`)).toEqual(before)
    expect(w.writes('RoleBinding')).toEqual([])
  })

  it('a reader RBAC failure leaves the Deployment untouched', async () => {
    const w = createWorld()
    w.addChannel('c1', own('c1'))
    w.failNext(`create Role/${READER}`, apiError(500))

    await expect(w.reconciler.reconcile(w.host)).rejects.toThrow()

    expect(w.calls).toContain(`create Role/${READER}`)
    expect(w.writes('Deployment')).toEqual([])
  })

  it('Role replace re-read finds a relabelled or deleted Role', async () => {
    for (const change of ['relabel', 'delete'] as const) {
      const w = createWorld()
      w.addChannel('c1', own('c1'))
      w.secrets.set(own('c1'), { token: 'fixture-secret-data' })
      await w.reconciler.reconcile(w.host)
      w.addChannel('c2', own('c2'))
      w.calls.length = 0
      const deploymentWritesBefore = w.writes('Deployment').length
      // The first replace of the reader Role loses a race: the Role changes under it.
      const storeReplace = w.rbacApi.replaceNamespacedRole.getMockImplementation()!
      let raced = false
      w.rbacApi.replaceNamespacedRole.mockImplementation(async (req: Obj) => {
        if (req.name !== READER || raced) return storeReplace(req)
        raced = true
        w.calls.push(`replace Role/${READER}`)
        if (change === 'relabel') {
          const live = w.objects.get(`Role/${READER}`)!
          live.metadata.labels = { 'clerum.io/host': 'other-host' }
          live.metadata.resourceVersion = '999'
        } else {
          w.objects.delete(`Role/${READER}`)
        }
        throw apiError(409)
      })

      await expect(w.reconciler.reconcile(w.host)).rejects.toThrow()

      expect(w.calls.filter(c => c === `read Role/${READER}`)).toHaveLength(2)
      expect(w.calls.filter(c => c === `replace Role/${READER}`)).toHaveLength(1)
      expect(w.writes('Deployment')).toHaveLength(deploymentWritesBefore)
    }
  })

  it('RoleBinding replace re-read finds a relabelled or deleted RoleBinding', async () => {
    for (const change of ['relabel', 'delete'] as const) {
      const w = createWorld()
      w.addChannel('c1', own('c1'))
      w.secrets.set(own('c1'), { token: 'fixture-secret-data' })
      await w.reconciler.reconcile(w.host)
      // Drifted subjects make the next pass replace the binding.
      w.objects.get(`RoleBinding/${READER}`)!.subjects = []
      w.calls.length = 0
      const deploymentWritesBefore = w.writes('Deployment').length
      const storeReplace = w.rbacApi.replaceNamespacedRoleBinding.getMockImplementation()!
      let raced = false
      w.rbacApi.replaceNamespacedRoleBinding.mockImplementation(async (req: Obj) => {
        if (req.name !== READER || raced) return storeReplace(req)
        raced = true
        w.calls.push(`replace RoleBinding/${READER}`)
        if (change === 'relabel') {
          const live = w.objects.get(`RoleBinding/${READER}`)!
          live.metadata.labels = { 'clerum.io/host': 'other-host' }
          live.metadata.resourceVersion = '999'
        } else {
          w.objects.delete(`RoleBinding/${READER}`)
        }
        throw apiError(409)
      })

      await expect(w.reconciler.reconcile(w.host)).rejects.toThrow()

      expect(w.calls.filter(c => c === `read RoleBinding/${READER}`)).toHaveLength(2)
      expect(w.calls.filter(c => c === `replace RoleBinding/${READER}`)).toHaveLength(1)
      expect(w.writes('Deployment')).toHaveLength(deploymentWritesBefore)
    }
  })

  it('delete collects failures', async () => {
    const w = createWorld()
    await w.reconciler.reconcile(w.host)
    w.calls.length = 0
    w.reconciler.setResolveCurrentHost(() => undefined)
    w.failNext(`delete Role/${READER}`, apiError(500))

    await expect(w.reconciler.reconcileDelete(H, 'mcp-host')).rejects.toThrow()

    expect(w.calls.filter(c => c.startsWith('delete '))).toEqual([
      `delete Deployment/${READER}`,
      `delete RoleBinding/${READER}`,
      `delete Role/${READER}`,
      `delete ServiceAccount/${READER}`,
    ])
    expect(w.objects.has(`Role/${READER}`)).toBe(true)
    expect(w.objects.has(`ServiceAccount/${READER}`)).toBe(false)
  })

  it('existing Host upgrades', async () => {
    const w = createWorld()
    w.addChannel('c1')
    const legacy = (w.reconciler as any).buildChannelReaderDeployment(w.host, '', 1)
    legacy.spec.template.spec.serviceAccountName = 'clerum-channel-reader'
    legacy.metadata.resourceVersion = '7'
    w.objects.set(`Deployment/${READER}`, legacy)

    await w.reconciler.reconcile(w.host)

    expect(w.calls).toContain(`read Deployment/${READER}`)
    expect(w.calls).toContain(`replace Deployment/${READER}`)
    expect(w.objects.get(`Deployment/${READER}`)?.spec.template.spec.serviceAccountName).toBe(
      READER
    )
  })

  it('delete removes reader RBAC', async () => {
    const w = createWorld()
    await w.reconciler.reconcile(w.host)
    w.calls.length = 0
    // The Host is gone from the watch inventory.
    w.reconciler.setResolveCurrentHost(() => undefined)

    await w.reconciler.reconcileDelete(H, 'mcp-host')

    const deletes = w.calls.filter(c => c.startsWith('delete '))
    expect(deletes).toEqual([
      `delete Deployment/${READER}`,
      `delete RoleBinding/${READER}`,
      `delete Role/${READER}`,
      `delete ServiceAccount/${READER}`,
    ])
    for (const kind of ['Deployment', 'RoleBinding', 'Role', 'ServiceAccount']) {
      expect(w.objects.has(`${kind}/${READER}`)).toBe(false)
    }
  })
})

describe('channel-reader revision patch path', () => {
  it('the revision patch path stops when reader RBAC fails', async () => {
    for (const code of [500, 404]) {
      const w = createWorld()
      w.addChannel('c1', own('c1'))
      w.secrets.set(own('c1'), { token: 'fixture-secret-data' })
      await w.reconciler.reconcile(w.host)
      w.objects.delete(`ServiceAccount/${READER}`)
      w.calls.length = 0
      errorLog.mockClear()
      // A 404 here is a create in a missing namespace.
      w.failNext(`create ServiceAccount/${READER}`, apiError(code))

      await w.reconciler.patchChannelReaderRevisionAnnotation(H)

      expect(w.calls).toContain(`create ServiceAccount/${READER}`)
      expect(w.calls.filter(c => c.startsWith('patch Deployment/'))).toEqual([])
      const line = errorLog.mock.calls.find(([message]) =>
        String(message).includes('Failed to ensure channel-reader RBAC')
      )
      expect(line?.[1]).toMatchObject({
        deployment: READER,
        err: expect.objectContaining({ code }),
      })
    }
  })

  it('the revision patch path waits for the cache', async () => {
    const w = createWorld()
    w.addChannel('c1', own('c1'))
    await w.reconciler.reconcile(w.host)
    w.synced.current = false
    w.calls.length = 0

    await w.reconciler.patchChannelReaderRevisionAnnotation(H)

    expect(w.syncedSpy).toHaveBeenCalled()
    expect(w.calls).toEqual([])
    expect(
      warnLog.mock.calls.filter(([message]) =>
        String(message).includes('CommunicationChannel inventory not authoritative')
      )
    ).toHaveLength(1)
  })

  it('a revision patch without a Deployment ends before any write', async () => {
    const w = createWorld()
    w.addChannel('c1', own('c1'))
    w.secrets.set(own('c1'), { token: 'fixture-secret-data' })
    await w.reconciler.reconcile(w.host)
    w.objects.delete(`Deployment/${READER}`)
    w.objects.delete(`Role/${READER}`)
    w.calls.length = 0
    const infoLog = vi.spyOn(HostContextLogger.prototype, 'info')

    await expect(w.reconciler.patchChannelReaderRevisionAnnotation(H)).resolves.toBeUndefined()

    expect(w.calls).toContain(`read Deployment/${READER}`)
    expect(w.calls.filter(c => /^(create|replace|patch|delete) /.test(c))).toEqual([])
    expect(w.objects.has(`Role/${READER}`)).toBe(false)
    expect(
      infoLog.mock.calls.filter(
        ([message]) => message === 'No channel-reader Deployment; skipping revision patch'
      )
    ).toEqual([[expect.any(String), { deployment: READER }]])
  })

  it('a revision patch whose Deployment read fails is logged and writes nothing', async () => {
    const w = createWorld()
    w.addChannel('c1', own('c1'))
    w.secrets.set(own('c1'), { token: 'fixture-secret-data' })
    await w.reconciler.reconcile(w.host)
    w.calls.length = 0
    errorLog.mockClear()
    w.failNext(`read Deployment/${READER}`, apiError(500))

    await expect(w.reconciler.patchChannelReaderRevisionAnnotation(H)).resolves.toBeUndefined()

    expect(w.calls).toContain(`read Deployment/${READER}`)
    expect(errorLog.mock.calls).toEqual([
      [
        'Failed to reconcile channel-reader credentials-revision',
        { deployment: READER, err: expect.objectContaining({ code: 500 }) },
      ],
    ])
    expect(
      w.calls.filter(c => / (ServiceAccount|Role|RoleBinding)\//.test(c) || c.includes(' status '))
    ).toEqual([])
    expect(w.calls.filter(c => c.startsWith('patch Deployment/'))).toEqual([])
  })

  it('the revision patch path makes no RBAC call for an unadmitted Host', async () => {
    const w = createWorld()
    w.addChannel('c1', own('c1'))
    const resolve = vi.fn(() => undefined)
    w.reconciler.setResolveCurrentHost(resolve)

    await w.reconciler.patchChannelReaderRevisionAnnotation(H)

    expect(resolve).toHaveBeenCalledWith(H)
    expect(w.calls).toEqual([])
  })

  it('a Secret event alone updates the condition', async () => {
    const w = createWorld()
    w.addChannel('c1', own('c1'))
    w.secrets.set(own('c1'), { token: 'fixture-secret-data' })
    await w.reconciler.reconcile(w.host)
    expect(w.condition('c1')?.reason).toBe('SecretFound')
    const reconcileCore = vi.spyOn(w.reconciler as any, 'reconcileCore')

    w.secrets.delete(own('c1'))
    await w.reconciler.patchChannelReaderRevisionAnnotation(H)
    expect(w.calls).toContain(`patch Deployment/${READER}`)
    expect(w.condition('c1')).toMatchObject({ status: 'False', reason: 'SecretNotFound' })
    expect(await gauge()).toBe(1)

    w.secrets.set(own('c1'), { token: 'fixture-secret-data' })
    await w.reconciler.patchChannelReaderRevisionAnnotation(H)
    expect(w.condition('c1')).toMatchObject({ status: 'True', reason: 'SecretFound' })
    expect(await gauge()).toBe(0)

    // The same when the Deployment patch answers 404.
    w.secrets.delete(own('c1'))
    w.failNext(`patch Deployment/${READER}`, apiError(404))
    await w.reconciler.patchChannelReaderRevisionAnnotation(H)
    expect(w.condition('c1')).toMatchObject({ status: 'False', reason: 'SecretNotFound' })
    expect(await gauge()).toBe(1)
    expect(reconcileCore).not.toHaveBeenCalled()
  })

  it('a revision patch with a foreign ref', async () => {
    const patchWorld = () => {
      const w = createWorld()
      w.addChannel('c1', 'cc-c1-credentials')
      w.addChannel('c2', FOREIGN)
      w.secrets.set('cc-c1-credentials', { token: 'fixture-secret-data' })
      w.secrets.set(FOREIGN, { token: 'fixture-secret-data' })
      const deployment = (w.reconciler as any).buildChannelReaderDeployment(w.host, '', 2)
      deployment.metadata.resourceVersion = '1'
      w.objects.set(`Deployment/${READER}`, deployment)
      return w
    }

    const complete = patchWorld()
    await complete.reconciler.patchChannelReaderRevisionAnnotation(H)
    expect(complete.calls).toContain(`patch Deployment/${READER}`)
    expect(complete.secretRule()?.resourceNames).toEqual(['cc-c1-credentials'])
    expect(complete.condition('c1')).toMatchObject({ status: 'True', reason: 'SecretFound' })
    expect(complete.condition('c2')).toMatchObject({
      status: 'False',
      reason: 'ReaderAccessNotGranted',
      message: foreignMessage('c2', FOREIGN),
    })

    // The revision computation throws: the turn ends before the conditions.
    const unread = patchWorld()
    unread.failNext('read Secret/cc-c1-credentials', apiError(503))
    await unread.reconciler.patchChannelReaderRevisionAnnotation(H)
    expect(unread.calls).toContain('read Secret/cc-c1-credentials')
    expect(unread.condition('c1')).toBeUndefined()
    expect(unread.condition('c2')).toBeUndefined()
    expect(unread.customApi.patchNamespacedCustomObjectStatus).not.toHaveBeenCalled()

    // The Deployment patch throws after the Secret reads: every verdict is known.
    const unpatched = patchWorld()
    unpatched.failNext(`patch Deployment/${READER}`, apiError(500))
    await unpatched.reconciler.patchChannelReaderRevisionAnnotation(H)
    expect(unpatched.calls).toContain(`patch Deployment/${READER}`)
    expect(unpatched.revision()).toBeUndefined()
    expect(unpatched.condition('c1')).toMatchObject({ status: 'True', reason: 'SecretFound' })
    expect(unpatched.condition('c2')).toMatchObject({
      status: 'False',
      reason: 'ReaderAccessNotGranted',
      message: foreignMessage('c2', FOREIGN),
    })
  })
})

describe('CommunicationChannel SecretResolved condition', () => {
  const found = (name: string) =>
    `Secret "${NS}/${name}" is available to the channel reader of Host "${H}".`

  it('CC conditions for found, missing and unreferenced Secrets', async () => {
    for (const lane of ['reconcile', 'patch'] as const) {
      const w = createWorld()
      w.addChannel('c1', own('c1'))
      w.addChannel('c2', own('c2'))
      w.addChannel('c3')
      w.secrets.set(own('c1'), { token: 'fixture-secret-data' })
      if (lane === 'patch') {
        w.objects.set(
          `Deployment/${READER}`,
          (w.reconciler as any).buildChannelReaderDeployment(w.host, '', 3)
        )
        w.objects.get(`Deployment/${READER}`)!.metadata.resourceVersion = '1'
        await w.reconciler.patchChannelReaderRevisionAnnotation(H)
      } else {
        await w.reconciler.reconcile(w.host)
      }

      expect(w.condition('c1')).toMatchObject({
        status: 'True',
        reason: 'SecretFound',
        message: found(own('c1')),
      })
      expect(w.condition('c2')).toMatchObject({
        status: 'False',
        reason: 'SecretNotFound',
        message: `Secret "${NS}/cc-c2-credentials" was not found for Host "${H}".`,
      })
      expect(w.condition('c3')).toMatchObject({
        status: 'True',
        reason: 'NoSecretRef',
        message: `No credentials Secret is referenced; the channel reader of Host "${H}" needs none.`,
      })
      expect(await gauge()).toBe(1)
      expect(w.calls.filter(c => c.startsWith('get status '))).toHaveLength(3)
      expect(w.calls.filter(c => c.startsWith('patch status '))).toHaveLength(3)
      for (const call of w.customApi.patchNamespacedCustomObjectStatus.mock.calls) {
        expect(call[0].body[1]).toMatchObject({ op: 'add', path: '/status' })
      }
    }
  })

  it('a later changed verdict replaces only the conditions', async () => {
    const w = createWorld()
    w.addChannel('c1', own('c1'))
    w.secrets.set(own('c1'), { token: 'fixture-secret-data' })
    await w.reconciler.reconcile(w.host)
    w.customApi.patchNamespacedCustomObjectStatus.mockClear()

    w.secrets.delete(own('c1'))
    await w.reconciler.reconcile(w.host)

    expect(w.customApi.patchNamespacedCustomObjectStatus).toHaveBeenCalledOnce()
    expect(w.customApi.patchNamespacedCustomObjectStatus.mock.calls[0][0].body[1]).toMatchObject({
      op: 'add',
      path: '/status/conditions',
    })
    expect(w.condition('c1')?.reason).toBe('SecretNotFound')
  })

  it('a reader RBAC failure gives no verdict for a channel with its own Secret', async () => {
    const w = createWorld()
    w.addChannel('c1', own('c1'))
    w.addChannel('c2')
    w.failNext(`create Role/${READER}`, apiError(500))

    await expect(w.reconciler.reconcile(w.host)).rejects.toThrow()

    expect(w.calls).toContain(`create Role/${READER}`)
    expect(w.condition('c1')).toBeUndefined()
    expect(w.condition('c2')?.reason).toBe('NoSecretRef')
    expect(await gauge()).toBeUndefined()

    // A second failing turn reads both and sends no patch.
    w.calls.length = 0
    w.failNext(`create Role/${READER}`, apiError(503))
    await expect(w.reconciler.reconcile(w.host)).rejects.toThrow()
    expect(w.calls).toContain(`create Role/${READER}`)
    expect(w.calls.filter(c => c.startsWith('get status '))).toEqual([
      'get status CommunicationChannel/c1',
      'get status CommunicationChannel/c2',
    ])
    expect(w.calls.filter(c => c.startsWith('patch status '))).toEqual([])
    expect(w.condition('c1')).toBeUndefined()
  })

  describe('a failed reader step and a stored verdict about something else', () => {
    const unknown = (name: string, host = H) => ({
      status: 'Unknown',
      reason: 'ReaderNotReconciled',
      message: `HCC could not set up the channel reader of Host "${host}", so it is not known whether the reader can use Secret "${NS}/${name}".`,
    })
    const turns = (w: ReturnType<typeof createWorld>, hostName: string) => {
      const host = hostName === H ? w.host : w.host2
      const roleKey = `Role/channel-reader-${hostName}`
      return {
        async fail() {
          const verb = w.objects.has(roleKey) ? 'replace' : 'create'
          w.calls.length = 0
          w.failNext(`${verb} ${roleKey}`, apiError(403))
          await expect(w.reconciler.reconcile(host)).rejects.toThrow()
          expect(w.calls).toContain(`${verb} ${roleKey}`)
          return w.calls.filter(c => c === 'patch status CommunicationChannel/c1').length
        },
        recover: () => w.reconciler.reconcile(host),
      }
    }

    it('a channel moved to a Host whose reader RBAC fails', async () => {
      const w = createWorld()
      w.addChannel('c1', own('c1'))
      w.secrets.set(own('c1'), { token: 'fixture-secret-data' })
      await w.reconciler.reconcile(w.host)
      expect(w.condition('c1')).toMatchObject({ status: 'True', message: found(own('c1')) })

      w.channels.get('c1')!.spec.hostRef = H2
      w.channels.get('c1')!.metadata.resourceVersion = '900'
      const beta = turns(w, H2)
      expect(await beta.fail()).toBe(1)
      expect(w.condition('c1')).toMatchObject(unknown(own('c1'), H2))
      expect(await gauge(H2)).toBeUndefined()

      // The same failure again leaves the condition as it is.
      expect(await beta.fail()).toBe(0)
      expect(w.calls).toContain('get status CommunicationChannel/c1')
      expect(w.condition('c1')).toMatchObject(unknown(own('c1'), H2))

      await beta.recover()
      expect(w.condition('c1')).toMatchObject({
        status: 'True',
        reason: 'SecretFound',
        message: `Secret "${NS}/${own('c1')}" is available to the channel reader of Host "${H2}".`,
      })
    })

    it.each([
      ['had none', undefined, 'NoSecretRef'],
      ['named another Secret', FOREIGN, 'ReaderAccessNotGranted'],
    ])('a channel that %s and now names its own', async (_title, before, storedReason) => {
      const w = createWorld()
      w.addChannel('c1', before)
      w.secrets.set(own('c1'), { token: 'fixture-secret-data' })
      await w.reconciler.reconcile(w.host)
      expect(w.condition('c1')?.reason).toBe(storedReason)

      w.channels.get('c1')!.spec.credentialsSecretRef = { name: own('c1') }
      w.channels.get('c1')!.metadata.resourceVersion = '900'
      const alpha = turns(w, H)
      expect(await alpha.fail()).toBe(1)
      expect(w.condition('c1')).toMatchObject(unknown(own('c1')))

      await alpha.recover()
      expect(w.condition('c1')).toMatchObject({ status: 'True', message: found(own('c1')) })
    })

    it('keeps a stored SecretNotFound for the same Host and Secret', async () => {
      const w = createWorld()
      w.addChannel('c1', own('c1'))
      await w.reconciler.reconcile(w.host)
      const stored = { ...w.condition('c1')! }
      expect(stored.reason).toBe('SecretNotFound')

      // A second channel changes the Role, so this turn writes it.
      w.addChannel('c2', own('c2'))
      expect(await turns(w, H).fail()).toBe(0)
      expect(w.calls).toContain('get status CommunicationChannel/c1')
      expect(w.condition('c1')).toEqual(stored)
    })
  })

  it('a reader RBAC failure with a foreign ref', async () => {
    const w = createWorld()
    w.addChannel('c1', 'cc-c1-credentials')
    w.addChannel('c2', FOREIGN)
    channelReaderCredentialsUnavailable.set({ host: H }, 7)
    w.failNext(`create Role/${READER}`, apiError(500))

    await expect(w.reconciler.reconcile(w.host)).rejects.toThrow()

    expect(w.reconciler.getStatus(H)?.message).toBe('channel-reader: HTTP 500')
    expect(w.condition('c1')).toBeUndefined()
    expect(w.condition('c2')).toMatchObject({
      status: 'False',
      reason: 'ReaderAccessNotGranted',
      message: foreignMessage('c2', FOREIGN),
    })
    expect(await gauge()).toBe(7)
  })

  it('a reader RBAC failure keeps the stored verdicts and the gauge', async () => {
    const w = createWorld()
    w.addChannel('c1', own('c1'))
    w.addChannel('c2', FOREIGN)
    w.secrets.set(own('c1'), { token: 'fixture-secret-data' })
    await w.reconciler.reconcile(w.host)
    expect(w.condition('c1')?.reason).toBe('SecretFound')

    // A new channel changes the Role, and that Role write fails.
    w.addChannel('c3', own('c3'))
    w.secrets.set(own('c3'), { token: 'fixture-secret-data' })
    channelReaderCredentialsUnavailable.set({ host: H }, 7)
    w.calls.length = 0
    warnLog.mockClear()
    w.failNext(`replace Role/${READER}`, apiError(500))

    await expect(w.reconciler.reconcile(w.host)).rejects.toThrow()

    expect(w.calls).toContain(`replace Role/${READER}`)
    expect(w.reconciler.getStatus(H)?.message).toBe('channel-reader: HTTP 500')
    expect(
      warnLog.mock.calls.filter(([message]) => String(message).includes(UNRESOLVED))
    ).toHaveLength(1)
    // The stored Role still grants c1's Secret.
    expect(w.secretRule()?.resourceNames).toEqual([own('c1')])
    expect(w.condition('c1')).toMatchObject({ status: 'True', reason: 'SecretFound' })
    expect(w.calls).not.toContain('patch status CommunicationChannel/c1')
    expect(w.condition('c3')).toBeUndefined()
    expect(w.condition('c2')).toMatchObject({
      status: 'False',
      reason: 'ReaderAccessNotGranted',
      message: foreignMessage('c2', FOREIGN),
    })
    expect(await gauge()).toBe(7)
  })

  it('a revision patch turn whose reader RBAC fails writes no condition', async () => {
    const w = createWorld()
    w.addChannel('c1', own('c1'))
    w.addChannel('c2', FOREIGN)
    w.secrets.set(own('c1'), { token: 'fixture-secret-data' })
    await w.reconciler.reconcile(w.host)
    expect(w.objects.has(`Deployment/${READER}`)).toBe(true)

    w.addChannel('c3', own('c3'))
    channelReaderCredentialsUnavailable.set({ host: H }, 7)
    w.calls.length = 0
    errorLog.mockClear()
    w.failNext(`replace Role/${READER}`, apiError(500))

    await w.reconciler.patchChannelReaderRevisionAnnotation(H)

    expect(w.calls).toContain(`replace Role/${READER}`)
    expect(errorLog.mock.calls).toEqual([
      [
        'Failed to ensure channel-reader RBAC; skipping revision patch',
        { deployment: READER, err: expect.objectContaining({ code: 500 }) },
      ],
    ])
    expect(w.calls.filter(c => c.includes(' status '))).toEqual([])
    expect(w.calls.filter(c => c.startsWith('patch Deployment/'))).toEqual([])
    expect(await gauge()).toBe(7)
  })

  it('no condition without the inventory', async () => {
    const w = createWorld()
    w.addChannel('c1', own('c1'))
    w.synced.current = false
    channelReaderCredentialsUnavailable.set({ host: H }, 4)
    // A retained runtime-token scope lets the reconcile reach the reader block.
    vi.spyOn(w.reconciler as any, 'provisionRuntimeTokenRevision').mockResolvedValue({
      revision: 'runtime-revision',
      scopeHash: (HostReconciler as any).runtimeTokenScopeHash(w.host, true),
    })

    await w.reconciler.reconcile(w.host)
    expect(w.reconciler.getStatus(H)?.channelReader?.message).toBe(WAITING)
    await w.reconciler.patchChannelReaderRevisionAnnotation(H)
    expect(
      warnLog.mock.calls.filter(([message]) =>
        String(message).includes('CommunicationChannel inventory not authoritative')
      )
    ).toHaveLength(1)
    const resolve = vi.fn(() => undefined)
    w.reconciler.setResolveCurrentHost(resolve)
    w.synced.current = true
    await w.reconciler.patchChannelReaderRevisionAnnotation(H)

    expect(w.syncedSpy).toHaveBeenCalled()
    expect(resolve).toHaveBeenCalledWith(H)
    expect(w.customApi.getNamespacedCustomObjectStatus).not.toHaveBeenCalled()
    expect(w.customApi.patchNamespacedCustomObjectStatus).not.toHaveBeenCalled()
    expect(await gauge()).toBe(4)
  })

  it('gauge follows unchanged conditions', async () => {
    for (const lane of ['reconcile', 'patch'] as const) {
      const w = createWorld()
      w.addChannel('c1', own('c1'))
      w.addChannel('c2', own('c2'))
      w.secrets.set(own('c1'), { token: 'fixture-secret-data' })
      await w.reconciler.reconcile(w.host)
      channelReaderCredentialsUnavailable.reset()
      w.calls.length = 0

      if (lane === 'patch') await w.reconciler.patchChannelReaderRevisionAnnotation(H)
      else await w.reconciler.reconcile(w.host)

      expect(w.calls.filter(c => c.startsWith('get status '))).toHaveLength(2)
      expect(w.calls.filter(c => c.startsWith('patch status '))).toEqual([])
      expect(await gauge()).toBe(1)
    }
  })

  it('a deleted or moved CC', async () => {
    const w = createWorld()
    w.addChannel('c1', own('c1'))
    w.addChannel('c2', own('c2'))
    await w.reconciler.reconcile(w.host)
    expect(await gauge(H)).toBe(2)

    // Deleted: the Host's next turn makes no status call for it and recounts.
    w.channels.delete('c2')
    w.calls.length = 0
    await w.reconciler.reconcile(w.host)
    expect(w.calls).toContain('get status CommunicationChannel/c1')
    expect(w.calls.filter(c => c.endsWith(' status CommunicationChannel/c2'))).toEqual([])
    expect(await gauge(H)).toBe(1)

    // Moved: the old Host recounts without it, the new Host writes its condition.
    w.channels.get('c1')!.spec.hostRef = H2
    w.channels.get('c1')!.metadata.resourceVersion = '900'
    w.calls.length = 0
    await w.reconciler.reconcile(w.host)
    expect(w.calls).toContain(`read Role/${READER}`)
    expect(w.calls.filter(c => c.includes(' status CommunicationChannel/'))).toEqual([])
    expect(await gauge(H)).toBe(0)

    await w.reconciler.reconcile(w.host2)
    expect(w.calls).toContain(`create Role/channel-reader-${H2}`)
    expect(w.condition('c1')).toMatchObject({
      status: 'False',
      reason: 'SecretNotFound',
      message: `Secret "${NS}/cc-c1-credentials" was not found for Host "${H2}".`,
    })
    expect(await gauge(H2)).toBe(1)
    expect(await gauge(H)).toBe(0)
  })

  it('a newer CC spec wins', async () => {
    // Moved to another Host after the snapshot and before the status read.
    const moved = createWorld()
    moved.addChannel('c1', own('c1'))
    moved.secrets.set(own('c1'), { token: 'fixture-secret-data' })
    const realGet = moved.customApi.getNamespacedCustomObjectStatus.getMockImplementation()!
    moved.customApi.getNamespacedCustomObjectStatus.mockImplementationOnce(async (req: Obj) => {
      moved.channels.get('c1')!.spec.hostRef = 'other-host'
      return realGet(req)
    })
    await moved.reconciler.reconcile(moved.host)
    expect(moved.calls).toContain('get status CommunicationChannel/c1')
    expect(moved.calls).not.toContain('patch status CommunicationChannel/c1')
    expect(moved.condition('c1')).toBeUndefined()

    // Secret renamed between the status read and the patch: the patch answers 422
    // and the next read sees the newer spec, so no verdict of the old spec lands.
    const renamed = createWorld()
    renamed.addChannel('c1', own('c1'))
    renamed.secrets.set(own('c1'), { token: 'fixture-secret-data' })
    renamed.secrets.set(FOREIGN, { token: 'fixture-secret-data' })
    const realPatch = renamed.customApi.patchNamespacedCustomObjectStatus.getMockImplementation()!
    renamed.customApi.patchNamespacedCustomObjectStatus.mockImplementationOnce(async (req: Obj) => {
      const live = renamed.channels.get('c1')!
      live.spec.credentialsSecretRef = { name: FOREIGN }
      live.metadata.resourceVersion = `${live.metadata.resourceVersion}-renamed`
      return realPatch(req)
    })
    await renamed.reconciler.reconcile(renamed.host)
    expect(
      renamed.calls.filter(c => c === 'get status CommunicationChannel/c1').length
    ).toBeGreaterThanOrEqual(2)
    expect(renamed.calls.filter(c => c === 'patch status CommunicationChannel/c1')).toHaveLength(1)
    expect(renamed.condition('c1')).toBeUndefined()

    // The rename's own turn stores the verdict of the newer spec.
    await renamed.reconciler.reconcile(renamed.host)
    expect(renamed.condition('c1')).toMatchObject({
      status: 'False',
      reason: 'ReaderAccessNotGranted',
      message: foreignMessage('c1', FOREIGN),
    })
  })

  it('Host removal clears the gauge', async () => {
    const w = createWorld()
    w.addChannel('c1', own('c1'))
    await w.reconciler.reconcile(w.host)
    expect(await gauge()).toBe(1)
    const deleteBundle = vi.spyOn(w.reconciler as any, 'deleteHostRuntimeResources')
    w.reconciler.setResolveCurrentHost(() => undefined)
    w.calls.length = 0
    // One reader delete fails; the series is still gone.
    w.failNext(`delete Role/${READER}`, apiError(500))

    await expect(w.reconciler.reconcileDelete(H, 'mcp-host')).rejects.toThrow()

    expect(w.calls).toContain(`delete Role/${READER}`)
    expect(deleteBundle.mock.calls[0]?.slice(0, 2)).toEqual([H, 'mcp-host'])
    expect(await gauge()).toBeUndefined()
    expect(w.calls.filter(c => c.includes(' status '))).toEqual([])

    // A revision patch turn of a re-admitted Host finds no Deployment: the
    // series stays gone until a Host reconcile creates one.
    w.reconciler.setResolveCurrentHost(() => w.host)
    w.calls.length = 0
    await w.reconciler.patchChannelReaderRevisionAnnotation(H)
    expect(w.calls).toContain(`read Deployment/${READER}`)
    expect(await gauge()).toBeUndefined()
    expect(w.calls.filter(c => c.includes(' status '))).toEqual([])
  })

  it('Host Secret missing removes reader RBAC and the revision patch does not recreate it', async () => {
    const w = createWorld()
    w.addChannel('c1', own('c1'))
    w.secrets.set(own('c1'), { token: 'fixture-secret-data' })
    await w.reconciler.reconcile(w.host)
    expect(w.objects.has(`Role/${READER}`)).toBe(true)
    expect(await gauge()).toBe(0)
    const deleteBundle = vi.spyOn(w.reconciler as any, 'deleteHostRuntimeResources')
    const secretRead = w.coreApi.readNamespacedSecret.getMockImplementation()!
    w.coreApi.readNamespacedSecret.mockImplementation(async (req: Obj, ...rest: unknown[]) => {
      if (req.name === 'host-secret') throw apiError(404)
      return secretRead(req, ...rest)
    })
    w.calls.length = 0

    await w.reconciler.reconcile(w.host)

    expect(deleteBundle).toHaveBeenCalledOnce()
    expect(w.calls).toEqual(
      expect.arrayContaining([
        `delete ServiceAccount/${READER}`,
        `delete Role/${READER}`,
        `delete RoleBinding/${READER}`,
      ])
    )
    for (const kind of ['ServiceAccount', 'Role', 'RoleBinding']) {
      expect(w.objects.has(`${kind}/${READER}`)).toBe(false)
    }
    expect(await gauge()).toBeUndefined()
    expect(w.calls.filter(c => c.includes(' status '))).toEqual([])

    // The Deployment went with the bundle, so the revision patch turn has
    // nothing to roll and grants, records and publishes nothing.
    w.calls.length = 0
    await w.reconciler.patchChannelReaderRevisionAnnotation(H)

    expect(w.calls).toContain(`read Deployment/${READER}`)
    expect(w.calls.filter(c => /^create (ServiceAccount|Role|RoleBinding)\//.test(c))).toEqual([])
    expect(w.calls.filter(c => c.startsWith('patch Deployment/'))).toEqual([])
    expect(w.calls.filter(c => c.includes(' status '))).toEqual([])
    for (const kind of ['ServiceAccount', 'Role', 'RoleBinding']) {
      expect(w.objects.has(`${kind}/${READER}`)).toBe(false)
    }
    expect(await gauge()).toBeUndefined()
  })

  it('the orphan sweep clears the gauge', async () => {
    const w = createWorld()
    w.addChannel('c1', own('c1'))
    await w.reconciler.reconcile(w.host)
    expect(await gauge()).toBe(1)
    const deleteBundle = vi.spyOn(w.reconciler as any, 'deleteHostRuntimeResources')
    w.reconciler.setResolveCurrentHost(() => undefined)
    const listReaderAccounts = w.coreApi.listNamespacedServiceAccount.getMockImplementation()
    w.coreApi.listNamespacedServiceAccount.mockImplementation(
      async (req: Obj, ...rest: unknown[]) => {
        if (req.namespace === NS)
          return { items: [structuredClone(w.objects.get(`ServiceAccount/${READER}`))] }
        return listReaderAccounts ? listReaderAccounts(req, ...rest) : { items: [] }
      }
    )
    w.calls.length = 0

    await w.reconciler.fullReconcile([])

    expect(deleteBundle.mock.calls.map(([name]) => name)).toContain(H)
    expect(w.calls).toContain(`delete ServiceAccount/${READER}`)
    expect(await gauge()).toBeUndefined()
    expect(w.calls.filter(c => c.includes(' status '))).toEqual([])
  })

  it('an incomplete Host turn writes the foreign verdict only', async () => {
    const unresolvedWarnings = () =>
      warnLog.mock.calls.filter(([message]) => String(message).includes(UNRESOLVED))

    const w = createWorld()
    w.addChannel('c1', 'cc-c1-credentials')
    w.addChannel('c2', FOREIGN)
    w.secrets.set('cc-c1-credentials', { token: 'fixture-secret-data' })
    channelReaderCredentialsUnavailable.set({ host: H }, 7)
    w.failNext('read Secret/cc-c1-credentials', apiError(503))

    await expect(w.reconciler.reconcile(w.host)).rejects.toThrow()

    expect(w.calls).toContain('read Secret/cc-c1-credentials')
    expect(w.calls).toContain('patch status CommunicationChannel/c2')
    expect(w.condition('c2')).toMatchObject({
      status: 'False',
      reason: 'ReaderAccessNotGranted',
      message: foreignMessage('c2', FOREIGN),
    })
    expect(w.condition('c1')).toBeUndefined()
    expect(await gauge()).toBe(7)
    expect(unresolvedWarnings()).toHaveLength(1)

    // No channel waits for a Secret read, so there is nothing to warn about.
    const foreignOnly = createWorld()
    foreignOnly.addChannel('c2', FOREIGN)
    warnLog.mockClear()
    foreignOnly.failNext(`create Deployment/${READER}`, apiError(500))

    await expect(foreignOnly.reconciler.reconcile(foreignOnly.host)).rejects.toThrow()

    expect(foreignOnly.calls).toContain(`create Deployment/${READER}`)
    expect(foreignOnly.calls).toContain('patch status CommunicationChannel/c2')
    expect(foreignOnly.condition('c2')?.reason).toBe('ReaderAccessNotGranted')
    expect(unresolvedWarnings()).toEqual([])
  })

  it('no verdict when a Secret read fails', async () => {
    const w = createWorld()
    w.addChannel('c1', own('c1'))
    w.addChannel('c2')
    w.secrets.set(own('c1'), { token: 'fixture-secret-data' })
    channelReaderCredentialsUnavailable.set({ host: H }, 2)
    w.failNext('read Secret/cc-c1-credentials', apiError(503))

    await expect(w.reconciler.reconcile(w.host)).rejects.toThrow()

    expect(w.calls).toContain('read Secret/cc-c1-credentials')
    expect(w.condition('c1')).toBeUndefined()
    expect(w.calls).not.toContain('patch status CommunicationChannel/c1')
    expect(w.condition('c2')?.reason).toBe('NoSecretRef')
    expect(await gauge()).toBe(2)
    expect(
      warnLog.mock.calls.filter(([message]) => String(message).includes(UNRESOLVED))
    ).toHaveLength(1)

    // Revision patch path: the error goes to the existing catch and no status
    // call is made. The failed reconcile created no Deployment, so seed one.
    const deployment = (w.reconciler as any).buildChannelReaderDeployment(w.host, '', 2)
    deployment.metadata.resourceVersion = '1'
    w.objects.set(`Deployment/${READER}`, deployment)
    w.calls.length = 0
    w.customApi.getNamespacedCustomObjectStatus.mockClear()
    w.failNext('read Secret/cc-c1-credentials', apiError(503))
    await w.reconciler.patchChannelReaderRevisionAnnotation(H)
    expect(w.calls).toContain('read Secret/cc-c1-credentials')
    expect(w.customApi.getNamespacedCustomObjectStatus).not.toHaveBeenCalled()
  })
})

describe('CommunicationChannel status write failures', () => {
  const DECLINE = 'Host no longer admitted; skipping CommunicationChannel SecretResolved writes'
  const statusCalls = (w: ReturnType<typeof createWorld>, verb: 'get' | 'patch', cc: string) =>
    w.calls.filter(c => c === `${verb} status CommunicationChannel/${cc}`)
  const failedWrites = () =>
    warnLog.mock.calls.filter(
      ([msg]) => msg === 'Failed to write CommunicationChannel SecretResolved condition'
    )

  function twoChannelWorld() {
    const w = createWorld()
    w.addChannel('c1', own('c1'))
    w.addChannel('c2', own('c2'))
    w.secrets.set(own('c1'), { token: 'fixture-secret-data' })
    w.secrets.set(own('c2'), { token: 'fixture-secret-data' })
    return w
  }

  // Makes every later admission check of this Host fail, as a newer Host
  // spec observed by the watch would.
  function supersede(w: ReturnType<typeof createWorld>) {
    const newer = { ...w.host, generation: 2 }
    w.reconciler.setResolveCurrentHost(name => (name === H ? newer : undefined))
  }

  it('a 422 once is retried on a fresh read', async () => {
    const w = twoChannelWorld()
    w.failNext('patch status CommunicationChannel/c1', apiError(422))

    await w.reconciler.reconcile(w.host)

    expect(statusCalls(w, 'get', 'c1')).toHaveLength(2)
    expect(statusCalls(w, 'patch', 'c1')).toHaveLength(2)
    expect(w.condition('c1')?.reason).toBe('SecretFound')
  })

  it('a CC deleted before its status read gets no patch', async () => {
    const w = twoChannelWorld()
    w.failNext('get status CommunicationChannel/c1', apiError(404))

    await w.reconciler.reconcile(w.host)

    expect(statusCalls(w, 'get', 'c1')).toHaveLength(1)
    expect(statusCalls(w, 'patch', 'c1')).toEqual([])
    expect(w.condition('c2')?.reason).toBe('SecretFound')
  })

  it.each([403, 500])(
    'a %i on one patch is logged and leaves the reader result unchanged',
    async code => {
      // Reconcile: it resolves and writes the Deployment.
      const w = twoChannelWorld()
      w.failNext('patch status CommunicationChannel/c1', apiError(code))

      await w.reconciler.reconcile(w.host)

      expect(statusCalls(w, 'patch', 'c1')).toHaveLength(1)
      expect(w.condition('c2')?.reason).toBe('SecretFound')
      expect(w.writes('Deployment')).toEqual([`create Deployment/${READER}`])
      expect(failedWrites()).toHaveLength(1)
      expect(failedWrites()[0][1]).toMatchObject({ name: 'c1', code })

      // Revision patch: the annotation patch is still sent.
      w.calls.length = 0
      warnLog.mockClear()
      w.secrets.set(own('c1'), { token: 'fixture-secret-data-rotated' })
      w.failNext('patch status CommunicationChannel/c1', apiError(code))

      await w.reconciler.patchChannelReaderRevisionAnnotation(H)

      expect(statusCalls(w, 'patch', 'c1')).toHaveLength(1)
      expect(w.writes('Deployment')).toEqual([`patch Deployment/${READER}`])
      expect(failedWrites()).toHaveLength(1)
      expect(failedWrites()[0][1]).toMatchObject({ name: 'c1', code })
    }
  )

  it('a supersession inside the condition writes after a reader RBAC failure', async () => {
    const w = twoChannelWorld()
    // Its verdict needs no RBAC, so it is the write the admission check stops.
    w.addChannel('c3', FOREIGN)
    channelReaderCredentialsUnavailable.set({ host: H }, 5)
    const infoLog = vi.spyOn(HostContextLogger.prototype, 'info')
    const latency = vi.spyOn(w.reconciler as any, 'observeReconcileLatency')
    w.failNext(`create Role/${READER}`, apiError(500))
    // The reconcile records the reader error after its last own admission
    // check; a newer Host spec seen at that moment lands inside the
    // condition writes.
    const enqueue = (w.reconciler as any).enqueueControllerError.bind(w.reconciler)
    const enqueueSpy = vi
      .spyOn(w.reconciler as any, 'enqueueControllerError')
      .mockImplementation((...args: unknown[]) => {
        if (args[1] === 'channel_reader_reconcile_failed') supersede(w)
        return enqueue(...args)
      })

    await expect(w.reconciler.reconcile(w.host)).rejects.toThrow(
      `Failed to converge channel-reader resources for Host "${H}"`
    )

    expect(w.calls).toContain(`create Role/${READER}`)
    expect(enqueueSpy.mock.calls.map(([, reason]) => reason)).toContain(
      'channel_reader_reconcile_failed'
    )
    expect(infoLog.mock.calls.filter(([msg]) => msg === DECLINE)).toHaveLength(1)
    expect(w.calls.filter(c => c.includes(' status CommunicationChannel/'))).toEqual([])
    expect(await gauge()).toBe(5)
    expect(latency.mock.calls.map(([, outcome]) => outcome)).toEqual(['error'])
  })

  it('a supersession inside the condition writes after a 404 revision patch', async () => {
    const w = twoChannelWorld()
    await w.reconciler.reconcile(w.host)
    channelReaderCredentialsUnavailable.set({ host: H }, 5)
    w.calls.length = 0
    errorLog.mockClear()
    const infoLog = vi.spyOn(HostContextLogger.prototype, 'info')
    const patchDeployment = w.appsApi.patchNamespacedDeployment.getMockImplementation()!
    w.appsApi.patchNamespacedDeployment.mockImplementation(async (req: Obj, ...rest: unknown[]) => {
      if (req.namespace === NS && req.name === READER) {
        w.calls.push(`patch Deployment/${READER}`)
        supersede(w)
        throw apiError(404)
      }
      return patchDeployment(req, ...rest)
    })

    await w.reconciler.patchChannelReaderRevisionAnnotation(H)

    expect(w.calls).toContain(`patch Deployment/${READER}`)
    expect(infoLog.mock.calls.filter(([msg]) => msg === DECLINE)).toHaveLength(1)
    expect(w.calls.filter(c => c.includes(' status CommunicationChannel/'))).toEqual([])
    expect(errorLog).not.toHaveBeenCalled()
    expect(await gauge()).toBe(5)
  })
})
