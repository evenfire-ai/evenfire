import { vi } from 'vitest'
import { config } from '../../src/config.js'
import type { K8sGateway } from '../../src/k8s.js'
import { K8sNotFoundError } from '../../src/services/resourceService.js'

export type FakeChannel = Readonly<{
  hostRef: string
  /** Left out, the channel has no stored mode, like one created before modes existed. */
  mode?: 'workspace' | 'members'
}>

type FakeChannelGatewayInput = Readonly<{
  /** The stored channels. Required, so a test says which ones a new user meets. */
  channels: readonly FakeChannel[]
  /** The stored Hosts by name. A name that is not here does not exist. */
  hosts?: Readonly<Record<string, Readonly<{ contextRef?: string }>>>
}>

/**
 * A gateway that answers the two reads made when a user is created: the
 * channels of the channels namespace, and one Host by name. Any other read is
 * an error, so a test cannot pass on an empty answer to a wrong question.
 */
export function fakeChannelGateway(input: FakeChannelGatewayInput) {
  const listResource = vi.fn(
    async (plural: string, namespace?: string, _signal?: AbortSignal): Promise<unknown[]> => {
      if (
        plural !== 'communicationchannels' ||
        namespace !== config.communicationChannelsNamespace
      ) {
        throw new Error(`unexpected list of ${plural} in ${String(namespace)}`)
      }
      return input.channels.map(({ hostRef, mode }, index) => ({
        metadata: { name: `channel-${index}`, namespace },
        spec: { hostRef, access: { users: [], teams: [], ...(mode ? { mode } : {}) } },
      }))
    }
  )
  const getResource = vi.fn(
    async (
      plural: string,
      name: string,
      namespace?: string,
      _signal?: AbortSignal
    ): Promise<unknown> => {
      if (plural !== 'hosts' || namespace !== config.hostsNamespace) {
        throw new Error(`unexpected read of ${plural}/${name} in ${String(namespace)}`)
      }
      const spec = input.hosts?.[name]
      if (!spec) throw new K8sNotFoundError(`hosts/${name} not found in namespace ${namespace}`)
      return { metadata: { name, namespace }, spec }
    }
  )
  // The reads above are all that the code under test uses of the class.
  return { listResource, getResource } as unknown as K8sGateway & {
    listResource: typeof listResource
    getResource: typeof getResource
  }
}
