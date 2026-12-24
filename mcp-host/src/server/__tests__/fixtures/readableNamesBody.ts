/**
 * The body channel-reader sends for a Slack mention in a thread, with the names
 * of the sender, the authors and the people and channels the texts mention, and
 * what each mention is and where the message was sent.
 */
import type { ChannelContext } from '../../types'
import { slackMessageBody } from './channelContextBody'

/**
 * A verbatim copy of RECORDED_NAMED_DELIVERY in
 * `channel-reader/src/__tests__/fixtures/channelContextBody.ts`, which
 * channel-reader's tests compare with what the real adapter, context read and
 * RPCClient put on the wire. `routes.readableNames.test.ts` compares the copies.
 */
export const RECORDED_NAMED_DELIVERY = {
  sender: 'U0MEMBER003',
  senderName: 'Ana',
  content: '<@U0THISBOT01> ask <@U0OUTSIDE01> about <#C0CONTEXT>',
  readableContent: '@Evenfire ask @Gus about #deploys',
  mentions: [
    { kind: 'self', text: '@Evenfire' },
    { kind: 'person', text: '@Gus' },
    { kind: 'channel', text: '#deploys' },
  ],
  channelConversation: { kind: 'channel', name: 'deploys' },
  channelContext: {
    kind: 'slack.context.v1',
    scope: 'thread',
    messages: [
      {
        ts: '1765000000.000100',
        author: 'member',
        authorId: 'U0MEMBER001',
        authorName: 'Ana (2)',
        text: '@Bo can you check the deploy? See #general and a private channel, cc @ops',
        root: true,
      },
      {
        ts: '1765000005.000200',
        author: 'this_bot',
        authorId: 'U0THISBOT01',
        authorName: 'Evenfire',
        text: 'I asked @unnamed account.',
      },
      {
        ts: '1765000010.000300',
        author: 'member',
        authorId: 'U0MEMBER002',
        authorName: 'Bo',
        text: '',
      },
      {
        ts: '1765000011.000330',
        author: 'workspace_member',
        authorId: 'U0FULLMEM01',
        authorName: 'Ana (3)',
        text: 'It is here: <https://example.slack.com/archives/C0CONTEXT/p1765000005000200>',
      },
    ],
    omittedOutside: 1,
    omittedEarlier: 0,
    mentions: [
      { kind: 'person', text: '@Bo' },
      { kind: 'channel', text: '#general' },
      { kind: 'channel', text: 'a private channel' },
      { kind: 'user_group', text: '@ops' },
      { kind: 'unknown', text: '@unnamed account' },
    ],
  },
} as const

export function namedSlackChannelContext(): ChannelContext {
  return structuredClone(RECORDED_NAMED_DELIVERY.channelContext) as unknown as ChannelContext
}

export function namedSlackMessageBody(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  const { sender, senderName, content, readableContent, mentions, channelConversation } =
    RECORDED_NAMED_DELIVERY
  const body = slackMessageBody({ channelContext: namedSlackChannelContext() })
  return {
    ...body,
    sender,
    providerIdentity: { ...(body.providerIdentity as object), providerUserId: sender },
    senderName,
    content,
    readableContent,
    mentions: structuredClone(mentions),
    channelConversation: structuredClone(channelConversation),
    ...overrides,
  }
}
