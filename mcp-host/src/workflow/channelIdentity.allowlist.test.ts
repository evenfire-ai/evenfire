import { describe, expect, it } from 'vitest'
import type { ProviderIdentity } from '../server/types'
import { allowlistProviderIdentity } from './channelIdentity'

const OBJECT_ID = '3f6a7c1e-2b4d-4f8a-9c0e-1a2b3c4d5e6f'
const SERVICE_URL = 'https://smba.trafficmanager.net/amer/'

const teamsIdentity: ProviderIdentity = {
  medium: 'teams',
  providerUserId: 'fixture-sender',
  providerDirectoryUserId: OBJECT_ID,
  providerWorkspaceId: 'fixture-tenant',
  providerChannelId: '19:fixture-channel@thread.tacv2',
  providerChannelType: 'channel',
  providerEventId: 'teams:fixture-event',
  serviceUrl: SERVICE_URL,
  providerTarget: {
    hostRef: 'agents/fixture-host',
    communicationChannelNamespace: 'channels',
    communicationChannelName: 'teams-fixture',
  },
}

describe('allowlistProviderIdentity (X12/X13)', () => {
  it('keeps providerDirectoryUserId and drops the per-delivery serviceUrl', () => {
    const result = allowlistProviderIdentity(teamsIdentity)

    expect(result).toMatchObject({
      medium: 'teams',
      providerUserId: 'fixture-sender',
      providerDirectoryUserId: OBJECT_ID,
      providerWorkspaceId: 'fixture-tenant',
      providerChannelId: '19:fixture-channel@thread.tacv2',
      providerChannelType: 'channel',
    })
    expect(result).not.toHaveProperty('providerEventId')
    expect(result).not.toHaveProperty('serviceUrl')
    expect(JSON.stringify(result)).not.toContain(SERVICE_URL)
    // Positive witness: the same identity without an object id still keeps its fields.
    const withoutObjectId = allowlistProviderIdentity({
      ...teamsIdentity,
      providerDirectoryUserId: undefined,
    })
    expect(withoutObjectId).toMatchObject({
      medium: 'teams',
      providerUserId: 'fixture-sender',
      providerWorkspaceId: 'fixture-tenant',
      providerChannelId: '19:fixture-channel@thread.tacv2',
    })
    expect(withoutObjectId).not.toHaveProperty('providerDirectoryUserId')
  })
})
