import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AddressInfo } from 'net'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { WorkflowBrokerRequestError } from '../core/tools/workflowBrokerClient'
import { classifyAuthorizationFailure, handleProviderMessageAuthorization } from '../main'
import { RPCServer } from '../server'
import { resolveProviderWorkflowCallerContext } from '../workflow/providerWorkflowCallerContextClient'

// mcp-host, and channel-reader's client below, read their configuration at module load.
vi.hoisted(() => {
  process.env.CLERUM_ENABLE_AUTH = 'false'
  process.env.CLERUM_HOST_NAME = 'chatllm'
  process.env.CLERUM_HOST_REF = 'chatllm'
  process.env.CLERUM_CONVERSATION_QUEUE_MAX_DEPTH = '1'
  process.env.CLERUM_CONVERSATION_QUEUE_MAX_TOTAL = '1'
})

vi.mock('../workflow/providerWorkflowCallerContextClient', () => ({
  resolveProviderWorkflowCallerContext: vi.fn(),
}))

describe('classifyAuthorizationFailure', () => {
  it('maps a 404 medium_account_not_found to unresolved', () => {
    const err = new WorkflowBrokerRequestError(404, 'medium_account_not_found', 'not found')
    expect(classifyAuthorizationFailure(err)).toBe('unresolved')
  })

  it('maps a 403 communication_channel_access_denied to unresolved', () => {
    const err = new WorkflowBrokerRequestError(403, 'communication_channel_access_denied', 'denied')
    expect(classifyAuthorizationFailure(err)).toBe('unresolved')
  })

  it('maps a 500 to error', () => {
    expect(classifyAuthorizationFailure(new WorkflowBrokerRequestError(500, null, 'boom'))).toBe(
      'error'
    )
  })

  it('maps a 429 to error', () => {
    expect(classifyAuthorizationFailure(new WorkflowBrokerRequestError(429, null, 'slow'))).toBe(
      'error'
    )
  })

  it('maps a network throw to error', () => {
    expect(classifyAuthorizationFailure(new Error('fetch failed'))).toBe('error')
  })

  it('maps a 404 with an unrecognized code to error', () => {
    const err = new WorkflowBrokerRequestError(404, 'something_else', 'nope')
    expect(classifyAuthorizationFailure(err)).toBe('error')
  })

  // The status check carries its own weight: a whitelisted code can ride along on
  // a non-404/403 body (a control-api 5xx error wrapper, a gateway 502 echoing
  // upstream). Without the status guard those classify 'unresolved' and tell
  // linked users they are unlinked for the length of an outage.
  it('maps a 500 carrying a whitelisted code to error', () => {
    const err = new WorkflowBrokerRequestError(500, 'medium_account_not_found', 'boom')
    expect(classifyAuthorizationFailure(err)).toBe('error')
  })

  it('maps a 502 carrying a whitelisted code to error', () => {
    const err = new WorkflowBrokerRequestError(
      502,
      'communication_channel_access_denied',
      'gateway'
    )
    expect(classifyAuthorizationFailure(err)).toBe('error')
  })

  // Each code is bound to its ONE status. Both statuses below are themselves
  // whitelisted, and both codes are themselves whitelisted, so only the
  // code-to-status BINDING can reject these pairs. A plain set of codes checked
  // against `status === 404 || status === 403` classifies both 'unresolved'.
  it('maps a 403 medium_account_not_found to error', () => {
    const err = new WorkflowBrokerRequestError(403, 'medium_account_not_found', 'denied')
    expect(classifyAuthorizationFailure(err)).toBe('error')
  })

  it('maps a 404 communication_channel_access_denied to error', () => {
    const err = new WorkflowBrokerRequestError(404, 'communication_channel_access_denied', 'nope')
    expect(classifyAuthorizationFailure(err)).toBe('error')
  })
})

/**
 * The answer is read from the HTTP route with the production handler behind it, because
 * channel-reader words its notice from these exact bytes.
 */
describe('POST /v1/runtime/provider-messages/authorize answer', () => {
  const providerIdentity = {
    medium: 'slack' as const,
    providerWorkspaceId: 'T123',
    providerUserId: 'U123',
    providerChannelId: 'C123',
    providerChannelType: 'channel',
    providerTarget: {
      hostRef: 'chatllm',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'agent-a-slack',
    },
  }
  let server: RPCServer
  let baseUrl: string

  beforeAll(async () => {
    server = new RPCServer(0)
    server.onProviderMessageAuthorization(handleProviderMessageAuthorization)
    await server.start()
    const listening = (server as unknown as { server: { address: () => AddressInfo } }).server
    baseUrl = `http://127.0.0.1:${listening.address().port}`
  })

  afterAll(async () => {
    await server.stop()
  })

  beforeEach(() => {
    vi.mocked(resolveProviderWorkflowCallerContext).mockReset()
  })

  async function authorize(): Promise<{ status: number; body: string }> {
    const response = await fetch(`${baseUrl}/v1/runtime/provider-messages/authorize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-clerum-edge-caller': 'channel-reader',
        'x-clerum-edge-host-ref': 'chatllm',
        'x-clerum-edge-channel-type': providerIdentity.medium,
        'x-clerum-edge-channel-id': providerIdentity.providerChannelId,
        'x-clerum-edge-sender': providerIdentity.providerUserId,
      },
      body: JSON.stringify({ providerIdentity }),
    })
    return { status: response.status, body: await response.text() }
  }

  const refusals = [
    {
      name: 'a sender whose account is not linked',
      error: new WorkflowBrokerRequestError(404, 'medium_account_not_found', 'not found'),
      body: '{"authorized":false,"reason":"unresolved","noticeReason":"no_match"}',
      reason: 'unresolved',
    },
    {
      name: 'a linked sender without access to the channel',
      error: new WorkflowBrokerRequestError(403, 'communication_channel_access_denied', 'denied'),
      body: '{"authorized":false,"reason":"unresolved","noticeReason":"missing_channel_grant"}',
      reason: 'unresolved',
    },
    {
      name: 'a failed access check',
      error: new WorkflowBrokerRequestError(500, null, 'boom'),
      body: '{"authorized":false,"reason":"error"}',
      reason: 'error',
    },
  ]

  it.each(refusals)('answers $name', async ({ error, body }) => {
    vi.mocked(resolveProviderWorkflowCallerContext).mockRejectedValueOnce(error)

    await expect(authorize()).resolves.toEqual({ status: 200, body })
    expect(resolveProviderWorkflowCallerContext).toHaveBeenCalledTimes(1)
  })

  // The client is channel-reader's own. Its path is a value, not a literal, so this
  // package's type check does not pull in another package's sources.
  it.each(refusals)("channel-reader's client accepts the answer for $name", async refusal => {
    const clientModule = pathToFileURL(
      resolve(__dirname, '../../../channel-reader/src/rpcClient.ts')
    ).href
    const { RPCClient } = await import(/* @vite-ignore */ clientModule)
    vi.mocked(resolveProviderWorkflowCallerContext).mockRejectedValueOnce(refusal.error)

    await expect(
      new RPCClient(baseUrl).authorizeProviderMessage(providerIdentity)
    ).resolves.toMatchObject({ authorized: false, reason: refusal.reason })
    expect(resolveProviderWorkflowCallerContext).toHaveBeenCalledTimes(1)
  })
})
