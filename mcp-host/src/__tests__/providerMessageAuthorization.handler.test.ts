import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStateMachine } from '../agent/stateMachine'
import { WorkflowBrokerRequestError } from '../core/tools/workflowBrokerClient'
import { handleProviderMessageAuthorization, mainRpcTestSeams } from '../main'
import { resolveProviderWorkflowCallerContext } from '../workflow/providerWorkflowCallerContextClient'

vi.mock('../workflow/providerWorkflowCallerContextClient', () => ({
  resolveProviderWorkflowCallerContext: vi.fn(),
}))

const providerIdentity = {
  medium: 'slack' as const,
  providerUserId: 'U123',
  providerChannelId: 'C123',
  providerChannelType: 'im',
  providerTarget: {
    hostRef: 'agent-a',
    communicationChannelNamespace: 'channels',
    communicationChannelName: 'agent-a-slack',
  },
}

describe('handleProviderMessageAuthorization', () => {
  beforeEach(() => {
    vi.mocked(resolveProviderWorkflowCallerContext).mockReset()
  })

  it('classifies a thrown 404 medium_account_not_found as authorized:false, reason:unresolved, noticeReason:no_match', async () => {
    vi.mocked(resolveProviderWorkflowCallerContext).mockRejectedValueOnce(
      new WorkflowBrokerRequestError(404, 'medium_account_not_found', 'not found')
    )

    await expect(handleProviderMessageAuthorization({ providerIdentity })).resolves.toEqual({
      authorized: false,
      reason: 'unresolved',
      noticeReason: 'no_match',
    })
  })

  it('classifies a thrown 500 as authorized:false, reason:error', async () => {
    vi.mocked(resolveProviderWorkflowCallerContext).mockRejectedValueOnce(
      new WorkflowBrokerRequestError(500, null, 'boom')
    )

    await expect(handleProviderMessageAuthorization({ providerIdentity })).resolves.toEqual({
      authorized: false,
      reason: 'error',
    })
  })

  // A null context is not a thrown broker failure, so classifyAuthorizationFailure
  // never sees it and its reason is hardcoded. On 'error' channel-reader does not
  // process the message and tries to tell the sender so, without saying they are
  // unlinked: we have no 404/403 substantiating "this account is unlinked", so we
  // must not claim it.
  it('reports a null caller context as authorized:false, reason:error', async () => {
    vi.mocked(resolveProviderWorkflowCallerContext).mockResolvedValueOnce({ callerContext: null })

    await expect(handleProviderMessageAuthorization({ providerIdentity })).resolves.toEqual({
      authorized: false,
      reason: 'error',
    })
  })

  it('reports a context with no targetUserId as authorized:false, reason:error', async () => {
    vi.mocked(resolveProviderWorkflowCallerContext).mockResolvedValueOnce({
      callerContext: {
        targetUserId: '',
      } as never,
    })

    await expect(handleProviderMessageAuthorization({ providerIdentity })).resolves.toEqual({
      authorized: false,
      reason: 'error',
    })
  })

  // An access refusal ends the records of this conversation only, also when an
  // administrator excluded the person: control-api answers both with the same
  // code. Their next message in another conversation ends that one's. A sender who
  // is not linked at all loses the records of the whole workspace.
  describe('records ended by a refusal', () => {
    const reconcileChannelIdentity = vi.fn(async () => undefined)

    beforeEach(() => {
      reconcileChannelIdentity.mockClear()
      mainRpcTestSeams.setAgent({ reconcileChannelIdentity } as unknown as AgentStateMachine)
    })

    afterEach(() => {
      mainRpcTestSeams.setAgent(null)
    })

    it.each([
      {
        status: 403,
        code: 'communication_channel_access_denied',
        noticeReason: 'missing_channel_grant',
        scope: { channelScope: 'C123', communicationChannelRef: 'channels/agent-a-slack' },
      },
      {
        status: 404,
        code: 'medium_account_not_found',
        noticeReason: 'no_match',
        scope: { channelScope: null },
      },
    ])('a $status $code ends them for $scope', async ({ status, code, noticeReason, scope }) => {
      vi.mocked(resolveProviderWorkflowCallerContext).mockRejectedValueOnce(
        new WorkflowBrokerRequestError(status, code, 'refused')
      )

      await expect(handleProviderMessageAuthorization({ providerIdentity })).resolves.toEqual({
        authorized: false,
        reason: 'unresolved',
        noticeReason,
      })
      expect(reconcileChannelIdentity).toHaveBeenCalledTimes(1)
      const [filter] = reconcileChannelIdentity.mock.calls[0] as unknown as [object]
      expect(filter).toEqual({
        medium: 'slack',
        workspaceOrTargetKey: expect.any(String),
        providerUserId: 'U123',
        liveLinkedUserId: null,
        ...scope,
      })
    })
  })
})
