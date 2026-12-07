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

/** Whether the CommunicationChannel `ns/name` exists and its `spec.hostRef` is `hostRef`. */
export async function hostOwnsCommunicationChannel(params: {
  gateway: K8sGateway
  hostRef: string
  communicationChannelRef: string
}): Promise<boolean> {
  const parts = params.communicationChannelRef.split('/')
  // A half with whitespace names no CommunicationChannel: the gateway would trim
  // the namespace and read another object than the string names.
  if (parts.length !== 2 || !parts[0] || !parts[1] || /\s/.test(parts[0]) || /\s/.test(parts[1]))
    return false
  const channel = await readCommunicationChannelOrNull<{ spec?: { hostRef?: unknown } }>({
    gateway: params.gateway,
    channelName: parts[1],
    channelNamespace: parts[0],
  })
  const owner = typeof channel?.spec?.hostRef === 'string' ? channel.spec.hostRef.trim() : ''
  return owner !== '' && owner === params.hostRef
}
