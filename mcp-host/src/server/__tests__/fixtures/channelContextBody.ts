/**
 * The body channel-reader sends to POST /v1/runtime/messages for a Slack
 * message with a context read: the field set of `RpcClient.sendMessage`
 * (`channel-reader/src/rpcClient.ts:544-563`) plus `channelContext`.
 *
 * The integrator replaces the `channelContext` value with one produced by
 * channel-reader's X1 builder on recorded Slack answers (producer round trip).
 * Until then this value has the wire shape of `ChannelContext`
 * (`mcp-host/src/server/types.ts`): root first, then ascending ts.
 */
import type { ChannelContext } from '../../types'

export const SLACK_CONTEXT_HOST_REF = 'ns/host-a'
export const SLACK_CONTEXT_CHANNEL = 'C0CONTEXT'
export const SLACK_CONTEXT_SENDER = 'U0SENDER'
export const SLACK_CONTEXT_WORKSPACE = 'T0WORKSPACE'

export function slackChannelContext(): ChannelContext {
  return {
    kind: 'slack.context.v1',
    scope: 'thread',
    messages: [
      {
        ts: '1765000000.000100',
        author: 'member',
        authorId: 'U0ROOT',
        text: 'Can someone check last night’s deploy?',
        root: true,
      },
      {
        ts: '1765000005.000200',
        author: 'evenfire_notice',
        authorId: 'B0EVENFIRE',
        text: 'Workflow deploy-check completed.',
        noticeKind: 'workflow_run_completed',
      },
      {
        ts: '1765000010.000300',
        author: 'external_bot',
        authorId: 'B0EXTERNAL',
        text: 'Build 42 passed.',
      },
    ],
    omittedOutside: 1,
    omittedEarlier: 0,
  }
}

export function slackProviderIdentity() {
  return {
    medium: 'slack' as const,
    providerUserId: SLACK_CONTEXT_SENDER,
    providerChannelId: SLACK_CONTEXT_CHANNEL,
    providerWorkspaceId: SLACK_CONTEXT_WORKSPACE,
    providerTarget: {
      hostRef: SLACK_CONTEXT_HOST_REF,
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'slack-bot',
    },
  }
}

/** The channel-reader Slack message body, with or without `channelContext`. */
export function slackMessageBody(
  options: { channelContext?: unknown } = {}
): Record<string, unknown> {
  return {
    content: 'what happened with the deploy?',
    channelType: 'slack',
    channelId: SLACK_CONTEXT_CHANNEL,
    sender: SLACK_CONTEXT_SENDER,
    timestamp: '2026-12-06T10:00:15.000Z',
    messageId: '1765000015.000400',
    hostRef: SLACK_CONTEXT_HOST_REF,
    threadId: '1765000000.000100',
    metadata: {},
    providerIdentity: slackProviderIdentity(),
    ...('channelContext' in options ? { channelContext: options.channelContext } : {}),
  }
}
