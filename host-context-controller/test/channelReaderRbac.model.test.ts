/**
 * Model-based test of the per-Host channel-reader RBAC, the credentials
 * revision annotation and the CommunicationChannel SecretResolved condition
 * under concurrent CommunicationChannel cache transitions.
 *
 * It runs the real McpServerWatcher (CommunicationChannel cache, watch
 * callback, cache recovery, fleet scheduler, Host admission wiring) and the
 * real HostReconciler the watcher builds. Only the Kubernetes client is
 * replaced: KubeConfig hands out clients backed by one in-memory store, the
 * watch hands its callbacks to the store, and every API call waits on a
 * fast-check scheduler before the store answers it. Commands therefore land
 * between any two API calls of a reconcile or a revision patch, and the
 * scheduler picks the order in which pending calls are answered.
 *
 * Properties are checked when each write reaches the store and again at rest
 * (no scheduled call, no command or watch delivery in flight), against a
 * reference model: the CommunicationChannels and Secrets the store holds and
 * the Hosts the watcher admits. The model writes the name of a channel's own
 * credentials Secret as a literal template, not through HCC's function, so a
 * wrong name in HCC differs from it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { McpServerWatcher } from '../src/k8sClient'
import { HostContextLogger } from '../src/logger'
import { channelReaderCredentialsUnavailable } from '../src/metrics'
import type { HostCRD } from '../src/types'
import { canonicalStringify } from '../src/utils'
import {
  createMockAppsApi,
  createMockCoreApi,
  createMockNetworkingApi,
  createMockRbacApi,
} from './__fixtures__/testMocks'

/** The one client boundary: every API object any module asks for delegates here. */
const boundary = vi.hoisted(() => {
  type Dispatch = {
    call(api: string, method: string, args: unknown[]): Promise<unknown>
    watch(path: string, query: unknown, cb: unknown, done: unknown): { abort(): void }
  }
  const state: { world: Dispatch | undefined } = { world: undefined }
  const client = (api: string): unknown =>
    new Proxy(
      {},
      {
        get: (_target, method) => {
          if (typeof method !== 'string' || method === 'then') return undefined
          return (...args: unknown[]) => {
            if (!state.world) throw new Error(`no fake Kubernetes API for ${api}.${method}`)
            return state.world.call(api, method, args)
          }
        },
      }
    )
  return { state, client }
})

vi.mock('@kubernetes/client-node', async importOriginal => {
  const actual = await importOriginal<typeof import('@kubernetes/client-node')>()
  class KubeConfig {
    loadFromDefault(): void {}
    loadFromCluster(): void {}
    makeApiClient(api: { name: string }): unknown {
      return boundary.client(api.name)
    }
  }
  class Watch {
    constructor(_kc: unknown) {}
    async watch(path: string, _query: unknown, cb: unknown, done: unknown) {
      if (!boundary.state.world) throw new Error(`no fake Kubernetes API for watch ${path}`)
      return boundary.state.world.watch(path, _query, cb, done)
    }
  }
  return { ...actual, KubeConfig, Watch }
})

vi.mock('../src/config', () => ({
  config: {
    devMode: false,
    port: 8081,
    namespace: 'mcp-server',
    controlPlaneNamespace: 'control-plane',
    hostNamespace: 'mcp-host',
    rpcProxyNamespace: 'rpc-proxy',
    runtimeNamespaces: ['mcp-server', 'mcp-host', 'sandbox-recipes', 'rpc-proxy'],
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
    internalControlJwtHccHmacSecret: 'fixture-hcc-internal-control-secret',
    hccTargetNamespace: 'mcp-host',
    mcpHostGatewayUrl: 'https://workflow-approval-gateway.example',
    hostK8sRequestTimeoutMs: 30_000,
    k8sRequestTimeoutMs: 30_000,
    netPolPassHardLimitMs: 1_800_000,
    hostResyncIntervalSec: 0,
    netPolResyncIntervalSec: 0,
    netPolDefaultsResyncIntervalSec: 0,
    externalEgressResyncIntervalSec: 0,
    externalEgressRefreshFloorSec: 5,
    governedTracingEnabled: false,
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

const NS = 'channels'
const HOSTS = ['h1', 'h2'] as const
const CHANNELS = ['c1', 'c2', 'c3'] as const
/** The own Secret of each channel, and one no channel owns. Any channel may name any of them. */
const SECRETS = [
  'cc-c1-credentials',
  'cc-c2-credentials',
  'cc-c3-credentials',
  'cred-shared',
] as const
const CC_WATCH_PATH = `/apis/clerum.io/v1alpha1/namespaces/${NS}/communicationchannels`
const REVISION_ANNOTATION = 'clerum.io/credentials-revision'
const MANAGED_BY = 'clerum.io/managed-by'
const HOST_LABEL = 'clerum.io/host'
const RUN_SEED = 20261207
const NUM_RUNS = 600

type Obj = Record<string, any>
type HostName = (typeof HOSTS)[number]
type Cause = {
  cause: 'command' | 'spec-event' | 'secret-ref-event' | 'status-event' | 'resave-event'
  skippable: boolean
}
type Turn = { kind: 'P1' | 'P2'; cause: Cause | undefined }
type ReaderSnapshot = { ccCount: number; secretNames: string[]; channels: Obj[] } | undefined

const causes = new AsyncLocalStorage<Cause>()
/** The Host turn (reconcile or revision patch) an API call belongs to. */
const turnKinds = new AsyncLocalStorage<{ kind: 'P1' | 'P2'; host: string }>()

function apiError(code: number): Error & { code: number } {
  return Object.assign(new Error(`HTTP ${code}`), { code })
}

const readerName = (host: string) => `channel-reader-${host}`
const hostOfReaderName = (name: string) => name.replace(/^channel-reader-/, '')
const ownedFor = (obj: Obj | undefined, host: string) =>
  obj?.metadata?.labels?.[MANAGED_BY] === 'host-context-controller' &&
  obj?.metadata?.labels?.[HOST_LABEL] === host

/** Witness counters accumulated over every run of the property. */
const witness = {
  commands: 0,
  statusPatches: 0,
  undefinedSnapshotTurns: 0,
  commandsDuringTurns: 0,
  skippableEvents: 0,
  timerAdvances: 0,
  secretRefEventTurns: { P1: 0, P2: 0 },
  injectedErrorsFired: 0,
  preSettleChecks: 0,
  deploymentWritesByReplicas: { 0: 0, 1: 0 } as Record<number, number>,
  zeroCrossingsInReaderWindow: 0,
  readerWindowsReached: 0,
  /** Channels at rest whose own Secret is in their Host's Role. */
  ownRefGranted: 0,
  /** Channels at rest that name another Secret, with the verdict and without the grant. */
  foreignRefDenied: 0,
  /** Channels at rest that name the own Secret of another channel while it exists. */
  foreignIsOtherChannelsOwn: 0,
  /** Secret events for a Secret that only channels which do not own it name. */
  secretEventOnForeignOnly: 0,
  /** Role writes whose own-name check saw at least one Secret name. */
  roleWritesWithNames: 0,
}

/**
 * The in-memory API server. Reader objects (ServiceAccount, Role,
 * RoleBinding, Deployment named `channel-reader-<host>` in the channels
 * namespace), the credentials Secrets and the CommunicationChannels with their
 * status live in maps; every other call answers from the shared test mocks.
 */
function createWorld(scheduler: fc.Scheduler) {
  const objects = new Map<string, Obj>()
  const secrets = new Map<string, Record<string, string>>()
  const channels = new Map<string, Obj>()
  const calls: string[] = []
  const trace: string[] = []
  const statusCalls: Array<{
    verb: 'get' | 'patch'
    name: string
    turn?: 'P1' | 'P2'
    cause?: Cause['cause']
  }> = []
  const violations: string[] = []
  const failures = new Map<string, number>()
  const inFlight = new Set<Promise<unknown>>()
  // Every CommunicationChannel change, in resourceVersion order. A watch
  // delivers the entries after the resourceVersion it was opened at.
  const log: Array<{ rv: number; type: string; obj: Obj; cause: Cause['cause'] }> = []
  let cursor = 0
  let classify: (type: string, obj: Obj) => boolean = () => false
  const lastReadOwned = new Map<string, boolean>()
  const lastServiceAccountStep = new Map<string, boolean>()
  let injectedFired = 0
  let rv = 1000
  const nextRv = () => String((rv += 1))
  let ccWatch:
    | {
        cb: (type: string, obj: Obj) => Promise<void>
        done: (err: unknown) => void
        aborted: boolean
      }
    | undefined
  let observer: {
    beforeReaderWrite(kind: string, verb: string, host: string, body: Obj | undefined): void
    statusAccess(verb: string, name: string): void
  } = { beforeReaderWrite: () => {}, statusAccess: () => {} }

  const apps = createMockAppsApi()
  const core = createMockCoreApi()
  const rbac = createMockRbacApi()
  const networking = createMockNetworkingApi()

  const maybeFail = (key: string) => {
    const code = failures.get(key)
    if (code !== undefined) {
      failures.delete(key)
      injectedFired += 1
      witness.injectedErrorsFired += 1
      throw apiError(code)
    }
  }

  function readerObject(kind: string, verb: string, req: Obj): unknown {
    const name: string = req.name ?? req.body?.metadata?.name
    const key = `${kind}/${name}`
    const host = hostOfReaderName(name)
    calls.push(`${verb} ${key}`)
    maybeFail(`${verb} ${key}`)
    const live = objects.get(key)
    if (verb === 'read') {
      if (!live) {
        lastReadOwned.delete(key)
        if (kind === 'ServiceAccount') lastServiceAccountStep.set(host, false)
        throw apiError(404)
      }
      lastReadOwned.set(key, ownedFor(live, host))
      if (kind === 'ServiceAccount') lastServiceAccountStep.set(host, ownedFor(live, host))
      return structuredClone(live)
    }
    if (verb === 'replace' || verb === 'delete') {
      if (live && kind !== 'Deployment' && lastReadOwned.get(key) !== true) {
        violations.push(`${verb} ${key} without a read that found it HCC-owned`)
      }
      if (live && kind !== 'Deployment' && !ownedFor(live, host)) {
        violations.push(`${verb} ${key} on an object not owned by HCC for ${host}`)
      }
    }
    if (verb !== 'delete') observer.beforeReaderWrite(kind, verb, host, req.body)
    if (verb === 'create') {
      if (live) throw apiError(409)
      const body = structuredClone(req.body)
      body.metadata = { ...body.metadata, resourceVersion: nextRv(), uid: `uid-${key}-${rv}` }
      objects.set(key, body)
      if (kind === 'ServiceAccount') lastServiceAccountStep.set(host, true)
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
  }

  const isReader = (req: Obj) => {
    const name: string | undefined = req.name ?? req.body?.metadata?.name
    return (
      req.namespace === NS &&
      typeof name === 'string' &&
      name.startsWith('channel-reader-') &&
      !name.endsWith('-runtime-auth') &&
      !name.endsWith('-egress')
    )
  }
  const listKind = (kind: string, req: Obj) => {
    if (req.namespace !== NS) return undefined
    calls.push(`list ${kind}`)
    maybeFail(`list ${kind}`)
    return {
      items: [...objects.entries()]
        .filter(([key]) => key.startsWith(`${kind}/`))
        .map(([key, obj]) => {
          lastReadOwned.set(key, ownedFor(obj, hostOfReaderName(obj.metadata.name)))
          return structuredClone(obj)
        }),
    }
  }

  const readerVerbs: Record<string, Record<string, [string, string]>> = {
    CoreV1Api: {
      readNamespacedServiceAccount: ['ServiceAccount', 'read'],
      createNamespacedServiceAccount: ['ServiceAccount', 'create'],
      deleteNamespacedServiceAccount: ['ServiceAccount', 'delete'],
    },
    RbacAuthorizationV1Api: {
      readNamespacedRole: ['Role', 'read'],
      createNamespacedRole: ['Role', 'create'],
      replaceNamespacedRole: ['Role', 'replace'],
      deleteNamespacedRole: ['Role', 'delete'],
      readNamespacedRoleBinding: ['RoleBinding', 'read'],
      createNamespacedRoleBinding: ['RoleBinding', 'create'],
      replaceNamespacedRoleBinding: ['RoleBinding', 'replace'],
      deleteNamespacedRoleBinding: ['RoleBinding', 'delete'],
    },
    AppsV1Api: {
      readNamespacedDeployment: ['Deployment', 'read'],
      createNamespacedDeployment: ['Deployment', 'create'],
      replaceNamespacedDeployment: ['Deployment', 'replace'],
      patchNamespacedDeployment: ['Deployment', 'patch'],
      deleteNamespacedDeployment: ['Deployment', 'delete'],
    },
  }
  const lists: Record<string, Record<string, string>> = {
    CoreV1Api: { listNamespacedServiceAccount: 'ServiceAccount' },
    RbacAuthorizationV1Api: {
      listNamespacedRole: 'Role',
      listNamespacedRoleBinding: 'RoleBinding',
    },
    AppsV1Api: { listNamespacedDeployment: 'Deployment' },
  }
  const mocks: Record<string, Obj> = {
    CoreV1Api: core,
    RbacAuthorizationV1Api: rbac,
    AppsV1Api: apps,
    NetworkingV1Api: networking,
  }

  function record(type: string, obj: Obj, cause: Cause['cause']) {
    log.push({ rv: Number(obj.metadata.resourceVersion), type, obj: structuredClone(obj), cause })
  }

  /** Deliver the oldest change the open watch has not delivered yet. */
  function deliverNext(): boolean {
    if (!ccWatch || ccWatch.aborted) return false
    const entry = log.find(e => e.rv > cursor)
    if (!entry) return false
    cursor = entry.rv
    const watch = ccWatch
    const cause: Cause = { cause: entry.cause, skippable: classify(entry.type, entry.obj) }
    if (cause.skippable) witness.skippableEvents += 1
    track(causes.run(cause, () => watch.cb(entry.type, structuredClone(entry.obj))))
    return true
  }

  function customObjects(method: string, req: Obj): unknown {
    if (req.plural === 'communicationchannels') {
      if (method === 'listNamespacedCustomObject') {
        calls.push('list CommunicationChannel')
        maybeFail('list CommunicationChannel')
        return {
          metadata: { resourceVersion: String(rv) },
          items: [...channels.values()].map(cc => structuredClone(cc)),
        }
      }
      if (method === 'getNamespacedCustomObjectStatus') {
        calls.push(`get status CommunicationChannel/${req.name}`)
        statusCalls.push({
          verb: 'get',
          name: req.name,
          turn: turnKinds.getStore()?.kind,
          cause: causes.getStore()?.cause,
        })
        observer.statusAccess('read', req.name)
        maybeFail(`get status CommunicationChannel/${req.name}`)
        const live = channels.get(req.name)
        if (!live) throw apiError(404)
        return structuredClone(live)
      }
      if (method === 'patchNamespacedCustomObjectStatus') {
        calls.push(`patch status CommunicationChannel/${req.name}`)
        statusCalls.push({
          verb: 'patch',
          name: req.name,
          turn: turnKinds.getStore()?.kind,
          cause: causes.getStore()?.cause,
        })
        observer.statusAccess('patch', req.name)
        maybeFail(`patch status CommunicationChannel/${req.name}`)
        const live = channels.get(req.name)
        if (!live) throw apiError(404)
        const next = structuredClone(live)
        for (const op of req.body as Obj[]) {
          if (op.op === 'test') {
            if (op.path !== '/metadata/resourceVersion') {
              violations.push(`status patch tests ${op.path}`)
              throw apiError(422)
            }
            if (op.value !== live.metadata.resourceVersion) throw apiError(422)
          } else if (op.op === 'add' && op.path === '/status') {
            next.status = structuredClone(op.value)
          } else if (op.op === 'add' && op.path === '/status/conditions') {
            if (typeof next.status !== 'object' || next.status === null) throw apiError(422)
            next.status.conditions = structuredClone(op.value)
          } else {
            violations.push(`status patch writes ${op.op} ${op.path}`)
            throw apiError(422)
          }
        }
        // The stored condition must describe the spec the object has at the
        // resourceVersion the patch was tested against.
        const stored = (next.status?.conditions ?? []).filter(
          (c: Obj) => c.type === 'SecretResolved'
        )
        if (stored.length !== 1)
          violations.push(`${req.name}: ${stored.length} SecretResolved conditions`)
        const message: string = stored[0]?.message ?? ''
        const secret = live.spec.credentialsSecretRef?.name
        if (!message.includes(`Host "${live.spec.hostRef}"`)) {
          violations.push(`${req.name}: condition names another Host: ${message}`)
        }
        if (secret ? !message.includes(`${NS}/${secret}"`) : stored[0]?.reason !== 'NoSecretRef') {
          violations.push(`${req.name}: condition names another Secret: ${message}`)
        }
        next.metadata.resourceVersion = nextRv()
        channels.set(req.name, next)
        witness.statusPatches += 1
        record('MODIFIED', next, 'status-event')
        return structuredClone(next)
      }
      throw new Error(`unexpected CustomObjectsApi.${method} for communicationchannels`)
    }
    if (req.plural === 'contexts' && method === 'getNamespacedCustomObject') {
      // The Hosts' Context fronts no McpServer, so no OAuth runtime scope applies.
      return { metadata: { name: req.name, namespace: req.namespace }, spec: { mcpServers: [] } }
    }
    if (req.plural === 'hosts') {
      if (method === 'getNamespacedCustomObject') throw apiError(404)
      if (method.startsWith('patch')) return {}
    }
    throw new Error(`unexpected CustomObjectsApi.${method} for ${req.plural}`)
  }

  async function call(api: string, method: string, args: unknown[]): Promise<unknown> {
    // client-node 1.x hands out ObjectXxxApi wrappers of the generated classes.
    api = api.replace(/^Object/, '')
    const req = (args[0] ?? {}) as Obj
    const label = `${api}.${method} ${req.namespace ?? ''}/${req.name ?? req.body?.metadata?.name ?? req.plural ?? ''}`
    trace.push(label)
    await scheduler.schedule(Promise.resolve(label), label)
    if (api === 'CustomObjectsApi') return customObjects(method, req)
    const reader = readerVerbs[api]?.[method]
    if (reader && isReader(req)) return readerObject(reader[0], reader[1], req)
    const listed = lists[api]?.[method]
    if (listed) {
      const result = listKind(listed, req)
      if (result) return result
    }
    if (api === 'CoreV1Api' && method === 'readNamespacedSecret' && req.namespace === NS) {
      calls.push(`read Secret/${req.name}`)
      maybeFail(`read Secret/${req.name}`)
      const data = secrets.get(req.name)
      if (!data) throw apiError(404)
      return { metadata: { name: req.name, namespace: NS }, data: { ...data } }
    }
    const mock = mocks[api]
    if (!mock || typeof mock[method] !== 'function') {
      throw new Error(`unexpected Kubernetes call ${api}.${method}`)
    }
    return mock[method](...args)
  }

  function watch(path: string, query: unknown, cb: unknown, done: unknown) {
    if (path !== CC_WATCH_PATH) throw new Error(`unexpected watch ${path}`)
    const from = (query as { resourceVersion?: string }).resourceVersion
    if (from === undefined)
      throw new Error('CommunicationChannel watch opened without a resourceVersion')
    cursor = Number(from)
    const entry = {
      cb: cb as (type: string, obj: Obj) => Promise<void>,
      done: done as (err: unknown) => void,
      aborted: false,
    }
    ccWatch = entry
    return { abort: () => (entry.aborted = true) }
  }

  function track(promise: Promise<unknown>) {
    const settled = promise.then(
      () => undefined,
      () => undefined
    )
    inFlight.add(settled)
    void settled.then(() => inFlight.delete(settled))
  }

  return {
    objects,
    secrets,
    channels,
    calls,
    trace,
    statusCalls,
    violations,
    failures,
    lastServiceAccountStep,
    inFlight,
    call,
    watch,
    track,
    deliverNext,
    pendingEvents: () => (ccWatch && !ccWatch.aborted ? log.filter(e => e.rv > cursor).length : 0),
    setClassifier(next: typeof classify) {
      classify = next
    },
    get injectedFired() {
      return injectedFired
    },
    setObserver(next: typeof observer) {
      observer = next
    },
    watchOpen: () => ccWatch !== undefined && !ccWatch.aborted,
    endWatch() {
      const current = ccWatch
      if (!current || current.aborted) return
      current.aborted = true
      current.done(new Error('fixture watch ended'))
    },
    putChannel(name: string, spec: Obj, cause: Cause['cause']) {
      const live = channels.get(name)
      const next = {
        metadata: { name, namespace: NS, resourceVersion: nextRv() },
        spec: structuredClone(spec),
        ...(live?.status ? { status: structuredClone(live.status) } : {}),
      }
      channels.set(name, next)
      record(live ? 'MODIFIED' : 'ADDED', next, cause)
      return next
    },
    deleteChannel(name: string, cause: Cause['cause']) {
      const live = channels.get(name)!
      channels.delete(name)
      live.metadata.resourceVersion = nextRv()
      record('DELETED', live, cause)
    },
  }
}

type World = ReturnType<typeof createWorld>

function hostCrd(name: string, uidSuffix: number): HostCRD {
  return {
    name,
    namespace: 'mcp-host',
    uid: `${name}-uid-${uidSuffix}`,
    generation: 1,
    spec: { host: name, contextRef: 'context-a', secretRef: 'host-secret' },
  }
}

/** One run: the real watcher and reconciler wired to one fake API world. */
function createSystem(scheduler: fc.Scheduler) {
  const world = createWorld(scheduler)
  boundary.state.world = world
  const watcher = new McpServerWatcher()
  const w = watcher as any
  w.hostCacheSynced = true
  w.contextCacheSynced = true
  w.mcpServerCacheSynced = true
  const hosts = w.hosts as Map<string, HostCRD>
  let uid = 0
  for (const host of HOSTS) hosts.set(host, hostCrd(host, (uid += 1)))
  const reconciler = watcher.getHostReconciler() as any
  // A MODIFIED that changes neither the hostRef nor the Secret name of the
  // cached entry must start no Host turn.
  world.setClassifier((type, obj) => {
    if (type !== 'MODIFIED' || !watcher.isHostInventoryAuthoritative()) return false
    const cached = (w.communicationChannels as Map<string, Obj>).get(obj.metadata.name)
    return (
      cached !== undefined &&
      cached.spec.hostRef === obj.spec.hostRef &&
      cached.spec.credentialsSecretRef?.name === obj.spec.credentialsSecretRef?.name
    )
  })

  const turns: Turn[] = []
  const activeTurns = new Map<string, number>()
  const lastSnapshot = new Map<string, ReaderSnapshot>()
  /** Hosts whose reconcile holds a reader snapshot and has not written its Deployment yet. */
  const readerWindows = new Set<string>()
  const lastRbacStep = new Map<string, { names: string[]; snapshot: ReaderSnapshot; ok: boolean }>()
  const conditionWriters: string[] = []

  const wrapTurn = (
    method: 'reconcile' | 'patchChannelReaderRevisionAnnotation',
    kind: 'P1' | 'P2'
  ) => {
    const original = reconciler[method].bind(reconciler)
    reconciler[method] = (...args: any[]) => {
      turns.push({ kind, cause: causes.getStore() })
      const host = kind === 'P1' ? args[0].name : args[0]
      activeTurns.set(host, (activeTurns.get(host) ?? 0) + 1)
      return turnKinds
        .run({ kind, host }, () => Promise.resolve(original(...args)))
        .finally(() => {
          activeTurns.set(host, (activeTurns.get(host) ?? 1) - 1)
          if (kind === 'P1') readerWindows.delete(host)
        })
    }
  }
  wrapTurn('reconcile', 'P1')
  wrapTurn('patchChannelReaderRevisionAnnotation', 'P2')

  const takeSnapshot = reconciler.takeReaderSnapshot.bind(reconciler)
  reconciler.takeReaderSnapshot = (host: string) => {
    const snapshot = takeSnapshot(host) as ReaderSnapshot
    lastSnapshot.set(host, snapshot)
    if (snapshot !== undefined && turnKinds.getStore()?.kind === 'P1') readerWindows.add(host)
    if (snapshot === undefined) witness.undefinedSnapshotTurns += 1
    return snapshot
  }
  const ensureRbac = reconciler.ensureChannelReaderRbac.bind(reconciler)
  reconciler.ensureChannelReaderRbac = async (
    host: string,
    names: string[],
    revalidate: unknown
  ) => {
    const snapshot = lastSnapshot.get(host)
    try {
      await ensureRbac(host, names, revalidate)
      lastRbacStep.set(host, { names: [...names], snapshot, ok: true })
    } catch (err) {
      lastRbacStep.set(host, { names: [...names], snapshot, ok: false })
      throw err
    }
  }
  const writeConditions = reconciler.writeChannelSecretConditions.bind(reconciler)
  reconciler.writeChannelSecretConditions = (host: string, ...rest: unknown[]) => {
    if (lastSnapshot.get(host) === undefined) {
      world.violations.push(
        `conditions written for ${host} in a turn without an inventory snapshot`
      )
    }
    conditionWriters.push(host)
    return writeConditions(host, ...rest)
  }

  world.setObserver({
    statusAccess(verb, name) {
      // A turn reads or writes conditions only after an inventory snapshot.
      const turn = turnKinds.getStore()
      if (turn && lastSnapshot.get(turn.host) === undefined) {
        world.violations.push(`status ${verb} of ${name} in a ${turn.kind} turn without a snapshot`)
      }
    },
    beforeReaderWrite(kind, verb, host, body) {
      const snapshot = lastSnapshot.get(host)
      if (snapshot === undefined) {
        world.violations.push(`${verb} ${kind} of ${host} in a turn without an inventory snapshot`)
        return
      }
      const role = world.objects.get(`Role/${readerName(host)}`)
      const granted: string[] =
        role?.rules?.find((rule: Obj) => rule.resources?.includes('secrets'))?.resourceNames ?? []
      if (kind === 'Role' && body) {
        for (const rule of body.rules ?? []) {
          if (rule.resources?.includes('secrets') && !(rule.resourceNames?.length > 0)) {
            world.violations.push(`Role of ${host} grants secrets with no resourceNames`)
          }
        }
        // Every granted name is the own Secret of a channel of the turn's
        // snapshot: the store may already have lost that channel.
        const names: string[] = (body.rules ?? [])
          .filter((rule: Obj) => rule.resources?.includes('secrets'))
          .flatMap((rule: Obj) => rule.resourceNames ?? [])
        if (names.length > 0) witness.roleWritesWithNames += 1
        for (const name of names) {
          if (!snapshot.channels.some(cc => name === `cc-${cc.name}-credentials`)) {
            world.violations.push(
              `Role ${verb} of ${host} grants ${name}, the own Secret of none of its channels`
            )
          }
        }
      }
      if (kind === 'RoleBinding' && body) {
        const name = readerName(host)
        if (body.roleRef?.kind !== 'Role' || body.roleRef?.name !== name) {
          world.violations.push(`RoleBinding of ${host} binds ${JSON.stringify(body.roleRef)}`)
        }
        if (
          JSON.stringify(body.subjects) !==
          JSON.stringify([{ kind: 'ServiceAccount', name, namespace: NS }])
        ) {
          world.violations.push(`RoleBinding of ${host} subjects ${JSON.stringify(body.subjects)}`)
        }
        if (world.lastServiceAccountStep.get(host) !== true) {
          world.violations.push(
            `RoleBinding of ${host} written without an HCC-owned ServiceAccount`
          )
        }
      }
      if (kind === 'Deployment') {
        const rbacStep = lastRbacStep.get(host)
        if (!rbacStep?.ok || rbacStep.snapshot !== snapshot) {
          world.violations.push(
            `Deployment ${verb} of ${host} without a successful RBAC step for its snapshot`
          )
        }
        for (const name of snapshot.secretNames) {
          if (!granted.includes(name)) {
            world.violations.push(`Deployment ${verb} of ${host} before Secret ${name} is granted`)
          }
        }
        // The Deployment body is derived from the turn's snapshot alone: a
        // second cache read after the turn's awaits may see another count.
        if (verb === 'create' || verb === 'replace') {
          const expected = snapshot.ccCount > 0 ? 1 : 0
          witness.deploymentWritesByReplicas[expected] += 1
          readerWindows.delete(host)
          if (body?.spec?.replicas !== expected) {
            world.violations.push(
              `Deployment ${verb} of ${host} with replicas ${body?.spec?.replicas}, snapshot counts ${snapshot.ccCount}`
            )
          }
        }
      }
    },
  })

  const run = (promise: Promise<unknown>) => {
    if ([...activeTurns.values()].some(count => count > 0)) witness.commandsDuringTurns += 1
    world.track(promise)
  }

  return {
    world,
    watcher,
    w,
    hosts,
    reconciler,
    scheduler,
    turns,
    lastSnapshot,
    readerWindows,
    lastRbacStep,
    conditionWriters,
    run,
    nextUid: () => (uid += 1),
  }
}

type System = ReturnType<typeof createSystem>

async function settle(scheduler: fc.Scheduler, world: World): Promise<void> {
  let idle = 0
  for (let step = 0; step < 100_000; step += 1) {
    if (scheduler.count() > 0) {
      await scheduler.waitOne()
      idle = 0
      continue
    }
    if (world.inFlight.size === 0 && idle >= 3) return
    await new Promise<void>(resolve => setImmediate(resolve))
    idle += 1
    if (idle > 50 && vi.getTimerCount() > 0) {
      // Every pending operation waits on a timer (a conflict or retry
      // backoff): let the clock reach the next one.
      vi.advanceTimersToNextTimer()
      witness.timerAdvances += 1
      idle = 0
      continue
    }
    if (idle > 50) {
      throw new Error(
        `no rest: ${world.inFlight.size} operations still pending with no API call; last calls: ${world.trace.slice(-6).join(' | ')}`
      )
    }
  }
  throw new Error('no rest after 100000 scheduler steps')
}

/** The reference model: what the store holds and which Hosts are admitted. */
type Model = {
  ccs: Map<string, { hostRef: string; secret?: string; resaves: number }>
  secrets: Set<string>
  hosts: Set<string>
  watchLost: boolean
  foreignServiceAccounts: Set<string>
}

function ccSpec(cc: { hostRef: string; secret?: string; resaves: number }): Obj {
  return {
    hostRef: cc.hostRef,
    ...(cc.secret ? { credentialsSecretRef: { name: cc.secret } } : {}),
    ...(cc.resaves > 0 ? { userIds: [`user-${cc.resaves}`] } : {}),
  }
}

/** Change one CommunicationChannel in the store; the open watch delivers every owed change in order. */
function specEvent(sys: System, model: Model, name: string, type: string, cause: Cause['cause']) {
  if (type === 'DELETED') sys.world.deleteChannel(name, cause)
  else sys.world.putChannel(name, ccSpec(model.ccs.get(name)!), cause)
  while (sys.world.deliverNext()) {}
  // Witness: the change moved a Host's channel count across zero while one of
  // its reconciles holds an older reader snapshot.
  for (const host of sys.readerWindows) {
    const held = sys.lastSnapshot.get(host)?.ccCount ?? 0
    if (held > 0 !== sys.watcher.countCommunicationChannels(host) > 0) {
      witness.zeroCrossingsInReaderWindow += 1
    }
  }
}

class AddChannel implements fc.AsyncCommand<Model, System> {
  constructor(
    readonly name: string,
    readonly host: string,
    readonly secret: string | undefined
  ) {}
  check = (m: Readonly<Model>) => !m.ccs.has(this.name)
  async run(m: Model, sys: System) {
    m.ccs.set(this.name, { hostRef: this.host, secret: this.secret, resaves: 0 })
    specEvent(sys, m, this.name, 'ADDED', 'spec-event')
  }
  toString = () => `AddCC(${this.name}, ${this.host}, ${this.secret ?? '-'})`
}

class RemoveChannel implements fc.AsyncCommand<Model, System> {
  constructor(readonly name: string) {}
  check = (m: Readonly<Model>) => m.ccs.has(this.name)
  async run(m: Model, sys: System) {
    specEvent(sys, m, this.name, 'DELETED', 'spec-event')
    m.ccs.delete(this.name)
  }
  toString = () => `RemoveCC(${this.name})`
}

class MoveChannel implements fc.AsyncCommand<Model, System> {
  constructor(
    readonly name: string,
    readonly to: string
  ) {}
  check = (m: Readonly<Model>) => m.ccs.has(this.name) && m.ccs.get(this.name)!.hostRef !== this.to
  async run(m: Model, sys: System) {
    m.ccs.get(this.name)!.hostRef = this.to
    specEvent(sys, m, this.name, 'MODIFIED', 'spec-event')
  }
  toString = () => `MoveCC(${this.name}, ${this.to})`
}

class RenameSecretRef implements fc.AsyncCommand<Model, System> {
  constructor(
    readonly name: string,
    readonly secret: string | undefined
  ) {}
  check = (m: Readonly<Model>) =>
    m.ccs.has(this.name) && m.ccs.get(this.name)!.secret !== this.secret
  async run(m: Model, sys: System) {
    m.ccs.get(this.name)!.secret = this.secret
    specEvent(sys, m, this.name, 'MODIFIED', 'secret-ref-event')
  }
  toString = () => `RenameSecretRef(${this.name}, ${this.secret ?? '-'})`
}

class ResaveChannel implements fc.AsyncCommand<Model, System> {
  constructor(readonly name: string) {}
  check = (m: Readonly<Model>) => m.ccs.has(this.name)
  async run(m: Model, sys: System) {
    m.ccs.get(this.name)!.resaves += 1
    specEvent(sys, m, this.name, 'MODIFIED', 'resave-event')
  }
  toString = () => `ResaveCC(${this.name})`
}

class DeliverStatusEvent implements fc.AsyncCommand<Model, System> {
  check = () => true
  async run(_m: Model, sys: System) {
    sys.world.deliverNext()
  }
  toString = () => 'DeliverStatusEvent'
}

/** A Secret event as the channels-namespace Secret informer delivers it. */
function secretEvent(sys: System, name: string) {
  const naming: Obj[] = sys.w.findCommunicationChannelsByCredentialsSecretName(name)
  if (naming.length > 0 && naming.every(cc => name !== `cc-${cc.name}-credentials`)) {
    witness.secretEventOnForeignOnly += 1
  }
  sys.run(
    causes.run({ cause: 'command', skippable: false }, () =>
      sys.watcher.reconcileChannelReaderRevision(name, NS)
    )
  )
}

class RotateSecret implements fc.AsyncCommand<Model, System> {
  constructor(readonly name: string) {}
  check = (m: Readonly<Model>) => m.secrets.has(this.name)
  async run(_m: Model, sys: System) {
    const data = sys.world.secrets.get(this.name)!
    sys.world.secrets.set(this.name, { token: `fixture-${Number(data.token.split('-')[1]) + 1}` })
    secretEvent(sys, this.name)
  }
  toString = () => `RotateSecret(${this.name})`
}

class SetSecretPresent implements fc.AsyncCommand<Model, System> {
  constructor(
    readonly name: string,
    readonly present: boolean
  ) {}
  check = (m: Readonly<Model>) => m.secrets.has(this.name) !== this.present
  async run(m: Model, sys: System) {
    if (this.present) {
      m.secrets.add(this.name)
      sys.world.secrets.set(this.name, { token: 'fixture-1' })
    } else {
      m.secrets.delete(this.name)
      sys.world.secrets.delete(this.name)
    }
    secretEvent(sys, this.name)
  }
  toString = () => `SetSecretPresent(${this.name}, ${this.present})`
}

class CacheLost implements fc.AsyncCommand<Model, System> {
  check = (m: Readonly<Model>) => !m.watchLost
  async run(m: Model, sys: System) {
    if (!sys.world.watchOpen()) return
    m.watchLost = true
    sys.world.endWatch()
  }
  toString = () => 'CacheLost'
}

class CacheRecovered implements fc.AsyncCommand<Model, System> {
  check = (m: Readonly<Model>) => m.watchLost
  async run(m: Model, sys: System) {
    m.watchLost = false
    sys.run(sys.w.recoverCommunicationChannelCache())
  }
  toString = () => 'CacheRecovered'
}

/**
 * Let n steps of pending work through, so a command lands deep inside a turn:
 * a step releases one scheduler-chosen Kubernetes call, or, when none is
 * pending, one macrotask turn for work that waits outside the client.
 */
class AdvanceCalls implements fc.AsyncCommand<Model, System> {
  constructor(readonly n: number) {}
  check = () => true
  async run(_m: Model, sys: System) {
    for (let i = 0; i < this.n; i += 1) {
      if (sys.scheduler.count() > 0) await sys.scheduler.waitOne()
      else await new Promise<void>(resolve => setImmediate(resolve))
    }
  }
  toString = () => `AdvanceCalls(${this.n})`
}

/**
 * Step pending work until a reconcile of the Host holds its reader snapshot
 * and has not written the reader Deployment, so the next commands land in
 * that gap. Gives up after a bounded number of steps when no such turn runs.
 */
class AdvanceToReaderWindow implements fc.AsyncCommand<Model, System> {
  constructor(readonly host: string) {}
  check = (m: Readonly<Model>) => m.hosts.has(this.host)
  async run(_m: Model, sys: System) {
    for (let i = 0; i < 400 && !sys.readerWindows.has(this.host); i += 1) {
      if (sys.scheduler.count() > 0) await sys.scheduler.waitOne()
      else await new Promise<void>(resolve => setImmediate(resolve))
    }
    if (sys.readerWindows.has(this.host)) witness.readerWindowsReached += 1
  }
  toString = () => `AdvanceToReaderWindow(${this.host})`
}

class ReconcileHost implements fc.AsyncCommand<Model, System> {
  constructor(readonly host: string) {}
  check = (m: Readonly<Model>) => m.hosts.has(this.host)
  async run(_m: Model, sys: System) {
    const host = sys.hosts.get(this.host)!
    sys.run(
      causes.run({ cause: 'command', skippable: false }, () => sys.reconciler.reconcile(host))
    )
  }
  toString = () => `ReconcileHost(${this.host})`
}

class PatchRevision implements fc.AsyncCommand<Model, System> {
  constructor(readonly host: string) {}
  check = (m: Readonly<Model>) => m.hosts.has(this.host)
  async run(_m: Model, sys: System) {
    sys.run(
      causes.run({ cause: 'command', skippable: false }, () =>
        sys.reconciler.patchChannelReaderRevisionAnnotation(this.host)
      )
    )
  }
  toString = () => `PatchRevision(${this.host})`
}

class DeleteHost implements fc.AsyncCommand<Model, System> {
  /** `withDelete` false drops the Host from the inventory with no delete turn. */
  constructor(
    readonly host: string,
    readonly withDelete: boolean
  ) {}
  check = (m: Readonly<Model>) => m.hosts.has(this.host)
  async run(m: Model, sys: System) {
    m.hosts.delete(this.host)
    const host = sys.hosts.get(this.host)!
    sys.hosts.delete(this.host)
    if (this.withDelete) sys.run(sys.reconciler.reconcileDelete(host.name, host.namespace))
  }
  toString = () => `${this.withDelete ? 'DeleteHost' : 'DropHost'}(${this.host})`
}

class AddHost implements fc.AsyncCommand<Model, System> {
  constructor(readonly host: string) {}
  check = (m: Readonly<Model>) => !m.hosts.has(this.host)
  async run(m: Model, sys: System) {
    m.hosts.add(this.host)
    const host = hostCrd(this.host, sys.nextUid())
    sys.hosts.set(this.host, host)
    sys.run(
      causes.run({ cause: 'command', skippable: false }, () => sys.reconciler.reconcile(host))
    )
  }
  toString = () => `AddHost(${this.host})`
}

class Sweep implements fc.AsyncCommand<Model, System> {
  check = () => true
  async run(_m: Model, sys: System) {
    sys.run(sys.reconciler.fullReconcile([...sys.hosts.values()]))
  }
  toString = () => 'Sweep'
}

class InjectApiError implements fc.AsyncCommand<Model, System> {
  constructor(
    readonly key: string,
    readonly code: number
  ) {}
  check = () => true
  async run(_m: Model, sys: System) {
    sys.world.failures.set(this.key, this.code)
  }
  toString = () => `InjectApiError(${this.key}, ${this.code})`
}

class ForeignServiceAccount implements fc.AsyncCommand<Model, System> {
  constructor(readonly host: string) {}
  check = (m: Readonly<Model>) => !m.foreignServiceAccounts.has(this.host)
  async run(m: Model, sys: System) {
    m.foreignServiceAccounts.add(this.host)
    const name = readerName(this.host)
    sys.world.objects.set(`ServiceAccount/${name}`, {
      apiVersion: 'v1',
      kind: 'ServiceAccount',
      metadata: { name, namespace: NS, resourceVersion: '1', labels: { team: 'fixture-other' } },
    })
  }
  toString = () => `ForeignServiceAccount(${this.host})`
}

const host = fc.constantFrom(...HOSTS)
const channel = fc.constantFrom(...CHANNELS)
const secretRef = fc.option(fc.constantFrom(...SECRETS), { nil: undefined })
const secret = fc.constantFrom(...SECRETS)
const errorKey = fc.oneof(
  host.chain(h =>
    fc.constantFrom(
      `read ServiceAccount/${readerName(h)}`,
      `read Role/${readerName(h)}`,
      `replace Role/${readerName(h)}`,
      `create RoleBinding/${readerName(h)}`,
      `replace Deployment/${readerName(h)}`,
      `patch Deployment/${readerName(h)}`,
      `delete Role/${readerName(h)}`
    )
  ),
  secret.map(s => `read Secret/${s}`),
  channel.chain(c =>
    fc.constantFrom(
      `get status CommunicationChannel/${c}`,
      `patch status CommunicationChannel/${c}`
    )
  ),
  fc.constantFrom('list Role', 'list CommunicationChannel')
)

const readerCommands = [
  fc.tuple(channel, host, secretRef).map(([c, h, s]) => new AddChannel(c, h, s)),
  channel.map(c => new RemoveChannel(c)),
  fc.tuple(channel, host).map(([c, h]) => new MoveChannel(c, h)),
  fc.tuple(channel, secretRef).map(([c, s]) => new RenameSecretRef(c, s)),
  secret.map(s => new RotateSecret(s)),
  fc.constant(new CacheLost()),
  fc.constant(new CacheRecovered()),
  host.map(h => new ReconcileHost(h)),
  fc.integer({ min: 1, max: 150 }).map(n => new AdvanceCalls(n)),
  host.map(h => new AdvanceToReaderWindow(h)),
  host.map(h => new PatchRevision(h)),
  fc.tuple(host, fc.boolean()).map(([h, d]) => new DeleteHost(h, d)),
  host.map(h => new AddHost(h)),
  fc.constant(new Sweep()),
  fc.tuple(errorKey, fc.constantFrom(409, 422, 500, 404)).map(([k, c]) => new InjectApiError(k, c)),
  host.map(h => new ForeignServiceAccount(h)),
]
const conditionCommands = [
  fc.tuple(secret, fc.boolean()).map(([s, p]) => new SetSecretPresent(s, p)),
  fc.constant(new DeliverStatusEvent()),
  channel.map(c => new ResaveChannel(c)),
]

/** Desired reader state of one admitted Host for the current store. */
function desiredFor(sys: System, model: Model, hostName: string) {
  const ccs = [...model.ccs.entries()].filter(([, cc]) => cc.hostRef === hostName)
  const secretNames = [
    ...new Set(
      ccs
        .filter(([name, cc]) => cc.secret === `cc-${name}-credentials`)
        .map(([name]) => `cc-${name}-credentials`)
    ),
  ].sort()
  const combined: Record<string, Record<string, string>> = {}
  for (const name of secretNames) {
    const data = sys.world.secrets.get(name)
    if (data) combined[name] = data
  }
  const revision =
    secretNames.length === 0
      ? undefined
      : createHash('sha256').update(canonicalStringify(combined)).digest('hex')
  return { ccs, secretNames, revision }
}

/** Liveness of one admitted Host: the reader objects match the current store. */
function readerStateProblems(sys: System, model: Model, hostName: string): string[] {
  const problems: string[] = []
  const name = readerName(hostName)
  const { ccs, secretNames, revision } = desiredFor(sys, model, hostName)
  const sa = sys.world.objects.get(`ServiceAccount/${name}`)
  const role = sys.world.objects.get(`Role/${name}`)
  const binding = sys.world.objects.get(`RoleBinding/${name}`)
  const deployment = sys.world.objects.get(`Deployment/${name}`)
  if (!ownedFor(sa, hostName)) problems.push(`${hostName}: ServiceAccount missing or foreign`)
  if (!ownedFor(role, hostName)) problems.push(`${hostName}: Role missing or foreign`)
  const rule = role?.rules?.find((r: Obj) => r.resources?.includes('secrets'))
  if (JSON.stringify(rule?.resourceNames ?? []) !== JSON.stringify(secretNames)) {
    problems.push(
      `${hostName}: Role grants ${JSON.stringify(rule?.resourceNames)} not ${JSON.stringify(secretNames)}`
    )
  }
  if (secretNames.length === 0 && rule !== undefined)
    problems.push(`${hostName}: secrets rule with no names`)
  if (
    binding?.roleRef?.name !== name ||
    JSON.stringify(binding?.subjects) !==
      JSON.stringify([{ kind: 'ServiceAccount', name, namespace: NS }])
  ) {
    problems.push(
      `${hostName}: RoleBinding missing or not bound to its own Role and ServiceAccount`
    )
  }
  if (deployment?.spec?.template?.spec?.serviceAccountName !== name) {
    problems.push(`${hostName}: Deployment does not run as ${name}`)
  }
  if (deployment?.spec?.replicas !== (ccs.length > 0 ? 1 : 0)) {
    problems.push(
      `${hostName}: Deployment replicas ${deployment?.spec?.replicas} for ${ccs.length} channels`
    )
  }
  const annotation = deployment?.spec?.template?.metadata?.annotations?.[REVISION_ANNOTATION]
  if (annotation !== revision) {
    problems.push(`${hostName}: credentials revision ${annotation} is not the store's ${revision}`)
  }
  return problems
}

/** Conditions and gauge of one admitted Host after a converged turn. */
async function conditionProblems(sys: System, model: Model, hostName: string): Promise<string[]> {
  const problems: string[] = []
  let unavailable = 0
  const granted: string[] =
    sys.world.objects
      .get(`Role/${readerName(hostName)}`)
      ?.rules?.find((r: Obj) => r.resources?.includes('secrets'))?.resourceNames ?? []
  for (const [name, cc] of model.ccs) {
    if (cc.hostRef !== hostName) continue
    const foreign = cc.secret !== undefined && cc.secret !== `cc-${name}-credentials`
    const expected = !cc.secret
      ? { status: 'True', reason: 'NoSecretRef' }
      : foreign
        ? { status: 'False', reason: 'ReaderAccessNotGranted' }
        : model.secrets.has(cc.secret)
          ? { status: 'True', reason: 'SecretFound' }
          : { status: 'False', reason: 'SecretNotFound' }
    if (expected.status === 'False') unavailable += 1
    const stored = (sys.world.channels.get(name)?.status?.conditions ?? []).filter(
      (c: Obj) => c.type === 'SecretResolved'
    )
    if (
      stored.length !== 1 ||
      stored[0].status !== expected.status ||
      stored[0].reason !== expected.reason
    ) {
      problems.push(
        `${name}: condition ${JSON.stringify(stored)} is not ${JSON.stringify(expected)}`
      )
    }
    if (cc.secret && !foreign && granted.includes(cc.secret)) witness.ownRefGranted += 1
    if (
      cc.secret &&
      foreign &&
      !granted.includes(cc.secret) &&
      stored[0]?.reason === 'ReaderAccessNotGranted'
    ) {
      witness.foreignRefDenied += 1
    }
    if (
      cc.secret &&
      foreign &&
      model.secrets.has(cc.secret) &&
      [...model.ccs.keys()].some(other => cc.secret === `cc-${other}-credentials`)
    ) {
      witness.foreignIsOtherChannelsOwn += 1
    }
  }
  const { values } = await channelReaderCredentialsUnavailable.get()
  const series = values.find(v => v.labels.host === hostName)?.value
  if (series !== unavailable) problems.push(`${hostName}: gauge ${series} is not ${unavailable}`)
  return problems
}

function writeTimeProblems(sys: System, model: Model): string[] {
  const problems = [...sys.world.violations]
  // No reader Role anywhere grants Secrets without a name list.
  for (const [key, obj] of sys.world.objects) {
    if (!key.startsWith('Role/')) continue
    for (const rule of obj.rules ?? []) {
      if (rule.resources?.includes('secrets') && !(rule.resourceNames?.length > 0)) {
        problems.push(`${key} grants secrets with no resourceNames`)
      }
    }
  }
  // A Host whose last RBAC step succeeded holds exactly the names of that step.
  for (const hostName of model.hosts) {
    const rbacStep = sys.lastRbacStep.get(hostName)
    if (!rbacStep?.ok) continue
    const role = sys.world.objects.get(`Role/${readerName(hostName)}`)
    const rule = role?.rules?.find((r: Obj) => r.resources?.includes('secrets'))
    const expected = [...rbacStep.names].sort()
    const differs =
      expected.length === 0
        ? rule !== undefined
        : JSON.stringify(rule?.resourceNames) !== JSON.stringify(expected)
    if (role && differs) {
      problems.push(
        `${hostName}: Role ${JSON.stringify(rule?.resourceNames)} after an RBAC step for ${JSON.stringify(rbacStep.names)}`
      )
    }
  }
  // Status-only and re-save events start no turn while they change no cached field.
  for (const turn of sys.turns) {
    if (turn.cause?.skippable) {
      problems.push(
        `${turn.kind} turn started by a ${turn.cause.cause} that changes no cached field`
      )
    }
  }
  return problems
}

/** Settle every cause of divergence the model allows, then run the fleet pass. */
async function quiesce(scheduler: fc.Scheduler, sys: System, model: Model) {
  sys.world.failures.clear()
  for (const hostName of model.foreignServiceAccounts) {
    sys.world.objects.delete(`ServiceAccount/${readerName(hostName)}`)
  }
  model.foreignServiceAccounts.clear()
  await drainWatch(scheduler, sys)
  if (!sys.watcher.isCommunicationChannelCacheSynced()) {
    model.watchLost = false
    sys.run(sys.w.recoverCommunicationChannelCache())
    await settle(scheduler, sys.world)
    await drainWatch(scheduler, sys)
  }
  // The full pass is the sweep of Hosts that left the inventory.
  sys.run(sys.reconciler.fullReconcile([...sys.hosts.values()]))
  await settle(scheduler, sys.world)
  await drainWatch(scheduler, sys)
}

/** Deliver every change the open watch owes and let the turns they start finish. */
async function drainWatch(scheduler: fc.Scheduler, sys: System) {
  for (let round = 0; round < 20 && sys.world.pendingEvents() > 0; round += 1) {
    while (sys.world.deliverNext()) {}
    await settle(scheduler, sys.world)
  }
  expect(sys.world.pendingEvents(), 'watch events still owed after 20 rounds').toBe(0)
}

async function checkAtRest(scheduler: fc.Scheduler, sys: System, model: Model) {
  await settle(scheduler, sys.world)
  await drainWatch(scheduler, sys)
  expect(writeTimeProblems(sys, model)).toEqual([])

  // Before any settling: with no injected failure, no foreign object and an
  // authoritative inventory, the turns the commands caused already converged.
  const cleanRun =
    sys.world.injectedFired === 0 &&
    model.foreignServiceAccounts.size === 0 &&
    sys.watcher.isCommunicationChannelCacheSynced()
  if (cleanRun) {
    witness.preSettleChecks += 1
    const cache = [...(sys.w.communicationChannels as Map<string, Obj>).entries()]
      .map(([name, cc]) => [name, cc.spec.hostRef, cc.spec.credentialsSecretRef?.name])
      .sort()
    const store = [...model.ccs.entries()].map(([name, cc]) => [name, cc.hostRef, cc.secret]).sort()
    expect(cache).toEqual(store)
    for (const hostName of model.hosts) {
      if (!sys.lastRbacStep.has(hostName)) continue
      expect(readerStateProblems(sys, model, hostName)).toEqual([])
      // The full reconciles of quiesce() would hide a condition or a gauge the
      // event turns left wrong.
      expect(await conditionProblems(sys, model, hostName)).toEqual([])
    }
  }

  await quiesce(scheduler, sys, model)
  expect(writeTimeProblems(sys, model)).toEqual([])
  expect(sys.watcher.isCommunicationChannelCacheSynced()).toBe(true)
  for (const hostName of model.hosts) {
    expect(readerStateProblems(sys, model, hostName)).toEqual([])
    expect(await conditionProblems(sys, model, hostName)).toEqual([])
  }
  // Hosts that left the inventory keep no HCC-owned reader RBAC once a sweep ran.
  for (const hostName of HOSTS) {
    if (model.hosts.has(hostName)) continue
    for (const kind of ['ServiceAccount', 'Role', 'RoleBinding']) {
      const obj = sys.world.objects.get(`${kind}/${readerName(hostName)}`)
      expect(ownedFor(obj, hostName), `${kind} of removed ${hostName}`).toBe(false)
    }
    const { values } = await channelReaderCredentialsUnavailable.get()
    expect(values.find(v => v.labels.host === hostName)).toBeUndefined()
  }
}

async function startSystem(
  scheduler: fc.Scheduler,
  initial: { ccs: Array<[string, string, string | undefined]>; secrets: string[] }
) {
  const sys = createSystem(scheduler)
  const model: Model = {
    ccs: new Map(),
    secrets: new Set(initial.secrets),
    hosts: new Set(HOSTS),
    watchLost: false,
    foreignServiceAccounts: new Set(),
  }
  for (const name of initial.secrets) sys.world.secrets.set(name, { token: 'fixture-1' })
  for (const [name, hostRef, secretName] of initial.ccs) {
    model.ccs.set(name, { hostRef, secret: secretName, resaves: 0 })
    sys.world.putChannel(name, ccSpec(model.ccs.get(name)!), 'spec-event')
  }
  // The real startup path of the inventory: LIST, open the paired watch, mark
  // the cache authoritative and run the fleet pass.
  sys.run(sys.w.recoverCommunicationChannelCache())
  await settle(scheduler, sys.world)
  return { sys, model }
}

const initialState = fc.record({
  ccs: fc.uniqueArray(fc.tuple(channel, host, secretRef), { selector: t => t[0], maxLength: 3 }),
  secrets: fc.subarray([...SECRETS]),
})

async function runModel(
  commands: Array<fc.Arbitrary<fc.AsyncCommand<Model, System>>>,
  options: { numRuns: number; seed: number }
) {
  await fc.assert(
    fc.asyncProperty(
      fc.scheduler(),
      initialState,
      fc.commands(commands, { maxCommands: 30, size: 'max' }),
      async (scheduler, initial, cmds) => {
        channelReaderCredentialsUnavailable.reset()
        const { sys, model } = await startSystem(scheduler, initial)
        try {
          for (const cmd of cmds) {
            if (!cmd.check(model)) continue
            witness.commands += 1
            await cmd.run(model, sys)
            // Let a scheduler-chosen number of pending calls through before the
            // next command, so commands land in every await gap.
            const steps = scheduler.count()
            for (let i = 0; i < steps && scheduler.count() > 0; i += 1) await scheduler.waitOne()
          }
          await checkAtRest(scheduler, sys, model)
          for (const turn of sys.turns) {
            if (turn.cause?.cause === 'secret-ref-event')
              witness.secretRefEventTurns[turn.kind] += 1
          }
        } finally {
          await sys.watcher.stop()
          boundary.state.world = undefined
          vi.clearAllTimers()
        }
      }
    ),
    { numRuns: options.numRuns, seed: options.seed, endOnFailure: false }
  )
}

describe('channel-reader RBAC model', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  function quietFixedClock() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    // Backoff jitter is the only randomness on these paths; fix it so a seed replays.
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    vi.spyOn(HostContextLogger.prototype, 'info').mockImplementation(() => {})
    vi.spyOn(HostContextLogger.prototype, 'warn').mockImplementation(() => {})
    vi.spyOn(HostContextLogger.prototype, 'error').mockImplementation(() => {})
  }

  it('reader RBAC converges at rest', async () => {
    quietFixedClock()
    await runModel([...readerCommands, ...conditionCommands], { numRuns: NUM_RUNS, seed: RUN_SEED })
    expect(witness.commands).toBeGreaterThan(0)
    expect(witness.statusPatches).toBeGreaterThan(0)
    expect(witness.undefinedSnapshotTurns).toBeGreaterThan(0)
    expect(witness.commandsDuringTurns).toBeGreaterThan(0)
    expect(witness.injectedErrorsFired).toBeGreaterThan(0)
    expect(witness.skippableEvents).toBeGreaterThan(0)
    expect(witness.preSettleChecks).toBeGreaterThan(0)
    expect(witness.deploymentWritesByReplicas[0]).toBeGreaterThan(0)
    expect(witness.deploymentWritesByReplicas[1]).toBeGreaterThan(0)
    expect(witness.readerWindowsReached).toBeGreaterThan(0)
    expect(witness.zeroCrossingsInReaderWindow).toBeGreaterThan(0)
    expect(witness.secretRefEventTurns.P1).toBeGreaterThan(0)
    expect(witness.secretRefEventTurns.P2).toBeGreaterThan(0)
    expect(witness.ownRefGranted).toBeGreaterThan(0)
    expect(witness.foreignRefDenied).toBeGreaterThan(0)
    expect(witness.foreignIsOtherChannelsOwn).toBeGreaterThan(0)
    expect(witness.secretEventOnForeignOnly).toBeGreaterThan(0)
    expect(witness.roleWritesWithNames).toBeGreaterThan(0)
  }, 120_000)

  it('a status event for a channel the cache does not hold runs both turns and writes no condition', async () => {
    quietFixedClock()
    let checked = 0
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), async scheduler => {
        channelReaderCredentialsUnavailable.reset()
        const { sys } = await startSystem(scheduler, {
          ccs: [['c1', 'h1', 'cc-c1-credentials']],
          secrets: ['cc-c1-credentials'],
        })
        try {
          // The startup pass wrote the condition; its MODIFIED event is still owed.
          const stored = sys.world.channels.get('c1')?.status?.conditions ?? []
          expect(stored.map((c: Obj) => [c.type, c.reason])).toEqual([
            ['SecretResolved', 'SecretFound'],
          ])
          expect(sys.world.pendingEvents()).toBe(1)
          ;(sys.w.communicationChannels as Map<string, Obj>).delete('c1')
          const turnsBefore = sys.turns.length
          const callsBefore = sys.world.statusCalls.length

          expect(sys.world.deliverNext()).toBe(true)
          await settle(scheduler, sys.world)

          const turns = sys.turns.slice(turnsBefore)
          expect(turns.map(t => [t.kind, t.cause?.cause])).toEqual([
            ['P1', 'status-event'],
            ['P2', 'status-event'],
          ])
          const calls = sys.world.statusCalls.slice(callsBefore)
          expect(calls.filter(c => c.verb === 'get' && c.turn === 'P1')).toEqual([
            { verb: 'get', name: 'c1', turn: 'P1', cause: 'status-event' },
          ])
          expect(calls.filter(c => c.verb === 'get' && c.turn === 'P2')).toEqual([
            { verb: 'get', name: 'c1', turn: 'P2', cause: 'status-event' },
          ])
          expect(calls.filter(c => c.verb === 'patch')).toEqual([])
          expect(sys.world.pendingEvents()).toBe(0)
          expect((sys.w.communicationChannels as Map<string, Obj>).has('c1')).toBe(true)
          checked += 1
        } finally {
          await sys.watcher.stop()
          boundary.state.world = undefined
          vi.clearAllTimers()
        }
      }),
      { numRuns: 20, seed: RUN_SEED }
    )
    expect(checked).toBe(20)
  })
})
