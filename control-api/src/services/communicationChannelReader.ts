import type { K8sGateway } from '../k8s.js'
import { extractK8sStatus } from './resourceServiceHelpers.js'

/** Reads one CommunicationChannel. A Kubernetes 404 is `null`; every other error propagates. */
export async function readCommunicationChannelOrNull<T extends object>(params: {
  gateway: K8sGateway
  channelName: string
  channelNamespace: string
}): Promise<T | null> {
  try {
    return (await params.gateway.getResource(
      'communicationchannels',
      params.channelName,
      params.channelNamespace
    )) as T
  } catch (err) {
    if (extractK8sStatus(err) === 404) return null
    throw err
  }
}
