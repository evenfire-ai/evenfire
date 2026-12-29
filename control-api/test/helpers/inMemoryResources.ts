import type * as k8s from '@kubernetes/client-node'
import { config } from '../../src/config.js'
import type { K8sGateway } from '../../src/k8s.js'
import { ResourceService } from '../../src/services/resourceService.js'

type StoredResource = {
  metadata: { name: string; namespace: string; resourceVersion: string }
  spec: Record<string, unknown>
}
type ResourceRequest = { namespace: string; plural: string; name: string }
export type ResourceCall = { verb: 'list' | 'get' | 'replace'; plural: string; name?: string }

export function kubernetesError(code: number): Error {
  return Object.assign(new Error(`kubernetes answered ${code}`), { code })
}

/**
 * The real ResourceService over an API server kept in memory: a replace with an
 * old resourceVersion answers 409. `onCall` runs before each call; it may throw,
 * or write as another client would.
 */
export function createInMemoryResources() {
  const store = new Map<string, StoredResource>()
  let version = 0
  const key = (r: ResourceRequest) => `${r.plural}/${r.namespace}/${r.name}`

  const resources = {
    calls: [] as ResourceCall[],
    onCall: null as ((call: ResourceCall) => void | Promise<void>) | null,
    reset() {
      store.clear()
      resources.calls = []
      resources.onCall = null
    },
    put(plural: string, name: string, spec: Record<string, unknown>, namespace: string) {
      version += 1
      const metadata = { name, namespace, resourceVersion: String(version) }
      store.set(key({ plural, name, namespace }), structuredClone({ metadata, spec }))
    },
    putHost(name: string, spec: Record<string, unknown> = {}) {
      resources.put('hosts', name, spec, config.hostsNamespace)
    },
    putChannel(name: string, spec: Record<string, unknown>) {
      resources.put('communicationchannels', name, spec, config.communicationChannelsNamespace)
    },
    channelSpec(name: string) {
      const namespace = config.communicationChannelsNamespace
      return store.get(key({ plural: 'communicationchannels', name, namespace }))?.spec
    },
    channelCalls(verb: ResourceCall['verb']) {
      return resources.calls
        .filter(call => call.plural === 'communicationchannels' && call.verb === verb)
        .map(call => call.name)
    },
    gateway: undefined as unknown as K8sGateway,
  }

  async function record(call: ResourceCall): Promise<void> {
    resources.calls.push(call)
    await resources.onCall?.(call)
  }

  function stored(request: ResourceRequest): StoredResource {
    const found = store.get(key(request))
    if (!found) throw kubernetesError(404)
    return found
  }

  const api = {
    async listNamespacedCustomObject({ namespace, plural }: ResourceRequest) {
      await record({ verb: 'list', plural })
      const prefix = `${plural}/${namespace}/`
      const items = [...store].filter(([id]) => id.startsWith(prefix)).map(([, item]) => item)
      return structuredClone({ items })
    },
    async getNamespacedCustomObject(request: ResourceRequest) {
      await record({ verb: 'get', plural: request.plural, name: request.name })
      return structuredClone(stored(request))
    },
    async replaceNamespacedCustomObject(request: ResourceRequest & { body: StoredResource }) {
      const { plural, name, namespace, body } = request
      await record({ verb: 'replace', plural, name })
      if (stored(request).metadata.resourceVersion !== body.metadata.resourceVersion) {
        throw kubernetesError(409)
      }
      resources.put(plural, name, body.spec, namespace)
      return structuredClone(stored(request))
    },
  }
  resources.gateway = new ResourceService(
    api as unknown as k8s.CustomObjectsApi,
    config.hostsNamespace,
    {
      hosts: config.hostsNamespace,
      communicationchannels: config.communicationChannelsNamespace,
    }
  ) as unknown as K8sGateway
  return resources
}
