/**
 * The body channel-reader sends for a Slack message once it names people:
 * `slackMessageBody` plus `senderName`, `readableContent` and an `authorName`
 * on every message of `channelContext`.
 */
import type { ChannelContext } from '../../types'
import { slackChannelContext, slackMessageBody } from './channelContextBody'

export const READABLE_NAMES_CONTENT = 'what happened with the deploy? <@U0MEMBER002> may know'
export const READABLE_NAMES_READABLE_CONTENT = 'what happened with the deploy? @Bruno Díaz may know'

const AUTHOR_NAMES: Record<string, string> = {
  U0MEMBER001: 'Ana López',
  U0THISBOT01: 'Evenfire',
  U0EXTBOT001: 'Build Bot',
  U0FULLMEM01: 'Carla Ruiz',
  U0MEMBER002: 'Bruno Díaz',
}

export function namedSlackChannelContext(): ChannelContext {
  const context = slackChannelContext()
  return {
    ...context,
    messages: context.messages.map(message => ({
      ...message,
      authorName: AUTHOR_NAMES[message.authorId],
    })),
  }
}

export function namedSlackMessageBody(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    ...slackMessageBody({ channelContext: namedSlackChannelContext() }),
    content: READABLE_NAMES_CONTENT,
    readableContent: READABLE_NAMES_READABLE_CONTENT,
    senderName: 'Dana Levi',
    ...overrides,
  }
}
