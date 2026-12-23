import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IncomingMessage } from '../server'
import { resolveProviderWorkflowCallerContext } from './providerWorkflowCallerContextClient'

const OBJECT_ID = '3f6a7c1e-2b4d-4f8a-9c0e-1a2b3c4d5e6f'
const SERVICE_URL = 'https://smba.trafficmanager.net/amer/'
const fetchMock = vi.fn()
const getEnv = (key: string): string | undefined => {
  const values: Record<string, string> = {
    MCP_HOST_GATEWAY_URL: 'http://gateway:8092',
    MCP_HOST_WORKFLOW_CONTROL_TOKEN: 'fixture-workflow-control-token',
  }
  return values[key]
}

function teamsMessage(
  identityOverrides: Partial<NonNullable<IncomingMessage['providerIdentity']>> = {}
): IncomingMessage {
  return {
    content: 'Run the report',
    channelType: 'teams',
    channelId: '19:fixture-channel@thread.tacv2',
    sender: 'fixture-sender',
    timestamp: '2026-12-16T10:00:00.000Z',
    messageId: 'activity-fixture-1',
    hostRef: 'fixture-host',
    providerIdentity: {
      medium: 'teams',
      providerUserId: 'fixture-sender',
      providerWorkspaceId: 'fixture-tenant',
      providerChannelId: '19:fixture-channel@thread.tacv2',
      providerChannelType: 'channel',
      ...identityOverrides,
    },
  }
}

describe('resolveProviderWorkflowCallerContext provider identity forwarding', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    fetchMock.mockReset()
  })

  it('forwards providerDirectoryUserId and serviceUrl on the resolve call and keeps serviceUrl on the context', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ userId: '00000000-0000-4000-8000-000000000001' }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const { callerContext: result } = await resolveProviderWorkflowCallerContext(
      teamsMessage({ providerDirectoryUserId: OBJECT_ID, serviceUrl: SERVICE_URL }),
      { channelProfile: false },
      getEnv
    )

    expect(result).not.toBeNull()
    expect(result).toMatchObject({
      targetUserId: '00000000-0000-4000-8000-000000000001',
      originChannelType: 'teams',
      serviceUrl: SERVICE_URL,
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toEqual({
      providerIdentity: {
        medium: 'teams',
        providerUserId: 'fixture-sender',
        providerDirectoryUserId: OBJECT_ID,
        providerWorkspaceId: 'fixture-tenant',
        providerChannelId: '19:fixture-channel@thread.tacv2',
        providerChannelType: 'channel',
        serviceUrl: SERVICE_URL,
      },
    })
  })

  it('omits both fields from the resolve body when the message has neither', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ userId: '00000000-0000-4000-8000-000000000001' }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const { callerContext: result } = await resolveProviderWorkflowCallerContext(
      teamsMessage(),
      { channelProfile: false },
      getEnv
    )

    expect(result).not.toBeNull()
    expect(result).not.toHaveProperty('serviceUrl')
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    const body = JSON.parse(String(init.body)) as { providerIdentity: Record<string, unknown> }
    expect(body.providerIdentity).not.toHaveProperty('providerDirectoryUserId')
    expect(body.providerIdentity).not.toHaveProperty('serviceUrl')
    // Positive witness: the identity itself was sent.
    expect(body.providerIdentity.providerUserId).toBe('fixture-sender')
  })
})
