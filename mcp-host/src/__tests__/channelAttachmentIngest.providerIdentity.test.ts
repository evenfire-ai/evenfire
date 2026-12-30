/**
 * Host hop: the attachment upload metadata header
 * carries the object id and the Teams address. The Host parser copies both
 * into the identity the upload's resolve call forwards, accepts an absent
 * object id, and refuses a present value that is not a GUID.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IncomingMessage } from '../server'
import { parseChannelAttachmentMetaHeader } from '../server/channelAttachmentIngest'
import type { ChannelAttachmentIngestMetadataV1 } from '../server/types'
import { resolveProviderWorkflowCallerContext } from '../workflow/providerWorkflowCallerContextClient'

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

function encodeMeta(meta: ChannelAttachmentIngestMetadataV1): string {
  return Buffer.from(JSON.stringify(meta), 'utf8').toString('base64url')
}

function teamsMeta(identityFields: Record<string, unknown> = {}) {
  return {
    channelType: 'teams',
    channelId: '19:fixture-channel@thread.tacv2',
    sender: 'fixture-sender',
    messageId: 'activity-fixture-1',
    providerIdentity: {
      medium: 'teams',
      providerUserId: 'fixture-sender',
      providerWorkspaceId: 'fixture-tenant',
      providerChannelId: '19:fixture-channel@thread.tacv2',
      ...identityFields,
    },
    providerAttachmentId: 'fixture-attachment-1',
    filename: 'fixture.txt',
    declaredMediaType: 'text/plain',
  }
}

function parse(meta: unknown) {
  return parseChannelAttachmentMetaHeader(encodeMeta(meta as ChannelAttachmentIngestMetadataV1))
}

describe('Host attachment metadata parser provider identity', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    fetchMock.mockReset()
  })

  it('copies providerDirectoryUserId and serviceUrl into the upload identity and resolve body', async () => {
    const parsed = parse(teamsMeta({ providerDirectoryUserId: OBJECT_ID, serviceUrl: SERVICE_URL }))

    expect(parsed.ok).toBe(true)
    if (!parsed.ok) throw new Error(parsed.message)
    expect(parsed.metadata.providerIdentity).toMatchObject({
      medium: 'teams',
      providerUserId: 'fixture-sender',
      providerDirectoryUserId: OBJECT_ID,
      serviceUrl: SERVICE_URL,
    })

    // The handler builds this synthetic message from the parsed metadata and
    // the default resolver sends its providerIdentity on resolve.
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ userId: '00000000-0000-4000-8000-000000000001' }),
    })
    vi.stubGlobal('fetch', fetchMock)
    const message: IncomingMessage = {
      content: '',
      channelType: parsed.metadata.channelType,
      channelId: parsed.metadata.channelId,
      sender: parsed.metadata.sender,
      timestamp: '2026-12-16T10:00:00.000Z',
      messageId: parsed.metadata.messageId,
      hostRef: 'agents/fixture-host',
      providerIdentity: parsed.metadata.providerIdentity,
    }
    await expect(
      resolveProviderWorkflowCallerContext(message, { channelProfile: false }, getEnv)
    ).resolves.toMatchObject({
      callerContext: {
        targetUserId: '00000000-0000-4000-8000-000000000001',
        serviceUrl: SERVICE_URL,
      },
    })
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toMatchObject({
      providerIdentity: {
        providerDirectoryUserId: OBJECT_ID,
        serviceUrl: SERVICE_URL,
      },
    })
  })

  it('accepts an absent providerDirectoryUserId', () => {
    const parsed = parse(teamsMeta({ serviceUrl: SERVICE_URL }))

    expect(parsed.ok).toBe(true)
    if (!parsed.ok) throw new Error(parsed.message)
    expect(parsed.metadata.providerIdentity).toMatchObject({
      medium: 'teams',
      providerUserId: 'fixture-sender',
      serviceUrl: SERVICE_URL,
    })
    expect(parsed.metadata.providerIdentity).not.toHaveProperty('providerDirectoryUserId')
  })

  it('refuses a non-GUID providerDirectoryUserId while accepting the GUID control', () => {
    const refused = parse(
      teamsMeta({ providerDirectoryUserId: 'not-a-guid', serviceUrl: SERVICE_URL })
    )

    expect(refused).toEqual({
      ok: false,
      message: 'providerIdentity is missing or invalid',
    })
    // Positive witness: the same metadata with a GUID passes.
    const accepted = parse(
      teamsMeta({ providerDirectoryUserId: OBJECT_ID, serviceUrl: SERVICE_URL })
    )
    expect(accepted.ok).toBe(true)
  })
})
