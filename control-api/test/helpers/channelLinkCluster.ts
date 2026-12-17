import { vi } from 'vitest'
import { ApiException } from '@kubernetes/client-node'
import { ResourceService } from '../../src/services/resourceService.js'

export const LINK_CHANNEL_NAME = 'cc-a'
export const LINK_CHANNEL_NAMESPACE = 'channels'

type Spec = Record<string, unknown>

/**
 * One stored CommunicationChannel behind the real ResourceService, so a link
 * confirmation goes through the read, the write and the conflict re-run it has
 * in production. The fake refuses a replace whose resourceVersion is not the
 * stored one with the 409 ApiException of the real client. `reads` and
 * `replaces` are the calls that reach Kubernetes.
 */
export function channelLinkCluster(initialSpec: Spec) {
  let spec = structuredClone(initialSpec)
  let version = 1
  let concurrentWrite: ((spec: Spec) => Spec) | null = null

  const store = (next: Spec) => {
    spec = structuredClone(next)
    version += 1
  }

  const reads = vi.fn(async () => ({
    metadata: {
      name: LINK_CHANNEL_NAME,
      namespace: LINK_CHANNEL_NAMESPACE,
      resourceVersion: String(version),
      generation: version,
    },
    spec: structuredClone(spec),
  }))
  const replaces = vi.fn(
    async ({ body }: { body: { metadata: { resourceVersion?: string }; spec: Spec } }) => {
      if (concurrentWrite) {
        const write = concurrentWrite
        concurrentWrite = null
        store(write(structuredClone(spec)))
      }
      if (body.metadata.resourceVersion !== String(version)) {
        throw new ApiException(409, 'the object has been modified', { code: 409 }, {})
      }
      store(body.spec)
      return body
    }
  )
  const resources = new ResourceService(
    { getNamespacedCustomObject: reads, replaceNamespacedCustomObject: replaces } as never,
    'control-plane',
    { communicationchannels: LINK_CHANNEL_NAMESPACE }
  )
  const mutateResource = vi.fn(resources.mutateResource.bind(resources))

  return {
    gateway: { mutateResource } as never,
    mutateResource,
    reads,
    replaces,
    spec: () => structuredClone(spec),
    /** Another writer stores `write(spec)` after the next read and before its replace. */
    writeBeforeNextReplace: (write: (spec: Spec) => Spec) => {
      concurrentWrite = write
    },
  }
}
