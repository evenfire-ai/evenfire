import {
  WorkflowBrokerClient,
  WorkflowBrokerRequestError,
} from '../core/tools/workflowBrokerClient'
import { type EnvGetter, defaultEnv } from '../core/tools/workflowShared'
import { createWorkflowControlTokenProvider } from '../core/tools/workflowTokenProvider'
import type { SlackContextSendersRequest, SlackContextSendersResult } from '../server/types'

export const SLACK_CONTEXT_SENDERS_CONTROL_PATH =
  '/api/v1/workflow-approval-mediums/slack/context-senders'

/**
 * Forwards channel-reader's sender classification body to control-api with
 * the Host's control client and relays control-api's answer.
 *
 * A 2xx body is relayed unchanged. An error status is relayed with
 * control-api's safe error code, except 404: channel-reader reads a Host 404
 * as `host_upgrading` (a Host without this route, R17), while any control-api
 * failure must reach it as `sender_check_unavailable` (R18), so an upstream
 * 404 is answered 502. Transport failures (timeout, network, missing gateway
 * configuration) throw; the route answers them 502.
 */
export async function forwardSlackContextSenders(
  input: SlackContextSendersRequest,
  getEnv: EnvGetter = defaultEnv
): Promise<SlackContextSendersResult> {
  const client = new WorkflowBrokerClient(getEnv, createWorkflowControlTokenProvider(getEnv))
  try {
    const body = await client.request(SLACK_CONTEXT_SENDERS_CONTROL_PATH, {
      method: 'POST',
      body: JSON.stringify({
        providerTarget: input.providerTarget,
        providerWorkspaceId: input.providerWorkspaceId,
        senderIds: input.senderIds,
      }),
    })
    return { status: 200, body }
  } catch (error) {
    if (!(error instanceof WorkflowBrokerRequestError)) throw error
    return {
      status: error.status === 404 ? 502 : error.status,
      // A body without a safe code still needs a machine-readable error field.
      body: { error: error.code ?? 'control_api_error' },
    }
  }
}
