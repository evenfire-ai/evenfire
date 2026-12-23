import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  RPCClient,
  SLACK_LINK_SESSION_REFUSAL_CODES,
  TEAMS_LINK_SESSION_REFUSAL_CODES,
} from '../rpcClient'
import type { Message } from '../types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

function telegramMessage(): Message {
  return {
    channelType: 'telegram',
    channelId: '424242',
    sender: '123456',
    content: 'listar workflows',
    timestamp: new Date('2026-05-29T10:00:00.000Z'),
    messageId: 'telegram:424242:9001',
    providerIdentity: {
      medium: 'telegram',
      providerUserId: '123456',
      providerChannelId: '424242',
      providerEventId: 'telegram:424242:9001',
    },
  }
}

describe('RPCClient workflow provider boundary', () => {
  const fetchMock = vi.fn<typeof fetch>()

  afterEach(() => {
    vi.unstubAllGlobals()
    fetchMock.mockReset()
  })

  it('forwards stable provider identity to mcp-host without resolving workflow targets in channel-reader', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: true, status: 'completed', response: 'ok' }),
    } as Response)
    vi.stubGlobal('fetch', fetchMock)
    const result = await new RPCClient('http://mcp-host.test').sendMessage(telegramMessage())

    expect(result.success).toBe(true)
    expect(fetchMock).toHaveBeenCalledWith(
      'http://mcp-host.test/v1/runtime/messages',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'x-clerum-edge-caller': 'channel-reader',
          'x-clerum-edge-host-ref': 'test-host',
          'x-clerum-edge-channel-type': 'telegram',
          'x-clerum-edge-channel-id': '424242',
          'x-clerum-edge-sender': '123456',
        }),
      })
    )
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toMatchObject({
      channelType: 'telegram',
      channelId: '424242',
      sender: '123456',
      providerIdentity: {
        medium: 'telegram',
        providerUserId: '123456',
        providerChannelId: '424242',
      },
    })
    expect(fetchMock.mock.calls.map(call => String(call[0])).join('\n')).not.toContain(
      '/api/v1/workflows/effective-targets/resolve'
    )
  })

  it('sends the message id it is given', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: true, status: 'pending', taskId: 'task-2' }),
    } as Response)
    vi.stubGlobal('fetch', fetchMock)
    const messageId = '1700030001.000100'

    await new RPCClient('http://mcp-host.test').sendMessage({
      ...telegramMessage(),
      messageId,
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body)).messageId).toBe(messageId)
  })

  it('downloads workflow results through the deterministic provider endpoint', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        success: true,
        status: 'completed',
        response: 'Workflow result is ready.',
      }),
    } as Response)
    vi.stubGlobal('fetch', fetchMock)

    const result = await new RPCClient('http://mcp-host.test').downloadWorkflowResult(
      telegramMessage(),
      'due-diligence'
    )

    expect(result.success).toBe(true)
    expect(fetchMock).toHaveBeenCalledWith(
      'http://mcp-host.test/v1/runtime/workflow-results/latest',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'x-clerum-edge-caller': 'channel-reader',
          'x-clerum-edge-channel-type': 'telegram',
          'x-clerum-edge-channel-id': '424242',
          'x-clerum-edge-sender': '123456',
        }),
      })
    )
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toEqual({
      workflowName: 'due-diligence',
      providerIdentity: {
        medium: 'telegram',
        providerUserId: '123456',
        providerChannelId: '424242',
        providerEventId: 'telegram:424242:9001',
      },
      source: {
        channelType: 'telegram',
        channelId: '424242',
        sender: '123456',
        messageId: 'telegram:424242:9001',
        timestamp: '2026-05-29T10:00:00.000Z',
      },
    })
  })

  it('requests the exact workflow run selected by a provider button', async () => {
    const workflowRunId = '11111111-2222-4333-8444-555555555555'
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: true, status: 'completed', response: 'Ready.' }),
    } as Response)
    vi.stubGlobal('fetch', fetchMock)

    const result = await new RPCClient('http://mcp-host.test').downloadWorkflowResultByRun(
      telegramMessage(),
      workflowRunId,
      'result.pdf'
    )

    expect(result.success).toBe(true)
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toMatchObject({
      workflowRunId,
      artifactName: 'result.pdf',
      providerIdentity: { medium: 'telegram', providerUserId: '123456' },
    })
    expect(JSON.parse(String(init.body))).not.toHaveProperty('workflowName')
  })
})

describe('RPCClient Slack link-session confirm', () => {
  const fetchMock = vi.fn<typeof fetch>()

  afterEach(() => {
    vi.unstubAllGlobals()
    fetchMock.mockReset()
  })

  // The eighteen codes the confirm chain returns for medium 'slack' before the
  // nonce is consumed. Sixteen are {ok:false, error} answers of control-api:
  // confirmMediumLinkSessionFromReader (workflowApprovalMediumLinkSessionService.ts),
  // the validateSession closure of user-approval-requests.routes.ts, and that
  // route's own checks before the session is read. Two, 'rate_limit_unavailable'
  // and 'Too Many Requests', are bodies of control-api's rate limit middleware
  // that carry no ok field; mcp-host's enrollment client keeps body.error
  // whenever body.ok is not true, so they reach channel-reader as codes too.
  const refusalCodes = [
    'slack_workspace_id_required',
    'provider_channel_id_required',
    'communication_channel_ref_required',
    'invalid_nonce',
    'link_session_not_found',
    'link_session_consumed',
    'link_session_expired',
    'link_session_workspace_mismatch',
    'link_session_channel_mismatch',
    'medium_identity_already_bound',
    'invalid_communication_channel_ref',
    'slack_target_not_ready',
    'slack_target_not_found',
    'communication_channel_not_found',
    'channel_host_not_allowed',
    'link_session_rate_limited',
    'rate_limit_unavailable',
    'Too Many Requests',
  ]

  // Each body is the one the producer trace gives: control-api answers with an
  // error by code ({ok:false, error}, or a rate limit middleware body without
  // ok), mcp-host's enrollment client keeps body.error whenever body.ok is not
  // true (else its own text), and mcp-host's route answers 409 for every non-ok
  // result and 500 when the confirm throws.
  const unknownOutcomes: Array<[string, number, unknown]> = [
    [
      'mcp-host 500 on a throw',
      500,
      { ok: false, error: 'Workflow approval medium enrollment unavailable' },
    ],
    [
      'a K8s error text from the closure catch',
      409,
      { ok: false, error: 'communicationchannels/slack-a not found in namespace channels' },
    ],
    ['a control-api 5xx body', 409, { ok: false, error: 'Internal Server Error' }],
    [
      'mcp-host without runtime auth',
      409,
      { ok: false, error: 'MCP host runtime auth is not configured' },
    ],
    ['an unparsable control-api body', 409, { ok: false, error: 'invalid_response' }],
    ['an empty control-api body', 409, { ok: false, error: 'unknown_error' }],
    [
      'a control-api status without an error',
      409,
      { ok: false, error: 'workflow approval enrollment rejected (502)' },
    ],
    ["mcp-host's 400", 400, { error: 'nonce and medium are required' }],
    ["mcp-host's 403", 403, { error: 'Runtime edge source mismatch' }],
  ]

  async function confirm(status: number, body: unknown) {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }))
    vi.stubGlobal('fetch', fetchMock)
    return new RPCClient('http://mcp-host.test').confirmSlackLinkSession({
      nonce: '123456',
      providerUserId: 'U0FIXTUREUSER',
      providerWorkspaceId: 'T0FIXTURE',
      providerChannelId: 'D0FIXTURE',
      providerTarget: {
        hostRef: 'test-host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'slack-a',
      },
    })
  }

  it("confirm answers are refusals only for control-api's refusal codes", async () => {
    expect([...SLACK_LINK_SESSION_REFUSAL_CODES].sort()).toEqual([...refusalCodes].sort())

    let calls = 0
    for (const code of refusalCodes) {
      await expect(confirm(409, { ok: false, error: code })).resolves.toEqual({
        ok: false,
        error: code,
        refused: true,
      })
      calls += 1
      // Liveness witness: each row reached mcp-host once.
      expect(fetchMock).toHaveBeenCalledTimes(calls)
    }
    // A refusal code is a refusal only as the 409 mcp-host answers it with.
    await expect(confirm(500, { ok: false, error: 'link_session_expired' })).resolves.toEqual({
      ok: false,
      error: 'link_session_expired',
      refused: false,
    })
    calls += 1
    expect(fetchMock).toHaveBeenCalledTimes(calls)
    for (const [row, status, body] of unknownOutcomes) {
      await expect(confirm(status, body), row).resolves.toEqual({
        ok: false,
        error: (body as { error: string }).error,
        refused: false,
      })
      calls += 1
      expect(fetchMock).toHaveBeenCalledTimes(calls)
    }
  })
})

describe('RPCClient Teams link-session confirm', () => {
  const fetchMock = vi.fn<typeof fetch>()

  afterEach(() => {
    vi.unstubAllGlobals()
    fetchMock.mockReset()
  })

  // The codes the confirm chain names for medium 'teams' before the nonce is
  // consumed, from the same producers as the Slack ones above.
  const refusalCodes = [
    'teams_tenant_id_required',
    'invalid_provider_directory_user_id',
    'teams_directory_id_missing',
    'provider_channel_id_required',
    'communication_channel_ref_required',
    'invalid_nonce',
    'link_session_not_found',
    'link_session_consumed',
    'link_session_expired',
    'link_session_workspace_mismatch',
    'link_session_channel_mismatch',
    'medium_identity_already_bound',
    'invalid_communication_channel_ref',
    'teams_target_not_ready',
    'teams_target_not_found',
    'communication_channel_not_found',
    'channel_host_not_allowed',
    'link_session_rate_limited',
    'rate_limit_unavailable',
    'Too Many Requests',
  ]

  async function confirm(status: number, body: unknown) {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }))
    vi.stubGlobal('fetch', fetchMock)
    return new RPCClient('http://mcp-host.test').confirmTeamsLinkSession({
      nonce: '123456',
      providerUserId: '29:user-fixture',
      providerDirectoryUserId: '11111111-2222-4333-8444-555555555555',
      providerWorkspaceId: 'tenant-1',
      providerChannelId: '19:channel-1@thread.tacv2',
      providerTarget: {
        hostRef: 'test-host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'teams-a',
      },
    })
  }

  it('every refusal code of the Teams confirm is a refusal', async () => {
    expect(refusalCodes).toHaveLength(TEAMS_LINK_SESSION_REFUSAL_CODES.size)
    for (const [index, error] of refusalCodes.entries()) {
      await expect(confirm(409, { ok: false, error }), error).resolves.toEqual({
        ok: false,
        error,
        refused: true,
      })
      // Witness: each row reached mcp-host once.
      expect(fetchMock).toHaveBeenCalledTimes(index + 1)
    }
  })

  it.each([
    ['a 409 with a code of the Slack confirm', 409, 'slack_target_not_ready'],
    ['a 409 with an unknown code', 409, 'unknown_error'],
    ['a 409 with a control-api 5xx text', 409, 'Internal Server Error'],
    ['a refusal code without the 409', 500, 'link_session_expired'],
  ])('%s is not a refusal', async (_name, status, error) => {
    await expect(confirm(status, { ok: false, error })).resolves.toEqual({
      ok: false,
      error,
      refused: false,
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('RPCClient tool approval decisions', () => {
  const fetchMock = vi.fn<typeof fetch>()

  afterEach(() => {
    vi.unstubAllGlobals()
    fetchMock.mockReset()
  })

  it('approve and deny report an unknown outcome only when the call throws', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.stubGlobal('fetch', fetchMock)
    const client = new RPCClient('http://mcp-host.test')
    const decide = [
      () => client.sendApproval('U0FIXTUREUSER', 'request-fixture', false, 'slack', 'C0FIXTURE'),
      () => client.sendDenial('U0FIXTUREUSER', 'request-fixture', 'slack', 'C0FIXTURE'),
    ]
    let calls = 0
    for (const send of decide) {
      // The request threw: mcp-host may have applied the decision.
      fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'))
      await expect(send()).resolves.toEqual({
        success: false,
        error: 'fetch failed',
        outcomeUnknown: true,
      })
      // mcp-host answered: the decision was not applied.
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ success: false, error: 'Approval request not found' }), {
          status: 500,
        })
      )
      await expect(send()).resolves.toEqual({
        success: false,
        error: 'Approval request not found',
        outcomeUnknown: false,
      })
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true }), { status: 200 })
      )
      await expect(send()).resolves.toEqual({ success: true })
      calls += 3
      expect(fetchMock).toHaveBeenCalledTimes(calls)
    }
    expect(fetchMock.mock.calls.map(call => new URL(String(call[0])).pathname)).toEqual([
      ...Array(3).fill('/v1/runtime/approvals/approve'),
      ...Array(3).fill('/v1/runtime/approvals/deny'),
    ])
  })
})
