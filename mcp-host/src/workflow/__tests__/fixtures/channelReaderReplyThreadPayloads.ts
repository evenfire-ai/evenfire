/**
 * Issue #1640 R1-M3, X110 and D16, X707: message bodies channel-reader sends to
 * mcp-host, copied from the output of the real channel-reader payload builders
 * (`slackMessageFromHandoff` / `teamsMessageFromHandoff` + `RPCClient.sendMessage`)
 * in `channel-reader/src/__tests__/slackSessionThread.test.ts` (S113, S114) and
 * `channel-reader/src/__tests__/teamsReplyThread.test.ts` (D16-T1), which assert
 * the same bodies with `toEqual`. Not hand-written: copy any change from those
 * tests.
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

/** D16-T1: Teams personal chat. */
export const TEAMS_PERSONAL_CHAT_REPLY: Record<string, unknown> = {
  content: 'run the report',
  channelType: 'teams',
  channelId: 'personal-conversation-1',
  sender: 'teams-user-1',
  timestamp: '2026-11-30T10:00:00.000Z',
  messageId: 'activity-1',
  hostRef: 'test-host',
  replyThreadId: 'chat-reply-1',
  metadata: { serviceUrl: 'https://smba.trafficmanager.net/amer/' },
  providerIdentity: {
    medium: 'teams',
    providerUserId: 'teams-user-1',
    providerWorkspaceId: 'tenant-1',
    providerChannelId: 'personal-conversation-1',
    providerChannelType: 'personal',
    providerEventId: 'teams:tenant-1:personal-conversation-1:activity-1',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'teams-cc',
    },
  },
}

/** D16-T1 (R134): Teams channel thread; no `replyThreadId` key. */
export const TEAMS_CHANNEL_THREAD: Record<string, unknown> = {
  content: 'run the report',
  channelType: 'teams',
  channelId: '19:channel-1@thread.tacv2;messageid=root-post-1',
  sender: 'teams-user-1',
  timestamp: '2026-11-30T10:00:00.000Z',
  messageId: 'activity-2',
  hostRef: 'test-host',
  threadId: 'root-post-1',
  metadata: { serviceUrl: 'https://smba.trafficmanager.net/amer/' },
  providerIdentity: {
    medium: 'teams',
    providerUserId: 'teams-user-1',
    providerWorkspaceId: 'tenant-1',
    providerChannelId: '19:channel-1@thread.tacv2',
    providerChannelType: 'channel',
    providerEventId: 'teams:tenant-1:19:channel-1@thread.tacv2:activity-2',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'teams-cc',
    },
  },
}
