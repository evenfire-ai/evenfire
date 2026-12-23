import express from 'express'
import { ApiException } from '@kubernetes/client-node'
import { randomUUID } from 'node:crypto'
import { config } from '../../src/config.js'
import { clerumErrorHandler } from '../../src/http/errorHandler.js'
import type { K8sGateway } from '../../src/k8s.js'
import type { UiAuthedRequest } from '../../src/middleware/controlUIAuth.js'
import { createAdminResourcesRouter } from '../../src/routes/admin/resources.js'
import { ResourceService } from '../../src/services/resourceService.js'

type Spec = Record<string, unknown>
type Metadata = { name: string; namespace: string; uid: string; resourceVersion: string }
type Stored = { metadata: Metadata; spec: Spec }
type Operation = 'get' | 'create' | 'replace' | 'delete' | 'deleteSecret'
type Moment = 'before' | 'after'
type Hook = () => void | Promise<void>

/** The error of the real client: an ApiException with its status on `.code`. */
export function kubernetesError(status: number, message: string): ApiException<unknown> {
  return new ApiException(status, message, { kind: 'Status', code: status, message }, {})
}

/**
 * An in-memory apiserver behind the real ResourceService and the real admin
 * resources router, so a save goes through its reads, its resourceVersion check
 * and its conflict handling. A hook runs once, just before or just after an
 * operation is applied: throwing before it is a refused write, and throwing
 * after it is a write whose answer was lost. With `skip`, it lets that many
 * operations of its kind pass first.
 */
export function channelSaveCluster(options: { adminSub?: string } = {}) {
  const adminSub = options.adminSub ?? randomUUID()
  const objects = new Map<string, Stored>()
  const secrets = new Map<string, { uid: string; data: Record<string, string> }>()
  const calls: string[] = []
  const hooks: Array<{ operation: Operation; moment: Moment; run: Hook; skip: number }> = []
  let revision = 0
  let crdHasAccessMode = true

  const nextVersion = () => String((revision += 1))
  const label = (plural: string, name: string) =>
    plural === 'communicationchannels' ? name : `${plural}/${name}`
  const find = (plural: string, name: string): Stored => {
    const stored = objects.get(`${plural}/${name}`)
    if (!stored) throw kubernetesError(404, `${plural} "${name}" not found`)
    return stored
  }
  const put = (plural: string, name: string, spec: Spec, uid: string): Stored => {
    const persisted = structuredClone(spec)
    if (!crdHasAccessMode && persisted.access) delete (persisted.access as Spec).mode
    const namespace =
      plural === 'hosts' ? config.hostsNamespace : config.communicationChannelsNamespace
    const stored = {
      metadata: { name, namespace, uid, resourceVersion: nextVersion() },
      spec: persisted,
    }
    objects.set(`${plural}/${name}`, stored)
    return structuredClone(stored)
  }
  const runHook = async (operation: Operation, moment: Moment): Promise<void> => {
    const index = hooks.findIndex(hook => hook.operation === operation && hook.moment === moment)
    if (index < 0) return
    if (hooks[index]!.skip > 0) {
      hooks[index]!.skip -= 1
      return
    }
    await hooks.splice(index, 1)[0]!.run()
  }
  const apply = async <T>(operation: Operation, name: string, work: () => T): Promise<T> => {
    calls.push(`${operation} ${name}`)
    await runHook(operation, 'before')
    const result = work()
    await runHook(operation, 'after')
    return result
  }

  type ObjectRequest = {
    plural: string
    name: string
    body?: Stored & { preconditions?: Metadata }
  }
  const customApi = {
    getNamespacedCustomObject: ({ plural, name }: ObjectRequest) =>
      apply('get', label(plural, name), () => structuredClone(find(plural, name))),
    listNamespacedCustomObject: async ({ plural }: { plural: string }) => ({
      metadata: {},
      items: [...objects.entries()]
        .filter(([key]) => key.startsWith(`${plural}/`))
        .map(([, stored]) => structuredClone(stored)),
    }),
    createNamespacedCustomObject: ({ plural, body }: { plural: string; body: Stored }) =>
      apply('create', label(plural, body.metadata.name), () => {
        const { name } = body.metadata
        if (objects.has(`${plural}/${name}`)) throw kubernetesError(409, `"${name}" already exists`)
        return put(plural, name, body.spec, randomUUID())
      }),
    replaceNamespacedCustomObject: ({ plural, name, body }: ObjectRequest) =>
      apply('replace', label(plural, name), () => {
        const stored = find(plural, name)
        if (body!.metadata.resourceVersion !== stored.metadata.resourceVersion) {
          throw kubernetesError(409, 'the object has been modified')
        }
        return put(plural, name, body!.spec, stored.metadata.uid)
      }),
    deleteNamespacedCustomObject: ({ plural, name, body }: ObjectRequest) =>
      apply('delete', label(plural, name), () => {
        const { metadata } = find(plural, name)
        const expected = body?.preconditions
        if (expected && expected.resourceVersion !== metadata.resourceVersion) {
          throw kubernetesError(409, 'the precondition does not match')
        }
        objects.delete(`${plural}/${name}`)
        return { status: 'Success' }
      }),
  }
  const resources = new ResourceService(customApi as never, 'control-plane', {
    communicationchannels: config.communicationChannelsNamespace,
    hosts: config.hostsNamespace,
  })

  const gateway = {
    getResource: resources.getResource.bind(resources),
    listResource: resources.listResource.bind(resources),
    createResource: resources.createResource.bind(resources),
    updateResource: resources.updateResource.bind(resources),
    mutateResource: resources.mutateResource.bind(resources),
    deleteResource: resources.deleteResource.bind(resources),
    getSecret: async (name: string) => {
      const secret = secrets.get(name)
      if (!secret) throw kubernetesError(404, `secrets "${name}" not found`)
      return {
        metadata: { name, uid: secret.uid, resourceVersion: '1' },
        data: structuredClone(secret.data),
      }
    },
    createSecret: async (body: { name: string; stringData: Record<string, string> }) => {
      calls.push(`createSecret ${body.name}`)
      if (secrets.has(body.name)) throw kubernetesError(409, `"${body.name}" already exists`)
      const uid = randomUUID()
      const data = Object.entries(body.stringData).map(([key, value]) => [
        key,
        Buffer.from(value, 'utf8').toString('base64'),
      ])
      secrets.set(body.name, { uid, data: Object.fromEntries(data) })
      return { name: body.name, uid, resourceVersion: '1' }
    },
    deleteSecret: (name: string) =>
      apply('deleteSecret', name, () => {
        if (!secrets.delete(name)) throw kubernetesError(404, `secrets "${name}" not found`)
      }),
  }

  return {
    adminSub,
    gateway: gateway as unknown as K8sGateway,
    /** Every call that reached Kubernetes, in order, as `<operation> <name>`. */
    calls,
    on(operation: Operation, moment: Moment, run: Hook, { skip = 0 }: { skip?: number } = {}) {
      hooks.push({ operation, moment, run, skip })
    },
    /** Hooks that no operation has reached yet. */
    pendingHooks: () => hooks.map(hook => `${hook.moment} ${hook.operation}`),
    /** From now on the CRD does not declare `spec.access.mode` and drops it. */
    useCrdWithoutAccessMode() {
      crdHasAccessMode = false
    },
    addHost(name: string, contextRef?: string) {
      put('hosts', name, contextRef === undefined ? {} : { contextRef }, randomUUID())
    },
    addChannel(name: string, spec: Spec) {
      put('communicationchannels', name, spec, randomUUID())
    },
    /** Another writer stores this spec now. */
    setSpec(name: string, spec: Spec) {
      put('communicationchannels', name, spec, find('communicationchannels', name).metadata.uid)
    },
    spec(name: string): Spec | undefined {
      return structuredClone(objects.get(`communicationchannels/${name}`)?.spec)
    },
    /** The resourceVersion of the stored channel: every write changes it. */
    version(name: string): string | undefined {
      return objects.get(`communicationchannels/${name}`)?.metadata.resourceVersion
    },
    secret: (name: string) => secrets.get(name)?.data,
    app(): express.Express {
      const app = express()
      app.use(express.json())
      app.use((req: UiAuthedRequest, _res, next) => {
        req.adminAuth = { sub: adminSub } as UiAuthedRequest['adminAuth']
        next()
      })
      app.use(createAdminResourcesRouter(gateway as unknown as K8sGateway))
      app.use(clerumErrorHandler)
      return app
    },
  }
}
