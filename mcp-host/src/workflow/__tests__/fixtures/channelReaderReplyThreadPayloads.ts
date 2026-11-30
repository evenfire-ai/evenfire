/**
 * Issue #1640 R1-M3, X110: message bodies channel-reader sends to mcp-host,
 * copied from the output of the real channel-reader payload builder
 * (`slackMessageFromHandoff` + `RPCClient.sendMessage`) in
 * `channel-reader/src/__tests__/slackSessionThread.test.ts` (S113, S114), which
 * asserts the same bodies with `toEqual`. Not hand-written: copy any change
 * from that test.
 */

/** S113: Slack channel, `replyInThreads:false`, message inside a thread. */
export const SLACK_CHANNEL_THREAD_TOP_LEVEL_REPLY: Record<string, unknown> = {
  content: 'run the report',
  channelType: 'slack',
  channelId: 'C123',
  sender: 'U123',
  timestamp: '2023-11-14T22:13:20.000Z',
  messageId: '1700000000.000200',
  hostRef: 'test-host',
  threadId: '1700000000.000100',
  replyThreadId: null,
  metadata: {},
  providerIdentity: {
    medium: 'slack',
    providerUserId: 'U123',
    providerWorkspaceId: 'T123',
    providerChannelId: 'C123',
    providerEventId: 'slack:T123:C123:1700000000.000200',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'slack-cc',
    },
  },
}

/** S114: Slack DM, `replyInThreads:true`. */
export const SLACK_DM_THREADED_REPLY: Record<string, unknown> = {
  content: 'run the report',
  channelType: 'slack',
  channelId: 'D123',
  sender: 'U123',
  timestamp: '2023-11-14T22:13:20.000Z',
  messageId: '1700000000.000200',
  hostRef: 'test-host',
  replyThreadId: '1700000000.000200',
  metadata: {},
  providerIdentity: {
    medium: 'slack',
    providerUserId: 'U123',
    providerWorkspaceId: 'T123',
    providerChannelId: 'D123',
    providerEventId: 'slack:T123:D123:1700000000.000200',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'slack-cc',
    },
  },
}

/** S114: Slack channel, `replyInThreads:true`, message inside a thread. */
export const SLACK_CHANNEL_THREADED_REPLY: Record<string, unknown> = {
  content: 'run the report',
  channelType: 'slack',
  channelId: 'C123',
  sender: 'U123',
  timestamp: '2023-11-14T22:13:20.000Z',
  messageId: '1700000000.000200',
  hostRef: 'test-host',
  threadId: '1700000000.000100',
  replyThreadId: '1700000000.000100',
  metadata: {},
  providerIdentity: {
    medium: 'slack',
    providerUserId: 'U123',
    providerWorkspaceId: 'T123',
    providerChannelId: 'C123',
    providerEventId: 'slack:T123:C123:1700000000.000200',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'slack-cc',
    },
  },
}
