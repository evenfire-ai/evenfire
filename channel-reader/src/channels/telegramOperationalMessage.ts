import { parseApprovalTextCommand } from '../approvalTextCommand'
import type {
  Message,
  ProviderAttachmentDescriptorV1,
  ProviderTargetIdentity,
  TelegramProviderChatType,
} from '../types'
import { isAllowedSender } from './base'
import { withTelegramBotIdentity } from './telegramProviderTarget'
import { type TelegramEntity, messageAddressesBotInGroup } from './telegramVerification'

export function buildTelegramOperationalMessage(params: {
  text: string
  chatId: string
  chatType: string
  senderId: string | null
  senderUsername: string
  senderIsBot: boolean
  hasSenderChat: boolean
  messageId: number | string
  date: number
  threadId?: number | string
  attachments?: ProviderAttachmentDescriptorV1[]
  /**
   * The Bot API `is_topic_message` of the message: true when it was sent to a
   * forum topic. Required at every call site because the callback path builds
   * its raw message without that field.
   */
  isTopicMessage: boolean
  rawMessage: Record<string, unknown>
  allowedSenders: Set<string> | null | undefined
  expectedChatType?: TelegramProviderChatType
  requireMention: boolean
  botId: number | null
  botUsernameLower: string
  providerTarget?: ProviderTargetIdentity
  providerEventId?: string
}): Message | null {
  if (!params.senderId) {
    console.log(`[Telegram] Ignoring message without from.id in chat ${params.chatId}`)
    return null
  }
  if (params.senderIsBot) {
    console.log(
      `[Telegram] Ignoring message from bot sender ${params.senderId} in chat ${params.chatId}`
    )
    return null
  }
  if (params.hasSenderChat) {
    console.log(`[Telegram] Ignoring message sent on behalf of a chat in chat ${params.chatId}`)
    return null
  }
  if (
    params.chatType !== 'private' &&
    params.chatType !== 'group' &&
    params.chatType !== 'supergroup'
  ) {
    console.log(
      `[Telegram] Ignoring message in unsupported chat type ${params.chatType} for chat ${params.chatId}: unsupported_chat_type`
    )
    return null
  }
  if (!params.expectedChatType) {
    console.log(
      `[Telegram] Ignoring message from chat ${params.chatId}: explicit chatType is required`
    )
    return null
  }
  if (params.expectedChatType !== params.chatType) {
    console.log(
      `[Telegram] Ignoring message from chat ${params.chatId}: configured chatType ${params.expectedChatType} does not match provider chatType ${params.chatType}`
    )
    return null
  }
  if (!params.providerTarget) {
    console.log(
      `[Telegram] Ignoring message from chat ${params.chatId}: provider target is required`
    )
    return null
  }
  if (
    params.allowedSenders === undefined ||
    (params.allowedSenders && !isAllowedSender(params.senderId, params.allowedSenders))
  ) {
    const allowedList =
      params.allowedSenders === undefined
        ? 'none (chat not registered)'
        : params.allowedSenders === null
          ? 'all senders delegated to backend authorization'
          : [...params.allowedSenders].join(', ')
    console.log(
      `[Telegram] Ignoring message from unauthorized user ${params.senderId} (@${params.senderUsername}) in chat ${params.chatId}. Allowed: [${allowedList}]`
    )
    return null
  }
  // In a group or supergroup several of our bots can receive one update, so a
  // typed approval command is classified by the bot its text names, whatever
  // replyOnlyWhenMentioned says: the `@username` suffix on the command word, or
  // a leading mention of this bot. A reply to a message names nobody. A command
  // that names nobody reaches handleMessages, which answers it with a notice; a
  // suffix that names another username is dropped here.
  let mentionedTargetBot: boolean | undefined
  const approvalCommand =
    params.chatType === 'private'
      ? null
      : parseApprovalTextCommand(params.text, params.botUsernameLower || null)
  if (approvalCommand) {
    const addressed = approvalCommand.addressedUsername
    if (addressed !== null && addressed !== params.botUsernameLower) {
      console.log(
        `[Telegram] Ignoring approval command addressed to @${addressed} chat=${params.chatId}`
      )
      return null
    }
    mentionedTargetBot = addressed !== null || approvalCommand.leadingOwnMention
  } else if (params.requireMention) {
    if (params.chatType !== 'private' && params.botId == null) {
      console.warn(
        `[Telegram] replyOnlyWhenMentioned: bot id not available yet; dropping group message chat=${params.chatId}`
      )
      return null
    }
    const replyToFromId = (params.rawMessage as { reply_to_message?: { from?: { id: number } } })
      .reply_to_message?.from?.id
    const rawEntities = params.rawMessage.entities as TelegramEntity[] | undefined
    const rawCaptionEntities = params.rawMessage.caption_entities as TelegramEntity[] | undefined
    const entities =
      rawEntities && rawCaptionEntities
        ? [...rawEntities, ...rawCaptionEntities]
        : (rawEntities ?? rawCaptionEntities)
    if (
      !messageAddressesBotInGroup(
        params.text,
        params.chatType,
        entities,
        replyToFromId,
        params.botId,
        params.botUsernameLower
      )
    ) {
      console.log(
        `[Telegram] Ignoring message (replyOnlyWhenMentioned: need @mention, text_mention, or reply to bot) chat=${params.chatId}`
      )
      return null
    }
  }

  const threadId = params.threadId === undefined ? undefined : String(params.threadId)
  // Only a forum topic separates conversations in a group. A
  // `message_thread_id` without the topic flag is a reply chain.
  const telegramForumTopicId = params.isTopicMessage && threadId ? threadId : undefined
  const replyTo = params.rawMessage.reply_to_message as
    | {
        message_id?: number | string | null
        from?: { id?: number; username?: string }
      }
    | undefined
  const replyToMessageId = replyTo?.message_id
  const telegramReplyToMessageId =
    replyToMessageId === undefined || replyToMessageId === null
      ? undefined
      : String(replyToMessageId)
  // A message in a forum topic that replies to nothing carries the topic's
  // root as its reply; that root is not a message the user chose to answer.
  const repliesToTopicRoot =
    telegramForumTopicId !== undefined && telegramReplyToMessageId === telegramForumTopicId
  const replyFrom = replyTo?.from
  const replyFromOwnBot =
    replyFrom !== undefined &&
    (params.botId != null
      ? replyFrom.id === params.botId
      : params.botUsernameLower !== '' &&
        (replyFrom.username ?? '').toLowerCase() === params.botUsernameLower)
  const telegramReplyToOwnBot =
    telegramReplyToMessageId !== undefined && replyFromOwnBot && !repliesToTopicRoot

  return {
    channelType: 'telegram',
    channelId: params.chatId,
    sender: params.senderId,
    content: params.text,
    timestamp: new Date(params.date * 1000),
    messageId: String(params.messageId),
    threadId,
    ...(telegramForumTopicId === undefined ? {} : { telegramForumTopicId }),
    ...(telegramReplyToMessageId === undefined ? {} : { telegramReplyToMessageId }),
    ...(telegramReplyToOwnBot ? { telegramReplyToOwnBot: true as const } : {}),
    ...(params.attachments && params.attachments.length > 0
      ? { attachments: params.attachments }
      : {}),
    providerIdentity: {
      medium: 'telegram',
      providerUserId: params.senderId,
      providerWorkspaceId: null,
      providerChannelId: params.chatId,
      providerChannelType: params.chatType,
      providerEventId: params.providerEventId ?? `telegram:${params.chatId}:${params.messageId}`,
      providerTarget: withTelegramBotIdentity(
        params.providerTarget,
        params.botId,
        params.botUsernameLower
      ),
    },
    rawData: params.rawMessage,
    ...(mentionedTargetBot === undefined ? {} : { mentionedTargetBot }),
  }
}
