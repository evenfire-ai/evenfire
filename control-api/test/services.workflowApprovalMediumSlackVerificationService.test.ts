import { describe, expect, it, vi } from 'vitest'
import { getUserAgents } from '../src/services/directory/index.js'
import { ResourceService } from '../src/services/resourceService.js'
import { userCanAccessSlackCommunicationChannel } from '../src/services/workflowApprovalMediumSlackVerificationService.js'

vi.mock('../src/db.js', () => ({
  pool: { query: vi.fn() },
  withTransaction: vi.fn(),
}))

vi.mock('../src/services/directory/index.js', () => ({
  getTeamAgents: vi.fn(),
  getUserAgents: vi.fn(),
  listTeams: vi.fn(),
}))

type ClerumPlural = Parameters<ResourceService['getResource']>[0]

// The gateway's channel read goes through the real ResourceService, so each
// failure below is the error that service actually raises for that Kubernetes
// answer: a 404 becomes K8sNotFoundError, any other status and a transport
// failure propagate unchanged, and a namespace outside the configured set is a
// plain Error raised before any Kubernetes call.
function gatewayOverCustomApi(getNamespacedCustomObject: () => Promise<unknown>) {
  const customApi = {
    getNamespacedCustomObject: vi.fn(getNamespacedCustomObject),
    listNamespacedCustomObject: vi.fn(),
  }
  const resources = new ResourceService(customApi as never, 'control-plane', {
    communicationchannels: 'channels',
  })
  const getResource = vi.fn((plural: ClerumPlural, name: string, namespace?: string) =>
    resources.getResource(plural, name, namespace)
  )
  return { gateway: { getResource } as never, getResource, customApi }
}

function accessInput(gateway: never, channelNamespace = 'channels') {
  return {
    gateway,
    userId: 'user-1',
    hostRef: 'agent-a',
    channelName: 'agent-a-slack',
    channelNamespace,
  }
}

describe('userCanAccessSlackCommunicationChannel', () => {
  it('only a missing channel means not linked', async () => {
    const missing = gatewayOverCustomApi(async () => {
      throw Object.assign(new Error('HTTP-Code: 404 Message: not found'), { code: 404 })
    })
    await expect(
      userCanAccessSlackCommunicationChannel(accessInput(missing.gateway))
    ).resolves.toBe(false)
    expect(missing.getResource).toHaveBeenCalledTimes(1)
    expect(missing.customApi.getNamespacedCustomObject).toHaveBeenCalledTimes(1)

    const serverError = Object.assign(new Error('HTTP-Code: 503 Message: service unavailable'), {
      code: 503,
    })
    const unavailable = gatewayOverCustomApi(async () => {
      throw serverError
    })
    await expect(
      userCanAccessSlackCommunicationChannel(accessInput(unavailable.gateway))
    ).rejects.toBe(serverError)
    expect(unavailable.getResource).toHaveBeenCalledTimes(1)

    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    const timedOut = gatewayOverCustomApi(async () => {
      throw timeout
    })
    await expect(
      userCanAccessSlackCommunicationChannel(accessInput(timedOut.gateway))
    ).rejects.toBe(timeout)
    expect(timedOut.getResource).toHaveBeenCalledTimes(1)

    const outsideNamespace = gatewayOverCustomApi(async () => ({}))
    await expect(
      userCanAccessSlackCommunicationChannel(accessInput(outsideNamespace.gateway, 'other-ns'))
    ).rejects.toThrow('Namespace not allowed: other-ns')
    expect(outsideNamespace.getResource).toHaveBeenCalledTimes(1)
    expect(outsideNamespace.customApi.getNamespacedCustomObject).not.toHaveBeenCalled()

    // No case reached the access lookup: each one ended at the channel read.
    expect(vi.mocked(getUserAgents)).not.toHaveBeenCalled()
  })
})
