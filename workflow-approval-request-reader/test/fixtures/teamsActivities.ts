// Teams activities with the shape and field set Microsoft Teams sends, taken from captures
// of a test tenant. Every id, name, text, preview and URL part is synthetic; the `28:`
// (bot) and `29:` (person) prefixes and the GUID shapes are Microsoft's. Not captured, and
// built here from the closest capture or from our own card: a quote of a person, and a
// press of a card button.
//
// The file imports nothing, so the tests of any package can use it.

export const TEAMS_ACTIVITY = {
  tenantId: '00000000-0000-4000-8000-0000000000a0',
  botId: '28:00000000-0000-4000-8000-0000000000b1',
  botName: 'Fixture Bot',
  otherBotId: '28:00000000-0000-4000-8000-0000000000b2',
  otherBotName: 'Fixture Other Bot',
  senderId: '29:fixture-sender',
  senderName: 'Fixture Sender',
  senderDirectoryUserId: '00000000-0000-4000-8000-0000000000c1',
  personId: '29:fixture-ana',
  personName: 'Ana',
  channelId: '19:fixture-channel@thread.tacv2',
  /** `channelData.team.aadGroupId`: the only team id that is a GUID. */
  teamGroupId: '00000000-0000-4000-8000-0000000000d1',
  groupChatId: '19:meeting_fixture-group@thread.v2',
  personalConversationId: 'a:fixture-personal-conversation',
  threadRootId: '1700000000000',
  messageId: '1700000000100',
  quotedMessageId: '1700000000050',
  cardMessageId: '1700000000060',
  serviceUrl: 'https://smba.trafficmanager.net/amer/00000000-0000-4000-8000-0000000000a0/',
} as const

type Json = Record<string, unknown>

export type TeamsConversation = 'personal' | 'group' | 'channel'

export type TeamsMessageOptions = {
  id?: string
  /** `text` as Teams sends it, mention and quote tags included. */
  text?: string
  /** Mention and quote entities, in order; `clientInfo` is always added last. */
  entities?: Json[]
  /** Channel only: the `;messageid=` of the conversation id. */
  threadRootId?: string
  /** Replaces or adds top-level fields; an `undefined` value is dropped by JSON. */
  overrides?: Json
}

export function teamsMention(id: string, name: string): Json {
  return { mentioned: { id, name }, text: `<at>${name}</at>`, type: 'mention' }
}

export const teamsOwnMention = (): Json =>
  teamsMention(TEAMS_ACTIVITY.botId, TEAMS_ACTIVITY.botName)
export const teamsOtherBotMention = (): Json =>
  teamsMention(TEAMS_ACTIVITY.otherBotId, TEAMS_ACTIVITY.otherBotName)
export const teamsPersonMention = (): Json =>
  teamsMention(TEAMS_ACTIVITY.personId, TEAMS_ACTIVITY.personName)

/** The tag Teams puts at the start of the text of a message that quotes another one. */
export const TEAMS_QUOTE_TAG = `<quoted messageId="${TEAMS_ACTIVITY.quotedMessageId}"/>\n`

function quotedReply(senderId: string, senderName: string): Json {
  return {
    quotedReply: {
      messageId: TEAMS_ACTIVITY.quotedMessageId,
      senderId,
      senderName,
      preview: 'fixture quoted text',
      time: '2026-01-02T03:04:00.0000000Z',
      validatedMessageReference: true,
    },
    type: 'quotedReply',
  }
}

export const teamsQuoteOfBot = (): Json => quotedReply(TEAMS_ACTIVITY.botId, TEAMS_ACTIVITY.botName)
export const teamsQuoteOfPerson = (): Json =>
  quotedReply(TEAMS_ACTIVITY.personId, TEAMS_ACTIVITY.personName)

/**
 * A quote whose fields differ from the captured one: `fields` replaces them, and an
 * `undefined` value is dropped by JSON. The default author is the bot.
 */
export function teamsQuote(fields: Json = {}): Json {
  const quote = teamsQuoteOfBot()
  return { ...quote, quotedReply: { ...(quote.quotedReply as Json), ...fields } }
}

const CLIENT_INFO: Json = {
  locale: 'en-US',
  country: 'US',
  platform: 'Web',
  timezone: 'Etc/UTC',
  type: 'clientInfo',
}

/** The HTML copy of the text that Teams attaches to every message. */
function htmlAttachment(text: string): Json {
  let mentionIndex = 0
  const html = text
    .replace(
      /<quoted messageId="(\d+)"\/>\n/g,
      (_tag, id: string) =>
        `<blockquote itemscope itemtype="http://schema.skype.com/Reply" itemid="${id}"></blockquote>\n`
    )
    .replace(/<at>([^<]*)<\/at> ?/g, (_tag, name: string) => {
      const itemId = mentionIndex++
      return `<span itemtype="http://schema.skype.com/Mention" itemscope="" itemid="${itemId}">${name}</span>&nbsp;`
    })
  return { contentType: 'text/html', content: `<p>${html}</p>` }
}

function conversationFields(conversation: TeamsConversation, threadRootId: string): Json {
  const tenant = { id: TEAMS_ACTIVITY.tenantId }
  if (conversation === 'personal') {
    return {
      conversation: {
        conversationType: 'personal',
        tenantId: TEAMS_ACTIVITY.tenantId,
        id: TEAMS_ACTIVITY.personalConversationId,
      },
      channelData: {
        tenant,
        app: { id: '00000000-0000-4000-8000-0000000000e1', version: '1.0.0' },
        replyChain: { id: threadRootId },
        chat: { id: '19:fixture-sender_fixture-bot@unq.gbl.spaces' },
      },
    }
  }
  if (conversation === 'group') {
    return {
      conversation: {
        isGroup: true,
        conversationType: 'groupChat',
        tenantId: TEAMS_ACTIVITY.tenantId,
        id: TEAMS_ACTIVITY.groupChatId,
      },
      channelData: {
        tenant,
        chat: { id: TEAMS_ACTIVITY.groupChatId },
        source: null,
        meeting: { id: 'fixture-meeting' },
      },
    }
  }
  return {
    conversation: {
      isGroup: true,
      conversationType: 'channel',
      tenantId: TEAMS_ACTIVITY.tenantId,
      id: `${TEAMS_ACTIVITY.channelId};messageid=${threadRootId}`,
    },
    channelData: {
      teamsChannelId: TEAMS_ACTIVITY.channelId,
      teamsTeamId: TEAMS_ACTIVITY.channelId,
      channel: { id: TEAMS_ACTIVITY.channelId },
      team: { aadGroupId: TEAMS_ACTIVITY.teamGroupId, id: TEAMS_ACTIVITY.channelId },
      tenant,
      replyChain: { id: threadRootId },
    },
  }
}

function teamsMessage(
  conversation: TeamsConversation,
  options: TeamsMessageOptions,
  defaults: { text: string; entities?: Json[]; threadRootId: string }
): Json {
  const text = options.text ?? defaults.text
  const id = options.id ?? TEAMS_ACTIVITY.messageId
  return {
    text,
    textFormat: 'plain',
    attachments: [htmlAttachment(text)],
    type: 'message',
    timestamp: '2026-01-02T03:04:05.0000000Z',
    localTimestamp: '2026-01-02T03:04:05.0000000+00:00',
    id,
    channelId: 'msteams',
    serviceUrl: TEAMS_ACTIVITY.serviceUrl,
    from: {
      id: TEAMS_ACTIVITY.senderId,
      name: TEAMS_ACTIVITY.senderName,
      aadObjectId: TEAMS_ACTIVITY.senderDirectoryUserId,
    },
    recipient: { id: TEAMS_ACTIVITY.botId, name: 'fixture-bot-registration' },
    entities: [...(options.entities ?? defaults.entities ?? []), CLIENT_INFO],
    ...conversationFields(conversation, options.threadRootId ?? defaults.threadRootId),
    locale: 'en-US',
    localTimezone: 'Etc/UTC',
    ...options.overrides,
  }
}

/** A new post in a channel, its own thread root. By default it mentions the bot. */
export function teamsChannelPost(options: TeamsMessageOptions = {}): Json {
  return teamsMessage('channel', options, {
    text: `<at>${TEAMS_ACTIVITY.botName}</at> hello`,
    entities: [teamsOwnMention()],
    threadRootId: options.id ?? TEAMS_ACTIVITY.messageId,
  })
}

/** A reply inside a channel thread. By default it mentions nobody. */
export function teamsThreadReply(options: TeamsMessageOptions = {}): Json {
  return teamsMessage('channel', options, {
    text: 'a follow-up without a mention',
    threadRootId: TEAMS_ACTIVITY.threadRootId,
  })
}

/** A reply inside a channel thread that mentions another bot. */
export function teamsThreadReplyNamingAnotherBot(options: TeamsMessageOptions = {}): Json {
  return teamsThreadReply({
    text: `<at>${TEAMS_ACTIVITY.otherBotName}</at> and you?`,
    entities: [teamsOtherBotMention()],
    ...options,
  })
}

/** A reply inside a channel thread that mentions a person. */
export function teamsThreadReplyNamingAPerson(options: TeamsMessageOptions = {}): Json {
  return teamsThreadReply({
    text: `<at>${TEAMS_ACTIVITY.personName}</at> can you send the report?`,
    entities: [teamsPersonMention()],
    ...options,
  })
}

/** A message in a group chat. By default it mentions the bot. */
export function teamsGroupMessage(options: TeamsMessageOptions = {}): Json {
  return teamsMessage('group', options, {
    text: `<at>${TEAMS_ACTIVITY.botName}</at> hello`,
    entities: [teamsOwnMention()],
    threadRootId: '',
  })
}

/** A group chat message that quotes the bot and mentions nobody. */
export function teamsGroupQuoteOfBot(options: TeamsMessageOptions = {}): Json {
  return teamsGroupMessage({
    text: `${TEAMS_QUOTE_TAG}what do you mean?`,
    entities: [teamsQuoteOfBot()],
    ...options,
  })
}

/** A group chat message that quotes a person and mentions nobody. */
export function teamsGroupQuoteOfPerson(options: TeamsMessageOptions = {}): Json {
  return teamsGroupMessage({
    text: `${TEAMS_QUOTE_TAG}I agree`,
    entities: [teamsQuoteOfPerson()],
    ...options,
  })
}

/** A message in the one-to-one chat with the bot. */
export function teamsPersonalMessage(options: TeamsMessageOptions = {}): Json {
  return teamsMessage('personal', options, {
    text: 'hello from a private chat ',
    threadRootId: options.id ?? TEAMS_ACTIVITY.messageId,
  })
}

/** The edit of a thread reply. */
export function teamsMessageEdit(options: TeamsMessageOptions = {}): Json {
  const reply = teamsThreadReply({ text: 'a follow-up without a mention (edited)', ...options })
  return {
    ...reply,
    type: 'messageUpdate',
    channelData: { ...(reply.channelData as Json), eventType: 'editMessage' },
  }
}

/** The bot is added to a group chat. */
export function teamsMembershipChange(options: { id?: string } = {}): Json {
  return {
    membersAdded: [{ id: TEAMS_ACTIVITY.botId }],
    type: 'conversationUpdate',
    timestamp: '2026-01-02T03:04:05.0000000Z',
    id: options.id ?? 'f:00000000-0000-4000-8000-0000000000f1',
    channelId: 'msteams',
    serviceUrl: TEAMS_ACTIVITY.serviceUrl,
    from: { id: TEAMS_ACTIVITY.senderId, aadObjectId: TEAMS_ACTIVITY.senderDirectoryUserId },
    recipient: { id: TEAMS_ACTIVITY.botId, name: 'fixture-bot-registration' },
    ...conversationFields('group', ''),
  }
}

/** The `data` of an `Action.Submit` button, as channel-reader's Teams card carries it. */
export function teamsCardButtonData(action: string, title: string): Json {
  return {
    action,
    msteams: { type: 'messageBack', displayText: title, text: action, value: { action } },
  }
}

export type TeamsCardPressOptions = {
  conversation?: TeamsConversation
  id?: string
  threadRootId?: string
  /** The pressed card's message id; `null` omits `replyToId`. */
  cardMessageId?: string | null
  overrides?: Json
}

/**
 * A press of one of our card buttons: a `messageBack` button arrives as a `message` whose
 * `text` and `value` are the ones in the button's `msteams` data, and which mentions
 * nobody. The shape follows from the card and is not captured from Teams.
 */
export function teamsCardPress(action: string, options: TeamsCardPressOptions = {}): Json {
  const { msteams } = teamsCardButtonData(action, 'Fixture button') as {
    msteams: { text: string; value: Json }
  }
  const cardMessageId =
    options.cardMessageId === undefined ? TEAMS_ACTIVITY.cardMessageId : options.cardMessageId
  return teamsMessage(
    options.conversation ?? 'channel',
    {
      id: options.id,
      threadRootId: options.threadRootId,
      overrides: {
        attachments: undefined,
        value: msteams.value,
        ...(cardMessageId === null ? {} : { replyToId: cardMessageId }),
        ...options.overrides,
      },
    },
    { text: msteams.text, threadRootId: TEAMS_ACTIVITY.threadRootId }
  )
}
